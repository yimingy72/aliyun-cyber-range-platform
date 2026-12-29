import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException,
  OnModuleDestroy, OnModuleInit, ServiceUnavailableException,
} from '@nestjs/common';
import type { IdentityAccountOperation, Prisma } from '@aliyun-cyber-range/database/generated/client';
import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';

import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { assertAuthorizationManagers, assertNoPendingLearnerIdentityOperations, hasCurrentOidcIdentity, lockAuthorization } from '../authorization/authorization-invariants';
import { effectivePermissions, platformRbacMode } from '../authorization/permission-catalog';
import { compatibleRoleScope, hasTeachingPermission, isPlatformAdmin, modulesFor, permissionsForTarget, type AccessGrant } from '../authorization/platform-access';
import { PlatformAccessService } from '../authorization/platform-access.service';
import { recordPlatformAudit } from '../authorization/platform-audit';
import { resolveOidcIssuer } from '../config/platform-public-url';
import { PrismaService } from '../database/prisma.service';
import { learnerAccountActions, ordinaryLearnerIssue } from '../teaching/learner-account-policy';
import { readLearnerPassword } from '../teaching/learner-password-read';
import { credentialExpiry, credentialFingerprint, decryptIdentityCredential, encryptIdentityCredential, identityPassword } from './identity-credential';
import { provisioningBlocksAccess } from './import-policy';
import { IdentityDirectoryPreRequestError, IdentityDirectoryTimeout, KeycloakAccountProvisioner } from './keycloak-account-provisioner';
import type {
  AccountRoleInputDto, AdoptPlatformAccountDto, CreatePlatformAccountDto, PlatformAccountPasswordDto,
  PlatformAccountStatusDto, ReconcilePlatformAccountOperationDto, UpdatePlatformAccountDto,
} from './platform-account.dto';
import { accountAuditFilter, auditDetails, auditSnapshotName, auditTargetKind, auditText, isAuditAccount } from './platform-audit-view';
import {
  assertCurrentPasswordOperation, clearOlderSavedPasswords, hasReadablePassword, latestPasswordOperation,
  passwordUnavailable, readSavedPassword, savedPasswordData,
} from './saved-password-record';

const accountInclude = {
  ...accountAccessInclude,
  cloudWorkspace: { select: { id: true, displayName: true, provider: true } },
  roleAssignments: { include: { role: { include: { permissions: true } } } },
  permissionOverrides: { orderBy: { permission: 'asc' } },
  classTeacherSeats: { include: { class: true } },
} satisfies Prisma.PlatformUserInclude;

type Req = AuthenticatedPlatformRequest;
type Tx = Prisma.TransactionClient;
type Account = Prisma.PlatformUserGetPayload<{ include: typeof accountInclude }>;
type ManagedAccessAccount = Prisma.PlatformUserGetPayload<{ include: typeof accountAccessInclude }>;
type SavedRole = { roleKey: string; scopeType: 'platform' | 'workspace' | 'class'; scopeId: string; expectedRevision: number };
type OperationData = {
  username?: string; beforeUsername?: string; displayName?: string; cloudWorkspaceId?: string;
  roles?: SavedRole[]; status?: 'active' | 'disabled'; enabled?: boolean; confirmExternalDisabled?: boolean;
  affectedClasses?: Array<{ id: string; name: string }>; beforeDisplayName?: string | null; teacherWorkspaceId?: string;
};
type AccountView = 'platform' | 'learners';

const terminal = new Set(['completed', 'failed', 'superseded']);
const NOT_TERMINAL = { notIn: [...terminal] };
const CLEAR_LEASE = { errorCode: null, executionToken: null, leaseExpiresAt: null } as const;
const PLATFORM_ADMIN_ASSIGNMENT = { status: 'active' as const, scopeType: 'platform' as const, role: { key: 'platform_admin' } };
const pendingReason = 'identity_sync_pending';
const manualReason = 'manual_disabled';
const passwordReason = 'password_reset_pending';

@Injectable()
export class PlatformAccountsService implements OnModuleInit, OnModuleDestroy {
  private cleanupTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly prisma: PrismaService, private readonly access: PlatformAccessService, private readonly directory: KeycloakAccountProvisioner) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    this.cleanupTimer = setInterval(() => void this.cleanupExpiredCredentials().catch(() => undefined), 60_000);
    this.cleanupTimer.unref();
    void this.cleanupExpiredCredentials().catch(() => undefined);
  }

  onModuleDestroy() { if (this.cleanupTimer) clearInterval(this.cleanupTimer); }

  private inSystem<T>(run: () => Promise<T>) { return runInSystemCloudWorkspaceScope(run); }

  private inSystemTx<T>(run: (tx: Tx) => Promise<T>, options?: Parameters<PrismaService['$transaction']>[1]) {
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(run, options));
  }

  private async createIntentOperation(tx: Tx, request: Req, data: Prisma.IdentityAccountOperationUncheckedCreateInput) {
    const operation = await tx.identityAccountOperation.create({ data });
    await this.intentAudit(tx, request, operation);
    return operation;
  }

  cleanupExpiredCredentials() {
    return this.inSystemTx(async (tx) => {
      await lockAuthorization(tx);
      const candidates = await tx.identityAccountOperation.findMany({
        where: {
          state: 'completed', type: { in: ['create', 'password', 'learner_create', 'learner_password'] },
          encryptedCredential: { not: null }, savedEncryptedCredential: null, credentialClaimedAt: null, credentialExpiresAt: { gt: new Date() },
        },
      });
      const users = await tx.platformUser.findMany({ where: { id: { in: candidates.map((op) => op.targetUserId) } }, include: accountAccessInclude });
      for (const op of candidates) {
        const user = users.find((a) => a.id === op.targetUserId);
        if (!user || accountAccessIssue(user) || user.credentialVersion !== op.credentialVersion || !hasReadablePassword(op, user)) continue;
        const version = op.type === 'learner_create' ? 1 : op.credentialVersion!;
        try {
          await readSavedPassword(tx, op, user, credentialContext(op.id, user.id, op.type, version, op.credentialExpiresAt!));
        } catch (error) {
          if (!(error instanceof ConflictException) && !(error instanceof ServiceUnavailableException)) throw error;
        }
      }
      return tx.identityAccountOperation.updateMany({ where: { encryptedCredential: { not: null }, credentialExpiresAt: { lte: new Date() } }, data: { encryptedCredential: null } });
    }, { timeout: 45000 });
  }

  async list(request: AuthenticatedPlatformRequest, query: Record<string, string> = {}) {
    return this.inSystem(async () => {
      await this.assertAdmin(request);
      const { page, pageSize } = pagination(query);
      const where: Prisma.PlatformUserWhereInput = { accountDeletedAt: null };
      const requestedView = accountView(query.view);
      const now = new Date();
      const workspaceId = await this.directoryWorkspace(request, query.workspaceId ?? request.headers['x-cloud-workspace-id']);
      const view = requestedView ?? (workspaceId && !query.workspaceId ? 'platform' : undefined);
      const filters: Prisma.PlatformUserWhereInput[] = [];

      if (view) filters.push(accountDirectoryWhere(view, workspaceId ?? null));
      if (view === 'learners' && query.classId) {
        if (typeof query.classId !== 'string' || query.classId.length > 192) throw new BadRequestException('班级筛选无效。');
        filters.push({ classEnrollments: { some: { classId: query.classId, removedAt: null, legacyReviewRequired: false, class: { cloudWorkspaceId: workspaceId ?? null, deletedAt: null } } } });
      }
      if (query.status) {
        if (!['active', 'disabled'].includes(query.status)) throw new BadRequestException('账号状态无效。');
        if (view === 'learners') {
          const available = eligibleLearnerAccount(workspaceId ?? null, now);
          filters.push(query.status === 'active' ? available : { NOT: available });
        } else {
          where.status = query.status as 'active' | 'disabled';
        }
      }
      if (!view && query.lifecycle) {
        if (!['staff', 'class_managed', 'legacy_review'].includes(query.lifecycle)) throw new BadRequestException('账号生命周期无效。');
        where.lifecycleType = query.lifecycle as 'staff' | 'class_managed' | 'legacy_review';
      }
      if (!view && query.workspaceId) where.cloudWorkspaceId = query.workspaceId;
      if (view !== 'learners' && query.roleKey) {
        const role = { status: 'active' as const, role: { key: query.roleKey } };
        if (!view) where.roleAssignments = { some: role };
        else filters.push({ OR: [{ roleAssignments: { some: { ...role, scopeType: 'platform' } } }, ...(workspaceId ? [{ cloudWorkspaceId: workspaceId, roleAssignments: { some: role } }] : [])] });
      }
      if (query.search?.trim()) {
        const contains = query.search.trim().slice(0, 192);
        const text = { contains, mode: 'insensitive' as const };
        where.OR = [
          { loginUsername: text }, { displayName: text }, { id: { contains } },
          ...(view !== 'platform'
            ? [{ classEnrollments: { some: { removedAt: null, username: text, ...(view ? { legacyReviewRequired: false, class: { cloudWorkspaceId: workspaceId, deletedAt: null } } : {}) } } }]
            : []),
        ];
      }
      if (filters.length) where.AND = filters;

      return this.prisma.$transaction(async (tx) => {
        const rows = await tx.platformUser.findMany({ where, include: accountInclude, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * pageSize, take: pageSize });
        const [ops, grants, scopedClassIds, total] = await Promise.all([
          tx.identityAccountOperation.findMany({ where: { targetUserId: { in: rows.map((r) => r.id) } }, orderBy: { createdAt: 'desc' }, distinct: ['targetUserId'] }),
          view === 'learners' && workspaceId ? this.access.grants(request.adminUser.id, tx) : Promise.resolve([]),
          this.resolveScopedClassIds(tx, workspaceId, rows.flatMap((r) => r.roleAssignments)),
          tx.platformUser.count({ where }),
        ]);
        const actorId = request.adminUser.id;
        const items = rows.map((row) => {
          const account = this.accountDto(row, ops.find((op) => op.targetUserId === row.id), view ? (workspaceId ?? null) : workspaceId, now, scopedClassIds);
          if (view !== 'learners' || !workspaceId) return account;
          const canRead = !account.accessIssue && !ordinaryLearnerIssue(row) && account.learnerLogin &&
            hasTeachingPermission(grants, actorId, 'teaching.learner.password.read', workspaceId, account.learnerLogin.classId);
          return { ...account, learnerActions: { viewPassword: Boolean(canRead), delete: learnerAccountActions(row, actorId, grants).allowedActions.delete } };
        });
        return { items, total, page, pageSize };
      }, { isolationLevel: 'RepeatableRead' });
    });
  }

  learnerClasses(request: AuthenticatedPlatformRequest) {
    return this.inSystemTx(async (tx) => {
      await this.assertAdmin(request, tx);
      const workspaceId = await this.directoryWorkspace(request, request.headers['x-cloud-workspace-id'], tx);
      if (!workspaceId) return [];
      return tx.teachingClass.findMany({ where: { cloudWorkspaceId: workspaceId, deletedAt: null }, select: { id: true, name: true, code: true }, orderBy: [{ name: 'asc' }, { code: 'asc' }] });
    });
  }

  private async resolveScopedClassIds(db: Tx, workspaceId: string | undefined, assignments: ReadonlyArray<{ scopeType: string; scopeId: string }>): Promise<string[] | undefined> {
    if (!workspaceId) return undefined;
    const ids = [...new Set(assignments.filter((g) => g.scopeType === 'class' && g.scopeId).map((g) => g.scopeId))];
    if (!ids.length) return undefined;
    return (await db.teachingClass.findMany({ where: { id: { in: ids }, cloudWorkspaceId: workspaceId, deletedAt: null }, select: { id: true } })).map((r) => r.id);
  }

  private directoryWorkspace(request: Req, workspaceId?: string, db: Tx = this.prisma) {
    return currentDirectoryWorkspace(db, request, workspaceId);
  }

  private async assertDirectoryOperation(db: Tx, request: Req, operation: IdentityAccountOperation) {
    const workspaceId = await this.directoryWorkspace(request, request.headers['x-cloud-workspace-id'], db);
    if (!workspaceId) return;
    const target = await db.platformUser.findUnique({ where: { id: operation.targetUserId }, select: { id: true } });
    if (target) {
      if (!(await db.platformUser.count({ where: { id: target.id, ...accountDirectoryScope(workspaceId) } }))) throw new NotFoundException('当前范围内账号操作不存在。');
    } else if ((operation.requestData as OperationData).cloudWorkspaceId && (operation.requestData as OperationData).cloudWorkspaceId !== workspaceId) {
      throw new NotFoundException('当前范围内账号操作不存在。');
    }
  }

  async teacherWorkspace(request: Req, db: Tx = this.prisma, write = false, expectedId?: string) {
    return this.inSystem(async () => {
      const actor = await db.platformUser.findUnique({ where: { id: request.adminUser.id }, select: { cloudWorkspaceId: true } });
      const workspaceId = request.headers['x-cloud-workspace-id'] ?? actor?.cloudWorkspaceId;
      if (!workspaceId || typeof workspaceId !== 'string' || workspaceId.length > 192 || (expectedId && workspaceId !== expectedId)) {
        throw new ForbiddenException('当前账号无权管理此范围的教师。');
      }
      const decision = await this.access.teaching(request.adminUser, 'teaching.teacher.manage', workspaceId, undefined, db);
      if (!decision.ok || !hasTeachingPermission(decision.grants, request.adminUser.id, 'module.teaching.access', workspaceId)) {
        throw new ForbiddenException('当前账号无权管理此范围的教师。');
      }
      const workspace = await db.cloudWorkspace.findUnique({ where: { id: workspaceId } });
      if (!workspace || workspace.archivedAt || (write && (workspace.isReadOnly || !workspace.accountUid))) {
        throw new ForbiddenException('当前教师管理范围不可用或为只读。');
      }
      return workspaceId;
    });
  }

  async listTeachers(request: AuthenticatedPlatformRequest, query: Record<string, string>) {
    const { page, pageSize } = pagination(query);
    if ((page - 1) * pageSize > 2_147_483_647 || (query.status && !['active', 'disabled'].includes(query.status)) || (query.search !== undefined && (typeof query.search !== 'string' || query.search.length > 192))) {
      throw new BadRequestException('教师筛选条件无效。');
    }
    return this.inSystemTx(async (tx) => {
      const workspaceId = await this.teacherWorkspace(request, tx);
      const search = query.search?.trim();
      const where: Prisma.PlatformUserWhereInput = {
        ...teacherWhere(workspaceId),
        ...(query.status ? { status: query.status as 'active' | 'disabled' } : {}),
        ...(search ? { OR: [{ loginUsername: { contains: search, mode: 'insensitive' } }, { displayName: { contains: search, mode: 'insensitive' } }] } : {}),
      };
      const accounts = await tx.platformUser.findMany({ where, include: accountInclude, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * pageSize, take: pageSize });
      const [operations, priorDisables, isAdminActor, total] = await Promise.all([
        tx.identityAccountOperation.findMany({
          where: { OR: [{ targetUserId: { in: accounts.map((a) => a.id) } }, { actorUserId: request.adminUser.id, type: 'create', state: NOT_TERMINAL, requestData: { path: ['teacherWorkspaceId'], equals: workspaceId } }] },
          orderBy: { createdAt: 'desc' }, distinct: ['targetUserId'],
        }),
        tx.identityAccountOperation.findMany({
          where: { id: { in: accounts.flatMap((a) => (a.identityDisabledByOperationId ? [a.identityDisabledByOperationId] : [])) }, type: 'status', state: 'completed', requestData: { path: ['teacherWorkspaceId'], equals: workspaceId } },
          select: { id: true },
        }),
        this.isAdminActor(request, tx),
        tx.platformUser.count({ where }),
      ]);
      let cachedIssuer: string | undefined;
      return {
        items: accounts.map((account) => {
          const operation = operations.find((item) => item.targetUserId === account.id);
          const ownOperation = operation?.actorUserId === request.adminUser.id && (operation.requestData as OperationData).teacherWorkspaceId === workspaceId ? operation : null;
          const pending = Boolean(account.identityActiveOperationId || (operation && !terminal.has(operation.state)));
          const canEdit = !pending && account.id !== request.adminUser.id && account.oidcIssuer === (cachedIssuer ??= this.issuer()) && Boolean(account.oidcSubject);
          return {
            id: account.id, username: account.loginUsername, displayName: account.displayName, status: account.status,
            classes: account.classTeacherSeats.filter((s) => !s.class.deletedAt && s.class.cloudWorkspaceId === workspaceId).map((s) => ({ id: s.class.id, name: s.class.name })),
            version: account.identityProfileVersion, pending, operationId: ownOperation?.id ?? null,
            actions: {
              edit: canEdit, reset: canEdit && !accountAccessIssue(account), disable: canEdit && account.status === 'active' && !accountAccessIssue(account),
              enable: canEdit && account.status === 'disabled' && priorDisables.some((d) => d.id === account.identityDisabledByOperationId) && account.accessBlockReasons.length === 1 && account.accessBlockReasons[0] === manualReason,
            },
          };
        }),
        pending: operations
          .filter((op) => !accounts.some((a) => a.id === op.targetUserId) && op.type === 'create')
          .map((op) => ({ ...(isAdminActor ? this.operationDto(op, null, request.adminUser.id) : this.teacherOperationDto(op)), username: (op.requestData as OperationData).username })),
        total, page, pageSize,
      };
    }, { isolationLevel: 'RepeatableRead' });
  }

  async detail(request: Req, id: string, query: Record<string, string> = {}) {
    return this.inSystem(async () => {
      await this.assertAdmin(request);
      const view = query.view === 'directory' ? 'directory' : accountView(query.view);
      const workspaceId = await this.directoryWorkspace(request, query.workspaceId ?? request.headers['x-cloud-workspace-id']);
      const scoped = Boolean(view || workspaceId);
      const scope = !view || view === 'directory' ? (scoped ? accountDirectoryScope(workspaceId ?? null) : {}) : accountDirectoryWhere(view, workspaceId ?? null);
      const account = await this.prisma.platformUser.findFirst({ where: { id, ...scope }, include: accountInclude });
      if (!account || account.accountDeletedAt) throw new NotFoundException('账号不存在。');

      const [operations, lastAudit, classes, opCtx] = await Promise.all([
        this.prisma.identityAccountOperation.findMany({ where: { targetUserId: id }, orderBy: { createdAt: 'desc' }, take: 20 }),
        this.auditRows(accountAuditFilter(id), 0, 10),
        account.cloudWorkspaceId && (!scoped || account.cloudWorkspaceId === workspaceId)
          ? this.prisma.teachingClass.findMany({ where: { cloudWorkspaceId: account.cloudWorkspaceId, deletedAt: null }, select: { id: true, name: true, code: true }, orderBy: { name: 'asc' } })
          : [],
        this.loadOperationViewContext(request, id, account),
      ]);
      const scopedClassIds = classes.length ? classes.map((r) => r.id) : await this.resolveScopedClassIds(this.prisma, workspaceId, account.roleAssignments);
      return {
        ...this.accountDto(account, operations[0], view ? (workspaceId ?? null) : workspaceId, undefined, scopedClassIds),
        oidcIssuer: account.oidcIssuer, oidcSubject: account.oidcSubject, accessBlockReasons: account.accessBlockReasons,
        lifecycleReviewReason: account.lifecycleReviewReason,
        operations: operations.map((op) => this.operationDto(op, account, request.adminUser.id, opCtx.latestPasswordId, opCtx.hasPending, opCtx.learnerReadAllowed)),
        lastAudit, availableClasses: classes,
      };
    });
  }

  private async loadOperationViewContext(request: Req, targetUserId: string, account: Account | null) {
    const [latestPassword, pendingCount, learnerReadAllowed] = await Promise.all([
      account ? latestPasswordOperation(this.prisma, account) : null,
      this.prisma.identityAccountOperation.count({ where: { targetUserId, state: NOT_TERMINAL } }),
      this.learnerPasswordReadAllowed(request, account),
    ]);
    return { latestPasswordId: latestPassword?.id ?? null, hasPending: Boolean(pendingCount), learnerReadAllowed };
  }

  async preview(request: Req, subject: string) {
    if (typeof subject !== 'string' || !subject.trim() || subject.length > 192) throw new BadRequestException('请输入明确的身份 subject。');
    return this.inSystem(async () => {
      await this.assertAdmin(request);
      const identity = await this.directory.getUser(subject);
      const issuer = this.issuer();
      const managed = await this.prisma.platformUser.findUnique({ where: { oidcIssuer_oidcSubject: { oidcIssuer: issuer, oidcSubject: subject } }, select: { id: true } });
      if (managed) await assertCurrentDirectoryTarget(this.prisma, request, managed.id);
      return { subject, issuer, username: identity.username, displayName: identity.displayName, enabled: identity.enabled, managedUserId: managed?.id ?? null };
    });
  }

  private async assertTargetAccess(tx: Tx, request: Req, id: string, teacherWorkspaceId?: string, verifyDirectory = false) {
    if (teacherWorkspaceId) await this.teacherTarget(tx, id, teacherWorkspaceId, verifyDirectory);
    else await assertCurrentDirectoryTarget(tx, request, id);
  }

  private async loadAuthorizedOperation(db: Tx, request: Req, id: string, teacherWorkspaceId?: string) {
    if (teacherWorkspaceId) await this.teacherWorkspace(request, db, false, teacherWorkspaceId);
    else await this.assertAdmin(request, db);
    const operation = await db.identityAccountOperation.findUnique({ where: { id } });
    if (!operation) throw new NotFoundException('账号操作不存在。');
    if (teacherWorkspaceId) await this.assertTeacherOperation(db, request, operation, teacherWorkspaceId);
    else await this.assertDirectoryOperation(db, request, operation);
    return operation;
  }

  async operation(request: Req, id: string, teacherWorkspaceId?: string) {
    return this.inSystem(async () => {
      const operation = await this.loadAuthorizedOperation(this.prisma, request, id, teacherWorkspaceId);
      const account = await this.prisma.platformUser.findUnique({ where: { id: operation.targetUserId }, include: accountInclude });
      const opCtx = await this.loadOperationViewContext(request, operation.targetUserId, account);
      const result = this.operationDto(operation, account, request.adminUser.id, opCtx.latestPasswordId, opCtx.hasPending, opCtx.learnerReadAllowed);
      if (!teacherWorkspaceId) return result;
      return (await this.isAdminActor(request, this.prisma)) ? result : this.teacherOperationDto(operation, result);
    });
  }

  private async learnerPasswordReadAllowed(
    request: Req,
    account: { lifecycleType: string; cloudWorkspaceId: string | null; classEnrollments: { classId: string; removedAt: Date | null; legacyReviewRequired: boolean; class?: { deletedAt: Date | null } }[] } | null,
  ): Promise<boolean> {
    if (!account || account.lifecycleType !== 'class_managed' || !account.cloudWorkspaceId) return false;
    const active = account.classEnrollments.filter((e) => !e.removedAt && !e.legacyReviewRequired && !e.class?.deletedAt);
    if (!active.length) return false;
    return (await Promise.all(active.map((e) => this.access.teaching(request.adminUser, 'teaching.learner.password.read', account.cloudWorkspaceId!, e.classId)))).some((d) => d.ok);
  }

  async audit(request: Req, query: Record<string, string> = {}) {
    return this.inSystem(async () => {
      await this.assertAdmin(request);
      const { page, pageSize } = pagination(query);
      const where: Prisma.PlatformAuditEventWhereInput = {};
      if (query.actorUserId) where.actorUserId = query.actorUserId;
      if (query.targetId || query.target) where.targetId = query.targetId || query.target;
      if (query.action) where.action = query.action;
      if (query.from || query.to) {
        const from = query.from ? new Date(query.from) : undefined;
        const to = query.to ? new Date(query.to) : undefined;
        if ((from && !Number.isFinite(from.getTime())) || (to && !Number.isFinite(to.getTime()))) throw new BadRequestException('审计时间无效。');
        where.createdAt = { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) };
      }
      if (query.search?.trim()) {
        const contains = query.search.trim().slice(0, 192);
        where.OR = [{ action: { contains, mode: 'insensitive' } }, { actorUserId: { contains } }, { targetId: { contains } }];
      }
      return { items: await this.auditRows(where, (page - 1) * pageSize, pageSize), total: await this.prisma.platformAuditEvent.count({ where }), page, pageSize };
    });
  }

  private async runAccountMutation(request: Req, operationId: string, teacherWorkspaceId: string | undefined, prepare: (tx: Tx) => Promise<void>) {
    await this.write(request, prepare, teacherWorkspaceId);
    await this.execute(request, operationId, teacherWorkspaceId);
    return this.operation(request, operationId, teacherWorkspaceId);
  }

  async create(request: AuthenticatedPlatformRequest, input: CreatePlatformAccountDto, teacherWorkspaceId?: string) {
    const username = input.username?.trim();
    const displayName = input.displayName?.trim();
    if (!username || !/^[a-zA-Z0-9._@-]{1,64}$/.test(username) || !displayName || displayName.length > 80) {
      throw new BadRequestException('请填写有效用户名和姓名。');
    }
    if (teacherWorkspaceId) input = { ...input, cloudWorkspaceId: teacherWorkspaceId, roles: [{ roleKey: 'teacher', scopeType: 'workspace', scopeId: teacherWorkspaceId }] };
    const scope = teacherWorkspaceId ? { teacherWorkspaceId } : {};
    const requestHash = credentialFingerprint(
      input.operationId,
      JSON.stringify({ username, displayName, cloudWorkspaceId: input.cloudWorkspaceId || null, roles: input.roles, password: input.password || null, ...scope }),
    );
    await this.access.ensurePresetRoles();
    return this.runAccountMutation(request, input.operationId, teacherWorkspaceId, async (tx) => {
      if (!teacherWorkspaceId) await this.assertCreationWorkspace(tx, request, input.cloudWorkspaceId);
      if (await this.replay(tx, request, input.operationId, 'create', requestHash)) return;
      const roles = await this.validateRoles(tx, input.roles, input.cloudWorkspaceId);
      if (await tx.platformUser.count({ where: { loginUsername: username } })) throw new ConflictException('用户名已被平台账号使用，不能覆盖。');
      const targetUserId = randomUUID();
      const password = identityPassword(input.password);
      const expiresAt = credentialExpiry();
      await this.createIntentOperation(tx, request, {
        id: input.operationId, actorUserId: request.adminUser.id, targetUserId, type: 'create', requestHash,
        requestData: { username, displayName, ...(input.cloudWorkspaceId ? { cloudWorkspaceId: input.cloudWorkspaceId } : {}), roles, ...scope },
        issuer: this.issuer(), credentialVersion: 1, credentialExpiresAt: expiresAt,
        encryptedCredential: encryptIdentityCredential(credentialContext(input.operationId, targetUserId, 'create', 1, expiresAt), password),
      });
    });
  }

  async adopt(request: AuthenticatedPlatformRequest, input: AdoptPlatformAccountDto) {
    const requestHash = digest({ subject: input.subject, cloudWorkspaceId: input.cloudWorkspaceId || null, roles: input.roles });
    const existing = await this.inSystem(async () => {
      await this.assertAdmin(request);
      await this.assertCreationWorkspace(this.prisma, request, input.cloudWorkspaceId);
      return this.prisma.identityAccountOperation.findUnique({ where: { id: input.operationId } });
    });
    if (!existing) {
      const identity = await this.preview(request, input.subject);
      if (identity.managedUserId) throw new ConflictException('该 subject 已关联平台账号，请在原账号详情维护；不能重新纳管或更换生命周期。');
      await this.access.ensurePresetRoles();
      return this.runAccountMutation(request, input.operationId, undefined, async (tx) => {
        await this.assertCreationWorkspace(tx, request, input.cloudWorkspaceId);
        if (await this.replay(tx, request, input.operationId, 'adopt', requestHash)) return;
        const roles = await this.validateRoles(tx, input.roles, input.cloudWorkspaceId);
        if (await tx.platformUser.count({ where: { OR: [{ loginUsername: identity.username }, { oidcIssuer: identity.issuer, oidcSubject: input.subject }] } })) {
          throw new ConflictException('身份或用户名已有平台关联，请核验原账号，不能覆盖。');
        }
        await this.createIntentOperation(tx, request, {
          id: input.operationId, actorUserId: request.adminUser.id, targetUserId: randomUUID(), type: 'adopt', stage: 'identity_confirmed',
          requestHash, issuer: identity.issuer, externalSubject: input.subject,
          requestData: { username: identity.username, displayName: identity.displayName ?? identity.username, enabled: identity.enabled, ...(input.cloudWorkspaceId ? { cloudWorkspaceId: input.cloudWorkspaceId } : {}), roles },
        });
      });
    }
    return this.runAccountMutation(request, input.operationId, undefined, async (tx) => {
      await this.replay(tx, request, input.operationId, 'adopt', requestHash);
    });
  }

  async update(request: AuthenticatedPlatformRequest, id: string, input: UpdatePlatformAccountDto, teacherWorkspaceId?: string) {
    const operationId = input.operationId ?? randomUUID();
    const displayName = input.displayName?.trim();
    if (!displayName || displayName.length > 80) throw new BadRequestException('请填写姓名。');
    const requestedUsername = input.username !== undefined ? input.username.trim().toLowerCase() : undefined;
    if (requestedUsername !== undefined && !/^[a-z0-9._@-]{1,64}$/.test(requestedUsername)) {
      throw new BadRequestException('用户名格式无效，仅支持 1-64 位小写字母、数字及 . _ @ -。');
    }
    if (teacherWorkspaceId && requestedUsername !== undefined) throw new ForbiddenException('教师管理入口暂不支持修改用户名。');

    const scope = teacherWorkspaceId ? { teacherWorkspaceId } : {};
    const requestHash = digest({ id, ...(requestedUsername !== undefined ? { username: requestedUsername } : {}), displayName, expectedVersion: input.expectedVersion, ...scope });
    await this.write(request, async (tx) => {
      await this.assertTargetAccess(tx, request, id, teacherWorkspaceId, true);
      if (await this.replay(tx, request, operationId, 'profile', requestHash, id)) return;
      const account = await this.managedAccount(tx, id);
      if (input.expectedVersion === undefined || input.expectedVersion !== account.identityProfileVersion) {
        throw new ConflictException('账号资料已变化，请重新加载后保存。');
      }
      await this.assertNoPending(tx, id);
      const renaming = requestedUsername !== undefined && requestedUsername !== account.loginUsername;
      if (renaming) {
        if (account.lifecycleType !== 'staff') throw new ConflictException('仅平台职工账号支持修改用户名。');
        if (await tx.platformUser.findFirst({ where: { id: { not: id }, loginUsername: { equals: requestedUsername, mode: 'insensitive' } }, select: { id: true } })) {
          throw new ConflictException('用户名已被其他平台账号使用，请更换用户名。');
        }
        if (account.cloudWorkspaceId && (await tx.platformUser.findFirst({ where: { id: { not: id }, cloudWorkspaceId: account.cloudWorkspaceId, username: { equals: requestedUsername, mode: 'insensitive' } }, select: { id: true } }))) {
          throw new ConflictException('用户名在当前工作空间已被使用，请更换用户名。');
        }
      }
      const updated = await tx.platformUser.update({
        where: { id },
        data: { identitySyncVersion: { increment: 1 }, identityProfileVersion: { increment: 1 }, identityActiveOperationId: operationId },
      });
      await this.createIntentOperation(tx, request, {
        id: operationId, actorUserId: request.adminUser.id, targetUserId: id, type: 'profile', requestHash,
        requestData: { displayName, beforeDisplayName: account.displayName, ...(renaming ? { username: requestedUsername, beforeUsername: account.loginUsername } : {}), ...scope },
        issuer: account.oidcIssuer!, externalSubject: account.oidcSubject, accountVersion: updated.identitySyncVersion,
      });
    }, teacherWorkspaceId);

    await this.execute(request, operationId, teacherWorkspaceId);
    if (teacherWorkspaceId) return this.operation(request, operationId, teacherWorkspaceId);
    const settled = await this.inSystem(() => this.prisma.identityAccountOperation.findUnique({ where: { id: operationId } }));
    if (!settled || settled.state !== 'completed') {
      if (settled?.state === 'failed') {
        if (settled.errorCode === 'password_policy') throw new BadRequestException('账号资料未满足身份服务策略，请修改后重试。');
        const conflictMsg = settled.errorCode === 'identity_conflict'
          ? '用户名已在身份服务中被占用，请更换用户名。'
          : settled.errorCode === 'username_edit_disabled'
            ? '身份服务未开启用户名修改（editUsernameAllowed），请更新 Realm 配置后重试。'
            : operationMessage(settled);
        throw new ConflictException(conflictMsg);
      }
      if (settled && (settled.state === 'identity_unconfirmed' || settled.state === 'superseded')) throw new ConflictException(operationMessage(settled));
      throw new ServiceUnavailableException(settled ? operationMessage(settled) : '身份同步尚未完成，请稍后重试。');
    }
    return this.detail(request, id);
  }

  async remove(request: Req, id: string) {
    if (id === request.adminUser.id) throw new ConflictException('不能删除当前登录的本人账号。');
    const snapshot = await this.write(request, async (tx) => {
      await assertCurrentDirectoryTarget(tx, request, id);
      const account = await tx.platformUser.findUnique({ where: { id }, include: { ...accountAccessInclude, roleAssignments: { where: { status: 'active' }, include: { role: true } } } });
      if (!account || account.accountDeletedAt) throw new NotFoundException('账号不存在。');
      if (account.lifecycleType === 'class_managed') throw new ConflictException('学员账号请从学员管理入口删除。');
      await this.assertNoPending(tx, id);
      await assertNoPendingLearnerIdentityOperations(tx, [id]);
      const isAdmin = account.roleAssignments.some((a) => a.role.key === 'platform_admin' && a.scopeType === 'platform');
      const prevStatus = account.status;
      const prevReasons = [...account.accessBlockReasons];
      await tx.platformUser.update({
        where: { id },
        data: { status: 'disabled', accessBlockReasons: [...new Set([...prevReasons, 'account_delete_pending'])], credentialVersion: { increment: 1 } },
      });
      if (isAdmin) await assertAuthorizationManagers(tx, true, [], true);
      return { id: account.id, loginUsername: account.loginUsername, displayName: account.displayName, oidcIssuer: account.oidcIssuer, oidcSubject: account.oidcSubject, isAdmin, prevStatus, prevReasons };
    });

    const currentIssuer = resolveOidcIssuer();
    if (snapshot.oidcSubject && currentIssuer && snapshot.oidcIssuer === currentIssuer) {
      try {
        await this.directory.logout(snapshot.oidcSubject).catch((error) => { if (!(error instanceof NotFoundException)) throw error; });
        await this.directory.deleteUser(snapshot.oidcSubject);
      } catch (error) {
        await this.inSystemTx(async (tx) => {
          await lockAuthorization(tx);
          await tx.platformUser.updateMany({ where: { id: snapshot.id, accountDeletedAt: null }, data: { status: snapshot.prevStatus, accessBlockReasons: snapshot.prevReasons } });
        }).catch(() => undefined);
        throw error instanceof ServiceUnavailableException ? error : new ServiceUnavailableException('身份服务删除账号失败，请稍后重试。');
      }
    }

    await this.write(request, async (tx) => {
      const current = await tx.platformUser.findUnique({ where: { id: snapshot.id }, include: { roleAssignments: { where: { status: 'active' } } } });
      if (!current || current.accountDeletedAt) return;
      if (current.roleAssignments.length) {
        await tx.userRoleAssignment.updateMany({ where: { userId: snapshot.id, status: 'active' }, data: { status: 'revoked', revokedAt: new Date() } });
        await tx.platformRole.updateMany({ where: { id: { in: [...new Set(current.roleAssignments.map((a) => a.roleId))] } }, data: { revision: { increment: 1 } } });
      }
      await tx.userPermissionOverride.deleteMany({ where: { userId: snapshot.id } });
      await tx.platformUser.update({
        where: { id: snapshot.id },
        data: {
          accountDeletedAt: new Date(), status: 'disabled', identityActiveOperationId: null, identitySyncVersion: { increment: 1 },
          accessBlockReasons: [...new Set([...snapshot.prevReasons.filter((r) => r !== 'account_delete_pending'), 'account_deleted'])],
        },
      });
      // Evaluate class takeover BEFORE deleting ClassTeacher rows so sole-teacher classes get takeoverRequired = true.
      const affectedClasses = await assertAuthorizationManagers(tx, snapshot.isAdmin, [snapshot.id], true);
      await Promise.all([
        tx.classTeacher.deleteMany({ where: { userId: snapshot.id } }),
        tx.workspaceMembership.deleteMany({ where: { userId: snapshot.id } }),
        tx.learnerLoginContext.deleteMany({ where: { userId: snapshot.id } }),
        tx.identityAccountOperation.updateMany({ where: { targetUserId: snapshot.id }, data: { encryptedCredential: null, savedEncryptedCredential: null } }),
      ]);
      await recordPlatformAudit(tx, request, 'platform_account_delete', snapshot.id, {
        before: { loginUsername: snapshot.loginUsername, displayName: snapshot.displayName, status: snapshot.prevStatus },
        affectedClasses, result: 'completed', history: 'retained',
      }, 'platform_account');
    });
    return { id: snapshot.id, deleted: true };
  }

  private async clearCredentialsAndCheckManagers(tx: Prisma.TransactionClient, id: string, allowClassTakeover: boolean, skipCheck = false) {
    await tx.identityAccountOperation.updateMany({ where: { targetUserId: id, encryptedCredential: { not: null } }, data: { encryptedCredential: null } });
    if (skipCheck) return [];
    const isAdmin = await tx.userRoleAssignment.count({ where: { userId: id, ...PLATFORM_ADMIN_ASSIGNMENT } });
    return assertAuthorizationManagers(tx, Boolean(isAdmin), [id], allowClassTakeover);
  }

  async setStatus(request: AuthenticatedPlatformRequest, id: string, input: PlatformAccountStatusDto, teacherWorkspaceId?: string) {
    if (id === request.adminUser.id) throw new ConflictException('请由另一位有效平台管理员处理本账号启停，避免中断当前管理会话。');
    const scope = teacherWorkspaceId ? { teacherWorkspaceId } : {};
    const requestHash = digest({ id, status: input.status, confirmExternalDisabled: input.confirmExternalDisabled === true, ...scope });
    return this.runAccountMutation(request, input.operationId, teacherWorkspaceId, async (tx) => {
      await this.assertTargetAccess(tx, request, id, teacherWorkspaceId, true);
      if (await this.replay(tx, request, input.operationId, 'status', requestHash, id)) return;
      const account = await this.managedAccount(tx, id);
      if (teacherWorkspaceId) {
        await this.assertNoPending(tx, id);
        const prevDisable = account.identityDisabledByOperationId
          ? await tx.identityAccountOperation.findUnique({ where: { id: account.identityDisabledByOperationId } })
          : null;
        if (
          input.confirmExternalDisabled || input.status === account.status ||
          (input.status === 'active' && (!prevDisable || (prevDisable.requestData as OperationData).teacherWorkspaceId !== teacherWorkspaceId || account.accessBlockReasons.length !== 1 || account.accessBlockReasons[0] !== manualReason)) ||
          (input.status === 'disabled' && accountAccessIssue(account))
        ) {
          throw new ConflictException('账号状态已变化或有其它限制，请刷新后核对。');
        }
      }
      await assertNoPendingLearnerIdentityOperations(tx, [id]);
      if (input.status === 'active') {
        await this.assertNoPending(tx, id);
        if (accountAccessIssue({ ...account, status: 'active', accessBlockReasons: this.enabledReasons(account.accessBlockReasons, Boolean(input.confirmExternalDisabled)) })) {
          throw new ConflictException('账号仍有班级、身份核验或其它冻结原因，请先处理对应原因。');
        }
      }
      const reasons = [...new Set([...account.accessBlockReasons, pendingReason, ...(input.status === 'disabled' ? [manualReason] : [])])];
      const updated = await tx.platformUser.update({
        where: { id },
        data: { status: 'disabled', accessBlockReasons: reasons, identitySyncVersion: { increment: 1 }, identityActiveOperationId: input.operationId, credentialVersion: { increment: 1 } },
      });
      const affectedClasses = await this.clearCredentialsAndCheckManagers(tx, id, !teacherWorkspaceId, input.status === 'active' && Boolean(teacherWorkspaceId));
      await this.createIntentOperation(tx, request, {
        id: input.operationId, actorUserId: request.adminUser.id, targetUserId: id, type: 'status', requestHash,
        requestData: { status: input.status, confirmExternalDisabled: input.confirmExternalDisabled === true, affectedClasses, ...scope },
        issuer: account.oidcIssuer!, externalSubject: account.oidcSubject, accountVersion: updated.identitySyncVersion,
      });
    });
  }

  async password(request: AuthenticatedPlatformRequest, id: string, input: PlatformAccountPasswordDto, teacherWorkspaceId?: string) {
    if (id === request.adminUser.id) throw new ConflictException('本人密码请从个人账号页面修改；管理重设须由另一位有效平台管理员执行。');
    const scope = teacherWorkspaceId ? { teacherWorkspaceId } : {};
    const requestHash = credentialFingerprint(input.operationId, JSON.stringify({ id, password: input.password || null, ...scope }));
    return this.runAccountMutation(request, input.operationId, teacherWorkspaceId, async (tx) => {
      await this.assertTargetAccess(tx, request, id, teacherWorkspaceId, true);
      if (await this.replay(tx, request, input.operationId, 'password', requestHash, id)) return;
      const account = await this.managedAccount(tx, id);
      await this.assertNoPending(tx, id);
      if (accountAccessIssue(account)) throw new ConflictException('请先解除账号冻结并完成身份同步，再重设密码。');
      const password = identityPassword(input.password);
      const expiresAt = credentialExpiry();
      const updated = await tx.platformUser.update({
        where: { id },
        data: { accessBlockReasons: [...account.accessBlockReasons, passwordReason], identitySyncVersion: { increment: 1 }, credentialVersion: { increment: 1 }, identityActiveOperationId: input.operationId },
      });
      await this.clearCredentialsAndCheckManagers(tx, id, true);
      await this.createIntentOperation(tx, request, {
        id: input.operationId, actorUserId: request.adminUser.id, targetUserId: id, type: 'password', requestHash, requestData: scope,
        issuer: account.oidcIssuer!, externalSubject: account.oidcSubject, accountVersion: updated.identitySyncVersion,
        credentialVersion: updated.credentialVersion, credentialExpiresAt: expiresAt,
        encryptedCredential: encryptIdentityCredential(credentialContext(input.operationId, id, 'password', updated.credentialVersion, expiresAt), password),
      });
    });
  }

  async retry(request: AuthenticatedPlatformRequest, id: string, teacherWorkspaceId?: string) {
    await this.inSystem(async () => {
      const operation = await this.loadAuthorizedOperation(this.prisma, request, id, teacherWorkspaceId);
      if (operation.type.startsWith('learner_')) throw new ConflictException('学员开通请从班级中的原始操作继续。');
      if (requiresReconciliation(operation)) throw new ConflictException('本次操作须先核验身份、角色版本或外部停用原因，请使用核验并继续。');
    });
    await this.execute(request, id, teacherWorkspaceId, true);
    return this.operation(request, id, teacherWorkspaceId);
  }

  async reconcile(request: AuthenticatedPlatformRequest, id: string, input: ReconcilePlatformAccountOperationDto) {
    const snapshot = await this.inSystem(async () => {
      const op = await this.loadAuthorizedOperation(this.prisma, request, id);
      if (op.type.startsWith('learner_')) throw new ConflictException('学员开通请从班级中的原始操作核验。');
      if (terminal.has(op.state) || (op.state === 'running' && op.leaseExpiresAt && op.leaseExpiresAt > new Date())) throw new ConflictException('操作已结束或仍在执行，请刷新后核验。');
      if (!input.expectedUpdatedAt || input.expectedUpdatedAt !== op.updatedAt.toISOString()) throw new ConflictException('请重新加载本次操作并按当前版本确认核验。');
      return op;
    });

    const subject = snapshot.externalSubject ?? input.subject;
    if (!subject || (snapshot.externalSubject && input.subject && input.subject !== snapshot.externalSubject)) {
      throw new ConflictException('请明确填写并核对本次操作的 subject，不能更换已确认关联。');
    }
    const identity = await this.directory.getUser(subject);

    return this.runAccountMutation(request, id, undefined, async (tx) => {
      const current = await tx.identityAccountOperation.findUniqueOrThrow({ where: { id } });
      await this.assertDirectoryOperation(tx, request, current);
      if (current.updatedAt.getTime() !== snapshot.updatedAt.getTime() || current.executionToken !== snapshot.executionToken) throw new ConflictException('操作状态已变化，请重新核验。');
      if (current.errorCode === 'role_changed' && (!input.roles || input.roles.some((r) => r.expectedRevision === undefined))) throw new ConflictException('请读取并明确确认当前角色版本后继续。');
      if (current.errorCode === 'external_disabled' && input.confirmExternalDisabled !== true) throw new ConflictException('请核验外部停用原因并明确确认恢复。');

      const data = current.requestData as OperationData;
      let patch: Prisma.IdentityAccountOperationUpdateManyMutationInput;
      if (current.type === 'create' || current.type === 'adopt') {
        if (identity.username !== data.username) throw new ConflictException('subject 的真实用户名与本次账号不一致，请重新核验。');
        if (await tx.platformUser.count({ where: { OR: [{ oidcIssuer: current.issuer, oidcSubject: subject }, { loginUsername: identity.username }] } })) {
          throw new ConflictException('该身份或用户名已被关联，不能重新绑定。');
        }
        if (input.roles) data.roles = await this.validateRoles(tx, input.roles, data.cloudWorkspaceId);
        else await this.validateRoles(tx, data.roles!, data.cloudWorkspaceId);
        data.enabled = identity.enabled;
        patch = {
          requestData: data as Prisma.InputJsonObject, externalSubject: subject, state: 'queued', stage: 'identity_confirmed', ...CLEAR_LEASE,
          ...(!snapshot.externalSubject ? { encryptedCredential: null, credentialVersion: 0 } : {}),
        };
      } else {
        const account = await this.managedAccount(tx, current.targetUserId);
        if (account.oidcSubject !== subject) throw new ConflictException('操作 subject 与稳定账号关联不一致。');
        if (input.confirmExternalDisabled) data.confirmExternalDisabled = true;
        const stale = account.identitySyncVersion !== current.accountVersion || account.identityActiveOperationId !== current.id;
        patch = {
          requestData: data as Prisma.InputJsonObject, state: 'queued', ...CLEAR_LEASE,
          stage: stale ? 'supersede_required' : current.type === 'status' && data.status === 'disabled' && !identity.enabled ? 'identity_disabled' : current.type === 'status' ? 'intent' : current.stage,
        };
      }
      const updated = await tx.identityAccountOperation.updateMany({ where: { id, updatedAt: snapshot.updatedAt, executionToken: snapshot.executionToken, state: snapshot.state }, data: patch });
      if (updated.count !== 1) throw new ConflictException('操作状态已变化，请重新核验。');
      await recordPlatformAudit(tx, request, 'platform_account_operation_reconcile', current.targetUserId, {
        operationId: id, subject, enabled: identity.enabled, rolesConfirmed: Boolean(input.roles),
        explicitlyConfirmedExternalDisable: input.confirmExternalDisabled === true, result: 'pending',
      }, 'platform_account');
    });
  }

  private async verifyActiveActorIdentity(tx: Prisma.TransactionClient, actorUserId: string) {
    const actor = await tx.platformUser.findUniqueOrThrow({ where: { id: actorUserId } });
    if (!actor.oidcSubject) throw new ForbiddenException('执行者身份不可用。');
    const identity = await this.directory.getUser(actor.oidcSubject);
    if (!identity.enabled || identity.username !== actor.loginUsername) throw new ForbiddenException('执行者目录身份已停用或变化。');
  }

  private async readManagedAccountPassword(tx: Tx, request: Req, operation: IdentityAccountOperation, account: ManagedAccessAccount, teacherWorkspaceId?: string) {
    await this.verifyActiveActorIdentity(tx, request.adminUser.id);
    if (operation.actorUserId !== request.adminUser.id) {
      throw new ForbiddenException({ code: 'PASSWORD_READ_FORBIDDEN', message: '当前没有查看此保存密码的权限，请由原接收人查看或按需明确重置密码。' });
    }
    await assertCurrentPasswordOperation(tx, operation, account);
    if (accountAccessIssue(account)) throw passwordUnavailable();
    const external = await this.directory.getUser(account.oidcSubject!);
    if (!external.enabled || external.protectedIdentity || external.username !== account.loginUsername) throw passwordUnavailable();

    const password = await readSavedPassword(
      tx, operation, account,
      operation.credentialExpiresAt ? credentialContext(operation.id, account.id, operation.type, operation.credentialVersion!, operation.credentialExpiresAt) : '',
    );
    if (teacherWorkspaceId) await this.teacherWorkspace(request, tx, false, teacherWorkspaceId);
    else await this.assertAdmin(request, tx);
    await this.verifyActiveActorIdentity(tx, request.adminUser.id);

    const [current, currentAccount] = await Promise.all([
      tx.identityAccountOperation.findUniqueOrThrow({ where: { id: operation.id } }),
      tx.platformUser.findUniqueOrThrow({ where: { id: account.id }, include: accountAccessInclude }),
    ]);
    if (accountAccessIssue(currentAccount)) throw passwordUnavailable();
    await assertCurrentPasswordOperation(tx, current, currentAccount);
    await recordPlatformAudit(tx, request, 'platform_account_password_read', account.id, { operationId: operation.id, result: 'completed' }, 'platform_account');

    const enrollment = currentAccount.lifecycleType === 'class_managed' ? currentAccount.classEnrollments[0] : null;
    if (currentAccount.lifecycleType === 'class_managed' && !enrollment?.username) throw passwordUnavailable();
    return {
      operationId: operation.id, userId: account.id, username: enrollment?.username ?? currentAccount.loginUsername, password,
      ...(enrollment ? { classId: enrollment.classId, className: enrollment.class.name, classCode: enrollment.class.code } : {}),
      passwordSetAt: current.passwordSetAt, passwordMeaning: 'platform_last_set' as const,
    };
  }

  private readClassManagedPassword(tx: Tx, request: Req, account: { id: string; cloudWorkspaceId: string | null }, opts?: { operationId?: string; classId?: string }) {
    return readLearnerPassword(tx, { access: this.access, directory: this.directory }, request, account.id, { workspaceId: account.cloudWorkspaceId ?? undefined, ...opts });
  }

  teacherPasswordRecord(request: Req, userId: string, teacherWorkspaceId: string) {
    return this.write(request, async (tx) => {
      await this.teacherTarget(tx, userId, teacherWorkspaceId, true);
      const account = await this.managedAccount(tx, userId);
      const operation = await latestPasswordOperation(tx, account);
      if (!operation) throw passwordUnavailable();
      return this.readManagedAccountPassword(tx, request, operation, account, teacherWorkspaceId);
    }, teacherWorkspaceId, false);
  }

  async passwordRecord(request: Req, userId: string) {
    return this.inSystem(async () => {
      await this.assertAdmin(request);
      await assertCurrentDirectoryTarget(this.prisma, request, userId);
      const account = await this.prisma.platformUser.findUnique({ where: { id: userId }, include: accountAccessInclude });
      if (!account) throw passwordUnavailable();
      if (account.lifecycleType === 'class_managed') {
        return this.write(request, async (tx) => {
          await assertCurrentDirectoryTarget(tx, request, userId);
          return this.readClassManagedPassword(tx, request, account);
        });
      }
      const operation = await latestPasswordOperation(this.prisma, account);
      if (!operation) throw passwordUnavailable();
      return this.credential(request, operation.id);
    });
  }

  credential(request: Req, id: string, teacherWorkspaceId?: string) {
    return this.write(request, async (tx) => {
      const operation = await tx.identityAccountOperation.findUnique({ where: { id } });
      if (!operation) throw new NotFoundException('账号操作不存在。');
      if (teacherWorkspaceId) await this.assertTeacherOperation(tx, request, operation, teacherWorkspaceId);
      await this.assertTargetAccess(tx, request, operation.targetUserId, teacherWorkspaceId, true);
      const account = await this.managedAccount(tx, operation.targetUserId);
      if (account.lifecycleType === 'class_managed') {
        return this.readClassManagedPassword(tx, request, account, { operationId: id, classId: (operation.requestData as { classId?: string }).classId });
      }
      if (operation.type.startsWith('learner_')) throw new ConflictException('此操作没有普通学员身份关联。');
      return this.readManagedAccountPassword(tx, request, operation, account, teacherWorkspaceId);
    }, teacherWorkspaceId, false);
  }

  private async assertTeacherOperation(db: Tx, request: Req, operation: IdentityAccountOperation, workspaceId: string) {
    if (operation.actorUserId !== request.adminUser.id || (operation.requestData as OperationData).teacherWorkspaceId !== workspaceId) {
      throw new NotFoundException('账号操作不存在。');
    }
    if (operation.type !== 'create' || operation.state === 'completed') await this.teacherTarget(db, operation.targetUserId, workspaceId);
  }

  private async teacherTarget(db: Tx, id: string, workspaceId: string, verifyDirectory = false) {
    const account = await db.platformUser.findFirst({ where: { ...teacherWhere(workspaceId), id } });
    if (!account || !hasCurrentOidcIdentity(account) || !account.oidcSubject) throw new NotFoundException('普通教师账号不存在或权限待核验。');
    const provision = await db.identityProvisioning.findFirst({ where: { platformUserId: id, NOT: { phase: 'completed' } }, select: { phase: true } });
    if (provisioningBlocksAccess(provision?.phase ?? null)) throw new NotFoundException('普通教师账号不存在或权限待核验。');
    if (verifyDirectory) {
      const identity = await this.directory.learnerIdentity(account.oidcSubject);
      if (identity.protectedIdentity || identity.username !== account.loginUsername) throw new ForbiddenException('教师目录身份需要平台管理员核验。');
    }
    return account;
  }

  private async replay(tx: Tx, request: Req, id: string, type: string, requestHash: string, targetUserId?: string) {
    if (!id || id.length < 8 || id.length > 192 || /\s/.test(id)) throw new BadRequestException('操作 ID 无效。');
    const operation = await tx.identityAccountOperation.findUnique({ where: { id } });
    if (!operation) return null;
    if (operation.actorUserId !== request.adminUser.id || operation.type !== type || operation.requestHash !== requestHash || (targetUserId && operation.targetUserId !== targetUserId)) {
      throw new ConflictException('同一操作 ID 已用于不同请求，请勿覆盖。');
    }
    return operation;
  }

  private async managedAccount(tx: Tx, id: string) {
    const account = await tx.platformUser.findUnique({ where: { id }, include: accountAccessInclude });
    if (!account || account.accountDeletedAt) throw new NotFoundException('账号不存在。');
    if (!account.oidcIssuer || !account.oidcSubject || account.oidcIssuer !== this.issuer()) throw new ConflictException('账号没有当前发行方的稳定身份关联，请先核验。');
    return account;
  }

  private async assertNoPending(tx: Tx, id: string) {
    if (await tx.classIdentityOperation.count({ where: { userId: id, state: { notIn: ['completed', 'superseded', 'blocked'] } } })) throw new ConflictException('班级身份同步尚未完成，请先核验或重试。');
    if (await tx.identityAccountOperation.count({ where: { targetUserId: id, state: NOT_TERMINAL } })) throw new ConflictException('账号已有未完成的身份操作，请先核验或重试。');
  }

  private async validateRoles(tx: Tx, input: AccountRoleInputDto[], cloudWorkspaceId?: string) {
    if (!Array.isArray(input) || input.length < 1 || input.length > 20 || new Set(input.map((i) => `${i.roleKey}:${i.scopeType}:${i.scopeId}`)).size !== input.length) {
      throw new BadRequestException('请选择不重复的角色及范围。');
    }
    const rows = await tx.platformRole.findMany({ where: { key: { in: input.map((i) => i.roleKey) } }, include: { permissions: true } });
    const isAdmin = input.some((i) => i.roleKey === 'platform_admin' && i.scopeType === 'platform' && i.scopeId === '');
    if (!isAdmin && !cloudWorkspaceId) throw new ConflictException('非管理员职工必须明确选择固定云空间。');
    if (cloudWorkspaceId) {
      const space = await tx.cloudWorkspace.findUnique({ where: { id: cloudWorkspaceId } });
      if (!space || space.archivedAt || space.isReadOnly || !space.accountUid) throw new ConflictException('请选择已确认且可写的固定云空间。');
    }
    const saved: SavedRole[] = [];
    for (const item of input) {
      const role = rows.find((r) => r.key === item.roleKey);
      if (!role || role.key === 'learner') throw new ConflictException('此入口只开通职工身份；学员须从班级入口创建。');
      if (item.expectedRevision !== undefined && item.expectedRevision !== role.revision) throw new ConflictException('角色或关联授权已变化，请重新选择。');
      if (!compatibleRoleScope(role.key, role.preset, effectivePermissions(role.key, role.permissions.map((p) => p.permission)), item.scopeType, item.scopeId)) throw new ConflictException('角色与适用范围不匹配。');
      if (item.scopeType === 'workspace' && item.scopeId !== cloudWorkspaceId) throw new ConflictException('角色范围必须与账号固定空间一致。');
      if (item.scopeType === 'class' && (!cloudWorkspaceId || !(await tx.teachingClass.findFirst({ where: { id: item.scopeId, deletedAt: null, cloudWorkspaceId } })))) throw new ConflictException('班级与账号固定空间不一致。');
      saved.push({ roleKey: role.key, scopeType: item.scopeType, scopeId: item.scopeId, expectedRevision: role.revision });
    }
    return saved;
  }

  private async assertCreationWorkspace(tx: Tx, request: Req, target?: string) {
    const current = await this.directoryWorkspace(request, request.headers['x-cloud-workspace-id'], tx);
    if (current && target && target !== current) throw new ConflictException('账号必须归属当前工作空间。');
  }

  private intentAudit(tx: Tx, request: Req, operation: IdentityAccountOperation) {
    return recordPlatformAudit(tx, request, `platform_account_${operation.type}_intent`, operation.targetUserId, {
      operationId: operation.id, result: 'pending', ...(operation.type === 'status' ? { status: (operation.requestData as OperationData).status! } : {}),
    }, 'platform_account');
  }

  private decrypt(operation: IdentityAccountOperation) {
    if (!operation.encryptedCredential || !operation.credentialExpiresAt || !operation.credentialVersion) throw new ConflictException('本次初始凭据已失效。');
    return decryptIdentityCredential(credentialContext(operation.id, operation.targetUserId, operation.type, operation.credentialVersion, operation.credentialExpiresAt), operation.encryptedCredential);
  }

  private async execute(request: Req, id: string, teacherWorkspaceId?: string, scopeRetry = false) {
    const operation = await this.write(request, async (tx) => {
      const current = await tx.identityAccountOperation.findUnique({ where: { id } });
      if (!current) throw new NotFoundException('账号操作不存在。');
      if (scopeRetry && !teacherWorkspaceId) await this.assertDirectoryOperation(tx, request, current);
      if (teacherWorkspaceId) await this.assertTeacherOperation(tx, request, current, teacherWorkspaceId);
      if (current.type.startsWith('learner_') || terminal.has(current.state) || requiresReconciliation(current)) return null;
      if (current.state === 'running' && current.leaseExpiresAt && current.leaseExpiresAt > new Date()) return null;
      if (current.type === 'create' && current.stage === 'create_requested' && !current.externalSubject) {
        await tx.identityAccountOperation.update({ where: { id }, data: { state: 'identity_unconfirmed', errorCode: 'directory_outcome_unknown', executionToken: null, leaseExpiresAt: null } });
        return null;
      }
      const blocker = await tx.identityAccountOperation.findFirst({
        where: { targetUserId: current.targetUserId, id: { not: id }, OR: [{ state: 'running' }, { state: 'identity_unconfirmed' }, { state: 'pending', stage: { not: 'intent' } }] },
      });
      if ((blocker && blocker.createdAt <= current.createdAt) || await tx.classIdentityOperation.count({ where: { userId: current.targetUserId, state: { in: ['running', 'identity_unconfirmed'] } } })) return null;
      return tx.identityAccountOperation.update({ where: { id }, data: { state: 'running', executionToken: randomUUID(), leaseExpiresAt: new Date(Date.now() + 60_000), errorCode: null } });
    }, teacherWorkspaceId);
    if (!operation) return;

    try {
      if (!(await this.stillCurrent(operation))) return this.supersede(request, operation, teacherWorkspaceId);
      if (operation.type === 'create' || operation.type === 'adopt') await this.executeProvision(request, operation, teacherWorkspaceId);
      else await this.executeAccountChange(request, operation, teacherWorkspaceId);
    } catch (error) {
      const fresh = await this.inSystem(() => this.prisma.identityAccountOperation.findUnique({ where: { id } }));
      if (!fresh || fresh.executionToken !== operation.executionToken || terminal.has(fresh.state)) return;

      const { preRequestFailure, unknown, code, failed } = classifyExecutionError(error, operation, fresh);
      await this.inSystemTx(async (tx) => {
        await lockAuthorization(tx);
        await tx.identityAccountOperation.updateMany({
          where: { id, executionToken: operation.executionToken },
          data: {
            state: unknown ? 'identity_unconfirmed' : failed ? 'failed' : 'pending',
            ...(preRequestFailure && operation.type === 'create' && !fresh.externalSubject ? { stage: 'intent' } : {}),
            errorCode: code, executionToken: null, leaseExpiresAt: null, ...(failed ? { encryptedCredential: null } : {}),
          },
        });
        if (failed && operation.type === 'password') await this.clearPasswordBlock(tx, operation);
        if (failed && operation.type === 'profile') await tx.platformUser.updateMany({ where: { id: operation.targetUserId, identityActiveOperationId: operation.id }, data: { identityActiveOperationId: null } });
        await recordPlatformAudit(tx, request, `platform_account_${operation.type}_sync`, operation.targetUserId, {
          operationId: id, result: unknown ? 'pending_verification' : failed ? 'failed' : 'pending', errorCode: code,
        }, 'platform_account');
      });

      if (failed && operation.type === 'password') {
        const target = await this.inSystem(() => this.prisma.platformUser.findUnique({ where: { id: operation.targetUserId } }));
        if (!teacherWorkspaceId && target?.identityActiveOperationId && target.identityActiveOperationId !== operation.id) await this.execute(request, target.identityActiveOperationId);
      }
      if (fresh.type === 'status' && (fresh.requestData as OperationData).status === 'active' && fresh.stage === 'identity_enabled') {
        try {
          await this.directory.setEnabled(fresh.externalSubject!, false);
          await this.directory.logout(fresh.externalSubject!);
          await this.inSystem(() => this.prisma.identityAccountOperation.updateMany({ where: { id, state: 'pending' }, data: { stage: 'safety_disabled' } }));
        } catch { /* keep persisted gate & reconciliation state */ }
      }
    }
  }

  private async executeProvision(request: Req, operation: IdentityAccountOperation, teacherWorkspaceId?: string) {
    const data = operation.requestData as OperationData;
    let subject = operation.externalSubject;
    if (!subject) {
      if (!operation.credentialExpiresAt || operation.credentialExpiresAt <= new Date()) throw new BadRequestException('初始凭据已过期，请重新发起。');
      const password = this.decrypt(operation);
      if (teacherWorkspaceId) await this.write(request, (tx) => this.checkpoint(operation, { stage: 'create_requested' }, tx), teacherWorkspaceId);
      else await this.checkpoint(operation, { stage: 'create_requested' });
      subject = (await this.directory.createUser({ username: data.username!, displayName: data.displayName!, temporaryPassword: password })).id;
      await this.checkpoint(operation, { externalSubject: subject, stage: 'identity_created', ...savedPasswordData(operation, password, subject) });
    }
    const identity = await this.directory.getUser(subject);
    if (identity.username !== data.username) throw new ConflictException('核验到的身份用户名与本次开通不一致。');

    await this.write(request, async (tx) => {
      const current = await this.activeExecution(tx, operation);
      if (current.externalSubject !== subject) throw new ConflictException('本次开通 subject 已变化。');
      const roles = await this.validateRoles(tx, data.roles!, data.cloudWorkspaceId);
      if (await tx.platformUser.findFirst({ where: { OR: [{ id: current.targetUserId }, { loginUsername: data.username! }, { oidcIssuer: current.issuer, oidcSubject: subject }] } })) {
        throw new ConflictException('身份或用户名已关联其它账号，不能覆盖。');
      }
      const enabled = identity.enabled && (operation.type !== 'adopt' || data.enabled === true);
      await tx.platformUser.create({
        data: {
          id: current.targetUserId, username: data.username!, loginUsername: data.username!, displayName: data.displayName,
          cloudWorkspaceId: data.cloudWorkspaceId ?? null, passwordHash: '', lifecycleType: 'staff', oidcIssuer: current.issuer, oidcSubject: subject,
          role: 'user', isPlatformManager: false, status: enabled ? 'active' : 'disabled', accessBlockReasons: enabled ? [] : ['external_disabled'],
          identitySyncVersion: 1, credentialVersion: current.credentialVersion ?? 0,
        },
      });
      if (data.cloudWorkspaceId) await tx.workspaceMembership.create({ data: { id: randomUUID(), userId: current.targetUserId, cloudWorkspaceId: data.cloudWorkspaceId, source: 'account_provision' } });
      for (const role of roles) {
        const row = await tx.platformRole.findUniqueOrThrow({ where: { key: role.roleKey } });
        await tx.userRoleAssignment.create({ data: { id: randomUUID(), userId: current.targetUserId, roleId: row.id, scopeType: role.scopeType, scopeId: role.scopeId, grantedByUserId: request.adminUser.id } });
      }
      await tx.platformRole.updateMany({ where: { key: { in: roles.map((r) => r.roleKey) } }, data: { revision: { increment: 1 } } });
      await tx.identityAccountOperation.update({ where: { id: current.id }, data: { state: 'completed', stage: 'completed', accountVersion: 1, ...CLEAR_LEASE, encryptedCredential: null } });
      if (current.savedEncryptedCredential) await clearOlderSavedPasswords(tx, current);
      await recordPlatformAudit(tx, request, `platform_account_${operation.type}`, current.targetUserId, {
        operationId: current.id, result: 'completed', loginUsername: data.username!, displayName: data.displayName!, cloudWorkspaceId: data.cloudWorkspaceId ?? null,
        roles: roles.map((r) => ({ roleKey: r.roleKey, scopeType: r.scopeType, scopeId: r.scopeId })), status: enabled ? 'active' : 'disabled',
      }, 'platform_account');
    }, teacherWorkspaceId);
  }

  private async executeAccountChange(request: Req, operation: IdentityAccountOperation, teacherWorkspaceId?: string) {
    const data = operation.requestData as OperationData;
    const subject = operation.externalSubject!;
    let stage = operation.stage;
    if (!teacherWorkspaceId) await this.inSystem(() => this.assertAdmin(request));

    const verifyTeacherChange = () =>
      this.inSystem(async () => {
        if (!teacherWorkspaceId) return;
        const account = await this.teacherTarget(this.prisma, operation.targetUserId, teacherWorkspaceId, true);
        if (account.oidcSubject !== subject || account.identitySyncVersion !== operation.accountVersion || account.identityActiveOperationId !== operation.id) {
          throw new ConflictException('本次教师账号操作已变化，请核对原操作。');
        }
        await this.teacherWorkspace(request, this.prisma, true, teacherWorkspaceId);
      });

    const runStep = async (nextStage: string, action: () => Promise<Prisma.IdentityAccountOperationUpdateManyMutationInput | void>) => {
      await verifyTeacherChange();
      const extra = await action();
      await this.checkpoint(operation, { stage: nextStage, ...(extra ?? {}) });
      stage = nextStage;
    };

    if (operation.type === 'profile') {
      if (stage !== 'profile_updated') {
        await runStep('profile_updated', () =>
          data.username && data.username !== data.beforeUsername
            ? this.directory.updateProfile(subject, data.displayName!, data.username)
            : this.directory.updateProfile(subject, data.displayName!),
        );
      }
    } else if (operation.type === 'password') {
      if (stage !== 'password_updated' && stage !== 'sessions_revoked') {
        if (!operation.credentialExpiresAt || operation.credentialExpiresAt <= new Date()) throw new BadRequestException('初始凭据已过期，请重新发起。');
        const password = this.decrypt(operation);
        await runStep('password_updated', async () => { await this.directory.resetPassword(subject, password); return savedPasswordData(operation, password); });
      }
      if (!(await this.stillCurrent(operation))) return this.supersede(request, operation, teacherWorkspaceId);
      if (stage !== 'sessions_revoked') await runStep('sessions_revoked', () => this.directory.logout(subject));
    } else if (data.status === 'disabled') {
      if (stage !== 'identity_disabled' && stage !== 'sessions_revoked') await runStep('identity_disabled', () => this.directory.setEnabled(subject, false));
      if (stage !== 'sessions_revoked') await runStep('sessions_revoked', () => this.directory.logout(subject));
    } else {
      const account = await this.inSystem(() => this.prisma.platformUser.findUniqueOrThrow({ where: { id: operation.targetUserId }, include: accountAccessInclude }));
      const external = await this.directory.getUser(subject);
      const classDisable = account.classDisabledByOperationId
        ? await this.inSystem(() => this.prisma.classIdentityOperation.findUnique({ where: { id: account.classDisabledByOperationId! } }))
        : null;
      const classOwned = classDisable?.ownershipConfirmed === true && classDisable.subject === subject && classDisable.issuer === account.oidcIssuer;
      if (!external.enabled && !account.identityDisabledByOperationId && !classOwned && !data.confirmExternalDisabled) {
        await this.checkpoint(operation, { state: 'pending', errorCode: 'external_disabled', executionToken: null, leaseExpiresAt: null });
        return;
      }
      const remaining = this.enabledReasons(account.accessBlockReasons, Boolean(data.confirmExternalDisabled));
      if (accountAccessIssue({ ...account, status: 'active', accessBlockReasons: remaining })) throw new ConflictException('账号仍有其它冻结原因。');
      if (!external.enabled) { await verifyTeacherChange(); await this.directory.setEnabled(subject, true); }
      await this.checkpoint(operation, { stage: 'identity_enabled' });
      if (!(await this.directory.getUser(subject)).enabled) throw new ServiceUnavailableException('身份服务尚未确认启用。');
    }

    if (!(await this.stillCurrent(operation))) return this.supersede(request, operation, teacherWorkspaceId);

    await this.write(request, async (tx) => {
      const current = await this.activeExecution(tx, operation);
      if (teacherWorkspaceId) await this.teacherTarget(tx, current.targetUserId, teacherWorkspaceId);
      const account = await this.managedAccount(tx, current.targetUserId);
      if (account.identitySyncVersion !== current.accountVersion || account.identityActiveOperationId !== current.id) throw new ConflictException('账号已有更新的操作。');

      let userUpdate: Prisma.PlatformUserUpdateInput;
      if (operation.type === 'profile') {
        const renaming = Boolean(data.username && data.username !== data.beforeUsername);
        userUpdate = { displayName: data.displayName, ...(renaming ? { loginUsername: data.username!, username: data.username! } : {}) };
      } else if (operation.type === 'password') {
        userUpdate = { accessBlockReasons: account.accessBlockReasons.filter((r) => r !== passwordReason) };
      } else if (data.status === 'disabled') {
        userUpdate = { status: 'disabled', accessBlockReasons: account.accessBlockReasons.filter((r) => r !== pendingReason), identityDisabledByOperationId: current.id };
      } else {
        const reasons = this.enabledReasons(account.accessBlockReasons, Boolean(data.confirmExternalDisabled));
        if (accountAccessIssue({ ...account, status: 'active', accessBlockReasons: reasons })) throw new ConflictException('账号仍有其它冻结原因。');
        userUpdate = { status: 'active', accessBlockReasons: reasons, identityDisabledByOperationId: null, classDisabledByOperationId: null };
      }

      await tx.platformUser.update({ where: { id: account.id }, data: { ...userUpdate, identityActiveOperationId: null } });
      await tx.identityAccountOperation.update({
        where: { id: current.id },
        data: { state: 'completed', stage: 'completed', ...CLEAR_LEASE, ...(operation.type === 'password' ? { encryptedCredential: null } : {}) },
      });
      if (operation.type === 'password' && current.savedEncryptedCredential) await clearOlderSavedPasswords(tx, current);
      await recordPlatformAudit(tx, request, `platform_account_${operation.type}`, account.id, {
        operationId: current.id, result: 'completed',
        ...(operation.type === 'profile' ? {
          before: { ...(data.beforeUsername ? { username: data.beforeUsername } : {}), displayName: data.beforeDisplayName ?? null },
          after: { ...(data.username ? { username: data.username } : {}), displayName: data.displayName! },
        } : {}),
        ...(operation.type === 'status' ? { status: data.status!, explicitlyConfirmedExternalDisable: data.confirmExternalDisabled === true } : {}),
      }, 'platform_account');
    }, teacherWorkspaceId);
  }

  private async activeExecution(tx: Tx, operation: IdentityAccountOperation) {
    const current = await tx.identityAccountOperation.findUniqueOrThrow({ where: { id: operation.id } });
    if (current.state !== 'running' || current.executionToken !== operation.executionToken) throw new ConflictException('本次操作执行权已变化，请重新加载。');
    return current;
  }

  private checkpoint(operation: IdentityAccountOperation, data: Prisma.IdentityAccountOperationUpdateManyMutationInput, db: Tx = this.prisma) {
    return this.inSystem(async () => {
      const updated = await db.identityAccountOperation.updateMany({ where: { id: operation.id, state: 'running', executionToken: operation.executionToken }, data });
      if (updated.count !== 1) throw new ConflictException('本次操作执行权已变化。');
    });
  }

  private async stillCurrent(operation: IdentityAccountOperation) {
    if (operation.type === 'create' || operation.type === 'adopt') return true;
    const account = await this.inSystem(() => this.prisma.platformUser.findUnique({ where: { id: operation.targetUserId } }));
    return account?.identitySyncVersion === operation.accountVersion && account.identityActiveOperationId === operation.id;
  }

  private async supersede(request: Req, operation: IdentityAccountOperation, teacherWorkspaceId?: string) {
    const account = await this.inSystem(() => this.prisma.platformUser.findUniqueOrThrow({ where: { id: operation.targetUserId } }));
    if (!teacherWorkspaceId && (account.status === 'disabled' || account.accessBlockReasons.length)) {
      await this.directory.setEnabled(operation.externalSubject!, false);
      await this.directory.logout(operation.externalSubject!);
    }
    await this.checkpoint(operation, { state: 'superseded', stage: 'superseded', encryptedCredential: null, executionToken: null, leaseExpiresAt: null });
    if (operation.type === 'password') await this.inSystemTx(async (tx) => { await lockAuthorization(tx); await this.clearPasswordBlock(tx, operation); });
    await this.inSystemTx((tx) =>
      recordPlatformAudit(tx, request, `platform_account_${operation.type}_superseded`, account.id, {
        operationId: operation.id, result: 'superseded', latestOperationId: account.identityActiveOperationId,
      }, 'platform_account'),
    );
    if (!teacherWorkspaceId && account.identityActiveOperationId) await this.execute(request, account.identityActiveOperationId);
  }

  private async clearPasswordBlock(tx: Tx, operation: IdentityAccountOperation) {
    const target = await tx.platformUser.findUniqueOrThrow({ where: { id: operation.targetUserId } });
    if (await tx.identityAccountOperation.count({ where: { targetUserId: target.id, type: 'password', accountVersion: { gt: operation.accountVersion! }, state: NOT_TERMINAL } })) return;
    await tx.platformUser.update({
      where: { id: target.id },
      data: { accessBlockReasons: target.accessBlockReasons.filter((r) => r !== passwordReason), ...(target.identityActiveOperationId === operation.id ? { identityActiveOperationId: null } : {}) },
    });
  }

  private enabledReasons(reasons: string[], confirmedExternal: boolean) {
    return reasons.filter((r) => ![manualReason, pendingReason, ...(confirmedExternal ? ['external_disabled'] : [])].includes(r));
  }

  private accountDto(account: Account, latest?: IdentityAccountOperation, workspaceId?: string | null, now?: Date, availableClassIds?: string[]) {
    const visibleClass = (row: { cloudWorkspaceId: string | null; deletedAt: Date | null }) =>
      workspaceId === undefined || (workspaceId !== null && row.cloudWorkspaceId === workspaceId && !row.deletedAt);
    const enrollments = account.classEnrollments.filter((r) => visibleClass(r.class));
    const teacherSeats = account.classTeacherSeats.filter((s) => !s.class.deletedAt && visibleClass(s.class));
    const classIds = new Set([...[...enrollments, ...teacherSeats].map((r) => r.class.id), ...(availableClassIds ?? [])]);
    const visibleAssignments = workspaceId === undefined
      ? account.roleAssignments
      : account.roleAssignments.filter((g) => g.scopeType === 'platform' || (g.scopeType === 'workspace' && g.scopeId === workspaceId) || (g.scopeType === 'class' && classIds.has(g.scopeId)));
    const assignments = visibleAssignments.map((g) => ({
      id: g.id, userId: g.userId, roleKey: g.role.key, roleName: g.role.name, scopeType: g.scopeType, scopeId: g.scopeId, status: g.status,
      role: { id: g.role.id, key: g.role.key, name: g.role.name, description: g.role.description, preset: g.role.preset, revision: g.role.revision,
        permissions: effectivePermissions(g.role.key, g.role.permissions.map((i) => i.permission)) },
    }));
    const overrideRows = account.permissionOverrides ?? [];
    const grants: AccessGrant[] = [
      ...account.roleAssignments.map((g) => ({ id: g.id, userId: account.id, roleKey: g.role.key, permissions: g.role.permissions.map((i) => i.permission), scopeType: g.scopeType, scopeId: g.scopeId, status: g.status, userStatus: account.status })),
      ...overrideRows.map((o) => ({ id: `override:${o.id}`, userId: account.id, roleKey: o.effect === 'grant' ? '__user_override_grant__' : '__user_override_deny__', permissions: [o.permission], scopeType: o.scopeType, scopeId: o.scopeId, status: 'active' as const, userStatus: account.status, overrideEffect: o.effect })),
    ];
    const effective = [...new Set([
      ...permissionsForTarget(grants, account.id, { type: 'platform' }),
      ...(account.cloudWorkspaceId ? permissionsForTarget(grants, account.id, { type: 'workspace', id: account.cloudWorkspaceId }) : []),
      ...teacherSeats.flatMap((s) => [...permissionsForTarget(grants, account.id, { type: 'class', id: s.class.id })]),
    ])];
    const enrollment = enrollments[0];
    const identityNeedsReview = workspaceId !== undefined && !hasCurrentOidcIdentity(account);
    const issue = identityNeedsReview ? 'identity_review_required' : accountAccessIssue(account, now);
    const canChangeStatus = !identityNeedsReview && !account.identityActiveOperationId && (account.status === 'active' ||
      !accountAccessIssue({ ...account, status: 'active', accessBlockReasons: account.accessBlockReasons.filter((r) => ![manualReason, 'external_disabled'].includes(r)) }, now));
    const showFixedWorkspace = workspaceId === undefined || account.cloudWorkspaceId === workspaceId;
    const toClassRef = (c: { id: string; name: string; code: string; expiresAt: Date | null; cloudWorkspaceId: string | null }, relation: 'teacher' | 'learner', current: boolean) =>
      ({ id: c.id, name: c.name, code: c.code, relation, relationship: relation, expiresAt: c.expiresAt, cloudWorkspaceId: c.cloudWorkspaceId, current });
    return {
      id: account.id, loginUsername: account.loginUsername, displayName: account.displayName, status: account.status,
      accessIssue: issue, canChangeStatus, accountLifecycle: account.lifecycleType, version: account.identityProfileVersion,
      cloudWorkspaceId: showFixedWorkspace ? account.cloudWorkspaceId : null,
      cloudWorkspace: showFixedWorkspace ? account.cloudWorkspace : null, workspace: showFixedWorkspace ? account.cloudWorkspace : null,
      assignments, permissionOverrides: overrideRows.map(({ id, permission, effect, scopeType, scopeId }) => ({ id, permission, effect, scopeType, scopeId })),
      effectivePermissions: effective, modules: issue ? [] : modulesFor(grants, account.id),
      ...(enrollment ? { learnerLogin: { username: enrollment.username, classId: enrollment.classId, classCode: enrollment.class.code } } : {}),
      classes: [...teacherSeats.map((s) => toClassRef(s.class, 'teacher', true)), ...enrollments.map((r) => toClassRef(r.class, 'learner', !r.removedAt))],
      sync: latest ? { status: latest.state, state: latest.state, message: operationMessage(latest), lastError: latest.errorCode, errorCode: latest.errorCode, operationId: latest.id, updatedAt: latest.updatedAt } : null,
      createdAt: account.createdAt, updatedAt: account.updatedAt,
    };
  }

  private operationDto(operation: IdentityAccountOperation, account?: Account | null, actorId?: string, latestPasswordId?: string | null, pending = false, learnerReadAllowed = false) {
    const teachingOperation = operation.type.startsWith('learner_');
    const leased = operation.state === 'running' && Boolean(operation.leaseExpiresAt && operation.leaseExpiresAt > new Date());
    const learner = account?.lifecycleType === 'class_managed';
    const sourceClassId = (operation.requestData as { classId?: string }).classId;
    const canRead = learner
      ? learnerReadAllowed && !ordinaryLearnerIssue(account!) && (!sourceClassId || sourceClassId === account!.classEnrollments[0]?.classId)
      : !teachingOperation && actorId === operation.actorUserId;
    const available = Boolean(account && !pending && latestPasswordId === operation.id && canRead && hasReadablePassword(operation, account) && !accountAccessIssue(account));
    const reqData = operation.requestData as OperationData;
    const isTerminal = terminal.has(operation.state);
    return {
      id: operation.id, userId: operation.targetUserId, targetUserId: operation.targetUserId, kind: operation.type, type: operation.type,
      status: operation.state === 'identity_unconfirmed' ? 'pending_verification' : operation.state, state: operation.state, stage: operation.stage,
      message: operationMessage(operation), errorMessage: operation.errorCode ? operationMessage(operation) : null, errorCode: operation.errorCode,
      accountVersion: operation.accountVersion, createdAt: operation.createdAt, updatedAt: operation.updatedAt,
      retryable: !isTerminal && !requiresReconciliation(operation) && !leased, requiresReview: !isTerminal && requiresReconciliation(operation),
      credentialAvailable: available, passwordSetAt: operation.passwordSetAt,
      credentialState: learner && !learnerReadAllowed ? 'forbidden' : available ? 'available' : !isTerminal ? 'pending' : 'unavailable',
      credentialExpiresAt: null, credentialClaimedAt: null,
      allowedActions: teachingOperation || isTerminal ? (available ? ['credential'] : []) : requiresReconciliation(operation) ? ['reconcile'] : leased ? [] : ['retry'],
      reconciliation: { subject: operation.externalSubject, username: reqData.username ?? null, cloudWorkspaceId: reqData.cloudWorkspaceId ?? null, roles: reqData.roles ?? [], status: reqData.status ?? null, expectedUpdatedAt: operation.updatedAt.toISOString() },
      affectedClasses: reqData.affectedClasses ?? [],
    };
  }

  private teacherOperationDto(operation: IdentityAccountOperation, dto = this.operationDto(operation)) {
    return {
      ...dto, affectedClasses: [], allowedActions: dto.allowedActions.filter((a) => a !== 'reconcile'),
      reconciliation: { subject: null, username: (operation.requestData as OperationData).username ?? null, cloudWorkspaceId: null, roles: [], status: null, expectedUpdatedAt: operation.updatedAt.toISOString() },
    };
  }

  private async auditRows(where: Prisma.PlatformAuditEventWhereInput, skip: number, take: number) {
    const rows = await this.prisma.platformAuditEvent.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip, take });
    const events = rows.map((row) => ({ row, kind: auditTargetKind(row.targetType, row.action) }));
    const userIds = new Set<string>(), roleIds = new Set<string>(), roleKeys = new Set<string>();
    for (const { row, kind } of events) {
      userIds.add(row.actorUserId);
      if (isAuditAccount(kind)) userIds.add(row.targetId);
      if (kind === 'role') roleIds.add(row.targetId);
      if (kind === 'role_assignment') {
        const u = auditText(row.changes, 'userId'), r = auditText(row.changes, 'roleKey');
        if (u) userIds.add(u);
        if (r) roleKeys.add(r);
      }
    }
    const [users, roles] = await Promise.all([
      userIds.size ? this.prisma.platformUser.findMany({ where: { id: { in: [...userIds] } }, select: { id: true, loginUsername: true, displayName: true } }) : [],
      roleIds.size || roleKeys.size ? this.prisma.platformRole.findMany({ where: { OR: [{ id: { in: [...roleIds] } }, { key: { in: [...roleKeys] } }] }, select: { id: true, key: true, name: true } }) : [],
    ]);
    const userById = new Map(users.map((u) => [u.id, u]));
    const roleById = new Map(roles.map((r) => [r.id, r.name]));
    const roleByKey = new Map(roles.map((r) => [r.key, r.name]));
    return events.map(({ row, kind }) => {
      const target = isAuditAccount(kind) ? (userById.get(row.targetId) ?? null) : null;
      let targetName = auditSnapshotName(row.changes, kind);
      if (target) targetName ??= target.displayName || target.loginUsername;
      if (kind === 'role') targetName ??= roleById.get(row.targetId) ?? null;
      if (kind === 'role_assignment') {
        const member = userById.get(auditText(row.changes, 'userId') ?? '');
        const roleKey = auditText(row.changes, 'roleKey');
        targetName = [targetName ?? (roleKey ? (roleByKey.get(roleKey) ?? roleKey) : null), member?.displayName || member?.loginUsername].filter(Boolean).join(' · ') || null;
      }
      const details = auditDetails(row.changes, kind);
      return {
        id: row.id, requestId: row.requestId, actorUserId: row.actorUserId, actor: userById.get(row.actorUserId) ?? null,
        action: row.action, targetType: row.targetType, targetId: row.targetId, targetKind: kind, targetName, target,
        createdAt: row.createdAt, result: auditResult(row.changes), details, changes: details,
      };
    });
  }

  private async isAdminActor(request: Req, db: Tx = this.prisma) {
    try { await this.assertAdmin(request, db); return true; } catch { return false; }
  }

  private async assertAdmin(request: Req, db: Tx = this.prisma) {
    const account = await db.platformUser.findUnique({ where: { id: request.adminUser.id }, include: accountAccessInclude });
    if (!account || !hasCurrentOidcIdentity(account) || accountAccessIssue(account) || !isPlatformAdmin(await this.access.grants(request.adminUser.id, db), request.adminUser.id, false, 'enforce')) {
      throw new ForbiddenException('仅有效的平台管理员可管理全局账号、角色与审计。');
    }
    const pending = await db.identityProvisioning.findFirst({ where: { platformUserId: request.adminUser.id, NOT: { phase: 'completed' } } });
    if (provisioningBlocksAccess(pending?.phase ?? null)) throw new ForbiddenException('管理员身份开通尚未完成。');
  }

  private write<T>(request: Req, run: (tx: Tx) => Promise<T>, teacherWorkspaceId?: string, requireWritable = true) {
    if (platformRbacMode() !== 'enforce') throw new ForbiddenException('平台授权尚未启用，暂不开放账号写入。');
    return this.inSystemTx(async (tx) => {
      await lockAuthorization(tx);
      if (teacherWorkspaceId) await this.teacherWorkspace(request, tx, requireWritable, teacherWorkspaceId);
      else await this.assertAdmin(request, tx);
      return run(tx);
    });
  }

  private issuer() {
    const issuer = resolveOidcIssuer();
    if (!issuer) throw new ServiceUnavailableException('账号开通服务未配置身份发行方。');
    return issuer;
  }
}

const ERROR_MESSAGES: Record<string, string> = {
  identity_conflict: '身份或用户名冲突；未接管已有账号。',
  username_edit_disabled: '身份服务未开启用户名修改（editUsernameAllowed），请更新 Realm 配置后重试。',
  password_policy: '账号资料或密码不满足身份服务策略，请修改后重新发起。',
  authorization_changed: '当前管理员权限或角色已变化，请重新核对后重试。',
  role_changed: '角色或关联授权已变化，请重新核对。',
  external_disabled: '身份由外部停用，须管理员明确核验后恢复。',
  directory_unavailable: '平台已保留安全状态，身份同步待重试。',
  credential_expired: '初始凭据领取窗口已结束，请重新重置密码。',
};

function classifyExecutionError(error: unknown, operation: IdentityAccountOperation, fresh: IdentityAccountOperation) {
  const preRequestFailure = error instanceof IdentityDirectoryPreRequestError;
  const unknown = !preRequestFailure && (error instanceof IdentityDirectoryTimeout || (operation.type === 'create' && fresh.stage === 'create_requested' && !(error instanceof ConflictException) && !(error instanceof BadRequestException)));
  const profileConflictCode = operation.type === 'profile' && error instanceof ConflictException ? (/editUsernameAllowed/i.test(error.message) ? 'username_edit_disabled' : 'identity_conflict') : null;
  const code = preRequestFailure ? 'directory_unavailable'
    : profileConflictCode ?? (error instanceof ForbiddenException ? 'authorization_changed'
      : error instanceof BadRequestException ? 'password_policy'
      : error instanceof NotFoundException ? 'identity_missing'
      : error instanceof ConflictException ? (operation.type === 'create' && !fresh.externalSubject ? 'identity_conflict' : 'role_changed')
      : unknown ? 'directory_outcome_unknown' : 'directory_unavailable');
  const failed = !preRequestFailure && (error instanceof BadRequestException || code === 'identity_conflict' || code === 'identity_missing' || code === 'username_edit_disabled');
  return { preRequestFailure, unknown, code, failed };
}

function accountView(value?: string): AccountView | undefined {
  if (value === undefined || value === 'platform' || value === 'learners') return value;
  throw new BadRequestException('用户列表视图无效。');
}

function accountDirectoryWhere(view: AccountView, workspaceId: string | null): Prisma.PlatformUserWhereInput {
  if (view === 'learners') return { lifecycleType: 'class_managed', ...(workspaceId ? { cloudWorkspaceId: workspaceId } : { id: { in: [] } }) };
  return {
    lifecycleType: { in: ['staff', 'legacy_review'] },
    OR: [...(workspaceId ? [{ cloudWorkspaceId: workspaceId }] : []), { cloudWorkspaceId: null }, { lifecycleType: 'staff', roleAssignments: { some: { ...PLATFORM_ADMIN_ASSIGNMENT, scopeId: '' } } }],
  };
}

export const accountDirectoryScope = (workspaceId: string | null): Prisma.PlatformUserWhereInput => ({
  OR: [accountDirectoryWhere('platform', workspaceId), accountDirectoryWhere('learners', workspaceId)],
});

async function currentDirectoryWorkspace(db: Tx, request: Req, workspaceId?: string) {
  if (workspaceId !== undefined && (typeof workspaceId !== 'string' || !workspaceId.trim() || workspaceId.length > 192)) throw new BadRequestException('当前工作空间无效。');
  const actor = await db.platformUser.findUniqueOrThrow({ where: { id: request.adminUser.id }, select: { selectedCloudWorkspaceId: true } });
  if (workspaceId && actor.selectedCloudWorkspaceId && workspaceId !== actor.selectedCloudWorkspaceId) throw new ConflictException('当前工作空间已变化，请刷新页面。');
  const selected = workspaceId ?? actor.selectedCloudWorkspaceId;
  if (!selected) return undefined;
  const current = await db.cloudWorkspace.findFirst({ where: { id: selected, archivedAt: null }, select: { id: true } });
  if (!current) throw new NotFoundException('当前工作空间不可用，请在基础配置中核对。');
  return current.id;
}

export async function assertCurrentDirectoryTarget(db: Tx, request: Req, id: string) {
  const workspaceId = await currentDirectoryWorkspace(db, request, request.headers['x-cloud-workspace-id']);
  if (workspaceId && !(await db.platformUser.count({ where: { id, accountDeletedAt: null, ...accountDirectoryScope(workspaceId) } }))) {
    throw new NotFoundException('当前范围内账号不存在。');
  }
  return workspaceId;
}

function eligibleLearnerAccount(workspaceId: string | null, now: Date): Prisma.PlatformUserWhereInput {
  const issuer = resolveOidcIssuer();
  if (!issuer || platformRbacMode() !== 'enforce') return { id: { in: [] } };
  return {
    status: 'active', accessBlockReasons: { isEmpty: true }, oidcIssuer: { equals: issuer, not: null },
    AND: [{ oidcSubject: { not: null } }, { oidcSubject: { not: '' } }],
    classEnrollments: {
      some: {
        removedAt: null, legacyReviewRequired: false, normalizedUsername: { not: null },
        class: { cloudWorkspaceId: workspaceId, deletedAt: null, expiresAt: { gt: now }, cloudWorkspace: { archivedAt: null, isReadOnly: false, accountUid: { not: null } } },
      },
    },
  };
}

const teacherWhere = (workspaceId: string): Prisma.PlatformUserWhereInput => ({
  lifecycleType: 'staff', cloudWorkspaceId: workspaceId, status: { in: ['active', 'disabled'] }, role: 'user',
  isPlatformManager: false, accountDeletedAt: null, oidcSubject: { not: null }, oidcIssuer: resolveOidcIssuer() ?? '',
  workspaceMemberships: { some: { cloudWorkspaceId: workspaceId }, every: { cloudWorkspaceId: workspaceId } },
  classEnrollments: { none: { removedAt: null } },
  classTeacherSeats: { none: { class: { deletedAt: null, OR: [{ cloudWorkspaceId: null }, { cloudWorkspaceId: { not: workspaceId } }] } } },
  roleAssignments: {
    some: { status: 'active', role: { key: 'teacher', preset: true } },
    none: { status: { not: 'revoked' }, OR: [{ role: { OR: [{ key: { not: 'teacher' } }, { preset: false }] } }, { scopeType: 'workspace', scopeId: { not: workspaceId } }] },
  },
});

const requiresReconciliation = (op: { state: string; errorCode: string | null }) =>
  op.state === 'identity_unconfirmed' || op.errorCode === 'role_changed' || op.errorCode === 'external_disabled';

function pagination(query: Record<string, string>) {
  const page = Number(query.page ?? 1);
  const pageSize = Number(query.pageSize ?? 20);
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) throw new BadRequestException('分页参数无效。');
  return { page, pageSize };
}

function auditResult(value: Prisma.JsonValue | null) {
  const result = auditText(value, 'result');
  if (!result) return 'completed';
  return ['pending', 'pending_verification', 'failed', 'superseded', 'success', 'completed'].includes(result) ? result : 'recorded';
}

function operationMessage(operation: { state: string; errorCode: string | null }) {
  if (operation.state === 'completed') return '已完成身份同步。';
  if (operation.state === 'identity_unconfirmed') return '身份服务结果待核验；请在原操作核对明确 subject 后继续，不能重复创建。';
  if (operation.state === 'superseded') return '已有较新的账号操作，本次操作已停止。';
  return ERROR_MESSAGES[operation.errorCode ?? ''] ?? (operation.state === 'failed' ? '操作失败，请核对后重新发起。' : '操作已保存，身份同步处理中。');
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const credentialContext = (operationId: string, userId: string, purpose: string, version: number, expiresAt: Date) =>
  JSON.stringify({ operationId, userId, purpose, version, expiresAt: expiresAt.toISOString() });
