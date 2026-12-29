import { describe, expect, it } from 'vitest';

import type { EcsTemplateNode, ScenarioGraphDraft, SwitchTemplateNode } from './scenario-graph';
import { compileTemplateTopology, metadataFromTemplate } from './template-topology-compiler';

const ROUTER = { id: 'router-1', kind: 'router' as const, label: '核心路由器', routeRole: 'vpc', egressType: 'none', bindEip: false };
const OS_META = {
  name: 'OpenStack Lab',
  slug: 'openstack-lab',
  version: 'v1',
  cloudProvider: 'openstack' as const,
  iacType: 'opentofu' as const,
  modulePathOrRef: 'infra/opentofu/modules/openstack-enterprise-range',
};

const makeEcs = (id: string, switchId: string, zoneKey: string, privateIp: string, extra: Partial<EcsTemplateNode> = {}): EcsTemplateNode => ({
  id, kind: 'ecs', label: id, zoneKey, role: 'entry', privateIp, exposePublic: false,
  image: 'ubuntu-22.04', imageId: '660e8400-e29b-41d4-a716-446655440001',
  dnatMappings: [], networkInterfaces: [], portGroups: [], initScript: '',
  imageStrategy: { mode: 'fixed', imageId: '660e8400-e29b-41d4-a716-446655440001' },
  instanceTypeStrategy: { mode: 'auto' },
  nics: [{ id: 'nic-1', switchId, zoneKey, privateIp, secondaryIps: [], securityGroupRules: [] }],
  ...extra,
});

describe('OpenStack scenario-runtime provider support', () => {
  it('compiles OpenStack topologies without falling back to Alibaba Cloud ecs.* instance types', () => {
    const sampleGraph: ScenarioGraphDraft = {
      schemaVersion: '1.0.0',
      nodes: [
        { ...ROUTER, position: { x: 0, y: 0 } },
        {
          id: 'switch-dmz', kind: 'switch', label: 'DMZ 网段', position: { x: 100, y: 0 },
          zoneKey: 'dmz', cidr: '10.0.10.0/24', purpose: 'dmz', aclRules: [],
          nat: { snatEnabled: true, dnatMappings: [{ key: 'web-ssh', targetHostId: 'host-web', externalPort: 2222, internalPort: 22, protocol: 'tcp' }] },
        } satisfies SwitchTemplateNode,
        makeEcs('host-web', 'switch-dmz', 'dmz', '10.0.10.10', {
          label: 'Web 主机', position: { x: 200, y: 0 }, instanceName: 'web-1', hostName: 'web-1',
          exposePublic: true, imageName: 'ubuntu-22.04', cpu: 2, memory: 4,
          nics: [{ id: 'nic-1', switchId: 'switch-dmz', zoneKey: 'dmz', privateIp: '10.0.10.10', secondaryIps: [], securityGroupRules: [], securityGroupRulesMode: 'default' }],
        }),
      ],
      edges: [
        { id: 'edge-1', fromNodeId: 'router-1', toNodeId: 'switch-dmz', relationType: 'manual' },
        { id: 'edge-2', fromNodeId: 'switch-dmz', toNodeId: 'host-web', relationType: 'manual' },
      ],
    };

    const compiled = compileTemplateTopology(sampleGraph, OS_META);
    const scenarioSpec = compiled.scenarioTemplateSpec as {
      metadata: { cloudProvider: string };
      runtimePreferences: { instanceTypePolicies: Array<{ preferredInstanceTypes?: string[]; instanceType?: string; mode: string }> };
    };
    const provisionSpec = compiled.compiledProvisionSpec as { identity: { cloudProvider: string } };
    const compiledSpec = compiled.compiledSpec as { resources: Array<{ provider: string }> };

    expect(scenarioSpec.metadata.cloudProvider).toBe('openstack');
    expect(provisionSpec.identity.cloudProvider).toBe('openstack');
    expect(compiledSpec.resources.every((res) => res.provider === 'openstack')).toBe(true);
    expect(scenarioSpec.runtimePreferences.instanceTypePolicies[0].instanceType).toBeUndefined();
    expect(scenarioSpec.runtimePreferences.instanceTypePolicies[0].preferredInstanceTypes ?? []).toEqual([]);
  });

  it('preserves openstack cloudProvider in metadataFromTemplate', () => {
    const metadata = metadataFromTemplate({
      name: 'OS Lab', slug: 'os-lab', version: 'v1', cloudProvider: 'openstack',
      modulePathOrRef: 'infra/opentofu/modules/openstack-enterprise-range',
    });
    expect(metadata.cloudProvider).toBe('openstack');
  });

  it('allows arbitrary non-overlapping RFC1918 switch CIDRs on OpenStack with deterministic idempotent compilation', () => {
    const customGraph: ScenarioGraphDraft = {
      schemaVersion: '2.0.0',
      nodes: [
        ROUTER,
        { id: 'sw-1', kind: 'switch', label: '教学网段', zoneKey: 'teach', cidr: '10.88.1.0/24', purpose: 'dmz' },
        { id: 'sw-2', kind: 'switch', label: '靶机网段', zoneKey: 'lab', cidr: '172.22.5.0/24', purpose: 'business-zone' },
        makeEcs('vm-1', 'sw-1', 'teach', '10.88.1.10', { label: '靶机 VM' }),
        { id: 'ctr-1', kind: 'container', label: 'Web 容器', image: 'registry.local/dvwa:latest', zoneKey: 'lab', switchId: 'sw-2', fixedIp: '172.22.5.20' },
      ],
      edges: [
        { id: 'e-r-1', fromNodeId: 'router-1', toNodeId: 'sw-1', relationType: 'manual' },
        { id: 'e-r-2', fromNodeId: 'router-1', toNodeId: 'sw-2', relationType: 'manual' },
        { id: 'e-s-1', fromNodeId: 'sw-1', toNodeId: 'vm-1', relationType: 'manual' },
        { id: 'e-s-2', fromNodeId: 'sw-2', toNodeId: 'ctr-1', relationType: 'manual' },
      ],
    };

    const meta = { ...OS_META, name: 'Custom CIDR OpenStack Lab', slug: 'os-custom-cidr' };
    const frontendCompiled = compileTemplateTopology(customGraph, meta);
    const topologySpec = frontendCompiled.topologySpec as { vpcCidr: string; publicEntry: { protocols: Array<{ protocol: string; port: number }> } };
    const scenarioTopology = (frontendCompiled.scenarioTemplateSpec as { topology: { secondaryVpcCidrs: string[] } }).topology;
    expect(topologySpec.vpcCidr).toBe('10.88.0.0/16');
    expect(scenarioTopology.secondaryVpcCidrs).toEqual(['172.22.0.0/16']);

    const backendCompiled = compileTemplateTopology(customGraph, {
      ...meta,
      primaryVpcCidr: topologySpec.vpcCidr,
      secondaryVpcCidrs: scenarioTopology.secondaryVpcCidrs,
      publicEntryProtocols: topologySpec.publicEntry.protocols,
    });
    expect(backendCompiled).toEqual(frontendCompiled);

    const publicGraph: ScenarioGraphDraft = {
      ...customGraph,
      nodes: customGraph.nodes.map((node) =>
        node.id === 'sw-1'
          ? { ...node, cidr: '8.8.8.0/24' }
          : node.id === 'vm-1'
            ? makeEcs('vm-1', 'sw-1', 'teach', '8.8.8.10', { label: '靶机 VM' })
            : node,
      ),
    };
    expect(() => compileTemplateTopology(publicGraph, meta)).toThrow(/RFC1918/);

    const alibabaGraph: ScenarioGraphDraft = {
      schemaVersion: '2.0.0',
      nodes: customGraph.nodes.filter((n) => n.kind !== 'container' && n.id !== 'sw-2'),
      edges: customGraph.edges.filter((e) => e.id === 'e-r-1' || e.id === 'e-s-1'),
    };
    expect(() =>
      compileTemplateTopology(alibabaGraph, { ...meta, cloudProvider: 'alibaba_cloud', modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range' }),
    ).toThrow(/交换机 CIDR 不在主 VPC 或附加 VPC 网段内/);
  });
});
