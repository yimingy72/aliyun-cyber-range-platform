import { randomUUID } from 'node:crypto';
import { ImageCatalogService } from '../src/admin/image-catalog.service';
import { SystemConfigService } from '../src/admin/system-config.service';
import { PackedImagesService } from '../src/admin/packed-images.service';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { PrismaAdminRepository } from '../src/database/prisma-admin.repository';
import { PrismaService } from '../src/database/prisma.service';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

const admin = { id: 'admin', username: 'admin', role: 'admin' as const };
const owner = { id: 'owner', username: 'owner', role: 'user' as const };
const account = { provider: 'alibaba_cloud' as const, accountUid: '123456', cloudAccountContextId: 'fixture-context', accountUidResolved: true, defaultRegion: 'cn-hangzhou', accessKeyId: 'mock-ak', accessKeySecret: 'mock-sk' };

describe('Image catalog preservation and collection', () => {
  let repository: ReturnType<typeof createMemoryAdminRepository>;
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
    repository = createMemoryAdminRepository();
    service = new ImageCatalogService(repository, { getAccountContext: jest.fn().mockResolvedValue(account) } as unknown as SystemConfigService, { hasPending: jest.fn().mockResolvedValue(false) } as unknown as PackedImagesService);
    await repository.createPlatformUser({ id: owner.id, username: owner.username, passwordHash: 'mock', role: 'user' });
    await repository.upsertImageSnapshots({ provider: account.provider, accountUid: account.accountUid, regionId: account.defaultRegion, scope: 'custom', snapshots: [{ imageId: 'm-existing', sourceImageName: 'existing', status: 'Available', isAvailable: true, lastSyncedAt: new Date() }] });
    sourceId = (await repository.listImageSnapshots({ imageId: 'm-existing' }))[0].id;
    assetId = (await repository.collectPlatformImageAsset({ snapshotId: sourceId, displayName: 'owner image', ownerUserId: owner.id, visibility: 'private', defaultHostName: 'private-host', defaultPassword: 'retained-encrypted-password', description: 'retained description' })).id;
    await repository.setPlatformImageAssetEnabled(assetId, false);
    fetchMock = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected cloud request in fixture'));
  });
  afterEach(() => jest.restoreAllMocks());
  it('reads legacy Alibaba image capacity without overwriting its existing OS metadata', async () => {
    await repository.setPlatformImageAssetEnabled(assetId, true);
    const liveService = new ImageCatalogService(repository, { getAccountContext: jest.fn().mockResolvedValue({ ...account, accountUidResolved: true }) } as unknown as SystemConfigService);
    const before = await repository.getImageSnapshotById(sourceId);
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ RequestId: 'image-request', TotalCount: 1,
      Images: { Image: [{ ImageId: 'm-existing', Status: 'Available', Size: 64 }] } })));
    expect((await liveService.listPlatformAssets(owner, 'mine')).items[0].minimumSystemDiskSize).toBe(64);
    expect(await repository.getImageSnapshotById(sourceId)).toEqual(before);
  });
  it('keeps image-only deletions visible for explicit later snapshot cleanup, then removes the fully reclaimed row', async () => {
    const artifact = await repository.createPackedImageArtifact({ cloudAccountContextId: 'ctx', cloudAccountUid: account.accountUid, regionId: account.defaultRegion, ownerUserId: owner.id, sourceRangeInstanceId: 'range', sourceHostKey: 'host', sourceInstanceId: 'i-owned', sourceDiskIds: ['d-one', 'd-two'] });
    await repository.updatePackedImageArtifact(artifact.id, { imageId: 'm-existing', sourceSnapshotId: sourceId, status: 'available', backingSnapshotIds: ['s-one', 's-two'] });
    expect((await service.listCustom()).snapshots[0]).toMatchObject({ ownedSnapshotCleanup: { snapshotCount: 2, status: 'ready' } });
    await repository.upsertImageSnapshots({ provider: account.provider, accountUid: account.accountUid, regionId: account.defaultRegion, scope: 'custom', snapshots: [{ imageId: 'm-existing', sourceImageName: 'existing', status: 'Deleted', isAvailable: false, lastSyncedAt: new Date() }] });
    expect((await service.listCustom()).snapshots[0]).toMatchObject({ id: sourceId, status: 'Deleted', ownedSnapshotCleanup: { snapshotCount: 2, status: 'ready' } });
    await repository.updatePackedImageArtifact(artifact.id, { status: 'deleting', deletedSnapshotIds: ['s-one'] });
    expect((await service.listCustom()).snapshots[0]).toMatchObject({ ownedSnapshotCleanup: { snapshotCount: 1, status: 'deleting' } });
    await repository.updatePackedImageArtifact(artifact.id, { status: 'deleted', deletedSnapshotIds: ['s-one', 's-two'] });
    expect((await service.listCustom()).snapshots).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each(['legacy', 'foreign account', 'foreign region', 'different image', 'incomplete manifest', 'still creating'])('does not advertise snapshot cleanup for %s', async kind => {
    if (kind !== 'legacy') {
      const artifact = await repository.createPackedImageArtifact({ cloudAccountContextId: 'ctx', cloudAccountUid: kind === 'foreign account' ? 'other' : account.accountUid, regionId: kind === 'foreign region' ? 'cn-beijing' : account.defaultRegion, ownerUserId: owner.id, sourceRangeInstanceId: 'range', sourceHostKey: 'host', sourceInstanceId: 'i-owned', sourceDiskIds: ['d-one'] });
      await repository.updatePackedImageArtifact(artifact.id, { imageId: kind === 'different image' ? 'm-other' : 'm-existing', sourceSnapshotId: sourceId, status: kind === 'still creating' ? 'creating' : 'available', backingSnapshotIds: kind === 'incomplete manifest' ? [] : ['s-one'] });
    }
    expect((await service.listCustom()).snapshots[0]).not.toHaveProperty('ownedSnapshotCleanup');
  });
  it.each([
    { Code: 'InvalidAccessKeyId.NotFound' },
    { Success: false, TotalCount: 0 },
    { Success: 'false', TotalCount: 0 },
    { TotalCount: 0, Images: 'malformed' },
    { TotalCount: 1, PageNumber: 2, PageSize: 100, Images: { Image: [{ ImageId: 'm-other', Status: 'Available' }] } },
    { TotalCount: null, Images: { Image: [] } },
    { TotalCount: 0 },
    { TotalCount: 2, Images: { Image: [] } },
    { TotalCount: 1, Images: { Image: [{ ImageId: 'm-other' }] } },
    { TotalCount: 2, Images: { Image: [{ ImageId: 'm-other', Status: 'Available' }, { ImageId: 'm-other', Status: 'Creating' }] } },
  ])('retains cached source and asset on a malformed or business-failed cloud response: %j', async body => {
    mockCloudFetch(async () => new Response(JSON.stringify(body), { status: 200 }));
    await expect(service.syncCustomImages()).rejects.toThrow();
    expect(await repository.getImageSnapshotById(sourceId)).toMatchObject({ status: 'Available', isAvailable: true });
    expect(await repository.getPlatformImageAssetById(assetId)).toMatchObject({ ownerUserId: owner.id, sourceSnapshotId: sourceId, enabled: false });
  });
  it('retains cached records on invalid JSON and queries Status=ALL', async () => {
    mockCloudFetch(async () => new Response('not-json', { status: 200 }));
    await expect(service.syncCustomImages()).rejects.toThrow('invalid JSON');
    const imageQuery = fetchMock.mock.calls.find(([url]) => new URL(String(url)).searchParams.get('Action') === 'DescribeImages');
    expect(imageQuery).toBeDefined();
    expect(new URL(String(imageQuery![0])).searchParams.get('Status')).toBe('ALL');
    expect((await repository.getImageSnapshotById(sourceId))!.isAvailable).toBe(true);
  });
  it('propagates the original error when the sole region fails and retains cached data', async () => {
    mockCloudFetch(async () => Response.json({ Code: 'OperationDenied', RequestId: 'fixture-denied' }, { status: 403 }));
    await expect(service.syncCustomImages()).rejects.toMatchObject({
      action: 'DescribeImages', cloudCode: 'OperationDenied', cloudStatus: 403,
      message: 'Aliyun DescribeImages failed: OperationDenied',
    });
    expect(await repository.getImageSnapshotById(sourceId)).toMatchObject({ status: 'Available', isAvailable: true });
    expect(await repository.getPlatformImageAssetById(assetId)).toMatchObject({ ownerUserId: owner.id, sourceSnapshotId: sourceId, enabled: false });
  });
  it('tombstones vanished cloud images and disables assets without losing the source link or owner defaults', async () => {
    mockCloudFetch(async () => new Response(JSON.stringify({ TotalCount: 0, Images: { Image: [] } }), { status: 200 }));
    await service.syncCustomImages();
    expect(await repository.getImageSnapshotById(sourceId)).toMatchObject({ status: 'Missing', isAvailable: false });
    expect(await repository.getPlatformImageAssetById(assetId)).toMatchObject({ sourceSnapshotId: sourceId, ownerUserId: owner.id, defaultHostName: 'private-host', enabled: false });
    await expect(service.updatePlatformAsset(assetId, { visibility: 'platform' }, owner)).rejects.toThrow('来源镜像不可用');
    await expect(service.collectPlatformAsset(sourceId, 'retry', admin)).rejects.toThrow('不可用');
  });
  it('prepares owned cleanup against its captured account even after the active account changes', async () => {
    const artifact = await repository.createPackedImageArtifact({ cloudAccountContextId: 'context-captured', cloudAccountUid: account.accountUid, regionId: account.defaultRegion, ownerUserId: owner.id, sourceRangeInstanceId: 'range', sourceHostKey: 'ecs', sourceInstanceId: 'i-owned', sourceDiskIds: ['d-owned'] });
    await repository.updatePackedImageArtifact(artifact.id, { imageId: 'm-existing', sourceSnapshotId: sourceId, platformImageAssetId: assetId, status: 'available' });
    const oldAccountService = new ImageCatalogService(repository, { getAccountContext: jest.fn().mockResolvedValue({ ...account, accountUid: 'another-account', defaultRegion: 'cn-beijing' }) } as unknown as SystemConfigService);
    await expect(oldAccountService.prepareCustomDelete(sourceId, owner, true)).resolves.toMatchObject({ cloudAccountUid: account.accountUid, regionId: account.defaultRegion, imageId: 'm-existing' });
    await expect(oldAccountService.prepareCustomDelete(sourceId, { ...owner, id: 'another-owner' }, true)).rejects.toThrow('owner');
    await expect(oldAccountService.prepareCustomDelete(sourceId, admin, false)).rejects.toThrow('not found');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps vanished platform assets manageable for admins while excluding them from ordinary user choices', async () => {
    await repository.setPlatformImageAssetEnabled(assetId, true);
    await service.updatePlatformAsset(assetId, { visibility: 'platform' }, owner);
    await repository.reconcileImageSnapshots({ provider: account.provider, accountUid: account.accountUid, regionId: account.defaultRegion, scope: 'custom', snapshots: [] });
    await expect(service.listPlatformAssets(admin, 'platform')).resolves.toMatchObject({ items: [expect.objectContaining({ id: assetId, enabled: false, sourceSnapshotAvailable: false, canManage: true })] });
    await expect(service.listPlatformAssets(owner, 'platform')).resolves.toEqual({ items: [] });
  });

  it('does not clear owner, private visibility, defaults or disabled state on repeated collection', async () => {
    const before = await repository.getPlatformImageAssetById(assetId);
    await expect(service.collectPlatformAsset(sourceId, 'admin replacement name', admin)).rejects.toThrow('not found');
    expect(await repository.getPlatformImageAssetById(assetId)).toEqual(before);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('rejects directory-only removal of a custom user asset, preserving the source and ledger', async () => {
    const ledger = await repository.createBillingLedgerResource({ cloudAccountUid: account.accountUid, regionId: account.defaultRegion, cloudResourceId: 's-kept', cloudResourceType: 'snapshot', billingScope: 'user', ownerUserId: owner.id, platformImageAssetId: assetId, billingStartAt: new Date(), tagsSnapshot: {} });
    await expect(service.removePlatformAsset(assetId, owner)).rejects.toThrow('我的镜像');
    expect(await repository.getPlatformImageAssetById(assetId)).toMatchObject({ id: assetId });
    expect((await repository.getImageSnapshotById(sourceId))!.isAvailable).toBe(true);
    expect((await repository.listBillingLedgerResources()).find(row => row.id === ledger.id)!.releasedAt).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('default cloud image deletion', () => {
    async function ledgers() {
      const common = { cloudAccountUid: account.accountUid, regionId: account.defaultRegion, billingScope: 'user' as const, ownerUserId: owner.id, platformImageAssetId: assetId, billingStartAt: new Date(), tagsSnapshot: {} };
      const image = await repository.createBillingLedgerResource({ ...common, cloudResourceId: 'm-existing', cloudResourceType: 'image' });
      const snapshot = await repository.createBillingLedgerResource({ ...common, cloudResourceId: 's-retained', cloudResourceType: 'snapshot' });
      return { image, snapshot };
    }
    function cloudImages(status: string | null) {
      return new Response(JSON.stringify({ RequestId: 'mock-request', TotalCount: status ? 1 : 0, PageNumber: 1, PageSize: 100,
        Images: { Image: status ? [{ ImageId: 'm-existing', ImageName: 'existing', Status: status }] : [] } }), { status: 200 });
    }
    const deleteCalls = () => fetchMock.mock.calls.filter(([url]) => new URL(String(url)).searchParams.get('Action') === 'DeleteImage');

    it.each(['Available', 'Deleting'])('disables only the scoped assets before checking an accepted deletion still reported as %s', async status => {
      await repository.setPlatformImageAssetEnabled(assetId, true);
      const retained = await ledgers();
      await repository.upsertImageSnapshots({ provider: account.provider, accountUid: 'foreign-account', regionId: account.defaultRegion, scope: 'custom', snapshots: [{ imageId: 'm-existing', sourceImageName: 'foreign', status: 'Available', isAvailable: true, lastSyncedAt: new Date() }] });
      const foreignSource = (await repository.listImageSnapshots({ accountUid: 'foreign-account', imageId: 'm-existing' }))[0];
      const foreignAsset = await repository.collectPlatformImageAsset({ snapshotId: foreignSource.id, displayName: 'foreign image' });
      let accepted = false;
      mockCloudFetch(async input => {
        const params = new URL(String(input)).searchParams;
        if (params.get('Action') === 'DeleteImage') {
          accepted = true;
          return new Response(JSON.stringify({ RequestId: 'delete-accepted' }), { status: 200 });
        }
        if (accepted && params.has('ImageId')) {
          expect(await repository.getImageSnapshotById(sourceId)).toMatchObject({ status: 'Deleting', isAvailable: false });
          expect(await repository.getPlatformImageAssetById(assetId)).toMatchObject({ enabled: false });
        }
        return cloudImages(accepted && params.has('ImageId') ? status : 'Available');
      });
      await expect(service.deleteCustomSnapshot(sourceId, {}, admin)).rejects.toThrow('删除尚未确认');
      expect(await repository.getPlatformImageAssetById(assetId)).toMatchObject({ sourceSnapshotId: sourceId, enabled: false, ownerUserId: owner.id, defaultHostName: 'private-host' });
      expect(await repository.getPlatformImageAssetById(foreignAsset.id)).toMatchObject({ enabled: true });
      expect(await repository.listBillingLedgerResources()).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: retained.image.id, releasedAt: null }),
        expect.objectContaining({ id: retained.snapshot.id, releasedAt: null }),
      ]));
      await expect(service.updatePlatformAsset(assetId, { visibility: 'platform' }, owner)).rejects.toThrow('来源镜像不可用');
      await expect(service.collectPlatformAsset(sourceId, 'retry', admin)).rejects.toThrow('不可用');
      await service.syncCustomImages();
      expect(await repository.getImageSnapshotById(sourceId)).toMatchObject({ status: 'Deleting', isAvailable: false });
      expect(await repository.getPlatformImageAssetById(assetId)).toMatchObject({ enabled: false });
      await expect(service.deleteCustomSnapshot(sourceId, {}, admin)).rejects.toThrow('删除尚未确认');
      expect(deleteCalls()).toHaveLength(1);
    });

    it.each([
      [503, 'OperationDenied'],
      [200, 'OperationDenied'],
      [403, 'ImageUsingByInstance'],
    ])('keeps the available source, enabled asset and ledgers if DeleteImage rejects at status %s with %s', async (status, cloudCode) => {
      await repository.setPlatformImageAssetEnabled(assetId, true);
      const retained = await ledgers();
      fetchMock.mockImplementation(async input => new URL(String(input)).searchParams.get('Action') === 'DeleteImage'
        ? new Response(JSON.stringify({ Code: cloudCode, Message: 'fixture denial' }), { status })
        : cloudImages('Available'));
      await expect(service.deleteCustomSnapshot(sourceId, {}, admin)).rejects.toThrow();
      expect(await repository.getImageSnapshotById(sourceId)).toMatchObject({ status: 'Available', isAvailable: true });
      expect(await repository.getPlatformImageAssetById(assetId)).toMatchObject({ enabled: true });
      expect(await repository.listBillingLedgerResources()).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: retained.image.id, releasedAt: null }),
        expect.objectContaining({ id: retained.snapshot.id, releasedAt: null }),
      ]));
      await expect(service.deleteCustomSnapshot(sourceId, {}, admin)).rejects.toThrow(cloudCode);
      expect(deleteCalls()).toHaveLength(2);
    });

    it('reserves once across concurrent requests and polls a timed out deletion until verified absence', async () => {
      await repository.setPlatformImageAssetEnabled(assetId, true);
      const retained = await ledgers();
      let exists = true;
      let signalDelete!: () => void;
      let finishDelete!: () => void;
      const deleteStarted = new Promise<void>(resolve => { signalDelete = resolve; });
      const finish = new Promise<void>(resolve => { finishDelete = resolve; });
      mockCloudFetch(async input => {
        if (new URL(String(input)).searchParams.get('Action') === 'DeleteImage') {
          signalDelete();
          await finish;
          throw new Error('timeout');
        }
        return cloudImages(exists ? 'Available' : null);
      });

      const originalRequest = expect(service.deleteCustomSnapshot(sourceId, {}, admin)).rejects.toThrow('unavailable');
      await deleteStarted;
      try {
        expect(await repository.getImageSnapshotById(sourceId)).toMatchObject({ status: 'Deleting', isAvailable: false });
        await expect(service.deleteCustomSnapshot(sourceId, {}, admin)).rejects.toThrow('删除尚未确认');
      } finally {
        finishDelete();
      }
      await originalRequest;
      await service.syncCustomImages();
      await expect(service.deleteCustomSnapshot(sourceId, {}, admin)).rejects.toThrow('删除尚未确认');
      expect(await repository.getImageSnapshotById(sourceId)).toMatchObject({ status: 'Deleting', isAvailable: false });
      expect((await repository.listBillingLedgerResources()).find(item => item.id === retained.image.id)!.releasedAt).toBeNull();

      exists = false;
      await expect(service.deleteCustomSnapshot(sourceId, {}, admin)).resolves.toEqual({ removed: true, snapshotId: sourceId });
      expect(await repository.getImageSnapshotById(sourceId)).toMatchObject({ status: 'Deleted', isAvailable: false });
      expect(await repository.getPlatformImageAssetById(assetId)).toBeNull();
      expect(deleteCalls()).toHaveLength(1);
    });

    it('keeps an accepted deletion unavailable if its confirmation read fails', async () => {
      await repository.setPlatformImageAssetEnabled(assetId, true);
      const retained = await ledgers();
      let accepted = false;
      fetchMock.mockImplementation(async input => {
        if (new URL(String(input)).searchParams.get('Action') === 'DeleteImage') {
          accepted = true;
          return new Response(JSON.stringify({ RequestId: 'accepted' }), { status: 200 });
        }
        if (accepted) throw new Error('confirmation unavailable');
        return cloudImages('Available');
      });
      await expect(service.deleteCustomSnapshot(sourceId, {}, admin)).rejects.toThrow();
      expect(await repository.getImageSnapshotById(sourceId)).toMatchObject({ status: 'Deleting', isAvailable: false });
      expect(await repository.getPlatformImageAssetById(assetId)).toMatchObject({ enabled: false });
      expect((await repository.listBillingLedgerResources()).find(item => item.id === retained.image.id)!.releasedAt).toBeNull();
    });

    it.each([
      ['UnauthorizedOperation', 'Available', 2],
      ['InvalidImageId.InShared', 'Available', 2],
      ['MutexOperation.TaskRunning', 'Deleting', 1],
      ['InternalError', 'Deleting', 1],
    ])('restores only a definite Tencent rejection (%s)', async (cloudCode, expectedStatus, expectedDeletes) => {
      const tencent = { provider: 'tencent_cloud' as const, accountUid: '987654', accountUidResolved: true, cloudAccountContextId: 'fixture-context',
        defaultRegion: 'ap-guangzhou', accessKeyId: 'mock-tencent-ak', accessKeySecret: 'mock-tencent-sk' };
      const tencentService = new ImageCatalogService(repository, { getAccountContext: jest.fn().mockResolvedValue(tencent) } as unknown as SystemConfigService);
      const imageId = 'img-fixture';
      await repository.upsertImageSnapshots({ provider: tencent.provider, accountUid: tencent.accountUid, regionId: tencent.defaultRegion, scope: 'custom',
        snapshots: [{ imageId, sourceImageName: 'Tencent fixture', status: 'Available', isAvailable: true, lastSyncedAt: new Date() }] });
      const [snapshot] = await repository.listImageSnapshots({ imageId });
      let deletes = 0;
      fetchMock.mockImplementation(async (_url, input) => {
        const action = new Headers(input?.headers).get('X-TC-Action');
        if (action === 'DeleteImages') {
          deletes++;
          return Response.json({ Response: { RequestId: 'delete-fixture', Error: { Code: cloudCode } } });
        }
        expect(action).toBe('DescribeImages');
        return Response.json({ Response: { RequestId: 'describe-fixture', TotalCount: 1, ImageSet: [{ ImageId: imageId, ImageState: 'NORMAL' }] } });
      });
      await expect(tencentService.deleteCustomSnapshot(snapshot.id, {}, admin)).rejects.toThrow(cloudCode);
      await expect(tencentService.deleteCustomSnapshot(snapshot.id, {}, admin)).rejects.toThrow();
      expect(await repository.getImageSnapshotById(snapshot.id)).toMatchObject({ status: expectedStatus, isAvailable: expectedStatus === 'Available' });
      expect(deletes).toBe(expectedDeletes);
    });

    it.each([true, false])('releases only the matching image ledger after absence is confirmed (initially present=%s)', async initiallyPresent => {
      const retained = await ledgers();
      const foreign = await repository.createBillingLedgerResource({ cloudAccountUid: 'foreign-account', regionId: account.defaultRegion, cloudResourceId: 'm-existing', cloudResourceType: 'image', billingScope: 'platform', billingStartAt: new Date(), tagsSnapshot: {} });
      let exists = initiallyPresent;
      fetchMock.mockImplementation(async input => {
        if (new URL(String(input)).searchParams.get('Action') === 'DeleteImage') {
          exists = false;
          return new Response(JSON.stringify({ RequestId: 'accepted' }), { status: 200 });
        }
        return cloudImages(exists ? 'Available' : null);
      });
      await expect(service.deleteCustomSnapshot(sourceId, {}, admin)).resolves.toEqual({ removed: true, snapshotId: sourceId });
      expect(await repository.getImageSnapshotById(sourceId)).toMatchObject({ status: 'Deleted', isAvailable: false });
      expect(await repository.getPlatformImageAssetById(assetId)).toBeNull();
      const rows = await repository.listBillingLedgerResources();
      expect(rows.find(item => item.id === retained.image.id)!.releasedAt?.getTime()).toBeGreaterThan(0);
      expect(rows.find(item => item.id === retained.snapshot.id)!.releasedAt).toBeNull();
      expect(rows.find(item => item.id === foreign.id)!.releasedAt).toBeNull();
      expect(deleteCalls()).toHaveLength(initiallyPresent ? 1 : 0);
    });
  });
});

const databaseUrl = process.env.IMAGE_CATALOG_TEST_DATABASE_URL;
(databaseUrl ? describe : describe.skip)('cloud image removal reservations in PostgreSQL', () => {
  it('allows one writer per physical image and restores only the rejected reservation', async () => {
    if (!databaseUrl || new URL(databaseUrl).hostname !== '127.0.0.1' || new URL(databaseUrl).pathname !== '/image_catalog_test') {
      throw new Error('Requires the dedicated isolated image catalog database');
    }
    const workspaceId = randomUUID();
    const db = new PrismaService({ datasources: { db: { url: databaseUrl } } });
    const repository = new PrismaAdminRepository(db);
    const identity = { cloudWorkspaceId: workspaceId, provider: account.provider, accountUid: workspaceId, regionId: account.defaultRegion, imageId: 'm-delete-fixture' };
    const columns = { ...identity, accountScopeKey: workspaceId, sourceImageName: 'Retained Name', lastSyncedAt: new Date() };
    const observed = () => runInSystemCloudWorkspaceScope(() => db.cloudImageSnapshot.findMany({
      where: { cloudWorkspaceId: workspaceId, imageId: identity.imageId },
      orderBy: [{ provider: 'asc' }, { scope: 'asc' }],
      select: { provider: true, scope: true, status: true, isAvailable: true, lastSyncedAt: true, sourceImageName: true },
    }));
    const reserve = () => runInCloudWorkspace(identity, () => repository.guardCloudImageRemoval(identity, true));
    const restore = (reservation: NonNullable<Awaited<ReturnType<typeof reserve>>>) =>
      runInCloudWorkspace(identity, () => repository.restoreRejectedCloudImageRemoval(reservation));
    try {
      await runInSystemCloudWorkspaceScope(async () => {
        await db.cloudWorkspace.create({ data: { id: workspaceId, provider: account.provider, accountUid: workspaceId, displayName: 'Deletion verification' } });
        await db.cloudImageSnapshot.createMany({ data: [
          { ...columns, scope: 'custom', status: 'Available', isAvailable: true },
          { ...columns, scope: 'public', status: 'Missing', isAvailable: false },
          { ...columns, provider: 'tencent_cloud', scope: 'custom', status: 'Available', isAvailable: true },
        ] });
      });
      const before = await observed();
      const claims = await Promise.all([reserve(), reserve()]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(await observed()).toEqual(before.map(row => row.provider === account.provider
        ? { ...row, status: 'Deleting', isAvailable: false } : row));
      await restore(claims.find(Boolean)!);
      expect(await observed()).toEqual(before);

      const next = (await reserve())!;
      expect(next.snapshots).toHaveLength(2);
      await runInCloudWorkspace(identity, () => repository.completeCloudImageRemoval(identity));
      await restore(next);
      expect(await reserve()).toBeNull();
      expect(await observed()).toEqual(before.map(row => row.provider === account.provider
        ? { ...row, status: 'Deleted', isAvailable: false, lastSyncedAt: expect.any(Date) } : row));
    } finally {
      await runInSystemCloudWorkspaceScope(async () => {
        await db.cloudImageSnapshot.deleteMany({ where: { cloudWorkspaceId: workspaceId } });
        await db.cloudWorkspace.deleteMany({ where: { id: workspaceId } });
      });
      await db.$disconnect();
    }
  });
});
