import {
  releaseRangeInstanceBillingLedger,
  syncRangeInstanceBillingLedger,
} from '../src/admin/billing-ledger-sync';
import type { ProvisionJobTopologySnapshot } from '../src/admin/admin.repository';
import { loadPlatformBillingProof } from '../src/admin/billing-platform-scope';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

describe('billing-ledger-sync', () => {
  it('creates ledger rows for instance-owned compute and network resources', async () => {
    const repository = createMemoryAdminRepository();
    const instance = await repository.createRangeInstance({
      name: 'lab-1',
      ownerUserId: 'user-1',
      status: 'running',
    });

    await syncRangeInstanceBillingLedger({
      repository,
      instance,
      regionId: 'cn-hangzhou',
      cloudAccountUid: 'account-1',
      resourceSummary: {
        mode: 'opentofu',
        hostIds: {
          dmz: 'i-dmz',
        },
        systemDiskIds: {
          dmz: 'd-dmz',
        },
        eipAllocationIds: {
          entry: 'eip-1',
        },
        natGatewayIds: {
          edge: 'ngw-1',
        },
      },
      sourceProvisionJobId: 'job-1',
      billingStartAt: new Date('2026-07-16T00:00:00.000Z'),
    });

    await expect(repository.listBillingLedgerResources()).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          cloudResourceId: 'i-dmz',
          cloudResourceType: 'ecs',
          billingScope: 'user',
          ownerUserId: 'user-1',
          rangeInstanceId: instance.id,
        }),
        expect.objectContaining({
          cloudResourceId: 'd-dmz',
          cloudResourceType: 'disk',
        }),
        expect.objectContaining({
          cloudResourceId: 'eip-1',
          cloudResourceType: 'eip',
        }),
        expect.objectContaining({
          cloudResourceId: 'ngw-1',
          cloudResourceType: 'nat_gateway',
        }),
      ]),
    );
  });

  it('records every owned full-image disk once and excludes unverified external disks', async () => {
    const repository = createMemoryAdminRepository();
    const instance = await repository.createRangeInstance({ name: 'full-image', ownerUserId: 'alice', status: 'running' });
    await syncRangeInstanceBillingLedger({ repository, instance, regionId: 'cn-hangzhou', cloudAccountUid: 'uid-alice',
      resourceSummary: { mode: 'opentofu', hostIds: { host: 'i-full-image' }, systemDiskIds: { host: 'd-system' },
        dataDiskIds: { 'host:1': 'd-data', 'host:2': 'd-data' }, unverifiedDiskIds: { 'host:3': 'd-external' } },
      sourceProvisionJobId: 'job-full-image', billingStartAt: new Date() });
    const rows = await repository.listBillingLedgerResources();
    expect(rows.map(row => row.cloudResourceId).sort()).toEqual(['d-data','d-system','i-full-image']);
    expect(rows.filter(row => row.cloudResourceType === 'disk')).toHaveLength(2);
    expect(rows.every(row => row.ownerUserId === 'alice' && row.cloudAccountUid === 'uid-alice')).toBe(true);
  });

  it('marks an instance ledger as released on destroy', async () => {
    const repository = createMemoryAdminRepository();
    const instance = await repository.createRangeInstance({
      name: 'lab-2',
      ownerUserId: 'user-1',
      status: 'running',
    });

    await repository.createBillingLedgerResource({
      regionId: 'cn-hangzhou',
      cloudResourceId: 'i-test',
      cloudResourceType: 'ecs',
      billingScope: 'user',
      ownerUserId: 'user-1',
      rangeInstanceId: instance.id,
      billingStartAt: new Date('2026-07-16T00:00:00.000Z'),
      tagsSnapshot: {},
    });

    const releasedAt = new Date('2026-07-16T12:00:00.000Z');
    await releaseRangeInstanceBillingLedger(repository, instance, releasedAt);

    await expect(repository.listBillingLedgerResources()).resolves.toEqual([
      expect.objectContaining({
        rangeInstanceId: instance.id,
        releasedAt,
      }),
    ]);
  });

  it('preserves the first successful launch as the source for existing resources when an instance is updated', async () => {
    const repository = createMemoryAdminRepository();
    const instance = await repository.createRangeInstance({
      name: 'lab-3',
      ownerUserId: 'user-1',
      status: 'running',
    });
    const initialStartAt = new Date('2026-07-16T02:03:42.000Z');
    const updateStartAt = new Date('2026-07-16T12:00:00.000Z');
    const createJob = await repository.createProvisionJob({
      rangeInstanceId: instance.id,
      jobType: 'create',
      triggeredBy: 'user-1',
    });
    await repository.updateProvisionJob(createJob.id, {
      status: 'succeeded',
      finishedAt: initialStartAt,
    });
    const updateJob = await repository.createProvisionJob({
      rangeInstanceId: instance.id,
      jobType: 'update',
      triggeredBy: 'user-1',
    });

    await syncRangeInstanceBillingLedger({
      repository,
      instance,
      regionId: 'cn-hangzhou',
      resourceSummary: {
        mode: 'opentofu',
        hostIds: { dmz: 'i-existing' },
        systemDiskIds: { dmz: 'd-existing' },
      },
      sourceProvisionJobId: createJob.id,
      billingStartAt: initialStartAt,
    });

    await repository.updateProvisionJob(updateJob.id, { status: 'running', startedAt: updateStartAt });
    await repository.createProvisionJobStepLog({ jobId: updateJob.id, stepName: 'tofu_apply', status: 'running', startedAt: updateStartAt });
    await syncRangeInstanceBillingLedger({
      repository,
      instance,
      regionId: 'cn-hangzhou',
      previousResourceSummary: { mode: 'opentofu', hostIds: { dmz: 'i-existing' }, systemDiskIds: { dmz: 'd-existing' } },
      resourceSummary: {
        mode: 'opentofu',
        hostIds: { dmz: 'i-existing' },
        systemDiskIds: { dmz: 'd-existing' },
        eipAllocationIds: { entry: 'eip-new' },
      },
      sourceProvisionJobId: updateJob.id,
      billingStartAt: updateStartAt,
    });

    await expect(repository.listBillingLedgerResources()).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          cloudResourceId: 'i-existing',
          cloudResourceType: 'ecs',
          sourceProvisionJobId: createJob.id,
          billingStartAt: initialStartAt,
        }),
        expect.objectContaining({
          cloudResourceId: 'd-existing',
          cloudResourceType: 'disk',
          sourceProvisionJobId: createJob.id,
          billingStartAt: initialStartAt,
        }),
        expect.objectContaining({
          cloudResourceId: 'eip-new',
          cloudResourceType: 'eip',
          sourceProvisionJobId: updateJob.id,
          billingStartAt: updateStartAt,
        }),
      ]),
    );
  });
  it.each(['succeeded', 'failed', 'running'] as const)('backfills a missing %s creation job without replacing it later', async status => {
    const repository = createMemoryAdminRepository();
    const instance = await repository.createRangeInstance({
      name: 'billing-ledger-range',
      ownerUserId: 'user-1',
      instanceMode: 'range',
      status: 'running',
    });
    const existing = await repository.createBillingLedgerResource({
      regionId: 'cn-hangzhou',
      cloudResourceId: 'i-billing-ledger-range',
      cloudResourceType: 'ecs',
      billingScope: 'user',
      ownerUserId: 'user-1',
      rangeInstanceId: instance.id,
      billingStartAt: new Date('2026-07-29T00:00:00.000Z'),
      tagsSnapshot: {},
    });
    const createJob = await repository.createProvisionJob({
      rangeInstanceId: instance.id,
      jobType: 'create',
      triggeredBy: 'user-1',
    });
    await repository.updateProvisionJob(createJob.id, {
      status,
      finishedAt: new Date('2026-07-29T00:00:00.000Z'),
    });
    const updateJob = await repository.createProvisionJob({
      rangeInstanceId: instance.id,
      jobType: 'update',
      triggeredBy: 'user-1',
    });

    await syncRangeInstanceBillingLedger({
      repository,
      instance,
      regionId: 'cn-hangzhou',
      resourceSummary: {
        mode: 'ecs-native',
        hostIds: {
          app: 'i-billing-ledger-range',
        },
      },
      sourceProvisionJobId: createJob.id,
      billingStartAt: new Date('2026-07-29T00:00:00.000Z'),
    });

    await expect(
      repository.findBillingLedgerResource({
        regionId: 'cn-hangzhou',
        cloudResourceId: 'i-billing-ledger-range',
        cloudResourceType: 'ecs',
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        id: existing.id,
        sourceProvisionJobId: createJob.id,
      }),
    );

    await syncRangeInstanceBillingLedger({
      repository,
      instance,
      regionId: 'cn-hangzhou',
      resourceSummary: {
        mode: 'ecs-native',
        hostIds: {
          app: 'i-billing-ledger-range',
        },
      },
      sourceProvisionJobId: updateJob.id,
      billingStartAt: new Date('2026-07-29T00:00:00.000Z'),
    });

    await expect(
      repository.findBillingLedgerResource({
        regionId: 'cn-hangzhou',
        cloudResourceId: 'i-billing-ledger-range',
        cloudResourceType: 'ecs',
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        id: existing.id,
        sourceProvisionJobId: createJob.id,
      }),
    );
  });

  it('preserves the original failed birth job when a retry observes the same native resource', async () => {
    const repository = createMemoryAdminRepository();
    const instance = await repository.createRangeInstance({
      name: 'retry-billing-ledger-range',
      ownerUserId: 'user-1',
      instanceMode: 'range',
      status: 'running',
    });
    const failedJob = await repository.createProvisionJob({
      rangeInstanceId: instance.id,
      jobType: 'create',
      triggeredBy: 'user-1',
    });
    await repository.updateProvisionJob(failedJob.id, {
      status: 'failed',
      finishedAt: new Date('2026-07-29T00:00:00.000Z'),
    });
    const retryJob = await repository.createProvisionJob({
      rangeInstanceId: instance.id,
      jobType: 'retry',
      triggeredBy: 'user-1',
    });
    const existing = await repository.createBillingLedgerResource({
      regionId: 'cn-hangzhou',
      cloudResourceId: 'i-retry-billing-ledger-range',
      cloudResourceType: 'ecs',
      billingScope: 'user',
      ownerUserId: 'user-1',
      rangeInstanceId: instance.id,
      sourceProvisionJobId: failedJob.id,
      billingStartAt: new Date('2026-07-29T00:00:00.000Z'),
      tagsSnapshot: {},
    });

    await syncRangeInstanceBillingLedger({
      repository,
      instance,
      regionId: 'cn-hangzhou',
      resourceSummary: {
        mode: 'ecs-native',
        hostIds: {
          app: 'i-retry-billing-ledger-range',
        },
      },
      sourceProvisionJobId: retryJob.id,
      billingStartAt: new Date('2026-07-29T00:00:00.000Z'),
    });

    await expect(
      repository.findBillingLedgerResource({
        regionId: 'cn-hangzhou',
        cloudResourceId: 'i-retry-billing-ledger-range',
        cloudResourceType: 'ecs',
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        id: existing.id,
        sourceProvisionJobId: failedJob.id,
      }),
    );
  });
});

describe('billing ledger ownership and scoped reads', () => {
  const start = new Date('2026-10-09T00:00:00Z');
  async function fixture() {
    const repository = createMemoryAdminRepository();
    const instance = await repository.createRangeInstance({ name: 'scoped-billing', ownerUserId: 'alice', status: 'running' });
    const input = { repository, instance, regionId: 'cn-hangzhou', cloudAccountUid: 'account-a',
      resourceSummary: { mode: 'opentofu' as const, hostIds: { app: 'i-a' }, systemDiskIds: { app: 'd-a' } }, billingStartAt: start };
    return { repository, instance, input };
  }

  it('reads only the requested instance history for create and release, retaining packed images and unrelated resources', async () => {
    const { repository, instance, input } = await fixture();
    const list = jest.spyOn(repository, 'listBillingLedgerResources');
    const unrelated = await repository.createBillingLedgerResource({ regionId: 'cn-hangzhou', cloudAccountUid: 'account-b', cloudResourceId: 'i-other', cloudResourceType: 'ecs', billingScope: 'user', ownerUserId: 'bob', rangeInstanceId: 'other', billingStartAt: start });
    const image = await repository.createBillingLedgerResource({ regionId: 'cn-hangzhou', cloudAccountUid: 'account-a', cloudResourceId: 'm-packed', cloudResourceType: 'image', billingScope: 'user', ownerUserId: 'alice', rangeInstanceId: instance.id, billingStartAt: start });
    await syncRangeInstanceBillingLedger(input);
    const ended = new Date('2026-10-09T01:00:00Z');
    await releaseRangeInstanceBillingLedger(repository, instance, ended);
    expect(list.mock.calls).toEqual([[{ rangeInstanceId: instance.id }]]);
    const rows = await repository.listBillingLedgerResources();
    expect(rows.filter(row => ['i-a', 'd-a'].includes(row.cloudResourceId)).every(row => row.releasedAt?.getTime() === ended.getTime())).toBe(true);
    expect(rows.find(row => row.id === unrelated.id)).toEqual(unrelated);
    expect(rows.find(row => row.id === image.id)).toEqual(image);
  });

  it.each([
    { cloudAccountUid: 'account-b' }, { ownerUserId: 'bob' }, { rangeInstanceId: 'other' }, { singleInstanceBatchId: 'other-batch' },
    { ownerUserId: null, billingScope: 'platform' as const }, { rangeInstanceId: null },
    { tagsSnapshot: { PlatformNetworkProfileKey: 'shared-network' } },
  ])('refuses to transfer existing resource billing history with %j', async conflict => {
    const { repository, instance, input } = await fixture();
    const original = await repository.createBillingLedgerResource({ regionId: input.regionId, cloudAccountUid: 'account-a', cloudResourceId: 'i-a', cloudResourceType: 'ecs', billingScope: 'user', ownerUserId: 'alice', rangeInstanceId: instance.id, billingStartAt: start, ...conflict });
    await expect(syncRangeInstanceBillingLedger(input)).rejects.toThrow('ownership conflicts');
    expect(await repository.listBillingLedgerResources()).toEqual([original]);
  });

  it('rechecks ownership if another writer creates the resource between lookup and insertion', async () => {
    const { repository, instance, input } = await fixture();
    const create = repository.createBillingLedgerResource.bind(repository);
    const conflict = { code: 'P2002' };
    jest.spyOn(repository, 'createBillingLedgerResource').mockImplementationOnce(async value => {
      await create({ ...value, ownerUserId: 'bob', rangeInstanceId: 'other' });
      throw conflict;
    });
    await expect(syncRangeInstanceBillingLedger(input)).rejects.toThrow('ownership conflicts');
    expect((await repository.listBillingLedgerResources())[0]).toMatchObject({ ownerUserId: 'bob', rangeInstanceId: 'other' });
    expect(instance.ownerUserId).toBe('alice');
  });

  it('recovers a same-owner duplicate insert without resetting its first billing time or successful source job', async () => {
    const { repository, instance, input } = await fixture();
    const source = await repository.createProvisionJob({ rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'alice' });
    await repository.updateProvisionJob(source.id, { status: 'succeeded' });
    const create = repository.createBillingLedgerResource.bind(repository);
    jest.spyOn(repository, 'createBillingLedgerResource').mockImplementationOnce(async value => {
      await create({ ...value, billingStartAt: start, sourceProvisionJobId: source.id });
      throw { code: 'P2002' };
    });
    await syncRangeInstanceBillingLedger({ ...input, billingStartAt: new Date('2026-10-09T01:00:00Z'), sourceProvisionJobId: 'retry' });
    const rows = await repository.listBillingLedgerResources({ rangeInstanceId: instance.id });
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.cloudResourceId === 'i-a')).toMatchObject({ billingStartAt: start, sourceProvisionJobId: source.id });
  });

  it('does not swallow non-unique persistence failures', async () => {
    const { repository, input } = await fixture();
    jest.spyOn(repository, 'createBillingLedgerResource').mockRejectedValue(new Error('write unavailable'));
    await expect(syncRangeInstanceBillingLedger(input)).rejects.toThrow('write unavailable');
  });

  it('reports a billing conflict during verified cleanup and releases only the matching rows', async () => {
    const { repository, instance, input } = await fixture();
    const conflict = await repository.createBillingLedgerResource({
      regionId: input.regionId, cloudAccountUid: input.cloudAccountUid, cloudResourceId: 'i-a',
      cloudResourceType: 'ecs', billingScope: 'user', ownerUserId: 'bob', rangeInstanceId: instance.id, billingStartAt: start,
    });
    const report = jest.fn().mockResolvedValue(undefined);
    await syncRangeInstanceBillingLedger({ ...input, onOwnershipConflict: report });
    expect(report).toHaveBeenCalledWith({ cloudResourceType: 'ecs', cloudResourceId: 'i-a' });
    const endedAt = new Date('2026-10-10T00:00:00Z');
    await releaseRangeInstanceBillingLedger(repository, { ...instance, resourceSummary: input.resourceSummary }, endedAt);
    await expect(repository.listBillingLedgerResources()).resolves.toEqual(expect.arrayContaining([
      conflict, expect.objectContaining({ cloudResourceId: 'd-a', ownerUserId: 'alice', releasedAt: endedAt }),
    ]));
  });
});

describe('verified billing account backfill', () => {
  it.each([null, 'account-b'])('does not assign verified account-a to unproven or conflicting UID %s', async cloudAccountUid => {
    const repository = createMemoryAdminRepository();
    const instance = await repository.createRangeInstance({ name: 'backfill', ownerUserId: 'alice', status: 'running' });
    const original = await repository.createBillingLedgerResource({ regionId: 'cn-hangzhou', cloudResourceId: 'i-history', cloudResourceType: 'ecs',
      cloudAccountUid, billingScope: 'user', ownerUserId: cloudAccountUid ? 'alice' : null, rangeInstanceId: instance.id, billingStartAt: new Date('2026-10-01') });
    await expect(syncRangeInstanceBillingLedger({ repository, instance, regionId: 'cn-hangzhou', cloudAccountUid: 'account-a',
      resourceSummary: { mode: 'opentofu', hostIds: { ecs: 'i-history' } }, billingStartAt: new Date('2026-10-09') })).rejects.toThrow();
    expect(await repository.listBillingLedgerResources()).toEqual([original]);
  });
});

it('repairs a null birth source with the failed original rather than another resource successful retry', async () => {
 const repository = createMemoryAdminRepository();
 const instance = await repository.createRangeInstance({ name: 'retry uses original resources', ownerUserId: 'owner', status: 'creating' });
 const original = await repository.createProvisionJob({ rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'owner' });
 await repository.updateProvisionJob(original.id, { status: 'failed' });
 const retry = await repository.createProvisionJob({ rangeInstanceId: instance.id, jobType: 'retry', triggeredBy: 'owner' });
 await repository.updateProvisionJob(retry.id, { status: 'succeeded' });
 const base = { regionId: 'cn-hangzhou', cloudAccountUid: 'account', billingScope: 'user' as const, ownerUserId: 'owner', rangeInstanceId: instance.id, billingStartAt: instance.createdAt };
 await repository.createBillingLedgerResource({ ...base, cloudResourceId: 'i-existing', cloudResourceType: 'ecs', sourceProvisionJobId: null });
 await repository.createBillingLedgerResource({ ...base, cloudResourceId: 'i-other', cloudResourceType: 'ecs', sourceProvisionJobId: retry.id });
 await syncRangeInstanceBillingLedger({ repository, instance, regionId: base.regionId, cloudAccountUid: base.cloudAccountUid,
   resourceSummary: { mode: 'opentofu', hostIds: { original: 'i-existing' } }, sourceProvisionJobId: original.id, billingStartAt: instance.createdAt });
 const rows = await repository.listBillingLedgerResources();
 expect(rows.find(row => row.cloudResourceId === 'i-existing')!.sourceProvisionJobId).toBe(original.id);
 expect(rows.find(row => row.cloudResourceId === 'i-other')!.sourceProvisionJobId).toBe(retry.id);
});

it.each(['range', 'workspace'])('rejects an unrelated source %s before changing existing ledger provenance', async kind => {
 const repository = createMemoryAdminRepository();
 const instance = await repository.createRangeInstance({ name: 'source boundary', ownerUserId: 'owner' });
 const other = await repository.createRangeInstance({ name: 'another source boundary', ownerUserId: 'owner' });
 const source = await repository.createProvisionJob({ rangeInstanceId: kind === 'range' ? other.id : instance.id, jobType: 'create', triggeredBy: 'owner' });
 if (kind === 'workspace') jest.spyOn(repository, 'getProvisionJobById').mockResolvedValue({ ...source, cloudWorkspaceId: 'foreign' });
 const ledger = await repository.createBillingLedgerResource({ regionId: 'cn-hangzhou', cloudAccountUid: 'account', cloudResourceId: 'i-existing', cloudResourceType: 'ecs', billingScope: 'user', ownerUserId: 'owner', rangeInstanceId: instance.id, billingStartAt: instance.createdAt });
 await expect(syncRangeInstanceBillingLedger({ repository, instance, regionId: 'cn-hangzhou', cloudAccountUid: 'account',
   resourceSummary: { mode: 'opentofu', hostIds: { host: 'i-existing' } }, sourceProvisionJobId: source.id, billingStartAt: instance.createdAt })).rejects.toThrow('original range and workspace');
 expect(await repository.listBillingLedgerResources()).toEqual([ledger]);
});

it('keeps a concurrently filled birth source during ordinary recovery inventory synchronization', async () => {
 const repository = createMemoryAdminRepository();
 const instance = await repository.createRangeInstance({ name: 'concurrent recovery', ownerUserId: 'owner' });
 const source = await repository.createProvisionJob({ rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'owner' });
 const ledger = await repository.createBillingLedgerResource({ regionId: 'cn-hangzhou', cloudAccountUid: 'account', cloudResourceId: 'i-existing', cloudResourceType: 'ecs',
   billingScope: 'user', ownerUserId: 'owner', rangeInstanceId: instance.id, billingStartAt: instance.createdAt });
 const cas = repository.repairBillingLedgerOrigin.bind(repository);
 jest.spyOn(repository, 'repairBillingLedgerOrigin').mockImplementation(async input => {
   await repository.updateBillingLedgerResource(input.expected.id, { sourceProvisionJobId: 'concurrent-birth' }); return cas(input);
 });
 await syncRangeInstanceBillingLedger({ repository, instance, regionId: 'cn-hangzhou', cloudAccountUid: 'account',
   resourceSummary: { mode: 'opentofu', hostIds: { host: 'i-existing' } }, sourceProvisionJobId: source.id, billingStartAt: instance.createdAt });
 expect((await repository.listBillingLedgerResources()).find(row => row.id === ledger.id)!.sourceProvisionJobId).toBe('concurrent-birth');
 expect(await repository.listProvisionJobStepLogs(source.id)).toEqual([]);
});

it.each(['alibaba_cloud', 'tencent_cloud'] as const)('keeps %s update-created resource birth job/time through later cleanup observation', async cloudProvider => {
 const repository = createMemoryAdminRepository();
 const initialTime = new Date('2026-10-09T01:00:00Z'); const updateTime = new Date('2026-10-10T02:00:00Z'); const applyTime = new Date('2026-10-10T02:02:00Z');
 const instance = await repository.createRangeInstance({ name: 'update billing fixture', cloudProvider, ownerUserId: 'owner', status: 'running' });
 const context = { provider: cloudProvider, cloudAccountContextId: 'frozen-context', cloudAccountUid: 'account', regionId: 'region', zoneId: 'zone' };
 const original = await repository.createProvisionJob({ rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'owner' });
 await repository.updateProvisionJob(original.id, { status: 'succeeded', startedAt: initialTime });
 const base = { repository, instance, regionId: 'region', cloudAccountUid: 'account', billingStartAt: initialTime };
 const oldSummary = { mode: 'opentofu' as const, executionContext: context, hostIds: { old: 'i-old' }, systemDiskIds: { old: 'disk-old' } };
 await syncRangeInstanceBillingLedger({ ...base, sourceProvisionJobId: original.id, resourceSummary: oldSummary });
 const update = await repository.createProvisionJob({ rangeInstanceId: instance.id, jobType: 'update', triggeredBy: 'owner' });
 await repository.updateProvisionJob(update.id, { status: 'running', startedAt: updateTime });
 await repository.createProvisionJobStepLog({ jobId: update.id, stepName: 'tofu_apply', status: 'running', startedAt: applyTime });
 const newSummary = { ...oldSummary, hostIds: { old: 'i-old', added: 'i-added' }, systemDiskIds: { old: 'disk-old', added: 'disk-added' }, eipAllocationIds: { entry: 'eip-added' } };
 // Worker historically supplies the original instance time: the helper must choose this apply's bound time.
 await syncRangeInstanceBillingLedger({ ...base, sourceProvisionJobId: update.id, previousResourceSummary: oldSummary, resourceSummary: newSummary });
 await repository.updateProvisionJob(update.id, { status: 'failed', finishedAt: new Date('2026-10-10T02:03:00Z') });
 const destroy = await repository.createProvisionJob({ rangeInstanceId: instance.id, jobType: 'destroy', triggeredBy: 'owner' });
 await syncRangeInstanceBillingLedger({ ...base, sourceProvisionJobId: destroy.id, resourceSummary: newSummary });
 const rows = await repository.listBillingLedgerResources();
 for (const id of ['i-old', 'disk-old']) expect(rows.find(row => row.cloudResourceId === id)).toMatchObject({ sourceProvisionJobId: original.id, billingStartAt: initialTime });
 for (const id of ['i-added', 'disk-added', 'eip-added']) expect(rows.find(row => row.cloudResourceId === id)).toMatchObject({ sourceProvisionJobId: update.id, billingStartAt: applyTime, ownerUserId: 'owner', rangeInstanceId: instance.id, cloudAccountUid: 'account', releasedAt: null });
});

it.each(['alibaba_cloud', 'tencent_cloud'] as const)('keeps releases and rejects a destroy retry as %s billing provenance', async cloudProvider => {
  const repository = createMemoryAdminRepository();
  const context = { provider: cloudProvider, cloudAccountContextId: 'frozen-context', cloudAccountUid: 'account', regionId: 'cn-hangzhou', zoneId: 'zone' };
  const originalInventory = { mode: 'opentofu' as const, executionContext: context, hostIds: { original: 'i-original' }, systemDiskIds: { original: 'd-original' } };
  const instance = await repository.createRangeInstance({
    name: 'released range', cloudProvider, ownerUserId: 'owner', status: 'running', resourceSummary: originalInventory,
  });
  const create = await repository.createProvisionJob({ rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'owner' });
  const base = { repository, instance, regionId: context.regionId, cloudAccountUid: context.cloudAccountUid, billingStartAt: instance.createdAt };
  await syncRangeInstanceBillingLedger({ ...base, sourceProvisionJobId: create.id, resourceSummary: originalInventory });
  const releasedAt = new Date('2026-10-10T00:00:00Z');
  await releaseRangeInstanceBillingLedger(repository, instance, releasedAt);
  const retry = await repository.createProvisionJob({ rangeInstanceId: instance.id, jobType: 'retry',
    triggeredBy: 'operator', topologySnapshot: { operation: 'destroy' } as ProvisionJobTopologySnapshot });
  await repository.updateProvisionJob(retry.id, { status: 'succeeded' });
  const observation = { ...base, sourceProvisionJobId: retry.id, resourceSummary: {
    mode: 'opentofu' as const, executionContext: context, retiredResources: originalInventory, eipAllocationIds: { unknown: 'eip-unverified' },
  } };
  await syncRangeInstanceBillingLedger(observation);
  await syncRangeInstanceBillingLedger(observation);
  const rows = await repository.listBillingLedgerResources();
  expect(rows).toHaveLength(3);
  expect(rows.filter(row => row.sourceProvisionJobId === create.id)).toHaveLength(2);
  expect(rows.filter(row => row.sourceProvisionJobId === create.id).every(row => row.releasedAt?.getTime() === releasedAt.getTime())).toBe(true);
  const unverified = rows.find(row => row.cloudResourceId === 'eip-unverified')!;
  expect(unverified).toMatchObject({ ownerUserId: 'owner', sourceProvisionJobId: null });
  expect(await repository.listProvisionJobStepLogs(retry.id)).toEqual([]);
  await repository.updateBillingLedgerResource(unverified.id, { sourceProvisionJobId: retry.id });
  expect((await loadPlatformBillingProof(repository)).createdLedgerIds.has(unverified.id)).toBe(false);
});
