import { normalizeAlibabaCloudPortRange } from './alibaba-cloud-port-range';
import { validateHostDnsConfig } from './host-dns';
import { resolvePreferredInstanceTypes } from './instance-type-catalog';
import {
  getPlatformDefaultSecurityGroupRules,
  resolveUniqueDnatEntryHost,
  type TemplateNode,
} from './scenario-graph';
import type {
  ScenarioTemplateAclRule,
  ScenarioTemplateAccessConfig,
  ScenarioTemplateBootstrapConfig,
  ScenarioTemplateDnatMapping,
  ScenarioTemplateHost,
  ScenarioTemplateHostNic,
  ScenarioTemplateMetadata,
  ScenarioTemplateNatConfig,
  ScenarioTemplateNetworkZone,
  ScenarioTemplateRuntimePreferences,
  ScenarioTemplateSecurityGroupRule,
  ScenarioTemplateSpec,
} from './scenario-template-spec';

export type TopologyGraphDraft = {
  schemaVersion: string;
  nodes: TemplateNode[];
  edges: Array<Record<string, unknown>>;
};

type SwitchNode = Extract<TemplateNode, { kind: 'switch' }>;
type EcsNode = Extract<TemplateNode, { kind: 'ecs' }>;
type ContainerNode = Extract<TemplateNode, { kind: 'container' }>;

type SwitchNatDraft = {
  snatEnabled?: boolean;
  dnatMappings?: Array<{
    key?: string;
    targetHostId?: string;
    externalPort?: number;
    internalPort?: number;
    protocol?: string;
    description?: string;
  }>;
};

type NetworkRuleDraft = {
  key?: string;
  direction?: string;
  protocol?: string;
  portRange?: string;
  sourceCidr?: string;
  destinationCidr?: string;
  policy?: string;
  priority?: number;
  description?: string;
};

type HostNicDraft = {
  id?: string;
  switchId?: string;
  zoneKey?: string;
  privateIp?: string;
  secondaryIps?: string[];
  securityGroupRules?: NetworkRuleDraft[];
  securityGroupRulesMode?: 'default' | 'custom';
};

const SHARED_NAT_GATEWAY_KEY = 'nat-shared';
const SHARED_SNAT_EIP_KEY = 'eip-snat-shared';
const SHARED_DNAT_EIP_KEY = 'eip-dnat-shared';

const readRecord = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : null);
const readNics = (host: EcsNode): HostNicDraft[] => {
  const nics = readRecord(host)?.nics;
  return Array.isArray(nics) ? (nics as HostNicDraft[]) : [];
};
const readSwitchNat = (node: SwitchNode): SwitchNatDraft | null => readRecord(readRecord(node)?.nat) as SwitchNatDraft | null;
const readTransportProtocol = (v?: string): 'tcp' | 'udp' => (v === 'udp' ? 'udp' : 'tcp');

function mapSecurityGroupRule(
  rule: NetworkRuleDraft,
  key: string,
  targetHostKey: string,
  targetDeviceIndex?: number,
): ScenarioTemplateSecurityGroupRule {
  const protocol = typeof rule.protocol === 'string' ? rule.protocol : 'all';
  return {
    key,
    targetHostKey,
    ...(targetDeviceIndex !== undefined ? { targetDeviceIndex } : {}),
    direction: rule.direction === 'egress' ? 'egress' : 'ingress',
    protocol,
    portRange: normalizeAlibabaCloudPortRange(typeof rule.portRange === 'string' ? rule.portRange : '-1/-1', protocol),
    sourceCidr: typeof rule.sourceCidr === 'string' ? rule.sourceCidr : '0.0.0.0/0',
    policy: rule.policy === 'drop' ? 'drop' : 'accept',
    priority: typeof rule.priority === 'number' ? rule.priority : 1,
  };
}

function collectSwitchDnatMappings(
  switchNodes: readonly SwitchNode[],
  targetId: string,
  resolveBackendIp: (switchNode: SwitchNode) => string | undefined,
): ScenarioTemplateDnatMapping[] {
  return switchNodes.flatMap((switchNode) => {
    const dnatMappings = Array.isArray(readSwitchNat(switchNode)?.dnatMappings) ? readSwitchNat(switchNode)!.dnatMappings! : [];
    return dnatMappings
      .filter((m) => m.targetHostId === targetId)
      .map((m, index) => {
        const backendPrivateIp = resolveBackendIp(switchNode);
        return {
          name: m.key ?? m.description ?? `${targetId}-dnat-${index + 1}`,
          ...(backendPrivateIp ? { backendPrivateIp, backendZoneKey: switchNode.zoneKey } : {}),
          externalPort: typeof m.externalPort === 'number' ? m.externalPort : 0,
          internalPort: typeof m.internalPort === 'number' ? m.internalPort : 0,
          protocol: readTransportProtocol(m.protocol),
        };
      })
      .filter((m) => m.externalPort > 0 && m.internalPort > 0);
  });
}

function readResolvedInstanceTypePolicy(node: EcsNode, provider: ScenarioTemplateMetadata['cloudProvider']) {
  const raw = node.instanceTypeStrategy.instanceType;
  const fixedInstanceType = typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined;
  if (node.instanceTypeStrategy.mode === 'fixed' && fixedInstanceType) {
    return { mode: 'fixed' as const, instanceType: fixedInstanceType, preferredInstanceTypes: undefined };
  }

  const configured = node.instanceTypeStrategy.preferredInstanceTypes?.filter((item) => item.trim().length > 0) ?? [];
  const preferred = configured.length > 0
    ? configured
    : provider === 'alibaba_cloud'
      ? resolvePreferredInstanceTypes(node.cpu, node.memory)
      : [];
  if (preferred.length > 0) {
    return { mode: 'prefer-list' as const, instanceType: undefined, preferredInstanceTypes: [...preferred] };
  }
  return {
    mode: node.instanceTypeStrategy.mode === 'prefer-family' ? ('prefer-list' as const) : node.instanceTypeStrategy.mode,
    instanceType: fixedInstanceType,
    preferredInstanceTypes: node.instanceTypeStrategy.preferredInstanceTypes,
  };
}

function readHostPrimaryPlacement(node: EcsNode, switchById: Map<string, SwitchNode>, switchNodes: readonly SwitchNode[]) {
  const primaryNic = readNics(node)[0];
  const resolvedSwitch =
    (typeof primaryNic?.switchId === 'string' ? switchById.get(primaryNic.switchId) : null) ??
    (typeof primaryNic?.zoneKey === 'string' ? switchNodes.find((s) => s.zoneKey === primaryNic.zoneKey) : null);
  return {
    zoneKey: resolvedSwitch?.zoneKey ?? primaryNic?.zoneKey ?? node.zoneKey,
    privateIp: primaryNic?.privateIp ?? node.privateIp,
  };
}

export function buildScenarioTemplateSpecFromTopologyGraph(input: {
  topologyGraph: TopologyGraphDraft;
  metadata: ScenarioTemplateMetadata;
  defaults?: { vpcCidr?: string; defaultRegion?: string; defaultZoneId?: string };
}): ScenarioTemplateSpec {
  const switchNodes = input.topologyGraph.nodes.filter((n): n is SwitchNode => n.kind === 'switch');
  const hostNodes = input.topologyGraph.nodes.filter((n): n is EcsNode => n.kind === 'ecs');
  const containerNodes = input.topologyGraph.nodes.filter((n): n is ContainerNode => n.kind === 'container');
  const switchById = new Map(switchNodes.map((node) => [node.id, node]));

  const entryResolution = resolveUniqueDnatEntryHost(input.topologyGraph.nodes);
  const dnatHostIds = new Set(
    entryResolution.kind === 'single'
      ? [entryResolution.targetHostId]
      : entryResolution.kind === 'multiple'
        ? entryResolution.targetHostIds
        : [],
  );
  // Keep a management host for legacy access summaries without implying a public mapping.
  const entryHostId = [...dnatHostIds][0] ?? hostNodes[0]?.id ?? containerNodes[0]?.id;
  const entryHost = hostNodes.find((n) => n.id === entryHostId) ?? null;
  const entryContainer = !entryHost ? containerNodes.find((n) => n.id === entryHostId) ?? null : null;

  const derivedNatSwitch = switchNodes.find((node) => {
    const natDraft = readSwitchNat(node);
    return Boolean(natDraft?.snatEnabled) || (Array.isArray(natDraft?.dnatMappings) && natDraft.dnatMappings.length > 0);
  });
  const snatEnabled = switchNodes.some((n) => Boolean(n.nat?.snatEnabled));
  const dnatEnabled = switchNodes.some((n) => (n.nat?.dnatMappings?.length ?? 0) > 0);

  const nat: ScenarioTemplateNatConfig = {
    natGateways: derivedNatSwitch
      ? [{ key: SHARED_NAT_GATEWAY_KEY, name: '共享 NAT', zoneKey: derivedNatSwitch.zoneKey }]
      : [],
    eips: [
      ...(snatEnabled
        ? [{ key: SHARED_SNAT_EIP_KEY, name: '共享 SNAT EIP', bindTargetType: 'nat_gateway' as const, bindTargetKey: SHARED_NAT_GATEWAY_KEY, bandwidthMbps: 30 }]
        : []),
      ...(dnatEnabled
        ? [{ key: SHARED_DNAT_EIP_KEY, name: '共享 DNAT EIP', bindTargetType: 'nat_gateway' as const, bindTargetKey: SHARED_NAT_GATEWAY_KEY, bandwidthMbps: 30 }]
        : []),
    ],
  };

  const access: ScenarioTemplateAccessConfig = {
    portGroups: hostNodes.flatMap((host) =>
      (host.portGroups ?? []).map((group, index) => ({
        key: `${host.id}-port-group-${index + 1}`,
        name: group.name,
        rules: [group],
      })),
    ),
    securityGroupRules: hostNodes.flatMap((host) =>
      readNics(host).flatMap<ScenarioTemplateSecurityGroupRule>((nic, nicIndex) => {
        const storedRules = nic.securityGroupRules ?? [];
        const useDefaults =
          nicIndex === 0 &&
          (nic.securityGroupRulesMode === 'default' || (nic.securityGroupRulesMode === undefined && storedRules.length === 0));
        const rules = useDefaults
          ? getPlatformDefaultSecurityGroupRules(nic.id ?? `${host.id}-nic-${nicIndex + 1}`)
          : storedRules;
        return rules.map((rule, i) =>
          mapSecurityGroupRule(rule, `${host.id}-${nic.id ?? nicIndex}-${rule.key ?? i + 1}`, host.id, nicIndex),
        );
      }),
    ),
    aclRules: switchNodes.flatMap<ScenarioTemplateAclRule>((node) => {
      const rawAcls = readRecord(node)?.aclRules;
      const aclRules = Array.isArray(rawAcls) ? (rawAcls as NetworkRuleDraft[]) : [];
      return aclRules.map((rule, index) => {
        const protocol = typeof rule.protocol === 'string' ? rule.protocol : 'all';
        return {
          key: rule.key ?? `${node.id}-acl-${index + 1}`,
          zoneKey: node.zoneKey,
          direction: rule.direction === 'outbound' ? 'outbound' : 'inbound',
          protocol,
          portRange: normalizeAlibabaCloudPortRange(typeof rule.portRange === 'string' ? rule.portRange : '-1/-1', protocol),
          sourceCidr:
            rule.direction === 'outbound' && rule.destinationCidr
              ? rule.destinationCidr
              : typeof rule.sourceCidr === 'string'
                ? rule.sourceCidr
                : '0.0.0.0/0',
          policy: rule.policy === 'drop' ? 'drop' : 'allow',
          priority: typeof rule.priority === 'number' ? rule.priority : 1,
        };
      });
    }),
  };

  const bootstrap: ScenarioTemplateBootstrapConfig = {
    scripts: hostNodes
      .filter((host) => host.initScript.trim().length > 0)
      .map((host) => ({
        key: `${host.id}-bootstrap`,
        name: `${host.label} 初始化脚本`,
        type: 'shell' as const,
        content: host.initScript,
      })),
  };

  const runtimePreferences: ScenarioTemplateRuntimePreferences = {
    imagePolicies: hostNodes.map((host) => ({
      key: `${host.id}-image-policy`,
      mode: host.imageStrategy.mode,
      platformImageAssetId: host.platformImageAssetId,
      imageId: host.imageStrategy.imageId,
      preferredImageIds: host.imageStrategy.preferredImageIds,
    })),
    instanceTypePolicies: hostNodes.map((host) => ({
      key: `${host.id}-instance-type-policy`,
      ...readResolvedInstanceTypePolicy(host, input.metadata.cloudProvider),
    })),
  };

  return {
    schemaVersion: '1.0.0',
    metadata: input.metadata,
    topology: {
      vpcCidr: input.defaults?.vpcCidr ?? '10.0.0.0/16',
      entryHostKey: entryHost?.id ?? entryContainer?.id ?? '',
      defaultRegion: input.defaults?.defaultRegion,
      defaultZoneId: input.defaults?.defaultZoneId,
    },
    networkZones: switchNodes.map<ScenarioTemplateNetworkZone>((node) => {
      const switchNat = readSwitchNat(node);
      const isEntry = (node.nat?.dnatMappings?.length ?? 0) > 0;
      return {
        key: node.zoneKey,
        name: node.label,
        cidr: node.cidr,
        purpose: node.purpose,
        isPublicEntry: isEntry,
        routeRole: isEntry ? 'entry' : 'internal',
        snat: switchNat
          ? {
              enabled: Boolean(switchNat.snatEnabled),
              ...(switchNat.snatEnabled ? { natGatewayKey: SHARED_NAT_GATEWAY_KEY, eipKey: SHARED_SNAT_EIP_KEY } : {}),
            }
          : {
              enabled: Boolean(node.snatEnabled),
              natGatewayKey: node.snatNatGatewayKey || undefined,
              eipKey: node.snatEipKey || undefined,
            },
      };
    }),
    hosts: hostNodes.map<ScenarioTemplateHost>((node) => {
      const nics = readNics(node);
      const normalizedNetworkInterfaces: ScenarioTemplateHostNic[] =
        nics.length > 0
          ? nics.flatMap((nic, index) => {
              const switchNode =
                (typeof nic.switchId === 'string' ? switchById.get(nic.switchId) : null) ??
                (typeof nic.zoneKey === 'string' ? switchNodes.find((s) => s.zoneKey === nic.zoneKey) : null);
              const zoneKey = switchNode?.zoneKey ?? nic.zoneKey;
              const privateIp = typeof nic.privateIp === 'string' ? nic.privateIp : '';
              return zoneKey && privateIp
                ? [{ nicId: nic.id, deviceIndex: index, zoneKey, privateIp, secondaryIps: nic.secondaryIps ?? [] }]
                : [];
            })
          : (node.networkInterfaces ?? []).map((ni, index) => ({
              deviceIndex: index,
              zoneKey: ni.zoneKey,
              privateIp: ni.privateIp,
            }));

      const switchDnatMappings = collectSwitchDnatMappings(
        switchNodes,
        node.id,
        (sw) => node.nics?.find((nic) => nic.switchId === sw.id)?.privateIp,
      );
      const dnatConfig =
        switchDnatMappings.length > 0
          ? { natGatewayKey: SHARED_NAT_GATEWAY_KEY, eipKey: SHARED_DNAT_EIP_KEY, mappings: switchDnatMappings }
          : {
              natGatewayKey: node.dnatMappings[0]?.natGatewayKey,
              eipKey: node.dnatMappings[0]?.eipKey,
              mappings: (node.dnatMappings ?? []).map<ScenarioTemplateDnatMapping>((m) => ({
                name: m.name,
                externalPort: m.externalPort,
                internalPort: m.internalPort,
                protocol: readTransportProtocol(m.protocol),
              })),
            };
      const primaryPlacement = readHostPrimaryPlacement(node, switchById, switchNodes);

      return {
        key: node.id,
        name: node.hostName?.trim() || node.label.trim() || node.id,
        hostName: node.hostName?.trim() || undefined,
        role: node.role,
        zoneKey: primaryPlacement.zoneKey,
        primaryPrivateIp: primaryPlacement.privateIp,
        exposePublic: dnatHostIds.has(node.id),
        image: node.image || node.imageId || node.imageName,
        platformImageAssetId: node.platformImageAssetId,
        imageId: node.imageId,
        networkInterfaces: normalizedNetworkInterfaces,
        ...(node.dns !== undefined
          ? { dns: validateHostDnsConfig(node.dns, normalizedNetworkInterfaces.flatMap((n) => (n.nicId ? [n.nicId] : [])), `ECS ${node.id}.dns`) }
          : {}),
        portGroupRefs: (node.portGroups ?? []).map((_, index) => `${node.id}-port-group-${index + 1}`),
        dnat: { enabled: dnatConfig.mappings.length > 0, ...dnatConfig },
        bootstrapRef: node.initScript.trim().length > 0 ? `${node.id}-bootstrap` : undefined,
        imagePolicyRef: `${node.id}-image-policy`,
        instanceTypePolicyRef: `${node.id}-instance-type-policy`,
        accountPreset:
          typeof node.customPassword === 'string' && node.customPassword.length > 0
            ? { password: node.customPassword }
            : undefined,
      };
    }),
    ...(containerNodes.length > 0
      ? {
          containers: containerNodes.map((node) => {
            const linkedSwitch = node.switchId ? switchById.get(node.switchId) : switchNodes.find((s) => s.zoneKey === node.zoneKey);
            const containerDnatMappings = collectSwitchDnatMappings(switchNodes, node.id, () => node.fixedIp.trim());
            return {
              key: node.id,
              name: node.label.trim() || node.id,
              image: node.image.trim(),
              zoneKey: linkedSwitch?.zoneKey ?? node.zoneKey,
              fixedIp: node.fixedIp.trim(),
              ports: (node.ports ?? []).map((p) => ({
                containerPort: p.containerPort,
                protocol: p.protocol === 'udp' ? 'udp' : 'tcp',
                ...(p.hostPort !== undefined ? { hostPort: p.hostPort } : {}),
              })),
              env: { ...(node.env ?? {}) },
              ...(node.cpuLimit !== undefined ? { cpuLimit: node.cpuLimit } : {}),
              ...(node.memoryLimitMb !== undefined ? { memoryLimitMb: node.memoryLimitMb } : {}),
              ...(node.diskQuotaGb !== undefined ? { diskQuotaGb: node.diskQuotaGb } : {}),
              privileged: Boolean(node.privileged),
              capabilitiesAdd: [...(node.capabilitiesAdd ?? [])],
              publicAccess: node.publicAccess ?? { mode: 'none' as const },
              ...(containerDnatMappings.length > 0
                ? { dnat: { enabled: true, natGatewayKey: SHARED_NAT_GATEWAY_KEY, eipKey: SHARED_DNAT_EIP_KEY, mappings: containerDnatMappings } }
                : {}),
              ...(node.command ? { command: [...node.command] } : {}),
              ...(node.entrypoint ? { entrypoint: [...node.entrypoint] } : {}),
              ...(node.securityGroupRules?.length
                ? {
                    securityGroupRules: node.securityGroupRules.map((rule, i) =>
                      mapSecurityGroupRule(rule, `${node.id}-${rule.key ?? i + 1}`, node.id),
                    ),
                  }
                : {}),
            };
          }),
        }
      : {}),
    nat,
    access,
    bootstrap,
    runtimePreferences,
  };
}
