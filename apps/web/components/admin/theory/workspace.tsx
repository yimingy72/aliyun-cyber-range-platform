'use client';

import { AdminRouteLink } from '../shared/admin-route-link';
import { cloneElement, isValidElement, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { TableRow } from '@/components/ui/table';
import { createAdminHeaders, isVncProxySessionEndpoint, readJson, resolveSameOriginProxyApiBaseUrl } from '@/lib/admin-api';
import { readAdminSession } from '@/lib/admin-auth-storage';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { allowedTheoryPermission, directoryCachePrefix, readTheoryDirectory } from '@/lib/theory-directory-read';
import { adminMinuteFormatter } from '@/lib/admin-screen';
import { useAdminScreenCache } from '@/lib/admin-screen-cache';
import { canAccessAdminPath, parseAdminReturnTo } from '@/lib/admin-modules';
import { contentListPathFromView, legacyContentPath, papersPath, questionsPath } from '@/lib/teaching-content-paths';
import { cn } from '@/lib/utils';
import {
  AdminDataTable,
  AdminDataTableCell,
  AdminDataTableState,
  type AdminDataColumn,
} from '../shared/admin-data-table';
import { AdminPageHeader } from '../shared/admin-page-header';
import { AdminPaginatedList } from '../shared/admin-paginated-list';
import { AdminNotice } from '../shared/admin-notice';
import { TableLoadingState } from '../shared/table-loading-state';
import { useTeachingWorkspaceScope } from '../teaching-workspace-scope';
import { useAdminData } from '../use-admin-data';
import { selectionScoresPath } from './content-model';
import styles from './workspace.module.css';

export { papersPath, questionsPath };
export const tasksPath = '/admin/teaching/tasks';
export const assessmentPath = '/admin/assessment';
export function dateLabel(value: string | null | undefined) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? date.toLocaleString('zh-CN') : adminMinuteFormatter.format(date);
}
export const reason = (error: unknown) => (error instanceof Error ? error.message : '暂时无法完成，请重试。');
export type PageData<T> = { items: T[]; total: number; page: number; pageSize: number };

export function useTheoryRequest(learner = false) {
  const { session, workspace, source, profile, writableWorkspace } = useTeachingWorkspaceScope();
  const tokenRef = useRef(session.token);
  tokenRef.current = session.token;
  const sessionKey = session.token ? `${session.profile?.id ?? ''}:${session.sessionGeneration ?? 0}` : '';
  const workspaceId = learner ? null : workspace?.id;
  const cache = useAdminScreenCache();
  const request = useCallback(
    async <T,>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> => {
      const activeToken = readAdminSession()?.token ?? tokenRef.current;
      if (!activeToken) throw new Error('登录状态已失效。');
      const baseUrl = resolveAdminApiBaseUrl();
      if (method === 'GET' && body === undefined) return readTheoryDirectory<T>(baseUrl, activeToken, workspaceId ?? null, path, signal);
      const headers = new Headers(createAdminHeaders(activeToken, workspaceId ?? null));
      if (body instanceof FormData) headers.delete('Content-Type');
      const isProxySessionEndpoint = isVncProxySessionEndpoint(path);
      const effectiveBaseUrl = isProxySessionEndpoint ? resolveSameOriginProxyApiBaseUrl(baseUrl) : baseUrl;
      try {
        const response = await fetch(`${effectiveBaseUrl}${path}`, {
          method,
          headers,
          ...(isProxySessionEndpoint ? { credentials: 'include' as const } : {}),
          cache: 'no-store',
          ...(body === undefined ? {} : { body: body instanceof FormData ? body : JSON.stringify(body) }),
          signal,
        });
        if (response.status === 204) return undefined as T;
        return await readJson<T>(response);
      } finally {
        const latestToken = readAdminSession()?.token ?? tokenRef.current ?? activeToken;
        if (method !== 'GET' && path !== selectionScoresPath) cache?.invalidate(baseUrl, latestToken, directoryCachePrefix[learner ? 'learning' : 'teaching']);
      }
    },
    [sessionKey, workspaceId, source, learner, cache],
  );
  const downloadAttachment = useCallback(async (path: string, name: string, signal?: AbortSignal, method: 'GET' | 'POST' = 'GET') => {
    const activeToken = readAdminSession()?.token ?? tokenRef.current;
    if (!activeToken) throw new Error('登录状态已失效。');
    const response = await fetch(`${resolveAdminApiBaseUrl()}${path}`, {
      method, headers: createAdminHeaders(activeToken, workspaceId ?? null), cache: 'no-store', signal,
    });
    if (!response.ok) await readJson<never>(response);
    const contents = await response.blob();
    signal?.throwIfAborted();
    const url = URL.createObjectURL(contents);
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, [sessionKey, workspaceId, source]);
  const allowed = useCallback(
    (permission: string, classId?: string) => allowedTheoryPermission(profile, workspace?.id, permission, classId),
    [profile, workspace?.id],
  );
  const canOpen = useCallback((path: string) => {
    if (path.endsWith('/new') && (workspace?.isReadOnly || workspace?.id === 'legacy-unbound')) return false;
    return canAccessAdminPath(profile, path, { workspaceId: workspace?.id });
  }, [profile, workspace?.id, workspace?.isReadOnly]);
  return useMemo(
    () => ({ request, downloadAttachment, source, profile, allowed, canOpen, writableWorkspace }),
    [request, downloadAttachment, source, profile, allowed, canOpen, writableWorkspace],
  );
}

export function useTheoryDirectory<T>(request: ReturnType<typeof useTheoryRequest>['request'], path: string | null, retainDefaultView: boolean,
  module: keyof typeof directoryCachePrefix = 'teaching', revalidateOnMount = true) {
  const loader = useCallback(
    async (_base: string, _token: string, signal: AbortSignal) => ({ path, rows: await request<T>(path!, 'GET', undefined, signal) }),
    [path, request],
  );
  const { data, error, reload } = useAdminData(loader, Boolean(path),
    path && retainDefaultView ? `${directoryCachePrefix[module]}${path}` : undefined, { revalidateOnMount });
  return { data: data?.path === path ? data.rows : undefined, error: error ?? undefined, retry: reload };
}

export function useTheoryRead<T>(request: ReturnType<typeof useTheoryRequest>['request'], path: string | null, keepWhileUpdating = false) {
  const [generation, setGeneration] = useState(0);
  const retry = useCallback(() => setGeneration(value => value + 1), []);
  const [result, setResult] = useState<{
    path: string;
    request: typeof request;
    generation: number;
    data?: T;
    error?: string;
  } | null>(null);
  useEffect(() => {
    if (!path) return;
    const abort = new AbortController();
    queueMicrotask(async () => {
      if (abort.signal.aborted) return;
      try {
        const data = await request<T>(path, 'GET', undefined, abort.signal);
        if (!abort.signal.aborted) setResult({ path, request, generation, data });
      } catch (error) {
        if (!abort.signal.aborted) setResult({ path, request, generation, error: reason(error) });
      }
    });
    return () => abort.abort();
  }, [path, request, generation]);
  const current =
    result?.path === path && result.request === request && (result.generation === generation || keepWhileUpdating && result.data !== undefined) ? result : undefined;
  return { data: current?.data, error: current?.error, retry };
}

export function useTheoryMutation() {
  const alive = useRef(true);
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  async function run<T>(operation: () => Promise<T>, accept: (result: T) => void) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await operation();
      if (alive.current) accept(result);
    } catch (failure) {
      if (alive.current) setError(reason(failure));
    } finally {
      lock.current = false;
      if (alive.current) setBusy(false);
    }
  }
  return { busy, error, run };
}

export function WorkPage({ title, filters, actions, paginated = false, children }: {
  title: string;
  filters?: ReactNode;
  actions?: ReactNode;
  paginated?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={cn('admin-screen', paginated && 'admin-pagination-screen')}>
      <section className={cn('admin-workbench-surface', paginated ? `admin-pagination-surface ${styles.paginatedPage}` : styles.page)}>
        <AdminPageHeader title={title} filters={filters} action={actions} />
        {children}
      </section>
    </div>
  );
}

export function Choice({
  label,
  value,
  values,
  onChange,
  disabled,
  id,
}: {
  label: string;
  value: string;
  values: readonly (readonly [string, string])[];
  onChange: (value: string) => void;
  disabled?: boolean;
  id?: string;
}) {
  return (
    <Select value={value} disabled={disabled} onValueChange={onChange}>
      <SelectTrigger id={id} aria-label={label}>
        <SelectValue placeholder={label} />
      </SelectTrigger>
      <SelectContent>
        {values.map(([key, name]) => (
          <SelectItem value={key} key={key}>
            {name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  return (
    <label className={styles.field} htmlFor={id}>
      <span>{label}</span>
      {isValidElement<{ id?: string; 'aria-label'?: string }>(children)
        ? cloneElement(children, { id, 'aria-label': children.props['aria-label'] ?? label })
        : children}
    </label>
  );
}

export function PageLink({
  href,
  children,
  primary = false,
}: {
  href: string;
  children: ReactNode;
  primary?: boolean;
}) {
  return (
    <Button asChild size="sm" variant={primary ? 'default' : 'outline'}>
      <AdminRouteLink href={href}>{children}</AdminRouteLink>
    </Button>
  );
}

export function ErrorMessage({ message, retry }: { message?: string; retry?: () => void }) {
  return message ? (
    <AdminNotice
      tone="error"
      actions={
        retry ? (
          <Button type="button" size="sm" variant="outline" onClick={retry}>
            重试
          </Button>
        ) : undefined
      }
    >
      {message}
    </AdminNotice>
  ) : null;
}

export function RecordsTable<T>({
  label,
  scrollKey,
  rangeDirectory,
  columns,
  rows,
  error,
  retry,
  empty,
  id,
  cell,
  footer,
}: {
  label: string;
  scrollKey?: string;
  rangeDirectory?: boolean;
  columns: readonly AdminDataColumn[];
  rows?: readonly T[];
  error?: string;
  retry: () => void;
  empty: string;
  id: (row: T) => string;
  cell: (row: T, column: string) => ReactNode;
  footer?: ReactNode;
}) {
  const table = (
    <AdminDataTable rangeDirectory={rangeDirectory} label={label} columns={columns}>
      {(tableColumns) =>
        error ? (
          <AdminDataTableState
            columns={tableColumns}
            variant="error"
            title="加载失败"
            description={error}
            onRetry={retry}
          />
        ) : !rows ? (
          <TableLoadingState columnCount={tableColumns.length} rowCount={3} label={`正在加载${label}`} />
        ) : rows.length ? (
          rows.map((row) => (
            <TableRow key={id(row)}>
              {tableColumns.map((column) => (
                <AdminDataTableCell key={column.id} column={column}>
                  {cell(row, column.id)}
                </AdminDataTableCell>
              ))}
            </TableRow>
          ))
        ) : (
          <AdminDataTableState columns={tableColumns} variant="empty" title={empty} />
        )
      }
    </AdminDataTable>
  );
  return footer ? <AdminPaginatedList className="admin-records-list" footer={footer} scrollKey={scrollKey} rowsReady={Boolean(rows) && !error}>{table}</AdminPaginatedList> : table;
}

export { FixedPagePagination as Paging } from '../admin-pagination';

export function returnPath(value: string | null, base: string) {
  const url = parseAdminReturnTo(value);
  if (!url) return base;
  if (url.pathname === base) return base + url.search;
  if (url.pathname !== legacyContentPath || (base !== papersPath && base !== questionsPath)) return base;
  const view = url.searchParams.get('view');
  return !view || contentListPathFromView(view) === base ? base + url.search : base;
}
