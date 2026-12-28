import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { IdentityAccountOperation, Prisma } from '@aliyun-cyber-range/database/generated/client';
import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { lockAuthorization } from '../authorization/authorization-invariants';
import { recordPlatformAudit } from '../authorization/platform-audit';
import { hasTeachingPermission } from '../authorization/platform-access';
import { PRESET_ROLE_IDS } from '../authorization/permission-catalog';
import { PlatformAccessService } from '../authorization/platform-access.service';
import { PrismaService } from '../database/prisma.service';
import { resolveOidcIssuer } from '../config/platform-public-url';
import { credentialExpiry, credentialFingerprint, decryptIdentityCredential, encryptIdentityCredential, identityPassword } from '../identity/identity-credential';
import { learnerTechnicalUsername, normalizeLearnerUsername } from '../identity/learner-identity';
import { IdentityDirectoryTimeout, IdentityDirectoryValidation, KeycloakAccountProvisioner } from '../identity/keycloak-account-provisioner';
import { TeachingLearnerLifecycleService } from './teaching-learner-lifecycle.service';
import { hasReadablePassword, latestPasswordOperation, passwordUnavailable, savedPasswordData, clearOlderSavedPasswords } from '../identity/saved-password-record';
import { assertLearnerPasswordCurrent, assertLearnerPasswordIdentity, learnerPasswordTarget, readLearnerPassword, readLearnerSavedPassword } from './learner-password-read';
import { ordinaryLearnerIssue } from './learner-account-policy';
import { importPasswordIssue, readImportPasswordPolicy } from './learner-import-password-policy';
import { TeachingClassService } from './teaching-class.service';
import { textWorkbook } from './text-workbook';

type CreateInput = { operationId: string; username: string; displayName?: string; password?: string; studentNo?: string; email?: string; expectedVersion?: number };
type Data = { classId: string; cloudWorkspaceId: string; username: string; normalizedUsername: string; technicalUsername: string; displayName: string; studentNo: string | null; email: string | null; importBatchId?: string; credentialActorUserId?: string; recoveryActorUserId?: string; legacyImportRowId?: string; legacyImportOperationKey?: string };
const credentialInclude = { ...accountAccessInclude, roleAssignments: { include: { role: { include: { permissions: true } } } }, classTeacherSeats: true } satisfies Prisma.PlatformUserInclude;
const terminal = ['completed', 'failed', 'superseded'];
@Injectable()
export class TeachingLearnerAccountsService {
  constructor(private readonly prisma: PrismaService, private readonly access: PlatformAccessService, private readonly classes: TeachingClassService,
    private readonly directory: KeycloakAccountProvisioner, private readonly lifecycle: TeachingLearnerLifecycleService) {}

  async create(request: AuthenticatedPlatformRequest, classId: string, input: CreateInput, workspaceId?: string) {
    await this.access.ensurePresetRoles();
    await this.transaction(tx => this.prepare(request, classId, input, workspaceId, tx));
    await this.execute(request, input.operationId, workspaceId);
    return this.operation(request, input.operationId, workspaceId);
  }

  async prepare(request: AuthenticatedPlatformRequest, classId: string, input: CreateInput, workspaceId: string | undefined,
    tx: Prisma.TransactionClient, importBatchId?: string) {
    const intent = this.buildCreateIntent(request, classId, input, '', importBatchId);
    const normalizedUsername = intent.requestData.normalizedUsername;
    const requestHash = intent.requestHash;
    await this.authorize(request, classId, workspaceId, tx);
    const previous = await tx.identityAccountOperation.findUnique({ where: { id: input.operationId } });
    if (previous) {
      if (previous.actorUserId !== request.adminUser.id || previous.type !== 'learner_create' || previous.requestHash !== requestHash) throw new ConflictException('操作 ID 已用于其它请求。');
      return previous;
    }
    const target = await this.classes.manageable(request.adminUser, classId, workspaceId, 'teaching.class.manage', tx, true);
    if (!importBatchId && input.expectedVersion !== target.lifecycleVersion) throw new ConflictException('班级资料已变化，请刷新后创建。');
    if (!target.expiresAt || new Date(target.expiresAt) <= new Date()) throw new ConflictException('班级已到期或有效期未确认。');
    if (await tx.classEnrollment.count({ where: { classId, normalizedUsername, removedAt: null, legacyReviewRequired: false } })) throw new ConflictException('本班已有同名学员。');
    if (await tx.identityAccountOperation.count({ where: { type: 'learner_create', state: { notIn: terminal },
      AND: [{ requestData: { path: ['classId'], equals: classId } }, { requestData: { path: ['normalizedUsername'], equals: normalizedUsername } }] } })) throw new ConflictException('本班已有同名学员的开通操作，请先核验。');
    intent.requestData.cloudWorkspaceId = target.cloudWorkspaceId!;
    const op = await tx.identityAccountOperation.create({ data: intent });
    await recordPlatformAudit(tx, request, 'teaching_learner_create_intent', intent.targetUserId, { operationId: input.operationId, classId, username: input.username.trim(), result: 'pending' }, 'teaching_learner');

    return op;
  }

  buildCreateIntent(request: AuthenticatedPlatformRequest, classId: string, input: CreateInput, cloudWorkspaceId: string, importBatchId?: string) {
    if (!input || typeof input.operationId !== 'string' || !/^[^\s]{8,192}$/.test(input.operationId)) throw new BadRequestException('操作 ID 无效。');
    const normalizedUsername = normalizeLearnerUsername(input.username);
    if (input.password !== undefined && typeof input.password !== 'string') throw new BadRequestException('密码格式无效。');
    const displayName = input.displayName === undefined ? input.username.trim() : input.displayName;
    if (typeof displayName !== 'string' || !displayName.trim() || [...displayName.trim()].length > 80) throw new BadRequestException('请填写 80 字以内的显示名。');
    if (input.studentNo !== undefined && (typeof input.studentNo !== 'string' || input.studentNo.length > 80)) throw new BadRequestException('学号无效。');
    if (input.email !== undefined && (typeof input.email !== 'string' || input.email.length > 254 || input.email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email.trim()))) throw new BadRequestException('邮箱格式无效。');
    const requestHash = credentialFingerprint(input.operationId, JSON.stringify({ classId, normalizedUsername, displayName: displayName.trim(), studentNo: input.studentNo?.trim() || null, email: input.email?.trim() || null, password: input.password || null }));
    const targetUserId = randomUUID(), password = identityPassword(input.password), expiresAt = credentialExpiry();
    const data: Data = { classId, cloudWorkspaceId, username: input.username.trim(), normalizedUsername, technicalUsername: learnerTechnicalUsername(targetUserId),
      displayName: displayName.trim(), studentNo: input.studentNo?.trim() || null, email: input.email?.trim() || null,
      ...(importBatchId ? { importBatchId, credentialActorUserId: request.adminUser.id } : {}) };
    return { id: input.operationId, actorUserId: request.adminUser.id, targetUserId, type: 'learner_create', requestHash,
      requestData: data, issuer: this.issuer(), credentialVersion: 1, credentialExpiresAt: expiresAt, credentialMaterialExpiresAt: expiresAt,
      encryptedCredential: encryptIdentityCredential(learnerCreateCredentialContext(input.operationId, targetUserId, expiresAt), password) };
  }

  async prepareLegacy(request: AuthenticatedPlatformRequest, tx: Prisma.TransactionClient, input: {
    rowId: string; batchId: string; operationKey: string; targetUserId: string; classId: string; username: string;
    displayName: string; subject: string; originalActorUserId: string; operationId: string;
  }, workspaceId: string) {
    const target = await this.authorize(request, input.classId, workspaceId, tx);
    if (!target.expiresAt || new Date(target.expiresAt) <= new Date()) throw new ConflictException('班级已到期，不能补建账号关系。');
    const prior = await tx.identityAccountOperation.findUnique({ where: { id: input.operationId } });
    if (prior) {
      const data = prior.requestData as unknown as Data;
      if (prior.targetUserId !== input.targetUserId || prior.externalSubject !== input.subject || data.legacyImportRowId !== input.rowId || prior.issuer !== this.issuer()) throw new ConflictException('原核验操作事实不一致。');
      if (prior.leaseExpiresAt && prior.leaseExpiresAt > new Date()) throw new ConflictException('原核验仍在处理，请稍后查询。');
      if (prior.state !== 'completed') await tx.identityAccountOperation.update({ where: { id: prior.id }, data: { state: 'queued', errorCode: null,
        requestData: { ...data, recoveryActorUserId: request.adminUser.id } } });
      return prior;
    }
    const normalizedUsername = normalizeLearnerUsername(input.username);
    const existing = await tx.platformUser.findUnique({ where: { id: input.targetUserId }, include: credentialInclude });
    const existingEnrollment = existing?.classEnrollments.find(e => e.classId === input.classId);
    if (existing && (ordinaryLearnerIssue(existing) || accountAccessIssue(existing) || existing.oidcSubject !== input.subject || existing.oidcIssuer !== this.issuer()
      || existing.loginUsername !== learnerTechnicalUsername(input.targetUserId) || !existingEnrollment
      || existingEnrollment.normalizedUsername !== normalizedUsername)) throw new ConflictException('原账号、权限或班级与旧行不一致，不能接管。');
    if (await tx.classEnrollment.count({ where: { classId: input.classId, normalizedUsername, removedAt: null, userId: { not: input.targetUserId } } })) throw new ConflictException('本班同名已属于其它账号。');
    if (await tx.identityAccountOperation.count({ where: { targetUserId: input.targetUserId, state: { notIn: terminal } } })) throw new ConflictException('原账号有其它未完成身份操作。');
    const data: Data = { classId: target.id, cloudWorkspaceId: target.cloudWorkspaceId!, username: input.username, normalizedUsername,
      technicalUsername: learnerTechnicalUsername(input.targetUserId), displayName: input.displayName || input.username,
      studentNo: null, email: null, recoveryActorUserId: request.adminUser.id, legacyImportRowId: input.rowId, legacyImportOperationKey: input.operationKey };
    const op = await tx.identityAccountOperation.create({ data: { id: input.operationId, actorUserId: input.originalActorUserId, targetUserId: input.targetUserId,
      type: 'learner_create', state: existing ? 'completed' : 'queued', stage: existing ? 'completed' : 'identity_confirmed', issuer: this.issuer(), externalSubject: input.subject,
      credentialVersion: existing?.credentialVersion ?? 0, requestHash: credentialFingerprint(input.operationId, JSON.stringify({ rowId: input.rowId, subject: input.subject, targetUserId: input.targetUserId })), requestData: data } });
    if (existing) await this.completeLegacy(tx, data, op);
    return op;
  }

  async operation(request: AuthenticatedPlatformRequest, id: string, workspaceId?: string) {
    if (await this.lifecycleOperation(id)) return this.lifecycle.operation(request, id, workspaceId);
    return runInSystemCloudWorkspaceScope(async () => {
      const op = await this.load(request, id, workspaceId, this.prisma, true);
      const data = op.requestData as unknown as Data;
      const user = await this.prisma.platformUser.findUnique({ where: { id: op.targetUserId }, include: credentialInclude });
      const target = await this.prisma.teachingClass.findUniqueOrThrow({ where: { id: data.classId } });
      const administrator = await this.administrator(request);
      const leased = op.state === 'running' && Boolean(op.leaseExpiresAt && op.leaseExpiresAt > new Date());
      const latest = user ? await latestPasswordOperation(this.prisma, user) : null;
      const readAllowed = (await this.access.teaching(request.adminUser, 'teaching.learner.password.read', target.cloudWorkspaceId!, target.id)).ok;
      const createAllowed = (await this.access.teaching(request.adminUser, 'iam.user.create_learner', target.cloudWorkspaceId!, target.id)).ok;
      const credentialAvailable = Boolean(readAllowed && user && latest?.id === op.id
        && !accountAccessIssue(user) && !ordinaryLearnerIssue(user) && hasReadablePassword(op, user)
        && user.classEnrollments.some(e => e.classId === data.classId && !e.removedAt && !e.legacyReviewRequired && !e.class.deletedAt)
        && !await this.prisma.identityAccountOperation.count({ where: { targetUserId: user.id, state: { notIn: terminal } } }));
      return { id: op.id, operationId: op.id, userId: op.targetUserId, state: op.state, status: op.state, stage: op.stage, errorCode: op.errorCode,
        username: data.username, displayName: data.displayName, classId: data.classId, className: target.name, classCode: target.code, createdAt: op.createdAt,
        updatedAt: op.updatedAt, credentialAvailable, passwordSetAt: op.passwordSetAt, credentialState: !readAllowed ? 'forbidden' : !terminal.includes(op.state) ? 'pending' : credentialAvailable ? 'available' : 'unavailable', message: messages[op.errorCode ?? ''] ?? (op.state === 'completed' ? '学员账号已创建。' : '学员开通尚未完成，请按状态处理。'),
        reconciliation: administrator ? { username: data.technicalUsername, subject: op.externalSubject, issuer: op.issuer } : null,
        requiresReview: op.state === 'identity_unconfirmed',
        allowedActions: { retry: createAllowed && !target.deletedAt && !terminal.includes(op.state) && op.state !== 'identity_unconfirmed' && !leased,
          reconcile: administrator && !target.deletedAt && op.state === 'identity_unconfirmed' && !leased,
          claimCredential: credentialAvailable, viewPassword: credentialAvailable } };
    });
  }

  async list(request: AuthenticatedPlatformRequest, query: { page?: string; pageSize?: string; classId?: string; userId?: string; scope?: string }, workspaceId?: string) {
    return runInSystemCloudWorkspaceScope(async () => {
      const page = Number(query.page ?? 1), pageSize = Number(query.pageSize ?? 25);
      if (!Number.isInteger(page) || page < 1 || page > 10000 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100 || query.userId !== undefined && (typeof query.userId !== 'string' || !query.userId.trim() || query.userId.length > 192) || query.scope && query.scope !== 'all') throw new BadRequestException('查询范围无效。');
      const admin = await this.administrator(request);
      if (query.scope === 'all' && !admin) throw new ForbiddenException('无权查看全部开通记录。');
      const fixedId = query.scope === 'all' ? undefined : await this.classes.workspaceId(request.adminUser, workspaceId);
      const classes = admin
        ? await this.prisma.teachingClass.findMany({ where: fixedId ? { cloudWorkspaceId: fixedId } : {}, select: { id: true } })
        : await this.classes.authorizedClasses(request.adminUser, workspaceId, 'teaching.class.read');
      const ids = classes.map(row => row.id).filter(id => !query.classId || id === query.classId);
      if (!ids.length) return { items: [], total: 0, page, pageSize };
      const grants = await this.access.grants(request.adminUser.id);
      const clauses: Prisma.IdentityAccountOperationWhereInput[] = [];
      for (const classId of ids) {
        const common = { requestData: { path: ['classId'], equals: classId } };
        const has = (permission: 'teaching.learner.password.read' | 'iam.user.create_learner' | 'teaching.learner.disable' | 'teaching.learner.enable' | 'teaching.learner.reset_password' | 'teaching.learner.delete') => admin || hasTeachingPermission(grants, request.adminUser.id, permission, fixedId!, classId);
        if (has('iam.user.create_learner') || has('teaching.learner.password.read')) clauses.push({ ...common, type: 'learner_create' });
        if (has('teaching.learner.reset_password') || has('teaching.learner.password.read')) clauses.push({ ...common, type: 'learner_password' });
        if (has('teaching.learner.delete')) clauses.push({ ...common, type: 'learner_delete' });
        for (const action of ['disable', 'enable'] as const) if (has(`teaching.learner.${action}`)) clauses.push({ type: 'learner_status', AND: [common, { requestData: { path: ['action'], equals: action } }] });
      }
      if (!clauses.length) return { items: [], total: 0, page, pageSize };
      const where: Prisma.IdentityAccountOperationWhereInput = { OR: clauses };
      if (query.userId) where.targetUserId = query.userId;
      if (!admin) {
        const visible = new Set((await this.classes.learners(request.adminUser, workspaceId)).map(user => user.id));
        const accounts = await this.prisma.platformUser.findMany({ where: { lifecycleType: 'class_managed', cloudWorkspaceId: fixedId }, select: { id: true } });
        const tombstones = new Set((await this.prisma.platformUser.findMany({ where: { accountDeletedAt: { not: null }, cloudWorkspaceId: fixedId }, select: { id: true } })).map(user => user.id));
        const hiddenIds = accounts.filter(user => !visible.has(user.id) && !tombstones.has(user.id)).map(user => user.id);
        if (query.userId && hiddenIds.includes(query.userId)) return { items: [], total: 0, page, pageSize };
        if (!query.userId) where.targetUserId = { notIn: hiddenIds };
      }
      const [rows, total] = await Promise.all([
        this.prisma.identityAccountOperation.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * pageSize, take: pageSize }),
        this.prisma.identityAccountOperation.count({ where }),
      ]);
      const items = await Promise.all(rows.map(row => this.operation(request, row.id, fixedId ?? (row.requestData as unknown as Data).cloudWorkspaceId)));
      return { items, total, page, pageSize };
    });
  }
  async retry(request: AuthenticatedPlatformRequest, id: string, workspaceId?: string) {
    if (await this.lifecycleOperation(id)) return this.lifecycle.retry(request, id, workspaceId);
    return runInSystemCloudWorkspaceScope(async () => {
      const op = await this.load(request, id, workspaceId);
      if ((op.requestData as unknown as Data).importBatchId) throw new ConflictException('请从原导入批次恢复本行。');
      if (op.state === 'identity_unconfirmed') throw new ConflictException('外部创建结果不确定，请先核验 subject。');
      await this.execute(request, id, workspaceId); return this.operation(request, id, workspaceId);
    });
  }
  async reconcile(request: AuthenticatedPlatformRequest, id: string, input: { subject?: string; expectedUpdatedAt?: string; resetExpiredCredential?: boolean; password?: string }, workspaceId?: string) {
    if (await this.lifecycleOperation(id)) return this.lifecycle.reconcile(request, id, input, workspaceId);
    return runInSystemCloudWorkspaceScope(async () => {
      if (!await this.administrator(request)) throw new ForbiddenException('外部身份核验须由平台管理员执行。');
      if (input.subject !== undefined && (typeof input.subject !== 'string' || !input.subject.trim() || input.subject.length > 192)) throw new BadRequestException('身份编号无效。');
      const op = await this.load(request, id, workspaceId);
      if (op.state !== 'identity_unconfirmed' || op.updatedAt.toISOString() !== input.expectedUpdatedAt || op.leaseExpiresAt && op.leaseExpiresAt > new Date()) throw new ConflictException('操作已变化，请刷新后核验。');
      const subject = op.externalSubject ?? input.subject;
      if (!subject || op.externalSubject && input.subject && op.externalSubject !== input.subject) throw new ConflictException('请核对原始 subject，不能更换已确认身份。');
      const external = await this.directory.learnerIdentity(subject);
      if (external.protectedIdentity || !external.enabled) throw new ConflictException('身份受保护或已停用，不能纳管为普通学员。');
      const data = op.requestData as unknown as Data;
      if (external.username !== data.technicalUsername) throw new ConflictException('subject 与本次技术账号不符。');
      await this.transaction(async tx => {
        if (!await this.administrator(request, tx)) throw new ForbiddenException('外部身份核验须由平台管理员执行。');
        await this.authorize(request, data.classId, workspaceId, tx);
        if (await tx.platformUser.count({ where: { OR: [{ oidcIssuer: op.issuer, oidcSubject: subject }, { loginUsername: data.technicalUsername }] } })) throw new ConflictException('身份已关联平台账号，不能接管。');
        const changed = await tx.identityAccountOperation.updateMany({ where: { id, updatedAt: op.updatedAt, state: 'identity_unconfirmed' }, data: {
          externalSubject: subject, requestData: { ...data, recoveryActorUserId: request.adminUser.id }, state: 'queued', stage: 'identity_confirmed', executionToken: null, leaseExpiresAt: null, errorCode: null,
          // A manually reconciled identity has no trustworthy initial credential to deliver.
          ...(op.externalSubject ? {} : { encryptedCredential: null, credentialVersion: 0 }) } });
        if (changed.count !== 1) throw new ConflictException('操作已变化。');
        await recordPlatformAudit(tx, request, 'teaching_learner_create_reconcile', op.targetUserId, { operationId: id, classId: data.classId, subject }, 'teaching_learner');
      });
      await this.execute(request, id, workspaceId); return this.operation(request, id, workspaceId);
    });
  }
  async passwordRecord(request: AuthenticatedPlatformRequest, userId: string, workspaceId?: string) {
    return this.transaction(tx => readLearnerPassword(tx, { access: this.access, directory: this.directory }, request, userId, { workspaceId }));
  }

  async classAccountWorkbook(request: AuthenticatedPlatformRequest, classId: string, userIds: string[] | undefined, workspaceId?: string) {
    if (!Array.isArray(userIds) || !userIds.length || userIds.length > 500
      || userIds.some(userId => typeof userId !== 'string' || !/^[^\s]{1,192}$/.test(userId))
      || new Set(userIds).size !== userIds.length) throw new BadRequestException('请选择 1 至 500 个不同的学员账号。');

    const selection = await this.transaction(async tx => {
      const target = await this.classes.manageable(request.adminUser, classId, workspaceId, 'teaching.learner.password.read', tx);
      const context = { classId, workspaceId: target.cloudWorkspaceId! };
      const entries = await this.checkClassAccountSelection(userIds, 1, async userId => {
        const { user, username } = await learnerPasswordTarget(tx, userId, context);
        if (ordinaryLearnerIssue(user)) throw passwordUnavailable();
        const operation = await assertLearnerPasswordCurrent(tx, user);
        return { userId, username, operationId: operation.id, oidcSubject: user.oidcSubject, loginUsername: user.loginUsername };
      });
      return { context, entries };
    });
    await runInSystemCloudWorkspaceScope(() => this.lifecycle.assertDirectoryActor(request, this.prisma));
    await this.checkClassAccountSelection(selection.entries, 8, record => assertLearnerPasswordIdentity(this.directory, record));
    return this.transaction(async tx => {
      const currentClass = await this.classes.manageable(request.adminUser, classId, selection.context.workspaceId, 'teaching.learner.password.read', tx);
      await this.lifecycle.assertDirectoryActor(request, tx);
      const records = await this.checkClassAccountSelection(selection.entries, 1, async record => {
        const { user, username } = await learnerPasswordTarget(tx, record.userId, selection.context);
        if (ordinaryLearnerIssue(user) || username !== record.username || user.oidcSubject !== record.oidcSubject
          || user.loginUsername !== record.loginUsername) throw passwordUnavailable();
        const operation = await assertLearnerPasswordCurrent(tx, user, record.operationId);
        const password = await readLearnerSavedPassword(tx, operation, user);
        return { operationId: operation.id, username, password };
      });
      await recordPlatformAudit(tx, request, 'teaching_class_accounts_download', classId,
        { userIds, operationIds: records.map(record => record.operationId), count: userIds.length }, 'teaching_class');
      return textWorkbook([['班级', '班级代码', '用户名', '平台最近设置的密码'],
        ...records.map(record => [currentClass.name, currentClass.code ?? '', record.username, record.password])], '学员账号');
    });
  }

  private async checkClassAccountSelection<Target extends string | { userId: string }, Result>(
    targets: Target[], concurrency: number, verify: (target: Target) => Promise<Result>,
  ) {
    const records: Result[] = [];
    const issues: { userId: string; message: string }[] = [];
    for (let offset = 0; offset < targets.length; offset += concurrency) {
      const group = targets.slice(offset, offset + concurrency);
      const results = await Promise.allSettled(group.map(verify));
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') { records.push(result.value); return; }
        const failure = result.reason;
        if (failure instanceof IdentityDirectoryTimeout) throw new ServiceUnavailableException('账号身份暂无法核验，请重试导出。');
        if (!(failure instanceof HttpException) || ![404, 409].includes(failure.getStatus())) throw failure;
        const target = group[index];
        const response = failure.getResponse();
        const pending = typeof response === 'object' && 'code' in response && response.code === 'PASSWORD_OPERATION_PENDING';
        issues.push({ userId: typeof target === 'string' ? target : target.userId, message: pending
          ? '账号操作尚未完成，请先核验原操作。'
          : failure.getStatus() === 404 ? '学员已不在可读取范围，或身份待核验。' : '没有可读取的保存密码，或账号当前状态不允许读取。' });
      });
    }
    if (issues.length) throw new ConflictException({ code: 'CLASS_ACCOUNT_EXPORT_UNAVAILABLE',
      message: '所选名单有账号暂不能导出，文件未下载。请核对名单后重试。', items: issues });
    return records;
  }

  async credential(request: AuthenticatedPlatformRequest, id: string, workspaceId?: string) {
    return this.transaction(tx => this.credentialInTransaction(request, id, workspaceId, tx));
  }

  async credentialInTransaction(request: AuthenticatedPlatformRequest, id: string, workspaceId: string | undefined, tx: Prisma.TransactionClient, classId?: string) {
    const operation = await tx.identityAccountOperation.findUnique({ where: { id } });
    if (!operation || !['learner_create', 'learner_password', 'create', 'password'].includes(operation.type)) throw new NotFoundException('账号密码操作不存在。');
    const sourceClassId = (operation.requestData as { classId?: string }).classId;
    return readLearnerPassword(tx, { access: this.access, directory: this.directory }, request, operation.targetUserId,
      { workspaceId, classId: classId ?? sourceClassId, operationId: id });
  }

  async execute(request: AuthenticatedPlatformRequest, id: string, workspaceId?: string) {
    const op = await this.transaction(async tx => {
      const row = await this.load(request, id, workspaceId, tx);
      if (terminal.includes(row.state) || row.state === 'identity_unconfirmed' || row.leaseExpiresAt && row.leaseExpiresAt > new Date()) return null;
      if (row.stage === 'create_requested' && !row.externalSubject) {
        await tx.identityAccountOperation.update({ where: { id }, data: { state: 'identity_unconfirmed', errorCode: 'directory_outcome_unknown', executionToken: null, leaseExpiresAt: null } }); return null;
      }
      const rowData = row.requestData as unknown as Data;
      await this.authorize(request, rowData.classId, workspaceId, tx);
      const target = await tx.teachingClass.findUniqueOrThrow({ where: { id: rowData.classId } });
      if (target.deletedAt || !target.expiresAt || target.expiresAt <= new Date()) {
        await tx.identityAccountOperation.update({ where: { id }, data: { state: 'pending', errorCode: 'authorization_or_class_changed' } }); return null;
      }
      return tx.identityAccountOperation.update({ where: { id }, data: { state: 'running', executionToken: randomUUID(), leaseExpiresAt: new Date(Date.now() + 60000), errorCode: null } });
    });
    if (!op) return;
    const data = op.requestData as unknown as Data;
    try {
      let subject = op.externalSubject;
      if (!subject) {
        if (!op.encryptedCredential || !op.credentialExpiresAt || (op.credentialMaterialExpiresAt ?? op.credentialExpiresAt) <= new Date() || op.credentialExpiresAt <= new Date()) {
          await this.checkpoint(op, { state: 'pending', errorCode: 'credential_expired', executionToken: null, leaseExpiresAt: null });
          return;
        }
        const password = decryptIdentityCredential(learnerCreateCredentialContext(op.id, op.targetUserId, op.credentialExpiresAt), op.encryptedCredential);
        if (data.importBatchId || data.legacyImportRowId) {
          const issue = importPasswordIssue(password, readImportPasswordPolicy(await this.directory.passwordPolicy()));
          if (issue) {
            await this.checkpoint(op, { state: 'pending', errorCode: 'identity_validation', executionToken: null, leaseExpiresAt: null });
            return;
          }
        }
        await this.checkpoint(op, { stage: 'create_requested' });
        let receipt: string | undefined;
        let directoryWriteStarted = false;
        try {
          await this.transaction(async tx => {
            await this.authorize(request, data.classId, workspaceId, tx);
            const current = await tx.identityAccountOperation.findUniqueOrThrow({ where: { id } });
            if (current.executionToken !== op.executionToken || current.stage !== 'create_requested' || current.externalSubject) throw new ConflictException('执行权已变化。');
            if (data.importBatchId || data.legacyImportRowId) await this.assertDirectoryActor(request, tx);
            const material = await tx.identityAccountOperation.findUniqueOrThrow({ where: { id } });
            if (!material.encryptedCredential || !material.credentialExpiresAt || (material.credentialMaterialExpiresAt ?? material.credentialExpiresAt) <= new Date() || material.executionToken !== op.executionToken) throw new BadRequestException({ code: 'CREDENTIAL_MATERIAL_EXPIRED', message: '执行材料已过期或状态已变化，请恢复原操作。' });
            directoryWriteStarted = true;
            const identity = await this.directory.createUser({ username: data.technicalUsername, displayName: data.displayName, temporaryPassword: password });
            receipt = identity.id;
            await tx.identityAccountOperation.update({ where: { id }, data: { externalSubject: receipt, stage: 'identity_created', ...savedPasswordData(op, password, receipt) } });
          });
        } catch (error) {
          if (receipt) await this.saveReceipt(op, receipt, password);
          else if (!directoryWriteStarted) await this.checkpoint(op, { stage: 'intent' });
          throw error;
        }
        subject = receipt!;
        await this.checkpoint(op, { externalSubject: subject, stage: 'identity_created' });
      }
      const external = (data.importBatchId || data.legacyImportRowId) ? await this.directory.learnerIdentity(subject) : await this.directory.getUser(subject);
      if (external.protectedIdentity || external.username !== data.technicalUsername || !external.enabled) throw new ConflictException('外部身份与本次开通不一致或已停用。');
      await this.transaction(async tx => {
        await this.authorize(request, data.classId, workspaceId, tx);
        if (data.importBatchId || data.legacyImportRowId) await this.assertDirectoryActor(request, tx);
        const target = await tx.teachingClass.findUniqueOrThrow({ where: { id: data.classId } });
        if (!target.expiresAt || target.expiresAt <= new Date()) throw new ConflictException('班级已到期。');
        const current = await tx.identityAccountOperation.findUniqueOrThrow({ where: { id } });
        if (current.executionToken !== op.executionToken || current.externalSubject !== subject) throw new ConflictException('操作状态变化。');
        await tx.platformUser.create({ data: { id: op.targetUserId, username: data.technicalUsername, loginUsername: data.technicalUsername,
          lifecycleType: 'class_managed', cloudWorkspaceId: target.cloudWorkspaceId, oidcIssuer: op.issuer, oidcSubject: subject,
          displayName: data.displayName, studentNo: data.studentNo, email: data.email, passwordHash: '', role: 'user', status: 'active', credentialVersion: op.credentialVersion ?? 0 } });
        await tx.userRoleAssignment.create({ data: { id: randomUUID(), userId: op.targetUserId, roleId: PRESET_ROLE_IDS.learner, scopeType: 'platform', scopeId: '', grantedByUserId: request.adminUser.id } });
        await tx.classEnrollment.create({ data: { classId: target.id, userId: op.targetUserId, username: data.username, normalizedUsername: data.normalizedUsername } });
        await tx.teachingClass.update({ where: { id: target.id }, data: { lifecycleVersion: { increment: 1 } } });
        await tx.identityAccountOperation.update({ where: { id }, data: { state: 'completed', stage: 'completed', executionToken: null, leaseExpiresAt: null, errorCode: null, encryptedCredential: null } });
        if (current.savedEncryptedCredential) await clearOlderSavedPasswords(tx, current);
        if (data.legacyImportRowId) await this.completeLegacy(tx, data, op);
        await recordPlatformAudit(tx, request, 'teaching_learner_create', op.targetUserId, { operationId: id, classId: target.id, username: data.username, result: 'completed', originalActorUserId: op.actorUserId, recoveryActorUserId: data.recoveryActorUserId ?? null, importBatchId: data.importBatchId ?? null }, 'teaching_learner');
      });
    } catch (error) {
      const fresh = await this.prisma.identityAccountOperation.findUniqueOrThrow({ where: { id } });
      if (fresh.executionToken !== op.executionToken) return;
      const unknown = !fresh.externalSubject && (error instanceof IdentityDirectoryTimeout || fresh.stage === 'create_requested' && !(error instanceof ConflictException) && !(error instanceof IdentityDirectoryValidation));
      const materialExpired = error instanceof BadRequestException && typeof error.getResponse() === 'object' && (error.getResponse() as { code?: string }).code === 'CREDENTIAL_MATERIAL_EXPIRED';
      const failed = !fresh.externalSubject && (error instanceof ConflictException || error instanceof IdentityDirectoryValidation);
      await this.prisma.identityAccountOperation.updateMany({ where: { id, executionToken: op.executionToken }, data: {
        state: unknown ? 'identity_unconfirmed' : failed ? 'failed' : 'pending', executionToken: null, leaseExpiresAt: null,
        errorCode: materialExpired ? 'credential_expired' : unknown ? 'directory_outcome_unknown' : failed ? error instanceof BadRequestException ? 'identity_validation' : 'identity_conflict' : 'authorization_or_class_changed',
        ...(failed ? { stage: error instanceof IdentityDirectoryValidation ? 'identity_rejected' : 'identity_conflict', encryptedCredential: null } : {}) } });
    }
  }
  private async completeLegacy(tx: Prisma.TransactionClient, data: Data, op: IdentityAccountOperation) {
    if (!data.legacyImportRowId || !data.legacyImportOperationKey) return;
    const row = await tx.importRow.findUniqueOrThrow({ where: { id: data.legacyImportRowId } });
    if (row.platformUserId && row.platformUserId !== op.targetUserId || row.externalSubject && row.externalSubject !== op.externalSubject) throw new ConflictException('旧行事实已变化。');
    await tx.importRow.update({ where: { id: row.id }, data: { status: 'completed', externalSubject: op.externalSubject, identityOperationId: op.id, errorCode: null } });
    const provision = await tx.identityProvisioning.findUnique({ where: { operationKey: data.legacyImportOperationKey } });
    if (provision?.platformUserId && provision.platformUserId !== op.targetUserId || provision?.externalSubject && provision.externalSubject !== op.externalSubject) throw new ConflictException('旧目录核验事实不一致。');
    await tx.identityProvisioning.upsert({ where: { operationKey: data.legacyImportOperationKey }, create: { id: randomUUID(), operationKey: data.legacyImportOperationKey,
      username: row.username, platformUserId: op.targetUserId, externalSubject: op.externalSubject, phase: 'completed' }, update: { phase: 'completed', externalSubject: op.externalSubject } });
  }
  async assertDirectoryActor(request: AuthenticatedPlatformRequest, tx: Prisma.TransactionClient = this.prisma) {
    const actor = await tx.platformUser.findUnique({ where: { id: request.adminUser.id }, include: accountAccessInclude });
    if (!actor || accountAccessIssue(actor) || actor.oidcIssuer !== this.issuer() || !actor.oidcSubject) throw new ForbiddenException('执行者身份不可用。');
    const external = await this.directory.getUser(actor.oidcSubject);
    if (!external.enabled || external.username !== actor.loginUsername) throw new ForbiddenException('执行者目录身份已停用或变化。');
  }
  private async saveReceipt(op: IdentityAccountOperation, subject: string, password: string) {
    // A trustworthy late receipt may add the original subject, but cannot take a newer lease.
    await this.prisma.identityAccountOperation.updateMany({ where: { id: op.id, targetUserId: op.targetUserId, requestHash: op.requestHash,
      externalSubject: null, stage: 'create_requested', state: { notIn: ['completed', 'superseded'] } },
      data: { externalSubject: subject, stage: 'identity_created', ...savedPasswordData(op, password, subject) } });
  }
  private async lifecycleOperation(id: string) {
    const op = await runInSystemCloudWorkspaceScope(() => this.prisma.identityAccountOperation.findUnique({ where: { id }, select: { type: true } }));
    return Boolean(op && ['learner_status', 'learner_password', 'learner_delete'].includes(op.type));
  }
  private async load(request: AuthenticatedPlatformRequest, id: string, workspaceId?: string, tx: Prisma.TransactionClient = this.prisma, passwordRead = false) {
    const op = await tx.identityAccountOperation.findUnique({ where: { id } });
    if (!op || op.type !== 'learner_create') throw new NotFoundException('学员操作不存在。');
    if (op.issuer !== this.issuer()) throw new ConflictException('身份服务已变化，请联系管理员核验原操作。');
    const data = op.requestData as unknown as Data;
    if (passwordRead) {
      const target = await tx.teachingClass.findUnique({ where: { id: data.classId } });
      if (!target?.cloudWorkspaceId) throw new NotFoundException('学员操作不存在。');
      const read = await this.access.teaching(request.adminUser, 'teaching.learner.password.read', target.cloudWorkspaceId, target.id, tx);
      await this.classes.manageable(request.adminUser, target.id, workspaceId, read.ok ? 'teaching.learner.password.read' : 'teaching.class.read', tx);
      return op;
    }
    if (await this.administrator(request, tx)) {
      const fixedId = await this.classes.workspaceId(request.adminUser, workspaceId, tx);
      const target = await tx.teachingClass.findUnique({ where: { id: data.classId } });
      if (!target || target.cloudWorkspaceId !== fixedId) throw new NotFoundException('学员操作不存在。');
    } else {
      await this.authorize(request, data.classId, workspaceId, tx);
      const user = await tx.platformUser.findUnique({ where: { id: op.targetUserId }, include: credentialInclude });
      if (user && !user.classEnrollments.some(e => e.classId === data.classId)) {
        const anchors = user.classEnrollments.length
          ? user.classEnrollments
          : await tx.classEnrollment.findMany({ where: { userId: user.id, legacyReviewRequired: false },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1 });
        if (!anchors.length) throw new NotFoundException('学员不在可管理范围。');
        let readable = false;
        let lastError: unknown;
        for (const anchor of anchors) {
          try {
            await this.classes.manageable(request.adminUser, anchor.classId, workspaceId, 'teaching.class.read', tx);
            readable = true;
            break;
          } catch (error) {
            lastError = error;
          }
        }
        if (!readable) throw lastError ?? new NotFoundException('学员不在可管理范围。');
      }
    }
    return op;
  }
  private async administrator(request: AuthenticatedPlatformRequest, tx: Prisma.TransactionClient = this.prisma) {
    return (await this.access.teaching(request.adminUser, 'teaching.class.manage', '', undefined, tx)).platformAdmin;
  }
  private async authorize(request: AuthenticatedPlatformRequest, classId: string, workspaceId: string | undefined, tx: Prisma.TransactionClient) {
    return runInSystemCloudWorkspaceScope(async () => {
      const target = await this.classes.manageable(request.adminUser, classId, workspaceId, 'teaching.class.manage', tx, true);
      if (!(await this.access.teaching(request.adminUser, 'iam.user.create_learner', target.cloudWorkspaceId!, classId, tx)).ok) throw new ForbiddenException('无权创建学员。');
      return target;
    });
  }
  private async checkpoint(op: IdentityAccountOperation, data: Prisma.IdentityAccountOperationUpdateManyMutationInput) {
    const updated = await this.prisma.identityAccountOperation.updateMany({ where: { id: op.id, state: 'running', executionToken: op.executionToken }, data: { leaseExpiresAt: new Date(Date.now() + 60000), ...data } });
    if (updated.count !== 1) throw new ConflictException('本次开通执行权已变化，请刷新原操作。');
  }
  private transaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>) { return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => { await lockAuthorization(tx); return work(tx); }, { timeout: 120000, maxWait: 30000 })); }
  private issuer() { const value = resolveOidcIssuer(); if (!value) throw new ConflictException('身份发行方未配置。'); return value; }
}
const messages: Record<string, string> = { directory_outcome_unknown: '身份服务结果不确定，请核验本次 subject。', identity_conflict: '身份或用户名冲突，请核对。',
  identity_validation: '账号资料、密码策略或凭据期限不符合要求。', authorization_or_class_changed: '班级、权限或身份状态变化，请处理后重试原操作。' };
export function learnerCreateCredentialContext(operationId: string, userId: string, expiresAt: Date) { return JSON.stringify({ operationId, userId, purpose: 'learner_create', version: 1, expiresAt: expiresAt.toISOString() }); }
