'use client';

import type { MouseEvent } from 'react';
import type { BillingAmount, BillingDocumentStatus, BillingEntry } from '@/lib/billing-lifecycle-api';
import { Badge } from '../ui/badge';
import { formatMoney } from './billing-workbench-utils';

export const billingDocumentLabels: Record<BillingDocumentStatus, string> = {
  issued: '已出账',
  partial: '部分出账',
  unissued: '未出账',
  not_applicable: '无需出账',
  pending: '待核验',
};

export const billingReconciliationLabels: Record<BillingEntry['reconciliationStatus'], string> = {
  current: '已出账',
  partial: '部分出账',
  waiting: '未出账',
  no_bill: '未出账',
  query_error: '待确认',
  source_pending: '待确认',
};

export function entryBillingStatus(entry: BillingEntry): BillingDocumentStatus {
  return entry.billingStatus ?? (entry.amounts.length || entry.coveredByEntryId ? entry.reconciliationStatus === 'current' ? 'issued' : 'partial'
    : entry.billingNotRequired ? 'not_applicable' : ['source_pending', 'query_error'].includes(entry.reconciliationStatus) ? 'pending' : 'unissued');
}

export function BillingAmounts({ amounts, emptyLabel = '—' }: { amounts: BillingAmount[]; emptyLabel?: string }) {
  return amounts.length
    ? <>{amounts.map(amount => {
      const text = formatMoney(amount.pretaxAmountExact ?? amount.pretaxAmount, amount.currency);
      return <span className="block truncate tabular-nums" key={amount.currency} title={text}>{text}</span>;
    })}</>
    : <span className="text-muted-foreground">{emptyLabel}</span>;
}

export function BillingDocumentBadge({ entry }: { entry: BillingEntry }) {
  const status = entryBillingStatus(entry);
  return (
    <Badge
      data-dense-tone={status === 'issued' ? 'success' : status === 'partial' || status === 'pending' ? 'warning' : undefined}
      variant={status === 'issued' ? 'secondary' : status === 'partial' ? 'default' : 'outline'}
      title={status === 'unissued' ? '尚未取得可确认归属的官方费用明细' : status === 'not_applicable' ? '已确认创建在计费资源产生前失败' : status === 'pending' ? entry.issueMessage ?? '计费资源或查询结果待核验' : undefined}
    >
      {billingDocumentLabels[status]}
    </Badge>
  );
}

export function BillingReconciliationBadge({ status }: { status: BillingEntry['reconciliationStatus'] }) {
  return <Badge variant={status === 'current' ? 'secondary' : 'outline'}>{billingReconciliationLabels[status]}</Badge>;
}

export function canActivateBillingRow(event: MouseEvent<HTMLElement>) {
  if (event.defaultPrevented || event.target instanceof Element && event.target.closest('button,a')) return false;
  const selection = event.currentTarget.ownerDocument.getSelection();
  return !selection || selection.isCollapsed || !selection.containsNode(event.currentTarget, true);
}
