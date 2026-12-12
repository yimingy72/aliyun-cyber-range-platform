'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { AdminApiError } from '@/lib/admin-api';
import { reason, useTheoryRead, type useTheoryRequest } from './workspace';

// Keep a verified answer room mounted through a temporary background-read failure.
export function useLearnerTaskRead<T>(request: ReturnType<typeof useTheoryRequest>['request'], path: string | null) {
  const previous = useRef<{ path: string; value: unknown } | null>(null);
  const [refreshFailure, setRefreshFailure] = useState<{ message: string } | null>(null);
  const load = useCallback(async <Value,>(address: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<Value> => {
    try {
      const value = await request<Value>(address, method, body, signal);
      if (!signal?.aborted) {
        previous.current = { path: address, value };
        setRefreshFailure(null);
      }
      return value;
    } catch (error) {
      if (signal?.aborted) throw error;
      const cached = previous.current;
      if (cached?.path === address && !(error instanceof AdminApiError && [401, 403, 404].includes(error.status))) {
        setRefreshFailure({ message: reason(error) });
        return cached.value as Value;
      }
      previous.current = null;
      setRefreshFailure(null);
      throw error;
    }
  }, [request]);
  const read = useTheoryRead<T>(load, path, true);
  useEffect(() => {
    if (!refreshFailure) return;
    const timer = window.setTimeout(read.retry, 10_000);
    return () => window.clearTimeout(timer);
  }, [refreshFailure, read.retry]);
  return { ...read, refreshError: refreshFailure?.message ?? '' };
}
