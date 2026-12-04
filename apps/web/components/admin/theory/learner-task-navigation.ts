'use client';

import { createContext, useContext, useEffect, useLayoutEffect } from 'react';
import type { TaskKind } from './assessment-model';

export type LearnerTaskNavigation = { pathname: string; kind: TaskKind };
export const LearnerTaskNavigationContext = createContext<((value: LearnerTaskNavigation | null) => void) | null>(null);

export function useLearnerTaskNavigation(id: string, kind?: TaskKind) {
  const report = useContext(LearnerTaskNavigationContext);
  useLayoutEffect(() => {
    if (!kind || !report) return;
    report({ pathname: `/admin/assessment/${encodeURIComponent(id)}`, kind });
    return () => report(null);
  }, [id, kind, report]);
}

export function pageNumber(value: string | null) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 && number <= 1_000_000 ? number : 1;
}

// The server decides which scores are visible. The timer only requests a fresh view.
export function useResultRefresh(serverNow: string | undefined, delay: number | null, reload: () => void) {
  useEffect(() => {
    if (!serverNow) return;
    function whenVisible() {
      if (document.visibilityState === 'visible') reload();
    }
    const timer = delay !== null && Number.isFinite(delay)
      ? window.setTimeout(whenVisible, Math.min(Math.max(0, delay) + 50, 2_147_483_647))
      : undefined;
    document.addEventListener('visibilitychange', whenVisible);
    return () => { window.clearTimeout(timer); document.removeEventListener('visibilitychange', whenVisible); };
  }, [serverNow, delay, reload]);
}
