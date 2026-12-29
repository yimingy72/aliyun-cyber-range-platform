import { isIP } from 'node:net';
import { BadGatewayException } from '@nestjs/common';
import type { RangeInstanceRecord } from './admin-record.types';
import { isRegionId, isZoneId } from './cloud-region-discovery';
import {
  extractOpenStackServerIps, isOpenStackCompositeOrUuid, mapOpenStackServerPowerState,
  parseOpenStackNeutronTags, verifyOpenStackAccountIdentity,
} from './openstack-account-client';
import { OpenStackRequestError } from './openstack-client';
import { isOpenStackIdentifier, type OpenStackPort, type OpenStackPortForwarding, type OpenStackServer } from './openstack-types';
import type { SystemCloudAccountContext } from './system-config.service';

export type OpenStackDiagnosticCheck = {
  component: 'compute' | 'port' | 'security_group' | 'router' | 'floating_ip' | 'port_forwarding';
  status: 'ok' | 'warning' | 'error';
  resourceId?: string;
  message: string;
};

function fail(phase: string, reason: string): never {
  throw new BadGatewayException(`OpenStack network diagnostics failed at ${phase}: ${reason}`);
}

function failSanitized(phase: string, error: unknown): never {
  if (error instanceof BadGatewayException) throw error;
  if (error instanceof OpenStackRequestError) fail(phase, `OpenStack API rejected (${error.code})`);
  if (error instanceof Error && error.message === 'CLOUD_ACCOUNT_IDENTITY_MISMATCH') fail(phase, 'CLOUD_ACCOUNT_IDENTITY_MISMATCH');
  fail(phase, 'unexpected OpenStack transport or runtime error');
}

async function runPhase<T>(phase: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    failSanitized(phase, error);
  }
}

function readIdsMap(value: Record<string, string> | null | undefined, phase: string, required = false, allowComposite = false): string[] {
  if (value === null || value === undefined) {
    if (required) fail(phase, 'missing persisted resource IDs');
    return [];
  }
  if (typeof value !== 'object' || Array.isArray(value)) fail(phase, 'invalid persisted resource map');
  const ids = Object.values(value);
  if (ids.length > 200 || (required && !ids.length)) fail(phase, 'unsupported resource count');
  const seen = new Set<string>();
  for (const id of ids) {
    if (!(allowComposite ? isOpenStackCompositeOrUuid(id) : isOpenStackIdentifier(id)) || seen.has(id)) {
      fail(phase, 'invalid or duplicate OpenStack resource identity');
    }
    seen.add(id);
  }
  return ids;
}

function formatSecurityGroupPortRange(rule: Record<string, unknown>): string {
  const min = typeof rule.port_range_min === 'number' ? rule.port_range_min : null;
  const max = typeof rule.port_range_max === 'number' ? rule.port_range_max : null;
  return min !== null ? `${min}/${max ?? min}` : '-1/-1';
}

function ownershipMismatch(tags: Record<string, string>, instance: RangeInstanceRecord, accountUid: string): boolean {
  return (tags.RangeInstanceId !== undefined && tags.RangeInstanceId !== instance.id) ||
    (tags.CloudAccountUid !== undefined && tags.CloudAccountUid !== accountUid) ||
    Boolean(instance.ownerUserId && tags.PlatformUserId !== undefined && tags.PlatformUserId !== instance.ownerUserId);
}

/** Read-only OpenStack Nova + Neutron network topology diagnostics adapter. */
export async function readOpenStackRangeNetworkDiagnostics(instance: RangeInstanceRecord, account: SystemCloudAccountContext) {
  const summary = instance.resourceSummary;
  const frozen = summary?.executionContext;
  if (
    !summary || summary.mode !== 'opentofu' || instance.instanceMode !== 'range' || instance.cloudProvider !== 'openstack' ||
    !frozen || frozen.provider !== 'openstack' || account.provider !== 'openstack' || !account.accountUidResolved ||
    !account.providerConfig || frozen.cloudAccountContextId !== account.cloudAccountContextId ||
    frozen.cloudAccountUid !== account.accountUid || frozen.regionId !== account.defaultRegion
  ) fail('context', 'frozen OpenStack provider/account/context/region mismatch');
  if (!isRegionId(frozen.regionId, 'openstack')) fail('context', 'invalid OpenStack regionId');
  if (frozen.zoneId && !isZoneId(frozen.zoneId, frozen.regionId, 'openstack')) fail('context', 'invalid OpenStack availability zone');

  const { client, session } = await runPhase('authenticate', () => verifyOpenStackAccountIdentity(account, frozen.regionId, 'CLOUD_ACCOUNT_IDENTITY_MISMATCH'));

  const vpcId = summary.vpcId ? String(summary.vpcId).trim() : null;
  if (vpcId && !isOpenStackIdentifier(vpcId)) fail('scope', 'invalid OpenStack network ID');
  const hostIds = readIdsMap(summary.hostIds, 'scope.hostIds', true);
  const subnetIds = readIdsMap(summary.subnetIds, 'scope.subnetIds');
  const persistedSgIds = readIdsMap(summary.securityGroupIds, 'scope.securityGroupIds');
  const persistedSecondaryPortIds = readIdsMap(summary.secondaryNetworkInterfaceIds, 'scope.secondaryNetworkInterfaceIds');
  const persistedRouterIds = readIdsMap(summary.natGatewayIds, 'scope.natGatewayIds');
  const persistedFipIds = [
    ...new Set([
      ...readIdsMap(summary.eipAllocationIds, 'scope.eipAllocationIds'),
      ...(summary.eipAllocationId ? (isOpenStackIdentifier(summary.eipAllocationId) ? [summary.eipAllocationId] : fail('scope', 'invalid persisted Floating IP ID')) : []),
    ]),
  ];
  const persistedDnatIds = readIdsMap(summary.dnatEntryIds, 'scope.dnatEntryIds', false, true);
  const checks: OpenStackDiagnosticCheck[] = [];

  const listedServers = await runPhase('listServers', () => client.listServers({}, frozen.regionId));
  const serversById = new Map<string, OpenStackServer>(listedServers.map((s) => [s.id, s]));
  for (const hostId of hostIds) {
    if (!serversById.has(hostId)) {
      const direct = await runPhase('getServer', () => client.getServer(hostId, frozen.regionId));
      if (direct) serversById.set(direct.id, direct);
    }
  }

  const hostEntries = Object.entries(summary.hostIds ?? {});
  const hostIdSet = new Set(hostIds);
  const networkIds = new Set<string>(vpcId ? [vpcId] : []);
  if (subnetIds.length > 0) {
    const subnets = await runPhase('listSubnets', () => client.listSubnets({ project_id: session.projectId }, frozen.regionId));
    const subnetIdSet = new Set(subnetIds);
    for (const subnet of subnets) if (subnetIdSet.has(subnet.id) && subnet.networkId) networkIds.add(subnet.networkId);
  }

  const observedPortsById = new Map<string, OpenStackPort>();
  await runPhase('listPorts', async () => {
    if (networkIds.size > 0) {
      for (const netId of networkIds) {
        for (const port of await client.listPorts({ network_id: netId, project_id: session.projectId }, frozen.regionId)) {
          observedPortsById.set(port.id, port);
        }
      }
    } else {
      for (const port of await client.listPorts({ project_id: session.projectId }, frozen.regionId)) observedPortsById.set(port.id, port);
    }
  });
  const allPorts = [...observedPortsById.values()];
  const relevantPorts = allPorts.filter((p) => (p.deviceId && hostIdSet.has(p.deviceId)) || persistedSecondaryPortIds.includes(p.id) || networkIds.has(p.networkId));
  const portsById = new Map<string, OpenStackPort>(relevantPorts.map((p) => [p.id, p]));
  const portsByHost = new Map<string, OpenStackPort[]>();
  for (const port of relevantPorts) {
    if (port.deviceId && hostIdSet.has(port.deviceId)) {
      const list = portsByHost.get(port.deviceId) ?? [];
      list.push(port);
      portsByHost.set(port.deviceId, list);
    }
  }

  const instances = hostEntries.map(([nodeId, instanceId]) => {
    const server = serversById.get(instanceId);
    if (!server) {
      checks.push({ component: 'compute', status: 'error', resourceId: instanceId, message: `节点 ${nodeId}（${instanceId}）在 Nova 中不存在。` });
      return {
        nodeId, instanceId, status: 'NotFound', rawStatus: 'NOT_FOUND', instanceType: 'unknown',
        privateIp: null as string | null, floatingIps: [] as string[], vswitchId: null as string | null,
        securityGroupIds: [] as string[], networkInterfaceIds: [] as string[], online: false,
      };
    }
    if (ownershipMismatch(server.metadata, instance, frozen.cloudAccountUid)) fail('listServers', `Nova server ${instanceId} ownership metadata mismatch`);
    const mapped = mapOpenStackServerPowerState(server);
    const online = server.status.toUpperCase() === 'ACTIVE';
    checks.push({
      component: 'compute', status: online ? 'ok' : server.status.toUpperCase() === 'ERROR' ? 'error' : 'warning',
      resourceId: instanceId, message: online ? `节点 ${nodeId} 运行中（ACTIVE）。` : `节点 ${nodeId} 状态异常或未开机（${server.status}）。`,
    });

    const { floatingIps, fixedIps } = extractOpenStackServerIps(server);
    const attachedPorts = portsByHost.get(instanceId) ?? [];
    const portFixedIps = attachedPorts.flatMap((p) => p.fixedIps.map((f) => f.ipAddress));
    const portSgIds = [...new Set(attachedPorts.flatMap((p) => p.securityGroups))];
    checks.push(!attachedPorts.length
      ? { component: 'port', status: 'error', resourceId: instanceId, message: `节点 ${nodeId} 未在 Neutron 中找到已挂载网卡（Port）。` }
      : fixedIps.length && !fixedIps.every((addr) => portFixedIps.includes(addr))
        ? { component: 'port', status: 'warning', resourceId: instanceId, message: `节点 ${nodeId} Nova 固定 IP 与 Neutron Port 固定 IP 不完全一致。` }
        : { component: 'port', status: 'ok', resourceId: instanceId, message: `节点 ${nodeId} 挂载 ${attachedPorts.length} 张 Neutron 网卡，IP 匹配正常。` });

    return {
      nodeId, instanceId, status: mapped.status, rawStatus: server.status,
      instanceType: server.flavor?.originalName ?? server.flavor?.id ?? 'unknown',
      privateIp: fixedIps[0] ?? portFixedIps[0] ?? null, floatingIps,
      vswitchId: attachedPorts[0]?.fixedIps[0]?.subnetId ?? null,
      securityGroupIds: portSgIds, networkInterfaceIds: attachedPorts.map((p) => p.id), online,
    };
  });

  const networkInterfaces = [...portsByHost.entries()].flatMap(([instanceId, ports]) => {
    const server = serversById.get(instanceId);
    const serverFixedIps = server ? extractOpenStackServerIps(server).fixedIps : [];
    return ports.map((port, index) => {
      const privateIps = port.fixedIps
        .filter((i) => Boolean(i.ipAddress && isIP(i.ipAddress)))
        .map((i, idx) => ({ privateIp: i.ipAddress, primary: idx === 0 }));
      const ipMatched = privateIps.length > 0 && (serverFixedIps.length === 0 || privateIps.some((i) => serverFixedIps.includes(i.privateIp)));
      if (port.status && port.status.toUpperCase() !== 'ACTIVE') {
        checks.push({ component: 'port', status: 'warning', resourceId: port.id, message: `Neutron Port ${port.id} 状态为 ${port.status}。` });
      }
      return {
        networkInterfaceId: port.id, type: persistedSecondaryPortIds.includes(port.id) ? 'Secondary' : index === 0 ? 'Primary' : 'Secondary',
        instanceId, deviceIndex: index, privateIp: privateIps[0]?.privateIp ?? null, privateIps,
        vswitchId: port.fixedIps[0]?.subnetId ?? null, vpcId: port.networkId, securityGroupIds: port.securityGroups,
        macAddress: port.macAddress ?? null, sourceDestCheck: null, status: port.status ?? 'UNKNOWN', ipMatched,
      };
    });
  });

  const allSecurityGroups = await runPhase('listSecurityGroups', () => client.listSecurityGroups({ project_id: session.projectId }, frozen.regionId));
  const targetSgIds = new Set<string>([...persistedSgIds, ...networkInterfaces.flatMap((nic) => nic.securityGroupIds)]);
  const securityGroups = allSecurityGroups.filter((sg) => targetSgIds.has(sg.id)).map((sg) => {
    if (ownershipMismatch(parseOpenStackNeutronTags(sg.tags), instance, frozen.cloudAccountUid)) fail('listSecurityGroups', `Security group ${sg.id} ownership tag mismatch`);
    const rules = sg.securityGroupRules.map((rule) => ({
      direction: rule.direction === 'egress' ? 'egress' : 'ingress',
      protocol: typeof rule.protocol === 'string' && rule.protocol ? rule.protocol : 'all',
      portRange: formatSecurityGroupPortRange(rule),
      cidr: typeof rule.remote_ip_prefix === 'string' ? rule.remote_ip_prefix : null,
      ethertype: typeof rule.ethertype === 'string' ? rule.ethertype : null,
      remoteGroupId: typeof rule.remote_group_id === 'string' ? rule.remote_group_id : null,
      policy: 'ACCEPT', priority: 1,
    }));
    checks.push({
      component: 'security_group', status: rules.length > 0 ? 'ok' : 'warning', resourceId: sg.id,
      message: rules.length > 0 ? `安全组 ${sg.name || sg.id} 已配置 ${rules.length} 条规则。` : `安全组 ${sg.name || sg.id} 未包含任何规则。`,
    });
    return { securityGroupId: sg.id, name: sg.name, innerAccessPolicy: null, rules };
  });
  for (const id of persistedSgIds) {
    if (!securityGroups.some((sg) => sg.securityGroupId === id)) {
      checks.push({ component: 'security_group', status: 'error', resourceId: id, message: `持久化安全组 ${id} 在 Neutron 中不存在。` });
    }
  }

  const allRouters = await runPhase('listRouters', () => client.listRouters({ project_id: session.projectId }, frozen.regionId));
  const routerPortRouterIds = new Set(
    allPorts
      .filter((p) => p.deviceOwner?.startsWith('network:router_interface') && p.deviceId && (networkIds.has(p.networkId) || p.fixedIps.some((f) => subnetIds.includes(f.subnetId))))
      .map((p) => p.deviceId!),
  );
  const relevantRouters = allRouters.filter(
    (r) =>
      persistedRouterIds.includes(r.id) ||
      routerPortRouterIds.has(r.id) ||
      parseOpenStackNeutronTags(r.tags).RangeInstanceId === instance.id,
  );
  for (const id of persistedRouterIds) {
    if (!relevantRouters.some((r) => r.id === id)) {
      checks.push({ component: 'router', status: 'error', resourceId: id, message: `持久化路由器 ${id} 在 Neutron 中不存在。` });
    }
  }

  const allFloatingIps = await runPhase('listFloatingIps', () => client.listFloatingIps({ project_id: session.projectId }, frozen.regionId));
  const routerIdSet = new Set(relevantRouters.map((r) => r.id));
  const relevantFloatingIps = allFloatingIps.filter(
    (fip) =>
      persistedFipIds.includes(fip.id) ||
      (fip.portId && portsById.has(fip.portId)) ||
      (fip.routerId && routerIdSet.has(fip.routerId)) ||
      parseOpenStackNeutronTags(fip.tags).RangeInstanceId === instance.id,
  );
  for (const id of persistedFipIds) {
    if (!relevantFloatingIps.some((f) => f.id === id)) {
      checks.push({ component: 'floating_ip', status: 'error', resourceId: id, message: `持久化 Floating IP ${id} 在 Neutron 中不存在。` });
    }
  }

  const eipAddresses = relevantFloatingIps.map((fip) => {
    if (ownershipMismatch(parseOpenStackNeutronTags(fip.tags), instance, frozen.cloudAccountUid)) fail('listFloatingIps', `Floating IP ${fip.id} ownership tag mismatch`);
    const st = fip.status?.toUpperCase();
    const fipActive = !fip.status || st === 'ACTIVE' || st === 'DOWN';
    checks.push({
      component: 'floating_ip', status: st === 'ACTIVE' ? 'ok' : fipActive ? 'warning' : 'error', resourceId: fip.id,
      message: st === 'ACTIVE' ? `Floating IP ${fip.floatingIpAddress} 状态正常（ACTIVE）。` : `Floating IP ${fip.floatingIpAddress} 当前状态为 ${fip.status ?? 'UNKNOWN'}。`,
    });
    return {
      allocationId: fip.id, ipAddress: fip.floatingIpAddress, fixedIpAddress: fip.fixedIpAddress ?? null,
      status: fip.status ?? 'UNKNOWN', instanceId: fip.portId ? (portsById.get(fip.portId)?.deviceId ?? null) : null,
      networkInterfaceId: fip.portId ?? null, routerId: fip.routerId ?? null,
    };
  });

  const forwardEntries: Array<{
    forwardEntryId: string; natGatewayId: string | null; floatingIpId: string; protocol: string;
    externalIp: string; externalPort: string; internalIp: string; internalPort: string; internalPortId: string; status: string;
  }> = [];
  for (const fip of relevantFloatingIps) {
    let pfs: OpenStackPortForwarding[] = [];
    try {
      pfs = await client.listPortForwardings(fip.id, frozen.regionId);
    } catch (error) {
      if (error instanceof OpenStackRequestError && (error.status === 404 || error.status === 400)) {
        if (persistedDnatIds.some((id) => id.startsWith(`${fip.id}:`))) {
          checks.push({ component: 'port_forwarding', status: 'error', resourceId: fip.id, message: `Floating IP ${fip.floatingIpAddress} 端口转发查询失败（${error.code}）。` });
        }
        continue;
      }
      failSanitized('listPortForwardings', error);
    }
    for (const pf of pfs) {
      const targetIpMatched = Boolean(portsById.get(pf.internalPortId)?.fixedIps.some((f) => f.ipAddress === pf.internalIpAddress));
      const entryId = `${fip.id}:${pf.id}`;
      checks.push({
        component: 'port_forwarding', status: targetIpMatched ? 'ok' : 'warning', resourceId: entryId,
        message: targetIpMatched
          ? `DNAT ${pf.protocol.toUpperCase()} ${fip.floatingIpAddress}:${pf.externalPort} -> ${pf.internalIpAddress}:${pf.internalPort} 映射健康。`
          : `DNAT ${pf.protocol.toUpperCase()} ${fip.floatingIpAddress}:${pf.externalPort} 目标端口或私网 IP 未匹配已观测网卡。`,
      });
      forwardEntries.push({
        forwardEntryId: entryId, natGatewayId: fip.routerId ?? relevantRouters[0]?.id ?? null, floatingIpId: fip.id,
        protocol: pf.protocol.toUpperCase(), externalIp: fip.floatingIpAddress, externalPort: String(pf.externalPort),
        internalIp: pf.internalIpAddress, internalPort: String(pf.internalPort), internalPortId: pf.internalPortId,
        status: targetIpMatched ? 'Available' : 'Degraded',
      });
    }
  }
  for (const id of persistedDnatIds) {
    if (!forwardEntries.some((e) => e.forwardEntryId === id || e.forwardEntryId.endsWith(`:${id}`))) {
      checks.push({ component: 'port_forwarding', status: 'error', resourceId: id, message: `持久化 DNAT 端口转发规则 ${id} 未在 Neutron 中找到。` });
    }
  }

  const natGateways = relevantRouters.map((router) => {
    if (ownershipMismatch(parseOpenStackNeutronTags(router.tags), instance, frozen.cloudAccountUid)) fail('listRouters', `Router ${router.id} ownership tag mismatch`);
    const routerActive = router.status?.toUpperCase() === 'ACTIVE' && router.adminStateUp !== false;
    checks.push({
      component: 'router', status: routerActive ? 'ok' : 'error', resourceId: router.id,
      message: routerActive ? `路由器 ${router.name || router.id} 运行正常（ACTIVE）。` : `路由器 ${router.name || router.id} 状态异常（${router.status ?? 'UNKNOWN'}）。`,
    });
    const ipAssociations = [
      ...relevantFloatingIps.filter((f) => f.routerId === router.id).map((f) => ({ allocationId: f.id, ipAddress: f.floatingIpAddress, usingStatus: f.status ?? 'UNKNOWN' })),
      ...(router.externalGatewayInfo?.externalFixedIps ?? [])
        .filter((item): item is { subnetId?: string; ipAddress: string } => Boolean(item.ipAddress))
        .map((item) => ({ allocationId: item.subnetId ?? router.externalGatewayInfo!.networkId, ipAddress: item.ipAddress, usingStatus: 'Gateway' })),
    ];
    return {
      natGatewayId: router.id, name: router.name, status: router.status ?? 'UNKNOWN', natType: 'NeutronRouter',
      vswitchId: null as string | null, privateIp: null as string | null,
      externalNetworkId: router.externalGatewayInfo?.networkId ?? null, enableSnat: router.externalGatewayInfo?.enableSnat ?? null,
      ipAssociations, forwardTableIds: [] as string[], snatTableIds: [] as string[],
    };
  });

  const snatEntries = relevantRouters
    .filter((r) => Boolean(r.externalGatewayInfo?.networkId) && r.externalGatewayInfo?.enableSnat !== false)
    .map((r) => ({
      snatEntryId: `${r.id}:snat`, natGatewayId: r.id, sourceVswitchId: subnetIds[0] ?? null, sourceCidr: null as string | null,
      snatIp: r.externalGatewayInfo?.externalFixedIps?.map((i) => i.ipAddress).filter(Boolean).join(',') || null,
      status: r.status ?? 'UNKNOWN',
    }));

  return {
    status: 'succeeded' as const, provider: 'openstack' as const, checkedAt: new Date().toISOString(),
    regionId: frozen.regionId, cloudAccountUid: frozen.cloudAccountUid, cloudAccountContextId: frozen.cloudAccountContextId,
    vpcId, instances, networkInterfaces, natGateways, forwardEntries, snatEntries,
    routeTables: [], networkAcls: [], securityGroups, eipAddresses,
    health: { healthy: checks.every((c) => c.status === 'ok'), checks },
    guestConfigurationVerified: false,
    notes: ['OpenStack diagnostics inspect Nova servers and Neutron ports, security groups, routers, floating IPs, and port forwardings.'],
  };
}
