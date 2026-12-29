import { cloudRegionLabel } from '@/lib/cloud-region-label';
import type {
  CloudProvider,
  ImageCatalogScopePayload,
  ImageImportJob,
  ImageSnapshot,
  PlatformContainerImage,
  PlatformImageAsset,
} from '@/lib/admin-types';
import { imageIdColumn, imageNameColumn, imageTypeColumn } from '../image-table-name';
import type { AdminDataColumn } from '../shared/admin-data-table';
import { DEFAULT_GLANCE_PROPERTY_FORM, type GlancePropertyFormValues } from '../openstack-image-dialogs';

export type ActiveTab = 'platform' | 'mine' | 'custom' | 'public';
export type TabPageMap = Record<ActiveTab, number>;
export type TabErrorMap = Partial<Record<ActiveTab, string>>;
export type ImageCenterMineSnapshot = { assets: PlatformImageAsset[]; jobs: ImageImportJob[] };
export type ImageCenterConfirmState =
  | { type: 'remove-platform' | 'unpublish-platform'; asset: PlatformImageAsset }
  | { type: 'remove-container'; asset: PlatformContainerImage }
  | { type: 'delete-custom'; snapshot: ImageSnapshot; deleteOwnedSnapshots: boolean }
  | null;
export type CollectImageDraft = {
  snapshot: ImageSnapshot;
  displayName: string;
  tagIds: string[];
  asset?: PlatformImageAsset;
  error: string;
};
export type ImageImportDialogDraft = {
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

export const acrMatchLabels = {
  matched: 'ACR 已匹配',
  candidate: 'ACR 候选待确认',
  ambiguous: 'ACR 有多个候选',
  unmatched: 'ACR 未匹配',
  not_checked: 'ACR 待同步',
};

const regionColumn: AdminDataColumn = { id: 'region', label: '区域', priority: 'secondary', width: '9%', minWidth: '4.75rem' };
export const PLATFORM_COLUMNS: readonly AdminDataColumn[] = [
  { ...imageNameColumn, width: '22%', minWidth: '8.5rem' },
  { ...imageTypeColumn, width: '8.5%', minWidth: '4.5rem' },
  { ...imageIdColumn, width: '19%', minWidth: '9.5rem' },
  regionColumn,
  { id: 'tags', label: '标签', priority: 'tertiary', width: '15%', minWidth: '7rem' },
  { id: 'createdBy', label: '创建人', priority: 'detail', width: '10%', minWidth: '4.5rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '16.5%', minWidth: '8.75rem' },
];
export const ASSET_COLUMNS: readonly AdminDataColumn[] = [
  { ...imageNameColumn, width: '20%', minWidth: '8rem' },
  { ...imageTypeColumn, width: '6.5%', minWidth: '3.5rem' },
  { ...imageIdColumn, width: '17%', minWidth: '8.5rem' },
  { ...regionColumn, width: '8%', minWidth: '4.25rem' },
  { id: 'tags', label: '标签', priority: 'tertiary', width: '12.5%', minWidth: '6.25rem' },
  { id: 'createdBy', label: '创建人', priority: 'detail', width: '8.5%', minWidth: '4.25rem' },
  { id: 'status', label: '状态', priority: 'tertiary', width: '8.5%', minWidth: '4.5rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '19%', minWidth: '10rem' },
];
export const CLOUD_IMAGE_COLUMNS: readonly AdminDataColumn[] = [
  { ...imageNameColumn, width: '27%', minWidth: '9rem' },
  { ...imageIdColumn, width: '21%', minWidth: '9.5rem' },
  { ...regionColumn, width: '10%', minWidth: '4.75rem' },
  { id: 'os', label: '操作系统', priority: 'tertiary', width: '16%', minWidth: '7.5rem' },
  { id: 'status', label: '状态', priority: 'tertiary', width: '10%', minWidth: '5rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '16%', minWidth: '9.5rem' },
];
export const PUBLIC_IMAGE_COLUMNS = CLOUD_IMAGE_COLUMNS.map((c) => (c.id === 'actions' ? { ...c, minWidth: '8.5rem' } : c));

export function createImageImportDraft(provider: CloudProvider = 'alibaba_cloud'): ImageImportDialogDraft {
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
    systemDiskSize: provider === 'openstack' ? '20' : '40',
    glance: { ...DEFAULT_GLANCE_PROPERTY_FORM },
  };
}

export function inferImageFormat(
  fileName: string,
  provider: CloudProvider = 'alibaba_cloud',
): ImageImportDialogDraft['imageFormat'] | null {
  const ext = fileName.trim().split('.').pop()?.toLowerCase();
  if (ext === 'qcow2' || ext === 'raw' || ext === 'vhd') return ext;
  if (provider === 'openstack' && (ext === 'vmdk' || ext === 'iso')) return ext;
  return null;
}

export function formatImportStatus(status: ImageImportJob['status']) {
  if (status === 'awaiting_upload') return '等待上传';
  if (status === 'importing') return '正在导入';
  if (status === 'available') return '导入完成';
  if (status === 'failed') return '导入失败';
  return '已取消';
}

export function uploadFileToOss(input: {
  url: string;
  headers: Record<string, string>;
  file: File;
  onProgress: (value: number) => void;
}) {
  return new Promise<void>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('PUT', input.url);
    Object.entries(input.headers).forEach(([key, value]) => request.setRequestHeader(key, value));
    request.upload.onprogress = (event) => {
      if (event.lengthComputable) input.onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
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

export function formatCloudImageStatusText(status?: string | null, isAvailable?: boolean | null) {
  const normalized = status?.trim();
  if (!normalized) return isAvailable ? '可用' : '不可用';
  if (normalized === 'Available') return '可用';
  if (normalized === 'Missing') return '云端已不存在';
  if (normalized === 'Deleting') return '清理中';
  if (normalized === 'Deleted') return '已删除';
  const creatingMatch = normalized.match(/^Creating(?:\s+(\d+%))?$/i);
  if (creatingMatch) return creatingMatch[1] ?? '创建中';
  if (/CreateFailed/i.test(normalized)) return '创建失败';
  if (/Unavailable/i.test(normalized)) return '不可用';
  return normalized;
}

export const formatImageStatus = (snapshot: ImageSnapshot) => formatCloudImageStatusText(snapshot.status, snapshot.isAvailable);
export const canCreateInstanceFromAsset = (asset: PlatformImageAsset) => asset.enabled && asset.sourceSnapshotAvailable === true;

export function shouldShowImageImportJob(job: ImageImportJob, resolvedAssetIds: ReadonlySet<string>) {
  if (job.status === 'available') return Boolean(job.errorMessage && !job.temporaryObjectDeletedAt);
  if (job.status === 'cancelled' && job.temporaryObjectDeletedAt) return false;
  if (job.status === 'importing' && !job.errorMessage && job.platformImageAssetId && resolvedAssetIds.has(job.platformImageAssetId)) return false;
  return true;
}

export const normalizeKeyword = (keyword: string) => keyword.trim().toLowerCase();
export const matchesImageRegion = (region: string, keyword: string) =>
  region?.toLowerCase().includes(keyword) || cloudRegionLabel(region).toLowerCase().includes(keyword);
export const matchesSnapshotSearch = (snapshot: ImageSnapshot, kw: string) =>
  !kw || snapshot.sourceImageName.toLowerCase().includes(kw) || snapshot.imageId.toLowerCase().includes(kw) || matchesImageRegion(snapshot.regionId, kw);
export const matchesPlatformAssetSearch = (asset: PlatformImageAsset, kw: string) =>
  !kw || asset.displayName.toLowerCase().includes(kw) || asset.imageId.toLowerCase().includes(kw) || matchesImageRegion(asset.regionId, kw);
export const getPlatformAssetCreator = (asset: PlatformImageAsset) => asset.createdBy?.trim() || '未记录';
export const buildCollectedImageIdSet = (items: PlatformImageAsset[]) => new Set(items.map((i) => `${i.regionId}:${i.imageId}`));
export const replacePlatformAsset = (items: PlatformImageAsset[], next: PlatformImageAsset) =>
  items.map((item) => (item.id === next.id ? { ...item, ...next } : item));
export const upsertPlatformAsset = (items: PlatformImageAsset[], next: PlatformImageAsset) =>
  items.some((item) => item.id === next.id) ? replacePlatformAsset(items, next) : [next, ...items];
export function removeSnapshot(scopePayload: ImageCatalogScopePayload | null, snapshotId: string) {
  if (!scopePayload) return scopePayload;
  return {
    ...scopePayload,
    snapshots: scopePayload.snapshots.filter((s) => s.id !== snapshotId),
    catalogItems: scopePayload.catalogItems.filter((item) => item.sourceSnapshotId !== snapshotId),
  } satisfies ImageCatalogScopePayload;
}
