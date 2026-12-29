import type { ScenarioGraphEdge, TemplateNode } from './scenario-graph';
import { cidrRangesOverlap, defaultSwitchCidr, parseIpv4CidrRange } from '@aliyun-cyber-range/scenario-runtime';

type ValidateManualEdgeInput = {
  sourceNode: TemplateNode;
  targetNode: TemplateNode;
  edges: ScenarioGraphEdge[];
};

type ValidateManualEdgeResult =
  | { ok: true }
  | { ok: false; reason: string };

export function normalizeManualEdgePair(sourceNode: TemplateNode, targetNode: TemplateNode) {
  if (
    (sourceNode.kind === 'router' && targetNode.kind === 'switch') ||
    (sourceNode.kind === 'switch' && targetNode.kind === 'router')
  ) {
    return {
      fromNode: sourceNode.kind === 'router' ? sourceNode : targetNode,
      toNode: sourceNode.kind === 'switch' ? sourceNode : targetNode,
    };
  }

  if (
    (sourceNode.kind === 'switch' && (targetNode.kind === 'ecs' || targetNode.kind === 'container')) ||
    ((sourceNode.kind === 'ecs' || sourceNode.kind === 'container') && targetNode.kind === 'switch')
  ) {
    return {
      fromNode: sourceNode.kind === 'switch' ? sourceNode : targetNode,
      toNode: sourceNode.kind === 'switch' ? targetNode : sourceNode,
    };
  }

  return null;
}

export function validateManualEdge(input: ValidateManualEdgeInput): ValidateManualEdgeResult {
  if (input.sourceNode.id === input.targetNode.id) {
    return { ok: false, reason: '不能将节点连接到自己' };
  }

  const normalized = normalizeManualEdgePair(input.sourceNode, input.targetNode);

  if (!normalized) {
    return { ok: false, reason: '仅允许 路由器 -> 交换机 或 交换机 -> 主机 / 容器 连线' };
  }

  const duplicate = input.edges.some(
    (edge) => edge.fromNodeId === normalized.fromNode.id && edge.toNodeId === normalized.toNode.id,
  );

  if (duplicate) {
    return { ok: false, reason: '已存在相同连线' };
  }

  return { ok: true };
}

function readHostSwitchIds(node: TemplateNode | undefined): string[] | null {
  if (node?.kind === 'container') return [node.switchId?.trim() || ''];
  if (node?.kind === 'ecs') return (node.nics ?? []).map((nic) => nic.switchId);
  return null;
}

export function reconcileHostNicConnections(
  previousNodes: TemplateNode[],
  nextNodes: TemplateNode[],
  edges: ScenarioGraphEdge[],
  hostId: string,
) {
  const host = nextNodes.find((node) => node.id === hostId);
  const previousHost = previousNodes.find((node) => node.id === hostId);
  const nextSwitchList = readHostSwitchIds(host);
  const previousSwitchList = readHostSwitchIds(previousHost);
  if (!host || !previousHost || host.kind !== previousHost.kind || !nextSwitchList || !previousSwitchList
    || JSON.stringify(nextSwitchList) === JSON.stringify(previousSwitchList)) {
    return { nodes: nextNodes, edges };
  }
  const linkedSwitchIds = new Set(nextSwitchList.filter(Boolean));
  let nextEdges = edges.filter((edge) =>
    edge.toNodeId !== hostId || nextNodes.find((node) => node.id === edge.fromNodeId)?.kind !== 'switch'
    || linkedSwitchIds.has(edge.fromNodeId),
  );
  for (const switchId of linkedSwitchIds) {
    const switchNode = nextNodes.find((node) => node.id === switchId && node.kind === 'switch');
    if (switchNode && !nextEdges.some((edge) => edge.fromNodeId === switchId && edge.toNodeId === hostId)) {
      nextEdges = [...nextEdges, {
        id: `edge-${switchId}-${hostId}`,
        fromNodeId: switchId,
        toNodeId: hostId,
        relationType: 'manual',
        label: `${switchNode.label} -> ${host.label}`,
      }];
    }
  }
  const primarySwitchId = nextSwitchList[0];
  const primarySwitch = primarySwitchId
    ? nextNodes.find((node) => node.id === primarySwitchId && node.kind === 'switch')
    : undefined;
  const nodes = nextNodes.map((node): TemplateNode => {
    if (node.id === hostId && (node.kind === 'ecs' || node.kind === 'container') && primarySwitch?.kind === 'switch') {
      return { ...node, zoneKey: primarySwitch.zoneKey };
    }
    if (node.kind === 'switch' && !linkedSwitchIds.has(node.id)) {
      return {
        ...node,
        nat: {
          snatEnabled: node.nat?.snatEnabled ?? false,
          dnatMappings: (node.nat?.dnatMappings ?? []).filter((mapping) => mapping.targetHostId !== hostId),
        },
      };
    }
    return node;
  });
  return { nodes, edges: nextEdges };
}

export function nextAvailableSwitchCidr(nodes: TemplateNode[]) {
  const occupied = nodes
    .filter((node): node is Extract<TemplateNode, { kind: 'switch' }> => node.kind === 'switch')
    .map((node) => parseIpv4CidrRange(node.cidr))
    .filter((item) => item !== null);
  for (let ordinal = 1; ordinal <= 768; ordinal += 1) {
    const cidr = defaultSwitchCidr(ordinal);
    const candidate = parseIpv4CidrRange(cidr)!;
    if (!occupied.some((item) => cidrRangesOverlap(item, candidate))) return cidr;
  }
  throw new Error('固定 VPC 内没有可用的默认 /24 网段，请调整现有交换机。');
}
