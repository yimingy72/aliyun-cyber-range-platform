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

const BATCH_STATUS_META: Record<string, { label: string; variant: BatchStatusBadgeVariant }> = {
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
  pending_update: { label: '等待更新', variant: 'secondary' },
  updating: { label: '更新中', variant: 'secondary' },
};

const compactDatePartsFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function readDateParts(value?: string | null) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = compactDatePartsFormatter.formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value ?? '';
  const year = pick('year');
  const month = pick('month');
  const day = pick('day');
  const hour = pick('hour');
  const minute = pick('minute');
  if (!year || !month || !day || !hour || !minute) return null;
  return { year, month, day, hour, minute };
}

export function formatCompactMinute(value?: string | null): string | null {
  if (!value) return null;
  const parts = readDateParts(value);
  if (!parts) return value;
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

export function formatCompactTimeRange(start?: string | null, end?: string | null): { display: string; full: string | null } {
  const startRaw = start?.trim() || null;
  const endRaw = end?.trim() || null;
  if (!startRaw && !endRaw) {
    return { display: '暂无', full: null };
  }

  const startParts = readDateParts(startRaw);
  const endParts = readDateParts(endRaw);
  const fullStart = startRaw ? formatAdminDateTime(startRaw) : '暂无';
  const fullEnd = endRaw ? formatAdminDateTime(endRaw) : '暂无';
  const full = `${fullStart} ~ ${fullEnd}`;

  if (startParts && endParts) {
    const startText = `${startParts.year}-${startParts.month}-${startParts.day} ${startParts.hour}:${startParts.minute}`;
    if (startParts.year === endParts.year && startParts.month === endParts.month && startParts.day === endParts.day) {
      return { display: `${startText} ~ ${endParts.hour}:${endParts.minute}`, full };
    }
    if (startParts.year === endParts.year) {
      return { display: `${startText} ~ ${endParts.month}-${endParts.day} ${endParts.hour}:${endParts.minute}`, full };
    }
    return { display: `${startText} ~ ${endParts.year}-${endParts.month}-${endParts.day} ${endParts.hour}:${endParts.minute}`, full };
  }

  const startText = startRaw ? (formatCompactMinute(startRaw) ?? startRaw) : '暂无';
  const endText = endRaw ? (formatCompactMinute(endRaw) ?? endRaw) : '暂无';
  return { display: `${startText} ~ ${endText}`, full };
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

export function rangeBatchStatus(instances: RangeInstance[]) {
  return rangeBatchStatusEntries(instances).map(entry => `${entry.count} ${entry.label}`).join(' / ');
}

export function rangeBatchBusy(instances: RangeInstance[]) {
  return instances.some(instance => Boolean(instance.powerControl?.phase) || ['pending_create', 'creating', 'pending_update', 'updating'].includes(instance.status));
}
