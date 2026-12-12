'use client';

import { instanceHistoryJobs } from '@/lib/instance-history';

import { useAdminRouter } from '@/components/admin/shared/admin-route-link';
import { AdminRoutePlaceholder, ContentActivity } from '@/components/admin/shared/content-activity';
import { cloudRegionLabel } from '@/lib/cloud-region-label';

import { WorkbenchResourceContext } from './shared/workbench-resource-context';
import { AdminNotice } from './shared/admin-notice';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Combobox } from '@/components/ui/combobox';
import { DateTimePicker } from '@/components/ui/date-time-picker';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { AdminFormField } from './shared/admin-form-field';
import { ConfirmActionDialog } from './shared/confirm-action-dialog';

import React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { Check, ChevronDown, ChevronRight, ClipboardList, Copy, Monitor, Package, Play, Plus, Power, RotateCw, Trash2 } from 'lucide-react';

import {
  AdminApiError,
  createAdminHeaders,
  destroySingleInstanceBatch,
  fetchInstanceTypeAvailability,
  fetchPlatformImages,
  fetchSingleInstances,
  launchSingleInstances,
  readJson,
  triggerSingleInstanceAction,
} from '../../lib/admin-api';
import { describeAliyunEcsPasswordFailure, validateAliyunEcsPassword } from '@aliyun-cyber-range/scenario-runtime';
import { useAdminScreenCache } from '../../lib/admin-screen-cache';
import { formatAdminDateTime as formatDateTime } from '../../lib/admin-screen';
import { readAdminSession } from '../../lib/admin-auth-storage';
import { canUseRangePermission } from '@/lib/admin-modules';
import { cloudExpiryError, instanceTypeLookupError, minimumSystemDiskSize, tencentImageError, verifiedTencentInstanceTypes } from '@/lib/cloud-execution-policy';
import { useCloudWorkspace } from './cloud-workspace-provider';
import { RangeActionHint } from './range-action-hint';
import { InstancePowerBadge, InstancePowerMenu } from './instance-power-menu';
import { TeachingInstanceReboot } from './teaching-instance-reboot';
import { instancePowerStatus, POWER_STATUS_LABELS } from '@/lib/instance-power-state';
import { packedImageTaskIdFromError, isPackedImageSubmissionUnconfirmed } from '../../lib/admin-api';
import type {
  InstanceTypeAvailabilitySnapshot,
  PlatformImageAsset,
  PlatformImageAssetListPayload,
  ProvisionJob,
  RangeInstance,
  SingleInstanceBatchGroup,
  SingleInstanceListPayload,
  SingleInstanceAction,
  SingleInstanceLaunchInput,
} from '../../lib/admin-types';
import {
  AdminPaginationControls,

  getPagination,
  useAdminPageSize,
} from './admin-pagination';
import { ReadAdminRouteQuery, useAdminRouteIsActive, type AdminRouteQuery } from './admin-page-cache';
import {
  AdminDataTable,
  AdminDataTableCell,
  AdminDataTableRevalidationNotice,
  AdminDataTableState,
  AdminDataTableText,
  ADMIN_TABLE_WIDTHS,
  type AdminDataColumn,
} from './shared/admin-data-table';
import { AdminListToolbar } from './shared/admin-list-toolbar';
import { AdminDialog, type AdminDialogSize } from './shared/admin-dialog';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminActionNotice } from './shared/admin-action-notice';
import { StatusBadge } from './shared/status-badge';
import { TableLoadingState } from './shared/table-loading-state';
import { useAdminSession } from './use-admin-session';
import { InstanceSourceSelect, InstanceTeachingContext, useInstanceListScope } from './instance-source-filter';
import { teachingContextLabel } from '@/lib/instance-list-source';
import styles from './instance-list.module.css';
import { InstanceOwnerSelect } from './shared/instance-owner-select';
import { Button } from '@/components/ui/button';
import { TableRow } from '@/components/ui/table';

const ManagedInstancePower = dynamic(() => import('./teaching-instance-power').then(module => module.TeachingInstancePower));
const PackedImageTasksDialog = dynamic(() => import('./packed-image-tasks-dialog').then(module => module.PackedImageTasksDialog));

type SingleInstancesScreenProps = {
  apiBaseUrl?: string;
  pollIntervalMs?: number;
};

type ListMode = 'active' | 'history';

const activeInstanceColumns = [
  { id: 'name', label: '实例 / 批次', priority: 'primary', width: '12rem' },
  { id: 'image', label: '镜像', priority: 'secondary', width: '12rem' },
  { id: 'status', label: '状态', priority: 'secondary', width: ADMIN_TABLE_WIDTHS.status },
  { id: 'created-at', label: '创建时间', priority: 'detail', width: ADMIN_TABLE_WIDTHS.dateTime },
  { id: 'specification', label: '数量 / 规格', priority: 'primary', width: '7rem' },
  { id: 'public-ip', label: '公网 IP', priority: 'primary', minWidth: '10rem' },
  { id: 'credentials', label: '账号 / 密码', priority: 'detail', width: '9rem' },
  { id: 'expires-at', label: '到期时间', priority: 'detail', width: ADMIN_TABLE_WIDTHS.dateTime },
  { id: 'created-by', label: '创建人', priority: 'tertiary', width: ADMIN_TABLE_WIDTHS.creator },
  { id: 'actions', label: '操作', priority: 'primary', width: ADMIN_TABLE_WIDTHS.actions },
] as const satisfies readonly AdminDataColumn[];

const historyInstanceColumns = [
  { id: 'name', label: '实例 / 批次', priority: 'primary', width: '12rem' },
  { id: 'image', label: '镜像', priority: 'secondary', width: '12rem' },
  { id: 'status', label: '状态', priority: 'secondary', width: ADMIN_TABLE_WIDTHS.status },
  { id: 'started-at', label: '开启时间', priority: 'detail', width: ADMIN_TABLE_WIDTHS.dateTime },
  { id: 'summary', label: '数量 / 规格', priority: 'primary', width: '7rem' },
  { id: 'public-ip', label: '公网 IP', priority: 'primary', minWidth: '10rem' },
  { id: 'ended-at', label: '结束时间', priority: 'secondary', width: ADMIN_TABLE_WIDTHS.dateTime },
  { id: 'duration', label: '运行时长', priority: 'detail', width: '8rem' },
  { id: 'created-by', label: '创建人', priority: 'tertiary', width: ADMIN_TABLE_WIDTHS.creator },
  { id: 'actions', label: '操作', priority: 'primary', width: ADMIN_TABLE_WIDTHS.actions },
] as const satisfies readonly AdminDataColumn[];

type CreateDialogState = {
  name: string;
  hostName: string;
  platformImageQuery: string;
  cpu: string;
  memory: string;
  systemDiskSize: string;
  expiresAt: string;
  password: string;
  quantity: string;
  remark: string;
};

const ClassHostDialog = dynamic(() => import('./class-host-access').then(module => module.ClassHostDialog));
type MenuAction = SingleInstanceAction;

type InstanceTypeCheck = { assetId: string } & (InstanceTypeAvailabilitySnapshot | { cpu: number; memory: number; error: string });

type InstanceCredential = {
  username: string;
  password: string;
};

type CsvExportRow = {
  name: string;
  publicIp: string;
  username: string;
  password: string;
};

type SingleInstanceRows = {
  batchGroups: SingleInstanceBatchGroup[];
  instances: RangeInstance[];
  jobs: ProvisionJob[];
};

function detectDefaultAccount(instance: RangeInstance) {
  const imageName = String(instance.singleInstanceConfig?.imageDisplayName ?? instance.singleInstanceConfig?.imageId ?? '').toLowerCase();
  return imageName.includes('windows') ? 'Administrator' : 'root';
}

type PackImageDialogState = {
  instanceId: string;
  displayName: string;
  defaultHostName: string;
  defaultPassword: string;
  description: string;
};

function isUnauthorizedError(error: unknown) {
  return error instanceof AdminApiError && error.status === 401;
}

function readListMode(value: string | null): ListMode {
  return value === 'history' ? 'history' : 'active';
}

function readCreateImageId(value: string | null) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function formatDuration(start?: string | null, end?: string | null) {
  if (!start || !end) {
    return '暂无';
  }

  const startedAt = new Date(start);
  const endedAt = new Date(end);

  if (Number.isNaN(startedAt.getTime()) || Number.isNaN(endedAt.getTime())) {
    return '暂无';
  }

  const totalMinutes = Math.floor((endedAt.getTime() - startedAt.getTime()) / 60000);

  if (totalMinutes <= 0) {
    return '暂无';
  }

  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;

  return hours > 0 ? `${hours} 小时 ${minutes} 分钟` : `${minutes} 分钟`;
}

function getStatusLabel(status: string) {
  if (status === 'running') {
    return '运行中';
  }

  if (status === 'pending_create' || status === 'creating') {
    return '创建中';
  }

  if (status === 'create_failed') {
    return '创建失败';
  }

  if (status === 'pending_destroy' || status === 'destroying') {
    return '销毁中';
  }

  if (status === 'destroy_failed') {
    return '销毁失败';
  }

  if (status === 'destroyed') {
    return '已销毁';
  }

  return status;
}

function getStatusTone(status: string) {
  if (status === 'running') {
    return 'is-published';
  }

  if (status === 'create_failed' || status === 'destroy_failed') {
    return 'is-danger';
  }

  return 'is-draft';
}

function getImageLabel(instance: RangeInstance) {
  return instance.singleInstanceConfig?.imageDisplayName?.trim() || '暂无';
}

function getSpecLabel(instance: RangeInstance) {
  const cpu = instance.singleInstanceConfig?.cpu;
  const memory = instance.singleInstanceConfig?.memory;

  if (!cpu || !memory) {
    return '暂无';
  }

  return `${cpu} 核 / ${memory} G`;
}

function getBatchQuantityLabel(group: SingleInstanceBatchGroup) {
  return `${group.batch.quantity} 台`;
}

function getPublicIp(instance: RangeInstance) {
  return instance.accessEntry?.publicIp?.trim() || '暂无';
}

function getBatchPublicIp(group: SingleInstanceBatchGroup) {
  const firstInstance = group.instances[0];
  return firstInstance ? getPublicIp(firstInstance) : '暂无';
}

function escapeCsvCell(value: string) {
  // Spreadsheet software must never execute user- or cloud-supplied cells as formulas;
  // prefixing every risky string keeps passwords like '=...' inert in Excel.
  const safeText = /^[\s\u0000-\u001f]*[=+@-]/.test(value) ? `'${value}` : value;
  const normalizedValue = safeText.replaceAll('"', '""');
  return /[",\r\n]/.test(normalizedValue) ? `"${normalizedValue}"` : normalizedValue;
}

function readPrimaryCredential(instance: RangeInstance): InstanceCredential | null {
  const hostKey =
    instance.singleInstanceConfig?.hostKey?.trim() ||
    Object.keys(instance.runtimeCredentials ?? {})[0] ||
    '';
  const credential = hostKey ? instance.runtimeCredentials?.[hostKey] : null;
  const username = credential?.username?.trim();
  const password = credential?.password?.trim();

  if (!username || !password) {
    return null;
  }

  const normalizedUsername = username === 'root' && detectDefaultAccount(instance) === 'Administrator'
    ? 'Administrator'
    : username;

  return { username: normalizedUsername, password };
}

function formatMaskedCredential(instance: RangeInstance) {
  const credential = readPrimaryCredential(instance);

  if (!credential) {
    return '暂无';
  }

  return `${credential.username} / ******`;
}

function formatFullCredential(instance: RangeInstance) {
  const credential = readPrimaryCredential(instance);

  if (!credential) {
    return '暂无';
  }

  return `${credential.username} / ${credential.password}`;
}

function exportBatchInstancesCsv(batchName: string, rows: CsvExportRow[]) {
  const header = ['实例名', '公网 IP', '账号', '密码'];
  const csv = [
    header.join(','),
    ...rows.map((row) =>
      [row.name, row.publicIp, row.username, row.password].map((value) => escapeCsvCell(value)).join(','),
    ),
  ].join('\n');
  const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8;' });
  const downloadUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  const safeBatchName = batchName.trim() || 'single-instance-batch';

  link.href = downloadUrl;
  link.download = `${safeBatchName}-instances.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(downloadUrl);
}

function readDefaultPackImageName(instance: RangeInstance) {
  const displayName =
    instance.name?.trim() ||
    instance.singleInstanceConfig?.hostName?.trim() ||
    instance.singleInstanceConfig?.imageDisplayName?.trim() ||
    instance.id;

  return `${displayName}-snapshot`;
}

function normalizeSingleInstanceListPayload(payload: RangeInstance[] | SingleInstanceListPayload) {
  if (Array.isArray(payload)) {
    return {
      batches: [] as SingleInstanceBatchGroup[],
      standaloneInstances: payload,
    };
  }

  return {
    batches: payload.batches ?? [],
    standaloneInstances: payload.standaloneInstances ?? [],
  };
}

function summarizeBatch(instances: RangeInstance[]) {
  return instances.reduce(
    (summary, instance) => {
      if (instance.status === 'running') summary.running += 1;
      else if (instance.status === 'pending_create' || instance.status === 'creating') summary.creating += 1;
      else if (instance.status === 'create_failed') summary.createFailed += 1;
      else if (instance.status === 'pending_destroy' || instance.status === 'destroying') summary.destroying += 1;
      else if (instance.status === 'destroy_failed') summary.destroyFailed += 1;
      else if (instance.status === 'destroyed') summary.destroyed += 1;
      return summary;
    },
    { running: 0, creating: 0, createFailed: 0, destroying: 0, destroyFailed: 0, destroyed: 0 },
  );
}

function formatBatchSummary(instances: RangeInstance[]) {
  if (instances.some(instance => instancePowerStatus(instance) !== instance.status)) {
    const counts = new Map<string, number>();
    for (const instance of instances) { const status = instancePowerStatus(instance); counts.set(status, (counts.get(status) ?? 0) + 1); }
    return [...counts].map(([status, count]) => `${count} ${POWER_STATUS_LABELS[status] ?? getStatusLabel(status)}`).join(' / ');
  }
  const summary = summarizeBatch(instances);
  const parts = [
    summary.running ? `${summary.running} 运行中` : null,
    summary.creating ? `${summary.creating} 创建中` : null,
    summary.createFailed ? `${summary.createFailed} 创建失败` : null,
    summary.destroying ? `${summary.destroying} 销毁中` : null,
    summary.destroyFailed ? `${summary.destroyFailed} 销毁失败` : null,
    summary.destroyed ? `${summary.destroyed} 已销毁` : null,
  ].filter(Boolean);

  return parts.join(' / ') || '暂无';
}

function isHistoryBatch(group: SingleInstanceBatchGroup) {
  return group.instances.length > 0 && group.instances.every((instance) => isSingleInstanceHistoryStatus(instance.status));
}

function isSingleInstanceHistoryStatus(status: string) {
  return status === 'destroyed' || status === 'create_failed';
}

function readJobTimestamp(job: ProvisionJob | undefined, edge: 'start' | 'end') {
  if (!job) {
    return null;
  }

  if (edge === 'start') {
    return job.startedAt ?? job.finishedAt ?? null;
  }

  return job.finishedAt ?? job.startedAt ?? null;
}

function compareJobTimeAscending(left: ProvisionJob, right: ProvisionJob) {
  return String(left.startedAt ?? left.finishedAt ?? '').localeCompare(String(right.startedAt ?? right.finishedAt ?? ''));
}

function getAvailableActions(status: string): MenuAction[] {
  if (status === 'running') {
    return ['destroy', 'reboot', 'open-vnc', 'pack-image'];
  }

  if (status === 'destroy_failed') {
    return ['retry'];
  }

  return [];
}

function getActionLabel(action: MenuAction, status: string) {
  if (action === 'destroy') {
    return '销毁实例';
  }

  if (action === 'retry') {
    return status === 'destroy_failed' ? '重试销毁' : '重试创建';
  }

  if (action === 'reboot') {
    return '重启实例';
  }

  if (action === 'open-vnc') {
    return '打开 VNC';
  }

  return '打包为镜像';
}

function buildPlatformImageOptionLabel(image: PlatformImageAsset) {
  return `${image.displayName} (${image.imageId}${image.regionId ? ` · ${image.regionId}` : ''})`;
}

function findPlatformImageAsset(query: string, images: PlatformImageAsset[]) {
  const normalized = query.trim();

  if (!normalized) {
    return null;
  }

  const exact = images.find(item => buildPlatformImageOptionLabel(item) === normalized || item.id === normalized);
  if (exact) return exact;
  const matches = images.filter(item => item.displayName === normalized || item.imageId === normalized || `${item.displayName} (${item.imageId})` === normalized);
  return matches.length === 1 ? matches[0] : null;
}

function buildDefaultDialogState(platformImages: PlatformImageAsset[], provider: 'alibaba_cloud' | 'tencent_cloud' = 'alibaba_cloud'): CreateDialogState {
  const defaultImage = platformImages.find((item) => item.enabled) ?? platformImages[0] ?? null;

  return {
    name: '',
    hostName: defaultImage?.defaultHostName?.trim() || '',
    platformImageQuery: defaultImage ? buildPlatformImageOptionLabel(defaultImage) : '',
    cpu: '2',
    memory: '2',
    systemDiskSize: String(Math.max(provider === 'tencent_cloud' ? 50 : 40, minimumSystemDiskSize(provider, defaultImage))),
    expiresAt: '',
    password: '',
    quantity: '1',
    remark: '',
  };
}

function SingleInstanceDialog({
  title,
  onClose,
  children,
  footer,
  pending = false,
  open = true,
  size = 'standard',
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  footer: React.ReactNode;
  pending?: boolean;
  open?: boolean;
  size?: AdminDialogSize;
}) {
  return (
    <AdminDialog footer={footer} open={open} pending={pending} size={size} title={title} onOpenChange={(open) => !open && onClose()}>
      {children}
    </AdminDialog>
  );
}

export function SingleInstancesScreen(props: SingleInstancesScreenProps) {
  return <ReadAdminRouteQuery>{query => <SingleInstancesScreenRoute {...props} query={query} />}</ReadAdminRouteQuery>;
}

function SingleInstancesScreenRoute({ query, ...props }: SingleInstancesScreenProps & { query: AdminRouteQuery }) {
  const resourceScope = `${query.get('creator') === 'me' ? 'me' : ''}:${query.get('instanceId') ?? ''}`;
  const session = useAdminSession();
  const workspace = useCloudWorkspace()?.workspace;
  const authorizationScope = JSON.stringify([session.profile, workspace?.id, workspace?.isReadOnly, workspace?.capabilities]);
  const canManageOwners = session.profile?.rbacMode === 'enforce'
    ? session.profile.isPlatformManager === true || canUseRangePermission(session.profile, 'range.instance.read_all', { workspaceId: workspace?.id })
    : session.isAdmin;
  const scope = useInstanceListScope(query, useAdminRouteIsActive('/admin/instances'), canManageOwners, session.profile?.rbacMode === 'enforce');
  return <SingleInstancesScreenList key={`${session.profile?.id ?? ''}:${session.profile?.role ?? ''}:${scope.owner}:${scope.source}:${resourceScope}:${authorizationScope}`} {...props} {...scope} searchParams={query} />;
}

const SingleInstancesScreenList = React.memo(function SingleInstancesScreenList({
  apiBaseUrl = 'http://localhost:3001',
  pollIntervalMs = 5000,
  owner,
  onOwnerChange,
  source,
  onSourceChange,
  searchParams,
}: SingleInstancesScreenProps & ReturnType<typeof useInstanceListScope> & { searchParams: AdminRouteQuery }) {
  const router = useAdminRouter();
  const creator = searchParams.get('creator') === 'me' ? 'me' as const : undefined;
  const instanceId = searchParams.get('instanceId')?.slice(0, 200) || undefined;
  const ownerSuffix = `${owner === 'all' ? ':all' : ''}${source === 'all' ? '' : `:source:${source}`}${creator ? ':created' : ''}${instanceId ? `:id:${instanceId}` : ''}`;
  const session = useAdminSession();
  const workspace = useCloudWorkspace()?.workspace;
  const provider = workspace?.provider ?? 'alibaba_cloud';
  const permissionContext = { workspaceId: workspace?.id ?? session.profile?.cloudWorkspaceId };
  const canReadInstances = canUseRangePermission(session.profile, 'range.instance.read', permissionContext);
  const canReadJobs = canUseRangePermission(session.profile, 'range.job.read', permissionContext);
  const historyJobUnavailable = <AdminDataTableText tooltipContent="当前权限无法查看作业记录中的结束时间与运行时长。">无查看权限</AdminDataTableText>;
  const canReadCredentials = canReadInstances && canUseRangePermission(session.profile, 'range.credentials.read', permissionContext);
  const canReadImages = canUseRangePermission(session.profile, 'range.image.read', permissionContext);
  const canReadPrivateImages = canReadImages && canUseRangePermission(session.profile, 'range.image.private.read', permissionContext);
  const canControlInstances = canReadInstances && canUseRangePermission(session.profile, 'range.instance.control', permissionContext);
  const canManageWorkspaceInstances = session.profile?.rbacMode === 'enforce' && canReadInstances && !workspace?.isReadOnly
    && canUseRangePermission(session.profile, 'range.instance.read_all', permissionContext);
  const classHostRights = { credentials: canManageWorkspaceInstances && canUseRangePermission(session.profile, 'range.credentials.class_read_all', permissionContext),
    vnc: canManageWorkspaceInstances && canUseRangePermission(session.profile, 'range.credentials.class_vnc_all', permissionContext) };
  const canManageReboot = canManageWorkspaceInstances && canControlInstances && canUseRangePermission(session.profile, 'range.instance.reboot_all', permissionContext);
  const canManagePower = canManageWorkspaceInstances && canControlInstances && canUseRangePermission(session.profile, 'range.instance.power_all', permissionContext);
  const canVerifyLifecycle = canManageWorkspaceInstances && canReadJobs && canUseRangePermission(session.profile, 'range.instance.lifecycle_verify_all', permissionContext);
  const canVerifyPower = canManageWorkspaceInstances && canControlInstances && canUseRangePermission(session.profile, 'range.instance.power_verify_all', permissionContext);
  const canDestroyInstances = canReadInstances && canUseRangePermission(session.profile, 'range.instance.destroy', permissionContext);
  const canManageRelease = canManageWorkspaceInstances && canDestroyInstances && canUseRangePermission(session.profile, 'range.instance.destroy_all', permissionContext);
  const canPackImages = canControlInstances && canUseRangePermission(session.profile, 'range.image.write', permissionContext);
  const canReadPackTasks = canReadImages && canReadPrivateImages;
  const canCreateInstances = canReadInstances && canReadImages && canUseRangePermission(session.profile, 'range.instance.create', permissionContext);
  const canProvision = canCreateInstances && (!workspace || (!workspace.isReadOnly && workspace.capabilities.provisioning));
  const authorizationSuffix = `:permissions:${JSON.stringify([session.profile?.rbacMode, session.profile?.modules, session.profile?.permissionGrants, session.profile?.cloudWorkspaceId, session.profile?.isPlatformManager, workspace?.id])}`;
  const screenCache = useAdminScreenCache();
  const listCache = session.profile?.rbacMode === 'enforce' && canReadCredentials ? null : screenCache;
  function ownsInstance(instance: RangeInstance) {
    return !instance.readOnly && (session.profile?.rbacMode !== 'enforce' || session.profile.isPlatformManager === true || instance.ownerUserId === session.profile.id);
  }
  function canReadPrivateCredentials(instance: RangeInstance) {
    return canReadCredentials && ownsInstance(instance) && instance.source !== 'class' && instance.source !== 'unknown';
  }
  function canUseInstanceAction(instance: RangeInstance, action: MenuAction) {
    if (!canReadInstances || !ownsInstance(instance) || workspace?.isReadOnly || !getAvailableActions(instance.status).includes(action)) return false;
    if (instance.powerControl?.phase || instance.powerControl && instance.powerControl.state !== 'running' && action !== 'destroy') return false;
    if (action === 'open-vnc') return canReadPrivateCredentials(instance);
    if (action === 'pack-image') return canPackImages && instance.source !== 'class' && instance.source !== 'unknown';
    if (action === 'reboot' && (instance.source === 'class' || instance.source === 'unknown')) return false;
    return action === 'destroy' ? canDestroyInstances : canControlInstances;
  }
  const isPageActive = useAdminRouteIsActive('/admin/instances');
  const [listMode, setListMode] = useState<ListMode>(() => readListMode(searchParams.get('view')));
  const cachedActiveRows = listCache?.read<SingleInstanceRows>(apiBaseUrl, session.token, `single-instances:active${ownerSuffix}${authorizationSuffix}`);
  const cachedHistoryRows = listCache?.read<SingleInstanceRows>(apiBaseUrl, session.token, `single-instances:history${ownerSuffix}${authorizationSuffix}`);
  const cachedPlatformImages = canProvision && canReadImages ? screenCache?.read<PlatformImageAssetListPayload>(
    apiBaseUrl,
    session.token,
    'platform-images:platform',
  ) : null;
  const cachedMyImages = canProvision && canReadPrivateImages ? screenCache?.read<PlatformImageAssetListPayload>(apiBaseUrl, session.token, 'platform-images:mine') : null;
  const cachedCurrentRows = listMode === 'active' ? cachedActiveRows : cachedHistoryRows;
  const [searchName, setSearchName] = useState('');
  const [instances, setInstances] = useState<RangeInstance[]>(() => cachedCurrentRows?.data.instances ?? []);
  const [batchGroups, setBatchGroups] = useState<SingleInstanceBatchGroup[]>(() => cachedCurrentRows?.data.batchGroups ?? []);
  const [jobs, setJobs] = useState<ProvisionJob[]>(() => cachedCurrentRows?.data.jobs ?? []);
  const [platformImages, setPlatformImages] = useState<PlatformImageAsset[]>(() =>
    [...new Map([...(cachedPlatformImages?.data.items ?? []), ...(cachedMyImages?.data.items ?? [])].map((item) => [item.id, item])).values()]);
  const [hasLoadedPlatformImages, setHasLoadedPlatformImages] = useState(Boolean(cachedPlatformImages && (!canReadPrivateImages || cachedMyImages)));
  const [imageLoadError, setImageLoadError] = useState(false);
  const [imageLoadAttempt, setImageLoadAttempt] = useState(0);
  const [isLoading, setIsLoading] = useState(() => !cachedCurrentRows);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [loadedListMode, setLoadedListMode] = useState<ListMode | null>(() => (cachedCurrentRows ? listMode : null));
  const [tableContentVersions, setTableContentVersions] = useState<Record<ListMode, number>>({
    active: 0,
    history: 0,
  });
  const [listErrorMessage, setListErrorMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const prefilledImageId = searchParams.get('create') === '1' ? readCreateImageId(searchParams.get('platformImageAssetId')) : null;
  const needsCreateImages = isCreateOpen || Boolean(prefilledImageId);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const launchScope = JSON.stringify([apiBaseUrl, session.profile?.id, workspace?.id]);
  const launchContextRef = useRef({ scope: launchScope, token: session.token });
  launchContextRef.current = { scope: launchScope, token: session.token };
  const launchMountedRef = useRef(true);
  useEffect(() => { launchMountedRef.current = true; return () => { launchMountedRef.current = false; }; }, []);
  const isCurrentLaunch = () => launchMountedRef.current && launchContextRef.current.scope === launchScope;
  const launchPendingRef = useRef(false);
  const launchRequestRef = useRef<{ fingerprint: string; key: string; payload: SingleInstanceLaunchInput } | null>(null);
  const [pendingActionInstanceId, setPendingActionInstanceId] = useState<string | null>(null);
  const [hostTarget, setHostTarget] = useState<{ id: string; triggerId: string } | null>(null);
  const [rebootTarget, setRebootTarget] = useState<RangeInstance | null>(null);
  const [powerTarget, setPowerTarget] = useState<{ instance: RangeInstance; showReceipt: boolean } | null>(null);
  const [releaseTarget, setReleaseTarget] = useState<{ instance: RangeInstance; showReceipt: boolean; triggerId: string } | null>(null);
  const [confirmAction, setConfirmAction] = useState<
    | { kind: 'destroy'; instance: RangeInstance }
    | { kind: 'retry'; instance: RangeInstance }
    | { kind: 'batch-destroy'; batchId: string; batchName: string; instanceCount: number }
    | null
  >(null);
  const [isConfirmPending, setIsConfirmPending] = useState(false);
  const [expandedBatchIds, setExpandedBatchIds] = useState<string[]>([]);
  const [copiedPasswordInstanceId, setCopiedPasswordInstanceId] = useState<string | null>(null);
  const [createForm, setCreateForm] = useState<CreateDialogState>(buildDefaultDialogState([], workspace?.provider ?? 'alibaba_cloud'));
  const launchFingerprint = JSON.stringify([launchScope, createForm]);
  const canReplayLaunch = launchRequestRef.current?.fingerprint === launchFingerprint;
  const [specCheck, setSpecCheck] = useState<InstanceTypeCheck | null>(null);
  const [specAttempt, setSpecAttempt] = useState(0);
  const cpu = Number(createForm.cpu);
  const memory = Number(createForm.memory);
  const validSpec = Number.isInteger(cpu) && cpu > 0 && Number.isInteger(memory) && memory > 0;
  const [createFormError, setCreateFormError] = useState<string | null>(null);
  const [packImageDialog, setPackImageDialog] = useState<PackImageDialogState | null>(null);
  const [packImageError, setPackImageError] = useState<string | null>(null);
  const [packTasksOpen, setPackTasksOpen] = useState(false);
  const [packTaskId, setPackTaskId] = useState<string | null>(null);
  const [packImageUnconfirmed, setPackImageUnconfirmed] = useState(false);
  const [instanceNotice, setInstanceNotice] = useState<string | null>(null);
  useEffect(() => { if (!isPageActive) setInstanceNotice(null); }, [isPageActive]);
  const [packTasksSourceId, setPackTasksSourceId] = useState<string | undefined>();
  const packPendingRef = useRef<string | null>(null);
  useEffect(() => { setPackImageDialog(null); setPackImageError(null); setPendingActionInstanceId(null); setPackTasksOpen(false); setPackTaskId(null); setPackTasksSourceId(undefined); setPackImageUnconfirmed(false); setInstanceNotice(null); }, [launchScope]);
  const [listPages, setListPages] = useState<Record<ListMode, number>>({ active: 1, history: 1 });
  const instanceTypeAvailabilityRequestRef = useRef(0);
  const listRequestIdRef = useRef(0);
  const pollPendingRef = useRef(false);
  const rowSnapshotRef = useRef<Partial<Record<ListMode, string>>>({});
  const loadedListModeRef = useRef<ListMode | null>(null);
  const verifiedListTokenRef = useRef<string | null>(null);
  const copiedPasswordTimerRef = useRef<number | null>(null);
  const consumedPrefillRef = useRef<string | null>(null);
  const { pageSize, setPageSize } = useAdminPageSize();

  function markTableContentUpdated(view: ListMode) {
    setTableContentVersions((current) => ({
      ...current,
      [view]: current[view] + 1,
    }));
  }

  async function fetchSingleInstanceRows(token: string, nextListMode: ListMode, force = false) {
    const load = async (): Promise<SingleInstanceRows> => {
      const withHistory = nextListMode === 'history' && canReadJobs;
      const nextPayload = await fetchSingleInstances(apiBaseUrl, token, {
        view: nextListMode === 'history' ? 'history' : 'active',
        ...(owner === 'all' ? { owner } : {}),
        ...(source === 'all' ? {} : { source }),
        ...(creator ? { creator } : {}),
        ...(instanceId ? { instanceId } : {}),
        ...(withHistory ? { historyJobs: true } : {}),
      });
      const normalizedPayload = normalizeSingleInstanceListPayload(nextPayload);
      if (source !== 'all') {
        normalizedPayload.standaloneInstances = normalizedPayload.standaloneInstances.filter(instance => instance.source === source);
        normalizedPayload.batches = normalizedPayload.batches.filter(group => {
          const members = group.instances.filter(instance => instance.source === source);
          if (members.length === group.instances.length && members.length === group.batch.quantity) return true;
          normalizedPayload.standaloneInstances.push(...members);
          return false;
        });
      }
      if (!canReadCredentials) {
        const withoutCredentials = (instance: RangeInstance) => ({ ...instance, runtimeCredentials: null,
          accessEntry: instance.accessEntry ? { ...instance.accessEntry, ssh: null } : instance.accessEntry });
        normalizedPayload.standaloneInstances = normalizedPayload.standaloneInstances.map(withoutCredentials);
        normalizedPayload.batches = normalizedPayload.batches.map(group => ({ ...group, instances: group.instances.map(withoutCredentials) }));
      }
      const singleInstances = normalizedPayload.standaloneInstances.filter((instance) => instance.instanceMode === 'single');
      return {
        batchGroups: normalizedPayload.batches,
        instances: singleInstances,
        jobs: withHistory ? await instanceHistoryJobs([...singleInstances, ...normalizedPayload.batches.flatMap(group => group.instances)], apiBaseUrl, token, 'single') : [],
      };
    };

    return listCache
      ? listCache.load(apiBaseUrl, token, `single-instances:${nextListMode}${ownerSuffix}${authorizationSuffix}`, load, { force })
      : load();
  }

  async function refreshSingleInstanceRows(token: string, nextListMode: ListMode, force = false, quiet = false) {
    const requestId = listRequestIdRef.current + 1;
    const hasCurrentSnapshot = loadedListModeRef.current === nextListMode;
    const cachedRows = listCache?.read<SingleInstanceRows>(apiBaseUrl, token, `single-instances:${nextListMode}${ownerSuffix}${authorizationSuffix}`);
    listRequestIdRef.current = requestId;
    setListErrorMessage(null);

    if (cachedRows?.isFresh && !force) {
      verifiedListTokenRef.current = token;
      setBatchGroups(cachedRows.data.batchGroups);
      setInstances(cachedRows.data.instances);
      setJobs(cachedRows.data.jobs);
      rowSnapshotRef.current[nextListMode] = JSON.stringify(cachedRows.data);
      loadedListModeRef.current = nextListMode;
      setLoadedListMode(nextListMode);
      setIsLoading(false);
      setIsRefreshing(false);
      return cachedRows.data;
    }

    if (hasCurrentSnapshot && !quiet) {
      setIsRefreshing(true);
    } else if (!hasCurrentSnapshot) {
      setIsLoading(true);
    }

    try {
      const nextRows = await fetchSingleInstanceRows(token, nextListMode, force);

      if (requestId !== listRequestIdRef.current) {
        return nextRows;
      }

      verifiedListTokenRef.current = token;
      const snapshot = JSON.stringify(nextRows);
      if (!hasCurrentSnapshot || rowSnapshotRef.current[nextListMode] !== snapshot) {
        setBatchGroups(nextRows.batchGroups);
        setInstances(nextRows.instances);
        setJobs(nextRows.jobs);
        rowSnapshotRef.current[nextListMode] = snapshot;
        if (!quiet) markTableContentUpdated(nextListMode);
      }
      loadedListModeRef.current = nextListMode;
      setLoadedListMode(nextListMode);
      return nextRows;
    } catch (error: unknown) {
      if (requestId === listRequestIdRef.current && !isUnauthorizedError(error)) {
        setListErrorMessage('实例管理数据加载失败，请稍后重试。');
      }

      throw error;
    } finally {
      if (requestId === listRequestIdRef.current) {
        setIsLoading(false);
        setIsRefreshing(false);
      }
    }
  }

  useEffect(() => {
    if (!isPageActive) {
      return;
    }

    if (!session.isReady || !session.token || !canReadInstances) {
      setBatchGroups([]);
      setInstances([]);
      setJobs([]);
      loadedListModeRef.current = null;
      verifiedListTokenRef.current = null;
      rowSnapshotRef.current = {};
      setLoadedListMode(null);
      setTableContentVersions({ active: 0, history: 0 });
      setListErrorMessage(null);
      setErrorMessage(null);
      setIsLoading(false);
      setIsRefreshing(false);
      return;
    }

    let isActive = true;

    const token = session.token;
    const canShowCurrentRows = loadedListModeRef.current === listMode && verifiedListTokenRef.current === token && !listErrorMessage;
    queueMicrotask(async () => {
      if (!isActive) return;
      try { await refreshSingleInstanceRows(token, listMode, false, canShowCurrentRows); }
      catch (error) {
        if (isActive && isUnauthorizedError(error)) {
          session.logout();
          router.replace('/admin/login');
        }
      }
    });

    return () => {
      isActive = false;
      listRequestIdRef.current += 1;
    };
  }, [apiBaseUrl, canReadInstances, canReadJobs, isPageActive, listMode, router, screenCache, session.isReady, session.token]);

  useEffect(() => {
    if (!isPageActive || !session.isReady) {
      return;
    }

    if (!session.token) {
      setPlatformImages([]);
      setHasLoadedPlatformImages(false);
      return;
    }
    if (!canProvision || !needsCreateImages) return;

    let isActive = true;
    const token = session.token;
    setImageLoadError(false);
    const loadImages = (view: 'platform' | 'mine') => {
      const load = () => fetchPlatformImages(apiBaseUrl, token, view);
      return screenCache ? screenCache.load(apiBaseUrl, token, `platform-images:${view}`, load) : load();
    };
    const request = Promise.all([loadImages('platform'), canReadPrivateImages ? loadImages('mine') : Promise.resolve({ items: [] })]).then(([platform, mine]) => ({
      items: [...new Map([...platform.items, ...mine.items].map((item) => [item.id, item])).values()],
    }));

    void request
      .then((nextImages) => {
        if (!isActive) {
          return;
        }

        setPlatformImages(nextImages.items);
        setHasLoadedPlatformImages(true);
        const defaults = buildDefaultDialogState(nextImages.items.filter((item) => item.enabled), provider);
        setCreateForm((current) => current.platformImageQuery ? current : {
          ...current,
          hostName: current.hostName || defaults.hostName,
          platformImageQuery: defaults.platformImageQuery,
          systemDiskSize: String(Math.max(Number(current.systemDiskSize) || 0, Number(defaults.systemDiskSize))),
        });
      })
      .catch((error: unknown) => {
        if (!isActive) {
          return;
        }

        if (isUnauthorizedError(error)) {
          session.logout();
          router.replace('/admin/login');
          return;
        }

        setImageLoadError(true);
      });

    return () => {
      isActive = false;
    };
  }, [apiBaseUrl, canProvision, canReadPrivateImages, imageLoadAttempt, isPageActive, needsCreateImages, provider, router, screenCache, session.isReady, session.token]);

  const allListedInstances = [...instances, ...batchGroups.flatMap((group) => group.instances)];
  const hostInstance = hostTarget && listMode === 'active' ? allListedInstances.find(row => row.id === hostTarget.id && row.source === 'class' && row.status === 'running') : undefined;
  const currentReboot = rebootTarget && allListedInstances.find(row => row.id === rebootTarget.id)?.workspaceReboot;
  const powerSnapshot = powerTarget?.instance.workspacePower;
  const currentPower = powerTarget && allListedInstances.find(row => row.id === powerTarget.instance.id)?.workspacePower;
  const chosenPower = !powerTarget?.showReceipt && currentPower?.version === powerSnapshot?.version ? currentPower?.action : null;
  const chosenPowerLabel = powerSnapshot?.action === 'resume' ? '恢复开机' : '节省停机';
  const releaseSnapshot = releaseTarget?.instance.workspaceRelease;
  const currentRelease = releaseTarget && allListedInstances.find(row => row.id === releaseTarget.instance.id)?.workspaceRelease;
  const canConfirmRelease = !releaseTarget?.showReceipt && releaseSnapshot?.version === currentRelease?.version && currentRelease?.canRelease === true;
  const hasChangingInstances = allListedInstances.some((instance) =>
    ['pending_create', 'creating', 'pending_destroy', 'destroying'].includes(instance.status) || Boolean(instance.powerControl?.phase),
  );
  const hasListedInstances = allListedInstances.length > 0;

  useEffect(() => {
    if (!isPageActive || !session.isReady || !session.token || pollIntervalMs <= 0 || listMode === 'history' || loadedListMode !== listMode) {
      return;
    }

    const token = session.token;
    let active = true;
    let timer: number | undefined;
    const refresh = () => {
      if (!active || document.hidden || pollPendingRef.current) return;
      pollPendingRef.current = true;
      void refreshSingleInstanceRows(token, listMode, true, true).catch((error: unknown) => {
        if (active && isUnauthorizedError(error)) {
          session.logout();
          router.replace('/admin/login');
        }
      }).finally(() => { pollPendingRef.current = false; });
    };
    const startTimer = () => {
      if (!document.hidden && hasListedInstances) {
        timer = window.setInterval(refresh, hasChangingInstances ? pollIntervalMs : Math.max(pollIntervalMs, 60_000));
      }
    };
    const handleVisibility = () => {
      window.clearInterval(timer);
      timer = undefined;
      if (!document.hidden) refresh();
      startTimer();
    };
    startTimer();
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', refresh);

    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', refresh);
    };
  }, [apiBaseUrl, hasChangingInstances, hasListedInstances, isPageActive, listMode, loadedListMode, pollIntervalMs, router, screenCache, session.isReady, session.logout, session.token]);

  useEffect(() => {
    return () => {
      if (copiedPasswordTimerRef.current !== null) {
        window.clearTimeout(copiedPasswordTimerRef.current);
      }
    };
  }, []);

  const jobsByInstanceId = useMemo(() => {
    return jobs.reduce<Map<string, ProvisionJob[]>>((map, job) => {
      const existing = map.get(job.rangeInstanceId) ?? [];
      existing.push(job);
      map.set(job.rangeInstanceId, existing);
      return map;
    }, new Map<string, ProvisionJob[]>());
  }, [jobs]);

  const lifecycleByInstanceId = useMemo(() => {
    return Array.from(jobsByInstanceId.entries()).reduce<
      Map<string, { createJob?: ProvisionJob; createFailureJob?: ProvisionJob; destroyJob?: ProvisionJob }>
    >((map, [instanceId, instanceJobs]) => {
      let createJob: ProvisionJob | undefined;
      let createFailureJob: ProvisionJob | undefined;
      let destroyJob: ProvisionJob | undefined;
      let retryPhase: 'create' | 'destroy' | null = null;

      for (const job of instanceJobs.slice().sort(compareJobTimeAscending)) {
        if (job.jobType === 'create') {
          retryPhase = 'create';

          if (job.status === 'succeeded') {
            createJob = job;
          } else if (job.status === 'failed') {
            createFailureJob = job;
          }

          continue;
        }

        if (job.jobType === 'destroy') {
          retryPhase = 'destroy';

          if (job.status === 'succeeded') {
            destroyJob = job;
          }

          continue;
        }

        if (job.jobType === 'retry') {
          if (retryPhase === 'create') {
            if (job.status === 'succeeded') {
              createJob = job;
            } else if (job.status === 'failed') {
              createFailureJob = job;
            }
          }

          if (retryPhase === 'destroy' && job.status === 'succeeded') {
            destroyJob = job;
          }
        }
      }

      map.set(instanceId, {
        createJob,
        createFailureJob,
        destroyJob,
      });
      return map;
    }, new Map<string, { createJob?: ProvisionJob; createFailureJob?: ProvisionJob; destroyJob?: ProvisionJob }>());
  }, [jobsByInstanceId]);

  const activeInstances = useMemo(
    () => instances.filter((instance) => !isSingleInstanceHistoryStatus(instance.status)),
    [instances],
  );
  const historyInstances = useMemo(
    () => instances.filter((instance) => isSingleInstanceHistoryStatus(instance.status)),
    [instances],
  );
  const enabledPlatformImages = useMemo(
    () => platformImages.filter((item) => item.enabled),
    [platformImages],
  );

  const selectedAsset = findPlatformImageAsset(createForm.platformImageQuery, enabledPlatformImages);
  const selectedAssetId = selectedAsset?.id;
  const imageRegion = selectedAsset?.regionId;
  const currentCheck = specCheck && specCheck.assetId === selectedAssetId && specCheck.cpu === cpu && specCheck.memory === memory ? specCheck : null;
  const instanceTypeAvailability = currentCheck && 'exactAvailable' in currentCheck ? currentCheck : null;
  const lookupError = currentCheck && 'error' in currentCheck ? currentCheck.error : null;

  useEffect(() => {
    if (!isPageActive || !canProvision || !session.isReady || !session.token) {
      return;
    }

    if (!prefilledImageId || consumedPrefillRef.current === prefilledImageId) {
      return;
    }

    const selectedImage = enabledPlatformImages.find((item) => item.id === prefilledImageId);

    if (!selectedImage) {
      return;
    }

    consumedPrefillRef.current = prefilledImageId;
    launchRequestRef.current = null;
    setCreateForm({
      ...buildDefaultDialogState(enabledPlatformImages, workspace?.provider ?? 'alibaba_cloud'),
      hostName: selectedImage.defaultHostName?.trim() || '',
      systemDiskSize: String(Math.max(workspace?.provider === 'tencent_cloud' ? 50 : 40, minimumSystemDiskSize(workspace?.provider ?? 'alibaba_cloud', selectedImage))),
      platformImageQuery: buildPlatformImageOptionLabel(selectedImage),
    });
    setCreateFormError(null);
    setIsCreateOpen(true);

    const nextSearchParams = new URLSearchParams(searchParams.toString());
    nextSearchParams.delete('create');
    nextSearchParams.delete('platformImageAssetId');
    const nextQuery = nextSearchParams.toString();
    window.history.replaceState(null, '', nextQuery ? `${window.location.pathname}?${nextQuery}` : window.location.pathname);
  }, [canProvision, enabledPlatformImages, isPageActive, prefilledImageId, searchParams, session.isReady, session.token]);
  const activeBatchGroups = useMemo(
    () => batchGroups.filter((group) => !isHistoryBatch(group)),
    [batchGroups],
  );
  const historyBatchGroups = useMemo(
    () => batchGroups.filter((group) => isHistoryBatch(group)),
    [batchGroups],
  );
  const normalizedSearchName = searchName.trim().toLowerCase();

  function updateCreateForm<K extends keyof CreateDialogState>(field: K, value: CreateDialogState[K]) {
    setCreateFormError(null);
    setCreateForm((current) => ({
      ...current,
      [field]: value,
      ...(field === 'platformImageQuery'
        ? { systemDiskSize: String(Math.max(Number(current.systemDiskSize) || (workspace?.provider === 'tencent_cloud' ? 50 : 40), minimumSystemDiskSize(workspace?.provider ?? 'alibaba_cloud', findPlatformImageAsset(String(value), enabledPlatformImages)))) } : {}),
    }));
  }

  function openCreateDialog() {
    if (!canProvision) return;
    launchRequestRef.current = null;
    setCreateForm(buildDefaultDialogState(enabledPlatformImages, workspace?.provider ?? 'alibaba_cloud'));
    setCreateFormError(null);
    setIsCreateOpen(true);
  }

  function setListModeWithUrl(nextMode: ListMode) {
    if (loadedListModeRef.current !== nextMode) {
      setListErrorMessage(null);
      setIsLoading(true);
    }

    setListMode(nextMode);

    const nextSearchParams = new URLSearchParams(searchParams.toString());
    if (nextMode === 'history') {
      nextSearchParams.set('view', 'history');
    } else {
      nextSearchParams.delete('view');
    }

    const nextQuery = nextSearchParams.toString();
    window.history.replaceState(
      null,
      '',
      nextQuery ? `${window.location.pathname}?${nextQuery}` : window.location.pathname,
    );
  }

  useEffect(() => {
    if (!isPageActive || !isCreateOpen || !selectedAssetId || !validSpec) {
      setSpecCheck(null);
      return;
    }

    if (!session.isReady || !session.token) {
      return;
    }

    let isActive = true;
    const requestId = instanceTypeAvailabilityRequestRef.current + 1;
    instanceTypeAvailabilityRequestRef.current = requestId;
    setSpecCheck(null);

    fetchInstanceTypeAvailability(apiBaseUrl, session.token, cpu, memory, selectedAssetId)
      .then((payload) => {
        if (!isActive || requestId !== instanceTypeAvailabilityRequestRef.current) {
          return;
        }

        if (imageRegion && payload.regionId !== imageRegion) {
          setSpecCheck({ assetId: selectedAssetId, cpu, memory, error: '规格返回的区域与镜像不符，请重新查询。' });
          return;
        }
        setSpecCheck({ ...payload, assetId: selectedAssetId });
      })
      .catch((error) => {
        if (!isActive || requestId !== instanceTypeAvailabilityRequestRef.current) {
          return;
        }

        if (error instanceof AdminApiError && error.status === 401) {
          session.logout();
          router.replace('/admin/login');
          return;
        }

        setSpecCheck({ assetId: selectedAssetId, cpu, memory, error: instanceTypeLookupError(error) });
      });

    return () => {
      isActive = false;
    };
  }, [apiBaseUrl, cpu, memory, validSpec, selectedAssetId, imageRegion, isCreateOpen, isPageActive, session.isReady, session.token, specAttempt]);

  async function handleCreateSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (!session.token || !canProvision || launchPendingRef.current) {
      return;
    }

    if (!canReplayLaunch) {
      const selectedPlatformImage = findPlatformImageAsset(createForm.platformImageQuery, enabledPlatformImages);

      if (!selectedPlatformImage) {
        setCreateFormError('请先选择一个可用的平台镜像。');
        return;
      }

      const providedPassword = createForm.password.trim();
      if (providedPassword && (workspace?.provider ?? 'alibaba_cloud') === 'alibaba_cloud') {
        // The chosen asset is known: only its OS metadata may gate the Windows rule.
        const imageOsHint = `${selectedPlatformImage.osType ?? ''} ${selectedPlatformImage.platform ?? ''}`.trim().toLowerCase();
        const windowsPassword = imageOsHint.includes('windows');
        const passwordValidation = validateAliyunEcsPassword(providedPassword, { windows: windowsPassword });
        if (!passwordValidation.valid && passwordValidation.code) {
          setCreateFormError(`密码不符合阿里云 ECS 要求：${describeAliyunEcsPasswordFailure(passwordValidation.code)}。`);
          return;
        }
      }

      if (!instanceTypeAvailability?.exactAvailable) {
        return;
      }

      if (workspace?.provider === 'tencent_cloud') {
        try { verifiedTencentInstanceTypes(instanceTypeAvailability, cpu, memory); }
        catch (error) { setCreateFormError(error instanceof Error ? error.message : '腾讯云规格校验失败。'); return; }
      }
      const provider = workspace?.provider ?? 'alibaba_cloud';
      const expiryError = provider === 'tencent_cloud' ? cloudExpiryError(createForm.expiresAt, provider) : null;
      const imageError = provider === 'tencent_cloud' ? tencentImageError(selectedPlatformImage) : null;
      const diskSize = Number(createForm.systemDiskSize);
      if (expiryError || imageError || createForm.systemDiskSize.trim() && (!Number.isInteger(diskSize) || diskSize < minimumSystemDiskSize(provider, selectedPlatformImage))) {
        setCreateFormError(expiryError ?? imageError ?? `系统盘至少需要 ${minimumSystemDiskSize(provider, selectedPlatformImage)} G。`);
        return;
      }

      const payload: SingleInstanceLaunchInput = {
        name: createForm.name.trim(),
        hostName: createForm.hostName.trim() || undefined,
        platformImageAssetId: selectedPlatformImage.id,
        cpu,
        memory,
        ...(createForm.systemDiskSize.trim() ? { systemDiskSize: Number(createForm.systemDiskSize) } : {}),
        expiresAt: new Date(createForm.expiresAt).toISOString(),
        password: createForm.password.trim() || undefined,
        quantity: Number(createForm.quantity),
        remark: createForm.remark.trim() || undefined,
      };
      launchRequestRef.current = { fingerprint: launchFingerprint, key: crypto.randomUUID(), payload };
    }
    const request = launchRequestRef.current!;
    launchPendingRef.current = true;
    setIsSubmitting(true);
    setCreateFormError(null);
    setErrorMessage(null);

    try {
      await launchSingleInstances(apiBaseUrl, session.token, request.payload, request.key);
      if (!isCurrentLaunch()) return;
      launchRequestRef.current = null;
      screenCache?.invalidate(apiBaseUrl, session.token, 'single-instances:');
      setIsCreateOpen(false);
      // A failed read must never turn an accepted paid launch into a retryable write.
      try {
        await refreshSingleInstanceRows(session.token, listMode, true);
      } catch (error) {
        if (!isCurrentLaunch()) return;
        if (isUnauthorizedError(error)) {
          if (launchContextRef.current.token !== session.token) return;
          session.logout();
          router.replace('/admin/login');
        } else {
          setListErrorMessage('创建任务已受理，实例列表刷新失败。请刷新列表，不要重复创建。');
        }
      }
    } catch (error: unknown) {
      if (!isCurrentLaunch()) return;
      if (isUnauthorizedError(error)) {
        if (launchContextRef.current.token !== session.token) return;
        session.logout();
        router.replace('/admin/login');
        return;
      }

      setErrorMessage(error instanceof AdminApiError ? error.message : '创建结果尚未确认，可重试当前提交查询原任务；请勿新建重复批次。');
    } finally {
      launchPendingRef.current = false;
      if (isCurrentLaunch()) setIsSubmitting(false);
    }
  }

  function openPackImageDialog(instance: RangeInstance) {
    if (!canUseInstanceAction(instance, 'pack-image')) return;
    setPackImageError(null);
    setInstanceNotice(null);
    setPackImageUnconfirmed(false);
    setPackTaskId(null);
    setPackImageDialog({
      instanceId: instance.id,
      displayName: readDefaultPackImageName(instance),
      defaultHostName: instance.singleInstanceConfig?.hostName?.trim() || '',
      defaultPassword: '',
      description: '',
    });
  }

  async function handleConfirmPackImage() {
    if (!session.token || !packImageDialog || packImageUnconfirmed || !canPackImages || workspace?.isReadOnly) {
      return;
    }

    const target = [...instances, ...batchGroups.flatMap(group => group.instances)].find(instance => instance.id === packImageDialog.instanceId);
    if (!target || !canUseInstanceAction(target, 'pack-image')) return;
    const generation = readAdminSession()?.sessionGeneration;
    const packScope = JSON.stringify([launchScope, generation]);
    if (packPendingRef.current === packScope) return;
    packPendingRef.current = packScope;
    const isCurrentPack = () => isCurrentLaunch() && readAdminSession()?.sessionGeneration === generation;
    setPackImageError(null);
    setErrorMessage(null);
    setPendingActionInstanceId(packImageDialog.instanceId);

    try {
      const result = await triggerSingleInstanceAction(
        apiBaseUrl,
        session.token,
        packImageDialog.instanceId,
        'pack-image',
        {
          displayName: packImageDialog.displayName,
          defaultHostName: packImageDialog.defaultHostName,
          defaultPassword: packImageDialog.defaultPassword,
          description: packImageDialog.description,
        },
      );
      if (!isCurrentPack()) return;
      const responseToken = readAdminSession()?.token ?? session.token;
      screenCache?.invalidate(apiBaseUrl, responseToken, 'single-instances:');
      screenCache?.invalidate(apiBaseUrl, responseToken, 'platform-images:');
      screenCache?.invalidate(apiBaseUrl, responseToken, 'image-center:');

      setPackImageDialog(null);
      setPackTaskId(typeof result.packedImageArtifactId === 'string' ? result.packedImageArtifactId : null);
      setPackTasksSourceId(packImageDialog.instanceId);
      setPackTasksOpen(canReadPackTasks);
      setInstanceNotice(
        result &&
          typeof result === 'object' &&
          'imageReady' in result &&
          (result as { imageReady?: unknown }).imageReady === true
          ? `镜像打包完成，已保存到我的镜像：${packImageDialog.displayName}`
          : `镜像打包任务已提交，镜像可用后会出现在我的镜像：${packImageDialog.displayName}`,
      );
      try {
        await refreshSingleInstanceRows(responseToken, listMode, true);
      } catch (error) {
        if (!isCurrentPack()) return;
        if (isUnauthorizedError(error)) {
          if (readAdminSession()?.token && readAdminSession()?.token !== responseToken) {
            setListErrorMessage('镜像打包任务已受理，请使用续期后的会话刷新列表，不要重复打包。');
            return;
          }
          session.logout();
          router.replace('/admin/login');
        } else {
          setListErrorMessage('镜像打包任务已受理，实例列表刷新失败。请刷新列表，不要重复打包。');
        }
      }
    } catch (error: unknown) {
      if (!isCurrentPack()) return;
      if (isUnauthorizedError(error)) {
        if (readAdminSession()?.token && readAdminSession()?.token !== session.token) {
          setPackImageError('登录已续期，原打包结果尚未确认；请先核对我的镜像，不要重复提交。');
          setPackImageUnconfirmed(true);
          return;
        }
        session.logout();
        router.replace('/admin/login');
        return;
      }

      const message = error instanceof AdminApiError ? error.message : '打包结果尚未确认，请先检查我的镜像，不要重复提交。';
      setPackImageError(message);
      setErrorMessage(message);
      setPackTaskId(packedImageTaskIdFromError(error));
      setPackImageUnconfirmed(isPackedImageSubmissionUnconfirmed(error));
    } finally {
      if (packPendingRef.current === packScope) packPendingRef.current = null;
      if (isCurrentPack()) setPendingActionInstanceId(null);
    }
  }

  async function handleAction(instance: RangeInstance, action: MenuAction) {
    if (!session.token || !canUseInstanceAction(instance, action)) {
      return;
    }

    if (action === 'pack-image') {
      openPackImageDialog(instance);
      return;
    }

    if (pendingActionInstanceId) {
      return;
    }

    if (action === 'destroy' || action === 'retry') {
      setErrorMessage(null);
      setConfirmAction({ kind: action, instance });
      return;
    }

    await performInstanceAction(instance, action);
  }

  const requestManagedInstance = useCallback(async function request<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal) {
    if (!session.token) throw new Error('会话已失效，请重新登录。');
    return readJson<T>(await fetch(`${apiBaseUrl}${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body), signal, cache: 'no-store',
      headers: createAdminHeaders(session.token, permissionContext.workspaceId ?? null),
    }));
  }, [apiBaseUrl, permissionContext.workspaceId, session.token]);

  function refreshManagedInstance() {
    const token = readAdminSession()?.token;
    if (token && isCurrentLaunch()) void refreshSingleInstanceRows(token, listMode, true, true);
  }

  async function verifyManagedJob(instance: RangeInstance, kind: 'power' | 'lifecycle') {
    const review = kind === 'power' ? instance.workspacePowerReview : instance.workspaceLifecycleReview;
    if (!review || !(kind === 'power' ? canVerifyPower : canVerifyLifecycle) || pendingActionInstanceId) return;
    setPendingActionInstanceId(instance.id);
    setErrorMessage(null);
    try {
      const endpoint = `/admin/instances/${encodeURIComponent(instance.id)}/${kind}/jobs/${encodeURIComponent(review.jobId)}/verify`;
      const result = await requestManagedInstance<{ status?: string; message?: string }>(endpoint, 'POST', { expectedVersion: review.version });
      if (isCurrentLaunch()) setInstanceNotice(kind === 'lifecycle' ? result.message ?? '原作业来源已核对。' : ['accepted', 'processing'].includes(result.status ?? '') ? '原启停作业正在核验。' : '原启停作业状态已更新。');
    } catch (failure) {
      if (isCurrentLaunch()) setErrorMessage(failure instanceof AdminApiError ? failure.message : '暂时无法核验原作业，请刷新实例后重试。');
    } finally {
      if (isCurrentLaunch()) {
        setPendingActionInstanceId(null);
        refreshManagedInstance();
      }
    }
  }

  async function performInstanceAction(instance: RangeInstance, action: MenuAction) {
    if (!session.token || pendingActionInstanceId || !canUseInstanceAction(instance, action)) {
      return;
    }

    setErrorMessage(null);
    setPendingActionInstanceId(instance.id);
    const openedWindow =
      action === 'open-vnc'
        ? window.open('', '_blank')
        : null;

    try {
      const vncWindow = action === 'open-vnc' ? openedWindow : null;
      if (action === 'open-vnc') {
        if (!vncWindow) {
          setErrorMessage('浏览器阻止了新窗口，请允许弹窗后重试。');
          return;
        }

        vncWindow.opener = null;
      }

      const result = await triggerSingleInstanceAction(apiBaseUrl, session.token, instance.id, action, {});
      if (!isCurrentLaunch()) { openedWindow?.close(); return; }

      if (action === 'open-vnc') {
        if (!vncWindow) {
          setErrorMessage('浏览器阻止了新窗口，请允许弹窗后重试。');
          return;
        }

        const nextUrl =
          result &&
          typeof result === 'object' &&
          'webTerminalUrl' in result &&
          typeof (result as { webTerminalUrl?: unknown }).webTerminalUrl === 'string'
            ? (result as { webTerminalUrl: string }).webTerminalUrl.trim()
            : result &&
                typeof result === 'object' &&
                'vncUrl' in result &&
                typeof (result as { vncUrl?: unknown }).vncUrl === 'string'
              ? (result as { vncUrl: string }).vncUrl.trim()
            : '';

        if (!nextUrl) {
          vncWindow.close();
          setErrorMessage('VNC 地址未返回，请稍后重试。');
          return;
        }

        vncWindow.location.href = nextUrl;
        return;
      }

      screenCache?.invalidate(apiBaseUrl, session.token, 'single-instances:');
      await refreshSingleInstanceRows(session.token, listMode, true);
    } catch (error: unknown) {
      openedWindow?.close();
      if (!isCurrentLaunch()) return;
      if (isUnauthorizedError(error)) {
        session.logout();
        router.replace('/admin/login');
        return;
      }

      setErrorMessage('实例操作失败，请稍后重试。');
    } finally {
      if (isCurrentLaunch()) setPendingActionInstanceId(null);
    }
  }

  async function handleCopyPassword(instance: RangeInstance) {
    if (!canReadPrivateCredentials(instance)) return;
    const credential = readPrimaryCredential(instance);

    if (!credential) {
      setErrorMessage('当前实例暂无可复制的密码。');
      return;
    }

    try {
      await navigator.clipboard.writeText(credential.password);
      setCopiedPasswordInstanceId(instance.id);
      if (copiedPasswordTimerRef.current !== null) {
        window.clearTimeout(copiedPasswordTimerRef.current);
      }
      copiedPasswordTimerRef.current = window.setTimeout(() => {
        setCopiedPasswordInstanceId((current) => (current === instance.id ? null : current));
        copiedPasswordTimerRef.current = null;
      }, 1600);
    } catch {
      setErrorMessage('复制密码失败，请手动复制。');
    }
  }

  async function performBatchDestroy(batchId: string) {
    const group = batchGroups.find(group => group.batch.id === batchId);
    if (!session.token || !canDestroyInstances || workspace?.isReadOnly || !group || !group.instances.every(ownsInstance)) {
      return;
    }

    setErrorMessage(null);

    try {
      await destroySingleInstanceBatch(apiBaseUrl, session.token, batchId);
      if (!isCurrentLaunch()) return;
      screenCache?.invalidate(apiBaseUrl, session.token, 'single-instances:');
      await refreshSingleInstanceRows(session.token, listMode, true);
    } catch (error: unknown) {
      if (!isCurrentLaunch()) return;
      if (isUnauthorizedError(error)) {
        session.logout();
        router.replace('/admin/login');
        return;
      }

      if (isCurrentLaunch()) setErrorMessage('批量销毁失败，请稍后重试。');
    }
  }

  function handleListRetry() {
    if (!session.token) {
      return;
    }

    void refreshSingleInstanceRows(session.token, listMode, true).catch((error: unknown) => {
      if (!isCurrentLaunch()) return;
      if (isUnauthorizedError(error)) {
        session.logout();
        router.replace('/admin/login');
      }
    });
  }

  function exportInstances(name: string, rows: RangeInstance[]) {
    if (!canReadInstances) return;
    exportBatchInstancesCsv(
      name,
      rows.map((instance) => {
        const credential = canReadPrivateCredentials(instance) ? readPrimaryCredential(instance) : null;

        return {
          name: instance.name?.trim() || instance.id,
          publicIp: getPublicIp(instance),
          username: credential?.username || '暂无',
          password: credential?.password || '暂无',
        };
      }),
    );
  }

  const visibleInstances = (listMode === 'history' ? historyInstances : activeInstances).filter((instance) =>
    normalizedSearchName
      ? [instance.name, teachingContextLabel(instance)].some(value => value?.toLowerCase().includes(normalizedSearchName))
      : true,
  );
  const visibleBatchGroups = (listMode === 'history' ? historyBatchGroups : activeBatchGroups).filter((group) =>
    !normalizedSearchName || group.batch.name.trim().toLowerCase().includes(normalizedSearchName)
      || group.instances.some(instance => teachingContextLabel(instance).toLowerCase().includes(normalizedSearchName)),
  );
  const hasCurrentViewSnapshot = loadedListMode === listMode;

  useEffect(() => {
    setListPages((current) => ({
      ...current,
      [listMode]: 1,
    }));
  }, [listMode, normalizedSearchName]);

  const currentItemsCount = hasCurrentViewSnapshot ? visibleBatchGroups.length + visibleInstances.length : 0;
  const activePagination = getPagination(currentItemsCount, listPages[listMode], pageSize);
  const pagedBatchGroups = visibleBatchGroups.slice(activePagination.startIndex, activePagination.endIndex);
  const pagedInstances = visibleInstances.slice(
    Math.max(0, activePagination.startIndex - visibleBatchGroups.length),
    Math.max(0, activePagination.endIndex - visibleBatchGroups.length),
  );
  const hasVisibleContent = hasCurrentViewSnapshot && (visibleBatchGroups.length > 0 || visibleInstances.length > 0);
  const isBootstrapLoading = !hasCurrentViewSnapshot && !listErrorMessage;

  useEffect(() => {
    if (listPages[listMode] !== activePagination.page) {
      setListPages((current) => ({
        ...current,
        [listMode]: activePagination.page,
      }));
    }
  }, [activePagination.page, listMode, listPages]);

  function handlePageSizeChange(nextValue: 20 | 50 | 100) {
    setPageSize(nextValue);
    setListPages({ active: 1, history: 1 });
  }

  const focusedInstance = useRef<string | null>(null);
  useEffect(() => {
    if (!instanceId || focusedInstance.current === instanceId) return;
    const group = batchGroups.find(item => item.instances.some(instance => instance.id === instanceId));
    if (group && !expandedBatchIds.includes(group.batch.id)) {
      setExpandedBatchIds(current => [...current, group.batch.id]);
      return;
    }
    const row = Array.from(document.querySelectorAll<HTMLElement>('[data-home-instance-id]'))
      .find(item => item.dataset.homeInstanceId === instanceId);
    if (!row) return;
    row.focus({ preventScroll: true });
    row.scrollIntoView?.({ block: 'nearest' });
    focusedInstance.current = instanceId;
  }, [instanceId, batchGroups, expandedBatchIds, pagedInstances]);

  function renderCredentials(instance: RangeInstance) {
    if (!canReadPrivateCredentials(instance)) return <span className="text-muted-foreground">未授权</span>;
    if (!readPrimaryCredential(instance)) return <span className="text-muted-foreground">暂无</span>;
    const isCopied = copiedPasswordInstanceId === instance.id;

    return (
      <div className="flex min-w-0 items-center gap-1.5">
        <AdminDataTableText
          className="flex-1 text-muted-foreground"
          tooltipContent={
            <span className="flex flex-col gap-1">
              <span className="font-medium text-sky-900">账号信息</span>
              <span>{formatFullCredential(instance)}</span>
            </span>
          }
        >
          {formatMaskedCredential(instance)}
        </AdminDataTableText>
        <Button
          aria-label="复制密码"
          className={`shrink-0 transition-colors ${isCopied ? 'bg-primary text-primary-foreground hover:bg-primary/90' : 'hover:bg-sky-100 hover:text-sky-900'}`}
          onClick={() => void handleCopyPassword(instance)}
          size="icon-xs"
          title={isCopied ? '已复制密码' : '复制密码'}
          type="button"
          variant="ghost"
        >
          {isCopied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        </Button>
      </div>
    );
  }

  function canConnectClassHost(instance: RangeInstance) {
    return !workspace?.isReadOnly && instance.source === 'class' && instance.status === 'running' && (classHostRights.credentials || classHostRights.vnc)
      && (!instance.expiresAt || Date.parse(instance.expiresAt) > Date.now());
  }

  function renderInstanceActions(instance: RangeInstance, actions: MenuAction[]) {
    if (workspace?.isReadOnly) return null;
    const menuActions = actions.filter(action => action !== 'destroy' && action !== 'open-vnc');
    const canConnect = canConnectClassHost(instance);
    const managedReboot = canManageReboot ? instance.workspaceReboot : undefined;
    const managedPower = canManagePower && !ownsInstance(instance) ? instance.workspacePower : undefined;
    const managedPowerReview = canVerifyPower && !ownsInstance(instance) ? instance.workspacePowerReview : undefined;
    const managedRelease = canManageRelease && !ownsInstance(instance) ? instance.workspaceRelease : undefined;
    const canSetTime = canManageWorkspaceInstances && canControlInstances && instance.status === 'running'
      && (instance.cloudProvider ?? provider) === 'alibaba_cloud' && instance.source !== 'unknown'
      && (instance.source === 'class' || !ownsInstance(instance)) && Boolean(instance.expiresAt);
    const delegatedSchedule = canSetTime && canUseRangePermission(session.profile, 'range.instance.schedule_all', permissionContext);
    const delegatedExpiry = canSetTime && canUseRangePermission(session.profile, 'range.instance.expiry_all', permissionContext);
    const isActionPending = pendingActionInstanceId === instance.id;
    const triggerId = `single-actions-${instance.id}`;

    if (!canConnect && !managedReboot && !managedPower && !managedPowerReview && !(canVerifyLifecycle && instance.workspaceLifecycleReview) && !managedRelease && !delegatedSchedule && !delegatedExpiry
      && !actions.length && !(canControlInstances && ownsInstance(instance) && instance.status === 'running')) {
      return null;
    }

    return (
      <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-row-actions">
        {canConnect ? <Button size="sm" id={`host-connect-${instance.id}`} variant="outline" onClick={event => setHostTarget({ id: instance.id, triggerId: event.currentTarget.id })}>连接靶机</Button> : actions.includes('open-vnc') ? <Button disabled={isActionPending} onClick={() => void handleAction(instance, 'open-vnc')} size="sm" type="button" variant="outline"><Monitor aria-hidden="true" />打开 VNC</Button> : null}
        <InstancePowerMenu apiBaseUrl={apiBaseUrl} token={session.token} scopeKey={`${launchScope}:${session.profile?.role}`}
          target={{ kind: 'single', id: instance.id }} name={instance.name || instance.id} label="更多" sources={[instance]}
          triggerId={triggerId} delegatedSchedule={delegatedSchedule} delegatedExpiry={delegatedExpiry}
          showPowerActions={canControlInstances && ownsInstance(instance) && instance.status === 'running' && (instance.cloudProvider ?? workspace?.provider) !== 'tencent_cloud'} disabled={isActionPending}
          onChanged={() => { void refreshSingleInstanceRows(readAdminSession()?.token ?? session.token!, listMode, true, true); }}
          destructive={actions.includes('destroy') ? <DropdownMenuItem disabled={isActionPending} variant="destructive" onSelect={() => void handleAction(instance, 'destroy')}><Trash2 aria-hidden="true" />销毁实例</DropdownMenuItem>
            : managedRelease?.canRelease ? <DropdownMenuItem disabled={isActionPending} variant="destructive" onSelect={() => setReleaseTarget({ instance, showReceipt: false, triggerId })}>
              <Trash2 aria-hidden="true" />回收实例
            </DropdownMenuItem> : undefined}>
          {menuActions.length ? menuActions.map(action => <DropdownMenuItem disabled={isActionPending} key={action} onSelect={() => void handleAction(instance, action)}>
            {action === 'pack-image' ? <Package aria-hidden="true" /> : <RotateCw aria-hidden="true" />}{getActionLabel(action, instance.status)}
          </DropdownMenuItem>) : undefined}
          {managedReboot && <DropdownMenuItem disabled={isActionPending} onSelect={() => setRebootTarget(instance)}>
            <RotateCw aria-hidden="true" />{managedReboot.rebootOperation ? '核对原重启' : '重启实例'}
          </DropdownMenuItem>}
          {managedPower?.action && <DropdownMenuItem disabled={isActionPending} onSelect={() => setPowerTarget({ instance, showReceipt: false })}>
            {managedPower.action === 'economical_stop' ? <><Power aria-hidden="true" />节省停机</> : <><Play aria-hidden="true" />恢复开机</>}
          </DropdownMenuItem>}
          {managedPower?.operation && <DropdownMenuItem onSelect={() => setPowerTarget({ instance, showReceipt: true })}>
            <ClipboardList aria-hidden="true" />查看启停回执
          </DropdownMenuItem>}
          {canVerifyLifecycle && instance.workspaceLifecycleReview && <DropdownMenuItem disabled={isActionPending} onSelect={() => void verifyManagedJob(instance, 'lifecycle')}>
            <ClipboardList aria-hidden="true" />核验失败作业来源
          </DropdownMenuItem>}
          {managedPowerReview && <DropdownMenuItem disabled={isActionPending} onSelect={() => void verifyManagedJob(instance, 'power')}>
            <RotateCw aria-hidden="true" />核验启停作业
          </DropdownMenuItem>}
          {managedRelease?.operation && <DropdownMenuItem onSelect={() => setReleaseTarget({ instance, showReceipt: true, triggerId })}>
            <ClipboardList aria-hidden="true" />查看回收回执
          </DropdownMenuItem>}
        </InstancePowerMenu>
      </div>
    );
  }

  function renderActiveInstanceCells(
    instance: RangeInstance,
    columns: readonly AdminDataColumn[],
    { indented = false, canPackImage = true }: { indented?: boolean; canPackImage?: boolean } = {},
  ) {
    const actions = getAvailableActions(instance.status).filter((action) => (action !== 'pack-image' || canPackImage)
      && canUseInstanceAction(instance, action));
    const name = instance.name?.trim() || instance.id;

    return (
      <>
        <AdminDataTableCell className={indented ? 'pl-10' : undefined} column={columns[0]}>
          {canConnectClassHost(instance) ? <button id={`host-name-${instance.id}`} type="button" className="block max-w-full truncate text-left font-semibold admin-list-link"
            title={`连接靶机 · ${name}`} aria-label={`连接靶机 ${name}`} onClick={event => setHostTarget({ id: instance.id, triggerId: event.currentTarget.id })}>{name}</button>
            : <AdminDataTableText className="font-semibold">{name}</AdminDataTableText>}
          <InstanceTeachingContext instance={instance} />
        </AdminDataTableCell>
        <AdminDataTableCell column={columns[1]}>{getImageLabel(instance)}</AdminDataTableCell>
        <AdminDataTableCell column={columns[2]}><InstancePowerBadge instance={instance} /></AdminDataTableCell>
        <AdminDataTableCell className="text-xs tabular-nums" column={columns[3]}>{formatDateTime(instance.createdAt)}</AdminDataTableCell>
        <AdminDataTableCell column={columns[4]}>{getSpecLabel(instance)}</AdminDataTableCell>
        <AdminDataTableCell column={columns[5]}>{getPublicIp(instance)}</AdminDataTableCell>
        <AdminDataTableCell column={columns[6]}>{renderCredentials(instance)}</AdminDataTableCell>
        <AdminDataTableCell column={columns[7]}><span className="whitespace-nowrap text-xs tabular-nums">{formatDateTime(instance.expiresAt)}</span></AdminDataTableCell>
        <AdminDataTableCell column={columns[8]}>{instance.createdBy?.trim() || '暂无'}</AdminDataTableCell>
        {columns[9] ? <AdminDataTableCell column={columns[9]}>{renderInstanceActions(instance, actions)}</AdminDataTableCell> : null}
      </>
    );
  }

  function getHistoryLifecycleTimestamps(instance: RangeInstance) {
    const lifecycle = lifecycleByInstanceId.get(instance.id);
    const isCreateFailure = instance.status === 'create_failed';
    const createJob = lifecycle?.createJob ?? lifecycle?.createFailureJob;
    const startedAt = readJobTimestamp(createJob, 'start') ?? instance.createdAt ?? null;
    const endedAt = isCreateFailure
      ? readJobTimestamp(lifecycle?.createFailureJob ?? lifecycle?.createJob, 'end')
      : readJobTimestamp(lifecycle?.destroyJob, 'end');

    return { startedAt, endedAt };
  }

  function getBatchHistoryEndedAt(group: SingleInstanceBatchGroup) {
    return group.instances
      .map((instance) => getHistoryLifecycleTimestamps(instance).endedAt)
      .filter((value): value is string => Boolean(value))
      .sort()
      .at(-1) ?? null;
  }

  function renderHistoryInstanceCells(
    instance: RangeInstance,
    columns: readonly AdminDataColumn[],
    { indented = false }: { indented?: boolean } = {},
  ) {
    const { startedAt, endedAt } = getHistoryLifecycleTimestamps(instance);
    const triggerId = `single-release-receipt-${instance.id}`;

    return (
      <>
        <AdminDataTableCell className={indented ? 'pl-10' : undefined} column={columns[0]}>
          <AdminDataTableText className="font-semibold">{instance.name?.trim() || instance.id}</AdminDataTableText>
          <InstanceTeachingContext instance={instance} />
        </AdminDataTableCell>
        <AdminDataTableCell column={columns[1]}>{getImageLabel(instance)}</AdminDataTableCell>
        <AdminDataTableCell column={columns[2]}><InstancePowerBadge instance={instance} /></AdminDataTableCell>
        <AdminDataTableCell className="text-xs tabular-nums" column={columns[3]}>{formatDateTime(startedAt)}</AdminDataTableCell>
        <AdminDataTableCell column={columns[4]}>{getSpecLabel(instance)}</AdminDataTableCell>
        <AdminDataTableCell column={columns[5]}>{getPublicIp(instance)}</AdminDataTableCell>
        <AdminDataTableCell className="text-xs tabular-nums" column={columns[6]}>{canReadJobs ? formatDateTime(endedAt) : historyJobUnavailable}</AdminDataTableCell>
        <AdminDataTableCell className="text-xs tabular-nums" column={columns[7]}>{canReadJobs ? formatDuration(startedAt, endedAt) : historyJobUnavailable}</AdminDataTableCell>
        <AdminDataTableCell column={columns[8]}>{instance.createdBy?.trim() || '未记录'}</AdminDataTableCell>
        <AdminDataTableCell column={columns[9]}>
          <div className="flex items-center gap-1 whitespace-nowrap">
            {readPrimaryCredential(instance) ? renderCredentials(instance) : null}
            <Button aria-label={`导出实例 ${instance.name ?? instance.id}`} onClick={() => exportInstances(instance.name ?? instance.id, [instance])}
              size="sm" type="button" variant="outline">导出</Button>
            {canVerifyLifecycle && instance.workspaceLifecycleReview && <Button disabled={pendingActionInstanceId !== null} onClick={() => void verifyManagedJob(instance, 'lifecycle')} size="sm" variant="outline">核验作业来源</Button>}
            {canManageRelease && instance.workspaceRelease?.operation && <Button id={triggerId}
              onClick={() => setReleaseTarget({ instance, showReceipt: true, triggerId })} size="sm" type="button" variant="outline">回收回执</Button>}
          </div>
        </AdminDataTableCell>
      </>
    );
  }

  if (!session.isReady) {
    return null;
  }

  if (!session.token) {
    return <AdminRoutePlaceholder />;
  }

  const hasActiveActions = canControlInstances || canDestroyInstances || canReadCredentials || canVerifyLifecycle
    || classHostRights.credentials || classHostRights.vnc;
  const tableColumns = listMode === 'history' ? historyInstanceColumns : hasActiveActions ? activeInstanceColumns : activeInstanceColumns.filter(column => column.id !== 'actions');
  const tableLabel = listMode === 'history' ? '实例历史' : '实例列表';
  const tableLoadingLabel = `正在加载${tableLabel}`;
  const emptyTitle = listMode === 'history' ? '暂无实例历史' : '暂无实例';
  const emptyDescription = normalizedSearchName ? '没有找到匹配的实例或批次。' : '当前视图还没有可查看的实例。';

  const overviewInstances = listMode === 'active'
    ? [...activeInstances, ...activeBatchGroups.flatMap((group) => group.instances)]
    : [...historyInstances, ...historyBatchGroups.flatMap((group) => group.instances)];
  const countOverview = (match: (instance: RangeInstance) => boolean) =>
    hasCurrentViewSnapshot ? overviewInstances.filter(match).length : null;
  const createReason = canProvision ? undefined : workspace?.isReadOnly ? '当前仅可查看实例。' : '当前未启用单机实例创建。';
  const createInstanceAction = canCreateInstances ? (
    <RangeActionHint reason={createReason}>
      <Button aria-description={createReason} disabled={!canProvision} onClick={openCreateDialog} type="button">
        <Plus aria-hidden="true" data-icon="inline-start" />创建实例
      </Button>
    </RangeActionHint>
  ) : null;

  return (
    <div className={`admin-screen admin-workbench-screen single-instance-screen admin-pagination-screen ${styles.list}`}>
      {isPageActive ? <AdminActionNotice message={instanceNotice} onDismiss={() => setInstanceNotice(null)} /> : null}
      {errorMessage ? (
        <AdminNotice tone="error" className="mb-3">{errorMessage}</AdminNotice>
      ) : null}

      <section data-workbench-directory="" className="admin-workbench-surface admin-pagination-surface">
        <AdminPageHeader title="实例管理" description="查看训练实例、批次和生命周期。"
          action={<>{createInstanceAction}{canReadPackTasks ? <Button type="button" variant="outline" onClick={() => { setPackTaskId(null); setPackTasksSourceId(undefined); setPackTasksOpen(true); }}>镜像导出</Button> : null}</>}
          overview={{ metrics: listMode === 'active' ? [
            { label: '运行中', tone: 'green', value: countOverview(instance => instancePowerStatus(instance) === 'running') },
            { label: '创建中', tone: 'blue', value: countOverview(instance => ['pending_create', 'creating'].includes(instance.status)) },
            { label: '待处理', tone: 'red', value: countOverview(instance => instance.status === 'destroy_failed') },
          ] : [
            { label: '已销毁', tone: 'green', value: countOverview(instance => instance.status === 'destroyed') },
            { label: '历史实例', tone: 'blue', value: hasCurrentViewSnapshot ? overviewInstances.length : null },
            { label: '创建失败', tone: 'red', value: countOverview(instance => instance.status === 'create_failed') },
          ] }} />
        <WorkbenchResourceContext />
        {isPageActive && canReadPackTasks && packTasksOpen ? <PackedImageTasksDialog key={`${session.profile?.id}:${workspace?.id}:${session.token}`} apiBaseUrl={apiBaseUrl} token={session.token} open onOpenChange={setPackTasksOpen} sourceRangeInstanceId={packTasksSourceId} initialTaskId={packTaskId} /> : null}

        <div className="admin-workbench-list mt-4 flex min-h-0 flex-1 flex-col gap-4">
            <AdminListToolbar
            listTitle="实例清单"
              activeView={listMode}
              onSearchChange={setSearchName}
              onViewChange={(nextView) => setListModeWithUrl(nextView === 'history' ? 'history' : 'active')}
              searchControls={<>
                {onOwnerChange && !creator ? <InstanceOwnerSelect owner={owner} onChange={onOwnerChange} /> : null}
                <InstanceSourceSelect source={source} onChange={onSourceChange} />
              </>}
              searchLabel="筛选实例名"
              searchPlaceholder={source === 'class' ? '搜索实例、班级、学员或任务' : '搜索实例名'}
              searchValue={searchName}
              views={[
                { value: 'active', label: '实例列表' },
                { value: 'history', label: '实例历史' },
              ]}
            >
              <AdminPaginatedList
                footer={
                  hasVisibleContent ? (
                    <AdminPaginationControls
                      label={`${tableLabel} 分页`}
                      onPageSelect={(pageNumber) =>
                        setListPages((current) => ({
                          ...current,
                          [listMode]: pageNumber,
                        }))
                      }
                      onPageSizeChange={handlePageSizeChange}
                      pageSize={pageSize}
                      pagination={activePagination}
                    />
                  ) : null
                }
              >
                <AdminDataTable rangeDirectory
                  columns={tableColumns}
                  contentVersion={tableContentVersions[listMode]}
                  isRefreshing={isBootstrapLoading || (isRefreshing && hasCurrentViewSnapshot)}
                  label={tableLabel}
                >
                  {(columns) => {
                    if (isBootstrapLoading) {
                      return <TableLoadingState columnCount={columns.length} label={tableLoadingLabel} rowCount={5} />;
                    }

                    if (listErrorMessage && !hasCurrentViewSnapshot) {
                      return (
                        <AdminDataTableState
                          columns={columns}
                          description="请检查网络连接后重试。"
                          onRetry={handleListRetry}
                          title={listErrorMessage}
                          variant="error"
                        />
                      );
                    }

                    const retainedSnapshotError =
                      listErrorMessage && hasCurrentViewSnapshot ? (
                        <AdminDataTableRevalidationNotice
                          columns={columns}
                          description={listErrorMessage}
                          onRetry={handleListRetry}
                        />
                      ) : null;

                    if (retainedSnapshotError && !hasVisibleContent) {
                      return retainedSnapshotError;
                    }

                    if (!hasVisibleContent) {
                      return (
                        <AdminDataTableState
                          columns={columns}
                          description={emptyDescription}
                          title={emptyTitle}
                          variant="empty"
                        />
                      );
                    }

                    const listRows = (
                      <>
                        {pagedBatchGroups.map((group) => {
                          const isExpanded = expandedBatchIds.includes(group.batch.id);
                          const isHistoryGroup = listMode === 'history';
                          const memberExpiries = [...new Set(group.instances.map(instance => instance.expiresAt ?? null))];
                          const batchExpiryLabel = memberExpiries.length === 1 ? formatDateTime(memberExpiries[0]) : '分实例回收';

                          return (
                            <React.Fragment key={group.batch.id}>
                              <TableRow className="bg-muted/20 hover:bg-muted/30" data-row-kind="batch">
                                <AdminDataTableCell column={columns[0]}>
                                  <div className="flex min-w-0 items-center gap-2">
                                    <Button
                                      aria-expanded={isExpanded}
                                      aria-label={`${isExpanded ? '收起' : '展开'}批次 ${group.batch.name}`}
                                      onClick={() =>
                                        setExpandedBatchIds((current) =>
                                          current.includes(group.batch.id)
                                            ? current.filter((id) => id !== group.batch.id)
                                            : [...current, group.batch.id],
                                        )
                                      }
                                      size="icon-xs"
                                      type="button"
                                      variant="ghost"
                                    >
                                      {isExpanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
                                    </Button>
                                    <AdminDataTableText className="font-semibold">{group.batch.name}</AdminDataTableText>
                                  </div>
                                </AdminDataTableCell>
                                <AdminDataTableCell column={columns[1]}>{group.batch.imageDisplayName}</AdminDataTableCell>
                                <AdminDataTableCell column={columns[2]}>{formatBatchSummary(group.instances)}</AdminDataTableCell>
                                <AdminDataTableCell className="text-xs tabular-nums" column={columns[3]}>{formatDateTime(group.batch.createdAt)}</AdminDataTableCell>
                                <AdminDataTableCell column={columns[4]}>{getBatchQuantityLabel(group)}</AdminDataTableCell>
                                <AdminDataTableCell column={columns[5]}>{getBatchPublicIp(group)}</AdminDataTableCell>
                                {isHistoryGroup ? (
                                  <>
                                    <AdminDataTableCell className="text-xs tabular-nums" column={columns[6]}>{canReadJobs ? formatDateTime(group.batch.expiresAt) : historyJobUnavailable}</AdminDataTableCell>
                                    <AdminDataTableCell column={columns[7]}>
                                      {canReadJobs ? formatDuration(group.batch.createdAt, group.batch.expiresAt) : historyJobUnavailable}
                                    </AdminDataTableCell>
                                    <AdminDataTableCell column={columns[8]}>{group.batch.createdBy?.trim() || '未记录'}</AdminDataTableCell>
                                    <AdminDataTableCell column={columns[9]}>
                                      <Button aria-label={`导出批次 ${group.batch.name}`} onClick={() => exportInstances(group.batch.name, group.instances)}
                                        size="sm" type="button" variant="outline">导出</Button>
                                    </AdminDataTableCell>
                                  </>
                                ) : (
                                  <>
                                    <AdminDataTableCell column={columns[6]}>批次内实例</AdminDataTableCell>
                                    <AdminDataTableCell column={columns[7]}>{batchExpiryLabel}</AdminDataTableCell>
                                    <AdminDataTableCell column={columns[8]}>{group.batch.createdBy?.trim() || '未记录'}</AdminDataTableCell>
                                    {columns[9] ? <AdminDataTableCell column={columns[9]}>
                                      <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-batch-actions">
                                        <Button onClick={() => exportInstances(group.batch.name, group.instances)} size="sm" type="button" variant="outline">
                                          导出
                                        </Button>
                                        {group.instances.every(ownsInstance) && (canControlInstances || canDestroyInstances) ? <InstancePowerMenu apiBaseUrl={apiBaseUrl} token={session.token} scopeKey={`${launchScope}:${session.profile?.role}`} target={{ kind: 'single_batch', id: group.batch.id }} name={group.batch.name || group.batch.id}
                                          label="更多" sources={group.instances} showPowerActions={canControlInstances && group.instances.every(ownsInstance) && workspace?.provider !== 'tencent_cloud'} disabled={workspace?.isReadOnly}
                                          onChanged={() => { void refreshSingleInstanceRows(readAdminSession()?.token ?? session.token!, listMode, true, true); }}
                                          destructive={canDestroyInstances && group.instances.every(ownsInstance) ? <DropdownMenuItem variant="destructive" disabled={group.instances.some(item => Boolean(item.powerControl?.phase))} onSelect={() =>
                                            setConfirmAction({
                                              kind: 'batch-destroy',
                                              batchId: group.batch.id,
                                              batchName: group.batch.name?.trim() || group.batch.id,
                                              instanceCount: group.instances.filter((item) => !isSingleInstanceHistoryStatus(item.status)).length,
                                            })
                                          }><Trash2 aria-hidden="true" />销毁整批</DropdownMenuItem> : undefined} /> : null}
                                      </div>
                                    </AdminDataTableCell> : null}
                                  </>
                                )}
                              </TableRow>
                              {isExpanded
                                ? group.instances.map((instance) => (
                                    <TableRow className="bg-muted/10 hover:bg-muted/20" data-row-kind="member" key={instance.id} data-state={instance.id === instanceId ? 'selected' : undefined} data-home-instance-id={instance.id} tabIndex={instance.id === instanceId ? -1 : undefined}>
                                      {isHistoryGroup
                                        ? renderHistoryInstanceCells(instance, columns, { indented: true })
                                        : renderActiveInstanceCells(instance, columns, {
                                            indented: true,
                                            canPackImage: true,
                                          })}
                                    </TableRow>
                                  ))
                                : null}
                            </React.Fragment>
                          );
                        })}
                        {pagedInstances.map((instance) => (
                          <TableRow key={instance.id} data-state={instance.id === instanceId ? 'selected' : undefined} data-home-instance-id={instance.id} tabIndex={instance.id === instanceId ? -1 : undefined}>
                            {listMode === 'history'
                              ? renderHistoryInstanceCells(instance, columns)
                              : renderActiveInstanceCells(instance, columns)}
                          </TableRow>
                        ))}
                      </>
                    );
                    return (
                      <>
                        {retainedSnapshotError}
                        {listRows}
                      </>
                    );
                  }}
                </AdminDataTable>
              </AdminPaginatedList>
            </AdminListToolbar>
        </div>
      </section>

        <SingleInstanceDialog open={isPageActive && canProvision && isCreateOpen}
          size="wide"
          footer={
            <>
              <Button disabled={isSubmitting} type="button" variant="outline" onClick={() => setIsCreateOpen(false)}>
                取消
              </Button>
              <Button disabled={!canProvision || isSubmitting || !canReplayLaunch && (!enabledPlatformImages.length || !instanceTypeAvailability?.exactAvailable)} form="single-instance-create-form" formNoValidate={canReplayLaunch} type="submit">
                {canReplayLaunch && !isSubmitting ? '查询原请求' : '确认创建'}
              </Button>
            </>
          }
          pending={isSubmitting}
          title="创建实例"
          onClose={() => setIsCreateOpen(false)}
        >
          <form id="single-instance-create-form" className="grid gap-3 sm:grid-cols-6" aria-label="创建实例表单" aria-busy={isSubmitting} onSubmit={handleCreateSubmit}>
            <AdminFormField className="sm:col-span-3" label="实例名" htmlFor="single-instance-name" required>
              <Input autoFocus id="single-instance-name" aria-label="实例名" placeholder="例如：训练环境" value={createForm.name} onChange={(event) => updateCreateForm('name', event.target.value)} required />
            </AdminFormField>
            <AdminFormField className="sm:col-span-3" label="主机名" htmlFor="single-instance-host-name">
              <Input id="single-instance-host-name" aria-label="主机名" placeholder="可选，使用镜像默认值" value={createForm.hostName} onChange={(event) => updateCreateForm('hostName', event.target.value)} />
            </AdminFormField>
            <AdminFormField className="sm:col-span-6" label="镜像" htmlFor="single-instance-image" required>
              <Combobox id="single-instance-image" ariaLabel="镜像" options={enabledPlatformImages.map((image) => ({
                value: buildPlatformImageOptionLabel(image), label: image.regionId ? `${image.displayName} · ${cloudRegionLabel(image.regionId)}` : image.displayName,
                description: image.imageId,
              }))} value={createForm.platformImageQuery} onValueChange={(value) => updateCreateForm('platformImageQuery', value)} placeholder="搜索或选择平台镜像" disabled={!enabledPlatformImages.length} required />
            </AdminFormField>
            <AdminFormField className="sm:col-span-2" label="CPU / 内存" required>
              <div className="grid grid-cols-2 gap-2">
                <div className="relative"><Input className="pr-8" aria-label="CPU" type="number" min="1" value={createForm.cpu} onChange={(event) => updateCreateForm('cpu', event.target.value)} required /><span className="pointer-events-none absolute top-2 right-3 text-xs text-muted-foreground">核</span></div>
                <div className="relative"><Input className="pr-8" aria-label="内存" type="number" min="1" value={createForm.memory} onChange={(event) => updateCreateForm('memory', event.target.value)} required /><span className="pointer-events-none absolute top-2 right-3 text-xs text-muted-foreground">G</span></div>
              </div>
            </AdminFormField>
            <AdminFormField className="sm:col-span-2" label="磁盘大小" htmlFor="single-instance-disk">
              <div className="relative"><Input className="pr-8" id="single-instance-disk" aria-label="磁盘大小" type="number" min={minimumSystemDiskSize(workspace?.provider ?? 'alibaba_cloud', findPlatformImageAsset(createForm.platformImageQuery, enabledPlatformImages))} value={createForm.systemDiskSize} onChange={(event) => updateCreateForm('systemDiskSize', event.target.value)} /><span className="pointer-events-none absolute top-2 right-3 text-xs text-muted-foreground">G</span></div>
            </AdminFormField>
            <AdminFormField className="sm:col-span-2" label="启动数量" htmlFor="single-instance-quantity" required>
              <Input id="single-instance-quantity" aria-label="启动实例数量" type="number" min="1" max="99" value={createForm.quantity} onChange={(event) => updateCreateForm('quantity', event.target.value)} required />
            </AdminFormField>
            <AdminFormField className="sm:col-span-3" label="到期时间" htmlFor="single-instance-expire" required hint={workspace?.provider === 'tencent_cloud' ? '到期时间至少在 10 分钟后。' : undefined}>
              <DateTimePicker id="single-instance-expire" aria-label="到期时间" value={createForm.expiresAt} onValueChange={(value) => updateCreateForm('expiresAt', value)} required />
            </AdminFormField>
            <AdminFormField className="sm:col-span-3" label="密码" htmlFor="single-instance-password">
              <Input id="single-instance-password" aria-describedby="single-instance-password-help" autoComplete="new-password" type="password"
                placeholder={workspace?.provider === 'tencent_cloud' ? '留空每台随机生成，也可填写自定义密码' : '留空每台随机生成，自填 8–30 位、至少 3 类字符'}
                value={createForm.password} onChange={(event) => updateCreateForm('password', event.target.value)} />
              <span id="single-instance-password-help" className="sr-only">留空会为每台实例生成独立随机密码。{workspace?.provider === 'tencent_cloud'
                ? '腾讯云自定义密码按镜像操作系统校验。'
                : '自定义密码须为 8–30 位，并包含大写字母、小写字母、数字、特殊字符中的至少三类。'}</span>
            </AdminFormField>
            <AdminFormField className="sm:col-span-6" label="备注" htmlFor="single-instance-remark">
              <Textarea className="min-h-14" id="single-instance-remark" aria-label="备注" placeholder="可选，填写用途或备注" value={createForm.remark} onChange={(event) => updateCreateForm('remark', event.target.value)} rows={2} />
            </AdminFormField>
            {createFormError ? <AdminNotice tone="error" className="sm:col-span-6">{createFormError}</AdminNotice> : null}
            {imageLoadError ? <AdminNotice tone="error" className="sm:col-span-6" actions={<Button type="button" size="sm" variant="outline" onClick={() => setImageLoadAttempt(attempt => attempt + 1)}>重试</Button>}>镜像加载失败。</AdminNotice>
              : !hasLoadedPlatformImages ? <ContentActivity label="正在加载可用镜像" />
              : !enabledPlatformImages.length ? <p className="text-xs text-muted-foreground sm:col-span-6">请先前往镜像中心收录或启用平台镜像后，再创建实例。</p> : null}
            {lookupError ? <AdminNotice tone="warning" className="sm:col-span-6" actions={
              <Button type="button" size="sm" variant="outline" onClick={() => { setSpecCheck(null); setSpecAttempt(attempt => attempt + 1); }}>重新查询</Button>
            }>{lookupError}</AdminNotice> : instanceTypeAvailability?.exactAvailable === false ? (
              <AdminNotice tone="warning" className="sm:col-span-6">当前暂无 {instanceTypeAvailability.cpu} 核 / {instanceTypeAvailability.memory} G 的可用规格，请调整 CPU 或内存。</AdminNotice>
            ) : instanceTypeAvailability?.exactAvailable && instanceTypeAvailability.matches[0] ? (
              <dl className="flex flex-wrap items-baseline gap-x-5 gap-y-1 text-sm sm:col-span-6" aria-label="部署规格" aria-live="polite">
                <div className="flex gap-2"><dt>可用区</dt><dd className="font-mono">{instanceTypeAvailability.zoneId}</dd></div>
                <div className="flex gap-2"><dt>可用机型</dt><dd className="font-mono">{instanceTypeAvailability.matches[0].instanceTypeId}</dd></div>
              </dl>
            ) : !currentCheck && enabledPlatformImages.length > 0 ? (
              <p className="text-xs text-muted-foreground sm:col-span-6" role="status">{validSpec ? '正在查询可用规格…' : 'CPU 核数和内存大小须为正整数。'}</p>
            ) : null}
          </form>
        </SingleInstanceDialog>

      {isPageActive && packImageDialog ? (
        <SingleInstanceDialog
          footer={
            <>
              <Button disabled={pendingActionInstanceId === packImageDialog.instanceId} type="button" variant="outline" onClick={() => setPackImageDialog(null)}>
                取消
              </Button>
              <Button
                disabled={pendingActionInstanceId === packImageDialog.instanceId || packImageUnconfirmed || packImageDialog.displayName.trim().length === 0}
                type="button"
                onClick={() => void handleConfirmPackImage()}
              >
                {pendingActionInstanceId === packImageDialog.instanceId ? '处理中...' : '确认打包'}
              </Button>
            </>
          }
          pending={pendingActionInstanceId === packImageDialog.instanceId}
          title="打包为镜像"
          onClose={() => setPackImageDialog(null)}
        >
          <div className="single-instance-dialog-body">
            {packImageError ? <AdminNotice tone="error" className="mb-3">{packImageError}</AdminNotice> : null}
            {packImageError && canReadPackTasks ? <Button type="button" variant="outline" disabled={pendingActionInstanceId === packImageDialog.instanceId} onClick={() => { setPackTasksSourceId(packImageDialog.instanceId); setPackImageDialog(null); setPackTasksOpen(true); }}>查看导出记录</Button> : null}
            <div className="single-instance-dialog-grid">
              <div className="single-instance-form-row single-instance-form-row-full">
                <label className="single-instance-form-label" htmlFor="single-instance-pack-image-name">
                  镜像名
                </label>
                <div className="single-instance-form-control">
                  <Input
                    autoFocus
                    id="single-instance-pack-image-name"
                    aria-label="镜像名"
                    value={packImageDialog.displayName}
                    onChange={(event) =>
                      setPackImageDialog((current) =>
                        current
                          ? {
                              ...current,
                              displayName: event.target.value,
                            }
                          : current,
                      )
                    }
                  />
                </div>
              </div>

              <div className="single-instance-form-row single-instance-form-row-full">
                <label className="single-instance-form-label" htmlFor="single-instance-pack-image-hostname">
                  默认主机名
                </label>
                <div className="single-instance-form-control">
                  <Input
                    id="single-instance-pack-image-hostname"
                    aria-label="默认主机名"
                    placeholder="留空则使用当前主机名"
                    value={packImageDialog.defaultHostName}
                    onChange={(event) =>
                      setPackImageDialog((current) =>
                        current
                          ? {
                              ...current,
                              defaultHostName: event.target.value,
                            }
                          : current,
                      )
                    }
                  />
                </div>
              </div>

              <div className="single-instance-form-row single-instance-form-row-full">
                <label className="single-instance-form-label" htmlFor="single-instance-pack-image-password">
                  默认密码
                </label>
                <div className="single-instance-form-control">
                  <Input
                    id="single-instance-pack-image-password"
                    aria-label="默认密码"
                    placeholder="留空则沿用原实例密码"
                    value={packImageDialog.defaultPassword}
                    onChange={(event) =>
                      setPackImageDialog((current) =>
                        current
                          ? {
                              ...current,
                              defaultPassword: event.target.value,
                            }
                          : current,
                      )
                    }
                  />
                </div>
              </div>

              <div className="single-instance-form-row single-instance-form-row-full">
                <label className="single-instance-form-label" htmlFor="single-instance-pack-image-description">
                  镜像备注
                </label>
                <div className="single-instance-form-control">
                  <Input
                    id="single-instance-pack-image-description"
                    aria-label="镜像备注"
                    placeholder="选填"
                    value={packImageDialog.description}
                    onChange={(event) =>
                      setPackImageDialog((current) =>
                        current
                          ? {
                              ...current,
                              description: event.target.value,
                            }
                          : current,
                      )
                    }
                  />
                </div>
              </div>
            </div>
          </div>
        </SingleInstanceDialog>
      ) : null}

      {hostTarget && hostInstance && (classHostRights.credentials || classHostRights.vnc) && <ClassHostDialog key={`${launchScope}:${hostInstance.id}`} {...classHostRights}
        request={requestManagedInstance} endpoint={`/admin/instances/${encodeURIComponent(hostInstance.id)}`} name={hostInstance.name || hostInstance.id}
        deadline={hostInstance.expiresAt} returnFocusId={hostTarget.triggerId} onClose={() => setHostTarget(null)} />}
      {rebootTarget?.workspaceReboot && canManageReboot && <AdminDialog open title={`重启 ${rebootTarget.name || rebootTarget.id}`}
        returnFocusId={`single-actions-${rebootTarget.id}`} onOpenChange={open => { if (!open) setRebootTarget(null); }}>
        <div className="grid gap-3">
          <p className="text-sm">重启期间这台主机会短暂中断服务。</p>
          <TeachingInstanceReboot request={requestManagedInstance} instanceId={rebootTarget.id}
            endpoint={`/admin/instances/${encodeURIComponent(rebootTarget.id)}/reboot`} label="确认重启"
            version={rebootTarget.workspaceReboot.version} canReboot={currentReboot?.canReboot === true
              && currentReboot.version === rebootTarget.workspaceReboot.version}
            operation={currentReboot?.rebootOperation ?? rebootTarget.workspaceReboot.rebootOperation} scope={launchScope}
            onReceipt={refreshManagedInstance} />
          {!currentReboot && !rebootTarget.workspaceReboot.rebootOperation && <AdminNotice tone="info">实例状态已变化，请关闭后核对列表。</AdminNotice>}
        </div>
      </AdminDialog>}

      {powerTarget && powerSnapshot && canManagePower && <AdminDialog open
        title={`${powerTarget.showReceipt ? '启停回执' : chosenPowerLabel} · ${powerTarget.instance.name || powerTarget.instance.id}`}
        size="compact" returnFocusId={`single-actions-${powerTarget.instance.id}`}
        onOpenChange={open => { if (!open) setPowerTarget(null); }}>
        <ManagedInstancePower request={requestManagedInstance} instanceId={powerTarget.instance.id}
          action={chosenPower} version={currentPower?.version ?? powerSnapshot.version} scope={launchScope}
          managedInstance={{ kind: 'power', endpoint: `/admin/instances/${encodeURIComponent(powerTarget.instance.id)}`,
            classInstance: powerTarget.instance.source === 'class', operation: powerTarget.showReceipt ? powerSnapshot.operation : undefined }}
          onCancel={() => setPowerTarget(null)} onRefresh={refreshManagedInstance} />
      </AdminDialog>}

      {releaseTarget && releaseSnapshot && canManageRelease && <AdminDialog open
        title={`${releaseTarget.showReceipt ? '回收回执' : '回收实例'} · ${releaseTarget.instance.name || releaseTarget.instance.id}`}
        size="compact" returnFocusId={releaseTarget.triggerId} onOpenChange={open => { if (!open) setReleaseTarget(null); }}>
        <ManagedInstancePower request={requestManagedInstance} instanceId={releaseTarget.instance.id}
          canRelease={canConfirmRelease} version={currentRelease?.version ?? releaseSnapshot.version} scope={launchScope}
          managedInstance={{ kind: 'release', endpoint: `/admin/instances/${encodeURIComponent(releaseTarget.instance.id)}`,
            classInstance: releaseTarget.instance.source === 'class',
            operation: releaseTarget.showReceipt && releaseSnapshot.operation ? { ...releaseSnapshot.operation, action: 'release' } : undefined }}
          onCancel={() => setReleaseTarget(null)} onRefresh={refreshManagedInstance} />
      </AdminDialog>}

      {confirmAction ? (
        <ConfirmActionDialog
          confirmLabel={confirmAction.kind === 'batch-destroy' ? '确认销毁整批' : confirmAction.kind === 'retry' ? '确认重试' : '确认销毁'}
          description={
            confirmAction.kind === 'batch-destroy'
              ? `将销毁批次“${confirmAction.batchName}”中 ${confirmAction.instanceCount} 台运行中的实例及随实例磁盘，销毁后无法恢复。`
              : confirmAction.kind === 'retry'
                ? `将重试销毁“${confirmAction.instance.name?.trim() || confirmAction.instance.id}”的剩余云资源，完成后无法恢复。`
                : `将销毁“${confirmAction.instance.name?.trim() || confirmAction.instance.id}”的云主机及随实例磁盘，销毁后无法恢复。`
          }
          open
          pending={isConfirmPending}
          title={confirmAction.kind === 'batch-destroy' ? '销毁整批实例' : confirmAction.kind === 'retry' ? '重试销毁实例' : '销毁实例'}
          onConfirm={() => {
            if (!confirmAction || isConfirmPending) {
              return;
            }
            const action = confirmAction;
            void (async () => {
              setIsConfirmPending(true);
              try {
                if (action.kind === 'batch-destroy') {
                  await performBatchDestroy(action.batchId);
                } else {
                  await performInstanceAction(action.instance, action.kind);
                }
              } finally {
                setIsConfirmPending(false);
                setConfirmAction(null);
              }
            })();
          }}
          onOpenChange={(open) => {
            if (!open && !isConfirmPending) {
              setConfirmAction(null);
            }
          }}
        />
      ) : null}
    </div>
  );
});
