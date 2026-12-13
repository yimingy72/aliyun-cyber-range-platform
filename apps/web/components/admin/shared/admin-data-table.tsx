'use client';

import { type ComponentProps, type CSSProperties, type ReactNode, isValidElement, memo, useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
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
  children: (columns: readonly AdminDataColumn[]) => ReactNode;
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

const columnLayout = {
  primary: { level: 0, cell: undefined, col: undefined },
  secondary: { level: 1, cell: 'hidden md:table-cell', col: 'hidden md:table-column' },
  tertiary: { level: 2, cell: 'hidden lg:table-cell', col: 'hidden lg:table-column' },
  detail: { level: 3, cell: 'hidden xl:table-cell', col: 'hidden xl:table-column' },
} as const;
// Match the md/lg/xl queries that show the actual headers and colgroup. Row content and table width do not change visibility.
let viewportQueries: MediaQueryList[] | undefined;
function columnBreakpoints() {
  return viewportQueries ??= [48, 64, 80].map(rem => window.matchMedia(`(min-width: ${rem}rem)`));
}
const allColumns = () => columnLayout.detail.level;
const noSubscription = () => () => {};
function currentColumnLevel() {
  return typeof window.matchMedia === 'function' ? columnBreakpoints().filter(query => query.matches).length : allColumns();
}
function subscribeColumnLevel(update: () => void) {
  if (typeof window.matchMedia !== 'function') return noSubscription();
  const queries = columnBreakpoints();
  for (const query of queries) query.addEventListener('change', update);
  return () => { for (const query of queries) query.removeEventListener('change', update); };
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
  const level = useSyncExternalStore(responsive ? subscribeColumnLevel : noSubscription, responsive ? currentColumnLevel : allColumns, allColumns);
  const visibleColumnCount = responsive ? columns.filter(column => columnLayout[column.priority].level <= level).length : columns.length;
  const minimumWidths = useMemo(() => Object.fromEntries(Object.entries(columnLayout).map(([priority, { level }]) => [
    `--admin-table-min-${priority}`,
    `calc(${columns.filter(column => columnLayout[column.priority].level <= level)
      .map(column => {
        const min = column.minWidth ?? (column.width?.endsWith('%') ? '7rem' : column.width ?? '14rem');
        return rangeDirectory ? rangeColumnWidth(column, min) : min;
      }).join(' + ') || '0px'})`,
  ])) as CSSProperties, [columns, rangeDirectory]);
  return (
    <TooltipProvider>
      <div
        className="relative w-full overflow-hidden"
        data-refreshing={isRefreshing || undefined}
        data-slot="admin-data-table-frame"
        data-range-directory={rangeDirectory || undefined}
        style={minimumWidths}
      >
        <span aria-hidden="true" className="admin-data-table-refresh-indicator" />
        <Table aria-busy={isRefreshing || undefined} aria-label={label} className="min-w-full table-fixed" visibleColumnCount={visibleColumnCount}>
          <colgroup>
            {columns.map((column) => {
              const width = rangeDirectory ? rangeColumnWidth(column, column.width ?? 'auto') : column.width ?? column.minWidth;
              return <col
                className={columnLayout[column.priority].col}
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
                  data-align={column.align}
                  className={cn(
                    'min-w-0 overflow-hidden break-words whitespace-normal',
                    columnLayout[column.priority].cell,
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
            {children(columns)}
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
      data-align={column.align}
      data-numeric={typeof children === 'number' || undefined}
      className={cn(
        'min-w-0 overflow-hidden px-3 whitespace-nowrap',
        columnLayout[column.priority].cell,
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
