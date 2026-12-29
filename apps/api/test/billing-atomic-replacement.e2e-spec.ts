import { Prisma } from '@aliyun-cyber-range/database/generated/client';
import type { CreateBillingAnomalyInput, CreateBillingLineItemInput } from '../src/admin/admin-record.types';
import type { BillingBssClient } from '../src/admin/billing-bss-client';
import { BillingSyncService } from '../src/admin/billing-sync.service';
import { BillingService } from '../src/admin/billing.service';
import type { SystemConfigService } from '../src/admin/system-config.service';
import {
  createBillingLedgerResourceQuery,
  updateBillingLedgerResourceQuery,
} from '../src/database/admin-queries';
import {
  AdminTransactionsService,
  listBillingAnomaliesQuery,
  listBillingLineItemsQuery,
} from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { createProvenBillingLedger } from './support/create-billing-fixture';
import { assertLocalTestDatabaseUrl } from './support/postgres-teaching-harness';

jest.setTimeout(30_000);
const url = process.env.BILLING_TEST_DATABASE_URL;
const DAY = '2026-10-01';
const owners = [
  ['owner-a', 'alice'],
  ['owner-b', 'bob'],
] as const;

(url ? describe : describe.skip)('billing atomic replacement in isolated PostgreSQL', () => {
  const prisma = new PrismaService({ datasources: { db: { url } } }),
    adminTx = new AdminTransactionsService(prisma);
  const seedLines = (items: CreateBillingLineItemInput[]) =>
    Promise.all(
      items.map(({ pretaxAmountExact, ...i }) =>
        prisma.billingLineItem.create({
          data: {
            ...i,
            cloudWorkspaceId: i.cloudWorkspaceId ?? 'legacy-unbound',
            cloudProvider: i.cloudProvider ?? 'alibaba_cloud',
            billingDate: new Date(`${i.billingDate}T00:00:00.000Z`),
            pretaxAmount: new Prisma.Decimal(pretaxAmountExact ?? i.pretaxAmount),
            rawPayload: (i.rawPayload ?? {}) as Prisma.InputJsonValue,
          },
        }),
      ),
    );
  const seedAnom = ({ pretaxAmountExact, ...i }: CreateBillingAnomalyInput) =>
    prisma.billingAnomaly.create({
      data: {
        ...i,
        cloudWorkspaceId: i.cloudWorkspaceId ?? 'legacy-unbound',
        cloudProvider: i.cloudProvider ?? 'alibaba_cloud',
        billingDate: new Date(`${i.billingDate}T00:00:00.000Z`),
        pretaxAmount: new Prisma.Decimal(pretaxAmountExact ?? i.pretaxAmount),
        rawPayload: (i.rawPayload ?? {}) as Prisma.InputJsonValue,
      },
    });
  const rec = (uid: string, fp: string, amount: number): CreateBillingLineItemInput => ({
    cloudAccountUid: uid,
    syncBatchId: `billing-sync:${uid}:${DAY}`,
    sourceFingerprint: `${uid}:${fp}`,
    billCycle: '2026-10',
    billingDate: DAY,
    productCode: 'ecs',
    billItem: fp,
    cloudResourceId: 'i-fixture',
    cloudResourceType: 'ecs',
    pretaxAmount: amount,
    currency: 'CNY',
    billingScope: 'platform',
  });

  beforeAll(async () => {
    assertLocalTestDatabaseUrl(url!, 'Billing DB tests', '/billing_test');
    await prisma.$connect();
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });
  beforeEach(async () => {
    await prisma.billingLineItem.deleteMany();
    await prisma.billingAnomaly.deleteMany();
    await prisma.billingLedgerResource.deleteMany();
    await prisma.provisionJob.deleteMany();
    await prisma.rangeInstance.deleteMany();
    await prisma.singleInstanceBatch.deleteMany();
    await prisma.platformUser.deleteMany({ where: { id: { in: owners.map(([id]) => id) } } });
  });

  it.each(['alibaba_cloud', 'tencent_cloud'] as const)(
    'replaces only current %s partition while preserving historical/unknown rows',
    async (cloudProvider) => {
      const led = await createBillingLedgerResourceQuery(prisma, {
        cloudProvider,
        cloudAccountUid: '100001',
        regionId: 'cn-hangzhou',
        cloudResourceId: 'i-known',
        cloudResourceType: 'ecs',
        billingScope: 'platform',
        billingStartAt: new Date('2026-09-01'),
      });
      await seedLines([
        { ...rec('100001', 'hist', 10), cloudProvider },
        {
          ...rec('leg', 'unk', 7),
          cloudProvider,
          cloudAccountUid: null,
          cloudResourceId: led.cloudResourceId,
          matchedLedgerId: led.id,
        },
        { ...rec('100002', 'other', 20), cloudProvider },
      ]);
      await seedAnom({
        cloudProvider,
        cloudAccountUid: '100001',
        syncBatchId: 'hist-s',
        sourceFingerprint: 'hist-a',
        billCycle: '2026-10',
        billingDate: DAY,
        cloudResourceId: 'snap',
        cloudResourceType: 'snapshot_region',
        pretaxAmount: 100,
        currency: 'CNY',
        reason: 'old',
      });
      const prev = await listBillingLineItemsQuery(prisma),
        prevA = await listBillingAnomaliesQuery(prisma);
      const repId = `billing-current:2026-10-01T04:00:00.000Z:billing-sync:${cloudProvider}:100001:${DAY}`;
      for (const amt of [1, 2]) {
        await adminTx.replaceBillingDay({
          cloudProvider,
          cloudAccountUid: '100001',
          billingDate: DAY,
          replacementSyncBatchId: repId,
          lineItems: [
            {
              ...rec('100001', 'cur', amt),
              cloudProvider,
              syncBatchId: repId,
              sourceFingerprint: `${repId}:cur`,
            },
          ],
          anomalies: [],
        });
        const rows = await listBillingLineItemsQuery(prisma);
        expect(rows.filter((r) => r.syncBatchId !== repId)).toEqual(prev);
        expect(rows.filter((r) => r.syncBatchId === repId)).toEqual([
          expect.objectContaining({ pretaxAmount: amt }),
        ]);
        expect(await listBillingAnomaliesQuery(prisma)).toEqual(prevA);
      }
      await expect(
        adminTx.replaceBillingDay({
          cloudProvider,
          cloudAccountUid: '100001',
          billingDate: DAY,
          replacementSyncBatchId: repId,
          lineItems: [{ ...rec('100001', 'wrong', 99), cloudProvider }],
          anomalies: [],
        }),
      ).rejects.toThrow('scope mismatch');
    },
  );

  it('rolls back bulk insert failures, serializes concurrent replacements & replaces only proved legacy rows', async () => {
    const l = rec('100001', 'before', 10);
    await adminTx.replaceBillingDay({
      cloudAccountUid: '100001',
      billingDate: DAY,
      lineItems: [l],
      anomalies: [
        {
          cloudAccountUid: '100001',
          syncBatchId: l.syncBatchId,
          sourceFingerprint: 'ab',
          billCycle: '2026-10',
          billingDate: DAY,
          cloudResourceId: 'sr',
          cloudResourceType: 'snapshot_region',
          pretaxAmount: 3,
          currency: 'CNY',
          reason: 'f',
        },
      ],
    });
    const prevL = await listBillingLineItemsQuery(prisma),
      prevA = await listBillingAnomaliesQuery(prisma);
    await expect(
      adminTx.replaceBillingDay({
        cloudAccountUid: '100001',
        billingDate: DAY,
        lineItems: [
          { ...rec('100001', 'after', 20), currency: null } as unknown as CreateBillingLineItemInput,
        ],
        anomalies: [],
      }),
    ).rejects.toThrow();
    expect([await listBillingLineItemsQuery(prisma), await listBillingAnomaliesQuery(prisma)]).toEqual([
      prevL,
      prevA,
    ]);

    const led = await createBillingLedgerResourceQuery(prisma, {
      cloudAccountUid: '100001',
      regionId: 'cn-hangzhou',
      cloudResourceId: 'i-known',
      cloudResourceType: 'ecs',
      billingScope: 'platform',
      billingStartAt: new Date(DAY),
    });
    await seedLines([
      { ...rec('100002', 'other', 100) },
      {
        ...rec('leg', 'proved', 10),
        cloudAccountUid: null,
        cloudResourceId: led.cloudResourceId,
        matchedLedgerId: led.id,
      },
      { ...rec('leg', 'unproved', 5), cloudAccountUid: null },
    ]);
    const vers = [
      [rec('100001', 'a-CPU', 10), rec('100001', 'a-RAM', 20)],
      [rec('100001', 'b-CPU', 11), rec('100001', 'b-RAM', 21)],
    ];
    for (let i = 0; i < 3; i++) {
      await Promise.all(
        vers.map((lineItems) =>
          adminTx.replaceBillingDay({
            cloudAccountUid: '100001',
            billingDate: DAY,
            lineItems,
            anomalies: [],
          }),
        ),
      );
      expect([30, 32]).toContain(
        (await listBillingLineItemsQuery(prisma, { cloudAccountUid: '100001' })).reduce(
          (s, r) => s + r.pretaxAmount,
          0,
        ),
      );
    }
    expect(
      (await listBillingLineItemsQuery(prisma, { cloudAccountUid: null })).map((r) => r.pretaxAmount),
    ).toEqual([5]);
  });

  it('preserves 18-decimal precision, multi-owner mixed currencies & atomic origin repair with audit rollback', async () => {
    await createProvenBillingLedger(prisma, {
      cloudAccountUid: '100001',
      regionId: 'cn-hangzhou',
      cloudResourceId: 'i-prec',
      cloudResourceType: 'ecs',
      billingScope: 'platform',
      billingStartAt: new Date(DAY),
    });
    const cfg = {
      getAccountContext: async () => ({
        provider: 'alibaba_cloud',
        accountUid: '100001',
        accountUidResolved: true,
        defaultRegion: 'cn-hangzhou',
        imageImportBucket: '',
      }),
    } as unknown as SystemConfigService;
    const b = {
      OwnerID: '100001',
      ProductCode: 'ecs',
      InstanceID: 'i-prec',
      BillingItem: 'CPU',
      Currency: 'CNY',
      Region: 'cn-hangzhou',
    };
    await new BillingSyncService(
      prisma,
      {
        listDailyBillingItems: async () => [
          { ...b, PretaxAmount: 0.1325781504 },
          { ...b, Item: 'Refund', PretaxAmount: '-0.0000000001' },
          { ...b, Currency: 'USD', PretaxAmount: '1e-18' },
          { ...b, Region: 'cn-beijing', PretaxAmount: 0.13257815049 },
        ],
      } as unknown as BillingBssClient,
      cfg,
    ).syncRange({ startAt: DAY, endAt: DAY });
    const svc = new BillingService(prisma);
    const csv = await svc.exportPlatformCsv({ startAt: DAY, endAt: DAY });
    expect(csv).toContain('CNY,0.1325781503,0.1325781503\n');
    expect(csv).toContain('USD,0.000000000000000001,0.000000000000000001\n');

    // Multi-owner mixed currencies
    for (const [id, username] of owners)
      await prisma.platformUser.create({
        data: {
          id,
          username,
          loginUsername: username,
          cloudWorkspaceId: 'legacy-unbound',
          passwordHash: 'f',
          role: 'user',
        },
      });
    const batch = await prisma.singleInstanceBatch.create({
      data: {
        name: 'fb',
        ownerUserId: 'owner-a',
        platformImageAssetId: 'img',
        imageId: 'fimg',
        imageDisplayName: 'f',
        cpu: 1,
        memory: 1,
        systemDiskSize: 40,
        quantity: 1,
      },
    });
    const s = await prisma.rangeInstance.create({
      data: {
        name: 'a-s',
        ownerUserId: 'owner-a',
        instanceMode: 'single',
        singleInstanceBatchId: batch.id,
        status: 'running',
      },
    });
    const r = await prisma.rangeInstance.create({
      data: { name: 'b-r', ownerUserId: 'owner-b', instanceMode: 'range', status: 'running' },
    });
    const jobs = await Promise.all(
      [s, r].map((inst) =>
        prisma.provisionJob.create({
          data: {
            rangeInstanceId: inst.id,
            jobType: 'create',
            status: 'succeeded',
            triggeredBy: inst.ownerUserId!,
            finishedAt: new Date('2026-10-01T00:00:00Z'),
          },
        }),
      ),
    );
    for (const [i, inst] of [s, r].entries())
      await createBillingLedgerResourceQuery(prisma, {
        cloudAccountUid: '100001',
        regionId: 'cn-hangzhou',
        cloudResourceId: `i-own-${i}`,
        cloudResourceType: 'ecs',
        billingScope: 'user',
        ownerUserId: inst.ownerUserId,
        rangeInstanceId: inst.id,
        singleInstanceBatchId: inst.singleInstanceBatchId,
        sourceProvisionJobId: jobs[i].id,
        billingStartAt: new Date('2026-10-01'),
      });
    await new BillingSyncService(
      prisma,
      {
        listDailyBillingItems: async () => [
          {
            OwnerID: '100001',
            ProductCode: 'ecs',
            InstanceID: 'i-own-0',
            BillingItem: 'CPU',
            PretaxAmount: 10,
            Currency: 'CNY',
          },
          {
            OwnerID: '100001',
            ProductCode: 'ecs',
            InstanceID: 'i-own-0',
            BillingItem: 'CPU',
            PretaxAmount: 2,
            Currency: 'USD',
          },
          {
            OwnerID: '100001',
            ProductCode: 'ecs',
            InstanceID: 'i-own-1',
            BillingItem: 'CPU',
            PretaxAmount: 20,
            Currency: 'CNY',
          },
        ],
      } as unknown as BillingBssClient,
      cfg,
    ).syncRange({ startAt: DAY, endAt: DAY });
    expect(await svc.getUserSummary('owner-a', { startAt: DAY, endAt: DAY })).toMatchObject({
      pretaxAmount: null,
      launchCount: 1,
      amounts: [
        { currency: 'CNY', pretaxAmount: 10 },
        { currency: 'USD', pretaxAmount: 2 },
      ],
    });
    expect(await svc.getUserSummary('owner-b', { startAt: DAY, endAt: DAY })).toMatchObject({
      pretaxAmount: 20,
      currency: 'CNY',
      launchCount: 1,
    });

    // Atomic origin repair + rollback on invalid audit
    const f = await createProvenBillingLedger(prisma, {
      cloudAccountUid: '100001',
      regionId: 'cn-hangzhou',
      cloudResourceId: 'i-orig',
      cloudResourceType: 'ecs',
      billingScope: 'platform',
      billingStartAt: new Date(DAY),
      releasedAt: new Date(`${DAY}T08:00:00Z`),
    });
    const alt = await prisma.provisionJob.create({
      data: { rangeInstanceId: f.instance.id, jobType: 'retry', triggeredBy: 'f' },
    });
    const exp = await updateBillingLedgerResourceQuery(prisma, f.ledger.id, { sourceProvisionJobId: null });
    await expect(
      adminTx.repairBillingLedgerOrigin({
        expected: exp,
        sourceProvisionJobId: f.job.id,
        auditMessage: { bad: 1 } as unknown as string,
      }),
    ).rejects.toThrow();
    expect(
      (
        await Promise.all(
          [f.job.id, alt.id].map((sid) =>
            adminTx.repairBillingLedgerOrigin({
              expected: exp,
              sourceProvisionJobId: sid,
              auditMessage: 'ok',
            }),
          ),
        )
      ).filter(Boolean),
    ).toHaveLength(1);
    expect(
      await adminTx.repairBillingLedgerOrigin({
        expected: exp,
        sourceProvisionJobId: f.job.id,
        auditMessage: 'stale',
      }),
    ).toBe(false);
  });
});
