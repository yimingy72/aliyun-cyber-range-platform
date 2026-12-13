import { TheoryAssessmentService } from '../src/assessment/theory-assessment.service';
import { TheoryAssessmentWorkerService } from '../src/assessment/theory-assessment-worker.service';
import {
  frozenQuestions,
  practicalScoringVersion,
  scoreAttempt,
  scoreParsedAttempt,
} from '../src/assessment/theory-assessment-paper';

describe('TheoryAssessment exam sync concurrency & O(1) batch performance', () => {
  const previousMode = process.env.PLATFORM_RBAC_MODE;
  const previousIssuer = process.env.OIDC_ISSUER;
  const issuer = 'http://exam-sync-unit.local.invalid/realms/test';

  beforeAll(() => {
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.OIDC_ISSUER = issuer;
  });

  afterAll(() => {
    if (previousMode === undefined) delete process.env.PLATFORM_RBAC_MODE;
    else process.env.PLATFORM_RBAC_MODE = previousMode;
    if (previousIssuer === undefined) delete process.env.OIDC_ISSUER;
    else process.env.OIDC_ISSUER = previousIssuer;
  });

  function buildPaper(questionCount = 20) {
    const questions: any[] = [];
    for (let i = 0; i < questionCount; i++) {
      questions.push({
        id: `q-${i}`,
        type: i % 3 === 0 ? 'multiple_choice' : 'single_choice',
        title: `Theory Q${i + 1}`,
        stem: `Stem ${i + 1}`,
        points: 2,
        options: [
          { id: 'a', text: 'A' },
          { id: 'b', text: 'B' },
          { id: 'c', text: 'C' },
        ],
        correctOptionIds: i % 3 === 0 ? ['a', 'c'] : ['a'],
      });
    }
    questions.push({
      id: 'pq-1',
      type: 'practical',
      title: 'Practical 1',
      stem: 'Find flags',
      points: 10,
      options: [],
      correctOptionIds: [],
      attachments: [{ id: 'att-1', name: 'lab.zip', size: 1024 }],
      subquestions: [
        { id: 'f1', prompt: 'Flag 1', points: 4, answers: ['flag{alpha}'] },
        { id: 'f2', prompt: 'Flag 2', points: 6, answers: ['flag{beta}'] },
      ],
    });
    return questions;
  }

  it('reconciles 100 learners in O(1) constant DB calls with 100% exact scores and mixed edge cases', async () => {
    const questions = buildPaper(20);
    const now = Date.now();
    const past = new Date(now - 5_000);
    const future = new Date(now + 60_000);
    const classId = 'class-1';
    const taskId = 'task-1';
    const wsId = 'ws-1';

    const studentCount = 100;
    const attempts = Array.from({ length: studentCount }, (_, i) => {
      const id = `att-${i}`;
      const userId = `user-${i}`;
      const isRevoked = i === 95;
      const isStillOpenCap = i === 96;
      const answers = [
        ...Array.from({ length: 10 }, (_, q) => ({
          questionId: `q-${q}`,
          selectedOptionIds: q % 3 === 0 ? ['a', 'c'] : (i % 2 === 0 ? ['a'] : ['b']),
          textAnswer: null as string | null,
        })),
        { questionId: 'pq-1:f1', selectedOptionIds: [], textAnswer: i % 3 === 0 ? 'flag{alpha}' : 'wrong' },
        { questionId: 'pq-1:f2', selectedOptionIds: [], textAnswer: i % 5 === 0 ? 'flag{beta}' : '' },
      ];
      return {
        id,
        taskId,
        userId,
        state: 'in_progress' as const,
        deadline: isStillOpenCap ? new Date(now + 120_000) : past,
        endReason: null as string | null,
        paperRevision: 2,
        participant: { revokedAt: isRevoked ? past : null },
        answers,
      };
    });

    const dbCalls: string[] = [];
    let createdResults: any[] = [];
    const executeRawSqls: string[] = [];

    const tx: any = {
      $executeRaw: jest.fn(async (strings: TemplateStringsArray) => {
        const sql = strings.join(' ');
        if (sql.includes('LOCK TABLE')) {
          dbCalls.push('lockTable');
        } else {
          dbCalls.push('executeRawUpdate');
          executeRawSqls.push(sql);
        }
        return 1;
      }),
      $queryRaw: jest.fn(async (strings: TemplateStringsArray) => {
        const sql = strings.join(' ');
        if (sql.includes('FOR UPDATE SKIP LOCKED')) {
          dbCalls.push('lockAttempts');
          return attempts.map(a => ({ id: a.id }));
        }
        if (sql.includes('FROM "PlatformUser"')) {
          dbCalls.push('readLearnerParticipation');
          return attempts.map((a, i) => ({
            id: a.userId,
            status: 'active',
            lifecycleType: 'class_managed',
            cloudWorkspaceId: wsId,
            accountDeletedAt: null,
            accessBlockReasons: [],
            classDisabledByOperationId: null,
            identityDisabledByOperationId: null,
            oidcIssuer: issuer,
            oidcSubject: `sub-${i}`,
            enrollments: [{
              classId,
              username: `student-${i}`,
              normalizedUsername: `student-${i}`,
              removedAt: null,
              legacyReviewRequired: false,
              class: {
                id: classId,
                name: 'Class 1',
                code: 'C1',
                expiresAt: (i === 96 ? future : new Date(now + 3_600_000)).toISOString(),
                deletedAt: null,
                cloudWorkspaceId: wsId,
                cloudWorkspace: { id: wsId, archivedAt: null, isReadOnly: false, accountUid: 'acc-1' },
              },
            }],
            roles: [{ key: 'learner', permissions: ['module.assessment.access', 'learning.task.participate'] }],
            pendingPhases: [],
          }));
        }
        throw new Error(`Unexpected $queryRaw: ${sql}`);
      }),
      theoryAssessmentAttempt: {
        findMany: jest.fn(async () => {
          dbCalls.push('attempt.findMany');
          return attempts;
        }),
        update: jest.fn(async () => {
          dbCalls.push('attempt.update');
          throw new Error('Per-attempt update must not be called in batch reconcileAttempts!');
        }),
      },
      theoryAssessmentTask: {
        findMany: jest.fn(async () => {
          dbCalls.push('task.findMany');
          return [{
            id: taskId,
            classId,
            kind: 'assessment',
            closesAt: new Date(now + 3_600_000),
            scoringVersion: practicalScoringVersion,
          }];
        }),
      },
      theoryAssessmentPaperSnapshot: {
        findMany: jest.fn(async () => {
          dbCalls.push('snapshot.findMany');
          return [{
            taskId,
            revision: 2,
            scoringVersion: practicalScoringVersion,
            questions,
          }];
        }),
      },
      teachingClass: {
        findMany: jest.fn(async () => {
          dbCalls.push('class.findMany');
          return [{ id: classId, deletedAt: null, cloudWorkspaceId: wsId }];
        }),
      },
      theoryAssessmentResult: {
        createMany: jest.fn(async ({ data }: { data: any[] }) => {
          dbCalls.push('result.createMany');
          createdResults = data;
          return { count: data.length };
        }),
      },
    };

    const prisma: any = {
      $transaction: jest.fn(async (fn: (client: any) => Promise<any>) => fn(tx)),
    };
    const service = new TheoryAssessmentService(prisma, {} as any, {} as any, {} as any);

    const processed = await service.reconcileAttempts(attempts.map(a => a.id));

    expect(processed).toBe(100);
    // Zero per-row updates!
    expect(tx.theoryAssessmentAttempt.update).not.toHaveBeenCalled();
    // Strictly O(1) DB calls: lockTable + lockAttempts + attempt.findMany + task.findMany + snapshot.findMany + readLearnerParticipation + class.findMany + capUpdate + result.createMany + finalizeUpdate = 10!
    expect(dbCalls.length).toBeLessThanOrEqual(11);
    expect(tx.theoryAssessmentResult.createMany).toHaveBeenCalledTimes(1);
    // P2 defensive guards on both bulk UPDATE statements
    expect(executeRawSqls).toHaveLength(2);
    expect(executeRawSqls[0]).toContain('AND a."state" = \'in_progress\' AND a."deadline" > v."deadline"');
    expect(executeRawSqls[1]).toContain('AND a."state" = \'in_progress\'');
    // 99 finalized (98 auto_submitted + 1 revoked interrupted); index 96 was only deadline-capped!
    expect(createdResults).toHaveLength(99);
    const byAttempt = new Map(createdResults.map(r => [r.attemptId, r]));
    expect(byAttempt.get('att-95')).toMatchObject({ status: 'needs_review', score: null });
    expect(byAttempt.has('att-96')).toBe(false);

    // Verify 100% score equivalence against independent scoreAttempt() for every scored learner
    for (let i = 0; i < studentCount; i++) {
      if (i === 95 || i === 96) continue;
      const expected = scoreAttempt(practicalScoringVersion, questions, attempts[i].answers);
      const actual = byAttempt.get(`att-${i}`);
      expect(actual).toBeDefined();
      expect(actual.status).toBe('scored');
      expect(actual.score).toBe(expected.score);
      expect(actual.items).toEqual(expected.items);
    }
  });

  it('coalesces 20 concurrent reconcileAttempts calls on overlapping IDs and never drops trailing unfinalized changes', async () => {
    let releaseFirstBatch!: () => void;
    const firstBatchGate = new Promise<void>(resolve => { releaseFirstBatch = resolve; });
    let batchRuns = 0;
    const stateById = new Map<string, 'in_progress' | 'auto_submitted'>([
      ['a1', 'in_progress'],
      ['a2', 'in_progress'],
    ]);

    const prisma: any = {
      $transaction: jest.fn(async (fn: (client: any) => Promise<any>) => {
        batchRuns++;
        const runNumber = batchRuns;
        if (runNumber === 1) await firstBatchGate;
        const tx: any = {
          $executeRaw: jest.fn(async () => 1),
          $queryRaw: jest.fn(async (strings: TemplateStringsArray) => {
            const sql = strings.join(' ');
            if (sql.includes('FOR UPDATE SKIP LOCKED')) {
              return [...stateById.entries()]
                .filter(([, state]) => state === 'in_progress')
                .map(([id]) => ({ id }));
            }
            // readLearnerParticipation
            return ['u1', 'u2'].map(uid => ({
              id: uid,
              status: 'active',
              lifecycleType: 'class_managed',
              cloudWorkspaceId: 'ws-1',
              accountDeletedAt: null,
              accessBlockReasons: [],
              classDisabledByOperationId: null,
              identityDisabledByOperationId: null,
              oidcIssuer: issuer,
              oidcSubject: `sub-${uid}`,
              enrollments: [{
                classId: 'c1',
                username: uid,
                normalizedUsername: uid,
                removedAt: null,
                legacyReviewRequired: false,
                class: {
                  id: 'c1',
                  name: 'C1',
                  code: 'C1',
                  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
                  deletedAt: null,
                  cloudWorkspaceId: 'ws-1',
                  cloudWorkspace: { id: 'ws-1', archivedAt: null, isReadOnly: false, accountUid: 'acc' },
                },
              }],
              roles: [{ key: 'learner', permissions: ['module.assessment.access', 'learning.task.participate'] }],
              pendingPhases: [],
            }));
          }),
          theoryAssessmentAttempt: {
            findMany: jest.fn(async () => {
              // On run 1: a1 is due (finalized), a2 is still in_progress (not yet expired).
              // On run 2 (trailing): a2 has now expired and gets finalized!
              const list = [];
              if (stateById.get('a1') === 'in_progress') {
                list.push({
                  id: 'a1', taskId: 't1', userId: 'u1', state: 'in_progress',
                  deadline: new Date(Date.now() - 1000), endReason: null, paperRevision: 1,
                  participant: { revokedAt: null }, answers: [],
                });
              }
              if (stateById.get('a2') === 'in_progress') {
                list.push({
                  id: 'a2', taskId: 't1', userId: 'u2', state: 'in_progress',
                  deadline: runNumber === 1 ? new Date(Date.now() + 60_000) : new Date(Date.now() - 1000),
                  endReason: null, paperRevision: 1,
                  participant: { revokedAt: null }, answers: [],
                });
              }
              return list;
            }),
          },
          theoryAssessmentTask: {
            findMany: jest.fn(async () => [{
              id: 't1', classId: 'c1', kind: 'assessment',
              closesAt: new Date(Date.now() + 3_600_000), scoringVersion: practicalScoringVersion,
            }]),
          },
          theoryAssessmentPaperSnapshot: {
            findMany: jest.fn(async () => [{
              taskId: 't1', revision: 1, scoringVersion: practicalScoringVersion, questions: buildPaper(2),
            }]),
          },
          teachingClass: {
            findMany: jest.fn(async () => [{ id: 'c1', deletedAt: null, cloudWorkspaceId: 'ws-1' }]),
          },
          theoryAssessmentResult: {
            createMany: jest.fn(async ({ data }: { data: Array<{ attemptId: string }> }) => {
              for (const row of data) stateById.set(row.attemptId, 'auto_submitted');
              return { count: data.length };
            }),
          },
        };
        return fn(tx);
      }),
    };

    const service = new TheoryAssessmentService(prisma, {} as any, {} as any, {} as any);
    const callers = Array.from({ length: 20 }, () => service.reconcileAttempts(['a1', 'a2']));
    // Release the first batch after all 20 concurrent calls have queued
    await Promise.resolve();
    releaseFirstBatch();
    await Promise.all(callers);

    // Run 1 finalized a1; trailing run 2 caught unfinalized a2 — total 2 DB transactions instead of 20!
    expect(batchRuns).toBe(2);
    expect(stateById.get('a1')).toBe('auto_submitted');
    expect(stateById.get('a2')).toBe('auto_submitted');
  });

  it('TheoryAssessmentWorkerService drains >100 due attempts in one tick and coalesces 10 concurrent runOnce calls', async () => {
    const remaining = Array.from({ length: 150 }, (_, i) => `due-${i}`);
    let reconcileCalls = 0;
    let dueQueryCalls = 0;
    let releaseFirstReconcile!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirstReconcile = resolve; });

    const prisma: any = {
      $queryRaw: jest.fn(async (strings: TemplateStringsArray) => {
        const sql = strings.join(' ');
        if (sql.includes('JOIN "TheoryAssessmentTask"')) return [];
        dueQueryCalls++;
        return remaining.slice(0, 100).map(id => ({ id }));
      }),
      theoryAssessmentAttempt: {
        findMany: jest.fn(async () => []),
      },
    };
    const assessment: any = {
      reconcileAttempts: jest.fn(async (ids: string[]) => {
        reconcileCalls++;
        if (reconcileCalls === 1) await firstGate;
        const set = new Set(ids);
        let removed = 0;
        for (let i = remaining.length - 1; i >= 0; i--) {
          if (set.has(remaining[i])) {
            remaining.splice(i, 1);
            removed++;
          }
        }
        return removed;
      }),
    };

    const worker = new TheoryAssessmentWorkerService(prisma, assessment);

    // Trigger 10 concurrent runOnce() calls while pass 1 is blocked
    const runs = Array.from({ length: 10 }, () => worker.runOnce());
    await new Promise(resolve => setImmediate(resolve));
    // Simulate a late attempt becoming due right while pass 1 is in-flight
    remaining.push('late-due-151');
    releaseFirstReconcile();
    await Promise.all(runs);

    // Every single one of the 151 due attempts (including late-due-151!) was reconciled!
    expect(remaining).toHaveLength(0);
    // Pass 1 drained 100 + 51 = 2 batches, then 1 coalesced trailing pass saw 0 due (NOT 10 concurrent passes!)
    expect(reconcileCalls).toBe(2);
    expect(dueQueryCalls).toBeLessThanOrEqual(4);
  });

  it('memoizes frozenQuestions on identical paper references without risking stale validation on new objects', () => {
    const paperA = buildPaper(15);
    const parsed1 = frozenQuestions(paperA);
    const parsed2 = frozenQuestions(paperA);
    expect(parsed1).toBe(parsed2);

    const paperB = JSON.parse(JSON.stringify(paperA));
    const parsed3 = frozenQuestions(paperB);
    expect(parsed3).not.toBe(parsed1);

    const answers = [{ questionId: 'q-0', selectedOptionIds: ['a', 'c'], textAnswer: null }];
    expect(scoreParsedAttempt(practicalScoringVersion, parsed1, answers)).toEqual(
      scoreAttempt(practicalScoringVersion, paperA, answers),
    );
  });

  it('isolates upstream reconcileAttempts errors from overlapping waiters and leaves zero leaked state (P1-1A)', async () => {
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

  it('preserves trailing-edge rerun for overlapping IDs when freshIds fail in a mixed batch (P1-1B)', async () => {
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
        // Pass 1 leaves a1 unfinalized so a trailing pass is required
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
    // Even though freshIds=['a3'] failed, overlapping 'a1' still completed its trailing pass!
    expect(finalized.has('a1')).toBe(true);
    expect(calls).toEqual([['a1'], ['a3'], ['a1']]);
    expect((service as any).reconcileInFlight.size).toBe(0);
  });

  it('keeps 3+ overlapping reconcileAttempts callers waiting until the shared trailing pass finishes (P1-2)', async () => {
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
    // Flush several microtask turns while trailing batch is still paused
    for (let i = 0; i < 10; i++) await Promise.resolve();

    expect(runs).toBe(2);
    expect(trailingCompleted).toBe(false);
    // CRITICAL: Neither B, C, nor D may resolve before the trailing transaction commits!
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
      // Attempt deadline is in the future, so it legitimately remains unfinalized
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

  it('chunks oversized attemptIds batches into at most 500 IDs per transaction (P2)', async () => {
    const service = new TheoryAssessmentService({} as any, {} as any, {} as any, {} as any);
    const chunkSizes: number[] = [];

    jest.spyOn(service as any, 'executeReconcileBatch').mockImplementation(async (...args: unknown[]) => {
      const ids = args[0] as string[];
      chunkSizes.push(ids.length);
      return { processed: ids.length, finalizedIds: new Set(ids) };
    });

    const ids = Array.from({ length: 1250 }, (_, i) => `bulk-${i}`);
    // Include duplicates to verify deduplication before chunking
    const total = await service.reconcileAttempts([...ids, 'bulk-0', 'bulk-1']);
    expect(total).toBe(1250);
    expect(chunkSizes).toEqual([500, 500, 250]);
    expect((service as any).reconcileInFlight.size).toBe(0);
  });
});
