'use client';

import { useCallback, useEffect, useRef, useState, type SetStateAction } from 'react';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { useAdminScreenCache } from '@/lib/admin-screen-cache';
import { useAdminSession } from './use-admin-session';

// The same cancellation rule applies to initial loading, retries and account changes.
export function useAdminData<T>(
  loader: (baseUrl: string, token: string, signal: AbortSignal) => Promise<T>,
  enabled = true,
  snapshotKey?: string,
  { revalidateOnMount = true }: { revalidateOnMount?: boolean } = {},
) {
  const { isReady, token } = useAdminSession();
  const baseUrl = resolveAdminApiBaseUrl();
  const cache = useAdminScreenCache();
  const readSnapshot = useCallback(() => {
    if (!enabled || !snapshotKey) return null;
    const snapshot = cache?.read<T>(baseUrl, token, snapshotKey);
    return snapshot?.isFresh ? snapshot.data : null;
  }, [baseUrl, cache, enabled, snapshotKey, token]);
  const [data, setData] = useState<T | null>(readSnapshot);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const invalidateSnapshot = useCallback(() => {
    if (snapshotKey) cache?.invalidate(baseUrl, token, snapshotKey);
  }, [baseUrl, cache, snapshotKey, token]);
  const load = useCallback(async (force: boolean, reuseWithinMs = 0) => {
    request.current?.abort();
    if (!token || !isReady || !enabled) return;
    const controller = new AbortController();
    request.current = controller;
    setError(null);
    try {
      // An overview can use a recent snapshot while sharing a fresh read with a returning viewer.
      const result = cache && snapshotKey
        ? await cache.load(baseUrl, token, snapshotKey, () => loader(baseUrl, token, new AbortController().signal), { force, reuseWithinMs })
        : await loader(baseUrl, token, controller.signal);
      if (!controller.signal.aborted) setData(result);
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (snapshotKey) { invalidateSnapshot(); setData(null); }
        setError(failure instanceof Error ? failure.message : '加载失败，请重试。');
      }
    }
  }, [baseUrl, cache, token, isReady, loader, enabled, snapshotKey, invalidateSnapshot]);

  useEffect(() => {
    setData(readSnapshot());
    let active = true;
    queueMicrotask(() => { if (active) void load(revalidateOnMount, 2_000); });
    return () => {
      active = false;
      request.current?.abort();
    };
  }, [load, readSnapshot, revalidateOnMount]);

  const reload = useCallback(() => {
    invalidateSnapshot();
    return load(true);
  }, [invalidateSnapshot, load]);
  const updateData = useCallback((value: SetStateAction<T | null>) => {
    invalidateSnapshot();
    setData(value);
  }, [invalidateSnapshot]);

  return { data, setData: snapshotKey ? updateData : setData, error, setError, reload };
}
