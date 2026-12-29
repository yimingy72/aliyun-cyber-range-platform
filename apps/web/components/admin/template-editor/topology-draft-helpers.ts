import { createClientUuid } from '@/lib/client-uuid';
import {
  defaultSwitchCidr as readDefaultSwitchCidr,
  normalizeTopologyNodeIcon,
  topologyRegionFields,
  validateAliyunEcsPassword,
  type TemplateAuthoringMetadata,
} from '@aliyun-cyber-range/scenario-runtime';
import { AdminApiError } from '../../../lib/admin-api';
import type { CloudProvider, PlatformImageAsset, RangeTemplate } from '../../../lib/admin-types';
import { workspaceStorageKey } from '../../../lib/cloud-workspace-selection';
import { hostDnsErrors, readHostDns } from '../../../lib/host-dns';
import { resolvePreferredInstanceTypes } from '../../../lib/instance-type-catalog';
import {
  findDuplicateDnatExternalPorts,
  isTemplateNodeKind,
  type ContainerTemplateNode,
  type EcsTemplateNode,
  type ScenarioGraphDraft,
  type ScenarioGraphEdge,
  type SwitchTemplateNode,
  type TemplateNode,
  type TemplateNodeImageStrategy,
} from '../../../lib/scenario-graph';
import { buildTemplateImageOsHints, buildTopologyDraftPayload } from '../../../lib/topology-draft-payload';
import { readTopologyViewport, writeTopologyViewport } from './topology-flow-adapter';
import type { TopologyViewport } from './topology-flow-types';
import {
  createDefaultEcsNode,
  createDefaultSwitchNode,
  createNodePosition,
  isCompleteIpv4,
  isIpv4InCidr,
  readDefaultNodeLabel,
} from './topology-graph-mutations';

export type DraftTopologyGraph = ScenarioGraphDraft & { viewport?: TopologyViewport };
export type TemplateEdge = ScenarioGraphEdge;
export type NewTemplateDraft = RangeTemplate & { draftId: string };

export const SCENARIO_GRAPH_SCHEMA_VERSION = '2.0.0';
export const TOPOLOGY_CACHE_PREFIX = 'template-editor:topology-cache';
export const NEW_TEMPLATE_SESSION_KEY = 'template-editor:new-template';
const TEMPLATE_MODULE_PATH = 'infra/opentofu/modules/alicloud-enterprise-range';

type TopologyCachePayload = { topologyGraph: DraftTopologyGraph; persistedGraphSignature: string };

const readStr = (v: unknown) => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined);

export function applyEconomyInstanceType(
  node: Pick<EcsTemplateNode, 'cpu' | 'memory' | 'instanceType' | 'instanceTypeStrategy'>,
  options?: { preserveExisting?: boolean; provider?: CloudProvider },
): Pick<EcsTemplateNode, 'instanceType' | 'instanceTypeStrategy'> {
  const configured = readStr(node.instanceTypeStrategy.instanceType) ?? readStr(node.instanceType);
  if (options?.provider && options.provider !== 'alibaba_cloud') {
    return options.preserveExisting && configured && !configured.startsWith('ecs.')
      ? { instanceType: configured, instanceTypeStrategy: { mode: 'fixed', instanceType: configured } }
      : { instanceType: undefined, instanceTypeStrategy: { mode: 'auto', preferredInstanceTypes: [] } };
  }
  const preferred = resolvePreferredInstanceTypes(node.cpu, node.memory);
  if (!preferred[0]) {
    return options?.preserveExisting && configured
      ? { instanceType: configured, instanceTypeStrategy: { mode: 'fixed', instanceType: configured } }
      : { instanceType: undefined, instanceTypeStrategy: { mode: 'auto', preferredInstanceTypes: [] } };
  }
  if (options?.preserveExisting && node.instanceTypeStrategy.mode === 'fixed' && configured) {
    return { instanceType: configured, instanceTypeStrategy: { mode: 'fixed', instanceType: configured } };
  }
  return { instanceType: preferred[0], instanceTypeStrategy: { mode: 'prefer-list', preferredInstanceTypes: [...preferred] } };
}

export function readTopologyCacheKey(template: RangeTemplate | null | undefined, fallbackTemplateId?: string) {
  const draftId = template?.id === 'new' && typeof (template as Partial<NewTemplateDraft>).draftId === 'string'
    ? (template as NewTemplateDraft).draftId : null;
  const resolvedId = draftId ? `new:${draftId}` : template?.id ?? fallbackTemplateId ?? null;
  const revision = template?.revision ?? null;
  return resolvedId && revision !== null ? workspaceStorageKey(`${TOPOLOGY_CACHE_PREFIX}:${resolvedId}:${revision}`) : null;
}

export function readTopologyGraphFromCache(cacheKey: string | null, persistedSig: string): DraftTopologyGraph | null {
  if (!cacheKey || typeof window === 'undefined' || typeof window.localStorage?.getItem !== 'function') return null;
  try {
    const raw = window.localStorage.getItem(cacheKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as TopologyCachePayload | Partial<DraftTopologyGraph> | null;
    if (!parsed || typeof parsed !== 'object' || !('topologyGraph' in parsed)) {
      window.localStorage.removeItem(cacheKey);
      return null;
    }
    const graph = parsed.topologyGraph && typeof parsed.topologyGraph === 'object' ? (parsed.topologyGraph as Partial<DraftTopologyGraph>) : null;
    if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges) || parsed.persistedGraphSignature !== persistedSig) {
      window.localStorage.removeItem(cacheKey);
      return null;
    }
    const vp = readTopologyViewport(graph.viewport);
    return {
      schemaVersion: typeof graph.schemaVersion === 'string' ? graph.schemaVersion : SCENARIO_GRAPH_SCHEMA_VERSION,
      nodes: graph.nodes as DraftTopologyGraph['nodes'],
      edges: graph.edges as DraftTopologyGraph['edges'],
      ...topologyRegionFields(graph.regions),
      ...(vp ? { viewport: vp } : {}),
    };
  } catch {
    return null;
  }
}

export function writeTopologyGraphToCache(cacheKey: string | null, topologyGraph: DraftTopologyGraph, persistedGraphSignature: string) {
  if (!cacheKey || typeof window === 'undefined' || typeof window.localStorage?.setItem !== 'function') return;
  window.localStorage.setItem(cacheKey, JSON.stringify({ topologyGraph, persistedGraphSignature } satisfies TopologyCachePayload));
}

export function removeTopologyGraphCache(cacheKey: string | null) {
  if (!cacheKey || typeof window === 'undefined' || typeof window.localStorage?.removeItem !== 'function') return;
  window.localStorage.removeItem(cacheKey);
}

export function readTemplateTopologyGraph(template: RangeTemplate | null) {
  return template?.topologyGraph && typeof template.topologyGraph === 'object' ? template.topologyGraph : null;
}

export function readPersistedTopologyGraphSignature(template: RangeTemplate | null) {
  const g = readTemplateTopologyGraph(template);
  return JSON.stringify({
    nodes: g && Array.isArray((g as { nodes?: unknown }).nodes) ? ((g as { nodes: TemplateNode[] }).nodes) : [],
    edges: g && Array.isArray((g as { edges?: unknown }).edges) ? ((g as { edges: TemplateEdge[] }).edges) : [],
    ...topologyRegionFields(g?.regions),
  });
}

export function readResolvedTopologyGraph(template: RangeTemplate | null, fallbackTemplateId?: string) {
  const persisted = readTemplateTopologyGraph(template);
  if (template?.canManage === false) return persisted;
  return readTopologyGraphFromCache(readTopologyCacheKey(template, fallbackTemplateId), readPersistedTopologyGraphSignature(template)) ?? persisted;
}

export function readViewportFromTemplate(template: RangeTemplate | null, fallbackTemplateId?: string) {
  const g = readResolvedTopologyGraph(template, fallbackTemplateId);
  return g && typeof g === 'object' ? readTopologyViewport((g as { viewport?: unknown }).viewport) : null;
}

export function templateProvider(template: RangeTemplate | null | undefined, provider?: CloudProvider): CloudProvider {
  return template?.cloudProvider ?? template?.scenarioTemplateSpec?.metadata.cloudProvider ?? provider ?? 'alibaba_cloud';
}

export function readInitialTemplate(providedTemplate: RangeTemplate | undefined, templateId: string | undefined): RangeTemplate | null {
  if (providedTemplate) return providedTemplate;
  if (templateId !== 'new') return null;
  let seed: { draftId?: unknown; name?: unknown; description?: unknown } = {};
  if (typeof window !== 'undefined') {
    try { seed = JSON.parse(window.sessionStorage.getItem(workspaceStorageKey(NEW_TEMPLATE_SESSION_KEY)) ?? '{}'); } catch { seed = {}; }
  }
  const draftId = readStr(seed.draftId) ?? createClientUuid();
  if (typeof window !== 'undefined' && seed.draftId !== draftId) {
    window.sessionStorage.setItem(workspaceStorageKey(NEW_TEMPLATE_SESSION_KEY), JSON.stringify({ ...seed, draftId }));
  }
  return {
    draftId, id: 'new', name: readStr(seed.name) ?? '未命名拓扑',
    description: typeof seed.description === 'string' ? seed.description.trim() : '',
    slug: 'new-template', visibility: 'private', status: 'private', revision: 0,
    topologyGraph: { schemaVersion: SCENARIO_GRAPH_SCHEMA_VERSION, nodes: [], edges: [] },
  } as NewTemplateDraft;
}

function formatApiError(error: unknown, prefix: string, fallback: string, allowRawPrefix?: string): string {
  if (error instanceof AdminApiError) {
    const msg = error.details && typeof error.details === 'object' && 'message' in error.details ? (error.details as { message?: unknown }).message : null;
    if (Array.isArray(msg) && msg.every((i) => typeof i === 'string')) return `${prefix}${msg.join('；')}`;
    if (typeof msg === 'string' && msg.trim()) return `${prefix}${msg}`;
    if (error.message.trim()) return `${prefix}${error.message}`;
  }
  if (error instanceof Error && error.message.trim()) {
    return allowRawPrefix && error.message.startsWith(allowRawPrefix) ? error.message : `${prefix}${error.message}`;
  }
  return fallback;
}

export const readPublishErrorMessage = (error: unknown) => formatApiError(error, '编排发布失败：', '编排发布失败，请检查拓扑与编译结果');
export const readPersistTopologyErrorMessage = (error: unknown) => formatApiError(error, '拓扑保存失败：', '拓扑保存失败，请稍后重试', '拓扑检测未通过');

export function readNodeWindowsImageHint(node: EcsTemplateNode, assets: PlatformImageAsset[]) {
  const asset = assets.find((c) => c.id === node.platformImageAssetId);
  if (asset) return `${asset.osType ?? ''} ${asset.platform ?? ''}`.trim().toLowerCase().includes('windows');
  return [node.imageName, node.imageId, node.image].some((v) => typeof v === 'string' && v.toLowerCase().includes('windows'));
}

export function readInvalidCustomPasswordMessage(nodes: TemplateNode[], assets: PlatformImageAsset[]) {
  for (const node of nodes) {
    if (node.kind !== 'ecs' || !node.customPassword) continue;
    const res = validateAliyunEcsPassword(node.customPassword, { windows: readNodeWindowsImageHint(node, assets) });
    if (!res.valid && res.message) return `${node.label} 自定义密码不合法：${res.message}`;
  }
  return null;
}

function readStoredPosition(value: unknown, fallback: { x: number; y: number }) {
  if (!value || typeof value !== 'object') return fallback;
  const c = value as { x?: unknown; y?: unknown };
  return { x: typeof c.x === 'number' ? c.x : fallback.x, y: typeof c.y === 'number' ? c.y : fallback.y };
}

function normalizeImageStrategy(value: unknown, fallbackImageId: string): TemplateNodeImageStrategy {
  if (value && typeof value === 'object' && 'mode' in value) {
    const c = value as Record<string, unknown>;
    if (c.mode === 'fixed' || c.mode === 'auto' || c.mode === 'prefer-list') {
      return {
        mode: c.mode,
        ...(typeof c.imageId === 'string' ? { imageId: c.imageId } : {}),
        ...(Array.isArray(c.preferredImageIds) ? { preferredImageIds: c.preferredImageIds.filter((i): i is string => typeof i === 'string') } : {}),
      };
    }
  }
  return { mode: 'fixed', imageId: fallbackImageId };
}

function normalizeInstanceTypeStrategy(
  value: unknown, cpu?: number, memory?: number, persisted?: unknown, provider: CloudProvider = 'alibaba_cloud',
): Pick<EcsTemplateNode, 'instanceType' | 'instanceTypeStrategy'> {
  const persistedType = readStr(persisted);
  const nonAlibaba = provider !== 'alibaba_cloud';
  if (value && typeof value === 'object' && 'mode' in value) {
    const c = value as Record<string, unknown>;
    const stratType = readStr(c.instanceType);
    const prefList = Array.isArray(c.preferredInstanceTypes) ? c.preferredInstanceTypes.filter((i): i is string => typeof i === 'string' && i.trim().length > 0) : [];
    if (c.mode === 'fixed') {
      const fixed = stratType ?? persistedType;
      if (fixed && (!nonAlibaba || !fixed.startsWith('ecs.'))) return { instanceType: fixed, instanceTypeStrategy: { mode: 'fixed', instanceType: fixed } };
    }
    if (!nonAlibaba && c.mode === 'prefer-list' && prefList.length > 0) {
      return { ...(stratType || persistedType ? { instanceType: stratType ?? persistedType } : {}), instanceTypeStrategy: { mode: 'prefer-list', preferredInstanceTypes: prefList } };
    }
    if (!nonAlibaba && c.mode === 'prefer-family') {
      return { ...(stratType ? { instanceType: stratType } : {}), instanceTypeStrategy: { mode: 'prefer-family', ...(stratType ? { instanceType: stratType } : {}) } };
    }
  }
  if (persistedType && (!nonAlibaba || !persistedType.startsWith('ecs.'))) return { instanceType: persistedType, instanceTypeStrategy: { mode: 'fixed', instanceType: persistedType } };
  if (nonAlibaba) return { instanceType: undefined, instanceTypeStrategy: { mode: 'auto', preferredInstanceTypes: [] } };
  const preferred = resolvePreferredInstanceTypes(cpu, memory);
  return preferred.length > 0
    ? { instanceType: preferred[0], instanceTypeStrategy: { mode: 'prefer-list', preferredInstanceTypes: [...preferred] } }
    : { instanceType: undefined, instanceTypeStrategy: { mode: 'auto', preferredInstanceTypes: [] } };
}

export function readNodesFromTopologyGraph(topologyGraph: Record<string, unknown> | null, template: RangeTemplate | null, fallbackProvider?: CloudProvider): TemplateNode[] {
  const rawNodes = topologyGraph && typeof topologyGraph === 'object' ? (topologyGraph as { nodes?: unknown }).nodes : [];
  if (!Array.isArray(rawNodes)) return [];
  const counts: Record<TemplateNode['kind'], number> = { router: 0, switch: 0, ecs: 0, container: 0 };
  let hostSlots = 0;
  const resolvedProvider = templateProvider(template, fallbackProvider);

  return rawNodes.flatMap<TemplateNode>((node, index) => {
    if (!node || typeof node !== 'object') return [];
    const r = node as Record<string, unknown>;
    const kind = typeof r.kind === 'undefined' ? 'ecs' : isTemplateNodeKind(r.kind) ? r.kind : null;
    if (!kind) return [];
    const ord = ++counts[kind];
    const id = typeof r.id === 'string' ? r.id : kind === 'container' ? `ctr-${ord}` : `node-${index + 1}`;
    const label = typeof r.label === 'string' ? r.label : readDefaultNodeLabel(kind, ord);
    const icon = normalizeTopologyNodeIcon(r.icon);
    const iconPart = icon ? { icon } : {};

    if (kind === 'switch') {
      const def = createDefaultSwitchNode(id, label, typeof r.zoneKey === 'string' ? r.zoneKey : `zone-${ord}`, typeof r.cidr === 'string' ? r.cidr : readDefaultSwitchCidr(ord), ord);
      const nat = r.nat && typeof r.nat === 'object' ? (r.nat as Record<string, unknown>) : null;
      return [{
        ...def, ...iconPart,
        position: readStoredPosition(r.position, def.position ?? createNodePosition('switch', ord)),
        purpose: typeof r.purpose === 'string' ? r.purpose : 'business-zone',
        description: typeof r.description === 'string' ? r.description : '',
        aclRules: Array.isArray(r.aclRules) ? (r.aclRules as SwitchTemplateNode['aclRules']) : [],
        nat: nat
          ? { snatEnabled: typeof nat.snatEnabled === 'boolean' ? nat.snatEnabled : false, dnatMappings: Array.isArray(nat.dnatMappings) ? (nat.dnatMappings as NonNullable<SwitchTemplateNode['nat']>['dnatMappings']) : [] }
          : { snatEnabled: typeof r.snatEnabled === 'boolean' ? r.snatEnabled : false, dnatMappings: [] },
      }];
    }
    if (kind === 'router') {
      return [{
        id, kind: 'router', label, ...iconPart,
        position: r.position && typeof r.position === 'object' ? (r.position as { x: number; y: number }) : { x: 120, y: 220 },
        description: typeof r.description === 'string' ? r.description : '',
        routeRole: typeof r.routeRole === 'string' ? r.routeRole : 'egress',
        egressType: typeof r.egressType === 'string' ? r.egressType : 'internet',
        bindEip: typeof r.bindEip === 'boolean' ? r.bindEip : false,
      }];
    }
    hostSlots += 1;
    if (kind === 'container') {
      return [{
        id, kind: 'container', label, ...iconPart,
        position: readStoredPosition(r.position, createNodePosition('container', hostSlots)),
        image: typeof r.image === 'string' ? r.image : '',
        zoneKey: typeof r.zoneKey === 'string' ? r.zoneKey : 'core',
        switchId: typeof r.switchId === 'string' ? r.switchId : undefined,
        fixedIp: typeof r.fixedIp === 'string' ? r.fixedIp : typeof r.privateIp === 'string' ? r.privateIp : '',
        ports: Array.isArray(r.ports) ? (r.ports as ContainerTemplateNode['ports']) : [{ containerPort: 80, protocol: 'tcp' }],
        env: r.env && typeof r.env === 'object' && !Array.isArray(r.env) ? (r.env as Record<string, string>) : {},
        cpuLimit: typeof r.cpuLimit === 'number' ? r.cpuLimit : 1,
        memoryLimitMb: typeof r.memoryLimitMb === 'number' ? r.memoryLimitMb : 512,
        diskQuotaGb: typeof r.diskQuotaGb === 'number' ? r.diskQuotaGb : typeof r.storageQuotaGb === 'number' ? r.storageQuotaGb : 10,
        privileged: Boolean(r.privileged),
        capabilitiesAdd: Array.isArray(r.capabilitiesAdd) ? (r.capabilitiesAdd as string[]) : [],
        ...(Array.isArray(r.command) ? { command: r.command as string[] } : {}),
        ...(Array.isArray(r.entrypoint) ? { entrypoint: r.entrypoint as string[] } : {}),
        ...(Array.isArray(r.securityGroupRules) ? { securityGroupRules: r.securityGroupRules as ContainerTemplateNode['securityGroupRules'] } : {}),
        publicAccess: r.publicAccess && typeof r.publicAccess === 'object' ? (r.publicAccess as ContainerTemplateNode['publicAccess']) : { mode: 'none' },
        description: typeof r.description === 'string' ? r.description : '',
      }];
    }
    const zoneKey = typeof r.zoneKey === 'string' ? r.zoneKey : 'core';
    const privateIp = typeof r.privateIp === 'string' ? r.privateIp : '';
    const def = createDefaultEcsNode(id, label, zoneKey, privateIp, typeof r.exposePublic === 'boolean' ? r.exposePublic : false, ord, resolvedProvider);
    const imgStr = typeof r.image === 'string' ? r.image : '';
    const cpu = typeof r.cpu === 'number' ? r.cpu : 1;
    const memory = typeof r.memory === 'number' ? r.memory : 2;
    return [{
      ...def, ...iconPart,
      position: readStoredPosition(r.position, createNodePosition('ecs', hostSlots)),
      instanceName: typeof r.instanceName === 'string' ? r.instanceName : readDefaultNodeLabel('ecs', ord),
      hostName: typeof r.hostName === 'string' ? r.hostName : `ecs-${ord}`,
      role: typeof r.role === 'string' ? r.role : 'ecs',
      customPassword: typeof r.customPassword === 'string' ? r.customPassword : '',
      image: imgStr,
      platformImageAssetId: typeof r.platformImageAssetId === 'string' ? r.platformImageAssetId : undefined,
      imageName: typeof r.imageName === 'string' ? r.imageName : imgStr,
      imageId: typeof r.imageId === 'string' ? r.imageId : imgStr,
      cpu, memory,
      description: typeof r.description === 'string' ? r.description : '',
      bootPriority: typeof r.bootPriority === 'number' ? r.bootPriority : 1,
      bootWaitSeconds: typeof r.bootWaitSeconds === 'number' ? r.bootWaitSeconds : 0,
      dnatMappings: Array.isArray(r.dnatMappings) ? r.dnatMappings : [],
      networkInterfaces: Array.isArray(r.networkInterfaces) ? r.networkInterfaces : [{ zoneKey, privateIp }],
      portGroups: Array.isArray(r.portGroups) ? r.portGroups : [],
      nics: Array.isArray(r.nics) ? (r.nics as EcsTemplateNode['nics']) : [{ id: `${id}-nic-1`, switchId: typeof r.switchId === 'string' ? r.switchId : '', privateIp, secondaryIps: [], securityGroupRules: [] }],
      initScript: typeof r.initScript === 'string' ? r.initScript : '',
      dns: readHostDns(r.dns),
      imageStrategy: normalizeImageStrategy(r.imageStrategy, imgStr),
      ...normalizeInstanceTypeStrategy(r.instanceTypeStrategy, cpu, memory, r.instanceType, resolvedProvider),
    }];
  });
}

export function readEdgesFromTopologyGraph(topologyGraph: Record<string, unknown> | null): TemplateEdge[] {
  const rawEdges = topologyGraph && typeof topologyGraph === 'object' ? (topologyGraph as { edges?: unknown }).edges : [];
  if (!Array.isArray(rawEdges)) return [];
  return rawEdges.flatMap<TemplateEdge>((edge, index) => {
    if (!edge || typeof edge !== 'object') return [];
    const c = edge as Record<string, unknown>;
    if (typeof c.fromNodeId !== 'string' || typeof c.toNodeId !== 'string') return [];
    return [{
      id: typeof c.id === 'string' ? c.id : `edge-${index + 1}`,
      fromNodeId: c.fromNodeId,
      toNodeId: c.toNodeId,
      relationType: 'manual',
      ...(typeof c.label === 'string' ? { label: c.label } : {}),
    }];
  });
}

export function readNodesFromTemplate(template: RangeTemplate | null, fallbackTemplateId?: string, fallbackProvider?: CloudProvider) {
  return readNodesFromTopologyGraph(readResolvedTopologyGraph(template, fallbackTemplateId), template, fallbackProvider);
}

export function readEdgesFromTemplate(template: RangeTemplate | null, fallbackTemplateId?: string) {
  return readEdgesFromTopologyGraph(readResolvedTopologyGraph(template, fallbackTemplateId));
}

function buildScenarioTemplateMetadata(template: RangeTemplate, provider: CloudProvider): TemplateAuthoringMetadata {
  const effectiveProvider = templateProvider(template, provider);
  const primaryVpcCidr = readStr(template.topologySpec?.vpcCidr) ?? readStr(template.scenarioTemplateSpec?.topology?.vpcCidr);
  const secondaryVpcCidrs = Array.isArray(template.scenarioTemplateSpec?.topology?.secondaryVpcCidrs)
    ? template.scenarioTemplateSpec!.topology.secondaryVpcCidrs.filter((c): c is string => typeof c === 'string' && c.trim().length > 0) : undefined;
  return {
    name: template.name ?? template.slug,
    slug: template.slug,
    version: 'v1',
    cloudProvider: effectiveProvider,
    iacType: template.iacType ?? 'opentofu',
    modulePathOrRef: effectiveProvider === 'openstack' ? 'infra/opentofu/modules/openstack-enterprise-range' : TEMPLATE_MODULE_PATH,
    ...(primaryVpcCidr ? { primaryVpcCidr } : {}),
    ...(secondaryVpcCidrs?.length ? { secondaryVpcCidrs } : {}),
  };
}

export function buildValidatedTemplatePayload(options: {
  template: RangeTemplate;
  nodes: TemplateNode[];
  edges: TemplateEdge[];
  regions: unknown;
  viewport: TopologyViewport | null;
  provider: CloudProvider;
  platformImageAssets: PlatformImageAsset[];
}) {
  const { template, edges, regions, viewport, provider, platformImageAssets } = options;
  const switchMapRaw = new Map(options.nodes.filter((n): n is SwitchTemplateNode => n.kind === 'switch').map((n) => [n.id, n]));
  const normalizedNodes = options.nodes.map((node) =>
    node.kind === 'ecs'
      ? {
          ...node,
          ...(node.nics?.[0]?.switchId && switchMapRaw.has(node.nics[0].switchId) ? { zoneKey: switchMapRaw.get(node.nics[0].switchId)!.zoneKey } : {}),
          ...applyEconomyInstanceType(node, { preserveExisting: true, provider }),
        }
      : node,
  );
  const topologyGraph = writeTopologyViewport({
    schemaVersion: SCENARIO_GRAPH_SCHEMA_VERSION, nodes: normalizedNodes, edges, ...topologyRegionFields(regions),
  } satisfies ScenarioGraphDraft, viewport) satisfies DraftTopologyGraph;

  const switchNodes = normalizedNodes.filter((n): n is SwitchTemplateNode => n.kind === 'switch');
  const hostNodes = normalizedNodes.filter((n): n is EcsTemplateNode => n.kind === 'ecs');
  const containerNodes = normalizedNodes.filter((n): n is ContainerTemplateNode => n.kind === 'container');
  const switchById = new Map(switchNodes.map((n) => [n.id, n]));
  const nicIpUsage = new Map<string, string>();
  const errors: string[] = [];

  const registerIp = (sw: SwitchTemplateNode | null, ip: string, label: string) => {
    const trimmed = ip.trim();
    if (!sw || !trimmed || !isCompleteIpv4(trimmed)) return;
    const key = `${sw.id}:${trimmed}`;
    const existing = nicIpUsage.get(key);
    if (existing) errors.push(`${sw.label} 中存在重复 IP：${trimmed}（${existing}、${label}）`);
    else nicIpUsage.set(key, label);
  };

  if (!switchNodes.length) errors.push('至少需要一个交换机');
  if (provider === 'openstack') {
    if (!hostNodes.length && !containerNodes.length) errors.push('至少需要一个主机或容器节点');
  } else if (!hostNodes.length) {
    errors.push('至少需要一个 ECS 主机');
  }

  for (const ctr of containerNodes) {
    if (!ctr.image?.trim()) errors.push(`${ctr.label} 请选择容器镜像`);
    const sw = ctr.switchId ? switchById.get(ctr.switchId) ?? null : null;
    if (!ctr.switchId) errors.push(`${ctr.label} 未绑定所属子网 / 交换机`);
    else if (!sw) errors.push(`${ctr.label} 绑定了不存在的交换机`);
    const ip = ctr.fixedIp?.trim() ?? '';
    if (!ip) errors.push(`${ctr.label} 未填写固定私网 IP`);
    else if (sw && !isIpv4InCidr(ip, sw.cidr)) errors.push(`${ctr.label} 固定私网 IP 不在 ${sw.cidr} 网段内`);
    registerIp(sw, ip, `${ctr.label} 固定私网 IP`);
  }

  for (const host of hostNodes) {
    hostDnsErrors(host).forEach((e) => errors.push(`${host.label}：${e}`));
    const os = platformImageAssets.find((a) => a.id === host.platformImageAssetId)?.osType?.toLowerCase();
    if (host.dns && os && os !== 'windows') errors.push(`${host.label} 自定义 DNS 需要 Windows 镜像`);
    if (host.customPassword) {
      const pw = validateAliyunEcsPassword(host.customPassword, { windows: readNodeWindowsImageHint(host, platformImageAssets) });
      if (!pw.valid && pw.message) errors.push(`${host.label} 自定义密码不合法：${pw.message}`);
    }
    if (!host.platformImageAssetId?.trim() || !host.imageId?.trim()) errors.push(`${host.label} 请选择镜像`);
    const nics = host.nics ?? [];
    if (!nics.length) { errors.push(`${host.label} 缺少网卡配置`); continue; }
    nics.forEach((nic, idx) => {
      const nicLabel = `网卡 ${idx + 1}`;
      const sw = nic.switchId ? switchById.get(nic.switchId) ?? null : null;
      if (!nic.switchId) errors.push(`${host.label} 的${nicLabel}未绑定交换机`);
      else if (!sw) errors.push(`${host.label} 的${nicLabel}绑定了不存在的交换机`);
      if (!nic.privateIp.trim()) errors.push(`${host.label} 的${nicLabel}未填写私网 IP`);
      else if (sw && !isIpv4InCidr(nic.privateIp, sw.cidr)) errors.push(`${host.label} 的${nicLabel}私网 IP 不在 ${sw.cidr} 网段内`);
      registerIp(sw, nic.privateIp, `${host.label} 的${nicLabel}私网 IP`);
      nic.secondaryIps.forEach((sip, sIdx) => {
        const sLabel = `${host.label} 的${nicLabel}辅助 IP ${sIdx + 1}`;
        if (sw && sip.trim() && !isIpv4InCidr(sip, sw.cidr)) errors.push(`${sLabel} 不在 ${sw.cidr} 网段内`);
        registerIp(sw, sip, sLabel);
      });
    });
  }

  for (const c of findDuplicateDnatExternalPorts(normalizedNodes)) {
    errors.push(`DNAT 公网端口 ${c.externalPort} 重复（${c.usages.map((u) => `${u.switchLabel} 的 DNAT 规则 ${u.mappingIndex + 1}`).join('、')}）`);
  }
  const isOpenStack = provider === 'openstack';
  for (const sw of switchNodes) {
    for (const m of sw.nat?.dnatMappings ?? []) {
      const targetHost = hostNodes.find((h) => h.id === m.targetHostId);
      const targetCtr = containerNodes.find((c) => c.id === m.targetHostId);
      if (!targetHost && !targetCtr) errors.push(isOpenStack ? `DNAT 目标节点不存在：${m.targetHostId}` : `DNAT 目标 ECS 不存在：${m.targetHostId}`);
      else if (targetHost && !(targetHost.nics ?? []).some((n) => n.switchId === sw.id)) errors.push(isOpenStack ? `DNAT 目标主机未连接到交换机：${m.key}` : `DNAT 目标 ECS 未连接到交换机：${m.key}`);
      else if (targetCtr && targetCtr.switchId !== sw.id) errors.push(`DNAT 目标容器未连接到交换机：${m.key}`);
    }
  }

  if (errors.length > 0) throw new Error(`拓扑检测未通过：${errors.join('；')}`);
  return buildTopologyDraftPayload({
    graph: topologyGraph,
    metadata: buildScenarioTemplateMetadata(template, provider),
    viewport,
    imageOsHints: buildTemplateImageOsHints(platformImageAssets),
  });
}
