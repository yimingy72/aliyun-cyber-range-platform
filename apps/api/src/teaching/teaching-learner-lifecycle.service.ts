import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { IdentityAccountOperation, Prisma } from '@aliyun-cyber-range/database/generated/client';
import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { lockAuthorization } from '../authorization/authorization-invariants';
import { recordPlatformAudit } from '../authorization/platform-audit';
import { PrismaService } from '../database/prisma.service';
import { resolveOidcIssuer } from '../config/platform-public-url';
import { PlatformAccessService } from '../authorization/platform-access.service';
import { credentialExpiry, credentialFingerprint, decryptIdentityCredential, encryptIdentityCredential, identityPassword } from '../identity/identity-credential';
import { IdentityDirectoryTimeout, IdentityDirectoryValidation, KeycloakAccountProvisioner } from '../identity/keycloak-account-provisioner';
import { hasReadablePassword, latestPasswordOperation, savedPasswordData, clearOlderSavedPasswords } from '../identity/saved-password-record';
import { TeachingClassService } from './teaching-class.service';
import { generateImportPassword, readImportPasswordPolicy } from './learner-import-password-policy';
import { readLearnerPassword } from './learner-password-read';
import { learnerAccountActions, learnerActionPermissions, ordinaryLearnerIssue, teacherDisableReason, type LearnerAccountAction } from './learner-account-policy';

const include = { ...accountAccessInclude, roleAssignments: { include: { role: { include: { permissions: true } } } }, classTeacherSeats: true } satisfies Prisma.PlatformUserInclude;
const terminal = ['completed', 'failed', 'superseded'];
type Input = { operationId: string; expectedVersion: number; password?: string; status?: 'active' | 'disabled'; classId?: string };
type Data = { classId: string; classVersion: number; enrollmentId: string; aliasVersion: number; cloudWorkspaceId: string;
  username: string; displayName: string; action: LearnerAccountAction; disableOwned: boolean; credentialActorUserId?: string; recoveryActorUserId?: string; importCredentialRecoveryId?: string; importRowId?: string; sourceOperationId?: string; expectedCredentialVersion?: number; expectedIdentityVersion?: number };
@Injectable()
export class TeachingLearnerLifecycleService {
  constructor(private readonly prisma: PrismaService, private readonly access: PlatformAccessService,
    private readonly classes: TeachingClassService, private readonly directory: KeycloakAccountProvisioner) {}

  async actions(request: AuthenticatedPlatformRequest, id: string, workspaceId?: string) {
    return this.transaction(async tx => {
      const user = await this.target(tx, id);
      await this.resolveTargetEnrollment(tx, request, user, 'teaching.class.read', workspaceId, false);
      const active = user.classEnrollments.filter(e => !e.removedAt && !e.legacyReviewRequired && !e.class.deletedAt);
      const manageableClassIds = new Set<string>();
      for (const enrollment of active) {
        try {
          await this.classes.manageable(request.adminUser, enrollment.classId, workspaceId, 'teaching.class.read', tx);
          manageableClassIds.add(enrollment.classId);
        } catch (error) {
          if (!(error instanceof ForbiddenException) && !(error instanceof NotFoundException)) throw error;
        }
      }
      return learnerAccountActions(user, request.adminUser.id, await this.access.grants(request.adminUser.id, tx), manageableClassIds);
    });
  }
  status(request: AuthenticatedPlatformRequest, id: string, input: Input, workspaceId?: string) {
    if (!input || !['active', 'disabled'].includes(input.status ?? '')) throw new BadRequestException('账号状态无效。');
    return this.accept(request, id, input.status === 'active' ? 'enable' : 'disable', input, workspaceId);
  }
  password(request: AuthenticatedPlatformRequest, id: string, input: Input, workspaceId?: string) {
    return this.accept(request, id, 'reset_password', input, workspaceId);
  }
  deleteAccount(request: AuthenticatedPlatformRequest, id: string, input: Input, workspaceId?: string) {
    return this.accept(request, id, 'delete', input, workspaceId);
  }
  private async accept(request: AuthenticatedPlatformRequest, id: string, action: LearnerAccountAction, input: Input, workspaceId?: string) {
    if (!input || typeof input.operationId !== 'string' || !/^[^\s]{8,192}$/.test(input.operationId)
      || !Number.isInteger(input.expectedVersion) || input.expectedVersion < 0 || input.password !== undefined && typeof input.password !== 'string') throw new BadRequestException('操作 ID、版本或密码格式无效。');
    const requestHash = credentialFingerprint(input.operationId, JSON.stringify({ id, action, password: input.password || null, expectedVersion: input.expectedVersion, ...(input.classId ? { classId: input.classId } : {}) }));
    await this.acceptIntent(input.operationId, async tx => {
      const previous = await tx.identityAccountOperation.findUnique({ where: { id: input.operationId } });
      if (previous) {
        if (previous.actorUserId !== request.adminUser.id || previous.targetUserId !== id || previous.requestHash !== requestHash || !this.owns(previous)) throw new ConflictException('操作 ID 已用于其它请求。');
        await this.load(request, previous.id, workspaceId, tx);
        return;
      }
      await this.prepareAction(request, tx, id, action, input, requestHash, workspaceId);

    });
    await this.execute(request, input.operationId, workspaceId);
    return this.operation(request, input.operationId, workspaceId);
  }

  private async prepareAction(request: AuthenticatedPlatformRequest, tx: Prisma.TransactionClient, id: string, action: LearnerAccountAction,
    input: Input, requestHash: string, workspaceId?: string, reserved?: IdentityAccountOperation) {
    const user = await this.target(tx, id);
    const issue = ordinaryLearnerIssue(user);
    if (issue) throw new ConflictException(issue);
    const frozen = reserved?.requestData as unknown as Data | undefined;
    const current = await this.resolveTargetEnrollment(
      tx,
      request,
      user,
      learnerActionPermissions[action],
      workspaceId,
      true,
      frozen
        ? { classId: frozen.classId }
        : { classId: input.classId, preferEnableReason: action === 'enable' },
    );
    if (action === 'delete') await this.assertCanDeleteAllActiveClasses(tx, request, user, workspaceId);
    if (reserved && !reserved.passwordResetBatchId) await this.classes.manageable(request.adminUser, current.classId, workspaceId, 'teaching.class.manage', tx, true);
    if (user.id === request.adminUser.id) throw new ForbiddenException('不能从学员入口操作本人账号。');
    if (user.identitySyncVersion !== input.expectedVersion) throw new ConflictException('账号或身份版本已变化，请刷新后操作。');
    if (reserved && ((!reserved.passwordResetBatchId && accountAccessIssue(user)) || user.credentialVersion !== (reserved.requestData as unknown as Data).expectedCredentialVersion
      || reserved.credentialVersion !== user.credentialVersion + 1)) throw new ConflictException('账号已发生其它密码或状态变化，请刷新原批次。');
    if (reserved?.passwordResetBatchId) {
      const frozen = reserved.requestData as unknown as Data;
      if (user.cloudWorkspaceId !== frozen.cloudWorkspaceId || current.id !== frozen.enrollmentId || current.aliasVersion !== frozen.aliasVersion || user.oidcIssuer !== reserved.issuer || user.oidcSubject !== reserved.externalSubject) throw new ConflictException('账号或班级关联已变化，请核验原操作。');
    }
    if (reserved && (!reserved.encryptedCredential || !reserved.credentialExpiresAt || (reserved.credentialMaterialExpiresAt ?? reserved.credentialExpiresAt) <= new Date())) throw new ConflictException({ code: 'CREDENTIAL_MATERIAL_EXPIRED', message: '排队执行材料已过期，请明确重新生成后恢复原任务。' });
    await this.noPending(tx, user.id, reserved?.id);
    let identity: Awaited<ReturnType<KeycloakAccountProvisioner['learnerIdentity']>> | null;
    try { identity = await this.directory.learnerIdentity(user.oidcSubject!); }
    catch (error) { if (action === 'delete' && error instanceof NotFoundException) identity = null; else throw error; }
    if (reserved && !reserved.passwordResetBatchId && !identity?.enabled) throw new ConflictException('目录账号已停用，不能批量替换密码。');
    if (identity && (identity.id !== user.oidcSubject || identity.username !== user.loginUsername || identity.protectedIdentity)) throw new ConflictException('外部身份受保护或关联不一致，请交管理员核验。');
    if (action === 'disable' && user.accessBlockReasons.some(reason => reason.startsWith('teacher_manual_disabled:'))) {
      throw new ConflictException('账号已处于教师停用状态，不能重复叠加其它班级停用原因。');
    }
    if (action === 'enable') this.enableable(user, current.classId);
    const type = action === 'reset_password' ? 'learner_password' : action === 'delete' ? 'learner_delete' : 'learner_status';
    const data: Data = { ...(reserved?.requestData as unknown as Data | undefined), classId: current.classId, classVersion: current.class.lifecycleVersion, enrollmentId: current.id,
      aliasVersion: current.aliasVersion, cloudWorkspaceId: user.cloudWorkspaceId!, username: current.username!, displayName: user.displayName ?? current.username!, action, disableOwned: identity?.enabled ?? false };
    const reasons = [...new Set([...user.accessBlockReasons, action === 'delete' ? 'account_delete_pending' : action === 'reset_password' ? 'password_reset_pending' : 'identity_sync_pending',
      ...(action === 'disable' ? [teacherDisableReason(current.classId)] : [])])];
    const updated = await tx.platformUser.update({ where: { id }, data: { accessBlockReasons: reasons,
      ...(action === 'disable' || action === 'delete' || action === 'enable' ? { status: 'disabled' } : {}),
      identitySyncVersion: { increment: 1 }, credentialVersion: { increment: 1 }, identityActiveOperationId: input.operationId } });
    await tx.identityAccountOperation.updateMany({ where: { targetUserId: id, ...(reserved ? { id: { not: reserved.id } } : {}), encryptedCredential: { not: null } }, data: { encryptedCredential: null } });
    const expiresAt = action === 'reset_password' ? credentialExpiry() : null;
    if (reserved) {
      await tx.identityAccountOperation.update({ where: { id: reserved.id }, data: { state: 'queued', stage: 'intent', errorCode: null, accountVersion: updated.identitySyncVersion,
        requestData: data, credentialVersion: updated.credentialVersion } });
    } else {
      await tx.identityAccountOperation.create({ data: { id: input.operationId, actorUserId: request.adminUser.id, targetUserId: id, type, requestHash, requestData: data,
        issuer: user.oidcIssuer!, externalSubject: user.oidcSubject, accountVersion: updated.identitySyncVersion,
        ...(expiresAt ? { credentialVersion: updated.credentialVersion, credentialExpiresAt: expiresAt, credentialMaterialExpiresAt: expiresAt,
          encryptedCredential: encryptIdentityCredential(learnerPasswordCredentialContext(input.operationId, id, updated.credentialVersion, expiresAt), identityPassword(input.password)) } : {}) } });
    }
    await recordPlatformAudit(tx, request, `teaching_learner_${action}_intent`, id, { operationId: input.operationId, classId: current.classId, result: 'pending' }, 'teaching_learner');
  }

  async reservePasswordReset(request: AuthenticatedPlatformRequest, tx: Prisma.TransactionClient, batchId: string,
    item: { userId: string; expectedIdentityVersion: number; expectedCredentialVersion: number; classId?: string }, password: string, workspaceId?: string) {
    const user = await this.target(tx, item.userId);
    const current = await this.resolveTargetEnrollment(tx, request, user, 'teaching.learner.reset_password', workspaceId, true, { classId: item.classId });
    const issue = ordinaryLearnerIssue(user);
    if (issue) throw new ConflictException(issue);
    if (user.id === request.adminUser.id) throw new ForbiddenException('不能从学员入口操作本人账号。');
    if (user.identitySyncVersion !== item.expectedIdentityVersion || user.credentialVersion !== item.expectedCredentialVersion) throw new ConflictException('账号或密码版本已变化，请刷新后操作。');
    await this.noPending(tx, user.id);
    const id = randomUUID(), expiresAt = credentialExpiry();
    const data: Data = { classId: current.classId, classVersion: current.class.lifecycleVersion, enrollmentId: current.id,
      aliasVersion: current.aliasVersion, cloudWorkspaceId: user.cloudWorkspaceId!, username: current.username!, displayName: user.displayName ?? current.username!,
      action: 'reset_password', disableOwned: false, expectedIdentityVersion: item.expectedIdentityVersion, expectedCredentialVersion: item.expectedCredentialVersion };
    await tx.identityAccountOperation.create({ data: { id, passwordResetBatchId: batchId, actorUserId: request.adminUser.id, targetUserId: user.id,
      type: 'learner_password', state: 'preparing', stage: 'awaiting_validation', requestHash: credentialFingerprint(id, JSON.stringify(item)), requestData: data,
      issuer: user.oidcIssuer!, externalSubject: user.oidcSubject, credentialVersion: user.credentialVersion + 1,
      credentialExpiresAt: expiresAt, credentialMaterialExpiresAt: expiresAt,
      encryptedCredential: encryptIdentityCredential(learnerPasswordCredentialContext(id, user.id, user.credentialVersion + 1, expiresAt), password) } });
    await recordPlatformAudit(tx, request, 'teaching_learner_reset_password_intent', user.id, { operationId: id, passwordResetBatchId: batchId, classId: current.classId, result: 'pending' }, 'teaching_learner');
  }

  async preparePasswordReset(request: AuthenticatedPlatformRequest, id: string, workspaceId?: string) {
    try {
      return await this.transaction(async tx => {
        const op = await this.load(request, id, workspaceId, tx);
        if (!op.passwordResetBatchId) throw new ConflictException('操作不属于主动批量重置。');
        if (op.stage !== 'awaiting_validation') return ['queued', 'running'].includes(op.state);
        if (!['preparing', 'pending'].includes(op.state)) return false;
        await this.assertDirectoryActor(request, tx);
        const data = op.requestData as unknown as Data;
        await this.prepareAction(request, tx, op.targetUserId, 'reset_password', { operationId: id, expectedVersion: data.expectedIdentityVersion! }, op.requestHash, workspaceId, op);
        return true;
      });
    } catch (error) {
      const response = error instanceof HttpException ? error.getResponse() : null;
      const code = response && typeof response === 'object' && 'code' in response ? String(response.code) : 'authorization_or_class_changed';
      await runInSystemCloudWorkspaceScope(() => this.prisma.identityAccountOperation.updateMany({ where: { id, stage: 'awaiting_validation', state: { in: ['preparing', 'pending'] } }, data: { state: 'pending', errorCode: code } }));
      return false;
    }
  }

  async prepareRecovery(request: AuthenticatedPlatformRequest, id: string, workspaceId?: string) {
    try {
      return await this.transaction(async tx => {
        const op = await this.load(request, id, workspaceId, tx);
        if (op.state !== 'preparing' || op.stage !== 'awaiting_validation') return ['queued', 'running'].includes(op.state);
        const data = op.requestData as unknown as Data;
        if (!data.importCredentialRecoveryId) throw new ConflictException('操作不是批次凭据恢复。');
        await this.assertDirectoryActor(request, tx);
        await this.prepareAction(request, tx, op.targetUserId, 'reset_password', { operationId: id, expectedVersion: data.expectedIdentityVersion! }, op.requestHash, workspaceId, op);
        return true;
      });
    } catch (error) {
      const response = error instanceof HttpException ? error.getResponse() : null;
      const code = response && typeof response === 'object' && 'code' in response ? String(response.code) : 'authorization_or_class_changed';
      await runInSystemCloudWorkspaceScope(() => this.prisma.identityAccountOperation.updateMany({ where: { id, state: 'preparing', stage: 'awaiting_validation' }, data: { state: 'pending', errorCode: code } }));
      return false;
    }
  }
  async assertDirectoryActor(request: AuthenticatedPlatformRequest, tx: Prisma.TransactionClient) {
    const user = await tx.platformUser.findUnique({ where: { id: request.adminUser.id }, include: accountAccessInclude });
    if (!user || accountAccessIssue(user) || user.oidcIssuer !== resolveOidcIssuer() || !user.oidcSubject) throw new ForbiddenException('执行者身份不可用。');
    const external = await this.directory.getUser(user.oidcSubject);
    if (!external.enabled || external.username !== user.loginUsername) throw new ForbiddenException('执行者目录身份已停用或变化。');
  }

  async operation(request: AuthenticatedPlatformRequest, id: string, workspaceId?: string) {
    return this.transaction(tx => this.operationInTransaction(request, id, workspaceId, tx));
  }

  async operationInTransaction(request: AuthenticatedPlatformRequest, id: string, workspaceId: string | undefined, tx: Prisma.TransactionClient) {
    const op = await this.load(request, id, workspaceId, tx, true);
    const data = op.requestData as unknown as Data;
    const user = await this.target(tx, op.targetUserId);
    const target = await tx.teachingClass.findUniqueOrThrow({ where: { id: data.classId } });
    const leased = op.state === 'running' && Boolean(op.leaseExpiresAt && op.leaseExpiresAt > new Date());
    const latest = await latestPasswordOperation(tx, user);
    const noPending = !await tx.identityAccountOperation.count({ where: { targetUserId: user.id, state: { notIn: terminal } } });
    const readAllowed = (await this.access.teaching(request.adminUser, 'teaching.learner.password.read', target.cloudWorkspaceId!, target.id, tx)).ok;
    const actionAllowed = (await this.access.teaching(request.adminUser, learnerActionPermissions[data.action], target.cloudWorkspaceId!, target.id, tx)).ok;
    const credentialAvailable = readAllowed && latest?.id === op.id && noPending && this.credentialAvailable(op, user);
    const recipientId = op.type === 'learner_password' ? data.credentialActorUserId ?? op.actorUserId : null;
    const actorIds = [...new Set([op.actorUserId, data.recoveryActorUserId, recipientId].filter((value): value is string => Boolean(value)))];
    const profiles = await tx.platformUser.findMany({ where: { id: { in: actorIds } }, select: { id: true, displayName: true, loginUsername: true } });
    const actor = (userId: string | null | undefined) => {
      if (!userId) return null;
      const profile = profiles.find(row => row.id === userId);
      return { id: userId, displayName: profile?.displayName ?? profile?.loginUsername ?? '历史操作者', loginUsername: profile?.loginUsername ?? null };
    };
    const deliveryStatus = !readAllowed ? 'forbidden' : credentialAvailable ? 'available' : !terminal.includes(op.state) ? 'pending' : 'unavailable';
    const actors = { initiator: actor(op.actorUserId), recovery: actor(data.recoveryActorUserId), credentialRecipient: actor(recipientId) };
    const credentialDelivery = { status: deliveryStatus, claimedAt: null, expiresAt: null, claimant: null };
    const done = op.state === 'completed';
    const passwordUnknown = op.type === 'learner_password' && op.stage === 'reset_password_requested';
    const credentialRecoveryRequired = op.type === 'learner_password' && (['reset_password_requested', 'intent', 'password_reapply_confirmed'].includes(op.stage) || Boolean(op.passwordResetBatchId && op.stage === 'awaiting_validation')) && (!op.encryptedCredential || !op.credentialExpiresAt || (op.credentialMaterialExpiresAt ?? op.credentialExpiresAt) <= new Date() || op.credentialExpiresAt <= new Date());
    const awaitingMessage = op.passwordResetBatchId
      ? op.state === 'pending' ? messages[op.errorCode ?? ''] ?? '密码重置尚未开始，请处理原操作。' : '密码重置已排队，尚未替换密码或阻断账号。'
      : '凭据恢复已排队，尚未替换密码或阻断账号。';
    const loginAccount = op.stage === 'enable_ended_disabled' ? 'disabled' : op.state === 'failed' ? 'rejected' : done ? data.action === 'delete' ? 'deleted' : data.action === 'disable' ? 'disabled' : data.action === 'enable' ? 'enabled' : 'password_reset' : 'pending';
    return { id: op.id, operationId: op.id, passwordResetBatchId: op.passwordResetBatchId, userId: op.targetUserId, type: op.type, action: data.action, state: op.state, status: op.state, stage: op.stage,
      errorCode: op.errorCode, username: data.username, displayName: data.displayName, classId: data.classId, className: target.name, classCode: target.code,
      createdAt: op.createdAt, updatedAt: op.updatedAt, credentialAvailable, passwordSetAt: op.passwordSetAt, credentialState: deliveryStatus, credentialRecoveryRequired, actors, credentialDelivery, reconciliation: null,
      message: op.stage === 'awaiting_validation' ? awaitingMessage : op.stage === 'recovery_stopped' ? '尚未开始的凭据恢复已停止。' : op.stage === 'enable_ended_disabled' ? op.errorCode === 'external_identity_missing' ? '原登录身份不存在，账号保持禁用，本次启用已结束。' : '保持禁用，本次启用已结束。' : op.stage === 'password_policy_rejected' ? '身份服务拒绝新密码，请修改后重新发起。' : done ? data.action === 'delete' ? '登录账号已删除，历史记录保留。' : '账号操作已完成。' : messages[op.errorCode ?? ''] ?? '平台已限制账号访问，身份操作尚未完成。',
      requiresReview: passwordUnknown || op.state === 'identity_unconfirmed' || op.errorCode === 'authorization_or_class_changed', accountDeletedAt: user.accountDeletedAt,
      effects: { loginAccount, enrollment: done && data.action === 'delete' ? 'closed' : 'retained', history: 'retained', activities: null, environments: null, resourceRecovery: 'not_integrated' },
      allowedActions: { retry: actionAllowed && !passwordUnknown && !done && !terminal.includes(op.state) && !leased && (op.errorCode !== 'authorization_or_class_changed' || Boolean(op.passwordResetBatchId && op.stage === 'awaiting_validation')),
        reconcile: (!op.passwordResetBatchId || op.stage !== 'awaiting_validation') && actionAllowed && !done && !terminal.includes(op.state) && !leased, regenerateCredential: actionAllowed && credentialRecoveryRequired && !leased, claimCredential: credentialAvailable, viewPassword: credentialAvailable } };
  }
  async retry(request: AuthenticatedPlatformRequest, id: string, workspaceId?: string) {
    await this.transaction(async tx => {
      const op = await this.load(request, id, workspaceId, tx);
      if (op.type === 'learner_password' && op.stage === 'reset_password_requested') throw new ConflictException('密码写入结果未知，请先核验原操作并确认继续。');
    });
    const row = await runInSystemCloudWorkspaceScope(() => this.prisma.identityAccountOperation.findUniqueOrThrow({ where: { id } }));
    if (row.passwordResetBatchId && row.stage === 'awaiting_validation' && !await this.preparePasswordReset(request, id, workspaceId)) return this.operation(request, id, workspaceId);
    await this.execute(request, id, workspaceId);
    return this.operation(request, id, workspaceId);
  }
  async reconcile(request: AuthenticatedPlatformRequest, id: string, input: { expectedUpdatedAt?: string; resetExpiredCredential?: boolean; password?: string }, workspaceId?: string) {
    if (!input?.expectedUpdatedAt) throw new ConflictException('操作版本已变化，请刷新后核验。');
    if (input?.resetExpiredCredential !== undefined && typeof input.resetExpiredCredential !== 'boolean' || input?.password !== undefined && (typeof input.password !== 'string' || !input.resetExpiredCredential)) throw new BadRequestException('凭据恢复参数无效。');
    const queuedBatch = await runInSystemCloudWorkspaceScope(() => this.prisma.identityAccountOperation.findUnique({ where: { id } }));
    if (queuedBatch?.passwordResetBatchId && queuedBatch.stage === 'awaiting_validation') {
      await this.transaction(async tx => {
        const op = await this.load(request, id, workspaceId, tx);
        if (op.updatedAt.toISOString() !== input.expectedUpdatedAt || terminal.includes(op.state) || op.stage !== 'awaiting_validation' || op.leaseExpiresAt && op.leaseExpiresAt > new Date()) throw new ConflictException('操作版本已变化，请刷新后核验。');
        await this.assertDirectoryActor(request, tx);
        const expired = !op.encryptedCredential || !op.credentialExpiresAt || (op.credentialMaterialExpiresAt ?? op.credentialExpiresAt) <= new Date();
        if (expired !== Boolean(input.resetExpiredCredential)) throw new ConflictException(expired ? '排队执行材料已过期，请明确重新生成密码并继续。' : '本次操作无需重新生成执行材料。');
        const data = op.requestData as unknown as Data;
        data.recoveryActorUserId = request.adminUser.id;
        if (expired) {
          const expiresAt = credentialExpiry();
          const password = input.password ? identityPassword(input.password) : generateImportPassword(readImportPasswordPolicy(await this.directory.passwordPolicy()));
          await tx.identityAccountOperation.update({ where: { id }, data: { credentialExpiresAt: expiresAt, credentialMaterialExpiresAt: expiresAt, requestData: data,
            encryptedCredential: encryptIdentityCredential(learnerPasswordCredentialContext(id, op.targetUserId, op.credentialVersion!, expiresAt), password) } });
          await recordPlatformAudit(tx, request, 'teaching_learner_expired_credential_regenerate', op.targetUserId,
            { operationId: id, passwordResetBatchId: op.passwordResetBatchId, classId: data.classId }, 'teaching_learner');
        } else await tx.identityAccountOperation.update({ where: { id }, data: { requestData: data } });
        const current = await tx.identityAccountOperation.findUniqueOrThrow({ where: { id } });
        await this.prepareAction(request, tx, op.targetUserId, 'reset_password', { operationId: id, expectedVersion: data.expectedIdentityVersion! }, op.requestHash, workspaceId, current);
      });
      await this.execute(request, id, workspaceId);
      return this.operation(request, id, workspaceId);
    }
    if (await this.finishUnavailableEnable(request, id, workspaceId, input.expectedUpdatedAt)) return this.operation(request, id, workspaceId);
    await this.transaction(async tx => {
      const op = await this.load(request, id, workspaceId, tx);
      if (op.updatedAt.toISOString() !== input?.expectedUpdatedAt || terminal.includes(op.state) || op.leaseExpiresAt && op.leaseExpiresAt > new Date()) throw new ConflictException('操作版本已变化，请刷新后核验。');
      const data = op.requestData as unknown as Data;
      const user = await this.assertCurrent(tx, request, op, workspaceId);
      // The original subject is immutable. A new identity can never be adopted by recovery.
      const current = user.classEnrollments.find(e => e.classId === data.classId && e.id === data.enrollmentId);
      if (!current) throw new NotFoundException('学员已离开原班级，原教师不能继续操作。');
      data.recoveryActorUserId = request.adminUser.id;
      const expired = op.type === 'learner_password' && ['reset_password_requested', 'intent', 'password_reapply_confirmed'].includes(op.stage)
        && (!op.encryptedCredential || !op.credentialExpiresAt || (op.credentialMaterialExpiresAt ?? op.credentialExpiresAt) <= new Date() || op.credentialExpiresAt <= new Date());
      if (expired && !input.resetExpiredCredential) throw new ConflictException('原密码结果未确认且交付期限已过，请明确重新生成密码并继续。');
      if (input.resetExpiredCredential && !expired) throw new ConflictException('本次操作无需重新生成过期凭据，请刷新状态。');
      let renewal: Prisma.IdentityAccountOperationUpdateInput = {};
      if (expired) {
        const external = await this.directory.learnerIdentity(op.externalSubject!);
        if (external.protectedIdentity || external.username !== user.loginUsername) throw new ConflictException('外部身份受保护或关联变化，请交管理员核验。');
        const expiresAt = credentialExpiry(), password = (data.importCredentialRecoveryId || op.passwordResetBatchId) && !input.password ? generateImportPassword(readImportPasswordPolicy(await this.directory.passwordPolicy())) : identityPassword(input.password);
        const updated = await tx.platformUser.update({ where: { id: user.id }, data: { credentialVersion: { increment: 1 } } });
        data.credentialActorUserId = request.adminUser.id;
        renewal = { credentialVersion: updated.credentialVersion, credentialExpiresAt: expiresAt, credentialMaterialExpiresAt: expiresAt, credentialReadyAt: null, credentialClaimedAt: null,
          encryptedCredential: encryptIdentityCredential(learnerPasswordCredentialContext(id, user.id, updated.credentialVersion, expiresAt), password) };
        await recordPlatformAudit(tx, request, 'teaching_learner_expired_credential_regenerate', user.id,
          { operationId: id, classId: data.classId, originalActorUserId: op.actorUserId, credentialRecipientUserId: request.adminUser.id, credentialVersion: updated.credentialVersion }, 'teaching_learner');
      }
      await tx.identityAccountOperation.update({ where: { id }, data: { ...renewal, state: 'queued', errorCode: null,
        requestData: { ...data, classVersion: current.class.lifecycleVersion },
        ...(data.action === 'reset_password' && op.stage === 'reset_password_requested' ? { stage: 'password_reapply_confirmed' } : {}), executionToken: null, leaseExpiresAt: null } });
      await recordPlatformAudit(tx, request, 'teaching_learner_operation_reconcile', user.id, { operationId: id, classId: data.classId }, 'teaching_learner');
    });
    await this.execute(request, id, workspaceId);
    return this.operation(request, id, workspaceId);
  }
  async credential(request: AuthenticatedPlatformRequest, id: string, workspaceId?: string) {
    return this.transaction(tx => this.credentialInTransaction(request, id, workspaceId, tx));
  }

  async credentialInTransaction(request: AuthenticatedPlatformRequest, id: string, workspaceId: string | undefined, tx: Prisma.TransactionClient) {
    const operation = await tx.identityAccountOperation.findUnique({ where: { id } });
    if (!operation || operation.type !== 'learner_password') throw new NotFoundException('学员密码操作不存在。');
    return readLearnerPassword(tx, { access: this.access, directory: this.directory }, request, operation.targetUserId,
      { workspaceId, classId: (operation.requestData as unknown as Data).classId, operationId: id });
  }

  async execute(request: AuthenticatedPlatformRequest, id: string, workspaceId?: string) {
    if (await this.finishUnavailableEnable(request, id, workspaceId)) return;
    const op = await this.transaction(async tx => {
      const row = await this.load(request, id, workspaceId, tx);
      if (terminal.includes(row.state) || row.leaseExpiresAt && row.leaseExpiresAt > new Date()) return null;
      if (row.type === 'learner_password' && row.stage === 'reset_password_requested') {
        await tx.identityAccountOperation.update({ where: { id }, data: { state: 'identity_unconfirmed', errorCode: 'directory_outcome_unknown', executionToken: null, leaseExpiresAt: null } });
        return null;
      }
      await this.assertCurrent(tx, request, row, workspaceId);
      if (row.type === 'learner_password' && ['intent', 'password_reapply_confirmed'].includes(row.stage) && (!row.encryptedCredential || !row.credentialExpiresAt || (row.credentialMaterialExpiresAt ?? row.credentialExpiresAt) <= new Date())) {
        await tx.identityAccountOperation.update({ where: { id }, data: { state: 'pending', errorCode: 'CREDENTIAL_MATERIAL_EXPIRED', executionToken: null, leaseExpiresAt: null } });
        return null;
      }
      return tx.identityAccountOperation.update({ where: { id }, data: { state: 'running', executionToken: randomUUID(), leaseExpiresAt: new Date(Date.now() + 60000), errorCode: null } });
    }).catch(async error => {
      if (error instanceof ConflictException) await this.prisma.identityAccountOperation.updateMany({ where: { id, state: { notIn: terminal } }, data: { errorCode: 'authorization_or_class_changed' } });
      throw error;
    });
    if (!op) return;
    const data = op.requestData as unknown as Data;
    try {
      // A committed checkpoint survives an unknown network outcome or process restart.
      if (op.stage === 'intent' || data.action === 'reset_password' && op.stage === 'password_reapply_confirmed') await this.checkpoint(op, { stage: `${data.action}_requested` });
      if (data.action === 'reset_password') { await this.executePassword(request, op, workspaceId); return; }
      await this.transaction(async tx => {
        const user = await this.assertCurrent(tx, request, op, workspaceId);
        const running = await tx.identityAccountOperation.findUniqueOrThrow({ where: { id } });
        if (running.executionToken !== op.executionToken || running.state !== 'running') throw new ConflictException('操作执行权已变化。');
        const subject = op.externalSubject!;
        let external: Awaited<ReturnType<KeycloakAccountProvisioner['learnerIdentity']>> | null;
        try { external = await this.directory.learnerIdentity(subject); }
        catch (error) { if (error instanceof NotFoundException && data.action === 'delete') external = null; else throw error; }
        if (external && (external.id !== subject || external.username !== user.loginUsername || external.protectedIdentity)) throw new ConflictException('外部身份受保护或关联不一致，请交管理员核验。');
        if (data.action === 'delete') {
          if (external) await this.directory.deleteUser(subject);
          try { await this.directory.getUser(subject); throw new ConflictException('身份服务尚未确认删除，请核验原操作。'); }
          catch (error) { if (!(error instanceof NotFoundException)) throw error; }
          const deletedAt = new Date();
          const activeEnrollments = await tx.classEnrollment.findMany({
            where: { userId: user.id, removedAt: null },
            select: { classId: true },
          });
          const affectedClassIds = [...new Set([data.classId, ...activeEnrollments.map(row => row.classId)])];
          // Close the operation before changing the fenced enrollment, within this same transaction.
          await tx.identityAccountOperation.update({ where: { id }, data: { state: 'completed' } });
          await tx.platformUser.update({ where: { id: user.id }, data: { accountDeletedAt: deletedAt, status: 'disabled',
            accessBlockReasons: [...new Set([...user.accessBlockReasons.filter(reason => reason !== 'account_delete_pending'), 'account_deleted'])],
            identityActiveOperationId: null, lifecycleVersion: { increment: 1 } } });
          await tx.classEnrollment.updateMany({ where: { userId: user.id, removedAt: null }, data: { removedAt: deletedAt, aliasVersion: { increment: 1 } } });
          await tx.teachingClass.updateMany({ where: { id: { in: affectedClassIds } }, data: { lifecycleVersion: { increment: 1 } } });
          await tx.learnerLoginContext.deleteMany({ where: { userId: user.id } });
        } else if (data.action === 'disable') {
          const reasons = user.accessBlockReasons.filter(reason => reason !== 'identity_sync_pending');
          if (!external!.enabled && !data.disableOwned && !user.identityDisabledByOperationId && !user.classDisabledByOperationId) reasons.push('external_disabled');
          if (external!.enabled) await this.directory.setEnabled(subject, false);
          await this.directory.logout(subject);
          await tx.platformUser.update({ where: { id: user.id }, data: { status: 'disabled', identityActiveOperationId: null,
            identityDisabledByOperationId: op.id, accessBlockReasons: [...new Set(reasons)] } });
        } else {
          this.enableable(user, data.classId, true);
          const owner = user.identityDisabledByOperationId ? await tx.identityAccountOperation.findUnique({ where: { id: user.identityDisabledByOperationId } }) : null;
          const ownerData = owner?.requestData as unknown as Data | undefined;
          if (!owner || owner.type !== 'learner_status' || ownerData?.action !== 'disable' || ownerData.classId !== data.classId
            || owner.issuer !== op.issuer || owner.externalSubject !== subject || owner.state !== 'completed') throw new ConflictException('本班教师停用来源未确认，不能恢复账号。');
          if (!external!.enabled) await this.directory.setEnabled(subject, true);
          const confirmed = await this.directory.getUser(subject);
          if (!confirmed.enabled) throw new ConflictException('身份服务尚未确认启用。');
          this.enableable(user, data.classId, true);
          await tx.platformUser.update({ where: { id: user.id }, data: { status: 'active', identityActiveOperationId: null,
            identityDisabledByOperationId: null, accessBlockReasons: [] } });
        }
        await tx.identityAccountOperation.update({ where: { id }, data: { state: 'completed', stage: 'completed', errorCode: null, executionToken: null, leaseExpiresAt: null } });
        await recordPlatformAudit(tx, request, `teaching_learner_${data.action}`, user.id,
          { operationId: id, classId: data.classId, result: 'completed', history: 'retained', resourceRecovery: 'not_integrated' }, 'teaching_learner');
      });
    } catch (error) {
      if (data.action === 'reset_password' && error instanceof IdentityDirectoryValidation && await this.rejectPasswordPolicy(request, op)) return;
      await this.prisma.identityAccountOperation.updateMany({ where: { id, executionToken: op.executionToken }, data: {
        state: error instanceof IdentityDirectoryTimeout ? 'identity_unconfirmed' : 'pending',
        errorCode: error instanceof ConflictException || error instanceof ForbiddenException || error instanceof NotFoundException ? 'authorization_or_class_changed'
          : error instanceof BadRequestException ? 'identity_validation' : 'directory_outcome_unknown', executionToken: null, leaseExpiresAt: null } });
      if (data.action === 'enable') {
        const closing = await this.finishUnavailableEnable(request, id, workspaceId).catch(() => false);
        if (!closing) await this.safetyDisable(op).catch(() => undefined);
      }
    }
  }
  private async finishUnavailableEnable(request: AuthenticatedPlatformRequest, id: string, workspaceId?: string, expectedUpdatedAt?: string) {
    let closing = false;
    try {
      return await this.transaction(async tx => {
        const op = await this.load(request, id, workspaceId, tx);
        const data = op.requestData as unknown as Data;
        if (data.action !== 'enable' || terminal.includes(op.state) || op.leaseExpiresAt && op.leaseExpiresAt > new Date()) return false;
        if (expectedUpdatedAt !== undefined && op.updatedAt.toISOString() !== expectedUpdatedAt) throw new ConflictException('操作版本已变化，请刷新后核验。');
        const user = await this.assertCurrent(tx, request, op, workspaceId, false);
        if (this.enablePermitted(user, data.classId, true)) return false;
        closing = true;
        let missing = false;
        let external: Awaited<ReturnType<KeycloakAccountProvisioner['learnerIdentity']>> | null;
        try { external = await this.directory.learnerIdentity(op.externalSubject!); }
        catch (error) { if (error instanceof NotFoundException) { external = null; missing = true; } else throw error; }
        if (external) {
          if (external.id !== op.externalSubject || external.username !== user.loginUsername || external.protectedIdentity) throw new ConflictException('外部身份受保护或关联变化，请交管理员核验。');
          if (external.enabled) await this.directory.setEnabled(op.externalSubject!, false);
          try {
            const confirmed = await this.directory.getUser(op.externalSubject!);
            if (confirmed.enabled) throw new ConflictException('身份服务尚未确认保持禁用。');
          } catch (error) { if (error instanceof NotFoundException) missing = true; else throw error; }
          if (!missing) await this.directory.logout(op.externalSubject!);
        }
        if (expectedUpdatedAt !== undefined) data.recoveryActorUserId = request.adminUser.id;
        await tx.identityAccountOperation.update({ where: { id }, data: { state: 'failed', stage: 'enable_ended_disabled', requestData: data,
          errorCode: missing ? 'external_identity_missing' : 'enable_no_longer_allowed', encryptedCredential: null, executionToken: null, leaseExpiresAt: null } });
        await tx.platformUser.update({ where: { id: user.id }, data: { status: 'disabled', identityActiveOperationId: null,
          accessBlockReasons: [...new Set([...user.accessBlockReasons.filter(reason => reason !== 'identity_sync_pending'), ...(missing ? ['external_identity_missing'] : [])])] } });
        await recordPlatformAudit(tx, request, 'teaching_learner_enable_ended_disabled', user.id,
          { operationId: id, classId: data.classId, result: 'kept_disabled', identityMissing: missing }, 'teaching_learner');
        return true;
      });
    } catch (error) {
      if (!closing) throw error;
      await this.prisma.identityAccountOperation.updateMany({ where: { id, state: { notIn: terminal } }, data: { state: 'pending',
        errorCode: error instanceof ConflictException ? 'authorization_or_class_changed' : 'directory_outcome_unknown', executionToken: null, leaseExpiresAt: null } });
      return true;
    }
  }
  private async rejectPasswordPolicy(request: AuthenticatedPlatformRequest, op: IdentityAccountOperation) {
    return this.transaction(async tx => {
      const row = await tx.identityAccountOperation.findUniqueOrThrow({ where: { id: op.id } });
      const user = await this.target(tx, op.targetUserId);
      if (row.executionToken !== op.executionToken || row.stage !== 'reset_password_requested'
        || user.identityActiveOperationId !== op.id || user.identitySyncVersion !== op.accountVersion) return false;
      await tx.identityAccountOperation.update({ where: { id: op.id }, data: { state: 'failed', stage: 'password_policy_rejected',
        encryptedCredential: null, errorCode: 'identity_validation', executionToken: null, leaseExpiresAt: null } });
      await tx.platformUser.update({ where: { id: user.id }, data: { identityActiveOperationId: null,
        accessBlockReasons: user.accessBlockReasons.filter(reason => reason !== 'password_reset_pending') } });
      await recordPlatformAudit(tx, request, 'teaching_learner_reset_password_rejected', user.id,
        { operationId: op.id, classId: (op.requestData as unknown as Data).classId, result: 'password_policy_rejected' }, 'teaching_learner');
      return true;
    });
  }
  private async safetyDisable(op: IdentityAccountOperation) {
    await this.transaction(async tx => {
      const row = await tx.identityAccountOperation.findUniqueOrThrow({ where: { id: op.id } });
      const user = await this.target(tx, op.targetUserId);
      if (terminal.includes(row.state) || user.accountDeletedAt || user.identityActiveOperationId !== op.id
        || user.identitySyncVersion !== op.accountVersion || user.oidcIssuer !== op.issuer || user.oidcSubject !== op.externalSubject || user.status !== 'disabled') return;
      const external = await this.directory.learnerIdentity(op.externalSubject!);
      if (external.protectedIdentity || external.username !== user.loginUsername) return;
      if (external.enabled) await this.directory.setEnabled(op.externalSubject!, false);
      await this.directory.logout(op.externalSubject!);
      await tx.identityAccountOperation.update({ where: { id: op.id }, data: { stage: 'enable_safety_disabled' } });
    });
  }
  private async executePassword(request: AuthenticatedPlatformRequest, op: IdentityAccountOperation, workspaceId?: string) {
    const passwordConfirmed = await this.transaction(async tx => {
      const user = await this.assertCurrent(tx, request, op, workspaceId);
      const row = await tx.identityAccountOperation.findUniqueOrThrow({ where: { id: op.id } });
      if (row.executionToken !== op.executionToken) throw new ConflictException('操作执行权已变化。');
      if (op.passwordResetBatchId || (op.requestData as unknown as Data).importCredentialRecoveryId) await this.assertDirectoryActor(request, tx);
      if (row.stage === 'password_updated' || row.stage === 'sessions_revoked') return true;
      if (!op.credentialExpiresAt || (op.credentialMaterialExpiresAt ?? op.credentialExpiresAt) <= new Date() || op.credentialExpiresAt <= new Date() || !op.encryptedCredential) {
        await tx.identityAccountOperation.update({ where: { id: op.id }, data: { state: 'pending', stage: 'intent', errorCode: 'CREDENTIAL_MATERIAL_EXPIRED', executionToken: null, leaseExpiresAt: null } });
        return false;
      }
      const external = await this.directory.learnerIdentity(op.externalSubject!);
      if (external.protectedIdentity || (op.requestData as unknown as Data).importCredentialRecoveryId && !external.enabled || external.username !== user.loginUsername) throw new ConflictException('外部身份受保护、停用或关联变化。');
      const material = await tx.identityAccountOperation.findUniqueOrThrow({ where: { id: op.id } });
      if (material.executionToken !== op.executionToken) throw new ConflictException('操作执行权已变化。');
      if (!material.encryptedCredential || !material.credentialExpiresAt || (material.credentialMaterialExpiresAt ?? material.credentialExpiresAt) <= new Date()) {
        await tx.identityAccountOperation.update({ where: { id: op.id }, data: { state: 'pending', stage: 'intent', errorCode: 'CREDENTIAL_MATERIAL_EXPIRED', executionToken: null, leaseExpiresAt: null } });
        return false;
      }
      this.assertRecoveryAccountActive(op, user);
      const password = decryptIdentityCredential(learnerPasswordCredentialContext(op.id, user.id, material.credentialVersion!, material.credentialExpiresAt), material.encryptedCredential);
      await this.directory.resetPassword(op.externalSubject!, password);
      await tx.identityAccountOperation.update({ where: { id: op.id }, data: { stage: 'password_updated', ...savedPasswordData(material, password) } });
      return true;
    });
    if (!passwordConfirmed) return;
    await this.transaction(async tx => {
      const user = await this.assertCurrent(tx, request, op, workspaceId);
      const row = await tx.identityAccountOperation.findUniqueOrThrow({ where: { id: op.id } });
      if (row.executionToken !== op.executionToken) throw new ConflictException('操作执行权已变化。');
      const recovery = Boolean((op.requestData as unknown as Data).importCredentialRecoveryId);
      if (recovery || op.passwordResetBatchId) await this.assertDirectoryActor(request, tx);
      const external = await this.directory.learnerIdentity(op.externalSubject!);
      if (external.protectedIdentity || recovery && !external.enabled || external.username !== user.loginUsername) throw new ConflictException('当前目录身份状态变化，请核验原操作。');
      this.assertRecoveryAccountActive(op, user);
      await this.directory.logout(op.externalSubject!);
      this.assertRecoveryAccountActive(op, user);
      await tx.platformUser.update({ where: { id: user.id }, data: { identityActiveOperationId: null, accessBlockReasons: user.accessBlockReasons.filter(reason => reason !== 'password_reset_pending') } });
      await tx.identityAccountOperation.update({ where: { id: op.id }, data: { state: 'completed', stage: 'completed', errorCode: null, executionToken: null, leaseExpiresAt: null,
        encryptedCredential: null } });
      await clearOlderSavedPasswords(tx, row);
      const data = op.requestData as unknown as Data;
      await recordPlatformAudit(tx, request, 'teaching_learner_reset_password', user.id, { operationId: op.id, classId: data.classId, result: 'completed', ...(data.importCredentialRecoveryId ? { recoveryId: data.importCredentialRecoveryId, originalActorUserId: op.actorUserId, recoveryActorUserId: data.recoveryActorUserId ?? null, credentialRecipientUserId: data.credentialActorUserId ?? op.actorUserId } : {}) }, 'teaching_learner');
    });
  }
  private async target(tx: Prisma.TransactionClient, id: string) {
    const user = await tx.platformUser.findUnique({ where: { id }, include });
    if (!user) throw new NotFoundException('学员账号不存在。');
    return user;
  }
  private async load(request: AuthenticatedPlatformRequest, id: string, workspaceId: string | undefined, tx: Prisma.TransactionClient, passwordRead = false) {
    const op = await tx.identityAccountOperation.findUnique({ where: { id } });
    if (!op || !this.owns(op)) throw new NotFoundException('学员账号操作不存在。');
    const data = op.requestData as unknown as Data;
    if (passwordRead && op.type === 'learner_password') {
      const user = await this.target(tx, op.targetUserId);
      const read = await this.access.teaching(request.adminUser, 'teaching.learner.password.read', user.cloudWorkspaceId!, data.classId, tx);
      const reset = await this.access.teaching(request.adminUser, 'teaching.learner.reset_password', user.cloudWorkspaceId!, data.classId, tx);
      await this.classes.manageable(request.adminUser, data.classId, workspaceId, read.ok ? 'teaching.learner.password.read' : reset.ok ? 'teaching.learner.reset_password' : 'teaching.class.read', tx);
    } else {
      await this.classes.manageable(request.adminUser, data.classId, workspaceId, learnerActionPermissions[data.action], tx);
      if (data.importCredentialRecoveryId) await this.classes.manageable(request.adminUser, data.classId, workspaceId, 'teaching.class.manage', tx);
    }
    if (op.issuer !== resolveOidcIssuer()) throw new ConflictException('身份发行方已变化，请交管理员核验原操作。');
    const user = await this.target(tx, op.targetUserId);
    if (user.oidcIssuer !== op.issuer || user.oidcSubject !== op.externalSubject) throw new ConflictException('原身份关联已变化，请交管理员核验。');
    if (!user.accountDeletedAt) {
      const current = user.classEnrollments.find(e => e.classId === data.classId && e.id === data.enrollmentId);
      if (!current) throw new NotFoundException('学员已离开原班级，原教师不能继续操作。');
    }
    return op;
  }
  private async resolveTargetEnrollment(
    tx: Prisma.TransactionClient,
    request: AuthenticatedPlatformRequest,
    user: Awaited<ReturnType<TeachingLearnerLifecycleService['target']>>,
    permission: Parameters<TeachingClassService['manageable']>[3],
    workspaceId: string | undefined,
    write: boolean,
    options?: { classId?: string; enrollmentId?: string; preferEnableReason?: boolean },
  ) {
    const active = user.classEnrollments.filter(e => !e.removedAt && !e.legacyReviewRequired && !e.class.deletedAt);
    if (!active.length) throw new NotFoundException('学员不在当前可管理班级。');
    if (options?.classId || options?.enrollmentId) {
      const matched = active.find(e =>
        (!options.classId || e.classId === options.classId)
        && (!options.enrollmentId || e.id === options.enrollmentId),
      );
      if (!matched) throw new NotFoundException('学员不在当前可管理班级。');
      await this.classes.manageable(request.adminUser, matched.classId, workspaceId, permission, tx, write);
      return matched;
    }
    const now = new Date();
    const ordered = [...active].sort((a, b) => {
      if (options?.preferEnableReason) {
        const aDisabled = user.accessBlockReasons.includes(teacherDisableReason(a.classId)) ? 0 : 1;
        const bDisabled = user.accessBlockReasons.includes(teacherDisableReason(b.classId)) ? 0 : 1;
        if (aDisabled !== bDisabled) return aDisabled - bDisabled;
      }
      const aUnexpired = a.class.expiresAt && a.class.expiresAt > now ? 0 : 1;
      const bUnexpired = b.class.expiresAt && b.class.expiresAt > now ? 0 : 1;
      return aUnexpired - bUnexpired;
    });
    let firstError: unknown;
    let forbiddenError: unknown;
    for (const candidate of ordered) {
      try {
        await this.classes.manageable(request.adminUser, candidate.classId, workspaceId, permission, tx, write);
        return candidate;
      } catch (error) {
        if (!(error instanceof HttpException) || error.getStatus() >= 500) throw error;
        if (firstError === undefined) firstError = error;
        if (error instanceof ForbiddenException && forbiddenError === undefined) forbiddenError = error;
      }
    }
    throw forbiddenError ?? firstError ?? new NotFoundException('学员不在当前可管理班级。');
  }
  private async assertCanDeleteAllActiveClasses(
    tx: Prisma.TransactionClient,
    request: AuthenticatedPlatformRequest,
    user: Awaited<ReturnType<TeachingLearnerLifecycleService['target']>>,
    workspaceId: string | undefined,
  ) {
    const active = user.classEnrollments.filter(e => !e.removedAt && !e.legacyReviewRequired && !e.class.deletedAt);
    if (!active.length) throw new NotFoundException('学员不在当前可管理班级。');
    for (const enrollment of active) {
      try {
        await this.classes.manageable(request.adminUser, enrollment.classId, workspaceId, 'teaching.learner.delete', tx, true);
      } catch (error) {
        if ((error instanceof ForbiddenException || error instanceof NotFoundException) && active.length > 1) {
          throw new ForbiddenException('学员仍在其它非当前管辖班级中，请先将其移出本班或联系管理员删除账号。');
        }
        throw error;
      }
    }
  }
  private async assertCurrent(tx: Prisma.TransactionClient, request: AuthenticatedPlatformRequest, op: IdentityAccountOperation, workspaceId?: string, checkEnableState = true) {
    await this.load(request, op.id, workspaceId, tx);
    const data = op.requestData as unknown as Data, user = await this.target(tx, op.targetUserId);
    const issue = ordinaryLearnerIssue(user);
    if (issue) throw new ConflictException(issue);
    this.assertRecoveryAccountActive(op, user);
    const current = user.classEnrollments.find(e => e.classId === data.classId && e.id === data.enrollmentId);
    if (!current) throw new NotFoundException('学员已离开原班级，原教师不能继续操作。');
    await this.classes.manageable(request.adminUser, data.classId, workspaceId, learnerActionPermissions[data.action], tx, true);
    if (data.action === 'delete') await this.assertCanDeleteAllActiveClasses(tx, request, user, workspaceId);
    if (user.identitySyncVersion !== op.accountVersion || user.identityActiveOperationId !== op.id || current.aliasVersion !== data.aliasVersion) throw new ConflictException('账号、班级或身份版本已变化，请核验原操作。');
    if (data.action === 'enable' && checkEnableState) this.enableable(user, data.classId, true);
    return user;
  }
  private assertRecoveryAccountActive(op: IdentityAccountOperation, user: Awaited<ReturnType<TeachingLearnerLifecycleService['target']>>) {
    if (op.type !== 'learner_password' || !(op.requestData as unknown as Data).importCredentialRecoveryId) return;
    const issue = accountAccessIssue({ ...user, accessBlockReasons: user.accessBlockReasons.filter(reason => reason !== 'password_reset_pending') });
    if (issue) throw new ConflictException('账号、班级有效期或业务空间已变化，请核验原操作。');
  }
  private enablePermitted(user: Awaited<ReturnType<TeachingLearnerLifecycleService['target']>>, classId: string, pending = false) {
    const reason = teacherDisableReason(classId);
    const current = user.classEnrollments.find(e => e.classId === classId);
    return Boolean(current?.class.expiresAt && current.class.expiresAt > new Date() && user.identityDisabledByOperationId
      && user.accessBlockReasons.includes(reason) && user.accessBlockReasons.every(item => item === reason || pending && item === 'identity_sync_pending'));
  }
  private enableable(user: Awaited<ReturnType<TeachingLearnerLifecycleService['target']>>, classId: string, pending = false) {
    if (!this.enablePermitted(user, classId, pending)) throw new ConflictException('账号仍有班级、人工或外部禁用原因，不能从本班恢复。');
  }
  private credentialAvailable(op: IdentityAccountOperation, user: Awaited<ReturnType<TeachingLearnerLifecycleService['target']>>) {
    const data = op.requestData as unknown as Data;
    return op.type === 'learner_password' && hasReadablePassword(op, user)
      && !accountAccessIssue(user) && !ordinaryLearnerIssue(user)
      && user.classEnrollments.some(e => e.classId === data.classId && e.id === data.enrollmentId);
  }
  private async noPending(tx: Prisma.TransactionClient, userId: string, excludeOperationId?: string) {
    if (await tx.identityAccountOperation.count({ where: { targetUserId: userId, ...(excludeOperationId ? { id: { not: excludeOperationId } } : {}), state: { notIn: terminal } } })
      || await tx.classIdentityOperation.count({ where: { userId, state: { notIn: ['completed', 'superseded', 'blocked'] } } })
      || await tx.identityProvisioning.count({ where: { platformUserId: userId, NOT: { phase: 'completed' } } })) throw new ConflictException('账号已有未完成的身份操作，请先处理原操作。');
  }
  private async checkpoint(op: IdentityAccountOperation, data: Prisma.IdentityAccountOperationUpdateManyMutationInput) {
    const changed = await this.prisma.identityAccountOperation.updateMany({ where: { id: op.id, executionToken: op.executionToken, state: 'running' }, data });
    if (changed.count !== 1) throw new ConflictException('操作执行权已变化。');
  }
  private owns(op: IdentityAccountOperation) { return ['learner_status', 'learner_password', 'learner_delete'].includes(op.type); }
  private async acceptIntent<T>(operationId: string, work: (tx: Prisma.TransactionClient) => Promise<T>) {
    let callbackRejected = false;
    try {
      return await this.transaction(async tx => {
        try { return await work(tx); }
        catch (error) { callbackRejected = true; throw error; }
      });
    } catch (error) {
      // Only a rejected callback followed by a completed rollback and a fresh absent read proves non-acceptance.
      if (!callbackRejected) throw error;
      let existing: { id: string } | null;
      try { existing = await runInSystemCloudWorkspaceScope(() => this.prisma.identityAccountOperation.findUnique({ where: { id: operationId }, select: { id: true } })); }
      catch { throw error; }
      if (existing) throw error;
      const failure = error instanceof HttpException ? error : new ServiceUnavailableException('账号操作尚未受理，请稍后重试。');
      const response = failure.getResponse();
      const details = typeof response === 'string' ? { statusCode: failure.getStatus(), message: response } : response;
      throw new HttpException({ ...details, accepted: false, operationId }, failure.getStatus());
    }
  }
  private transaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>) {
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => { await lockAuthorization(tx); return work(tx); }, { timeout: 45000 }));
  }
}
export function learnerPasswordCredentialContext(operationId: string, userId: string, version: number, expiresAt: Date) {
  return JSON.stringify({ operationId, userId, purpose: 'learner_password', version, expiresAt: expiresAt.toISOString() });
}
const messages: Record<string, string> = {
  CREDENTIAL_MATERIAL_EXPIRED: '排队执行材料已过期，请明确重新生成密码并继续。',
  directory_outcome_unknown: '身份服务结果尚未确认，请从原操作核验或重试。',
  authorization_or_class_changed: '班级、权限或身份状态已变化，请核验原操作。', identity_validation: '密码策略或凭据期限不符合要求，请处理原操作。',
};
