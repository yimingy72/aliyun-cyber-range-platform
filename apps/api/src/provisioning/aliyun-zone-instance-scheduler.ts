import { readAliyunCapacity } from './aliyun-capacity-read';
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

type ZoneEvaluation = AttemptedZone & {
  hostInstanceTypes: Record<string, string>;
};

const ALICLOUD_PAGE_SIZE = 100;
const PRICE_READ_CONCURRENCY = 3;
const DEFAULT_FALLBACK_ZONE_EVALUATION_CONCURRENCY = 3;

function readFallbackZoneConcurrency(explicit?: number) {
  if (typeof explicit === 'number' && Number.isSafeInteger(explicit) && explicit >= 1) {
    return Math.min(explicit, 8);
  }
  const configured = Number(process.env.ALIYUN_ZONE_EVALUATION_CONCURRENCY);
  if (Number.isSafeInteger(configured) && configured >= 1) {
    return Math.min(configured, 8);
  }
  return process.env.NODE_ENV === 'test' ? 1 : DEFAULT_FALLBACK_ZONE_EVALUATION_CONCURRENCY;
}

export async function selectZoneAndHostInstanceTypes(input: {
  regionId: string;
  defaultZoneId: string;
  systemDiskCategory?: string;
  hostRequests: HostRequest[];
  account: { accessKeyId: string; accessKeySecret: string };
  fallbackZoneConcurrency?: number;
}): Promise<{
  selectedZoneId: string;
  hostInstanceTypes: Record<string, string>;
  attemptedZones: AttemptedZone[];
}> {
  const priceRequests = new Map<string, Promise<number | null>>();
  let activePriceReads = 0;
  const priceWaiters: Array<() => void> = [];
  const runPriceSlot = async <T>(work: () => Promise<T>): Promise<T> => {
    if (activePriceReads >= PRICE_READ_CONCURRENCY) {
      await new Promise<void>((resolve) => priceWaiters.push(resolve));
    } else {
      activePriceReads += 1;
    }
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
  // Instance type catalog and default-zone stock are independent; fetch both concurrently.
  const [instanceTypes, defaultZoneSaleableIds] = await Promise.all([
    describeInstanceTypes(input),
    describeAvailableInstanceTypeIds({ ...input, zoneId: input.defaultZoneId }),
  ]);
  const x86InstanceTypesById = new Map(
    instanceTypes
      .filter((item) => isX86Architecture(item.architecture))
      .map((item) => [item.instanceTypeId, item]),
  );
  const defaultZoneRequiresPricing = input.hostRequests.some(host => requiresMultiNicInstanceType(host) || host.exactResources);

  const defaultZoneEvaluation = await evaluateZone({
    ...input,
    zoneId: input.defaultZoneId,
    x86InstanceTypesById,
    includePrice: defaultZoneRequiresPricing,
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

  const discoveredZoneIds = await describeZones(input);
  const fallbackZoneIds = discoveredZoneIds.filter((zoneId) => zoneId !== input.defaultZoneId);
  const fallbackEvaluations = await runWithBoundedConcurrency(
    fallbackZoneIds,
    readFallbackZoneConcurrency(input.fallbackZoneConcurrency),
    (zoneId) =>
      evaluateZone({
        ...input,
        zoneId,
        x86InstanceTypesById,
        includePrice: true,
        readPrice,
      }),
  );
  const attemptedZones: AttemptedZone[] = [
    toAttemptedZone(defaultZoneEvaluation),
    ...fallbackEvaluations.map(toAttemptedZone),
  ];

  const selectedZone = [...fallbackEvaluations].sort(compareZoneEvaluations).find((zone) => zone.canCreateAllHosts);
  if (!selectedZone) {
    throw new Error(
      `No feasible ECS zone found in region ${input.regionId}. Attempted zones: ${attemptedZones
        .map((zone) => `${zone.zoneId}${zone.reason ? ` (${zone.reason})` : ''}`)
        .join(', ')}`,
    );
  }

  return {
    selectedZoneId: selectedZone.zoneId,
    hostInstanceTypes: selectedZone.hostInstanceTypes,
    attemptedZones,
  };
}

async function evaluateZone(input: {
  regionId: string;
  zoneId: string;
  systemDiskCategory?: string;
  hostRequests: HostRequest[];
  account: { accessKeyId: string; accessKeySecret: string };
  x86InstanceTypesById: Map<string, InstanceTypeMetadata>;
  includePrice: boolean;
  readPrice: (zoneId: string, instanceTypeId: string) => Promise<number | null>;
  preloadedSaleableInstanceTypeIds?: string[];
}): Promise<ZoneEvaluation> {
  const saleableInstanceTypeIds = new Set(
    input.preloadedSaleableInstanceTypeIds ?? (await describeAvailableInstanceTypeIds(input)),
  );
  if (saleableInstanceTypeIds.size === 0) {
    return {
      zoneId: input.zoneId,
      canCreateAllHosts: false,
      estimatedTotalPrice: null,
      reason: 'No saleable X86 on-demand instance types',
      hostInstanceTypes: {},
    };
  }

  const hostInstanceTypes: Record<string, string> = {};
  let estimatedTotalPrice = 0;
  let hasMissingPrice = false;

  for (const host of input.hostRequests) {
    const candidateInstanceTypes = resolveSaleableHostInstanceTypeCandidates({
      host,
      saleableInstanceTypeIds,
      x86InstanceTypesById: input.x86InstanceTypesById,
    });

    if (candidateInstanceTypes.length === 0) {
      return {
        zoneId: input.zoneId,
        canCreateAllHosts: false,
        estimatedTotalPrice: null,
        reason: host.exactResources
          ? `Host ${host.hostKey} has no exact saleable X86 on-demand match for ${host.cpu} vCPU / ${host.memoryGiB} GiB and ${requiredNetworkInterfaceCount(host)} network interfaces`
          : requiresMultiNicInstanceType(host)
          ? `Host ${host.hostKey} has no saleable X86 on-demand candidate with ${requiredNetworkInterfaceCount(host)} network interfaces`
          : `Host ${host.hostKey} has no saleable X86 on-demand candidate`,
        hostInstanceTypes: {},
      };
    }

    const needsFallbackPricing = host.preferredInstanceTypes.length > 0
      && !candidateInstanceTypes.some(type => host.preferredInstanceTypes.includes(type));
    if (!input.includePrice && !needsFallbackPricing) {
      hostInstanceTypes[host.hostKey] = candidateInstanceTypes[0]!;
      continue;
    }

    let selectedInstanceType: string | null = null;
    let selectedPrice: number | null = null;

    const prices: Array<number | null> = [];
    for (let offset = 0; offset < candidateInstanceTypes.length; offset += PRICE_READ_CONCURRENCY) {
      prices.push(...await Promise.all(candidateInstanceTypes.slice(offset, offset + PRICE_READ_CONCURRENCY)
        .map((instanceTypeId) => input.readPrice(input.zoneId, instanceTypeId))));
    }

    for (const [index, instanceTypeId] of candidateInstanceTypes.entries()) {
      const price = prices[index]!;

      if (price === null) {
        continue;
      }

      if (selectedPrice === null || price < selectedPrice) {
        selectedInstanceType = instanceTypeId;
        selectedPrice = price;
      }
    }

    if (!selectedInstanceType) {
      if (requiresMultiNicInstanceType(host)) {
        return {
          zoneId: input.zoneId,
          canCreateAllHosts: false,
          estimatedTotalPrice: null,
          reason: `Host ${host.hostKey} has no priceable candidate compatible with the selected system disk`,
          hostInstanceTypes: {},
        };
      }

      selectedInstanceType = candidateInstanceTypes[0]!;
      hasMissingPrice = true;
    }

    hostInstanceTypes[host.hostKey] = selectedInstanceType;
    if (selectedPrice === null) {
      hasMissingPrice = true;
      continue;
    }

    estimatedTotalPrice += selectedPrice;
  }

  return {
    zoneId: input.zoneId,
    canCreateAllHosts: true,
    estimatedTotalPrice: input.includePrice ? (hasMissingPrice ? null : estimatedTotalPrice) : null,
    ...(hasMissingPrice ? { reason: 'Missing price data for one or more host candidates' } : {}),
    hostInstanceTypes,
  };
}

function requiredNetworkInterfaceCount(host: HostRequest) {
  return Math.max(1, host.networkInterfaceCount ?? 1);
}

function requiresMultiNicInstanceType(host: HostRequest) {
  return requiredNetworkInterfaceCount(host) > 2;
}

function resolveSaleableHostInstanceTypeCandidates(input: {
  host: HostRequest;
  saleableInstanceTypeIds: Set<string>;
  x86InstanceTypesById: Map<string, InstanceTypeMetadata>;
}) {
  const preferredInstanceTypeIds = new Set(
    input.host.preferredInstanceTypes.map((item) => item.trim()).filter(Boolean),
  );

  if (!input.host.exactResources && requiresMultiNicInstanceType(input.host)) {
    const minimumCpu = input.host.cpu ?? 0;
    const minimumMemoryGiB = input.host.memoryGiB ?? 0;
    const minimumEniQuantity = requiredNetworkInterfaceCount(input.host);

    return [...input.x86InstanceTypesById.values()]
      .filter((instanceType) => input.saleableInstanceTypeIds.has(instanceType.instanceTypeId))
      .filter(
        (instanceType) =>
          !input.host.strictPreferredInstanceTypes || preferredInstanceTypeIds.has(instanceType.instanceTypeId),
      )
      .filter((instanceType) => instanceType.eniQuantity >= minimumEniQuantity)
      .filter((instanceType) => instanceType.cpu >= minimumCpu && instanceType.memoryGiB >= minimumMemoryGiB)
      .sort(
        (left, right) =>
          left.cpu - right.cpu ||
          left.memoryGiB - right.memoryGiB ||
          left.eniQuantity - right.eniQuantity ||
          left.instanceTypeId.localeCompare(right.instanceTypeId),
      )
      .map((instanceType) => instanceType.instanceTypeId);
  }

  if (!input.host.exactResources) {
    const preferred = [...preferredInstanceTypeIds].filter(
      instanceTypeId => input.saleableInstanceTypeIds.has(instanceTypeId) && input.x86InstanceTypesById.has(instanceTypeId),
    );
    if (preferred.length || input.host.strictPreferredInstanceTypes) return preferred;
  }

  const { cpu, memoryGiB } = input.host;
  if (typeof cpu !== 'number' || !Number.isSafeInteger(cpu) || cpu <= 0 ||
    typeof memoryGiB !== 'number' || !Number.isSafeInteger(memoryGiB) || memoryGiB <= 0) return [];
  return [...input.x86InstanceTypesById.values()]
    .filter(type => input.saleableInstanceTypeIds.has(type.instanceTypeId)
      && type.cpu === cpu && type.memoryGiB === memoryGiB && type.eniQuantity >= requiredNetworkInterfaceCount(input.host)
      && (!input.host.strictPreferredInstanceTypes || preferredInstanceTypeIds.has(type.instanceTypeId)))
    .sort((left, right) => left.instanceTypeId.localeCompare(right.instanceTypeId))
    .map(type => type.instanceTypeId);
}

async function describeAvailableInstanceTypeIds(input: {
  regionId: string;
  zoneId: string;
  systemDiskCategory?: string;
  account: { accessKeyId: string; accessKeySecret: string };
}) {
  const payload = await readAliyunCapacity({
    accessKeyId: input.account.accessKeyId,
    accessKeySecret: input.account.accessKeySecret,
    regionId: input.regionId,
    action: 'DescribeAvailableResource',
    parameters: {
      ZoneId: input.zoneId,
      DestinationResource: 'InstanceType',
      ResourceType: 'instance',
      InstanceChargeType: 'PostPaid',
      IoOptimized: 'optimized',
      NetworkCategory: 'vpc',
      ...(input.systemDiskCategory ? { SystemDiskCategory: input.systemDiskCategory } : {}),
    },
  });

  const availableZones = normalizeArray(
    (payload as {
      AvailableZones?: {
        AvailableZone?:
          | {
              AvailableResources?: {
                AvailableResource?:
                  | {
                      Type?: string;
                      SupportedResources?: {
                        SupportedResource?:
                          | {
                              Status?: string;
                              Value?: string;
                            }
                          | Array<{
                              Status?: string;
                              Value?: string;
                            }>;
                      };
                    }
                  | Array<{
                      Type?: string;
                      SupportedResources?: {
                        SupportedResource?:
                          | {
                              Status?: string;
                              Value?: string;
                            }
                          | Array<{
                              Status?: string;
                              Value?: string;
                            }>;
                      };
                    }>;
              };
            }
          | Array<{
              AvailableResources?: {
                AvailableResource?:
                  | {
                      Type?: string;
                      SupportedResources?: {
                        SupportedResource?:
                          | {
                              Status?: string;
                              Value?: string;
                            }
                          | Array<{
                              Status?: string;
                              Value?: string;
                            }>;
                      };
                    }
                  | Array<{
                      Type?: string;
                      SupportedResources?: {
                        SupportedResource?:
                          | {
                              Status?: string;
                              Value?: string;
                            }
                          | Array<{
                              Status?: string;
                              Value?: string;
                            }>;
                      };
                    }>;
              };
            }>;
      };
    })?.AvailableZones?.AvailableZone,
  );

  return [
    ...new Set(
      availableZones.flatMap((zone) =>
        normalizeArray(zone.AvailableResources?.AvailableResource)
          .filter((resource) => resource.Type === 'InstanceType')
          .flatMap((resource) => normalizeArray(resource.SupportedResources?.SupportedResource))
          .filter((resource) => resource.Status === 'Available' && typeof resource.Value === 'string')
          .map((resource) => resource.Value!.trim())
          .filter(Boolean),
      ),
    ),
  ];
}

async function describeZones(input: {
  regionId: string;
  account: { accessKeyId: string; accessKeySecret: string };
}) {
  const payload = await readAliyunCapacity({
    accessKeyId: input.account.accessKeyId,
    accessKeySecret: input.account.accessKeySecret,
    regionId: input.regionId,
    action: 'DescribeZones',
    parameters: {
      Verbose: 'true',
    },
  });

  const zones = normalizeArray(
    (payload as {
      Zones?: {
        Zone?:
          | {
              ZoneId?: string;
              Status?: string;
              AvailableResourceCreation?: string;
            }
          | Array<{
              ZoneId?: string;
              Status?: string;
              AvailableResourceCreation?: string;
            }>;
      };
    })?.Zones?.Zone,
  );

  return zones
    .filter(
      (zone) =>
        typeof zone.ZoneId === 'string' &&
        zone.ZoneId.trim().length > 0 &&
        (zone.Status ?? 'Available') === 'Available' &&
        (zone.AvailableResourceCreation ?? 'Supported') !== 'Unsupported',
    )
    .map((zone) => zone.ZoneId!.trim());
}

async function describeInstanceTypes(input: {
  regionId: string;
  account: { accessKeyId: string; accessKeySecret: string };
}) {
  const items: InstanceTypeMetadata[] = [];
  let nextToken: string | undefined;
  const seenTokens = new Set<string>();

  do {
    const payload = await readAliyunCapacity({
      accessKeyId: input.account.accessKeyId,
      accessKeySecret: input.account.accessKeySecret,
      regionId: input.regionId,
      action: 'DescribeInstanceTypes',
      parameters: {
        MaxResults: String(ALICLOUD_PAGE_SIZE),
        ...(nextToken ? { NextToken: nextToken } : {}),
      },
    });

    const instanceTypes = normalizeArray(
      (payload as {
        TotalCount?: number | string;
        InstanceTypes?: {
          InstanceType?:
            | {
              InstanceTypeId?: string;
              CpuArchitecture?: string;
              CpuCoreCount?: number | string;
              MemorySize?: number | string;
              EniQuantity?: number | string;
            }
            | Array<{
                InstanceTypeId?: string;
                CpuArchitecture?: string;
                CpuCoreCount?: number | string;
                MemorySize?: number | string;
                EniQuantity?: number | string;
              }>;
        };
      })?.InstanceTypes?.InstanceType,
    );

    items.push(
      ...instanceTypes
        .map((item) => {
          const instanceTypeId = item.InstanceTypeId?.trim();
          if (!instanceTypeId) {
            return null;
          }

          return {
            instanceTypeId,
            architecture: item.CpuArchitecture?.trim().toUpperCase() ?? '',
            cpu: toNumber(item.CpuCoreCount),
            memoryGiB: toNumber(item.MemorySize),
            eniQuantity: toNumber(item.EniQuantity),
          };
        })
        .filter((item): item is InstanceTypeMetadata => item !== null),
    );

    const token = (payload as { NextToken?: unknown }).NextToken;
    if (token !== undefined && token !== null && typeof token !== 'string') {
      throw new Error('Invalid ECS instance-type pagination token');
    }
    nextToken = typeof token === 'string' ? token.trim() || undefined : undefined;
    if (nextToken && seenTokens.has(nextToken)) throw new Error('Repeated ECS instance-type pagination token');
    if (nextToken) seenTokens.add(nextToken);
  } while (nextToken);

  return items;
}

async function describeInstanceTypePrice(input: {
  regionId: string;
  zoneId: string;
  instanceTypeId: string;
  systemDiskCategory?: string;
  account: { accessKeyId: string; accessKeySecret: string };
}) {
  let payload: unknown;

  try {
    payload = await readAliyunCapacity({
      accessKeyId: input.account.accessKeyId,
      accessKeySecret: input.account.accessKeySecret,
      regionId: input.regionId,
      action: 'DescribePrice',
      parameters: {
        ZoneId: input.zoneId,
        ResourceType: 'instance',
        InstanceType: input.instanceTypeId,
        InstanceChargeType: 'PostPaid',
        PriceUnit: 'Hour',
        ...(input.systemDiskCategory ? { SystemDiskCategory: input.systemDiskCategory } : {}),
      },
    });
  } catch {
    return null;
  }

  const priceRecord = (payload as {
    PriceInfo?: {
      Price?: {
        TradePrice?: number | string;
        OriginalPrice?: number | string;
      };
    };
  })?.PriceInfo?.Price;

  const tradePrice = toNumber(priceRecord?.TradePrice);
  if (tradePrice > 0) {
    return tradePrice;
  }

  const originalPrice = toNumber(priceRecord?.OriginalPrice);
  return originalPrice > 0 ? originalPrice : null;
}

function compareZoneEvaluations(left: ZoneEvaluation, right: ZoneEvaluation) {
  if (left.canCreateAllHosts !== right.canCreateAllHosts) {
    return left.canCreateAllHosts ? -1 : 1;
  }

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



function isX86Architecture(value: string) {
  return value.toUpperCase().includes('X86');
}

function toNumber(value: number | string | undefined) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  return 0;
}

function normalizeArray<T>(value: T | T[] | null | undefined) {
  if (!value) {
    return [] as T[];
  }

  return Array.isArray(value) ? value : [value];
}
