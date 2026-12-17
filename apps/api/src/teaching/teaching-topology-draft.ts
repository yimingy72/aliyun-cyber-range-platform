import { BadRequestException, ConflictException } from '@nestjs/common';
import { isIPv4 } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { readTopologyRegions } from '@aliyun-cyber-range/scenario-runtime/compiled';

type RecordValue = Record<string, unknown>;
const object = (value: unknown): RecordValue => value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
const records = (value: unknown) => Array.isArray(value) ? value.map(object) : [];
const graphNodes = (graph: RecordValue) => records(graph.nodes);

function nameAndPosition(change: RecordValue) {
  if (typeof change.label !== 'string' || !change.label.trim() || change.label.length > 160) throw new BadRequestException('请填写有效的节点名称。');
  const { x, y } = object(change.position);
  if (change.position === undefined) return { label: change.label.trim() };
  if (typeof x !== 'number' || !Number.isFinite(x) || Math.abs(x) > 100000 || typeof y !== 'number' || !Number.isFinite(y) || Math.abs(y) > 100000)
    throw new BadRequestException('节点位置无效。');
  return { label: change.label.trim(), position: { x, y } };
}

// A new host boots the question's original image. Runtime disks, passwords, public access and guest scripts are never cloned.
function additionalHost(change: RecordValue, source: RecordValue | undefined) {
  const nic = records(source?.nics)[0];
  if (typeof change.id !== 'string' || !/^host-[a-f0-9-]{36}$/i.test(change.id) || !source || source.kind !== 'ecs' || !source.platformImageAssetId
    || !nic || records(source.nics).length !== 1 || typeof nic.switchId !== 'string' || typeof change.privateIp !== 'string' || !isIPv4(change.privateIp))
    throw new BadRequestException('新增主机需要原题单网卡镜像节点及同网段的私网地址。');
  const common = Object.fromEntries(['zoneKey','image','platformImageAssetId','imageName','imageId','cpu','memory','instanceType','imageStrategy','instanceTypeStrategy']
    .filter(key => source[key] !== undefined).map(key => [key, source[key]]));
  const { privateIp, id } = change;
  return { ...common, ...nameAndPosition(change), id, kind: 'ecs', teachingSourceNodeId: source.id, role: 'application', privateIp, initScript: '', exposePublic: false,
    dnatMappings: [], networkInterfaces: [], portGroups: [], nics: [{ id: `${id}-nic`, switchId: nic.switchId, privateIp, secondaryIps: [],
      securityGroupRulesMode: 'custom', securityGroupRules: [] }] };
}

export function teachingGraphDraft(runtime: RecordValue, changes: RecordValue, permittedSources: ReadonlySet<string> = new Set()) {
  if (!Array.isArray(changes.nodes) || !Array.isArray(changes.regions) || Object.keys(changes).some(key => !['nodes','regions'].includes(key)))
    throw new BadRequestException('草稿需要节点及区域。');
  const nodes = graphNodes(runtime), original = new Map(nodes.map(node => [node.id, node]));
  const edits = records(changes.nodes), byId = new Map(edits.map(node => [node.id, node]));
  if (byId.size !== edits.length || nodes.some(node => !byId.has(node.id))) throw new ConflictException('部署节点已变化，请重新读取。');
  const regions = readTopologyRegions(changes.regions);
  if (regions.length !== changes.regions.length) throw new BadRequestException('区域的位置或样式无效。');
  const edges = [...records(runtime.edges)];
  const updated = edits.map(change => {
    const existing = original.get(change.id);
    const allowed = existing ? ['id','label','position'] : ['id','label','position','sourceNodeId','privateIp'];
    if (Object.keys(change).some(key => !allowed.includes(key))) throw new BadRequestException('节点包含不可编辑的字段。');
    if (existing) return { ...existing, ...nameAndPosition(change) };
    if (typeof change.sourceNodeId !== 'string' || !permittedSources.has(change.sourceNodeId)) throw new BadRequestException('请选择原题获准的镜像节点。');
    const host = additionalHost(change, original.get(change.sourceNodeId));
    edges.push({ id: `link-${host.id}`, fromNodeId: host.nics[0].switchId, toNodeId: host.id, relationType: 'manual' });
    return host;
  });
  return { ...runtime, regions, edges, nodes: updated };
}

export function teachingGraphFields(graph: RecordValue, runtime: RecordValue = graph) {
  const original = new Set(graphNodes(runtime).map(node => node.id));
  return { regions: readTopologyRegions(graph.regions), nodes: graphNodes(graph).map(({ id, label, position, teachingSourceNodeId, privateIp }) => ({ id, label,
    ...(position ? { position } : {}), ...(!original.has(id) ? { sourceNodeId: teachingSourceNodeId, privateIp } : {}) })) };
}

export function teachingGraphDiff(runtime: RecordValue, graph: RecordValue) {
  const before = teachingGraphFields(runtime), after = teachingGraphFields(graph, runtime);
  const current = new Map(before.nodes.map(node => [node.id, node]));
  const result = after.nodes.flatMap(node => {
    const original = current.get(node.id);
    if (!original) return [{ node: String(node.label), name: String(node.label), moved: false, added: true }];
    return isDeepStrictEqual(original, node) ? [] : [{ node: String(original.label), name: String(node.label), moved: !isDeepStrictEqual(original.position, node.position), added: false }];
  });
  return { nodes: result, regionsChanged: !isDeepStrictEqual(before.regions, after.regions) };
}

export function deployedTeachingNodes(frozen: { key: string; name: string; imageSource?: { assetId: string } }[], graph: unknown, resources: unknown) {
  const byId = new Map(frozen.flatMap(node => node.imageSource ? [[node.key, node.imageSource.assetId] as const] : []));
  const frozenKeys = new Set(frozen.map(node => node.key));
  const hosts = object(object(resources).hostIds);
  const added = graphNodes(object(graph)).flatMap(node => typeof node.id === 'string' && typeof node.label === 'string' && node.kind === 'ecs'
    && !frozenKeys.has(node.id) && typeof hosts[node.id] === 'string' && typeof node.teachingSourceNodeId === 'string' && typeof node.platformImageAssetId === 'string'
    && byId.get(node.teachingSourceNodeId) === node.platformImageAssetId ? [{ key: node.id, name: node.label }] : []);
  return [...frozen.map(({ key, name }) => ({ key, name })), ...added];
}
