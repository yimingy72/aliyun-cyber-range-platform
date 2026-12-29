import { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { createHash } from 'node:crypto';
import type {
  BillingLedgerResourceRecord,
  BillingLedgerResourceType,
  BillingSourceInstance,
  BillingSourceJob,
  CreateBillingLineItemInput,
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
    const decimal = new BillingDecimal(String(value).trim());
    if (!decimal.isFinite() || decimal.isNegative()) return new BillingDecimal(0);
    return decimal;
  } catch {
    return new BillingDecimal(0);
  }
}

export function billingDayBoundsUtc(billingDate: string): { startAt: Date; endAt: Date } {
  const startAt = new Date(`${billingDate}T00:00:00.000+08:00`);
  const endAt = new Date(startAt.getTime() + 86_400_000);
  return { startAt, endAt };
}

export function sortPricingVersions(
  versions: readonly OpenStackPricingVersionRecord[],
): OpenStackPricingVersionRecord[] {
  return [...versions].sort(
    (a, b) => a.effectiveAt.getTime() - b.effectiveAt.getTime() || a.version - b.version,
  );
}

export function resolvePricingVersionAt(
  at: Date,
  versions: readonly OpenStackPricingVersionRecord[],
): OpenStackPricingVersionRecord | null {
  const sorted = sortPricingVersions(versions);
  let active: OpenStackPricingVersionRecord | null = null;
  for (const candidate of sorted) {
    if (candidate.effectiveAt.getTime() <= at.getTime()) {
      active = candidate;
    } else {
      break;
    }
  }
  return active;
}

export function resolvePricingSegments(
  windowStart: Date,
  windowEnd: Date,
  versions: readonly OpenStackPricingVersionRecord[],
): OpenStackPricingSegment[] {
  if (windowStart.getTime() >= windowEnd.getTime()) return [];
  const sorted = sortPricingVersions(versions);
  const boundaries: Array<{ at: number; version: OpenStackPricingVersionRecord }> = [];
  for (const version of sorted) {
    const ts = version.effectiveAt.getTime();
    if (ts > windowStart.getTime() && ts < windowEnd.getTime()) {
      boundaries.push({ at: ts, version });
    }
  }

  const segments: OpenStackPricingSegment[] = [];
  let cursor = windowStart.getTime();
  let currentVersion = resolvePricingVersionAt(windowStart, sorted);

  for (const boundary of boundaries) {
    if (boundary.at > cursor) {
      segments.push({
        startAt: new Date(cursor),
        endAt: new Date(boundary.at),
        version: currentVersion,
      });
    }
    cursor = boundary.at;
    currentVersion = boundary.version;
  }

  if (cursor < windowEnd.getTime()) {
    segments.push({
      startAt: new Date(cursor),
      endAt: new Date(windowEnd.getTime()),
      version: currentVersion,
    });
  }

  return segments;
}

export function resolveFlavorHourlyPrice(
  version: OpenStackPricingVersionRecord,
  metadata: OpenStackLedgerEstimateMetadata,
): Prisma.Decimal {
  const map = version.flavorPricesJson ?? {};
  const candidates = [metadata.flavorName, metadata.flavorId]
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .filter(Boolean);

  for (const key of candidates) {
    if (Object.prototype.hasOwnProperty.call(map, key)) {
      return toNonNegativeDecimal(map[key]);
    }
    const lowerKey = key.toLowerCase();
    const matchedEntry = Object.entries(map).find(([k]) => k.trim().toLowerCase() === lowerKey);
    if (matchedEntry) {
      return toNonNegativeDecimal(matchedEntry[1]);
    }
  }

  const vcpus = toPositiveNumber(metadata.vcpus) ?? 0;
  const memoryGb = toPositiveNumber(metadata.memoryGb) ?? 0;
  const vcpuRate = toNonNegativeDecimal(version.defaultVcpuHourlyPrice);
  const memRate = toNonNegativeDecimal(version.defaultMemoryGbHourlyPrice);
  return vcpuRate.mul(vcpus).plus(memRate.mul(memoryGb));
}

function intersectStateIntervals(
  startAt: Date,
  endAt: Date,
  stateIntervals?: OpenStackResourceStateInterval[],
): Array<{ startAt: Date; endAt: Date; state: OpenStackComputeRuntimeState }> {
  if (!stateIntervals || stateIntervals.length === 0) {
    return [{ startAt, endAt, state: 'running' }];
  }
  const sorted = [...stateIntervals]
    .filter((interval) => interval.endAt.getTime() > startAt.getTime() && interval.startAt.getTime() < endAt.getTime())
    .sort((a, b) => a.startAt.getTime() - b.startAt.getTime());

  if (sorted.length === 0) {
    return [{ startAt, endAt, state: 'running' }];
  }

  const slices: Array<{ startAt: Date; endAt: Date; state: OpenStackComputeRuntimeState }> = [];
  let cursor = startAt.getTime();
  const limit = endAt.getTime();

  for (const interval of sorted) {
    const segStart = Math.max(cursor, interval.startAt.getTime());
    const segEnd = Math.min(limit, interval.endAt.getTime());
    if (segStart > cursor) {
      slices.push({
        startAt: new Date(cursor),
        endAt: new Date(segStart),
        state: 'running',
      });
    }
    if (segEnd > segStart) {
      slices.push({
        startAt: new Date(segStart),
        endAt: new Date(segEnd),
        state: interval.state,
      });
      cursor = segEnd;
    }
  }

  if (cursor < limit) {
    slices.push({
      startAt: new Date(cursor),
      endAt: new Date(limit),
      state: 'running',
    });
  }

  return slices;
}

function productMetaForResource(type: BillingLedgerResourceType): {
  productCode: string;
  productDetail: string;
  billItemPrefix: string;
} {
  switch (type) {
    case 'ecs':
      return {
        productCode: 'openstack_compute',
        productDetail: 'OpenStack Nova 计算实例',
        billItemPrefix: '云主机内部估算',
      };
    case 'disk':
      return {
        productCode: 'openstack_volume',
        productDetail: 'OpenStack Cinder 块存储',
        billItemPrefix: '云硬盘内部估算',
      };
    case 'eip':
      return {
        productCode: 'openstack_floatingip',
        productDetail: 'OpenStack Neutron 浮动 IP',
        billItemPrefix: '浮动 IP 内部估算',
      };
    case 'oss_bucket':
    case 'image':
    case 'snapshot':
      return {
        productCode: 'openstack_swift',
        productDetail: 'OpenStack Swift/镜像存储',
        billItemPrefix: '对象与镜像存储内部估算',
      };
    case 'container_host':
      return {
        productCode: 'openstack_container_host',
        productDetail: 'OpenStack 容器宿主机池',
        billItemPrefix: '容器宿主机内部估算',
      };
    case 'container_instance':
      return {
        productCode: 'openstack_container',
        productDetail: 'OpenStack 容器实例',
        billItemPrefix: '容器实例内部估算',
      };
    case 'container_reserved_port':
      return {
        productCode: 'openstack_container_port',
        productDetail: 'OpenStack 容器预留端口',
        billItemPrefix: '容器预留端口内部估算',
      };
    default:
      return {
        productCode: 'openstack_resource',
        productDetail: 'OpenStack 资源',
        billItemPrefix: 'OpenStack 资源内部估算',
      };
  }
}

function computeHourlyRateForResource(
  resourceType: BillingLedgerResourceType,
  version: OpenStackPricingVersionRecord,
  metadata: OpenStackLedgerEstimateMetadata,
  state: OpenStackComputeRuntimeState,
): Prisma.Decimal {
  switch (resourceType) {
    case 'ecs': {
      if (state === 'shelved') return new BillingDecimal(0);
      if (state === 'stopped' && !version.chargeComputeWhenStopped) return new BillingDecimal(0);
      return resolveFlavorHourlyPrice(version, metadata);
    }
    case 'disk': {
      const sizeGb = toPositiveNumber(metadata.diskSizeGb) ?? 0;
      return toNonNegativeDecimal(version.cinderGbHourlyPrice).mul(sizeGb);
    }
    case 'eip': {
      return toNonNegativeDecimal(version.floatingIpHourlyPrice);
    }
    case 'oss_bucket':
    case 'image':
    case 'snapshot': {
      const sizeGb = toPositiveNumber(metadata.swiftSizeGb) ?? toPositiveNumber(metadata.diskSizeGb) ?? 0;
      return toNonNegativeDecimal(version.swiftGbMonthlyPrice).div(HOURS_PER_MONTH).mul(sizeGb);
    }
    case 'container_host': {
      return toNonNegativeDecimal(version.containerHostHourlyPrice);
    }
    case 'container_instance': {
      if (state === 'stopped' || state === 'shelved') return new BillingDecimal(0);
      if (version.containerPricingMode === 'quota') {
        const cpu = toPositiveNumber(metadata.containerCpuLimit) ?? toPositiveNumber(metadata.vcpus) ?? 1;
        const memGb = toPositiveNumber(metadata.containerMemoryGb) ?? toPositiveNumber(metadata.memoryGb) ?? 1;
        return toNonNegativeDecimal(version.containerCpuHourlyPrice)
          .mul(cpu)
          .plus(toNonNegativeDecimal(version.containerMemoryGbHourlyPrice).mul(memGb));
      }
      const shareCount = Math.max(1, Math.trunc(toPositiveNumber(metadata.containerHostShareCount) ?? 1));
      return toNonNegativeDecimal(version.containerHostHourlyPrice).div(shareCount);
    }
    case 'container_reserved_port':
    case 'nat_gateway':
    case 'snat_entry':
    case 'dnat_entry':
    case 'snapshot_region':
    case 'unknown':
    default:
      return new BillingDecimal(0);
  }
}

export function extractOpenStackLedgerMetadata(
  ledger: BillingLedgerResourceRecord,
  instance?: BillingSourceInstance | null,
  jobs?: readonly BillingSourceJob[],
): OpenStackLedgerEstimateMetadata {
  const tags =
    ledger.tagsSnapshot && typeof ledger.tagsSnapshot === 'object' && !Array.isArray(ledger.tagsSnapshot)
      ? (ledger.tagsSnapshot as Record<string, unknown>)
      : {};
  const singleCfg =
    instance?.singleInstanceConfig && typeof instance.singleInstanceConfig === 'object'
      ? (instance.singleInstanceConfig as Record<string, unknown>)
      : {};
  const summary =
    instance?.resourceSummary && typeof instance.resourceSummary === 'object'
      ? (instance.resourceSummary as Record<string, unknown>)
      : {};

  const flavorName =
    (typeof tags.FlavorName === 'string' && tags.FlavorName) ||
    (typeof tags.flavorName === 'string' && tags.flavorName) ||
    (typeof singleCfg.instanceType === 'string' && singleCfg.instanceType) ||
    (typeof singleCfg.flavorName === 'string' && singleCfg.flavorName) ||
    null;

  const flavorId =
    (typeof tags.FlavorId === 'string' && tags.FlavorId) ||
    (typeof tags.flavorId === 'string' && tags.flavorId) ||
    (typeof singleCfg.flavorId === 'string' && singleCfg.flavorId) ||
    null;

  const vcpus =
    toPositiveNumber(tags.Vcpus) ??
    toPositiveNumber(tags.vcpus) ??
    toPositiveNumber(singleCfg.cpu) ??
    null;

  const memoryGb =
    toPositiveNumber(tags.MemoryGb) ??
    toPositiveNumber(tags.memoryGb) ??
    toPositiveNumber(singleCfg.memory) ??
    null;

  const diskSizeGb =
    toPositiveNumber(tags.DiskSizeGb) ??
    toPositiveNumber(tags.diskSizeGb) ??
    toPositiveNumber(singleCfg.systemDiskSize) ??
    (ledger.cloudResourceType === 'disk' ? 40 : null);

  const swiftSizeGb =
    toPositiveNumber(tags.SwiftSizeGb) ??
    toPositiveNumber(tags.swiftSizeGb) ??
    toPositiveNumber(tags.SizeGb) ??
    null;

  const containerCpuLimit =
    toPositiveNumber(tags.ContainerCpuLimit) ??
    toPositiveNumber(tags.cpuLimit) ??
    vcpus;

  const containerMemoryGb =
    toPositiveNumber(tags.ContainerMemoryGb) ??
    (toPositiveNumber(tags.memoryLimitMb) ? toPositiveNumber(tags.memoryLimitMb)! / 1024 : null) ??
    memoryGb;

  const containerHostShareCount =
    toPositiveNumber(tags.ContainerHostShareCount) ??
    toPositiveNumber(tags.hostShareCount) ??
    1;

  // Derive compute runtime state intervals from succeeded power/stop/resume jobs when available.
  const stateIntervals: OpenStackResourceStateInterval[] = [];
  if (ledger.cloudResourceType === 'ecs') {
    const rawPowerState =
      (typeof tags.OpenStackRuntimeState === 'string' ? tags.OpenStackRuntimeState : null) ??
      (typeof summary.powerState === 'string' ? summary.powerState : null);

    const powerJobs = (jobs ?? [])
      .filter(
        (job) =>
          job.rangeInstanceId === ledger.rangeInstanceId &&
          job.status === 'succeeded' &&
          (job.jobType === 'economical_stop' || job.jobType === 'resume'),
      )
      .sort(
        (a, b) =>
          (a.finishedAt ?? a.createdAt).getTime() - (b.finishedAt ?? b.createdAt).getTime(),
      );

    if (powerJobs.length > 0) {
      let currentState: OpenStackComputeRuntimeState = 'running';
      let cursor = ledger.billingStartAt;
      for (const job of powerJobs) {
        const ts = job.finishedAt ?? job.createdAt;
        if (ts.getTime() > cursor.getTime()) {
          stateIntervals.push({ startAt: cursor, endAt: ts, state: currentState });
          cursor = ts;
        }
        if (job.jobType === 'economical_stop') {
          const snapshot =
            job.topologySnapshot && typeof job.topologySnapshot === 'object'
              ? (job.topologySnapshot as Record<string, unknown>)
              : {};
          currentState = snapshot.openstackAction === 'shelve' ? 'shelved' : 'stopped';
        } else if (job.jobType === 'resume') {
          currentState = 'running';
        }
      }
      stateIntervals.push({
        startAt: cursor,
        endAt: ledger.releasedAt ?? new Date(8_640_000_000_000_000),
        state: currentState,
      });
    } else if (rawPowerState === 'stopped' || rawPowerState === 'shelved') {
      stateIntervals.push({
        startAt: ledger.billingStartAt,
        endAt: ledger.releasedAt ?? new Date(8_640_000_000_000_000),
        state: rawPowerState,
      });
    }
  } else if (ledger.cloudResourceType === 'container_instance') {
    const rawHistory = Array.isArray(tags.ContainerStateHistory) ? tags.ContainerStateHistory : [];
    const parsedEvents = rawHistory
      .filter(
        (entry): entry is { state: string; at: string } =>
          Boolean(entry) &&
          typeof entry === 'object' &&
          typeof (entry as { state?: unknown }).state === 'string' &&
          typeof (entry as { at?: unknown }).at === 'string',
      )
      .map((entry) => ({
        state: (entry.state === 'stopped' ? 'stopped' : 'running') as OpenStackComputeRuntimeState,
        at: new Date(entry.at),
      }))
      .filter((entry) => !Number.isNaN(entry.at.getTime()))
      .sort((a, b) => a.at.getTime() - b.at.getTime());

    if (parsedEvents.length > 0) {
      let currentState: OpenStackComputeRuntimeState = parsedEvents[0]!.state;
      let cursor = ledger.billingStartAt;
      for (const evt of parsedEvents) {
        if (evt.at.getTime() > cursor.getTime()) {
          stateIntervals.push({ startAt: cursor, endAt: evt.at, state: currentState });
          cursor = evt.at;
        }
        currentState = evt.state;
      }
      stateIntervals.push({
        startAt: cursor,
        endAt: ledger.releasedAt ?? new Date(8_640_000_000_000_000),
        state: currentState,
      });
    } else if (tags.ContainerStatus === 'stopped') {
      stateIntervals.push({
        startAt: ledger.billingStartAt,
        endAt: ledger.releasedAt ?? new Date(8_640_000_000_000_000),
        state: 'stopped',
      });
    }
  }

  return {
    flavorName,
    flavorId,
    vcpus,
    memoryGb,
    diskSizeGb,
    swiftSizeGb,
    containerCpuLimit,
    containerMemoryGb,
    containerHostShareCount,
    ...(stateIntervals.length > 0 ? { stateIntervals } : {}),
  };
}

export function buildOpenStackEstimateFingerprint(input: {
  cloudWorkspaceId: string;
  cloudAccountUid: string;
  billingDate: string;
  ledgerId: string;
  cloudResourceId: string;
  cloudResourceType: BillingLedgerResourceType;
  pricingVersion: number;
  segmentIndex: number;
}): string {
  const canonical = JSON.stringify({
    provider: 'openstack',
    source: OPENSTACK_BILLING_SOURCE,
    workspaceId: input.cloudWorkspaceId,
    accountUid: input.cloudAccountUid,
    billingDate: input.billingDate,
    ledgerId: input.ledgerId,
    resourceId: input.cloudResourceId,
    resourceType: input.cloudResourceType,
    pricingVersion: input.pricingVersion,
    segmentIndex: input.segmentIndex,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function resolveContainerLeaseQuota(
  details: Record<string, unknown> | null | undefined,
): { cpuLimit: number; memoryLimitMb: number } {
  const safe = details && typeof details === 'object' && !Array.isArray(details) ? details : {};
  const deployments = Array.isArray(safe.deployments)
    ? (safe.deployments as Array<Record<string, unknown>>)
    : [];

  if (deployments.length > 0) {
    let hasPerDeploymentCpu = false;
    let hasPerDeploymentMem = false;
    let summedCpu = 0;
    let summedMemMb = 0;

    for (const item of deployments) {
      if (!item || typeof item !== 'object') continue;
      const spec =
        item.spec && typeof item.spec === 'object' && !Array.isArray(item.spec)
          ? (item.spec as Record<string, unknown>)
          : undefined;
      const itemCpu = toPositiveNumber(item.cpuLimit) ?? toPositiveNumber(spec?.cpuLimit);
      const itemMem = toPositiveNumber(item.memoryLimitMb) ?? toPositiveNumber(spec?.memoryLimitMb);
      if (itemCpu !== null) hasPerDeploymentCpu = true;
      if (itemMem !== null) hasPerDeploymentMem = true;
      summedCpu += itemCpu ?? 1;
      summedMemMb += itemMem ?? 512;
    }

    const topCpu = toPositiveNumber(safe.cpuLimit);
    const topMem = toPositiveNumber(safe.memoryLimitMb);
    return {
      cpuLimit: hasPerDeploymentCpu ? summedCpu : (topCpu ?? Math.max(1, summedCpu)),
      memoryLimitMb: hasPerDeploymentMem ? summedMemMb : (topMem ?? Math.max(512, summedMemMb)),
    };
  }

  return {
    cpuLimit: toPositiveNumber(safe.cpuLimit) ?? 1,
    memoryLimitMb: toPositiveNumber(safe.memoryLimitMb) ?? 512,
  };
}

export function estimateOpenStackLedgerDay(input: {
  cloudWorkspaceId: string;
  cloudAccountUid: string;
  syncBatchId: string;
  billingDate: string;
  ledger: BillingLedgerResourceRecord;
  versions: readonly OpenStackPricingVersionRecord[];
  metadata?: OpenStackLedgerEstimateMetadata;
  asOf?: Date;
}): OpenStackDayEstimateResult {
  const { startAt: dayStart, endAt: dayEnd } = billingDayBoundsUtc(input.billingDate);
  const finalized = !input.asOf || input.asOf.getTime() >= dayEnd.getTime();
  const effectiveEndLimit = input.asOf && input.asOf.getTime() < dayEnd.getTime() ? input.asOf : dayEnd;
  const activeStartMs = Math.max(dayStart.getTime(), input.ledger.billingStartAt.getTime());
  const releasedMs = input.ledger.releasedAt ? input.ledger.releasedAt.getTime() : effectiveEndLimit.getTime();
  const activeEndMs = Math.min(effectiveEndLimit.getTime(), releasedMs);

  if (activeStartMs >= activeEndMs) {
    return {
      lineItems: [],
      pricingStatus: input.versions.length > 0 ? 'configured' : 'unconfigured',
      billingSource: OPENSTACK_BILLING_SOURCE,
      unconfiguredSegments: 0,
    };
  }

  const pricingSegments = resolvePricingSegments(
    new Date(activeStartMs),
    new Date(activeEndMs),
    input.versions,
  );
  const metadata = input.metadata ?? {};
  const meta = productMetaForResource(input.ledger.cloudResourceType);
  const expense = billingExpenseScope(input.ledger, meta.productCode);

  const lineItems: CreateBillingLineItemInput[] = [];
  let unconfiguredSegments = 0;

  // Aggregate per pricing version within the day so each version segment produces a clean deterministic line item.
  pricingSegments.forEach((segment, segmentIndex) => {
    if (!segment.version) {
      unconfiguredSegments += 1;
      return;
    }

    const version = segment.version;
    const stateSlices =
      input.ledger.cloudResourceType === 'ecs' || input.ledger.cloudResourceType === 'container_instance'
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
      const hourlyRate = computeHourlyRateForResource(
        input.ledger.cloudResourceType,
        version,
        metadata,
        slice.state,
      );
      const sliceAmount = hourlyRate.mul(hours);
      if (!hourlyRate.isZero()) {
        billedHours = billedHours.plus(hours);
      }
      segmentAmount = segmentAmount.plus(sliceAmount);
      stateBreakdown.push({
        state: slice.state,
        hours: hours.toDecimalPlaces(6, BillingDecimal.ROUND_HALF_UP).toFixed(6),
        hourlyRate: hourlyRate.toDecimalPlaces(6, BillingDecimal.ROUND_HALF_UP).toFixed(6),
        amount: sliceAmount.toDecimalPlaces(6, BillingDecimal.ROUND_HALF_UP).toFixed(6),
      });
    }

    const roundedAmount = segmentAmount.toDecimalPlaces(6, BillingDecimal.ROUND_HALF_UP);
    const fingerprint = buildOpenStackEstimateFingerprint({
      cloudWorkspaceId: input.cloudWorkspaceId,
      cloudAccountUid: input.cloudAccountUid,
      billingDate: input.billingDate,
      ledgerId: input.ledger.id,
      cloudResourceId: input.ledger.cloudResourceId,
      cloudResourceType: input.ledger.cloudResourceType,
      pricingVersion: version.version,
      segmentIndex,
    });

    lineItems.push({
      cloudProvider: 'openstack',
      cloudAccountUid: input.cloudAccountUid,
      syncBatchId: input.syncBatchId,
      sourceFingerprint: fingerprint,
      billCycle: input.billingDate.slice(0, 7),
      billingDate: input.billingDate,
      productCode: meta.productCode,
      productDetail: meta.productDetail,
      billItem: `${meta.billItemPrefix} (v${version.version})`,
      cloudResourceId: input.ledger.cloudResourceId,
      cloudResourceType: input.ledger.cloudResourceType,
      ...billingAmountFields(roundedAmount),
      currency: version.currency || 'CNY',
      billingScope: expense.billingScope,
      ownerUserId: expense.ownerUserId,
      matchedLedgerId: input.ledger.id,
      rawPayload: {
        __platformCloudProvider: 'openstack',
        __platformBillingSource: OPENSTACK_BILLING_SOURCE,
        billingSource: OPENSTACK_BILLING_SOURCE,
        billingSourceLabel: OPENSTACK_BILLING_ESTIMATE_LABEL,
        pricingStatus: 'configured',
        finalized,
        pricingVersion: version.version,
        pricingVersionId: version.id,
        effectiveAt: version.effectiveAt.toISOString(),
        billingDate: input.billingDate,
        regionId: input.ledger.regionId,
        cloudAccountUid: input.cloudAccountUid,
        cloudResourceId: input.ledger.cloudResourceId,
        cloudResourceType: input.ledger.cloudResourceType,
        segmentStartAt: segment.startAt.toISOString(),
        segmentEndAt: segment.endAt.toISOString(),
        totalHours: totalHours.toDecimalPlaces(6, BillingDecimal.ROUND_HALF_UP).toFixed(6),
        billedHours: billedHours.toDecimalPlaces(6, BillingDecimal.ROUND_HALF_UP).toFixed(6),
        chargeComputeWhenStopped: version.chargeComputeWhenStopped,
        containerPricingMode: version.containerPricingMode,
        flavorName: metadata.flavorName ?? null,
        diskSizeGb: metadata.diskSizeGb ?? null,
        stateBreakdown,
        pretaxAmount: roundedAmount.toFixed(),
      },
    });
  });

  const pricingStatus: OpenStackPricingStatus =
    lineItems.length > 0 ? 'configured' : input.versions.length > 0 && unconfiguredSegments === 0 ? 'configured' : 'unconfigured';

  return {
    lineItems,
    pricingStatus,
    billingSource: OPENSTACK_BILLING_SOURCE,
    unconfiguredSegments,
  };
}

export function isOpenStackEstimatePayload(raw: Record<string, unknown> | null | undefined): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  return (
    raw.__platformCloudProvider === 'openstack' &&
    raw.__platformBillingSource === OPENSTACK_BILLING_SOURCE
  );
}
