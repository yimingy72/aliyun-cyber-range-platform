import {
  isValidOpenStackLedgerResourceId,
  mapOpenStackResourceTypeToLedgerType,
  releaseRangeInstanceBillingLedger,
  syncRangeInstanceBillingLedger,
} from '../src/admin/billing-ledger-sync';
import { BillingSyncService } from '../src/admin/billing-sync.service';
import { BillingController } from '../src/admin/billing.controller';
import { BillingService } from '../src/admin/billing.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { ClassHostAccessService } from '../src/teaching/class-host-access.service';
import { canManageClass, type ClassSnapshot } from '../src/teaching/class-policy';
import { OPENSTACK_TEACHING_BILLING_UNCONFIGURED_NOTICE, readTeachingBilling } from '../src/teaching/teaching-billing-query';
import { frozenTeachingImage } from '../src/teaching/teaching-image-source';
import { TeachingInstancesService } from '../src/teaching/teaching-instances.service';
import { createPrismaStub } from './support/prisma-stub';

const OS_SCOPE = { cloudWorkspaceId: 'ws-os-teaching', provider: 'openstack' as const, accountUid: '1a2b3c4d:11111111-1111-4111-8111-111111111111' };

describe('OpenStack teaching whitelist, private cloud billing, and UUIDv4 asset ledger sync', () => {
  it('accepts openstack in frozenTeachingImage, class-policy, ClassHostAccessService VNC & TeachingInstancesService workspaceSingleFacts', async () => {
    expect(frozenTeachingImage({ assetId: 'a1', name: 'Ubuntu OS', sourceSnapshotId: 's1', cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId, provider: 'openstack', cloudAccountUid: OS_SCOPE.accountUid, cloudAccountContextId: 'ctx-1', regionId: 'RegionOne', zoneId: 'nova', imageId: '33333333-3333-4333-8333-333333333333', sourceScope: 'custom' })?.provider).toBe('openstack');
    const snap: ClassSnapshot = { id: 'c1', name: 'OS Lab', cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId, cloudWorkspace: { id: OS_SCOPE.cloudWorkspaceId, displayName: 'OS', provider: 'openstack' }, createdByUserId: 't1', deletedAt: null, teacherIds: ['t1'], activeLearnerIds: ['l1'], openTaskCount: 1, scheduledTaskCount: 0 };
    expect(canManageClass(snap, 't1', false)).toBe(true);

    const updatedAt = new Date('2026-12-14T00:00:00.000Z');
    const serverUuid = '22222222-2222-4222-8222-222222222222';
    const tx = { cloudAccountContext: { findFirst: jest.fn(async () => ({ updatedAt })) }, platformAuditEvent: { create: jest.fn(async () => ({})) }, operationAuditEvent: { create: jest.fn(async () => ({})) } };
    const nodes = { openVerifiedClassVnc: jest.fn(async () => 'https://portal.example.com/vnc-proxy/os1/vnc_auto.html?token=xyz') };
    const accessSvc = new ClassHostAccessService(
      { $transaction: jest.fn(async (fn: any) => fn(tx)) } as any,
      { resolve: jest.fn(async () => ({ row: { id: 'inst-os-1', name: 'lab-single', status: 'running', updatedAt, resourceSummary: { mode: 'opentofu', hostIds: { host: serverUuid } }, singleInstanceConfig: { hostKey: 'host' } }, scope: { workspaceId: OS_SCOPE.cloudWorkspaceId, classId: 'c1', learnerId: 'l1', attemptId: 'att-1', paperItemId: 'i1', deadline: new Date(Date.now() + 3600_000).toISOString() }, source: { cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId, provider: 'openstack', cloudAccountUid: OS_SCOPE.accountUid, cloudAccountContextId: 'ctx-1', regionId: 'RegionOne' }, eligible: { taskId: 't1' } })) } as any,
      nodes as any,
    );
    expect(await accessSvc.access({ authContext: { source: 'web', oauthClientId: null }, adminUser: { id: 't1', role: 'user' }, headers: { 'x-cloud-workspace-id': OS_SCOPE.cloudWorkspaceId } } as any, 'teaching', 'single', 'inst-os-1', 'vnc')).toEqual({ webTerminalUrl: 'https://portal.example.com/vnc-proxy/os1/vnc_auto.html?token=xyz' });

    const row = { id: 'inst-os-class-1', name: 'class-os-single', status: 'running', cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId, cloudProvider: 'openstack', ownerUserId: 'l1', creatorUserId: 'l1', teachingAttemptId: null, teachingPaperItemId: null, instanceMode: 'single', singleInstanceConfig: { executionBackend: 'opentofu', hostKey: 'host', cloudAccountContextId: 'ctx-1', cloudAccountUid: OS_SCOPE.accountUid, regionId: 'RegionOne' }, singleInstanceBatchId: 'batch-1', accessEntry: null, resourceSummary: { mode: 'opentofu', hostIds: { host: serverUuid } }, powerControl: null, updatedAt, expiresAt: new Date(Date.now() + 7200_000), teachingAttempt: null, teachingPaperItem: null, lastJob: null };
    const teachTx = { cloudAccountContext: { findMany: jest.fn(async () => [{ id: 'ctx-1', accountUid: OS_SCOPE.accountUid, cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId, provider: 'openstack', regionId: 'RegionOne', updatedAt }]) }, provisionJob: { findMany: jest.fn(async () => []) } };
    const teachSvc = new TeachingInstancesService({} as any, {} as any, {} as any);
    for (const mode of ['expiry', 'economical_stop', 'schedule']) {
      expect((await (teachSvc as any).workspaceSingleFacts(teachTx, [row], OS_SCOPE, mode)).has(row.id)).toBe(true);
    }
  });

  it('handles OpenStack teaching billing, scheduled/manual sync without BSS calls, and UUIDv4 ledger sync/release', async () => {
    // readTeachingBilling unconfigured status
    const tx = {
      cloudWorkspace: { findUnique: jest.fn(async () => ({ provider: 'openstack' })) },
      openStackPricingVersion: { count: jest.fn(async () => 0) },
      $queryRaw: jest.fn()
        .mockResolvedValueOnce([{ count: 1, groups: [{ classId: 'c1', learnerId: null }] }])
        .mockResolvedValueOnce([{ instanceId: 'i1', instanceName: 'os-env', createdAt: new Date('2026-12-10T00:00:00Z'), round: 1, taskId: 't1', taskTitle: 'Lab 1', classId: 'c1', className: 'OS Class', learnerId: 'l1', username: 'stu1', questionTitle: 'Q1', owned: true }])
        .mockResolvedValueOnce([]),
      billingLineItem: { findMany: jest.fn(async () => []) },
      billingCoverageUnit: { findMany: jest.fn(async () => []) },
      billingReconcileTask: { findMany: jest.fn(async () => []) },
    };
    const page = await readTeachingBilling(tx as any, { workspaceId: OS_SCOPE.cloudWorkspaceId, classIds: null }, { view: 'classes', page: 1, pageSize: 20 });
    expect(page).toMatchObject({ billingMode: 'internal_estimate', pricingStatus: 'unconfigured', notice: OPENSTACK_TEACHING_BILLING_UNCONFIGURED_NOTICE, total: 1 });

    // Scheduled/manual sync + CSV export without public-cloud BSS calls
    const { prisma, adminTx } = createPrismaStub();
    const bssClient = { listDailyBillingItems: jest.fn(async () => []) };
    const spaces = [
      { id: 'ws-os', provider: 'openstack' as const, accountUid: OS_SCOPE.accountUid, isReadOnly: false, capabilities: { billingSync: true } },
      { id: 'ws-ali', provider: 'alibaba_cloud' as const, accountUid: '1234567890', isReadOnly: false },
    ];
    const syncedIds: string[] = [];
    const sysCfg = {
      listExecutionCloudWorkspaces: jest.fn(async () => spaces),
      runInWorkspace: jest.fn(async (id: string, work: () => Promise<unknown>) => {
        const s = spaces.find((x) => x.id === id)!;
        syncedIds.push(id);
        return runInCloudWorkspace({ cloudWorkspaceId: s.id, provider: s.provider, accountUid: s.accountUid }, work);
      }),
      getBillingReconciliationMode: jest.fn(async () => 'resource'),
      getExecutionAccountContext: jest.fn(async () => ({ provider: 'openstack', accountUid: OS_SCOPE.accountUid, accountUidResolved: true })),
    };
    const syncSvc = new BillingSyncService(prisma, bssClient as any, sysCfg as any, undefined, undefined, adminTx);
    await (syncSvc as any).syncScheduledWorkspaces(7);
    expect(syncedIds).toEqual(['ws-os', 'ws-ali']);
    expect(bssClient.listDailyBillingItems).not.toHaveBeenCalled();

    await runInCloudWorkspace(OS_SCOPE, async () => {
      expect(await syncSvc.syncRange({ startAt: '2026-12-01', endAt: '2026-12-02' })).toMatchObject({ billingSource: 'internal_estimate', pricingStatus: 'unconfigured', importedLineItems: 0 });
      const billingSvc = new BillingService(prisma);
      expect(await new BillingController(billingSvc, syncSvc).sync({ startAt: '2026-12-01', endAt: '2026-12-02' } as any)).toMatchObject({ billingSource: 'internal_estimate' });
      expect(await billingSvc.exportPlatformCsv({})).toContain('billingSource,internal_estimate');
      expect(await billingSvc.exportUsersCsv({})).toContain('userId,username,currency,pretaxAmount,itemCount');
      expect(await billingSvc.exportUserItemsCsv('u1', {})).toContain('billingDate,billCycle,productCode');

      // UUIDv4 ledger sync + release
      expect(mapOpenStackResourceTypeToLedgerType('openstack_compute_instance_v2')).toBe('ecs');
      expect(mapOpenStackResourceTypeToLedgerType('openstack_blockstorage_volume_v3')).toBe('disk');
      expect(mapOpenStackResourceTypeToLedgerType('openstack_networking_floatingip_v2')).toBe('eip');
      expect(mapOpenStackResourceTypeToLedgerType('openstack_networking_router_v2')).toBe('nat_gateway');
      expect(mapOpenStackResourceTypeToLedgerType('openstack_networking_network_v2')).toBe('unknown');
      expect(isValidOpenStackLedgerResourceId('22222222-2222-4222-8222-222222222222')).toBe(true);
      expect(isValidOpenStackLedgerResourceId('99999999-9999-4999-8999-999999999999:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'dnat_entry')).toBe(true);

      const inst = await prisma.rangeInstance.create({ data: { name: 'os-ledger-range', status: 'running', ownerUserId: 'user-1', cloudProvider: 'openstack' } });
      const job = await prisma.provisionJob.create({ data: { rangeInstanceId: inst.id, jobType: 'create', triggeredBy: 'user-1', status: 'running', startedAt: new Date() } });
      const summary = {
        mode: 'opentofu' as const, vpcId: '44444444-4444-4444-8444-444444444444', hostIds: { web: '22222222-2222-4222-8222-222222222222' },
        systemDiskIds: { web: '33333333-3333-4333-8333-333333333333' }, subnetIds: { dmz: '55555555-5555-4555-8555-555555555555' },
        secondaryNetworkInterfaceIds: { extra: '66666666-6666-4666-8666-666666666666' }, securityGroupIds: { sg: '77777777-7777-4777-8777-777777777777' },
        natGatewayIds: { router: '88888888-8888-4888-8888-888888888888' }, eipAllocationIds: { fip: '99999999-9999-4999-8999-999999999999' },
        dnatEntryIds: { pf: '99999999-9999-4999-8999-999999999999:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        executionContext: { provider: 'openstack' as const, cloudAccountContextId: 'ctx-1', cloudAccountUid: OS_SCOPE.accountUid, regionId: 'RegionOne', zoneId: 'nova' },
      };
      const updated = await prisma.rangeInstance.update({ where: { id: inst.id }, data: { resourceSummary: summary } });
      await syncRangeInstanceBillingLedger({ prisma, adminTx, instance: updated as any, regionId: 'RegionOne', cloudAccountUid: OS_SCOPE.accountUid, resourceSummary: summary, sourceProvisionJobId: job.id, billingStartAt: new Date() });

      const ledgers = await prisma.billingLedgerResource.findMany({ where: { rangeInstanceId: inst.id } });
      expect(ledgers).toHaveLength(9);
      expect(ledgers.every((l: any) => l.cloudProvider === 'openstack' && l.releasedAt === null)).toBe(true);
      expect((await prisma.provisionJobStepLog.findMany({ where: { jobId: job.id } })).some((s: any) => s.stepName === 'platform_billing_creation_inventory')).toBe(true);

      const releasedAt = new Date();
      await releaseRangeInstanceBillingLedger(prisma, updated as any, releasedAt);
      expect((await prisma.billingLedgerResource.findMany({ where: { rangeInstanceId: inst.id } })).every((l: any) => l.releasedAt?.getTime() === releasedAt.getTime())).toBe(true);
    });
  });
});
