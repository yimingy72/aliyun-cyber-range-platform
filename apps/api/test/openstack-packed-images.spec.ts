import { PackedImagesService } from '../src/admin/packed-images.service';
import type { CloudAccountContextCredentials, CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import type { SessionUserProfile } from '../src/auth/admin-auth.types';
import { OpenStackClient, OpenStackRequestError } from '../src/admin/openstack-client';
import type { OpenStackImage, OpenStackProviderConfig } from '../src/admin/openstack-types';
import { encryptPlatformImageDefaultPassword } from '../src/admin/platform-image-password';
import { readPackedImageDiagnostic } from '../src/admin/packed-image-diagnostic';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { getPlatformImageAssetByIdQuery } from '../src/database/admin-queries';
import { makeGlanceImage, OS_IDS } from './support/openstack-harness';
import { createPrismaStub } from './support/prisma-stub';

const PROJECT_ID = OS_IDS.projectId;
const SERVER_ID = '44444444-4444-4444-8444-444444444444';
const VOLUME_ID = '55555555-5555-4555-8555-555555555555';
const PACKED_IMAGE_ID = '66666666-6666-4666-8666-666666666666';
const CINDER_SNAP_ID = '77777777-7777-4777-8777-777777777777';

const PROVIDER_CONFIG: OpenStackProviderConfig = { authUrl: 'https://keystone.example.internal:5000/v3', authType: 'application_credential', projectId: PROJECT_ID, projectName: 'cyber-range' };
const SPACE = { cloudWorkspaceId: 'openstack-pack-space', provider: 'openstack' as const, accountUid: `a1b2c3d4:${PROJECT_ID}`, isReadOnly: false };
const CONTEXT: CloudAccountContextCredentials = { id: 'os-ctx-1', provider: 'openstack', accountUid: SPACE.accountUid, regionId: 'RegionOne', zoneId: 'nova', accessKeyId: 'os-app-cred-id', accessKeySecret: 'super-secret-openstack-credential', imageImportBucket: '', providerConfig: PROVIDER_CONFIG, status: 'ready', cloudWorkspaceId: SPACE.cloudWorkspaceId };
const OWNER = { id: 'user-owner', username: 'alice', role: 'user' } as SessionUserProfile;

const osImage = (overrides: Partial<OpenStackImage> = {}) =>
  makeGlanceImage({ id: PACKED_IMAGE_ID, name: 'packed-web-node', status: 'queued', visibility: 'private', minDisk: 0, size: 0, virtualSize: null, owner: PROJECT_ID, ...overrides });

describe('OpenStack packed-image lifecycle (ephemeral & Cinder boot-from-volume)', () => {
  const origCredKey = process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
  const origImgKey = process.env.PLATFORM_IMAGE_SECRET_KEY;

  beforeEach(() => {
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = '0123456789abcdef'.repeat(4);
    process.env.PLATFORM_IMAGE_SECRET_KEY = 'unit-test-image-secret-key';
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (origCredKey === undefined) delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY; else process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = origCredKey;
    if (origImgKey === undefined) delete process.env.PLATFORM_IMAGE_SECRET_KEY; else process.env.PLATFORM_IMAGE_SECRET_KEY = origImgKey;
  });

  async function createFixture() {
    const stub = createPrismaStub();
    const range = await runInCloudWorkspace(SPACE, () =>
      stub.prisma.rangeInstance.create({
        data: {
          cloudProvider: 'openstack', name: 'os-range-1', instanceMode: 'range', ownerUserId: OWNER.id, createdBy: OWNER.id, status: 'running',
          resourceSummary: { mode: 'opentofu', executionContext: { cloudAccountContextId: CONTEXT.id, cloudAccountUid: CONTEXT.accountUid, regionId: CONTEXT.regionId, zoneId: CONTEXT.zoneId }, hostIds: { web: SERVER_ID } },
        },
      }),
    );
    const service = new PackedImagesService(stub.prisma, { getCredentials: jest.fn().mockResolvedValue(CONTEXT) } as unknown as CloudAccountContextsService, undefined, stub.adminTx);
    return { ...stub, service, range };
  }

  it('packs ephemeral VM, converges queued -> saving -> active -> Available, and cleans up Glance without calling Cinder', async () => {
    const { prisma, service, range } = await createFixture();
    let glanceImage: OpenStackImage | null = osImage({ status: 'queued' });
    const callOrder: string[] = [];

    jest.spyOn(OpenStackClient.prototype, 'getServer').mockResolvedValue({ id: SERVER_ID, name: 'web-node', status: 'ACTIVE', flavor: { id: 'f1', originalName: 'm1.medium', vcpus: 2, ram: 4096, disk: 30 }, addresses: {}, metadata: {} });
    jest.spyOn(OpenStackClient.prototype, 'listServerVolumeAttachments').mockResolvedValue([]);
    const createSpy = jest.spyOn(OpenStackClient.prototype, 'createServerImage').mockResolvedValue({ imageId: PACKED_IMAGE_ID });
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockImplementation(async () => glanceImage);
    jest.spyOn(OpenStackClient.prototype, 'deleteImage').mockImplementation(async (id, opts) => { expect(opts).toMatchObject({ regionId: 'RegionOne', ignoreNotFound: true }); callOrder.push(`deleteImage:${id}`); glanceImage = null; });
    const delSnapSpy = jest.spyOn(OpenStackClient.prototype, 'deleteSnapshot');

    await runInCloudWorkspace(SPACE, async () => {
      const artifact = await service.begin({ cloudAccountContextId: CONTEXT.id, cloudAccountUid: CONTEXT.accountUid, regionId: CONTEXT.regionId, ownerUserId: OWNER.id, sourceRangeInstanceId: range.id, sourceHostKey: 'web', sourceInstanceId: SERVER_ID }, CONTEXT, { displayName: 'Ephemeral Packed Image', defaultHostName: 'web-saved', defaultPassword: encryptPlatformImageDefaultPassword('SavedPass123!'), description: 'ephemeral snapshot' }, OWNER);
      expect(artifact).toMatchObject({ cloudProvider: 'openstack', imageId: PACKED_IMAGE_ID, status: 'creating', sourceDiskIds: [] });
      expect(createSpy).toHaveBeenCalledWith(SERVER_ID, expect.objectContaining({ name: 'Ephemeral Packed Image', metadata: expect.objectContaining({ PackedImageArtifactId: artifact.id, RangeInstanceId: range.id }) }), 'RegionOne');

      await service.refresh(artifact.id);
      expect((await prisma.packedImageArtifact.findUnique({ where: { id: artifact.id } }))?.status).toBe('creating');
      glanceImage = osImage({ name: 'Ephemeral Packed Image', status: 'active', minDisk: 0, virtualSize: 5 * 1024 ** 3, size: 2 * 1024 ** 3 });
      await service.refresh(artifact.id);

      const ready = (await prisma.packedImageArtifact.findUnique({ where: { id: artifact.id } }))!;
      expect(ready).toMatchObject({ status: 'available', backingSnapshotIds: [] });
      const snap = (await prisma.cloudImageSnapshot.findUnique({ where: { id: ready.sourceSnapshotId! } }))!;
      expect(snap).toMatchObject({ provider: 'openstack', status: 'Available', isAvailable: true, minimumSystemDiskSize: 5 });
      expect(await getPlatformImageAssetByIdQuery(prisma, ready.platformImageAssetId!)).toMatchObject({ enabled: true, ownerUserId: OWNER.id });

      const cleanup = await service.cleanup(snap.id, OWNER);
      expect(cleanup).toMatchObject({ removed: true, status: 'deleted', snapshotIds: [], deletedSnapshotIds: [] });
      expect(callOrder).toEqual([`deleteImage:${PACKED_IMAGE_ID}`]);
      expect(delSnapSpy).not.toHaveBeenCalled();
      expect(await getPlatformImageAssetByIdQuery(prisma, ready.platformImageAssetId!)).toBeNull();
    });
  });

  it.each([
    ['JSON string BDM', JSON.stringify([{ snapshot_id: CINDER_SNAP_ID, volume_size: 40, boot_index: 0 }]), 40],
    ['array BDM', [{ snapshot_id: CINDER_SNAP_ID, volume_size: 40, boot_index: 0 }], 40],
    ['volume fallback when BDM volume_size omitted', JSON.stringify([{ snapshot_id: CINDER_SNAP_ID }]), 64],
  ])('packs Cinder BFV VM (%s), resolves min_disk=%i, and deletes Glance before Cinder snapshot', async (_label, bdmValue, expectedMinDisk) => {
    const { prisma, service, range } = await createFixture();
    let glanceImage: OpenStackImage | null = osImage({ status: 'active', properties: { block_device_mapping: bdmValue } });
    const callOrder: string[] = [];

    jest.spyOn(OpenStackClient.prototype, 'getServer').mockResolvedValue({ id: SERVER_ID, name: 'bfv-node', status: 'ACTIVE', flavor: { id: 'f1', vcpus: 2, ram: 4096, disk: 0 }, addresses: {}, metadata: {} });
    jest.spyOn(OpenStackClient.prototype, 'listServerVolumeAttachments').mockResolvedValue([{ id: 'att-1', volumeId: VOLUME_ID, serverId: SERVER_ID, device: '/dev/vda' }]);
    jest.spyOn(OpenStackClient.prototype, 'getVolume').mockResolvedValue({ id: VOLUME_ID, status: 'in-use', size: 64, attachments: [], metadata: {} });
    jest.spyOn(OpenStackClient.prototype, 'createServerImage').mockResolvedValue({ imageId: PACKED_IMAGE_ID });
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockImplementation(async () => glanceImage);
    jest.spyOn(OpenStackClient.prototype, 'deleteImage').mockImplementation(async (id) => { callOrder.push(`deleteImage:${id}`); glanceImage = null; });
    jest.spyOn(OpenStackClient.prototype, 'deleteSnapshot').mockImplementation(async (sid) => { callOrder.push(`deleteSnapshot:${sid}`); });

    await runInCloudWorkspace(SPACE, async () => {
      const artifact = await service.begin({ cloudAccountContextId: CONTEXT.id, cloudAccountUid: CONTEXT.accountUid, regionId: CONTEXT.regionId, ownerUserId: OWNER.id, sourceRangeInstanceId: range.id, sourceHostKey: 'web', sourceInstanceId: SERVER_ID }, CONTEXT, { displayName: 'BFV Packed', defaultHostName: null, defaultPassword: null, description: null }, OWNER);
      expect(artifact.sourceDiskIds).toEqual([VOLUME_ID]);
      await service.refresh(artifact.id);
      const ready = (await prisma.packedImageArtifact.findUnique({ where: { id: artifact.id } }))!;
      expect(ready).toMatchObject({ status: 'available', backingSnapshotIds: [CINDER_SNAP_ID] });
      const snap = (await prisma.cloudImageSnapshot.findUnique({ where: { id: ready.sourceSnapshotId! } }))!;
      expect(snap.minimumSystemDiskSize).toBe(expectedMinDisk);
      expect((await prisma.billingLedgerResource.findMany()).map(l => [l.cloudResourceType, l.cloudResourceId]).sort()).toEqual([['image', PACKED_IMAGE_ID], ['snapshot', CINDER_SNAP_ID]]);

      await service.cleanup(snap.id, OWNER);
      expect(callOrder).toEqual([`deleteImage:${PACKED_IMAGE_ID}`, `deleteSnapshot:${CINDER_SNAP_ID}`]);
      expect((await prisma.billingLedgerResource.findMany()).every(r => r.releasedAt !== null)).toBe(true);
    });
  });

  it.each([
    ['killed', osImage({ status: 'killed' }), 'ImageStatus_killed'],
    ['deleted', osImage({ status: 'deleted' }), 'ImageStatus_deleted'],
    ['deactivated', osImage({ status: 'deactivated' }), 'ImageStatus_deactivated'],
    ['404 missing', null, 'ImageNotFound'],
  ])('fails OpenStack packed image on Glance %s with sanitized diagnostic', async (_label, observed, expectedCode) => {
    const { prisma, service, range } = await createFixture();
    jest.spyOn(OpenStackClient.prototype, 'getServer').mockResolvedValue({ id: SERVER_ID, name: 'web', status: 'ACTIVE', addresses: {}, metadata: {} });
    jest.spyOn(OpenStackClient.prototype, 'listServerVolumeAttachments').mockResolvedValue([]);
    jest.spyOn(OpenStackClient.prototype, 'createServerImage').mockResolvedValue({ imageId: PACKED_IMAGE_ID });
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue(observed);

    await runInCloudWorkspace(SPACE, async () => {
      const artifact = await service.begin({ cloudAccountContextId: CONTEXT.id, cloudAccountUid: CONTEXT.accountUid, regionId: CONTEXT.regionId, ownerUserId: OWNER.id, sourceRangeInstanceId: range.id, sourceHostKey: 'web', sourceInstanceId: SERVER_ID }, CONTEXT, { displayName: 'Failing', defaultHostName: null, defaultPassword: null, description: null }, OWNER);
      await service.refresh(artifact.id);
      const failed = (await prisma.packedImageArtifact.findUnique({ where: { id: artifact.id } }))!;
      expect(failed.status).toBe('failed');
      expect(failed.errorMessage).not.toContain(CONTEXT.accessKeySecret);
      expect(readPackedImageDiagnostic(failed.errorMessage)).toMatchObject({ cloudErrorCode: expectedCode });
    });
  });

  it('sanitizes Nova 409 rejections, recovers missing imageId via Glance metadata, and times out orphans (P1-7)', async () => {
    const { prisma, service, range } = await createFixture();
    jest.spyOn(OpenStackClient.prototype, 'getServer').mockResolvedValue({ id: SERVER_ID, name: 'web', status: 'ACTIVE', addresses: {}, metadata: {} });
    jest.spyOn(OpenStackClient.prototype, 'listServerVolumeAttachments').mockResolvedValue([]);
    jest.spyOn(OpenStackClient.prototype, 'createServerImage').mockRejectedValueOnce(new OpenStackRequestError({ status: 409, code: 'conflictingRequest', service: 'compute', operation: 'createServerImage', requestId: 'req-12345', message: `Conflict ${CONTEXT.accessKeySecret}` }));

    await runInCloudWorkspace(SPACE, async () => {
      await expect(service.begin({ cloudAccountContextId: CONTEXT.id, cloudAccountUid: CONTEXT.accountUid, regionId: CONTEXT.regionId, ownerUserId: OWNER.id, sourceRangeInstanceId: range.id, sourceHostKey: 'web', sourceInstanceId: SERVER_ID }, CONTEXT, { displayName: 'Rej', defaultHostName: null, defaultPassword: null, description: null }, OWNER))
        .rejects.toMatchObject({ phase: 'create_image', cloudErrorCode: 'conflictingRequest' });
      expect((await prisma.packedImageArtifact.findMany())[0]!.errorMessage).not.toContain(CONTEXT.accessKeySecret);

      // Recover missing imageId by PackedImageArtifactId Glance metadata
      const a1 = await prisma.packedImageArtifact.create({ data: { cloudProvider: 'openstack', cloudAccountContextId: CONTEXT.id, cloudAccountUid: CONTEXT.accountUid, regionId: CONTEXT.regionId, ownerUserId: OWNER.id, sourceRangeInstanceId: range.id, sourceHostKey: 'web', sourceInstanceId: SERVER_ID, sourceDiskIds: [], status: 'creating' } });
      const recImg = osImage({ status: 'active', minDisk: 20, properties: { PackedImageArtifactId: a1.id } });
      const listSpy = jest.spyOn(OpenStackClient.prototype, 'listImages').mockResolvedValueOnce([recImg]);
      jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValueOnce(recImg);
      await service.refresh(a1.id);
      expect(await prisma.packedImageArtifact.findUnique({ where: { id: a1.id } })).toMatchObject({ imageId: PACKED_IMAGE_ID, status: 'available' });
      expect(listSpy).toHaveBeenCalledWith({ visibility: 'private' }, 'RegionOne');

      // Timeout orphan with no Glance match -> failed
      const origT = process.env.OPENSTACK_PACK_ORPHAN_TIMEOUT_MS;
      process.env.OPENSTACK_PACK_ORPHAN_TIMEOUT_MS = '1';
      try {
        const orphan = await prisma.packedImageArtifact.create({ data: { cloudProvider: 'openstack', cloudAccountContextId: CONTEXT.id, cloudAccountUid: CONTEXT.accountUid, regionId: CONTEXT.regionId, ownerUserId: OWNER.id, sourceRangeInstanceId: range.id, sourceHostKey: 'web', sourceInstanceId: SERVER_ID, sourceDiskIds: [], status: 'creating' } });
        await new Promise(r => setTimeout(r, 10));
        listSpy.mockResolvedValueOnce([]);
        await service.refresh(orphan.id);
        expect(await prisma.packedImageArtifact.findUnique({ where: { id: orphan.id } })).toMatchObject({ status: 'failed' });
      } finally {
        if (origT === undefined) delete process.env.OPENSTACK_PACK_ORPHAN_TIMEOUT_MS; else process.env.OPENSTACK_PACK_ORPHAN_TIMEOUT_MS = origT;
      }
    });
  });
});
