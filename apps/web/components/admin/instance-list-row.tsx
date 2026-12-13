import { type ComponentProps, type ReactNode, useId, useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { TableCell, TableRow } from '@/components/ui/table';
import { AdminDataTableCell, type AdminDataColumn } from './shared/admin-data-table';
import styles from './instance-list.module.css';

type InstanceListRowProps = ComponentProps<typeof TableRow> & {
  columns: readonly AdminDataColumn[];
  visibleColumns: readonly AdminDataColumn[];
  fields: Record<string, ReactNode>;
  name: string;
  summaryColumn?: string;
  indented?: boolean;
};

export function InstanceListRow({ columns, visibleColumns, fields, name, summaryColumn, indented, ...row }: InstanceListRowProps) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const hidden = columns.filter(column => !visibleColumns.includes(column));
  const summary = hidden.find(column => column.id === summaryColumn);
  const details = hidden.filter(column => column !== summary);
  const showDetails = expanded && details.length > 0;

  return <>
    <TableRow {...row}>
      {visibleColumns.map(column => column.id === 'name' ? (
        <AdminDataTableCell key={column.id} column={column} className={indented ? styles.member : undefined}>
          {fields.name}
          {summary && <div className={styles.summary}>{summary.label.replace(/时间$/, '')} {fields[summary.id]}</div>}
          {details.length > 0 && <button data-instance-details="" className={styles.toggle} type="button"
            aria-expanded={showDetails} aria-controls={showDetails ? detailsId : undefined}
            aria-label={`${showDetails ? '收起' : '展开'}字段 ${name}`} onClick={() => setExpanded(current => !current)}>
            {showDetails ? '收起' : '更多信息'}
            {showDetails ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
          </button>}
        </AdminDataTableCell>
      ) : <AdminDataTableCell key={column.id} column={column}>{fields[column.id]}</AdminDataTableCell>)}
    </TableRow>
    {showDetails && <TableRow id={detailsId} data-row-kind="details" className="bg-muted/20">
      <TableCell colSpan={visibleColumns.length} className="whitespace-normal">
        <dl className={styles.details}>
          <div><dt>{columns[0].label}</dt><dd>{name}</dd></div>
          {details.map(column => <div key={column.id}><dt>{column.label}</dt><dd>{fields[column.id]}</dd></div>)}
        </dl>
      </TableCell>
    </TableRow>}
  </>;
}
