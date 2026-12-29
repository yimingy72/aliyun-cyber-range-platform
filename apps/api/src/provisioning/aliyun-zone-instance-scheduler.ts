import { readAliyunCapacity, readAllAliyunInstanceTypes } from './aliyun-capacity-read';
import { runWithBoundedConcurrency } from './provision-perf.utils';

type HostRequest = {
  hostKey: string;
  cpu?: number;
  memoryGiB?: number;
  preferredInstanceTypes: string[];
  strictPreferredInstanceTypes?: boolean;
  networkInterfaceCount?: number;
  exactResources?: boolean;
};

type InstanceTypeMetadata = {
  instanceTypeId: string;
  architecture: string;
  cpu: number;
  memoryGiB: number;
  eniQuantity: number;
};
type AttemptedZone = {
  zoneId: string;
  canCreateAllHosts: boolean;
  estimatedTotalPrice: number | null;
  reason?: string;
};
type ZoneEvaluation = AttemptedZone & { hostInstanceTypes: Record<string, string> };
type MaybeArray<T> = T | T[];
type AliyunAccount = {
  accessKeyId: string;
  accessKeySecret: string;
};

const ALICLOUD_PAGE_SIZE = 100;
const PRICE_READ_CONCURRENCY = 3;
const DEFAULT_FALLBACK_ZONE_EVALUATION_CONCURRENCY = 3;

const requiredNetworkInterfaceCount = (host: HostRequest) => Math.max(1, host.networkInterfaceCount ?? 1);
const requiresMultiNicInstanceType = (host: HostRequest) => requiredNetworkInterfaceCount(host) > 2;
const normalizeArray = <T>(value: MaybeArray<T> | null | undefined): T[] => (!value ? [] : Array.isArray(value) ? value : [value]);
const toNumber = (value: number | string | undefined) => {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : 0;
  return Number.isFinite(parsed) ? parsed : 0;
};

function readFallbackZoneConcurrency(explicit?: number): number {
  if (typeof explicit === 'number' && Number.isSafeInteger(explicit) && explicit >= 1) return Math.min(explicit, 8);
  const configured = Number(process.env.ALIYUN_ZONE_EVALUATION_CONCURRENCY);
  if (Number.isSafeInteger(configured) && configured >= 1) return Math.min(configured, 8);
  return process.env.NODE_ENV === 'test' ? 1 : DEFAULT_FALLBACK_ZONE_EVALUATION_CONCURRENCY;
}

export async function selectZoneAndHostInstanceTypes(input: {
  regionId: string;
  defaultZoneId: string;
  systemDiskCategory?: string;
  hostRequests: HostRequest[];
  account: AliyunAccount;
  fallbackZoneConcurrency?: number;
}): Promise<{ selectedZoneId: string; hostInstanceTypes: Record<string, string>; attemptedZones: AttemptedZone[] }> {
  const priceRequests = new Map<string, Promise<number | null>>();
  let activePriceReads = 0;
  const priceWaiters: Array<() => void> = [];
  const runPriceSlot = async <T>(work: () => Promise<T>): Promise<T> => {
    if (activePriceReads >= PRICE_READ_CONCURRENCY) await new Promise<void>((resolve) => priceWaiters.push(resolve));
    else activePriceReads += 1;
    try {
      return await work();
    } finally {
      const next = priceWaiters.shift();
      if (next) next();
      else activePriceReads -= 1;
    }
  };
  const readPrice = (zoneId: string, instanceTypeId: string) => {
    const key = `${zoneId}\u0000${instanceTypeId}\u0000${input.systemDiskCategory ?? ''}`;
    let request = priceRequests.get(key);
    if (!request) {
      request = runPriceSlot(() => describeInstanceTypePrice({ ...input, zoneId, instanceTypeId }));
      priceRequests.set(key, request);
    }
    return request;
  };

  const [instanceTypes, defaultZoneSaleableIds] = await Promise.all([
    describeInstanceTypes(input),
    describeAvailableInstanceTypeIds({ ...input, zoneId: input.defaultZoneId }),
  ]);
  const x86InstanceTypesById = new Map(
    instanceTypes.filter((item) => item.architecture.toUpperCase().includes('X86')).map((item) => [item.instanceTypeId, item]),
  );
  const defaultZoneEvaluation = await evaluateZone({
    ...input,
    zoneId: input.defaultZoneId,
    x86InstanceTypesById,
    includePrice: input.hostRequests.some((host) => requiresMultiNicInstanceType(host) || host.exactResources),
    readPrice,
    preloadedSaleableInstanceTypeIds: defaultZoneSaleableIds,
  });

  if (defaultZoneEvaluation.canCreateAllHosts) {
    return {
      selectedZoneId: defaultZoneEvaluation.zoneId,
      hostInstanceTypes: defaultZoneEvaluation.hostInstanceTypes,
      attemptedZones: [toAttemptedZone(defaultZoneEvaluation)],
    };
  }

  const fallbackZoneIds = (await describeZones(input)).filter((zoneId) => zoneId !== input.defaultZoneId);
  const fallbackEvaluations = await runWithBoundedConcurrency(
    fallbackZoneIds,
    readFallbackZoneConcurrency(input.fallbackZoneConcurrency),
    (zoneId) => evaluateZone({ ...input, zoneId, x86InstanceTypesById, includePrice: true, readPrice }),
  );
  const attemptedZones = [toAttemptedZone(defaultZoneEvaluation), ...fallbackEvaluations.map(toAttemptedZone)];
  const selectedZone = [...fallbackEvaluations].sort(compareZoneEvaluations).find((zone) => zone.canCreateAllHosts);
  if (!selectedZone) {
    const summary = attemptedZones.map((z) => `${z.zoneId}${z.reason ? ` (${z.reason})` : ''}`).join(', ');
    throw new Error(`No feasible ECS zone found in region ${input.regionId}. Attempted zones: ${summary}`);
  }
  return { selectedZoneId: selectedZone.zoneId, hostInstanceTypes: selectedZone.hostInstanceTypes, attemptedZones };
}

async function evaluateZone(input: {
  regionId: string;
  zoneId: string;
  systemDiskCategory?: string;
  hostRequests: HostRequest[];
  account: AliyunAccount;
  x86InstanceTypesById: Map<string, InstanceTypeMetadata>;
  includePrice: boolean;
  readPrice: (zoneId: string, instanceTypeId: string) => Promise<number | null>;
  preloadedSaleableInstanceTypeIds?: string[];
}): Promise<ZoneEvaluation> {
  const fail = (reason: string): ZoneEvaluation => ({ zoneId: input.zoneId, canCreateAllHosts: false, estimatedTotalPrice: null, reason, hostInstanceTypes: {} });
  const saleableInstanceTypeIds = new Set(input.preloadedSaleableInstanceTypeIds ?? (await describeAvailableInstanceTypeIds(input)));
  if (saleableInstanceTypeIds.size === 0) return fail('No saleable X86 on-demand instance types');

  const hostInstanceTypes: Record<string, string> = {};
  let estimatedTotalPrice = 0;
  let hasMissingPrice = false;

  for (const host of input.hostRequests) {
    const candidates = resolveSaleableHostInstanceTypeCandidates({ host, saleableInstanceTypeIds, x86InstanceTypesById: input.x86InstanceTypesById });
    if (!candidates.length) {
      return fail(
        host.exactResources
          ? `Host ${host.hostKey} has no exact saleable X86 on-demand match for ${host.cpu} vCPU / ${host.memoryGiB} GiB and ${requiredNetworkInterfaceCount(host)} network interfaces`
          : requiresMultiNicInstanceType(host)
            ? `Host ${host.hostKey} has no saleable X86 on-demand candidate with ${requiredNetworkInterfaceCount(host)} network interfaces`
            : `Host ${host.hostKey} has no saleable X86 on-demand candidate`,
      );
    }

    const needsFallbackPricing = host.preferredInstanceTypes.length > 0 && !candidates.some((type) => host.preferredInstanceTypes.includes(type));
    if (!input.includePrice && !needsFallbackPricing) {
      hostInstanceTypes[host.hostKey] = candidates[0]!;
      continue;
    }

    const prices: Array<number | null> = [];
    for (let offset = 0; offset < candidates.length; offset += PRICE_READ_CONCURRENCY) {
      prices.push(...(await Promise.all(candidates.slice(offset, offset + PRICE_READ_CONCURRENCY).map((id) => input.readPrice(input.zoneId, id)))));
    }

    let selectedInstanceType: string | null = null;
    let selectedPrice: number | null = null;
    for (const [index, instanceTypeId] of candidates.entries()) {
      const price = prices[index]!;
      if (price !== null && (selectedPrice === null || price < selectedPrice)) {
        selectedInstanceType = instanceTypeId;
        selectedPrice = price;
      }
    }

    if (!selectedInstanceType) {
      if (requiresMultiNicInstanceType(host)) return fail(`Host ${host.hostKey} has no priceable candidate compatible with the selected system disk`);
      selectedInstanceType = candidates[0]!;
      hasMissingPrice = true;
    }
    hostInstanceTypes[host.hostKey] = selectedInstanceType;
    if (selectedPrice === null) hasMissingPrice = true;
    else estimatedTotalPrice += selectedPrice;
  }

  return {
    zoneId: input.zoneId,
    canCreateAllHosts: true,
    estimatedTotalPrice: input.includePrice ? (hasMissingPrice ? null : estimatedTotalPrice) : null,
    ...(hasMissingPrice ? { reason: 'Missing price data for one or more host candidates' } : {}),
    hostInstanceTypes,
  };
}

function resolveSaleableHostInstanceTypeCandidates(input: {
  host: HostRequest;
  saleableInstanceTypeIds: Set<string>;
  x86InstanceTypesById: Map<string, InstanceTypeMetadata>;
}): string[] {
  const { host, saleableInstanceTypeIds, x86InstanceTypesById } = input;
  const preferredIds = new Set(host.preferredInstanceTypes.map((item) => item.trim()).filter(Boolean));

  if (!host.exactResources && requiresMultiNicInstanceType(host)) {
    const minCpu = host.cpu ?? 0;
    const minMemoryGiB = host.memoryGiB ?? 0;
    const minEni = requiredNetworkInterfaceCount(host);
    return [...x86InstanceTypesById.values()]
      .filter((t) =>
        saleableInstanceTypeIds.has(t.instanceTypeId) &&
        (!host.strictPreferredInstanceTypes || preferredIds.has(t.instanceTypeId)) &&
        t.eniQuantity >= minEni && t.cpu >= minCpu && t.memoryGiB >= minMemoryGiB,
      )
      .sort((a, b) => a.cpu - b.cpu || a.memoryGiB - b.memoryGiB || a.eniQuantity - b.eniQuantity || a.instanceTypeId.localeCompare(b.instanceTypeId))
      .map((t) => t.instanceTypeId);
  }

  if (!host.exactResources) {
    const preferred = [...preferredIds].filter((id) => saleableInstanceTypeIds.has(id) && x86InstanceTypesById.has(id));
    if (preferred.length || host.strictPreferredInstanceTypes) return preferred;
  }

  const { cpu, memoryGiB } = host;
  if (typeof cpu !== 'number' || !Number.isSafeInteger(cpu) || cpu <= 0 || typeof memoryGiB !== 'number' || !Number.isSafeInteger(memoryGiB) || memoryGiB <= 0) {
    return [];
  }
  return [...x86InstanceTypesById.values()]
    .filter((t) =>
      saleableInstanceTypeIds.has(t.instanceTypeId) &&
      t.cpu === cpu && t.memoryGiB === memoryGiB && t.eniQuantity >= requiredNetworkInterfaceCount(host) &&
      (!host.strictPreferredInstanceTypes || preferredIds.has(t.instanceTypeId)),
    )
    .sort((a, b) => a.instanceTypeId.localeCompare(b.instanceTypeId))
    .map((t) => t.instanceTypeId);
}

async function describeAvailableInstanceTypeIds(input: {
  regionId: string; zoneId: string; systemDiskCategory?: string; account: AliyunAccount;
}): Promise<string[]> {
  type SupportedResource = {
    Status?: string;
    Value?: string;
  };
  type AvailableResource = {
    Type?: string;
    SupportedResources?: { SupportedResource?: MaybeArray<SupportedResource> };
  };
  type AvailableZone = { AvailableResources?: { AvailableResource?: MaybeArray<AvailableResource> } };
  const payload = await readAliyunCapacity({
    accessKeyId: input.account.accessKeyId, accessKeySecret: input.account.accessKeySecret,
    regionId: input.regionId, action: 'DescribeAvailableResource',
    parameters: {
      ZoneId: input.zoneId, DestinationResource: 'InstanceType', ResourceType: 'instance',
      InstanceChargeType: 'PostPaid', IoOptimized: 'optimized', NetworkCategory: 'vpc',
      ...(input.systemDiskCategory ? { SystemDiskCategory: input.systemDiskCategory } : {}),
    },
  });
  const zones = normalizeArray((payload as { AvailableZones?: { AvailableZone?: MaybeArray<AvailableZone> } })?.AvailableZones?.AvailableZone);
  return [
    ...new Set(
      zones.flatMap((zone) =>
        normalizeArray(zone.AvailableResources?.AvailableResource)
          .filter((r) => r.Type === 'InstanceType')
          .flatMap((r) => normalizeArray(r.SupportedResources?.SupportedResource))
          .filter((r) => r.Status === 'Available' && typeof r.Value === 'string')
          .map((r) => r.Value!.trim())
          .filter(Boolean),
      ),
    ),
  ];
}

async function describeZones(input: { regionId: string; account: AliyunAccount }): Promise<string[]> {
  type ZoneItem = {
    ZoneId?: string;
    Status?: string;
    AvailableResourceCreation?: string;
  };
  const payload = await readAliyunCapacity({
    accessKeyId: input.account.accessKeyId, accessKeySecret: input.account.accessKeySecret,
    regionId: input.regionId, action: 'DescribeZones', parameters: { Verbose: 'true' },
  });
  return normalizeArray((payload as { Zones?: { Zone?: MaybeArray<ZoneItem> } })?.Zones?.Zone)
    .filter(
      (z) =>
        typeof z.ZoneId === 'string' &&
        z.ZoneId.trim().length > 0 &&
        (z.Status ?? 'Available') === 'Available' &&
        (z.AvailableResourceCreation ?? 'Supported') !== 'Unsupported',
    )
    .map((z) => z.ZoneId!.trim());
}

async function describeInstanceTypes(input: { regionId: string; account: AliyunAccount }): Promise<InstanceTypeMetadata[]> {
  const items = await readAllAliyunInstanceTypes({
    accessKeyId: input.account.accessKeyId, accessKeySecret: input.account.accessKeySecret,
    regionId: input.regionId, pageSize: ALICLOUD_PAGE_SIZE,
  });
  return items.flatMap((item) => {
    const instanceTypeId = item.InstanceTypeId?.trim();
    return instanceTypeId
      ? [
          {
            instanceTypeId,
            architecture: item.CpuArchitecture?.trim().toUpperCase() ?? '',
            cpu: toNumber(item.CpuCoreCount),
            memoryGiB: toNumber(item.MemorySize),
            eniQuantity: toNumber(item.EniQuantity),
          },
        ]
      : [];
  });
}

async function describeInstanceTypePrice(input: {
  regionId: string; zoneId: string; instanceTypeId: string; systemDiskCategory?: string; account: AliyunAccount;
}): Promise<number | null> {
  let payload: unknown;
  try {
    payload = await readAliyunCapacity({
      accessKeyId: input.account.accessKeyId, accessKeySecret: input.account.accessKeySecret,
      regionId: input.regionId, action: 'DescribePrice',
      parameters: {
        ZoneId: input.zoneId, ResourceType: 'instance', InstanceType: input.instanceTypeId,
        InstanceChargeType: 'PostPaid', PriceUnit: 'Hour',
        ...(input.systemDiskCategory ? { SystemDiskCategory: input.systemDiskCategory } : {}),
      },
    });
  } catch {
    return null;
  }
  const price = (payload as { PriceInfo?: { Price?: { TradePrice?: number | string; OriginalPrice?: number | string } } })?.PriceInfo?.Price;
  const trade = toNumber(price?.TradePrice);
  if (trade > 0) return trade;
  const original = toNumber(price?.OriginalPrice);
  return original > 0 ? original : null;
}

function compareZoneEvaluations(left: ZoneEvaluation, right: ZoneEvaluation) {
  if (left.canCreateAllHosts !== right.canCreateAllHosts) return left.canCreateAllHosts ? -1 : 1;
  if (left.canCreateAllHosts && right.canCreateAllHosts) {
    return (left.estimatedTotalPrice ?? Number.POSITIVE_INFINITY) - (right.estimatedTotalPrice ?? Number.POSITIVE_INFINITY);
  }
  return left.zoneId.localeCompare(right.zoneId);
}

function toAttemptedZone(zone: ZoneEvaluation): AttemptedZone {
  return {
    zoneId: zone.zoneId,
    canCreateAllHosts: zone.canCreateAllHosts,
    estimatedTotalPrice: zone.estimatedTotalPrice,
    ...(zone.reason ? { reason: zone.reason } : {}),
  };
}
