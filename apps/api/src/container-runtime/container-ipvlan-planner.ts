import { createHash } from 'node:crypto';

import type {
  OpenStackContainerNetworkZoneSpec,
  OpenStackContainerNodeSpec,
  OpenStackContainerSecurityRule,
  PlannedAllowedAddressPair,
  PlannedContainerBinding,
  PlannedContainerNftablesPolicy,
  PlannedHostZoneAttachment,
  PlannedParentNetdevGuard,
  PlannedReservedNeutronPort,
  PlannedReservedPortFloatingIpBinding,
  RangeContainerIpvlanPlan,
  SingleContainerIsolationPlan,
} from './container-runtime.types';
import { DEFAULT_DOCKER_MTU } from './docker-mtls-client';

const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const CIDR_PATTERN = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\/(\d{1,2})$/;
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
  const match = IPV4_PATTERN.exec(ip.trim());
  if (!match) {
    throw new Error(`Invalid IPv4 address "${ip}".`);
  }
  const octets = match.slice(1).map(Number);
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    throw new Error(`Invalid IPv4 address "${ip}".`);
  }
  return (((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0);
}

export function uint32ToIpv4(value: number): string {
  const unsigned = value >>> 0;
  return [
    (unsigned >>> 24) & 0xff,
    (unsigned >>> 16) & 0xff,
    (unsigned >>> 8) & 0xff,
    unsigned & 0xff,
  ].join('.');
}

export function parseIpv4Cidr(cidr: string): ParsedIpv4Cidr {
  const match = CIDR_PATTERN.exec(cidr.trim());
  if (!match) {
    throw new Error(`Invalid IPv4 CIDR "${cidr}".`);
  }
  const ipInt = ipv4ToUint32(match[1]);
  const prefixLength = Number(match[2]);
  if (!Number.isInteger(prefixLength) || prefixLength < 8 || prefixLength > 30) {
    throw new Error(`Unsupported IPv4 CIDR prefix "/${prefixLength}" in "${cidr}"; expected /8../30.`);
  }
  const maskInt = prefixLength === 0 ? 0 : ((0xffffffff << (32 - prefixLength)) >>> 0);
  const networkInt = (ipInt & maskInt) >>> 0;
  const broadcastInt = (networkInt | (~maskInt >>> 0)) >>> 0;

  return {
    cidr: `${uint32ToIpv4(networkInt)}/${prefixLength}`,
    prefixLength,
    networkInt,
    broadcastInt,
    maskInt,
    firstUsableInt: (networkInt + 1) >>> 0,
    lastUsableInt: (broadcastInt - 1) >>> 0,
  };
}

export function isIpv4UsableInCidr(ip: string, parsedCidr: ParsedIpv4Cidr): boolean {
  const ipInt = ipv4ToUint32(ip);
  return ipInt >= parsedCidr.firstUsableInt && ipInt <= parsedCidr.lastUsableInt;
}

function sanitizeSlug(raw: string, maxLength = 24): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const fallback = normalized || 'item';
  return fallback.slice(0, maxLength).replace(/-+$/g, '') || 'item';
}

function sanitizeNftIdentifier(raw: string, maxLength = 22): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (normalized || 'ctr').slice(0, maxLength);
}

function shortHash(value: string, length = 6): string {
  return createHash('sha256').update(value).digest('hex').slice(0, length);
}

export function computeTenantIsolationKey(instanceId: string): string {
  return createHash('sha256').update(instanceId.trim()).digest('hex').slice(0, 12);
}

function validateRemoteCidr(cidr: string): string {
  const trimmed = cidr.trim();
  const match = CIDR_PATTERN.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid security rule remoteIpPrefix "${cidr}".`);
  }
  ipv4ToUint32(match[1]);
  const prefix = Number(match[2]);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    throw new Error(`Invalid security rule remoteIpPrefix prefix "/${prefix}" in "${cidr}".`);
  }
  return trimmed;
}

function validateSecurityRule(rule: OpenStackContainerSecurityRule): void {
  if (!ALLOWED_RULE_DIRECTIONS.has(rule.direction)) {
    throw new Error(`Invalid container security rule direction "${String(rule.direction)}"; expected ingress or egress.`);
  }
  if (!ALLOWED_RULE_PROTOCOLS.has(rule.protocol)) {
    throw new Error(`Invalid container security rule protocol "${String(rule.protocol)}"; expected tcp, udp, icmp, or all.`);
  }
  if (!ALLOWED_RULE_ACTIONS.has(rule.action)) {
    throw new Error(`Invalid container security rule action "${String(rule.action)}"; expected accept or drop.`);
  }
  if (rule.remoteIpPrefix) {
    validateRemoteCidr(rule.remoteIpPrefix);
  }
  if (rule.portRangeMin !== undefined) {
    const minPort = rule.portRangeMin;
    const maxPort = rule.portRangeMax ?? minPort;
    if (
      !Number.isInteger(minPort) ||
      !Number.isInteger(maxPort) ||
      minPort < 1 ||
      maxPort > 65535 ||
      minPort > maxPort
    ) {
      throw new Error(`Invalid port range ${minPort}-${maxPort} in container security rule.`);
    }
  }
}

function renderNetnsNftablesRuleExpression(rule: OpenStackContainerSecurityRule): string {
  validateSecurityRule(rule);
  const parts: string[] = [];

  if (rule.remoteIpPrefix) {
    const cidr = validateRemoteCidr(rule.remoteIpPrefix);
    parts.push(rule.direction === 'ingress' ? `ip saddr ${cidr}` : `ip daddr ${cidr}`);
  }

  if (rule.protocol === 'tcp' || rule.protocol === 'udp') {
    if (rule.portRangeMin !== undefined) {
      const minPort = rule.portRangeMin;
      const maxPort = rule.portRangeMax ?? minPort;
      const portExpr = minPort === maxPort ? `${minPort}` : `${minPort}-${maxPort}`;
      parts.push(`${rule.protocol} dport ${portExpr}`);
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
  if (managementSubnetCidr?.trim()) {
    forbidden.add(validateRemoteCidr(managementSubnetCidr));
  }
  for (const cidr of controlPlaneCidrs ?? []) {
    if (cidr.trim()) {
      forbidden.add(validateRemoteCidr(cidr));
    }
  }
  return [...forbidden];
}

/**
 * P0-2 & P1-6: Generates container-netns nftables rules (`hook input` + `hook output`),
 * executed via `nsenter --net=/proc/<pid>/ns/net nft -f -`.
 * Because ipvlan L2 bypasses host root netns `inet forward`, enforcing rules inside the
 * container's own network namespace (where unprivileged containers lack CAP_NET_ADMIN)
 * guarantees Redlines #4 and #8 hold for every packet.
 */
function buildContainerNetnsNftablesPolicy(options: {
  tenantIsolationKey: string;
  nodeKey: string;
  zoneKey: string;
  fixedIp: string;
  securityRules?: OpenStackContainerSecurityRule[];
  managementSubnetCidr?: string;
  controlPlaneCidrs?: string[];
}): PlannedContainerNftablesPolicy {
  const nodeHash = shortHash(`${options.zoneKey}:${options.nodeKey}`, 6);
  const tableName = `cr_ctr_${sanitizeNftIdentifier(options.tenantIsolationKey, 10)}_${nodeHash}`;
  const inputChainName = `in_${sanitizeNftIdentifier(options.nodeKey, 16)}_${nodeHash}`;
  const outputChainName = `out_${sanitizeNftIdentifier(options.nodeKey, 16)}_${nodeHash}`;
  const forbiddenTargets = buildForbiddenCidrs(options.managementSubnetCidr, options.controlPlaneCidrs);

  const declaredRules = options.securityRules ?? [];
  for (const rule of declaredRules) {
    validateSecurityRule(rule);
  }

  const ingressRules = declaredRules.filter((r) => r.direction === 'ingress');
  const egressRules = declaredRules.filter((r) => r.direction === 'egress');
  // P1-6: Only append default drop when explicit allowlist (`accept`) rules exist in that direction.
  const ingressHasAccept = ingressRules.some((r) => r.action === 'accept');
  const egressHasAccept = egressRules.some((r) => r.action === 'accept');

  const inputRules: string[] = [
    'iif "lo" accept',
    'ct state established,related accept',
    ...ingressRules.map((r) => renderNetnsNftablesRuleExpression(r)),
    ...(ingressHasAccept ? ['drop'] : []),
  ];

  const outputRules: string[] = [
    'oif "lo" accept',
    // Mandatory Redline #4: block container egress to OpenStack metadata, host management CIDR, and control plane.
    ...forbiddenTargets.map((cidr) => `ip daddr ${cidr} drop`),
    'ct state established,related accept',
    ...egressRules.map((r) => renderNetnsNftablesRuleExpression(r)),
    ...(egressHasAccept ? ['drop'] : []),
  ];

  const applyScript = [
    `table inet ${tableName}`,
    `flush table inet ${tableName}`,
    `table inet ${tableName} {`,
    `  chain ${inputChainName} {`,
    `    type filter hook input priority 0; policy accept;`,
    ...inputRules.map((r) => `    ${r}`),
    `  }`,
    `  chain ${outputChainName} {`,
    `    type filter hook output priority 0; policy accept;`,
    ...outputRules.map((r) => `    ${r}`),
    `  }`,
    `}`,
  ].join('\n');

  const teardownCommands = [
    `nft flush table inet ${tableName}`,
    `nft delete table inet ${tableName}`,
  ];

  return {
    executionMode: 'container_netns',
    nodeKey: options.nodeKey,
    zoneKey: options.zoneKey,
    fixedIp: options.fixedIp,
    tableName,
    inputChainName,
    outputChainName,
    inputRules,
    outputRules,
    applyScript,
    teardownCommands,
  };
}

/**
 * P0-2 defense-in-depth: Host-side `netdev` ingress/egress fallback guard on the range ipvlan parent NIC.
 */
function buildParentNetdevGuard(options: {
  tenantIsolationKey: string;
  zoneKey: string;
  managementSubnetCidr?: string;
  controlPlaneCidrs?: string[];
}): PlannedParentNetdevGuard {
  const zoneHash = shortHash(options.zoneKey, 6);
  const tableName = `cr_ndev_${sanitizeNftIdentifier(options.tenantIsolationKey, 10)}_${zoneHash}`;
  const forbiddenCidrs = buildForbiddenCidrs(options.managementSubnetCidr, options.controlPlaneCidrs);

  return {
    zoneKey: options.zoneKey,
    tableName,
    forbiddenCidrs,
    renderApplyScript(parentInterface: string): string {
      const safeDev = parentInterface.trim();
      if (!/^[a-zA-Z0-9_.:-]+$/.test(safeDev)) {
        throw new Error(`Invalid parent interface name "${parentInterface}".`);
      }
      return [
        `table netdev ${tableName}`,
        `flush table netdev ${tableName}`,
        `table netdev ${tableName} {`,
        `  set forbidden_targets {`,
        `    type ipv4_addr`,
        `    flags interval`,
        `    auto-merge`,
        `    elements = { ${forbiddenCidrs.join(', ')} }`,
        `  }`,
        `  chain egress_guard {`,
        `    type filter hook egress device "${safeDev}" priority 0; policy accept;`,
        `    ip daddr @forbidden_targets drop`,
        `  }`,
        `  chain ingress_guard {`,
        `    type filter hook ingress device "${safeDev}" priority 0; policy accept;`,
        `    ip saddr ${METADATA_SERVICE_CIDR} drop`,
        `  }`,
        `}`,
      ].join('\n');
    },
  };
}

/**
 * P1-6: Computes Neutron union SG rules INDEPENDENTLY per direction (`ingress` vs `egress`)
 * so a container configuring only ingress rules does not accidentally drop all egress traffic.
 */
function computeZoneNeutronUnionRules(zoneNodes: OpenStackContainerNodeSpec[]): OpenStackContainerSecurityRule[] {
  const result: OpenStackContainerSecurityRule[] = [];

  for (const direction of ['ingress', 'egress'] as const) {
    const anyUnrestrictedInDirection = zoneNodes.some((node) => {
      const dirRules = (node.securityRules ?? []).filter((r) => r.direction === direction);
      return dirRules.length === 0 || !dirRules.some((r) => r.action === 'accept');
    });

    if (anyUnrestrictedInDirection) {
      result.push({
        direction,
        protocol: 'all',
        remoteIpPrefix: '0.0.0.0/0',
        action: 'accept',
        description: `Union ${direction} allow (enforced per-container via container netns nftables)`,
      });
      continue;
    }

    const deduped = new Map<string, OpenStackContainerSecurityRule>();
    for (const node of zoneNodes) {
      for (const rule of node.securityRules ?? []) {
        if (rule.direction !== direction || rule.action !== 'accept') continue;
        const key = JSON.stringify([
          rule.direction,
          rule.protocol,
          rule.portRangeMin ?? null,
          rule.portRangeMax ?? null,
          rule.remoteIpPrefix ?? '0.0.0.0/0',
        ]);
        if (!deduped.has(key)) {
          deduped.set(key, { ...rule });
        }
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
  /** P1-4: Defaults to "" for ML2/OVN virtual-port Floating IP compatibility; may be overridden if needed. */
  reservedPortDeviceOwner?: string;
}

export function planRangeContainerIpvlan(input: PlanRangeContainerIpvlanInput): RangeContainerIpvlanPlan {
  const rangeInstanceId = input.rangeInstanceId.trim();
  if (!rangeInstanceId) {
    throw new Error('rangeInstanceId is required for container ipvlan planning.');
  }
  const ownerId = (input.ownerId ?? 'platform').trim() || 'platform';
  const dockerMtu = input.dockerMtu ?? DEFAULT_DOCKER_MTU;
  if (!Number.isInteger(dockerMtu) || dockerMtu < 1280 || dockerMtu > 9000) {
    throw new Error(`Invalid dockerMtu "${dockerMtu}"; expected integer 1280..9000.`);
  }
  const reservedPortDeviceOwner = input.reservedPortDeviceOwner ?? '';
  const tenantIsolationKey = computeTenantIsolationKey(rangeInstanceId);

  const zonesByKey = new Map<string, { spec: OpenStackContainerNetworkZoneSpec; parsedCidr: ParsedIpv4Cidr }>();
  for (const zone of input.networkZones) {
    const zoneKey = zone.zoneKey.trim();
    if (!zoneKey) {
      throw new Error('Every network zone must declare a non-empty zoneKey.');
    }
    if (zonesByKey.has(zoneKey)) {
      throw new Error(`Duplicate network zoneKey "${zoneKey}".`);
    }
    const parsedCidr = parseIpv4Cidr(zone.cidr);
    if (zone.gatewayIp && !isIpv4UsableInCidr(zone.gatewayIp, parsedCidr)) {
      throw new Error(`Zone "${zoneKey}" gatewayIp "${zone.gatewayIp}" is outside usable range of ${parsedCidr.cidr}.`);
    }
    zonesByKey.set(zoneKey, { spec: zone, parsedCidr });
  }

  const seenNodeKeys = new Set<string>();
  const nodesByZone = new Map<string, OpenStackContainerNodeSpec[]>();
  const claimedIpsByZone = new Map<string, Map<string, string>>();

  for (const [zoneKey, entry] of zonesByKey.entries()) {
    const claimed = new Map<string, string>();
    if (entry.spec.gatewayIp) {
      claimed.set(entry.spec.gatewayIp.trim(), `gateway:${zoneKey}`);
    }
    for (const vmIp of entry.spec.vmFixedIps ?? []) {
      const normalizedVmIp = vmIp.trim();
      ipv4ToUint32(normalizedVmIp);
      if (claimed.has(normalizedVmIp)) {
        throw new Error(`IP conflict in zone "${zoneKey}": "${normalizedVmIp}" is already used by ${claimed.get(normalizedVmIp)}.`);
      }
      claimed.set(normalizedVmIp, `vm:${normalizedVmIp}`);
    }
    claimedIpsByZone.set(zoneKey, claimed);
  }

  for (const node of input.containerNodes) {
    const nodeKey = node.nodeKey.trim();
    if (!nodeKey) {
      throw new Error('Every container node must declare a non-empty nodeKey.');
    }
    if (seenNodeKeys.has(nodeKey)) {
      throw new Error(`Duplicate container nodeKey "${nodeKey}".`);
    }
    seenNodeKeys.add(nodeKey);

    const zoneEntry = zonesByKey.get(node.zoneKey);
    if (!zoneEntry) {
      throw new Error(`Container node "${nodeKey}" references unknown zoneKey "${node.zoneKey}".`);
    }

    const nodeCidr = parseIpv4Cidr(node.subnetCidr);
    if (nodeCidr.cidr !== zoneEntry.parsedCidr.cidr) {
      throw new Error(
        `Container node "${nodeKey}" subnetCidr "${node.subnetCidr}" does not match zone "${node.zoneKey}" CIDR "${zoneEntry.parsedCidr.cidr}".`,
      );
    }

    const fixedIp = node.fixedIp.trim();
    const fixedIpInt = ipv4ToUint32(fixedIp);
    if (fixedIpInt === zoneEntry.parsedCidr.networkInt || fixedIpInt === zoneEntry.parsedCidr.broadcastInt) {
      throw new Error(
        `Container node "${nodeKey}" fixedIp "${fixedIp}" cannot be the network or broadcast address of ${zoneEntry.parsedCidr.cidr}.`,
      );
    }
    if (!isIpv4UsableInCidr(fixedIp, zoneEntry.parsedCidr)) {
      throw new Error(
        `Container node "${nodeKey}" fixedIp "${fixedIp}" is outside zone "${node.zoneKey}" CIDR ${zoneEntry.parsedCidr.cidr}.`,
      );
    }

    const zoneClaimed = claimedIpsByZone.get(node.zoneKey)!;
    const conflictOwner = zoneClaimed.get(fixedIp);
    if (conflictOwner) {
      throw new Error(
        `IP conflict in zone "${node.zoneKey}": container "${nodeKey}" fixedIp "${fixedIp}" collides with ${conflictOwner}.`,
      );
    }
    zoneClaimed.set(fixedIp, `container:${nodeKey}`);

    const list = nodesByZone.get(node.zoneKey) ?? [];
    list.push(node);
    nodesByZone.set(node.zoneKey, list);
  }

  const sortedZoneKeys = [...nodesByZone.keys()].sort((a, b) => a.localeCompare(b));
  const zoneAttachments: PlannedHostZoneAttachment[] = [];
  const reservedPorts: PlannedReservedNeutronPort[] = [];
  const containerBindings: PlannedContainerBinding[] = [];
  const containerNftablesPolicies: PlannedContainerNftablesPolicy[] = [];
  const floatingIpBindings: PlannedReservedPortFloatingIpBinding[] = [];

  for (const zoneKey of sortedZoneKeys) {
    const zoneEntry = zonesByKey.get(zoneKey)!;
    const zoneNodes = [...(nodesByZone.get(zoneKey) ?? [])].sort((a, b) => a.nodeKey.localeCompare(b.nodeKey));
    const zoneSlug = sanitizeSlug(zoneKey, 20);
    const dockerNetworkName = `cr-ipvlan-${tenantIsolationKey}-${zoneSlug}`;
    const gatewayIp = zoneEntry.spec.gatewayIp ?? zoneNodes.find((n) => n.gatewayIp)?.gatewayIp;
    const hostPortName = `cr-hostnic-${tenantIsolationKey}-${zoneSlug}`;
    const zoneMtu = zoneEntry.spec.mtu ?? dockerMtu;

    const allowedAddressPairs: PlannedAllowedAddressPair[] = [];

    for (const node of zoneNodes) {
      const nodeSlug = sanitizeSlug(node.nodeKey, 24);
      const fixedIp = node.fixedIp.trim();
      const reservedPortName = `cr-res-${tenantIsolationKey}-${zoneSlug}-${nodeSlug}`;

      allowedAddressPairs.push({
        ipAddress: fixedIp,
        cidr: `${fixedIp}/32`,
        nodeKey: node.nodeKey,
      });

      // P1-4: Empty deviceOwner default ensures ML2/OVN treats this unbound port as a valid FIP target.
      reservedPorts.push({
        portName: reservedPortName,
        zoneKey,
        networkId: zoneEntry.spec.networkId,
        subnetId: zoneEntry.spec.subnetId,
        fixedIp,
        nodeKey: node.nodeKey,
        deviceOwner: reservedPortDeviceOwner,
        description: `Cyber Range container reserved IP (${rangeInstanceId}/${zoneKey}/${node.nodeKey})`,
        owner: 'opentofu_range_state',
        tags: [
          'CreatedBy=cyber-range-platform',
          'PlatformResourceType=container-reserved-port',
          `RangeInstanceId=${rangeInstanceId}`,
          `TenantIsolationKey=${tenantIsolationKey}`,
          `ZoneKey=${zoneKey}`,
          `NodeKey=${node.nodeKey}`,
        ],
      });

      const containerName = `cr-${tenantIsolationKey}-${nodeSlug}`;
      const labels: Record<string, string> = {
        ...(node.labels ?? {}),
        'cyber-range.managed': 'true',
        'cyber-range.mode': 'range_hybrid',
        'cyber-range.instance-id': rangeInstanceId,
        'cyber-range.tenant-key': tenantIsolationKey,
        'cyber-range.owner-id': ownerId,
        'cyber-range.zone-key': zoneKey,
        'cyber-range.node-key': node.nodeKey,
        'cyber-range.fixed-ip': fixedIp,
      };

      containerBindings.push({
        nodeKey: node.nodeKey,
        containerName,
        zoneKey,
        fixedIp,
        dockerNetworkName,
        networkingConfig: {
          EndpointsConfig: {
            [dockerNetworkName]: {
              IPAMConfig: {
                IPv4Address: fixedIp,
              },
              Aliases: [node.nodeKey, node.name],
            },
          },
        },
        labels,
        spec: node,
      });

      // P0-2 & Redline #8: Container-netns nftables policy (`hook input` + `hook output`).
      containerNftablesPolicies.push(
        buildContainerNetnsNftablesPolicy({
          tenantIsolationKey,
          nodeKey: node.nodeKey,
          zoneKey,
          fixedIp,
          securityRules: node.securityRules,
          managementSubnetCidr: input.managementSubnetCidr,
          controlPlaneCidrs: input.controlPlaneCidrs,
        }),
      );

      // Addition #11: Range container EIP/DNAT attaches Floating IP directly to its Neutron reserved port.
      if (node.publicAccess?.mode === 'reserved_port_floating_ip') {
        floatingIpBindings.push({
          targetNeutronPortType: 'container_reserved_port',
          nodeKey: node.nodeKey,
          zoneKey,
          fixedIp,
          reservedPortName,
          containerPort: node.publicAccess.containerPort,
          protocol: node.publicAccess.protocol ?? 'tcp',
        });
      }
    }

    const hasExplicitIface = Boolean(zoneEntry.spec.hostInterfaceHint?.trim());
    const neutronUnionSecurityRules = computeZoneNeutronUnionRules(zoneNodes);
    const parentNetdevGuard = buildParentNetdevGuard({
      tenantIsolationKey,
      zoneKey,
      managementSubnetCidr: input.managementSubnetCidr,
      controlPlaneCidrs: input.controlPlaneCidrs,
    });

    zoneAttachments.push({
      zoneKey,
      networkId: zoneEntry.spec.networkId,
      subnetId: zoneEntry.spec.subnetId,
      subnetCidr: zoneEntry.parsedCidr.cidr,
      gatewayIp,
      hostPortName,
      hostPortSpec: {
        portName: hostPortName,
        networkId: zoneEntry.spec.networkId,
        subnetId: zoneEntry.spec.subnetId,
        noFixedIp: true,
        portSecurityEnabled: true,
        owner: 'opentofu_range_state',
        allowedAddressPairs,
        neutronUnionSecurityRules,
        tags: [
          'CreatedBy=cyber-range-platform',
          'PlatformResourceType=container-host-zone-port',
          `RangeInstanceId=${rangeInstanceId}`,
          `TenantIsolationKey=${tenantIsolationKey}`,
          `ZoneKey=${zoneKey}`,
        ],
      },
      parentNetdevGuard,
      interfaceMatchStrategy: hasExplicitIface ? 'explicit_name' : 'mac_address',
      parentInterfaceHint: zoneEntry.spec.hostInterfaceHint?.trim() || undefined,
      disableDhcpOnHostInterface: true,
      forbidDefaultRoute: true,
      allowedAddressPairs,
      dockerIpvlanNetwork: {
        name: dockerNetworkName,
        parentInterface: zoneEntry.spec.hostInterfaceHint?.trim() || '__RESOLVE_BY_MAC__',
        subnetCidr: zoneEntry.parsedCidr.cidr,
        gatewayIp,
        internal: Boolean(zoneEntry.spec.internalOnly),
        ipvlanFlag: zoneEntry.spec.ipvlanFlag,
        mtu: zoneMtu,
        labels: {
          'cyber-range.managed': 'true',
          'cyber-range.mode': 'range_hybrid',
          'cyber-range.instance-id': rangeInstanceId,
          'cyber-range.tenant-key': tenantIsolationKey,
          'cyber-range.zone-key': zoneKey,
          'cyber-range.subnet-cidr': zoneEntry.parsedCidr.cidr,
        },
      },
      containerNodeKeys: zoneNodes.map((n) => n.nodeKey),
    });
  }

  return {
    rangeInstanceId,
    tenantIsolationKey,
    portOwnershipMode: 'opentofu_single_owner',
    dockerMtu,
    zoneAttachments,
    reservedPorts,
    containerBindings,
    containerNftablesPolicies,
    floatingIpBindings,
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

export function planSingleContainerIsolation(
  input: PlanSingleContainerIsolationInput,
): SingleContainerIsolationPlan {
  const singleInstanceId = input.singleInstanceId.trim();
  const ownerId = input.ownerId.trim();
  if (!singleInstanceId) {
    throw new Error('singleInstanceId is required for single container planning.');
  }
  if (!ownerId) {
    throw new Error('ownerId is required for single container tenant isolation.');
  }

  const tenantIsolationKey = computeTenantIsolationKey(`${ownerId}:${singleInstanceId}`);
  const nodeSlug = sanitizeSlug(input.node.nodeKey || input.node.name, 20);
  const networkName = `cr-single-${tenantIsolationKey}`;
  const containerName = `cr-single-${tenantIsolationKey}-${nodeSlug}`;
  const dockerMtu = input.dockerMtu ?? DEFAULT_DOCKER_MTU;

  let validatedSubnet: string | undefined;
  if (input.subnetCidr) {
    validatedSubnet = parseIpv4Cidr(input.subnetCidr).cidr;
  }

  const labels: Record<string, string> = {
    ...(input.node.labels ?? {}),
    'cyber-range.managed': 'true',
    'cyber-range.mode': 'single_isolated',
    'cyber-range.instance-id': singleInstanceId,
    'cyber-range.tenant-key': tenantIsolationKey,
    'cyber-range.owner-id': ownerId,
    'cyber-range.node-key': input.node.nodeKey,
  };

  return {
    singleInstanceId,
    ownerId,
    tenantIsolationKey,
    network: {
      name: networkName,
      subnetCidr: validatedSubnet,
      internal: Boolean(input.internalOnly),
      enableMasquerade: !input.internalOnly,
      mtu: dockerMtu,
      labels: {
        'cyber-range.managed': 'true',
        'cyber-range.mode': 'single_isolated',
        'cyber-range.instance-id': singleInstanceId,
        'cyber-range.tenant-key': tenantIsolationKey,
        'cyber-range.owner-id': ownerId,
      },
    },
    containerName,
    labels,
    spec: input.node,
  };
}
