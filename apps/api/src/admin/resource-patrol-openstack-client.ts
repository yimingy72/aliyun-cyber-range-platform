import { randomUUID } from 'node:crypto';
import type { SystemCloudAccountContext } from './system-config.service';
import type { PatrolResourceType, ResourceIdentity } from './resource-alert-types';
import type { PatrolCloudResource } from './resource-patrol-cloud-client';
import { OpenStackRequestError } from './openstack-client';
import {
  classifyOpenStackContainerPort,
  isOpenStackShelvedImage,
  isProtectedOpenStackContainerHost,
  parseOpenStackNeutronTags,
  verifyOpenStackAccountIdentity,
} from './openstack-account-client';

export type OpenStackPatrolMutationAction =
  | 'deletePortForwarding'
  | 'deleteFloatingIp'
  | 'detachServerInterface'
  | 'deleteServer'
  | 'deletePort'
  | 'removeRouterInterface'
  | 'deleteRouter'
  | 'deleteSubnet'
  | 'deleteNetwork'
  | 'deleteSecurityGroup'
  | 'deleteVolume'
  | 'deleteImage';

function isOpenStackPlatformTagged(tags: Record<string, string>): boolean {
  return Boolean(
    tags.RangeInstanceId?.trim() ||
    tags.CreatedBy === 'cyber-range-platform' ||
    tags.PlatformManaged === 'true' ||
    tags.ContainerHostPoolId?.trim() ||
    tags.ContainerReserved === 'true' ||
    tags.ContainerHotplugPort === 'true',
  );
}

export async function mutateOpenStackPatrolResource(
  account: SystemCloudAccountContext,
  action: OpenStackPatrolMutationAction,
  parameters: Record<string, string | undefined>,
) {
  if (account.provider !== 'openstack') throw new Error('CLOUD_PROVIDER_MISMATCH');
  const { client } = await verifyOpenStackAccountIdentity(account, account.defaultRegion, 'CLOUD_ACCOUNT_IDENTITY_MISMATCH');
  const deleteOptions = { regionId: account.defaultRegion, ignoreNotFound: true };
  switch (action) {
    case 'deletePortForwarding':
      if (!parameters.floatingIpId || !parameters.portForwardingId) throw new Error('UNSUPPORTED_RECLAIM_ACTION');
      await client.deletePortForwarding(parameters.floatingIpId, parameters.portForwardingId, deleteOptions);
      break;
    case 'deleteFloatingIp':
      if (!parameters.floatingIpId) throw new Error('UNSUPPORTED_RECLAIM_ACTION');
      await client.deleteFloatingIp(parameters.floatingIpId, deleteOptions);
      break;
    case 'detachServerInterface':
      if (!parameters.serverId || !parameters.portId) throw new Error('UNSUPPORTED_RECLAIM_ACTION');
      await client.detachServerInterface(parameters.serverId, parameters.portId, deleteOptions);
      break;
    case 'deleteServer':
      if (!parameters.serverId) throw new Error('UNSUPPORTED_RECLAIM_ACTION');
      await client.deleteServer(parameters.serverId, deleteOptions);
      break;
    case 'deletePort':
      if (!parameters.portId) throw new Error('UNSUPPORTED_RECLAIM_ACTION');
      await client.deletePort(parameters.portId, deleteOptions);
      break;
    case 'removeRouterInterface':
      if (!parameters.routerId || (!parameters.subnetId && !parameters.portId)) throw new Error('UNSUPPORTED_RECLAIM_ACTION');
      await client.removeRouterInterface(
        parameters.routerId,
        { ...(parameters.subnetId ? { subnetId: parameters.subnetId } : {}), ...(parameters.portId ? { portId: parameters.portId } : {}) },
        deleteOptions,
      );
      break;
    case 'deleteRouter':
      if (!parameters.routerId) throw new Error('UNSUPPORTED_RECLAIM_ACTION');
      await client.deleteRouter(parameters.routerId, deleteOptions);
      break;
    case 'deleteSubnet':
      if (!parameters.subnetId) throw new Error('UNSUPPORTED_RECLAIM_ACTION');
      await client.deleteSubnet(parameters.subnetId, deleteOptions);
      break;
    case 'deleteNetwork':
      if (!parameters.networkId) throw new Error('UNSUPPORTED_RECLAIM_ACTION');
      await client.deleteNetwork(parameters.networkId, deleteOptions);
      break;
    case 'deleteSecurityGroup':
      if (!parameters.securityGroupId) throw new Error('UNSUPPORTED_RECLAIM_ACTION');
      await client.deleteSecurityGroup(parameters.securityGroupId, deleteOptions);
      break;
    case 'deleteVolume':
      if (!parameters.volumeId) throw new Error('UNSUPPORTED_RECLAIM_ACTION');
      await client.deleteVolume(parameters.volumeId, deleteOptions);
      break;
    case 'deleteImage': {
      if (!parameters.imageId) throw new Error('UNSUPPORTED_RECLAIM_ACTION');
      const img = await client.getImage(parameters.imageId, account.defaultRegion);
      if (img && isOpenStackShelvedImage(img)) throw new Error('SHELVED_IMAGE_PROTECTED');
      await client.deleteImage(parameters.imageId, deleteOptions);
      break;
    }
    default:
      throw new Error('UNSUPPORTED_RECLAIM_ACTION');
  }
  return { requestId: `openstack-${action}-${randomUUID()}` };
}

export async function listOpenStackAttachedDisks(account: SystemCloudAccountContext, instanceId: string): Promise<PatrolCloudResource[]> {
  const { client, session } = await verifyOpenStackAccountIdentity(account, account.defaultRegion, 'CLOUD_ACCOUNT_IDENTITY_MISMATCH');
  let attachments;
  try {
    attachments = await client.listServerVolumeAttachments(instanceId, account.defaultRegion);
  } catch (error) {
    if (error instanceof OpenStackRequestError && error.status === 404) return [];
    throw error;
  }
  const result: PatrolCloudResource[] = [];
  for (const att of attachments) {
    const vol = await client.getVolume(att.volumeId, account.defaultRegion);
    if (!vol) continue;
    result.push({
      type: 'disk', id: vol.id, tags: { ...vol.metadata }, parentId: null,
      attachedInstanceId: att.serverId || instanceId, systemDisk: vol.bootable === true,
      raw: { ...vol, projectId: session.projectId, verifiedProjectId: session.projectId, deleteOnTermination: att.deleteOnTermination },
    });
  }
  return result;
}

export async function listOpenStackAttachedInterfaces(account: SystemCloudAccountContext, instanceId: string): Promise<PatrolCloudResource[]> {
  const { client, session } = await verifyOpenStackAccountIdentity(account, account.defaultRegion, 'CLOUD_ACCOUNT_IDENTITY_MISMATCH');
  const ports = await client.listPorts({ device_id: instanceId, project_id: session.projectId }, account.defaultRegion);
  return ports
    .filter((port) => !port.projectId || port.projectId === session.projectId)
    .map((port): PatrolCloudResource => {
      const tags = parseOpenStackNeutronTags(port.tags);
      const containerPortKind = classifyOpenStackContainerPort({ tags, deviceId: port.deviceId, deviceOwner: port.deviceOwner });
      return {
        type: 'eni', id: port.id, tags, parentId: port.networkId, attachedInstanceId: port.deviceId ?? instanceId,
        isPrimary: false, systemDisk: false,
        raw: { ...port, containerPortKind, projectId: port.projectId ?? session.projectId, verifiedProjectId: session.projectId },
      };
    });
}

export async function inspectOpenStackPatrolInventory(
  account: SystemCloudAccountContext,
  known: ResourceIdentity[],
  candidateIds: ResourceIdentity[],
): Promise<PatrolCloudResource[]> {
  const { client, session } = await verifyOpenStackAccountIdentity(account, account.defaultRegion, 'CLOUD_ACCOUNT_IDENTITY_MISMATCH');
  const region = account.defaultRegion;
  const knownKeys = new Set([...known, ...candidateIds].map((r) => `${r.type}:${r.id}`));
  const inventory = new Map<string, PatrolCloudResource>();
  const remember = (row: PatrolCloudResource) => { inventory.set(`${row.type}:${row.id}`, row); };
  const inProject = <T extends { projectId?: string | null }>(items: T[]) => items.filter((item) => !item.projectId || item.projectId === session.projectId);

  const listedServers = await client.listServers({}, region);
  const serversById = new Map(listedServers.map((s) => [s.id, s]));
  for (const target of [...known, ...candidateIds].filter((r) => r.type === 'ecs')) {
    if (!serversById.has(target.id)) {
      const direct = await client.getServer(target.id, region);
      if (direct) serversById.set(direct.id, direct);
    }
  }
  const containerHostServerIds = new Set<string>();
  for (const server of serversById.values()) {
    const tags = { ...server.metadata };
    if (tags.ContainerHostPoolId?.trim()) containerHostServerIds.add(server.id);
    if (!knownKeys.has(`ecs:${server.id}`) && !isOpenStackPlatformTagged(tags)) continue;
    remember({
      type: 'ecs', id: server.id, tags, parentId: null, attachedInstanceId: null, systemDisk: false,
      raw: { ...server, projectId: session.projectId, containerHostPoolId: tags.ContainerHostPoolId ?? null, protectedContainerHost: isProtectedOpenStackContainerHost(tags) },
    });
  }

  let listedVolumes = [] as Awaited<ReturnType<typeof client.listVolumes>>;
  try { listedVolumes = await client.listVolumes({}, region); }
  catch (error) { if (!(error instanceof OpenStackRequestError && error.code === 'ENDPOINT_NOT_FOUND')) throw error; }
  const volumesById = new Map(listedVolumes.map((v) => [v.id, v]));
  for (const target of [...known, ...candidateIds].filter((r) => r.type === 'disk')) {
    if (!volumesById.has(target.id)) {
      const direct = await client.getVolume(target.id, region);
      if (direct) volumesById.set(direct.id, direct);
    }
  }
  for (const vol of volumesById.values()) {
    const tags = { ...vol.metadata };
    if (!knownKeys.has(`disk:${vol.id}`) && !isOpenStackPlatformTagged(tags)) continue;
    remember({
      type: 'disk', id: vol.id, tags, parentId: null, attachedInstanceId: vol.attachments[0]?.serverId ?? null,
      systemDisk: vol.bootable === true, raw: { ...vol, projectId: session.projectId },
    });
  }

  const networks = inProject(await client.listNetworks({ project_id: session.projectId }, region));
  const networkTagsById = new Map<string, Record<string, string>>();
  const observedNetworkIds = new Set<string>();
  for (const net of networks) {
    if (net.external === true) continue;
    const tags = parseOpenStackNeutronTags(net.tags);
    if (!knownKeys.has(`vpc:${net.id}`) && !isOpenStackPlatformTagged(tags)) continue;
    networkTagsById.set(net.id, tags);
    observedNetworkIds.add(net.id);
    remember({
      type: 'vpc',
      id: net.id,
      tags,
      parentId: null,
      attachedInstanceId: null,
      systemDisk: false,
      raw: { ...net, projectId: net.projectId ?? session.projectId, verifiedProjectId: session.projectId },
    });
  }

  for (const subnet of inProject(await client.listSubnets({ project_id: session.projectId }, region))) {
    const ownTags = parseOpenStackNeutronTags(subnet.tags);
    if (!knownKeys.has(`vswitch:${subnet.id}`) && !observedNetworkIds.has(subnet.networkId) && !isOpenStackPlatformTagged(ownTags)) continue;
    remember({
      type: 'vswitch',
      id: subnet.id,
      tags: { ...(networkTagsById.get(subnet.networkId) ?? {}), ...ownTags },
      parentId: subnet.networkId,
      attachedInstanceId: null,
      systemDisk: false,
      raw: { ...subnet, projectId: subnet.projectId ?? session.projectId, verifiedProjectId: session.projectId },
    });
  }

  for (const sg of inProject(await client.listSecurityGroups({ project_id: session.projectId }, region))) {
    const tags = parseOpenStackNeutronTags(sg.tags);
    if ((sg.name === 'default' && !knownKeys.has(`security_group:${sg.id}`)) || (!knownKeys.has(`security_group:${sg.id}`) && !isOpenStackPlatformTagged(tags))) continue;
    remember({
      type: 'security_group',
      id: sg.id,
      tags,
      parentId: null,
      attachedInstanceId: null,
      systemDisk: false,
      raw: { ...sg, projectId: sg.projectId ?? session.projectId, verifiedProjectId: session.projectId },
    });
  }

  const observedRouterIds = new Set<string>();
  const routerTagsById = new Map<string, Record<string, string>>();
  for (const router of inProject(await client.listRouters({ project_id: session.projectId }, region))) {
    const tags = parseOpenStackNeutronTags(router.tags);
    if (!knownKeys.has(`nat_gateway:${router.id}`) && !isOpenStackPlatformTagged(tags)) continue;
    observedRouterIds.add(router.id);
    routerTagsById.set(router.id, tags);
    remember({
      type: 'nat_gateway',
      id: router.id,
      tags,
      parentId: null,
      attachedInstanceId: null,
      systemDisk: false,
      raw: { ...router, projectId: router.projectId ?? session.projectId, verifiedProjectId: session.projectId },
    });
  }

  const ports = inProject(await client.listPorts({ project_id: session.projectId }, region));
  const portsById = new Map(ports.map((port) => [port.id, port]));
  for (const port of ports) {
    const ownTags = parseOpenStackNeutronTags(port.tags);
    if (port.deviceOwner?.startsWith('network:router_interface') && port.deviceId) {
      const routerId = port.deviceId;
      const subnetId = port.fixedIps[0]?.subnetId ?? port.id;
      const compositeId = `${routerId}:${subnetId}`;
      const portCompositeId = `${routerId}:${port.id}`;
      const matchesKnownRoute = knownKeys.has(`route_table:${compositeId}`) || knownKeys.has(`route_table:${portCompositeId}`);
      const matchesKnownSnat = knownKeys.has(`snat_entry:${compositeId}`) || knownKeys.has(`snat_entry:${portCompositeId}`);
      const mergedTags = { ...(routerTagsById.get(routerId) ?? {}), ...(networkTagsById.get(port.networkId) ?? {}), ...ownTags };
      const raw = {
        ...port,
        routerId,
        subnetId: port.fixedIps[0]?.subnetId ?? null,
        portId: port.id,
        projectId: port.projectId ?? session.projectId,
        verifiedProjectId: session.projectId,
      };
      if (matchesKnownSnat) {
        remember({
          type: 'snat_entry',
          id: knownKeys.has(`snat_entry:${portCompositeId}`) ? portCompositeId : compositeId,
          tags: mergedTags,
          parentId: routerId,
          attachedInstanceId: null,
          systemDisk: false,
          raw,
        });
      } else if (matchesKnownRoute || observedRouterIds.has(routerId) || observedNetworkIds.has(port.networkId)) {
        remember({
          type: 'route_table',
          id: knownKeys.has(`route_table:${portCompositeId}`) ? portCompositeId : compositeId,
          tags: mergedTags,
          parentId: routerId,
          attachedInstanceId: null,
          systemDisk: false,
          raw,
        });
      }
      continue;
    }
    const containerPortKind = classifyOpenStackContainerPort({ tags: ownTags, deviceId: port.deviceId, deviceOwner: port.deviceOwner, containerHostServerIds });
    const attachedServerKnown = Boolean(port.deviceId && (knownKeys.has(`ecs:${port.deviceId}`) || inventory.has(`ecs:${port.deviceId}`)));
    if (
      !knownKeys.has(`eni:${port.id}`) &&
      !observedNetworkIds.has(port.networkId) &&
      !attachedServerKnown &&
      !isOpenStackPlatformTagged(ownTags) &&
      containerPortKind === null
    ) {
      continue;
    }
    const isComputeAttached = Boolean(port.deviceOwner?.startsWith('compute:') && port.deviceId);
    remember({
      type: 'eni', id: port.id, tags: { ...(networkTagsById.get(port.networkId) ?? {}), ...ownTags }, parentId: port.networkId,
      attachedInstanceId: isComputeAttached || containerPortKind === 'hotplug' ? (port.deviceId ?? null) : null,
      isPrimary: !knownKeys.has(`eni:${port.id}`) && isComputeAttached && containerPortKind === null, systemDisk: false,
      raw: { ...port, containerPortKind, projectId: port.projectId ?? session.projectId, verifiedProjectId: session.projectId },
    });
  }

  const relevantFips: Array<{ fip: Awaited<ReturnType<typeof client.listFloatingIps>>[number]; tags: Record<string, string> }> = [];
  for (const fip of inProject(await client.listFloatingIps({ project_id: session.projectId }, region))) {
    const tags = parseOpenStackNeutronTags(fip.tags);
    const linkedPort = fip.portId ? portsById.get(fip.portId) : undefined;
    const linkedServerId = linkedPort && linkedPort.deviceOwner?.startsWith('compute:') && linkedPort.deviceId ? linkedPort.deviceId : null;
    const linkedServerKnown = Boolean(linkedServerId && (knownKeys.has(`ecs:${linkedServerId}`) || inventory.has(`ecs:${linkedServerId}`)));
    if (
      !knownKeys.has(`eip:${fip.id}`) &&
      !(fip.portId && inventory.has(`eni:${fip.portId}`)) &&
      !linkedServerKnown &&
      !(fip.routerId && observedRouterIds.has(fip.routerId)) &&
      !isOpenStackPlatformTagged(tags)
    ) {
      continue;
    }
    relevantFips.push({ fip, tags });
    remember({
      type: 'eip', id: fip.id, tags, parentId: fip.routerId ?? null,
      attachedInstanceId: fip.portId && knownKeys.has(`eni:${fip.portId}`) ? fip.portId : (linkedServerId ?? fip.portId ?? null),
      systemDisk: false,
      raw: {
        ...fip,
        networkInterfaceId: fip.portId ?? null,
        resolvedServerId: linkedServerId,
        projectId: fip.projectId ?? session.projectId,
        verifiedProjectId: session.projectId,
      },
    });
  }

  for (const { fip, tags } of relevantFips) {
    let portForwardings = [] as Awaited<ReturnType<typeof client.listPortForwardings>>;
    try {
      portForwardings = await client.listPortForwardings(fip.id, region);
    } catch (error) {
      if (error instanceof OpenStackRequestError && (error.status === 404 || error.status === 400)) continue;
      throw error;
    }
    for (const pf of portForwardings) {
      remember({
        type: 'dnat_entry',
        id: knownKeys.has(`dnat_entry:${pf.id}`) ? pf.id : `${fip.id}:${pf.id}`,
        tags,
        parentId: fip.id,
        attachedInstanceId: null,
        systemDisk: false,
        raw: {
          ...pf,
          floatingIpId: fip.id,
          portForwardingId: pf.id,
          InternalIp: pf.internalIpAddress,
          projectId: fip.projectId ?? session.projectId,
          verifiedProjectId: session.projectId,
        },
      });
    }
  }
  return [...inventory.values()];
}

export async function exactOpenStackPatrolResources(
  account: SystemCloudAccountContext,
  resources: ResourceIdentity[],
  parents: ResourceIdentity[],
): Promise<PatrolCloudResource[]> {
  if (!resources.length) return [];
  const { client, session } = await verifyOpenStackAccountIdentity(account, account.defaultRegion, 'CLOUD_ACCOUNT_IDENTITY_MISMATCH');
  const region = account.defaultRegion;
  const parentKeys = new Set(parents.map((p) => `${p.type}:${p.id}`));
  const result: PatrolCloudResource[] = [];
  const assertSameProject = (projectId?: string | null) => {
    if (projectId && projectId !== session.projectId) throw new Error('CLOUD_ACCOUNT_IDENTITY_MISMATCH');
  };
  const containerHostServerIds = new Set<string>();
  if (resources.some((r) => r.type === 'eni')) {
    try {
      for (const server of await client.listServers({}, region)) {
        if (server.metadata.ContainerHostPoolId?.trim()) containerHostServerIds.add(server.id);
      }
    } catch { /* fallback to port tags alone */ }
  }
  const neutronSimple = async (
    type: PatrolResourceType,
    listFn: () => Promise<Array<{ id: string; projectId?: string | null; tags?: string[]; networkId?: string }>>,
    resourceId: string,
  ) => {
    const item = (await listFn()).find((row) => row.id === resourceId);
    if (!item) return;
    assertSameProject(item.projectId);
    result.push({
      type, id: item.id, tags: parseOpenStackNeutronTags(item.tags), parentId: type === 'vswitch' ? (item.networkId ?? null) : null,
      attachedInstanceId: null, systemDisk: false, raw: { ...item, projectId: item.projectId ?? session.projectId, verifiedProjectId: session.projectId },
    });
  };
  for (const resource of resources) {
    if (resource.type === 'ecs') {
      const server = await client.getServer(resource.id, region);
      if (server) {
        const tags = { ...server.metadata };
        result.push({
          type: 'ecs',
          id: server.id,
          tags,
          parentId: null,
          attachedInstanceId: null,
          systemDisk: false,
          raw: {
            ...server,
            projectId: session.projectId,
            verifiedProjectId: session.projectId,
            containerHostPoolId: tags.ContainerHostPoolId ?? null,
            protectedContainerHost: isProtectedOpenStackContainerHost(tags),
          },
        });
      }
    } else if (resource.type === 'disk') {
      const vol = await client.getVolume(resource.id, region);
      if (vol) {
        result.push({
          type: 'disk',
          id: vol.id,
          tags: { ...vol.metadata },
          parentId: null,
          attachedInstanceId: vol.attachments[0]?.serverId ?? null,
          systemDisk: vol.bootable === true,
          raw: { ...vol, projectId: session.projectId, verifiedProjectId: session.projectId },
        });
      }
    } else if (resource.type === 'vpc') {
      await neutronSimple('vpc', () => client.listNetworks({ id: resource.id, project_id: session.projectId }, region), resource.id);
    } else if (resource.type === 'vswitch') {
      await neutronSimple('vswitch', () => client.listSubnets({ id: resource.id, project_id: session.projectId }, region), resource.id);
    } else if (resource.type === 'security_group') {
      await neutronSimple(
        'security_group',
        () => client.listSecurityGroups({ id: resource.id, project_id: session.projectId }, region),
        resource.id,
      );
    } else if (resource.type === 'nat_gateway') {
      await neutronSimple('nat_gateway', () => client.listRouters({ id: resource.id, project_id: session.projectId }, region), resource.id);
    } else if (resource.type === 'eni') {
      const port = (await client.listPorts({ id: resource.id, project_id: session.projectId }, region)).find((item) => item.id === resource.id);
      if (port) {
        assertSameProject(port.projectId);
        const tags = parseOpenStackNeutronTags(port.tags);
        const containerPortKind = classifyOpenStackContainerPort({ tags, deviceId: port.deviceId, deviceOwner: port.deviceOwner, containerHostServerIds });
        result.push({
          type: 'eni', id: port.id, tags, parentId: port.networkId,
          attachedInstanceId: port.deviceOwner?.startsWith('compute:') || containerPortKind === 'hotplug' ? (port.deviceId ?? null) : null,
          isPrimary: false, systemDisk: false, raw: { ...port, containerPortKind, projectId: port.projectId ?? session.projectId, verifiedProjectId: session.projectId },
        });
      }
    } else if (resource.type === 'eip') {
      const fip = (await client.listFloatingIps({ id: resource.id, project_id: session.projectId }, region)).find((item) => item.id === resource.id);
      if (fip) {
        assertSameProject(fip.projectId);
        let linkedServerId: string | null = null;
        if (fip.portId && !parentKeys.has(`eni:${fip.portId}`)) {
          const linkedPort = (await client.listPorts({ id: fip.portId, project_id: session.projectId }, region)).find((p) => p.id === fip.portId);
          if (linkedPort) {
            assertSameProject(linkedPort.projectId);
            if (linkedPort.deviceOwner?.startsWith('compute:') && linkedPort.deviceId) linkedServerId = linkedPort.deviceId;
          }
        }
        result.push({
          type: 'eip',
          id: fip.id,
          tags: parseOpenStackNeutronTags(fip.tags),
          parentId: fip.routerId ?? null,
          attachedInstanceId: fip.portId && parentKeys.has(`eni:${fip.portId}`) ? fip.portId : (linkedServerId ?? fip.portId ?? null),
          systemDisk: false,
          raw: {
            ...fip,
            networkInterfaceId: fip.portId ?? null,
            resolvedServerId: linkedServerId,
            projectId: fip.projectId ?? session.projectId,
            verifiedProjectId: session.projectId,
          },
        });
      }
    } else if (resource.type === 'dnat_entry') {
      const [maybeFipId, maybePfId] = resource.id.includes(':') ? resource.id.split(':') : [null, resource.id];
      const candidateFipIds = maybeFipId ? [maybeFipId] : parents.filter((p) => p.type === 'eip').map((p) => p.id);
      for (const fipId of candidateFipIds) {
        try {
          const matched = (await client.listPortForwardings(fipId, region)).find((pf) => pf.id === maybePfId);
          if (matched) {
            result.push({
              type: 'dnat_entry',
              id: resource.id,
              tags: {},
              parentId: fipId,
              attachedInstanceId: null,
              systemDisk: false,
              raw: {
                ...matched,
                floatingIpId: fipId,
                portForwardingId: matched.id,
                InternalIp: matched.internalIpAddress,
                projectId: session.projectId,
                verifiedProjectId: session.projectId,
              },
            });
            break;
          }
        } catch (error) {
          if (!(error instanceof OpenStackRequestError && error.status === 404)) throw error;
        }
      }
    } else if (resource.type === 'route_table' || resource.type === 'snat_entry') {
      const [routerId, targetId] = resource.id.split(':');
      if (!routerId || !targetId) continue;
      const matched = (await client.listPorts({ device_id: routerId, project_id: session.projectId }, region)).find(
        (port) => port.deviceOwner?.startsWith('network:router_interface') && (port.id === targetId || port.fixedIps.some((fixed) => fixed.subnetId === targetId)),
      );
      if (matched) {
        assertSameProject(matched.projectId);
        result.push({
          type: resource.type,
          id: resource.id,
          tags: parseOpenStackNeutronTags(matched.tags),
          parentId: routerId,
          attachedInstanceId: null,
          systemDisk: false,
          raw: {
            ...matched,
            routerId,
            subnetId: matched.fixedIps[0]?.subnetId ?? (matched.id !== targetId ? targetId : null),
            portId: matched.id,
            projectId: matched.projectId ?? session.projectId,
            verifiedProjectId: session.projectId,
          },
        });
      }
    }
  }
  return result;
}
