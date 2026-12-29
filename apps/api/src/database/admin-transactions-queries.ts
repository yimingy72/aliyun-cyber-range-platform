import { Prisma } from '@aliyun-cyber-range/database/generated/client';

import { billingAmountFields } from '../admin/billing-amount';
import type {
  BillingAnomalyRecord, BillingLineItemRecord, BillingSourceJob, CloudProvider, CloudResourceDriftRecord,
  CreateRangeInstanceInput, IdempotentOperationRecord, ListBillingAnomaliesFilter, ListBillingLineItemsFilter,
  ListPlatformImageAssetsFilter, OperationAuditEventRecord, OperationConfirmationRecord,
  PlatformImageAssetRecord, PlatformImageTagRecord, PlatformUserRecord, RangeLaunchReceipt,
  UpdateRangeInstanceInput,
} from '../admin/admin-record.types';
import {
  getCurrentCloudWorkspaceId, getCurrentCloudWorkspaceScope, requireCurrentCloudWorkspaceId,
  runInSystemCloudWorkspaceScope,
} from '../auth/cloud-workspace-scope';
import type { PrismaService } from './prisma.service';

export type PrismaDb = PrismaService | Prisma.TransactionClient;

export function workspaceProvider(): CloudProvider {
  const scope = getCurrentCloudWorkspaceScope();
  return scope && !('system' in scope) ? scope.provider : 'alibaba_cloud';
}

export const SCHEDULING_INSTANCE_SELECT = {
  cloudWorkspaceId: true, cloudProvider: true, id: true, instanceMode: true, singleInstanceBatchId: true,
  status: true, lastJobId: true, ownerUserId: true, expiresAt: true,
} as const;

export const PLATFORM_IMAGE_ASSET_TAG_INCLUDE = {
  tags: { include: { tag: true }, orderBy: { tag: { name: 'asc' as const } } },
} as const;

type PlatformImageAssetWithTags = Omit<PlatformImageAssetRecord, 'tags'> & { tags: Array<{ tag: PlatformImageTagRecord }> };

export function toPlatformImageAssetRecord(record: PlatformImageAssetWithTags): PlatformImageAssetRecord {
  const { tags, ...asset } = record;
  return { ...asset, tags: tags.map((entry) => entry.tag) };
}

export function toBillingLineItemRecord(record: {
  id: string; cloudProvider: CloudProvider; cloudAccountUid: string | null; syncBatchId: string;
  sourceFingerprint: string; billCycle: string; billingDate: Date; productCode: string;
  productDetail: string | null; billItem: string; cloudResourceId: string;
  cloudResourceType: BillingLineItemRecord['cloudResourceType']; pretaxAmount: Prisma.Decimal;
  currency: string; billingScope: BillingLineItemRecord['billingScope']; ownerUserId: string | null;
  matchedLedgerId: string | null; rawPayload: Prisma.JsonValue; createdAt: Date; updatedAt: Date;
}): BillingLineItemRecord {
  return { ...record, ...billingAmountFields(record.pretaxAmount), rawPayload: (record.rawPayload ?? {}) as Record<string, unknown> };
}

export function toBillingAnomalyRecord(record: {
  id: string; cloudProvider: CloudProvider; cloudAccountUid: string | null; syncBatchId: string;
  sourceFingerprint: string; billCycle: string; billingDate: Date; cloudResourceId: string;
  cloudResourceType: BillingAnomalyRecord['cloudResourceType']; pretaxAmount: Prisma.Decimal;
  currency: string; reason: string; rawPayload: Prisma.JsonValue; createdAt: Date; updatedAt: Date;
}): BillingAnomalyRecord {
  return { ...record, ...billingAmountFields(record.pretaxAmount), rawPayload: (record.rawPayload ?? {}) as Record<string, unknown> };
}

export function toCloudResourceDriftRecord(record: {
  id: string; cloudProvider: CloudResourceDriftRecord['cloudProvider']; regionId: string;
  cloudResourceType: string; cloudResourceId: string; rangeInstanceId: string | null;
  severity: CloudResourceDriftRecord['severity']; reason: string; tagsSnapshot: Prisma.JsonValue;
  firstSeenAt: Date; lastSeenAt: Date; resolvedAt: Date | null; createdAt: Date; updatedAt: Date;
}): CloudResourceDriftRecord {
  return { ...record, tagsSnapshot: (record.tagsSnapshot ?? {}) as Record<string, unknown> };
}

export function toOperationJson(value: Record<string, unknown> | null) {
  return value === null ? Prisma.JsonNull : (value as Prisma.InputJsonValue);
}

export function toOperationConfirmationRecord(record: Record<string, unknown>): OperationConfirmationRecord {
  return { ...(record as OperationConfirmationRecord), targetSnapshot: (record.targetSnapshot ?? null) as Record<string, unknown> | null };
}

export function toIdempotentOperationRecord(record: Record<string, unknown>): IdempotentOperationRecord {
  return { ...(record as IdempotentOperationRecord), result: (record.result ?? null) as Record<string, unknown> | null };
}

export function toOperationAuditEventRecord(record: Record<string, unknown>): OperationAuditEventRecord {
  return { ...(record as OperationAuditEventRecord), sanitizedInput: (record.sanitizedInput ?? null) as Record<string, unknown> | null };
}

export function withUserVisibility<T>(read: (where: Prisma.PlatformUserWhereInput) => Promise<T>): Promise<T> {
  const cloudWorkspaceId = getCurrentCloudWorkspaceId();
  if (!cloudWorkspaceId) return read({});
  return runInSystemCloudWorkspaceScope(() => read({ OR: [{ cloudWorkspaceId }, { isPlatformManager: true, cloudWorkspaceId: null }] }));
}

export function findVisiblePlatformUserById(prisma: PrismaDb, id: string): Promise<PlatformUserRecord | null> {
  return withUserVisibility((where) => prisma.platformUser.findFirst({ where: { ...where, id } })) as Promise<PlatformUserRecord | null>;
}

export function listVisibleCreatorUsernames(prisma: PrismaDb, ids: string[]): Promise<Pick<PlatformUserRecord, 'id' | 'username'>[]> {
  if (!ids.length) return Promise.resolve([]);
  return withUserVisibility((where) => prisma.platformUser.findMany({ where: { ...where, id: { in: ids } }, select: { id: true, username: true } }));
}

export function buildBillingDateRangeWhere(startAt?: string | Date, endAt?: string | Date) {
  const start = startAt ? (startAt instanceof Date ? startAt : new Date(startAt)) : null;
  const end = endAt ? (endAt instanceof Date ? endAt : new Date(endAt)) : null;
  if (!start && !end) return undefined;
  return {
    ...(start ? { gte: start } : {}),
    ...(end ? { lt: new Date(new Date(end).setUTCDate(new Date(end).getUTCDate() + 1)) } : {}),
  };
}

export async function listBillingLineItemsQuery(prisma: PrismaDb, filter: ListBillingLineItemsFilter = {}): Promise<BillingLineItemRecord[]> {
  const billingDate = buildBillingDateRangeWhere(filter.startAt, filter.endAt);
  const records = await prisma.billingLineItem.findMany({
    where: {
      ...(filter.cloudProvider !== undefined ? { cloudProvider: filter.cloudProvider } : {}),
      ...(filter.cloudAccountUid !== undefined ? { cloudAccountUid: filter.cloudAccountUid } : {}),
      ...(billingDate ? { billingDate } : {}),
      ...(filter.ownerUserId !== undefined ? { ownerUserId: filter.ownerUserId } : {}),
      ...(filter.billingScope !== undefined ? { billingScope: filter.billingScope } : {}),
      ...(filter.matchedLedgerId !== undefined ? { matchedLedgerId: filter.matchedLedgerId } : {}),
      ...(filter.matchedLedgerIds !== undefined
        ? { matchedLedgerId: { in: filter.matchedLedgerIds.filter((id) => filter.matchedLedgerId === undefined || id === filter.matchedLedgerId) } }
        : {}),
    },
    orderBy: { billingDate: 'desc' },
  });
  return records.map(toBillingLineItemRecord);
}

export async function listBillingAnomaliesQuery(prisma: PrismaDb, filter: ListBillingAnomaliesFilter = {}): Promise<BillingAnomalyRecord[]> {
  const billingDate = buildBillingDateRangeWhere(filter.startAt, filter.endAt);
  const records = await prisma.billingAnomaly.findMany({
    where: {
      ...(filter.cloudProvider !== undefined ? { cloudProvider: filter.cloudProvider } : {}),
      ...(filter.cloudAccountUid !== undefined ? { cloudAccountUid: filter.cloudAccountUid } : {}),
      ...(billingDate ? { billingDate } : {}),
    },
    orderBy: { billingDate: 'desc' },
  });
  return records.map(toBillingAnomalyRecord);
}

export async function listBillingSourceJobsQuery(prisma: PrismaService): Promise<BillingSourceJob[]> {
  const workspace = requireCurrentCloudWorkspaceId();
  return prisma.$queryRaw<BillingSourceJob[]>`
    SELECT id, "cloudWorkspaceId", "rangeInstanceId", "jobType"::text AS "jobType", status::text AS status,
           "createdAt", "startedAt", "finishedAt", "retryCount",
           CASE WHEN "topologySnapshot" IS NOT NULL THEN jsonb_build_object('operation', "topologySnapshot"->'operation',
               'expiryPlan', "topologySnapshot"->'expiryPlan') END AS "topologySnapshot"
    FROM "ProvisionJob" WHERE "cloudWorkspaceId" = ${workspace} ORDER BY "createdAt" DESC`;
}

export async function listRangeLaunchReceiptsQuery(prisma: PrismaService, instanceIds: string[]): Promise<RangeLaunchReceipt[]> {
  if (!instanceIds.length) return [];
  const workspaceId = requireCurrentCloudWorkspaceId();
  return prisma.$queryRaw<RangeLaunchReceipt[]>(Prisma.sql`
    SELECT "cloudWorkspaceId", "actorUserId", "idempotencyKey", "result"->>'id' AS "rangeInstanceId"
    FROM "IdempotentOperation"
    WHERE "cloudWorkspaceId" = ${workspaceId} AND "toolName" = 'web_range_instance_launch'
      AND "status" = 'succeeded' AND "result"->>'id' IN (${Prisma.join([...new Set(instanceIds)])})`);
}

export async function listPlatformImageAssetsQuery(prisma: PrismaDb, filter: ListPlatformImageAssetsFilter = {}): Promise<PlatformImageAssetRecord[]> {
  const assets = await prisma.platformImageAsset.findMany({
    where: {
      id: filter.id,
      ...(filter.creatorUserId !== undefined ? { OR: [{ creatorUserId: filter.creatorUserId }, { creatorUserId: null, ownerUserId: filter.creatorUserId }] } : {}),
      ...(filter.provider !== undefined ? { provider: filter.provider } : {}),
      ...(filter.accountUid !== undefined ? { accountUid: filter.accountUid } : {}),
      ...(filter.accountScopeKey !== undefined ? { accountScopeKey: filter.accountScopeKey } : {}),
      ...(filter.regionId !== undefined ? { regionId: filter.regionId } : {}),
      ...(filter.enabled !== undefined ? { enabled: filter.enabled } : {}),
      ...(filter.imageId !== undefined ? { imageId: filter.imageId } : {}),
      ...(filter.sourceSnapshotId !== undefined ? { sourceSnapshotId: filter.sourceSnapshotId } : {}),
      ...(filter.ownerUserId !== undefined ? { ownerUserId: filter.ownerUserId } : {}),
      ...(filter.visibility !== undefined ? { visibility: filter.visibility } : {}),
      ...(filter.onlyAvailableSourceSnapshots ? { sourceSnapshot: { is: { isAvailable: true } } } : {}),
    },
    orderBy: { createdAt: 'desc' },
    include: PLATFORM_IMAGE_ASSET_TAG_INCLUDE,
  });
  return assets.map((asset) => toPlatformImageAssetRecord(asset as unknown as PlatformImageAssetWithTags));
}

export function buildRangeInstanceCreateData(input: CreateRangeInstanceInput) {
  const nullableJson = (v: unknown) => (v ?? null) as Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput;
  return {
    ...(input.id ? { id: input.id } : {}),
    ...(input.teachingAttemptId ? { teachingAttemptId: input.teachingAttemptId, teachingPaperItemId: input.teachingPaperItemId } : {}),
    cloudProvider: input.cloudProvider ?? workspaceProvider(),
    name: input.name,
    createdBy: input.createdBy ?? 'admin',
    creatorUserId: input.creatorUserId ?? null,
    ownerUserId: input.ownerUserId ?? null,
    templateId: input.templateId ?? null,
    sourceTemplateVersionId: input.sourceTemplateVersionId ?? null,
    templateNameSnapshot: input.templateNameSnapshot ?? null,
    templateSlugSnapshot: input.templateSlugSnapshot ?? null,
    templateVersionSnapshot: input.templateVersionSnapshot ?? null,
    templateModulePathSnapshot: input.templateModulePathSnapshot ?? null,
    runtimeTopologyGraph: nullableJson(input.runtimeTopologyGraph),
    runtimeScenarioTemplateSpec: nullableJson(input.runtimeScenarioTemplateSpec),
    runtimeCompiledProvisionSpec: nullableJson(input.runtimeCompiledProvisionSpec),
    runtimeCredentials: nullableJson(input.runtimeCredentials),
    draftTopologyGraph: nullableJson(input.draftTopologyGraph),
    draftTopologySpec: nullableJson(input.draftTopologySpec),
    draftScenarioTemplateSpec: nullableJson(input.draftScenarioTemplateSpec),
    draftCompiledProvisionSpec: nullableJson(input.draftCompiledProvisionSpec),
    draftRevision: input.draftRevision ?? 0,
    draftUpdatedBy: input.draftUpdatedBy ?? null,
    draftUpdatedAt: input.draftUpdatedAt ?? null,
    status: input.status ?? 'draft',
    instanceMode: input.instanceMode ?? 'range',
    singleInstanceBatchId: input.singleInstanceBatchId ?? null,
    singleInstanceConfig: nullableJson(input.singleInstanceConfig),
    allocatedCidr: input.allocatedCidr ?? null,
    accessEntry: nullableJson(input.accessEntry),
    resourceSummary: nullableJson(input.resourceSummary),
    errorSummary: input.errorSummary ?? null,
    expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
    lastJobId: input.lastJobId ?? null,
  };
}

export function rangeInstanceUpdateData(input: UpdateRangeInstanceInput) {
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (key === 'status' && !value) continue;
    data[key] = key === 'powerControl' && value === null ? Prisma.DbNull : value;
  }
  return data as Prisma.RangeInstanceUncheckedUpdateInput;
}
