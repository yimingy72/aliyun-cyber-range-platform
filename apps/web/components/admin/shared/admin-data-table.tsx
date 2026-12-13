'use client';

import { type ComponentProps, type CSSProperties, type ReactNode, isValidElement, memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Slot } from 'radix-ui';

import { AsyncContentState } from '@/components/admin/shared/async-content-state';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { AdminNotice } from './admin-notice';

const imageNameWidth = 'clamp(12rem, 18vw, 22rem)';
export const ADMIN_TABLE_WIDTHS = {
  imageName: imageNameWidth,
  imageNameWithoutType: `calc(${imageNameWidth} + 6rem)`,
  creator: '7rem',
  status: '7rem',
  dateTime: '11.5rem',
  identifier: '14rem',
  actions: '11rem',
  rangeActions: '12rem',
} as const;

export type AdminDataColumn = {
  id: string;
  label: string;
  header?: ReactNode;
  priority: 'primary' | 'secondary' | 'tertiary' | 'detail';
  align?: 'left' | 'right';
  width?: string;
  minWidth?: string;
};

interface AdminDataTableProps {
  label: string;
  columns: readonly AdminDataColumn[];
  children: (columns: readonly AdminDataColumn[], visibleColumns: readonly AdminDataColumn[]) => ReactNode;
  contentVersion?: number;
  isRefreshing?: boolean;
  rangeDirectory?: boolean;
}

interface AdminDataTableStateProps {
  columns: readonly AdminDataColumn[];
  title: string;
  description?: string;
  variant: 'empty' | 'error';
  action?: ReactNode;
  onRetry?: () => void;
}

interface AdminDataTableRevalidationNoticeProps {
  columns: readonly AdminDataColumn[];
  description: string;
  onRetry?: () => void;
  retryAriaLabel?: string;
}

interface AdminDataTableCellProps extends ComponentProps<typeof TableCell> {
  column: AdminDataColumn;
}

interface AdminDataTableTextProps {
  children: ReactNode;
  asChild?: boolean;
  className?: string;
  tooltipContent?: ReactNode;
}

const columnBreakpoints = { primary: 0, secondary: 45, tertiary: 62, detail: 80 } as const;
type ColumnLevel = AdminDataColumn['priority'];

function useTableWidth(responsive: boolean) {
  const frame = useRef<HTMLDivElement>(null);
  const [level, setLevel] = useState<ColumnLevel>('detail');
  useLayoutEffect(() => {
    if (!responsive || !frame.current) return;
    const viewport = frame.current.closest<HTMLElement>('.admin-table-scroll') ?? frame.current;
    function measure() {
      if (!viewport.clientWidth) return;
      const width = viewport.clientWidth / (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16);
      setLevel(width >= columnBreakpoints.detail ? 'detail' : width >= columnBreakpoints.tertiary ? 'tertiary'
        : width >= columnBreakpoints.secondary ? 'secondary' : 'primary');
    }
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [responsive]);
  return { frame, level: responsive ? level : 'primary' as const };
}

const overflowMeasurements = new WeakMap<Element, () => void>();
let overflowObserver: ResizeObserver | undefined;

function observeOverflow(element: HTMLElement, measure: () => void) {
  if (typeof ResizeObserver === 'undefined') {
    measure();
    return;
  }
  overflowObserver ??= new ResizeObserver(entries => {
    for (const entry of entries) overflowMeasurements.get(entry.target)?.();
  });
  overflowMeasurements.set(element, measure);
  overflowObserver.observe(element);
  return () => {
    overflowMeasurements.delete(element);
    overflowObserver?.unobserve(element);
  };
}

// The scroll frame and the fixed table must budget the same amount for each visible column.
function rangeColumnWidth(column: AdminDataColumn, width: string) {
  if (column.id === 'actions' || column.id === 'action') return column.minWidth ?? ADMIN_TABLE_WIDTHS.rangeActions;
  if (width === 'auto') return width;
  const scaled = `calc(${width} * var(--range-column-scale, 1))`;
  return /(?:At|-at)$/.test(column.id) || column.id === 'created' ? `max(10rem, ${scaled})` : scaled;
}

export function AdminDataTable({ label, columns, children, contentVersion, isRefreshing = false, rangeDirectory = false }: AdminDataTableProps) {
  const responsive = columns.some(column => column.priority !== 'primary');
  const { frame, level } = useTableWidth(responsive);
  const visibleColumns = useMemo(() => responsive
    ? columns.filter(column => columnBreakpoints[column.priority] <= columnBreakpoints[level])
    : columns, [columns, level, responsive]);
  const minimumWidths = useMemo(() => Object.fromEntries(Object.entries(columnBreakpoints).map(([priority, minimum]) => [
    `--admin-table-min-${priority}`,
    `calc(${columns.filter(column => columnBreakpoints[column.priority] <= minimum)
      .map(column => {
        const min = column.minWidth ?? (column.width?.endsWith('%') ? '7rem' : column.width === 'auto' ? '14rem' : column.width ?? '14rem');
        return rangeDirectory ? rangeColumnWidth(column, min) : min;
      }).join(' + ') || '0px'})`,
  ])) as CSSProperties, [columns, rangeDirectory]);
  return (
    <TooltipProvider>
      <div
        ref={frame}
        className="relative w-full overflow-hidden"
        data-column-level={level}
        data-refreshing={isRefreshing || undefined}
        data-slot="admin-data-table-frame"
        data-range-directory={rangeDirectory || undefined}
        style={minimumWidths}
      >
        <span aria-hidden="true" className="admin-data-table-refresh-indicator" />
        <Table aria-busy={isRefreshing || undefined} aria-label={label} className="min-w-full table-fixed" visibleColumnCount={visibleColumns.length}>
          <colgroup>
            {columns.map((column) => {
              const width = rangeDirectory ? rangeColumnWidth(column, column.width ?? 'auto') : column.width ?? column.minWidth;
              return <col
                data-column-priority={column.priority}
                data-dense-column={column.id}
                data-proportional={width?.endsWith('%') || undefined}
                key={column.id}
                style={width ? { width, '--admin-column-width': width } as CSSProperties : undefined}
              />;
            })}
          </colgroup>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              {columns.map((column) => (
                <TableHead
                  data-column-id={column.id}
                  data-column-priority={column.priority}
                  data-align={column.align}
                  className={cn(
                    'min-w-0 overflow-hidden break-words whitespace-normal',
                    column.align === 'right' && 'text-right',
                  )}
                  key={column.id}
                >
                  {column.header ?? column.label}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody
            className={contentVersion === undefined ? undefined : 'admin-data-table-body-enter'}
            key={contentVersion}
          >
            {children(columns, visibleColumns)}
          </TableBody>
        </Table>
      </div>
    </TooltipProvider>
  );
}

export const AdminDataTableText = memo(function AdminDataTableText({ children, asChild = false, className, tooltipContent }: AdminDataTableTextProps) {
  const hasExplicitTooltip = tooltipContent !== undefined;
  const [isOverflowing, setIsOverflowing] = useState(false);
  const measuredOverflow = useRef(false);
  const activated = useRef(false);
  const element = useRef<HTMLElement | null>(null);
  const stopObserving = useRef<(() => void) | undefined>(undefined);
  const previousContent = useRef(children);
  const measure = useCallback(() => {
    const text = element.current;
    if (!text) return;
    const width = text.clientWidth;
    if (width === 0) return;
    const overflowing = text.scrollWidth > width;
    if (measuredOverflow.current === overflowing) return;
    measuredOverflow.current = overflowing;
    if (overflowing) activated.current = true;
    setIsOverflowing(overflowing);
  }, []);
  const textRef = useCallback((next: HTMLElement | null) => {
    stopObserving.current?.();
    element.current = next;
    stopObserving.current = next && !hasExplicitTooltip ? observeOverflow(next, measure) : undefined;
  }, [hasExplicitTooltip, measure]);

  useLayoutEffect(() => {
    if (previousContent.current !== children && !hasExplicitTooltip) measure();
    previousContent.current = children;
  }, [children, hasExplicitTooltip, measure]);

  const showTooltip = hasExplicitTooltip || isOverflowing;
  const Text = asChild ? Slot.Root : 'span';
  const text = (
    <Text data-slot="admin-data-table-text" className={cn('block min-w-0 truncate', className)} ref={textRef} tabIndex={showTooltip && !asChild ? 0 : undefined}>
      {children}
    </Text>
  );

  // Interactive cells keep their original trigger. Plain text mounts a trigger only when it first clips.
  if (!asChild && !hasExplicitTooltip && !activated.current && (typeof children === 'string' || typeof children === 'number')) return text;
  const label = asChild && isValidElement<{ children?: ReactNode }>(children) ? children.props.children : children;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {text}
      </TooltipTrigger>
      {showTooltip ? (
        <TooltipContent className="max-w-sm break-all whitespace-normal" sideOffset={6}>
          {tooltipContent ?? label}
        </TooltipContent>
      ) : null}
    </Tooltip>
  );
});

export function AdminDataTableCell({ column, className, children, ...props }: AdminDataTableCellProps) {
  const isPlainText = typeof children === 'string' || typeof children === 'number';
  const isActionColumn = column.id === 'actions' || column.id === 'action';

  return (
    <TableCell
      data-column-id={column.id}
      data-column-priority={column.priority}
      data-align={column.align}
      data-numeric={typeof children === 'number' || undefined}
      className={cn(
        'min-w-0 overflow-hidden px-3 whitespace-nowrap',
        column.align === 'right' && 'text-right',
        isActionColumn && '[&>div]:flex-nowrap',
        className,
      )}
      {...props}
    >
      {isPlainText ? <AdminDataTableText>{children}</AdminDataTableText> : children}
    </TableCell>
  );
}

export function AdminDataTableState({
  columns,
  title,
  description,
  variant,
  action,
  onRetry,
}: AdminDataTableStateProps) {
  if (variant === 'empty') return <TableEmptyState columnCount={columns.length} title={title} description={description} action={action} />;
  return <TableRow className="hover:bg-transparent"><TableCell className="px-3 py-4 whitespace-normal" colSpan={columns.length}>
    <AsyncContentState action={action} description={description} onRetry={onRetry} title={title} variant="error" />
  </TableCell></TableRow>;
}

export function TableEmptyState({ columnCount, title, description, action }: {
  columnCount: number; title: string; description?: string; action?: ReactNode;
}) {
  return <TableRow className="hover:bg-transparent"><TableCell colSpan={columnCount} className="whitespace-normal">
    <AsyncContentState variant="empty" title={title} description={description} action={action} />
  </TableCell></TableRow>;
}

export function AdminDataTableRevalidationNotice({
  columns,
  description,
  onRetry,
  retryAriaLabel,
}: AdminDataTableRevalidationNoticeProps) {
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell className="px-3 py-2" colSpan={columns.length}>
        <AdminNotice tone="warning" role="alert" actions={onRetry ? (
            <Button aria-label={retryAriaLabel} onClick={onRetry} size="sm" type="button" variant="outline">
              重试加载
            </Button>
          ) : null}>
          <span>{description}</span>
          <span> 正在显示上次成功加载的数据。</span>
        </AdminNotice>
      </TableCell>
    </TableRow>
  );
}
