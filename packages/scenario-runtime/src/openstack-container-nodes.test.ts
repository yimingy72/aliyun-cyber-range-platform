import { describe, expect, it } from 'vitest';

import type { EcsTemplateNode, ScenarioGraphDraft } from './scenario-graph';
import { compileTemplateTopology } from './template-topology-compiler';

const BASE_META = {
  name: 'OpenStack Hybrid Container Lab',
  slug: 'os-hybrid-lab',
  version: 'v1',
  cloudProvider: 'openstack' as const,
  iacType: 'opentofu' as const,
  modulePathOrRef: 'infra/opentofu/modules/openstack-enterprise-range',
};
const ROUTER = { id: 'router-1', kind: 'router' as const, label: 'Core Router', routeRole: 'vpc', egressType: 'none', bindEip: false };

const makeEcs = (id: string, switchId: string, zoneKey: string, privateIp: string, image = 'ubuntu-24.04'): EcsTemplateNode => ({
  id, kind: 'ecs', label: id, zoneKey, role: 'entry', privateIp, exposePublic: false,
  image, dnatMappings: [], networkInterfaces: [], portGroups: [], initScript: '',
  imageStrategy: { mode: 'fixed', imageId: 'img-ubuntu-2404' },
  instanceTypeStrategy: { mode: 'auto' },
  nics: [{ id: 'nic-1', switchId, zoneKey, privateIp, secondaryIps: [], securityGroupRules: [] }],
});

describe('OpenStack container node topology compilation', () => {
  it('compiles OpenStack VM + container hybrid topology and emits compiledProvisionSpec.containers', () => {
    const graph: ScenarioGraphDraft = {
      schemaVersion: '2.0.0',
      nodes: [
        ROUTER,
        {
          id: 'sw-dmz', kind: 'switch', label: 'DMZ Subnet', zoneKey: 'dmz', cidr: '10.0.10.0/24', purpose: 'dmz',
          nat: { snatEnabled: true, dnatMappings: [{ key: 'ctr-web-dnat', targetHostId: 'ctr-web', externalPort: 8080, internalPort: 80, protocol: 'tcp' }] },
        },
        makeEcs('vm-bastion', 'sw-dmz', 'dmz', '10.0.10.10'),
        {
          id: 'ctr-web', kind: 'container', label: 'Vuln Web Container', image: 'registry.internal:5000/vulhub/struts2:s2-045',
          zoneKey: 'dmz', switchId: 'sw-dmz', fixedIp: '10.0.10.101',
          ports: [{ containerPort: 80, protocol: 'tcp' }], env: { FLAG: 'flag{demo}' },
          cpuLimit: 1, memoryLimitMb: 512, diskQuotaGb: 10, privileged: false,
          capabilitiesAdd: ['NET_BIND_SERVICE'],
          publicAccess: { mode: 'reserved_port_floating_ip', containerPort: 80, protocol: 'tcp' },
        },
      ],
      edges: [
        { id: 'e1', fromNodeId: 'router-1', toNodeId: 'sw-dmz', relationType: 'manual' },
        { id: 'e2', fromNodeId: 'sw-dmz', toNodeId: 'vm-bastion', relationType: 'manual' },
        { id: 'e3', fromNodeId: 'sw-dmz', toNodeId: 'ctr-web', relationType: 'manual' },
      ],
    };

    const compiled = compileTemplateTopology(graph, BASE_META);
    const prov = compiled.compiledProvisionSpec as { containers?: Array<Record<string, unknown>>; hosts: unknown[] };
    expect(prov.hosts).toHaveLength(1);
    expect(prov.containers).toHaveLength(1);
    expect(prov.containers?.[0]).toMatchObject({ key: 'ctr-web', fixedIp: '10.0.10.101', cpuLimit: 1, memoryLimitMb: 512, diskQuotaGb: 10 });
  });

  it('compiles pure-container OpenStack topology without ECS nodes', () => {
    const graph: ScenarioGraphDraft = {
      schemaVersion: '2.0.0',
      nodes: [
        ROUTER,
        { id: 'sw-app', kind: 'switch', label: 'App Subnet', zoneKey: 'app', cidr: '10.0.20.0/24', purpose: 'app' },
        { id: 'ctr-only', kind: 'container', label: 'Pure Container Target', image: 'registry.internal:5000/ctf/sqli:v1', zoneKey: 'app', switchId: 'sw-app', fixedIp: '10.0.20.50' },
      ],
      edges: [
        { id: 'e1', fromNodeId: 'router-1', toNodeId: 'sw-app', relationType: 'manual' },
        { id: 'e2', fromNodeId: 'sw-app', toNodeId: 'ctr-only', relationType: 'manual' },
      ],
    };

    const compiled = compileTemplateTopology(graph, BASE_META);
    const prov = compiled.compiledProvisionSpec as { topology: { entryHostKey: string }; containers?: Array<Record<string, unknown>> };
    expect(prov.topology.entryHostKey).toBe('ctr-only');
    expect(prov.containers).toHaveLength(1);
  });

  it('rejects VM/container IP collision and non-OpenStack container topologies', () => {
    const collidingGraph: ScenarioGraphDraft = {
      schemaVersion: '2.0.0',
      nodes: [
        ROUTER,
        { id: 'sw-1', kind: 'switch', label: 'SW1', zoneKey: 'dmz', cidr: '10.0.10.0/24', purpose: 'dmz' },
        makeEcs('vm-1', 'sw-1', 'dmz', '10.0.10.50', 'ubuntu'),
        { id: 'ctr-1', kind: 'container', label: 'CTR1', image: 'nginx:alpine', zoneKey: 'dmz', switchId: 'sw-1', fixedIp: '10.0.10.50' },
      ],
      edges: [
        { id: 'e1', fromNodeId: 'router-1', toNodeId: 'sw-1', relationType: 'manual' },
        { id: 'e2', fromNodeId: 'sw-1', toNodeId: 'vm-1', relationType: 'manual' },
        { id: 'e3', fromNodeId: 'sw-1', toNodeId: 'ctr-1', relationType: 'manual' },
      ],
    };

    expect(() => compileTemplateTopology(collidingGraph, BASE_META)).toThrow(/重复 IP/);
    expect(() =>
      compileTemplateTopology(
        { ...collidingGraph, nodes: collidingGraph.nodes.map((n) => (n.id === 'ctr-1' ? { ...n, fixedIp: '10.0.10.51' } : n)) },
        { ...BASE_META, cloudProvider: 'alibaba_cloud' },
      ),
    ).toThrow(/仅 OpenStack/);
  });

  it('preserves exact host IP error message spacing and strips unprojected SG/ACL properties', () => {
    const outOfRangeGraph: ScenarioGraphDraft = {
      schemaVersion: '2.0.0',
      nodes: [
        ROUTER,
        { id: 'sw-1', kind: 'switch', label: 'SW1', zoneKey: 'dmz', cidr: '10.0.10.0/24', purpose: 'dmz' },
        makeEcs('vm-1', 'sw-1', 'dmz', '10.0.99.10', 'ubuntu'),
      ],
      edges: [
        { id: 'e1', fromNodeId: 'router-1', toNodeId: 'sw-1', relationType: 'manual' },
        { id: 'e2', fromNodeId: 'sw-1', toNodeId: 'vm-1', relationType: 'manual' },
      ],
    };
    expect(() => compileTemplateTopology(outOfRangeGraph, BASE_META)).toThrow('ECS vm-1 的 NIC 私网 IP 不在 10.0.10.0/24 网段内');

    const broadcastGraph: ScenarioGraphDraft = {
      ...outOfRangeGraph,
      nodes: [
        ROUTER,
        { id: 'sw-1', kind: 'switch', label: 'SW1', zoneKey: 'dmz', cidr: '10.0.10.0/24', purpose: 'dmz' },
        { id: 'ctr-1', kind: 'container', label: 'CTR1', image: 'nginx:alpine', zoneKey: 'dmz', switchId: 'sw-1', fixedIp: '10.0.10.255' },
      ],
      edges: [
        { id: 'e1', fromNodeId: 'router-1', toNodeId: 'sw-1', relationType: 'manual' },
        { id: 'e2', fromNodeId: 'sw-1', toNodeId: 'ctr-1', relationType: 'manual' },
      ],
    };
    expect(() => compileTemplateTopology(broadcastGraph, BASE_META)).toThrow('容器 ctr-1 的固定 IP 不能使用网段地址或广播地址');

    const rulesGraph: ScenarioGraphDraft = {
      schemaVersion: '2.0.0',
      nodes: [
        ROUTER,
        {
          id: 'sw-1', kind: 'switch', label: 'SW1', zoneKey: 'dmz', cidr: '10.0.10.0/24', purpose: 'dmz',
          aclRules: [{ key: 'acl-1', direction: 'inbound', protocol: 'tcp', portRange: '80/80', sourceCidr: '0.0.0.0/0', policy: 'allow', priority: 1, description: 'strip-me' } as any],
        },
        {
          ...makeEcs('vm-1', 'sw-1', 'dmz', '10.0.10.10', 'ubuntu'),
          nics: [{
            id: 'nic-1', switchId: 'sw-1', zoneKey: 'dmz', privateIp: '10.0.10.10', secondaryIps: [],
            securityGroupRules: [{ key: 'sg-1', direction: 'ingress', protocol: 'tcp', portRange: '22/22', sourceCidr: '0.0.0.0/0', policy: 'accept', priority: 1, description: 'strip-me' } as any],
          }],
        },
        {
          id: 'ctr-1', kind: 'container', label: 'CTR1', image: 'nginx:alpine', zoneKey: 'dmz', switchId: 'sw-1', fixedIp: '10.0.10.20',
          securityGroupRules: [{ key: 'csg-1', direction: 'ingress', protocol: 'tcp', portRange: '80/80', sourceCidr: '0.0.0.0/0', policy: 'accept', priority: 1, description: 'strip-me' } as any],
        },
      ],
      edges: [
        { id: 'e1', fromNodeId: 'router-1', toNodeId: 'sw-1', relationType: 'manual' },
        { id: 'e2', fromNodeId: 'sw-1', toNodeId: 'vm-1', relationType: 'manual' },
        { id: 'e3', fromNodeId: 'sw-1', toNodeId: 'ctr-1', relationType: 'manual' },
      ],
    };
    const compiled = compileTemplateTopology(rulesGraph, BASE_META);
    const prov = compiled.compiledProvisionSpec as {
      aclRules: Array<Record<string, unknown>>;
      securityGroupRules: Array<Record<string, unknown>>;
      containers?: Array<{ securityGroupRules?: Array<Record<string, unknown>> }>;
    };
    expect(prov.aclRules[0]).not.toHaveProperty('description');
    expect(prov.securityGroupRules[0]).not.toHaveProperty('description');
    expect(prov.containers?.[0]?.securityGroupRules?.[0]).not.toHaveProperty('description');
    expect(prov.containers?.[0]?.securityGroupRules?.[0]).not.toHaveProperty('targetDeviceIndex');
  });
});
