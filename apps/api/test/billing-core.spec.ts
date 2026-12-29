import { Logger } from '@nestjs/common';
import type {
  BillingLedgerResourceRecord,
  CloudProvider,
  CreateBillingLineItemInput,
  ProvisionJobTopologySnapshot,
  SingleInstanceConfig,
} from '../src/admin/admin-record.types';
import * as snapshotEvidence from '../src/admin/aliyun-snapshot-ecs-evidence';
import { collectAliyunSnapshotHistory } from '../src/admin/aliyun-snapshot-ecs-evidence';
import { BillingBssClient } from '../src/admin/billing-bss-client';
import { classifyBillLine } from '../src/admin/billing-classifier';
import { recoverBillingInventories } from '../src/admin/billing-inventory-recovery';
import {
  releaseRangeInstanceBillingLedger,
  syncRangeInstanceBillingLedger,
} from '../src/admin/billing-ledger-sync';
import {
  billingAmounts,
  BillingLifecycleService,
  contiguousCoveredThrough,
} from '../src/admin/billing-lifecycle.service';
import {
  loadPlatformBillingProof,
  pendingPlatformBillingEvidence,
} from '../src/admin/billing-platform-scope';
import type { BillingQueryEvidence } from '../src/admin/billing-reconciliation-types';
import { BillingReconciliationService } from '../src/admin/billing-reconciliation.service';
import { BillingSyncService } from '../src/admin/billing-sync.service';
import * as diskCoverage from '../src/admin/billing-system-disk-coverage';
import {
  buildAliyunTagParameters,
  buildBillingTags,
  parseAliyunBillingTags,
  parsePlatformBillingTags,
} from '../src/admin/billing-tagging';
import { billingDayText } from '../src/admin/billing-window';
import { BillingService } from '../src/admin/billing.service';
import type { SystemCloudAccountContext, SystemConfigService } from '../src/admin/system-config.service';
import { runInCloudWorkspace, type CloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { assertDelegatedApiScopes } from '../src/auth/delegated-api-scopes';
import {
  collectPlatformImageAssetQuery,
  createBillingLedgerResourceQuery,
  findBillingLedgerResourceQuery,
  updateBillingLedgerResourceQuery,
} from '../src/database/admin-queries';
import {
  listBillingAnomaliesQuery,
  listBillingLineItemsQuery,
} from '../src/database/admin-transactions.service';
import { createProvenBillingLedger } from './support/create-billing-fixture';
import { createPrismaStub } from './support/prisma-stub';

const DAY = '2026-10-01';
const UID = '100001';
const CONTEXT: SystemCloudAccountContext = {
  provider: 'alibaba_cloud',
  accountUid: UID,
  accountUidResolved: true,
  cloudAccountContextId: 'test-cloud',
  defaultRegion: 'cn-hangzhou',
  defaultZoneId: 'cn-hangzhou-h',
  accessKeyId: 'fixture-key',
  accessKeySecret: 'fixture-secret',
  imageImportBucket: 'test-bucket',
};
const cfgSvc = (ctx: unknown = CONTEXT) =>
  ({ getAccountContext: async () => ({ ...(ctx as any) }) }) as unknown as SystemConfigService;
const bssRow = (overrides: Record<string, unknown> = {}) => ({
  OwnerID: UID,
  Region: 'cn-hangzhou',
  ProductCode: 'ecs',
  CommodityCode: 'ecs',
  BillingItemCode: 'cpu',
  BillingItem: 'CPU',
  InstanceID: 'i-test',
  PretaxAmount: 10,
  Currency: 'CNY',
  Item: 'PayAsYouGoBill',
  ...overrides,
});
const bssResp = (data: Record<string, unknown>, accountId = UID) =>
  Response.json({
    Success: true,
    Code: 'Success',
    RequestId: 'official-audit',
    Data: { AccountID: accountId, BillingCycle: '2026-10', ...data },
  });
const listItems = async (prisma: ReturnType<typeof createPrismaStub>['prisma']) =>
  (await prisma.billingLineItem.findMany()).map((r: any) => ({ ...r, pretaxAmount: Number(r.pretaxAmount) }));

async function seedLineItems(stub: ReturnType<typeof createPrismaStub>, items: CreateBillingLineItemInput[]) {
  for (const i of items) {
    await stub.prisma.billingLineItem.create({
      data: {
        cloudAccountUid: i.cloudAccountUid ?? null,
        syncBatchId: i.syncBatchId,
        sourceFingerprint: i.sourceFingerprint,
        billCycle: i.billCycle,
        billingDate: i.billingDate,
        productCode: i.productCode,
        productDetail: i.productDetail ?? null,
        billItem: i.billItem,
        cloudResourceId: i.cloudResourceId ?? null,
        cloudResourceType: i.cloudResourceType ?? null,
        pretaxAmount: i.pretaxAmount,
        currency: i.currency,
        billingScope: i.billingScope,
        ownerUserId: i.ownerUserId ?? null,
        matchedLedgerId: i.matchedLedgerId ?? null,
        rawPayload: i.rawPayload as any,
      },
    });
  }
}

async function safetyFixture(resourceId = 'i-test') {
  const stub = createPrismaStub();
  const { ledger } = await createProvenBillingLedger(stub.prisma, {
    cloudAccountUid: UID,
    regionId: 'cn-hangzhou',
    cloudResourceId: resourceId,
    cloudResourceType: 'ecs',
    billingScope: 'platform',
    billingStartAt: new Date('2026-01-01'),
  });
  const sync = (items: Record<string, unknown>[], ctx = cfgSvc()) =>
    new BillingSyncService(
      stub.prisma,
      { listDailyBillingItems: async () => items } as unknown as BillingBssClient,
      ctx,
      undefined,
      undefined,
      stub.adminTx,
    );
  return { stub, prisma: stub.prisma, adminTx: stub.adminTx, ledger, sync };
}

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('Billing core (classifier, tagging, ledger sync, sync safety, service & CSV)', () => {
  it('classifies direct vs aggregated BSS lines and builds/parses Aliyun billing tags', () => {
    const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [
        {
          ProductCode: 'ecs',
          BillingItem: '数据盘',
          InstanceID: 'd-image-data',
          Tag: 'key:CreatedBy value:cyber-range-platform;key:PlatformResourceType value:ecs',
        },
        { kind: 'direct', cloudResourceId: 'd-image-data', cloudResourceType: 'disk' },
      ],
      [
        { ProductCode: 'ecs', BillingItem: '云服务器配置', InstanceID: 'i-abc' },
        { kind: 'direct', cloudResourceId: 'i-abc', cloudResourceType: 'ecs' },
      ],
      [
        { ProductCode: 'snapshot', BillingItem: '快照链容量', InstanceID: 'cn-hangzhou' },
        { kind: 'aggregated', cloudResourceId: 'cn-hangzhou', cloudResourceType: 'snapshot_region' },
      ],
      [
        { ProductCode: 'snapshot', BillingItem: '快照链容量', InstanceID: 's-platform-1' },
        { kind: 'direct', cloudResourceId: 's-platform-1', cloudResourceType: 'snapshot' },
      ],
      [
        { ProductCode: 'eip', BillingItem: '公网IP保有费', InstanceID: 'eip-123' },
        { kind: 'direct', cloudResourceId: 'eip-123', cloudResourceType: 'eip' },
      ],
      [
        { ProductCode: 'image', BillingItem: '镜像存储', InstanceID: 'm-platform-image' },
        { kind: 'direct', cloudResourceId: 'm-platform-image', cloudResourceType: 'image' },
      ],
      [
        { ProductCode: 'oss', BillingItem: '外网流出流量', InstanceID: 'cn-hangzhou;standard-zrs' },
        { kind: 'aggregated', cloudResourceId: 'cn-hangzhou;standard-zrs', cloudResourceType: 'unknown' },
      ],
    ];
    for (const [input, expected] of cases) expect(classifyBillLine(input)).toEqual(expected);

    expect(
      buildBillingTags({
        billingScope: 'user',
        ownerUserId: 'user-1',
        rangeInstanceId: 'range-1',
        billingStartAt: '2026-07-16',
      }),
    ).toEqual({
      CreatedBy: 'cyber-range-platform',
      PlatformManaged: 'true',
      PlatformTagVersion: '1',
      PlatformScope: 'user',
      PlatformUserId: 'user-1',
      RangeInstanceId: 'range-1',
      BillingStartAt: '2026-07-16',
    });
    expect(
      buildBillingTags({
        billingScope: 'platform',
        ownerUserId: '   ',
        singleInstanceBatchId: '',
        platformImageAssetId: null,
        billingStartAt: new Date('2026-07-16T08:00:00Z'),
      }),
    ).toEqual({
      CreatedBy: 'cyber-range-platform',
      PlatformManaged: 'true',
      PlatformTagVersion: '1',
      PlatformScope: 'platform',
      BillingStartAt: '2026-07-16',
    });
    expect(buildAliyunTagParameters({ CreatedBy: 'cyber-range-platform', PlatformScope: 'user' })).toEqual({
      'Tag.1.Key': 'CreatedBy',
      'Tag.1.Value': 'cyber-range-platform',
      'Tag.2.Key': 'PlatformScope',
      'Tag.2.Value': 'user',
    });
    const raw =
      'key:RangeInstanceId value:range-1; key:CreatedBy value:cyber-range-platform; key:PlatformUserId value:user-1; key:BillingStartAt value:2026-07-16; key:PlatformScope value:user';
    const parsed = {
      RangeInstanceId: 'range-1',
      CreatedBy: 'cyber-range-platform',
      PlatformUserId: 'user-1',
      BillingStartAt: '2026-07-16',
      PlatformScope: 'user',
    };
    expect(parseAliyunBillingTags(raw)).toEqual(parsed);
    expect(parsePlatformBillingTags(raw)).toEqual({
      billingScope: 'user',
      ownerUserId: 'user-1',
      rangeInstanceId: 'range-1',
      singleInstanceBatchId: null,
      platformImageAssetId: null,
      billingStartAt: '2026-07-16',
      tags: parsed,
    });
  });

  it('syncs/releases instance ledgers, backfills birth jobs once, blocks ownership transfer, and handles P2002 + provenance guards', async () => {
    const { prisma, adminTx } = createPrismaStub();
    const inst = await prisma.rangeInstance.create({
      data: { name: 'lab-1', ownerUserId: 'user-1', status: 'running' },
    });
    const t0 = new Date('2026-07-16T02:03:42Z');
    const t1 = new Date('2026-07-16T12:00:00Z');
    const tRel = new Date('2026-07-16T18:00:00Z');
    const cJob = await prisma.provisionJob.create({
      data: {
        rangeInstanceId: inst.id,
        jobType: 'create',
        triggeredBy: 'user-1',
        status: 'succeeded',
        finishedAt: t0,
      },
    });
    const uJob = await prisma.provisionJob.create({
      data: {
        rangeInstanceId: inst.id,
        jobType: 'update',
        triggeredBy: 'user-1',
        status: 'running',
        startedAt: t1,
      },
    });
    await prisma.provisionJobStepLog.create({
      data: { jobId: uJob.id, stepName: 'tofu_apply', status: 'running', startedAt: t1 },
    });

    await syncRangeInstanceBillingLedger({
      prisma,
      adminTx,
      instance: inst as any,
      regionId: 'cn-hangzhou',
      cloudAccountUid: 'account-1',
      resourceSummary: {
        mode: 'opentofu',
        hostIds: { dmz: 'i-dmz' },
        systemDiskIds: { dmz: 'd-dmz' },
        dataDiskIds: { 'dmz:1': 'd-data', 'dmz:2': 'd-data' },
        unverifiedDiskIds: { 'dmz:3': 'd-ext' },
        natGatewayIds: { edge: 'ngw-1' },
      },
      sourceProvisionJobId: cJob.id,
      billingStartAt: t0,
    });
    expect((await prisma.billingLedgerResource.findMany()).map((r: any) => r.cloudResourceId).sort()).toEqual(
      ['d-data', 'd-dmz', 'i-dmz', 'ngw-1'],
    );

    await syncRangeInstanceBillingLedger({
      prisma,
      adminTx,
      instance: inst as any,
      regionId: 'cn-hangzhou',
      cloudAccountUid: 'account-1',
      previousResourceSummary: {
        mode: 'opentofu',
        hostIds: { dmz: 'i-dmz' },
        systemDiskIds: { dmz: 'd-dmz' },
      },
      resourceSummary: {
        mode: 'opentofu',
        hostIds: { dmz: 'i-dmz' },
        systemDiskIds: { dmz: 'd-dmz' },
        eipAllocationIds: { entry: 'eip-new' },
      },
      sourceProvisionJobId: uJob.id,
      billingStartAt: t1,
    });
    expect(
      await findBillingLedgerResourceQuery(prisma, {
        regionId: 'cn-hangzhou',
        cloudResourceId: 'i-dmz',
        cloudResourceType: 'ecs',
      }),
    ).toMatchObject({ sourceProvisionJobId: cJob.id, billingStartAt: t0 });
    expect(
      await findBillingLedgerResourceQuery(prisma, {
        regionId: 'cn-hangzhou',
        cloudResourceId: 'eip-new',
        cloudResourceType: 'eip',
      }),
    ).toMatchObject({ sourceProvisionJobId: uJob.id, billingStartAt: t1 });
    await releaseRangeInstanceBillingLedger(prisma, inst as any, tRel);
    expect(
      (await prisma.billingLedgerResource.findMany({ where: { rangeInstanceId: inst.id } })).every(
        (r: any) => r.releasedAt?.getTime() === tRel.getTime(),
      ),
    ).toBe(true);

    for (const status of ['succeeded', 'failed', 'running'] as const) {
      const s = createPrismaStub();
      const ri = await s.prisma.rangeInstance.create({
        data: { name: 'r', ownerUserId: 'u1', instanceMode: 'range', status: 'running' },
      });
      const ex = await createBillingLedgerResourceQuery(s.prisma, {
        regionId: 'cn-hangzhou',
        cloudResourceId: 'i-bf',
        cloudResourceType: 'ecs',
        billingScope: 'user',
        ownerUserId: 'u1',
        rangeInstanceId: ri.id,
        billingStartAt: new Date('2026-07-29T00:00:00Z'),
        tagsSnapshot: {},
      });
      const cj = await s.prisma.provisionJob.create({
        data: {
          rangeInstanceId: ri.id,
          jobType: 'create',
          triggeredBy: 'u1',
          status,
          finishedAt: new Date('2026-07-29T00:00:00Z'),
        },
      });
      const uj = await s.prisma.provisionJob.create({
        data: { rangeInstanceId: ri.id, jobType: 'update', triggeredBy: 'u1' },
      });
      await syncRangeInstanceBillingLedger({
        prisma: s.prisma,
        adminTx: s.adminTx,
        instance: ri as any,
        regionId: 'cn-hangzhou',
        resourceSummary: { mode: 'ecs-native', hostIds: { app: 'i-bf' } },
        sourceProvisionJobId: cj.id,
        billingStartAt: new Date('2026-07-29T00:00:00Z'),
      });
      await syncRangeInstanceBillingLedger({
        prisma: s.prisma,
        adminTx: s.adminTx,
        instance: ri as any,
        regionId: 'cn-hangzhou',
        resourceSummary: { mode: 'ecs-native', hostIds: { app: 'i-bf' } },
        sourceProvisionJobId: uj.id,
        billingStartAt: new Date('2026-07-29T00:00:00Z'),
      });
      expect(
        await findBillingLedgerResourceQuery(s.prisma, {
          regionId: 'cn-hangzhou',
          cloudResourceId: 'i-bf',
          cloudResourceType: 'ecs',
        }),
      ).toMatchObject({ id: ex.id, sourceProvisionJobId: cj.id });
    }

    const start = new Date('2026-10-09T00:00:00Z');
    for (const conflict of [
      { cloudAccountUid: 'account-b' },
      { ownerUserId: 'bob' },
      { rangeInstanceId: 'other' },
      { singleInstanceBatchId: 'other-batch' },
      { ownerUserId: null, billingScope: 'platform' as const },
      { rangeInstanceId: null },
      { tagsSnapshot: { PlatformNetworkProfileKey: 'shared-network' } },
    ]) {
      const s = createPrismaStub();
      const ri = await s.prisma.rangeInstance.create({
        data: { name: 'scoped', ownerUserId: 'alice', status: 'running' },
      });
      const orig = await createBillingLedgerResourceQuery(s.prisma, {
        regionId: 'cn-hangzhou',
        cloudAccountUid: 'account-a',
        cloudResourceId: 'i-a',
        cloudResourceType: 'ecs',
        billingScope: 'user',
        ownerUserId: 'alice',
        rangeInstanceId: ri.id,
        billingStartAt: start,
        ...conflict,
      });
      await expect(
        syncRangeInstanceBillingLedger({
          prisma: s.prisma,
          adminTx: s.adminTx,
          instance: ri as any,
          regionId: 'cn-hangzhou',
          cloudAccountUid: 'account-a',
          resourceSummary: { mode: 'opentofu', hostIds: { app: 'i-a' } },
          billingStartAt: start,
        }),
      ).rejects.toThrow('ownership conflicts');
      expect(await s.prisma.billingLedgerResource.findMany()).toEqual([orig]);
    }

    const r = createPrismaStub();
    const ri = await r.prisma.rangeInstance.create({
      data: { name: 'race', ownerUserId: 'alice', status: 'running' },
    });
    const other = await r.prisma.rangeInstance.create({
      data: { name: 'other', ownerUserId: 'alice', status: 'running' },
    });
    const srcJob = await r.prisma.provisionJob.create({
      data: { rangeInstanceId: ri.id, jobType: 'create', triggeredBy: 'alice', status: 'succeeded' },
    });
    const foreignJob = await r.prisma.provisionJob.create({
      data: { rangeInstanceId: other.id, jobType: 'create', triggeredBy: 'alice' },
    });
    const origCreate = r.prisma.billingLedgerResource.create;
    jest.spyOn(r.prisma.billingLedgerResource, 'create').mockImplementationOnce((async (args: any) => {
      await origCreate({ data: { ...args.data, billingStartAt: start, sourceProvisionJobId: srcJob.id } });
      throw { code: 'P2002' };
    }) as any);
    await syncRangeInstanceBillingLedger({
      prisma: r.prisma,
      adminTx: r.adminTx,
      instance: ri as any,
      regionId: 'cn-hangzhou',
      cloudAccountUid: 'account-a',
      resourceSummary: { mode: 'opentofu', hostIds: { app: 'i-a' }, systemDiskIds: { app: 'd-a' } },
      billingStartAt: new Date('2026-10-09T01:00:00Z'),
      sourceProvisionJobId: 'retry',
    });
    expect(
      await findBillingLedgerResourceQuery(r.prisma, {
        regionId: 'cn-hangzhou',
        cloudResourceId: 'i-a',
        cloudResourceType: 'ecs',
      }),
    ).toMatchObject({ billingStartAt: start, sourceProvisionJobId: srcJob.id });
    await expect(
      syncRangeInstanceBillingLedger({
        prisma: r.prisma,
        adminTx: r.adminTx,
        instance: ri as any,
        regionId: 'cn-hangzhou',
        cloudAccountUid: 'account-a',
        resourceSummary: { mode: 'opentofu', hostIds: { app: 'i-a' } },
        sourceProvisionJobId: foreignJob.id,
        billingStartAt: start,
      }),
    ).rejects.toThrow('original range and workspace');

    const destRetry = await r.prisma.provisionJob.create({
      data: {
        rangeInstanceId: ri.id,
        jobType: 'retry',
        triggeredBy: 'op',
        status: 'succeeded',
        topologySnapshot: { operation: 'destroy' } as ProvisionJobTopologySnapshot as any,
      },
    });
    await syncRangeInstanceBillingLedger({
      prisma: r.prisma,
      adminTx: r.adminTx,
      instance: ri as any,
      regionId: 'cn-hangzhou',
      cloudAccountUid: 'account-a',
      resourceSummary: { mode: 'opentofu', eipAllocationIds: { u: 'eip-unv' } },
      sourceProvisionJobId: destRetry.id,
      billingStartAt: start,
    });
    const unv = (await findBillingLedgerResourceQuery(r.prisma, {
      regionId: 'cn-hangzhou',
      cloudResourceId: 'eip-unv',
      cloudResourceType: 'eip',
    }))!;
    expect(unv.sourceProvisionJobId).toBeNull();
    await updateBillingLedgerResourceQuery(r.prisma, unv.id, { sourceProvisionJobId: destRetry.id });
    expect((await loadPlatformBillingProof(r.prisma)).createdLedgerIds.has(unv.id)).toBe(false);

    await createBillingLedgerResourceQuery(r.prisma, {
      regionId: 'cn-hangzhou',
      cloudAccountUid: 'account-a',
      cloudResourceId: 'i-conflict',
      cloudResourceType: 'ecs',
      billingScope: 'user',
      ownerUserId: 'bob',
      rangeInstanceId: ri.id,
      billingStartAt: start,
    });
    const onConflict = jest.fn().mockResolvedValue(undefined);
    await syncRangeInstanceBillingLedger({
      prisma: r.prisma,
      adminTx: r.adminTx,
      instance: ri as any,
      regionId: 'cn-hangzhou',
      cloudAccountUid: 'account-a',
      resourceSummary: { mode: 'opentofu', hostIds: { c: 'i-conflict' } },
      billingStartAt: start,
      onOwnershipConflict: onConflict,
    });
    expect(onConflict).toHaveBeenCalledWith({ cloudResourceType: 'ecs', cloudResourceId: 'i-conflict' });
  });

  it('rejects bad BSS responses/pagination/amounts without clobbering prior bills, preserves precision, and enforces safety invariants', async () => {
    const f = await safetyFixture();
    await f.sync([bssRow()]).syncRange({ startAt: DAY, endAt: DAY });
    const prev = await listBillingLineItemsQuery(f.prisma);
    const bssSvc = new BillingSyncService(
      f.prisma,
      new BillingBssClient(cfgSvc()),
      cfgSvc(),
      undefined,
      undefined,
      f.adminTx,
    );

    for (const payload of [
      { Success: false, Code: 'Throttling', Message: 'failed' },
      { Success: true, Code: 'Success' },
      { Success: true, Code: 'Success', Data: { AccountID: UID, BillingCycle: '2026-10', Items: [null] } },
      {
        Success: true,
        Code: 'Success',
        Data: {
          AccountID: UID,
          BillingCycle: '2026-10',
          Items: [bssRow()],
          TotalCount: 3,
          NextToken: 'same',
        },
      },
      {
        Success: true,
        Code: 'Success',
        Data: { AccountID: UID, BillingCycle: '2026-10', Items: [bssRow()], TotalCount: 2 },
      },
      {
        Success: true,
        Code: 'Success',
        Data: { AccountID: UID, BillingCycle: '2026-10', Items: [], TotalCount: -1 },
      },
      {
        Success: true,
        Code: 'Success',
        Data: { AccountID: UID, BillingCycle: '2026-10', Items: [], TotalCount: 0.5 },
      },
      {
        Success: true,
        Code: 'Success',
        Data: { AccountID: 'other', BillingCycle: '2026-10', Items: [], TotalCount: 0 },
      },
      {
        Success: true,
        Code: 'Success',
        Data: { AccountID: UID, BillingCycle: '2026-09', Items: [], TotalCount: 0 },
      },
      { Success: true, Code: 'Success', Data: { BillingCycle: '2026-10', Items: [], TotalCount: 0 } },
      { Success: true, Code: 'Success', Data: { AccountID: UID, BillingCycle: '2026-10', Items: [] } },
      {
        Success: true,
        Code: 'Success',
        Data: { AccountID: UID, BillingCycle: '2026-10', Items: [bssRow()] },
      },
      {
        Success: true,
        Code: 'Success',
        Data: { AccountID: UID, BillingCycle: '2026-10', Items: [], TotalCount: null },
      },
      {
        Success: true,
        Code: 'Success',
        Data: { AccountID: UID, BillingCycle: '2026-10', Items: [], TotalCount: 1, NextToken: 'no-progress' },
      },
      {
        Success: true,
        Code: 'Success',
        Data: {
          AccountID: UID,
          BillingCycle: '2026-10',
          Items: [bssRow()],
          TotalCount: 1,
          NextToken: 'over',
        },
      },
      {
        Success: true,
        Code: 'Success',
        Data: { AccountID: UID, BillingCycle: '2026-10', Items: [], TotalCount: 0, NextToken: 'empty' },
      },
    ]) {
      global.fetch = jest.fn().mockResolvedValue(Response.json(payload));
      await expect(bssSvc.syncRange({ startAt: DAY, endAt: DAY })).rejects.toThrow();
    }
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => {
        throw new Error('bad JSON');
      },
    } as any);
    await expect(bssSvc.syncRange({ startAt: DAY, endAt: DAY })).rejects.toThrow('invalid JSON');
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(bssResp({ Items: [bssRow()], TotalCount: 2, NextToken: 'n' }))
      .mockRejectedValueOnce(new Error('page failed'));
    await expect(bssSvc.syncRange({ startAt: DAY, endAt: DAY })).rejects.toThrow('page failed');
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(bssResp({ Items: [bssRow()], TotalCount: 2, NextToken: 'n' }))
      .mockResolvedValueOnce(bssResp({ Items: [bssRow()], TotalCount: 3 }));
    await expect(bssSvc.syncRange({ startAt: DAY, endAt: DAY })).rejects.toThrow('inconsistent row count');
    await expect(
      f.sync([bssRow({ BillingDate: '2026-09-30' })]).syncRange({ startAt: DAY, endAt: DAY }),
    ).rejects.toThrow('different billing date');
    for (const badAmt of [
      ' ',
      '0x10',
      'NaN',
      'Infinity',
      '0.0000000000000000001',
      '100000000000',
      '-100000000000',
    ])
      await expect(
        f.sync([bssRow({ PretaxAmount: badAmt })]).syncRange({ startAt: DAY, endAt: DAY }),
      ).rejects.toThrow(/invalid|precision/);
    expect(await listBillingLineItemsQuery(f.prisma)).toEqual(prev);

    // Multi-page success & verified empty revision
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(
        bssResp({ Items: [bssRow({ PretaxAmount: 5 })], TotalCount: 2, NextToken: 'p2' }),
      )
      .mockResolvedValueOnce(
        bssResp({ Items: [bssRow({ Item: 'Refund', PretaxAmount: -2 })], TotalCount: 2 }),
      );
    await bssSvc.syncRange({ startAt: DAY, endAt: DAY });
    expect((await listItems(f.prisma)).map((i) => i.pretaxAmount).sort()).toEqual([-2, 5]);
    global.fetch = jest.fn().mockResolvedValue(bssResp({ TotalCount: 0 }));
    await bssSvc.syncRange({ startAt: DAY, endAt: DAY });
    expect(await listBillingLineItemsQuery(f.prisma)).toEqual([]);

    global.fetch = jest.fn();
    for (const bad of ['2026-02-30', '2026-2-01', 'not-a-date', '2026-10-01T00:00:00Z'])
      await expect(
        new BillingBssClient(cfgSvc()).listDailyBillingItems({ billingDate: bad }),
      ).rejects.toThrow('Invalid daily bill query');
    expect(global.fetch).not.toHaveBeenCalled();

    const bSvc = new BillingService(f.prisma);
    for (const amt of [
      0.1325781504,
      '-0.1325781504',
      '1.325781504e-1',
      '1e-18',
      0.30000000000000004,
      '0.123456789123456789',
    ]) {
      await f.sync([bssRow({ PretaxAmount: amt })]).syncRange({ startAt: DAY, endAt: DAY });
      expect((await bSvc.getSummary({ startAt: DAY, endAt: DAY })).totalPretaxAmount).toBe(Number(amt));
      const exp =
        amt === '1e-18'
          ? '0.000000000000000001'
          : typeof amt === 'string' && !amt.includes('e')
            ? amt
            : String(Number(amt));
      expect(await bSvc.exportPlatformCsv({ startAt: DAY, endAt: DAY })).toContain(exp);
    }

    await f
      .sync([
        bssRow({ PretaxAmount: 99999999999 }),
        bssRow({ BillingItem: 'RAM', PretaxAmount: '1e-18' }),
        bssRow({ Item: 'Refund', PretaxAmount: -99999999999 }),
      ])
      .syncRange({ startAt: DAY, endAt: DAY });
    expect((await bSvc.getSummary({ startAt: DAY, endAt: DAY })).totalPretaxAmount).toBe(1e-18);

    const lines = [
      bssRow(),
      bssRow({ Item: 'Refund', PretaxAmount: -2 }),
      bssRow({ Item: 'Adjustment', PretaxAmount: 3 }),
      bssRow({ CommodityCode: 'ecs-special', PretaxAmount: 4 }),
    ];
    expect(
      (await f.sync([...lines, lines[0]]).syncRange({ startAt: DAY, endAt: DAY })).importedLineItems,
    ).toBe(4);
    expect((await bSvc.getSummary({ startAt: DAY, endAt: DAY })).totalPretaxAmount).toBe(15);

    await f.sync([bssRow({ Region: 'cn-beijing' })]).syncRange({ startAt: DAY, endAt: DAY });
    expect(await listBillingAnomaliesQuery(f.prisma)).toHaveLength(1);
    await createBillingLedgerResourceQuery(f.prisma, {
      cloudAccountUid: '100002',
      regionId: 'cn-hangzhou',
      cloudResourceId: 'i-col',
      cloudResourceType: 'ecs',
      billingScope: 'platform',
      billingStartAt: new Date('2026-01-01'),
    });
    await f
      .sync([
        bssRow(),
        bssRow({
          InstanceID: 'i-col',
          Tag: 'key:CreatedBy value:cyber-range-platform; key:PlatformScope value:platform',
        }),
        bssRow({
          InstanceID: 'i-wrong',
          Tag: 'key:CreatedBy value:cyber-range-platform; key:CloudAccountUid value:100002',
        }),
      ])
      .syncRange({ startAt: DAY, endAt: DAY });
    expect(await listBillingLineItemsQuery(f.prisma)).toHaveLength(1);

    await f
      .sync([
        bssRow({ PretaxAmount: 0.1 }),
        bssRow({ BillingItem: 'RAM', PretaxAmount: 0.2 }),
        bssRow({ Currency: 'USD', PretaxAmount: 20 }),
      ])
      .syncRange({ startAt: DAY, endAt: DAY });
    expect(await bSvc.getSummary({ startAt: DAY, endAt: DAY })).toMatchObject({
      totalPretaxAmount: null,
      currency: null,
      currencyTotals: [
        { currency: 'CNY', totalPretaxAmount: 0.3, platformPretaxAmount: 0.3 },
        { currency: 'USD', totalPretaxAmount: 20, platformPretaxAmount: 20 },
      ],
    });
    await expect(bSvc.getSummary({ startAt: DAY })).rejects.toThrow('同时提供');
    await expect(bSvc.getSummary({ startAt: '2026-02-30', endAt: DAY })).rejects.toThrow('有效');
    await expect(bSvc.getSummary({ startAt: DAY, endAt: '2026-09-30' })).rejects.toThrow('晚于');

    jest.useFakeTimers().setSystemTime(new Date('2026-10-08T04:00:00Z'));
    await updateBillingLedgerResourceQuery(f.prisma, f.ledger.id, { releasedAt: new Date('2026-09-01') });
    await f.sync([bssRow({ Item: 'Refund', PretaxAmount: -2 })]).syncRange({ startAt: DAY, endAt: DAY });
    expect((await listBillingLineItemsQuery(f.prisma))[0].pretaxAmount).toBe(-2);
    expect(await f.sync([]).syncRange({ startAt: '2026-10-08', endAt: '2026-10-09' })).toMatchObject({
      syncedDays: 0,
      deferredCount: 2,
      deferredDates: ['2026-10-08', '2026-10-09'],
    });

    const src = await f.prisma.rangeInstance.create({ data: { name: 'packed-src', ownerUserId: 'u1' } });
    await f.prisma.packedImageArtifact.create({
      data: {
        cloudAccountContextId: 'test-cloud',
        cloudAccountUid: UID,
        regionId: 'cn-hangzhou',
        ownerUserId: 'u1',
        sourceRangeInstanceId: src.id,
        sourceHostKey: 'host',
        sourceInstanceId: 'i-test',
        sourceDiskIds: [],
        imageId: 'm-p',
        backingSnapshotIds: ['s-p'],
      },
    });
    for (const [id, type] of [
      ['m-p', 'image'],
      ['s-p', 'snapshot'],
    ] as const)
      await createBillingLedgerResourceQuery(f.prisma, {
        cloudAccountUid: UID,
        regionId: 'cn-hangzhou',
        cloudResourceId: id,
        cloudResourceType: type,
        billingScope: 'user',
        ownerUserId: 'u1',
        rangeInstanceId: src.id,
        billingStartAt: new Date('2026-01-01'),
      });
    await releaseRangeInstanceBillingLedger(f.prisma, src as any, new Date('2026-09-01'));
    expect(
      (await f.prisma.billingLedgerResource.findMany({ where: { rangeInstanceId: src.id } })).every(
        (i: any) => i.releasedAt === null,
      ),
    ).toBe(true);

    const prevEnv = process.env.BILLING_SYNC_INTERVAL_MS;
    process.env.BILLING_SYNC_INTERVAL_MS = '10';
    const sched = f.sync([]);
    const logErr = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const spy = jest
      .spyOn(sched, 'syncRecentDays')
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValue({ syncedDays: 1, importedLineItems: 0, anomalyCount: 0, deferredCount: 0 });
    try {
      sched.onModuleInit();
      await jest.advanceTimersByTimeAsync(20);
      expect([spy.mock.calls.length, logErr.mock.calls.length]).toEqual([2, 1]);
    } finally {
      sched.onModuleDestroy();
      if (prevEnv === undefined) delete process.env.BILLING_SYNC_INTERVAL_MS;
      else process.env.BILLING_SYNC_INTERVAL_MS = prevEnv;
    }
  });

  it('syncs date ranges, next-day bills, EIP/zero-charge receipts, provider isolation & builds summaries/groups/CSV safely', async () => {
    // EIP receipt log redaction + official zero charges
    const sEip = createPrismaStub();
    for (const id of ['eip-billed', 'eip-missing'])
      await createProvenBillingLedger(sEip.prisma, {
        cloudAccountUid: UID,
        regionId: 'cn-hangzhou',
        cloudResourceId: id,
        cloudResourceType: 'eip',
        billingScope: 'platform',
        billingStartAt: new Date('2026-01-01'),
      });
    global.fetch = jest
      .fn()
      .mockResolvedValue(
        bssResp({
          TotalCount: 2,
          Items: [
            bssRow({
              ProductCode: 'eip',
              InstanceID: 'eip-billed',
              PretaxAmount: 0,
              BillingDate: DAY,
              Message: CONTEXT.accessKeySecret,
            }),
            bssRow({
              ProductCode: 'alternate_network_v2',
              ProductName: '弹性公网IP',
              InstanceID: '198.51.100.42',
              SplitItemID: 'eip-missing',
              BillingDate: DAY,
              Message: CONTEXT.accessKeyId,
            }),
          ],
        }),
      );
    const eipSvc = new BillingSyncService(
      sEip.prisma,
      new BillingBssClient(cfgSvc()),
      cfgSvc(),
      undefined,
      undefined,
      sEip.adminTx,
    );
    const log = jest.fn();
    (eipSvc as any).logger.log = log;
    await eipSvc.syncRange({ startAt: DAY, endAt: DAY });
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
      event: 'billing_sync_eip_receipts',
      billingDate: DAY,
      sourceLineCount: 2,
    });
    expect(log.mock.calls[0][0]).not.toMatch(
      /fixture-key|fixture-secret|198\.51\.100\.42|PretaxAmount|Message/,
    );

    const sZero = createPrismaStub();
    for (const id of ['i-free', 'i-discounted', 'i-paid', 'i-not-billed'])
      await createProvenBillingLedger(sZero.prisma, {
        cloudAccountUid: UID,
        regionId: 'cn-hangzhou',
        cloudResourceId: id,
        cloudResourceType: 'ecs',
        billingScope: 'platform',
        billingStartAt: new Date('2026-01-01'),
      });
    global.fetch = jest
      .fn()
      .mockResolvedValue(
        bssResp({
          TotalCount: 3,
          Items: [
            bssRow({ InstanceID: 'i-free', BillingDate: DAY, PretaxGrossAmount: '0', PretaxAmount: '0' }),
            bssRow({
              InstanceID: 'i-discounted',
              BillingDate: DAY,
              PretaxGrossAmount: '10',
              PretaxAmount: '0',
            }),
            bssRow({ InstanceID: 'i-paid', BillingDate: DAY, PretaxGrossAmount: '2', PretaxAmount: '0.25' }),
          ],
        }),
      );
    await new BillingSyncService(
      sZero.prisma,
      new BillingBssClient(cfgSvc()),
      cfgSvc(),
      undefined,
      undefined,
      sZero.adminTx,
    ).syncRange({ startAt: DAY, endAt: DAY });
    expect((await listItems(sZero.prisma)).map((i) => i.pretaxAmount).sort()).toEqual([0, 0, 0.25]);
    expect(await new BillingService(sZero.prisma).getSummary({ startAt: DAY, endAt: DAY })).toMatchObject({
      totalPretaxAmount: 0.25,
      resourcesWithoutBillCount: 1,
    });
    for (const [url] of (global.fetch as jest.Mock).mock.calls)
      expect(new URL(url).searchParams.get('IsHideZeroCharge')).toBe('false');

    // Provider & Tencent isolation on colliding physical IDs
    const pBase = {
      cloudAccountUid: UID,
      regionId: 'ap-shanghai',
      cloudResourceId: 'same-id',
      cloudResourceType: 'ecs' as const,
      billingScope: 'platform' as const,
      billingStartAt: new Date('2026-09-01'),
    };
    const tRow = {
      OwnerID: UID,
      Region: pBase.regionId,
      ProductCode: 'ecs',
      InstanceID: pBase.cloudResourceId,
      Currency: 'CNY',
      PretaxAmount: 1,
      BillingDate: DAY,
    };
    const mkPItem = (l: BillingLedgerResourceRecord, marker?: unknown): CreateBillingLineItemInput => ({
      cloudAccountUid: UID,
      syncBatchId: 'h',
      sourceFingerprint: `h-${l.id}`,
      billCycle: '2026-10',
      billingDate: DAY,
      productCode: 'ecs',
      billItem: 'CPU',
      cloudResourceId: l.cloudResourceId,
      cloudResourceType: 'ecs',
      pretaxAmount: 123,
      currency: 'CNY',
      billingScope: 'platform',
      matchedLedgerId: l.id,
      rawPayload: { ...tRow, ...(marker !== undefined ? { __platformCloudProvider: marker } : {}) },
    });
    const tencentLedger = async (sb: ReturnType<typeof createPrismaStub>) => {
      const p = 'tencent_cloud' as CloudProvider;
      const inst = await sb.prisma.rangeInstance.create({
        data: {
          name: 'T',
          cloudProvider: p,
          resourceSummary: {
            mode: 'opentofu',
            executionContext: {
              provider: p,
              cloudAccountUid: UID,
              cloudAccountContextId: 'T',
              regionId: pBase.regionId,
              zoneId: 'ap-shanghai-1',
            },
            hostIds: { host: pBase.cloudResourceId },
          },
        },
      });
      const job = await sb.prisma.provisionJob.create({
        data: { rangeInstanceId: inst.id, jobType: 'create', triggeredBy: 'admin' },
      });
      await syncRangeInstanceBillingLedger({
        prisma: sb.prisma,
        adminTx: sb.adminTx,
        instance: inst as any,
        resourceSummary: inst.resourceSummary as any,
        regionId: pBase.regionId,
        cloudAccountUid: UID,
        sourceProvisionJobId: job.id,
        billingStartAt: pBase.billingStartAt,
      });
      return (
        await sb.prisma.billingLedgerResource.findMany({ where: { rangeInstanceId: inst.id } })
      )[0] as unknown as BillingLedgerResourceRecord;
    };
    for (const provider of ['tencent_cloud', 'other_cloud', undefined, null]) {
      global.fetch = jest.fn();
      const client = new BillingBssClient(cfgSvc({ ...CONTEXT, provider }));
      await expect(client.listDailyBillingItems({ billingDate: DAY })).rejects.toThrow('尚未接入');
      await expect(
        client.listDailySplitBillingItems({ billingDate: DAY, productCode: 'snapshot' }, {
          ...CONTEXT,
          provider,
        } as any),
      ).rejects.toThrow('尚未接入');
      expect(global.fetch).not.toHaveBeenCalled();
    }
    const s1 = createPrismaStub();
    await tencentLedger(s1);
    const { ledger: aliyunL } = await createProvenBillingLedger(s1.prisma, pBase);
    await new BillingSyncService(
      s1.prisma,
      { listDailyBillingItems: async () => [tRow] } as any,
      cfgSvc(),
      undefined,
      undefined,
      s1.adminTx,
    ).syncRange({ startAt: DAY, endAt: DAY });
    expect(await listItems(s1.prisma)).toEqual([
      expect.objectContaining({
        matchedLedgerId: aliyunL.id,
        syncBatchId: `billing-sync:alibaba_cloud:${UID}:${DAY}`,
      }),
    ]);
    for (const marker of [undefined, 'tencent_cloud', 'other_cloud', null]) {
      const s2 = createPrismaStub();
      const f2 = await tencentLedger(s2);
      await seedLineItems(s2, [mkPItem(f2, marker)]);
      expect(
        (await new BillingService(s2.prisma).getSummary({ startAt: DAY, endAt: DAY })).totalPretaxAmount,
      ).toBe(0);
      expect(
        pendingPlatformBillingEvidence({
          line: mkPItem(f2, marker).rawPayload!,
          cloudAccountUid: UID,
          billingDate: DAY,
          proof: await loadPlatformBillingProof(s2.prisma),
        }),
      ).toBeNull();
    }
    const s3 = createPrismaStub();
    const l3 = (await createProvenBillingLedger(s3.prisma, pBase)).ledger;
    const tb = mkPItem(l3);
    tb.rawPayload!.__platformBillingSource = 'DescribeBillDetail';
    await seedLineItems(s3, [tb]);
    expect(await new BillingService(s3.prisma).listPlatformItems({ startAt: DAY, endAt: DAY })).toEqual([]);
    await expect(
      new BillingSyncService(
        s3.prisma,
        { listDailyBillingItems: async () => [tb.rawPayload!] } as any,
        cfgSvc(),
        undefined,
        undefined,
        s3.adminTx,
      ).syncRange({ startAt: DAY, endAt: DAY }),
    ).rejects.toThrow('different cloud provider');
    const s4 = createPrismaStub();
    await s4.prisma.packedImageArtifact.create({
      data: {
        cloudAccountContextId: 'A',
        cloudAccountUid: UID,
        regionId: pBase.regionId,
        ownerUserId: 'alice',
        sourceRangeInstanceId: 'r',
        sourceHostKey: 'h',
        sourceInstanceId: 'i-s',
        sourceDiskIds: ['d-s'],
        imageId: 'm',
        backingSnapshotIds: ['s-snap'],
      },
    });
    const tSnap = await createBillingLedgerResourceQuery(s4.prisma, {
      ...pBase,
      cloudProvider: 'tencent_cloud' as CloudProvider,
      cloudResourceId: 's-snap',
      cloudResourceType: 'snapshot',
      ownerUserId: 'alice',
      billingScope: 'user',
      rangeInstanceId: 'r',
    });
    expect((await loadPlatformBillingProof(s4.prisma)).createdLedgerIds.has(tSnap.id)).toBe(false);

    // Date range refresh, next-day released bills, unproven filters & collected image non-inference
    const s = createPrismaStub();
    const { ledger: lLater } = await createProvenBillingLedger(s.prisma, {
      cloudAccountUid: UID,
      regionId: 'cn-hangzhou',
      cloudResourceId: 'i-later',
      cloudResourceType: 'ecs',
      billingScope: 'platform',
      billingStartAt: new Date('2026-07-07T00:00:00Z'),
      tagsSnapshot: {},
    });
    await s.adminTx.replaceBillingDay({
      cloudProvider: 'alibaba_cloud',
      cloudAccountUid: UID,
      billingDate: '2026-07-07',
      lineItems: [
        {
          cloudAccountUid: UID,
          syncBatchId: 's',
          sourceFingerprint: 'fp',
          billCycle: '2026-07',
          billingDate: '2026-07-07',
          productCode: 'ecs',
          billItem: 'ECS',
          cloudResourceId: 'i-later',
          cloudResourceType: 'ecs',
          pretaxAmount: 1.25,
          currency: 'CNY',
          billingScope: 'platform',
          matchedLedgerId: lLater.id,
          rawPayload: {},
        },
      ],
      anomalies: [],
    });
    await expect(
      new BillingSyncService(
        s.prisma,
        { listDailyBillingItems: jest.fn(async () => []) } as any,
        cfgSvc(),
        undefined,
        undefined,
        s.adminTx,
      ).syncRange({ startAt: '2026-07-01', endAt: '2026-07-06' }),
    ).resolves.toEqual({ syncedDays: 6, importedLineItems: 0, anomalyCount: 0, deferredCount: 0 });
    expect(await s.prisma.billingLineItem.findMany()).toHaveLength(1);

    const common = {
      cloudAccountUid: UID,
      regionId: 'cn-hangzhou',
      billingScope: 'user' as const,
      ownerUserId: 'user-1',
      billingStartAt: new Date('2026-07-16T08:14:21Z'),
      releasedAt: new Date('2026-07-16T08:15:33Z'),
      tagsSnapshot: {},
    };
    const { ledger: lEcs } = await createProvenBillingLedger(s.prisma, {
      ...common,
      cloudResourceId: 'i-short',
      cloudResourceType: 'ecs',
    });
    const { ledger: lDisk } = await createProvenBillingLedger(s.prisma, {
      ...common,
      cloudResourceId: 'd-short',
      cloudResourceType: 'disk',
    });
    await createProvenBillingLedger(s.prisma, {
      ...common,
      cloudResourceId: 'i-future',
      cloudResourceType: 'ecs',
      billingStartAt: new Date('2026-07-18T00:00:00Z'),
      releasedAt: null,
    });
    await expect(
      new BillingSyncService(
        s.prisma,
        {
          listDailyBillingItems: jest.fn(async () => [
            {
              Region: 'cn-hangzhou',
              ProductCode: 'ecs',
              BillingItem: '配置',
              InstanceID: 'i-short',
              PretaxAmount: 0.01,
              Currency: 'CNY',
            },
            {
              Region: 'cn-hangzhou',
              ProductCode: 'ecs',
              BillingItem: '系统盘',
              InstanceID: 'd-short',
              PretaxAmount: 0.02,
              Currency: 'CNY',
            },
            {
              Region: 'cn-hangzhou',
              ProductCode: 'ecs',
              BillingItem: '配置',
              InstanceID: 'i-future',
              PretaxAmount: 1,
              Currency: 'CNY',
            },
            {
              Region: 'cn-hangzhou',
              ProductCode: 'snapshot',
              BillingItem: '快照',
              InstanceID: 'cn-hangzhou',
              PretaxAmount: 0.88,
              Currency: 'CNY',
            },
            {
              Region: 'cn-hangzhou',
              ProductCode: 'oss',
              BillingItem: '流量',
              InstanceID: 'cn-hangzhou;standard-zrs',
              PretaxAmount: 0.42,
              Currency: 'CNY',
            },
            {
              Region: 'cn-hangzhou',
              ProductCode: 'eip',
              BillingItem: '保有费',
              InstanceID: 'eip-unproven',
              PretaxAmount: 0.12,
              Currency: 'CNY',
              Tag: 'key:CreatedBy value:cyber-range-platform; key:PlatformScope value:platform',
            },
          ]),
        } as any,
        cfgSvc(),
        undefined,
        undefined,
        s.adminTx,
      ).syncRange({ startAt: '2026-07-17', endAt: '2026-07-17' }),
    ).resolves.toEqual({ syncedDays: 1, importedLineItems: 2, anomalyCount: 0, deferredCount: 0 });
    expect(
      await s.prisma.billingLineItem.findMany({
        where: { billingDate: { gte: '2026-07-17', lte: '2026-07-17' } },
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ cloudResourceId: 'i-short', matchedLedgerId: lEcs.id }),
        expect.objectContaining({ cloudResourceId: 'd-short', matchedLedgerId: lDisk.id }),
      ]),
    );

    jest.useFakeTimers().setSystemTime(new Date('2026-07-16T16:10:00Z'));
    await s.adminTx.upsertImageSnapshots({
      provider: 'alibaba_cloud',
      accountUid: UID,
      regionId: 'cn-hangzhou',
      scope: 'custom',
      snapshots: [
        {
          imageId: 'm-plat',
          sourceImageName: 'P',
          status: 'Available',
          isAvailable: true,
          lastSyncedAt: new Date('2026-07-16T00:00:00Z'),
        },
      ],
    });
    const [snap] = await s.prisma.cloudImageSnapshot.findMany({ where: { imageId: 'm-plat' } });
    const asset = await collectPlatformImageAssetQuery(s.prisma, {
      snapshotId: snap!.id,
      displayName: 'P',
      ownerUserId: null,
      visibility: 'platform',
    });
    expect(billingDayText(asset.createdAt)).toBe('2026-07-17');
    jest.setSystemTime(new Date(asset.createdAt.getTime() + 86_400_000));
    await expect(
      new BillingSyncService(
        s.prisma,
        {
          listDailyBillingItems: jest.fn(async () => [
            {
              Region: 'cn-hangzhou',
              ProductCode: 'image',
              BillingItem: '镜像',
              InstanceID: 'm-plat',
              PretaxAmount: 0.78,
              Currency: 'CNY',
            },
          ]),
        } as any,
        cfgSvc(),
        undefined,
        undefined,
        s.adminTx,
      ).syncRange({ startAt: '2026-07-17', endAt: '2026-07-17' }),
    ).resolves.toMatchObject({ importedLineItems: 0 });

    // BillingService summaries, launch grouping & CSV formula neutralization
    jest.useRealTimers();
    const ws: CloudWorkspaceScope = {
      cloudWorkspaceId: 'billing-csv-fixture',
      provider: 'alibaba_cloud',
      accountUid: UID,
      isPlatformManager: true,
    };
    await runInCloudWorkspace(ws, async () => {
      const b = createPrismaStub();
      const svc = new BillingService(b.prisma);
      const execCtx = {
        cloudAccountContextId: 'ctx',
        cloudAccountUid: UID,
        regionId: 'cn-hangzhou',
        zoneId: 'cn-hangzhou-h',
      };
      await b.prisma.platformUser.create({
        data: { id: 'u-1', username: 'alice', loginUsername: 'alice', passwordHash: 'h', role: 'user' },
      });
      await b.prisma.platformUser.create({
        data: { id: 'u-2', username: 'new-user', loginUsername: 'new-user', passwordHash: 'h', role: 'user' },
      });
      const rInst = await b.prisma.rangeInstance.create({
        data: {
          name: 'web-lab',
          ownerUserId: 'u-1',
          instanceMode: 'range',
          resourceSummary: { mode: 'opentofu', executionContext: execCtx },
          status: 'running',
        },
      });
      const sInst = await b.prisma.rangeInstance.create({
        data: {
          name: 'ubuntu',
          ownerUserId: 'u-1',
          instanceMode: 'single',
          resourceSummary: { mode: 'opentofu', executionContext: execCtx },
          status: 'running',
        },
      });
      const fInst = await b.prisma.rangeInstance.create({
        data: { name: 'failed', ownerUserId: 'u-1', instanceMode: 'range', status: 'create_failed' },
      });
      const rJob = await b.prisma.provisionJob.create({
        data: {
          rangeInstanceId: rInst.id,
          jobType: 'create',
          triggeredBy: 'u-1',
          status: 'succeeded',
          finishedAt: new Date('2026-07-16T02:00:00Z'),
        },
      });
      const sJob = await b.prisma.provisionJob.create({
        data: {
          rangeInstanceId: sInst.id,
          jobType: 'create',
          triggeredBy: 'u-1',
          status: 'succeeded',
          finishedAt: new Date('2026-07-16T07:00:00Z'),
        },
      });
      await b.prisma.provisionJob.create({
        data: {
          rangeInstanceId: fInst.id,
          jobType: 'create',
          triggeredBy: 'u-1',
          status: 'failed',
          finishedAt: new Date('2026-07-29T03:00:00Z'),
        },
      });
      const rLed = await createBillingLedgerResourceQuery(b.prisma, {
        cloudAccountUid: UID,
        regionId: 'cn-hangzhou',
        cloudResourceId: 'i-r',
        cloudResourceType: 'ecs',
        billingScope: 'user',
        ownerUserId: 'u-1',
        rangeInstanceId: rInst.id,
        sourceProvisionJobId: rJob.id,
        billingStartAt: new Date('2026-07-16T02:00:00Z'),
        tagsSnapshot: {},
      });
      const sLed = await createBillingLedgerResourceQuery(b.prisma, {
        cloudAccountUid: UID,
        regionId: 'cn-hangzhou',
        cloudResourceId: 'i-s',
        cloudResourceType: 'ecs',
        billingScope: 'user',
        ownerUserId: 'u-1',
        rangeInstanceId: sInst.id,
        sourceProvisionJobId: sJob.id,
        billingStartAt: new Date('2026-07-16T07:00:00Z'),
        tagsSnapshot: {},
      });
      const { ledger: pLed } = await createProvenBillingLedger(b.prisma, {
        cloudAccountUid: UID,
        regionId: 'cn-hangzhou',
        cloudResourceId: 'eip-1',
        cloudResourceType: 'eip',
        billingScope: 'platform',
        billingStartAt: new Date('2026-07-16T00:00:00Z'),
        tagsSnapshot: {},
      });
      const fLed = await createBillingLedgerResourceQuery(b.prisma, {
        cloudAccountUid: UID,
        regionId: 'cn-hangzhou',
        cloudResourceId: 'i-f',
        cloudResourceType: 'ecs',
        billingScope: 'user',
        ownerUserId: 'u-1',
        rangeInstanceId: fInst.id,
        billingStartAt: new Date('2026-07-29T00:00:00Z'),
        tagsSnapshot: {},
      });
      const mkItem = (
        l: BillingLedgerResourceRecord,
        date: string,
        billItem: string,
        amt: number,
        fp: string,
      ) => ({
        cloudAccountUid: UID,
        syncBatchId: 's',
        sourceFingerprint: fp,
        billCycle: date.slice(0, 7),
        billingDate: date,
        productCode: l.cloudResourceType,
        billItem,
        cloudResourceId: l.cloudResourceId,
        cloudResourceType: l.cloudResourceType,
        pretaxAmount: amt,
        currency: 'CNY',
        billingScope: l.billingScope,
        ownerUserId: l.ownerUserId,
        matchedLedgerId: l.id,
        rawPayload: { OwnerID: UID, Region: 'cn-hangzhou' },
      });
      await b.adminTx.replaceBillingDay({
        cloudProvider: 'alibaba_cloud',
        cloudAccountUid: UID,
        billingDate: '2026-07-16',
        lineItems: [
          mkItem(rLed, '2026-07-16', '=SUM(1,2)', 8.4, 'r'),
          mkItem(sLed, '2026-07-16', '\t@SUM(1)', -0.4, 's'),
          mkItem(sLed, '2026-07-16', 'Quoted "label",\ncontinued', 0, 'm'),
          mkItem(pLed, '2026-07-16', 'Adjustment', -0.75, 'p'),
        ],
        anomalies: [],
      });
      await b.adminTx.replaceBillingDay({
        cloudProvider: 'alibaba_cloud',
        cloudAccountUid: UID,
        billingDate: '2026-07-29',
        lineItems: [mkItem(fLed, '2026-07-29', 'ECS', 0.25, 'f')],
        anomalies: [],
      });

      expect(await svc.listUserGroups({ startAt: '2026-07-16', endAt: '2026-07-16' })).toMatchObject({
        total: 2,
        items: [
          expect.objectContaining({ id: sJob.id, kind: 'single_launch', pretaxAmount: -0.4 }),
          expect.objectContaining({ id: rJob.id, kind: 'range_launch', pretaxAmount: 8.4 }),
        ],
      });
      expect(await svc.listUsers({ startAt: '2026-07-16', endAt: '2026-07-16' })).toMatchObject({
        total: 2,
        items: [
          expect.objectContaining({ userId: 'u-1', pretaxAmount: 8, launchCount: 2 }),
          expect.objectContaining({ userId: 'u-2', pretaxAmount: 0 }),
        ],
      });
      expect(await svc.listUserGroups({ startAt: '2026-07-29', endAt: '2026-07-29' })).toMatchObject({
        total: 0,
        items: [],
      });
      expect(await svc.getSummary({ startAt: '2026-07-29', endAt: '2026-07-29' })).toMatchObject({
        totalPretaxAmount: 0,
        reconciliationIssues: [expect.objectContaining({ resourceType: 'unknown', resourceCount: 1 })],
      });

      for (const [idx, username] of ['=1+1', '+SUM(1)', '-SUM(1)', '@SUM(1)', ' \t=1+1', '\r=1+1'].entries())
        await b.prisma.platformUser.create({
          data: { id: `fx-${idx}`, username, loginUsername: `fx${idx}`, passwordHash: 'u', role: 'user' },
        });
      const usersCsv = await svc.exportUsersCsv({ startAt: '2026-07-16', endAt: '2026-07-16' });
      expect(usersCsv).toContain("fx-0,'=1+1,CNY,0,0");
      expect(usersCsv).toContain('fx-5,"\'\r=1+1",CNY,0,0');
      const itemsCsv = await svc.exportUserItemsCsv('u-1', { startAt: '2026-07-16', endAt: '2026-07-16' });
      expect(itemsCsv).toContain('ecs,"\'=SUM(1,2)",ecs,i-r,8.4,CNY');
      expect(itemsCsv).toContain("ecs,'\t@SUM(1),ecs,i-s,-0.4,CNY");
      expect(itemsCsv).toContain('ecs,"Quoted ""label"",\ncontinued",ecs,i-s,0,CNY');
      expect(itemsCsv).not.toContain("i-s,'-0.4");
      const platCsv = await svc.exportPlatformCsv({ startAt: '2026-07-16', endAt: '2026-07-16' });
      expect(platCsv).toContain('platformPretaxAmount,-0.75\n');
      expect(platCsv).not.toContain("'-0.75");
    });
  });
});

describe('Billing completeness-audit, lifecycle-v2, inventory-recovery & origin-repair', () => {
  const day = '2026-10-14';
  const scope = {
    cloudWorkspaceId: 'complete-billing-audit',
    provider: 'alibaba_cloud' as const,
    accountUid: UID,
    actorUserId: 'alice',
    isPlatformManager: true,
  };
  const ctx: any = { ...CONTEXT, cloudAccountContextId: 'test-context', defaultRegion: 'cn-beijing' };
  const raw = (overrides = {}) => ({
    OwnerID: UID,
    BillingDate: day,
    ProductCode: 'ecs',
    InstanceID: 'i-audit',
    Region: 'cn-beijing',
    Currency: 'CNY',
    PretaxAmount: 2,
    ...overrides,
  });
  const resp = (items: unknown[], overrides = {}) =>
    bssResp({ Items: items, TotalCount: items.length, ...overrides });
  const ev = (): BillingQueryEvidence => ({ requestIds: [], rowCount: 0, pageCount: 0, complete: false });

  beforeEach(() => jest.useFakeTimers().setSystemTime(new Date('2026-10-28T00:00:00Z')));

  it('enforces decimal precision, currency/foreign redaction, upload-bucket/render-failure statuses, scopes, targeted queries & archived history', async () =>
    runInCloudWorkspace(scope, async () => {
      const stub = createPrismaStub();
      await stub.prisma.platformUser.create({
        data: {
          id: 'alice',
          username: 'Alice',
          loginUsername: 'alice',
          role: 'user',
          passwordHash: 'fixture',
        },
      });
      const source = await createProvenBillingLedger(stub.prisma, {
        cloudAccountUid: UID,
        cloudResourceId: 'i-audit',
        cloudResourceType: 'ecs',
        regionId: 'cn-beijing',
        ownerUserId: 'alice',
        billingScope: 'user',
        billingStartAt: new Date(day),
      });
      const bss = new BillingBssClient(cfgSvc(ctx));
      const service = new BillingLifecycleService(stub.prisma, {
        units: async () => [],
        tasks: async () => [],
        settings: async () => ({ mode: 'resource', generation: 0 }),
      } as any);
      const sync = new BillingSyncService(stub.prisma, bss, cfgSvc(ctx), undefined, undefined, stub.adminTx);

      const r1 = ev();
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(resp([raw({ ProductCode: 'new_product', PretaxAmount: '3.125' })]));
      expect(
        (
          await bss.captureQuery(r1, async () =>
            sync.prepareScopedRows({
              context: ctx,
              billingDate: day,
              items: await bss.listDailyBillingItems({ billingDate: day, instanceId: 'i-audit' }, ctx),
            }),
          )
        ).issue?.code,
      ).toBe('ALLOCATION_PENDING');
      expect(r1.datasets).toMatchObject([
        { complete: true, rows: [{ ProductCode: 'new_product', PretaxAmount: '3.125' }] },
      ]);

      for (const [lit, ok] of [
        ['0.123456789012345678', true],
        ['0.1234567890123456789', false],
      ] as const) {
        const body = JSON.stringify({
          Success: true,
          Code: 'Success',
          RequestId: 'p',
          Data: {
            AccountID: UID,
            BillingCycle: '2026-10',
            TotalCount: 1,
            Items: [raw({ PretaxAmount: 'REP' })],
          },
        }).replace('"REP"', lit);
        jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(body));
        const q = bss.captureQuery(ev(), async () =>
          sync.prepareScopedRows({
            context: ctx,
            billingDate: day,
            items: await bss.listDailyBillingItems({ billingDate: day, instanceId: 'i-audit' }, ctx),
          }),
        );
        if (ok) await expect(q).resolves.toMatchObject({ groups: [{ items: [{ pretaxAmountExact: lit }] }] });
        else await expect(q).rejects.toThrow('precision');
      }

      const rFor = ev();
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(
          resp([raw({ Message: ctx.accessKeySecret }), raw({ OwnerID: 'foreign', InstanceID: 'i-foreign' })]),
        );
      await bss.captureQuery(rFor, () => bss.listDailyBillingItems({ billingDate: day }, ctx));
      expect(JSON.stringify(rFor.datasets)).not.toMatch(/fixture-secret|i-foreign|Message/);
      for (const c of ['', 'cny', 'bad currency'])
        await expect(
          sync.prepareScopedRows({ context: ctx, billingDate: day, items: [raw({ Currency: c })] }),
        ).rejects.toThrow('Currency');

      for (const [idx, amount] of [99999999999, 1e-18, -2e-18].entries()) {
        await seedLineItems(stub, [
          {
            cloudAccountUid: UID,
            syncBatchId: 'f',
            sourceFingerprint: `ex-${idx}`,
            billCycle: '2026-10',
            billingDate: day,
            productCode: 'ecs',
            billItem: 'fee',
            cloudResourceId: 'i-audit',
            cloudResourceType: 'ecs',
            pretaxAmount: amount,
            currency: 'CNY',
            billingScope: 'user',
            ownerUserId: 'alice',
            matchedLedgerId: source.ledger.id,
            rawPayload: { OwnerID: UID, Region: 'cn-beijing', InstanceID: 'i-audit' },
          },
        ]);
      }
      const exact = '99999999998.999999999999999999';
      expect((await service.list({ startAt: day, endAt: day })).filteredAmounts[0].pretaxAmountExact).toBe(
        exact,
      );
      expect(await new BillingService(stub.prisma).exportUsersCsv({ startAt: day, endAt: day })).toContain(
        exact,
      );

      await stub.prisma.imageImportJob.create({
        data: {
          id: 'upload-one',
          cloudAccountContextId: ctx.cloudAccountContextId,
          ownerUserId: 'alice',
          cloudAccountUid: UID,
          regionId: 'cn-beijing',
          displayName: 'u1',
          osType: 'linux',
          architecture: 'x86_64',
          bootMode: 'BIOS',
          imageFormat: 'qcow2',
          systemDiskSize: 40,
          imageImportBucket: 'existing-upload-bucket',
          objectKey: 'private-object-do-not-display',
          sourceFileName: 'f',
          sourceContentType: 'application/octet-stream',
          sourceSizeBytes: '1',
          uploadExpiresAt: new Date('2026-10-15T00:00:00Z'),
          status: 'importing',
          backingSnapshotIds: [],
          createdAt: new Date(day),
          uploadCompletedAt: new Date(day + 'T01:00:00Z'),
          temporaryObjectDeletedAt: new Date('2026-10-16T01:00:00Z'),
        },
      });
      const plat = await service.list({ startAt: day, endAt: '2026-10-16', view: 'platform' });
      expect(plat.items[0]).toMatchObject({
        kind: 'platform_import',
        reconciliationStatus: 'source_pending',
        issueMessage: '上传桶费用归属待核验',
      });
      expect(
        JSON.stringify(await service.detail(plat.items[0].id, { startAt: day, endAt: '2026-10-16' })),
      ).not.toContain('private-object-do-not-display');
      expect(
        (
          await runInCloudWorkspace({ ...scope, isPlatformManager: false, actorUserId: 'bob' }, () =>
            service.list({ startAt: day, endAt: '2026-10-16', view: 'platform' }),
          )
        ).items,
      ).toEqual([]);

      const at = new Date(day);
      const rej = await stub.prisma.rangeInstance.create({
        data: {
          name: 'rej',
          instanceMode: 'range',
          cloudProvider: 'alibaba_cloud',
          ownerUserId: 'alice',
          status: 'create_failed',
          createdAt: at,
        },
      });
      const rj = await stub.prisma.provisionJob.create({
        data: {
          rangeInstanceId: rej.id,
          jobType: 'create',
          triggeredBy: 'alice',
          status: 'failed',
          startedAt: at,
          finishedAt: at,
        },
      });
      await stub.prisma.rangeInstance.update({ where: { id: rej.id }, data: { lastJobId: rj.id } });
      await stub.prisma.provisionJobStepLog.create({
        data: {
          jobId: rj.id,
          stepName: 'render_template',
          status: 'failed',
          message: 'preflight',
          startedAt: at,
          finishedAt: at,
        },
      });
      await stub.prisma.provisionJobStepLog.create({
        data: {
          jobId: rj.id,
          stepName: 'range_resource_inventory',
          status: 'succeeded',
          message: JSON.stringify({
            version: 1,
            rangeInstanceId: rej.id,
            executionContext: {
              provider: 'alibaba_cloud',
              cloudAccountContextId: 'context',
              cloudAccountUid: UID,
              regionId: 'cn-beijing',
              zoneId: 'cn-beijing-h',
            },
            resources: {},
          }),
          startedAt: at,
          finishedAt: at,
        },
      });
      expect(
        (
          await service.list({
            startAt: day,
            endAt: '2026-10-22',
            view: 'user',
            billStatus: 'not_applicable',
          })
        ).items[0],
      ).toMatchObject({
        id: `instance:${rej.id}`,
        billingNotRequired: true,
        billingStatus: 'not_applicable',
      });

      expect(
        contiguousCoveredThrough(
          '2026-10-14',
          '2026-10-16',
          [
            { billingDate: new Date('2026-10-14'), state: 'issued', category: 'ecs' },
            { billingDate: new Date('2026-10-16'), state: 'issued', category: 'ecs' },
          ],
          ['ecs'],
        ),
      ).toBe('2026-10-14');
      expect(() =>
        assertDelegatedApiScopes('GET', '/admin/billing/entries', new Set(['billing:read'])),
      ).not.toThrow();
      expect(() =>
        assertDelegatedApiScopes('POST', '/admin/billing/reconcile', new Set(['billing:read'])),
      ).toThrow();
      expect(() =>
        assertDelegatedApiScopes('POST', '/admin/billing/reconciliation/mode', new Set(['billing:sync'])),
      ).toThrow();

      const ownership = jest
        .spyOn(diskCoverage, 'systemDiskBillingCoverage')
        .mockResolvedValue({ covered: new Set(), mappingPending: new Set(), parents: new Map() });
      const ls = ['d1', 'd2'].map((id) => ({
        ...source.ledger,
        id,
        cloudResourceId: `d-${id}`,
        cloudResourceType: 'disk' as const,
        tagsSnapshot: { CloudAccountContextId: 'ctx' },
      }));
      const data = {
        scope,
        settings: { mode: 'resource' },
        window: service.window({ startAt: day, endAt: day }),
        ledgers: ls,
        items: [],
        units: [],
        tasks: [],
        entries: [{ id: 'e1', resources: ls.map((r) => ({ ledgerId: r.id })) }],
        proof: { packedImages: [], imageImports: [], createdLedgerIds: new Set(ls.map((r) => r.id)) },
      };
      const rStore = { ensureUnits: jest.fn(), enqueue: jest.fn(), settings: async () => data.settings };
      await new BillingReconciliationService(
        rStore as any,
        { load: async () => data } as any,
        { rangeInstance: { findMany: jest.fn(async () => []) } } as any,
        {} as any,
        {} as any,
        {} as any,
      ).schedule({ startAt: day, endAt: day }, false);
      expect([ownership.mock.calls.length, rStore.enqueue.mock.calls.length]).toEqual([1, 2]);
      expect(
        billingAmounts([
          { currency: 'CNY', pretaxAmount: 1.5 },
          { currency: 'CNY', pretaxAmount: 0.25 },
        ]),
      ).toEqual([{ currency: 'CNY', pretaxAmount: 1.75 }]);

      const fetcher = jest.spyOn(global, 'fetch');
      fetcher.mockClear();
      fetcher.mockResolvedValueOnce(resp([{ ProductCode: 'ecs', InstanceID: 'i-original' }]));
      const evQ = ev();
      await bss.captureQuery(evQ, () =>
        bss.listDailyBillingItems({ billingDate: day, instanceId: 'i-original' }, ctx),
      );
      expect([
        new URL(String(fetcher.mock.calls[0][0])).searchParams.get('InstanceID'),
        evQ.complete,
      ]).toEqual(['i-original', true]);
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(resp([{ ProductCode: 'ecs', InstanceID: 'i-foreign' }]));
      await expect(
        bss.listDailyBillingItems({ billingDate: day, instanceId: 'i-original' }, ctx),
      ).rejects.toThrow('different resource');

      const src = {
        id: 'l1',
        cloudProvider: 'alibaba_cloud',
        cloudWorkspaceId: scope.cloudWorkspaceId,
        cloudAccountUid: UID,
        cloudResourceId: 'i-original',
        regionId: 'cn-beijing',
      } as any;
      const arch = {
        version: 1 as const,
        provider: 'alibaba_cloud' as const,
        cloudWorkspaceId: scope.cloudWorkspaceId,
        cloudAccountUid: UID,
        regionId: 'cn-beijing',
        sourceInstanceId: 'i-original',
        startAt: '2026-01-01T00:00:00Z',
        endAt: '2026-01-02T15:59:59Z',
        observedAt: '2026-01-03T16:30:00Z',
        requestIds: ['r1'],
        events: [
          {
            id: 'e1',
            time: '2026-01-01T00:00:00Z',
            name: 'CreateImage',
            type: 'ApiCall',
            failed: false,
            requestResourceIds: ['i-original'],
            responseResourceIds: ['m-owned'],
            resourceIds: ['i-original', 'm-owned'],
          },
        ],
      };
      const noFetch = jest.fn();
      expect(
        (
          await collectAliyunSnapshotHistory(
            { provider: 'alibaba_cloud', accountUid: UID, accessKeyId: 'f', accessKeySecret: 'f' },
            { sourceLedger: src, sourceCreatedAt: new Date(arch.startAt), billingDate: '2026-01-02' },
            { archivedHistory: arch, now: () => new Date('2026-10-28'), fetch: noFetch },
          )
        )?.events,
      ).toEqual(arch.events);
      expect(noFetch).not.toHaveBeenCalled();
      expect(
        await collectAliyunSnapshotHistory(
          { provider: 'alibaba_cloud', accountUid: UID, accessKeyId: 'f', accessKeySecret: 'f' },
          { sourceLedger: src, sourceCreatedAt: new Date(arch.startAt), billingDate: '2026-01-02' },
          { archivedHistory: { ...arch, cloudAccountUid: 'foreign' }, now: () => new Date('2026-10-28') },
        ),
      ).toBeNull();
    }));

  it('recovers failed creation receipts, repairs single-instance origin from official bills idempotently, and rejects mismatched/raced evidence', async () => {
    const rScope = {
      cloudWorkspaceId: 'billing-failure-recovery',
      provider: 'alibaba_cloud' as const,
      accountUid: 'owned-account',
      actorUserId: 'alice',
      isPlatformManager: true,
    };
    const rCtx = {
      provider: rScope.provider,
      cloudAccountUid: rScope.accountUid,
      cloudAccountContextId: 'original-context',
      regionId: 'cn-beijing',
      zoneId: 'cn-beijing-h',
    };
    async function mkRec() {
      const stub = createPrismaStub();
      const instance = await stub.prisma.rangeInstance.create({
        data: {
          name: 'partial',
          cloudProvider: rScope.provider,
          ownerUserId: 'alice',
          instanceMode: 'range',
          status: 'create_failed',
        },
      });
      const job = await stub.prisma.provisionJob.create({
        data: {
          rangeInstanceId: instance.id,
          jobType: 'create',
          triggeredBy: 'alice',
          status: 'failed',
          startedAt: new Date('2026-10-14T01:00:00Z'),
          finishedAt: new Date('2026-10-14T01:05:00Z'),
        },
      });
      const payload = {
        version: 1,
        cloudProvider: rScope.provider,
        cloudWorkspaceId: rScope.cloudWorkspaceId,
        rangeInstanceId: instance.id,
        sourceJobId: job.id,
        ownerUserId: 'alice',
        executionContext: rCtx,
        resources: [
          {
            type: 'ecs',
            id: 'i-partial',
            address: 'module.range.alicloud_instance.hosts["dc"]',
            providerResourceType: 'alicloud_instance',
            logicalKey: 'dc',
          },
        ],
      };
      const receipt = (ov: Record<string, unknown> = {}) =>
        stub.prisma.provisionJobStepLog.create({
          data: {
            jobId: job.id,
            stepName: 'range_resource_creation_receipt',
            status: 'succeeded',
            startedAt: new Date('2026-10-14T01:01:00Z'),
            finishedAt: new Date('2026-10-14T01:01:00Z'),
            message: JSON.stringify({ ...payload, ...ov }),
          },
        });
      return { prisma: stub.prisma, instance, job, receipt };
    }

    await runInCloudWorkspace(rScope, async () => {
      const f = await mkRec();
      await f.receipt();
      const rel = new Date('2026-10-14T02:00:00Z');
      const row = await createBillingLedgerResourceQuery(f.prisma, {
        cloudProvider: 'alibaba_cloud',
        cloudAccountUid: null,
        regionId: 'cn-beijing',
        cloudResourceId: 'i-partial',
        cloudResourceType: 'ecs',
        billingScope: 'user',
        ownerUserId: 'alice',
        rangeInstanceId: f.instance.id,
        sourceProvisionJobId: null,
        billingStartAt: f.job.startedAt!,
        releasedAt: rel,
        tagsSnapshot: { preserve: true },
      });
      expect(await recoverBillingInventories(f.prisma, rScope)).toBe(1);
      expect((await f.prisma.billingLedgerResource.findMany())[0]).toMatchObject({
        id: row.id,
        cloudAccountUid: rScope.accountUid,
        sourceProvisionJobId: f.job.id,
        releasedAt: rel,
      });
      expect((await loadPlatformBillingProof(f.prisma)).createdLedgerIds.has(row.id)).toBe(true);
      expect(await recoverBillingInventories(f.prisma, rScope)).toBe(0);
      for (const ov of [
        { cloudWorkspaceId: 'foreign' },
        { executionContext: { ...rCtx, cloudAccountUid: 'foreign' } },
        { ownerUserId: 'foreign' },
      ]) {
        const fm = await mkRec();
        await fm.receipt(ov);
        expect([
          await recoverBillingInventories(fm.prisma, rScope),
          (await fm.prisma.billingLedgerResource.findMany()).length,
        ]).toEqual([0, 0]);
      }
      const fd = await mkRec();
      await fd.receipt();
      await fd.prisma.rangeInstance.update({ where: { id: fd.instance.id }, data: { status: 'destroyed' } });
      await recoverBillingInventories(fd.prisma, rScope);
      expect((await fd.prisma.billingLedgerResource.findMany())[0]!.releasedAt).toBeNull();
    });

    const R_UID = 'billing-test-account';
    const R_DAY = '2026-10-09';
    const REGION = 'cn-hangzhou';
    const ZONE = 'cn-hangzhou-h';
    async function repairFixture() {
      jest.setSystemTime(new Date('2026-10-09T06:48:00Z'));
      const stub = createPrismaStub();
      const jobs = [];
      const ledgers = [];
      const rows: Record<string, unknown>[] = [];
      for (let i = 1; i <= 2; i++) {
        const inst = await stub.prisma.rangeInstance.create({
          data: {
            name: `tofu-${i}`,
            instanceMode: 'single',
            cloudProvider: 'alibaba_cloud',
            ownerUserId: 'owner',
            singleInstanceBatchId: 'batch',
            status: 'destroyed',
            singleInstanceConfig: {
              executionBackend: 'opentofu',
              cloudAccountUid: R_UID,
              cloudAccountContextId: 'frozen-context',
              regionId: REGION,
              zoneId: ZONE,
              hostKey: `host-${i}`,
              opentofuCreateJobId: null,
            } as SingleInstanceConfig,
          },
        });
        const job = await stub.prisma.provisionJob.create({
          data: { rangeInstanceId: inst.id, jobType: 'create', triggeredBy: 'owner', status: 'failed' },
        });
        const ledger = await createBillingLedgerResourceQuery(stub.prisma, {
          cloudProvider: 'alibaba_cloud',
          cloudAccountUid: R_UID,
          regionId: REGION,
          cloudResourceId: `i-owned-${i}`,
          cloudResourceType: 'ecs',
          billingScope: 'user',
          ownerUserId: 'owner',
          rangeInstanceId: inst.id,
          singleInstanceBatchId: 'batch',
          sourceProvisionJobId: null,
          billingStartAt: inst.createdAt,
          releasedAt: new Date('2026-10-09T07:00:00Z'),
        });
        const tags = {
          CreatedBy: 'cyber-range-platform',
          PlatformManaged: 'true',
          PlatformTagVersion: '1',
          CloudAccountUid: R_UID,
          CloudAccountContextId: 'frozen-context',
          PlatformHostKey: `host-${i}`,
          RangeInstanceId: inst.id,
          PlatformCreateJobId: job.id,
          SingleInstanceBatchId: 'batch',
          ExecutionBackend: 'opentofu',
          PlatformResourceType: 'ecs',
          PlatformScope: 'user',
          PlatformUserId: 'owner',
          BillingStartAt: R_DAY,
        };
        for (const [c, amount] of (i === 1
          ? ['0.002963352', '0.0002528', '0.012382578']
          : ['0.010663296', '0.044557344', '0.0003256']
        ).entries()) {
          rows.push({
            OwnerID: R_UID,
            BillAccountID: R_UID,
            BillingDate: R_DAY,
            ProductCode: 'ecs',
            InstanceID: ledger.cloudResourceId,
            Region: '华东1（杭州）',
            Zone: ZONE,
            Currency: 'CNY',
            PretaxAmount: amount,
            BillingItem: `c-${c}`,
            Tag: Object.entries(tags)
              .map(([k, v]) => `key:${k} value:${v}`)
              .join('; '),
          });
        }
        jobs.push(job);
        ledgers.push(ledger);
      }
      jest.setSystemTime(new Date('2026-10-12T01:00:00Z'));
      const service = new BillingSyncService(
        stub.prisma,
        { listDailyBillingItems: jest.fn(async () => rows) } as any,
        {
          getAccountContext: async () => ({
            provider: 'alibaba_cloud',
            accountUid: R_UID,
            accountUidResolved: true,
            defaultRegion: REGION,
          }),
        } as any,
        undefined,
        undefined,
        stub.adminTx,
      );
      return {
        stub,
        prisma: stub.prisma,
        jobs,
        ledgers,
        rows,
        sync: () => service.syncRange({ startAt: R_DAY, endAt: R_DAY }),
      };
    }

    const f1 = await repairFixture();
    await f1.sync();
    const bills = await listItems(f1.prisma);
    expect(bills).toHaveLength(6);
    expect(bills.reduce((s, r) => s + r.pretaxAmount, 0)).toBeCloseTo(0.07114497, 12);
    await f1.sync();
    for (const j of f1.jobs)
      expect(await f1.prisma.provisionJobStepLog.findMany({ where: { jobId: j.id } })).toHaveLength(1);

    const f2 = await repairFixture();
    f2.rows.splice(3);
    f2.rows[1].Zone = 'cn-beijing-a';
    await f2.sync();
    expect(await listItems(f2.prisma)).toEqual([]);

    const f3 = await repairFixture();
    f3.rows.splice(3);
    const cas = f3.stub.adminTx.repairBillingLedgerOrigin.bind(f3.stub.adminTx);
    jest.spyOn(f3.stub.adminTx, 'repairBillingLedgerOrigin').mockImplementation(async (inp) => {
      await f3.prisma.billingLedgerResource.update({
        where: { id: inp.expected.id },
        data: { sourceProvisionJobId: 'concurrent' },
      });
      return cas(inp);
    });
    await f3.sync();
    expect([
      (await f3.prisma.billingLedgerResource.findUnique({ where: { id: f3.ledgers[0].id } }))
        ?.sourceProvisionJobId,
      (await listItems(f3.prisma)).length,
    ]).toEqual(['concurrent', 0]);

    const f4 = await repairFixture();
    jest
      .spyOn(f4.stub.adminTx, 'repairBillingLedgerOrigin')
      .mockRejectedValue(new Error('atomic write failed'));
    await expect(f4.sync()).rejects.toThrow('atomic write failed');
    expect(await listItems(f4.prisma)).toEqual([]);
    expect(snapshotEvidence.readAliyunSnapshotEcsScope).toBeDefined();
  });
});
