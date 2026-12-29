import { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { createHash } from 'node:crypto';
import type {
  BillingLedgerResourceRecord, BillingLedgerResourceType, BillingSourceInstance,
  BillingSourceJob, CreateBillingLineItemInput,
} from './admin-record.types';
import { BillingDecimal, billingAmountFields } from './billing-amount';
import { billingExpenseScope } from './billing-expense-scope';

export const OPENSTACK_BILLING_SOURCE = 'internal_estimate' as const;
export const OPENSTACK_BILLING_ESTIMATE_LABEL = '内部估算';
export const OPENSTACK_PRICING_UNCONFIGURED_LABEL = '未配置单价';

export type OpenStackBillingSource = typeof OPENSTACK_BILLING_SOURCE;
export type OpenStackPricingStatus = 'configured' | 'unconfigured';
export type OpenStackContainerPricingMode = 'host_share' | 'quota';
export type OpenStackComputeRuntimeState = 'running' | 'stopped' | 'shelved';

export type OpenStackPricingVersionRecord = {
  id: string;
  cloudWorkspaceId: string;
  version: number;
  effectiveAt: Date;
  createdByUserId: string | null;
  note: string | null;
  currency: string;
  flavorPricesJson: Record<string, string>;
  defaultVcpuHourlyPrice: string;
  defaultMemoryGbHourlyPrice: string;
  cinderGbHourlyPrice: string;
  floatingIpHourlyPrice: string;
  swiftGbMonthlyPrice: string;
  containerPricingMode: OpenStackContainerPricingMode;
  containerCpuHourlyPrice: string;
  containerMemoryGbHourlyPrice: string;
  containerHostHourlyPrice: string;
  chargeComputeWhenStopped: boolean;
  createdAt: Date;
  updatedAt: Date;
};

export type OpenStackResourceStateInterval = {
  startAt: Date;
  endAt: Date;
  state: OpenStackComputeRuntimeState;
};

export type OpenStackLedgerEstimateMetadata = {
  flavorName?: string | null;
  flavorId?: string | null;
  vcpus?: number | null;
  memoryGb?: number | null;
  diskSizeGb?: number | null;
  swiftSizeGb?: number | null;
  containerCpuLimit?: number | null;
  containerMemoryGb?: number | null;
  containerHostShareCount?: number | null;
  stateIntervals?: OpenStackResourceStateInterval[];
};

export type OpenStackPricingSegment = {
  startAt: Date;
  endAt: Date;
  version: OpenStackPricingVersionRecord | null;
};

export type OpenStackDayEstimateResult = {
  lineItems: CreateBillingLineItemInput[];
  pricingStatus: OpenStackPricingStatus;
  billingSource: OpenStackBillingSource;
  unconfiguredSegments: number;
};

const HOUR_MS = 3_600_000;
const HOURS_PER_MONTH = 720;
const FAR_FUTURE = new Date(8_640_000_000_000_000);

const PRODUCT_META_BY_TYPE: Partial<Record<BillingLedgerResourceType, { productCode: string; productDetail: string; billItemPrefix: string }>> = {
  ecs: { productCode: 'openstack_compute', productDetail: 'OpenStack Nova 计算实例', billItemPrefix: '云主机内部估算' },
  disk: { productCode: 'openstack_volume', productDetail: 'OpenStack Cinder 块存储', billItemPrefix: '云硬盘内部估算' },
  eip: { productCode: 'openstack_floatingip', productDetail: 'OpenStack Neutron 浮动 IP', billItemPrefix: '浮动 IP 内部估算' },
  oss_bucket: { productCode: 'openstack_swift', productDetail: 'OpenStack Swift/镜像存储', billItemPrefix: '对象与镜像存储内部估算' },
  image: { productCode: 'openstack_swift', productDetail: 'OpenStack Swift/镜像存储', billItemPrefix: '对象与镜像存储内部估算' },
  snapshot: { productCode: 'openstack_swift', productDetail: 'OpenStack Swift/镜像存储', billItemPrefix: '对象与镜像存储内部估算' },
  container_host: { productCode: 'openstack_container_host', productDetail: 'OpenStack 容器宿主机池', billItemPrefix: '容器宿主机内部估算' },
  container_instance: { productCode: 'openstack_container', productDetail: 'OpenStack 容器实例', billItemPrefix: '容器实例内部估算' },
  container_reserved_port: { productCode: 'openstack_container_port', productDetail: 'OpenStack 容器预留端口', billItemPrefix: '容器预留端口内部估算' },
};
const DEFAULT_PRODUCT_META = { productCode: 'openstack_resource', productDetail: 'OpenStack 资源', billItemPrefix: 'OpenStack 资源内部估算' };

function toPositiveNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function toNonNegativeDecimal(value: unknown): Prisma.Decimal {
  if (value === null || value === undefined || value === '') return new BillingDecimal(0);
  try {
    const d = new BillingDecimal(String(value).trim());
    return d.isFinite() && !d.isNegative() ? d : new BillingDecimal(0);
  } catch {
    return new BillingDecimal(0);
  }
}

export function billingDayBoundsUtc(billingDate: string): { startAt: Date; endAt: Date } {
  const startAt = new Date(`${billingDate}T00:00:00.000+08:00`);
  return { startAt, endAt: new Date(startAt.getTime() + 86_400_000) };
}

export function sortPricingVersions(versions: readonly OpenStackPricingVersionRecord[]): OpenStackPricingVersionRecord[] {
  return [...versions].sort((a, b) => a.effectiveAt.getTime() - b.effectiveAt.getTime() || a.version - b.version);
}

export function resolvePricingVersionAt(at: Date, versions: readonly OpenStackPricingVersionRecord[]): OpenStackPricingVersionRecord | null {
  let active: OpenStackPricingVersionRecord | null = null;
  for (const candidate of sortPricingVersions(versions)) {
    if (candidate.effectiveAt.getTime() <= at.getTime()) active = candidate;
    else break;
  }
  return active;
}

export function resolvePricingSegments(windowStart: Date, windowEnd: Date, versions: readonly OpenStackPricingVersionRecord[]): OpenStackPricingSegment[] {
  if (windowStart.getTime() >= windowEnd.getTime()) return [];
  const sorted = sortPricingVersions(versions);
  const boundaries = sorted
    .map((version) => ({ at: version.effectiveAt.getTime(), version }))
    .filter((b) => b.at > windowStart.getTime() && b.at < windowEnd.getTime());

  const segments: OpenStackPricingSegment[] = [];
  let cursor = windowStart.getTime();
  let currentVersion = resolvePricingVersionAt(windowStart, sorted);
  for (const boundary of boundaries) {
    if (boundary.at > cursor) segments.push({ startAt: new Date(cursor), endAt: new Date(boundary.at), version: currentVersion });
    cursor = boundary.at;
    currentVersion = boundary.version;
  }
  if (cursor < windowEnd.getTime()) segments.push({ startAt: new Date(cursor), endAt: new Date(windowEnd.getTime()), version: currentVersion });
  return segments;
}

export function resolveFlavorHourlyPrice(version: OpenStackPricingVersionRecord, metadata: OpenStackLedgerEstimateMetadata): Prisma.Decimal {
  const map = version.flavorPricesJson ?? {};
  for (const key of [metadata.flavorName, metadata.flavorId].map((v) => (typeof v === 'string' ? v.trim() : '')).filter(Boolean)) {
    if (Object.prototype.hasOwnProperty.call(map, key)) return toNonNegativeDecimal(map[key]);
    const matched = Object.entries(map).find(([k]) => k.trim().toLowerCase() === key.toLowerCase());
    if (matched) return toNonNegativeDecimal(matched[1]);
  }
  return toNonNegativeDecimal(version.defaultVcpuHourlyPrice).mul(toPositiveNumber(metadata.vcpus) ?? 0)
    .plus(toNonNegativeDecimal(version.defaultMemoryGbHourlyPrice).mul(toPositiveNumber(metadata.memoryGb) ?? 0));
}

function intersectStateIntervals(
  startAt: Date, endAt: Date, stateIntervals?: OpenStackResourceStateInterval[],
): Array<{ startAt: Date; endAt: Date; state: OpenStackComputeRuntimeState }> {
  const sorted = (stateIntervals ?? [])
    .filter((i) => i.endAt.getTime() > startAt.getTime() && i.startAt.getTime() < endAt.getTime())
    .sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
  if (!sorted.length) return [{ startAt, endAt, state: 'running' }];

  const slices: Array<{ startAt: Date; endAt: Date; state: OpenStackComputeRuntimeState }> = [];
  let cursor = startAt.getTime();
  const limit = endAt.getTime();
  for (const interval of sorted) {
    const segStart = Math.max(cursor, interval.startAt.getTime());
    const segEnd = Math.min(limit, interval.endAt.getTime());
    if (segStart > cursor) slices.push({ startAt: new Date(cursor), endAt: new Date(segStart), state: 'running' });
    if (segEnd > segStart) {
      slices.push({ startAt: new Date(segStart), endAt: new Date(segEnd), state: interval.state });
      cursor = segEnd;
    }
  }
  if (cursor < limit) slices.push({ startAt: new Date(cursor), endAt: new Date(limit), state: 'running' });
  return slices;
}

function computeHourlyRateForResource(
  resourceType: BillingLedgerResourceType, version: OpenStackPricingVersionRecord,
  metadata: OpenStackLedgerEstimateMetadata, state: OpenStackComputeRuntimeState,
): Prisma.Decimal {
  switch (resourceType) {
    case 'ecs':
      if (state === 'shelved' || (state === 'stopped' && !version.chargeComputeWhenStopped)) return new BillingDecimal(0);
      return resolveFlavorHourlyPrice(version, metadata);
    case 'disk':
      return toNonNegativeDecimal(version.cinderGbHourlyPrice).mul(toPositiveNumber(metadata.diskSizeGb) ?? 0);
    case 'eip':
      return toNonNegativeDecimal(version.floatingIpHourlyPrice);
    case 'oss_bucket':
    case 'image':
    case 'snapshot':
      return toNonNegativeDecimal(version.swiftGbMonthlyPrice).div(HOURS_PER_MONTH).mul(toPositiveNumber(metadata.swiftSizeGb) ?? toPositiveNumber(metadata.diskSizeGb) ?? 0);
    case 'container_host':
      return toNonNegativeDecimal(version.containerHostHourlyPrice);
    case 'container_instance':
      if (state === 'stopped' || state === 'shelved') return new BillingDecimal(0);
      if (version.containerPricingMode === 'quota') {
        const cpu = toPositiveNumber(metadata.containerCpuLimit) ?? toPositiveNumber(metadata.vcpus) ?? 1;
        const memGb = toPositiveNumber(metadata.containerMemoryGb) ?? toPositiveNumber(metadata.memoryGb) ?? 1;
        return toNonNegativeDecimal(version.containerCpuHourlyPrice).mul(cpu).plus(toNonNegativeDecimal(version.containerMemoryGbHourlyPrice).mul(memGb));
      }
      return toNonNegativeDecimal(version.containerHostHourlyPrice).div(Math.max(1, Math.trunc(toPositiveNumber(metadata.containerHostShareCount) ?? 1)));
    default:
      return new BillingDecimal(0);
  }
}

function buildStateIntervalsFromEvents(
  startAt: Date, endAt: Date, initialState: OpenStackComputeRuntimeState,
  events: Array<{ at: Date; nextState: OpenStackComputeRuntimeState }>,
): OpenStackResourceStateInterval[] {
  const intervals: OpenStackResourceStateInterval[] = [];
  let state = initialState;
  let cursor = startAt;
  for (const evt of events) {
    if (evt.at.getTime() > cursor.getTime()) {
      intervals.push({ startAt: cursor, endAt: evt.at, state });
      cursor = evt.at;
    }
    state = evt.nextState;
  }
  intervals.push({ startAt: cursor, endAt, state });
  return intervals;
}

export function extractOpenStackLedgerMetadata(
  ledger: BillingLedgerResourceRecord, instance?: BillingSourceInstance | null, jobs?: readonly BillingSourceJob[],
): OpenStackLedgerEstimateMetadata {
  const asObj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
  const tags = asObj(ledger.tagsSnapshot);
  const singleCfg = asObj(instance?.singleInstanceConfig);
  const summary = asObj(instance?.resourceSummary);
  const pickStr = (...vals: unknown[]) => vals.find((v): v is string => typeof v === 'string' && Boolean(v)) ?? null;

  const vcpus = toPositiveNumber(tags.Vcpus) ?? toPositiveNumber(tags.vcpus) ?? toPositiveNumber(singleCfg.cpu) ?? null;
  const memoryGb = toPositiveNumber(tags.MemoryGb) ?? toPositiveNumber(tags.memoryGb) ?? toPositiveNumber(singleCfg.memory) ?? null;
  const memLimitMb = toPositiveNumber(tags.memoryLimitMb);
  const endBound = ledger.releasedAt ?? FAR_FUTURE;
  let stateIntervals: OpenStackResourceStateInterval[] = [];

  if (ledger.cloudResourceType === 'ecs') {
    const powerJobs = (jobs ?? [])
      .filter((j) => j.rangeInstanceId === ledger.rangeInstanceId && j.status === 'succeeded' && (j.jobType === 'economical_stop' || j.jobType === 'resume'))
      .sort((a, b) => (a.finishedAt ?? a.createdAt).getTime() - (b.finishedAt ?? b.createdAt).getTime());
    if (powerJobs.length > 0) {
      stateIntervals = buildStateIntervalsFromEvents(
        ledger.billingStartAt, endBound, 'running',
        powerJobs.map((j) => ({
          at: j.finishedAt ?? j.createdAt,
          nextState: j.jobType === 'economical_stop' ? (asObj(j.topologySnapshot).openstackAction === 'shelve' ? 'shelved' : 'stopped') : 'running',
        })),
      );
    } else {
      const rawState = pickStr(tags.OpenStackRuntimeState, summary.powerState);
      if (rawState === 'stopped' || rawState === 'shelved') stateIntervals = [{ startAt: ledger.billingStartAt, endAt: endBound, state: rawState }];
    }
  } else if (ledger.cloudResourceType === 'container_instance') {
    const parsedEvents = (Array.isArray(tags.ContainerStateHistory) ? tags.ContainerStateHistory : [])
      .filter((e): e is { state: string; at: string } => Boolean(e && typeof e === 'object' && typeof (e as any).state === 'string' && typeof (e as any).at === 'string'))
      .map((e) => ({ nextState: (e.state === 'stopped' ? 'stopped' : 'running') as OpenStackComputeRuntimeState, at: new Date(e.at) }))
      .filter((e) => !Number.isNaN(e.at.getTime()))
      .sort((a, b) => a.at.getTime() - b.at.getTime());
    if (parsedEvents.length > 0) {
      stateIntervals = buildStateIntervalsFromEvents(ledger.billingStartAt, endBound, parsedEvents[0]!.nextState, parsedEvents);
    } else if (tags.ContainerStatus === 'stopped') {
      stateIntervals = [{ startAt: ledger.billingStartAt, endAt: endBound, state: 'stopped' }];
    }
  }

  return {
    flavorName: pickStr(tags.FlavorName, tags.flavorName, singleCfg.instanceType, singleCfg.flavorName),
    flavorId: pickStr(tags.FlavorId, tags.flavorId, singleCfg.flavorId),
    vcpus, memoryGb,
    diskSizeGb:
      toPositiveNumber(tags.DiskSizeGb) ??
      toPositiveNumber(tags.diskSizeGb) ??
      toPositiveNumber(singleCfg.systemDiskSize) ??
      (ledger.cloudResourceType === 'disk' ? 40 : null),
    swiftSizeGb: toPositiveNumber(tags.SwiftSizeGb) ?? toPositiveNumber(tags.swiftSizeGb) ?? toPositiveNumber(tags.SizeGb) ?? null,
    containerCpuLimit: toPositiveNumber(tags.ContainerCpuLimit) ?? toPositiveNumber(tags.cpuLimit) ?? vcpus,
    containerMemoryGb: toPositiveNumber(tags.ContainerMemoryGb) ?? (memLimitMb ? memLimitMb / 1024 : null) ?? memoryGb,
    containerHostShareCount: toPositiveNumber(tags.ContainerHostShareCount) ?? toPositiveNumber(tags.hostShareCount) ?? 1,
    ...(stateIntervals.length > 0 ? { stateIntervals } : {}),
  };
}

export function buildOpenStackEstimateFingerprint(input: {
  cloudWorkspaceId: string; cloudAccountUid: string; billingDate: string; ledgerId: string;
  cloudResourceId: string; cloudResourceType: BillingLedgerResourceType; pricingVersion: number; segmentIndex: number;
}): string {
  return createHash('sha256')
    .update(JSON.stringify({
      provider: 'openstack', source: OPENSTACK_BILLING_SOURCE, workspaceId: input.cloudWorkspaceId,
      accountUid: input.cloudAccountUid, billingDate: input.billingDate, ledgerId: input.ledgerId,
      resourceId: input.cloudResourceId, resourceType: input.cloudResourceType,
      pricingVersion: input.pricingVersion, segmentIndex: input.segmentIndex,
    }))
    .digest('hex');
}

export function resolveContainerLeaseQuota(details: Record<string, unknown> | null | undefined): { cpuLimit: number; memoryLimitMb: number } {
  const safe = details && typeof details === 'object' && !Array.isArray(details) ? details : {};
  const deployments = Array.isArray(safe.deployments) ? (safe.deployments as Array<Record<string, unknown>>) : [];
  if (deployments.length > 0) {
    let hasPerCpu = false;
    let hasPerMem = false;
    let summedCpu = 0;
    let summedMemMb = 0;
    for (const item of deployments) {
      if (!item || typeof item !== 'object') continue;
      const spec = item.spec && typeof item.spec === 'object' && !Array.isArray(item.spec) ? (item.spec as Record<string, unknown>) : undefined;
      const itemCpu = toPositiveNumber(item.cpuLimit) ?? toPositiveNumber(spec?.cpuLimit);
      const itemMem = toPositiveNumber(item.memoryLimitMb) ?? toPositiveNumber(spec?.memoryLimitMb);
      if (itemCpu !== null) hasPerCpu = true;
      if (itemMem !== null) hasPerMem = true;
      summedCpu += itemCpu ?? 1;
      summedMemMb += itemMem ?? 512;
    }
    return {
      cpuLimit: hasPerCpu ? summedCpu : (toPositiveNumber(safe.cpuLimit) ?? Math.max(1, summedCpu)),
      memoryLimitMb: hasPerMem ? summedMemMb : (toPositiveNumber(safe.memoryLimitMb) ?? Math.max(512, summedMemMb)),
    };
  }
  return { cpuLimit: toPositiveNumber(safe.cpuLimit) ?? 1, memoryLimitMb: toPositiveNumber(safe.memoryLimitMb) ?? 512 };
}

export function estimateOpenStackLedgerDay(input: {
  cloudWorkspaceId: string; cloudAccountUid: string; syncBatchId: string; billingDate: string;
  ledger: BillingLedgerResourceRecord; versions: readonly OpenStackPricingVersionRecord[];
  metadata?: OpenStackLedgerEstimateMetadata; asOf?: Date;
}): OpenStackDayEstimateResult {
  const { startAt: dayStart, endAt: dayEnd } = billingDayBoundsUtc(input.billingDate);
  const finalized = !input.asOf || input.asOf.getTime() >= dayEnd.getTime();
  const effectiveEndLimit = input.asOf && input.asOf.getTime() < dayEnd.getTime() ? input.asOf : dayEnd;
  const activeStartMs = Math.max(dayStart.getTime(), input.ledger.billingStartAt.getTime());
  const activeEndMs = Math.min(effectiveEndLimit.getTime(), input.ledger.releasedAt ? input.ledger.releasedAt.getTime() : effectiveEndLimit.getTime());
  if (activeStartMs >= activeEndMs) {
    return { lineItems: [], pricingStatus: input.versions.length > 0 ? 'configured' : 'unconfigured', billingSource: OPENSTACK_BILLING_SOURCE, unconfiguredSegments: 0 };
  }

  const pricingSegments = resolvePricingSegments(new Date(activeStartMs), new Date(activeEndMs), input.versions);
  const metadata = input.metadata ?? {};
  const meta = PRODUCT_META_BY_TYPE[input.ledger.cloudResourceType] ?? DEFAULT_PRODUCT_META;
  const expense = billingExpenseScope(input.ledger, meta.productCode);
  const lineItems: CreateBillingLineItemInput[] = [];
  let unconfiguredSegments = 0;

  pricingSegments.forEach((segment, segmentIndex) => {
    if (!segment.version) {
      unconfiguredSegments += 1;
      return;
    }
    const version = segment.version;
    const stateSlices = input.ledger.cloudResourceType === 'ecs' || input.ledger.cloudResourceType === 'container_instance'
      ? intersectStateIntervals(segment.startAt, segment.endAt, metadata.stateIntervals)
      : [{ startAt: segment.startAt, endAt: segment.endAt, state: 'running' as const }];

    let segmentAmount = new BillingDecimal(0);
    let billedHours = new BillingDecimal(0);
    let totalHours = new BillingDecimal(0);
    const stateBreakdown: Array<{ state: OpenStackComputeRuntimeState; hours: string; hourlyRate: string; amount: string }> = [];

    for (const slice of stateSlices) {
      const durationMs = slice.endAt.getTime() - slice.startAt.getTime();
      if (durationMs <= 0) continue;
      const hours = new BillingDecimal(durationMs).div(HOUR_MS);
      totalHours = totalHours.plus(hours);
      const hourlyRate = computeHourlyRateForResource(input.ledger.cloudResourceType, version, metadata, slice.state);
      const sliceAmount = hourlyRate.mul(hours);
      if (!hourlyRate.isZero()) billedHours = billedHours.plus(hours);
      segmentAmount = segmentAmount.plus(sliceAmount);
      stateBreakdown.push({
        state: slice.state,
        hours: hours.toDecimalPlaces(6, BillingDecimal.ROUND_HALF_UP).toFixed(6),
        hourlyRate: hourlyRate.toDecimalPlaces(6, BillingDecimal.ROUND_HALF_UP).toFixed(6),
        amount: sliceAmount.toDecimalPlaces(6, BillingDecimal.ROUND_HALF_UP).toFixed(6),
      });
    }

    const roundedAmount = segmentAmount.toDecimalPlaces(6, BillingDecimal.ROUND_HALF_UP);
    lineItems.push({
      cloudProvider: 'openstack', cloudAccountUid: input.cloudAccountUid, syncBatchId: input.syncBatchId,
      sourceFingerprint: buildOpenStackEstimateFingerprint({
        cloudWorkspaceId: input.cloudWorkspaceId, cloudAccountUid: input.cloudAccountUid, billingDate: input.billingDate,
        ledgerId: input.ledger.id, cloudResourceId: input.ledger.cloudResourceId,
        cloudResourceType: input.ledger.cloudResourceType, pricingVersion: version.version, segmentIndex,
      }),
      billCycle: input.billingDate.slice(0, 7), billingDate: input.billingDate,
      productCode: meta.productCode, productDetail: meta.productDetail,
      billItem: `${meta.billItemPrefix} (v${version.version})`,
      cloudResourceId: input.ledger.cloudResourceId, cloudResourceType: input.ledger.cloudResourceType,
      ...billingAmountFields(roundedAmount),
      currency: version.currency || 'CNY', billingScope: expense.billingScope,
      ownerUserId: expense.ownerUserId, matchedLedgerId: input.ledger.id,
      rawPayload: {
        __platformCloudProvider: 'openstack', __platformBillingSource: OPENSTACK_BILLING_SOURCE,
        billingSource: OPENSTACK_BILLING_SOURCE, billingSourceLabel: OPENSTACK_BILLING_ESTIMATE_LABEL,
        pricingStatus: 'configured', finalized, pricingVersion: version.version, pricingVersionId: version.id,
        effectiveAt: version.effectiveAt.toISOString(), billingDate: input.billingDate, regionId: input.ledger.regionId,
        cloudAccountUid: input.cloudAccountUid, cloudResourceId: input.ledger.cloudResourceId,
        cloudResourceType: input.ledger.cloudResourceType, segmentStartAt: segment.startAt.toISOString(),
        segmentEndAt: segment.endAt.toISOString(),
        totalHours: totalHours.toDecimalPlaces(6, BillingDecimal.ROUND_HALF_UP).toFixed(6),
        billedHours: billedHours.toDecimalPlaces(6, BillingDecimal.ROUND_HALF_UP).toFixed(6),
        chargeComputeWhenStopped: version.chargeComputeWhenStopped, containerPricingMode: version.containerPricingMode,
        flavorName: metadata.flavorName ?? null, diskSizeGb: metadata.diskSizeGb ?? null,
        stateBreakdown, pretaxAmount: roundedAmount.toFixed(),
      },
    });
  });

  const pricingStatus: OpenStackPricingStatus =
    lineItems.length > 0 || (input.versions.length > 0 && unconfiguredSegments === 0) ? 'configured' : 'unconfigured';
  return { lineItems, pricingStatus, billingSource: OPENSTACK_BILLING_SOURCE, unconfiguredSegments };
}

export function isOpenStackEstimatePayload(raw: Record<string, unknown> | null | undefined): boolean {
  return Boolean(raw && typeof raw === 'object' && !Array.isArray(raw) && raw.__platformCloudProvider === 'openstack' && raw.__platformBillingSource === OPENSTACK_BILLING_SOURCE);
}
