import { adminClockFormatter } from '@/lib/admin-screen';
import { stateName } from './assessment-model';
import { dateLabel } from './workspace';
import styles from './workspace.module.css';

const monthDayTime = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function TaskWindow({ opensAt, closesAt, compact = false }: { opensAt: string; closesAt: string; compact?: boolean }) {
  const start = new Date(opensAt);
  const end = new Date(closesAt);
  const starts = dateLabel(opensAt);
  const closes = dateLabel(closesAt);
  const year = start.getFullYear();
  const shorten = compact && year === end.getFullYear() && year === new Date().getFullYear();
  const endLabel = start.toDateString() === end.toDateString() && Number.isFinite(end.getTime())
    ? adminClockFormatter.format(end)
    : shorten ? monthDayTime.format(end) : closes;
  return <span className={styles.windowTime} title={`${starts} 至 ${closes}`}>
    <time dateTime={opensAt} aria-label={starts}>{shorten ? monthDayTime.format(start) : starts}</time>
    {' 至 '}
    <time dateTime={closesAt} aria-label={closes}>{endLabel}</time>
  </span>;
}

export function TaskStatus({ state, label }: { state: string; label?: string }) {
  const tone = state === 'open' || state === 'in_progress' || state === 'scored' ? 'success'
    : state === 'eligibility_revoked' || state === 'class_unavailable' ? 'danger' : 'neutral';
  return <span className={`admin-pill admin-pill-${tone}`}>{label ?? stateName(state)}</span>;
}
