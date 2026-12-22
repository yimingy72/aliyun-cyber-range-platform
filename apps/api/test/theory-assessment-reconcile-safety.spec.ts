import { TheoryAssessmentService } from '../src/assessment/theory-assessment.service';

describe('TheoryAssessmentService.reconcileAttempts concurrency, coalescing, and chunking safety', () => {
  it('isolates upstream reconcileAttempts errors from overlapping waiters and leaves zero leaked state', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const service = new TheoryAssessmentService({} as any, {} as any, {} as any, {} as any);
    const finalized = new Set<string>();
    const calls: string[][] = [];

    jest.spyOn(service as any, 'executeReconcileBatch').mockImplementation(async (...args: unknown[]) => {
      const ids = args[0] as string[];
      calls.push([...ids]);
      if (calls.length === 1) {
        await firstGate;
        throw new Error('upstream_db_transient_error');
      }
      for (const id of ids) finalized.add(id);
      return { processed: ids.length, finalizedIds: new Set(ids) };
    });

    const callerA = service.reconcileAttempts(['a1', 'a2']);
    const callerB = service.reconcileAttempts(['a1']);
    await Promise.resolve();
    releaseFirst();

    await expect(callerA).rejects.toThrow('upstream_db_transient_error');
    await expect(callerB).resolves.toBe(1);
    expect(finalized.has('a1')).toBe(true);
    expect(calls).toEqual([['a1', 'a2'], ['a1']]);
    expect((service as any).reconcileInFlight.size).toBe(0);
  });

  it('preserves trailing-edge rerun for overlapping IDs when freshIds fail in a mixed batch', async () => {
    let releaseA!: () => void;
    const gateA = new Promise<void>(resolve => { releaseA = resolve; });
    const service = new TheoryAssessmentService({} as any, {} as any, {} as any, {} as any);
    const finalized = new Set<string>();
    const calls: string[][] = [];

    jest.spyOn(service as any, 'executeReconcileBatch').mockImplementation(async (...args: unknown[]) => {
      const ids = args[0] as string[];
      calls.push([...ids]);
      if (ids.length === 1 && ids[0] === 'a1' && calls.length === 1) {
        await gateA;
        return { processed: 1, finalizedIds: new Set<string>() };
      }
      if (ids.includes('a3')) {
        throw new Error('fresh_batch_failure');
      }
      for (const id of ids) finalized.add(id);
      return { processed: ids.length, finalizedIds: new Set(ids) };
    });

    const callerA = service.reconcileAttempts(['a1']);
    const callerB = service.reconcileAttempts(['a1', 'a3']);
    await Promise.resolve();
    releaseA();

    await expect(callerA).resolves.toBe(1);
    await expect(callerB).rejects.toThrow('fresh_batch_failure');
    expect(finalized.has('a1')).toBe(true);
    expect(calls).toEqual([['a1'], ['a3'], ['a1']]);
    expect((service as any).reconcileInFlight.size).toBe(0);
  });

  it('keeps 3+ overlapping reconcileAttempts callers waiting until the shared trailing pass finishes', async () => {
    let releaseFirst!: () => void;
    let releaseTrailing!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const trailingGate = new Promise<void>(resolve => { releaseTrailing = resolve; });
    const service = new TheoryAssessmentService({} as any, {} as any, {} as any, {} as any);
    let runs = 0;
    let trailingCompleted = false;

    jest.spyOn(service as any, 'executeReconcileBatch').mockImplementation(async (...args: unknown[]) => {
      const ids = args[0] as string[];
      runs++;
      if (runs === 1) {
        await firstGate;
        return { processed: 1, finalizedIds: new Set<string>() };
      }
      await trailingGate;
      trailingCompleted = true;
      return { processed: ids.length, finalizedIds: new Set(ids) };
    });

    const settled: string[] = [];
    const pA = service.reconcileAttempts(['a1']).then(() => settled.push('A'));
    const pB = service.reconcileAttempts(['a1']).then(() => settled.push('B'));
    const pC = service.reconcileAttempts(['a1']).then(() => settled.push('C'));
    const pD = service.reconcileAttempts(['a1']).then(() => settled.push('D'));

    await Promise.resolve();
    releaseFirst();
    await pA;
    for (let i = 0; i < 10; i++) await Promise.resolve();

    expect(runs).toBe(2);
    expect(trailingCompleted).toBe(false);
    expect(settled).toEqual(['A']);

    releaseTrailing();
    await Promise.all([pB, pC, pD]);
    expect(trailingCompleted).toBe(true);
    expect(runs).toBe(2);
    expect(settled.sort()).toEqual(['A', 'B', 'C', 'D']);
    expect((service as any).reconcileInFlight.size).toBe(0);
  });

  it('terminates in 2 passes for 3+ overlapping callers even when an attempt legitimately stays in_progress', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const service = new TheoryAssessmentService({} as any, {} as any, {} as any, {} as any);
    let runs = 0;

    jest.spyOn(service as any, 'executeReconcileBatch').mockImplementation(async () => {
      runs++;
      if (runs === 1) await firstGate;
      return { processed: 1, finalizedIds: new Set<string>() };
    });

    const callers = [
      service.reconcileAttempts(['future-a1']),
      service.reconcileAttempts(['future-a1']),
      service.reconcileAttempts(['future-a1']),
      service.reconcileAttempts(['future-a1']),
    ];
    await Promise.resolve();
    releaseFirst();
    await Promise.all(callers);

    expect(runs).toBe(2);
    expect((service as any).reconcileInFlight.size).toBe(0);
  });

  it('deduplicates and chunks oversized attemptIds batches into at most 500 IDs per transaction', async () => {
    const service = new TheoryAssessmentService({} as any, {} as any, {} as any, {} as any);
    const chunkSizes: number[] = [];

    jest.spyOn(service as any, 'executeReconcileBatch').mockImplementation(async (...args: unknown[]) => {
      const ids = args[0] as string[];
      chunkSizes.push(ids.length);
      return { processed: ids.length, finalizedIds: new Set(ids) };
    });

    const ids = Array.from({ length: 1250 }, (_, i) => `bulk-${i}`);
    const total = await service.reconcileAttempts([...ids, 'bulk-0', 'bulk-1']);
    expect(total).toBe(1250);
    expect(chunkSizes).toEqual([500, 500, 250]);
    expect((service as any).reconcileInFlight.size).toBe(0);
  });
});
