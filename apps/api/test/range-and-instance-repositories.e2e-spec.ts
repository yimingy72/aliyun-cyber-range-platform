import { randomUUID } from 'node:crypto';
import type {
  CreateIdempotentOperationInput,
  CreateRangeTemplateFromInstanceInput,
  ProvisionJobTopologySnapshot,
  QueueRangeInstanceJobInput,
} from '../src/admin/admin-record.types';
import { type PowerPlan, powerSourceDigest } from '../src/admin/instance-power-types';
import { InstancePowerService } from '../src/admin/instance-power.service';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { getIdempotentOperationQuery, getRangeTemplateByIdQuery } from '../src/database/admin-queries';
import {
  AdminTransactionsService,
  listRangeLaunchReceiptsQuery,
  rangeInstanceUpdateData,
} from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { OperationControlService } from '../src/operations/operation-control.service';
import { assertLocalTestDatabaseUrl } from './support/postgres-teaching-harness';
import { createPrismaStub } from './support/prisma-stub';

jest.setTimeout(30_000);
const wsUrl = process.env.WORKSPACE_TEST_DATABASE_URL;
const scoped = <T>(w: () => Promise<T>) => runInSystemCloudWorkspaceScope(w);

(wsUrl ? describe : describe.skip)(
  'range launch receipts, recovery intake, expiry, power & node-reset in PostgreSQL',
  () => {
    let first: PrismaService,
      second: PrismaService,
      adminTx: AdminTransactionsService,
      peer: AdminTransactionsService;
    const wsId = `range-repo-${randomUUID()}`,
      otherWsId = `range-repo-other-${randomUUID()}`;
    const scope = { cloudWorkspaceId: wsId, provider: 'alibaba_cloud' as const, accountUid: randomUUID() };
    const otherScope = {
      cloudWorkspaceId: otherWsId,
      provider: 'alibaba_cloud' as const,
      accountUid: randomUUID(),
    };
    const inSpace = <T>(w: () => Promise<T>) => runInCloudWorkspace(scope, w);

    beforeAll(async () => {
      assertLocalTestDatabaseUrl(wsUrl!, 'Range repository tests');
      first = new PrismaService({ datasourceUrl: wsUrl });
      second = new PrismaService({ datasourceUrl: wsUrl });
      await Promise.all([first.$connect(), second.$connect()]);
      adminTx = new AdminTransactionsService(first);
      peer = new AdminTransactionsService(second);
      await scoped(async () => {
        for (const s of [scope, otherScope])
          await first.cloudWorkspace.create({
            data: {
              id: s.cloudWorkspaceId,
              provider: s.provider,
              accountUid: s.accountUid,
              displayName: 'isolated fixture',
            },
          });
      });
    });

    const cleanup = () =>
      scoped(async () => {
        const ids = [wsId, otherWsId];
        await first.operationAuditEvent.deleteMany({ where: { cloudWorkspaceId: { in: ids } } });
        await first.idempotentOperation.deleteMany({ where: { cloudWorkspaceId: { in: ids } } });
        await first.rangeInstance.updateMany({
          where: { cloudWorkspaceId: { in: ids } },
          data: { lastJobId: null },
        });
        await first.provisionJobStepLog.deleteMany({ where: { cloudWorkspaceId: { in: ids } } });
        await first.provisionJob.deleteMany({ where: { cloudWorkspaceId: { in: ids } } });
        await first.rangeInstance.deleteMany({ where: { cloudWorkspaceId: { in: ids } } });
        await first.platformUser.deleteMany({ where: { id: `sched-owner-${wsId}` } });
      });

    beforeEach(cleanup);
    afterAll(async () => {
      try {
        await cleanup();
        await scoped(() => first.cloudWorkspace.deleteMany({ where: { id: { in: [wsId, otherWsId] } } }));
      } finally {
        await Promise.all([first.$disconnect(), second.$disconnect()]);
      }
    });

    it('projects launch receipts per workspace, fails closed without scope, and guards SQL injection', async () => {
      for (const s of [scope, otherScope])
        await runInCloudWorkspace(s, async () => {
          for (const [i, toolName, status] of [
            [1, 'web_range_instance_launch', 'succeeded'],
            [2, 'web_range_instance_launch', 'failed'],
            [3, 'web_single_instance_batch_launch', 'succeeded'],
          ] as const) {
            await first.idempotentOperation.create({
              data: {
                actorUserId: 'u',
                toolName,
                status,
                idempotencyKey: `${s.cloudWorkspaceId}-${i}`,
                argumentsHash: 'fix',
                operationId: randomUUID(),
                result: { id: `range-${i}`, runtimeCredentials: { h: { password: 'sec' } } },
              },
            });
          }
        });
      await inSpace(async () => {
        expect(
          await listRangeLaunchReceiptsQuery(first, ['range-1', 'range-2', 'range-3', 'range-1']),
        ).toEqual([
          {
            cloudWorkspaceId: wsId,
            actorUserId: 'u',
            rangeInstanceId: 'range-1',
            idempotencyKey: `${wsId}-1`,
          },
        ]);
        expect(await listRangeLaunchReceiptsQuery(first, ["range-1') OR TRUE --"])).toEqual([]);
      });
      expect(
        (await runInCloudWorkspace(otherScope, () => listRangeLaunchReceiptsQuery(first, ['range-1'])))[0]
          .cloudWorkspaceId,
      ).toBe(otherWsId);
      await expect(listRangeLaunchReceiptsQuery(first, ['range-1'])).rejects.toThrow();
      expect(await listRangeLaunchReceiptsQuery(first, [])).toEqual([]);
    });

    it('enforces recovery intake atomicity, rejection barriers, hash mismatch & receipt rollback', async () =>
      inSpace(async () => {
        const mkRange = async () =>
          (await adminTx.createRangeInstance({ name: 'rec', instanceMode: 'range', status: 'create_failed' }))
            .id;
        const mkOp = (key: string, hash = 'same-hash'): CreateIdempotentOperationInput => ({
          cloudWorkspaceId: wsId,
          actorUserId: 'actor',
          toolName: 'web_range_instance_retry',
          idempotencyKey: key,
          argumentsHash: hash,
          operationId: randomUUID(),
        });
        const mkIn = (rid: string, op: CreateIdempotentOperationInput): QueueRangeInstanceJobInput => ({
          rangeInstanceId: rid,
          jobType: 'retry',
          triggeredBy: op.actorUserId,
          expectedStatus: 'create_failed',
          expectedOwnerUserId: null,
          nextStatus: 'pending_create',
          intakeOperation: op,
        });

        const r1 = await mkRange(),
          op1 = mkOp('k1');
        const [a, b] = await Promise.all([
          adminTx.queueRangeInstanceJob(mkIn(r1, op1)),
          peer.queueRangeInstanceJob(mkIn(r1, { ...op1, operationId: randomUUID() })),
        ]);
        expect(a!.id).toBe(b!.id);
        expect(await first.provisionJob.count({ where: { rangeInstanceId: r1 } })).toBe(1);
        await first.provisionJob.update({ where: { id: a!.id }, data: { status: 'failed' } });
        await first.rangeInstance.update({ where: { id: r1 }, data: { status: 'create_failed' } });
        expect((await peer.queueRangeInstanceJob(mkIn(r1, op1)))!.id).toBe(a!.id);
        expect(
          await peer.rejectRangeInstanceIntake({ ...op1, operationId: randomUUID() }, 'HTTP_400'),
        ).toMatchObject({ status: 'succeeded', result: { id: a!.id } });
        await expect(
          peer.queueRangeInstanceJob(mkIn(r1, { ...op1, argumentsHash: 'diff', operationId: randomUUID() })),
        ).rejects.toThrow('另一恢复请求');

        const r2 = await mkRange(),
          op2 = mkOp('k2');
        await peer.rejectRangeInstanceIntake({ ...op2, operationId: randomUUID() }, 'HTTP_400');
        expect(await adminTx.queueRangeInstanceJob(mkIn(r2, op2))).toBeNull();

        const r3 = await mkRange();
        await first.$executeRawUnsafe(
          'ALTER TABLE "IdempotentOperation" ADD CONSTRAINT "recovery_test_abort" CHECK ("idempotencyKey" <> \'abort-proof\')',
        );
        try {
          await expect(adminTx.queueRangeInstanceJob(mkIn(r3, mkOp('abort-proof')))).rejects.toThrow();
          expect(await first.rangeInstance.findUniqueOrThrow({ where: { id: r3 } })).toMatchObject({
            status: 'create_failed',
            lastJobId: null,
          });
        } finally {
          await first.$executeRawUnsafe(
            'ALTER TABLE "IdempotentOperation" DROP CONSTRAINT "recovery_test_abort"',
          );
        }
      }));

    it('enforces expiry CAS, batch rollback, observe-only requeue, power CAS/schedule arbitration & reset queue', async () =>
      inSpace(async () => {
        const mkExp = async (mode: 'single' | 'range' = 'single') => {
          const row = await adminTx.createRangeInstance({
            name: 'exp',
            status: 'running',
            instanceMode: mode,
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            resourceSummary: { mode: 'ecs-native' },
          });
          return {
            row,
            input: {
              rangeInstanceId: row.id,
              jobType: 'change_expiry' as const,
              triggeredBy: 'fix',
              topologySnapshot: {
                expiryPlan: { instanceId: row.id, effectiveExpiresAt: row.expiresAt!.toISOString() },
              } as ProvisionJobTopologySnapshot,
            },
          };
        };
        for (const mode of ['single', 'range'] as const) {
          const f = await mkExp(mode);
          const res = await Promise.allSettled(
            [adminTx, peer].map((r) =>
              r.queueInstanceExpiryJob(f.row.id, f.row.updatedAt, f.input, f.row.expiresAt!),
            ),
          );
          const ok = res.flatMap((r) => (r.status === 'fulfilled' && r.value ? [r.value] : []));
          expect(ok).toHaveLength(1);
          const job =
            mode === 'range'
              ? await adminTx.claimRangeProvisionJob(ok[0].id, new Date())
              : await adminTx.claimProvisionJob(ok[0].id, new Date());
          const at = new Date(Date.now() + 7200_000);
          expect(
            await adminTx.updateInstancePowerForClaim(
              job!.id,
              new Date(0),
              { expiresAt: at },
              { status: 'succeeded' },
            ),
          ).toBe(false);
          expect(
            await adminTx.updateInstancePowerForClaim(
              job!.id,
              job!.startedAt!,
              { expiresAt: at },
              { status: 'succeeded', finishedAt: new Date() },
            ),
          ).toBe(true);
          expect((await first.rangeInstance.findUnique({ where: { id: f.row.id } }))?.expiresAt).toEqual(at);
        }
        // Batch rollback + stale scan + destroy race + observe-only requeue + foreign/readonly reject
        const one = await mkExp(),
          two = await mkExp();
        await expect(
          adminTx.withSingleInstanceTransaction(async (_tx, txAdmin) => {
            await txAdmin.queueInstanceExpiryJob(
              one.row.id,
              one.row.updatedAt,
              one.input,
              new Date(Date.now() + 2400_000),
            );
            if (
              !(await txAdmin.queueInstanceExpiryJob(
                two.row.id,
                new Date(0),
                two.input,
                new Date(Date.now() + 2400_000),
              ))
            )
              throw new Error('stale batch');
          }),
        ).rejects.toThrow('stale batch');
        expect(await first.provisionJob.count({ where: { rangeInstanceId: one.row.id } })).toBe(0);
        const rf = await mkExp('range');
        await first.rangeInstance.update({
          where: { id: rf.row.id },
          data: { expiresAt: new Date(Date.now() + 7200_000) },
        });
        expect(
          await adminTx.queueRangeInstanceJob({
            rangeInstanceId: rf.row.id,
            jobType: 'destroy',
            triggeredBy: 'system:auto-expire',
            expectedStatus: 'running',
            expectedOwnerUserId: null,
            expectedUpdatedAt: rf.row.updatedAt,
            nextStatus: 'pending_destroy',
          }),
        ).toBeNull();
        const recF = await mkExp();
        const accJ = await adminTx.queueInstanceExpiryJob(
          recF.row.id,
          recF.row.updatedAt,
          recF.input,
          recF.row.expiresAt!,
        );
        const clJ = await adminTx.claimProvisionJob(accJ!.id, new Date());
        await adminTx.updateInstancePowerForClaim(
          clJ!.id,
          clJ!.startedAt!,
          {},
          { status: 'failed', finishedAt: new Date() },
        );
        const rowNow = (await first.rangeInstance.findUnique({ where: { id: recF.row.id } }))!,
          failNow = (await first.provisionJob.findUnique({ where: { id: clJ!.id } }))!;
        expect(
          (
            await Promise.all(
              [adminTx, peer].map((r) =>
                r.requeueInstanceExpiryJob(clJ!.id, rowNow.updatedAt, failNow.updatedAt),
              ),
            )
          ).filter(Boolean),
        ).toHaveLength(1);
        expect(await first.provisionJob.findUnique({ where: { id: clJ!.id } })).toMatchObject({
          status: 'pending',
          topologySnapshot: { expiryObserveOnly: true },
        });
        expect(
          await runInCloudWorkspace({ ...scope, cloudWorkspaceId: 'foreign' }, () =>
            adminTx.queueInstanceExpiryJob(one.row.id, one.row.updatedAt, one.input, one.row.expiresAt!),
          ),
        ).toBeNull();
        await expect(
          runInCloudWorkspace({ ...scope, isReadOnly: true }, () =>
            adminTx.queueInstanceExpiryJob(one.row.id, one.row.updatedAt, one.input, one.row.expiresAt!),
          ),
        ).rejects.toThrow();

        // Power CAS, single-connection schedule cancel/process race & node reset enum queue
        for (const m of ['single', 'range'] as const) {
          const r = await adminTx.createRangeInstance({ name: 'pow', status: 'running', instanceMode: m });
          const qd = await Promise.allSettled(
            Array.from({ length: 4 }, () =>
              adminTx.saveInstancePowerControl(
                r.id,
                r.updatedAt,
                { version: 1, state: 'running', phase: 'stopping' },
                { rangeInstanceId: r.id, jobType: 'economical_stop', triggeredBy: 'fix' },
              ),
            ),
          );
          const ok = qd.flatMap((x) => (x.status === 'fulfilled' && x.value ? [x.value] : []));
          expect(ok).toHaveLength(1);
          const j =
            m === 'range'
              ? await adminTx.claimRangeProvisionJob(ok[0].job!.id, new Date())
              : await adminTx.claimProvisionJob(ok[0].job!.id, new Date());
          expect(
            await adminTx.updateInstancePowerForClaim(
              j!.id,
              j!.startedAt!,
              { powerControl: { version: 1, state: 'economical_stopped' } },
              { status: 'succeeded', finishedAt: new Date() },
            ),
          ).toBe(true);
        }
        const smallPool = new URL(wsUrl!);
        smallPool.searchParams.set('connection_limit', '1');
        smallPool.searchParams.set('pool_timeout', '1');
        const clients = [1, 2].map(() => new PrismaService({ datasourceUrl: smallPool.href }));
        const [w1, w2] = clients.map((c) => new InstancePowerService(c, {} as never, {} as never));
        const act = { id: `sched-owner-${wsId}`, role: 'admin' as const };
        await first.platformUser.create({
          data: { ...act, username: act.id, loginUsername: act.id, passwordHash: 'fix' },
        });
        const mkAppt = async () => {
          const r = await adminTx.createRangeInstance({
            name: 'sr',
            status: 'running',
            instanceMode: 'single',
            ownerUserId: act.id,
          });
          const target = { id: r.id, kind: 'single' as const },
            at = new Date().toISOString();
          const plan: PowerPlan = {
            version: 1,
            target,
            instanceId: r.id,
            instanceName: r.name,
            instanceMode: 'single',
            ownerUserId: act.id,
            cloudWorkspaceId: wsId,
            cloudAccountContextId: 'fix',
            accountUid: scope.accountUid,
            regionId: 'fix',
            previousJobId: null,
            expiresAt: null,
            sourceDigest: powerSourceDigest(r),
            hosts: [],
          };
          const schedule = {
            id: 's-' + r.id,
            revision: 1,
            triggeredBy: act.id,
            createdAt: at,
            updatedAt: at,
            at,
            status: 'scheduled' as const,
            plan,
          };
          await adminTx.saveInstancePowerControl(r.id, r.updatedAt, {
            version: 1,
            state: 'running',
            schedule,
          });
          return { target, expected: [{ instanceId: r.id, scheduleId: schedule.id, revision: 1 }] };
        };
        try {
          const c1 = await mkAppt();
          const cs = await Promise.allSettled([w1, w2].map((s) => s.cancel(c1.target, act, c1.expected)));
          expect(cs.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
          const due = await mkAppt(),
            race = await mkAppt();
          const [cRace, p1, p2] = await Promise.allSettled([
            w2.cancel(race.target, act, race.expected),
            w1.processSchedules(),
            w2.processSchedules(),
          ]);
          expect([p1.status, p2.status]).toEqual(['fulfilled', 'fulfilled']);
          expect(await first.provisionJob.count({ where: { rangeInstanceId: due.target.id } })).toBe(1);
          expect(await first.provisionJob.count({ where: { rangeInstanceId: race.target.id } })).toBe(
            cRace.status === 'fulfilled' ? 0 : 1,
          );
        } finally {
          await Promise.all(clients.map((c) => c.$disconnect()));
        }

        const rstInst = await adminTx.createRangeInstance({
          name: 'rst',
          status: 'running',
          cloudProvider: 'alibaba_cloud',
          instanceMode: 'range',
        });
        const rstIn = {
          rangeInstanceId: rstInst.id,
          jobType: 'reset' as const,
          triggeredBy: 'fix',
          expectedStatus: 'running' as const,
          expectedOwnerUserId: null,
          expectedUpdatedAt: rstInst.updatedAt,
          nextStatus: 'running' as const,
        };
        const rstJobs = (
          await Promise.all(Array.from({ length: 5 }, () => adminTx.queueRangeInstanceJob(rstIn)))
        ).filter(Boolean);
        expect(rstJobs).toHaveLength(1);
        const clR = await adminTx.claimRangeProvisionJob(rstJobs[0]!.id, new Date());
        await adminTx.updateRangeProvisionJob(clR!.id, clR!.startedAt!, {
          status: 'succeeded',
          finishedAt: new Date(),
        });
        expect(await adminTx.queueRangeInstanceJob(rstIn)).toBeNull();
      }));
  },
);

for (const mode of ['memory', 'postgres'] as const) {
  (mode === 'memory' || wsUrl ? describe : describe.skip)(`atomic runtime template copy (${mode})`, () => {
    let prisma: PrismaService, adminTx: AdminTransactionsService, pgPrisma: PrismaService | undefined;
    let scope: { cloudWorkspaceId: string; provider: 'alibaba_cloud'; accountUid: string };
    beforeEach(async () => {
      scope = { cloudWorkspaceId: `copy-${randomUUID()}`, provider: 'alibaba_cloud', accountUid: 'fixture' };
      if (mode === 'memory') {
        ({ prisma, adminTx } = createPrismaStub());
      } else {
        pgPrisma = new PrismaService({ datasourceUrl: wsUrl });
        await pgPrisma.$connect();
        prisma = pgPrisma;
        adminTx = new AdminTransactionsService(pgPrisma);
        await scoped(() =>
          pgPrisma!.cloudWorkspace.create({
            data: {
              id: scope.cloudWorkspaceId,
              provider: scope.provider,
              accountUid: scope.accountUid,
              displayName: 'iso',
            },
          }),
        );
      }
    });
    afterEach(async () => {
      if (!pgPrisma) return;
      await scoped(async () => {
        const w = { cloudWorkspaceId: scope.cloudWorkspaceId };
        await pgPrisma!.idempotentOperation.deleteMany({ where: w });
        await pgPrisma!.rangeInstance.deleteMany({ where: w });
        await pgPrisma!.rangeTemplate.updateMany({ where: w, data: { currentDraftVersionId: null } });
        await pgPrisma!.rangeTemplateVersion.deleteMany({ where: w });
        await pgPrisma!.rangeTemplate.deleteMany({ where: w });
        await pgPrisma!.platformUser.deleteMany({ where: w });
        await pgPrisma!.cloudWorkspace.delete({ where: { id: scope.cloudWorkspaceId } });
      });
      await pgPrisma.$disconnect();
      pgPrisma = undefined;
    });
    const run = <T>(fn: () => T) => runInCloudWorkspace(scope, fn);
    const mkIn = async (): Promise<CreateRangeTemplateFromInstanceInput> => {
      if (pgPrisma)
        await pgPrisma.platformUser.create({
          data: {
            id: 'owner',
            username: 'owner',
            loginUsername: `owner-${scope.cloudWorkspaceId}`,
            passwordHash: 'fix',
            role: 'user',
          },
        });
      const orig = await adminTx.createRangeTemplate({
        name: 'src',
        slug: randomUUID(),
        version: 'v1',
        ownerUserId: 'owner',
        modulePathOrRef: 'fix',
        topologySpec: {} as any,
      });
      const inst = await adminTx.createRangeInstance({
        name: 'run',
        ownerUserId: 'owner',
        status: 'running',
        instanceMode: 'range',
        templateId: orig.id,
        draftRevision: 4,
        draftTopologyGraph: { nodes: [] },
        draftTopologySpec: {},
        draftScenarioTemplateSpec: {},
        draftCompiledProvisionSpec: {},
      });
      return {
        rangeInstanceId: inst.id,
        expectedDraftRevision: 4,
        actorUserId: 'owner',
        isAdmin: false,
        idempotencyKey: 'stable',
        argumentsHash: 'fixed',
        operationId: randomUUID(),
        template: {
          name: 'copy',
          slug: randomUUID(),
          version: 'v1',
          createdBy: 'owner',
          ownerUserId: 'owner',
          visibility: 'private',
          cloudProvider: 'alibaba_cloud',
          modulePathOrRef: 'fix',
          topologySpec: {} as any,
          topologyGraph: { nodes: [] },
        },
      };
    };
    it('commits atomically, deduplicates simultaneous submissions & rejects changed revision/owner/workspace', async () => {
      const p = await run(mkIn);
      const res = await run(() => adminTx.createRangeTemplateFromInstance(p));
      expect(res).toMatchObject({ visibility: 'private', sourceDraftRevision: 4 });
      expect(
        (await run(() => getRangeTemplateByIdQuery(prisma, res!.templateId)))?.currentDraftVersion
          ?.templateId,
      ).toBe(res!.templateId);
      await run(() =>
        prisma.rangeInstance.update({
          where: { id: p.rangeInstanceId },
          data: rangeInstanceUpdateData({ draftRevision: 5, draftTopologyGraph: null }),
        }),
      );
      expect(await run(() => adminTx.createRangeTemplateFromInstance(p))).toEqual(res);
      expect(await run(() => prisma.rangeTemplate.findMany())).toHaveLength(2);
    });
    it.each(['revision', 'owner', 'workspace'] as const)(
      'rejects changed %s without orphans',
      async (cause) => {
        const p = await run(mkIn);
        const exec = async () => {
          if (cause === 'revision')
            await prisma.rangeInstance.update({
              where: { id: p.rangeInstanceId },
              data: { draftRevision: 6 },
            });
          expect(
            await adminTx.createRangeTemplateFromInstance({
              ...p,
              ...(cause === 'owner' ? { actorUserId: 'intruder' } : {}),
            }),
          ).toBeNull();
          expect(
            await getIdempotentOperationQuery(
              prisma,
              p.actorUserId,
              'range_instance_save_as_template',
              'stable',
            ),
          ).toBeNull();
        };
        if (cause === 'workspace')
          await runInCloudWorkspace({ ...scope, cloudWorkspaceId: 'other-space' }, exec);
        else await run(exec);
        expect(await run(() => prisma.rangeTemplate.findMany())).toHaveLength(1);
      },
    );
  });
}

(process.env.DATABASE_URL ? describe : describe.skip)(
  'Web launch idempotency across API processes (PostgreSQL)',
  () => {
    let prisma: PrismaService,
      scope: { cloudWorkspaceId: string; provider: 'alibaba_cloud'; accountUid: string };
    beforeAll(async () => {
      prisma = new PrismaService();
      await prisma.$connect();
    });
    afterAll(async () => {
      await prisma.$disconnect();
    });
    beforeEach(async () => {
      scope = { cloudWorkspaceId: `launch-${randomUUID()}`, provider: 'alibaba_cloud', accountUid: 'fix' };
      await scoped(() =>
        prisma.cloudWorkspace.create({
          data: {
            id: scope.cloudWorkspaceId,
            provider: scope.provider,
            accountUid: scope.accountUid,
            displayName: 'iso',
          },
        }),
      );
    });
    afterEach(async () =>
      scoped(async () => {
        await prisma.operationAuditEvent.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } });
        await prisma.idempotentOperation.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } });
        await prisma.cloudWorkspace.delete({ where: { id: scope.cloudWorkspaceId } });
      }),
    );
    it.each(['web_single_instance_batch_launch', 'web_range_instance_launch'])(
      'creates one receipt and one intake for simultaneous %s',
      async (toolName) =>
        runInCloudWorkspace(scope, async () => {
          let rel!: () => void, sig!: () => void;
          const pend = new Promise<void>((r) => {
              rel = r;
            }),
            start = new Promise<void>((r) => {
              sig = r;
            });
          const execute = jest.fn(async () => {
            sig();
            await pend;
            return { id: 'allocated-once', status: 'pending_create' };
          });
          const inp = {
            context: {
              user: { id: 'u', username: 'u', role: 'user' as const },
              source: 'web' as const,
              oauthClientId: 'web',
            },
            metadata: { requestId: randomUUID(), idempotencyKey: 'k', confirmationId: null },
            toolName,
            arguments: { name: 'same', quantity: 50 },
            targetType: 'instance',
            execute,
          };
          const f = new OperationControlService(prisma).executeIdempotent(inp);
          await start;
          try {
            await expect(new OperationControlService(prisma).executeIdempotent(inp)).rejects.toMatchObject({
              status: 409,
            });
          } finally {
            rel();
          }
          expect(await f).toEqual({ id: 'allocated-once', status: 'pending_create' });
          expect(await new OperationControlService(prisma).executeIdempotent(inp)).toEqual({
            id: 'allocated-once',
            status: 'pending_create',
          });
          await expect(
            new OperationControlService(prisma).executeIdempotent({
              ...inp,
              arguments: { name: 'diff', quantity: 99 },
            }),
          ).rejects.toMatchObject({ status: 409 });
          expect(execute).toHaveBeenCalledTimes(1);
        }),
    );
  },
);

const txUrl = process.env.WORKER_TRANSACTION_TEST_DATABASE_URL;
(txUrl ? describe : describe.skip)('single-instance short transaction with real PostgreSQL', () => {
  let first: PrismaService, second: PrismaService, adminTx: AdminTransactionsService;
  let scope: { cloudWorkspaceId: string; provider: 'alibaba_cloud'; accountUid: string };
  beforeAll(async () => {
    assertLocalTestDatabaseUrl(txUrl!, 'Worker transaction tests', '/worker_transaction_test');
    first = new PrismaService({ datasourceUrl: txUrl });
    second = new PrismaService({ datasourceUrl: txUrl });
    await Promise.all([first.$connect(), second.$connect()]);
    adminTx = new AdminTransactionsService(first);
    scope = { cloudWorkspaceId: `tx-${randomUUID()}`, provider: 'alibaba_cloud', accountUid: randomUUID() };
    await scoped(() =>
      first.cloudWorkspace.create({
        data: {
          id: scope.cloudWorkspaceId,
          provider: scope.provider,
          accountUid: scope.accountUid,
          displayName: 'iso',
        },
      }),
    );
  });
  const cleanup = () =>
    runInCloudWorkspace(scope, async () => {
      await first.rangeInstance.deleteMany();
      await first.singleInstanceBatch.deleteMany();
    });
  beforeEach(cleanup);
  afterAll(async () => {
    try {
      await cleanup();
      await scoped(() => first.cloudWorkspace.delete({ where: { id: scope.cloudWorkspaceId } }));
    } finally {
      await Promise.all([first.$disconnect(), second.$disconnect()]);
    }
  });
  const insertBatch = async (
    txP: PrismaService,
    txA: AdminTransactionsService,
    afterFirst?: () => Promise<void>,
  ) => {
    const batch = await txP.singleInstanceBatch.create({
      data: {
        name: 'b',
        platformImageAssetId: 'img',
        imageId: 'm-f',
        imageDisplayName: 'f',
        cpu: 2,
        memory: 4,
        systemDiskSize: 40,
        quantity: 2,
      },
    });
    const instances = [];
    for (let i = 0; i < 2; i++) {
      const inst = await txA.createRangeInstance({
        name: `m-${i}`,
        instanceMode: 'single',
        singleInstanceBatchId: batch.id,
        status: 'pending_create',
      });
      const job = await txP.provisionJob.create({
        data: { rangeInstanceId: inst.id, jobType: 'create', triggeredBy: 'fix' },
      });
      instances.push(await txP.rangeInstance.update({ where: { id: inst.id }, data: { lastJobId: job.id } }));
      if (i === 0) await afterFirst?.();
    }
    return { batch, instances };
  };
  it('commits atomically under control lock and rolls back on member error, killed backend or foreign provider', async () =>
    runInCloudWorkspace(scope, async () => {
      let rel!: () => void, ent!: () => void;
      const p = new Promise<void>((r) => {
          rel = r;
        }),
        s = new Promise<void>((r) => {
          ent = r;
        });
      const writing = adminTx.withSingleInstanceControlLock(() =>
        adminTx.withSingleInstanceTransaction((tx, txA) =>
          insertBatch(tx, txA, async () => {
            ent();
            await p;
          }),
        ),
      );
      await s;
      try {
        expect([await second.singleInstanceBatch.count(), await second.rangeInstance.count()]).toEqual([
          0, 0,
        ]);
      } finally {
        rel();
      }
      expect((await writing).instances).toHaveLength(2);
      expect([
        await second.singleInstanceBatch.count(),
        await second.rangeInstance.count(),
        await second.provisionJob.count(),
      ]).toEqual([1, 2, 2]);
      await cleanup();

      await expect(
        adminTx.withSingleInstanceTransaction((tx, txA) =>
          insertBatch(tx, txA, async () => {
            throw new Error('injected');
          }),
        ),
      ).rejects.toThrow('injected');
      expect(await second.singleInstanceBatch.count()).toBe(0);
      await expect(
        adminTx.withSingleInstanceTransaction(async (tx, txA) => {
          await insertBatch(tx, txA);
          const [{ pid }] = await (tx as any).$queryRaw`SELECT pg_backend_pid() AS pid`;
          await second.$queryRaw`SELECT pg_terminate_backend(${pid}::int)`;
        }),
      ).rejects.toThrow();
      expect(await second.singleInstanceBatch.count()).toBe(0);
      await expect(
        adminTx.withSingleInstanceTransaction(async (tx, txA) => {
          await insertBatch(tx, txA);
          await txA.createRangeInstance({ name: 'f', cloudProvider: 'tencent_cloud' });
        }),
      ).rejects.toThrow();
      expect(await second.singleInstanceBatch.count()).toBe(0);
    }));
});
