'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export function useClipboardCopy(timeoutMs = 1800) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const copy = useCallback(async (text: string, key = 'default'): Promise<boolean> => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const el = document.createElement('textarea');
        el.value = text;
        el.style.position = 'fixed';
        el.style.opacity = '0';
        document.body.appendChild(el);
        el.select();
        document.execCommand('copy');
        document.body.removeChild(el);
      }
      setCopiedKey(key);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopiedKey(null), timeoutMs);
      return true;
    } catch {
      return false;
    }
  }, [timeoutMs]);

  const isCopied = useCallback((key = 'default') => copiedKey === key, [copiedKey]);

  return useMemo(() => ({ copiedKey, isCopied, copy }), [copiedKey, isCopied, copy]);
}

export function formatDuration(startedAt?: string | null, finishedAt?: string | null): string {
  if (!startedAt) return '—';
  const start = Date.parse(startedAt);
  const end = finishedAt ? Date.parse(finishedAt) : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '—';
  const totalSeconds = Math.floor((end - start) / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分钟`;
  if (minutes > 0) return `${minutes} 分 ${seconds} 秒`;
  return `${seconds} 秒`;
}

export function downloadBlob(blob: Blob, filename: string, revokeDelayMs = 0): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  try {
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
  } finally {
    anchor.remove();
    if (revokeDelayMs > 0) window.setTimeout(() => URL.revokeObjectURL(url), revokeDelayMs);
    else URL.revokeObjectURL(url);
  }
}

export function downloadCsv(content: string, filename: string): void {
  downloadBlob(new Blob([content], { type: 'text/csv;charset=utf-8' }), filename);
}

export function formatBytes(raw?: string | number | null, options?: { binary?: boolean; empty?: string | null }): string | null {
  const empty = options?.empty ?? null;
  if (raw === null || raw === undefined || raw === '') return empty;
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(value) || value < 0 || (options?.binary && value === 0)) return empty;
  if (options?.binary) {
    if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GiB`;
    if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MiB`;
    if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`;
    return `${value} B`;
  }
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let unit = value / 1024;
  let index = 0;
  while (unit >= 1024 && index < units.length - 1) {
    unit /= 1024;
    index += 1;
  }
  return `${unit.toFixed(unit >= 100 ? 0 : 1)} ${units[index]}`;
}

export function toSafeHttpUrl(raw?: string | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function readStoredOperationIds(storageKey: string): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const parsed = JSON.parse(window.sessionStorage.getItem(storageKey) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : [];
  } catch {
    return [];
  }
}

export function rememberStoredOperationId(storageKey: string, id: string, limit = 12): string[] {
  const next = [id, ...readStoredOperationIds(storageKey).filter((item) => item !== id)].slice(0, limit);
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // Ignore storage quota / privacy mode errors.
    }
  }
  return next;
}

export function replaceUrlQuery(pathname: string, params: URLSearchParams, state: unknown = null): void {
  if (typeof window === 'undefined') return;
  const query = params.toString();
  window.history.replaceState(state, '', query ? `${pathname}?${query}` : pathname);
}

export function getErrorMessage(error: unknown, fallback = '操作失败，请稍后重试。'): string {
  return error instanceof Error && error.message.trim() ? error.message : fallback;
}

export function detectDefaultAccount(osType?: string | null, platform?: string | null, imageName?: string | null): string {
  const combined = `${osType ?? ''} ${platform ?? ''} ${imageName ?? ''}`.toLowerCase();
  return combined.includes('win') ? 'Administrator' : 'root';
}
