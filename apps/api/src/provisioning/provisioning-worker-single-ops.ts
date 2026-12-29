import { ConflictException } from '@nestjs/common';
import type { ProvisionJobRecord, RangeInstanceRecord } from '../admin/admin-record.types';
import type { InstanceExpiryService } from '../admin/instance-expiry.service';
import type { InstancePowerService } from '../admin/instance-power.service';
import type { PlatformPortMappingService } from '../admin/platform-port-mapping.service';
import type { RangeNodeResetService } from '../admin/range-node-reset.service';
import { ResourceAlertReclaimer } from '../admin/resource-alert-reclaimer';
import type { SingleInstanceBatchExecutionService } from '../admin/single-instance-batch-execution.service';
import type { SingleInstanceOpenTofuBatchLease, SingleInstanceOpenTofuExecutionService } from '../admin/single-instance-opentofu-execution.service';
import { listSingleInstanceBatchesWithInstancesQuery } from '../database/admin-queries';
import { rangeInstanceUpdateData, type AdminTransactionsService } from '../database/admin-transactions.service';
import type { PrismaService } from '../database/prisma.service';
import { adaptivePollDelayMs, runWithBoundedConcurrency } from './provision-perf.utils';
import type { RangeProvisionStepReporter } from './provisioning.types';
import type { TeachingEnvironmentClosureService } from './teaching-environment-closure.service';

const SINGLE_INSTANCE_REFRESH_SCHEDULE_MS = [500, 2_000] as const;
const WORKER_BATCH_CLAIM_CONCURRENCY = 8;
const WORKER_PREPARE_CONCURRENCY = 4;

export type SingleInstanceJobInput = {
  job: ProvisionJobRecord;
  instance: RangeInstanceRecord;
  effectiveJobType: 'create' | 'update' | 'destroy' | 'refresh_status';
  reportStep: RangeProvisionStepReporter;
  batchLease?: SingleInstanceOpenTofuBatchLease;
};

export type SingleInstanceExecutionItem = {
  instance: RangeInstanceRecord;
  job: ProvisionJobRecord;
};

export type WorkerControlContext = {
  prisma: PrismaService;
  adminTx: AdminTransactionsService;
  singleInstanceBatchExecutionService: SingleInstanceBatchExecutionService;
  singleInstanceOpenTofuExecutionService: SingleInstanceOpenTofuExecutionService;
  instanceExpiry?: InstanceExpiryService;
  instancePower?: InstancePowerService;
  nodeReset?: RangeNodeResetService;
  resourceAlertReclaimer?: ResourceAlertReclaimer;
  teachingClosures?: TeachingEnvironmentClosureService;
  portMappings?: PlatformPortMappingService;
  ownsClaim: (job: ProvisionJobRecord, mode?: RangeInstanceRecord['instanceMode']) => Promise<boolean>;
  updateRangeForClaim: (job: ProvisionJobRecord, input: Record<string, unknown>) => Promise<RangeInstanceRecord>;
  runWorkerStep: (reportStep: RangeProvisionStepReporter, stepName: string, action: () => Promise<void>) => Promise<void>;
  finalizeDispatchedOperation: (job: ProvisionJobRecord, status?: 'succeeded' | 'failed', errorCode?: string | null) => Promise<void>;
  startHeartbeat: (jobs: ProvisionJobRecord[], mode: RangeInstanceRecord['instanceMode'], controller?: AbortController) => NodeJS.Timeout;
  resolveEffectiveJobType: (job: ProvisionJobRecord, instance: RangeInstanceRecord) => 'create' | 'update' | 'destroy' | 'refresh_status';
};

export function needsSingleInstancePublicIpRefresh(instance: RangeInstanceRecord | null): boolean {
  return Boolean(
    instance && instance.instanceMode === 'single' && (instance.status === 'creating' || instance.status === 'running') &&
      ['ecs-native', 'opentofu'].includes(instance.resourceSummary?.mode ?? '') &&
      instance.resourceSummary?.hostIds && (instance.status === 'creating' || !instance.accessEntry?.publicIp),
  );
}

export async function runChangeExpiryJob(ctx: WorkerControlContext, job: ProvisionJobRecord, instance: RangeInstanceRecord, signal?: AbortSignal): Promise<void> {
  const assertClaim = async () => {
    signal?.throwIfAborted();
    if (!(await ctx.ownsClaim(job, instance.instanceMode))) throw new Error('EXPIRY_CLAIM_LOST');
  };
  try {
    if (!ctx.instanceExpiry) throw new Error('EXPIRY_EXECUTOR_UNAVAILABLE');
    await ctx.instanceExpiry.execute(job, assertClaim);
  } catch (error) {
    await assertClaim();
    if (ctx.instanceExpiry) await ctx.instanceExpiry.fail(job, error);
    else await ctx.prisma.provisionJob.update({ where: { id: job.id }, data: { status: 'failed', finishedAt: new Date(), errorSummary: '回收时间执行器不可用，未修改云端时间。' } });
  }
  await ctx.finalizeDispatchedOperation(job);
}

export async function runPowerJob(ctx: WorkerControlContext, job: ProvisionJobRecord, instance: RangeInstanceRecord, signal?: AbortSignal): Promise<void> {
  const assertPowerClaim = async () => {
    signal?.throwIfAborted();
    if (!(await ctx.ownsClaim(job, instance.instanceMode))) throw new Error('POWER_CLAIM_LOST');
    const current = (await ctx.prisma.rangeInstance.findUnique({ where: { id: job.rangeInstanceId } })) as unknown as RangeInstanceRecord | null;
    if (!current || current.lastJobId !== job.id || current.status !== 'running' || current.powerControl?.jobId !== job.id) {
      throw new Error('POWER_SOURCE_CHANGED');
    }
  };
  try {
    if (!ctx.instancePower) throw new Error('POWER_EXECUTOR_UNAVAILABLE');
    await ctx.instancePower.execute(job, assertPowerClaim, job.topologySnapshot?.powerObserveOnly === true);
  } catch (error) {
    if (ctx.instancePower) {
      await ctx.instancePower.fail(job, error, async () => {
        if (!(await ctx.ownsClaim(job, instance.instanceMode))) throw new Error('POWER_CLAIM_LOST');
      });
    } else {
      await ctx.prisma.provisionJob.update({ where: { id: job.id }, data: { status: 'failed', finishedAt: new Date(), errorSummary: '节省停机执行器不可用，未执行任何云端电源操作。' } });
    }
  }
  await ctx.finalizeDispatchedOperation(job);
}

export async function runNodeResetJob(ctx: WorkerControlContext, job: ProvisionJobRecord, instance: RangeInstanceRecord, signal?: AbortSignal): Promise<void> {
  try {
    if (!ctx.nodeReset || instance.instanceMode !== 'range') throw new Error('Node reset executor is unavailable');
    await ctx.nodeReset.execute(job, async () => {
      signal?.throwIfAborted();
      if (!(await ctx.ownsClaim(job, instance.instanceMode))) throw new Error('Node reset claim was lost');
    });
    if (!(await ctx.ownsClaim(job, instance.instanceMode))) return;
    await ctx.updateRangeForClaim(job, { errorSummary: null });
    if (await ctx.adminTx.updateRangeProvisionJob(job.id, job.startedAt!, { status: 'succeeded', finishedAt: new Date(), errorSummary: null })) {
      await ctx.finalizeDispatchedOperation(job, 'succeeded');
    }
  } catch (error) {
    if (!(await ctx.ownsClaim(job, instance.instanceMode))) return;
    const message = error instanceof ConflictException ? error.message : '节点重置未完成或结果待核验；不会重建实例或自动再次恢复系统盘。';
    await ctx.updateRangeForClaim(job, { errorSummary: message });
    if (await ctx.adminTx.updateRangeProvisionJob(job.id, job.startedAt!, { status: 'failed', finishedAt: new Date(), errorSummary: message })) {
      await ctx.finalizeDispatchedOperation(job, 'failed', 'NODE_RESET_FAILED');
    }
  }
}

export async function runResourceAlertReclaimerJob(
  ctx: WorkerControlContext, job: ProvisionJobRecord, instance: RangeInstanceRecord,
  effectiveJobType: string, reportStep: RangeProvisionStepReporter,
  batchLease?: SingleInstanceOpenTofuBatchLease, signal?: AbortSignal,
): Promise<void> {
  if (effectiveJobType !== 'destroy' || !ctx.resourceAlertReclaimer) throw new Error('Confirmed inventory cleanup executor is unavailable');
  const assertCurrent = async () => {
    signal?.throwIfAborted();
    await batchLease?.assertCurrent();
    if (!(await ctx.ownsClaim(job, instance.instanceMode))) throw new Error('Confirmed cleanup claim was lost');
  };
  if (instance.instanceMode === 'range') await ctx.updateRangeForClaim(job, { status: 'destroying' });
  else if (!(await ctx.adminTx.commitSingleInstanceClaim(job, { status: 'destroying' }))) return;
  await ctx.runWorkerStep(reportStep, 'verify_destroy', async () => { await ctx.resourceAlertReclaimer!.execute(job, instance, assertCurrent); });
  await assertCurrent();
  if (instance.cloudProvider === 'openstack' && instance.cloudWorkspaceId && ctx.portMappings) {
    await ctx.portMappings.releaseAllMappingsForResourceId(instance.cloudWorkspaceId, instance.id).catch(() => undefined);
  }
  const summary = instance.resourceSummary?.executionContext
    ? {
        mode: 'opentofu' as const,
        creationAttempted: false,
        cloudReleaseDeadlines: instance.resourceSummary.cloudReleaseDeadlines,
        executionContext: instance.resourceSummary.executionContext,
      }
    : null;
  if (instance.instanceMode === 'range') {
    await ctx.updateRangeForClaim(job, { status: 'destroyed', resourceSummary: summary, accessEntry: null, errorSummary: null });
    if (!(await ctx.adminTx.updateRangeProvisionJob(job.id, job.startedAt!, { status: 'succeeded', finishedAt: new Date(), errorSummary: null }))) return;
  } else if (
    !(await ctx.adminTx.commitSingleInstanceClaim(
      job,
      {
        status: 'destroyed', resourceSummary: summary, accessEntry: null, errorSummary: null,
        singleInstanceConfig: instance.singleInstanceConfig ? { ...instance.singleInstanceConfig, opentofuCreateJobId: null } : null,
      },
      { status: 'succeeded', finishedAt: new Date(), errorSummary: null },
    ))
  ) return;
  await ctx.finalizeDispatchedOperation(job, 'succeeded');
}

export async function dispatchClaimedSingleJob(
  ctx: WorkerControlContext, job: ProvisionJobRecord, instance: RangeInstanceRecord,
  effectiveJobType: 'create' | 'update' | 'destroy' | 'refresh_status',
  reportStep: RangeProvisionStepReporter, batchLease?: SingleInstanceOpenTofuBatchLease,
): Promise<void> {
  const current = await ctx.adminTx.withSingleInstanceControlLock(async () => {
    let latest = (await ctx.prisma.rangeInstance.findUnique({ where: { id: instance.id } })) as unknown as RangeInstanceRecord | null;
    if (latest && !latest.lastJobId) {
      const jobs = await ctx.prisma.provisionJob.findMany({
        where: { rangeInstanceId: instance.id },
        orderBy: { createdAt: 'desc' },
      });
      const active = jobs.filter((v) => ['pending', 'running'].includes(v.status));
      if (active.length === 1 && active[0].id === job.id) {
        latest = (await ctx.prisma.rangeInstance.update({ where: { id: instance.id }, data: rangeInstanceUpdateData({ lastJobId: job.id }) })) as unknown as RangeInstanceRecord;
      }
    }
    return latest;
  });
  if (
    !current ||
    current.lastJobId !== job.id ||
    !(await ctx.ownsClaim(job, instance.instanceMode)) ||
    (['destroyed', 'create_failed'].includes(current.status) && job.jobType !== 'retry')
  ) {
    if (await ctx.ownsClaim(job, instance.instanceMode)) {
      await ctx.prisma.provisionJob.update({ where: { id: job.id }, data: { status: 'failed', finishedAt: new Date(), errorSummary: 'Superseded single-instance job' } });
    }
    return;
  }
  await processSingleInstanceJob(ctx, { job, instance: current, effectiveJobType, reportStep, batchLease });
}

async function processSingleInstanceJob(ctx: WorkerControlContext, input: SingleInstanceJobInput): Promise<void> {
  if (!input.instance.singleInstanceConfig) throw new Error('Single instance config missing');
  if (input.effectiveJobType === 'update') throw new Error('Single instance update jobs are not supported');
  const items = await collectSingleInstanceExecutionItems(ctx, input);
  const heartbeat = ctx.startHeartbeat(items.filter((i) => i.job.id !== input.job.id).map((i) => i.job), 'single');
  try {
    await executeClaimedSingleInstanceJob(ctx, input, items);
  } finally {
    clearInterval(heartbeat);
    for (const item of items) {
      const completed = (await ctx.prisma.provisionJob.findUnique({ where: { id: item.job.id } })) as unknown as ProvisionJobRecord | null;
      if (completed && (completed.status === 'succeeded' || completed.status === 'failed')) {
        await ctx.finalizeDispatchedOperation(completed, completed.status, completed.status === 'failed' ? 'PROVISIONING_FAILED' : null);
      }
    }
  }
}

async function executeClaimedSingleInstanceJob(ctx: WorkerControlContext, input: SingleInstanceJobInput, items: SingleInstanceExecutionItem[]): Promise<void> {
  if (input.effectiveJobType === 'refresh_status') {
    const item = items[0];
    if (!item) throw new Error('Single instance refresh job is missing its target item');
    await ctx.singleInstanceBatchExecutionService.refreshSingleInstanceAccessEntry(item);
    const refreshed = (await ctx.prisma.rangeInstance.findUnique({ where: { id: item.instance.id } })) as unknown as RangeInstanceRecord | null;
    if (needsSingleInstancePublicIpRefresh(refreshed)) await queueSingleInstanceRefresh(ctx, item);
    return;
  }

  if (input.effectiveJobType === 'create') {
    const hasLearnerLaunch = items.some((i) => i.instance.singleInstanceConfig?.teachingLaunchRequestId);
    const closures = ctx.teachingClosures;
    if (hasLearnerLaunch && (!closures || input.instance.singleInstanceConfig?.executionBackend !== 'opentofu')) {
      throw new Error('Teaching environment provisioning requires expiry and source verification');
    }
    const allowed: SingleInstanceExecutionItem[] = [];
    for (const item of items) {
      if (item.instance.teachingAttemptId && (await closures?.stopUnneededCreate(item.job))) {
        await ctx.finalizeDispatchedOperation(item.job, 'failed', 'TEACHING_ATTEMPT_CLOSED');
      } else allowed.push(item);
    }
    if (!allowed.length) return;
    await ctx.runWorkerStep(input.reportStep, 'prepare', async () => {
      await runWithBoundedConcurrency(allowed, WORKER_PREPARE_CONCURRENCY, async (item) => {
        await ctx.adminTx.commitSingleInstanceClaim(item.job, { status: 'creating', errorSummary: null });
      });
    });

    if (input.instance.singleInstanceConfig?.executionBackend === 'opentofu') {
      if (!input.batchLease) throw new Error('OpenTofu single-instance execution requires its batch lease');
      const beforeCreate = hasLearnerLaunch && closures
        ? async (item: SingleInstanceExecutionItem) => {
            if (!item.instance.singleInstanceConfig?.teachingLaunchRequestId || !(await closures.stopUnneededCreate(item.job, false, true))) return true;
            await ctx.finalizeDispatchedOperation(item.job, 'failed', 'TEACHING_LAUNCH_NOT_ALLOWED');
            return false;
          }
        : undefined;
      await ctx.singleInstanceOpenTofuExecutionService.executeCreateBatch(allowed, input.batchLease, beforeCreate);
    } else {
      await ctx.singleInstanceBatchExecutionService.executeCreateBatch(allowed);
    }

    const refreshed = await Promise.all(
      allowed.map(
        (i) => ctx.prisma.rangeInstance.findUnique({ where: { id: i.instance.id } }) as unknown as Promise<RangeInstanceRecord | null>,
      ),
    );
    for (const [index, item] of allowed.entries()) {
      if (needsSingleInstancePublicIpRefresh(refreshed[index] ?? null)) await queueSingleInstanceRefresh(ctx, item, 0);
    }
    return;
  }

  await ctx.runWorkerStep(input.reportStep, 'prepare', async () => {
    await runWithBoundedConcurrency(items, WORKER_PREPARE_CONCURRENCY, async (item) => {
      await ctx.adminTx.commitSingleInstanceClaim(item.job, { status: 'destroying', errorSummary: null });
    });
  });
  if (input.instance.singleInstanceConfig?.executionBackend === 'opentofu') {
    if (!input.batchLease) throw new Error('OpenTofu single-instance execution requires its batch lease');
    await ctx.singleInstanceOpenTofuExecutionService.executeDestroyBatch(items, input.batchLease);
  } else {
    await ctx.singleInstanceBatchExecutionService.executeDestroyBatch(items);
  }
}

async function queueSingleInstanceRefresh(
  ctx: WorkerControlContext,
  item: SingleInstanceExecutionItem,
  attempt = item.job.jobType === 'refresh_status' ? Math.max(1, item.job.retryCount + 1) : 0,
): Promise<void> {
  await ctx.adminTx.withSingleInstanceControlLock(async () => {
    const current = (await ctx.prisma.rangeInstance.findUnique({ where: { id: item.instance.id } })) as unknown as RangeInstanceRecord | null;
    if (!needsSingleInstancePublicIpRefresh(current) || current?.lastJobId !== item.job.id || (current.expiresAt && current.expiresAt <= new Date())
      || (current.teachingAttemptId && (await ctx.teachingClosures?.isRequested(current.teachingAttemptId)))) return;
    const previous = (await ctx.prisma.provisionJob.findUnique({ where: { id: item.job.id } })) as unknown as ProvisionJobRecord | null;
    if (!previous || !['succeeded', 'failed'].includes(previous.status)) return;
    const job = await ctx.prisma.provisionJob.create({
      data: {
        rangeInstanceId: item.instance.id, jobType: 'refresh_status', triggeredBy: item.job.triggeredBy,
        retryCount: attempt, availableAt: new Date(Date.now() + adaptivePollDelayMs(attempt, SINGLE_INSTANCE_REFRESH_SCHEDULE_MS)),
      },
    });
    await ctx.prisma.rangeInstance.update({ where: { id: item.instance.id }, data: rangeInstanceUpdateData({ lastJobId: job.id }) });
  });
}

async function collectSingleInstanceExecutionItems(
  ctx: WorkerControlContext,
  input: { job: ProvisionJobRecord; instance: RangeInstanceRecord; effectiveJobType: 'create' | 'update' | 'destroy' | 'refresh_status' },
): Promise<SingleInstanceExecutionItem[]> {
  const batchId = input.instance.singleInstanceBatchId;
  const currentItem = { instance: input.instance, job: input.job };
  if (!batchId || input.job.jobType === 'retry' || input.job.jobType === 'refresh_status' || input.effectiveJobType === 'refresh_status') return [currentItem];
  const [group] = await listSingleInstanceBatchesWithInstancesQuery(ctx.prisma, batchId);
  if (!group) return [currentItem];

  const targetStatus = input.effectiveJobType === 'create' ? 'pending_create' : 'pending_destroy';
  const keyOf = (c: RangeInstanceRecord['singleInstanceConfig']) =>
    JSON.stringify([c?.cloudAccountUid, c?.cloudAccountContextId, c?.regionId, c?.networkProfileId, c?.executionBackend]);
  const expectedKey = keyOf(input.instance.singleInstanceConfig);
  const allowOpenTofuCreateSibling =
    input.instance.singleInstanceConfig?.executionBackend === 'opentofu' && input.effectiveJobType === 'create';
  const candidateInstances = group.instances.filter(
    (inst) =>
      (inst.status === targetStatus || (allowOpenTofuCreateSibling && ['creating', 'running'].includes(inst.status))) &&
      inst.ownerUserId === input.instance.ownerUserId &&
      inst.cloudWorkspaceId === input.instance.cloudWorkspaceId &&
      keyOf(inst.singleInstanceConfig) === expectedKey,
  );
  const candidateJobs = await Promise.all(
    candidateInstances.map((inst) =>
      inst.lastJobId
        ? (ctx.prisma.provisionJob.findUnique({ where: { id: inst.lastJobId } }) as unknown as Promise<ProvisionJobRecord | null>)
        : Promise.resolve(null),
    ),
  );
  const jobsById = new Map(candidateJobs.filter((j): j is ProvisionJobRecord => Boolean(j)).map((j) => [j.id, j]));

  const siblingsToClaim = candidateInstances.flatMap((inst) => {
    const job = inst.lastJobId ? jobsById.get(inst.lastJobId) : null;
    return !job || ResourceAlertReclaimer.handles(job) || job.cloudWorkspaceId !== inst.cloudWorkspaceId || job.rangeInstanceId !== inst.id
      || job.status !== 'pending' || ctx.resolveEffectiveJobType(job, inst) !== input.effectiveJobType || inst.id === input.instance.id || job.id === input.job.id
      ? []
      : [{ instance: inst, job }];
  });

  const itemsByInstanceId = new Map<string, SingleInstanceExecutionItem>([[currentItem.instance.id, currentItem]]);
  const claimedSiblings = await runWithBoundedConcurrency(siblingsToClaim, WORKER_BATCH_CLAIM_CONCURRENCY, async (item) => ({
    item, claimedJob: await ctx.adminTx.claimProvisionJob(item.job.id, new Date()),
  }));
  for (const { item, claimedJob } of claimedSiblings) if (claimedJob) itemsByInstanceId.set(item.instance.id, { ...item, job: claimedJob });
  return Array.from(itemsByInstanceId.values());
}

export async function processExpiredInstanceLifecycle(params: {
  prisma: PrismaService; adminTx: AdminTransactionsService; failedTaskRetryAfter: Map<string, number>;
  logError: (message: string) => void; instance: RangeInstanceRecord; now: Date;
}): Promise<void> {
  const { prisma, adminTx, instance, now } = params;
  if (instance.status === 'destroy_failed' && instance.expiresAt && instance.expiresAt <= now) {
    const previous = instance.lastJobId ? ((await prisma.provisionJob.findUnique({ where: { id: instance.lastJobId } })) as unknown as ProvisionJobRecord | null) : null;
    const binding = instance.instanceMode === 'single' ? instance.singleInstanceConfig : instance.resourceSummary?.executionContext;
    const error = previous?.errorSummary ?? '';
    const transient = /timeout|timed out|temporar|throttl|RequestLimit|InternalError|ECONN|ETIMEDOUT|status 50[0-9]|NETWORK_OR_TIMEOUT/i.test(error)
      && !/unverified|ownership|identity|binding|recovery|required state|unknown|unauthor|forbidden|credential/i.test(error);
    if (!previous || previous.rangeInstanceId !== instance.id || previous.status !== 'failed' || previous.jobType !== 'destroy'
      || previous.triggeredBy !== 'system:auto-expire' || !previous.finishedAt || previous.retryCount >= 3 || !transient
      || !binding?.cloudAccountContextId || !binding.cloudAccountUid || !binding.regionId) {
      const key = `expiry-warning:${instance.id}`;
      if ((params.failedTaskRetryAfter.get(key) ?? 0) <= now.getTime()) {
        params.logError(`Expired instance ${instance.id} still needs verified cleanup; automatic retry is not safe or its retry budget is exhausted.`);
        params.failedTaskRetryAfter.set(key, now.getTime() + 5 * 60_000);
      }
      return;
    }
    if (now.getTime() < previous.finishedAt.getTime() + 60_000 * 2 ** previous.retryCount) return;
    if (instance.instanceMode === 'single') {
      await adminTx.queueExpiredSingleInstanceDestroy({ rangeInstanceId: instance.id, now });
      return;
    }
    const current = (await prisma.rangeInstance.findUnique({ where: { id: instance.id } })) as unknown as RangeInstanceRecord | null;
    if (!current || current.status !== 'destroy_failed' || current.lastJobId !== previous.id || current.instanceMode !== 'range') return;
    await adminTx.queueRangeInstanceJob({
      rangeInstanceId: current.id, jobType: 'destroy', triggeredBy: 'system:auto-expire', retryCount: previous.retryCount + 1,
      expectedStatus: 'destroy_failed', expectedOwnerUserId: current.ownerUserId, nextStatus: 'pending_destroy',
    });
    return;
  }
  if (instance.instanceMode === 'single' && instance.expiresAt && instance.expiresAt <= now && ['running', 'creating'].includes(instance.status)) {
    await adminTx.queueExpiredSingleInstanceDestroy({ rangeInstanceId: instance.id, now });
    return;
  }
  if (instance.status !== 'running' || !instance.expiresAt || instance.expiresAt > now) return;
  if (instance.instanceMode === 'range') {
    await adminTx.queueRangeInstanceJob({
      rangeInstanceId: instance.id, jobType: 'destroy', triggeredBy: 'system:auto-expire',
      expectedStatus: instance.status, expectedOwnerUserId: instance.ownerUserId, expectedUpdatedAt: instance.updatedAt, nextStatus: 'pending_destroy',
    });
    return;
  }
  const job = await prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'destroy', triggeredBy: 'system:auto-expire' } });
  await prisma.rangeInstance.update({ where: { id: instance.id }, data: rangeInstanceUpdateData({ status: 'pending_destroy', lastJobId: job.id }) });
}
