import type { RangeInstance } from './admin-types';
import { formatAdminDateTime } from './admin-screen';
import { teachingContextLabel } from './instance-list-source';
import { instancePowerStatus, POWER_STATUS_LABELS } from './instance-power-state';

export type RangeInstanceGroup = { id: string; name: string; isBatch: boolean; quantity: number; instances: RangeInstance[] };

export type BatchStatusBadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline';

export type RangeBatchStatusEntry = {
  status: string;
  label: string;
  count: number;
  variant: BatchStatusBadgeVariant;
};

export const INSTANCE_STATUS_META: Record<string, { label: string; variant: BatchStatusBadgeVariant }> = {
  running: { label: '运行中', variant: 'default' },
  economical_stopped: { label: '节省停机', variant: 'secondary' },
  power_stopping: { label: '节省停机中', variant: 'secondary' },
  power_starting: { label: '恢复开机中', variant: 'secondary' },
  power_stopped_standard: { label: '普通停机（未节省）', variant: 'destructive' },
  power_partial: { label: '电源状态部分完成', variant: 'destructive' },
  power_unknown: { label: '电源结果待核验', variant: 'destructive' },
  pending_create: { label: '等待创建', variant: 'secondary' },
  creating: { label: '创建中', variant: 'secondary' },
  create_failed: { label: '创建失败', variant: 'destructive' },
  pending_destroy: { label: '等待销毁', variant: 'secondary' },
  destroying: { label: '销毁中', variant: 'secondary' },
  destroy_failed: { label: '销毁失败', variant: 'destructive' },
  destroyed: { label: '已销毁', variant: 'outline' },
};

const BATCH_STATUS_META: Record<string, { label: string; variant: BatchStatusBadgeVariant }> = {
  ...INSTANCE_STATUS_META,
  pending_update: { label: '等待更新', variant: 'secondary' },
  updating: { label: '更新中', variant: 'secondary' },
};

const compactDatePartsFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

type DateParts = Record<'year' | 'month' | 'day' | 'hour' | 'minute', string>;

function readDateParts(value?: string | null): DateParts | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = compactDatePartsFormatter.formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value ?? '';
  const result = { year: pick('year'), month: pick('month'), day: pick('day'), hour: pick('hour'), minute: pick('minute') };
  return Object.values(result).every(Boolean) ? result : null;
}

const formatParts = (p: DateParts) => `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;

export function formatCompactMinute(value?: string | null): string | null {
  if (!value) return null;
  const parts = readDateParts(value);
  return parts ? formatParts(parts) : value;
}

export function formatCompactTimeRange(start?: string | null, end?: string | null): { display: string; full: string | null } {
  const startRaw = start?.trim() || null;
  const endRaw = end?.trim() || null;
  if (!startRaw && !endRaw) return { display: '暂无', full: null };

  const startParts = readDateParts(startRaw);
  const endParts = readDateParts(endRaw);
  const full = `${startRaw ? formatAdminDateTime(startRaw) : '暂无'} ~ ${endRaw ? formatAdminDateTime(endRaw) : '暂无'}`;

  if (startParts && endParts) {
    const startText = formatParts(startParts);
    const sameYear = startParts.year === endParts.year;
    const endText = sameYear && startParts.month === endParts.month && startParts.day === endParts.day
      ? `${endParts.hour}:${endParts.minute}`
      : sameYear ? `${endParts.month}-${endParts.day} ${endParts.hour}:${endParts.minute}` : formatParts(endParts);
    return { display: `${startText} ~ ${endText}`, full };
  }

  return {
    display: `${startRaw ? (formatCompactMinute(startRaw) ?? startRaw) : '暂无'} ~ ${endRaw ? (formatCompactMinute(endRaw) ?? endRaw) : '暂无'}`,
    full,
  };
}

export function groupRangeInstances(instances: RangeInstance[], search = '') {
  const groups = new Map<string, RangeInstanceGroup>();
  for (const instance of instances) {
    const batch = instance.launchBatch;
    const id = batch ? `batch:${batch.id}` : `instance:${instance.id}`;
    const group = groups.get(id) ?? { id, name: batch?.name ?? (instance.name?.trim() || instance.id),
      isBatch: Boolean(batch), quantity: batch?.quantity ?? 1, instances: [] };
    group.instances.push(instance);
    groups.set(id, group);
  }
  const keyword = search.trim().toLowerCase();
  return [...groups.values()].filter(group => !keyword || group.name.toLowerCase().includes(keyword)
    || group.instances.some(instance => [instance.name, teachingContextLabel(instance)].some(value => value?.toLowerCase().includes(keyword)))).map(group => ({ ...group,
    instances: group.isBatch ? [...group.instances].sort((a, b) => (a.launchBatch?.index ?? 0) - (b.launchBatch?.index ?? 0)) : group.instances,
  }));
}

export function rangeBatchStatusEntries(instances: RangeInstance[]): RangeBatchStatusEntry[] {
  const counts = new Map<string, number>();
  for (const instance of instances) {
    const status = instancePowerStatus(instance);
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  return [...counts].map(([status, count]) => {
    const meta = BATCH_STATUS_META[status];
    return {
      status,
      label: POWER_STATUS_LABELS[status] ?? meta?.label ?? '状态未知',
      count,
      variant: meta?.variant ?? 'outline',
    };
  });
}

export function rangeBatchBusy(instances: RangeInstance[]) {
  return instances.some(instance => Boolean(instance.powerControl?.phase) || ['pending_create', 'creating', 'pending_update', 'updating'].includes(instance.status));
}
