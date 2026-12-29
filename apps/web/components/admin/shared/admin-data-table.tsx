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
  disableColumnCollapse?: boolean;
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
  title?: string;
  tooltipContent?: ReactNode;
}

const columnPriorityOrder = { primary: 0, secondary: 1, tertiary: 2, detail: 3 } as const;
const COMPACT_ADAPTIVE_BREAKPOINT_PX = 640;
type ColumnLevel = AdminDataColumn['priority'];

function columnMinToken(column: AdminDataColumn) {
  return column.minWidth ?? (column.width?.endsWith('%') ? '7rem' : column.width === 'auto' ? '14rem' : column.width ?? '14rem');
}

function resolveAdaptiveColumnLevel(availableWidth: number): ColumnLevel {
  if (availableWidth >= COMPACT_ADAPTIVE_BREAKPOINT_PX) return 'detail';
  return availableWidth < 420 ? 'primary' : 'secondary';
}

const themeListeners = new Set<() => void>();
let sharedThemeObserver: MutationObserver | undefined;

function subscribeThemeChange(listener: () => void) {
  if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return () => {};
  themeListeners.add(listener);
  if (!sharedThemeObserver) {
    sharedThemeObserver = new MutationObserver(() => {
      for (const callback of themeListeners) callback();
    });
    sharedThemeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-platform-theme'] });
  }
  return () => {
    themeListeners.delete(listener);
    if (themeListeners.size === 0 && sharedThemeObserver) {
      sharedThemeObserver.disconnect();
      sharedThemeObserver = undefined;
    }
  };
}

const resizeListeners = new WeakMap<Element, Set<() => void>>();
let sharedResizeObserver: ResizeObserver | undefined;

function observeResize(element: HTMLElement, listener: () => void) {
  if (typeof ResizeObserver === 'undefined') return () => {};
  let listeners = resizeListeners.get(element);
  if (!listeners) {
    listeners = new Set();
    resizeListeners.set(element, listeners);
  }
  const shouldObserve = listeners.size === 0;
  listeners.add(listener);
  sharedResizeObserver ??= new ResizeObserver((entries) => {
    for (const entry of entries) {
      const callbacks = resizeListeners.get(entry.target);
      if (!callbacks) continue;
      for (const callback of callbacks) callback();
    }
  });
  if (shouldObserve) sharedResizeObserver.observe(element);
  return () => {
    const current = resizeListeners.get(element);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      resizeListeners.delete(element);
      sharedResizeObserver?.unobserve(element);
    }
  };
}

function useTableWidth(responsive: boolean, disableColumnCollapse: boolean) {
  const frame = useRef<HTMLDivElement>(null);
  const [level, setLevel] = useState<ColumnLevel>('detail');
  const [isHorizontalOverflow, setIsHorizontalOverflow] = useState(false);
  const [isDataDense, setIsDataDense] = useState(false);

  useLayoutEffect(() => {
    const frameEl = frame.current;
    if (!frameEl) return;
    const scrollContainer = frameEl.closest<HTMLElement>('.admin-table-scroll')
      ?? frameEl.querySelector<HTMLElement>('[data-slot="table-container"]')
      ?? frameEl;
    const tableEl = frameEl.querySelector<HTMLElement>('[data-slot="table"]');
    let lastWidth = -1;
    let lastScrollWidth = -1;
    let lastTheme: string | undefined;

    function measure(force = false) {
      const width = scrollContainer.clientWidth;
      if (!width) return;
      const scrollWidth = scrollContainer.scrollWidth;
      const theme = document.documentElement.dataset.platformTheme;
      if (!force && width === lastWidth && scrollWidth === lastScrollWidth && theme === lastTheme) return;
      lastWidth = width;
      lastScrollWidth = scrollWidth;
      lastTheme = theme;
      const dense = theme === 'data-dense';
      setIsDataDense((current) => (current === dense ? current : dense));
      const overflowing = scrollWidth > width + 1;
      setIsHorizontalOverflow((current) => (current === overflowing ? current : overflowing));
      if (responsive && !disableColumnCollapse) {
        const next = resolveAdaptiveColumnLevel(width);
        setLevel((current) => (current === next ? current : next));
      }
    }

    measure(true);
    const stopScrollResize = observeResize(scrollContainer, () => measure(false));
    const stopTableResize = tableEl ? observeResize(tableEl, () => measure(false)) : () => {};
    const stopTheme = subscribeThemeChange(() => measure(true));
    return () => {
      stopScrollResize();
      stopTableResize();
      stopTheme();
    };
  }, [responsive, disableColumnCollapse]);

  return {
    frame,
    level: disableColumnCollapse ? 'detail' as const : responsive ? level : 'primary' as const,
    isHorizontalOverflow,
    isDataDense,
  };
}

function rangeColumnWidth(column: AdminDataColumn, width: string) {
  if (width.endsWith('%')) return width;
  if (column.id === 'actions' || column.id === 'action') return column.minWidth ?? ADMIN_TABLE_WIDTHS.rangeActions;
  if (width === 'auto') return width;
  return `calc(${width} * var(--range-column-scale, 1))`;
}

function normalizeVisiblePercentWidths(
  visibleColumns: readonly AdminDataColumn[],
  preserveActionShareInDense = false,
): Map<string, string> | null {
  if (visibleColumns.length === 0 || !visibleColumns.every((column) => column.width?.endsWith('%'))) return null;
  const hasActionColumn = preserveActionShareInDense
    && visibleColumns.some((column) => column.id === 'actions' || column.id === 'action');
  const parsed = visibleColumns.map((column) => {
    const raw = parseFloat(column.width!);
    if (!Number.isFinite(raw) || raw <= 0) return NaN;
    return !hasActionColumn || column.id === 'actions' || column.id === 'action' ? raw : raw * 0.83;
  });
  if (parsed.some((value) => !Number.isFinite(value) || value <= 0)) return null;
  const total = parsed.reduce((sum, value) => sum + value, 0);
  if (!hasActionColumn && Math.abs(total - 100) <= 0.01) return null;
  const flexIndex = Math.max(
    0,
    visibleColumns.findIndex((column) => column.priority === 'primary' && !['selection', 'selected', 'actions', 'action'].includes(column.id)),
  );
  const normalized = parsed.map((value) => Math.round((value / total) * 10000) / 100);
  const sumWithoutFlex = normalized.reduce((sum, value, index) => (index === flexIndex ? sum : sum + value), 0);
  normalized[flexIndex] = Math.max(0.01, Math.round((100 - sumWithoutFlex) * 100) / 100);
  return new Map(visibleColumns.map((column, index) => [column.id, `${normalized[index]}%`]));
}

export function AdminDataTable({
  label,
  columns,
  children,
  contentVersion,
  isRefreshing = false,
  rangeDirectory = false,
  disableColumnCollapse = false,
}: AdminDataTableProps) {
  const responsive = columns.some((column) => column.priority !== 'primary');
  const { frame, level, isHorizontalOverflow, isDataDense } = useTableWidth(responsive, disableColumnCollapse);
  const visibleColumns = useMemo(
    () => (responsive && !disableColumnCollapse
      ? columns.filter((column) => columnPriorityOrder[column.priority] <= columnPriorityOrder[level])
      : columns),
    [columns, disableColumnCollapse, level, responsive],
  );
  const minimumWidths = useMemo(
    () => Object.fromEntries(Object.entries(columnPriorityOrder).map(([priority, minimum]) => [
      `--admin-table-min-${priority}`,
      `calc(${columns
        .filter((column) => columnPriorityOrder[column.priority] <= minimum)
        .map((column) => (rangeDirectory ? rangeColumnWidth(column, columnMinToken(column)) : columnMinToken(column)))
        .join(' + ') || '0px'})`,
    ])) as CSSProperties,
    [columns, rangeDirectory],
  );
  const normalizedPercents = useMemo(
    () => normalizeVisiblePercentWidths(visibleColumns, rangeDirectory && isDataDense),
    [visibleColumns, rangeDirectory, isDataDense],
  );
  const degradedMixed = !normalizedPercents
    && responsive
    && visibleColumns.length < columns.length
    && visibleColumns.some((column) => column.width?.endsWith('%'));
  const degradedFlexColumnId = degradedMixed
    ? (visibleColumns.find((column) => column.priority === 'primary' && !['selection', 'selected', 'actions', 'action'].includes(column.id))?.id
      ?? visibleColumns[0]?.id)
    : undefined;

  return (
    <TooltipProvider>
      <div
        ref={frame}
        className="relative w-full overflow-hidden"
        data-column-level={level}
        data-horizontal-overflow={isHorizontalOverflow || undefined}
        data-refreshing={isRefreshing || undefined}
        data-slot="admin-data-table-frame"
        data-range-directory={rangeDirectory || undefined}
        style={minimumWidths}
      >
        <span aria-hidden="true" className="admin-data-table-refresh-indicator" />
        <Table aria-busy={isRefreshing || undefined} aria-label={label} className="w-full min-w-full table-fixed" visibleColumnCount={visibleColumns.length}>
          <colgroup>
            {visibleColumns.map((column) => {
              let width: string | undefined;
              if (normalizedPercents) {
                width = normalizedPercents.get(column.id);
              } else if (degradedMixed && column.width?.endsWith('%')) {
                width = column.id === degradedFlexColumnId
                  ? 'auto'
                  : (rangeDirectory ? rangeColumnWidth(column, columnMinToken(column)) : columnMinToken(column));
              } else {
                width = rangeDirectory ? rangeColumnWidth(column, column.width ?? 'auto') : column.width ?? column.minWidth;
              }
              return (
                <col
                  data-column-priority={column.priority}
                  data-dense-column={column.id}
                  data-proportional={width?.endsWith('%') || undefined}
                  key={column.id}
                  style={width ? { width, '--admin-column-width': width } as CSSProperties : undefined}
                />
              );
            })}
          </colgroup>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              {columns.map((column) => (
                <TableHead
                  data-column-id={column.id}
                  data-column-priority={column.priority}
                  data-align={column.align}
                  className={cn('min-w-0 overflow-hidden break-words whitespace-normal', column.align === 'right' && 'text-right')}
                  key={column.id}
                >
                  {column.header ?? column.label}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody className={contentVersion === undefined ? undefined : 'admin-data-table-body-enter'} key={contentVersion}>
            {children(columns, visibleColumns)}
          </TableBody>
        </Table>
      </div>
    </TooltipProvider>
  );
}

export const AdminDataTableText = memo(function AdminDataTableText({ children, asChild = false, className, title, tooltipContent }: AdminDataTableTextProps) {
  const hasExplicitTooltip = tooltipContent !== undefined;
  const [isOverflowing, setIsOverflowing] = useState(false);
  const measuredOverflow = useRef(false);
  const measuredWidth = useRef(-1);
  const measuredTheme = useRef<string | undefined>(undefined);
  const activated = useRef(false);
  const element = useRef<HTMLElement | null>(null);
  const stopObserving = useRef<(() => void) | undefined>(undefined);
  const previousContent = useRef(children);

  const measure = useCallback((force = false) => {
    const text = element.current;
    if (!text) return;
    const width = text.clientWidth;
    if (width === 0) {
      measuredWidth.current = -1;
      return;
    }
    const theme = typeof document !== 'undefined' ? document.documentElement.dataset.platformTheme : undefined;
    if (!force && measuredWidth.current === width && measuredTheme.current === theme) return;
    measuredWidth.current = width;
    measuredTheme.current = theme;
    const overflowing = text.scrollWidth > width;
    if (measuredOverflow.current === overflowing) return;
    measuredOverflow.current = overflowing;
    if (overflowing) activated.current = true;
    setIsOverflowing(overflowing);
  }, []);

  const textRef = useCallback((next: HTMLElement | null) => {
    stopObserving.current?.();
    element.current = next;
    measuredWidth.current = -1;
    measuredTheme.current = undefined;
    if (!next || hasExplicitTooltip) {
      stopObserving.current = undefined;
      return;
    }
    const stopOverflow = observeResize(next, () => measure(false));
    const stopTheme = subscribeThemeChange(() => measure(true));
    if (typeof ResizeObserver === 'undefined') measure(true);
    stopObserving.current = () => {
      stopOverflow();
      stopTheme();
    };
  }, [hasExplicitTooltip, measure]);

  useLayoutEffect(() => {
    if (previousContent.current !== children && !hasExplicitTooltip) measure(true);
    previousContent.current = children;
  }, [children, hasExplicitTooltip, measure]);

  const showTooltip = hasExplicitTooltip || isOverflowing;
  const Text = asChild ? Slot.Root : 'span';
  const text = (
    <Text data-slot="admin-data-table-text" className={cn('block min-w-0 truncate', className)} ref={textRef} title={title} tabIndex={showTooltip && !asChild ? 0 : undefined}>
      {children}
    </Text>
  );

  if (!asChild && !hasExplicitTooltip && !activated.current && (typeof children === 'string' || typeof children === 'number')) return text;
  const label = asChild && isValidElement<{ children?: ReactNode }>(children) ? children.props.children : children;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{text}</TooltipTrigger>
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

export function AdminDataTableState({ columns, title, description, variant, action, onRetry }: AdminDataTableStateProps) {
  if (variant === 'empty') return <TableEmptyState columnCount={columns.length} title={title} description={description} action={action} />;
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell className="px-3 py-4 whitespace-normal" colSpan={columns.length}>
        <AsyncContentState action={action} description={description} onRetry={onRetry} title={title} variant="error" />
      </TableCell>
    </TableRow>
  );
}

export function TableEmptyState({ columnCount, title, description, action }: {
  columnCount: number; title: string; description?: string; action?: ReactNode;
}) {
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell colSpan={columnCount} className="whitespace-normal">
        <AsyncContentState variant="empty" title={title} description={description} action={action} />
      </TableCell>
    </TableRow>
  );
}

export function AdminDataTableRevalidationNotice({ columns, description, onRetry, retryAriaLabel }: AdminDataTableRevalidationNoticeProps) {
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell className="px-3 py-2" colSpan={columns.length}>
        <AdminNotice
          tone="warning"
          role="alert"
          actions={onRetry ? <Button aria-label={retryAriaLabel} onClick={onRetry} size="sm" type="button" variant="outline">重试加载</Button> : null}
        >
          <span>{description}</span>
          <span> 正在显示上次成功加载的数据。</span>
        </AdminNotice>
      </TableCell>
    </TableRow>
  );
}
