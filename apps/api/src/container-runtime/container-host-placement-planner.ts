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
  maxRangeNicsPerHost?: number;
}

export interface PlannedHostSlotZonePort {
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
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'ContainerHostPlacementError';
  }
}

export const DEFAULT_CONTAINER_HOST_SYSTEM_RESERVE: ContainerHostSystemReserve = { cpu: 0.25, memoryMb: 512, diskGb: 10 };
export const DEFAULT_MAX_RANGE_NICS_PER_HOST = 20;

const posOr = (val: unknown, fallback: number) => (typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : fallback);
const nodeCpu = (n: OpenStackContainerNodeSpec) => posOr(n.cpuLimit, 0.5);
const nodeMemoryMb = (n: OpenStackContainerNodeSpec) => posOr(n.memoryLimitMb, 256);
const nodeDiskGb = (n: OpenStackContainerNodeSpec) => posOr(n.diskQuotaGb ?? n.storageQuotaGb, 2);

function tierFits(tier: ContainerHostFlavorTier, cpu: number, memoryMb: number, diskGb: number, reserve: ContainerHostSystemReserve): boolean {
  return tier.vcpus + 1e-9 >= cpu + reserve.cpu && tier.memoryMb + 1e-9 >= memoryMb + reserve.memoryMb && tier.diskGb + 1e-9 >= diskGb + reserve.diskGb;
}

function selectSmallestFittingTier(
  sortedTiers: ContainerHostFlavorTier[],
  cpu: number,
  memoryMb: number,
  diskGb: number,
  reserve: ContainerHostSystemReserve,
): ContainerHostFlavorTier | null {
  return sortedTiers.find((tier) => tierFits(tier, cpu, memoryMb, diskGb, reserve)) ?? null;
}

function buildOpenTofuRulesForSlotZone(hostSlotKey: string, zoneKey: string, nodes: OpenStackContainerNodeSpec[]): OpenTofuContainerHostPortInput['security_group_rules'] {
  const rules: OpenTofuContainerHostPortInput['security_group_rules'] = [];
  const seen = new Set<string>();
  for (const node of nodes) {
    for (const rule of node.securityRules ?? []) {
      if (rule.action === 'drop') continue;
      const direction = rule.direction === 'egress' ? 'egress' : 'ingress';
      const protocol = (rule.protocol ?? 'all').toLowerCase();
      const cidr = rule.remoteIpPrefix || '0.0.0.0/0';
      const wildcardProto = protocol === 'all' || protocol === 'any' || protocol === '';
      const portMin = wildcardProto ? undefined : rule.portRangeMin;
      const portMax = wildcardProto ? undefined : rule.portRangeMax;
      const dedupKey = `${direction}|${protocol}|${portMin ?? ''}|${portMax ?? ''}|${cidr}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      rules.push({
        key: `${hostSlotKey}-${zoneKey}-r${rules.length + 1}`.slice(0, 62),
        direction, protocol,
        ...(portMin !== undefined ? { port_range_min: portMin } : {}),
        ...(portMax !== undefined ? { port_range_max: portMax } : {}),
        cidr_block: cidr,
        description: rule.description ?? `Union container rule for ${hostSlotKey}/${zoneKey}`,
      });
    }
  }
  return rules;
}

export function planRangeContainerHostPlacement(input: RangeContainerPlacementInput): RangeContainerPlacementPlan {
  const reserve: ContainerHostSystemReserve = {
    cpu: input.systemReserve?.cpu ?? DEFAULT_CONTAINER_HOST_SYSTEM_RESERVE.cpu,
    memoryMb: input.systemReserve?.memoryMb ?? DEFAULT_CONTAINER_HOST_SYSTEM_RESERVE.memoryMb,
    diskGb: input.systemReserve?.diskGb ?? DEFAULT_CONTAINER_HOST_SYSTEM_RESERVE.diskGb,
  };
  const maxRangeNicsPerHost = input.maxRangeNicsPerHost ?? DEFAULT_MAX_RANGE_NICS_PER_HOST;
  if (!Number.isInteger(maxRangeNicsPerHost) || maxRangeNicsPerHost < 1) {
    throw new ContainerHostPlacementError('INVALID_MAX_NICS', '每台宿主机最大靶场网卡上限（maxRangeNicsPerHost）必须为正整数。');
  }
  if (!Array.isArray(input.flavorTiers) || input.flavorTiers.length === 0) {
    throw new ContainerHostPlacementError('NO_FLAVOR_TIERS', '未配置可用的容器宿主机 Flavor 规格档位，无法规划靶场容器宿主机。');
  }

  const sortedTiers = [...input.flavorTiers].sort(
    (a, b) => a.vcpus - b.vcpus || a.memoryMb - b.memoryMb || a.diskGb - b.diskGb || a.tierKey.localeCompare(b.tierKey),
  );
  const maxTier = sortedTiers[sortedTiers.length - 1]!;
  const maxUsableCpu = Math.max(0, Number((Math.max(...sortedTiers.map((t) => t.vcpus)) - reserve.cpu).toFixed(4)));
  const maxUsableMemoryMb = Math.max(0, Math.floor(Math.max(...sortedTiers.map((t) => t.memoryMb)) - reserve.memoryMb));
  const maxUsableDiskGb = Math.max(0, Math.floor(Math.max(...sortedTiers.map((t) => t.diskGb)) - reserve.diskGb));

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

  for (const node of input.nodes) {
    const trimmedIp = typeof node.fixedIp === 'string' ? node.fixedIp.trim() : '';
    if (!trimmedIp || !isIPv4(trimmedIp)) {
      throw new ContainerHostPlacementError(
        'INVALID_CONTAINER_FIXED_IP',
        `容器节点「${node.nodeKey}」缺少合法的固定 IPv4 地址（当前值：${trimmedIp || '空'}），无法规划 Neutron allowed_address_pairs，已拦截调度。`,
      );
    }
    const [cpu, mem, disk] = [nodeCpu(node), nodeMemoryMb(node), nodeDiskGb(node)];
    if (!sortedTiers.some((tier) => tierFits(tier, cpu, mem, disk, reserve))) {
      const exceeded = [
        ...(cpu > maxUsableCpu + 1e-9 ? [`CPU 配额 ${cpu} 核超出最大可用上限 ${maxUsableCpu} 核`] : []),
        ...(mem > maxUsableMemoryMb + 1e-9 ? [`内存配额 ${mem} MiB 超出最大可用上限 ${maxUsableMemoryMb} MiB`] : []),
        ...(disk > maxUsableDiskGb + 1e-9 ? [`磁盘配额 ${disk} GiB 超出最大可用上限 ${maxUsableDiskGb} GiB`] : []),
      ];
      const detail = exceeded.length > 0 ? exceeded.join('；') : `容器组合规格（${cpu} 核 / ${mem} MiB / ${disk} GiB）在所有可用 Flavor 档位中均无单机满足`;
      throw new ContainerHostPlacementError(
        'SINGLE_CONTAINER_EXCEEDS_MAX_FLAVOR',
        `单个容器节点「${node.nodeKey}」规格超过可用宿主机规格上限（扣除系统预留后单维最高可用 ${maxUsableCpu} 核 / ${maxUsableMemoryMb} MiB / ${maxUsableDiskGb} GiB，最大档位「${maxTier.flavorName}」）：${detail}。请调低容器配额或扩容宿主机 Flavor 档位，已拦截调度。`,
      );
    }
  }

  const totalCpu = input.nodes.reduce((sum, n) => sum + nodeCpu(n), 0);
  const totalMemoryMb = input.nodes.reduce((sum, n) => sum + nodeMemoryMb(n), 0);
  const totalDiskGb = input.nodes.reduce((sum, n) => sum + nodeDiskGb(n), 0);
  const allZones = new Set(input.nodes.map((n) => n.zoneKey));
  const singleHostTier = selectSmallestFittingTier(sortedTiers, totalCpu, totalMemoryMb, totalDiskGb, reserve);
  const splitReasons: Array<'resource_capacity' | 'max_range_nics'> = [
    ...(!singleHostTier ? ['resource_capacity' as const] : []),
    ...(allZones.size > maxRangeNicsPerHost ? ['max_range_nics' as const] : []),
  ];

  interface MutableBin {
    nodes: OpenStackContainerNodeSpec[];
    zones: Set<string>;
    cpu: number;
    memoryMb: number;
    diskGb: number;
  }
  const bins: MutableBin[] = [];

  if (splitReasons.length === 0 && singleHostTier) {
    bins.push({ nodes: [...input.nodes], zones: new Set(allZones), cpu: totalCpu, memoryMb: totalMemoryMb, diskGb: totalDiskGb });
  } else {
    // Deterministic subnet-affinity First-Fit Decreasing bin packing.
    const nodesByZone = new Map<string, OpenStackContainerNodeSpec[]>();
    for (const node of input.nodes) {
      const list = nodesByZone.get(node.zoneKey) ?? [];
      list.push(node);
      nodesByZone.set(node.zoneKey, list);
    }
    const scoreNode = (n: OpenStackContainerNodeSpec) =>
      nodeCpu(n) / Math.max(1, maxUsableCpu) + nodeMemoryMb(n) / Math.max(1, maxUsableMemoryMb) + nodeDiskGb(n) / Math.max(1, maxUsableDiskGb);
    const orderedZoneKeys = [...nodesByZone.keys()].sort((a, b) => {
      const diff = nodesByZone.get(b)!.reduce((s, n) => s + scoreNode(n), 0) - nodesByZone.get(a)!.reduce((s, n) => s + scoreNode(n), 0);
      return Math.abs(diff) > 1e-9 ? diff : a.localeCompare(b);
    });
    const orderedNodes = orderedZoneKeys.flatMap((zKey) =>
      [...nodesByZone.get(zKey)!].sort((a, b) => {
        const diff = scoreNode(b) - scoreNode(a);
        return Math.abs(diff) > 1e-9 ? diff : a.nodeKey.localeCompare(b.nodeKey);
      }),
    );
    const canFitInBin = (bin: MutableBin, node: OpenStackContainerNodeSpec) =>
      (bin.zones.has(node.zoneKey) ? bin.zones.size : bin.zones.size + 1) <= maxRangeNicsPerHost &&
      sortedTiers.some((tier) => tierFits(tier, bin.cpu + nodeCpu(node), bin.memoryMb + nodeMemoryMb(node), bin.diskGb + nodeDiskGb(node), reserve));

    for (const node of orderedNodes) {
      let chosen = bins.find((b) => b.zones.has(node.zoneKey) && canFitInBin(b, node)) ?? bins.find((b) => canFitInBin(b, node));
      if (!chosen) {
        chosen = { nodes: [], zones: new Set<string>(), cpu: 0, memoryMb: 0, diskGb: 0 };
        bins.push(chosen);
      }
      chosen.nodes.push(node);
      chosen.zones.add(node.zoneKey);
      chosen.cpu += nodeCpu(node);
      chosen.memoryMb += nodeMemoryMb(node);
      chosen.diskGb += nodeDiskGb(node);
    }
  }

  const hostSlots: PlannedContainerHostSlot[] = [];
  const openTofuContainerHostPorts: OpenTofuContainerHostPortInput[] = [];
  for (let i = 0; i < bins.length; i += 1) {
    const bin = bins[i]!;
    const hostSlotKey = `host-${i + 1}`;
    const chosenTier = selectSmallestFittingTier(sortedTiers, bin.cpu, bin.memoryMb, bin.diskGb, reserve);
    if (!chosenTier) {
      throw new ContainerHostPlacementError('NO_FITTING_TIER_FOR_BIN', `宿主机槽位 ${hostSlotKey} 无法匹配满足资源需求的 Flavor 档位。`);
    }
    const sortedZoneKeys = [...bin.zones].sort((a, b) => a.localeCompare(b));
    const zonePorts: PlannedHostSlotZonePort[] = [];
    for (const zoneKey of sortedZoneKeys) {
      const slotZoneNodes = bin.nodes.filter((n) => n.zoneKey === zoneKey);
      const allowedIps = [...new Set(slotZoneNodes.map((n) => n.fixedIp.trim()).filter(Boolean))].sort();
      const portKey = `${hostSlotKey}:${zoneKey}`;
      zonePorts.push({ portKey, hostSlotKey, zoneKey, noFixedIp: true, allowedAddressPairs: allowedIps, nodeKeys: slotZoneNodes.map((n) => n.nodeKey) });
      openTofuContainerHostPorts.push({
        key: portKey, host_slot_key: hostSlotKey, zone_key: zoneKey, allowed_address_pairs: allowedIps,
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
