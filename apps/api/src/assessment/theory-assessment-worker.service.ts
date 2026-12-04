import { TeachingEnvironmentRebuildService } from '../teaching/teaching-environment-rebuild.service';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { platformRbacMode } from '../authorization/permission-catalog';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { PrismaService } from '../database/prisma.service';
import { TheoryAssessmentService } from './theory-assessment.service';

@Injectable()
export class TheoryAssessmentWorkerService {
  private readonly logger = new Logger(TheoryAssessmentWorkerService.name);
  private stopping = false;
  private cursor?: string;
  private rebuildCheck?: Promise<void>;
  private nextRebuildScan = 0;

  constructor(private readonly prisma: PrismaService, private readonly assessment: TheoryAssessmentService,
    @Optional() private readonly rebuilds?: TeachingEnvironmentRebuildService) {}

  async runOnce() {
    if (platformRbacMode() !== 'enforce') return;
    await runInSystemCloudWorkspaceScope(async () => {
      if (this.stopping) return;
      const now = new Date();
      const due = await this.prisma.theoryAssessmentAttempt.findMany({
        where: { state: 'in_progress', OR: [{ deadline: { lte: now } }, { participant: { task: { closesAt: { lte: now } } } }] },
        select: { id: true }, orderBy: [{ deadline: 'asc' }, { id: 'asc' }], take: 100,
      });
      await this.assessment.reconcileAttempts(due.map(row => row.id));
      const rotating = await this.prisma.theoryAssessmentAttempt.findMany({
        where: { state: 'in_progress', deadline: { gt: now }, participant: { task: { closesAt: { gt: now } } },
          ...(this.cursor ? { id: { gt: this.cursor } } : {}) },
        select: { id: true }, orderBy: { id: 'asc' }, take: 50,
      });
      await this.assessment.reconcileAttempts(rotating.map(row => row.id));
      this.cursor = rotating.length === 50 ? rotating.at(-1)!.id : undefined;
    });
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

  async onModuleDestroy() { this.stopping = true; await this.rebuildCheck; }
}
