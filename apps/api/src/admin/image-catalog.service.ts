import { resourceListFilter, type ResourceListFilterInput } from './resource-list-filter';
import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { getCurrentCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import {
  collectImageCatalogItemQuery,
  collectPlatformImageAssetQuery,
  getPlatformImageAssetByIdQuery,
  hasActiveImageImportForArtifactQuery,
  updateBillingLedgerResourceQuery,
} from '../database/admin-queries';
import {
  AdminTransactionsService,
  listPlatformImageAssetsQuery,
  PLATFORM_IMAGE_ASSET_TAG_INCLUDE,
  toPlatformImageAssetRecord,
} from '../database/admin-transactions.service';
import { PrismaService } from '../database/prisma.service';

import {
  type CloudImageScope,
  type CloudImageSnapshotRecord,
  type ImageCatalogItemRecord,
  type PackedImageArtifactRecord,
  type PlatformImageAssetRecord,
  type PlatformImageTagRecord,
  type RangeInstanceRecord,
  type RangeTemplateRecord,
  type RangeTemplateVersionRecord,
  type UpsertImageSnapshotInput,
} from './admin-record.types';
import type { SessionUserProfile } from '../auth/admin-auth.types';
import { attachCreatedByUsernames } from './creator-display';
import type { PlatformImageView, UpdatePlatformImageDto } from './dto/platform-image.dto';
import type { DeleteCustomImageDto } from './dto/image-catalog.dto';
import type { CreatePlatformImageTagDto, SetPlatformImageTagsDto } from './dto/platform-image-tag.dto';
import { listCloudRegions } from './cloud-region-discovery';
import { imageRpc, cloudItems, cloudPage } from './aliyun-image-rpc';
import { aliyunImageMinimumSystemDiskSize, readAliyunImageSystemDisk } from './aliyun-image-capacity';
import { isImageDeletionRejection } from './image-deletion-rejection';
import { PackedImagesService } from './packed-images.service';
import { SystemConfigService } from './system-config.service';
import {
  classifyOpenStackImageScope,
  createOpenStackImageClient,
  extractOpenStackHardwareProperties,
  extractOpenStackProjectId,
  isOpenStackImageActiveStatus,
  mapOpenStackImageToSnapshot,
  normalizeOpenStackImageStatus,
  parseOpenStackBlockDeviceMapping,
  resolveOpenStackHardwareProperties,
  sanitizeOpenStackErrorMessage,
  type OpenStackGlanceHardwareProperties,
} from './openstack-image-helpers';
import { OpenStackRequestError } from './openstack-client';
import type { OpenStackImage } from './openstack-types';

const PENDING_OPENSTACK_SNAPSHOTS_MARKER = '::pending-cinder-snaps=';

function stripPendingOpenStackSnapshotsMarker(name: string): string {
  const index = name.indexOf(PENDING_OPENSTACK_SNAPSHOTS_MARKER);
  return index >= 0 ? name.slice(0, index) : name;
}

function encodePendingOpenStackSnapshotsName(baseName: string, snapshotIds: readonly string[]): string {
  const clean = stripPendingOpenStackSnapshotsMarker(baseName);
  return snapshotIds.length > 0 ? `${clean}${PENDING_OPENSTACK_SNAPSHOTS_MARKER}${snapshotIds.join(',')}` : clean;
}

function parsePendingOpenStackSnapshotsName(name: string | null | undefined): string[] {
  if (!name) return [];
  const index = name.indexOf(PENDING_OPENSTACK_SNAPSHOTS_MARKER);
  if (index < 0) return [];
  return name
    .slice(index + PENDING_OPENSTACK_SNAPSHOTS_MARKER.length)
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
}

type ImageCatalogScopePayload = {
  snapshots: Array<
    Pick<
      CloudImageSnapshotRecord,
      'id' | 'provider' | 'accountUid' | 'regionId' | 'scope' | 'imageId' | 'sourceImageName' | 'platform' | 'architecture' | 'minimumSystemDiskSize' | 'status' | 'isAvailable'
    > & { ownedSnapshotCleanup?: { snapshotCount: number; status: 'ready' | 'deleting' } }
  >;
  sync?: { syncedRegions: string[]; failedRegions: string[] };
  catalogItems: Array<
    Pick<ImageCatalogItemRecord, 'id' | 'provider' | 'accountUid' | 'regionId' | 'displayName' | 'imageId' | 'scope' | 'enabled' | 'sourceSnapshotId'>
  >;
};

type PlatformImageTagView = Pick<PlatformImageTagRecord, 'id' | 'name'>;
type PlatformImageAssetView = Omit<PlatformImageAssetRecord, 'defaultPassword' | 'tags'> & {
  tags: PlatformImageTagView[];
  createdBy?: string;
  canManage?: boolean;
  canChangeVisibility?: boolean;
};
type PlatformImageAssetsPayload = {
  items: Array<
    PlatformImageAssetView & {
      createdBy: string;
      osType?: string | null;
      platform?: string | null;
      sourceSnapshotStatus: string | null;
      sourceSnapshotAvailable: boolean | null;
      minimumSystemDiskSize: number | null;
      canManage: boolean;
      canChangeVisibility: boolean;
    }
  >;
};

type AliyunDescribeImagesResponse = {
  Images?: {
    Image?: AliyunImage[] | AliyunImage;
  };
  TotalCount?: number | string;
  PageNumber?: number | string;
  PageSize?: number | string;
};

type AliyunImage = {
  ImageId?: string;
  ImageName?: string;
  OSType?: string;
  Platform?: string;
  Architecture?: string;
  Status?: string;
  Progress?: string;
  Size?: number;
  DiskDeviceMappings?: {
    DiskDeviceMapping?: Array<{ SnapshotId?: string; Type?: string; Size?: string }> | { SnapshotId?: string; Type?: string; Size?: string };
  };
};

const ALICLOUD_PAGE_SIZE = 100;

function topologyRegion(spec?: Record<string, unknown> | null) {
  const topology = spec?.topology as { defaultRegion?: unknown } | undefined;
  return typeof topology?.defaultRegion === 'string' ? topology.defaultRegion : undefined;
}

function containsImageReference(
  value: unknown,
  platformImageAssetIds: ReadonlySet<string>,
  imageIds: ReadonlySet<string>,
) {
  const seen = new WeakSet<object>();

  const visit = (current: unknown): boolean => {
    if (typeof current === 'string') {
      return platformImageAssetIds.has(current) || imageIds.has(current);
    }

    if (!current || typeof current !== 'object') {
      return false;
    }

    if (seen.has(current)) {
      return false;
    }
    seen.add(current);

    if (Array.isArray(current)) {
      return current.some((item) => visit(item));
    }

    return Object.values(current).some((item) => visit(item));
  };

  return visit(value);
}

@Injectable()
export class ImageCatalogService {
  private readonly pendingSyncs = new Map<string, Promise<ImageCatalogScopePayload>>();
  private readonly pendingOpenStackSnapshotDeletions = new Map<string, string[]>();

  private readonly adminTx: AdminTransactionsService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly systemConfigService: SystemConfigService,
    @Optional() private readonly packedImages?: PackedImagesService,
    @Optional() adminTx?: AdminTransactionsService,
  ) {
    this.adminTx = adminTx ?? new AdminTransactionsService(prisma);
  }

  listPublic() {
    return this.listScope('public');
  }

  listCustom() {
    return this.listScope('custom');
  }

  syncPublicImages() {
    return this.syncScope('public', 'system');
  }

  syncCustomImages() {
    return this.syncScope('custom', 'self');
  }

  private selectedContext() {
    return typeof this.systemConfigService.getSelectedAccountContext === 'function'
      ? this.systemConfigService.getSelectedAccountContext() : this.systemConfigService.getAccountContext();
  }

  async listPlatformAssets(
    currentUser: SessionUserProfile,
    view: PlatformImageView = 'platform',
    filterInput: ResourceListFilterInput = {},
  ): Promise<PlatformImageAssetsPayload> {
    const filter = resourceListFilter(filterInput, currentUser.id);
    const canReadOwn = currentUser.rbacMode !== 'enforce' || currentUser.permissions?.includes('range.image.private.read');
    if (!filter.creatorUserId && view === 'mine' && !canReadOwn) {
      throw new ForbiddenException('当前账号没有查看私有镜像的权限。');
    }
    const accountContext = await this.selectedContext();
    const workspace = getCurrentCloudWorkspaceScope();
    const historical = workspace && !('system' in workspace) && workspace.isReadOnly;
    const baseFilter = {
      ...(historical ? {} : { provider: accountContext.provider,
        ...(workspace && !('system' in workspace) ? {} : { accountUid: accountContext.accountUid }),
        ...(!accountContext.accountUid ? { regionId: accountContext.defaultRegion } : {}) }),
      ...filter,
      ...(view === 'selectable' ? { enabled: true } : {}),
    };
    const combined = Boolean(filter.creatorUserId) || view === 'selectable';
    const [published, owned] = await Promise.all([
      combined || view === 'platform' ? listPlatformImageAssetsQuery(this.prisma, { ...baseFilter, visibility: 'platform', onlyAvailableSourceSnapshots: currentUser.role !== 'admin' }) : [],
      canReadOwn && (combined || view === 'mine') ? listPlatformImageAssetsQuery(this.prisma, { ...baseFilter, ownerUserId: currentUser.id }) : [],
    ]);
    const items = [...new Map([...published, ...owned].map(item => [item.id, item])).values()];
    const ids = [...new Set(items.flatMap(item => item.sourceSnapshotId ? [item.sourceSnapshotId] : []))];
    const [itemsWithCreatedBy, sourceSnapshots] = await Promise.all([
      attachCreatedByUsernames(this.prisma, items),
      ids.length ? (this.prisma.cloudImageSnapshot.findMany({ where: { id: { in: ids } }, orderBy: { createdAt: 'desc' } }) as Promise<CloudImageSnapshotRecord[]>) : [],
    ]);
    const sourceSnapshotsById = new Map(sourceSnapshots.map(snapshot => [snapshot.id, snapshot]));
    const liveCapacities = new Map<string, number>();
    if (!historical && accountContext.provider === 'alibaba_cloud' && accountContext.accountUidResolved) {
      const missing = new Map<string, PlatformImageAssetRecord>();
      for (const item of items) {
        const snapshot = item.sourceSnapshotId ? sourceSnapshotsById.get(item.sourceSnapshotId) : null;
        if (item.enabled && snapshot?.isAvailable && snapshot.minimumSystemDiskSize == null && item.accountUid === accountContext.accountUid) {
          missing.set(item.id, item);
        }
      }
      const pending = missing.values();
      await Promise.all(Array.from({ length: Math.min(4, missing.size) }, async () => {
        for (const item of pending) {
          try { liveCapacities.set(item.id, (await readAliyunImageSystemDisk({ ...accountContext, defaultRegion: item.regionId }, item.imageId)).minimumSystemDiskSize); }
          catch { /* Launch verifies capacity again. */ }
        }
      }));
    }

    return {
      items: itemsWithCreatedBy.map((item) => {
        const snapshot = item.sourceSnapshotId ? sourceSnapshotsById.get(item.sourceSnapshotId) ?? null : null;
        const assetView = this.toPlatformImageAssetView(item, currentUser, combined ? item.ownerUserId === currentUser.id ? 'mine' : 'platform' : view);

        return {
          ...assetView,
          createdBy: item.createdBy,
          canManage: assetView.canManage ?? false,
          canChangeVisibility: assetView.canChangeVisibility ?? false,
          osType: snapshot?.osType ?? null,
          platform: snapshot?.platform ?? null,
          sourceSnapshotStatus: snapshot?.status ?? null,
          sourceSnapshotAvailable: snapshot?.isAvailable ?? null,
          architecture: snapshot?.architecture ?? null,
          minimumSystemDiskSize: liveCapacities.get(item.id) ?? snapshot?.minimumSystemDiskSize ?? null,
        };
      }),
    };
  }

  async listPlatformImageTags() {
    const tags = await this.prisma.platformImageTag.findMany({ orderBy: { name: 'asc' } }) as PlatformImageTagRecord[];

    return {
      items: tags.map((tag) => this.toPlatformImageTagView(tag)),
    };
  }

  async preparePlatformImageTagCreation(input: CreatePlatformImageTagDto, currentUser: SessionUserProfile) {
    if (currentUser.role !== 'admin') {
      throw new ForbiddenException('Admin access required to create platform image tags');
    }

    const name = input.name.trim();
    const normalizedName = this.normalizePlatformImageTagName(name);
    const existingTags = await this.prisma.platformImageTag.findMany({ orderBy: { name: 'asc' } });

    if (existingTags.some((tag) => tag.normalizedName === normalizedName)) {
      throw new ConflictException('镜像标签已存在');
    }
    return { name, normalizedName };
  }

  async createPlatformImageTag(input: CreatePlatformImageTagDto, currentUser: SessionUserProfile) {
    const { name, normalizedName } = await this.preparePlatformImageTagCreation(input, currentUser);

    try {
      const tag = await this.prisma.platformImageTag.create({
        data: {
          name,
          normalizedName,
          createdByUserId: currentUser.id,
        },
      }) as PlatformImageTagRecord;
      return this.toPlatformImageTagView(tag);
    } catch (error) {
      if (this.isPlatformImageTagUniqueViolation(error)) {
        throw new ConflictException('镜像标签已存在');
      }

      throw error;
    }
  }

  async preparePlatformImageTagDeletion(id: string, currentUser: SessionUserProfile) {
    if (currentUser.role !== 'admin') throw new ForbiddenException('Admin access required to delete platform image tags');
    const [tag] = await this.prisma.platformImageTag.findMany({ where: { id: { in: [id] } } }) as PlatformImageTagRecord[];
    if (!tag) throw new NotFoundException('镜像标签不存在');
    return this.toPlatformImageTagView(tag);
  }

  async deletePlatformImageTag(id: string, currentUser: SessionUserProfile) {
    await this.preparePlatformImageTagDeletion(id, currentUser);
    if ((await this.prisma.platformImageTag.deleteMany({ where: { id } })).count !== 1) throw new NotFoundException('镜像标签不存在');
    return { removed: true, platformImageTagId: id };
  }

  private async prepareTagAssociation(id: string, input: SetPlatformImageTagsDto, currentUser: SessionUserProfile) {
    const asset = await this.getScopedPlatformAssetOrThrow(id, currentUser);
    const tagIds = [...new Set(input.tagIds)];
    const tags = tagIds.length ? await this.prisma.platformImageTag.findMany({ where: { id: { in: tagIds } } }) : [];

    if (tags.length !== tagIds.length) {
      throw new BadRequestException('镜像标签不存在');
    }
    return { asset, tagIds };
  }

  async preparePlatformAssetTags(id: string, input: SetPlatformImageTagsDto, currentUser: SessionUserProfile) {
    const { asset, tagIds } = await this.prepareTagAssociation(id, input, currentUser);
    return { platformImageAssetId: asset.id, displayName: asset.displayName, ownerUserId: asset.ownerUserId, accountUid: asset.accountUid, regionId: asset.regionId, tagIds };
  }

  async setPlatformAssetTags(id: string, input: SetPlatformImageTagsDto, currentUser: SessionUserProfile) {
    const { tagIds } = await this.prepareTagAssociation(id, input, currentUser);

    try {
      const updatedAsset = toPlatformImageAssetRecord(await this.prisma.platformImageAsset.update({
        where: { id },
        data: { tags: { deleteMany: {}, create: tagIds.map((tagId) => ({ tag: { connect: { id: tagId } } })) } },
        include: PLATFORM_IMAGE_ASSET_TAG_INCLUDE,
      }) as unknown as Omit<PlatformImageAssetRecord, 'tags'> & { tags: Array<{ tag: PlatformImageTagRecord }> });
      return this.withCreatorUsername(updatedAsset, currentUser);
    } catch (error) {
      // Deletion may win after validation; the nested write rolls back instead of leaving partial tags.
      if (error && typeof error === 'object' && 'code' in error && ['P2003', 'P2025'].includes(String(error.code))) {
        throw new ConflictException('镜像或标签已被删除，请刷新后重新设置标签');
      }
      throw error;
    }
  }

  async collectPlatformAsset(snapshotId: string, displayName: string, currentUser: SessionUserProfile, visibility: 'private' | 'platform' = 'platform') {
    if (currentUser.role !== 'admin') throw new ForbiddenException('Admin access required');
    return this.collectAvailableAsset(snapshotId, displayName, currentUser, visibility);
  }

  private async collectAvailableAsset(snapshotId: string, displayName: string, currentUser: SessionUserProfile, visibility: 'private' | 'platform') {
    const snapshot = await this.prisma.cloudImageSnapshot.findUnique({ where: { id: snapshotId } }) as CloudImageSnapshotRecord | null;

    if (!snapshot) {
      throw new NotFoundException('Image snapshot not found');
    }

    const accountContext = await this.selectedContext();

    if (!this.isSnapshotInScope(snapshot, accountContext)) {
      throw new NotFoundException('Image snapshot not found');
    }

    if (!snapshot.isAvailable || snapshot.status === 'Missing' || await hasActiveImageImportForArtifactQuery(this.prisma, { regionId: snapshot.regionId, sourceSnapshotId: snapshot.id, imageId: snapshot.imageId }) || await this.packedImages?.hasPending({ regionId: snapshot.regionId, imageId: snapshot.imageId, sourceSnapshotId: snapshot.id })) throw new ConflictException('来源镜像尚不可用或正在处理，不能收录。');
    if (accountContext.cloudAccountContextId && snapshot.regionId !== accountContext.defaultRegion) {
      await this.systemConfigService.prepareImageRegion(accountContext, snapshot.regionId);
    }
    const [existing] = await listPlatformImageAssetsQuery(this.prisma, { provider: snapshot.provider, accountUid: snapshot.accountUid, regionId: snapshot.regionId, imageId: snapshot.imageId });
    if (existing) {
      if (existing.visibility === 'private' && existing.ownerUserId !== currentUser.id) throw new NotFoundException('Image snapshot not found');
      return this.withCreatorUsername(existing, currentUser);
    }
    const [packed] = await this.prisma.packedImageArtifact.findMany({
      where: { imageId: snapshot.imageId, cloudAccountUid: snapshot.accountUid ?? undefined, regionId: snapshot.regionId },
      orderBy: { createdAt: 'desc' },
    });
    if (packed && packed.status !== 'deleted') {
      if (packed.ownerUserId !== currentUser.id) throw new NotFoundException('Image snapshot not found');
      if (visibility === 'private') throw new ConflictException('请先按原打包来源恢复镜像资产。');
      if (!this.packedImages) throw new ConflictException('打包来源恢复服务不可用，请稍后重试。');
      const asset = await this.packedImages.restoreAsset(packed.id, snapshotId, displayName);
      return this.withCreatorUsername(asset, currentUser);
    }
    const asset = await collectPlatformImageAssetQuery(this.prisma, {
      preserveExisting: true,
      snapshotId,
      displayName,
      creatorUserId: currentUser.id,
      ownerUserId: visibility === 'private' ? currentUser.id : null,
      visibility,
    });
    // Catalog inclusion is not resource creation and must not claim external image or snapshot costs.
    return this.withCreatorUsername(asset, currentUser);
  }

  async getPlatformAssetOpenStackProperties(id: string, currentUser: SessionUserProfile): Promise<{
    platformImageAssetId: string;
    imageId: string;
    regionId: string;
    glanceProperties: OpenStackGlanceHardwareProperties;
  }> {
    const asset = await this.getScopedPlatformAssetOrThrow(id, currentUser);
    if (asset.provider !== 'openstack') {
      throw new BadRequestException('仅 OpenStack 镜像支持 Glance 硬件属性查询。');
    }
    const accountContext = await this.selectedContext();
    const client = createOpenStackImageClient(accountContext, asset.regionId);
    let glanceImage: OpenStackImage | null;
    try {
      glanceImage = await client.getImage(asset.imageId, asset.regionId);
    } catch (error) {
      throw this.mapOpenStackGlanceError(error, accountContext, '查询 OpenStack Glance 镜像硬件属性失败');
    }
    if (!glanceImage) {
      throw new NotFoundException('OpenStack Glance 镜像不存在。');
    }
    return {
      platformImageAssetId: asset.id,
      imageId: asset.imageId,
      regionId: asset.regionId,
      glanceProperties: extractOpenStackHardwareProperties(glanceImage),
    };
  }

  async updatePlatformAsset(id: string, input: UpdatePlatformImageDto, currentUser: SessionUserProfile) {
    const asset = await this.getScopedPlatformAssetOrThrow(id, currentUser);
    const visibility = input.visibility;
    const hasHardwarePatch =
      input.compatibilityPreset !== undefined ||
      input.hwDiskBus !== undefined ||
      input.hwVifModel !== undefined ||
      input.hwMachineType !== undefined ||
      input.hwVideoModel !== undefined ||
      input.osType !== undefined ||
      input.hwQemuGuestAgent !== undefined;
    if (input.displayName === undefined && visibility === undefined && !hasHardwarePatch) {
      throw new BadRequestException('At least one platform image update field is required');
    }

    if (visibility !== undefined) {
      if (!asset.ownerUserId) throw new BadRequestException('没有个人归属的目录镜像不能发布或回退。');
      if (visibility === 'platform') {
        if (asset.ownerUserId !== currentUser.id) throw new ForbiddenException('仅镜像所有者可以发布。');
        await this.assertPlatformAssetNotImporting(asset);
        const source = await this.resolvePlatformAssetSnapshot(asset);
        if (!asset.enabled || !source?.isAvailable) throw new ConflictException('来源镜像不可用，不能发布。');
      } else if (asset.visibility === 'platform') {
        await this.assertPlatformAssetNotReferencedByPublishedTemplates(asset);
      }
    }

    let updatedGlanceProperties: OpenStackGlanceHardwareProperties | undefined;
    if (hasHardwarePatch) {
      if (asset.provider !== 'openstack') {
        throw new BadRequestException('仅 OpenStack 镜像支持配置 Glance 硬件兼容属性。');
      }
      await this.assertPlatformAssetNotImporting(asset);
      const resolvedProps = resolveOpenStackHardwareProperties({
        compatibilityPreset: input.compatibilityPreset,
        hwDiskBus: input.hwDiskBus,
        hwVifModel: input.hwVifModel,
        hwMachineType: input.hwMachineType,
        hwVideoModel: input.hwVideoModel,
        osType: input.osType,
        hwQemuGuestAgent: input.hwQemuGuestAgent,
      });
      if (Object.keys(resolvedProps).length > 0) {
        const accountContext = await this.selectedContext();
        const client = createOpenStackImageClient(accountContext, asset.regionId);
        let patchedImage: OpenStackImage;
        try {
          patchedImage = await client.updateImageProperties(
            asset.imageId,
            resolvedProps as Record<string, string | null>,
            asset.regionId,
          );
        } catch (error) {
          throw this.mapOpenStackGlanceError(error, accountContext, '更新 OpenStack Glance 硬件属性失败');
        }
        updatedGlanceProperties = extractOpenStackHardwareProperties(patchedImage);
        if (resolvedProps.os_type) {
          const source = await this.resolvePlatformAssetSnapshot(asset);
          if (source) {
            await this.adminTx.upsertImageSnapshots({
              provider: 'openstack',
              accountUid: source.accountUid,
              regionId: source.regionId,
              scope: source.scope,
              snapshots: [
                {
                  imageId: source.imageId,
                  sourceImageName: source.sourceImageName,
                  osType: resolvedProps.os_type,
                  platform: source.platform,
                  architecture: source.architecture,
                  minimumSystemDiskSize: source.minimumSystemDiskSize,
                  status: source.status,
                  isAvailable: source.isAvailable,
                  lastSyncedAt: new Date(),
                },
              ],
            });
          }
        }
      }
    }

    try {
      const updated =
        input.displayName !== undefined || visibility !== undefined
          ? toPlatformImageAssetRecord(await this.prisma.platformImageAsset.update({
              where: { id, ownerUserId: asset.ownerUserId, visibility: asset.visibility },
              data: {
                displayName: input.displayName ?? asset.displayName,
                ...(visibility !== undefined ? { visibility } : {}),
              },
              include: PLATFORM_IMAGE_ASSET_TAG_INCLUDE,
            }) as unknown as Omit<PlatformImageAssetRecord, 'tags'> & { tags: Array<{ tag: PlatformImageTagRecord }> })
          : asset;
      const view = await this.withCreatorUsername(updated, currentUser);
      return updatedGlanceProperties ? { ...view, glanceProperties: updatedGlanceProperties } : view;
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'P2025') {
        throw new ConflictException('镜像的归属或发布状态已变化，请刷新后重试。');
      }
      throw error;
    }
  }

  // Legacy catalog removal never deletes a cloud resource.
  async removePlatformAsset(id: string, currentUser: SessionUserProfile): Promise<void> {
    const asset = await this.getScopedPlatformAssetOrThrow(id, currentUser);
    if (asset.ownerUserId && (asset.ownerUserId !== currentUser.id || asset.sourceScope !== 'public')) {
      throw new ForbiddenException('用户镜像请在“我的镜像”删除，或从平台回退为私有。');
    }
    await this.assertPlatformAssetNotImporting(asset);
    await this.assertPlatformAssetNotReferencedByPublishedTemplates(asset);
    await this.prisma.platformImageAsset.delete({ where: { id } });
  }

  async prepareOwnedImageDeletion(id: string, currentUser: SessionUserProfile) {
    const asset = await this.getScopedPlatformAssetOrThrow(id, currentUser);
    if (asset.ownerUserId !== currentUser.id) throw new ForbiddenException('只能删除自己创建的云镜像。');
    const snapshot = asset.sourceSnapshotId ? await this.prisma.cloudImageSnapshot.findUnique({ where: { id: asset.sourceSnapshotId } }) as CloudImageSnapshotRecord | null : null;
    const account = await this.selectedContext();
    if (!snapshot || snapshot.scope !== 'custom' || snapshot.imageId !== asset.imageId ||
      !account.accountUidResolved || !account.accountUid || !this.isSnapshotInScope(snapshot, account)) {
      throw new ConflictException('无法核对该镜像的云账号或来源，未执行云端删除。');
    }
    await this.assertPlatformAssetNotImporting(asset);
    const packedOwner = await this.readPackedImageOwner(snapshot, asset.id);
    const importJob = await this.prisma.imageImportJob.findFirst({
      where: {
        cloudProvider: snapshot.provider, cloudAccountUid: snapshot.accountUid, regionId: snapshot.regionId,
        imageId: snapshot.imageId, sourceSnapshotId: snapshot.id, platformImageAssetId: asset.id,
      },
      select: { ownerUserId: true },
    });
    const importOwner = importJob?.ownerUserId ?? null;
    if ([packedOwner, importOwner].some(owner => owner && owner !== currentUser.id) ||
      (packedOwner !== currentUser.id && importOwner !== currentUser.id)) {
      throw new ForbiddenException('仅支持删除来源可核验的本人导入或打包镜像。');
    }
    await this.assertCustomSnapshotNotInUse(snapshot, currentUser);
    return { asset, snapshot, account };
  }

  async deleteOwnedImage(id: string, currentUser: SessionUserProfile) {
    const { snapshot, account } = await this.prepareOwnedImageDeletion(id, currentUser);
    return this.deleteCloudImage(snapshot, account);
  }

  private async readPackedImageOwner(snapshot: CloudImageSnapshotRecord, assetId?: string) {
    const artifacts = await this.prisma.packedImageArtifact.findMany({ where: { sourceSnapshotId: snapshot.id }, orderBy: { createdAt: 'desc' } });
    return artifacts.find(artifact => artifact.imageId === snapshot.imageId && artifact.cloudAccountUid === snapshot.accountUid &&
      artifact.regionId === snapshot.regionId && (artifact.cloudProvider ?? 'alibaba_cloud') === snapshot.provider &&
      (!assetId || artifact.platformImageAssetId === assetId))?.ownerUserId ?? null;
  }

  async collectFromSnapshot(snapshotId: string, displayName: string) {
    const snapshot = await this.prisma.cloudImageSnapshot.findUnique({ where: { id: snapshotId } }) as CloudImageSnapshotRecord | null;

    if (!snapshot) {
      throw new NotFoundException('Image snapshot not found');
    }

    return collectImageCatalogItemQuery(this.prisma, {
      displayName,
      imageId: snapshot.imageId,
      provider: snapshot.provider,
      scope: snapshot.scope,
      accountUid: snapshot.accountUid,
      regionId: snapshot.regionId,
      sourceSnapshotId: snapshot.id,
      enabled: true,
    });
  }

  async prepareCustomDelete(snapshotId: string, currentUser: SessionUserProfile, deleteOwnedSnapshots: boolean) {
    const snapshot = await this.prisma.cloudImageSnapshot.findUnique({ where: { id: snapshotId } }) as CloudImageSnapshotRecord | null;
    if (!snapshot || snapshot.scope !== 'custom') throw new NotFoundException('Image snapshot not found');
    if (deleteOwnedSnapshots) {
      const [artifact] = await this.prisma.packedImageArtifact.findMany({ where: { sourceSnapshotId: snapshotId }, orderBy: { createdAt: 'desc' } });
      if (!artifact || artifact.cloudAccountUid !== snapshot.accountUid || artifact.regionId !== snapshot.regionId || artifact.imageId !== snapshot.imageId
        || (currentUser.role !== 'admin' && artifact.ownerUserId !== currentUser.id)) throw new ForbiddenException('仅 owner 或管理员可完整回收已验证的平台打包镜像。');
    } else {
      if (currentUser.role !== 'admin') throw new ForbiddenException('仅管理员可删除云镜像；owner 请显式选择完整打包回收。');
      const account = await this.selectedContext();
      if (!this.isSnapshotInScope(snapshot, account)) throw new NotFoundException('Image snapshot not found');
    }
    await this.assertCustomSnapshotNotInUse(snapshot, currentUser);
    return { imageId: snapshot.imageId, snapshotId, cloudAccountUid: snapshot.accountUid, regionId: snapshot.regionId };
  }

  async deleteCustomSnapshot(snapshotId: string, options: DeleteCustomImageDto = {}, currentUser?: SessionUserProfile) {
    const snapshot = await this.prisma.cloudImageSnapshot.findUnique({ where: { id: snapshotId } }) as CloudImageSnapshotRecord | null;

    if (!snapshot) {
      throw new NotFoundException('Image snapshot not found');
    }

    if (snapshot.scope !== 'custom') {
      throw new BadRequestException('Only custom image snapshots can be deleted');
    }

    if (options.deleteOwnedSnapshots) {
      if (!currentUser || !this.packedImages) throw new ForbiddenException('完整回收需要已认证 owner 和打包来源记录。');
      await this.prepareCustomDelete(snapshotId, currentUser, true);
      await this.assertCustomSnapshotNotInUse(snapshot, currentUser);
      return this.packedImages.cleanup(snapshotId, currentUser);
    }
    if (currentUser && currentUser.role !== 'admin') throw new ForbiddenException('仅管理员可删除云镜像；owner 请显式选择完整打包回收。');

    const accountContext = await this.selectedContext();

    if (
      snapshot.provider !== accountContext.provider ||
      (!accountContext.accountUid && snapshot.regionId !== accountContext.defaultRegion) ||
      snapshot.accountUid !== accountContext.accountUid
    ) {
      throw new NotFoundException('Image snapshot not found');
    }

    await this.assertCustomSnapshotNotInUse(snapshot, currentUser);
    await this.assertImageSnapshotNotImporting(snapshot);
    return this.deleteCloudImage(snapshot, accountContext);
  }

  private async deleteCloudImage(snapshot: CloudImageSnapshotRecord, accountContext: Awaited<ReturnType<ImageCatalogService['selectedContext']>>) {
    accountContext = { ...accountContext, defaultRegion: snapshot.regionId };
    let currentImage = await this.describeImageById(snapshot.imageId, accountContext);
    const pendingKey = this.openStackPendingSnapshotKey(snapshot);
    const originalSourceImageName = stripPendingOpenStackSnapshotsMarker(snapshot.sourceImageName);
    const openStackAssociatedSnapshotIds = accountContext.provider === 'openstack'
      ? await this.collectOpenStackAssociatedSnapshotIds(snapshot, currentImage && 'OpenStackImage' in currentImage ? currentImage.OpenStackImage : null)
      : [];
    if (accountContext.provider === 'openstack' && openStackAssociatedSnapshotIds.length > 0) {
      this.pendingOpenStackSnapshotDeletions.set(pendingKey, openStackAssociatedSnapshotIds);
      // Persist pending Cinder snapshot IDs BEFORE guardCloudImageRemoval so reservation.reservedAt
      // stays untouched (allowing exact restore on Glance rejection) while surviving crashes/restarts.
      await this.adminTx.upsertImageSnapshots({
        provider: 'openstack',
        accountUid: snapshot.accountUid,
        regionId: snapshot.regionId,
        scope: snapshot.scope,
        snapshots: [
          {
            imageId: snapshot.imageId,
            sourceImageName: encodePendingOpenStackSnapshotsName(originalSourceImageName, openStackAssociatedSnapshotIds),
            osType: snapshot.osType,
            platform: snapshot.platform,
            architecture: snapshot.architecture,
            minimumSystemDiskSize: snapshot.minimumSystemDiskSize,
            status: snapshot.status,
            isAvailable: snapshot.isAvailable,
            lastSyncedAt: snapshot.lastSyncedAt,
          },
        ],
      });
    }
    const reservation = await this.adminTx.guardCloudImageRemoval(snapshot, true);
    if (currentImage && reservation && !/^deleting\b/i.test(currentImage.Status ?? '')) {
      try {
        if (accountContext.provider === 'openstack') {
          const client = createOpenStackImageClient(accountContext, snapshot.regionId);
          await client.deleteImage(snapshot.imageId, { regionId: snapshot.regionId, ignoreNotFound: true });
        } else {
          await this.performAliyunRpcRequest({
            accessKeyId: accountContext.accessKeyId,
            accessKeySecret: accountContext.accessKeySecret,
            regionId: accountContext.defaultRegion,
            action: 'DeleteImage',
            parameters: { ImageId: snapshot.imageId, Force: 'false' },
          });
        }
      } catch (error) {
        if (isImageDeletionRejection(error)) {
          await this.adminTx.restoreRejectedCloudImageRemoval(reservation);
          if (accountContext.provider === 'openstack' && openStackAssociatedSnapshotIds.length > 0) {
            this.pendingOpenStackSnapshotDeletions.delete(pendingKey);
            const original = reservation.snapshots.find((row) => row.id === snapshot.id) ?? reservation.snapshots[0];
            await this.adminTx.upsertImageSnapshots({
              provider: 'openstack',
              accountUid: snapshot.accountUid,
              regionId: snapshot.regionId,
              scope: snapshot.scope,
              snapshots: [
                {
                  imageId: snapshot.imageId,
                  sourceImageName: originalSourceImageName,
                  osType: snapshot.osType,
                  platform: snapshot.platform,
                  architecture: snapshot.architecture,
                  minimumSystemDiskSize: snapshot.minimumSystemDiskSize,
                  status: original?.status ?? snapshot.status,
                  isAvailable: original?.isAvailable ?? snapshot.isAvailable,
                  lastSyncedAt: snapshot.lastSyncedAt,
                },
              ],
            });
          }
        }
        throw error;
      }
      await this.adminTx.disableCloudImageAssets(snapshot);
      currentImage = await this.describeImageById(snapshot.imageId, accountContext);
    }
    if (currentImage) throw new ConflictException('云镜像删除尚未确认，请用相同目标重试。');

    if (accountContext.provider === 'openstack' && openStackAssociatedSnapshotIds.length > 0) {
      const client = createOpenStackImageClient(accountContext, snapshot.regionId);
      const remaining = [...openStackAssociatedSnapshotIds];
      while (remaining.length > 0) {
        const cinderSnapshotId = remaining[0];
        await client.deleteSnapshot(cinderSnapshotId, { regionId: snapshot.regionId, ignoreNotFound: true });
        remaining.shift();
        if (remaining.length > 0) {
          this.pendingOpenStackSnapshotDeletions.set(pendingKey, [...remaining]);
          await this.adminTx.upsertImageSnapshots({
            provider: 'openstack',
            accountUid: snapshot.accountUid,
            regionId: snapshot.regionId,
            scope: snapshot.scope,
            snapshots: [
              {
                imageId: snapshot.imageId,
                sourceImageName: encodePendingOpenStackSnapshotsName(originalSourceImageName, remaining),
                osType: snapshot.osType,
                platform: snapshot.platform,
                architecture: snapshot.architecture,
                minimumSystemDiskSize: snapshot.minimumSystemDiskSize,
                status: 'Deleting',
                isAvailable: false,
                lastSyncedAt: new Date(),
              },
            ],
          });
        }
      }
      this.pendingOpenStackSnapshotDeletions.delete(pendingKey);
    }

    // ponytail: O(n) ledger scan is fine for now; add a dedicated repository query once image billing volume grows.
    const ledgerResources = await this.prisma.billingLedgerResource.findMany({ orderBy: { createdAt: 'desc' } });
    const associatedSnapshotSet = new Set(openStackAssociatedSnapshotIds);
    await Promise.all(
      ledgerResources
        .filter(
          (item) =>
            item.cloudProvider === snapshot.provider &&
            item.cloudAccountUid === snapshot.accountUid && item.regionId === snapshot.regionId &&
            (!snapshot.cloudWorkspaceId || item.cloudWorkspaceId === snapshot.cloudWorkspaceId) &&
            item.releasedAt === null &&
            ((item.cloudResourceType === 'image' && item.cloudResourceId === snapshot.imageId) ||
              (item.cloudResourceType === 'snapshot' && associatedSnapshotSet.has(item.cloudResourceId))),
        )
        .map((item) =>
          updateBillingLedgerResourceQuery(this.prisma, item.id, {
            releasedAt: new Date(),
          }),
        ),
    );

    await this.prisma.platformImageAsset.deleteMany({ where: { sourceSnapshotId: snapshot.id } });

    await this.adminTx.completeCloudImageRemoval(snapshot);
    return { removed: true, snapshotId: snapshot.id };
  }

  private openStackPendingSnapshotKey(snapshot: CloudImageSnapshotRecord): string {
    return `${snapshot.cloudWorkspaceId ?? 'legacy-unbound'}:${snapshot.accountUid ?? ''}:${snapshot.regionId}:${snapshot.imageId}`;
  }

  private async collectOpenStackAssociatedSnapshotIds(
    snapshot: CloudImageSnapshotRecord,
    glanceImage: OpenStackImage | null,
  ): Promise<string[]> {
    const ids = new Set<string>();
    const pendingKey = this.openStackPendingSnapshotKey(snapshot);
    for (const sid of this.pendingOpenStackSnapshotDeletions.get(pendingKey) ?? []) {
      ids.add(sid);
    }
    for (const sid of parsePendingOpenStackSnapshotsName(snapshot.sourceImageName)) {
      ids.add(sid);
    }
    if (glanceImage) {
      for (const sid of parseOpenStackBlockDeviceMapping(glanceImage).snapshotIds) {
        ids.add(sid);
      }
    }
    const expectedWorkspaceId = snapshot.cloudWorkspaceId ?? 'legacy-unbound';
    const artifacts = await this.prisma.packedImageArtifact.findMany({ where: { sourceSnapshotId: snapshot.id }, orderBy: { createdAt: 'desc' } }) as unknown as PackedImageArtifactRecord[];
    for (const artifact of artifacts) {
      if (
        (artifact.cloudProvider ?? 'alibaba_cloud') === 'openstack' &&
        (artifact.cloudWorkspaceId ?? 'legacy-unbound') === expectedWorkspaceId &&
        artifact.imageId === snapshot.imageId &&
        artifact.regionId === snapshot.regionId &&
        artifact.cloudAccountUid === snapshot.accountUid
      ) {
        for (const sid of artifact.backingSnapshotIds) {
          if (sid.trim()) ids.add(sid.trim());
        }
      }
    }
    return [...ids];
  }

  private async listScope(scope: CloudImageScope): Promise<ImageCatalogScopePayload> {
    const accountContext = await this.selectedContext();
    const workspace = getCurrentCloudWorkspaceScope();
    const placement = workspace && !('system' in workspace) && workspace.isReadOnly ? {}
      : { provider: accountContext.provider, ...(workspace && !('system' in workspace) ? {} : { accountUid: accountContext.accountUid }),
        ...(!accountContext.accountUid ? { regionId: accountContext.defaultRegion } : {}) };

    const [snapshots, catalogItems, packedArtifacts] = await Promise.all([
      this.prisma.cloudImageSnapshot.findMany({
        where: { ...placement, scope },
        orderBy: { createdAt: 'desc' },
      }) as Promise<CloudImageSnapshotRecord[]>,
      this.prisma.imageCatalogItem.findMany({
        where: { ...placement, scope },
        orderBy: { createdAt: 'desc' },
      }) as Promise<ImageCatalogItemRecord[]>,
      scope === 'custom' ? this.prisma.packedImageArtifact.findMany({ orderBy: { createdAt: 'desc' } }) as unknown as Promise<PackedImageArtifactRecord[]> : Promise.resolve([]),
    ]);
    const cleanupBySnapshot = new Map(packedArtifacts.filter(artifact =>
      artifact.cloudAccountUid === accountContext.accountUid && (artifact.cloudProvider ?? 'alibaba_cloud') === accountContext.provider
      && artifact.sourceSnapshotId && ['available', 'failed', 'deleting'].includes(artifact.status)
      && (artifact.cloudProvider === 'openstack'
        || (artifact.backingSnapshotIds.length > 0 && artifact.backingSnapshotIds.length === artifact.sourceDiskIds.length)),
    ).map(artifact => [artifact.sourceSnapshotId, artifact]));

    const cleanupFor = (snapshot: CloudImageSnapshotRecord) => {
      const artifact = cleanupBySnapshot.get(snapshot.id);
      return artifact && artifact.imageId === snapshot.imageId && artifact.regionId === snapshot.regionId ? artifact : undefined;
    };
    return {
      snapshots: snapshots.filter(snapshot => snapshot.status !== 'Deleted' || cleanupFor(snapshot)).map((snapshot) => ({
        id: snapshot.id,
        provider: snapshot.provider,
        accountUid: snapshot.accountUid,
        regionId: snapshot.regionId,
        scope: snapshot.scope,
        imageId: snapshot.imageId,
        sourceImageName: stripPendingOpenStackSnapshotsMarker(snapshot.sourceImageName),
        platform: snapshot.platform,
        architecture: snapshot.architecture,
        minimumSystemDiskSize: snapshot.minimumSystemDiskSize,
        status: snapshot.status,
        isAvailable: snapshot.isAvailable,
        ...(cleanupFor(snapshot) ? {
          ownedSnapshotCleanup: {
            snapshotCount: cleanupBySnapshot.get(snapshot.id)!.backingSnapshotIds.length - cleanupBySnapshot.get(snapshot.id)!.deletedSnapshotIds.length,
            status: cleanupBySnapshot.get(snapshot.id)!.status === 'deleting' ? 'deleting' as const : 'ready' as const,
          },
        } : {}),
      })),
      catalogItems: catalogItems.map((item) => ({
        id: item.id, provider: item.provider, accountUid: item.accountUid, regionId: item.regionId,
        displayName: item.displayName,
        imageId: item.imageId,
        scope: item.scope,
        enabled: item.enabled,
        sourceSnapshotId: item.sourceSnapshotId,
      })),
    };
  }

  private mapOpenStackGlanceError(
    error: unknown,
    accountContext: { accessKeyId?: string; accessKeySecret?: string },
    fallbackMessage: string,
  ): Error {
    const secrets = [accountContext.accessKeyId, accountContext.accessKeySecret].filter(
      (value): value is string => typeof value === 'string' && value.length > 0,
    );
    const sanitized = sanitizeOpenStackErrorMessage(error, secrets, fallbackMessage);
    if (error instanceof OpenStackRequestError) {
      if (error.status === 404) {
        return new NotFoundException('OpenStack Glance 镜像不存在。');
      }
      if (error.status === 403) {
        return new ForbiddenException(sanitized);
      }
      if (error.status === 400) {
        return new BadRequestException(sanitized);
      }
    }
    return new BadGatewayException(sanitized);
  }

  private async getScopedPlatformAssetOrThrow(
    id: string,
    currentUser: SessionUserProfile,
  ): Promise<PlatformImageAssetRecord> {
    const asset = await getPlatformImageAssetByIdQuery(this.prisma, id);
    const accountContext = await this.selectedContext();

    if (
      !asset ||
      !this.isPlatformAssetInScope(asset, accountContext) ||
      (asset.ownerUserId !== currentUser.id && (currentUser.role !== 'admin' || asset.visibility !== 'platform'))
    ) {
      throw new NotFoundException('Platform image asset not found');
    }

    return asset;
  }

  private async assertPlatformAssetNotImporting(asset: PlatformImageAssetRecord) {
    const importing = await hasActiveImageImportForArtifactQuery(this.prisma, {
      regionId: asset.regionId,
      platformImageAssetId: asset.id,
      sourceSnapshotId: asset.sourceSnapshotId,
      imageId: asset.imageId,
    });

    if (importing || await this.packedImages?.hasPending({ regionId: asset.regionId, platformImageAssetId: asset.id, sourceSnapshotId: asset.sourceSnapshotId, imageId: asset.imageId })) {
      throw new ConflictException('镜像正在导入、打包或清理，完成前不能修改启用状态或删除。');
    }
  }

  private async assertImageSnapshotNotImporting(snapshot: CloudImageSnapshotRecord) {
    const importing = await hasActiveImageImportForArtifactQuery(this.prisma, {
      regionId: snapshot.regionId,
      sourceSnapshotId: snapshot.id,
      imageId: snapshot.imageId,
    });

    if (importing || await this.packedImages?.hasPending({ regionId: snapshot.regionId, sourceSnapshotId: snapshot.id, imageId: snapshot.imageId })) {
      throw new ConflictException('镜像正在导入、打包或清理，完成前不能删除。');
    }
  }

  private async assertPlatformAssetNotReferencedByPublishedTemplates(asset: PlatformImageAssetRecord) {
    const templates = await this.prisma.rangeTemplate.findMany({
      include: { currentDraftVersion: true, currentPublishedVersion: true },
      orderBy: { createdAt: 'desc' },
    }) as unknown as RangeTemplateRecord[];
    const publishedTemplates = templates.filter(
      (template) => template.visibility === 'platform' && Boolean(template.currentPublishedVersionId),
    );
    const publishedSnapshots = await Promise.all(
      publishedTemplates.map(async (template) => ({
        template,
        snapshot:
          template.currentPublishedVersion ??
          (template.currentPublishedVersionId
            ? await this.prisma.rangeTemplateVersion.findUnique({ where: { id: template.currentPublishedVersionId } }) as unknown as RangeTemplateVersionRecord | null
            : null),
      })),
    );
    const assetIds = new Set([asset.id]);
    const imageIds = new Set([asset.imageId]);
    const referencingTemplates = publishedSnapshots
      .filter(({ snapshot }) => {
        const region = topologyRegion(snapshot?.scenarioTemplateSpec) ?? topologyRegion(snapshot?.compiledProvisionSpec);
        return containsImageReference(snapshot, assetIds, region && region !== asset.regionId ? new Set() : imageIds);
      })
      .map(({ template }) => template);

    if (referencingTemplates.length === 0) {
      return;
    }

    const names = referencingTemplates
      .slice(0, 3)
      .map((template) => `“${template.name?.trim() || template.slug}”`)
      .join('、');
    const omitted = referencingTemplates.length - 3;
    const suffix = omitted > 0 ? `等 ${referencingTemplates.length} 个拓扑` : '';

    throw new ConflictException(
      `镜像仍被已发布拓扑${names}${suffix}引用，请先将相关拓扑回退为私有并替换镜像。`,
    );
  }

  private async withCreatorUsername(asset: PlatformImageAssetRecord, currentUser?: SessionUserProfile) {
    const [normalizedAsset] = await attachCreatedByUsernames(this.prisma, [asset]);
    return this.toPlatformImageAssetView(normalizedAsset, currentUser);
  }

  private toPlatformImageAssetView(
    asset: PlatformImageAssetRecord & { createdBy?: string },
    currentUser?: SessionUserProfile,
    listView?: PlatformImageView,
  ): PlatformImageAssetView {
    const { defaultPassword: _defaultPassword, tags, ...view } = asset;
    const tagViews = tags.map((tag) => this.toPlatformImageTagView(tag));

    if (!currentUser) {
      return {
        ...view,
        tags: tagViews,
      };
    }

    const owned = asset.ownerUserId === currentUser.id;
    const moderator = currentUser.role === 'admin' && asset.visibility === 'platform';
    const canManage = listView === 'platform' ? moderator : owned || moderator;

    return {
      ...view,
      tags: tagViews,
      canManage,
      canChangeVisibility: canManage && Boolean(asset.ownerUserId),
    };
  }

  private toPlatformImageTagView(tag: PlatformImageTagRecord): PlatformImageTagView {
    return {
      id: tag.id,
      name: tag.name,
    };
  }

  private normalizePlatformImageTagName(name: string) {
    return name.normalize('NFKC').toLocaleLowerCase();
  }

  private isPlatformImageTagUniqueViolation(error: unknown) {
    return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'P2002';
  }

  private async resolvePlatformAssetSnapshot(asset: PlatformImageAssetRecord): Promise<CloudImageSnapshotRecord | null> {
    if (asset.sourceSnapshotId) {
      const sourceSnapshot = await this.prisma.cloudImageSnapshot.findUnique({ where: { id: asset.sourceSnapshotId } }) as CloudImageSnapshotRecord | null;

      if (sourceSnapshot) {
        return sourceSnapshot;
      }
    }

    const [matchingSnapshot] = await this.prisma.cloudImageSnapshot.findMany({
      where: {
        provider: asset.provider,
        accountUid: asset.accountUid,
        regionId: asset.regionId,
        scope: asset.sourceScope,
        imageId: asset.imageId,
      },
      orderBy: { createdAt: 'desc' },
    }) as CloudImageSnapshotRecord[];

    return matchingSnapshot ?? null;
  }

  private async assertCustomSnapshotNotInUse(snapshot: CloudImageSnapshotRecord, currentUser?: SessionUserProfile) {
    await this.adminTx.guardCloudImageRemoval(snapshot, false);
    const assets = await listPlatformImageAssetsQuery(this.prisma, {
      provider: snapshot.provider,
      accountUid: snapshot.accountUid,
      regionId: snapshot.regionId,
      sourceSnapshotId: snapshot.id,
    });
    const assetIds = new Set(assets.map((asset) => asset.id));
    const imageIds = new Set([snapshot.imageId]);

    const instances = await this.prisma.rangeInstance.findMany({ orderBy: { createdAt: 'desc' } }) as unknown as RangeInstanceRecord[];
    const sourceVersions = await Promise.all(instances.map((instance) =>
      instance.status !== 'destroyed' && !instance.singleInstanceConfig &&
      !instance.runtimeScenarioTemplateSpec && !instance.runtimeCompiledProvisionSpec && instance.sourceTemplateVersionId
        ? this.prisma.rangeTemplateVersion.findUnique({ where: { id: instance.sourceTemplateVersionId } }) as unknown as Promise<RangeTemplateVersionRecord | null> : null,
    ));
    const instanceBasis = new Map<string, string[]>();
    const referencingInstances = instances.filter((instance, index) => {
      if (instance.status === 'destroyed') {
        return false;
      }

      const singleInstanceConfig = instance.singleInstanceConfig;
      const region = singleInstanceConfig?.regionId ?? instance.resourceSummary?.executionContext?.regionId ?? topologyRegion(instance.runtimeScenarioTemplateSpec)
        ?? topologyRegion(instance.runtimeCompiledProvisionSpec) ?? topologyRegion(sourceVersions[index]?.scenarioTemplateSpec);
      const scopedIds = region && region !== snapshot.regionId ? new Set<string>() : imageIds;
      const basis = [
        ...((singleInstanceConfig?.platformImageAssetId && assetIds.has(singleInstanceConfig.platformImageAssetId)) ||
          (singleInstanceConfig?.imageId && scopedIds.has(singleInstanceConfig.imageId)) ? ['single-instance'] : []),
        ...(containsImageReference(instance.runtimeScenarioTemplateSpec, assetIds, scopedIds) ||
          containsImageReference(instance.runtimeCompiledProvisionSpec, assetIds, scopedIds) ? ['runtime'] : []),
        ...(containsImageReference(instance.draftScenarioTemplateSpec, assetIds, scopedIds) ||
          containsImageReference(instance.draftCompiledProvisionSpec, assetIds, scopedIds) ? ['draft'] : []),
        ...(containsImageReference(instance.resourceSummary, assetIds, scopedIds) ? ['resource-summary'] : []),
        ...(containsImageReference(sourceVersions[index], assetIds, scopedIds) ? ['unfrozen-source-version'] : []),
      ];
      if (basis.length > 0) instanceBasis.set(instance.id, basis);
      return basis.length > 0;
    });

    const templates = await this.prisma.rangeTemplate.findMany({
      include: { currentDraftVersion: true, currentPublishedVersion: true },
      orderBy: { createdAt: 'desc' },
    }) as unknown as RangeTemplateRecord[];
    const referencingTemplates: typeof templates = [];
    const templateBasis = new Map<string, string[]>();
    for (const template of templates) {
      const draft = template.currentDraftVersion ?? (template.currentDraftVersionId
        ? await this.prisma.rangeTemplateVersion.findUnique({ where: { id: template.currentDraftVersionId } }) as unknown as RangeTemplateVersionRecord | null : null);
      const published = template.currentPublishedVersion ?? (template.currentPublishedVersionId
        ? await this.prisma.rangeTemplateVersion.findUnique({ where: { id: template.currentPublishedVersionId } }) as unknown as RangeTemplateVersionRecord | null : null);
      // Owners consume the current draft; other users consume the current public version, never historical versions.
      const consumedVersions = [{ version: draft ?? published,
        basis: draft ? 'current-draft' : published
          ? template.visibility === 'platform' ? 'current-publication' : 'published-fallback' : 'legacy-current' }];
      if (template.visibility === 'platform' && published && draft) consumedVersions.push({ version: published, basis: 'current-publication' });
      const basis = consumedVersions.filter(({ version }) => {
        const region = topologyRegion(version?.scenarioTemplateSpec ?? template.scenarioTemplateSpec) ?? topologyRegion(version?.compiledProvisionSpec ?? template.compiledProvisionSpec);
        const scopedIds = region && region !== snapshot.regionId ? new Set<string>() : imageIds;
        return [
        version?.topologySpec ?? template.topologySpec,
        version?.topologyGraph ?? template.topologyGraph,
        version?.scenarioTemplateSpec ?? template.scenarioTemplateSpec,
        version?.compiledProvisionSpec ?? template.compiledProvisionSpec,
        version?.compiledSpec ?? template.compiledSpec,
      ].some(value => containsImageReference(value, assetIds, scopedIds));
      }).map(({ basis }) => basis);
      if (basis.length > 0) {
        referencingTemplates.push(template);
        templateBasis.set(template.id, basis);
      }
    }

    if (referencingInstances.length === 0 && referencingTemplates.length === 0) {
      return;
    }

    const references = [
      ...referencingInstances.slice(0, 3).map((instance) => `实例“${instance.name}”`),
      ...referencingTemplates.slice(0, 3).map((template) => `模板“${template.name}”`),
    ];
    const omitted = referencingInstances.length + referencingTemplates.length - references.length;
    const suffix = omitted > 0 ? ` 等 ${omitted + references.length} 个引用` : '';
    const remedies = [
      ...(referencingTemplates.length > 0
        ? ['请在相关模板中替换镜像并检测保存；若已发布版本仍引用，还需重新发布或回退为私有。'] : []),
      ...(referencingInstances.length > 0
        ? ['请替换相关实例运行或草稿中的镜像并应用变更，或销毁相关实例。'] : []),
    ];

    throw new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      message: `镜像仍被${references.join('、')}${suffix}引用。${remedies.join('')}完成后再删除云端自定义镜像。`,
      ...(currentUser?.role === 'admin' ? { references: [
        ...referencingInstances.map((instance) => ({ kind: 'instance', id: instance.id, name: instance.name,
          ownerId: instance.ownerUserId, basis: instanceBasis.get(instance.id) })),
        ...referencingTemplates.map((template) => ({ kind: 'template', id: template.id, name: template.name,
          ownerId: template.ownerUserId, basis: templateBasis.get(template.id) })),
      ] } : {}),
    });
  }

  private isSnapshotInScope(
    snapshot: CloudImageSnapshotRecord,
    accountContext: {
      provider: string;
      accountUid: string | null;
      defaultRegion: string;
    },
  ) {
    return (
      snapshot.provider === accountContext.provider &&
      snapshot.accountUid === accountContext.accountUid &&
      Boolean(accountContext.accountUid || snapshot.regionId === accountContext.defaultRegion)
    );
  }

  private isPlatformAssetInScope(
    asset: PlatformImageAssetRecord,
    accountContext: {
      provider: string;
      accountUid: string | null;
      defaultRegion: string;
    },
  ) {
    return (
      asset.provider === accountContext.provider &&
      asset.accountUid === accountContext.accountUid &&
      Boolean(accountContext.accountUid || asset.regionId === accountContext.defaultRegion)
    );
  }

  private async syncScope(
    scope: CloudImageScope,
    imageOwnerAlias: 'system' | 'self',
  ): Promise<ImageCatalogScopePayload> {
    const accountContext = await this.selectedContext();
    const workspace = getCurrentCloudWorkspaceScope();
    if (workspace && !('system' in workspace) && (workspace.isReadOnly || workspace.provider !== accountContext.provider || workspace.accountUid !== accountContext.accountUid)) {
      throw new ForbiddenException('该工作空间不能同步云镜像。');
    }
    if (!accountContext.accountUid) throw new BadRequestException('请先验证云账号，再同步区域镜像。');
    const key = JSON.stringify([workspace && !('system' in workspace) ? workspace.cloudWorkspaceId : null, accountContext.provider, accountContext.accountUid, accountContext.accessKeyId, scope]);
    const pending = this.pendingSyncs.get(key);
    if (pending) return pending;
    const work = this.syncRegions(accountContext, scope, imageOwnerAlias);
    this.pendingSyncs.set(key, work);
    try { return await work; } finally { this.pendingSyncs.delete(key); }
  }

  private async syncRegions(account: Awaited<ReturnType<ImageCatalogService['selectedContext']>>, scope: CloudImageScope, imageOwnerAlias: 'system' | 'self') {
    const regions = await listCloudRegions(account.provider, account, account.defaultRegion).catch(() => {
      throw new BadGatewayException('无法取得云厂商区域目录，请检查 DescribeRegions 查询权限与网络后重试。');
    });
    const failures = new Map<string, unknown>();
    const queue = regions.values();
    await Promise.all(Array.from({ length: Math.min(4, regions.length) }, async () => {
      for (const regionId of queue) {
        try {
          const observedAt = new Date();
          const snapshots = await this.readRegionImages({ ...account, defaultRegion: regionId }, scope, imageOwnerAlias, observedAt);
          await this.adminTx.reconcileImageSnapshots({ provider: account.provider, accountUid: account.accountUid, regionId, scope, snapshots, observedAt });
        } catch (error) { failures.set(regionId, error); }
      }
    }));
    const syncedRegions = regions.filter(id => !failures.has(id));
    if (!syncedRegions.length) {
      if (regions.length === 1) throw failures.get(regions[0]);
      throw new BadGatewayException('所有区域的镜像同步均失败，已保留原目录。请核对镜像查询权限后重试。');
    }
    return { ...await this.listScope(scope), sync: { syncedRegions, failedRegions: regions.filter(id => failures.has(id)) } };
  }

  private async readRegionImages(accountContext: Awaited<ReturnType<ImageCatalogService['selectedContext']>>, scope: CloudImageScope,
    imageOwnerAlias: 'system' | 'self', lastSyncedAt: Date): Promise<UpsertImageSnapshotInput[]> {
    if (accountContext.provider === 'openstack') {
      const client = createOpenStackImageClient(accountContext, accountContext.defaultRegion);
      const primaryImages = await client.listImages({ status: 'active' }, accountContext.defaultRegion);
      const communityImages =
        scope === 'public'
          ? await client
              .listImages({ status: 'active', visibility: 'community' }, accountContext.defaultRegion)
              .catch(() => [] as OpenStackImage[])
          : [];
      const projectId = extractOpenStackProjectId(accountContext);
      const snapshots: UpsertImageSnapshotInput[] = [];
      const primarySeen = new Set<string>();
      for (const image of primaryImages) {
        if (!image.id?.trim()) {
          throw new BadGatewayException('OpenStack Glance 镜像缺少有效 ID。');
        }
        if (primarySeen.has(image.id)) {
          throw new BadGatewayException('OpenStack Glance 镜像列表存在重复 ID。');
        }
        primarySeen.add(image.id);
        if (!isOpenStackImageActiveStatus(image.status)) continue;
        if (classifyOpenStackImageScope(image, projectId) !== scope) continue;
        snapshots.push(mapOpenStackImageToSnapshot(image, lastSyncedAt));
      }
      for (const image of communityImages) {
        if (!image.id?.trim() || primarySeen.has(image.id)) continue;
        primarySeen.add(image.id);
        if (!isOpenStackImageActiveStatus(image.status)) continue;
        if (classifyOpenStackImageScope(image, projectId) !== scope) continue;
        snapshots.push(mapOpenStackImageToSnapshot(image, lastSyncedAt));
      }
      return snapshots;
    }
    const snapshots: UpsertImageSnapshotInput[] = [];

    let pageNumber = 1;
    let totalCount = 0;
    let expectedTotal: number | undefined;

    do {
      const response = await this.describeImagesPage({
        accessKeyId: accountContext.accessKeyId,
        accessKeySecret: accountContext.accessKeySecret,
        regionId: accountContext.defaultRegion,
        imageOwnerAlias,
        pageNumber,
      });

      snapshots.push(
        ...this.normalizeImages(response).map((image) => ({
          imageId: image.ImageId ?? '',
          sourceImageName: image.ImageName ?? image.ImageId ?? '',
          osType: image.OSType ?? null,
          platform: image.Platform ?? null,
          architecture: image.Architecture ?? null,
          minimumSystemDiskSize: aliyunImageMinimumSystemDiskSize({ ...image, DiskDeviceMappings: {
            DiskDeviceMapping: Array.isArray(image.DiskDeviceMappings?.DiskDeviceMapping) ? image.DiskDeviceMappings.DiskDeviceMapping : image.DiskDeviceMappings?.DiskDeviceMapping ? [image.DiskDeviceMappings.DiskDeviceMapping] : [],
          } }),
          status: this.buildSnapshotStatus(image),
          isAvailable: image.Status === 'Available',
          lastSyncedAt,
        })),
      );

      totalCount = cloudPage(response, pageNumber, ALICLOUD_PAGE_SIZE, this.normalizeImages(response).length);
      if (expectedTotal !== undefined && expectedTotal !== totalCount) throw new Error('Cloud image list changed during pagination; cached sources were retained');
      expectedTotal = totalCount;
      if (!Number.isSafeInteger(totalCount) || totalCount < 0 || (!this.normalizeImages(response).length && snapshots.length < totalCount)) throw new Error('Invalid image catalog pagination; cached sources were retained');
      pageNumber += 1;
    } while ((pageNumber - 1) * ALICLOUD_PAGE_SIZE < totalCount);

    if (snapshots.length !== totalCount || new Set(snapshots.map(item => item.imageId)).size !== snapshots.length || snapshots.some(item => !item.imageId || !item.status)) throw new Error('Incomplete image catalog result; cached sources were retained');
    return snapshots;
  }

  private async describeImagesPage(input: {
    accessKeyId: string;
    accessKeySecret: string;
    regionId: string;
    imageOwnerAlias: 'system' | 'self';
    pageNumber: number;
  }): Promise<AliyunDescribeImagesResponse> {
    return this.performAliyunRpcRequest<AliyunDescribeImagesResponse>({
      accessKeyId: input.accessKeyId,
      accessKeySecret: input.accessKeySecret,
      regionId: input.regionId,
      action: 'DescribeImages',
      parameters: {
        ImageOwnerAlias: input.imageOwnerAlias,
        PageNumber: String(input.pageNumber),
        PageSize: String(ALICLOUD_PAGE_SIZE),
        Status: 'ALL',
      },
    });
  }

  private async describeImageById(
    imageId: string,
    accountContext: Awaited<ReturnType<SystemConfigService['getSelectedAccountContext']>>,
  ) {
    if (accountContext.provider === 'openstack') {
      const client = createOpenStackImageClient(accountContext, accountContext.defaultRegion);
      const image = await client.getImage(imageId, accountContext.defaultRegion);
      const normalizedStatus = image?.status.trim().toLowerCase();
      if (!image || normalizedStatus === 'deleted' || normalizedStatus === 'pending_delete') {
        return null;
      }
      return {
        ImageId: image.id,
        ImageName: image.name,
        Status: normalizeOpenStackImageStatus(image.status),
        OpenStackImage: image,
      };
    }
    const response = await this.performAliyunRpcRequest<AliyunDescribeImagesResponse>({
      accessKeyId: accountContext.accessKeyId,
      accessKeySecret: accountContext.accessKeySecret,
      regionId: accountContext.defaultRegion,
      action: 'DescribeImages',
      parameters: {
        ImageId: imageId,
        Status: 'ALL',
        PageNumber: '1',
        PageSize: '100',
      },
    });

    const items = this.normalizeImages(response);
    if (cloudPage(response, 1, 100, items.length) !== items.length || items.length > 1 || items.some(item => item.ImageId !== imageId || !item.Status)) throw new Error('Invalid exact image query');
    return items[0] ?? null;
  }

  private async performAliyunRpcRequest<ResponsePayload>(input: {
    accessKeyId: string;
    accessKeySecret: string;
    regionId: string;
    action: string;
    parameters?: Record<string, string>;
  }): Promise<ResponsePayload> {
    return imageRpc<ResponsePayload>({ accessKeyId: input.accessKeyId, accessKeySecret: input.accessKeySecret, regionId: input.regionId }, input.action, input.parameters);
  }

  private normalizeImages(response: AliyunDescribeImagesResponse) {
    const items = cloudItems<AliyunImage>(response, 'Images', 'Image');
    if (items.some(item => typeof item.ImageId !== 'string' || !item.ImageId.trim() || typeof item.Status !== 'string' || !item.Status.trim())) throw new BadGatewayException('Invalid cloud image identity/status');
    return items;
  }

  private buildSnapshotStatus(image: AliyunImage) {
    const status = image.Status?.trim();
    const progress = image.Progress?.trim();

    if (!status) {
      return null;
    }

    if (progress && progress !== '100%' && status !== 'Available') {
      return `${status} ${progress}`;
    }

    return status;
  }

}
