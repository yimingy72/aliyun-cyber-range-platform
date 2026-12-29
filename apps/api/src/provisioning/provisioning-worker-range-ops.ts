import type { Logger } from '@nestjs/common';
import type {
  ProvisionJobRecord, ProvisionJobTopologySnapshot, RangeInstanceRecord, RangeResourceSummary,
  RangeTemplateCompiledSpec, RangeTemplateTopologySpec, UpdateRangeInstanceInput,
} from '../admin/admin-record.types';
import { releaseRangeInstanceBillingLedger, syncRangeInstanceBillingLedger } from '../admin/billing-ledger-sync';
import { buildBillingTags } from '../admin/billing-tagging';
import { FAILED_CREATE_CLEANUP_PROOF_STEP, type FailedCreateCleanupProof } from '../admin/failed-create-cleanup-evidence';
import { assertDiskInventorySafe, mergeDiskInventory, readAttachedDiskInventory, verifyCloudReleaseSystemDiskPolicies, type AttachedDiskInventory } from '../admin/instance-disk-inventory';
import { verifiedExpiryEdit } from '../admin/instance-expiry-types';
import type { PlatformPortMappingService } from '../admin/platform-port-mapping.service';
import { isProvisionResourceCreationJob } from '../admin/provision-job-intent';
import { buildRangeChangeApproval, rangeChangeDigest, type RangeChangeApproval } from '../admin/range-draft-change-policy';
import { assertExistingHostBootstrapUnchanged } from '../admin/range-host-bootstrap-policy';
import { RangeTemplatesService } from '../admin/range-templates.service';
import type { SystemCloudAccountContext, SystemConfigService } from '../admin/system-config.service';
import { updateBillingLedgerResourceQuery } from '../database/admin-queries';
import { findVisiblePlatformUserById, type AdminTransactionsService } from '../database/admin-transactions.service';
import type { PrismaService } from '../database/prisma.service';
import { runWithBoundedConcurrency } from './provision-perf.utils';
import { rangeHasApplyEvidence, rangeSummaryHasIds, readUpdateTopologySnapshot, recordRangeResourceInventory, resolveReplayCreateApproval } from './provisioning-worker-range-create';
import { ALICLOUD_ECS_API_VERSION, isFrozenAliyunInventory, type AliyunRpcExecutor, type DestroyRuntimeConfig } from './provisioning-worker-verification';
import type { RangeProvisionDestroyInput, RangeProvisionStepReporter, RangeProvisioner, RangeResourceCreatedEvent, ResolvedProvisioningRuntimeConfig } from './provisioning.types';
import { validRangeResourceCreatedEvent } from './range-resource-creation-receipts';
import { retiredBillableIds, retiredResourceInventory } from './retired-resource-inventory';
import type { TeachingEnvironmentClosureService } from './teaching-environment-closure.service';

export { rangeHasApplyEvidence, rangeSummaryHasIds, readUpdateTopologySnapshot, recordRangeResourceInventory, resolveReplayCreateApproval };

const WORKER_DISK_INVENTORY_CONCURRENCY = 4;

type RangeBillingOptions = Pick<Parameters<typeof syncRangeInstanceBillingLedger>[0], 'previousResourceSummary' | 'onOwnershipConflict'>;

export type RangeWorkerContext = {
  prisma: PrismaService;
  adminTx: AdminTransactionsService;
  rangeProvisioner: RangeProvisioner;
  systemConfigService: SystemConfigService;
  teachingClosures?: TeachingEnvironmentClosureService;
  portMappings?: PlatformPortMappingService;
  logger: Logger;
  ownsClaim: (job: ProvisionJobRecord, mode?: RangeInstanceRecord['instanceMode']) => Promise<boolean>;
  updateRangeForClaim: (job: ProvisionJobRecord, input: UpdateRangeInstanceInput) => Promise<RangeInstanceRecord>;
  runWorkerStep: (reportStep: RangeProvisionStepReporter, stepName: string, action: () => Promise<void>) => Promise<void>;
  finalizeDispatchedOperation: (job: ProvisionJobRecord, status?: 'succeeded' | 'failed', errorCode?: string | null) => Promise<void>;
  startHeartbeat: (jobs: ProvisionJobRecord[], mode: RangeInstanceRecord['instanceMode'], controller?: AbortController) => NodeJS.Timeout;
  resolveAccountContext: () => Promise<SystemCloudAccountContext>;
  resolveEffectiveJobType: (job: ProvisionJobRecord, instance: RangeInstanceRecord) => 'create' | 'update' | 'destroy' | 'refresh_status';
  rpc: AliyunRpcExecutor;
  readOpenStackDisks: (context: ResolvedProvisioningRuntimeConfig, instanceId: string) => Promise<AttachedDiskInventory>;
  findResidual: (summary: RangeResourceSummary | null, config: DestroyRuntimeConfig, rangeInstanceId?: string) => Promise<string[]>;
  verifyDestroy: (instance: RangeInstanceRecord, config: DestroyRuntimeConfig) => Promise<void>;
  verifyAlibabaAbsent: (
    instance: RangeInstanceRecord, job: ProvisionJobRecord, account: ResolvedProvisioningRuntimeConfig,
    intent: Parameters<NonNullable<RangeProvisionDestroyInput['verifyUnresolvedApplyAbsence']>>[0], signal?: AbortSignal,
  ) => Promise<void>;
};

const syncRangeBilling = (
  ctx: Pick<RangeWorkerContext, 'prisma' | 'adminTx'>,
  instance: RangeInstanceRecord,
  jobId: string,
  context: { defaultRegion: string; accountUid: string | null },
  resourceSummary: RangeResourceSummary,
  billingOptions: RangeBillingOptions = {},
) =>
  syncRangeInstanceBillingLedger({
    prisma: ctx.prisma, adminTx: ctx.adminTx, instance, resourceSummary,
    regionId: context.defaultRegion, cloudAccountUid: context.accountUid,
    sourceProvisionJobId: jobId, billingStartAt: instance.createdAt, ...billingOptions,
  });

const recordInstantStepLog = (
  prisma: PrismaService,
  jobId: string,
  stepName: string,
  message: string,
  cloudWorkspaceId?: string,
) => {
  const now = new Date();
  return prisma.provisionJobStepLog.create({
    data: {
      jobId, ...(cloudWorkspaceId ? { cloudWorkspaceId } : {}),
      stepName, status: 'succeeded', message, startedAt: now, finishedAt: now, stdoutExcerpt: null, stderrExcerpt: null,
    },
  });
};

export async function resolveRangeAccountContext(
  ctx: RangeWorkerContext, instance: RangeInstanceRecord, job: ProvisionJobRecord,
): Promise<SystemCloudAccountContext> {
  if (!['alibaba_cloud', 'openstack'].includes(instance.cloudProvider)) {
    throw new Error('This cloud provider is not enabled for range provisioning or recovery');
  }
  const bound = instance.resourceSummary?.executionContext;
  if (ctx.rangeProvisioner.mode === 'dry-run') {
    if (instance.resourceSummary?.creationAttempted || bound || (instance.resourceSummary?.mode !== 'dry-run' && rangeSummaryHasIds(instance.resourceSummary))) {
      throw new Error('Dry-run cannot operate on a range with real cloud creation evidence');
    }
    return ctx.resolveAccountContext();
  }
  if (bound) {
    const service = ctx.systemConfigService;
    const context = typeof service.getExecutionAccountContext === 'function'
      ? await service.getExecutionAccountContext({ cloudAccountContextId: bound.cloudAccountContextId })
      : process.env.NODE_ENV === 'test' && typeof service.getAccountContextById === 'function'
        ? await service.getAccountContextById(bound.cloudAccountContextId)
        : await ctx.resolveAccountContext();
    if (context.provider !== instance.cloudProvider || (bound.provider && bound.provider !== context.provider)) {
      throw new Error('Range source cloud provider does not match the provisioner');
    }
    if (
      !context.accountUidResolved || context.accountUid !== bound.cloudAccountUid ||
      context.cloudAccountContextId !== bound.cloudAccountContextId || context.defaultRegion !== bound.regionId ||
      (context.provider !== 'openstack' && !bound.zoneId)
    ) throw new Error('Range execution account no longer matches its frozen cloud identity');
    return { ...context, defaultZoneId: bound.zoneId };
  }
  if ((await rangeHasApplyEvidence(ctx.prisma, instance)) || ['destroy', 'update'].includes(ctx.resolveEffectiveJobType(job, instance))) {
    throw new Error('Range has no verified source account binding; manual resource recovery is required');
  }
  const context = await ctx.resolveAccountContext();
  if (
    context.provider !== instance.cloudProvider || !context.accountUidResolved || !context.accountUid ||
    !context.cloudAccountContextId || !context.accessKeyId || !context.accessKeySecret ||
    !context.defaultRegion || (context.provider !== 'openstack' && !context.defaultZoneId)
  ) throw new Error('A verified cloud account context is required before range provisioning');
  await ctx.updateRangeForClaim(job, {
    resourceSummary: {
      mode: 'opentofu', creationAttempted: false,
      executionContext: {
        provider: context.provider, cloudAccountContextId: context.cloudAccountContextId,
        cloudAccountUid: context.accountUid, regionId: context.defaultRegion, zoneId: context.defaultZoneId,
      },
    },
  });
  return context;
}

export async function recordRangeApplyStart(
  ctx: RangeWorkerContext, instance: RangeInstanceRecord, job: ProvisionJobRecord,
  context: SystemCloudAccountContext, signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (!(await ctx.ownsClaim(job))) throw new Error('Range operation claim is no longer active');
  const current = (await ctx.prisma.rangeInstance.findUnique({ where: { id: instance.id } })) as unknown as RangeInstanceRecord | null;
  if (!current || (current.expiresAt && current.expiresAt <= new Date())) throw new Error('Range expired before cloud creation started');
  if (!context.cloudAccountContextId || !context.accountUid) throw new Error('Range execution account is not verified');
  await ctx.updateRangeForClaim(job, {
    resourceSummary: {
      ...current.resourceSummary, mode: 'opentofu', creationAttempted: true,
      executionContext: current.resourceSummary?.executionContext ?? {
        provider: context.provider, cloudAccountContextId: context.cloudAccountContextId,
        cloudAccountUid: context.accountUid, regionId: context.defaultRegion, zoneId: context.defaultZoneId,
      },
    },
  });
  signal?.throwIfAborted();
}

export async function freezeRangeExecutionZone(
  ctx: RangeWorkerContext, job: ProvisionJobRecord, context: SystemCloudAccountContext,
  zoneId: string, signal?: AbortSignal, recoveringProvenState = false,
): Promise<void> {
  signal?.throwIfAborted();
  if (typeof zoneId !== 'string' || !zoneId.startsWith(`${context.defaultRegion}-`) || !/^[a-z0-9-]+$/.test(zoneId) || !(await ctx.ownsClaim(job))) {
    throw new Error('Range execution zone requires its original region and active claim');
  }
  const current = (await ctx.prisma.rangeInstance.findUnique({ where: { id: job.rangeInstanceId } })) as unknown as RangeInstanceRecord | null;
  const bound = current?.resourceSummary?.executionContext;
  if (
    !current || !bound || bound.cloudAccountUid !== context.accountUid || bound.cloudAccountContextId !== context.cloudAccountContextId ||
    bound.regionId !== context.defaultRegion || current.cloudProvider !== context.provider || (bound.provider && bound.provider !== context.provider)
  ) throw new Error('Range execution zone differs from its frozen cloud identity');
  if (bound.zoneId !== zoneId) {
    if (job.topologySnapshot?.teachingRangeLaunchRequestId && !recoveringProvenState) throw new Error('Published teaching ranges require their frozen execution zone');
    if (!recoveringProvenState && (await rangeHasApplyEvidence(ctx.prisma, current))) throw new Error('Range execution zone cannot change after cloud apply');
    await ctx.updateRangeForClaim(job, { resourceSummary: { ...current.resourceSummary!, executionContext: { ...bound, zoneId } } });
  }
  context.defaultZoneId = zoneId;
  signal?.throwIfAborted();
}

export async function persistRangeCreationReceipt(
  ctx: RangeWorkerContext, job: ProvisionJobRecord, instance: RangeInstanceRecord,
  context: SystemCloudAccountContext, event: RangeResourceCreatedEvent, signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (
    ctx.rangeProvisioner.mode !== 'opentofu' || !isProvisionResourceCreationJob(job) || !validRangeResourceCreatedEvent(event, context.provider) ||
    !context.accountUid || !context.cloudAccountContextId || !context.defaultRegion || !context.defaultZoneId || !(await ctx.ownsClaim(job))
  ) throw new Error('Range creation receipt requires its original active creation claim');
  const current = (await ctx.prisma.rangeInstance.findUnique({ where: { id: instance.id } })) as unknown as RangeInstanceRecord | null;
  const workspaceId = job.cloudWorkspaceId ?? 'legacy-unbound';
  const bound = current?.resourceSummary?.executionContext;
  if (
    !current || current.id !== job.rangeInstanceId || current.instanceMode !== 'range' || current.ownerUserId !== instance.ownerUserId ||
    (current.cloudWorkspaceId ?? 'legacy-unbound') !== workspaceId || current.cloudProvider !== context.provider || !bound ||
    bound.cloudAccountUid !== context.accountUid || bound.cloudAccountContextId !== context.cloudAccountContextId ||
    bound.regionId !== context.defaultRegion || (bound.provider && bound.provider !== context.provider)
  ) throw new Error('Range creation receipt differs from its frozen workspace or cloud account');
  signal?.throwIfAborted();
  await recordInstantStepLog(
    ctx.prisma, job.id, 'range_resource_creation_receipt',
    JSON.stringify({
      version: 1, cloudProvider: context.provider, cloudWorkspaceId: workspaceId,
      rangeInstanceId: instance.id, sourceJobId: job.id, ownerUserId: instance.ownerUserId,
      executionContext: {
        provider: context.provider, cloudAccountUid: context.accountUid,
        cloudAccountContextId: context.cloudAccountContextId, regionId: context.defaultRegion, zoneId: bound.zoneId,
      },
      resources: [event],
    }),
    workspaceId,
  );
}

export async function persistHostCloudReleaseDeadlines(
  ctx: RangeWorkerContext, job: ProvisionJobRecord,
  deadlines: NonNullable<RangeResourceSummary['cloudReleaseDeadlines']>, signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (!(await ctx.ownsClaim(job))) throw new Error('Range operation claim is no longer active');
  const current = (await ctx.prisma.rangeInstance.findUnique({ where: { id: job.rangeInstanceId } })) as unknown as RangeInstanceRecord | null;
  if (!current?.expiresAt || current.expiresAt <= new Date()) throw new Error('Range expired before host creation');
  for (const [key, record] of Object.entries(deadlines)) {
    const previous = current.resourceSummary?.cloudReleaseDeadlines?.[key];
    if (
      Date.parse(record.platformExpiresAt) !== current.expiresAt.getTime() ||
      (previous && ['provider', 'platformExpiresAt', 'creationPhaseStartedAt', 'cloudReleaseAt', 'sourceProvisionJobId'].some((f) => (previous as any)[f] !== (record as any)[f]))
    ) throw new Error('Frozen host deadline changed before cloud creation');
  }
  await ctx.updateRangeForClaim(job, { resourceSummary: { ...current.resourceSummary, mode: 'opentofu', cloudReleaseDeadlines: deadlines } });
  await recordInstantStepLog(ctx.prisma, job.id, 'host_cloud_release_deadlines', JSON.stringify({ version: 1, deadlines }));
}

export function rangeRecoveryAssertions(
  ctx: RangeWorkerContext, job: ProvisionJobRecord, instance: RangeInstanceRecord,
  signal?: AbortSignal, context?: ResolvedProvisioningRuntimeConfig,
): Pick<RangeProvisionDestroyInput, 'assertRecoveryClaim' | 'assertRecoverySourceJob' | 'onExecutionZoneRecovered'> {
  return {
    ...(context?.provider === 'alibaba_cloud'
      ? { onExecutionZoneRecovered: (zoneId: string) => freezeRangeExecutionZone(ctx, job, context as SystemCloudAccountContext, zoneId, signal, true) }
      : {}),
    assertRecoveryClaim: async () => {
      signal?.throwIfAborted();
      if (!(await ctx.ownsClaim(job))) throw new Error('Range recovery claim is no longer active');
    },
    assertRecoverySourceJob: async (sourceJobId) => {
      const sourceJob = (await ctx.prisma.provisionJob.findUnique({ where: { id: sourceJobId } })) as unknown as ProvisionJobRecord | null;
      if (
        !sourceJob || sourceJob.rangeInstanceId !== instance.id ||
        (sourceJob.cloudWorkspaceId ?? 'legacy-unbound') !== (instance.cloudWorkspaceId ?? 'legacy-unbound') ||
        !isProvisionResourceCreationJob(sourceJob) || !sourceJob.startedAt ||
        (sourceJob.jobType === 'update' && sourceJob.topologySnapshot?.operation !== 'update')
      ) throw new Error('Tencent recovery has no original submitted platform job in its frozen workspace');
    },
  };
}

export async function captureRangeDisks(
  ctx: RangeWorkerContext, job: ProvisionJobRecord, instance: RangeInstanceRecord, summary: RangeResourceSummary,
  context: ResolvedProvisioningRuntimeConfig & { accountUid: string | null }, destroying: boolean, billingOptions: RangeBillingOptions = {},
): Promise<RangeResourceSummary> {
  if (summary.mode === 'dry-run' || !Object.keys(summary.hostIds ?? {}).length) return summary;
  const bound = summary.executionContext;
  if (!bound || !context.accountUid || bound.cloudAccountUid !== context.accountUid || bound.regionId !== context.defaultRegion) {
    throw new Error('Disk inventory requires the range frozen account identity');
  }
  const initial = await ctx.updateRangeForClaim(job, { resourceSummary: summary });
  await syncRangeBilling(ctx, initial, job.id, context, summary, billingOptions);
  const expectedTags: Record<string, string> = {
    CreatedBy: 'cyber-range-platform', RangeInstanceId: instance.id, PlatformScope: instance.ownerUserId ? 'user' : 'platform',
    CloudAccountUid: bound.cloudAccountUid, CloudAccountContextId: bound.cloudAccountContextId,
    ...(instance.ownerUserId ? { PlatformUserId: instance.ownerUserId } : {}),
  };
  const unverifiedIds = Object.values(summary.unverifiedDiskIds ?? {});
  const knownSystemDiskIds = Object.values(summary.systemDiskIds ?? {}).filter((id) => !unverifiedIds.includes(id));
  const knownDataDiskIds = Object.values(summary.dataDiskIds ?? {}).filter((id) => !unverifiedIds.includes(id));
  const inventoriedHostIds = new Set(Object.values(summary.diskInventoryHostIds ?? {}));

  const hostInventories = await runWithBoundedConcurrency(Object.entries(summary.hostIds ?? {}), WORKER_DISK_INVENTORY_CONCURRENCY, async ([hostKey, instanceId]) => {
    if (!(await ctx.ownsClaim(job))) throw new Error('Range operation claim is no longer active');
    const disks: AttachedDiskInventory = context.provider === 'openstack'
      ? await ctx.readOpenStackDisks(context, instanceId)
      : await readAttachedDiskInventory({
          rpc: (action, parameters) => ctx.rpc({
            endpoint: `ecs.${context.defaultRegion}.aliyuncs.com`, version: ALICLOUD_ECS_API_VERSION, action,
            accessKeyId: context.accessKeyId, accessKeySecret: context.accessKeySecret,
            parameters: { RegionId: context.defaultRegion, ...parameters },
          }),
          instanceId, knownSystemDiskIds, knownDataDiskIds, previouslyInventoried: inventoriedHostIds.has(instanceId), expectedTags,
        });
    return { hostKey, instanceId, disks };
  });
  const inventories: AttachedDiskInventory[] = [];
  for (const { hostKey, instanceId, disks } of hostInventories) {
    summary = mergeDiskInventory(summary, hostKey, disks, instanceId);
    inventories.push(disks);
  }
  summary = verifyCloudReleaseSystemDiskPolicies(summary);
  const persisted = await ctx.updateRangeForClaim(job, { resourceSummary: summary });
  await recordRangeResourceInventory(ctx.prisma, job, summary);
  await syncRangeBilling(ctx, persisted, job.id, context, summary, billingOptions);
  for (const disks of inventories) assertDiskInventorySafe(disks, destroying);
  return summary;
}

export async function captureRangeResources(
  ctx: RangeWorkerContext, job: ProvisionJobRecord, instance: RangeInstanceRecord,
  input: RangeProvisionDestroyInput, context: ResolvedProvisioningRuntimeConfig & { accountUid: string | null },
): Promise<RangeInstanceRecord> {
  input.signal?.throwIfAborted();
  if (!(await ctx.ownsClaim(job))) throw new Error('Range operation claim is no longer active');
  let current = ((await ctx.prisma.rangeInstance.findUnique({ where: { id: instance.id } })) as unknown as RangeInstanceRecord | null) ?? instance;
  if (ctx.rangeProvisioner.mode === 'dry-run') return current;
  if (!ctx.rangeProvisioner.inspectResources) throw new Error('Range provider cannot inspect persisted resource identities before cleanup');
  const bound = current.resourceSummary?.executionContext;
  const observed = await ctx.rangeProvisioner.inspectResources({
    ...input, ...rangeRecoveryAssertions(ctx, job, instance, input.signal, context),
    billingTags: { ...input.billingTags, ...(bound ? { CloudAccountContextId: bound.cloudAccountContextId, CloudAccountUid: bound.cloudAccountUid } : {}) },
  });
  current = ((await ctx.prisma.rangeInstance.findUnique({ where: { id: instance.id } })) as unknown as RangeInstanceRecord | null) ?? current;
  if (!observed && input.requirePersistedState) throw new Error('Range persisted state is missing; cleanup cannot be proven');
  const previousResourceSummary = current.resourceSummary;
  let summary: RangeResourceSummary = { ...current.resourceSummary, mode: 'opentofu' };
  if (observed) {
    for (const [field, value] of Object.entries(observed)) {
      if (field.endsWith('Ids') && value && typeof value === 'object') {
        const merged = { ...((summary as any)[field] ?? {}) };
        for (const [key, id] of Object.entries(value)) merged[merged[key] && merged[key] !== id ? `observed:${key}` : key] = id;
        (summary as any)[field] = merged;
      } else if (field === 'vpcId' || field === 'eipAllocationId') {
        if ((summary as any)[field] && (summary as any)[field] !== value) throw new Error('Range state resource identity conflicts with persisted inventory');
        (summary as any)[field] = value;
      }
    }
  }
  const billingOptions: RangeBillingOptions = { previousResourceSummary };
  if (input.requirePersistedState && observed && isFrozenAliyunInventory(summary, context)) {
    const reported = new Set<string>();
    billingOptions.onOwnershipConflict = async (spec) => {
      const key = `${spec.cloudResourceType}:${spec.cloudResourceId}`;
      if (reported.has(key)) return;
      reported.add(key);
      await ctx.prisma.provisionJobStepLog.create({
        data: { jobId: job.id, stepName: 'billing_ownership_conflict', status: 'failed', message: `Billing ownership requires review for ${key}.` },
      });
    };
  }
  summary = await captureRangeDisks(ctx, job, instance, summary, context, true, billingOptions);
  const persisted = await ctx.updateRangeForClaim(job, { resourceSummary: summary });
  await recordRangeResourceInventory(ctx.prisma, job, summary);
  await syncRangeBilling(ctx, persisted, job.id, context, summary, billingOptions);
  return persisted;
}

export async function assertRangeSnapshotImages(
  ctx: Pick<RangeWorkerContext, 'prisma' | 'systemConfigService' | 'adminTx'>,
  instance: RangeInstanceRecord, snapshot: ProvisionJobTopologySnapshot, onlyHostKeys?: string[],
): Promise<void> {
  const owner = instance.ownerUserId ? await findVisiblePlatformUserById(ctx.prisma, instance.ownerUserId) : undefined;
  const templates = new RangeTemplatesService(ctx.prisma, ctx.systemConfigService, ctx.adminTx);
  if (onlyHostKeys) {
    await templates.assertTopologyGraphEcsImageSelections(
      { nodes: (snapshot.topologyGraph.nodes as any[]).filter((n) => n.kind === 'ecs' && onlyHostKeys.includes(n.id)) },
      owner ?? undefined,
    );
    return;
  }
  await templates.assertTemplateEcsImageSelections({ ...snapshot, topologySpec: snapshot.topologySpec as RangeTemplateTopologySpec }, owner ?? undefined);
}

export async function syncOpenStackRangePortMappings(
  ctx: Pick<RangeWorkerContext, 'portMappings' | 'logger'>,
  params: {
    instance: RangeInstanceRecord; current: RangeInstanceRecord | null; accountContext: SystemCloudAccountContext;
    accessEntry: RangeInstanceRecord['accessEntry']; resourceSummary: RangeResourceSummary;
    runtimeCredentials: RangeInstanceRecord['runtimeCredentials']; phase: 'create' | 'update';
  },
): Promise<void> {
  if (params.accountContext.provider !== 'openstack' || !ctx.portMappings) return;
  const wsId = params.instance.cloudWorkspaceId ?? params.current?.cloudWorkspaceId;
  if (!wsId) return;
  await ctx.portMappings
    .syncRangeMappings({
      cloudWorkspaceId: wsId, rangeInstanceId: params.instance.id, accessEntry: params.accessEntry,
      resourceSummary: params.resourceSummary, runtimeCredentials: params.runtimeCredentials,
      providerConfig: params.accountContext.providerConfig,
    })
    .catch((err) => {
      const verb = params.phase === 'update' ? 're-sync' : 'sync';
      const suffix = params.phase === 'update' ? ' after update' : '';
      const msg = err instanceof Error ? err.message : String(err);
      ctx.logger.warn(`Failed to ${verb} OpenStack platform port mappings${suffix} for range ${params.instance.id}: ${msg}`);
    });
}

export async function processRangeDestroyJob(
  ctx: RangeWorkerContext, job: ProvisionJobRecord, instance: RangeInstanceRecord,
  accountContext: SystemCloudAccountContext, reportStep: RangeProvisionStepReporter, signal?: AbortSignal,
): Promise<void> {
  if (!(await ctx.ownsClaim(job))) return;
  await ctx.runWorkerStep(reportStep, 'prepare', async () => {
    await ctx.updateRangeForClaim(job, { status: 'destroying' });
  });
  const cleanupInput: RangeProvisionDestroyInput = {
    rangeInstanceId: instance.id, templateModulePath: instance.templateModulePathSnapshot ?? '',
    allocatedCidr: instance.allocatedCidr, runtimeConfig: accountContext, reportStep, signal,
    ...rangeRecoveryAssertions(ctx, job, instance, signal, accountContext),
    requirePersistedState: await rangeHasApplyEvidence(ctx.prisma, instance),
    billingTags: accountContext.cloudAccountContextId
      ? {
          CloudAccountContextId: accountContext.cloudAccountContextId, CloudAccountUid: accountContext.accountUid!,
          PlatformScope: instance.ownerUserId ? 'user' : 'platform',
          ...(instance.ownerUserId ? { PlatformUserId: instance.ownerUserId } : {}),
        }
      : undefined,
  };
  const evidence = await captureRangeResources(ctx, job, instance, cleanupInput, accountContext);
  cleanupInput.knownResourceSummary = evidence.resourceSummary ?? undefined;
  cleanupInput.verifyUnresolvedApplyAbsence = (intent) => ctx.verifyAlibabaAbsent(evidence, job, accountContext, intent, signal);
  await ctx.rangeProvisioner.destroy(cleanupInput);
  await ctx.runWorkerStep(reportStep, 'verify_destroy', async () => {
    await ctx.verifyDestroy(evidence, accountContext);
  });
  if (!(await ctx.ownsClaim(job))) return;
  await releaseRangeInstanceBillingLedger(ctx.prisma, evidence, new Date());
  if (accountContext.provider === 'openstack' && instance.cloudWorkspaceId && ctx.portMappings) {
    await ctx.portMappings.releaseMappingsForResource(instance.cloudWorkspaceId, ['range_dnat', 'range_vm', 'single_vm'], instance.id).catch(() => undefined);
  }
  await ctx.updateRangeForClaim(job, {
    status: 'destroyed', accessEntry: null, errorSummary: null,
    resourceSummary: evidence.resourceSummary?.executionContext
      ? {
          mode: 'opentofu',
          creationAttempted: false,
          cloudReleaseDeadlines: evidence.resourceSummary.cloudReleaseDeadlines,
          executionContext: evidence.resourceSummary.executionContext,
        }
      : null,
  });
  if (!(await ctx.adminTx.updateRangeProvisionJob(job.id, job.startedAt!, { status: 'succeeded', finishedAt: new Date(), errorSummary: null }))) return;
  await ctx.finalizeDispatchedOperation(job, 'succeeded');
}

export async function processRangeInstanceUpdateJob(
  ctx: RangeWorkerContext,
  input: {
    job: ProvisionJobRecord; instance: RangeInstanceRecord; runtimeConfig: SystemCloudAccountContext;
    reportStep: RangeProvisionStepReporter; accountContext: SystemCloudAccountContext;
    onApplyStart: () => void; signal?: AbortSignal;
  },
): Promise<void> {
  const topologySnapshot = readUpdateTopologySnapshot(input.job.topologySnapshot);
  const checkTeaching = async () => {
    if (input.job.topologySnapshot?.teachingMaintenance || input.instance.teachingAttemptId) {
      if (!ctx.teachingClosures) throw new Error('Teaching update authorization unavailable');
      await ctx.teachingClosures.checkTopologyDispatch(input.job);
    }
  };
  await checkTeaching();
  if (!topologySnapshot) throw new Error('Update job topology snapshot is missing or invalid');

  await ctx.runWorkerStep(input.reportStep, 'prepare', async () => {
    await ctx.updateRangeForClaim(input.job, { errorSummary: null });
  });
  if (!(await ctx.ownsClaim(input.job))) return;

  const beforeUpdate = (await ctx.prisma.rangeInstance.findUnique({ where: { id: input.instance.id } })) as unknown as RangeInstanceRecord | null;
  if (!beforeUpdate) throw new Error('Range instance disappeared before topology update');
  if (beforeUpdate.expiresAt && beforeUpdate.expiresAt <= new Date()) throw new Error('Range expired before runtime topology update');
  await verifiedExpiryEdit(ctx.prisma, beforeUpdate);
  const approval = (topologySnapshot as ProvisionJobTopologySnapshot & { changeApproval?: RangeChangeApproval }).changeApproval;
  assertExistingHostBootstrapUnchanged(beforeUpdate, topologySnapshot.topologyGraph);
  if (ctx.rangeProvisioner.mode === 'opentofu' && !approval) throw new Error('Runtime topology update requires its confirmed preview');
  if (approval && rangeChangeDigest(approval) !== rangeChangeDigest(buildRangeChangeApproval(beforeUpdate, topologySnapshot))) {
    throw new Error('Runtime topology update no longer matches its confirmed preview');
  }
  if (topologySnapshot.operation) await assertRangeSnapshotImages(ctx, beforeUpdate, topologySnapshot, approval?.addedHostKeys);

  const beforeResources = beforeUpdate.resourceSummary
    ? await captureRangeDisks(ctx, input.job, beforeUpdate, beforeUpdate.resourceSummary, input.accountContext, true)
    : null;
  const result = await ctx.rangeProvisioner.create({
    rangeInstanceId: input.instance.id,
    ...(beforeResources ? { knownResourceSummary: beforeResources } : {}),
    expiresAt: input.instance.expiresAt?.toISOString(),
    ...(approval ? { changeApproval: approval } : {}),
    templateModulePath: topologySnapshot.templateModulePath, allocatedCidr: input.instance.allocatedCidr,
    preserveWorkspaceState: true, requirePersistedState: true, signal: input.signal,
    onExecutionZoneSelected: (zoneId) => freezeRangeExecutionZone(ctx, input.job, input.accountContext, zoneId, input.signal),
    onHostCreationPhase: (deadlines) => persistHostCloudReleaseDeadlines(ctx, input.job, deadlines, input.signal),
    onResourceCreated: (event) => persistRangeCreationReceipt(ctx, input.job, input.instance, input.accountContext, event, input.signal),
    onApplyStart: async () => {
      await checkTeaching();
      const current = (await ctx.prisma.rangeInstance.findUnique({ where: { id: input.instance.id } })) as unknown as RangeInstanceRecord | null;
      if (
        !current ||
        (current.expiresAt && current.expiresAt <= new Date()) ||
        (approval && rangeChangeDigest(approval) !== rangeChangeDigest(buildRangeChangeApproval(current, topologySnapshot)))
      ) {
        throw new Error('Runtime topology identity or expiry changed before cloud apply');
      }
      await recordRangeApplyStart(ctx, input.instance, input.job, input.accountContext, input.signal);
      input.onApplyStart();
    },
    runtimeConfig: input.runtimeConfig,
    runtimeCredentials: topologySnapshot.runtimeCredentials ?? input.instance.runtimeCredentials ?? undefined,
    topologyGraph: topologySnapshot.topologyGraph,
    topologySpec: topologySnapshot.topologySpec as RangeTemplateTopologySpec,
    compiledProvisionSpec: topologySnapshot.compiledProvisionSpec,
    compiledSpec: topologySnapshot.compiledSpec as RangeTemplateCompiledSpec,
    billingTags: {
      PlatformCreateJobId: input.job.id, CloudProvider: input.accountContext.provider,
      CloudAccountContextId: input.accountContext.cloudAccountContextId!, CloudAccountUid: input.accountContext.accountUid!,
      ExecutionBackend: 'opentofu',
      ...buildBillingTags({
        billingScope: input.instance.ownerUserId ? 'user' : 'platform', ownerUserId: input.instance.ownerUserId,
        rangeInstanceId: input.instance.id, singleInstanceBatchId: input.instance.singleInstanceBatchId ?? null,
        platformResourceType: 'range', billingStartAt: new Date(),
      }),
    },
    reportStep: input.reportStep,
  });

  if (!(await ctx.ownsClaim(input.job))) return;
  await ctx.runWorkerStep(input.reportStep, 'persist_update_result', async () => {
    const current = (await ctx.prisma.rangeInstance.findUnique({ where: { id: input.instance.id } })) as unknown as RangeInstanceRecord | null;
    let resourceSummary = await captureRangeDisks(
      ctx, input.job, input.instance,
      {
        ...result.resourceSummary, retiredResources: retiredResourceInventory(beforeResources, result.resourceSummary),
        diskInventoryHostIds: beforeResources?.diskInventoryHostIds,
        creationAttempted: current?.resourceSummary?.creationAttempted, executionContext: current?.resourceSummary?.executionContext,
      },
      input.accountContext, false, { previousResourceSummary: beforeResources },
    );
    resourceSummary = { ...resourceSummary, retiredResources: retiredResourceInventory(beforeResources, resourceSummary) };
    await ctx.updateRangeForClaim(input.job, { resourceSummary });
    await recordRangeResourceInventory(ctx.prisma, input.job, resourceSummary);
    await syncRangeBilling(ctx, input.instance, input.job.id, input.accountContext, resourceSummary, { previousResourceSummary: beforeResources });
    if (resourceSummary.retiredResources) {
      const remaining = await ctx.findResidual(resourceSummary.retiredResources, input.runtimeConfig);
      if (remaining.length) throw new Error(`Replaced range resources remain after update: ${remaining.join(', ')}`);
      const retiredIds = retiredBillableIds(resourceSummary.retiredResources);
      for (const ledger of await ctx.prisma.billingLedgerResource.findMany({ where: { rangeInstanceId: input.instance.id }, orderBy: { createdAt: 'desc' } })) {
        if (
          retiredIds.has(ledger.cloudResourceId) && ledger.regionId === input.accountContext.defaultRegion &&
          ledger.cloudAccountUid === input.accountContext.accountUid && ledger.ownerUserId === input.instance.ownerUserId && !ledger.releasedAt
        ) {
          if (!(await ctx.ownsClaim(input.job))) throw new Error('Range operation claim is no longer active');
          await updateBillingLedgerResourceQuery(ctx.prisma, ledger.id, { releasedAt: new Date() });
        }
      }
      resourceSummary = { ...resourceSummary, retiredResources: null };
    }
    await ctx.adminTx.completeRangeInstanceDraftApply(input.instance.id, {
      runtimeTopologyGraph: topologySnapshot.topologyGraph, runtimeScenarioTemplateSpec: topologySnapshot.scenarioTemplateSpec,
      runtimeCompiledProvisionSpec: topologySnapshot.compiledProvisionSpec, expectedDraftRevision: topologySnapshot.draftRevision,
      provisionJobId: input.job.id, claimStartedAt: input.job.startedAt!,
      runtimeCredentials: topologySnapshot.runtimeCredentials ?? input.instance.runtimeCredentials ?? null,
      accessEntry: result.accessEntry, resourceSummary, errorSummary: null,
    });
    await syncOpenStackRangePortMappings(ctx, {
      instance: input.instance, current, accountContext: input.accountContext, accessEntry: result.accessEntry,
      resourceSummary, runtimeCredentials: topologySnapshot.runtimeCredentials ?? input.instance.runtimeCredentials ?? null, phase: 'update',
    });
  });
}

export async function cleanupFailedRangeCreate(
  ctx: RangeWorkerContext,
  input: {
    instance: RangeInstanceRecord; job: ProvisionJobRecord;
    cloudContext: { id: string; accountUid: string; regionId: string } | null;
    cleanupInput: RangeProvisionDestroyInput; reportStep: RangeProvisionStepReporter;
  },
): Promise<string | null> {
  const controller = new AbortController();
  const heartbeat = ctx.startHeartbeat([input.job], 'range', controller);
  try {
    if (!(await ctx.ownsClaim(input.job))) throw new Error('Range cleanup claim is no longer active');
    const cleanupInput: RangeProvisionDestroyInput = {
      ...input.cleanupInput, signal: controller.signal,
      ...rangeRecoveryAssertions(ctx, input.job, input.instance, controller.signal, input.cleanupInput.runtimeConfig),
    };
    const current = ((await ctx.prisma.rangeInstance.findUnique({ where: { id: input.instance.id } })) as unknown as RangeInstanceRecord | null) ?? input.instance;
    const evidence = await captureRangeResources(ctx, input.job, current, cleanupInput, {
      ...cleanupInput.runtimeConfig!, accountUid: input.cloudContext?.accountUid ?? null,
    });
    await ctx.runWorkerStep(input.reportStep, 'cleanup_failed_create_resources', async () => {
      if (!(await ctx.ownsClaim(input.job))) throw new Error('Range operation claim is no longer active');
      await ctx.rangeProvisioner.destroy({
        ...cleanupInput, reportStep: undefined, knownResourceSummary: evidence.resourceSummary ?? undefined,
        verifyUnresolvedApplyAbsence: (intent) => ctx.verifyAlibabaAbsent(evidence, input.job, cleanupInput.runtimeConfig!, intent, cleanupInput.signal),
      });
      await ctx.verifyDestroy(evidence, cleanupInput.runtimeConfig!);
    });
    if (!(await ctx.ownsClaim(input.job))) throw new Error('Range operation claim is no longer active');
    await releaseRangeInstanceBillingLedger(ctx.prisma, evidence, new Date());
    if (input.instance.cloudProvider === 'openstack' && input.instance.cloudWorkspaceId && ctx.portMappings) {
      await ctx.portMappings.releaseAllMappingsForResourceId(input.instance.cloudWorkspaceId, input.instance.id).catch(() => undefined);
    }
    if (input.cloudContext && input.job.startedAt) {
      const proof: FailedCreateCleanupProof = {
        version: 1, rangeInstanceId: input.instance.id, provisionJobId: input.job.id,
        claimStartedAt: input.job.startedAt.toISOString(), cloudAccountContextId: input.cloudContext.id,
        cloudAccountUid: input.cloudContext.accountUid, regionId: input.cloudContext.regionId,
      };
      await recordInstantStepLog(ctx.prisma, input.job.id, FAILED_CREATE_CLEANUP_PROOF_STEP, JSON.stringify(proof));
    }
    await ctx.updateRangeForClaim(input.job, {
      accessEntry: null,
      resourceSummary: evidence.resourceSummary?.executionContext
        ? {
            mode: 'opentofu',
            creationAttempted: false,
            executionContext: evidence.resourceSummary.executionContext,
            cloudReleaseDeadlines: evidence.resourceSummary.cloudReleaseDeadlines,
          }
        : null,
    });
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : 'Unknown automatic cleanup failure';
  } finally {
    clearInterval(heartbeat);
    controller.abort();
  }
}
