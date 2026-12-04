import { InstancePowerService } from '../src/admin/instance-power.service';
import { powerSourceDigest, type PowerPlan } from '../src/admin/instance-power-types';
import { PrismaService } from '../src/database/prisma.service';
import { PrismaAdminRepository } from '../src/database/prisma-admin.repository';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
const url = process.env.POWER_TEST_DATABASE_URL;
if (url && (new URL(url).hostname !== 'eco-stop-db' || new URL(url).pathname !== '/power_test'))
  throw new Error('Power regression requires its isolated Docker database');
const databaseDescribe = url ? describe : describe.skip;
const scope = { cloudWorkspaceId: 'power-repository-test', provider: 'alibaba_cloud' as const, accountUid: '100001' };
databaseDescribe('power migration, CAS and worker claims', () => {
  let prisma: PrismaService, repository: PrismaAdminRepository;
  beforeAll(async () => runInSystemCloudWorkspaceScope(async () => {
    prisma = new PrismaService({ datasources: { db: { url: url! } } }); repository = new PrismaAdminRepository(prisma);
    await prisma.cloudWorkspace.create({ data: { id: scope.cloudWorkspaceId, provider: scope.provider, accountUid: scope.accountUid, displayName: 'Ephemeral power test' } });
  }));
  afterAll(async () => {
    await runInSystemCloudWorkspaceScope(async () => {
      await prisma.rangeInstance.updateMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId }, data: { lastJobId: null } });
      await prisma.provisionJobStepLog.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } });
      await prisma.provisionJob.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } });
      await prisma.rangeInstance.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } });
      await prisma.cloudWorkspace.delete({ where: { id: scope.cloudWorkspaceId } });
    }); await prisma.$disconnect();
  });
  it.each(['single', 'range'] as const)('atomically queues and completes only the owned %s power claim', async instanceMode => runInCloudWorkspace(scope, async () => {
    const row = await repository.createRangeInstance({ name: 'power-CAS', status: 'running', instanceMode });
    const queued = await Promise.allSettled(Array.from({ length: 4 }, () => repository.saveInstancePowerControl(row.id, row.updatedAt,
      { version: 1, state: 'running', phase: 'stopping' }, { rangeInstanceId: row.id, jobType: 'economical_stop', triggeredBy: 'fixture' })));
    const success = queued.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []); expect(success).toHaveLength(1);
    const job = instanceMode === 'range' ? await repository.claimRangeProvisionJob(success[0].job!.id, new Date()) : await repository.claimProvisionJob(success[0].job!.id, new Date());
    expect(job).toBeTruthy();
    expect(await repository.updateInstancePowerForClaim(job!.id, new Date(0), { powerControl: { version: 1, state: 'unknown' } }, { status: 'failed' })).toBe(false);
    expect(await repository.updateInstancePowerForClaim(job!.id, job!.startedAt!, { powerControl: { version: 1, state: 'economical_stopped' } }, { status: 'succeeded', finishedAt: new Date() })).toBe(true);
    expect(await repository.getRangeInstanceById(row.id)).toMatchObject({ status: 'running', powerControl: { state: 'economical_stopped' } });
    expect(await runInCloudWorkspace({ ...scope, cloudWorkspaceId: 'foreign' }, () => repository.getRangeInstanceById(row.id))).toBeNull();
  }));
  it('arbitrates duplicate workers and cancellation with one connection per client', async () => runInCloudWorkspace(scope, async () => {
    const smallPool = new URL(url!);
    smallPool.searchParams.set('connection_limit', '1');
    smallPool.searchParams.set('pool_timeout', '1');
    const clients = [1, 2].map(() => new PrismaService({ datasourceUrl: smallPool.href }));
    const [worker, other] = clients.map(client => new InstancePowerService(new PrismaAdminRepository(client), {} as never, {} as never));
    const actor = { id: 'schedule-pool-owner', role: 'admin' as const };
    await repository.createPlatformUser({ ...actor, username: actor.id, passwordHash: 'fixture' });
    async function appointment() {
      const row = await repository.createRangeInstance({ name: 'schedule-race', status: 'running', instanceMode: 'single', ownerUserId: actor.id });
      const target = { id: row.id, kind: 'single' as const }, at = new Date().toISOString();
      const plan: PowerPlan = { version: 1, target, instanceId: row.id, instanceName: row.name, instanceMode: 'single', ownerUserId: actor.id,
        cloudWorkspaceId: scope.cloudWorkspaceId, cloudAccountContextId: 'fixture', accountUid: scope.accountUid, regionId: 'fixture',
        previousJobId: null, expiresAt: null, sourceDigest: powerSourceDigest(row), hosts: [] };
      const schedule = { id: 'schedule-' + row.id, revision: 1, triggeredBy: actor.id, createdAt: at, updatedAt: at, at, status: 'scheduled' as const, plan };
      await repository.saveInstancePowerControl(row.id, row.updatedAt, { version: 1, state: 'running', schedule });
      return { target, expected: [{ instanceId: row.id, scheduleId: schedule.id, revision: 1 }] };
    }
    try {
      const cancelled = await appointment();
      const cancel = await Promise.allSettled([worker, other].map(service => service.cancel(cancelled.target, actor, cancelled.expected)));
      expect(cancel.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      expect(cancel.find(r => r.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
      const due = await appointment(), race = await appointment();
      const [cancelWhileDue, firstWorker, secondWorker] = await Promise.allSettled([other.cancel(race.target, actor, race.expected), worker.processSchedules(), other.processSchedules()]);
      expect([firstWorker.status, secondWorker.status]).toEqual(['fulfilled', 'fulfilled']);
      const jobs = await repository.listProvisionJobs(race.target.id);
      if (cancelWhileDue.status === 'fulfilled') {
        expect(jobs).toHaveLength(0);
        expect((await repository.getRangeInstanceById(race.target.id))?.powerControl?.schedule?.status).toBe('cancelled');
      } else {
        expect(cancelWhileDue.reason).toMatchObject({ status: 409 });
        expect(jobs).toHaveLength(1);
        expect((await repository.getRangeInstanceById(race.target.id))?.powerControl?.schedule?.jobId).toBe(jobs[0].id);
      }
      const queued = await repository.listProvisionJobs(due.target.id);
      expect(queued).toHaveLength(1);
      expect((await repository.getRangeInstanceById(due.target.id))?.powerControl?.schedule).toMatchObject({ status: 'queued', jobId: queued[0].id });
    } finally {
      await Promise.all(clients.map(client => client.$disconnect()));
      await prisma.platformUser.delete({ where: { id: actor.id } });
    }
  }));
  it('rolls back batch enqueue if any member CAS fails', async () => runInCloudWorkspace(scope, async () => {
    const one = await repository.createRangeInstance({ name: 'one', status: 'running', instanceMode: 'single' });
    const two = await repository.createRangeInstance({ name: 'two', status: 'running', instanceMode: 'single' });
    await expect(repository.withSingleInstanceTransaction(async tx => {
      await tx.saveInstancePowerControl(one.id, one.updatedAt, { version: 1, state: 'running', phase: 'stopping' }, { rangeInstanceId: one.id, jobType: 'economical_stop', triggeredBy: 'fixture' });
      if (!await tx.saveInstancePowerControl(two.id, new Date(0), { version: 1, state: 'running' })) throw new Error('stale');
    })).rejects.toThrow('stale');
    expect((await repository.listProvisionJobs()).filter(job => job.rangeInstanceId === one.id)).toHaveLength(0);
    expect((await repository.getRangeInstanceById(one.id))?.powerControl).toBeNull();
  }));
  it('finds persisted due schedules without dispatching future or cancelled appointments', async () => runInCloudWorkspace(scope, async () => {
    const row = await repository.createRangeInstance({ name: 'schedule-query', status: 'running', instanceMode: 'single' });
    const at = new Date(Date.now() + 60_000).toISOString();
    const control = { version: 1 as const, state: 'running' as const, schedule: { id: 'schedule', revision: 1, at, triggeredBy: 'fixture',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), status: 'scheduled' as const, plan: {} as any } };
    const saved = await repository.saveInstancePowerControl(row.id, row.updatedAt, control);
    expect((await repository.listDuePowerSchedules(new Date())).some(item => item.id === row.id)).toBe(false);
    expect((await repository.listDuePowerSchedules(new Date(at))).some(item => item.id === row.id)).toBe(true);
    await repository.saveInstancePowerControl(row.id, saved!.instance.updatedAt, { ...control, schedule: { ...control.schedule, status: 'cancelled', revision: 2 } });
    expect((await repository.listDuePowerSchedules(new Date(at))).some(item => item.id === row.id)).toBe(false);
  }));
});
