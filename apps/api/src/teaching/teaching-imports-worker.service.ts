import { Injectable, Logger } from '@nestjs/common';
import { accountAccessInclude } from '@aliyun-cyber-range/database/account-lifecycle';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { PrismaService } from '../database/prisma.service';
import { TeachingLearnerLifecycleService } from './teaching-learner-lifecycle.service';
import { TeachingLearnerAccountsService } from './teaching-learner-accounts.service';

@Injectable()
export class TeachingImportsWorkerService {
  private readonly logger = new Logger(TeachingImportsWorkerService.name);
  private stopping = false;
  constructor(private readonly prisma: PrismaService, private readonly accounts: TeachingLearnerAccountsService, private readonly lifecycle: TeachingLearnerLifecycleService) {}
  async runLoop() {
    while (!this.stopping) {
      try { await this.runOnce(); } catch { this.logger.warn('学员导入暂时不可用，将从持久记录恢复。'); }
      if (!this.stopping) await new Promise(resolve => setTimeout(resolve, pollInterval()));
    }
  }
  onModuleDestroy() { this.stopping = true; }
  async runOnce() {
    return runInSystemCloudWorkspaceScope(async () => {
      const operations = await this.prisma.identityAccountOperation.findMany({ where: { AND: [
        { OR: [{ type: 'learner_create', importRow: { batch: { identityVersion: 2 } }, state: { in: ['queued', 'running'] } },
          { type: 'learner_password', passwordResetBatchId: { not: null }, state: { in: ['preparing', 'queued', 'running'] } },
          { type: 'learner_password', credentialRecoveryRow: { recovery: { batch: { identityVersion: 2 } } }, state: { in: ['preparing', 'queued', 'running'] } }] },
        { OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: new Date() } }] },
      ] },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 50 });
      for (const op of operations) {
        if (this.stopping) break;
        const data = op.requestData as { cloudWorkspaceId: string; recoveryActorUserId?: string; importBatchId?: string };
        const actorId = data.recoveryActorUserId ?? op.actorUserId;
        const user = await this.prisma.platformUser.findUnique({ where: { id: actorId }, include: accountAccessInclude });
        if (!user) { await this.block(op.id); continue; }
        // This context is built only inside the worker from persisted identities, never from HTTP input.
        const actor = { id: user.id, username: user.username, role: user.role, cloudWorkspaceId: user.cloudWorkspaceId, isPlatformManager: user.isPlatformManager };
        const request: AuthenticatedPlatformRequest = { headers: { 'x-request-id': `teaching-import:${op.id}` }, adminUser: actor,
          authContext: { user: actor, source: 'system', oauthClientId: null, cloudWorkspaceId: data.cloudWorkspaceId } };
        try {
          if (op.type === 'learner_password') {
            const prepared = op.passwordResetBatchId
              ? await this.lifecycle.preparePasswordReset(request, op.id, data.cloudWorkspaceId)
              : await this.lifecycle.prepareRecovery(request, op.id, data.cloudWorkspaceId);
            if (prepared) await this.lifecycle.execute(request, op.id, data.cloudWorkspaceId);
          } else await this.accounts.execute(request, op.id, data.cloudWorkspaceId);
        }
        catch { await this.block(op.id); }
      }
    });
  }
  private async block(id: string) {
    await this.prisma.identityAccountOperation.updateMany({ where: { id, state: { in: ['preparing', 'queued', 'running'] },
      OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: new Date() } }] },
      data: { state: 'pending', errorCode: 'authorization_or_class_changed', executionToken: null, leaseExpiresAt: null } });
  }
}
function pollInterval() {
  const value = Number(process.env.TEACHING_IMPORT_POLL_MS ?? 1000);
  return Number.isInteger(value) && value >= 250 && value <= 60000 ? value : 1000;
}
