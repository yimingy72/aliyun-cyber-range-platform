'use client';

import { AsyncContentState } from './shared/async-content-state';
import { useAdminRouter } from '@/components/admin/shared/admin-route-link';
import { ContentActivity } from '@/components/admin/shared/content-activity';
import { cloudRegionLabel } from '@/lib/cloud-region-label';

import { ImageRenameDialog } from './resource-metadata-dialogs';
import { ImageTableName, imageIdColumn, imageNameColumn, imageTypeColumn } from './image-table-name';

import { WorkbenchResourceContext } from './shared/workbench-resource-context';
import { AdminNotice } from './shared/admin-notice';
import { AdminActionNotice } from './shared/admin-action-notice';
import React from 'react';
import dynamic from 'next/dynamic';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, MoreHorizontal, RefreshCw, Upload } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { canUseRangePermission } from '@/lib/admin-modules';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Label } from '@/components/ui/label';
import { TableCell, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent } from '@/components/ui/tabs';
import { Checkbox } from '@/components/ui/checkbox';

import {
  collectPlatformImage,
  completeImageImport,
  createPlatformImageTag,
  deletePlatformImageTag,
  createImageImport,
  deleteCustomImageSnapshot,
  fetchCustomImageCatalogScope,
  fetchCloudAccountContexts,
  fetchImageImportJobs,
  fetchPlatformImageTags,
  fetchPlatformContainerImages,
  fetchPlatformImages,
  fetchPublicImageCatalogScope,
  publishPlatformImage,
  removePlatformImage,
  deleteOwnedPlatformImage,
  removePlatformContainerImage,
  renamePlatformImage,
  retryImageImport,
  setPlatformImageTags,
  syncCustomImages,
  syncPublicImages,
  unpublishPlatformImage,
} from '../../lib/admin-api';
import { useAdminScreenCache } from '../../lib/admin-screen-cache';
import { isUnauthorizedAdminError } from '../../lib/admin-screen';
import type {
  ImageCatalogScopePayload,
  ImageSnapshot,
  CloudAccountContext,
  ImageImportJob,
  PlatformImageAsset,
  PlatformContainerImage,
  PlatformImageAssetListPayload,
  PlatformImageTag,
} from '../../lib/admin-types';
import {
  AdminPaginationControls,

  getPagination,
  useAdminPageSize,
} from './admin-pagination';
import { ReadAdminRouteQuery, useAdminRouteIsActive, type AdminRouteQuery } from './admin-page-cache';
import { AdminPageHeader } from './shared/admin-page-header';
import { imageSourceIcons } from './shared/admin-workbench-icon';
import { AdminSelectField } from './shared/admin-select-field';
import {
  AdminDataTable,
  AdminDataTableCell,
  AdminDataTableRevalidationNotice,
  AdminDataTableState,
  AdminDataTableText,
  type AdminDataColumn,
} from './shared/admin-data-table';
import { AdminListToolbar, AdminListViewTabs } from './shared/admin-list-toolbar';
import { AdminDialog, AdminConfirmationDialog, type AdminDialogSize } from './shared/admin-dialog';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { TableLoadingState } from './shared/table-loading-state';
import { deferAdminScreen } from './shared/defer-admin-screen';
import { useAdminSession } from './use-admin-session';
import { useCloudWorkspace } from './cloud-workspace-provider';
import { cloudProviderLabel } from './cloud-workspace-provider';
import { readCloudWorkspaceSelection } from '@/lib/cloud-workspace-selection';
import {
  DEFAULT_GLANCE_PROPERTY_FORM,
  OpenStackGlancePropertiesDialog,
  OpenStackGlancePropertyFields,
  OpenStackImageExportsDialog,
  uploadOpenStackImageFile,
  type GlancePropertyFormValues,
} from './openstack-image-dialogs';
import { OpenStackContainerImagesView } from './openstack-container-images-view';

const PackedImageTasksDialog = dynamic(() => import('./packed-image-tasks-dialog').then(module => module.PackedImageTasksDialog));
const AcrImageCatalogView = deferAdminScreen(() => import('./acr-image-catalog').then(module => module.AcrImageCatalogView));
const MogongImageCatalogView = deferAdminScreen(() => import('./mogong-image-catalog').then(module => module.MogongImageCatalogView));

type ImageCenterScreenProps = {
  apiBaseUrl?: string;
};

type ActiveTab = 'platform' | 'mine' | 'custom' | 'public';
type TabPageMap = Record<ActiveTab, number>;
type TabErrorMap = Partial<Record<ActiveTab, string>>;
type ImageCenterMineSnapshot = {
  assets: PlatformImageAsset[];
  jobs: ImageImportJob[];
};
type ImageCenterConfirmState =
  | { type: 'remove-platform' | 'unpublish-platform'; asset: PlatformImageAsset }
  | { type: 'remove-container'; asset: PlatformContainerImage }
  | { type: 'delete-custom'; snapshot: ImageSnapshot; deleteOwnedSnapshots: boolean }
  | null;
type ImageImportDialogDraft = {
  file: File | null;
  displayName: string;
  defaultHostName: string;
  defaultPassword: string;
  description: string;
  osType: 'linux' | 'windows';
  platform: string;
  osVersion: string;
  architecture: 'x86_64' | 'arm64';
  bootMode: 'BIOS' | 'UEFI';
  imageFormat: 'qcow2' | 'raw' | 'vhd' | 'vmdk' | 'iso';
  systemDiskSize: string;
  glance: GlancePropertyFormValues;
};

const acrMatchLabels = {
  matched: 'ACR 已匹配', candidate: 'ACR 候选待确认', ambiguous: 'ACR 有多个候选', unmatched: 'ACR 未匹配', not_checked: 'ACR 待同步',
};

const regionColumn: AdminDataColumn = { id: 'region', label: '区域', priority: 'secondary', width: '9%', minWidth: '5.5rem' };
const PLATFORM_COLUMNS: readonly AdminDataColumn[] = [
  { ...imageNameColumn, width: '22%', minWidth: '9.5rem' },
  { ...imageTypeColumn, width: '8%', minWidth: '5rem' },
  { ...imageIdColumn, width: '20%', minWidth: '11.5rem' },
  regionColumn,
  { id: 'tags', label: '标签', priority: 'tertiary', width: '15%', minWidth: '8.5rem' },
  { id: 'createdBy', label: '创建人', priority: 'detail', width: '12%', minWidth: '6.5rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '14%', minWidth: '9.5rem' },
];

const ASSET_COLUMNS: readonly AdminDataColumn[] = [
  { ...imageNameColumn, width: '21%', minWidth: '9rem' },
  { ...imageTypeColumn, width: '7%', minWidth: '4.75rem' },
  { ...imageIdColumn, width: '19%', minWidth: '11rem' },
  { ...regionColumn, width: '8%', minWidth: '5rem' },
  { id: 'tags', label: '标签', priority: 'tertiary', width: '13%', minWidth: '8rem' },
  { id: 'createdBy', label: '创建人', priority: 'detail', width: '10%', minWidth: '6.5rem' },
  { id: 'status', label: '状态', priority: 'tertiary', width: '8%', minWidth: '5.5rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '14%', minWidth: '9.5rem' },
];

const CLOUD_IMAGE_COLUMNS: readonly AdminDataColumn[] = [
  { ...imageNameColumn, width: '28%', minWidth: '10rem' },
  { ...imageIdColumn, width: '22%', minWidth: '11.5rem' },
  { ...regionColumn, width: '10%', minWidth: '5.5rem' },
  { id: 'os', label: '操作系统', priority: 'tertiary', width: '16%', minWidth: '8.5rem' },
  { id: 'status', label: '状态', priority: 'tertiary', width: '10%', minWidth: '6rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '14%', minWidth: '10rem' },
];
const PUBLIC_IMAGE_COLUMNS = CLOUD_IMAGE_COLUMNS.map(column => column.id === 'actions' ? { ...column, minWidth: '8.5rem' } : column);

function createImageImportDraft(provider: 'alibaba_cloud' | 'tencent_cloud' | 'openstack' = 'alibaba_cloud'): ImageImportDialogDraft {
  return {
    file: null,
    displayName: '',
    defaultHostName: '',
    defaultPassword: '',
    description: '',
    osType: 'linux',
    platform: '',
    osVersion: '',
    architecture: 'x86_64',
    bootMode: 'BIOS',
    imageFormat: 'qcow2',
    systemDiskSize: provider === 'tencent_cloud' ? '50' : provider === 'openstack' ? '20' : '40',
    glance: { ...DEFAULT_GLANCE_PROPERTY_FORM },
  };
}

function inferImageFormat(
  fileName: string,
  provider: 'alibaba_cloud' | 'tencent_cloud' | 'openstack' = 'alibaba_cloud',
): ImageImportDialogDraft['imageFormat'] | null {
  const extension = fileName.trim().split('.').pop()?.toLowerCase();

  if (extension === 'qcow2' || extension === 'raw' || extension === 'vhd') {
    return extension;
  }
  if (provider === 'openstack' && (extension === 'vmdk' || extension === 'iso')) {
    return extension;
  }

  return null;
}

function formatImportStatus(status: ImageImportJob['status']) {
  if (status === 'awaiting_upload') return '等待上传';
  if (status === 'importing') return '正在导入';
  if (status === 'available') return '导入完成';
  if (status === 'failed') return '导入失败';
  return '已取消';
}

function uploadFileToOss(input: { url: string; headers: Record<string, string>; file: File; onProgress: (value: number) => void }) {
  return new Promise<void>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('PUT', input.url);
    Object.entries(input.headers).forEach(([key, value]) => request.setRequestHeader(key, value));
    request.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        input.onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
      }
    };
    request.onerror = () => reject(new Error('镜像文件上传到对象存储失败，请检查网络和 Bucket CORS 配置。'));
    request.onload = () => {
      if (request.status >= 200 && request.status < 300) {
        input.onProgress(100);
        resolve();
        return;
      }
      reject(new Error(`镜像文件上传到对象存储失败（HTTP ${request.status}）。`));
    };
    request.send(input.file);
  });
}

function formatCloudImageStatusText(status?: string | null, isAvailable?: boolean | null) {
  const normalizedStatus = status?.trim();

  if (!normalizedStatus) {
    return isAvailable ? '可用' : '不可用';
  }

  if (normalizedStatus === 'Available') {
    return '可用';
  }
  if (normalizedStatus === 'Missing') return '云端已不存在';
  if (normalizedStatus === 'Deleting') return '清理中';
  if (normalizedStatus === 'Deleted') return '已删除';

  const creatingMatch = normalizedStatus.match(/^Creating(?:\s+(\d+%))?$/i);
  if (creatingMatch) {
    return creatingMatch[1] ?? '创建中';
  }

  if (/CreateFailed/i.test(normalizedStatus)) {
    return '创建失败';
  }

  if (/Unavailable/i.test(normalizedStatus)) {
    return '不可用';
  }

  return normalizedStatus;
}

function formatImageStatus(snapshot: ImageSnapshot) {
  return formatCloudImageStatusText(snapshot.status, snapshot.isAvailable);
}

function canCreateInstanceFromAsset(asset: PlatformImageAsset) {
  return asset.enabled && asset.sourceSnapshotAvailable === true;
}

function shouldShowImageImportJob(job: ImageImportJob, resolvedAssetIds: ReadonlySet<string>) {
  if (job.status === 'available') {
    return Boolean(job.errorMessage && !job.temporaryObjectDeletedAt);
  }

  if (job.status === 'cancelled' && job.temporaryObjectDeletedAt) {
    return false;
  }

  if (
    job.status === 'importing' &&
    !job.errorMessage &&
    job.platformImageAssetId &&
    resolvedAssetIds.has(job.platformImageAssetId)
  ) {
    return false;
  }

  return true;
}

function normalizeKeyword(keyword: string) {
  return keyword.trim().toLowerCase();
}

function matchesSnapshotSearch(snapshot: ImageSnapshot, normalizedKeyword: string) {
  if (!normalizedKeyword) {
    return true;
  }

  return (
    snapshot.sourceImageName.toLowerCase().includes(normalizedKeyword) ||
    snapshot.imageId.toLowerCase().includes(normalizedKeyword) || matchesImageRegion(snapshot.regionId, normalizedKeyword)
  );
}

function matchesImageRegion(region: string, keyword: string) {
  return region?.toLowerCase().includes(keyword) || cloudRegionLabel(region).toLowerCase().includes(keyword);
}

function matchesPlatformAssetSearch(asset: PlatformImageAsset, normalizedKeyword: string) {
  if (!normalizedKeyword) {
    return true;
  }

  return asset.displayName.toLowerCase().includes(normalizedKeyword) || asset.imageId.toLowerCase().includes(normalizedKeyword) || matchesImageRegion(asset.regionId, normalizedKeyword);
}

function getPlatformAssetCreator(asset: PlatformImageAsset) {
  return asset.createdBy?.trim() || '未记录';
}

function buildCollectedImageIdSet(items: PlatformImageAsset[]) {
  return new Set(items.map(item => `${item.regionId}:${item.imageId}`));
}

function replacePlatformAsset(items: PlatformImageAsset[], nextAsset: PlatformImageAsset) {
  // Metadata mutations omit read-only source health fields; retain the last verified view.
  return items.map((item) => (item.id === nextAsset.id ? { ...item, ...nextAsset } : item));
}

function upsertPlatformAsset(items: PlatformImageAsset[], nextAsset: PlatformImageAsset) {
  return items.some((item) => item.id === nextAsset.id) ? replacePlatformAsset(items, nextAsset) : [nextAsset, ...items];
}

function removeSnapshot(scopePayload: ImageCatalogScopePayload | null, snapshotId: string) {
  if (!scopePayload) {
    return scopePayload;
  }

  return {
    ...scopePayload,
    snapshots: scopePayload.snapshots.filter((snapshot) => snapshot.id !== snapshotId),
    catalogItems: scopePayload.catalogItems.filter(item => item.sourceSnapshotId !== snapshotId),
  } satisfies ImageCatalogScopePayload;
}

function ImageTagBadges({ tags }: { tags: PlatformImageTag[] }) {
  if (tags.length === 0) {
    return <span className="text-muted-foreground">-</span>;
  }

  return (
    <span className="flex min-w-0 items-center gap-1" title={tags.map(tag => tag.name).join('、')}>
      <Badge className="min-w-0 shrink px-1" variant="outline">
        <span className="truncate">{tags[0]!.name}</span>
      </Badge>
      {tags.length > 1 && <span className="shrink-0 text-xs">+{tags.length - 1}</span>}
    </span>
  );
}

function ImageTagsDropdown({
  asset,
  availableTags,
  compact,
  canCreateTags,
  canManage,
  onCreateTag,
  onSave,
}: {
  asset: PlatformImageAsset;
  availableTags: PlatformImageTag[];
  compact: boolean;
  canCreateTags: boolean;
  canManage: boolean;
  onCreateTag: (name: string) => Promise<PlatformImageTag>;
  onSave: (asset: PlatformImageAsset, tagIds: string[]) => Promise<void>;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>(asset.tags.map((tag) => tag.id));
  const [newTagName, setNewTagName] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const savingRef = useRef(false);
  const creatingRef = useRef(false);

  useEffect(() => {
    setSelectedTagIds(asset.tags.map((tag) => tag.id));
  }, [asset.id, asset.tags]);

  if (!canManage) {
    return <ImageTagBadges tags={asset.tags} />;
  }

  function toggleTag(tagId: string, checked: boolean) {
    if (creatingRef.current || savingRef.current) return;
    void saveSelection(checked ? [...new Set([...selectedTagIds, tagId])] : selectedTagIds.filter(id => id !== tagId));
  }

  async function handleCreateTag() {
    if (creatingRef.current || savingRef.current) return;
    const name = newTagName.trim();

    if (!name) {
      setErrorMessage('请填写标签名称。');
      return;
    }

    try {
      creatingRef.current = true;
      setErrorMessage('');
      setIsCreating(true);
      const tag = await onCreateTag(name);
      setNewTagName('');
      await saveSelection([...new Set([...selectedTagIds, tag.id])]);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : '镜像标签创建失败');
    } finally {
      creatingRef.current = false;
      setIsCreating(false);
    }
  }

  async function saveSelection(tagIds: string[]) {
    if (savingRef.current) return;
    savingRef.current = true;
    setSelectedTagIds(tagIds);
    try {
      setErrorMessage('');
      setIsSaving(true);
      await onSave(asset, tagIds);
    } catch (error) {
      setSelectedTagIds(asset.tags.map(tag => tag.id));
      setErrorMessage(error instanceof Error ? error.message : '镜像标签保存失败');
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  }

  return (
    <DropdownMenu onOpenChange={setIsOpen} open={isOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          aria-label={`编辑标签 ${asset.displayName}`}
          aria-busy={isSaving || isCreating || undefined}
          className="h-7 max-w-full justify-between gap-2 px-2 text-left whitespace-nowrap"
          size="sm"
          type="button"
          variant="outline"
        >
          {compact ? '编辑标签' : <span className="min-w-0 flex-1 overflow-hidden">
            <ImageTagBadges tags={asset.tags} />
          </span>}
          <ChevronDown aria-hidden="true" className="shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <DropdownMenuLabel>设置标签</DropdownMenuLabel>
        <div className="max-h-44 overflow-y-auto py-1">
          {availableTags.length > 0 ? (
            availableTags.map((tag) => (
              <DropdownMenuCheckboxItem
                checked={selectedTagIds.includes(tag.id)}
                disabled={isSaving || isCreating}
                key={tag.id}
                onCheckedChange={(checked) => toggleTag(tag.id, checked)}
                onSelect={(event) => event.preventDefault()}
              >
                <span className="min-w-0 break-all">{tag.name}</span>
              </DropdownMenuCheckboxItem>
            ))
          ) : (
            <p className="px-2 py-1.5 text-sm text-muted-foreground">暂无可用标签。</p>
          )}
        </div>
        {canCreateTags ? (
          <>
            <DropdownMenuSeparator />
            <div className="flex gap-2 p-2" onKeyDown={(event) => event.stopPropagation()}>
              <Input
                aria-label={`新标签名称 ${asset.displayName}`}
                disabled={isSaving || isCreating}
                maxLength={32}
                onChange={(event) => {
                  setNewTagName(event.currentTarget.value);
                  setErrorMessage('');
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void handleCreateTag();
                  }
                }}
                placeholder="新建标签"
                value={newTagName}
              />
              <Button
                aria-label={`新建标签 ${asset.displayName}`}
                disabled={isSaving || isCreating}
                onClick={() => void handleCreateTag()}
                size="sm"
                type="button"
              >
                新建
              </Button>
            </div>
          </>
        ) : null}
        {errorMessage ? <AdminNotice tone="error" className="m-1">{errorMessage}</AdminNotice> : null}
        <DropdownMenuSeparator />
        <p className="px-2 py-1.5 text-xs text-muted-foreground" role="status">{isSaving ? '正在保存标签…' : '选择后自动保存'}</p>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ImageCenterDialog({
  title,
  description,
  children,
  footer,
  pending = false,
  size = 'standard',
  onClose,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  pending?: boolean;
  size?: AdminDialogSize;
  onClose: () => void;
}) {
  return (
    <AdminDialog description={description} footer={footer} open pending={pending} size={size} title={title} onOpenChange={(open) => !open && onClose()}>
      {children}
    </AdminDialog>
  );
}

export function ImageCenterScreen(props: ImageCenterScreenProps) {
  return <ReadAdminRouteQuery>{query => <ImageCenterScreenRoute {...props} query={query} />}</ReadAdminRouteQuery>;
}

function ImageCenterScreenRoute({ apiBaseUrl = 'http://localhost:3001', query }: ImageCenterScreenProps & { query: AdminRouteQuery }) {
  const current = useCloudWorkspace();
  const session = useAdminSession();
  const permissionScope = JSON.stringify([session.token, session.profile]);
  const resourceScope = `${query.get('creator') === 'me' ? 'me' : ''}:${query.get('assetId') ?? ''}`;
  return <CloudImageCenterScreen key={`${current?.workspace?.id ?? 'legacy'}:${permissionScope}:${resourceScope}`} apiBaseUrl={apiBaseUrl} query={query} />;
}

const CloudImageCenterScreen = React.memo(function CloudImageCenterScreen({
  apiBaseUrl = 'http://localhost:3001',
  query,
}: ImageCenterScreenProps & { query: AdminRouteQuery }) {
  const router = useAdminRouter();
  const creator = query.get('creator') === 'me' ? 'me' as const : undefined;
  const assetId = query.get('assetId')?.slice(0, 200) || undefined;
  const session = useAdminSession();
  const workspace = useCloudWorkspace()?.workspace;
  const permissionScope = JSON.stringify([session.profile, workspace?.id]);
  const resourceSuffix = `${creator ? ':created' : ''}${assetId ? `:id:${assetId}` : ''}:access:${permissionScope}`;
  const permissionContext = { workspaceId: workspace?.id };
  const canReadImages = canUseRangePermission(session.profile, 'range.image.read', permissionContext);
  const canReadPrivateImages = canReadImages && canUseRangePermission(session.profile, 'range.image.private.read', permissionContext);
  const canWriteImages = canReadImages && canUseRangePermission(session.profile, 'range.image.write', permissionContext);
  const canPublishImages = canReadImages && canUseRangePermission(session.profile, 'range.image.publish', permissionContext);
  const canDeleteImages = canReadImages && canUseRangePermission(session.profile, 'range.image.delete', permissionContext);
  const canManageCloud = session.isAdmin && canReadImages && canUseRangePermission(session.profile, 'platform.settings.manage', permissionContext);
  const canCreateInstances = canReadImages && canUseRangePermission(session.profile, 'range.instance.create', permissionContext)
    && canUseRangePermission(session.profile, 'range.instance.read', permissionContext);
  const canUploadImages = canWriteImages && canReadPrivateImages;
  const hasImageActions = !workspace?.isReadOnly && (canWriteImages || canPublishImages || canDeleteImages || canManageCloud
    || canCreateInstances && (!workspace || workspace.capabilities.provisioning));
  const metadataKey = `image-center:metadata:access:${permissionScope}`;
  const needsLegacyCloudContexts = !workspace && (canManageCloud || session.profile?.rbacMode !== 'enforce');
  const provider = workspace?.provider ?? 'alibaba_cloud';
  const isOpenStack = provider === 'openstack';
  const hasSwiftObjectStorage = workspace?.capabilities?.objectStorage === true;
  const providerName = cloudProviderLabel(provider);
  const objectStorageName = provider === 'tencent_cloud' ? 'COS' : isOpenStack ? 'Swift' : 'OSS';
  const isPageActive = useAdminRouteIsActive('/admin/image-center');
  function verifyImageSpace(items: Array<{ provider: string; accountUid?: string | null }>) {
    if (workspace?.provider === 'tencent_cloud' && items.some(item => item.provider !== workspace.provider || workspace.accountUid && item.accountUid !== workspace.accountUid)) {
      throw new Error('镜像返回的账号或查询范围不一致，请刷新核对。');
    }
  }
  async function checkedPlatformImages(url: string, token: string, view: 'platform' | 'mine') {
    const payload = await (creator || assetId ? fetchPlatformImages(url, token, view, { creator, assetId }) : fetchPlatformImages(url, token, view));
    verifyImageSpace(payload.items);
    return payload;
  }
  async function checkedPublicCatalog(url: string, token: string) {
    const payload = await fetchPublicImageCatalogScope(url, token);
    verifyImageSpace([...payload.snapshots, ...payload.catalogItems]);
    return payload;
  }
  async function checkedCustomCatalog(url: string, token: string) {
    const payload = await fetchCustomImageCatalogScope(url, token);
    verifyImageSpace([...payload.snapshots, ...payload.catalogItems]);
    return payload;
  }

  const [activeTab, setActiveTab] = useState<ActiveTab>(canReadPrivateImages && (creator || query.get('view') === 'mine') ? 'mine' : 'platform');
  const [showMogong, setShowMogong] = useState(false);
  const [showOpenStackContainers, setShowOpenStackContainers] = useState(false);
  const [openStackContainerActionHost, setOpenStackContainerActionHost] = useState<HTMLDivElement | null>(null);
  const [editingGlanceAsset, setEditingGlanceAsset] = useState<PlatformImageAsset | null>(null);
  const [imageExportsDialogOpen, setImageExportsDialogOpen] = useState(false);
  const [imageExportTargetAsset, setImageExportTargetAsset] = useState<PlatformImageAsset | null>(null);
  const [imageImportProgressLabel, setImageImportProgressLabel] = useState('');
  const [acrSelected, setAcrSelected] = useState(false);
  const [acrActionHost, setAcrActionHost] = useState<HTMLDivElement | null>(null);
  const showAcr = acrSelected && !showMogong && activeTab !== 'platform' && activeTab !== 'mine' && provider === 'alibaba_cloud' && canManageCloud;
  const [mogongActionHost, setMogongActionHost] = useState<HTMLDivElement | null>(null);
  const [mogongFilterHost, setMogongFilterHost] = useState<HTMLDivElement | null>(null);
  const [mogongRefreshRevision, setMogongRefreshRevision] = useState(0);
  const screenCache = useAdminScreenCache();
  const invalidateAcrMatches = useCallback(() => {
    screenCache?.invalidate(apiBaseUrl, session.token, 'platform-container-images:');
  }, [apiBaseUrl, screenCache, session.token]);
  const cachedPlatformAssets = screenCache?.read<PlatformImageAssetListPayload>(
    apiBaseUrl,
    session.token,
    `platform-images:platform${resourceSuffix}`,
  );
  const cachedMineAssets = screenCache?.read<ImageCenterMineSnapshot>(apiBaseUrl, session.token, `image-center:mine${resourceSuffix}`);
  const cachedCustomScope = screenCache?.read<ImageCatalogScopePayload>(apiBaseUrl, session.token, `image-center:custom${resourceSuffix}`);
  const cachedPublicScope = screenCache?.read<ImageCatalogScopePayload>(apiBaseUrl, session.token, `image-center:public${resourceSuffix}`);
  const cachedActiveTab =
    activeTab === 'platform'
      ? cachedPlatformAssets
      : activeTab === 'mine'
        ? cachedMineAssets
        : activeTab === 'custom'
          ? cachedCustomScope
          : cachedPublicScope;
  const [searchName, setSearchName] = useState('');
  const [packTasksOpen, setPackTasksOpen] = useState(false);
  const [platformAssets, setPlatformAssets] = useState<PlatformImageAsset[]>(() => cachedPlatformAssets?.data.items ?? []);
  const [platformContainers, setPlatformContainers] = useState<PlatformContainerImage[]>([]);
  const [containersLoaded, setContainersLoaded] = useState(false);
  const [containerError, setContainerError] = useState('');
  const [containerAttempt, setContainerAttempt] = useState(0);
  const [myAssets, setMyAssets] = useState<PlatformImageAsset[]>(() => cachedMineAssets?.data.assets ?? []);
  const [platformImageTags, setAvailablePlatformImageTags] = useState<PlatformImageTag[]>(
    () => screenCache?.read<PlatformImageTag[]>(apiBaseUrl, session.token, `${metadataKey}:tags`)?.data ?? [],
  );
  const [tagManagerOpen, setTagManagerOpen] = useState(false);
  const [deletingTag, setDeletingTag] = useState<PlatformImageTag | null>(null);
  const [tagManagerError, setTagManagerError] = useState('');
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  const [platformTypeFilter, setPlatformTypeFilter] = useState('');
  const [platformCreatedByFilter, setPlatformCreatedByFilter] = useState('');
  const [platformTagFilter, setPlatformTagFilter] = useState('');
  const [myTagFilter, setMyTagFilter] = useState('');
  const [regionFilters, setRegionFilters] = useState<Partial<Record<ActiveTab, string>>>({});
  const [publicScope, setPublicScope] = useState<ImageCatalogScopePayload | null>(() => cachedPublicScope?.data ?? null);
  const [customScope, setCustomScope] = useState<ImageCatalogScopePayload | null>(() => cachedCustomScope?.data ?? null);
  const [loadedTabs, setLoadedTabs] = useState<Record<ActiveTab, boolean>>(() => ({
    platform: Boolean(cachedPlatformAssets),
    mine: Boolean(cachedMineAssets),
    custom: Boolean(cachedCustomScope),
    public: Boolean(cachedPublicScope),
  }));
  const [tabErrors, setTabErrors] = useState<TabErrorMap>({});
  const [revalidationErrors, setRevalidationErrors] = useState<TabErrorMap>({});
  const [actionErrorMessage, setActionErrorMessage] = useState('');
  const [metadataErrorMessage, setMetadataErrorMessage] = useState('');
  const [metadataAttempt, setMetadataAttempt] = useState(0);
  useEffect(() => {
    // Retained pages must not present a previous write failure as a new load failure.
    if (isPageActive) setActionErrorMessage('');
  }, [isPageActive]);
  const [isLoading, setIsLoading] = useState(() => !cachedActiveTab);
  const [refreshingTabs, setRefreshingTabs] = useState<Record<ActiveTab, boolean>>({
    platform: false,
    mine: false,
    custom: false,
    public: false,
  });
  const [tableContentVersions, setTableContentVersions] = useState<Record<ActiveTab, number>>({
    platform: 0,
    mine: 0,
    custom: 0,
    public: 0,
  });
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [pendingActionKeys, setPendingActionKeys] = useState<string[]>([]);
  const [tabPages, setTabPages] = useState<TabPageMap>({ platform: 1, mine: 1, custom: 1, public: 1 });
  const [renamingAsset, setRenamingAsset] = useState<PlatformImageAsset | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmState, setConfirmState] = useState<ImageCenterConfirmState>(null);
  const [collectDraft, setCollectDraft] = useState<{ snapshot: ImageSnapshot; displayName: string; tagIds: string[];
    asset?: PlatformImageAsset; error: string } | null>(null);
  const collectSubmittingRef = useRef(false);
  const [cloudContexts, setCloudContexts] = useState<CloudAccountContext[]>(() =>
    screenCache?.read<CloudAccountContext[]>(apiBaseUrl, session.token, `${metadataKey}:contexts`)?.data ?? []);
  const [imageImportJobs, setImageImportJobs] = useState<ImageImportJob[]>(
    () => screenCache?.read<ImageImportJob[]>(apiBaseUrl, session.token, `${metadataKey}:jobs`)?.data ?? cachedMineAssets?.data.jobs ?? [],
  );
  const [importJobsReady, setImportJobsReady] = useState(false);
  const canCheckImportStatus = !canReadPrivateImages || importJobsReady;
  const [imageImportDraft, setImageImportDraft] = useState<ImageImportDialogDraft | null>(null);
  const [imageImportErrorMessage, setImageImportErrorMessage] = useState('');
  const [imageImportSuccessMessage, setImageImportSuccessMessage] = useState('');
  const [imageImportProgress, setImageImportProgress] = useState<number | null>(null);
  const platformRequestVersionRef = useRef(0);
  const mineRequestVersionRef = useRef(0);
  const platformImageTagsRequestVersionRef = useRef(0);
  const imageImportJobsRequestVersionRef = useRef(0);
  const publicScopeRequestVersionRef = useRef(0);
  const customScopeRequestVersionRef = useRef(0);
  const loadedTabsRef = useRef(loadedTabs);
  const { pageSize, setPageSize } = useAdminPageSize();

  function beginAction(actionKey: string) {
    screenCache?.invalidate(apiBaseUrl, session.token, 'image-center:');
    screenCache?.invalidate(apiBaseUrl, session.token, 'platform-images:');
    screenCache?.invalidate(apiBaseUrl, session.token, 'platform-container-images:');
    setPendingActionKeys((previous) => (previous.includes(actionKey) ? previous : [...previous, actionKey]));
  }

  function endAction(actionKey: string) {
    setPendingActionKeys((previous) => previous.filter((item) => item !== actionKey));
  }

  function clearTabError(tab: ActiveTab) {
    setTabErrors((current) => {
      if (!current[tab]) {
        return current;
      }

      const { [tab]: _removed, ...remaining } = current;
      return remaining;
    });
  }

  function clearRevalidationError(tab: ActiveTab) {
    setRevalidationErrors((current) => {
      if (!current[tab]) {
        return current;
      }

      const { [tab]: _removed, ...remaining } = current;
      return remaining;
    });
  }

  function markTabLoaded(tab: ActiveTab) {
    if (loadedTabsRef.current[tab]) {
      return;
    }

    loadedTabsRef.current = { ...loadedTabsRef.current, [tab]: true };
    setLoadedTabs((current) => {
      if (current[tab]) {
        return current;
      }

      return { ...current, [tab]: true };
    });
  }

  function setTabRefreshing(tab: ActiveTab, isRefreshing: boolean) {
    setRefreshingTabs((current) => (current[tab] === isRefreshing ? current : { ...current, [tab]: isRefreshing }));
  }

  function markTableContentUpdated(tab: ActiveTab) {
    setTableContentVersions((current) => ({
      ...current,
      [tab]: current[tab] + 1,
    }));
  }

  function reportTabLoadError(tab: ActiveTab, error: unknown, fallback: string) {
    const message = error instanceof Error ? error.message : fallback;

    if (loadedTabsRef.current[tab]) {
      setRevalidationErrors((current) => ({ ...current, [tab]: message }));
      return;
    }

    setTabErrors((current) => ({ ...current, [tab]: message }));
  }

  function setPage(tab: ActiveTab, page: number) {
    setTabPages((previous) => ({
      ...previous,
      [tab]: page,
    }));
  }

  function syncAssetAcrossViews(nextAsset: PlatformImageAsset) {
    if (!mountedRef.current) return;
    verifyImageSpace([nextAsset]);
    discardAssetListRequests();
    setPlatformAssets((previous) => {
      if (nextAsset.visibility === 'private') {
        return previous.filter((item) => item.id !== nextAsset.id);
      }

      return previous.some((item) => item.id === nextAsset.id)
        ? replacePlatformAsset(previous, nextAsset)
        : upsertPlatformAsset(previous, nextAsset);
    });
    setMyAssets((previous) => {
      if (creator && nextAsset.ownerUserId !== session.profile?.id && nextAsset.visibility === 'private') {
        return previous.filter(item => item.id !== nextAsset.id);
      }
      return previous.some(item => item.id === nextAsset.id) ? replacePlatformAsset(previous, nextAsset) : previous;
    });
  }

  function removeAssetFromViews(assetId: string) {
    if (!mountedRef.current) return;
    discardAssetListRequests();
    setPlatformAssets((previous) => previous.filter((item) => item.id !== assetId));
    setMyAssets((previous) => previous.filter((item) => item.id !== assetId));
  }

  function discardAssetListRequests() {
    platformRequestVersionRef.current += 1;
    mineRequestVersionRef.current += 1;
    screenCache?.invalidate(apiBaseUrl, session.token, 'platform-images:');
    screenCache?.invalidate(apiBaseUrl, session.token, 'image-center:mine');
  }

  function canManageAsset(asset: PlatformImageAsset) {
    return !workspace?.isReadOnly && asset.canManage !== false
      && (session.isAdmin || (creator ? asset.ownerUserId === session.profile?.id : activeTab === 'mine'));
  }

  function handleCreateInstance(asset: PlatformImageAsset) {
    if (!canCreateInstances || workspace?.isReadOnly || workspace && !workspace.capabilities.provisioning || !canCreateInstanceFromAsset(asset)) return;
    const nextSearchParams = new URLSearchParams({
      create: '1',
      platformImageAssetId: asset.id,
    });
    router.push(`/admin/instances?${nextSearchParams.toString()}`);
  }

  function setActiveMainView(nextView: 'platform' | 'mine' | 'cloud') {
    if (nextView === 'cloud' && !canManageCloud) {
      setActiveTab('platform');
      return;
    }

    if (nextView === 'cloud') {
      setActiveTab((previous) => (previous === 'platform' || previous === 'mine' ? 'custom' : previous));
      return;
    }

    if (nextView === 'mine' && !canReadPrivateImages) return;
    setActiveTab(nextView);
  }

  const activeCloudContext = (workspace ? workspace.contexts : cloudContexts).find((context) => context.provider === provider && context.status === 'ready' && (workspace ? context.id === workspace.activeCloudAccountContextId && context.cloudWorkspaceId === workspace.id : context.isActive)) ?? null;
  const imageImportUnavailableMessage = workspace
    ? workspace.capabilities.imageImport ? null : '当前镜像导入暂不可用，请联系管理员核对配置。'
    : !activeCloudContext
    ? '请联系平台管理员在工作台的「基础配置」完成镜像导入配置。'
    : isOpenStack
      ? null
      : !activeCloudContext.imageImportBucket.trim() || activeCloudContext.bucketStatus === 'unconfigured'
      ? `镜像导入缺少 ${objectStorageName} 存储桶，请由平台管理员在工作台的「基础配置」填写桶名。`
      : activeCloudContext.bucketStatus !== 'ready'
        ? activeCloudContext.lastError?.trim() || '配置的镜像导入 Bucket 不可用，请检查名称、地域和权限。'
        : null;
  const canImportImages = canUploadImages && !workspace?.isReadOnly && (!workspace || workspace.capabilities.imageImport) && imageImportUnavailableMessage === null;

  function openImageImportDialog() {
    if (!canImportImages) return;
    setImageImportDraft(createImageImportDraft(provider));
    setImageImportErrorMessage('');
    setImageImportSuccessMessage('');
    setImageImportProgress(null);
    setImageImportProgressLabel('');
  }

  function closeImageImportDialog() {
    if (imageImportProgress !== null && imageImportProgress < 100) {
      return;
    }
    setImageImportDraft(null);
    setImageImportErrorMessage('');
    setImageImportProgress(null);
    setImageImportProgressLabel('');
  }

  function updateImageImportDraft(patch: Partial<ImageImportDialogDraft>) {
    setImageImportDraft((current) => (current ? { ...current, ...patch } : current));
    setImageImportErrorMessage('');
  }

  function readImportJobs(token: string, force = false) {
    const load = async () => (await fetchImageImportJobs(apiBaseUrl, token)).items;
    return screenCache ? screenCache.load(apiBaseUrl, token, `${metadataKey}:jobs`, load, { force }) : load();
  }

  async function refreshMyAssets(
    token: string,
    isActive = () => true,
    options: {
      isRevalidation?: boolean;
      force?: boolean;
    } = {},
  ) {
    if (!canReadPrivateImages || !mountedRef.current) return false;
    const requestVersion = mineRequestVersionRef.current + 1;
    mineRequestVersionRef.current = requestVersion;
    const imageImportJobsRequestVersion = imageImportJobsRequestVersionRef.current + 1;
    imageImportJobsRequestVersionRef.current = imageImportJobsRequestVersion;

    if (options.isRevalidation) {
      clearRevalidationError('mine');
      setTabRefreshing('mine', true);
    }

    try {
      const key = `image-center:mine${resourceSuffix}`;
      const cachedMineSnapshot = screenCache?.read<ImageCenterMineSnapshot>(apiBaseUrl, token, key);
      const load = async (): Promise<ImageCenterMineSnapshot> => {
        const [jobs, images] = await Promise.all([readImportJobs(token, options.force), checkedPlatformImages(apiBaseUrl, token, 'mine')]);
        return { jobs, assets: images.items };
      };
      const snapshot = await (screenCache ? screenCache.load(apiBaseUrl, token, key, load, { force: options.force }) : load());

      if (
        !isActive() ||
        mineRequestVersionRef.current !== requestVersion ||
        imageImportJobsRequestVersionRef.current !== imageImportJobsRequestVersion
      ) {
        return false;
      }

      setImageImportJobs(snapshot.jobs);
      setImportJobsReady(true);
      setMyAssets(snapshot.assets);
      if (!cachedMineSnapshot?.isFresh || options.force) {
        markTableContentUpdated('mine');
      }
      markTabLoaded('mine');
      return true;
    } catch (error) {
      if (
        !isActive() ||
        mineRequestVersionRef.current !== requestVersion ||
        imageImportJobsRequestVersionRef.current !== imageImportJobsRequestVersion
      ) {
        return false;
      }
      if (isUnauthorizedAdminError(error)) {
        session.logout();
        return false;
      }
      reportTabLoadError('mine', error, '我的镜像刷新失败');
      return false;
    } finally {
      if (options.isRevalidation && isActive()) {
        setTabRefreshing('mine', false);
      }
    }
  }

  useEffect(() => {
    if (!isPageActive) {
      return;
    }

    if (!session.isReady || !session.token || !canReadImages) {
      setCloudContexts([]);
      setImageImportJobs([]);
      setImportJobsReady(false);
      setAvailablePlatformImageTags([]);
      return;
    }

    let isActive = true;
    const token = session.token;
    const imageImportJobsRequestVersion = imageImportJobsRequestVersionRef.current + 1;
    imageImportJobsRequestVersionRef.current = imageImportJobsRequestVersion;
    const platformImageTagsRequestVersion = platformImageTagsRequestVersionRef.current + 1;
    platformImageTagsRequestVersionRef.current = platformImageTagsRequestVersion;
    setMetadataErrorMessage('');
    function showError(error: unknown) {
      if (!isActive) return;
      if (isUnauthorizedAdminError(error)) session.logout();
      else setMetadataErrorMessage(error instanceof Error ? error.message : '镜像配置加载失败');
    }
    const loadTags = async () => (await fetchPlatformImageTags(apiBaseUrl, token)).items;
    const tags = screenCache ? screenCache.load(apiBaseUrl, token, `${metadataKey}:tags`, loadTags) : loadTags();
    void tags.then(items => {
      if (isActive && platformImageTagsRequestVersionRef.current === platformImageTagsRequestVersion) setAvailablePlatformImageTags(items);
    }).catch(showError);
    if (canReadPrivateImages) {
      void readImportJobs(token).then(jobs => {
        if (isActive && imageImportJobsRequestVersionRef.current === imageImportJobsRequestVersion) {
          setImageImportJobs(jobs);
          setImportJobsReady(true);
        }
      }).catch(error => {
        if (isActive && imageImportJobsRequestVersionRef.current === imageImportJobsRequestVersion) setImportJobsReady(false);
        showError(error);
      });
    }
    if (needsLegacyCloudContexts) {
      const loadContexts = () => fetchCloudAccountContexts(apiBaseUrl, token);
      const contexts = screenCache ? screenCache.load(apiBaseUrl, token, `${metadataKey}:contexts`, loadContexts) : loadContexts();
      void contexts.then(items => { if (isActive) setCloudContexts(items); }).catch(showError);
    }

    return () => {
      isActive = false;
    };
  }, [apiBaseUrl, isPageActive, screenCache, session.isReady, session.token, canReadImages, canReadPrivateImages, metadataKey, needsLegacyCloudContexts, metadataAttempt]);

  const hasImportingJobs = imageImportJobs.some((job) => job.status === 'importing');
  const hasCreatingImages = myAssets.some((asset) => /^Creating\b/i.test(asset.sourceSnapshotStatus?.trim() ?? ''));

  useEffect(() => {
    if (isOpenStack) {
      setPlatformContainers([]);
      setContainersLoaded(true);
      setContainerError('');
      return;
    }
    if (!isPageActive || !session.token || !canReadImages || activeTab !== 'platform' || showMogong) return;
    let active = true;
    setContainerError('');
    const load = () => fetchPlatformContainerImages(apiBaseUrl, session.token!);
    const request = screenCache ? screenCache.load(apiBaseUrl, session.token, `platform-container-images:platform${resourceSuffix}`, load) : load();
    request.then((payload) => {
      if (active) { setPlatformContainers(payload.items); setContainersLoaded(true); }
    }).catch((error) => {
      if (!active) return;
      if (isUnauthorizedAdminError(error)) session.logout();
      else setContainerError(error instanceof Error ? error.message : '容器镜像加载失败');
    });
    return () => { active = false; };
  }, [activeTab, apiBaseUrl, isOpenStack, isPageActive, screenCache, session.token, showMogong, canReadImages, resourceSuffix, containerAttempt]);

  useEffect(() => {
    if (!isPageActive || !session.token || !canReadPrivateImages || (!hasImportingJobs && !hasCreatingImages)) {
      return;
    }

    const token = session.token;
    let isActive = true;
    let refreshing = false;

    const refresh = async () => {
      if (document.hidden || refreshing) {
        return;
      }
      refreshing = true;
      await refreshMyAssets(token, () => isActive, { isRevalidation: true, force: true });
      refreshing = false;
    };

    void refresh();
    const interval = window.setInterval(() => void refresh(), 5_000);
    const onVisible = () => { void refresh(); };
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      isActive = false;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [apiBaseUrl, hasCreatingImages, hasImportingJobs, isPageActive, session.token]);

  useEffect(() => {
    if (!isPageActive || !session.isReady || showAcr || !canReadImages || activeTab === 'mine' && !canReadPrivateImages || (activeTab === 'custom' || activeTab === 'public') && !canManageCloud) {
      return;
    }

    if (!session.token) {
      setPlatformAssets([]);
      setPlatformContainers([]);
      setContainersLoaded(false);
      setMyAssets([]);
      setAvailablePlatformImageTags([]);
      setPlatformTypeFilter('');
      setPlatformCreatedByFilter('');
      setPlatformTagFilter('');
      setPublicScope(null);
      setCustomScope(null);
      const resetLoadedTabs = { platform: false, mine: false, custom: false, public: false };
      loadedTabsRef.current = resetLoadedTabs;
      setLoadedTabs(resetLoadedTabs);
      setTabErrors({});
      setRevalidationErrors({});
      setRefreshingTabs({ platform: false, mine: false, custom: false, public: false });
      setTableContentVersions({ platform: 0, mine: 0, custom: 0, public: 0 });
      setIsLoading(false);
      return;
    }

    const cachedActiveTab = screenCache?.read(
      apiBaseUrl,
      session.token,
      activeTab === 'platform'
        ? `platform-images:platform${resourceSuffix}`
        : activeTab === 'mine'
          ? `image-center:mine${resourceSuffix}`
          : `image-center:${activeTab}${resourceSuffix}`,
    );

    if (
      loadedTabs[activeTab] &&
      (!screenCache || (cachedActiveTab?.isFresh && loadAttempt === 0))
    ) {
      setIsLoading(false);
      return;
    }

    const platformRequestVersion = platformRequestVersionRef.current + 1;
    const mineRequestVersion = mineRequestVersionRef.current + 1;
    const publicRequestVersion = publicScopeRequestVersionRef.current + 1;
    const customRequestVersion = customScopeRequestVersionRef.current + 1;
    platformRequestVersionRef.current = platformRequestVersion;
    mineRequestVersionRef.current = mineRequestVersion;
    publicScopeRequestVersionRef.current = publicRequestVersion;
    customScopeRequestVersionRef.current = customRequestVersion;
    const token = session.token;
    let isActive = true;
    setIsLoading(!loadedTabs[activeTab]);
    clearTabError(activeTab);
    const isCurrentListRequest = () => isActive && (activeTab === 'platform'
      ? platformRequestVersionRef.current === platformRequestVersion
      : activeTab === 'custom' ? customScopeRequestVersionRef.current === customRequestVersion
        : activeTab === 'public' ? publicScopeRequestVersionRef.current === publicRequestVersion : true);

    const request =
      activeTab === 'platform'
        ? (
            screenCache
              ? screenCache.load(
                  apiBaseUrl,
                  token,
                  `platform-images:platform${resourceSuffix}`,
                  () => checkedPlatformImages(apiBaseUrl, token, 'platform'),
                  { force: loadAttempt > 0 },
                )
              : checkedPlatformImages(apiBaseUrl, token, 'platform')
          ).then((payload) => {
            if (!isActive || platformRequestVersionRef.current !== platformRequestVersion) {
              return;
            }

            setPlatformAssets(payload.items);
            markTableContentUpdated('platform');
          })
        : activeTab === 'mine'
          ? refreshMyAssets(token, () => isActive, { force: loadAttempt > 0 })
          : activeTab === 'custom'
            ? (
                screenCache
                  ? screenCache.load(
                      apiBaseUrl,
                      token,
                      `image-center:custom${resourceSuffix}`,
                      () => checkedCustomCatalog(apiBaseUrl, token),
                      { force: loadAttempt > 0 },
                    )
                  : checkedCustomCatalog(apiBaseUrl, token)
              ).then((scope) => {
                if (!isActive || customScopeRequestVersionRef.current !== customRequestVersion) {
                  return;
                }

                setCustomScope(scope);
                markTableContentUpdated('custom');
              })
            : (
                screenCache
                  ? screenCache.load(
                      apiBaseUrl,
                      token,
                      `image-center:public${resourceSuffix}`,
                      () => checkedPublicCatalog(apiBaseUrl, token),
                      { force: loadAttempt > 0 },
                    )
                  : checkedPublicCatalog(apiBaseUrl, token)
              ).then((scope) => {
                if (!isActive || publicScopeRequestVersionRef.current !== publicRequestVersion) {
                  return;
                }

                setPublicScope(scope);
                markTableContentUpdated('public');
              });

    request
      .then((didLoad) => {
        if (!isCurrentListRequest()) {
          return;
        }

        if (didLoad === false) {
          return;
        }

        markTabLoaded(activeTab);
        if (loadAttempt > 0) {
          setLoadAttempt(0);
        }
      })
      .catch((error) => {
        if (!isCurrentListRequest()) {
          return;
        }

        if (isUnauthorizedAdminError(error)) {
          session.logout();
          return;
        }

        reportTabLoadError(activeTab, error, '镜像中心加载失败');
      })
      .finally(() => {
        if (!isActive) {
          return;
        }

        setIsLoading(false);
      });

    return () => {
      isActive = false;
    };
  }, [
    activeTab,
    apiBaseUrl,
    isPageActive,
    loadAttempt,
    loadedTabs[activeTab],
    screenCache,
    session.isReady,
    session.token,
    showAcr,
    canReadImages,
    canReadPrivateImages,
    canManageCloud,
    resourceSuffix,
  ]);

  async function handleSyncPublicImages() {
    if (!session.token || !canManageCloud || workspace?.isReadOnly) {
      return;
    }

    const actionKey = 'sync:public';
    const requestVersion = publicScopeRequestVersionRef.current + 1;
    publicScopeRequestVersionRef.current = requestVersion;

    try {
      setActionErrorMessage('');
      setTabRefreshing('public', true);
      beginAction(actionKey);
      const nextScope = await syncPublicImages(apiBaseUrl, session.token);
      verifyImageSpace([...nextScope.snapshots, ...nextScope.catalogItems]);

      if (publicScopeRequestVersionRef.current === requestVersion) {
        setPublicScope(nextScope);
        markTabLoaded('public');
        markTableContentUpdated('public');
      }
    } catch (error) {
      if (isUnauthorizedAdminError(error)) {
        session.logout();
        return;
      }

      setActionErrorMessage(error instanceof Error ? error.message : '公共镜像同步失败');
    } finally {
      endAction(actionKey);
      setTabRefreshing('public', false);
    }
  }

  async function handleSyncCustomImages() {
    if (!session.token || !canManageCloud || workspace?.isReadOnly) {
      return;
    }

    const actionKey = 'sync:custom';
    const requestVersion = customScopeRequestVersionRef.current + 1;
    customScopeRequestVersionRef.current = requestVersion;

    try {
      setActionErrorMessage('');
      setTabRefreshing('custom', true);
      beginAction(actionKey);
      const nextScope = await syncCustomImages(apiBaseUrl, session.token);
      verifyImageSpace([...nextScope.snapshots, ...nextScope.catalogItems]);

      if (customScopeRequestVersionRef.current === requestVersion) {
        setCustomScope(nextScope);
        markTabLoaded('custom');
        markTableContentUpdated('custom');
      }
    } catch (error) {
      if (isUnauthorizedAdminError(error)) {
        session.logout();
        return;
      }

      setActionErrorMessage(error instanceof Error ? error.message : '自定义镜像同步失败');
    } finally {
      endAction(actionKey);
      setTabRefreshing('custom', false);
    }
  }

  async function handleSubmitImageImport() {
    if (!session.token || !imageImportDraft || !canImportImages) {
      setImageImportErrorMessage(imageImportUnavailableMessage ?? '当前镜像导入不可用。');
      return;
    }

    const file = imageImportDraft.file;
    const imageFormat = file ? inferImageFormat(file.name, provider) : null;
    const systemDiskSize = Number.parseInt(imageImportDraft.systemDiskSize, 10);

    if (!file) {
      setImageImportErrorMessage(
        isOpenStack
          ? '请选择 QCOW2、RAW、VMDK、VHD 或 ISO 格式的系统盘镜像文件。'
          : '请选择 QCOW2、RAW 或 VHD 格式的系统盘镜像文件。',
      );
      return;
    }
    if (!imageFormat) {
      setImageImportErrorMessage(
        isOpenStack
          ? '当前仅支持 .qcow2、.raw、.vmdk、.vhd 和 .iso 镜像文件。'
          : '当前仅支持 .qcow2、.raw 和 .vhd 镜像文件。',
      );
      return;
    }
    if (imageImportDraft.imageFormat !== imageFormat) {
      setImageImportErrorMessage(`所选镜像格式与文件扩展名不一致，请选择 ${imageFormat.toUpperCase()}。`);
      return;
    }
    if (!imageImportDraft.displayName.trim()) {
      setImageImportErrorMessage('请填写镜像名。');
      return;
    }
    if (!Number.isInteger(systemDiskSize) || systemDiskSize < 1 || systemDiskSize > 2048) {
      setImageImportErrorMessage('系统盘大小必须是 1 至 2048 GiB 的整数。');
      return;
    }

    if (provider === 'tencent_cloud' && (!imageImportDraft.platform.trim() || !imageImportDraft.osVersion.trim())) {
      setImageImportErrorMessage('请填写实际操作系统发行版和版本，腾讯云会核对支持的导入系统。');
      return;
    }

    const actionKey = 'create:image-import';

    try {
      beginAction(actionKey);
      setImageImportErrorMessage('');
      setImageImportSuccessMessage('');
      setImageImportProgress(0);
      const sessionPayload = await createImageImport(apiBaseUrl, session.token, {
        ...(activeCloudContext ? { cloudContextId: activeCloudContext.id } : {}),
        displayName: imageImportDraft.displayName.trim(),
        defaultHostName: imageImportDraft.defaultHostName.trim() || undefined,
        defaultPassword: imageImportDraft.defaultPassword || undefined,
        description: imageImportDraft.description.trim() || undefined,
        osType: imageImportDraft.osType,
        platform: imageImportDraft.platform.trim() || undefined,
        ...(provider === 'tencent_cloud' ? { osVersion: imageImportDraft.osVersion.trim() } : {}),
        architecture: imageImportDraft.architecture,
        bootMode: imageImportDraft.bootMode,
        imageFormat,
        systemDiskSize,
        sourceFileName: file.name,
        sourceContentType: file.type || 'application/octet-stream',
        sourceSizeBytes: file.size,
        ...(isOpenStack
          ? {
              uploadStrategy: hasSwiftObjectStorage ? 'swift_slo' : 'stream',
              compatibilityPreset: imageImportDraft.glance.compatibilityPreset,
              ...(imageImportDraft.glance.hwDiskBus ? { hwDiskBus: imageImportDraft.glance.hwDiskBus } : {}),
              ...(imageImportDraft.glance.hwVifModel ? { hwVifModel: imageImportDraft.glance.hwVifModel } : {}),
              ...(imageImportDraft.glance.hwMachineType ? { hwMachineType: imageImportDraft.glance.hwMachineType } : {}),
              ...(imageImportDraft.glance.hwVideoModel ? { hwVideoModel: imageImportDraft.glance.hwVideoModel } : {}),
              ...(imageImportDraft.glance.hwQemuGuestAgent ? { hwQemuGuestAgent: imageImportDraft.glance.hwQemuGuestAgent } : {}),
            }
          : {}),
      });
      setImageImportJobs((current) => [sessionPayload.job, ...current.filter((job) => job.id !== sessionPayload.job.id)]);
      if (isOpenStack || sessionPayload.upload.strategy === 'swift_slo' || sessionPayload.upload.strategy === 'stream') {
        await uploadOpenStackImageFile({
          apiBaseUrl,
          token: session.token,
          workspaceId: workspace?.id,
          session: sessionPayload,
          file,
          onProgress: next => {
            setImageImportProgress(next.percent);
            setImageImportProgressLabel(next.label);
          },
        });
      } else {
        await uploadFileToOss({
          url: sessionPayload.upload.url,
          headers: sessionPayload.upload.headers,
          file,
          onProgress: setImageImportProgress,
        });
      }
      const completedJob = workspace
        ? await completeImageImport(apiBaseUrl, session.token, sessionPayload.job.id, workspace.id)
        : await completeImageImport(apiBaseUrl, session.token, sessionPayload.job.id);
      if (workspace && readCloudWorkspaceSelection() !== workspace.id) return;
      setImageImportJobs((current) => [completedJob, ...current.filter((job) => job.id !== completedJob.id)]);

      if (completedJob.status === 'failed' && !completedJob.imageId) {
        setImageImportDraft(null);
        setImageImportProgress(null);
        setActionErrorMessage(
          `${completedJob.errorMessage || `${providerName}尚未接受导入请求。`} 已保留已上传文件，请在“我的镜像”的导入任务中点击“重试导入”。`,
        );
        return;
      }

      setActiveTab('mine');
      setImageImportDraft(null);
      setImageImportProgress(null);
      setImageImportSuccessMessage(`镜像文件已上传，${providerName}正在导入；导入完成后会自动启用“我的镜像”。`);
      void refreshMyAssets(session.token, () => true, { isRevalidation: true });
    } catch (error) {
      if (isUnauthorizedAdminError(error)) {
        session.logout();
        return;
      }
      setImageImportProgress(null);
      setImageImportErrorMessage(error instanceof Error ? error.message : '镜像上传或导入请求失败。');
    } finally {
      endAction(actionKey);
    }
  }

  async function handleRetryImageImport(job: ImageImportJob) {
    if (!session.token || !canImportImages) {
      return;
    }

    const actionKey = `retry:image-import:${job.id}`;

    try {
      beginAction(actionKey);
      setImageImportErrorMessage('');
      const nextJob = await retryImageImport(apiBaseUrl, session.token, job.id);
      setImageImportJobs((current) => [nextJob, ...current.filter((item) => item.id !== nextJob.id)]);
    } catch (error) {
      if (isUnauthorizedAdminError(error)) {
        session.logout();
        return;
      }

      setActionErrorMessage(error instanceof Error ? error.message : '镜像导入重试失败。');
    } finally {
      endAction(actionKey);
    }
  }

  async function handleCollectSnapshot() {
    if (!session.token || !canManageCloud || !canWriteImages || workspace?.isReadOnly || !collectDraft || collectSubmittingRef.current) return;
    const draft = collectDraft, snapshot = draft.snapshot, displayName = draft.displayName.trim();
    if (!displayName) { setCollectDraft({ ...draft, error: '请填写平台镜像名。' }); return; }
    const actionKey = `collect:${snapshot.id}`;
    collectSubmittingRef.current = true;
    try {
      setActionErrorMessage('');
      beginAction(actionKey);
      const received = draft.asset ?? await collectPlatformImage(apiBaseUrl, session.token, { snapshotId: snapshot.id, displayName });
      if (!mountedRef.current) return;
      const asset = { ...received,
        sourceSnapshotAvailable: received.sourceSnapshotAvailable === undefined ? snapshot.isAvailable : received.sourceSnapshotAvailable,
        sourceSnapshotStatus: received.sourceSnapshotStatus === undefined ? snapshot.status : received.sourceSnapshotStatus };
      setCollectDraft(current => current?.snapshot.id === snapshot.id ? { ...current, asset, error: '' } : current);
      syncAssetAcrossViews(asset);
      // Preserve the accepted asset on tag failure so retry cannot collect it again.
      if (draft.tagIds.length || draft.asset) {
        const tagged = await setPlatformImageTags(apiBaseUrl, session.token, asset.id, draft.tagIds);
        if (!mountedRef.current) return;
        syncAssetAcrossViews({ ...asset, ...tagged });
      }
      setCollectDraft(null);
    } catch (error) {
      if (!mountedRef.current) return;
      if (isUnauthorizedAdminError(error)) {
        session.logout();
        return;
      }

      setCollectDraft(current => current ? { ...current, error: (current.asset ? '镜像已收录，标签尚未保存；可重试保存标签。' : '')
        + (error instanceof Error ? error.message : '镜像收录失败') } : current);
    } finally {
      collectSubmittingRef.current = false;
      if (mountedRef.current) endAction(actionKey);
    }
  }

  function openRenameDialog(asset: PlatformImageAsset) {
    if (!canWriteImages || !canManageAsset(asset)) return;
    setActionErrorMessage('');
    setRenamingAsset(asset);
    setRenameDraft(asset.displayName);
  }

  function closeRenameDialog() {
    setRenamingAsset(null);
    setRenameDraft('');
    setActionErrorMessage('');
  }

  async function createPlatformImageTagForAsset(name: string) {
    if (!session.token || !canManageCloud || workspace?.isReadOnly) {
      throw new Error('仅管理员可以新建镜像标签。');
    }

    const actionKey = 'create:platform-image-tag';

    try {
      setActionErrorMessage('');
      beginAction(actionKey);
      const tag = await createPlatformImageTag(apiBaseUrl, session.token, name);
      setAvailablePlatformImageTags((current) =>
        [...current.filter((item) => item.id !== tag.id), tag].sort((left, right) => left.name.localeCompare(right.name, 'zh-CN')),
      );
      return tag;
    } catch (error) {
      if (isUnauthorizedAdminError(error)) {
        session.logout();
      }

      setActionErrorMessage(error instanceof Error ? error.message : '镜像标签创建失败');
      throw error;
    } finally {
      endAction(actionKey);
    }
  }

  async function handleDeleteTag() {
    if (!deletingTag || !session.token || !canManageCloud || workspace?.isReadOnly || pendingActionKeys.includes('delete:platform-image-tag')) return;
    const tagId = deletingTag.id;
    const actionKey = 'delete:platform-image-tag';
    try {
      setTagManagerError('');
      beginAction(actionKey);
      await deletePlatformImageTag(apiBaseUrl, session.token, tagId);
      if (!mountedRef.current) return;
      // Older list requests must not restore deleted tags or their asset associations.
      platformImageTagsRequestVersionRef.current += 1;
      platformRequestVersionRef.current += 1;
      mineRequestVersionRef.current += 1;
      screenCache?.invalidate(apiBaseUrl, session.token, 'image-center:');
      screenCache?.invalidate(apiBaseUrl, session.token, 'platform-images:');
      setAvailablePlatformImageTags(current => current.filter(tag => tag.id !== tagId));
      const removeTag = (assets: PlatformImageAsset[]) => assets.map(asset => ({ ...asset, tags: asset.tags.filter(tag => tag.id !== tagId) }));
      setPlatformAssets(removeTag);
      setMyAssets(removeTag);
      setPlatformTagFilter(current => current === tagId ? '' : current);
      setMyTagFilter(current => current === tagId ? '' : current);
      setDeletingTag(null);
      setLoadAttempt(current => current + 1);
    } catch (error) {
      if (!mountedRef.current) return;
      if (isUnauthorizedAdminError(error)) { session.logout(); return; }
      setTagManagerError(error instanceof Error ? error.message : '镜像标签删除失败');
    } finally {
      if (mountedRef.current) endAction(actionKey);
    }
  }

  async function savePlatformImageTags(asset: PlatformImageAsset, tagIds: string[]) {
    if (!session.token || !canWriteImages || !canManageAsset(asset)) {
      throw new Error('登录已失效。');
    }

    const actionKey = `tags:platform:${asset.id}`;

    try {
      setActionErrorMessage('');
      beginAction(actionKey);
      const nextAsset = await setPlatformImageTags(apiBaseUrl, session.token, asset.id, tagIds);
      if (!mountedRef.current) return;
      syncAssetAcrossViews(nextAsset);
    } catch (error) {
      if (!mountedRef.current) throw error;
      if (isUnauthorizedAdminError(error)) {
        session.logout();
      }

      setActionErrorMessage(error instanceof Error ? error.message : '镜像标签保存失败');
      throw error;
    } finally {
      if (mountedRef.current) endAction(actionKey);
    }
  }

  function closeConfirmDialog() {
    setConfirmState(null);
  }

  async function handleRenamePlatformAsset() {
    if (!renamingAsset || !session.token || !canWriteImages || !canManageAsset(renamingAsset)) {
      return;
    }

    const nextDisplayName = renameDraft.trim();
    if (!nextDisplayName) {
      setActionErrorMessage('请输入镜像名。');
      return;
    }
    if (nextDisplayName === renamingAsset.displayName) {
      closeRenameDialog();
      return;
    }

    const actionKey = `rename:platform:${renamingAsset.id}`;

    try {
      setActionErrorMessage('');
      beginAction(actionKey);
      const nextAsset = await renamePlatformImage(apiBaseUrl, session.token, renamingAsset.id, nextDisplayName);
      syncAssetAcrossViews(nextAsset);
      closeRenameDialog();
    } catch (error) {
      if (isUnauthorizedAdminError(error)) {
        session.logout();
        return;
      }

      setActionErrorMessage(error instanceof Error ? error.message : '平台镜像重命名失败');
    } finally {
      endAction(actionKey);
    }
  }

  async function handlePublishPlatformAsset(asset: PlatformImageAsset) {
    if (!session.token || !canPublishImages || !canManageAsset(asset) || asset.canChangeVisibility === false || !canCreateInstanceFromAsset(asset)) {
      return;
    }

    const actionKey = `publish:platform:${asset.id}`;

    try {
      setActionErrorMessage('');
      beginAction(actionKey);
      const nextAsset = await publishPlatformImage(apiBaseUrl, session.token, asset.id);
      syncAssetAcrossViews(nextAsset);
    } catch (error) {
      if (isUnauthorizedAdminError(error)) {
        session.logout();
        return;
      }

      setActionErrorMessage(error instanceof Error ? error.message : '镜像发布失败');
    } finally {
      endAction(actionKey);
    }
  }

  async function handleUnpublishPlatformAsset(asset: PlatformImageAsset) {
    if (!session.token || !canPublishImages || !canManageAsset(asset) || asset.canChangeVisibility === false) {
      return;
    }

    const actionKey = `unpublish:platform:${asset.id}`;

    try {
      setActionErrorMessage('');
      beginAction(actionKey);
      const nextAsset = await unpublishPlatformImage(apiBaseUrl, session.token, asset.id);
      syncAssetAcrossViews(nextAsset);
      closeConfirmDialog();
    } catch (error) {
      if (isUnauthorizedAdminError(error)) {
        session.logout();
        return;
      }

      setActionErrorMessage(error instanceof Error ? error.message : '镜像回退为私有失败');
    } finally {
      endAction(actionKey);
    }
  }

  async function handleRemovePlatformAsset(asset: PlatformImageAsset) {
    if (!session.token || !canDeleteImages || !canManageAsset(asset)) {
      return;
    }

    const actionKey = `remove:platform:${asset.id}`;

    try {
      setActionErrorMessage('');
      beginAction(actionKey);
      if (asset.sourceScope === 'public') await removePlatformImage(apiBaseUrl, session.token, asset.id);
      else await deleteOwnedPlatformImage(apiBaseUrl, session.token, asset.id);
      removeAssetFromViews(asset.id);
      closeConfirmDialog();
    } catch (error) {
      if (isUnauthorizedAdminError(error)) {
        session.logout();
        return;
      }

      setActionErrorMessage(error instanceof Error ? error.message : '平台镜像删除失败');
    } finally {
      endAction(actionKey);
    }
  }

  async function handleRemoveContainerAsset(asset: PlatformContainerImage) {
    if (!session.token || !canManageCloud || workspace?.isReadOnly) return;
    const actionKey = `remove:container:${asset.id}`;
    try {
      setActionErrorMessage('');
      beginAction(actionKey);
      await removePlatformContainerImage(apiBaseUrl, session.token, asset.id);
      if (mountedRef.current) setPlatformContainers((current) => current.filter((item) => item.id !== asset.id));
      closeConfirmDialog();
    } catch (error) {
      if (isUnauthorizedAdminError(error)) session.logout();
      else setActionErrorMessage(error instanceof Error ? error.message : '容器镜像删除失败');
    } finally {
      endAction(actionKey);
    }
  }

  async function handleDeleteCustomSnapshot(snapshot: ImageSnapshot, deleteOwnedSnapshots: boolean) {
    if (!session.token || !canManageCloud || !canDeleteImages || workspace?.isReadOnly) {
      return;
    }

    const actionKey = `delete:custom:${snapshot.id}`;
    customScopeRequestVersionRef.current += 1;

    try {
      setActionErrorMessage('');
      beginAction(actionKey);
      await deleteCustomImageSnapshot(apiBaseUrl, session.token, snapshot.id, { deleteOwnedSnapshots });
      if (!mountedRef.current) return;
      customScopeRequestVersionRef.current += 1;
      setCustomScope((previous) => {
        const withoutImage = removeSnapshot(previous, snapshot.id);
        if (!withoutImage || !previous || deleteOwnedSnapshots || !snapshot.ownedSnapshotCleanup) return withoutImage;
        return { ...withoutImage, snapshots: previous.snapshots.map(item => item.id === snapshot.id ? { ...item, status: 'Deleted', isAvailable: false } : item) };
      });
      for (const asset of [...platformAssets, ...myAssets]) if (asset.sourceSnapshotId === snapshot.id) removeAssetFromViews(asset.id);
      closeConfirmDialog();
    } catch (error) {
      if (isUnauthorizedAdminError(error)) {
        session.logout();
        return;
      }

      setActionErrorMessage(error instanceof Error ? error.message : '云上镜像删除失败');
    } finally {
      endAction(actionKey);
    }
  }

  const platformCreators = useMemo(
    () => [...new Set([...platformAssets.map(getPlatformAssetCreator), ...platformContainers.map(asset => asset.creator?.trim() || '—')])]
      .sort((left, right) => left.localeCompare(right, 'zh-CN')),
    [platformAssets, platformContainers],
  );
  const showRegionFilter = !showMogong && !showAcr && (activeTab !== 'platform' || platformTypeFilter !== 'container');
  const regionFilter = showRegionFilter ? regionFilters[activeTab] ?? '' : '';
  const regionOptions = useMemo(() => {
    if (!showRegionFilter) return [];
    const images = activeTab === 'platform' ? platformAssets : activeTab === 'mine' ? myAssets
      : (activeTab === 'public' ? publicScope : customScope)?.snapshots ?? [];
    const ids = new Set(images.map(image => image.regionId).filter(Boolean));
    if (regionFilter) ids.add(regionFilter);
    return Array.from(ids, value => ({ value, label: cloudRegionLabel(value) }))
      .sort((left, right) => left.label.localeCompare(right.label, 'zh-CN') || left.value.localeCompare(right.value));
  }, [showRegionFilter, activeTab, platformAssets, myAssets, publicScope, customScope, regionFilter]);
  const regionControl = showRegionFilter && <AdminSelectField ariaLabel="按镜像区域筛选" className={activeTab === 'platform' || activeTab === 'mine' ? 'w-full' : 'w-28 max-w-full'}
    emptyOptionLabel="全部区域" options={regionOptions} value={regionFilter}
    onValueChange={value => { setRegionFilters(previous => ({ ...previous, [activeTab]: value })); setPage(activeTab, 1); }} />;
  const keyword = normalizeKeyword(searchName);
  const filteredPlatformAssets = useMemo(() =>
    activeTab === 'platform' && !showMogong && platformTypeFilter !== 'container' ? platformAssets.filter(asset =>
      matchesPlatformAssetSearch(asset, keyword) && (!regionFilter || asset.regionId === regionFilter) &&
      (!platformCreatedByFilter || getPlatformAssetCreator(asset) === platformCreatedByFilter) &&
      (!platformTagFilter || asset.tags.some(tag => tag.id === platformTagFilter))) : [],
    [activeTab, keyword, platformAssets, platformCreatedByFilter, platformTagFilter, platformTypeFilter, regionFilter, showMogong],
  );
  const filteredPlatformContainers = useMemo(() =>
    activeTab === 'platform' && !showMogong && platformTypeFilter !== 'vm' && !platformTagFilter && !regionFilter ? platformContainers.filter(asset =>
      (!keyword || asset.displayName.toLowerCase().includes(keyword)) &&
      (!platformCreatedByFilter || (asset.creator?.trim() || '—') === platformCreatedByFilter)) : [],
    [activeTab, keyword, platformContainers, platformCreatedByFilter, platformTagFilter, platformTypeFilter, regionFilter, showMogong],
  );
  const filteredMyAssets = useMemo(() => activeTab === 'mine' ? myAssets.filter(
    asset => matchesPlatformAssetSearch(asset, keyword) && (!regionFilter || asset.regionId === regionFilter) && (!myTagFilter || asset.tags.some(tag => tag.id === myTagFilter))) : [],
    [activeTab, keyword, myAssets, myTagFilter, regionFilter],
  );
  const filteredCustomSnapshots = useMemo(() => activeTab === 'custom' && !showAcr
    ? (customScope?.snapshots ?? []).filter(snapshot => (!regionFilter || snapshot.regionId === regionFilter) && matchesSnapshotSearch(snapshot, keyword)) : [],
    [activeTab, customScope?.snapshots, keyword, regionFilter, showAcr],
  );
  const filteredPublicSnapshots = useMemo(() => activeTab === 'public'
    ? (publicScope?.snapshots ?? []).filter(snapshot => (!regionFilter || snapshot.regionId === regionFilter) && matchesSnapshotSearch(snapshot, keyword)) : [],
    [activeTab, keyword, publicScope?.snapshots, regionFilter],
  );

  const activeItemsCount =
    activeTab === 'platform'
      ? filteredPlatformAssets.length + filteredPlatformContainers.length
      : activeTab === 'mine'
        ? filteredMyAssets.length
      : activeTab === 'custom'
        ? filteredCustomSnapshots.length
        : filteredPublicSnapshots.length;

  useEffect(() => {
    setPage(activeTab, 1);
  }, [activeTab, myTagFilter, platformCreatedByFilter, platformTagFilter, platformTypeFilter, searchName]);

  const activePagination = getPagination(activeItemsCount, tabPages[activeTab], pageSize);

  const wantsVm = activeTab === 'platform' && platformTypeFilter !== 'container';
  const wantsContainers = activeTab === 'platform' && platformTypeFilter !== 'vm' && !platformTagFilter && !regionFilter;
  const vmPending = wantsVm && !loadedTabs.platform && !tabErrors.platform;
  const containersPending = wantsContainers && !containersLoaded && !containerError;
  const platformPending = vmPending || containersPending;
  const platformError = (wantsVm && tabErrors.platform) || (wantsContainers && containerError) || '';
  useEffect(() => {
    if (!platformPending && tabPages[activeTab] !== activePagination.page) {
      setPage(activeTab, activePagination.page);
    }
  }, [activePagination.page, activeTab, tabPages, platformPending]);

  function handlePageSizeChange(nextValue: 20 | 50 | 100) {
    setPageSize(nextValue);
    setTabPages({ platform: 1, mine: 1, custom: 1, public: 1 });
  }

  const pagedPlatformAssets = filteredPlatformAssets.slice(activePagination.startIndex, activePagination.endIndex);
  const pagedPlatformContainers = filteredPlatformContainers.slice(
    Math.max(0, activePagination.startIndex - filteredPlatformAssets.length),
    Math.max(0, activePagination.endIndex - filteredPlatformAssets.length),
  );
  const pagedMyAssets = filteredMyAssets.slice(activePagination.startIndex, activePagination.endIndex);
  const pagedCustomSnapshots = filteredCustomSnapshots.slice(activePagination.startIndex, activePagination.endIndex);
  const pagedPublicSnapshots = filteredPublicSnapshots.slice(activePagination.startIndex, activePagination.endIndex);

  const focusedAsset = useRef<string | null>(null);
  useEffect(() => {
    if (!assetId || focusedAsset.current === assetId) return;
    const row = document.querySelector<HTMLElement>('[data-home-resource-id]');
    if (row?.dataset.homeResourceId !== assetId) return;
    row.focus({ preventScroll: true });
    row.scrollIntoView?.({ block: 'nearest' });
    focusedAsset.current = assetId;
  }, [assetId, pagedMyAssets, pagedPlatformAssets]);

  const collectedImageIds = useMemo(() => buildCollectedImageIdSet(platformAssets), [platformAssets]);
  const visibleImageImportJobs = useMemo(() => {
    const myAssetIds = new Set(myAssets.map(asset => asset.id));
    return imageImportJobs.filter(job => (!creator && !assetId || Boolean(job.platformImageAssetId && myAssetIds.has(job.platformImageAssetId)))
      && shouldShowImageImportJob(job, myAssetIds));
  }, [imageImportJobs, myAssets, creator, assetId]);
  const importingAssetIds = useMemo(() => new Set(
    imageImportJobs
      .filter((job) => job.status === 'importing')
      .flatMap((job) => [job.platformImageAssetId, job.imageId && job.regionId ? `${job.regionId}:${job.imageId}` : null].filter((value): value is string => Boolean(value))),
  ), [imageImportJobs]);

  function renderAssetRows(
    items: PlatformImageAsset[],
    columns: readonly AdminDataColumn[],
    view: 'platform' | 'mine',
    visible: readonly AdminDataColumn[],
  ) {
    const showRegion = visible.some(column => column.id === 'region');
    const showTags = visible.some(column => column.id === 'tags');
    const showStatus = visible.some(column => column.id === 'status');
    return items.map((asset) => {
      const sourceView = creator ? asset.ownerUserId === session.profile?.id ? 'mine' : 'platform' : view;
      const [nameColumn, typeColumn, imageIdColumn, region, tagsColumn] = columns;
      const statusColumn = columns.find(column => column.id === 'status');
      const createdByColumn = columns.find(column => column.id === 'createdBy');
      const actionsColumn = columns.find(column => column.id === 'actions');
      const renameActionKey = `rename:platform:${asset.id}`;
      const visibilityActionKey = `${asset.visibility === 'platform' ? 'unpublish' : 'publish'}:platform:${asset.id}`;
      const taggingActionKey = `tags:platform:${asset.id}`;
      const removeActionKey = `remove:platform:${asset.id}`;
      const isPending = [renameActionKey, visibilityActionKey, taggingActionKey, removeActionKey].some((key) =>
        pendingActionKeys.includes(key),
      );
      const canManageRow = !workspace?.isReadOnly && (sourceView === 'platform'
        ? session.isAdmin && asset.canManage !== false : asset.canManage !== false);
      const canToggleVisibility = canPublishImages && (asset.canChangeVisibility ?? Boolean(asset.ownerUserId));
      const canManageTags = canManageRow && canWriteImages;
      const isImportingAsset =
        importingAssetIds.has(asset.id) ||
        importingAssetIds.has(`${asset.regionId}:${asset.imageId}`) ||
        /^Creating\b/i.test(asset.sourceSnapshotStatus?.trim() ?? '');
      const canCreate = canCreateInstances && !workspace?.isReadOnly && (!workspace || workspace.capabilities.provisioning) && canCreateInstanceFromAsset(asset);
      const regionName = cloudRegionLabel(asset.regionId);
      const visibility = asset.visibility === 'platform' ? '已发布' : '私有';
      const summary = [!showRegion && '虚拟机', !showRegion && regionName, statusColumn && !showStatus && visibility].filter(Boolean).join(' · ');
      const tags = <ImageTagsDropdown
        asset={asset}
        availableTags={platformImageTags}
        compact={!showTags}
        canCreateTags={canManageCloud && sourceView === 'platform'}
        canManage={canManageTags}
        onCreateTag={createPlatformImageTagForAsset}
        onSave={savePlatformImageTags}
      />;

      return (
        <TableRow key={asset.id} data-home-resource-id={asset.id} data-state={asset.id === assetId ? 'selected' : undefined} tabIndex={asset.id === assetId ? -1 : undefined}>
          <AdminDataTableCell className="font-medium" column={nameColumn!}>
            <ImageTableName name={asset.displayName} summary={summary} details={{
              镜像类型: '虚拟机', '镜像 ID': asset.imageId, 区域: regionName, 创建人: getPlatformAssetCreator(asset),
              标签: asset.tags.map(tag => tag.name).join('、') || '无',
            }}>
              {!showTags && canManageTags && tags}
            </ImageTableName>
            {sourceView === 'mine' && isImportingAsset ? <span className="block text-xs text-muted-foreground">
              {asset.sourceSnapshotStatus ? formatCloudImageStatusText(asset.sourceSnapshotStatus, false) : '导入中'}
            </span> : null}
          </AdminDataTableCell>
          <AdminDataTableCell column={typeColumn!}>虚拟机</AdminDataTableCell>
          <AdminDataTableCell className="font-mono text-xs text-muted-foreground" column={imageIdColumn!}>
            {asset.imageId}
          </AdminDataTableCell>
          <AdminDataTableCell column={region!}><AdminDataTableText tooltipContent={asset.regionId}>{regionName}</AdminDataTableText></AdminDataTableCell>
          <AdminDataTableCell column={tagsColumn!}>{showTags && tags}</AdminDataTableCell>
          <AdminDataTableCell column={createdByColumn!}>{getPlatformAssetCreator(asset)}</AdminDataTableCell>
          {statusColumn ? <AdminDataTableCell column={statusColumn}>
            <Badge data-dense-tone={asset.visibility === 'platform' ? 'success' : undefined} variant={asset.visibility === 'platform' ? 'default' : 'secondary'}>
              {visibility}
            </Badge>
          </AdminDataTableCell> : null}
          {actionsColumn ? <AdminDataTableCell column={actionsColumn}>
            <div className="inline-flex flex-nowrap! items-center justify-start gap-1">
              {canCreate ? (
                <Button
                  aria-label={`创建实例 ${asset.displayName}`}
                  onClick={() => handleCreateInstance(asset)}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  创建实例
                </Button>
              ) : null}
              {canManageRow && (canWriteImages || canToggleVisibility || sourceView === 'mine' && canDeleteImages) ? (
                <>
                  {!isImportingAsset ? (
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
                            onSelect={() => void (asset.visibility === 'platform'
                              ? handleUnpublishPlatformAsset(asset)
                              : handlePublishPlatformAsset(asset))}
                          >
                            {asset.visibility === 'platform' ? '回退为私有' : '发布到平台'}
                          </DropdownMenuItem>
                        ) : null}
                        {canWriteImages ? <DropdownMenuItem onSelect={() => openRenameDialog(asset)}>重命名</DropdownMenuItem> : null}
                        {isOpenStack && canWriteImages ? (
                          <DropdownMenuItem onSelect={() => setEditingGlanceAsset(asset)}>
                            硬件属性
                          </DropdownMenuItem>
                        ) : null}
                        {isOpenStack && workspace?.capabilities?.imageExport !== false ? (
                          <DropdownMenuItem
                            onSelect={() => {
                              setImageExportTargetAsset(asset);
                              setImageExportsDialogOpen(true);
                            }}
                          >
                            导出镜像
                          </DropdownMenuItem>
                        ) : null}
                        {sourceView === 'platform' ? (canToggleVisibility ? (
                          <DropdownMenuItem variant="destructive" onSelect={() => setConfirmState({ type: 'unpublish-platform', asset })}>
                            删除(回退为私有)
                          </DropdownMenuItem>
                        ) : null) : canDeleteImages ? (
                          <DropdownMenuItem variant="destructive" onSelect={() => setConfirmState({ type: 'remove-platform', asset })}>
                            {asset.sourceScope === 'public' ? '移除收录' : '删除'}
                          </DropdownMenuItem>
                        ) : null}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                </>
              ) : null}
            </div>
          </AdminDataTableCell> : null}
        </TableRow>
      );
    });
  }

  function renderContainerRows(items: PlatformContainerImage[], columns: readonly AdminDataColumn[], visible: readonly AdminDataColumn[]) {
    const [nameColumn, typeColumn, imageIdColumn, region, tagsColumn, createdByColumn, actionsColumn] = columns;
    return items.map((asset) => {
      const fallbackRepoTag =
        'repository' in asset && typeof (asset as { repository?: unknown }).repository === 'string'
          ? `${(asset as { repository: string; tag?: string }).repository}:${(asset as { tag?: string }).tag || 'latest'}`
          : '';
      const displayName = asset.displayName?.trim() || fallbackRepoTag || asset.id;
      return (
      <TableRow key={`container:${asset.id}`}>
        <AdminDataTableCell className="font-medium" column={nameColumn!}>
          <ImageTableName name={displayName} summary={visible.some(column => column.id === 'type') ? undefined : '容器'}
            details={{ 镜像类型: '容器', 创建人: asset.creator || '—', 'ACR 匹配': asset.acrMatch ? acrMatchLabels[asset.acrMatch] : '—' }} />
        </AdminDataTableCell>
        <AdminDataTableCell column={typeColumn!}><span title={asset.acrMatch ? acrMatchLabels[asset.acrMatch] : undefined}>容器</span></AdminDataTableCell>
        <AdminDataTableCell column={imageIdColumn!}>—</AdminDataTableCell>
        <AdminDataTableCell column={region!}>—</AdminDataTableCell>
        <AdminDataTableCell column={tagsColumn!}>—</AdminDataTableCell>
        <AdminDataTableCell column={createdByColumn!}>{asset.creator || '—'}</AdminDataTableCell>
        {actionsColumn ? <AdminDataTableCell column={actionsColumn}>
          {canManageCloud && !workspace?.isReadOnly ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild><Button aria-label={`更多操作 ${displayName}`} disabled={pendingActionKeys.includes(`remove:container:${asset.id}`)} size="icon-sm" type="button" variant="ghost"><MoreHorizontal aria-hidden="true" /></Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end"><DropdownMenuItem variant="destructive" onSelect={() => setConfirmState({ type: 'remove-container', asset })}>移除收录</DropdownMenuItem></DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </AdminDataTableCell> : null}
      </TableRow>
      );
    });
  }

  function renderScopeRows(scope: 'custom' | 'public', snapshots: ImageSnapshot[], columns: readonly AdminDataColumn[], visible: readonly AdminDataColumn[]) {
    const showRegion = visible.some(column => column.id === 'region');
    const showStatus = visible.some(column => column.id === 'status');
    return snapshots.map((snapshot) => {
      const [nameColumn, imageIdColumn, region, osColumn, statusColumn, actionsColumn] = columns;
      const isCollected = collectedImageIds.has(`${snapshot.regionId}:${snapshot.imageId}`);
      const collectActionKey = `collect:${snapshot.id}`;
      const deleteActionKey = `delete:custom:${snapshot.id}`;
      const isCollectPending = pendingActionKeys.includes(collectActionKey);
      const isDeletePending = pendingActionKeys.includes(deleteActionKey);
      const regionName = cloudRegionLabel(snapshot.regionId);
      const system = snapshot.platform?.trim() || snapshot.osType?.trim() || '—';
      const status = snapshot.status === 'Deleted' && snapshot.ownedSnapshotCleanup ? '快照待回收' : formatImageStatus(snapshot);
      const isImportingSnapshot = imageImportJobs.some(
        (job) =>
          job.status === 'importing' &&
          (job.sourceSnapshotId === snapshot.id || (job.regionId === snapshot.regionId && job.imageId === snapshot.imageId)),
      );

      return (
        <TableRow key={snapshot.id}>
          <AdminDataTableCell className="font-medium" column={nameColumn!}>
            <ImageTableName name={snapshot.sourceImageName}
              summary={showStatus ? undefined : `${showRegion ? system : regionName} · ${status}`}
              details={{ '镜像 ID': snapshot.imageId, 区域: regionName, 操作系统: system, 状态: status }} />
          </AdminDataTableCell>
          <AdminDataTableCell className="font-mono text-xs text-muted-foreground" column={imageIdColumn!}>
            {snapshot.imageId}
          </AdminDataTableCell>
          <AdminDataTableCell column={region!}><AdminDataTableText tooltipContent={snapshot.regionId}>{regionName}</AdminDataTableText></AdminDataTableCell>
          <AdminDataTableCell column={osColumn!}>
            <AdminDataTableText>{system}</AdminDataTableText>
          </AdminDataTableCell>
          <AdminDataTableCell column={statusColumn!}>
            <Badge data-dense-tone={snapshot.isAvailable ? 'success' : /^Creating\b/i.test(snapshot.status ?? '') ? 'warning' : undefined} variant={snapshot.isAvailable ? 'default' : 'secondary'}>{status}</Badge>
          </AdminDataTableCell>
          {actionsColumn ? <AdminDataTableCell column={actionsColumn}>
            <div className="inline-flex flex-nowrap! items-center justify-start gap-1">
              {canManageCloud && canWriteImages && !workspace?.isReadOnly ? (
                <Button
                  disabled={isCollected || isCollectPending || !snapshot.isAvailable || !canCheckImportStatus || isImportingSnapshot}
                  aria-label={`${isCollected ? '已收录' : '收录到平台'} ${snapshot.sourceImageName}`}
                  onClick={() => setCollectDraft({ snapshot, displayName: '', tagIds: [], error: '' })}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {isCollected ? '已收录' : '收录到平台'}
                </Button>
              ) : null}
              {scope === 'custom' && canManageCloud && canDeleteImages && !workspace?.isReadOnly && canCheckImportStatus && !isImportingSnapshot ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button aria-label={`更多操作 ${snapshot.sourceImageName}`} disabled={isDeletePending} size="icon-sm" type="button" variant="ghost"><MoreHorizontal aria-hidden="true" /></Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem
                      disabled={isDeletePending}
                      aria-label={`${snapshot.status === 'Deleted' && snapshot.ownedSnapshotCleanup ? '回收快照' : '删除'} ${snapshot.sourceImageName}`}
                      onSelect={() => {
                        setActionErrorMessage('');
                        setConfirmState({ type: 'delete-custom', snapshot, deleteOwnedSnapshots: Boolean(snapshot.ownedSnapshotCleanup && (snapshot.status === 'Deleted' || snapshot.ownedSnapshotCleanup.status === 'deleting')) });
                      }}
                      variant="destructive"
                    >
                      {snapshot.status === 'Deleted' && snapshot.ownedSnapshotCleanup ? '回收快照' : '删除'}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </div>
          </AdminDataTableCell> : null}
        </TableRow>
      );
    });
  }

  const activeMainView = !session.isAdmin
    ? activeTab === 'mine'
      ? 'mine'
      : 'platform'
    : activeTab === 'platform' || activeTab === 'mine'
      ? activeTab
      : 'cloud';
  const activeTabTitle =
    activeTab === 'platform'
      ? '平台镜像'
      : activeTab === 'mine'
        ? '我的镜像'
        : activeTab === 'custom'
          ? `${providerName}自定义镜像`
          : `${providerName}公共镜像`;
  const syncReport = activeTab === 'custom' ? customScope?.sync : activeTab === 'public' ? publicScope?.sync : undefined;
  const viewColumns = { platform: PLATFORM_COLUMNS, mine: ASSET_COLUMNS, custom: CLOUD_IMAGE_COLUMNS, public: PUBLIC_IMAGE_COLUMNS }[activeTab];
  const activeColumns = hasImageActions ? viewColumns : viewColumns.filter(column => column.id !== 'actions');
  const activeTabError = activeTab === 'platform' ? (!activeItemsCount && !platformPending ? platformError : '') : tabErrors[activeTab] ?? '';
  const activeRevalidationError = revalidationErrors[activeTab] ?? '';
  const isActiveTabLoading = activeTab === 'platform' ? platformPending && !activeItemsCount : !loadedTabs[activeTab] && !activeTabError;
  const isRefreshing = refreshingTabs[activeTab] || (isLoading && loadedTabs[activeTab]);
  const hasActiveFilters = !!searchName || !!regionFilter || (activeTab === 'platform' && (!!platformTypeFilter || !!platformCreatedByFilter || !!platformTagFilter)) || (activeTab === 'mine' && !!myTagFilter);
  const emptyState = hasActiveFilters
    ? {
        title: '没有匹配的镜像',
        description: regionFilter ? '可切换到全部区域，或调整其他筛选条件。' : '请调整搜索词或筛选条件。',
      }
    : activeTab === 'platform'
      ? {
          title: '当前没有平台镜像',
          description: '已发布的私有镜像和已收录的镜像会列在这里。',
        }
      : activeTab === 'mine'
        ? {
            title: '当前没有我的镜像',
            description: '本人导入和从实例打包的镜像会列在这里。',
          }
        : {
            title: '当前没有可展示的云镜像',
            description: '可以切换镜像来源查看其他镜像。',
          };

  function retryActiveTabLoad() {
    if (wantsContainers && containerError) {
      setContainerAttempt(value => value + 1);
      if (!wantsVm || !tabErrors.platform) return;
    }
    clearTabError(activeTab);
    setLoadAttempt((current) => current + 1);
  }

  function retryRevalidation(tab: ActiveTab) {
    clearRevalidationError(tab);

    if (tab === 'mine' && session.token) {
      void refreshMyAssets(session.token, () => true, { isRevalidation: true, force: true });
    }
  }

  if (!session.isReady) {
    return null;
  }

  if (!session.token) {
    return null;
  }

  const cloudSourceOptions = [
    { label: providerName + '自定义镜像', value: 'custom' },
    { label: providerName + '公共镜像', value: 'public' },
    ...(provider === 'alibaba_cloud' ? [{ label: 'ACR 容器镜像', value: 'acr' }] : []),
  ];
  const cloudSource = showAcr ? 'acr' : activeTab === 'public' ? 'public' : 'custom';
  const isCloudView = activeMainView === 'cloud' && !showMogong && !showOpenStackContainers;
  const sourceView = showOpenStackContainers ? 'openstack-containers' : showMogong ? 'mogong' : activeMainView;
  const sourceViews = creator && canReadPrivateImages ? [
    { label: '我创建的镜像', value: 'mine', icon: imageSourceIcons.mine },
  ] : [
    { label: '平台镜像', value: 'platform', icon: imageSourceIcons.platform },
    ...(canReadPrivateImages ? [{ label: '我的镜像', value: 'mine', icon: imageSourceIcons.mine }] : []),
    ...(isOpenStack ? [{ label: '容器镜像', value: 'openstack-containers', icon: imageSourceIcons.mogong }] : []),
    ...(provider === 'alibaba_cloud' ? [{ label: '墨攻镜像中心', value: 'mogong', icon: imageSourceIcons.mogong }] : []),
    ...(canManageCloud ? [{ label: '云上镜像来源', value: 'cloud', icon: imageSourceIcons.cloud }] : []),
  ];
  function changeSourceView(view: string) {
    if (view === 'openstack-containers' && isOpenStack) {
      setShowOpenStackContainers(true);
      setShowMogong(false);
      return;
    }
    if (view === 'mogong' && provider === 'alibaba_cloud') {
      setShowOpenStackContainers(false);
      setShowMogong(true);
      return;
    }
    if (view === 'platform' || view === 'mine' || view === 'cloud') {
      setShowOpenStackContainers(false);
      setShowMogong(false);
      setActiveMainView(view);
    }
  }
  function changeCloudSource(value: string) {
    setAcrSelected(value === 'acr');
    if (value === 'custom' || value === 'public') setActiveTab(value);
  }

  return (
    <Tabs className="admin-screen image-center-screen admin-pagination-screen gap-0 max-sm:[&_.admin-list-search]:w-full" value={sourceView} onValueChange={changeSourceView}>
      <section data-workbench-directory="" className="admin-workbench-surface admin-pagination-surface">
        <AdminPageHeader title="镜像中心"
          filters={<AdminListViewTabs label="镜像来源" views={sourceViews} />}
          action={
            showOpenStackContainers ? null : (
            <div className="flex flex-wrap items-center gap-2">
              {isOpenStack && workspace?.capabilities?.imageExport !== false ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setImageExportTargetAsset(null);
                    setImageExportsDialogOpen(true);
                  }}
                >
                  下载导出任务
                </Button>
              ) : null}
              {canReadPrivateImages ? <Button type="button" variant="outline" onClick={() => setPackTasksOpen(true)}>镜像导出</Button> : null}
            </div>
            )
          } />
        <WorkbenchResourceContext />
        {isPageActive && canReadPrivateImages && packTasksOpen ? <PackedImageTasksDialog key={`${session.profile?.id}:${workspace?.id}:${session.token}`} apiBaseUrl={apiBaseUrl} token={session.token} open onOpenChange={setPackTasksOpen} canVerifyImages={canWriteImages} /> : null}
        {isPageActive ? <AdminActionNotice message={imageImportSuccessMessage || null} tone="info" onDismiss={() => setImageImportSuccessMessage('')} /> : null}

        <AdminListToolbar
          compactViewAction
          filtersAtStart
          onSearchChange={setSearchName}
          searchLabel={showOpenStackContainers ? '筛选容器镜像' : showAcr ? '筛选 ACR 镜像' : '筛选镜像名'}
          searchPlaceholder={showOpenStackContainers ? '搜索仓库名、Tag 或摘要' : showAcr ? '搜索仓库、标签或地域' : '搜索镜像名、ID 或区域'}
          searchValue={searchName}
          searchControls={showOpenStackContainers ? null : isCloudView ? (
            <>
              <div className="inline-flex max-w-full overflow-x-auto" data-cel-view-buttons="" role="group" aria-label="云上镜像来源切换">
                {cloudSourceOptions.map(({ label, value }) => (
                  <Button aria-pressed={cloudSource === value} key={value} onClick={() => changeCloudSource(value)}
                    size="sm" type="button" variant="ghost">{label}</Button>
                ))}
              </div>
              {regionControl}
            </>
          ) : (
            <div className={cn('w-full max-w-full [&_[data-slot=select-value]]:block! [&_[data-slot=select-value]]:truncate', activeTab === 'platform' && !showMogong
              ? showRegionFilter ? 'sm:w-[32rem]' : 'sm:w-[24rem]' : 'sm:w-[19rem]')}>
              {showMogong ? <div ref={setMogongFilterHost} /> : activeTab === 'platform' ? (
                <div className={cn('grid w-full grid-cols-2 gap-2', showRegionFilter ? 'sm:grid-cols-4' : 'sm:grid-cols-3')}>
                  {!isOpenStack ? (
                    <AdminSelectField ariaLabel="按镜像类型筛选" emptyOptionLabel="全部类型"
                      onValueChange={setPlatformTypeFilter} options={[{ label: '虚拟机', value: 'vm' }, { label: '容器', value: 'container' }]} value={platformTypeFilter} />
                  ) : null}
                  <AdminSelectField
                    ariaLabel="按创建人筛选"
                    className="w-full"
                    emptyOptionLabel="全部创建人"
                    onValueChange={(value) => {
                      setPlatformCreatedByFilter(value);
                      setPage('platform', 1);
                    }}
                    options={platformCreators.map((creator) => ({ label: creator, value: creator }))}
                    value={platformCreatedByFilter}
                  />
                  <AdminSelectField
                    ariaLabel="按标签筛选"
                    className="w-full"
                    emptyOptionLabel="全部标签"
                    onValueChange={(value) => {
                      setPlatformTagFilter(value);
                      setPage('platform', 1);
                    }}
                    options={platformImageTags.map((tag) => ({ label: tag.name, value: tag.id }))}
                    value={platformTagFilter}
                  />
                  {regionControl}
                </div>
              ) : activeTab === 'mine' ? (
                <div className="grid w-full grid-cols-2 gap-2">
                  <AdminSelectField
                    ariaLabel="按标签筛选"
                    className="w-full"
                    emptyOptionLabel="全部标签"
                    onValueChange={(value) => {
                      setMyTagFilter(value);
                      setPage('mine', 1);
                    }}
                    options={platformImageTags.map((tag) => ({ label: tag.name, value: tag.id }))}
                    value={myTagFilter}
                  />
                  {regionControl}
                </div>
              ) : null}
            </div>
          )}
          action={
            <div className={session.isAdmin ? 'cel-image-toolbar-actions flex w-56 flex-wrap items-center gap-2' : 'flex flex-wrap items-center gap-2'}>
              {showOpenStackContainers ? <div data-slot="image-toolbar-portal" ref={setOpenStackContainerActionHost} /> : null}
              {!showOpenStackContainers && canManageCloud && activeTab !== 'mine' ? <Button disabled={workspace?.isReadOnly || pendingActionKeys.length > 0} onClick={() => { setTagManagerError(''); setTagManagerOpen(true); }} size="sm" type="button" variant="outline">管理标签</Button> : null}
              {showOpenStackContainers ? null : showMogong ? <div data-slot="image-toolbar-portal" ref={setMogongActionHost} /> : showAcr ? <div data-slot="image-toolbar-portal" ref={setAcrActionHost} /> : canUploadImages && (activeTab === 'mine' || activeTab === 'platform' && session.isAdmin) ? (
                <Button
                  disabled={!canImportImages || pendingActionKeys.includes('create:image-import')}
                  title={imageImportUnavailableMessage ?? undefined}
                  onClick={openImageImportDialog}
                  size="sm"
                  type="button"
                >
                  <Upload aria-hidden="true" />
                  上传镜像
                </Button>
              ) : activeTab === 'custom' && canManageCloud ? (
                <Button
                  disabled={workspace?.isReadOnly || pendingActionKeys.includes('sync:custom')}
                  onClick={() => void handleSyncCustomImages()}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <RefreshCw aria-hidden="true" />
                  同步镜像
                </Button>
              ) : activeTab === 'public' && canManageCloud ? (
                <Button
                  disabled={workspace?.isReadOnly || pendingActionKeys.includes('sync:public')}
                  onClick={() => void handleSyncPublicImages()}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <RefreshCw aria-hidden="true" />
                  同步公共镜像
                </Button>
              ) : undefined}
            </div>
          }
        >
          <TabsContent className="admin-list-toolbar-panel flex min-h-0 flex-1 flex-col" value={sourceView}>
            {showOpenStackContainers ? (
              <OpenStackContainerImagesView
                apiBaseUrl={apiBaseUrl}
                token={session.token}
                search={searchName}
                actionHost={openStackContainerActionHost}
                readOnly={Boolean(workspace?.isReadOnly)}
                canWrite={canWriteImages}
                canDelete={canDeleteImages}
                canSync={canManageCloud}
                canManagePlatform={canManageCloud}
                currentUserId={session.profile?.id ?? null}
                logout={session.logout}
              />
            ) : showMogong ? (
              <MogongImageCatalogView
                apiBaseUrl={apiBaseUrl}
                actionHost={mogongActionHost}
                filterHost={mogongFilterHost}
                token={session.token}
                search={searchName}
                readOnly={Boolean(workspace?.isReadOnly) || !canWriteImages}
                canSync={canManageCloud}
                canReadPrivate={canReadPrivateImages}
                canCollectImages={canWriteImages}
                cacheScope={permissionScope}
                refreshRevision={mogongRefreshRevision}
                logout={session.logout}
                onCollected={(asset) => { syncAssetAcrossViews(asset); setMogongRefreshRevision((value) => value + 1); }}
                onContainerCollected={(asset) => {
                  screenCache?.invalidate(apiBaseUrl, session.token, 'platform-container-images:');
                  screenCache?.invalidate(apiBaseUrl, session.token, 'image-center:mogong');
                  setPlatformContainers((current) => current.some((item) => item.id === asset.id) ? current : [asset, ...current]);
                  setMogongRefreshRevision((value) => value + 1);
                }}
              />
            ) : showAcr ? (
              <AcrImageCatalogView apiBaseUrl={apiBaseUrl} token={session.token} search={searchName}
                actionHost={acrActionHost} readOnly={Boolean(workspace?.isReadOnly)} logout={session.logout} onCatalogChanged={invalidateAcrMatches} />
            ) : <AdminPaginatedList
              key={activeTab}
              className="mt-4"
              footer={
                !isActiveTabLoading && !platformPending && !activeTabError && activeItemsCount ? (
                  <AdminPaginationControls
                    navigationOnly={Boolean(platformError)}
                    label={`${activeTabTitle} 分页`}
                    pageSize={pageSize}
                    pagination={activePagination}
                    onPageSelect={(pageNumber) => setPage(activeTab, pageNumber)}
                    onPageSizeChange={handlePageSizeChange}
                  />
                ) : null
              }
            >
                <div className="space-y-4">
                  {activeTab === 'mine' && visibleImageImportJobs.length > 0 ? (
                    <div className="image-import-job-list" aria-live="polite">
                      {visibleImageImportJobs.slice(0, 3).map((job) => (
                        <div key={job.id} className={`image-import-job image-import-job--${job.status}`}>
                          <strong>{job.displayName}</strong>
                          <span>{job.status === 'available' && job.errorMessage ? '临时文件清理重试中' : formatImportStatus(job.status)}</span>
                          {job.errorMessage ? <AdminNotice tone="error">{job.errorMessage}</AdminNotice> : null}
                          {canUploadImages && job.status === 'failed' && !job.imageId ? (
                            <Button
                              disabled={!canImportImages || pendingActionKeys.includes(`retry:image-import:${job.id}`)}
                              onClick={() => void handleRetryImageImport(job)}
                              size="sm"
                              type="button"
                              variant="outline"
                            >
                              重试导入
                            </Button>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ) : null}

                  <div>
                    <AdminDataTable rangeDirectory
                      columns={activeColumns}
                      contentVersion={tableContentVersions[activeTab]}
                      isRefreshing={isRefreshing}
                      label={activeTabTitle}
                    >
                      {(columns, visible) => {
                        const actionErrorRow = actionErrorMessage || metadataErrorMessage ? (
                          <TableRow className="hover:bg-transparent">
                            <TableCell className="px-3 py-3 text-sm text-destructive whitespace-normal" colSpan={columns.length}>
                              <AdminNotice tone="error" actions={!actionErrorMessage && metadataErrorMessage
                                ? <Button size="sm" variant="outline" onClick={() => setMetadataAttempt(value => value + 1)}>重试配置</Button> : undefined}>{actionErrorMessage || metadataErrorMessage}</AdminNotice>
                            </TableCell>
                          </TableRow>
                        ) : null;
                        const failedRegions = syncReport?.failedRegions ?? [];
                        const revalidationErrorRow = failedRegions.length ? (
                          <TableRow><TableCell colSpan={columns.length}><AdminNotice tone="warning">
                            已同步 {syncReport!.syncedRegions.length} 个区域。{failedRegions.map(cloudRegionLabel).join('、')} 读取失败，保留上次结果。
                          </AdminNotice></TableCell></TableRow>
                        ) : activeRevalidationError ? (
                          <AdminDataTableRevalidationNotice
                            columns={columns}
                            description={activeRevalidationError}
                            onRetry={activeTab === 'mine' ? () => retryRevalidation('mine') : undefined}
                            retryAriaLabel={activeTab === 'mine' ? '重试加载我的镜像' : undefined}
                          />
                        ) : null;

                        if (activeTabError) {
                          return (
                            <AdminDataTableState
                              columns={columns}
                              description={activeTabError}
                              onRetry={retryActiveTabLoad}
                              title={`无法加载${activeTabTitle}`}
                              variant="error"
                            />
                          );
                        }

                        if (isActiveTabLoading) {
                          return (
                            <TableLoadingState
                              columnCount={columns.length}
                              label={`正在加载${activeTabTitle}`}
                              rowCount={5}
                            />
                          );
                        }

                        if (!activeItemsCount) {
                          return (
                            <>
                              {revalidationErrorRow}
                              {actionErrorRow}
                              <AdminDataTableState
                                columns={columns}
                                description={emptyState.description}
                                title={emptyState.title}
                                variant="empty"
                              />
                            </>
                          );
                        }

                        if (activeTab === 'platform') {
                          return (
                            <>
                              {revalidationErrorRow}
                              {actionErrorRow}
                              {renderAssetRows(pagedPlatformAssets, columns, 'platform', visible)}
                              {!isOpenStack ? renderContainerRows(pagedPlatformContainers, columns, visible) : null}
                              {platformPending && <TableRow><TableCell colSpan={columns.length}>
                                <ContentActivity label={vmPending ? '正在加载虚拟机镜像' : '正在加载容器镜像'} />
                              </TableCell></TableRow>}
                              {platformError && <TableRow><TableCell colSpan={columns.length}>
                                <AdminNotice tone="error" actions={<Button size="sm" variant="outline" onClick={retryActiveTabLoad}>重试加载</Button>}>{platformError}</AdminNotice>
                              </TableCell></TableRow>}
                            </>
                          );
                        }

                        if (activeTab === 'mine') {
                          return (
                            <>
                              {revalidationErrorRow}
                              {actionErrorRow}
                              {renderAssetRows(pagedMyAssets, columns, 'mine', visible)}
                            </>
                          );
                        }

                        return (
                          <>
                            {revalidationErrorRow}
                            {actionErrorRow}
                            {activeTab === 'custom'
                              ? renderScopeRows('custom', pagedCustomSnapshots, columns, visible)
                              : renderScopeRows('public', pagedPublicSnapshots, columns, visible)}
                          </>
                        );
                      }}
                    </AdminDataTable>
                  </div>

                </div>
            </AdminPaginatedList>}
          </TabsContent>
        </AdminListToolbar>

          {collectDraft ? (
            <AdminDialog open title="收录到平台" size="compact"
              description="仅在平台生效，不修改云端镜像。"
              pending={pendingActionKeys.includes(`collect:${collectDraft.snapshot.id}`)}
              onOpenChange={open => { if (!open && !collectSubmittingRef.current) setCollectDraft(null); }}
              footer={<>
                <Button disabled={collectSubmittingRef.current} onClick={() => setCollectDraft(null)} type="button" variant="outline">取消</Button>
                <Button disabled={collectSubmittingRef.current} form="collect-platform-image-form" type="submit">{collectDraft.asset ? '保存标签' : '确认收录'}</Button>
              </>}>
              <form id="collect-platform-image-form" className="grid gap-4" onSubmit={event => { event.preventDefault(); void handleCollectSnapshot(); }}>
                <p className="break-all text-xs text-muted-foreground">云端镜像：{collectDraft.snapshot.sourceImageName}<br />{collectDraft.snapshot.imageId}</p>
                <div className="grid gap-1.5">
                  <Label htmlFor="collect-platform-image-name">平台镜像名</Label>
                  <Input autoFocus id="collect-platform-image-name" required value={collectDraft.displayName}
                    disabled={Boolean(collectDraft.asset) || collectSubmittingRef.current}
                    placeholder="请输入平台镜像名" onChange={event => setCollectDraft({ ...collectDraft, displayName: event.target.value, error: '' })} />
                </div>
                <fieldset disabled={collectSubmittingRef.current} className="grid gap-2">
                  <legend className="mb-2 text-sm font-medium">已有标签（可选）</legend>
                  <div className="grid max-h-48 gap-2 overflow-y-auto">
                    {platformImageTags.map(tag => <label className="flex items-center gap-2 text-sm" key={tag.id}>
                      <Checkbox checked={collectDraft.tagIds.includes(tag.id)} onCheckedChange={checked => setCollectDraft({ ...collectDraft,
                        tagIds: checked === true ? [...new Set([...collectDraft.tagIds, tag.id])] : collectDraft.tagIds.filter(id => id !== tag.id), error: '' })} />
                      {tag.name}
                    </label>)}
                    {!platformImageTags.length ? <p className="text-xs text-muted-foreground">暂无已有标签，可先不设置。</p> : null}
                  </div>
                </fieldset>
                {collectDraft.error ? <AdminNotice tone="error">{collectDraft.error}</AdminNotice> : null}
              </form>
            </AdminDialog>
          ) : null}

          {tagManagerOpen && canManageCloud ? (
            <AdminDialog
              open
              title={deletingTag ? '确认删除镜像标签' : '管理镜像标签'}
              description={deletingTag ? `删除“${deletingTag.name}”及当前账号下所有镜像的此标签关联，镜像和云资源会保留。` : undefined}
              pending={pendingActionKeys.includes('delete:platform-image-tag')}
              onOpenChange={(open) => { if (!open) { setTagManagerOpen(false); setDeletingTag(null); setTagManagerError(''); } }}
              footer={deletingTag ? <>
                <Button disabled={pendingActionKeys.includes('delete:platform-image-tag')} onClick={() => { setDeletingTag(null); setTagManagerError(''); }} type="button" variant="outline">取消</Button>
                <Button disabled={pendingActionKeys.includes('delete:platform-image-tag')} onClick={() => void handleDeleteTag()} type="button" variant="destructive">确认删除标签</Button>
              </> : undefined}
            >
              {tagManagerError ? <AdminNotice tone="error">{tagManagerError}</AdminNotice> : null}
              {!deletingTag ? <ul className="max-h-80 divide-y overflow-y-auto">
                {platformImageTags.map(tag => <li className="flex min-w-0 items-center justify-between gap-3 py-2" key={tag.id}>
                  <span className="min-w-0 break-words">{tag.name}</span>
                  <Button aria-label={`删除标签 ${tag.name}`} onClick={() => { setTagManagerError(''); setDeletingTag(tag); }} size="sm" type="button" variant="destructive">删除</Button>
                </li>)}
                {platformImageTags.length === 0 ? <li><AsyncContentState variant="empty" title="暂无镜像标签" /></li> : null}
              </ul> : null}
            </AdminDialog>
          ) : null}

          {imageImportDraft ? (
            <ImageCenterDialog
              size={isOpenStack ? 'wide' : 'standard'}
              description={
                isOpenStack
                  ? hasSwiftObjectStorage
                    ? '将使用 OpenStack Swift SLO 分段临时链接断点续传，合并后导入 Glance。'
                    : '当前环境未启用 Swift 对象存储，将自动通过服务端流式直传至 OpenStack Glance。'
                  : undefined
              }
              footer={
                <>
                  <Button disabled={pendingActionKeys.includes('create:image-import')} type="button" variant="outline" onClick={closeImageImportDialog}>
                    取消
                  </Button>
                  <Button
                    disabled={pendingActionKeys.includes('create:image-import') || !canImportImages}
                    form="image-import-form"
                    type="submit"
                  >
                    {pendingActionKeys.includes('create:image-import') ? '正在处理…' : '上传并导入'}
                  </Button>
                </>
              }
              pending={pendingActionKeys.includes('create:image-import')}
              title="上传本地镜像"
              onClose={closeImageImportDialog}
            >
              <form
                className="grid gap-3"
                id="image-import-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleSubmitImageImport();
                }}
              >
                {!isOpenStack ? (
                  <p className="image-import-dialog-copy">
                    {(!workspace || canManageCloud) && <>文件会直接上传到已配置的私有 {objectStorageName} Bucket，再由{providerName}导入为自定义镜像。</>}
                    主机名和密码会作为后续创建实例的默认值，不会修改原始镜像文件。
                  </p>
                ) : null}
                <fieldset className={cn('grid gap-3 border-0 p-0', isOpenStack ? 'sm:grid-cols-2' : 'gap-4')} disabled={pendingActionKeys.includes('create:image-import')}>
                  <div className={cn('grid min-w-0 gap-1.5', isOpenStack ? 'sm:col-span-2' : undefined)}>
                    <Label htmlFor="image-import-file">系统盘镜像文件</Label>
                    <Input
                      autoFocus
                      aria-label="系统盘镜像文件"
                      className="h-auto py-2"
                      id="image-import-file"
                      type="file"
                      accept={isOpenStack ? '.qcow2,.raw,.vmdk,.vhd,.iso' : '.qcow2,.raw,.vhd'}
                      onChange={(event) => {
                        const file = event.target.files?.[0] ?? null;
                        const format = file ? inferImageFormat(file.name, provider) : null;
                        updateImageImportDraft({
                          file,
                          ...(format ? { imageFormat: format } : {}),
                          ...(!imageImportDraft.displayName.trim() && file
                            ? { displayName: file.name.replace(/\.[^.]+$/, '') }
                            : {}),
                        });
                      }}
                      required
                    />
                    <small>{isOpenStack ? '支持 QCOW2、RAW、VMDK、VHD、ISO 格式。' : '仅支持 QCOW2、RAW、VHD；首期只导入系统盘。'}</small>
                  </div>
                  <div className="grid min-w-0 gap-1.5">
                    <Label htmlFor="image-import-name">镜像名</Label>
                    <Input aria-label="上传镜像名" id="image-import-name" value={imageImportDraft.displayName} onChange={(event) => updateImageImportDraft({ displayName: event.target.value })} required />
                  </div>
                  <div className="grid min-w-0 gap-1.5">
                    <Label htmlFor="image-import-host-name">默认主机名</Label>
                    <Input aria-label="上传镜像默认主机名" id="image-import-host-name" value={imageImportDraft.defaultHostName} onChange={(event) => updateImageImportDraft({ defaultHostName: event.target.value })} placeholder="可选，创建实例时使用" />
                  </div>
                  <div className="grid min-w-0 gap-1.5">
                    <Label htmlFor="image-import-password">默认登录密码</Label>
                    <Input aria-label="上传镜像默认登录密码" id="image-import-password" type="password" value={imageImportDraft.defaultPassword} onChange={(event) => updateImageImportDraft({ defaultPassword: event.target.value })} autoComplete="new-password" placeholder="可选，保存后不再回显" />
                  </div>
                  <div className="grid min-w-0 gap-1.5">
                    <Label htmlFor="image-import-description">备注</Label>
                    <Input aria-label="上传镜像备注" id="image-import-description" value={imageImportDraft.description} onChange={(event) => updateImageImportDraft({ description: event.target.value })} placeholder="镜像用途或来源说明" />
                  </div>
                  <div className="grid min-w-0 gap-1.5">
                    <Label htmlFor="image-import-os-type">操作系统</Label>
                    <AdminSelectField
                      ariaLabel="上传镜像操作系统"
                      id="image-import-os-type"
                      onValueChange={(value) =>
                        updateImageImportDraft({ osType: value as ImageImportDialogDraft['osType'] })
                      }
                      options={[
                        { label: 'Linux', value: 'linux' },
                        { label: 'Windows', value: 'windows' },
                      ]}
                      value={imageImportDraft.osType}
                    />
                  </div>
                  <div className="grid min-w-0 gap-1.5">
                    <Label htmlFor="image-import-platform">{provider === 'tencent_cloud' ? '操作系统发行版' : '系统版本 / 平台'}</Label>
                    <Input aria-label="上传镜像系统版本" id="image-import-platform" value={imageImportDraft.platform} onChange={(event) => updateImageImportDraft({ platform: event.target.value })} placeholder={provider === 'tencent_cloud' ? '例如 Ubuntu' : '例如 Ubuntu 22.04'} required={provider === 'tencent_cloud'} />
                  </div>
                  {provider === 'tencent_cloud' ? <div className="grid gap-1.5">
                    <Label htmlFor="image-import-os-version">操作系统版本</Label>
                    <Input aria-label="上传镜像操作系统版本" id="image-import-os-version" value={imageImportDraft.osVersion} onChange={(event) => updateImageImportDraft({ osVersion: event.target.value })} placeholder="填写镜像实际系统版本" required />
                    <p className="text-sm text-muted-foreground">发行版和版本须与镜像一致，提交后由腾讯云核验支持矩阵。</p>
                  </div> : null}
                  <div className="grid min-w-0 gap-1.5">
                    <Label htmlFor="image-import-architecture">架构</Label>
                    <AdminSelectField
                      ariaLabel="上传镜像架构"
                      id="image-import-architecture"
                      onValueChange={(value) =>
                        updateImageImportDraft({ architecture: value as ImageImportDialogDraft['architecture'] })
                      }
                      options={[
                        { label: 'x86_64', value: 'x86_64' },
                        { label: 'arm64', value: 'arm64' },
                      ]}
                      value={imageImportDraft.architecture}
                    />
                  </div>
                  <div className="grid min-w-0 gap-1.5">
                    <Label htmlFor="image-import-boot-mode">启动模式</Label>
                    <AdminSelectField
                      ariaLabel="上传镜像启动模式"
                      id="image-import-boot-mode"
                      onValueChange={(value) =>
                        updateImageImportDraft({ bootMode: value as ImageImportDialogDraft['bootMode'] })
                      }
                      options={[
                        { label: 'BIOS', value: 'BIOS' },
                        { label: 'UEFI', value: 'UEFI' },
                      ]}
                      value={imageImportDraft.bootMode}
                    />
                  </div>
                  <div className="grid min-w-0 gap-1.5">
                    <Label htmlFor="image-import-format">镜像格式</Label>
                    <AdminSelectField
                      ariaLabel="上传镜像格式"
                      id="image-import-format"
                      onValueChange={(value) =>
                        updateImageImportDraft({ imageFormat: value as ImageImportDialogDraft['imageFormat'] })
                      }
                      options={
                        isOpenStack
                          ? [
                              { label: 'QCOW2', value: 'qcow2' },
                              { label: 'RAW', value: 'raw' },
                              { label: 'VMDK', value: 'vmdk' },
                              { label: 'VHD', value: 'vhd' },
                              { label: 'ISO', value: 'iso' },
                            ]
                          : [
                              { label: 'QCOW2', value: 'qcow2' },
                              { label: 'RAW', value: 'raw' },
                              { label: 'VHD', value: 'vhd' },
                            ]
                      }
                      value={imageImportDraft.imageFormat}
                    />
                  </div>
                  <div className="grid min-w-0 gap-1.5">
                    <Label htmlFor="image-import-system-disk-size">系统盘大小（GiB）</Label>
                    <Input aria-label="上传镜像系统盘大小" id="image-import-system-disk-size" type="number" min="1" max="2048" value={imageImportDraft.systemDiskSize} onChange={(event) => updateImageImportDraft({ systemDiskSize: event.target.value })} required />
                  </div>
                  {isOpenStack ? (
                    <div className="sm:col-span-2">
                      <OpenStackGlancePropertyFields
                        value={imageImportDraft.glance}
                        disabled={pendingActionKeys.includes('create:image-import')}
                        onChange={next => updateImageImportDraft({ glance: next })}
                      />
                    </div>
                  ) : null}
                </fieldset>
                {imageImportProgress !== null ? (
                  <div className="image-import-progress" aria-live="polite">
                    <span>
                      {imageImportProgressLabel ||
                        (imageImportProgress < 100
                          ? `正在上传到 ${objectStorageName}：${imageImportProgress}%`
                          : `文件上传完成，正在提交${providerName}导入任务…`)}
                    </span>
                    <progress value={imageImportProgress} max="100">{imageImportProgress}%</progress>
                  </div>
                ) : null}
                {imageImportErrorMessage ? <AdminNotice tone="error" className="image-import-dialog-error">{imageImportErrorMessage}</AdminNotice> : null}
              </form>
            </ImageCenterDialog>
          ) : null}

          {renamingAsset ? <ImageRenameDialog name={renameDraft} onChange={setRenameDraft}
            returnFocusId={`platform-image-actions-${renamingAsset.id}`}
            pending={pendingActionKeys.includes(`rename:platform:${renamingAsset.id}`)} error={actionErrorMessage}
            onClose={closeRenameDialog} onSave={() => void handleRenamePlatformAsset()} /> : null}

          {confirmState?.type === 'unpublish-platform' ? (
            <AdminConfirmationDialog
              confirmLabel="确认回退为私有"
              description={`“${confirmState.asset.displayName}”将从平台镜像列表移除，镜像仍保留在所有者的“我的镜像”。`}
              open
              pending={pendingActionKeys.includes(`unpublish:platform:${confirmState.asset.id}`)}
              title="删除(回退为私有)"
              onConfirm={() => void handleUnpublishPlatformAsset(confirmState.asset)}
              onOpenChange={(open) => !open && closeConfirmDialog()}
            />
          ) : null}

          {confirmState?.type === 'remove-platform' ? (
            <AdminConfirmationDialog
              confirmLabel={confirmState.asset.sourceScope === 'public' ? '确认移除' : '确认删除'}
              description={confirmState.asset.sourceScope === 'public'
                ? `移除“${confirmState.asset.displayName}”的个人收录，公共云镜像仍保留。`
                : isOpenStack
                  ? `将删除“${confirmState.asset.displayName}”在 OpenStack Glance 中的镜像及其平台记录，并连带清理关联的 Cinder 快照。云端删除不可恢复。`
                  : `将删除“${confirmState.asset.displayName}”在${providerName}的云镜像及其平台记录。云端删除不可恢复，关联快照保留。`}
              open
              pending={pendingActionKeys.includes(`remove:platform:${confirmState.asset.id}`)}
              title={confirmState.asset.sourceScope === 'public' ? '移除镜像收录' : '删除云镜像'}
              onConfirm={() => void handleRemovePlatformAsset(confirmState.asset)}
              onOpenChange={(open) => !open && closeConfirmDialog()}
            />
          ) : null}

          {confirmState?.type === 'remove-container' ? (
            <AdminConfirmationDialog
              confirmLabel="确认删除"
              description={`删除“${confirmState.asset.displayName}”后会将其移出平台收录目录，不会删除仓库中的原始镜像。`}
              open
              pending={pendingActionKeys.includes(`remove:container:${confirmState.asset.id}`)}
              title="确认删除容器镜像"
              onConfirm={() => void handleRemoveContainerAsset(confirmState.asset)}
              onOpenChange={(open) => !open && closeConfirmDialog()}
            />
          ) : null}

          {confirmState?.type === 'delete-custom' ? (
            <AdminDialog
              description={`镜像：${confirmState.snapshot.sourceImageName}（${confirmState.snapshot.imageId}）。${confirmState.snapshot.status === 'Deleted' ? '云镜像已删除，所属快照仍需单独回收。' : '删除后无法再使用该镜像创建实例。'}`}
              open
              pending={pendingActionKeys.includes(`delete:custom:${confirmState.snapshot.id}`)}
              size="compact"
              title={confirmState.snapshot.status === 'Deleted' ? '回收所属快照' : `确认删除${providerName}自定义镜像`}
              onOpenChange={(open) => !open && closeConfirmDialog()}
              footer={<>
                <Button disabled={pendingActionKeys.includes(`delete:custom:${confirmState.snapshot.id}`)} type="button" variant="outline" onClick={closeConfirmDialog}>取消</Button>
                <Button disabled={pendingActionKeys.includes(`delete:custom:${confirmState.snapshot.id}`)} type="button" variant="destructive" onClick={() => void handleDeleteCustomSnapshot(confirmState.snapshot, confirmState.deleteOwnedSnapshots)}>
                  {confirmState.deleteOwnedSnapshots ? (confirmState.snapshot.status === 'Deleted' ? '确认回收快照' : '确认回收镜像及快照') : '确认删除'}
                </Button>
              </>}
            >
              <fieldset className="grid gap-3 text-sm" disabled={pendingActionKeys.includes(`delete:custom:${confirmState.snapshot.id}`)}>
                <legend className="mb-2 font-medium">删除范围</legend>
                <RadioGroup aria-label="删除范围" disabled={pendingActionKeys.includes(`delete:custom:${confirmState.snapshot.id}`)} name="custom-image-delete-scope" value={confirmState.deleteOwnedSnapshots ? 'snapshots' : 'image'} onValueChange={(value) => setConfirmState({ ...confirmState, deleteOwnedSnapshots: value === 'snapshots' })}>
                {confirmState.snapshot.status !== 'Deleted' && confirmState.snapshot.ownedSnapshotCleanup?.status !== 'deleting' ? <label className="flex items-start gap-2">
                  <RadioGroupItem value="image" />
                  <span>仅删除镜像<span className="mt-1 block text-xs text-muted-foreground">保留关联快照，快照存储费用继续产生。</span></span>
                </label> : null}
                {confirmState.snapshot.ownedSnapshotCleanup ? <label className="flex items-start gap-2">
                  <RadioGroupItem value="snapshots" />
                  <span>{confirmState.snapshot.status === 'Deleted' ? '回收所属快照' : '同时清理所属快照'}<span className="mt-1 block text-xs text-muted-foreground">{confirmState.snapshot.ownedSnapshotCleanup.snapshotCount} 个待回收。{isOpenStack ? '将连带清理关联的 Cinder 快照，回收后无法恢复。' : '仅清理本平台打包生成且无其它引用的快照；回收后无法恢复。'}</span></span>
                </label> : <p className="text-xs text-muted-foreground">该镜像缺少可核验的打包快照来源，平台不会自动删除其快照。</p>}
                </RadioGroup>
              </fieldset>
              {actionErrorMessage ? <AdminNotice tone="error" className="mt-3">{actionErrorMessage}</AdminNotice> : null}
            </AdminDialog>
          ) : null}
          {editingGlanceAsset && isOpenStack && session.token ? (
            <OpenStackGlancePropertiesDialog
              apiBaseUrl={apiBaseUrl}
              token={session.token}
              asset={editingGlanceAsset}
              onClose={() => setEditingGlanceAsset(null)}
              onSaved={updated => {
                syncAssetAcrossViews(updated);
                setImageImportSuccessMessage(`已更新“${updated.displayName}”的 Glance 硬件属性。`);
              }}
            />
          ) : null}

          {imageExportsDialogOpen && isOpenStack && session.token ? (
            <OpenStackImageExportsDialog
              apiBaseUrl={apiBaseUrl}
              token={session.token}
              open
              initialAsset={imageExportTargetAsset}
              onOpenChange={open => {
                setImageExportsDialogOpen(open);
                if (!open) setImageExportTargetAsset(null);
              }}
            />
          ) : null}
      </section>
    </Tabs>
  );
});
