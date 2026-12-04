import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { RangeInstanceMode, TeachingEnvironmentRebuild } from '@aliyun-cyber-range/database/generated/client';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { recordPlatformAudit } from '../authorization/platform-audit';
import { PrismaService } from '../database/prisma.service';
import { LearnerEnvironmentService } from './learner-environment.service';
import { TeachingClassService } from './teaching-class.service';
import { enqueueTeachingInstanceDestroy, verifiedTeachingRelease } from './teaching-instance-destroy';
import { hasSingleInstanceLaunchWindow } from '../provisioning/cloud-release-deadlines';
import { TeachingMaintenanceAccess } from './teaching-maintenance-access';

function receipt(row: TeachingEnvironmentRebuild) {
  return { id: row.id, state: row.state, oldInstanceId: row.oldInstanceId, destroyJobId: row.destroyJobId,
    newInstanceId: row.newInstanceId, createJobId: row.createJobId, deadline: row.deadline.toISOString() };
}

@Injectable()
export class TeachingEnvironmentRebuildService {
  private readonly logger = new Logger(TeachingEnvironmentRebuildService.name);
  constructor(private readonly db: PrismaService, private readonly access: TeachingMaintenanceAccess,
    private readonly classes: TeachingClassService, private readonly launch: LearnerEnvironmentService) {}

  async status(request: AuthenticatedPlatformRequest, mode: RangeInstanceMode, id: string) {
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const classes = await this.classes.authorizedClassScope(request.adminUser, request.headers['x-cloud-workspace-id'],
        ['module.teaching.access', 'teaching.instance.read', 'teaching.instance.rebuild'], false, tx, 'all');
      const old = await tx.rangeInstance.findFirst({ where: { id, cloudWorkspaceId: classes.workspaceId, instanceMode: mode,
        teachingAttempt: { participant: { task: { class: classes.where } } } }, select: { status: true, rebuildRequest: true } });
      if (!old) throw new NotFoundException('未找到本班原实例。');
      return { operation: old.rebuildRequest ? { ...receipt(old.rebuildRequest), releaseFailed: old.status === 'destroy_failed' } : null };
    }));
  }

  async start(request: AuthenticatedPlatformRequest, mode: RangeInstanceMode, id: string, body: { expectedVersion?: unknown; confirmedName?: unknown }) {
    if (typeof body?.expectedVersion !== 'string' || !Number.isFinite(Date.parse(body.expectedVersion)) || typeof body.confirmedName !== 'string')
      throw new BadRequestException('请核对实例版本并输入完整名称。');
    const version = body.expectedVersion, name = body.confirmedName;
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      if (mode === 'single') await tx.$executeRaw`SELECT pg_advisory_xact_lock(714921, 1)`;
      const { row, scope, eligible } = await this.access.resolve(tx, request.adminUser.id, request.headers['x-cloud-workspace-id'], id, mode, 'teaching.instance.rebuild', undefined, true);
      if (row.name !== name) throw new ConflictException('实例名称已变化，请重新确认。');
      if (row.lastJobId) await tx.$queryRaw`SELECT id FROM "ProvisionJob" WHERE id = ${row.lastJobId} AND "rangeInstanceId" = ${id} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "RangeInstance" WHERE id = ${id} FOR UPDATE`;
      const previous = await tx.teachingEnvironmentRebuild.findUnique({ where: { oldInstanceId: id } });
      if (previous) {
        if (previous.actorId !== request.adminUser.id || previous.expectedVersion.toISOString() !== version) throw new ConflictException('已有重建请求，请查看原回执。');
        return receipt(previous);
      }
      const current = await tx.rangeInstance.findUnique({ where: { id }, select: { updatedAt: true, status: true, lastJobId: true } });
      if (current?.updatedAt.toISOString() !== version || current.status !== 'running' || current.lastJobId !== row.lastJobId)
        throw new ConflictException('实例状态已变化，请重新核对。');
      if (mode === 'single' && !hasSingleInstanceLaunchWindow(row.cloudProvider, new Date(scope.deadline)))
        throw new ConflictException('剩余作答时间不足以重建实例，原实例仍可使用。');
      const job = await enqueueTeachingInstanceDestroy(tx, row, request.adminUser.id);
      const operation = await tx.teachingEnvironmentRebuild.create({ data: { cloudWorkspaceId: scope.workspaceId, classId: scope.classId,
        taskId: eligible.taskId, attemptId: scope.attemptId, paperItemId: scope.paperItemId, learnerId: scope.learnerId,
        actorId: request.adminUser.id, oldInstanceId: id, destroyJobId: job.id, expectedVersion: current.updatedAt, deadline: new Date(scope.deadline) } });
      await recordPlatformAudit(tx, request, 'teaching_environment_rebuild', id, { requestId: operation.id, destroyJobId: job.id, learnerId: scope.learnerId }, 'teaching_instance');
      return receipt(operation);
    }));
  }

  async resumeDue() {
    return runInSystemCloudWorkspaceScope(async () => {
      const now = new Date();
      await this.db.teachingEnvironmentRebuild.updateMany({ where: { state: { in: ['waiting','needs_review'] }, deadline: { lte: now } }, data: { state: 'cancelled' } });
      const leaseEnds = new Date(now.getTime() + 60_000);
      const rows = await this.db.$queryRaw<TeachingEnvironmentRebuild[]>`WITH due AS (
        SELECT r.id FROM "TeachingEnvironmentRebuild" r JOIN "RangeInstance" i ON i.id = r."oldInstanceId" AND i."cloudWorkspaceId" = r."cloudWorkspaceId"
        WHERE r.state = 'waiting' AND r.deadline > ${now} AND r."nextCheckAt" <= ${now} AND i.status = 'destroyed'
        ORDER BY r."nextCheckAt", r.id LIMIT 10 FOR UPDATE OF r SKIP LOCKED
      ) UPDATE "TeachingEnvironmentRebuild" r SET "nextCheckAt" = ${leaseEnds} FROM due WHERE r.id = due.id RETURNING r.*`;
      await Promise.all(rows.map(async row => {
        try { await this.launch.resumeRebuild(row); }
        catch (error) {
          const state = error instanceof ForbiddenException || error instanceof NotFoundException ? 'cancelled'
            : error instanceof ConflictException || error instanceof BadRequestException ? 'needs_review' : null;
          if (state) await this.db.teachingEnvironmentRebuild.updateMany({ where: { id: row.id, state: 'waiting', nextCheckAt: leaseEnds }, data: { state } });
          else this.logger.warn(`重建 ${row.id} 等待沿原请求重试。`);
        }
      }));
    });
  }

  async retry(request: AuthenticatedPlatformRequest, mode: RangeInstanceMode, id: string) {
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const { row } = await this.access.resolve(tx, request.adminUser.id, request.headers['x-cloud-workspace-id'], id, mode, 'teaching.instance.rebuild', undefined, true);
      const prior = await tx.teachingEnvironmentRebuild.findUnique({ where: { oldInstanceId: id } });
      if (!prior || prior.actorId !== request.adminUser.id || !await verifiedTeachingRelease(tx, row, prior.destroyJobId))
        throw new ConflictException('请先核验原回收作业。');
      await tx.teachingEnvironmentRebuild.updateMany({ where: { id: prior.id, state: 'needs_review' }, data: { state: 'waiting', nextCheckAt: new Date() } });
      return receipt(await tx.teachingEnvironmentRebuild.findUniqueOrThrow({ where: { id: prior.id } }));
    }));
  }
}
