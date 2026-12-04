'use client';

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { InstancePowerControl } from '@/lib/admin-types';
import { useAdminPageIsVisible } from './admin-page-cache';

type OperationView = {
  jobs: { status: string }[];
  instances: { id: string; powerControl?: InstancePowerControl | null }[];
};

function nextReadDelay(view: OperationView) {
  const activeDelay = 5_000;
  let delay = 60_000;
  if (view.jobs.some(job => job.status === 'pending' || job.status === 'running')) return activeDelay;
  for (const { powerControl } of view.instances) {
    const schedule = powerControl?.schedule;
    if (powerControl?.phase || schedule?.status === 'queued') return activeDelay;
    if (schedule?.status === 'scheduled') {
      const dueIn = Date.parse(schedule.at) - Date.now();
      if (Number.isFinite(dueIn)) delay = Math.min(delay, Math.max(activeDelay, dueIn));
    }
  }
  return delay;
}

export function useInstanceDialogPolling<T extends OperationView>(scope: string, revision: number, busy: RefObject<boolean>, options: {
  read: (signal: AbortSignal) => Promise<T>;
  receive: (view: T) => void;
  failureMessage: string;
}) {
  const visible = useAdminPageIsVisible();
  const latest = useRef(options);
  useLayoutEffect(() => { latest.current = options; });
  const [readError, setReadError] = useState<string | null>(null);
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    let timer: number | undefined;
    let reading = false;
    const isVisible = () => document.visibilityState !== 'hidden';
    const poll = async () => {
      window.clearTimeout(timer);
      if (controller.signal.aborted || !isVisible() || reading) return;
      let delay = 5_000;
      reading = true;
      try {
        if (!busy.current) {
          const result = await latest.current.read(controller.signal);
          if (!controller.signal.aborted && !busy.current) {
            latest.current.receive(result);
            setReadError(null);
            delay = nextReadDelay(result);
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) setReadError(error instanceof Error ? error.message : latest.current.failureMessage);
      } finally {
        reading = false;
        if (!controller.signal.aborted && isVisible()) timer = window.setTimeout(poll, delay);
      }
    };
    // The deferred first read is cancelled if React immediately remounts the dialog.
    timer = window.setTimeout(poll, 0);
    document.addEventListener('visibilitychange', poll);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [visible, scope, revision, busy]);
  return readError;
}
