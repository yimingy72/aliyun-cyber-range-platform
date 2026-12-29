import { randomUUID } from 'node:crypto';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';

import type { CreateBillingAnomalyInput, CreateBillingLineItemInput } from '../src/admin/admin-record.types';
import { BillingLifecycleService } from '../src/admin/billing-lifecycle.service';
import { financialGroupKey, type ScopedBillingResult } from '../src/admin/billing-reconciliation-types';
import { BillingReconciliationRepository } from '../src/admin/billing-reconciliation.repository';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { createBillingLedgerResourceQuery } from '../src/database/admin-queries';
import {
  AdminTransactionsService,
  listBillingAnomaliesQuery,
  listBillingLineItemsQuery,
  listBillingSourceJobsQuery,
} from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { createProvenBillingLedger } from './support/create-billing-fixture';
import { assertLocalTestDatabaseUrl } from './support/postgres-teaching-harness';

jest.setTimeout(30_000);
const url = process.env.BILLING_V2_TEST_DATABASE_URL;

(url ? describe : describe.skip)('resource billing atomic persistence', () => {
  const db = new PrismaService({ datasourceUrl: url }),
    adminTx = new AdminTransactionsService(db),
    store = new BillingReconciliationRepository(db);
  const provider = 'alibaba_cloud' as const,
    day = '2026-10-14';
  const evidence = { requestIds: ['official-receipt'], pageCount: 1, rowCount: 1, complete: true };
  let workspace: string,
    uid = 'bill-v2-account';
  const inScope = <T>(run: () => Promise<T>) =>
    runInCloudWorkspace(
      {
        cloudWorkspaceId: workspace,
        provider,
        accountUid: uid,
        actorUserId: 'fixture',
        isPlatformManager: true,
      },
      run,
    );
  const seedLine = (items: CreateBillingLineItemInput[]) =>
    Promise.all(
      items.map(({ pretaxAmountExact, ...item }) =>
        db.billingLineItem.create({
          data: {
            ...item,
            cloudWorkspaceId: item.cloudWorkspaceId ?? workspace,
            cloudProvider: item.cloudProvider ?? provider,
            billingDate: new Date(`${item.billingDate}T00:00:00.000Z`),
            pretaxAmount: new Prisma.Decimal(pretaxAmountExact ?? item.pretaxAmount),
            rawPayload: (item.rawPayload ?? {}) as Prisma.InputJsonValue,
          },
        }),
      ),
    );
  const seedAnom = ({ pretaxAmountExact, ...item }: CreateBillingAnomalyInput) =>
    db.billingAnomaly.create({
      data: {
        ...item,
        cloudWorkspaceId: item.cloudWorkspaceId ?? workspace,
        cloudProvider: item.cloudProvider ?? provider,
        billingDate: new Date(`${item.billingDate}T00:00:00.000Z`),
        pretaxAmount: new Prisma.Decimal(pretaxAmountExact ?? item.pretaxAmount),
        rawPayload: (item.rawPayload ?? {}) as Prisma.InputJsonValue,
      },
    });
  const ledger = (rid: string) =>
    createBillingLedgerResourceQuery(db, {
      cloudProvider: provider,
      cloudAccountUid: uid,
      regionId: 'cn-beijing',
      cloudResourceId: rid,
      cloudResourceType: 'ecs',
      billingScope: 'platform',
      billingStartAt: new Date(day),
    });
  const enqueue = async (rid = 'i-a') => {
    const resource = await ledger(rid);
    const task = await store.enqueue(
      {
        cloudProvider: provider,
        cloudAccountUid: uid,
        cloudAccountContextId: 'fixture-context',
        regionId: 'cn-beijing',
        billingDate: day,
        groupKey: 'query-' + resource.id,
        kind: 'direct',
        instanceId: rid,
        targetLedgerIds: [resource.id],
      },
      [{ ledgerId: resource.id, category: 'ecs' }],
    );
    return { resource, task };
  };
  const mkRes = (resource: Awaited<ReturnType<typeof ledger>>, amount = 3): ScopedBillingResult => {
    const key = financialGroupKey(provider, uid, day, 'ecs', resource.cloudResourceId);
    return {
      coveredLedgerIds: [resource.id],
      rowCount: 1,
      groups: [
        {
          groupKey: key,
          productCode: 'ecs',
          instanceId: resource.cloudResourceId,
          anomalies: [],
          items: [
            {
              cloudProvider: provider,
              cloudAccountUid: uid,
              syncBatchId: 'resource-' + key,
              sourceFingerprint: `${key}-${amount}`,
              billCycle: '2026-10',
              billingDate: day,
              productCode: 'ecs',
              billItem: '实例',
              cloudResourceId: resource.cloudResourceId,
              cloudResourceType: 'ecs',
              pretaxAmount: amount,
              currency: 'CNY',
              billingScope: 'platform',
              matchedLedgerId: resource.id,
              rawPayload: {
                InstanceID: resource.cloudResourceId,
                ProductCode: 'ecs',
                OwnerID: uid,
                Region: 'cn-beijing',
              },
            },
          ],
        },
      ],
    };
  };
  const shared = (resource: Awaited<ReturnType<typeof ledger>>, amount: number): ScopedBillingResult => {
    const v = mkRes(resource, amount),
      g = v.groups[0];
    g.productCode = 'snapshot';
    g.instanceId = 'parent-shared';
    g.groupKey = financialGroupKey(provider, uid, day, 'snapshot', 'parent-shared');
    g.items[0].productCode = 'snapshot';
    g.items[0].rawPayload = { InstanceID: 'parent-shared', ProductCode: 'snapshot', OwnerID: uid };
    g.items[0].sourceFingerprint = `${g.groupKey}-${resource.id}-${amount}`;
    return v;
  };

  beforeAll(() => {
    assertLocalTestDatabaseUrl(url!, 'Billing v2 DB tests', '/billing_v2_test');
  });
  beforeEach(async () =>
    runInSystemCloudWorkspaceScope(async () => {
      workspace = 'billing-v2-' + randomUUID();
      uid = 'account-' + randomUUID();
      await db.cloudWorkspace.create({
        data: {
          id: workspace,
          provider,
          accountUid: uid,
          displayName: 'Isolated billing test',
          billingReconciliationMode: 'resource',
        },
      });
    }),
  );
  afterAll(async () => {
    await db.$disconnect();
  });

  it('summarizes display status/units, preserves post-release refunds, strips credentials & isolates workspaces', async () =>
    inScope(async () => {
      const a = await enqueue('i-da'),
        b = await enqueue('i-db');
      const t1 = new Date('2026-10-14T03:00:00Z'),
        t2 = new Date('2026-10-14T04:00:00Z');
      await db.billingReconcileTask.update({
        where: { id: a.task.id },
        data: { status: 'backoff', availableAt: t1, lastQueriedAt: t1, lastErrorCode: 'QUERY_FAILED' },
      });
      await db.billingReconcileTask.update({
        where: { id: b.task.id },
        data: {
          targetLedgerIds: [a.resource.id, b.resource.id],
          status: 'running',
          availableAt: t2,
          lastQueriedAt: t2,
          lastErrorCode: 'QUERY_FAILED',
        },
      });
      const span = { ledgerId: a.resource.id, from: day, to: day, probe: false };
      await store.ensureUnits(a.resource.id, day, ['probe:network']);
      expect(await store.displayQueryStatus([a.resource.id])).toEqual({
        lastRunAt: t2.toISOString(),
        nextRunAt: t1.toISOString(),
        queuedCount: 1,
        runningCount: 1,
        errorCount: 2,
        errorResourceCount: 2,
      });
      expect(
        (await store.displayUnits([{ ...span, probe: true }], [a.resource.id])).map((u) => u.category),
      ).toEqual(['probe:network']);
      await db.billingCoverageUnit.updateMany({
        where: { ledgerId: a.resource.id, category: 'ecs', billingDate: new Date(day) },
        data: { queryTaskId: b.task.id },
      });
      await runInCloudWorkspace(
        { cloudWorkspaceId: workspace, provider, accountUid: uid, actorUserId: 'limited' },
        async () => {
          expect(await store.displayUnits([span], [a.resource.id])).toMatchObject([
            { visibleTaskId: null, taskAvailableAt: null },
          ]);
        },
      );
      await runInCloudWorkspace(
        { cloudWorkspaceId: 'foreign-' + randomUUID(), provider, accountUid: uid, isPlatformManager: true },
        async () => {
          expect(await store.displayUnits([span], [a.resource.id])).toEqual([]);
          expect(await store.units([a.resource.id])).toEqual([]);
        },
      );
      await expect(
        runInCloudWorkspace(
          { cloudWorkspaceId: workspace, provider, accountUid: uid, isReadOnly: true },
          () => store.ensureUnits(a.resource.id, day, ['disk']),
        ),
      ).rejects.toThrow();

      // Post-release refund compact display & provenance credential redaction
      const src = await createProvenBillingLedger(db, {
        cloudAccountUid: uid,
        cloudResourceId: 'i-ref',
        cloudResourceType: 'ecs',
        regionId: 'cn-beijing',
        billingScope: 'platform',
        billingStartAt: new Date(day),
        releasedAt: new Date(day + 'T08:00:00Z'),
      });
      const later = '2026-10-16',
        row = mkRes(src.ledger, -1.25).groups[0].items[0];
      await seedLine([{ ...row, billingDate: later, rawPayload: { ...row.rawPayload, Item: 'Refund' } }]);
      const task = await store.enqueue(
        {
          cloudProvider: provider,
          cloudAccountUid: uid,
          cloudAccountContextId: 'fixture-context',
          regionId: 'cn-beijing',
          billingDate: later,
          groupKey: 'ref-' + src.ledger.id,
          kind: 'direct',
          targetLedgerIds: [src.ledger.id],
        },
        [{ ledgerId: src.ledger.id, category: 'probe:transactions' }],
      );
      await db.billingCoverageUnit.updateMany({
        where: { ledgerId: src.ledger.id, billingDate: new Date(later), category: 'probe:transactions' },
        data: { state: 'issued', lastQueriedAt: new Date(later + 'T08:00:00Z') },
      });
      const lc = new BillingLifecycleService(db, store);
      const refEntry = (await lc.load({ startAt: later, endAt: later }, true)).entries.find((e) =>
        e.resources.some((r) => r.ledgerId === src.ledger.id),
      );
      expect(refEntry).toMatchObject({
        amounts: [{ currency: 'CNY', pretaxAmount: -1.25 }],
        resources: [{ coveredThrough: later, queryTaskId: task.id }],
      });

      const expPlan = {
        expiresAt: '2026-10-14T15:00:00Z',
        requestedExpiresAt: null,
        effectiveExpiresAt: null,
      };
      await db.provisionJob.update({
        where: { id: src.job.id },
        data: {
          topologySnapshot: {
            operation: 'create',
            expiryPlan: expPlan,
            runtimeCredentials: { example: 'sec' },
          },
        },
      });
      expect((await listBillingSourceJobsQuery(db))[0].topologySnapshot).toEqual({
        operation: 'create',
        expiryPlan: expPlan,
      });
    }));

  it('retains independent expected units even when no query task was generated', async () =>
    inScope(async () => {
      const a = await ledger('i-no-route');
      await store.ensureUnits(a.id, day, ['ecs'], 'SOURCE_UNVERIFIED');
      expect(await store.tasks()).toHaveLength(0);
      expect(await store.units([a.id])).toMatchObject([{ state: 'source_pending', queryTaskId: null }]);
      const task = await store.enqueue(
        {
          cloudProvider: provider,
          cloudAccountUid: uid,
          cloudAccountContextId: 'fixture-context',
          regionId: 'cn-beijing',
          billingDate: day,
          groupKey: 'query-' + a.id,
          kind: 'direct',
          instanceId: a.cloudResourceId,
          targetLedgerIds: [a.id],
        },
        [{ ledgerId: a.id, category: 'ecs' }],
      );
      expect(await store.units([a.id])).toMatchObject([{ queryTaskId: task.id }]);
    }));

  it('enforces queue priority, binding refresh, lease/mode/account fencing, shadow mode, blocked archive & origin repair', async () =>
    inScope(async () => {
      const auto = await enqueue('i-auto'),
        man = await enqueue('i-man'),
        rec = await enqueue('i-rec');
      await db.billingReconcileTask.update({
        where: { id: rec.task.id },
        data: { billingDate: new Date('2026-10-15'), queryPlan: { transactionProbe: false } },
      });
      const plan = {
        cloudProvider: provider,
        cloudAccountUid: uid,
        cloudAccountContextId: 'repaired-ctx',
        regionId: 'cn-beijing',
        billingDate: day,
        groupKey: man.task.groupKey,
        kind: 'direct' as const,
        instanceId: man.resource.cloudResourceId,
        targetLedgerIds: [man.resource.id],
        queryPlan: { identities: { [man.resource.id]: 'rep' } },
      };
      await store.enqueue(plan, [{ ledgerId: man.resource.id, category: 'ecs' }], true);
      expect(await store.hasDueManual()).toBe(true);
      const cMan = (await store.claim())!;
      expect(cMan.task).toMatchObject({ id: man.task.id, cloudAccountContextId: 'repaired-ctx' });
      await store.finish(cMan, mkRes(man.resource, 3), evidence, 'verified');
      expect((await store.claim())!.task.id).toBe(rec.task.id);

      // Expired lease & account mismatch fencing
      const cAuto = (await store.claim())!;
      const bad = mkRes(auto.resource);
      bad.groups[0].items[0].cloudAccountUid = 'foreign';
      await expect(store.finish(cAuto, bad, evidence, 'verified')).rejects.toThrow('MISMATCH');
      await db.billingReconcileTask.update({
        where: { id: auto.task.id },
        data: { leaseExpiresAt: new Date(0) },
      });
      await expect(store.finish(cAuto, mkRes(auto.resource), evidence, 'verified')).rejects.toThrow(
        'CLAIM_LOST',
      );
      const refr = await store.enqueue(
        {
          ...plan,
          groupKey: auto.task.groupKey,
          instanceId: auto.resource.cloudResourceId,
          targetLedgerIds: [auto.resource.id],
          queryPlan: { resourceQueryVersion: 2 },
        },
        [{ ledgerId: auto.resource.id, category: 'ecs' }],
        true,
      );
      expect(refr).toMatchObject({ status: 'pending', leaseToken: null });

      // Blocked archive preserves adopted amount + empty vs explicit zero + anomaly preservation
      const c2 = (await store.claim())!;
      expect((await store.attempts(auto.task.id)).some((r) => r.outcome === 'interrupted')).toBe(true);
      await seedLine([mkRes(auto.resource, 5).groups[0].items[0]]);
      for (const prod of ['ecs', 'cdt'])
        await seedAnom({
          cloudProvider: provider,
          cloudAccountUid: uid,
          syncBatchId: 'f',
          sourceFingerprint: 'an-' + prod,
          billCycle: '2026-10',
          billingDate: day,
          cloudResourceId: auto.resource.cloudResourceId,
          cloudResourceType: 'unknown',
          pretaxAmount: 1,
          currency: 'CNY',
          reason: 'f',
          rawPayload: { InstanceID: auto.resource.cloudResourceId, ProductCode: prod },
        });
      await store.finish(
        c2,
        { groups: [], coveredLedgerIds: [], rowCount: 1 },
        {
          ...evidence,
          datasets: [
            {
              action: 'DescribeInstanceBill',
              accountUid: uid,
              billingDate: day,
              instanceId: auto.resource.cloudResourceId,
              complete: true,
              rows: [
                {
                  InstanceID: auto.resource.cloudResourceId,
                  ProductCode: 'new_p',
                  Currency: 'CNY',
                  PretaxAmount: '0.123456789012345678',
                },
              ],
            },
          ],
        },
        'blocked',
        { code: 'ALLOCATION_PENDING', message: 'p' },
      );
      expect(
        (await listBillingLineItemsQuery(db)).find((r) => r.matchedLedgerId === auto.resource.id)
          ?.pretaxAmount,
      ).toBe(5);
      await db.billingReconcileTask.update({
        where: { id: auto.task.id },
        data: { availableAt: new Date(0) },
      });
      await store.finish(
        (await store.claim())!,
        { groups: [], coveredLedgerIds: [], rowCount: 0 },
        { ...evidence, rowCount: 0 },
        'empty',
      );
      expect(
        (await listBillingLineItemsQuery(db)).find((r) => r.matchedLedgerId === auto.resource.id)
          ?.pretaxAmount,
      ).toBe(5);
      await db.billingReconcileTask.update({
        where: { id: auto.task.id },
        data: { availableAt: new Date(0) },
      });
      await store.finish((await store.claim())!, mkRes(auto.resource, 0), evidence, 'verified');
      expect(
        (await listBillingLineItemsQuery(db)).find((r) => r.matchedLedgerId === auto.resource.id)
          ?.pretaxAmount,
      ).toBe(0);
      expect((await listBillingAnomaliesQuery(db)).map((r) => r.rawPayload.ProductCode)).toEqual(['cdt']);

      // Shadow mode, cutover fence & atomic origin repair
      await store.setMode('shadow', 0);
      await expect(store.finish(cMan, mkRes(man.resource), evidence, 'verified')).rejects.toThrow();
      await store.setMode('resource', 1);
      await expect(
        adminTx.replaceBillingDay({
          cloudProvider: provider,
          cloudAccountUid: uid,
          billingDate: day,
          lineItems: [],
          anomalies: [],
        }),
      ).rejects.toThrow('FENCED');
      const inst = await adminTx.createRangeInstance({ name: 'leg' });
      const srcJob = await db.provisionJob.create({
        data: { rangeInstanceId: inst.id, jobType: 'create', triggeredBy: 'f' },
      });
      const oldL = await createBillingLedgerResourceQuery(db, {
        cloudAccountUid: null,
        regionId: 'cn-beijing',
        cloudResourceId: 'i-leg',
        cloudResourceType: 'ecs',
        billingScope: 'platform',
        rangeInstanceId: inst.id,
        billingStartAt: new Date(day),
        releasedAt: new Date(day + 'T01:00:00Z'),
      });
      expect(
        await adminTx.repairBillingLedgerOrigin({
          expected: oldL,
          sourceProvisionJobId: srcJob.id,
          cloudAccountUid: uid,
          cloudAccountContextId: 'fixture-context',
          auditMessage: 'ok',
        }),
      ).toBe(true);
      expect(
        await adminTx.repairBillingLedgerOrigin({
          expected: oldL,
          sourceProvisionJobId: srcJob.id,
          cloudAccountUid: uid,
          auditMessage: 'stale',
        }),
      ).toBe(false);
    }));

  it('guards shared groups, legacy rollback, EIP configuration/network shares & separate empty network probes', async () =>
    inScope(async () => {
      const a = await enqueue('i-sa'),
        b = await enqueue('i-sb');
      const c1 = (await store.claim())!,
        c2 = (await store.claim())!;
      const newest = c2.task.id === b.task.id ? b : a,
        oldest = c1.task.id === a.task.id ? a : b;
      await store.finish(c2, shared(newest.resource, 7), evidence, 'verified');
      const stale = shared(oldest.resource, 3);
      stale.verifiedLedgerIds = [a.resource.id, b.resource.id];
      await expect(store.finish(c1, stale, evidence, 'verified')).rejects.toThrow('GROUP_VERSION_CHANGED');

      // Unverified prior parent-group members blocked
      const u1 = await enqueue('i-u1'),
        u2 = await ledger('i-u2');
      await seedLine([...shared(u1.resource, 3).groups[0].items, ...shared(u2, 7).groups[0].items]);
      await expect(
        store.finish((await store.claim())!, shared(u1.resource, 4), evidence, 'verified'),
      ).rejects.toThrow('PRIOR_MEMBERS_UNVERIFIED');
      await db.billingReconcileTask.updateMany({
        where: { id: { in: [c1.task.id, u1.task.id] } },
        data: { status: 'completed', leaseToken: null, leaseExpiresAt: null },
      });

      // EIP share + empty network probe keeps VM config fees intact
      const eip = await createBillingLedgerResourceQuery(db, {
        cloudProvider: provider,
        cloudAccountUid: uid,
        regionId: 'cn-beijing',
        cloudResourceId: 'eip-owned',
        cloudResourceType: 'eip',
        billingScope: 'platform',
        billingStartAt: new Date(day),
      });
      const ePlan = {
        cloudProvider: provider,
        cloudAccountUid: uid,
        cloudAccountContextId: 'fixture-context',
        regionId: eip.regionId,
        billingDate: day,
        groupKey: 'q-' + eip.id,
        kind: 'direct' as const,
        instanceId: eip.cloudResourceId,
        targetLedgerIds: [eip.id],
      };
      const cats = ['eip_configuration', 'network_usage'].map((category) => ({ ledgerId: eip.id, category }));
      await store.enqueue(ePlan, cats);
      const eVal = mkRes(eip, 0.75),
        eKey = financialGroupKey(provider, uid, day, 'cbwp', 'cbwp-parent');
      eVal.coveredCategories = { [eip.id]: ['network_usage'] };
      eVal.groups[0] = {
        ...eVal.groups[0],
        groupKey: eKey,
        productCode: 'cbwp',
        instanceId: 'cbwp-parent',
        items: [
          {
            ...eVal.groups[0].items[0],
            productCode: 'cbwp',
            cloudResourceType: 'eip',
            sourceFingerprint: 'ver-net',
            rawPayload: { ProductCode: 'cbwp', InstanceID: 'cbwp-parent', SplitItemID: 'eip-owned' },
          },
        ],
      };
      await store.finish((await store.claim())!, eVal, evidence, 'verified');
      expect((await store.units([eip.id])).find((u) => u.category === 'eip_configuration')).toMatchObject({
        state: 'partial',
        reasonCode: 'EIP_CONFIGURATION_BILL_NOT_RETURNED',
      });
      await store.enqueue(ePlan, cats, true);
      await store.finish(
        (await store.claim())!,
        { groups: [], coveredLedgerIds: [], rowCount: 0, evidence: { emptyReason: 'EIP_BILL_NOT_RETURNED' } },
        { ...evidence, rowCount: 0 },
        'empty',
      );
      expect((await store.units([eip.id])).every((u) => u.reasonCode === 'EIP_BILL_NOT_RETURNED')).toBe(true);

      // Separate empty network probe does not clobber ECS unit; legacy rollback works under PLATFORM_BILLING_STARTED_AT
      const vm = await enqueue('i-vm');
      await store.finish((await store.claim())!, mkRes(vm.resource, 3), evidence, 'verified');
      await store.enqueue(
        {
          cloudProvider: provider,
          cloudAccountUid: uid,
          cloudAccountContextId: 'fixture-context',
          regionId: 'cn-beijing',
          billingDate: day,
          groupKey: 'net-' + vm.resource.id,
          kind: 'discovery',
          productCode: 'cdt',
          instanceId: vm.resource.cloudResourceId,
          targetLedgerIds: [vm.resource.id],
        },
        [{ ledgerId: vm.resource.id, category: 'probe:network' }],
      );
      await store.finish(
        (await store.claim())!,
        { groups: [], coveredLedgerIds: [], rowCount: 0 },
        { ...evidence, rowCount: 0 },
        'empty',
      );
      expect((await store.units([vm.resource.id])).find((u) => u.category === 'probe:network')?.state).toBe(
        'probe_empty',
      );

      const savedStart = process.env.PLATFORM_BILLING_STARTED_AT;
      process.env.PLATFORM_BILLING_STARTED_AT = '2026-10-10T00:00:00.000Z';
      try {
        await store.setMode('shadow', 0);
        const old = mkRes(vm.resource, 4).groups[0].items[0];
        old.syncBatchId = `billing-current:2026-10-10T00:00:00.000Z:billing-sync:alibaba_cloud:${uid}:${day}`;
        old.sourceFingerprint = 'leg-rev';
        await adminTx.replaceBillingDay({
          cloudProvider: provider,
          cloudAccountUid: uid,
          billingDate: day,
          replacementSyncBatchId: old.syncBatchId,
          lineItems: [old],
          anomalies: [],
        });
        expect((await store.units([vm.resource.id])).find((u) => u.category === 'ecs')?.state).toBe(
          'awaiting_query',
        );
      } finally {
        if (savedStart === undefined) delete process.env.PLATFORM_BILLING_STARTED_AT;
        else process.env.PLATFORM_BILLING_STARTED_AT = savedStart;
      }
    }));
});
