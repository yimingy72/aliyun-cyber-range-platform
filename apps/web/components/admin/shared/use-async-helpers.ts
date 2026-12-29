'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getPagination, useAdminPageSize, type AdminPageSize } from '../admin-pagination';

export function useMountedRef() {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  return mountedRef;
}

export function useLatestRef<T>(value: T) {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}

export function useAbortController() {
  const controllerRef = useRef<AbortController | null>(null);

  const abort = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
  }, []);

  const clear = useCallback((controller?: AbortController) => {
    if (!controller || controllerRef.current === controller) {
      controllerRef.current = null;
    }
  }, []);

  const nextSignal = useCallback(() => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    return controller;
  }, []);

  useEffect(() => abort, [abort]);

  return useMemo(
    () => ({ controllerRef, nextSignal, abort, clear }),
    [nextSignal, abort, clear],
  );
}

export function useDebouncedSearch<T extends { id: string }>(
  enabled: boolean,
  query: string,
  fetcher: (q: string, signal: AbortSignal) => Promise<T[]>,
  options: { delayMs?: number; fallbackError: string; onError?: (err: unknown) => boolean; depsKey?: string },
) {
  const [items, setItems] = useState<T[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const itemsRef = useLatestRef(items);
  const callbacks = useLatestRef({ fetcher, onError: options.onError, fallbackError: options.fallbackError });

  useEffect(() => {
    if (!enabled) return;
    if (itemsRef.current.some((item) => item.id === query)) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    const timer = window.setTimeout(() => {
      setError(null);
      void callbacks.current
        .fetcher(query, controller.signal)
        .then((rows) => {
          if (!controller.signal.aborted) setItems(rows);
        })
        .catch((failure) => {
          if (controller.signal.aborted) return;
          if (callbacks.current.onError?.(failure)) return;
          setItems([]);
          setError(failure instanceof Error ? failure.message : callbacks.current.fallbackError);
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    }, options.delayMs ?? 200);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [enabled, query, attempt, options.delayMs, options.depsKey, itemsRef, callbacks]);

  const retry = useCallback(() => setAttempt((v) => v + 1), []);
  return useMemo(
    () => ({ items, setItems, error, loading, retry }),
    [items, error, loading, retry],
  );
}

export function usePagedSlice<T>(items: readonly T[], initialSize?: AdminPageSize) {
  const [page, setPage] = useState(1);
  const { pageSize, setPageSize: setStoredPageSize } = useAdminPageSize(initialSize);
  const pagination = getPagination(items.length, page, pageSize);
  useEffect(() => {
    if (page !== pagination.page) setPage(pagination.page);
  }, [page, pagination.page]);
  const paged = items.slice(pagination.startIndex, pagination.endIndex);
  const setPageSize = useCallback((size: AdminPageSize) => {
    setStoredPageSize(size);
    setPage(1);
  }, [setStoredPageSize]);
  return { page, setPage, pageSize, setPageSize, pagination, paged };
}

export function useTabbedPagination<V extends string>(
  views: readonly V[],
  activeView: V,
  totalItems: number,
  options?: { initialPages?: Partial<Record<V, number>>; clampEnabled?: boolean; initialSize?: AdminPageSize },
) {
  const [pages, setPages] = useState<Record<V, number>>(() =>
    Object.fromEntries(views.map((v) => [v, Math.max(1, options?.initialPages?.[v] ?? 1)])) as Record<V, number>,
  );
  const { pageSize, setPageSize: setStoredPageSize } = useAdminPageSize(options?.initialSize);
  const pagination = getPagination(totalItems, pages[activeView] ?? 1, pageSize);
  const clampEnabled = options?.clampEnabled ?? true;

  useEffect(() => {
    if (clampEnabled && (pages[activeView] ?? 1) !== pagination.page) {
      setPages((cur) => ({ ...cur, [activeView]: pagination.page }));
    }
  }, [activeView, clampEnabled, pages, pagination.page]);

  const setViewPage = useCallback((view: V, page: number) => {
    setPages((cur) => (cur[view] === page ? cur : { ...cur, [view]: page }));
  }, []);

  const setActivePage = useCallback((page: number) => {
    setPages((cur) => (cur[activeView] === page ? cur : { ...cur, [activeView]: page }));
  }, [activeView]);

  const resetAllPages = useCallback(() => {
    setPages((cur) => Object.fromEntries(Object.keys(cur).map((k) => [k, 1])) as Record<V, number>);
  }, []);

  const setPageSize = useCallback((size: AdminPageSize) => {
    setStoredPageSize(size);
    resetAllPages();
  }, [resetAllPages, setStoredPageSize]);

  return { pages, setViewPage, setActivePage, resetAllPages, pageSize, setPageSize, pagination };
}

export function useToggleIdList(initial: string[] = []) {
  const [ids, setIds] = useState<string[]>(initial);
  const toggle = useCallback((id: string) => {
    setIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  }, []);
  const clear = useCallback(() => setIds([]), []);
  return useMemo(() => ({ ids, setIds, toggle, clear }), [ids, toggle, clear]);
}

export function useBase64FileReader() {
  const readerRef = useRef<FileReader | null>(null);
  const [reading, setReading] = useState(false);

  const abort = useCallback(() => {
    const current = readerRef.current;
    readerRef.current = null;
    current?.abort();
    setReading(false);
  }, []);

  useEffect(() => abort, [abort]);

  const readFile = useCallback((file: File, callbacks: { onLoad: (contentBase64: string) => void; onError: () => void }) => {
    abort();
    const reader = new FileReader();
    readerRef.current = reader;
    setReading(true);
    const done = (fn: () => void) => {
      if (readerRef.current !== reader) return;
      readerRef.current = null;
      setReading(false);
      fn();
    };
    reader.onload = () =>
      done(() => {
        const result = String(reader.result ?? '');
        callbacks.onLoad(result.slice(result.indexOf(',') + 1));
      });
    reader.onerror = () => done(callbacks.onError);
    reader.readAsDataURL(file);
  }, [abort]);

  return useMemo(() => ({ reading, readFile, abort }), [reading, readFile, abort]);
}
