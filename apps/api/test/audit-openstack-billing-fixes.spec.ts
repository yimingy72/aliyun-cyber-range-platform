import { BillingLifecycleService } from '../src/admin/billing-lifecycle.service';
import { BillingSyncService } from '../src/admin/billing-sync.service';
import { platformBillingItems } from '../src/admin/billing.service';
import { loadPlatformBillingProof } from '../src/admin/billing-platform-scope';
import {
  estimateOpenStackLedgerDay,
  resolveContainerLeaseQuota,
  type OpenStackPricingVersionRecord,
} from '../src/admin/openstack-billing-estimator';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { ContainerHostPoolPersistenceService } from '../src/container-runtime/container-host-pool-persistence.service';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

const OS_SCOPE = {
  cloudWorkspaceId: 'ws-audit-billing',
  provider: 'openstack' as const,
  accountUid: 'bill1234:11111111-1111-4111-8111-111111111111',
  isPlatformManager: true,
  actorUserId: 'admin-1',
};

function makePricingVersion(
  version: number,
  effectiveAt: Date,
  overrides: Partial<OpenStackPricingVersionRecord> = {},
): OpenStackPricingVersionRecord {
  return {
    id: `pv-${version}`,
    cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
    version,
    effectiveAt,
    createdByUserId: 'admin-1',
    note: `v${version}`,
    currency: 'CNY',
    flavorPricesJson: { 'm1.medium': '1.000000' },
    defaultVcpuHourlyPrice: '1.000000',
    defaultMemoryGbHourlyPrice: '0.500000',
    cinderGbHourlyPrice: '0.010000',
    floatingIpHourlyPrice: '0.050000',
    swiftGbMonthlyPrice: '0.120000',
    containerPricingMode: 'quota',
    containerCpuHourlyPrice: '1.000000',
    containerMemoryGbHourlyPrice: '0.500000',
    containerHostHourlyPrice: '4.000000',
    chargeComputeWhenStopped: false,
    createdAt: effectiveAt,
    updatedAt: effectiveAt,
    ...overrides,
  };
}

describe('Audit Track 1: OpenStack Billing Finalization, Lifecycle & Container Ledger Fixes', () => {
  it('Bug #6: finalizes intra-day partial billing rows after midnight once, then locks historical day against later price changes', async () => {
    const repo = createMemoryAdminRepository();
    const dayText = '2026-12-01';
    const dayStart = new Date('2026-12-01T00:00:00+08:00');
    const v1 = makePricingVersion(1, new Date('2026-11-30T00:00:00+08:00'), {
      flavorPricesJson: { 'm1.medium': '1.000000' },
      containerCpuHourlyPrice: '1.000000',
      containerMemoryGbHourlyPrice: '0.000000',
    });

    await runInCloudWorkspace(OS_SCOPE, async () => {
      const ledger = await repo.createBillingLedgerResource({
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

      // Step 1: Intra-day estimate at 06:00 -> finalized === false, 6h * 1.0 = 6.0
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
      expect(partial.lineItems).toHaveLength(1);
      expect(partial.lineItems[0]!.pretaxAmount).toBe(6);
      expect((partial.lineItems[0]!.rawPayload as any).finalized).toBe(false);

      await repo.replaceBillingDay({
        cloudProvider: 'openstack',
        cloudAccountUid: OS_SCOPE.accountUid,
        billingDate: dayText,
        lineItems: partial.lineItems,
        anomalies: [],
      });

      // Step 2: Next day sync -> sees finalized=false and finalizes full 24h (24.0) with finalized=true
      let activeVersions = [v1];
      const syncSvc = new BillingSyncService(
        repo,
        {} as any,
        {
          getExecutionAccountContext: async () => ({
            provider: 'openstack',
            accountUid: OS_SCOPE.accountUid,
            accountUidResolved: true,
          }),
        } as any,
        undefined,
        { listVersionsForWorkspace: async () => activeVersions } as any,
      );
      await syncSvc.syncRange({ startAt: dayText, endAt: dayText });
      const finalizedItems = await repo.listBillingLineItems({
        startAt: new Date(`${dayText}T00:00:00.000Z`),
        endAt: new Date(`${dayText}T00:00:00.000Z`),
        cloudProvider: 'openstack',
        cloudAccountUid: OS_SCOPE.accountUid,
      });
      expect(finalizedItems).toHaveLength(1);
      expect(finalizedItems[0]!.pretaxAmount).toBe(24);
      expect((finalizedItems[0]!.rawPayload as any).finalized).toBe(true);

      // Step 3: Even if pricing version changes later, finalized historical day stays locked at 24.0
      activeVersions = [
        makePricingVersion(1, new Date('2026-11-30T00:00:00+08:00'), {
          containerCpuHourlyPrice: '9.000000',
          containerMemoryGbHourlyPrice: '0.000000',
        }),
      ];
      await syncSvc.syncRange({ startAt: dayText, endAt: dayText });
      const afterSecondSync = await repo.listBillingLineItems({
        startAt: new Date(`${dayText}T00:00:00.000Z`),
        endAt: new Date(`${dayText}T00:00:00.000Z`),
        cloudProvider: 'openstack',
        cloudAccountUid: OS_SCOPE.accountUid,
      });
      expect(afterSecondSync[0]!.pretaxAmount).toBe(24);
    });
  });

  it('Bug #7: persists real BillingLedgerResource for ContainerHostLease (never dropped by platformBillingItems) and marks OpenStack lifecycle resources issued', async () => {
    const repo = createMemoryAdminRepository();
    const dayText = '2026-12-02';
    const dayStart = new Date('2026-12-02T00:00:00+08:00');
    const v1 = makePricingVersion(1, new Date('2026-12-01T00:00:00+08:00'));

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

      const syncSvc = new BillingSyncService(
        repo,
        {} as any,
        {
          getExecutionAccountContext: async () => ({
            provider: 'openstack',
            accountUid: OS_SCOPE.accountUid,
            accountUidResolved: true,
          }),
        } as any,
        undefined,
        { listVersionsForWorkspace: async () => [v1] } as any,
        containerPersistence as any,
      );

      const syncResult = await syncSvc.syncRange({ startAt: dayText, endAt: dayText });
      expect(syncResult.importedLineItems).toBe(1);

      const proof = await loadPlatformBillingProof(repo);
      const rawItems = await repo.listBillingLineItems({
        startAt: new Date(`${dayText}T00:00:00.000Z`),
        endAt: new Date(`${dayText}T00:00:00.000Z`),
      });
      // Must NOT use synthetic 'lease:...' ID; platformBillingItems MUST retain the container charge!
      expect(rawItems[0]!.matchedLedgerId).not.toMatch(/^lease:/);
      const verified = platformBillingItems(rawItems, proof);
      expect(verified).toHaveLength(1);
      // 2 vCPU * 1.0 + 2 GB * 0.5 = 3.0/h * 24h = 72.0
      expect(verified[0]!.pretaxAmount).toBe(72);

      // BillingLifecycleService marks synced OpenStack resources as 'issued' (pendingResourceCount === 0)
      const lifecycle = new BillingLifecycleService(repo, {
        units: async () => [],
        tasks: async () => [],
        settings: async () => ({ mode: 'resource' }),
      } as any);
      const loaded = await lifecycle.load({ startAt: dayText, endAt: dayText });
      expect(loaded.entries).toHaveLength(1);
      expect(loaded.entries[0]!.pendingResourceCount).toBe(0);
      expect(loaded.entries[0]!.resources[0]!.state).toBe('issued');
      expect(loaded.entries[0]!.billingStatus).toBe('issued');
    });
  });

  it('Bug #8: sums range_hybrid deployment quotas, isolates multi-host ledgers by lease.id, and bills reused instanceId cleanly', async () => {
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
      cloudWorkspace: { findUnique: jest.fn(async () => ({ accountUid: OS_SCOPE.accountUid, activeCloudAccountContextId: 'ctx-1' })) },
      containerHostPoolNode: { findFirst: jest.fn(async () => ({ id: 'node-1' })) },
      containerHostLease: {
        create: jest.fn(async ({ data }: any) => {
          const row = { id: `lease-${leases.length + 1}`, ...data, createdAt: new Date(), updatedAt: new Date() };
          leases.push(row);
          return row;
        }),
        findMany: jest.fn(async ({ where }: any) =>
          leases.filter((l) => l.instanceId === where.instanceId && l.status !== 'released'),
        ),
        findFirst: jest.fn(async ({ where }: any) =>
          leases.find((l) => l.instanceId === where.instanceId && l.status !== 'released') ?? null,
        ),
        updateMany: jest.fn(async ({ where, data }: any) => {
          for (const l of leases) {
            if (l.instanceId === where.instanceId && l.status !== 'released') {
              Object.assign(l, data);
            }
          }
          return { count: 1 };
        }),
      },
      billingLedgerResource: {
        findFirst: jest.fn(async ({ where }: any) =>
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

    // Multi-host range_hybrid on the SAME rangeInstanceId creates TWO distinct ledgers with summed quotas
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
      deploymentDetails: {
        deployments: [{ nodeKey: 'db', cpuLimit: 4, memoryLimitMb: 8192 }],
      },
    });
    expect(ledgers).toHaveLength(2);
    expect(ledgers[0].cloudResourceId).toBe(`container:${l1.id}`);
    expect(ledgers[0].tagsSnapshot).toMatchObject({ ContainerCpuLimit: 4, ContainerMemoryGb: 3 });
    expect(ledgers[1].cloudResourceId).toBe(`container:${l2.id}`);
    expect(ledgers[1].tagsSnapshot).toMatchObject({ ContainerCpuLimit: 4, ContainerMemoryGb: 8 });

    // Releasing then reusing the same instanceId creates a brand-new active ledger (releasedAt: null)
    const releasedAt = new Date('2026-12-02T12:00:00Z');
    await persistence.updateLeaseStatus(OS_SCOPE.cloudWorkspaceId, 'range-multi-1', 'released', {
      releasedAt,
      billingEndAt: releasedAt,
    });
    expect(ledgers[0].releasedAt).toEqual(releasedAt);
    expect(ledgers[1].releasedAt).toEqual(releasedAt);

    const reusedStart = new Date('2026-12-03T00:00:00Z');
    const l3 = await persistence.recordLease({
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      hostKey: 'host-c',
      leaseKind: 'single_isolated',
      instanceId: 'range-multi-1',
      ownerUserId: 'u1',
      billingStartAt: reusedStart,
      deploymentDetails: { cpuLimit: 2, memoryLimitMb: 2048 },
    });
    expect(ledgers).toHaveLength(3);
    expect(ledgers[2].cloudResourceId).toBe(`container:${l3.id}`);
    expect(ledgers[2].releasedAt).toBeNull();
    expect(ledgers[2].billingStartAt).toEqual(reusedStart);
  });

  it('Wave2 #9 (D2-P1-6): syncContainerBillingLedger populates rangeInstanceId, singleInstanceBatchId, sourceProvisionJobId, and actual regionId', async () => {
    const createdLedgers: any[] = [];
    const prismaMock = {
      cloudWorkspace: {
        findUnique: jest.fn(async () => ({
          accountUid: OS_SCOPE.accountUid,
          activeCloudAccountContextId: 'ctx-region-2',
        })),
      },
      cloudAccountContext: {
        findUnique: jest.fn(async () => ({ regionId: 'RegionTwo' })),
      },
      rangeInstance: {
        findUnique: jest.fn(async () => ({
          id: 'inst-teach-ctr-1',
          singleInstanceBatchId: 'batch-teach-1',
          singleInstanceConfig: { regionId: 'RegionEast' },
          resourceSummary: null,
        })),
      },
      provisionJob: {
        findFirst: jest.fn(async () => ({ id: 'job-create-99' })),
      },
      containerHostPoolNode: { findFirst: jest.fn(async () => ({ id: 'node-1' })) },
      containerHostLease: {
        create: jest.fn(async ({ data }: any) => ({
          id: 'lease-teach-1',
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
      },
      billingLedgerResource: {
        findFirst: jest.fn(async () => null),
        create: jest.fn(async ({ data }: any) => {
          createdLedgers.push(data);
          return { id: 'ledger-teach-1', ...data };
        }),
      },
    };
    const persistence = new ContainerHostPoolPersistenceService(prismaMock as any);
    await persistence.recordLease({
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      hostKey: 'single-1',
      leaseKind: 'single_isolated',
      instanceId: 'inst-teach-ctr-1',
      ownerUserId: 'learner-1',
      deploymentDetails: { cpuLimit: 2, memoryLimitMb: 1024 },
    });

    expect(createdLedgers).toHaveLength(1);
    expect(createdLedgers[0]).toMatchObject({
      cloudResourceId: 'container:lease-teach-1',
      regionId: 'RegionEast',
      rangeInstanceId: 'inst-teach-ctr-1',
      singleInstanceBatchId: 'batch-teach-1',
      sourceProvisionJobId: 'job-create-99',
    });
  });

  it('Review #134 P1-5: BillingSyncService.syncOpenStackDates fallback ledger resolves real regionId, rangeInstanceId, singleInstanceBatchId, and sourceProvisionJobId', async () => {
    const createdLedgers: any[] = [];
    const repo = {
      listBillingLedgerResources: jest.fn(async () => []),
      listBillingImageImportResources: jest.fn(async () => []),
      listPackedImageArtifacts: jest.fn(async () => []),
      listBillingManagedCosBuckets: jest.fn(async () => []),
      listRangeInstances: jest.fn(async () => [
        {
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
        },
      ]),
      listProvisionJobs: jest.fn(async () => [
        {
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
        },
      ]),
      createBillingLedgerResource: jest.fn(async (input: any) => {
        const rec = { id: `ledger-${createdLedgers.length + 1}`, ...input };
        createdLedgers.push(rec);
        return rec;
      }),
      listBillingLineItems: jest.fn(async () => []),
      replaceBillingDay: jest.fn(async () => undefined),
      replaceBillingLineItemsForBatch: jest.fn(async () => []),
      replaceBillingAnomaliesForBatch: jest.fn(async () => []),
    };
    const syncService = new BillingSyncService(
      repo as any,
      {} as any,
      {
        getExecutionAccountContext: jest.fn(async () => ({
          provider: 'openstack',
          accountUid: OS_SCOPE.accountUid,
          accountUidResolved: true,
          defaultRegion: 'RegionDefault2',
        })),
      } as any,
      undefined,
      {
        listVersionsForWorkspace: jest.fn(async () => [
          makePricingVersion(1, new Date('2026-01-01T00:00:00.000Z'), {
            containerCpuHourlyPrice: '0.100000',
            containerMemoryGbHourlyPrice: '0.050000',
          }),
        ]),
      } as any,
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
      } as any,
    );

    await runInCloudWorkspace(OS_SCOPE, () =>
      syncService.syncRange({ startAt: '2026-12-27', endAt: '2026-12-27' }),
    );

    expect(createdLedgers).toHaveLength(2);
    expect(createdLedgers[0]).toMatchObject({
      cloudResourceId: 'container:lease-fallback-1',
      regionId: 'RegionWest',
      rangeInstanceId: 'inst-single-ctr-1',
      singleInstanceBatchId: 'batch-fallback-1',
      sourceProvisionJobId: 'job-create-fallback-1',
    });
    expect(createdLedgers[1]).toMatchObject({
      cloudResourceId: 'container:lease-fallback-unlinked',
      regionId: 'RegionDefault2',
      rangeInstanceId: null,
      singleInstanceBatchId: null,
      sourceProvisionJobId: null,
    });
  });
});
