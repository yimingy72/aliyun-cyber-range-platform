import {
  compileTemplateTopology,
  type ScenarioGraphDraft,
} from '@aliyun-cyber-range/scenario-runtime/compiled';
import type {
  RangeTemplateCompiledSpec,
  RangeTemplateTopologySpec,
} from '../../src/admin/admin-record.types';

export function completeTemplatePayload(
  topology: RangeTemplateTopologySpec,
  image = { id: 'asset-1', imageId: 'image-1', displayName: 'Fixture Image' },
) {
  const entryZone = topology.hosts.find((h) => h.key === topology.publicEntry.hostKey)!.zoneKey;
  const switches = topology.networkZones.map((zone, i) => ({
    id: `switch-${i + 1}`,
    kind: 'switch' as const,
    label: zone.name,
    zoneKey: zone.key,
    cidr: zone.cidr,
    purpose: zone.purpose,
    aclRules: [],
    nat: {
      snatEnabled: false,
      dnatMappings:
        zone.key === entryZone
          ? [
              {
                key: 'entry-ssh',
                targetHostId: topology.publicEntry.hostKey,
                protocol: 'tcp' as const,
                externalPort: 22,
                internalPort: 22,
              },
            ]
          : [],
    },
  }));
  const hosts = topology.hosts.map((h) => ({
    id: h.key,
    kind: 'ecs' as const,
    label: h.name,
    hostName: h.hostName ?? undefined,
    zoneKey: h.zoneKey,
    role: h.role,
    privateIp: h.privateIp,
    exposePublic: h.key === topology.publicEntry.hostKey,
    image: image.displayName,
    imageName: image.displayName,
    imageId: image.imageId,
    platformImageAssetId: image.id,
    imageStrategy: { mode: 'fixed' as const, imageId: image.imageId },
    instanceTypeStrategy: { mode: 'auto' as const },
    nics: [
      {
        id: `${h.key}-nic`,
        switchId: switches.find((n) => n.zoneKey === h.zoneKey)!.id,
        privateIp: h.privateIp,
        secondaryIps: [],
        securityGroupRules: [],
      },
    ],
    dnatMappings: [],
    networkInterfaces: [],
    portGroups: [],
    initScript: '',
  }));
  const graph: ScenarioGraphDraft = {
    schemaVersion: '2.0.0',
    nodes: [
      {
        id: 'router',
        kind: 'router',
        label: 'Router',
        routeRole: 'egress',
        egressType: 'internet',
        bindEip: false,
      },
      ...switches,
      ...hosts,
    ],
    edges: [
      ...switches.map((n) => ({
        id: `router-${n.id}`,
        fromNodeId: 'router',
        toNodeId: n.id,
        relationType: 'manual' as const,
      })),
      ...hosts.map((n) => ({
        id: `edge-${n.id}`,
        fromNodeId: n.nics[0]!.switchId,
        toNodeId: n.id,
        relationType: 'manual' as const,
      })),
    ],
  };
  const compiled = JSON.parse(
    JSON.stringify(
      compileTemplateTopology(graph, {
        name: 'Template 1',
        slug: 'template-1',
        version: 'v1',
        cloudProvider: 'alibaba_cloud',
        iacType: 'opentofu',
        modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
        primaryVpcCidr: topology.vpcCidr,
        secondaryVpcCidrs: [],
        publicEntryProtocols: topology.publicEntry.protocols,
      }),
    ),
  ) as ReturnType<typeof compileTemplateTopology>;
  return {
    topologyGraph: compiled.topologyGraph as unknown as Record<string, unknown>,
    topologySpec: compiled.topologySpec as RangeTemplateTopologySpec,
    scenarioTemplateSpec: compiled.scenarioTemplateSpec,
    compiledProvisionSpec: compiled.compiledProvisionSpec,
    compiledSpec: compiled.compiledSpec as RangeTemplateCompiledSpec,
  };
}
