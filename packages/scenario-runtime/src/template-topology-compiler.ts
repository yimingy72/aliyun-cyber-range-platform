import { isAlibabaCloudPortRange, normalizeAlibabaCloudPortRange } from './alibaba-cloud-port-range';
import { validateHostDnsConfig } from './host-dns';
import {
  cidrRangeContains,
  cidrRangesOverlap,
  isIpv4InCidrRange,
  isRfc1918Ipv4Cidr,
  isStrictIpv4,
  isUsableHostIpv4InCidr,
  parseIpv4CidrRange,
  prefixLengthToIpv4Mask,
  uint32ToIpv4,
  type ParsedIpv4CidrRange,
} from './ipv4-cidr';
import { validateAliyunEcsPassword } from './password-policy';
import type {
  EcsTemplateNode,
  ScenarioGraphDraft,
  ScenarioGraphEdge,
  SwitchTemplateNode,
  TemplateNode,
} from './scenario-graph';
import { compileScenarioTemplateSpec } from './scenario-template-compiler';
import type { ScenarioTemplateMetadata } from './scenario-template-spec';
import { buildScenarioTemplateSpecFromTopologyGraph } from './topology-graph-to-scenario-template';
import { isTopologyNodeIconKey, normalizeTopologyNodeIcon } from './topology-node-icons';
import { topologyRegionFields } from './topology-regions';

export type TemplateAuthoringMetadata = ScenarioTemplateMetadata & {
  modulePathOrRef: string;
  primaryVpcCidr?: string;
  secondaryVpcCidrs?: string[];
  /** @deprecated Use primaryVpcCidr. */
  vpcCidr?: string;
  defaultRegion?: string;
  defaultZoneId?: string;
  publicEntryProtocols?: Array<{ protocol: string; port: number }>;
};

export type TemplateGraphChangeset = Array<
  | { op: 'add-node'; node: TemplateNode }
  | { op: 'update-node'; nodeId: string; patch: Partial<TemplateNode> }
  | { op: 'remove-node'; nodeId: string }
  | { op: 'add-edge'; edge: ScenarioGraphEdge }
  | { op: 'remove-edge'; edgeId: string }
>;

export type CompiledTemplatePayload = {
  topologyGraph: ScenarioGraphDraft;
  topologySpec: Record<string, unknown>;
  scenarioTemplateSpec: Record<string, unknown>;
  compiledProvisionSpec: Record<string, unknown>;
  compiledSpec: Record<string, unknown>;
};

export type CompiledTopologySpec = {
  vpcCidr: string;
  networkZones: Array<{ key: string }>;
  hosts: Array<{ key: string }>;
  publicEntry: { hostKey: string };
};

export type TemplateImageOsHints = Record<string, { osType?: string | null; platform?: string | null } | undefined>;

type GraphNode = Extract<TemplateNode, { kind: 'router' | 'switch' | 'ecs' | 'container' }>;
type SwitchNode = Extract<TemplateNode, { kind: 'switch' }>;
type EcsNode = Extract<TemplateNode, { kind: 'ecs' }>;
type RouterNode = Extract<TemplateNode, { kind: 'router' }>;
type ContainerNode = Extract<TemplateNode, { kind: 'container' }>;

const DEFAULT_PUBLIC_ENTRY_PROTOCOLS = [
  { protocol: 'ssh', port: 22 },
  { protocol: 'http', port: 80 },
];
const DEFAULT_ALIBABA_CLOUD_PRIMARY_VPC_CIDR = '10.0.0.0/16';
export const DEFAULT_ALIBABA_CLOUD_SECONDARY_VPC_CIDRS = ['172.16.0.0/16', '192.168.0.0/16'];
const SUPPORTED_CLOUD_PROVIDERS = new Set(['alibaba_cloud', 'tencent_cloud', 'openstack']);
const SUPPORTED_NODE_KINDS = new Set(['router', 'switch', 'ecs', 'container']);

export function compileTemplateTopology(
  topologyGraph: ScenarioGraphDraft,
  metadata: TemplateAuthoringMetadata,
  imageOsHints: TemplateImageOsHints = {},
): CompiledTemplatePayload {
  const graph = normalizeTopologyGraph(topologyGraph);
  validateGraph(graph, metadata, imageOsHints);
  const switches = graph.nodes.filter((n): n is SwitchNode => n.kind === 'switch');
  const { primaryVpcCidr, secondaryVpcCidrs } = resolveEffectiveVpcCidrs(switches, metadata);

  const scenarioTemplateSpec = buildScenarioTemplateSpecFromTopologyGraph({
    topologyGraph: graph,
    metadata: {
      name: metadata.name,
      slug: metadata.slug,
      version: metadata.version,
      cloudProvider: metadata.cloudProvider,
      iacType: metadata.iacType,
      description: metadata.description,
    },
    defaults: {
      vpcCidr: primaryVpcCidr,
      defaultRegion: metadata.defaultRegion,
      defaultZoneId: metadata.defaultZoneId,
    },
  });
  scenarioTemplateSpec.topology.secondaryVpcCidrs = secondaryVpcCidrs;

  const entryKey =
    scenarioTemplateSpec.hosts.find((h) => h.key === scenarioTemplateSpec.topology.entryHostKey)?.key ??
    (scenarioTemplateSpec.containers ?? []).find((c) => c.key === scenarioTemplateSpec.topology.entryHostKey)?.key;
  if (!entryKey) {
    throw new Error('拓扑缺少 ECS 或容器节点');
  }

  const topologySpec = {
    vpcCidr: scenarioTemplateSpec.topology.vpcCidr,
    networkZones: scenarioTemplateSpec.networkZones.map(({ key, name, purpose, cidr, isPublicEntry }) => ({
      key, name, purpose, cidr, isPublicEntry,
    })),
    hosts: scenarioTemplateSpec.hosts.map((host) => ({
      key: host.key,
      name: host.name,
      ...(host.hostName ? { hostName: host.hostName } : {}),
      zoneKey: host.zoneKey,
      role: host.role,
      privateIp: host.primaryPrivateIp,
      exposePublic: host.exposePublic,
      ...(host.dns !== undefined ? { dns: host.dns } : {}),
    })),
    ...(scenarioTemplateSpec.containers?.length
      ? {
          containers: scenarioTemplateSpec.containers.map((c) => ({
            key: c.key,
            name: c.name,
            image: c.image,
            zoneKey: c.zoneKey,
            fixedIp: c.fixedIp,
            ...(c.ports?.length ? { ports: c.ports } : {}),
            ...(c.publicAccess ? { publicAccess: c.publicAccess } : {}),
          })),
        }
      : {}),
    publicEntry: {
      hostKey: entryKey,
      protocols: metadata.publicEntryProtocols ?? DEFAULT_PUBLIC_ENTRY_PROTOCOLS,
    },
    executionPolicies: {
      allowSshIngress: scenarioTemplateSpec.hosts.some((h) => h.exposePublic),
      allowHttpIngress: scenarioTemplateSpec.hosts.some((h) => h.exposePublic),
      enableSnatOnDemand: scenarioTemplateSpec.networkZones.some((z) => z.snat?.enabled),
    },
  };

  return {
    topologyGraph: graph,
    topologySpec,
    scenarioTemplateSpec,
    compiledProvisionSpec: compileScenarioTemplateSpec(scenarioTemplateSpec),
    compiledSpec: compileTopologyGraph(graph.nodes, topologySpec, metadata.cloudProvider),
  };
}

export function compileTopologyGraph(
  nodes: TemplateNode[],
  topologySpec: CompiledTopologySpec,
  cloudProvider: ScenarioTemplateMetadata['cloudProvider'] = 'alibaba_cloud',
) {
  const graphNodes: GraphNode[] = nodes.map((node) => {
    if (!SUPPORTED_NODE_KINDS.has(node.kind)) {
      throw new Error(`Unsupported template node kind: ${String((node as { kind?: unknown }).kind)}`);
    }
    return node;
  });

  return {
    schemaVersion: '1.0.0',
    resources: [
      ...graphNodes.map((node) => ({
        id: node.id,
        type: node.kind === 'ecs' ? 'host' : node.kind,
        provider: cloudProvider,
        config: compileNodeConfig(node, graphNodes),
      })),
      ...buildDerivedNatResources(graphNodes, cloudProvider),
    ],
    topology: {
      vpcCidr: topologySpec.vpcCidr,
      publicEntryHostKey: topologySpec.publicEntry.hostKey,
      networkZoneKeys: topologySpec.networkZones.map((z) => z.key),
      hostKeys: topologySpec.hosts.map((h) => h.key),
    },
  };
}

function compileNodeConfig(node: GraphNode, graphNodes: GraphNode[]): Record<string, unknown> {
  switch (node.kind) {
    case 'ecs': {
      const placement = resolveHostPlacement(node, graphNodes);
      return {
        label: node.label,
        zoneKey: placement.zoneKey,
        role: node.role,
        privateIp: placement.privateIp,
        exposePublic: graphNodes.some((c) => c.kind === 'switch' && c.nat?.dnatMappings?.some((m) => m.targetHostId === node.id)),
        image: node.image,
        platformImageAssetId: node.platformImageAssetId,
        instanceName: node.instanceName,
        hostName: node.hostName,
        imageName: node.imageName,
        imageId: node.imageId,
        cpu: node.cpu,
        memory: node.memory,
        ...(typeof node.systemDiskSize === 'number' && Number.isFinite(node.systemDiskSize) && node.systemDiskSize > 0
          ? { systemDiskSize: Math.ceil(node.systemDiskSize) }
          : {}),
        instanceType: node.instanceType,
        description: node.description,
        bootPriority: node.bootPriority,
        bootWaitSeconds: node.bootWaitSeconds,
        dnatMappings: node.dnatMappings,
        networkInterfaces: node.networkInterfaces,
        portGroups: node.portGroups,
        nics: node.nics,
        ...(node.dns !== undefined ? { dns: validateHostDnsConfig(node.dns, (node.nics ?? []).map((n) => n.id), `ECS ${node.id}.dns`) } : {}),
        initScript: node.initScript,
        imageStrategy: node.imageStrategy,
        instanceTypeStrategy: node.instanceTypeStrategy,
      };
    }
    case 'switch':
      return {
        label: node.label, zoneKey: node.zoneKey, cidr: node.cidr, purpose: node.purpose,
        description: node.description, aclRules: node.aclRules, nat: node.nat,
      };
    case 'router':
      return { label: node.label, description: node.description };
    case 'container':
      return {
        label: node.label,
        image: node.image,
        zoneKey: node.zoneKey,
        switchId: node.switchId,
        fixedIp: node.fixedIp,
        ports: node.ports ?? [],
        env: node.env ?? {},
        cpuLimit: node.cpuLimit,
        memoryLimitMb: node.memoryLimitMb,
        diskQuotaGb: node.diskQuotaGb,
        privileged: Boolean(node.privileged),
        capabilitiesAdd: node.capabilitiesAdd ?? [],
        publicAccess: node.publicAccess ?? { mode: 'none' },
        command: node.command,
        entrypoint: node.entrypoint,
        securityGroupRules: node.securityGroupRules,
        description: node.description,
      };
  }
}

function resolveHostPlacement(node: EcsTemplateNode, graphNodes: GraphNode[]) {
  const switchById = new Map(
    graphNodes.filter((n): n is SwitchTemplateNode => n.kind === 'switch').map((sw) => [sw.id, sw]),
  );
  const primaryNic = node.nics?.[0];
  const resolvedSwitch = primaryNic?.switchId ? switchById.get(primaryNic.switchId) ?? null : null;
  return {
    zoneKey: resolvedSwitch?.zoneKey ?? primaryNic?.zoneKey ?? node.zoneKey,
    privateIp: primaryNic?.privateIp?.trim() ? primaryNic.privateIp : node.privateIp,
  };
}

function buildDerivedNatResources(nodes: GraphNode[], cloudProvider: ScenarioTemplateMetadata['cloudProvider']) {
  const natSwitches = nodes.filter(
    (n): n is SwitchTemplateNode => n.kind === 'switch' && (Boolean(n.nat?.snatEnabled) || (n.nat?.dnatMappings?.length ?? 0) > 0),
  );
  const snatEnabled = natSwitches.some((n) => Boolean(n.nat?.snatEnabled));
  const dnatEnabled = natSwitches.some((n) => (n.nat?.dnatMappings?.length ?? 0) > 0);
  const sharedNatSwitch = natSwitches[0];
  const natGatewayKey = 'nat-shared';
  const snatEipKey = 'eip-snat-shared';
  const dnatEipKey = 'eip-dnat-shared';

  const infrastructure = !sharedNatSwitch
    ? []
    : [
        { id: natGatewayKey, type: 'nat_gateway', provider: cloudProvider, config: { label: '共享 NAT', zoneKey: sharedNatSwitch.zoneKey, snatEnabled } },
        ...(snatEnabled
          ? [{ id: snatEipKey, type: 'eip', provider: cloudProvider, config: { label: '共享 SNAT EIP', bindTargetType: 'nat_gateway', bindTargetKey: natGatewayKey, bandwidthMbps: 30 } }]
          : []),
        ...(dnatEnabled
          ? [{ id: dnatEipKey, type: 'eip', provider: cloudProvider, config: { label: '共享 DNAT EIP', bindTargetType: 'nat_gateway', bindTargetKey: natGatewayKey, bandwidthMbps: 30 } }]
          : []),
      ];

  return [
    ...infrastructure,
    ...nodes.flatMap((n) =>
      n.kind === 'switch' && n.nat?.snatEnabled
        ? [{ id: `${n.id}-snat-1`, type: 'snat_entry', provider: cloudProvider, config: { label: `${n.label} SNAT`, natGatewayKey, sourceZoneKey: n.zoneKey, eipKey: snatEipKey } }]
        : [],
    ),
    ...nodes.flatMap((n) =>
      n.kind === 'switch'
        ? (n.nat?.dnatMappings ?? []).map((m, idx) => ({
            id: `${m.targetHostId}-dnat-${idx + 1}`,
            type: 'dnat_entry',
            provider: cloudProvider,
            config: {
              label: m.key,
              natGatewayKey,
              eipKey: dnatEipKey,
              backendHostKey: m.targetHostId,
              backendPrivateIp: nodes.find((h): h is EcsNode => h.id === m.targetHostId && h.kind === 'ecs')?.nics?.find((nic) => nic.switchId === n.id)?.privateIp,
              backendZoneKey: n.zoneKey,
              externalPort: m.externalPort,
              internalPort: m.internalPort,
              protocol: m.protocol,
            },
          }))
        : [],
    ),
  ];
}

export function applyTemplateChangeset(topologyGraph: ScenarioGraphDraft, changes: TemplateGraphChangeset): ScenarioGraphDraft {
  const graph = cloneGraph(topologyGraph);

  for (const change of changes) {
    switch (change.op) {
      case 'add-node':
        if (graph.nodes.some((n) => n.id === change.node.id)) throw new Error(`节点 ID 已存在：${change.node.id}`);
        graph.nodes.push(structuredClone(change.node));
        break;
      case 'update-node': {
        const index = graph.nodes.findIndex((n) => n.id === change.nodeId);
        if (index < 0) throw new Error(`节点不存在：${change.nodeId}`);
        if (change.patch.id && change.patch.id !== change.nodeId) throw new Error('不支持通过 update-node 修改节点 ID');
        if (change.patch.kind && change.patch.kind !== graph.nodes[index]!.kind) throw new Error('不支持通过 update-node 修改节点类型');
        graph.nodes[index] = { ...graph.nodes[index]!, ...structuredClone(change.patch), id: change.nodeId } as TemplateNode;
        break;
      }
      case 'remove-node': {
        const deleted = graph.nodes.find((n) => n.id === change.nodeId);
        if (!deleted) throw new Error(`节点不存在：${change.nodeId}`);
        graph.nodes = cleanupNodeReferencesAfterDeletion(graph.nodes, deleted);
        graph.edges = graph.edges.filter((e) => e.fromNodeId !== change.nodeId && e.toNodeId !== change.nodeId);
        break;
      }
      case 'add-edge':
        if (graph.edges.some((e) => e.id === change.edge.id)) throw new Error(`连线 ID 已存在：${change.edge.id}`);
        graph.edges.push(structuredClone(change.edge));
        break;
      case 'remove-edge': {
        const deleted = graph.edges.find((e) => e.id === change.edgeId);
        if (!deleted) throw new Error(`连线不存在：${change.edgeId}`);
        graph.edges = graph.edges.filter((e) => e.id !== change.edgeId);
        graph.nodes = cleanupEdgeReferencesAfterDeletion(graph.nodes, deleted);
        break;
      }
    }
  }
  return graph;
}

export function metadataFromTemplate(template: Record<string, unknown>): TemplateAuthoringMetadata {
  if (template.cloudProvider !== undefined && !SUPPORTED_CLOUD_PROVIDERS.has(String(template.cloudProvider))) {
    throw new Error('Unsupported template cloud provider');
  }
  for (const key of ['name', 'slug', 'version', 'modulePathOrRef'] as const) {
    if (typeof template[key] !== 'string' || !template[key].trim()) {
      throw new Error(`模板缺少可编辑元数据：${key}`);
    }
  }

  const topologySpec = readRecord(template.topologySpec);
  const publicEntry = readRecord(topologySpec?.publicEntry);
  const scenarioTopology = readRecord(readRecord(template.scenarioTemplateSpec)?.topology);
  const publicEntryProtocols = readPublicEntryProtocols(publicEntry?.protocols);

  return {
    name: String(template.name),
    slug: String(template.slug),
    version: String(template.version),
    modulePathOrRef: String(template.modulePathOrRef),
    cloudProvider:
      template.cloudProvider === 'tencent_cloud'
        ? 'tencent_cloud'
        : template.cloudProvider === 'openstack'
          ? 'openstack'
          : 'alibaba_cloud',
    iacType: template.iacType === 'terraform' ? 'terraform' : 'opentofu',
    ...(typeof template.description === 'string' ? { description: template.description } : {}),
    ...(typeof topologySpec?.vpcCidr === 'string' ? { primaryVpcCidr: topologySpec.vpcCidr } : {}),
    ...(Array.isArray(scenarioTopology?.secondaryVpcCidrs)
      ? { secondaryVpcCidrs: scenarioTopology.secondaryVpcCidrs.filter((c): c is string => typeof c === 'string') }
      : {}),
    ...(typeof scenarioTopology?.defaultRegion === 'string' ? { defaultRegion: scenarioTopology.defaultRegion } : {}),
    ...(typeof scenarioTopology?.defaultZoneId === 'string' ? { defaultZoneId: scenarioTopology.defaultZoneId } : {}),
    ...(publicEntryProtocols ? { publicEntryProtocols } : {}),
  };
}

export function graphFromTemplate(template: Record<string, unknown>): ScenarioGraphDraft {
  const raw = template.topologyGraph;
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { nodes?: unknown }).nodes) || !Array.isArray((raw as { edges?: unknown }).edges)) {
    throw new Error('模板没有可编辑的 topologyGraph 草稿');
  }
  return cloneGraph(raw as ScenarioGraphDraft);
}

function validateGraph(graph: ScenarioGraphDraft, metadata: TemplateAuthoringMetadata, imageOsHints: TemplateImageOsHints = {}) {
  if (!SUPPORTED_CLOUD_PROVIDERS.has(metadata.cloudProvider)) throw new Error('Unsupported template cloud provider');
  if (!metadata.modulePathOrRef.trim()) throw new Error('modulePathOrRef 不能为空');
  if (!Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
    throw new Error('topologyGraph 必须包含 nodes 和 edges 数组');
  }
  if (
    metadata.cloudProvider === 'tencent_cloud' &&
    graph.nodes.some((n) => n.kind === 'switch' && (n.nat?.dnatMappings?.length ?? 0) > 0 && !n.nat?.snatEnabled)
  ) {
    throw new Error('腾讯云公网 DNAT 入口网段必须显式开启 SNAT，当前云接口无法保证仅 DNAT 的出网隔离。');
  }

  const isOpenStack = metadata.cloudProvider === 'openstack';
  let parsedVpcCidrs: Array<{ cidr: string; parsed: ParsedIpv4CidrRange }> = [];
  if (!isOpenStack) {
    const primaryVpcCidr = metadata.primaryVpcCidr ?? metadata.vpcCidr ?? DEFAULT_ALIBABA_CLOUD_PRIMARY_VPC_CIDR;
    const secondaryVpcCidrs = metadata.secondaryVpcCidrs ?? DEFAULT_ALIBABA_CLOUD_SECONDARY_VPC_CIDRS;
    if (!Array.isArray(secondaryVpcCidrs)) throw new Error('secondaryVpcCidrs 必须是 IPv4 CIDR 数组');
    parsedVpcCidrs = [primaryVpcCidr, ...secondaryVpcCidrs].map((cidr) => {
      const parsed = parseIpv4CidrRange(cidr);
      if (!parsed) throw new Error('primaryVpcCidr 和 secondaryVpcCidrs 必须是 IPv4 CIDR');
      return { cidr, parsed };
    });
    assertNoCidrOverlaps(parsedVpcCidrs, (x) => x.cidr, (a, b) => `VPC CIDR 不能重叠：${a.cidr} 与 ${b.cidr}`);
  }

  const routers = graph.nodes.filter((n): n is RouterNode => n.kind === 'router');
  const switches = graph.nodes.filter((n): n is SwitchNode => n.kind === 'switch');
  const hosts = graph.nodes.filter((n): n is EcsNode => n.kind === 'ecs');
  const containers = graph.nodes.filter((n): n is ContainerNode => n.kind === 'container');
  if (routers.length !== 1) throw new Error('拓扑必须且只能包含一个 Router 节点');
  const router = routers[0]!;
  if (switches.length === 0 || (hosts.length === 0 && containers.length === 0)) {
    throw new Error('拓扑至少需要一个交换机和一个 ECS 或容器节点');
  }
  if (containers.length > 0 && !isOpenStack) {
    throw new Error('仅 OpenStack 工作空间支持拓扑内容器节点与混合组网');
  }

  const switchById = new Map(switches.map((n) => [n.id, n]));
  const switchByZoneKey = new Map(switches.map((n) => [n.zoneKey, n]));
  const hostById = new Map(hosts.map((n) => [n.id, n]));
  const containerById = new Map(containers.map((n) => [n.id, n]));
  const resolveContainerSwitch = (c: ContainerNode) => (c.switchId ? switchById.get(c.switchId) : undefined) ?? switchByZoneKey.get(c.zoneKey);

  const nodeIds = new Set<string>();
  const switchZoneKeys = new Set<string>();
  const nicIds = new Set<string>();
  const ipUsage = new Map<string, string>();

  for (const node of graph.nodes) {
    const nodeKind = (node as { kind?: unknown }).kind;
    if (!SUPPORTED_NODE_KINDS.has(String(nodeKind))) throw new Error(`不支持的节点类型：${String(nodeKind)}`);
    if (!node.id || nodeIds.has(node.id)) throw new Error(`节点 ID 无效或重复：${node.id || '(empty)'}`);
    nodeIds.add(node.id);
    if (!node.label?.trim()) throw new Error(`节点缺少 label：${node.id}`);
    if (node.icon !== undefined && !isTopologyNodeIconKey(node.icon)) throw new Error(`节点图标无效：${node.id}`);

    if (node.kind === 'switch') {
      if (!node.zoneKey?.trim()) throw new Error(`交换机缺少 zoneKey：${node.id}`);
      if (switchZoneKeys.has(node.zoneKey)) throw new Error(`交换机 zoneKey 重复：${node.zoneKey}`);
      switchZoneKeys.add(node.zoneKey);
      if (!parseIpv4CidrRange(node.cidr)) throw new Error(`交换机 CIDR 无效：${node.id}`);
      if (isOpenStack) {
        if (!isRfc1918Ipv4Cidr(node.cidr)) throw new Error(`交换机 CIDR 必须是合法的私有 IPv4 网段（RFC1918）：${node.id}`);
      } else if (!parsedVpcCidrs.some(({ parsed }) => isCidrWithin(node.cidr, parsed))) {
        throw new Error(`交换机 CIDR 不在主 VPC 或附加 VPC 网段内：${node.id}`);
      }
      validateRuleList(node.aclRules ?? [], 'acl', node.id, `ACL ${node.id}`, true);
    } else if (node.kind === 'ecs') {
      validateEcsNode(node, switchById, nicIds, ipUsage, imageOsHints);
    } else if (node.kind === 'container') {
      validateContainerNode(node, resolveContainerSwitch(node), ipUsage);
    }
  }

  assertNoCidrOverlaps(switches, (sw) => sw.cidr, (a, b) => `交换机 CIDR 不能重叠：${a.id} 与 ${b.id}`);
  validateSwitchDnats(switches, hostById, containerById, resolveContainerSwitch, metadata.cloudProvider);
  validateGraphEdges(graph, router, switches, hosts);

  const protocols = metadata.publicEntryProtocols ?? DEFAULT_PUBLIC_ENTRY_PROTOCOLS;
  if (protocols.length === 0) throw new Error('publicEntryProtocols 至少需要一个入口协议');
  for (const p of protocols) {
    if (typeof p.protocol !== 'string' || !p.protocol.trim() || !isPort(p.port)) {
      throw new Error('publicEntryProtocols 必须包含有效 protocol 和端口');
    }
  }
}

function validateEcsNode(
  node: EcsNode,
  switchById: Map<string, SwitchNode>,
  nicIds: Set<string>,
  ipUsage: Map<string, string>,
  imageOsHints: TemplateImageOsHints,
) {
  if (!isStrictIpv4(node.privateIp)) throw new Error(`ECS 私网 IP 无效：${node.id}`);
  if (!node.image?.trim()) throw new Error(`ECS 缺少镜像：${node.id}`);

  if (typeof node.customPassword === 'string' && node.customPassword.length > 0) {
    // Callers that resolved an image entry own the OS decision; absent entries keep the historical name heuristic.
    const assetId = typeof node.platformImageAssetId === 'string' && node.platformImageAssetId ? node.platformImageAssetId : null;
    const hasResolvedEntry = assetId !== null && Object.prototype.hasOwnProperty.call(imageOsHints, assetId);
    const resolvedAssetOs = hasResolvedEntry ? imageOsHints[assetId] : undefined;
    const windowsHint = hasResolvedEntry
      ? `${resolvedAssetOs?.osType ?? ''} ${resolvedAssetOs?.platform ?? ''}`.trim().toLowerCase().includes('windows')
      : [node.imageName, node.imageId, node.image]
          .filter((v): v is string => typeof v === 'string')
          .join(' ')
          .toLowerCase()
          .includes('windows');
    const pw = validateAliyunEcsPassword(node.customPassword, { windows: windowsHint });
    if (!pw.valid) throw new Error(`ECS 自定义密码不合法：${node.id}${pw.message ? `（${pw.message}）` : ''}`);
  }

  const nics = node.nics ?? [];
  if (nics.length === 0) throw new Error(`ECS 必须至少配置一个 NIC：${node.id}`);
  if (node.privateIp !== nics[0]!.privateIp) throw new Error(`ECS 主私网 IP 必须与第一张 NIC 一致：${node.id}`);
  if (node.dns !== undefined) validateHostDnsConfig(node.dns, nics.map((n) => n.id), `ECS ${node.id}.dns`);

  for (const [nicIndex, nic] of nics.entries()) {
    if (!nic.id?.trim() || nicIds.has(nic.id)) throw new Error(`NIC ID 无效或重复：${nic.id || '(empty)'}`);
    nicIds.add(nic.id);
    const linkedSwitch = switchById.get(nic.switchId);
    if (!linkedSwitch) throw new Error(`NIC 引用了不存在的交换机：${nic.switchId}`);
    if (!isStrictIpv4(nic.privateIp)) throw new Error(`NIC 私网 IP 无效：${nic.id}`);
    validateRuleList(nic.securityGroupRules ?? [], 'security-group', node.id, `安全组 ${node.id}/${nic.id}`, true);
    assertSwitchHostIp(nic.privateIp, linkedSwitch, ipUsage, `ECS ${node.id} 的 NIC`, false);
    if (nicIndex === 0 && node.zoneKey !== linkedSwitch.zoneKey) {
      throw new Error(`ECS 主 NIC 所在交换机与 ECS zoneKey 不一致：${node.id}`);
    }
    for (const secondaryIp of nic.secondaryIps ?? []) {
      assertSwitchHostIp(secondaryIp, linkedSwitch, ipUsage, `ECS ${node.id} 的辅助 IP`, true);
    }
  }

  for (const pg of node.portGroups ?? []) {
    if (!parseIpv4CidrRange(pg.sourceCidr) || !['tcp', 'udp', 'icmp', 'gre', 'all'].includes(pg.protocol)) {
      throw new Error(`端口组协议或来源 CIDR 无效：${node.id}/${pg.name}`);
    }
    if (!isAlibabaCloudPortRange(pg.portRange, pg.protocol)) {
      throw new Error(`端口组端口范围无效：${node.id}/${pg.name}`);
    }
  }
}

function validateContainerNode(node: ContainerNode, linkedSwitch: SwitchNode | undefined, ipUsage: Map<string, string>) {
  if (!node.image?.trim()) throw new Error(`容器节点缺少镜像：${node.id}`);
  if (!linkedSwitch) throw new Error(`容器节点引用了不存在的交换机或网段：${node.id}`);
  if (!isStrictIpv4(node.fixedIp)) throw new Error(`容器固定 IP 无效：${node.id}`);
  assertSwitchHostIp(node.fixedIp, linkedSwitch, ipUsage, `容器 ${node.id} 的固定 IP`, false, `容器 ${node.id}`);
  if (node.cpuLimit !== undefined && (!Number.isFinite(node.cpuLimit) || node.cpuLimit <= 0 || node.cpuLimit > 64)) {
    throw new Error(`容器 CPU 限额无效：${node.id}`);
  }
  if (node.memoryLimitMb !== undefined && (!Number.isInteger(node.memoryLimitMb) || node.memoryLimitMb < 32 || node.memoryLimitMb > 262144)) {
    throw new Error(`容器内存限额无效：${node.id}`);
  }
  if (node.diskQuotaGb !== undefined && (!Number.isFinite(node.diskQuotaGb) || node.diskQuotaGb <= 0 || node.diskQuotaGb > 2048)) {
    throw new Error(`容器磁盘限额无效：${node.id}`);
  }
  for (const port of node.ports ?? []) {
    if (!isPort(port.containerPort) || (port.hostPort !== undefined && !isPort(port.hostPort))) {
      throw new Error(`容器端口配置无效：${node.id}`);
    }
  }
  validateRuleList(node.securityGroupRules ?? [], 'security-group', node.id, null, false);
}

function validateSwitchDnats(
  switches: readonly SwitchNode[],
  hostById: Map<string, EcsNode>,
  containerById: Map<string, ContainerNode>,
  resolveContainerSwitch: (c: ContainerNode) => SwitchNode | undefined,
  cloudProvider: ScenarioTemplateMetadata['cloudProvider'],
) {
  const externalPorts = new Map<string, string>();
  const alibabaBackends = new Map<string, string>();
  for (const sw of switches) {
    for (const m of sw.nat?.dnatMappings ?? []) {
      const targetHost = hostById.get(m.targetHostId);
      const targetContainer = !targetHost ? containerById.get(m.targetHostId) : undefined;
      if (!targetHost && !targetContainer) throw new Error(`DNAT 引用了不存在的 ECS：${m.targetHostId}`);
      if (!isPort(m.externalPort) || !isPort(m.internalPort)) throw new Error(`DNAT 端口无效：${m.key}`);
      if (m.protocol !== 'tcp' && m.protocol !== 'udp') throw new Error(`DNAT 协议无效：${m.key}`);

      const extKey = `${m.protocol}:${m.externalPort}`;
      const existing = externalPorts.get(extKey);
      if (existing) throw new Error(`DNAT 公网协议和端口重复：${extKey}（${existing}、${m.key}）`);
      externalPorts.set(extKey, m.key);

      if (targetHost) {
        const targetNic = (targetHost.nics ?? []).find((nic) => nic.switchId === sw.id);
        if (!targetNic) throw new Error(`DNAT 目标 ECS 未连接到交换机：${m.key}`);
        if (cloudProvider === 'alibaba_cloud') {
          const backend = `${m.protocol}:${targetNic.privateIp}:${m.internalPort}`;
          const prior = alibabaBackends.get(backend);
          if (prior) throw new Error(`阿里云 DNAT 后端协议、IP 和端口重复：${backend}（${prior}、${m.key}）`);
          alibabaBackends.set(backend, m.key);
        }
      } else if (targetContainer && resolveContainerSwitch(targetContainer)?.id !== sw.id) {
        throw new Error(`DNAT 目标容器未连接到交换机：${m.key}`);
      }
    }
  }
}

function validateGraphEdges(graph: ScenarioGraphDraft, router: RouterNode, switches: readonly SwitchNode[], hosts: readonly EcsNode[]) {
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const edgeIds = new Set<string>();
  const pairs = new Set<string>();

  for (const edge of graph.edges) {
    const source = nodeById.get(edge.fromNodeId);
    const target = nodeById.get(edge.toNodeId);
    if (!source || !target) throw new Error(`连线引用了不存在的节点：${edge.id}`);
    const allowed =
      (source.kind === 'router' && target.kind === 'switch') ||
      (source.kind === 'switch' && (target.kind === 'ecs' || target.kind === 'container'));
    if (!edge.id?.trim() || edgeIds.has(edge.id)) throw new Error(`连线 ID 无效或重复：${edge.id || '(empty)'}`);
    edgeIds.add(edge.id);
    if (edge.relationType !== 'manual' || !allowed) throw new Error(`连线类型不合法：${edge.id}`);
    const pair = `${edge.fromNodeId}:${edge.toNodeId}`;
    if (pairs.has(pair)) throw new Error(`存在重复连线：${pair}`);
    pairs.add(pair);
    if (source.kind === 'switch' && target.kind === 'ecs' && !(target.nics ?? []).some((nic) => nic.switchId === source.id)) {
      throw new Error(`交换机到 ECS 连线未由目标 ECS 的 NIC 绑定支撑：${edge.id}`);
    }
  }
  for (const host of hosts) {
    for (const nic of host.nics ?? []) {
      if (!pairs.has(`${nic.switchId}:${host.id}`)) throw new Error(`ECS NIC 缺少对应的交换机连线：${host.id}/${nic.id}`);
    }
  }
  for (const sw of switches) {
    if (!pairs.has(`${router.id}:${sw.id}`)) throw new Error(`交换机缺少 Router 连线：${sw.id}`);
  }
}

function normalizePortRangeItems<T extends { portRange: string; protocol: string }>(items?: T[]): T[] {
  return (items ?? []).map((item) => ({
    ...item,
    portRange: normalizeAlibabaCloudPortRange(item.portRange, item.protocol),
  }));
}

function normalizeTopologyGraph(topologyGraph: ScenarioGraphDraft): ScenarioGraphDraft {
  const graph = cloneGraph(topologyGraph);
  return {
    ...graph,
    nodes: graph.nodes.map((node) => {
      const iconField = node.icon === undefined ? {} : { icon: normalizeTopologyNodeIcon(node.icon) ?? node.icon };
      const { icon: _ignored, ...rest } = node;
      if (node.kind === 'router') {
        return { ...rest, ...iconField, routeRole: node.routeRole ?? 'vpc', egressType: node.egressType ?? 'none', bindEip: node.bindEip ?? false } as RouterNode;
      }
      if (node.kind === 'switch') {
        return {
          ...rest,
          ...iconField,
          aclRules: normalizePortRangeItems(node.aclRules),
          nat: { snatEnabled: node.nat?.snatEnabled ?? false, dnatMappings: node.nat?.dnatMappings ?? [] },
        } as SwitchNode;
      }
      if (node.kind === 'container') {
        return {
          ...rest,
          ...iconField,
          ports: node.ports ?? [],
          env: node.env ?? {},
          privileged: Boolean(node.privileged),
          capabilitiesAdd: node.capabilitiesAdd ?? [],
          publicAccess: node.publicAccess ?? { mode: 'none' as const },
          securityGroupRules: normalizePortRangeItems(node.securityGroupRules),
        } as ContainerNode;
      }

      const imageStrategy = node.imageStrategy ?? { mode: 'fixed' as const, imageId: node.image };
      return {
        ...rest,
        ...iconField,
        privateIp: node.nics?.[0]?.privateIp?.trim() || node.privateIp,
        initScript: node.initScript ?? '',
        dnatMappings: node.dnatMappings ?? [],
        networkInterfaces: node.networkInterfaces ?? [],
        portGroups: normalizePortRangeItems(node.portGroups),
        imageStrategy: imageStrategy.mode === 'fixed' && !imageStrategy.imageId ? { ...imageStrategy, imageId: node.image } : imageStrategy,
        instanceTypeStrategy: node.instanceTypeStrategy ?? { mode: 'auto' as const },
        nics: (node.nics ?? []).map((nic) => ({
          ...nic,
          secondaryIps: nic.secondaryIps ?? [],
          securityGroupRules: normalizePortRangeItems(nic.securityGroupRules),
        })),
      } as EcsNode;
    }),
  };
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function readPublicEntryProtocols(value: unknown): Array<{ protocol: string; port: number }> | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map((protocol) => {
    const record = readRecord(protocol);
    return {
      protocol: typeof record?.protocol === 'string' ? record.protocol : '',
      port: typeof record?.port === 'number' ? record.port : Number.NaN,
    };
  });
}

function cleanupNodeReferencesAfterDeletion(nodes: TemplateNode[], deletedNode: TemplateNode) {
  return nodes
    .filter((n) => n.id !== deletedNode.id)
    .map((n) => {
      if (deletedNode.kind === 'switch' && n.kind === 'ecs') {
        return { ...n, nics: (n.nics ?? []).filter((nic) => nic.switchId !== deletedNode.id) } as TemplateNode;
      }
      if (deletedNode.kind === 'ecs' && n.kind === 'switch') {
        return {
          ...n,
          nat: {
            snatEnabled: n.nat?.snatEnabled ?? false,
            dnatMappings: (n.nat?.dnatMappings ?? []).filter((m) => m.targetHostId !== deletedNode.id),
          },
        } as TemplateNode;
      }
      return n;
    });
}

function cleanupEdgeReferencesAfterDeletion(nodes: TemplateNode[], deletedEdge: ScenarioGraphEdge) {
  const source = nodes.find((n) => n.id === deletedEdge.fromNodeId);
  const target = nodes.find((n) => n.id === deletedEdge.toNodeId);
  if (source?.kind !== 'switch' || target?.kind !== 'ecs') return nodes;
  return nodes.map((n) =>
    n.id === target.id && n.kind === 'ecs'
      ? ({ ...n, nics: (n.nics ?? []).filter((nic) => nic.switchId !== source.id) } as TemplateNode)
      : n,
  );
}

function cloneGraph(graph: ScenarioGraphDraft): ScenarioGraphDraft {
  return structuredClone({
    schemaVersion: graph.schemaVersion || '2.0.0',
    nodes: graph.nodes ?? [],
    edges: graph.edges ?? [],
    ...topologyRegionFields(graph.regions),
  });
}

function isCidrWithin(cidr: string, containingCidr: ParsedIpv4CidrRange) {
  const parsed = parseIpv4CidrRange(cidr);
  return parsed !== null && cidrRangeContains(containingCidr, parsed);
}

function cidrsOverlap(left: string, right: string) {
  const l = parseIpv4CidrRange(left);
  const r = parseIpv4CidrRange(right);
  return l !== null && r !== null && cidrRangesOverlap(l, r);
}

function assertNoCidrOverlaps<T>(items: readonly T[], getCidr: (item: T) => string, formatError: (a: T, b: T) => string) {
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      if (cidrsOverlap(getCidr(items[i]!), getCidr(items[j]!))) {
        throw new Error(formatError(items[i]!, items[j]!));
      }
    }
  }
}

function deriveOpenStackSupernetCidr(cidr: string): string {
  const parsed = parseIpv4CidrRange(cidr);
  if (!parsed) return cidr.trim();
  const targetPrefix = Math.min(parsed.prefixLength, 16);
  const network = (parsed.network & prefixLengthToIpv4Mask(targetPrefix)) >>> 0;
  return `${uint32ToIpv4(network)}/${targetPrefix}`;
}

function resolveEffectiveVpcCidrs(
  switches: SwitchNode[],
  metadata: TemplateAuthoringMetadata,
): { primaryVpcCidr: string; secondaryVpcCidrs: string[] } {
  if (metadata.cloudProvider !== 'openstack') {
    return {
      primaryVpcCidr: metadata.primaryVpcCidr ?? metadata.vpcCidr ?? DEFAULT_ALIBABA_CLOUD_PRIMARY_VPC_CIDR,
      secondaryVpcCidrs: metadata.secondaryVpcCidrs ?? DEFAULT_ALIBABA_CLOUD_SECONDARY_VPC_CIDRS,
    };
  }

  const explicitPrimary = (metadata.primaryVpcCidr ?? metadata.vpcCidr)?.trim() ?? '';
  const explicitParsed = explicitPrimary && isRfc1918Ipv4Cidr(explicitPrimary) ? parseIpv4CidrRange(explicitPrimary) : null;
  const primaryVpcCidr =
    explicitParsed !== null && (switches.length === 0 || switches.some((sw) => isCidrWithin(sw.cidr, explicitParsed)))
      ? explicitPrimary
      : switches.length > 0
        ? deriveOpenStackSupernetCidr(switches[0]!.cidr)
        : DEFAULT_ALIBABA_CLOUD_PRIMARY_VPC_CIDR;

  const secondaryVpcCidrs: string[] = [];
  for (const candidate of Array.isArray(metadata.secondaryVpcCidrs) ? metadata.secondaryVpcCidrs : []) {
    const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
    if (
      trimmed &&
      isRfc1918Ipv4Cidr(trimmed) &&
      !cidrsOverlap(trimmed, primaryVpcCidr) &&
      !secondaryVpcCidrs.some((existing) => cidrsOverlap(trimmed, existing))
    ) {
      secondaryVpcCidrs.push(trimmed);
    }
  }

  for (const sw of switches) {
    const allVpcs = [primaryVpcCidr, ...secondaryVpcCidrs];
    if (allVpcs.some((vpc) => isCidrWithin(sw.cidr, parseIpv4CidrRange(vpc)!))) continue;
    const supernet = deriveOpenStackSupernetCidr(sw.cidr);
    const chosen = allVpcs.some((vpc) => cidrsOverlap(supernet, vpc)) ? sw.cidr.trim() : supernet;
    if (!allVpcs.some((vpc) => cidrsOverlap(chosen, vpc))) secondaryVpcCidrs.push(chosen);
  }
  return { primaryVpcCidr, secondaryVpcCidrs };
}

function assertSwitchHostIp(
  ip: string,
  linkedSwitch: SwitchNode,
  ipUsage: Map<string, string>,
  subject: string,
  requireStrictFormat: boolean,
  usageLabel = subject,
) {
  const subjectSuffix = subject.endsWith('NIC') ? `${subject} 私网 IP` : subject;
  if ((requireStrictFormat && !isStrictIpv4(ip)) || !isIpv4InCidrRange(ip, linkedSwitch.cidr)) {
    throw new Error(`${subjectSuffix} 不在 ${linkedSwitch.cidr} 网段内`);
  }
  if (!isUsableHostIpv4InCidr(ip, linkedSwitch.cidr)) {
    throw new Error(`${subjectSuffix} 不能使用网段地址或广播地址`);
  }
  const key = `${linkedSwitch.id}:${ip}`;
  const existing = ipUsage.get(key);
  if (existing) {
    throw new Error(`交换机 ${linkedSwitch.id} 中存在重复 IP：${ip}（${existing}、${usageLabel}）`);
  }
  ipUsage.set(key, usageLabel);
}

const isPort = (value: number) => Number.isInteger(value) && value >= 1 && value <= 65535;

function validateRuleList(
  rules: Array<{ key: string; direction: string; protocol: string; portRange: string; sourceCidr: string; policy: string; priority?: number; destinationCidr?: string }>,
  type: 'acl' | 'security-group',
  ownerId: string,
  uniqueLabel: string | null,
  checkAlibabaPortRange: boolean,
) {
  const validDirections = type === 'acl' ? ['inbound', 'outbound'] : ['ingress', 'egress'];
  const validPolicies = type === 'acl' ? ['allow', 'drop'] : ['accept', 'drop'];
  const maxPriority = type === 'acl' ? 1000 : 100;
  const portRangeErrPrefix = type === 'acl' ? 'ACL' : '安全组';

  for (const rule of rules) {
    const label = `${ownerId}/${rule.key}`;
    if (!rule.key?.trim()) throw new Error(`规则缺少 key：${label}`);
    if (!validDirections.includes(rule.direction)) throw new Error(`规则方向无效：${label}`);
    if (!['tcp', 'udp', 'icmp', 'gre', 'all'].includes(rule.protocol)) throw new Error(`规则协议无效：${label}`);
    if (!validPolicies.includes(rule.policy)) throw new Error(`规则策略无效：${label}`);
    if (!parseIpv4CidrRange(rule.sourceCidr) || (rule.destinationCidr !== undefined && !parseIpv4CidrRange(rule.destinationCidr))) {
      throw new Error(`规则 CIDR 无效：${label}`);
    }
    const priority = rule.priority ?? 1;
    if (!Number.isInteger(priority) || priority < 1 || priority > maxPriority) {
      throw new Error(`规则优先级必须为 1–${maxPriority} 的整数：${label}`);
    }
    if (checkAlibabaPortRange && !isAlibabaCloudPortRange(rule.portRange, rule.protocol)) {
      throw new Error(`${portRangeErrPrefix} 端口范围无效：${label}`);
    }
  }
  if (uniqueLabel && new Set(rules.map((r) => r.key)).size !== rules.length) {
    throw new Error(`规则 key 重复：${uniqueLabel}`);
  }
}
