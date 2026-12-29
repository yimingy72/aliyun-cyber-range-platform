import { describe, expect, it } from 'vitest';
import type { TemplateEdge } from './template-editor-screen';
import { layoutTopology } from './topology-flow-layout';
import type { TemplateNode } from '../../../lib/scenario-graph';
import { readTopologyNetworks, topologyNodeSize } from './topology-network-model';
import { createNetworkLayoutFixture } from './topology-network.fixture';

function makeEcs(id: string, label: string, zoneKey: string, privateIp: string): TemplateNode {
  return {
    id, kind: 'ecs', label, zoneKey, role: 'web', privateIp, exposePublic: false, image: 'aliyun_linux_3_x64_20G_alibase',
    dnatMappings: [], networkInterfaces: [], portGroups: [], initScript: '',
    imageStrategy: { mode: 'fixed', imageId: 'aliyun_linux_3_x64_20G_alibase' }, instanceTypeStrategy: { mode: 'auto' },
  };
}
function createTopologyNodes(): TemplateNode[] {
  return [
    { id: 'router-1', kind: 'router', label: '主路由器', routeRole: 'core', egressType: 'internet', bindEip: true },
    { id: 'switch-1', kind: 'switch', label: 'DMZ 交换机', zoneKey: 'dmz', cidr: '10.70.10.0/24', purpose: 'dmz' },
    makeEcs('ecs-1', 'Web ECS', 'dmz', '10.70.10.10'),
  ];
}
const positionsById = (nodes: TemplateNode[]) =>
  Object.fromEntries(nodes.map((n) => [n.id, n.position] as const).sort(([a], [b]) => a.localeCompare(b)));

describe('topology flow layout', () => {
  it('lays out router -> switch -> ecs top-down deterministically, ignores missing edge endpoints, and keeps unlinked hosts unassigned', () => {
    const nodes = createTopologyNodes();
    const edges: TemplateEdge[] = [
      { id: 'router-switch', fromNodeId: 'router-1', toNodeId: 'switch-1', relationType: 'manual' },
      { id: 'switch-ecs', fromNodeId: 'switch-1', toNodeId: 'ecs-1', relationType: 'manual' },
    ];
    const first = layoutTopology(nodes, edges);
    expect(first.find(n => n.id === 'router-1')!.position!.y).toBeLessThan(first.find(n => n.id === 'switch-1')!.position!.y);
    expect(first.find(n => n.id === 'switch-1')!.position!.y).toBeLessThan(first.find(n => n.id === 'ecs-1')!.position!.y);
    expect(layoutTopology(nodes, edges)).toEqual(first);
    expect(nodes.every(n => n.position === undefined)).toBe(true);

    const withMissing = layoutTopology(nodes, [{ id: 'ghost', fromNodeId: 'switch-1', toNodeId: 'missing', relationType: 'manual' }, ...edges]);
    expect(positionsById(withMissing)).toEqual(positionsById(first));

    const unlinked = layoutTopology(nodes, []);
    expect(readTopologyNetworks(unlinked, []).unassignedHosts.map(n => n.id)).toEqual(['ecs-1']);
  });

  it('produces order-independent layouts and non-overlapping local grids under a switch', () => {
    const nodes: TemplateNode[] = [
      { id: 'switch-1', kind: 'switch', label: '交换机 1', zoneKey: 'zone-1', cidr: '10.0.0.0/24', purpose: 'business' },
      makeEcs('ecs-1', 'ECS 1', 'zone-1', '10.0.0.11'),
      makeEcs('ecs-2', 'ECS 2', 'zone-1', '10.0.0.12'),
      makeEcs('ecs-3', 'ECS 3', 'zone-1', '10.0.0.13'),
    ];
    const edges: TemplateEdge[] = ['ecs-1', 'ecs-2', 'ecs-3'].map((to, i) => ({ id: `e-${i}`, fromNodeId: 'switch-1', toNodeId: to, relationType: 'manual' }));
    const res = layoutTopology(nodes, edges);
    const rev = layoutTopology([...nodes].reverse(), [...edges].reverse());
    expect(positionsById(rev)).toEqual(positionsById(res));
    const y = (id: string) => res.find(n => n.id === id)!.position!.y;
    expect(y('ecs-1')).toBeGreaterThan(y('switch-1'));
    expect(res.find(n => n.id === 'ecs-1')!.position!.x).toBeLessThan(res.find(n => n.id === 'ecs-2')!.position!.x);
    expect(y('ecs-3')).toBeGreaterThan(y('ecs-1'));
  });

  it('partitions multi-NIC hosts without overlap, preserves business fields, and wraps narrow canvases into multiple rows', () => {
    const { nodes, edges } = createNetworkLayoutFixture();
    const multi = nodes.find(n => n.id === 'bastion')!;
    if (multi.kind !== 'ecs') throw new Error('Missing fixture host');
    multi.nics![1]!.secondaryIps = ['10.0.40.21'];
    multi.nics![1]!.securityGroupRules = [{ key: 'keep', direction: 'ingress', protocol: 'tcp', portRange: '3389/3389', sourceCidr: '10.0.0.0/16', policy: 'accept', priority: 4 }];
    multi.dns = { servers: ['10.0.40.10'], nicIds: [multi.nics![1]!.id] };
    const original = structuredClone({ nodes, edges });
    const result = layoutTopology(nodes, edges);
    const model = readTopologyNetworks(result, edges);

    expect(result).toHaveLength(nodes.length);
    expect(model.memberships.get('bastion')?.map(l => l.switchId)).toEqual(['sw-ops', 'sw-app', 'sw-storage']);
    const sharedTop = Math.min(...model.sharedHosts.map(h => h.position!.y));
    expect(model.zones.every(z => z.localHosts.every(h => h.position!.y > z.node.position!.y && h.position!.y < sharedTop))).toBe(true);
    expect(result.map(({ position, ...n }) => n)).toEqual(original.nodes.map(({ position, ...n }) => n));
    expect(layoutTopology(result, edges)).toEqual(result);

    for (let i = 0; i < result.length; i++) {
      for (let j = i + 1; j < result.length; j++) {
        const a = result[i]!, b = result[j]!;
        const sa = topologyNodeSize(a, model.memberships.get(a.id)), sb = topologyNodeSize(b, model.memberships.get(b.id));
        expect(a.position!.x < b.position!.x + sb.width && a.position!.x + sa.width > b.position!.x && a.position!.y < b.position!.y + sb.height && a.position!.y + sa.height > b.position!.y).toBe(false);
      }
    }

    const host = nodes.find(n => n.id === 'gitlab')!;
    if (host.kind !== 'ecs') throw new Error('Missing gitlab');
    host.nics!.push({ ...host.nics![0]!, id: 'gitlab-nic-2', privateIp: '172.16.30.20' });
    expect(readTopologyNetworks(nodes, edges).sharedHosts.some(h => h.id === 'gitlab')).toBe(false);

    const switchRows = (items: TemplateNode[]) => new Set(items.filter(n => n.kind === 'switch').map(n => n.position!.y));
    const narrow = layoutTopology(nodes, edges, { width: 720, height: 900 });
    const wide = layoutTopology(nodes, edges, { width: 1800, height: 900 });
    expect(switchRows(narrow).size).toBeGreaterThan(switchRows(wide).size);
  });
});
