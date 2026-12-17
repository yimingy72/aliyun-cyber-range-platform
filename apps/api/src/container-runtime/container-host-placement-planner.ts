import { isIPv4 } from 'node:net';
import type { OpenStackContainerNodeSpec } from './container-runtime.types';

export interface ContainerHostFlavorTier {
  tierKey: string;
  flavorId?: string;
  flavorName: string;
  vcpus: number;
  memoryMb: number;
  diskGb: number;
  minWarmCount?: number;
}

export interface ContainerHostSystemReserve {
  cpu: number;
  memoryMb: number;
  diskGb: number;
}

export interface RangeContainerPlacementInput {
  rangeInstanceId: string;
  nodes: OpenStackContainerNodeSpec[];
  flavorTiers: ContainerHostFlavorTier[];
  systemReserve?: Partial<ContainerHostSystemReserve>;
  /**
   * Maximum number of range Neutron data NICs attachable to a single container host VM
   * (derived from num_pcie_ports minus management NIC and PCIe headroom). Defaults to 20.
   */
  maxRangeNicsPerHost?: number;
}

export interface PlannedHostSlotZonePort {
  /** OpenTofu container_host_ports key: `<hostSlotKey>:<zoneKey>` */
  portKey: string;
  hostSlotKey: string;
  zoneKey: string;
  noFixedIp: true;
  allowedAddressPairs: string[];
  nodeKeys: string[];
}

export interface PlannedContainerHostSlot {
  hostSlotKey: string;
  flavorTier: ContainerHostFlavorTier;
  nodes: OpenStackContainerNodeSpec[];
  zoneKeys: string[];
  zonePorts: PlannedHostSlotZonePort[];
  totalContainerCpu: number;
  totalContainerMemoryMb: number;
  totalContainerDiskGb: number;
  requiredHostCpu: number;
  requiredHostMemoryMb: number;
  requiredHostDiskGb: number;
}

export interface OpenTofuContainerHostPortInput {
  key: string;
  host_slot_key: string;
  zone_key: string;
  allowed_address_pairs: string[];
  security_group_rules: Array<{
    key: string;
    direction: string;
    protocol: string;
    port_range_min?: number;
    port_range_max?: number;
    cidr_block: string;
    description?: string;
  }>;
}

export interface RangeContainerPlacementPlan {
  rangeInstanceId: string;
  splitRequired: boolean;
  splitReasons: Array<'resource_capacity' | 'max_range_nics'>;
  systemReserve: ContainerHostSystemReserve;
  maxRangeNicsPerHost: number;
  hostSlots: PlannedContainerHostSlot[];
  openTofuContainerHostPorts: OpenTofuContainerHostPortInput[];
}

export class ContainerHostPlacementError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ContainerHostPlacementError';
    this.code = code;
  }
}

export const DEFAULT_CONTAINER_HOST_SYSTEM_RESERVE: ContainerHostSystemReserve = {
  cpu: 0.25,
  memoryMb: 512,
  diskGb: 10,
};

export const DEFAULT_MAX_RANGE_NICS_PER_HOST = 20;

const DEFAULT_NODE_CPU = 0.5;
const DEFAULT_NODE_MEMORY_MB = 256;
const DEFAULT_NODE_DISK_GB = 2;

function nodeCpu(node: OpenStackContainerNodeSpec): number {
  return typeof node.cpuLimit === 'number' && Number.isFinite(node.cpuLimit) && node.cpuLimit > 0
    ? node.cpuLimit
    : DEFAULT_NODE_CPU;
}

function nodeMemoryMb(node: OpenStackContainerNodeSpec): number {
  return typeof node.memoryLimitMb === 'number' && Number.isFinite(node.memoryLimitMb) && node.memoryLimitMb > 0
    ? node.memoryLimitMb
    : DEFAULT_NODE_MEMORY_MB;
}

function nodeDiskGb(node: OpenStackContainerNodeSpec): number {
  const raw = node.diskQuotaGb ?? node.storageQuotaGb;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_NODE_DISK_GB;
}

function tierFits(
  tier: ContainerHostFlavorTier,
  cpu: number,
  memoryMb: number,
  diskGb: number,
  reserve: ContainerHostSystemReserve,
): boolean {
  return (
    tier.vcpus + 1e-9 >= cpu + reserve.cpu &&
    tier.memoryMb + 1e-9 >= memoryMb + reserve.memoryMb &&
    tier.diskGb + 1e-9 >= diskGb + reserve.diskGb
  );
}

function sortTiersSmallestFirst(tiers: ContainerHostFlavorTier[]): ContainerHostFlavorTier[] {
  return [...tiers].sort((a, b) => {
    if (a.vcpus !== b.vcpus) return a.vcpus - b.vcpus;
    if (a.memoryMb !== b.memoryMb) return a.memoryMb - b.memoryMb;
    if (a.diskGb !== b.diskGb) return a.diskGb - b.diskGb;
    return a.tierKey.localeCompare(b.tierKey);
  });
}

function selectSmallestFittingTier(
  sortedTiers: ContainerHostFlavorTier[],
  cpu: number,
  memoryMb: number,
  diskGb: number,
  reserve: ContainerHostSystemReserve,
): ContainerHostFlavorTier | null {
  for (const tier of sortedTiers) {
    if (tierFits(tier, cpu, memoryMb, diskGb, reserve)) {
      return tier;
    }
  }
  return null;
}

function buildOpenTofuRulesForSlotZone(
  hostSlotKey: string,
  zoneKey: string,
  nodes: OpenStackContainerNodeSpec[],
): OpenTofuContainerHostPortInput['security_group_rules'] {
  const rules: OpenTofuContainerHostPortInput['security_group_rules'] = [];
  const seen = new Set<string>();
  for (const node of nodes) {
    for (const rule of node.securityRules ?? []) {
      if (rule.action === 'drop') continue;
      const direction = rule.direction === 'egress' ? 'egress' : 'ingress';
      const protocol = (rule.protocol ?? 'all').toLowerCase();
      const cidr = rule.remoteIpPrefix || '0.0.0.0/0';
      const portMin = protocol === 'all' || protocol === 'any' || protocol === '' ? undefined : rule.portRangeMin;
      const portMax = protocol === 'all' || protocol === 'any' || protocol === '' ? undefined : rule.portRangeMax;
      const dedupKey = `${direction}|${protocol}|${portMin ?? ''}|${portMax ?? ''}|${cidr}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      rules.push({
        key: `${hostSlotKey}-${zoneKey}-r${rules.length + 1}`.slice(0, 62),
        direction,
        protocol,
        ...(portMin !== undefined ? { port_range_min: portMin } : {}),
        ...(portMax !== undefined ? { port_range_max: portMax } : {}),
        cidr_block: cidr,
        description: rule.description ?? `Union container rule for ${hostSlotKey}/${zoneKey}`,
      });
    }
  }
  return rules;
}

export function planRangeContainerHostPlacement(
  input: RangeContainerPlacementInput,
): RangeContainerPlacementPlan {
  const reserve: ContainerHostSystemReserve = {
    cpu: input.systemReserve?.cpu ?? DEFAULT_CONTAINER_HOST_SYSTEM_RESERVE.cpu,
    memoryMb: input.systemReserve?.memoryMb ?? DEFAULT_CONTAINER_HOST_SYSTEM_RESERVE.memoryMb,
    diskGb: input.systemReserve?.diskGb ?? DEFAULT_CONTAINER_HOST_SYSTEM_RESERVE.diskGb,
  };
  const maxRangeNicsPerHost = input.maxRangeNicsPerHost ?? DEFAULT_MAX_RANGE_NICS_PER_HOST;
  if (!Number.isInteger(maxRangeNicsPerHost) || maxRangeNicsPerHost < 1) {
    throw new ContainerHostPlacementError(
      'INVALID_MAX_NICS',
      '每台宿主机最大靶场网卡上限（maxRangeNicsPerHost）必须为正整数。',
    );
  }
  if (!Array.isArray(input.flavorTiers) || input.flavorTiers.length === 0) {
    throw new ContainerHostPlacementError(
      'NO_FLAVOR_TIERS',
      '未配置可用的容器宿主机 Flavor 规格档位，无法规划靶场容器宿主机。',
    );
  }

  const sortedTiers = sortTiersSmallestFirst(input.flavorTiers);
  // P2: Compute per-dimension maxima across all flavor tiers to support non-monotonic compute/memory-optimized flavors.
  const maxTierCpu = Math.max(...sortedTiers.map((t) => t.vcpus));
  const maxTierMemoryMb = Math.max(...sortedTiers.map((t) => t.memoryMb));
  const maxTierDiskGb = Math.max(...sortedTiers.map((t) => t.diskGb));
  const maxTier = sortedTiers[sortedTiers.length - 1]!;
  const maxUsableCpu = Math.max(0, Number((maxTierCpu - reserve.cpu).toFixed(4)));
  const maxUsableMemoryMb = Math.max(0, Math.floor(maxTierMemoryMb - reserve.memoryMb));
  const maxUsableDiskGb = Math.max(0, Math.floor(maxTierDiskGb - reserve.diskGb));

  if (input.nodes.length === 0) {
    return {
      rangeInstanceId: input.rangeInstanceId,
      splitRequired: false,
      splitReasons: [],
      systemReserve: reserve,
      maxRangeNicsPerHost,
      hostSlots: [],
      openTofuContainerHostPorts: [],
    };
  }

  // 1. Pre-flight fixedIp & oversized single container check (MUST fail before scheduling with clear Chinese message).
  for (const node of input.nodes) {
    const trimmedIp = typeof node.fixedIp === 'string' ? node.fixedIp.trim() : '';
    if (!trimmedIp || !isIPv4(trimmedIp)) {
      throw new ContainerHostPlacementError(
        'INVALID_CONTAINER_FIXED_IP',
        `容器节点「${node.nodeKey}」缺少合法的固定 IPv4 地址（当前值：${trimmedIp || '空'}），无法规划 Neutron allowed_address_pairs，已拦截调度。`,
      );
    }
    const cpu = nodeCpu(node);
    const mem = nodeMemoryMb(node);
    const disk = nodeDiskGb(node);
    const fitsAnyTier = sortedTiers.some((tier) => tierFits(tier, cpu, mem, disk, reserve));
    if (!fitsAnyTier) {
      const exceeded: string[] = [];
      if (cpu > maxUsableCpu + 1e-9) {
        exceeded.push(`CPU 配额 ${cpu} 核超出最大可用上限 ${maxUsableCpu} 核`);
      }
      if (mem > maxUsableMemoryMb + 1e-9) {
        exceeded.push(`内存配额 ${mem} MiB 超出最大可用上限 ${maxUsableMemoryMb} MiB`);
      }
      if (disk > maxUsableDiskGb + 1e-9) {
        exceeded.push(`磁盘配额 ${disk} GiB 超出最大可用上限 ${maxUsableDiskGb} GiB`);
      }
      const detail =
        exceeded.length > 0
          ? exceeded.join('；')
          : `容器组合规格（${cpu} 核 / ${mem} MiB / ${disk} GiB）在所有可用 Flavor 档位中均无单机满足`;
      throw new ContainerHostPlacementError(
        'SINGLE_CONTAINER_EXCEEDS_MAX_FLAVOR',
        `单个容器节点「${node.nodeKey}」规格超过可用宿主机规格上限（扣除系统预留后单维最高可用 ${maxUsableCpu} 核 / ${maxUsableMemoryMb} MiB / ${maxUsableDiskGb} GiB，最大档位「${maxTier.flavorName}」）：${detail}。请调低容器配额或扩容宿主机 Flavor 档位，已拦截调度。`,
      );
    }
  }

  // 2. Check whether all containers fit onto a single host (smallest sufficient Flavor).
  const totalCpu = input.nodes.reduce((sum, n) => sum + nodeCpu(n), 0);
  const totalMemoryMb = input.nodes.reduce((sum, n) => sum + nodeMemoryMb(n), 0);
  const totalDiskGb = input.nodes.reduce((sum, n) => sum + nodeDiskGb(n), 0);
  const allZones = new Set(input.nodes.map((n) => n.zoneKey));

  const singleHostTier = selectSmallestFittingTier(sortedTiers, totalCpu, totalMemoryMb, totalDiskGb, reserve);
  const splitReasons: Array<'resource_capacity' | 'max_range_nics'> = [];
  if (!singleHostTier) splitReasons.push('resource_capacity');
  if (allZones.size > maxRangeNicsPerHost) splitReasons.push('max_range_nics');

  interface MutableBin {
    nodes: OpenStackContainerNodeSpec[];
    zones: Set<string>;
    cpu: number;
    memoryMb: number;
    diskGb: number;
  }

  const bins: MutableBin[] = [];

  if (splitReasons.length === 0 && singleHostTier) {
    bins.push({
      nodes: [...input.nodes],
      zones: new Set(allZones),
      cpu: totalCpu,
      memoryMb: totalMemoryMb,
      diskGb: totalDiskGb,
    });
  } else {
    // 3. Deterministic subnet-affinity First-Fit Decreasing bin packing.
    const nodesByZone = new Map<string, OpenStackContainerNodeSpec[]>();
    for (const node of input.nodes) {
      const list = nodesByZone.get(node.zoneKey) ?? [];
      list.push(node);
      nodesByZone.set(node.zoneKey, list);
    }

    const scoreNode = (n: OpenStackContainerNodeSpec) =>
      nodeCpu(n) / Math.max(1, maxUsableCpu) +
      nodeMemoryMb(n) / Math.max(1, maxUsableMemoryMb) +
      nodeDiskGb(n) / Math.max(1, maxUsableDiskGb);

    const orderedZoneKeys = [...nodesByZone.keys()].sort((a, b) => {
      const scoreA = nodesByZone.get(a)!.reduce((s, n) => s + scoreNode(n), 0);
      const scoreB = nodesByZone.get(b)!.reduce((s, n) => s + scoreNode(n), 0);
      if (Math.abs(scoreB - scoreA) > 1e-9) return scoreB - scoreA;
      return a.localeCompare(b);
    });

    const orderedNodes: OpenStackContainerNodeSpec[] = [];
    for (const zKey of orderedZoneKeys) {
      const zoneNodes = [...nodesByZone.get(zKey)!].sort((a, b) => {
        const diff = scoreNode(b) - scoreNode(a);
        if (Math.abs(diff) > 1e-9) return diff;
        return a.nodeKey.localeCompare(b.nodeKey);
      });
      orderedNodes.push(...zoneNodes);
    }

    const canFitInBin = (bin: MutableBin, node: OpenStackContainerNodeSpec): boolean => {
      const nextZonesCount = bin.zones.has(node.zoneKey) ? bin.zones.size : bin.zones.size + 1;
      if (nextZonesCount > maxRangeNicsPerHost) return false;
      const nextCpu = bin.cpu + nodeCpu(node);
      const nextMem = bin.memoryMb + nodeMemoryMb(node);
      const nextDisk = bin.diskGb + nodeDiskGb(node);
      return sortedTiers.some((tier) => tierFits(tier, nextCpu, nextMem, nextDisk, reserve));
    };

    for (const node of orderedNodes) {
      let chosen = bins.find((bin) => bin.zones.has(node.zoneKey) && canFitInBin(bin, node));
      if (!chosen) {
        chosen = bins.find((bin) => canFitInBin(bin, node));
      }
      if (!chosen) {
        chosen = {
          nodes: [],
          zones: new Set<string>(),
          cpu: 0,
          memoryMb: 0,
          diskGb: 0,
        };
        bins.push(chosen);
      }
      chosen.nodes.push(node);
      chosen.zones.add(node.zoneKey);
      chosen.cpu += nodeCpu(node);
      chosen.memoryMb += nodeMemoryMb(node);
      chosen.diskGb += nodeDiskGb(node);
    }
  }

  // 4. Right-size each host slot to its smallest sufficient Flavor and materialize per-host disjoint zone ports.
  const hostSlots: PlannedContainerHostSlot[] = [];
  const openTofuContainerHostPorts: OpenTofuContainerHostPortInput[] = [];

  for (let i = 0; i < bins.length; i += 1) {
    const bin = bins[i]!;
    const hostSlotKey = `host-${i + 1}`;
    const chosenTier = selectSmallestFittingTier(sortedTiers, bin.cpu, bin.memoryMb, bin.diskGb, reserve);
    if (!chosenTier) {
      throw new ContainerHostPlacementError(
        'NO_FITTING_TIER_FOR_BIN',
        `宿主机槽位 ${hostSlotKey} 无法匹配满足资源需求的 Flavor 档位。`,
      );
    }

    const sortedZoneKeys = [...bin.zones].sort((a, b) => a.localeCompare(b));
    const zonePorts: PlannedHostSlotZonePort[] = [];

    for (const zoneKey of sortedZoneKeys) {
      const slotZoneNodes = bin.nodes.filter((n) => n.zoneKey === zoneKey);
      const allowedIps = [...new Set(slotZoneNodes.map((n) => n.fixedIp.trim()).filter(Boolean))].sort();
      const portKey = `${hostSlotKey}:${zoneKey}`;
      zonePorts.push({
        portKey,
        hostSlotKey,
        zoneKey,
        noFixedIp: true,
        allowedAddressPairs: allowedIps,
        nodeKeys: slotZoneNodes.map((n) => n.nodeKey),
      });
      openTofuContainerHostPorts.push({
        key: portKey,
        host_slot_key: hostSlotKey,
        zone_key: zoneKey,
        allowed_address_pairs: allowedIps,
        security_group_rules: buildOpenTofuRulesForSlotZone(hostSlotKey, zoneKey, slotZoneNodes),
      });
    }

    hostSlots.push({
      hostSlotKey,
      flavorTier: chosenTier,
      nodes: bin.nodes,
      zoneKeys: sortedZoneKeys,
      zonePorts,
      totalContainerCpu: Number(bin.cpu.toFixed(4)),
      totalContainerMemoryMb: Math.round(bin.memoryMb),
      totalContainerDiskGb: Number(bin.diskGb.toFixed(4)),
      requiredHostCpu: Number((bin.cpu + reserve.cpu).toFixed(4)),
      requiredHostMemoryMb: Math.round(bin.memoryMb + reserve.memoryMb),
      requiredHostDiskGb: Number((bin.diskGb + reserve.diskGb).toFixed(4)),
    });
  }

  return {
    rangeInstanceId: input.rangeInstanceId,
    splitRequired: hostSlots.length > 1,
    splitReasons,
    systemReserve: reserve,
    maxRangeNicsPerHost,
    hostSlots,
    openTofuContainerHostPorts,
  };
}
