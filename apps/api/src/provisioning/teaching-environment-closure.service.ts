import { TeachingMaintenanceAccess } from '../teaching/teaching-maintenance-access';
import { hasTeachingCreator, rebuildOrigin } from '../teaching/teaching-instance-origin';
import { isDeepStrictEqual } from 'node:util';
import { ConflictException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { assessmentPaperSelect } from '../assessment/assessment-paper-snapshot';
import type { ProvisionJobRecord, ProvisionJobTopologySnapshot } from '../admin/admin-record.types';
import { FAILED_CREATE_CLEANUP_PROOF_STEP, readFailedCreateCleanupProof } from '../admin/failed-create-cleanup-evidence';
import { PlatformAccessService } from '../authorization/platform-access.service';
import { isPlatformAdmin } from '../authorization/platform-access';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { PrismaService } from '../database/prisma.service';
import { launchConfiguration, rangeLaunchConfiguration } from '../teaching/learner-environment-state';
import { resolveLearnerInstanceTarget, type LearnerEnvironmentTarget } from '../teaching/learner-instance-scope';
import { requirePublishedTaskImageSources } from '../teaching/teaching-image-source';
import { requirePublishedTaskTemplateSource } from '../teaching/teaching-template-source';
import { createTeachingDestroyJob } from '../teaching/teaching-instance-destroy';
import { transientDestroyRetryCount } from './automatic-destroy-policy';

const closeActor = 'system:teaching-attempt-close';
const activeStatuses = ['pending', 'running'] as const;
const instanceInclude = {
  teachingAttempt: { select: {
    userId: true, state: true, deadline: true, environmentCloseRequestedAt: true, paperSnapshot: { select: assessmentPaperSelect },
    participant: { select: { revokedAt: true, task: { select: {
      publishedAt: true, closesAt: true, ...assessmentPaperSelect, class: { select: { cloudWorkspaceId: true, deletedAt: true } },
    } } } },
  } },
  teachingPaperItem: { select: { id: true, paperVersionId: true, questionVersion: { select: { type: true } } } },
  lastJob: true, rebuildOrigin,
} satisfies Prisma.RangeInstanceInclude;
type BoundInstance = Prisma.RangeInstanceGetPayload<{ include: typeof instanceInclude }>;
type RangeJob = NonNullable<BoundInstance['lastJob']>;

function object(value?: Prisma.JsonValue) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function verifiedOrigin(instance: BoundInstance) {
  const attempt = instance.teachingAttempt;
  const task = attempt?.participant.task;
  const item = instance.teachingPaperItem;
  if (!attempt || !task?.publishedAt || instance.ownerUserId !== attempt.userId || !hasTeachingCreator(instance)) return null;
  const paper = attempt.paperSnapshot ?? task;
  return task.class.cloudWorkspaceId === instance.cloudWorkspaceId
    && item && item.paperVersionId === paper.paperVersionId && item.questionVersion.type === 'practical'
    && Array.isArray(paper.questions) && paper.questions.some(question => object(question).id === item.id && object(question).type === 'practical')
    ? attempt : null;
}

function verifiedClose(instance: BoundInstance, now: Date) {
  const attempt = verifiedOrigin(instance);
  return attempt && attempt.state !== 'in_progress' && attempt.environmentCloseRequestedAt && attempt.environmentCloseRequestedAt <= now;
}

function canNoLongerCreate(instance: BoundInstance, now: Date) {
  const attempt = verifiedOrigin(instance);
  return attempt && (attempt.state !== 'in_progress' || attempt.participant.revokedAt
    || attempt.participant.task.class.deletedAt || attempt.deadline <= now || attempt.participant.task.closesAt <= now);
}

function hasCreationEvidence(instance: BoundInstance) {
  const config = object(instance.singleInstanceConfig);
  const summary = object(instance.resourceSummary);
  return Boolean(config.nativeCreateJobId || config.opentofuCreateJobId || summary.creationAttempted
    || summary.mode === 'dry-run' || summary.vpcId || Object.values(object(summary.hostIds)).some(Boolean));
}

function isCreate(job: { jobType: ProvisionJobRecord['jobType']; topologySnapshot: Prisma.JsonValue }) {
  return job.jobType === 'create' || job.jobType === 'retry' && object(job.topologySnapshot).operation === 'create';
}

function rangeLaunchRequest(instance: BoundInstance) {
  const id = object(instance.lastJob?.topologySnapshot).teachingRangeLaunchRequestId;
  return instance.instanceMode === 'range' && typeof id === 'string' ? id : null;
}

@Injectable()
export class TeachingEnvironmentClosureService {
  constructor(private readonly db: PrismaService, @Optional() private readonly maintenance?: TeachingMaintenanceAccess) {}

  async checkTopologyDispatch(job: ProvisionJobRecord) {
    const binding = job.topologySnapshot?.teachingMaintenance;
    if (!binding || !this.maintenance || Date.parse(binding.deadline) <= Date.now()) throw new ForbiddenException('本轮拓扑维护已失效。');
    const { scope } = await this.maintenance.check(job.triggeredBy, job.cloudWorkspaceId, job.rangeInstanceId, 'range', 'teaching.instance.topology_write');
    if (binding.workspaceId !== scope.workspaceId || binding.learnerId !== scope.learnerId || binding.classId !== scope.classId
      || binding.attemptId !== scope.attemptId || binding.paperItemId !== scope.paperItemId) throw new ConflictException('本轮教学环境已变化。');
  }

  async isRequested(attemptId: string) {
    return runInSystemCloudWorkspaceScope(async () =>
      Boolean(await this.db.theoryAssessmentAttempt.count({ where: { id: attemptId, environmentCloseRequestedAt: { not: null } } })));
  }

  list(now: Date, after?: string) {
    return runInSystemCloudWorkspaceScope(() => this.db.rangeInstance.findMany({
      where: { ...(after ? { id: { gt: after } } : {}), teachingPaperItemId: { not: null },
        teachingAttempt: { environmentCloseRequestedAt: { lte: now } },
        status: { in: ['running', 'creating', 'create_failed', 'destroy_failed'] },
        jobs: { none: { status: { in: [...activeStatuses] } } },
      },
      select: { id: true }, orderBy: { id: 'asc' }, take: 100,
    }));
  }

  async queue(id: string, now: Date) {
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const observed = await tx.rangeInstance.findUnique({ where: { id }, include: instanceInclude });
      if (!observed || !verifiedClose(observed, now)) return null;
      if (observed.instanceMode === 'single') {
        const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`SELECT pg_try_advisory_xact_lock(714921, 1) AS acquired`;
        if (!lock?.acquired) return null;
        if (observed.lastJobId) await tx.$queryRaw`SELECT id FROM "ProvisionJob" WHERE id = ${observed.lastJobId}
          AND "rangeInstanceId" = ${id} AND "cloudWorkspaceId" = ${observed.cloudWorkspaceId} FOR UPDATE`;
      }
      await tx.$queryRaw`SELECT id FROM "RangeInstance" WHERE id = ${id} FOR UPDATE`;
      const instance = await tx.rangeInstance.findUnique({ where: { id }, include: instanceInclude });
      if (!instance || instance.lastJobId !== observed.lastJobId || !verifiedClose(instance, now)) return null;
      const previous = instance.lastJob;
      if (instance.lastJobId && (!previous || previous.rangeInstanceId !== id || previous.cloudWorkspaceId !== instance.cloudWorkspaceId)) return null;
      if (await tx.provisionJob.count({ where: { rangeInstanceId: id, status: { in: [...activeStatuses] } } })) return null;
      let prior = instance.lastJob;
      if (prior?.jobType === 'retry' && prior.status === 'failed' && !prior.topologySnapshot && instance.status === 'destroy_failed'
        && await tx.provisionJobStepLog.findFirst({ where: { jobId: prior.id, cloudWorkspaceId: instance.cloudWorkspaceId,
          stepName: { in: ['tofu_destroy','verify_destroy'] } }, select: { id: true } })) prior = { ...prior, topologySnapshot: { operation: 'destroy' } };
      const retryCount = this.retryCount(instance, now, prior);
      if (retryCount === null) return null;
      const job = await createTeachingDestroyJob(tx, instance, closeActor, retryCount);
      return job.id;
    }));
  }

  private async canNoLongerLaunch(tx: Prisma.TransactionClient, instance: BoundInstance, now: Date) {
    if (canNoLongerCreate(instance, now)) return true;
    const config = object(instance.singleInstanceConfig);
    const rangeRequestId = rangeLaunchRequest(instance);
    if (!config.teachingLaunchRequestId && !rangeRequestId) return false;
    if (!instance.teachingAttemptId || !instance.teachingPaperItemId || !instance.ownerUserId || !hasTeachingCreator(instance)) return true;
    try {
      if (instance.rebuildOrigin) {
        if (!this.maintenance) return true;
        await this.maintenance.resolve(tx, instance.rebuildOrigin.actorId, instance.cloudWorkspaceId, instance.id, instance.instanceMode, 'teaching.instance.rebuild');
      }
      const eligibility = await resolveLearnerInstanceTarget(tx, instance.ownerUserId, instance.cloudWorkspaceId,
        { attemptId: instance.teachingAttemptId, paperItemId: instance.teachingPaperItemId });
      if (!instance.expiresAt || instance.expiresAt > eligibility.deadline) return true;
      if (rangeRequestId) return !await this.rangeSourceMatches(tx, instance, eligibility, rangeRequestId);
      const frozen = launchConfiguration(eligibility);
      if (!frozen) return true;
      const { source } = frozen;
      await requirePublishedTaskImageSources(tx, eligibility.workspaceId, [source]);
      return config.platformImageAssetId !== source.assetId || config.imageId !== source.imageId
        || config.cloudAccountContextId !== source.cloudAccountContextId || config.cloudAccountUid !== source.cloudAccountUid
        || config.regionId !== source.regionId || config.zoneId !== source.zoneId || instance.cloudProvider !== source.provider;
    } catch (error) {
      if (error instanceof ConflictException || error instanceof ForbiddenException || error instanceof NotFoundException) return true;
      throw error;
    }
  }

  async prepareRangeCreateRetry(id: string, workspaceId: string, previousJobId: string, actorId: string) {
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const instance = await tx.rangeInstance.findFirst({ where: { id, cloudWorkspaceId: workspaceId, instanceMode: 'range',
        status: 'create_failed', lastJobId: previousJobId }, include: instanceInclude });
      const requestId = instance && rangeLaunchRequest(instance);
      if (!instance?.lastJob || !requestId || !instance.ownerUserId || !instance.teachingAttemptId || !instance.teachingPaperItemId)
        throw new ConflictException('原作答环境的创建失败记录无法核验。');
      const eligible = await resolveLearnerInstanceTarget(tx, instance.ownerUserId, workspaceId,
        { attemptId: instance.teachingAttemptId, paperItemId: instance.teachingPaperItemId });
      const root = await this.verifiedOriginalRangeCreate(tx, instance, eligible, requestId);
      if (!root || !await this.provenFailedRangeCreate(tx, instance, instance.lastJob, root)
        || !await this.rangeRetryAuthorized(tx, actorId)) throw new ConflictException('原环境仍需核验或当前作答已不可用。');
      const snapshot = root.topologySnapshot as unknown as ProvisionJobTopologySnapshot;
      return { ...snapshot, teachingRangeRetryOfJobId: instance.lastJob.id };
    }));
  }

  private async rangeRetryAuthorized(tx: Prisma.TransactionClient, actorId: string) {
    const grants = await new PlatformAccessService(this.db).grants(actorId, tx);
    return isPlatformAdmin(grants, actorId, false, 'enforce');
  }

  private async verifiedOriginalRangeCreate(tx: Prisma.TransactionClient, instance: BoundInstance,
    eligibility: LearnerEnvironmentTarget, requestId: string) {
    const range = rangeLaunchConfiguration(eligibility);
    if (!range || !verifiedOrigin(instance) || !instance.expiresAt || instance.expiresAt > eligibility.deadline) return null;
    const { source } = range;
    const binding = object(object(instance.resourceSummary).executionContext);
    if (instance.templateId !== source.templateId || instance.sourceTemplateVersionId !== source.versionId
      || instance.cloudProvider !== source.provider || binding.cloudAccountContextId !== source.cloudAccountContextId
      || binding.cloudAccountUid !== source.cloudAccountUid || binding.regionId !== source.regionId || binding.zoneId !== source.zoneId) return null;
    const operation = await tx.idempotentOperation.findFirst({ where: { cloudWorkspaceId: eligibility.workspaceId, actorUserId: eligibility.userId,
      toolName: 'learning_single_instance_launch', idempotencyKey: requestId, status: 'succeeded' }, select: { result: true } });
    const receipt = object(operation?.result);
    if (receipt.instanceId !== instance.id || typeof receipt.jobId !== 'string') return null;
    const original = await tx.provisionJob.findFirst({ where: { id: receipt.jobId, rangeInstanceId: instance.id,
      cloudWorkspaceId: eligibility.workspaceId, triggeredBy: instance.creatorUserId!, jobType: 'create' } });
    const snapshot = object(original?.topologySnapshot);
    if (!original || snapshot.operation !== 'create' || snapshot.teachingRangeLaunchRequestId !== requestId) return null;
    const version = await requirePublishedTaskTemplateSource(tx, eligibility.workspaceId, source);
    return snapshot.templateModulePath === version.modulePathOrRef
      && ['topologyGraph', 'topologySpec', 'scenarioTemplateSpec', 'compiledProvisionSpec', 'compiledSpec'].every(key =>
        isDeepStrictEqual(snapshot[key], version[key as keyof typeof version] ?? {})) ? original : null;
  }

  private async provenFailedRangeCreate(tx: Prisma.TransactionClient, instance: BoundInstance, previous: RangeJob, original: RangeJob) {
    const summary = object(instance.resourceSummary);
    if (original.status !== 'failed' || previous.status !== 'failed' || !previous.startedAt || !previous.finishedAt
      || previous.rangeInstanceId !== instance.id || previous.cloudWorkspaceId !== instance.cloudWorkspaceId
      || (previous.id !== original.id && previous.jobType !== 'retry') || instance.accessEntry || hasCreationEvidence(instance)
      || Object.keys(summary).some(key => !['mode', 'creationAttempted', 'executionContext', 'cloudReleaseDeadlines'].includes(key))) return false;
    const { teachingRangeRetryOfJobId, ...snapshot } = object(previous.topologySnapshot);
    if (!isDeepStrictEqual(snapshot, original.topologySnapshot)) return false;
    const binding = object(summary.executionContext);
    const steps = await tx.provisionJobStepLog.findMany({ where: { jobId: previous.id, cloudWorkspaceId: instance.cloudWorkspaceId,
      stepName: FAILED_CREATE_CLEANUP_PROOF_STEP, status: 'succeeded' }, select: { message: true } });
    return steps.some(({ message }) => {
      const proof = readFailedCreateCleanupProof(message);
      return proof?.rangeInstanceId === instance.id && proof.provisionJobId === previous.id
        && proof.claimStartedAt === previous.startedAt!.toISOString() && proof.cloudAccountContextId === binding.cloudAccountContextId
        && proof.cloudAccountUid === binding.cloudAccountUid && proof.regionId === binding.regionId;
    });
  }

  private async rangeSourceMatches(tx: Prisma.TransactionClient, instance: BoundInstance, eligibility: LearnerEnvironmentTarget, requestId: string) {
    const original = await this.verifiedOriginalRangeCreate(tx, instance, eligibility, requestId);
    const current = instance.lastJob;
    if (!original || !current) return false;
    if (current.id === original.id) return current.status === 'running';
    const { teachingRangeRetryOfJobId: previousId, ...snapshot } = object(current.topologySnapshot);
    if (current.jobType !== 'retry' || typeof previousId !== 'string' || previousId === current.id
      || current.rangeInstanceId !== instance.id || current.cloudWorkspaceId !== instance.cloudWorkspaceId
      || !isDeepStrictEqual(snapshot, original.topologySnapshot) || !await this.rangeRetryAuthorized(tx, current.triggeredBy)) return false;
    const previous = await tx.provisionJob.findFirst({ where: { id: previousId, cloudWorkspaceId: instance.cloudWorkspaceId,
      rangeInstanceId: instance.id, finishedAt: { lte: current.createdAt } } });
    return Boolean(previous && current.retryCount === previous.retryCount + 1 && await this.provenFailedRangeCreate(tx, instance, previous, original));
  }

  async stopUnneededCreate(job: ProvisionJobRecord, beforeRangeApply = false, beforeSingleApply = false) {
    if (!job.startedAt) return false;
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const id = job.rangeInstanceId;
      const observed = await tx.rangeInstance.findUnique({ where: { id }, include: instanceInclude });
      if (!observed || !canNoLongerCreate(observed, new Date())
        && !object(observed.singleInstanceConfig).teachingLaunchRequestId && !rangeLaunchRequest(observed)) return false;
      const lockJob = () => tx.$queryRaw`SELECT id FROM "ProvisionJob" WHERE id = ${job.id}
        AND "rangeInstanceId" = ${id} AND "cloudWorkspaceId" = ${job.cloudWorkspaceId} FOR UPDATE`;
      if (observed.instanceMode === 'single') await lockJob();
      await tx.$queryRaw`SELECT id FROM "RangeInstance" WHERE id = ${id} AND "cloudWorkspaceId" = ${job.cloudWorkspaceId} FOR UPDATE`;
      if (observed.instanceMode === 'range') await lockJob();
      const instance = await tx.rangeInstance.findUnique({ where: { id }, include: instanceInclude });
      const current = instance?.lastJob;
      const now = new Date();
      if (!instance || !await this.canNoLongerLaunch(tx, instance, now) || current?.id !== job.id || current.rangeInstanceId !== id
        || instance.cloudWorkspaceId !== job.cloudWorkspaceId || current.cloudWorkspaceId !== job.cloudWorkspaceId
        || current.jobType !== 'create' && current.jobType !== 'retry'
        || current.status !== 'running' || current.startedAt?.valueOf() !== job.startedAt!.valueOf()
        || !['pending_create', 'creating', 'running'].includes(instance.status)) return false;
      // The original executor checks durable state and apply markers on restart.
      if (object(instance.singleInstanceConfig).teachingLaunchRequestId && !beforeSingleApply
        && (instance.status !== 'pending_create' || hasCreationEvidence(instance) || instance.resourceSummary)) return false;
      const teachingRange = Boolean(rangeLaunchRequest(instance));
      if (teachingRange && !beforeRangeApply && (instance.status !== 'pending_create' || hasCreationEvidence(instance))) return false;
      const rangeWasOnlyPrepared = beforeRangeApply && instance.instanceMode === 'range' && instance.status === 'creating'
        && Object.keys(object(instance.resourceSummary)).every(key => ['mode', 'creationAttempted', 'executionContext'].includes(key));
      const teachingRangeWasOnlyPrepared = teachingRange && (instance.status === 'pending_create' || beforeRangeApply && instance.status === 'creating')
        && Object.keys(object(instance.resourceSummary)).every(key => ['mode', 'creationAttempted', 'executionContext', 'cloudReleaseDeadlines'].includes(key));
      const singleWasOnlyPrepared = beforeSingleApply && instance.instanceMode === 'single' && instance.status === 'creating'
        && !!object(instance.singleInstanceConfig).teachingLaunchRequestId
        && Object.keys(object(instance.resourceSummary)).every(key => ['mode', 'modulePath', 'workspaceDir', 'executionContext', 'cloudReleaseDeadlines'].includes(key));
      const noSubmission = current.jobType === 'create' && current.retryCount === 0 && !instance.accessEntry && !hasCreationEvidence(instance)
        && (instance.status === 'pending_create' && !instance.resourceSummary
          || rangeWasOnlyPrepared || teachingRangeWasOnlyPrepared || singleWasOnlyPrepared)
        && !await tx.provisionJob.count({ where: { rangeInstanceId: id, id: { not: job.id }, jobType: { in: ['create', 'retry'] } } });
      const error = noSubmission ? '题目环境或作答已不可用，未向云端提交创建。' : '题目环境或作答已不可用，原创建结果等待核验与回收。';
      await tx.provisionJob.update({ where: { id: job.id }, data: { status: noSubmission ? 'cancelled' : 'failed', finishedAt: now, errorSummary: error } });
      await tx.rangeInstance.update({ where: { id }, data: {
        status: noSubmission ? 'destroyed' : 'destroy_failed', errorSummary: noSubmission ? null : error,
        ...(noSubmission && (singleWasOnlyPrepared || teachingRangeWasOnlyPrepared) ? { resourceSummary: Prisma.DbNull } : {}),
      } });
      return true;
    }));
  }

  private retryCount(instance: BoundInstance, now: Date, previous: RangeJob | null) {
    if (instance.status === 'running') return 0;
    const config = object(instance.singleInstanceConfig);
    const learnerOpenTofu = instance.instanceMode === 'single' && config.executionBackend === 'opentofu' && Boolean(config.teachingLaunchRequestId);
    if (['creating', 'create_failed', 'destroy_failed'].includes(instance.status)
      && instance.lastJob && (isCreate(instance.lastJob) || instance.lastJob.jobType === 'refresh_status')
      && (hasCreationEvidence(instance) || learnerOpenTofu || rangeLaunchRequest(instance))) return 0;
    if (instance.status !== 'destroy_failed') return null;
    const binding = object(instance.instanceMode === 'single' ? instance.singleInstanceConfig : object(instance.resourceSummary).executionContext);
    if (!binding.cloudAccountContextId || !binding.cloudAccountUid || !binding.regionId) return null;
    if (instance.instanceMode === 'range' && previous?.jobType === 'update' && previous.status === 'failed'
      && object(previous.topologySnapshot).operation === 'update' && hasCreationEvidence(instance)) return 0;
    // The closed attempt authorizes cleanup even when the learner submitted the original destroy.
    return transientDestroyRetryCount(previous, now);
  }
}
