import { describe, expect, it } from 'vitest';

import type { ScenarioGraphDraft } from './scenario-graph';
import { compileTemplateTopology } from './template-topology-compiler';

const BASE_META = {
  name: 'OpenStack Hybrid Container Lab',
  slug: 'os-hybrid-lab',
  version: 'v1',
  cloudProvider: 'openstack' as const,
  iacType: 'opentofu' as const,
  modulePathOrRef: 'infra/opentofu/modules/openstack-enterprise-range',
};

describe('OpenStack container node topology compilation', () => {
  it('compiles OpenStack VM + container hybrid topology and emits compiledProvisionSpec.containers', () => {
    const graph: ScenarioGraphDraft = {
      schemaVersion: '2.0.0',
      nodes: [
        { id: 'router-1', kind: 'router', label: 'Core Router', routeRole: 'vpc', egressType: 'none', bindEip: false },
        {
          id: 'sw-dmz',
          kind: 'switch',
          label: 'DMZ Subnet',
          zoneKey: 'dmz',
          cidr: '10.0.10.0/24',
          purpose: 'dmz',
          nat: {
            snatEnabled: true,
            dnatMappings: [
              { key: 'ctr-web-dnat', targetHostId: 'ctr-web', externalPort: 8080, internalPort: 80, protocol: 'tcp' },
            ],
          },
        },
        {
          id: 'vm-bastion',
          kind: 'ecs',
          label: 'Jump VM',
          zoneKey: 'dmz',
          role: 'entry',
          privateIp: '10.0.10.10',
          exposePublic: false,
          image: 'ubuntu-24.04',
          dnatMappings: [],
          networkInterfaces: [],
          portGroups: [],
          initScript: '',
          imageStrategy: { mode: 'fixed', imageId: 'img-ubuntu-2404' },
          instanceTypeStrategy: { mode: 'auto' },
          nics: [
            {
              id: 'nic-1',
              switchId: 'sw-dmz',
              zoneKey: 'dmz',
              privateIp: '10.0.10.10',
              secondaryIps: [],
              securityGroupRules: [],
            },
          ],
        },
        {
          id: 'ctr-web',
          kind: 'container',
          label: 'Vuln Web Container',
          image: 'registry.internal:5000/vulhub/struts2:s2-045',
          zoneKey: 'dmz',
          switchId: 'sw-dmz',
          fixedIp: '10.0.10.101',
          ports: [{ containerPort: 80, protocol: 'tcp' }],
          env: { FLAG: 'flag{demo}' },
          cpuLimit: 1,
          memoryLimitMb: 512,
          diskQuotaGb: 10,
          privileged: false,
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
    expect(prov.containers?.[0]?.key).toBe('ctr-web');
    expect(prov.containers?.[0]?.fixedIp).toBe('10.0.10.101');
    expect(prov.containers?.[0]?.cpuLimit).toBe(1);
    expect(prov.containers?.[0]?.memoryLimitMb).toBe(512);
    expect(prov.containers?.[0]?.diskQuotaGb).toBe(10);
  });

  it('compiles pure-container OpenStack topology without ECS nodes', () => {
    const graph: ScenarioGraphDraft = {
      schemaVersion: '2.0.0',
      nodes: [
        { id: 'router-1', kind: 'router', label: 'Core Router', routeRole: 'vpc', egressType: 'none', bindEip: false },
        { id: 'sw-app', kind: 'switch', label: 'App Subnet', zoneKey: 'app', cidr: '10.0.20.0/24', purpose: 'app' },
        {
          id: 'ctr-only',
          kind: 'container',
          label: 'Pure Container Target',
          image: 'registry.internal:5000/ctf/sqli:v1',
          zoneKey: 'app',
          switchId: 'sw-app',
          fixedIp: '10.0.20.50',
        },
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
        { id: 'router-1', kind: 'router', label: 'Core Router', routeRole: 'vpc', egressType: 'none', bindEip: false },
        { id: 'sw-1', kind: 'switch', label: 'SW1', zoneKey: 'dmz', cidr: '10.0.10.0/24', purpose: 'dmz' },
        {
          id: 'vm-1',
          kind: 'ecs',
          label: 'VM1',
          zoneKey: 'dmz',
          role: 'entry',
          privateIp: '10.0.10.50',
          exposePublic: false,
          image: 'ubuntu',
          dnatMappings: [],
          networkInterfaces: [],
          portGroups: [],
          initScript: '',
          imageStrategy: { mode: 'fixed', imageId: 'img-1' },
          instanceTypeStrategy: { mode: 'auto' },
          nics: [{ id: 'nic-1', switchId: 'sw-1', zoneKey: 'dmz', privateIp: '10.0.10.50', secondaryIps: [], securityGroupRules: [] }],
        },
        {
          id: 'ctr-1',
          kind: 'container',
          label: 'CTR1',
          image: 'nginx:alpine',
          zoneKey: 'dmz',
          switchId: 'sw-1',
          fixedIp: '10.0.10.50',
        },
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
        {
          ...collidingGraph,
          nodes: collidingGraph.nodes.map((n) => (n.id === 'ctr-1' ? { ...n, fixedIp: '10.0.10.51' } : n)),
        },
        { ...BASE_META, cloudProvider: 'alibaba_cloud' },
      ),
    ).toThrow(/仅 OpenStack/);
  });
});
