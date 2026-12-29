'use client';

import { MoreHorizontal } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { TableRow } from '@/components/ui/table';
import { cloudRegionLabel } from '@/lib/cloud-region-label';
import type { ImageImportJob, ImageSnapshot, PlatformContainerImage, PlatformImageAsset, PlatformImageTag } from '@/lib/admin-types';
import { ImageTableName } from '../image-table-name';
import { AdminDataTableCell, AdminDataTableText, type AdminDataColumn } from '../shared/admin-data-table';
import { ImageTagsDropdown } from './image-tag-controls';
import {
  acrMatchLabels,
  canCreateInstanceFromAsset,
  formatCloudImageStatusText,
  formatImageStatus,
  getPlatformAssetCreator,
  type ImageCenterConfirmState,
} from './image-center-helpers';

export function ImageAssetRows({
  items,
  columns,
  visible,
  view,
  creator,
  currentUserId,
  highlightedAssetId,
  isAdmin,
  isOpenStack,
  isReadOnly,
  canProvision,
  canExportImage,
  canWriteImages,
  canPublishImages,
  canDeleteImages,
  canManageCloud,
  canCreateInstances,
  canCheckImportStatus,
  pendingActionKeys,
  platformImageTags,
  importingAssetIds,
  onCreateInstance,
  onCreateTag,
  onSaveTags,
  onPublish,
  onUnpublish,
  onRename,
  onEditGlance,
  onExportImage,
  onConfirm,
}: {
  items: PlatformImageAsset[];
  columns: readonly AdminDataColumn[];
  visible: readonly AdminDataColumn[];
  view: 'platform' | 'mine';
  creator?: 'me';
  currentUserId?: string;
  highlightedAssetId?: string;
  isAdmin: boolean;
  isOpenStack: boolean;
  isReadOnly: boolean;
  canProvision: boolean;
  canExportImage: boolean;
  canWriteImages: boolean;
  canPublishImages: boolean;
  canDeleteImages: boolean;
  canManageCloud: boolean;
  canCreateInstances: boolean;
  canCheckImportStatus: boolean;
  pendingActionKeys: string[];
  platformImageTags: PlatformImageTag[];
  importingAssetIds: ReadonlySet<string>;
  onCreateInstance: (asset: PlatformImageAsset) => void;
  onCreateTag: (name: string) => Promise<PlatformImageTag>;
  onSaveTags: (asset: PlatformImageAsset, tagIds: string[]) => Promise<void>;
  onPublish: (asset: PlatformImageAsset) => void;
  onUnpublish: (asset: PlatformImageAsset) => void;
  onRename: (asset: PlatformImageAsset) => void;
  onEditGlance: (asset: PlatformImageAsset) => void;
  onExportImage: (asset: PlatformImageAsset) => void;
  onConfirm: (state: ImageCenterConfirmState) => void;
}) {
  const showRegion = visible.some((c) => c.id === 'region');
  const showTags = visible.some((c) => c.id === 'tags');
  const showStatus = visible.some((c) => c.id === 'status');
  const [nameColumn, typeColumn, imageIdColumn, region, tagsColumn] = columns;
  const statusColumn = columns.find((c) => c.id === 'status');
  const createdByColumn = columns.find((c) => c.id === 'createdBy');
  const actionsColumn = columns.find((c) => c.id === 'actions');

  return (
    <>
      {items.map((asset) => {
        const sourceView = creator ? (asset.ownerUserId === currentUserId ? 'mine' : 'platform') : view;
        const isPending = [
          `rename:platform:${asset.id}`,
          `${asset.visibility === 'platform' ? 'unpublish' : 'publish'}:platform:${asset.id}`,
          `tags:platform:${asset.id}`,
          `remove:platform:${asset.id}`,
        ].some((k) => pendingActionKeys.includes(k));
        const canManageRow = !isReadOnly && (sourceView === 'platform' ? isAdmin && asset.canManage !== false : asset.canManage !== false);
        const canToggleVisibility = canPublishImages && (asset.canChangeVisibility ?? Boolean(asset.ownerUserId));
        const canManageTags = canManageRow && canWriteImages;
        const isImporting = importingAssetIds.has(asset.id) || importingAssetIds.has(`${asset.regionId}:${asset.imageId}`) || /^Creating\b/i.test(asset.sourceSnapshotStatus?.trim() ?? '');
        const canCreate = canCreateInstances && !isReadOnly && canProvision && canCreateInstanceFromAsset(asset);
        const regionName = cloudRegionLabel(asset.regionId);
        const visibility = asset.visibility === 'platform' ? '已发布' : '私有';
        const summary = [!showRegion && '虚拟机', !showRegion && regionName, statusColumn && !showStatus && visibility].filter(Boolean).join(' · ');
        const tags = (
          <ImageTagsDropdown
            asset={asset}
            availableTags={platformImageTags}
            compact={!showTags}
            canCreateTags={canManageCloud && sourceView === 'platform'}
            canManage={canManageTags}
            onCreateTag={onCreateTag}
            onSave={onSaveTags}
          />
        );

        return (
          <TableRow key={asset.id} data-home-resource-id={asset.id} data-state={asset.id === highlightedAssetId ? 'selected' : undefined} tabIndex={asset.id === highlightedAssetId ? -1 : undefined}>
            <AdminDataTableCell className="font-medium" column={nameColumn!}>
              <ImageTableName name={asset.displayName} summary={summary} details={{ 镜像类型: '虚拟机', '镜像 ID': asset.imageId, 区域: regionName, 创建人: getPlatformAssetCreator(asset), 标签: asset.tags.map((t) => t.name).join('、') || '无' }}>
                {!showTags && canManageTags && tags}
              </ImageTableName>
              {sourceView === 'mine' && isImporting ? (
                <span className="block text-xs text-muted-foreground">
                  {asset.sourceSnapshotStatus ? formatCloudImageStatusText(asset.sourceSnapshotStatus, false) : '导入中'}
                </span>
              ) : null}
            </AdminDataTableCell>
            <AdminDataTableCell column={typeColumn!}>虚拟机</AdminDataTableCell>
            <AdminDataTableCell className="font-mono text-xs text-muted-foreground" column={imageIdColumn!}>{asset.imageId}</AdminDataTableCell>
            <AdminDataTableCell column={region!}><AdminDataTableText tooltipContent={asset.regionId}>{regionName}</AdminDataTableText></AdminDataTableCell>
            <AdminDataTableCell column={tagsColumn!}>{showTags && tags}</AdminDataTableCell>
            <AdminDataTableCell column={createdByColumn!}>{getPlatformAssetCreator(asset)}</AdminDataTableCell>
            {statusColumn ? (
              <AdminDataTableCell column={statusColumn}>
                <Badge data-dense-tone={asset.visibility === 'platform' ? 'success' : undefined} variant={asset.visibility === 'platform' ? 'default' : 'secondary'}>
                  {visibility}
                </Badge>
              </AdminDataTableCell>
            ) : null}
            {actionsColumn ? (
              <AdminDataTableCell column={actionsColumn}>
                <div className="inline-flex flex-nowrap! items-center justify-start gap-1">
                  {canCreate ? (
                    <Button aria-label={`创建实例 ${asset.displayName}`} onClick={() => onCreateInstance(asset)} size="sm" type="button" variant="outline">创建实例</Button>
                  ) : null}
                  {canManageRow && (canWriteImages || canToggleVisibility || (sourceView === 'mine' && canDeleteImages)) && !isImporting ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button id={`platform-image-actions-${asset.id}`} aria-label="更多操作" disabled={isPending || !canCheckImportStatus} size="icon-sm" type="button" variant="ghost">
                          <MoreHorizontal aria-hidden="true" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {sourceView === 'mine' && canToggleVisibility ? (
                          <DropdownMenuItem
                            disabled={isPending || (asset.visibility !== 'platform' && !canCreateInstanceFromAsset(asset))}
                            onSelect={() => (asset.visibility === 'platform' ? onUnpublish(asset) : onPublish(asset))}
                          >
                            {asset.visibility === 'platform' ? '回退为私有' : '发布到平台'}
                          </DropdownMenuItem>
                        ) : null}
                        {canWriteImages ? <DropdownMenuItem onSelect={() => onRename(asset)}>重命名</DropdownMenuItem> : null}
                        {isOpenStack && canWriteImages ? <DropdownMenuItem onSelect={() => onEditGlance(asset)}>硬件属性</DropdownMenuItem> : null}
                        {isOpenStack && canExportImage ? <DropdownMenuItem onSelect={() => onExportImage(asset)}>导出镜像</DropdownMenuItem> : null}
                        {sourceView === 'platform' ? (
                          canToggleVisibility ? (
                            <DropdownMenuItem variant="destructive" onSelect={() => onConfirm({ type: 'unpublish-platform', asset })}>删除(回退为私有)</DropdownMenuItem>
                          ) : null
                        ) : canDeleteImages ? (
                          <DropdownMenuItem variant="destructive" onSelect={() => onConfirm({ type: 'remove-platform', asset })}>
                            {asset.sourceScope === 'public' ? '移除收录' : '删除'}
                          </DropdownMenuItem>
                        ) : null}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                </div>
              </AdminDataTableCell>
            ) : null}
          </TableRow>
        );
      })}
    </>
  );
}

export function ImageContainerRows({
  items,
  columns,
  visible,
  canManageCloud,
  isReadOnly,
  pendingActionKeys,
  onConfirm,
}: {
  items: PlatformContainerImage[];
  columns: readonly AdminDataColumn[];
  visible: readonly AdminDataColumn[];
  canManageCloud: boolean;
  isReadOnly: boolean;
  pendingActionKeys: string[];
  onConfirm: (state: ImageCenterConfirmState) => void;
}) {
  const [nameColumn, typeColumn, imageIdColumn, region, tagsColumn, createdByColumn, actionsColumn] = columns;
  return (
    <>
      {items.map((asset) => {
        const fallbackRepoTag = 'repository' in asset && typeof (asset as { repository?: unknown }).repository === 'string'
          ? `${(asset as { repository: string; tag?: string }).repository}:${(asset as { tag?: string }).tag || 'latest'}`
          : '';
        const displayName = asset.displayName?.trim() || fallbackRepoTag || asset.id;
        return (
          <TableRow key={`container:${asset.id}`}>
            <AdminDataTableCell className="font-medium" column={nameColumn!}>
              <ImageTableName
                name={displayName}
                summary={visible.some((c) => c.id === 'type') ? undefined : '容器'}
                details={{ 镜像类型: '容器', 创建人: asset.creator || '—', 'ACR 匹配': asset.acrMatch ? acrMatchLabels[asset.acrMatch] : '—' }}
              />
            </AdminDataTableCell>
            <AdminDataTableCell column={typeColumn!}><span title={asset.acrMatch ? acrMatchLabels[asset.acrMatch] : undefined}>容器</span></AdminDataTableCell>
            <AdminDataTableCell column={imageIdColumn!}>—</AdminDataTableCell>
            <AdminDataTableCell column={region!}>—</AdminDataTableCell>
            <AdminDataTableCell column={tagsColumn!}>—</AdminDataTableCell>
            <AdminDataTableCell column={createdByColumn!}>{asset.creator || '—'}</AdminDataTableCell>
            {actionsColumn ? (
              <AdminDataTableCell column={actionsColumn}>
                {canManageCloud && !isReadOnly ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button aria-label={`更多操作 ${displayName}`} disabled={pendingActionKeys.includes(`remove:container:${asset.id}`)} size="icon-sm" type="button" variant="ghost">
                        <MoreHorizontal aria-hidden="true" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem variant="destructive" onSelect={() => onConfirm({ type: 'remove-container', asset })}>移除收录</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : null}
              </AdminDataTableCell>
            ) : null}
          </TableRow>
        );
      })}
    </>
  );
}

export function ImageScopeRows({
  scope,
  snapshots,
  columns,
  visible,
  collectedImageIds,
  imageImportJobs,
  canManageCloud,
  canWriteImages,
  canDeleteImages,
  isReadOnly,
  canCheckImportStatus,
  pendingActionKeys,
  onCollect,
  onDeleteCustom,
}: {
  scope: 'custom' | 'public';
  snapshots: ImageSnapshot[];
  columns: readonly AdminDataColumn[];
  visible: readonly AdminDataColumn[];
  collectedImageIds: ReadonlySet<string>;
  imageImportJobs: ImageImportJob[];
  canManageCloud: boolean;
  canWriteImages: boolean;
  canDeleteImages: boolean;
  isReadOnly: boolean;
  canCheckImportStatus: boolean;
  pendingActionKeys: string[];
  onCollect: (snapshot: ImageSnapshot) => void;
  onDeleteCustom: (snapshot: ImageSnapshot) => void;
}) {
  const showRegion = visible.some((c) => c.id === 'region');
  const showStatus = visible.some((c) => c.id === 'status');
  const [nameColumn, imageIdColumn, region, osColumn, statusColumn, actionsColumn] = columns;

  return (
    <>
      {snapshots.map((snapshot) => {
        const isCollected = collectedImageIds.has(`${snapshot.regionId}:${snapshot.imageId}`);
        const isCollectPending = pendingActionKeys.includes(`collect:${snapshot.id}`);
        const isDeletePending = pendingActionKeys.includes(`delete:custom:${snapshot.id}`);
        const regionName = cloudRegionLabel(snapshot.regionId);
        const system = snapshot.platform?.trim() || snapshot.osType?.trim() || '—';
        const status = snapshot.status === 'Deleted' && snapshot.ownedSnapshotCleanup ? '快照待回收' : formatImageStatus(snapshot);
        const isImportingSnapshot = imageImportJobs.some(
          (job) => job.status === 'importing' && (job.sourceSnapshotId === snapshot.id || (job.regionId === snapshot.regionId && job.imageId === snapshot.imageId)),
        );

        return (
          <TableRow key={snapshot.id}>
            <AdminDataTableCell className="font-medium" column={nameColumn!}>
              <ImageTableName
                name={snapshot.sourceImageName}
                summary={showStatus ? undefined : `${showRegion ? system : regionName} · ${status}`}
                details={{ '镜像 ID': snapshot.imageId, 区域: regionName, 操作系统: system, 状态: status }}
              />
            </AdminDataTableCell>
            <AdminDataTableCell className="font-mono text-xs text-muted-foreground" column={imageIdColumn!}>{snapshot.imageId}</AdminDataTableCell>
            <AdminDataTableCell column={region!}><AdminDataTableText tooltipContent={snapshot.regionId}>{regionName}</AdminDataTableText></AdminDataTableCell>
            <AdminDataTableCell column={osColumn!}><AdminDataTableText>{system}</AdminDataTableText></AdminDataTableCell>
            <AdminDataTableCell column={statusColumn!}>
              <Badge data-dense-tone={snapshot.isAvailable ? 'success' : /^Creating\b/i.test(snapshot.status ?? '') ? 'warning' : undefined} variant={snapshot.isAvailable ? 'default' : 'secondary'}>
                {status}
              </Badge>
            </AdminDataTableCell>
            {actionsColumn ? (
              <AdminDataTableCell column={actionsColumn}>
                <div className="inline-flex flex-nowrap! items-center justify-start gap-1">
                  {canManageCloud && canWriteImages && !isReadOnly ? (
                    <Button
                      disabled={isCollected || isCollectPending || !snapshot.isAvailable || !canCheckImportStatus || isImportingSnapshot}
                      aria-label={`${isCollected ? '已收录' : '收录到平台'} ${snapshot.sourceImageName}`}
                      onClick={() => onCollect(snapshot)}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      {isCollected ? '已收录' : '收录到平台'}
                    </Button>
                  ) : null}
                  {scope === 'custom' && canManageCloud && canDeleteImages && !isReadOnly && canCheckImportStatus && !isImportingSnapshot ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button aria-label={`更多操作 ${snapshot.sourceImageName}`} disabled={isDeletePending} size="icon-sm" type="button" variant="ghost">
                          <MoreHorizontal aria-hidden="true" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem
                          disabled={isDeletePending}
                          aria-label={`${snapshot.status === 'Deleted' && snapshot.ownedSnapshotCleanup ? '回收快照' : '删除'} ${snapshot.sourceImageName}`}
                          onSelect={() => onDeleteCustom(snapshot)}
                          variant="destructive"
                        >
                          {snapshot.status === 'Deleted' && snapshot.ownedSnapshotCleanup ? '回收快照' : '删除'}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                </div>
              </AdminDataTableCell>
            ) : null}
          </TableRow>
        );
      })}
    </>
  );
}
