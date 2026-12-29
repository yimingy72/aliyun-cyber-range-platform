import type { ProvisionJobTopologySnapshot } from '../src/admin/admin-record.types';
import { releaseRangeInstanceBillingLedger, syncRangeInstanceBillingLedger } from '../src/admin/billing-ledger-sync';
import { loadPlatformBillingProof } from '../src/admin/billing-platform-scope';
import { createBillingLedgerResourceQuery, findBillingLedgerResourceQuery, updateBillingLedgerResourceQuery } from '../src/database/admin-queries';
import { createPrismaStub } from './support/prisma-stub';

describe('billing-ledger-sync', () => {
  it('creates & releases ledgers for instance resources (incl. full-image disks, excluding unverified) and preserves original create birth across updates/retries', async () => {
    const { prisma, adminTx } = createPrismaStub();
    const instance = await prisma.rangeInstance.create({ data: { name: 'lab-1', ownerUserId: 'user-1', status: 'running' } });
    const initialStart = new Date('2026-07-16T02:03:42.000Z');
    const updateStart = new Date('2026-07-16T12:00:00.000Z');
    const createJob = await prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'user-1', status: 'succeeded', finishedAt: initialStart } });
    const updateJob = await prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'update', triggeredBy: 'user-1', status: 'running', startedAt: updateStart } });
    await prisma.provisionJobStepLog.create({ data: { jobId: updateJob.id, stepName: 'tofu_apply', status: 'running', startedAt: updateStart } });

    await syncRangeInstanceBillingLedger({
      prisma, adminTx, instance: instance as any, regionId: 'cn-hangzhou', cloudAccountUid: 'account-1',
      resourceSummary: { mode: 'opentofu', hostIds: { dmz: 'i-dmz' }, systemDiskIds: { dmz: 'd-dmz' }, dataDiskIds: { 'dmz:1': 'd-data', 'dmz:2': 'd-data' }, unverifiedDiskIds: { 'dmz:3': 'd-external' }, natGatewayIds: { edge: 'ngw-1' } },
      sourceProvisionJobId: createJob.id, billingStartAt: initialStart,
    });
    const rows = await prisma.billingLedgerResource.findMany();
    expect(rows.map((r: any) => r.cloudResourceId).sort()).toEqual(['d-data', 'd-dmz', 'i-dmz', 'ngw-1']);

    await syncRangeInstanceBillingLedger({
      prisma, adminTx, instance: instance as any, regionId: 'cn-hangzhou', cloudAccountUid: 'account-1',
      previousResourceSummary: { mode: 'opentofu', hostIds: { dmz: 'i-dmz' }, systemDiskIds: { dmz: 'd-dmz' } },
      resourceSummary: { mode: 'opentofu', hostIds: { dmz: 'i-dmz' }, systemDiskIds: { dmz: 'd-dmz' }, eipAllocationIds: { entry: 'eip-new' } },
      sourceProvisionJobId: updateJob.id, billingStartAt: updateStart,
    });
    expect(await findBillingLedgerResourceQuery(prisma, { regionId: 'cn-hangzhou', cloudResourceId: 'i-dmz', cloudResourceType: 'ecs' })).toMatchObject({ sourceProvisionJobId: createJob.id, billingStartAt: initialStart });
    expect(await findBillingLedgerResourceQuery(prisma, { regionId: 'cn-hangzhou', cloudResourceId: 'eip-new', cloudResourceType: 'eip' })).toMatchObject({ sourceProvisionJobId: updateJob.id, billingStartAt: updateStart });

    const releasedAt = new Date('2026-07-16T18:00:00.000Z');
    await releaseRangeInstanceBillingLedger(prisma, instance as any, releasedAt);
    expect((await prisma.billingLedgerResource.findMany({ where: { rangeInstanceId: instance.id } })).every((r: any) => r.releasedAt?.getTime() === releasedAt.getTime())).toBe(true);
  });

  it.each(['succeeded', 'failed', 'running'] as const)('backfills a missing %s creation job once without overwriting it later', async (status) => {
    const { prisma, adminTx } = createPrismaStub();
    const instance = await prisma.rangeInstance.create({ data: { name: 'r', ownerUserId: 'user-1', instanceMode: 'range', status: 'running' } });
    const existing = await createBillingLedgerResourceQuery(prisma, { regionId: 'cn-hangzhou', cloudResourceId: 'i-bf', cloudResourceType: 'ecs', billingScope: 'user', ownerUserId: 'user-1', rangeInstanceId: instance.id, billingStartAt: new Date('2026-07-29T00:00:00.000Z'), tagsSnapshot: {} });
    const createJob = await prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'user-1', status, finishedAt: new Date('2026-07-29T00:00:00.000Z') } });
    const updateJob = await prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'update', triggeredBy: 'user-1' } });

    await syncRangeInstanceBillingLedger({ prisma, adminTx, instance: instance as any, regionId: 'cn-hangzhou', resourceSummary: { mode: 'ecs-native', hostIds: { app: 'i-bf' } }, sourceProvisionJobId: createJob.id, billingStartAt: new Date('2026-07-29T00:00:00.000Z') });
    await syncRangeInstanceBillingLedger({ prisma, adminTx, instance: instance as any, regionId: 'cn-hangzhou', resourceSummary: { mode: 'ecs-native', hostIds: { app: 'i-bf' } }, sourceProvisionJobId: updateJob.id, billingStartAt: new Date('2026-07-29T00:00:00.000Z') });
    expect(await findBillingLedgerResourceQuery(prisma, { regionId: 'cn-hangzhou', cloudResourceId: 'i-bf', cloudResourceType: 'ecs' })).toMatchObject({ id: existing.id, sourceProvisionJobId: createJob.id });
  });

  it.each([
    { cloudAccountUid: 'account-b' }, { ownerUserId: 'bob' }, { rangeInstanceId: 'other' }, { singleInstanceBatchId: 'other-batch' },
    { ownerUserId: null, billingScope: 'platform' as const }, { rangeInstanceId: null }, { tagsSnapshot: { PlatformNetworkProfileKey: 'shared-network' } },
  ])('refuses to transfer existing resource billing history with conflict %j', async (conflict) => {
    const { prisma, adminTx } = createPrismaStub();
    const start = new Date('2026-10-09T00:00:00Z');
    const instance = await prisma.rangeInstance.create({ data: { name: 'scoped', ownerUserId: 'alice', status: 'running' } });
    const original = await createBillingLedgerResourceQuery(prisma, { regionId: 'cn-hangzhou', cloudAccountUid: 'account-a', cloudResourceId: 'i-a', cloudResourceType: 'ecs', billingScope: 'user', ownerUserId: 'alice', rangeInstanceId: instance.id, billingStartAt: start, ...conflict });
    await expect(syncRangeInstanceBillingLedger({ prisma, adminTx, instance: instance as any, regionId: 'cn-hangzhou', cloudAccountUid: 'account-a', resourceSummary: { mode: 'opentofu', hostIds: { app: 'i-a' } }, billingStartAt: start })).rejects.toThrow('ownership conflicts');
    expect(await prisma.billingLedgerResource.findMany()).toEqual([original]);
  });

  it('recovers same-owner P2002 race, rejects P2002 foreign owner, handles onOwnershipConflict callback, rejects unrelated range/workspace provenance, and blocks destroy retry provenance', async () => {
    const { prisma, adminTx } = createPrismaStub();
    const start = new Date('2026-10-09T00:00:00Z');
    const instance = await prisma.rangeInstance.create({ data: { name: 'race', ownerUserId: 'alice', status: 'running' } });
    const other = await prisma.rangeInstance.create({ data: { name: 'other', ownerUserId: 'alice', status: 'running' } });
    const source = await prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'alice', status: 'succeeded' } });
    const foreignJob = await prisma.provisionJob.create({ data: { rangeInstanceId: other.id, jobType: 'create', triggeredBy: 'alice' } });

    // Same-owner P2002 race keeps first billingStartAt & sourceProvisionJobId
    const origCreate = prisma.billingLedgerResource.create;
    jest.spyOn(prisma.billingLedgerResource, 'create').mockImplementationOnce((async (args: any) => {
      await origCreate({ data: { ...args.data, billingStartAt: start, sourceProvisionJobId: source.id } });
      throw { code: 'P2002' };
    }) as any);
    await syncRangeInstanceBillingLedger({ prisma, adminTx, instance: instance as any, regionId: 'cn-hangzhou', cloudAccountUid: 'account-a', resourceSummary: { mode: 'opentofu', hostIds: { app: 'i-a' }, systemDiskIds: { app: 'd-a' } }, billingStartAt: new Date('2026-10-09T01:00:00Z'), sourceProvisionJobId: 'retry' });
    expect(await findBillingLedgerResourceQuery(prisma, { regionId: 'cn-hangzhou', cloudResourceId: 'i-a', cloudResourceType: 'ecs' })).toMatchObject({ billingStartAt: start, sourceProvisionJobId: source.id });

    // Unrelated range job rejected
    await expect(syncRangeInstanceBillingLedger({ prisma, adminTx, instance: instance as any, regionId: 'cn-hangzhou', cloudAccountUid: 'account-a', resourceSummary: { mode: 'opentofu', hostIds: { app: 'i-a' } }, sourceProvisionJobId: foreignJob.id, billingStartAt: start })).rejects.toThrow('original range and workspace');

    // Destroy retry cannot become billing provenance
    const destroyRetry = await prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'retry', triggeredBy: 'op', status: 'succeeded', topologySnapshot: { operation: 'destroy' } as ProvisionJobTopologySnapshot as any } });
    await syncRangeInstanceBillingLedger({ prisma, adminTx, instance: instance as any, regionId: 'cn-hangzhou', cloudAccountUid: 'account-a', resourceSummary: { mode: 'opentofu', eipAllocationIds: { unknown: 'eip-unverified' } }, sourceProvisionJobId: destroyRetry.id, billingStartAt: start });
    const unv = (await findBillingLedgerResourceQuery(prisma, { regionId: 'cn-hangzhou', cloudResourceId: 'eip-unverified', cloudResourceType: 'eip' }))!;
    expect(unv.sourceProvisionJobId).toBeNull();
    await updateBillingLedgerResourceQuery(prisma, unv.id, { sourceProvisionJobId: destroyRetry.id });
    expect((await loadPlatformBillingProof(prisma)).createdLedgerIds.has(unv.id)).toBe(false);

    // onOwnershipConflict reports conflict without throwing
    await createBillingLedgerResourceQuery(prisma, { regionId: 'cn-hangzhou', cloudAccountUid: 'account-a', cloudResourceId: 'i-conflict', cloudResourceType: 'ecs', billingScope: 'user', ownerUserId: 'bob', rangeInstanceId: instance.id, billingStartAt: start });
    const report = jest.fn().mockResolvedValue(undefined);
    await syncRangeInstanceBillingLedger({ prisma, adminTx, instance: instance as any, regionId: 'cn-hangzhou', cloudAccountUid: 'account-a', resourceSummary: { mode: 'opentofu', hostIds: { c: 'i-conflict' } }, billingStartAt: start, onOwnershipConflict: report });
    expect(report).toHaveBeenCalledWith({ cloudResourceType: 'ecs', cloudResourceId: 'i-conflict' });
  });
});
