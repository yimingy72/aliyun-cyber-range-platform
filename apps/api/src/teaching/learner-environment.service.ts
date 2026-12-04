import { verifiedTeachingRelease } from './teaching-instance-destroy';
import { isProvisionDestroyJob } from '../admin/provision-job-intent';
import { TeachingMaintenanceAccess } from './teaching-maintenance-access';
import { hasTeachingCreator, rebuildOrigin } from './teaching-instance-origin';
import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import type { Prisma, TeachingEnvironmentRebuild } from '@aliyun-cyber-range/database/generated/client';
import { randomUUID } from 'node:crypto';
import { SingleInstancesService } from '../admin/single-instances.service';
import { RangeInstancesService } from '../admin/range-instances.service';
import { powerHash } from '../admin/instance-power-types';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { recordPlatformAudit } from '../authorization/platform-audit';
import { PrismaService } from '../database/prisma.service';
import { PrismaAdminRepository } from '../database/prisma-admin.repository';
import { launchConfiguration, occupiedLearnerEnvironments, rangeLaunchConfiguration } from './learner-environment-state';
import { lockLearnerAttemptScope, resolveLearnerInstanceTarget, type LearnerEnvironmentTarget, type LearnerInstanceTarget } from './learner-instance-scope';
import { requirePublishedTaskImageSources } from './teaching-image-source';
import { requirePublishedTaskTemplateSource } from './teaching-template-source';

const launchTool = 'learning_single_instance_launch';
const singleCpu = 2;
const singleMemory = 2;
type Receipt = { requestId: string; instanceId: string; status: 'accepted' | 'creating' | 'running' | 'needs_review' | 'released' };
class LaunchReplay extends Error {
  constructor(readonly receipt: Receipt) { super('Launch already accepted'); }
}

function requestIdentifier(value: unknown) {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value))
    throw new BadRequestException('开启环境请求编号无效。');
  return value.toLowerCase();
}

function intakeKey(eligibility: LearnerEnvironmentTarget, requestId: string) {
  return { cloudWorkspaceId: eligibility.workspaceId, actorUserId: eligibility.userId, toolName: launchTool, idempotencyKey: requestId };
}

export async function lockEnvironmentLaunch(tx: Prisma.TransactionClient, eligibility: LearnerEnvironmentTarget) {
  // Both launch types must share this lock across the learner's rounds and request IDs.
  const key = JSON.stringify(['learner-environment-launch', eligibility.workspaceId, eligibility.userId]);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  await lockLearnerAttemptScope(tx, eligibility.target.attemptId);
}

async function requireQuota(tx: Prisma.TransactionClient, eligibility: LearnerEnvironmentTarget, reservation?: string) {
  const quota = await occupiedLearnerEnvironments(tx, eligibility, reservation);
  if (quota.occupied || quota.used >= eligibility.environmentLimit) throw new ConflictException('已有环境占用名额，请先核对回收结果。');
}

async function configuredSource(tx: Prisma.TransactionClient, eligibility: LearnerEnvironmentTarget) {
  const configuration = launchConfiguration(eligibility);
  if (!configuration) throw new ConflictException('此实操题没有可开启的单机环境。');
  await requirePublishedTaskImageSources(tx, eligibility.workspaceId, [configuration.source]);
  return configuration.source;
}

@Injectable()
export class LearnerEnvironmentService {
  constructor(private readonly db: PrismaService, private readonly single: SingleInstancesService,
    @Optional() private readonly range?: RangeInstancesService, @Optional() private readonly maintenance?: TeachingMaintenanceAccess) {}

  async launch(request: AuthenticatedPlatformRequest, target: LearnerInstanceTarget, rawRequestId: unknown): Promise<Receipt> {
    return this.create(request, request.adminUser.id, request.headers['x-cloud-workspace-id'], target, requestIdentifier(rawRequestId));
  }

  resumeRebuild(rebuild: TeachingEnvironmentRebuild) {
    return this.create(null, rebuild.learnerId, rebuild.cloudWorkspaceId, { attemptId: rebuild.attemptId, paperItemId: rebuild.paperItemId }, rebuild.id, rebuild);
  }

  private async eligibility(tx: Prisma.TransactionClient, userId: string, workspace: string | undefined, target: LearnerInstanceTarget,
    rebuild?: TeachingEnvironmentRebuild) {
    if (!rebuild) return resolveLearnerInstanceTarget(tx, userId, workspace, target);
    const original = await tx.teachingEnvironmentRebuild.findUnique({ where: { id: rebuild.id }, include: {
      oldInstance: { select: { id: true, cloudWorkspaceId: true, status: true, instanceMode: true } },
    } });
    const old = original?.oldInstance;
    if (!this.maintenance || original?.state !== 'waiting' || original.actorId !== rebuild.actorId || original.learnerId !== userId || original.cloudWorkspaceId !== workspace
      || !old || !await verifiedTeachingRelease(tx, old, original.destroyJobId)) throw new ConflictException('原回收尚未核验，无法创建替代实例。');
    const { eligible, scope } = await this.maintenance.resolve(tx, original.actorId, workspace, original.oldInstanceId, old.instanceMode, 'teaching.instance.rebuild');
    if (scope.classId !== original.classId || scope.attemptId !== target.attemptId || scope.paperItemId !== target.paperItemId || eligible.taskId !== original.taskId
      || original.deadline.valueOf() <= Date.now()) throw new ConflictException('原作答或使用截止已变化。');
    return { ...eligible, deadline: new Date(Math.min(original.deadline.valueOf(), Date.parse(scope.deadline))) };
  }

  private async create(request: AuthenticatedPlatformRequest | null, userId: string, workspace: string | undefined, target: LearnerInstanceTarget,
    requestId: string, rebuild?: TeachingEnvironmentRebuild): Promise<Receipt> {
    const actorId = rebuild?.actorId ?? userId;
    try {
      const prepare = await runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
        const eligibility = await this.eligibility(tx, userId, workspace, target, rebuild);
        const receipt = await this.readReceipt(tx, eligibility, requestId);
        if (receipt) return { receipt };
        await requireQuota(tx, eligibility, rebuild?.id);
        const range = rangeLaunchConfiguration(eligibility);
        return range ? { eligibility, range } : { eligibility, source: await configuredSource(tx, eligibility) };
      }));
      if (prepare.receipt) return prepare.receipt;
      if (prepare.range) {
        await this.launchRange(request, prepare.eligibility, requestId, rebuild);
        return this.statusFor(userId, workspace, target, requestId);
      }
      const { eligibility, source } = prepare;
      await runInCloudWorkspace({ cloudWorkspaceId: eligibility.workspaceId, cloudAccountContextId: source.cloudAccountContextId,
        provider: source.provider, accountUid: source.cloudAccountUid, actorUserId: actorId }, () => this.single.launch({
        name: `training-${randomUUID().slice(0, 12)}`, platformImageAssetId: source.assetId, cpu: singleCpu, memory: singleMemory,
        quantity: 1, expiresAt: eligibility.deadline.toISOString(),
      }, actorId, {
        learnerId: userId, replacementId: rebuild?.id, ...target, requestId, imageSource: source,
        verify: (tx, member) => runInSystemCloudWorkspaceScope(async () => {
          await lockEnvironmentLaunch(tx, eligibility);
          const current = await this.eligibility(tx, userId, eligibility.workspaceId, target, rebuild);
          const receipt = await this.readReceipt(tx, current, requestId);
          if (receipt) throw new LaunchReplay(receipt);
          await requireQuota(tx, current, rebuild?.id);
          const frozen = await configuredSource(tx, current);
          const config = member ? member.singleInstanceConfig : {
            platformImageAssetId: source.assetId, imageId: source.imageId, cloudAccountContextId: source.cloudAccountContextId,
            cloudAccountUid: source.cloudAccountUid, regionId: source.regionId, zoneId: source.zoneId,
          };
          if (!config || config.platformImageAssetId !== frozen.assetId || config.imageId !== frozen.imageId
            || config.cloudAccountContextId !== frozen.cloudAccountContextId || config.cloudAccountUid !== frozen.cloudAccountUid
            || config.regionId !== frozen.regionId || config.zoneId !== frozen.zoneId || (member?.cloudProvider ?? source.provider) !== frozen.provider)
            throw new ConflictException('原题目镜像或云配置已变化。');
          return new Date(Math.min(current.deadline.valueOf(), eligibility.deadline.valueOf()));
        }),
        record: (tx, instance) => this.record(tx, request, eligibility, requestId, instance, rebuild),
      }));
    } catch (error) {
      if (error instanceof LaunchReplay) return error.receipt;
      // The earlier read may precede a concurrent commit of the same request.
      const receipt = await this.statusFor(userId, workspace, target, requestId).catch(() => null);
      if (receipt) return receipt;
      throw error;
    }
    return this.statusFor(userId, workspace, target, requestId);
  }

  private async launchRange(request: AuthenticatedPlatformRequest | null, eligibility: LearnerEnvironmentTarget, requestId: string, rebuild?: TeachingEnvironmentRebuild) {
    const range = this.range;
    if (!range) throw new NotFoundException('编排环境暂不可用。');
    const { target, userId, workspaceId } = eligibility;
    await runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      await lockEnvironmentLaunch(tx, eligibility);
      const current = await this.eligibility(tx, userId, workspaceId, target, rebuild);
      const receipt = await this.readReceipt(tx, current, requestId);
      if (receipt) throw new LaunchReplay(receipt);
      await requireQuota(tx, current, rebuild?.id);
      const configuration = rangeLaunchConfiguration(current);
      if (!configuration) throw new ConflictException('此实操题没有可开启的编排环境。');
      const { source } = configuration;
      const version = await requirePublishedTaskTemplateSource(tx, workspaceId, source);
      const expiresAt = new Date(Math.min(eligibility.deadline.valueOf(), current.deadline.valueOf())).toISOString();
      await runInCloudWorkspace({ cloudWorkspaceId: workspaceId, cloudAccountContextId: source.cloudAccountContextId,
        provider: source.provider, accountUid: source.cloudAccountUid, actorUserId: rebuild?.actorId ?? userId }, async () => {
        const material = await range.preparePublishedTeachingLaunch({ name: `training-${randomUUID().slice(0, 12)}`, expiresAt }, rebuild?.actorId ?? userId,
          source, version as unknown as Parameters<RangeInstancesService['preparePublishedTeachingLaunch']>[3], { ...target, requestId, learnerId: userId });
        const repository = new PrismaAdminRepository(tx as unknown as PrismaService);
        const instance = await repository.createRangeInstance({ ...material.instance, id: rebuild?.id }, material.initialJob);
        await this.record(tx, request, current, requestId, instance, rebuild);
      });
    }, { timeout: 30_000, maxWait: 10_000 }));
  }

  private record(tx: Prisma.TransactionClient, request: AuthenticatedPlatformRequest | null, eligibility: LearnerEnvironmentTarget, requestId: string,
    instance: { id: string; lastJobId?: string | null }, rebuild?: TeachingEnvironmentRebuild) {
    return runInSystemCloudWorkspaceScope(async () => {
      if (!instance.lastJobId) throw new Error('Teaching launch requires an original create job');
      await tx.idempotentOperation.create({ data: { ...intakeKey(eligibility, requestId), operationId: randomUUID(), status: 'succeeded',
        argumentsHash: powerHash([eligibility.target.attemptId, eligibility.target.paperItemId]), result: { instanceId: instance.id, jobId: instance.lastJobId } } });
      if (rebuild) {
        const linked = await tx.teachingEnvironmentRebuild.updateMany({ where: { id: rebuild.id, state: 'waiting', newInstanceId: null },
          data: { state: 'created', newInstanceId: instance.id, createJobId: instance.lastJobId } });
        if (!linked.count) throw new ConflictException('重建状态已变化。');
        await tx.platformAuditEvent.create({ data: { actorUserId: rebuild.actorId, source: 'system', requestId: rebuild.id,
          action: 'teaching_environment_rebuild_create', targetType: 'teaching_instance', targetId: instance.id,
          changes: { originalInstanceId: rebuild.oldInstanceId, jobId: instance.lastJobId, learnerId: eligibility.userId } } });
      } else if (request) await recordPlatformAudit(tx, request, launchTool, instance.id, { jobId: instance.lastJobId, classId: eligibility.classId }, 'teaching_instance');
    });
  }

  async status(request: AuthenticatedPlatformRequest, target: LearnerInstanceTarget, rawRequestId: unknown) {
    return this.statusFor(request.adminUser.id, request.headers['x-cloud-workspace-id'], target, requestIdentifier(rawRequestId));
  }

  private statusFor(userId: string, workspace: string | undefined, target: LearnerInstanceTarget, requestId: string) {
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const eligibility = await resolveLearnerInstanceTarget(tx, userId, workspace, target);
      const receipt = await this.readReceipt(tx, eligibility, requestId);
      if (!receipt) throw new NotFoundException('未找到原开启环境请求。');
      return receipt;
    }));
  }

  private async readReceipt(tx: Prisma.TransactionClient, eligibility: LearnerEnvironmentTarget, requestId: string): Promise<Receipt | null> {
    const operation = await tx.idempotentOperation.findUnique({ where: { cloudWorkspaceId_actorUserId_toolName_idempotencyKey: intakeKey(eligibility, requestId) } });
    if (!operation) return null;
    const { target, userId, workspaceId } = eligibility;
    if (operation.argumentsHash !== powerHash([target.attemptId, target.paperItemId])) throw new ConflictException('开启环境请求已用于另一题目。');
    const r = operation.result;
    if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.instanceId !== 'string' || typeof r.jobId !== 'string') throw new ConflictException('原请求等待核验。');
    const instance = await tx.rangeInstance.findFirst({ where: { id: r.instanceId, cloudWorkspaceId: workspaceId,
      ownerUserId: userId, teachingAttemptId: target.attemptId, teachingPaperItemId: target.paperItemId },
      select: { id: true, status: true, creatorUserId: true, ownerUserId: true, cloudWorkspaceId: true, teachingAttemptId: true, teachingPaperItemId: true, rebuildOrigin, accessEntry: true, resourceSummary: true, lastJob: { select: { id: true, rangeInstanceId: true, cloudWorkspaceId: true, jobType: true, status: true, topologySnapshot: true } } } });
    if (!instance || !hasTeachingCreator(instance)) throw new NotFoundException('未找到原开启环境请求。');
    const original = await tx.provisionJob.findFirst({ where: { id: r.jobId, rangeInstanceId: instance.id, cloudWorkspaceId: workspaceId, triggeredBy: instance.creatorUserId!, jobType: 'create' }, select: { status: true } });
    if (!original) throw new ConflictException('原请求等待核验。');
    const last = instance.lastJob;
    const lastSnapshot = last?.topologySnapshot;
    const verifiedRetry = instance.status === 'destroyed' && last?.jobType === 'retry' && last.status === 'succeeded' && !(lastSnapshot && typeof lastSnapshot === 'object' && !Array.isArray(lastSnapshot) && lastSnapshot.operation)
      && Boolean(await tx.provisionJobStepLog.findFirst({ where: { jobId: last.id, cloudWorkspaceId: workspaceId, stepName: 'verify_destroy', status: 'succeeded' }, select: { id: true } }));
    const destroyed = instance.status === 'destroyed'  && last?.rangeInstanceId === instance.id && last.cloudWorkspaceId === workspaceId
      && (isProvisionDestroyJob(last, verifiedRetry) && last.status === 'succeeded'
        || last.id === r.jobId && original.status === 'cancelled' && !instance.accessEntry && !instance.resourceSummary);
    const snapshot = last?.topologySnapshot;
    const retry = last?.jobType === 'retry' && last.rangeInstanceId === instance.id && last.cloudWorkspaceId === workspaceId
      && snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) && snapshot.operation === 'create'
      && snapshot.teachingRangeLaunchRequestId === requestId && typeof snapshot.teachingRangeRetryOfJobId === 'string';
    const launch = retry ? last : original;
    const status = destroyed ? 'released' : instance.status === 'pending_create' && launch.status === 'pending' ? 'accepted'
      : instance.status === 'running' && launch.status === 'succeeded' ? 'running'
      : launch.status === 'running' && ['creating', 'pending_create', 'running'].includes(instance.status) ? 'creating' : 'needs_review';
    return { requestId, instanceId: instance.id, status };
  }
}
