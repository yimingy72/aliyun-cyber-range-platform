import { Prisma } from '@aliyun-cyber-range/database/generated/client';

import type {
  BillingLedgerResourceRecord, CloudProvider, CreateBillingAnomalyInput, CreateBillingLineItemInput,
  RepairBillingLedgerOriginInput,
} from '../admin/admin-record.types';
import { isProvisionLaunchJob } from '../admin/provision-job-intent';
import { getCurrentCloudWorkspaceId, getCurrentCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type { PrismaService } from './prisma.service';

export async function reopenObservedBillingLedgerTx(
  prisma: PrismaService,
  expected: BillingLedgerResourceRecord,
  observedAt: Date,
): Promise<boolean> {
  const workspaceId = getCurrentCloudWorkspaceId() ?? 'legacy-unbound';
  if (!expected.releasedAt || expected.releasedAt > observedAt || expected.updatedAt > observedAt
    || !expected.sourceProvisionJobId || !expected.rangeInstanceId || !expected.cloudAccountUid
    || (expected.cloudWorkspaceId ?? 'legacy-unbound') !== workspaceId) return false;
  const { count } = await prisma.billingLedgerResource.updateMany({
    where: {
      id: expected.id, cloudWorkspaceId: workspaceId, cloudProvider: expected.cloudProvider, cloudAccountUid: expected.cloudAccountUid,
      regionId: expected.regionId, cloudResourceType: expected.cloudResourceType, cloudResourceId: expected.cloudResourceId,
      rangeInstanceId: expected.rangeInstanceId, singleInstanceBatchId: expected.singleInstanceBatchId, sourceProvisionJobId: expected.sourceProvisionJobId,
      ownerUserId: expected.ownerUserId, billingScope: expected.billingScope, updatedAt: expected.updatedAt, releasedAt: expected.releasedAt,
    },
    data: { releasedAt: null },
  });
  return count === 1;
}

export async function endOssBillingBindingTx(
  prisma: PrismaService,
  expected: BillingLedgerResourceRecord,
  endedAt: Date,
): Promise<boolean> {
  const proof = expected.tagsSnapshot.aliyunOssDedicatedBilling as Record<string, unknown> | undefined;
  const cloudWorkspaceId = getCurrentCloudWorkspaceId();
  if (!cloudWorkspaceId || expected.cloudWorkspaceId !== cloudWorkspaceId || expected.cloudProvider !== 'alibaba_cloud'
    || expected.cloudResourceType !== 'oss_bucket' || expected.billingScope !== 'platform' || !proof || proof.effectiveEndAt !== null
    || !Number.isFinite(endedAt.getTime()) || endedAt < expected.billingStartAt) return false;
  const updated = await prisma.billingLedgerResource.updateMany({
    where: {
      id: expected.id, cloudWorkspaceId, cloudProvider: expected.cloudProvider, cloudAccountUid: expected.cloudAccountUid,
      regionId: expected.regionId, cloudResourceId: expected.cloudResourceId, cloudResourceType: 'oss_bucket',
      billingScope: 'platform', billingStartAt: expected.billingStartAt, releasedAt: null, ownerUserId: null,
      rangeInstanceId: null, singleInstanceBatchId: null, platformImageAssetId: null, sourceProvisionJobId: null,
      tagsSnapshot: { equals: expected.tagsSnapshot as Prisma.InputJsonValue },
    },
    data: { tagsSnapshot: { ...expected.tagsSnapshot, aliyunOssDedicatedBilling: { ...proof, effectiveEndAt: endedAt.toISOString() } } as Prisma.InputJsonValue },
  });
  return updated.count === 1;
}

export async function repairBillingLedgerOriginTx(
  prisma: PrismaService,
  input: RepairBillingLedgerOriginInput,
): Promise<boolean> {
  const ledger = input.expected;
  const cloudWorkspaceId = getCurrentCloudWorkspaceId() ?? 'legacy-unbound';
  const rangeInstanceId = ledger.rangeInstanceId;
  if (!rangeInstanceId || (ledger.cloudWorkspaceId ?? 'legacy-unbound') !== cloudWorkspaceId
    || (ledger.sourceProvisionJobId !== null && (!input.cloudAccountUid || ledger.sourceProvisionJobId !== input.sourceProvisionJobId))) return false;
  const scope = getCurrentCloudWorkspaceScope();
  if (input.cloudAccountUid && (!scope || 'system' in scope || scope.provider !== ledger.cloudProvider || scope.accountUid !== input.cloudAccountUid
    || (ledger.cloudAccountUid && ledger.cloudAccountUid !== input.cloudAccountUid))) return false;
  return prisma.$transaction(async (tx) => {
    const source = await tx.provisionJob.findFirst({
      where: { id: input.sourceProvisionJobId, cloudWorkspaceId, rangeInstanceId, jobType: { in: ['create', 'retry', ...(input.cloudAccountUid ? ['update' as const] : [])] } },
    });
    if (!source) return false;
    const operation = (source.topologySnapshot as { operation?: string } | null)?.operation;
    if (source.jobType === 'update' ? operation !== 'update' : !isProvisionLaunchJob(source)) return false;
    const updated = await tx.billingLedgerResource.updateMany({
      where: {
        id: ledger.id, cloudWorkspaceId, cloudProvider: ledger.cloudProvider, cloudAccountUid: ledger.cloudAccountUid,
        regionId: ledger.regionId, cloudResourceId: ledger.cloudResourceId, cloudResourceType: ledger.cloudResourceType,
        rangeInstanceId: ledger.rangeInstanceId, ownerUserId: ledger.ownerUserId, singleInstanceBatchId: ledger.singleInstanceBatchId,
        billingScope: ledger.billingScope, billingStartAt: ledger.billingStartAt, releasedAt: ledger.releasedAt,
        sourceProvisionJobId: ledger.sourceProvisionJobId, updatedAt: ledger.updatedAt,
      },
      data: {
        sourceProvisionJobId: input.sourceProvisionJobId,
        ...(input.cloudAccountUid ? { cloudAccountUid: input.cloudAccountUid } : {}),
        ...(input.cloudAccountContextId ? { tagsSnapshot: { ...ledger.tagsSnapshot, CloudAccountContextId: input.cloudAccountContextId } as Prisma.InputJsonValue } : {}),
      },
    });
    if (updated.count !== 1) return false;
    const now = new Date();
    await tx.provisionJobStepLog.create({
      data: {
        cloudWorkspaceId,
        jobId: input.sourceProvisionJobId,
        stepName: 'platform_billing_origin_repair',
        status: 'succeeded',
        message: input.auditMessage,
        startedAt: now,
        finishedAt: now,
        stdoutExcerpt: null,
        stderrExcerpt: null,
      },
    });
    return true;
  });
}

export async function replaceBillingDayTx(
  prisma: PrismaService,
  input: {
    replacementSyncBatchId?: string; cloudProvider?: CloudProvider; cloudAccountUid: string;
    billingDate: string; lineItems: CreateBillingLineItemInput[]; anomalies: CreateBillingAnomalyInput[];
  },
): Promise<void> {
  const cloudProvider = input.cloudProvider ?? 'alibaba_cloud';
  const cloudWorkspaceId = getCurrentCloudWorkspaceId() ?? 'legacy-unbound';
  const scope = getCurrentCloudWorkspaceScope();
  const billingDate = new Date(`${input.billingDate}T00:00:00.000Z`);
  const records = [...input.lineItems, ...input.anomalies];
  if (input.replacementSyncBatchId !== undefined && (!input.replacementSyncBatchId.startsWith('billing-current:')
    || records.some((item) => item.syncBatchId !== input.replacementSyncBatchId))) throw new Error('Billing replacement scope mismatch');
  if (!input.cloudAccountUid || !Number.isFinite(billingDate.getTime())
    || (scope && !('system' in scope) && (scope.provider !== cloudProvider || scope.accountUid !== input.cloudAccountUid))
    || records.some((item) => (item.cloudProvider ?? 'alibaba_cloud') !== cloudProvider
      || item.cloudAccountUid !== input.cloudAccountUid || new Date(item.billingDate).getTime() !== billingDate.getTime()
      || (item.cloudWorkspaceId !== undefined && item.cloudWorkspaceId !== cloudWorkspaceId))) {
    throw new Error('Billing replacement workspace, provider, account or date mismatch');
  }
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`billing:${cloudWorkspaceId}:${cloudProvider}:${input.cloudAccountUid}:${input.billingDate}`}, 0))`;
    if (typeof tx.cloudWorkspace?.findUnique === 'function') {
      await tx.$executeRaw`SELECT id FROM "CloudWorkspace" WHERE id = ${cloudWorkspaceId} FOR NO KEY UPDATE`;
      const space = await tx.cloudWorkspace.findUnique({ where: { id: cloudWorkspaceId } });
      if (space?.billingReconciliationMode === 'resource') throw new Error('BILLING_LEGACY_WRITER_FENCED');
    }
    if (!input.replacementSyncBatchId) {
      await tx.$executeRaw`UPDATE "BillingLineItem" b SET "cloudAccountUid" = ${input.cloudAccountUid}
        FROM "BillingLedgerResource" l WHERE b."cloudAccountUid" IS NULL
        AND b."matchedLedgerId" = l."id" AND l."cloudAccountUid" = ${input.cloudAccountUid}
        AND b."cloudProvider" = ${cloudProvider}::"CloudProvider" AND l."cloudProvider" = b."cloudProvider"
        AND l."cloudResourceId" = b."cloudResourceId" AND l."cloudResourceType" = b."cloudResourceType"
        AND b."billingDate" = ${billingDate} AND b."cloudWorkspaceId" = ${cloudWorkspaceId}
        AND l."cloudWorkspaceId" = b."cloudWorkspaceId"`;
    }
    const offset = input.replacementSyncBatchId?.indexOf(':billing-sync:') ?? -1;
    const prefix = offset >= 0 ? input.replacementSyncBatchId!.slice(0, offset) : null;
    const where = {
      cloudWorkspaceId,
      cloudProvider,
      cloudAccountUid: input.cloudAccountUid,
      billingDate,
      ...(input.replacementSyncBatchId
        ? {
            OR: [
              { syncBatchId: input.replacementSyncBatchId },
              ...(prefix ? [{ financialGroupKey: { not: null }, syncBatchId: { startsWith: `${prefix}:` } }] : []),
            ],
          }
        : {}),
    };
    await tx.billingLineItem.deleteMany({ where });
    await tx.billingAnomaly.deleteMany({ where });
    if (input.lineItems.length) {
      await tx.billingLineItem.createMany({
        data: input.lineItems.map(({ pretaxAmountExact, ...item }) => ({
          ...item,
          cloudWorkspaceId,
          cloudProvider,
          billingDate,
          pretaxAmount: new Prisma.Decimal(pretaxAmountExact ?? item.pretaxAmount),
          rawPayload: (item.rawPayload ?? {}) as Prisma.InputJsonValue,
        })),
      });
    }
    if (input.anomalies.length) {
      await tx.billingAnomaly.createMany({
        data: input.anomalies.map(({ pretaxAmountExact, ...item }) => ({
          ...item,
          cloudWorkspaceId,
          cloudProvider,
          billingDate,
          pretaxAmount: new Prisma.Decimal(pretaxAmountExact ?? item.pretaxAmount),
          rawPayload: (item.rawPayload ?? {}) as Prisma.InputJsonValue,
        })),
      });
    }
  }, { timeout: 30_000 });
}
