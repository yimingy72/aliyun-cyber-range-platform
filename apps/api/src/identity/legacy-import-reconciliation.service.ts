import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { lockAuthorization } from '../authorization/authorization-invariants';
import { recordPlatformAudit } from '../authorization/platform-audit';
import { PlatformAccessService } from '../authorization/platform-access.service';
import { PrismaService } from '../database/prisma.service';
import { resolveOidcIssuer } from '../config/platform-public-url';
import { TeachingClassService } from '../teaching/teaching-class.service';
import { TeachingLearnerAccountsService } from '../teaching/teaching-learner-accounts.service';
import { credentialFingerprint } from './identity-credential';
import { KeycloakAccountProvisioner } from './keycloak-account-provisioner';
import { learnerTechnicalUsername, normalizeLearnerUsername } from './learner-identity';

@Injectable()
export class TeachingLegacyImportReconciliationService {
  constructor(private readonly prisma: PrismaService, private readonly access: PlatformAccessService, private readonly classes: TeachingClassService,
    private readonly accounts: TeachingLearnerAccountsService, private readonly directory: KeycloakAccountProvisioner) {}

  async list(request: AuthenticatedPlatformRequest, query: { classId?: string; page?: string; pageSize?: string }, workspaceId?: string) {
    return runInSystemCloudWorkspaceScope(async () => {
      const space = await this.authorize(request, workspaceId, this.prisma);
      const page = Number(query.page ?? 1), pageSize = Number(query.pageSize ?? 25);
      if (!Number.isInteger(page) || page < 1 || page > 10000 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) throw new BadRequestException('分页参数无效。');
      const where: Prisma.ImportRowWhereInput = { batch: { identityVersion: { in: [0, 1] }, cloudWorkspaceId: space }, status: { in: ['pending', 'failed'] }, ...(query.classId ? { classId: query.classId } : {}) };
      const [rows, total] = await Promise.all([this.prisma.importRow.findMany({ where, orderBy: [{ batchId: 'asc' }, { lineNumber: 'asc' }], skip: (page - 1) * pageSize, take: pageSize }), this.prisma.importRow.count({ where })]);
      return { items: await Promise.all(rows.map(row => this.detail(request, row.batchId, row.operationKey, space))), total, page, pageSize };
    });
  }
  async detail(request: AuthenticatedPlatformRequest, batchId: string, operationKey: string, workspaceId?: string) {
    return runInSystemCloudWorkspaceScope(async () => this.present(await this.load(request, batchId, operationKey, workspaceId, this.prisma)));
  }
  async reconcile(request: AuthenticatedPlatformRequest, batchId: string, operationKey: string,
    input: { expectedSnapshot?: string; subject?: string; issuer?: string }, workspaceId?: string) {
    if (!input || typeof input.subject !== 'string' || !input.subject.trim() || input.subject.length > 192 || input.issuer !== resolveOidcIssuer()) throw new BadRequestException('请明确核对原 subject 和当前发行方。');
    const operationId = await runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      await lockAuthorization(tx);
      const loaded = await this.load(request, batchId, operationKey, workspaceId, tx);
      const view = this.present(loaded);
      if (view.expectedSnapshot !== input.expectedSnapshot || !view.allowedActions.reconcile) throw new ConflictException(view.blockedReason ?? '旧行已变化，请刷新后核验。');
      if (view.externalSubject && view.externalSubject !== input.subject) throw new ConflictException('已记录的原 subject 不能更换。');
      const identity = await this.directory.learnerIdentity(input.subject!);
      if (!identity.enabled || identity.protectedIdentity || identity.username !== learnerTechnicalUsername(view.platformUserId!)) throw new ConflictException('subject 与原目标技术账号不一致，或目录身份受保护/已停用。');
      const occupied = await tx.platformUser.findFirst({ where: { id: { not: view.platformUserId! }, OR: [{ oidcIssuer: input.issuer, oidcSubject: input.subject }, { loginUsername: identity.username }] }, select: { id: true } });
      if (occupied) throw new ConflictException('目录身份已属于其它平台账号。');
      const op = await this.accounts.prepareLegacy(request, tx, { rowId: loaded.row.id, batchId, operationKey, targetUserId: view.platformUserId!, classId: loaded.row.classId!,
        username: loaded.row.username, displayName: loaded.row.displayName, subject: input.subject!, originalActorUserId: loaded.batch.actorUserId,
        operationId: loaded.row.identityOperationId ?? randomUUID() }, loaded.batch.cloudWorkspaceId!);
      await tx.importRow.update({ where: { id: loaded.row.id }, data: { identityOperationId: op.id } });
      await recordPlatformAudit(tx, request, 'teaching_legacy_import_reconcile', loaded.row.id,
        { batchId, operationKey, operationId: op.id, originalActorUserId: loaded.batch.actorUserId, targetUserId: view.platformUserId, subject: input.subject!, issuer: input.issuer! }, 'teaching_import');
      return op.id;
    }, { timeout: 120000, maxWait: 30000 }));
    await this.accounts.execute(request, operationId, workspaceId);
    return this.detail(request, batchId, operationKey, workspaceId);
  }
  private async authorize(request: AuthenticatedPlatformRequest, workspaceId: string | undefined, tx: Prisma.TransactionClient) {
    if (!(await this.access.teaching(request.adminUser, 'teaching.class.manage', '', undefined, tx)).platformAdmin) throw new ForbiddenException('旧导入身份核验仅平台管理员可处理。');
    return this.classes.workspaceId(request.adminUser, workspaceId, tx);
  }
  private async load(request: AuthenticatedPlatformRequest, batchId: string, operationKey: string, workspaceId: string | undefined, tx: Prisma.TransactionClient) {
    const space = await this.authorize(request, workspaceId, tx);
    const batch = await tx.importBatch.findUnique({ where: { id: batchId } });
    const row = await tx.importRow.findUnique({ where: { batchId_operationKey: { batchId, operationKey } }, include: { identityOperation: true } });
    if (!batch || ![0, 1].includes(batch.identityVersion) || batch.cloudWorkspaceId !== space || !row) throw new NotFoundException('旧导入行不存在。');
    const provision = await tx.identityProvisioning.findUnique({ where: { operationKey } });
    const target = row.classId ? await tx.teachingClass.findUnique({ where: { id: row.classId } }) : null;
    return { batch, row, provision, target };
  }
  private present(loaded: Awaited<ReturnType<TeachingLegacyImportReconciliationService['load']>>) {
    const { row, batch, provision, target } = loaded;
    const platformUserId = row.platformUserId ?? provision?.platformUserId ?? null;
    const externalSubject = row.externalSubject ?? provision?.externalSubject ?? row.identityOperation?.externalSubject ?? null;
    let blockedReason: string | null = !platformUserId ? '历史记录缺少可证明的稳定学员 ID，须专项迁移核验，不能按同名认领。'
      : row.platformUserId && provision?.platformUserId && row.platformUserId !== provision.platformUserId ? '原行与目录记录的学员 ID 不一致。'
      : row.externalSubject && provision?.externalSubject && row.externalSubject !== provision.externalSubject ? '原行与目录记录的 subject 不一致。'
      : !target || target.cloudWorkspaceId !== batch.cloudWorkspaceId || target.deletedAt || !target.expiresAt || target.expiresAt <= new Date() ? '原班级、空间或有效期不可用。'
      : row.status === 'completed' ? '本行已完成。' : row.action !== 'create' && row.action !== 'reuse' ? '原行未确认为创建或既有账号，请专项核验。' : null;
    if (new Set([row.externalSubject, provision?.externalSubject, row.identityOperation?.externalSubject].filter(Boolean)).size > 1) blockedReason = '已保存的原subject不一致，请专项核验。';
    if (row.identityOperation && row.identityOperation.issuer !== resolveOidcIssuer()) blockedReason = '原发行方已变化，不能切换目录恢复旧身份。';
    try { normalizeLearnerUsername(row.username); } catch { blockedReason = '原用户名不满足当前别名规则，须专项迁移核验。'; }
    const expectedSnapshot = credentialFingerprint(batch.id, JSON.stringify({ rowId: row.id, action: row.action, status: row.status, classId: row.classId,
      platformUserId, subjects: [row.externalSubject, provision?.externalSubject, row.identityOperation?.externalSubject], operationId: row.identityOperationId,
      operationUpdatedAt: row.identityOperation?.updatedAt, provisioningId: provision?.id, provisioningUpdatedAt: provision?.updatedAt, phase: provision?.phase, classVersion: target?.lifecycleVersion }));
    return { batchId: batch.id, operationKey: row.operationKey, lineNumber: row.lineNumber, username: row.username,
      class: target ? { id: target.id, name: target.name, code: target.code } : null, status: row.identityOperation?.state ?? row.status, errorCode: row.identityOperation?.errorCode ?? row.errorCode,
      platformUserId, externalSubject, phase: provision?.phase ?? null, issuer: row.identityOperation?.issuer ?? resolveOidcIssuer() ?? null,
      expectedSnapshot, blockedReason, operationId: row.identityOperationId, allowedActions: { reconcile: !blockedReason && !(row.identityOperation?.leaseExpiresAt && row.identityOperation.leaseExpiresAt > new Date()) } };
  }
}
