import { portableRangeTemplateGraph } from '../src/admin/range-template-portable-graph';

describe('portableRangeTemplateGraph', () => {
  it('preserves custom node icons, resized network zone bounds, and manual note canvas content', () => {
    const exported = portableRangeTemplateGraph({
      schemaVersion: '2.0.0',
      nodes: [
        { id: 'router-1', kind: 'router', label: 'Router', position: { x: 100, y: 40 }, icon: 'gateway', routeRole: 'vpc', egressType: 'none', bindEip: false, runtimeNoise: 'drop' },
        { id: 'sw-1', kind: 'switch', label: 'DMZ', position: { x: 100, y: 180 }, icon: 'switch', zoneKey: 'dmz', cidr: '10.0.1.0/24', purpose: 'dmz' },
        { id: 'ecs-1', kind: 'ecs', label: 'WAF', position: { x: 100, y: 320 }, icon: 'firewall', zoneKey: 'dmz', role: 'waf', privateIp: '10.0.1.10', exposePublic: false, image: 'ubuntu', initScript: '' },
      ],
      edges: [
        { id: 'e1', fromNodeId: 'router-1', toNodeId: 'sw-1', relationType: 'manual' },
      ],
      regions: [
        { kind: 'network', id: 'zone/sw-1', title: '10.0.1.0/24', color: '#2765a8', borderStyle: 'solid', fill: 'tint', x: 20, y: 100, width: 620, height: 380 },
        { kind: 'manual', id: 'note-1', title: '攻防说明', content: '步骤1\n步骤2', color: '#1f5fbf', borderStyle: 'dashed', fill: 'tint', x: 700, y: 100, width: 280, height: 180 },
      ],
    });

    expect(exported.nodes.map((node) => node.icon)).toEqual(['gateway', 'switch', 'firewall']);
    expect((exported.nodes[0] as Record<string, unknown>).runtimeNoise).toBeUndefined();
    expect(exported.regions).toEqual([
      { kind: 'network', id: 'zone/sw-1', title: '10.0.1.0/24', color: '#2765a8', borderStyle: 'solid', fill: 'tint', x: 20, y: 100, width: 620, height: 380 },
      { kind: 'manual', id: 'note-1', title: '攻防说明', content: '步骤1\n步骤2', color: '#1f5fbf', borderStyle: 'dashed', fill: 'tint', x: 700, y: 100, width: 280, height: 180 },
    ]);
  });
});
