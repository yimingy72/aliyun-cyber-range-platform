import type { BillingLedgerResourceRecord, CloudProvider, CreateBillingLineItemInput, SingleInstanceConfig } from '../src/admin/admin.repository';
import * as snapshotEvidence from '../src/admin/aliyun-snapshot-ecs-evidence';
import { collectAliyunSnapshotHistory } from '../src/admin/aliyun-snapshot-ecs-evidence';
import { BillingBssClient } from '../src/admin/billing-bss-client';
import { recoverBillingInventories } from '../src/admin/billing-inventory-recovery';
import { syncRangeInstanceBillingLedger } from '../src/admin/billing-ledger-sync';
import { billingAmounts, BillingLifecycleService, contiguousCoveredThrough } from '../src/admin/billing-lifecycle.service';
import * as provenance from '../src/admin/billing-platform-scope';
import { isPlatformCreatedLedger, loadPlatformBillingProof, pendingPlatformBillingEvidence } from '../src/admin/billing-platform-scope';
import type { BillingQueryEvidence } from '../src/admin/billing-reconciliation-types';
import { BillingReconciliationService } from '../src/admin/billing-reconciliation.service';
import { BillingSyncService } from '../src/admin/billing-sync.service';
import * as diskCoverage from '../src/admin/billing-system-disk-coverage';
import { BillingService } from '../src/admin/billing.service';
import type { SystemCloudAccountContext, SystemConfigService } from '../src/admin/system-config.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { assertDelegatedApiScopes } from '../src/auth/delegated-api-scopes';
import { createProvenBillingLedger } from './support/create-billing-fixture';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

describe('billing-bss-integrity', () => {
const DAY = '2026-10-01';

const context = { provider: 'alibaba_cloud', accountUid: '100001', accountUidResolved: true,
  accessKeyId: 'fixture-key', accessKeySecret: 'fixture-secret' } as SystemCloudAccountContext;

const config = { getAccountContext: async () => context } as unknown as SystemConfigService;

const row = { OwnerID: context.accountUid, Region: 'cn-hangzhou', ProductCode: 'ecs', InstanceID: 'i-integrity',
  BillingDate: DAY, Currency: 'CNY', PretaxAmount: 5 };

const response = (data: Record<string, unknown>) => ({ ok: true, status: 200, json: async () => ({
  Success: true, Code: 'Success', Data: { AccountID: context.accountUid, BillingCycle: '2026-10', ...data },
}) }) as Response;

const originalFetch = global.fetch;

afterEach(() => { global.fetch = originalFetch; jest.restoreAllMocks(); });

async function existingDay() {
  const repository = createMemoryAdminRepository();
  await createProvenBillingLedger(repository, { cloudAccountUid: context.accountUid, regionId: 'cn-hangzhou',
    cloudResourceId: row.InstanceID, cloudResourceType: 'ecs', billingScope: 'platform', billingStartAt: new Date('2026-01-01') });
  global.fetch = jest.fn().mockResolvedValue(response({ Items: [row], TotalCount: 1 }));
  const service = new BillingSyncService(repository, new BillingBssClient(config), config);
  await service.syncRange({ startAt: DAY, endAt: DAY });
  return { repository, service, previous: await repository.listBillingLineItems() };
}

describe('daily BSS revision completeness', () => {
  it('diagnoses missing EIP receipts without logging raw rows, amounts, credentials or external IDs',async()=>{
    const repository=createMemoryAdminRepository();
    for(const id of ['eip-billed','eip-missing']) await createProvenBillingLedger(repository,{
      cloudAccountUid:context.accountUid,regionId:'cn-hangzhou',cloudResourceId:id,cloudResourceType:'eip',
      billingScope:'platform',billingStartAt:new Date('2026-01-01')});
    global.fetch=jest.fn().mockResolvedValue(response({TotalCount:2,Items:[
      {...row,ProductCode:'eip',InstanceID:'eip-billed',PretaxAmount:0,Message:context.accessKeySecret},
      {...row,ProductCode:'cdt',InstanceID:'unrelated-account-aggregate',PretaxAmount:99,Message:context.accessKeyId},
    ]}));
    const service=new BillingSyncService(repository,new BillingBssClient(config),config);
    const log=jest.fn();(service as any).logger.log=log;
    await service.syncRange({startAt:DAY,endAt:DAY});
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({event:'billing_sync_eip_receipts',billingDate:DAY,
      sourceLineCount:2,products:{eip:1,cdt:1},resources:expect.arrayContaining([
        {resourceId:'eip-billed',exactProducts:{eip:1},relatedLineCount:1,matchedFields:['InstanceID']},
        {resourceId:'eip-missing',exactProducts:{},relatedLineCount:0,matchedFields:[]},
      ])});
    expect(log.mock.calls[0][0]).not.toMatch(/fixture-key|fixture-secret|unrelated-account-aggregate|PretaxAmount|Message/);
    expect(await repository.listBillingLineItems()).toHaveLength(1);
  });
  it('retains safe alternate network product codes and matching field names without adopting an unsupported bill',async()=>{
    const repository=createMemoryAdminRepository();
    await createProvenBillingLedger(repository,{cloudAccountUid:context.accountUid,regionId:'cn-hangzhou',
      cloudResourceId:'eip-original',cloudResourceType:'eip',billingScope:'platform',billingStartAt:new Date('2026-01-01')});
    global.fetch=jest.fn().mockResolvedValue(response({TotalCount:2,Items:[
      {...row,ProductCode:'alternate_network_v2',ProductName:'弹性公网IP',InstanceID:'198.51.100.42',SplitItemID:'eip-original',
        PipCode:'network_public',CommodityCode:'network_commodity',BillingItemCode:'ip_fee'},
      {...row,ProductCode:context.accessKeySecret,ProductName:'弹性公网IP',InstanceID:'external-private'},
    ]}));
    const service=new BillingSyncService(repository,new BillingBssClient(config),config);
    const log=jest.fn();(service as any).logger.log=log;
    await service.syncRange({startAt:DAY,endAt:DAY});
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({products:{alternate_network_v2:1,other:1},
      networkProducts:expect.arrayContaining([expect.objectContaining({ProductCode:'alternate_network_v2',instanceIdShape:'ipv4',count:1})]),
      resources:[expect.objectContaining({resourceId:'eip-original',matchedFields:['SplitItemID']})]});
    expect(log.mock.calls[0][0]).not.toMatch(/fixture-key|fixture-secret|198\.51\.100\.42|external-private/);
    expect(await repository.listBillingLineItems()).toHaveLength(0);
  });
  it('retains official zero charges and fully discounted rows without substituting gross prices or inventing unbilled rows', async () => {
    const repository = createMemoryAdminRepository();
    for (const id of ['i-free', 'i-discounted', 'i-paid', 'i-not-billed']) {
      await createProvenBillingLedger(repository, { cloudAccountUid: context.accountUid, regionId: 'cn-hangzhou',
        cloudResourceId: id, cloudResourceType: 'ecs', billingScope: 'platform', billingStartAt: new Date('2026-01-01') });
    }
    const official = [
      { ...row, InstanceID: 'i-free', PretaxGrossAmount: '0', PretaxAmount: '0' },
      { ...row, InstanceID: 'i-discounted', PretaxGrossAmount: '10', PretaxAmount: '0' },
      { ...row, InstanceID: 'i-paid', PretaxGrossAmount: '2', PretaxAmount: '0.25' },
    ];
    global.fetch = jest.fn().mockResolvedValue(response({ Items: official, TotalCount: 3 }));
    const sync = new BillingSyncService(repository, new BillingBssClient(config), config);
    await expect(sync.syncRange({ startAt: DAY, endAt: DAY })).resolves.toMatchObject({ importedLineItems: 3 });
    await sync.syncRange({ startAt: DAY, endAt: DAY });
    const saved = await repository.listBillingLineItems();
    expect(saved).toHaveLength(3);
    expect(saved.map(item => item.pretaxAmount).sort()).toEqual([0, 0, 0.25]);
    expect(saved.some(item => item.cloudResourceId === 'i-not-billed')).toBe(false);
    const billing = new BillingService(repository);
    await expect(billing.getSummary({ startAt: DAY, endAt: DAY })).resolves.toMatchObject({
      totalPretaxAmount: 0.25, platformPretaxAmount: 0.25, resourcesWithoutBillCount: 1,
    });
    await expect(billing.listPlatformItems({ startAt: DAY, endAt: DAY })).resolves.toHaveLength(3);
    for (const [url] of (global.fetch as jest.Mock).mock.calls) expect(new URL(url).searchParams.get('IsHideZeroCharge')).toBe('false');
  });

  it.each([
    { Items: [] },
    { Items: [row] },
    { Items: [], TotalCount: null },
  ])('retains existing charges when the total is missing or unverified: %j', async data => {
    const { repository, service, previous } = await existingDay();
    const replace = jest.spyOn(repository, 'replaceBillingDay');
    global.fetch = jest.fn().mockResolvedValue(response(data));
    await expect(service.syncRange({ startAt: DAY, endAt: DAY })).rejects.toThrow('inconsistent row count');
    expect(replace).not.toHaveBeenCalled();
    expect(await repository.listBillingLineItems()).toEqual(previous);
  });

  it('requires the same verified total on every page, including the final page', async () => {
    const { repository, service, previous } = await existingDay();
    global.fetch = jest.fn()
      .mockResolvedValueOnce(response({ Items: [row], TotalCount: 2, NextToken: 'second' }))
      .mockResolvedValueOnce(response({ Items: [{ ...row, PretaxAmount: 3 }] }));
    await expect(service.syncRange({ startAt: DAY, endAt: DAY })).rejects.toThrow('inconsistent row count');
    expect(await repository.listBillingLineItems()).toEqual(previous);
  });

  it.each([
    { Items: [], TotalCount: 1, NextToken: 'no-progress' },
    { Items: [row], TotalCount: 1, NextToken: 'over-total' },
    { Items: [], TotalCount: 0, NextToken: 'empty-continuation' },
  ])('stops contradictory pagination before another request and retains the old day: %j', async data => {
    const { repository, service, previous } = await existingDay();
    global.fetch = jest.fn().mockResolvedValueOnce(response(data))
      .mockRejectedValue(new Error('must not request another page'));
    await expect(service.syncRange({ startAt: DAY, endAt: DAY })).rejects.toThrow('pagination token');
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(await repository.listBillingLineItems()).toEqual(previous);
  });

  it('accepts a complete multi-page correction, then an explicitly verified empty day', async () => {
    const { repository, service } = await existingDay();
    global.fetch = jest.fn()
      .mockResolvedValueOnce(response({ Items: [row], TotalCount: 2, NextToken: 'second' }))
      .mockResolvedValueOnce(response({ Items: [{ ...row, Item: 'Refund', PretaxAmount: -2 }], TotalCount: 2 }));
    await service.syncRange({ startAt: DAY, endAt: DAY });
    expect((await repository.listBillingLineItems()).map(item => item.pretaxAmount).sort()).toEqual([-2, 5]);
    const secondUrl = (global.fetch as jest.Mock).mock.calls[1][0];
    expect(new URL(secondUrl).searchParams.get('NextToken')).toBe('second');
    global.fetch = jest.fn().mockResolvedValue(response({ TotalCount: 0 }));
    await service.syncRange({ startAt: DAY, endAt: DAY });
    expect(await repository.listBillingLineItems()).toEqual([]);
  });

  it.each(['2026-02-30', '2026-2-01', 'not-a-date', '2026-10-01T00:00:00Z'])('rejects invalid query date %s before fetching', async billingDate => {
    global.fetch = jest.fn();
    await expect(new BillingBssClient(config).listDailyBillingItems({ billingDate })).rejects.toThrow('Invalid daily bill query');
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
});

describe('billing-cloud-isolation', () => {
const UID = '100001';

const WINDOW = { startAt: '2026-10-01', endAt: '2026-10-01' };

const CONTEXT = { provider: 'alibaba_cloud', accountUid: UID, accountUidResolved: true,
  accessKeyId: 'test-key', accessKeySecret: 'test-secret' } as SystemCloudAccountContext;

const base = { cloudAccountUid: UID, regionId: 'ap-shanghai', cloudResourceId: 'same-resource-id',
  cloudResourceType: 'ecs' as const, billingScope: 'platform' as const, billingStartAt: new Date('2026-09-01') };

const config = (context: unknown) => ({ getAccountContext: async () => context }) as unknown as SystemConfigService;

const row = { OwnerID: UID, Region: base.regionId, ProductCode: 'ecs', InstanceID: base.cloudResourceId,
  Currency: 'CNY', PretaxAmount: 1, BillingDate: WINDOW.startAt };

const originalFetch = global.fetch;

afterEach(() => { global.fetch = originalFetch; jest.restoreAllMocks(); });

async function tencentLedger(repository: ReturnType<typeof createMemoryAdminRepository>) {
  const provider = 'tencent_cloud' as CloudProvider;
  const instance = await repository.createRangeInstance({ name: 'Tencent source', cloudProvider: provider,
    resourceSummary: { mode: 'opentofu', executionContext: { provider, cloudAccountUid: UID, cloudAccountContextId: 'Tencent account', regionId: base.regionId, zoneId: 'ap-shanghai-1' }, hostIds: { host: base.cloudResourceId } } } as Parameters<typeof repository.createRangeInstance>[0]);
  const job = await repository.createProvisionJob({ rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'admin' });
  await syncRangeInstanceBillingLedger({ repository, instance, resourceSummary: instance.resourceSummary,
    regionId: base.regionId, cloudAccountUid: UID, sourceProvisionJobId: job.id, billingStartAt: base.billingStartAt });
  const [ledger] = await repository.listBillingLedgerResources({ rangeInstanceId: instance.id });
  return ledger;
}

function item(ledger: BillingLedgerResourceRecord, marker?: unknown): CreateBillingLineItemInput {
  return { cloudAccountUid: UID, syncBatchId: 'history', sourceFingerprint: `history-${ledger.id}`, billCycle: '2026-10',
    billingDate: WINDOW.startAt, productCode: 'ecs', billItem: 'CPU', cloudResourceId: ledger.cloudResourceId,
    cloudResourceType: 'ecs', pretaxAmount: 123, currency: 'CNY', billingScope: 'platform', matchedLedgerId: ledger.id,
    rawPayload: { ...row, ...(marker !== undefined ? { __platformCloudProvider: marker } : {}) } };
}

describe('billing cloud isolation', () => {
  it.each(['tencent_cloud', 'other_cloud', undefined, null])('blocks Aliyun requests for provider %s before signing', async provider => {
    global.fetch = jest.fn();
    const context = { ...CONTEXT, provider } as unknown as SystemCloudAccountContext;
    const client = new BillingBssClient(config(context));
    await expect(client.listDailyBillingItems({ billingDate: WINDOW.startAt })).rejects.toThrow('尚未接入');
    await expect(client.listDailySplitBillingItems({ billingDate: WINDOW.startAt, productCode: 'snapshot' }, context)).rejects.toThrow('尚未接入');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it.each(['tencent_cloud', 'other_cloud', undefined])('blocks sync writes and retains all historical bills for provider %s', async provider => {
    const repository = createMemoryAdminRepository();
    const { ledger } = await createProvenBillingLedger(repository, base);
    await repository.upsertBillingLineItems([item(ledger)]);
    const previous = await repository.listBillingLineItems();
    const read = jest.spyOn(repository, 'listBillingLedgerResources');
    const replace = jest.spyOn(repository, 'replaceBillingDay');
    const client = { listDailyBillingItems: jest.fn() } as unknown as BillingBssClient;
    await expect(new BillingSyncService(repository, client, config({ ...CONTEXT, provider })).syncRange(WINDOW)).rejects.toThrow('尚未接入');
    expect(read).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(client.listDailyBillingItems).not.toHaveBeenCalled();
    expect(await repository.listBillingLineItems()).toEqual(previous);
  });

  it('requires source instance and frozen execution cloud to agree with the ledger provider', async () => {
    const repository = createMemoryAdminRepository();
    const { ledger, instance } = await createProvenBillingLedger(repository, { ...base, cloudProvider: 'tencent_cloud' as CloudProvider });
    expect((await loadPlatformBillingProof(repository)).createdLedgerIds.has(ledger.id)).toBe(false);
    const list = repository.listRangeInstances.bind(repository);
    jest.spyOn(repository, 'listRangeInstances').mockImplementation(async () => (await list())
      .map(value => value.id === instance.id ? { ...value, cloudProvider: 'tencent_cloud' as CloudProvider } : value));
    await repository.updateRangeInstance(instance.id, {
      resourceSummary: { mode: 'opentofu', executionContext: { provider: 'alibaba_cloud', cloudAccountUid: UID, regionId: base.regionId,
        zoneId: 'ap-shanghai-1', cloudAccountContextId: 'cloud' } } } as Parameters<typeof repository.updateRangeInstance>[1]);
    expect((await loadPlatformBillingProof(repository)).createdLedgerIds.has(ledger.id)).toBe(false);
  });

  it('matches an Aliyun bill only to Aliyun when physical ID, account UID and region collide across clouds', async () => {
    const repository = createMemoryAdminRepository();
    const foreign = await tencentLedger(repository);
    const { ledger } = await createProvenBillingLedger(repository, base);
    expect(isPlatformCreatedLedger(foreign, await loadPlatformBillingProof(repository))).toBe(true);
    const client = { listDailyBillingItems: async () => [row] } as unknown as BillingBssClient;
    await new BillingSyncService(repository, client, config(CONTEXT)).syncRange(WINDOW);
    expect(await repository.listBillingLineItems()).toEqual([expect.objectContaining({ matchedLedgerId: ledger.id,
      syncBatchId: `billing-sync:alibaba_cloud:${UID}:${WINDOW.startAt}`,
      rawPayload: expect.objectContaining({ __platformCloudProvider: 'alibaba_cloud' }) })]);
  });

  it.each([undefined, 'tencent_cloud', 'other_cloud', null])('does not reinterpret a historical foreign line with marker %s as Aliyun fees', async marker => {
    const repository = createMemoryAdminRepository();
    const foreign = await tencentLedger(repository);
    await repository.upsertBillingLineItems([item(foreign, marker)]);
    const service = new BillingService(repository);
    expect((await service.getSummary(WINDOW)).totalPretaxAmount).toBe(0);
    expect(await service.listPlatformItems(WINDOW)).toEqual([]);
    expect(await service.exportPlatformCsv(WINDOW)).not.toContain('123');
    expect(pendingPlatformBillingEvidence({ line: item(foreign, marker).rawPayload!, cloudAccountUid: UID,
      billingDate: WINDOW.startAt, proof: await loadPlatformBillingProof(repository) })).toBeNull();
  });

  it.each(['tencent_cloud', 'other_cloud', null])('ignores contradictory raw cloud markers %s even on a proven Aliyun ledger', async marker => {
    const repository = createMemoryAdminRepository();
    const { ledger } = await createProvenBillingLedger(repository, base);
    await repository.upsertBillingLineItems([item(ledger, marker)]);
    expect((await new BillingService(repository).getSummary(WINDOW)).totalPretaxAmount).toBe(0);
  });

  it('rejects a Tencent billing source even when its provider marker is missing', async () => {
    const repository = createMemoryAdminRepository();
    const { ledger } = await createProvenBillingLedger(repository, base);
    const foreign = item(ledger);
    foreign.rawPayload!.__platformBillingSource = 'DescribeBillDetail';
    await repository.upsertBillingLineItems([foreign]);
    expect(await new BillingService(repository).listPlatformItems(WINDOW)).toEqual([]);
    const client = { listDailyBillingItems: async () => [foreign.rawPayload!] } as unknown as BillingBssClient;
    const replace = jest.spyOn(repository, 'replaceBillingDay');
    await expect(new BillingSyncService(repository, client, config(CONTEXT)).syncRange(WINDOW)).rejects.toThrow('different cloud provider');
    expect(replace).not.toHaveBeenCalled();
  });

  it('cannot use an Aliyun pack artifact to prove or repair a Tencent snapshot with the same physical ID', async () => {
    const repository = createMemoryAdminRepository();
    const artifact = await repository.createPackedImageArtifact({ cloudAccountContextId: 'Aliyun context', cloudAccountUid: UID,
      regionId: base.regionId, ownerUserId: 'alice', sourceRangeInstanceId: 'Aliyun range', sourceHostKey: 'host', sourceInstanceId: 'i-source', sourceDiskIds: ['d-source'] });
    await repository.updatePackedImageArtifact(artifact.id, { imageId: 'm-image', backingSnapshotIds: ['s-snapshot'] });
    const ledger = await repository.createBillingLedgerResource({ ...base, cloudProvider: 'tencent_cloud' as CloudProvider,
      cloudResourceId: 's-snapshot', cloudResourceType: 'snapshot', ownerUserId: 'alice', billingScope: 'user', rangeInstanceId: 'Aliyun range' });
    expect((await loadPlatformBillingProof(repository)).createdLedgerIds.has(ledger.id)).toBe(false);
    const update = jest.spyOn(repository, 'updateBillingLedgerResource');
    await new BillingSyncService(repository, { listDailyBillingItems: async () => [] } as unknown as BillingBssClient, config(CONTEXT)).syncRange(WINDOW);
    expect(update).not.toHaveBeenCalled();
  });
});
});

describe('billing-completeness-audit', () => {
const day = '2026-10-14';

const scope = { cloudWorkspaceId: 'complete-billing-audit', provider: 'alibaba_cloud' as const, accountUid: '100001', actorUserId: 'alice', isPlatformManager: true };

const context: any = { provider: scope.provider, accountUid: scope.accountUid, accountUidResolved: true, cloudAccountContextId: 'test-context',
  defaultRegion: 'cn-beijing', accessKeyId: 'fixture-key', accessKeySecret: 'fixture-secret' };

const config: any = { getAccountContext: async () => context };

const raw = (overrides = {}) => ({ OwnerID: scope.accountUid, BillingDate: day, ProductCode: 'ecs', InstanceID: 'i-audit', Region: 'cn-beijing', Currency: 'CNY', PretaxAmount: 2, ...overrides });

const response = (items: unknown[], overrides = {}) => new Response(JSON.stringify({ Success: true, Code: 'Success', RequestId: 'official-audit',
  Data: { AccountID: scope.accountUid, BillingCycle: '2026-10', Items: items, TotalCount: items.length, ...overrides } }));

const evidence = (): BillingQueryEvidence => ({ requestIds: [], rowCount: 0, pageCount: 0, complete: false });

const inScope = <T>(work: () => Promise<T>) => runInCloudWorkspace(scope, work);

async function fixture() {
  const repository = createMemoryAdminRepository();
  await repository.createPlatformUser({ id: 'alice', username: 'Alice', role: 'user', passwordHash: 'fixture' });
  const source = await createProvenBillingLedger(repository, { cloudAccountUid: scope.accountUid, cloudResourceId: 'i-audit', cloudResourceType: 'ecs', regionId: 'cn-beijing',
    ownerUserId: 'alice', billingScope: 'user', billingStartAt: new Date(day) });
  const store: any = { units: async () => [], tasks: async () => [], settings: async () => ({ mode: 'resource', generation: 0 }) };
  return { repository, source, store, service: new BillingLifecycleService(repository, store), bss: new BillingBssClient(config) };
}

const upload = (id = 'upload-one') => ({ id, cloudProvider: 'alibaba_cloud' as const, cloudWorkspaceId: scope.cloudWorkspaceId,
  cloudAccountContextId: context.cloudAccountContextId, ownerUserId: 'alice', cloudAccountUid: scope.accountUid, regionId: 'cn-beijing',
  imageImportBucket: 'existing-upload-bucket', objectKey: 'private-object-do-not-display', imageId: null, backingSnapshotIds: [],
  cloudImageDeletedAt: null, snapshotCleanupCompletedAt: null, createdAt: new Date(day), uploadCompletedAt: new Date(day + 'T01:00:00Z'),
  temporaryObjectDeletedAt: new Date('2026-10-16T01:00:00Z') });

describe('billing source and displayed totals completeness', () => {
  beforeEach(() => jest.useFakeTimers().setSystemTime(new Date('2026-10-28T00:00:00Z')));
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });
  it('retains returned unsupported product records instead of losing them when allocation is blocked', async () => inScope(async () => {
    const f = await fixture(), receipt = evidence();
    jest.spyOn(global, 'fetch').mockResolvedValue(response([raw({ ProductCode: 'new_product', PretaxAmount: '3.125' })]));
    const sync = new BillingSyncService(f.repository, f.bss, config);
    const result = await f.bss.captureQuery(receipt, async () => sync.prepareScopedRows({ context, billingDate: day,
      items: await f.bss.listDailyBillingItems({ billingDate: day, instanceId: 'i-audit' }, context) }));
    expect(result.issue?.code).toBe('ALLOCATION_PENDING');
    expect(receipt.datasets).toMatchObject([{ complete: true, rows: [{ InstanceID: 'i-audit', ProductCode: 'new_product', PretaxAmount: '3.125' }] }]);
    expect(await f.repository.listBillingLineItems()).toEqual([]);
  }));
  it('keeps unallocated upload-bucket fees as a single source entry with the original upload events', async () => inScope(async () => {
    const f = await fixture();
    jest.spyOn(f.repository, 'listBillingImageImportResources').mockResolvedValue([upload(), upload('upload-two')]);
    const list = await f.service.list({ startAt: day, endAt: '2026-10-16', view: 'platform' });
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ kind: 'platform_import', reconciliationStatus: 'source_pending', resourceCount: 0, amounts: [],
      issueMessage: '上传桶费用归属待核验', sourceImportJobIds: ['upload-one','upload-two'] });
    const detail = await f.service.detail(list.items[0].id, { startAt: day, endAt: '2026-10-16' });
    expect(detail.events.filter(event => event.type === 'image_upload')).toHaveLength(6);
    expect(JSON.stringify(detail)).not.toContain('private-object-do-not-display');
    expect(await f.repository.listBillingLedgerResources()).toHaveLength(1);
  }));
  it('does not treat a whole-period dedicated bucket as another unknown upload source', async () => inScope(async () => {
    const f = await fixture();
    jest.spyOn(f.repository, 'listBillingImageImportResources').mockResolvedValue([upload()]);
    await f.repository.createBillingLedgerResource({ cloudAccountUid: scope.accountUid, regionId: 'cn-beijing', cloudResourceId: 'existing-upload-bucket', cloudResourceType: 'oss_bucket',
      billingScope: 'platform', billingStartAt: new Date('2026-10-14T00:00:00+08:00'), tagsSnapshot: { aliyunOssDedicatedBilling: { version: 1, dedicated: true,
        cloudWorkspaceId: scope.cloudWorkspaceId, cloudAccountUid: scope.accountUid, cloudAccountContextId: context.cloudAccountContextId, bucketName: 'existing-upload-bucket', regionId: 'cn-beijing',
        bucketCreatedAt: '2026-01-01T00:00:00.000Z', verifiedAt: '2026-10-28T00:00:00.000Z', officialRequestId: 'verified-owner', declaredAt: '2026-10-14T00:00:00.000Z',
        declaredByUserId: 'alice', effectiveStartAt: '2026-10-13T16:00:00.000Z', effectiveEndAt: null } } });
    const list = await f.service.list({ startAt: day, endAt: '2026-10-16', view: 'platform' });
    expect(list.items).toHaveLength(1);
    expect(list.items[0].kind).toBe('platform_bucket');
    expect(list.items[0].issueMessage).toBeNull();
  }));
  it('does not expose another upload source through a non-manager billing view', async () => inScope(async () => {
    const f = await fixture();
    jest.spyOn(f.repository, 'listBillingImageImportResources').mockResolvedValue([upload()]);
    const list = await runInCloudWorkspace({ ...scope, isPlatformManager: false }, () => f.service.list({ startAt: day, endAt: '2026-10-16', view: 'platform' }));
    expect(list.items).toEqual([]);
  }));
  it.each([
    { literal: '0.123456789012345678', supported: true },
    { literal: '0.1234567890123456789', supported: false },
  ])('keeps the original monetary literal $literal and enforces ledger precision', async ({ literal, supported }) => inScope(async () => {
    const f = await fixture(), receipt = evidence();
    const body = JSON.stringify({ Success: true, Code: 'Success', RequestId: 'official-precision', Data: { AccountID: scope.accountUid, BillingCycle: '2026-10', TotalCount: 1,
      Items: [raw({ PretaxAmount: 'REPLACE_LITERAL' })] } }).replace('"REPLACE_LITERAL"', literal);
    jest.spyOn(global, 'fetch').mockResolvedValue(new Response(body));
    const sync = new BillingSyncService(f.repository, f.bss, config);
    const query = f.bss.captureQuery(receipt, async () => sync.prepareScopedRows({ context, billingDate: day,
      items: await f.bss.listDailyBillingItems({ billingDate: day, instanceId: 'i-audit' }, context) }));
    if (supported) {
      await expect(query).resolves.toMatchObject({ groups: [{ items: [{
        matchedLedgerId: f.source.ledger.id, pretaxAmountExact: literal, rawPayload: { PretaxAmount: literal },
      }] }] });
    } else {
      await expect(query).rejects.toThrow('precision');
    }
    expect(receipt.complete).toBe(supported);
    expect(receipt.datasets).toMatchObject([{ complete: true, rows: [{ PretaxAmount: literal }] }]);
  }));
  it('retains a validated first page when the next official page fails', async () => inScope(async () => {
    const f = await fixture(), receipt = evidence();
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(response([raw()], { TotalCount: 2, NextToken: 'next-page' })).mockRejectedValueOnce(new Error('network unavailable'));
    await expect(f.bss.captureQuery(receipt, () => f.bss.listDailyBillingItems({ billingDate: day, instanceId: 'i-audit' }, context))).rejects.toThrow();
    expect(receipt.complete).toBe(false);
    expect(receipt.datasets).toMatchObject([{ complete: false, rows: [{ InstanceID: 'i-audit', PretaxAmount: 2 }] }]);
  }));
  it('does not archive foreign account rows or arbitrary secret fields', async () => inScope(async () => {
    const f = await fixture(), receipt = evidence();
    jest.spyOn(global, 'fetch').mockResolvedValue(response([raw({ Message: context.accessKeySecret }), raw({ OwnerID: 'foreign-owner', InstanceID: 'i-foreign' })]));
    await f.bss.captureQuery(receipt, () => f.bss.listDailyBillingItems({ billingDate: day }, context));
    expect(receipt.datasets![0].rows).toHaveLength(1);
    expect(receipt.datasets![0].complete).toBe(false);
    expect(JSON.stringify(receipt.datasets)).not.toMatch(/fixture-secret|i-foreign|Message/);
  }));
  it.each(['', 'cny', 'bad currency'])('rejects an unverified currency %j without assigning CNY', async currency => inScope(async () => {
    const f = await fixture(), sync = new BillingSyncService(f.repository, f.bss, config);
    await expect(sync.prepareScopedRows({ context, billingDate: day, items: [raw({ Currency: currency })] })).rejects.toThrow('Currency');
  }));
  it('represents every booked line, including a real charge for a normally unbilled image', async () => inScope(async () => {
    const f = await fixture();
    const image = await f.repository.createBillingLedgerResource({ cloudAccountUid: scope.accountUid, regionId: 'cn-beijing', cloudResourceId: 'm-paid', cloudResourceType: 'image',
      ownerUserId: 'alice', billingScope: 'user', rangeInstanceId: f.source.instance.id, sourceProvisionJobId: f.source.job.id, billingStartAt: new Date(day) });
    jest.spyOn(provenance, 'loadPlatformBillingProof').mockResolvedValue({ ledgers: [f.source.ledger, image], imageImports: [], packedImages: [], cosBuckets: [],
      createdLedgerIds: new Set([f.source.ledger.id, image.id]), unverifiedSourceLedgerIds: new Set() });
    for (const [id, amount, currency] of [[f.source.ledger.id, 2, 'CNY'], [image.id, 4, 'CNY'], [f.source.ledger.id, -0.25, 'CNY'], [f.source.ledger.id, 1.2, 'USD']] as const) {
      const ledger = id === image.id ? image : f.source.ledger;
      await f.repository.upsertBillingLineItems([{ cloudAccountUid: scope.accountUid, syncBatchId: 'fixture', sourceFingerprint: id + '-' + amount + currency, billCycle: '2026-10', billingDate: day,
        productCode: ledger.cloudResourceType === 'image' ? 'image' : 'ecs', billItem: 'fee', cloudResourceId: ledger.cloudResourceId, cloudResourceType: ledger.cloudResourceType,
        pretaxAmount: amount, currency, billingScope: 'user', ownerUserId: 'alice', matchedLedgerId: id, rawPayload: { OwnerID: scope.accountUid, Region: 'cn-beijing', InstanceID: ledger.cloudResourceId } }]);
    }
    const list = await f.service.list({ startAt: day, endAt: day });
    expect(list.integrity).toEqual({ bookedRows: 4, representedRows: 4, unrepresentedRows: 0 });
    expect(list.filteredAmounts).toEqual([{ currency: 'CNY', pretaxAmount: 1.75 }, { currency: 'USD', pretaxAmount: 1.2 }]);
    expect(billingAmounts(list.items.flatMap(row => row.amounts))).toEqual(list.filteredAmounts);
    expect(list.items[0].resourceCount).toBe(1);
    const platform = await f.service.list({ startAt: day, endAt: day, view: 'platform' });
    expect(platform.filteredAmounts).toEqual([{ currency: 'CNY', pretaxAmount: 4 }]);
  }));
  it('does not count foreign account money even if a historical row has the current workspace ID', async () => inScope(async () => {
    const f = await fixture();
    const other = await createProvenBillingLedger(f.repository, { cloudAccountUid: 'foreign-account', cloudResourceId: 'i-foreign', cloudResourceType: 'ecs',
      regionId: 'cn-beijing', ownerUserId: 'alice', billingScope: 'user', billingStartAt: new Date(day) });
    await f.repository.upsertBillingLineItems([{ cloudAccountUid: 'foreign-account', syncBatchId: 'fixture', sourceFingerprint: 'foreign-booked', billCycle: '2026-10', billingDate: day,
      productCode: 'ecs', billItem: 'fee', cloudResourceId: 'i-foreign', cloudResourceType: 'ecs', pretaxAmount: 99, currency: 'CNY', billingScope: 'user', ownerUserId: 'alice',
      matchedLedgerId: other.ledger.id, rawPayload: { OwnerID: 'foreign-account', Region: 'cn-beijing', InstanceID: 'i-foreign' } }]);
    const list = await f.service.list({ startAt: day, endAt: day });
    expect(list.currencyTotals).toEqual([]);
    expect(list.items.find(row => row.id === 'instance:' + other.instance.id)).toMatchObject({ reconciliationStatus: 'source_pending', amounts: [] });
  }));
  it('keeps an old bill with missing account UID when its exact creation ledger proves the selected account', async () => inScope(async () => {
    const f = await fixture();
    await f.repository.upsertBillingLineItems([{ cloudAccountUid: null, syncBatchId: 'legacy', sourceFingerprint: 'old-account-uid', billCycle: '2026-10', billingDate: day,
      productCode: 'ecs', billItem: 'fee', cloudResourceId: 'i-audit', cloudResourceType: 'ecs', pretaxAmount: 2, currency: 'CNY', billingScope: 'user', ownerUserId: 'alice',
      matchedLedgerId: f.source.ledger.id, rawPayload: { OwnerID: scope.accountUid, Region: 'cn-beijing', InstanceID: 'i-audit' } }]);
    expect((await f.service.list({ startAt: day, endAt: day })).filteredAmounts).toEqual([{ currency: 'CNY', pretaxAmount: 2 }]);
  }));
  it('keeps aggregate fractions in the API and CSV instead of rounding them out', async () => inScope(async () => {
    const f = await fixture();
    for (const [index, amount] of [99999999999, 1e-18, -2e-18].entries()) await f.repository.upsertBillingLineItems([{ cloudAccountUid: scope.accountUid, syncBatchId: 'fixture', sourceFingerprint: 'exact-' + index,
      billCycle: '2026-10', billingDate: day, productCode: 'ecs', billItem: 'fee', cloudResourceId: 'i-audit', cloudResourceType: 'ecs', pretaxAmount: amount, currency: 'CNY',
      billingScope: 'user', ownerUserId: 'alice', matchedLedgerId: f.source.ledger.id, rawPayload: { OwnerID: scope.accountUid, Region: 'cn-beijing', InstanceID: 'i-audit' } }]);
    const list = await f.service.list({ startAt: day, endAt: day });
    const exact = '99999999998.999999999999999999';
    expect(list.items[0].amounts[0].pretaxAmountExact).toBe(exact);
    expect(list.filteredAmounts[0].pretaxAmountExact).toBe(exact);
    expect(await new BillingService(f.repository).exportUsersCsv({ startAt: day, endAt: day })).toContain(exact);
    expect(await new BillingService(f.repository).exportPlatformCsv({ startAt: day, endAt: day })).toContain(exact);
  }));
});
});

describe('billing-inventory-recovery', () => {
const scope = { cloudWorkspaceId: 'billing-failure-recovery', provider: 'alibaba_cloud' as const, accountUid: 'owned-account', actorUserId: 'alice', isPlatformManager: true };

const inScope = <T>(work: () => Promise<T>) => runInCloudWorkspace(scope, work);

const context = { provider: scope.provider, cloudAccountUid: scope.accountUid, cloudAccountContextId: 'original-context', regionId: 'cn-beijing', zoneId: 'cn-beijing-h' };

async function fixture() {
  const repository = createMemoryAdminRepository();
  const instance = await repository.createRangeInstance({ name: 'partial failed creation', cloudProvider: scope.provider, ownerUserId: 'alice', instanceMode: 'range', status: 'create_failed' });
  const source = await repository.createProvisionJob({ rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'alice' });
  const job = (await repository.updateProvisionJob(source.id, { status: 'failed', startedAt: new Date('2026-10-14T01:00:00Z'), finishedAt: new Date('2026-10-14T01:05:00Z') }))!;
  const payload = { version: 1, cloudProvider: scope.provider, cloudWorkspaceId: scope.cloudWorkspaceId, rangeInstanceId: instance.id, sourceJobId: job.id,
    ownerUserId: 'alice', executionContext: context,
    resources: [{ type: 'ecs', id: 'i-partial', address: 'module.range.alicloud_instance.hosts["dc"]', providerResourceType: 'alicloud_instance', logicalKey: 'dc' }] };
  const receipt = (override: Record<string, unknown> = {}) => repository.createProvisionJobStepLog({ jobId: job.id, stepName: 'range_resource_creation_receipt', status: 'succeeded',
    startedAt: new Date('2026-10-14T01:01:00Z'), finishedAt: new Date('2026-10-14T01:01:00Z'), message: JSON.stringify({ ...payload, ...override }) });
  return { repository, instance, job, payload, receipt };
}

describe('failed creation billing inventory recovery', () => {
  it.each([null, 'original'] as const)('repairs verified missing account metadata with source %s without changing release history', async origin => inScope(async () => {
    const f = await fixture(); await f.receipt();
    const releasedAt = new Date('2026-10-14T02:00:00Z');
    const row = await f.repository.createBillingLedgerResource({ cloudProvider: 'alibaba_cloud', cloudAccountUid: null, regionId: 'cn-beijing', cloudResourceId: 'i-partial', cloudResourceType: 'ecs',
      billingScope: 'user', ownerUserId: 'alice', rangeInstanceId: f.instance.id, sourceProvisionJobId: origin ? f.job.id : null, billingStartAt: f.job.startedAt!, releasedAt, tagsSnapshot: { preserve: true } });
    expect(await recoverBillingInventories(f.repository, scope)).toBe(1);
    const repaired = (await f.repository.listBillingLedgerResources())[0];
    expect(repaired).toMatchObject({ id: row.id, cloudAccountUid: scope.accountUid, sourceProvisionJobId: f.job.id, releasedAt,
      tagsSnapshot: { preserve: true, CloudAccountContextId: context.cloudAccountContextId } });
    expect((await loadPlatformBillingProof(f.repository)).createdLedgerIds.has(row.id)).toBe(true);
    expect(await recoverBillingInventories(f.repository, scope)).toBe(0);
    expect((await f.repository.listProvisionJobStepLogs(f.job.id)).filter(step => step.stepName === 'platform_billing_origin_repair')).toHaveLength(1);
  }));
  it('does not move a conflicting existing account or owner into the current bill', async () => inScope(async () => {
    const f = await fixture(); await f.receipt();
    await f.repository.createBillingLedgerResource({ cloudAccountUid: 'foreign', regionId: 'cn-beijing', cloudResourceId: 'i-partial', cloudResourceType: 'ecs',
      billingScope: 'user', ownerUserId: 'other-owner', rangeInstanceId: f.instance.id, billingStartAt: f.job.startedAt! });
    expect(await recoverBillingInventories(f.repository, scope)).toBe(0);
    expect((await f.repository.listBillingLedgerResources())[0]).toMatchObject({ cloudAccountUid: 'foreign', ownerUserId: 'other-owner', sourceProvisionJobId: null });
  }));
  it('recovers an exact surviving resource from its creation receipt even after the active summary is missing', async () => inScope(async () => {
    const f = await fixture(); await f.receipt();
    expect(await recoverBillingInventories(f.repository, scope)).toBe(1);
    const rows = await f.repository.listBillingLedgerResources();
    expect(rows).toMatchObject([{ cloudResourceId: 'i-partial', ownerUserId: 'alice', sourceProvisionJobId: f.job.id, releasedAt: null }]);
    expect((await loadPlatformBillingProof(f.repository)).createdLedgerIds.has(rows[0].id)).toBe(true);
    expect(await recoverBillingInventories(f.repository, scope)).toBe(0);
  }));
  it('uses a proven failed-create rollback time and never reopens an existing released ledger', async () => inScope(async () => {
    const f = await fixture(); await f.receipt();
    const releasedAt = new Date('2026-10-14T01:06:00Z');
    await f.repository.createProvisionJobStepLog({ jobId: f.job.id, stepName: 'confirm_failed_create_cleanup', status: 'succeeded', finishedAt: releasedAt,
      message: JSON.stringify({ version: 1, rangeInstanceId: f.instance.id, provisionJobId: f.job.id, claimStartedAt: f.job.startedAt!.toISOString(),
        cloudAccountContextId: context.cloudAccountContextId, cloudAccountUid: scope.accountUid, regionId: context.regionId }) });
    await recoverBillingInventories(f.repository, scope);
    expect((await f.repository.listBillingLedgerResources())[0].releasedAt).toEqual(releasedAt);
    await f.repository.updateRangeInstance(f.instance.id, { status: 'destroy_failed' });
    await recoverBillingInventories(f.repository, scope);
    expect((await f.repository.listBillingLedgerResources())[0].releasedAt).toEqual(releasedAt);
  }));
  it('does not turn a destroyed display status into a release proof', async () => inScope(async () => {
    const f = await fixture(); await f.receipt();
    await f.repository.updateRangeInstance(f.instance.id, { status: 'destroyed' });
    await recoverBillingInventories(f.repository, scope);
    expect((await f.repository.listBillingLedgerResources())[0].releasedAt).toBeNull();
  }));
  it('retains the resource as unverified when a later claim overwrote the original creation clock', async () => inScope(async () => {
    const f = await fixture(); await f.receipt();
    await f.repository.updateProvisionJob(f.job.id, { startedAt: new Date(Date.now() + 60000) });
    expect(await recoverBillingInventories(f.repository, scope)).toBe(1);
    const row = (await f.repository.listBillingLedgerResources())[0];
    expect(row.sourceProvisionJobId).toBeNull();
    expect(row.tagsSnapshot.OriginalCreationJobId).toBe(f.job.id);
    expect((await loadPlatformBillingProof(f.repository)).createdLedgerIds.has(row.id)).toBe(false);
  }));
  it.each(['succeeded','failed'] as const)('keeps exact cleanup evidence separate from a %s destroy task', async status => inScope(async () => {
    const f = await fixture(); await f.receipt();
    const at = new Date('2026-10-14T02:00:00Z');
    const destroy = await f.repository.createProvisionJob({ rangeInstanceId: f.instance.id, jobType: 'destroy', triggeredBy: 'alice' });
    await f.repository.updateProvisionJob(destroy.id, { status, startedAt: at, finishedAt: at });
    await f.repository.createProvisionJobStepLog({ jobId: destroy.id, stepName: 'range_resource_inventory', status: 'succeeded', startedAt: at, finishedAt: at,
      message: JSON.stringify({ ...f.payload, sourceJobId: destroy.id, resources: { hostIds: { dc: 'i-partial' } } }) });
    await f.repository.createProvisionJobStepLog({ jobId: destroy.id, stepName: 'verify_destroy', status: 'succeeded', startedAt: at, finishedAt: at });
    await recoverBillingInventories(f.repository, scope);
    expect((await f.repository.listBillingLedgerResources())[0].releasedAt).toEqual(status === 'succeeded' ? at : null);
  }));
  it('continues when the provisioner concurrently records the same owned physical resource', async () => inScope(async () => {
    const f = await fixture(); await f.receipt();
    const create = f.repository.createBillingLedgerResource.bind(f.repository);
    jest.spyOn(f.repository, 'createBillingLedgerResource').mockImplementationOnce(async input => {
      await create(input); throw Object.assign(new Error('concurrent insert'), { code: 'P2002' });
    });
    expect(await recoverBillingInventories(f.repository, scope)).toBe(0);
    expect(await f.repository.listBillingLedgerResources()).toHaveLength(1);
  }));
  it.each(['workspace','account','owner'])('rejects a receipt whose %s differs from the frozen source', async mismatch => inScope(async () => {
    const f = await fixture();
    await f.receipt(mismatch === 'workspace' ? { cloudWorkspaceId: 'foreign' } : mismatch === 'account' ? { executionContext: { ...context, cloudAccountUid: 'foreign' } } : { ownerUserId: 'foreign' });
    expect(await recoverBillingInventories(f.repository, scope)).toBe(0);
    expect(await f.repository.listBillingLedgerResources()).toHaveLength(0);
  }));
  it('does not convert an observed update inventory into creation proof or money', async () => inScope(async () => {
    const f = await fixture();
    const update = await f.repository.createProvisionJob({ rangeInstanceId: f.instance.id, jobType: 'update', triggeredBy: 'alice', topologySnapshot: { operation: 'update' } as any });
    await f.repository.updateProvisionJob(update.id, { startedAt: new Date(), status: 'failed' });
    await f.repository.createProvisionJobStepLog({ jobId: update.id, stepName: 'range_resource_inventory', status: 'succeeded',
      message: JSON.stringify({ ...f.payload, sourceJobId: update.id, resources: { hostIds: { dc: 'i-observed' } } }) });
    expect(await recoverBillingInventories(f.repository, scope)).toBe(0);
  }));
});
});

describe('billing-ledger-origin-repair', () => {
const UID = 'billing-test-account';

const DAY = '2026-10-09';

const REGION = 'cn-hangzhou';

const ZONE = 'cn-hangzhou-h';

async function fixture() {
  jest.useFakeTimers().setSystemTime(new Date('2026-10-09T06:48:00Z'));
  const repository = createMemoryAdminRepository();
  const instances = [], jobs = [], ledgers = [], rows: Record<string, unknown>[] = [];
  for (let index = 1; index <= 2; index++) {
    const instance = await repository.createRangeInstance({ name: `tofu-bill-${index}`, instanceMode: 'single', cloudProvider: 'alibaba_cloud',
      ownerUserId: 'owner', singleInstanceBatchId: 'batch', status: 'destroyed', resourceSummary: null,
      singleInstanceConfig: { executionBackend: 'opentofu', cloudAccountUid: UID, cloudAccountContextId: 'frozen-context', regionId: REGION, zoneId: ZONE,
        hostKey: `host-${index}`, opentofuCreateJobId: null } as SingleInstanceConfig });
    const job = await repository.createProvisionJob({ rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'owner' });
    await repository.updateProvisionJob(job.id, { status: 'failed' });
    const ledger = await repository.createBillingLedgerResource({ cloudProvider: 'alibaba_cloud', cloudAccountUid: UID, regionId: REGION,
      cloudResourceId: `i-owned-${index}`, cloudResourceType: 'ecs', billingScope: 'user', ownerUserId: 'owner', rangeInstanceId: instance.id,
      singleInstanceBatchId: 'batch', sourceProvisionJobId: null, billingStartAt: instance.createdAt, releasedAt: new Date('2026-10-09T07:00:00Z') });
    await repository.createBillingLedgerResource({ cloudProvider: 'alibaba_cloud', cloudAccountUid: UID, regionId: REGION,
      cloudResourceId: `d-owned-${index}`, cloudResourceType: 'disk', billingScope: 'user', ownerUserId: 'owner', rangeInstanceId: instance.id,
      singleInstanceBatchId: 'batch', sourceProvisionJobId: null, billingStartAt: instance.createdAt, releasedAt: ledger.releasedAt });
    const tags = { CreatedBy: 'cyber-range-platform', PlatformManaged: 'true', PlatformTagVersion: '1', CloudAccountUid: UID,
      CloudAccountContextId: 'frozen-context', PlatformHostKey: `host-${index}`, RangeInstanceId: instance.id, PlatformCreateJobId: job.id,
      SingleInstanceBatchId: 'batch', ExecutionBackend: 'opentofu', PlatformResourceType: 'ecs', PlatformScope: 'user', PlatformUserId: 'owner', BillingStartAt: DAY };
    const amounts = index === 1 ? ['0.002963352', '0.0002528', '0.012382578'] : ['0.010663296', '0.044557344', '0.0003256'];
    for (const [component, amount] of amounts.entries()) rows.push({ OwnerID: UID, BillAccountID: UID, BillingDate: DAY, ProductCode: 'ecs',
      InstanceID: ledger.cloudResourceId, Region: '华东1（杭州）', Zone: ZONE, Currency: 'CNY', PretaxAmount: amount,
      BillingItem: `component-${component}`, Tag: Object.entries(tags).map(([key, value]) => `key:${key} value:${value}`).join('; ') });
    instances.push(instance); jobs.push(job); ledgers.push(ledger);
  }
  jest.setSystemTime(new Date('2026-10-12T01:00:00Z'));
  const bss = { listDailyBillingItems: jest.fn(async () => rows) } as unknown as BillingBssClient;
  const config = { getAccountContext: async () => ({ provider: 'alibaba_cloud', accountUid: UID, accountUidResolved: true, defaultRegion: REGION }) } as unknown as SystemConfigService;
  const service = new BillingSyncService(repository, bss, config);
  return { repository, instances, jobs, ledgers, rows, service, sync: () => service.syncRange({ startAt: DAY, endAt: DAY }) };
}

afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

it('repairs the two missing original failed sources using official bills plus frozen requests, idempotently without reopening released resources', async () => {
  const f = await fixture();
  expect((await loadPlatformBillingProof(f.repository)).createdLedgerIds.size).toBe(0);
  await f.sync();
  const records = await f.repository.listBillingLedgerResources();
  for (const [index, ledger] of f.ledgers.entries()) {
    const updated = records.find(row => row.id === ledger.id)!;
    expect({ ...updated, updatedAt: ledger.updatedAt }).toEqual({ ...ledger, sourceProvisionJobId: f.jobs[index].id });
  }
  expect(records.filter(row => row.cloudResourceType === 'disk').every(row => row.sourceProvisionJobId === null)).toBe(true);
  const bills = await f.repository.listBillingLineItems();
  expect(bills).toHaveLength(6);
  expect(bills.reduce((sum, row) => sum + row.pretaxAmount, 0)).toBeCloseTo(0.071144970, 12);
  for (const job of f.jobs) {
    const logs = await f.repository.listProvisionJobStepLogs(job.id);
    expect(logs).toHaveLength(1);
    expect(logs[0].stepName).toBe('platform_billing_origin_repair');
    expect(JSON.parse(logs[0].message!)).toMatchObject({ evidence: 'official_bill_existing_physical_ledger_frozen_single_request', sourceProvisionJobId: job.id, cloudAccountUid: UID });
  }
  await f.sync();
  const stableBills = (records: typeof bills) => records.map(({ id, createdAt, updatedAt, ...row }) => row);
  expect(stableBills(await f.repository.listBillingLineItems())).toEqual(stableBills(bills));
  for (const job of f.jobs) expect(await f.repository.listProvisionJobStepLogs(job.id)).toHaveLength(1);
});

it.each(['physical-id', 'zone', 'region', 'context', 'owner', 'batch', 'host', 'source', 'duplicate-tags', 'frozen-source', 'workspace', 'billing-time', 'post-lifecycle'] as const)(
  'does not adopt external or contradictory historical evidence: %s', async kind => {
    const f = await fixture();
    f.rows.splice(3);
    for (const row of f.rows) {
      if (kind === 'physical-id') row.InstanceID = 'i-external';
      if (kind === 'zone') row.Zone = 'cn-beijing-a';
      if (kind === 'region') row.RegionId = 'cn-beijing';
      if (kind === 'context') row.Tag = String(row.Tag).replace('value:frozen-context', 'value:other-context');
      if (kind === 'owner') row.Tag = String(row.Tag).replace('key:PlatformUserId value:owner', 'key:PlatformUserId value:other');
      if (kind === 'batch') row.Tag = String(row.Tag).replace('key:SingleInstanceBatchId value:batch', 'key:SingleInstanceBatchId value:other');
      if (kind === 'host') row.Tag = String(row.Tag).replace('key:PlatformHostKey value:host-1', 'key:PlatformHostKey value:other');
      if (kind === 'source') row.Tag = String(row.Tag).replace(`value:${f.jobs[0].id}`, `value:${f.jobs[1].id}`);
      if (kind === 'duplicate-tags') row.Tag = `key:PlatformCreateJobId value:foreign; ${row.Tag}`;
    }
    if (kind === 'frozen-source') await f.repository.updateRangeInstance(f.instances[0].id, { singleInstanceConfig: { ...f.instances[0].singleInstanceConfig!, opentofuCreateJobId: f.jobs[1].id } });
    if (kind === 'workspace') jest.spyOn(f.repository, 'listProvisionJobs').mockResolvedValue(f.jobs.map(job => ({ ...job, cloudWorkspaceId: 'foreign' })));
    if (kind === 'billing-time') await f.repository.updateBillingLedgerResource(f.ledgers[0].id, { billingStartAt: new Date('2026-10-10') });
    if (kind === 'post-lifecycle') await f.repository.updateBillingLedgerResource(f.ledgers[0].id, { releasedAt: new Date('2026-10-07') });
    const before = await f.repository.listBillingLedgerResources();
    await f.sync();
    expect(await f.repository.listBillingLedgerResources()).toEqual(before);
    expect(await f.repository.listBillingLineItems()).toEqual([]);
    for (const job of f.jobs) expect(await f.repository.listProvisionJobStepLogs(job.id)).toEqual([]);
  });

it('requires every component for a physical resource to corroborate the same source and never fabricates a missing ledger', async () => {
  const f = await fixture(); f.rows.splice(3); f.rows[1].Zone = 'cn-beijing-a';
  f.rows.push({ ...f.rows[0], InstanceID: 'i-external-tagged-like-platform' });
  const before = await f.repository.listBillingLedgerResources();
  await f.sync();
  expect(await f.repository.listBillingLedgerResources()).toEqual(before);
  expect(await f.repository.listBillingLineItems()).toEqual([]);
});

it('keeps a birth source filled by another writer and emits no successful repair audit for the lost race', async () => {
  const f = await fixture(); f.rows.splice(3);
  const cas = f.repository.repairBillingLedgerOrigin.bind(f.repository);
  jest.spyOn(f.repository, 'repairBillingLedgerOrigin').mockImplementation(async input => {
    await f.repository.updateBillingLedgerResource(input.expected.id, { sourceProvisionJobId: 'concurrent-birth-job' });
    return cas(input);
  });
  await f.sync();
  expect((await f.repository.listBillingLedgerResources()).find(row => row.id === f.ledgers[0].id)!.sourceProvisionJobId).toBe('concurrent-birth-job');
  expect(await f.repository.listProvisionJobStepLogs(f.jobs[0].id)).toEqual([]);
  expect(await f.repository.listBillingLineItems()).toEqual([]);
});

it('does not write successful audit or bill rows when the atomic origin write fails', async () => {
  const f = await fixture();
  const before = await f.repository.listBillingLedgerResources();
  jest.spyOn(f.repository, 'repairBillingLedgerOrigin').mockRejectedValue(new Error('atomic origin write failed'));
  await expect(f.sync()).rejects.toThrow('atomic origin write failed');
  expect(await f.repository.listBillingLedgerResources()).toEqual(before);
  for (const job of f.jobs) expect(await f.repository.listProvisionJobStepLogs(job.id)).toEqual([]);
  expect(await f.repository.listBillingLineItems()).toEqual([]);
});

it('refreshes source proof after a competing worker supplies the valid origin so the same sync includes the official fees', async () => {
  const f = await fixture(); f.rows.splice(3);
  const cas = f.repository.repairBillingLedgerOrigin.bind(f.repository);
  jest.spyOn(f.repository, 'repairBillingLedgerOrigin').mockImplementation(async input => {
    await f.repository.updateBillingLedgerResource(input.expected.id, { sourceProvisionJobId: f.jobs[0].id });
    return cas(input);
  });
  await f.sync();
  expect(await f.repository.listBillingLineItems()).toHaveLength(3);
  expect((await f.repository.listBillingLineItems()).reduce((sum, row) => sum + row.pretaxAmount, 0)).toBeCloseTo(0.015598730, 12);
  expect(await f.repository.listProvisionJobStepLogs(f.jobs[0].id)).toEqual([]);
});
});

describe('billing-lifecycle-v2', () => {
const scope = { cloudWorkspaceId: 'billing-lifecycle-unit', provider: 'alibaba_cloud' as const, accountUid: '1234567890', actorUserId: 'alice', isPlatformManager: true };

const inScope = <T>(run: () => Promise<T>) => runInCloudWorkspace(scope, run);

const window = { startAt: '2026-10-14', endAt: '2026-10-22', view: 'user' };

async function fixture() {
    const repository = createMemoryAdminRepository();
    await repository.createPlatformUser({ id: 'alice', username: 'Alice', role: 'user', passwordHash: 'fixture' });
    const source = await createProvenBillingLedger(repository, { cloudAccountUid: scope.accountUid, regionId: 'cn-beijing', cloudResourceId: 'i-original',
        cloudResourceType: 'ecs', billingScope: 'user', ownerUserId: 'alice', billingStartAt: new Date('2026-10-14T00:00:00Z'), releasedAt: new Date('2026-10-22T01:00:00Z') });
    await repository.updateRangeInstance(source.instance.id, { status: 'destroyed', expiresAt: new Date('2026-10-22T01:00:00Z') });
    const units: any[] = [];
    const store = { units: jest.fn(async () => units), tasks: jest.fn(async () => []), settings: jest.fn(async () => ({ mode: 'shadow', generation: 0 })) };
    return { repository, source, units, store, service: new BillingLifecycleService(repository, store as any) };
}

describe('lifecycle billing projections', () => {
    beforeEach(() => jest.useFakeTimers().setSystemTime(new Date('2026-10-14T00:00:00Z')));
    afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });
    it('shows a recovered instance before any official bill exists without inventing zero money', async () => inScope(async () => {
        const f = await fixture();
        jest.setSystemTime(new Date('2026-10-28T00:00:00Z'));
        const list = await f.service.list(window);
        expect(list.items).toHaveLength(1);
        expect(list.items[0]).toMatchObject({ id: 'instance:' + f.source.instance.id, lifecycleStatus: 'released', amounts: [], reconciliationStatus: 'waiting' });
    }));
    it.each(['create_failed','destroy_failed','destroyed'] as const)('keeps actual charges and scheduled resource queries for %s attempts', async status => inScope(async () => {
        const f = await fixture();
        jest.setSystemTime(new Date('2026-10-28T00:00:00Z'));
        await f.repository.updateRangeInstance(f.source.instance.id, { status });
        await f.repository.updateProvisionJob(f.source.job.id, { status: 'failed', startedAt: new Date('2026-10-14T00:00:00Z') });
        await f.repository.upsertBillingLineItems([{ cloudAccountUid: scope.accountUid, syncBatchId: 'fixture', sourceFingerprint: 'failed-cost', billCycle: '2026-10', billingDate: '2026-10-14',
            productCode: 'ecs', billItem: 'CPU', cloudResourceId: 'i-original', cloudResourceType: 'ecs', pretaxAmount: 1.25, currency: 'CNY', billingScope: 'user', ownerUserId: 'alice',
            matchedLedgerId: f.source.ledger.id, rawPayload: { OwnerID: scope.accountUid, Region: 'cn-beijing', InstanceID: 'i-original' } }]);
        expect((await f.service.list(window)).items[0].amounts).toEqual([{ currency: 'CNY', pretaxAmount: 1.25 }]);
        const store = { ...f.store, ensureUnits: jest.fn(), enqueue: jest.fn() };
        const reconciler = new BillingReconciliationService(store as any, f.service, f.repository, {} as any, {} as any, {} as any);
        await reconciler.schedule({ startAt: '2026-10-14', endAt: '2026-10-14' }, false);
        expect(store.enqueue).toHaveBeenCalledWith(expect.objectContaining({ instanceId: 'i-original', targetLedgerIds: [f.source.ledger.id] }), expect.any(Array), false);
    }));
    it('records a failure without inventing zero money when no cloud identity has been recovered', async () => inScope(async () => {
        const f = await fixture();
        jest.setSystemTime(new Date('2026-10-28T00:00:00Z'));
        const failed = await f.repository.createRangeInstance({ name: 'failed before inventory', ownerUserId: 'alice', status: 'create_failed' });
        const row = (await f.service.list({ startAt: '2026-10-28', endAt: '2026-10-28' })).items.find(row => row.id === 'instance:' + failed.id);
        expect(row).toMatchObject({ amounts: [], reconciliationStatus: 'source_pending', billingStatus: 'pending', issueMessage: '计费资源记录待核验' });
        const job = await f.repository.createProvisionJob({ rangeInstanceId: failed.id, jobType: 'create', triggeredBy: 'alice' });
        await f.repository.updateProvisionJob(job.id, { status: 'failed' });
        await f.repository.updateRangeInstance(failed.id, { status: 'destroyed' });
        expect((await f.service.detail('instance:' + failed.id, { startAt: '2026-10-28', endAt: '2026-10-28' }, true)).entry)
            .toMatchObject({ amounts: [], lifecycleStatus: 'released', billingStatus: 'pending', reconciliationStatus: 'source_pending', issueMessage: '计费资源记录待核验' });
    }));
    it.each([false,true])('does not await a bill for a proven pre-creation render failure, later archived=%s', async archived => inScope(async () => {
        const f = await fixture(), at = new Date('2026-10-14T00:00:00Z');
        const instance = await f.repository.createRangeInstance({ name: 'rejected image', instanceMode: 'range', cloudProvider: 'alibaba_cloud', ownerUserId: 'alice', status: archived ? 'destroyed' : 'create_failed' });
        const job = await f.repository.createProvisionJob({ rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'alice' });
        await f.repository.updateProvisionJob(job.id, { status: 'failed', startedAt: at, finishedAt: at });
        await f.repository.updateRangeInstance(instance.id, { lastJobId: job.id });
        await f.repository.createProvisionJobStepLog({ jobId: job.id, stepName: 'render_template', status: 'failed', message: 'image preflight rejected', startedAt: at, finishedAt: at, stdoutExcerpt: null, stderrExcerpt: null });
        await f.repository.createProvisionJobStepLog({ jobId: job.id, stepName: 'range_resource_inventory', status: 'succeeded', message: JSON.stringify({ version: 1, rangeInstanceId: instance.id,
            executionContext: { provider: 'alibaba_cloud', cloudAccountContextId: 'context', cloudAccountUid: scope.accountUid, regionId: 'cn-beijing', zoneId: 'cn-beijing-h' }, resources: {} }), startedAt: at, finishedAt: at, stdoutExcerpt: null, stderrExcerpt: null });
        const result = await f.service.list({ ...window, billStatus: 'not_applicable' });
        expect(result.items).toHaveLength(1);
        expect(result.items[0]).toMatchObject({ id: 'instance:' + instance.id, amounts: [], resourceCount: 0, billingNotRequired: true,
            billingStatus: 'not_applicable', reconciliationStatus: 'current', lifecycleStatus: archived ? 'released' : 'failed' });
        expect(result.billingStatusCounts).toMatchObject({ unissued: 1, not_applicable: 1, pending: 0 });
        expect((await f.service.detail(result.items[0].id, window)).events).toHaveLength(1);
        expect((await f.repository.listBillingLineItems({}))).toHaveLength(0);
        // Once an apply was attempted, empty inventory cannot be treated as proof that nothing was created.
        await f.repository.createProvisionJobStepLog({ jobId: job.id, stepName: 'tofu_apply', status: 'failed', message: 'response lost', startedAt: at, finishedAt: at, stdoutExcerpt: null, stderrExcerpt: null });
        const unknown = await f.service.list({ ...window, billStatus: 'pending' }, true);
        expect(unknown.items.find(row => row.id === result.items[0].id)).toMatchObject({ billingNotRequired: false, amounts: [], reconciliationStatus: 'source_pending' });
        expect(unknown.billingStatusCounts.not_applicable).toBe(0);
    }));
    it('does not hide an existing EIP ledger when the instance later fails image preflight', async () => inScope(async () => {
        const f = await fixture();
        await f.repository.updateRangeInstance(f.source.instance.id, { status: 'create_failed', lastJobId: f.source.job.id });
        await f.repository.createBillingLedgerResource({ cloudAccountUid: scope.accountUid, regionId: 'cn-beijing', cloudResourceType: 'eip', cloudResourceId: 'eip-partial',
            rangeInstanceId: f.source.instance.id, sourceProvisionJobId: f.source.job.id, billingScope: 'user', ownerUserId: 'alice', billingStartAt: new Date('2026-10-14') });
        await f.repository.updateProvisionJob(f.source.job.id, { status: 'failed', startedAt: new Date('2026-10-14'), finishedAt: new Date('2026-10-14') });
        const detail = await f.service.detail('instance:' + f.source.instance.id, window);
        expect(detail.entry).toMatchObject({ billingNotRequired: false, billingStatus: 'unissued', resourceCount: 2, amounts: [] });
        expect(detail.resources.some(row => row.cloudResourceId === 'eip-partial')).toBe(true);
    }));
    it('recognizes an archived single instance rejected by its frozen image constraint, but retains contradictory resource evidence', async () => inScope(async () => {
        const f=await fixture(),at=new Date('2026-10-14');
        const context={provider:'alibaba_cloud',cloudAccountContextId:'context',cloudAccountUid:scope.accountUid,regionId:'cn-beijing',zoneId:'cn-beijing-h'};
        const instance=await f.repository.createRangeInstance({name:'rejected single',instanceMode:'single',ownerUserId:'alice',cloudProvider:'alibaba_cloud',status:'destroyed',singleInstanceBatchId:'batch',
            singleInstanceConfig:{executionBackend:'opentofu',cloudAccountContextId:'context',cloudAccountUid:scope.accountUid,regionId:'cn-beijing',zoneId:'cn-beijing-h',imageId:'m-original',systemDiskSize:40} as any});
        const source=await f.repository.createProvisionJob({rangeInstanceId:instance.id,jobType:'create',triggeredBy:'alice'});
        await f.repository.updateProvisionJob(source.id,{status:'failed',startedAt:at,finishedAt:at});
        const recovery=await f.repository.createProvisionJob({rangeInstanceId:instance.id,jobType:'destroy',triggeredBy:'alice'});
        await f.repository.updateProvisionJob(recovery.id,{status:'succeeded',startedAt:at,finishedAt:at});
        await f.repository.updateRangeInstance(instance.id,{lastJobId:recovery.id});
        await f.repository.createProvisionJobStepLog({jobId:recovery.id,stepName:'single_instance_create_rejection',status:'succeeded',startedAt:at,finishedAt:at,
            message:JSON.stringify({version:1,rangeInstanceId:instance.id,sourceProvisionJobId:source.id,executionContext:context,reason:'InvalidSystemDiskSize.LessThanImageSize',
                imageId:'m-original',requestedSystemDiskSize:40,minimumSystemDiskSize:64,requestId:'image-query-request'}),stdoutExcerpt:null,stderrExcerpt:null});
        const detail=await f.service.detail('instance:'+instance.id,window);
        expect(detail.entry).toMatchObject({billingStatus:'not_applicable',billingNotRequired:true,amounts:[],lifecycleStatus:'released'});
        expect(detail.charges).toEqual([]);expect(detail.events).toHaveLength(2);
        await f.repository.createProvisionJobStepLog({jobId:source.id,stepName:'single_instance_creation_receipt',status:'succeeded',startedAt:at,finishedAt:at,
            message:'receipt could not be recovered',stdoutExcerpt:null,stderrExcerpt:null});
        const unknown=await f.service.detail('instance:'+instance.id,window,true);
        expect(unknown.entry).toMatchObject({billingStatus:'pending',billingNotRequired:false,amounts:[]});
    }));
    it('keeps an owned resource visible when its parent instance link is missing', async () => inScope(async () => {
        const f = await fixture();
        jest.setSystemTime(new Date('2026-10-28T00:00:00Z'));
        const orphan = await f.repository.createBillingLedgerResource({ cloudAccountUid: scope.accountUid, regionId: 'cn-beijing', cloudResourceId: 'eip-orphan',
            cloudResourceType: 'eip', billingScope: 'user', ownerUserId: 'alice', billingStartAt: new Date('2026-10-14') });
        const row = (await f.service.list(window)).items.find(row => row.id === 'resource:' + orphan.id);
        expect(row).toMatchObject({ kind: 'resource', ownerUserId: 'alice', resourceCount: 1, reconciliationStatus: 'source_pending', amounts: [] });
    }));
    it('automatically plans original usage days across months with no page or manual request', async () => inScope(async () => {
        jest.setSystemTime(new Date('2026-07-01T00:00:00Z'));
        const f = await fixture();
        await f.repository.updateBillingLedgerResource(f.source.ledger.id, { billingStartAt: new Date('2026-07-01T00:00:00Z') });
        jest.setSystemTime(new Date('2026-10-28T00:00:00Z'));
        const config = { listExecutionCloudWorkspaces: async () => [{ id: scope.cloudWorkspaceId, provider: scope.provider, accountUid: scope.accountUid, isReadOnly: false }],
            runInWorkspace: async (_: string, work: () => Promise<unknown>) => runInCloudWorkspace(scope, work) };
        const reconciler = new BillingReconciliationService({ ...f.store, hasDueManual: async () => false } as any, f.service, f.repository, config as any, {} as any, {} as any);
        const schedule = jest.spyOn(reconciler, 'schedule').mockResolvedValue({ accepted: true, scheduledTasks: 1, mode: 'resource', note: '' });
        jest.spyOn(reconciler, 'processOne').mockResolvedValue(true);
        await reconciler.tick();
        expect(schedule).toHaveBeenCalledWith({ startAt: '2026-07-01', endAt: '2026-10-27' }, false);
    }));
    it('keeps post-release refunds attached to the original instance', async () => inScope(async () => {
        const f = await fixture();
        jest.setSystemTime(new Date('2026-10-28T00:00:00Z'));
        await f.repository.upsertBillingLineItems([{ cloudAccountUid: scope.accountUid, syncBatchId: 'fixture', sourceFingerprint: 'late-refund', billCycle: '2026-10', billingDate: '2026-10-25',
            productCode: 'ecs', billItem: 'refund', cloudResourceId: 'i-original', cloudResourceType: 'ecs', pretaxAmount: -0.25, currency: 'CNY', billingScope: 'user', ownerUserId: 'alice',
            matchedLedgerId: f.source.ledger.id, rawPayload: { OwnerID: scope.accountUid, Region: 'cn-beijing', InstanceID: 'i-original', Item: 'Refund' } }]);
        const rows = (await f.service.list({ startAt: '2026-10-24', endAt: '2026-10-27' })).items;
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ id: 'instance:' + f.source.instance.id, amounts: [{ currency: 'CNY', pretaxAmount: -0.25 }] });
    }));
    it('retains an official zero row and records expiry changes as events in the original entry', async () => inScope(async () => {
        const f = await fixture();
        jest.setSystemTime(new Date('2026-10-28T00:00:00Z'));
        await f.repository.upsertBillingLineItems([{ cloudAccountUid: scope.accountUid, syncBatchId: 'fixture', sourceFingerprint: 'official-zero', billCycle: '2026-10', billingDate: '2026-10-14',
                productCode: 'ecs', billItem: 'CPU', cloudResourceId: 'i-original', cloudResourceType: 'ecs', pretaxAmount: 0, currency: 'CNY', billingScope: 'user', ownerUserId: 'alice',
                matchedLedgerId: f.source.ledger.id, rawPayload: { OwnerID: scope.accountUid, Region: 'cn-beijing', InstanceID: 'i-original' } }]);
        const job = await f.repository.createProvisionJob({ rangeInstanceId: f.source.instance.id, jobType: 'change_expiry', triggeredBy: 'alice', topologySnapshot: {
                draftRevision: 0, topologyGraph: {}, topologySpec: {}, scenarioTemplateSpec: {}, compiledProvisionSpec: {}, compiledSpec: {}, templateModulePath: '',
                expiryPlan: { expiresAt: '2026-10-21T01:00:00Z', requestedExpiresAt: '2026-10-22T01:00:00Z', effectiveExpiresAt: '2026-10-21T01:00:00Z' } as any
            } });
        await f.repository.updateProvisionJob(job.id, { status: 'succeeded', finishedAt: new Date() });
        const list = await f.service.list(window);
        expect(list.items).toHaveLength(1);
        expect(list.items[0].amounts).toEqual([{ currency: 'CNY', pretaxAmount: 0 }]);
        expect((await f.service.detail(list.items[0].id, window)).events).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'change_expiry', title: '修改回收时间' })]));
    }));
    it('does not use the latest bill date as continuous coverage', () => {
        const units = [{ billingDate: new Date('2026-10-14'), state: 'issued', category: 'ecs' }, { billingDate: new Date('2026-10-16'), state: 'issued', category: 'ecs' }];
        expect(contiguousCoveredThrough('2026-10-14', '2026-10-16', units, ['ecs'])).toBe('2026-10-14');
        expect(contiguousCoveredThrough('2026-10-14', '2026-10-14', [{ ...units[0], category: 'eip_configuration' }], ['eip_configuration', 'network_usage'])).toBeNull();
    });
    it('plans every disk while reading its daily ownership inventory only once', async () => inScope(async () => {
        const f = await fixture();
        jest.setSystemTime(new Date('2026-10-28T00:00:00Z'));
        const ledgers = ['disk-one', 'disk-two'].map(id => ({ ...f.source.ledger, id, cloudResourceId: 'd-' + id, cloudResourceType: 'disk' as const,
            tagsSnapshot: { CloudAccountContextId: 'fixture-context' } }));
        const plannedWindow = f.service.window({ startAt: '2026-10-14', endAt: '2026-10-14' });
        const data = { scope, settings: { mode: 'resource' }, window: plannedWindow, ledgers, items: [], units: [], tasks: [],
            entries: [{ id: 'fixture-entry', resources: ledgers.map(row => ({ ledgerId: row.id })) }],
            proof: { packedImages: [], imageImports: [], createdLedgerIds: new Set(ledgers.map(row => row.id)) } };
        const ownership = jest.spyOn(diskCoverage, 'systemDiskBillingCoverage').mockResolvedValue({ covered: new Set(), mappingPending: new Set(), parents: new Map() });
        const repository = { listRangeInstances: jest.fn(async () => []) };
        const store = { ensureUnits: jest.fn(), enqueue: jest.fn(), settings: async () => data.settings };
        const reconciler = new BillingReconciliationService(store as any, { load: async () => data } as any, repository as any, {} as any, {} as any, {} as any);
        await reconciler.schedule({ startAt: '2026-10-14', endAt: '2026-10-14' }, false);
        expect(ownership).toHaveBeenCalledTimes(1);
        expect(repository.listRangeInstances).toHaveBeenCalledTimes(1);
        expect(store.ensureUnits).toHaveBeenCalledTimes(2);
        expect(store.enqueue).toHaveBeenCalledTimes(2);
    }));
    it('keeps foreign users and workspaces out of ledger-first entries', async () => inScope(async () => {
        const f = await fixture();
        jest.setSystemTime(new Date('2026-10-28T00:00:00Z'));
        const rows = await runInCloudWorkspace({ ...scope, isPlatformManager: false, actorUserId: 'bob' }, () => f.service.list(window));
        expect(rows.items).toEqual([]);
        expect(rows.currencyTotals).toEqual([]);
    }));
    it('requires billing control scopes for scheduling and settings scope for cutover', () => {
        expect(() => assertDelegatedApiScopes('GET', '/admin/billing/entries', new Set(['billing:read']))).not.toThrow();
        expect(() => assertDelegatedApiScopes('POST', '/admin/billing/reconcile', new Set(['billing:read']))).toThrow();
        expect(() => assertDelegatedApiScopes('POST', '/admin/billing/reconciliation/mode', new Set(['billing:sync']))).toThrow();
    });
    it('attaches source-ECS snapshot fees once even when the original ECS is older than the billing start', async () => inScope(async () => {
        const f = await fixture();
        jest.setSystemTime(new Date('2026-10-28T00:00:00Z'));
        const snapshot = await f.repository.createBillingLedgerResource({ cloudAccountUid: scope.accountUid, regionId: 'cn-beijing', cloudResourceId: 's-new',
            cloudResourceType: 'snapshot', billingScope: 'user', ownerUserId: 'alice', rangeInstanceId: f.source.instance.id, sourceProvisionJobId: f.source.job.id,
            billingStartAt: new Date('2026-10-21T00:00:00Z') });
        jest.spyOn(provenance, 'loadPlatformBillingProof').mockResolvedValue({ ledgers: [f.source.ledger, snapshot], imageImports: [], packedImages: [], cosBuckets: [],
            createdLedgerIds: new Set([f.source.ledger.id, snapshot.id]), unverifiedSourceLedgerIds: new Set() });
        jest.spyOn(snapshotEvidence, 'readAliyunSnapshotEcsScope').mockReturnValue({ sourceLedgerId: f.source.ledger.id, sourceInstanceId: 'i-original',
            snapshotLedgerIds: [snapshot.id], snapshotIds: ['s-new'], artifactIds: ['artifact'], regionId: 'cn-beijing' } as any);
        const saved = process.env.PLATFORM_BILLING_STARTED_AT;
        process.env.PLATFORM_BILLING_STARTED_AT = '2026-10-15T00:00:00.000Z';
        try {
            await f.repository.upsertBillingLineItems([{ cloudAccountUid: scope.accountUid, syncBatchId: 'billing-current:2026-10-15T00:00:00.000Z:fixture',
                    sourceFingerprint: 'parent-snapshot-fee', billCycle: '2026-10', billingDate: '2026-10-22', productCode: 'snapshot', billItem: 'snapshot',
                    cloudResourceId: 'i-original', cloudResourceType: 'ecs', pretaxAmount: 2, currency: 'CNY', billingScope: 'user', ownerUserId: 'alice',
                    matchedLedgerId: f.source.ledger.id, rawPayload: { OwnerID: scope.accountUid, Region: 'cn-beijing', InstanceID: 'i-original' } }]);
            const list = await f.service.list({ ...window, view: 'platform' });
            expect(list.currencyTotals[0].pretaxAmount).toBe(2);
            expect(list.items[0].amounts).toEqual([{ currency: 'CNY', pretaxAmount: 2 }]);
            expect((await f.service.detail(list.items[0].id, window)).resources[0].amounts).toEqual([]);
        }
        finally {
            if (saved === undefined)
                delete process.env.PLATFORM_BILLING_STARTED_AT;
            else
                process.env.PLATFORM_BILLING_STARTED_AT = saved;
        }
    }));
});

describe('targeted official queries', () => {
    afterEach(() => jest.restoreAllMocks());
    const context = { provider: 'alibaba_cloud', accountUid: scope.accountUid, accountUidResolved: true, accessKeyId: 'fixture-key', accessKeySecret: 'fixture-secret' };
    const response = (rows: any[]) => new Response(JSON.stringify({ RequestId: 'official-request', Success: true, Code: 'Success',
        Data: { AccountID: scope.accountUid, BillingCycle: '2026-10', TotalCount: rows.length, Items: rows } }), { status: 200 });
    it('uses the resource ID, includes zero fees and captures complete official receipts', async () => {
        const fetcher = jest.spyOn(global, 'fetch').mockResolvedValue(response([{ ProductCode: 'ecs', InstanceID: 'i-original' }]));
        const client = new BillingBssClient({ getAccountContext: async () => context } as any), evidence = { requestIds: [] as string[], pageCount: 0, rowCount: 0, complete: false };
        await client.captureQuery(evidence, () => client.listDailyBillingItems({ billingDate: '2026-10-14', instanceId: 'i-original' }, context as any));
        const args = new URL(String(fetcher.mock.calls[0][0])).searchParams;
        expect(args.get('InstanceID')).toBe('i-original');
        expect(args.get('IsHideZeroCharge')).toBe('false');
        expect(evidence).toMatchObject({ requestIds: ['official-request'], pageCount: 1, rowCount: 1, complete: true,
            datasets: [{ complete: true, instanceId: 'i-original', rows: [{ ProductCode: 'ecs', InstanceID: 'i-original' }] }] });
    });
    it('rejects a response outside the exact resource filter', async () => {
        jest.spyOn(global, 'fetch').mockResolvedValue(response([{ ProductCode: 'ecs', InstanceID: 'i-foreign' }]));
        const client = new BillingBssClient({ getAccountContext: async () => context } as any);
        await expect(client.listDailyBillingItems({ billingDate: '2026-10-14', instanceId: 'i-original' }, context as any)).rejects.toThrow('different resource');
    });
    it('filters split bills by the exact split ID and validates the returned split date', async () => {
        const fetcher = jest.spyOn(global, 'fetch').mockResolvedValue(response([{ ProductCode: 'snapshot', InstanceID: 'cn-beijing;test', SplitItemID: 's-original', SplitBillingDate: '2026-10-14' }]));
        const client = new BillingBssClient({ getAccountContext: async () => context } as any);
        await client.listDailySplitBillingItems({ billingDate: '2026-10-14', productCode: 'snapshot', splitItemId: 's-original' }, context as any);
        expect(new URL(String(fetcher.mock.calls[0][0])).searchParams.get('SplitItemID')).toBe('s-original');
    });
});

describe('archived snapshot provenance', () => {
    const source = { id: 'ledger-source', cloudProvider: 'alibaba_cloud', cloudWorkspaceId: scope.cloudWorkspaceId, cloudAccountUid: scope.accountUid, cloudResourceId: 'i-original', regionId: 'cn-beijing' } as any;
    const archive = { version: 1 as const, provider: 'alibaba_cloud' as const, cloudWorkspaceId: scope.cloudWorkspaceId, cloudAccountUid: scope.accountUid, regionId: 'cn-beijing', sourceInstanceId: 'i-original',
        startAt: '2026-01-01T00:00:00Z', endAt: '2026-01-02T15:59:59Z', observedAt: '2026-01-03T16:30:00Z', requestIds: ['original-audit-request'],
        events: [{ id: 'event-1', time: '2026-01-01T00:00:00Z', name: 'CreateImage', type: 'ApiCall', failed: false, requestResourceIds: ['i-original'], responseResourceIds: ['m-owned'], resourceIds: ['i-original', 'm-owned'] }] };
    const credentials = { provider: 'alibaba_cloud', accountUid: scope.accountUid, accessKeyId: 'fixture', accessKeySecret: 'fixture' };
    it('replays complete archived safe events beyond the online audit window without reconstructing evidence', async () => {
        const fetcher = jest.fn();
        const history = await collectAliyunSnapshotHistory(credentials, { sourceLedger: source, sourceCreatedAt: new Date(archive.startAt), billingDate: '2026-01-02' }, { archivedHistory: archive, now: () => new Date('2026-10-28'), fetch: fetcher });
        expect(history?.events).toEqual(archive.events);
        expect(fetcher).not.toHaveBeenCalled();
    });
    it('rejects a foreign or incomplete archive instead of guessing missing history', async () => {
        const history = await collectAliyunSnapshotHistory(credentials, { sourceLedger: source, sourceCreatedAt: new Date(archive.startAt), billingDate: '2026-01-02' }, { archivedHistory: { ...archive, cloudAccountUid: 'foreign' }, now: () => new Date('2026-10-28') });
        expect(history).toBeNull();
    });
});
});
