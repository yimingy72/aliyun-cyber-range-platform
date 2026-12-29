'use client';

import { ContentActivity } from './shared/content-activity';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Pagination, PaginationContent, PaginationEllipsis, PaginationItem, PaginationLink, PaginationNext, PaginationPrevious } from '@/components/ui/pagination';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

export const ADMIN_PAGE_SIZE_STORAGE_KEY = 'admin-page-size';
export const ADMIN_PAGE_SIZE_OPTIONS = [20, 50, 100] as const;
export const DEFAULT_ADMIN_PAGE_SIZE = 20;

export type AdminPageSize = (typeof ADMIN_PAGE_SIZE_OPTIONS)[number];
export type VisiblePage = number | 'ellipsis-left' | 'ellipsis-right';

function parsePageSize(value: number | string | null | undefined): AdminPageSize {
  const numericValue = typeof value === 'number' ? value : Number(value);

  return ADMIN_PAGE_SIZE_OPTIONS.includes(numericValue as AdminPageSize)
    ? (numericValue as AdminPageSize)
    : DEFAULT_ADMIN_PAGE_SIZE;
}

export function getPagination(totalItems: number, currentPage: number, pageSize: number) {
  totalItems = Number.isFinite(totalItems) ? Math.max(0, Math.floor(totalItems)) : 0;
  pageSize = Number.isFinite(pageSize) && pageSize >= 1 ? Math.floor(pageSize) : DEFAULT_ADMIN_PAGE_SIZE;
  currentPage = Number.isFinite(currentPage) ? Math.floor(currentPage) : 1;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const page = Math.min(Math.max(currentPage, 1), totalPages);
  const startIndex = (page - 1) * pageSize;

  return {
    totalItems,
    page,
    totalPages,
    startIndex,
    endIndex: startIndex + pageSize,
    itemStart: totalItems === 0 ? 0 : startIndex + 1,
    itemEnd: Math.min(startIndex + pageSize, totalItems),
  };
}

export function buildVisiblePages(totalPages: number, currentPage: number): VisiblePage[] {
  const { page, totalPages: count } = getPagination(totalPages, currentPage, 1);
  if (count <= 7) return Array.from({ length: count }, (_, index) => index + 1);
  if (page <= 4) return [1, 2, 3, 4, 5, 'ellipsis-right', count];
  if (page >= count - 3) return [1, 'ellipsis-left', count - 4, count - 3, count - 2, count - 1, count];
  return [1, 'ellipsis-left', page - 1, page, page + 1, 'ellipsis-right', count];
}

export function savedAdminPageSize() {
  return typeof window === 'undefined' ? DEFAULT_ADMIN_PAGE_SIZE : parsePageSize(window.localStorage.getItem(ADMIN_PAGE_SIZE_STORAGE_KEY));
}

export function useAdminPageSize(initialSize?: number) {
  const [pageSize, setPageSizeState] = useState<AdminPageSize>(() => {
    if (ADMIN_PAGE_SIZE_OPTIONS.includes(initialSize as AdminPageSize)) return initialSize as AdminPageSize;
    // The authenticated list mounts after hydration, so the first query can use the saved size.
    return savedAdminPageSize();
  });

  useEffect(() => {
    const savedPageSize = window.localStorage.getItem(ADMIN_PAGE_SIZE_STORAGE_KEY);
    const nextPageSize = parsePageSize(savedPageSize);

    if (nextPageSize === DEFAULT_ADMIN_PAGE_SIZE && savedPageSize !== null && savedPageSize !== String(nextPageSize)) {
      window.localStorage.removeItem(ADMIN_PAGE_SIZE_STORAGE_KEY);
    }
  }, []);

  const setPageSize = useCallback((nextValue: number | string) => {
    const nextPageSize = parsePageSize(nextValue);
    setPageSizeState(nextPageSize);

    if (typeof window === 'undefined') {
      return;
    }

    window.localStorage.setItem(ADMIN_PAGE_SIZE_STORAGE_KEY, String(nextPageSize));
  }, []);

  return {
    pageSize,
    setPageSize,
  };
}

export function AdminPaginationControls({
  label,
  pageSize,
  pagination,
  displayTotal,
  isPending = false,
  isTotalKnown = true,
  disabled = false,
  unknownLabel = '总数暂不可用',
  onPageSizeChange,
  navigationOnly = false,
  compact = false,
  onPageSelect,
}: {
  label: string;
  pageSize: number;
  pagination: ReturnType<typeof getPagination>;
  displayTotal?: number;
  isPending?: boolean;
  isTotalKnown?: boolean;
  disabled?: boolean;
  unknownLabel?: string;
  onPageSizeChange?: (value: AdminPageSize) => void;
  navigationOnly?: boolean;
  compact?: boolean;
  onPageSelect: (page: number) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [jumpPageValue, setJumpPageValue] = useState(String(pagination.page));
  const resolvedTotal = displayTotal !== undefined && Number.isFinite(displayTotal) ? Math.max(0, Math.floor(displayTotal)) : pagination.totalItems;
  const showNavigation = isTotalKnown && pagination.totalPages > 1;
  const countOnly = !isTotalKnown || (!showNavigation && (!onPageSizeChange || resolvedTotal <= ADMIN_PAGE_SIZE_OPTIONS[0]));
  const controlsDisabled = disabled || !isTotalKnown;
  const previousDisabled = controlsDisabled || pagination.page <= 1;
  const nextDisabled = controlsDisabled || pagination.page >= pagination.totalPages;
  useLayoutEffect(() => {
    setJumpPageValue(String(pagination.page));
    const body = root.current?.closest('.admin-paginated-list')?.querySelector('.admin-paginated-list-body');
    if (body) body.scrollTop = 0;
  }, [label, pageSize, pagination.page, isTotalKnown]);
  if ((!isTotalKnown && isPending) || (navigationOnly && !showNavigation)) return null;

  const visiblePages = buildVisiblePages(pagination.totalPages, pagination.page);
  function selectPage(value: number) {
    if (controlsDisabled) return;
    const page = getPagination(pagination.totalPages, value, 1).page;
    if (page !== pagination.page) onPageSelect(page);
  }
  function jump() {
    const value = Number(jumpPageValue);
    const page = jumpPageValue.trim() && Number.isSafeInteger(value)
      ? getPagination(pagination.totalPages, value, 1).page : pagination.page;
    setJumpPageValue(String(page));
    selectPage(page);
  }
  let summary: React.ReactNode = `共 ${resolvedTotal} 条`;
  if (!isTotalKnown) summary = unknownLabel;
  else if (isPending) summary = <ContentActivity label={`正在加载第 ${pagination.page} 页，共 ${resolvedTotal} 条`} />;
  else if (!compact && pagination.totalPages > 1) summary = `${pagination.itemStart}–${pagination.itemEnd} 条，${summary}`;

  return (
    <div role="group" aria-label={label} aria-busy={isPending || undefined} data-single-page={isTotalKnown && pagination.totalPages === 1 || undefined}
      data-count-only={countOnly || undefined} data-compact={compact || undefined} className="admin-pagination" ref={root}>
      {(countOnly || compact) && !navigationOnly && <span className="admin-pagination-summary">{summary}</span>}
      {!countOnly && !compact && !navigationOnly && <div className="admin-pagination-meta">
        <span className="admin-pagination-summary">{summary}</span>
        {onPageSizeChange ? (
          <Select disabled={controlsDisabled} value={String(pageSize)} onValueChange={value => onPageSizeChange(parsePageSize(value))}>
            <SelectTrigger aria-label="每页条数" size="sm">
              <SelectValue>{pageSize} 条/页</SelectValue>
            </SelectTrigger>
            <SelectContent position="popper" side="top" align="start" className="admin-pagination-options">
              {ADMIN_PAGE_SIZE_OPTIONS.map((option) => (
                <SelectItem key={option} value={String(option)}>
                  {option} 条
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : <span className="admin-pagination-size">每页 {pageSize} 条</span>}
      </div>}
      {showNavigation && <div className="admin-pagination-actions" data-short-list={pagination.totalPages <= 5 || undefined}>
        <Pagination aria-label={`${label}导航`} className="mx-0 w-auto max-w-full">
          <PaginationContent className="flex-wrap justify-end">
            <PaginationItem><PaginationPrevious aria-label="上一页" title="上一页" aria-disabled={previousDisabled}
              href="#" tabIndex={previousDisabled ? -1 : 0} text=""
              onClick={event => { event.preventDefault(); selectPage(pagination.page - 1); }} /></PaginationItem>
            {visiblePages.map(pageNumber => <PaginationItem key={pageNumber}>
              {typeof pageNumber === 'number' ? <PaginationLink aria-label={`第 ${pageNumber} 页`} href="#" aria-disabled={controlsDisabled || undefined} tabIndex={controlsDisabled ? -1 : 0} isActive={pageNumber === pagination.page}
                onClick={event => { event.preventDefault(); selectPage(pageNumber); }}>{pageNumber}</PaginationLink> : <PaginationEllipsis />}
            </PaginationItem>)}
            <PaginationItem><PaginationNext aria-label="下一页" title="下一页" aria-disabled={nextDisabled}
              href="#" tabIndex={nextDisabled ? -1 : 0} text=""
              onClick={event => { event.preventDefault(); selectPage(pagination.page + 1); }} /></PaginationItem>
          </PaginationContent>
        </Pagination>
        {!navigationOnly && !compact && <div className="admin-pagination-jump">
          <label>
            到第
            <Input
              aria-label="跳转到页码" disabled={controlsDisabled} min={1} max={pagination.totalPages}
              type="number" inputMode="numeric" value={jumpPageValue}
              onChange={event => setJumpPageValue(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); jump(); }
              }}
            />
            页
          </label>
          <Button disabled={controlsDisabled} size="sm" type="button" variant="outline" onClick={jump}>跳转</Button>
        </div>}
      </div>}
    </div>
  );
}

export function FixedPagePagination({
  label, page, total, pageSize = DEFAULT_ADMIN_PAGE_SIZE, isPending = false, unknownLabel, onPageSelect,
}: {
  label: string; page: number; total?: number; pageSize?: number; isPending?: boolean;
  unknownLabel?: string; onPageSelect: (page: number) => void;
}) {
  const pagination = getPagination(total ?? 0, page, pageSize);
  useEffect(() => {
    if (total !== undefined && !isPending && page !== pagination.page) onPageSelect(pagination.page);
  }, [total, page, pagination.page, isPending, onPageSelect]);
  return <AdminPaginationControls label={label} pagination={pagination} pageSize={pageSize} isTotalKnown={total !== undefined}
    isPending={isPending} disabled={isPending} unknownLabel={unknownLabel} onPageSelect={onPageSelect} />;
}
