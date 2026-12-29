import { Logger } from '@nestjs/common';
import { BillingBssClient } from '../src/admin/billing-bss-client';
import { releaseRangeInstanceBillingLedger } from '../src/admin/billing-ledger-sync';
import { BillingSyncService } from '../src/admin/billing-sync.service';
import { BillingService } from '../src/admin/billing.service';
import type { SystemConfigService } from '../src/admin/system-config.service';
import { createBillingLedgerResourceQuery, updateBillingLedgerResourceQuery } from '../src/database/admin-queries';
import { listBillingAnomaliesQuery, listBillingLineItemsQuery } from '../src/database/admin-transactions.service';
import { createProvenBillingLedger } from './support/create-billing-fixture';
import { createPrismaStub } from './support/prisma-stub';

const DAY = '2026-10-01';
const CONTEXT = { provider: 'alibaba_cloud', accountUid: '100001', accountUidResolved: true, cloudAccountContextId: 'test-cloud', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h', accessKeyId: 'test-key', accessKeySecret: 'test-secret', imageImportBucket: 'test-bucket' };
const config = { getAccountContext: async () => ({ ...CONTEXT }) } as unknown as SystemConfigService;
const row = (overrides: Record<string, unknown> = {}) => ({ OwnerID: CONTEXT.accountUid, Region: 'cn-hangzhou', ProductCode: 'ecs', CommodityCode: 'ecs', BillingItemCode: 'cpu', BillingItem: 'CPU', InstanceID: 'i-test', PretaxAmount: 10, Currency: 'CNY', Item: 'PayAsYouGoBill', ...overrides });
const response = (payload: unknown, ok = true) => ({ ok, status: ok ? 200 : 503, json: async () => payload }) as Response;
const originalFetch = global.fetch;

async function fixture() {
  const { prisma, adminTx } = createPrismaStub();
  const { ledger } = await createProvenBillingLedger(prisma, { cloudAccountUid: CONTEXT.accountUid, regionId: 'cn-hangzhou', cloudResourceId: 'i-test', cloudResourceType: 'ecs', billingScope: 'platform', billingStartAt: new Date('2026-01-01') });
  const sync = (items: Record<string, unknown>[], ctx = config) => new BillingSyncService(prisma, { listDailyBillingItems: async () => items } as unknown as BillingBssClient, ctx, undefined, undefined, adminTx);
  return { prisma, adminTx, ledger, sync };
}

afterEach(() => { global.fetch = originalFetch; jest.useRealTimers(); jest.restoreAllMocks(); });

describe('billing safety', () => {
  it.each([
    { Success: false, Code: 'Throttling', Message: 'failed' },
    { Success: true, Code: 'Success' },
    { Success: true, Code: 'Success', Data: { AccountID: CONTEXT.accountUid, BillingCycle: DAY.slice(0, 7), Items: [null] } },
  ])('rejects invalid business responses without changing previous bills: %j', async (payload) => {
    const f = await fixture();
    await f.sync([row()]).syncRange({ startAt: DAY, endAt: DAY });
    const previous = await listBillingLineItemsQuery(f.prisma);
    global.fetch = jest.fn().mockResolvedValue(response(payload));
    await expect(new BillingSyncService(f.prisma, new BillingBssClient(config), config, undefined, undefined, f.adminTx).syncRange({ startAt: DAY, endAt: DAY })).rejects.toThrow();
    expect(await listBillingLineItemsQuery(f.prisma)).toEqual(previous);
  });

  it('retains old data for invalid JSON, failed later pages, repeating tokens, and truncated/inconsistent row counts', async () => {
    const f = await fixture();
    await f.sync([row()]).syncRange({ startAt: DAY, endAt: DAY });
    const previous = await listBillingLineItemsQuery(f.prisma);
    const service = new BillingSyncService(f.prisma, new BillingBssClient(config), config, undefined, undefined, f.adminTx);

    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => { throw new Error('bad JSON'); } });
    await expect(service.syncRange({ startAt: DAY, endAt: DAY })).rejects.toThrow('invalid JSON');

    global.fetch = jest.fn()
      .mockResolvedValueOnce(response({ Success: true, Code: 'Success', Data: { AccountID: CONTEXT.accountUid, BillingCycle: DAY.slice(0, 7), Items: [row()], TotalCount: 2, NextToken: 'next' } }))
      .mockRejectedValueOnce(new Error('page failed'));
    await expect(service.syncRange({ startAt: DAY, endAt: DAY })).rejects.toThrow('page failed');

    global.fetch = jest.fn().mockResolvedValue(response({ Success: true, Code: 'Success', Data: { AccountID: CONTEXT.accountUid, BillingCycle: DAY.slice(0, 7), Items: [row()], TotalCount: 3, NextToken: 'same' } }));
    await expect(service.syncRange({ startAt: DAY, endAt: DAY })).rejects.toThrow('pagination token');

    for (const data of [{ Items: [row()], TotalCount: 2 }, { Items: [], TotalCount: -1 }, { Items: [], TotalCount: 0.5 }]) {
      global.fetch = jest.fn().mockResolvedValue(response({ Success: true, Code: 'Success', Data: { AccountID: CONTEXT.accountUid, BillingCycle: DAY.slice(0, 7), ...data } }));
      await expect(service.syncRange({ startAt: DAY, endAt: DAY })).rejects.toThrow();
    }

    global.fetch = jest.fn()
      .mockResolvedValueOnce(response({ Success: true, Code: 'Success', Data: { AccountID: CONTEXT.accountUid, BillingCycle: DAY.slice(0, 7), Items: [row()], TotalCount: 2, NextToken: 'next' } }))
      .mockResolvedValueOnce(response({ Success: true, Code: 'Success', Data: { AccountID: CONTEXT.accountUid, BillingCycle: DAY.slice(0, 7), Items: [row()], TotalCount: 3 } }));
    await expect(service.syncRange({ startAt: DAY, endAt: DAY })).rejects.toThrow('inconsistent row count');
    await expect(f.sync([row({ BillingDate: '2026-09-30' })]).syncRange({ startAt: DAY, endAt: DAY })).rejects.toThrow('different billing date');
    expect(await listBillingLineItemsQuery(f.prisma)).toEqual(previous);
  });

  it.each([' ', '0x10', 'NaN', 'Infinity', '0.0000000000000000001', '100000000000', '-100000000000'])('retains the previous day instead of rounding or coercing BSS amount %s', async (amount) => {
    const f = await fixture();
    await f.sync([row()]).syncRange({ startAt: DAY, endAt: DAY });
    const previous = await listBillingLineItemsQuery(f.prisma);
    await expect(f.sync([row({ PretaxAmount: amount })]).syncRange({ startAt: DAY, endAt: DAY })).rejects.toThrow(/invalid|precision/);
    expect(await listBillingLineItemsQuery(f.prisma)).toEqual(previous);
  });

  it.each([0.1325781504, '-0.1325781504', '1.325781504e-1', '1e-18', 0.30000000000000004, '0.123456789123456789'])('preserves official higher-precision amount %s in rows, summaries and CSV', async (amount) => {
    const f = await fixture();
    await f.sync([row({ PretaxAmount: amount })]).syncRange({ startAt: DAY, endAt: DAY });
    const service = new BillingService(f.prisma);
    expect((await listBillingLineItemsQuery(f.prisma))[0]).toMatchObject({ pretaxAmount: Number(amount), rawPayload: { PretaxAmount: amount } });
    expect((await service.getSummary({ startAt: DAY, endAt: DAY })).totalPretaxAmount).toBe(Number(amount));
    const expectedCsv = amount === '1e-18' ? '0.000000000000000001' : typeof amount === 'string' && !amount.includes('e') ? amount : String(Number(amount));
    expect(await service.exportPlatformCsv({ startAt: DAY, endAt: DAY })).toContain(expectedCsv);
  });

  it('preserves tiny charges across large refunds, deduplicates identical rows, ignores unsupported external amounts, and handles account/cycle verification', async () => {
    const f = await fixture();
    await f.sync([row({ PretaxAmount: 99999999999 }), row({ BillingItem: 'RAM', PretaxAmount: '1e-18' }), row({ Item: 'Refund', PretaxAmount: -99999999999 })]).syncRange({ startAt: DAY, endAt: DAY });
    expect((await new BillingService(f.prisma).getSummary({ startAt: DAY, endAt: DAY })).totalPretaxAmount).toBe(1e-18);

    await f.sync([row({ PretaxAmount: 0.1325781504 }), row({ InstanceID: 'i-external', PretaxAmount: '1e-19' }), row({ ProductCode: 'snapshot', InstanceID: 'cn-hangzhou', PretaxAmount: '99999999999.123456789' })]).syncRange({ startAt: DAY, endAt: DAY });
    expect(await listBillingLineItemsQuery(f.prisma)).toEqual([expect.objectContaining({ cloudResourceId: 'i-test', pretaxAmount: 0.1325781504 })]);
    expect(await listBillingAnomaliesQuery(f.prisma)).toEqual([]);

    // Unverified empty revision rejected; verified empty revision clears day
    const prev = await listBillingLineItemsQuery(f.prisma);
    for (const identity of [{ AccountID: 'different-account', BillingCycle: '2026-10' }, { AccountID: CONTEXT.accountUid, BillingCycle: '2026-09' }, { BillingCycle: '2026-10' }]) {
      global.fetch = jest.fn().mockResolvedValue(response({ Success: true, Code: 'Success', Data: { ...identity, Items: [], TotalCount: 0 } }));
      await expect(new BillingSyncService(f.prisma, new BillingBssClient(config), config, undefined, undefined, f.adminTx).syncRange({ startAt: DAY, endAt: DAY })).rejects.toThrow('account/cycle');
    }
    expect(await listBillingLineItemsQuery(f.prisma)).toEqual(prev);

    global.fetch = jest.fn().mockResolvedValue(response({ Success: true, Code: 'Success', Data: { AccountID: CONTEXT.accountUid, BillingCycle: '2026-10', Items: [], TotalCount: 0 } }));
    await new BillingSyncService(f.prisma, new BillingBssClient(config), config, undefined, undefined, f.adminTx).syncRange({ startAt: DAY, endAt: DAY });
    expect(await listBillingLineItemsQuery(f.prisma)).toEqual([]);

    // Charge/refund/adjustment deduplication
    const lines = [row(), row({ Item: 'Refund', PretaxAmount: -2 }), row({ Item: 'Adjustment', PretaxAmount: 3 }), row({ CommodityCode: 'ecs-special', PretaxAmount: 4 })];
    const svc = f.sync([...lines, lines[0]]);
    expect((await svc.syncRange({ startAt: DAY, endAt: DAY })).importedLineItems).toBe(4);
    expect((await new BillingService(f.prisma).getSummary({ startAt: DAY, endAt: DAY })).totalPretaxAmount).toBe(15);
  });

  it('enforces region/account/tag/currency/date boundaries, retains packed snapshots after release, and catches scheduled failures', async () => {
    const f = await fixture();
    // Conflicting explicit region -> anomaly; foreign account tag -> ignored; unproven collision -> ignored
    await f.sync([row({ Region: 'cn-beijing' })]).syncRange({ startAt: DAY, endAt: DAY });
    expect(await listBillingLineItemsQuery(f.prisma)).toEqual([]);
    expect(await listBillingAnomaliesQuery(f.prisma)).toHaveLength(1);

    await createBillingLedgerResourceQuery(f.prisma, { cloudAccountUid: '100002', regionId: 'cn-hangzhou', cloudResourceId: 'i-collision', cloudResourceType: 'ecs', billingScope: 'platform', billingStartAt: new Date('2026-01-01') });
    await f.sync([row(), row({ InstanceID: 'i-collision', Tag: 'key:CreatedBy value:cyber-range-platform; key:PlatformScope value:platform' }), row({ InstanceID: 'i-wrong-account', Tag: 'key:CreatedBy value:cyber-range-platform; key:CloudAccountUid value:100002' })]).syncRange({ startAt: DAY, endAt: DAY });
    expect(await listBillingLineItemsQuery(f.prisma)).toHaveLength(1);

    // Mixed currencies stay separate
    await f.sync([row({ PretaxAmount: 0.1 }), row({ BillingItem: 'RAM', PretaxAmount: 0.2 }), row({ Currency: 'USD', PretaxAmount: 20 })]).syncRange({ startAt: DAY, endAt: DAY });
    const billing = new BillingService(f.prisma);
    const summary = await billing.getSummary({ startAt: DAY, endAt: DAY });
    expect(summary).toMatchObject({ totalPretaxAmount: null, currency: null, currencyTotals: [{ currency: 'CNY', totalPretaxAmount: 0.3, platformPretaxAmount: 0.3 }, { currency: 'USD', totalPretaxAmount: 20, platformPretaxAmount: 20 }] });
    await expect(billing.getSummary({ startAt: DAY })).rejects.toThrow('同时提供');
    await expect(billing.getSummary({ startAt: '2026-02-30', endAt: DAY })).rejects.toThrow('有效');
    await expect(billing.getSummary({ startAt: DAY, endAt: '2026-09-30' })).rejects.toThrow('晚于');

    // Refunds accepted after release; unfinished dates deferred; Shanghai midnight boundary
    jest.useFakeTimers().setSystemTime(new Date('2026-10-08T04:00:00Z'));
    await updateBillingLedgerResourceQuery(f.prisma, f.ledger.id, { releasedAt: new Date('2026-09-01') });
    await f.sync([row({ Item: 'Refund', PretaxAmount: -2 })]).syncRange({ startAt: DAY, endAt: DAY });
    expect((await listBillingLineItemsQuery(f.prisma))[0].pretaxAmount).toBe(-2);
    expect(await f.sync([]).syncRange({ startAt: '2026-10-08', endAt: '2026-10-09' })).toMatchObject({ syncedDays: 0, deferredCount: 2, deferredDates: ['2026-10-08', '2026-10-09'] });

    // Packed image/snapshot retained after instance release
    const source = await f.prisma.rangeInstance.create({ data: { name: 'packed-source', ownerUserId: 'test-user' } });
    await f.prisma.packedImageArtifact.create({ data: { cloudAccountContextId: 'test-cloud', cloudAccountUid: CONTEXT.accountUid, regionId: 'cn-hangzhou', ownerUserId: 'test-user', sourceRangeInstanceId: source.id, sourceHostKey: 'host', sourceInstanceId: 'i-test', sourceDiskIds: [], imageId: 'm-packed', backingSnapshotIds: ['s-packed'] } });
    for (const [id, type] of [['m-packed', 'image'], ['s-packed', 'snapshot']] as const) {
      await createBillingLedgerResourceQuery(f.prisma, { cloudAccountUid: CONTEXT.accountUid, regionId: 'cn-hangzhou', cloudResourceId: id, cloudResourceType: type, billingScope: 'user', ownerUserId: 'test-user', rangeInstanceId: source.id, billingStartAt: new Date('2026-01-01') });
    }
    await releaseRangeInstanceBillingLedger(f.prisma, source as any, new Date('2026-09-01'));
    expect((await f.prisma.billingLedgerResource.findMany({ where: { rangeInstanceId: source.id } })).every((item: any) => item.releasedAt === null)).toBe(true);

    // Scheduled timer catches error and continues
    const prevEnv = process.env.BILLING_SYNC_INTERVAL_MS;
    process.env.BILLING_SYNC_INTERVAL_MS = '10';
    const sched = f.sync([]);
    const logger = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const spy = jest.spyOn(sched, 'syncRecentDays').mockRejectedValueOnce(new Error('transient')).mockResolvedValue({ syncedDays: 1, importedLineItems: 0, anomalyCount: 0, deferredCount: 0 });
    try {
      sched.onModuleInit();
      await jest.advanceTimersByTimeAsync(20);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(logger).toHaveBeenCalledTimes(1);
    } finally {
      sched.onModuleDestroy();
      if (prevEnv === undefined) delete process.env.BILLING_SYNC_INTERVAL_MS; else process.env.BILLING_SYNC_INTERVAL_MS = prevEnv;
    }
  });
});
