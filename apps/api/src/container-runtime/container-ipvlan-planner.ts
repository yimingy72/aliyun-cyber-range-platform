import { createHash } from 'node:crypto';

import type {
  OpenStackContainerNetworkZoneSpec,
  OpenStackContainerNodeSpec,
  OpenStackContainerSecurityRule,
  PlannedAllowedAddressPair,
  PlannedContainerBinding,
  PlannedContainerNftablesPolicy,
  PlannedHostZoneAttachment,
  PlannedReservedNeutronPort,
  PlannedReservedPortFloatingIpBinding,
  RangeContainerIpvlanPlan,
  SingleContainerIsolationPlan,
} from './container-runtime.types';

const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const CIDR_PATTERN = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\/(\d{1,2})$/;
const METADATA_SERVICE_CIDR = '169.254.169.254/32';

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

function sanitizeNftIdentifier(raw: string, maxLength = 30): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (normalized || 'ctr').slice(0, maxLength);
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

function renderNftablesRuleExpression(fixedIp: string, rule: OpenStackContainerSecurityRule): string {
  const parts: string[] = [];

  if (rule.direction === 'ingress') {
    parts.push(`ip daddr ${fixedIp}`);
    if (rule.remoteIpPrefix) {
      parts.push(`ip saddr ${validateRemoteCidr(rule.remoteIpPrefix)}`);
    }
  } else {
    parts.push(`ip saddr ${fixedIp}`);
    if (rule.remoteIpPrefix) {
      parts.push(`ip daddr ${validateRemoteCidr(rule.remoteIpPrefix)}`);
    }
  }

  if (rule.protocol === 'tcp' || rule.protocol === 'udp') {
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

function buildContainerNftablesPolicy(options: {
  tenantIsolationKey: string;
  nodeKey: string;
  zoneKey: string;
  fixedIp: string;
  securityRules?: OpenStackContainerSecurityRule[];
  managementSubnetCidr?: string;
  controlPlaneCidrs?: string[];
}): PlannedContainerNftablesPolicy {
  const tableName = `cyber_range_${sanitizeNftIdentifier(options.tenantIsolationKey, 16)}`;
  const chainName = `ctr_${sanitizeNftIdentifier(options.nodeKey, 24)}`;
  const forbiddenTargets = new Set<string>([METADATA_SERVICE_CIDR]);

  if (options.managementSubnetCidr?.trim()) {
    forbiddenTargets.add(validateRemoteCidr(options.managementSubnetCidr));
  }
  for (const cidr of options.controlPlaneCidrs ?? []) {
    if (cidr.trim()) {
      forbiddenTargets.add(validateRemoteCidr(cidr));
    }
  }

  const rules: string[] = [];

  // Mandatory Redline #4 guards: container IP can never reach metadata, host management CIDR, or control plane.
  for (const forbidden of forbiddenTargets) {
    rules.push(`ip saddr ${options.fixedIp} ip daddr ${forbidden} drop`);
  }

  // Allow established/related return flows for this container IP.
  rules.push(`ip daddr ${options.fixedIp} ct state established,related accept`);
  rules.push(`ip saddr ${options.fixedIp} ct state established,related accept`);

  const declaredRules = options.securityRules ?? [];
  const hasIngressRules = declaredRules.some((r) => r.direction === 'ingress');
  const hasEgressRules = declaredRules.some((r) => r.direction === 'egress');

  for (const rule of declaredRules) {
    rules.push(renderNftablesRuleExpression(options.fixedIp, rule));
  }

  if (hasIngressRules) {
    rules.push(`ip daddr ${options.fixedIp} drop`);
  }
  if (hasEgressRules) {
    rules.push(`ip saddr ${options.fixedIp} drop`);
  }

  const applyScript = [
    `table inet ${tableName} {`,
    `  chain ${chainName} {`,
    `    type filter hook forward priority -40; policy accept;`,
    ...rules.map((r) => `    ${r}`),
    `  }`,
    `}`,
  ].join('\n');

  const teardownCommands = [
    `nft flush chain inet ${tableName} ${chainName}`,
    `nft delete chain inet ${tableName} ${chainName}`,
  ];

  return {
    nodeKey: options.nodeKey,
    zoneKey: options.zoneKey,
    fixedIp: options.fixedIp,
    tableName,
    chainName,
    rules,
    applyScript,
    teardownCommands,
  };
}

function computeZoneNeutronUnionRules(zoneNodes: OpenStackContainerNodeSpec[]): OpenStackContainerSecurityRule[] {
  // Redline #8: Shared host zone Neutron port carries union of allowed container rules (or allow-all if any
  // container omits explicit rules), while exact per-container filtering is enforced by host nftables.
  const anyUnrestricted = zoneNodes.some((node) => !node.securityRules || node.securityRules.length === 0);
  if (anyUnrestricted) {
    return [
      { direction: 'ingress', protocol: 'all', remoteIpPrefix: '0.0.0.0/0', action: 'accept', description: 'Union allow (enforced per-container via host nftables)' },
      { direction: 'egress', protocol: 'all', remoteIpPrefix: '0.0.0.0/0', action: 'accept', description: 'Union allow (enforced per-container via host nftables)' },
    ];
  }

  const deduped = new Map<string, OpenStackContainerSecurityRule>();
  for (const node of zoneNodes) {
    for (const rule of node.securityRules ?? []) {
      if (rule.action !== 'accept') continue;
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
  return [...deduped.values()];
}

export interface PlanRangeContainerIpvlanInput {
  rangeInstanceId: string;
  ownerId?: string;
  networkZones: OpenStackContainerNetworkZoneSpec[];
  containerNodes: OpenStackContainerNodeSpec[];
  managementSubnetCidr?: string;
  controlPlaneCidrs?: string[];
}

export function planRangeContainerIpvlan(input: PlanRangeContainerIpvlanInput): RangeContainerIpvlanPlan {
  const rangeInstanceId = input.rangeInstanceId.trim();
  if (!rangeInstanceId) {
    throw new Error('rangeInstanceId is required for container ipvlan planning.');
  }
  const ownerId = (input.ownerId ?? 'platform').trim() || 'platform';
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

      reservedPorts.push({
        portName: reservedPortName,
        zoneKey,
        networkId: zoneEntry.spec.networkId,
        subnetId: zoneEntry.spec.subnetId,
        fixedIp,
        nodeKey: node.nodeKey,
        deviceOwner: 'cyber-range:container-reserved',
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

      // Redline #8: Exact per-container nftables ruleset matched by container fixed IP.
      containerNftablesPolicies.push(
        buildContainerNftablesPolicy({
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

    zoneAttachments.push({
      zoneKey,
      networkId: zoneEntry.spec.networkId,
      subnetId: zoneEntry.spec.subnetId,
      subnetCidr: zoneEntry.parsedCidr.cidr,
      gatewayIp,
      hostPortName,
      // Redline #6: Host zone NIC port is owned by OpenTofu range state and allocates NO fixed topology IP.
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
      // Redline #9: Identify hot-attached NIC by MAC and link-up only; never run DHCP or add default route.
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
