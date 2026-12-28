'use client';

import { useCallback, useEffect, useRef, useState, type SetStateAction } from 'react';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { readAdminSession } from '@/lib/admin-auth-storage';
import { useAdminScreenCache } from '@/lib/admin-screen-cache';
import { useAdminSession } from './use-admin-session';

// The same cancellation rule applies to initial loading, retries and account changes.
export function useAdminData<T>(
  loader: (baseUrl: string, token: string, signal: AbortSignal) => Promise<T>,
  enabled = true,
  snapshotKey?: string,
  { revalidateOnMount = true }: { revalidateOnMount?: boolean } = {},
) {
  const { isReady, token, profile, sessionGeneration } = useAdminSession();
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const sessionScope = token ? `${profile?.id ?? ''}:${sessionGeneration ?? 0}` : '';
  const baseUrl = resolveAdminApiBaseUrl();
  const cache = useAdminScreenCache();
  const readSnapshot = useCallback(() => {
    const activeToken = tokenRef.current;
    if (!enabled || !snapshotKey || !activeToken) return null;
    const snapshot = cache?.read<T>(baseUrl, activeToken, snapshotKey);
    return snapshot?.isFresh ? snapshot.data : null;
  }, [baseUrl, cache, enabled, snapshotKey, sessionScope]);
  const [data, setData] = useState<T | null>(readSnapshot);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const invalidateSnapshot = useCallback(() => {
    const activeToken = readAdminSession()?.token ?? tokenRef.current;
    if (snapshotKey && activeToken) cache?.invalidate(baseUrl, activeToken, snapshotKey);
  }, [baseUrl, cache, snapshotKey, sessionScope]);
  const load = useCallback(async (force: boolean, reuseWithinMs = 0) => {
    request.current?.abort();
    const activeToken = readAdminSession()?.token ?? tokenRef.current;
    if (!activeToken || !isReady || !enabled) return;
    const controller = new AbortController();
    request.current = controller;
    setError(null);
    try {
      // An overview can use a recent snapshot while sharing a fresh read with a returning viewer.
      const result = cache && snapshotKey
        ? await cache.load(baseUrl, activeToken, snapshotKey, () => loader(baseUrl, activeToken, new AbortController().signal), { force, reuseWithinMs })
        : await loader(baseUrl, activeToken, controller.signal);
      if (!controller.signal.aborted) setData(result);
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (snapshotKey) { invalidateSnapshot(); setData(null); }
        setError(failure instanceof Error ? failure.message : '加载失败，请重试。');
      }
    }
  }, [baseUrl, cache, sessionScope, isReady, loader, enabled, snapshotKey, invalidateSnapshot]);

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
