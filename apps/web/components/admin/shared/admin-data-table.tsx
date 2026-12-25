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
const fallbackColumnRem = 14;
const COMPACT_ADAPTIVE_BREAKPOINT_PX = 640;
type ColumnLevel = AdminDataColumn['priority'];

type CssLengthContext = {
  rootFontSize: number;
  containerWidth: number;
  viewportWidth: number;
  style: CSSStyleDeclaration | null;
  overrides: Readonly<Record<string, string>>;
};

function splitCssArgs(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < value.length; index += 1) {
    const ch = value[index];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(value.slice(start).trim());
  return parts;
}

function findMatchingParen(value: string, openIndex: number): number {
  let depth = 0;
  for (let index = openIndex; index < value.length; index += 1) {
    if (value[index] === '(') depth += 1;
    else if (value[index] === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function evaluateCssExpression(expression: string, context: CssLengthContext, depth = 0): number | null {
  if (depth > 8) return null;
  const input = expression.trim();
  if (!input) return null;

  let index = 0;
  const skipWhitespace = () => {
    while (index < input.length && /\s/.test(input[index])) index += 1;
  };

  function parseAddSub(): number | null {
    let left = parseMulDiv();
    if (left === null) return null;
    while (true) {
      skipWhitespace();
      const op = input[index];
      if (op !== '+' && op !== '-') break;
      index += 1;
      const right = parseMulDiv();
      if (right === null) return null;
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }

  function parseMulDiv(): number | null {
    let left = parseUnary();
    if (left === null) return null;
    while (true) {
      skipWhitespace();
      const op = input[index];
      if (op !== '*' && op !== '/') break;
      index += 1;
      const right = parseUnary();
      if (right === null || (op === '/' && right === 0)) return null;
      left = op === '*' ? left * right : left / right;
    }
    return left;
  }

  function parseUnary(): number | null {
    skipWhitespace();
    if (input[index] === '+') {
      index += 1;
      return parseUnary();
    }
    if (input[index] === '-') {
      index += 1;
      const value = parseUnary();
      return value === null ? null : -value;
    }
    return parsePrimary();
  }

  function parsePrimary(): number | null {
    skipWhitespace();
    if (input[index] === '(') {
      const close = findMatchingParen(input, index);
      if (close === -1) return null;
      const inner = evaluateCssExpression(input.slice(index + 1, close), context, depth + 1);
      index = close + 1;
      return inner;
    }

    const fnMatch = input.slice(index).match(/^([a-zA-Z_-]+)\(/);
    if (fnMatch) {
      const name = fnMatch[1].toLowerCase();
      const open = index + fnMatch[1].length;
      const close = findMatchingParen(input, open);
      if (close === -1) return null;
      const rawArgs = input.slice(open + 1, close);
      index = close + 1;

      if (name === 'calc') {
        return evaluateCssExpression(rawArgs, context, depth + 1);
      }
      if (name === 'var') {
        const commaIndex = rawArgs.indexOf(',');
        const propName = (commaIndex === -1 ? rawArgs : rawArgs.slice(0, commaIndex)).trim();
        const fallback = commaIndex === -1 ? '' : rawArgs.slice(commaIndex + 1).trim();
        const resolved = context.overrides[propName] ?? context.style?.getPropertyValue(propName).trim() ?? '';
        if (resolved) {
          const parsed = evaluateCssExpression(resolved, context, depth + 1);
          if (parsed !== null) return parsed;
        }
        return fallback ? evaluateCssExpression(fallback, context, depth + 1) : null;
      }
      const args = splitCssArgs(rawArgs).map(part => evaluateCssExpression(part, context, depth + 1));
      if (args.some(value => value === null)) return null;
      const values = args as number[];
      if (name === 'min') return Math.min(...values);
      if (name === 'max') return Math.max(...values);
      if (name === 'clamp' && values.length === 3) return Math.min(values[2], Math.max(values[0], values[1]));
      return null;
    }

    const numMatch = input.slice(index).match(/^(\d+(?:\.\d+)?|\.\d+)(rem|px|cqw|cqi|vw|%)?/i);
    if (!numMatch) return null;
    index += numMatch[0].length;
    const numeric = parseFloat(numMatch[1]);
    const unit = numMatch[2]?.toLowerCase() ?? '';
    if (!unit || unit === 'px') return numeric;
    if (unit === 'rem') return numeric * context.rootFontSize;
    if (unit === 'cqw' || unit === 'cqi') return (numeric * context.containerWidth) / 100;
    if (unit === 'vw') return (numeric * context.viewportWidth) / 100;
    if (unit === '%') return (numeric * context.containerWidth) / 100;
    return null;
  }

  const result = parseAddSub();
  skipWhitespace();
  return result !== null && Number.isFinite(result) && index === input.length ? result : null;
}

function columnMinToken(column: AdminDataColumn) {
  return column.minWidth ?? (column.width?.endsWith('%') ? '7rem' : column.width === 'auto' ? `${fallbackColumnRem}rem` : column.width ?? `${fallbackColumnRem}rem`);
}

function resolveColumnRequiredWidthPx(
  column: AdminDataColumn,
  rangeDirectory: boolean,
  isDataDense: boolean,
  context: CssLengthContext,
) {
  const fallbackPx = fallbackColumnRem * context.rootFontSize;
  const minExpr = columnMinToken(column);
  const rawMinPx = evaluateCssExpression(minExpr, context) ?? fallbackPx;
  const hasFixedWidth = Boolean(column.width && column.width !== 'auto' && !column.width.endsWith('%'));
  const fixedWidthPx = hasFixedWidth ? (evaluateCssExpression(column.width!, context) ?? rawMinPx) : rawMinPx;
  const basePx = Math.max(rawMinPx, fixedWidthPx);

  if (rangeDirectory) {
    const scaledMinPx = evaluateCssExpression(rangeColumnWidth(column, minExpr), context);
    const scaledFixedPx = hasFixedWidth ? evaluateCssExpression(rangeColumnWidth(column, column.width!), context) : null;
    if (scaledMinPx !== null || scaledFixedPx !== null) {
      return Math.max(scaledMinPx ?? 0, scaledFixedPx ?? 0);
    }
  }

  if (isDataDense) {
    if (column.id === 'actions' || column.id === 'action') return basePx;
    if (column.id === 'timeRange' || column.id === 'time-range') {
      return Math.max(11 * context.rootFontSize, basePx * 0.83);
    }
    if (/(?:At|-at)$/.test(column.id) || column.id === 'created' || column.id === 'expiry') {
      return Math.max(9.75 * context.rootFontSize, basePx * 0.83);
    }
    if (column.id === 'credentials') {
      return Math.max(10.75 * context.rootFontSize, basePx * 0.83);
    }
    if (column.id === 'account') {
      return Math.max(10 * context.rootFontSize, basePx * 0.83);
    }
    if (column.id === 'public-ip' || column.id === 'dnatPublicIp') {
      return Math.max(8.75 * context.rootFontSize, basePx * 0.83);
    }
    if (column.id === 'duration') {
      return Math.max(7.5 * context.rootFontSize, basePx * 0.83);
    }
    if (column.id === 'createdBy' || column.id === 'created-by') {
      return Math.max(6.25 * context.rootFontSize, basePx * 0.83);
    }
    return basePx * 0.83;
  }

  return basePx;
}

function resolveAdaptiveColumnLevel(
  columns: readonly AdminDataColumn[],
  rangeDirectory: boolean,
  availableWidth: number,
  frameEl: HTMLElement,
): ColumnLevel {
  // Desktop, shrunk-window, and tablet widths keep every business column visible and scroll horizontally instead of collapsing columns into hidden detail rows.
  if (availableWidth >= COMPACT_ADAPTIVE_BREAKPOINT_PX) {
    return 'detail';
  }
  const rootFontSize = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const style = getComputedStyle(frameEl);
  const isDataDense = document.documentElement.dataset.platformTheme === 'data-dense';
  const rawRangeScale = parseFloat(style.getPropertyValue('--range-column-scale'));
  const effectiveRangeScale = Number.isFinite(rawRangeScale) && rawRangeScale > 0
    ? rawRangeScale
    : (rangeDirectory && isDataDense ? 0.83 : 1);
  const context: CssLengthContext = {
    rootFontSize,
    containerWidth: availableWidth,
    viewportWidth: window.innerWidth || availableWidth,
    style,
    overrides: rangeDirectory ? { '--range-column-scale': String(effectiveRangeScale) } : {},
  };

  // Evaluate each column's required width once and accumulate by priority bucket.
  const scaledBuckets = [0, 0, 0, 0];
  const unscaledBuckets = [0, 0, 0, 0];
  const present = new Set<ColumnLevel>();
  const needsUnscaledFloor = !rangeDirectory && isDataDense;
  for (const column of columns) {
    present.add(column.priority);
    const bucket = columnPriorityOrder[column.priority];
    scaledBuckets[bucket] += resolveColumnRequiredWidthPx(column, rangeDirectory, isDataDense, context);
    if (needsUnscaledFloor) {
      const minExpr = columnMinToken(column);
      unscaledBuckets[bucket] += evaluateCssExpression(minExpr, context) ?? fallbackColumnRem * rootFontSize;
    }
  }

  function requiredWidthFor(level: ColumnLevel) {
    const maxBucket = columnPriorityOrder[level];
    let scaledSum = 0;
    let unscaledSum = 0;
    for (let bucket = 0; bucket <= maxBucket; bucket += 1) {
      scaledSum += scaledBuckets[bucket]!;
      if (needsUnscaledFloor) unscaledSum += unscaledBuckets[bucket]!;
    }
    return needsUnscaledFloor ? Math.max(scaledSum, unscaledSum * 0.83) : scaledSum;
  }

  if (Math.ceil(requiredWidthFor('detail')) <= availableWidth) {
    return 'detail';
  }

  for (const candidate of ['tertiary', 'secondary'] as const) {
    if (present.has(candidate) && Math.ceil(requiredWidthFor(candidate)) <= availableWidth) {
      return candidate;
    }
  }
  return 'primary';
}

const themeListeners = new Set<() => void>();
let sharedThemeObserver: MutationObserver | undefined;

function subscribeThemeChange(listener: () => void) {
  if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') {
    return () => {};
  }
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

const tableViewportListeners = new WeakMap<Element, Set<() => void>>();
let sharedTableResizeObserver: ResizeObserver | undefined;

function observeTableViewport(viewport: HTMLElement, listener: () => void) {
  if (typeof ResizeObserver === 'undefined') {
    return () => {};
  }
  let listeners = tableViewportListeners.get(viewport);
  if (!listeners) {
    listeners = new Set();
    tableViewportListeners.set(viewport, listeners);
  }
  const shouldObserve = listeners.size === 0;
  listeners.add(listener);
  sharedTableResizeObserver ??= new ResizeObserver(entries => {
    for (const entry of entries) {
      const callbacks = tableViewportListeners.get(entry.target);
      if (!callbacks) continue;
      for (const callback of callbacks) callback();
    }
  });
  if (shouldObserve) sharedTableResizeObserver.observe(viewport);
  return () => {
    const current = tableViewportListeners.get(viewport);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      tableViewportListeners.delete(viewport);
      sharedTableResizeObserver?.unobserve(viewport);
    }
  };
}

function useTableWidth(
  responsive: boolean,
  columns: readonly AdminDataColumn[],
  rangeDirectory: boolean,
  disableColumnCollapse: boolean,
) {
  const frame = useRef<HTMLDivElement>(null);
  const [level, setLevel] = useState<ColumnLevel>('detail');
  const [isHorizontalOverflow, setIsHorizontalOverflow] = useState(false);
  const [isDataDense, setIsDataDense] = useState(false);
  useLayoutEffect(() => {
    if (!frame.current) return;
    const frameEl = frame.current;
    const scrollContainer = frameEl.closest<HTMLElement>('.admin-table-scroll')
      ?? frameEl.querySelector<HTMLElement>('[data-slot="table-container"]')
      ?? frameEl;
    const tableEl = frameEl.querySelector<HTMLElement>('[data-slot="table"]');
    let lastWidth = -1;
    let lastScrollWidth = -1;
    let lastViewportWidth = -1;
    let lastTheme: string | undefined;

    function measure(force = false) {
      const width = scrollContainer.clientWidth;
      if (!width) return;
      const scrollWidth = scrollContainer.scrollWidth;
      const viewportWidth = window.innerWidth || width;
      const theme = document.documentElement.dataset.platformTheme;
      // Short-circuit vertical-only resizes or redundant observer ticks before getComputedStyle/CSS parsing.
      if (!force && width === lastWidth && scrollWidth === lastScrollWidth && viewportWidth === lastViewportWidth && theme === lastTheme) {
        return;
      }
      lastWidth = width;
      lastScrollWidth = scrollWidth;
      lastViewportWidth = viewportWidth;
      lastTheme = theme;
      const dense = theme === 'data-dense';
      setIsDataDense(current => (current === dense ? current : dense));
      const overflowing = scrollWidth > width + 1;
      setIsHorizontalOverflow(current => (current === overflowing ? current : overflowing));
      if (responsive && !disableColumnCollapse) {
        const next = resolveAdaptiveColumnLevel(columns, rangeDirectory, width, frameEl);
        setLevel(current => (current === next ? current : next));
      }
    }

    measure(true);
    const stopScrollResize = observeTableViewport(scrollContainer, () => measure(false));
    const stopTableResize = tableEl ? observeTableViewport(tableEl, () => measure(false)) : () => {};
    const stopTheme = subscribeThemeChange(() => measure(true));
    return () => {
      stopScrollResize();
      stopTableResize();
      stopTheme();
    };
  }, [responsive, disableColumnCollapse, columns, rangeDirectory]);
  return {
    frame,
    level: disableColumnCollapse ? 'detail' as const : responsive ? level : 'primary' as const,
    isHorizontalOverflow,
    isDataDense,
  };
}

const overflowMeasurements = new WeakMap<Element, (force?: boolean) => void>();
let overflowObserver: ResizeObserver | undefined;

function observeOverflow(element: HTMLElement, measure: (force?: boolean) => void) {
  if (typeof ResizeObserver === 'undefined') {
    measure(true);
    return;
  }
  overflowObserver ??= new ResizeObserver(entries => {
    for (const entry of entries) overflowMeasurements.get(entry.target)?.(false);
  });
  overflowMeasurements.set(element, measure);
  overflowObserver.observe(element);
  return () => {
    overflowMeasurements.delete(element);
    overflowObserver?.unobserve(element);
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
  if (visibleColumns.length === 0 || !visibleColumns.every(column => column.width?.endsWith('%'))) {
    return null;
  }
  const hasActionColumn = preserveActionShareInDense
    && visibleColumns.some(column => column.id === 'actions' || column.id === 'action');
  const parsed = visibleColumns.map(column => {
    const raw = parseFloat(column.width!);
    if (!Number.isFinite(raw) || raw <= 0) return NaN;
    if (!hasActionColumn) return raw;
    return (column.id === 'actions' || column.id === 'action') ? raw : raw * 0.83;
  });
  if (parsed.some(value => !Number.isFinite(value) || value <= 0)) {
    return null;
  }
  const total = parsed.reduce((sum, value) => sum + value, 0);
  if (!hasActionColumn && Math.abs(total - 100) <= 0.01) {
    return null;
  }
  const flexIndex = Math.max(
    0,
    visibleColumns.findIndex(column => column.priority === 'primary' && column.id !== 'selection' && column.id !== 'selected' && column.id !== 'actions' && column.id !== 'action'),
  );
  const normalized = parsed.map(value => Math.round((value / total) * 10000) / 100);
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
  const responsive = columns.some(column => column.priority !== 'primary');
  const { frame, level, isHorizontalOverflow, isDataDense } = useTableWidth(responsive, columns, rangeDirectory, disableColumnCollapse);
  const visibleColumns = useMemo(() => (responsive && !disableColumnCollapse)
    ? columns.filter(column => columnPriorityOrder[column.priority] <= columnPriorityOrder[level])
    : columns, [columns, disableColumnCollapse, level, responsive]);
  const minimumWidths = useMemo(() => Object.fromEntries(Object.entries(columnPriorityOrder).map(([priority, minimum]) => [
    `--admin-table-min-${priority}`,
    `calc(${columns.filter(column => columnPriorityOrder[column.priority] <= minimum)
      .map(column => {
        const min = columnMinToken(column);
        return rangeDirectory ? rangeColumnWidth(column, min) : min;
      }).join(' + ') || '0px'})`,
  ])) as CSSProperties, [columns, rangeDirectory]);
  const normalizedPercents = useMemo(
    () => normalizeVisiblePercentWidths(visibleColumns, rangeDirectory && isDataDense),
    [visibleColumns, rangeDirectory, isDataDense],
  );
  const degradedMixed = !normalizedPercents
    && responsive
    && visibleColumns.length < columns.length
    && visibleColumns.some(column => column.width?.endsWith('%'));
  const degradedFlexColumnId = degradedMixed
    ? (visibleColumns.find(column => column.priority === 'primary' && column.id !== 'selection' && column.id !== 'selected' && column.id !== 'actions' && column.id !== 'action')?.id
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
                if (column.id === degradedFlexColumnId) {
                  width = 'auto';
                } else {
                  const min = columnMinToken(column);
                  width = rangeDirectory ? rangeColumnWidth(column, min) : min;
                }
              } else {
                width = rangeDirectory ? rangeColumnWidth(column, column.width ?? 'auto') : column.width ?? column.minWidth;
              }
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
      // Reset cached dimensions when hidden (e.g., AdminPageCache) so re-showing remeasures.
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
    const stopOverflow = observeOverflow(next, measure);
    const stopTheme = subscribeThemeChange(() => measure(true));
    stopObserving.current = () => {
      stopOverflow?.();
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
