import { toCsv } from '@aliyun-cyber-range/scenario-runtime/compiled';
import { Injectable, Optional } from '@nestjs/common';
import { getCurrentCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { findVisiblePlatformUserById, listBillingAnomaliesQuery, listBillingLineItemsQuery } from '../database/admin-transactions.service';
import { PrismaService } from '../database/prisma.service';
import type {
  BillingAnomalyRecord, BillingLedgerResourceRecord, BillingLineItemRecord,
  ProvisionJobRecord, ProvisionJobStatus, ProvisionJobStepLogRecord, RangeInstanceRecord,
} from './admin-record.types';
import { readAliyunSnapshotEcsScope } from './aliyun-snapshot-ecs-evidence';
import { BillingDecimal, billingAmountFields } from './billing-amount';
import { currentBillingRows, currentPlatformBillingProof, readPlatformBillingStartedAt } from './billing-current-scope';
import { billingExpenseScope } from './billing-expense-scope';
import { aliyunOssBindingCoversBillingDay, aliyunOssBindingOverlapsBillingDay, readAliyunOssDedicatedBilling } from './billing-oss-binding-proof';
import { billRegionConflict, billRegionId, isAlibabaBillingPayload, isPlatformCreatedLedger, loadPlatformBillingProof, pendingPlatformBillingEvidence, type PlatformBillingProof } from './billing-platform-scope';
import { systemDiskBillingCoverage } from './billing-system-disk-coverage';
import { alibabaInstanceBillingTagsAgree } from './billing-tagging';
import { billingDayText, resolveBillingWindow } from './billing-window';
import { isOpenStackEstimatePayload, OPENSTACK_BILLING_ESTIMATE_LABEL, OPENSTACK_BILLING_SOURCE, OPENSTACK_PRICING_UNCONFIGURED_LABEL, type OpenStackPricingStatus } from './openstack-billing-estimator';
import { OpenStackPricingService } from './openstack-pricing.service';
import { isProvisionResourceCreationJob } from './provision-job-intent';

type BillingWindowInput = Partial<{
  startAt: string | Date;
  endAt: string | Date;
  page: number;
  pageSize: number;
}>;
type BillingGroupInput = BillingWindowInput & { userId?: string };
type BillingLaunchGroup = {
  id: string;
  kind: 'range_launch' | 'single_launch' | 'unmatched';
  title: '开启单实例' | '开启编排实例' | '未关联平台启动的费用';
  provisionJobStatus: ProvisionJobStatus | null;
  sourceProvisionJobId: string | null;
  completedAt: string | null;
  billingPeriodStart: string;
  billingPeriodEnd: string;
  ownerUserId: string | null;
  ownerUsername: string | null;
  instance: { id: string; name: string; batchId: string | null } | null;
  resourceCount: number;
  pretaxAmount: number;
  pretaxAmountExact?: string;
  currency: string;
  items: BillingLineItemRecord[];
};
type BillingLaunchGroupBuilder = Omit<BillingLaunchGroup, 'resourceCount'> & { resourceKeys: Set<string> };
type PaginatedResult<T> = {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
};

const toIsoDate = (value: Date) => value.toISOString().slice(0, 10);
const sumExact = (items: Array<{ pretaxAmount: number; pretaxAmountExact?: string }>) =>
  items.reduce((total, item) => total.plus(item.pretaxAmountExact ?? item.pretaxAmount), new BillingDecimal(0));
const isLaunchProvisionJob = (job: ProvisionJobRecord | null | undefined): job is ProvisionJobRecord =>
  job?.jobType === 'create' || job?.jobType === 'retry';

function currencyAmounts(items: Array<{ currency: string; pretaxAmount: number }>) {
  const grouped = new Map<string, Array<{ pretaxAmount: number; pretaxAmountExact?: string }>>();
  for (const item of items) {
    const lines = grouped.get(item.currency) ?? [];
    lines.push(item);
    grouped.set(item.currency, lines);
  }
  return [...grouped].sort(([a], [b]) => a.localeCompare(b)).map(([currency, lines]) => ({ currency, ...billingAmountFields(sumExact(lines)) }));
}

function moneySummary(items: Array<{ currency: string; pretaxAmount: number }>) {
  const amounts = currencyAmounts(items);
  return {
    currency: amounts.length > 1 ? null : amounts[0]?.currency ?? 'CNY',
    pretaxAmount: amounts.length > 1 ? null : amounts[0]?.pretaxAmount ?? 0,
    ...(amounts.length === 1 && amounts[0]!.pretaxAmountExact ? { pretaxAmountExact: amounts[0]!.pretaxAmountExact } : {}),
    amounts,
  };
}

function snapshotIdsCoveredOnBillingDay(item: BillingLineItemRecord, proof: PlatformBillingProof) {
  if (item.productCode !== 'snapshot' || !item.cloudAccountUid) return null;
  const day = toIsoDate(item.billingDate);
  const scope = readAliyunSnapshotEcsScope(item.rawPayload, proof, day, item.cloudAccountUid);
  return scope
    ? scope.snapshotLedgerIds.filter((id) => {
        const ledger = proof.ledgers.find((r) => r.id === id);
        return Boolean(ledger && billingDayText(ledger.billingStartAt) <= day && (!ledger.releasedAt || billingDayText(ledger.releasedAt) >= day));
      })
    : null;
}

function verifiedOpenStackEstimateItem(item: BillingLineItemRecord, ledger: BillingLedgerResourceRecord) {
  const raw = item.rawPayload;
  return isOpenStackEstimatePayload(raw) && raw.cloudResourceId === ledger.cloudResourceId && raw.cloudResourceType === ledger.cloudResourceType &&
    raw.regionId === ledger.regionId && raw.billingDate === toIsoDate(item.billingDate) &&
    typeof raw.pricingVersion === 'number' && Number.isInteger(raw.pricingVersion) && raw.pricingVersion > 0;
}

export function platformBillingItems(items: BillingLineItemRecord[], proof: PlatformBillingProof) {
  const ledgers = new Map(proof.ledgers.map((l) => [l.id, l]));
  const scope = getCurrentCloudWorkspaceScope();
  return items.flatMap((item) => {
    if (
      scope &&
      !('system' in scope) &&
      ((item.cloudProvider ?? 'alibaba_cloud') !== scope.provider ||
        (scope.accountUid && item.cloudAccountUid != null && item.cloudAccountUid !== scope.accountUid))
    ) {
      return [];
    }
    const snapshotScope = item.productCode === 'snapshot' && item.cloudResourceType === 'ecs' && item.cloudAccountUid
      ? readAliyunSnapshotEcsScope(item.rawPayload, proof, toIsoDate(item.billingDate), item.cloudAccountUid)
      : null;
    if (snapshotScope && !snapshotScope.snapshotLedgerIds.some((id) => ledgers.has(id))) return [];
    const ledger = item.matchedLedgerId
      ? ledgers.get(item.matchedLedgerId) ??
        (snapshotScope?.sourceLedgerId === item.matchedLedgerId
          ? proof.snapshotParentProof?.ledgers.find((r) => r.id === item.matchedLedgerId)
          : null)
      : null;
    if (scope && !('system' in scope) && scope.accountUid && ledger?.cloudAccountUid !== scope.accountUid) return [];
    if (
      !ledger || (!isPlatformCreatedLedger(ledger, proof) && !snapshotScope) ||
      (item.cloudWorkspaceId ?? 'legacy-unbound') !== (ledger.cloudWorkspaceId ?? 'legacy-unbound') ||
      (item.cloudProvider ?? 'alibaba_cloud') !== ledger.cloudProvider ||
      (ledger.cloudProvider === 'alibaba_cloud'
        ? !isAlibabaBillingPayload(item.rawPayload) || !alibabaInstanceBillingTagsAgree(ledger, item.rawPayload)
        : ledger.cloudProvider === 'openstack' ? !verifiedOpenStackEstimateItem(item, ledger) : true) ||
      item.cloudResourceId !== ledger.cloudResourceId || item.cloudResourceType !== ledger.cloudResourceType ||
      (item.cloudAccountUid && item.cloudAccountUid !== ledger.cloudAccountUid) ||
      (item.rawPayload.OwnerID != null && String(item.rawPayload.OwnerID) !== ledger.cloudAccountUid) ||
      (ledger.cloudProvider === 'alibaba_cloud' && (billRegionConflict(item.rawPayload) || (billRegionId(item.rawPayload) && billRegionId(item.rawPayload) !== ledger.regionId))) ||
      (ledger.cloudProvider === 'alibaba_cloud' &&
        item.productCode === 'snapshot' &&
        item.cloudResourceType === 'ecs' &&
        (!snapshotScope || snapshotScope.sourceLedgerId !== ledger.id || snapshotScope.sourceInstanceId !== item.cloudResourceId)) ||
      (ledger.cloudProvider === 'alibaba_cloud' && item.cloudResourceType === 'oss_bucket' && (
        item.rawPayload.__platformBillingSource !== 'DescribeSplitItemBill' || item.rawPayload.ProductCode !== 'oss' ||
        ['Refund', 'Adjustment'].includes(String(item.rawPayload.Item)) || !billRegionId(item.rawPayload) ||
        billRegionId(item.rawPayload) !== ledger.regionId || item.rawPayload.SplitItemID !== ledger.cloudResourceId ||
        !readAliyunOssDedicatedBilling(ledger) || !aliyunOssBindingCoversBillingDay(readAliyunOssDedicatedBilling(ledger)!, toIsoDate(item.billingDate))
      )) ||
      toIsoDate(item.billingDate) < billingDayText(ledger.billingStartAt)
    ) return [];
    return [{ ...item, cloudAccountUid: ledger.cloudAccountUid, ...billingExpenseScope(ledger, item.productCode) }];
  });
}

function pendingEvidence(item: BillingAnomalyRecord | BillingLineItemRecord, proof: PlatformBillingProof) {
  if (!item.cloudAccountUid) return null;
  return pendingPlatformBillingEvidence({
    cloudAccountUid: item.cloudAccountUid, billingDate: toIsoDate(item.billingDate), proof,
    line: {
      ...item.rawPayload, InstanceID: item.rawPayload.InstanceID ?? item.cloudResourceId,
      ProductCode: item.rawPayload.ProductCode ?? (item.cloudResourceType === 'snapshot_region' ? 'snapshot' : item.cloudResourceType === 'oss_bucket' ? 'oss' : item.cloudResourceType),
    },
  });
}

function paginate<T>(items: T[], input: BillingWindowInput): PaginatedResult<T> {
  const pageSize = input.pageSize === 50 || input.pageSize === 100 ? input.pageSize : 20;
  const page = Math.min(Math.max(Number.isFinite(input.page) ? Math.trunc(input.page!) : 1, 1), Math.max(1, Math.ceil(items.length / pageSize)));
  const startIndex = (page - 1) * pageSize;
  return { items: items.slice(startIndex, startIndex + pageSize), page, pageSize, total: items.length };
}

@Injectable()
export class BillingService {
  private readonly platformBillingStartedAt = readPlatformBillingStartedAt();

  constructor(private readonly prisma: PrismaService, @Optional() private readonly openStackPricing?: OpenStackPricingService) {}

  async listWorkspaceMembers() {
    return (await this.prisma.platformUser.findMany({ where: { isPlatformManager: false }, orderBy: { createdAt: 'desc' } })).map(({ id, username }) => ({ id, username }));
  }

  private async readPlatformItems(input: BillingWindowInput) {
    const window = resolveBillingWindow(input);
    const [items, proof] = await Promise.all([
      listBillingLineItemsQuery(this.prisma, { startAt: window.startAt, endAt: window.endAt }),
      loadPlatformBillingProof(this.prisma),
    ]);
    return platformBillingItems(currentBillingRows(items, this.platformBillingStartedAt), this.readableProof(proof));
  }

  async getSummary(input: BillingWindowInput) {
    return (await this.summaryData(input)).summary;
  }

  private async summaryData(input: BillingWindowInput) {
    const window = resolveBillingWindow(input);
    const [allLineItems, allAnomalies, fullProof] = await Promise.all([
      listBillingLineItemsQuery(this.prisma, { startAt: window.startAt, endAt: window.endAt }),
      listBillingAnomaliesQuery(this.prisma, { startAt: window.startAt, endAt: window.endAt }),
      loadPlatformBillingProof(this.prisma),
    ]);
    const proof = this.readableProof(fullProof);
    const lineItems = currentBillingRows(allLineItems, this.platformBillingStartedAt);
    const anomalies = currentBillingRows(allAnomalies, this.platformBillingStartedAt);

    const trackedLineItems = platformBillingItems(lineItems, proof);
    const ledgerResources = proof.ledgers.filter((l) => isPlatformCreatedLedger(l, proof));
    const money = moneySummary(trackedLineItems);
    const trackedFingerprints = new Set(trackedLineItems.map((i) => i.sourceFingerprint));
    const pending = [...new Map([...lineItems, ...anomalies].filter((i) => !trackedFingerprints.has(i.sourceFingerprint)).map((i) => [i.sourceFingerprint, i])).values()]
      .map((item) => ({ item, evidence: pendingEvidence(item, proof) }));
    const unallocatedItems = pending.filter((r) => r.evidence?.kind === 'resource_pending').map((r) => r.item);

    const pendingResources = new Map<'snapshot' | 'oss' | 'unknown' | 'disk', Set<string>>();
    const addPending = (type: 'snapshot' | 'oss' | 'unknown' | 'disk', key: string) => {
      const ids = pendingResources.get(type) ?? new Set<string>();
      ids.add(key);
      pendingResources.set(type, ids);
    };

    for (const ledger of ledgerResources) {
      const binding = readAliyunOssDedicatedBilling(ledger);
      if (!binding) continue;
      const boundaryDays = [billingDayText(new Date(binding.effectiveStartAt)), ...(binding.effectiveEndAt ? [billingDayText(new Date(binding.effectiveEndAt))] : [])];
      if (
        boundaryDays.some(
          (d) =>
            d >= window.startAtText &&
            d <= window.endAtText &&
            aliyunOssBindingOverlapsBillingDay(binding, d) &&
            !aliyunOssBindingCoversBillingDay(binding, d),
        )
      ) {
        addPending('oss', `ledger:${ledger.id}`);
      }
    }
    const deferredProducts = new Set<string>();
    for (const item of trackedLineItems) {
      if (item.rawPayload.__platformBillingSyncDeferred !== true || !['snapshot', 'oss'].includes(item.productCode)) continue;
      const type = item.productCode as 'snapshot' | 'oss';
      deferredProducts.add(type);
      for (const id of snapshotIdsCoveredOnBillingDay(item, proof) ?? [item.matchedLedgerId!]) addPending(type, `ledger:${id}`);
    }
    for (const { item, evidence } of pending) {
      if (!evidence || evidence.kind === 'resource_pending') continue;
      const type = evidence.kind === 'source_pending' ? 'unknown' : item.rawPayload.ProductCode === 'snapshot' || item.cloudResourceType === 'snapshot_region' ? 'snapshot' : 'oss';
      for (const id of evidence.ledgerIds) addPending(type, `ledger:${id}`);
      for (const id of evidence.imageImportJobIds) addPending(type, `import:${id}`);
    }
    const referencedLedgerIds = new Set(lineItems.flatMap((i) => (i.matchedLedgerId ? [i.matchedLedgerId] : [])));
    for (const ledger of proof.ledgers) {
      const overlapsWindow =
        billingDayText(ledger.billingStartAt) <= window.endAtText &&
        (!ledger.releasedAt || billingDayText(ledger.releasedAt) >= window.startAtText);
      if (proof.unverifiedSourceLedgerIds.has(ledger.id) && (referencedLedgerIds.has(ledger.id) || overlapsWindow)) {
        addPending('unknown', `ledger:${ledger.id}`);
      }
    }
    for (const source of [...proof.imageImports, ...proof.packedImages]) {
      const cleanedBeforeWindow =
        'snapshotCleanupCompletedAt' in source &&
        source.snapshotCleanupCompletedAt &&
        billingDayText(source.snapshotCleanupCompletedAt) < window.startAtText;
      if (!source.imageId || billingDayText(source.createdAt) > window.endAtText || cleanedBeforeWindow) continue;
      const missingInventory =
        !source.backingSnapshotIds.length ||
        source.backingSnapshotIds.some(
          (id) =>
            !ledgerResources.some(
              (l) =>
                l.cloudResourceType === 'snapshot' &&
                l.cloudResourceId === id &&
                l.cloudAccountUid === source.cloudAccountUid &&
                l.regionId === source.regionId,
            ),
        );
      if (missingInventory) addPending(source.cloudAccountUid && source.regionId ? 'snapshot' : 'unknown', `image-source:${source.id}`);
    }

    const billedResourceIds = new Set(trackedLineItems.flatMap((i) => [i.matchedLedgerId, ...(snapshotIdsCoveredOnBillingDay(i, proof) ?? [])]));
    const resourcesWithoutBill = ledgerResources.filter((item) => {
      if (
        ['snat_entry', 'dnat_entry', 'unknown', 'snapshot_region'].includes(item.cloudResourceType) ||
        (item.cloudProvider === 'alibaba_cloud' && item.cloudResourceType === 'image')
      ) {
        return false;
      }
      if (
        billingDayText(item.billingStartAt) > window.endAtText ||
        (item.releasedAt && billingDayText(item.releasedAt) < window.startAtText) ||
        billedResourceIds.has(item.id)
      ) {
        return false;
      }
      const binding = readAliyunOssDedicatedBilling(item);
      if (!binding) return true;
      const from = Math.max(Date.parse(`${window.startAtText}T00:00:00+08:00`), Date.parse(binding.effectiveStartAt));
      const to = Math.min(Date.parse(`${window.endAtText}T00:00:00+08:00`) + 86_400_000, binding.effectiveEndAt ? Date.parse(binding.effectiveEndAt) : Infinity);
      return to > from;
    });
    for (const ledger of resourcesWithoutBill.filter((i) => ['snapshot', 'oss_bucket'].includes(i.cloudResourceType))) {
      addPending(ledger.cloudResourceType === 'snapshot' ? 'snapshot' : 'oss', `ledger:${ledger.id}`);
    }

    const diskCoverage = await systemDiskBillingCoverage({
      listRangeInstances: () => this.prisma.rangeInstance.findMany({ orderBy: { createdAt: 'desc' } }) as unknown as Promise<RangeInstanceRecord[]>,
      listProvisionJobs: () => this.prisma.provisionJob.findMany({ orderBy: { createdAt: 'desc' } }) as unknown as Promise<ProvisionJobRecord[]>,
      listProvisionJobStepLogs: (jobId) => this.prisma.provisionJobStepLog.findMany({ where: { jobId }, orderBy: { createdAt: 'asc' } }) as unknown as Promise<ProvisionJobStepLogRecord[]>,
    }, resourcesWithoutBill.filter((i) => i.cloudResourceType === 'disk'), ledgerResources, trackedLineItems);
    if (diskCoverage.mappingPending.size) pendingResources.set('disk', new Set([...diskCoverage.mappingPending].map((id) => `ledger:${id}`)));

    const reasons = {
      snapshot: '平台镜像或快照仍需补齐资源清单及费用明细；源 ECS 汇总可能包含其它快照，未将整组金额计入平台。',
      oss: '平台专用桶或导入对象尚待官方桶级费用明细；只纳入已核验专用范围，不计入混用桶或地域汇总费用。',
      unknown: '已找到平台创建记录，但历史云账号或归属证明尚未核实；记录继续保留，不按零费用处理。',
      disk: '同实例主机已有系统盘收费组件，但历史盘与主机的准确对应关系缺失或冲突；不能据此确认每块盘已出账，也不重复添加费用。',
    };
    const reconciliationIssues = await Promise.all([...pendingResources].map(async ([resourceType, ids]) => ({
      resourceType, resourceCount: ids.size,
      reason: deferredProducts.has(resourceType) ? `本次分账未核实，暂保留上次已核验金额，等待完整账单后更新。${reasons[resourceType]}` : reasons[resourceType],
      resources: await this.reconciliationResourceDetails(ids, proof, deferredProducts.has(resourceType), resourceType === 'disk'),
    })));
    const missingBillResources = resourcesWithoutBill.filter((i) => !diskCoverage.covered.has(i.id) && !diskCoverage.mappingPending.has(i.id));

    const platformTotals = new Map(currencyAmounts(trackedLineItems.filter((i) => i.billingScope === 'platform')).map((a) => [a.currency, a]));
    const platformTotal = money.currency ? platformTotals.get(money.currency) : null;
    const scope = getCurrentCloudWorkspaceScope();
    let openStackMeta: {
      billingSource: typeof OPENSTACK_BILLING_SOURCE;
      billingSourceLabel: string;
      pricingStatus: OpenStackPricingStatus;
      pricingStatusLabel: string;
    } | null = null;
    if (scope && !('system' in scope) && scope.provider === 'openstack') {
      const statusResult = this.openStackPricing
        ? await this.openStackPricing.getPricingStatusForWorkspace(scope.cloudWorkspaceId)
        : { pricingStatus: (trackedLineItems.length > 0 ? 'configured' : 'unconfigured') as OpenStackPricingStatus };
      openStackMeta = {
        billingSource: OPENSTACK_BILLING_SOURCE, billingSourceLabel: OPENSTACK_BILLING_ESTIMATE_LABEL,
        pricingStatus: statusResult.pricingStatus,
        pricingStatusLabel: statusResult.pricingStatus === 'configured' ? OPENSTACK_BILLING_ESTIMATE_LABEL : OPENSTACK_PRICING_UNCONFIGURED_LABEL,
      };
    }

    return {
      items: trackedLineItems, unallocatedItems,
      summary: {
        startAt: window.startAtText, endAt: window.endAtText, billingScope: 'platform_resources' as const,
        ...(openStackMeta ?? {}),
        ...(this.platformBillingStartedAt ? { platformBillingStartedAt: this.platformBillingStartedAt.toISOString() } : {}),
        currency: money.currency, totalPretaxAmount: money.pretaxAmount,
        ...(money.pretaxAmountExact ? { totalPretaxAmountExact: money.pretaxAmountExact } : {}),
        platformPretaxAmount: money.currency ? platformTotal?.pretaxAmount ?? 0 : null,
        ...(platformTotal?.pretaxAmountExact ? { platformPretaxAmountExact: platformTotal.pretaxAmountExact } : {}),
        currencyTotals: money.amounts.map((amount) => ({
          currency: amount.currency, totalPretaxAmount: amount.pretaxAmount,
          ...(amount.pretaxAmountExact ? { totalPretaxAmountExact: amount.pretaxAmountExact } : {}),
          platformPretaxAmount: platformTotals.get(amount.currency)?.pretaxAmount ?? 0,
          ...(platformTotals.get(amount.currency)?.pretaxAmountExact ? { platformPretaxAmountExact: platformTotals.get(amount.currency)!.pretaxAmountExact } : {}),
        })),
        anomalyCount: unallocatedItems.length, billingStatus: 'provisional' as const,
        unallocatedCurrencyTotals: currencyAmounts(unallocatedItems),
        resourcesWithoutBillCount: missingBillResources.length,
        resourcesWithoutBill: await this.reconciliationResourceDetails(new Set(missingBillResources.map((i) => `ledger:${i.id}`)), proof, false),
        reconciliationIssues,
        resourceTypeTotals: this.groupByResourceType(trackedLineItems),
        dailyTotals: this.groupByBillingDate(trackedLineItems),
      },
    };
  }

  async listUsers(input: BillingWindowInput) {
    return paginate(await this.listUserSummaries(input), input);
  }

  private readableProof(fullProof: PlatformBillingProof): PlatformBillingProof {
    const scope = getCurrentCloudWorkspaceScope();
    if (!scope && process.env.NODE_ENV === 'test') return currentPlatformBillingProof(fullProof, this.platformBillingStartedAt);
    const visible = (r: { cloudWorkspaceId?: string; ownerUserId?: string | null; cloudResourceType?: string }) =>
      scope && !('system' in scope) && r.cloudWorkspaceId === scope.cloudWorkspaceId &&
      (scope.isPlatformManager === true || (Boolean(scope.actorUserId) && r.ownerUserId === scope.actorUserId && !['snapshot', 'image'].includes(r.cloudResourceType ?? '')));
    const ledgers = fullProof.ledgers.filter(visible);
    const ids = new Set(ledgers.map((r) => r.id));
    return currentPlatformBillingProof({
      ...fullProof, ledgers, imageImports: fullProof.imageImports.filter(visible), packedImages: fullProof.packedImages.filter(visible),
      createdLedgerIds: new Set([...fullProof.createdLedgerIds].filter((id) => ids.has(id))),
      unverifiedSourceLedgerIds: new Set([...fullProof.unverifiedSourceLedgerIds].filter((id) => ids.has(id))),
    }, this.platformBillingStartedAt);
  }

  private async reconciliationResourceDetails(keys: Set<string>, proof: PlatformBillingProof, deferred: boolean, diskMappingPending = false) {
    const scope = getCurrentCloudWorkspaceScope();
    const inWorkspace = (r: { cloudWorkspaceId?: string }) => Boolean(scope && !('system' in scope) && r.cloudWorkspaceId === scope.cloudWorkspaceId);
    const jobs = new Map<string, Promise<ProvisionJobRecord | null>>();
    const ledgersByKey = new Map(proof.ledgers.filter(inWorkspace).map((r) => [`ledger:${r.id}`, r]));
    return (await Promise.all([...keys].sort().map(async (resourceKey) => {
      const ledger = ledgersByKey.get(resourceKey);
      if (ledger) {
        let proofFailureReason = diskMappingPending ? 'SYSTEM_DISK_MAPPING_UNVERIFIED' : deferred ? 'BILL_SYNC_DEFERRED' : 'BILL_DETAILS_PENDING';
        if (!proof.createdLedgerIds.has(ledger.id)) {
          const storageSource = ['image', 'snapshot', 'oss_bucket'].includes(ledger.cloudResourceType);
          proofFailureReason = !ledger.cloudAccountUid ? 'ACCOUNT_UID_MISSING' : storageSource ? 'IMAGE_OR_STORAGE_SOURCE_PROOF_INCOMPLETE'
            : !ledger.rangeInstanceId ? 'SOURCE_RANGE_MISSING' : !ledger.sourceProvisionJobId ? 'SOURCE_JOB_MISSING' : 'SOURCE_PROOF_UNVERIFIED';
          if (!storageSource && ledger.sourceProvisionJobId && ledger.cloudAccountUid && ledger.rangeInstanceId) {
            const id = ledger.sourceProvisionJobId;
            if (!jobs.has(id)) jobs.set(id, this.prisma.provisionJob.findUnique({ where: { id } }) as unknown as Promise<ProvisionJobRecord | null>);
            const job = await jobs.get(id)!;
            if (!job) proofFailureReason = 'SOURCE_JOB_NOT_FOUND';
            else if (!inWorkspace(job)) proofFailureReason = 'SOURCE_JOB_WORKSPACE_MISMATCH';
            else if (job.rangeInstanceId !== ledger.rangeInstanceId) proofFailureReason = 'SOURCE_JOB_RANGE_MISMATCH';
            else if (!isProvisionResourceCreationJob(job)) proofFailureReason = 'SOURCE_JOB_NOT_CREATION';
          }
        }
        return {
          resourceKey, ledgerId: ledger.id, cloudWorkspaceId: ledger.cloudWorkspaceId ?? null, cloudProvider: ledger.cloudProvider,
          cloudResourceId: ledger.cloudResourceId, cloudResourceType: ledger.cloudResourceType, rangeInstanceId: ledger.rangeInstanceId,
          sourceProvisionJobId: ledger.sourceProvisionJobId, ownerUserId: ledger.ownerUserId, cloudAccountUid: ledger.cloudAccountUid,
          regionId: ledger.regionId, billingStartAt: ledger.billingStartAt.toISOString(), releasedAt: ledger.releasedAt?.toISOString() ?? null, proofFailureReason,
        };
      }
      const source = [...proof.imageImports, ...proof.packedImages].find((r) => inWorkspace(r) && (resourceKey === `import:${r.id}` || resourceKey === `image-source:${r.id}`));
      if (!source) return null;
      return {
        resourceKey, ledgerId: null, cloudWorkspaceId: source.cloudWorkspaceId ?? null, cloudProvider: source.cloudProvider ?? 'alibaba_cloud',
        cloudResourceId: source.imageId, cloudResourceType: 'image', rangeInstanceId: 'sourceRangeInstanceId' in source ? source.sourceRangeInstanceId : null,
        sourceProvisionJobId: null, ownerUserId: source.ownerUserId ?? null, cloudAccountUid: source.cloudAccountUid, regionId: source.regionId,
        billingStartAt: source.createdAt.toISOString(), releasedAt: null, proofFailureReason: 'SOURCE_SNAPSHOT_INVENTORY_OR_BILL_PROOF_INCOMPLETE',
      };
    }))).filter((r) => r !== null);
  }

  private async listUserSummaries(input: BillingWindowInput) {
    resolveBillingWindow(input);
    const [platformUsers, fetchedLineItems] = await Promise.all([
      this.prisma.platformUser.findMany({ where: { isPlatformManager: false }, orderBy: { createdAt: 'desc' } }),
      this.readPlatformItems(input),
    ]);
    const lineItems = fetchedLineItems.filter((i) => i.billingScope === 'user');
    const launchJobsByUserId = new Map<string, Set<string>>();
    for (const group of await this.groupBillingLineItems(lineItems)) {
      if (group.provisionJobStatus === 'succeeded' && group.ownerUserId && group.sourceProvisionJobId) {
        const jobs = launchJobsByUserId.get(group.ownerUserId) ?? new Set<string>();
        jobs.add(group.sourceProvisionJobId);
        launchJobsByUserId.set(group.ownerUserId, jobs);
      }
    }

    const usersById = new Map(platformUsers.map((u) => [u.id, { userId: u.id, username: u.username, pretaxAmount: 0, itemCount: 0, launchCount: 0 }]));
    for (const item of lineItems) {
      if (!item.ownerUserId) continue;
      const user = usersById.get(item.ownerUserId) ?? { userId: item.ownerUserId, username: item.ownerUserId, pretaxAmount: 0, itemCount: 0, launchCount: 0 };
      user.itemCount += 1;
      user.launchCount = launchJobsByUserId.get(item.ownerUserId)?.size ?? 0;
      usersById.set(item.ownerUserId, user);
    }
    return [...usersById.values()]
      .map((u) => ({ ...u, ...moneySummary(lineItems.filter((i) => i.ownerUserId === u.userId)) }))
      .sort((a, b) => (a.currency ?? '').localeCompare(b.currency ?? '') || (b.pretaxAmount ?? 0) - (a.pretaxAmount ?? 0) || a.username.localeCompare(b.username));
  }

  async getUserSummary(userId: string, input: BillingWindowInput) {
    resolveBillingWindow(input);
    const items = (await this.readPlatformItems(input)).filter((i) => i.billingScope === 'user' && i.ownerUserId === userId);
    const user = await findVisiblePlatformUserById(this.prisma, userId);
    const launchCount = new Set(
      (await this.groupBillingLineItems(items))
        .filter((g) => g.kind !== 'unmatched' && g.provisionJobStatus === 'succeeded')
        .map((g) => g.sourceProvisionJobId),
    ).size;
    return { userId, username: user?.username ?? userId, ...moneySummary(items), itemCount: items.length, launchCount };
  }

  async listUserGroups(input: BillingGroupInput) {
    resolveBillingWindow(input);
    const items = (await this.readPlatformItems(input)).filter((i) => i.billingScope === 'user' && (!input.userId || i.ownerUserId === input.userId));
    return paginate(await this.attachOwnerUsernames(await this.groupBillingLineItems(items)), input);
  }

  async listPlatformGroups(input: BillingWindowInput) {
    resolveBillingWindow(input);
    const items = (await this.readPlatformItems(input)).filter((i) => i.billingScope === 'platform');
    return paginate(await this.attachOwnerUsernames(await this.groupBillingLineItems(items)), input);
  }

  async listUserItems(userId: string, input: BillingWindowInput) {
    resolveBillingWindow(input);
    return (await this.readPlatformItems(input))
      .filter((i) => i.billingScope === 'user' && i.ownerUserId === userId)
      .sort((a, b) => b.billingDate.getTime() - a.billingDate.getTime());
  }

  async listPlatformItems(input: BillingWindowInput) {
    resolveBillingWindow(input);
    return (await this.readPlatformItems(input))
      .filter((i) => i.billingScope === 'platform')
      .sort((a, b) => (b.billingDate.getTime() - a.billingDate.getTime()) || (b.pretaxAmount - a.pretaxAmount));
  }

  async listAnomalies(input: BillingWindowInput) {
    const window = resolveBillingWindow(input);
    const [anomalies, proof] = await Promise.all([
      listBillingAnomaliesQuery(this.prisma, { startAt: window.startAt, endAt: window.endAt }),
      loadPlatformBillingProof(this.prisma),
    ]);
    const readable = this.readableProof(proof);
    return currentBillingRows(anomalies, this.platformBillingStartedAt)
      .filter((i) => pendingEvidence(i, readable)?.kind === 'resource_pending')
      .sort((a, b) => b.billingDate.getTime() - a.billingDate.getTime());
  }

  async exportPlatformCsv(input: BillingWindowInput) {
    const { summary, items, unallocatedItems } = await this.summaryData(input);
    const currencies = [...new Set(items.map((i) => i.currency))].sort();
    const byType = (i: BillingLineItemRecord) => (i.productCode === 'snapshot' ? 'snapshot' : i.cloudResourceType);
    return toCsv([
      ['startAt', summary.startAt], ['endAt', summary.endAt], ['billingScope', summary.billingScope],
      ...('billingSource' in summary && summary.billingSource ? [['billingSource', summary.billingSource], ['pricingStatus', summary.pricingStatus]] : []),
      ['totalPretaxAmount', currencies.length <= 1 ? sumExact(items) : null],
      ['platformPretaxAmount', currencies.length <= 1 ? sumExact(items.filter((i) => i.billingScope === 'platform')) : null],
      ['currency', summary.currency ?? 'MULTIPLE'], ['anomalyCount', summary.anomalyCount],
      ['billingStatus', summary.billingStatus], ['resourcesWithoutBillCount', summary.resourcesWithoutBillCount],
      [], ['unallocatedCurrency', 'unallocatedPretaxAmount'],
      ...summary.unallocatedCurrencyTotals.map((i) => [i.currency, sumExact(unallocatedItems.filter((r) => r.currency === i.currency))]),
      [], ['reconciliationResourceType', 'resourceCount', 'reason'],
      ...summary.reconciliationIssues.map((i) => [i.resourceType, i.resourceCount, i.reason]),
      [], ['currency', 'totalPretaxAmount', 'platformPretaxAmount'],
      ...currencies.map((c) => [c, sumExact(items.filter((i) => i.currency === c)), sumExact(items.filter((i) => i.currency === c && i.billingScope === 'platform'))]),
      [], ['resourceType', 'currency', 'pretaxAmount'],
      ...summary.resourceTypeTotals.map((i) => [i.resourceType, i.currency, sumExact(items.filter((r) => byType(r) === i.resourceType && r.currency === i.currency))]),
      [], ['billingDate', 'currency', 'pretaxAmount'],
      ...summary.dailyTotals.map((i) => [i.billingDate, i.currency, sumExact(items.filter((r) => toIsoDate(r.billingDate) === i.billingDate && r.currency === i.currency))]),
    ]);
  }

  async exportUsersCsv(input: BillingWindowInput) {
    const [platformUsers, allItems] = await Promise.all([
      this.prisma.platformUser.findMany({ where: { isPlatformManager: false }, orderBy: { createdAt: 'desc' } }),
      this.readPlatformItems(input),
    ]);
    const items = allItems.filter((i) => i.billingScope === 'user');
    const usernames = new Map(platformUsers.map((u) => [u.id, u.username]));
    for (const item of items) if (item.ownerUserId && !usernames.has(item.ownerUserId)) usernames.set(item.ownerUserId, item.ownerUserId);
    const users = [...usernames]
      .map(([userId, username]) => {
        const rows = items.filter((i) => i.ownerUserId === userId);
        return { userId, username, itemCount: rows.length, ...moneySummary(rows) };
      })
      .sort((a, b) => (a.currency ?? '').localeCompare(b.currency ?? '') || (b.pretaxAmount ?? 0) - (a.pretaxAmount ?? 0) || a.username.localeCompare(b.username));
    return toCsv([
      ['userId', 'username', 'currency', 'pretaxAmount', 'itemCount'],
      ...users.flatMap((u) => (u.amounts.length ? u.amounts : [{ currency: u.currency ?? 'CNY', pretaxAmount: 0 }]).map((a) => [
        u.userId, u.username, a.currency, sumExact(items.filter((i) => i.ownerUserId === u.userId && i.currency === a.currency)), u.itemCount,
      ])),
    ]);
  }

  async exportUserItemsCsv(userId: string, input: BillingWindowInput) {
    const items = await this.listUserItems(userId, input);
    return toCsv([
      ['billingDate', 'billCycle', 'productCode', 'billItem', 'cloudResourceType', 'cloudResourceId', 'pretaxAmount', 'currency'],
      ...items.map((i) => [
        toIsoDate(i.billingDate),
        i.billCycle,
        i.productCode,
        i.billItem,
        i.cloudResourceType,
        i.cloudResourceId,
        i.pretaxAmountExact ?? i.pretaxAmount,
        i.currency,
      ]),
    ]);
  }

  private groupByResourceType(lineItems: BillingLineItemRecord[]) {
    const type = (i: BillingLineItemRecord) => (i.productCode === 'snapshot' ? 'snapshot' : i.cloudResourceType);
    return [...new Set(lineItems.map(type))]
      .flatMap((resourceType) => currencyAmounts(lineItems.filter((i) => type(i) === resourceType)).map((a) => ({ resourceType, ...a })))
      .sort((a, b) => a.currency.localeCompare(b.currency) || b.pretaxAmount - a.pretaxAmount);
  }

  private groupByBillingDate(lineItems: BillingLineItemRecord[]) {
    return [...new Set(lineItems.map((i) => toIsoDate(i.billingDate)))].sort()
      .flatMap((billingDate) => currencyAmounts(lineItems.filter((i) => toIsoDate(i.billingDate) === billingDate)).map((a) => ({ billingDate, ...a })));
  }

  private async attachOwnerUsernames(groups: BillingLaunchGroup[]) {
    const ownerUserIds = [...new Set(groups.flatMap((g) => (g.ownerUserId ? [g.ownerUserId] : [])))];
    const users = await Promise.all(ownerUserIds.map((id) => findVisiblePlatformUserById(this.prisma, id)));
    const usernameById = new Map(users.flatMap((u) => (u ? [[u.id, u.username] as const] : [])));
    return groups.map((g) => ({ ...g, ownerUsername: g.ownerUserId ? usernameById.get(g.ownerUserId) ?? null : null }));
  }

  private async groupBillingLineItems(lineItems: BillingLineItemRecord[]): Promise<BillingLaunchGroup[]> {
    const [ledgerResources, instances, jobs] = await Promise.all([
      this.prisma.billingLedgerResource.findMany({ orderBy: { createdAt: 'desc' } }) as unknown as Promise<BillingLedgerResourceRecord[]>,
      this.prisma.rangeInstance.findMany({ orderBy: { createdAt: 'desc' } }) as unknown as Promise<RangeInstanceRecord[]>,
      this.prisma.provisionJob.findMany({ orderBy: { createdAt: 'desc' } }) as unknown as Promise<ProvisionJobRecord[]>,
    ]);
    const ledgerById = new Map(ledgerResources.map((l) => [l.id, l]));
    const instanceById = new Map(instances.map((i) => [i.id, i]));
    const jobById = new Map(jobs.map((j) => [j.id, j]));
    const launchJobsByInstanceId = new Map<string, ProvisionJobRecord[]>();
    for (const job of jobs) {
      if (!isLaunchProvisionJob(job)) continue;
      const list = launchJobsByInstanceId.get(job.rangeInstanceId) ?? [];
      list.push(job);
      launchJobsByInstanceId.set(job.rangeInstanceId, list);
    }
    for (const list of launchJobsByInstanceId.values()) {
      list.sort((a, b) => (b.finishedAt ?? b.startedAt ?? b.createdAt).getTime() - (a.finishedAt ?? a.startedAt ?? a.createdAt).getTime() || b.id.localeCompare(a.id));
    }

    const groups = new Map<string, BillingLaunchGroupBuilder>();
    const unmatchedItems: BillingLineItemRecord[] = [];
    for (const item of lineItems) {
      const ledger = item.matchedLedgerId ? ledgerById.get(item.matchedLedgerId) ?? null : null;
      const instance = ledger?.rangeInstanceId ? instanceById.get(ledger.rangeInstanceId) : null;
      const job = this.resolveLaunchProvisionJob(ledger, jobById, launchJobsByInstanceId);
      if (!ledger || !job || !instance) {
        unmatchedItems.push(item);
        continue;
      }
      const billingDate = toIsoDate(item.billingDate);
      const groupKey = `${job.id}:${item.currency}`;
      const existing = groups.get(groupKey);
      if (existing) {
        existing.items.push(item);
        existing.resourceKeys.add(`${item.cloudResourceType}:${item.cloudResourceId}`);
        existing.billingPeriodStart = existing.billingPeriodStart < billingDate ? existing.billingPeriodStart : billingDate;
        existing.billingPeriodEnd = existing.billingPeriodEnd > billingDate ? existing.billingPeriodEnd : billingDate;
        continue;
      }
      const kind = instance.instanceMode === 'single' ? 'single_launch' : 'range_launch';
      groups.set(groupKey, {
        id: job.id, kind, title: kind === 'single_launch' ? '开启单实例' : '开启编排实例',
        sourceProvisionJobId: job.id, provisionJobStatus: job.status, completedAt: job.finishedAt?.toISOString() ?? null,
        billingPeriodStart: billingDate, billingPeriodEnd: billingDate,
        ownerUserId: ledger.ownerUserId ?? null, ownerUsername: null,
        instance: { id: instance.id, name: instance.name, batchId: instance.singleInstanceBatchId ?? null },
        resourceKeys: new Set([`${item.cloudResourceType}:${item.cloudResourceId}`]),
        pretaxAmount: item.pretaxAmount, currency: item.currency, items: [item],
      });
    }

    for (const amount of currencyAmounts(unmatchedItems)) {
      const items = unmatchedItems.filter((i) => i.currency === amount.currency);
      const billingDates = items.map((i) => toIsoDate(i.billingDate)).sort();
      groups.set(`unmatched:${amount.currency}`, {
        id: 'unmatched', kind: 'unmatched', title: '未关联平台启动的费用', sourceProvisionJobId: null,
        provisionJobStatus: null, completedAt: null, billingPeriodStart: billingDates[0]!, billingPeriodEnd: billingDates[billingDates.length - 1]!,
        ownerUserId: null, ownerUsername: null, instance: null,
        resourceKeys: new Set(items.map((i) => `${i.cloudResourceType}:${i.cloudResourceId}`)),
        pretaxAmount: amount.pretaxAmount, currency: amount.currency, items,
      });
    }

    const allGroups = [...groups.values()];
    return allGroups
      .map(({ resourceKeys, ...g }) => ({
        ...g, ...billingAmountFields(sumExact(g.items)),
        id: allGroups.filter((c) => c.id === g.id).length > 1 ? `${g.id}:${g.currency}` : g.id,
        resourceCount: resourceKeys.size,
      }))
      .sort((a, b) =>
        a.completedAt && b.completedAt
          ? b.completedAt.localeCompare(a.completedAt)
          : a.completedAt
            ? -1
            : b.completedAt
              ? 1
              : b.billingPeriodEnd.localeCompare(a.billingPeriodEnd),
      );
  }

  private resolveLaunchProvisionJob(
    ledger: BillingLedgerResourceRecord | null,
    jobById: Map<string, ProvisionJobRecord>,
    launchJobsByInstanceId: Map<string, ProvisionJobRecord[]>,
  ) {
    if (!ledger) return null;
    const sourceJob = ledger.sourceProvisionJobId ? jobById.get(ledger.sourceProvisionJobId) : null;
    if (isLaunchProvisionJob(sourceJob)) return sourceJob;
    const candidates = ledger.rangeInstanceId ? launchJobsByInstanceId.get(ledger.rangeInstanceId) ?? [] : [];
    return candidates.find((j) => j.status === 'succeeded') ?? candidates[0] ?? null;
  }
}
