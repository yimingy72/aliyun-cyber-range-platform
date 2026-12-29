import { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { toAccountScopeKey } from '../admin/image-account-scope';
import {
  BillingLedgerResourceRecord, CollectPlatformImageAssetInput, CreateBillingLedgerResourceInput,
  CreateOperationConfirmationInput, FindBillingLedgerResourceInput, HistoryJobTimeline, IdempotentOperationRecord, InstancePowerHistoryRow,
  JobTimelineOwner, ListPendingProvisionJobsInput, OperationAuditEventInput, OperationAuditEventRecord,
  OperationConfirmationRecord, PlatformImageAssetRecord, PlatformImageTagRecord,
  ProvisionJobSchedulingRecord, RangeDirectoryRecord, RangeInstanceMode, RangeInstanceRecord,
  RangeInstanceTeachingContext, RangeTemplateDirectoryFilter, RangeTemplateDirectoryRecord,
  RangeTemplateRecord, SingleInstanceBatchWithInstancesRecord, SingleInstanceNetworkProfileRecord,
  UpdateBillingLedgerResourceInput, UpsertCloudResourceDriftInput, UpsertSingleInstanceNetworkProfileInput,
} from '../admin/admin-record.types';
import { getCurrentCloudWorkspaceId } from '../auth/cloud-workspace-scope';
import {
  PLATFORM_IMAGE_ASSET_TAG_INCLUDE, PrismaDb, toCloudResourceDriftRecord,
  toIdempotentOperationRecord, toOperationAuditEventRecord, toOperationConfirmationRecord,
  toOperationJson, toPlatformImageAssetRecord, workspaceProvider,
} from './admin-transactions.service';

export async function createOperationConfirmationQuery(prisma: PrismaDb, input: CreateOperationConfirmationInput): Promise<OperationConfirmationRecord> {
  return toOperationConfirmationRecord(await prisma.operationConfirmation.create({
    data: { ...input, targetSnapshot: toOperationJson(input.targetSnapshot) },
  }));
}

export async function getOperationConfirmationByIdQuery(prisma: PrismaDb, id: string): Promise<OperationConfirmationRecord | null> {
  const rec = await prisma.operationConfirmation.findUnique({ where: { id } });
  return rec ? toOperationConfirmationRecord(rec) : null;
}

export function getRangeTemplateByIdQuery(prisma: PrismaDb, id: string, includeHistory = true): Promise<RangeTemplateRecord | null> {
  return prisma.rangeTemplate.findUnique({
    where: { id },
    include: { currentDraftVersion: true, currentPublishedVersion: true, versions: includeHistory },
  }) as unknown as Promise<RangeTemplateRecord | null>;
}

export async function consumeOperationConfirmationQuery(prisma: PrismaDb, id: string, consumedAt: Date): Promise<OperationConfirmationRecord | null> {
  const updated = await prisma.operationConfirmation.updateMany({ where: { id, consumedAt: null, expiresAt: { gt: consumedAt } }, data: { consumedAt } });
  if (updated.count !== 1) return null;
  const rec = await prisma.operationConfirmation.findUnique({ where: { id } });
  return rec ? toOperationConfirmationRecord(rec) : null;
}

export async function getIdempotentOperationQuery(prisma: PrismaDb, actorUserId: string, toolName: string, idempotencyKey: string): Promise<IdempotentOperationRecord | null> {
  const rec = await prisma.idempotentOperation.findUnique({
    where: { cloudWorkspaceId_actorUserId_toolName_idempotencyKey: { cloudWorkspaceId: getCurrentCloudWorkspaceId() ?? 'legacy-unbound', actorUserId, toolName, idempotencyKey } },
  });
  return rec ? toIdempotentOperationRecord(rec) : null;
}

export async function appendOperationAuditEventQuery(prisma: PrismaDb, input: OperationAuditEventInput): Promise<OperationAuditEventRecord> {
  return toOperationAuditEventRecord(await prisma.operationAuditEvent.create({
    data: {
      operationId: input.operationId, requestId: input.requestId, actorUserId: input.actorUserId,
      source: input.source, oauthClientId: input.oauthClientId ?? null, toolName: input.toolName,
      phase: input.phase, targetType: input.targetType ?? null, targetId: input.targetId ?? null,
      sanitizedInput: toOperationJson(input.sanitizedInput ?? null), jobId: input.jobId ?? null,
      errorCode: input.errorCode ?? null, durationMs: input.durationMs ?? null,
    },
  }));
}

export function listRangeTemplateDirectoryQuery(prisma: PrismaDb, filter: RangeTemplateDirectoryFilter): Promise<RangeTemplateDirectoryRecord[]> {
  const visible: Prisma.RangeTemplateWhereInput[] = [];
  if (filter.published) visible.push({ visibility: 'platform', currentPublishedVersionId: { not: null } });
  if (filter.ownerUserId !== undefined) visible.push({ ownerUserId: filter.ownerUserId });
  const conditions: Prisma.RangeTemplateWhereInput[] = [];
  if (filter.creatorUserId !== undefined) conditions.push({ OR: [{ creatorUserId: filter.creatorUserId }, { creatorUserId: null, ownerUserId: filter.creatorUserId }] });
  if (visible.length) conditions.push({ OR: visible });
  const topology = { topologyGraph: true, topologySpec: true } as const;
  return prisma.rangeTemplate.findMany({
    where: { id: filter.id, ...(conditions.length ? { AND: conditions } : {}) },
    select: {
      id: true, name: true, createdBy: true, creatorUserId: true, ownerUserId: true, description: true,
      slug: true, cloudProvider: true, iacType: true, visibility: true, revision: true, currentPublishedVersionId: true,
      createdAt: true, updatedAt: true, ...topology, currentPublishedVersion: { select: topology }, currentDraftVersion: { select: topology },
    },
    orderBy: { createdAt: 'desc' },
  }) as unknown as Promise<RangeTemplateDirectoryRecord[]>;
}

export async function listSingleInstanceBatchesWithInstancesQuery(prisma: PrismaDb, id?: string): Promise<SingleInstanceBatchWithInstancesRecord[]> {
  const batches = await prisma.singleInstanceBatch.findMany({
    where: { id }, include: { instances: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } }, orderBy: { createdAt: 'desc' },
  });
  return batches.map(({ instances, ...batch }) => ({ batch, instances: instances as unknown as RangeInstanceRecord[] }));
}

export function listStandaloneSingleInstancesQuery(prisma: PrismaDb): Promise<RangeInstanceRecord[]> {
  const workspace = getCurrentCloudWorkspaceId();
  return prisma.rangeInstance.findMany({
    where: {
      instanceMode: 'single',
      OR: [{ singleInstanceBatchId: null }, ...(workspace ? [{ singleInstanceBatch: { is: { cloudWorkspaceId: { not: workspace } } } }] : [])],
    },
    orderBy: { createdAt: 'desc' },
  }) as unknown as Promise<RangeInstanceRecord[]>;
}

export function listRangeDirectoryQuery(prisma: PrismaDb, ownerId?: string): Promise<RangeDirectoryRecord[]> {
  return prisma.rangeInstance.findMany({
    where: { instanceMode: 'range', ownerUserId: ownerId }, orderBy: { createdAt: 'desc' },
    select: {
      id: true, name: true, createdBy: true, creatorUserId: true, ownerUserId: true, cloudWorkspaceId: true, cloudProvider: true,
      instanceMode: true, status: true, templateId: true, templateNameSnapshot: true, teachingAttemptId: true, teachingPaperItemId: true,
      createdAt: true, expiresAt: true, lastJobId: true, powerControl: true, errorSummary: true, accessEntry: true,
    },
  }) as unknown as Promise<RangeDirectoryRecord[]>;
}

export async function listRangeInstanceTeachingContextsQuery(prisma: PrismaDb, ids: string[]): Promise<RangeInstanceTeachingContext[]> {
  if (!ids.length) return [];
  const rows = await prisma.rangeInstance.findMany({
    where: { id: { in: ids }, teachingAttemptId: { not: null }, teachingPaperItemId: { not: null } },
    select: {
      id: true,
      teachingAttempt: { select: { participant: { select: { username: true, task: { select: { className: true, title: true } } } } } },
      teachingPaperItem: { select: { questionVersion: { select: { title: true } } } },
    },
  });
  return rows.flatMap(({ id, teachingAttempt, teachingPaperItem }) => {
    if (!teachingAttempt || !teachingPaperItem) return [];
    const { username, task } = teachingAttempt.participant;
    return [{ id, className: task.className, taskName: task.title, username, questionName: teachingPaperItem.questionVersion.title }];
  });
}

export function listHistoryJobTimelineQuery(prisma: PrismaDb, mode: RangeInstanceMode, ids: string[], owner?: JobTimelineOwner): Promise<HistoryJobTimeline[]> {
  return prisma.provisionJob.findMany({
    where: {
      rangeInstanceId: { in: ids },
      rangeInstance: {
        instanceMode: mode, cloudWorkspaceId: getCurrentCloudWorkspaceId() ?? undefined, status: { in: ['create_failed', 'destroyed'] },
        ...(owner ? { OR: [{ ownerUserId: owner.id }, { createdBy: owner.id, ...(owner.legacy ? {} : { ownerUserId: null }) }], ...(mode === 'range' ? { teachingAttemptId: null, teachingPaperItemId: null } : {}) } : {}),
      },
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true, rangeInstanceId: true, jobType: true, status: true, startedAt: true, finishedAt: true, createdAt: true, updatedAt: true, triggeredBy: true },
  });
}

export function listInstancePowerHistoryQuery(prisma: PrismaDb, instanceIds: string[]): Promise<InstancePowerHistoryRow[]> {
  return prisma.provisionJob.findMany({
    where: { rangeInstanceId: { in: instanceIds }, jobType: { in: ['economical_stop', 'resume'] } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100,
    select: {
      id: true, rangeInstanceId: true, jobType: true, status: true, errorSummary: true, createdAt: true, startedAt: true, finishedAt: true,
      stepLogs: { where: { stepName: { startsWith: 'power\\_' } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { stepName: true, status: true, message: true, createdAt: true } },
    },
  });
}

export function listPendingProvisionJobsQuery(prisma: PrismaDb, input: ListPendingProvisionJobsInput = {}): Promise<ProvisionJobSchedulingRecord[]> {
  const limit = input.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('Pending job page size must be between 1 and 1000');
  return prisma.provisionJob.findMany({
    where: {
      status: 'pending', availableAt: { lte: input.now ?? new Date() },
      ...(input.instanceMode ? { rangeInstance: { instanceMode: input.instanceMode } } : {}),
      ...(input.after ? { OR: [{ createdAt: { gt: input.after.createdAt } }, { createdAt: input.after.createdAt, id: { gt: input.after.id } }] } : {}),
    },
    take: limit, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { cloudWorkspaceId: true, id: true, rangeInstanceId: true, jobType: true, status: true, createdAt: true },
  });
}

export async function getPlatformImageAssetByIdQuery(prisma: PrismaDb, id: string): Promise<PlatformImageAssetRecord | null> {
  const asset = await prisma.platformImageAsset.findUnique({ where: { id }, include: PLATFORM_IMAGE_ASSET_TAG_INCLUDE });
  return asset ? toPlatformImageAssetRecord(asset as unknown as Omit<PlatformImageAssetRecord, 'tags'> & { tags: Array<{ tag: PlatformImageTagRecord }> }) : null;
}

export async function collectPlatformImageAssetQuery(prisma: PrismaDb, input: CollectPlatformImageAssetInput): Promise<PlatformImageAssetRecord> {
  const snapshot = await prisma.cloudImageSnapshot.findUniqueOrThrow({ where: { id: input.snapshotId } });
  const asset = await prisma.platformImageAsset.upsert({
    where: { cloudWorkspaceId_provider_accountScopeKey_regionId_imageId: { cloudWorkspaceId: getCurrentCloudWorkspaceId() ?? 'legacy-unbound', provider: snapshot.provider, accountScopeKey: snapshot.accountScopeKey, regionId: snapshot.regionId, imageId: snapshot.imageId } },
    update: input.preserveExisting ? { sourceSnapshotId: snapshot.id } : {
      displayName: input.displayName, defaultHostName: input.defaultHostName ?? null, defaultPassword: input.defaultPassword ?? null,
      description: input.description ?? null, enabled: true, sourceScope: snapshot.scope, sourceSnapshotId: snapshot.id, accountUid: snapshot.accountUid,
      ...(input.ownerUserId !== undefined ? { ownerUserId: input.ownerUserId } : {}),
      ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
    },
    create: {
      provider: snapshot.provider, accountUid: snapshot.accountUid, accountScopeKey: snapshot.accountScopeKey, regionId: snapshot.regionId,
      sourceScope: snapshot.scope, sourceSnapshotId: snapshot.id, imageId: snapshot.imageId, displayName: input.displayName,
      defaultHostName: input.defaultHostName ?? null, defaultPassword: input.defaultPassword ?? null, description: input.description ?? null,
      ownerUserId: input.ownerUserId ?? null, creatorUserId: input.creatorUserId ?? null, visibility: input.visibility ?? 'private', enabled: true,
    },
    include: PLATFORM_IMAGE_ASSET_TAG_INCLUDE,
  });
  return toPlatformImageAssetRecord(asset as unknown as Omit<PlatformImageAssetRecord, 'tags'> & { tags: Array<{ tag: PlatformImageTagRecord }> });
}

export async function hasActiveImageImportForArtifactQuery(prisma: PrismaDb, input: { regionId?: string; platformImageAssetId?: string | null; sourceSnapshotId?: string | null; imageId?: string | null }): Promise<boolean> {
  const references = [
    input.platformImageAssetId ? { platformImageAssetId: input.platformImageAssetId } : null,
    input.sourceSnapshotId ? { sourceSnapshotId: input.sourceSnapshotId } : null,
    input.imageId ? { imageId: input.imageId, ...(input.regionId ? { OR: [{ regionId: input.regionId }, { regionId: null, cloudAccountContext: { regionId: input.regionId } }] } : {}) } : null,
  ].filter((v): v is NonNullable<typeof v> => v !== null);
  return references.length > 0 && (await prisma.imageImportJob.count({ where: { status: 'importing', OR: references } })) > 0;
}

export function getSingleInstanceNetworkProfileQuery(prisma: PrismaDb, input: { cloudAccountUid?: string; provider: UpsertSingleInstanceNetworkProfileInput['provider']; regionId: string; zoneId: string }): Promise<SingleInstanceNetworkProfileRecord | null> {
  return prisma.singleInstanceNetworkProfile.findUnique({
    where: { cloudWorkspaceId_provider_cloudAccountUid_regionId_zoneId: { cloudWorkspaceId: getCurrentCloudWorkspaceId() ?? 'legacy-unbound', provider: input.provider, cloudAccountUid: input.cloudAccountUid ?? 'legacy-unbound', regionId: input.regionId, zoneId: input.zoneId } },
  }) as unknown as Promise<SingleInstanceNetworkProfileRecord | null>;
}

export function upsertSingleInstanceNetworkProfileQuery(prisma: PrismaDb, input: UpsertSingleInstanceNetworkProfileInput): Promise<SingleInstanceNetworkProfileRecord> {
  return prisma.singleInstanceNetworkProfile.upsert({
    where: { cloudWorkspaceId_provider_cloudAccountUid_regionId_zoneId: { cloudWorkspaceId: getCurrentCloudWorkspaceId() ?? 'legacy-unbound', cloudAccountUid: input.cloudAccountUid ?? 'legacy-unbound', provider: input.provider, regionId: input.regionId, zoneId: input.zoneId } },
    update: { status: input.status, cloudAccountContextId: input.cloudAccountContextId, workspaceKey: input.workspaceKey, managedByPlatform: input.managedByPlatform, vpcId: input.vpcId, vpcCidr: input.vpcCidr, vswitchIds: input.vswitchIds as Prisma.InputJsonValue, vswitchCidrs: input.vswitchCidrs as Prisma.InputJsonValue, securityGroupId: input.securityGroupId, securityGroupName: input.securityGroupName },
    create: { createdByUserId: input.createdByUserId, status: input.status ?? 'ready', cloudAccountUid: input.cloudAccountUid ?? 'legacy-unbound', cloudAccountContextId: input.cloudAccountContextId ?? null, workspaceKey: input.workspaceKey ?? null, managedByPlatform: input.managedByPlatform ?? false, provider: input.provider, regionId: input.regionId, zoneId: input.zoneId, vpcId: input.vpcId, vpcCidr: input.vpcCidr, vswitchIds: input.vswitchIds as Prisma.InputJsonValue, vswitchCidrs: input.vswitchCidrs as Prisma.InputJsonValue, securityGroupId: input.securityGroupId, securityGroupName: input.securityGroupName },
  }) as unknown as Promise<SingleInstanceNetworkProfileRecord>;
}

export function createBillingLedgerResourceQuery(prisma: PrismaDb, input: CreateBillingLedgerResourceInput): Promise<BillingLedgerResourceRecord> {
  return prisma.billingLedgerResource.create({
    data: {
      cloudProvider: input.cloudProvider ?? workspaceProvider(), cloudAccountUid: input.cloudAccountUid ?? null,
      regionId: input.regionId, cloudResourceId: input.cloudResourceId, cloudResourceType: input.cloudResourceType,
      billingScope: input.billingScope, ownerUserId: input.ownerUserId ?? null, rangeInstanceId: input.rangeInstanceId ?? null,
      singleInstanceBatchId: input.singleInstanceBatchId ?? null, platformImageAssetId: input.platformImageAssetId ?? null,
      sourceProvisionJobId: input.sourceProvisionJobId ?? null, billingStartAt: input.billingStartAt,
      releasedAt: input.releasedAt ?? null, tagsSnapshot: (input.tagsSnapshot ?? {}) as Prisma.InputJsonValue,
    },
  }) as unknown as Promise<BillingLedgerResourceRecord>;
}

export function findBillingLedgerResourceQuery(prisma: PrismaDb, input: FindBillingLedgerResourceInput): Promise<BillingLedgerResourceRecord | null> {
  return prisma.billingLedgerResource.findUnique({
    where: { cloudWorkspaceId_cloudProvider_regionId_cloudResourceId_cloudResourceType: { cloudWorkspaceId: getCurrentCloudWorkspaceId() ?? 'legacy-unbound', cloudProvider: input.cloudProvider ?? workspaceProvider(), regionId: input.regionId, cloudResourceId: input.cloudResourceId, cloudResourceType: input.cloudResourceType } },
  }) as unknown as Promise<BillingLedgerResourceRecord | null>;
}

export function updateBillingLedgerResourceQuery(prisma: PrismaDb, id: string, input: UpdateBillingLedgerResourceInput): Promise<BillingLedgerResourceRecord> {
  const { tagsSnapshot, ...rest } = input;
  return prisma.billingLedgerResource.update({
    where: { id },
    data: { ...rest, ...(tagsSnapshot !== undefined ? { tagsSnapshot: tagsSnapshot as Prisma.InputJsonValue } : {}) },
  }) as unknown as Promise<BillingLedgerResourceRecord>;
}

export async function upsertCloudResourceDriftQuery(prisma: PrismaDb, input: UpsertCloudResourceDriftInput) {
  const cloudProvider = input.cloudProvider ?? 'alibaba_cloud';
  const tagsSnapshot = (input.tagsSnapshot ?? {}) as Prisma.InputJsonValue;
  const record = await prisma.cloudResourceDrift.upsert({
    where: { cloudWorkspaceId_cloudProvider_regionId_cloudResourceType_cloudResourceId: { cloudWorkspaceId: getCurrentCloudWorkspaceId() ?? 'legacy-unbound', cloudProvider, regionId: input.regionId, cloudResourceType: input.cloudResourceType, cloudResourceId: input.cloudResourceId } },
    create: { cloudProvider, regionId: input.regionId, cloudResourceType: input.cloudResourceType, cloudResourceId: input.cloudResourceId, rangeInstanceId: input.rangeInstanceId ?? null, severity: input.severity, reason: input.reason, tagsSnapshot, firstSeenAt: input.observedAt, lastSeenAt: input.observedAt, resolvedAt: null },
    update: { rangeInstanceId: input.rangeInstanceId ?? null, severity: input.severity, reason: input.reason, tagsSnapshot, lastSeenAt: input.observedAt, resolvedAt: null },
  });
  return toCloudResourceDriftRecord(record);
}

export function collectImageCatalogItemQuery(prisma: PrismaDb, input: { displayName: string; imageId: string; provider: UpsertSingleInstanceNetworkProfileInput['provider']; scope: 'public' | 'custom'; accountUid: string | null; regionId: string; sourceSnapshotId?: string | null; enabled?: boolean }) {
  const accountScopeKey = toAccountScopeKey(input.accountUid);
  return prisma.imageCatalogItem.upsert({
    where: { cloudWorkspaceId_provider_accountScopeKey_regionId_scope_imageId: { cloudWorkspaceId: getCurrentCloudWorkspaceId() ?? 'legacy-unbound', provider: input.provider, accountScopeKey, regionId: input.regionId, scope: input.scope, imageId: input.imageId } },
    update: { displayName: input.displayName, accountUid: input.accountUid, enabled: input.enabled ?? true, sourceSnapshotId: input.sourceSnapshotId ?? null },
    create: { displayName: input.displayName, imageId: input.imageId, provider: input.provider, scope: input.scope, accountUid: input.accountUid, accountScopeKey, regionId: input.regionId, enabled: input.enabled ?? true, sourceSnapshotId: input.sourceSnapshotId ?? null },
  });
}
