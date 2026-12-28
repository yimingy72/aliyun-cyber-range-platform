import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { createHash, randomUUID } from 'node:crypto';

import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import { hasCurrentOidcIdentity } from '../authorization/authorization-invariants';
import { learnerAccountActions } from './learner-account-policy';
import { isClassBlock } from './class-lifecycle-policy';
import { normalizeLearnerUsername } from '../identity/learner-identity';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { lockAuthorization, assertAuthorizationManagers, assertNoPendingLearnerIdentityOperations, protectClassManagedAdministrators } from '../authorization/authorization-invariants';
import { isPlatformAdmin } from '../authorization/platform-access';
import { recordPlatformAudit } from '../authorization/platform-audit';
import { platformRbacMode, type PermissionKey } from '../authorization/permission-catalog';
import { PlatformAccessService, type AccessActor } from '../authorization/platform-access.service';
import { PrismaService } from '../database/prisma.service';
import { readOperationRequestMetadata } from '../operations/operation-control.service';
import { canManageClass, deleteClass, exactLearnerMatch, unbindTeacher, type ClassSnapshot, type LearnerCandidate } from './class-policy';

const classInclude = { cloudWorkspace: { select: { id: true, displayName: true, provider: true } },
  teachers: { select: { userId: true, user: { select: { loginUsername: true, displayName: true, status: true, lifecycleType: true } } } },
  createdBy: { select: { id: true, loginUsername: true, displayName: true } },
  enrollments: { where: { removedAt: null }, select: { userId: true } } } satisfies Prisma.TeachingClassInclude;
type ClassRow = Prisma.TeachingClassGetPayload<{ include: typeof classInclude }>;
type PageQuery = { page?: string; pageSize?: string; scope?: string; search?: string; status?: string };

@Injectable()
export class TeachingClassService {
  constructor(private readonly prisma: PrismaService, private readonly access: PlatformAccessService) {}

  async list(actor: AccessActor, workspaceId?: string, scope?: string) {
    const rows = await this.listRows(actor, workspaceId, scope);
    return this.presentRows(rows);
  }

  async create(actor: AccessActor, name: string, workspaceId?: string, expiresAt?: string, request?: AuthenticatedPlatformRequest, input: { operationId?: string; teacherIds?: string[] } = {}) {
    const trimmed = className(name);
    const expiry = classExpiry(expiresAt, false);
    if (input.operationId !== undefined && (typeof input.operationId !== 'string' || !/^[^\s]{8,192}$/.test(input.operationId))) throw new BadRequestException('操作 ID 无效。');
    if (input.teacherIds !== undefined && (!Array.isArray(input.teacherIds) || input.teacherIds.length > 100 || input.teacherIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 192))) throw new BadRequestException('请选择有效的任课老师。');
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      await lockAuthorization(tx);
      const workspace = await this.workspace(actor, workspaceId, true, tx);
      const decision = await this.access.teaching(actor, 'teaching.class.manage', workspace.id, undefined, tx);
      if (!decision.ok) throw new ForbiddenException('无权创建班级。');
      const teacherIds = [...new Set([...(input.teacherIds ?? []), ...(decision.workspaceWide || decision.platformAdmin ? [] : [actor.id])])].sort();
      const requestHash = createHash('sha256').update(JSON.stringify({ name: trimmed, expiresAt: expiry.toISOString(), workspaceId: workspace.id, teacherIds })).digest('hex');
      const receiptId = input.operationId ? `teaching-class-create:${input.operationId}` : undefined;
      if (receiptId) {
        const receipt = await tx.platformAuditEvent.findUnique({ where: { id: receiptId } });
        if (receipt) {
          if (receipt.action !== 'teaching_class_create' || receipt.targetType !== 'teaching_class' || receipt.actorUserId !== actor.id || (receipt.changes as { requestHash?: string } | null)?.requestHash !== requestHash) throw new ConflictException('操作 ID 已用于其它请求。');
          await this.manageable(actor, receipt.targetId, workspace.id, 'teaching.class.manage', tx);
          return this.present(await tx.teachingClass.findUniqueOrThrow({ where: { id: receipt.targetId }, include: classInclude }), tx);
        }
      }
      if (expiry <= new Date()) throw new BadRequestException('班级过期时间须晚于当前时间。');
      if (!teacherIds.length) throw new BadRequestException('请选择至少一位有效的负责老师。');
      for (const teacherId of teacherIds) await this.assertTeacher(teacherId, workspace.id, undefined, tx);
      const row = await tx.teachingClass.create({ data: { id: randomUUID(), name: trimmed, expiresAt: expiry, cloudWorkspaceId: workspace.id,
        createdByUserId: actor.id, teachers: { create: teacherIds.map(userId => ({ userId })) } }, include: classInclude });
      if (request) await tx.platformAuditEvent.create({ data: {
        ...(receiptId ? { id: receiptId } : {}), requestId: readOperationRequestMetadata(request).requestId,
        actorUserId: actor.id, source: request.authContext.source, oauthClientId: request.authContext.oauthClientId,
        action: 'teaching_class_create', targetType: 'teaching_class', targetId: row.id,
        changes: { name: row.name, expiresAt: expiry.toISOString(), teacherIds, ...(receiptId ? { operationId: input.operationId!, requestHash } : {}) },
      } });
      else if (receiptId) throw new BadRequestException('幂等创建需要请求审计上下文。');
      return this.present(row, tx);
    }));
  }

  async page(actor: AccessActor, workspaceId: string | undefined, query: PageQuery & { teacherId?: string }) {
    const { page, pageSize } = pagination(query);
    validateSearch(query.search);
    if (query.status && !['active', 'expired', 'pending', 'takeover'].includes(query.status)) throw new BadRequestException('班级状态无效。');
    if (query.scope !== undefined && query.scope !== 'all') throw new BadRequestException('查询范围无效。');
    if (query.teacherId !== undefined && (typeof query.teacherId !== 'string' || !query.teacherId.trim() || query.teacherId.length > 192)) throw new BadRequestException('老师标识无效。');
    return runInSystemCloudWorkspaceScope(async () => {
      const admin = await this.isAdmin(actor);
      if (query.scope === 'all' && !admin || query.teacherId !== undefined && !admin
        && !(await this.access.teaching(actor, 'teaching.class.scope_all', await this.workspaceId(actor, workspaceId))).ok) throw new ForbiddenException('无权查询该班级范围。');
      const scope = query.scope === 'all' ? { deletedAt: null } : await this.authorizedClassWhere(actor, workspaceId, 'teaching.class.read');
      const now = new Date();
      const conditions: Prisma.TeachingClassWhereInput[] = [scope];
      const search = query.search?.trim();
      if (search) conditions.push({ OR: [{ name: { contains: search, mode: 'insensitive' } }, { code: { contains: search, mode: 'insensitive' } }] });
      if (query.teacherId) conditions.push({ teachers: { some: { userId: query.teacherId } } });
      const teacherCanManage = this.teacherScopeLookup(this.prisma);
      if (query.status === 'active') conditions.push({ cloudWorkspaceId: { not: null }, expiresAt: { gt: now } });
      if (query.status === 'expired') conditions.push({ cloudWorkspaceId: { not: null }, expiresAt: { lte: now } });
      if (query.status === 'pending') conditions.push({ OR: [{ cloudWorkspaceId: null }, { expiresAt: null }] });
      if (query.status === 'takeover') {
        const candidates = await this.prisma.teachingClass.findMany({ where: scope, select: { id: true, cloudWorkspaceId: true, takeoverRequired: true, teachers: { select: { userId: true, user: { select: { lifecycleType: true } } } } } });
        const ids: string[] = [];
        for (const row of candidates) {
          const effective = await Promise.all(row.teachers.map(teacher => teacher.user.lifecycleType === 'staff' && row.cloudWorkspaceId
            ? teacherCanManage(teacher.userId, row.cloudWorkspaceId, row.id) : false));
          if (row.takeoverRequired || !effective.some(Boolean)) ids.push(row.id);
        }
        conditions.push({ id: { in: ids } });
      }
      const where = { AND: conditions };
      const [rows, total] = await Promise.all([
        this.prisma.teachingClass.findMany({ where, include: classInclude, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], skip: (page - 1) * pageSize, take: pageSize }),
        this.prisma.teachingClass.count({ where }),
      ]);
      return { items: await this.presentRows(rows, this.prisma, teacherCanManage), total, page, pageSize };
    });
  }

  async bindWorkspace(actor: AccessActor, id: string, workspaceId: string | undefined, request: AuthenticatedPlatformRequest) {
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      await lockAuthorization(tx);
      await this.assertPlatformAdmin(actor, tx);
      const workspace = await this.workspace(actor, workspaceId, true, tx);
      const row = await tx.teachingClass.findUnique({ where: { id }, include: classInclude });
      if (!row || row.deletedAt) throw new NotFoundException('班级不存在。');
      if (row.cloudWorkspaceId) throw new ConflictException('班级已有云空间归属，不能通过确认接口更换。');
      const learnerIds = row.enrollments.map(enrollment => enrollment.userId);
      if (learnerIds.length && await tx.platformUser.count({ where: { id: { in: learnerIds },
        OR: [{ cloudWorkspaceId: null }, { cloudWorkspaceId: { not: workspace.id } }] } })) {
        throw new ConflictException('请先核验并纳管班级学员的固定云空间。');
      }
      if (learnerIds.length && await tx.classEnrollment.count({ where: { userId: { in: learnerIds }, removedAt: null, classId: { not: id },
        class: { deletedAt: null, OR: [{ cloudWorkspaceId: null }, { cloudWorkspaceId: { not: workspace.id } }] } } })) {
        throw new ConflictException('班级学员仍关联其它空间或待确认班级，请先核验归属冲突。');
      }
      const teachers = await Promise.all(row.teachers.map(teacher => this.access.teaching({ id: teacher.userId, role: 'user' },
        'teaching.class.manage', workspace.id, id, tx)));
      if (!teachers.some(teacher => teacher.ok)) throw new ConflictException('请先为至少一位任课老师补充目标空间成员关系和有效教学管理授权。');
      const bound = await tx.teachingClass.update({ where: { id }, data: { cloudWorkspaceId: workspace.id }, include: classInclude });
      await recordPlatformAudit(tx, request, 'teaching_class_workspace_bind', id,
        { before: { cloudWorkspaceId: null }, after: { cloudWorkspaceId: workspace.id } }, 'teaching_class');
      return this.present(bound, tx);
    }));
  }

  async get(actor: AccessActor, id: string, workspaceId?: string, includeLearners = true) {
    return this.detail(actor, id, workspaceId, includeLearners);
  }

  async detail(actor: AccessActor, id: string, workspaceId?: string, includeLearners = true) {
    await this.manageable(actor, id, workspaceId, 'teaching.class.read');
    return runInSystemCloudWorkspaceScope(async () => {
      const row = await this.prisma.teachingClass.findUniqueOrThrow({ where: { id }, include: classInclude });
      return { ...await this.present(row), ...(includeLearners ? { learners: await this.learners(actor, workspaceId, undefined, { classId: id }) } : {}) };
    });
  }

  async rename(actor: AccessActor, id: string, name: string, workspaceId?: string) {
    // Keep the internal migration caller compatible; HTTP edits always use the versioned update contract.
    return this.mutate(actor, id, workspaceId, async tx => this.present(await tx.teachingClass.update({ where: { id }, data: { name: className(name) }, include: classInclude }), tx));
  }

  async expiryImpact(actor: AccessActor, id: string, expiresAt: string, workspaceId?: string) {
    const date = classExpiry(expiresAt, false);
    return this.mutate(actor, id, workspaceId, async (tx, snapshot) => this.impact(tx, snapshot, date));
  }

  async update(actor: AccessActor, id: string, input: { name?: string; expiresAt?: string; expectedVersion?: number; impactToken?: string; confirmImpact?: boolean }, workspaceId?: string, request?: AuthenticatedPlatformRequest) {
    return this.mutate(actor, id, workspaceId, async (tx, snapshot) => {
      expectedVersion(input.expectedVersion, snapshot.lifecycleVersion!);
      if (input.name === undefined && input.expiresAt === undefined) throw new BadRequestException('请提供需要修改的班级资料。');
      const expiry = input.expiresAt === undefined ? undefined : classExpiry(input.expiresAt, false);
      if (expiry && (!snapshot.expiresAt || expiry < new Date(snapshot.expiresAt))) {
        await protectClassManagedAdministrators(tx, snapshot.activeLearnerIds);
        const impact = await this.impact(tx, snapshot, expiry);
        if (input.confirmImpact !== true || input.impactToken !== impact.impactToken) throw new ConflictException('缩短期限前请重新预览并确认受影响学员。');
      }
      const updated = await tx.teachingClass.update({ where: { id }, data: {
        ...(input.name === undefined ? {} : { name: className(input.name) }), ...(expiry ? { expiresAt: expiry } : {}) }, include: classInclude });
      if (request) await recordPlatformAudit(tx, request, 'teaching_class_update', id, { before: { name: snapshot.name, expiresAt: snapshot.expiresAt ?? null },
        after: { name: updated.name, expiresAt: updated.expiresAt?.toISOString() ?? null }, version: updated.lifecycleVersion }, 'teaching_class');
      return this.present(updated, tx);
    });
  }

  async teacherCandidates(actor: AccessActor, id: string, search: string | undefined, workspaceId?: string) {
    const snapshot = await this.manageable(actor, id, workspaceId);
    return this.candidates(snapshot.cloudWorkspaceId!, search, id, snapshot.teacherIds);
  }

  async createTeacherCandidates(actor: AccessActor, search: string | undefined, workspaceId?: string) {
    return runInSystemCloudWorkspaceScope(async () => {
      const workspace = await this.workspace(actor, workspaceId, false, this.prisma);
      if (!(await this.access.teaching(actor, 'teaching.class.manage', workspace.id)).ok) throw new ForbiddenException('无权创建班级。');
      return this.candidates(workspace.id, search);
    });
  }

  private async candidates(workspaceId: string, search: string | undefined, classId?: string, boundIds: string[] = []) {
    validateSearch(search);
    return runInSystemCloudWorkspaceScope(async () => {
      const query = search?.trim();
      const users = await this.prisma.platformUser.findMany({ where: { lifecycleType: 'staff', status: 'active', cloudWorkspaceId: workspaceId,
        ...(query ? { OR: [{ displayName: { contains: query, mode: 'insensitive' } }, { loginUsername: { contains: query, mode: 'insensitive' } }] } : {}) },
        orderBy: [{ displayName: 'asc' }, { id: 'asc' }], take: 100 });
      const candidates = [];
      for (const user of users) if ((await this.access.teaching({ id: user.id, role: 'user' }, 'teaching.class.manage', workspaceId, classId)).ok) {
        candidates.push({ id: user.id, loginUsername: user.loginUsername, displayName: user.displayName, status: user.status, bound: boundIds.includes(user.id) });
      }
      return { items: candidates, truncated: users.length === 100 };
    });
  }

  async bindTeacher(actor: AccessActor, id: string, teacherUserId: string, workspaceId?: string, request?: AuthenticatedPlatformRequest) {
    return this.mutate(actor, id, workspaceId, async (tx, classRow) => {
      await this.assertTeacher(teacherUserId, classRow.cloudWorkspaceId!, id, tx);
      await tx.classTeacher.upsert({ where: { classId_userId: { classId: id, userId: teacherUserId } },
        create: { classId: id, userId: teacherUserId }, update: {} });
      const row = await tx.teachingClass.update({ where: { id }, data: { takeoverRequired: false, lifecycleVersion: { increment: 1 } }, include: classInclude });
      if (request) await recordPlatformAudit(tx, request, 'teaching_teacher_bind', id, { teacherUserId }, 'teaching_class');
      return this.present(row, tx);
    });
  }

  private async assertTeacher(userId: string, workspaceId: string, classId: string | undefined, tx: Prisma.TransactionClient) {
    const candidate = await tx.platformUser.findUnique({ where: { id: userId } });
    if (!candidate || candidate.lifecycleType !== 'staff' || candidate.cloudWorkspaceId !== workspaceId) throw new ConflictException('只能选择同一业务范围的有效老师。');
    if (!(await this.access.teaching({ id: userId, role: 'user' }, 'teaching.class.manage', workspaceId, classId, tx)).ok) throw new ConflictException('只能绑定具有该云空间成员关系和有效教学权限的账号。');
  }

  async unbindTeacher(actor: AccessActor, id: string, teacherUserId: string, confirmSelf: boolean, workspaceId?: string, request?: AuthenticatedPlatformRequest) {
    return this.mutate(actor, id, workspaceId, async (tx, classRow, platformAdmin) => {
      const decision = unbindTeacher(classRow, actor.id, teacherUserId, confirmSelf, platformAdmin);
      if (!decision.ok) rejectClass(decision.code, decision.code === 'confirm_self_unbind' ? decision.message : '');
      await tx.classTeacher.delete({ where: { classId_userId: { classId: id, userId: teacherUserId } } });
      await assertAuthorizationManagers(tx, false, classRow.teacherIds.filter(userId => userId !== teacherUserId));
      await tx.teachingClass.update({ where: { id }, data: { lifecycleVersion: { increment: 1 } } });
      if (request) await recordPlatformAudit(tx, request, 'teaching_teacher_unbind', id, { teacherUserId }, 'teaching_class');
      return { classId: id, teacherUserId, lostAccess: decision.lostAccess };
    });
  }

  async remove(actor: AccessActor, id: string, workspaceId?: string, request?: AuthenticatedPlatformRequest) {
    return this.mutate(actor, id, workspaceId, async (tx, classRow, platformAdmin) => {
      const now = new Date();
      const upcoming = await tx.theoryAssessmentTask.findFirst({ where: { classId: id, publishedAt: { not: null }, closesAt: { gt: now } }, select: { opensAt: true } });
      const decision = deleteClass({ ...classRow, openTaskCount: upcoming && upcoming.opensAt <= now ? 1 : 0,
        scheduledTaskCount: upcoming && upcoming.opensAt > now ? 1 : 0 }, actor.id, platformAdmin);
      if (!decision.ok) rejectClass(decision.code);
      await protectClassManagedAdministrators(tx, classRow.activeLearnerIds);
      await assertNoPendingLearnerIdentityOperations(tx, classRow.activeLearnerIds);
      const pendingConfirmations = await tx.importBatch.findMany({ where: { classId: id, identityVersion: 2, confirmationState: 'validating' }, select: { id: true } });
      if (pendingConfirmations.length) throw new ConflictException({ code: 'CLASS_IMPORT_PENDING', message: '班级有正在确认的学员导入，请先恢复或停止原确认。', batchIds: pendingConfirmations.map(batch => batch.id) });
      const pendingCreates = await tx.identityAccountOperation.findMany({ where: { type: 'learner_create', state: { notIn: ['completed', 'failed', 'superseded'] },
        requestData: { path: ['classId'], equals: id } }, select: { id: true, requestData: true } });
      if (pendingCreates.length) throw new ConflictException({ code: 'CLASS_IMPORT_PENDING', message: '班级有未完成的学员开通操作，请先停止未开始项并核验原操作。',
        operationIds: pendingCreates.map(op => op.id), batchIds: [...new Set(pendingCreates.map(op => (op.requestData as Record<string, unknown>).importBatchId).filter(value => typeof value === 'string'))] });
      const removedAt = new Date();
      await tx.classEnrollment.updateMany({ where: { classId: id, removedAt: null }, data: { removedAt } });
      await tx.teachingClass.update({ where: { id }, data: { deletedAt: removedAt } });
      if (request) await recordPlatformAudit(tx, request, 'teaching_class_delete', id,
        { name: classRow.name, accountsRetained: true, learnerCount: classRow.activeLearnerIds.length }, 'teaching_class');
      return { id, deleted: true, accountsRetained: decision.retainAccounts, scoresRetained: decision.retainScores, draftsCancelled: decision.cancelDrafts };
    });
  }

  async learners(actor: AccessActor, workspaceId?: string, scope?: string, query: { classId?: string; status?: string; search?: string } = {}) {
    if (query.status && !['active', 'disabled', 'expired', 'unassigned'].includes(query.status)) throw new BadRequestException('学员状态无效。');
    if (query.search !== undefined && (typeof query.search !== 'string' || query.search.length > 192)) throw new BadRequestException('搜索条件无效。');
    const visibleClasses = await this.listRows(actor, workspaceId, scope);
    const visibleIds = visibleClasses.map(row => row.id);
    const fixedId = scope === 'all' ? undefined : await this.workspaceId(actor, workspaceId);
    return runInSystemCloudWorkspaceScope(async () => {
      const workspaceWide = scope === 'all' || Boolean(fixedId && (await this.access.teaching(actor, 'teaching.class.scope_all', fixedId)).ok);
      const users = await this.prisma.platformUser.findMany({
        where: { lifecycleType: 'class_managed', accountDeletedAt: null, ...(fixedId ? { cloudWorkspaceId: fixedId } : {}),
          ...(workspaceWide ? {} : { classEnrollments: { some: { classId: { in: visibleIds }, legacyReviewRequired: false } } }) },
        include: learnerInclude, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      });
      const grants = await this.access.grants(actor.id);
      return users.filter(user => {
        const active = user.classEnrollments.filter(row => !row.removedAt && !row.class.deletedAt);
        const anchor = learnerAnchor(user);
        const inScope = workspaceWide || (active.length ? active.some(row => visibleIds.includes(row.classId)) : Boolean(anchor && visibleIds.includes(anchor.classId)));
        const matchesClass = !query.classId || (active.length ? active.some(row => row.classId === query.classId) : anchor?.classId === query.classId);
        return inScope && matchesClass;
      }).map(user => ({ ...presentLearner(user), accountActions: learnerAccountActions(user, actor.id, grants) })).filter(item =>
        (!query.status || (query.status === 'disabled' ? item.accountState !== 'active' : item.accountState === query.status)) && (!query.search?.trim()
          || [item.username, item.displayName, item.studentNo].some(value => value?.toLowerCase().includes(query.search!.trim().toLowerCase()))));
    });
  }

  async learnerPage(actor: AccessActor, workspaceId: string | undefined, query: PageQuery & { classId?: string }) {
    const { page, pageSize } = pagination(query);
    validateSearch(query.search);
    if (query.status && !['active', 'disabled', 'expired', 'unassigned'].includes(query.status)) throw new BadRequestException('学员状态无效。');
    if (query.scope !== undefined && query.scope !== 'all') throw new BadRequestException('查询范围无效。');
    if (query.classId !== undefined && (typeof query.classId !== 'string' || !query.classId.trim() || query.classId.length > 192)) throw new BadRequestException('班级标识无效。');
    const admin = await this.isAdmin(actor);
    if (query.scope === 'all' && !admin) throw new ForbiddenException('无权查询全部学员。');
    const fixedId = query.scope === 'all' ? undefined : await this.workspaceId(actor, workspaceId);
    const classWhere = query.scope === 'all' ? { deletedAt: null } : await this.authorizedClassWhere(actor, workspaceId, 'teaching.class.read');
    const classes = await runInSystemCloudWorkspaceScope(() => this.prisma.teachingClass.findMany({ where: classWhere, select: { id: true } }));
    const ids = classes.map(row => row.id);
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      const workspaceWide = admin || Boolean(fixedId && (await this.access.teaching(actor, 'teaching.class.scope_all', fixedId, undefined, tx)).ok);
      // Anchor to an active enrollment (or most recent historical enrollment) while evaluating active multi-class memberships.
      const source = Prisma.sql`WITH learners AS (
        SELECT u.id, u."createdAt", anchor."classId",
          COALESCE(anchor.username, u."loginUsername") AS username, u."displayName", u."studentNo",
          CASE
            WHEN NOT EXISTS (
              SELECT 1 FROM "ClassEnrollment" e JOIN "TeachingClass" c ON c.id = e."classId"
              WHERE e."userId" = u.id AND e."removedAt" IS NULL AND NOT e."legacyReviewRequired" AND c."deletedAt" IS NULL
            ) THEN 'unassigned'
            WHEN NOT EXISTS (
              SELECT 1 FROM "ClassEnrollment" e JOIN "TeachingClass" c ON c.id = e."classId"
              WHERE e."userId" = u.id AND e."removedAt" IS NULL AND NOT e."legacyReviewRequired" AND c."deletedAt" IS NULL
                AND c."expiresAt" IS NOT NULL AND c."expiresAt" > CURRENT_TIMESTAMP
            ) THEN 'expired'
            WHEN u.status <> 'active' OR cardinality(u."accessBlockReasons") > 0 THEN 'disabled'
            ELSE 'active' END AS state
        FROM "PlatformUser" u
        LEFT JOIN LATERAL (
          SELECT e."classId", e.username, e."removedAt", c."deletedAt", c."expiresAt"
          FROM "ClassEnrollment" e JOIN "TeachingClass" c ON c.id = e."classId"
          WHERE e."userId" = u.id AND NOT e."legacyReviewRequired"
          ORDER BY (e."removedAt" IS NULL AND c."deletedAt" IS NULL) DESC, (e."removedAt" IS NULL) DESC, e."createdAt" DESC, e.id DESC LIMIT 1
        ) anchor ON true
        WHERE u."lifecycleType" = 'class_managed' AND u."accountDeletedAt" IS NULL
          ${fixedId ? Prisma.sql`AND u."cloudWorkspaceId" = ${fixedId}` : Prisma.empty}
          ${workspaceWide ? Prisma.empty : ids.length ? Prisma.sql`AND (
            EXISTS (SELECT 1 FROM "ClassEnrollment" e JOIN "TeachingClass" c ON c.id = e."classId"
              WHERE e."userId" = u.id AND e."removedAt" IS NULL AND NOT e."legacyReviewRequired" AND c."deletedAt" IS NULL AND e."classId" IN (${Prisma.join(ids)}))
            OR (NOT EXISTS (SELECT 1 FROM "ClassEnrollment" e JOIN "TeachingClass" c ON c.id = e."classId"
              WHERE e."userId" = u.id AND e."removedAt" IS NULL AND NOT e."legacyReviewRequired" AND c."deletedAt" IS NULL)
              AND anchor."classId" IN (${Prisma.join(ids)}))
          )` : Prisma.sql`AND false`}
          ${query.classId ? Prisma.sql`AND (
            EXISTS (SELECT 1 FROM "ClassEnrollment" e JOIN "TeachingClass" c ON c.id = e."classId"
              WHERE e."userId" = u.id AND e."removedAt" IS NULL AND NOT e."legacyReviewRequired" AND c."deletedAt" IS NULL AND e."classId" = ${query.classId})
            OR (NOT EXISTS (SELECT 1 FROM "ClassEnrollment" e JOIN "TeachingClass" c ON c.id = e."classId"
              WHERE e."userId" = u.id AND e."removedAt" IS NULL AND NOT e."legacyReviewRequired" AND c."deletedAt" IS NULL)
              AND anchor."classId" = ${query.classId})
          )` : Prisma.empty}
      )`;
      const search = query.search?.trim().toLowerCase();
      const filter = Prisma.sql`WHERE true
        ${query.status === 'disabled' ? Prisma.sql`AND state <> 'active'` : query.status ? Prisma.sql`AND state = ${query.status}` : Prisma.empty}
        ${search ? Prisma.sql`AND (strpos(lower(username), ${search}) > 0 OR strpos(lower(COALESCE("displayName", '')), ${search}) > 0 OR strpos(lower(COALESCE("studentNo", '')), ${search}) > 0)` : Prisma.empty}`;
      const [rows, counts] = await Promise.all([
        tx.$queryRaw<{ id: string }[]>(Prisma.sql`${source} SELECT id FROM learners ${filter} ORDER BY "createdAt" DESC, id ASC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`),
        tx.$queryRaw<{ total: bigint }[]>(Prisma.sql`${source} SELECT count(*) AS total FROM learners ${filter}`),
      ]);
      const users = await tx.platformUser.findMany({ where: { id: { in: rows.map(row => row.id) } }, include: learnerInclude });
      const grants = await this.access.grants(actor.id, tx);
      const byId = new Map(users.map(user => [user.id, { ...presentLearner(user), accountActions: learnerAccountActions(user, actor.id, grants) }]));
      return { items: rows.map(row => byId.get(row.id)!), total: Number(counts[0].total), page, pageSize };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }));
  }

  async lookup(actor: AccessActor, query: { username?: string; studentNo?: string }, workspaceId?: string) {
    const resolvedId = await this.workspaceId(actor, workspaceId);
    const rows = await this.authorizedClasses(actor, resolvedId, 'iam.user.create_learner');
    const platformAdmin = await this.isAdmin(actor);
    const username = query.username ? normalizeLearnerUsername(query.username) : undefined;
    const studentNo = query.studentNo?.trim();
    if ((!username && !studentNo) || [username, studentNo].some(value => value?.includes('%') || value?.includes('*'))) throw new NotFoundException('未找到匹配账号。');
    const visible = await this.learners(actor, workspaceId);
    const allowedIds = new Set(rows.map(row => row.id));
    const candidateIds = visible.filter(user => user.accountState === 'active'
      && user.classes.some(row => allowedIds.has(row.id))
      && (!username || normalizeLearnerUsername(user.username) === username)
      && (!studentNo || user.studentNo === studentNo)).map(user => user.id);
    const users = await runInSystemCloudWorkspaceScope(() => this.prisma.platformUser.findMany({
      where: { id: { in: candidateIds }, lifecycleType: 'class_managed', cloudWorkspaceId: resolvedId },
      include: { classEnrollments: { where: { removedAt: null, legacyReviewRequired: false } }, roleAssignments: { where: { status: 'active' }, include: { role: true } } }, take: 2,
    }));
    const decision = exactLearnerMatch(users.map(toCandidate), { username, studentNo }, platformAdmin);
    if (!decision.ok) throw decision.code === 'identity_conflict' ? new ConflictException('该账号需要管理员核验。') : new NotFoundException('未找到匹配账号。');
    return decision.learner;
  }

  async addLearner(actor: AccessActor, classId: string, learnerId: string, workspaceId?: string, request?: AuthenticatedPlatformRequest, username?: string) {
    return this.mutate(actor, classId, workspaceId, async (tx, classRow, platformAdmin) => {
      if (!(await this.access.teaching(actor, 'teaching.class.manage', classRow.cloudWorkspaceId!, classId, tx)).ok) throw new ForbiddenException('无权添加学员。');
      if (!classRow.expiresAt || new Date(classRow.expiresAt) <= new Date()) throw new ConflictException('班级已到期或有效期尚未确认。');
      const allowed = await this.authorizedClasses(actor, classRow.cloudWorkspaceId!, 'teaching.class.manage', true, tx);
      const allowedIds = allowed.map(row => row.id);
      const candidate = await tx.platformUser.findFirst({
        where: { id: learnerId, lifecycleType: 'class_managed', accountDeletedAt: null, cloudWorkspaceId: classRow.cloudWorkspaceId! },
        include: {
          ...accountAccessInclude,
          classEnrollments: { where: { legacyReviewRequired: false }, include: { class: { include: { cloudWorkspace: true } } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] },
          roleAssignments: { where: { status: 'active' }, include: { role: true } },
        },
      });
      if (!candidate) throw new NotFoundException('未找到匹配账号。');
      const activeEnrollments = candidate.classEnrollments.filter(row => !row.removedAt && !row.class.deletedAt);
      const anchor = activeEnrollments[0] ?? candidate.classEnrollments[0];
      const inScope = platformAdmin || (activeEnrollments.length
        ? activeEnrollments.some(row => allowedIds.includes(row.classId))
        : Boolean(anchor && allowedIds.includes(anchor.classId)));
      if (!inScope) throw new NotFoundException('未找到匹配账号。');
      if (activeEnrollments.some(row => row.classId === classId)) {
        return { classId, learnerId, added: true };
      }
      await assertNoPendingLearnerIdentityOperations(tx, [learnerId]);
      await protectClassManagedAdministrators(tx, [learnerId]);
      if (!hasCurrentOidcIdentity(candidate) || candidate.accessBlockReasons.some(reason => !isClassBlock(reason))
        || (candidate.status === 'disabled' && !candidate.classDisabledByOperationId)) {
        throw new ConflictException('该账号有人工、外部或身份核验冻结，无法加入班级。');
      }
      const alias = (username?.trim() || activeEnrollments[0]?.username || anchor?.username || candidate.loginUsername).trim();
      const normalizedUsername = normalizeLearnerUsername(alias);
      if (await tx.classEnrollment.count({ where: { classId, removedAt: null, normalizedUsername, legacyReviewRequired: false, userId: { not: learnerId } } })) {
        throw new ConflictException('目标班级已有同名用户名。');
      }
      const enrollment = await tx.classEnrollment.create({ data: { userId: learnerId, classId, username: alias, normalizedUsername } });
      await tx.platformUser.update({ where: { id: learnerId }, data: { lifecycleVersion: { increment: 1 } } });
      await tx.teachingClass.update({ where: { id: classId }, data: { lifecycleVersion: { increment: 1 } } });
      if (request) await recordPlatformAudit(tx, request, 'teaching_learner_add', learnerId, { classId, username: alias, enrollmentId: enrollment.id }, 'teaching_learner');
      return { classId, learnerId, added: true, enrollmentId: enrollment.id };
    });
  }

  async updateLearner(actor: AccessActor, userId: string, input: { displayName?: string }, workspaceId?: string, request?: AuthenticatedPlatformRequest) {
    if (typeof input?.displayName !== 'string') throw new BadRequestException('请填写 80 字以内的学员显示名。');
    const displayName = input.displayName.trim();
    if (!displayName || displayName.length > 80) throw new BadRequestException('请填写 80 字以内的学员显示名。');
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      await lockAuthorization(tx);
      const workspace = await this.workspace(actor, workspaceId, true, tx);
      const user = await tx.platformUser.findUnique({ where: { id: userId }, include: learnerInclude });
      if (!user || user.accountDeletedAt || user.lifecycleType !== 'class_managed' || user.cloudWorkspaceId !== workspace.id) {
        throw new NotFoundException('学员不存在。');
      }
      await protectClassManagedAdministrators(tx, [userId]);
      const decision = await this.access.teaching(actor, 'teaching.class.manage', workspace.id, undefined, tx);
      const workspaceWide = (decision.workspaceWide || decision.platformAdmin) && decision.ok;
      if (!workspaceWide) {
        const active = user.classEnrollments.filter(row => !row.removedAt && !row.class.deletedAt);
        const targetClassIds = active.length ? active.map(row => row.classId) : learnerAnchor(user) ? [learnerAnchor(user)!.classId] : [];
        let allowed = false;
        for (const classId of targetClassIds) {
          try {
            await this.manageable(actor, classId, workspaceId, 'teaching.class.manage', tx, true);
            allowed = true;
            break;
          } catch { /* try next active class */ }
        }
        if (!allowed) throw new ForbiddenException('无权修改该学员资料。');
      }
      const updated = await tx.platformUser.update({
        where: { id: userId },
        data: { displayName, identityProfileVersion: { increment: 1 } },
        include: learnerInclude,
      });
      if (request) {
        await recordPlatformAudit(tx, request, 'teaching_learner_rename', userId,
          { before: { displayName: user.displayName }, after: { displayName } }, 'teaching_learner');
      }
      return { ...presentLearner(updated), accountActions: learnerAccountActions(updated, actor.id, await this.access.grants(actor.id, tx)) };
    }));
  }

  async removeLearner(actor: AccessActor, classId: string, learnerId: string, workspaceId?: string, request?: AuthenticatedPlatformRequest) {
    return this.mutate(actor, classId, workspaceId, async (tx, classRow) => {
      if (!classRow.activeLearnerIds.includes(learnerId)) throw new NotFoundException('学员不在当前班级中。');
      await assertNoPendingLearnerIdentityOperations(tx, [learnerId]);
      await protectClassManagedAdministrators(tx, [learnerId]);
      const removed = await tx.classEnrollment.updateMany({ where: { classId, userId: learnerId, removedAt: null }, data: { removedAt: new Date() } });
      if (!removed.count) throw new NotFoundException('学员不在当前班级中。');
      await tx.platformUser.update({ where: { id: learnerId }, data: { lifecycleVersion: { increment: 1 } } });
      await tx.teachingClass.update({ where: { id: classId }, data: { lifecycleVersion: { increment: 1 } } });
      if (request) await recordPlatformAudit(tx, request, 'teaching_learner_remove', learnerId, { classId }, 'teaching_learner');
      return { classId, learnerId, removed: true };
    });
  }

  async learnerDetail(actor: AccessActor, userId: string, workspaceId?: string) {
    return runInSystemCloudWorkspaceScope(async () => {
      const fixedId = await this.workspaceId(actor, workspaceId);
      const user = await this.prisma.platformUser.findUnique({ where: { id: userId }, include: learnerInclude });
      if (!user || user.accountDeletedAt || user.lifecycleType !== 'class_managed' || user.cloudWorkspaceId !== fixedId) throw new NotFoundException('学员不存在。');
      const decision = await this.access.teaching(actor, 'teaching.class.read', fixedId);
      const workspaceWide = (decision.workspaceWide || decision.platformAdmin) && decision.ok;
      const active = user.classEnrollments.filter(row => !row.removedAt && !row.class.deletedAt);
      const anchor = learnerAnchor(user);
      if (!workspaceWide) {
        const candidateClassIds = active.length ? active.map(row => row.classId) : anchor ? [anchor.classId] : [];
        if (!candidateClassIds.length) throw new NotFoundException('学员不存在。');
        let readable = false;
        for (const cid of candidateClassIds) {
          try { await this.manageable(actor, cid, workspaceId, 'teaching.class.read'); readable = true; break; } catch { /* check next class */ }
        }
        if (!readable) throw new NotFoundException('学员不存在。');
      }
      const classIds = workspaceWide ? null : new Set((await this.authorizedClasses(actor, workspaceId, 'teaching.class.read')).map(row => row.id));
      const visible = user.classEnrollments.filter(row => decision.platformAdmin || row.class.cloudWorkspaceId === fixedId && (!classIds || classIds.has(row.classId)));
      const sync = await this.prisma.classIdentityOperation.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 10 });
      return { ...presentLearner(user), accountActions: learnerAccountActions(user, actor.id, await this.access.grants(actor.id)),
        history: visible.map(row => ({ classId: row.classId, className: row.class.name, createdAt: row.createdAt, removedAt: row.removedAt })),
        syncSummary: { pending: sync.filter(row => !['completed', 'superseded', 'blocked'].includes(row.state)).length,
          failed: sync.filter(row => row.state === 'blocked' || row.errorCode).length },
        sync: sync.map(row => ({ id: row.id, state: row.state, stage: row.stage, errorCode: row.errorCode, updatedAt: row.updatedAt })) };
    });
  }

  async transferLearner(actor: AccessActor, classId: string, userId: string, input: { targetClassId?: string; username?: string; expectedVersion?: number; targetExpectedVersion?: number }, workspaceId?: string, request?: AuthenticatedPlatformRequest) {
    return this.mutate(actor, classId, workspaceId, async (tx, source) => {
      expectedVersion(input.expectedVersion, source.lifecycleVersion!);
      if (!input.targetClassId || input.targetClassId === classId) throw new BadRequestException('请选择不同的目标班级。');
      const target = await this.manageable(actor, input.targetClassId, workspaceId, 'teaching.class.manage', tx, true);
      expectedVersion(input.targetExpectedVersion, target.lifecycleVersion!);
      if (source.cloudWorkspaceId !== target.cloudWorkspaceId) throw new NotFoundException('目标班级不存在。');
      return this.moveLearner(tx, actor, source, target, userId, input.username, request);
    });
  }

  async restoreLearner(actor: AccessActor, classId: string, userId: string, input: { username?: string; expectedVersion?: number }, workspaceId?: string, request?: AuthenticatedPlatformRequest) {
    return this.mutate(actor, classId, workspaceId, async (tx, target) => {
      expectedVersion(input.expectedVersion, target.lifecycleVersion!);
      const previous = await tx.classEnrollment.findFirst({ where: { userId, removedAt: { not: null }, legacyReviewRequired: false }, orderBy: { removedAt: 'desc' } });
      if (!previous || await tx.classEnrollment.count({ where: { userId, removedAt: null } })) throw new ConflictException('学员不处于待分班状态，请使用调班流程。');
      const historical = await tx.teachingClass.findUnique({ where: { id: previous.classId }, include: classInclude });
      const canManageWorkspace = (await this.access.teaching(actor, 'teaching.class.scope_all', target.cloudWorkspaceId!, undefined, tx)).ok;
      const source = canManageWorkspace && historical && historical.cloudWorkspaceId === target.cloudWorkspaceId
        ? toSnapshot(historical) : await this.manageable(actor, previous.classId, workspaceId, 'teaching.class.manage', tx, true);
      return this.moveLearner(tx, actor, source, target, userId, input.username ?? previous.username ?? undefined, request, true);
    });
  }

  private async moveLearner(tx: Prisma.TransactionClient, actor: AccessActor, source: ClassSnapshot, target: ClassSnapshot, userId: string, username?: string, request?: AuthenticatedPlatformRequest, restore = false) {
    if (!target.expiresAt || new Date(target.expiresAt) <= new Date()) throw new ConflictException('目标班级已到期或期限未确认。');
    const user = await tx.platformUser.findUnique({ where: { id: userId }, include: accountAccessInclude });
    const current = user?.classEnrollments.find(item => item.classId === source.id);
    if (!user || user.lifecycleType !== 'class_managed' || user.cloudWorkspaceId !== target.cloudWorkspaceId || (!restore && !current)) throw new NotFoundException('学员不存在。');
    if (user.classEnrollments.some(item => item.classId === target.id && !item.removedAt)) throw new ConflictException('学员已加入目标班级。');
    await assertNoPendingLearnerIdentityOperations(tx, [userId]);
    if (!hasCurrentOidcIdentity(user) || user.accessBlockReasons.some(reason => !isClassBlock(reason)) || user.status === 'disabled' && !user.classDisabledByOperationId) throw new ConflictException('账号有人工、外部或身份核验冻结，不能通过调班恢复。');
    const alias = username ?? current?.username;
    const normalizedUsername = normalizeLearnerUsername(alias);
    if (await tx.classEnrollment.count({ where: { classId: target.id, removedAt: null, normalizedUsername, legacyReviewRequired: false, userId: { not: userId } } })) throw new ConflictException('目标班级已有同名用户名，请修改后再调班。');
    if (!restore) await tx.classEnrollment.update({ where: { id: current!.id }, data: { removedAt: new Date() } });
    const enrollment = await tx.classEnrollment.create({ data: { userId, classId: target.id, username: alias!, normalizedUsername } });
    await tx.platformUser.update({ where: { id: userId }, data: { lifecycleVersion: { increment: 1 }, credentialVersion: { increment: 1 } } });
    await tx.identityAccountOperation.updateMany({ where: { targetUserId: userId, encryptedCredential: { not: null } }, data: { encryptedCredential: null } });
    await tx.teachingClass.updateMany({ where: { id: { in: [...new Set([source.id, target.id])] } }, data: { lifecycleVersion: { increment: 1 } } });
    if (request) await recordPlatformAudit(tx, request, restore ? 'teaching_learner_restore' : 'teaching_learner_transfer', userId,
      { sourceClassId: source.id, targetClassId: target.id, username: alias!, enrollmentId: enrollment.id }, 'teaching_learner');
    return { userId, sourceClassId: source.id, targetClassId: target.id, enrollmentId: enrollment.id, username: alias, restored: restore, identitySyncPending: user.accessBlockReasons.some(isClassBlock) };
  }

  private async impact(tx: Prisma.TransactionClient, snapshot: ClassSnapshot, date: Date) {
    const now = new Date();
    const [enrollments, tasks, instances] = await Promise.all([
      tx.classEnrollment.findMany({ where: { classId: snapshot.id, removedAt: null }, select: { id: true, userId: true, aliasVersion: true }, orderBy: { id: 'asc' } }),
      tx.theoryAssessmentTask.findMany({ where: { classId: snapshot.id, publishedAt: { not: null }, closesAt: { gt: new Date(Math.max(+now, +date)) } },
        select: { id: true, revision: true, opensAt: true }, orderBy: { id: 'asc' } }),
      tx.rangeInstance.findMany({ where: { teachingAttempt: { participant: { task: { classId: snapshot.id } } }, teachingPaperItemId: { not: null },
        status: { in: ['running','creating','pending_create'] }, OR: [{ expiresAt: null }, { expiresAt: { gt: date } }] }, select: { id: true }, orderBy: { id: 'asc' } }),
    ]);
    const token = createHash('sha256').update(JSON.stringify({ id: snapshot.id, version: snapshot.lifecycleVersion, expiresAt: date.toISOString(), enrollments, tasks, instances })).digest('hex');
    const openTaskCount = tasks.filter(task => task.opensAt <= now).length;
    return { lifecycleVersion: snapshot.lifecycleVersion, impactToken: token, expiresAt: date.toISOString(), affectedLearnerCount: enrollments.length, learnerCount: enrollments.length,
      openTaskCount, scheduledTaskCount: tasks.length - openTaskCount, runningInstanceCount: instances.length, taskIntegration: 'available' as const };
  }

  private teacherScopeLookup(tx: Prisma.TransactionClient) {
    const scopes = new Map<string, ReturnType<PlatformAccessService['teachingScope']>>();
    return async (userId: string, workspaceId: string, classId: string) => {
      const key = JSON.stringify([userId, workspaceId]);
      let scope = scopes.get(key);
      if (!scope) {
        scope = this.access.teachingScope({ id: userId, role: 'user' }, workspaceId, tx);
        scopes.set(key, scope);
      }
      return (await scope).allows('teaching.class.manage', classId);
    };
  }

  private async present(row: ClassRow, tx: Prisma.TransactionClient = this.prisma) {
    const [result] = await this.presentRows([row], tx);
    return result;
  }

  private async presentRows(rows: ClassRow[], tx: Prisma.TransactionClient = this.prisma, teacherCanManage = this.teacherScopeLookup(tx)) {
    if (!rows.length) return [];
    return runInSystemCloudWorkspaceScope(async () => {
      const learnerIds = [...new Set(rows.flatMap(row => row.enrollments.map(seat => seat.userId)))];
      const [classOps, accountOps] = await Promise.all([
        tx.classIdentityOperation.findMany({ where: { classId: { in: rows.map(row => row.id) }, state: { notIn: ['completed', 'superseded'] } },
          select: { classId: true, state: true, errorCode: true } }),
        learnerIds.length ? tx.identityAccountOperation.groupBy({ by: ['targetUserId'], where: { targetUserId: { in: learnerIds },
          state: { notIn: ['completed', 'failed', 'superseded'] } }, _count: { _all: true } }) : [],
      ]);
      const counts = new Map<string, { pending: number; failed: number }>();
      for (const op of classOps) {
        if (op.classId === null) continue;
        const count = counts.get(op.classId) ?? { pending: 0, failed: 0 };
        if (op.state !== 'blocked') count.pending++;
        if (op.errorCode || op.state === 'blocked') count.failed++;
        counts.set(op.classId, count);
      }
      const pendingByUser = new Map(accountOps.map(op => [op.targetUserId, op._count._all]));
      return Promise.all(rows.map(async row => {
        const snapshot = toSnapshot(row);
        const teachers = await Promise.all(row.teachers.map(async seat => ({
          id: seat.userId, loginUsername: seat.user.loginUsername, displayName: seat.user.displayName, status: seat.user.status,
          effective: seat.user.lifecycleType === 'staff' && await teacherCanManage(seat.userId, row.cloudWorkspaceId!, row.id),
        })));
        const count = counts.get(row.id);
        let pending = count?.pending ?? 0;
        for (const id of new Set(snapshot.activeLearnerIds)) pending += pendingByUser.get(id) ?? 0;
        return { ...presentClass(snapshot), createdAt: row.createdAt, createdBy: row.createdBy, lifecycleVersion: row.lifecycleVersion, teachers,
          takeoverRequired: row.takeoverRequired || !teachers.some(teacher => teacher.effective),
          status: !row.cloudWorkspaceId || !row.expiresAt ? 'pending' as const : row.expiresAt <= new Date() ? 'expired' as const : 'active' as const,
          syncSummary: { pending, failed: count?.failed ?? 0 } };
      }));
    });
  }

  // Shared with import preview, execution and export so none can bypass class binding or membership.
  async authorizedClasses(actor: AccessActor, workspaceId: string | undefined, permission: PermissionKey, write = false, db: Prisma.TransactionClient = this.prisma) {
    return runInSystemCloudWorkspaceScope(async () => {
      const where = await this.authorizedClassWhere(actor, workspaceId, permission, write, db);
      return db.teachingClass.findMany({ where, include: classInclude, orderBy: { createdAt: 'asc' } });
    });
  }

  async authorizedClassWhere(actor: AccessActor, workspaceId: string | undefined, permission: PermissionKey, write = false, db: Prisma.TransactionClient = this.prisma): Promise<Prisma.TeachingClassWhereInput> {
    return (await this.authorizedClassScope(actor, workspaceId, [permission], write, db)).where;
  }

  async authorizedClassScope(actor: AccessActor, workspaceId: string | undefined, permissions: readonly PermissionKey[], write: boolean,
    db: Prisma.TransactionClient, match: 'any' | 'all' = 'any') {
    return runInSystemCloudWorkspaceScope(async () => {
      const workspace = await this.workspace(actor, workspaceId, write, db);
      const scope = await this.access.teachingScope(actor, workspace.id, db);
      const where: Prisma.TeachingClassWhereInput = { deletedAt: null, cloudWorkspaceId: workspace.id };
      if (!permissions.length) throw new ForbiddenException('未指定教学管理权限。');
      const groups = match === 'all' ? permissions.map(permission => [permission]) : [permissions];
      const classFilters: Prisma.TeachingClassWhereInput[] = [];
      for (const group of groups) {
        if (group.some(permission => scope.allows(permission))) continue;
        const ids = [
          ...new Set(
            scope.grants
              .filter(
                grant =>
                  grant.scopeType === 'class' &&
                  grant.scopeId &&
                  group.some(permission => scope.allows(permission, grant.scopeId)),
              )
              .map(grant => grant.scopeId),
          ),
        ];
        if (!scope.member || !ids.length) throw new ForbiddenException('当前账号没有该云空间的教学管理权限。');
        classFilters.push({ id: { in: ids } });
      }
      if (classFilters.length) where.AND = classFilters;
      if (!scope.workspaceWide && !scope.platformAdmin) where.teachers = { some: { userId: actor.id } };
      return { scope, where, workspaceId: workspace.id };
    });
  }

  async authorizeClassAccess(
    actor: AccessActor,
    id: string,
    workspaceId: string | undefined,
    permissions: readonly PermissionKey[],
    db: Prisma.TransactionClient = this.prisma,
    write = false,
  ) {
    return runInSystemCloudWorkspaceScope(async () => {
      const row = await db.teachingClass.findUnique({
        where: { id },
        select: {
          id: true, name: true, code: true, expiresAt: true, cloudWorkspaceId: true, deletedAt: true,
          teachers: { where: { userId: actor.id }, select: { userId: true } },
        },
      });
      if (!row || row.deletedAt || !row.cloudWorkspaceId) throw new NotFoundException('班级不存在，请选择其所属云空间。');
      if (workspaceId !== undefined && (!workspaceId.trim() || workspaceId.length > 192)) throw new BadRequestException('云空间标识无效。');
      const scope = await this.access.teachingScope(actor, row.cloudWorkspaceId, db);
      let resolvedWorkspaceId: string;
      if (scope.platformAdmin) {
        if (!workspaceId) throw new BadRequestException('请先选择云空间。');
        resolvedWorkspaceId = workspaceId.trim();
      } else {
        if (scope.userStatus !== 'active' || !scope.userWorkspaceId || (workspaceId !== undefined && workspaceId.trim() !== scope.userWorkspaceId)) {
          throw new ForbiddenException('当前账号尚未绑定业务空间或无权访问该空间。');
        }
        resolvedWorkspaceId = scope.userWorkspaceId;
      }
      const workspace = await db.cloudWorkspace.findUnique({
        where: { id: resolvedWorkspaceId },
        select: { id: true, archivedAt: true, isReadOnly: true, accountUid: true },
      });
      if (!workspace || workspace.archivedAt) throw new NotFoundException('云空间不存在或已归档。');
      if (write && (workspace.isReadOnly || !workspace.accountUid)) {
        throw new ForbiddenException('当前云空间为只读或尚未确认，不能写入教学数据。');
      }
      if (row.cloudWorkspaceId !== workspace.id) throw new NotFoundException('班级不存在，请选择其所属云空间。');
      const hasAny = permissions.some(permission => scope.allows(permission, id));
      const canManage = scope.workspaceWide || scope.platformAdmin || row.teachers.length > 0;
      if (!hasAny || !canManage || !scope.allows('module.teaching.access', id)) {
        throw new NotFoundException('班级不存在。');
      }
      return {
        target: {
          id: row.id,
          name: row.name,
          code: row.code,
          expiresAt: row.expiresAt?.toISOString() ?? null,
          cloudWorkspaceId: row.cloudWorkspaceId,
        },
        allows: scope.allows,
      };
    });
  }

  async manageable(actor: AccessActor, id: string, workspaceId: string | undefined, permission: PermissionKey = 'teaching.class.manage', db: Prisma.TransactionClient = this.prisma, write = false) {
    return runInSystemCloudWorkspaceScope(async () => {
      const row = await db.teachingClass.findUnique({ where: { id }, include: classInclude });
      if (!row || row.deletedAt || !row.cloudWorkspaceId) throw new NotFoundException('班级不存在，请选择其所属云空间。');
      const workspace = await this.workspace(actor, workspaceId, write, db);
      if (row.cloudWorkspaceId !== workspace.id) throw new NotFoundException('班级不存在，请选择其所属云空间。');
      const decision = await this.access.teaching(actor, permission, row.cloudWorkspaceId, id, db);
      const snapshot = toSnapshot(row);
      if (!decision.ok || !canManageClass(snapshot, actor.id, decision.workspaceWide || decision.platformAdmin)) throw new NotFoundException('班级不存在。');
      return snapshot;
    });
  }

  learnerScope(workspaceId: string, classIds: string[], platformAdmin: boolean): Prisma.PlatformUserWhereInput {
    const activeClass = { removedAt: null, class: { deletedAt: null } } satisfies Prisma.ClassEnrollmentWhereInput;
    return { AND: [
      { cloudWorkspaceId: workspaceId, accountDeletedAt: null },
      { NOT: { classEnrollments: { some: { ...activeClass, OR: [{ classId: { notIn: classIds } },
        { class: { OR: [{ cloudWorkspaceId: null }, { cloudWorkspaceId: { not: workspaceId } }] } }] } } } },
      ...(platformAdmin ? [] : [{ OR: [
        { AND: [{ classEnrollments: { none: activeClass } }, { workspaceMemberships: { some: { cloudWorkspaceId: workspaceId } } }] },
        { classEnrollments: { some: { ...activeClass, classId: { in: classIds }, class: { deletedAt: null, cloudWorkspaceId: workspaceId } } } },
      ] }]),
    ] };
  }

  private async listRows(actor: AccessActor, workspaceId?: string, scope?: string) {
    if (scope !== undefined && scope !== 'all') throw new BadRequestException('查询范围无效。');
    if (scope === 'all') {
      await this.assertPlatformAdmin(actor);
      return runInSystemCloudWorkspaceScope(() => this.prisma.teachingClass.findMany({ where: { deletedAt: null }, include: classInclude, orderBy: { createdAt: 'asc' } }));
    }
    return this.authorizedClasses(actor, workspaceId, 'teaching.class.read');
  }

  async workspaceId(actor: AccessActor, requestedId?: string, db: Prisma.TransactionClient = this.prisma) {
    return runInSystemCloudWorkspaceScope(async () => {
      if (requestedId !== undefined && (!requestedId.trim() || requestedId.length > 192)) throw new BadRequestException('云空间标识无效。');
      if (await this.isAdmin(actor, db)) {
        if (!requestedId) throw new BadRequestException('请先选择云空间。');
        return requestedId.trim();
      }
      const user = await db.platformUser.findUnique({ where: { id: actor.id } });
      if (!user || user.status !== 'active' || !user.cloudWorkspaceId || requestedId !== undefined && requestedId.trim() !== user.cloudWorkspaceId) {
        throw new ForbiddenException('当前账号尚未绑定业务空间或无权访问该空间。');
      }
      return user.cloudWorkspaceId;
    });
  }

  private async workspace(actor: AccessActor, id: string | undefined, write: boolean, db: Prisma.TransactionClient) {
    const resolvedId = await this.workspaceId(actor, id, db);
    const workspace = await db.cloudWorkspace.findUnique({ where: { id: resolvedId } });
    if (!workspace || workspace.archivedAt) throw new NotFoundException('云空间不存在或已归档。');
    if (write && (workspace.isReadOnly || !workspace.accountUid)) throw new ForbiddenException('当前云空间为只读或尚未确认，不能写入教学数据。');
    return workspace;
  }

  private async isAdmin(actor: AccessActor, db: Prisma.TransactionClient = this.prisma) {
    return runInSystemCloudWorkspaceScope(async () => {
      if (platformRbacMode() !== 'enforce' || !isPlatformAdmin(await this.access.grants(actor.id, db), actor.id, false, 'enforce')) return false;
      const user = await db.platformUser.findUnique({ where: { id: actor.id }, include: accountAccessInclude });
      return Boolean(user && hasCurrentOidcIdentity(user) && !accountAccessIssue(user));
    });
  }

  private async assertPlatformAdmin(actor: AccessActor, db: Prisma.TransactionClient = this.prisma) {
    if (!await this.isAdmin(actor, db)) throw new ForbiddenException('仅平台管理员可查看全部云空间或确认旧班归属。');
  }

  private mutate<T>(actor: AccessActor, id: string, workspaceId: string | undefined,
    work: (tx: Prisma.TransactionClient, row: ClassSnapshot, platformAdmin: boolean) => Promise<T>) {
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      await lockAuthorization(tx);
      const row = await this.manageable(actor, id, workspaceId, 'teaching.class.manage', tx, true);
      const access = await this.access.teaching(actor, 'teaching.class.manage', row.cloudWorkspaceId!, id, tx);
      return work(tx, row, access.workspaceWide || access.platformAdmin);
    }));
  }
}

function className(name: string) {
  if (typeof name !== 'string') throw new BadRequestException('班级名称无效。');
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 80) throw new ConflictException('请填写 80 字以内的班级名称。');
  return trimmed;
}

function toSnapshot(row: Prisma.TeachingClassGetPayload<{ include: typeof classInclude }>): ClassSnapshot {
  return { id: row.id, name: row.name, code: row.code, expiresAt: row.expiresAt?.toISOString() ?? null, cloudWorkspaceId: row.cloudWorkspaceId, cloudWorkspace: row.cloudWorkspace,
    lifecycleVersion: row.lifecycleVersion, createdByUserId: row.createdByUserId, deletedAt: row.deletedAt?.toISOString() ?? null,
    teacherIds: row.teachers.map(teacher => teacher.userId), activeLearnerIds: row.enrollments.map(enrollment => enrollment.userId), openTaskCount: 0, scheduledTaskCount: 0 };
}

function toCandidate(user: { id: string; classEnrollments: { username: string | null; normalizedUsername: string | null }[]; loginUsername: string; displayName: string | null; studentNo: string | null; status: 'active' | 'disabled'; roleAssignments: { role: { key: string } }[] }): LearnerCandidate {
  return { id: user.id, username: user.classEnrollments[0]?.normalizedUsername ?? user.loginUsername, displayName: user.displayName, studentNo: user.studentNo,
    status: user.status, roleKeys: user.roleAssignments.map(assignment => assignment.role.key) };
}

function presentClass(row: ClassSnapshot) {
  return { id: row.id, name: row.name, code: row.code, expiresAt: row.expiresAt ?? null, cloudWorkspaceId: row.cloudWorkspaceId ?? null, cloudWorkspace: row.cloudWorkspace ?? null,
    workspaceBindingStatus: row.cloudWorkspaceId ? 'bound' as const : 'pending' as const,
    createdByUserId: row.createdByUserId, teacherIds: row.teacherIds, learnerCount: row.activeLearnerIds.length };
}

function rejectClass(code: string, message = ''): never {
  if (code === 'confirm_self_unbind') throw new ConflictException(message || '解除自己的绑定后，将失去该班管理入口。请确认后再提交。');
  if (code === 'last_teacher') throw new ConflictException('班级至少保留一位老师。');
  if (code === 'open_tasks') throw new ConflictException('请先处理未结束或定时任务。');
  throw new NotFoundException('班级不存在。');
}

function classExpiry(value: unknown, future = true) {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) throw new BadRequestException('请设置带明确时区的班级过期时间。');
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || future && date <= new Date()) throw new BadRequestException('班级过期时间须晚于当前时间。');
  return date;
}

function expectedVersion(value: unknown, current: number) { if (!Number.isInteger(value) || value !== current) throw new ConflictException('班级资料或成员已变化，请刷新后操作。'); }

function pagination(query: PageQuery) {
  const page = Number(query.page ?? 1), pageSize = Number(query.pageSize ?? 25);
  if (!Number.isInteger(page) || page < 1 || page > 10000 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) throw new BadRequestException('分页条件无效。');
  return { page, pageSize };
}

function validateSearch(search: unknown) {
  if (search !== undefined && (typeof search !== 'string' || search.length > 192)) throw new BadRequestException('搜索条件无效。');
}

const learnerInclude = { roleAssignments: { include: { role: { include: { permissions: true } } } }, classTeacherSeats: true, classEnrollments: { where: { legacyReviewRequired: false },
  include: { class: { include: { cloudWorkspace: { select: { id: true, displayName: true, provider: true } } } } },
  orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }] } } satisfies Prisma.PlatformUserInclude;
type ManagedLearnerRow = Prisma.PlatformUserGetPayload<{ include: typeof learnerInclude }>;
function learnerAnchor(user: ManagedLearnerRow) {
  return user.classEnrollments.find(row => !row.removedAt) ?? user.classEnrollments[0];
}
function presentLearner(user: ManagedLearnerRow) {
  const now = new Date();
  const active = user.classEnrollments.filter(row => !row.removedAt && !row.class.deletedAt);
  const current = active.find(row => row.class.expiresAt && row.class.expiresAt > now) ?? active[0];
  const anchor = current ?? learnerAnchor(user);
  const latestExpiry = active.reduce<Date | null>((best, row) => {
    if (!row.class.expiresAt) return best;
    return !best || row.class.expiresAt > best ? row.class.expiresAt : best;
  }, null);
  const accountState = !active.length ? 'unassigned' : !latestExpiry || latestExpiry <= now ? 'expired'
    : user.status !== 'active' || user.accessBlockReasons.length ? 'disabled' : 'active';
  return { id: user.id, username: current?.username ?? anchor?.username ?? user.loginUsername, displayName: user.displayName,
    studentNo: user.studentNo, email: user.email, status: user.status, accountState, lifecycleVersion: user.lifecycleVersion,
    accountLifecycle: user.lifecycleType, accessBlockReasons: user.accessBlockReasons,
    currentClassId: current?.classId ?? null, expiresAt: latestExpiry?.toISOString() ?? null,
    previousClass: !active.length && anchor ? { id: anchor.classId, name: anchor.class.name, code: anchor.class.code } : null,
    classes: active.map(row => ({ id: row.classId, name: row.class.name, code: row.class.code, current: true,
      expiresAt: row.class.expiresAt?.toISOString() ?? null, cloudWorkspaceId: row.class.cloudWorkspaceId,
      cloudWorkspace: row.class.cloudWorkspace, workspaceBindingStatus: row.class.cloudWorkspaceId ? 'bound' as const : 'pending' as const })) };
}
