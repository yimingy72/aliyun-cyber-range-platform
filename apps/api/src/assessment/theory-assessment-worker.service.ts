import { TeachingEnvironmentRebuildService } from '../teaching/teaching-environment-rebuild.service';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { platformRbacMode } from '../authorization/permission-catalog';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { PrismaService } from '../database/prisma.service';
import { TheoryAssessmentService } from './theory-assessment.service';

const DUE_BATCH_SIZE = 100;
const MAX_DUE_BATCHES_PER_TICK = 20;
const ROTATING_BATCH_SIZE = 50;

@Injectable()
export class TheoryAssessmentWorkerService {
  private readonly logger = new Logger(TheoryAssessmentWorkerService.name);
  private stopping = false;
  private cursor?: string;
  private rebuildCheck?: Promise<void>;
  private nextRebuildScan = 0;
  private activeRun?: Promise<void>;
  private pendingRun?: Promise<void>;
  private resolvePendingRun?: () => void;
  private rejectPendingRun?: (error: unknown) => void;
  private rerunRequested = false;

  constructor(private readonly prisma: PrismaService, private readonly assessment: TheoryAssessmentService,
    @Optional() private readonly rebuilds?: TeachingEnvironmentRebuildService) {}

  private async findDueAttemptIds(now: Date, limit: number): Promise<string[]> {
    // Split OR across deadline and task.closesAt into two index-backed queries.
    const [byDeadline, byClosedTask] = await Promise.all([
      this.prisma.$queryRaw<{ id: string }[]>`
        SELECT "id"
        FROM "TheoryAssessmentAttempt"
        WHERE "state" = 'in_progress' AND "deadline" <= ${now}::timestamp
        ORDER BY "deadline" ASC, "id" ASC
        LIMIT ${limit}`,
      this.prisma.$queryRaw<{ id: string }[]>`
        SELECT a."id"
        FROM "TheoryAssessmentAttempt" a
        JOIN "TheoryAssessmentTask" t ON t."id" = a."taskId"
        WHERE a."state" = 'in_progress'
          AND t."publishedAt" IS NOT NULL
          AND t."closesAt" <= ${now}::timestamp
          AND a."deadline" > ${now}::timestamp
        ORDER BY a."deadline" ASC, a."id" ASC
        LIMIT ${limit}`,
    ]);
    if (!byClosedTask.length) return byDeadline.map(row => row.id);
    if (!byDeadline.length) return byClosedTask.map(row => row.id);
    const merged: string[] = [];
    const seen = new Set<string>();
    for (const row of byDeadline) {
      if (merged.length >= limit) break;
      if (!seen.has(row.id)) {
        seen.add(row.id);
        merged.push(row.id);
      }
    }
    for (const row of byClosedTask) {
      if (merged.length >= limit) break;
      if (!seen.has(row.id)) {
        seen.add(row.id);
        merged.push(row.id);
      }
    }
    return merged;
  }

  private async executeRunOnce() {
    if (platformRbacMode() !== 'enforce') return;
    await runInSystemCloudWorkspaceScope(async () => {
      if (this.stopping) return;
      for (let batch = 0; batch < MAX_DUE_BATCHES_PER_TICK && !this.stopping; batch++) {
        const now = new Date();
        const dueIds = await this.findDueAttemptIds(now, DUE_BATCH_SIZE);
        if (!dueIds.length) break;
        const processed = await this.assessment.reconcileAttempts(dueIds);
        if (dueIds.length < DUE_BATCH_SIZE || processed === 0) break;
      }
      if (this.stopping) return;
      const now = new Date();
      const rotating = await this.prisma.theoryAssessmentAttempt.findMany({
        where: { state: 'in_progress', deadline: { gt: now }, participant: { task: { closesAt: { gt: now } } },
          ...(this.cursor ? { id: { gt: this.cursor } } : {}) },
        select: { id: true }, orderBy: { id: 'asc' }, take: ROTATING_BATCH_SIZE,
      });
      if (rotating.length) {
        await this.assessment.reconcileAttempts(rotating.map(row => row.id));
      }
      this.cursor = rotating.length === ROTATING_BATCH_SIZE ? rotating.at(-1)!.id : undefined;
    });
  }

  runOnce(): Promise<void> {
    if (this.activeRun) {
      this.rerunRequested = true;
      if (!this.pendingRun) {
        this.pendingRun = new Promise<void>((resolve, reject) => {
          this.resolvePendingRun = resolve;
          this.rejectPendingRun = reject;
        });
      }
      return this.pendingRun;
    }

    const startPass = (
      resolveWaiting?: () => void,
      rejectWaiting?: (error: unknown) => void,
      isBackgroundTrailing = false,
    ): Promise<void> => {
      const current = this.executeRunOnce().then(
        () => {
          resolveWaiting?.();
          if (this.rerunRequested && !this.stopping) {
            this.rerunRequested = false;
            const nextResolve = this.resolvePendingRun;
            const nextReject = this.rejectPendingRun;
            this.pendingRun = undefined;
            this.resolvePendingRun = undefined;
            this.rejectPendingRun = undefined;
            this.activeRun = startPass(nextResolve, nextReject, true);
          } else {
            this.activeRun = undefined;
            if (this.resolvePendingRun) {
              const r = this.resolvePendingRun;
              this.pendingRun = undefined;
              this.resolvePendingRun = undefined;
              this.rejectPendingRun = undefined;
              r();
            }
          }
        },
        (error: unknown) => {
          this.activeRun = undefined;
          rejectWaiting?.(error);
          if (this.rerunRequested && !this.stopping) {
            this.rerunRequested = false;
            const nextResolve = this.resolvePendingRun;
            const nextReject = this.rejectPendingRun;
            this.pendingRun = undefined;
            this.resolvePendingRun = undefined;
            this.rejectPendingRun = undefined;
            this.activeRun = startPass(nextResolve, nextReject, true);
          } else if (this.rejectPendingRun) {
            const rej = this.rejectPendingRun;
            this.pendingRun = undefined;
            this.resolvePendingRun = undefined;
            this.rejectPendingRun = undefined;
            rej(error);
          }
          if (!isBackgroundTrailing) throw error;
        },
      );
      return current;
    };

    this.activeRun = startPass();
    return this.activeRun;
  }

  async runLoop() {
    while (!this.stopping) {
      try {
        await this.runOnce();
      } catch {
        this.logger.warn('到期收卷暂时不可用，将在下一轮重试。');
      }
      if (this.rebuilds && !this.stopping && !this.rebuildCheck && Date.now() >= this.nextRebuildScan) {
        this.nextRebuildScan = Date.now() + 5000;
        this.rebuildCheck = this.rebuilds.resumeDue().catch(() => { this.logger.warn('教学重建检查待重试。'); })
          .finally(() => { this.rebuildCheck = undefined; });
      }
      if (!this.stopping) await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }

  async onModuleDestroy() { this.stopping = true; await Promise.allSettled([this.rebuildCheck, this.activeRun, this.pendingRun]); }
}
