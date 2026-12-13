export function isDocumentHidden(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(document.hidden || document.visibilityState === 'hidden');
}

export type VisibilityPollingOptions = {
  intervalMs: number;
  onPoll: () => void | Promise<void>;
  runImmediately?: boolean;
  refreshOnVisible?: boolean;
};

/**
 * Runs periodic polling only while the page is visible.
 * Pauses timers when the tab moves to the background, prevents overlapping
 * async ticks, and optionally refreshes immediately when returning to view.
 */
export function startVisibilityPolling({
  intervalMs,
  onPoll,
  runImmediately = false,
  refreshOnVisible = true,
}: VisibilityPollingOptions): () => void {
  let disposed = false;
  let inFlight = false;
  let pendingVisibleRefresh = false;
  let timer: number | undefined;

  const clearTimer = () => {
    if (timer !== undefined) {
      window.clearInterval(timer);
      timer = undefined;
    }
  };

  const run = async () => {
    if (disposed || inFlight || isDocumentHidden()) return;
    inFlight = true;
    try {
      await onPoll();
    } catch {
      // Callers handle domain error reporting; prevent unhandled rejections from interval callbacks.
    } finally {
      inFlight = false;
      if (!disposed && pendingVisibleRefresh && !isDocumentHidden()) {
        pendingVisibleRefresh = false;
        void run();
      }
    }
  };

  const ensureTimer = () => {
    if (disposed || timer !== undefined || isDocumentHidden() || intervalMs <= 0) return;
    timer = window.setInterval(() => {
      void run();
    }, intervalMs);
  };

  const handleVisibility = () => {
    if (disposed) return;
    if (isDocumentHidden()) {
      pendingVisibleRefresh = false;
      clearTimer();
      return;
    }
    if (refreshOnVisible) {
      if (inFlight) pendingVisibleRefresh = true;
      else {
        pendingVisibleRefresh = false;
        void run();
      }
    }
    ensureTimer();
  };

  if (runImmediately && !isDocumentHidden()) {
    void run();
  }
  ensureTimer();

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibility);
  }

  return () => {
    disposed = true;
    clearTimer();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibility);
    }
  };
}

/**
 * Schedules a single delayed callback that pauses while the document is hidden
 * and fires immediately once the document returns to the foreground.
 */
export function scheduleVisibleTimeout(callback: () => void, delayMs: number): () => void {
  let disposed = false;
  let timer: number | undefined;
  let deferredWhileHidden = false;

  const clearTimer = () => {
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timer = undefined;
    }
  };

  const cleanup = () => {
    disposed = true;
    clearTimer();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibility);
    }
  };

  const trigger = () => {
    if (disposed) return;
    if (isDocumentHidden()) {
      deferredWhileHidden = true;
      return;
    }
    cleanup();
    callback();
  };

  const arm = () => {
    if (disposed) return;
    if (isDocumentHidden()) {
      deferredWhileHidden = true;
      return;
    }
    clearTimer();
    timer = window.setTimeout(trigger, Math.max(0, delayMs));
  };

  const handleVisibility = () => {
    if (disposed) return;
    if (isDocumentHidden()) {
      if (timer !== undefined) {
        clearTimer();
        deferredWhileHidden = true;
      }
      return;
    }
    if (deferredWhileHidden) {
      deferredWhileHidden = false;
      trigger();
    } else if (timer === undefined) {
      arm();
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibility);
  }
  arm();

  return cleanup;
}
