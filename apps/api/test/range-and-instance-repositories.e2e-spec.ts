import { randomUUID } from 'node:crypto';
import type { CreateIdempotentOperationInput, CreateRangeTemplateFromInstanceInput, ProvisionJobTopologySnapshot, QueueRangeInstanceJobInput } from '../src/admin/admin-record.types';
import { type PowerPlan, powerSourceDigest } from '../src/admin/instance-power-types';
import { InstancePowerService } from '../src/admin/instance-power.service';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { getIdempotentOperationQuery, getRangeTemplateByIdQuery } from '../src/database/admin-queries';
import { AdminTransactionsService, listRangeLaunchReceiptsQuery, rangeInstanceUpdateData } from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { OperationControlService } from '../src/operations/operation-control.service';
import { createPrismaStub } from './support/prisma-stub';

describe('range-launch-batches.repository', () => {
const url = process.env.WORKSPACE_TEST_DATABASE_URL;
if (url && (!['postgres', 'workspace-test-postgres', 'localhost', '127.0.0.1'].includes(new URL(url).hostname)
  || new URL(url).pathname !== '/cyber_range_workspace_test')) throw new Error('Batch receipt regression requires isolated PostgreSQL');

(url ? describe : describe.skip)('range launch receipt projection in PostgreSQL', () => {
  let prisma: PrismaService;
  const first = { cloudWorkspaceId: `batch-${randomUUID()}`, provider: 'alibaba_cloud' as const, accountUid: 'fixture-a' };
  const other = { cloudWorkspaceId: `batch-${randomUUID()}`, provider: 'alibaba_cloud' as const, accountUid: 'fixture-b' };
  beforeAll(async () => {
    prisma = new PrismaService({ datasources: { db: { url } } }); await prisma.$connect();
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
    expect(await listRangeLaunchReceiptsQuery(prisma, ['range-1', 'range-2', 'range-3', 'range-1'])).toEqual([{
      cloudWorkspaceId: first.cloudWorkspaceId, actorUserId: 'fixture-user', rangeInstanceId: 'range-1', idempotencyKey: `${first.cloudWorkspaceId}-1`,
    }]);
    expect(await listRangeLaunchReceiptsQuery(prisma, ["range-1') OR TRUE --"])).toEqual([]);
    expect(await listRangeLaunchReceiptsQuery(prisma, ['not-found'])).toEqual([]);
  }));
  it('uses the caller workspace even for identical result IDs', async () => runInCloudWorkspace(other, async () => {
    const receipts = await listRangeLaunchReceiptsQuery(prisma, ['range-1']);
    expect(receipts).toHaveLength(1); expect(receipts[0].cloudWorkspaceId).toBe(other.cloudWorkspaceId);
  }));
  it('fails closed without a workspace and avoids a query for empty lists', async () => {
    await expect(listRangeLaunchReceiptsQuery(prisma, ['range-1'])).rejects.toThrow();
    expect(await listRangeLaunchReceiptsQuery(prisma, [])).toEqual([]);
  });
});
});

describe('range-recovery-intake.repository', () => {
const url = process.env.WORKSPACE_TEST_DATABASE_URL;
if (url && (!['postgres', 'workspace-test-postgres', 'localhost', '127.0.0.1'].includes(new URL(url).hostname)
  || !['/cyber_range_workspace_test', '/workspace_audit'].includes(new URL(url).pathname))) throw new Error('Recovery intake regression requires isolated PostgreSQL');

(url ? describe : describe.skip)('range recovery intake atomicity in PostgreSQL', () => {
  let first: PrismaService, second: PrismaService, adminTx: AdminTransactionsService, peer: AdminTransactionsService;
  const workspaceId = `recovery-${randomUUID()}`;
  const scope = { cloudWorkspaceId: workspaceId, provider: 'alibaba_cloud' as const, accountUid: randomUUID() };
  let rangeId: string;
  beforeAll(async () => {
    first = new PrismaService({ datasources: { db: { url } } });
    second = new PrismaService({ datasources: { db: { url } } });
    await Promise.all([first.$connect(), second.$connect()]);
    adminTx = new AdminTransactionsService(first); peer = new AdminTransactionsService(second);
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
    rangeId = (await runInCloudWorkspace(scope, () => adminTx.createRangeInstance({ name: 'recovery fixture',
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
    const [a, b] = await Promise.all([adminTx.queueRangeInstanceJob(input(original)), peer.queueRangeInstanceJob(input({ ...original, operationId: randomUUID() }))]);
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
    const job = await adminTx.queueRangeInstanceJob(input(op));
    expect(await peer.rejectRangeInstanceIntake({ ...op, operationId: randomUUID() }, 'HTTP_400')).toMatchObject({ status: 'succeeded', result: { id: job!.id } });
  }));
  it('makes a definitive rejection a barrier to the delayed original handler', async () => runInCloudWorkspace(scope, async () => {
    const op = operation();
    await peer.rejectRangeInstanceIntake({ ...op, operationId: randomUUID() }, 'HTTP_400');
    expect(await adminTx.queueRangeInstanceJob(input(op))).toBeNull();
    expect(await first.provisionJob.count()).toBe(0);
    expect((await first.rangeInstance.findUniqueOrThrow({ where: { id: rangeId } })).status).toBe('create_failed');
  }));
  it('rolls back the job and lastJobId if the receipt cannot be inserted', async () => runInCloudWorkspace(scope, async () => {
    await first.$executeRawUnsafe('ALTER TABLE "IdempotentOperation" ADD CONSTRAINT "recovery_test_abort" CHECK ("idempotencyKey" <> \'abort-proof\')');
    try {
      await expect(adminTx.queueRangeInstanceJob(input(operation('abort-proof')))).rejects.toThrow();
      expect(await first.provisionJob.count()).toBe(0);
      expect(await first.idempotentOperation.count()).toBe(0);
      expect(await first.rangeInstance.findUniqueOrThrow({ where: { id: rangeId } })).toMatchObject({ status: 'create_failed', lastJobId: null });
    } finally { await first.$executeRawUnsafe('ALTER TABLE "IdempotentOperation" DROP CONSTRAINT "recovery_test_abort"'); }
  }));
  it('rejects key reuse with another request hash without changing its accepted result', async () => runInCloudWorkspace(scope, async () => {
    const op = operation();
    const job = await adminTx.queueRangeInstanceJob(input(op));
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
  let prisma: PrismaService; let adminTx: AdminTransactionsService; let pgPrisma: PrismaService | undefined; let scope: { cloudWorkspaceId: string; provider: 'alibaba_cloud'; accountUid: string };
  beforeEach(async () => {
   scope = { cloudWorkspaceId: `copy-${randomUUID()}`, provider: 'alibaba_cloud', accountUid: 'fixture' };
   if (mode === 'memory') { const stub = createPrismaStub(); prisma = stub.prisma; adminTx = stub.adminTx; }
   else { pgPrisma = new PrismaService({ datasourceUrl: dbUrl }); await pgPrisma.$connect(); prisma = pgPrisma; adminTx = new AdminTransactionsService(pgPrisma); await runInSystemCloudWorkspaceScope(() => pgPrisma!.cloudWorkspace.create({ data: { id: scope.cloudWorkspaceId, provider: scope.provider, accountUid: scope.accountUid, displayName: 'isolated test' } })); }
  });
  afterEach(async () => {
   if (pgPrisma) { await runInSystemCloudWorkspaceScope(async () => {
    await pgPrisma!.idempotentOperation.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } });
    await pgPrisma!.rangeInstance.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } });
    await pgPrisma!.rangeTemplate.updateMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId }, data: { currentDraftVersionId: null } });
    await pgPrisma!.rangeTemplateVersion.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } });
    await pgPrisma!.rangeTemplate.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } });
    await pgPrisma!.platformUser.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } });
    await pgPrisma!.cloudWorkspace.delete({ where: { id: scope.cloudWorkspaceId } });
   }); await pgPrisma.$disconnect(); pgPrisma = undefined; }
  });
  const run = <T>(fn: () => T) => runInCloudWorkspace(scope, fn);
  async function input(): Promise<CreateRangeTemplateFromInstanceInput> {
   if (pgPrisma) await pgPrisma.platformUser.create({ data: { id: 'owner', username: 'owner', loginUsername: `owner-${scope.cloudWorkspaceId}`, passwordHash: 'fixture', role: 'user' } });
   const original = await adminTx.createRangeTemplate({ name: 'source', slug: randomUUID(), version: 'v1', ownerUserId: 'owner', modulePathOrRef: 'fixture', topologySpec: {} as any });
   const instance = await adminTx.createRangeInstance({ name: 'running', ownerUserId: 'owner', status: 'running', instanceMode: 'range', templateId: original.id, draftRevision: 4, draftTopologyGraph: { nodes: [] }, draftTopologySpec: {}, draftScenarioTemplateSpec: {}, draftCompiledProvisionSpec: {} });
   return { rangeInstanceId: instance.id, expectedDraftRevision: 4, actorUserId: 'owner', isAdmin: false, idempotencyKey: 'stable', argumentsHash: 'fixed-request', operationId: randomUUID(), template: { name: 'copy', slug: randomUUID(), version: 'v1', createdBy: 'owner', ownerUserId: 'owner', visibility: 'private', cloudProvider: 'alibaba_cloud', modulePathOrRef: 'fixture', topologySpec: {} as any, topologyGraph: { nodes: [] } } };
  }
  it('commits the new template, draft version and replay receipt atomically', () => run(async () => {
   const payload = await input(); const result = await adminTx.createRangeTemplateFromInstance(payload);
   expect(result).toMatchObject({ visibility: 'private', sourceDraftRevision: 4 });
   const created = await getRangeTemplateByIdQuery(prisma, result!.templateId); expect(created?.currentDraftVersion?.templateId).toBe(result!.templateId);
   expect(await getIdempotentOperationQuery(prisma, 'owner', 'range_instance_save_as_template', 'stable')).toMatchObject({ status: 'succeeded', result });
   await prisma.rangeInstance.update({ where: { id: payload.rangeInstanceId }, data: rangeInstanceUpdateData({ draftRevision: 5, draftTopologyGraph: null }) });
   expect(await adminTx.createRangeTemplateFromInstance(payload)).toEqual(result); expect(await prisma.rangeTemplate.findMany()).toHaveLength(2);
  }));
  it('produces one template under simultaneous identical submissions', () => run(async () => {
   const payload = await input(); const results = await Promise.allSettled([adminTx.createRangeTemplateFromInstance(payload), adminTx.createRangeTemplateFromInstance({ ...payload, operationId: randomUUID() })]);
   expect(results.some(result => result.status === 'fulfilled' && result.value)).toBe(true);
   const replay = await adminTx.createRangeTemplateFromInstance(payload);
   expect(await prisma.rangeTemplate.findMany()).toHaveLength(2); expect(replay?.templateId).toBeTruthy();
  }));
  it.each(['revision', 'owner', 'workspace'] as const)('rejects changed %s without orphaned template/version/receipt', async cause => {
   const payload = await run(input);
   const execute = async () => {
    if (cause === 'revision') await prisma.rangeInstance.update({ where: { id: payload.rangeInstanceId }, data: { draftRevision: 6 } });
    const result = await adminTx.createRangeTemplateFromInstance({ ...payload, ...(cause === 'owner' ? { actorUserId: 'intruder' } : {}) });
    expect(result).toBeNull(); expect(await getIdempotentOperationQuery(prisma, payload.actorUserId, 'range_instance_save_as_template', 'stable')).toBeNull();
   };
   if (cause === 'workspace') await runInCloudWorkspace({ ...scope, cloudWorkspaceId: 'other-space' }, execute); else await run(execute);
   await run(async () => { expect(await prisma.rangeTemplate.findMany()).toHaveLength(1); if (pgPrisma) expect(await pgPrisma.rangeTemplateVersion.count()).toBe(1); });
  });
 });
}
});

describe('web-launch-idempotency.repository', () => {
const suite = process.env.DATABASE_URL ? describe : describe.skip;

suite('Web launch idempotency across API processes (PostgreSQL)', () => {
  let prisma: PrismaService;
  let scope: { cloudWorkspaceId: string; provider: 'alibaba_cloud'; accountUid: string };
  beforeAll(async () => { prisma = new PrismaService(); await prisma.$connect(); });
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
    const first = new OperationControlService(prisma).executeIdempotent(input);
    await started;
    try {
      await expect(new OperationControlService(prisma).executeIdempotent(input)).rejects.toMatchObject({ status: 409 });
    } finally { release(); }
    expect(await first).toEqual({ id: 'allocated-once', status: 'pending_create' });
    const replay = new OperationControlService(prisma);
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
  const prisma = new PrismaService({ datasourceUrl: url }), adminTx = new AdminTransactionsService(prisma);
  const second = new PrismaService({ datasourceUrl: url }), other = new AdminTransactionsService(second);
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
    const row = await adminTx.createRangeInstance({ name: 'expiry-test', status: 'running', instanceMode: mode,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(), resourceSummary: { mode: 'ecs-native' } });
    const snapshot = { expiryPlan: { instanceId: row.id, effectiveExpiresAt: row.expiresAt!.toISOString() } } as ProvisionJobTopologySnapshot;
    return { row, input: { rangeInstanceId: row.id, jobType: 'change_expiry' as const, triggeredBy: 'fixture', topologySnapshot: snapshot } };
  }
  it.each(['single', 'range'] as const)('queues one %s job under concurrent submissions, and commits only the owned claim', async mode => inSpace(async () => {
    const f = await fixture(mode), results = await Promise.allSettled([adminTx, other].map(r => r.queueInstanceExpiryJob(f.row.id, f.row.updatedAt, f.input, f.row.expiresAt!)));
    const accepted = results.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []);
    expect(accepted).toHaveLength(1);
    const job = mode === 'range' ? await adminTx.claimRangeProvisionJob(accepted[0].id, new Date()) : await adminTx.claimProvisionJob(accepted[0].id, new Date());
    const at = new Date(Date.now() + 7200_000);
    expect(await adminTx.updateInstancePowerForClaim(job!.id, new Date(0), { expiresAt: at }, { status: 'succeeded' })).toBe(false);
    expect(await adminTx.updateInstancePowerForClaim(job!.id, job!.startedAt!, { expiresAt: at }, { status: 'succeeded', finishedAt: new Date() })).toBe(true);
    expect((await prisma.rangeInstance.findUnique({ where: { id: f.row.id } }))?.expiresAt).toEqual(at);
  }));
  it('rolls back all batch members when one CAS is stale', async () => inSpace(async () => {
    const one = await fixture(), two = await fixture(), at = new Date(Date.now() + 40 * 60_000);
    await expect(adminTx.withSingleInstanceTransaction(async (_tx, txAdmin) => {
      await txAdmin.queueInstanceExpiryJob(one.row.id, one.row.updatedAt, one.input, at);
      if (!await txAdmin.queueInstanceExpiryJob(two.row.id, new Date(0), two.input, at)) throw new Error('stale batch');
    })).rejects.toThrow('stale batch');
    expect((await prisma.rangeInstance.findUnique({ where: { id: one.row.id } }))?.expiresAt).toEqual(one.row.expiresAt);
    expect((await prisma.provisionJob.findMany()).filter(job => job.rangeInstanceId === one.row.id)).toHaveLength(0);
  }));
  it('rejects a stale automatic range-destroy scan after an expiry change', async () => inSpace(async () => {
    const f = await fixture('range');
    await prisma.rangeInstance.update({ where: { id: f.row.id }, data: { expiresAt: new Date(Date.now() + 7200_000) } });
    expect(await adminTx.queueRangeInstanceJob({ rangeInstanceId: f.row.id, jobType: 'destroy', triggeredBy: 'system:auto-expire',
      expectedStatus: 'running', expectedOwnerUserId: f.row.ownerUserId, expectedUpdatedAt: f.row.updatedAt, nextStatus: 'pending_destroy' })).toBeNull();
  }));
  it('never queues an expiry after a destroy won the race', async () => inSpace(async () => {
    const f = await fixture('range');
    await adminTx.queueRangeInstanceJob({ rangeInstanceId: f.row.id, jobType: 'destroy', triggeredBy: 'fixture',
      expectedStatus: 'running', expectedOwnerUserId: f.row.ownerUserId, nextStatus: 'pending_destroy' });
    expect(await adminTx.queueInstanceExpiryJob(f.row.id, f.row.updatedAt, f.input, f.row.expiresAt!)).toBeNull();
  }));
  it('fences recovery against concurrent status changes and keeps it observe-only', async () => inSpace(async () => {
    const f = await fixture(), accepted = await adminTx.queueInstanceExpiryJob(f.row.id, f.row.updatedAt, f.input, f.row.expiresAt!);
    const job = await adminTx.claimProvisionJob(accepted!.id, new Date());
    await adminTx.updateInstancePowerForClaim(job!.id, job!.startedAt!, {}, { status: 'failed', finishedAt: new Date() });
    const row = (await prisma.rangeInstance.findUnique({ where: { id: f.row.id } }))!, failed = (await prisma.provisionJob.findUnique({ where: { id: job!.id } }))!;
    const results = await Promise.all([adminTx, other].map(r => r.requeueInstanceExpiryJob(job!.id, row.updatedAt, failed.updatedAt)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await prisma.provisionJob.findUnique({ where: { id: job!.id } })).toMatchObject({ status: 'pending', topologySnapshot: { expiryObserveOnly: true } });
  }));
  it('rejects foreign and read-only workspace mutation', async () => inSpace(async () => {
    const f = await fixture();
    expect(await runInCloudWorkspace({ ...scope, cloudWorkspaceId: 'foreign' }, () => adminTx.queueInstanceExpiryJob(f.row.id, f.row.updatedAt, f.input, f.row.expiresAt!))).toBeNull();
    await expect(runInCloudWorkspace({ ...scope, isReadOnly: true }, () => adminTx.queueInstanceExpiryJob(f.row.id, f.row.updatedAt, f.input, f.row.expiresAt!))).rejects.toThrow();
  }));
});
});

describe('instance-power-prisma', () => {
const url = process.env.WORKSPACE_TEST_DATABASE_URL;
if (url && (!['postgres', 'workspace-test-postgres', 'localhost', '127.0.0.1'].includes(new URL(url).hostname) || new URL(url).pathname !== '/cyber_range_workspace_test'))
  throw new Error('Power regression requires its isolated Docker database');
const databaseDescribe = url ? describe : describe.skip;
const scope = { cloudWorkspaceId: 'power-repository-test', provider: 'alibaba_cloud' as const, accountUid: 'power-test-100001' };

databaseDescribe('power migration, CAS and worker claims', () => {
  let prisma: PrismaService, adminTx: AdminTransactionsService;
  beforeAll(async () => runInSystemCloudWorkspaceScope(async () => {
    prisma = new PrismaService({ datasources: { db: { url: url! } } }); adminTx = new AdminTransactionsService(prisma);
    await prisma.cloudWorkspace.deleteMany({ where: { id: scope.cloudWorkspaceId } });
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
    const row = await adminTx.createRangeInstance({ name: 'power-CAS', status: 'running', instanceMode });
    const queued = await Promise.allSettled(Array.from({ length: 4 }, () => adminTx.saveInstancePowerControl(row.id, row.updatedAt,
      { version: 1, state: 'running', phase: 'stopping' }, { rangeInstanceId: row.id, jobType: 'economical_stop', triggeredBy: 'fixture' })));
    const success = queued.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []); expect(success).toHaveLength(1);
    const job = instanceMode === 'range' ? await adminTx.claimRangeProvisionJob(success[0].job!.id, new Date()) : await adminTx.claimProvisionJob(success[0].job!.id, new Date());
    expect(job).toBeTruthy();
    expect(await adminTx.updateInstancePowerForClaim(job!.id, new Date(0), { powerControl: { version: 1, state: 'unknown' } }, { status: 'failed' })).toBe(false);
    expect(await adminTx.updateInstancePowerForClaim(job!.id, job!.startedAt!, { powerControl: { version: 1, state: 'economical_stopped' } }, { status: 'succeeded', finishedAt: new Date() })).toBe(true);
    expect(await prisma.rangeInstance.findUnique({ where: { id: row.id } })).toMatchObject({ status: 'running', powerControl: { state: 'economical_stopped' } });
    expect(await runInCloudWorkspace({ ...scope, cloudWorkspaceId: 'foreign' }, () => prisma.rangeInstance.findUnique({ where: { id: row.id } }))).toBeNull();
  }));
  it('arbitrates duplicate workers and cancellation with one connection per client', async () => runInCloudWorkspace(scope, async () => {
    const smallPool = new URL(url!);
    smallPool.searchParams.set('connection_limit', '1');
    smallPool.searchParams.set('pool_timeout', '1');
    const clients = [1, 2].map(() => new PrismaService({ datasourceUrl: smallPool.href }));
    const [worker, other] = clients.map(client => new InstancePowerService(client, {} as never, {} as never));
    const actor = { id: 'schedule-pool-owner', role: 'admin' as const };
    await prisma.platformUser.create({ data: { ...actor, username: actor.id, loginUsername: actor.id, passwordHash: 'fixture' } });
    async function appointment() {
      const row = await adminTx.createRangeInstance({ name: 'schedule-race', status: 'running', instanceMode: 'single', ownerUserId: actor.id });
      const target = { id: row.id, kind: 'single' as const }, at = new Date().toISOString();
      const plan: PowerPlan = { version: 1, target, instanceId: row.id, instanceName: row.name, instanceMode: 'single', ownerUserId: actor.id,
        cloudWorkspaceId: scope.cloudWorkspaceId, cloudAccountContextId: 'fixture', accountUid: scope.accountUid, regionId: 'fixture',
        previousJobId: null, expiresAt: null, sourceDigest: powerSourceDigest(row), hosts: [] };
      const schedule = { id: 'schedule-' + row.id, revision: 1, triggeredBy: actor.id, createdAt: at, updatedAt: at, at, status: 'scheduled' as const, plan };
      await adminTx.saveInstancePowerControl(row.id, row.updatedAt, { version: 1, state: 'running', schedule });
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
      const jobs = await prisma.provisionJob.findMany({ where: { rangeInstanceId: race.target.id } });
      if (cancelWhileDue.status === 'fulfilled') {
        expect(jobs).toHaveLength(0);
        expect(((await prisma.rangeInstance.findUnique({ where: { id: race.target.id } })) as any)?.powerControl?.schedule?.status).toBe('cancelled');
      } else {
        expect(cancelWhileDue.reason).toMatchObject({ status: 409 });
        expect(jobs).toHaveLength(1);
        expect(((await prisma.rangeInstance.findUnique({ where: { id: race.target.id } })) as any)?.powerControl?.schedule?.jobId).toBe(jobs[0].id);
      }
      const queued = await prisma.provisionJob.findMany({ where: { rangeInstanceId: due.target.id } });
      expect(queued).toHaveLength(1);
      expect(((await prisma.rangeInstance.findUnique({ where: { id: due.target.id } })) as any)?.powerControl?.schedule).toMatchObject({ status: 'queued', jobId: queued[0].id });
    } finally {
      await Promise.all(clients.map(client => client.$disconnect()));
      await prisma.platformUser.delete({ where: { id: actor.id } });
    }
  }));
  it('rolls back batch enqueue if any member CAS fails', async () => runInCloudWorkspace(scope, async () => {
    const one = await adminTx.createRangeInstance({ name: 'one', status: 'running', instanceMode: 'single' });
    const two = await adminTx.createRangeInstance({ name: 'two', status: 'running', instanceMode: 'single' });
    await expect(adminTx.withSingleInstanceTransaction(async (_tx, txAdmin) => {
      await txAdmin.saveInstancePowerControl(one.id, one.updatedAt, { version: 1, state: 'running', phase: 'stopping' }, { rangeInstanceId: one.id, jobType: 'economical_stop', triggeredBy: 'fixture' });
      if (!await txAdmin.saveInstancePowerControl(two.id, new Date(0), { version: 1, state: 'running' })) throw new Error('stale');
    })).rejects.toThrow('stale');
    expect((await prisma.provisionJob.findMany()).filter(job => job.rangeInstanceId === one.id)).toHaveLength(0);
    expect((await prisma.rangeInstance.findUnique({ where: { id: one.id } }))?.powerControl).toBeNull();
  }));
  it('finds persisted due schedules without dispatching future or cancelled appointments', async () => runInCloudWorkspace(scope, async () => {
    const listDue = (at: Date) => prisma.rangeInstance.findMany({
      where: { AND: [{ powerControl: { path: ['schedule', 'status'], equals: 'scheduled' } }, { OR: [{ status: { not: 'running' } }, { powerControl: { path: ['schedule', 'at'], lte: at.toISOString() } }] }] },
    });
    const row = await adminTx.createRangeInstance({ name: 'schedule-query', status: 'running', instanceMode: 'single' });
    const at = new Date(Date.now() + 60_000).toISOString();
    const control = { version: 1 as const, state: 'running' as const, schedule: { id: 'schedule', revision: 1, at, triggeredBy: 'fixture',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), status: 'scheduled' as const, plan: {} as any } };
    const saved = await adminTx.saveInstancePowerControl(row.id, row.updatedAt, control);
    expect((await listDue(new Date())).some(item => item.id === row.id)).toBe(false);
    expect((await listDue(new Date(at))).some(item => item.id === row.id)).toBe(true);
    await adminTx.saveInstancePowerControl(row.id, saved!.instance.updatedAt, { ...control, schedule: { ...control.schedule, status: 'cancelled', revision: 2 } });
    expect((await listDue(new Date(at))).some(item => item.id === row.id)).toBe(false);
  }));
});
});

describe('range-node-reset-prisma', () => {
const url=process.env.WORKSPACE_TEST_DATABASE_URL;
const databaseDescribe=url?describe:describe.skip;
const scope={cloudWorkspaceId:'node-reset-repository-fixture',provider:'alibaba_cloud' as const,accountUid:'10001'};

databaseDescribe('reset enum migration and atomic Prisma queue',()=>{
  let prisma: PrismaService, adminTx: AdminTransactionsService;
  beforeAll(async()=>runInSystemCloudWorkspaceScope(async()=>{
    prisma=new PrismaService({datasources:{db:{url:url!}}});adminTx=new AdminTransactionsService(prisma);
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
    const instance=await adminTx.createRangeInstance({name:'ephemeral queue test',status:'running',cloudProvider:'alibaba_cloud',instanceMode:'range'});
    const input={rangeInstanceId:instance.id,jobType:'reset' as const,triggeredBy:'fixture',expectedStatus:'running' as const,
      expectedOwnerUserId:null,expectedUpdatedAt:instance.updatedAt,nextStatus:'running' as const};
    const queued=await Promise.all(Array.from({length:5},()=>adminTx.queueRangeInstanceJob(input)));
    const jobs=queued.filter(job=>!!job);expect(jobs).toHaveLength(1);expect(jobs[0]?.jobType).toBe('reset');
    const claimed=await adminTx.claimRangeProvisionJob(jobs[0]!.id,new Date());expect(claimed?.status).toBe('running');
    await adminTx.updateRangeProvisionJob(claimed!.id,claimed!.startedAt!,{status:'succeeded',finishedAt:new Date()});
    expect(await adminTx.queueRangeInstanceJob(input)).toBeNull();
    expect(await prisma.rangeInstance.findUnique({where:{id:instance.id}})).toMatchObject({status:'running',lastJobId:jobs[0]!.id});
  }));
});
});

describe('single-instance-transaction.repository', () => {
const url = process.env.WORKER_TRANSACTION_TEST_DATABASE_URL;
if (url && (!['worker-transaction-test-postgres', 'localhost', '127.0.0.1'].includes(new URL(url).hostname)
  || new URL(url).pathname !== '/worker_transaction_test')) throw new Error('Transaction regression requires its isolated Docker database');

(url ? describe : describe.skip)('single-instance short transaction with real PostgreSQL', () => {
  let first: PrismaService, second: PrismaService;
  let adminTx: AdminTransactionsService;
  let scope: { cloudWorkspaceId: string; provider: 'alibaba_cloud'; accountUid: string };
  beforeAll(async () => {
    first = new PrismaService({ datasourceUrl: url }); second = new PrismaService({ datasourceUrl: url });
    await Promise.all([first.$connect(), second.$connect()]);
    adminTx = new AdminTransactionsService(first);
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
  async function insertBatch(txPrisma: PrismaService, txAdmin: AdminTransactionsService, afterFirst?: () => Promise<void>) {
    const batch = await txPrisma.singleInstanceBatch.create({ data: { name: 'atomic batch', platformImageAssetId: 'fixture-image',
      imageId: 'm-fixture', imageDisplayName: 'fixture', cpu: 2, memory: 4, systemDiskSize: 40, quantity: 2 } });
    const instances = [];
    for (let index = 0; index < 2; index++) {
      const instance = await txAdmin.createRangeInstance({ name: `member-${index}`, instanceMode: 'single',
        singleInstanceBatchId: batch.id, status: 'pending_create' });
      const job = await txPrisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'fixture' } });
      instances.push(await txPrisma.rangeInstance.update({ where: { id: instance.id }, data: { lastJobId: job.id } }));
      if (index === 0) await afterFirst?.();
    }
    return { batch, instances };
  }
  it('commits all members/jobs/lastJobId together while preserving workspace and the outer control lock', async () => runInCloudWorkspace(scope, async () => {
    let release!: () => void, entered!: () => void;
    const pause = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const writing = adminTx.withSingleInstanceControlLock(() => adminTx.withSingleInstanceTransaction((tx, txAdmin) => insertBatch(tx, txAdmin, async () => { entered(); await pause; })));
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
    await expect(adminTx.withSingleInstanceTransaction((tx, txAdmin) => insertBatch(tx, txAdmin, async () => { throw new Error('injected later intake failure'); })))
      .rejects.toThrow('injected later intake failure');
    expect(await second.singleInstanceBatch.count()).toBe(0);
    expect(await second.rangeInstance.count()).toBe(0);
    expect(await second.provisionJob.count()).toBe(0);
  }));
  it('rolls back intake when its database connection is terminated like an API exit', async () => runInCloudWorkspace(scope, async () => {
    await expect(adminTx.withSingleInstanceTransaction(async (tx, txAdmin) => {
      await insertBatch(tx, txAdmin);
      const [{ pid }] = await (tx as any).$queryRaw`SELECT pg_backend_pid() AS pid`;
      const [{ terminated }] = await second.$queryRaw<Array<{ terminated: boolean }>>`SELECT pg_terminate_backend(${pid}::int) AS terminated`;
      expect(terminated).toBe(true);
    })).rejects.toThrow();
    expect(await second.singleInstanceBatch.count()).toBe(0);
    expect(await second.rangeInstance.count()).toBe(0);
    expect(await second.provisionJob.count()).toBe(0);
  }));
  it('keeps scoped identity checks inside the transaction and rolls back a foreign provider write', async () => runInCloudWorkspace(scope, async () => {
    await expect(adminTx.withSingleInstanceTransaction(async (tx, txAdmin) => {
      await insertBatch(tx, txAdmin);
      await txAdmin.createRangeInstance({ name: 'foreign', cloudProvider: 'tencent_cloud' });
    })).rejects.toThrow();
    expect(await second.singleInstanceBatch.count()).toBe(0);
    expect(await second.rangeInstance.count()).toBe(0);
    expect(await second.provisionJob.count()).toBe(0);
  }));
});
});
