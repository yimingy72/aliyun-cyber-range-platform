import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma, type RangeTemplateVersion } from '@aliyun-cyber-range/database/generated/client';
import { createHash } from 'node:crypto';
import {
  availablePublishedTaskImageSources,
  frozenTeachingImage,
  requireFrozenTeachingImages,
  requirePublishedTaskImageSources,
  requireTeachingImageSource,
  type TeachingImageSource,
} from './teaching-image-source';

type Tx = Prisma.TransactionClient;
type Node =
  | { key: string; name: string; kind?: 'vm'; imageSource: TeachingImageSource; containerImage?: undefined }
  | { key: string; name: string; kind: 'container'; containerImage: string; imageSource?: undefined };
export type TeachingTemplateSource = Pick<
  TeachingImageSource,
  'cloudWorkspaceId' | 'provider' | 'cloudAccountUid' | 'cloudAccountContextId' | 'regionId' | 'zoneId'
> & {
  templateId: string;
  versionId: string;
  name: string;
  version?: string;
  publishedAt?: string;
  versionFingerprint: string;
  nodes: Node[];
};
export type VisibleNode = { key: string; ports: number[] };
const unavailable = () => new ConflictException('编排模板或必要镜像不可用，请核对所选版本。');
const contextKeys = [
  'cloudWorkspaceId',
  'provider',
  'cloudAccountUid',
  'cloudAccountContextId',
  'regionId',
  'zoneId',
] as const;
function object(v: unknown): Record<string, any> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw unavailable();
  return v as Record<string, any>;
}
function text(v: unknown): string {
  if (typeof v !== 'string' || !v.trim()) throw unavailable();
  return v;
}
function list(v: unknown): Record<string, any>[] {
  if (!Array.isArray(v)) throw unavailable();
  return v.map(object);
}
function index(rows: Record<string, any>[], key: string) {
  const map = new Map(rows.map((row) => [text(row[key]), row]));
  if (!map.size || rows.length !== map.size) throw unavailable();
  return map;
}
export function frozenTeachingTemplate(value: unknown): TeachingTemplateSource | null {
  if (value == null) return null;
  const raw = object(value);
  for (const key of [...contextKeys, 'templateId', 'versionId', 'name', 'versionFingerprint']) text(raw[key]);
  if (!/^[a-f0-9]{64}$/.test(raw.versionFingerprint)) throw unavailable();
  const nodes = index(list(raw.nodes), 'key');
  let vmCount = 0;
  for (const node of nodes.values()) {
    text(node.name);
    if (node.kind === 'container') {
      text(node.containerImage);
      if (node.imageSource != null) throw unavailable();
      continue;
    }
    const source = frozenTeachingImage(node.imageSource);
    if (!source || contextKeys.some((key) => raw[key] !== source[key])) throw unavailable();
    vmCount++;
  }
  if (!vmCount) throw unavailable();
  return raw as TeachingTemplateSource;
}
export function checkedVisibleNodes(value: unknown, source: TeachingTemplateSource | null): VisibleNode[] {
  if (!Array.isArray(value)) throw new BadRequestException('请选择有效的可见节点。');
  const keys = new Set(source?.nodes.map((node) => node.key)),
    seen = new Set<string>();
  return value.map((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !keys.has(raw.key) || seen.has(raw.key))
      throw new BadRequestException('可见节点必须来自所选模板，且不能重复。');
    const ports = raw.ports ?? [];
    if (
      !Array.isArray(ports) ||
      ports.some((p) => !Number.isInteger(p) || p < 1 || p > 65535) ||
      new Set(ports).size !== ports.length
    )
      throw new BadRequestException('节点端口需要使用 1 至 65535 的不重复整数。');
    seen.add(raw.key);
    return { key: raw.key, ports };
  });
}
function versionFingerprint(v: RangeTemplateVersion) {
  // All JSON comes from the same PostgreSQL jsonb columns, whose object keys have stable ordering.
  return createHash('sha256')
    .update(
      JSON.stringify([
        v.modulePathOrRef,
        v.topologyGraph,
        v.topologySpec,
        v.scenarioTemplateSpec,
        v.compiledProvisionSpec,
        v.compiledSpec,
        v.variableSchema,
        v.outputSchema,
        v.defaultNetworkPolicy,
      ]),
    )
    .digest('hex');
}
function dependencies(version: RangeTemplateVersion) {
  const scenario = object(version.scenarioTemplateSpec),
    compiled = object(version.compiledProvisionSpec),
    graph = object(version.topologyGraph);
  const rawNodes = list(graph.nodes).map((n) => {
    const data = n.data ? object(n.data) : n,
      kind = n.kind ?? data.kind;
    if (!['router', 'switch', 'ecs', 'container'].includes(kind)) throw unavailable();
    return { ...data, id: n.id, label: n.label ?? data.label, kind };
  });
  const hosts = index(
    rawNodes.filter((n) => n.kind === 'ecs'),
    'id',
  );
  const containerGraphNodes = rawNodes.filter((n) => n.kind === 'container');
  const topology = index(list(object(version.topologySpec).hosts), 'key');
  const scenarioHosts = index(list(scenario.hosts), 'key');
  const compiledHosts = index(list(compiled.hosts), 'key');
  const resources = index(
    list(object(version.compiledSpec).resources).filter((r) => r.type === 'host'),
    'id',
  );
  if ([topology, scenarioHosts, compiledHosts, resources].some((map) => map.size !== hosts.size))
    throw unavailable();
  const scenarioPolicies = index(list(object(scenario.runtimePreferences).imagePolicies), 'key');
  const compiledPolicies = object(object(compiled.runtimeSelections).imagePolicies);
  const rows = [...hosts.entries()].map(([key, node]) => {
    const assetId = text(node.platformImageAssetId),
      imageId = text(node.imageId);
    const scenarioHost = object(scenarioHosts.get(key));
    const compiledHost = object(compiledHosts.get(key));
    const resource = object(object(resources.get(key)).config);
    const policies = [
      object(scenarioPolicies.get(scenarioHost.imagePolicyRef)),
      object(compiledPolicies[compiledHost.imagePolicyKey]),
    ];
    if (
      !topology.has(key) ||
      [scenarioHost, compiledHost, resource, ...policies].some(
        (h) => h.platformImageAssetId !== assetId || h.imageId !== imageId,
      ) ||
      policies.some((p) => p.mode !== 'fixed') ||
      [node, resource].some((h) => h.imageStrategy?.mode !== 'fixed' || h.imageStrategy.imageId !== imageId)
    )
      throw unavailable();
    return { key, name: text(node.label), assetId, imageId };
  });
  let containerRows: { key: string; name: string; containerImage: string }[] = [];
  if (containerGraphNodes.length > 0) {
    const containers = index(containerGraphNodes, 'id');
    const scenarioContainers = index(list(scenario.containers), 'key');
    const compiledContainers = index(list(compiled.containers), 'key');
    const rawTopologyContainers = object(version.topologySpec).containers;
    const topologyContainers =
      rawTopologyContainers !== undefined ? index(list(rawTopologyContainers), 'key') : null;
    if (
      scenarioContainers.size !== containers.size ||
      compiledContainers.size !== containers.size ||
      (topologyContainers && topologyContainers.size !== containers.size)
    )
      throw unavailable();
    containerRows = [...containers.entries()].map(([key, node]) => {
      const containerImage = text(node.image);
      const scenarioContainer = object(scenarioContainers.get(key));
      const compiledContainer = object(compiledContainers.get(key));
      if (
        hosts.has(key) ||
        scenarioContainer.image !== containerImage ||
        compiledContainer.image !== containerImage ||
        (topologyContainers && object(topologyContainers.get(key)).image !== containerImage)
      )
        throw unavailable();
      return { key, name: text(node.label), containerImage };
    });
  }
  const geo = object(scenario.topology),
    provider = object(scenario.metadata).cloudProvider;
  if (provider !== object(compiled.identity).cloudProvider) throw unavailable();
  return { rows, containerRows, regionId: geo.defaultRegion, zoneId: geo.defaultZoneId, provider };
}
function verifiedNodes(
  { rows, containerRows, regionId, zoneId, provider }: ReturnType<typeof dependencies>,
  byAsset: Map<string, TeachingImageSource>,
): Node[] {
  const vmNodes = rows.map(({ key, name, assetId, imageId }) => {
    const imageSource = byAsset.get(assetId);
    if (
      !imageSource ||
      imageSource.imageId !== imageId ||
      imageSource.provider !== provider ||
      (regionId && regionId !== imageSource.regionId) ||
      (zoneId && zoneId !== imageSource.zoneId)
    )
      throw unavailable();
    return { key, name, imageSource };
  });
  const first = vmNodes[0].imageSource;
  if (vmNodes.some((n) => contextKeys.some((k) => n.imageSource[k] !== first[k]))) throw unavailable();
  const containerNodes: Node[] = containerRows.map(({ key, name, containerImage }) => ({
    key,
    name,
    kind: 'container',
    containerImage,
  }));
  return [...vmNodes, ...containerNodes];
}
function publicRoot(workspaceId: string, versionId: string) {
  return Prisma.sql`FROM "RangeTemplate" t JOIN "RangeTemplateVersion" v ON v.id=t."currentPublishedVersionId" AND v."templateId"=t.id AND v."cloudWorkspaceId"=t."cloudWorkspaceId"
    WHERE t."cloudWorkspaceId"=${workspaceId} AND t.visibility='platform' AND v.status='published' AND v.id=${versionId}`;
}
export async function requireTeachingTemplateSource(
  tx: Tx,
  workspaceId: string,
  selection: string | TeachingTemplateSource,
  templateId?: string,
): Promise<TeachingTemplateSource> {
  const frozen = typeof selection === 'string' ? null : frozenTeachingTemplate(selection);
  const versionId = typeof selection === 'string' ? selection : selection.versionId;
  const [root] = await tx.$queryRaw<{ id: string; name: string; provider: string }[]>(
    Prisma.sql`SELECT t.id,t.name,t."cloudProvider"::text AS provider ${publicRoot(workspaceId, versionId)} FOR SHARE OF t,v`,
  );
  if (
    !root ||
    (templateId && templateId !== root.id) ||
    (frozen && (root.id !== frozen.templateId || frozen.cloudWorkspaceId !== workspaceId))
  )
    throw unavailable();
  const version = await tx.rangeTemplateVersion.findFirstOrThrow({
    where: { id: versionId, templateId: root.id, cloudWorkspaceId: workspaceId },
  });
  const fingerprint = versionFingerprint(version);
  const { rows, containerRows, regionId, zoneId, provider } = dependencies(version);
  if (provider !== root.provider || (frozen && frozen.versionFingerprint !== fingerprint)) throw unavailable();
  const byAsset = new Map<string, TeachingImageSource>();
  if (frozen) {
    const frozenImageSources = frozen.nodes.flatMap((n) => (n.imageSource ? [n.imageSource] : []));
    await requireFrozenTeachingImages(tx, workspaceId, frozenImageSources);
    for (const imageSource of frozenImageSources) byAsset.set(imageSource.assetId, imageSource);
  } else
    for (const asset of [...new Set(rows.map((r) => r.assetId))].sort())
      byAsset.set(asset, await requireTeachingImageSource(tx, workspaceId, asset));
  const nodes = verifiedNodes({ rows, containerRows, regionId, zoneId, provider }, byAsset);
  const first = nodes.find((n) => n.imageSource)?.imageSource;
  if (!first) throw unavailable();
  if (
    frozen &&
    (nodes.length !== frozen.nodes.length ||
      nodes.some((n, i) => {
        const expected = frozen.nodes[i];
        if (n.key !== expected.key) return true;
        if (n.kind === 'container') {
          return expected.kind !== 'container' || n.containerImage !== expected.containerImage;
        }
        return expected.kind === 'container' || n.imageSource.assetId !== expected.imageSource?.assetId;
      }))
  )
    throw unavailable();
  return {
    cloudWorkspaceId: workspaceId,
    provider: first.provider,
    cloudAccountUid: first.cloudAccountUid,
    cloudAccountContextId: first.cloudAccountContextId,
    regionId: first.regionId,
    zoneId: first.zoneId,
    templateId: root.id,
    versionId,
    version: version.version,
    ...(version.publishedAt ? { publishedAt: version.publishedAt.toISOString() } : {}),
    name: frozen?.name ?? root.name,
    versionFingerprint: fingerprint,
    nodes,
  };
}
function checkFrozenVersion(version: RangeTemplateVersion | null, frozen: TeachingTemplateSource) {
  if (
    !version ||
    version.id !== frozen.versionId ||
    version.cloudWorkspaceId !== frozen.cloudWorkspaceId ||
    version.templateId !== frozen.templateId ||
    versionFingerprint(version) !== frozen.versionFingerprint
  )
    throw unavailable();
  const { rows, containerRows } = dependencies(version);
  const expectedLength = rows.length + containerRows.length;
  if (
    expectedLength !== frozen.nodes.length ||
    rows.some((r, i) => {
      const node = frozen.nodes[i];
      return (
        node.kind === 'container' ||
        r.key !== node.key ||
        r.name !== node.name ||
        r.assetId !== node.imageSource?.assetId ||
        r.imageId !== node.imageSource?.imageId
      );
    }) ||
    containerRows.some((c, i) => {
      const node = frozen.nodes[rows.length + i];
      return (
        node.kind !== 'container' ||
        c.key !== node.key ||
        c.name !== node.name ||
        c.containerImage !== node.containerImage
      );
    })
  )
    throw unavailable();
  return version;
}
export async function requireFrozenTeachingTemplates(
  tx: Tx,
  workspaceId: string,
  sources: TeachingTemplateSource[],
) {
  if (!sources.length) return;
  const ids = [...new Set(sources.map((source) => source.versionId))].sort();
  const versions = await tx.$queryRaw<(RangeTemplateVersion & { templateProvider: string })[]>(Prisma.sql`
    SELECT v.*, t."cloudProvider"::text AS "templateProvider" FROM "RangeTemplateVersion" v
    JOIN "RangeTemplate" t ON t.id=v."templateId" AND t."cloudWorkspaceId"=v."cloudWorkspaceId" AND t."currentPublishedVersionId"=v.id
    WHERE v."cloudWorkspaceId"=${workspaceId} AND v.id IN (${Prisma.join(ids)}) AND v.status='published' AND t.visibility='platform'
    ORDER BY v.id FOR SHARE OF t,v`);
  const byId = new Map(versions.map((version) => [version.id, version]));
  for (const source of sources) {
    const version = byId.get(source.versionId);
    if (!version || version.templateProvider !== source.provider) throw unavailable();
    checkFrozenVersion(version, source);
  }
  await requireFrozenTeachingImages(
    tx,
    workspaceId,
    sources.flatMap((source) => source.nodes.flatMap((node) => (node.imageSource ? [node.imageSource] : []))),
  );
}

export async function availablePublishedTemplateQuestions(
  tx: Tx,
  classId: string,
  questions: { id: string; templateSource?: TeachingTemplateSource }[],
  cloudWorkspaceId?: string | null,
) {
  const scoped = questions.flatMap((q) => (q.templateSource ? [{ id: q.id, source: q.templateSource }] : []));
  const available = new Set<string>();
  if (!scoped.length) return available;
  let workspaceId = cloudWorkspaceId;
  if (!workspaceId) {
    const target = await tx.teachingClass.findFirst({
      where: { id: classId, deletedAt: null },
      select: { cloudWorkspaceId: true },
    });
    workspaceId = target?.cloudWorkspaceId ?? null;
  }
  if (!workspaceId) return available;
  const versions = await tx.rangeTemplateVersion.findMany({
    where: {
      cloudWorkspaceId: workspaceId,
      id: { in: [...new Set(scoped.map((q) => q.source.versionId))] },
      status: { in: ['published', 'archived'] },
    },
  });
  const byId = new Map(versions.map((v) => [v.id, v]));
  const valid = await availablePublishedTaskImageSources(
    tx,
    workspaceId,
    scoped.flatMap((q) => q.source.nodes.flatMap((n) => (n.imageSource ? [n.imageSource] : []))),
  );
  for (const { id, source } of scoped) {
    if (!source.nodes.every((n) => !n.imageSource || valid.has(n.imageSource))) continue;
    try {
      checkFrozenVersion(byId.get(source.versionId) ?? null, source);
      available.add(id);
    } catch (e) {
      if (!(e instanceof ConflictException)) throw e;
    }
  }
  return available;
}

// Only pass the server-owned snapshot from a published task after checking its participant and active attempt.
export async function requirePublishedTaskTemplateSource(
  tx: Tx,
  workspaceId: string,
  source: TeachingTemplateSource,
): Promise<RangeTemplateVersion> {
  const frozen = frozenTeachingTemplate(source);
  if (!frozen || frozen.cloudWorkspaceId !== workspaceId) throw unavailable();
  const [version] = await tx.$queryRaw<RangeTemplateVersion[]>(
    Prisma.sql`SELECT v.* FROM "RangeTemplateVersion" v WHERE v.id=${frozen.versionId} AND v."templateId"=${frozen.templateId} AND v."cloudWorkspaceId"=${workspaceId} AND v.status IN ('published','archived') FOR SHARE OF v`,
  );
  checkFrozenVersion(version, frozen);
  await requirePublishedTaskImageSources(
    tx,
    workspaceId,
    frozen.nodes.flatMap((n) => (n.imageSource ? [n.imageSource] : [])),
  );
  return version;
}
export function teacherTemplate(source: TeachingTemplateSource) {
  return {
    id: source.templateId,
    versionId: source.versionId,
    version: source.version,
    publishedAt: source.publishedAt ?? null,
    name: source.name,
    nodeCount: source.nodes.length,
    nodes: source.nodes.map(({ key, name, kind }) => ({ key, name, ...(kind ? { kind } : {}) })),
  };
}
// For candidate browsing the directory must still advertise the asset. The shared physical checker
// verifies its current snapshot and execution binding without locking the catalog while counting matches.
async function publicCandidateImages(tx: Tx, workspaceId: string, ids: string[]) {
  const sources = new Map<string, TeachingImageSource>();
  if (!ids.length) return sources;
  const assets = await tx.platformImageAsset.findMany({
    where: {
      cloudWorkspaceId: workspaceId,
      id: { in: ids },
      visibility: 'platform',
      enabled: true,
      sourceSnapshotId: { not: null },
    },
    select: {
      id: true,
      sourceSnapshotId: true,
      provider: true,
      accountUid: true,
      accountScopeKey: true,
      regionId: true,
      sourceScope: true,
      imageId: true,
      displayName: true,
    },
  });
  const contexts = await tx.cloudAccountContext.findMany({
    where: {
      cloudWorkspaceId: workspaceId,
      status: 'ready',
      regionId: { in: [...new Set(assets.map((a) => a.regionId))] },
    },
    select: { id: true, provider: true, accountUid: true, regionId: true, zoneId: true },
  });
  const contextKey = (provider: string, account: string, region: string) =>
    JSON.stringify([provider, account, region]);
  const byContext = new Map(contexts.map((c) => [contextKey(c.provider, c.accountUid, c.regionId), c]));
  const candidates = assets.flatMap((a) => {
    if (
      !a.sourceSnapshotId ||
      !a.accountUid ||
      a.accountScopeKey !== a.accountUid.trim() ||
      !a.imageId ||
      !a.sourceScope
    )
      return [];
    const context = byContext.get(contextKey(a.provider, a.accountUid, a.regionId));
    if (!context) return [];
    return [
      {
        assetId: a.id,
        name: a.displayName,
        sourceSnapshotId: a.sourceSnapshotId,
        cloudWorkspaceId: workspaceId,
        provider: a.provider,
        cloudAccountUid: a.accountUid,
        cloudAccountContextId: context.id,
        regionId: a.regionId,
        zoneId: context.zoneId,
        imageId: a.imageId,
        sourceScope: a.sourceScope,
      },
    ];
  });
  for (const source of await availablePublishedTaskImageSources(tx, workspaceId, candidates))
    sources.set(source.assetId, source);
  return sources;
}

export async function listTeachingTemplates(
  tx: Tx,
  workspaceId: string,
  page: number,
  pageSize: number,
  search?: string | null,
) {
  const items: {
    id: string;
    versionId: string;
    version: string;
    publishedAt: string | null;
    name: string;
    nodeCount: number;
  }[] = [];
  let total = 0,
    cursor = '';
  do {
    const roots = await tx.rangeTemplate.findMany({
      where: {
        cloudWorkspaceId: workspaceId,
        visibility: 'platform',
        currentPublishedVersionId: { not: null },
        ...(cursor ? { id: { gt: cursor } } : {}),
        ...(search ? { name: { contains: search, mode: 'insensitive' } } : {}),
      },
      select: { id: true, name: true, cloudProvider: true, currentPublishedVersion: true },
      orderBy: { id: 'asc' },
      take: 32,
    });
    const candidates = roots.flatMap((root) => {
      const version = root.currentPublishedVersion;
      if (
        !version ||
        version.templateId !== root.id ||
        version.cloudWorkspaceId !== workspaceId ||
        version.status !== 'published'
      )
        return [];
      try {
        const facts = dependencies(version);
        return facts.provider === root.cloudProvider ? [{ root, version, facts }] : [];
      } catch (e) {
        if (e instanceof ConflictException) return [];
        throw e;
      }
    });
    const ids = [...new Set(candidates.flatMap((c) => c.facts.rows.map((r) => r.assetId)))];
    const images = await publicCandidateImages(tx, workspaceId, ids);
    for (const { root, version, facts } of candidates) {
      try {
        verifiedNodes(facts, images);
      } catch (e) {
        if (e instanceof ConflictException) continue;
        throw e;
      }
      if (total >= (page - 1) * pageSize && items.length < pageSize)
        items.push({
          id: root.id,
          versionId: version.id,
          version: version.version,
          name: root.name,
          publishedAt: version.publishedAt?.toISOString() ?? null,
          nodeCount: facts.rows.length + facts.containerRows.length,
        });
      total++;
    }
    cursor = roots.length === 32 ? roots[roots.length - 1].id : '';
  } while (cursor);
  return { items, total, page, pageSize };
}
