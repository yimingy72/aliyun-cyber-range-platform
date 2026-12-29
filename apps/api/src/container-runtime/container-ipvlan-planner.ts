import { createHash } from 'node:crypto';
import { ipv4ToUint32 as parseStrictIpv4ToUint32, parseIpv4CidrRange, uint32ToIpv4 as formatUint32ToIpv4 } from '@aliyun-cyber-range/scenario-runtime/compiled';
import type {
  OpenStackContainerNetworkZoneSpec, OpenStackContainerNodeSpec, OpenStackContainerSecurityRule,
  PlannedAllowedAddressPair, PlannedContainerBinding, PlannedContainerNftablesPolicy, PlannedHostZoneAttachment,
  PlannedParentNetdevGuard, PlannedReservedNeutronPort, PlannedReservedPortFloatingIpBinding,
  RangeContainerIpvlanPlan, SingleContainerIsolationPlan,
} from './container-runtime.types';
import { DEFAULT_DOCKER_MTU } from './docker-mtls-client';

const METADATA_SERVICE_CIDR = '169.254.169.254/32';
const ALLOWED_RULE_DIRECTIONS = new Set(['ingress', 'egress']);
const ALLOWED_RULE_PROTOCOLS = new Set(['tcp', 'udp', 'icmp', 'all']);
const ALLOWED_RULE_ACTIONS = new Set(['accept', 'drop']);

export interface ParsedIpv4Cidr {
  cidr: string;
  prefixLength: number;
  networkInt: number;
  broadcastInt: number;
  maskInt: number;
  firstUsableInt: number;
  lastUsableInt: number;
}

export function ipv4ToUint32(ip: string): number {
  const parsed = parseStrictIpv4ToUint32(ip);
  if (parsed === null) throw new Error(`Invalid IPv4 address "${ip}".`);
  return parsed;
}

export const uint32ToIpv4 = (value: number): string => formatUint32ToIpv4(value);

export function parseIpv4Cidr(cidr: string): ParsedIpv4Cidr {
  const parsed = parseIpv4CidrRange(cidr);
  if (!parsed) throw new Error(`Invalid IPv4 CIDR "${cidr}".`);
  if (parsed.prefixLength < 8 || parsed.prefixLength > 30) {
    throw new Error(`Unsupported IPv4 CIDR prefix "/${parsed.prefixLength}" in "${cidr}"; expected /8../30.`);
  }
  return {
    cidr: parsed.cidr, prefixLength: parsed.prefixLength, networkInt: parsed.network,
    broadcastInt: parsed.broadcast, maskInt: parsed.mask, firstUsableInt: parsed.firstUsable, lastUsableInt: parsed.lastUsable,
  };
}

export function isIpv4UsableInCidr(ip: string, parsedCidr: ParsedIpv4Cidr): boolean {
  const ipInt = ipv4ToUint32(ip);
  return ipInt >= parsedCidr.firstUsableInt && ipInt <= parsedCidr.lastUsableInt;
}

const sanitizeSlug = (raw: string, maxLength = 24) =>
  (raw.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'item').slice(0, maxLength).replace(/-+$/g, '') || 'item';

const sanitizeNftIdentifier = (raw: string, maxLength = 22) =>
  (raw.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'ctr').slice(0, maxLength);

const shortHash = (value: string, length = 6) => createHash('sha256').update(value).digest('hex').slice(0, length);

export const computeTenantIsolationKey = (instanceId: string) => shortHash(instanceId.trim(), 12);

function validateRemoteCidr(cidr: string): string {
  const trimmed = cidr.trim();
  if (!parseIpv4CidrRange(trimmed)) throw new Error(`Invalid security rule remoteIpPrefix "${cidr}".`);
  return trimmed;
}

function validateSecurityRule(rule: OpenStackContainerSecurityRule): void {
  if (!ALLOWED_RULE_DIRECTIONS.has(rule.direction)) throw new Error(`Invalid container security rule direction "${String(rule.direction)}"; expected ingress or egress.`);
  if (!ALLOWED_RULE_PROTOCOLS.has(rule.protocol)) throw new Error(`Invalid container security rule protocol "${String(rule.protocol)}"; expected tcp, udp, icmp, or all.`);
  if (!ALLOWED_RULE_ACTIONS.has(rule.action)) throw new Error(`Invalid container security rule action "${String(rule.action)}"; expected accept or drop.`);
  if (rule.remoteIpPrefix) validateRemoteCidr(rule.remoteIpPrefix);
  if (rule.portRangeMin !== undefined) {
    const minPort = rule.portRangeMin;
    const maxPort = rule.portRangeMax ?? minPort;
    if (!Number.isInteger(minPort) || !Number.isInteger(maxPort) || minPort < 1 || maxPort > 65535 || minPort > maxPort) {
      throw new Error(`Invalid port range ${minPort}-${maxPort} in container security rule.`);
    }
  }
}

function renderNetnsNftablesRuleExpression(rule: OpenStackContainerSecurityRule): string {
  validateSecurityRule(rule);
  const parts: string[] = [];
  if (rule.remoteIpPrefix) parts.push(`${rule.direction === 'ingress' ? 'ip saddr' : 'ip daddr'} ${validateRemoteCidr(rule.remoteIpPrefix)}`);
  if (rule.protocol === 'tcp' || rule.protocol === 'udp') {
    if (rule.portRangeMin !== undefined) {
      const maxPort = rule.portRangeMax ?? rule.portRangeMin;
      parts.push(`${rule.protocol} dport ${rule.portRangeMin === maxPort ? rule.portRangeMin : `${rule.portRangeMin}-${maxPort}`}`);
    } else {
      parts.push(`meta l4proto ${rule.protocol}`);
    }
  } else if (rule.protocol === 'icmp') {
    parts.push('meta l4proto icmp');
  }
  parts.push(rule.action === 'drop' ? 'drop' : 'accept');
  return parts.join(' ');
}

function buildForbiddenCidrs(managementSubnetCidr?: string, controlPlaneCidrs?: string[]): string[] {
  const forbidden = new Set<string>([METADATA_SERVICE_CIDR]);
  if (managementSubnetCidr?.trim()) forbidden.add(validateRemoteCidr(managementSubnetCidr));
  for (const cidr of controlPlaneCidrs ?? []) if (cidr.trim()) forbidden.add(validateRemoteCidr(cidr));
  return [...forbidden];
}

function buildContainerNetnsNftablesPolicy(options: {
  tenantIsolationKey: string; nodeKey: string; zoneKey: string; fixedIp: string;
  securityRules?: OpenStackContainerSecurityRule[]; managementSubnetCidr?: string; controlPlaneCidrs?: string[];
}): PlannedContainerNftablesPolicy {
  const nodeHash = shortHash(`${options.zoneKey}:${options.nodeKey}`, 6);
  const tableName = `cr_ctr_${sanitizeNftIdentifier(options.tenantIsolationKey, 10)}_${nodeHash}`;
  const inputChainName = `in_${sanitizeNftIdentifier(options.nodeKey, 16)}_${nodeHash}`;
  const outputChainName = `out_${sanitizeNftIdentifier(options.nodeKey, 16)}_${nodeHash}`;
  const forbiddenTargets = buildForbiddenCidrs(options.managementSubnetCidr, options.controlPlaneCidrs);
  const declaredRules = options.securityRules ?? [];
  for (const rule of declaredRules) validateSecurityRule(rule);

  const ingressRules = declaredRules.filter((r) => r.direction === 'ingress');
  const egressRules = declaredRules.filter((r) => r.direction === 'egress');
  const inputRules = [
    'iif "lo" accept', 'ct state established,related accept',
    ...ingressRules.map(renderNetnsNftablesRuleExpression),
    ...(ingressRules.some((r) => r.action === 'accept') ? ['drop'] : []),
  ];
  const outputRules = [
    'oif "lo" accept', ...forbiddenTargets.map((cidr) => `ip daddr ${cidr} drop`), 'ct state established,related accept',
    ...egressRules.map(renderNetnsNftablesRuleExpression),
    ...(egressRules.some((r) => r.action === 'accept') ? ['drop'] : []),
  ];
  const applyScript = [
    `table inet ${tableName}`, `flush table inet ${tableName}`, `table inet ${tableName} {`,
    `  chain ${inputChainName} {`, `    type filter hook input priority 0; policy accept;`, ...inputRules.map((r) => `    ${r}`), `  }`,
    `  chain ${outputChainName} {`, `    type filter hook output priority 0; policy accept;`, ...outputRules.map((r) => `    ${r}`), `  }`,
    `}`,
  ].join('\n');

  return {
    executionMode: 'container_netns', nodeKey: options.nodeKey, zoneKey: options.zoneKey, fixedIp: options.fixedIp,
    tableName, inputChainName, outputChainName, inputRules, outputRules, applyScript,
    teardownCommands: [`nft flush table inet ${tableName}`, `nft delete table inet ${tableName}`],
  };
}

function buildParentNetdevGuard(options: {
  tenantIsolationKey: string; zoneKey: string; managementSubnetCidr?: string; controlPlaneCidrs?: string[];
}): PlannedParentNetdevGuard {
  const tableName = `cr_ndev_${sanitizeNftIdentifier(options.tenantIsolationKey, 10)}_${shortHash(options.zoneKey, 6)}`;
  const forbiddenCidrs = buildForbiddenCidrs(options.managementSubnetCidr, options.controlPlaneCidrs);
  return {
    zoneKey: options.zoneKey, tableName, forbiddenCidrs,
    renderApplyScript(parentInterface: string): string {
      const safeDev = parentInterface.trim();
      if (!/^[a-zA-Z0-9_.:-]+$/.test(safeDev)) throw new Error(`Invalid parent interface name "${parentInterface}".`);
      return [
        `table netdev ${tableName}`, `flush table netdev ${tableName}`, `table netdev ${tableName} {`,
        `  set forbidden_targets {`, `    type ipv4_addr`, `    flags interval`, `    auto-merge`,
        `    elements = { ${forbiddenCidrs.join(', ')} }`, `  }`,
        `  chain egress_guard {`, `    type filter hook egress device "${safeDev}" priority 0; policy accept;`, `    ip daddr @forbidden_targets drop`, `  }`,
        `  chain ingress_guard {`, `    type filter hook ingress device "${safeDev}" priority 0; policy accept;`, `    ip saddr ${METADATA_SERVICE_CIDR} drop`, `  }`,
        `}`,
      ].join('\n');
    },
  };
}

function computeZoneNeutronUnionRules(zoneNodes: OpenStackContainerNodeSpec[]): OpenStackContainerSecurityRule[] {
  const result: OpenStackContainerSecurityRule[] = [];
  for (const direction of ['ingress', 'egress'] as const) {
    const anyUnrestricted = zoneNodes.some((node) => {
      const dirRules = (node.securityRules ?? []).filter((r) => r.direction === direction);
      return !dirRules.length || !dirRules.some((r) => r.action === 'accept');
    });
    if (anyUnrestricted) {
      result.push({
        direction, protocol: 'all', remoteIpPrefix: '0.0.0.0/0', action: 'accept',
        description: `Union ${direction} allow (enforced per-container via container netns nftables)`,
      });
      continue;
    }
    const deduped = new Map<string, OpenStackContainerSecurityRule>();
    for (const node of zoneNodes) {
      for (const rule of node.securityRules ?? []) {
        if (rule.direction !== direction || rule.action !== 'accept') continue;
        const key = JSON.stringify([rule.direction, rule.protocol, rule.portRangeMin ?? null, rule.portRangeMax ?? null, rule.remoteIpPrefix ?? '0.0.0.0/0']);
        if (!deduped.has(key)) deduped.set(key, { ...rule });
      }
    }
    result.push(...deduped.values());
  }
  return result;
}

export interface PlanRangeContainerIpvlanInput {
  rangeInstanceId: string;
  ownerId?: string;
  networkZones: OpenStackContainerNetworkZoneSpec[];
  containerNodes: OpenStackContainerNodeSpec[];
  managementSubnetCidr?: string;
  controlPlaneCidrs?: string[];
  dockerMtu?: number;
  reservedPortDeviceOwner?: string;
}

export function planRangeContainerIpvlan(input: PlanRangeContainerIpvlanInput): RangeContainerIpvlanPlan {
  const rangeInstanceId = input.rangeInstanceId.trim();
  if (!rangeInstanceId) throw new Error('rangeInstanceId is required for container ipvlan planning.');
  const ownerId = (input.ownerId ?? 'platform').trim() || 'platform';
  const dockerMtu = input.dockerMtu ?? DEFAULT_DOCKER_MTU;
  if (!Number.isInteger(dockerMtu) || dockerMtu < 1280 || dockerMtu > 9000) throw new Error(`Invalid dockerMtu "${dockerMtu}"; expected integer 1280..9000.`);
  const reservedPortDeviceOwner = input.reservedPortDeviceOwner ?? '';
  const tenantIsolationKey = computeTenantIsolationKey(rangeInstanceId);

  const zonesByKey = new Map<string, { spec: OpenStackContainerNetworkZoneSpec; parsedCidr: ParsedIpv4Cidr }>();
  const claimedIpsByZone = new Map<string, Map<string, string>>();
  for (const zone of input.networkZones) {
    const zoneKey = zone.zoneKey.trim();
    if (!zoneKey) throw new Error('Every network zone must declare a non-empty zoneKey.');
    if (zonesByKey.has(zoneKey)) throw new Error(`Duplicate network zoneKey "${zoneKey}".`);
    const parsedCidr = parseIpv4Cidr(zone.cidr);
    if (zone.gatewayIp && !isIpv4UsableInCidr(zone.gatewayIp, parsedCidr)) {
      throw new Error(`Zone "${zoneKey}" gatewayIp "${zone.gatewayIp}" is outside usable range of ${parsedCidr.cidr}.`);
    }
    zonesByKey.set(zoneKey, { spec: zone, parsedCidr });
    const claimed = new Map<string, string>();
    if (zone.gatewayIp) claimed.set(zone.gatewayIp.trim(), `gateway:${zoneKey}`);
    for (const vmIp of zone.vmFixedIps ?? []) {
      const normalized = vmIp.trim();
      ipv4ToUint32(normalized);
      if (claimed.has(normalized)) throw new Error(`IP conflict in zone "${zoneKey}": "${normalized}" is already used by ${claimed.get(normalized)}.`);
      claimed.set(normalized, `vm:${normalized}`);
    }
    claimedIpsByZone.set(zoneKey, claimed);
  }

  const seenNodeKeys = new Set<string>();
  const nodesByZone = new Map<string, OpenStackContainerNodeSpec[]>();
  for (const node of input.containerNodes) {
    const nodeKey = node.nodeKey.trim();
    if (!nodeKey) throw new Error('Every container node must declare a non-empty nodeKey.');
    if (seenNodeKeys.has(nodeKey)) throw new Error(`Duplicate container nodeKey "${nodeKey}".`);
    seenNodeKeys.add(nodeKey);
    const zoneEntry = zonesByKey.get(node.zoneKey);
    if (!zoneEntry) throw new Error(`Container node "${nodeKey}" references unknown zoneKey "${node.zoneKey}".`);
    const nodeCidr = parseIpv4Cidr(node.subnetCidr);
    if (nodeCidr.cidr !== zoneEntry.parsedCidr.cidr) {
      throw new Error(`Container node "${nodeKey}" subnetCidr "${node.subnetCidr}" does not match zone "${node.zoneKey}" CIDR "${zoneEntry.parsedCidr.cidr}".`);
    }
    const fixedIp = node.fixedIp.trim();
    const fixedIpInt = ipv4ToUint32(fixedIp);
    if (fixedIpInt === zoneEntry.parsedCidr.networkInt || fixedIpInt === zoneEntry.parsedCidr.broadcastInt) {
      throw new Error(`Container node "${nodeKey}" fixedIp "${fixedIp}" cannot be the network or broadcast address of ${zoneEntry.parsedCidr.cidr}.`);
    }
    if (!isIpv4UsableInCidr(fixedIp, zoneEntry.parsedCidr)) {
      throw new Error(`Container node "${nodeKey}" fixedIp "${fixedIp}" is outside zone "${node.zoneKey}" CIDR ${zoneEntry.parsedCidr.cidr}.`);
    }
    const zoneClaimed = claimedIpsByZone.get(node.zoneKey)!;
    const conflictOwner = zoneClaimed.get(fixedIp);
    if (conflictOwner) throw new Error(`IP conflict in zone "${node.zoneKey}": container "${nodeKey}" fixedIp "${fixedIp}" collides with ${conflictOwner}.`);
    zoneClaimed.set(fixedIp, `container:${nodeKey}`);
    const list = nodesByZone.get(node.zoneKey) ?? [];
    list.push(node);
    nodesByZone.set(node.zoneKey, list);
  }

  const zoneAttachments: PlannedHostZoneAttachment[] = [];
  const reservedPorts: PlannedReservedNeutronPort[] = [];
  const containerBindings: PlannedContainerBinding[] = [];
  const containerNftablesPolicies: PlannedContainerNftablesPolicy[] = [];
  const floatingIpBindings: PlannedReservedPortFloatingIpBinding[] = [];

  for (const zoneKey of [...nodesByZone.keys()].sort((a, b) => a.localeCompare(b))) {
    const zoneEntry = zonesByKey.get(zoneKey)!;
    const zoneNodes = [...(nodesByZone.get(zoneKey) ?? [])].sort((a, b) => a.nodeKey.localeCompare(b.nodeKey));
    const zoneSlug = sanitizeSlug(zoneKey, 20);
    const dockerNetworkName = `cr-ipvlan-${tenantIsolationKey}-${zoneSlug}`;
    const gatewayIp = zoneEntry.spec.gatewayIp ?? zoneNodes.find((n) => n.gatewayIp)?.gatewayIp;
    const hostPortName = `cr-hostnic-${tenantIsolationKey}-${zoneSlug}`;
    const allowedAddressPairs: PlannedAllowedAddressPair[] = [];

    for (const node of zoneNodes) {
      const nodeSlug = sanitizeSlug(node.nodeKey, 24);
      const fixedIp = node.fixedIp.trim();
      const reservedPortName = `cr-res-${tenantIsolationKey}-${zoneSlug}-${nodeSlug}`;
      allowedAddressPairs.push({ ipAddress: fixedIp, cidr: `${fixedIp}/32`, nodeKey: node.nodeKey });
      reservedPorts.push({
        portName: reservedPortName, zoneKey, networkId: zoneEntry.spec.networkId, subnetId: zoneEntry.spec.subnetId,
        fixedIp, nodeKey: node.nodeKey, deviceOwner: reservedPortDeviceOwner, owner: 'opentofu_range_state',
        description: `Cyber Range container reserved IP (${rangeInstanceId}/${zoneKey}/${node.nodeKey})`,
        tags: [
          'CreatedBy=cyber-range-platform',
          'PlatformResourceType=container-reserved-port',
          `RangeInstanceId=${rangeInstanceId}`,
          `TenantIsolationKey=${tenantIsolationKey}`,
          `ZoneKey=${zoneKey}`,
          `NodeKey=${node.nodeKey}`,
        ],
      });
      containerBindings.push({
        nodeKey: node.nodeKey, containerName: `cr-${tenantIsolationKey}-${nodeSlug}`, zoneKey, fixedIp, dockerNetworkName,
        networkingConfig: { EndpointsConfig: { [dockerNetworkName]: { IPAMConfig: { IPv4Address: fixedIp }, Aliases: [node.nodeKey, node.name] } } },
        labels: {
          ...(node.labels ?? {}), 'cyber-range.managed': 'true', 'cyber-range.mode': 'range_hybrid',
          'cyber-range.instance-id': rangeInstanceId, 'cyber-range.tenant-key': tenantIsolationKey,
          'cyber-range.owner-id': ownerId, 'cyber-range.zone-key': zoneKey, 'cyber-range.node-key': node.nodeKey, 'cyber-range.fixed-ip': fixedIp,
        },
        spec: node,
      });
      containerNftablesPolicies.push(buildContainerNetnsNftablesPolicy({
        tenantIsolationKey, nodeKey: node.nodeKey, zoneKey, fixedIp, securityRules: node.securityRules,
        managementSubnetCidr: input.managementSubnetCidr, controlPlaneCidrs: input.controlPlaneCidrs,
      }));
      if (node.publicAccess?.mode === 'reserved_port_floating_ip') {
        floatingIpBindings.push({
          targetNeutronPortType: 'container_reserved_port', nodeKey: node.nodeKey, zoneKey, fixedIp, reservedPortName,
          containerPort: node.publicAccess.containerPort, protocol: node.publicAccess.protocol ?? 'tcp',
        });
      }
    }

    const parentInterfaceHint = zoneEntry.spec.hostInterfaceHint?.trim() || undefined;
    zoneAttachments.push({
      zoneKey, networkId: zoneEntry.spec.networkId, subnetId: zoneEntry.spec.subnetId,
      subnetCidr: zoneEntry.parsedCidr.cidr, gatewayIp, hostPortName,
      hostPortSpec: {
        portName: hostPortName, networkId: zoneEntry.spec.networkId, subnetId: zoneEntry.spec.subnetId,
        noFixedIp: true, portSecurityEnabled: true, owner: 'opentofu_range_state', allowedAddressPairs,
        neutronUnionSecurityRules: computeZoneNeutronUnionRules(zoneNodes),
        tags: [
          'CreatedBy=cyber-range-platform',
          'PlatformResourceType=container-host-zone-port',
          `RangeInstanceId=${rangeInstanceId}`,
          `TenantIsolationKey=${tenantIsolationKey}`,
          `ZoneKey=${zoneKey}`,
        ],
      },
      parentNetdevGuard: buildParentNetdevGuard({ tenantIsolationKey, zoneKey, managementSubnetCidr: input.managementSubnetCidr, controlPlaneCidrs: input.controlPlaneCidrs }),
      interfaceMatchStrategy: parentInterfaceHint ? 'explicit_name' : 'mac_address',
      parentInterfaceHint, disableDhcpOnHostInterface: true, forbidDefaultRoute: true, allowedAddressPairs,
      dockerIpvlanNetwork: {
        name: dockerNetworkName, parentInterface: parentInterfaceHint || '__RESOLVE_BY_MAC__',
        subnetCidr: zoneEntry.parsedCidr.cidr, gatewayIp, internal: Boolean(zoneEntry.spec.internalOnly),
        ipvlanFlag: zoneEntry.spec.ipvlanFlag, mtu: zoneEntry.spec.mtu ?? dockerMtu,
        labels: {
          'cyber-range.managed': 'true', 'cyber-range.mode': 'range_hybrid',
          'cyber-range.instance-id': rangeInstanceId, 'cyber-range.tenant-key': tenantIsolationKey,
          'cyber-range.zone-key': zoneKey, 'cyber-range.subnet-cidr': zoneEntry.parsedCidr.cidr,
        },
      },
      containerNodeKeys: zoneNodes.map((n) => n.nodeKey),
    });
  }

  return {
    rangeInstanceId, tenantIsolationKey, portOwnershipMode: 'opentofu_single_owner', dockerMtu,
    zoneAttachments, reservedPorts, containerBindings, containerNftablesPolicies, floatingIpBindings,
  };
}

export interface PlanSingleContainerIsolationInput {
  singleInstanceId: string;
  ownerId: string;
  node: OpenStackContainerNodeSpec;
  internalOnly?: boolean;
  subnetCidr?: string;
  dockerMtu?: number;
}

export function planSingleContainerIsolation(input: PlanSingleContainerIsolationInput): SingleContainerIsolationPlan {
  const singleInstanceId = input.singleInstanceId.trim();
  const ownerId = input.ownerId.trim();
  if (!singleInstanceId) throw new Error('singleInstanceId is required for single container planning.');
  if (!ownerId) throw new Error('ownerId is required for single container tenant isolation.');

  const tenantIsolationKey = computeTenantIsolationKey(`${ownerId}:${singleInstanceId}`);
  const baseLabels = {
    'cyber-range.managed': 'true', 'cyber-range.mode': 'single_isolated',
    'cyber-range.instance-id': singleInstanceId, 'cyber-range.tenant-key': tenantIsolationKey, 'cyber-range.owner-id': ownerId,
  };
  return {
    singleInstanceId, ownerId, tenantIsolationKey,
    network: {
      name: `cr-single-${tenantIsolationKey}`,
      subnetCidr: input.subnetCidr ? parseIpv4Cidr(input.subnetCidr).cidr : undefined,
      internal: Boolean(input.internalOnly), enableMasquerade: !input.internalOnly,
      mtu: input.dockerMtu ?? DEFAULT_DOCKER_MTU, labels: baseLabels,
    },
    containerName: `cr-single-${tenantIsolationKey}-${sanitizeSlug(input.node.nodeKey || input.node.name, 20)}`,
    labels: { ...(input.node.labels ?? {}), ...baseLabels, 'cyber-range.node-key': input.node.nodeKey },
    spec: input.node,
  };
}
