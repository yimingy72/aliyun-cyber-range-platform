import { normalizeTopologyNodeIcon, topologyRegionFields } from '@aliyun-cyber-range/scenario-runtime';
import { readHostDns } from '@/lib/host-dns';
import { isTemplateNodeKind, type ContainerTemplateNode, type EcsTemplateNode, type ScenarioGraphDraft, type TemplateNode } from '@/lib/scenario-graph';
import { readTopologyViewport, writeTopologyViewport } from './template-editor/topology-flow-adapter';
import type { TopologyViewport } from './template-editor/topology-flow-types';

type DraftTopologyGraph = ScenarioGraphDraft & { viewport?: TopologyViewport };
export const INSTANCE_TOPOLOGY_SCHEMA_VERSION = '2.0.0';

const str = (v: unknown, fb = '') => (typeof v === 'string' ? v : fb);
const num = (v: unknown, fb: number) => (typeof v === 'number' ? v : fb);
const optStr = (v: unknown) => (typeof v === 'string' ? v : undefined);
const optNum = (v: unknown) => (typeof v === 'number' ? v : undefined);

export function readNodeLabel(node: Record<string, unknown>) {
  if (typeof node.label === 'string' && node.label.trim()) return node.label.trim();
  const dataLabel = node.data && typeof node.data === 'object' ? (node.data as Record<string, unknown>).label : undefined;
  if (typeof dataLabel === 'string' && dataLabel.trim()) return dataLabel.trim();
  return typeof node.id === 'string' ? node.id : 'unknown-node';
}

function normalizeTopologyNode(v: Record<string, unknown>): TemplateNode | null {
  if (typeof v.id !== 'string' || !isTemplateNodeKind(v.kind)) return null;
  const posObj = v.position && typeof v.position === 'object' ? (v.position as Record<string, unknown>) : null;
  const position = posObj ? { x: num(posObj.x, 0), y: num(posObj.y, 0) } : undefined;
  const icon = normalizeTopologyNodeIcon(v.icon);
  const base = { id: v.id, label: readNodeLabel(v), position, ...(icon ? { icon } : {}) };

  if (v.kind === 'router') {
    return {
      ...base, kind: 'router', description: str(v.description), routeRole: str(v.routeRole, 'root'),
      egressType: str(v.egressType, 'internet'), bindEip: typeof v.bindEip === 'boolean' ? v.bindEip : false,
    };
  }
  if (v.kind === 'switch') {
    const nat = v.nat && typeof v.nat === 'object' ? (v.nat as Record<string, unknown>) : null;
    return {
      ...base, kind: 'switch', zoneKey: str(v.zoneKey, v.id), cidr: str(v.cidr, '10.0.0.0/24'),
      purpose: str(v.purpose, 'business-zone'), description: str(v.description),
      aclRules: Array.isArray(v.aclRules) ? (v.aclRules as any[]) : [],
      nat: {
        snatEnabled: typeof nat?.snatEnabled === 'boolean' ? nat.snatEnabled : false,
        dnatMappings: Array.isArray(nat?.dnatMappings) ? (nat.dnatMappings as any[]) : [],
      },
    };
  }
  if (v.kind === 'container') {
    return {
      ...base, kind: 'container',
      image: optStr(v.image) ?? optStr(v.imageRef) ?? '',
      ports: Array.isArray(v.ports) ? (v.ports as ContainerTemplateNode['ports']) : [],
      env: v.env && typeof v.env === 'object' && !Array.isArray(v.env) ? (v.env as Record<string, string>) : undefined,
      cpuLimit: optNum(v.cpuLimit), memoryLimitMb: optNum(v.memoryLimitMb),
      diskQuotaGb: optNum(v.diskQuotaGb) ?? optNum(v.storageQuotaGb),
      switchId: optStr(v.switchId), zoneKey: str(v.zoneKey, 'core'),
      fixedIp: optStr(v.fixedIp) ?? optStr(v.privateIp) ?? '',
      privileged: typeof v.privileged === 'boolean' ? v.privileged : undefined,
      command: Array.isArray(v.command) ? (v.command as string[]) : undefined,
      entrypoint: Array.isArray(v.entrypoint) ? (v.entrypoint as string[]) : undefined,
      securityGroupRules: Array.isArray(v.securityGroupRules) ? (v.securityGroupRules as ContainerTemplateNode['securityGroupRules']) : undefined,
      publicAccess: v.publicAccess && typeof v.publicAccess === 'object' ? (v.publicAccess as ContainerTemplateNode['publicAccess']) : undefined,
      description: optStr(v.description),
    } as ContainerTemplateNode;
  }

  const imageName = optStr(v.imageName) ?? optStr(v.image) ?? optStr(v.imageId) ?? '';
  const imageId = optStr(v.imageId) ?? imageName;
  const defaultPrivateIp = str(v.privateIp);
  return {
    ...base, kind: 'ecs', zoneKey: str(v.zoneKey), role: str(v.role, 'host'), privateIp: defaultPrivateIp,
    customPassword: optStr(v.customPassword), exposePublic: typeof v.exposePublic === 'boolean' ? v.exposePublic : false,
    image: imageName, platformImageAssetId: optStr(v.platformImageAssetId),
    instanceName: str(v.instanceName, base.label), hostName: str(v.hostName), imageName, imageId,
    cpu: num(v.cpu, 1), memory: num(v.memory, 2), instanceType: optStr(v.instanceType), description: str(v.description),
    bootPriority: num(v.bootPriority, 1), bootWaitSeconds: num(v.bootWaitSeconds, 0),
    dnatMappings: Array.isArray(v.dnatMappings) ? (v.dnatMappings as any[]) : [],
    networkInterfaces: Array.isArray(v.networkInterfaces) ? (v.networkInterfaces as any[]) : [],
    portGroups: Array.isArray(v.portGroups) ? (v.portGroups as any[]) : [],
    nics: Array.isArray(v.nics) ? (v.nics as any[]) : defaultPrivateIp ? [{ id: `${v.id}-nic-1`, switchId: '', privateIp: defaultPrivateIp, secondaryIps: [], securityGroupRules: [] }] : [],
    initScript: str(v.initScript), dns: readHostDns(v.dns),
    imageStrategy: v.imageStrategy && typeof v.imageStrategy === 'object' ? (v.imageStrategy as any) : { mode: 'fixed', imageId },
    instanceTypeStrategy: v.instanceTypeStrategy && typeof v.instanceTypeStrategy === 'object' ? (v.instanceTypeStrategy as any) : { mode: 'auto', preferredInstanceTypes: [] },
    ...(typeof v.account === 'string' ? { account: v.account } : {}),
    ...(typeof v.password === 'string' ? { password: v.password } : {}),
  } as EcsTemplateNode;
}

export function readTopologyGraphDraft(graph: Record<string, unknown> | null | undefined): DraftTopologyGraph | null {
  if (!graph || typeof graph !== 'object') return null;
  const nodes = Array.isArray(graph.nodes)
    ? (graph.nodes as Array<Record<string, unknown>>).flatMap((n) => {
        if (!n || typeof n !== 'object') return [];
        const normalized = normalizeTopologyNode(n);
        return normalized ? [normalized] : [];
      })
    : [];
  const edges = Array.isArray(graph.edges)
    ? (graph.edges as Array<Record<string, unknown>>).flatMap((e) =>
        typeof e.id === 'string' && typeof e.fromNodeId === 'string' && typeof e.toNodeId === 'string'
          ? [{ id: e.id, fromNodeId: e.fromNodeId, toNodeId: e.toNodeId, relationType: 'manual' as const, label: optStr(e.label) }]
          : [],
      )
    : [];
  return writeTopologyViewport({
    schemaVersion: str(graph.schemaVersion, INSTANCE_TOPOLOGY_SCHEMA_VERSION),
    nodes, edges, ...topologyRegionFields(graph.regions),
  }, readTopologyViewport(graph.viewport));
}
