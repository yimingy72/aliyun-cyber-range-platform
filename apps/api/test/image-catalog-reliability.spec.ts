import { ImageCatalogService } from '../src/admin/image-catalog.service';
import { PackedImagesService } from '../src/admin/packed-images.service';
import { SystemConfigService } from '../src/admin/system-config.service';
import {
  collectPlatformImageAssetQuery,
  createBillingLedgerResourceQuery,
  getPlatformImageAssetByIdQuery,
} from '../src/database/admin-queries';
import { createPrismaStub } from './support/prisma-stub';

const admin = { id: 'admin', username: 'admin', role: 'admin' as const };
const owner = { id: 'owner', username: 'owner', role: 'user' as const };
const account = { provider: 'alibaba_cloud' as const, accountUid: '123456', cloudAccountContextId: 'fixture-context', accountUidResolved: true, defaultRegion: 'cn-hangzhou', accessKeyId: 'mock-ak', accessKeySecret: 'mock-sk' };

describe('Image catalog preservation and collection', () => {
  let stub: ReturnType<typeof createPrismaStub>;
  let prisma: ReturnType<typeof createPrismaStub>['prisma'];
  let service: ImageCatalogService;
  let sourceId: string;
  let assetId: string;
  let fetchMock: jest.SpiedFunction<typeof fetch>;

  function mockCloudFetch(implementation: typeof fetch) {
    fetchMock.mockImplementation(async (input, init) => {
      if (new URL(String(input)).searchParams.get('Action') === 'DescribeRegions') {
        return Response.json({ RequestId: 'fixture-regions', Regions: { Region: [{ RegionId: account.defaultRegion }] } });
      }
      return implementation(input, init);
    });
  }

  beforeEach(async () => {
    stub = createPrismaStub();
    prisma = stub.prisma;
    service = new ImageCatalogService(
      prisma,
      { getAccountContext: jest.fn().mockResolvedValue(account) } as unknown as SystemConfigService,
      { hasPending: jest.fn().mockResolvedValue(false) } as unknown as PackedImagesService,
      stub.adminTx,
    );
    await prisma.platformUser.create({ data: { id: owner.id, username: owner.username, loginUsername: owner.username, passwordHash: 'mock', role: 'user' } });
    await stub.adminTx.upsertImageSnapshots({ provider: account.provider, accountUid: account.accountUid, regionId: account.defaultRegion, scope: 'custom', snapshots: [{ imageId: 'm-existing', sourceImageName: 'existing', status: 'Available', isAvailable: true, lastSyncedAt: new Date() }] });
    sourceId = (await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'm-existing' } }))[0]!.id;
    assetId = (await collectPlatformImageAssetQuery(prisma, { snapshotId: sourceId, displayName: 'owner image', ownerUserId: owner.id, visibility: 'private', defaultHostName: 'private-host', defaultPassword: 'retained-encrypted-password', description: 'retained description' })).id;
    await prisma.platformImageAsset.update({ where: { id: assetId }, data: { enabled: false } });
    fetchMock = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected cloud request in fixture'));
  });
  afterEach(() => jest.restoreAllMocks());

  it('reads legacy Alibaba image capacity without overwriting its existing OS metadata', async () => {
    await prisma.platformImageAsset.update({ where: { id: assetId }, data: { enabled: true } });
    const liveService = new ImageCatalogService(prisma, { getAccountContext: jest.fn().mockResolvedValue({ ...account, accountUidResolved: true }) } as unknown as SystemConfigService, undefined, stub.adminTx);
    const before = await prisma.cloudImageSnapshot.findUnique({ where: { id: sourceId } });
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ RequestId: 'image-request', TotalCount: 1, Images: { Image: [{ ImageId: 'm-existing', Status: 'Available', Size: 64 }] } })));
    expect((await liveService.listPlatformAssets(owner, 'mine')).items[0].minimumSystemDiskSize).toBe(64);
    expect(await prisma.cloudImageSnapshot.findUnique({ where: { id: sourceId } })).toEqual(before);
  });

  it('keeps image-only deletions visible for explicit later snapshot cleanup, then removes the fully reclaimed row', async () => {
    const artifact = await prisma.packedImageArtifact.create({ data: { cloudAccountContextId: 'ctx', cloudAccountUid: account.accountUid, regionId: account.defaultRegion, ownerUserId: owner.id, sourceRangeInstanceId: 'range', sourceHostKey: 'host', sourceInstanceId: 'i-owned', sourceDiskIds: ['d-one', 'd-two'], imageId: 'm-existing', sourceSnapshotId: sourceId, status: 'available', backingSnapshotIds: ['s-one', 's-two'] } });
    expect((await service.listCustom()).snapshots[0]).toMatchObject({ ownedSnapshotCleanup: { snapshotCount: 2, status: 'ready' } });
    await stub.adminTx.upsertImageSnapshots({ provider: account.provider, accountUid: account.accountUid, regionId: account.defaultRegion, scope: 'custom', snapshots: [{ imageId: 'm-existing', sourceImageName: 'existing', status: 'Deleted', isAvailable: false, lastSyncedAt: new Date() }] });
    expect((await service.listCustom()).snapshots[0]).toMatchObject({ id: sourceId, status: 'Deleted', ownedSnapshotCleanup: { snapshotCount: 2, status: 'ready' } });
    await prisma.packedImageArtifact.update({ where: { id: artifact.id }, data: { status: 'deleting', deletedSnapshotIds: ['s-one'] } });
    expect((await service.listCustom()).snapshots[0]).toMatchObject({ ownedSnapshotCleanup: { snapshotCount: 1, status: 'deleting' } });
    await prisma.packedImageArtifact.update({ where: { id: artifact.id }, data: { status: 'deleted', deletedSnapshotIds: ['s-one', 's-two'] } });
    expect((await service.listCustom()).snapshots).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['legacy', 'foreign account', 'foreign region', 'different image', 'incomplete manifest', 'still creating'])('does not advertise snapshot cleanup for %s', async kind => {
    if (kind !== 'legacy') {
      await prisma.packedImageArtifact.create({
        data: {
          cloudAccountContextId: 'ctx', cloudAccountUid: kind === 'foreign account' ? 'other' : account.accountUid,
          regionId: kind === 'foreign region' ? 'cn-beijing' : account.defaultRegion, ownerUserId: owner.id,
          sourceRangeInstanceId: 'range', sourceHostKey: 'host', sourceInstanceId: 'i-owned', sourceDiskIds: ['d-one'],
          imageId: kind === 'different image' ? 'm-other' : 'm-existing', sourceSnapshotId: sourceId,
          status: kind === 'still creating' ? 'creating' : 'available', backingSnapshotIds: kind === 'incomplete manifest' ? [] : ['s-one'],
        },
      });
    }
    expect((await service.listCustom()).snapshots[0]).not.toHaveProperty('ownedSnapshotCleanup');
  });

  it.each([
    { Code: 'InvalidAccessKeyId.NotFound' }, { Success: false, TotalCount: 0 }, { Success: 'false', TotalCount: 0 },
    { TotalCount: 0, Images: 'malformed' }, { TotalCount: 1, PageNumber: 2, PageSize: 100, Images: { Image: [{ ImageId: 'm-other', Status: 'Available' }] } },
    { TotalCount: null, Images: { Image: [] } }, { TotalCount: 0 }, { TotalCount: 2, Images: { Image: [] } },
    { TotalCount: 1, Images: { Image: [{ ImageId: 'm-other' }] } },
    { TotalCount: 2, Images: { Image: [{ ImageId: 'm-other', Status: 'Available' }, { ImageId: 'm-other', Status: 'Creating' }] } },
  ])('retains cached source and asset on malformed cloud response: %j', async body => {
    mockCloudFetch(async () => new Response(JSON.stringify(body), { status: 200 }));
    await expect(service.syncCustomImages()).rejects.toThrow();
    expect(await prisma.cloudImageSnapshot.findUnique({ where: { id: sourceId } })).toMatchObject({ status: 'Available', isAvailable: true });
    expect(await getPlatformImageAssetByIdQuery(prisma, assetId)).toMatchObject({ ownerUserId: owner.id, sourceSnapshotId: sourceId, enabled: false });
  });

  it('retains cached records on invalid JSON, propagates sole-region error, and tombstones vanished images safely', async () => {
    mockCloudFetch(async () => new Response('not-json', { status: 200 }));
    await expect(service.syncCustomImages()).rejects.toThrow('invalid JSON');
    const imageQuery = fetchMock.mock.calls.find(([url]) => new URL(String(url)).searchParams.get('Action') === 'DescribeImages');
    expect(new URL(String(imageQuery![0])).searchParams.get('Status')).toBe('ALL');

    mockCloudFetch(async () => Response.json({ Code: 'OperationDenied', RequestId: 'fixture-denied' }, { status: 403 }));
    await expect(service.syncCustomImages()).rejects.toMatchObject({ action: 'DescribeImages', cloudCode: 'OperationDenied', cloudStatus: 403, message: 'Aliyun DescribeImages failed: OperationDenied' });

    mockCloudFetch(async () => new Response(JSON.stringify({ TotalCount: 0, Images: { Image: [] } }), { status: 200 }));
    await service.syncCustomImages();
    expect(await prisma.cloudImageSnapshot.findUnique({ where: { id: sourceId } })).toMatchObject({ status: 'Missing', isAvailable: false });
    expect(await getPlatformImageAssetByIdQuery(prisma, assetId)).toMatchObject({ sourceSnapshotId: sourceId, ownerUserId: owner.id, defaultHostName: 'private-host', enabled: false });
    await expect(service.updatePlatformAsset(assetId, { visibility: 'platform' }, owner)).rejects.toThrow('来源镜像不可用');
    await expect(service.collectPlatformAsset(sourceId, 'retry', admin)).rejects.toThrow('不可用');
  });

  it('preserves captured account cleanup, vanished platform admin visibility, repeated collection, and directory removal guards', async () => {
    await prisma.packedImageArtifact.create({ data: { cloudAccountContextId: 'context-captured', cloudAccountUid: account.accountUid, regionId: account.defaultRegion, ownerUserId: owner.id, sourceRangeInstanceId: 'range', sourceHostKey: 'ecs', sourceInstanceId: 'i-owned', sourceDiskIds: ['d-owned'], imageId: 'm-existing', sourceSnapshotId: sourceId, platformImageAssetId: assetId, status: 'available' } });
    const oldAccountService = new ImageCatalogService(prisma, { getAccountContext: jest.fn().mockResolvedValue({ ...account, accountUid: 'another-account', defaultRegion: 'cn-beijing' }) } as unknown as SystemConfigService, undefined, stub.adminTx);
    await expect(oldAccountService.prepareCustomDelete(sourceId, owner, true)).resolves.toMatchObject({ cloudAccountUid: account.accountUid, regionId: account.defaultRegion, imageId: 'm-existing' });
    await expect(oldAccountService.prepareCustomDelete(sourceId, { ...owner, id: 'another-owner' }, true)).rejects.toThrow('owner');
    await expect(oldAccountService.prepareCustomDelete(sourceId, admin, false)).rejects.toThrow('not found');

    const before = await getPlatformImageAssetByIdQuery(prisma, assetId);
    await expect(service.collectPlatformAsset(sourceId, 'admin replacement name', admin)).rejects.toThrow('not found');
    expect(await getPlatformImageAssetByIdQuery(prisma, assetId)).toEqual(before);

    const ledger = await createBillingLedgerResourceQuery(prisma, { cloudAccountUid: account.accountUid, regionId: account.defaultRegion, cloudResourceId: 's-kept', cloudResourceType: 'snapshot', billingScope: 'user', ownerUserId: owner.id, platformImageAssetId: assetId, billingStartAt: new Date(), tagsSnapshot: {} });
    await expect(service.removePlatformAsset(assetId, owner)).rejects.toThrow('我的镜像');
    expect((await prisma.billingLedgerResource.findMany()).find((r: any) => r.id === ledger.id)!.releasedAt).toBeNull();

    await prisma.platformImageAsset.update({ where: { id: assetId }, data: { enabled: true } });
    await service.updatePlatformAsset(assetId, { visibility: 'platform' }, owner);
    await stub.adminTx.reconcileImageSnapshots({ provider: account.provider, accountUid: account.accountUid, regionId: account.defaultRegion, scope: 'custom', snapshots: [] });
    await expect(service.listPlatformAssets(admin, 'platform')).resolves.toMatchObject({ items: [expect.objectContaining({ id: assetId, enabled: false, sourceSnapshotAvailable: false, canManage: true })] });
    await expect(service.listPlatformAssets(owner, 'platform')).resolves.toEqual({ items: [] });
  });

  describe('default cloud image deletion', () => {
    async function ledgers() {
      const common = { cloudAccountUid: account.accountUid, regionId: account.defaultRegion, billingScope: 'user' as const, ownerUserId: owner.id, platformImageAssetId: assetId, billingStartAt: new Date(), tagsSnapshot: {} };
      return {
        image: await createBillingLedgerResourceQuery(prisma, { ...common, cloudResourceId: 'm-existing', cloudResourceType: 'image' }),
        snapshot: await createBillingLedgerResourceQuery(prisma, { ...common, cloudResourceId: 's-retained', cloudResourceType: 'snapshot' }),
      };
    }
    const cloudImages = (status: string | null) => new Response(JSON.stringify({ RequestId: 'mock-request', TotalCount: status ? 1 : 0, PageNumber: 1, PageSize: 100, Images: { Image: status ? [{ ImageId: 'm-existing', ImageName: 'existing', Status: status }] : [] } }), { status: 200 });
    const deleteCalls = () => fetchMock.mock.calls.filter(([url]) => new URL(String(url)).searchParams.get('Action') === 'DeleteImage');

    it.each(['Available', 'Deleting'])('disables scoped assets before checking accepted deletion still reported as %s', async status => {
      await prisma.platformImageAsset.update({ where: { id: assetId }, data: { enabled: true } });
      const retained = await ledgers();
      await stub.adminTx.upsertImageSnapshots({ provider: account.provider, accountUid: 'foreign-account', regionId: account.defaultRegion, scope: 'custom', snapshots: [{ imageId: 'm-existing', sourceImageName: 'foreign', status: 'Available', isAvailable: true, lastSyncedAt: new Date() }] });
      const foreignSource = (await prisma.cloudImageSnapshot.findMany({ where: { accountUid: 'foreign-account', imageId: 'm-existing' } }))[0]!;
      const foreignAsset = await collectPlatformImageAssetQuery(prisma, { snapshotId: foreignSource.id, displayName: 'foreign image' });
      let accepted = false;
      mockCloudFetch(async input => {
        const params = new URL(String(input)).searchParams;
        if (params.get('Action') === 'DeleteImage') { accepted = true; return new Response(JSON.stringify({ RequestId: 'delete-accepted' }), { status: 200 }); }
        if (accepted && params.has('ImageId')) {
          expect(await prisma.cloudImageSnapshot.findUnique({ where: { id: sourceId } })).toMatchObject({ status: 'Deleting', isAvailable: false });
          expect(await getPlatformImageAssetByIdQuery(prisma, assetId)).toMatchObject({ enabled: false });
        }
        return cloudImages(accepted && params.has('ImageId') ? status : 'Available');
      });
      await expect(service.deleteCustomSnapshot(sourceId, {}, admin)).rejects.toThrow('删除尚未确认');
      expect(await getPlatformImageAssetByIdQuery(prisma, foreignAsset.id)).toMatchObject({ enabled: true });
      expect(await prisma.billingLedgerResource.findMany()).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: retained.image.id, releasedAt: null }),
        expect.objectContaining({ id: retained.snapshot.id, releasedAt: null }),
      ]));
      await service.syncCustomImages();
      await expect(service.deleteCustomSnapshot(sourceId, {}, admin)).rejects.toThrow('删除尚未确认');
      expect(deleteCalls()).toHaveLength(1);
    });

    it.each([[503, 'OperationDenied'], [200, 'OperationDenied'], [403, 'ImageUsingByInstance']])('keeps available source & enabled asset on DeleteImage rejection %s/%s', async (status, cloudCode) => {
      await prisma.platformImageAsset.update({ where: { id: assetId }, data: { enabled: true } });
      await ledgers();
      fetchMock.mockImplementation(async input => new URL(String(input)).searchParams.get('Action') === 'DeleteImage'
        ? new Response(JSON.stringify({ Code: cloudCode, Message: 'fixture denial' }), { status }) : cloudImages('Available'));
      await expect(service.deleteCustomSnapshot(sourceId, {}, admin)).rejects.toThrow();
      expect(await prisma.cloudImageSnapshot.findUnique({ where: { id: sourceId } })).toMatchObject({ status: 'Available', isAvailable: true });
      expect(await getPlatformImageAssetByIdQuery(prisma, assetId)).toMatchObject({ enabled: true });
      await expect(service.deleteCustomSnapshot(sourceId, {}, admin)).rejects.toThrow(cloudCode);
      expect(deleteCalls()).toHaveLength(2);
    });

    it('reserves once across concurrent requests, handles confirmation read failures, and releases matching ledger on verified absence', async () => {
      await prisma.platformImageAsset.update({ where: { id: assetId }, data: { enabled: true } });
      const retained = await ledgers();
      let exists = true;
      let signalDelete!: () => void; let finishDelete!: () => void;
      const deleteStarted = new Promise<void>(r => { signalDelete = r; });
      const finish = new Promise<void>(r => { finishDelete = r; });
      mockCloudFetch(async input => {
        if (new URL(String(input)).searchParams.get('Action') === 'DeleteImage') { signalDelete(); await finish; throw new Error('timeout'); }
        return cloudImages(exists ? 'Available' : null);
      });
      const originalReq = expect(service.deleteCustomSnapshot(sourceId, {}, admin)).rejects.toThrow('unavailable');
      await deleteStarted;
      try {
        expect(await prisma.cloudImageSnapshot.findUnique({ where: { id: sourceId } })).toMatchObject({ status: 'Deleting', isAvailable: false });
        await expect(service.deleteCustomSnapshot(sourceId, {}, admin)).rejects.toThrow('删除尚未确认');
      } finally { finishDelete(); }
      await originalReq;

      // Confirmation read failure keeps unavailable
      mockCloudFetch(async () => { throw new Error('confirmation unavailable'); });
      await expect(service.deleteCustomSnapshot(sourceId, {}, admin)).rejects.toThrow();
      expect(await prisma.cloudImageSnapshot.findUnique({ where: { id: sourceId } })).toMatchObject({ status: 'Deleting', isAvailable: false });

      // Verified absence completes removal & releases only matching image ledger
      const foreign = await createBillingLedgerResourceQuery(prisma, { cloudAccountUid: 'foreign-account', regionId: account.defaultRegion, cloudResourceId: 'm-existing', cloudResourceType: 'image', billingScope: 'platform', billingStartAt: new Date(), tagsSnapshot: {} });
      exists = false;
      mockCloudFetch(async () => cloudImages(null));
      await expect(service.deleteCustomSnapshot(sourceId, {}, admin)).resolves.toEqual({ removed: true, snapshotId: sourceId });
      expect(await prisma.cloudImageSnapshot.findUnique({ where: { id: sourceId } })).toMatchObject({ status: 'Deleted', isAvailable: false });
      expect(await getPlatformImageAssetByIdQuery(prisma, assetId)).toBeNull();
      const rows = await prisma.billingLedgerResource.findMany();
      expect(rows.find((i: any) => i.id === retained.image.id)!.releasedAt?.getTime()).toBeGreaterThan(0);
      expect(rows.find((i: any) => i.id === retained.snapshot.id)!.releasedAt).toBeNull();
      expect(rows.find((i: any) => i.id === foreign.id)!.releasedAt).toBeNull();
      expect(deleteCalls()).toHaveLength(1);
    });
  });
});
