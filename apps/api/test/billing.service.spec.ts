import { BillingService } from '../src/admin/billing.service';
import { createBillingLedgerResourceQuery } from '../src/database/admin-queries';
import { createProvenBillingLedger } from './support/create-billing-fixture';
import { createPrismaStub } from './support/prisma-stub';

const executionContext = { cloudAccountContextId: 'test-context', cloudAccountUid: '1234567890', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h' };

describe('BillingService', () => {
  it('builds summary, user totals (incl. zero-cost users), platform items, and excludes unmatched charges', async () => {
    const { prisma, adminTx } = createPrismaStub();
    const service = new BillingService(prisma);

    await prisma.platformUser.create({ data: { id: 'user-1', username: 'alice', loginUsername: 'alice', passwordHash: 'h', role: 'user' } });
    await prisma.platformUser.create({ data: { id: 'user-2', username: 'new-user', loginUsername: 'new-user', passwordHash: 'h', role: 'user' } });

    const { ledger } = await createProvenBillingLedger(prisma, { cloudAccountUid: '1234567890', regionId: 'cn-hangzhou', cloudResourceId: 'i-test-1', cloudResourceType: 'ecs', billingScope: 'user', ownerUserId: 'user-1', billingStartAt: new Date('2026-07-16T00:00:00.000Z'), tagsSnapshot: {} });
    const { ledger: platformLedger } = await createProvenBillingLedger(prisma, { cloudAccountUid: '1234567890', regionId: 'cn-hangzhou', cloudResourceId: 'eip-1', cloudResourceType: 'eip', billingScope: 'platform', billingStartAt: new Date('2026-07-16T00:00:00.000Z'), tagsSnapshot: {} });

    await adminTx.replaceBillingDay({
      cloudProvider: 'alibaba_cloud', cloudAccountUid: '1234567890', billingDate: '2026-07-16',
      lineItems: [
        { cloudAccountUid: '1234567890', syncBatchId: 'sync-1', sourceFingerprint: 'a', billCycle: '2026-07', billingDate: '2026-07-16', productCode: 'ecs', productDetail: 'ECS', billItem: '云服务器配置', cloudResourceId: 'i-test-1', cloudResourceType: 'ecs', pretaxAmount: 1.25, currency: 'CNY', billingScope: 'user', ownerUserId: 'user-1', matchedLedgerId: ledger.id, rawPayload: {} },
        { cloudAccountUid: '1234567890', syncBatchId: 'sync-1', sourceFingerprint: 'b', billCycle: '2026-07', billingDate: '2026-07-16', productCode: 'eip', productDetail: 'EIP', billItem: '公网IP保有费', cloudResourceId: 'eip-1', cloudResourceType: 'eip', pretaxAmount: 0.5, currency: 'CNY', billingScope: 'platform', ownerUserId: null, matchedLedgerId: platformLedger.id, rawPayload: {} },
        { cloudAccountUid: '1234567890', syncBatchId: 'sync-1', sourceFingerprint: 'unmatched', billCycle: '2026-07', billingDate: '2026-07-16', productCode: 'oss', productDetail: 'OSS', billItem: '存储', cloudResourceId: 'cn-hangzhou;standard-zrs', cloudResourceType: 'unknown', pretaxAmount: 99, currency: 'CNY', billingScope: 'platform', ownerUserId: null, matchedLedgerId: null, rawPayload: {} },
      ],
      anomalies: [{ cloudAccountUid: '1234567890', syncBatchId: 'sync-1', sourceFingerprint: 'c', billCycle: '2026-07', billingDate: '2026-07-16', cloudResourceId: 'cn-hangzhou', cloudResourceType: 'snapshot_region', pretaxAmount: 0.88, currency: 'CNY', reason: 'missing rule', rawPayload: {} }],
    });

    await expect(service.getSummary({ startAt: '2026-07-16', endAt: '2026-07-16' })).resolves.toMatchObject({
      totalPretaxAmount: 1.75, platformPretaxAmount: 0.5, billingScope: 'platform_resources', anomalyCount: 0, unallocatedCurrencyTotals: [],
      resourceTypeTotals: [{ resourceType: 'ecs', pretaxAmount: 1.25 }, { resourceType: 'eip', pretaxAmount: 0.5 }],
    });
    await expect(service.listUsers({ startAt: '2026-07-16', endAt: '2026-07-16' })).resolves.toMatchObject({
      total: 2,
      items: [
        expect.objectContaining({ userId: 'user-1', username: 'alice', pretaxAmount: 1.25, itemCount: 1 }),
        expect.objectContaining({ userId: 'user-2', username: 'new-user', pretaxAmount: 0, itemCount: 0 }),
      ],
    });
    await expect(service.listPlatformItems({ startAt: '2026-07-16', endAt: '2026-07-16' })).resolves.toEqual([
      expect.objectContaining({ cloudResourceId: 'eip-1', pretaxAmount: 0.5 }),
    ]);
  });

  it('groups user billing by successful range & single launches and keeps unverified failed launches pending reconciliation', async () => {
    const { prisma, adminTx } = createPrismaStub();
    const service = new BillingService(prisma);
    await prisma.platformUser.create({ data: { id: 'user-1', username: 'alice', loginUsername: 'alice', passwordHash: 'h', role: 'user' } });

    const rangeInst = await prisma.rangeInstance.create({ data: { name: 'web-lab', ownerUserId: 'user-1', instanceMode: 'range', resourceSummary: { mode: 'opentofu', executionContext }, status: 'running' } });
    const singleInst = await prisma.rangeInstance.create({ data: { name: 'ubuntu-training', ownerUserId: 'user-1', instanceMode: 'single', resourceSummary: { mode: 'opentofu', executionContext }, status: 'running' } });
    const rangeJob = await prisma.provisionJob.create({ data: { rangeInstanceId: rangeInst.id, jobType: 'create', triggeredBy: 'user-1', status: 'succeeded', finishedAt: new Date('2026-07-16T02:03:42.000Z') } });
    const singleJob = await prisma.provisionJob.create({ data: { rangeInstanceId: singleInst.id, jobType: 'create', triggeredBy: 'user-1', status: 'succeeded', finishedAt: new Date('2026-07-16T07:16:07.000Z') } });

    const rangeLedger = await createBillingLedgerResourceQuery(prisma, { cloudAccountUid: '1234567890', regionId: 'cn-hangzhou', cloudResourceId: 'i-range', cloudResourceType: 'ecs', billingScope: 'user', ownerUserId: 'user-1', rangeInstanceId: rangeInst.id, sourceProvisionJobId: rangeJob.id, billingStartAt: new Date('2026-07-16T02:03:42.000Z'), tagsSnapshot: {} });
    const singleLedger = await createBillingLedgerResourceQuery(prisma, { cloudAccountUid: '1234567890', regionId: 'cn-hangzhou', cloudResourceId: 'i-single', cloudResourceType: 'ecs', billingScope: 'user', ownerUserId: 'user-1', rangeInstanceId: singleInst.id, sourceProvisionJobId: singleJob.id, billingStartAt: new Date('2026-07-16T07:16:07.000Z'), tagsSnapshot: {} });

    await adminTx.replaceBillingDay({
      cloudProvider: 'alibaba_cloud', cloudAccountUid: '1234567890', billingDate: '2026-07-16',
      lineItems: [
        { cloudAccountUid: '1234567890', syncBatchId: 's1', sourceFingerprint: 'r', billCycle: '2026-07', billingDate: '2026-07-16', productCode: 'ecs', billItem: 'ECS', cloudResourceId: 'i-range', cloudResourceType: 'ecs', pretaxAmount: 8.4, currency: 'CNY', billingScope: 'user', ownerUserId: 'user-1', matchedLedgerId: rangeLedger.id, rawPayload: {} },
        { cloudAccountUid: '1234567890', syncBatchId: 's1', sourceFingerprint: 's', billCycle: '2026-07', billingDate: '2026-07-16', productCode: 'ecs', billItem: 'ECS', cloudResourceId: 'i-single', cloudResourceType: 'ecs', pretaxAmount: 9.2, currency: 'CNY', billingScope: 'user', ownerUserId: 'user-1', matchedLedgerId: singleLedger.id, rawPayload: {} },
      ],
      anomalies: [],
    });

    await expect(service.listUserGroups({ startAt: '2026-07-16', endAt: '2026-07-16' })).resolves.toMatchObject({
      total: 2,
      items: [
        expect.objectContaining({ id: singleJob.id, kind: 'single_launch', pretaxAmount: 9.2 }),
        expect.objectContaining({ id: rangeJob.id, kind: 'range_launch', pretaxAmount: 8.4 }),
      ],
    });
    await expect(service.listUsers({ startAt: '2026-07-16', endAt: '2026-07-16' })).resolves.toMatchObject({
      items: [expect.objectContaining({ userId: 'user-1', pretaxAmount: 17.6, itemCount: 2, launchCount: 2 })],
    });

    // Legacy failed launch with no ledger source job stays pending reconciliation
    const failedInst = await prisma.rangeInstance.create({ data: { name: 'failed-range', ownerUserId: 'user-1', instanceMode: 'range', status: 'create_failed' } });
    await prisma.provisionJob.create({ data: { rangeInstanceId: failedInst.id, jobType: 'create', triggeredBy: 'user-1', status: 'failed', finishedAt: new Date('2026-07-29T03:11:00.000Z') } });
    const failedLedger = await createBillingLedgerResourceQuery(prisma, { cloudAccountUid: '1234567890', regionId: 'cn-hangzhou', cloudResourceId: 'i-failed-range', cloudResourceType: 'ecs', billingScope: 'user', ownerUserId: 'user-1', rangeInstanceId: failedInst.id, billingStartAt: new Date('2026-07-29T00:00:00.000Z'), tagsSnapshot: {} });
    await adminTx.replaceBillingDay({
      cloudProvider: 'alibaba_cloud', cloudAccountUid: '1234567890', billingDate: '2026-07-29',
      lineItems: [{ cloudAccountUid: '1234567890', syncBatchId: 's2', sourceFingerprint: 'f', billCycle: '2026-07', billingDate: '2026-07-29', productCode: 'ecs', billItem: 'ECS', cloudResourceId: 'i-failed-range', cloudResourceType: 'ecs', pretaxAmount: 0.25, currency: 'CNY', billingScope: 'user', ownerUserId: 'user-1', matchedLedgerId: failedLedger.id, rawPayload: {} }],
      anomalies: [],
    });
    await expect(service.listUserGroups({ startAt: '2026-07-29', endAt: '2026-07-29' })).resolves.toMatchObject({ total: 0, items: [] });
    await expect(service.getSummary({ startAt: '2026-07-29', endAt: '2026-07-29' })).resolves.toMatchObject({
      totalPretaxAmount: 0,
      reconciliationIssues: [expect.objectContaining({ resourceType: 'unknown', resourceCount: 1 })],
    });
  });
});
