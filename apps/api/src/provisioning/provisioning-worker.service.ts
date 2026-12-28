import { compiledInstanceTopology } from './compiled-instance-topology';
import { assertExistingHostBootstrapUnchanged } from '../admin/range-host-bootstrap-policy';
import { buildRangeChangeApproval, rangeChangeDigest, type RangeChangeApproval } from '../admin/range-draft-change-policy';
import { RangeDnsVerificationService } from '../admin/range-dns-verification.service';
import { ResourceAlertsService } from '../admin/resource-alerts.service';
import { ResourceAlertReclaimer } from '../admin/resource-alert-reclaimer';
import { RangeNodeResetService } from '../admin/range-node-reset.service';
import { InstancePowerService } from '../admin/instance-power.service';
import { isPowerJob } from '../admin/instance-power-types';
import { InstanceExpiryService } from '../admin/instance-expiry.service';
import { verifiedExpiryEdit } from '../admin/instance-expiry-types';
import { randomUUID } from 'node:crypto';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { PlatformPortMappingService } from '../admin/platform-port-mapping.service';
import { listExecutionCloudWorkspaces, runInExecutionCloudWorkspace } from '../auth/background-cloud-workspace';

import { BadRequestException, ConflictException, Inject, Injectable, Logger, Optional } from '@nestjs/common';

import {
  ADMIN_REPOSITORY,
  AdminRepository,
  ProvisionJobRecord,
  ProvisionJobTopologySnapshot,
  RangeInstanceRecord,
  RangeResourceSummary,
  RangeTemplateCompiledSpec,
  RangeTemplateTopologySpec,
} from '../admin/admin.repository';
import { buildBillingTags } from '../admin/billing-tagging';
import { RangeTemplatesService } from '../admin/range-templates.service';
import { releaseRangeInstanceBillingLedger, syncRangeInstanceBillingLedger } from '../admin/billing-ledger-sync';
import { isProvisionResourceCreationJob } from '../admin/provision-job-intent';
import { retiredResourceInventory, retiredBillableIds } from './retired-resource-inventory';
import { readAttachedDiskInventory, mergeDiskInventory, assertDiskInventorySafe, inventoryDiskIds, verifyCloudReleaseSystemDiskPolicies } from '../admin/instance-disk-inventory';
import { describeTencentResourceInventory, readTencentAttachedDiskInventory } from '../admin/tencent-cloud-resources';
import { createOpenStackClientForProvisioning } from './openstack-flavor-scheduler';
import { OpenStackRequestError } from '../admin/openstack-client';
import type { AttachedDiskInventory } from '../admin/instance-disk-inventory';
import { TencentCloudRequestError } from '../admin/tencent-cloud-client';
import { signAliyunRpcQuery } from '../admin/image-catalog-rpc-signer';
import { SingleInstanceBatchExecutionService } from '../admin/single-instance-batch-execution.service';
import { SystemConfigService, type SystemCloudAccountContext } from '../admin/system-config.service';
import { SingleInstanceOpenTofuExecutionService, type SingleInstanceOpenTofuBatchLease } from '../admin/single-instance-opentofu-execution.service';
import { FAILED_CREATE_CLEANUP_PROOF_STEP, readFailedCreateCleanupProof, type FailedCreateCleanupProof } from '../admin/failed-create-cleanup-evidence';
import { aliyunRangeHostAddress, hasAliyunRangeStockRejection, validRangeResourceCreatedEvent } from './range-resource-creation-receipts';
import { TeachingEnvironmentClosureService } from './teaching-environment-closure.service';
import { ProvisionQueueWakeup } from './provision-queue-wakeup';
import {
  adaptivePollDelayMs,
  isAliyunReadThrottlingCode,
  retryReadOnlyCloudRequest,
  runWithBoundedConcurrency,
} from './provision-perf.utils';
import type { RangeResourceCreatedEvent } from './provisioning.types';
import {
  AliyunEcsResourceClient,
  AliyunResourceRequestError,
  PlatformResourceReconciliationService,
} from './platform-resource-reconciliation.service';
import {
  RANGE_PROVISIONER,
  type RangeProvisionDestroyInput,
  type RangeProvisionStepEvent,
  type RangeProvisionStepReporter,
  type ResolvedProvisioningRuntimeConfig,
  RangeProvisioner,
} from './provisioning.types';

const DEFAULT_WORKER_POLL_INTERVAL_MS = 1_000;
const DEFAULT_WORKER_RANGE_CONCURRENCY = 10;
const DEFAULT_OPENSTACK_MAX_CONCURRENT_PROVISION_JOBS = 4;
const SINGLE_INSTANCE_REFRESH_SCHEDULE_MS = [500, 2_000] as const;
const WORKER_BATCH_CLAIM_CONCURRENCY = 8;
const WORKER_DISK_INVENTORY_CONCURRENCY = 4;
const DEFAULT_INTERRUPTED_JOB_STALE_AFTER_MS = 5 * 60 * 1_000;
const DEFAULT_PLATFORM_RESOURCE_RECONCILIATION_INTERVAL_MS = 60 * 60 * 1_000;
const ALICLOUD_ECS_API_VERSION = '2014-05-26';
const ALICLOUD_VPC_API_VERSION = '2016-04-28';
const ALICLOUD_SIGNATURE_METHOD = 'HMAC-SHA1';
const ALICLOUD_SIGNATURE_VERSION = '1.0';
const DESTROY_VERIFICATION_ATTEMPTS = 12;
const DESTROY_VERIFICATION_INTERVAL_MS = 5_000;
const SINGLE_INSTANCE_TEMPLATE_MODULE_PATH = 'infra/opentofu/modules/alicloud-vpc-single-ecs';

class AliyunVerificationRequestError extends Error {
  constructor(readonly action: string, readonly status: number, readonly code: string | null, readonly requestId: string | null) {
    super(`Aliyun ${action} request failed with status ${status}${code ? ` (${code})` : ''}`);
  }
}

type SingleInstanceJobInput = {
  job: ProvisionJobRecord;
  instance: RangeInstanceRecord;
  effectiveJobType: 'create' | 'update' | 'destroy' | 'refresh_status';
  reportStep: RangeProvisionStepReporter;
  batchLease?: SingleInstanceOpenTofuBatchLease;
};
type SingleInstanceExecutionItem = { instance: RangeInstanceRecord; job: ProvisionJobRecord };
type RangeBillingOptions = Pick<Parameters<typeof syncRangeInstanceBillingLedger>[0], 'previousResourceSummary' | 'onOwnershipConflict'>;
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
  private readonly openStackWorkspaceConcurrency = readWorkerConcurrency(
    'OPENSTACK_MAX_CONCURRENT_PROVISION_JOBS',
    DEFAULT_OPENSTACK_MAX_CONCURRENT_PROVISION_JOBS,
  );
  private readonly singleInstanceBatchExecutionService: SingleInstanceBatchExecutionService;
  private readonly singleInstanceOpenTofuExecutionService: SingleInstanceOpenTofuExecutionService;
  private readonly platformResourceReconciliationService: PlatformResourceReconciliationService;
  private nextResourceReconciliationAt = 0;
  private resourceReconciliationTask: Promise<void> | null = null;
  private teachingCloseCursor?: string;
  private queueWakeup?: ProvisionQueueWakeup;

  constructor(
    @Inject(ADMIN_REPOSITORY) private readonly adminRepository: AdminRepository,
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
  ) {
    this.singleInstanceBatchExecutionService =
      singleInstanceBatchExecutionService ??
      new SingleInstanceBatchExecutionService(this.adminRepository, this.systemConfigService, this.portMappings);
    this.singleInstanceOpenTofuExecutionService = singleInstanceOpenTofuExecutionService
      ?? new SingleInstanceOpenTofuExecutionService(this.adminRepository, this.systemConfigService, this.singleInstanceBatchExecutionService, { portMappings: this.portMappings });
    this.platformResourceReconciliationService =
      platformResourceReconciliationService ??
      new PlatformResourceReconciliationService(
        this.adminRepository,
        new AliyunEcsResourceClient(this.systemConfigService),
      );
  }

  dispatch(jobId: string) {
    void this.dispatchSingleInstanceJob(jobId).catch(() => {
      this.logger.error('Provision job dispatch failed; pending jobs remain available to the worker.');
    });
  }

  async runLoop(): Promise<void> {
    const wakeup = this.queueWakeup = new ProvisionQueueWakeup();
    const interval = readWorkerPollIntervalMs();
    const maintenanceInterval = readWorkerMaintenanceIntervalMs(interval);
    let nextMaintenance = 0;
    wakeup.listen(process.env.DATABASE_URL, () => this.logger.warn('作业通知连接不可用，继续定时扫描待执行作业。'));
    try {
      while (this.queueWakeup === wakeup) {
        // Dispatch pending jobs first so LISTEN/NOTIFY wakeups incur zero maintenance delay.
        let started = await this.startEligiblePendingJobs();
        const now = new Date();
        if (now.getTime() >= nextMaintenance) {
          const recovered = await this.recoverInterruptedJobs(now);
          await this.processTeachingEnvironmentClosures(now).catch(() => this.logger.error('教学环境回收检查暂未完成，原结束意图保留。'));
          await this.processExpiredInstances(now);
          await this.instancePower?.processSchedules(now).catch(() => this.logger.error('预约停机检查未完成，原预约记录保留。'));
          this.reconcilePlatformResourcesIfDue(now);
          nextMaintenance = Date.now() + maintenanceInterval;
          if (!started && recovered > 0) {
            started = await this.startEligiblePendingJobs();
          }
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
    return runInSystemCloudWorkspaceScope(() => this.adminRepository.requeueInterruptedProvisionJobs(
      new Date(now.getTime() - readInterruptedJobStaleAfterMs()),
    ));
  }

  async reconcilePlatformResources(now: Date) {
    if (this.resourceAlerts) return this.resourceAlerts.scanCurrent(now);
    const spaces = await runInSystemCloudWorkspaceScope(() => listExecutionCloudWorkspaces(this.systemConfigService));
    if (!spaces) return this.platformResourceReconciliationService.reconcile(now);
    const results: Awaited<ReturnType<PlatformResourceReconciliationService['reconcile']>>[] = [];
    let failed = false;
    for (const space of spaces) {
      try {
        await runInExecutionCloudWorkspace(this.systemConfigService, space.id, async () => {
          const contexts = this.systemConfigService as SystemConfigService & Partial<ReconciliationAccountContextRunner>;
          if (typeof contexts.listWorkspaceAccountContextIds !== 'function' || typeof contexts.runInAccountContext !== 'function') {
            if (process.env.NODE_ENV !== 'test') throw new Error('Resource reconciliation requires frozen regional account contexts');
            results.push(await this.platformResourceReconciliationService.reconcile(now));
            return;
          }
          const contextIds = await contexts.listWorkspaceAccountContextIds();
          for (const contextId of new Set(contextIds)) {
            try {
              results.push(await contexts.runInAccountContext(contextId, () => this.platformResourceReconciliationService.reconcile(now)));
            } catch (error) { failed = true; this.logReconciliationFailure(space, contextId, error); }
          }
        }, { provider: space.provider, accountUid: space.accountUid });
      } catch (error) { failed = true; this.logReconciliationFailure(space, null, error); }
    }
    if (failed) throw new Error('Cloud reconciliation failed for a workspace; other source workspaces were still processed');
    return results;
  }

  private logReconciliationFailure(space: { id: string; provider: string }, contextId: string | null, error: unknown) {
    // The TC3 client already strips credentials and vendor messages from its typed code.
    let code = error instanceof TencentCloudRequestError && /^[A-Za-z][A-Za-z0-9_.]{0,100}$/.test(error.code)
      ? error.code : 'UNCLASSIFIED_RECONCILIATION_ERROR';
    let request: { service?: string; action?: string; httpStatus?: number; regionId?: string } = error instanceof TencentCloudRequestError
      ? { ...(error.service ? { service: error.service } : {}), ...(error.action ? { action: error.action } : {}) } : {};
    const http = space.provider === 'alibaba_cloud' && error instanceof Error
      ? /^Aliyun (DescribeInstances|DescribeDisks|TagResources) request failed with status ([1-5][0-9]{2})$/.exec(error.message) : null;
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
    if (this.resourceReconciliationTask || now.getTime() < this.nextResourceReconciliationAt) {
      return;
    }

    // Do not hold up expiry scans or job dispatch while cloud inventory is slow.
    // Keep the slot until the actual scan settles: a timeout race must not spawn overlapping scans.
    this.resourceReconciliationTask = this.reconcilePlatformResourcesSafely(now).finally(() => {
      this.resourceReconciliationTask = null;
    });
  }

  private async reconcilePlatformResourcesSafely(now: Date) {
    this.nextResourceReconciliationAt = now.getTime() + readPlatformResourceReconciliationIntervalMs();

    try {
      await this.reconcilePlatformResources(now);
    } catch {
      this.logger.error('Platform cloud resource reconciliation failed; recorded inventory was retained for retry.');
    }
  }

  async processExpiredInstances(now: Date) {
    const instances = await runInSystemCloudWorkspaceScope(() => this.adminRepository.listExpiredRangeInstances(now));
    if (!instances.length) return;
    const spaces = await runInSystemCloudWorkspaceScope(() => listExecutionCloudWorkspaces(this.systemConfigService));
    const allowed = spaces ? new Set(spaces.map(space => space.id)) : null;

    for (const listed of instances) {
      if (allowed && (!listed.cloudWorkspaceId || !allowed.has(listed.cloudWorkspaceId))) continue;
      try {
        const instance = await runInSystemCloudWorkspaceScope(() => this.adminRepository.getRangeInstanceById(listed.id));
        if (!instance || instance.cloudWorkspaceId !== listed.cloudWorkspaceId) continue;
        await runInExecutionCloudWorkspace(this.systemConfigService, instance.cloudWorkspaceId,
          () => this.processExpiredInstance(instance, now), this.executionSource(instance));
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

  private async processExpiredInstance(instance: RangeInstanceRecord, now: Date) {
    if (instance.status === 'destroy_failed' && instance.expiresAt && instance.expiresAt <= now) {
      await this.retryExpiredDestroy(instance, now);
      return;
    }
    if (instance.instanceMode === 'single' && instance.expiresAt && instance.expiresAt <= now && ['running','creating'].includes(instance.status)) {
      await this.adminRepository.queueExpiredSingleInstanceDestroy({ rangeInstanceId: instance.id, now });
      return;
    }
    if (instance.status !== 'running' || !instance.expiresAt || instance.expiresAt > now) {
      return;
    }

    if (instance.instanceMode === 'range') {
      await this.adminRepository.queueRangeInstanceJob({
        rangeInstanceId: instance.id, jobType: 'destroy', triggeredBy: 'system:auto-expire',
        expectedStatus: instance.status, expectedOwnerUserId: instance.ownerUserId, expectedUpdatedAt: instance.updatedAt, nextStatus: 'pending_destroy',
      });
      return;
    }
    const job = await this.adminRepository.createProvisionJob({
      rangeInstanceId: instance.id,
      jobType: 'destroy',
      triggeredBy: 'system:auto-expire',
    });

    await this.adminRepository.updateRangeInstance(instance.id, {
      status: 'pending_destroy',
      lastJobId: job.id,
    });
  }

  private async retryExpiredDestroy(instance: RangeInstanceRecord, now: Date) {
    const previous = instance.lastJobId ? await this.adminRepository.getProvisionJobById(instance.lastJobId) : null;
    const binding = instance.instanceMode === 'single' ? instance.singleInstanceConfig : instance.resourceSummary?.executionContext;
    const error = previous?.errorSummary ?? '';
    // Only bounded, known transient failures of an automatic destroy may retry.
    // Unknown ownership/state, manual recovery and user-requested failures stay visible.
    const transient = /timeout|timed out|temporar|throttl|RequestLimit|InternalError|ECONN|ETIMEDOUT|status 50[0-9]|NETWORK_OR_TIMEOUT/i.test(error)
      && !/unverified|ownership|identity|binding|recovery|required state|unknown|unauthor|forbidden|credential/i.test(error);
    if (!previous || previous.rangeInstanceId !== instance.id || previous.status !== 'failed'
      || previous.jobType !== 'destroy' || previous.triggeredBy !== 'system:auto-expire'
      || !previous.finishedAt || previous.retryCount >= 3 || !transient
      || !binding?.cloudAccountContextId || !binding.cloudAccountUid || !binding.regionId) {
      const key = `expiry-warning:${instance.id}`;
      if ((this.failedTaskRetryAfter.get(key) ?? 0) <= now.getTime()) {
        this.logger.error(`Expired instance ${instance.id} still needs verified cleanup; automatic retry is not safe or its retry budget is exhausted.`);
        this.failedTaskRetryAfter.set(key, now.getTime() + 5 * 60_000);
      }
      return;
    }
    const retryAt = previous.finishedAt.getTime() + 60_000 * 2 ** previous.retryCount;
    if (now.getTime() < retryAt) return;
    const queue = async () => {
      const current = await this.adminRepository.getRangeInstanceById(instance.id);
      if (!current || current.status !== 'destroy_failed' || current.lastJobId !== previous.id) return;
      if (current.instanceMode !== 'range') return;
      await this.adminRepository.queueRangeInstanceJob({ rangeInstanceId: current.id, jobType: 'destroy',
        triggeredBy: 'system:auto-expire', retryCount: previous.retryCount + 1,
        expectedStatus: 'destroy_failed', expectedOwnerUserId: current.ownerUserId, nextStatus: 'pending_destroy' });
    };
    if (instance.instanceMode === 'single') {
      await this.adminRepository.queueExpiredSingleInstanceDestroy({ rangeInstanceId: instance.id, now });
    } else await queue();
  }

  async process(jobId: string) {
    const source = await runInSystemCloudWorkspaceScope(async () => {
      const job = await this.adminRepository.getProvisionJobById(jobId);
      const instance = job ? await this.adminRepository.getRangeInstanceById(job.rangeInstanceId) : null;
      return { job, instance };
    });
    if (!source.job) return;
    if (source.instance && source.job.cloudWorkspaceId !== source.instance.cloudWorkspaceId) {
      throw new Error('Provision job and target instance belong to different cloud workspaces');
    }
    return runInExecutionCloudWorkspace(this.systemConfigService, source.job.cloudWorkspaceId,
      () => this.processInWorkspace(jobId), source.instance ? this.executionSource(source.instance) : undefined);
  }

  private async processInWorkspace(jobId: string) {
    const pendingJob = await this.adminRepository.getProvisionJobById(jobId);
    const instance = pendingJob ? await this.adminRepository.getRangeInstanceById(pendingJob.rangeInstanceId) : null;
    if (instance && pendingJob?.cloudWorkspaceId !== instance.cloudWorkspaceId) {
      throw new Error('Provision job and target instance belong to different cloud workspaces');
    }
    if (instance?.instanceMode === 'single' && instance.singleInstanceConfig?.executionBackend === 'opentofu'
      && pendingJob?.jobType !== 'refresh_status' && pendingJob?.jobType !== 'change_expiry' && !isPowerJob(pendingJob)) {
      const batchId = instance.singleInstanceBatchId;
      if (!batchId) throw new Error('OpenTofu single-instance job has no batch identity');
      const result = await this.adminRepository.tryWithSingleInstanceBatchProvisionLock(batchId, async lease => {
        await this.processPendingJob(jobId, instance, { batchId, assertCurrent: () => lease.assertHeld(), signal: lease.signal });
      });
      if (!result.acquired) this.failedTaskRetryAfter.set(`single-batch:${batchId}`, Date.now() + readWorkerPollIntervalMs());
      return;
    }
    await this.processPendingJob(jobId, instance);
  }

  private async processPendingJob(jobId: string, instance: RangeInstanceRecord | null, batchLease?: SingleInstanceOpenTofuBatchLease) {
    await batchLease?.assertCurrent();
    const claimedAt = new Date();
    const job = instance?.instanceMode === 'range'
      ? await this.adminRepository.claimRangeProvisionJob(jobId, claimedAt)
      : await this.adminRepository.claimProvisionJob(jobId, claimedAt);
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
    const heartbeat = setInterval(() => {
      for (const job of jobs) {
        if (inFlight.has(job.id)) continue;
        inFlight.add(job.id);
        void this.ownsProvisionJobClaim(job, mode).then(owned => {
          if (!owned) controller?.abort(new Error('Provision job claim was lost'));
        }).finally(() => inFlight.delete(job.id));
      }
    }, Math.max(1, Math.min(30_000, readInterruptedJobStaleAfterMs() / 3)));
    heartbeat.unref();
    return heartbeat;
  }

  private async ownsProvisionJobClaim(job: ProvisionJobRecord, mode: RangeInstanceRecord['instanceMode'] = 'range') {
    if (!job.startedAt) {
      return false;
    }

    try {
      return mode === 'range'
        ? await this.adminRepository.heartbeatRangeProvisionJob(job.id, job.startedAt, new Date())
        : await this.adminRepository.heartbeatProvisionJob(job.id, job.startedAt, new Date());
    } catch (error) {
      this.logger.error(`Provision job heartbeat failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  private async processClaimedJob(job: ProvisionJobRecord, batchLease?: SingleInstanceOpenTofuBatchLease, signal?: AbortSignal) {
    const instance = await this.adminRepository.getRangeInstanceById(job.rangeInstanceId);

    if (!instance) {
      await this.adminRepository.updateProvisionJob(job.id, {
        status: 'failed',
        finishedAt: new Date(),
        errorSummary: 'Range instance not found',
      });
      return;
    }

    if (instance.instanceMode === 'range') {
      if (!(await this.ownsProvisionJobClaim(job, instance.instanceMode))) return;
      await this.updateRangeForClaim(job, { errorSummary: null });
    }
    const reportStep = this.createStepReporter(job.id);
    if (job.jobType === 'change_expiry') {
      const assertClaim = async () => {
        signal?.throwIfAborted();
        if (!await this.ownsProvisionJobClaim(job, instance.instanceMode)) throw new Error('EXPIRY_CLAIM_LOST');
      };
      try {
        if (!this.instanceExpiry) throw new Error('EXPIRY_EXECUTOR_UNAVAILABLE');
        await this.instanceExpiry.execute(job, assertClaim);
      } catch (error) {
        await assertClaim();
        if (this.instanceExpiry) await this.instanceExpiry.fail(job, error);
        else await this.adminRepository.updateProvisionJob(job.id, { status: 'failed', finishedAt: new Date(), errorSummary: '回收时间执行器不可用，未修改云端时间。' });
      }
      await this.finalizeDispatchedOperation(job);
      return;
    }
    if (isPowerJob(job)) {
      const assertPowerClaim = async () => {
        signal?.throwIfAborted();
        if (!await this.ownsProvisionJobClaim(job, instance.instanceMode)) throw new Error('POWER_CLAIM_LOST');
        const current = await this.adminRepository.getRangeInstanceById(job.rangeInstanceId);
        if (!current || current.lastJobId !== job.id || current.status !== 'running' || current.powerControl?.jobId !== job.id) throw new Error('POWER_SOURCE_CHANGED');
      };
      try {
        if (!this.instancePower) throw new Error('POWER_EXECUTOR_UNAVAILABLE');
        await this.instancePower.execute(job, assertPowerClaim, job.topologySnapshot?.powerObserveOnly === true);
      } catch (error) {
        if (this.instancePower) await this.instancePower.fail(job, error, () => this.ownsProvisionJobClaim(job, instance.instanceMode).then(owned => { if (!owned) throw new Error('POWER_CLAIM_LOST'); }));
        else await this.adminRepository.updateProvisionJob(job.id, { status: 'failed', finishedAt: new Date(), errorSummary: '节省停机执行器不可用，未执行任何云端电源操作。' });
      }
      await this.finalizeDispatchedOperation(job);
      return;
    }
    if(job.jobType==='reset') {
      try {
        if(!this.nodeReset||instance.instanceMode!=='range') throw new Error('Node reset executor is unavailable');
        await this.nodeReset.execute(job,async()=>{signal?.throwIfAborted();if(!await this.ownsProvisionJobClaim(job, instance.instanceMode)) throw new Error('Node reset claim was lost');});
        if(!await this.ownsProvisionJobClaim(job, instance.instanceMode)) return;
        await this.updateRangeForClaim(job,{errorSummary:null});
        if(await this.adminRepository.updateRangeProvisionJob(job.id,job.startedAt!,{status:'succeeded',finishedAt:new Date(),errorSummary:null}))
          await this.finalizeDispatchedOperation(job,'succeeded');
      } catch(error) {
        if(!await this.ownsProvisionJobClaim(job, instance.instanceMode)) return;
        const message=error instanceof ConflictException?error.message:'节点重置未完成或结果待核验；不会重建实例或自动再次恢复系统盘。';
        await this.updateRangeForClaim(job,{errorSummary:message});
        if(await this.adminRepository.updateRangeProvisionJob(job.id,job.startedAt!,{status:'failed',finishedAt:new Date(),errorSummary:message}))
          await this.finalizeDispatchedOperation(job,'failed','NODE_RESET_FAILED');
      }
      return;
    }
    let rangeApplyStarted = false;
    let failedCreateCleanupInput: RangeProvisionDestroyInput | null = null;
    let failedCreateCleanupContext: { id: string; accountUid: string; regionId: string } | null = null;

    try {
      const effectiveJobType = this.resolveEffectiveJobType(job, instance);
      if (effectiveJobType === 'create' && instance.teachingAttemptId
        && await this.teachingClosures?.stopUnneededCreate(job)) {
        await this.finalizeDispatchedOperation(job, 'failed', 'TEACHING_ATTEMPT_CLOSED');
        return;
      }
      if(ResourceAlertReclaimer.handles(job)) {
        if(effectiveJobType!=='destroy'||!this.resourceAlertReclaimer) throw new Error('Confirmed inventory cleanup executor is unavailable');
        const assertCurrent=async()=>{signal?.throwIfAborted();await batchLease?.assertCurrent();if(!await this.ownsProvisionJobClaim(job, instance.instanceMode)) throw new Error('Confirmed cleanup claim was lost');};
        if(instance.instanceMode==='range') await this.updateRangeForClaim(job,{status:'destroying'});
        else if(!await this.adminRepository.commitSingleInstanceClaim(job,{status:'destroying'})) return;
        await this.runWorkerStep(reportStep,'verify_destroy',async()=>{await this.resourceAlertReclaimer!.execute(job,instance,assertCurrent);});
        await assertCurrent();
        if (instance.cloudProvider === 'openstack' && instance.cloudWorkspaceId && this.portMappings) {
          await this.portMappings.releaseAllMappingsForResourceId(instance.cloudWorkspaceId, instance.id).catch(() => undefined);
        }
        const summary=instance.resourceSummary?.executionContext?{mode:'opentofu' as const,creationAttempted:false,
          cloudReleaseDeadlines:instance.resourceSummary.cloudReleaseDeadlines,executionContext:instance.resourceSummary.executionContext}:null;
        if(instance.instanceMode==='range') {
          await this.updateRangeForClaim(job,{status:'destroyed',resourceSummary:summary,accessEntry:null,errorSummary:null});
          if(!await this.adminRepository.updateRangeProvisionJob(job.id,job.startedAt!,{status:'succeeded',finishedAt:new Date(),errorSummary:null})) return;
        } else if(!await this.adminRepository.commitSingleInstanceClaim(job,{status:'destroyed',resourceSummary:summary,accessEntry:null,errorSummary:null,
          singleInstanceConfig: instance.singleInstanceConfig ? { ...instance.singleInstanceConfig, opentofuCreateJobId: null } : null},
          {status:'succeeded',finishedAt:new Date(),errorSummary:null})) return;
        await this.finalizeDispatchedOperation(job,'succeeded');return;
      }
      const rangeContext = instance.instanceMode === 'range' ? { ...await this.resolveRangeAccountContext(instance, job) } : null;
      const runtimeConfig = rangeContext!;

      if (instance.instanceMode === 'single') {
        const current = await this.adminRepository.withSingleInstanceControlLock(async () => {
          let latest = await this.adminRepository.getRangeInstanceById(instance.id);
          if (latest && !latest.lastJobId) {
            const active = (await this.adminRepository.listProvisionJobs(instance.id)).filter(value => ['pending', 'running'].includes(value.status));
            if (active.length === 1 && active[0].id === job.id) latest = await this.adminRepository.updateRangeInstance(instance.id,{lastJobId:job.id});
          }
          return latest;
        });
        if (!current || current.lastJobId !== job.id || !(await this.ownsProvisionJobClaim(job, instance.instanceMode))
          || ['destroyed','create_failed'].includes(current.status) && job.jobType !== 'retry') {
          if (await this.ownsProvisionJobClaim(job, instance.instanceMode)) await this.adminRepository.updateProvisionJob(job.id,{status:'failed',finishedAt:new Date(),errorSummary:'Superseded single-instance job'});
          return;
        }
        await this.processSingleInstanceJob({
          job,
          instance: current,
          effectiveJobType,
          reportStep,
          batchLease,
        });
        return;
      }

      if (effectiveJobType === 'update') {
        // A restarted worker cannot infer that an earlier submitted apply made no changes.
        // Recover its native inventory and billing instead of running the saved plan again.
        if (job.retryCount > 0 && (await this.adminRepository.listProvisionJobStepLogs(job.id))
          .some(log => log.stepName === 'tofu_apply' && log.startedAt && !log.message?.startsWith('Dry-run'))) {
          rangeApplyStarted = true;
          throw new Error('Interrupted runtime topology update requires resource inventory recovery before another apply');
        }
        await this.processRangeInstanceUpdateJob({
          job,
          instance,
          runtimeConfig,
          accountContext: rangeContext!,
          onApplyStart: () => { rangeApplyStarted = true; },
          signal,
          reportStep,
        });
        if (!(await this.ownsProvisionJobClaim(job, instance.instanceMode))) {
          return;
        }
        if (!(await this.adminRepository.updateRangeProvisionJob(job.id, job.startedAt!, {
          status: 'succeeded', finishedAt: new Date(), errorSummary: null,
        }))) return;
        await this.finalizeDispatchedOperation(job, 'succeeded');
        this.scheduleGuestDnsVerification(instance, job);
        return;
      }

      if (effectiveJobType === 'destroy') {
        await this.processRangeDestroyJob(job, instance, rangeContext!, reportStep, signal);
        return;
      }

      const frozen = job.topologySnapshot?.operation === 'create' ? job.topologySnapshot : null;
      if (!frozen && !instance.templateId) {
        await this.failJob(job, instance, 'Template not found');
        return;
      }

      const template = !frozen && instance.templateId ? await this.adminRepository.getRangeTemplateById(instance.templateId) : null;

      if (!frozen && !template) {
        await this.failJob(job, instance, 'Template not found');
        return;
      }

      const sourceVersion = frozen ? null : instance.sourceTemplateVersionId
        ? await this.adminRepository.getRangeTemplateVersionById(instance.sourceTemplateVersionId)
        : template?.currentDraftVersion ?? template?.currentPublishedVersion;

      if (!frozen && instance.sourceTemplateVersionId && !sourceVersion) {
        await this.failJob(job, instance, 'Template source version not found');
        return;
      }

      const allowTemplateFallback = Boolean(!frozen && !instance.sourceTemplateVersionId && template
        && await this.shouldAllowTemplateFallback(instance, template, job.triggeredBy));
      const templateModulePath =
        frozen?.templateModulePath ?? sourceVersion?.modulePathOrRef ??
        (allowTemplateFallback ? template?.modulePathOrRef : null);
      const baseCompiledProvisionSpec =
        this.getCompiledProvisionSpec(frozen?.compiledProvisionSpec ?? sourceVersion?.compiledProvisionSpec) ??
        (allowTemplateFallback ? this.getCompiledProvisionSpec(template?.compiledProvisionSpec) : null) ??
        this.getCompiledProvisionSpec(instance.runtimeCompiledProvisionSpec);
      const baseCompiledSpec =
        this.getCompiledSpec(frozen?.compiledSpec ?? sourceVersion?.compiledSpec) ??
        (allowTemplateFallback ? this.getCompiledSpec(template?.compiledSpec) : null);
      const baseTopologyGraph =
        frozen?.topologyGraph ?? sourceVersion?.topologyGraph ??
        (allowTemplateFallback ? template?.topologyGraph : null) ??
        instance.runtimeTopologyGraph ??
        null;
      const baseTopologySpec =
        (frozen ? frozen.topologySpec as RangeTemplateTopologySpec : null) ??
        compiledInstanceTopology(baseCompiledProvisionSpec, baseCompiledSpec) ??
        sourceVersion?.topologySpec ??
        (allowTemplateFallback ? template?.topologySpec : null);

      if (!templateModulePath) {
        await this.failJob(job, instance, 'Template module path not found');
        return;
      }

      if (!baseTopologySpec && !baseCompiledSpec && !baseCompiledProvisionSpec) {
        await this.failJob(job, instance, 'Template provisioning blueprint not found');
        return;
      }

      const compiledProvisionSpec = baseCompiledProvisionSpec;
      const compiledSpec = baseCompiledSpec;
      const topologySpec = baseTopologySpec;
      const topologyGraph = baseTopologyGraph;
      const accountContext = rangeContext!;

      if (effectiveJobType === 'create') {
        await this.runWorkerStep(reportStep, 'prepare', async () => {
          await this.updateRangeForClaim(job, { status: 'creating' });
        });

        const billingTags = buildBillingTags({
          billingScope: instance.ownerUserId ? 'user' : 'platform',
          ownerUserId: instance.ownerUserId,
          rangeInstanceId: instance.id,
          singleInstanceBatchId: instance.singleInstanceBatchId ?? null,
          platformResourceType: 'range',
          billingStartAt: new Date(),
        });
        if (accountContext.cloudAccountContextId && accountContext.accountUid) {
          failedCreateCleanupContext = { id: accountContext.cloudAccountContextId, accountUid: accountContext.accountUid, regionId: accountContext.defaultRegion };
        }
        failedCreateCleanupInput = {
          rangeInstanceId: instance.id,
          expiresAt: instance.expiresAt?.toISOString(),
          templateModulePath,
          allocatedCidr: instance.allocatedCidr,
          runtimeConfig,
          runtimeCredentials: frozen?.runtimeCredentials ?? instance.runtimeCredentials ?? undefined,
          topologyGraph,
          topologySpec,
          compiledProvisionSpec,
          compiledSpec,
          billingTags: { ...billingTags, PlatformCreateJobId: job.id, CloudProvider: accountContext.provider, ...(accountContext.cloudAccountContextId ? { CloudAccountContextId: accountContext.cloudAccountContextId, CloudAccountUid: accountContext.accountUid!, ExecutionBackend: 'opentofu' } : {}) },
          requirePersistedState: await this.rangeHasApplyEvidence(instance, job),
          signal,
        };
        if (!(await this.ownsProvisionJobClaim(job, instance.instanceMode))) {
          return;
        }
        if (instance.teachingAttemptId || frozen?.teachingRangeLaunchRequestId) {
          if (!instance.teachingAttemptId || !frozen?.teachingRangeLaunchRequestId || !this.teachingClosures) throw new Error('Teaching range launch requires its published-task source verifier');
        } else if (frozen) await this.assertRangeSnapshotImages(instance, frozen);
        const replayApproval = (job.jobType === 'retry' || job.retryCount > 0) && topologyGraph && compiledProvisionSpec
          ? resolveReplayCreateApproval(instance, { topologyGraph: topologyGraph as Record<string, unknown>,
              compiledProvisionSpec: compiledProvisionSpec as Record<string, unknown> } as ProvisionJobTopologySnapshot)
          : null;
        const result = await this.rangeProvisioner.create({
          ...failedCreateCleanupInput,
          knownResourceSummary: (await this.adminRepository.getRangeInstanceById(instance.id))?.resourceSummary ?? undefined,
          preserveWorkspaceState: job.jobType === 'retry' || job.retryCount > 0,
          ...(replayApproval ? { changeApproval: replayApproval } : {}),
          onExecutionZoneSelected: zoneId => this.freezeRangeExecutionZone(job, accountContext, zoneId, signal),
          onHostCreationPhase: deadlines => this.persistHostCloudReleaseDeadlines(job, deadlines, signal),
          onResourceCreated: event => this.persistRangeCreationReceipt(job, instance, accountContext, event, signal),
          onApplyStart: async () => {
            if (instance.teachingAttemptId && await this.teachingClosures?.stopUnneededCreate(job, true)) {
              await this.finalizeDispatchedOperation(job, 'failed', 'TEACHING_ATTEMPT_CLOSED');
              throw new Error('Teaching attempt closed before range apply');
            }
            // Only a persisted apply intent proves this run reached the cloud
            // phase; a failed write must not disable applied-workspace retention.
            await this.recordRangeApplyStart(instance, job, accountContext, signal);
            failedCreateCleanupInput!.requirePersistedState = true;
            rangeApplyStarted = true;
          },
          reportStep,
        });

        if (!(await this.ownsProvisionJobClaim(job, instance.instanceMode))) {
          return;
        }

        await this.runWorkerStep(reportStep, 'persist_access_entry', async () => {
          const current = await this.adminRepository.getRangeInstanceById(instance.id);
          const mergedSummary: RangeResourceSummary = { ...result.resourceSummary,
            creationAttempted: current?.resourceSummary?.creationAttempted, executionContext: current?.resourceSummary?.executionContext };
          const capturedDisks = mergedSummary.mode !== 'dry-run' && Object.keys(mergedSummary.hostIds ?? {}).length > 0;
          const resourceSummary = await this.captureRangeDisks(job, instance, mergedSummary, accountContext, false);
          if (!capturedDisks) {
            await this.updateRangeForClaim(job, {
              status: 'creating',
              runtimeTopologyGraph:
                frozen?.topologyGraph ?? sourceVersion?.topologyGraph ??
                (allowTemplateFallback ? template?.topologyGraph : null) ??
                instance.runtimeTopologyGraph ??
                null,
              runtimeScenarioTemplateSpec:
                frozen?.scenarioTemplateSpec ?? sourceVersion?.scenarioTemplateSpec ??
                (allowTemplateFallback ? template?.scenarioTemplateSpec : null) ??
                instance.runtimeScenarioTemplateSpec ??
                null,
              runtimeCompiledProvisionSpec:
                baseCompiledProvisionSpec ??
                instance.runtimeCompiledProvisionSpec ??
                null,
              runtimeCredentials: frozen?.runtimeCredentials ?? instance.runtimeCredentials ?? null,
              accessEntry: result.accessEntry,
              resourceSummary,
              errorSummary: null,
            });
            await this.recordRangeResourceInventory(job, resourceSummary);
            await syncRangeInstanceBillingLedger({
              repository: this.adminRepository,
              instance,
              regionId: accountContext.defaultRegion,
              cloudAccountUid: accountContext.accountUid,
              resourceSummary,
              sourceProvisionJobId: job.id,
              billingStartAt: instance.createdAt,
            });
            await this.updateRangeForClaim(job, { status: 'running' });
          } else {
            // captureRangeDisks already recorded inventory and synced billing for the exact final resourceSummary.
            await this.updateRangeForClaim(job, {
              status: 'running',
              runtimeTopologyGraph:
                frozen?.topologyGraph ?? sourceVersion?.topologyGraph ??
                (allowTemplateFallback ? template?.topologyGraph : null) ??
                instance.runtimeTopologyGraph ??
                null,
              runtimeScenarioTemplateSpec:
                frozen?.scenarioTemplateSpec ?? sourceVersion?.scenarioTemplateSpec ??
                (allowTemplateFallback ? template?.scenarioTemplateSpec : null) ??
                instance.runtimeScenarioTemplateSpec ??
                null,
              runtimeCompiledProvisionSpec:
                baseCompiledProvisionSpec ??
                instance.runtimeCompiledProvisionSpec ??
                null,
              runtimeCredentials: frozen?.runtimeCredentials ?? instance.runtimeCredentials ?? null,
              accessEntry: result.accessEntry,
              resourceSummary,
              errorSummary: null,
            });
          }
          if (accountContext.provider === 'openstack' && this.portMappings) {
            const wsId = instance.cloudWorkspaceId ?? current?.cloudWorkspaceId;
            if (wsId) {
              await this.portMappings
                .syncRangeMappings({
                  cloudWorkspaceId: wsId,
                  rangeInstanceId: instance.id,
                  accessEntry: result.accessEntry,
                  resourceSummary,
                  runtimeCredentials: frozen?.runtimeCredentials ?? instance.runtimeCredentials ?? null,
                  providerConfig: accountContext.providerConfig,
                })
                .catch((err) => {
                  this.logger.warn(
                    `Failed to sync OpenStack platform port mappings for range ${instance.id}: ${
                      err instanceof Error ? err.message : String(err)
                    }`,
                  );
                });
            }
          }
        });
      }

      if (!(await this.ownsProvisionJobClaim(job, instance.instanceMode))) {
        return;
      }
      if (!(await this.adminRepository.updateRangeProvisionJob(job.id, job.startedAt!, {
        status: 'succeeded', finishedAt: new Date(), errorSummary: null,
      }))) return;
      await this.finalizeDispatchedOperation(job, 'succeeded');
      this.scheduleGuestDnsVerification(instance, job);
    } catch (error) {
      if (!(await this.ownsProvisionJobClaim(job, instance.instanceMode))) {
        return;
      }
      const current = await this.adminRepository.getRangeInstanceById(instance.id);
      if (instance.instanceMode === 'single' && (instance.singleInstanceConfig?.executionBackend === 'opentofu'
        || current?.singleInstanceConfig?.nativeCreateJobId || current?.singleInstanceConfig?.opentofuCreateJobId)) {
        const committed = await this.adminRepository.commitSingleInstanceClaim(job, {
          status: 'destroy_failed', errorSummary: 'Instance execution was interrupted after cloud creation may have started; recovery is required before retry',
        }, { status: 'failed', finishedAt: new Date(), errorSummary: 'Instance execution requires state recovery' });
        if (committed) await this.finalizeDispatchedOperation(job, 'failed', 'PROVISIONING_FAILED');
        return;
      }
      if (instance.instanceMode === 'range' && job.jobType === 'update' && rangeApplyStarted && current?.resourceSummary?.executionContext) {
        try {
          const context = await this.resolveRangeAccountContext(current, job);
          await this.captureRangeResources(job, current, { rangeInstanceId: current.id,
            templateModulePath: current.templateModulePathSnapshot ?? '', allocatedCidr: current.allocatedCidr,
            // A cancelled apply must not suppress the inventory of its already allocated resources.
            runtimeConfig: context, requirePersistedState: true }, context);
        } catch (captureError) {
          this.logger.error(`Range update inventory needs recovery: ${captureError instanceof Error ? captureError.message : 'unknown error'}`);
        }
      }
      const createFailureMessage = error instanceof Error ? error.message : 'Unknown provisioning error';
      // A failure that never reached this attempt's apply step may not destroy an
      // already-applied workspace: keep its state and inventory for recovery.
      const retainAppliedWorkspace = Boolean(failedCreateCleanupInput?.requirePersistedState) && !rangeApplyStarted;
      const cleanupFailureMessage = failedCreateCleanupInput && !retainAppliedWorkspace
        ? await this.cleanupFailedRangeCreate({
            instance,
            job,
            cloudContext: failedCreateCleanupContext,
            cleanupInput: failedCreateCleanupInput,
            reportStep,
          })
        : null;
      const message = appendCleanupFailureMessage(createFailureMessage, retainAppliedWorkspace
        ? 'The already-applied workspace was preserved; recovery is required without automatic cleanup'
        : cleanupFailureMessage);

      const needsRecovery = retainAppliedWorkspace || cleanupFailureMessage || (job.jobType === 'update' ? rangeApplyStarted
        : !failedCreateCleanupInput && (current?.resourceSummary?.creationAttempted || current?.resourceSummary?.mode === 'opentofu'));
      await this.failJob(job, instance, message, needsRecovery ? 'destroy_failed' : undefined);
    }
  }

  private async updateRangeForClaim(job: ProvisionJobRecord, input: Parameters<AdminRepository['updateRangeInstance']>[1]) {
    const updated = job.startedAt && await this.adminRepository.updateRangeInstanceForProvisionJob(job.id, job.startedAt, input);
    if (!updated) throw new Error('Range operation claim is no longer active');
    return updated;
  }

  private async assertRangeSnapshotImages(instance: RangeInstanceRecord, snapshot: ProvisionJobTopologySnapshot, onlyHostKeys?: string[]) {
    const owner = instance.ownerUserId ? await this.adminRepository.getPlatformUserById(instance.ownerUserId) : undefined;
    const templates = new RangeTemplatesService(this.adminRepository, this.systemConfigService);
    if (onlyHostKeys) {
      await templates.assertTopologyGraphEcsImageSelections({ nodes: (snapshot.topologyGraph.nodes as any[]).filter(node => node.kind === 'ecs' && onlyHostKeys.includes(node.id)) }, owner ?? undefined);
      return;
    }
    await templates.assertTemplateEcsImageSelections({
      ...snapshot, topologySpec: snapshot.topologySpec as RangeTemplateTopologySpec,
    }, owner ?? undefined);
  }

  private async processRangeDestroyJob(job: ProvisionJobRecord, instance: RangeInstanceRecord,
    accountContext: Awaited<ReturnType<ProvisioningWorkerService['resolveAccountContext']>>, reportStep: RangeProvisionStepReporter, signal?: AbortSignal) {
    if (!(await this.ownsProvisionJobClaim(job))) return;
    await this.runWorkerStep(reportStep, 'prepare', async () => { await this.updateRangeForClaim(job, { status: 'destroying' }); });
    const cleanupInput: RangeProvisionDestroyInput = {
      rangeInstanceId: instance.id, templateModulePath: instance.templateModulePathSnapshot ?? '',
      allocatedCidr: instance.allocatedCidr, runtimeConfig: accountContext, reportStep, signal,
      ...this.rangeRecoveryAssertions(job, instance, signal, accountContext),
      requirePersistedState: await this.rangeHasApplyEvidence(instance, job),
      billingTags: accountContext.cloudAccountContextId ? { CloudAccountContextId: accountContext.cloudAccountContextId, CloudAccountUid: accountContext.accountUid!, PlatformScope: instance.ownerUserId ? 'user' : 'platform', ...(instance.ownerUserId ? { PlatformUserId: instance.ownerUserId } : {}) } : undefined,
    };
    const evidence = await this.captureRangeResources(job, instance, cleanupInput, accountContext);
    cleanupInput.knownResourceSummary = evidence.resourceSummary ?? undefined;
    cleanupInput.verifyUnresolvedApplyAbsence = intent => this.verifyAlibabaUnknownApplyAbsent(evidence, job, accountContext, intent, signal);
    await this.rangeProvisioner.destroy(cleanupInput);
    await this.runWorkerStep(reportStep, 'verify_destroy', async () => { await this.verifyDestroyCompletion(evidence, accountContext); });
    if (!(await this.ownsProvisionJobClaim(job))) return;
    await releaseRangeInstanceBillingLedger(this.adminRepository, evidence, new Date());
    if (accountContext.provider === 'openstack' && instance.cloudWorkspaceId && this.portMappings) {
      await this.portMappings
        .releaseMappingsForResource(instance.cloudWorkspaceId, ['range_dnat', 'range_vm', 'single_vm'], instance.id)
        .catch(() => undefined);
    }
    await this.updateRangeForClaim(job, { status: 'destroyed', accessEntry: null,
      resourceSummary: evidence.resourceSummary?.executionContext ? { mode: 'opentofu', creationAttempted: false,
        cloudReleaseDeadlines: evidence.resourceSummary.cloudReleaseDeadlines,
        executionContext: evidence.resourceSummary.executionContext } : null, errorSummary: null });
    if (!(await this.adminRepository.updateRangeProvisionJob(job.id, job.startedAt!, {
      status: 'succeeded', finishedAt: new Date(), errorSummary: null,
    }))) return;
    await this.finalizeDispatchedOperation(job, 'succeeded');
  }

  private async processRangeInstanceUpdateJob(input: {
    job: ProvisionJobRecord;
    instance: RangeInstanceRecord;
    runtimeConfig: SystemCloudAccountContext;
    reportStep: RangeProvisionStepReporter;
    accountContext: Awaited<ReturnType<ProvisioningWorkerService['resolveAccountContext']>>;
    onApplyStart: () => void;
    signal?: AbortSignal;
  }) {
    const topologySnapshot = this.readUpdateTopologySnapshot(input.job.topologySnapshot);
    const checkTeaching = async () => {
      if (input.job.topologySnapshot?.teachingMaintenance || input.instance.teachingAttemptId) {
        if (!this.teachingClosures) throw new Error('Teaching update authorization unavailable');
        await this.teachingClosures.checkTopologyDispatch(input.job);
      }
    };
    await checkTeaching();

    if (!topologySnapshot) {
      throw new Error('Update job topology snapshot is missing or invalid');
    }

    await this.runWorkerStep(input.reportStep, 'prepare', async () => {
      await this.updateRangeForClaim(input.job, { errorSummary: null });
    });

    if (!(await this.ownsProvisionJobClaim(input.job))) {
      return;
    }
    const beforeUpdate = await this.adminRepository.getRangeInstanceById(input.instance.id);
    if (!beforeUpdate) throw new Error('Range instance disappeared before topology update');
    if (beforeUpdate.expiresAt && beforeUpdate.expiresAt <= new Date()) throw new Error('Range expired before runtime topology update');
    await verifiedExpiryEdit(this.adminRepository, beforeUpdate);
    const approval = (topologySnapshot as ProvisionJobTopologySnapshot & { changeApproval?: RangeChangeApproval }).changeApproval;
    assertExistingHostBootstrapUnchanged(beforeUpdate, topologySnapshot.topologyGraph);
    if (this.rangeProvisioner.mode === 'opentofu' && !approval) throw new Error('Runtime topology update requires its confirmed preview');
    if (approval && rangeChangeDigest(approval) !== rangeChangeDigest(buildRangeChangeApproval(beforeUpdate, topologySnapshot))) throw new Error('Runtime topology update no longer matches its confirmed preview');
    if (topologySnapshot.operation) await this.assertRangeSnapshotImages(beforeUpdate, topologySnapshot, approval?.addedHostKeys);
    const beforeResources = beforeUpdate?.resourceSummary
      ? await this.captureRangeDisks(input.job, beforeUpdate, beforeUpdate.resourceSummary, input.accountContext, true) : null;
    const result = await this.rangeProvisioner.create({
      rangeInstanceId: input.instance.id,
      ...(beforeResources ? { knownResourceSummary: beforeResources } : {}),
      expiresAt: input.instance.expiresAt?.toISOString(),
      ...(approval ? { changeApproval: approval } : {}),
      templateModulePath: topologySnapshot.templateModulePath,
      allocatedCidr: input.instance.allocatedCidr,
      preserveWorkspaceState: true,
      onExecutionZoneSelected: zoneId => this.freezeRangeExecutionZone(input.job, input.accountContext, zoneId, input.signal),
      onHostCreationPhase: deadlines => this.persistHostCloudReleaseDeadlines(input.job, deadlines, input.signal),
      onResourceCreated: event => this.persistRangeCreationReceipt(input.job, input.instance, input.accountContext, event, input.signal),
      requirePersistedState: true,
      signal: input.signal,
      onApplyStart: async () => {
        await checkTeaching();
        const current = await this.adminRepository.getRangeInstanceById(input.instance.id);
        if (!current || current.expiresAt && current.expiresAt <= new Date() || approval && rangeChangeDigest(approval) !== rangeChangeDigest(buildRangeChangeApproval(current, topologySnapshot))) throw new Error('Runtime topology identity or expiry changed before cloud apply');
        await this.recordRangeApplyStart(input.instance, input.job, input.accountContext, input.signal); input.onApplyStart();
      },
      runtimeConfig: input.runtimeConfig,
      runtimeCredentials: topologySnapshot.runtimeCredentials ?? input.instance.runtimeCredentials ?? undefined,
      topologyGraph: topologySnapshot.topologyGraph,
      topologySpec: topologySnapshot.topologySpec as RangeTemplateTopologySpec,
      compiledProvisionSpec: topologySnapshot.compiledProvisionSpec,
      compiledSpec: topologySnapshot.compiledSpec as RangeTemplateCompiledSpec,
      billingTags: { PlatformCreateJobId: input.job.id, CloudProvider: input.accountContext.provider, CloudAccountContextId: input.accountContext.cloudAccountContextId!, CloudAccountUid: input.accountContext.accountUid!, ExecutionBackend: 'opentofu', ...buildBillingTags({
        billingScope: input.instance.ownerUserId ? 'user' : 'platform',
        ownerUserId: input.instance.ownerUserId,
        rangeInstanceId: input.instance.id,
        singleInstanceBatchId: input.instance.singleInstanceBatchId ?? null,
        platformResourceType: 'range',
        billingStartAt: new Date(),
      }) },
      reportStep: input.reportStep,
    });

    if (!(await this.ownsProvisionJobClaim(input.job))) {
      return;
    }
    await this.runWorkerStep(input.reportStep, 'persist_update_result', async () => {
      const current = await this.adminRepository.getRangeInstanceById(input.instance.id);
      let resourceSummary = await this.captureRangeDisks(input.job, input.instance, { ...result.resourceSummary,
        retiredResources: retiredResourceInventory(beforeResources, result.resourceSummary),
        diskInventoryHostIds: beforeResources?.diskInventoryHostIds,
        creationAttempted: current?.resourceSummary?.creationAttempted, executionContext: current?.resourceSummary?.executionContext },
        input.accountContext, false, { previousResourceSummary: beforeResources });
      resourceSummary = { ...resourceSummary, retiredResources: retiredResourceInventory(beforeResources, resourceSummary) };
      await this.updateRangeForClaim(input.job, { resourceSummary });
      await this.recordRangeResourceInventory(input.job, resourceSummary);
      await syncRangeInstanceBillingLedger({ repository: this.adminRepository, instance: input.instance,
        regionId: input.accountContext.defaultRegion, cloudAccountUid: input.accountContext.accountUid,
        resourceSummary, previousResourceSummary: beforeResources, sourceProvisionJobId: input.job.id, billingStartAt: input.instance.createdAt });
      if (resourceSummary.retiredResources) {
        const remaining = await this.findResidualCloudResources(resourceSummary.retiredResources, input.runtimeConfig);
        if (remaining.length) throw new Error(`Replaced range resources remain after update: ${remaining.join(', ')}`);
        const retiredIds = retiredBillableIds(resourceSummary.retiredResources);
        for (const ledger of await this.adminRepository.listBillingLedgerResources({ rangeInstanceId: input.instance.id })) {
          if (retiredIds.has(ledger.cloudResourceId) && ledger.regionId === input.accountContext.defaultRegion
            && ledger.cloudAccountUid === input.accountContext.accountUid && ledger.ownerUserId === input.instance.ownerUserId && !ledger.releasedAt) {
            if (!(await this.ownsProvisionJobClaim(input.job))) throw new Error('Range operation claim is no longer active');
            await this.adminRepository.updateBillingLedgerResource(ledger.id, { releasedAt: new Date() });
          }
        }
        resourceSummary = { ...resourceSummary, retiredResources: null };
      }
      await this.adminRepository.completeRangeInstanceDraftApply(input.instance.id, {
        runtimeTopologyGraph: topologySnapshot.topologyGraph,
        runtimeScenarioTemplateSpec: topologySnapshot.scenarioTemplateSpec,
        runtimeCompiledProvisionSpec: topologySnapshot.compiledProvisionSpec,
        expectedDraftRevision: topologySnapshot.draftRevision,
        provisionJobId: input.job.id, claimStartedAt: input.job.startedAt!,
        runtimeCredentials: topologySnapshot.runtimeCredentials ?? input.instance.runtimeCredentials ?? null,
        accessEntry: result.accessEntry,
        resourceSummary,
        errorSummary: null,
      });
      if (input.accountContext.provider === 'openstack' && this.portMappings) {
        const wsId = input.instance.cloudWorkspaceId ?? current?.cloudWorkspaceId;
        if (wsId) {
          await this.portMappings
            .syncRangeMappings({
              cloudWorkspaceId: wsId,
              rangeInstanceId: input.instance.id,
              accessEntry: result.accessEntry,
              resourceSummary,
              runtimeCredentials: topologySnapshot.runtimeCredentials ?? input.instance.runtimeCredentials ?? null,
              providerConfig: input.accountContext.providerConfig,
            })
            .catch((err) => {
              this.logger.warn(
                `Failed to re-sync OpenStack platform port mappings after update for range ${input.instance.id}: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            });
        }
      }
    });
  }

  private readUpdateTopologySnapshot(value: unknown): ProvisionJobTopologySnapshot | null {
    const snapshot = this.readJsonObject(value);

    if (!snapshot) {
      return null;
    }

    const draftRevision = snapshot.draftRevision;
    const topologyGraph = this.readJsonObject(snapshot.topologyGraph);
    const topologySpec = this.readJsonObject(snapshot.topologySpec);
    const scenarioTemplateSpec = this.readJsonObject(snapshot.scenarioTemplateSpec);
    const compiledProvisionSpec = this.readJsonObject(snapshot.compiledProvisionSpec);
    const compiledSpec = this.readJsonObject(snapshot.compiledSpec);
    const templateModulePath = typeof snapshot.templateModulePath === 'string'
      ? snapshot.templateModulePath.trim()
      : '';

    if (
      typeof draftRevision !== 'number' ||
      !Number.isInteger(draftRevision) ||
      draftRevision < 1 ||
      !topologyGraph ||
      !topologySpec ||
      !scenarioTemplateSpec ||
      !compiledProvisionSpec ||
      !compiledSpec ||
      !templateModulePath ||
      !Array.isArray(topologyGraph.nodes) ||
      !Array.isArray(topologyGraph.edges) ||
      typeof topologySpec.vpcCidr !== 'string' ||
      !Array.isArray(topologySpec.networkZones) ||
      !Array.isArray(topologySpec.hosts) ||
      !this.readJsonObject(topologySpec.publicEntry) ||
      !this.readJsonObject(scenarioTemplateSpec.metadata) ||
      !this.readJsonObject(scenarioTemplateSpec.topology) ||
      !Array.isArray(scenarioTemplateSpec.networkZones) ||
      !Array.isArray(scenarioTemplateSpec.hosts) ||
      !this.readJsonObject(compiledProvisionSpec.topology) ||
      !Array.isArray(compiledProvisionSpec.networkZones) ||
      !Array.isArray(compiledProvisionSpec.hosts) ||
      !Array.isArray(compiledSpec.resources) ||
      !this.readJsonObject(compiledSpec.topology)
    ) {
      return null;
    }

    return {
      draftRevision,
      topologyGraph,
      topologySpec,
      scenarioTemplateSpec,
      compiledProvisionSpec,
      compiledSpec,
      templateModulePath,
      ...(snapshot.runtimeCredentials ? { runtimeCredentials: snapshot.runtimeCredentials as ProvisionJobTopologySnapshot['runtimeCredentials'] } : {}),
      ...(snapshot.operation === 'update' ? { operation: 'update' as const } : {}),
      ...(snapshot.changeApproval ? { changeApproval: snapshot.changeApproval as RangeChangeApproval } : {}),
    };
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
      const pendingJobs = await this.adminRepository.listPendingProvisionJobs({ limit: 100, now, after, instanceMode });
      if (!pendingJobs.length) break;
      if (allowed === undefined) {
        const spaces = await listExecutionCloudWorkspaces(this.systemConfigService);
        allowed = spaces ? new Set(spaces.map(space => space.id)) : null;
        spaceProviderById = spaces ? new Map(spaces.map(space => [space.id, space.provider])) : new Map();
      }
      const instances = await this.adminRepository.listProvisioningInstancesByIds([...new Set(pendingJobs.map(job => job.rangeInstanceId))]);
      const instancesById = new Map(instances.map(instance => [instance.id, instance]));
      for (const job of pendingJobs) {
        if (this.activeRangeInstanceIds.size >= this.rangeConcurrency && this.activeSingleBatchIds.size >= this.singleBatchConcurrency) break;
        if (allowed && (!job.cloudWorkspaceId || !allowed.has(job.cloudWorkspaceId))) continue;
        if (this.failedTaskRetryAfter.has(job.id)) continue;
        const instance = instancesById.get(job.rangeInstanceId);
        if (!instance || instance.cloudWorkspaceId !== job.cloudWorkspaceId) continue;
        const slotScope = {
          cloudProvider: ((job.cloudWorkspaceId ? spaceProviderById?.get(job.cloudWorkspaceId) : undefined) ??
            instance.cloudProvider) as RangeInstanceRecord['cloudProvider'] | undefined,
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
      const last = pendingJobs[pendingJobs.length - 1];
      after = { createdAt: last.createdAt, id: last.id };
      if (pendingJobs.length < 100) break;
    }
    return started;
  }

  private async rangeHasApplyEvidence(instance: RangeInstanceRecord, job: ProvisionJobRecord) {
    if (instance.resourceSummary?.mode === 'dry-run') return false;
    if (instance.resourceSummary?.creationAttempted || this.rangeSummaryHasIds(instance.resourceSummary)) return true;
    const jobs = await this.adminRepository.listProvisionJobs(instance.id);
    const logsByJob = new Map(await Promise.all(jobs.map(async previous =>
      [previous.id, await this.adminRepository.listProvisionJobStepLogs(previous.id)] as const)));
    const destroyedThrough = Math.max(0, ...jobs.filter(previous => previous.status === 'succeeded'
      && ['destroy', 'retry'].includes(previous.jobType) && previous.finishedAt
      && logsByJob.get(previous.id)!.some(log => log.stepName === 'verify_destroy' && log.status === 'succeeded'))
      .map(previous => previous.finishedAt!.getTime()));
    for (const previous of jobs) {
      if (previous.finishedAt && previous.finishedAt.getTime() <= destroyedThrough) continue;
      const logs = logsByJob.get(previous.id)!;
      const cleanup = logs.find(log => { const proof = readFailedCreateCleanupProof(log.message);
        return log.stepName === FAILED_CREATE_CLEANUP_PROOF_STEP && log.status === 'succeeded'
          && proof?.rangeInstanceId === instance.id && proof.provisionJobId === previous.id
          && proof.claimStartedAt === previous.startedAt?.toISOString(); });
      if (!cleanup && logs.some(log => log.stepName === 'tofu_apply' && !log.message?.startsWith('Dry-run'))) return true;
    }
    return false;
  }

  private rangeSummaryHasIds(summary: RangeResourceSummary | null): boolean {
    return Boolean(summary && (this.rangeSummaryHasIds(summary.retiredResources ?? null) || summary.vpcId || summary.eipAllocationId
      || ['hostIds','systemDiskIds','dataDiskIds','unverifiedDiskIds','routeTableIds','subnetIds','networkAclIds','securityGroupIds','secondaryNetworkInterfaceIds','natGatewayIds','snatEntryIds','dnatEntryIds','eipAllocationIds']
        .some(field => Object.values((summary as any)[field] ?? {}).some(Boolean))));
  }

  private async resolveRangeAccountContext(instance: RangeInstanceRecord, job: ProvisionJobRecord) {
    if (!['alibaba_cloud','tencent_cloud','openstack'].includes(instance.cloudProvider)) throw new Error('This cloud provider is not enabled for range provisioning or recovery');
    const bound = instance.resourceSummary?.executionContext;
    if (this.rangeProvisioner.mode === 'dry-run') {
      if (instance.resourceSummary?.creationAttempted || bound || (instance.resourceSummary?.mode !== 'dry-run' && this.rangeSummaryHasIds(instance.resourceSummary)))
        throw new Error('Dry-run cannot operate on a range with real cloud creation evidence');
      return this.resolveAccountContext();
    }
    if (bound) {
      const service = this.systemConfigService;
      const context = typeof service.getExecutionAccountContext === 'function'
        ? await service.getExecutionAccountContext({ cloudAccountContextId: bound.cloudAccountContextId }) : process.env.NODE_ENV === 'test' && typeof service.getAccountContextById === 'function' ? await service.getAccountContextById(bound.cloudAccountContextId) : await this.resolveAccountContext();
      if (context.provider !== instance.cloudProvider || bound.provider && bound.provider !== context.provider) throw new Error('Range source cloud provider does not match the provisioner');
      if (!context.accountUidResolved || context.accountUid !== bound.cloudAccountUid || context.cloudAccountContextId !== bound.cloudAccountContextId
        || context.defaultRegion !== bound.regionId || (context.provider !== 'openstack' && !bound.zoneId))
        throw new Error('Range execution account no longer matches its frozen cloud identity');
      return { ...context, defaultZoneId: bound.zoneId };
    }
    if (await this.rangeHasApplyEvidence(instance, job) || ['destroy','update'].includes(this.resolveEffectiveJobType(job, instance)))
      throw new Error('Range has no verified source account binding; manual resource recovery is required');
    const context = await this.resolveAccountContext();
    if (context.provider !== instance.cloudProvider || !context.accountUidResolved || !context.accountUid || !context.cloudAccountContextId
      || !context.accessKeyId || !context.accessKeySecret || !context.defaultRegion || (context.provider !== 'openstack' && !context.defaultZoneId))
      throw new Error('A verified cloud account context is required before range provisioning');
    await this.updateRangeForClaim(job, { resourceSummary: { mode: 'opentofu', creationAttempted: false,
      executionContext: { provider: context.provider, cloudAccountContextId: context.cloudAccountContextId, cloudAccountUid: context.accountUid,
        regionId: context.defaultRegion, zoneId: context.defaultZoneId } } });
    return context;
  }

  private async recordRangeApplyStart(instance: RangeInstanceRecord, job: ProvisionJobRecord,
    context: Awaited<ReturnType<ProvisioningWorkerService['resolveAccountContext']>>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!(await this.ownsProvisionJobClaim(job))) throw new Error('Range operation claim is no longer active');
    const current = await this.adminRepository.getRangeInstanceById(instance.id);
    if (!current || current.expiresAt && current.expiresAt <= new Date()) throw new Error('Range expired before cloud creation started');
    if (!context.cloudAccountContextId || !context.accountUid) throw new Error('Range execution account is not verified');
    await this.updateRangeForClaim(job, { resourceSummary: { ...current.resourceSummary, mode: 'opentofu', creationAttempted: true,
      executionContext: current.resourceSummary?.executionContext ?? { provider: context.provider, cloudAccountContextId: context.cloudAccountContextId, cloudAccountUid: context.accountUid,
        regionId: context.defaultRegion, zoneId: context.defaultZoneId } } });
    signal?.throwIfAborted();
  }

  private async freezeRangeExecutionZone(job: ProvisionJobRecord, context: SystemCloudAccountContext,
    zoneId: string, signal?: AbortSignal, recoveringProvenState = false) {
    signal?.throwIfAborted();
    if (typeof zoneId !== 'string' || !zoneId.startsWith(`${context.defaultRegion}-`)
      || !/^[a-z0-9-]+$/.test(zoneId) || !await this.ownsProvisionJobClaim(job))
      throw new Error('Range execution zone requires its original region and active claim');
    const current = await this.adminRepository.getRangeInstanceById(job.rangeInstanceId);
    const bound = current?.resourceSummary?.executionContext;
    if (!current || !bound || bound.cloudAccountUid !== context.accountUid
      || bound.cloudAccountContextId !== context.cloudAccountContextId || bound.regionId !== context.defaultRegion
      || current.cloudProvider !== context.provider || bound.provider && bound.provider !== context.provider)
      throw new Error('Range execution zone differs from its frozen cloud identity');
    if (bound.zoneId !== zoneId) {
      if (job.topologySnapshot?.teachingRangeLaunchRequestId && !recoveringProvenState)
        throw new Error('Published teaching ranges require their frozen execution zone');
      if (!recoveringProvenState && await this.rangeHasApplyEvidence(current, job))
        throw new Error('Range execution zone cannot change after cloud apply');
      await this.updateRangeForClaim(job, { resourceSummary: { ...current.resourceSummary!,
        executionContext: { ...bound, zoneId } } });
    }
    context.defaultZoneId = zoneId;
    signal?.throwIfAborted();
  }

  private async persistRangeCreationReceipt(job: ProvisionJobRecord, instance: RangeInstanceRecord, context: SystemCloudAccountContext,
    event: RangeResourceCreatedEvent, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.rangeProvisioner.mode !== 'opentofu' || !isProvisionResourceCreationJob(job)
      || !validRangeResourceCreatedEvent(event, context.provider) || !context.accountUid || !context.cloudAccountContextId
      || !context.defaultRegion || !context.defaultZoneId || !await this.ownsProvisionJobClaim(job))
      throw new Error('Range creation receipt requires its original active creation claim');
    const current = await this.adminRepository.getRangeInstanceById(instance.id);
    const workspaceId = job.cloudWorkspaceId ?? 'legacy-unbound';
    const bound = current?.resourceSummary?.executionContext;
    if (!current || current.id !== job.rangeInstanceId || current.instanceMode !== 'range' || current.ownerUserId !== instance.ownerUserId
      || (current.cloudWorkspaceId ?? 'legacy-unbound') !== workspaceId || current.cloudProvider !== context.provider
      || !bound || bound.cloudAccountUid !== context.accountUid || bound.cloudAccountContextId !== context.cloudAccountContextId
      || bound.regionId !== context.defaultRegion || bound.provider && bound.provider !== context.provider)
      throw new Error('Range creation receipt differs from its frozen workspace or cloud account');
    signal?.throwIfAborted();
    const now = new Date();
    await this.adminRepository.createProvisionJobStepLog({ jobId: job.id, cloudWorkspaceId: workspaceId,
      stepName: 'range_resource_creation_receipt', status: 'succeeded', startedAt: now, finishedAt: now,
      stdoutExcerpt: null, stderrExcerpt: null, message: JSON.stringify({ version: 1, cloudProvider: context.provider,
        cloudWorkspaceId: workspaceId, rangeInstanceId: instance.id, sourceJobId: job.id, ownerUserId: instance.ownerUserId,
        executionContext: { provider: context.provider, cloudAccountUid: context.accountUid, cloudAccountContextId: context.cloudAccountContextId,
          regionId: context.defaultRegion, zoneId: bound.zoneId }, resources: [event] }) });
  }

  private async persistHostCloudReleaseDeadlines(job: ProvisionJobRecord, deadlines: NonNullable<RangeResourceSummary['cloudReleaseDeadlines']>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!(await this.ownsProvisionJobClaim(job))) throw new Error('Range operation claim is no longer active');
    const current = await this.adminRepository.getRangeInstanceById(job.rangeInstanceId);
    if (!current?.expiresAt || current.expiresAt <= new Date()) throw new Error('Range expired before host creation');
    for (const [key, record] of Object.entries(deadlines)) {
      const previous = current.resourceSummary?.cloudReleaseDeadlines?.[key];
      if (Date.parse(record.platformExpiresAt) !== current.expiresAt.getTime()
        || previous && ['provider','platformExpiresAt','creationPhaseStartedAt','cloudReleaseAt','sourceProvisionJobId'].some(field => (previous as any)[field] !== (record as any)[field]))
        throw new Error('Frozen host deadline changed before cloud creation');
    }
    await this.updateRangeForClaim(job, { resourceSummary: { ...current.resourceSummary, mode: 'opentofu', cloudReleaseDeadlines: deadlines } });
    const now = new Date();
    await this.adminRepository.createProvisionJobStepLog({ jobId: job.id, stepName: 'host_cloud_release_deadlines', status: 'succeeded',
      message: JSON.stringify({ version: 1, deadlines }), startedAt: now, finishedAt: now, stdoutExcerpt: null, stderrExcerpt: null });
  }

  private async recordRangeResourceInventory(job: ProvisionJobRecord, summary: RangeResourceSummary) {
    const inventory = Object.fromEntries(['cloudReleaseDeadlines','retiredResources','vpcId','routeTableIds','subnetIds','networkAclIds','securityGroupIds','hostIds','systemDiskIds','dataDiskIds','unverifiedDiskIds','diskOwnershipProofs','diskInventoryHostIds',
      'secondaryNetworkInterfaceIds','natGatewayIds','snatEntryIds','dnatEntryIds','eipAllocationId','eipAllocationIds']
      .filter(key => (summary as any)[key] != null).map(key => [key, (summary as any)[key]]));
    const now = new Date();
    await this.adminRepository.createProvisionJobStepLog({ jobId: job.id, stepName: 'range_resource_inventory', status: 'succeeded',
      message: JSON.stringify({ version: 1, rangeInstanceId: job.rangeInstanceId, executionContext: summary.executionContext, resources: inventory }),
      startedAt: now, finishedAt: now, stdoutExcerpt: null, stderrExcerpt: null });
  }

  private async captureRangeResources(job: ProvisionJobRecord, instance: RangeInstanceRecord,
    input: RangeProvisionDestroyInput, context: ResolvedProvisioningRuntimeConfig & { accountUid: string | null }) {
    input.signal?.throwIfAborted();
    if (!(await this.ownsProvisionJobClaim(job))) throw new Error('Range operation claim is no longer active');
    let current = await this.adminRepository.getRangeInstanceById(instance.id) ?? instance;
    if (this.rangeProvisioner.mode === 'dry-run') return current;
    if (!this.rangeProvisioner.inspectResources) throw new Error('Range provider cannot inspect persisted resource identities before cleanup');
    const bound = current.resourceSummary?.executionContext;
    const inspectedInput = { ...input, ...this.rangeRecoveryAssertions(job, instance, input.signal, context),
      billingTags: { ...input.billingTags, ...(bound ? { CloudAccountContextId: bound.cloudAccountContextId, CloudAccountUid: bound.cloudAccountUid } : {}) } };
    const observed = await this.rangeProvisioner.inspectResources(inspectedInput);
    current = await this.adminRepository.getRangeInstanceById(instance.id) ?? current;
    if (!observed && input.requirePersistedState) throw new Error('Range persisted state is missing; cleanup cannot be proven');
    const previousResourceSummary = current.resourceSummary;
    let summary: RangeResourceSummary = { ...current.resourceSummary, mode: 'opentofu' };
    if (observed) for (const [field, value] of Object.entries(observed)) {
      if (field.endsWith('Ids') && value && typeof value === 'object') {
        const merged = { ...((summary as any)[field] ?? {}) };
        for (const [key,id] of Object.entries(value)) merged[merged[key] && merged[key] !== id ? `observed:${key}` : key] = id;
        (summary as any)[field] = merged;
      } else if (field === 'vpcId' || field === 'eipAllocationId') {
        if ((summary as any)[field] && (summary as any)[field] !== value) throw new Error('Range state resource identity conflicts with persisted inventory');
        (summary as any)[field] = value;
      }
    }
    let recoverySourceJobId: string | undefined;
    if (context.provider === 'tencent_cloud' && this.rangeProvisioner.recoverUntrackedResources) {
      const assertions = this.rangeRecoveryAssertions(job, instance, input.signal);
      // A failed first apply can have owned resources in its fenced state before
      // the initial output was persisted. Recovery must include those inspected
      // identities, while retaining the original account and ledger fences.
      await this.rangeProvisioner.recoverUntrackedResources({ ...inspectedInput, knownResourceSummary: await this.tencentCleanupLedgerInventory({ ...current, resourceSummary: summary },context as SystemCloudAccountContext),
        ...assertions },assertions.assertRecoveryClaim!,async (recovered,sourceJobId) => {
        const sourceJob = await this.adminRepository.getProvisionJobById(sourceJobId);
        if (!sourceJob || sourceJob.rangeInstanceId !== instance.id || !isProvisionResourceCreationJob(sourceJob) || !sourceJob.startedAt) throw new Error('Tencent recovery has no original submitted platform job');
        recoverySourceJobId = sourceJobId;
        const beforeRecovery = summary;
        summary = { ...summary, natGatewayIds: { ...summary.natGatewayIds, ...recovered.natGatewayIds },
          eipAllocationIds: { ...summary.eipAllocationIds, ...recovered.eipAllocationIds } };
        const saved = await this.updateRangeForClaim(job,{ resourceSummary: summary });
        await this.recordRangeResourceInventory(job,summary);
        await syncRangeInstanceBillingLedger({ repository: this.adminRepository, instance: saved, resourceSummary: summary,
          previousResourceSummary: beforeRecovery, regionId: context.defaultRegion, cloudAccountUid: context.accountUid,
          sourceProvisionJobId: sourceJobId, billingStartAt: instance.createdAt });
      });
    }
    const billingOptions: RangeBillingOptions = { previousResourceSummary };
    if (input.requirePersistedState && observed && this.isFrozenAliyunInventory(summary, context)) {
      const reported = new Set<string>();
      billingOptions.onOwnershipConflict = async spec => {
        const key = `${spec.cloudResourceType}:${spec.cloudResourceId}`;
        if (reported.has(key)) return;
        reported.add(key);
        await this.adminRepository.createProvisionJobStepLog({ jobId: job.id, stepName: 'billing_ownership_conflict',
          status: 'failed', message: `Billing ownership requires review for ${key}.` });
      };
    }
    summary = await this.captureRangeDisks(job, instance, summary, context, true, billingOptions);
    const persisted = await this.updateRangeForClaim(job, { resourceSummary: summary });
    await this.recordRangeResourceInventory(job, summary);
    await syncRangeInstanceBillingLedger({ repository: this.adminRepository, instance: persisted,
      resourceSummary: summary, regionId: context.defaultRegion, cloudAccountUid: context.accountUid,
      sourceProvisionJobId: recoverySourceJobId ?? job.id, billingStartAt: instance.createdAt, ...billingOptions });
    return persisted;
  }

  private rangeRecoveryAssertions(job: ProvisionJobRecord, instance: RangeInstanceRecord, signal?: AbortSignal,
    context?: ResolvedProvisioningRuntimeConfig):
    Pick<RangeProvisionDestroyInput, 'assertRecoveryClaim' | 'assertRecoverySourceJob' | 'onExecutionZoneRecovered'> {
    return {
      ...(context?.provider === 'alibaba_cloud' ? { onExecutionZoneRecovered: (zoneId: string) =>
        this.freezeRangeExecutionZone(job, context as SystemCloudAccountContext, zoneId, signal, true) } : {}),
      assertRecoveryClaim: async () => {
        signal?.throwIfAborted();
        if (!(await this.ownsProvisionJobClaim(job))) throw new Error('Range recovery claim is no longer active');
      },
      assertRecoverySourceJob: async sourceJobId => {
        const sourceJob = await this.adminRepository.getProvisionJobById(sourceJobId);
        if (!sourceJob || sourceJob.rangeInstanceId !== instance.id
          || (sourceJob.cloudWorkspaceId ?? 'legacy-unbound') !== (instance.cloudWorkspaceId ?? 'legacy-unbound')
          || !isProvisionResourceCreationJob(sourceJob) || !sourceJob.startedAt
          || sourceJob.jobType === 'update' && sourceJob.topologySnapshot?.operation !== 'update')
          throw new Error('Tencent recovery has no original submitted platform job in its frozen workspace');
      },
    };
  }

  private async captureRangeDisks(job: ProvisionJobRecord, instance: RangeInstanceRecord, summary: RangeResourceSummary,
    context: ResolvedProvisioningRuntimeConfig & { accountUid: string | null }, destroying: boolean,
    billingOptions: RangeBillingOptions = {}) {
    if (summary.mode === 'dry-run' || !Object.keys(summary.hostIds ?? {}).length) return summary;
    const bound = summary.executionContext;
    if (!bound || !context.accountUid || bound.cloudAccountUid !== context.accountUid || bound.regionId !== context.defaultRegion)
      throw new Error('Disk inventory requires the range frozen account identity');
    const initial = await this.updateRangeForClaim(job, { resourceSummary: summary });
    await syncRangeInstanceBillingLedger({ repository: this.adminRepository, instance: initial, resourceSummary: summary,
      regionId: context.defaultRegion, cloudAccountUid: context.accountUid, sourceProvisionJobId: job.id, billingStartAt: instance.createdAt, ...billingOptions });
    const expectedTags: Record<string, string> = { CreatedBy: 'cyber-range-platform', RangeInstanceId: instance.id,
      PlatformScope: instance.ownerUserId ? 'user' : 'platform', CloudAccountUid: bound.cloudAccountUid,
      CloudAccountContextId: bound.cloudAccountContextId,
      ...(instance.ownerUserId ? { PlatformUserId: instance.ownerUserId } : {}) };
    const knownSystemDiskIds = Object.values(summary.systemDiskIds ?? {}).filter(id => !Object.values(summary.unverifiedDiskIds ?? {}).includes(id));
    const knownDataDiskIds = Object.values(summary.dataDiskIds ?? {}).filter(id => !Object.values(summary.unverifiedDiskIds ?? {}).includes(id));
    const inventoriedHostIds = new Set(Object.values(summary.diskInventoryHostIds ?? {}));
    const hostEntries = Object.entries(summary.hostIds ?? {});
    const hostInventories = await runWithBoundedConcurrency(hostEntries, WORKER_DISK_INVENTORY_CONCURRENCY, async ([hostKey, instanceId]) => {
      if (!(await this.ownsProvisionJobClaim(job))) throw new Error('Range operation claim is no longer active');
      const disks: AttachedDiskInventory =
        context.provider === 'openstack'
          ? await this.readOpenStackAttachedDiskInventory(context, instanceId)
          : context.provider === 'tencent_cloud'
            ? await readTencentAttachedDiskInventory(context as SystemCloudAccountContext, instanceId, {
                systemDiskIds: knownSystemDiskIds,
                dataDiskIds: knownDataDiskIds,
                previouslyInventoried: inventoriedHostIds.has(instanceId),
              }, expectedTags)
            : await readAttachedDiskInventory({
                rpc: (action, parameters) => this.performAliyunRpcRequest({
                  endpoint: `ecs.${context.defaultRegion}.aliyuncs.com`, version: ALICLOUD_ECS_API_VERSION, action,
                  accessKeyId: context.accessKeyId, accessKeySecret: context.accessKeySecret, parameters: { RegionId: context.defaultRegion, ...parameters },
                }),
                instanceId, knownSystemDiskIds, knownDataDiskIds,
                previouslyInventoried: inventoriedHostIds.has(instanceId), expectedTags,
              });
      return { hostKey, instanceId, disks };
    });
    const inventories = [];
    for (const { hostKey, instanceId, disks } of hostInventories) {
      summary = mergeDiskInventory(summary, hostKey, disks, instanceId);
      inventories.push(disks);
    }
    summary = verifyCloudReleaseSystemDiskPolicies(summary);
    const persisted = await this.updateRangeForClaim(job, { resourceSummary: summary });
    await this.recordRangeResourceInventory(job, summary);
    await syncRangeInstanceBillingLedger({ repository: this.adminRepository, instance: persisted, resourceSummary: summary,
      regionId: context.defaultRegion, cloudAccountUid: context.accountUid, sourceProvisionJobId: job.id, billingStartAt: instance.createdAt, ...billingOptions });
    for (const disks of inventories) assertDiskInventorySafe(disks, destroying);
    return summary;
  }

  private async readOpenStackAttachedDiskInventory(
    context: ResolvedProvisioningRuntimeConfig,
    instanceId: string,
  ): Promise<AttachedDiskInventory> {
    const client = createOpenStackClientForProvisioning(context);
    const attachments = await client.listServerVolumeAttachments(instanceId, context.defaultRegion);
    const systemDiskIds: string[] = [];
    const dataDiskIds: string[] = [];
    const proofs: AttachedDiskInventory['proofs'] = {};

    // Ephemeral root disks have zero Cinder volume attachments; complete=true allows clean completion.
    const rootIndex = attachments.findIndex(
      (att) => att.device && /^\/dev\/(?:vda|sda|hda|xvda)$/i.test(att.device.trim()),
    );
    attachments.forEach((att, idx) => {
      if (!att.volumeId) return;
      const isRoot = rootIndex >= 0 ? idx === rootIndex : idx === 0 && attachments.length === 1;
      if (isRoot) {
        systemDiskIds.push(att.volumeId);
      } else {
        dataDiskIds.push(att.volumeId);
      }
      proofs[att.volumeId] = {
        instanceId,
        method: 'persisted',
        deleteWithInstance: att.deleteOnTermination ?? true,
      };
    });

    return {
      complete: true,
      systemDiskIds,
      dataDiskIds,
      unverifiedDisks: [],
      proofs,
    };
  }

  private async resolveAccountContext(): Promise<SystemCloudAccountContext> {
    if (typeof this.systemConfigService.getExecutionAccountContext === 'function') return this.systemConfigService.getExecutionAccountContext();
    if (process.env.NODE_ENV !== 'test') throw new Error('Provider-aware execution account resolution is required');
    if (typeof this.systemConfigService.getAccountContext === 'function') return this.systemConfigService.getAccountContext();
    return { ...await this.systemConfigService.getSnapshot(), cloudAccountContextId: null, accountUid: null, accountUidResolved: false };
  }

  private async shouldAllowTemplateFallback(
    instance: RangeInstanceRecord,
    template: NonNullable<Awaited<ReturnType<AdminRepository['getRangeTemplateById']>>>,
    triggeredBy: string,
  ) {
    const actor = await this.adminRepository.getPlatformUserById(triggeredBy);

    if (!actor) {
      return true;
    }

    if (actor.role === 'admin') {
      return true;
    }

    return template.ownerUserId === actor.id || instance.ownerUserId === template.ownerUserId;
  }

  private trackTask(task: Promise<void>, jobId: string) {
    const tracked = task.catch(() => {
      this.failedTaskRetryAfter.set(jobId, Date.now() + readWorkerPollIntervalMs());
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
    for (const [id, retryAfter] of this.failedTaskRetryAfter) {
      if (retryAfter <= now) this.failedTaskRetryAfter.delete(id);
    }
  }

  private async dispatchSingleInstanceJob(jobId: string) {
    return runInSystemCloudWorkspaceScope(() => this.dispatchPendingSingleInstanceJob(jobId));
  }

  private async dispatchPendingSingleInstanceJob(jobId: string) {
    const job = await this.adminRepository.getProvisionJobById(jobId);

    if (!job || job.status !== 'pending') {
      return;
    }
    const spaces = await listExecutionCloudWorkspaces(this.systemConfigService);
    if (spaces && !spaces.some(space => space.id === job.cloudWorkspaceId)) return;

    const instance = await this.adminRepository.getRangeInstanceById(job.rangeInstanceId);

    if (!instance || instance.instanceMode !== 'single' || instance.cloudWorkspaceId !== job.cloudWorkspaceId) {
      return;
    }

    const batchLockId =
      job.jobType === 'refresh_status'
        ? `${instance.id}:refresh_status`
        : instance.singleInstanceBatchId ?? instance.id;

    this.startSingleInstanceJob(job, batchLockId, instance);
  }

  private tryAcquireOpenStackWorkspaceSlot(
    instance?: { cloudProvider?: RangeInstanceRecord['cloudProvider']; cloudWorkspaceId?: string | null },
  ): boolean {
    if (!instance || instance.cloudProvider !== 'openstack') return true;
    const key = instance.cloudWorkspaceId ?? 'default';
    const current = this.activeOpenStackWorkspaceJobs.get(key) ?? 0;
    if (current >= this.openStackWorkspaceConcurrency) return false;
    this.activeOpenStackWorkspaceJobs.set(key, current + 1);
    return true;
  }

  private releaseOpenStackWorkspaceSlot(
    instance?: { cloudProvider?: RangeInstanceRecord['cloudProvider']; cloudWorkspaceId?: string | null },
  ): void {
    if (!instance || instance.cloudProvider !== 'openstack') return;
    const key = instance.cloudWorkspaceId ?? 'default';
    const current = this.activeOpenStackWorkspaceJobs.get(key) ?? 0;
    if (current <= 1) this.activeOpenStackWorkspaceJobs.delete(key);
    else this.activeOpenStackWorkspaceJobs.set(key, current - 1);
  }

  private startSingleInstanceJob(
    job: Pick<ProvisionJobRecord, 'id'>,
    batchLockId: string,
    instance?: { cloudProvider?: RangeInstanceRecord['cloudProvider']; cloudWorkspaceId?: string | null },
  ) {
    this.clearExpiredTaskFailures();
    if ((this.failedTaskRetryAfter.get(job.id) ?? 0) > Date.now()
      || (this.failedTaskRetryAfter.get(`single-batch:${batchLockId}`) ?? 0) > Date.now()) return false;
    if (this.activeSingleBatchIds.size >= this.singleBatchConcurrency || this.activeSingleBatchIds.has(batchLockId)) {
      return false;
    }
    if (!this.tryAcquireOpenStackWorkspaceSlot(instance)) {
      return false;
    }

    this.activeSingleBatchIds.add(batchLockId);
    this.trackTask(
      this.process(job.id).finally(() => {
        this.activeSingleBatchIds.delete(batchLockId);
        this.releaseOpenStackWorkspaceSlot(instance);
      }), job.id,
    );
    return true;
  }

  private async processSingleInstanceJob(input: SingleInstanceJobInput) {
    if (!input.instance.singleInstanceConfig) {
      throw new Error('Single instance config missing');
    }

    if (input.effectiveJobType === 'update') {
      throw new Error('Single instance update jobs are not supported');
    }

    const items = await this.collectSingleInstanceExecutionItems(input);
    const heartbeat = this.startProvisionJobHeartbeat(items.filter((item) => item.job.id !== input.job.id).map((item) => item.job), 'single');

    try {
      await this.executeClaimedSingleInstanceJob(input, items);
    } finally {
      clearInterval(heartbeat);
      for (const item of items) {
        const completed = await this.adminRepository.getProvisionJobById(item.job.id);
        if (completed && (completed.status === 'succeeded' || completed.status === 'failed')) {
          await this.finalizeDispatchedOperation(completed, completed.status,
            completed.status === 'failed' ? 'PROVISIONING_FAILED' : null);
        }
      }
    }
  }

  private async executeClaimedSingleInstanceJob(input: SingleInstanceJobInput, items: SingleInstanceExecutionItem[]) {
    if (input.effectiveJobType === 'refresh_status') {
      const item = items[0];

      if (!item) {
        throw new Error('Single instance refresh job is missing its target item');
      }

      await this.singleInstanceBatchExecutionService.refreshSingleInstanceAccessEntry(item);

      const refreshedInstance = await this.adminRepository.getRangeInstanceById(item.instance.id);

      if (needsSingleInstancePublicIpRefresh(refreshedInstance)) await this.queueSingleInstanceRefresh(item);

      return;
    }

    if (input.effectiveJobType === 'create') {
      const hasLearnerLaunch = items.some(item => item.instance.singleInstanceConfig?.teachingLaunchRequestId);
      const closures = this.teachingClosures;
      if (hasLearnerLaunch && (!closures || input.instance.singleInstanceConfig?.executionBackend !== 'opentofu')) {
        throw new Error('Teaching environment provisioning requires expiry and source verification');
      }
      const allowed: SingleInstanceExecutionItem[] = [];
      for (const item of items) {
        if (item.instance.teachingAttemptId && await closures?.stopUnneededCreate(item.job)) {
          await this.finalizeDispatchedOperation(item.job, 'failed', 'TEACHING_ATTEMPT_CLOSED');
        } else allowed.push(item);
      }
      if (!allowed.length) return;
      await this.runWorkerStep(input.reportStep, 'prepare', async () => {
        await runWithBoundedConcurrency(allowed, WORKER_DISK_INVENTORY_CONCURRENCY, async (item) => {
          await this.adminRepository.commitSingleInstanceClaim(item.job, {status:'creating',errorSummary:null});
        });
      });

      if (input.instance.singleInstanceConfig?.executionBackend === 'opentofu') {
        if (!input.batchLease) throw new Error('OpenTofu single-instance execution requires its batch lease');
        if (hasLearnerLaunch && closures) {
          await this.singleInstanceOpenTofuExecutionService.executeCreateBatch(allowed, input.batchLease, async item => {
            if (!item.instance.singleInstanceConfig?.teachingLaunchRequestId || !await closures.stopUnneededCreate(item.job, false, true)) return true;
            await this.finalizeDispatchedOperation(item.job, 'failed', 'TEACHING_LAUNCH_NOT_ALLOWED');
            return false;
          });
        } else await this.singleInstanceOpenTofuExecutionService.executeCreateBatch(allowed, input.batchLease);
      } else {
        await this.singleInstanceBatchExecutionService.executeCreateBatch(allowed);
      }

      const refreshedInstances = await Promise.all(
        allowed.map((item) => this.adminRepository.getRangeInstanceById(item.instance.id)),
      );
      for (const [index, item] of allowed.entries()) {
        if (!needsSingleInstancePublicIpRefresh(refreshedInstances[index] ?? null)) {
          continue;
        }

        await this.queueSingleInstanceRefresh(item, 0);
      }

      return;
    }

    await this.runWorkerStep(input.reportStep, 'prepare', async () => {
      await runWithBoundedConcurrency(items, WORKER_DISK_INVENTORY_CONCURRENCY, async (item) => {
        await this.adminRepository.commitSingleInstanceClaim(item.job, {status:'destroying',errorSummary:null});
      });
    });

    if (input.instance.singleInstanceConfig?.executionBackend === 'opentofu') {
      if (!input.batchLease) throw new Error('OpenTofu single-instance execution requires its batch lease');
      await this.singleInstanceOpenTofuExecutionService.executeDestroyBatch(items, input.batchLease);
    } else {
      await this.singleInstanceBatchExecutionService.executeDestroyBatch(items);
    }
  }

  private async queueSingleInstanceRefresh(item: SingleInstanceExecutionItem, attempt = item.job.jobType === 'refresh_status' ? Math.max(1, item.job.retryCount + 1) : 0) {
    await this.adminRepository.withSingleInstanceControlLock(async () => {
      const current = await this.adminRepository.getRangeInstanceById(item.instance.id);
      if (!needsSingleInstancePublicIpRefresh(current) || current?.lastJobId !== item.job.id
        || current.expiresAt && current.expiresAt <= new Date()
        || current.teachingAttemptId && await this.teachingClosures?.isRequested(current.teachingAttemptId)) return;
      const previous = await this.adminRepository.getProvisionJobById(item.job.id);
      if (!previous || !['succeeded','failed'].includes(previous.status)) return;
      const delayMs = adaptivePollDelayMs(attempt, SINGLE_INSTANCE_REFRESH_SCHEDULE_MS);
      const job=await this.adminRepository.createProvisionJob({rangeInstanceId:item.instance.id,jobType:'refresh_status',triggeredBy:item.job.triggeredBy,retryCount:attempt,availableAt:new Date(Date.now()+delayMs)});
      await this.adminRepository.updateRangeInstance(item.instance.id,{lastJobId:job.id});
    });
  }

  private async collectSingleInstanceExecutionItems(input: {
    job: ProvisionJobRecord;
    instance: RangeInstanceRecord;
    effectiveJobType: 'create' | 'update' | 'destroy' | 'refresh_status';
  }) {
    const batchId = input.instance.singleInstanceBatchId;
    const currentItem = {
      instance: input.instance,
      job: input.job,
    };

    if (
      !batchId ||
      input.job.jobType === 'retry' ||
      input.job.jobType === 'refresh_status' ||
      input.effectiveJobType === 'refresh_status'
    ) {
      return [currentItem];
    }

    const group = await this.adminRepository.getSingleInstanceBatchWithInstancesById(batchId);

    if (!group) {
      return [currentItem];
    }

    const targetStatus = input.effectiveJobType === 'create' ? 'pending_create' : 'pending_destroy';
    const candidateInstances = group.instances.filter((instance) => (instance.status === targetStatus
      || input.instance.singleInstanceConfig?.executionBackend === 'opentofu' && input.effectiveJobType === 'create' && ['creating', 'running'].includes(instance.status))
      && instance.ownerUserId === input.instance.ownerUserId
      && instance.cloudWorkspaceId === input.instance.cloudWorkspaceId
      && JSON.stringify([instance.singleInstanceConfig?.cloudAccountUid,instance.singleInstanceConfig?.cloudAccountContextId,instance.singleInstanceConfig?.regionId,instance.singleInstanceConfig?.networkProfileId,instance.singleInstanceConfig?.executionBackend])
        === JSON.stringify([input.instance.singleInstanceConfig?.cloudAccountUid,input.instance.singleInstanceConfig?.cloudAccountContextId,input.instance.singleInstanceConfig?.regionId,input.instance.singleInstanceConfig?.networkProfileId,input.instance.singleInstanceConfig?.executionBackend]));
    const jobsById = new Map(
      (
        await Promise.all(
          candidateInstances.map((instance) =>
            instance.lastJobId ? this.adminRepository.getProvisionJobById(instance.lastJobId) : Promise.resolve(null),
          ),
        )
      )
        .filter((job): job is ProvisionJobRecord => Boolean(job))
        .map((job) => [job.id, job]),
    );

    const groupedItems = candidateInstances.flatMap((instance) => {
      const job = instance.lastJobId ? jobsById.get(instance.lastJobId) : null;

      if (!job || ResourceAlertReclaimer.handles(job) || job.cloudWorkspaceId !== instance.cloudWorkspaceId || job.rangeInstanceId !== instance.id || job.status !== 'pending'
        || this.resolveEffectiveJobType(job, instance) !== input.effectiveJobType) {
        return [];
      }

      return [
        {
          instance,
          job,
        },
      ];
    });

    const itemsByInstanceId = new Map<string, { instance: RangeInstanceRecord; job: ProvisionJobRecord }>();
    itemsByInstanceId.set(currentItem.instance.id, currentItem);

    const siblingsToClaim = groupedItems.filter(
      (item) => item.instance.id !== input.instance.id && item.job.id !== input.job.id,
    );
    const claimedSiblings = await runWithBoundedConcurrency(
      siblingsToClaim,
      WORKER_BATCH_CLAIM_CONCURRENCY,
      async (item) => ({ item, claimedJob: await this.adminRepository.claimProvisionJob(item.job.id, new Date()) }),
    );
    for (const { item, claimedJob } of claimedSiblings) {
      if (claimedJob) {
        itemsByInstanceId.set(item.instance.id, { ...item, job: claimedJob });
      }
    }

    return Array.from(itemsByInstanceId.values());
  }

  private resolveEffectiveJobType(job: ProvisionJobRecord, instance: RangeInstanceRecord) {
    if (job.jobType === 'economical_stop' || job.jobType === 'resume' || job.jobType === 'change_expiry') throw new Error('Instance control cannot enter resource creation or destruction');
    if(job.jobType==='reset') throw new Error('Node reset cannot enter the create/update/destroy executor');
    if (job.jobType === 'retry') {
      if (job.topologySnapshot?.operation === 'create') return 'create' as const;
      if (job.topologySnapshot?.operation === 'destroy') return 'destroy' as const;
      if (instance.status === 'pending_create' || instance.status === 'create_failed' || instance.status === 'creating') {
        return 'create' as const;
      }

      if (instance.status === 'pending_destroy' || instance.status === 'destroy_failed' || instance.status === 'destroying' || instance.status === 'destroyed') {
        return 'destroy' as const;
      }

      throw new Error(`Retry job cannot resolve action from instance status: ${instance.status}`);
    }

    return job.jobType;
  }

  private executionSource(instance: RangeInstanceRecord) {
    return { provider: instance.cloudProvider,
      accountUid: instance.singleInstanceConfig?.cloudAccountUid ?? instance.resourceSummary?.executionContext?.cloudAccountUid };
  }

  private getCompiledSpec(
    compiledSpec: Record<string, unknown> | null | undefined,
  ): RangeTemplateCompiledSpec | null {
    if (!compiledSpec) {
      return null;
    }

    return compiledSpec as RangeTemplateCompiledSpec;
  }

  private getCompiledProvisionSpec(
    compiledProvisionSpec: Record<string, unknown> | null | undefined,
  ): Record<string, unknown> | null {
    if (!compiledProvisionSpec) {
      return null;
    }

    return compiledProvisionSpec;
  }

  private resolveSingleInstanceNetworkIdentity(instance: RangeInstanceRecord) {
    const runtimeScenarioTemplateSpec = this.readJsonObject(instance.runtimeScenarioTemplateSpec);
    const topology = this.readJsonObject(runtimeScenarioTemplateSpec?.topology);
    const regionId =
      typeof topology?.defaultRegion === 'string' ? topology.defaultRegion.trim() : '';
    const zoneId =
      typeof topology?.defaultZoneId === 'string' ? topology.defaultZoneId.trim() : '';

    if (!regionId || !zoneId) {
      throw new Error('Single instance launch-time network identity missing');
    }

    return {
      regionId,
      zoneId,
    };
  }

  private readJsonObject(value: unknown): Record<string, unknown> | null {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return null;
    }

    return value as Record<string, unknown>;
  }


  private async verifyDestroyCompletion(
    instance: RangeInstanceRecord,
    runtimeConfig: {
      accessKeyId: string;
      accessKeySecret: string;
      defaultRegion: string;
      provider?: 'alibaba_cloud' | 'tencent_cloud' | 'openstack';
      accountUid?: string | null;
      cloudAccountContextId?: string | null;
    },
  ) {
    const summary = instance.cloudProvider === 'tencent_cloud'
      ? await this.tencentCleanupLedgerInventory(instance,runtimeConfig as SystemCloudAccountContext) : instance.resourceSummary;
    for (let attempt = 0; attempt < DESTROY_VERIFICATION_ATTEMPTS; attempt += 1) {
      const residualResources = await this.findResidualCloudResources(
        summary,
        runtimeConfig,
        instance.id,
      );

      if (residualResources.length === 0) {
        return;
      }

      if (attempt < DESTROY_VERIFICATION_ATTEMPTS - 1) {
        await sleep(DESTROY_VERIFICATION_INTERVAL_MS);
        continue;
      }

      throw new Error(
        `Residual cloud resources still exist after destroy: ${residualResources.join(', ')}`,
      );
    }
  }

  private async tencentCleanupLedgerInventory(instance: RangeInstanceRecord, account: SystemCloudAccountContext): Promise<RangeResourceSummary> {
    const bound = instance.resourceSummary?.executionContext;
    if (account.provider !== 'tencent_cloud' || !account.accountUidResolved || !bound || bound.provider && bound.provider !== account.provider
      || bound.cloudAccountContextId !== account.cloudAccountContextId || bound.cloudAccountUid !== account.accountUid || bound.regionId !== account.defaultRegion || bound.zoneId !== account.defaultZoneId)
      throw new Error('Tencent cleanup ledger verification requires the original frozen account context');
    const summary: RangeResourceSummary = { ...instance.resourceSummary!, hostIds: { ...instance.resourceSummary?.hostIds },
      dataDiskIds: { ...instance.resourceSummary?.dataDiskIds }, eipAllocationIds: { ...instance.resourceSummary?.eipAllocationIds }, natGatewayIds: { ...instance.resourceSummary?.natGatewayIds } };
    const ledger = await this.adminRepository.listBillingLedgerResources({ rangeInstanceId: instance.id });
    for (const row of ledger.filter(row => !row.releasedAt && !['image','snapshot'].includes(row.cloudResourceType))) {
      if (row.rangeInstanceId !== instance.id || row.cloudProvider !== account.provider || row.cloudAccountUid !== account.accountUid || row.regionId !== bound.regionId || row.ownerUserId !== instance.ownerUserId)
        throw new Error('Tencent cleanup ledger contains an unverified owner or source account');
      const fields = { ecs: 'hostIds', disk: 'dataDiskIds', eip: 'eipAllocationIds', nat_gateway: 'natGatewayIds' } as const;
      if (row.cloudResourceType === 'snat_entry' || row.cloudResourceType === 'dnat_entry') continue;
      const field = fields[row.cloudResourceType as keyof typeof fields];
      if (!field) throw new Error('Tencent cleanup cannot release an unsupported billable resource type');
      summary[field]![`ledger:${row.id}`] = row.cloudResourceId;
    }
    return summary;
  }

  private async findOpenStackResidualResources(
    summary: RangeResourceSummary,
    account: ResolvedProvisioningRuntimeConfig,
    rangeInstanceId?: string,
  ): Promise<string[]> {
    if (!account.providerConfig) {
      throw new Error('OpenStack residual cloud resource verification requires providerConfig; absence cannot be confirmed');
    }
    const client = createOpenStackClientForProvisioning(account);
    const region = account.defaultRegion;
    const residual = new Set<string>();
    const extendedSummary = summary as RangeResourceSummary & {
      networkIds?: Record<string, string> | null;
      portIds?: Record<string, string> | null;
      routerIds?: Record<string, string> | null;
      floatingIpIds?: Record<string, string> | null;
    };

    const hostIds = [...new Set(Object.values(summary.hostIds ?? {}).filter(Boolean))];
    const diskIds = [...new Set(inventoryDiskIds(summary))];
    const floatingIpIds = [
      ...new Set(
        [
          summary.eipAllocationId,
          ...Object.values(summary.eipAllocationIds ?? {}),
          ...Object.values(extendedSummary.floatingIpIds ?? {}),
        ].filter((id): id is string => Boolean(id)),
      ),
    ];
    const routerIds = [
      ...new Set(
        [
          ...Object.values(summary.natGatewayIds ?? {}),
          ...Object.values(extendedSummary.routerIds ?? {}),
        ].filter(Boolean),
      ),
    ];
    const subnetIds = [...new Set(Object.values(summary.subnetIds ?? {}).filter(Boolean))];
    const sgIds = [...new Set(Object.values(summary.securityGroupIds ?? {}).filter(Boolean))];
    const portIds = [
      ...new Set(
        [
          ...Object.values(extendedSummary.portIds ?? {}),
          ...Object.values(summary.secondaryNetworkInterfaceIds ?? {}),
        ].filter(Boolean),
      ),
    ];
    const networkIds = [
      ...new Set(
        [
          summary.vpcId?.trim(),
          ...Object.values(extendedSummary.networkIds ?? {}),
        ].filter((id): id is string => Boolean(id)),
      ),
    ];

    const expectedTag = rangeInstanceId
      ? `RangeInstanceId=${rangeInstanceId}`.replace(/,/g, '_').slice(0, 60)
      : null;
    const matchesRangeMarker = (tags?: string[], description?: string) => {
      if (!rangeInstanceId) return false;
      if (expectedTag && Array.isArray(tags) && tags.includes(expectedTag)) return true;
      if (typeof description === 'string' && description.length > 0) {
        if (
          description.includes(`RangeInstanceId=${rangeInstanceId}`) ||
          description.includes(`(${rangeInstanceId})`)
        ) {
          return true;
        }
      }
      return false;
    };

    const [
      serversById,
      volumesById,
      allServers,
      allVolumes,
      floatingIps,
      routers,
      subnets,
      secgroups,
      networks,
      ports,
    ] = await Promise.all([
      Promise.all(hostIds.map((id) => client.getServer(id, region))),
      Promise.all(diskIds.map((id) => client.getVolume(id, region))),
      rangeInstanceId ? client.listServers({}, region) : Promise.resolve([]),
      rangeInstanceId
        ? client.listVolumes({}, region).catch((error) => {
            if (error instanceof OpenStackRequestError && error.code === 'ENDPOINT_NOT_FOUND') {
              return [];
            }
            throw error;
          })
        : Promise.resolve([]),
      floatingIpIds.length || rangeInstanceId ? client.listFloatingIps({}, region) : Promise.resolve([]),
      routerIds.length || rangeInstanceId ? client.listRouters({}, region) : Promise.resolve([]),
      subnetIds.length || rangeInstanceId ? client.listSubnets({}, region) : Promise.resolve([]),
      sgIds.length || rangeInstanceId ? client.listSecurityGroups({}, region) : Promise.resolve([]),
      networkIds.length || rangeInstanceId ? client.listNetworks({}, region) : Promise.resolve([]),
      portIds.length || rangeInstanceId ? client.listPorts({}, region) : Promise.resolve([]),
    ]);

    for (const server of serversById) if (server) residual.add(`ecs:${server.id}`);
    for (const server of allServers) {
      if (
        rangeInstanceId &&
        (server.metadata?.RangeInstanceId === rangeInstanceId ||
          server.metadata?.range_instance_id === rangeInstanceId)
      ) {
        residual.add(`ecs:${server.id}`);
      }
    }
    for (const volume of volumesById) if (volume) residual.add(`disk:${volume.id}`);
    for (const volume of allVolumes) {
      if (
        rangeInstanceId &&
        (volume.metadata?.RangeInstanceId === rangeInstanceId ||
          volume.metadata?.range_instance_id === rangeInstanceId)
      ) {
        residual.add(`disk:${volume.id}`);
      }
    }
    for (const fip of floatingIps) {
      if (floatingIpIds.includes(fip.id) || matchesRangeMarker(fip.tags, fip.description)) {
        residual.add(`eip:${fip.id}`);
      }
    }
    for (const router of routers) {
      if (routerIds.includes(router.id) || matchesRangeMarker(router.tags, router.description)) {
        residual.add(`router:${router.id}`);
      }
    }
    for (const subnet of subnets) {
      if (subnetIds.includes(subnet.id) || matchesRangeMarker(subnet.tags, subnet.description)) {
        residual.add(`vswitch:${subnet.id}`);
      }
    }
    for (const sg of secgroups) {
      if (sgIds.includes(sg.id) || matchesRangeMarker(sg.tags, sg.description)) {
        residual.add(`security_group:${sg.id}`);
      }
    }
    for (const net of networks) {
      if (networkIds.includes(net.id) || matchesRangeMarker(net.tags, net.description)) {
        residual.add(`vpc:${net.id}`);
      }
    }
    for (const port of ports) {
      if (portIds.includes(port.id) || matchesRangeMarker(port.tags, port.description)) {
        residual.add(`port:${port.id}`);
      }
    }

    if (summary.retiredResources) {
      for (const item of await this.findOpenStackResidualResources(
        { ...summary.retiredResources, retiredResources: null },
        account,
        rangeInstanceId,
      )) {
        residual.add(item);
      }
    }
    return [...residual];
  }

  private async findTencentResidualResources(summary: RangeResourceSummary, account: SystemCloudAccountContext): Promise<string[]> {
    const bound = summary.executionContext;
    if (!bound || bound.provider && bound.provider !== 'tencent_cloud' || account.provider !== 'tencent_cloud' || !account.accountUidResolved || bound.cloudAccountUid !== account.accountUid || bound.cloudAccountContextId !== account.cloudAccountContextId || bound.regionId !== account.defaultRegion) throw new Error('Tencent cleanup requires the exact frozen execution identity');
    if (summary.retiredResources && !summary.retiredResources.executionContext) throw new Error('Tencent retired cleanup requires its original frozen execution identity');
    const ids: Array<['ecs'|'disk'|'vpc'|'vswitch'|'security_group'|'network_acl'|'eni'|'nat'|'eip',string[]]> = [
      ['ecs',Object.values(summary.hostIds ?? {})], ['disk',inventoryDiskIds(summary)], ['vpc',summary.vpcId ? [summary.vpcId] : []],
      ['vswitch',Object.values(summary.subnetIds ?? {})], ['security_group',Object.values(summary.securityGroupIds ?? {})], ['network_acl',Object.values(summary.networkAclIds ?? {})],
      ['eni',Object.values(summary.secondaryNetworkInterfaceIds ?? {})], ['nat',Object.values(summary.natGatewayIds ?? {})],
      ['eip',[summary.eipAllocationId,...Object.values(summary.eipAllocationIds ?? {})].filter((id): id is string => Boolean(id))],
    ];
    const results = await Promise.allSettled(ids.filter(([,values]) => values.length).map(async ([kind,values]) => (await describeTencentResourceInventory(account,kind,{ ids: [...new Set(values)] })).map(resource => `${kind}:${resource.id}`)));
    const failed = results.find((value): value is PromiseRejectedResult => value.status === 'rejected');
    if (failed) throw failed.reason;
    const residual = results.flatMap(value => value.status === 'fulfilled' ? value.value : []);
    if (summary.retiredResources) residual.push(...await this.findTencentResidualResources({ ...summary.retiredResources, retiredResources: null },account));
    return residual;
  }

  private async findResidualCloudResources(
    resourceSummary: RangeResourceSummary | null,
    runtimeConfig: {
      accessKeyId: string;
      accessKeySecret: string;
      defaultRegion: string;
      provider?: 'alibaba_cloud' | 'tencent_cloud' | 'openstack';
      accountUid?: string | null;
      cloudAccountContextId?: string | null;
    },
    rangeInstanceId?: string,
  ) {
    if (!resourceSummary || resourceSummary.mode === 'dry-run') {
      return [];
    }

    if ('provider' in runtimeConfig && runtimeConfig.provider === 'tencent_cloud') return this.findTencentResidualResources(resourceSummary, runtimeConfig as SystemCloudAccountContext);
    if ('provider' in runtimeConfig && runtimeConfig.provider === 'openstack') return this.findOpenStackResidualResources(resourceSummary, runtimeConfig as ResolvedProvisioningRuntimeConfig, rangeInstanceId);
    const regionId = runtimeConfig.defaultRegion;
    const residualResources: string[] = [];

    const vpcId = resourceSummary.vpcId?.trim();
    const vpcExists = vpcId
      ? await this.checkVpcExists(vpcId, runtimeConfig, regionId, this.isFrozenAliyunInventory(resourceSummary, runtimeConfig))
      : false;

    if (vpcExists && vpcId) {
      residualResources.push(`vpc:${vpcId}`);
    }

    const checks: Array<() => Promise<string[]>> = [];
    {
      for (const subnetId of new Set(Object.values(resourceSummary.subnetIds ?? {}).filter(Boolean))) {
        checks.push(async () => await this.checkVSwitchExists(subnetId, runtimeConfig, regionId, this.isFrozenAliyunInventory(resourceSummary, runtimeConfig)) ? [`vswitch:${subnetId}`] : []);
      }
    }
    checks.push(async () => (await this.findExistingInstanceIds(Object.values(resourceSummary.hostIds ?? {}).filter(Boolean), runtimeConfig, regionId))
      .map(id => `instance:${id}`));
    checks.push(async () => (await this.findExistingDiskIds(inventoryDiskIds(resourceSummary), runtimeConfig, regionId)).map(id => `disk:${id}`));
    for (const id of new Set(Object.values(resourceSummary.secondaryNetworkInterfaceIds ?? {}).filter(Boolean))) {
      checks.push(async () => await this.checkNetworkInterfaceExists(id, runtimeConfig, regionId) ? [`eni:${id}`] : []);
    }
    for (const id of new Set(Object.values(resourceSummary.natGatewayIds ?? {}).filter(Boolean))) {
      checks.push(async () => await this.checkNatGatewayExists(id, runtimeConfig, regionId) ? [`nat:${id}`] : []);
    }
    // A missing ECS (including a cloud scheduled release) does not prove that
    // its range-owned firewall or NAT rules have disappeared.
    for (const [field, kind] of [['securityGroupIds', 'security_group'], ['networkAclIds', 'network_acl'],
      ['snatEntryIds', 'snat_entry'], ['dnatEntryIds', 'dnat_entry']] as const) {
      for (const id of new Set(Object.values(resourceSummary[field] ?? {}).filter(Boolean))) {
        checks.push(async () => await this.checkAliyunRecordedNetworkResource(kind, id, runtimeConfig, regionId) ? [`${kind}:${id}`] : []);
      }
    }
    const eipIds = new Set([resourceSummary.eipAllocationId, ...Object.values(resourceSummary.eipAllocationIds ?? {})].filter((id): id is string => Boolean(id)));
    for (const id of eipIds) {
      checks.push(async () => await this.checkEipExists(id, runtimeConfig, regionId) ? [`eip:${id}`] : []);
    }
    const results: string[][] = new Array(checks.length);
    let index = 0;
    const outcomes = await Promise.allSettled(Array.from({ length: Math.min(4, checks.length) }, async () => {
      while (index < checks.length) {
        const current = index++;
        results[current] = await checks[current]();
      }
    }));
    const failed = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
    if (failed) throw failed.reason;
    residualResources.push(...results.flat());

    if (resourceSummary.retiredResources) residualResources.push(...await this.findResidualCloudResources(
      { ...resourceSummary.retiredResources, retiredResources: null }, runtimeConfig));
    return residualResources;
  }

  private async verifyAlibabaUnknownApplyAbsent(instance: RangeInstanceRecord, job: ProvisionJobRecord,
    account: ResolvedProvisioningRuntimeConfig,
    intent: Parameters<NonNullable<RangeProvisionDestroyInput['verifyUnresolvedApplyAbsence']>>[0], signal?: AbortSignal) {
    const summary = instance.resourceSummary;
    const source = await this.adminRepository.getProvisionJobById(intent.sourceProvisionJobId);
    const submittedAt = Date.parse(intent.submittedAt);
    const originalApply = Number.isFinite(submittedAt) && source && ((source.retryCount ?? 0) === 0 && source.startedAt && source.startedAt.getTime() <= submittedAt
      || (await this.adminRepository.listProvisionJobStepLogs(source.id)).some(log =>
        log.jobId === source.id && log.stepName === 'tofu_apply' && log.startedAt && log.startedAt.getTime() <= submittedAt
        && !log.message?.startsWith('Dry-run')));
    if (!summary || !this.isFrozenAliyunInventory(summary, account) || !summary.vpcId
      || !instance.cloudWorkspaceId || !source || source.rangeInstanceId !== instance.id || source.cloudWorkspaceId !== instance.cloudWorkspaceId
      || !isProvisionResourceCreationJob(source) || !source.startedAt
      || !Number.isFinite(submittedAt) || !originalApply
      || source.jobType === 'update' && source.topologySnapshot?.operation !== 'update'
      || !intent.hostKeys.length || new Set(intent.hostKeys).size !== intent.hostKeys.length)
      throw new Error('Alibaba unknown apply absence requires the original job, frozen account and complete host/disk inventory');
    const missing = intent.hostKeys.filter(key => !summary.hostIds?.[key] || summary.diskInventoryHostIds?.[key] !== summary.hostIds[key] || !summary.systemDiskIds?.[key]);
    let checkUnrecordedComputeResources = false;
    if (missing.length) {
      const logs = (await this.adminRepository.listProvisionJobStepLogs(source.id))
        .filter(log => log.jobId === source.id && log.cloudWorkspaceId === source.cloudWorkspaceId);
      const firstCreate = source.jobType === 'create' && (source.retryCount ?? 0) === 0;
      const failedApplies = logs.filter(log => log.stepName === 'tofu_apply' && log.status === 'failed');
      const activeCreate = source.status === 'running' && job.id === source.id && job.startedAt?.getTime() === source.startedAt.getTime();
      const originalCreate = firstCreate && (source.status === 'failed' || activeCreate);
      const submissionFailures = failedApplies.filter(log => log.startedAt && log.startedAt.getTime() <= submittedAt
        && log.finishedAt && log.finishedAt.getTime() >= submittedAt);
      const rejectedCloudInit = firstCreate && source.status === 'failed'
        && failedApplies.some(log => /\bCode:\s*ImageNotSupportCloudInit(?:\\n|\s|$)/.test(log.stdoutExcerpt ?? ''));
      const nativeReceipts = logs.filter(log => log.stepName === 'range_resource_creation_receipt' && log.status === 'succeeded')
        .map(log => this.readRangeCreationReceipt(log.message));
      for (const key of missing) {
        const address = aliyunRangeHostAddress(key);
        const noPhysicalReceipt = !summary.hostIds?.[key] && !summary.systemDiskIds?.[key] && !summary.diskInventoryHostIds?.[key]
          && nativeReceipts.every(receipts => receipts && !receipts.some(receipt => receipt.address === address));
        if (originalCreate && noPhysicalReceipt) {
          if (missing.length === 1 && submissionFailures.some(log =>
            /\bCode:\s*InvalidPrivateIpAddress\.Duplicated(?:\\[nr]|\s|$)/.test(`${log.stdoutExcerpt ?? ''}\n${log.stderrExcerpt ?? ''}`))) {
            // The rejection alone cannot rule out an unrecorded instance or disk.
            checkUnrecordedComputeResources = true;
            continue;
          }
          if (intent.newHostKeys?.includes(key) && submissionFailures.some(log =>
            hasAliyunRangeStockRejection(log.stdoutExcerpt ?? '', address, account.defaultRegion, submittedAt))) continue;
        }

        const hosts = source.topologySnapshot?.compiledProvisionSpec?.hosts;
        if (!rejectedCloudInit || !Array.isArray(hosts)) throw new Error('Alibaba missing hosts have no definitive creation rejection evidence');
        const frozen = hosts.filter((host: any) => host?.key === key);
        if (summary.hostIds?.[key] || summary.systemDiskIds?.[key] || frozen.length !== 1 || !frozen[0].dns || typeof frozen[0].imageId !== 'string')
          throw new Error('Alibaba missing host has incomplete physical inventory or frozen DNS image identity');
        const response = await this.performAliyunRpcRequest<Record<string, any>>({ endpoint: `ecs.${account.defaultRegion}.aliyuncs.com`, version: ALICLOUD_ECS_API_VERSION, action: 'DescribeImages',
          accessKeyId: account.accessKeyId, accessKeySecret: account.accessKeySecret,
          parameters: { RegionId: account.defaultRegion, ImageId: frozen[0].imageId, Status: 'ALL', PageNumber: '1', PageSize: '100' } });
        const images = this.readVerificationPage(response, response.Images?.Image, 'ImageId', [frozen[0].imageId]) as Record<string, unknown>[];
        // Immutable image capability proves that the frozen DNS userdata request could not create this host.
        if (response.TotalCount !== 1 || images.length !== 1
          || images[0].ImageId !== frozen[0].imageId || images[0].Status !== 'Available' || images[0].IsSupportCloudinit !== false)
          throw new Error('Alibaba original image does not prove its userdata creation request was rejected');
      }
    }
    if (Object.values(summary.unverifiedDiskIds ?? {}).length
      || inventoryDiskIds(summary).some(id => !summary.diskOwnershipProofs?.[id]))
      throw new Error('Alibaba unknown apply disk ownership evidence is incomplete');
    const ledger = await this.adminRepository.listBillingLedgerResources({ rangeInstanceId: instance.id });
    const billableIds = [...Object.values(summary.hostIds ?? {}),...inventoryDiskIds(summary),...Object.values(summary.natGatewayIds ?? {}),
      ...(summary.eipAllocationId ? [summary.eipAllocationId] : []),...Object.values(summary.eipAllocationIds ?? {})];
    if (billableIds.some(id => !ledger.some(row => row.cloudResourceId === id && row.cloudProvider === account.provider
      && row.cloudAccountUid === account.accountUid && row.regionId === account.defaultRegion && row.ownerUserId === instance.ownerUserId)))
      throw new Error('Alibaba unknown apply billing inventory is incomplete');
    const eipIds = new Set([summary.eipAllocationId,...Object.values(summary.eipAllocationIds ?? {})].filter(Boolean));
    for (const row of ledger.filter(row => !row.releasedAt && !['image','snapshot'].includes(row.cloudResourceType))) {
      if (row.rangeInstanceId !== instance.id || row.cloudProvider !== account.provider || row.cloudAccountUid !== account.accountUid
        || row.regionId !== account.defaultRegion || row.ownerUserId !== instance.ownerUserId)
        throw new Error('Alibaba unknown apply ledger differs from its original owner or account');
      if (!['ecs','disk','eip','nat_gateway','snat_entry','dnat_entry'].includes(row.cloudResourceType))
        throw new Error('Alibaba unknown apply ledger has an unsupported resource type');
      if (row.cloudResourceType === 'eip') eipIds.add(row.cloudResourceId);
      if (row.cloudResourceType === 'disk' && !inventoryDiskIds(summary).includes(row.cloudResourceId)
        || row.cloudResourceType === 'ecs' && !Object.values(summary.hostIds ?? {}).includes(row.cloudResourceId)
        || row.cloudResourceType === 'nat_gateway' && !Object.values(summary.natGatewayIds ?? {}).includes(row.cloudResourceId))
        throw new Error('Alibaba unknown apply ledger has resources outside its recorded inventory');
    }
    const current = async () => {
      signal?.throwIfAborted();
      if (!(await this.ownsProvisionJobClaim(job))) throw new Error('Range absence recovery claim is no longer active');
    };
    for (let round = 0; round < 2; round++) {
      await current();
      if ((await this.findResidualCloudResources(summary, account)).length)
        throw new Error('Alibaba original tracked resources remain; preserve unknown apply evidence');
      if (checkUnrecordedComputeResources) {
        await current();
        await this.assertAlibabaTaggedComputeResourcesAbsent(instance.id, account);
      }
      let total: number | null = null;
      const seen = new Set<string>();
      for (let page = 1; ; page++) {
        if (page > 50) throw new Error('Alibaba regional EIP inventory exceeds complete recovery bound');
        await current();
        const payload = await this.performAliyunRpcRequest<Record<string, unknown>>({ endpoint: `vpc.${account.defaultRegion}.aliyuncs.com`,
          version: ALICLOUD_VPC_API_VERSION, action: 'DescribeEipAddresses', accessKeyId: account.accessKeyId, accessKeySecret: account.accessKeySecret,
          parameters: { RegionId: account.defaultRegion, PageSize: '50', PageNumber: String(page) } });
        const rows = this.readJsonObject(payload.EipAddresses)?.EipAddress;
        if (!payload.RequestId || typeof payload.RequestId !== 'string' || !/^[a-zA-Z0-9-]{1,128}$/.test(payload.RequestId)
          || !Number.isSafeInteger(payload.TotalCount) || Number(payload.TotalCount) < 0 || Number(payload.TotalCount) > 2500
          || payload.PageNumber !== page || payload.PageSize !== 50 || !Array.isArray(rows)
          || payload.NextToken !== undefined && payload.NextToken !== '' || total !== null && payload.TotalCount !== total)
          throw new Error('Alibaba regional EIP recovery receipt is incomplete or changed');
        total = Number(payload.TotalCount);
        if (rows.length !== Math.min(50, Math.max(0,total - (page-1)*50))) throw new Error('Alibaba regional EIP recovery pagination is incomplete');
        for (const raw of rows) {
          const row = this.readJsonObject(raw);
          if (!row || typeof row.AllocationId !== 'string' || !/^eip-[a-zA-Z0-9]+$/.test(row.AllocationId) || seen.has(row.AllocationId)
            || typeof row.Name !== 'string' || row.RegionId !== undefined && row.RegionId !== account.defaultRegion)
            throw new Error('Alibaba regional EIP recovery returned malformed or foreign identities');
          seen.add(row.AllocationId);
          const rawTags = this.readJsonObject(row.Tags)?.Tag;
          if (rawTags !== undefined && !Array.isArray(rawTags)) throw new Error('Alibaba regional EIP recovery tags are malformed');
          const tags: Record<string, string> = Object.create(null);
          for (const rawTag of rawTags ?? []) {
            const tag = this.readJsonObject(rawTag);
            if (!tag || typeof tag.Key !== 'string' || !tag.Key || typeof tag.Value !== 'string' || Object.hasOwn(tags, tag.Key))
              throw new Error('Alibaba regional EIP recovery tags are malformed');
            tags[tag.Key] = tag.Value;
          }
          // Shared display names are not ownership. Unknown namesakes still require recovery.
          if (eipIds.has(row.AllocationId) || tags.RangeInstanceId === instance.id || tags.range_instance_id === instance.id
            || intent.eipNames.includes(row.Name) && !await this.isEipRecordedForAnotherRange(row.AllocationId, tags, instance, account))
            throw new Error('Alibaba original EIP candidate remains; preserve unknown apply evidence');
        }
        if (seen.size === total) break;
      }
    }
    await current();
  }

  private readRangeCreationReceipt(message: string | null) {
    try {
      const resources: unknown = JSON.parse(message ?? '').resources;
      return Array.isArray(resources) && resources.every(receipt => validRangeResourceCreatedEvent(receipt, 'alibaba_cloud'))
        ? resources as RangeResourceCreatedEvent[] : null;
    } catch {
      return null;
    }
  }

  private async assertAlibabaTaggedComputeResourcesAbsent(rangeInstanceId: string, account: ResolvedProvisioningRuntimeConfig) {
    const request = {
      endpoint: `ecs.${account.defaultRegion}.aliyuncs.com`, version: ALICLOUD_ECS_API_VERSION,
      accessKeyId: account.accessKeyId, accessKeySecret: account.accessKeySecret,
      parameters: { RegionId: account.defaultRegion, 'Tag.1.Key': 'RangeInstanceId', 'Tag.1.Value': rangeInstanceId, PageNumber: '1', PageSize: '100' },
    };
    const [instances, disks] = await Promise.all([
      this.performAliyunRpcRequest<{ Instances?: { Instance?: unknown } }>({ ...request, action: 'DescribeInstances' }),
      this.performAliyunRpcRequest<{ Disks?: { Disk?: unknown } }>({ ...request, action: 'DescribeDisks' }),
    ]);
    this.readVerificationPage(instances, instances.Instances?.Instance, 'InstanceId', []);
    this.readVerificationPage(disks, disks.Disks?.Disk, 'DiskId', []);
  }

  private async isEipRecordedForAnotherRange(id: string, tags: Record<string, string>, current: RangeInstanceRecord,
    account: ResolvedProvisioningRuntimeConfig) {
    const rangeId = tags.RangeInstanceId;
    if (!rangeId || rangeId === current.id || tags.range_instance_id && tags.range_instance_id !== rangeId) return false;
    const other = await this.adminRepository.getRangeInstanceById(rangeId);
    const bound = other?.resourceSummary?.executionContext;
    if (!other || other.cloudWorkspaceId !== current.cloudWorkspaceId || other.cloudProvider !== account.provider
      || !bound || bound.provider !== account.provider || bound.cloudAccountUid !== account.accountUid
      || bound.regionId !== account.defaultRegion || !bound.cloudAccountContextId || !bound.zoneId) return false;
    const expected = { CreatedBy: 'cyber-range-platform', PlatformManaged: 'true', CloudProvider: 'alibaba_cloud',
      CloudAccountUid: account.accountUid, CloudAccountContextId: bound.cloudAccountContextId, PlatformResourceType: 'eip',
      PlatformScope: other.ownerUserId ? 'user' : 'platform', ...(other.ownerUserId ? { PlatformUserId: other.ownerUserId } : {}) };
    if (Object.entries(expected).some(([key, value]) => tags[key] !== value) || !other.ownerUserId && tags.PlatformUserId) return false;
    const rows = await this.adminRepository.listBillingLedgerResources({ rangeInstanceId: other.id });
    const ledger = rows.find(row => row.cloudWorkspaceId === current.cloudWorkspaceId && row.rangeInstanceId === other.id
      && row.cloudProvider === account.provider && row.cloudAccountUid === account.accountUid && row.regionId === account.defaultRegion
      && row.cloudResourceType === 'eip' && row.cloudResourceId === id && !row.releasedAt
      && row.ownerUserId === other.ownerUserId && row.billingScope === expected.PlatformScope);
    if (!ledger?.sourceProvisionJobId || !tags.PlatformCreateJobId) return false;
    // Cloud tags can advance on an update; the ledger retains the original creation job.
    for (const jobId of new Set([ledger.sourceProvisionJobId, tags.PlatformCreateJobId])) {
      const source = await this.adminRepository.getProvisionJobById(jobId);
      if (!source || source.rangeInstanceId !== other.id || source.cloudWorkspaceId !== current.cloudWorkspaceId
        || !source.startedAt || !isProvisionResourceCreationJob(source)
        || source.jobType === 'update' && source.topologySnapshot?.operation !== 'update') return false;
    }
    return true;
  }

  private async findExistingInstanceIds(
    instanceIds: string[],
    runtimeConfig: {
      accessKeyId: string;
      accessKeySecret: string;
    },
    regionId: string,
  ) {
    if (instanceIds.length === 0) {
      return [];
    }

    const ids = [...new Set(instanceIds)];
    const existing: string[] = [];
    for (let offset = 0; offset < ids.length; offset += 100) {
      const requested = ids.slice(offset, offset + 100);
      const payload = await this.performAliyunRpcRequest<{
        TotalCount?: number;
        Instances?: { Instance?: Array<{ InstanceId?: string }> | { InstanceId?: string } };
      }>({
        endpoint: `ecs.${regionId}.aliyuncs.com`, version: ALICLOUD_ECS_API_VERSION, action: 'DescribeInstances',
        accessKeyId: runtimeConfig.accessKeyId, accessKeySecret: runtimeConfig.accessKeySecret,
        parameters: { RegionId: regionId, InstanceIds: JSON.stringify(requested), PageSize: '100', PageNumber: '1' },
      });
      const rows = this.readVerificationPage(payload, payload.Instances?.Instance, 'InstanceId', requested);
      existing.push(...rows.map(row => row.InstanceId!));
    }
    return existing;
  }

  private async checkVpcExists(
    vpcId: string,
    runtimeConfig: {
      accessKeyId: string;
      accessKeySecret: string;
    },
    regionId: string,
    hasFrozenInventory = false,
  ) {
    // The get API documents exact missing-ID receipts; a list API's arbitrary
    // HTTP 400 is not evidence that the recorded VPC was reclaimed.
    let payload: { RequestId?: string; VpcId?: string; RegionId?: string; Code?: unknown };
    try { payload = await this.performAliyunRpcRequest<typeof payload>({
      endpoint: `vpc.${regionId}.aliyuncs.com`,
      version: ALICLOUD_VPC_API_VERSION,
      action: 'DescribeVpcAttribute',
      accessKeyId: runtimeConfig.accessKeyId,
      accessKeySecret: runtimeConfig.accessKeySecret,
      parameters: {
        RegionId: regionId,
        VpcId: vpcId,
      },
    }); } catch (error) {
      // https://help.aliyun.com/en/vpc/developer-reference/api-vpc-2016-04-28-describevpcattribute
      if (hasFrozenInventory && /^vpc-[a-zA-Z0-9]+$/.test(vpcId) && error instanceof AliyunVerificationRequestError && error.requestId
        && error.action === 'DescribeVpcAttribute' && ((error.status === 400 && error.code === 'Forbidden.VpcNotFound')
          || (error.status === 404 && error.code === 'InvalidVpcId.NotFound'))) return false;
      throw error;
    }

    const validReceipt = Boolean(payload) && !payload.Code && typeof payload.RequestId === 'string' && /^[a-zA-Z0-9-]{1,128}$/.test(payload.RequestId);
    const validRegion = payload.RegionId === undefined || payload.RegionId === '' || payload.RegionId === regionId;
    if (validReceipt && validRegion && hasFrozenInventory && /^vpc-[a-zA-Z0-9]+$/.test(vpcId)
      && (payload.VpcId === undefined || payload.VpcId === '')) {
      // A real missing VPC can return an empty success body. That body alone is
      // not absence proof: independently enumerate the entire frozen region.
      return this.findVpcInCompleteRegionalInventory(vpcId, runtimeConfig, regionId);
    }
    if (!validReceipt || !validRegion || payload.VpcId !== vpcId) {
      // RegionId is optional in success receipts. The frozen regional endpoint
      // and signed RegionId request still bind the query to the original region.
      // Keep malformed receipts failed, exposing only bounded identity fields.
      const safe = (value: unknown) => value === undefined ? 'missing'
        : value === '' ? 'empty' : typeof value === 'string' && /^[a-zA-Z0-9-]{1,128}$/.test(value) ? value : 'invalid';
      throw new Error(`Cloud VPC destroy verification returned an unexpected resource identity (expectedVpcId=${safe(vpcId)}, VpcId=${safe(payload?.VpcId)}, RegionId=${safe(payload?.RegionId)}, RequestId=${safe(payload?.RequestId)})`);
    }
    return true;
  }

  private async findVpcInCompleteRegionalInventory(vpcId: string,
    runtimeConfig: { accessKeyId: string; accessKeySecret: string }, regionId: string) {
    const snapshot = async () => {
      const ids = new Set<string>();
      const counts: number[] = [];
      let queriedPages = 0;
      // DescribeVpcs defaults IsDefault to true. Explicitly query both modes
      // so default filtering cannot hide a recorded non-default VPC.
      for (const isDefault of ['true', 'false']) {
        let total: number | null = null;
        const categoryIds = new Set<string>();
        for (let pageNumber = 1; ; pageNumber += 1) {
          if (++queriedPages > 50) throw new Error('Cloud VPC inventory exceeds the complete verification page limit');
          const payload = await this.performAliyunRpcRequest<Record<string, unknown>>({
            endpoint: `vpc.${regionId}.aliyuncs.com`, version: ALICLOUD_VPC_API_VERSION, action: 'DescribeVpcs',
            ...runtimeConfig, parameters: { RegionId: regionId, IsDefault: isDefault, PageSize: '50', PageNumber: String(pageNumber) },
          });
          const group = this.readJsonObject(payload.Vpcs);
          const rows = group?.Vpc;
          if (payload.Code || typeof payload.RequestId !== 'string' || !/^[a-zA-Z0-9-]{1,128}$/.test(payload.RequestId)
            || !Number.isInteger(payload.TotalCount) || Number(payload.TotalCount) < 0 || Number(payload.TotalCount) > 2500
            || payload.PageNumber !== pageNumber || payload.PageSize !== 50 || !Array.isArray(rows)
            || (payload.NextToken !== undefined && payload.NextToken !== '')
            || (total !== null && total !== payload.TotalCount)) throw new Error('Cloud VPC inventory pagination is incomplete or changed during verification');
          total = Number(payload.TotalCount);
          const expectedRows = Math.min(50, Math.max(0, total - (pageNumber - 1) * 50));
          if (rows.length !== expectedRows) throw new Error('Cloud VPC inventory pagination is incomplete or changed during verification');
          for (const value of rows) {
            const row = this.readJsonObject(value);
            if (!row || typeof row.VpcId !== 'string' || !/^vpc-[a-zA-Z0-9]+$/.test(row.VpcId)
              || categoryIds.has(row.VpcId) || (row.RegionId !== undefined && row.RegionId !== '' && row.RegionId !== regionId))
              throw new Error('Cloud VPC inventory contains an invalid, duplicated or foreign-region identity');
            categoryIds.add(row.VpcId); ids.add(row.VpcId);
          }
          if (categoryIds.size === total) break;
        }
        counts.push(total!);
      }
      return JSON.stringify({ counts, ids: [...ids].sort() });
    };
    const first = await snapshot();
    const second = await snapshot();
    if (first !== second) throw new Error('Cloud VPC inventory changed between complete verification reads');
    const ids = (JSON.parse(first) as { ids: string[] }).ids;
    return ids.includes(vpcId);
  }

  private async checkVSwitchExists(
    vSwitchId: string,
    runtimeConfig: {
      accessKeyId: string;
      accessKeySecret: string;
    },
    regionId: string,
    hasFrozenInventory = false,
  ) {
    let payload: { VSwitches?: { VSwitch?: Array<{ VSwitchId?: string }> | { VSwitchId?: string } } };
    try { payload = await this.performAliyunRpcRequest<{
      VSwitches?: {
        VSwitch?: Array<{ VSwitchId?: string }> | { VSwitchId?: string };
      };
    }>({
      endpoint: `vpc.${regionId}.aliyuncs.com`,
      version: ALICLOUD_VPC_API_VERSION,
      action: 'DescribeVSwitches',
      accessKeyId: runtimeConfig.accessKeyId,
      accessKeySecret: runtimeConfig.accessKeySecret,
      parameters: {
        RegionId: regionId,
        // Query the exact recorded switch independently of its deleted parent.
        VSwitchId: vSwitchId, PageSize: '50', PageNumber: '1',
      },
    }); } catch (error) {
      // https://help.aliyun.com/zh/vpc/developer-reference/api-vpc-2016-04-28-describevswitches
      if (hasFrozenInventory && /^vsw-[a-zA-Z0-9]+$/.test(vSwitchId) && error instanceof AliyunVerificationRequestError && error.requestId
        && error.action === 'DescribeVSwitches' && error.status === 404 && error.code === 'InvalidVSwitchId.NotFound') return false;
      throw error;
    }

    return this.readVerificationPage(payload, payload.VSwitches?.VSwitch, 'VSwitchId', [vSwitchId]).length > 0;
  }

  private async checkNetworkInterfaceExists(
    networkInterfaceId: string,
    runtimeConfig: {
      accessKeyId: string;
      accessKeySecret: string;
    },
    regionId: string,
  ) {
    const payload = await this.performAliyunRpcRequest<{
      NetworkInterfaceSets?: {
        NetworkInterfaceSet?:
          | Array<{ NetworkInterfaceId?: string }>
          | { NetworkInterfaceId?: string };
      };
    }>({
      endpoint: `ecs.${regionId}.aliyuncs.com`,
      version: ALICLOUD_ECS_API_VERSION,
      action: 'DescribeNetworkInterfaces',
      accessKeyId: runtimeConfig.accessKeyId,
      accessKeySecret: runtimeConfig.accessKeySecret,
      parameters: {
        RegionId: regionId,
        'NetworkInterfaceId.1': networkInterfaceId, PageSize: '100', PageNumber: '1',
      },
    });

    return this.readVerificationPage(payload, payload.NetworkInterfaceSets?.NetworkInterfaceSet, 'NetworkInterfaceId', [networkInterfaceId]).length > 0;
  }

  private async checkNatGatewayExists(
    natGatewayId: string,
    runtimeConfig: {
      accessKeyId: string;
      accessKeySecret: string;
    },
    regionId: string,
  ) {
    const payload = await this.performAliyunRpcRequest<{
      NatGateways?: {
        NatGateway?: Array<{ NatGatewayId?: string }> | { NatGatewayId?: string };
      };
    }>({
      endpoint: `vpc.${regionId}.aliyuncs.com`,
      version: ALICLOUD_VPC_API_VERSION,
      action: 'DescribeNatGateways',
      accessKeyId: runtimeConfig.accessKeyId,
      accessKeySecret: runtimeConfig.accessKeySecret,
      parameters: {
        RegionId: regionId,
        NatGatewayId: natGatewayId, PageSize: '50', PageNumber: '1',
      },
    });

    return this.readVerificationPage(payload, payload.NatGateways?.NatGateway, 'NatGatewayId', [natGatewayId]).length > 0;
  }

  private async checkEipExists(
    allocationId: string,
    runtimeConfig: {
      accessKeyId: string;
      accessKeySecret: string;
    },
    regionId: string,
  ) {
    const payload = await this.performAliyunRpcRequest<{
      EipAddresses?: {
        EipAddress?: Array<{ AllocationId?: string }> | { AllocationId?: string };
      };
    }>({
      endpoint: `vpc.${regionId}.aliyuncs.com`,
      version: ALICLOUD_VPC_API_VERSION,
      action: 'DescribeEipAddresses',
      accessKeyId: runtimeConfig.accessKeyId,
      accessKeySecret: runtimeConfig.accessKeySecret,
      parameters: {
        RegionId: regionId,
        AllocationId: allocationId, PageSize: '100', PageNumber: '1',
      },
    });

    return this.readVerificationPage(payload, payload.EipAddresses?.EipAddress, 'AllocationId', [allocationId]).length > 0;
  }

  private async checkAliyunRecordedNetworkResource(kind: 'security_group' | 'network_acl' | 'snat_entry' | 'dnat_entry',
    recordedId: string, runtimeConfig: { accessKeyId: string; accessKeySecret: string }, regionId: string) {
    const specs = {
      security_group: { service: 'ecs', action: 'DescribeSecurityGroups', collection: 'SecurityGroups', item: 'SecurityGroup', field: 'SecurityGroupId', prefix: 'sg', parent: null },
      network_acl: { service: 'vpc', action: 'DescribeNetworkAcls', collection: 'NetworkAcls', item: 'NetworkAcl', field: 'NetworkAclId', prefix: 'nacl', parent: null },
      snat_entry: { service: 'vpc', action: 'DescribeSnatTableEntries', collection: 'SnatTableEntries', item: 'SnatTableEntry', field: 'SnatEntryId', prefix: 'snat', parent: 'SnatTableId' },
      dnat_entry: { service: 'vpc', action: 'DescribeForwardTableEntries', collection: 'ForwardTableEntries', item: 'ForwardTableEntry', field: 'ForwardEntryId', prefix: 'fwd', parent: 'ForwardTableId' },
    } as const;
    const spec = specs[kind], parts = recordedId.split(':'), id = parts.at(-1)!;
    if (parts.length > 2 || !new RegExp(`^${spec.prefix}-[a-zA-Z0-9]+$`).test(id)
      || (!spec.parent && parts.length !== 1)
      || (spec.parent && parts.length === 2 && !new RegExp(`^${kind === 'snat_entry' ? 'stb' : 'ftb'}-[a-zA-Z0-9]+$`).test(parts[0]))) {
      throw new Error('Cloud network verification requires an exact recorded resource and parent identity');
    }
    const parameters: Record<string, string> = { RegionId: regionId, [spec.field]: id, PageSize: '50', PageNumber: '1' };
    if (spec.parent && parts.length === 2) parameters[spec.parent] = parts[0];
    let payload: Record<string, any>;
    try {
      payload = await this.performAliyunRpcRequest({ endpoint: `${spec.service}.${regionId}.aliyuncs.com`,
        version: spec.service === 'ecs' ? ALICLOUD_ECS_API_VERSION : ALICLOUD_VPC_API_VERSION,
        action: spec.action, ...runtimeConfig, parameters });
    } catch (error) {
      // Only a typed receipt for this exact queried resource (or its frozen
      // parent table) proves absence. Permission and region errors do not.
      if (error instanceof AliyunVerificationRequestError && error.requestId
        && error.action === spec.action && [400, 404].includes(error.status)
        && (error.code === `Invalid${spec.field}.NotFound`
          || spec.parent && parts.length === 2 && error.code === `Invalid${spec.parent}.NotFound`)) return false;
      throw error;
    }
    const numeric = (value: unknown) => (typeof value === 'number' || typeof value === 'string') && /^\d+$/.test(String(value))
      && Number.isSafeInteger(Number(value)) ? Number(value) : NaN;
    const rows = Array.isArray(payload[spec.collection]) ? payload[spec.collection] : payload[spec.collection]?.[spec.item];
    const checked = this.readVerificationPage({ ...payload, TotalCount: numeric(payload.TotalCount), PageNumber: numeric(payload.PageNumber), PageSize: numeric(payload.PageSize) },
      rows, spec.field, [id]);
    if (checked.some(row => spec.parent && row[spec.parent] !== undefined && row[spec.parent] !== parameters[spec.parent]
      || row.RegionId !== undefined && row.RegionId !== regionId)) throw new Error('Cloud network verification returned a foreign region or parent identity');
    return checked.length > 0;
  }

  private readVerificationPage(payload: unknown, items: unknown, field: string, ids: string[]): Record<string, string>[] {
    const page = this.readJsonObject(payload);
    const rows = Array.isArray(items) ? items : items && typeof items === 'object' ? [items] : null;
    if (!page || typeof page.RequestId !== 'string' || !page.RequestId.trim() || page.Code || !rows
      || !Number.isInteger(page.TotalCount) || page.TotalCount !== rows.length || Number(page.PageNumber) !== 1
      || !Number.isInteger(Number(page.PageSize)) || Number(page.PageSize) < rows.length || Number(page.PageSize) < 1
      || (page.NextToken !== undefined && page.NextToken !== '')
      || rows.some(row => !row || typeof row[field] !== 'string' || !ids.includes(row[field]))
      || new Set(rows.map(row => row[field])).size !== rows.length) {
      throw new Error('Cloud destroy verification response is incomplete or contains unexpected resource identities');
    }
    return rows;
  }

  private async findExistingDiskIds(ids: string[], runtimeConfig: { accessKeyId: string; accessKeySecret: string }, regionId: string) {
    const unique = [...new Set(ids)], existing: string[] = [];
    for (let offset = 0; offset < unique.length; offset += 100) {
      const requested = unique.slice(offset, offset + 100);
      const payload = await this.performAliyunRpcRequest<{ Disks?: { Disk?: unknown } }>({
        endpoint: `ecs.${regionId}.aliyuncs.com`, version: ALICLOUD_ECS_API_VERSION, action: 'DescribeDisks',
        ...runtimeConfig, parameters: { RegionId: regionId, DiskIds: JSON.stringify(requested), PageSize: '100', PageNumber: '1' },
      });
      existing.push(...this.readVerificationPage(payload, payload.Disks?.Disk, 'DiskId', requested).map(row => row.DiskId));
    }
    return existing;
  }

  private async performAliyunRpcRequest<ResponsePayload>(input: {
    endpoint: string;
    version: string;
    action: string;
    accessKeyId: string;
    accessKeySecret: string;
    parameters?: Record<string, string>;
  }): Promise<ResponsePayload> {
    const execute = async (): Promise<ResponsePayload> => {
      const query = signAliyunRpcQuery(
        {
          Action: input.action,
          AccessKeyId: input.accessKeyId,
          Format: 'JSON',
          SignatureMethod: ALICLOUD_SIGNATURE_METHOD,
          SignatureNonce: randomUUID(),
          SignatureVersion: ALICLOUD_SIGNATURE_VERSION,
          Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
          Version: input.version,
          ...(input.parameters ?? {}),
        },
        input.accessKeySecret,
      );

      const response = await fetch(`https://${input.endpoint}/?${query}`, {
        method: 'GET',
        signal: AbortSignal.timeout(15_000),
        headers: {
          Accept: 'application/json',
        },
      });

      const payload: unknown = await response.json().catch(() => null);
      const object = this.readJsonObject(payload);
      if (!response.ok || object?.Code) {
        // Keep only bounded machine fields. The cloud Message/URL may contain
        // caller-provided or sensitive data and is never copied to job logs.
        const code = typeof object?.Code === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(object.Code) ? object.Code : null;
        const requestId = typeof object?.RequestId === 'string' && /^[a-zA-Z0-9-]{1,128}$/.test(object.RequestId) ? object.RequestId : null;
        throw new AliyunVerificationRequestError(input.action, response.status, code, requestId);
      }
      if (!object) throw new Error(`Aliyun ${input.action} returned an invalid JSON object`);
      return payload as ResponsePayload;
    };
    if (!input.action.startsWith('Describe')) return execute();
    return retryReadOnlyCloudRequest(execute, {
      isRetryable: (error) =>
        error instanceof AliyunVerificationRequestError && isAliyunReadThrottlingCode(error.code, error.status),
    });
  }

  private isFrozenAliyunInventory(summary: RangeResourceSummary, account: { provider?: string; accountUid?: string | null;
    cloudAccountContextId?: string | null; defaultRegion: string; defaultZoneId?: string; accountUidResolved?: boolean }) {
    const bound = summary.executionContext;
    return account.provider === 'alibaba_cloud' && account.accountUidResolved === true && Boolean(bound)
      && (!bound!.provider || bound!.provider === account.provider) && Boolean(bound!.cloudAccountUid)
      && bound!.cloudAccountUid === account.accountUid && Boolean(bound!.cloudAccountContextId)
      && bound!.cloudAccountContextId === account.cloudAccountContextId && bound!.regionId === account.defaultRegion
      && Boolean(bound!.zoneId) && bound!.zoneId === account.defaultZoneId;
  }

  private async failJob(
    job: ProvisionJobRecord,
    instance: RangeInstanceRecord,
    message: string,
    failedInstanceStatus?: 'create_failed' | 'destroy_failed',
  ) {
    if (instance.instanceMode === 'range') {
      const current = await this.adminRepository.getRangeInstanceById(instance.id);
      const status = current?.status === 'destroy_failed' ? 'destroy_failed'
        : failedInstanceStatus ?? this.resolveFailedInstanceStatus(job, instance);
      if (!(await this.adminRepository.updateRangeInstanceForProvisionJob(job.id, job.startedAt!, { status, errorSummary: message }))) return;
      if (!(await this.adminRepository.updateRangeProvisionJob(job.id, job.startedAt!, {
        status: 'failed', finishedAt: new Date(), errorSummary: message,
      }))) return;
      await this.finalizeDispatchedOperation(job, 'failed', 'PROVISIONING_FAILED');
      return;
    }
    await this.adminRepository.updateProvisionJob(job.id, {
      status: 'failed',
      finishedAt: new Date(),
      errorSummary: message,
    });

    const currentInstance = await this.adminRepository.getRangeInstanceById(instance.id);
    const resolvedFailedInstanceStatus = currentInstance?.status === 'destroy_failed'
      ? 'destroy_failed'
      : failedInstanceStatus ?? this.resolveFailedInstanceStatus(job, instance);

    await this.adminRepository.updateRangeInstance(instance.id, {
      status: resolvedFailedInstanceStatus,
      errorSummary: message,
    });
    await this.finalizeDispatchedOperation(job, 'failed', 'PROVISIONING_FAILED');
  }

  private async cleanupFailedRangeCreate(input: {
    instance: RangeInstanceRecord;
    job: ProvisionJobRecord;
    cloudContext: { id: string; accountUid: string; regionId: string } | null;
    cleanupInput: RangeProvisionDestroyInput;
    reportStep: RangeProvisionStepReporter;
  }) {
    const controller = new AbortController();
    const heartbeat = this.startProvisionJobHeartbeat([input.job], 'range', controller);
    try {
      // Cancellation of the settled apply is not cancellation of an owned compensation.
      if (!await this.ownsProvisionJobClaim(input.job)) throw new Error('Range cleanup claim is no longer active');
      const cleanupInput = { ...input.cleanupInput, signal: controller.signal,
        ...this.rangeRecoveryAssertions(input.job, input.instance, controller.signal, input.cleanupInput.runtimeConfig) };
      const current = await this.adminRepository.getRangeInstanceById(input.instance.id) ?? input.instance;
      const evidence = await this.captureRangeResources(input.job, current, cleanupInput, {
        ...cleanupInput.runtimeConfig!, accountUid: input.cloudContext?.accountUid ?? null,
      });
      await this.runWorkerStep(input.reportStep, 'cleanup_failed_create_resources', async () => {
        if (!(await this.ownsProvisionJobClaim(input.job))) throw new Error('Range operation claim is no longer active');
        await this.rangeProvisioner.destroy({ ...cleanupInput, reportStep: undefined, knownResourceSummary: evidence.resourceSummary ?? undefined,
          verifyUnresolvedApplyAbsence: intent => this.verifyAlibabaUnknownApplyAbsent(evidence, input.job, cleanupInput.runtimeConfig!, intent, cleanupInput.signal) });
        await this.verifyDestroyCompletion(evidence, cleanupInput.runtimeConfig!);
      });
      if (!(await this.ownsProvisionJobClaim(input.job))) throw new Error('Range operation claim is no longer active');
      await releaseRangeInstanceBillingLedger(this.adminRepository, evidence, new Date());
      if (input.instance.cloudProvider === 'openstack' && input.instance.cloudWorkspaceId && this.portMappings) {
        await this.portMappings
          .releaseAllMappingsForResourceId(input.instance.cloudWorkspaceId, input.instance.id)
          .catch(() => undefined);
      }
      if (input.cloudContext && input.job.startedAt) {
        const verifiedAt = new Date();
        const proof: FailedCreateCleanupProof = {
          version: 1, rangeInstanceId: input.instance.id, provisionJobId: input.job.id,
          claimStartedAt: input.job.startedAt.toISOString(), cloudAccountContextId: input.cloudContext.id,
          cloudAccountUid: input.cloudContext.accountUid, regionId: input.cloudContext.regionId,
        };
        await this.adminRepository.createProvisionJobStepLog({
          jobId: input.job.id, stepName: FAILED_CREATE_CLEANUP_PROOF_STEP, status: 'succeeded',
          message: JSON.stringify(proof), startedAt: verifiedAt, finishedAt: verifiedAt,
          stdoutExcerpt: null, stderrExcerpt: null,
        });
      }
      await this.updateRangeForClaim(input.job, { accessEntry: null, resourceSummary: evidence.resourceSummary?.executionContext ? {
        mode: 'opentofu', creationAttempted: false, executionContext: evidence.resourceSummary.executionContext,
        cloudReleaseDeadlines: evidence.resourceSummary.cloudReleaseDeadlines,
      } : null });
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : 'Unknown automatic cleanup failure';
    } finally {
      clearInterval(heartbeat);
      controller.abort();
    }
  }

  private async finalizeDispatchedOperation(
    job: ProvisionJobRecord,
    status?: 'succeeded' | 'failed',
    errorCode: string | null = null,
  ) {
    const event = await this.adminRepository.getDispatchedOperationByJobId(job.id);
    if (!event) {
      return;
    }

    // Power and expiry executors can leave a job pending observation or cancel a superseded target.
    if (!status) {
      const settled = await this.adminRepository.getProvisionJobById(job.id);
      if (!settled || settled.cloudWorkspaceId !== job.cloudWorkspaceId || settled.rangeInstanceId !== job.rangeInstanceId) return;
      if (settled.status === 'succeeded') status = 'succeeded';
      else if (settled.status === 'failed' || settled.status === 'cancelled') {
        status = 'failed';
        errorCode = settled.status === 'cancelled' ? 'PROVISIONING_CANCELLED' : 'PROVISIONING_FAILED';
      } else return;
    }
    const operation = await this.adminRepository.getIdempotentOperationByOperationId(event.operationId);
    const recoveryIntake = operation && ['web_range_instance_retry', 'web_range_instance_destroy'].includes(operation.toolName);
    if (!recoveryIntake && operation && operation.status === status) return;
    if (operation && !recoveryIntake) {
      await this.adminRepository.updateIdempotentOperation(operation.id, {
        status,
        errorCode,
        result: { ...operation.result, jobId: job.id, rangeInstanceId: job.rangeInstanceId },
      });
    }

    await this.adminRepository.appendOperationAuditEvent({
      operationId: event.operationId,
      requestId: event.requestId,
      actorUserId: event.actorUserId,
      source: event.source,
      oauthClientId: event.oauthClientId,
      toolName: event.toolName,
      phase: status,
      targetType: event.targetType,
      targetId: event.targetId,
      jobId: job.id,
      errorCode,
    });
  }

  private resolveFailedInstanceStatus(job: ProvisionJobRecord, instance: RangeInstanceRecord) {
    const effectiveJobType =
      job.jobType === 'retry'
        ? instance.status === 'pending_destroy' || instance.status === 'destroy_failed'
          ? 'destroy'
          : instance.status === 'pending_create' || instance.status === 'create_failed'
            ? 'create'
            : 'create'
        : job.jobType;

    if (effectiveJobType === 'destroy') {
      return 'destroy_failed' as const;
    }

    if (effectiveJobType === 'update') {
      return instance.status;
    }

    return 'create_failed' as const;
  }

  private createStepReporter(jobId: string): RangeProvisionStepReporter {
    const stepLogIds = new Map<string, string>();

    return async (event: RangeProvisionStepEvent) => {
      const payload = {
        message: event.message ?? null,
        stdoutExcerpt: event.stdoutExcerpt ?? null,
        stderrExcerpt: event.stderrExcerpt ?? null,
      };

      if (event.status === 'running') {
        const created = await this.adminRepository.createProvisionJobStepLog({
          jobId,
          stepName: event.stepName,
          status: 'running',
          startedAt: new Date(),
          finishedAt: null,
          ...payload,
        });

        stepLogIds.set(event.stepName, created.id);
        return;
      }

      const existingId = stepLogIds.get(event.stepName);

      if (existingId) {
        await this.adminRepository.updateProvisionJobStepLog(existingId, {
          status: event.status,
          finishedAt: new Date(),
          ...payload,
        });
        stepLogIds.delete(event.stepName);
        return;
      }

      await this.adminRepository.createProvisionJobStepLog({
        jobId,
        stepName: event.stepName,
        status: event.status,
        startedAt: new Date(),
        finishedAt: new Date(),
        ...payload,
      });
    };
  }

  private scheduleGuestDnsVerification(instance: RangeInstanceRecord, job: ProvisionJobRecord) {
    if (instance.instanceMode !== 'range' || !this.dnsVerification) return;
    try { this.dnsVerification.scheduleAll(instance.id, job.id, instance.cloudWorkspaceId); } catch {
      this.logger.warn('Guest DNS verification unavailable; cloud resources remain running without recreation.');
    }
  }

  private async runWorkerStep(
    reportStep: RangeProvisionStepReporter,
    stepName: string,
    action: () => Promise<void>,
  ) {
    await reportStep({
      stepName,
      status: 'running',
    });

    try {
      await action();
      await reportStep({
        stepName,
        status: 'succeeded',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown worker step failure';

      await reportStep({
        stepName,
        status: 'failed',
        message,
      });
      throw error;
    }
  }
}

function readWorkerConcurrency(name: string, fallback: number) {
  const value = Number(process.env[name] ?? fallback);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function readWorkerPollIntervalMs() {
  const configuredValue = Number(process.env.PROVISIONING_WORKER_POLL_INTERVAL_MS ?? DEFAULT_WORKER_POLL_INTERVAL_MS);

  return Number.isFinite(configuredValue) && configuredValue > 0
    ? configuredValue
    : DEFAULT_WORKER_POLL_INTERVAL_MS;
}

function readWorkerMaintenanceIntervalMs(pollIntervalMs: number) {
  const configuredValue = Number(process.env.PROVISIONING_WORKER_MAINTENANCE_INTERVAL_MS);
  if (Number.isFinite(configuredValue) && configuredValue > 0) {
    return configuredValue;
  }
  return pollIntervalMs;
}

function readInterruptedJobStaleAfterMs() {
  const configuredValue = Number(
    process.env.PROVISIONING_WORKER_INTERRUPTED_JOB_STALE_AFTER_MS ?? DEFAULT_INTERRUPTED_JOB_STALE_AFTER_MS,
  );

  return Number.isFinite(configuredValue) && configuredValue > 0
    ? configuredValue
    : DEFAULT_INTERRUPTED_JOB_STALE_AFTER_MS;
}

function readPlatformResourceReconciliationIntervalMs() {
  const configuredValue = Number(
    process.env.PLATFORM_RESOURCE_RECONCILIATION_INTERVAL_MS ?? DEFAULT_PLATFORM_RESOURCE_RECONCILIATION_INTERVAL_MS,
  );

  return Number.isFinite(configuredValue) && configuredValue > 0
    ? configuredValue
    : DEFAULT_PLATFORM_RESOURCE_RECONCILIATION_INTERVAL_MS;
}

function needsSingleInstancePublicIpRefresh(instance: RangeInstanceRecord | null) {
  return Boolean(
    instance &&
      instance.instanceMode === 'single' &&
      (instance.status === 'creating' || instance.status === 'running') &&
      ['ecs-native', 'opentofu'].includes(instance.resourceSummary?.mode ?? '') &&
      instance.resourceSummary?.hostIds &&
      (instance.status === 'creating' || !instance.accessEntry?.publicIp),
  );
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value as Record<string, unknown>).sort()
    .map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

/** Only an unchanged create/retry replay of the already-applied workspace may
 *  reuse the original launch as its approval. The resolved topology and every
 *  compiled host/network/rule definition must still match the immutable frozen
 *  launch definition; otherwise the confirmed preview/update flow is required. */
export function resolveReplayCreateApproval(instance: RangeInstanceRecord, snapshot: ProvisionJobTopologySnapshot): RangeChangeApproval | null {
  if (canonicalJson(instance.runtimeTopologyGraph) !== canonicalJson(snapshot.topologyGraph)
    || canonicalJson(instance.runtimeCompiledProvisionSpec) !== canonicalJson(snapshot.compiledProvisionSpec)) return null;
  const candidate = buildRangeChangeApproval(instance, snapshot);
  return candidate.addedHostKeys.length === 0 && candidate.deletedHostKeys.length === 0
    && !candidate.allowDnatRemoval && !candidate.allowSnatRemoval ? candidate : null;
}

function appendCleanupFailureMessage(createFailureMessage: string, cleanupFailureMessage: string | null) {
  return cleanupFailureMessage
    ? `${createFailureMessage}\nAutomatic cleanup failed: ${cleanupFailureMessage}`
    : createFailureMessage;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
