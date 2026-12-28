import { BadRequestException, ConflictException, ForbiddenException, GoneException, Injectable, NotFoundException } from '@nestjs/common';
import type { IdentityAccountOperation, Prisma } from '@aliyun-cyber-range/database/generated/client';
import { accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { lockAuthorization } from '../authorization/authorization-invariants';
import { recordPlatformAudit } from '../authorization/platform-audit';
import { PlatformAccessService } from '../authorization/platform-access.service';
import { PrismaService } from '../database/prisma.service';
import { credentialExpiry, encryptIdentityCredential } from '../identity/identity-credential';
import { KeycloakAccountProvisioner } from '../identity/keycloak-account-provisioner';
import { TeachingClassService } from './teaching-class.service';
import { TeachingLearnerAccountsService } from './teaching-learner-accounts.service';
import { learnerPasswordCredentialContext } from './teaching-learner-lifecycle.service';
import { generateImportPassword, readImportPasswordPolicy } from './learner-import-password-policy';
import { ordinaryLearnerIssue } from './learner-account-policy';
import { importCredentialAvailable, importLearnerInclude, type ImportLearner } from './import-credential-policy';

type Mode = 'expired_unclaimed' | 'delivery_lost';
type Selection = { rowId: string; sourceOperationId: string; expectedCredentialVersion: number; expectedIdentityVersion: number };
type Input = { operationId: string; mode: Mode; confirmPasswordReplacement: boolean; items: Selection[] };
type Page = { page?: string; pageSize?: string };
const taskInclude = { rows: { include: { operation: true, row: { select: { id: true, username: true, platformUserId: true } } }, orderBy: { importRowId: 'asc' as const } } } satisfies Prisma.ImportCredentialRecoveryInclude;

@Injectable()
export class TeachingImportCredentialRecoveryService {
  constructor(private readonly prisma: PrismaService, private readonly access: PlatformAccessService, private readonly classes: TeachingClassService,
    private readonly accounts: TeachingLearnerAccountsService, private readonly directory: KeycloakAccountProvisioner) {}

  async candidates(_request: AuthenticatedPlatformRequest, _batchId: string, _query: Page & { mode?: string }, _workspaceId?: string) {
    throw new GoneException({ code: 'CREDENTIAL_RECOVERY_REMOVED', message: '请从学员管理查看已保存密码或明确重置密码。' });
  }

  async create(_request: AuthenticatedPlatformRequest, _batchId: string, _input: Input, _workspaceId?: string) {
    throw new GoneException({ code: 'CREDENTIAL_RECOVERY_REMOVED', message: '请从学员管理明确重置密码。' });
  }

  async list(request: AuthenticatedPlatformRequest, batchId: string, workspaceId?: string) {
    return runInSystemCloudWorkspaceScope(async () => {
      await this.authorize(request, batchId, workspaceId, this.prisma);
      const tasks = await this.prisma.importCredentialRecovery.findMany({ where: { batchId }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: 100, include: taskInclude });
      return { items: await Promise.all(tasks.map(task => this.present(request, task, {}, false))) };
    });
  }
  async detail(request: AuthenticatedPlatformRequest, batchId: string, recoveryId: string, query: Page = {}, workspaceId?: string) {
    return runInSystemCloudWorkspaceScope(async () => {
      await this.authorize(request, batchId, workspaceId, this.prisma);
      const task = await this.prisma.importCredentialRecovery.findUnique({ where: { id: recoveryId }, include: taskInclude });
      if (!task || task.batchId !== batchId) throw new NotFoundException('凭据恢复任务不存在。');
      return this.present(request, task, query, true);
    });
  }
  async retry(request: AuthenticatedPlatformRequest, batchId: string, recoveryId: string, input: { regenerateExpiredMaterial?: boolean } = {}, workspaceId?: string) {
    if (!input || input.regenerateExpiredMaterial !== undefined && typeof input.regenerateExpiredMaterial !== 'boolean') throw new BadRequestException('请明确确认是否重新生成过期执行材料。');
    const rules = input.regenerateExpiredMaterial ? readImportPasswordPolicy(await this.directory.passwordPolicy()) : [];
    await this.transaction(async tx => {
      await this.authorize(request, batchId, workspaceId, tx, true);
      const task = await tx.importCredentialRecovery.findUnique({ where: { id: recoveryId }, include: taskInclude });
      if (!task || task.batchId !== batchId) throw new NotFoundException('凭据恢复任务不存在。');
      const targets = await tx.platformUser.findMany({ where: { id: { in: task.rows.map(row => row.operation.targetUserId) } }, include: importLearnerInclude });
      if (input.regenerateExpiredMaterial) await this.accounts.assertDirectoryActor(request, tx);
      for (const item of task.rows) {
        const op = item.operation;
        if (op.leaseExpiresAt && op.leaseExpiresAt > new Date() || !['pending', 'preparing', 'queued'].includes(op.state)) continue;
        if (op.state === 'queued' && !canRegenerateMaterial(op)) continue;
        const data = op.requestData as Prisma.JsonObject;
        if (op.stage === 'reset_password_requested') continue;
        const target = targets.find(user => user.id === op.targetUserId);
        const targetEnrollment = materialTargetEnrollment(op, target);
        if (!targetEnrollment) {
          await tx.identityAccountOperation.update({ where: { id: op.id }, data: { errorCode: 'authorization_or_class_changed' } });
          continue;
        }
        data.classVersion = targetEnrollment.class.lifecycleVersion;
        let renewal: Prisma.IdentityAccountOperationUpdateInput = {};
        if (canRegenerateMaterial(op)) {
          if (!input.regenerateExpiredMaterial) continue;
          const expiresAt = credentialExpiry();
          renewal = { credentialExpiresAt: expiresAt, credentialMaterialExpiresAt: expiresAt, credentialReadyAt: null, credentialClaimedAt: null,
            encryptedCredential: encryptIdentityCredential(learnerPasswordCredentialContext(op.id, op.targetUserId, op.credentialVersion!, expiresAt), generateImportPassword(rules)) };
          data.credentialActorUserId = request.adminUser.id;
          await recordPlatformAudit(tx, request, 'teaching_import_recovery_material_regenerated', op.targetUserId, { importBatchId: batchId, recoveryId, operationId: op.id, credentialVersion: op.credentialVersion, originalActorUserId: op.actorUserId, credentialRecipientUserId: request.adminUser.id }, 'teaching_learner');
        }
        data.recoveryActorUserId = request.adminUser.id;
        await tx.identityAccountOperation.update({ where: { id: op.id }, data: { ...renewal, state: op.stage === 'awaiting_validation' ? 'preparing' : 'queued', errorCode: null, requestData: data, executionToken: null, leaseExpiresAt: null } });
      }
      await recordPlatformAudit(tx, request, 'teaching_import_credential_recovery_retry', recoveryId, { importBatchId: batchId, regenerateExpiredMaterial: Boolean(input.regenerateExpiredMaterial) }, 'teaching_import');
    });
    return this.detail(request, batchId, recoveryId, {}, workspaceId);
  }

  async stop(request: AuthenticatedPlatformRequest, batchId: string, recoveryId: string, workspaceId?: string) {
    await this.transaction(async tx => {
      await this.authorize(request, batchId, workspaceId, tx);
      const task = await tx.importCredentialRecovery.findUnique({ where: { id: recoveryId }, include: taskInclude });
      if (!task || task.batchId !== batchId) throw new NotFoundException('凭据恢复任务不存在。');
      const stopped = await tx.identityAccountOperation.updateMany({ where: { id: { in: task.rows.map(row => row.operationId) }, stage: 'awaiting_validation', state: { in: ['preparing', 'pending'] } },
        data: { state: 'superseded', stage: 'recovery_stopped', encryptedCredential: null, executionToken: null, leaseExpiresAt: null, errorCode: 'recovery_stopped' } });
      await recordPlatformAudit(tx, request, 'teaching_import_credential_recovery_stop', recoveryId, { importBatchId: batchId, stopped: stopped.count }, 'teaching_import');
    });
    return this.detail(request, batchId, recoveryId, {}, workspaceId);
  }

  private async present(request: AuthenticatedPlatformRequest, task: Prisma.ImportCredentialRecoveryGetPayload<{ include: typeof taskInclude }>, query: Page, withRows: boolean) {
    const { page, pageSize } = pagination(query);
    const ids = [...new Set([task.actorUserId, ...task.rows.map(item => (item.operation.requestData as { credentialActorUserId?: string }).credentialActorUserId ?? item.operation.actorUserId)])];
    const profiles = await this.prisma.platformUser.findMany({ where: { id: { in: ids } }, select: { id: true, displayName: true, loginUsername: true } });
    const profile = (id: string) => { const user = profiles.find(user => user.id === id); return { id, name: user?.displayName || user?.loginUsername || '未知' }; };
    const users = await this.prisma.platformUser.findMany({ where: { id: { in: task.rows.map(item => item.operation.targetUserId) } }, include: importLearnerInclude });
    const batch = await this.prisma.importBatch.findUniqueOrThrow({ where: { id: task.batchId } });
    const readAllowed = Boolean(batch.classId && (await this.access.teaching(request.adminUser, 'teaching.learner.password.read', batch.cloudWorkspaceId!, batch.classId)).ok);
    const summary = { total: task.rows.length, pending: 0, running: 0, completed: 0, failed: 0, unknown: 0, stopped: 0 };
    const items = task.rows.map(item => {
      const op = item.operation, user = users.find(user => user.id === op.targetUserId), data = op.requestData as { credentialActorUserId?: string; classId: string };
      const leased = Boolean(op.leaseExpiresAt && op.leaseExpiresAt > new Date());
      if (op.state === 'completed') summary.completed++; else if (op.state === 'superseded') summary.stopped++; else if (op.state === 'failed') summary.failed++; else if (op.state === 'running' && leased) summary.running++; else if (op.state === 'identity_unconfirmed' || op.stage === 'reset_password_requested') summary.unknown++; else summary.pending++;
      const credentialAvailable = readAllowed && importCredentialAvailable(op, user, request.adminUser.id, data.classId);
      return { rowId: item.importRowId, userId: op.targetUserId, username: item.row.username, operationId: op.id, status: op.state, stage: op.stage, errorCode: op.errorCode,
        updatedAt: op.updatedAt, credentialAvailable, credentialState: !readAllowed ? 'forbidden' : credentialAvailable ? 'available' : op.state === 'completed' ? 'unavailable' : 'pending',
        credentialRecipient: profile(data.credentialActorUserId ?? op.actorUserId), expiresAt: null,
        allowedActions: { reconcile: !leased && materialTargetCurrent(op, user) && (op.stage === 'reset_password_requested' || op.state === 'identity_unconfirmed'), retry: materialTargetCurrent(op, user) && op.state === 'pending' && op.stage !== 'reset_password_requested',
          stop: op.stage === 'awaiting_validation' && ['preparing', 'pending'].includes(op.state),
          regenerateExpiredMaterial: canRegenerateMaterial(op) && materialTargetCurrent(op, user) } };
    });
    const status = summary.unknown || summary.failed || items.some(item => item.status === 'pending') ? 'needs_attention' : summary.pending || summary.running ? 'running' : summary.stopped ? 'stopped' : 'completed';
    const recipients = [...new Set(task.rows.map(item => (item.operation.requestData as { credentialActorUserId?: string }).credentialActorUserId ?? item.operation.actorUserId))];
    return { id: task.id, batchId: task.batchId, actorUserId: task.actorUserId, createdAt: task.createdAt, initiator: profile(task.actorUserId), recipient: recipients.length === 1 ? profile(recipients[0]) : null, status, summary, allowedActions: { retry: items.some(item => item.allowedActions.retry), stop: items.some(item => item.allowedActions.stop), regenerateExpiredMaterial: items.some(item => item.allowedActions.regenerateExpiredMaterial) },
      ...(withRows ? { items: items.slice((page - 1) * pageSize, page * pageSize), total: items.length, page, pageSize } : {}) };
  }
  private async authorize(request: AuthenticatedPlatformRequest, batchId: string, workspaceId: string | undefined, tx: Prisma.TransactionClient, write = false) {
    const batch = await tx.importBatch.findUnique({ where: { id: batchId } });
    if (!batch || batch.identityVersion !== 2 || !batch.classId) throw new NotFoundException('导入批次不存在。');
    const target = await this.classes.manageable(request.adminUser, batch.classId, workspaceId, 'teaching.class.manage', tx, write);
    if (target.cloudWorkspaceId !== batch.cloudWorkspaceId || !(await this.access.teaching(request.adminUser, 'teaching.learner.reset_password', target.cloudWorkspaceId!, target.id, tx)).ok) throw new ForbiddenException('无权恢复本班学员凭据。');
    if (write && (!target.expiresAt || new Date(target.expiresAt) <= new Date())) throw new ConflictException('班级已到期。');
    return batch;
  }
  private transaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>) {
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => { await lockAuthorization(tx); return work(tx); }, { timeout: 120000, maxWait: 30000 }));
  }
}
function pagination(query: Page) {
  const page = Number(query.page ?? 1), pageSize = Number(query.pageSize ?? 500);
  if (!Number.isInteger(page) || page < 1 || page > 10000 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 500) throw new BadRequestException('分页参数无效。');
  return { page, pageSize };
}
function changed(invalidRowIds: string[]) { return new ConflictException({ code: 'CREDENTIAL_RECOVERY_SELECTION_CHANGED', message: '部分账号或密码版本已变化，请刷新候选。', invalidRowIds }); }

function canRegenerateMaterial(op: IdentityAccountOperation) {
  return (!op.leaseExpiresAt || op.leaseExpiresAt <= new Date()) && ['awaiting_validation', 'intent'].includes(op.stage) && ['preparing', 'pending', 'queued'].includes(op.state)
    && (!op.encryptedCredential || !op.credentialExpiresAt || (op.credentialMaterialExpiresAt ?? op.credentialExpiresAt) <= new Date() || op.credentialExpiresAt <= new Date());
}
function materialTargetEnrollment(op: IdentityAccountOperation, user: ImportLearner | undefined) {
  if (!user || ordinaryLearnerIssue(user) || accountAccessIssue({ ...user, accessBlockReasons: user.accessBlockReasons.filter(reason => reason !== 'password_reset_pending') })
    || user.oidcIssuer !== op.issuer || user.oidcSubject !== op.externalSubject) return null;
  const data = op.requestData as { classId: string; enrollmentId: string; aliasVersion: number; expectedIdentityVersion: number; expectedCredentialVersion: number };
  const enrollment = user.classEnrollments.find(e => e.classId === data.classId && e.id === data.enrollmentId);
  if (!enrollment || enrollment.aliasVersion !== data.aliasVersion) return null;
  const versionMatch = op.stage !== 'awaiting_validation' ? user.identityActiveOperationId === op.id && user.identitySyncVersion === op.accountVersion && user.credentialVersion === op.credentialVersion
    : !user.identityActiveOperationId && user.identitySyncVersion === data.expectedIdentityVersion && user.credentialVersion === data.expectedCredentialVersion;
  return versionMatch ? enrollment : null;
}
function materialTargetCurrent(op: IdentityAccountOperation, user: ImportLearner | undefined) {
  return Boolean(materialTargetEnrollment(op, user));
}
