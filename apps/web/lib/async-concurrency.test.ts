import { describe, expect, it, vi } from 'vitest';
import { runWithConcurrency } from './async-concurrency';

describe('runWithConcurrency', () => {
  it('bounds concurrency while preserving exact input order', async () => {
    let active = 0;
    let peak = 0;
    const delays = [40, 10, 30, 5, 20, 15];

    const results = await runWithConcurrency(delays, 3, async (delay, index) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, delay));
      active -= 1;
      return `item-${index}:${delay}`;
    });

    expect(peak).toBe(3);
    expect(results).toEqual(['item-0:40', 'item-1:10', 'item-2:30', 'item-3:5', 'item-4:20', 'item-5:15']);
  });

  it('stops launching further work when cancelled or on first error', async () => {
    const started: number[] = [];
    let cancelled = false;

    await runWithConcurrency([0, 1, 2, 3, 4], 1, async item => {
      started.push(item);
      if (item === 1) cancelled = true;
      return item;
    }, () => cancelled);

    expect(started).toEqual([0, 1]);

    const worker = vi.fn(async (item: number) => {
      if (item === 1) throw new Error('boom');
      return item;
    });
    await expect(runWithConcurrency([0, 1, 2, 3], 1, worker)).rejects.toThrow('boom');
    expect(worker).toHaveBeenCalledTimes(2);
  });
});
