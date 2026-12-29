import { describe, expect, it } from 'vitest';
import type { TemplateEdge } from './template-editor-screen';
import type { TemplateNode } from '../../../lib/scenario-graph';
import { fromFlowNodes, readTopologyViewport, toFlowEdges, toFlowNodes, writeTopologyViewport } from './topology-flow-adapter';

const switchA: TemplateNode = { id: 'switch-a', kind: 'switch', label: '交换机 A', zoneKey: 'zone-a', cidr: '10.70.10.0/24', purpose: 'business', aclRules: [], nat: { snatEnabled: false, dnatMappings: [] } };
const switchB: TemplateNode = { id: 'switch-b', kind: 'switch', label: '交换机 B', zoneKey: 'zone-b', cidr: '10.70.20.0/24', purpose: 'business', aclRules: [], nat: { snatEnabled: false, dnatMappings: [] } };
const ecs: TemplateNode = {
  id: 'ecs-1', kind: 'ecs', label: 'ECS 1', zoneKey: 'zone-a', role: 'web', privateIp: '10.70.10.10', exposePublic: false,
  image: 'aliyun_linux_3_x64_20G_alibase', dnatMappings: [], networkInterfaces: [], portGroups: [], initScript: '',
  imageStrategy: { mode: 'fixed', imageId: 'aliyun_linux_3_x64_20G_alibase' }, instanceTypeStrategy: { mode: 'auto' },
};
const edgeA: TemplateEdge = { id: 'edge-switch-a-ecs', fromNodeId: 'switch-a', toNodeId: 'ecs-1', relationType: 'manual' };
const edgeB: TemplateEdge = { id: 'edge-switch-b-ecs', fromNodeId: 'switch-b', toNodeId: 'ecs-1', relationType: 'manual' };

describe('topology flow adapter', () => {
  it('assigns deterministic order-independent ports for multi-edge targets/sources and ignores broken edges', () => {
    const ordered = toFlowNodes([switchA, switchB, ecs], [edgeA, edgeB]);
    const reordered = toFlowNodes([ecs, switchB, switchA], [edgeB, edgeA]);
    expect(ordered.find(n => n.id === 'ecs-1')?.data.targetPorts).toEqual([
      { id: 'target-edge-switch-a-ecs', offset: 26, side: 'left' },
      { id: 'target-edge-switch-b-ecs', offset: 74, side: 'left' },
    ]);
    expect(reordered.find(n => n.id === 'ecs-1')?.data.targetPorts).toEqual(ordered.find(n => n.id === 'ecs-1')?.data.targetPorts);
    expect(toFlowEdges([switchA, switchB, ecs], [edgeA, edgeB])).toMatchObject([
      { id: 'edge-switch-a-ecs', type: 'topology-network', sourceHandle: 'source-edge-switch-a-ecs', targetHandle: 'target-edge-switch-a-ecs' },
      { id: 'edge-switch-b-ecs', type: 'topology-network', sourceHandle: 'source-edge-switch-b-ecs', targetHandle: 'target-edge-switch-b-ecs' },
    ]);

    const ecsTwo: TemplateNode = { ...ecs, id: 'ecs-2', label: 'ECS 2', privateIp: '10.70.10.20' };
    const multiEdges: TemplateEdge[] = [
      { id: 'e1', fromNodeId: 'switch-a', toNodeId: 'ecs-1', relationType: 'manual' },
      { id: 'e2', fromNodeId: 'switch-a', toNodeId: 'ecs-2', relationType: 'manual' },
    ];
    expect(toFlowNodes([switchA, ecs, ecsTwo], multiEdges).find(n => n.id === 'switch-a')?.data.sourcePorts).toEqual([
      { id: 'source-e1', offset: 26, side: 'right' },
      { id: 'source-e2', offset: 74, side: 'right' },
    ]);

    expect(toFlowEdges([switchA, ecs], [{ ...edgeA, toNodeId: 'missing' }])).toEqual([]);
  });

  it('round-trips router/switch/ecs nodes with negative coordinates and defaults missing position', () => {
    const nodes: TemplateNode[] = [
      { id: 'router-1', kind: 'router', label: '主路由器', position: { x: -480, y: 180 }, routeRole: 'core', egressType: 'internet', bindEip: true },
      { ...switchA, position: { x: -240, y: 180 } },
      { ...ecs, position: { x: 120, y: 420 } },
    ];
    const flowNodes = toFlowNodes(nodes);
    expect(flowNodes.map(n => n.type)).toEqual(['topology-router', 'topology-switch', 'topology-ecs']);
    expect(fromFlowNodes(flowNodes)).toEqual(nodes);

    const legacy: TemplateNode[] = [{ id: 'r-old', kind: 'router', label: '旧路由', routeRole: 'core', egressType: 'internet', bindEip: false }];
    expect(toFlowNodes(legacy)[0]?.position).toEqual({ x: 120, y: 180 });
  });

  it('validates finite numeric viewports and writes viewport metadata', () => {
    expect(readTopologyViewport({ x: -120.5, y: 88, zoom: 1.25 })).toEqual({ x: -120.5, y: 88, zoom: 1.25 });
    for (const bad of [null, undefined, { x: 'bad', y: 1, zoom: 1 }, { x: NaN, y: 1, zoom: 1 }, { x: 1, y: Infinity, zoom: 1 }, { x: 1, y: 1, zoom: 0 }, { x: 1, y: 1, zoom: -1 }]) {
      expect(readTopologyViewport(bad)).toBeNull();
    }
    expect(writeTopologyViewport({ schemaVersion: '2.0.0', nodes: [], edges: [] }, { x: 40, y: -20, zoom: 0.8 })).toMatchObject({ viewport: { x: 40, y: -20, zoom: 0.8 } });
  });
});
