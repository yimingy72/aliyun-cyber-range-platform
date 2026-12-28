import type { AdminRepository, CreateIdempotentOperationInput, CreateRangeTemplateFromInstanceInput, ProvisionJobTopologySnapshot, QueueRangeInstanceJobInput } from '../src/admin/admin.repository';
import { type PowerPlan, powerSourceDigest } from '../src/admin/instance-power-types';
import { InstancePowerService } from '../src/admin/instance-power.service';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { PrismaAdminRepository } from '../src/database/prisma-admin.repository';
import { PrismaService } from '../src/database/prisma.service';
import { OperationControlService } from '../src/operations/operation-control.service';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';
import { randomUUID } from 'node:crypto';

describe('range-launch-batches.repository', () => {
const url = process.env.WORKSPACE_TEST_DATABASE_URL;

if (url && (!['postgres', 'workspace-test-postgres'].includes(new URL(url).hostname)
  || new URL(url).pathname !== '/cyber_range_workspace_test')) throw new Error('Batch receipt regression requires isolated PostgreSQL');

(url ? describe : describe.skip)('range launch receipt projection in PostgreSQL', () => {
  let prisma: PrismaService, repository: PrismaAdminRepository;
  const first = { cloudWorkspaceId: `batch-${randomUUID()}`, provider: 'alibaba_cloud' as const, accountUid: 'fixture-a' };
  const other = { cloudWorkspaceId: `batch-${randomUUID()}`, provider: 'alibaba_cloud' as const, accountUid: 'fixture-b' };
  beforeAll(async () => {
    prisma = new PrismaService({ datasources: { db: { url } } }); await prisma.$connect();
    repository = new PrismaAdminRepository(prisma);
    for (const scope of [first, other]) await runInSystemCloudWorkspaceScope(() => prisma.cloudWorkspace.create({ data: {
      id: scope.cloudWorkspaceId, provider: scope.provider, accountUid: scope.accountUid, displayName: 'isolated batch receipt fixture' } }));
    for (const scope of [first, other]) await runInCloudWorkspace(scope, async () => {
      for (const [index, toolName, status] of [[1, 'web_range_instance_launch', 'succeeded'], [2, 'web_range_instance_launch', 'failed'],
        [3, 'web_single_instance_batch_launch', 'succeeded']] as const) {
        await prisma.idempotentOperation.create({ data: { actorUserId: 'fixture-user', toolName, status,
          idempotencyKey: `${scope.cloudWorkspaceId}-${index}`, argumentsHash: 'fixture', operationId: randomUUID(),
          result: { id: `range-${index}`, runtimeCredentials: { host: { password: 'fixture-secret' } } } } });
      }
    });
  });
  afterAll(async () => {
    try { await runInSystemCloudWorkspaceScope(async () => {
      const ids = [first.cloudWorkspaceId, other.cloudWorkspaceId];
      await prisma.idempotentOperation.deleteMany({ where: { cloudWorkspaceId: { in: ids } } });
      await prisma.cloudWorkspace.deleteMany({ where: { id: { in: ids } } });
    }); } finally { await prisma.$disconnect(); }
  });
  it('filters workspace, operation, status and requested IDs while returning no saved response', async () => runInCloudWorkspace(first, async () => {
    expect(await repository.listRangeLaunchReceipts(['range-1', 'range-2', 'range-3', 'range-1'])).toEqual([{
      cloudWorkspaceId: first.cloudWorkspaceId, actorUserId: 'fixture-user', rangeInstanceId: 'range-1', idempotencyKey: `${first.cloudWorkspaceId}-1`,
    }]);
    expect(await repository.listRangeLaunchReceipts(["range-1') OR TRUE --"])).toEqual([]);
    expect(await repository.listRangeLaunchReceipts(['not-found'])).toEqual([]);
  }));
  it('uses the caller workspace even for identical result IDs', async () => runInCloudWorkspace(other, async () => {
    const receipts = await repository.listRangeLaunchReceipts(['range-1']);
    expect(receipts).toHaveLength(1); expect(receipts[0].cloudWorkspaceId).toBe(other.cloudWorkspaceId);
  }));
  it('fails closed without a workspace and avoids a query for empty lists', async () => {
    await expect(repository.listRangeLaunchReceipts(['range-1'])).rejects.toThrow();
    expect(await repository.listRangeLaunchReceipts([])).toEqual([]);
  });
});
});

describe('range-recovery-intake.repository', () => {
const url = process.env.WORKSPACE_TEST_DATABASE_URL;

if (url && (!['postgres', 'workspace-test-postgres'].includes(new URL(url).hostname)
  || !['/cyber_range_workspace_test', '/workspace_audit'].includes(new URL(url).pathname))) throw new Error('Recovery intake regression requires isolated PostgreSQL');

(url ? describe : describe.skip)('range recovery intake atomicity in PostgreSQL', () => {
  let first: PrismaService, second: PrismaService, repository: PrismaAdminRepository, peer: PrismaAdminRepository;
  const workspaceId = `recovery-${randomUUID()}`;
  const scope = { cloudWorkspaceId: workspaceId, provider: 'alibaba_cloud' as const, accountUid: randomUUID() };
  let rangeId: string;
  beforeAll(async () => {
    first = new PrismaService({ datasources: { db: { url } } });
    second = new PrismaService({ datasources: { db: { url } } });
    await Promise.all([first.$connect(), second.$connect()]);
    repository = new PrismaAdminRepository(first); peer = new PrismaAdminRepository(second);
    await runInSystemCloudWorkspaceScope(() => first.cloudWorkspace.create({ data: { id: workspaceId,
      provider: scope.provider, accountUid: scope.accountUid, displayName: 'recovery transaction fixture' } }));
  });
  const cleanup = () => runInCloudWorkspace(scope, async () => {
    await first.operationAuditEvent.deleteMany(); await first.idempotentOperation.deleteMany();
    await first.rangeInstance.updateMany({ data: { lastJobId: null } });
    await first.provisionJobStepLog.deleteMany(); await first.provisionJob.deleteMany(); await first.rangeInstance.deleteMany();
  });
  beforeEach(async () => {
    await cleanup();
    rangeId = (await runInCloudWorkspace(scope, () => repository.createRangeInstance({ name: 'recovery fixture',
      instanceMode: 'range', status: 'create_failed' }))).id;
  });
  afterAll(async () => {
    try { await cleanup(); await runInSystemCloudWorkspaceScope(() => first.cloudWorkspace.deleteMany({ where: { id: workspaceId } })); }
    finally { await Promise.all([first.$disconnect(), second.$disconnect()]); }
  });
  function operation(key = 'recovery-key'): CreateIdempotentOperationInput {
    return { cloudWorkspaceId: workspaceId, actorUserId: 'recovery-actor', toolName: 'web_range_instance_retry',
      idempotencyKey: key, argumentsHash: 'same-range-and-action-hash', operationId: randomUUID() };
  }
  function input(op: CreateIdempotentOperationInput): QueueRangeInstanceJobInput {
    return { rangeInstanceId: rangeId, jobType: 'retry', triggeredBy: op.actorUserId, expectedStatus: 'create_failed',
      expectedOwnerUserId: null, nextStatus: 'pending_create', intakeOperation: op };
  }
  it('admits only one job for concurrent same-key requests and retains the receipt after job failure', async () => runInCloudWorkspace(scope, async () => {
    const original = operation();
    const [a, b] = await Promise.all([repository.queueRangeInstanceJob(input(original)), peer.queueRangeInstanceJob(input({ ...original, operationId: randomUUID() }))]);
    expect(a!.id).toBe(b!.id);
    expect(await first.provisionJob.count()).toBe(1);
    expect(await first.idempotentOperation.findFirst()).toMatchObject({ status: 'succeeded', result: { id: a!.id } });
    await first.provisionJob.update({ where: { id: a!.id }, data: { status: 'failed' } });
    await first.rangeInstance.update({ where: { id: rangeId }, data: { status: 'create_failed' } });
    expect((await peer.queueRangeInstanceJob(input(original)))!.id).toBe(a!.id);
    expect(await first.provisionJob.count()).toBe(1);
  }));
  it('preserves an accepted result when a same-key late handler reports rejection', async () => runInCloudWorkspace(scope, async () => {
    const op = operation();
    const job = await repository.queueRangeInstanceJob(input(op));
    expect(await peer.rejectRangeInstanceIntake({ ...op, operationId: randomUUID() }, 'HTTP_400')).toMatchObject({ status: 'succeeded', result: { id: job!.id } });
  }));
  it('makes a definitive rejection a barrier to the delayed original handler', async () => runInCloudWorkspace(scope, async () => {
    const op = operation();
    await peer.rejectRangeInstanceIntake({ ...op, operationId: randomUUID() }, 'HTTP_400');
    expect(await repository.queueRangeInstanceJob(input(op))).toBeNull();
    expect(await first.provisionJob.count()).toBe(0);
    expect((await first.rangeInstance.findUniqueOrThrow({ where: { id: rangeId } })).status).toBe('create_failed');
  }));
  it('rolls back the job and lastJobId if the receipt cannot be inserted', async () => runInCloudWorkspace(scope, async () => {
    await first.$executeRawUnsafe('ALTER TABLE "IdempotentOperation" ADD CONSTRAINT "recovery_test_abort" CHECK ("idempotencyKey" <> \'abort-proof\')');
    try {
      await expect(repository.queueRangeInstanceJob(input(operation('abort-proof')))).rejects.toThrow();
      expect(await first.provisionJob.count()).toBe(0);
      expect(await first.idempotentOperation.count()).toBe(0);
      expect(await first.rangeInstance.findUniqueOrThrow({ where: { id: rangeId } })).toMatchObject({ status: 'create_failed', lastJobId: null });
    } finally { await first.$executeRawUnsafe('ALTER TABLE "IdempotentOperation" DROP CONSTRAINT "recovery_test_abort"'); }
  }));
  it('rejects key reuse with another request hash without changing its accepted result', async () => runInCloudWorkspace(scope, async () => {
    const op = operation();
    const job = await repository.queueRangeInstanceJob(input(op));
    await expect(peer.queueRangeInstanceJob(input({ ...op, argumentsHash: 'different-range-or-action', operationId: randomUUID() }))).rejects.toThrow('另一恢复请求');
    expect(await first.provisionJob.count()).toBe(1);
    expect((await first.idempotentOperation.findFirst())!.result).toEqual({ id: job!.id });
  }));
});
});

describe('range-template-copy.repository', () => {
const dbUrl = process.env.WORKSPACE_TEST_DATABASE_URL;

for (const mode of ['memory', 'postgres'] as const) {
 const suite = mode === 'memory' || dbUrl ? describe : describe.skip;
 suite(`atomic runtime template copy (${mode})`, () => {
  let repository: AdminRepository; let prisma: PrismaService | undefined; let scope: { cloudWorkspaceId: string; provider: 'alibaba_cloud'; accountUid: string };
  beforeEach(async () => {
   scope = { cloudWorkspaceId: `copy-${randomUUID()}`, provider: 'alibaba_cloud', accountUid: 'fixture' };
   if (mode === 'memory') repository = createMemoryAdminRepository();
   else { prisma = new PrismaService({ datasourceUrl: dbUrl }); await prisma.$connect(); repository = new PrismaAdminRepository(prisma); await runInSystemCloudWorkspaceScope(() => prisma!.cloudWorkspace.create({ data: { id: scope.cloudWorkspaceId, provider: scope.provider, accountUid: scope.accountUid, displayName: 'isolated test' } })); }
  });
  afterEach(async () => {
   if (prisma) { await runInSystemCloudWorkspaceScope(async () => {
    await prisma!.idempotentOperation.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } });
    await prisma!.rangeInstance.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } });
    await prisma!.rangeTemplate.updateMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId }, data: { currentDraftVersionId: null } });
    await prisma!.rangeTemplateVersion.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } });
    await prisma!.rangeTemplate.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } });
    await prisma!.platformUser.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } });
    await prisma!.cloudWorkspace.delete({ where: { id: scope.cloudWorkspaceId } });
   }); await prisma.$disconnect(); prisma = undefined; }
  });
  const run = <T>(fn: () => T) => runInCloudWorkspace(scope, fn);
  async function input(): Promise<CreateRangeTemplateFromInstanceInput> {
   if (prisma) await prisma.platformUser.create({ data: { id: 'owner', username: 'owner', loginUsername: `owner-${scope.cloudWorkspaceId}`, passwordHash: 'fixture', role: 'user' } });
   const original = await repository.createRangeTemplate({ name: 'source', slug: randomUUID(), version: 'v1', ownerUserId: 'owner', modulePathOrRef: 'fixture', topologySpec: {} as any });
   const instance = await repository.createRangeInstance({ name: 'running', ownerUserId: 'owner', status: 'running', instanceMode: 'range', templateId: original.id, draftRevision: 4, draftTopologyGraph: { nodes: [] }, draftTopologySpec: {}, draftScenarioTemplateSpec: {}, draftCompiledProvisionSpec: {} });
   return { rangeInstanceId: instance.id, expectedDraftRevision: 4, actorUserId: 'owner', isAdmin: false, idempotencyKey: 'stable', argumentsHash: 'fixed-request', operationId: randomUUID(), template: { name: 'copy', slug: randomUUID(), version: 'v1', createdBy: 'owner', ownerUserId: 'owner', visibility: 'private', cloudProvider: 'alibaba_cloud', modulePathOrRef: 'fixture', topologySpec: {} as any, topologyGraph: { nodes: [] } } };
  }
  it('commits the new template, draft version and replay receipt atomically', () => run(async () => {
   const payload = await input(); const result = await repository.createRangeTemplateFromInstance(payload);
   expect(result).toMatchObject({ visibility: 'private', sourceDraftRevision: 4 });
   const created = await repository.getRangeTemplateById(result!.templateId); expect(created?.currentDraftVersion?.templateId).toBe(result!.templateId);
   expect(await repository.getIdempotentOperation('owner', 'range_instance_save_as_template', 'stable')).toMatchObject({ status: 'succeeded', result });
   await repository.updateRangeInstance(payload.rangeInstanceId, { draftRevision: 5, draftTopologyGraph: null });
   expect(await repository.createRangeTemplateFromInstance(payload)).toEqual(result); expect(await repository.listRangeTemplates()).toHaveLength(2);
  }));
  it('produces one template under simultaneous identical submissions', () => run(async () => {
   const payload = await input(); const results = await Promise.allSettled([repository.createRangeTemplateFromInstance(payload), repository.createRangeTemplateFromInstance({ ...payload, operationId: randomUUID() })]);
   expect(results.some(result => result.status === 'fulfilled' && result.value)).toBe(true);
   const replay = await repository.createRangeTemplateFromInstance(payload);
   expect(await repository.listRangeTemplates()).toHaveLength(2); expect(replay?.templateId).toBeTruthy();
  }));
  it.each(['revision', 'owner', 'workspace'] as const)('rejects changed %s without orphaned template/version/receipt', async cause => {
   const payload = await run(input);
   const execute = async () => {
    if (cause === 'revision') await repository.updateRangeInstance(payload.rangeInstanceId, { draftRevision: 6 });
    const result = await repository.createRangeTemplateFromInstance({ ...payload, ...(cause === 'owner' ? { actorUserId: 'intruder' } : {}) });
    expect(result).toBeNull(); expect(await repository.getIdempotentOperation(payload.actorUserId, 'range_instance_save_as_template', 'stable')).toBeNull();
   };
   if (cause === 'workspace') await runInCloudWorkspace({ ...scope, cloudWorkspaceId: 'other-space' }, execute); else await run(execute);
   await run(async () => { expect(await repository.listRangeTemplates()).toHaveLength(1); if (prisma) expect(await prisma.rangeTemplateVersion.count()).toBe(1); });
  });
 });
}
});

describe('web-launch-idempotency.repository', () => {
const suite = process.env.DATABASE_URL ? describe : describe.skip;

suite('Web launch idempotency across API processes (PostgreSQL)', () => {
  let prisma: PrismaService;
  let repository: PrismaAdminRepository;
  let scope: { cloudWorkspaceId: string; provider: 'alibaba_cloud'; accountUid: string };
  beforeAll(async () => { prisma = new PrismaService(); await prisma.$connect(); repository = new PrismaAdminRepository(prisma); });
  afterAll(async () => { await prisma.$disconnect(); });
  beforeEach(async () => {
    scope = { cloudWorkspaceId: `launch-${randomUUID()}`, provider: 'alibaba_cloud', accountUid: 'fixture-account' };
    await runInSystemCloudWorkspaceScope(() => prisma.cloudWorkspace.create({ data: { id: scope.cloudWorkspaceId,
      provider: scope.provider, accountUid: scope.accountUid, displayName: 'isolated launch receipt test' } }));
  });
  afterEach(async () => runInSystemCloudWorkspaceScope(async () => {
    await prisma.operationAuditEvent.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } });
    await prisma.idempotentOperation.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } });
    await prisma.cloudWorkspace.delete({ where: { id: scope.cloudWorkspaceId } });
  }));

  it.each(['web_single_instance_batch_launch', 'web_range_instance_launch'])('creates one receipt and one intake for simultaneous %s requests', async toolName => runInCloudWorkspace(scope, async () => {
    let release!: () => void;
    let signal!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { signal = resolve; });
    const execute = jest.fn(async () => { signal(); await pending; return { id: 'allocated-once', status: 'pending_create' }; });
    const input = { context: { user: { id: 'fixture-user', username: 'fixture-user', role: 'user' as const }, source: 'web' as const, oauthClientId: 'platform-web' },
      metadata: { requestId: randomUUID(), idempotencyKey: 'stable-key', confirmationId: null }, toolName,
      arguments: { name: 'same launch', quantity: 50 }, targetType: 'instance', execute };
    const first = new OperationControlService(repository).executeIdempotent(input);
    await started;
    try {
      await expect(new OperationControlService(new PrismaAdminRepository(prisma)).executeIdempotent(input)).rejects.toMatchObject({ status: 409 });
    } finally { release(); }
    expect(await first).toEqual({ id: 'allocated-once', status: 'pending_create' });
    const replay = new OperationControlService(new PrismaAdminRepository(prisma));
    expect(await replay.executeIdempotent(input)).toEqual({ id: 'allocated-once', status: 'pending_create' });
    await expect(replay.executeIdempotent({ ...input, arguments: { name: 'other launch', quantity: 99 } })).rejects.toMatchObject({ status: 409 });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await prisma.idempotentOperation.count()).toBe(1);
  }));
});
});

describe('instance-expiry-prisma', () => {
const url = process.env.WORKSPACE_TEST_DATABASE_URL;

if (url && (!['postgres', 'workspace-test-postgres', 'localhost', '127.0.0.1'].includes(new URL(url).hostname) || new URL(url).pathname !== '/cyber_range_workspace_test'))
  throw new Error('Expiry regression requires the isolated Docker PostgreSQL fixture');

const scope = { cloudWorkspaceId: 'expiry-repository-space', provider: 'alibaba_cloud' as const, accountUid: 'fixture-account' };

(url ? describe : describe.skip)('expiry transactions and recovery fences', () => {
  const prisma = new PrismaService({ datasourceUrl: url }), repo = new PrismaAdminRepository(prisma);
  const second = new PrismaService({ datasourceUrl: url }), other = new PrismaAdminRepository(second);
  beforeAll(async () => runInSystemCloudWorkspaceScope(async () => {
    await prisma.cloudWorkspace.upsert({ where: { id: scope.cloudWorkspaceId }, update: {}, create: { id: scope.cloudWorkspaceId, provider: scope.provider, accountUid: scope.accountUid, displayName: 'Expiry fixture' } });
  }));
  afterAll(async () => {
    await runInSystemCloudWorkspaceScope(async () => {
      await prisma.rangeInstance.updateMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId }, data: { lastJobId: null } });
      await prisma.provisionJobStepLog.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } });
      await prisma.provisionJob.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } });
      await prisma.rangeInstance.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } });
      await prisma.cloudWorkspace.deleteMany({ where: { id: scope.cloudWorkspaceId } });
    });
    await prisma.$disconnect(); await second.$disconnect();
  });
  const inSpace = <T>(work: () => Promise<T>) => runInCloudWorkspace(scope, work);
  async function fixture(mode: 'single' | 'range' = 'single') {
    const row = await repo.createRangeInstance({ name: 'expiry-test', status: 'running', instanceMode: mode,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(), resourceSummary: { mode: 'ecs-native' } });
    const snapshot = { expiryPlan: { instanceId: row.id, effectiveExpiresAt: row.expiresAt!.toISOString() } } as ProvisionJobTopologySnapshot;
    return { row, input: { rangeInstanceId: row.id, jobType: 'change_expiry' as const, triggeredBy: 'fixture', topologySnapshot: snapshot } };
  }
  it.each(['single', 'range'] as const)('queues one %s job under concurrent submissions, and commits only the owned claim', async mode => inSpace(async () => {
    const f = await fixture(mode), results = await Promise.allSettled([repo, other].map(r => r.queueInstanceExpiryJob(f.row.id, f.row.updatedAt, f.input, f.row.expiresAt!)));
    const accepted = results.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []);
    expect(accepted).toHaveLength(1);
    const job = mode === 'range' ? await repo.claimRangeProvisionJob(accepted[0].id, new Date()) : await repo.claimProvisionJob(accepted[0].id, new Date());
    const at = new Date(Date.now() + 7200_000);
    expect(await repo.updateInstancePowerForClaim(job!.id, new Date(0), { expiresAt: at }, { status: 'succeeded' })).toBe(false);
    expect(await repo.updateInstancePowerForClaim(job!.id, job!.startedAt!, { expiresAt: at }, { status: 'succeeded', finishedAt: new Date() })).toBe(true);
    expect((await repo.getRangeInstanceById(f.row.id))?.expiresAt).toEqual(at);
  }));
  it('rolls back all batch members when one CAS is stale', async () => inSpace(async () => {
    const one = await fixture(), two = await fixture(), at = new Date(Date.now() + 40 * 60_000);
    await expect(repo.withSingleInstanceTransaction(async tx => {
      await tx.queueInstanceExpiryJob(one.row.id, one.row.updatedAt, one.input, at);
      if (!await tx.queueInstanceExpiryJob(two.row.id, new Date(0), two.input, at)) throw new Error('stale batch');
    })).rejects.toThrow('stale batch');
    expect((await repo.getRangeInstanceById(one.row.id))?.expiresAt).toEqual(one.row.expiresAt);
    expect((await repo.listProvisionJobs()).filter(job => job.rangeInstanceId === one.row.id)).toHaveLength(0);
  }));
  it('rejects a stale automatic range-destroy scan after an expiry change', async () => inSpace(async () => {
    const f = await fixture('range');
    await repo.updateRangeInstance(f.row.id, { expiresAt: new Date(Date.now() + 7200_000) });
    expect(await repo.queueRangeInstanceJob({ rangeInstanceId: f.row.id, jobType: 'destroy', triggeredBy: 'system:auto-expire',
      expectedStatus: 'running', expectedOwnerUserId: f.row.ownerUserId, expectedUpdatedAt: f.row.updatedAt, nextStatus: 'pending_destroy' })).toBeNull();
  }));
  it('never queues an expiry after a destroy won the race', async () => inSpace(async () => {
    const f = await fixture('range');
    await repo.queueRangeInstanceJob({ rangeInstanceId: f.row.id, jobType: 'destroy', triggeredBy: 'fixture',
      expectedStatus: 'running', expectedOwnerUserId: f.row.ownerUserId, nextStatus: 'pending_destroy' });
    expect(await repo.queueInstanceExpiryJob(f.row.id, f.row.updatedAt, f.input, f.row.expiresAt!)).toBeNull();
  }));
  it('fences recovery against concurrent status changes and keeps it observe-only', async () => inSpace(async () => {
    const f = await fixture(), accepted = await repo.queueInstanceExpiryJob(f.row.id, f.row.updatedAt, f.input, f.row.expiresAt!);
    const job = await repo.claimProvisionJob(accepted!.id, new Date());
    await repo.updateInstancePowerForClaim(job!.id, job!.startedAt!, {}, { status: 'failed', finishedAt: new Date() });
    const row = (await repo.getRangeInstanceById(f.row.id))!, failed = (await repo.getProvisionJobById(job!.id))!;
    const results = await Promise.all([repo, other].map(r => r.requeueInstanceExpiryJob(job!.id, row.updatedAt, failed.updatedAt)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await repo.getProvisionJobById(job!.id)).toMatchObject({ status: 'pending', topologySnapshot: { expiryObserveOnly: true } });
  }));
  it('rejects foreign and read-only workspace mutation', async () => inSpace(async () => {
    const f = await fixture();
    expect(await runInCloudWorkspace({ ...scope, cloudWorkspaceId: 'foreign' }, () => repo.queueInstanceExpiryJob(f.row.id, f.row.updatedAt, f.input, f.row.expiresAt!))).toBeNull();
    await expect(runInCloudWorkspace({ ...scope, isReadOnly: true }, () => repo.queueInstanceExpiryJob(f.row.id, f.row.updatedAt, f.input, f.row.expiresAt!))).rejects.toThrow();
  }));
});
});

describe('instance-power-prisma', () => {
const url = process.env.WORKSPACE_TEST_DATABASE_URL;

if (url && (!['postgres', 'workspace-test-postgres', 'localhost', '127.0.0.1'].includes(new URL(url).hostname) || new URL(url).pathname !== '/cyber_range_workspace_test'))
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
});

describe('range-node-reset-prisma', () => {
const url=process.env.WORKSPACE_TEST_DATABASE_URL;

const databaseDescribe=url?describe:describe.skip;

const scope={cloudWorkspaceId:'node-reset-repository-fixture',provider:'alibaba_cloud' as const,accountUid:'10001'};

databaseDescribe('reset enum migration and atomic Prisma queue',()=>{
  let prisma: PrismaService, repository: PrismaAdminRepository;
  beforeAll(async()=>runInSystemCloudWorkspaceScope(async()=>{
    prisma=new PrismaService({datasources:{db:{url:url!}}});repository=new PrismaAdminRepository(prisma);
    await prisma.cloudWorkspace.create({data:{id:scope.cloudWorkspaceId,provider:scope.provider,accountUid:scope.accountUid,displayName:'ephemeral reset test'}});
  }));
  afterAll(async()=>{
    await runInSystemCloudWorkspaceScope(async()=>{
      await prisma.rangeInstance.updateMany({where:{cloudWorkspaceId:scope.cloudWorkspaceId},data:{lastJobId:null}});
      await prisma.provisionJob.deleteMany({where:{cloudWorkspaceId:scope.cloudWorkspaceId}});
      await prisma.rangeInstance.deleteMany({where:{cloudWorkspaceId:scope.cloudWorkspaceId}});
      await prisma.cloudWorkspace.delete({where:{id:scope.cloudWorkspaceId}});
    });await prisma.$disconnect();
  });
  it('writes the additive reset enum, serializes competing requests, and rejects a stale version',async()=>runInCloudWorkspace(scope,async()=>{
    const instance=await repository.createRangeInstance({name:'ephemeral queue test',status:'running',cloudProvider:'alibaba_cloud',instanceMode:'range'});
    const input={rangeInstanceId:instance.id,jobType:'reset' as const,triggeredBy:'fixture',expectedStatus:'running' as const,
      expectedOwnerUserId:null,expectedUpdatedAt:instance.updatedAt,nextStatus:'running' as const};
    const queued=await Promise.all(Array.from({length:5},()=>repository.queueRangeInstanceJob(input)));
    const jobs=queued.filter(job=>!!job);expect(jobs).toHaveLength(1);expect(jobs[0]?.jobType).toBe('reset');
    const claimed=await repository.claimRangeProvisionJob(jobs[0]!.id,new Date());expect(claimed?.status).toBe('running');
    await repository.updateRangeProvisionJob(claimed!.id,claimed!.startedAt!,{status:'succeeded',finishedAt:new Date()});
    expect(await repository.queueRangeInstanceJob(input)).toBeNull();
    expect(await repository.getRangeInstanceById(instance.id)).toMatchObject({status:'running',lastJobId:jobs[0]!.id});
  }));
});
});

describe('single-instance-transaction.repository', () => {
const url = process.env.WORKER_TRANSACTION_TEST_DATABASE_URL;

if (url && (new URL(url).hostname !== 'worker-transaction-test-postgres'
  || new URL(url).pathname !== '/worker_transaction_test')) throw new Error('Transaction regression requires its isolated Docker database');

(url ? describe : describe.skip)('single-instance short transaction with real PostgreSQL', () => {
  let first: PrismaService, second: PrismaService;
  let repository: PrismaAdminRepository;
  let scope: { cloudWorkspaceId: string; provider: 'alibaba_cloud'; accountUid: string };
  beforeAll(async () => {
    first = new PrismaService({ datasourceUrl: url }); second = new PrismaService({ datasourceUrl: url });
    await Promise.all([first.$connect(), second.$connect()]);
    repository = new PrismaAdminRepository(first);
    scope = { cloudWorkspaceId: `transaction-${randomUUID()}`, provider: 'alibaba_cloud', accountUid: randomUUID() };
    await runInSystemCloudWorkspaceScope(() => first.cloudWorkspace.create({ data: { id: scope.cloudWorkspaceId,
      provider: scope.provider, accountUid: scope.accountUid, displayName: 'isolated transaction regression' } }));
  });
  const cleanup = () => runInCloudWorkspace(scope, async () => {
    await first.rangeInstance.deleteMany(); await first.singleInstanceBatch.deleteMany();
  });
  beforeEach(cleanup);
  afterAll(async () => {
    try { await cleanup(); await runInSystemCloudWorkspaceScope(() => first.cloudWorkspace.delete({ where: { id: scope.cloudWorkspaceId } })); }
    finally { await Promise.all([first.$disconnect(), second.$disconnect()]); }
  });
  const transaction = <T>(work: (txRepository: AdminRepository) => Promise<T>): Promise<T> =>
    (repository as any).withSingleInstanceTransaction(work);
  async function insertBatch(repo: AdminRepository, afterFirst?: () => Promise<void>) {
    const batch = await repo.createSingleInstanceBatch({ name: 'atomic batch', platformImageAssetId: 'fixture-image',
      imageId: 'm-fixture', imageDisplayName: 'fixture', cpu: 2, memory: 4, systemDiskSize: 40, quantity: 2 });
    const instances = [];
    for (let index = 0; index < 2; index++) {
      const instance = await repo.createRangeInstance({ name: `member-${index}`, instanceMode: 'single',
        singleInstanceBatchId: batch.id, status: 'pending_create' });
      const job = await repo.createProvisionJob({ rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'fixture' });
      instances.push(await repo.updateRangeInstance(instance.id, { lastJobId: job.id }));
      if (index === 0) await afterFirst?.();
    }
    return { batch, instances };
  }
  it('commits all members/jobs/lastJobId together while preserving workspace and the outer control lock', async () => runInCloudWorkspace(scope, async () => {
    let release!: () => void, entered!: () => void;
    const pause = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const writing = repository.withSingleInstanceControlLock(() => transaction(repo => insertBatch(repo, async () => { entered(); await pause; })));
    await started;
    try {
      expect(await second.singleInstanceBatch.count()).toBe(0);
      expect(await second.rangeInstance.count()).toBe(0);
      expect(await second.provisionJob.count()).toBe(0);
    } finally { release(); }
    const result = await writing;
    expect(result.batch.cloudWorkspaceId).toBe(scope.cloudWorkspaceId);
    expect(result.instances).toHaveLength(2);
    for (const instance of result.instances) {
      const job = await second.provisionJob.findUniqueOrThrow({ where: { id: instance.lastJobId! } });
      expect(job).toMatchObject({ rangeInstanceId: instance.id, cloudWorkspaceId: scope.cloudWorkspaceId, status: 'pending' });
    }
    expect(await second.singleInstanceBatch.count()).toBe(1);
    expect(await second.rangeInstance.count()).toBe(2);
    expect(await second.provisionJob.count()).toBe(2);
  }));
  it('rolls back the whole batch when a later member write fails', async () => runInCloudWorkspace(scope, async () => {
    await expect(transaction(repo => insertBatch(repo, async () => { throw new Error('injected later intake failure'); })))
      .rejects.toThrow('injected later intake failure');
    expect(await second.singleInstanceBatch.count()).toBe(0);
    expect(await second.rangeInstance.count()).toBe(0);
    expect(await second.provisionJob.count()).toBe(0);
  }));
  it('rolls back intake when its database connection is terminated like an API exit', async () => runInCloudWorkspace(scope, async () => {
    await expect(transaction(async repo => {
      await insertBatch(repo);
      const [{ pid }] = await (repo as any).prisma.$queryRaw`SELECT pg_backend_pid() AS pid`;
      const [{ terminated }] = await second.$queryRaw<Array<{ terminated: boolean }>>`SELECT pg_terminate_backend(${pid}::int) AS terminated`;
      expect(terminated).toBe(true);
    })).rejects.toThrow();
    expect(await second.singleInstanceBatch.count()).toBe(0);
    expect(await second.rangeInstance.count()).toBe(0);
    expect(await second.provisionJob.count()).toBe(0);
  }));
  it('keeps scoped identity checks inside the transaction and rolls back a foreign provider write', async () => runInCloudWorkspace(scope, async () => {
    await expect(transaction(async repo => {
      await insertBatch(repo);
      await repo.createRangeInstance({ name: 'foreign', cloudProvider: 'tencent_cloud' });
    })).rejects.toThrow();
    expect(await second.singleInstanceBatch.count()).toBe(0);
    expect(await second.rangeInstance.count()).toBe(0);
    expect(await second.provisionJob.count()).toBe(0);
  }));
});
});
