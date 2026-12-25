import { type ComponentProps, type ReactNode, memo, useId, useMemo, useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { TableCell, TableRow } from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { RangeInstance } from '@/lib/admin-types';
import { formatCompactMinute, formatCompactTimeRange, rangeBatchStatusEntries, type RangeBatchStatusEntry } from '@/lib/range-instance-batches';
import { AdminDataTableCell, AdminDataTableText, type AdminDataColumn } from './shared/admin-data-table';
import styles from './instance-list.module.css';

type InstanceListRowProps = ComponentProps<typeof TableRow> & {
  columns: readonly AdminDataColumn[];
  visibleColumns: readonly AdminDataColumn[];
  fields: Record<string, ReactNode>;
  name: string;
  summaryColumn?: string;
  inlineColumns?: readonly string[];
  indented?: boolean;
  hasRowExpansion?: boolean;
};

function shortColumnLabel(label: string) {
  return label
    .replace(/（.*?）$/, '')
    .replace(/^公网\s*IP$/, 'IP')
    .replace(/^IP\s*地址$/, 'IP')
    .replace(/^镜像\s*\/\s*规格$/, '镜像')
    .replace(/^镜像信息$/, '镜像')
    .replace(/^创建信息$/, '创建')
    .replace(/^所属靶场$/, '靶场')
    .replace(/^起止时间$/, '起止')
    .replace(/^(?:持续|运行)时长$/, '时长')
    .replace(/^账号\s*\/\s*密码$/, '账号')
    .replace(/时间$/, '');
}

export const InstanceListRow = memo(function InstanceListRow({ columns, visibleColumns, fields, name, summaryColumn, inlineColumns, indented, hasRowExpansion, ...row }: InstanceListRowProps) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const rowKind = (row as Record<string, unknown>)['data-row-kind'];
  // Never inject a second details expand/collapse row on hierarchical/batch rows that already manage subrow expansion.
  const disallowDetailsRow = Boolean(indented || hasRowExpansion || rowKind === 'batch' || rowKind === 'container' || rowKind === 'single' || rowKind === 'member');
  const { inlineList, details } = useMemo(() => {
    const hidden = columns.filter(column => !visibleColumns.includes(column));

    let nextInline: AdminDataColumn[] = [];
    let nextDetails: AdminDataColumn[] = [];

    if (disallowDetailsRow) {
      const preferredOrder = inlineColumns !== undefined
        ? inlineColumns
        : (summaryColumn ? [summaryColumn] : hidden.map(column => column.id));
      const picked: AdminDataColumn[] = [];
      for (const id of preferredOrder) {
        const match = hidden.find(column => column.id === id);
        if (match && !picked.includes(match)) picked.push(match);
        if (picked.length >= 2) break;
      }
      nextInline = picked;
    } else {
      const summary = hidden.find(column => column.id === summaryColumn);
      const remaining = hidden.filter(column => column !== summary);
      const inlineEligible = new Set(inlineColumns ?? []);
      const allRemainingInline = remaining.length > 0 && remaining.every(column => inlineEligible.has(column.id));
      if (allRemainingInline && (summary ? 1 : 0) + remaining.length <= 2) {
        nextInline = [...(summary ? [summary] : []), ...remaining];
      } else {
        nextInline = summary ? [summary] : [];
        nextDetails = remaining;
      }
    }

    return { inlineList: nextInline, details: nextDetails };
  }, [columns, visibleColumns, summaryColumn, inlineColumns, disallowDetailsRow]);

  const showDetails = !disallowDetailsRow && expanded && details.length > 0;

  return <>
    <TableRow {...row}>
      {visibleColumns.map(column => column.id === 'name' ? (
        <AdminDataTableCell key={column.id} column={column} className={indented ? styles.member : undefined}>
          {fields.name}
          {inlineList.length > 0 && (
            <div className={styles.inlineMeta} data-instance-inline-meta="">
              {inlineList.map(item => (
                <span key={item.id} className={styles.inlineMetaItem}>
                  <span className={styles.inlineMetaLabel}>{shortColumnLabel(item.label)}</span>
                  <span className={styles.inlineMetaValue}>{fields[item.id]}</span>
                </span>
              ))}
            </div>
          )}
          {details.length > 0 && <button data-instance-details="" className={styles.toggle} type="button"
            aria-expanded={showDetails} aria-controls={showDetails ? detailsId : undefined}
            aria-label={`${showDetails ? '收起' : '展开'}字段 ${name}`} onClick={() => setExpanded(current => !current)}>
            {showDetails ? '收起' : `其余 ${details.length} 项`}
            {showDetails ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
          </button>}
        </AdminDataTableCell>
      ) : <AdminDataTableCell key={column.id} column={column}>{fields[column.id]}</AdminDataTableCell>)}
    </TableRow>
    {showDetails && <TableRow id={detailsId} data-row-kind="details" className="bg-muted/20">
      <TableCell colSpan={visibleColumns.length} className="whitespace-normal">
        <dl className={styles.details}>
          {details.map(column => <div key={column.id}><dt>{column.label}</dt><dd>{fields[column.id]}</dd></div>)}
        </dl>
      </TableCell>
    </TableRow>}
  </>;
});

export function BatchCountTag({ count, total, unit }: { count: number; total: number; unit: '套' | '台' | '个' }) {
  const isFull = count === total;
  const label = isFull ? `${total} ${unit}` : `${count}/${total} ${unit}`;
  const title = isFull ? `共 ${total} ${unit}` : `当前 ${count} ${unit} / 批次 ${total} ${unit}`;
  return (
    <span className={styles.batchCountTag} data-slot="batch-count-tag" title={title}>
      {label}
    </span>
  );
}

export function StatusCountBadges({
  entries,
  tooltipByStatus,
}: {
  entries: RangeBatchStatusEntry[];
  tooltipByStatus?: Partial<Record<string, string>>;
}) {
  if (!entries.length) {
    return <span className="text-muted-foreground">暂无</span>;
  }
  return (
    <div className={styles.batchStatusBadges} data-slot="batch-status-badges">
      {entries.map(entry => {
        const badge = (
          <Badge
            key={entry.status}
            aria-label={`状态：${entry.label}，${entry.count} 项`}
            data-status={entry.status}
            variant={entry.variant}
          >
            {entry.label} · {entry.count}
          </Badge>
        );
        const tooltip = tooltipByStatus?.[entry.status];
        if (!tooltip) {
          return badge;
        }
        return (
          <Tooltip key={entry.status}>
            <TooltipTrigger asChild>
              <span className="inline-flex">{badge}</span>
            </TooltipTrigger>
            <TooltipContent className="max-w-sm break-words whitespace-normal" sideOffset={6}>
              {tooltip}
            </TooltipContent>
          </Tooltip>
        );
      })}
    </div>
  );
}

export function BatchStatusBadges({ instances }: { instances: RangeInstance[] }) {
  return <StatusCountBadges entries={rangeBatchStatusEntries(instances)} />;
}

export function CompactTimeRange({
  startAt,
  endAt,
  canReadEnd = true,
  unavailableNode,
}: {
  startAt?: string | null;
  endAt?: string | null;
  canReadEnd?: boolean;
  unavailableNode?: ReactNode;
}) {
  if (!canReadEnd && unavailableNode) {
    const startMinute = formatCompactMinute(startAt);
    if (!startMinute) return <>{unavailableNode}</>;
    return (
      <span className={styles.compactTimeRangeInline}>
        <span className="shrink-0">{startMinute} ~</span>
        {unavailableNode}
      </span>
    );
  }
  const { display, full } = formatCompactTimeRange(startAt, endAt);
  if (!full) {
    return <AdminDataTableText>{display}</AdminDataTableText>;
  }
  return <AdminDataTableText tooltipContent={full}>{display}</AdminDataTableText>;
}
