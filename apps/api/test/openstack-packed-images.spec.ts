import { PackedImagesService } from '../src/admin/packed-images.service';
import type { CloudAccountContextCredentials, CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import type { SessionUserProfile } from '../src/admin/admin-user-auth';
import { OpenStackClient, OpenStackRequestError } from '../src/admin/openstack-client';
import type { OpenStackImage, OpenStackProviderConfig } from '../src/admin/openstack-types';
import { encryptPlatformImageDefaultPassword } from '../src/admin/platform-image-password';
import { readPackedImageDiagnostic } from '../src/admin/packed-image-diagnostic';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const SERVER_ID = '44444444-4444-4444-8444-444444444444';
const VOLUME_ID = '55555555-5555-4555-8555-555555555555';
const PACKED_IMAGE_ID = '66666666-6666-4666-8666-666666666666';
const CINDER_SNAP_ID = '77777777-7777-4777-8777-777777777777';

const PROVIDER_CONFIG: OpenStackProviderConfig = {
  authUrl: 'https://keystone.example.internal:5000/v3',
  authType: 'application_credential',
  projectId: PROJECT_ID,
  projectName: 'cyber-range',
};
const SPACE = {
  cloudWorkspaceId: 'openstack-pack-space',
  provider: 'openstack' as const,
  accountUid: `a1b2c3d4:${PROJECT_ID}`,
  isReadOnly: false,
};
const CONTEXT: CloudAccountContextCredentials = {
  id: 'os-ctx-1',
  provider: 'openstack',
  accountUid: SPACE.accountUid,
  regionId: 'RegionOne',
  zoneId: 'nova',
  accessKeyId: 'os-app-cred-id',
  accessKeySecret: 'super-secret-openstack-credential',
  imageImportBucket: '',
  providerConfig: PROVIDER_CONFIG,
  status: 'ready',
  cloudWorkspaceId: SPACE.cloudWorkspaceId,
};
const OWNER = { id: 'user-owner', username: 'alice', role: 'user' } as SessionUserProfile;

function makeGlanceImage(overrides: Partial<OpenStackImage> = {}): OpenStackImage {
  return {
    id: PACKED_IMAGE_ID,
    name: 'packed-web-node',
    status: 'queued',
    visibility: 'private',
    diskFormat: 'qcow2',
    containerFormat: 'bare',
    minDisk: 0,
    minRam: 512,
    size: 0,
    virtualSize: null,
    checksum: null,
    osType: 'linux',
    osDistro: 'ubuntu',
    architecture: 'x86_64',
    hwFirmwareType: null,
    owner: PROJECT_ID,
    protected: false,
    tags: [],
    properties: {},
    ...overrides,
  };
}

describe('OpenStack packed-image lifecycle (ephemeral & Cinder boot-from-volume)', () => {
  const originalCredKey = process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
  const originalImageSecret = process.env.PLATFORM_IMAGE_SECRET_KEY;

  beforeEach(() => {
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.PLATFORM_IMAGE_SECRET_KEY = 'unit-test-image-secret-key';
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalCredKey === undefined) delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
    else process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = originalCredKey;
    if (originalImageSecret === undefined) delete process.env.PLATFORM_IMAGE_SECRET_KEY;
    else process.env.PLATFORM_IMAGE_SECRET_KEY = originalImageSecret;
  });

  async function createFixture() {
    const repository = createMemoryAdminRepository();
    const range = await runInCloudWorkspace(SPACE, () =>
      repository.createRangeInstance({
        cloudProvider: 'openstack',
        name: 'os-range-1',
        instanceMode: 'range',
        ownerUserId: OWNER.id,
        createdBy: OWNER.id,
        status: 'running',
        resourceSummary: {
          mode: 'opentofu',
          executionContext: {
            cloudAccountContextId: CONTEXT.id,
            cloudAccountUid: CONTEXT.accountUid,
            regionId: CONTEXT.regionId,
            zoneId: CONTEXT.zoneId,
          },
          hostIds: { web: SERVER_ID },
        },
      }),
    );
    const contexts = {
      getCredentials: jest.fn().mockResolvedValue(CONTEXT),
    } as unknown as CloudAccountContextsService;
    const service = new PackedImagesService(repository, contexts);
    return { repository, service, range };
  }

  it('packs an ephemeral root-disk VM with empty backingSnapshotIds, converges active -> Available, and cleans up Glance only', async () => {
    const { repository, service, range } = await createFixture();
    let glanceImage: OpenStackImage | null = makeGlanceImage({ status: 'queued', minDisk: 0, size: 0 });
    const callOrder: string[] = [];

    jest.spyOn(OpenStackClient.prototype, 'getServer').mockResolvedValue({
      id: SERVER_ID,
      name: 'web-node',
      status: 'ACTIVE',
      flavor: { id: 'flavor-1', originalName: 'm1.medium', vcpus: 2, ram: 4096, disk: 30 },
      addresses: {},
      metadata: {},
    });
    jest.spyOn(OpenStackClient.prototype, 'listServerVolumeAttachments').mockResolvedValue([]);
    const createServerImageSpy = jest
      .spyOn(OpenStackClient.prototype, 'createServerImage')
      .mockResolvedValue({ imageId: PACKED_IMAGE_ID });
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockImplementation(async () => glanceImage);
    jest.spyOn(OpenStackClient.prototype, 'deleteImage').mockImplementation(async (id, opts) => {
      expect(opts).toMatchObject({ regionId: 'RegionOne', ignoreNotFound: true });
      callOrder.push(`deleteImage:${id}`);
      glanceImage = null;
    });
    const deleteSnapshotSpy = jest.spyOn(OpenStackClient.prototype, 'deleteSnapshot');

    await runInCloudWorkspace(SPACE, async () => {
      const artifact = await service.begin(
        {
          cloudAccountContextId: CONTEXT.id,
          cloudAccountUid: CONTEXT.accountUid,
          regionId: CONTEXT.regionId,
          ownerUserId: OWNER.id,
          sourceRangeInstanceId: range.id,
          sourceHostKey: 'web',
          sourceInstanceId: SERVER_ID,
        },
        CONTEXT,
        {
          displayName: 'Ephemeral Packed Image',
          defaultHostName: 'web-saved',
          defaultPassword: encryptPlatformImageDefaultPassword('SavedPass123!'),
          description: 'ephemeral snapshot',
        },
        OWNER,
      );

      expect(artifact).toMatchObject({
        cloudProvider: 'openstack',
        imageId: PACKED_IMAGE_ID,
        status: 'creating',
        sourceDiskIds: [],
      });
      expect(createServerImageSpy).toHaveBeenCalledWith(
        SERVER_ID,
        expect.objectContaining({
          name: 'Ephemeral Packed Image',
          metadata: expect.objectContaining({
            CreatedBy: 'cyber-range-platform',
            PackedImageArtifactId: artifact.id,
            RangeInstanceId: range.id,
          }),
        }),
        'RegionOne',
      );

      // Polling while queued -> stays creating
      await service.refresh(artifact.id);
      expect((await repository.getPackedImageArtifact(artifact.id))?.status).toBe('creating');
      expect((await repository.getPlatformImageAssetById(artifact.platformImageAssetId!))?.enabled).toBe(false);

      // Polling while saving -> stays creating
      glanceImage = makeGlanceImage({ status: 'saving' });
      await service.refresh(artifact.id);
      expect((await repository.getPackedImageArtifact(artifact.id))?.status).toBe('creating');

      // Polling when active (ephemeral: NO block_device_mapping, minDisk=0, size=5GiB)
      glanceImage = makeGlanceImage({
        name: 'Ephemeral Packed Image',
        status: 'active',
        minDisk: 0,
        virtualSize: 5 * 1024 ** 3,
        size: 2 * 1024 ** 3,
      });
      await service.refresh(artifact.id);

      const readyArtifact = (await repository.getPackedImageArtifact(artifact.id))!;
      expect(readyArtifact).toMatchObject({
        status: 'available',
        imageId: PACKED_IMAGE_ID,
        backingSnapshotIds: [],
      });

      const snapshot = (await repository.getImageSnapshotById(readyArtifact.sourceSnapshotId!))!;
      expect(snapshot).toMatchObject({
        provider: 'openstack',
        imageId: PACKED_IMAGE_ID,
        status: 'Available',
        isAvailable: true,
        minimumSystemDiskSize: 5,
      });

      const asset = (await repository.getPlatformImageAssetById(readyArtifact.platformImageAssetId!))!;
      expect(asset).toMatchObject({
        enabled: true,
        ownerUserId: OWNER.id,
        creatorUserId: OWNER.id,
        displayName: 'Ephemeral Packed Image',
      });

      // Cleanup ephemeral packed image (backingSnapshotIds = [])
      const cleanupResult = await service.cleanup(snapshot.id, OWNER);
      expect(cleanupResult).toMatchObject({
        removed: true,
        status: 'deleted',
        imageId: PACKED_IMAGE_ID,
        snapshotIds: [],
        deletedSnapshotIds: [],
      });
      expect(callOrder).toEqual([`deleteImage:${PACKED_IMAGE_ID}`]);
      expect(deleteSnapshotSpy).not.toHaveBeenCalled();
      expect(await repository.getPlatformImageAssetById(asset.id)).toBeNull();
      expect((await repository.getImageSnapshotById(snapshot.id))?.isAvailable).toBe(false);
    });
  });

  it.each([
    ['JSON string block_device_mapping', JSON.stringify([{ snapshot_id: CINDER_SNAP_ID, volume_size: 40, boot_index: 0 }])],
    ['array object block_device_mapping', [{ snapshot_id: CINDER_SNAP_ID, volume_size: 40, boot_index: 0 }]],
  ])('packs a Cinder boot-from-volume VM with %s, resolves volume_size fallback, and deletes Glance before Cinder snapshot', async (_label, bdmValue) => {
    const { repository, service, range } = await createFixture();
    let glanceImage: OpenStackImage | null = makeGlanceImage({
      status: 'active',
      minDisk: 0,
      size: 0,
      virtualSize: null,
      properties: {
        block_device_mapping: bdmValue,
      },
    });
    const callOrder: string[] = [];

    jest.spyOn(OpenStackClient.prototype, 'getServer').mockResolvedValue({
      id: SERVER_ID,
      name: 'bfv-node',
      status: 'ACTIVE',
      flavor: { id: 'flavor-1', vcpus: 2, ram: 4096, disk: 0 },
      addresses: {},
      metadata: {},
    });
    jest.spyOn(OpenStackClient.prototype, 'listServerVolumeAttachments').mockResolvedValue([
      { id: 'att-1', volumeId: VOLUME_ID, serverId: SERVER_ID, device: '/dev/vda' },
    ]);
    jest.spyOn(OpenStackClient.prototype, 'getVolume').mockResolvedValue({
      id: VOLUME_ID,
      status: 'in-use',
      size: 50,
      attachments: [],
      metadata: {},
    });
    jest.spyOn(OpenStackClient.prototype, 'createServerImage').mockResolvedValue({ imageId: PACKED_IMAGE_ID });
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockImplementation(async () => glanceImage);
    jest.spyOn(OpenStackClient.prototype, 'deleteImage').mockImplementation(async (id, opts) => {
      expect(opts).toMatchObject({ regionId: 'RegionOne', ignoreNotFound: true });
      callOrder.push(`deleteImage:${id}`);
      glanceImage = null;
    });
    jest.spyOn(OpenStackClient.prototype, 'deleteSnapshot').mockImplementation(async (sid, opts) => {
      expect(opts).toMatchObject({ regionId: 'RegionOne', ignoreNotFound: true });
      callOrder.push(`deleteSnapshot:${sid}`);
    });

    await runInCloudWorkspace(SPACE, async () => {
      const artifact = await service.begin(
        {
          cloudAccountContextId: CONTEXT.id,
          cloudAccountUid: CONTEXT.accountUid,
          regionId: CONTEXT.regionId,
          ownerUserId: OWNER.id,
          sourceRangeInstanceId: range.id,
          sourceHostKey: 'web',
          sourceInstanceId: SERVER_ID,
        },
        CONTEXT,
        {
          displayName: 'BFV Packed Image',
          defaultHostName: 'bfv-saved',
          defaultPassword: encryptPlatformImageDefaultPassword('BfvPass123!'),
          description: null,
        },
        OWNER,
      );

      expect(artifact.sourceDiskIds).toEqual([VOLUME_ID]);
      await service.refresh(artifact.id);

      const readyArtifact = (await repository.getPackedImageArtifact(artifact.id))!;
      expect(readyArtifact).toMatchObject({
        status: 'available',
        backingSnapshotIds: [CINDER_SNAP_ID],
      });

      const snapshot = (await repository.getImageSnapshotById(readyArtifact.sourceSnapshotId!))!;
      expect(snapshot).toMatchObject({
        status: 'Available',
        isAvailable: true,
        minimumSystemDiskSize: 40, // extracted from block_device_mapping[].volume_size, NOT 0!
      });

      const ledgers = await repository.listBillingLedgerResources();
      expect(ledgers.map((l) => [l.cloudResourceType, l.cloudResourceId]).sort()).toEqual([
        ['image', PACKED_IMAGE_ID],
        ['snapshot', CINDER_SNAP_ID],
      ]);

      // Cleanup must delete Glance image FIRST, then Cinder snapshot
      const cleanupResult = await service.cleanup(snapshot.id, OWNER);
      expect(cleanupResult).toMatchObject({
        removed: true,
        status: 'deleted',
        snapshotIds: [CINDER_SNAP_ID],
        deletedSnapshotIds: [CINDER_SNAP_ID],
      });
      expect(callOrder).toEqual([`deleteImage:${PACKED_IMAGE_ID}`, `deleteSnapshot:${CINDER_SNAP_ID}`]);
      expect((await repository.listBillingLedgerResources()).every((row) => row.releasedAt !== null)).toBe(true);
    });
  });

  it('falls back to source Cinder volume size when min_disk, BDM volume_size, and Glance size are all 0', async () => {
    const { repository, service, range } = await createFixture();
    jest.spyOn(OpenStackClient.prototype, 'getServer').mockResolvedValue({
      id: SERVER_ID,
      name: 'bfv-node',
      status: 'ACTIVE',
      flavor: { id: 'flavor-1', vcpus: 2, ram: 4096, disk: 0 },
      addresses: {},
      metadata: {},
    });
    jest.spyOn(OpenStackClient.prototype, 'listServerVolumeAttachments').mockResolvedValue([
      { id: 'att-1', volumeId: VOLUME_ID, serverId: SERVER_ID },
    ]);
    jest.spyOn(OpenStackClient.prototype, 'getVolume').mockResolvedValue({
      id: VOLUME_ID,
      status: 'in-use',
      size: 64,
      attachments: [],
      metadata: {},
    });
    jest.spyOn(OpenStackClient.prototype, 'createServerImage').mockResolvedValue({ imageId: PACKED_IMAGE_ID });
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue(
      makeGlanceImage({
        status: 'active',
        minDisk: 0,
        size: 0,
        virtualSize: null,
        properties: { block_device_mapping: JSON.stringify([{ snapshot_id: CINDER_SNAP_ID }]) },
      }),
    );

    await runInCloudWorkspace(SPACE, async () => {
      const artifact = await service.begin(
        {
          cloudAccountContextId: CONTEXT.id,
          cloudAccountUid: CONTEXT.accountUid,
          regionId: CONTEXT.regionId,
          ownerUserId: OWNER.id,
          sourceRangeInstanceId: range.id,
          sourceHostKey: 'web',
          sourceInstanceId: SERVER_ID,
        },
        CONTEXT,
        { displayName: 'Fallback Size Image', defaultHostName: null, defaultPassword: null, description: null },
        OWNER,
      );

      await service.refresh(artifact.id);
      const ready = (await repository.getPackedImageArtifact(artifact.id))!;
      const snapshot = (await repository.getImageSnapshotById(ready.sourceSnapshotId!))!;
      expect(snapshot.minimumSystemDiskSize).toBe(64);
    });
  });

  it.each([
    ['killed', makeGlanceImage({ status: 'killed' }), 'ImageStatus_killed'],
    ['deleted', makeGlanceImage({ status: 'deleted' }), 'ImageStatus_deleted'],
    ['deactivated', makeGlanceImage({ status: 'deactivated' }), 'ImageStatus_deactivated'],
    ['404 missing', null, 'ImageNotFound'],
  ])('converges OpenStack packed image to failed on Glance %s with sanitized diagnostic', async (_label, observed, expectedCode) => {
    const { repository, service, range } = await createFixture();
    jest.spyOn(OpenStackClient.prototype, 'getServer').mockResolvedValue({
      id: SERVER_ID,
      name: 'web-node',
      status: 'ACTIVE',
      addresses: {},
      metadata: {},
    });
    jest.spyOn(OpenStackClient.prototype, 'listServerVolumeAttachments').mockResolvedValue([]);
    jest.spyOn(OpenStackClient.prototype, 'createServerImage').mockResolvedValue({ imageId: PACKED_IMAGE_ID });
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue(observed);

    await runInCloudWorkspace(SPACE, async () => {
      const artifact = await service.begin(
        {
          cloudAccountContextId: CONTEXT.id,
          cloudAccountUid: CONTEXT.accountUid,
          regionId: CONTEXT.regionId,
          ownerUserId: OWNER.id,
          sourceRangeInstanceId: range.id,
          sourceHostKey: 'web',
          sourceInstanceId: SERVER_ID,
        },
        CONTEXT,
        { displayName: 'Failing Image', defaultHostName: null, defaultPassword: null, description: null },
        OWNER,
      );

      await service.refresh(artifact.id);
      const failed = (await repository.getPackedImageArtifact(artifact.id))!;
      expect(failed.status).toBe('failed');
      expect(failed.completedAt).not.toBeNull();
      expect(Number.isFinite(new Date(failed.completedAt!).getTime())).toBe(true);
      expect(failed.errorMessage).not.toContain(CONTEXT.accessKeySecret);
      expect(readPackedImageDiagnostic(failed.errorMessage)).toMatchObject({
        cloudErrorCode: expectedCode,
      });
      expect((await repository.getPlatformImageAssetById(failed.platformImageAssetId!))?.enabled).toBe(false);
    });
  });

  it('sanitizes secrets when Nova createServerImage rejects the request', async () => {
    const { repository, service, range } = await createFixture();
    jest.spyOn(OpenStackClient.prototype, 'getServer').mockResolvedValue({
      id: SERVER_ID,
      name: 'web-node',
      status: 'ACTIVE',
      addresses: {},
      metadata: {},
    });
    jest.spyOn(OpenStackClient.prototype, 'listServerVolumeAttachments').mockResolvedValue([]);
    jest.spyOn(OpenStackClient.prototype, 'createServerImage').mockRejectedValue(
      new OpenStackRequestError({
        status: 409,
        code: 'conflictingRequest',
        service: 'compute',
        operation: 'createServerImage',
        requestId: 'req-12345',
        message: `Conflict with secret ${CONTEXT.accessKeySecret}`,
      }),
    );

    await runInCloudWorkspace(SPACE, async () => {
      await expect(
        service.begin(
          {
            cloudAccountContextId: CONTEXT.id,
            cloudAccountUid: CONTEXT.accountUid,
            regionId: CONTEXT.regionId,
            ownerUserId: OWNER.id,
            sourceRangeInstanceId: range.id,
            sourceHostKey: 'web',
            sourceInstanceId: SERVER_ID,
          },
          CONTEXT,
          { displayName: 'Rejected Image', defaultHostName: null, defaultPassword: null, description: null },
          OWNER,
        ),
      ).rejects.toMatchObject({
        phase: 'create_image',
        cloudErrorCode: 'conflictingRequest',
      });

      const [artifact] = await repository.listPackedImageArtifacts();
      expect(artifact.status).toBe('failed');
      expect(artifact.errorMessage).not.toContain(CONTEXT.accessKeySecret);
    });
  });

  it('recovers missing imageId by PackedImageArtifactId Glance metadata and fails orphaned tasks after timeout (P1-7)', async () => {
    const { repository, service, range } = await createFixture();
    const listImagesSpy = jest.spyOn(OpenStackClient.prototype, 'listImages');
    const getImageSpy = jest.spyOn(OpenStackClient.prototype, 'getImage');

    await runInCloudWorkspace(SPACE, async () => {
      const artifact = await repository.createPackedImageArtifact({
        cloudProvider: 'openstack',
        cloudAccountContextId: CONTEXT.id,
        cloudAccountUid: CONTEXT.accountUid,
        regionId: CONTEXT.regionId,
        ownerUserId: OWNER.id,
        sourceRangeInstanceId: range.id,
        sourceHostKey: 'web',
        sourceInstanceId: SERVER_ID,
        sourceDiskIds: [],
      });
      await repository.updatePackedImageArtifact(artifact.id, { status: 'creating' });

      const recoveredImage = makeGlanceImage({
        id: PACKED_IMAGE_ID,
        name: 'Recovered Packed Image',
        status: 'active',
        minDisk: 20,
        properties: { PackedImageArtifactId: artifact.id },
      });
      listImagesSpy.mockResolvedValueOnce([recoveredImage]);
      getImageSpy.mockResolvedValueOnce(recoveredImage);

      await service.refresh(artifact.id);
      const recovered = (await repository.getPackedImageArtifact(artifact.id))!;
      expect(recovered.imageId).toBe(PACKED_IMAGE_ID);
      expect(recovered.status).toBe('available');
      expect(listImagesSpy).toHaveBeenCalledWith({ visibility: 'private' }, 'RegionOne');

      const originalTimeout = process.env.OPENSTACK_PACK_ORPHAN_TIMEOUT_MS;
      process.env.OPENSTACK_PACK_ORPHAN_TIMEOUT_MS = '1';
      try {
        const orphan = await repository.createPackedImageArtifact({
          cloudProvider: 'openstack',
          cloudAccountContextId: CONTEXT.id,
          cloudAccountUid: CONTEXT.accountUid,
          regionId: CONTEXT.regionId,
          ownerUserId: OWNER.id,
          sourceRangeInstanceId: range.id,
          sourceHostKey: 'web',
          sourceInstanceId: SERVER_ID,
          sourceDiskIds: [],
        });
        await repository.updatePackedImageArtifact(orphan.id, { status: 'creating' });
        await new Promise((r) => setTimeout(r, 10));
        listImagesSpy.mockResolvedValueOnce([]);

        await service.refresh(orphan.id);
        const failedOrphan = (await repository.getPackedImageArtifact(orphan.id))!;
        expect(failedOrphan.status).toBe('failed');
        expect(readPackedImageDiagnostic(failedOrphan.errorMessage)).toMatchObject({
          cloudErrorCode: 'ImageNotFound',
        });
      } finally {
        if (originalTimeout === undefined) delete process.env.OPENSTACK_PACK_ORPHAN_TIMEOUT_MS;
        else process.env.OPENSTACK_PACK_ORPHAN_TIMEOUT_MS = originalTimeout;
      }
    });
  });
});
