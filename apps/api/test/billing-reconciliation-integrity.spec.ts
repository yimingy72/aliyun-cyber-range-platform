import type { BillingLedgerResourceRecord, CloudProvider, CreateBillingLineItemInput, SingleInstanceConfig } from '../src/admin/admin-record.types';
import * as snapshotEvidence from '../src/admin/aliyun-snapshot-ecs-evidence';
import { collectAliyunSnapshotHistory } from '../src/admin/aliyun-snapshot-ecs-evidence';
import { BillingBssClient } from '../src/admin/billing-bss-client';
import { recoverBillingInventories } from '../src/admin/billing-inventory-recovery';
import { syncRangeInstanceBillingLedger } from '../src/admin/billing-ledger-sync';
import { billingAmounts, BillingLifecycleService, contiguousCoveredThrough } from '../src/admin/billing-lifecycle.service';
import * as provenance from '../src/admin/billing-platform-scope';
import { loadPlatformBillingProof, pendingPlatformBillingEvidence } from '../src/admin/billing-platform-scope';
import type { BillingQueryEvidence } from '../src/admin/billing-reconciliation-types';
import { BillingReconciliationService } from '../src/admin/billing-reconciliation.service';
import { BillingSyncService } from '../src/admin/billing-sync.service';
import * as diskCoverage from '../src/admin/billing-system-disk-coverage';
import { BillingService } from '../src/admin/billing.service';
import type { SystemCloudAccountContext, SystemConfigService } from '../src/admin/system-config.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { assertDelegatedApiScopes } from '../src/auth/delegated-api-scopes';
import { createBillingLedgerResourceQuery } from '../src/database/admin-queries';
import { createProvenBillingLedger } from './support/create-billing-fixture';
import { createPrismaStub } from './support/prisma-stub';

const listBillingLineItemsQuery = async (prisma: ReturnType<typeof createPrismaStub>['prisma']) =>
  (await prisma.billingLineItem.findMany()).map((r: any) => ({ ...r, pretaxAmount: Number(r.pretaxAmount) }));

async function seedLineItems(stub: ReturnType<typeof createPrismaStub>, items: CreateBillingLineItemInput[]) {
  for (const item of items) {
    await stub.prisma.billingLineItem.create({
      data: {
        cloudAccountUid: item.cloudAccountUid ?? null, syncBatchId: item.syncBatchId, sourceFingerprint: item.sourceFingerprint,
        billCycle: item.billCycle, billingDate: item.billingDate, productCode: item.productCode, productDetail: item.productDetail ?? null,
        billItem: item.billItem, cloudResourceId: item.cloudResourceId ?? null, cloudResourceType: item.cloudResourceType ?? null,
        pretaxAmount: item.pretaxAmount, currency: item.currency, billingScope: item.billingScope, ownerUserId: item.ownerUserId ?? null,
        matchedLedgerId: item.matchedLedgerId ?? null, rawPayload: item.rawPayload as any,
      },
    });
  }
}

describe('billing-bss-integrity', () => {
  const DAY = '2026-10-01';
  const context = { provider: 'alibaba_cloud', accountUid: '100001', accountUidResolved: true, accessKeyId: 'fixture-key', accessKeySecret: 'fixture-secret' } as SystemCloudAccountContext;
  const config = { getAccountContext: async () => context } as unknown as SystemConfigService;
  const row = { OwnerID: context.accountUid, Region: 'cn-hangzhou', ProductCode: 'ecs', InstanceID: 'i-integrity', BillingDate: DAY, Currency: 'CNY', PretaxAmount: 5 };
  const response = (data: Record<string, unknown>) => ({ ok: true, status: 200, json: async () => ({ Success: true, Code: 'Success', Data: { AccountID: context.accountUid, BillingCycle: '2026-10', ...data } }) }) as Response;
  const originalFetch = global.fetch;

  afterEach(() => { global.fetch = originalFetch; jest.restoreAllMocks(); });

  async function existingDay() {
    const stub = createPrismaStub();
    await createProvenBillingLedger(stub.prisma, { cloudAccountUid: context.accountUid, regionId: 'cn-hangzhou', cloudResourceId: row.InstanceID, cloudResourceType: 'ecs', billingScope: 'platform', billingStartAt: new Date('2026-01-01') });
    global.fetch = jest.fn().mockResolvedValue(response({ Items: [row], TotalCount: 1 }));
    const service = new BillingSyncService(stub.prisma, new BillingBssClient(config), config, undefined, undefined, stub.adminTx);
    await service.syncRange({ startAt: DAY, endAt: DAY });
    return { stub, service, previous: await listBillingLineItemsQuery(stub.prisma) };
  }

  it('diagnoses EIP receipts and alternate network codes without leaking secrets, and retains official zero charges', async () => {
    const stub = createPrismaStub();
    for (const id of ['eip-billed', 'eip-missing']) {
      await createProvenBillingLedger(stub.prisma, { cloudAccountUid: context.accountUid, regionId: 'cn-hangzhou', cloudResourceId: id, cloudResourceType: 'eip', billingScope: 'platform', billingStartAt: new Date('2026-01-01') });
    }
    global.fetch = jest.fn().mockResolvedValue(response({ TotalCount: 2, Items: [
      { ...row, ProductCode: 'eip', InstanceID: 'eip-billed', PretaxAmount: 0, Message: context.accessKeySecret },
      { ...row, ProductCode: 'alternate_network_v2', ProductName: '弹性公网IP', InstanceID: '198.51.100.42', SplitItemID: 'eip-missing', Message: context.accessKeyId },
    ] }));
    const service = new BillingSyncService(stub.prisma, new BillingBssClient(config), config, undefined, undefined, stub.adminTx);
    const log = jest.fn(); (service as any).logger.log = log;
    await service.syncRange({ startAt: DAY, endAt: DAY });
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ event: 'billing_sync_eip_receipts', billingDate: DAY, sourceLineCount: 2 });
    expect(log.mock.calls[0][0]).not.toMatch(/fixture-key|fixture-secret|198\.51\.100\.42|PretaxAmount|Message/);
    expect(await listBillingLineItemsQuery(stub.prisma)).toHaveLength(1);

    // Zero charges & discounted rows preserved without substituting gross prices
    const s2 = createPrismaStub();
    for (const id of ['i-free', 'i-discounted', 'i-paid', 'i-not-billed']) {
      await createProvenBillingLedger(s2.prisma, { cloudAccountUid: context.accountUid, regionId: 'cn-hangzhou', cloudResourceId: id, cloudResourceType: 'ecs', billingScope: 'platform', billingStartAt: new Date('2026-01-01') });
    }
    global.fetch = jest.fn().mockResolvedValue(response({ TotalCount: 3, Items: [
      { ...row, InstanceID: 'i-free', PretaxGrossAmount: '0', PretaxAmount: '0' },
      { ...row, InstanceID: 'i-discounted', PretaxGrossAmount: '10', PretaxAmount: '0' },
      { ...row, InstanceID: 'i-paid', PretaxGrossAmount: '2', PretaxAmount: '0.25' },
    ] }));
    await new BillingSyncService(s2.prisma, new BillingBssClient(config), config, undefined, undefined, s2.adminTx).syncRange({ startAt: DAY, endAt: DAY });
    const saved = await listBillingLineItemsQuery(s2.prisma);
    expect(saved.map(i => i.pretaxAmount).sort()).toEqual([0, 0, 0.25]);
    await expect(new BillingService(s2.prisma).getSummary({ startAt: DAY, endAt: DAY })).resolves.toMatchObject({ totalPretaxAmount: 0.25, resourcesWithoutBillCount: 1 });
    for (const [url] of (global.fetch as jest.Mock).mock.calls) expect(new URL(url).searchParams.get('IsHideZeroCharge')).toBe('false');
  });

  it.each([{ Items: [] }, { Items: [row] }, { Items: [], TotalCount: null }])('retains existing charges on missing/unverified total: %j', async data => {
    const { stub, service, previous } = await existingDay();
    const replace = jest.spyOn(stub.adminTx, 'replaceBillingDay');
    global.fetch = jest.fn().mockResolvedValue(response(data));
    await expect(service.syncRange({ startAt: DAY, endAt: DAY })).rejects.toThrow('inconsistent row count');
    expect(replace).not.toHaveBeenCalled();
    expect(await listBillingLineItemsQuery(stub.prisma)).toEqual(previous);
  });

  it.each([
    { Items: [], TotalCount: 1, NextToken: 'no-progress' },
    { Items: [row], TotalCount: 1, NextToken: 'over-total' },
    { Items: [], TotalCount: 0, NextToken: 'empty-continuation' },
  ])('stops contradictory pagination before another request: %j', async data => {
    const { stub, service, previous } = await existingDay();
    global.fetch = jest.fn().mockResolvedValueOnce(response(data)).mockRejectedValue(new Error('must not request another page'));
    await expect(service.syncRange({ startAt: DAY, endAt: DAY })).rejects.toThrow('pagination token');
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(await listBillingLineItemsQuery(stub.prisma)).toEqual(previous);
  });

  it('handles multi-page corrections, verified empty day, missing final page total, and invalid query dates', async () => {
    const { stub, service, previous } = await existingDay();
    global.fetch = jest.fn().mockResolvedValueOnce(response({ Items: [row], TotalCount: 2, NextToken: 'second' })).mockResolvedValueOnce(response({ Items: [{ ...row, PretaxAmount: 3 }] }));
    await expect(service.syncRange({ startAt: DAY, endAt: DAY })).rejects.toThrow('inconsistent row count');
    expect(await listBillingLineItemsQuery(stub.prisma)).toEqual(previous);

    global.fetch = jest.fn().mockResolvedValueOnce(response({ Items: [row], TotalCount: 2, NextToken: 'second' })).mockResolvedValueOnce(response({ Items: [{ ...row, Item: 'Refund', PretaxAmount: -2 }], TotalCount: 2 }));
    await service.syncRange({ startAt: DAY, endAt: DAY });
    expect((await listBillingLineItemsQuery(stub.prisma)).map(i => i.pretaxAmount).sort()).toEqual([-2, 5]);
    global.fetch = jest.fn().mockResolvedValue(response({ TotalCount: 0 }));
    await service.syncRange({ startAt: DAY, endAt: DAY });
    expect(await listBillingLineItemsQuery(stub.prisma)).toEqual([]);

    global.fetch = jest.fn();
    for (const bad of ['2026-02-30', '2026-2-01', 'not-a-date', '2026-10-01T00:00:00Z']) {
      await expect(new BillingBssClient(config).listDailyBillingItems({ billingDate: bad })).rejects.toThrow('Invalid daily bill query');
    }
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('billing-cloud-isolation', () => {
  const UID = '100001';
  const WINDOW = { startAt: '2026-10-01', endAt: '2026-10-01' };
  const CONTEXT = { provider: 'alibaba_cloud', accountUid: UID, accountUidResolved: true, accessKeyId: 'test-key', accessKeySecret: 'test-secret' } as SystemCloudAccountContext;
  const base = { cloudAccountUid: UID, regionId: 'ap-shanghai', cloudResourceId: 'same-resource-id', cloudResourceType: 'ecs' as const, billingScope: 'platform' as const, billingStartAt: new Date('2026-09-01') };
  const cfg = (ctx: unknown) => ({ getAccountContext: async () => ctx }) as unknown as SystemConfigService;
  const row = { OwnerID: UID, Region: base.regionId, ProductCode: 'ecs', InstanceID: base.cloudResourceId, Currency: 'CNY', PretaxAmount: 1, BillingDate: WINDOW.startAt };
  const originalFetch = global.fetch;

  afterEach(() => { global.fetch = originalFetch; jest.restoreAllMocks(); });

  async function tencentLedger(stub: ReturnType<typeof createPrismaStub>) {
    const provider = 'tencent_cloud' as CloudProvider;
    const instance = await stub.prisma.rangeInstance.create({
      data: { name: 'Tencent source', cloudProvider: provider, resourceSummary: { mode: 'opentofu', executionContext: { provider, cloudAccountUid: UID, cloudAccountContextId: 'Tencent account', regionId: base.regionId, zoneId: 'ap-shanghai-1' }, hostIds: { host: base.cloudResourceId } } },
    });
    const job = await stub.prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'admin' } });
    await syncRangeInstanceBillingLedger({ prisma: stub.prisma, adminTx: stub.adminTx, instance: instance as any, resourceSummary: instance.resourceSummary as any, regionId: base.regionId, cloudAccountUid: UID, sourceProvisionJobId: job.id, billingStartAt: base.billingStartAt });
    const [ledger] = await stub.prisma.billingLedgerResource.findMany({ where: { rangeInstanceId: instance.id } });
    return ledger as unknown as BillingLedgerResourceRecord;
  }

  function item(ledger: BillingLedgerResourceRecord, marker?: unknown): CreateBillingLineItemInput {
    return { cloudAccountUid: UID, syncBatchId: 'history', sourceFingerprint: `history-${ledger.id}`, billCycle: '2026-10', billingDate: WINDOW.startAt, productCode: 'ecs', billItem: 'CPU', cloudResourceId: ledger.cloudResourceId, cloudResourceType: 'ecs', pretaxAmount: 123, currency: 'CNY', billingScope: 'platform', matchedLedgerId: ledger.id, rawPayload: { ...row, ...(marker !== undefined ? { __platformCloudProvider: marker } : {}) } };
  }

  it.each(['tencent_cloud', 'other_cloud', undefined, null])('blocks Aliyun requests & sync writes for foreign provider %s', async provider => {
    global.fetch = jest.fn();
    const client = new BillingBssClient(cfg({ ...CONTEXT, provider }));
    await expect(client.listDailyBillingItems({ billingDate: WINDOW.startAt })).rejects.toThrow('尚未接入');
    await expect(client.listDailySplitBillingItems({ billingDate: WINDOW.startAt, productCode: 'snapshot' }, { ...CONTEXT, provider } as any)).rejects.toThrow('尚未接入');
    expect(global.fetch).not.toHaveBeenCalled();

    const stub = createPrismaStub();
    const { ledger } = await createProvenBillingLedger(stub.prisma, base);
    await seedLineItems(stub, [item(ledger)]);
    const replace = jest.spyOn(stub.adminTx, 'replaceBillingDay');
    await expect(new BillingSyncService(stub.prisma, { listDailyBillingItems: jest.fn() } as any, cfg({ ...CONTEXT, provider }), undefined, undefined, stub.adminTx).syncRange(WINDOW)).rejects.toThrow('尚未接入');
    expect(replace).not.toHaveBeenCalled();
  });

  it('isolates Aliyun vs Tencent ledgers, markers, foreign sources, and pack artifacts even on colliding physical IDs', async () => {
    const stub = createPrismaStub();
    const foreign = await tencentLedger(stub);
    const { ledger } = await createProvenBillingLedger(stub.prisma, base);
    await new BillingSyncService(stub.prisma, { listDailyBillingItems: async () => [row] } as any, cfg(CONTEXT), undefined, undefined, stub.adminTx).syncRange(WINDOW);
    expect(await listBillingLineItemsQuery(stub.prisma)).toEqual([expect.objectContaining({ matchedLedgerId: ledger.id, syncBatchId: `billing-sync:alibaba_cloud:${UID}:${WINDOW.startAt}` })]);

    // Contradictory raw markers & foreign billing sources rejected
    for (const marker of [undefined, 'tencent_cloud', 'other_cloud', null]) {
      const s2 = createPrismaStub();
      const f2 = await tencentLedger(s2);
      await seedLineItems(s2, [item(f2, marker)]);
      expect((await new BillingService(s2.prisma).getSummary(WINDOW)).totalPretaxAmount).toBe(0);
      expect(pendingPlatformBillingEvidence({ line: item(f2, marker).rawPayload!, cloudAccountUid: UID, billingDate: WINDOW.startAt, proof: await loadPlatformBillingProof(s2.prisma) })).toBeNull();
    }

    const s3 = createPrismaStub();
    const l3 = (await createProvenBillingLedger(s3.prisma, base)).ledger;
    const tencentRow = item(l3);
    tencentRow.rawPayload!.__platformBillingSource = 'DescribeBillDetail';
    await seedLineItems(s3, [tencentRow]);
    expect(await new BillingService(s3.prisma).listPlatformItems(WINDOW)).toEqual([]);
    await expect(new BillingSyncService(s3.prisma, { listDailyBillingItems: async () => [tencentRow.rawPayload!] } as any, cfg(CONTEXT), undefined, undefined, s3.adminTx).syncRange(WINDOW)).rejects.toThrow('different cloud provider');

    // Aliyun pack artifact cannot prove Tencent snapshot
    const s4 = createPrismaStub();
    await s4.prisma.packedImageArtifact.create({ data: { cloudAccountContextId: 'Aliyun context', cloudAccountUid: UID, regionId: base.regionId, ownerUserId: 'alice', sourceRangeInstanceId: 'Aliyun range', sourceHostKey: 'host', sourceInstanceId: 'i-source', sourceDiskIds: ['d-source'], imageId: 'm-image', backingSnapshotIds: ['s-snapshot'] } });
    const tSnap = await createBillingLedgerResourceQuery(s4.prisma, { ...base, cloudProvider: 'tencent_cloud' as CloudProvider, cloudResourceId: 's-snapshot', cloudResourceType: 'snapshot', ownerUserId: 'alice', billingScope: 'user', rangeInstanceId: 'Aliyun range' });
    expect((await loadPlatformBillingProof(s4.prisma)).createdLedgerIds.has(tSnap.id)).toBe(false);
  });
});

describe('billing-completeness-audit & lifecycle-v2', () => {
  const day = '2026-10-14';
  const scope = { cloudWorkspaceId: 'complete-billing-audit', provider: 'alibaba_cloud' as const, accountUid: '100001', actorUserId: 'alice', isPlatformManager: true };
  const context: any = { provider: scope.provider, accountUid: scope.accountUid, accountUidResolved: true, cloudAccountContextId: 'test-context', defaultRegion: 'cn-beijing', accessKeyId: 'fixture-key', accessKeySecret: 'fixture-secret' };
  const config: any = { getAccountContext: async () => context };
  const raw = (overrides = {}) => ({ OwnerID: scope.accountUid, BillingDate: day, ProductCode: 'ecs', InstanceID: 'i-audit', Region: 'cn-beijing', Currency: 'CNY', PretaxAmount: 2, ...overrides });
  const response = (items: unknown[], overrides = {}) => new Response(JSON.stringify({ Success: true, Code: 'Success', RequestId: 'official-audit', Data: { AccountID: scope.accountUid, BillingCycle: '2026-10', Items: items, TotalCount: items.length, ...overrides } }));
  const evidence = (): BillingQueryEvidence => ({ requestIds: [], rowCount: 0, pageCount: 0, complete: false });
  const inScope = <T>(work: () => Promise<T>) => runInCloudWorkspace(scope, work);

  beforeEach(() => jest.useFakeTimers().setSystemTime(new Date('2026-10-28T00:00:00Z')));
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  async function fixture() {
    const stub = createPrismaStub();
    await stub.prisma.platformUser.create({ data: { id: 'alice', username: 'Alice', loginUsername: 'alice', role: 'user', passwordHash: 'fixture' } });
    const source = await createProvenBillingLedger(stub.prisma, { cloudAccountUid: scope.accountUid, cloudResourceId: 'i-audit', cloudResourceType: 'ecs', regionId: 'cn-beijing', ownerUserId: 'alice', billingScope: 'user', billingStartAt: new Date(day) });
    const store: any = { units: async () => [], tasks: async () => [], settings: async () => ({ mode: 'resource', generation: 0 }) };
    return { stub, prisma: stub.prisma, source, store, service: new BillingLifecycleService(stub.prisma, store), bss: new BillingBssClient(config) };
  }

  it('retains unsupported products, enforces decimal precision & currency, redacts foreign rows, and keeps exact fractions in API/CSV', async () => inScope(async () => {
    const f = await fixture();
    const sync = new BillingSyncService(f.prisma, f.bss, config, undefined, undefined, f.stub.adminTx);

    // Unsupported product retained in evidence
    const r1 = evidence();
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(response([raw({ ProductCode: 'new_product', PretaxAmount: '3.125' })]));
    const prep = await f.bss.captureQuery(r1, async () => sync.prepareScopedRows({ context, billingDate: day, items: await f.bss.listDailyBillingItems({ billingDate: day, instanceId: 'i-audit' }, context) }));
    expect(prep.issue?.code).toBe('ALLOCATION_PENDING');
    expect(r1.datasets).toMatchObject([{ complete: true, rows: [{ ProductCode: 'new_product', PretaxAmount: '3.125' }] }]);

    // 18-digit decimal accepted, 19-digit rejected
    for (const [literal, supported] of [['0.123456789012345678', true], ['0.1234567890123456789', false]] as const) {
      const rec = evidence();
      const body = JSON.stringify({ Success: true, Code: 'Success', RequestId: 'p', Data: { AccountID: scope.accountUid, BillingCycle: '2026-10', TotalCount: 1, Items: [raw({ PretaxAmount: 'REP' })] } }).replace('"REP"', literal);
      jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(body));
      const q = f.bss.captureQuery(rec, async () => sync.prepareScopedRows({ context, billingDate: day, items: await f.bss.listDailyBillingItems({ billingDate: day, instanceId: 'i-audit' }, context) }));
      if (supported) await expect(q).resolves.toMatchObject({ groups: [{ items: [{ pretaxAmountExact: literal }] }] });
      else await expect(q).rejects.toThrow('precision');
    }

    // Foreign rows/secrets not archived & invalid currency rejected
    const rForeign = evidence();
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(response([raw({ Message: context.accessKeySecret }), raw({ OwnerID: 'foreign-owner', InstanceID: 'i-foreign' })]));
    await f.bss.captureQuery(rForeign, () => f.bss.listDailyBillingItems({ billingDate: day }, context));
    expect(JSON.stringify(rForeign.datasets)).not.toMatch(/fixture-secret|i-foreign|Message/);
    for (const badCur of ['', 'cny', 'bad currency']) {
      await expect(sync.prepareScopedRows({ context, billingDate: day, items: [raw({ Currency: badCur })] })).rejects.toThrow('Currency');
    }

    // Exact decimal arithmetic preserved in list & CSV exports
    for (const [idx, amount] of [99999999999, 1e-18, -2e-18].entries()) {
      await seedLineItems(f.stub, [{ cloudAccountUid: scope.accountUid, syncBatchId: 'fixture', sourceFingerprint: `exact-${idx}`, billCycle: '2026-10', billingDate: day, productCode: 'ecs', billItem: 'fee', cloudResourceId: 'i-audit', cloudResourceType: 'ecs', pretaxAmount: amount, currency: 'CNY', billingScope: 'user', ownerUserId: 'alice', matchedLedgerId: f.source.ledger.id, rawPayload: { OwnerID: scope.accountUid, Region: 'cn-beijing', InstanceID: 'i-audit' } }]);
    }
    const exact = '99999999998.999999999999999999';
    expect((await f.service.list({ startAt: day, endAt: day })).filteredAmounts[0].pretaxAmountExact).toBe(exact);
    expect(await new BillingService(f.prisma).exportUsersCsv({ startAt: day, endAt: day })).toContain(exact);
  }));

  it('tracks upload-bucket pending sources, multi-currency totals, pre-creation render failures, continuous coverage, scopes & targeted queries', async () => inScope(async () => {
    const f = await fixture();
    await f.prisma.imageImportJob.create({
      data: {
        id: 'upload-one', cloudAccountContextId: context.cloudAccountContextId, ownerUserId: 'alice', cloudAccountUid: scope.accountUid, regionId: 'cn-beijing',
        displayName: 'u1', osType: 'linux', architecture: 'x86_64', bootMode: 'BIOS', imageFormat: 'qcow2', systemDiskSize: 40,
        imageImportBucket: 'existing-upload-bucket', objectKey: 'private-object-do-not-display', sourceFileName: 'f', sourceContentType: 'application/octet-stream', sourceSizeBytes: '1', uploadExpiresAt: new Date('2026-10-15T00:00:00Z'),
        status: 'importing', backingSnapshotIds: [], createdAt: new Date(day), uploadCompletedAt: new Date(day + 'T01:00:00Z'), temporaryObjectDeletedAt: new Date('2026-10-16T01:00:00Z'),
      },
    });
    const plat = await f.service.list({ startAt: day, endAt: '2026-10-16', view: 'platform' });
    expect(plat.items[0]).toMatchObject({ kind: 'platform_import', reconciliationStatus: 'source_pending', issueMessage: '上传桶费用归属待核验' });
    expect(JSON.stringify(await f.service.detail(plat.items[0].id, { startAt: day, endAt: '2026-10-16' }))).not.toContain('private-object-do-not-display');
    expect((await runInCloudWorkspace({ ...scope, isPlatformManager: false, actorUserId: 'bob' }, () => f.service.list({ startAt: day, endAt: '2026-10-16', view: 'platform' }))).items).toEqual([]);

    // Pre-creation render failure => billingNotRequired: true, until apply attempted
    const at = new Date(day);
    const rej = await f.prisma.rangeInstance.create({ data: { name: 'rejected image', instanceMode: 'range', cloudProvider: 'alibaba_cloud', ownerUserId: 'alice', status: 'create_failed', createdAt: at } });
    const rejJob = await f.prisma.provisionJob.create({ data: { rangeInstanceId: rej.id, jobType: 'create', triggeredBy: 'alice', status: 'failed', startedAt: at, finishedAt: at } });
    await f.prisma.rangeInstance.update({ where: { id: rej.id }, data: { lastJobId: rejJob.id } });
    await f.prisma.provisionJobStepLog.create({ data: { jobId: rejJob.id, stepName: 'render_template', status: 'failed', message: 'image preflight rejected', startedAt: at, finishedAt: at } });
    await f.prisma.provisionJobStepLog.create({ data: { jobId: rejJob.id, stepName: 'range_resource_inventory', status: 'succeeded', message: JSON.stringify({ version: 1, rangeInstanceId: rej.id, executionContext: { provider: 'alibaba_cloud', cloudAccountContextId: 'context', cloudAccountUid: scope.accountUid, regionId: 'cn-beijing', zoneId: 'cn-beijing-h' }, resources: {} }), startedAt: at, finishedAt: at } });
    const notApp = await f.service.list({ startAt: day, endAt: '2026-10-22', view: 'user', billStatus: 'not_applicable' });
    expect(notApp.items[0]).toMatchObject({ id: `instance:${rej.id}`, billingNotRequired: true, billingStatus: 'not_applicable' });

    // Contiguous coverage & scopes & disk schedule dedup
    expect(contiguousCoveredThrough('2026-10-14', '2026-10-16', [{ billingDate: new Date('2026-10-14'), state: 'issued', category: 'ecs' }, { billingDate: new Date('2026-10-16'), state: 'issued', category: 'ecs' }], ['ecs'])).toBe('2026-10-14');
    expect(() => assertDelegatedApiScopes('GET', '/admin/billing/entries', new Set(['billing:read']))).not.toThrow();
    expect(() => assertDelegatedApiScopes('POST', '/admin/billing/reconcile', new Set(['billing:read']))).toThrow();
    expect(() => assertDelegatedApiScopes('POST', '/admin/billing/reconciliation/mode', new Set(['billing:sync']))).toThrow();

    const ownership = jest.spyOn(diskCoverage, 'systemDiskBillingCoverage').mockResolvedValue({ covered: new Set(), mappingPending: new Set(), parents: new Map() });
    const ledgers = ['d1', 'd2'].map(id => ({ ...f.source.ledger, id, cloudResourceId: `d-${id}`, cloudResourceType: 'disk' as const, tagsSnapshot: { CloudAccountContextId: 'ctx' } }));
    const data = { scope, settings: { mode: 'resource' }, window: f.service.window({ startAt: day, endAt: day }), ledgers, items: [], units: [], tasks: [], entries: [{ id: 'e1', resources: ledgers.map(r => ({ ledgerId: r.id })) }], proof: { packedImages: [], imageImports: [], createdLedgerIds: new Set(ledgers.map(r => r.id)) } };
    const rStore = { ensureUnits: jest.fn(), enqueue: jest.fn(), settings: async () => data.settings };
    const rPrisma = { rangeInstance: { findMany: jest.fn(async () => []) } };
    await new BillingReconciliationService(rStore as any, { load: async () => data } as any, rPrisma as any, {} as any, {} as any, {} as any).schedule({ startAt: day, endAt: day }, false);
    expect(ownership).toHaveBeenCalledTimes(1);
    expect(rStore.enqueue).toHaveBeenCalledTimes(2);
    expect(billingAmounts([{ currency: 'CNY', pretaxAmount: 1.5 }, { currency: 'CNY', pretaxAmount: 0.25 }])).toEqual([{ currency: 'CNY', pretaxAmount: 1.75 }]);
  }));

  it('validates targeted official BSS queries and archived snapshot provenance', async () => {
    const fetcher = jest.spyOn(global, 'fetch').mockResolvedValueOnce(response([{ ProductCode: 'ecs', InstanceID: 'i-original' }]));
    const client = new BillingBssClient(config);
    const ev = evidence();
    await client.captureQuery(ev, () => client.listDailyBillingItems({ billingDate: day, instanceId: 'i-original' }, context));
    expect(new URL(String(fetcher.mock.calls[0][0])).searchParams.get('InstanceID')).toBe('i-original');
    expect(ev.complete).toBe(true);

    jest.spyOn(global, 'fetch').mockResolvedValueOnce(response([{ ProductCode: 'ecs', InstanceID: 'i-foreign' }]));
    await expect(client.listDailyBillingItems({ billingDate: day, instanceId: 'i-original' }, context)).rejects.toThrow('different resource');

    const src = { id: 'l1', cloudProvider: 'alibaba_cloud', cloudWorkspaceId: scope.cloudWorkspaceId, cloudAccountUid: scope.accountUid, cloudResourceId: 'i-original', regionId: 'cn-beijing' } as any;
    const archive = { version: 1 as const, provider: 'alibaba_cloud' as const, cloudWorkspaceId: scope.cloudWorkspaceId, cloudAccountUid: scope.accountUid, regionId: 'cn-beijing', sourceInstanceId: 'i-original', startAt: '2026-01-01T00:00:00Z', endAt: '2026-01-02T15:59:59Z', observedAt: '2026-01-03T16:30:00Z', requestIds: ['req-1'], events: [{ id: 'e1', time: '2026-01-01T00:00:00Z', name: 'CreateImage', type: 'ApiCall', failed: false, requestResourceIds: ['i-original'], responseResourceIds: ['m-owned'], resourceIds: ['i-original', 'm-owned'] }] };
    const creds = { provider: 'alibaba_cloud', accountUid: scope.accountUid, accessKeyId: 'f', accessKeySecret: 'f' };
    const noFetch = jest.fn();
    expect((await collectAliyunSnapshotHistory(creds, { sourceLedger: src, sourceCreatedAt: new Date(archive.startAt), billingDate: '2026-01-02' }, { archivedHistory: archive, now: () => new Date('2026-10-28'), fetch: noFetch }))?.events).toEqual(archive.events);
    expect(noFetch).not.toHaveBeenCalled();
    expect(await collectAliyunSnapshotHistory(creds, { sourceLedger: src, sourceCreatedAt: new Date(archive.startAt), billingDate: '2026-01-02' }, { archivedHistory: { ...archive, cloudAccountUid: 'foreign' }, now: () => new Date('2026-10-28') })).toBeNull();
  });
});

describe('billing-inventory-recovery & ledger-origin-repair', () => {
  const scope = { cloudWorkspaceId: 'billing-failure-recovery', provider: 'alibaba_cloud' as const, accountUid: 'owned-account', actorUserId: 'alice', isPlatformManager: true };
  const inScope = <T>(work: () => Promise<T>) => runInCloudWorkspace(scope, work);
  const ctx = { provider: scope.provider, cloudAccountUid: scope.accountUid, cloudAccountContextId: 'original-context', regionId: 'cn-beijing', zoneId: 'cn-beijing-h' };

  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  async function recoveryFixture() {
    const stub = createPrismaStub();
    const instance = await stub.prisma.rangeInstance.create({ data: { name: 'partial failed creation', cloudProvider: scope.provider, ownerUserId: 'alice', instanceMode: 'range', status: 'create_failed' } });
    const job = await stub.prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'alice', status: 'failed', startedAt: new Date('2026-10-14T01:00:00Z'), finishedAt: new Date('2026-10-14T01:05:00Z') } });
    const payload = { version: 1, cloudProvider: scope.provider, cloudWorkspaceId: scope.cloudWorkspaceId, rangeInstanceId: instance.id, sourceJobId: job.id, ownerUserId: 'alice', executionContext: ctx, resources: [{ type: 'ecs', id: 'i-partial', address: 'module.range.alicloud_instance.hosts["dc"]', providerResourceType: 'alicloud_instance', logicalKey: 'dc' }] };
    const receipt = (override: Record<string, unknown> = {}) => stub.prisma.provisionJobStepLog.create({ data: { jobId: job.id, stepName: 'range_resource_creation_receipt', status: 'succeeded', startedAt: new Date('2026-10-14T01:01:00Z'), finishedAt: new Date('2026-10-14T01:01:00Z'), message: JSON.stringify({ ...payload, ...override }) } });
    return { stub, prisma: stub.prisma, instance, job, payload, receipt };
  }

  it('recovers failed creation receipts, repairs missing account metadata, rejects mismatched receipts, and honors cleanup timestamps', async () => inScope(async () => {
    const f = await recoveryFixture();
    await f.receipt();
    const releasedAt = new Date('2026-10-14T02:00:00Z');
    const row = await createBillingLedgerResourceQuery(f.prisma, { cloudProvider: 'alibaba_cloud', cloudAccountUid: null, regionId: 'cn-beijing', cloudResourceId: 'i-partial', cloudResourceType: 'ecs', billingScope: 'user', ownerUserId: 'alice', rangeInstanceId: f.instance.id, sourceProvisionJobId: null, billingStartAt: f.job.startedAt!, releasedAt, tagsSnapshot: { preserve: true } });
    expect(await recoverBillingInventories(f.prisma, scope)).toBe(1);
    const repaired = (await f.prisma.billingLedgerResource.findMany())[0]!;
    expect(repaired).toMatchObject({ id: row.id, cloudAccountUid: scope.accountUid, sourceProvisionJobId: f.job.id, releasedAt });
    expect((await loadPlatformBillingProof(f.prisma)).createdLedgerIds.has(row.id)).toBe(true);
    expect(await recoverBillingInventories(f.prisma, scope)).toBe(0);

    // Mismatched receipts rejected
    for (const mismatch of ['workspace', 'account', 'owner'] as const) {
      const f2 = await recoveryFixture();
      await f2.receipt(mismatch === 'workspace' ? { cloudWorkspaceId: 'foreign' } : mismatch === 'account' ? { executionContext: { ...ctx, cloudAccountUid: 'foreign' } } : { ownerUserId: 'foreign' });
      expect(await recoverBillingInventories(f2.prisma, scope)).toBe(0);
      expect(await f2.prisma.billingLedgerResource.findMany()).toHaveLength(0);
    }

    // Uses proven failed-create rollback time and does not turn destroyed status into release proof
    const f3 = await recoveryFixture();
    await f3.receipt();
    await f3.prisma.rangeInstance.update({ where: { id: f3.instance.id }, data: { status: 'destroyed' } });
    await recoverBillingInventories(f3.prisma, scope);
    expect((await f3.prisma.billingLedgerResource.findMany())[0]!.releasedAt).toBeNull();
  }));

  it('repairs missing failed single-instance origin from official bills + frozen requests idempotently and rejects contradictory evidence', async () => {
    const UID = 'billing-test-account'; const DAY = '2026-10-09'; const REGION = 'cn-hangzhou'; const ZONE = 'cn-hangzhou-h';
    async function repairFixture() {
      jest.useFakeTimers().setSystemTime(new Date('2026-10-09T06:48:00Z'));
      const stub = createPrismaStub();
      const instances = [], jobs = [], ledgers = [], rows: Record<string, unknown>[] = [];
      for (let i = 1; i <= 2; i++) {
        const instance = await stub.prisma.rangeInstance.create({ data: { name: `tofu-bill-${i}`, instanceMode: 'single', cloudProvider: 'alibaba_cloud', ownerUserId: 'owner', singleInstanceBatchId: 'batch', status: 'destroyed', singleInstanceConfig: { executionBackend: 'opentofu', cloudAccountUid: UID, cloudAccountContextId: 'frozen-context', regionId: REGION, zoneId: ZONE, hostKey: `host-${i}`, opentofuCreateJobId: null } as SingleInstanceConfig } });
        const job = await stub.prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'owner', status: 'failed' } });
        const ledger = await createBillingLedgerResourceQuery(stub.prisma, { cloudProvider: 'alibaba_cloud', cloudAccountUid: UID, regionId: REGION, cloudResourceId: `i-owned-${i}`, cloudResourceType: 'ecs', billingScope: 'user', ownerUserId: 'owner', rangeInstanceId: instance.id, singleInstanceBatchId: 'batch', sourceProvisionJobId: null, billingStartAt: instance.createdAt, releasedAt: new Date('2026-10-09T07:00:00Z') });
        const tags = { CreatedBy: 'cyber-range-platform', PlatformManaged: 'true', PlatformTagVersion: '1', CloudAccountUid: UID, CloudAccountContextId: 'frozen-context', PlatformHostKey: `host-${i}`, RangeInstanceId: instance.id, PlatformCreateJobId: job.id, SingleInstanceBatchId: 'batch', ExecutionBackend: 'opentofu', PlatformResourceType: 'ecs', PlatformScope: 'user', PlatformUserId: 'owner', BillingStartAt: DAY };
        const amounts = i === 1 ? ['0.002963352', '0.0002528', '0.012382578'] : ['0.010663296', '0.044557344', '0.0003256'];
        for (const [c, amount] of amounts.entries()) rows.push({ OwnerID: UID, BillAccountID: UID, BillingDate: DAY, ProductCode: 'ecs', InstanceID: ledger.cloudResourceId, Region: '华东1（杭州）', Zone: ZONE, Currency: 'CNY', PretaxAmount: amount, BillingItem: `component-${c}`, Tag: Object.entries(tags).map(([k, v]) => `key:${k} value:${v}`).join('; ') });
        instances.push(instance); jobs.push(job); ledgers.push(ledger);
      }
      jest.setSystemTime(new Date('2026-10-12T01:00:00Z'));
      const bss = { listDailyBillingItems: jest.fn(async () => rows) } as unknown as BillingBssClient;
      const cfg = { getAccountContext: async () => ({ provider: 'alibaba_cloud', accountUid: UID, accountUidResolved: true, defaultRegion: REGION }) } as unknown as SystemConfigService;
      const service = new BillingSyncService(stub.prisma, bss, cfg, undefined, undefined, stub.adminTx);
      return { stub, prisma: stub.prisma, instances, jobs, ledgers, rows, service, sync: () => service.syncRange({ startAt: DAY, endAt: DAY }) };
    }

    const f = await repairFixture();
    await f.sync();
    const bills = await listBillingLineItemsQuery(f.prisma);
    expect(bills).toHaveLength(6);
    expect(bills.reduce((s, r) => s + r.pretaxAmount, 0)).toBeCloseTo(0.071144970, 12);
    for (const job of f.jobs) {
      expect(await f.prisma.provisionJobStepLog.findMany({ where: { jobId: job.id } })).toHaveLength(1);
    }
    await f.sync();
    for (const job of f.jobs) expect(await f.prisma.provisionJobStepLog.findMany({ where: { jobId: job.id } })).toHaveLength(1);

    // Contradictory zone or concurrent repair race
    const f2 = await repairFixture();
    f2.rows.splice(3); f2.rows[1].Zone = 'cn-beijing-a';
    await f2.sync();
    expect(await listBillingLineItemsQuery(f2.prisma)).toEqual([]);

    const f3 = await repairFixture();
    f3.rows.splice(3);
    const cas = f3.stub.adminTx.repairBillingLedgerOrigin.bind(f3.stub.adminTx);
    jest.spyOn(f3.stub.adminTx, 'repairBillingLedgerOrigin').mockImplementation(async input => {
      await f3.prisma.billingLedgerResource.update({ where: { id: input.expected.id }, data: { sourceProvisionJobId: 'concurrent-birth-job' } });
      return cas(input);
    });
    await f3.sync();
    expect((await f3.prisma.billingLedgerResource.findUnique({ where: { id: f3.ledgers[0].id } }))?.sourceProvisionJobId).toBe('concurrent-birth-job');
    expect(await listBillingLineItemsQuery(f3.prisma)).toEqual([]);

    // Atomic origin failure writes no bills or audit
    const f4 = await repairFixture();
    jest.spyOn(f4.stub.adminTx, 'repairBillingLedgerOrigin').mockRejectedValue(new Error('atomic origin write failed'));
    await expect(f4.sync()).rejects.toThrow('atomic origin write failed');
    expect(await listBillingLineItemsQuery(f4.prisma)).toEqual([]);
    expect(snapshotEvidence.readAliyunSnapshotEcsScope).toBeDefined();
  });
});
