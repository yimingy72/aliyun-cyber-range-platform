import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { SessionUserProfile } from '../auth/admin-auth.types';
import { updateBillingLedgerResourceQuery } from '../database/admin-queries';
import { listPlatformImageAssetsQuery, type AdminTransactionsService } from '../database/admin-transactions.service';
import type { PrismaService } from '../database/prisma.service';
import type {
  CloudImageScope,
  CloudImageSnapshotRecord,
  PackedImageArtifactRecord,
  PlatformImageAssetRecord,
  RangeInstanceRecord,
  RangeTemplateRecord,
  RangeTemplateVersionRecord,
  UpsertImageSnapshotInput,
} from './admin-record.types';
import type { CloudAccountContextCredentials } from './cloud-account-contexts.service';
import { OpenStackRequestError } from './openstack-client';
import {
  classifyOpenStackImageScope,
  createOpenStackImageClient,
  extractOpenStackProjectId,
  isOpenStackImageActiveStatus,
  mapOpenStackImageToSnapshot,
  parseOpenStackBlockDeviceMapping,
  sanitizeOpenStackErrorMessage,
} from './openstack-image-helpers';
import type { OpenStackClientConfig, OpenStackImage } from './openstack-types';

const PENDING_OPENSTACK_SNAPSHOTS_MARKER = '::pending-cinder-snaps=';

export function stripPendingOpenStackSnapshotsMarker(name: string): string {
  const index = name.indexOf(PENDING_OPENSTACK_SNAPSHOTS_MARKER);
  return index >= 0 ? name.slice(0, index) : name;
}

export function encodePendingOpenStackSnapshotsName(baseName: string, snapshotIds: readonly string[]): string {
  const clean = stripPendingOpenStackSnapshotsMarker(baseName);
  return snapshotIds.length > 0 ? `${clean}${PENDING_OPENSTACK_SNAPSHOTS_MARKER}${snapshotIds.join(',')}` : clean;
}

export function parsePendingOpenStackSnapshotsName(name: string | null | undefined): string[] {
  if (!name) return [];
  const index = name.indexOf(PENDING_OPENSTACK_SNAPSHOTS_MARKER);
  return index < 0 ? [] : name.slice(index + PENDING_OPENSTACK_SNAPSHOTS_MARKER.length).split(',').map((id) => id.trim()).filter(Boolean);
}

export function buildAliyunSnapshotStatus(image: { Status?: string; Progress?: string }): string | null {
  const status = image.Status?.trim();
  const progress = image.Progress?.trim();
  if (!status) return null;
  return progress && progress !== '100%' && status !== 'Available' ? `${status} ${progress}` : status;
}

export function toOpenStackClientConfigFromCredentials(
  context: Pick<CloudAccountContextCredentials, 'providerConfig' | 'accessKeyId' | 'accessKeySecret' | 'regionId'>,
  regionId: string,
): OpenStackClientConfig {
  return { ...context.providerConfig!, accessKeyId: context.accessKeyId, accessKeySecret: context.accessKeySecret, regionId };
}

export function isCloudImageRecordInScope(
  record: { provider: string; accountUid: string | null; regionId: string },
  accountContext: { provider: string; accountUid: string | null; defaultRegion: string },
): boolean {
  return (
    record.provider === accountContext.provider &&
    record.accountUid === accountContext.accountUid &&
    Boolean(accountContext.accountUid || record.regionId === accountContext.defaultRegion)
  );
}

export function topologyRegion(spec?: Record<string, unknown> | null): string | undefined {
  const topology = spec?.topology as { defaultRegion?: unknown } | undefined;
  return typeof topology?.defaultRegion === 'string' ? topology.defaultRegion : undefined;
}

export function containsImageReference(value: unknown, platformImageAssetIds: ReadonlySet<string>, imageIds: ReadonlySet<string>): boolean {
  const seen = new WeakSet<object>();
  const visit = (current: unknown): boolean => {
    if (typeof current === 'string') return platformImageAssetIds.has(current) || imageIds.has(current);
    if (!current || typeof current !== 'object' || seen.has(current)) return false;
    seen.add(current);
    return Array.isArray(current) ? current.some(visit) : Object.values(current).some(visit);
  };
  return visit(value);
}

function resolveTemplateVersion(
  prisma: PrismaService,
  inline: RangeTemplateVersionRecord | null | undefined,
  versionId: string | null | undefined,
): Promise<RangeTemplateVersionRecord | null> {
  if (inline) return Promise.resolve(inline);
  if (!versionId) return Promise.resolve(null);
  return prisma.rangeTemplateVersion.findUnique({ where: { id: versionId } }) as unknown as Promise<RangeTemplateVersionRecord | null>;
}

export async function assertPlatformAssetNotReferencedByPublishedTemplates(prisma: PrismaService, asset: PlatformImageAssetRecord): Promise<void> {
  const templates = (await prisma.rangeTemplate.findMany({
    include: { currentDraftVersion: true, currentPublishedVersion: true },
    orderBy: { createdAt: 'desc' },
  })) as unknown as RangeTemplateRecord[];
  const publishedSnapshots = await Promise.all(
    templates
      .filter((t) => t.visibility === 'platform' && Boolean(t.currentPublishedVersionId))
      .map(async (template) => ({ template, snapshot: await resolveTemplateVersion(prisma, template.currentPublishedVersion, template.currentPublishedVersionId) })),
  );
  const assetIds = new Set([asset.id]);
  const imageIds = new Set([asset.imageId]);
  const referencing = publishedSnapshots
    .filter(({ snapshot }) => {
      const region = topologyRegion(snapshot?.scenarioTemplateSpec) ?? topologyRegion(snapshot?.compiledProvisionSpec);
      return containsImageReference(snapshot, assetIds, region && region !== asset.regionId ? new Set() : imageIds);
    })
    .map(({ template }) => template);
  if (!referencing.length) return;
  const names = referencing.slice(0, 3).map((t) => `“${t.name?.trim() || t.slug}”`).join('、');
  const suffix = referencing.length > 3 ? `等 ${referencing.length} 个拓扑` : '';
  throw new ConflictException(`镜像仍被已发布拓扑${names}${suffix}引用，请先将相关拓扑回退为私有并替换镜像。`);
}

export async function assertCustomSnapshotNotInUse(
  prisma: PrismaService,
  adminTx: AdminTransactionsService,
  snapshot: CloudImageSnapshotRecord,
  currentUser?: SessionUserProfile,
): Promise<void> {
  await adminTx.guardCloudImageRemoval(snapshot, false);
  const assets = await listPlatformImageAssetsQuery(prisma, {
    provider: snapshot.provider, accountUid: snapshot.accountUid, regionId: snapshot.regionId, sourceSnapshotId: snapshot.id,
  });
  const assetIds = new Set(assets.map((a) => a.id));
  const imageIds = new Set([snapshot.imageId]);

  const instances = (await prisma.rangeInstance.findMany({ orderBy: { createdAt: 'desc' } })) as unknown as RangeInstanceRecord[];
  const sourceVersions = await Promise.all(
    instances.map((inst) =>
      inst.status !== 'destroyed' && !inst.singleInstanceConfig && !inst.runtimeScenarioTemplateSpec && !inst.runtimeCompiledProvisionSpec && inst.sourceTemplateVersionId
        ? resolveTemplateVersion(prisma, null, inst.sourceTemplateVersionId)
        : null,
    ),
  );
  const instanceBasis = new Map<string, string[]>();
  const referencingInstances = instances.filter((inst, idx) => {
    if (inst.status === 'destroyed') return false;
    const cfg = inst.singleInstanceConfig;
    const region =
      cfg?.regionId ?? inst.resourceSummary?.executionContext?.regionId ??
      topologyRegion(inst.runtimeScenarioTemplateSpec) ?? topologyRegion(inst.runtimeCompiledProvisionSpec) ??
      topologyRegion(sourceVersions[idx]?.scenarioTemplateSpec);
    const scopedIds = region && region !== snapshot.regionId ? new Set<string>() : imageIds;
    const runtimeReferenced =
      containsImageReference(inst.runtimeScenarioTemplateSpec, assetIds, scopedIds) ||
      containsImageReference(inst.runtimeCompiledProvisionSpec, assetIds, scopedIds);
    const draftReferenced =
      containsImageReference(inst.draftScenarioTemplateSpec, assetIds, scopedIds) ||
      containsImageReference(inst.draftCompiledProvisionSpec, assetIds, scopedIds);
    const basis = [
      ...((cfg?.platformImageAssetId && assetIds.has(cfg.platformImageAssetId)) || (cfg?.imageId && scopedIds.has(cfg.imageId)) ? ['single-instance'] : []),
      ...(runtimeReferenced ? ['runtime'] : []),
      ...(draftReferenced ? ['draft'] : []),
      ...(containsImageReference(inst.resourceSummary, assetIds, scopedIds) ? ['resource-summary'] : []),
      ...(containsImageReference(sourceVersions[idx], assetIds, scopedIds) ? ['unfrozen-source-version'] : []),
    ];
    if (basis.length) instanceBasis.set(inst.id, basis);
    return basis.length > 0;
  });

  const templates = (await prisma.rangeTemplate.findMany({
    include: { currentDraftVersion: true, currentPublishedVersion: true },
    orderBy: { createdAt: 'desc' },
  })) as unknown as RangeTemplateRecord[];
  const referencingTemplates: typeof templates = [];
  const templateBasis = new Map<string, string[]>();
  for (const template of templates) {
    const [draft, published] = await Promise.all([
      resolveTemplateVersion(prisma, template.currentDraftVersion, template.currentDraftVersionId),
      resolveTemplateVersion(prisma, template.currentPublishedVersion, template.currentPublishedVersionId),
    ]);
    const consumedVersions = [{
      version: draft ?? published,
      basis: draft ? 'current-draft' : published ? (template.visibility === 'platform' ? 'current-publication' : 'published-fallback') : 'legacy-current',
    }];
    if (template.visibility === 'platform' && published && draft) consumedVersions.push({ version: published, basis: 'current-publication' });
    const basis = consumedVersions
      .filter(({ version }) => {
        const region =
          topologyRegion(version?.scenarioTemplateSpec ?? template.scenarioTemplateSpec)
          ?? topologyRegion(version?.compiledProvisionSpec ?? template.compiledProvisionSpec);
        const scopedIds = region && region !== snapshot.regionId ? new Set<string>() : imageIds;
        return [
          version?.topologySpec ?? template.topologySpec, version?.topologyGraph ?? template.topologyGraph,
          version?.scenarioTemplateSpec ?? template.scenarioTemplateSpec, version?.compiledProvisionSpec ?? template.compiledProvisionSpec,
          version?.compiledSpec ?? template.compiledSpec,
        ].some((v) => containsImageReference(v, assetIds, scopedIds));
      })
      .map((x) => x.basis);
    if (basis.length) {
      referencingTemplates.push(template);
      templateBasis.set(template.id, basis);
    }
  }

  if (!referencingInstances.length && !referencingTemplates.length) return;
  const references = [...referencingInstances.slice(0, 3).map((i) => `实例“${i.name}”`), ...referencingTemplates.slice(0, 3).map((t) => `模板“${t.name}”`)];
  const omitted = referencingInstances.length + referencingTemplates.length - references.length;
  const suffix = omitted > 0 ? ` 等 ${omitted + references.length} 个引用` : '';
  const remedies = [
    ...(referencingTemplates.length ? ['请在相关模板中替换镜像并检测保存；若已发布版本仍引用，还需重新发布或回退为私有。'] : []),
    ...(referencingInstances.length ? ['请替换相关实例运行或草稿中的镜像并应用变更，或销毁相关实例。'] : []),
  ];
  throw new BadRequestException({
    statusCode: 400, error: 'Bad Request',
    message: `镜像仍被${references.join('、')}${suffix}引用。${remedies.join('')}完成后再删除云端自定义镜像。`,
    ...(currentUser?.role === 'admin' ? {
      references: [
        ...referencingInstances.map((i) => ({ kind: 'instance', id: i.id, name: i.name, ownerId: i.ownerUserId, basis: instanceBasis.get(i.id) })),
        ...referencingTemplates.map((t) => ({ kind: 'template', id: t.id, name: t.name, ownerId: t.ownerUserId, basis: templateBasis.get(t.id) })),
      ],
    } : {}),
  });
}

export async function releaseMatchedImageBillingLedger(
  prisma: PrismaService,
  predicate: (row: {
    id: string; cloudProvider: string; cloudAccountUid: string | null; regionId: string;
    cloudWorkspaceId: string | null; cloudResourceType: string; cloudResourceId: string;
    releasedAt: Date | null; tagsSnapshot: unknown;
  }) => boolean,
): Promise<void> {
  const rows = await prisma.billingLedgerResource.findMany({ orderBy: { createdAt: 'desc' } });
  const now = new Date();
  await Promise.all(
    rows.filter((row) => row.releasedAt === null && predicate(row)).map((row) => updateBillingLedgerResourceQuery(prisma, row.id, { releasedAt: now })),
  );
}

export async function listOpenStackRegionSnapshots(
  accountContext: Parameters<typeof createOpenStackImageClient>[0] & Parameters<typeof extractOpenStackProjectId>[0] & { defaultRegion: string },
  scope: CloudImageScope,
  lastSyncedAt: Date,
): Promise<UpsertImageSnapshotInput[]> {
  const client = createOpenStackImageClient(accountContext, accountContext.defaultRegion);
  const primaryImages = await client.listImages({ status: 'active' }, accountContext.defaultRegion);
  const communityImages = scope === 'public'
    ? await client.listImages({ status: 'active', visibility: 'community' }, accountContext.defaultRegion).catch(() => [] as OpenStackImage[])
    : [];
  const projectId = extractOpenStackProjectId(accountContext);
  const snapshots: UpsertImageSnapshotInput[] = [];
  const seen = new Set<string>();
  const append = (images: OpenStackImage[], strict: boolean) => {
    for (const image of images) {
      if (!image.id?.trim()) {
        if (strict) throw new BadGatewayException('OpenStack Glance 镜像缺少有效 ID。');
        continue;
      }
      if (seen.has(image.id)) {
        if (strict) throw new BadGatewayException('OpenStack Glance 镜像列表存在重复 ID。');
        continue;
      }
      seen.add(image.id);
      if (isOpenStackImageActiveStatus(image.status) && classifyOpenStackImageScope(image, projectId) === scope) {
        snapshots.push(mapOpenStackImageToSnapshot(image, lastSyncedAt));
      }
    }
  };
  append(primaryImages, true);
  append(communityImages, false);
  return snapshots;
}

export async function collectOpenStackAssociatedSnapshotIds(
  prisma: PrismaService,
  pendingDeletions: ReadonlyMap<string, string[]>,
  pendingKey: string,
  snapshot: CloudImageSnapshotRecord,
  glanceImage: OpenStackImage | null,
): Promise<string[]> {
  const ids = new Set<string>([
    ...(pendingDeletions.get(pendingKey) ?? []),
    ...parsePendingOpenStackSnapshotsName(snapshot.sourceImageName),
    ...(glanceImage ? parseOpenStackBlockDeviceMapping(glanceImage).snapshotIds : []),
  ]);
  const expectedWorkspaceId = snapshot.cloudWorkspaceId ?? 'legacy-unbound';
  const artifacts = (await prisma.packedImageArtifact.findMany({
    where: { sourceSnapshotId: snapshot.id },
    orderBy: { createdAt: 'desc' },
  })) as unknown as PackedImageArtifactRecord[];
  for (const artifact of artifacts) {
    if (
      (artifact.cloudProvider ?? 'alibaba_cloud') === 'openstack' &&
      (artifact.cloudWorkspaceId ?? 'legacy-unbound') === expectedWorkspaceId &&
      artifact.imageId === snapshot.imageId && artifact.regionId === snapshot.regionId && artifact.cloudAccountUid === snapshot.accountUid
    ) {
      for (const sid of artifact.backingSnapshotIds) if (sid.trim()) ids.add(sid.trim());
    }
  }
  return [...ids];
}

export async function deleteOpenStackAssociatedSnapshots(input: {
  accountContext: Parameters<typeof createOpenStackImageClient>[0];
  adminTx: AdminTransactionsService;
  pendingDeletions: Map<string, string[]>;
  pendingKey: string;
  snapshot: CloudImageSnapshotRecord;
  originalSourceImageName: string;
  snapshotIds: string[];
}): Promise<void> {
  const { accountContext, adminTx, pendingDeletions, pendingKey, snapshot, originalSourceImageName, snapshotIds } = input;
  const client = createOpenStackImageClient(accountContext, snapshot.regionId);
  const remaining = [...snapshotIds];
  while (remaining.length > 0) {
    await client.deleteSnapshot(remaining[0], { regionId: snapshot.regionId, ignoreNotFound: true });
    remaining.shift();
    if (remaining.length > 0) {
      pendingDeletions.set(pendingKey, [...remaining]);
      await adminTx.upsertImageSnapshots({
        provider: 'openstack', accountUid: snapshot.accountUid, regionId: snapshot.regionId, scope: snapshot.scope,
        snapshots: [{
          imageId: snapshot.imageId, sourceImageName: encodePendingOpenStackSnapshotsName(originalSourceImageName, remaining),
          osType: snapshot.osType, platform: snapshot.platform, architecture: snapshot.architecture,
          minimumSystemDiskSize: snapshot.minimumSystemDiskSize, status: 'Deleting', isAvailable: false, lastSyncedAt: new Date(),
        }],
      });
    }
  }
  pendingDeletions.delete(pendingKey);
}

export function mapOpenStackGlanceError(
  error: unknown,
  accountContext: { accessKeyId?: string; accessKeySecret?: string },
  fallbackMessage: string,
): Error {
  const secrets = [accountContext.accessKeyId, accountContext.accessKeySecret].filter((v): v is string => typeof v === 'string' && v.length > 0);
  const sanitized = sanitizeOpenStackErrorMessage(error, secrets, fallbackMessage);
  if (error instanceof OpenStackRequestError) {
    if (error.status === 404) return new NotFoundException('OpenStack Glance 镜像不存在。');
    if (error.status === 403) return new ForbiddenException(sanitized);
    if (error.status === 400) return new BadRequestException(sanitized);
  }
  return new BadGatewayException(sanitized);
}
