'use client';

import { AdminQueryLink } from './shared/admin-query-link';
import { useMemo, type CSSProperties, type ReactNode } from 'react';
import { Button } from '../ui/button';
import { Badge } from '../ui/badge';
import type { BillingLineState, TeachingBillingItem, TeachingBillingSummary, TeachingBillingView } from '@/lib/teaching-billing';
import { formatMoney } from './billing-workbench-utils';
import { formatBillingResourceType } from './billing-pending-resources';
import { AdminDataTableText, type AdminDataColumn } from './shared/admin-data-table';
import { RecordsTable } from './theory/workspace';
import styles from './teaching-billing.module.css';

const labels: Record<BillingLineState, string> = { billed: '已出账', pending: '未出账', needs_review: '待核对', shared: '共享费用' };
const column = (id: string, label: string, width: string, align: 'left' | 'right' = 'left', minWidth?: string): AdminDataColumn =>
  ({ id, label, width, minWidth, align, priority: 'primary' });
const decimal = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 18 });
function fractionDigits(value: string) {
  return Math.min(18, value.split('.')[1]?.replace(/0+$/, '').length ?? 0);
}
function amount(value: string, currency: string, precision: number) {
  const valid = value.length <= 128 && /^-?\d+(?:\.\d{1,18})?$/.test(value);
  const formatted = valid ? decimal.format(value as unknown as number) : formatMoney(value, currency);
  const padding = valid ? Math.max(0, precision - Math.max(2, fractionDigits(value))) : 0;
  return <span className={styles.money} title={`${currency} ${value}`} style={{ '--decimal-padding': `${padding}ch` } as CSSProperties}>
    <span className={styles.currency}>{currency}</span>
    <AdminDataTableText className={styles.amount} tooltipContent={`${currency} ${value}`}>{formatted}</AdminDataTableText>
  </span>;
}
function Text({ children }: { children: ReactNode }) { return <AdminDataTableText>{children}</AdminDataTableText>; }

export function TeachingBillingSummaryTable({ rows, view, error, retry, target, rangeDirectory, isInternalEstimate }: {
  rows?: TeachingBillingSummary[]; view: 'classes' | 'learners'; error?: string; retry: () => void;
  rangeDirectory?: boolean; isInternalEstimate?: boolean;
  target: (row: TeachingBillingSummary, next: TeachingBillingView) => string;
}) {
  const precision = useMemo(() => Math.max(2, ...(rows ?? []).flatMap(row => row.amounts.map(item => fractionDigits(item.amount)))), [rows]);
  return <RecordsTable rangeDirectory={rangeDirectory} label={view === 'classes' ? '班级费用汇总' : '学员费用汇总'} rows={rows} error={error} retry={retry} empty="当前条件下没有费用记录。"
    id={row => JSON.stringify([row.classId, row.learnerId])} columns={[
      { id: 'name', label: view === 'classes' ? '班级' : '学员', priority: 'primary', width: '24%', minWidth: '9rem', align: 'left' },
      column('tasks', '任务数', '10%', 'left', '5rem'), column('envs', '环境数', '10%', 'left', '5rem'),
      column('amount', isInternalEstimate ? '内部估算金额' : '已归属税前金额', '18%', 'left', '9.5rem'),
      column('status', '出账与归属', '26%', 'left', '11rem'),
      column('actions', '操作', '12%', 'left', '7.5rem'),
    ]} cell={(row, key) => {
      if (key === 'name') return view === 'classes'
        ? <AdminQueryLink href={target(row, 'learners')} aria-label={`${row.className}的学员费用`} className="font-medium admin-list-link"><Text>{row.className}</Text></AdminQueryLink>
        : <><Text>{row.username ?? '未归属学员'}</Text><span className={styles.secondary}><Text>{row.className}</Text></span></>;
      if (key === 'tasks' || key === 'envs') return <span className="font-mono tabular-nums">{key === 'tasks' ? row.taskCount : row.environmentCount}</span>;
      if (key === 'amount') return row.amounts.length ? row.amounts.map(item => <div key={item.currency}>{amount(item.amount, item.currency, precision)}</div>) : '—';
      if (key === 'status') return <div className={styles.statuses}>
        {row.lineCount > 0 && <Badge variant="secondary">已出账 {row.lineCount}</Badge>}
        {row.pendingCount > 0 && <Badge variant="outline">未出账 {row.pendingCount}</Badge>}
        {row.reviewCount > 0 && <Badge variant="outline">待核对 {row.reviewCount}</Badge>}
        {row.sharedCount > 0 && <Badge variant="outline">共享 {row.sharedCount}</Badge>}
      </div>;
      return <Button asChild variant="outline" size="sm"><AdminQueryLink href={target(row, 'items')}>费用明细</AdminQueryLink></Button>;
    }} />;
}

export function TeachingBillingItemsTable({ rows, error, retry, rangeDirectory, isInternalEstimate }: { rows?: TeachingBillingItem[]; error?: string; retry: () => void; rangeDirectory?: boolean; isInternalEstimate?: boolean }) {
  const precision = useMemo(() => Math.max(2, ...(rows ?? []).map(row => fractionDigits(row.amount ?? ''))), [rows]);
  const items = useMemo(() => {
    const occurrences = new Map<string, number>();
    return rows?.map(row => {
      // Identical redacted rows can share every visible field, including a null fingerprint.
      const fields = JSON.stringify(row);
      const ordinal = (occurrences.get(fields) ?? 0) + 1;
      occurrences.set(fields, ordinal);
      return { ...row, key: `${fields}:${ordinal}` };
    });
  }, [rows]);
  return <RecordsTable rangeDirectory={rangeDirectory} label="原费用明细" rows={items} error={error} retry={retry} empty="当前条件下没有费用明细。"
    id={row => row.key} columns={[
      column('task', '任务 / 题目', '23%', 'left', '8rem'), column('instance', '环境 / 轮次', '19%', 'left', '7rem'),
      column('resource', '资源 / 计费项', '18%', 'left', '7rem'), column('date', '账期 / 计费日期', '14%', 'left', '8rem'),
      column('status', '状态', '10%', 'left', '6rem'), column('amount', isInternalEstimate ? '估算金额' : '税前金额', '16%', 'left', '9rem'),
    ]} cell={(row, key) => {
      if (key === 'task') return <><Text>{row.taskTitle ?? '—'}</Text>{row.questionTitle && <Text>{row.questionTitle}</Text>}</>;
      if (key === 'instance') return <><Text>{row.instanceName ?? '—'}</Text>{row.round !== null && <span className="text-xs text-muted-foreground">第 {row.round} 轮</span>}</>;
      if (key === 'resource') return <><Text>{row.resourceType ? formatBillingResourceType(row.resourceType) : '—'}</Text>{row.billItem && <Text>{row.billItem}</Text>}</>;
      if (key === 'date') return <div className="font-mono"><Text>{row.billCycle ?? '—'}</Text>{row.billingDate && <Text>{row.billingDate.slice(0,10)}</Text>}</div>;
      if (key === 'amount') return row.amount !== null && row.currency ? amount(row.amount, row.currency, precision) : '—';
      return <Badge variant={row.status === 'billed' ? 'secondary' : 'outline'}>{labels[row.status]}</Badge>;
    }} />;
}
