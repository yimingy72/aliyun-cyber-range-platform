import type {
  AdminRepository,
  BillingLedgerResourceType,
  BillingLedgerResourceRecord,
  BillingScope,
  RangeInstanceRecord,
  RangeResourceSummary,
} from './admin.repository';
import { inventoryDiskIds } from './instance-disk-inventory';
import { isProvisionLaunchJob, isProvisionResourceCreationJob } from './provision-job-intent';
import { runWithBoundedConcurrency } from '../provisioning/provision-perf.utils';

const BILLING_LEDGER_SYNC_CONCURRENCY = 6;

type SyncRangeInstanceBillingLedgerInput = {
  repository: AdminRepository;
  instance: RangeInstanceRecord;
  regionId: string;
  cloudAccountUid?: string | null;
  resourceSummary: RangeResourceSummary | null;
  previousResourceSummary?: RangeResourceSummary | null;
  verifiedPresentAt?: Date;
  sourceProvisionJobId?: string | null;
  billingStartAt: Date;
  onOwnershipConflict?: (spec: LedgerSpec) => Promise<void>;
};

type LedgerSpec = {
  cloudResourceId: string;
  cloudResourceType: BillingLedgerResourceType;
};

function normalizeResourceId(value: string | null | undefined) {
  const trimmed = value?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : null;
}

function collectResourceIds(values: Record<string, string> | null | undefined) {
  return [...new Set(Object.values(values ?? {}).map(normalizeResourceId).filter((value): value is string => Boolean(value)))];
}

function resolveBillingScope(instance: RangeInstanceRecord): BillingScope {
  return instance.ownerUserId ? 'user' : 'platform';
}

function diskInventory(summary: RangeResourceSummary): Record<string, unknown> {
  return { hostIds: summary.hostIds ?? {}, systemDiskIds: summary.systemDiskIds ?? {}, dataDiskIds: summary.dataDiskIds ?? {},
    diskOwnershipProofs: summary.diskOwnershipProofs ?? {}, ...(summary.retiredResources ? { retiredResources: diskInventory(summary.retiredResources) } : {}) };
}

function buildLedgerSpecs(resourceSummary: RangeResourceSummary | null): LedgerSpec[] {
  if (!resourceSummary) {
    return [];
  }

  const specs: LedgerSpec[] = [];
  const hostIds = collectResourceIds(resourceSummary.hostIds);

  for (const hostId of hostIds) {
    specs.push({ cloudResourceId: hostId, cloudResourceType: 'ecs' });
  }

  for (const diskId of inventoryDiskIds(resourceSummary)) {
    specs.push({ cloudResourceId: diskId, cloudResourceType: 'disk' });
  }

  const eipIds = [
    ...collectResourceIds(resourceSummary.eipAllocationIds),
    ...(normalizeResourceId(resourceSummary.eipAllocationId) ? [normalizeResourceId(resourceSummary.eipAllocationId)!] : []),
  ];

  for (const eipId of new Set(eipIds)) {
    specs.push({ cloudResourceId: eipId, cloudResourceType: 'eip' });
  }

  for (const natGatewayId of collectResourceIds(resourceSummary.natGatewayIds)) {
    specs.push({ cloudResourceId: natGatewayId, cloudResourceType: 'nat_gateway' });
  }

  for (const snatEntryId of collectResourceIds(resourceSummary.snatEntryIds)) {
    specs.push({ cloudResourceId: snatEntryId, cloudResourceType: 'snat_entry' });
  }

  for (const dnatEntryId of collectResourceIds(resourceSummary.dnatEntryIds)) {
    specs.push({ cloudResourceId: dnatEntryId, cloudResourceType: 'dnat_entry' });
  }

  return [...new Map(specs.map(spec => [ledgerKey(spec), spec])).values()];
}

function ledgerKey(spec: LedgerSpec) {
  return `${spec.cloudResourceType}:${spec.cloudResourceId}`;
}

function ledgerBelongsToInstance(ledger: BillingLedgerResourceRecord, instance: RangeInstanceRecord, accountUid?: string | null) {
  // A matching physical ID is insufficient to claim a shared or historically unassigned resource.
  return (ledger.cloudWorkspaceId ?? 'legacy-unbound') === (instance.cloudWorkspaceId ?? 'legacy-unbound')
    && ledger.cloudProvider === instance.cloudProvider
    && (!ledger.cloudAccountUid || !accountUid || ledger.cloudAccountUid === accountUid)
    && ledger.ownerUserId === (instance.ownerUserId ?? null)
    && ledger.billingScope === resolveBillingScope(instance)
    && ledger.rangeInstanceId === instance.id
    && ledger.singleInstanceBatchId === (instance.singleInstanceBatchId ?? null)
    && !ledger.platformImageAssetId && !ledger.tagsSnapshot?.PlatformNetworkProfileKey;
}

async function checkLedgerOwnership(ledger: BillingLedgerResourceRecord, input: SyncRangeInstanceBillingLedgerInput) {
  if (ledgerBelongsToInstance(ledger, input.instance, input.cloudAccountUid)) return true;
  if (!input.onOwnershipConflict) throw new Error('Billing ledger resource ownership conflicts with the provisioning instance');
  await input.onOwnershipConflict({ cloudResourceId: ledger.cloudResourceId, cloudResourceType: ledger.cloudResourceType });
  return false;
}

export async function syncRangeInstanceBillingLedger(input: SyncRangeInstanceBillingLedgerInput) {
  const billingScope = resolveBillingScope(input.instance);
  const activeSpecs = buildLedgerSpecs(input.resourceSummary);
  const retiredSpecs = buildLedgerSpecs(input.resourceSummary?.retiredResources ?? null);
  const allSpecs = new Map([...retiredSpecs, ...activeSpecs].map(spec => [ledgerKey(spec), spec]));
  if (!allSpecs.size) return;
  const hostIds = collectResourceIds(input.resourceSummary?.hostIds);
  const systemDiskIds = new Set(collectResourceIds(input.resourceSummary?.systemDiskIds));
  const incomingJob = input.sourceProvisionJobId ? await input.repository.getProvisionJobById(input.sourceProvisionJobId) : null;
  if (incomingJob && (incomingJob.rangeInstanceId !== input.instance.id
    || (incomingJob.cloudWorkspaceId ?? 'legacy-unbound') !== (input.instance.cloudWorkspaceId ?? 'legacy-unbound'))) {
    throw new Error('Billing inventory requires its original range and workspace job');
  }
  const incomingLaunch = incomingJob && isProvisionLaunchJob(incomingJob) ? incomingJob : null;
  const incomingUpdate = incomingJob?.jobType === 'update' && incomingJob.startedAt && input.previousResourceSummary !== undefined
    && isProvisionResourceCreationJob(incomingJob) ? incomingJob : null;
  const applyStartedAt = incomingUpdate ? (await input.repository.listProvisionJobStepLogs(incomingUpdate.id))
    .find(log => log.jobId === incomingUpdate.id
      && (log.cloudWorkspaceId ?? 'legacy-unbound') === (incomingUpdate.cloudWorkspaceId ?? 'legacy-unbound')
      && log.stepName === 'tofu_apply' && log.startedAt && !log.message?.startsWith('Dry-run'))?.startedAt ?? null : null;
  const previousKeys = new Set([...buildLedgerSpecs(input.previousResourceSummary ?? null),
    ...buildLedgerSpecs(input.previousResourceSummary?.retiredResources ?? null)].map(ledgerKey));
  const birthSpecs = incomingLaunch ? activeSpecs
    : applyStartedAt ? activeSpecs.filter(spec => !previousKeys.has(ledgerKey(spec))) : [];
  const birthKeys = new Set(birthSpecs.map(ledgerKey));
  const context = input.resourceSummary?.executionContext;
  const config = input.instance.singleInstanceConfig;
  if (input.instance.cloudProvider === 'alibaba_cloud' && input.instance.instanceMode === 'single' && config?.executionBackend === 'opentofu'
    && input.resourceSummary && birthSpecs.length && incomingJob && context?.provider === 'alibaba_cloud'
    && context.cloudAccountContextId && context.cloudAccountUid === input.cloudAccountUid && context.regionId === input.regionId && context.zoneId
    && config.cloudAccountContextId === context.cloudAccountContextId && config.cloudAccountUid === context.cloudAccountUid
    && config.regionId === context.regionId && config.zoneId === context.zoneId) {
    // Keep verified physical disk/host relationships after destruction clears the active summary.
    const message = JSON.stringify({ version: 1, cloudProvider: 'alibaba_cloud', cloudWorkspaceId: input.instance.cloudWorkspaceId ?? 'legacy-unbound',
      rangeInstanceId: input.instance.id, sourceJobId: incomingJob.id, ownerUserId: input.instance.ownerUserId ?? null,
      singleInstanceBatchId: input.instance.singleInstanceBatchId ?? null,
      executionContext: { provider: context.provider, cloudAccountContextId: context.cloudAccountContextId, cloudAccountUid: context.cloudAccountUid, regionId: context.regionId, zoneId: context.zoneId },
      resources: diskInventory(input.resourceSummary) });
    if (!(await input.repository.listProvisionJobStepLogs(incomingJob.id)).some(log => log.stepName === 'range_resource_inventory' && log.status === 'succeeded' && log.message === message)) {
      const now = new Date();
      await input.repository.createProvisionJobStepLog({ jobId: incomingJob.id, stepName: 'range_resource_inventory', status: 'succeeded', message,
        startedAt: now, finishedAt: now, stdoutExcerpt: null, stderrExcerpt: null });
    }
  }
  if (input.instance.cloudProvider === 'tencent_cloud' && (birthSpecs.length || input.sourceProvisionJobId)) {
    if (!context || context.provider !== 'tencent_cloud' || !context.cloudAccountContextId || context.cloudAccountUid !== input.cloudAccountUid
      || context.regionId !== input.regionId || !incomingJob) throw new Error('Tencent billing inventory requires its frozen source job identity');
    if (birthSpecs.length) {
      const diskIds = new Set(birthSpecs.filter(resource => resource.cloudResourceType === 'disk').map(resource => resource.cloudResourceId));
      const diskAttachments = Object.fromEntries(Object.entries(input.resourceSummary?.diskOwnershipProofs ?? {}).filter(([id, proof]) => diskIds.has(id)
        && ['persisted', 'tags'].includes(proof.method) && (proof.instanceId === null || typeof proof.instanceId === 'string'))
        .map(([id, proof]) => [id, { instanceId: proof.instanceId, method: proof.method }]));
      const message = JSON.stringify({ version: 1, cloudProvider: 'tencent_cloud', cloudWorkspaceId: input.instance.cloudWorkspaceId ?? 'legacy-unbound',
        rangeInstanceId: input.instance.id, sourceJobId: incomingJob.id, ownerUserId: input.instance.ownerUserId ?? null,
        executionContext: { provider: context.provider, cloudAccountContextId: context.cloudAccountContextId, cloudAccountUid: context.cloudAccountUid, regionId: context.regionId, zoneId: context.zoneId },
        resources: birthSpecs, diskAttachments });
      if (!(await input.repository.listProvisionJobStepLogs(incomingJob.id)).some(log => log.stepName === 'platform_billing_creation_inventory' && log.status === 'succeeded' && log.message === message)) {
        const now = new Date();
        await input.repository.createProvisionJobStepLog({ jobId: incomingJob.id, stepName: 'platform_billing_creation_inventory', status: 'succeeded', message,
          startedAt: now, finishedAt: now, stdoutExcerpt: null, stderrExcerpt: null });
      }
    }
  }

  const legacyHostIds = hostIds.filter((hostId) => !systemDiskIds.has(hostId));
  await runWithBoundedConcurrency(legacyHostIds, BILLING_LEDGER_SYNC_CONCURRENCY, async (hostId) => {
    const legacyDiskLedger = await input.repository.findBillingLedgerResource({
      cloudProvider: input.instance.cloudProvider,
      regionId: input.regionId,
      cloudResourceId: hostId,
      cloudResourceType: 'disk',
    });

    if (legacyDiskLedger && legacyDiskLedger.rangeInstanceId === input.instance.id && !legacyDiskLedger.releasedAt
      && await checkLedgerOwnership(legacyDiskLedger, input)) {
      await input.repository.updateBillingLedgerResource(legacyDiskLedger.id, {
        releasedAt: input.billingStartAt,
      });
    }
  });

  const specList = [...allSpecs.values()];
  // Phase 1: parallel keyed lookups + ownership verification before any writes.
  const existingBySpec = await runWithBoundedConcurrency(
    specList,
    BILLING_LEDGER_SYNC_CONCURRENCY,
    (spec) =>
      input.repository.findBillingLedgerResource({
        cloudProvider: input.instance.cloudProvider,
        regionId: input.regionId,
        cloudResourceId: spec.cloudResourceId,
        cloudResourceType: spec.cloudResourceType,
      }),
  );

  const authorizedExisting = new Array<boolean>(specList.length).fill(true);
  for (let index = 0; index < specList.length; index += 1) {
    const existing = existingBySpec[index];
    if (existing) {
      authorizedExisting[index] = await checkLedgerOwnership(existing, input);
    }
  }

  // Phase 2: apply writes in deterministic order so a mid-batch P2002 conflict never leaves partial inserts.
  for (let index = 0; index < specList.length; index += 1) {
    const spec = specList[index]!;
    const key = {
      cloudProvider: input.instance.cloudProvider,
      regionId: input.regionId,
      cloudResourceId: spec.cloudResourceId,
      cloudResourceType: spec.cloudResourceType,
    };
    let existing = existingBySpec[index];

    if (!existing) {
      try {
        await input.repository.createBillingLedgerResource({
          ...key,
          cloudAccountUid: input.cloudAccountUid ?? null,
          billingScope,
          ownerUserId: input.instance.ownerUserId ?? null,
          rangeInstanceId: input.instance.id,
          singleInstanceBatchId: input.instance.singleInstanceBatchId ?? null,
          sourceProvisionJobId: birthKeys.has(ledgerKey(spec)) ? incomingJob?.id : null,
          // Newly observed update resources cannot predate the submitted cloud apply.
          billingStartAt: birthKeys.has(ledgerKey(spec)) && applyStartedAt ? applyStartedAt : input.billingStartAt,
          tagsSnapshot: {},
        });
        continue;
      } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'P2002')) throw error;
        existing = await input.repository.findBillingLedgerResource(key);
        if (!existing) throw error;
        if (!await checkLedgerOwnership(existing, input)) continue;
      }
    } else if (!authorizedExisting[index]) {
      continue;
    }

    if (input.verifiedPresentAt && existing.releasedAt && incomingLaunch && existing.sourceProvisionJobId === incomingLaunch.id
      && existing.cloudAccountUid === input.cloudAccountUid && (spec.cloudResourceType === 'ecs' || spec.cloudResourceType === 'disk')) {
      await input.repository.reopenObservedBillingLedger(existing, input.verifiedPresentAt);
    }
    const backfillUid = !existing.cloudAccountUid && input.cloudAccountUid;
    if (input.instance.cloudProvider === 'alibaba_cloud' && existing.sourceProvisionJobId === null
      && incomingLaunch && birthKeys.has(ledgerKey(spec))) {
      await input.repository.repairBillingLedgerOrigin({ expected: existing, sourceProvisionJobId: incomingLaunch.id,
        auditMessage: JSON.stringify({ version: 1, evidence: 'observed_instance_creation_inventory', cloudProvider: input.instance.cloudProvider,
          cloudWorkspaceId: input.instance.cloudWorkspaceId ?? 'legacy-unbound', rangeInstanceId: input.instance.id,
          cloudAccountUid: input.cloudAccountUid ?? null, regionId: input.regionId, cloudResourceId: spec.cloudResourceId,
          cloudResourceType: spec.cloudResourceType, sourceProvisionJobId: incomingLaunch.id }) });
    }

    if (backfillUid) await input.repository.updateBillingLedgerResource(existing.id, { cloudAccountUid: backfillUid });
  }
}

export async function releaseRangeInstanceBillingLedger(
  repository: AdminRepository,
  instance: RangeInstanceRecord,
  releasedAt: Date,
) {
  const resources = await repository.listBillingLedgerResources({ rangeInstanceId: instance.id });
  const source = instance.singleInstanceConfig ?? instance.resourceSummary?.executionContext;
  const inventory = instance.cloudProvider === 'alibaba_cloud' && instance.instanceMode === 'range' && instance.resourceSummary?.mode === 'opentofu'
    ? new Set([...buildLedgerSpecs(instance.resourceSummary), ...buildLedgerSpecs(instance.resourceSummary.retiredResources ?? null)].map(ledgerKey))
    : null;

  await Promise.all(
    resources
      .filter(item => item.releasedAt === null && item.cloudResourceType !== 'image' && item.cloudResourceType !== 'snapshot'
        && (!inventory || inventory.has(ledgerKey(item)))
        && (!source?.regionId || item.regionId === source.regionId) && ledgerBelongsToInstance(item, instance, source?.cloudAccountUid))
      .map((item) =>
        repository.updateBillingLedgerResource(item.id, {
          releasedAt,
        }),
      ),
  );
}
