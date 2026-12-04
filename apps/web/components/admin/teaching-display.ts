import type { ManagedLearner, TeachingClass } from '@/lib/teaching-api';

export function localDateTime(iso: string | null) {
  if (!iso) return '';
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function teachingClassStatus(row: TeachingClass) {
  if (row.workspaceBindingStatus === 'pending' || !row.expiresAt) return { label: '待确认', tone: 'warning' };
  return row.status === 'expired' || Date.parse(row.expiresAt) <= Date.now()
    ? { label: '已到期', tone: 'warning' }
    : { label: '有效', tone: 'success' };
}

export function learnerAccountState(row: ManagedLearner) {
  if (row.accountState && row.accountState !== 'active') return row.accountState;
  const currentClass = row.classes.find(item => item.current !== false && !item.removedAt);
  if (!currentClass) return 'unassigned';
  const now = Date.now();
  if ([row.expiresAt, currentClass.expiresAt].some(expiry => expiry && Date.parse(expiry) <= now)) return 'expired';
  return row.status === 'disabled' || row.accessBlockReasons?.length ? 'disabled' : 'active';
}

export function learnerStateLabel(row: ManagedLearner) {
  return learnerAccountState(row) === 'active' ? '有效' : '已停用';
}
