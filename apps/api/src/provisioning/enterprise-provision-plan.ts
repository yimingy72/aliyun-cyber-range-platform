import { normalizeAlibabaCloudPortRange, validateHostDnsConfig, type HostDnsConfig } from '@aliyun-cyber-range/scenario-runtime/compiled';
import type { RangeTemplateCompiledSpec, RangeTemplateHost, RangeTemplateNetworkZone, RangeTemplateTopologySpec } from '../admin/admin-record.types';
import { readArray, readRecord } from '../common/value-parsers';
import { resolveAlibabaCloudVpcCidrs, resolveOpenStackVpcCidrs } from './alibaba-cloud-vpc-cidrs';

type CompiledResource = RangeTemplateCompiledSpec['resources'][number];
type CompiledProvisionSpecRecord = Record<string, unknown>;

export type EnterpriseProvisionPlan = {
  resourceNamePrefix: string;
  modulePath: string;
  entryHostKey: string;
  topologySummary: { vpcCidr: string; publicEntryHostKey: string; networkZoneKeys: string[]; hostKeys: string[] };
  network: { vpcCidr: string; secondaryVpcCidrs: string[]; dmzCidr: string; officeCidr: string; serverCidr: string };
  networkZones: Array<{ key: string; name: string; cidr: string; purpose: string; isPublicEntry: boolean }>;
  hostDefinitions: Array<{
    key: string; name: string; hostName: string | null; zoneKey: string;
    privateIp: string; role: string; exposePublic: boolean; dns?: HostDnsConfig;
  }>;
  natGateways: Array<{ key: string; name: string; zoneKey: string; snatEnabled: boolean }>;
  eipDefinitions: Array<{ key: string; name: string; bindTargetType: 'host' | 'nat_gateway'; bindTargetKey: string; bandwidthMbps: number }>;
  securityGroupRules: Array<{
    key: string; name: string; targetHostKey: string; targetDeviceIndex?: number;
    direction: string; policy: string; protocol: string; portRange: string; sourceCidr: string; priority: number;
  }>;
  aclDefinitions: Array<{
    key: string; name: string; zoneKey: string; direction: string; policy: string;
    protocol: string; portRange: string; sourceCidr: string; priority: number;
  }>;
  snatEntries: Array<{ key: string; name: string; natGatewayKey: string; sourceZoneKey: string; eipKey: string }>;
  dnatEntries: Array<{
    key: string; name: string; natGatewayKey: string; eipKey: string; backendHostKey: string;
    backendPrivateIp?: string; backendZoneKey?: string; externalPort: number; internalPort: number; protocol: string;
  }>;
  hostNetworkInterfaces: Array<{
    hostKey: string;
    interfaces: Array<{ nicId?: string; deviceIndex: number; zoneKey: string; privateIp: string; secondaryIps?: string[]; description?: string }>;
  }>;
  bootstrapScripts: Array<{ key: string; name: string; type: 'cloud-init' | 'shell'; content: string; targetHostKeys: string[] }>;
  runtimeSelections: { imagePolicies: Record<string, unknown>; instanceTypePolicies: Record<string, unknown> };
  hosts: { publicEntry: RangeTemplateHost; officePrimary: RangeTemplateHost; serverPrimary: RangeTemplateHost };
};

function requireValue(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || !value) throw new Error(`Missing required topology field: ${fieldName}`);
  return value;
}

const strOr = (value: unknown, fallback: string) => (typeof value === 'string' ? value : fallback);
const numOr = (value: unknown, fallback: number) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
const resourcesOfType = (spec: RangeTemplateCompiledSpec | null | undefined, type: string): CompiledResource[] =>
  spec ? spec.resources.filter((r) => r.type === type) : [];
const normalizeAclPolicy = (policy: string) => (policy === 'allow' ? 'accept' : policy);

function mapRecords<T>(values: unknown, fn: (record: Record<string, unknown>) => T | null): T[] {
  return readArray(values).flatMap((item) => {
    const rec = readRecord(item);
    const mapped = rec ? fn(rec) : null;
    return mapped ? [mapped] : [];
  });
}

export function createResourceNamePrefix(rangeInstanceId: string): string {
  return `range-${rangeInstanceId.replace(/[^a-zA-Z0-9-]/g, '-').toLowerCase().slice(0, 9) || 'instance'}`;
}

export function buildEnterpriseProvisionPlan(input: {
  rangeInstanceId: string;
  templateModulePath: string;
  topologySpec?: RangeTemplateTopologySpec | null;
  compiledProvisionSpec?: CompiledProvisionSpecRecord | null;
  compiledSpec?: RangeTemplateCompiledSpec | null;
  allocatedCidr: string | null;
}): EnterpriseProvisionPlan {
  const topologySpec =
    input.topologySpec ??
    buildTopologySpecFromCompiledProvisionSpec(input.compiledProvisionSpec) ??
    buildTopologySpecFromCompiledSpec(input.compiledSpec);
  if (!topologySpec) throw new Error('Missing provisioning blueprint: topologySpec or compiledSpec.resources is required');

  const topologyRec = readRecord(input.compiledProvisionSpec?.topology);
  const vpcCidr = requireValue(
    topologySpec.vpcCidr || strOr(topologyRec?.vpcCidr, '') || input.compiledSpec?.topology?.vpcCidr || '',
    'topologySpec.vpcCidr',
  );
  const isOpenStack =
    readRecord(input.compiledProvisionSpec?.identity)?.cloudProvider === 'openstack' ||
    input.templateModulePath.includes('openstack') ||
    input.compiledSpec?.resources?.[0]?.provider === 'openstack';
  const secondaryVpcCidrs = (isOpenStack ? resolveOpenStackVpcCidrs : resolveAlibabaCloudVpcCidrs)({
    vpcCidr,
    networkZoneCidrs: topologySpec.networkZones.map((zone) => zone.cidr),
  });
  if (input.allocatedCidr && input.allocatedCidr !== vpcCidr) {
    throw new Error(`Allocated CIDR ${input.allocatedCidr} does not match template topology VPC CIDR ${vpcCidr}`);
  }

  const publicEntry = findPublicEntryHost(topologySpec, input.compiledProvisionSpec);
  const compatibilityZones = deriveCompatibilityZones(topologySpec, publicEntry.zoneKey);
  const compatibilityHosts = deriveCompatibilityHosts(topologySpec, publicEntry, compatibilityZones);
  const hostNetworkInterfaces = buildHostNetworkInterfaces(input.compiledProvisionSpec);
  const hostDns = buildHostDnsConfigs(input, topologySpec.hosts, hostNetworkInterfaces);
  const runtimeSelectionsRec = readRecord(input.compiledProvisionSpec?.runtimeSelections);

  return {
    resourceNamePrefix: createResourceNamePrefix(input.rangeInstanceId),
    modulePath: input.templateModulePath,
    entryHostKey: topologySpec.publicEntry.hostKey,
    topologySummary: {
      vpcCidr,
      publicEntryHostKey: topologySpec.publicEntry.hostKey,
      networkZoneKeys: topologySpec.networkZones.map((z) => z.key),
      hostKeys: topologySpec.hosts.map((h) => h.key),
    },
    network: {
      vpcCidr,
      secondaryVpcCidrs,
      dmzCidr: compatibilityZones.dmz.cidr,
      officeCidr: compatibilityZones.office.cidr,
      serverCidr: compatibilityZones.server.cidr,
    },
    networkZones: topologySpec.networkZones.map((z) => ({
      key: z.key, name: z.name, cidr: z.cidr, purpose: z.purpose,
      isPublicEntry: z.isPublicEntry ?? z.key === publicEntry.zoneKey,
    })),
    hostDefinitions: topologySpec.hosts.map((h) => ({
      key: h.key, name: h.name, hostName: h.hostName?.trim() ?? null,
      zoneKey: h.zoneKey, privateIp: h.privateIp, role: h.role,
      exposePublic: h.exposePublic ?? h.key === topologySpec.publicEntry.hostKey,
      ...(hostDns.has(h.key) ? { dns: hostDns.get(h.key)! } : {}),
    })),
    natGateways: buildNatGateways(input.compiledProvisionSpec, input.compiledSpec),
    eipDefinitions: buildEips(input.compiledProvisionSpec, input.compiledSpec),
    securityGroupRules: buildSecurityGroupRules(input.compiledProvisionSpec, input.compiledSpec, topologySpec.hosts),
    aclDefinitions: [...buildAclDefinitions(input.compiledProvisionSpec, input.compiledSpec)].sort((a, b) => a.priority - b.priority),
    snatEntries: buildSnatEntries(input.compiledProvisionSpec, input.compiledSpec),
    dnatEntries: buildDnatEntries(input.compiledProvisionSpec, input.compiledSpec),
    hostNetworkInterfaces,
    bootstrapScripts: buildBootstrapScripts(input.compiledProvisionSpec),
    runtimeSelections: {
      imagePolicies: readRecord(runtimeSelectionsRec?.imagePolicies) ?? {},
      instanceTypePolicies: readRecord(runtimeSelectionsRec?.instanceTypePolicies) ?? {},
    },
    hosts: { publicEntry, officePrimary: compatibilityHosts.officePrimary, serverPrimary: compatibilityHosts.serverPrimary },
  };
}

function buildTopologySpecFromCompiledSpec(compiledSpec: RangeTemplateCompiledSpec | null | undefined): RangeTemplateTopologySpec | null {
  if (!compiledSpec) return null;
  const switchResources = resourcesOfType(compiledSpec, 'switch');
  const hostResources = resourcesOfType(compiledSpec, 'host');
  const vpcCidr = compiledSpec.topology?.vpcCidr;
  if (!vpcCidr || !switchResources.length || !hostResources.length) return null;
  const publicEntryHostKey =
    compiledSpec.topology?.publicEntryHostKey ??
    hostResources.find((r) => r.config.exposePublic)?.id ??
    hostResources.find((r) => r.config.role === 'entry')?.id;
  if (!publicEntryHostKey || !hostResources.find((r) => r.id === publicEntryHostKey)?.config.zoneKey) return null;

  return {
    vpcCidr,
    networkZones: switchResources.map((r) => ({
      key: requireValue(r.config.zoneKey, `compiledSpec.resources[${r.id}].config.zoneKey`),
      name: strOr(r.config.label, r.id),
      purpose: strOr(r.config.purpose, strOr(r.config.zoneKey, r.id)),
      cidr: requireValue(r.config.cidr, `compiledSpec.resources[${r.id}].config.cidr`),
      isPublicEntry: hostResources.some((h) => h.config.zoneKey === r.config.zoneKey && h.config.exposePublic === true),
    })),
    hosts: hostResources.map((r) => ({
      key: r.id,
      name: strOr(r.config.label, r.id),
      ...(typeof r.config.hostName === 'string' && r.config.hostName.trim() ? { hostName: r.config.hostName.trim() } : {}),
      zoneKey: requireValue(r.config.zoneKey, `compiledSpec.resources[${r.id}].config.zoneKey`),
      role: requireValue(r.config.role, `compiledSpec.resources[${r.id}].config.role`),
      privateIp: requireValue(r.config.privateIp, `compiledSpec.resources[${r.id}].config.privateIp`),
      ...(r.config.dns !== undefined ? { dns: r.config.dns as HostDnsConfig } : {}),
      ...(typeof r.config.exposePublic === 'boolean' ? { exposePublic: r.config.exposePublic } : {}),
    })),
    publicEntry: { hostKey: publicEntryHostKey, protocols: [{ protocol: 'ssh', port: 22 }] },
  };
}

function buildTopologySpecFromCompiledProvisionSpec(spec: CompiledProvisionSpecRecord | null | undefined): RangeTemplateTopologySpec | null {
  if (!spec) return null;
  const topology = readRecord(spec.topology);
  const vpcCidr = typeof topology?.vpcCidr === 'string' ? topology.vpcCidr : null;
  const entryHostKey = typeof topology?.entryHostKey === 'string' ? topology.entryHostKey : null;
  const rawZones = readArray(spec.networkZones);
  const rawHosts = readArray(spec.hosts);
  if (!vpcCidr || !entryHostKey || !rawZones.length || !rawHosts.length) return null;

  return {
    vpcCidr,
    networkZones: mapRecords(rawZones, (z) =>
      typeof z.key === 'string' && typeof z.name === 'string' && typeof z.cidr === 'string'
        ? { key: z.key, name: z.name, purpose: strOr(z.purpose, z.key), cidr: z.cidr, ...(typeof z.isPublicEntry === 'boolean' ? { isPublicEntry: z.isPublicEntry } : {}) }
        : null,
    ),
    hosts: mapRecords(rawHosts, (h) =>
      typeof h.key === 'string' && typeof h.name === 'string' && typeof h.zoneKey === 'string' && typeof h.role === 'string' && typeof h.primaryPrivateIp === 'string'
        ? {
            key: h.key, name: h.name,
            ...(typeof h.hostName === 'string' && h.hostName.trim() ? { hostName: h.hostName.trim() } : {}),
            zoneKey: h.zoneKey, role: h.role, privateIp: h.primaryPrivateIp,
            ...(typeof h.exposePublic === 'boolean' ? { exposePublic: h.exposePublic } : {}),
            ...(h.dns !== undefined ? { dns: h.dns as HostDnsConfig } : {}),
          }
        : null,
    ),
    publicEntry: { hostKey: entryHostKey, protocols: [{ protocol: 'ssh', port: 22 }] },
  };
}

function buildNatGateways(provisionSpec: CompiledProvisionSpecRecord | null | undefined, compiledSpec: RangeTemplateCompiledSpec | null | undefined) {
  if (provisionSpec) {
    return mapRecords(provisionSpec.natGateways, (r) =>
      typeof r.key === 'string' && typeof r.zoneKey === 'string'
        ? { key: r.key, name: strOr(r.name, r.key), zoneKey: r.zoneKey, snatEnabled: true }
        : null,
    );
  }
  return resourcesOfType(compiledSpec, 'nat_gateway').map((r) => ({
    key: r.id, name: strOr(r.config.label, r.id),
    zoneKey: requireValue(r.config.zoneKey, `compiledSpec.resources[${r.id}].config.zoneKey`),
    snatEnabled: Boolean(r.config.snatEnabled),
  }));
}

function buildEips(provisionSpec: CompiledProvisionSpecRecord | null | undefined, compiledSpec: RangeTemplateCompiledSpec | null | undefined) {
  if (provisionSpec) {
    return mapRecords(provisionSpec.eips, (r) =>
      typeof r.key === 'string' && typeof r.bindTargetKey === 'string'
        ? {
            key: r.key, name: strOr(r.name, r.key),
            bindTargetType: r.bindTargetType === 'nat_gateway' ? ('nat_gateway' as const) : ('host' as const),
            bindTargetKey: r.bindTargetKey,
            bandwidthMbps: typeof r.bandwidthMbps === 'number' ? r.bandwidthMbps : 10,
          }
        : null,
    );
  }
  return resourcesOfType(compiledSpec, 'eip').map((r) => ({
    key: r.id, name: strOr(r.config.label, r.id),
    bindTargetType: r.config.bindTargetType === 'nat_gateway' ? ('nat_gateway' as const) : ('host' as const),
    bindTargetKey: requireValue(r.config.bindTargetKey, `compiledSpec.resources[${r.id}].config.bindTargetKey`),
    bandwidthMbps: numOr(r.config.bandwidthMbps, 10),
  }));
}

function buildSecurityGroupRules(
  provisionSpec: CompiledProvisionSpecRecord | null | undefined,
  compiledSpec: RangeTemplateCompiledSpec | null | undefined,
  hosts: RangeTemplateHost[],
) {
  const explicitRules = provisionSpec
    ? mapRecords(provisionSpec.securityGroupRules, (r) => {
        if (typeof r.key !== 'string' || typeof r.targetHostKey !== 'string') return null;
        const protocol = strOr(r.protocol, 'tcp');
        return {
          key: r.key, name: strOr(r.name, r.key), targetHostKey: r.targetHostKey,
          ...(typeof r.targetDeviceIndex === 'number' ? { targetDeviceIndex: r.targetDeviceIndex } : {}),
          direction: strOr(r.direction, 'ingress'), policy: strOr(r.policy, 'accept'), protocol,
          portRange: normalizeAlibabaCloudPortRange(strOr(r.portRange, '22/22'), protocol),
          sourceCidr: strOr(r.sourceCidr, '0.0.0.0/0'), priority: typeof r.priority === 'number' ? r.priority : 1,
        };
      })
    : resourcesOfType(compiledSpec, 'security_group_rule').map((r) => {
        const protocol = requireValue(r.config.protocol, `compiledSpec.resources[${r.id}].config.protocol`);
        return {
          key: r.id, name: strOr(r.config.label, r.id),
          targetHostKey: requireValue(r.config.targetHostKey, `compiledSpec.resources[${r.id}].config.targetHostKey`),
          direction: requireValue(r.config.direction, `compiledSpec.resources[${r.id}].config.direction`),
          policy: requireValue(r.config.policy, `compiledSpec.resources[${r.id}].config.policy`),
          protocol,
          portRange: normalizeAlibabaCloudPortRange(requireValue(r.config.portRange, `compiledSpec.resources[${r.id}].config.portRange`), protocol),
          sourceCidr: requireValue(r.config.sourceCidr, `compiledSpec.resources[${r.id}].config.sourceCidr`),
          priority: numOr(r.config.priority, 1),
        };
      });

  if (explicitRules.length > 0 || provisionSpec?.securityGroupRulesConfigured === true) return explicitRules;
  return hosts.map((host) => ({
    key: `${host.key}-default-all`, name: `${host.key} default all ingress`, targetHostKey: host.key,
    direction: 'ingress', policy: 'accept', protocol: 'all', portRange: '-1/-1', sourceCidr: '0.0.0.0/0', priority: 1,
  }));
}

function buildAclDefinitions(provisionSpec: CompiledProvisionSpecRecord | null | undefined, compiledSpec: RangeTemplateCompiledSpec | null | undefined) {
  if (provisionSpec) {
    return mapRecords(provisionSpec.aclRules, (r) => {
      if (typeof r.key !== 'string' || typeof r.zoneKey !== 'string') return null;
      const protocol = strOr(r.protocol, 'tcp');
      return {
        key: r.key, name: strOr(r.name, r.key), zoneKey: r.zoneKey,
        direction: strOr(r.direction, 'inbound'), policy: normalizeAclPolicy(strOr(r.policy, 'accept')), protocol,
        portRange: normalizeAlibabaCloudPortRange(strOr(r.portRange, '22/22'), protocol),
        sourceCidr: strOr(r.sourceCidr, '0.0.0.0/0'), priority: typeof r.priority === 'number' ? r.priority : 1,
      };
    });
  }
  return resourcesOfType(compiledSpec, 'acl').map((r) => {
    const protocol = requireValue(r.config.protocol, `compiledSpec.resources[${r.id}].config.protocol`);
    return {
      key: r.id, name: strOr(r.config.label, r.id),
      zoneKey: requireValue(r.config.zoneKey, `compiledSpec.resources[${r.id}].config.zoneKey`),
      direction: requireValue(r.config.direction, `compiledSpec.resources[${r.id}].config.direction`),
      policy: normalizeAclPolicy(requireValue(r.config.policy, `compiledSpec.resources[${r.id}].config.policy`)),
      protocol,
      portRange: normalizeAlibabaCloudPortRange(requireValue(r.config.portRange, `compiledSpec.resources[${r.id}].config.portRange`), protocol),
      sourceCidr: requireValue(r.config.sourceCidr, `compiledSpec.resources[${r.id}].config.sourceCidr`),
      priority: numOr(r.config.priority, 1),
    };
  });
}

function buildSnatEntries(provisionSpec: CompiledProvisionSpecRecord | null | undefined, compiledSpec: RangeTemplateCompiledSpec | null | undefined) {
  if (provisionSpec) {
    return mapRecords(provisionSpec.snatEntries, (r) =>
      typeof r.key === 'string' && typeof r.zoneKey === 'string'
        ? {
            key: r.key, name: strOr(r.name, r.key), sourceZoneKey: r.zoneKey,
            natGatewayKey: requireValue(r.natGatewayKey, `compiledProvisionSpec.snatEntries[${r.key}].natGatewayKey`),
            eipKey: requireValue(r.eipKey, `compiledProvisionSpec.snatEntries[${r.key}].eipKey`),
          }
        : null,
    );
  }
  return resourcesOfType(compiledSpec, 'snat_entry').map((r) => ({
    key: r.id, name: strOr(r.config.label, r.id),
    natGatewayKey: requireValue(r.config.natGatewayKey, `compiledSpec.resources[${r.id}].config.natGatewayKey`),
    sourceZoneKey: requireValue(r.config.sourceZoneKey, `compiledSpec.resources[${r.id}].config.sourceZoneKey`),
    eipKey: requireValue(r.config.eipKey, `compiledSpec.resources[${r.id}].config.eipKey`),
  }));
}

function buildDnatEntries(provisionSpec: CompiledProvisionSpecRecord | null | undefined, compiledSpec: RangeTemplateCompiledSpec | null | undefined) {
  if (provisionSpec) {
    return mapRecords(provisionSpec.dnatEntries, (r) =>
      typeof r.key === 'string' && typeof r.hostKey === 'string'
        ? {
            key: r.key, name: strOr(r.name, r.key), backendHostKey: r.hostKey,
            natGatewayKey: requireValue(r.natGatewayKey, `compiledProvisionSpec.dnatEntries[${r.key}].natGatewayKey`),
            eipKey: requireValue(r.eipKey, `compiledProvisionSpec.dnatEntries[${r.key}].eipKey`),
            ...(typeof r.backendPrivateIp === 'string' ? { backendPrivateIp: r.backendPrivateIp } : {}),
            ...(typeof r.backendZoneKey === 'string' ? { backendZoneKey: r.backendZoneKey } : {}),
            externalPort: typeof r.externalPort === 'number' ? r.externalPort : 0,
            internalPort: typeof r.internalPort === 'number' ? r.internalPort : 0,
            protocol: strOr(r.protocol, 'tcp'),
          }
        : null,
    );
  }
  return resourcesOfType(compiledSpec, 'dnat_entry').map((r) => ({
    key: r.id, name: strOr(r.config.label, r.id),
    natGatewayKey: requireValue(r.config.natGatewayKey, `compiledSpec.resources[${r.id}].config.natGatewayKey`),
    eipKey: requireValue(r.config.eipKey, `compiledSpec.resources[${r.id}].config.eipKey`),
    backendHostKey: requireValue(r.config.backendHostKey, `compiledSpec.resources[${r.id}].config.backendHostKey`),
    ...(typeof r.config.backendPrivateIp === 'string'
      ? { backendPrivateIp: r.config.backendPrivateIp, ...(typeof r.config.backendZoneKey === 'string' ? { backendZoneKey: r.config.backendZoneKey } : {}) }
      : {}),
    externalPort: numOr(r.config.externalPort, 0),
    internalPort: numOr(r.config.internalPort, 0),
    protocol: requireValue(r.config.protocol, `compiledSpec.resources[${r.id}].config.protocol`),
  }));
}

function buildHostDnsConfigs(
  input: { compiledProvisionSpec?: CompiledProvisionSpecRecord | null; compiledSpec?: RangeTemplateCompiledSpec | null },
  hosts: RangeTemplateHost[],
  hostNetworkInterfaces: EnterpriseProvisionPlan['hostNetworkInterfaces'],
) {
  const result = new Map<string, HostDnsConfig>();
  const compiledHosts = readArray(input.compiledProvisionSpec?.hosts).map(readRecord);
  const switchZoneKeys = new Map(
    resourcesOfType(input.compiledSpec, 'switch').map((entry) => [entry.id, typeof entry.config.zoneKey === 'string' ? entry.config.zoneKey : undefined]),
  );

  for (const host of hosts) {
    const compiledHost = compiledHosts.find((entry) => entry?.key === host.key);
    const resource = input.compiledSpec?.resources.find((entry) => entry.type === 'host' && entry.id === host.key);
    const dns = compiledHost?.dns ?? resource?.config.dns ?? host.dns;
    if (dns === undefined) continue;
    const interfaces = hostNetworkInterfaces.find((entry) => entry.hostKey === host.key)?.interfaces ?? [];
    const resourceNics = readArray(resource?.config.nics).map(readRecord);
    const nicIds = interfaces.flatMap((nic) => (nic.nicId ? [nic.nicId] : []));
    const config = validateHostDnsConfig(
      dns,
      nicIds.length > 0 ? nicIds : resourceNics.flatMap((nic) => (typeof nic?.id === 'string' ? [nic.id] : [])),
      `hosts.${host.key}.dns`,
    );
    if (interfaces.length === 0 && resourceNics.length > 0) {
      hostNetworkInterfaces.push({
        hostKey: host.key,
        interfaces: resourceNics.map((nic, deviceIndex) => ({
          nicId: requireValue(nic?.id, `hosts.${host.key}.nics.id`),
          deviceIndex,
          zoneKey: requireValue(
            typeof nic?.zoneKey === 'string'
              ? nic.zoneKey
              : switchZoneKeys.get(typeof nic?.switchId === 'string' ? nic.switchId : '') ?? (deviceIndex === 0 ? host.zoneKey : undefined),
            `hosts.${host.key}.nics.zoneKey`,
          ),
          privateIp: requireValue(nic?.privateIp, `hosts.${host.key}.nics.privateIp`),
          ...(Array.isArray(nic?.secondaryIps) ? { secondaryIps: nic.secondaryIps.filter((ip): ip is string => typeof ip === 'string') } : {}),
          ...(typeof nic?.description === 'string' ? { description: nic.description } : {}),
        })),
      });
    }
    result.set(host.key, config);
  }
  return result;
}

function buildHostNetworkInterfaces(provisionSpec: CompiledProvisionSpecRecord | null | undefined) {
  if (!provisionSpec) return [];
  return mapRecords(provisionSpec.hosts, (record) => {
    if (typeof record.key !== 'string') return null;
    const interfaces = mapRecords(record.networkInterfaces, (nic) =>
      typeof nic.zoneKey === 'string' && typeof nic.privateIp === 'string'
        ? {
            ...(typeof nic.nicId === 'string' ? { nicId: nic.nicId } : {}),
            deviceIndex: typeof nic.deviceIndex === 'number' ? nic.deviceIndex : 0,
            zoneKey: nic.zoneKey, privateIp: nic.privateIp,
            ...(Array.isArray(nic.secondaryIps) ? { secondaryIps: nic.secondaryIps.filter((ip): ip is string => typeof ip === 'string') } : {}),
            ...(typeof nic.description === 'string' ? { description: nic.description } : {}),
          }
        : null,
    );
    return { hostKey: record.key, interfaces };
  });
}

function buildBootstrapScripts(provisionSpec: CompiledProvisionSpecRecord | null | undefined) {
  if (!provisionSpec) return [];
  return mapRecords(provisionSpec.bootstrapScripts, (r) =>
    typeof r.key === 'string' && typeof r.content === 'string'
      ? {
          key: r.key, name: strOr(r.name, r.key),
          type: r.type === 'cloud-init' ? ('cloud-init' as const) : ('shell' as const),
          content: r.content,
          targetHostKeys: readArray(r.targetHostKeys).filter((item): item is string => typeof item === 'string'),
        }
      : null,
  );
}

function findPublicEntryHost(topologySpec: RangeTemplateTopologySpec, compiledProvisionSpec?: CompiledProvisionSpecRecord | null): RangeTemplateHost {
  const host = topologySpec.hosts.find((item) => item.key === topologySpec.publicEntry.hostKey);
  if (host) return host;
  const container = [...readArray((topologySpec as { containers?: unknown }).containers), ...readArray(compiledProvisionSpec?.containers)]
    .map(readRecord)
    .find((item) => item?.key === topologySpec.publicEntry.hostKey);
  if (container && typeof container.key === 'string' && typeof container.zoneKey === 'string') {
    return {
      key: container.key, name: strOr(container.name, container.key), zoneKey: container.zoneKey,
      privateIp: strOr(container.fixedIp, ''), role: 'entry', exposePublic: true,
    };
  }
  throw new Error(`Template topology public entry host not found: ${topologySpec.publicEntry.hostKey}`);
}

function deriveCompatibilityZones(topologySpec: RangeTemplateTopologySpec, entryZoneKey: string) {
  const entryZone = topologySpec.networkZones.find((z) => z.key === entryZoneKey) ?? topologySpec.networkZones[0];
  if (!entryZone) throw new Error('Template topology does not define any network zone');
  const remaining = topologySpec.networkZones.filter((z) => z.key !== entryZone.key);
  return { dmz: entryZone, office: remaining[0] ?? entryZone, server: remaining[1] ?? remaining[0] ?? entryZone };
}

function deriveCompatibilityHosts(
  topologySpec: RangeTemplateTopologySpec,
  publicEntry: RangeTemplateHost,
  zones: { dmz: RangeTemplateNetworkZone; office: RangeTemplateNetworkZone; server: RangeTemplateNetworkZone },
) {
  const nonEntryHosts = topologySpec.hosts.filter((h) => h.key !== publicEntry.key);
  const officePrimary = nonEntryHosts.find((h) => h.zoneKey === zones.office.key) ?? nonEntryHosts[0] ?? publicEntry;
  const serverPrimary =
    nonEntryHosts.find((h) => h.zoneKey === zones.server.key && h.key !== officePrimary.key) ??
    nonEntryHosts.find((h) => h.key !== officePrimary.key) ??
    officePrimary;
  return { officePrimary, serverPrimary };
}
