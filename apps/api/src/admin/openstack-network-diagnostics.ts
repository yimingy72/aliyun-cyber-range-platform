import { isIP } from 'node:net';
import { BadGatewayException } from '@nestjs/common';
import type { RangeInstanceRecord } from './admin-record.types';
import { isRegionId, isZoneId } from './cloud-region-discovery';
import {
  extractOpenStackServerIps,
  isOpenStackCompositeOrUuid,
  mapOpenStackServerPowerState,
  parseOpenStackNeutronTags,
  verifyOpenStackAccountIdentity,
} from './openstack-account-client';
import { OpenStackRequestError } from './openstack-client';
import {
  isOpenStackIdentifier,
  type OpenStackFloatingIp,
  type OpenStackPort,
  type OpenStackPortForwarding,
  type OpenStackRouter,
  type OpenStackSecurityGroup,
  type OpenStackServer,
} from './openstack-types';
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
  if (error instanceof BadGatewayException) {
    throw error;
  }
  if (error instanceof OpenStackRequestError) {
    fail(phase, `OpenStack API rejected (${error.code})`);
  }
  if (error instanceof Error && error.message === 'CLOUD_ACCOUNT_IDENTITY_MISMATCH') {
    fail(phase, 'CLOUD_ACCOUNT_IDENTITY_MISMATCH');
  }
  fail(phase, 'unexpected OpenStack transport or runtime error');
}

function readIdsMap(
  value: Record<string, string> | null | undefined,
  phase: string,
  required = false,
  allowComposite = false,
): string[] {
  if (value === null || value === undefined) {
    if (required) fail(phase, 'missing persisted resource IDs');
    return [];
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    fail(phase, 'invalid persisted resource map');
  }
  const ids = Object.values(value);
  if (ids.length > 200 || (required && !ids.length)) {
    fail(phase, 'unsupported resource count');
  }
  const seen = new Set<string>();
  for (const id of ids) {
    const valid = allowComposite ? isOpenStackCompositeOrUuid(id) : isOpenStackIdentifier(id);
    if (!valid || seen.has(id)) {
      fail(phase, 'invalid or duplicate OpenStack resource identity');
    }
    seen.add(id);
  }
  return ids;
}

function formatSecurityGroupPortRange(rule: Record<string, unknown>): string {
  const min = typeof rule.port_range_min === 'number' ? rule.port_range_min : null;
  const max = typeof rule.port_range_max === 'number' ? rule.port_range_max : null;
  if (min !== null && max !== null) return `${min}/${max}`;
  if (min !== null) return `${min}/${min}`;
  return '-1/-1';
}

function ownershipMismatch(
  tags: Record<string, string>,
  instance: RangeInstanceRecord,
  accountUid: string,
): boolean {
  if (tags.RangeInstanceId !== undefined && tags.RangeInstanceId !== instance.id) return true;
  if (tags.CloudAccountUid !== undefined && tags.CloudAccountUid !== accountUid) return true;
  if (instance.ownerUserId && tags.PlatformUserId !== undefined && tags.PlatformUserId !== instance.ownerUserId) {
    return true;
  }
  return false;
}

/** Read-only OpenStack Nova + Neutron network topology diagnostics adapter. */
export async function readOpenStackRangeNetworkDiagnostics(
  instance: RangeInstanceRecord,
  account: SystemCloudAccountContext,
) {
  const summary = instance.resourceSummary;
  const frozen = summary?.executionContext;
  if (
    !summary ||
    summary.mode !== 'opentofu' ||
    instance.instanceMode !== 'range' ||
    instance.cloudProvider !== 'openstack' ||
    !frozen ||
    frozen.provider !== 'openstack' ||
    account.provider !== 'openstack' ||
    !account.accountUidResolved ||
    !account.providerConfig ||
    frozen.cloudAccountContextId !== account.cloudAccountContextId ||
    frozen.cloudAccountUid !== account.accountUid ||
    frozen.regionId !== account.defaultRegion
  ) {
    fail('context', 'frozen OpenStack provider/account/context/region mismatch');
  }
  if (!isRegionId(frozen.regionId, 'openstack')) {
    fail('context', 'invalid OpenStack regionId');
  }
  if (frozen.zoneId && !isZoneId(frozen.zoneId, frozen.regionId, 'openstack')) {
    fail('context', 'invalid OpenStack availability zone');
  }

  let client;
  let session;
  try {
    ({ client, session } = await verifyOpenStackAccountIdentity(
      account,
      frozen.regionId,
      'CLOUD_ACCOUNT_IDENTITY_MISMATCH',
    ));
  } catch (error) {
    failSanitized('authenticate', error);
  }

  const vpcId = summary.vpcId ? String(summary.vpcId).trim() : null;
  if (vpcId && !isOpenStackIdentifier(vpcId)) {
    fail('scope', 'invalid OpenStack network ID');
  }
  const hostIds = readIdsMap(summary.hostIds, 'scope.hostIds', true);
  const subnetIds = readIdsMap(summary.subnetIds, 'scope.subnetIds');
  const persistedSgIds = readIdsMap(summary.securityGroupIds, 'scope.securityGroupIds');
  const persistedSecondaryPortIds = readIdsMap(
    summary.secondaryNetworkInterfaceIds,
    'scope.secondaryNetworkInterfaceIds',
  );
  const persistedRouterIds = readIdsMap(summary.natGatewayIds, 'scope.natGatewayIds');
  const persistedFipIds = [
    ...new Set([
      ...readIdsMap(summary.eipAllocationIds, 'scope.eipAllocationIds'),
      ...(summary.eipAllocationId
        ? isOpenStackIdentifier(summary.eipAllocationId)
          ? [summary.eipAllocationId]
          : fail('scope', 'invalid persisted Floating IP ID')
        : []),
    ]),
  ];
  const persistedDnatIds = readIdsMap(summary.dnatEntryIds, 'scope.dnatEntryIds', false, true);

  const checks: OpenStackDiagnosticCheck[] = [];

  // 1. Nova Servers (listServers + getServer fallback)
  let listedServers: OpenStackServer[] = [];
  try {
    listedServers = await client.listServers({}, frozen.regionId);
  } catch (error) {
    failSanitized('listServers', error);
  }
  const serversById = new Map<string, OpenStackServer>(listedServers.map((s) => [s.id, s]));
  for (const hostId of hostIds) {
    if (!serversById.has(hostId)) {
      try {
        const direct = await client.getServer(hostId, frozen.regionId);
        if (direct) serversById.set(direct.id, direct);
      } catch (error) {
        failSanitized('getServer', error);
      }
    }
  }

  const hostEntries = Object.entries(summary.hostIds ?? {});
  const hostIdSet = new Set(hostIds);

  // 2. Discover all involved Neutron network IDs (multi-network ranges span multiple networks via subnets)
  const networkIds = new Set<string>(vpcId ? [vpcId] : []);
  if (subnetIds.length > 0) {
    try {
      const subnets = await client.listSubnets({ project_id: session.projectId }, frozen.regionId);
      const subnetIdSet = new Set(subnetIds);
      for (const subnet of subnets) {
        if (subnetIdSet.has(subnet.id) && subnet.networkId) {
          networkIds.add(subnet.networkId);
        }
      }
    } catch (error) {
      failSanitized('listSubnets', error);
    }
  }

  // 3. Neutron Ports across all involved networks (plus host device_id fallback if any host is on an unlisted network)
  const observedPortsById = new Map<string, OpenStackPort>();
  try {
    if (networkIds.size > 0) {
      for (const netId of networkIds) {
        const netPorts = await client.listPorts(
          { network_id: netId, project_id: session.projectId },
          frozen.regionId,
        );
        for (const port of netPorts) observedPortsById.set(port.id, port);
      }
    } else {
      const projectPorts = await client.listPorts({ project_id: session.projectId }, frozen.regionId);
      for (const port of projectPorts) observedPortsById.set(port.id, port);
    }
  } catch (error) {
    failSanitized('listPorts', error);
  }
  const allPorts = [...observedPortsById.values()];

  const relevantPorts = allPorts.filter(
    (port) =>
      (port.deviceId && hostIdSet.has(port.deviceId)) ||
      persistedSecondaryPortIds.includes(port.id) ||
      networkIds.has(port.networkId),
  );
  const portsById = new Map<string, OpenStackPort>(relevantPorts.map((port) => [port.id, port]));
  const portsByHost = new Map<string, OpenStackPort[]>();
  for (const port of relevantPorts) {
    if (port.deviceId && hostIdSet.has(port.deviceId)) {
      const list = portsByHost.get(port.deviceId) ?? [];
      list.push(port);
      portsByHost.set(port.deviceId, list);
    }
  }

  // Build instances & check online state + port IP matching
  const instances = hostEntries.map(([nodeId, instanceId]) => {
    const server = serversById.get(instanceId);
    if (!server) {
      checks.push({
        component: 'compute',
        status: 'error',
        resourceId: instanceId,
        message: `节点 ${nodeId}（${instanceId}）在 Nova 中不存在。`,
      });
      return {
        nodeId,
        instanceId,
        status: 'NotFound',
        rawStatus: 'NOT_FOUND',
        instanceType: 'unknown',
        privateIp: null as string | null,
        floatingIps: [] as string[],
        vswitchId: null as string | null,
        securityGroupIds: [] as string[],
        networkInterfaceIds: [] as string[],
        online: false,
      };
    }

    if (ownershipMismatch(server.metadata, instance, frozen.cloudAccountUid)) {
      fail('listServers', `Nova server ${instanceId} ownership metadata mismatch`);
    }

    const mapped = mapOpenStackServerPowerState(server);
    const online = server.status.toUpperCase() === 'ACTIVE';
    checks.push({
      component: 'compute',
      status: online ? 'ok' : server.status.toUpperCase() === 'ERROR' ? 'error' : 'warning',
      resourceId: instanceId,
      message: online
        ? `节点 ${nodeId} 运行中（ACTIVE）。`
        : `节点 ${nodeId} 状态异常或未开机（${server.status}）。`,
    });

    const { floatingIps, fixedIps } = extractOpenStackServerIps(server);
    const attachedPorts = portsByHost.get(instanceId) ?? [];
    const portFixedIps = attachedPorts.flatMap((p) => p.fixedIps.map((f) => f.ipAddress));
    const portSgIds = [...new Set(attachedPorts.flatMap((p) => p.securityGroups))];
    const primarySubnetId = attachedPorts[0]?.fixedIps[0]?.subnetId ?? null;

    if (!attachedPorts.length) {
      checks.push({
        component: 'port',
        status: 'error',
        resourceId: instanceId,
        message: `节点 ${nodeId} 未在 Neutron 中找到已挂载网卡（Port）。`,
      });
    } else if (fixedIps.length && !fixedIps.every((addr) => portFixedIps.includes(addr))) {
      checks.push({
        component: 'port',
        status: 'warning',
        resourceId: instanceId,
        message: `节点 ${nodeId} Nova 固定 IP 与 Neutron Port 固定 IP 不完全一致。`,
      });
    } else {
      checks.push({
        component: 'port',
        status: 'ok',
        resourceId: instanceId,
        message: `节点 ${nodeId} 挂载 ${attachedPorts.length} 张 Neutron 网卡，IP 匹配正常。`,
      });
    }

    return {
      nodeId,
      instanceId,
      status: mapped.status,
      rawStatus: server.status,
      instanceType: server.flavor?.originalName ?? server.flavor?.id ?? 'unknown',
      privateIp: fixedIps[0] ?? portFixedIps[0] ?? null,
      floatingIps,
      vswitchId: primarySubnetId,
      securityGroupIds: portSgIds,
      networkInterfaceIds: attachedPorts.map((p) => p.id),
      online,
    };
  });

  const networkInterfaces = [...portsByHost.entries()].flatMap(([instanceId, ports]) => {
    const server = serversById.get(instanceId);
    const serverFixedIps = server ? extractOpenStackServerIps(server).fixedIps : [];
    return ports.map((port, index) => {
      const privateIps = port.fixedIps
        .filter((item) => Boolean(item.ipAddress && isIP(item.ipAddress)))
        .map((item, ipIndex) => ({ privateIp: item.ipAddress, primary: ipIndex === 0 }));
      const ipMatched =
        privateIps.length > 0 &&
        (serverFixedIps.length === 0 || privateIps.some((item) => serverFixedIps.includes(item.privateIp)));
      const isSecondary = persistedSecondaryPortIds.includes(port.id);
      if (port.status && port.status.toUpperCase() !== 'ACTIVE') {
        checks.push({
          component: 'port',
          status: 'warning',
          resourceId: port.id,
          message: `Neutron Port ${port.id} 状态为 ${port.status}。`,
        });
      }
      return {
        networkInterfaceId: port.id,
        type: isSecondary ? 'Secondary' : index === 0 ? 'Primary' : 'Secondary',
        instanceId,
        deviceIndex: index,
        privateIp: privateIps[0]?.privateIp ?? null,
        privateIps,
        vswitchId: port.fixedIps[0]?.subnetId ?? null,
        vpcId: port.networkId,
        securityGroupIds: port.securityGroups,
        macAddress: port.macAddress ?? null,
        sourceDestCheck: null,
        status: port.status ?? 'UNKNOWN',
        ipMatched,
      };
    });
  });

  // 3. Neutron Security Groups
  let allSecurityGroups: OpenStackSecurityGroup[];
  try {
    allSecurityGroups = await client.listSecurityGroups({ project_id: session.projectId }, frozen.regionId);
  } catch (error) {
    failSanitized('listSecurityGroups', error);
  }
  const targetSgIds = new Set<string>([
    ...persistedSgIds,
    ...networkInterfaces.flatMap((nic) => nic.securityGroupIds),
  ]);
  const securityGroups = allSecurityGroups
    .filter((sg) => targetSgIds.has(sg.id))
    .map((sg) => {
      const sgTags = parseOpenStackNeutronTags(sg.tags);
      if (ownershipMismatch(sgTags, instance, frozen.cloudAccountUid)) {
        fail('listSecurityGroups', `Security group ${sg.id} ownership tag mismatch`);
      }
      const rules = sg.securityGroupRules.map((rule) => ({
        direction: rule.direction === 'egress' ? 'egress' : 'ingress',
        protocol: typeof rule.protocol === 'string' && rule.protocol ? rule.protocol : 'all',
        portRange: formatSecurityGroupPortRange(rule),
        cidr: typeof rule.remote_ip_prefix === 'string' ? rule.remote_ip_prefix : null,
        ethertype: typeof rule.ethertype === 'string' ? rule.ethertype : null,
        remoteGroupId: typeof rule.remote_group_id === 'string' ? rule.remote_group_id : null,
        policy: 'ACCEPT',
        priority: 1,
      }));
      checks.push({
        component: 'security_group',
        status: rules.length > 0 ? 'ok' : 'warning',
        resourceId: sg.id,
        message: rules.length > 0
          ? `安全组 ${sg.name || sg.id} 已配置 ${rules.length} 条规则。`
          : `安全组 ${sg.name || sg.id} 未包含任何规则。`,
      });
      return {
        securityGroupId: sg.id,
        name: sg.name,
        innerAccessPolicy: null,
        rules,
      };
    });
  for (const expectedSgId of persistedSgIds) {
    if (!securityGroups.some((sg) => sg.securityGroupId === expectedSgId)) {
      checks.push({
        component: 'security_group',
        status: 'error',
        resourceId: expectedSgId,
        message: `持久化安全组 ${expectedSgId} 在 Neutron 中不存在。`,
      });
    }
  }

  // 4. Neutron Routers
  let allRouters: OpenStackRouter[];
  try {
    allRouters = await client.listRouters({ project_id: session.projectId }, frozen.regionId);
  } catch (error) {
    failSanitized('listRouters', error);
  }
  const routerPortRouterIds = new Set(
    allPorts
      .filter(
        (port) =>
          port.deviceOwner?.startsWith('network:router_interface') &&
          port.deviceId &&
          (networkIds.has(port.networkId) ||
            port.fixedIps.some((fixed) => subnetIds.includes(fixed.subnetId))),
      )
      .map((port) => port.deviceId!),
  );
  const relevantRouters = allRouters.filter((router) => {
    if (persistedRouterIds.includes(router.id) || routerPortRouterIds.has(router.id)) return true;
    const tags = parseOpenStackNeutronTags(router.tags);
    return tags.RangeInstanceId === instance.id;
  });
  for (const expectedRouterId of persistedRouterIds) {
    if (!relevantRouters.some((r) => r.id === expectedRouterId)) {
      checks.push({
        component: 'router',
        status: 'error',
        resourceId: expectedRouterId,
        message: `持久化路由器 ${expectedRouterId} 在 Neutron 中不存在。`,
      });
    }
  }

  // 5. Neutron Floating IPs
  let allFloatingIps: OpenStackFloatingIp[];
  try {
    allFloatingIps = await client.listFloatingIps({ project_id: session.projectId }, frozen.regionId);
  } catch (error) {
    failSanitized('listFloatingIps', error);
  }
  const routerIdSet = new Set(relevantRouters.map((r) => r.id));
  const relevantFloatingIps = allFloatingIps.filter((fip) => {
    if (persistedFipIds.includes(fip.id)) return true;
    if (fip.portId && portsById.has(fip.portId)) return true;
    if (fip.routerId && routerIdSet.has(fip.routerId)) return true;
    const tags = parseOpenStackNeutronTags(fip.tags);
    return tags.RangeInstanceId === instance.id;
  });
  for (const expectedFipId of persistedFipIds) {
    if (!relevantFloatingIps.some((fip) => fip.id === expectedFipId)) {
      checks.push({
        component: 'floating_ip',
        status: 'error',
        resourceId: expectedFipId,
        message: `持久化 Floating IP ${expectedFipId} 在 Neutron 中不存在。`,
      });
    }
  }

  const eipAddresses = relevantFloatingIps.map((fip) => {
    const fipTags = parseOpenStackNeutronTags(fip.tags);
    if (ownershipMismatch(fipTags, instance, frozen.cloudAccountUid)) {
      fail('listFloatingIps', `Floating IP ${fip.id} ownership tag mismatch`);
    }
    const fipActive = !fip.status || fip.status.toUpperCase() === 'ACTIVE' || fip.status.toUpperCase() === 'DOWN';
    checks.push({
      component: 'floating_ip',
      status: fip.status?.toUpperCase() === 'ACTIVE' ? 'ok' : fipActive ? 'warning' : 'error',
      resourceId: fip.id,
      message:
        fip.status?.toUpperCase() === 'ACTIVE'
          ? `Floating IP ${fip.floatingIpAddress} 状态正常（ACTIVE）。`
          : `Floating IP ${fip.floatingIpAddress} 当前状态为 ${fip.status ?? 'UNKNOWN'}。`,
    });
    return {
      allocationId: fip.id,
      ipAddress: fip.floatingIpAddress,
      fixedIpAddress: fip.fixedIpAddress ?? null,
      status: fip.status ?? 'UNKNOWN',
      instanceId: fip.portId ? (portsById.get(fip.portId)?.deviceId ?? null) : null,
      networkInterfaceId: fip.portId ?? null,
      routerId: fip.routerId ?? null,
    };
  });

  // 6. Neutron Port Forwardings (DNAT)
  const forwardEntries: Array<{
    forwardEntryId: string;
    natGatewayId: string | null;
    floatingIpId: string;
    protocol: string;
    externalIp: string;
    externalPort: string;
    internalIp: string;
    internalPort: string;
    internalPortId: string;
    status: string;
  }> = [];

  for (const fip of relevantFloatingIps) {
    let pfs: OpenStackPortForwarding[] = [];
    try {
      pfs = await client.listPortForwardings(fip.id, frozen.regionId);
    } catch (error) {
      if (error instanceof OpenStackRequestError && (error.status === 404 || error.status === 400)) {
        if (persistedDnatIds.some((id) => id.startsWith(`${fip.id}:`))) {
          checks.push({
            component: 'port_forwarding',
            status: 'error',
            resourceId: fip.id,
            message: `Floating IP ${fip.floatingIpAddress} 端口转发查询失败（${error.code}）。`,
          });
        }
        continue;
      }
      failSanitized('listPortForwardings', error);
    }
    for (const pf of pfs) {
      const targetPort = portsById.get(pf.internalPortId);
      const targetIpMatched =
        Boolean(targetPort) &&
        targetPort!.fixedIps.some((fixed) => fixed.ipAddress === pf.internalIpAddress);
      const entryId = `${fip.id}:${pf.id}`;
      checks.push({
        component: 'port_forwarding',
        status: targetIpMatched ? 'ok' : 'warning',
        resourceId: entryId,
        message: targetIpMatched
          ? `DNAT ${pf.protocol.toUpperCase()} ${fip.floatingIpAddress}:${pf.externalPort} -> ${pf.internalIpAddress}:${pf.internalPort} 映射健康。`
          : `DNAT ${pf.protocol.toUpperCase()} ${fip.floatingIpAddress}:${pf.externalPort} 目标端口或私网 IP 未匹配已观测网卡。`,
      });
      forwardEntries.push({
        forwardEntryId: entryId,
        natGatewayId: fip.routerId ?? relevantRouters[0]?.id ?? null,
        floatingIpId: fip.id,
        protocol: pf.protocol.toUpperCase(),
        externalIp: fip.floatingIpAddress,
        externalPort: String(pf.externalPort),
        internalIp: pf.internalIpAddress,
        internalPort: String(pf.internalPort),
        internalPortId: pf.internalPortId,
        status: targetIpMatched ? 'Available' : 'Degraded',
      });
    }
  }
  for (const expectedDnatId of persistedDnatIds) {
    const matched = forwardEntries.some(
      (entry) => entry.forwardEntryId === expectedDnatId || entry.forwardEntryId.endsWith(`:${expectedDnatId}`),
    );
    if (!matched) {
      checks.push({
        component: 'port_forwarding',
        status: 'error',
        resourceId: expectedDnatId,
        message: `持久化 DNAT 端口转发规则 ${expectedDnatId} 未在 Neutron 中找到。`,
      });
    }
  }

  const natGateways = relevantRouters.map((router) => {
    const routerTags = parseOpenStackNeutronTags(router.tags);
    if (ownershipMismatch(routerTags, instance, frozen.cloudAccountUid)) {
      fail('listRouters', `Router ${router.id} ownership tag mismatch`);
    }
    const routerActive = router.status?.toUpperCase() === 'ACTIVE' && router.adminStateUp !== false;
    checks.push({
      component: 'router',
      status: routerActive ? 'ok' : 'error',
      resourceId: router.id,
      message: routerActive
        ? `路由器 ${router.name || router.id} 运行正常（ACTIVE）。`
        : `路由器 ${router.name || router.id} 状态异常（${router.status ?? 'UNKNOWN'}）。`,
    });
    const externalFixedIps = router.externalGatewayInfo?.externalFixedIps ?? [];
    const routerFips = relevantFloatingIps.filter((fip) => fip.routerId === router.id);
    const ipAssociations = [
      ...routerFips.map((fip) => ({
        allocationId: fip.id,
        ipAddress: fip.floatingIpAddress,
        usingStatus: fip.status ?? 'UNKNOWN',
      })),
      ...externalFixedIps
        .filter((item): item is { subnetId?: string; ipAddress: string } => Boolean(item.ipAddress))
        .map((item) => ({
          allocationId: item.subnetId ?? router.externalGatewayInfo!.networkId,
          ipAddress: item.ipAddress,
          usingStatus: 'Gateway',
        })),
    ];
    return {
      natGatewayId: router.id,
      name: router.name,
      status: router.status ?? 'UNKNOWN',
      natType: 'NeutronRouter',
      vswitchId: null as string | null,
      privateIp: null as string | null,
      externalNetworkId: router.externalGatewayInfo?.networkId ?? null,
      enableSnat: router.externalGatewayInfo?.enableSnat ?? null,
      ipAssociations,
      forwardTableIds: [] as string[],
      snatTableIds: [] as string[],
    };
  });

  const snatEntries = relevantRouters
    .filter((router) => Boolean(router.externalGatewayInfo?.networkId) && router.externalGatewayInfo?.enableSnat !== false)
    .map((router) => ({
      snatEntryId: `${router.id}:snat`,
      natGatewayId: router.id,
      sourceVswitchId: subnetIds[0] ?? null,
      sourceCidr: null as string | null,
      snatIp: router.externalGatewayInfo?.externalFixedIps?.map((item) => item.ipAddress).filter(Boolean).join(',') || null,
      status: router.status ?? 'UNKNOWN',
    }));

  const healthy = checks.every((check) => check.status === 'ok');

  return {
    status: 'succeeded' as const,
    provider: 'openstack' as const,
    checkedAt: new Date().toISOString(),
    regionId: frozen.regionId,
    cloudAccountUid: frozen.cloudAccountUid,
    cloudAccountContextId: frozen.cloudAccountContextId,
    vpcId,
    instances,
    networkInterfaces,
    natGateways,
    forwardEntries,
    snatEntries,
    routeTables: [],
    networkAcls: [],
    securityGroups,
    eipAddresses,
    health: {
      healthy,
      checks,
    },
    guestConfigurationVerified: false,
    notes: [
      'OpenStack diagnostics inspect Nova servers and Neutron ports, security groups, routers, floating IPs, and port forwardings.',
    ],
  };
}
