import { describe, expect, it } from 'vitest';

import {
  compileTemplateTopology,
  metadataFromTemplate,
} from './template-topology-compiler';
import type { ScenarioGraphDraft } from './scenario-graph';

describe('OpenStack scenario-runtime provider support', () => {
  const sampleGraph: ScenarioGraphDraft = {
    schemaVersion: '1.0.0',
    nodes: [
      {
        id: 'router-1',
        kind: 'router',
        label: '核心路由器',
        position: { x: 0, y: 0 },
        routeRole: 'vpc',
        egressType: 'none',
        bindEip: false,
      },
      {
        id: 'switch-dmz',
        kind: 'switch',
        label: 'DMZ 网段',
        position: { x: 100, y: 0 },
        zoneKey: 'dmz',
        cidr: '10.0.10.0/24',
        purpose: 'dmz',
        aclRules: [],
        nat: {
          snatEnabled: true,
          dnatMappings: [
            {
              key: 'web-ssh',
              targetHostId: 'host-web',
              externalPort: 2222,
              internalPort: 22,
              protocol: 'tcp',
            },
          ],
        },
      },
      {
        id: 'host-web',
        kind: 'ecs',
        label: 'Web 主机',
        position: { x: 200, y: 0 },
        instanceName: 'web-1',
        hostName: 'web-1',
        zoneKey: 'dmz',
        role: 'entry',
        privateIp: '10.0.10.10',
        exposePublic: true,
        image: 'ubuntu-22.04',
        imageName: 'ubuntu-22.04',
        imageId: '660e8400-e29b-41d4-a716-446655440001',
        cpu: 2,
        memory: 4,
        initScript: '',
        dnatMappings: [],
        networkInterfaces: [],
        portGroups: [],
        imageStrategy: { mode: 'fixed', imageId: '660e8400-e29b-41d4-a716-446655440001' },
        instanceTypeStrategy: { mode: 'auto' },
        nics: [
          {
            id: 'nic-1',
            switchId: 'switch-dmz',
            zoneKey: 'dmz',
            privateIp: '10.0.10.10',
            secondaryIps: [],
            securityGroupRules: [],
            securityGroupRulesMode: 'default',
          },
        ],
      },
    ],
    edges: [
      { id: 'edge-1', fromNodeId: 'router-1', toNodeId: 'switch-dmz', relationType: 'manual' },
      { id: 'edge-2', fromNodeId: 'switch-dmz', toNodeId: 'host-web', relationType: 'manual' },
    ],
  };

  it('compiles OpenStack topologies without falling back to Alibaba Cloud ecs.* instance types', () => {
    const compiled = compileTemplateTopology(sampleGraph, {
      name: 'OpenStack Lab',
      slug: 'openstack-lab',
      version: 'v1',
      cloudProvider: 'openstack',
      iacType: 'opentofu',
      modulePathOrRef: 'infra/opentofu/modules/openstack-enterprise-range',
    });

    const scenarioSpec = compiled.scenarioTemplateSpec as {
      metadata: { cloudProvider: string };
      runtimePreferences: { instanceTypePolicies: Array<{ preferredInstanceTypes?: string[]; instanceType?: string; mode: string }> };
    };
    const provisionSpec = compiled.compiledProvisionSpec as {
      identity: { cloudProvider: string };
    };
    const compiledSpec = compiled.compiledSpec as {
      resources: Array<{ provider: string }>;
    };

    expect(scenarioSpec.metadata.cloudProvider).toBe('openstack');
    expect(provisionSpec.identity.cloudProvider).toBe('openstack');
    expect(compiledSpec.resources.every((res) => res.provider === 'openstack')).toBe(true);

    const policy = scenarioSpec.runtimePreferences.instanceTypePolicies[0];
    expect(policy.instanceType).toBeUndefined();
    expect(policy.preferredInstanceTypes ?? []).toEqual([]);
  });

  it('preserves openstack cloudProvider in metadataFromTemplate', () => {
    const metadata = metadataFromTemplate({
      name: 'OS Lab',
      slug: 'os-lab',
      version: 'v1',
      cloudProvider: 'openstack',
      modulePathOrRef: 'infra/opentofu/modules/openstack-enterprise-range',
    });
    expect(metadata.cloudProvider).toBe('openstack');
  });
});
