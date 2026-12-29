import {
  OpenStackClient,
  OpenStackRequestError,
  isOpenStackIdentifier,
  type OpenStackComputeLimits,
  type OpenStackFlavor,
  type OpenStackImage,
  type OpenStackNetworkQuotaDetails,
  type OpenStackQuotaUsage,
  type OpenStackVolumeLimits,
} from '../admin/openstack-client';
import type { ResolvedProvisioningRuntimeConfig } from './provisioning.types';

export type OpenStackNetworkQuotaDemand = {
  router?: number;
  network?: number;
  subnet?: number;
  port?: number;
  floatingip?: number;
  securityGroup?: number;
  securityGroupRule?: number;
};
export type OpenStackVolumeQuotaDemand = {
  volumes?: number;
  gigabytes?: number;
};
export type OpenStackQuotaPreflightClient = Pick<OpenStackClient, 'getNetworkQuotaDetails' | 'getVolumeLimits'>;
export type OpenStackFlavorHostRequest = {
  key: string;
  vcpus?: number;
  memoryGiB?: number;
  systemDiskGiB?: number;
  minimumDiskGiB?: number;
  bootFromVolume?: boolean;
  flavorId?: string;
  flavorName?: string;
};
export type OpenStackSelectedFlavor = {
  flavorId: string;
  flavorName: string;
  vcpus: number;
  ramMiB: number;
  diskGiB: number;
  bootFromVolume?: boolean;
};
export type OpenStackImageAvailability = {
  imageId: string;
  name: string;
  minimumSystemDiskSize: number;
  isWindows: boolean;
  image: OpenStackImage;
};
export type OpenStackFlavorSchedulerClient = Pick<OpenStackClient, 'listFlavors' | 'getComputeLimits'> & Partial<Pick<OpenStackClient, 'hasService'>>;
export type OpenStackImageLookupClient = Pick<OpenStackClient, 'getImage'>;

const ceilPositive = (value: number | undefined): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.ceil(value) : undefined;

export async function probeOpenStackCinderAvailability(
  client: Partial<Pick<OpenStackClient, 'hasService'>> | null | undefined,
  regionId?: string,
): Promise<boolean | undefined> {
  if (!client || typeof client.hasService !== 'function') return undefined;
  return client.hasService('volumev3', regionId).catch(() => false);
}

export function shouldBootOpenStackHostFromVolume(input: {
  configuredBootFromVolume?: boolean; cinderAvailable?: boolean;
  flavorDiskGiB: number; systemDiskGiB?: number; minimumDiskGiB?: number;
}): boolean {
  if (input.configuredBootFromVolume === true) return true;
  const flavorDisk = Number.isFinite(input.flavorDiskGiB) ? input.flavorDiskGiB : 0;
  const requestedDisk = ceilPositive(input.systemDiskGiB);
  const minimumDisk = ceilPositive(input.minimumDiskGiB);
  const needsVolumeBoot =
    flavorDisk === 0 || (requestedDisk !== undefined && requestedDisk !== flavorDisk) || (minimumDisk !== undefined && flavorDisk < minimumDisk);
  if (!needsVolumeBoot) return false;
  return input.cinderAvailable === true || (input.cinderAvailable === undefined && input.configuredBootFromVolume !== false);
}

export function createOpenStackClientForProvisioning(account: ResolvedProvisioningRuntimeConfig): OpenStackClient {
  if (account.provider !== 'openstack') throw new Error('当前执行上下文不是 OpenStack 云账号。');
  if (!account.providerConfig) throw new Error('OpenStack 云账号缺少 providerConfig 端点配置，无法执行编排调度。');
  if (!account.accessKeyId?.trim() || !account.accessKeySecret) throw new Error('OpenStack 云账号凭据不完整，请重新核验云账号配置。');
  return new OpenStackClient({
    ...account.providerConfig,
    accessKeyId: account.accessKeyId,
    accessKeySecret: account.accessKeySecret,
    regionId: account.defaultRegion,
  });
}

function isWindowsImageMetadata(image: OpenStackImage): boolean {
  return [image.osType, image.osDistro, image.name, image.properties?.os_type, image.properties?.os_distro]
    .some((value) => typeof value === 'string' && /windows/i.test(value));
}

function formatOpenStackError(operation: string, error: unknown): Error {
  if (error instanceof OpenStackRequestError) {
    return new Error(`OpenStack ${operation}失败（${error.code}），请检查账号凭据、项目权限或区域配置。`);
  }
  return error instanceof Error ? error : new Error(`OpenStack ${operation}失败。`);
}

function assertQuotaHeadroom(prefix: string, unit: string, needed: number, used: number, max: number, usedSuffix = ''): void {
  if (needed <= 0 || max < 0) return;
  const remaining = Math.max(0, max - used);
  if (remaining < needed) {
    throw new Error(`${prefix}配额不足：本次需要 ${needed} ${unit}，当前剩余 ${remaining} ${unit}（已用 ${used}/${max}${usedSuffix}）。`);
  }
}

function assertComputeQuotaSufficient(limits: OpenStackComputeLimits, selectedFlavors: OpenStackSelectedFlavor[]): void {
  assertQuotaHeadroom('OpenStack 项目实例', '台', selectedFlavors.length, limits.totalInstancesUsed, limits.maxTotalInstances);
  assertQuotaHeadroom('OpenStack 项目 vCPU ', '核', selectedFlavors.reduce((s, f) => s + f.vcpus, 0), limits.totalCoresUsed, limits.maxTotalCores);
  assertQuotaHeadroom('OpenStack 项目内存', 'MiB', selectedFlavors.reduce((s, f) => s + f.ramMiB, 0), limits.totalRAMUsed, limits.maxTotalRAMSize, ' MiB');
}

function chooseFlavorForHost(
  host: OpenStackFlavorHostRequest,
  enabledFlavors: OpenStackFlavor[],
  regionId: string,
  cinderAvailable?: boolean,
): { flavor: OpenStackFlavor; bootFromVolume: boolean } {
  const configuredBootFromVolume = host.bootFromVolume;
  const requestedDiskGiB = ceilPositive(host.systemDiskGiB) ?? 0;
  const minimumDiskGiB = ceilPositive(host.minimumDiskGiB) ?? 0;
  const requiredLocalDiskGiB = Math.max(requestedDiskGiB, minimumDiskGiB);
  const canAutoBootFromVolume =
    configuredBootFromVolume === true || cinderAvailable === true || (cinderAvailable === undefined && configuredBootFromVolume !== false);

  const explicitId = host.flavorId?.trim();
  const explicitName = host.flavorName?.trim();
  if (explicitId || explicitName) {
    const matched = enabledFlavors.find(
      (f) => (explicitId && f.id === explicitId) || (explicitName && (f.name === explicitName || f.id === explicitName)),
    );
    if (!matched) throw new Error(`主机 ${host.key} 指定的 OpenStack Flavor「${explicitName || explicitId}」在区域 ${regionId} 不存在或已禁用。`);
    const bootFromVolume = shouldBootOpenStackHostFromVolume({
      configuredBootFromVolume, cinderAvailable, flavorDiskGiB: matched.disk,
      systemDiskGiB: requestedDiskGiB || undefined, minimumDiskGiB: minimumDiskGiB || undefined,
    });
    if (!bootFromVolume && matched.disk > 0 && requiredLocalDiskGiB > 0 && matched.disk < requiredLocalDiskGiB) {
      throw new Error(`主机 ${host.key} 指定的 OpenStack Flavor「${matched.name}」本地根盘（${matched.disk} GiB）小于所需系统盘（${requiredLocalDiskGiB} GiB），请启用从卷启动或选择更大规格。`);
    }
    return { flavor: matched, bootFromVolume };
  }

  const reqVcpus = host.vcpus ?? 2;
  const reqMemoryGiB = host.memoryGiB ?? 4;
  if (!Number.isFinite(reqVcpus) || reqVcpus <= 0 || !Number.isFinite(reqMemoryGiB) || reqMemoryGiB <= 0) {
    throw new Error(`主机 ${host.key} 请求的 CPU/内存规格无效（vcpus=${reqVcpus}, memoryGiB=${reqMemoryGiB}）。`);
  }
  const reqRamMiB = Math.round(reqMemoryGiB * 1024);
  const candidates = enabledFlavors.filter(
    (f) => f.vcpus >= reqVcpus && f.ram >= reqRamMiB && (canAutoBootFromVolume || !requiredLocalDiskGiB || !f.disk || f.disk >= requiredLocalDiskGiB),
  );
  if (!candidates.length) {
    const diskText = !canAutoBootFromVolume && requiredLocalDiskGiB > 0 ? ` / ${requiredLocalDiskGiB} GiB 本地根盘` : '';
    throw new Error(`OpenStack 区域 ${regionId} 未找到满足主机 ${host.key}（${reqVcpus} vCPU / ${reqMemoryGiB} GiB 内存${diskText}）的可用 Flavor。`);
  }

  candidates.sort((a, b) => {
    const exactDiff = (a.vcpus === reqVcpus && a.ram === reqRamMiB ? 0 : 1) - (b.vcpus === reqVcpus && b.ram === reqRamMiB ? 0 : 1);
    if (exactDiff) return exactDiff;
    const vcpuDiff = a.vcpus - b.vcpus;
    if (vcpuDiff) return vcpuDiff;
    const ramDiff = a.ram - b.ram;
    if (ramDiff) return ramDiff;
    if (configuredBootFromVolume !== true && requiredLocalDiskGiB > 0) {
      if (requestedDiskGiB > 0) {
        const diskExact = (a.disk === requestedDiskGiB ? 0 : 1) - (b.disk === requestedDiskGiB ? 0 : 1);
        if (diskExact) return diskExact;
      }
      if (!canAutoBootFromVolume) {
        const diskOver = (a.disk > 0 ? Math.max(0, a.disk - requiredLocalDiskGiB) : 0) - (b.disk > 0 ? Math.max(0, b.disk - requiredLocalDiskGiB) : 0);
        if (diskOver) return diskOver;
      }
    }
    return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
  });

  const chosen = candidates[0]!;
  return {
    flavor: chosen,
    bootFromVolume: shouldBootOpenStackHostFromVolume({
      configuredBootFromVolume, cinderAvailable, flavorDiskGiB: chosen.disk,
      systemDiskGiB: requestedDiskGiB || undefined, minimumDiskGiB: minimumDiskGiB || undefined,
    }),
  };
}

export async function selectOpenStackHostFlavors(
  account: ResolvedProvisioningRuntimeConfig,
  hosts: OpenStackFlavorHostRequest[],
  options: { client?: OpenStackFlavorSchedulerClient; cinderAvailable?: boolean } = {},
): Promise<Record<string, OpenStackSelectedFlavor>> {
  if (!hosts.length) return {};
  const client = options.client ?? createOpenStackClientForProvisioning(account);
  const regionId = account.defaultRegion;
  let flavors: OpenStackFlavor[];
  let limits: OpenStackComputeLimits;
  let cinderAvailable: boolean | undefined;
  try {
    [flavors, limits, cinderAvailable] = await Promise.all([
      client.listFlavors(regionId),
      client.getComputeLimits(regionId),
      options.cinderAvailable !== undefined ? Promise.resolve(options.cinderAvailable) : probeOpenStackCinderAvailability(client, regionId),
    ]);
  } catch (error) {
    throw formatOpenStackError('Flavor 与配额查询', error);
  }
  const enabledFlavors = flavors.filter((f) => f && f.disabled !== true);
  if (!enabledFlavors.length) throw new Error(`OpenStack 区域 ${regionId} 没有可用的 Flavor 规格。`);

  const selected: Record<string, OpenStackSelectedFlavor> = Object.create(null);
  const selectedList: OpenStackSelectedFlavor[] = [];
  for (const host of hosts) {
    const resolvedHost = { ...host, bootFromVolume: host.bootFromVolume !== undefined ? host.bootFromVolume : account.providerConfig?.bootFromVolume };
    const { flavor, bootFromVolume } = chooseFlavorForHost(resolvedHost, enabledFlavors, regionId, cinderAvailable);
    const entry: OpenStackSelectedFlavor = {
      flavorId: flavor.id, flavorName: flavor.name, vcpus: flavor.vcpus, ramMiB: flavor.ram, diskGiB: flavor.disk, bootFromVolume,
    };
    selected[host.key] = entry;
    selectedList.push(entry);
  }
  assertComputeQuotaSufficient(limits, selectedList);
  return selected;
}

export async function assertOpenStackImagesAvailable(
  account: ResolvedProvisioningRuntimeConfig,
  imageIds: string[],
  options: { client?: OpenStackImageLookupClient } = {},
): Promise<Record<string, OpenStackImageAvailability>> {
  const uniqueIds = [...new Set(imageIds.map((id) => id.trim()).filter(Boolean))];
  if (!uniqueIds.length) return {};
  const client = options.client ?? createOpenStackClientForProvisioning(account);
  const regionId = account.defaultRegion;
  const result: Record<string, OpenStackImageAvailability> = Object.create(null);

  for (const imageId of uniqueIds) {
    if (!isOpenStackIdentifier(imageId)) throw new Error(`OpenStack 镜像 ID 格式无效：${imageId}。`);
    let image: OpenStackImage | null;
    try {
      image = await client.getImage(imageId, regionId);
    } catch (error) {
      throw formatOpenStackError('镜像查询', error);
    }
    if (!image) throw new Error(`OpenStack 区域 ${regionId} 中未找到镜像 ${imageId}。`);
    if (image.status.toLowerCase() !== 'active') {
      throw new Error(`OpenStack 镜像「${image.name || imageId}」当前状态为 ${image.status}，暂不可用于创建实例。`);
    }
    result[imageId] = {
      imageId: image.id, name: image.name,
      minimumSystemDiskSize: ceilPositive(image.minDisk) ?? 0,
      isWindows: isWindowsImageMetadata(image),
      image,
    };
  }
  return result;
}

function assertSingleNetworkQuota(label: string, needed: number | undefined, usage: OpenStackQuotaUsage | undefined): void {
  if (!needed || needed <= 0 || !usage || usage.limit < 0) return;
  const remaining = Math.max(0, usage.limit - usage.used - usage.reserved);
  if (remaining < needed) {
    const reservedText = usage.reserved > 0 ? `，预留 ${usage.reserved}` : '';
    throw new Error(`OpenStack Neutron ${label}配额不足：本次需要 ${needed} 个，当前剩余 ${remaining} 个（已用 ${usage.used}${reservedText}/上限 ${usage.limit}）。`);
  }
}

export function assertNetworkQuotaSufficient(quotas: OpenStackNetworkQuotaDetails, demand: OpenStackNetworkQuotaDemand): void {
  assertSingleNetworkQuota('路由器（router）', demand.router, quotas.router);
  assertSingleNetworkQuota('网络（network）', demand.network, quotas.network);
  assertSingleNetworkQuota('子网（subnet）', demand.subnet, quotas.subnet);
  assertSingleNetworkQuota('端口（port）', demand.port, quotas.port);
  assertSingleNetworkQuota('浮动 IP（floatingip）', demand.floatingip, quotas.floatingip);
  assertSingleNetworkQuota('安全组（security_group）', demand.securityGroup, quotas.securityGroup);
  assertSingleNetworkQuota('安全组规则（security_group_rule）', demand.securityGroupRule, quotas.securityGroupRule);
}

export function assertVolumeQuotaSufficient(limits: OpenStackVolumeLimits, demand: OpenStackVolumeQuotaDemand): void {
  assertQuotaHeadroom('OpenStack Cinder 卷数量（volumes）', '块', demand.volumes ?? 0, limits.totalVolumesUsed, limits.maxTotalVolumes);
  assertQuotaHeadroom('OpenStack Cinder 卷容量（gigabytes）', 'GiB', demand.gigabytes ?? 0, limits.totalGigabytesUsed, limits.maxTotalVolumeGigabytes, ' GiB');
}

export async function assertOpenStackNetworkAndVolumeQuotas(
  account: ResolvedProvisioningRuntimeConfig,
  demand: { network?: OpenStackNetworkQuotaDemand; volume?: OpenStackVolumeQuotaDemand },
  options: { client?: Partial<OpenStackQuotaPreflightClient> } = {},
): Promise<void> {
  const needsNetwork = Boolean(demand.network && Object.values(demand.network).some((c) => typeof c === 'number' && c > 0));
  const needsVolume = Boolean(demand.volume && ((demand.volume.volumes ?? 0) > 0 || (demand.volume.gigabytes ?? 0) > 0));
  if (!needsNetwork && !needsVolume) return;

  const client =
    options.client &&
    (!needsNetwork || typeof options.client.getNetworkQuotaDetails === 'function') &&
    (!needsVolume || typeof options.client.getVolumeLimits === 'function')
      ? (options.client as OpenStackQuotaPreflightClient)
      : createOpenStackClientForProvisioning(account);
  const regionId = account.defaultRegion;

  const [networkQuotas, volumeLimits] = await Promise.all([
    needsNetwork ? client.getNetworkQuotaDetails(regionId).catch((e) => { throw formatOpenStackError('Neutron 网络配额查询', e); }) : Promise.resolve(null),
    needsVolume ? client.getVolumeLimits(regionId).catch((e) => { throw formatOpenStackError('Cinder 存储配额查询', e); }) : Promise.resolve(null),
  ]);
  if (networkQuotas && demand.network) assertNetworkQuotaSufficient(networkQuotas, demand.network);
  if (volumeLimits && demand.volume) assertVolumeQuotaSufficient(volumeLimits, demand.volume);
}

export function estimateOpenStackRangeQuotaDemand(rendered: {
  network_zones: Array<{ key: string; enable_snat?: boolean; no_gateway?: boolean }>;
  non_snat_zone_mode?: string;
  hosts: Array<{ key: string; boot_from_volume?: boolean; system_disk_size?: number; data_disks?: Array<{ size: number }> }>;
  network_interfaces: Array<{ key: string; host_key: string; device_index: number; port_security_enabled?: boolean }>;
  reserved_ports?: Array<{ key: string }>;
  security_group_rules: Array<{ host_key: string; device_index?: number | null; nic_key?: string; direction: string; action?: string }>;
  default_egress_allow_all?: boolean;
  eips: Array<{ key: string }>;
  dnat_entries: Array<{ key: string }>;
}): { network: OpenStackNetworkQuotaDemand; volume: OpenStackVolumeQuotaDemand } {
  const snatZones = rendered.network_zones.filter((z) => z.enable_snat === true);
  const nonSnatRoutable = rendered.network_zones.filter((z) => z.enable_snat !== true && z.no_gateway !== true);
  const nonSnatMode = rendered.non_snat_zone_mode ?? 'isolated_router';
  const needExternalRouter = snatZones.length > 0 || rendered.eips.length > 0 || rendered.dnat_entries.length > 0;
  const needInternalRouter = nonSnatRoutable.length > 0 && (nonSnatMode === 'isolated_router' || (nonSnatMode === 'shared_router' && !needExternalRouter));

  const routerInterfaceCount = snatZones.length + (nonSnatMode === 'none' ? 0 : nonSnatRoutable.length);
  const portCount =
    Math.max(rendered.network_interfaces.length, rendered.hosts.length) +
    (rendered.reserved_ports?.length ?? 0) +
    routerInterfaceCount +
    (needExternalRouter ? 1 : 0);

  const nics = rendered.network_interfaces.length
    ? rendered.network_interfaces
    : rendered.hosts.map((h) => ({ key: `${h.key}-0`, host_key: h.key, device_index: 0, port_security_enabled: true }));
  const securedNics = nics.filter((nic) => nic.port_security_enabled !== false);
  let materializedRuleCount = 0;
  const nicsWithEgress = new Set<string>();
  for (const nic of securedNics) {
    for (const rule of rendered.security_group_rules) {
      const matchesNic =
        rule.host_key === nic.host_key &&
        (rule.nic_key ? rule.nic_key === nic.key : rule.device_index === undefined || rule.device_index === null || rule.device_index === nic.device_index);
      if (!matchesNic) continue;
      const dir = rule.direction.toLowerCase();
      if (dir === 'egress' || dir === 'outbound') nicsWithEgress.add(nic.key);
      const action = (rule.action ?? 'ACCEPT').toLowerCase();
      if (action === 'accept' || action === 'allow') materializedRuleCount += 1;
    }
  }
  const defaultEgressRules = rendered.default_egress_allow_all !== false ? securedNics.filter((nic) => !nicsWithEgress.has(nic.key)).length : 0;

  let volumes = 0;
  let gigabytes = 0;
  for (const host of rendered.hosts) {
    if (host.boot_from_volume) {
      volumes += 1;
      gigabytes += Math.max(10, Math.ceil(host.system_disk_size ?? 40));
    }
    for (const disk of host.data_disks ?? []) {
      volumes += 1;
      gigabytes += Math.max(1, Math.ceil(disk.size));
    }
  }

  return {
    network: {
      router: (needExternalRouter ? 1 : 0) + (needInternalRouter ? 1 : 0),
      network: rendered.network_zones.length,
      subnet: rendered.network_zones.length,
      port: portCount,
      floatingip: rendered.eips.length,
      securityGroup: securedNics.length,
      securityGroupRule: materializedRuleCount + defaultEgressRules,
    },
    volume: { volumes, gigabytes },
  };
}
