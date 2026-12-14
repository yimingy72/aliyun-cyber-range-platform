import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';

import type { BillingLedgerResourceRecord } from '../src/admin/admin.repository';
import { BillingController } from '../src/admin/billing.controller';
import { BillingService } from '../src/admin/billing.service';
import { BillingSyncService } from '../src/admin/billing-sync.service';
import {
  estimateOpenStackLedgerDay,
  OPENSTACK_BILLING_ESTIMATE_LABEL,
  OPENSTACK_BILLING_SOURCE,
  OPENSTACK_PRICING_UNCONFIGURED_LABEL,
  type OpenStackPricingVersionRecord,
} from '../src/admin/openstack-billing-estimator';
import { OpenStackPricingService } from '../src/admin/openstack-pricing.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import {
  OPENSTACK_TEACHING_BILLING_NOTICE,
  readTeachingBilling,
} from '../src/teaching/teaching-billing-query';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

const OS_SCOPE = {
  cloudWorkspaceId: 'ws-os-billing-4b',
  provider: 'openstack' as const,
  accountUid: 'deadbeef:11111111-1111-4111-8111-111111111111',
  isPlatformManager: true,
  actorUserId: 'admin-1',
};

function makeVersion(
  overrides: Partial<OpenStackPricingVersionRecord> & { version: number; effectiveAt: Date },
): OpenStackPricingVersionRecord {
  return {
    id: `pv-${overrides.version}`,
    cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
    version: overrides.version,
    effectiveAt: overrides.effectiveAt,
    createdByUserId: 'admin-1',
    note: overrides.note ?? null,
    currency: 'CNY',
    flavorPricesJson: overrides.flavorPricesJson ?? { 'm1.medium': '1.000000' },
    defaultVcpuHourlyPrice: overrides.defaultVcpuHourlyPrice ?? '0.200000',
    defaultMemoryGbHourlyPrice: overrides.defaultMemoryGbHourlyPrice ?? '0.100000',
    cinderGbHourlyPrice: overrides.cinderGbHourlyPrice ?? '0.010000',
    floatingIpHourlyPrice: overrides.floatingIpHourlyPrice ?? '0.050000',
    swiftGbMonthlyPrice: overrides.swiftGbMonthlyPrice ?? '0.120000',
    containerPricingMode: overrides.containerPricingMode ?? 'host_share',
    containerCpuHourlyPrice: overrides.containerCpuHourlyPrice ?? '0.150000',
    containerMemoryGbHourlyPrice: overrides.containerMemoryGbHourlyPrice ?? '0.080000',
    containerHostHourlyPrice: overrides.containerHostHourlyPrice ?? '2.000000',
    chargeComputeWhenStopped: overrides.chargeComputeWhenStopped ?? false,
    createdAt: overrides.effectiveAt,
    updatedAt: overrides.effectiveAt,
  };
}

function makeLedger(
  overrides: Partial<BillingLedgerResourceRecord>,
): BillingLedgerResourceRecord {
  return {
    id: overrides.id ?? 'ledger-ecs-1',
    cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
    cloudProvider: 'openstack',
    cloudAccountUid: OS_SCOPE.accountUid,
    regionId: 'RegionOne',
    cloudResourceId: overrides.cloudResourceId ?? '22222222-2222-4222-8222-222222222222',
    cloudResourceType: overrides.cloudResourceType ?? 'ecs',
    billingScope: overrides.billingScope ?? 'user',
    ownerUserId: overrides.ownerUserId ?? 'learner-1',
    rangeInstanceId: overrides.rangeInstanceId ?? 'inst-1',
    singleInstanceBatchId: null,
    platformImageAssetId: null,
    sourceProvisionJobId: 'job-create-1',
    billingStartAt: overrides.billingStartAt ?? new Date('2026-12-01T00:00:00+08:00'),
    releasedAt: overrides.releasedAt ?? null,
    tagsSnapshot: overrides.tagsSnapshot ?? {
      CreatedBy: 'cyber-range-platform',
      PlatformManaged: 'true',
      PlatformScope: 'user',
      PlatformUserId: 'learner-1',
      RangeInstanceId: 'inst-1',
      FlavorName: 'm1.medium',
    },
    createdAt: overrides.createdAt ?? new Date('2026-12-01T00:00:00+08:00'),
    updatedAt: overrides.updatedAt ?? new Date('2026-12-01T00:00:00+08:00'),
  };
}

describe('OpenStack Stage 4B versioned pricing and internal cost estimation billing engine', () => {
  it('1) Price version switch: preserves historical billed days at v1 and splits mid-day transition accurately between v1 and v2', () => {
    const v1 = makeVersion({
      version: 1,
      effectiveAt: new Date('2026-12-01T00:00:00+08:00'),
      flavorPricesJson: { 'm1.medium': '1.000000' },
    });
    const v2 = makeVersion({
      version: 2,
      effectiveAt: new Date('2026-12-05T12:00:00+08:00'),
      flavorPricesJson: { 'm1.medium': '2.500000' },
    });
    const ledger = makeLedger({ billingStartAt: new Date('2026-12-01T00:00:00+08:00') });

    // Day 2026-12-04 (purely under v1): 24h * 1.0 = 24.000000, unaffected by adding v2 later!
    const dayBeforeV1Only = estimateOpenStackLedgerDay({
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      cloudAccountUid: OS_SCOPE.accountUid,
      syncBatchId: 'batch-1',
      billingDate: '2026-12-04',
      ledger,
      versions: [v1],
      metadata: { flavorName: 'm1.medium' },
      asOf: new Date('2026-12-10T00:00:00+08:00'),
    });
    const dayBeforeWithV2Added = estimateOpenStackLedgerDay({
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      cloudAccountUid: OS_SCOPE.accountUid,
      syncBatchId: 'batch-2',
      billingDate: '2026-12-04',
      ledger,
      versions: [v1, v2],
      metadata: { flavorName: 'm1.medium' },
      asOf: new Date('2026-12-10T00:00:00+08:00'),
    });
    expect(dayBeforeV1Only.lineItems).toHaveLength(1);
    expect(dayBeforeV1Only.lineItems[0].pretaxAmount).toBe(24);
    expect(dayBeforeWithV2Added.lineItems[0].pretaxAmount).toBe(24);
    expect((dayBeforeWithV2Added.lineItems[0].rawPayload as any).pricingVersion).toBe(1);

    // Day 2026-12-05 (mid-day switch at 12:00): 12h * 1.0 + 12h * 2.5 = 12 + 30 = 42
    const switchDay = estimateOpenStackLedgerDay({
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      cloudAccountUid: OS_SCOPE.accountUid,
      syncBatchId: 'batch-2',
      billingDate: '2026-12-05',
      ledger,
      versions: [v1, v2],
      metadata: { flavorName: 'm1.medium' },
      asOf: new Date('2026-12-10T00:00:00+08:00'),
    });
    expect(switchDay.lineItems).toHaveLength(2);
    expect(switchDay.lineItems[0].pretaxAmount).toBe(12);
    expect(switchDay.lineItems[1].pretaxAmount).toBe(30);

    // Day 2026-12-06 (purely under v2): 24h * 2.5 = 60
    const afterSwitch = estimateOpenStackLedgerDay({
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      cloudAccountUid: OS_SCOPE.accountUid,
      syncBatchId: 'batch-2',
      billingDate: '2026-12-06',
      ledger,
      versions: [v1, v2],
      metadata: { flavorName: 'm1.medium' },
      asOf: new Date('2026-12-10T00:00:00+08:00'),
    });
    expect(afterSwitch.lineItems).toHaveLength(1);
    expect(afterSwitch.lineItems[0].pretaxAmount).toBe(60);
  });

  it('2) os-stop, shelve, disk, floating IP, and container (host_share & quota) billing rules', () => {
    const vNoStopCharge = makeVersion({
      version: 1,
      effectiveAt: new Date('2026-12-01T00:00:00+08:00'),
      flavorPricesJson: { 'm1.large': '2.000000' },
      cinderGbHourlyPrice: '0.010000',
      floatingIpHourlyPrice: '0.050000',
      chargeComputeWhenStopped: false,
      containerPricingMode: 'host_share',
      containerHostHourlyPrice: '4.000000',
    });
    const vChargeOnStop = makeVersion({
      version: 2,
      effectiveAt: new Date('2026-12-01T00:00:00+08:00'),
      flavorPricesJson: { 'm1.large': '2.000000' },
      chargeComputeWhenStopped: true,
      containerPricingMode: 'quota',
      containerCpuHourlyPrice: '0.250000',
      containerMemoryGbHourlyPrice: '0.100000',
    });

    const ecsLedger = makeLedger({ cloudResourceType: 'ecs' });
    const diskLedger = makeLedger({ id: 'ledger-disk-1', cloudResourceType: 'disk', cloudResourceId: '33333333-3333-4333-8333-333333333333' });
    const fipLedger = makeLedger({ id: 'ledger-fip-1', cloudResourceType: 'eip', cloudResourceId: '44444444-4444-4444-8444-444444444444' });

    // 6h running, 12h stopped (os-stop), 6h shelved
    const stateIntervals = [
      { startAt: new Date('2026-12-02T00:00:00+08:00'), endAt: new Date('2026-12-02T06:00:00+08:00'), state: 'running' as const },
      { startAt: new Date('2026-12-02T06:00:00+08:00'), endAt: new Date('2026-12-02T18:00:00+08:00'), state: 'stopped' as const },
      { startAt: new Date('2026-12-02T18:00:00+08:00'), endAt: new Date('2026-12-03T00:00:00+08:00'), state: 'shelved' as const },
    ];

    // Default chargeComputeWhenStopped=false: only 6h running * 2.0 = 12
    const computeDefault = estimateOpenStackLedgerDay({
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      cloudAccountUid: OS_SCOPE.accountUid,
      syncBatchId: 'batch-1',
      billingDate: '2026-12-02',
      ledger: ecsLedger,
      versions: [vNoStopCharge],
      metadata: { flavorName: 'm1.large', stateIntervals },
      asOf: new Date('2026-12-10T00:00:00+08:00'),
    });
    expect(computeDefault.lineItems[0].pretaxAmount).toBe(12);

    // chargeComputeWhenStopped=true: (6h running + 12h stopped) * 2.0 = 36; 6h shelved = 0
    const computeChargeStopped = estimateOpenStackLedgerDay({
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      cloudAccountUid: OS_SCOPE.accountUid,
      syncBatchId: 'batch-1',
      billingDate: '2026-12-02',
      ledger: ecsLedger,
      versions: [vChargeOnStop],
      metadata: { flavorName: 'm1.large', stateIntervals },
      asOf: new Date('2026-12-10T00:00:00+08:00'),
    });
    expect(computeChargeStopped.lineItems[0].pretaxAmount).toBe(36);

    // Cinder 50GB disk still bills full 24h even while VM stopped/shelved: 50 * 0.01 * 24 = 12
    const diskEst = estimateOpenStackLedgerDay({
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      cloudAccountUid: OS_SCOPE.accountUid,
      syncBatchId: 'batch-1',
      billingDate: '2026-12-02',
      ledger: diskLedger,
      versions: [vNoStopCharge],
      metadata: { diskSizeGb: 50 },
      asOf: new Date('2026-12-10T00:00:00+08:00'),
    });
    expect(diskEst.lineItems[0].pretaxAmount).toBe(12);

    // Floating IP bills full 24h: 0.05 * 24 = 1.2
    const fipEst = estimateOpenStackLedgerDay({
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      cloudAccountUid: OS_SCOPE.accountUid,
      syncBatchId: 'batch-1',
      billingDate: '2026-12-02',
      ledger: fipLedger,
      versions: [vNoStopCharge],
      asOf: new Date('2026-12-10T00:00:00+08:00'),
    });
    expect(fipEst.lineItems[0].pretaxAmount).toBe(1.2);

    // Container billing: host_share (host 4.0 / 4 containers * 10h = 10.0) vs quota (2 CPU * 0.25 + 4GB * 0.10 = 0.9/h * 10h = 9.0)
    const ctrLedger = makeLedger({
      id: 'ledger-ctr-1',
      cloudResourceType: 'container_instance',
      cloudResourceId: 'ctr-001',
      billingStartAt: new Date('2026-12-02T00:00:00+08:00'),
      releasedAt: new Date('2026-12-02T10:00:00+08:00'),
    });
    const hostShareEst = estimateOpenStackLedgerDay({
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      cloudAccountUid: OS_SCOPE.accountUid,
      syncBatchId: 'batch-1',
      billingDate: '2026-12-02',
      ledger: ctrLedger,
      versions: [vNoStopCharge],
      metadata: { containerHostShareCount: 4 },
      asOf: new Date('2026-12-10T00:00:00+08:00'),
    });
    expect(hostShareEst.lineItems[0].pretaxAmount).toBe(10);

    const quotaEst = estimateOpenStackLedgerDay({
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      cloudAccountUid: OS_SCOPE.accountUid,
      syncBatchId: 'batch-1',
      billingDate: '2026-12-02',
      ledger: ctrLedger,
      versions: [vChargeOnStop],
      metadata: { containerCpuLimit: 2, containerMemoryGb: 4 },
      asOf: new Date('2026-12-10T00:00:00+08:00'),
    });
    expect(quotaEst.lineItems[0].pretaxAmount).toBe(9);
  });

  it('3) Unconfigured pricing returns pricingStatus=unconfigured without errors in sync, summary, and CSV export', async () => {
    const repo = createMemoryAdminRepository();
    const pricingStore: any[] = [];
    const prismaMock = {
      openStackPricingVersion: {
        findMany: jest.fn(async () => pricingStore),
        findFirst: jest.fn(async () => pricingStore[0] ?? null),
        create: jest.fn(),
      },
      platformAuditEvent: { create: jest.fn(async () => ({})) },
    };
    const pricingService = new OpenStackPricingService(prismaMock as any);
    const bssClient = { listDailyBillingItems: jest.fn() };
    const systemConfig = {
      getExecutionAccountContext: jest.fn(async () => ({
        provider: 'openstack',
        accountUid: OS_SCOPE.accountUid,
        accountUidResolved: true,
      })),
    };
    const syncService = new BillingSyncService(repo, bssClient as any, systemConfig as any, undefined, pricingService);
    const billingService = new BillingService(repo, pricingService);

    await runInCloudWorkspace(OS_SCOPE, async () => {
      const pricing = await pricingService.listPricing();
      expect(pricing.pricingStatus).toBe('unconfigured');
      expect(pricing.pricingStatusLabel).toBe(OPENSTACK_PRICING_UNCONFIGURED_LABEL);
      expect(pricing.currentVersion).toBeNull();

      const synced = await syncService.syncRange({ startAt: '2026-12-01', endAt: '2026-12-02' });
      expect(synced).toMatchObject({
        billingSource: OPENSTACK_BILLING_SOURCE,
        pricingStatus: 'unconfigured',
        importedLineItems: 0,
      });
      expect(bssClient.listDailyBillingItems).not.toHaveBeenCalled();

      const summary = await billingService.getSummary({ startAt: '2026-12-01', endAt: '2026-12-02' });
      expect((summary as any).billingSource).toBe(OPENSTACK_BILLING_SOURCE);
      expect((summary as any).pricingStatus).toBe('unconfigured');
      expect((summary as any).pricingStatusLabel).toBe(OPENSTACK_PRICING_UNCONFIGURED_LABEL);

      const csv = await billingService.exportPlatformCsv({ startAt: '2026-12-01', endAt: '2026-12-02' });
      expect(csv).toContain('billingSource,internal_estimate');
      expect(csv).toContain('pricingStatus,unconfigured');
    });
  });

  it('4) Teaching billing (classes / learners / items) aggregates OpenStack internal estimates with configured status', async () => {
    const ledgerId = 'os-teach-ledger-1';
    const resourceId = '22222222-2222-4222-8222-222222222222';
    const billingDate = new Date('2026-12-10T00:00:00.000Z');
    const feeRow = {
      id: 'fee-os-1',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      cloudProvider: 'openstack',
      cloudAccountUid: OS_SCOPE.accountUid,
      syncBatchId: 'billing-sync:openstack:2026-12-10',
      sourceFingerprint: 'fp-os-1',
      billCycle: '2026-12',
      billingDate,
      productCode: 'openstack_compute',
      productDetail: 'OpenStack Nova 计算实例',
      billItem: '云主机内部估算 (v1)',
      cloudResourceId: resourceId,
      cloudResourceType: 'ecs',
      pretaxAmount: new Prisma.Decimal('18.500000'),
      currency: 'CNY',
      billingScope: 'user',
      ownerUserId: 'learner-1',
      matchedLedgerId: ledgerId,
      rawPayload: {
        __platformCloudProvider: 'openstack',
        __platformBillingSource: 'internal_estimate',
        billingSource: 'internal_estimate',
        pricingVersion: 1,
        billingDate: '2026-12-10',
        regionId: 'RegionOne',
        cloudResourceId: resourceId,
        cloudResourceType: 'ecs',
      },
      financialGroupKey: null,
      revisionId: null,
      createdAt: billingDate,
      updatedAt: billingDate,
    };

    const queryRaw = jest
      .fn()
      .mockResolvedValueOnce([{ count: 1, groups: [{ classId: 'class-os-1', learnerId: null }] }])
      .mockResolvedValueOnce([
        {
          instanceId: 'inst-os-teach-1',
          instanceName: 'Lab VM',
          createdAt: new Date('2026-12-10T00:00:00Z'),
          round: 1,
          taskId: 'task-1',
          taskTitle: 'OpenStack Practical',
          classId: 'class-os-1',
          className: 'Class A',
          learnerId: 'learner-1',
          username: 'stu01',
          questionTitle: 'Q1',
          owned: true,
        },
      ])
      .mockResolvedValueOnce([
        {
          ...makeLedger({
            id: ledgerId,
            rangeInstanceId: 'inst-os-teach-1',
            ownerUserId: 'learner-1',
            cloudResourceId: resourceId,
            tagsSnapshot: {
              RangeInstanceId: 'inst-os-teach-1',
              PlatformUserId: 'learner-1',
              PlatformScope: 'user',
            },
          }),
          instanceId: 'inst-os-teach-1',
          sourceValid: true,
          currentBirth: new Date('2026-12-10T00:00:00Z'),
        },
      ]);

    const tx = {
      cloudWorkspace: { findUnique: jest.fn(async () => ({ provider: 'openstack' })) },
      openStackPricingVersion: { count: jest.fn(async () => 1) },
      $queryRaw: queryRaw,
      billingLineItem: { findMany: jest.fn(async () => [feeRow]) },
      billingCoverageUnit: { findMany: jest.fn(async () => []) },
      billingReconcileTask: { findMany: jest.fn(async () => []) },
    };

    const page = await readTeachingBilling(
      tx as any,
      { workspaceId: OS_SCOPE.cloudWorkspaceId, classIds: ['class-os-1'] },
      { view: 'classes', page: 1, pageSize: 20 },
    );

    expect(page.billingMode).toBe('internal_estimate');
    expect(page.billingSource).toBe(OPENSTACK_BILLING_SOURCE);
    expect(page.pricingStatus).toBe('configured');
    expect(page.notice).toBe(OPENSTACK_TEACHING_BILLING_NOTICE);
    expect(page.total).toBe(1);
    expect(page.items[0]).toMatchObject({
      classId: 'class-os-1',
      className: 'Class A',
      lineCount: 1,
      amounts: [{ currency: 'CNY', amount: '18.5' }],
    });
  });

  it('5) Role isolation & immutability: only admins may create pricing versions, teachers/learners get 403, and backdating effectiveAt is blocked', async () => {
    const stored: any[] = [];
    const auditCreates: any[] = [];
    const prismaMock = {
      openStackPricingVersion: {
        findMany: jest.fn(async () => [...stored].sort((a, b) => b.version - a.version)),
        findFirst: jest.fn(async () => stored[stored.length - 1] ?? null),
        create: jest.fn(async ({ data }: any) => {
          const row = {
            id: `pv-${data.version}`,
            ...data,
            createdAt: new Date(),
            updatedAt: new Date(),
          };
          stored.push(row);
          return row;
        }),
      },
      platformAuditEvent: {
        create: jest.fn(async ({ data }: any) => {
          auditCreates.push(data);
          return data;
        }),
      },
    };

    const pricingService = new OpenStackPricingService(prismaMock as any);
    const controller = new BillingController({} as any, {} as any, undefined, undefined, pricingService);

    await runInCloudWorkspace(OS_SCOPE, async () => {
      // Teacher -> 403
      await expect(
        controller.createOpenStackPricing(
          { flavorPricesJson: { 'm1.small': '0.5' } },
          { adminUser: { id: 'teacher-1', username: 'teacher', role: 'user', isPlatformManager: false } } as any,
        ),
      ).rejects.toThrow(ForbiddenException);

      // Learner -> 403
      await expect(
        controller.createOpenStackPricing(
          { flavorPricesJson: { 'm1.small': '0.5' } },
          { adminUser: { id: 'learner-1', username: 'stu', role: 'user', isPlatformManager: false } } as any,
        ),
      ).rejects.toThrow(ForbiddenException);

      // Admin succeeds + writes audit log
      const v1 = await controller.createOpenStackPricing(
        {
          effectiveAt: '2026-12-10T00:00:00Z',
          flavorPricesJson: { 'm1.small': '0.5' },
          cinderGbHourlyPrice: '0.01',
          floatingIpHourlyPrice: '0.05',
          note: 'Initial OpenStack internal pricing',
        },
        { adminUser: { id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true } } as any,
      );
      expect(v1.version).toBe(1);
      expect(v1.flavorPricesJson).toEqual({ 'm1.small': '0.5' });
      expect(auditCreates).toHaveLength(1);
      expect(auditCreates[0].action).toBe('openstack.pricing.version_create');

      // Backdating effectiveAt before v1 is rejected with 409 ConflictException
      await expect(
        controller.createOpenStackPricing(
          {
            effectiveAt: '2026-12-09T00:00:00Z',
            flavorPricesJson: { 'm1.small': '0.2' },
          },
          { adminUser: { id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true } } as any,
        ),
      ).rejects.toThrow(ConflictException);

      // Forward effectiveAt creates v2 without mutating v1
      const v2 = await controller.createOpenStackPricing(
        {
          effectiveAt: new Date(Date.now() + 60_000).toISOString(),
          flavorPricesJson: { 'm1.small': '0.8' },
        },
        { adminUser: { id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true } } as any,
      );
      expect(v2.version).toBe(2);
      const listed = await controller.getOpenStackPricing();
      expect(listed.pricingStatus).toBe('configured');
      expect(listed.billingSourceLabel).toBe(OPENSTACK_BILLING_ESTIMATE_LABEL);
      expect(listed.versions).toHaveLength(2);
    });
  });
});
