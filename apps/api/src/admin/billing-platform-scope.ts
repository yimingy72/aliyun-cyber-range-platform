import type { BillingImageImportResourceRecord, BillingLedgerResourceRecord, PackedImageArtifactRecord, BillingSourceInstance, BillingSourceJob } from './admin-record.types';
import type { PrismaService } from '../database/prisma.service';
import { listBillingSourceJobsQuery } from '../database/admin-transactions.service';
import { classifyBillLine, cdtBillingIdentity } from './billing-classifier';
import { billingDayText } from './billing-window';
import { alibabaInstanceBillingTagsAgree } from './billing-tagging';
import { isProvisionResourceCreationJob } from './provision-job-intent';
import { readAliyunOssDedicatedBilling, aliyunOssBindingCoversBillingDay, aliyunOssBindingOverlapsBillingDay } from './billing-oss-binding-proof';

const REGION_ID = /^(cn|ap|eu|us|na|me|af|sa)-[a-z0-9-]+$/;
const OPENSTACK_REGION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';

export type PlatformBillingProof = {
  ledgers: BillingLedgerResourceRecord[];
  imageImports: BillingImageImportResourceRecord[];
  packedImages: PackedImageArtifactRecord[];
  createdLedgerIds: Set<string>;
  unverifiedSourceLedgerIds: Set<string>;
  creationJobs?: Map<string, BillingSourceJob>;
  snapshotParentProof?: PlatformBillingProof;
  sourceInstances?: BillingSourceInstance[];
  sourceJobs?: BillingSourceJob[];
};

export async function loadPlatformBillingProof(prisma: PrismaService, options: { ledgers?: BillingLedgerResourceRecord[]; display?: boolean } = {}): Promise<PlatformBillingProof> {
  const [ledgers, imageImports, packedImages, instances, sourceJobs] = await Promise.all([
    options.ledgers ?? (prisma.billingLedgerResource.findMany({ orderBy: { createdAt: 'desc' } }) as unknown as Promise<BillingLedgerResourceRecord[]>),
    prisma.imageImportJob.findMany({
      select: { id: true, cloudWorkspaceId: true, cloudProvider: true, cloudAccountContextId: true, managedBucketId: true, ownerUserId: true, taskId: true, sourceSizeBytes: true, sourceObjectProof: true, cloudAccountUid: true, regionId: true, imageImportBucket: true,
        objectKey: true, imageId: true, backingSnapshotIds: true, cloudImageDeletedAt: true, snapshotCleanupCompletedAt: true,
        createdAt: true, uploadCompletedAt: true, temporaryObjectDeletedAt: true },
    }) as unknown as Promise<BillingImageImportResourceRecord[]>,
    prisma.packedImageArtifact.findMany({ orderBy: { createdAt: 'desc' } }) as unknown as Promise<PackedImageArtifactRecord[]>,
    (options.display
      ? prisma.rangeInstance.findMany({ orderBy: { createdAt: 'desc' }, select: {
          id: true, name: true, cloudWorkspaceId: true, cloudProvider: true, ownerUserId: true, instanceMode: true,
          singleInstanceBatchId: true, singleInstanceConfig: true, templateId: true, status: true, expiresAt: true,
          lastJobId: true, resourceSummary: true, createdAt: true,
        } })
      : prisma.rangeInstance.findMany({ orderBy: { createdAt: 'desc' } })) as unknown as Promise<BillingSourceInstance[]>,
    (options.display && typeof prisma.$queryRaw === 'function'
      ? listBillingSourceJobsQuery(prisma)
      : prisma.provisionJob.findMany({ orderBy: { createdAt: 'desc' } })) as unknown as Promise<BillingSourceJob[]>,
  ]);
  const jobs = new Map(sourceJobs.map(job => [job.id, job]));
  const instancesById = new Map(instances.map(instance => [instance.id, instance]));
  const launchInstanceIds = new Set(sourceJobs.filter(isProvisionResourceCreationJob).map(job => job.rangeInstanceId));
  const createdLedgerIds = new Set<string>();
  const creationJobs = new Map<string, BillingSourceJob>();
  const unverifiedSourceLedgerIds = new Set<string>();
  for (const ledger of ledgers) {
    const sourceJob = ledger.sourceProvisionJobId ? jobs.get(ledger.sourceProvisionJobId) : null;
    const sourceInstance = instancesById.get(ledger.rangeInstanceId ?? '');
    const hasSource = Boolean(sourceInstance && (sourceJob?.rangeInstanceId === sourceInstance.id || launchInstanceIds.has(sourceInstance.id)))
      || packedImages.some(artifact => ledger.cloudResourceType === 'image' ? artifact.imageId === ledger.cloudResourceId : ledger.cloudResourceType === 'snapshot' && artifact.backingSnapshotIds.includes(ledger.cloudResourceId))
      || imageImports.some(job => ledger.cloudResourceType === 'image' ? job.imageId === ledger.cloudResourceId : ledger.cloudResourceType === 'snapshot' && job.backingSnapshotIds.includes(ledger.cloudResourceId));
    if (hasSource) unverifiedSourceLedgerIds.add(ledger.id);
    if (!['alibaba_cloud', 'openstack'].includes(ledger.cloudProvider)
      || !ledger.cloudAccountUid
      || (ledger.cloudProvider === 'openstack' ? !OPENSTACK_REGION_ID.test(ledger.regionId) : !REGION_ID.test(ledger.regionId))
      || !ledger.cloudResourceId.trim()
      || ['snapshot_region', 'unknown'].includes(ledger.cloudResourceType)) continue;
    if (ledger.cloudProvider === 'openstack') {
      const isContainerOrStorage = ['container_host', 'container_instance', 'container_reserved_port', 'oss_bucket', 'image', 'snapshot'].includes(ledger.cloudResourceType);
      if (isContainerOrStorage) {
        createdLedgerIds.add(ledger.id);
        continue;
      }
      const osInstance = instancesById.get(ledger.rangeInstanceId ?? '');
      const osJob = ledger.sourceProvisionJobId ? jobs.get(ledger.sourceProvisionJobId) : null;
      if (osInstance
        && (ledger.cloudWorkspaceId ?? 'legacy-unbound') === (osInstance.cloudWorkspaceId ?? 'legacy-unbound')
        && osInstance.cloudProvider === 'openstack'
        && ledger.billingScope === (osInstance.ownerUserId ? 'user' : 'platform')
        && (osInstance.ownerUserId ?? null) === ledger.ownerUserId
        && (osInstance.singleInstanceBatchId ?? null) === ledger.singleInstanceBatchId
        && (!osJob || (osJob.rangeInstanceId === osInstance.id && (ledger.cloudWorkspaceId ?? 'legacy-unbound') === (osJob.cloudWorkspaceId ?? 'legacy-unbound') && isProvisionResourceCreationJob(osJob)))) {
        createdLedgerIds.add(ledger.id);
        if (osJob) creationJobs.set(ledger.id, osJob);
      }
      continue;
    }
    if (ledger.cloudResourceType === 'oss_bucket') {
      if (ledger.cloudProvider === 'alibaba_cloud' && readAliyunOssDedicatedBilling(ledger)) {
        createdLedgerIds.add(ledger.id);
      }
      continue;
    }
    if (ledger.cloudResourceType === 'image' || ledger.cloudResourceType === 'snapshot') {
      const packed = packedImages.some(artifact => (artifact.cloudProvider ?? 'alibaba_cloud') === 'alibaba_cloud' && artifact.cloudAccountUid === ledger.cloudAccountUid && artifact.regionId === ledger.regionId
        && ledger.billingScope === 'user' && artifact.ownerUserId === ledger.ownerUserId && artifact.sourceRangeInstanceId === ledger.rangeInstanceId
        && (ledger.cloudResourceType === 'image' ? artifact.imageId === ledger.cloudResourceId : artifact.backingSnapshotIds.includes(ledger.cloudResourceId)));
      const imported = imageImports.some(job => (job.cloudProvider ?? 'alibaba_cloud') === 'alibaba_cloud' && job.cloudAccountUid === ledger.cloudAccountUid && job.regionId === ledger.regionId
        && ledger.billingScope === 'platform' && ledger.ownerUserId === null
        && (ledger.cloudResourceType === 'image' ? job.imageId === ledger.cloudResourceId : job.backingSnapshotIds.includes(ledger.cloudResourceId)));
      if (packed || imported) createdLedgerIds.add(ledger.id);
      continue;
    }
    const instance = instancesById.get(ledger.rangeInstanceId ?? '');
    const job = ledger.sourceProvisionJobId ? jobs.get(ledger.sourceProvisionJobId) : null;
    const context = instance?.singleInstanceConfig ?? instance?.resourceSummary?.executionContext;
    if (instance && job?.rangeInstanceId === instance.id
      && (ledger.cloudWorkspaceId ?? 'legacy-unbound') === (instance.cloudWorkspaceId ?? 'legacy-unbound')
      && (ledger.cloudWorkspaceId ?? 'legacy-unbound') === (job.cloudWorkspaceId ?? 'legacy-unbound')
      && isProvisionResourceCreationJob(job)
      && instance.cloudProvider === ledger.cloudProvider
      && (!context || !('provider' in context) || context.provider === ledger.cloudProvider)
      && (!context?.cloudAccountUid || context.cloudAccountUid === ledger.cloudAccountUid)
      && (!context?.regionId || context.regionId === ledger.regionId)
      && ledger.billingScope === (instance.ownerUserId ? 'user' : 'platform')
      && (instance.ownerUserId ?? null) === ledger.ownerUserId
      && (instance.singleInstanceBatchId ?? null) === ledger.singleInstanceBatchId) {
      createdLedgerIds.add(ledger.id);
      creationJobs.set(ledger.id, job);
    }
  }
  for (const id of createdLedgerIds) unverifiedSourceLedgerIds.delete(id);
  return { ledgers, imageImports, packedImages, createdLedgerIds, unverifiedSourceLedgerIds, creationJobs, sourceInstances: instances, sourceJobs };
}

// Collection and tags are not creation proof; this set was checked against persisted job/artifact identities.
export function isPlatformCreatedLedger(ledger: BillingLedgerResourceRecord, proof: PlatformBillingProof) {
  return proof.createdLedgerIds.has(ledger.id);
}

export function isAlibabaBillingPayload(line: Record<string, unknown>) {
  // Unmarked rows predate multi-cloud support; they can only match Aliyun ledgers.
  return (!('__platformCloudProvider' in line) || line.__platformCloudProvider === 'alibaba_cloud')
    && (!('__platformBillingSource' in line) || ['DescribeInstanceBill', 'DescribeSplitItemBill'].includes(String(line.__platformBillingSource)));
}

export function classifyPlatformBillLine(line: Record<string, unknown>) {
  if (!isAlibabaBillingPayload(line)) return classifyBillLine({});
  if (line.__platformBillingSource === 'DescribeSplitItemBill' && ['eip', 'cdt', 'cbwp'].includes(text(line.ProductCode))
    && /^eip-[a-z0-9-]+$/i.test(text(line.SplitItemID)))
    return { kind: 'direct' as const, cloudResourceType: 'eip' as const, cloudResourceId: text(line.SplitItemID) };
  if (line.__platformBillingSource === 'DescribeSplitItemBill' && line.ProductCode === 'cdt' && /^i-[a-z0-9-]+$/i.test(text(line.SplitItemID)))
    return { kind: 'direct' as const, cloudResourceType: 'ecs' as const, cloudResourceId: text(line.SplitItemID) };
  if (line.__platformBillingSource === 'DescribeSplitItemBill' && line.ProductCode === 'oss'
    && /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(text(line.SplitItemID))) {
    return { kind: 'direct' as const, cloudResourceType: 'oss_bucket' as const, cloudResourceId: text(line.SplitItemID) };
  }
  return classifyBillLine(line.__platformBillingSource === 'DescribeSplitItemBill' && line.ProductCode === 'snapshot' && /^s-[a-z0-9-]+$/i.test(text(line.SplitItemID))
    ? { ...line, InstanceID: text(line.SplitItemID) } : line);
}

export function billRegionConflict(line: Record<string, unknown>) {
  const explicit = [line.RegionId, line.Region, line.ProductCode === 'cdt' ? cdtBillingIdentity(text(line.InstanceID))?.regionId : null].map(text).filter(value => REGION_ID.test(value));
  return new Set(explicit).size > 1 || Boolean(text(line.RegionId) && !REGION_ID.test(text(line.RegionId)));
}

export function billRegionId(line: Record<string, unknown>) {
  const explicit = [line.RegionId, line.Region, line.ProductCode === 'cdt' ? cdtBillingIdentity(text(line.InstanceID))?.regionId : null].map(text).filter(value => REGION_ID.test(value));
  if (new Set(explicit).size > 1) return null;
  if (explicit.length) return explicit[0];
  const instanceRegion = text(line.InstanceID).split(';')[0];
  return REGION_ID.test(instanceRegion) ? instanceRegion : null;
}

export function ledgerBillingDateMatches(ledger: BillingLedgerResourceRecord, billingDate: string, correction = false) {
  if (billingDate < billingDayText(ledger.billingStartAt)) return false;
  if (!ledger.releasedAt || correction) return true;
  const graceEnd = new Date(`${billingDayText(ledger.releasedAt)}T00:00:00.000Z`);
  graceEnd.setUTCDate(graceEnd.getUTCDate() + 1);
  return billingDate <= graceEnd.toISOString().slice(0, 10);
}

export type PlatformBillingEvidence = {
  kind: 'resource_pending' | 'aggregate_pending' | 'source_pending';
  ledgerIds: string[];
  imageImportJobIds: string[];
};

// Keep account-wide source amounts for investigation, but never present them as platform payable amounts.
export function pendingPlatformBillingEvidence(input: {
  line: Record<string, unknown>;
  cloudAccountUid: string;
  billingDate: string;
  proof: PlatformBillingProof;
}): PlatformBillingEvidence | null {
  if (!isAlibabaBillingPayload(input.line)) return null;
  const classification = classifyPlatformBillLine(input.line);
  const regionId = billRegionId(input.line);
  const accountConflict = ['OwnerID', 'SplitAccountID'].some(key => input.line[key] != null
    && String(input.line[key]) !== input.cloudAccountUid);
  const correction = ['Refund', 'Adjustment'].includes(text(input.line.Item));
  const owned = input.proof.ledgers.filter(ledger => isPlatformCreatedLedger(ledger, input.proof)
    && ledger.cloudProvider === 'alibaba_cloud'
    && ledger.cloudAccountUid === input.cloudAccountUid && input.billingDate >= billingDayText(ledger.billingStartAt));
  if (classification.kind !== 'aggregated') {
    // A late charge for a known released resource still needs investigation; do not silently drop it.
    const exact = owned.filter(ledger => ledger.cloudResourceId === classification.cloudResourceId);
    if (!exact.length) {
      const imports = classification.cloudResourceType === 'oss_bucket' ? input.proof.imageImports.filter(job => job.cloudAccountUid === input.cloudAccountUid
        && job.regionId === regionId && job.imageImportBucket === classification.cloudResourceId && job.objectKey
        && billingDayText(job.createdAt) <= input.billingDate && (!job.temporaryObjectDeletedAt || correction || input.billingDate <= billingDayText(job.temporaryObjectDeletedAt))) : [];
      return imports.length ? { kind: 'aggregate_pending', ledgerIds: [], imageImportJobIds: imports.map(job => job.id) } : null;
    }
    if (classification.cloudResourceType === 'oss_bucket') {
      const binding = readAliyunOssDedicatedBilling(exact[0]);
      if (binding && correction) return { kind: 'aggregate_pending', ledgerIds: exact.map(ledger => ledger.id), imageImportJobIds: [] };
      if (binding && !aliyunOssBindingCoversBillingDay(binding, input.billingDate)) {
        return aliyunOssBindingOverlapsBillingDay(binding, input.billingDate)
          ? { kind: 'aggregate_pending', ledgerIds: exact.map(ledger => ledger.id), imageImportJobIds: [] } : null;
      }
    }
    const scoped = exact.filter(ledger => !regionId || ledger.regionId === regionId);
    const sourceConflict = accountConflict || billRegionConflict(input.line) || scoped.length !== 1
      || !alibabaInstanceBillingTagsAgree(scoped[0], input.line);
    return { kind: sourceConflict ? 'source_pending' : 'resource_pending',
      ledgerIds: (scoped.length ? scoped : exact).map(ledger => ledger.id), imageImportJobIds: [] };
  }
  const candidates = owned.filter(ledger => ledger.regionId === regionId && ledgerBillingDateMatches(ledger, input.billingDate, correction));
  // An unknown aggregation region is not evidence that any platform resource participated.
  if (accountConflict || !regionId || billRegionConflict(input.line)) return null;
  if (classification.cloudResourceType === 'eip') {
    const eips = candidates.filter(ledger => ledger.cloudResourceType === 'eip');
    return eips.length ? { kind: 'aggregate_pending', ledgerIds: eips.map(ledger => ledger.id), imageImportJobIds: [] } : null;
  }
  if (classification.cloudResourceType === 'snapshot_region') {
    const splitId = text(input.line.SplitItemID);
    const snapshotIds = /^i-/.test(splitId) ? new Set(input.proof.packedImages.filter(artifact => artifact.cloudAccountUid === input.cloudAccountUid && artifact.regionId === regionId && artifact.sourceInstanceId === splitId).flatMap(artifact => artifact.backingSnapshotIds)) : null;
    const snapshots = candidates.filter(ledger => ledger.cloudResourceType === 'snapshot' && (!snapshotIds || snapshotIds.has(ledger.cloudResourceId)));
    return snapshots.length ? { kind: 'aggregate_pending', ledgerIds: snapshots.map(ledger => ledger.id), imageImportJobIds: [] } : null;
  }
  const identifiers = (text(input.line.SplitItemID) ? ['SplitItemID'] : ['InstanceID', 'InstanceName', 'NickName', 'ResourceId', 'ResourceName']).map(key => text(input.line[key])).filter(Boolean);
  const buckets = candidates.filter(ledger => {
    const binding = readAliyunOssDedicatedBilling(ledger);
    return binding && aliyunOssBindingOverlapsBillingDay(binding, input.billingDate)
      && identifiers.some(value => value === ledger.regionId || value.startsWith(`${ledger.regionId};`) || value === ledger.cloudResourceId);
  });
  const imports = input.proof.imageImports.filter(job => job.cloudAccountUid === input.cloudAccountUid
    && job.regionId === regionId && job.imageImportBucket && job.objectKey
    && billingDayText(job.createdAt) <= input.billingDate
    && (!job.temporaryObjectDeletedAt || correction || input.billingDate <= billingDayText(job.temporaryObjectDeletedAt))
    && identifiers.some(value => value === regionId || value.startsWith(`${regionId};`)
      || value === job.imageImportBucket || value.startsWith(`${job.imageImportBucket};`)
      || value === `${job.imageImportBucket}/${job.objectKey}`));
  return imports.length || buckets.length ? { kind: 'aggregate_pending', ledgerIds: buckets.map(ledger => ledger.id), imageImportJobIds: imports.map(job => job.id) } : null;
}
