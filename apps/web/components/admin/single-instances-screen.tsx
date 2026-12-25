'use client';

import { instanceHistoryJobs } from '@/lib/instance-history';

import { useAdminRouter } from '@/components/admin/shared/admin-route-link';
import { AdminRoutePlaceholder, ContentActivity } from '@/components/admin/shared/content-activity';
import { cloudRegionLabel } from '@/lib/cloud-region-label';

import { WorkbenchResourceContext } from './shared/workbench-resource-context';
import { AdminNotice } from './shared/admin-notice';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Combobox } from '@/components/ui/combobox';
import { DateTimePicker } from '@/components/ui/date-time-picker';
import { Badge } from '@/components/ui/badge';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { AdminFormField } from './shared/admin-form-field';
import { ConfirmActionDialog } from './shared/confirm-action-dialog';
import { StatusBadge } from './shared/status-badge';

import React from 'react';
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { Camera, Check, ChevronDown, ChevronRight, ClipboardList, Copy, ExternalLink, Monitor, Network, Package, Play, Plus, Power, RotateCw, Terminal, Trash2 } from 'lucide-react';

import {
  AdminApiError,
  createAdminHeaders,
  destroySingleInstanceBatch,
  fetchInstanceTypeAvailability,
  fetchOpenStackContainerImages,
  fetchOpenStackContainerLeases,
  fetchOpenStackFlavors,
  fetchPlatformImages,
  fetchSingleInstances,
  isVncProxySessionEndpoint,
  issueOpenStackContainerProxySession,
  launchOpenStackSingleContainer,
  launchSingleInstances,
  readJson,
  resolveSameOriginContainerProxyUrl,
  resolveSameOriginProxyApiBaseUrl,
  runOpenStackContainerAction,
  snapshotOpenStackContainer,
  triggerSingleInstanceAction,
} from '../../lib/admin-api';
import { describeAliyunEcsPasswordFailure, validateAliyunEcsPassword } from '@aliyun-cyber-range/scenario-runtime';
import { useAdminScreenCache } from '../../lib/admin-screen-cache';
import { formatAdminDateTime as formatDateTime } from '../../lib/admin-screen';
import { readAdminSession } from '../../lib/admin-auth-storage';
import { canUseRangePermission } from '@/lib/admin-modules';
import { cloudExpiryError, instanceTypeLookupError, minimumSystemDiskSize, tencentImageError, verifiedTencentInstanceTypes } from '@/lib/cloud-execution-policy';
import { sortOpenStackFlavors } from '@/lib/openstack-flavors';
import { buildContainerImageSelectOptions, stripRegistryHostPrefix } from '@/lib/container-image-options';
import { useCloudWorkspace } from './cloud-workspace-provider';
import { RangeActionHint } from './range-action-hint';
import { InstancePowerBadge, InstancePowerMenu } from './instance-power-menu';
import { instancePowerStatus } from '@/lib/instance-power-state';
import { packedImageTaskIdFromError, isPackedImageSubmissionUnconfirmed } from '../../lib/admin-api';
import type {
  InstanceTypeAvailabilitySnapshot,
  OpenStackContainerImage,
  OpenStackContainerLease,
  OpenStackDiscoveryPayload,
  OpenStackTargetAccessMode,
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
import { AdminDataTable, AdminDataTableRevalidationNotice, AdminDataTableState, AdminDataTableText, type AdminDataColumn } from './shared/admin-data-table';
import { AdminListToolbar } from './shared/admin-list-toolbar';
import { AdminDialog, type AdminDialogSize } from './shared/admin-dialog';
import { AdminSelectField } from './shared/admin-select-field';
import {
  ManagePortMappingsDialog,
  PlatformMappedEntryCell,
  formatPlatformAccessDisplay,
  isPlatformPortMappingMode,
  parseExtraMappedPortsInput,
} from './shared/platform-port-mappings';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminActionNotice } from './shared/admin-action-notice';
import { TableLoadingState } from './shared/table-loading-state';
import { useAdminSession } from './use-admin-session';
import { InstanceSourceSelect, InstanceTeachingContext, useInstanceListScope } from './instance-source-filter';
import { teachingContextLabel } from '@/lib/instance-list-source';
import styles from './instance-list.module.css';
import { InstanceOwnerSelect } from './shared/instance-owner-select';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { BatchCountTag, BatchStatusBadges, CompactTimeRange, InstanceListRow, StatusCountBadges } from './instance-list-row';
import { formatCompactMinute, type BatchStatusBadgeVariant } from '@/lib/range-instance-batches';

const ManagedInstancePower = dynamic(() => import('./teaching-instance-power').then(module => module.TeachingInstancePower));
const PackedImageTasksDialog = dynamic(() => import('./packed-image-tasks-dialog').then(module => module.PackedImageTasksDialog));
const TeachingInstanceReboot = dynamic(() => import('./teaching-instance-reboot').then(module => module.TeachingInstanceReboot));
const ContainerExecTerminalDialog = dynamic(() => import('./container-exec-terminal-dialog').then(module => module.ContainerExecTerminalDialog));
import { VmVncDialog } from './vm-vnc-dialog';

type SingleInstancesScreenProps = {
  apiBaseUrl?: string;
  pollIntervalMs?: number;
};

type ListMode = 'active' | 'history';
type InstanceTypeFilter = 'all' | 'vm' | 'container';
type CreateInstanceKind = 'vm' | 'container';

const activeInstanceColumns: readonly AdminDataColumn[] = [
  { id: 'name', label: '实例 / 批次', priority: 'primary', width: '14%', minWidth: '8.75rem' },
  { id: 'type', label: '类型', priority: 'detail', width: '5.5%', minWidth: '3.5rem' },
  { id: 'image', label: '镜像 / 规格', priority: 'tertiary', width: '16.5%', minWidth: '10.25rem' },
  { id: 'public-ip', label: '公网 IP', priority: 'secondary', width: '13.5%', minWidth: '8rem' },
  { id: 'credentials', label: '账号 / 密码', priority: 'tertiary', width: '8.5%', minWidth: '5.25rem' },
  { id: 'expires-at', label: '到期时间', priority: 'secondary', width: '11.5%', minWidth: '7.5rem', align: 'left' },
  { id: 'created-by', label: '创建人', priority: 'detail', width: '5.5%', minWidth: '3.5rem' },
  { id: 'status', label: '状态', priority: 'primary', width: '10%', minWidth: '6rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '15%', minWidth: '9.75rem' },
];

const historyInstanceColumns: readonly AdminDataColumn[] = [
  { id: 'name', label: '实例 / 批次', priority: 'primary', width: '14%', minWidth: '8.75rem' },
  { id: 'type', label: '类型', priority: 'detail', width: '5.5%', minWidth: '3.5rem' },
  { id: 'image', label: '镜像 / 规格', priority: 'tertiary', width: '16.5%', minWidth: '10.25rem' },
  { id: 'public-ip', label: '公网 IP', priority: 'secondary', width: '13.5%', minWidth: '8rem' },
  { id: 'time-range', label: '起止时间', priority: 'secondary', width: '13.5%', minWidth: '8.5rem' },
  { id: 'duration', label: '运行时长', priority: 'detail', width: '6.5%', minWidth: '4.25rem', align: 'left' },
  { id: 'created-by', label: '创建人', priority: 'detail', width: '5.5%', minWidth: '3.5rem' },
  { id: 'status', label: '状态', priority: 'primary', width: '10%', minWidth: '6rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '15%', minWidth: '9.75rem' },
];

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
  extraMappedPorts: string;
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
  containerLeases: OpenStackContainerLease[];
  openStackTargetAccessMode?: OpenStackTargetAccessMode;
};

type UnifiedSingleRow =
  | { kind: 'vm-batch'; id: string; createdAtMs: number; group: SingleInstanceBatchGroup }
  | { kind: 'vm'; id: string; createdAtMs: number; instance: RangeInstance }
  | { kind: 'container'; id: string; createdAtMs: number; lease: OpenStackContainerLease };

type ContainerCreateFormState = {
  name: string;
  image: string;
  containerPort: string;
  accessMode: 'http_proxy' | 'tcp_port_forward' | 'none';
  envText: string;
  cpuLimit: string;
  memoryLimitMb: string;
  diskQuotaGb: string;
};

function buildDefaultContainerCreateForm(defaultImage = ''): ContainerCreateFormState {
  return {
    name: '',
    image: defaultImage,
    containerPort: '80',
    accessMode: 'http_proxy',
    envText: '',
    cpuLimit: '1',
    memoryLimitMb: '512',
    diskQuotaGb: '10',
  };
}

function parseContainerEnvLines(raw: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
  }
  return env;
}

function readContainerDeploymentRecord(lease: OpenStackContainerLease): Record<string, unknown> | null {
  return lease.deploymentDetails && typeof lease.deploymentDetails === 'object'
    ? (lease.deploymentDetails as Record<string, unknown>)
    : null;
}

function readContainerNestedSpec(details: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!details) return null;
  if (details.spec && typeof details.spec === 'object') return details.spec as Record<string, unknown>;
  if (details.node && typeof details.node === 'object') return details.node as Record<string, unknown>;
  return null;
}

function readPositiveContainerNumber(...candidates: unknown[]): number | null {
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) return candidate;
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      const parsed = Number(candidate);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return null;
}

function readContainerLeaseName(lease: OpenStackContainerLease): string {
  const details = readContainerDeploymentRecord(lease);
  const spec = readContainerNestedSpec(details);
  for (const candidate of [details?.displayName, details?.name, spec?.name, details?.containerName]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return lease.instanceId;
}

function readContainerLeaseImage(lease: OpenStackContainerLease): string {
  const details = readContainerDeploymentRecord(lease);
  const spec = readContainerNestedSpec(details);
  for (const candidate of [details?.image, details?.imageRef, details?.imageReference, spec?.image, spec?.imageRef]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '—';
}

function readContainerLeaseQuota(lease: OpenStackContainerLease): { cpu: number; memoryMb: number; storageGb: number } {
  const details = readContainerDeploymentRecord(lease);
  const spec = readContainerNestedSpec(details);
  return {
    cpu: readPositiveContainerNumber(details?.cpuLimit, spec?.cpuLimit, lease.cpuLimit) ?? 1,
    memoryMb: readPositiveContainerNumber(details?.memoryLimitMb, spec?.memoryLimitMb, lease.memoryLimitMb) ?? 512,
    storageGb:
      readPositiveContainerNumber(
        details?.storageQuotaGb,
        details?.diskQuotaGb,
        spec?.storageQuotaGb,
        spec?.diskQuotaGb,
        lease.storageQuotaGb,
        lease.diskQuotaGb,
      ) ?? 10,
  };
}

function readContainerLeaseOwner(lease: OpenStackContainerLease): string {
  const details = readContainerDeploymentRecord(lease);
  for (const candidate of [lease.ownerUsername, details?.ownerUsername]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '未记录';
}

function resolveContainerStatusMeta(lease: OpenStackContainerLease): {
  status: string;
  label: string;
  variant: BatchStatusBadgeVariant;
} {
  if (lease.status === 'active' || lease.status === 'running') {
    return { status: 'running', label: '运行中', variant: 'default' };
  }
  if (lease.status === 'creating' || lease.status === 'pending') {
    return { status: 'creating', label: '创建中', variant: 'secondary' };
  }
  if (lease.status === 'failed' || lease.status === 'error') {
    return { status: 'create_failed', label: '创建失败', variant: 'destructive' };
  }
  if (lease.status === 'stopped') {
    return { status: 'stopped', label: '已停止', variant: 'secondary' };
  }
  if (lease.status === 'released') {
    return { status: 'destroyed', label: '已销毁', variant: 'outline' };
  }
  if (lease.status === 'releasing') {
    return { status: 'destroying', label: '销毁中', variant: 'secondary' };
  }
  return { status: lease.status || 'unknown', label: '状态未知', variant: 'outline' };
}

function readContainerLeaseError(lease: OpenStackContainerLease): string | null {
  const details = readContainerDeploymentRecord(lease);
  for (const candidate of [details?.errorMessage, details?.lastError]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
}

function sanitizeContainerSnapshotRepoSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'container';
}

function parseTimestampMs(value?: string | null): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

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

  const durationMs = endedAt.getTime() - startedAt.getTime();

  if (durationMs < 0) {
    return '暂无';
  }

  const totalMinutes = Math.floor(durationMs / 60000);

  if (totalMinutes < 1) {
    return '< 1 分钟';
  }

  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;

  return hours > 0 ? `${hours} 小时 ${minutes} 分钟` : `${minutes} 分钟`;
}

function getImageLabel(instance: RangeInstance) {
  return instance.singleInstanceConfig?.imageDisplayName?.trim() || '暂无';
}

function formatCompactSpec(cpu?: number | null, memory?: number | null) {
  if (!cpu || !memory) {
    return null;
  }

  return `${cpu}核${memory}G`;
}

function getInstanceImageSpecLabel(instance: RangeInstance) {
  const image = getImageLabel(instance);
  const spec = formatCompactSpec(instance.singleInstanceConfig?.cpu, instance.singleInstanceConfig?.memory);
  return spec ? `${image} · ${spec}` : image;
}

function getBatchImageSpecLabel(group: SingleInstanceBatchGroup) {
  const image = group.batch.imageDisplayName?.trim() || '暂无';
  const memberSpecs = group.instances
    .map(instance => formatCompactSpec(instance.singleInstanceConfig?.cpu, instance.singleInstanceConfig?.memory))
    .filter((value): value is string => Boolean(value));
  const uniqueSpecs = [...new Set(memberSpecs)];
  if (group.instances.length > 0 && memberSpecs.length === group.instances.length && uniqueSpecs.length === 1) {
    return `${image} · ${uniqueSpecs[0]}`;
  }
  if (memberSpecs.length === 0) {
    const batchSpec = formatCompactSpec(group.batch.cpu, group.batch.memory);
    return batchSpec ? `${image} · ${batchSpec}` : image;
  }
  return image;
}

function getPublicIp(instance: RangeInstance) {
  if (isPlatformPortMappingMode(instance)) {
    const mappings = instance.platformPortMappings ?? [];
    if (mappings.length === 0) return '暂无';
    return mappings.map((entry) => formatPlatformAccessDisplay(entry)).join('; ');
  }
  return instance.accessEntry?.publicIp?.trim() || '暂无';
}

function renderVmPublicIp(instance: RangeInstance, showAll = false, history = false) {
  if (isPlatformPortMappingMode(instance)) {
    const emptyText = !history && instance.status === 'running' ? '映射待分配' : '暂无';
    return <PlatformMappedEntryCell entries={instance.platformPortMappings} showAll={showAll} emptyText={emptyText} />;
  }
  return instance.accessEntry?.publicIp?.trim() || '暂无';
}

function getBatchPublicIps(group: SingleInstanceBatchGroup) {
  return [...new Set(group.instances.map(instance => instance.accessEntry?.publicIp?.trim()).filter((value): value is string => Boolean(value)))];
}

function renderBatchPublicIp(group: SingleInstanceBatchGroup) {
  const hasMapped = group.instances.some((instance) => isPlatformPortMappingMode(instance));
  if (hasMapped) {
    const mappedEntries = group.instances.flatMap((instance) => instance.platformPortMappings ?? []);
    const uniqueAddresses = [...new Set(mappedEntries.map((entry) => formatPlatformAccessDisplay(entry)))];
    if (uniqueAddresses.length === 0) return '暂无';
    if (uniqueAddresses.length === 1) {
      return <PlatformMappedEntryCell entries={[mappedEntries[0]!]} />;
    }
    const label = `${uniqueAddresses.length} 个映射入口`;
    return <AdminDataTableText tooltipContent={uniqueAddresses.join('、')}>{label}</AdminDataTableText>;
  }
  const publicIps = getBatchPublicIps(group);
  if (publicIps.length === 0) return '暂无';
  if (publicIps.length === 1) return publicIps[0];
  const label = `${publicIps.length} 个公网 IP`;
  return <AdminDataTableText tooltipContent={publicIps.join('、')}>{label}</AdminDataTableText>;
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

function buildDefaultDialogState(platformImages: PlatformImageAsset[], provider: 'alibaba_cloud' | 'tencent_cloud' | 'openstack' = 'alibaba_cloud'): CreateDialogState {
  const defaultImage = platformImages.find((item) => item.enabled) ?? platformImages[0] ?? null;

  return {
    name: '',
    hostName: defaultImage?.defaultHostName?.trim() || '',
    platformImageQuery: defaultImage ? buildPlatformImageOptionLabel(defaultImage) : '',
    cpu: '2',
    memory: '2',
    systemDiskSize: String(Math.max(provider === 'tencent_cloud' ? 50 : provider === 'openstack' ? 20 : 40, minimumSystemDiskSize(provider, defaultImage))),
    expiresAt: '',
    password: '',
    quantity: '1',
    extraMappedPorts: '',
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
  const isOpenStack = provider === 'openstack';
  const supportsSingleContainers = isOpenStack && workspace?.capabilities?.containerSingle !== false;
  const supportsPowerControl = provider !== 'tencent_cloud' && workspace?.capabilities?.powerControl !== false;
  const supportsExpiryUpdate = provider !== 'tencent_cloud' && workspace?.capabilities?.expiryUpdate !== false;
  const [instanceTypeFilter, setInstanceTypeFilter] = useState<InstanceTypeFilter>('all');
  const [createInstanceKind, setCreateInstanceKind] = useState<CreateInstanceKind>('vm');
  const [openStackFlavors, setOpenStackFlavors] = useState<OpenStackDiscoveryPayload['flavors']>([]);
  const [selectedOpenStackFlavorId, setSelectedOpenStackFlavorId] = useState('');
  const [containerImages, setContainerImages] = useState<OpenStackContainerImage[]>([]);
  const [containerCreateForm, setContainerCreateForm] = useState<ContainerCreateFormState>(() => buildDefaultContainerCreateForm());
  const [containerCreateBusy, setContainerCreateBusy] = useState(false);
  const [containerCreateError, setContainerCreateError] = useState<string | null>(null);
  const [containerBusyId, setContainerBusyId] = useState<string | null>(null);
  const [containerTerminalTarget, setContainerTerminalTarget] = useState<{ instanceId: string; label: string } | null>(null);
  const [vncTarget, setVncTarget] = useState<{ instanceId: string; name: string; returnFocusId?: string } | null>(null);
  const [containerSnapshotTarget, setContainerSnapshotTarget] = useState<OpenStackContainerLease | null>(null);
  const [containerSnapshotForm, setContainerSnapshotForm] = useState({ targetRepo: '', targetTag: 'v1', comment: '', push: true });
  const [containerSnapshotBusy, setContainerSnapshotBusy] = useState(false);
  const [containerSnapshotError, setContainerSnapshotError] = useState<string | null>(null);
  const [containerDestroyTarget, setContainerDestroyTarget] = useState<OpenStackContainerLease | null>(null);
  const [portMappingTarget, setPortMappingTarget] = useState<RangeInstance | null>(null);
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
  const [containerLeases, setContainerLeases] = useState<OpenStackContainerLease[]>(() => cachedCurrentRows?.data.containerLeases ?? []);
  const [openStackTargetAccessMode, setOpenStackTargetAccessMode] = useState<OpenStackTargetAccessMode | undefined>(
    () => cachedCurrentRows?.data.openStackTargetAccessMode,
  );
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
  const [expandedContainerIds, setExpandedContainerIds] = useState<string[]>([]);
  const [copiedPasswordInstanceId, setCopiedPasswordInstanceId] = useState<string | null>(null);
  const [createForm, setCreateForm] = useState<CreateDialogState>(buildDefaultDialogState([], workspace?.provider ?? 'alibaba_cloud'));
  const enabledOpenStackFlavors = useMemo(
    () =>
      sortOpenStackFlavors(
        openStackFlavors.filter(flavor => !('disabled' in flavor && (flavor as { disabled?: boolean }).disabled)),
      ),
    [openStackFlavors],
  );
  const useOpenStackFlavorPicker = isOpenStack && enabledOpenStackFlavors.length > 0;
  const selectedOpenStackFlavor = useMemo(
    () =>
      useOpenStackFlavorPicker
        ? enabledOpenStackFlavors.find(item => item.id === selectedOpenStackFlavorId) ?? enabledOpenStackFlavors[0] ?? null
        : null,
    [enabledOpenStackFlavors, selectedOpenStackFlavorId, useOpenStackFlavorPicker],
  );
  const launchFingerprint = JSON.stringify([launchScope, createForm, selectedOpenStackFlavor?.id ?? selectedOpenStackFlavorId]);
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
  useEffect(() => { setPackImageDialog(null); setPackImageError(null); setPendingActionInstanceId(null); setPackTasksOpen(false); setPackTaskId(null); setPackTasksSourceId(undefined); setPackImageUnconfirmed(false); setInstanceNotice(null); setPortMappingTarget(null); setOpenStackTargetAccessMode(undefined); }, [launchScope]);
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
      const [nextPayload, containerLeaseResult] = await Promise.all([
        fetchSingleInstances(apiBaseUrl, token, {
          view: nextListMode === 'history' ? 'history' : 'active',
          ...(owner === 'all' ? { owner } : {}),
          ...(source === 'all' ? {} : { source }),
          ...(creator ? { creator } : {}),
          ...(instanceId ? { instanceId } : {}),
          ...(withHistory ? { historyJobs: true } : {}),
        }),
        supportsSingleContainers && source !== 'class'
          ? fetchOpenStackContainerLeases(apiBaseUrl, token, nextListMode === 'history').catch((failure: unknown) => {
              if (isUnauthorizedError(failure)) throw failure;
              return { targetAccessMode: undefined as OpenStackTargetAccessMode | undefined, items: [] as OpenStackContainerLease[] };
            })
          : Promise.resolve({ targetAccessMode: undefined as OpenStackTargetAccessMode | undefined, items: [] as OpenStackContainerLease[] }),
      ]);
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
      const filteredContainers = (containerLeaseResult.items ?? []).filter((lease) => {
        if (lease.leaseKind === 'range_hybrid') return false;
        const isReleased = lease.status === 'released';
        if (nextListMode === 'history' ? !isReleased : isReleased) return false;
        if ((owner !== 'all' || creator === 'me') && session.profile?.id && lease.ownerUserId && lease.ownerUserId !== session.profile.id) {
          return false;
        }
        if (instanceId && lease.instanceId !== instanceId && lease.id !== instanceId) {
          return false;
        }
        return true;
      });
      return {
        batchGroups: normalizedPayload.batches,
        instances: singleInstances,
        jobs: withHistory ? await instanceHistoryJobs([...singleInstances, ...normalizedPayload.batches.flatMap(group => group.instances)], apiBaseUrl, token, 'single') : [],
        containerLeases: filteredContainers,
        openStackTargetAccessMode: containerLeaseResult.targetAccessMode,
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
      setContainerLeases(cachedRows.data.containerLeases ?? []);
      if (cachedRows.data.openStackTargetAccessMode) {
        setOpenStackTargetAccessMode(cachedRows.data.openStackTargetAccessMode);
      }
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
        setContainerLeases(nextRows.containerLeases ?? []);
        if (nextRows.openStackTargetAccessMode) {
          setOpenStackTargetAccessMode(nextRows.openStackTargetAccessMode);
        }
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
      setContainerLeases([]);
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

  const allListedInstances = useMemo(
    () => [...instances, ...batchGroups.flatMap((group) => group.instances)],
    [instances, batchGroups],
  );
  const workspaceActiveContextMode = workspace?.contexts?.find((ctx) => ctx.isActive)?.providerConfig?.targetAccessMode;
  const isPlatformPortMappingWorkspace =
    isOpenStack &&
    (openStackTargetAccessMode === 'platform_port_mapping' ||
      workspaceActiveContextMode === 'platform_port_mapping' ||
      allListedInstances.some((instance) => isPlatformPortMappingMode(instance)) ||
      containerLeases.some((lease) => isPlatformPortMappingMode(lease)));
  const hostInstance = hostTarget && listMode === 'active' ? allListedInstances.find(row => row.id === hostTarget.id && row.source === 'class' && row.status === 'running') : undefined;
  const currentReboot = rebootTarget && allListedInstances.find(row => row.id === rebootTarget.id)?.workspaceReboot;
  const powerSnapshot = powerTarget?.instance.workspacePower;
  const currentPower = powerTarget && allListedInstances.find(row => row.id === powerTarget.instance.id)?.workspacePower;
  const chosenPower = !powerTarget?.showReceipt && currentPower?.version === powerSnapshot?.version ? currentPower?.action : null;
  const chosenPowerLabel = powerSnapshot?.action === 'resume' ? '恢复开机' : '节省停机';
  const releaseSnapshot = releaseTarget?.instance.workspaceRelease;
  const currentRelease = releaseTarget && allListedInstances.find(row => row.id === releaseTarget.instance.id)?.workspaceRelease;
  const canConfirmRelease = !releaseTarget?.showReceipt && releaseSnapshot?.version === currentRelease?.version && currentRelease?.canRelease === true;
  const hasChangingInstances = useMemo(
    () =>
      allListedInstances.some((instance) =>
        ['pending_create', 'creating', 'pending_destroy', 'destroying'].includes(instance.status) || Boolean(instance.powerControl?.phase),
      ) ||
      containerLeases.some((lease) =>
        ['creating', 'pending', 'releasing'].includes(lease.status),
      ),
    [allListedInstances, containerLeases],
  );
  const hasListedInstances = allListedInstances.length > 0 || containerLeases.length > 0;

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
        const activeInterval = Math.min(pollIntervalMs, 3000);
        timer = window.setInterval(refresh, hasChangingInstances ? activeInterval : Math.max(pollIntervalMs, 60_000));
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
      systemDiskSize: String(Math.max(workspace?.provider === 'tencent_cloud' ? 50 : workspace?.provider === 'openstack' ? 20 : 40, minimumSystemDiskSize(workspace?.provider ?? 'alibaba_cloud', selectedImage))),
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
  const deferredSearchName = useDeferredValue(searchName);
  const normalizedSearchName = deferredSearchName.trim().toLowerCase();

  function updateCreateForm<K extends keyof CreateDialogState>(field: K, value: CreateDialogState[K]) {
    setCreateFormError(null);
    const defaultDisk = workspace?.provider === 'tencent_cloud' ? 50 : workspace?.provider === 'openstack' ? 20 : 40;
    setCreateForm((current) => ({
      ...current,
      [field]: value,
      ...(field === 'platformImageQuery'
        ? { systemDiskSize: String(Math.max(Number(current.systemDiskSize) || defaultDisk, minimumSystemDiskSize(workspace?.provider ?? 'alibaba_cloud', findPlatformImageAsset(String(value), enabledPlatformImages)))) } : {}),
    }));
  }

  const activeContextId = workspace?.activeCloudAccountContextId ?? workspace?.contexts?.[0]?.id ?? null;
  const activeContextRegion = workspace?.contexts?.find(c => c.id === activeContextId)?.regionId;
  useEffect(() => {
    if (!isOpenStack || !isCreateOpen || !session.token || !activeContextId) return;
    let live = true;
    void fetchOpenStackFlavors(apiBaseUrl, session.token, activeContextId, activeContextRegion)
      .then(items => { if (live) setOpenStackFlavors(items); })
      .catch(() => undefined);
    return () => { live = false; };
  }, [isOpenStack, isCreateOpen, apiBaseUrl, session.token, activeContextId, activeContextRegion]);

  useEffect(() => {
    if (!isCreateOpen || !useOpenStackFlavorPicker) return;
    if (selectedOpenStackFlavorId && enabledOpenStackFlavors.some(item => item.id === selectedOpenStackFlavorId)) return;
    const preferred =
      enabledOpenStackFlavors.find(
        item => item.vcpus === Number(createForm.cpu) && Math.max(1, Math.round(item.ram / 1024)) === Number(createForm.memory),
      ) ?? enabledOpenStackFlavors[0];
    if (!preferred) return;
    setSelectedOpenStackFlavorId(preferred.id);
    setCreateForm(current => ({
      ...current,
      cpu: String(preferred.vcpus),
      memory: String(Math.max(1, Math.round(preferred.ram / 1024))),
    }));
  }, [createForm.cpu, createForm.memory, enabledOpenStackFlavors, isCreateOpen, selectedOpenStackFlavorId, useOpenStackFlavorPicker]);

  useEffect(() => {
    if (!isPageActive || !isCreateOpen || !supportsSingleContainers || createInstanceKind !== 'container' || !session.token) return;
    let live = true;
    void fetchOpenStackContainerImages(apiBaseUrl, session.token)
      .then(res => {
        if (!live) return;
        const items = res.items ?? [];
        setContainerImages(items);
        if (items[0]?.imageReference) {
          setContainerCreateForm(prev => (prev.image ? prev : { ...prev, image: items[0]!.imageReference }));
        }
      })
      .catch(() => undefined);
    return () => { live = false; };
  }, [apiBaseUrl, createInstanceKind, isCreateOpen, isPageActive, session.token, supportsSingleContainers]);

  function openCreateDialog() {
    if (!canProvision) return;
    launchRequestRef.current = null;
    setCreateInstanceKind('vm');
    setCreateForm(buildDefaultDialogState(enabledPlatformImages, workspace?.provider ?? 'alibaba_cloud'));
    setCreateFormError(null);
    setContainerCreateForm(buildDefaultContainerCreateForm(containerImages[0]?.imageReference ?? ''));
    setContainerCreateError(null);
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
    if (!isPageActive || !isCreateOpen || createInstanceKind === 'container' || useOpenStackFlavorPicker || !selectedAssetId || !validSpec) {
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

    const loadAvailability = () => fetchInstanceTypeAvailability(apiBaseUrl, session.token!, cpu, memory, selectedAssetId);
    const availabilityRequest = screenCache
      ? screenCache.load(apiBaseUrl, session.token, `instance-type-availability:${selectedAssetId}:${cpu}:${memory}`, loadAvailability, { force: specAttempt > 0 })
      : loadAvailability();

    availabilityRequest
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
  }, [apiBaseUrl, cpu, createInstanceKind, memory, validSpec, selectedAssetId, imageRegion, isCreateOpen, isPageActive, session.isReady, session.token, specAttempt, useOpenStackFlavorPicker]);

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

      const activeFlavor = useOpenStackFlavorPicker ? selectedOpenStackFlavor : null;
      if (useOpenStackFlavorPicker) {
        if (!activeFlavor) {
          setCreateFormError('请先选择一个可用的 OpenStack 规格（Flavor）。');
          return;
        }
      } else if (!instanceTypeAvailability?.exactAvailable) {
        return;
      }

      if (workspace?.provider === 'tencent_cloud' && instanceTypeAvailability) {
        try { verifiedTencentInstanceTypes(instanceTypeAvailability, cpu, memory); }
        catch (error) { setCreateFormError(error instanceof Error ? error.message : '腾讯云规格校验失败。'); return; }
      }
      const currentProvider = workspace?.provider ?? 'alibaba_cloud';
      const expiryError = currentProvider === 'tencent_cloud' ? cloudExpiryError(createForm.expiresAt, currentProvider) : null;
      const imageError = currentProvider === 'tencent_cloud' ? tencentImageError(selectedPlatformImage) : null;
      const resolvedCpu = activeFlavor ? activeFlavor.vcpus : cpu;
      const resolvedMemory = activeFlavor ? Math.max(1, Math.round(activeFlavor.ram / 1024)) : memory;
      const resolvedDiskSize = createForm.systemDiskSize.trim() ? Number(createForm.systemDiskSize) : undefined;
      const minDisk = currentProvider === 'openstack'
        ? Math.max(10, minimumSystemDiskSize(currentProvider, selectedPlatformImage))
        : minimumSystemDiskSize(currentProvider, selectedPlatformImage);
      if (
        expiryError ||
        imageError ||
        (resolvedDiskSize !== undefined && (!Number.isInteger(resolvedDiskSize) || resolvedDiskSize < minDisk || (currentProvider === 'openstack' && resolvedDiskSize > 2048)))
      ) {
        setCreateFormError(
          expiryError ??
            imageError ??
            (currentProvider === 'openstack' && resolvedDiskSize !== undefined && resolvedDiskSize > 2048
              ? '系统盘大小不能超过 2048 G。'
              : `系统盘至少需要 ${minDisk} G。`),
        );
        return;
      }

      const parsedExtraPorts = isPlatformPortMappingWorkspace
        ? parseExtraMappedPortsInput(createForm.extraMappedPorts)
        : { ports: [] as number[], error: null };
      if (parsedExtraPorts.error) {
        setCreateFormError(parsedExtraPorts.error);
        return;
      }

      const payload: SingleInstanceLaunchInput = {
        name: createForm.name.trim(),
        hostName: createForm.hostName.trim() || undefined,
        platformImageAssetId: selectedPlatformImage.id,
        ...(activeFlavor ? { flavorName: activeFlavor.name || activeFlavor.id } : {}),
        cpu: resolvedCpu,
        memory: resolvedMemory,
        ...(resolvedDiskSize !== undefined ? { systemDiskSize: resolvedDiskSize } : {}),
        expiresAt: new Date(createForm.expiresAt).toISOString(),
        password: createForm.password.trim() || undefined,
        quantity: Number(createForm.quantity),
        ...(parsedExtraPorts.ports.length > 0 ? { extraMappedPorts: parsedExtraPorts.ports } : {}),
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

  async function handleCreateContainerSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session.token || !canProvision || !supportsSingleContainers || containerCreateBusy) return;
    const name = containerCreateForm.name.trim();
    const image = containerCreateForm.image.trim();
    if (!name || !image) {
      setContainerCreateError('请填写容器名称并选择容器镜像。');
      return;
    }
    const portNum = Number.parseInt(containerCreateForm.containerPort, 10);
    const hasValidPort = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535;
    if (containerCreateForm.accessMode !== 'none' && !hasValidPort) {
      setContainerCreateError('请填写有效的容器服务端口（1-65535）。');
      return;
    }
    const nextInstanceId = `ctr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    setContainerCreateBusy(true);
    setContainerCreateError(null);
    setErrorMessage(null);
    try {
      const created = await launchOpenStackSingleContainer(apiBaseUrl, session.token, {
        instanceId: nextInstanceId,
        node: {
          nodeKey: 'single-container',
          name,
          image,
          zoneKey: 'single',
          fixedIp: '172.30.0.10',
          subnetCidr: '172.30.0.0/24',
          ports: hasValidPort ? [{ containerPort: portNum, protocol: 'tcp' }] : [],
          env: parseContainerEnvLines(containerCreateForm.envText),
          cpuLimit: Number(containerCreateForm.cpuLimit) || 1,
          memoryLimitMb: Number(containerCreateForm.memoryLimitMb) || 512,
          storageQuotaGb: Number(containerCreateForm.diskQuotaGb) || 10,
          diskQuotaGb: Number(containerCreateForm.diskQuotaGb) || 10,
          publicAccess:
            containerCreateForm.accessMode === 'none'
              ? { mode: 'none' }
              : {
                  mode: containerCreateForm.accessMode,
                  containerPort: portNum,
                  protocol: 'tcp',
                },
        },
        pullImage: true,
      });
      if (!isCurrentLaunch()) return;
      screenCache?.invalidate(apiBaseUrl, session.token, 'single-instances:');
      setIsCreateOpen(false);
      setContainerCreateForm(buildDefaultContainerCreateForm(containerImages[0]?.imageReference ?? ''));
      const createdLease = created?.lease;
      const isAsyncCreating =
        created?.accepted === true ||
        created?.status === 'creating' ||
        createdLease?.status === 'creating';
      if (listMode === 'history') {
        setListModeWithUrl('active');
      }
      if (createdLease && createdLease.id) {
        setContainerLeases((current) => [
          createdLease,
          ...current.filter((item) => item.id !== createdLease.id && item.instanceId !== createdLease.instanceId),
        ]);
        loadedListModeRef.current = 'active';
        setLoadedListMode('active');
      }
      setInstanceNotice(
        isAsyncCreating
          ? `容器实例“${name}”已提交创建，正在后台准备宿主机与镜像。`
          : `容器实例“${name}”已启动。`,
      );
      try {
        await refreshSingleInstanceRows(session.token, 'active', true);
      } catch (failure: unknown) {
        if (!isCurrentLaunch()) return;
        if (isUnauthorizedError(failure)) {
          session.logout();
          router.replace('/admin/login');
        } else {
          setListErrorMessage(
            isAsyncCreating
              ? '容器创建任务已受理，实例列表刷新失败。请刷新列表，不要重复创建。'
              : '容器已启动，实例列表刷新失败。请刷新列表，不要重复创建。',
          );
        }
      }
    } catch (failure: unknown) {
      if (!isCurrentLaunch()) return;
      if (isUnauthorizedError(failure)) {
        session.logout();
        router.replace('/admin/login');
        return;
      }
      setContainerCreateError(failure instanceof Error ? failure.message : '创建单容器实例失败。');
    } finally {
      if (isCurrentLaunch()) setContainerCreateBusy(false);
    }
  }

  async function handleOpenContainerProxy(lease: OpenStackContainerLease) {
    if (!session.token) return;
    setContainerBusyId(lease.instanceId);
    setErrorMessage(null);
    try {
      const proxySession = await issueOpenStackContainerProxySession(apiBaseUrl, session.token, lease.instanceId);
      const targetUrl = resolveSameOriginContainerProxyUrl(proxySession.proxyPath);
      if (!targetUrl) {
        setErrorMessage('返回的容器访问路径无效，请联系管理员检查配置。');
        return;
      }
      window.open(targetUrl, '_blank', 'noopener,noreferrer');
    } catch (failure: unknown) {
      if (!isCurrentLaunch()) return;
      if (isUnauthorizedError(failure)) {
        session.logout();
        router.replace('/admin/login');
        return;
      }
      setErrorMessage(failure instanceof Error ? failure.message : '建立容器 HTTP 反代会话失败。');
    } finally {
      if (isCurrentLaunch()) setContainerBusyId(null);
    }
  }

  async function handleContainerAction(lease: OpenStackContainerLease, action: 'start' | 'stop' | 'reset' | 'destroy') {
    if (!session.token) return;
    setContainerBusyId(lease.instanceId);
    setErrorMessage(null);
    try {
      await runOpenStackContainerAction(apiBaseUrl, session.token, lease.instanceId, action);
      if (!isCurrentLaunch()) return;
      const labelMap = { start: '已启动', stop: '已停止', reset: '已重置', destroy: '已销毁' };
      setInstanceNotice(`容器实例“${readContainerLeaseName(lease)}”${labelMap[action]}。`);
      if (action === 'destroy') setContainerDestroyTarget(null);
      screenCache?.invalidate(apiBaseUrl, session.token, 'single-instances:');
      await refreshSingleInstanceRows(session.token, listMode, true);
    } catch (failure: unknown) {
      if (!isCurrentLaunch()) return;
      if (isUnauthorizedError(failure)) {
        session.logout();
        router.replace('/admin/login');
        return;
      }
      setErrorMessage(failure instanceof Error ? failure.message : '容器实例操作失败。');
    } finally {
      if (isCurrentLaunch()) setContainerBusyId(null);
    }
  }

  async function handleContainerSnapshotSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session.token || !containerSnapshotTarget || containerSnapshotBusy) return;
    if (!containerSnapshotForm.targetRepo.trim() || !containerSnapshotForm.targetTag.trim()) {
      setContainerSnapshotError('请填写目标镜像仓库与 Tag。');
      return;
    }
    setContainerSnapshotBusy(true);
    setContainerSnapshotError(null);
    try {
      const result = await snapshotOpenStackContainer(apiBaseUrl, session.token, containerSnapshotTarget.instanceId, {
        targetRepo: containerSnapshotForm.targetRepo.trim(),
        targetTag: containerSnapshotForm.targetTag.trim(),
        comment: containerSnapshotForm.comment.trim() || undefined,
        push: containerSnapshotForm.push,
      });
      if (!isCurrentLaunch()) return;
      setInstanceNotice(`容器已保存为新镜像：${result.imageRef}`);
      setContainerSnapshotTarget(null);
    } catch (failure: unknown) {
      if (!isCurrentLaunch()) return;
      if (isUnauthorizedError(failure)) {
        session.logout();
        router.replace('/admin/login');
        return;
      }
      setContainerSnapshotError(failure instanceof Error ? failure.message : '容器快照保存失败。');
    } finally {
      if (isCurrentLaunch()) setContainerSnapshotBusy(false);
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

    if (action === 'open-vnc') {
      setErrorMessage(null);
      setVncTarget({
        instanceId: instance.id,
        name: instance.name?.trim() || instance.id,
        returnFocusId: `single-vnc-${instance.id}`,
      });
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
    const isProxySession = isVncProxySessionEndpoint(path);
    const effectiveBaseUrl = isProxySession ? resolveSameOriginProxyApiBaseUrl(apiBaseUrl) : apiBaseUrl;
    return readJson<T>(await fetch(`${effectiveBaseUrl}${path}`, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
      cache: 'no-store',
      ...(isProxySession ? { credentials: 'include' as const } : {}),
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

    try {
      await triggerSingleInstanceAction(apiBaseUrl, session.token, instance.id, action, {});
      if (!isCurrentLaunch()) { return; }

      screenCache?.invalidate(apiBaseUrl, session.token, 'single-instances:');
      await refreshSingleInstanceRows(session.token, listMode, true);
    } catch (error: unknown) {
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

  const activeContainers = useMemo(
    () => containerLeases.filter((lease) => lease.leaseKind !== 'range_hybrid' && lease.status !== 'released'),
    [containerLeases],
  );
  const historyContainers = useMemo(
    () => containerLeases.filter((lease) => lease.leaseKind !== 'range_hybrid' && lease.status === 'released'),
    [containerLeases],
  );
  const visibleInstances = instanceTypeFilter === 'container'
    ? []
    : (listMode === 'history' ? historyInstances : activeInstances).filter((instance) =>
        normalizedSearchName
          ? [instance.name, teachingContextLabel(instance)].some(value => value?.toLowerCase().includes(normalizedSearchName))
          : true,
      );
  const visibleBatchGroups = instanceTypeFilter === 'container'
    ? []
    : (listMode === 'history' ? historyBatchGroups : activeBatchGroups).filter((group) =>
        !normalizedSearchName || group.batch.name.trim().toLowerCase().includes(normalizedSearchName)
          || group.instances.some(instance => teachingContextLabel(instance).toLowerCase().includes(normalizedSearchName)),
      );
  const visibleContainers = !supportsSingleContainers || instanceTypeFilter === 'vm' || source === 'class'
    ? []
    : (listMode === 'history' ? historyContainers : activeContainers).filter((lease) =>
        !normalizedSearchName
          || [
            readContainerLeaseName(lease),
            readContainerLeaseImage(lease),
            lease.instanceId,
            readContainerLeaseOwner(lease),
          ].some(value => value.toLowerCase().includes(normalizedSearchName)),
      );
  const unifiedRows = useMemo<UnifiedSingleRow[]>(() => {
    const batchItems: UnifiedSingleRow[] = visibleBatchGroups.map((group) => ({
      kind: 'vm-batch',
      id: `batch:${group.batch.id}`,
      createdAtMs: parseTimestampMs(group.batch.createdAt),
      group,
    }));
    const instanceItems: UnifiedSingleRow[] = visibleInstances.map((instance) => ({
      kind: 'vm',
      id: `vm:${instance.id}`,
      createdAtMs: parseTimestampMs(instance.createdAt),
      instance,
    }));
    if (visibleContainers.length === 0) {
      return [...batchItems, ...instanceItems];
    }
    const containerItems: UnifiedSingleRow[] = visibleContainers.map((lease) => ({
      kind: 'container',
      id: `container:${lease.id}`,
      createdAtMs: parseTimestampMs(lease.createdAt),
      lease,
    }));
    return [...batchItems, ...instanceItems, ...containerItems].sort((left, right) => right.createdAtMs - left.createdAtMs);
  }, [visibleBatchGroups, visibleContainers, visibleInstances]);
  const hasCurrentViewSnapshot = loadedListMode === listMode;

  useEffect(() => {
    setListPages((current) => ({
      ...current,
      [listMode]: 1,
    }));
  }, [instanceTypeFilter, listMode, normalizedSearchName]);

  const currentItemsCount = hasCurrentViewSnapshot ? unifiedRows.length : 0;
  const activePagination = getPagination(currentItemsCount, listPages[listMode], pageSize);
  const pagedRows = unifiedRows.slice(activePagination.startIndex, activePagination.endIndex);
  const hasVisibleContent = hasCurrentViewSnapshot && unifiedRows.length > 0;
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
  }, [instanceId, batchGroups, expandedBatchIds, pagedRows]);

  function renderCredentials(instance: RangeInstance) {
    if (!canReadPrivateCredentials(instance)) return <span className="text-muted-foreground">未授权</span>;
    if (!readPrimaryCredential(instance)) return <span className="text-muted-foreground">暂无</span>;
    const isCopied = copiedPasswordInstanceId === instance.id;

    return (
      <div className="flex min-w-0 items-center gap-1">
        <AdminDataTableText
          className="min-w-0 text-muted-foreground"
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
      && supportsExpiryUpdate && (instance.cloudProvider ?? provider) !== 'tencent_cloud' && instance.source !== 'unknown'
      && (instance.source === 'class' || !ownsInstance(instance)) && Boolean(instance.expiresAt);
    const delegatedSchedule = canSetTime && canUseRangePermission(session.profile, 'range.instance.schedule_all', permissionContext);
    const delegatedExpiry = canSetTime && canUseRangePermission(session.profile, 'range.instance.expiry_all', permissionContext);
    const isActionPending = pendingActionInstanceId === instance.id;
    const triggerId = `single-actions-${instance.id}`;

    const isPlatformOrLegacyAdmin =
      session.profile?.isPlatformManager === true ||
      (session.profile?.rbacMode !== 'enforce' && session.isAdmin);
    const isOwnedPrivateSingle =
      ownsInstance(instance) && instance.source !== 'class' && instance.source !== 'unknown';
    const canManagePortMappings =
      canControlInstances &&
      isPlatformPortMappingMode(instance) &&
      instance.status === 'running' &&
      (isPlatformOrLegacyAdmin || isOwnedPrivateSingle);

    if (!canConnect && !canManagePortMappings && !managedReboot && !managedPower && !managedPowerReview && !(canVerifyLifecycle && instance.workspaceLifecycleReview) && !managedRelease && !delegatedSchedule && !delegatedExpiry
      && !actions.length && !(canControlInstances && ownsInstance(instance) && instance.status === 'running')) {
      return null;
    }

    return (
      <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-row-actions">
        {canConnect ? <Button size="sm" id={`host-connect-${instance.id}`} variant="outline" onClick={event => setHostTarget({ id: instance.id, triggerId: event.currentTarget.id })}>连接靶机</Button> : actions.includes('open-vnc') ? <Button id={`single-vnc-${instance.id}`} className="whitespace-nowrap shrink-0" disabled={isActionPending} onClick={() => void handleAction(instance, 'open-vnc')} size="sm" type="button" variant="outline"><Monitor aria-hidden="true" />打开 VNC</Button> : null}
        <InstancePowerMenu apiBaseUrl={apiBaseUrl} token={session.token} scopeKey={`${launchScope}:${session.profile?.role}`}
          target={{ kind: 'single', id: instance.id }} name={instance.name || instance.id} label="更多" sources={[instance]}
          triggerId={triggerId} delegatedSchedule={delegatedSchedule} delegatedExpiry={delegatedExpiry}
          showPowerActions={canControlInstances && ownsInstance(instance) && instance.status === 'running' && (instance.cloudProvider ?? workspace?.provider) !== 'tencent_cloud' && workspace?.capabilities?.powerControl !== false} disabled={isActionPending}
          onChanged={() => { void refreshSingleInstanceRows(readAdminSession()?.token ?? session.token!, listMode, true, true); }}
          destructive={actions.includes('destroy') ? <DropdownMenuItem disabled={isActionPending} variant="destructive" onSelect={() => void handleAction(instance, 'destroy')}><Trash2 aria-hidden="true" />销毁实例</DropdownMenuItem>
            : managedRelease?.canRelease ? <DropdownMenuItem disabled={isActionPending} variant="destructive" onSelect={() => setReleaseTarget({ instance, showReceipt: false, triggerId })}>
              <Trash2 aria-hidden="true" />回收实例
            </DropdownMenuItem> : undefined}>
          {menuActions.length ? menuActions.map(action => <DropdownMenuItem disabled={isActionPending} key={action} onSelect={() => void handleAction(instance, action)}>
            {action === 'pack-image' ? <Package aria-hidden="true" /> : <RotateCw aria-hidden="true" />}{getActionLabel(action, instance.status)}
          </DropdownMenuItem>) : undefined}
          {canManagePortMappings ? (
            <DropdownMenuItem disabled={isActionPending} onSelect={() => setPortMappingTarget(instance)}>
              <Network aria-hidden="true" />管理端口映射
            </DropdownMenuItem>
          ) : null}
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

  function renderHistoryActions(instance: RangeInstance) {
    const triggerId = `single-release-receipt-${instance.id}`;
    const hasCredential = canReadPrivateCredentials(instance) && Boolean(readPrimaryCredential(instance));
    const isCopied = copiedPasswordInstanceId === instance.id;
    return (
      <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-history-actions">
        {hasCredential ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                aria-label="复制密码"
                className={isCopied ? 'bg-primary text-primary-foreground hover:bg-primary/90' : undefined}
                onClick={() => void handleCopyPassword(instance)}
                size="sm"
                type="button"
                variant="outline"
              >
                {isCopied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                {isCopied ? '已复制' : '账号'}
              </Button>
            </TooltipTrigger>
            <TooltipContent className="max-w-sm break-all whitespace-normal" sideOffset={6}>
              <span className="flex flex-col gap-1">
                <span className="font-medium">账号信息（点击复制密码）</span>
                <span>{formatFullCredential(instance)}</span>
              </span>
            </TooltipContent>
          </Tooltip>
        ) : null}
        <Button aria-label={`导出实例 ${instance.name ?? instance.id}`} onClick={() => exportInstances(instance.name ?? instance.id, [instance])}
          size="sm" type="button" variant="outline">导出</Button>
        {canVerifyLifecycle && instance.workspaceLifecycleReview && <Button disabled={pendingActionInstanceId !== null} onClick={() => void verifyManagedJob(instance, 'lifecycle')} size="sm" variant="outline">核验作业来源</Button>}
        {canManageRelease && instance.workspaceRelease?.operation && <Button id={triggerId}
          onClick={() => setReleaseTarget({ instance, showReceipt: true, triggerId })} size="sm" type="button" variant="outline">回收回执</Button>}
      </div>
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
  const overviewContainers = supportsSingleContainers
    ? (listMode === 'active' ? activeContainers : historyContainers)
    : [];
  const countOverview = (
    matchVm: (instance: RangeInstance) => boolean,
    matchContainer: (lease: OpenStackContainerLease) => boolean = () => false,
  ) =>
    hasCurrentViewSnapshot
      ? overviewInstances.filter(matchVm).length + overviewContainers.filter(matchContainer).length
      : null;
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
        <AdminPageHeader title="实例管理"
          action={<>{createInstanceAction}{canReadPackTasks ? <Button type="button" variant="outline" onClick={() => { setPackTaskId(null); setPackTasksSourceId(undefined); setPackTasksOpen(true); }}>镜像导出</Button> : null}</>}
          overview={{ metrics: listMode === 'active' ? [
            { label: '运行中', tone: 'green', value: countOverview(instance => instancePowerStatus(instance) === 'running', lease => lease.status === 'active' || lease.status === 'running') },
            { label: '创建中', tone: 'blue', value: countOverview(instance => ['pending_create', 'creating'].includes(instance.status), lease => lease.status === 'creating' || lease.status === 'pending') },
            { label: '待处理', tone: 'red', value: countOverview(instance => instance.status === 'destroy_failed', lease => lease.status === 'failed' || lease.status === 'error') },
          ] : [
            { label: '已销毁', tone: 'green', value: countOverview(instance => instance.status === 'destroyed', lease => lease.status === 'released') },
            { label: '历史实例', tone: 'blue', value: hasCurrentViewSnapshot ? overviewInstances.length + overviewContainers.length : null },
            { label: '创建失败', tone: 'red', value: countOverview(instance => instance.status === 'create_failed', lease => lease.status === 'failed') },
          ] }} />
        <WorkbenchResourceContext />
        {isPageActive && canReadPackTasks && packTasksOpen ? <PackedImageTasksDialog key={`${session.profile?.id}:${workspace?.id}:${session.token}`} apiBaseUrl={apiBaseUrl} token={session.token} open onOpenChange={setPackTasksOpen} sourceRangeInstanceId={packTasksSourceId} initialTaskId={packTaskId} /> : null}

        <div className="admin-workbench-list mt-4 flex min-h-0 flex-1 flex-col gap-4">
            <AdminListToolbar
              listTitle="实例清单"
              activeView={listMode}
              onSearchChange={setSearchName}
              onViewChange={(nextView) => {
                setListModeWithUrl(nextView === 'history' ? 'history' : 'active');
              }}
              searchControls={<>
                {onOwnerChange && !creator ? <InstanceOwnerSelect owner={owner} onChange={onOwnerChange} /> : null}
                <InstanceSourceSelect source={source} onChange={onSourceChange} />
                {supportsSingleContainers ? (
                  <AdminSelectField
                    ariaLabel="实例类型"
                    value={instanceTypeFilter}
                    options={[
                      { value: 'all', label: '全部类型' },
                      { value: 'vm', label: 'VM' },
                      { value: 'container', label: '容器' },
                    ]}
                    onValueChange={(nextValue) => setInstanceTypeFilter((nextValue as InstanceTypeFilter) || 'all')}
                  />
                ) : null}
              </>}
              searchLabel="筛选实例名"
              searchPlaceholder={source === 'class' ? '搜索实例、班级、学员或任务' : supportsSingleContainers ? '搜索实例名或镜像' : '搜索实例名'}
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
                <div className="w-full min-w-0" data-instance-table={listMode === 'history' ? 'single-history' : 'single-active'} data-list-mode={listMode}><AdminDataTable rangeDirectory disableColumnCollapse
                  columns={tableColumns}
                  contentVersion={tableContentVersions[listMode]}
                  isRefreshing={isBootstrapLoading || (isRefreshing && hasCurrentViewSnapshot)}
                  label={tableLabel}
                >
                  {(columns, visibleColumns) => {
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

                    const history = listMode === 'history';
                    const hasBatchRows = pagedRows.some((row) => row.kind === 'vm-batch' || row.kind === 'container');
                    const vmTypeBadge = <Badge variant="outline" className="font-normal whitespace-nowrap! shrink-0">VM</Badge>;
                    const containerTypeBadge = <Badge variant="secondary" className="font-normal whitespace-nowrap! shrink-0">容器</Badge>;
                    const renderImageSpec = (label: string, fullLabel?: string) => {
                      const title = fullLabel ?? (label === '暂无' ? undefined : label);
                      return (
                        <AdminDataTableText title={title} tooltipContent={title}>{label}</AdminDataTableText>
                      );
                    };
                    const renderContainerStatusBadge = (lease: OpenStackContainerLease) => {
                      const meta = resolveContainerStatusMeta(lease);
                      const isFailed = lease.status === 'failed' || lease.status === 'error';
                      const failureReason = isFailed ? readContainerLeaseError(lease) : null;
                      const badge = meta.status === 'stopped'
                        ? <Badge aria-label={`状态：${meta.label}`} data-status="stopped" variant={meta.variant}>{meta.label}</Badge>
                        : <StatusBadge status={meta.status} />;
                      if (!failureReason) return badge;
                      return (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <span className="inline-flex">{badge}</span>
                          </TooltipTrigger>
                          <TooltipContent className="max-w-sm break-words whitespace-normal" sideOffset={6}>
                            {failureReason}
                          </TooltipContent>
                        </Tooltip>
                      );
                    };
                    const renderContainerCountStatusBadge = (lease: OpenStackContainerLease, count: number) => {
                      const meta = resolveContainerStatusMeta(lease);
                      const isFailed = lease.status === 'failed' || lease.status === 'error';
                      const failureReason = isFailed ? readContainerLeaseError(lease) : null;
                      return (
                        <StatusCountBadges
                          entries={[{ ...meta, count }]}
                          tooltipByStatus={failureReason ? { [meta.status]: failureReason } : undefined}
                        />
                      );
                    };
                    const renderContainerAccess = (lease: OpenStackContainerLease) => {
                      const access = lease.externalAccess;
                      if (access?.mode === 'http_proxy') {
                        const port = access.containerPort ?? 80;
                        return <AdminDataTableText tooltipContent={`HTTP 反代 · 端口 ${port}`}>HTTP 反代 :{port}</AdminDataTableText>;
                      }
                      if (access?.mode === 'tcp_port_forward') {
                        if (isPlatformPortMappingMode(lease)) {
                          const emptyText = lease.status === 'released' ? '—' : '映射分配中';
                          return <PlatformMappedEntryCell entries={lease.platformPortMappings} emptyText={emptyText} />;
                        }
                        const endpoint = `${access.hostFloatingIp || 'TCP'}:${access.externalPort ?? access.containerPort}`;
                        return <AdminDataTableText className="font-mono" tooltipContent={endpoint}>{endpoint}</AdminDataTableText>;
                      }
                      if (access?.mode === 'reserved_port_floating_ip' && access.hostFloatingIp) {
                        if (isPlatformPortMappingMode(lease)) {
                          return <PlatformMappedEntryCell entries={lease.platformPortMappings} emptyText="—" />;
                        }
                        return <AdminDataTableText className="font-mono">{access.hostFloatingIp}</AdminDataTableText>;
                      }
                      return '—';
                    };
                    const renderContainerMemberAccess = (lease: OpenStackContainerLease) => {
                      const access = lease.externalAccess;
                      if (access?.mode === 'http_proxy') {
                        const port = access.containerPort ?? 80;
                        const proxyPath = access.pathPrefix?.trim() || `/container-proxy/${lease.instanceId}/`;
                        const fullAccess = `HTTP 反代 :${port} · ${proxyPath}`;
                        return (
                          <div className={styles.containerMemberStack}>
                            <AdminDataTableText tooltipContent={fullAccess}>HTTP 反代 :{port}</AdminDataTableText>
                            <span className={styles.containerMemberMeta} title={proxyPath}>{proxyPath}</span>
                          </div>
                        );
                      }
                      if (access?.mode === 'tcp_port_forward') {
                        if (isPlatformPortMappingMode(lease)) {
                          const emptyText = lease.status === 'released' ? '—' : '映射分配中';
                          return (
                            <div className={styles.containerMemberStack}>
                              <PlatformMappedEntryCell entries={lease.platformPortMappings} showAll emptyText={emptyText} />
                              {access.containerPort ? (
                                <span className={styles.containerMemberMeta}>容器端口 :{access.containerPort}</span>
                              ) : null}
                            </div>
                          );
                        }
                        const endpoint = `${access.hostFloatingIp || 'TCP'}:${access.externalPort ?? access.containerPort}`;
                        const detail = access.containerPort && access.externalPort && access.externalPort !== access.containerPort
                          ? `TCP ${endpoint} → :${access.containerPort}`
                          : `TCP ${endpoint}`;
                        return <AdminDataTableText className="font-mono" tooltipContent={detail}>{detail}</AdminDataTableText>;
                      }
                      if (access?.mode === 'reserved_port_floating_ip') {
                        if (isPlatformPortMappingMode(lease)) {
                          return <PlatformMappedEntryCell entries={lease.platformPortMappings} showAll emptyText="—" />;
                        }
                        const endpoint = access.hostFloatingIp
                          ? `${access.hostFloatingIp}${access.containerPort ? `:${access.containerPort}` : ''}`
                          : '浮动 IP 待分配';
                        return <AdminDataTableText className="font-mono" tooltipContent={endpoint}>{endpoint}</AdminDataTableText>;
                      }
                      return <AdminDataTableText className="text-muted-foreground">仅内网隔离</AdminDataTableText>;
                    };
                    const renderContainerMemberActions = (lease: OpenStackContainerLease) => {
                      if (history) {
                        return <span className="text-muted-foreground">—</span>;
                      }
                      if (workspace?.isReadOnly) {
                        return null;
                      }
                      const name = readContainerLeaseName(lease);
                      const isHttpProxy = lease.externalAccess?.mode === 'http_proxy';
                      const isRunning = lease.status === 'active' || lease.status === 'running';
                      const isStopped = lease.status === 'stopped';
                      const isFailed = lease.status === 'failed' || lease.status === 'error';
                      const isBusy = containerBusyId === lease.instanceId;
                      if (isRunning && canControlInstances) {
                        return (
                          <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-row-actions">
                            <Button
                              className="whitespace-nowrap shrink-0"
                              disabled={isBusy}
                              onClick={() => setContainerTerminalTarget({ instanceId: lease.instanceId, label: name })}
                              size="sm"
                              type="button"
                              variant="outline"
                            >
                              <Terminal aria-hidden="true" />打开终端
                            </Button>
                          </div>
                        );
                      }
                      if (isRunning && isHttpProxy) {
                        return (
                          <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-row-actions">
                            <Button
                              className="whitespace-nowrap shrink-0"
                              disabled={isBusy}
                              onClick={() => void handleOpenContainerProxy(lease)}
                              size="sm"
                              type="button"
                              variant="outline"
                            >
                              <ExternalLink aria-hidden="true" />访问服务
                            </Button>
                          </div>
                        );
                      }
                      if (isStopped && canControlInstances) {
                        return (
                          <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-row-actions">
                            <Button
                              className="whitespace-nowrap shrink-0"
                              disabled={isBusy}
                              onClick={() => void handleContainerAction(lease, 'start')}
                              size="sm"
                              type="button"
                              variant="outline"
                            >
                              <Play aria-hidden="true" />启动
                            </Button>
                          </div>
                        );
                      }
                      if (isFailed && canDestroyInstances) {
                        return (
                          <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-row-actions">
                            <Button
                              className="whitespace-nowrap shrink-0 text-destructive hover:text-destructive"
                              disabled={isBusy}
                              onClick={() => setContainerDestroyTarget(lease)}
                              size="sm"
                              type="button"
                              variant="outline"
                            >
                              <Trash2 aria-hidden="true" />销毁容器
                            </Button>
                          </div>
                        );
                      }
                      return <span className="text-muted-foreground">—</span>;
                    };
                    const renderContainerActions = (lease: OpenStackContainerLease) => {
                      if (history) {
                        return <span className="text-muted-foreground">—</span>;
                      }
                      if (workspace?.isReadOnly) {
                        return null;
                      }
                      const name = readContainerLeaseName(lease);
                      const isHttpProxy = lease.externalAccess?.mode === 'http_proxy';
                      const isRunning = lease.status === 'active' || lease.status === 'running';
                      const isCreating = lease.status === 'creating' || lease.status === 'pending';
                      const isFailed = lease.status === 'failed' || lease.status === 'error';
                      const isBusy = containerBusyId === lease.instanceId;
                      if (isFailed) {
                        if (!canDestroyInstances) return null;
                        return (
                          <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-row-actions">
                            <Button
                              className="whitespace-nowrap shrink-0 text-destructive hover:text-destructive"
                              disabled={isBusy}
                              onClick={() => setContainerDestroyTarget(lease)}
                              size="sm"
                              type="button"
                              variant="outline"
                            >
                              <Trash2 aria-hidden="true" />销毁容器
                            </Button>
                          </div>
                        );
                      }
                      if (isCreating) {
                        if (!canDestroyInstances) return null;
                        return (
                          <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-row-actions">
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button aria-label={`更多操作 ${name}`} disabled={isBusy} size="sm" type="button" variant="outline">
                                  更多<ChevronDown aria-hidden="true" className="size-3" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem variant="destructive" onSelect={() => setContainerDestroyTarget(lease)}>
                                  <Trash2 aria-hidden="true" />销毁容器
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>
                        );
                      }
                      if (!isHttpProxy && !canControlInstances && !canDestroyInstances) {
                        return null;
                      }
                      return (
                        <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-row-actions">
                          {isHttpProxy && isRunning ? (
                            <Button
                              className="whitespace-nowrap shrink-0"
                              disabled={isBusy}
                              onClick={() => void handleOpenContainerProxy(lease)}
                              size="sm"
                              type="button"
                              variant="outline"
                            >
                              <ExternalLink aria-hidden="true" />访问服务
                            </Button>
                          ) : canControlInstances && isRunning ? (
                            <Button
                              className="whitespace-nowrap shrink-0"
                              disabled={isBusy}
                              onClick={() => setContainerTerminalTarget({ instanceId: lease.instanceId, label: name })}
                              size="sm"
                              type="button"
                              variant="outline"
                            >
                              <Terminal aria-hidden="true" />终端
                            </Button>
                          ) : null}
                          {canControlInstances || canDestroyInstances ? (
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button aria-label={`更多操作 ${name}`} disabled={isBusy} size="sm" type="button" variant="outline">
                                  更多<ChevronDown aria-hidden="true" className="size-3" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                {isHttpProxy && canControlInstances && isRunning ? (
                                  <DropdownMenuItem onSelect={() => setContainerTerminalTarget({ instanceId: lease.instanceId, label: name })}>
                                    <Terminal aria-hidden="true" />终端
                                  </DropdownMenuItem>
                                ) : null}
                                {canControlInstances && !isRunning ? (
                                  <DropdownMenuItem onSelect={() => void handleContainerAction(lease, 'start')}>
                                    <Play aria-hidden="true" />启动
                                  </DropdownMenuItem>
                                ) : null}
                                {canControlInstances && isRunning ? (
                                  <DropdownMenuItem onSelect={() => void handleContainerAction(lease, 'stop')}>
                                    <Power aria-hidden="true" />停止
                                  </DropdownMenuItem>
                                ) : null}
                                {canControlInstances ? (
                                  <DropdownMenuItem onSelect={() => void handleContainerAction(lease, 'reset')}>
                                    <RotateCw aria-hidden="true" />重置容器
                                  </DropdownMenuItem>
                                ) : null}
                                {canControlInstances ? (
                                  <DropdownMenuItem
                                    onSelect={() => {
                                      setContainerSnapshotTarget(lease);
                                      setContainerSnapshotError(null);
                                      setContainerSnapshotForm({
                                        targetRepo: `custom/${sanitizeContainerSnapshotRepoSlug(name)}`,
                                        targetTag: 'v1',
                                        comment: '',
                                        push: true,
                                      });
                                    }}
                                  >
                                    <Camera aria-hidden="true" />保存新容器镜像
                                  </DropdownMenuItem>
                                ) : null}
                                {canDestroyInstances ? (
                                  <>
                                    {canControlInstances ? <DropdownMenuSeparator /> : null}
                                    <DropdownMenuItem variant="destructive" onSelect={() => setContainerDestroyTarget(lease)}>
                                      <Trash2 aria-hidden="true" />销毁容器
                                    </DropdownMenuItem>
                                  </>
                                ) : null}
                              </DropdownMenuContent>
                            </DropdownMenu>
                          ) : null}
                        </div>
                      );
                    };
                    const renderContainerMemberRow = (lease: OpenStackContainerLease) => {
                      const name = readContainerLeaseName(lease);
                      const fullImage = readContainerLeaseImage(lease);
                      const displayImage = fullImage !== '—' ? (stripRegistryHostPrefix(fullImage) || fullImage) : '—';
                      const quota = readContainerLeaseQuota(lease);
                      const specSummary = `${quota.cpu}C / ${quota.memoryMb}MB / ${quota.storageGb}G`;
                      const createdText = formatDateTime(lease.createdAt);
                      const compactCreated = formatCompactMinute(lease.createdAt) ?? createdText;
                      const endedAt = lease.releasedAt ?? lease.updatedAt ?? null;
                      const hostLabel = lease.hostKey && lease.hostKey !== 'pending' ? lease.hostKey : '宿主机分配中';
                      const hostSummary = lease.hostKey && lease.hostKey !== 'pending' ? `宿主机 ${lease.hostKey}` : '宿主机分配中';
                      return (
                        <InstanceListRow
                          key={`container:${lease.id}:member`}
                          name={lease.instanceId}
                          columns={columns}
                          visibleColumns={visibleColumns}
                          indented
                          data-row-kind="member"
                          data-container-member-of={lease.id}
                          summaryColumn={history ? 'time-range' : 'expires-at'}
                          inlineColumns={history ? ['public-ip', 'duration'] : ['public-ip', 'credentials', 'expires-at']}
                          fields={{
                            name: (
                              <div className={styles.rangeNamePrimary}>
                                <AdminDataTableText className="font-semibold" tooltipContent={`${name} (${lease.instanceId})`}>
                                  {lease.instanceId}
                                </AdminDataTableText>
                              </div>
                            ),
                            type: containerTypeBadge,
                            image: (
                              <div className={styles.containerMemberStack}>
                                <AdminDataTableText
                                  title={fullImage === '—' ? undefined : fullImage}
                                  tooltipContent={fullImage === '—' ? undefined : `${fullImage} · ${specSummary}`}
                                >
                                  {displayImage}
                                </AdminDataTableText>
                                <span className={styles.containerMemberMeta} title={specSummary}>
                                  {specSummary}
                                </span>
                              </div>
                            ),
                            'public-ip': renderContainerMemberAccess(lease),
                            credentials: !history && (
                              <AdminDataTableText className="text-muted-foreground" tooltipContent={`宿主机：${hostLabel}`}>
                                {hostSummary}
                              </AdminDataTableText>
                            ),
                            'expires-at': (
                              <AdminDataTableText className="text-muted-foreground" tooltipContent={`创建时间：${createdText}`}>
                                创建 {compactCreated}
                              </AdminDataTableText>
                            ),
                            'time-range': <CompactTimeRange startAt={lease.createdAt} endAt={endedAt} />,
                            duration: formatDuration(lease.createdAt, endedAt),
                            'created-by': readContainerLeaseOwner(lease),
                            status: <div className={styles.rangeStatusCell}>{renderContainerStatusBadge(lease)}</div>,
                            actions: renderContainerMemberActions(lease),
                          }}
                        />
                      );
                    };
                    const renderContainerRow = (lease: OpenStackContainerLease) => {
                      const isExpanded = expandedContainerIds.includes(lease.id);
                      const name = readContainerLeaseName(lease);
                      const containerCount = Math.max(1, lease.containerCount ?? 1);
                      const fullImage = readContainerLeaseImage(lease);
                      const displayImage = fullImage !== '—' ? (stripRegistryHostPrefix(fullImage) || fullImage) : '—';
                      const quota = readContainerLeaseQuota(lease);
                      const specSummary = `${quota.cpu}C / ${quota.memoryMb}MB / ${quota.storageGb}G`;
                      const imageSpecLabel = displayImage !== '—' ? `${displayImage} · ${specSummary}` : specSummary;
                      const imageSpecFullTitle = fullImage !== '—' ? `${fullImage} · ${specSummary}` : specSummary;
                      const createdText = formatDateTime(lease.createdAt);
                      const endedAt = lease.releasedAt ?? lease.updatedAt ?? null;
                      const isFailed = lease.status === 'failed' || lease.status === 'error';
                      const failureReason = isFailed ? readContainerLeaseError(lease) : null;
                      return (
                        <React.Fragment key={`container:${lease.id}`}>
                          <InstanceListRow
                            name={name}
                            columns={columns}
                            visibleColumns={visibleColumns}
                            hasRowExpansion
                            data-expanded={isExpanded || undefined}
                            data-row-kind="container"
                            data-home-instance-id={lease.instanceId}
                            data-state={lease.instanceId === instanceId || lease.id === instanceId ? 'selected' : undefined}
                            summaryColumn={history ? 'time-range' : 'expires-at'}
                            inlineColumns={history ? ['duration', 'created-by'] : ['created-by']}
                            fields={{
                              name: (
                                <>
                                  <div className={styles.rangeNamePrimary}>
                                    <Button
                                      aria-expanded={isExpanded}
                                      aria-label={`${isExpanded ? '收起' : '展开'}容器 ${name}`}
                                      className={styles.batchExpandButton}
                                      onClick={() =>
                                        setExpandedContainerIds((current) =>
                                          current.includes(lease.id)
                                            ? current.filter((id) => id !== lease.id)
                                            : [...current, lease.id],
                                        )
                                      }
                                      size="icon-xs"
                                      type="button"
                                      variant="ghost"
                                    >
                                      {isExpanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
                                    </Button>
                                    <AdminDataTableText asChild className="font-semibold"><strong title={name}>{name}</strong></AdminDataTableText>
                                    <BatchCountTag count={containerCount} total={containerCount} unit="个" />
                                  </div>
                                  {failureReason ? (
                                    <p className={styles.containerFailureReason} title={failureReason}>
                                      {failureReason}
                                    </p>
                                  ) : null}
                                </>
                              ),
                              type: containerTypeBadge,
                              image: renderImageSpec(imageSpecLabel, imageSpecFullTitle),
                              'public-ip': renderContainerAccess(lease),
                              credentials: !history && <span className="text-muted-foreground">—</span>,
                              'expires-at': <AdminDataTableText className="text-muted-foreground" tooltipContent={`创建时间：${createdText}`}>—</AdminDataTableText>,
                              'time-range': <CompactTimeRange startAt={lease.createdAt} endAt={endedAt} />,
                              duration: formatDuration(lease.createdAt, endedAt),
                              'created-by': readContainerLeaseOwner(lease),
                              status: <div className={styles.rangeStatusCell}>{renderContainerCountStatusBadge(lease, containerCount)}</div>,
                              actions: renderContainerActions(lease),
                            }}
                          />
                          {isExpanded ? renderContainerMemberRow(lease) : null}
                        </React.Fragment>
                      );
                    };
                    const renderRow = (instance: RangeInstance, indented = false) => {
                      const name = instance.name?.trim() || instance.id;
                      const { startedAt, endedAt } = getHistoryLifecycleTimestamps(instance);
                      const actions = history ? [] : getAvailableActions(instance.status).filter(action => canUseInstanceAction(instance, action));
                      return <InstanceListRow key={instance.id} name={name} columns={columns} visibleColumns={visibleColumns}
                        indented={indented}
                        data-row-kind={indented ? 'member' : undefined} data-state={instance.id === instanceId ? 'selected' : undefined}
                        data-home-instance-id={instance.id} tabIndex={instance.id === instanceId ? -1 : undefined}
                        summaryColumn={history ? 'time-range' : 'expires-at'}
                        inlineColumns={history
                          ? (indented ? ['public-ip', 'duration'] : ['duration', 'created-by'])
                          : (indented ? ['public-ip', 'credentials', 'expires-at'] : ['created-by'])}
                        fields={{
                          name: <>
                            <div className={styles.rangeNamePrimary}>
                              {!indented && hasBatchRows ? <span aria-hidden="true" className={styles.expandSpacer} /> : null}
                              {!history && canConnectClassHost(instance) ? <button id={`host-name-${instance.id}`} type="button" className="block min-w-0 max-w-full truncate text-left font-semibold admin-list-link"
                                title={`连接靶机 · ${name}`} aria-label={`连接靶机 ${name}`} onClick={event => setHostTarget({ id: instance.id, triggerId: event.currentTarget.id })}>{name}</button>
                                : <AdminDataTableText className="font-semibold">{name}</AdminDataTableText>}
                            </div>
                            <InstanceTeachingContext instance={instance} />
                          </>,
                          type: vmTypeBadge,
                          status: <div className={styles.rangeStatusCell}><InstancePowerBadge instance={instance} /></div>,
                          image: renderImageSpec(getInstanceImageSpecLabel(instance)),
                          'public-ip': renderVmPublicIp(instance, indented, history),
                          'created-by': instance.createdBy?.trim() || '未记录',
                          'time-range': <CompactTimeRange startAt={startedAt} endAt={endedAt} canReadEnd={canReadJobs} unavailableNode={historyJobUnavailable} />,
                          duration: canReadJobs ? formatDuration(startedAt, endedAt) : historyJobUnavailable,
                          'expires-at': formatDateTime(instance.expiresAt),
                          credentials: !history && renderCredentials(instance),
                          actions: history ? renderHistoryActions(instance) : renderInstanceActions(instance, actions),
                        }} />;
                    };
                    const renderBatchGroup = (group: SingleInstanceBatchGroup) => {
                      const isExpanded = expandedBatchIds.includes(group.batch.id);
                      const memberExpiries = [...new Set(group.instances.map(instance => instance.expiresAt ?? null))];
                      const batchExpiryLabel = memberExpiries.length === 1 ? formatDateTime(memberExpiries[0]) : '分实例回收';
                      const batchEndedAt = getBatchHistoryEndedAt(group) ?? group.batch.expiresAt;

                      return (
                        <React.Fragment key={group.batch.id}>
                          <InstanceListRow data-expanded={isExpanded || undefined} data-row-kind="batch"
                            name={group.batch.name} hasRowExpansion columns={columns} visibleColumns={visibleColumns}
                            summaryColumn={history ? 'time-range' : 'expires-at'}
                            inlineColumns={history ? ['duration', 'created-by'] : ['created-by']}
                            fields={{
                              name: <div className={styles.rangeNamePrimary}>
                                <Button
                                  aria-expanded={isExpanded}
                                  aria-label={`${isExpanded ? '收起' : '展开'}批次 ${group.batch.name}`}
                                  className={styles.batchExpandButton}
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
                                <AdminDataTableText asChild className="font-semibold"><strong title={group.batch.name}>{group.batch.name}</strong></AdminDataTableText>
                                <BatchCountTag count={group.instances.length} total={group.batch.quantity} unit="台" />
                              </div>,
                              type: vmTypeBadge,
                              image: renderImageSpec(getBatchImageSpecLabel(group)),
                              status: <div className={styles.rangeStatusCell}><BatchStatusBadges instances={group.instances} /></div>,
                              'public-ip': renderBatchPublicIp(group),
                              'time-range': <CompactTimeRange startAt={group.batch.createdAt} endAt={batchEndedAt} canReadEnd={canReadJobs} unavailableNode={historyJobUnavailable} />,
                              duration: canReadJobs ? formatDuration(group.batch.createdAt, batchEndedAt) : historyJobUnavailable,
                              'created-by': group.batch.createdBy?.trim() || '未记录',
                              credentials: <span className="text-muted-foreground">批次内实例</span>,
                              'expires-at': batchExpiryLabel,
                              actions: history ? <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-history-actions">
                                    <Button aria-label={`导出批次 ${group.batch.name}`} onClick={() => exportInstances(group.batch.name, group.instances)}
                                      size="sm" type="button" variant="outline">导出</Button>
                                  </div> :
                                  <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-batch-actions">
                                    <Button onClick={() => exportInstances(group.batch.name, group.instances)} size="sm" type="button" variant="outline">
                                      导出
                                    </Button>
                                    {group.instances.every(ownsInstance) && (canControlInstances || canDestroyInstances) ? <InstancePowerMenu apiBaseUrl={apiBaseUrl} token={session.token} scopeKey={`${launchScope}:${session.profile?.role}`} target={{ kind: 'single_batch', id: group.batch.id }} name={group.batch.name || group.batch.id}
                                      label="更多" sources={group.instances} showPowerActions={canControlInstances && group.instances.every(ownsInstance) && supportsPowerControl} disabled={workspace?.isReadOnly}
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
                            }} />
                          {isExpanded && group.instances.map(instance => renderRow(instance, true))}
                        </React.Fragment>
                      );
                    };
                    const listRows = (
                      <>
                        {pagedRows.map((row) =>
                          row.kind === 'vm-batch'
                            ? renderBatchGroup(row.group)
                            : row.kind === 'container'
                              ? renderContainerRow(row.lease)
                              : renderRow(row.instance),
                        )}
                      </>
                    );
                    return (
                      <>
                        {retainedSnapshotError}
                        {listRows}
                      </>
                    );
                  }}
                </AdminDataTable></div>
              </AdminPaginatedList>
            </AdminListToolbar>
        </div>
      </section>

        {isPageActive && canProvision && isCreateOpen ? (
        <SingleInstanceDialog open
          size="wide"
          footer={
            supportsSingleContainers && createInstanceKind === 'container' ? (
              <>
                <Button disabled={containerCreateBusy} type="button" variant="outline" onClick={() => setIsCreateOpen(false)}>
                  取消
                </Button>
                <Button disabled={!canProvision || containerCreateBusy} form="create-single-container-form" type="submit">
                  {containerCreateBusy ? '正在提交…' : '确认启动容器'}
                </Button>
              </>
            ) : (
              <>
                <Button disabled={isSubmitting} type="button" variant="outline" onClick={() => setIsCreateOpen(false)}>
                  取消
                </Button>
                <Button
                  disabled={
                    !canProvision ||
                    isSubmitting ||
                    (!canReplayLaunch &&
                      (!enabledPlatformImages.length ||
                        (useOpenStackFlavorPicker ? !selectedOpenStackFlavor : !instanceTypeAvailability?.exactAvailable)))
                  }
                  form="single-instance-create-form"
                  formNoValidate={canReplayLaunch}
                  type="submit"
                >
                  {canReplayLaunch && !isSubmitting ? '查询原请求' : '确认创建'}
                </Button>
              </>
            )
          }
          pending={supportsSingleContainers && createInstanceKind === 'container' ? containerCreateBusy : isSubmitting}
          title="创建实例"
          onClose={() => {
            if (!isSubmitting && !containerCreateBusy) setIsCreateOpen(false);
          }}
        >
          {supportsSingleContainers ? (
            <div className="mb-3 flex items-center gap-2 border-b pb-3" role="tablist" aria-label="实例类型">
              <Button
                type="button"
                role="tab"
                size="sm"
                aria-selected={createInstanceKind === 'vm'}
                variant={createInstanceKind === 'vm' ? 'default' : 'outline'}
                disabled={isSubmitting || containerCreateBusy}
                onClick={() => setCreateInstanceKind('vm')}
              >
                虚拟机 (VM)
              </Button>
              <Button
                type="button"
                role="tab"
                size="sm"
                aria-selected={createInstanceKind === 'container'}
                variant={createInstanceKind === 'container' ? 'default' : 'outline'}
                disabled={isSubmitting || containerCreateBusy}
                onClick={() => setCreateInstanceKind('container')}
              >
                容器
              </Button>
            </div>
          ) : null}
          {supportsSingleContainers && createInstanceKind === 'container' ? (
            <form id="create-single-container-form" className="grid gap-3 sm:grid-cols-2" aria-label="创建容器实例表单" aria-busy={containerCreateBusy} onSubmit={(event) => void handleCreateContainerSubmit(event)}>
              <div className="grid gap-1.5 sm:col-span-2">
                <Label htmlFor="ctr-name">容器实例名称</Label>
                <Input
                  autoFocus
                  id="ctr-name"
                  required
                  disabled={containerCreateBusy}
                  placeholder="例如：DVWA Web 实操容器"
                  value={containerCreateForm.name}
                  onChange={(event) => setContainerCreateForm((prev) => ({ ...prev, name: event.target.value }))}
                />
              </div>
              <div className="grid gap-1.5 sm:col-span-2">
                <Label htmlFor="ctr-image">容器镜像</Label>
                {containerImages.length > 0 ? (
                  <AdminSelectField
                    id="ctr-image"
                    ariaLabel="容器镜像"
                    disabled={containerCreateBusy}
                    emptyOptionLabel="请选择容器镜像"
                    value={containerCreateForm.image}
                    options={buildContainerImageSelectOptions(containerImages)}
                    onValueChange={(value) => setContainerCreateForm((prev) => ({ ...prev, image: value }))}
                  />
                ) : (
                  <Input
                    id="ctr-image"
                    required
                    disabled={containerCreateBusy}
                    placeholder="例如：registry.internal:5000/labs/dvwa:latest"
                    value={containerCreateForm.image}
                    onChange={(event) => setContainerCreateForm((prev) => ({ ...prev, image: event.target.value }))}
                  />
                )}
              </div>
              <div className="grid min-w-0 gap-1.5">
                <Label htmlFor="ctr-access-mode">暴露方式</Label>
                <AdminSelectField
                  id="ctr-access-mode"
                  ariaLabel="暴露方式"
                  disabled={containerCreateBusy}
                  value={containerCreateForm.accessMode}
                  options={[
                    { label: 'HTTP 鉴权反代', value: 'http_proxy' },
                    { label: '纯 TCP 端口转发', value: 'tcp_port_forward' },
                    { label: '仅内网隔离', value: 'none' },
                  ]}
                  onValueChange={(value) =>
                    setContainerCreateForm((prev) => ({
                      ...prev,
                      accessMode: value as 'http_proxy' | 'tcp_port_forward' | 'none',
                    }))
                  }
                />
              </div>
              <div className="grid min-w-0 gap-1.5">
                <Label htmlFor="ctr-port">容器服务端口</Label>
                <Input
                  id="ctr-port"
                  type="number"
                  min="1"
                  max="65535"
                  disabled={containerCreateBusy || containerCreateForm.accessMode === 'none'}
                  value={containerCreateForm.containerPort}
                  onChange={(event) => setContainerCreateForm((prev) => ({ ...prev, containerPort: event.target.value }))}
                />
              </div>
              <div className="grid gap-3 sm:col-span-2 sm:grid-cols-3">
                <div className="grid min-w-0 gap-1.5">
                  <Label htmlFor="ctr-cpu">CPU 配额（核）</Label>
                  <Input
                    id="ctr-cpu"
                    type="number"
                    min="0.25"
                    step="0.25"
                    disabled={containerCreateBusy}
                    value={containerCreateForm.cpuLimit}
                    onChange={(event) => setContainerCreateForm((prev) => ({ ...prev, cpuLimit: event.target.value }))}
                  />
                </div>
                <div className="grid min-w-0 gap-1.5">
                  <Label htmlFor="ctr-mem">内存配额（MiB）</Label>
                  <Input
                    id="ctr-mem"
                    type="number"
                    min="64"
                    step="64"
                    disabled={containerCreateBusy}
                    value={containerCreateForm.memoryLimitMb}
                    onChange={(event) => setContainerCreateForm((prev) => ({ ...prev, memoryLimitMb: event.target.value }))}
                  />
                </div>
                <div className="grid min-w-0 gap-1.5">
                  <Label htmlFor="ctr-disk">磁盘配额（GiB）</Label>
                  <Input
                    id="ctr-disk"
                    type="number"
                    min="1"
                    max="200"
                    disabled={containerCreateBusy}
                    value={containerCreateForm.diskQuotaGb}
                    onChange={(event) => setContainerCreateForm((prev) => ({ ...prev, diskQuotaGb: event.target.value }))}
                  />
                </div>
              </div>
              <div className="grid gap-1.5 sm:col-span-2">
                <Label htmlFor="ctr-env">环境变量（每行 KEY=VALUE，可选）</Label>
                <Textarea
                  id="ctr-env"
                  rows={3}
                  disabled={containerCreateBusy}
                  className="font-mono text-xs"
                  placeholder={'FLAG=flag{demo}\nAPP_ENV=training'}
                  value={containerCreateForm.envText}
                  onChange={(event) => setContainerCreateForm((prev) => ({ ...prev, envText: event.target.value }))}
                />
              </div>
              {containerCreateError ? <AdminNotice tone="error" className="sm:col-span-2">{containerCreateError}</AdminNotice> : null}
            </form>
          ) : (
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
            {useOpenStackFlavorPicker ? (
              <>
                <AdminFormField
                  className="sm:col-span-3"
                  label="OpenStack 规格（Flavor）"
                  htmlFor="single-instance-openstack-flavor"
                  required
                >
                  <AdminSelectField
                    id="single-instance-openstack-flavor"
                    ariaLabel="OpenStack 规格"
                    value={selectedOpenStackFlavor?.id ?? ''}
                    options={enabledOpenStackFlavors.map(flavor => ({
                      label: `${flavor.name} · ${flavor.vcpus} vCPU / ${Math.max(1, Math.round((Number.isFinite(flavor.ram) ? flavor.ram : 1024) / 1024))} GiB`,
                      value: flavor.id,
                    }))}
                    onValueChange={flavorId => {
                      setSelectedOpenStackFlavorId(flavorId);
                      setCreateFormError(null);
                      const found = enabledOpenStackFlavors.find(item => item.id === flavorId);
                      if (found) {
                        setCreateForm(current => ({
                          ...current,
                          cpu: String(found.vcpus),
                          memory: String(Math.max(1, Math.round(found.ram / 1024))),
                        }));
                      }
                    }}
                  />
                </AdminFormField>
                <AdminFormField className="sm:col-span-2" label="磁盘大小" htmlFor="single-instance-disk">
                  <div className="relative">
                    <Input
                      className="pr-8"
                      id="single-instance-disk"
                      aria-label="磁盘大小"
                      type="number"
                      min={Math.max(10, minimumSystemDiskSize('openstack', findPlatformImageAsset(createForm.platformImageQuery, enabledPlatformImages)))}
                      max={2048}
                      value={createForm.systemDiskSize}
                      onChange={(event) => updateCreateForm('systemDiskSize', event.target.value)}
                    />
                    <span className="pointer-events-none absolute top-2 right-3 text-xs text-muted-foreground">G</span>
                  </div>
                </AdminFormField>
              </>
            ) : (
              <>
                <AdminFormField className="sm:col-span-3" label="CPU / 内存" required>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="relative"><Input className="pr-8" aria-label="CPU" type="number" min="1" value={createForm.cpu} onChange={(event) => updateCreateForm('cpu', event.target.value)} required /><span className="pointer-events-none absolute top-2 right-3 text-xs text-muted-foreground">核</span></div>
                    <div className="relative"><Input className="pr-8" aria-label="内存" type="number" min="1" value={createForm.memory} onChange={(event) => updateCreateForm('memory', event.target.value)} required /><span className="pointer-events-none absolute top-2 right-3 text-xs text-muted-foreground">G</span></div>
                  </div>
                </AdminFormField>
                <AdminFormField className="sm:col-span-2" label="磁盘大小" htmlFor="single-instance-disk">
                  <div className="relative"><Input className="pr-8" id="single-instance-disk" aria-label="磁盘大小" type="number" min={minimumSystemDiskSize(workspace?.provider ?? 'alibaba_cloud', findPlatformImageAsset(createForm.platformImageQuery, enabledPlatformImages))} value={createForm.systemDiskSize} onChange={(event) => updateCreateForm('systemDiskSize', event.target.value)} /><span className="pointer-events-none absolute top-2 right-3 text-xs text-muted-foreground">G</span></div>
                </AdminFormField>
              </>
            )}
            <AdminFormField label="启动数量" htmlFor="single-instance-quantity" required>
              <Input className="max-w-28" id="single-instance-quantity" aria-label="启动实例数量" type="number" min="1" max="99" value={createForm.quantity} onChange={(event) => updateCreateForm('quantity', event.target.value)} required />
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
            {isPlatformPortMappingWorkspace ? (
              <AdminFormField className="sm:col-span-6" label="额外映射端口（可选）" htmlFor="single-instance-extra-ports">
                <Input
                  id="single-instance-extra-ports"
                  aria-label="额外映射端口（可选）"
                  placeholder="逗号分隔，如 80, 8080（最多 5 个，默认已映射 SSH 22 / RDP 3389）"
                  value={createForm.extraMappedPorts}
                  onChange={(event) => updateCreateForm('extraMappedPorts', event.target.value)}
                />
              </AdminFormField>
            ) : null}
            <AdminFormField className="sm:col-span-6" label="备注" htmlFor="single-instance-remark">
              <Textarea className="min-h-14" id="single-instance-remark" aria-label="备注" placeholder="可选，填写用途或备注" value={createForm.remark} onChange={(event) => updateCreateForm('remark', event.target.value)} rows={2} />
            </AdminFormField>
            {createFormError ? <AdminNotice tone="error" className="sm:col-span-6">{createFormError}</AdminNotice> : null}
            {imageLoadError ? <AdminNotice tone="error" className="sm:col-span-6" actions={<Button type="button" size="sm" variant="outline" onClick={() => setImageLoadAttempt(attempt => attempt + 1)}>重试</Button>}>镜像加载失败。</AdminNotice>
              : !hasLoadedPlatformImages ? <ContentActivity label="正在加载可用镜像" />
              : !enabledPlatformImages.length ? <p className="text-xs text-muted-foreground sm:col-span-6">请先前往镜像中心收录或启用平台镜像后，再创建实例。</p> : null}
            {!useOpenStackFlavorPicker ? (
              lookupError ? <AdminNotice tone="warning" className="sm:col-span-6" actions={
                <Button type="button" size="sm" variant="outline" onClick={() => { setSpecCheck(null); setSpecAttempt(attempt => attempt + 1); }}>重新查询</Button>
              }>{lookupError}</AdminNotice> : instanceTypeAvailability?.exactAvailable === false ? (
                <AdminNotice tone="warning" className="sm:col-span-6">当前暂无 {instanceTypeAvailability.cpu} 核 / {instanceTypeAvailability.memory} G 的可用规格，请调整 CPU 或内存。</AdminNotice>
              ) : !currentCheck && enabledPlatformImages.length > 0 ? (
                <p className="text-xs text-muted-foreground sm:col-span-6" role="status">{validSpec ? '正在查询可用规格…' : 'CPU 核数和内存大小须为正整数。'}</p>
              ) : null
            ) : null}
          </form>
          )}
        </SingleInstanceDialog>
        ) : null}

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
          <p className="text-sm">重启将短暂中断服务。</p>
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

      {isPageActive && containerSnapshotTarget ? (
        <AdminDialog
          open
          size="compact"
          title="保存为容器镜像"
          pending={containerSnapshotBusy}
          onOpenChange={(open) => {
            if (!open && !containerSnapshotBusy) setContainerSnapshotTarget(null);
          }}
          footer={
            <>
              <Button type="button" variant="outline" disabled={containerSnapshotBusy} onClick={() => setContainerSnapshotTarget(null)}>
                取消
              </Button>
              <Button type="submit" form="snapshot-single-container-form" disabled={containerSnapshotBusy}>
                {containerSnapshotBusy ? '正在保存…' : '保存镜像'}
              </Button>
            </>
          }
        >
          <form id="snapshot-single-container-form" className="grid gap-3" onSubmit={(event) => void handleContainerSnapshotSubmit(event)}>
            <div className="grid gap-1.5">
              <Label htmlFor="single-ctr-snap-repo">目标仓库名</Label>
              <Input
                id="single-ctr-snap-repo"
                required
                disabled={containerSnapshotBusy}
                value={containerSnapshotForm.targetRepo}
                onChange={(event) => setContainerSnapshotForm((prev) => ({ ...prev, targetRepo: event.target.value }))}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="single-ctr-snap-tag">目标 Tag</Label>
              <Input
                id="single-ctr-snap-tag"
                required
                disabled={containerSnapshotBusy}
                value={containerSnapshotForm.targetTag}
                onChange={(event) => setContainerSnapshotForm((prev) => ({ ...prev, targetTag: event.target.value }))}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="single-ctr-snap-comment">提交说明（可选）</Label>
              <Input
                id="single-ctr-snap-comment"
                disabled={containerSnapshotBusy}
                value={containerSnapshotForm.comment}
                onChange={(event) => setContainerSnapshotForm((prev) => ({ ...prev, comment: event.target.value }))}
              />
            </div>
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={containerSnapshotForm.push}
                disabled={containerSnapshotBusy}
                onChange={(event) => setContainerSnapshotForm((prev) => ({ ...prev, push: event.target.checked }))}
              />
              <span>同步推送至私有 Registry</span>
            </label>
            {containerSnapshotError ? <AdminNotice tone="error">{containerSnapshotError}</AdminNotice> : null}
          </form>
        </AdminDialog>
      ) : null}

      {isPageActive && containerDestroyTarget ? (
        <ConfirmActionDialog
          open
          title="销毁容器实例"
          confirmLabel="确认销毁"
          pending={containerBusyId === containerDestroyTarget.instanceId}
          description={`销毁“${readContainerLeaseName(containerDestroyTarget)}”后容器数据不可恢复。`}
          onOpenChange={(open) => {
            if (!open && containerBusyId !== containerDestroyTarget.instanceId) setContainerDestroyTarget(null);
          }}
          onConfirm={() => {
            void handleContainerAction(containerDestroyTarget, 'destroy');
          }}
        />
      ) : null}

      {isPageActive && containerTerminalTarget ? (
        <ContainerExecTerminalDialog
          apiBaseUrl={apiBaseUrl}
          token={session.token}
          instanceId={containerTerminalTarget.instanceId}
          containerLabel={containerTerminalTarget.label}
          open
          onOpenChange={(open) => {
            if (!open) setContainerTerminalTarget(null);
          }}
        />
      ) : null}

      {isPageActive && vncTarget && session.token ? (
        <VmVncDialog
          key={`${launchScope}:${vncTarget.instanceId}`}
          open
          title={vncTarget.name}
          apiBaseUrl={apiBaseUrl}
          returnFocusId={vncTarget.returnFocusId}
          loadUrl={async () => {
            const token = readAdminSession()?.token ?? session.token;
            if (!token) throw new Error('会话已失效，请重新登录。');
            try {
              const result = await triggerSingleInstanceAction(apiBaseUrl, token, vncTarget.instanceId, 'open-vnc', {});
              const webTerminalUrl =
                result && typeof result === 'object' && 'webTerminalUrl' in result && typeof (result as { webTerminalUrl?: unknown }).webTerminalUrl === 'string'
                  ? (result as { webTerminalUrl: string }).webTerminalUrl.trim()
                  : '';
              const vncUrl =
                result && typeof result === 'object' && 'vncUrl' in result && typeof (result as { vncUrl?: unknown }).vncUrl === 'string'
                  ? (result as { vncUrl: string }).vncUrl.trim()
                  : '';
              return webTerminalUrl || vncUrl || null;
            } catch (error: unknown) {
              if (isUnauthorizedError(error)) {
                session.logout();
                router.replace('/admin/login');
              }
              throw error;
            }
          }}
          onOpenChange={(open) => {
            if (!open) setVncTarget(null);
          }}
        />
      ) : null}

      {isPageActive && portMappingTarget && session.token ? (
        <ManagePortMappingsDialog
          apiBaseUrl={apiBaseUrl}
          token={session.token}
          resourceId={portMappingTarget.id}
          resourceType="single_vm"
          instanceName={portMappingTarget.name?.trim() || portMappingTarget.id}
          isWindows={detectDefaultAccount(portMappingTarget) === 'Administrator'}
          canControl={canControlInstances && !workspace?.isReadOnly}
          initialEntries={portMappingTarget.platformPortMappings}
          onClose={() => setPortMappingTarget(null)}
          onChanged={() => {
            void refreshSingleInstanceRows(readAdminSession()?.token ?? session.token!, listMode, true, true);
          }}
        />
      ) : null}

      {confirmAction ? (
        <ConfirmActionDialog
          confirmLabel={confirmAction.kind === 'batch-destroy' ? '确认销毁整批' : confirmAction.kind === 'retry' ? '确认重试' : '确认销毁'}
          description={
            confirmAction.kind === 'batch-destroy'
              ? `将销毁“${confirmAction.batchName}”中 ${confirmAction.instanceCount} 台实例，数据不可恢复。`
              : confirmAction.kind === 'retry'
                ? `将重试销毁“${confirmAction.instance.name?.trim() || confirmAction.instance.id}”的剩余资源，不可恢复。`
                : `销毁“${confirmAction.instance.name?.trim() || confirmAction.instance.id}”后实例与数据不可恢复。`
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
