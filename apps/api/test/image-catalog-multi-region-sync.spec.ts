import { ImageCatalogService } from '../src/admin/image-catalog.service';
import type { SystemConfigService } from '../src/admin/system-config.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

const account = {
  provider: 'alibaba_cloud' as const,
  accountUid: 'fixture-account',
  cloudAccountContextId: 'fixture-context',
  accountUidResolved: true,
  defaultRegion: 'cn-hangzhou',
  defaultZoneId: 'cn-hangzhou-h',
  accessKeyId: 'fixture-access-key',
  accessKeySecret: 'fixture-secret-key',
  imageImportBucket: '',
};
const failedRegion = 'cn-beijing';
const emptyRegion = 'cn-shanghai';
const regions = [account.defaultRegion, failedRegion, emptyRegion];

describe('Alibaba custom image synchronization across regions', () => {
  afterEach(() => jest.restoreAllMocks());

  it('reconciles two complete regions and retains the failed region when its second page is incomplete', async () => {
    const requests: Array<{ regionId: string; pageNumber: number }> = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const parameters = new URL(String(input)).searchParams;
      const action = parameters.get('Action');
      if (action === 'DescribeRegions') {
        return new Response(JSON.stringify({
          RequestId: 'fixture-regions',
          Regions: { Region: regions.map(regionId => ({
            RegionId: regionId,
            LocalName: regionId,
            RegionEndpoint: `ecs.${regionId}.aliyuncs.com`,
          })) },
        }));
      }
      if (action !== 'DescribeImages') throw new Error(`Unexpected cloud action ${action}`);
      const regionId = parameters.get('RegionId') ?? '';
      const pageNumber = Number(parameters.get('PageNumber'));
      requests.push({ regionId, pageNumber });
      expect(parameters.get('ImageOwnerAlias')).toBe('self');
      expect(parameters.get('Status')).toBe('ALL');
      expect(parameters.get('PageSize')).toBe('100');

      let images: Array<{ ImageId: string; ImageName: string; Status: string }>;
      let totalCount: number;
      if (regionId === account.defaultRegion && pageNumber === 1) {
        images = [
          { ImageId: 'm-shared', ImageName: 'refreshed image', Status: 'Available' },
          { ImageId: 'm-new', ImageName: 'new image', Status: 'Available' },
        ];
        totalCount = images.length;
      } else if (regionId === emptyRegion && pageNumber === 1) {
        images = [];
        totalCount = 0;
      } else if (regionId === failedRegion && (pageNumber === 1 || pageNumber === 2)) {
        images = pageNumber === 1 ? Array.from({ length: 100 }, (_, index) => ({
          ImageId: `m-partial-${index}`,
          ImageName: `partial image ${index}`,
          Status: 'Available',
        })) : [];
        totalCount = 101;
      } else {
        throw new Error(`Unexpected image page ${regionId}/${pageNumber}`);
      }
      return new Response(JSON.stringify({
        RequestId: 'fixture-images',
        TotalCount: totalCount,
        PageNumber: pageNumber,
        PageSize: 100,
        Images: { Image: images },
      }));
    });

    const repository = createMemoryAdminRepository();
    const systemConfig = {
      getSelectedAccountContext: jest.fn().mockResolvedValue(account),
    };
    const service = new ImageCatalogService(repository, systemConfig as unknown as SystemConfigService);

    await runInCloudWorkspace({
      cloudWorkspaceId: 'fixture-workspace',
      provider: account.provider,
      accountUid: account.accountUid,
      cloudAccountContextId: account.cloudAccountContextId,
      isPlatformManager: true,
    }, async () => {
      async function seed(regionId: string, imageId: string) {
        await repository.upsertImageSnapshots({
          provider: account.provider,
          accountUid: account.accountUid,
          regionId,
          scope: 'custom',
          snapshots: [{
            imageId,
            sourceImageName: `cached ${regionId}/${imageId}`,
            status: 'Available',
            isAvailable: true,
            lastSyncedAt: new Date('2026-12-01T00:00:00Z'),
          }],
        });
        const [snapshot] = await repository.listImageSnapshots({ regionId, imageId, scope: 'custom' });
        const asset = await repository.collectPlatformImageAsset({
          snapshotId: snapshot.id,
          displayName: `collected ${regionId}/${imageId}`,
          ownerUserId: 'fixture-owner',
          visibility: 'private',
          defaultHostName: 'retained-host',
          defaultPassword: 'retained-password',
        });
        await repository.setPlatformImageAssetEnabled(asset.id, true);
        return { snapshot, assetId: asset.id };
      }

      const retained = await seed(account.defaultRegion, 'm-shared');
      const vanished = await seed(account.defaultRegion, 'm-vanished');
      const failed = await seed(failedRegion, 'm-shared');
      const empty = await seed(emptyRegion, 'm-shared');
      const failedSnapshotsBefore = await repository.listImageSnapshots({ regionId: failedRegion, scope: 'custom' });
      const failedAssetBefore = await repository.getPlatformImageAssetById(failed.assetId);
      const retainedAssetBefore = await repository.getPlatformImageAssetById(retained.assetId);
      const reconcile = jest.spyOn(repository, 'reconcileImageSnapshots');

      const result = await service.syncCustomImages();

      expect(result).toMatchObject({
        snapshots: expect.any(Array),
        catalogItems: expect.any(Array),
        sync: {
          syncedRegions: expect.arrayContaining([account.defaultRegion, emptyRegion]),
          failedRegions: [failedRegion],
        },
      });
      expect(result).toHaveProperty('sync.syncedRegions.length', 2);
      expect(requests).toEqual(expect.arrayContaining([
        { regionId: account.defaultRegion, pageNumber: 1 },
        { regionId: failedRegion, pageNumber: 1 },
        { regionId: failedRegion, pageNumber: 2 },
        { regionId: emptyRegion, pageNumber: 1 },
      ]));
      expect(reconcile).toHaveBeenCalledTimes(2);
      expect(reconcile.mock.calls.map(([input]) => input.regionId).sort()).toEqual([account.defaultRegion, emptyRegion].sort());
      expect(await repository.getImageSnapshotById(retained.snapshot.id)).toMatchObject({
        sourceImageName: 'refreshed image', status: 'Available', isAvailable: true,
      });
      expect(await repository.listImageSnapshots({ regionId: account.defaultRegion, imageId: 'm-new' }))
        .toEqual([expect.objectContaining({ status: 'Available', isAvailable: true })]);
      expect(await repository.getPlatformImageAssetById(retained.assetId)).toEqual(retainedAssetBefore);
      for (const removed of [vanished, empty]) {
        expect(await repository.getImageSnapshotById(removed.snapshot.id)).toMatchObject({ status: 'Missing', isAvailable: false });
        expect(await repository.getPlatformImageAssetById(removed.assetId)).toMatchObject({ enabled: false });
      }
      expect(await repository.listImageSnapshots({ regionId: failedRegion, scope: 'custom' })).toEqual(failedSnapshotsBefore);
      expect(await repository.getPlatformImageAssetById(failed.assetId)).toEqual(failedAssetBefore);
    });
  });
});
