import { PrismaService } from '../src/database/prisma.service';
import { AdminTransactionsService } from '../src/database/admin-transactions.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { createGate } from './support/aliyun-harness';

// Opt-in isolated PostgreSQL only; never point this variable at a production database.
const url = process.env.NATIVE_BATCH_TEST_DATABASE_URL;
(url ? describe : describe.skip)('atomic automatic-destroy intake with real PostgreSQL', () => {
  const first = new PrismaService({ datasourceUrl: url }),
    second = new PrismaService({ datasourceUrl: url });
  const a = new AdminTransactionsService(first),
    b = new AdminTransactionsService(second);
  afterAll(async () => {
    await first.$disconnect();
    await second.$disconnect();
  });
  async function fixture() {
    const instance = await a.createRangeInstance({
      name: 'expiry-transaction-fixture',
      instanceMode: 'single',
      status: 'creating',
      expiresAt: '2000-01-01T00:00:00Z',
    });
    const job = await first.provisionJob.create({
      data: { rangeInstanceId: instance.id, jobType: 'refresh_status', triggeredBy: 'fixture' },
    });
    await a.claimProvisionJob(job.id, new Date());
    await first.rangeInstance.update({ where: { id: instance.id }, data: { lastJobId: job.id } });
    return { instance, job };
  }
  it('rolls back supersession and new job insertion when the final instance write fails', async () => {
    const f = await fixture();
    const failing = first.$extends({
      query: {
        rangeInstance: {
          async update({ args, query }) {
            if (args.where.id === f.instance.id && args.data.status === 'pending_destroy')
              throw new Error('fixture final write failure');
            return query(args);
          },
        },
      },
    });
    try {
      await expect(
        new AdminTransactionsService(failing as unknown as PrismaService).queueExpiredSingleInstanceDestroy({
          rangeInstanceId: f.instance.id,
          now: new Date(),
        }),
      ).rejects.toThrow('fixture final write failure');
      expect(await second.provisionJob.findUnique({ where: { id: f.job.id } })).toMatchObject({
        status: 'running',
      });
      expect(await second.rangeInstance.findUnique({ where: { id: f.instance.id } })).toMatchObject({
        status: 'creating',
        lastJobId: f.job.id,
      });
      expect(await second.provisionJob.count({ where: { rangeInstanceId: f.instance.id } })).toBe(1);
      const queued = await b.queueExpiredSingleInstanceDestroy({
        rangeInstanceId: f.instance.id,
        now: new Date(),
      });
      expect(queued).toMatchObject({ jobType: 'destroy', triggeredBy: 'system:auto-expire' });
      expect(await first.provisionJob.findUnique({ where: { id: f.job.id } })).toMatchObject({
        status: 'failed',
      });
      expect(await first.rangeInstance.findUnique({ where: { id: f.instance.id } })).toMatchObject({
        status: 'pending_destroy',
        lastJobId: queued!.id,
      });
      expect(
        await a.queueExpiredSingleInstanceDestroy({ rangeInstanceId: f.instance.id, now: new Date() }),
      ).toBeNull();
      expect(await second.provisionJob.count({ where: { rangeInstanceId: f.instance.id } })).toBe(2);
    } finally {
      await first.rangeInstance.delete({ where: { id: f.instance.id } });
    }
  });
  it('does not wait for another connection holding the manual-intake lock', async () => {
    const f = await fixture(),
      entered = createGate(),
      hold = createGate();
    const held = a.withSingleInstanceControlLock(async () => {
      entered.release();
      await hold.promise;
    });
    await entered.promise;
    try {
      expect(
        await b.queueExpiredSingleInstanceDestroy({ rangeInstanceId: f.instance.id, now: new Date() }),
      ).toBeNull();
      expect(await second.provisionJob.count({ where: { rangeInstanceId: f.instance.id } })).toBe(1);
    } finally {
      hold.release();
      await held;
      await first.rangeInstance.delete({ where: { id: f.instance.id } });
    }
  });
  it('allows only one destroy intake when two connections race', async () => {
    const f = await fixture();
    try {
      const results = await Promise.all(
        [a, b].map((tx) =>
          tx.queueExpiredSingleInstanceDestroy({ rangeInstanceId: f.instance.id, now: new Date() }),
        ),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(
        await second.provisionJob.count({ where: { rangeInstanceId: f.instance.id, jobType: 'destroy' } }),
      ).toBe(1);
    } finally {
      await first.rangeInstance.delete({ where: { id: f.instance.id } });
    }
  });
  it('does not deadlock with a refresh completion that already holds its job row', async () => {
    const f = await fixture(),
      gate = createGate();
    let enter!: (pid: number) => void;
    const entered = new Promise<number>((r) => {
      enter = r;
    });
    const completion = second.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "ProvisionJob" WHERE id = ${f.job.id} FOR UPDATE`;
        const [backend] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
        enter(backend.pid);
        await gate.promise;
        await tx.$queryRaw`SELECT id FROM "RangeInstance" WHERE id = ${f.instance.id} FOR UPDATE`;
        await tx.provisionJob.update({
          where: { id: f.job.id },
          data: { status: 'succeeded', finishedAt: new Date() },
        });
      },
      { timeout: 10_000 },
    );
    const completionOutcome = completion.then(
      () => ({ error: null }),
      (error) => ({ error }),
    );
    const holderPid = await entered;
    const queuedOutcome = a
      .queueExpiredSingleInstanceDestroy({ rangeInstanceId: f.instance.id, now: new Date() })
      .then(
        (result) => ({ result, error: null }),
        (error) => ({ result: null, error }),
      );
    try {
      let waiting = false;
      for (const deadline = Date.now() + 3_000; !waiting && Date.now() < deadline;) {
        const [lock] = await second.$queryRaw<
          Array<{ waiting: boolean }>
        >`SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE ${holderPid} = ANY(pg_blocking_pids(pid))) AS waiting`;
        waiting = lock.waiting;
        if (!waiting) await new Promise((r) => setTimeout(r, 10));
      }
      expect(waiting).toBe(true);
      gate.release();
      expect(await completionOutcome).toEqual({ error: null });
      expect(await queuedOutcome).toMatchObject({ error: null, result: { jobType: 'destroy' } });
      expect(await first.provisionJob.findUnique({ where: { id: f.job.id } })).toMatchObject({
        status: 'succeeded',
      });
      expect(
        await second.provisionJob.count({ where: { rangeInstanceId: f.instance.id, jobType: 'destroy' } }),
      ).toBe(1);
    } finally {
      gate.release();
      await Promise.all([completionOutcome, queuedOutcome]);
      await first.rangeInstance.delete({ where: { id: f.instance.id } });
    }
  });
  it('keeps expired intake and its new job inside the selected workspace', async () => {
    const spaces = await Promise.all(
      ['alibaba_cloud', 'tencent_cloud'].map((p) =>
        first.cloudWorkspace.create({
          data: {
            provider: p as 'alibaba_cloud' | 'tencent_cloud',
            accountUid: String(Date.now()),
            displayName: 'expiry-scope-fixture',
          },
        }),
      ),
    );
    const scopes = spaces.map((s) => ({
      cloudWorkspaceId: s.id,
      provider: s.provider,
      accountUid: s.accountUid,
    }));
    const instances = await Promise.all(
      scopes.map((s) =>
        runInCloudWorkspace(s, () =>
          a.createRangeInstance({
            name: 'expiry-scoped',
            instanceMode: 'single',
            status: 'running',
            expiresAt: '2000-01-01T00:00:00Z',
          }),
        ),
      ),
    );
    try {
      await expect(
        runInCloudWorkspace(scopes[0], () =>
          a.queueExpiredSingleInstanceDestroy({ rangeInstanceId: instances[1].id, now: new Date() }),
        ),
      ).resolves.toBeNull();
      const queued = await runInCloudWorkspace(scopes[0], () =>
        a.queueExpiredSingleInstanceDestroy({ rangeInstanceId: instances[0].id, now: new Date() }),
      );
      expect(queued).toMatchObject({
        cloudWorkspaceId: spaces[0].id,
        rangeInstanceId: instances[0].id,
        jobType: 'destroy',
      });
      expect(await second.rangeInstance.findUnique({ where: { id: instances[1].id } })).toMatchObject({
        status: 'running',
        lastJobId: null,
      });
      expect(await second.provisionJob.count({ where: { cloudWorkspaceId: spaces[1].id } })).toBe(0);
    } finally {
      await first.rangeInstance.deleteMany({ where: { id: { in: instances.map((i) => i.id) } } });
      await first.cloudWorkspace.deleteMany({ where: { id: { in: spaces.map((s) => s.id) } } });
    }
  });
});
