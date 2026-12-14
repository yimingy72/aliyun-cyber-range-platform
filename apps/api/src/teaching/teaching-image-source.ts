import { ConflictException } from '@nestjs/common';
import { Prisma, type CloudProvider } from '@aliyun-cyber-range/database/generated/client';

export type TeachingImageSource = { assetId: string; name: string; sourceSnapshotId: string; cloudWorkspaceId: string;
  provider: CloudProvider; cloudAccountUid: string; cloudAccountContextId: string; regionId: string; zoneId: string; imageId: string; sourceScope: string };
const physicalIdentity = ['sourceSnapshotId', 'cloudWorkspaceId', 'provider', 'cloudAccountUid', 'cloudAccountContextId', 'regionId', 'zoneId', 'imageId', 'sourceScope'] as const;
const identity = ['assetId', ...physicalIdentity] as const;
const unavailable = () => new ConflictException('所选镜像已不可用或来源发生变化，请重新选择。');
export function frozenTeachingImage(value: unknown): TeachingImageSource | null {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw unavailable();
  const source = value as TeachingImageSource;
  if (!identity.every(key => typeof source[key] === 'string' && source[key].trim()) || typeof source.name !== 'string'
    || !['alibaba_cloud','tencent_cloud','openstack'].includes(source.provider)) throw unavailable();
  return source;
}

// Authoring and publication use the current public catalog.
function eligible(workspaceId: string | Prisma.Sql) {
  return Prisma.sql`FROM "PlatformImageAsset" a
    JOIN "CloudWorkspace" w ON w.id=a."cloudWorkspaceId" AND w.provider=a.provider AND w."accountUid"=a."accountUid"
    JOIN "CloudImageSnapshot" s ON s.id=a."sourceSnapshotId" AND s."cloudWorkspaceId"=w.id AND s.provider=a.provider
      AND s."accountUid"=a."accountUid" AND s."accountScopeKey"=a."accountScopeKey" AND s."regionId"=a."regionId"
      AND s."imageId"=a."imageId" AND s.scope=a."sourceScope"
    JOIN "CloudAccountContext" c ON c."cloudWorkspaceId"=w.id AND c.provider=a.provider AND c."accountUid"=a."accountUid" AND c."regionId"=a."regionId"
    WHERE w.id=${workspaceId} AND NOT w."isReadOnly" AND w."archivedAt" IS NULL AND a.visibility='platform' AND a.enabled
      AND s."isAvailable" AND lower(s.status)='available' AND c.status='ready' AND c."zoneId"<>'' AND c."accessKeyId"<>'' AND c."accessKeySecret"<>''
      AND a."accountScopeKey"=btrim(a."accountUid") AND a."accountScopeKey"<>'' AND a."imageId"<>'' AND a."regionId"<>'' AND s.scope<>''`;
}
export async function listTeachingImages(tx: Prisma.TransactionClient, workspaceId: string, page: number, pageSize: number, search?: string | null) {
  const [result] = await tx.$queryRaw<{items:{id:string;name:string;regionId:string}[];total:number}[]>(Prisma.sql`WITH eligible AS (
    SELECT a.id, a."displayName" AS name, a."regionId" ${eligible(workspaceId)} ${search ? Prisma.sql`AND (strpos(lower(a."displayName"), lower(${search}))>0 OR strpos(lower(a."regionId"), lower(${search}))>0)` : Prisma.empty}),
    paged AS (SELECT * FROM eligible ORDER BY name,"regionId",id LIMIT ${pageSize} OFFSET ${(page-1)*pageSize})
    SELECT (SELECT count(*)::int FROM eligible) AS total, COALESCE((SELECT jsonb_agg(to_jsonb(paged) ORDER BY name,"regionId",id) FROM paged),'[]'::jsonb) AS items`);
  return { ...result, page, pageSize };
}
function sourceRows(workspaceId: string | Prisma.Sql) {
  return Prisma.sql`SELECT a.id AS "assetId", a."displayName" AS name,
    s.id AS "sourceSnapshotId", w.id AS "cloudWorkspaceId", a.provider::text AS provider, a."accountUid" AS "cloudAccountUid",
    c.id AS "cloudAccountContextId", c."regionId", c."zoneId", a."imageId", a."sourceScope" ${eligible(workspaceId)}`;
}

// Callers pass sources from a published task, after checking the learner's scope and attempt.
// Its permission to use the original image survives changes to the public catalog.
export async function availablePublishedTaskImageSources(tx: Prisma.TransactionClient, workspaceId: string | Prisma.Sql,
  sources: TeachingImageSource[], forExecution = false): Promise<Set<TeachingImageSource>> {
  if (!sources.length) return new Set();
  const snapshotIds = [...new Set(sources.map(source => source.sourceSnapshotId))];
  const assetIds = [...new Set(sources.map(source => source.assetId))];
  const bindings = await tx.$queryRaw<Pick<TeachingImageSource, typeof physicalIdentity[number]>[]>(Prisma.sql`
    SELECT s.id AS "sourceSnapshotId", w.id AS "cloudWorkspaceId", s.provider::text AS provider,
      s."accountUid" AS "cloudAccountUid", c.id AS "cloudAccountContextId", s."regionId", c."zoneId", s."imageId", s.scope AS "sourceScope"
    FROM "CloudImageSnapshot" s
    JOIN "CloudWorkspace" w ON w.id=s."cloudWorkspaceId" AND w.provider=s.provider AND w."accountUid"=s."accountUid"
    JOIN "CloudAccountContext" c ON c."cloudWorkspaceId"=w.id AND c.provider=s.provider AND c."accountUid"=s."accountUid" AND c."regionId"=s."regionId"
    WHERE w.id=${workspaceId} AND w."archivedAt" IS NULL AND NOT w."isReadOnly" AND s.id IN (${Prisma.join(snapshotIds)})
      AND s."accountScopeKey"=btrim(s."accountUid") AND s."accountScopeKey"<>'' AND s."isAvailable" AND lower(s.status)='available'
      AND c.status='ready' AND c."zoneId"<>'' AND c."accessKeyId"<>'' AND c."accessKeySecret"<>''
    ORDER BY s.id ${forExecution ? Prisma.sql`FOR SHARE OF s,w,c` : Prisma.empty}`);
  const currentAssets = await tx.$queryRaw<{id:string; enabled:boolean; sourceSnapshotId:string|null; imageId:string}[]>(Prisma.sql`
    SELECT id, enabled, "sourceSnapshotId", "imageId" FROM "PlatformImageAsset"
    WHERE "cloudWorkspaceId"=${workspaceId} AND id IN (${Prisma.join(assetIds)}) ORDER BY id
    ${forExecution ? Prisma.sql`FOR SHARE` : Prisma.empty}`);
  const snapshots = new Map(bindings.map(binding => [binding.sourceSnapshotId, binding]));
  const assets = new Map(currentAssets.map(asset => [asset.id, asset]));
  return new Set(sources.filter(source => {
    const snapshot = snapshots.get(source.sourceSnapshotId);
    const asset = assets.get(source.assetId);
    const disabledOriginal = asset && asset.sourceSnapshotId === source.sourceSnapshotId && asset.imageId === source.imageId && !asset.enabled;
    return !disabledOriginal && !!snapshot && physicalIdentity.every(key => source[key] === snapshot[key]);
  }));
}

export async function requirePublishedTaskImageSources(tx: Prisma.TransactionClient, workspaceId: string, sources: TeachingImageSource[]) {
  const usable = await availablePublishedTaskImageSources(tx, workspaceId, sources, true);
  if (sources.some(source => !usable.has(source))) throw new ConflictException('任务发布时的镜像暂不可运行，请联系老师。');
}

export async function availableTeachingImageQuestions(tx: Prisma.TransactionClient, classId: string,
  questions: {id: string; imageSource?: TeachingImageSource}[], cloudWorkspaceId?: string | null) {
  const sources = questions.flatMap(q => q.imageSource ? [q.imageSource] : []);
  if (!sources.length) return new Set<string>();
  const workspace = cloudWorkspaceId ?? Prisma.sql`(SELECT tc."cloudWorkspaceId" FROM "TeachingClass" tc WHERE tc.id=${classId} AND tc."deletedAt" IS NULL)`;
  const usable = await availablePublishedTaskImageSources(tx, workspace, sources);
  return new Set(questions.filter(q => q.imageSource && usable.has(q.imageSource)).map(q => q.id));
}

export async function requireFrozenTeachingImages(tx: Prisma.TransactionClient, workspaceId: string, sources: TeachingImageSource[]) {
  if (!sources.length) return;
  const ids = [...new Set(sources.map(source => source.assetId))];
  const rows = await tx.$queryRaw<TeachingImageSource[]>(Prisma.sql`${sourceRows(workspaceId)} AND a.id IN (${Prisma.join(ids)})
    ORDER BY a.id FOR SHARE OF a,s,w,c`);
  const current = new Map(rows.map(source => [source.assetId, source]));
  for (const source of sources) {
    const row = current.get(source.assetId);
    if (!row || identity.some(key => source[key] !== row[key])) throw unavailable();
  }
}

export async function requireTeachingImageSource(tx: Prisma.TransactionClient, workspaceId: string, source: string | TeachingImageSource): Promise<TeachingImageSource> {
  if (typeof source !== 'string') {
    const frozen = frozenTeachingImage(source);
    if (!frozen) throw unavailable();
    await requireFrozenTeachingImages(tx, workspaceId, [frozen]);
    return frozen;
  }
  const assetId = source;
  const [current] = await tx.$queryRaw<TeachingImageSource[]>(Prisma.sql`${sourceRows(workspaceId)} AND a.id=${assetId}
    FOR SHARE OF a,s,w,c`);
  if (!current) throw unavailable();
  return current;
}
