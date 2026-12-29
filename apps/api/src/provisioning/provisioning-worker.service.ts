import { BadRequestException, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { ProvisionJobRecord, RangeInstanceRecord, RangeResourceSummary, UpdateRangeInstanceInput } from '../admin/admin-record.types';
import type { AttachedDiskInventory } from '../admin/instance-disk-inventory';
import { InstanceExpiryService } from '../admin/instance-expiry.service';
import { isPowerJob } from '../admin/instance-power-types';
import { InstancePowerService } from '../admin/instance-power.service';
import { PlatformPortMappingService } from '../admin/platform-port-mapping.service';
import { RangeDnsVerificationService } from '../admin/range-dns-verification.service';
import { RangeNodeResetService } from '../admin/range-node-reset.service';
import { ResourceAlertReclaimer } from '../admin/resource-alert-reclaimer';
import { ResourceAlertsService } from '../admin/resource-alerts.service';
import { SingleInstanceBatchExecutionService } from '../admin/single-instance-batch-execution.service';
import { SingleInstanceOpenTofuExecutionService, type SingleInstanceOpenTofuBatchLease } from '../admin/single-instance-opentofu-execution.service';
import { SystemConfigService, type SystemCloudAccountContext } from '../admin/system-config.service';
import { listExecutionCloudWorkspaces, runInExecutionCloudWorkspace } from '../auth/background-cloud-workspace';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { appendOperationAuditEventQuery, listPendingProvisionJobsQuery } from '../database/admin-queries';
import {
  AdminTransactionsService, rangeInstanceUpdateData, SCHEDULING_INSTANCE_SELECT,
  toIdempotentOperationRecord, toOperationAuditEventRecord, toOperationJson,
} from '../database/admin-transactions.service';
import { PrismaService } from '../database/prisma.service';
import { AliyunEcsResourceClient, AliyunResourceRequestError, PlatformResourceReconciliationService } from './platform-resource-reconciliation.service';
import { ProvisionQueueWakeup } from './provision-queue-wakeup';
import { executeRangeCreateJob, resolveReplayCreateApproval } from './provisioning-worker-range-create';
import {
  captureRangeResources, cleanupFailedRangeCreate, persistRangeCreationReceipt, processRangeDestroyJob,
  processRangeInstanceUpdateJob, recordRangeApplyStart, resolveRangeAccountContext, type RangeWorkerContext,
} from './provisioning-worker-range-ops';
import {
  dispatchClaimedSingleJob, processExpiredInstanceLifecycle, runChangeExpiryJob, runNodeResetJob,
  runPowerJob, runResourceAlertReclaimerJob, type WorkerControlContext,
} from './provisioning-worker-single-ops';
import {
  findOpenStackResidualResources, findResidualCloudResources, performAliyunVerificationRpc,
  readOpenStackAttachedDiskInventory, verifyAlibabaUnknownApplyAbsent, verifyDestroyCompletion,
  type AliyunRpcRequestInput, type DestroyRuntimeConfig,
} from './provisioning-worker-verification';
import {
  RANGE_PROVISIONER, type RangeProvisionDestroyInput, type RangeProvisionStepEvent,
  type RangeProvisionStepReporter, type RangeProvisioner, type RangeResourceCreatedEvent, type ResolvedProvisioningRuntimeConfig,
} from './provisioning.types';
import { TeachingEnvironmentClosureService } from './teaching-environment-closure.service';

export { resolveReplayCreateApproval };

const DEFAULT_WORKER_POLL_INTERVAL_MS = 1_000;
const DEFAULT_WORKER_RANGE_CONCURRENCY = 10;
const DEFAULT_OPENSTACK_MAX_CONCURRENT_PROVISION_JOBS = 4;
const DEFAULT_INTERRUPTED_JOB_STALE_AFTER_MS = 5 * 60 * 1_000;
const DEFAULT_PLATFORM_RESOURCE_RECONCILIATION_INTERVAL_MS = 60 * 60 * 1_000;

type ReconciliationAccountContextRunner = {
  listWorkspaceAccountContextIds(): Promise<string[]>;
  runInAccountContext<T>(contextId: string, work: () => Promise<T>): Promise<T>;
};

@Injectable()
export class ProvisioningWorkerService {
  private readonly logger = new Logger(ProvisioningWorkerService.name);
  private readonly activeSingleBatchIds = new Set<string>();
  private readonly activeRangeInstanceIds = new Set<string>();
  private readonly activeOpenStackWorkspaceJobs = new Map<string, number>();
  private readonly activeTasks = new Set<Promise<void>>();
  private readonly failedTaskRetryAfter = new Map<string, number>();
  private readonly rangeConcurrency = readWorkerConcurrency('PROVISIONING_WORKER_RANGE_CONCURRENCY', DEFAULT_WORKER_RANGE_CONCURRENCY);
  private readonly singleBatchConcurrency = readWorkerConcurrency('PROVISIONING_WORKER_SINGLE_BATCH_CONCURRENCY', 3);
  private readonly openStackWorkspaceConcurrency = readWorkerConcurrency('OPENSTACK_MAX_CONCURRENT_PROVISION_JOBS', DEFAULT_OPENSTACK_MAX_CONCURRENT_PROVISION_JOBS);
  private readonly singleInstanceBatchExecutionService: SingleInstanceBatchExecutionService;
  private readonly singleInstanceOpenTofuExecutionService: SingleInstanceOpenTofuExecutionService;
  private readonly platformResourceReconciliationService: PlatformResourceReconciliationService;
  private nextResourceReconciliationAt = 0;
  private resourceReconciliationTask: Promise<void> | null = null;
  private teachingCloseCursor?: string;
  private queueWakeup?: ProvisionQueueWakeup;
  private readonly adminTx: AdminTransactionsService;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(RANGE_PROVISIONER) private readonly rangeProvisioner: RangeProvisioner,
    private readonly systemConfigService: SystemConfigService,
    singleInstanceBatchExecutionService?: SingleInstanceBatchExecutionService,
    platformResourceReconciliationService?: PlatformResourceReconciliationService,
    @Optional() singleInstanceOpenTofuExecutionService?: SingleInstanceOpenTofuExecutionService,
    @Optional() private readonly dnsVerification?: RangeDnsVerificationService,
    @Optional() private readonly resourceAlerts?: ResourceAlertsService,
    @Optional() private readonly resourceAlertReclaimer?: ResourceAlertReclaimer,
    @Optional() private readonly nodeReset?: RangeNodeResetService,
    @Optional() private readonly instancePower?: InstancePowerService,
    @Optional() private readonly instanceExpiry?: InstanceExpiryService,
    @Optional() private readonly teachingClosures?: TeachingEnvironmentClosureService,
    @Optional() private readonly portMappings?: PlatformPortMappingService,
    @Optional() adminTx?: AdminTransactionsService,
  ) {
    this.adminTx = adminTx ?? new AdminTransactionsService(prisma);
    this.singleInstanceBatchExecutionService =
      singleInstanceBatchExecutionService ?? new SingleInstanceBatchExecutionService(this.prisma, this.systemConfigService, this.portMappings, this.adminTx);
    this.singleInstanceOpenTofuExecutionService =
      singleInstanceOpenTofuExecutionService ??
      new SingleInstanceOpenTofuExecutionService(
        this.prisma,
        this.systemConfigService,
        this.singleInstanceBatchExecutionService,
        { portMappings: this.portMappings, adminTx: this.adminTx },
      );
    this.platformResourceReconciliationService =
      platformResourceReconciliationService ?? new PlatformResourceReconciliationService(this.prisma, new AliyunEcsResourceClient(this.systemConfigService));
  }

  private createRangeContext(): RangeWorkerContext {
    return {
      prisma: this.prisma, adminTx: this.adminTx, rangeProvisioner: this.rangeProvisioner,
      systemConfigService: this.systemConfigService, teachingClosures: this.teachingClosures,
      portMappings: this.portMappings, logger: this.logger,
      ownsClaim: (job, mode) => this.ownsProvisionJobClaim(job, mode),
      updateRangeForClaim: (job, input) => this.updateRangeForClaim(job, input),
      runWorkerStep: (reportStep, stepName, action) => this.runWorkerStep(reportStep, stepName, action),
      finalizeDispatchedOperation: (job, status, errorCode) => this.finalizeDispatchedOperation(job, status, errorCode),
      startHeartbeat: (jobs, mode, controller) => this.startProvisionJobHeartbeat(jobs, mode, controller),
      resolveAccountContext: () => this.resolveAccountContext(),
      resolveEffectiveJobType: (job, instance) => this.resolveEffectiveJobType(job, instance),
      rpc: (input) => this.performAliyunRpcRequest(input),
      readOpenStackDisks: (context, instanceId) => this.readOpenStackAttachedDiskInventory(context, instanceId),
      findResidual: (summary, config, rangeId) => this.findResidualCloudResources(summary, config, rangeId),
      verifyDestroy: (instance, config) => this.verifyDestroyCompletion(instance, config),
      verifyAlibabaAbsent: (instance, job, account, intent, signal) => this.verifyAlibabaUnknownApplyAbsent(instance, job, account, intent, signal),
    };
  }

  dispatch(jobId: string) {
    void this.dispatchSingleInstanceJob(jobId).catch(() => this.logger.error('Provision job dispatch failed; pending jobs remain available to the worker.'));
  }

  async runLoop(): Promise<void> {
    const wakeup = (this.queueWakeup = new ProvisionQueueWakeup());
    const interval = readPositiveEnvMs('PROVISIONING_WORKER_POLL_INTERVAL_MS', DEFAULT_WORKER_POLL_INTERVAL_MS);
    const maintenanceInterval = readPositiveEnvMs('PROVISIONING_WORKER_MAINTENANCE_INTERVAL_MS', interval);
    let nextMaintenance = 0;
    wakeup.listen(process.env.DATABASE_URL, () => this.logger.warn('作业通知连接不可用，继续定时扫描待执行作业。'));
    try {
      while (this.queueWakeup === wakeup) {
        let started = await this.startEligiblePendingJobs();
        const now = new Date();
        if (now.getTime() >= nextMaintenance) {
          const recovered = await this.recoverInterruptedJobs(now);
          await this.processTeachingEnvironmentClosures(now).catch(() => this.logger.error('教学环境回收检查暂未完成，原结束意图保留。'));
          await this.processExpiredInstances(now);
          await this.instancePower?.processSchedules(now).catch(() => this.logger.error('预约停机检查未完成，原预约记录保留。'));
          this.reconcilePlatformResourcesIfDue(now);
          nextMaintenance = Date.now() + maintenanceInterval;
          if (!started && recovered > 0) started = await this.startEligiblePendingJobs();
        }
        if (!started && this.queueWakeup === wakeup) {
          await wakeup.wait(Math.max(0, Math.min(interval, nextMaintenance - Date.now())));
        }
      }
    } finally {
      this.queueWakeup = undefined;
      await wakeup.close();
    }
  }

  onModuleDestroy() {
    this.queueWakeup?.signal();
    this.queueWakeup = undefined;
  }

  async recoverInterruptedJobs(now: Date): Promise<number> {
    const staleMs = readPositiveEnvMs('PROVISIONING_WORKER_INTERRUPTED_JOB_STALE_AFTER_MS', DEFAULT_INTERRUPTED_JOB_STALE_AFTER_MS);
    return runInSystemCloudWorkspaceScope(() => this.adminTx.requeueInterruptedProvisionJobs(new Date(now.getTime() - staleMs)));
  }

  async reconcilePlatformResources(now: Date) {
    if (this.resourceAlerts) return this.resourceAlerts.scanCurrent(now);
    const spaces = await runInSystemCloudWorkspaceScope(() => listExecutionCloudWorkspaces(this.systemConfigService));
    if (!spaces) return this.platformResourceReconciliationService.reconcile(now);
    const results: Awaited<ReturnType<PlatformResourceReconciliationService['reconcile']>>[] = [];
    let failed = false;
    for (const space of spaces) {
      try {
        await runInExecutionCloudWorkspace(
          this.systemConfigService, space.id,
          async () => {
            const contexts = this.systemConfigService as SystemConfigService & Partial<ReconciliationAccountContextRunner>;
            if (typeof contexts.listWorkspaceAccountContextIds !== 'function' || typeof contexts.runInAccountContext !== 'function') {
              if (process.env.NODE_ENV !== 'test') throw new Error('Resource reconciliation requires frozen regional account contexts');
              results.push(await this.platformResourceReconciliationService.reconcile(now));
              return;
            }
            for (const contextId of new Set(await contexts.listWorkspaceAccountContextIds())) {
              try {
                results.push(await contexts.runInAccountContext(contextId, () => this.platformResourceReconciliationService.reconcile(now)));
              } catch (error) {
                failed = true;
                this.logReconciliationFailure(space, contextId, error);
              }
            }
          },
          { provider: space.provider, accountUid: space.accountUid },
        );
      } catch (error) {
        failed = true;
        this.logReconciliationFailure(space, null, error);
      }
    }
    if (failed) throw new Error('Cloud reconciliation failed for a workspace; other source workspaces were still processed');
    return results;
  }

  private logReconciliationFailure(space: { id: string; provider: string }, contextId: string | null, error: unknown) {
    let code = 'UNCLASSIFIED_RECONCILIATION_ERROR';
    let request: { service?: string; action?: string; httpStatus?: number; regionId?: string } = {};
    const http = space.provider === 'alibaba_cloud' && error instanceof Error
      ? /^Aliyun (DescribeInstances|DescribeDisks|TagResources) request failed with status ([1-5][0-9]{2})$/.exec(error.message)
      : null;
    if (space.provider === 'alibaba_cloud' && error instanceof AliyunResourceRequestError) {
      code = error.code;
      request = { service: 'ecs', action: error.action, httpStatus: error.httpStatus, ...(error.regionId ? { regionId: error.regionId } : {}) };
    } else if (http && http[0] === (error as Error).message) {
      code = `ALIYUN_HTTP_${http[2]}`;
      request = { action: http[1], httpStatus: Number(http[2]) };
    } else if (error instanceof Error) {
      if (error.constructor === TypeError) code = 'TypeError';
      else if (error.constructor === SyntaxError) code = 'SyntaxError';
      else if (error instanceof BadRequestException) code = 'BadRequestException';
    }
    this.logger.error(JSON.stringify({ provider: space.provider, workspaceId: space.id, contextId, error: { code, ...request } }));
  }

  private reconcilePlatformResourcesIfDue(now: Date) {
    if (this.resourceReconciliationTask || now.getTime() < this.nextResourceReconciliationAt) return;
    this.resourceReconciliationTask = this.reconcilePlatformResourcesSafely(now).finally(() => { this.resourceReconciliationTask = null; });
  }

  private async reconcilePlatformResourcesSafely(now: Date) {
    this.nextResourceReconciliationAt = now.getTime() + readPositiveEnvMs('PLATFORM_RESOURCE_RECONCILIATION_INTERVAL_MS', DEFAULT_PLATFORM_RESOURCE_RECONCILIATION_INTERVAL_MS);
    try {
      await this.reconcilePlatformResources(now);
    } catch {
      this.logger.error('Platform cloud resource reconciliation failed; recorded inventory was retained for retry.');
    }
  }

  async processExpiredInstances(now: Date) {
    const instances = await runInSystemCloudWorkspaceScope(() =>
      this.prisma.rangeInstance.findMany({
        where: {
          expiresAt: { lte: now },
          OR: [
            { instanceMode: 'single', status: { in: ['running', 'creating', 'destroy_failed'] } },
            { instanceMode: 'range', status: { in: ['running', 'destroy_failed'] } },
          ],
        },
        select: SCHEDULING_INSTANCE_SELECT,
        orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
      }),
    );
    if (!instances.length) return;
    const spaces = await runInSystemCloudWorkspaceScope(() => listExecutionCloudWorkspaces(this.systemConfigService));
    const allowed = spaces ? new Set(spaces.map((s) => s.id)) : null;

    for (const listed of instances) {
      if (allowed && (!listed.cloudWorkspaceId || !allowed.has(listed.cloudWorkspaceId))) continue;
      try {
        const instance = (await runInSystemCloudWorkspaceScope(() =>
          this.prisma.rangeInstance.findUnique({ where: { id: listed.id } }),
        )) as unknown as RangeInstanceRecord | null;
        if (!instance || instance.cloudWorkspaceId !== listed.cloudWorkspaceId) continue;
        await runInExecutionCloudWorkspace(
          this.systemConfigService, instance.cloudWorkspaceId,
          () => processExpiredInstanceLifecycle({
            prisma: this.prisma, adminTx: this.adminTx, failedTaskRetryAfter: this.failedTaskRetryAfter,
            logError: (msg) => this.logger.error(msg), instance, now,
          }),
          this.executionSource(instance),
        );
      } catch {
        this.logger.error(`Expired instance ${listed.id} cleanup scheduling failed; its source record remains available for retry.`);
      }
    }
  }

  async processTeachingEnvironmentClosures(now: Date) {
    if (!this.teachingClosures) return;
    const rows = await this.teachingClosures.list(now, this.teachingCloseCursor);
    this.teachingCloseCursor = rows.length === 100 ? rows.at(-1)!.id : undefined;
    for (const row of rows) {
      try {
        await this.teachingClosures.queue(row.id, now);
      } catch {
        this.logger.error(`Teaching instance ${row.id} cleanup scheduling failed; its close intent was retained.`);
      }
    }
  }

  async process(jobId: string) {
    const source = await runInSystemCloudWorkspaceScope(async () => {
      const job = (await this.prisma.provisionJob.findUnique({ where: { id: jobId } })) as unknown as ProvisionJobRecord | null;
      const instance = job ? ((await this.prisma.rangeInstance.findUnique({ where: { id: job.rangeInstanceId } })) as unknown as RangeInstanceRecord | null) : null;
      return { job, instance };
    });
    if (!source.job) return;
    if (source.instance && source.job.cloudWorkspaceId !== source.instance.cloudWorkspaceId) {
      throw new Error('Provision job and target instance belong to different cloud workspaces');
    }
    return runInExecutionCloudWorkspace(
      this.systemConfigService, source.job.cloudWorkspaceId,
      () => this.processInWorkspace(jobId),
      source.instance ? this.executionSource(source.instance) : undefined,
    );
  }

  private async processInWorkspace(jobId: string) {
    const pendingJob = (await this.prisma.provisionJob.findUnique({ where: { id: jobId } })) as unknown as ProvisionJobRecord | null;
    const instance = pendingJob ? ((await this.prisma.rangeInstance.findUnique({ where: { id: pendingJob.rangeInstanceId } })) as unknown as RangeInstanceRecord | null) : null;
    if (instance && pendingJob?.cloudWorkspaceId !== instance.cloudWorkspaceId) {
      throw new Error('Provision job and target instance belong to different cloud workspaces');
    }
    if (
      instance?.instanceMode === 'single' && instance.singleInstanceConfig?.executionBackend === 'opentofu' &&
      pendingJob?.jobType !== 'refresh_status' && pendingJob?.jobType !== 'change_expiry' && !isPowerJob(pendingJob)
    ) {
      const batchId = instance.singleInstanceBatchId;
      if (!batchId) throw new Error('OpenTofu single-instance job has no batch identity');
      const result = await this.adminTx.tryWithSingleInstanceBatchProvisionLock(batchId, async (lease) => {
        await this.processPendingJob(jobId, instance, { batchId, assertCurrent: () => lease.assertHeld(), signal: lease.signal });
      });
      if (!result.acquired) {
        this.failedTaskRetryAfter.set(`single-batch:${batchId}`, Date.now() + readPositiveEnvMs('PROVISIONING_WORKER_POLL_INTERVAL_MS', DEFAULT_WORKER_POLL_INTERVAL_MS));
      }
      return;
    }
    await this.processPendingJob(jobId, instance);
  }

  private async processPendingJob(jobId: string, instance: RangeInstanceRecord | null, batchLease?: SingleInstanceOpenTofuBatchLease) {
    await batchLease?.assertCurrent();
    const claimedAt = new Date();
    const job = instance?.instanceMode === 'range'
      ? await this.adminTx.claimRangeProvisionJob(jobId, claimedAt)
      : await this.adminTx.claimProvisionJob(jobId, claimedAt);
    if (!job) return;
    if (instance && job.cloudWorkspaceId !== instance.cloudWorkspaceId) throw new Error('Claimed job changed its source cloud workspace');
    const controller = new AbortController();
    const heartbeat = this.startProvisionJobHeartbeat([job], instance?.instanceMode ?? 'single', controller);
    try {
      await this.processClaimedJob(job, batchLease, controller.signal);
    } finally {
      clearInterval(heartbeat);
    }
  }

  private startProvisionJobHeartbeat(jobs: ProvisionJobRecord[], mode: RangeInstanceRecord['instanceMode'], controller?: AbortController) {
    const inFlight = new Set<string>();
    const staleMs = readPositiveEnvMs('PROVISIONING_WORKER_INTERRUPTED_JOB_STALE_AFTER_MS', DEFAULT_INTERRUPTED_JOB_STALE_AFTER_MS);
    const heartbeat = setInterval(() => {
      for (const job of jobs) {
        if (inFlight.has(job.id)) continue;
        inFlight.add(job.id);
        void this.ownsProvisionJobClaim(job, mode)
          .then((owned) => { if (!owned) controller?.abort(new Error('Provision job claim was lost')); })
          .finally(() => inFlight.delete(job.id));
      }
    }, Math.max(1, Math.min(30_000, staleMs / 3)));
    heartbeat.unref();
    return heartbeat;
  }

  private async ownsProvisionJobClaim(job: ProvisionJobRecord, mode: RangeInstanceRecord['instanceMode'] = 'range') {
    if (!job.startedAt) return false;
    try {
      return mode === 'range'
        ? await this.adminTx.heartbeatRangeProvisionJob(job.id, job.startedAt, new Date())
        : await this.adminTx.heartbeatProvisionJob(job.id, job.startedAt, new Date());
    } catch (error) {
      this.logger.error(`Provision job heartbeat failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  private async completeRangeProvisionJob(job: ProvisionJobRecord, instance: RangeInstanceRecord) {
    if (!(await this.ownsProvisionJobClaim(job, instance.instanceMode))) return;
    if (!(await this.adminTx.updateRangeProvisionJob(job.id, job.startedAt!, { status: 'succeeded', finishedAt: new Date(), errorSummary: null }))) return;
    await this.finalizeDispatchedOperation(job, 'succeeded');
    this.scheduleGuestDnsVerification(instance, job);
  }

  private async processClaimedJob(job: ProvisionJobRecord, batchLease?: SingleInstanceOpenTofuBatchLease, signal?: AbortSignal) {
    const instance = (await this.prisma.rangeInstance.findUnique({ where: { id: job.rangeInstanceId } })) as unknown as RangeInstanceRecord | null;
    if (!instance) {
      await this.prisma.provisionJob.update({ where: { id: job.id }, data: { status: 'failed', finishedAt: new Date(), errorSummary: 'Range instance not found' } });
      return;
    }
    if (instance.instanceMode === 'range') {
      if (!(await this.ownsProvisionJobClaim(job, instance.instanceMode))) return;
      await this.updateRangeForClaim(job, { errorSummary: null });
    }
    const reportStep = this.createStepReporter(job.id);
    const controlCtx = this.createControlContext();
    if (job.jobType === 'change_expiry') {
      await runChangeExpiryJob(controlCtx, job, instance, signal);
      return;
    }
    if (isPowerJob(job)) {
      await runPowerJob(controlCtx, job, instance, signal);
      return;
    }
    if (job.jobType === 'reset') {
      await runNodeResetJob(controlCtx, job, instance, signal);
      return;
    }

    const failedState: {
      applyStarted: boolean;
      cleanupInput: RangeProvisionDestroyInput | null;
      cleanupContext: { id: string; accountUid: string; regionId: string } | null;
    } = { applyStarted: false, cleanupInput: null, cleanupContext: null };
    const rangeCtx = this.createRangeContext();

    try {
      const effectiveJobType = this.resolveEffectiveJobType(job, instance);
      if (effectiveJobType === 'create' && instance.teachingAttemptId && (await this.teachingClosures?.stopUnneededCreate(job))) {
        await this.finalizeDispatchedOperation(job, 'failed', 'TEACHING_ATTEMPT_CLOSED');
        return;
      }
      if (ResourceAlertReclaimer.handles(job)) {
        await runResourceAlertReclaimerJob(controlCtx, job, instance, effectiveJobType, reportStep, batchLease, signal);
        return;
      }
      if (instance.instanceMode === 'single') {
        await dispatchClaimedSingleJob(controlCtx, job, instance, effectiveJobType, reportStep, batchLease);
        return;
      }

      const rangeContext = await this.resolveRangeAccountContext(instance, job);
      if (effectiveJobType === 'update') {
        if (
          job.retryCount > 0 &&
          (await this.prisma.provisionJobStepLog.findMany({ where: { jobId: job.id }, orderBy: { createdAt: 'asc' } })).some(
            (log) => log.stepName === 'tofu_apply' && log.startedAt && !log.message?.startsWith('Dry-run'),
          )
        ) {
          failedState.applyStarted = true;
          throw new Error('Interrupted runtime topology update requires resource inventory recovery before another apply');
        }
        await this.processRangeInstanceUpdateJob({
          job, instance, runtimeConfig: rangeContext, accountContext: rangeContext,
          onApplyStart: () => { failedState.applyStarted = true; }, signal, reportStep,
        });
        await this.completeRangeProvisionJob(job, instance);
        return;
      }
      if (effectiveJobType === 'destroy') {
        await processRangeDestroyJob(rangeCtx, job, instance, rangeContext, reportStep, signal);
        return;
      }
      if (effectiveJobType === 'create') {
        await executeRangeCreateJob({
          ctx: rangeCtx, job, instance, rangeContext, reportStep, signal,
          failJob: (j, inst, msg) => this.failJob(j, inst, msg),
          onCleanupTarget: (cleanupInput, cleanupContext) => {
            failedState.cleanupInput = cleanupInput;
            failedState.cleanupContext = cleanupContext;
          },
          onApplyStart: async () => {
            await this.recordRangeApplyStart(instance, job, rangeContext, signal);
            failedState.applyStarted = true;
          },
          onSucceeded: () => this.completeRangeProvisionJob(job, instance),
        });
      }
    } catch (error) {
      if (!(await this.ownsProvisionJobClaim(job, instance.instanceMode))) return;
      const current = (await this.prisma.rangeInstance.findUnique({ where: { id: instance.id } })) as unknown as RangeInstanceRecord | null;
      if (
        instance.instanceMode === 'single' &&
        (instance.singleInstanceConfig?.executionBackend === 'opentofu' || current?.singleInstanceConfig?.nativeCreateJobId || current?.singleInstanceConfig?.opentofuCreateJobId)
      ) {
        const committed = await this.adminTx.commitSingleInstanceClaim(
          job,
          { status: 'destroy_failed', errorSummary: 'Instance execution was interrupted after cloud creation may have started; recovery is required before retry' },
          { status: 'failed', finishedAt: new Date(), errorSummary: 'Instance execution requires state recovery' },
        );
        if (committed) await this.finalizeDispatchedOperation(job, 'failed', 'PROVISIONING_FAILED');
        return;
      }
      if (instance.instanceMode === 'range' && job.jobType === 'update' && failedState.applyStarted && current?.resourceSummary?.executionContext) {
        try {
          const context = await this.resolveRangeAccountContext(current, job);
          await captureRangeResources(rangeCtx, job, current, {
            rangeInstanceId: current.id, templateModulePath: current.templateModulePathSnapshot ?? '',
            allocatedCidr: current.allocatedCidr, runtimeConfig: context, requirePersistedState: true,
          }, context);
        } catch (captureError) {
          this.logger.error(`Range update inventory needs recovery: ${captureError instanceof Error ? captureError.message : 'unknown error'}`);
        }
      }
      const createFailureMessage = error instanceof Error ? error.message : 'Unknown provisioning error';
      const retainAppliedWorkspace = Boolean(failedState.cleanupInput?.requirePersistedState) && !failedState.applyStarted;
      const cleanupFailureMessage = failedState.cleanupInput && !retainAppliedWorkspace
        ? await cleanupFailedRangeCreate(rangeCtx, { instance, job, cloudContext: failedState.cleanupContext, cleanupInput: failedState.cleanupInput, reportStep })
        : null;
      const message = appendWorkerCleanupFailure(
        createFailureMessage,
        retainAppliedWorkspace ? 'The already-applied workspace was preserved; recovery is required without automatic cleanup' : cleanupFailureMessage,
      );
      const needsRecovery =
        retainAppliedWorkspace ||
        cleanupFailureMessage ||
        (job.jobType === 'update'
          ? failedState.applyStarted
          : !failedState.cleanupInput &&
            (current?.resourceSummary?.creationAttempted || current?.resourceSummary?.mode === 'opentofu'));
      await this.failJob(job, instance, message, needsRecovery ? 'destroy_failed' : undefined);
    }
  }

  private createControlContext(): WorkerControlContext {
    return {
      prisma: this.prisma, adminTx: this.adminTx,
      singleInstanceBatchExecutionService: this.singleInstanceBatchExecutionService,
      singleInstanceOpenTofuExecutionService: this.singleInstanceOpenTofuExecutionService,
      instanceExpiry: this.instanceExpiry, instancePower: this.instancePower, nodeReset: this.nodeReset,
      resourceAlertReclaimer: this.resourceAlertReclaimer, teachingClosures: this.teachingClosures, portMappings: this.portMappings,
      ownsClaim: (job, mode) => this.ownsProvisionJobClaim(job, mode),
      updateRangeForClaim: (job, input) => this.updateRangeForClaim(job, input),
      runWorkerStep: (reportStep, stepName, action) => this.runWorkerStep(reportStep, stepName, action),
      finalizeDispatchedOperation: (job, status, errorCode) => this.finalizeDispatchedOperation(job, status, errorCode),
      startHeartbeat: (jobs, mode, controller) => this.startProvisionJobHeartbeat(jobs, mode, controller),
      resolveEffectiveJobType: (job, instance) => this.resolveEffectiveJobType(job, instance),
    };
  }

  private async updateRangeForClaim(job: ProvisionJobRecord, input: UpdateRangeInstanceInput) {
    const updated = job.startedAt && (await this.adminTx.updateRangeInstanceForProvisionJob(job.id, job.startedAt, input));
    if (!updated) throw new Error('Range operation claim is no longer active');
    return updated;
  }

  // Thin delegating hooks retained for direct unit-test spies/invocations.
  private persistRangeCreationReceipt(
    job: ProvisionJobRecord,
    instance: RangeInstanceRecord,
    context: SystemCloudAccountContext,
    event: RangeResourceCreatedEvent,
    signal?: AbortSignal,
  ) {
    return persistRangeCreationReceipt(this.createRangeContext(), job, instance, context, event, signal);
  }
  private resolveRangeAccountContext(instance: RangeInstanceRecord, job: ProvisionJobRecord) {
    return resolveRangeAccountContext(this.createRangeContext(), instance, job);
  }
  private recordRangeApplyStart(instance: RangeInstanceRecord, job: ProvisionJobRecord, context: SystemCloudAccountContext, signal?: AbortSignal) {
    return recordRangeApplyStart(this.createRangeContext(), instance, job, context, signal);
  }
  private processRangeInstanceUpdateJob(input: {
    job: ProvisionJobRecord; instance: RangeInstanceRecord; runtimeConfig: SystemCloudAccountContext;
    reportStep: RangeProvisionStepReporter; accountContext: SystemCloudAccountContext; onApplyStart: () => void; signal?: AbortSignal;
  }) {
    return processRangeInstanceUpdateJob(this.createRangeContext(), input);
  }
  private readOpenStackAttachedDiskInventory(context: ResolvedProvisioningRuntimeConfig, instanceId: string): Promise<AttachedDiskInventory> {
    return readOpenStackAttachedDiskInventory(context, instanceId);
  }
  private verifyDestroyCompletion(instance: RangeInstanceRecord, runtimeConfig: DestroyRuntimeConfig) {
    return verifyDestroyCompletion({ instance, runtimeConfig, findResidual: (s, c, id) => this.findResidualCloudResources(s, c, id) });
  }
  private findOpenStackResidualResources(summary: RangeResourceSummary, account: ResolvedProvisioningRuntimeConfig, rangeInstanceId?: string) {
    return findOpenStackResidualResources(summary, account, rangeInstanceId);
  }
  private findResidualCloudResources(resourceSummary: RangeResourceSummary | null, runtimeConfig: DestroyRuntimeConfig, rangeInstanceId?: string) {
    return findResidualCloudResources(resourceSummary, runtimeConfig, (input) => this.performAliyunRpcRequest(input), rangeInstanceId);
  }
  private verifyAlibabaUnknownApplyAbsent(
    instance: RangeInstanceRecord, job: ProvisionJobRecord, account: ResolvedProvisioningRuntimeConfig,
    intent: Parameters<NonNullable<RangeProvisionDestroyInput['verifyUnresolvedApplyAbsence']>>[0], signal?: AbortSignal,
  ) {
    return verifyAlibabaUnknownApplyAbsent({
      prisma: this.prisma, instance, job, account, intent, signal,
      ownsClaim: (j) => this.ownsProvisionJobClaim(j),
      findResidual: (s, a) => this.findResidualCloudResources(s, a),
      rpc: (input) => this.performAliyunRpcRequest(input),
    });
  }
  private performAliyunRpcRequest<ResponsePayload>(input: AliyunRpcRequestInput): Promise<ResponsePayload> {
    return performAliyunVerificationRpc(input);
  }

  private async startEligiblePendingJobs() {
    return runInSystemCloudWorkspaceScope(() => this.pollEligiblePendingJobs());
  }

  private async pollEligiblePendingJobs() {
    this.clearExpiredTaskFailures();
    let allowed: Set<string> | null | undefined;
    let spaceProviderById: Map<string, string> | undefined;
    let started = 0;
    let after: { createdAt: Date; id: string } | undefined;
    const now = new Date();
    while (true) {
      const rangeSlotAvailable = this.activeRangeInstanceIds.size < this.rangeConcurrency;
      const singleSlotAvailable = this.activeSingleBatchIds.size < this.singleBatchConcurrency;
      if (!rangeSlotAvailable && !singleSlotAvailable) break;
      const instanceMode = rangeSlotAvailable && singleSlotAvailable ? undefined : rangeSlotAvailable ? 'range' : 'single';
      const pendingJobs = await listPendingProvisionJobsQuery(this.prisma, { limit: 100, now, after, instanceMode });
      if (!pendingJobs.length) break;
      if (allowed === undefined) {
        const spaces = await listExecutionCloudWorkspaces(this.systemConfigService);
        allowed = spaces ? new Set(spaces.map((s) => s.id)) : null;
        spaceProviderById = spaces ? new Map(spaces.map((s) => [s.id, s.provider])) : new Map();
      }
      const pendingInstanceIds = [...new Set(pendingJobs.map((j) => j.rangeInstanceId))];
      const instances = pendingInstanceIds.length
        ? await this.prisma.rangeInstance.findMany({ where: { id: { in: pendingInstanceIds } }, select: SCHEDULING_INSTANCE_SELECT })
        : [];
      const instancesById = new Map(instances.map((i) => [i.id, i]));
      for (const job of pendingJobs) {
        if (this.activeRangeInstanceIds.size >= this.rangeConcurrency && this.activeSingleBatchIds.size >= this.singleBatchConcurrency) break;
        if ((allowed && (!job.cloudWorkspaceId || !allowed.has(job.cloudWorkspaceId))) || this.failedTaskRetryAfter.has(job.id)) continue;
        const instance = instancesById.get(job.rangeInstanceId);
        if (!instance || instance.cloudWorkspaceId !== job.cloudWorkspaceId) continue;
        const resolvedProvider = (job.cloudWorkspaceId ? spaceProviderById?.get(job.cloudWorkspaceId) : undefined) ?? instance.cloudProvider;
        const slotScope = {
          cloudProvider: resolvedProvider as RangeInstanceRecord['cloudProvider'] | undefined,
          cloudWorkspaceId: instance.cloudWorkspaceId,
        };
        if (instance.instanceMode === 'single') {
          if (this.startSingleInstanceJob(job, instance.singleInstanceBatchId ?? instance.id, slotScope)) started += 1;
          continue;
        }
        if (this.activeRangeInstanceIds.size >= this.rangeConcurrency || this.activeRangeInstanceIds.has(instance.id)) continue;
        if (!this.tryAcquireOpenStackWorkspaceSlot(slotScope)) continue;
        this.activeRangeInstanceIds.add(instance.id);
        started += 1;
        this.trackTask(
          this.process(job.id).finally(() => {
            this.activeRangeInstanceIds.delete(instance.id);
            this.releaseOpenStackWorkspaceSlot(slotScope);
          }),
          job.id,
        );
      }
      const last = pendingJobs[pendingJobs.length - 1]!;
      after = { createdAt: last.createdAt, id: last.id };
      if (pendingJobs.length < 100) break;
    }
    return started;
  }

  private async resolveAccountContext(): Promise<SystemCloudAccountContext> {
    if (typeof this.systemConfigService.getExecutionAccountContext === 'function') return this.systemConfigService.getExecutionAccountContext();
    if (process.env.NODE_ENV !== 'test') throw new Error('Provider-aware execution account resolution is required');
    if (typeof this.systemConfigService.getAccountContext === 'function') return this.systemConfigService.getAccountContext();
    return { ...(await this.systemConfigService.getSnapshot()), cloudAccountContextId: null, accountUid: null, accountUidResolved: false };
  }

  private trackTask(task: Promise<void>, jobId: string) {
    const tracked = task.catch(() => {
      this.failedTaskRetryAfter.set(jobId, Date.now() + readPositiveEnvMs('PROVISIONING_WORKER_POLL_INTERVAL_MS', DEFAULT_WORKER_POLL_INTERVAL_MS));
      this.logger.error(`Provisioning task ${jobId} failed; its job state remains available for recovery.`);
    });
    this.activeTasks.add(tracked);
    void tracked.then(() => {
      this.activeTasks.delete(tracked);
      this.queueWakeup?.signal();
    });
  }

  private clearExpiredTaskFailures() {
    const now = Date.now();
    for (const [id, retryAfter] of this.failedTaskRetryAfter) if (retryAfter <= now) this.failedTaskRetryAfter.delete(id);
  }

  private async dispatchSingleInstanceJob(jobId: string) {
    return runInSystemCloudWorkspaceScope(async () => {
      const job = (await this.prisma.provisionJob.findUnique({ where: { id: jobId } })) as unknown as ProvisionJobRecord | null;
      if (!job || job.status !== 'pending') return;
      const spaces = await listExecutionCloudWorkspaces(this.systemConfigService);
      if (spaces && !spaces.some((s) => s.id === job.cloudWorkspaceId)) return;
      const instance = (await this.prisma.rangeInstance.findUnique({ where: { id: job.rangeInstanceId } })) as unknown as RangeInstanceRecord | null;
      if (!instance || instance.instanceMode !== 'single' || instance.cloudWorkspaceId !== job.cloudWorkspaceId) return;
      const batchLockId = job.jobType === 'refresh_status' ? `${instance.id}:refresh_status` : instance.singleInstanceBatchId ?? instance.id;
      this.startSingleInstanceJob(job, batchLockId, instance);
    });
  }

  private tryAcquireOpenStackWorkspaceSlot(instance?: { cloudProvider?: RangeInstanceRecord['cloudProvider']; cloudWorkspaceId?: string | null }): boolean {
    if (!instance || instance.cloudProvider !== 'openstack') return true;
    const key = instance.cloudWorkspaceId ?? 'default';
    const current = this.activeOpenStackWorkspaceJobs.get(key) ?? 0;
    if (current >= this.openStackWorkspaceConcurrency) return false;
    this.activeOpenStackWorkspaceJobs.set(key, current + 1);
    return true;
  }

  private releaseOpenStackWorkspaceSlot(instance?: { cloudProvider?: RangeInstanceRecord['cloudProvider']; cloudWorkspaceId?: string | null }): void {
    if (!instance || instance.cloudProvider !== 'openstack') return;
    const key = instance.cloudWorkspaceId ?? 'default';
    const current = this.activeOpenStackWorkspaceJobs.get(key) ?? 0;
    if (current <= 1) this.activeOpenStackWorkspaceJobs.delete(key);
    else this.activeOpenStackWorkspaceJobs.set(key, current - 1);
  }

  private startSingleInstanceJob(
    job: Pick<ProvisionJobRecord, 'id'>, batchLockId: string,
    instance?: { cloudProvider?: RangeInstanceRecord['cloudProvider']; cloudWorkspaceId?: string | null },
  ) {
    this.clearExpiredTaskFailures();
    if (
      (this.failedTaskRetryAfter.get(job.id) ?? 0) > Date.now() ||
      (this.failedTaskRetryAfter.get(`single-batch:${batchLockId}`) ?? 0) > Date.now() ||
      this.activeSingleBatchIds.size >= this.singleBatchConcurrency ||
      this.activeSingleBatchIds.has(batchLockId) ||
      !this.tryAcquireOpenStackWorkspaceSlot(instance)
    ) return false;
    this.activeSingleBatchIds.add(batchLockId);
    this.trackTask(
      this.process(job.id).finally(() => {
        this.activeSingleBatchIds.delete(batchLockId);
        this.releaseOpenStackWorkspaceSlot(instance);
      }),
      job.id,
    );
    return true;
  }

  private resolveEffectiveJobType(job: ProvisionJobRecord, instance: RangeInstanceRecord) {
    if (job.jobType === 'economical_stop' || job.jobType === 'resume' || job.jobType === 'change_expiry') {
      throw new Error('Instance control cannot enter resource creation or destruction');
    }
    if (job.jobType === 'reset') throw new Error('Node reset cannot enter the create/update/destroy executor');
    if (job.jobType === 'retry') {
      if (job.topologySnapshot?.operation === 'create') return 'create' as const;
      if (job.topologySnapshot?.operation === 'destroy') return 'destroy' as const;
      if (['pending_create', 'create_failed', 'creating'].includes(instance.status)) return 'create' as const;
      if (['pending_destroy', 'destroy_failed', 'destroying', 'destroyed'].includes(instance.status)) return 'destroy' as const;
      throw new Error(`Retry job cannot resolve action from instance status: ${instance.status}`);
    }
    return job.jobType;
  }

  private executionSource(instance: RangeInstanceRecord) {
    return {
      provider: instance.cloudProvider,
      accountUid: instance.singleInstanceConfig?.cloudAccountUid ?? instance.resourceSummary?.executionContext?.cloudAccountUid,
    };
  }

  private async failJob(job: ProvisionJobRecord, instance: RangeInstanceRecord, message: string, failedInstanceStatus?: 'create_failed' | 'destroy_failed') {
    const current = (await this.prisma.rangeInstance.findUnique({ where: { id: instance.id } })) as unknown as RangeInstanceRecord | null;
    const status = current?.status === 'destroy_failed' ? 'destroy_failed' : failedInstanceStatus ?? this.resolveFailedInstanceStatus(job, instance);
    if (instance.instanceMode === 'range') {
      if (!(await this.adminTx.updateRangeInstanceForProvisionJob(job.id, job.startedAt!, { status, errorSummary: message }))) return;
      if (!(await this.adminTx.updateRangeProvisionJob(job.id, job.startedAt!, { status: 'failed', finishedAt: new Date(), errorSummary: message }))) return;
      await this.finalizeDispatchedOperation(job, 'failed', 'PROVISIONING_FAILED');
      return;
    }
    await this.prisma.provisionJob.update({ where: { id: job.id }, data: { status: 'failed', finishedAt: new Date(), errorSummary: message } });
    await this.prisma.rangeInstance.update({ where: { id: instance.id }, data: rangeInstanceUpdateData({ status, errorSummary: message }) });
    await this.finalizeDispatchedOperation(job, 'failed', 'PROVISIONING_FAILED');
  }

  private async finalizeDispatchedOperation(job: ProvisionJobRecord, status?: 'succeeded' | 'failed', errorCode: string | null = null) {
    const rawEvent = await this.prisma.operationAuditEvent.findFirst({ where: { jobId: job.id, phase: 'dispatched' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    const event = rawEvent ? toOperationAuditEventRecord(rawEvent) : null;
    if (!event) return;
    if (!status) {
      const settled = (await this.prisma.provisionJob.findUnique({ where: { id: job.id } })) as unknown as ProvisionJobRecord | null;
      if (!settled || settled.cloudWorkspaceId !== job.cloudWorkspaceId || settled.rangeInstanceId !== job.rangeInstanceId) return;
      if (settled.status === 'succeeded') status = 'succeeded';
      else if (settled.status === 'failed' || settled.status === 'cancelled') {
        status = 'failed';
        errorCode = settled.status === 'cancelled' ? 'PROVISIONING_CANCELLED' : 'PROVISIONING_FAILED';
      } else return;
    }
    const rawOp = await this.prisma.idempotentOperation.findUnique({ where: { operationId: event.operationId } });
    const operation = rawOp ? toIdempotentOperationRecord(rawOp) : null;
    const recoveryIntake = operation && ['web_range_instance_retry', 'web_range_instance_destroy'].includes(operation.toolName);
    if (!recoveryIntake && operation && operation.status === status) return;
    if (operation && !recoveryIntake) {
      await this.prisma.idempotentOperation.update({
        where: { id: operation.id },
        data: { status, errorCode, result: toOperationJson({ ...operation.result, jobId: job.id, rangeInstanceId: job.rangeInstanceId }) },
      });
    }
    await appendOperationAuditEventQuery(this.prisma, {
      operationId: event.operationId, requestId: event.requestId, actorUserId: event.actorUserId,
      source: event.source, oauthClientId: event.oauthClientId, toolName: event.toolName,
      phase: status, targetType: event.targetType, targetId: event.targetId, jobId: job.id, errorCode,
    });
  }

  private resolveFailedInstanceStatus(job: ProvisionJobRecord, instance: RangeInstanceRecord) {
    const effective = job.jobType === 'retry'
      ? (instance.status === 'pending_destroy' || instance.status === 'destroy_failed' ? 'destroy' : 'create')
      : job.jobType;
    if (effective === 'destroy') return 'destroy_failed' as const;
    if (effective === 'update') return instance.status;
    return 'create_failed' as const;
  }

  private createStepReporter(jobId: string): RangeProvisionStepReporter {
    const stepLogIds = new Map<string, string>();
    return async (event: RangeProvisionStepEvent) => {
      const payload = { message: event.message ?? null, stdoutExcerpt: event.stdoutExcerpt ?? null, stderrExcerpt: event.stderrExcerpt ?? null };
      if (event.status === 'running') {
        const created = await this.prisma.provisionJobStepLog.create({
          data: { jobId, stepName: event.stepName, status: 'running', startedAt: new Date(), finishedAt: null, ...payload },
        });
        stepLogIds.set(event.stepName, created.id);
        return;
      }
      const existingId = stepLogIds.get(event.stepName);
      if (existingId) {
        await this.prisma.provisionJobStepLog.update({ where: { id: existingId }, data: { status: event.status, finishedAt: new Date(), ...payload } });
        stepLogIds.delete(event.stepName);
        return;
      }
      await this.prisma.provisionJobStepLog.create({
        data: { jobId, stepName: event.stepName, status: event.status, startedAt: new Date(), finishedAt: new Date(), ...payload },
      });
    };
  }

  private scheduleGuestDnsVerification(instance: RangeInstanceRecord, job: ProvisionJobRecord) {
    if (instance.instanceMode !== 'range' || !this.dnsVerification) return;
    try {
      this.dnsVerification.scheduleAll(instance.id, job.id, instance.cloudWorkspaceId);
    } catch {
      this.logger.warn('Guest DNS verification unavailable; cloud resources remain running without recreation.');
    }
  }

  private async runWorkerStep(reportStep: RangeProvisionStepReporter, stepName: string, action: () => Promise<void>) {
    await reportStep({ stepName, status: 'running' });
    try {
      await action();
      await reportStep({ stepName, status: 'succeeded' });
    } catch (error) {
      await reportStep({ stepName, status: 'failed', message: error instanceof Error ? error.message : 'Unknown worker step failure' });
      throw error;
    }
  }
}

function readWorkerConcurrency(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function readPositiveEnvMs(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function appendWorkerCleanupFailure(createFailureMessage: string, cleanupFailureMessage: string | null): string {
  return cleanupFailureMessage ? `${createFailureMessage}\nAutomatic cleanup failed: ${cleanupFailureMessage}` : createFailureMessage;
}
