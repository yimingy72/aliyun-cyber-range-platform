import { nextAvailableGraphId, topologyRegionFields } from '@aliyun-cyber-range/scenario-runtime';
import type { CloudProvider, PlatformAccessEntry, PlatformImageAsset, RangeInstanceDetail, RangeRecoverySummary } from '../../lib/admin-types';
import { readHostDns } from '../../lib/host-dns';
import { resolvePreferredInstanceTypes } from '../../lib/instance-type-catalog';
import { findDuplicateDnatExternalPorts, type EcsTemplateNode, type SwitchTemplateNode, type TemplateNode } from '../../lib/scenario-graph';
import { nextAvailableSwitchCidr, reconcileHostNicConnections } from '../../lib/scenario-graph-linking';
import { buildTemplateImageOsHints, buildTopologyDraftPayload } from '../../lib/topology-draft-payload';
import { detectDefaultAccount } from '@/lib/ui-utils';
import type { RangeNodeDnsVerification } from './range-instance-node-directory';
import { readNodeLabel } from './range-runtime-graph';
import { isPlatformPortMappingMode } from './shared/platform-port-mappings';
import type { TemplateEdge } from './template-editor/template-editor-screen';
import type { TopologyViewport } from './template-editor/topology-flow-types';
import {
  cleanupEdgeReferencesAfterDeletion,
  cleanupNodeReferencesAfterDeletion,
  createDefaultEcsNode,
  createDefaultSwitchNode,
  createNodePosition,
  readDefaultNodeLabel,
  syncHostNicsWithLinkedSwitch,
} from './template-editor/topology-graph-mutations';

export type WorkbenchNode = {
  id: string; label: string; kind: string; statusLabel: string; cloudStatus?: string;
  dns?: EcsTemplateNode['dns']; dnsVerification?: RangeNodeDnsVerification; httpProxyEnabled?: boolean;
  ipAddresses?: string[]; publicEntry?: { address: string; ports: string[] }; mappedEntries?: PlatformAccessEntry[];
  hideRawPublicEntry?: boolean; subnetCidrs?: string[]; specLabel?: string; typeLabel?: string;
  account?: string; password?: string; hostName?: string; imageName?: string; cpu?: number; memory?: number;
  subtitle?: string; cidr?: string; purpose?: string; routeRole?: string; egressType?: string;
  aclRuleCount?: number; dnatCount?: number; snatEnabled?: boolean; x?: number; y?: number;
};

export type PackImageDialogDraft = {
  nodeId: string; displayName: string; defaultHostName: string; defaultPassword: string; description: string;
};

const RECOVERY_LABELS: Record<RangeRecoverySummary['category'], string> = {
  capacity: '云容量', quota: '云配额', credentials: '凭据/权限', provider_setup: '云账号配置', template_blueprint: '模板定义', unknown: '未分类',
};
const STATUS_LABELS: Record<string, string> = {
  running: '运行中', pending_create: '创建中', creating: '创建中', pending_destroy: '销毁中', destroying: '销毁中',
  destroyed: '已销毁', create_failed: '创建失败', destroy_failed: '销毁失败',
};
const CLOUD_STATUS_LABELS: Record<string, string> = {
  Running: '运行中', Starting: '开机中', Stopping: '关机中', Stopped: '已关机', Rebooting: '重启中',
};
const TYPE_LABELS: Record<string, string> = { ecs: '虚拟主机', container: '容器', switch: '交换机', router: '路由器' };

export const readRecoveryCategoryLabel = (category: RangeRecoverySummary['category']) => RECOVERY_LABELS[category] ?? '未分类';
export const getStatusLabel = (status: string) => STATUS_LABELS[status] ?? status;
export const getCloudStatusLabel = (status?: string | null) => (status ? CLOUD_STATUS_LABELS[status] ?? null : null);
export const getTypeLabel = (kind: string) => TYPE_LABELS[kind] ?? kind;

export function formatNetworkRuleSummary(detail: RangeInstanceDetail | null) {
  if (detail?.resourceSummary?.mode !== 'opentofu') return '暂无已下发网络规则';
  const dnatCount = Object.keys(detail.resourceSummary.dnatEntryIds ?? {}).length;
  const snatCount = Object.keys(detail.resourceSummary.snatEntryIds ?? {}).length;
  return `DNAT 已下发 ${dnatCount} 条 / SNAT 已下发 ${snatCount} 条`;
}

export function readScenarioTemplateSpec(detail: RangeInstanceDetail | null) {
  const c = (detail?.draftScenarioTemplateSpec as Record<string, unknown> | null) ?? (detail?.runtimeScenarioTemplateSpec as Record<string, unknown> | null) ?? null;
  return c && typeof c === 'object' ? c : null;
}

export function readScenarioName(detail: RangeInstanceDetail | null) {
  const spec = readScenarioTemplateSpec(detail);
  const name = spec?.metadata && typeof spec.metadata === 'object' ? (spec.metadata as Record<string, unknown>).name : undefined;
  return typeof name === 'string' && name.trim() ? name.trim() : detail?.templateNameSnapshot?.trim() || '未知场景';
}

export function readDefaultPackImageName(nodeLabel: string) {
  const suffix = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 12);
  return `${nodeLabel || 'ecs'}-snapshot-${suffix}`;
}

export function restoreDeployedHostDefinitions(nodes: TemplateNode[], runtimeGraph: Record<string, unknown> | null | undefined): TemplateNode[] {
  const deployedNodes = (Array.isArray(runtimeGraph?.nodes) ? runtimeGraph.nodes : []) as TemplateNode[];
  const deployed = new Map(deployedNodes.filter((node) => node.kind === 'ecs').map((node) => [node.id, node]));
  return nodes.map((node) => {
    const original = deployed.get(node.id);
    if (node.kind !== 'ecs' || original?.kind !== 'ecs') return node;
    return {
      ...original,
      ...(node.position ? { position: node.position } : {}),
      ...(original.nics ? {
        nics: original.nics.map((nic) => {
          const edited = node.nics?.find((cur) => cur.id === nic.id);
          return {
            ...nic,
            ...(edited ? {
              securityGroupRules: edited.securityGroupRules,
              ...(edited.securityGroupRulesMode !== undefined ? { securityGroupRulesMode: edited.securityGroupRulesMode } : {}),
            } : {}),
          };
        }),
      } : {}),
    };
  });
}

function readHostSpec(detail: RangeInstanceDetail | null, nodeId: string) {
  const spec = readScenarioTemplateSpec(detail);
  return Array.isArray(spec?.hosts) ? (spec.hosts as Array<Record<string, unknown>>).find((h) => h.key === nodeId) ?? null : null;
}

function readZoneSpec(detail: RangeInstanceDetail | null, zoneKey?: string) {
  if (!zoneKey) return null;
  const spec = readScenarioTemplateSpec(detail);
  return Array.isArray(spec?.networkZones) ? (spec.networkZones as Array<Record<string, unknown>>).find((z) => z.key === zoneKey) ?? null : null;
}

function readPrivateIps(node: Record<string, unknown>, hostSpec: Record<string, unknown> | null): string[] {
  const ips: string[] = [];
  const addIp = (v: unknown) => { if (typeof v === 'string') { const ip = v.trim(); if (ip && !ip.includes('/') && !ips.includes(ip)) ips.push(ip); } };
  const addNics = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const nic = item as Record<string, unknown>;
      addIp(nic.privateIp);
      if (Array.isArray(nic.secondaryIps)) nic.secondaryIps.forEach(addIp);
    }
  };
  const primaryNic = Array.isArray(node.nics) ? node.nics[0] : null;
  addIp(primaryNic && typeof primaryNic === 'object' ? (primaryNic as Record<string, unknown>).privateIp : node.privateIp);
  addIp(node.privateIp); addNics(node.nics); addNics(node.networkInterfaces); addNics(hostSpec?.networkInterfaces);
  if (!ips.length) addIp(hostSpec?.primaryPrivateIp);
  return ips;
}

function readDirectoryNetwork(nodeId: string, graph: Record<string, unknown>, detail: RangeInstanceDetail | null) {
  const nodes = Array.isArray(graph.nodes) ? (graph.nodes as Array<Record<string, unknown>>) : [];
  const node = nodes.find((item) => item.id === nodeId);
  const switches = nodes.filter((item) => item.kind === 'switch');
  const switchIds = new Set<string>();
  for (const nic of Array.isArray(node?.nics) ? node.nics : []) if (typeof nic.switchId === 'string') switchIds.add(nic.switchId);
  for (const edge of Array.isArray(graph.edges) ? graph.edges : []) {
    if (edge.toNodeId === nodeId && typeof edge.fromNodeId === 'string') switchIds.add(edge.fromNodeId);
    if (edge.fromNodeId === nodeId && typeof edge.toNodeId === 'string') switchIds.add(edge.toNodeId);
  }
  const host = readHostSpec(detail, nodeId);
  const zoneKeys = new Set([node?.zoneKey, host?.zoneKey]);
  const linked = switches.filter((item) => switchIds.has(String(item.id)));
  const subnetCidrs = (linked.length ? linked : switches.filter((item) => item.zoneKey && zoneKeys.has(item.zoneKey)))
    .flatMap((item) => (typeof item.cidr === 'string' ? [item.cidr] : []));
  if (!subnetCidrs.length) {
    for (const nic of Array.isArray(host?.networkInterfaces) ? host.networkInterfaces : []) {
      const z = readZoneSpec(detail, nic.zoneKey); if (typeof z?.cidr === 'string') subnetCidrs.push(z.cidr);
    }
    for (const zk of zoneKeys) {
      const z = readZoneSpec(detail, typeof zk === 'string' ? zk : undefined); if (typeof z?.cidr === 'string') subnetCidrs.push(z.cidr);
    }
  }
  const compiled = detail?.runtimeCompiledProvisionSpec;
  const runtimeNodes = Array.isArray(detail?.runtimeTopologyGraph?.nodes) ? (detail.runtimeTopologyGraph.nodes as Array<Record<string, unknown>>) : [];
  const mappings = Array.isArray(compiled?.dnatEntries)
    ? (compiled.dnatEntries as Array<Record<string, unknown>>).filter((e) => e.hostKey === nodeId)
    : runtimeNodes.flatMap((item) => {
        const nat = item.nat && typeof item.nat === 'object' ? (item.nat as Record<string, unknown>) : null;
        return item.kind === 'switch' && Array.isArray(nat?.dnatMappings) ? (nat.dnatMappings as Array<Record<string, unknown>>).filter((m) => m.targetHostId === nodeId) : [];
      });
  const deployedIds = detail?.resourceSummary?.dnatEntryIds;
  const ports = mappings.filter((m) =>
    typeof m.externalPort === 'number' && Number.isInteger(m.externalPort) && m.externalPort > 0 && m.externalPort <= 65535
    && typeof m.internalPort === 'number' && Number.isInteger(m.internalPort) && m.internalPort > 0 && m.internalPort <= 65535
    && (m.protocol === 'tcp' || m.protocol === 'udp')
    && (deployedIds == null || Boolean(deployedIds[`dnat-${nodeId}-${m.protocol}-${m.externalPort}`])),
  ).map((m) => `${String(m.protocol).toUpperCase()} ${m.externalPort} → ${m.internalPort}`);
  const address = detail?.accessEntry?.publicIp?.trim();
  return {
    subnetCidrs: [...new Set(subnetCidrs)],
    publicEntry: !isPlatformPortMappingMode(detail) && address && ports.length > 0 ? { address, ports: [...new Set(ports)] } : undefined,
  };
}

export function readWorkbenchNodesFromGraph(graph: Record<string, unknown> | null | undefined, detail: RangeInstanceDetail | null): WorkbenchNode[] {
  if (!graph || typeof graph !== 'object' || !Array.isArray(graph.nodes)) return [];
  const deployedNodes = Array.isArray(detail?.runtimeTopologyGraph?.nodes) ? (detail.runtimeTopologyGraph.nodes as Array<Record<string, unknown>>) : [];
  const usePlatformPortMapping = isPlatformPortMappingMode(detail);

  return graph.nodes.flatMap<WorkbenchNode>((value) => {
    if (!value || typeof value !== 'object') return [];
    const node = value as Record<string, unknown>;
    const id = typeof node.id === 'string' ? node.id : '';
    if (!id) return [];
    const kind = typeof node.kind === 'string' ? node.kind : 'unknown';
    const hostSpec = readHostSpec(detail, id);
    const zoneKey = (typeof node.zoneKey === 'string' ? node.zoneKey : undefined) ?? (typeof hostSpec?.zoneKey === 'string' ? hostSpec.zoneKey : undefined);
    const zoneSpec = readZoneSpec(detail, zoneKey);
    const ipAddresses = kind === 'ecs' ? readPrivateIps(node, hostSpec)
      : kind === 'container' && typeof node.fixedIp === 'string' && node.fixedIp.trim() ? [node.fixedIp.trim()]
      : kind === 'switch' && typeof node.cidr === 'string' ? [node.cidr] : [];
    const cloudStatus = detail?.powerControl?.hosts?.[id]?.status ?? detail?.nodeStatuses?.[id] ?? undefined;
    const deployedNode = deployedNodes.find((item) => item.id === id);
    const statusLabel = kind === 'ecs' || kind === 'container' ? getCloudStatusLabel(cloudStatus) ?? getStatusLabel(detail?.status ?? 'unknown') : getStatusLabel(detail?.status ?? 'unknown');
    const publicAccess = node.publicAccess && typeof node.publicAccess === 'object' ? (node.publicAccess as { mode?: string }) : null;
    const mappedEntries = usePlatformPortMapping && (kind === 'ecs' || kind === 'container')
      ? (detail?.platformPortMappings ?? []).filter((e) => { const k = e.nodeKey?.trim() || ''; return k && (k === id || k.startsWith(`dnat-${id}-`) || k.endsWith(`-${id}`)); })
      : [];
    const runtimeCred = detail?.runtimeCredentials?.[id];
    const account = kind === 'ecs'
      ? (typeof node.account === 'string' && node.account.trim() ? node.account.trim() : runtimeCred?.username?.trim() || detectDefaultAccount(null, null, String(node.imageName ?? node.imageId ?? node.image ?? '')))
      : '-';
    const password = kind === 'ecs'
      ? (typeof node.password === 'string' && node.password.trim() ? node.password.trim() : runtimeCred?.password?.trim() || '')
      : '-';
    const nat = node.nat && typeof node.nat === 'object' ? (node.nat as Record<string, unknown>) : null;
    const pos = node.position && typeof node.position === 'object' ? (node.position as Record<string, unknown>) : null;

    return [{
      id, label: readNodeLabel(node), kind, statusLabel, cloudStatus, ipAddresses,
      ...(kind === 'ecs' ? { dns: readHostDns(deployedNode?.dns), dnsVerification: detail?.dnsVerification?.[id], ...readDirectoryNetwork(id, graph, detail) } : {}),
      ...(usePlatformPortMapping ? { hideRawPublicEntry: true } : {}),
      ...(mappedEntries.length > 0 ? { mappedEntries } : {}),
      ...(kind === 'container' && publicAccess?.mode === 'http_proxy' ? { httpProxyEnabled: true } : {}),
      specLabel: kind === 'ecs' ? `${node.cpu ?? 0} 核 / ${node.memory ?? 0} G`
        : kind === 'container' ? `${node.cpuLimit ?? 1} 核 / ${node.memoryLimitMb ?? 512} MB`
        : kind === 'switch' ? (typeof node.cidr === 'string' ? node.cidr : '网络节点') : 'VPC 路由',
      typeLabel: getTypeLabel(kind), account, password,
      hostName: typeof node.hostName === 'string' ? node.hostName : undefined,
      imageName: kind === 'container' ? (typeof node.image === 'string' ? node.image : undefined) : (typeof node.imageName === 'string' ? node.imageName : typeof node.imageId === 'string' ? node.imageId : undefined),
      cpu: typeof node.cpu === 'number' ? node.cpu : undefined,
      memory: typeof node.memory === 'number' ? node.memory : undefined,
      subtitle: kind === 'ecs' ? ipAddresses.join(', ') || '未配置私网IP' : kind === 'switch' ? (typeof node.cidr === 'string' ? node.cidr : '交换机') : 'VPC 根节点',
      cidr: typeof node.cidr === 'string' ? node.cidr : undefined,
      purpose: typeof node.purpose === 'string' ? node.purpose : typeof zoneSpec?.purpose === 'string' ? zoneSpec.purpose : undefined,
      routeRole: typeof node.routeRole === 'string' ? node.routeRole : undefined,
      egressType: typeof node.egressType === 'string' ? node.egressType : undefined,
      aclRuleCount: Array.isArray(node.aclRules) ? node.aclRules.length : 0,
      dnatCount: Array.isArray(nat?.dnatMappings) ? nat.dnatMappings.length : 0,
      snatEnabled: typeof nat?.snatEnabled === 'boolean' ? nat.snatEnabled : undefined,
      x: typeof pos?.x === 'number' ? pos.x : undefined,
      y: typeof pos?.y === 'number' ? pos.y : undefined,
    }];
  });
}

export function buildDetailDraftSavePayload(options: {
  detail: RangeInstanceDetail;
  topologyDraft: { schemaVersion: string; nodes: TemplateNode[]; edges: TemplateEdge[]; regions?: unknown };
  viewport: TopologyViewport | null;
  workspaceProvider?: CloudProvider;
  platformImageAssets: PlatformImageAsset[];
}) {
  const { detail, topologyDraft, viewport, workspaceProvider, platformImageAssets } = options;
  const dupPorts = findDuplicateDnatExternalPorts(topologyDraft.nodes);
  if (dupPorts.length > 0) {
    const conflict = dupPorts[0]!;
    throw new Error(`DNAT 公网端口 ${conflict.externalPort} 重复（${conflict.usages.map((u) => `${u.switchLabel} 的 DNAT 规则 ${u.mappingIndex + 1}`).join('、')}），请修改后再保存或应用。`);
  }
  const currentSpec = readScenarioTemplateSpec(detail);
  const metadata = (currentSpec?.metadata && typeof currentSpec.metadata === 'object' ? currentSpec.metadata : {}) as {
    name?: string; slug?: string; version?: string; cloudProvider?: CloudProvider; iacType?: 'opentofu' | 'terraform'; description?: string;
  };
  const currentTopology = (currentSpec?.topology && typeof currentSpec.topology === 'object' ? currentSpec.topology : {}) as Record<string, unknown>;
  const savedTopology = (detail.draftTopologySpec ?? detail.runtimeTopologySpec) as Record<string, unknown> | null;
  const publicEntry = savedTopology?.publicEntry as { protocols?: Array<{ protocol: string; port: number }> } | undefined;
  const primaryVpcCidr = typeof currentTopology.vpcCidr === 'string' ? currentTopology.vpcCidr : detail.resourceSummary?.topologySpec?.vpcCidr ?? '10.0.0.0/16';
  const verifiedNodes = restoreDeployedHostDefinitions(topologyDraft.nodes, detail.runtimeTopologyGraph);

  return buildTopologyDraftPayload({
    graph: { schemaVersion: topologyDraft.schemaVersion, nodes: verifiedNodes, edges: topologyDraft.edges, ...topologyRegionFields(topologyDraft.regions) },
    metadata: {
      name: metadata.name ?? detail.name ?? 'instance-draft',
      slug: metadata.slug ?? detail.id,
      version: metadata.version ?? 'v1',
      cloudProvider: metadata.cloudProvider ?? detail.cloudProvider ?? workspaceProvider ?? 'alibaba_cloud',
      iacType: metadata.iacType ?? 'opentofu',
      ...(metadata.description ? { description: metadata.description } : {}),
      ...(typeof currentTopology.defaultRegion === 'string' ? { defaultRegion: currentTopology.defaultRegion } : {}),
      ...(typeof currentTopology.defaultZoneId === 'string' ? { defaultZoneId: currentTopology.defaultZoneId } : {}),
      modulePathOrRef: detail.templateModulePathSnapshot ?? 'runtime/range-instance',
      primaryVpcCidr,
      ...(publicEntry?.protocols ? { publicEntryProtocols: publicEntry.protocols } : {}),
    },
    viewport,
    imageOsHints: buildTemplateImageOsHints(platformImageAssets),
  });
}

export function createDetailAddedNode(options: {
  kind: 'router' | 'switch' | 'ecs';
  topologyNodes: TemplateNode[];
  deployedNodes: TemplateNode[];
  detail: RangeInstanceDetail | null;
  provider?: CloudProvider;
  position?: { x: number; y: number };
}): { node?: TemplateNode; error?: string } {
  const { kind, topologyNodes, deployedNodes, detail, provider, position } = options;
  if (kind === 'router' && topologyNodes.some((n) => n.kind === 'router')) return { error: '当前拓扑只允许一个 Router。' };
  let ord = topologyNodes.filter((n) => n.kind === kind).length + 1;
  while (topologyNodes.some((n) => n.kind === kind && n.label === readDefaultNodeLabel(kind, ord))) ord += 1;
  const id = nextAvailableGraphId(kind, [...new Set([...[...topologyNodes, ...deployedNodes].map((n) => n.id), ...Object.keys(detail?.resourceSummary?.cloudReleaseDeadlines ?? {})])]);
  let switchCidr = '';
  if (kind === 'switch') {
    try { switchCidr = nextAvailableSwitchCidr(topologyNodes); }
    catch (err) { return { error: err instanceof Error ? err.message : '没有可用的交换机网段' }; }
  }
  const base: TemplateNode = kind === 'router'
    ? { id, kind: 'router', label: readDefaultNodeLabel('router', ord), position: createNodePosition('router', ord), description: '', routeRole: 'egress', egressType: 'internet', bindEip: false }
    : kind === 'switch'
      ? createDefaultSwitchNode(id, readDefaultNodeLabel('switch', ord), nextAvailableGraphId('zone', topologyNodes.filter((n): n is SwitchTemplateNode => n.kind === 'switch').map((n) => n.zoneKey)), switchCidr, ord)
      : createDefaultEcsNode(id, readDefaultNodeLabel('ecs', ord), 'core', '', false, ord, provider);
  return { node: position && Number.isFinite(position.x) && Number.isFinite(position.y) ? { ...base, position } : base };
}

export function connectDetailNodes(
  nodes: TemplateNode[], edges: TemplateEdge[], deployedNodeIds: string[], connection: { source: string; target: string },
): { nodes?: TemplateNode[]; edges?: TemplateEdge[]; targetId?: string; message?: string; error?: string } {
  const src = nodes.find((n) => n.id === connection.source), tgt = nodes.find((n) => n.id === connection.target);
  if (!src || !tgt) return { error: '连线节点不存在，请重新选择。' };
  const isRouterSwitch = (src.kind === 'router' && tgt.kind === 'switch') || (src.kind === 'switch' && tgt.kind === 'router');
  const isSwitchEcs = (src.kind === 'switch' && tgt.kind === 'ecs') || (src.kind === 'ecs' && tgt.kind === 'switch');
  if (!isRouterSwitch && !isSwitchEcs) return { error: '第一阶段仅允许 Router -> Switch 或 Switch -> ECS 连线。' };
  const from = src.kind === 'router' || (src.kind === 'switch' && tgt.kind === 'ecs') ? src : tgt;
  const to = from === src ? tgt : src;
  if (edges.some((e) => e.fromNodeId === from.id && e.toNodeId === to.id)) return { error: '已存在相同连线。' };
  if (to.kind === 'ecs' && deployedNodeIds.includes(to.id)) return { error: '已有主机的网卡与交换机关联不可迁移，请只为新主机建立连接。' };
  const nextNodes = from.kind === 'switch' && to.kind === 'ecs'
    ? nodes.map((n) => (n.id === to.id && n.kind === 'ecs' ? syncHostNicsWithLinkedSwitch(n, from) : n))
    : nodes;
  const nextEdge: TemplateEdge = { id: `edge-${from.id}-${to.id}`, fromNodeId: from.id, toNodeId: to.id, relationType: 'manual', label: `${from.label} -> ${to.label}` };
  return { nodes: nextNodes, edges: [...edges, nextEdge], targetId: to.id, message: `已创建连线：${from.label} -> ${to.label}` };
}

export function deleteDetailSelection(
  nodes: TemplateNode[], edges: TemplateEdge[], deployedNodeIds: string[], selection: { nodeIds: string[]; edgeIds: string[] },
): { nodes?: TemplateNode[]; edges?: TemplateEdge[]; message?: string; error?: string } {
  const nodeIds = new Set(selection.nodeIds), edgeIds = new Set(selection.edgeIds);
  const deletedNodes = nodes.filter((n) => nodeIds.has(n.id));
  const deletedEdges = edges.filter((e) => edgeIds.has(e.id) || nodeIds.has(e.fromNodeId) || nodeIds.has(e.toNodeId));
  if (deletedNodes.some((n) => n.kind === 'ecs') && !nodes.some((n) => n.kind === 'ecs' && !nodeIds.has(n.id))) {
    return { error: '编排至少需要保留一台主机；回收全部资源请使用编排实例列表的销毁操作。' };
  }
  if (!deletedNodes.length && !deletedEdges.length) return { error: '请先选择节点或连线，再执行删除。' };
  if (deletedNodes.some((n) => n.kind !== 'ecs' && deployedNodeIds.includes(n.id)) || deletedEdges.some((e) => deployedNodeIds.includes(e.toNodeId) && !nodeIds.has(e.toNodeId))) {
    return { error: '已部署网络及已有主机的网卡连接不可删除；可删除主机或尚未部署的节点。' };
  }
  let nextNodes = nodes.filter((n) => !nodeIds.has(n.id));
  deletedNodes.forEach((n) => { nextNodes = cleanupNodeReferencesAfterDeletion(nextNodes, n); });
  deletedEdges.forEach((e) => { nextNodes = cleanupEdgeReferencesAfterDeletion(nextNodes, e); });
  return { nodes: nextNodes, edges: edges.filter((e) => !deletedEdges.includes(e)), message: deletedNodes.length > 0 ? `已删除 ${deletedNodes.length} 个节点。` : '已删除连线。' };
}

export function updateDetailNode(
  nodes: TemplateNode[], edges: TemplateEdge[], deployedNodeIds: string[], provider: CloudProvider | undefined, nodeId: string, nextNode: TemplateNode,
) {
  const nextNodes = nodes.map((node) => {
    if (node.id !== nodeId || node.kind !== 'ecs' || nextNode.kind !== 'ecs' || deployedNodeIds.includes(node.id)) return node.id === nodeId ? nextNode : node;
    const privateIp = nextNode.nics?.[0]?.privateIp.trim() || nextNode.privateIp.trim();
    if (provider === 'openstack') {
      const explicit = nextNode.instanceTypeStrategy?.mode === 'fixed' && Boolean(nextNode.instanceType?.trim());
      return { ...nextNode, privateIp, instanceType: explicit ? nextNode.instanceType!.trim() : undefined, instanceTypeStrategy: explicit ? { mode: 'fixed' as const, instanceType: nextNode.instanceType!.trim() } : { mode: 'auto' as const, preferredInstanceTypes: [] } };
    }
    const preferred = resolvePreferredInstanceTypes(nextNode.cpu, nextNode.memory);
    return { ...nextNode, privateIp, instanceType: preferred[0], instanceTypeStrategy: preferred.length > 0 ? { mode: 'prefer-list' as const, preferredInstanceTypes: [...preferred] } : { mode: 'auto' as const, preferredInstanceTypes: [] } };
  });
  return reconcileHostNicConnections(nodes, nextNodes, edges, nodeId);
}
