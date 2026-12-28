import { describe, expect, it } from 'vitest';
import {
  buildScenarioTemplateSpecFromTopologyGraph,
  compileScenarioTemplateSpec,
} from '@aliyun-cyber-range/scenario-runtime';

const baseMeta = {
  name: '综合靶场',
  slug: 'enterprise-range',
  version: 'v1',
  cloudProvider: 'alibaba_cloud' as const,
  iacType: 'opentofu' as const,
};

function ecsNode(overrides: Record<string, unknown>) {
  return {
    id: 'ecs-1',
    kind: 'ecs',
    label: 'ECS 1',
    instanceName: 'ecs-1',
    hostName: 'ecs-1',
    zoneKey: 'core',
    role: 'host',
    privateIp: '10.10.0.10',
    exposePublic: false,
    image: 'ubuntu_22_04_x64_20G_alibase',
    imageId: 'ubuntu_22_04_x64_20G_alibase',
    cpu: 2,
    memory: 2,
    dnatMappings: [],
    networkInterfaces: [{ zoneKey: 'core', privateIp: '10.10.0.10' }],
    portGroups: [],
    initScript: '',
    imageStrategy: { mode: 'fixed', imageId: 'ubuntu_22_04_x64_20G_alibase' },
    instanceTypeStrategy: { mode: 'auto', preferredInstanceTypes: [] },
    ...overrides,
  };
}

describe('scenario-runtime topology compiler contract', () => {
  it('carries platformImageAssetId and exact imageId into compiled provision spec', () => {
    const scenario = buildScenarioTemplateSpecFromTopologyGraph({
      metadata: baseMeta,
      topologyGraph: {
        schemaVersion: '2.0.0',
        edges: [],
        nodes: [ecsNode({ platformImageAssetId: 'asset-ubuntu-2204', imageId: 'img-exact-1', exposePublic: true, role: 'entry' })] as any,
      },
      defaults: { vpcCidr: '10.0.0.0/16' },
    });
    expect(scenario.hosts[0]).toMatchObject({ platformImageAssetId: 'asset-ubuntu-2204', imageId: 'img-exact-1' });
    expect(compileScenarioTemplateSpec(scenario).hosts[0]).toMatchObject({ platformImageAssetId: 'asset-ubuntu-2204', imageId: 'img-exact-1' });
  });

  it('materializes default SG rules per ECS while preserving custom empty rule sets', () => {
    const template = buildScenarioTemplateSpecFromTopologyGraph({
      metadata: baseMeta,
      topologyGraph: {
        schemaVersion: '2.0.0',
        edges: [],
        nodes: [
          { id: 'sw-1', kind: 'switch', label: 'Core', zoneKey: 'core', cidr: '10.0.0.0/24', purpose: 'business-zone', aclRules: [], nat: { snatEnabled: false, dnatMappings: [] } },
          ecsNode({ id: 'ecs-default', nics: [{ id: 'nic-1', switchId: 'sw-1', privateIp: '10.0.0.10', secondaryIps: [], securityGroupRules: [], securityGroupRulesMode: 'default' }] }),
          ecsNode({ id: 'ecs-empty', privateIp: '10.0.0.11', nics: [{ id: 'nic-2', switchId: 'sw-1', privateIp: '10.0.0.11', secondaryIps: [], securityGroupRules: [], securityGroupRulesMode: 'custom' }] }),
        ] as any,
      },
      defaults: { vpcCidr: '10.0.0.0/16' },
    });
    expect(template.access.securityGroupRules).toEqual([
      expect.objectContaining({ targetHostKey: 'ecs-default', protocol: 'all', portRange: '-1/-1', policy: 'accept' }),
    ]);
  });

  it('builds shared NAT EIPs for multi-switch SNAT/DNAT and maps CPU/memory to economy-first instance policies', () => {
    const template = buildScenarioTemplateSpecFromTopologyGraph({
      metadata: baseMeta,
      topologyGraph: {
        schemaVersion: '2.0.0',
        edges: [],
        nodes: [
          { id: 'router-main', kind: 'router', label: '主路由器' },
          {
            id: 'switch-dmz', kind: 'switch', label: 'DMZ', zoneKey: 'dmz', cidr: '10.88.10.0/24', purpose: 'dmz',
            aclRules: [{ key: 'acl-ssh', direction: 'inbound', protocol: 'tcp', portRange: '22/22', sourceCidr: '0.0.0.0/0', destinationCidr: '10.88.10.0/24', policy: 'allow', priority: 10 }],
            nat: { snatEnabled: true, dnatMappings: [{ key: 'dnat-web', targetHostId: 'ecs-web', externalPort: 8080, internalPort: 80, protocol: 'tcp' }] },
          },
          { id: 'switch-srv', kind: 'switch', label: 'Srv', zoneKey: 'server', cidr: '10.88.20.0/24', purpose: 'server', aclRules: [], nat: { snatEnabled: true, dnatMappings: [] } },
          ecsNode({
            id: 'ecs-web', role: 'entry', cpu: 2, memory: 2, instanceType: ' ecs.stale.custom ',
            nics: [
              { id: 'nic-dmz', switchId: 'switch-dmz', privateIp: '10.88.10.10', secondaryIps: [], securityGroupRules: [] },
              { id: 'nic-srv', switchId: 'switch-srv', privateIp: '10.88.20.10', secondaryIps: [], securityGroupRules: [] },
            ],
          }),
          ecsNode({ id: 'ecs-mid', cpu: 4, memory: 8, nics: [{ id: 'nic-m', switchId: 'switch-srv', privateIp: '10.88.20.11', secondaryIps: [], securityGroupRules: [] }] }),
        ] as any,
      },
      defaults: { vpcCidr: '10.88.0.0/16', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h' },
    });

    expect(template.nat.natGateways).toEqual([{ key: 'nat-shared', name: '共享 NAT', zoneKey: 'dmz' }]);
    expect(template.nat.eips.map(e => e.key)).toEqual(['eip-snat-shared', 'eip-dnat-shared']);
    expect(template.hosts[0]!.dnat?.mappings).toContainEqual(expect.objectContaining({ externalPort: 8080, internalPort: 80 }));
    expect(template.runtimePreferences.instanceTypePolicies).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'ecs-web-instance-type-policy', preferredInstanceTypes: ['ecs.e-c1m1.large', 'ecs.u1-c1m1.large', 'ecs.t6-c1m1.large'] }),
      expect.objectContaining({ key: 'ecs-mid-instance-type-policy', preferredInstanceTypes: ['ecs.e-c1m2.xlarge', 'ecs.u1-c1m2.xlarge'] }),
    ]));
  });
});
