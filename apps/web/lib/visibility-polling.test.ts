import { afterEach, describe, expect, it, vi } from 'vitest';
import { scheduleVisibleTimeout, startVisibilityPolling } from './visibility-polling';

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: hidden ? 'hidden' : 'visible' });
  document.dispatchEvent(new Event('visibilitychange'));
}

afterEach(() => {
  vi.useRealTimers();
  setDocumentHidden(false);
  vi.restoreAllMocks();
});

describe('visibility-polling', () => {
  it('pauses interval polling while hidden and immediately refreshes upon returning visible', async () => {
    vi.useFakeTimers();
    setDocumentHidden(false);
    const onPoll = vi.fn();

    const stop = startVisibilityPolling({ intervalMs: 5000, onPoll });
    await vi.advanceTimersByTimeAsync(5000);
    expect(onPoll).toHaveBeenCalledTimes(1);

    setDocumentHidden(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(onPoll).toHaveBeenCalledTimes(1);

    setDocumentHidden(false);
    expect(onPoll).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(5000);
    expect(onPoll).toHaveBeenCalledTimes(3);

    stop();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(onPoll).toHaveBeenCalledTimes(3);
  });

  it('prevents overlapping async polls when a previous poll is still in flight', async () => {
    vi.useFakeTimers();
    setDocumentHidden(false);
    let release!: () => void;
    const onPoll = vi.fn(
      () => new Promise<void>(resolve => { release = resolve; }),
    );

    const stop = startVisibilityPolling({ intervalMs: 1000, onPoll });
    await vi.advanceTimersByTimeAsync(1000);
    expect(onPoll).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(3000);
    expect(onPoll).toHaveBeenCalledTimes(1);

    release();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1000);
    expect(onPoll).toHaveBeenCalledTimes(2);
    stop();
  });

  it('defers scheduleVisibleTimeout while hidden and triggers once visible', async () => {
    vi.useFakeTimers();
    setDocumentHidden(false);
    const cb = vi.fn();

    const cancel = scheduleVisibleTimeout(cb, 5000);
    await vi.advanceTimersByTimeAsync(2000);
    setDocumentHidden(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(cb).not.toHaveBeenCalled();

    setDocumentHidden(false);
    expect(cb).toHaveBeenCalledTimes(1);
    cancel();
  });

  it('catches rejected poll callbacks and clears pendingVisibleRefresh when hidden again', async () => {
    vi.useFakeTimers();
    setDocumentHidden(false);
    let release!: () => void;
    const onPoll = vi.fn()
      .mockRejectedValueOnce(new Error('transient'))
      .mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }))
      .mockResolvedValue(undefined);

    const stop = startVisibilityPolling({ intervalMs: 1000, onPoll });
    await vi.advanceTimersByTimeAsync(1000);
    expect(onPoll).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(onPoll).toHaveBeenCalledTimes(2);

    // Toggle visible while in flight (queues pendingVisibleRefresh), then hide again (must clear it).
    setDocumentHidden(true);
    setDocumentHidden(false);
    setDocumentHidden(true);
    release();
    await Promise.resolve();
    await Promise.resolve();
    expect(onPoll).toHaveBeenCalledTimes(2);

    // Returning visible triggers one immediate refresh, not two.
    setDocumentHidden(false);
    await Promise.resolve();
    expect(onPoll).toHaveBeenCalledTimes(3);
    stop();
  });
});
