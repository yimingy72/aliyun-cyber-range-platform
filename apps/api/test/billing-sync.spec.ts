import { BillingBssClient } from '../src/admin/billing-bss-client';
import { billingDayText } from '../src/admin/billing-window';
import { BillingSyncService } from '../src/admin/billing-sync.service';
import { SystemConfigService } from '../src/admin/system-config.service';
import { collectPlatformImageAssetQuery } from '../src/database/admin-queries';
import { createProvenBillingLedger } from './support/create-billing-fixture';
import { createPrismaStub } from './support/prisma-stub';

const billingConfigService = {
  getAccountContext: jest.fn(async () => ({
    provider: 'alibaba_cloud', accountUid: '1234567890', accountUidResolved: true, defaultRegion: 'cn-hangzhou', imageImportBucket: '',
  })),
} as unknown as SystemConfigService;

function makeLine(overrides: Record<string, unknown> = {}) {
  return {
    cloudAccountUid: '1234567890', syncBatchId: 'billing-sync:2026-07-01', sourceFingerprint: 'fp-1',
    billCycle: '2026-07', billingDate: '2026-07-01', productCode: 'ecs', productDetail: '云服务器ECS-按量付费',
    billItem: '云服务器配置', cloudResourceId: 'i-1', cloudResourceType: 'ecs' as const, pretaxAmount: 1.25,
    currency: 'CNY', billingScope: 'platform' as const, rawPayload: {}, ...overrides,
  };
}

describe('BillingSyncService', () => {
  afterEach(() => jest.useRealTimers());

  it('refreshes exact historical ranges, full initial ranges, and preserves later dates while refreshing earlier dates', async () => {
    const { prisma, adminTx } = createPrismaStub();
    const { ledger } = await createProvenBillingLedger(prisma, {
      cloudAccountUid: '1234567890', regionId: 'cn-hangzhou', cloudResourceId: 'i-incremental-sync-1',
      cloudResourceType: 'ecs', billingScope: 'platform', billingStartAt: new Date('2026-07-01T00:00:00.000Z'), tagsSnapshot: {},
    });
    await adminTx.replaceBillingDay({
      cloudProvider: 'alibaba_cloud', cloudAccountUid: '1234567890', billingDate: '2026-07-01',
      lineItems: [makeLine({ cloudResourceId: 'i-incremental-sync-1', matchedLedgerId: ledger.id })], anomalies: [],
    });
    const listDailyBillingItems = jest.fn(async (_q?: unknown) => []);
    const service = new BillingSyncService(prisma, { listDailyBillingItems } as unknown as BillingBssClient, billingConfigService, undefined, undefined, adminTx);

    await expect(service.syncRange({ startAt: '2026-06-30', endAt: '2026-07-07' })).resolves.toEqual({ syncedDays: 8, importedLineItems: 0, anomalyCount: 0, deferredCount: 0 });
    expect(listDailyBillingItems.mock.calls.map((c) => c[0])).toEqual(
      ['2026-06-30', '2026-07-01', '2026-07-02', '2026-07-03', '2026-07-04', '2026-07-05', '2026-07-06', '2026-07-07'].map((billingDate) => ({ billingDate })),
    );

    // Fresh DB fetches full requested range
    const s2 = createPrismaStub();
    const list2 = jest.fn(async (_q?: unknown) => []);
    await expect(new BillingSyncService(s2.prisma, { listDailyBillingItems: list2 } as unknown as BillingBssClient, billingConfigService, undefined, undefined, s2.adminTx)
      .syncRange({ startAt: '2026-07-01', endAt: '2026-07-03' })).resolves.toEqual({ syncedDays: 3, importedLineItems: 0, anomalyCount: 0, deferredCount: 0 });
    expect(list2.mock.calls.map((c) => c[0])).toEqual([{ billingDate: '2026-07-01' }, { billingDate: '2026-07-02' }, { billingDate: '2026-07-03' }]);

    // Later billing date is preserved when refreshing earlier range
    const s3 = createPrismaStub();
    const l3 = (await createProvenBillingLedger(s3.prisma, {
      cloudAccountUid: '1234567890', regionId: 'cn-hangzhou', cloudResourceId: 'i-later-1',
      cloudResourceType: 'ecs', billingScope: 'platform', billingStartAt: new Date('2026-07-07T00:00:00.000Z'), tagsSnapshot: {},
    })).ledger;
    await s3.adminTx.replaceBillingDay({
      cloudProvider: 'alibaba_cloud', cloudAccountUid: '1234567890', billingDate: '2026-07-07',
      lineItems: [makeLine({ billingDate: '2026-07-07', cloudResourceId: 'i-later-1', matchedLedgerId: l3.id })], anomalies: [],
    });
    const list3 = jest.fn(async (_q?: unknown) => []);
    await expect(new BillingSyncService(s3.prisma, { listDailyBillingItems: list3 } as unknown as BillingBssClient, billingConfigService, undefined, undefined, s3.adminTx)
      .syncRange({ startAt: '2026-07-01', endAt: '2026-07-06' })).resolves.toEqual({ syncedDays: 6, importedLineItems: 0, anomalyCount: 0, deferredCount: 0 });
    expect(list3).toHaveBeenCalledTimes(6);
    expect(await s3.prisma.billingLineItem.findMany()).toHaveLength(1);
  });

  it('filters account-level OSS/snapshot aggregates, out-of-window/unmatched lines, and clears stale anomalies', async () => {
    const { prisma, adminTx } = createPrismaStub();
    const { ledger } = await createProvenBillingLedger(prisma, {
      cloudAccountUid: '1234567890', regionId: 'cn-hangzhou', cloudResourceId: 'i-test-1',
      cloudResourceType: 'ecs', billingScope: 'user', ownerUserId: 'user-1', billingStartAt: new Date('2026-07-16T00:00:00.000Z'), tagsSnapshot: {},
    });
    await createProvenBillingLedger(prisma, {
      cloudAccountUid: '1234567890', regionId: 'cn-hangzhou', cloudResourceId: 'i-future-1',
      cloudResourceType: 'ecs', billingScope: 'user', ownerUserId: 'user-1', billingStartAt: new Date('2026-07-17T00:00:00.000Z'), tagsSnapshot: {},
    });
    await adminTx.replaceBillingDay({
      cloudProvider: 'alibaba_cloud', cloudAccountUid: '1234567890', billingDate: '2026-07-16', lineItems: [],
      anomalies: [{
        cloudAccountUid: '1234567890', syncBatchId: 'billing-sync:2026-07-16', sourceFingerprint: 'stale-anom',
        billCycle: '2026-07', billingDate: '2026-07-16', cloudResourceId: 'i-shared-account-1', cloudResourceType: 'ecs',
        pretaxAmount: 1.25, currency: 'CNY', reason: 'stale', rawPayload: {},
      }],
    });

    const service = new BillingSyncService(prisma, {
      listDailyBillingItems: jest.fn(async () => [
        { Region: 'cn-hangzhou', ProductCode: 'ecs', ProductDetail: 'ECS', BillingItem: '配置', InstanceID: 'i-test-1', PretaxAmount: 1.25, Currency: 'CNY' },
        { Region: 'cn-hangzhou', ProductCode: 'ecs', ProductDetail: 'ECS', BillingItem: '配置', InstanceID: 'i-future-1', PretaxAmount: 1.25, Currency: 'CNY' },
        { Region: 'cn-hangzhou', ProductCode: 'ecs', ProductDetail: 'ECS', BillingItem: '配置', InstanceID: 'i-shared-account-1', PretaxAmount: 1.25, Currency: 'CNY' },
        { Region: 'cn-hangzhou', ProductCode: 'snapshot', ProductDetail: '快照', BillingItem: '容量', InstanceID: 'cn-hangzhou', PretaxAmount: 0.88, Currency: 'CNY' },
        { Region: 'cn-hangzhou', ProductCode: 'oss', ProductDetail: 'OSS', BillingItem: '流量', InstanceID: 'cn-hangzhou;standard-zrs', PretaxAmount: 0.42, Currency: 'CNY' },
      ]),
    } as unknown as BillingBssClient, billingConfigService, undefined, undefined, adminTx);

    await expect(service.syncRange({ startAt: '2026-07-16', endAt: '2026-07-16' })).resolves.toEqual({ syncedDays: 1, importedLineItems: 1, anomalyCount: 0, deferredCount: 0 });
    await expect(prisma.billingLineItem.findMany({ where: { billingDate: { gte: '2026-07-16', lte: '2026-07-16' } } })).resolves.toEqual([
      expect.objectContaining({ cloudResourceId: 'i-test-1', cloudResourceType: 'ecs', billingScope: 'user', ownerUserId: 'user-1', matchedLedgerId: ledger.id }),
    ]);
    expect(await prisma.billingAnomaly.findMany()).toEqual([]);
  });

  it('imports next-day bills for short-lived resources released the previous day', async () => {
    const { prisma, adminTx } = createPrismaStub();
    const common = {
      cloudAccountUid: '1234567890', regionId: 'cn-hangzhou', billingScope: 'user' as const, ownerUserId: 'user-1',
      billingStartAt: new Date('2026-07-16T08:14:21.000Z'), releasedAt: new Date('2026-07-16T08:15:33.000Z'),
      tagsSnapshot: { CreatedBy: 'cyber-range-platform', PlatformScope: 'user', PlatformUserId: 'user-1', BillingStartAt: '2026-07-16' },
    };
    const { ledger: ecsLedger } = await createProvenBillingLedger(prisma, { ...common, cloudResourceId: 'i-short-lived-1', cloudResourceType: 'ecs' });
    const { ledger: diskLedger } = await createProvenBillingLedger(prisma, { ...common, cloudResourceId: 'd-short-lived-1', cloudResourceType: 'disk' });

    const service = new BillingSyncService(prisma, {
      listDailyBillingItems: jest.fn(async () => [
        { Region: 'cn-hangzhou', ProductCode: 'ecs', ProductDetail: 'ECS', BillingItem: '配置', InstanceID: 'i-short-lived-1', PretaxAmount: 0.01, Currency: 'CNY' },
        { Region: 'cn-hangzhou', ProductCode: 'ecs', ProductDetail: 'ECS', BillingItem: '系统盘', InstanceID: 'd-short-lived-1', PretaxAmount: 0.02, Currency: 'CNY' },
      ]),
    } as unknown as BillingBssClient, billingConfigService, undefined, undefined, adminTx);

    await expect(service.syncRange({ startAt: '2026-07-17', endAt: '2026-07-17' })).resolves.toEqual({ syncedDays: 1, importedLineItems: 2, anomalyCount: 0, deferredCount: 0 });
    await expect(prisma.billingLineItem.findMany({ where: { billingDate: { gte: '2026-07-17', lte: '2026-07-17' } } })).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ cloudResourceId: 'i-short-lived-1', cloudResourceType: 'ecs', matchedLedgerId: ecsLedger.id }),
      expect.objectContaining({ cloudResourceId: 'd-short-lived-1', cloudResourceType: 'disk', matchedLedgerId: diskLedger.id }),
    ]));
  });

  it('never infers platform creation from tags, shared OSS buckets, or merely collected catalog images', async () => {
    const { prisma, adminTx } = createPrismaStub();
    const cfgWithBucket = {
      getAccountContext: jest.fn().mockResolvedValue({ provider: 'alibaba_cloud', accountUid: '1234567890', accountUidResolved: true, defaultRegion: 'cn-hangzhou', imageImportBucket: 'wzxy-shootingrange' }),
    } as unknown as SystemConfigService;
    const tagSvc = new BillingSyncService(prisma, {
      listDailyBillingItems: jest.fn(async () => [
        { Region: 'cn-hangzhou', ProductCode: 'eip', BillingItem: '公网IP保有费', InstanceID: 'eip-platform-1', PretaxAmount: 0.12, Currency: 'CNY', Tag: 'key:CreatedBy value:cyber-range-platform; key:PlatformScope value:platform' },
        { Region: 'cn-hangzhou', ProductCode: 'snapshot', BillingItem: '快照链容量', InstanceID: 's-platform-1', PretaxAmount: 0.34, Currency: 'CNY', Tag: 'key:CreatedBy value:cyber-range-platform' },
        { Region: 'cn-hangzhou', ProductCode: 'oss', BillingItem: '外网流出流量', InstanceID: 'wzxy-shootingrange;standard', PretaxAmount: 0.56, Currency: 'CNY' },
      ]),
    } as unknown as BillingBssClient, cfgWithBucket, undefined, undefined, adminTx);
    await expect(tagSvc.syncRange({ startAt: '2026-07-16', endAt: '2026-07-16' })).resolves.toMatchObject({ importedLineItems: 0, anomalyCount: 0 });
    expect(await prisma.billingLineItem.findMany()).toEqual([]);
    expect(await prisma.billingLedgerResource.findMany()).toEqual([]);

    // Collected catalog image does not manufacture creation ledger
    jest.useFakeTimers().setSystemTime(new Date('2026-07-16T16:10:00.000Z'));
    await adminTx.upsertImageSnapshots({
      provider: 'alibaba_cloud', accountUid: '1234567890', regionId: 'cn-hangzhou', scope: 'custom',
      snapshots: [{ imageId: 'm-platform-image', sourceImageName: 'Platform image', status: 'Available', isAvailable: true, lastSyncedAt: new Date('2026-07-16T00:00:00.000Z') }],
    });
    const [snapshot] = await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'm-platform-image' } });
    const asset = await collectPlatformImageAssetQuery(prisma, { snapshotId: snapshot!.id, displayName: 'Platform image', ownerUserId: null, visibility: 'platform' });
    const billingDate = billingDayText(asset.createdAt);
    expect(billingDate).toBe('2026-07-17');
    jest.setSystemTime(new Date(asset.createdAt.getTime() + 86_400_000));

    const imgSvc = new BillingSyncService(prisma, {
      listDailyBillingItems: jest.fn(async () => [{ Region: 'cn-hangzhou', ProductCode: 'image', BillingItem: '镜像存储', InstanceID: 'm-platform-image', PretaxAmount: 0.78, Currency: 'CNY' }]),
    } as unknown as BillingBssClient, billingConfigService, undefined, undefined, adminTx);
    await expect(imgSvc.syncRange({ startAt: billingDate, endAt: billingDate })).resolves.toMatchObject({ importedLineItems: 0, anomalyCount: 0 });
    expect(await prisma.billingLineItem.findMany()).toEqual([]);
    expect(await prisma.billingLedgerResource.findMany()).toEqual([]);
  });
});
