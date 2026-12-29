import { ipv4ToUint32, isIpv4InCidrRange, isStrictIpv4, nextAvailableGraphId } from '@aliyun-cyber-range/scenario-runtime';
import type { CloudProvider } from '@/lib/admin-types';
import { resolvePreferredInstanceTypes } from '@/lib/instance-type-catalog';
import type { EcsTemplateNode, ScenarioGraphEdge, SwitchTemplateNode, TemplateNode } from '@/lib/scenario-graph';

export const parseIpv4ToNumber = ipv4ToUint32;
export const isIpv4InCidr = (ip: string, cidr: string) => isIpv4InCidrRange(ip, cidr);
export const isCompleteIpv4 = isStrictIpv4;

const makeNic = (id: string, switchId = '', privateIp = '') => ({ id, switchId, privateIp, secondaryIps: [], securityGroupRules: [] });
const clearSwitchFromNics = (nics: EcsTemplateNode['nics'], switchId: string) =>
  (nics ?? []).map((nic) => (nic.switchId === switchId ? { ...nic, switchId: '' } : nic));

export function readDefaultNodeLabel(kind: TemplateNode['kind'], ordinal: number) {
  if (kind === 'router') return 'Router';
  if (kind === 'switch') return `交换机 ${ordinal}`;
  if (kind === 'container') return `容器 ${ordinal}`;
  return `ECS ${ordinal}`;
}

export function createNodePosition(kind: TemplateNode['kind'], ordinal: number) {
  const slot = Math.max(ordinal - 1, 0);
  if (kind === 'router') return { x: 120, y: 180 + slot * 136 };
  if (kind === 'switch') return { x: 360, y: 156 + slot * 150 };
  return { x: 620, y: 156 + slot * 136 };
}

export function createDefaultSwitchNode(id: string, label: string, zoneKey: string, cidr: string, ordinal: number): SwitchTemplateNode {
  return {
    id, kind: 'switch', label, position: createNodePosition('switch', ordinal),
    zoneKey, cidr, purpose: 'business-zone', description: '', aclRules: [],
    nat: { snatEnabled: false, dnatMappings: [] },
  };
}

export function createDefaultEcsNode(
  id: string, label: string, zoneKey: string, privateIp: string, exposePublic: boolean, ordinal: number, provider: CloudProvider = 'alibaba_cloud',
): EcsTemplateNode {
  const preferred = provider === 'alibaba_cloud' ? resolvePreferredInstanceTypes(2, 2) : [];
  return {
    id, kind: 'ecs', label, position: createNodePosition('ecs', ordinal),
    instanceName: label, hostName: `ecs-${ordinal}`, zoneKey, role: 'host', privateIp, customPassword: '',
    exposePublic, image: '', imageName: '', imageId: '', cpu: 2, memory: 2, description: '',
    bootPriority: 1, bootWaitSeconds: 0, dnatMappings: [], networkInterfaces: [{ zoneKey, privateIp }],
    portGroups: [], nics: [makeNic(`${id}-nic-1`, '', privateIp)], initScript: '',
    imageStrategy: { mode: 'fixed' },
    instanceType: preferred[0],
    instanceTypeStrategy: preferred.length > 0
      ? { mode: 'prefer-list', preferredInstanceTypes: [...preferred] }
      : { mode: 'auto', preferredInstanceTypes: [] },
  };
}

export function syncHostNicsWithLinkedSwitch(hostNode: EcsTemplateNode, switchNode: SwitchTemplateNode): EcsTemplateNode {
  const existingNics = hostNode.nics?.length ? hostNode.nics : [makeNic(`${hostNode.id}-nic-1`)];
  if (existingNics.some((nic) => nic.switchId === switchNode.id)) {
    return existingNics[0]?.switchId === switchNode.id && hostNode.zoneKey !== switchNode.zoneKey
      ? { ...hostNode, zoneKey: switchNode.zoneKey }
      : hostNode;
  }
  const emptyNicIndex = existingNics.findIndex((nic) => !nic.switchId);
  if (emptyNicIndex >= 0) {
    return {
      ...hostNode,
      ...(emptyNicIndex === 0 ? { zoneKey: switchNode.zoneKey } : {}),
      nics: existingNics.map((nic, index) => (index === emptyNicIndex ? { ...nic, switchId: switchNode.id } : nic)),
    };
  }
  return {
    ...hostNode,
    nics: [...existingNics, makeNic(nextAvailableGraphId(`${hostNode.id}-nic`, existingNics.map((nic) => nic.id)), switchNode.id)],
  };
}

export function cleanupNodeReferencesAfterDeletion(nodes: TemplateNode[], deletedNode: TemplateNode) {
  return nodes.map((node): TemplateNode => {
    if (deletedNode.kind === 'switch' && node.kind === 'ecs') return { ...node, nics: clearSwitchFromNics(node.nics, deletedNode.id) };
    if (deletedNode.kind === 'switch' && node.kind === 'container') return node.switchId === deletedNode.id ? { ...node, switchId: undefined } : node;
    if ((deletedNode.kind === 'ecs' || deletedNode.kind === 'container') && node.kind === 'switch') {
      return { ...node, nat: { snatEnabled: node.nat?.snatEnabled ?? false, dnatMappings: (node.nat?.dnatMappings ?? []).filter((m) => m.targetHostId !== deletedNode.id) } };
    }
    return node;
  });
}

export function cleanupEdgeReferencesAfterDeletion(nodes: TemplateNode[], deletedEdge: ScenarioGraphEdge) {
  const endpoints = [nodes.find((n) => n.id === deletedEdge.fromNodeId), nodes.find((n) => n.id === deletedEdge.toNodeId)];
  const switchNode = endpoints.find((n): n is SwitchTemplateNode => n?.kind === 'switch') ?? null;
  const hostNode = endpoints.find((n): n is EcsTemplateNode => n?.kind === 'ecs') ?? null;
  const containerNode = endpoints.find((n) => n?.kind === 'container') ?? null;
  if (!switchNode || (!hostNode && !containerNode)) return nodes;
  return nodes.map((node) => {
    if (hostNode && node.id === hostNode.id && node.kind === 'ecs') return { ...node, nics: clearSwitchFromNics(node.nics, switchNode.id) };
    if (containerNode && node.id === containerNode.id && node.kind === 'container' && node.switchId === switchNode.id) return { ...node, switchId: undefined };
    return node;
  });
}
