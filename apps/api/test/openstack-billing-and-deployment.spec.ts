import 'reflect-metadata';
import fs from 'node:fs/promises';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type * as https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { BadRequestException, ConflictException, ForbiddenException, ValidationPipe } from '@nestjs/common';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';

import { BillingController } from '../src/admin/billing.controller';
import { BillingLifecycleService } from '../src/admin/billing-lifecycle.service';
import { loadPlatformBillingProof } from '../src/admin/billing-platform-scope';
import { BillingService, platformBillingItems } from '../src/admin/billing.service';
import { BillingSyncService } from '../src/admin/billing-sync.service';
import { billingDayText } from '../src/admin/billing-window';
import { BackupBucketDto, SaveCloudAccountContextDto } from '../src/admin/dto/cloud-account-context.dto';
import {
  billingDayBoundsUtc,
  estimateOpenStackLedgerDay,
  extractOpenStackLedgerMetadata,
  OPENSTACK_BILLING_ESTIMATE_LABEL,
  OPENSTACK_BILLING_SOURCE,
  OPENSTACK_PRICING_UNCONFIGURED_LABEL,
  resolveContainerLeaseQuota,
} from '../src/admin/openstack-billing-estimator';
import { OpenStackClient, clearOpenStackTokenCache } from '../src/admin/openstack-client';
import { OpenStackPricingService } from '../src/admin/openstack-pricing.service';
import { sanitizeOpenStackProviderConfig } from '../src/admin/openstack-types';
import { PlatformBackupService } from '../src/admin/platform-backup.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { resolveOpenStackWorkerIntervalMs } from '../src/billing-worker-main';
import { createBillingLedgerResourceQuery } from '../src/database/admin-queries';
import { listBillingLineItemsQuery } from '../src/database/admin-transactions.service';
import {
  ContainerHostBootstrapController,
  ContainerHostPoolPersistenceService,
  ContainerHostPoolService,
  DockerMtlsClient,
  HostBootstrapTokenService,
  RealOpenStackContainerHostDriver,
  VNC_PROXY_COOKIE_NAME,
  VncProxyAuthService,
  parseAndValidateVncUpstream,
  resolveContainerHostBootTimeoutMs,
  resolveDockerApiTimeoutMs,
  resolveDockerImageTimeoutMs,
  type ContainerHostRecord,
  type PoolInfrastructureContract,
} from '../src/container-runtime';
import {
  buildOpenStackRootWrapperFiles,
  buildRootWrapperFiles,
  renderOpenStackProviderBlock,
} from '../src/provisioning/root-wrapper-template';
import {
  buildOpenStackSingleInstanceBatchRootWrapperFiles,
  buildOpenStackSingleInstanceNetworkRootWrapperFiles,
  buildSingleInstanceRootWrapperFiles,
} from '../src/provisioning/single-instance-root-wrapper-template';
import {
  OPENSTACK_TEACHING_BILLING_NOTICE,
  readTeachingBilling,
} from '../src/teaching/teaching-billing-query';
import { createPrismaStub } from './support/prisma-stub';
import { saveEnv } from './support/aliyun-harness';
import {
  createMockExpressResponse,
  DUMMY_SERVER_CERT,
  DUMMY_SERVER_KEY,
  makeOpenStackLedger as makeLedger,
  makeOpenStackPricingVersion as makeVersion,
  VALID_TEST_CA_CERT as DUMMY_CA_CERT,
} from './support/openstack-harness';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const OS_SCOPE = {
  cloudWorkspaceId: 'ws-os-billing-4b',
  provider: 'openstack' as const,
  accountUid: 'deadbeef:11111111-1111-4111-8111-111111111111',
  isPlatformManager: true,
  actorUserId: 'admin-1',
};
const ADMIN_USER = { id: 'admin-1', username: 'admin', role: 'admin' as const, isPlatformManager: true };

const mkSyncSvc = (
  prisma: any,
  adminTx: any,
  versions: any[] | (() => any[]),
  persist?: any,
  defaultRegion = 'RegionOne',
) =>
  new BillingSyncService(
    prisma,
    {} as any,
    {
      getExecutionAccountContext: async () => ({
        provider: 'openstack',
        accountUid: OS_SCOPE.accountUid,
        accountUidResolved: true,
        defaultRegion,
      }),
    } as any,
    { listVersionsForWorkspace: async () => (typeof versions === 'function' ? versions() : versions) } as any,
    persist,
    adminTx,
  );

describe('OpenStack Billing, Pricing, Separated Deployment & Remote Hardening', () => {
  afterEach(() => {
    clearOpenStackTokenCache();
    jest.restoreAllMocks();
  });

  describe('1. Versioned pricing, cost estimator, today sync, teaching billing & RBAC', () => {
    it('splits mid-day pricing transitions, applies stop/shelve/disk/FIP/container rules & deducts stopped container intervals (P1-3)', () => {
      const v1 = makeVersion({
        version: 1,
        effectiveAt: new Date('2026-12-01T00:00:00+08:00'),
        flavorPricesJson: { 'm1.medium': '1.000000', 'm1.large': '2.000000' },
        containerHostHourlyPrice: '4.000000',
      });
      const v2 = makeVersion({
        version: 2,
        effectiveAt: new Date('2026-12-05T12:00:00+08:00'),
        flavorPricesJson: { 'm1.medium': '2.500000', 'm1.large': '2.000000' },
        chargeComputeWhenStopped: true,
        containerPricingMode: 'quota',
        containerCpuHourlyPrice: '0.250000',
        containerMemoryGbHourlyPrice: '0.100000',
      });
      const ledger = makeLedger({});
      const asOf = new Date('2026-12-11T00:00:00+08:00');
      const est = (billingDate: string, versions: any[], metadata: any, l = ledger) =>
        estimateOpenStackLedgerDay({
          cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
          cloudAccountUid: OS_SCOPE.accountUid,
          syncBatchId: 'b1',
          billingDate,
          ledger: l,
          versions,
          metadata,
          asOf,
        });

      expect(est('2026-12-04', [v1, v2], { flavorName: 'm1.medium' }).lineItems[0].pretaxAmount).toBe(24);
      expect(
        est('2026-12-05', [v1, v2], { flavorName: 'm1.medium' }).lineItems.map((i) => i.pretaxAmount),
      ).toEqual([12, 30]);

      const stateIntervals = [
        {
          startAt: new Date('2026-12-02T00:00:00+08:00'),
          endAt: new Date('2026-12-02T06:00:00+08:00'),
          state: 'running' as const,
        },
        {
          startAt: new Date('2026-12-02T06:00:00+08:00'),
          endAt: new Date('2026-12-02T18:00:00+08:00'),
          state: 'stopped' as const,
        },
        {
          startAt: new Date('2026-12-02T18:00:00+08:00'),
          endAt: new Date('2026-12-03T00:00:00+08:00'),
          state: 'shelved' as const,
        },
      ];
      expect(
        est('2026-12-02', [v1], { flavorName: 'm1.large', stateIntervals }).lineItems[0].pretaxAmount,
      ).toBe(12);
      expect(
        est('2026-12-02', [{ ...v2, effectiveAt: new Date('2026-12-01T00:00:00+08:00') }], {
          flavorName: 'm1.large',
          stateIntervals,
        }).lineItems[0].pretaxAmount,
      ).toBe(36);
      expect(
        est('2026-12-02', [v1], { diskSizeGb: 50 }, makeLedger({ id: 'd1', cloudResourceType: 'disk' }))
          .lineItems[0].pretaxAmount,
      ).toBe(12);
      expect(
        est('2026-12-02', [v1], {}, makeLedger({ id: 'f1', cloudResourceType: 'eip' })).lineItems[0]
          .pretaxAmount,
      ).toBe(1.2);

      // Container host_share vs quota vs stopped interval deduction
      const ctrLedger = makeLedger({
        id: 'c1',
        cloudResourceType: 'container_instance',
        cloudResourceId: 'container:c1',
        billingStartAt: new Date('2026-12-10T00:00:00+08:00'),
        releasedAt: new Date('2026-12-11T00:00:00+08:00'),
        tagsSnapshot: {
          ContainerCpuLimit: 1,
          ContainerMemoryGb: 0,
          ContainerStateHistory: [
            { state: 'running', at: '2026-12-10T00:00:00+08:00' },
            { state: 'stopped', at: '2026-12-10T06:00:00+08:00' },
            { state: 'running', at: '2026-12-10T18:00:00+08:00' },
          ],
        },
      });
      const ctrEst = est(
        '2026-12-10',
        [
          makeVersion({
            version: 1,
            effectiveAt: new Date('2026-12-01T00:00:00Z'),
            containerPricingMode: 'quota',
            containerCpuHourlyPrice: '1.0000',
            containerMemoryGbHourlyPrice: '0',
          }),
        ],
        extractOpenStackLedgerMetadata(ctrLedger),
        ctrLedger,
      );
      expect(Number(ctrEst.lineItems[0].pretaxAmount)).toBeCloseTo(12, 4);
    });

    it('handles unconfigured pricing, worker intervals, today sync + locked historical day preservation, teaching billing, CSV header order & pricing RBAC/immutability', async () => {
      expect(resolveOpenStackWorkerIntervalMs({ OPENSTACK_BILLING_ESTIMATE_INTERVAL_MS: '60000' })).toBe(
        60000,
      );
      expect(resolveOpenStackWorkerIntervalMs({ BILLING_SYNC_INTERVAL_MS: '0' })).toBe(0);
      expect(resolveOpenStackWorkerIntervalMs({})).toBe(3_600_000);

      // Unconfigured pricing & CSV header order (P2-5)
      await runInCloudWorkspace(OS_SCOPE, async () => {
        const { prisma, adminTx } = createPrismaStub();
        const pricingSvc = new OpenStackPricingService({
          openStackPricingVersion: {
            findMany: jest.fn(async () => []),
            findFirst: jest.fn(async () => null),
            create: jest.fn(),
          },
          platformAuditEvent: { create: jest.fn() },
        } as any);
        const bss = { listDailyBillingItems: jest.fn() };
        const syncSvc = new BillingSyncService(
          prisma,
          bss as any,
          {
            getExecutionAccountContext: jest.fn(async () => ({
              provider: 'openstack',
              accountUid: OS_SCOPE.accountUid,
              accountUidResolved: true,
            })),
          } as any,
          pricingSvc,
          undefined,
          adminTx,
        );
        const billingSvc = new BillingService(prisma, pricingSvc);

        expect((await pricingSvc.listPricing()).pricingStatusLabel).toBe(
          OPENSTACK_PRICING_UNCONFIGURED_LABEL,
        );
        expect(await syncSvc.syncRange({ startAt: '2026-12-01', endAt: '2026-12-02' })).toMatchObject({
          billingSource: OPENSTACK_BILLING_SOURCE,
          pricingStatus: 'unconfigured',
          importedLineItems: 0,
        });
        expect(bss.listDailyBillingItems).not.toHaveBeenCalled();
        expect(await billingSvc.exportPlatformCsv({ startAt: '2026-12-01', endAt: '2026-12-02' })).toContain(
          'pricingStatus,unconfigured',
        );

        const failingCtrl = new BillingController(
          {
            exportPlatformCsv: jest.fn().mockRejectedValue(new ConflictException('fail')),
            exportUsersCsv: jest.fn().mockRejectedValue(new ConflictException('fail')),
            exportUserItemsCsv: jest.fn().mockRejectedValue(new ConflictException('fail')),
          } as any,
          {} as any,
        );
        const failedRes = { setHeader: jest.fn() };
        await expect(failingCtrl.exportPlatformCsv({} as any, failedRes as any)).rejects.toThrow(
          ConflictException,
        );
        expect(failedRes.setHeader).not.toHaveBeenCalled();

        // Today sync preserves yesterday's locked historical record (P0-6)
        const today = new Date();
        const yesterdayText = new Date(today.getTime() - 86_400_000).toISOString().slice(0, 10);
        await adminTx.replaceBillingDay({
          cloudProvider: 'openstack',
          cloudAccountUid: OS_SCOPE.accountUid,
          billingDate: yesterdayText,
          lineItems: [
            {
              cloudProvider: 'openstack',
              cloudAccountUid: OS_SCOPE.accountUid,
              syncBatchId: 'locked',
              sourceFingerprint: 'fp-l',
              billingDate: new Date(`${yesterdayText}T00:00:00Z`),
              billCycle: yesterdayText.slice(0, 7),
              cloudResourceId: 'srv-old',
              cloudResourceType: 'ecs',
              billingScope: 'user',
              ownerUserId: 'u1',
              productCode: 'openstack_compute',
              productDetail: 'Nova',
              billItem: 'Locked',
              currency: 'CNY',
              pretaxAmount: 9.99,
              rawPayload: { billingSource: 'internal_estimate' },
            },
          ],
          anomalies: [],
        });
        const liveSync = mkSyncSvc(
          prisma,
          adminTx,
          [
            makeVersion({
              version: 1,
              effectiveAt: new Date(today.getTime() - 3 * 86_400_000),
              containerPricingMode: 'quota',
              containerCpuHourlyPrice: '2',
              containerMemoryGbHourlyPrice: '0',
            }),
          ],
          {
            listLeasesForBilling: jest.fn(async () => [
              {
                id: 'l1',
                cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
                hostPoolNodeId: null,
                hostKey: 'h1',
                leaseKind: 'single_isolated',
                instanceId: 'ctr-1',
                ownerUserId: 'u1',
                deploymentDetails: {
                  cpuLimit: 1,
                  memoryLimitMb: 512,
                  stateHistory: [
                    { state: 'running', at: new Date(today.getTime() - 2 * 3_600_000).toISOString() },
                  ],
                },
                reservedPortIds: [],
                externalAccess: {},
                billingStartAt: new Date(today.getTime() - 2 * 3_600_000),
                billingEndAt: null,
                status: 'active',
                releasedAt: null,
                createdAt: today,
                updatedAt: today,
              },
            ]),
          },
        );
        expect((await liveSync.syncRecentDays(2)).importedLineItems).toBeGreaterThanOrEqual(1);
        const allItems = await listBillingLineItemsQuery(prisma, {
          cloudProvider: 'openstack',
          cloudAccountUid: OS_SCOPE.accountUid,
        });
        expect(
          Number(
            allItems.find((i) => i.billingDate.toISOString().slice(0, 10) === yesterdayText)!.pretaxAmount,
          ),
        ).toBeCloseTo(9.99, 4);
        expect(allItems.some((i) => i.cloudResourceId === 'container:l1')).toBe(true);
      });

      // Teaching billing aggregation
      const billingDate = new Date('2026-12-10T00:00:00Z');
      const tx = {
        cloudWorkspace: { findUnique: jest.fn(async () => ({ provider: 'openstack' })) },
        openStackPricingVersion: { count: jest.fn(async () => 1) },
        $queryRaw: jest
          .fn()
          .mockResolvedValueOnce([{ count: 1, groups: [{ classId: 'c1', learnerId: null }] }])
          .mockResolvedValueOnce([
            {
              instanceId: 'i1',
              instanceName: 'Lab',
              createdAt: billingDate,
              round: 1,
              taskId: 't1',
              taskTitle: 'OS',
              classId: 'c1',
              className: 'Class A',
              learnerId: 'l1',
              username: 'stu',
              questionTitle: 'Q1',
              owned: true,
            },
          ])
          .mockResolvedValueOnce([
            {
              ...makeLedger({ id: 'lg1', rangeInstanceId: 'i1', ownerUserId: 'l1' }),
              instanceId: 'i1',
              sourceValid: true,
              currentBirth: billingDate,
            },
          ]),
        billingLineItem: {
          findMany: jest.fn(async () => [
            {
              id: 'f1',
              cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
              cloudProvider: 'openstack',
              cloudAccountUid: OS_SCOPE.accountUid,
              syncBatchId: 'b',
              sourceFingerprint: 'fp',
              billCycle: '2026-12',
              billingDate,
              productCode: 'openstack_compute',
              productDetail: 'Nova',
              billItem: 'v1',
              cloudResourceId: '22222222-2222-4222-8222-222222222222',
              cloudResourceType: 'ecs',
              pretaxAmount: new Prisma.Decimal('18.5'),
              currency: 'CNY',
              billingScope: 'user',
              ownerUserId: 'l1',
              matchedLedgerId: 'lg1',
              rawPayload: {
                __platformCloudProvider: 'openstack',
                __platformBillingSource: 'internal_estimate',
                billingSource: 'internal_estimate',
              },
              financialGroupKey: null,
              revisionId: null,
              createdAt: billingDate,
              updatedAt: billingDate,
            },
          ]),
        },
        billingCoverageUnit: { findMany: jest.fn(async () => []) },
        billingReconcileTask: { findMany: jest.fn(async () => []) },
      };
      const page = await readTeachingBilling(
        tx as any,
        { workspaceId: OS_SCOPE.cloudWorkspaceId, classIds: ['c1'] },
        { view: 'classes', page: 1, pageSize: 20 },
      );
      expect(page).toMatchObject({
        billingMode: 'internal_estimate',
        pricingStatus: 'configured',
        notice: OPENSTACK_TEACHING_BILLING_NOTICE,
        total: 1,
      });

      // RBAC, P2002 conflict, backdating lock & P1-R2 same-day live price update
      await runInCloudWorkspace(OS_SCOPE, async () => {
        const now = new Date();
        const todayText = billingDayText(now);
        const yesterdayText = billingDayText(new Date(now.getTime() - 86_400_000));
        const stored: any[] = [];
        let forceP2002 = false;
        const prismaMock = {
          openStackPricingVersion: {
            findMany: jest.fn(async () => [...stored].sort((a, b) => b.version - a.version)),
            findFirst: jest.fn(async () => stored[stored.length - 1] ?? null),
            create: jest.fn(async ({ data }: any) => {
              if (forceP2002) {
                const e: any = new Error('dup');
                e.code = 'P2002';
                throw e;
              }
              const row = { id: `pv-${data.version}`, ...data, createdAt: now, updatedAt: now };
              stored.push(row);
              return row;
            }),
          },
          billingLineItem: {
            findFirst: jest.fn(async ({ where }: any) => {
              const lt: Date | undefined = where?.billingDate?.lt;
              return {
                billingDate: new Date(
                  `${lt && lt.toISOString().slice(0, 10) <= todayText ? yesterdayText : todayText}T00:00:00Z`,
                ),
              };
            }),
          },
          platformAuditEvent: { create: jest.fn(async () => ({})) },
        };
        const pricingSvc = new OpenStackPricingService(prismaMock as any);
        const ctrl = new BillingController({} as any, {} as any, undefined, undefined, pricingSvc);
        await expect(
          ctrl.createOpenStackPricing({ flavorPricesJson: { 'm1.small': '0.5' } }, {
            adminUser: { id: 'u', username: 'u', role: 'user', isPlatformManager: false },
          } as any),
        ).rejects.toThrow(ForbiddenException);
        const v1 = await ctrl.createOpenStackPricing(
          {
            effectiveAt: new Date(now.getTime() - 3_600_000).toISOString(),
            flavorPricesJson: { 'm1.small': '0.5' },
          },
          { adminUser: ADMIN_USER } as any,
        );
        expect(v1.version).toBe(1);
        const v2 = await ctrl.createOpenStackPricing(
          { effectiveAt: now.toISOString(), flavorPricesJson: { 'm1.small': '1.25' } },
          { adminUser: ADMIN_USER } as any,
        );
        expect(v2.version).toBe(2);
        expect((await ctrl.getOpenStackPricing()).billingSourceLabel).toBe(OPENSTACK_BILLING_ESTIMATE_LABEL);
        await expect(
          ctrl.createOpenStackPricing(
            {
              effectiveAt: billingDayBoundsUtc(yesterdayText).endAt.toISOString(),
              flavorPricesJson: { 'm1.small': '0.1' },
            },
            { adminUser: ADMIN_USER } as any,
          ),
        ).rejects.toThrow(ConflictException);
        forceP2002 = true;
        await expect(
          ctrl.createOpenStackPricing({ effectiveAt: new Date(now.getTime() + 60_000).toISOString() }, {
            adminUser: ADMIN_USER,
          } as any),
        ).rejects.toThrow(ConflictException);
      });
    });
  });

  describe('2. DTO ValidationPipe, PlatformBackupService & separated deployment (FIP + Nova flavorRef)', () => {
    it('passes strict ValidationPipe for OpenStack DTOs & enforces backup RBAC + local/Swift binding', async () => {
      const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
      const validated = await pipe.transform(
        {
          provider: 'openstack',
          accessKeyId: 'ak',
          accessKeySecret: 'sk',
          regionId: 'RegionOne',
          providerConfig: {
            authUrl: 'https://keystone.internal:5000/v3',
            authType: 'application_credential',
            powerStopMode: 'shelve',
            endpointOverrides: { compute: 'https://nova.internal:8774/v2.1' },
          },
        },
        { type: 'body', metatype: SaveCloudAccountContextDto },
      );
      expect(validated.providerConfig.powerStopMode).toBe('shelve');
      expect(
        (
          await pipe.transform(
            { bucket: 'cyber-range-backups', regionId: 'RegionOne' },
            { type: 'body', metatype: BackupBucketDto },
          )
        ).bucket,
      ).toBe('cyber-range-backups');

      const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'os-backup-4b-'));
      const snapDir = path.join(tmpDir, '20261214T100000Z');
      mkdirSync(snapDir, { recursive: true });
      writeFileSync(
        path.join(snapDir, 'deployment-manifest.json'),
        JSON.stringify({ timestampUtc: '20261214T100000Z' }),
      );
      writeFileSync(path.join(snapDir, 'SHA256SUMS'), 'deadbeef  deployment-manifest.json\n');
      writeFileSync(
        path.join(tmpDir, '20261214T100000Z.swift-backup.json'),
        JSON.stringify({ container: 'cyber-range-backups' }),
      );
      const restoreBackupEnv = saveEnv('PLATFORM_BACKUP_LOCAL_DIR', 'OPENSTACK_BACKUP_TARGET');
      process.env.PLATFORM_BACKUP_LOCAL_DIR = tmpDir;
      process.env.OPENSTACK_BACKUP_TARGET = 'local';
      try {
        const osSvc = new PlatformBackupService(
          {
            cloudWorkspace: {
              findFirst: jest.fn(async () => ({
                provider: 'openstack',
                accountUid: OS_SCOPE.accountUid,
                activeCloudAccountContextId: 'ctx-1',
                cloudAccountContextRows: [{ id: 'ctx-1', regionId: 'RegionOne' }],
              })),
            },
          } as any,
          {} as any,
        );
        await expect(
          osSvc.run(OS_SCOPE.cloudWorkspaceId, 'status', { id: 'teacher-1', isPlatformManager: false }),
        ).rejects.toThrow(ForbiddenException);
        const bound = await osSvc.run(
          OS_SCOPE.cloudWorkspaceId,
          'bind',
          { id: 'admin-1', isPlatformManager: true },
          { bucket: 'custom-swift-backups', regionId: 'RegionOne' },
        );
        expect(bound.swiftContainer).toBe('custom-swift-backups');
        const status = await osSvc.run(OS_SCOPE.cloudWorkspaceId, 'status', {
          id: 'admin-1',
          isPlatformManager: true,
        });
        expect(status.backups![0]).toMatchObject({ timestamp: '20261214T100000Z', swiftUploaded: true });

        const aliSvc = new PlatformBackupService(
          {
            cloudWorkspace: {
              findFirst: jest.fn(async () => ({
                provider: 'alibaba_cloud',
                accountUid: '123',
                activeCloudAccountContextId: 'c',
                cloudAccountContextRows: [{ id: 'c', regionId: 'cn-hangzhou' }],
              })),
            },
          } as any,
          {} as any,
        );
        await expect(
          aliSvc.run(
            'ws-ali',
            'bind',
            { id: 'admin-1', isPlatformManager: true },
            { bucket: 'valid-bucket-1', regionId: 'RegionOne' },
          ),
        ).rejects.toThrow(BadRequestException);
      } finally {
        restoreBackupEnv();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('separated deployment binds/releases FIP, injects Registry CA, routes http_proxy via FIP & resolves Nova flavorRef', async () => {
      const baseInfra: PoolInfrastructureContract = {
        poolId: 'pool-sep',
        resourceNamePrefix: 'cr-sep',
        managementNetworkId: 'net-m',
        managementSubnetId: 'sub-m',
        managementSubnetCidr: '10.240.0.0/24',
        managementSecurityGroupId: 'sg-m',
        dockerTlsPort: 2376,
        controlPlaneCidrs: ['10.211.55.0/24'],
        platformSourceCidrs: ['10.37.129.2/32'],
        bootstrapEndpointUrl: 'https://10.37.129.2:8443/internal/openstack/container-hosts/bootstrap-tls',
        dockerTlsCaCertPem: DUMMY_CA_CERT,
        goldenImageId: 'img-1',
        flavorName: 'cr.2c4g',
        externalPlatformMode: true,
        externalNetworkId: 'net-ext',
        privateRegistryEndpoint: '10.37.129.2:5050',
        privateRegistryCaCertPem: DUMMY_CA_CERT,
      };
      const createPort = jest
        .fn()
        .mockResolvedValue({ id: 'p-1', fixedIps: [{ ipAddress: '10.240.0.10', subnetId: 'sub-m' }] });
      const createFloatingIp = jest
        .fn()
        .mockResolvedValue({
          id: 'fip-1',
          floatingIpAddress: '10.37.129.155',
          fixedIpAddress: '10.240.0.10',
          portId: 'p-1',
          status: 'ACTIVE',
        });
      const listFlavors = jest
        .fn()
        .mockResolvedValue([
          { id: '02ccfba4-4e56-4041-ba84-5e4b851a4476', name: 'cr.2c4g', vcpus: 2, ram: 4096, disk: 40 },
        ]);
      const createServer = jest.fn().mockResolvedValue({ id: 'srv-1' });
      const deleteFloatingIp = jest.fn().mockResolvedValue(undefined);
      const mockClient = {
        listFlavors,
        createPort,
        createFloatingIp,
        createServer,
        getServer: jest.fn().mockResolvedValue({ id: 'srv-1', status: 'ACTIVE', availabilityZone: 'nova' }),
        deleteServer: jest.fn().mockResolvedValue(undefined),
        deleteFloatingIp,
        deletePort: jest.fn().mockResolvedValue(undefined),
      } as unknown as OpenStackClient;

      const driver = new RealOpenStackContainerHostDriver(
        undefined,
        async () => mockClient,
        new HostBootstrapTokenService({ tokenSecret: 's'.repeat(40) }),
        { pollIntervalMs: 1, maxWaitMs: 1000 },
      );
      const host = await driver.provisionWarmHost({
        poolId: 'pool-sep',
        hostKey: 'ch-1',
        role: 'shared_single',
        dockerMtu: 1450,
        usernsRemapRequired: true,
        metadata: {},
        bootstrapServerCertPem: DUMMY_SERVER_CERT,
        bootstrapServerKeyPem: DUMMY_SERVER_KEY,
        infrastructure: baseInfra,
      });
      expect(host.dockerEndpoint).toBe('https://10.37.129.155:2376');
      expect(createServer).toHaveBeenCalledWith(
        expect.objectContaining({ flavorRef: '02ccfba4-4e56-4041-ba84-5e4b851a4476' }),
        undefined,
      );
      const userData = Buffer.from(createServer.mock.calls[0][0].userDataBase64, 'base64').toString('utf8');
      expect(userData).toContain('/etc/docker/certs.d/10.37.129.2:5050/ca.crt');
      expect(userData).not.toContain('PRIVATE KEY');
      await driver.destroyHost(host);
      expect(deleteFloatingIp).toHaveBeenCalledWith('fip-1', expect.any(Object));

      // Missing flavor throws without allocating port/server
      await expect(
        driver.provisionWarmHost({
          poolId: 'pool-sep',
          hostKey: 'ch-miss',
          role: 'warm',
          flavorName: 'cr.99c99g',
          dockerMtu: 1450,
          usernsRemapRequired: true,
          metadata: {},
          infrastructure: { ...baseInfra, externalPlatformMode: false },
        }),
      ).rejects.toThrow(/cr\.99c99g/);

      // http_proxy routes via managementFloatingIp
      const pool = new ContainerHostPoolService(
        {
          poolId: 'pool-sep',
          minWarmHosts: 0,
          maxPoolHosts: 4,
          idleTtlMs: 600_000,
          maxSingleContainersPerHost: 16,
          infrastructure: baseInfra,
        },
        {} as never,
        () => ({}) as never,
      );
      const plan = (pool as any).planSingleContainerExternalAccess(
        {
          ...host,
          state: 'shared_single',
          allocatedProxyPorts: {},
          allocatedTcpForwardPorts: {},
        } as ContainerHostRecord,
        's-1',
        'u1',
        {
          nodeKey: 'web',
          name: 'web',
          image: '10.37.129.2:5050/t:1',
          zoneKey: 'dmz',
          fixedIp: '172.30.0.2',
          subnetCidr: '172.30.0.0/24',
          publicAccess: { mode: 'http_proxy', containerPort: 8080 },
        },
      );
      expect(plan.platformAllocatedPorts[0].hostIp).toBe('10.240.0.10');
      expect(plan.externalAccess.targetHostIp).toBe('10.37.129.155');
    });
  });

  describe('3. Remote OpenStack hardening (endpoint_overrides, NTP skew, Caddy/compose invariants, VNC forward_auth, SSRF & Docker mTLS retry)', () => {
    it('renders endpoint_overrides HCL safely, detects NTP clock skew > 30s & enforces Caddyfile/compose/docs invariants', async () => {
      expect(renderOpenStackProviderBlock()).toBe('provider "openstack" {}');
      expect(buildRootWrapperFiles('/tmp/m', 'openstack')['main.tf']).toContain('provider "openstack" {}\n');
      expect(buildSingleInstanceRootWrapperFiles('/tmp/m', 'openstack')['main.tf']).toContain(
        'provider "openstack" {}\n',
      );
      const overrides = {
        compute: 'https://nova.dc2.example.com:8774/v2.1/',
        objectStore: 'https://swift.dc2.example.com:8080/v1/AUTH_proj/',
      };
      for (const mainTf of [
        buildOpenStackRootWrapperFiles('/tmp/m', { endpointOverrides: overrides })['main.tf'],
        buildOpenStackSingleInstanceNetworkRootWrapperFiles('/tmp/m', { endpointOverrides: overrides })[
          'main.tf'
        ],
        buildOpenStackSingleInstanceBatchRootWrapperFiles('/tmp/m', { endpointOverrides: overrides })[
          'main.tf'
        ],
      ]) {
        expect(mainTf).toContain('"object-store" = "https://swift.dc2.example.com:8080/v1/AUTH_proj"');
        expect(mainTf).not.toContain('"objectStore"');
      }
      expect(() => renderOpenStackProviderBlock({ compute: 'http://169.254.169.254/latest' })).toThrow(
        /metadata/i,
      );
      const escaped = renderOpenStackProviderBlock({ compute: 'https://nova.example.com:8774/${env}/%{if}' });
      expect(escaped).not.toMatch(/(?<!\$)\$\{/);

      // NTP skew > 30s & override URL usage
      const calls: string[] = [];
      const fetchMock: typeof fetch = jest.fn(async (input) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith('/auth/tokens'))
          return new Response(
            JSON.stringify({
              token: {
                expires_at: new Date(Date.now() + 3600_000).toISOString(),
                project: { id: '11111111-1111-4111-8111-111111111111', name: 'lab' },
                catalog: [
                  {
                    type: 'compute',
                    endpoints: [
                      {
                        interface: 'public',
                        region_id: 'RegionOne',
                        url: 'https://catalog-nova.internal:8774/v2.1',
                      },
                    ],
                  },
                ],
              },
            }),
            {
              status: 201,
              headers: {
                'x-subject-token': 'tok',
                date: new Date(Date.now() + 120_000).toUTCString(),
                'content-type': 'application/json',
              },
            },
          );
        return new Response(JSON.stringify({ regions: [{ id: 'RegionOne' }], flavors: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });
      const client = new OpenStackClient({
        authUrl: 'https://keystone.internal:5000/v3',
        authType: 'application_credential',
        accessKeyId: 'ak',
        accessKeySecret: 'sk',
        regionId: 'RegionOne',
        endpointOverrides: { compute: 'https://nova-override.internal:8774/v2.1' },
        fetchImpl: fetchMock,
      });
      const val = await client.validateCredentials();
      expect(val.clockSkewWarning).toContain('NTP');
      await client.listFlavors('RegionOne');
      expect(calls.some((u) => u.startsWith('https://nova-override.internal:8774/v2.1/flavors/detail'))).toBe(
        true,
      );

      // Caddyfiles, compose & docs invariants
      for (const rel of [
        'deploy/current-system/Caddyfile.openstack',
        'deploy/current-system/Caddyfile.openstack.http',
      ]) {
        const c = await fs.readFile(path.join(REPO_ROOT, rel), 'utf8');
        expect(c.indexOf('handle /api/internal/*')).toBeGreaterThan(
          c.indexOf('path /api/internal/openstack/container-hosts/bootstrap-tls'),
        );
        expect(c).toContain('remote_ip {$CADDY_BOOTSTRAP_ALLOWED_IPS:private_ranges}');
        expect(c).toContain('request_header -X-Vnc-Upstream');
        expect(c).not.toContain('reverse_proxy registry:5000');
      }
      const compose = await fs.readFile(
        path.join(REPO_ROOT, 'deploy/current-system/docker-compose.openstack.yml'),
        'utf8',
      );
      const workerBlock = compose.split('provisioner-worker:')[1]?.split('billing-worker:')[0] ?? '';
      expect(workerBlock).toContain('OPENSTACK_DOCKER_API_TIMEOUT_MS:');
      expect(workerBlock).toContain('OPENSTACK_CONTAINER_BOOTSTRAP_URL:');
    });

    it('blocks SSRF (incl. IPv4-mapped IPv6 & /0 CIDRs), authenticates dynamic /vnc-proxy/* fail-closed & retries only idempotent Docker mTLS ops', async () => {
      const baseCfg = {
        authUrl: 'https://keystone.remote.example.com:5000/v3',
        authType: 'application_credential' as const,
      };
      for (const bad of [
        'http://169.254.169.254:80',
        'http://127.0.0.1:6080',
        'http://api:3001',
        'http://[::ffff:127.0.0.1]:3001',
        'https://[::ffff:169.254.169.254]:443',
      ]) {
        expect(() => parseAndValidateVncUpstream(bad)).toThrow();
        expect(() => sanitizeOpenStackProviderConfig({ ...baseCfg, novncUpstreamUrl: bad })).toThrow();
      }
      for (const badCidr of ['0.0.0.0/0', '10.0.0.0/0', '::/0', 'fe80::/0']) {
        expect(() =>
          sanitizeOpenStackProviderConfig({
            ...baseCfg,
            containerHostPool: { platformSourceCidrs: [badCidr] },
          }),
        ).toThrow(/通配网段|0\.0\.0\.0\/0/);
      }

      // Dynamic /vnc-proxy/* forward_auth (multi-region + forged/mismatch/requireAuth/archived fail-closed)
      const restoreVncEnv = saveEnv(
        'OPENSTACK_NOVNC_UPSTREAM',
        'OPENSTACK_VNC_PROXY_REQUIRE_AUTH',
        'OPENSTACK_VNC_PROXY_ALLOW_UNAUTHENTICATED_FALLBACK',
      );
      delete process.env.OPENSTACK_NOVNC_UPSTREAM;
      delete process.env.OPENSTACK_VNC_PROXY_REQUIRE_AUTH;
      delete process.env.OPENSTACK_VNC_PROXY_ALLOW_UNAUTHENTICATED_FALLBACK;
      try {
        const workspaces: Record<
          string,
          { activeCloudAccountContextId: string; provider: string; archivedAt: Date | null }
        > = { 'ws-m': { activeCloudAccountContextId: 'ctx-a', provider: 'openstack', archivedAt: null } };
        const contexts: Record<
          string,
          { provider: string; cloudWorkspaceId: string; providerConfig: Record<string, unknown> }
        > = {
          'ctx-a': {
            provider: 'openstack',
            cloudWorkspaceId: 'ws-m',
            providerConfig: { novncUpstreamUrl: 'http://10.211.55.50:6080' },
          },
          'ctx-b': {
            provider: 'openstack',
            cloudWorkspaceId: 'ws-m',
            providerConfig: { novncUpstreamUrl: 'https://novnc-b.example.com:6080' },
          },
        };
        const prisma = {
          cloudWorkspace: { findUnique: jest.fn(async ({ where }: any) => workspaces[where.id] ?? null) },
          cloudAccountContext: {
            findUnique: jest.fn(async ({ where }: any) => contexts[where.id] ?? null),
            findFirst: jest.fn(async () => null),
          },
        };
        const vncAuth = new VncProxyAuthService(prisma as never, 'test-vnc-secret-0123456789012345');
        const ctrl = new ContainerHostBootstrapController(
          new HostBootstrapTokenService({ tokenSecret: 'b'.repeat(40) }),
          undefined,
          undefined,
          prisma as never,
          undefined,
          undefined,
          vncAuth,
        );
        const tokB = vncAuth.issueVncProxyToken({
          userId: 'u1',
          workspaceId: 'ws-m',
          cloudAccountContextId: 'ctx-b',
          upstreamUrl: 'https://novnc-b.example.com:6080',
        });
        const rB = createMockExpressResponse();
        expect(
          (
            await ctrl.verifyVncProxyAuth(
              '/vnc-proxy/vnc_auto.html',
              `${VNC_PROXY_COOKIE_NAME}=${tokB.token}`,
              undefined,
              rB.res,
            )
          ).scheme,
        ).toBe('https');
        expect(rB.headers.get('x-vnc-upstream')).toBe('novnc-b.example.com:6080');

        // Whitelist removed -> fail-closed
        contexts['ctx-b'].providerConfig = {};
        await expect(
          ctrl.verifyVncProxyAuth(
            '/vnc-proxy/vnc_auto.html',
            `${VNC_PROXY_COOKIE_NAME}=${tokB.token}`,
            undefined,
            createMockExpressResponse().res,
          ),
        ).rejects.toThrow(/未配置有效的 noVNC 上游白名单|不可用/);

        // (a) Forged cookie signature rejected and must not set X-Vnc-Upstream
        const rForged = createMockExpressResponse();
        await expect(
          ctrl.verifyVncProxyAuth(
            '/vnc-proxy/vnc_auto.html',
            `${VNC_PROXY_COOKIE_NAME}=vproxy-v1.forged.sig`,
            undefined,
            rForged.res,
          ),
        ).rejects.toThrow(/无效|已过期/);
        expect(rForged.headers.get('x-vnc-upstream')).toBeUndefined();

        // (b) Workspace upstream changed/revoked mismatch rejected
        const tokA = vncAuth.issueVncProxyToken({
          userId: 'u1',
          workspaceId: 'ws-m',
          cloudAccountContextId: 'ctx-a',
          upstreamUrl: 'http://10.211.55.50:6080',
        });
        contexts['ctx-a'].providerConfig = { novncUpstreamUrl: 'https://other-cluster.example.com:6080' };
        const rMismatch = createMockExpressResponse();
        await expect(
          ctrl.verifyVncProxyAuth(
            '/vnc-proxy/vnc_auto.html',
            `${VNC_PROXY_COOKIE_NAME}=${tokA.token}`,
            undefined,
            rMismatch.res,
          ),
        ).rejects.toThrow(/白名单不一致/);
        expect(rMismatch.headers.get('x-vnc-upstream')).toBeUndefined();

        // (c) OPENSTACK_VNC_PROXY_REQUIRE_AUTH=true rejects missing cookie
        process.env.OPENSTACK_VNC_PROXY_REQUIRE_AUTH = 'true';
        await expect(
          ctrl.verifyVncProxyAuth(
            '/vnc-proxy/vnc_auto.html',
            undefined,
            undefined,
            createMockExpressResponse().res,
          ),
        ).rejects.toThrow(/缺失/);

        // (c2) Fail-closed by default even when OPENSTACK_NOVNC_UPSTREAM is set without explicit opt-out
        process.env.OPENSTACK_NOVNC_UPSTREAM = 'host.docker.internal:6080';
        delete process.env.OPENSTACK_VNC_PROXY_REQUIRE_AUTH;
        delete process.env.OPENSTACK_VNC_PROXY_ALLOW_UNAUTHENTICATED_FALLBACK;
        await expect(
          ctrl.verifyVncProxyAuth(
            '/vnc-proxy/vnc_auto.html',
            undefined,
            undefined,
            createMockExpressResponse().res,
          ),
        ).rejects.toThrow(/缺失/);
        process.env.OPENSTACK_VNC_PROXY_REQUIRE_AUTH = 'false';
        const rStatic = createMockExpressResponse();
        expect(
          await ctrl.verifyVncProxyAuth('/vnc-proxy/vnc_auto.html', undefined, undefined, rStatic.res),
        ).toEqual({ authorized: true, mode: 'static_fallback' });
        expect(rStatic.headers.get('x-vnc-upstream')).toBeUndefined();

        // (d) Archived workspace fails closed even when static OPENSTACK_NOVNC_UPSTREAM is set
        contexts['ctx-a'].providerConfig = { novncUpstreamUrl: 'http://10.211.55.50:6080' };
        delete process.env.OPENSTACK_VNC_PROXY_REQUIRE_AUTH;
        process.env.OPENSTACK_NOVNC_UPSTREAM = 'host.docker.internal:6080';
        workspaces['ws-m'].archivedAt = new Date();
        await expect(
          ctrl.verifyVncProxyAuth(
            '/vnc-proxy/vnc_auto.html',
            `${VNC_PROXY_COOKIE_NAME}=${tokA.token}`,
            undefined,
            createMockExpressResponse().res,
          ),
        ).rejects.toThrow(/未配置有效的 noVNC 上游白名单|不可用/);
      } finally {
        restoreVncEnv();
      }

      // WAN timeouts & idempotent Docker mTLS retry (GET /_ping & /images/create retry; POST /containers/create NEVER retries)
      expect(resolveDockerApiTimeoutMs()).toBeGreaterThan(0);
      expect(resolveDockerImageTimeoutMs()).toBeGreaterThan(0);
      expect(resolveContainerHostBootTimeoutMs()).toBeGreaterThan(0);
      let handler!: (opts: unknown, cb?: (res: unknown) => void) => unknown;
      const client = new DockerMtlsClient({
        endpoint: 'https://198.51.100.10:2376',
        caCertPem: DUMMY_CA_CERT,
        clientCertPem: DUMMY_SERVER_CERT,
        clientKeyPem: DUMMY_SERVER_KEY,
        maxIdempotentRetries: 2,
        retryBaseDelayMs: 1,
        requestImpl: ((o: unknown, cb?: unknown) => handler(o, cb as any)) as unknown as typeof https.request,
      });
      const errReq = (code: string) => {
        const h = new Map<string, any>();
        return {
          setTimeout: jest.fn(),
          destroy: jest.fn(),
          write: jest.fn(),
          on: (e: string, fn: any) => h.set(e, fn),
          end: () => setImmediate(() => h.get('error')?.(Object.assign(new Error(code), { code }))),
        };
      };
      const okReq = (body: string, cb?: (r: unknown) => void) => ({
        setTimeout: jest.fn(),
        destroy: jest.fn(),
        write: jest.fn(),
        on: jest.fn(),
        end: () =>
          setImmediate(() => {
            const h = new Map<string, any>();
            cb?.({ statusCode: 200, headers: {}, complete: true, on: (e: string, fn: any) => h.set(e, fn) });
            h.get('data')?.(Buffer.from(body));
            h.get('end')?.();
          }),
      });
      let pings = 0;
      handler = (_o, cb) => (++pings < 3 ? errReq('ECONNRESET') : okReq('OK', cb));
      expect(await client.ping()).toBe(true);
      expect(pings).toBe(3);
      let creates = 0;
      handler = () => {
        creates += 1;
        return errReq('ECONNRESET');
      };
      await expect(
        client.createContainer({
          name: 'no-retry',
          image: 'nginx:alpine',
          instanceId: 'i1',
          nodeKey: 'web',
          ownerId: 'u1',
          networkName: 'br1',
        }),
      ).rejects.toThrow(/ECONNRESET/);
      expect(creates).toBe(1);
      client.close();
    });
  });

  describe('4. Billing finalization, real container ledgers, multi-host quota & fallback context resolution', () => {
    it('finalizes intra-day partial billing rows once after midnight, then locks historical day against later price changes', async () => {
      const { prisma, adminTx } = createPrismaStub();
      const dayText = '2026-12-01';
      const dayStart = new Date('2026-12-01T00:00:00+08:00');
      const v1 = makeVersion({
        version: 1,
        effectiveAt: new Date('2026-11-30T00:00:00+08:00'),
        containerPricingMode: 'quota',
        containerCpuHourlyPrice: '1.000000',
        containerMemoryGbHourlyPrice: '0.000000',
      });

      await runInCloudWorkspace(OS_SCOPE, async () => {
        const ledger = await createBillingLedgerResourceQuery(prisma, {
          cloudProvider: 'openstack',
          cloudAccountUid: OS_SCOPE.accountUid,
          regionId: 'RegionOne',
          cloudResourceId: 'ctr-final-1',
          cloudResourceType: 'container_instance',
          billingScope: 'user',
          ownerUserId: 'u1',
          billingStartAt: dayStart,
          tagsSnapshot: { ContainerCpuLimit: 1, ContainerMemoryGb: 0 },
        });
        const partial = estimateOpenStackLedgerDay({
          cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
          cloudAccountUid: OS_SCOPE.accountUid,
          syncBatchId: 'batch-partial',
          billingDate: dayText,
          ledger,
          versions: [v1],
          metadata: { containerCpuLimit: 1, containerMemoryGb: 0 },
          asOf: new Date('2026-12-01T06:00:00+08:00'),
        });
        expect(partial.lineItems[0]!.pretaxAmount).toBe(6);
        expect((partial.lineItems[0]!.rawPayload as any).finalized).toBe(false);

        await adminTx.replaceBillingDay({
          cloudProvider: 'openstack',
          cloudAccountUid: OS_SCOPE.accountUid,
          billingDate: dayText,
          lineItems: partial.lineItems,
          anomalies: [],
        });

        let activeVersions = [v1];
        const syncSvc = mkSyncSvc(prisma, adminTx, () => activeVersions);
        await syncSvc.syncRange({ startAt: dayText, endAt: dayText });
        const finalized = await listBillingLineItemsQuery(prisma, {
          startAt: new Date(`${dayText}T00:00:00.000Z`),
          endAt: new Date(`${dayText}T00:00:00.000Z`),
          cloudProvider: 'openstack',
          cloudAccountUid: OS_SCOPE.accountUid,
        });
        expect(finalized[0]!.pretaxAmount).toBe(24);
        expect((finalized[0]!.rawPayload as any).finalized).toBe(true);

        activeVersions = [
          makeVersion({
            version: 1,
            effectiveAt: new Date('2026-11-30T00:00:00+08:00'),
            containerPricingMode: 'quota',
            containerCpuHourlyPrice: '9.000000',
            containerMemoryGbHourlyPrice: '0.000000',
          }),
        ];
        await syncSvc.syncRange({ startAt: dayText, endAt: dayText });
        const locked = await listBillingLineItemsQuery(prisma, {
          startAt: new Date(`${dayText}T00:00:00.000Z`),
          endAt: new Date(`${dayText}T00:00:00.000Z`),
          cloudProvider: 'openstack',
          cloudAccountUid: OS_SCOPE.accountUid,
        });
        expect(locked[0]!.pretaxAmount).toBe(24);
      });
    });

    it('persists real container ledger retained by platformBillingItems and marks OpenStack lifecycle resources issued', async () => {
      const { prisma, adminTx } = createPrismaStub();
      const dayText = '2026-12-02';
      const dayStart = new Date('2026-12-02T00:00:00+08:00');
      const v1 = makeVersion({
        version: 1,
        effectiveAt: new Date('2026-12-01T00:00:00+08:00'),
        containerPricingMode: 'quota',
        containerCpuHourlyPrice: '1.000000',
        containerMemoryGbHourlyPrice: '0.500000',
      });

      await runInCloudWorkspace(OS_SCOPE, async () => {
        const containerPersistence = {
          listLeasesForBilling: jest.fn(async () => [
            {
              id: 'lease-real-1',
              cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
              hostPoolNodeId: 'node-1',
              hostKey: 'single-1',
              leaseKind: 'single_isolated',
              instanceId: 'ctr-inst-1',
              ownerUserId: 'u1',
              deploymentDetails: { cpuLimit: 2, memoryLimitMb: 2048 },
              reservedPortIds: [],
              externalAccess: {},
              billingStartAt: dayStart,
              billingEndAt: null,
              status: 'active',
              releasedAt: null,
              createdAt: dayStart,
              updatedAt: dayStart,
            },
          ]),
        };
        const syncSvc = mkSyncSvc(prisma, adminTx, [v1], containerPersistence);
        expect((await syncSvc.syncRange({ startAt: dayText, endAt: dayText })).importedLineItems).toBe(1);
        const proof = await loadPlatformBillingProof(prisma);
        const rawItems = await listBillingLineItemsQuery(prisma, {
          startAt: new Date(`${dayText}T00:00:00.000Z`),
          endAt: new Date(`${dayText}T00:00:00.000Z`),
        });
        expect(rawItems[0]!.matchedLedgerId).not.toMatch(/^lease:/);
        const verified = platformBillingItems(rawItems, proof);
        expect(verified).toHaveLength(1);
        expect(verified[0]!.pretaxAmount).toBe(72);

        const lifecycle = new BillingLifecycleService(prisma, {
          units: async () => [],
          tasks: async () => [],
          settings: async () => ({ mode: 'resource' }),
        } as any);
        const loaded = await lifecycle.load({ startAt: dayText, endAt: dayText });
        expect(loaded.entries[0]!.pendingResourceCount).toBe(0);
        expect(loaded.entries[0]!.resources[0]!.state).toBe('issued');
      });
    });

    it('sums range_hybrid quotas, isolates multi-host ledgers by lease.id, populates teaching provenance, and resolves fallback sync context', async () => {
      expect(
        resolveContainerLeaseQuota({
          deployments: [
            { nodeKey: 'web', cpuLimit: 2, memoryLimitMb: 2048 },
            { nodeKey: 'db', cpuLimit: 4, memoryLimitMb: 4096 },
          ],
        }),
      ).toEqual({ cpuLimit: 6, memoryLimitMb: 6144 });

      const ledgers: any[] = [];
      const leases: any[] = [];
      const prismaMock = {
        cloudWorkspace: {
          findUnique: jest.fn(async () => ({
            accountUid: OS_SCOPE.accountUid,
            activeCloudAccountContextId: 'ctx-1',
          })),
        },
        cloudAccountContext: { findUnique: jest.fn(async () => ({ regionId: 'RegionTwo' })) },
        rangeInstance: {
          findUnique: jest.fn(async ({ where }: any) =>
            where.id === 'inst-teach-ctr-1'
              ? {
                  id: 'inst-teach-ctr-1',
                  singleInstanceBatchId: 'batch-teach-1',
                  singleInstanceConfig: { regionId: 'RegionEast' },
                  resourceSummary: null,
                }
              : null,
          ),
        },
        provisionJob: { findFirst: jest.fn(async () => ({ id: 'job-create-99' })) },
        containerHostPoolNode: { findFirst: jest.fn(async () => ({ id: 'node-1' })) },
        containerHostLease: {
          create: jest.fn(async ({ data }: any) => {
            const row = {
              id: `lease-${leases.length + 1}`,
              ...data,
              createdAt: new Date(),
              updatedAt: new Date(),
            };
            leases.push(row);
            return row;
          }),
          findMany: jest.fn(async ({ where }: any) =>
            leases.filter((l) => l.instanceId === where.instanceId && l.status !== 'released'),
          ),
          findFirst: jest.fn(
            async ({ where }: any) =>
              leases.find((l) => l.instanceId === where.instanceId && l.status !== 'released') ?? null,
          ),
          updateMany: jest.fn(async ({ where, data }: any) => {
            for (const l of leases)
              if (l.instanceId === where.instanceId && l.status !== 'released') Object.assign(l, data);
            return { count: 1 };
          }),
        },
        billingLedgerResource: {
          findFirst: jest.fn(
            async ({ where }: any) =>
              ledgers.find((r) => r.cloudResourceId === where.cloudResourceId) ?? null,
          ),
          create: jest.fn(async ({ data }: any) => {
            const row = { id: `ledger-${ledgers.length + 1}`, ...data };
            ledgers.push(row);
            return row;
          }),
          update: jest.fn(async ({ where, data }: any) => {
            const found = ledgers.find((r) => r.id === where.id);
            if (found) Object.assign(found, data);
            return found;
          }),
        },
      };
      const persistence = new ContainerHostPoolPersistenceService(prismaMock as any);
      const l1 = await persistence.recordLease({
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        hostKey: 'host-a',
        leaseKind: 'range_hybrid',
        instanceId: 'range-multi-1',
        ownerUserId: 'u1',
        deploymentDetails: {
          deployments: [
            { nodeKey: 'web1', cpuLimit: 2, memoryLimitMb: 2048 },
            { nodeKey: 'web2', cpuLimit: 2, memoryLimitMb: 1024 },
          ],
        },
      });
      const l2 = await persistence.recordLease({
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        hostKey: 'host-b',
        leaseKind: 'range_hybrid',
        instanceId: 'range-multi-1',
        ownerUserId: 'u1',
        deploymentDetails: { deployments: [{ nodeKey: 'db', cpuLimit: 4, memoryLimitMb: 8192 }] },
      });
      expect(ledgers[0]).toMatchObject({
        cloudResourceId: `container:${l1.id}`,
        tagsSnapshot: { ContainerCpuLimit: 4, ContainerMemoryGb: 3 },
      });
      expect(ledgers[1]).toMatchObject({
        cloudResourceId: `container:${l2.id}`,
        tagsSnapshot: { ContainerCpuLimit: 4, ContainerMemoryGb: 8 },
      });
      const releasedAt = new Date('2026-12-02T12:00:00Z');
      await persistence.updateLeaseStatus(OS_SCOPE.cloudWorkspaceId, 'range-multi-1', 'released', {
        releasedAt,
        billingEndAt: releasedAt,
      });
      expect(ledgers[0].releasedAt).toEqual(releasedAt);
      const l3 = await persistence.recordLease({
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        hostKey: 'host-c',
        leaseKind: 'single_isolated',
        instanceId: 'range-multi-1',
        ownerUserId: 'u1',
        billingStartAt: new Date('2026-12-03T00:00:00Z'),
        deploymentDetails: { cpuLimit: 2, memoryLimitMb: 2048 },
      });
      expect(ledgers[2]).toMatchObject({ cloudResourceId: `container:${l3.id}`, releasedAt: null });

      await persistence.recordLease({
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        hostKey: 'single-1',
        leaseKind: 'single_isolated',
        instanceId: 'inst-teach-ctr-1',
        ownerUserId: 'learner-1',
        deploymentDetails: { cpuLimit: 2, memoryLimitMb: 1024 },
      });
      expect(ledgers[3]).toMatchObject({
        regionId: 'RegionEast',
        rangeInstanceId: 'inst-teach-ctr-1',
        singleInstanceBatchId: 'batch-teach-1',
        sourceProvisionJobId: 'job-create-99',
      });

      // Fallback container ledger resolution in BillingSyncService.syncOpenStackDates
      const { prisma, adminTx, store } = createPrismaStub();
      store.rangeInstance.push({
        id: 'inst-single-ctr-1',
        name: 'Single Teaching Ctr',
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        cloudProvider: 'openstack',
        ownerUserId: 'learner-1',
        instanceMode: 'single',
        singleInstanceBatchId: 'batch-fallback-1',
        singleInstanceConfig: { regionId: 'RegionWest' },
        templateId: null,
        status: 'running',
        expiresAt: null,
        lastJobId: 'job-create-fallback-1',
        resourceSummary: null,
        createdAt: new Date('2026-12-27T01:00:00.000Z'),
        updatedAt: new Date('2026-12-27T01:00:00.000Z'),
      });
      store.provisionJob.push({
        id: 'job-create-fallback-1',
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        rangeInstanceId: 'inst-single-ctr-1',
        jobType: 'create',
        status: 'succeeded',
        createdAt: new Date('2026-12-27T01:00:00.000Z'),
        startedAt: new Date('2026-12-27T01:00:00.000Z'),
        finishedAt: new Date('2026-12-27T01:01:00.000Z'),
        retryCount: 0,
        topologySnapshot: null,
      });
      const fallbackSync = mkSyncSvc(
        prisma,
        adminTx,
        [
          makeVersion({
            version: 1,
            effectiveAt: new Date('2026-01-01T00:00:00.000Z'),
            containerPricingMode: 'quota',
            containerCpuHourlyPrice: '0.100000',
            containerMemoryGbHourlyPrice: '0.050000',
          }),
        ],
        {
          listLeasesForBilling: jest.fn(async () => [
            {
              id: 'lease-fallback-1',
              cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
              hostKey: 'single-1',
              leaseKind: 'single_isolated',
              instanceId: 'inst-single-ctr-1',
              ownerUserId: 'learner-1',
              status: 'active',
              billingStartAt: new Date('2026-12-27T01:00:00.000Z'),
              billingEndAt: null,
              releasedAt: null,
              deploymentDetails: { cpuLimit: 1, memoryLimitMb: 512 },
            },
            {
              id: 'lease-fallback-unlinked',
              cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
              hostKey: 'single-2',
              leaseKind: 'single_isolated',
              instanceId: 'ctr-unlinked-1',
              ownerUserId: 'user-2',
              status: 'active',
              billingStartAt: new Date('2026-12-27T01:00:00.000Z'),
              billingEndAt: null,
              releasedAt: null,
              deploymentDetails: { cpuLimit: 1, memoryLimitMb: 512 },
            },
          ]),
        },
        'RegionDefault2',
      );
      await runInCloudWorkspace(OS_SCOPE, () =>
        fallbackSync.syncRange({ startAt: '2026-12-27', endAt: '2026-12-27' }),
      );
      expect(store.billingLedgerResource).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            cloudResourceId: 'container:lease-fallback-1',
            regionId: 'RegionWest',
            rangeInstanceId: 'inst-single-ctr-1',
            singleInstanceBatchId: 'batch-fallback-1',
            sourceProvisionJobId: 'job-create-fallback-1',
          }),
          expect.objectContaining({
            cloudResourceId: 'container:lease-fallback-unlinked',
            regionId: 'RegionDefault2',
            rangeInstanceId: null,
            singleInstanceBatchId: null,
            sourceProvisionJobId: null,
          }),
        ]),
      );
    });
  });
});
