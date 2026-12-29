import type { TemplateEdge } from './template-editor-screen';
import type { TemplateNode } from '../../../lib/scenario-graph';
import type { TopologyFlowEdge, TopologyFlowNode, TopologyFlowPort, TopologyViewport } from './topology-flow-types';
import { indexTopologyEdges, readNetworkRegions, readTopologyNetworks, topologyNodeSize } from './topology-network-model';
import { routeTopologyConnections, type PortSide, type RouteBox, type RoutePoint } from './topology-edge-routing';

const nodeTypeByKind = { router: 'topology-router', switch: 'topology-switch', ecs: 'topology-ecs', container: 'topology-container' } as const;
const sourceHandlePrefix = 'source-';
const targetHandlePrefix = 'target-';
const readPortOffset = (index: number, count: number) => (count <= 1 ? 50 : 26 + (48 * index) / (count - 1));
const readKnownEdges = (nodes: TemplateNode[], edges: TemplateEdge[]) => {
  const known = new Set(nodes.map((node) => node.id));
  return edges.filter((edge) => known.has(edge.fromNodeId) && known.has(edge.toNodeId));
};

function readFlowGeometry(nodes: TemplateNode[], edges: TemplateEdge[]) {
  const networks = readTopologyNetworks(nodes, edges);
  const boxes = new Map(nodes.map((node, i) => [node.id, { id: node.id, ...(node.position ?? { x: 120 + i * 220, y: 180 }), ...topologyNodeSize(node, networks.memberships.get(node.id)) }]));
  const nodeMap = new Map(nodes.map((node) => [node.id, node]));
  const edgesByDir = { source: indexTopologyEdges(edges, 'fromNodeId'), target: indexTopologyEdges(edges, 'toNodeId') };
  const ports = new Map<string, { source: TopologyFlowPort[]; target: TopologyFlowPort[] }>();
  for (const node of nodes) {
    const box = boxes.get(node.id)!;
    const result = { source: [] as TopologyFlowPort[], target: [] as TopologyFlowPort[] };
    for (const direction of ['source', 'target'] as const) {
      const connected = (edgesByDir[direction].get(node.id) ?? []).map((edge) => {
        const peerId = direction === 'source' ? edge.toNodeId : edge.fromNodeId, peer = boxes.get(peerId)!;
        const positioned = node.position && nodeMap.get(peerId)?.position;
        const side: PortSide = !positioned ? (direction === 'source' ? 'right' : 'left')
          : Math.abs(peer.y - box.y) >= 96 ? (peer.y > box.y ? 'bottom' : 'top')
          : peer.x + peer.width / 2 > box.x + box.width / 2 ? 'right' : 'left';
        return { edge, peer, peerId, side };
      });
      for (const side of ['top', 'right', 'bottom', 'left'] as const) {
        const onSide = connected.filter((item) => item.side === side).sort((a, b) => {
          const axis = side === 'top' || side === 'bottom' ? 'x' : 'y';
          return (nodeMap.get(a.peerId)?.position && nodeMap.get(b.peerId)?.position ? a.peer[axis] - b.peer[axis] : 0)
            || a.peerId.localeCompare(b.peerId) || a.edge.id.localeCompare(b.edge.id);
        });
        const prefix = direction === 'source' ? sourceHandlePrefix : targetHandlePrefix;
        onSide.forEach((item, idx) => result[direction].push({ id: `${prefix}${item.edge.id}`, side, offset: readPortOffset(idx, onSide.length) }));
      }
    }
    ports.set(node.id, result);
  }
  return { networks, boxes, ports };
}

// React Flow anchors an assigned 8px handle at its outward edge, not its center.
const portPoint = (box: RouteBox, port: TopologyFlowPort): RoutePoint => ({
  x: box.x + (port.side === 'left' ? -4 : port.side === 'right' ? box.width + 4 : (box.width * port.offset) / 100),
  y: box.y + (port.side === 'top' ? -4 : port.side === 'bottom' ? box.height + 4 : (box.height * port.offset) / 100),
});

export function toFlowNodes(nodes: TemplateNode[], connectMode?: boolean): TopologyFlowNode[];
export function toFlowNodes(nodes: TemplateNode[], edges?: TemplateEdge[], connectMode?: boolean): TopologyFlowNode[];
export function toFlowNodes(nodes: TemplateNode[], edgesOrConnectMode: TemplateEdge[] | boolean = [], connectMode = false): TopologyFlowNode[] {
  const edges = Array.isArray(edgesOrConnectMode) ? edgesOrConnectMode : [];
  const resolvedConnectMode = typeof edgesOrConnectMode === 'boolean' ? edgesOrConnectMode : connectMode;
  const { networks, boxes, ports } = readFlowGeometry(nodes, readKnownEdges(nodes, edges));
  return nodes.map((topologyNode) => {
    const box = boxes.get(topologyNode.id)!, nodePorts = ports.get(topologyNode.id)!;
    return {
      id: topologyNode.id, type: nodeTypeByKind[topologyNode.kind],
      position: { x: box.x, y: box.y }, style: { width: box.width, height: box.height },
      data: { topologyNode, connectMode: resolvedConnectMode, sourcePorts: nodePorts.source, targetPorts: nodePorts.target, networks: networks.memberships.get(topologyNode.id) },
    };
  });
}

export const fromFlowNodes = (nodes: TopologyFlowNode[]): TemplateNode[] =>
  nodes.map(({ data, position }) => ({ ...data.topologyNode, position }));

export function toFlowEdges(edges: TemplateEdge[]): TopologyFlowEdge[];
export function toFlowEdges(nodes: TemplateNode[], edges: TemplateEdge[]): TopologyFlowEdge[];
export function toFlowEdges(nodesOrEdges: TemplateNode[] | TemplateEdge[], edges?: TemplateEdge[]): TopologyFlowEdge[] {
  const knownEdges = edges ? readKnownEdges(nodesOrEdges as TemplateNode[], edges) : (nodesOrEdges as TemplateEdge[]);
  const nodes = edges ? (nodesOrEdges as TemplateNode[]) : [];
  const geometry = readFlowGeometry(nodes, knownEdges);
  const connections = nodes.length ? knownEdges.map((edge) => {
    const source = geometry.ports.get(edge.fromNodeId)!.source.find((port) => port.id === `${sourceHandlePrefix}${edge.id}`)!;
    const target = geometry.ports.get(edge.toNodeId)!.target.find((port) => port.id === `${targetHandlePrefix}${edge.id}`)!;
    return { id: edge.id, source: portPoint(geometry.boxes.get(edge.fromNodeId)!, source), target: portPoint(geometry.boxes.get(edge.toNodeId)!, target), sourceSide: source.side!, targetSide: target.side! };
  }) : [];
  const headings = readNetworkRegions(nodes, knownEdges).map((region) => ({
    id: `heading/${region.id}`, x: region.x + 16, y: region.y + 10,
    width: Math.min(region.width - 32, region.id.startsWith('zone/') ? 160 : 320), height: 40,
  }));
  const routes = routeTopologyConnections([...geometry.boxes.values(), ...headings], connections);
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const zonesById = new Map(geometry.networks.zones.map((zone) => [zone.node.id, zone]));

  return knownEdges.map((topologyEdge) => {
    const source = nodesById.get(topologyEdge.fromNodeId), target = nodesById.get(topologyEdge.toNodeId);
    const nic = geometry.networks.memberships.get(topologyEdge.toNodeId)?.find((link) => link.switchId === source?.id);
    const description = `${source?.label ?? topologyEdge.fromNodeId} → ${target?.label ?? topologyEdge.toNodeId}${nic?.nics.length ? ` · ${nic.nics.map((item) => `网卡 ${item.ordinal}: ${item.privateIp}`).join(' / ')}` : ''}`;
    return {
      id: topologyEdge.id, type: 'topology-network' as const,
      source: topologyEdge.fromNodeId, sourceHandle: nodes.length ? `${sourceHandlePrefix}${topologyEdge.id}` : 'source-default',
      target: topologyEdge.toNodeId, targetHandle: nodes.length ? `${targetHandlePrefix}${topologyEdge.id}` : 'target-default',
      selectable: true, focusable: true, interactionWidth: 24, ariaLabel: description,
      data: { topologyEdge, route: routes.get(topologyEdge.id), color: zonesById.get(topologyEdge.fromNodeId)?.color ?? '#71859c', description },
    };
  });
}

export function readTopologyViewport(value: unknown): TopologyViewport | null {
  if (!value || typeof value !== 'object') return null;
  const { x, y, zoom } = value as Record<string, unknown>;
  return typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)
    && typeof zoom === 'number' && Number.isFinite(zoom) && zoom > 0 ? { x, y, zoom } : null;
}

export const writeTopologyViewport = <T extends Record<string, unknown>>(graph: T, viewport: TopologyViewport | null): T & { viewport?: TopologyViewport } =>
  viewport ? { ...graph, viewport } : graph;
