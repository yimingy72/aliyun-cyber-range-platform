import type { ProvisionJobRecord, RangeInstanceRecord } from '../src/admin/admin-record.types';
import type { SingleInstanceBatchExecutionService } from '../src/admin/single-instance-batch-execution.service';
import type { SystemConfigService } from '../src/admin/system-config.service';
import {
  getSingleInstanceNetworkProfileQuery,
  listPendingProvisionJobsQuery,
  upsertSingleInstanceNetworkProfileQuery,
} from '../src/database/admin-queries';
import {
  AdminTransactionsService,
  SCHEDULING_INSTANCE_SELECT,
} from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import type { RangeProvisionCreateInput } from '../src/provisioning/provisioning.types';
import { createGate } from './support/aliyun-harness';

const url = process.env.NATIVE_BATCH_TEST_DATABASE_URL;
(url ? describe : describe.skip)('native repository with two real PostgreSQL connections', () => {
  const first = new PrismaService({ datasourceUrl: url }),
    second = new PrismaService({ datasourceUrl: url });
  const a = new AdminTransactionsService(first),
    b = new AdminTransactionsService(second);
  afterAll(async () => {
    await first.$disconnect();
    await second.$disconnect();
  });
  it('holds a nonblocking batch execution lock across connections and releases it after completion or rejection', async () => {
    const started = createGate(),
      gate = createGate();
    const running = a.tryWithSingleInstanceBatchProvisionLock('synthetic-queue-batch', async () => {
      started.release();
      await gate.promise;
      return 1;
    });
    await started.promise;
    try {
      const blockedWork = jest.fn();
      expect(await b.tryWithSingleInstanceBatchProvisionLock('synthetic-queue-batch', blockedWork)).toEqual({
        acquired: false,
      });
      expect(blockedWork).not.toHaveBeenCalled();
      expect(await b.tryWithSingleInstanceBatchProvisionLock('synthetic-other-batch', async () => 2)).toEqual(
        { acquired: true, result: 2 },
      );
    } finally {
      gate.release();
      await running;
    }
    await expect(
      a.tryWithSingleInstanceBatchProvisionLock('synthetic-queue-batch', async () => {
        throw new Error('synthetic rollback');
      }),
    ).rejects.toThrow('synthetic rollback');
    expect(await b.tryWithSingleInstanceBatchProvisionLock('synthetic-queue-batch', async () => 3)).toEqual({
      acquired: true,
      result: 3,
    });
  });
  it('serializes control intake across connections and scopes profiles by account UID', async () => {
    const order: string[] = [];
    await Promise.all([
      a.withSingleInstanceControlLock(async () => {
        order.push('first-enter');
        await first.$executeRaw`SELECT pg_sleep(0.03)`;
        order.push('first-exit');
      }),
      b.withSingleInstanceControlLock(async () => {
        order.push('second-enter');
        order.push('second-exit');
      }),
    ]);
    expect(order[1]).toBe(order[0].replace('enter', 'exit'));
    const input = {
      provider: 'alibaba_cloud' as const,
      regionId: 'cn-test',
      zoneId: 'cn-test-a',
      vpcId: 'vpc-test',
      vpcCidr: '10.88.0.0/16',
      vswitchIds: ['vsw-test'],
      vswitchCidrs: ['10.88.1.0/24'],
      securityGroupId: 'sg-test',
      securityGroupName: 'test',
    };
    const [p, q] = await Promise.all([
      upsertSingleInstanceNetworkProfileQuery(first, { ...input, cloudAccountUid: 'synthetic-a' }),
      upsertSingleInstanceNetworkProfileQuery(second, { ...input, cloudAccountUid: 'synthetic-b' }),
    ]);
    expect(p.id).not.toBe(q.id);
    const launchIdentity = {
      ...input,
      cloudAccountUid: 'synthetic-a',
      cloudAccountContextId: 'synthetic-context',
      createdByUserId: 'synthetic-user',
    };
    expect([
      (await getSingleInstanceNetworkProfileQuery(first, launchIdentity))?.id,
      (
        await getSingleInstanceNetworkProfileQuery(second, {
          ...launchIdentity,
          cloudAccountUid: 'synthetic-b',
        })
      )?.id,
    ]).toEqual([p.id, q.id]);
    await Promise.all([
      first.singleInstanceNetworkProfile.delete({ where: { id: p.id } }),
      second.singleInstanceNetworkProfile.delete({ where: { id: q.id } }),
    ]);
  });
  it('queries pending FIFO pages and expired live instances without hydrating runtime secrets', async () => {
    const expiredAt = new Date('2000-01-01T00:00:00Z');
    const instance = await a.createRangeInstance({
      name: 'queue-db-fixture',
      instanceMode: 'single',
      status: 'creating',
      expiresAt: expiredAt.toISOString(),
      runtimeCredentials: { host: { username: 'synthetic', password: 'synthetic-fixture-only' } },
    });
    const listExpired = (now: Date) =>
      second.rangeInstance.findMany({
        where: { status: { in: ['creating', 'running'] }, expiresAt: { lte: now } },
        orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
      });
    try {
      const jobs = [];
      for (let i = 0; i < 3; i++)
        jobs.push(
          await first.provisionJob.create({
            data: {
              id: `queue-synthetic-${i}`,
              rangeInstanceId: instance.id,
              jobType: 'create',
              triggeredBy: 'synthetic',
              createdAt: expiredAt,
              topologySnapshot: { synthetic: true },
            },
          }),
        );
      const firstPage = await listPendingProvisionJobsQuery(first, { limit: 2 });
      expect(firstPage.map((j) => j.id)).toEqual(jobs.slice(0, 2).map((j) => j.id));
      expect(
        (await listPendingProvisionJobsQuery(second, { limit: 1, after: firstPage[1] })).map((j) => j.id),
      ).toEqual([jobs[2].id]);
      expect(firstPage[0]).not.toHaveProperty('topologySnapshot');
      const selected = await first.rangeInstance.findMany({
        where: { id: { in: [instance.id, instance.id] } },
        select: SCHEDULING_INSTANCE_SELECT,
      });
      expect(selected).toHaveLength(1);
      expect(selected[0]).not.toHaveProperty('runtimeCredentials');
      expect((await listExpired(new Date())).map((v) => v.id)).toContain(instance.id);
      await first.rangeInstance.update({ where: { id: instance.id }, data: { status: 'destroyed' } });
      expect((await listExpired(new Date())).map((v) => v.id)).not.toContain(instance.id);
    } finally {
      await first.rangeInstance.delete({ where: { id: instance.id } });
    }
  });
  it('starts ten ranges, dispatches a single during saturation, and refills after just one completion', async () => {
    const waitFor = async (cond: () => boolean | Promise<boolean>) => {
      for (const dl = Date.now() + 5_000; !(await cond());) {
        if (Date.now() >= dl) throw new Error('The expected worker state was not reached');
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    const active = new Map<string, () => void>(),
      ranges: RangeInstanceRecord[] = [],
      started: string[] = [];
    let peak = 0,
      stop = false,
      completion: Promise<unknown> | undefined,
      singleId: string | undefined;
    const create = jest.fn(async ({ rangeInstanceId }: RangeProvisionCreateInput) => {
      started.push(rangeInstanceId);
      await new Promise<void>((rel) => {
        active.set(rangeInstanceId, rel);
        peak = Math.max(peak, active.size);
      });
      active.delete(rangeInstanceId);
      return {
        accessEntry: { hostRole: 'entry', publicIp: null, privateIp: null, ssh: null },
        resourceSummary: { mode: 'dry-run' as const },
      };
    });
    const destroy = jest.fn(async () => undefined);
    const singleExecutor = {
      executeCreateBatch: async (items: { job: ProvisionJobRecord }[]) => {
        for (const { job } of items)
          await a.commitSingleInstanceClaim(
            job,
            { status: 'running', resourceSummary: { mode: 'dry-run' } },
            { status: 'succeeded', finishedAt: new Date() },
          );
      },
    };
    const config = {
      getSnapshot: async () => ({
        provider: 'alibaba_cloud',
        defaultRegion: 'cn-hangzhou',
        defaultZoneId: 'cn-hangzhou-h',
      }),
    };
    const worker = new ProvisioningWorkerService(
      first,
      { mode: 'dry-run', create, destroy },
      config as SystemConfigService,
      singleExecutor as unknown as SingleInstanceBatchExecutionService,
    );
    const scheduler = worker as unknown as {
      startEligiblePendingJobs(): Promise<number>;
      activeTasks: Set<Promise<void>>;
    };
    const stopLoop = new Error('Verify worker loop complete'),
      scan = scheduler.startEligiblePendingJobs.bind(worker);
    jest
      .spyOn(scheduler, 'startEligiblePendingJobs')
      .mockImplementation(() => (stop ? Promise.reject(stopLoop) : scan()));
    jest.spyOn(worker, 'reconcilePlatformResources').mockResolvedValue(undefined as never);
    try {
      for (let i = 0; i < 11; i++) {
        ranges.push(
          await a.createRangeInstance(
            { name: `parallel-range-${i}`, status: 'pending_create' },
            {
              triggeredBy: 'synthetic',
              topologySnapshot: {
                operation: 'create',
                draftRevision: 0,
                templateModulePath: 'fixture/range',
                topologyGraph: {},
                topologySpec: {},
                scenarioTemplateSpec: {},
                compiledProvisionSpec: {},
                compiledSpec: {},
              },
            },
          ),
        );
      }
      completion = expect(worker.runLoop()).rejects.toBe(stopLoop);
      await waitFor(() => active.size === 10);
      const waiting = (
        await first.provisionJob.findMany({
          where: { rangeInstanceId: { in: ranges.map((r) => r.id) }, status: 'pending' },
        })
      )[0];
      expect([Boolean(waiting), peak]).toEqual([true, 10]);
      const original = await first.provisionJob.findUnique({
        where: { id: ranges.find((r) => active.has(r.id))!.lastJobId! },
      });
      expect(await b.claimRangeProvisionJob(original!.id, new Date())).toBeNull();
      expect(
        await b.queueRangeInstanceJob({
          rangeInstanceId: original!.rangeInstanceId,
          jobType: 'destroy',
          triggeredBy: 'synthetic',
          expectedOwnerUserId: null,
          expectedStatus: 'creating',
          nextStatus: 'pending_destroy',
        }),
      ).toBeNull();

      const single = await a.createRangeInstance({
        name: 'single-during-range-saturation',
        status: 'pending_create',
        instanceMode: 'single',
        singleInstanceConfig: {
          baseName: 'single',
          quantityIndex: 1,
          hostKey: 'entry',
          hostName: 'single',
          imageId: 'fixture-image',
          platformImageAssetId: 'fixture-asset',
          imageDisplayName: 'Fixture',
          cpu: 2,
          memory: 4,
          systemDiskSize: 40,
        },
      });
      singleId = single.id;
      const singleJob = await first.provisionJob.create({
        data: { rangeInstanceId: single.id, jobType: 'create', triggeredBy: 'synthetic' },
      });
      await first.rangeInstance.update({ where: { id: single.id }, data: { lastJobId: singleJob.id } });
      const singleQueuedAt = Date.now();
      await waitFor(
        async () =>
          (await first.provisionJob.findUnique({ where: { id: singleJob.id } }))?.status === 'succeeded',
      );
      const singleWaitMs = Date.now() - singleQueuedAt;
      expect([
        active.size,
        (await first.provisionJob.findUnique({ where: { id: waiting.id } }))?.status,
      ]).toEqual([10, 'pending']);

      const freedAt = Date.now();
      active.get(original!.rangeInstanceId)!();
      await waitFor(() => active.has(waiting.rangeInstanceId));
      const refillMs = Date.now() - freedAt;
      expect([active.size, started.length, new Set(started).size]).toEqual([10, 11, 11]);
      for (const rel of active.values()) rel();
      await waitFor(
        async () =>
          (await first.provisionJob.count({
            where: { id: { in: ranges.map((r) => r.lastJobId!) }, status: 'succeeded' },
          })) === 11,
      );
      await first.rangeInstance.update({
        where: { id: ranges[0].id },
        data: { expiresAt: new Date(Date.now() - 60_000) },
      });
      await waitFor(
        async () =>
          (await first.rangeInstance.findUnique({ where: { id: ranges[0].id } }))?.status === 'destroyed',
      );
      expect(destroy).toHaveBeenCalledTimes(1);
      console.log('RANGE_WORKER_CAPACITY', { peak, completedRanges: started.length, singleWaitMs, refillMs });
    } finally {
      stop = true;
      for (const rel of active.values()) rel();
      await completion;
      await Promise.all([...scheduler.activeTasks]);
      await first.rangeInstance.deleteMany({
        where: { id: { in: [...ranges.map((r) => r.id), ...(singleId ? [singleId] : [])] } },
      });
    }
  }, 20_000);
  it('atomically rejects a lost lease and a replaced lastJobId', async () => {
    const instance = await a.createRangeInstance({
      name: 'native-db-test',
      instanceMode: 'single',
      status: 'pending_create',
    });
    const job = await first.provisionJob.create({
      data: { rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'synthetic' },
    });
    await first.rangeInstance.update({ where: { id: instance.id }, data: { lastJobId: job.id } });
    const old = await a.claimProvisionJob(job.id, new Date());
    expect(await a.commitSingleInstanceClaim(old!, { status: 'creating' })).toBe(true);
    await b.requeueInterruptedProvisionJobs(new Date(Date.now() + 1000));
    const next = await b.claimProvisionJob(job.id, new Date(Date.now() + 2000));
    expect([
      await a.commitSingleInstanceClaim(old!, { status: 'create_failed' }),
      await b.commitSingleInstanceClaim(next!, { status: 'creating' }),
    ]).toEqual([false, true]);
    const destroy = await first.provisionJob.create({
      data: { rangeInstanceId: instance.id, jobType: 'destroy', triggeredBy: 'synthetic' },
    });
    await first.rangeInstance.update({
      where: { id: instance.id },
      data: { lastJobId: destroy.id, status: 'pending_destroy' },
    });
    expect(await b.commitSingleInstanceClaim(next!, { status: 'running' })).toBe(false);
    await first.rangeInstance.delete({ where: { id: instance.id } });
  });
});
