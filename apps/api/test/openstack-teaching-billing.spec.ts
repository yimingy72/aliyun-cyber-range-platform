import { ConflictException } from '@nestjs/common';
import { frozenTeachingImage } from '../src/teaching/teaching-image-source';
import { ClassHostAccessService } from '../src/teaching/class-host-access.service';
import { TeachingInstancesService } from '../src/teaching/teaching-instances.service';
import {
  OPENSTACK_TEACHING_BILLING_UNCONFIGURED_NOTICE,
  readTeachingBilling,
} from '../src/teaching/teaching-billing-query';
import { canManageClass, type ClassSnapshot } from '../src/teaching/class-policy';
import { BillingSyncService } from '../src/admin/billing-sync.service';
import { BillingController } from '../src/admin/billing.controller';
import { BillingService } from '../src/admin/billing.service';
import {
  isValidOpenStackLedgerResourceId,
  mapOpenStackResourceTypeToLedgerType,
  releaseRangeInstanceBillingLedger,
  syncRangeInstanceBillingLedger,
} from '../src/admin/billing-ledger-sync';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

const OS_SCOPE = {
  cloudWorkspaceId: 'ws-os-teaching',
  provider: 'openstack' as const,
  accountUid: '1a2b3c4d:11111111-1111-4111-8111-111111111111',
};

describe('OpenStack teaching whitelist, private cloud billing, and UUIDv4 asset ledger sync', () => {
  it('accepts openstack provider in frozenTeachingImage and class-policy snapshots', () => {
    const frozen = frozenTeachingImage({
      assetId: 'asset-os-1',
      name: 'Ubuntu OpenStack',
      sourceSnapshotId: 'snap-os-1',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      provider: 'openstack',
      cloudAccountUid: OS_SCOPE.accountUid,
      cloudAccountContextId: 'ctx-os-1',
      regionId: 'RegionOne',
      zoneId: 'nova',
      imageId: '33333333-3333-4333-8333-333333333333',
      sourceScope: 'custom',
    });
    expect(frozen?.provider).toBe('openstack');

    const snapshot: ClassSnapshot = {
      id: 'class-os-1',
      name: 'OpenStack Lab',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      cloudWorkspace: { id: OS_SCOPE.cloudWorkspaceId, displayName: 'Private OS', provider: 'openstack' },
      createdByUserId: 'teacher-1',
      deletedAt: null,
      teacherIds: ['teacher-1'],
      activeLearnerIds: ['learner-1'],
      openTaskCount: 1,
      scheduledTaskCount: 0,
    };
    expect(canManageClass(snapshot, 'teacher-1', false)).toBe(true);
  });

  it('allows OpenStack VNC in ClassHostAccessService and returns rewritten noVNC URL', async () => {
    const updatedAt = new Date('2026-12-14T00:00:00.000Z');
    const accountUpdatedAt = new Date('2026-12-14T00:00:00.000Z');
    const serverUuid = '22222222-2222-4222-8222-222222222222';
    const tx = {
      cloudAccountContext: {
        findFirst: jest.fn(async () => ({ updatedAt: accountUpdatedAt })),
      },
      platformAuditEvent: { create: jest.fn(async () => ({})) },
      operationAuditEvent: { create: jest.fn(async () => ({})) },
    };
    const db = {
      $transaction: jest.fn(async (fn: (client: unknown) => Promise<unknown>) => fn(tx)),
    };
    const maintenance = {
      resolve: jest.fn(async () => ({
        row: {
          id: 'inst-os-1',
          name: 'lab-single',
          status: 'running',
          updatedAt,
          resourceSummary: { mode: 'opentofu', hostIds: { host: serverUuid } },
          singleInstanceConfig: { hostKey: 'host' },
        },
        scope: {
          workspaceId: OS_SCOPE.cloudWorkspaceId,
          classId: 'class-1',
          learnerId: 'learner-1',
          attemptId: 'att-1',
          paperItemId: 'item-1',
          deadline: new Date(Date.now() + 3600_000).toISOString(),
        },
        source: {
          cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
          provider: 'openstack',
          cloudAccountUid: OS_SCOPE.accountUid,
          cloudAccountContextId: 'ctx-os-1',
          regionId: 'RegionOne',
        },
        eligible: { taskId: 'task-1' },
      })),
    };
    const nodes = {
      openVerifiedClassVnc: jest.fn(
        async () => 'https://portal.example.com/vnc-proxy/os1/vnc_auto.html?token=xyz',
      ),
    };

    const service = new ClassHostAccessService(db as any, maintenance as any, nodes as any);
    const req = {
      authContext: { source: 'web' as const, delegatedScopes: undefined, oauthClientId: null },
      adminUser: { id: 'teacher-1', role: 'user' as const },
      headers: { 'x-cloud-workspace-id': OS_SCOPE.cloudWorkspaceId },
    };
    const result = await service.access(req as any, 'teaching', 'single', 'inst-os-1', 'vnc');
    expect(result).toEqual({
      webTerminalUrl: 'https://portal.example.com/vnc-proxy/os1/vnc_auto.html?token=xyz',
    });
    expect(nodes.openVerifiedClassVnc).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: 'inst-os-1', hostId: serverUuid, nodeId: 'host' }),
    );
  });

  it('returns internal_estimate unconfigured status in readTeachingBilling for OpenStack without public-cloud bill API calls', async () => {
    const queryRaw = jest
      .fn()
      .mockResolvedValueOnce([{ count: 1, groups: [{ classId: 'class-1', learnerId: null }] }])
      .mockResolvedValueOnce([
        {
          instanceId: 'inst-1',
          instanceName: 'os-env',
          createdAt: new Date('2026-12-10T00:00:00Z'),
          round: 1,
          taskId: 'task-1',
          taskTitle: 'Lab 1',
          classId: 'class-1',
          className: 'OpenStack Class',
          learnerId: 'learner-1',
          username: 'stu1',
          questionTitle: 'Q1',
          owned: true,
        },
      ])
      .mockResolvedValueOnce([]);
    const tx = {
      cloudWorkspace: { findUnique: jest.fn(async () => ({ provider: 'openstack' })) },
      openStackPricingVersion: { count: jest.fn(async () => 0) },
      $queryRaw: queryRaw,
      billingLineItem: { findMany: jest.fn(async () => []) },
      billingCoverageUnit: { findMany: jest.fn(async () => []) },
      billingReconcileTask: { findMany: jest.fn(async () => []) },
    };

    const page = await readTeachingBilling(
      tx as any,
      { workspaceId: OS_SCOPE.cloudWorkspaceId, classIds: null },
      { view: 'classes', page: 1, pageSize: 20 },
    );
    expect(page.billingMode).toBe('internal_estimate');
    expect(page.billingSource).toBe('internal_estimate');
    expect(page.pricingStatus).toBe('unconfigured');
    expect(page.notice).toBe(OPENSTACK_TEACHING_BILLING_UNCONFIGURED_NOTICE);
    expect(page.total).toBe(1);
    expect(page.items[0]).toMatchObject({
      classId: 'class-1',
      className: 'OpenStack Class',
      taskCount: 1,
      environmentCount: 1,
    });
  });

  it('runs OpenStack internal estimation in scheduled/manual billing sync and allows CSV export without calling public-cloud BSS APIs', async () => {
    const repo = createMemoryAdminRepository();
    const bssClient = { listDailyBillingItems: jest.fn(async () => []) };
    const spaces = [
      { id: 'ws-os', provider: 'openstack' as const, accountUid: OS_SCOPE.accountUid, isReadOnly: false, capabilities: { billingSync: true } },
      { id: 'ws-ali', provider: 'alibaba_cloud' as const, accountUid: '1234567890', isReadOnly: false },
    ];
    const syncedWorkspaceIds: string[] = [];
    const systemConfig = {
      listExecutionCloudWorkspaces: jest.fn(async () => spaces),
      runInWorkspace: jest.fn(async (id: string, work: () => Promise<unknown>) => {
        const space = spaces.find((s) => s.id === id)!;
        syncedWorkspaceIds.push(id);
        return runInCloudWorkspace(
          { cloudWorkspaceId: space.id, provider: space.provider, accountUid: space.accountUid },
          work,
        );
      }),
      getBillingReconciliationMode: jest.fn(async () => 'resource'),
      getExecutionAccountContext: jest.fn(async () => ({
        provider: 'openstack',
        accountUid: OS_SCOPE.accountUid,
        accountUidResolved: true,
      })),
    };

    const syncService = new BillingSyncService(repo, bssClient as any, systemConfig as any);
    await (syncService as any).syncScheduledWorkspaces(7);
    expect(syncedWorkspaceIds).toEqual(['ws-os', 'ws-ali']);
    expect(bssClient.listDailyBillingItems).not.toHaveBeenCalled();

    await runInCloudWorkspace(OS_SCOPE, async () => {
      const syncResult = await syncService.syncRange({ startAt: '2026-12-01', endAt: '2026-12-02' });
      expect(syncResult).toMatchObject({
        billingSource: 'internal_estimate',
        pricingStatus: 'unconfigured',
        importedLineItems: 0,
      });

      const billingService = new BillingService(repo);
      const controller = new BillingController(billingService, syncService);
      const ctrlRes = await controller.sync({ startAt: '2026-12-01', endAt: '2026-12-02' } as any);
      expect(ctrlRes).toMatchObject({ billingSource: 'internal_estimate', pricingStatus: 'unconfigured' });

      const platformCsv = await billingService.exportPlatformCsv({});
      expect(platformCsv).toContain('billingSource,internal_estimate');
      expect(platformCsv).toContain('pricingStatus,unconfigured');
      const usersCsv = await billingService.exportUsersCsv({});
      expect(usersCsv).toContain('userId,username,currency,pretaxAmount,itemCount');
      const userItemsCsv = await billingService.exportUserItemsCsv('u1', {});
      expect(userItemsCsv).toContain('billingDate,billCycle,productCode');
    });
  });

  it('syncs and releases OpenStack UUIDv4 asset ledger records across compute, storage, and networking resources', async () => {
    expect(mapOpenStackResourceTypeToLedgerType('openstack_compute_instance_v2')).toBe('ecs');
    expect(mapOpenStackResourceTypeToLedgerType('openstack_blockstorage_volume_v3')).toBe('disk');
    expect(mapOpenStackResourceTypeToLedgerType('openstack_networking_floatingip_v2')).toBe('eip');
    expect(mapOpenStackResourceTypeToLedgerType('openstack_networking_router_v2')).toBe('nat_gateway');
    expect(mapOpenStackResourceTypeToLedgerType('openstack_networking_network_v2')).toBe('unknown');
    expect(isValidOpenStackLedgerResourceId('22222222-2222-4222-8222-222222222222')).toBe(true);
    expect(
      isValidOpenStackLedgerResourceId(
        '99999999-9999-4999-8999-999999999999:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        'dnat_entry',
      ),
    ).toBe(true);

    await runInCloudWorkspace(OS_SCOPE, async () => {
      const repo = createMemoryAdminRepository();
      const serverUuid = '22222222-2222-4222-8222-222222222222';
      const volumeUuid = '33333333-3333-4333-8333-333333333333';
      const netUuid = '44444444-4444-4444-8444-444444444444';
      const subnetUuid = '55555555-5555-4555-8555-555555555555';
      const portUuid = '66666666-6666-4666-8666-666666666666';
      const sgUuid = '77777777-7777-4777-8777-777777777777';
      const routerUuid = '88888888-8888-4888-8888-888888888888';
      const fipUuid = '99999999-9999-4999-8999-999999999999';
      const pfUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

      const instance = await repo.createRangeInstance({
        name: 'os-ledger-range',
        status: 'running',
        ownerUserId: 'user-1',
        cloudProvider: 'openstack',
      });
      const createJob = await repo.createProvisionJob({
        rangeInstanceId: instance.id,
        jobType: 'create',
        triggeredBy: 'user-1',
      });
      await repo.updateProvisionJob(createJob.id, { status: 'running', startedAt: new Date() });

      const summary = {
        mode: 'opentofu' as const,
        vpcId: netUuid,
        hostIds: { web: serverUuid },
        systemDiskIds: { web: volumeUuid },
        subnetIds: { dmz: subnetUuid },
        secondaryNetworkInterfaceIds: { extra: portUuid },
        securityGroupIds: { sg: sgUuid },
        natGatewayIds: { router: routerUuid },
        eipAllocationIds: { fip: fipUuid },
        dnatEntryIds: { pf: `${fipUuid}:${pfUuid}` },
        executionContext: {
          provider: 'openstack' as const,
          cloudAccountContextId: 'ctx-os-1',
          cloudAccountUid: OS_SCOPE.accountUid,
          regionId: 'RegionOne',
          zoneId: 'nova',
        },
      };
      const updated = await repo.updateRangeInstance(instance.id, { resourceSummary: summary });

      await syncRangeInstanceBillingLedger({
        repository: repo,
        instance: updated,
        regionId: 'RegionOne',
        cloudAccountUid: OS_SCOPE.accountUid,
        resourceSummary: summary,
        sourceProvisionJobId: createJob.id,
        billingStartAt: new Date(),
      });

      const ledgers = await repo.listBillingLedgerResources({ rangeInstanceId: instance.id });
      expect(ledgers).toHaveLength(9);
      expect(ledgers.every((l) => l.cloudProvider === 'openstack' && l.releasedAt === null)).toBe(true);
      expect(ledgers.find((l) => l.cloudResourceId === serverUuid)?.tagsSnapshot).toEqual({
        OpenStackResourceType: 'openstack_compute_instance_v2',
      });
      expect(ledgers.find((l) => l.cloudResourceId === netUuid)?.tagsSnapshot).toEqual({
        OpenStackResourceType: 'openstack_networking_network_v2',
      });

      const steps = await repo.listProvisionJobStepLogs(createJob.id);
      expect(steps.some((s) => s.stepName === 'platform_billing_creation_inventory')).toBe(true);

      const releasedAt = new Date();
      await releaseRangeInstanceBillingLedger(repo, updated, releasedAt);
      const afterRelease = await repo.listBillingLedgerResources({ rangeInstanceId: instance.id });
      expect(afterRelease.every((l) => l.releasedAt?.getTime() === releasedAt.getTime())).toBe(true);
    });
  });

  it('allows OpenStack class/workspace single-instance expiry and power timing in TeachingInstancesService', async () => {
    const serverUuid = '22222222-2222-4222-8222-222222222222';
    const future = new Date(Date.now() + 2 * 3600_000);
    const updatedAt = new Date('2026-12-14T00:00:00.000Z');
    const row = {
      id: 'inst-os-class-1',
      name: 'class-os-single',
      status: 'running',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      cloudProvider: 'openstack',
      ownerUserId: 'learner-1',
      creatorUserId: 'learner-1',
      teachingAttemptId: null,
      teachingPaperItemId: null,
      instanceMode: 'single',
      singleInstanceConfig: {
        executionBackend: 'opentofu',
        hostKey: 'host',
        cloudAccountContextId: 'ctx-os-1',
        cloudAccountUid: OS_SCOPE.accountUid,
        regionId: 'RegionOne',
      },
      singleInstanceBatchId: 'batch-1',
      accessEntry: null,
      resourceSummary: { mode: 'opentofu', hostIds: { host: serverUuid } },
      powerControl: null,
      updatedAt,
      expiresAt: future,
      teachingAttempt: null,
      teachingPaperItem: null,
      lastJob: null,
    };
    const tx = {
      cloudAccountContext: {
        findMany: jest.fn(async () => [
          {
            id: 'ctx-os-1',
            accountUid: OS_SCOPE.accountUid,
            cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
            provider: 'openstack',
            regionId: 'RegionOne',
            updatedAt,
          },
        ]),
      },
      provisionJob: { findMany: jest.fn(async () => []) },
    };
    const service = new TeachingInstancesService({} as any, {} as any, {} as any);
    const expiryFacts = await (service as any).workspaceSingleFacts(tx, [row], OS_SCOPE, 'expiry');
    expect(expiryFacts.has(row.id)).toBe(true);
    const stopFacts = await (service as any).workspaceSingleFacts(tx, [row], OS_SCOPE, 'economical_stop');
    expect(stopFacts.has(row.id)).toBe(true);
    const scheduleFacts = await (service as any).workspaceSingleFacts(tx, [row], OS_SCOPE, 'schedule');
    expect(scheduleFacts.has(row.id)).toBe(true);
  });
});
