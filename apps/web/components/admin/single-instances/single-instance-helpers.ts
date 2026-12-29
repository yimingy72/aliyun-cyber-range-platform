import { escapeCsvCell } from '@aliyun-cyber-range/scenario-runtime';
import type {
  CloudProvider, InstanceTypeAvailabilitySnapshot, OpenStackContainerLease, OpenStackTargetAccessMode,
  PlatformImageAsset, ProvisionJob, RangeInstance, SingleInstanceAction, SingleInstanceBatchGroup, SingleInstanceListPayload,
} from '@/lib/admin-types';
import { minimumSystemDiskSize } from '@/lib/cloud-execution-policy';
import type { BatchStatusBadgeVariant } from '@/lib/range-instance-batches';
import { downloadCsv } from '@/lib/ui-utils';
import type { AdminDataColumn } from '../shared/admin-data-table';
import { formatPlatformAccessDisplay, isPlatformPortMappingMode } from '../shared/platform-port-mappings';

export const detectDefaultAccount = (instance: RangeInstance) =>
  String(instance.singleInstanceConfig?.imageDisplayName ?? instance.singleInstanceConfig?.imageId ?? '').toLowerCase().includes('windows') ? 'Administrator' : 'root';

export function formatDuration(start?: string | null, end?: string | null) {
  if (!start || !end) return '暂无';
  const s = Date.parse(start), e = Date.parse(end);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return '暂无';
  const mins = Math.floor((e - s) / 60000);
  if (mins < 1) return '< 1 分钟';
  const h = Math.floor(mins / 60), m = mins % 60;
  return h > 0 ? `${h} 小时 ${m} 分钟` : `${m} 分钟`;
}

export type ListMode = 'active' | 'history';
export type InstanceTypeFilter = 'all' | 'vm' | 'container';
export type CreateInstanceKind = 'vm' | 'container';
export type MenuAction = SingleInstanceAction;
export type CreateDialogState = {
  name: string; hostName: string; platformImageQuery: string; cpu: string; memory: string;
  systemDiskSize: string; expiresAt: string; password: string; quantity: string; extraMappedPorts: string; remark: string;
};
export type InstanceTypeCheck = { assetId: string } & (InstanceTypeAvailabilitySnapshot | { cpu: number; memory: number; error: string });
export type SingleInstanceRows = {
  batchGroups: SingleInstanceBatchGroup[]; instances: RangeInstance[]; jobs: ProvisionJob[];
  containerLeases: OpenStackContainerLease[]; openStackTargetAccessMode?: OpenStackTargetAccessMode;
};
export type UnifiedSingleRow =
  | { kind: 'vm-batch'; id: string; createdAtMs: number; group: SingleInstanceBatchGroup }
  | { kind: 'vm'; id: string; createdAtMs: number; instance: RangeInstance }
  | { kind: 'container'; id: string; createdAtMs: number; lease: OpenStackContainerLease };
export type ContainerCreateFormState = {
  name: string; image: string; containerPort: string; accessMode: 'http_proxy' | 'tcp_port_forward' | 'none';
  envText: string; cpuLimit: string; memoryLimitMb: string; diskQuotaGb: string;
};
export type PackImageDialogState = { instanceId: string; displayName: string; defaultHostName: string; defaultPassword: string; description: string };
export type ConfirmSingleAction =
  | { kind: 'destroy' | 'retry'; instance: RangeInstance }
  | { kind: 'batch-destroy'; batchId: string; batchName: string; instanceCount: number }
  | null;

const SHARED_PREFIX_COLS: readonly AdminDataColumn[] = [
  { id: 'name', label: '实例 / 批次', priority: 'primary', width: '14%', minWidth: '8.75rem' },
  { id: 'type', label: '类型', priority: 'detail', width: '5.5%', minWidth: '3.5rem' },
  { id: 'image', label: '镜像 / 规格', priority: 'tertiary', width: '16.5%', minWidth: '10.25rem' },
  { id: 'public-ip', label: '公网 IP', priority: 'secondary', width: '13.5%', minWidth: '8rem' },
];
const SHARED_SUFFIX_COLS: readonly AdminDataColumn[] = [
  { id: 'created-by', label: '创建人', priority: 'detail', width: '5.5%', minWidth: '3.5rem' },
  { id: 'status', label: '状态', priority: 'primary', width: '10%', minWidth: '6rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '15%', minWidth: '9.75rem' },
];
export const activeInstanceColumns: readonly AdminDataColumn[] = [
  ...SHARED_PREFIX_COLS,
  { id: 'credentials', label: '账号 / 密码', priority: 'tertiary', width: '8.5%', minWidth: '5.25rem' },
  { id: 'expires-at', label: '到期时间', priority: 'secondary', width: '11.5%', minWidth: '7.5rem', align: 'left' },
  ...SHARED_SUFFIX_COLS,
];
export const historyInstanceColumns: readonly AdminDataColumn[] = [
  ...SHARED_PREFIX_COLS,
  { id: 'time-range', label: '起止时间', priority: 'secondary', width: '13.5%', minWidth: '8.5rem' },
  { id: 'duration', label: '运行时长', priority: 'detail', width: '6.5%', minWidth: '4.25rem', align: 'left' },
  ...SHARED_SUFFIX_COLS,
];

export const buildDefaultContainerCreateForm = (defaultImage = ''): ContainerCreateFormState => ({
  name: '', image: defaultImage, containerPort: '80', accessMode: 'http_proxy', envText: '', cpuLimit: '1', memoryLimitMb: '512', diskQuotaGb: '10',
});

export function parseContainerEnvLines(raw: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return env;
}

function readContainerRecords(lease: OpenStackContainerLease): [Record<string, unknown> | null, Record<string, unknown> | null] {
  const d = lease.deploymentDetails && typeof lease.deploymentDetails === 'object' ? (lease.deploymentDetails as Record<string, unknown>) : null;
  const nested = d?.spec && typeof d.spec === 'object' ? d.spec : d?.node && typeof d.node === 'object' ? d.node : null;
  return [d, nested as Record<string, unknown> | null];
}

function readPositiveNumber(...candidates: unknown[]): number | null {
  for (const c of candidates) {
    const n = typeof c === 'number' ? c : typeof c === 'string' && c.trim() !== '' ? Number(c) : NaN;
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function pickString(fallback: string, ...candidates: unknown[]): string {
  for (const c of candidates) if (typeof c === 'string' && c.trim()) return c.trim();
  return fallback;
}

export const readContainerLeaseName = (lease: OpenStackContainerLease) => {
  const [d, s] = readContainerRecords(lease);
  return pickString(lease.instanceId, d?.displayName, d?.name, s?.name, d?.containerName);
};
export const readContainerLeaseImage = (lease: OpenStackContainerLease) => {
  const [d, s] = readContainerRecords(lease);
  return pickString('—', d?.image, d?.imageRef, d?.imageReference, s?.image, s?.imageRef);
};
export function readContainerLeaseQuota(lease: OpenStackContainerLease) {
  const [d, s] = readContainerRecords(lease);
  return {
    cpu: readPositiveNumber(d?.cpuLimit, s?.cpuLimit, lease.cpuLimit) ?? 1,
    memoryMb: readPositiveNumber(d?.memoryLimitMb, s?.memoryLimitMb, lease.memoryLimitMb) ?? 512,
    storageGb: readPositiveNumber(d?.storageQuotaGb, d?.diskQuotaGb, s?.storageQuotaGb, s?.diskQuotaGb, lease.storageQuotaGb, lease.diskQuotaGb) ?? 10,
  };
}
export const readContainerLeaseOwner = (lease: OpenStackContainerLease) => pickString('未记录', lease.ownerUsername, readContainerRecords(lease)[0]?.ownerUsername);
export const readContainerLeaseError = (lease: OpenStackContainerLease) => { const [d] = readContainerRecords(lease); return pickString('', d?.errorMessage, d?.lastError) || null; };

const CONTAINER_STATUS_META: Record<string, { status: string; label: string; variant: BatchStatusBadgeVariant }> = {
  active: { status: 'running', label: '运行中', variant: 'default' },
  running: { status: 'running', label: '运行中', variant: 'default' },
  creating: { status: 'creating', label: '创建中', variant: 'secondary' },
  pending: { status: 'creating', label: '创建中', variant: 'secondary' },
  failed: { status: 'create_failed', label: '创建失败', variant: 'destructive' },
  error: { status: 'create_failed', label: '创建失败', variant: 'destructive' },
  stopped: { status: 'stopped', label: '已停止', variant: 'secondary' },
  released: { status: 'destroyed', label: '已销毁', variant: 'outline' },
  releasing: { status: 'destroying', label: '销毁中', variant: 'secondary' },
};
export const resolveContainerStatusMeta = (lease: OpenStackContainerLease) =>
  CONTAINER_STATUS_META[lease.status] ?? { status: lease.status || 'unknown', label: '状态未知', variant: 'outline' as const };
export const sanitizeContainerSnapshotRepoSlug = (name: string) =>
  name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'container';

export const parseTimestampMs = (value?: string | null) => { const n = value ? Date.parse(value) : NaN; return Number.isFinite(n) ? n : 0; };
export const readListMode = (value: string | null): ListMode => (value === 'history' ? 'history' : 'active');
export const readCreateImageId = (value: string | null) => (typeof value === 'string' && value.trim() ? value.trim() : null);
const formatCompactSpec = (cpu?: number | null, memory?: number | null) => (cpu && memory ? `${cpu}核${memory}G` : null);

export function getInstanceImageSpecLabel(instance: RangeInstance) {
  const image = instance.singleInstanceConfig?.imageDisplayName?.trim() || '暂无';
  const spec = formatCompactSpec(instance.singleInstanceConfig?.cpu, instance.singleInstanceConfig?.memory);
  return spec ? `${image} · ${spec}` : image;
}

export function getBatchImageSpecLabel(group: SingleInstanceBatchGroup) {
  const image = group.batch.imageDisplayName?.trim() || '暂无';
  const specs = group.instances.map((i) => formatCompactSpec(i.singleInstanceConfig?.cpu, i.singleInstanceConfig?.memory)).filter((v): v is string => Boolean(v));
  const unique = [...new Set(specs)];
  if (group.instances.length > 0 && specs.length === group.instances.length && unique.length === 1) return `${image} · ${unique[0]}`;
  if (specs.length === 0) { const bs = formatCompactSpec(group.batch.cpu, group.batch.memory); return bs ? `${image} · ${bs}` : image; }
  return image;
}

export function getPublicIp(instance: RangeInstance) {
  if (isPlatformPortMappingMode(instance)) {
    const mappings = instance.platformPortMappings ?? [];
    return mappings.length ? mappings.map((e) => formatPlatformAccessDisplay(e)).join('; ') : '暂无';
  }
  return instance.accessEntry?.publicIp?.trim() || '暂无';
}
export const getBatchPublicIps = (group: SingleInstanceBatchGroup) =>
  [...new Set(group.instances.map((i) => i.accessEntry?.publicIp?.trim()).filter((v): v is string => Boolean(v)))];

export function readPrimaryCredential(instance: RangeInstance): { username: string; password: string } | null {
  const hostKey = instance.singleInstanceConfig?.hostKey?.trim() || Object.keys(instance.runtimeCredentials ?? {})[0] || '';
  const cred = hostKey ? instance.runtimeCredentials?.[hostKey] : null;
  const username = cred?.username?.trim(), password = cred?.password?.trim();
  if (!username || !password) return null;
  return { username: username === 'root' && detectDefaultAccount(instance) === 'Administrator' ? 'Administrator' : username, password };
}
export const formatMaskedCredential = (i: RangeInstance) => { const c = readPrimaryCredential(i); return c ? `${c.username} / ******` : '暂无'; };
export const formatFullCredential = (i: RangeInstance) => { const c = readPrimaryCredential(i); return c ? `${c.username} / ${c.password}` : '暂无'; };

export function exportBatchInstancesCsv(batchName: string, rows: Array<{ name: string; publicIp: string; username: string; password: string }>) {
  const csv = [
    ['实例名', '公网 IP', '账号', '密码'].join(','),
    ...rows.map((r) => [r.name, r.publicIp, r.username, r.password].map((v) => escapeCsvCell(v)).join(',')),
  ].join('\n');
  downloadCsv(`\uFEFF${csv}`, `${batchName.trim() || 'single-instance-batch'}-instances.csv`);
}

export const readDefaultPackImageName = (instance: RangeInstance) =>
  `${instance.name?.trim() || instance.singleInstanceConfig?.hostName?.trim() || instance.singleInstanceConfig?.imageDisplayName?.trim() || instance.id}-snapshot`;

export const isSingleInstanceHistoryStatus = (status: string) => status === 'destroyed' || status === 'create_failed';
export const isHistoryBatch = (group: SingleInstanceBatchGroup) => group.instances.length > 0 && group.instances.every((i) => isSingleInstanceHistoryStatus(i.status));
export const readJobTimestamp = (job: ProvisionJob | undefined, edge: 'start' | 'end') =>
  !job ? null : edge === 'start' ? job.startedAt ?? job.finishedAt ?? null : job.finishedAt ?? job.startedAt ?? null;

export function buildLifecycleByInstanceId(jobs: ProvisionJob[]) {
  const grouped = new Map<string, ProvisionJob[]>();
  for (const job of jobs) { const list = grouped.get(job.rangeInstanceId) ?? []; list.push(job); grouped.set(job.rangeInstanceId, list); }
  const map = new Map<string, { createJob?: ProvisionJob; createFailureJob?: ProvisionJob; destroyJob?: ProvisionJob }>();
  for (const [id, list] of grouped.entries()) {
    let createJob: ProvisionJob | undefined, createFailureJob: ProvisionJob | undefined, destroyJob: ProvisionJob | undefined;
    let phase: 'create' | 'destroy' | null = null;
    for (const job of list.slice().sort((a, b) => String(a.startedAt ?? a.finishedAt ?? '').localeCompare(String(b.startedAt ?? b.finishedAt ?? '')))) {
      if (job.jobType === 'create') phase = 'create';
      else if (job.jobType === 'destroy') phase = 'destroy';
      if (phase === 'create' && (job.jobType === 'create' || job.jobType === 'retry')) {
        if (job.status === 'succeeded') createJob = job; else if (job.status === 'failed') createFailureJob = job;
      } else if (phase === 'destroy' && (job.jobType === 'destroy' || job.jobType === 'retry') && job.status === 'succeeded') {
        destroyJob = job;
      }
    }
    map.set(id, { createJob, createFailureJob, destroyJob });
  }
  return map;
}

export const getAvailableActions = (status: string): MenuAction[] =>
  status === 'running' ? ['destroy', 'reboot', 'open-vnc', 'pack-image'] : status === 'destroy_failed' ? ['retry'] : [];

const ACTION_LABELS: Record<Exclude<MenuAction, 'retry'>, string> = {
  destroy: '销毁实例', reboot: '重启实例', 'open-vnc': '打开 VNC', 'pack-image': '打包为镜像',
};
export const getActionLabel = (action: MenuAction, status: string) =>
  action === 'retry' ? (status === 'destroy_failed' ? '重试销毁' : '重试创建') : ACTION_LABELS[action];

export const buildPlatformImageOptionLabel = (img: PlatformImageAsset) =>
  `${img.displayName} (${img.imageId}${img.regionId ? ` · ${img.regionId}` : ''})`;

export function findPlatformImageAsset(query: string, images: PlatformImageAsset[]) {
  const q = query.trim();
  if (!q) return null;
  const exact = images.find((i) => buildPlatformImageOptionLabel(i) === q || i.id === q);
  if (exact) return exact;
  const matches = images.filter((i) => i.displayName === q || i.imageId === q || `${i.displayName} (${i.imageId})` === q);
  return matches.length === 1 ? matches[0] : null;
}

export function filterAndNormalizeSingleRows(
  payload: RangeInstance[] | SingleInstanceListPayload,
  containers: OpenStackContainerLease[],
  opts: { source: string; canReadCredentials: boolean; listMode: ListMode; owner: string; creator?: 'me'; userId?: string; instanceId?: string },
) {
  const normalized = Array.isArray(payload)
    ? { batches: [] as SingleInstanceBatchGroup[], standaloneInstances: payload }
    : { batches: payload.batches ?? [], standaloneInstances: payload.standaloneInstances ?? [] };
  if (opts.source !== 'all') {
    normalized.standaloneInstances = normalized.standaloneInstances.filter((i) => i.source === opts.source);
    normalized.batches = normalized.batches.filter((g) => {
      const members = g.instances.filter((i) => i.source === opts.source);
      if (members.length === g.instances.length && members.length === g.batch.quantity) return true;
      normalized.standaloneInstances.push(...members);
      return false;
    });
  }
  if (!opts.canReadCredentials) {
    const strip = (i: RangeInstance) => ({ ...i, runtimeCredentials: null, accessEntry: i.accessEntry ? { ...i.accessEntry, ssh: null } : i.accessEntry });
    normalized.standaloneInstances = normalized.standaloneInstances.map(strip);
    normalized.batches = normalized.batches.map((g) => ({ ...g, instances: g.instances.map(strip) }));
  }
  return {
    batches: normalized.batches,
    singleInstances: normalized.standaloneInstances.filter((i) => i.instanceMode === 'single'),
    filteredContainers: containers.filter((lease) =>
      lease.leaseKind !== 'range_hybrid'
      && (opts.listMode === 'history' ? lease.status === 'released' : lease.status !== 'released')
      && !((opts.owner !== 'all' || opts.creator === 'me') && opts.userId && lease.ownerUserId && lease.ownerUserId !== opts.userId)
      && !(opts.instanceId && lease.instanceId !== opts.instanceId && lease.id !== opts.instanceId)),
  };
}

export function buildDefaultDialogState(platformImages: PlatformImageAsset[], provider: CloudProvider = 'alibaba_cloud'): CreateDialogState {
  const img = platformImages.find((i) => i.enabled) ?? platformImages[0] ?? null;
  return {
    name: '', hostName: img?.defaultHostName?.trim() || '', platformImageQuery: img ? buildPlatformImageOptionLabel(img) : '',
    cpu: '2', memory: '2', systemDiskSize: String(Math.max(provider === 'openstack' ? 20 : 40, minimumSystemDiskSize(provider, img))),
    expiresAt: '', password: '', quantity: '1', extraMappedPorts: '', remark: '',
  };
}
