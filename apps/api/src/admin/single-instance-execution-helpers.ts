import { ConflictException } from '@nestjs/common';
import { getCurrentCloudWorkspaceId } from '../auth/cloud-workspace-scope';
import { assertOpenStackImagesAvailable, createOpenStackClientForProvisioning, probeOpenStackCinderAvailability, shouldBootOpenStackHostFromVolume } from '../provisioning/openstack-flavor-scheduler';
import type { RangeInstanceRecord } from './admin-record.types';
import { readAliyunImageSystemDisk } from './aliyun-image-capacity';
import { instanceListSource } from './instance-list-source';
import { publicPowerControl } from './instance-power-types';
import type { OpenStackServer } from './openstack-types';
import type { PlatformPortMappingService } from './platform-port-mapping.service';
import type { InstanceTypeAvailabilitySnapshot, SystemCloudAccountContext } from './system-config.service';

export type NormalizedInstanceDetail = {
  systemDiskId?: string;
  instanceId: string;
  instanceName: string;
  hostName: string;
  privateIp: string | null;
  publicIp: string | null;
  status: string | null;
  tags: Record<string, string>;
};

export type AliyunInstanceDetail = {
  InstanceId?: string;
  InstanceName?: string;
  HostName?: string;
  Status?: string;
  Tags?: { Tag?: Array<{ TagKey?: string; TagValue?: string }> };
  VpcAttributes?: { PrivateIpAddress?: { IpAddress?: string[] | string } };
  PublicIpAddress?: { IpAddress?: string[] | string };
};

export type AliyunDescribeInstancesResponse = {
  RequestId?: string;
  TotalCount?: number;
  PageNumber?: number;
  PageSize?: number;
  Instances?: { Instance?: AliyunInstanceDetail[] | AliyunInstanceDetail };
};

const KNOWN_ALIYUN_TAGS = new Set([
  'PlatformUserId', 'RangeInstanceId', 'SingleInstanceBatchId', 'CreatedBy',
  'PlatformScope', 'CloudAccountUid', 'CloudAccountContextId', 'ExecutionBackend', 'PlatformCreateJobId',
]);

export function normalizeStringArray(value: string[] | string | null | undefined): string[] {
  if (Array.isArray(value)) return value.map((item) => item.trim()).filter(Boolean);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  return [];
}

export function resolveAliyunInstanceName(name: string): string {
  const sanitized = name.normalize('NFKC').trim().replace(/[^A-Za-z0-9._\-\u3400-\u9FFF]+/gu, '-').replace(/[-_.]{2,}/g, '-').replace(/^[-_.]+|[-_.]+$/g, '');
  const prefixed = /^[A-Za-z\u3400-\u9FFF]/u.test(sanitized) ? sanitized : `cr-${sanitized || 'instance'}`;
  return Array.from(prefixed).slice(0, 128).join('');
}

export function normalizeOpenStackServerStatus(status: string | undefined): string | null {
  if (!status) return null;
  const upper = status.trim().toUpperCase();
  if (upper === 'ACTIVE') return 'Running';
  if (upper === 'SHUTOFF' || upper === 'SHELVED' || upper === 'SHELVED_OFFLOADED') return 'Stopped';
  if (upper === 'BUILD' || upper === 'REBOOT' || upper === 'HARD_REBOOT') return 'Starting';
  if (upper === 'DELETED' || upper === 'SOFT_DELETED') return 'Terminated';
  if (upper === 'ERROR') return 'Error';
  return status.trim();
}

export function normalizeOpenStackServerDetail(server: OpenStackServer): NormalizedInstanceDetail {
  const allAddresses = Object.values(server.addresses ?? {}).flat().filter((e) => e && e.version === 4 && typeof e.addr === 'string' && e.addr.trim());
  const fixed = allAddresses.find((e) => e.type === 'fixed') ?? allAddresses[0];
  const floating = allAddresses.find((e) => e.type === 'floating');
  return {
    instanceId: server.id, instanceName: server.name, hostName: server.name,
    privateIp: fixed?.addr ?? null, publicIp: floating?.addr ?? null,
    status: normalizeOpenStackServerStatus(server.status), tags: { ...(server.metadata ?? {}) },
  };
}

export function normalizeInstanceDetails(response: AliyunDescribeInstancesResponse): NormalizedInstanceDetail[] {
  const raw = response.Instances?.Instance;
  if (!response.Instances || raw === undefined) throw new Error('Malformed DescribeInstances response');
  const instances = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return instances.flatMap((inst) => {
    const instanceId = inst.InstanceId?.trim();
    if (!instanceId) return [];
    return [{
      instanceId, instanceName: inst.InstanceName?.trim() || '', hostName: inst.HostName?.trim() || '',
      privateIp: normalizeStringArray(inst.VpcAttributes?.PrivateIpAddress?.IpAddress)[0] ?? null,
      publicIp: normalizeStringArray(inst.PublicIpAddress?.IpAddress)[0] ?? null,
      status: inst.Status?.trim() || null,
      tags: Object.fromEntries((inst.Tags?.Tag ?? []).filter((t) => KNOWN_ALIYUN_TAGS.has(t.TagKey ?? '') && typeof t.TagValue === 'string').map((t) => [t.TagKey!, t.TagValue!])),
    }];
  });
}

export function patchRuntimeTopologyGraph(graph: Record<string, unknown> | null, hostKey: string, detail: NormalizedInstanceDetail) {
  if (!graph || !Array.isArray(graph.nodes)) return graph;
  return {
    ...graph,
    nodes: graph.nodes.map((v) => (v && typeof v === 'object' && (v as { id?: unknown }).id === hostKey
      ? { ...v, data: { ...((v as { data?: Record<string, unknown> }).data ?? {}), privateIp: detail.privateIp } }
      : v)),
  };
}

export function patchRuntimeScenarioTemplate(spec: Record<string, unknown> | null, hostKey: string, detail: NormalizedInstanceDetail) {
  if (!spec || !Array.isArray(spec.hosts)) return spec;
  return {
    ...spec,
    hosts: spec.hosts.map((v) => (v && typeof v === 'object' && (v as { key?: unknown }).key === hostKey ? { ...v, primaryPrivateIp: detail.privateIp } : v)),
  };
}

export function patchRuntimeCompiledProvisionSpec(spec: Record<string, unknown> | null, hostKey: string, detail: NormalizedInstanceDetail) {
  if (!spec || !Array.isArray(spec.hosts)) return spec;
  return {
    ...spec,
    hosts: spec.hosts.map((v) => {
      if (!v || typeof v !== 'object' || (v as { key?: unknown }).key !== hostKey) return v;
      const nics = Array.isArray((v as { networkInterfaces?: Array<Record<string, unknown>> }).networkInterfaces)
        ? (v as { networkInterfaces: Array<Record<string, unknown>> }).networkInterfaces
        : [];
      return { ...v, primaryPrivateIp: detail.privateIp, networkInterfaces: nics.map((nic, idx) => (idx === 0 ? { ...nic, privateIp: detail.privateIp } : nic)) };
    }),
  };
}

export async function ensureOpenStackSingleVmPortMappings(params: {
  portMappings?: PlatformPortMappingService; account: SystemCloudAccountContext; instance: RangeInstanceRecord;
  hostKey: string; targetIp: string | null; username?: string;
}): Promise<void> {
  if (params.account.provider !== 'openstack' || !params.targetIp || !params.portMappings) return;
  const wsId = params.instance.cloudWorkspaceId ?? getCurrentCloudWorkspaceId();
  if (!wsId) return;
  await params.portMappings.ensureSingleVmMappings({
    cloudWorkspaceId: wsId, instanceId: params.instance.id, hostKey: params.hostKey, targetIp: params.targetIp,
    username: params.username, imageDisplayName: params.instance.singleInstanceConfig?.imageDisplayName,
    extraMappedPorts: params.instance.singleInstanceConfig?.extraMappedPorts, providerConfig: params.account.providerConfig,
  }).catch(() => undefined);
}

export async function releaseOpenStackSingleVmPortMappings(
  portMappings: PlatformPortMappingService | undefined,
  instance: Pick<RangeInstanceRecord, 'id' | 'cloudProvider' | 'cloudWorkspaceId'>,
): Promise<void> {
  if (instance.cloudProvider !== 'openstack' || !portMappings) return;
  const wsId = instance.cloudWorkspaceId ?? getCurrentCloudWorkspaceId();
  if (!wsId) return;
  await portMappings.releaseAllMappingsForResourceId(wsId, instance.id).catch(() => undefined);
}

export async function resolveAliyunSingleDiskSize(requested: number | undefined, imageId: string, account: SystemCloudAccountContext): Promise<number> {
  const { minimumSystemDiskSize } = await readAliyunImageSystemDisk(account, imageId);
  const effectiveMinimum = Math.max(20, minimumSystemDiskSize);
  if (requested !== undefined && requested < effectiveMinimum) {
    throw new ConflictException(`阿里云镜像至少需要 ${effectiveMinimum} GiB 系统盘，当前设置为 ${requested} GiB。`);
  }
  return requested ?? Math.max(40, effectiveMinimum);
}

export async function resolveOpenStackSingleDiskSize(
  requested: number | undefined, imageId: string, account: SystemCloudAccountContext, fallbackDefaultDisk?: number,
): Promise<number> {
  let metadata;
  try { metadata = await assertOpenStackImagesAvailable(account, [imageId]); }
  catch (error) { throw new ConflictException(error instanceof Error ? error.message : 'OpenStack 镜像不可用。'); }
  const minDisk = metadata[imageId]?.minimumSystemDiskSize ?? 0;
  if (requested !== undefined && requested < minDisk) {
    throw new ConflictException(`OpenStack 镜像至少需要 ${minDisk} GiB 系统盘，当前设置为 ${requested} GiB。`);
  }
  const defaultDisk = fallbackDefaultDisk ?? (account.providerConfig?.bootFromVolume === true ? 40 : Math.max(20, minDisk));
  return requested ?? Math.max(defaultDisk, minDisk);
}

export async function resolveOpenStackExplicitFlavorDiskSize(
  inputDisk: number | undefined, flavor: { id: string; name: string; disk: number },
  imageId: string, account: SystemCloudAccountContext, cinderAvailable?: boolean,
): Promise<{ diskSize: number; bootFromVolume: boolean }> {
  const configuredBfv = account.providerConfig?.bootFromVolume;
  const requestedDisk = inputDisk ?? (configuredBfv !== true && flavor.disk > 0 ? flavor.disk : undefined);
  const resolvedDisk = await resolveOpenStackSingleDiskSize(inputDisk, imageId, account, requestedDisk);
  const diskSize = configuredBfv === true && inputDisk === undefined && flavor.disk > 0 ? Math.max(resolvedDisk, flavor.disk) : resolvedDisk;
  const bootFromVolume = shouldBootOpenStackHostFromVolume({
    configuredBootFromVolume: configuredBfv, cinderAvailable, flavorDiskGiB: flavor.disk, systemDiskGiB: diskSize,
  });
  if (bootFromVolume) {
    if (!Number.isInteger(diskSize) || diskSize < 10 || diskSize > 2048) {
      throw new ConflictException(`OpenStack 从卷启动系统盘大小须为 10–2048 GiB 的整数，当前设置为 ${diskSize} GiB。`);
    }
  } else if (flavor.disk > 0 && diskSize > flavor.disk) {
    throw new ConflictException(`OpenStack Flavor「${flavor.name || flavor.id}」本地根盘（${flavor.disk} GiB）小于所需系统盘（${diskSize} GiB），请选择更大规格或启用从卷启动。`);
  }
  return { diskSize, bootFromVolume };
}

export async function resolveExplicitOpenStackFlavor(account: SystemCloudAccountContext, requestedFlavor: string) {
  let flavors;
  let cinderAvailable: boolean | undefined;
  try {
    const osClient = createOpenStackClientForProvisioning(account);
    [flavors, cinderAvailable] = await Promise.all([osClient.listFlavors(account.defaultRegion), probeOpenStackCinderAvailability(osClient, account.defaultRegion)]);
  } catch (error) {
    throw new ConflictException(error instanceof Error ? error.message : 'OpenStack Flavor 查询失败。');
  }
  const matched = flavors.find((f) => f && !f.disabled && (f.name === requestedFlavor || f.id === requestedFlavor));
  if (!matched) throw new ConflictException(`OpenStack 区域 ${account.defaultRegion} 不存在或已禁用指定的 Flavor「${requestedFlavor}」。`);
  const cpu = matched.vcpus;
  const memory = Math.max(1, Math.round(matched.ram / 1024));
  const availability: InstanceTypeAvailabilitySnapshot = {
    cpu, memory, regionId: account.defaultRegion, zoneId: account.defaultZoneId, exactAvailable: true,
    matches: [{ instanceTypeId: matched.name || matched.id, cpu, memoryGiB: memory, family: 'openstack', generation: '', architecture: 'X86_64' }],
    warning: null,
  };
  return { flavor: matched, cpu, memory, availability, cinderAvailable };
}

export function toSingleInstanceListItem(instance: RangeInstanceRecord, readOnly = false, canReadCredentials = false) {
  const source = instanceListSource(instance);
  const showCredentials = !readOnly && canReadCredentials && source === 'private';
  const power = instance.powerControl;
  const cfg = instance.singleInstanceConfig;
  const rs = instance.resourceSummary;
  return {
    id: instance.id, name: instance.name, createdBy: instance.createdBy, creatorUserId: instance.creatorUserId ?? null,
    ownerUserId: instance.ownerUserId, instanceMode: instance.instanceMode, source,
    singleInstanceBatchId: instance.singleInstanceBatchId ?? null,
    ...(readOnly ? { readOnly: true as const } : {}),
    singleInstanceConfig: !readOnly && cfg ? {
      networkProfileId: cfg.networkProfileId, cloudAccountUid: cfg.cloudAccountUid, regionId: cfg.regionId,
      hostKey: cfg.hostKey, hostName: cfg.hostName ?? null, imageDisplayName: cfg.imageDisplayName,
      platformImageAssetId: cfg.platformImageAssetId, imageId: cfg.imageId, cpu: cfg.cpu, memory: cfg.memory,
      systemDiskSize: cfg.systemDiskSize, quantityIndex: cfg.quantityIndex, baseName: cfg.baseName,
      ...(Array.isArray(cfg.extraMappedPorts) && cfg.extraMappedPorts.length > 0 ? { extraMappedPorts: cfg.extraMappedPorts } : {}),
      cloudReleaseDeadline: cfg.cloudReleaseDeadline ?? null,
    } : null,
    runtimeCredentials: showCredentials ? instance.runtimeCredentials : null,
    status: instance.status, createdAt: instance.createdAt, expiresAt: instance.expiresAt,
    accessEntry: !readOnly && instance.accessEntry ? {
      hostRole: instance.accessEntry.hostRole, publicIp: instance.accessEntry.publicIp,
      privateIp: instance.accessEntry.privateIp, ssh: showCredentials ? instance.accessEntry.ssh : null,
    } : null,
    resourceSummary: !readOnly && rs ? {
      mode: rs.mode, vpcId: rs.vpcId ?? null, subnetIds: rs.subnetIds ?? null, hostIds: rs.hostIds ?? null,
      cloudReleaseDeadlines: rs.cloudReleaseDeadlines ?? null, resolvedImageId: rs.resolvedImageId ?? null,
      resolvedInstanceType: rs.resolvedInstanceType ?? null,
    } : null,
    lastJobId: instance.lastJobId ?? null,
    powerControl: readOnly ? power && { version: power.version, state: power.state, phase: power.phase } : publicPowerControl(power),
    errorSummary: readOnly ? null : instance.errorSummary ?? null,
  };
}
