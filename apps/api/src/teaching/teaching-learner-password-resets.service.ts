import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { lockAuthorization } from '../authorization/authorization-invariants';
import { recordPlatformAudit } from '../authorization/platform-audit';
import { PlatformAccessService } from '../authorization/platform-access.service';
import { PrismaService } from '../database/prisma.service';
import { credentialFingerprint } from '../identity/identity-credential';
import { KeycloakAccountProvisioner } from '../identity/keycloak-account-provisioner';
import { assertCurrentPasswordOperation } from '../identity/saved-password-record';
import { TeachingClassService } from './teaching-class.service';
import { TeachingLearnerLifecycleService } from './teaching-learner-lifecycle.service';
import { generateImportPassword, readImportPasswordPolicy } from './learner-import-password-policy';
import { learnerPasswordInclude, learnerPasswordReadScope } from './learner-password-read';
import { ordinaryLearnerIssue } from './learner-account-policy';
import { textWorkbook } from './text-workbook';

type Selection = { userId: string; expectedIdentityVersion: number; expectedCredentialVersion: number };
type Input = { operationId: string; confirmPasswordReplacement: boolean; items: Selection[] };
type Page = { page?: string; pageSize?: string };

@Injectable()
export class TeachingLearnerPasswordResetsService {
  constructor(private readonly prisma: PrismaService, private readonly access: PlatformAccessService, private readonly classes: TeachingClassService,
    private readonly lifecycle: TeachingLearnerLifecycleService, private readonly directory: KeycloakAccountProvisioner) {}

  async create(request: AuthenticatedPlatformRequest, input: Input, workspaceId?: string) {
    if (!input || typeof input.operationId !== 'string' || !/^[^\s]{8,192}$/.test(input.operationId) || input.confirmPasswordReplacement !== true
      || !Array.isArray(input.items) || !input.items.length || input.items.length > 500
      || input.items.some(item => !item || typeof item.userId !== 'string' || !item.userId.trim() || item.userId.length > 192
        || !Number.isInteger(item.expectedIdentityVersion) || item.expectedIdentityVersion < 0
        || !Number.isInteger(item.expectedCredentialVersion) || item.expectedCredentialVersion < 0)) throw new BadRequestException('请确认替换密码并选择 1 至 500 个有效账号及版本。');
    const byUser = new Map<string, Selection>();
    for (const item of input.items) {
      const previous = byUser.get(item.userId);
      if (previous && (previous.expectedIdentityVersion !== item.expectedIdentityVersion || previous.expectedCredentialVersion !== item.expectedCredentialVersion)) throw new BadRequestException('同一学员的选择版本不一致。');
      byUser.set(item.userId, { userId: item.userId, expectedIdentityVersion: item.expectedIdentityVersion, expectedCredentialVersion: item.expectedCredentialVersion });
    }
    const items = [...byUser.values()].sort((a, b) => a.userId.localeCompare(b.userId));
    const requestHash = credentialFingerprint(input.operationId, JSON.stringify(items));
    let rejected = false;
    try {
      await this.transaction(async tx => {
        try {
          const previous = await tx.learnerPasswordResetBatch.findUnique({ where: { id: input.operationId } });
          if (previous) {
            if (previous.actorUserId !== request.adminUser.id || previous.requestHash !== requestHash) throw new ConflictException('操作 ID 已用于其它请求。');
            if (!(await this.visible(request, input.operationId, workspaceId, tx)).operations.length) throw new ForbiddenException('当前无权查看该批次。');
            return;
          }
          await this.lifecycle.assertDirectoryActor(request, tx);
          const rules = readImportPasswordPolicy(await this.directory.passwordPolicy());
          await tx.learnerPasswordResetBatch.create({ data: { id: input.operationId, actorUserId: request.adminUser.id, requestHash } });
          const failures: { userId: string; code: string; message: string }[] = [];
          for (const item of items) {
            try { await this.lifecycle.reservePasswordReset(request, tx, input.operationId, item, generateImportPassword(rules), workspaceId); }
            catch (error) {
              if (!(error instanceof HttpException) || error.getStatus() >= 500) throw error;
              const response = error.getResponse();
              failures.push({ userId: item.userId, code: typeof response === 'object' && 'code' in response ? String(response.code) : 'TARGET_CHANGED_OR_FORBIDDEN', message: typeof response === 'string' ? response : String((response as { message?: string }).message ?? '账号已变化或不在管理范围。') });
            }
          }
          if (failures.length) throw new ConflictException({ message: '部分账号已变化或不可操作，请刷新名单后重新确认。', items: failures });
          await recordPlatformAudit(tx, request, 'teaching_learner_password_reset_batch_intent', input.operationId, { count: items.length }, 'teaching_learner_password_reset_batch');
        } catch (error) { rejected = true; throw error; }
      });
    } catch (error) {
      const existing = await runInSystemCloudWorkspaceScope(() => this.prisma.learnerPasswordResetBatch.findUnique({ where: { id: input.operationId }, select: { id: true } })).catch(() => undefined);
      if (rejected && existing === null) {
        const failure = error instanceof HttpException ? error : new ServiceUnavailableException('批量重置尚未受理，请稍后重试。');
        const response = failure.getResponse();
        throw new HttpException({ ...(typeof response === 'string' ? { message: response } : response), accepted: false, operationId: input.operationId }, failure.getStatus());
      }
      throw error;
    }
    return this.get(request, input.operationId, {}, workspaceId);
  }

  async get(request: AuthenticatedPlatformRequest, id: string, query: Page = {}, workspaceId?: string) {
    const page = Number(query.page ?? 1), pageSize = Number(query.pageSize ?? 25);
    if (!Number.isInteger(page) || page < 1 || page > 10000 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) throw new BadRequestException('分页参数无效。');
    return this.transaction(async tx => {
      const { batch, operations, hasUnavailableItems } = await this.visible(request, id, workspaceId, tx);
      if (!operations.length) throw new ForbiddenException('当前无权查看该批次。');
      const summary = { queued: 0, running: 0, completed: 0, failed: 0, pending: 0, identityUnconfirmed: 0 };
      for (const op of operations) {
        if (op.stage === 'reset_password_requested' || op.state === 'identity_unconfirmed') summary.identityUnconfirmed++;
        else if (op.state === 'completed') summary.completed++;
        else if (op.state === 'failed' || op.state === 'superseded') summary.failed++;
        else if (op.state === 'running') summary.running++;
        else if (op.state === 'preparing' || op.state === 'queued') summary.queued++;
        else summary.pending++;
      }
      const selected = operations.slice((page - 1) * pageSize, page * pageSize);
      const items = [];
      for (const op of selected) items.push(await this.lifecycle.operationInTransaction(request, op.id, workspaceId, tx));
      const status = hasUnavailableItems || summary.failed || summary.pending || summary.identityUnconfirmed ? 'attention' : summary.queued || summary.running ? 'processing' : 'completed';
      return { id: batch.id, operationId: batch.id, createdAt: batch.createdAt, status, summary, hasUnavailableItems, items, total: operations.length, page, pageSize };
    });
  }

  passwordRecords(request: AuthenticatedPlatformRequest, id: string, input: { operationIds?: string[] }, workspaceId?: string) {
    return this.withPasswordRecords(request, id, input, workspaceId, false);
  }

  async passwordWorkbook(request: AuthenticatedPlatformRequest, id: string, input: { operationIds?: string[] }, workspaceId?: string) {
    const result = await this.withPasswordRecords(request, id, input, workspaceId, true);
    return textWorkbook([['班级', '班级代码', '用户名', '平台最近设置的密码'], ...result.items.map(item => [item.className, item.classCode, item.username, item.password])]);
  }

  private async withPasswordRecords(request: AuthenticatedPlatformRequest, id: string, input: { operationIds?: string[] }, workspaceId: string | undefined, download: boolean) {
    const ids = input?.operationIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 500 || ids.some(value => typeof value !== 'string' || !value) || new Set(ids).size !== ids.length) throw new BadRequestException('请选择要查看的账号密码。');
    return this.transaction(async tx => {
      const batch = await tx.learnerPasswordResetBatch.findUnique({ where: { id } });
      if (!batch) throw new NotFoundException('批量重置记录不存在。');
      const operations = await tx.identityAccountOperation.findMany({ where: { id: { in: ids }, passwordResetBatchId: id } });
      if (operations.length !== ids.length) throw new ConflictException({ code: 'PASSWORD_SELECTION_CHANGED', message: '密码选择已变化，请刷新原批次。' });
      const items = [];
      for (const operationId of ids) items.push(await this.lifecycle.credentialInTransaction(request, operationId, workspaceId, tx));
      await this.lifecycle.assertDirectoryActor(request, tx);
      for (const op of operations) {
        const scope = await learnerPasswordReadScope(tx, this.access, request, op.targetUserId,
          { workspaceId, classId: (op.requestData as { classId: string }).classId, operationId: op.id });
        if (!scope.allowed) throw new ForbiddenException({ code: 'PASSWORD_READ_FORBIDDEN', message: '无权查看所选账号密码。' });
        const current = await tx.identityAccountOperation.findUniqueOrThrow({ where: { id: op.id } });
        await assertCurrentPasswordOperation(tx, current, scope.user);
      }
      await recordPlatformAudit(tx, request, download ? 'teaching_password_reset_batch_download' : 'teaching_password_reset_batch_read', id, { operationIds: ids, count: ids.length }, 'teaching_learner_password_reset_batch');
      return { batchId: id, items };
    });
  }

  private async visible(request: AuthenticatedPlatformRequest, id: string, workspaceId: string | undefined, tx: Prisma.TransactionClient) {
    const batch = await tx.learnerPasswordResetBatch.findUnique({ where: { id } });
    if (!batch) throw new NotFoundException('批量重置记录不存在。');
    const rows = await tx.identityAccountOperation.findMany({ where: { passwordResetBatchId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    const users = await tx.platformUser.findMany({ where: { id: { in: rows.map(op => op.targetUserId) } }, include: learnerPasswordInclude });
    const allowedClasses = new Map<string, boolean>();
    for (const op of rows) {
      const data = op.requestData as { classId: string; cloudWorkspaceId: string };
      if (allowedClasses.has(data.classId)) continue;
      try {
        const reset = await this.access.teaching(request.adminUser, 'teaching.learner.reset_password', data.cloudWorkspaceId, data.classId, tx);
        await this.classes.manageable(request.adminUser, data.classId, workspaceId, reset.ok ? 'teaching.learner.reset_password' : 'teaching.learner.password.read', tx);
        allowedClasses.set(data.classId, true);
      } catch (error) {
        if (!(error instanceof HttpException) || error.getStatus() >= 500) throw error;
        allowedClasses.set(data.classId, false);
      }
    }
    const operations = rows.filter(op => {
      const data = op.requestData as { classId: string; enrollmentId: string };
      const user = users.find(user => user.id === op.targetUserId);
      return allowedClasses.get(data.classId) && user && !ordinaryLearnerIssue(user)
        && user.classEnrollments[0]?.classId === data.classId && user.classEnrollments[0]?.id === data.enrollmentId
        && user.oidcIssuer === op.issuer && user.oidcSubject === op.externalSubject;
    });
    return { batch, operations, hasUnavailableItems: operations.length !== rows.length };
  }

  private transaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>) {
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => { await lockAuthorization(tx); return work(tx); }, { timeout: 45000 }));
  }
}
