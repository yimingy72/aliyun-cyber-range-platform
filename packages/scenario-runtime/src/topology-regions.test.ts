import { describe, expect, it } from 'vitest';
import {
  MAX_REGION_CONTENT_LENGTH,
  readTopologyRegions,
  topologyRegionFields,
  type ManualTopologyRegion,
  type NetworkTopologyRegion,
} from './topology-regions';
import {
  TOPOLOGY_NODE_ICON_KEYS,
  defaultTopologyNodeIcon,
  isTopologyNodeIconKey,
  normalizeTopologyNodeIcon,
} from './topology-node-icons';
import { compileTemplateTopology } from './template-topology-compiler';
import type { ScenarioGraphDraft } from './scenario-graph';

const region: ManualTopologyRegion = {
  kind: 'manual', id: 'area-1', title: '演示区域', x: -40, y: 70,
  width: 210, height: 160, color: '#1f5fbf', borderStyle: 'dashed', fill: 'tint',
};

describe('visual topology regions', () => {
  it('accepts bounded shapes, strips extra properties and rejects invalid styles and geometry', () => {
    expect(readTopologyRegions([
      { ...region, color: '#1F5FBF', extra: 'ignored' },
      { ...region, id: 'unsafe', color: 'url(example)' },
      { ...region, id: 'invalid-width', width: Infinity },
      { ...region, id: 'duplicate-test', x: 1e7 },
      { ...region, title: 'duplicate' },
      { kind: 'network', id: 'zone/switch', title: '教学网段', color: '#123456', fill: 'none', borderStyle: 'solid', x: 10 },
    ])).toEqual([
      region,
      { kind: 'network', id: 'zone/switch', title: '教学网段', color: '#123456', fill: 'none', borderStyle: 'solid' },
    ]);
    expect(topologyRegionFields([])).toEqual({});
  });

  it('preserves valid custom bounds on network regions and multiline content on manual note regions', () => {
    const resizedNetwork: NetworkTopologyRegion = {
      kind: 'network', id: 'zone/switch-1', title: '10.0.0.0/24', color: '#2765a8',
      borderStyle: 'solid', fill: 'tint', x: 40, y: 20, width: 640, height: 420,
    };
    const noteRegion: ManualTopologyRegion = {
      ...region, id: 'note-1', title: '攻防说明', content: '第一行\r\n第二行\n第三行',
    };
    const legacyEmptyContent = { ...region, id: 'legacy-note', content: '' };
    const oversized = { ...region, id: 'long-note', content: 'a'.repeat(MAX_REGION_CONTENT_LENGTH + 50) };

    const parsed = readTopologyRegions([resizedNetwork, noteRegion, legacyEmptyContent, oversized]);
    expect(parsed[0]).toEqual(resizedNetwork);
    expect(parsed[1]).toEqual({ ...noteRegion, content: '第一行\n第二行\n第三行' });
    expect(parsed[2]).toEqual({ ...region, id: 'legacy-note' });
    expect('content' in parsed[2]!).toBe(false);
    expect((parsed[3] as ManualTopologyRegion).content).toHaveLength(MAX_REGION_CONTENT_LENGTH);
  });
});

describe('topology node icons', () => {
  it('validates and normalizes built-in icon keys while keeping legacy nodes valid', () => {
    expect(TOPOLOGY_NODE_ICON_KEYS.length).toBeGreaterThanOrEqual(12);
    expect(isTopologyNodeIconKey('firewall')).toBe(true);
    expect(isTopologyNodeIconKey('javascript:alert(1)')).toBe(false);
    expect(normalizeTopologyNodeIcon('  DATABASE ')).toBe('database');
    expect(normalizeTopologyNodeIcon('unknown-icon')).toBeUndefined();
    expect(defaultTopologyNodeIcon('router')).toBe('router');
    expect(defaultTopologyNodeIcon('switch')).toBe('switch');
    expect(defaultTopologyNodeIcon('ecs')).toBe('server');

    const baseGraph: ScenarioGraphDraft = {
      schemaVersion: '2.0.0',
      nodes: [
        { id: 'router-1', kind: 'router', label: 'Router', routeRole: 'vpc', egressType: 'none', bindEip: false, icon: 'gateway' },
        { id: 'sw-1', kind: 'switch', label: 'DMZ', zoneKey: 'dmz', cidr: '10.0.1.0/24', purpose: 'dmz' },
        {
          id: 'ecs-1', kind: 'ecs', label: 'WAF', zoneKey: 'dmz', role: 'waf', privateIp: '10.0.1.10', exposePublic: false,
          image: 'ubuntu', dnatMappings: [], networkInterfaces: [], portGroups: [], initScript: '',
          imageStrategy: { mode: 'fixed', imageId: 'ubuntu' }, instanceTypeStrategy: { mode: 'auto' },
          nics: [{ id: 'nic-1', switchId: 'sw-1', privateIp: '10.0.1.10', secondaryIps: [], securityGroupRules: [] }],
          icon: 'firewall',
        },
      ],
      edges: [
        { id: 'e1', fromNodeId: 'router-1', toNodeId: 'sw-1', relationType: 'manual' },
        { id: 'e2', fromNodeId: 'sw-1', toNodeId: 'ecs-1', relationType: 'manual' },
      ],
    };
    const metadata = {
      name: 'Icon Test', slug: 'icon-test', version: 'v1', cloudProvider: 'alibaba_cloud' as const,
      iacType: 'opentofu' as const, modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
    };
    const compiled = compileTemplateTopology(baseGraph, metadata);
    expect(compiled.topologyGraph.nodes[0]!.icon).toBe('gateway');
    expect(compiled.topologyGraph.nodes[1]!.icon).toBeUndefined();
    expect('icon' in compiled.topologyGraph.nodes[1]!).toBe(false);
    expect(compiled.topologyGraph.nodes[2]!.icon).toBe('firewall');

    const invalidGraph: ScenarioGraphDraft = {
      ...baseGraph,
      nodes: baseGraph.nodes.map(node => node.id === 'ecs-1' ? { ...node, icon: 'http://evil/x.svg' as never } : node),
    };
    expect(() => compileTemplateTopology(invalidGraph, metadata)).toThrow('节点图标无效：ecs-1');
  });
});
