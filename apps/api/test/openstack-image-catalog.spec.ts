import { ImageCatalogService } from '../src/admin/image-catalog.service';
import { OpenStackClient, OpenStackRequestError } from '../src/admin/openstack-client';
import type { OpenStackImage, OpenStackProviderConfig } from '../src/admin/openstack-types';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const PROVIDER_CONFIG: OpenStackProviderConfig = {
  authUrl: 'https://keystone.example.internal:5000/v3',
  authType: 'application_credential',
  projectId: PROJECT_ID,
  projectName: 'cyber-range',
};
const SPACE = {
  cloudWorkspaceId: 'openstack-space',
  provider: 'openstack' as const,
  accountUid: `a1b2c3d4:${PROJECT_ID}`,
  isReadOnly: false,
};
const CONTEXT = {
  provider: 'openstack' as const,
  cloudAccountContextId: 'openstack-ctx-1',
  accountUid: SPACE.accountUid,
  accountUidResolved: true,
  defaultRegion: 'RegionOne',
  defaultZoneId: 'nova',
  accessKeyId: 'app-cred-id',
  accessKeySecret: 'app-cred-secret-xyz',
  imageImportBucket: '',
  providerConfig: PROVIDER_CONFIG,
};
const ADMIN = { id: 'admin-1', username: 'admin', role: 'admin' as const };

function makeImage(overrides: Partial<OpenStackImage>): OpenStackImage {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    name: 'ubuntu-22.04',
    status: 'active',
    visibility: 'public',
    diskFormat: 'qcow2',
    containerFormat: 'bare',
    minDisk: 0,
    minRam: 512,
    size: 512 * 1024 * 1024,
    virtualSize: null,
    checksum: 'abc',
    osType: 'linux',
    osDistro: 'ubuntu',
    architecture: null,
    hwFirmwareType: null,
    owner: PROJECT_ID,
    protected: false,
    tags: [],
    properties: {},
    ...overrides,
  };
}

describe('OpenStack Glance image catalog sync and deletion', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function createFixture() {
    const repository = createMemoryAdminRepository();
    const service = new ImageCatalogService(repository, {
      getSelectedAccountContext: async () => CONTEXT,
      prepareImageRegion: async () => undefined,
    } as never);
    return { repository, service };
  }

  it('syncs public/shared/community and own private images across regions with normalized Available status and min_disk fallbacks', async () => {
    const { repository, service } = createFixture();
    jest
      .spyOn(OpenStackClient.prototype, 'listRegions')
      .mockResolvedValue([{ id: 'RegionOne' }, { id: 'RegionTwo' }]);

    const regionOneImages: OpenStackImage[] = [
      makeImage({
        id: '10000000-0000-4000-8000-000000000001',
        name: 'Ubuntu Public',
        visibility: 'public',
        minDisk: 30,
        osType: 'Linux',
        osDistro: 'ubuntu',
        properties: { hw_architecture: 'x86_64' },
      }),
      makeImage({
        id: '10000000-0000-4000-8000-000000000002',
        name: 'CentOS Shared',
        visibility: 'shared',
        minDisk: 0,
        virtualSize: 3 * 1024 ** 3 + 500,
        size: 1024 ** 3,
        osType: null,
        osDistro: 'centos',
        architecture: 'x86_64',
      }),
      makeImage({
        id: '10000000-0000-4000-8000-000000000003',
        name: 'Windows Community',
        visibility: 'community',
        minDisk: 0,
        virtualSize: null,
        size: 0,
        osType: null,
        osDistro: 'windows',
        properties: { hw_architecture: 'x86_64' },
      }),
      makeImage({
        id: '20000000-0000-4000-8000-000000000001',
        name: 'Own Private Ephemeral',
        visibility: 'private',
        owner: PROJECT_ID,
        minDisk: 0,
        virtualSize: null,
        size: 2 * 1024 ** 3 + 1024,
        osType: 'linux',
        osDistro: 'debian',
        architecture: 'arm64',
      }),
      makeImage({
        id: '20000000-0000-4000-8000-000000000002',
        name: 'Own Private BFV',
        visibility: 'private',
        owner: null,
        minDisk: 0,
        virtualSize: null,
        size: 0,
        properties: {
          block_device_mapping: JSON.stringify([
            { snapshot_id: '30000000-0000-4000-8000-000000000001', volume_size: 60 },
          ]),
        },
      }),
      makeImage({
        id: '20000000-0000-4000-8000-000000000099',
        name: 'Other Project Private',
        visibility: 'private',
        owner: OTHER_PROJECT_ID,
        minDisk: 40,
      }),
    ];

    const regionTwoImages: OpenStackImage[] = [
      makeImage({
        id: '10000000-0000-4000-8000-000000000004',
        name: 'RegionTwo Public',
        visibility: 'public',
        minDisk: 0,
        virtualSize: null,
        size: null,
      }),
    ];

    const listImagesSpy = jest
      .spyOn(OpenStackClient.prototype, 'listImages')
      .mockImplementation(async (filters, regionId) => {
        expect(filters).toEqual({ status: 'active' });
        return regionId === 'RegionTwo' ? regionTwoImages : regionOneImages;
      });

    await runInCloudWorkspace(SPACE, async () => {
      const publicCatalog = await service.syncPublicImages();
      expect(publicCatalog.sync).toEqual({
        syncedRegions: ['RegionOne', 'RegionTwo'],
        failedRegions: [],
      });
      expect(publicCatalog.snapshots).toHaveLength(4);

      const byId = new Map(publicCatalog.snapshots.map((item) => [item.imageId, item]));
      expect(byId.get('10000000-0000-4000-8000-000000000001')).toMatchObject({
        provider: 'openstack',
        regionId: 'RegionOne',
        scope: 'public',
        status: 'Available',
        isAvailable: true,
        platform: 'ubuntu',
        architecture: 'x86_64',
        minimumSystemDiskSize: 30,
      });
      expect(byId.get('10000000-0000-4000-8000-000000000002')).toMatchObject({
        status: 'Available',
        isAvailable: true,
        platform: 'centos',
        architecture: 'x86_64',
        minimumSystemDiskSize: 4, // ceil((3GiB + 500B) / 1GiB)
      });
      expect(byId.get('10000000-0000-4000-8000-000000000003')).toMatchObject({
        status: 'Available',
        isAvailable: true,
        platform: 'windows',
        architecture: 'x86_64',
        minimumSystemDiskSize: 20, // fallback floor when min_disk/virtual_size/size are 0
      });
      expect(byId.get('10000000-0000-4000-8000-000000000004')).toMatchObject({
        regionId: 'RegionTwo',
        status: 'Available',
        isAvailable: true,
        minimumSystemDiskSize: 20,
      });

      const customCatalog = await service.syncCustomImages();
      expect(customCatalog.snapshots).toHaveLength(2);
      const customById = new Map(customCatalog.snapshots.map((item) => [item.imageId, item]));
      expect(customById.get('20000000-0000-4000-8000-000000000001')).toMatchObject({
        scope: 'custom',
        status: 'Available',
        isAvailable: true,
        platform: 'debian',
        architecture: 'arm64',
        minimumSystemDiskSize: 3, // ceil((2GiB + 1024B) / 1GiB)
      });
      expect(customById.get('20000000-0000-4000-8000-000000000002')).toMatchObject({
        scope: 'custom',
        status: 'Available',
        isAvailable: true,
        minimumSystemDiskSize: 60, // from block_device_mapping[].volume_size
      });
      expect(customById.has('20000000-0000-4000-8000-000000000099')).toBe(false);
    });

    expect(listImagesSpy).toHaveBeenCalledTimes(4);

    // Cross-workspace isolation
    await runInCloudWorkspace(
      { ...SPACE, cloudWorkspaceId: 'other-os-space', accountUid: `deadbeef:${OTHER_PROJECT_ID}` },
      async () => {
        expect(await repository.listImageSnapshots({})).toHaveLength(0);
      },
    );
  });

  it('deletes Glance image first and cleans up associated Cinder snapshots (from BDM and packed artifact) ignoring 404', async () => {
    const { repository, service } = createFixture();
    const imageId = '20000000-0000-4000-8000-000000000010';
    const bdmSnapshotId = '30000000-0000-4000-8000-000000000011';
    const packedSnapshotId = '30000000-0000-4000-8000-000000000012';
    const callOrder: string[] = [];

    let glancePresent = true;
    const bfvImage = makeImage({
      id: imageId,
      name: 'BFV Custom Image',
      visibility: 'private',
      owner: PROJECT_ID,
      minDisk: 0,
      size: 0,
      properties: {
        block_device_mapping: JSON.stringify([{ snapshot_id: bdmSnapshotId, volume_size: 40 }]),
      },
    });

    jest.spyOn(OpenStackClient.prototype, 'getImage').mockImplementation(async (id) => {
      expect(id).toBe(imageId);
      return glancePresent ? bfvImage : null;
    });
    jest.spyOn(OpenStackClient.prototype, 'deleteImage').mockImplementation(async (id, opts) => {
      expect(id).toBe(imageId);
      expect(opts).toMatchObject({ regionId: 'RegionOne', ignoreNotFound: true });
      callOrder.push(`deleteImage:${id}`);
      glancePresent = false;
    });
    jest.spyOn(OpenStackClient.prototype, 'deleteSnapshot').mockImplementation(async (sid, opts) => {
      expect(opts).toMatchObject({ regionId: 'RegionOne', ignoreNotFound: true });
      callOrder.push(`deleteSnapshot:${sid}`);
    });

    await runInCloudWorkspace(SPACE, async () => {
      await repository.upsertImageSnapshots({
        provider: 'openstack',
        accountUid: CONTEXT.accountUid,
        regionId: 'RegionOne',
        scope: 'custom',
        snapshots: [
          {
            imageId,
            sourceImageName: 'BFV Custom Image',
            status: 'Available',
            isAvailable: true,
            minimumSystemDiskSize: 40,
            lastSyncedAt: new Date(),
          },
        ],
      });
      const [snapshot] = await repository.listImageSnapshots({ imageId });
      const asset = await repository.collectPlatformImageAsset({
        snapshotId: snapshot.id,
        displayName: 'BFV Custom Image',
        ownerUserId: ADMIN.id,
        visibility: 'private',
      });
      await repository.createPackedImageArtifact({
        cloudProvider: 'openstack',
        cloudAccountContextId: CONTEXT.cloudAccountContextId,
        cloudAccountUid: CONTEXT.accountUid,
        regionId: 'RegionOne',
        ownerUserId: ADMIN.id,
        sourceRangeInstanceId: 'range-1',
        sourceHostKey: 'node-1',
        sourceInstanceId: '40000000-0000-4000-8000-000000000001',
        sourceDiskIds: ['50000000-0000-4000-8000-000000000001'],
      });
      const [artifact] = await repository.listPackedImageArtifacts();
      await repository.updatePackedImageArtifact(artifact.id, {
        imageId,
        sourceSnapshotId: snapshot.id,
        platformImageAssetId: asset.id,
        status: 'available',
        backingSnapshotIds: [bdmSnapshotId, packedSnapshotId],
      });
      await repository.createBillingLedgerResource({
        cloudProvider: 'openstack',
        cloudAccountUid: CONTEXT.accountUid,
        regionId: 'RegionOne',
        cloudResourceId: imageId,
        cloudResourceType: 'image',
        billingScope: 'user',
        ownerUserId: ADMIN.id,
        billingStartAt: new Date(),
        tagsSnapshot: {},
      });
      await repository.createBillingLedgerResource({
        cloudProvider: 'openstack',
        cloudAccountUid: CONTEXT.accountUid,
        regionId: 'RegionOne',
        cloudResourceId: bdmSnapshotId,
        cloudResourceType: 'snapshot',
        billingScope: 'user',
        ownerUserId: ADMIN.id,
        billingStartAt: new Date(),
        tagsSnapshot: {},
      });

      const result = await service.deleteCustomSnapshot(snapshot.id, {}, ADMIN);
      expect(result).toEqual({ removed: true, snapshotId: snapshot.id });
      expect(callOrder).toEqual([
        `deleteImage:${imageId}`,
        `deleteSnapshot:${bdmSnapshotId}`,
        `deleteSnapshot:${packedSnapshotId}`,
      ]);
      expect(await repository.getPlatformImageAssetById(asset.id)).toBeNull();
      expect((await repository.listBillingLedgerResources()).every((row) => row.releasedAt !== null)).toBe(true);
    });
  });

  it('restores removal reservation and skips Cinder cleanup if Glance rejects image deletion (403 protected)', async () => {
    const { repository, service } = createFixture();
    const imageId = '20000000-0000-4000-8000-000000000020';

    jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue(
      makeImage({
        id: imageId,
        visibility: 'private',
        protected: true,
        properties: { block_device_mapping: [{ snapshot_id: '30000000-0000-4000-8000-000000000021' }] },
      }),
    );
    jest.spyOn(OpenStackClient.prototype, 'deleteImage').mockRejectedValue(
      new OpenStackRequestError({
        status: 403,
        code: 'Forbidden',
        service: 'image',
        operation: 'deleteImage',
        message: 'Image is protected',
      }),
    );
    const deleteSnapshotSpy = jest.spyOn(OpenStackClient.prototype, 'deleteSnapshot');

    await runInCloudWorkspace(SPACE, async () => {
      await repository.upsertImageSnapshots({
        provider: 'openstack',
        accountUid: CONTEXT.accountUid,
        regionId: 'RegionOne',
        scope: 'custom',
        snapshots: [
          {
            imageId,
            sourceImageName: 'Protected Image',
            status: 'Available',
            isAvailable: true,
            minimumSystemDiskSize: 20,
            lastSyncedAt: new Date(),
          },
        ],
      });
      const [snapshot] = await repository.listImageSnapshots({ imageId });

      await expect(service.deleteCustomSnapshot(snapshot.id, {}, ADMIN)).rejects.toThrow('Image is protected');
      expect(deleteSnapshotSpy).not.toHaveBeenCalled();
      expect((await repository.getImageSnapshotById(snapshot.id))?.isAvailable).toBe(true);
    });
  });
});
