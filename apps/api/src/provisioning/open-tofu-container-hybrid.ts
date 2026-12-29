import { createHash } from 'node:crypto';
import type { CompiledContainerNode } from '@aliyun-cyber-range/scenario-runtime';
import { getCurrentCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { planRangeContainerHostPlacement, type ContainerHostFlavorTier } from '../container-runtime/container-host-placement-planner';
import type { ContainerHostPoolPersistenceService } from '../container-runtime/container-host-pool-persistence.service';
import type { ContainerHostPoolService } from '../container-runtime/container-host-pool.service';
import type { OpenStackContainerNetworkZoneSpec, OpenStackContainerNodeSpec, PrecreatedOpenTofuHostZonePort } from '../container-runtime/container-runtime.types';
import { resolveRegistryPullHost, rewritePrivateRegistryImageRef } from '../container-runtime/registry-endpoint';
import type { RangeResourceSummary } from '../admin/admin-record.types';
import type { EnterpriseProvisionPlan } from './enterprise-provision-plan';
import type { ProvisioningHostDnatEndpoint, RangeProvisionCreateInput, RangeProvisionDestroyInput } from './provisioning.types';

export type ContainerHostPortOutput = {
  port_id?: string;
  host_slot_key?: string;
  zone_key?: string;
  network_id?: string;
  subnet_id?: string;
  mac_address?: string;
  security_group_id?: string;
  allowed_address_pairs?: string[];
};

export function resolveContainerHostFlavorTiers(): ContainerHostFlavorTier[] {
  const rawJson = process.env.OPENSTACK_CONTAINER_FLAVOR_TIERS_JSON?.trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed as ContainerHostFlavorTier[];
    } catch {
      // Fall back to default single tier.
    }
  }
  return [{
    tierKey: 'default',
    flavorName: process.env.OPENSTACK_CONTAINER_FLAVOR_NAME?.trim() || 'cr.2c4g',
    vcpus: Number.parseFloat(process.env.OPENSTACK_CONTAINER_HOST_MAX_VCPUS ?? '2') || 2,
    memoryMb: Number.parseInt(process.env.OPENSTACK_CONTAINER_HOST_MAX_MEMORY_MB ?? '4096', 10) || 4096,
    diskGb: Number.parseInt(process.env.OPENSTACK_CONTAINER_HOST_MAX_DISK_GB ?? '40', 10) || 40,
  }];
}

export function resolveCurrentWorkspaceId(billingTags?: Record<string, string>): string | null {
  const scope = getCurrentCloudWorkspaceScope();
  if (scope && !('system' in scope) && scope.cloudWorkspaceId) return scope.cloudWorkspaceId;
  return billingTags?.CloudWorkspaceId?.trim() || null;
}

export function readCompiledContainers(compiledProvisionSpec?: Record<string, unknown> | null): CompiledContainerNode[] {
  const raw = compiledProvisionSpec?.containers;
  if (!Array.isArray(raw)) return [];
  return (raw as Array<CompiledContainerNode & Record<string, unknown>>).map((entry) => ({
    ...entry,
    ...(Array.isArray(entry.ports)
      ? { ports: entry.ports.map((p) => ({ containerPort: p.containerPort, ...(p.protocol ? { protocol: p.protocol } : {}) })) }
      : {}),
    bindMounts: undefined, devices: undefined, hostNetwork: undefined,
    hostPid: undefined, hostIpc: undefined, capabilitiesDrop: undefined,
  } as CompiledContainerNode));
}

export function resolveContainerRegistryPullHost(runtimeConfig: unknown): string | undefined {
  return (
    (runtimeConfig as { providerConfig?: { containerRegistry?: { pullHost?: string } } } | undefined)
      ?.providerConfig?.containerRegistry?.pullHost?.trim() ||
    resolveRegistryPullHost() ||
    undefined
  );
}

export function buildContainerFingerprint(spec: Record<string, unknown>, pullHost: string | undefined): string {
  const normalizedImage = typeof spec.image === 'string' && spec.image.trim() ? rewritePrivateRegistryImageRef(spec.image.trim(), { pullHost }) : '';
  const caps = Array.isArray(spec.capabilitiesAdd) ? [...spec.capabilitiesAdd.map((c) => String(c).trim()).filter(Boolean)].sort() : [];
  const envEntries = spec.env && typeof spec.env === 'object' && !Array.isArray(spec.env)
    ? Object.entries(spec.env as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '')] as const).sort(([a], [b]) => a.localeCompare(b))
    : [];
  const ports = Array.isArray(spec.ports)
    ? spec.ports
        .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
        .map((p) => ({ containerPort: Number(p.containerPort ?? 0), protocol: String(p.protocol ?? 'tcp').toLowerCase() }))
        .sort((a, b) => a.containerPort - b.containerPort || a.protocol.localeCompare(b.protocol))
    : [];
  const ext = spec.externalAccess && typeof spec.externalAccess === 'object' ? (spec.externalAccess as Record<string, unknown>) : undefined;
  const pub = spec.publicAccess && typeof spec.publicAccess === 'object' ? (spec.publicAccess as Record<string, unknown>) : undefined;
  const externalAccess =
    ext?.mode === 'http_proxy' ? { mode: 'http_proxy', targetPort: Number(ext.targetPort ?? ports[0]?.containerPort ?? 80) }
      : pub?.mode === 'http_proxy' ? { mode: 'http_proxy', targetPort: Number(pub.containerPort ?? ports[0]?.containerPort ?? 80) }
        : null;

  return createHash('sha256')
    .update(JSON.stringify({
      nodeKey: String(spec.nodeKey ?? ''), zoneKey: String(spec.zoneKey ?? ''), fixedIp: String(spec.fixedIp ?? ''),
      image: normalizedImage, cpuLimit: Number(spec.cpuLimit ?? 1), memoryLimitMb: Number(spec.memoryLimitMb ?? 512),
      diskQuotaGb: spec.diskQuotaGb !== undefined && spec.diskQuotaGb !== null ? Number(spec.diskQuotaGb) : null,
      privileged: spec.privileged === true, capabilitiesAdd: caps,
      command: Array.isArray(spec.command) ? spec.command.map((v) => String(v)) : null,
      entrypoint: Array.isArray(spec.entrypoint) ? spec.entrypoint.map((v) => String(v)) : null,
      env: envEntries, ports, externalAccess,
    }))
    .digest('hex');
}

function buildLeasedHostCleanupResources(
  hosts: Array<{ poolId: string; hostKey: string; novaServerId: string; leasedRangeInstanceId?: string | null; attachedPortIds: string[] }>,
  rangeInstanceId: string,
  leases: Array<{ hostKey: string }>,
) {
  const leasedHosts = hosts.filter((h) => h.leasedRangeInstanceId === rangeInstanceId || leases.some((l) => l.hostKey === h.hostKey));
  return {
    leasedHosts,
    resources: leasedHosts.flatMap((h) => [
      ...h.attachedPortIds.map((portId) => ({
        type: 'openstack_port', id: portId, containerPortKind: 'container_host_port',
        containerHostPoolId: h.poolId, attachedInstanceId: h.novaServerId,
      })),
      { type: 'openstack_server', id: h.novaServerId, containerPortKind: null, containerHostPoolId: h.poolId, attachedInstanceId: null },
    ]),
  };
}

export async function reconcileRangeContainersBeforeApply(params: {
  input: RangeProvisionCreateInput;
  compiledContainers: CompiledContainerNode[];
  cloudWorkspaceId: string | null;
  pullHost: string | undefined;
  containerPersistence?: ContainerHostPoolPersistenceService;
}): Promise<{ shouldDeployContainers: boolean; preApplyContainersCleaned: boolean }> {
  const { input, compiledContainers, cloudWorkspaceId, pullHost, containerPersistence } = params;
  if (input.runtimeConfig?.provider !== 'openstack' || input.preserveWorkspaceState !== true || !containerPersistence || !cloudWorkspaceId) {
    return { shouldDeployContainers: compiledContainers.length > 0, preApplyContainersCleaned: false };
  }
  const existingLeases = (await containerPersistence.listLeases(cloudWorkspaceId, { includeReleased: false }).catch(() => []))
    .filter((l) => l.instanceId === input.rangeInstanceId && l.leaseKind === 'range_hybrid');
  if (!existingLeases.length) return { shouldDeployContainers: compiledContainers.length > 0, preApplyContainersCleaned: false };

  const desiredSignature = compiledContainers
    .map((c) => {
      const extra = c as CompiledContainerNode & { publicAccess?: OpenStackContainerNodeSpec['publicAccess'] };
      return buildContainerFingerprint({ ...c, nodeKey: c.key, publicAccess: extra.publicAccess }, pullHost);
    })
    .sort()
    .join(';');
  const existingSignature = existingLeases
    .flatMap((l) => (Array.isArray(l.deploymentDetails.deployments) ? (l.deploymentDetails.deployments as Array<Record<string, unknown>>) : []))
    .map((d) => (typeof d.specFingerprint === 'string' && d.specFingerprint.trim() ? d.specFingerprint.trim() : buildContainerFingerprint(d, pullHost)))
    .sort()
    .join(';');
  if (compiledContainers.length > 0 && existingSignature && existingSignature === desiredSignature) {
    return { shouldDeployContainers: false, preApplyContainersCleaned: false };
  }

  if (typeof containerPersistence.hydrateLeaseIntoPool === 'function') {
    await containerPersistence.hydrateLeaseIntoPool(cloudWorkspaceId, input.rangeInstanceId).catch(() => false);
  }
  const hosts = typeof containerPersistence.listHostNodes === 'function'
    ? await containerPersistence.listHostNodes(cloudWorkspaceId).catch(() => [])
    : [];
  const { resources } = buildLeasedHostCleanupResources(hosts, input.rangeInstanceId, existingLeases);
  await containerPersistence.cleanupRangeContainers({
    rangeInstanceId: input.rangeInstanceId, cloudWorkspaceId,
    account: input.runtimeConfig as unknown as Parameters<ContainerHostPoolPersistenceService['cleanupRangeContainers']>[0]['account'],
    preserveVmPortMappings: true, resources,
  });
  return { shouldDeployContainers: compiledContainers.length > 0, preApplyContainersCleaned: true };
}

export async function deployHybridRangeContainers(params: {
  input: RangeProvisionCreateInput;
  plan: EnterpriseProvisionPlan | null;
  compiledContainers: CompiledContainerNode[];
  cloudWorkspaceId: string | null;
  pullHost: string | undefined;
  preApplyContainersCleaned: boolean;
  rawHostPorts: Record<string, ContainerHostPortOutput>;
  reservedPortIdsMap: Record<string, string>;
  resourceSummary: { subnet_ids?: Record<string, string>; network_ids?: Record<string, string> } | null;
  stateResources: RangeResourceSummary | null;
  containerDnatEndpoints: ProvisioningHostDnatEndpoint[];
  containerPool: ContainerHostPoolService;
  containerPersistence?: ContainerHostPoolPersistenceService;
}): Promise<void> {
  const { input, plan, compiledContainers, cloudWorkspaceId, pullHost, containerPool, containerPersistence } = params;
  if (!params.preApplyContainersCleaned && input.preserveWorkspaceState === true && containerPersistence && cloudWorkspaceId) {
    const existingLeases = (await containerPersistence.listLeases(cloudWorkspaceId, { includeReleased: false }).catch(() => []))
      .filter((l) => l.instanceId === input.rangeInstanceId && l.leaseKind === 'range_hybrid');
    if (existingLeases.length > 0) return;
  }

  const zoneCidrByKey = new Map((plan?.networkZones ?? []).map((z) => [z.key, z.cidr]));
  const containerNodeSpecs: OpenStackContainerNodeSpec[] = compiledContainers.map((c) => {
    const extra = c as CompiledContainerNode & { publicAccess?: OpenStackContainerNodeSpec['publicAccess'] };
    return {
      nodeKey: c.key, name: c.name, image: c.image, zoneKey: c.zoneKey,
      subnetCidr: zoneCidrByKey.get(c.zoneKey) ?? '10.20.1.0/24', fixedIp: c.fixedIp, ports: c.ports,
      ...(extra.publicAccess ? { publicAccess: extra.publicAccess } : {}),
      env: c.env, cpuLimit: c.cpuLimit, memoryLimitMb: c.memoryLimitMb, diskQuotaGb: c.diskQuotaGb,
      privileged: c.privileged, capabilitiesAdd: c.capabilitiesAdd, command: c.command, entrypoint: c.entrypoint,
    };
  });

  const placement = planRangeContainerHostPlacement({
    rangeInstanceId: input.rangeInstanceId, nodes: containerNodeSpecs, flavorTiers: resolveContainerHostFlavorTiers(),
  });
  const networkZones: OpenStackContainerNetworkZoneSpec[] = (plan?.networkZones ?? []).map((z) => {
    const octets = z.cidr.replace(/\/\d+$/, '').split('.').map(Number);
    return {
      zoneKey: z.key, networkId: params.resourceSummary?.network_ids?.[z.key] ?? '',
      subnetId: params.resourceSummary?.subnet_ids?.[z.key] ?? params.stateResources?.subnetIds?.[z.key] ?? '',
      cidr: z.cidr, gatewayIp: octets.length === 4 ? `${octets[0]}.${octets[1]}.${octets[2]}.${octets[3] + 1}` : undefined,
    };
  });
  const slots = placement.hostSlots.map((slot) => {
    const precreatedHostZonePorts: Record<string, PrecreatedOpenTofuHostZonePort> = {};
    for (const zp of slot.zonePorts) {
      const outPort = params.rawHostPorts[zp.portKey] ?? params.rawHostPorts[zp.zoneKey];
      if (!outPort?.port_id) throw new Error(`OpenTofu output missing container_host_ports entry for "${zp.portKey}".`);
      precreatedHostZonePorts[zp.zoneKey] = {
        zoneKey: zp.zoneKey, networkId: outPort.network_id ?? '', subnetId: outPort.subnet_id ?? '',
        portId: outPort.port_id, macAddress: outPort.mac_address ?? '', noFixedIp: true,
        reservedContainerPortIds: zp.nodeKeys.map((nk) => params.reservedPortIdsMap[nk]).filter((id): id is string => Boolean(id)),
      };
    }
    return {
      hostSlotKey: slot.hostSlotKey,
      flavorTier: { tierKey: slot.flavorTier.tierKey, flavorId: slot.flavorTier.flavorId, flavorName: slot.flavorTier.flavorName },
      containerNodes: slot.nodes,
      precreatedHostZonePorts,
    };
  });

  const multiDeployment = await containerPool.leaseHostsForRangePlan({
    rangeInstanceId: input.rangeInstanceId,
    ...(cloudWorkspaceId ? { cloudWorkspaceId } : {}),
    ownerId: input.billingTags?.PlatformUserId || 'platform',
    networkZones, slots, pullImages: true,
  });
  if (!containerPersistence || !cloudWorkspaceId) return;

  for (const hostDep of multiDeployment.hostDeployments) {
    const hostRecord = containerPool.getHost(hostDep.hostKey, cloudWorkspaceId);
    if (hostRecord) await containerPersistence.upsertHostNode(cloudWorkspaceId, hostRecord);
    const nodeExternalAccess: Record<string, Record<string, unknown>> = {};
    const serializedDeployments = hostDep.containers.map((d) => {
      let perNodeExternal: Record<string, unknown> | undefined;
      if (d.spec.publicAccess?.mode === 'http_proxy') {
        const targetPort = d.spec.publicAccess.containerPort ?? d.spec.ports?.[0]?.containerPort ?? 80;
        const floatingIp = hostRecord?.managementFloatingIp?.trim();
        const useFloatingIp = Boolean(floatingIp) && (containerPool.isExternalPlatformMode?.() === true || Boolean(hostRecord?.dockerEndpoint?.includes(floatingIp!)));
        const hostReachableIp = useFloatingIp ? floatingIp : hostRecord?.managementIp;
        const upstreamHost = d.allocatedProxyPort && hostReachableIp ? hostReachableIp : d.fixedIp;
        const hostPort = d.allocatedProxyPort ?? targetPort;
        if (upstreamHost) {
          perNodeExternal = { nodeKey: d.nodeKey, mode: 'http_proxy', targetPort, hostPort, upstreamHost, upstreamUrl: `http://${upstreamHost}:${hostPort}` };
          nodeExternalAccess[d.nodeKey] = perNodeExternal;
        }
      }
      const specFingerprint = buildContainerFingerprint({
        ...d.spec, nodeKey: d.nodeKey, zoneKey: d.zoneKey, fixedIp: d.fixedIp, externalAccess: perNodeExternal,
      }, pullHost);
      return {
        nodeKey: d.nodeKey, zoneKey: d.zoneKey, hostKey: d.hostKey, containerId: d.containerId,
        containerName: d.containerName, fixedIp: d.fixedIp,
        image: rewritePrivateRegistryImageRef(d.spec.image, { pullHost }),
        cpuLimit: d.spec.cpuLimit ?? 1, memoryLimitMb: d.spec.memoryLimitMb ?? 512,
        ...(d.spec.diskQuotaGb !== undefined ? { diskQuotaGb: d.spec.diskQuotaGb } : {}),
        ...(d.spec.privileged === true ? { privileged: true } : {}),
        ...(d.spec.capabilitiesAdd?.length ? { capabilitiesAdd: d.spec.capabilitiesAdd } : {}),
        ...(d.spec.command?.length ? { command: d.spec.command } : {}),
        ...(d.spec.entrypoint?.length ? { entrypoint: d.spec.entrypoint } : {}),
        ...(d.spec.env && Object.keys(d.spec.env).length ? { env: d.spec.env } : {}),
        ...(d.spec.ports?.length ? { ports: d.spec.ports } : {}),
        specFingerprint, dockerNetworkName: d.dockerNetworkName,
        ...(d.allocatedProxyPort !== undefined ? { allocatedProxyPort: d.allocatedProxyPort } : {}),
        ...(perNodeExternal ? { externalAccess: perNodeExternal } : {}),
        status: d.status,
      };
    });
    const proxyEntries = Object.values(nodeExternalAccess);
    await containerPersistence.recordLease({
      cloudWorkspaceId, hostKey: hostDep.hostKey, leaseKind: 'range_hybrid', instanceId: input.rangeInstanceId,
      ownerUserId: input.billingTags?.PlatformUserId || null,
      reservedPortIds: hostDep.attachedZones.flatMap((z) => z.reservedContainerPortIds),
      externalAccess: proxyEntries.length === 1 ? proxyEntries[0] : {},
      deploymentDetails: {
        hostKey: hostDep.hostKey,
        cpuLimit: hostDep.containers.reduce((sum, d) => sum + (d.spec.cpuLimit ?? 1), 0),
        memoryLimitMb: hostDep.containers.reduce((sum, d) => sum + (d.spec.memoryLimitMb ?? 512), 0),
        attachedZones: hostDep.attachedZones.map(({ zoneKey, portId, linuxInterfaceName }) => ({ zoneKey, portId, linuxInterfaceName })),
        deployments: serializedDeployments,
        ...(proxyEntries.length > 0 ? { nodeExternalAccess } : {}),
        containerDnatEndpoints: params.containerDnatEndpoints,
      },
    });
  }
}

export async function cleanupOpenStackRangeContainersOnDestroy(params: {
  input: RangeProvisionDestroyInput;
  containerPool?: ContainerHostPoolService;
  containerPersistence?: ContainerHostPoolPersistenceService;
}): Promise<void> {
  const { input, containerPool, containerPersistence } = params;
  if (input.runtimeConfig?.provider !== 'openstack') return;
  const cloudWorkspaceId = resolveCurrentWorkspaceId(input.billingTags);
  if (containerPool && containerPersistence && cloudWorkspaceId) {
    const hasInMemory = typeof containerPool.listRangeDeployments === 'function' && containerPool.listRangeDeployments(input.rangeInstanceId).length > 0;
    if (!hasInMemory && typeof containerPersistence.hydrateLeaseIntoPool === 'function') {
      await containerPersistence.hydrateLeaseIntoPool(cloudWorkspaceId, input.rangeInstanceId).catch(() => false);
    }
  }
  if (containerPool) await containerPool.destroyRangeContainers(input.rangeInstanceId).catch(() => undefined);
  if (!containerPersistence || !cloudWorkspaceId) return;
  const leases = (await containerPersistence.listLeases(cloudWorkspaceId, { includeReleased: false }).catch(() => []))
    .filter((l) => l.instanceId === input.rangeInstanceId);
  const hosts = await containerPersistence.listHostNodes(cloudWorkspaceId).catch(() => []);
  const { leasedHosts, resources } = buildLeasedHostCleanupResources(hosts, input.rangeInstanceId, leases);
  if (leases.length > 0 || leasedHosts.length > 0) {
    await containerPersistence.cleanupRangeContainers({
      rangeInstanceId: input.rangeInstanceId, cloudWorkspaceId,
      account: input.runtimeConfig as unknown as Parameters<ContainerHostPoolPersistenceService['cleanupRangeContainers']>[0]['account'],
      resources,
    });
  }
}
