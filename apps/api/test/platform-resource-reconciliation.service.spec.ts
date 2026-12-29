import type { RangeInstanceRecord, ProvisionJobRecord } from '../src/admin/admin-record.types';
import { clearOpenStackTokenCache } from '../src/admin/openstack-client';
import { buildOpenStackAccountUid } from '../src/admin/openstack-types';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import * as adminQueries from '../src/database/admin-queries';
import { rangeInstanceUpdateData } from '../src/database/admin-transactions.service';
import {
  AliyunEcsResourceClient,
  type AliyunEcsInstanceResource,
  PlatformResourceReconciliationService,
} from '../src/provisioning/platform-resource-reconciliation.service';
import { createPrismaStub } from './support/prisma-stub';

afterEach(() => jest.restoreAllMocks());

describe('PlatformResourceReconciliationService', () => {
  it('does not rewrite an active range or tag its disks from a background cloud observation', async () => {
    const { prisma, adminTx } = createPrismaStub();
    const instance = await adminTx.createRangeInstance({
      name: 'recoverable-range',
      status: 'creating',
      instanceMode: 'range',
    });
    const ecsClient = {
      getDefaultCredentials: jest.fn().mockResolvedValue({
        accessKeyId: 'test-ak',
        accessKeySecret: 'test-sk',
        regionId: 'cn-hangzhou',
      }),
      listPlatformManagedInstances: jest.fn().mockResolvedValue([
        {
          instanceId: 'i-recoverable-01',
          diskIds: ['d-recoverable-01'],
          tags: {
            CreatedBy: 'cyber-range-platform',
            PlatformManaged: 'true',
            RangeInstanceId: instance.id,
            PlatformHostKey: 'entry',
          },
        },
      ]),
      tagResources: jest.fn().mockResolvedValue(undefined),
    };
    const service = new PlatformResourceReconciliationService(
      prisma,
      ecsClient as unknown as AliyunEcsResourceClient,
      adminTx,
    );

    await expect(service.reconcile(new Date('2026-07-28T00:00:00.000Z'))).resolves.toEqual({
      recovered: 0,
      drifts: 0,
      skipped: false,
    });
    expect(await prisma.rangeInstance.findUnique({ where: { id: instance.id } })).toMatchObject({ status: 'creating', resourceSummary: null });
    expect(ecsClient.tagResources).not.toHaveBeenCalled();
  });

  it('records terminal legacy resources without an account binding as drift without assigning user bills or changing state', async () => {
    const { prisma, adminTx } = createPrismaStub();
    const instance = await adminTx.createRangeInstance({ name: 'legacy', instanceMode: 'range', status: 'destroy_failed', ownerUserId: 'alice', errorSummary: 'cleanup denied' });
    const job = await prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'destroy', triggeredBy: 'alice' } });
    await prisma.provisionJob.update({ where: { id: job.id }, data: { status: 'failed' } });
    await prisma.rangeInstance.update({ where: { id: instance.id }, data: { lastJobId: job.id } });
    const client = { getDefaultCredentials: jest.fn(async () => ({ accessKeyId: 'fixture', accessKeySecret: 'fixture', regionId: 'cn-hangzhou', accountUid: 'uid-other', cloudAccountContextId: 'context-other', accountUidResolved: true })),
      listPlatformManagedInstances: jest.fn(async () => [{ instanceId: 'i-unknown', diskIds: ['d-unknown'], tags: { CreatedBy: 'cyber-range-platform', PlatformManaged: 'true', RangeInstanceId: instance.id, PlatformHostKey: 'entry', PlatformUserId: 'alice' } }]), tagResources: jest.fn() };
    const service = new PlatformResourceReconciliationService(prisma, client as any, adminTx);
    expect(await service.reconcile()).toEqual({ recovered: 0, drifts: 1, skipped: false });
    expect(await prisma.rangeInstance.findUnique({ where: { id: instance.id } })).toMatchObject({ status: 'destroy_failed', resourceSummary: null, errorSummary: 'cleanup denied' });
    expect(await prisma.billingLedgerResource.findMany()).toEqual([]); expect(client.tagResources).not.toHaveBeenCalled();
  });

  it('persists critical drift instead of deleting a cloud ECS without a platform record', async () => {
    const { prisma, adminTx } = createPrismaStub();
    const upsertDrift = jest.spyOn(adminQueries, 'upsertCloudResourceDriftQuery');
    const ecsClient = {
      getDefaultCredentials: jest.fn().mockResolvedValue({
        accessKeyId: 'test-ak',
        accessKeySecret: 'test-sk',
        regionId: 'cn-hangzhou',
      }),
      listPlatformManagedInstances: jest.fn().mockResolvedValue([
        {
          instanceId: 'i-orphaned-01',
          diskIds: ['d-orphaned-01'],
          tags: {
            CreatedBy: 'cyber-range-platform',
            PlatformManaged: 'true',
            RangeInstanceId: 'missing-range-instance',
            PlatformHostKey: 'entry',
          },
        },
      ]),
      tagResources: jest.fn(),
    };
    const service = new PlatformResourceReconciliationService(
      prisma,
      ecsClient as unknown as AliyunEcsResourceClient,
      adminTx,
    );

    await expect(service.reconcile(new Date('2026-07-28T00:00:00.000Z'))).resolves.toEqual({
      recovered: 0,
      drifts: 1,
      skipped: false,
    });
    expect(upsertDrift).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        regionId: 'cn-hangzhou',
        cloudResourceType: 'ecs',
        cloudResourceId: 'i-orphaned-01',
        rangeInstanceId: 'missing-range-instance',
        severity: 'critical',
      }),
    );
    expect(ecsClient.tagResources).not.toHaveBeenCalled();
  });
});

describe('OpenTofu member reconciliation isolation', () => {
  async function fixture(count = 1) {
    const { prisma, adminTx } = createPrismaStub();
    const credentials = { accessKeyId: 'fixture-ak', accessKeySecret: 'fixture-sk', regionId: 'cn-hangzhou',
      accountUid: 'account-a', cloudAccountContextId: 'context-a', accountUidResolved: true };
    const instances: RangeInstanceRecord[] = [];
    const jobs: ProvisionJobRecord[] = [];
    const cloud: AliyunEcsInstanceResource[] = [];
    for (let index = 0; index < count; index++) {
      const instance = await adminTx.createRangeInstance({ name: `tofu-${index}`, instanceMode: 'single', status: 'running',
        ownerUserId: 'alice', singleInstanceBatchId: 'batch-a',
        singleInstanceConfig: { executionBackend: 'opentofu', cloudAccountUid: 'account-a', cloudAccountContextId: 'context-a',
          regionId: 'cn-hangzhou', hostKey: 'ecs' } as never,
        resourceSummary:{mode:'opentofu',hostIds:{ecs:`i-${index}`},systemDiskIds:{ecs:`d-${index}`},diskInventoryHostIds:{ecs:`i-${index}`}} });
      const job: any = await prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'alice' } });
      await prisma.provisionJob.update({ where: { id: job.id }, data: { status: 'succeeded' } });
      await prisma.rangeInstance.update({ where: { id: instance.id }, data: { lastJobId: job.id } });
      instances.push(instance); jobs.push(job);
      cloud.push({ instanceId: `i-${index}`, diskIds: [`d-${index}`], tags: {
        CreatedBy: 'cyber-range-platform', PlatformManaged: 'true', ExecutionBackend: 'opentofu',
        CloudAccountUid: 'account-a', CloudAccountContextId: 'context-a', RangeInstanceId: instance.id,
        SingleInstanceBatchId: 'batch-a', PlatformUserId: 'alice', PlatformScope: 'user',
        PlatformResourceType: 'ecs', PlatformHostKey: 'ecs', PlatformCreateJobId: job.id,
      } });
    }
    const client = { getDefaultCredentials: jest.fn(async () => credentials), listPlatformManagedInstances: jest.fn(async () => cloud), verifyRecordedDisks:jest.fn(async()=>true), tagResources: jest.fn() };
    const service = new PlatformResourceReconciliationService(prisma, client as unknown as AliyunEcsResourceClient, adminTx);
    return { prisma, adminTx, credentials, instances, jobs, cloud, client, service };
  }

  it('skips all 50 early-ready members while any of their current operations are pending or running', async () => {
    const test = await fixture(50);
    for (const [index, instance] of test.instances.entries()) {
      const job = await test.prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, triggeredBy: 'alice',
        status: index % 2 ? 'pending' : 'running', jobType: ['create', 'retry', 'destroy', 'refresh_status'][index % 4] as never } });
      await test.prisma.rangeInstance.update({ where: { id: instance.id }, data: { lastJobId: job.id } });
    }
    const update = jest.spyOn(test.prisma.rangeInstance, 'update');
    await expect(test.service.reconcile()).resolves.toEqual({ recovered: 0, drifts: 0, skipped: false });
    expect(update).not.toHaveBeenCalled();
    expect(test.client.tagResources).not.toHaveBeenCalled();
    expect(await test.prisma.billingLedgerResource.findMany()).toEqual([]);
  });

  it('reconciles a completed member from its persisted disk inventory, preserving OpenTofu mode and exact account and original billing time', async () => {
    const test = await fixture();
    const instance = test.instances[0];
    const oldStart = new Date('2026-10-01T00:00:00Z');
    const prior = await adminQueries.createBillingLedgerResourceQuery(test.prisma, { regionId: 'cn-hangzhou', cloudResourceId: 'i-0', cloudResourceType: 'ecs',
      cloudAccountUid: null, billingScope: 'user', ownerUserId: 'alice', rangeInstanceId: instance.id,
      singleInstanceBatchId: 'batch-a', sourceProvisionJobId: test.jobs[0].id, billingStartAt: oldStart });
    await test.service.reconcile(new Date('2026-10-09T00:00:00Z'));
    const current = await test.prisma.rangeInstance.findUnique({ where: { id: instance.id } });
    expect(current?.resourceSummary).toMatchObject({ mode: 'opentofu', hostIds: { ecs: 'i-0' }, systemDiskIds: { ecs: 'd-0' } });
    const rows: any[] = await test.prisma.billingLedgerResource.findMany();
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.id === prior.id)).toMatchObject({ cloudAccountUid: 'account-a', billingStartAt: oldStart, sourceProvisionJobId: test.jobs[0].id });
    expect(rows.find(row => row.cloudResourceId === 'd-0')).toMatchObject({ cloudAccountUid: 'account-a', billingStartAt: instance.createdAt,
      ownerUserId: 'alice', singleInstanceBatchId: 'batch-a', rangeInstanceId: instance.id });
    expect(test.client.tagResources).not.toHaveBeenCalled();
  });

  it.each(['account', 'context', 'region', 'unresolved', 'owner', 'batch', 'host', 'source-job', 'tag-account', 'tag-context', 'tag-mode', 'tag-scope'])('does not adopt a resource with mismatched %s', async kind => {
    const test = await fixture();
    if (kind === 'account') test.credentials.accountUid = 'account-other';
    if (kind === 'context') test.credentials.cloudAccountContextId = 'context-other';
    if (kind === 'region') test.credentials.regionId = 'cn-beijing';
    if (kind === 'unresolved') test.credentials.accountUidResolved = false;
    if (kind === 'owner') test.cloud[0].tags.PlatformUserId = 'bob';
    if (kind === 'batch') test.cloud[0].tags.SingleInstanceBatchId = 'other';
    if (kind === 'host') test.cloud[0].tags.PlatformHostKey = 'other';
    if (kind === 'source-job') test.cloud[0].tags.PlatformCreateJobId = 'missing';
    if (kind === 'tag-account') test.cloud[0].tags.CloudAccountUid = 'other';
    if (kind === 'tag-context') test.cloud[0].tags.CloudAccountContextId = 'other';
    if (kind === 'tag-mode') test.cloud[0].tags.ExecutionBackend = 'ecs-native';
    if (kind === 'tag-scope') test.cloud[0].tags.PlatformScope = 'platform';
    const update = jest.spyOn(test.prisma.rangeInstance, 'update');
    const drift = jest.spyOn(adminQueries, 'upsertCloudResourceDriftQuery');
    await test.service.reconcile();
    expect(update).not.toHaveBeenCalled();
    expect(test.client.tagResources).not.toHaveBeenCalled();
    expect(await test.prisma.billingLedgerResource.findMany()).toEqual([]);
    expect(drift).toHaveBeenCalledWith(test.prisma, expect.objectContaining({ severity: 'critical', cloudResourceId: 'i-0' }));
  });

  it.each(['pending_destroy', 'destroying', 'destroyed', 'destroy_failed', 'create_failed'])('does not revive a %s member from a stale pre-destroy cloud snapshot', async status => {
    const test = await fixture();
    test.client.listPlatformManagedInstances.mockImplementationOnce(async () => {
      await test.adminTx.withSingleInstanceControlLock(async () => {
        const destroy = await test.prisma.provisionJob.create({ data: { rangeInstanceId: test.instances[0].id, jobType: 'destroy', triggeredBy: 'alice' } });
        await test.prisma.rangeInstance.update({ where: { id: test.instances[0].id }, data: rangeInstanceUpdateData({ status: status as never, lastJobId: destroy.id, resourceSummary: null }) });
      });
      return test.cloud;
    });
    await test.service.reconcile();
    expect(await test.prisma.rangeInstance.findUnique({ where: { id: test.instances[0].id } })).toMatchObject({ status, resourceSummary: null });
    expect(await test.prisma.billingLedgerResource.findMany()).toEqual([]);
    expect(test.client.tagResources).not.toHaveBeenCalled();
  });

  it('finishes the short database reconciliation before a newly queued destroy takes its control lock', async () => {
    const test = await fixture();
    let enter!: () => void, resume!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const resumeRead = new Promise<void>(resolve => { resume = resolve; });
    const origFind = adminQueries.findBillingLedgerResourceQuery;
    jest.spyOn(adminQueries, 'findBillingLedgerResourceQuery').mockImplementationOnce(async (db, filter) => {
      enter();
      await resumeRead;
      return origFind(db, filter);
    });
    const reconcile = test.service.reconcile();
    let destroy: Promise<void> | undefined;
    try {
      await Promise.race([entered, reconcile.then(() => {
        throw new Error('Reconciliation completed before reaching the ledger lookup');
      })]);
      let destroyEntered = false;
      destroy = test.adminTx.withSingleInstanceControlLock(async () => {
        destroyEntered = true;
        await test.prisma.rangeInstance.update({ where: { id: test.instances[0].id }, data: rangeInstanceUpdateData({ status: 'destroyed', resourceSummary: null }) });
      });
      await Promise.resolve();
      expect(destroyEntered).toBe(false);
    } finally {
      resume();
      await Promise.all([reconcile, destroy]);
    }
    expect(await test.prisma.rangeInstance.findUnique({ where: { id: test.instances[0].id } })).toMatchObject({ status: 'destroyed', resourceSummary: null });
    expect(test.client.tagResources).not.toHaveBeenCalled();
  });

  it.each(['create_failed', 'destroy_failed', 'destroyed'])('records only a proven surviving ECS for %s without adopting unrecorded attached disks', async status => {
    const test = await fixture();
    const instance = test.instances[0];
    await test.prisma.provisionJob.update({ where: { id: test.jobs[0].id }, data: { status: 'failed' } });
    await adminQueries.createBillingLedgerResourceQuery(test.prisma, { regionId: 'cn-hangzhou', cloudResourceId: 'i-0', cloudResourceType: 'ecs',
      cloudAccountUid: 'account-a', billingScope: 'user', ownerUserId: 'alice', rangeInstanceId: instance.id,
      singleInstanceBatchId: 'batch-a', sourceProvisionJobId: test.jobs[0].id, billingStartAt: instance.createdAt });
    await test.prisma.rangeInstance.update({ where: { id: instance.id }, data: rangeInstanceUpdateData({ status: status as never, resourceSummary: null, errorSummary: 'cleanup requires retry' }) });
    test.cloud[0].diskIds.push('d-attached');
    const update = jest.spyOn(test.prisma.rangeInstance, 'update');
    const drift = jest.spyOn(adminQueries, 'upsertCloudResourceDriftQuery');
    await expect(test.service.reconcile()).resolves.toEqual({ recovered: 0, drifts: 1, skipped: false });
    expect(update).not.toHaveBeenCalled();
    expect(test.client.tagResources).not.toHaveBeenCalled();
    expect(await test.prisma.rangeInstance.findUnique({ where: { id: instance.id } })).toMatchObject({ status, resourceSummary: null, errorSummary: 'cleanup requires retry' });
    const ledgers: any[] = await test.prisma.billingLedgerResource.findMany();
    expect(ledgers.map(row => row.cloudResourceId).sort()).toEqual(['i-0']);
    expect(ledgers.every(row => row.cloudAccountUid === 'account-a'
      && row.sourceProvisionJobId === test.jobs[0].id && row.ownerUserId === 'alice' && row.releasedAt === null)).toBe(true);
    expect(drift).toHaveBeenCalledWith(test.prisma, expect.objectContaining({ severity: 'critical', rangeInstanceId: instance.id }));
  });

  it.each(['create_failed', 'destroy_failed', 'destroyed'])('does not adopt an unrecorded physical ECS with copied tags for a %s member', async status => {
    const test = await fixture();
    await test.prisma.rangeInstance.update({ where: { id: test.instances[0].id }, data: { status: status as never } });
    test.cloud[0].instanceId = 'i-unrecorded';
    const before = await test.prisma.rangeInstance.findUnique({ where: { id: test.instances[0].id } });
    const drift = jest.spyOn(adminQueries, 'upsertCloudResourceDriftQuery');
    expect(await test.service.reconcile()).toEqual({ recovered: 0, drifts: 1, skipped: false });
    expect(await test.prisma.billingLedgerResource.findMany()).toEqual([]);
    expect(await test.prisma.rangeInstance.findUnique({ where: { id: test.instances[0].id } })).toEqual(before);
    expect(drift).toHaveBeenCalledWith(test.prisma, expect.objectContaining({ cloudResourceId: 'i-unrecorded', severity: 'critical' }));
    expect(test.client.tagResources).not.toHaveBeenCalled();
  });

  it('requires durable creation evidence when a terminal member has lost its runtime inventory', async () => {
    const test = await fixture();
    await test.prisma.rangeInstance.update({ where: { id: test.instances[0].id }, data: rangeInstanceUpdateData({ status: 'destroyed', resourceSummary: null }) });
    expect(await test.service.reconcile()).toEqual({ recovered: 0, drifts: 1, skipped: false });
    expect(await test.prisma.billingLedgerResource.findMany()).toEqual([]);
  });

  it.each(['account', 'owner', 'instance', 'batch', 'source-job'])('does not use a historical physical-ID collision with a different %s as creation evidence', async mismatch => {
    const test = await fixture();
    const instance = test.instances[0];
    await test.prisma.rangeInstance.update({ where: { id: instance.id }, data: rangeInstanceUpdateData({ status: 'destroyed', resourceSummary: null }) });
    const prior = await adminQueries.createBillingLedgerResourceQuery(test.prisma, { regionId: 'cn-hangzhou', cloudResourceId: 'i-0', cloudResourceType: 'ecs',
      cloudAccountUid: mismatch === 'account' ? 'other-account' : 'account-a', billingScope: 'user',
      ownerUserId: mismatch === 'owner' ? 'bob' : 'alice', rangeInstanceId: mismatch === 'instance' ? 'other-instance' : instance.id,
      singleInstanceBatchId: mismatch === 'batch' ? 'other-batch' : 'batch-a',
      sourceProvisionJobId: mismatch === 'source-job' ? 'other-job' : test.jobs[0].id,
      billingStartAt: instance.createdAt, releasedAt: new Date('2026-10-01') });
    expect(await test.service.reconcile()).toEqual({ recovered: 0, drifts: 1, skipped: false });
    expect(await test.prisma.billingLedgerResource.findMany()).toEqual([prior]);
  });

  it('does not reopen unverified disk charges while recording a proven surviving failed ECS', async () => {
    const test = await fixture();
    const instance = test.instances[0];
    await test.prisma.rangeInstance.update({ where: { id: instance.id }, data: { status: 'destroy_failed' } });
    const disk = await adminQueries.createBillingLedgerResourceQuery(test.prisma, { regionId: 'cn-hangzhou', cloudResourceId: 'd-0', cloudResourceType: 'disk',
      cloudAccountUid: 'account-a', billingScope: 'user', ownerUserId: 'alice', rangeInstanceId: instance.id,
      singleInstanceBatchId: 'batch-a', sourceProvisionJobId: test.jobs[0].id, billingStartAt: instance.createdAt,
      releasedAt: new Date('2026-10-01') });
    test.client.verifyRecordedDisks.mockResolvedValue(false);
    expect(await test.service.reconcile()).toEqual({ recovered: 0, drifts: 1, skipped: false });
    const ledgers: any[] = await test.prisma.billingLedgerResource.findMany();
    expect(ledgers.find(row => row.id === disk.id)).toEqual(disk);
    expect(ledgers.find(row => row.cloudResourceType === 'ecs')).toMatchObject({ cloudResourceId: 'i-0', releasedAt: null });
    expect(ledgers).toHaveLength(2);
    expect(await test.prisma.rangeInstance.findUnique({ where: { id: instance.id } })).toMatchObject({ status: 'destroy_failed' });
  });

  it.each(['running', 'create_failed', 'destroy_failed', 'destroyed'])('syncs only the observed physical ECS and its verified disks for a %s recovery inventory', async status => {
    const test = await fixture();
    const instance = test.instances[0];
    const summary = { ...instance.resourceSummary!, hostIds: { ecs: 'i-0', 'ecs-recovery-1': 'i-recovery' },
      systemDiskIds: { ecs: 'd-0', 'ecs-recovery-1': 'd-recovery' },
      dataDiskIds: { 'ecs:d-data-0': 'd-data-0', 'ecs-recovery-1:d-data-recovery': 'd-data-recovery',
        'ecs-recovery-1:d-unbilled-recovery': 'd-unbilled-recovery' },
      diskInventoryHostIds: { ecs: 'i-0', 'ecs-recovery-1': 'i-recovery' },
      diskOwnershipProofs: { 'd-data-0': { instanceId: 'i-0', method: 'persisted' as const },
        'd-data-recovery': { instanceId: 'i-recovery', method: 'persisted' as const },
        'd-unbilled-recovery': { instanceId: 'i-recovery', method: 'persisted' as const } } };
    const before = await test.prisma.rangeInstance.update({ where: { id: instance.id }, data: rangeInstanceUpdateData({ status: status as never, resourceSummary: summary }) }) as unknown as RangeInstanceRecord;
    const releasedAt = new Date('2026-10-01');
    const unobserved = await Promise.all(([
      ['i-recovery', 'ecs'], ['d-recovery', 'disk'], ['d-data-recovery', 'disk'],
    ] as const).map(([cloudResourceId, cloudResourceType]) => adminQueries.createBillingLedgerResourceQuery(test.prisma, {
      regionId: 'cn-hangzhou', cloudResourceId, cloudResourceType, cloudAccountUid: 'account-a', billingScope: 'user',
      ownerUserId: 'alice', rangeInstanceId: instance.id, singleInstanceBatchId: 'batch-a',
      sourceProvisionJobId: test.jobs[0].id, billingStartAt: instance.createdAt, releasedAt })));
    const diskClient = new AliyunEcsResourceClient({} as never);
    test.client.verifyRecordedDisks.mockImplementation(async () => diskClient.verifyRecordedDisks(test.credentials, before, 'i-0'));
    const request = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      RequestId: 'fixture-disks', TotalCount: 2, PageNumber: 1, PageSize: 100,
      Disks: { Disk: [{ DiskId: 'd-0', InstanceId: 'i-0', Type: 'system', Tags: { Tag: [] } },
        { DiskId: 'd-data-0', InstanceId: 'i-0', Type: 'data', Tags: { Tag: [] } }] },
    }), { status: 200 }));
    try {
      expect(await test.service.reconcile()).toEqual({ recovered: 0, drifts: status === 'running' ? 0 : 1, skipped: false });
      expect(request).toHaveBeenCalledTimes(1);
      expect(JSON.parse(new URL(String(request.mock.calls[0][0])).searchParams.get('DiskIds')!)).toEqual(['d-0', 'd-data-0']);
      const ledgers: any[] = await test.prisma.billingLedgerResource.findMany();
      for (const prior of unobserved) expect(ledgers.find(row => row.id === prior.id)).toEqual(prior);
      expect(ledgers.filter(row => !unobserved.some(prior => prior.id === row.id)).map(row => row.cloudResourceId).sort())
        .toEqual(['d-0', 'd-data-0', 'i-0']);
      expect(ledgers.filter(row => ['d-0', 'd-data-0', 'i-0'].includes(row.cloudResourceId)))
        .toEqual(expect.arrayContaining([expect.objectContaining({ cloudResourceId: 'd-data-0', releasedAt: null,
          ownerUserId: 'alice', singleInstanceBatchId: 'batch-a', sourceProvisionJobId: test.jobs[0].id })]));
      expect(await test.prisma.rangeInstance.findUnique({ where: { id: instance.id } })).toEqual(before);
      expect(test.client.tagResources).not.toHaveBeenCalled();
    } finally { request.mockRestore(); }
  });

  it('can reopen only the proven recovery ECS and its verified disks while preserving its original inventory keys', async () => {
    const test = await fixture();
    const instance = test.instances[0];
    const summary = { ...instance.resourceSummary!, hostIds: { ecs: 'i-0', 'ecs-recovery-1': 'i-recovery' },
      systemDiskIds: { ecs: 'd-0', 'ecs-recovery-1': 'd-recovery' },
      dataDiskIds: { 'ecs-recovery-1:d-data-recovery': 'd-data-recovery' },
      diskInventoryHostIds: { ecs: 'i-0', 'ecs-recovery-1': 'i-recovery' },
      diskOwnershipProofs: { 'd-data-recovery': { instanceId: 'i-recovery', method: 'persisted' as const } } };
    const before = await test.prisma.rangeInstance.update({ where: { id: instance.id }, data: rangeInstanceUpdateData({ status: 'destroy_failed', resourceSummary: summary }) }) as unknown as RangeInstanceRecord;
    const releasedAt = new Date('2026-10-01');
    const existing = await Promise.all(([
      ['i-0', 'ecs'], ['d-0', 'disk'], ['i-recovery', 'ecs'], ['d-recovery', 'disk'], ['d-data-recovery', 'disk'],
    ] as const).map(([cloudResourceId, cloudResourceType]) => adminQueries.createBillingLedgerResourceQuery(test.prisma, {
      regionId: 'cn-hangzhou', cloudResourceId, cloudResourceType, cloudAccountUid: 'account-a', billingScope: 'user',
      ownerUserId: 'alice', rangeInstanceId: instance.id, singleInstanceBatchId: 'batch-a',
      sourceProvisionJobId: test.jobs[0].id, billingStartAt: instance.createdAt, releasedAt })));
    test.cloud[0].instanceId = 'i-recovery';
    const diskClient = new AliyunEcsResourceClient({} as never);
    test.client.verifyRecordedDisks.mockImplementation(async () => diskClient.verifyRecordedDisks(test.credentials, before, 'i-recovery'));
    const request = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      RequestId: 'fixture-disks', TotalCount: 2, PageNumber: 1, PageSize: 100,
      Disks: { Disk: [{ DiskId: 'd-recovery', InstanceId: 'i-recovery', Type: 'system', Tags: { Tag: [] } },
        { DiskId: 'd-data-recovery', InstanceId: 'i-recovery', Type: 'data', Tags: { Tag: [] } }] },
    }), { status: 200 }));
    try {
      expect(await test.service.reconcile()).toEqual({ recovered: 0, drifts: 1, skipped: false });
      expect(JSON.parse(new URL(String(request.mock.calls[0][0])).searchParams.get('DiskIds')!)).toEqual(['d-recovery', 'd-data-recovery']);
      const ledgers: any[] = await test.prisma.billingLedgerResource.findMany();
      expect(ledgers).toHaveLength(existing.length);
      for (const prior of existing) expect(ledgers.find(row => row.id === prior.id)).toEqual({ ...prior,
        updatedAt: ['i-0', 'd-0'].includes(prior.cloudResourceId) ? prior.updatedAt : expect.anything(),
        releasedAt: ['i-0', 'd-0'].includes(prior.cloudResourceId) ? releasedAt : null });
      expect(await test.prisma.rangeInstance.findUnique({ where: { id: instance.id } })).toEqual(before);
      expect(test.client.tagResources).not.toHaveBeenCalled();
    } finally { request.mockRestore(); }
  });

  it.each(['missing disk','foreign disk'])('reports %s without replacing disk ownership or closing its ledger', async () => {
    const test = await fixture(); test.client.verifyRecordedDisks.mockResolvedValue(false);
    expect(await test.service.reconcile()).toEqual({recovered:0,drifts:1,skipped:false});
    expect(await test.prisma.rangeInstance.findUnique({ where: { id: test.instances[0].id } })).toMatchObject({resourceSummary:{systemDiskIds:{ecs:'d-0'}}});
    expect(await test.prisma.billingLedgerResource.findMany()).toEqual([]); expect(test.client.tagResources).not.toHaveBeenCalled();
  });

  it('does not reopen released billing from a stale cloud snapshot after destruction completes during the read', async () => {
    const test = await fixture();
    test.client.listPlatformManagedInstances.mockImplementationOnce(async () => {
      await test.prisma.rangeInstance.update({ where: { id: test.instances[0].id }, data: rangeInstanceUpdateData({ status: 'destroyed', resourceSummary: null }) });
      const instance = await test.prisma.rangeInstance.findUnique({ where: { id: test.instances[0].id } });
      jest.spyOn(test.prisma.rangeInstance, 'findUnique').mockResolvedValue({ ...instance!, updatedAt: new Date(Date.now() + 1_000) } as any);
      return test.cloud;
    });
    await test.service.reconcile();
    expect(await test.prisma.billingLedgerResource.findMany()).toEqual([]);
    expect(test.client.tagResources).not.toHaveBeenCalled();
  });
});

describe('Aliyun ECS disk reconciliation query contract', () => {
  const credentials={accessKeyId:'fixture',accessKeySecret:'fixture',regionId:'cn-hangzhou',accountUid:'uid',cloudAccountContextId:'ctx',accountUidResolved:true};
  const instance={id:'range',ownerUserId:'alice',resourceSummary:{mode:'opentofu',hostIds:{host:'i-owned'},systemDiskIds:{host:'d-system'},
    dataDiskIds:{'host:data':'d-data'},diskInventoryHostIds:{host:'i-owned'},diskOwnershipProofs:{'d-data':{instanceId:'i-owned',method:'tags'}}}} as unknown as RangeInstanceRecord;
  it.each(['valid','missing','foreign'])('checks exact recorded system/data IDs using DescribeDisks: %s', async state => {
    const client=new AliyunEcsResourceClient({} as any);
    const query=jest.spyOn(client as any,'performRequest').mockImplementation(async (input:any)=>{
      expect(input.action).toBe('DescribeDisks'); expect(JSON.parse(input.parameters.DiskIds)).toEqual(['d-system','d-data']); expect(input.parameters.InstanceId).toBeUndefined();
      const rows=[{DiskId:'d-system',Type:'system',InstanceId:'i-owned'},...(state==='missing'?[]:[{DiskId:'d-data',Type:'data',InstanceId:'i-owned',Tags:{Tag:[{TagKey:'PlatformUserId',TagValue:state==='foreign'?'bob':'alice'}]}}])];
      return {RequestId:'disks',TotalCount:rows.length,PageNumber:1,PageSize:100,Disks:{Disk:rows}};
    });
    expect(await client.verifyRecordedDisks(credentials,instance,'i-owned')).toBe(state==='valid'); expect(query).toHaveBeenCalledTimes(1);
  });
  it('never reads cloud disks when the platform has no durable disk inventory', async()=>{
    const client=new AliyunEcsResourceClient({} as any); const query=jest.spyOn(client as any,'performRequest');
    expect(await client.verifyRecordedDisks(credentials,{...instance,resourceSummary:null},'i-owned')).toBe(false); expect(query).not.toHaveBeenCalled();
  });
  it('does not infer disk IDs from non-contract BlockDeviceMappings in DescribeInstances',async()=>{
    const client=new AliyunEcsResourceClient({} as any);
    jest.spyOn(client as any,'performRequest').mockResolvedValue({TotalCount:1,Instances:{Instance:[{InstanceId:'i-owned',BlockDeviceMappings:{BlockDeviceMapping:[{DiskId:'d-unproven'}]}}]}});
    expect((await client.describeInstances(credentials,['i-owned']))[0].diskIds).toEqual([]);
  });
});

describe('#2 PlatformResourceReconciliationService OpenStack support', () => {
  const AUTH_URL = 'https://keystone.review.local:5000/v3';
  const PROJECT_ID = '11111111-2222-4333-8444-555555555555';
  const ACCOUNT_UID = buildOpenStackAccountUid(AUTH_URL, PROJECT_ID);
  const OS_SCOPE = { cloudWorkspaceId: 'ws-os-review', provider: 'openstack' as const, accountUid: ACCOUNT_UID };
  const providerConfig = { authUrl: AUTH_URL, authType: 'application_credential' as const, projectId: PROJECT_ID };
  const originalFetch = globalThis.fetch;

  beforeEach(() => clearOpenStackTokenCache());
  afterEach(() => { globalThis.fetch = originalFetch; jest.restoreAllMocks(); });

  it('blocks OpenStack credentials from Aliyun APIs, reconciles Nova metadata, skips protected container hosts, and safely skips missing config / Nova 503', async () => {
    const fetchMock = jest.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const client = new AliyunEcsResourceClient({} as any);
    const osCreds = { provider: 'openstack' as const, accessKeyId: 'ak', accessKeySecret: 'sk', regionId: 'RegionOne', accountUid: ACCOUNT_UID, accountUidResolved: true, cloudAccountContextId: 'ctx-1', providerConfig };
    await expect(client.listPlatformManagedInstances(osCreds)).rejects.toThrow('openstack credentials cannot be sent to the Aliyun resource API');
    await expect(client.tagResources({ credentials: osCreds, resourceType: 'disk', resourceIds: ['vol-1'], tags: { a: 'b' } })).rejects.toThrow('openstack credentials cannot be sent to the Aliyun resource API');
    expect(fetchMock).not.toHaveBeenCalled();

    await runInCloudWorkspace(OS_SCOPE, async () => {
      const { prisma, adminTx } = createPrismaStub();
      const aligned = '22222222-2222-4222-8222-222222222201';
      const missingTag = '22222222-2222-4222-8222-222222222202';
      const orphan = '22222222-2222-4222-8222-222222222203';
      const zombie = '22222222-2222-4222-8222-222222222204';
      const warmHost = '22222222-2222-4222-8222-222222222205';

      const running = await adminTx.createRangeInstance({ name: 'ok', status: 'running', cloudProvider: 'openstack', ownerUserId: 'u1', resourceSummary: { mode: 'opentofu', hostIds: { web: aligned }, executionContext: { provider: 'openstack', cloudAccountContextId: 'ctx-1', cloudAccountUid: ACCOUNT_UID, regionId: 'RegionOne', zoneId: 'nova' } } });
      const okJob = await prisma.provisionJob.create({ data: { rangeInstanceId: running.id, jobType: 'create', triggeredBy: 'u1' } });
      await prisma.provisionJob.update({ where: { id: okJob.id }, data: { status: 'succeeded' } });
      await prisma.rangeInstance.update({ where: { id: running.id }, data: { lastJobId: okJob.id } });
      const destroyed = await adminTx.createRangeInstance({ name: 'dead', status: 'destroyed', cloudProvider: 'openstack', ownerUserId: 'u1', resourceSummary: { mode: 'opentofu', hostIds: { db: zombie }, executionContext: { provider: 'openstack', cloudAccountContextId: 'ctx-1', cloudAccountUid: ACCOUNT_UID, regionId: 'RegionOne', zoneId: 'nova' } } });

      globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/auth/tokens')) return new Response(JSON.stringify({ token: { expires_at: new Date(Date.now() + 3600_000).toISOString(), project: { id: PROJECT_ID }, catalog: [{ type: 'compute', endpoints: [{ interface: 'public', region_id: 'RegionOne', url: 'https://nova.review.local:8774/v2.1' }] }] } }), { status: 201, headers: { 'x-subject-token': 't', 'content-type': 'application/json' } });
        return new Response(JSON.stringify({ servers: [
          { id: aligned, name: 'a', status: 'ACTIVE', addresses: {}, metadata: { CreatedBy: 'cyber-range-platform', RangeInstanceId: running.id, PlatformUserId: 'u1' } },
          { id: missingTag, name: 'm', status: 'ACTIVE', addresses: {}, metadata: { CreatedBy: 'cyber-range-platform', PlatformManaged: 'true' } },
          { id: orphan, name: 'o', status: 'ACTIVE', addresses: {}, metadata: { CreatedBy: 'cyber-range-platform', RangeInstanceId: 'none' } },
          { id: zombie, name: 'z', status: 'ACTIVE', addresses: {}, metadata: { CreatedBy: 'cyber-range-platform', RangeInstanceId: destroyed.id, PlatformUserId: 'u1' } },
          { id: warmHost, name: 'w', status: 'ACTIVE', addresses: {}, metadata: { CreatedBy: 'cyber-range-platform', ContainerHostPoolId: 'pool-1', ContainerHostPoolState: 'idle' } },
          { id: '22222222-2222-4222-8222-222222222299', name: 'ext', status: 'ACTIVE', addresses: {}, metadata: { team: 'other' } },
        ] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch;

      const ecsClient = { getDefaultCredentials: jest.fn().mockResolvedValue(osCreds), listPlatformManagedInstances: jest.fn(), tagResources: jest.fn() };
      const upsertSpy = jest.spyOn(adminQueries, 'upsertCloudResourceDriftQuery');
      const resolveSpy = jest.spyOn(prisma.cloudResourceDrift, 'updateMany');
      const result = await new PlatformResourceReconciliationService(prisma, ecsClient as any, adminTx).reconcile(new Date(Date.now() + 1000));
      expect(result).toEqual({ recovered: 0, drifts: 3, skipped: false });
      expect(resolveSpy).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ cloudProvider: 'openstack', cloudResourceId: aligned }) }));
      const drifted = upsertSpy.mock.calls.map((c) => c[1].cloudResourceId);
      expect(drifted).toEqual(expect.arrayContaining([missingTag, orphan, zombie]));
      expect(drifted).not.toContain(warmHost);

      await expect(new PlatformResourceReconciliationService(prisma, { getDefaultCredentials: jest.fn().mockResolvedValue({ ...osCreds, providerConfig: null }), listPlatformManagedInstances: jest.fn() } as any, adminTx).reconcile()).resolves.toEqual({ recovered: 0, drifts: 0, skipped: true });
      globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => String(input).endsWith('/auth/tokens')
        ? new Response(JSON.stringify({ token: { expires_at: new Date(Date.now() + 3600_000).toISOString(), project: { id: PROJECT_ID }, catalog: [{ type: 'compute', endpoints: [{ interface: 'public', region_id: 'RegionOne', url: 'https://nova.review.local:8774/v2.1' }] }] } }), { status: 201, headers: { 'x-subject-token': 't', 'content-type': 'application/json' } })
        : new Response('Down', { status: 503 })) as typeof fetch;
      await expect(new PlatformResourceReconciliationService(prisma, ecsClient as any, adminTx).reconcile()).resolves.toEqual({ recovered: 0, drifts: 0, skipped: true });
    });
  });
});
