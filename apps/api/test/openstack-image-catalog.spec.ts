import { BadGatewayException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdatePlatformImageDto } from '../src/admin/dto/platform-image.dto';
import { ImageCatalogService } from '../src/admin/image-catalog.service';
import { OpenStackClient, OpenStackRequestError } from '../src/admin/openstack-client';
import { resolveOpenStackHardwareProperties } from '../src/admin/openstack-image-helpers';
import type { OpenStackImage } from '../src/admin/openstack-types';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import {
  collectPlatformImageAssetQuery,
  createBillingLedgerResourceQuery,
} from '../src/database/admin-queries';
import { makeGlanceImage, makeOpenStackAccount, OS_IDS } from './support/openstack-harness';
import { createPrismaStub } from './support/prisma-stub';

const PROJECT_ID = OS_IDS.projectId;
const OTHER_PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const CONTEXT = makeOpenStackAccount({
  cloudAccountContextId: 'openstack-ctx-1',
  accountUid: `a1b2c3d4:${PROJECT_ID}`,
  accessKeySecret: 'app-cred-secret-xyz',
});
const SPACE = {
  cloudWorkspaceId: 'openstack-space',
  provider: 'openstack' as const,
  accountUid: CONTEXT.accountUid,
  isReadOnly: false,
};
const ADMIN = { id: 'admin-1', username: 'admin', role: 'admin' as const };

describe('OpenStack Glance image catalog sync, deletion & hardware properties', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function createFixture() {
    const stub = createPrismaStub();
    const service = new ImageCatalogService(
      stub.prisma,
      { getSelectedAccountContext: async () => CONTEXT, prepareImageRegion: async () => undefined } as never,
      undefined,
      stub.adminTx,
    );
    return { ...stub, service };
  }

  async function seedCustomSnapshot(
    stub: ReturnType<typeof createPrismaStub>,
    imageId: string,
    sourceImageName: string,
    osType?: string,
  ) {
    await stub.adminTx.upsertImageSnapshots({
      provider: 'openstack',
      accountUid: CONTEXT.accountUid,
      regionId: 'RegionOne',
      scope: 'custom',
      snapshots: [{ imageId, sourceImageName, osType, status: 'Available', isAvailable: true, minimumSystemDiskSize: 20, lastSyncedAt: new Date() }],
    });
    const [snapshot] = await stub.prisma.cloudImageSnapshot.findMany({ where: { imageId } });
    return snapshot!;
  }

  it('syncs public/shared/community and own private images across regions with normalized Available status and min_disk fallbacks', async () => {
    const { prisma, service } = createFixture();
    jest.spyOn(OpenStackClient.prototype, 'listRegions').mockResolvedValue([{ id: 'RegionOne' }, { id: 'RegionTwo' }]);
    const r1Images: OpenStackImage[] = [
      makeGlanceImage({ id: '10000000-0000-4000-8000-000000000001', name: 'Ubuntu Public', visibility: 'public', minDisk: 30, osType: 'Linux', osDistro: 'ubuntu', properties: { hw_architecture: 'x86_64' } }),
      makeGlanceImage({ id: '10000000-0000-4000-8000-000000000002', name: 'CentOS Shared', visibility: 'shared', minDisk: 0, virtualSize: 3 * 1024 ** 3 + 500, size: 1024 ** 3, osType: null, osDistro: 'centos', architecture: 'x86_64' }),
      makeGlanceImage({ id: '10000000-0000-4000-8000-000000000003', name: 'Windows Community', visibility: 'community', minDisk: 0, virtualSize: null, size: 0, osType: null, osDistro: 'windows', properties: { hw_architecture: 'x86_64' } }),
      makeGlanceImage({ id: '20000000-0000-4000-8000-000000000001', name: 'Own Private Ephemeral', visibility: 'private', owner: PROJECT_ID, minDisk: 0, virtualSize: null, size: 2 * 1024 ** 3 + 1024, osType: 'linux', osDistro: 'debian', architecture: 'arm64' }),
      makeGlanceImage({ id: '20000000-0000-4000-8000-000000000002', name: 'Own Private BFV', visibility: 'private', owner: null, minDisk: 0, virtualSize: null, size: 0, properties: { block_device_mapping: JSON.stringify([{ snapshot_id: '30000000-0000-4000-8000-000000000001', volume_size: 60 }]) } }),
      makeGlanceImage({ id: '20000000-0000-4000-8000-000000000099', name: 'Other Project Private', visibility: 'private', owner: OTHER_PROJECT_ID, minDisk: 40 }),
    ];
    const r2Images: OpenStackImage[] = [makeGlanceImage({ id: '10000000-0000-4000-8000-000000000004', name: 'RegionTwo Public', visibility: 'public', minDisk: 0, virtualSize: null, size: null })];

    const listSpy = jest.spyOn(OpenStackClient.prototype, 'listImages').mockImplementation(async (filters, regionId) => {
      if (filters?.visibility === 'community') return regionId === 'RegionOne' ? [r1Images[2]!] : [];
      expect(filters).toEqual({ status: 'active' });
      return regionId === 'RegionTwo' ? r2Images : r1Images;
    });

    await runInCloudWorkspace(SPACE, async () => {
      const pub = await service.syncPublicImages();
      expect(pub.sync).toEqual({ syncedRegions: ['RegionOne', 'RegionTwo'], failedRegions: [] });
      const byId = new Map(pub.snapshots.map((item) => [item.imageId, item]));
      expect(byId.get('10000000-0000-4000-8000-000000000001')).toMatchObject({ scope: 'public', status: 'Available', platform: 'ubuntu', architecture: 'x86_64', minimumSystemDiskSize: 30 });
      expect(byId.get('10000000-0000-4000-8000-000000000002')).toMatchObject({ platform: 'centos', minimumSystemDiskSize: 4 });
      expect(byId.get('10000000-0000-4000-8000-000000000003')).toMatchObject({ platform: 'windows', minimumSystemDiskSize: 20 });
      expect(byId.get('10000000-0000-4000-8000-000000000004')).toMatchObject({ regionId: 'RegionTwo', minimumSystemDiskSize: 20 });

      const custom = await service.syncCustomImages();
      const customById = new Map(custom.snapshots.map((item) => [item.imageId, item]));
      expect(custom.snapshots).toHaveLength(2);
      expect(customById.get('20000000-0000-4000-8000-000000000001')).toMatchObject({ platform: 'debian', architecture: 'arm64', minimumSystemDiskSize: 3 });
      expect(customById.get('20000000-0000-4000-8000-000000000002')).toMatchObject({ minimumSystemDiskSize: 60 });
      expect(customById.has('20000000-0000-4000-8000-000000000099')).toBe(false);
    });
    expect(listSpy).toHaveBeenCalledTimes(6);

    await runInCloudWorkspace({ ...SPACE, cloudWorkspaceId: 'other-os-space', accountUid: `deadbeef:${OTHER_PROJECT_ID}` }, async () => {
      expect(await prisma.cloudImageSnapshot.findMany({})).toHaveLength(0);
    });
  });

  it('deletes Glance image first and cleans up associated Cinder snapshots (BDM + packed), restores on 403, and retries pending snapshots across restarts', async () => {
    const stub = createFixture();
    const { prisma, service } = stub;
    const imageId = '20000000-0000-4000-8000-000000000010';
    const bdmSnap = '30000000-0000-4000-8000-000000000011';
    const packedSnap = '30000000-0000-4000-8000-000000000012';
    const callOrder: string[] = [];
    let glancePresent = true;
    const bfvImage = makeGlanceImage({ id: imageId, name: 'BFV Custom', visibility: 'private', owner: PROJECT_ID, minDisk: 0, size: 0, properties: { block_device_mapping: JSON.stringify([{ snapshot_id: bdmSnap, volume_size: 40 }]) } });

    jest.spyOn(OpenStackClient.prototype, 'getImage').mockImplementation(async () => (glancePresent ? bfvImage : null));
    jest.spyOn(OpenStackClient.prototype, 'deleteImage').mockImplementation(async (id, opts) => {
      expect(opts).toMatchObject({ regionId: 'RegionOne', ignoreNotFound: true });
      callOrder.push(`deleteImage:${id}`);
      glancePresent = false;
    });
    jest.spyOn(OpenStackClient.prototype, 'deleteSnapshot').mockImplementation(async (sid, opts) => {
      expect(opts).toMatchObject({ regionId: 'RegionOne', ignoreNotFound: true });
      callOrder.push(`deleteSnapshot:${sid}`);
    });

    await runInCloudWorkspace(SPACE, async () => {
      const snapshot = await seedCustomSnapshot(stub, imageId, 'BFV Custom');
      const asset = await collectPlatformImageAssetQuery(prisma, { snapshotId: snapshot.id, displayName: 'BFV Custom', ownerUserId: ADMIN.id, visibility: 'private' });
      const artifact = await prisma.packedImageArtifact.create({
        data: {
          cloudWorkspaceId: SPACE.cloudWorkspaceId, cloudProvider: 'openstack', cloudAccountContextId: CONTEXT.cloudAccountContextId!,
          cloudAccountUid: CONTEXT.accountUid!, regionId: 'RegionOne', ownerUserId: ADMIN.id, sourceRangeInstanceId: 'range-1',
          sourceHostKey: 'node-1', sourceInstanceId: '40000000-0000-4000-8000-000000000001',
          sourceDiskIds: ['50000000-0000-4000-8000-000000000001'], imageId, sourceSnapshotId: snapshot.id,
          platformImageAssetId: asset.id, status: 'available', backingSnapshotIds: [bdmSnap, packedSnap],
        },
      });
      expect(artifact.id).toBeTruthy();
      await createBillingLedgerResourceQuery(prisma, { cloudProvider: 'openstack', cloudAccountUid: CONTEXT.accountUid, regionId: 'RegionOne', cloudResourceId: imageId, cloudResourceType: 'image', billingScope: 'user', ownerUserId: ADMIN.id, billingStartAt: new Date(), tagsSnapshot: {} });
      await createBillingLedgerResourceQuery(prisma, { cloudProvider: 'openstack', cloudAccountUid: CONTEXT.accountUid, regionId: 'RegionOne', cloudResourceId: bdmSnap, cloudResourceType: 'snapshot', billingScope: 'user', ownerUserId: ADMIN.id, billingStartAt: new Date(), tagsSnapshot: {} });

      expect(await service.deleteCustomSnapshot(snapshot.id, {}, ADMIN)).toEqual({ removed: true, snapshotId: snapshot.id });
      expect(callOrder).toEqual([`deleteImage:${imageId}`, `deleteSnapshot:${bdmSnap}`, `deleteSnapshot:${packedSnap}`]);
      expect(await prisma.platformImageAsset.findUnique({ where: { id: asset.id } })).toBeNull();
      expect((await prisma.billingLedgerResource.findMany()).every((row: any) => row.releasedAt !== null)).toBe(true);

      // 403 protected restores reservation without touching Cinder
      const protId = '20000000-0000-4000-8000-000000000020';
      const protSnap = await seedCustomSnapshot(stub, protId, 'Protected');
      jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValueOnce(makeGlanceImage({ id: protId, visibility: 'private', protected: true, properties: { block_device_mapping: [{ snapshot_id: '30000000-0000-4000-8000-000000000021' }] } }));
      jest.spyOn(OpenStackClient.prototype, 'deleteImage').mockRejectedValueOnce(new OpenStackRequestError({ status: 403, code: 'Forbidden', service: 'image', operation: 'deleteImage', message: 'Image is protected' }));
      const delSnapSpy = jest.spyOn(OpenStackClient.prototype, 'deleteSnapshot').mockClear();
      await expect(service.deleteCustomSnapshot(protSnap.id, {}, ADMIN)).rejects.toThrow('Image is protected');
      expect(delSnapSpy).not.toHaveBeenCalled();
      expect((await prisma.cloudImageSnapshot.findUnique({ where: { id: protSnap.id } }))?.isAvailable).toBe(true);

      // Transient Cinder failure persists pending snapshots across fresh service instance restart (P1-6)
      const retryId = '20000000-0000-4000-8000-000000000030';
      const s1 = '30000000-0000-4000-8000-000000000031';
      const s2 = '30000000-0000-4000-8000-000000000032';
      let retryGlance = true;
      let failS2 = true;
      const deletedSnaps: string[] = [];
      jest.spyOn(OpenStackClient.prototype, 'getImage').mockImplementation(async () =>
        retryGlance ? makeGlanceImage({ id: retryId, visibility: 'private', properties: { block_device_mapping: JSON.stringify([{ snapshot_id: s1, volume_size: 20, boot_index: 0 }, { snapshot_id: s2, volume_size: 100, boot_index: 1 }]) } }) : null,
      );
      jest.spyOn(OpenStackClient.prototype, 'deleteImage').mockImplementation(async () => { retryGlance = false; });
      jest.spyOn(OpenStackClient.prototype, 'deleteSnapshot').mockImplementation(async (sid) => {
        if (sid === s2 && failS2) { failS2 = false; throw new Error('Cinder 503 transient failure'); }
        deletedSnaps.push(sid);
      });
      const retrySnap = await seedCustomSnapshot(stub, retryId, 'External BFV');
      await expect(service.deleteCustomSnapshot(retrySnap.id, {}, ADMIN)).rejects.toThrow('Cinder 503');
      expect(deletedSnaps).toEqual([s1]);
      const freshService = new ImageCatalogService(prisma, { getSelectedAccountContext: async () => CONTEXT, prepareImageRegion: async () => undefined } as never, undefined, stub.adminTx);
      expect(await freshService.deleteCustomSnapshot(retrySnap.id, {}, ADMIN)).toEqual({ removed: true, snapshotId: retrySnap.id });
      expect(deletedSnaps).toEqual([s1, s2]);
      expect((await prisma.cloudImageSnapshot.findUnique({ where: { id: retrySnap.id } }))?.status).toBe('Deleted');
    });
  });

  it('patches & clears Glance hardware properties (including null/empty DTO normalization) and maps OpenStackRequestError safely', async () => {
    // DTO & helper normalization for clearing properties back to default
    const dtoNull = plainToInstance(UpdatePlatformImageDto, { hwDiskBus: null, hwVifModel: '', hwMachineType: '  ', hwVideoModel: 'vga', hwQemuGuestAgent: null });
    expect(await validate(dtoNull)).toHaveLength(0);
    expect(dtoNull).toMatchObject({ hwDiskBus: null, hwVifModel: null, hwMachineType: null, hwVideoModel: 'vga', hwQemuGuestAgent: null });
    expect((await validate(plainToInstance(UpdatePlatformImageDto, { hwDiskBus: 'nvme-invalid' }))).length).toBeGreaterThan(0);

    const resolved = resolveOpenStackHardwareProperties({ hwDiskBus: null, hwVifModel: '', hwMachineType: 'q35', hwVideoModel: undefined, hwQemuGuestAgent: null });
    expect(resolved).toEqual({ hw_disk_bus: null, hw_vif_model: null, hw_machine_type: 'q35', hw_qemu_guest_agent: null });
    expect('hw_video_model' in resolved).toBe(false);

    const stub = createFixture();
    const { prisma, service } = stub;
    const imageId = '20000000-0000-4000-8000-000000000040';
    const updatedGlance = makeGlanceImage({ id: imageId, name: 'WinXP', visibility: 'private', osType: 'windows', properties: { hw_disk_bus: 'ide', hw_vif_model: 'e1000', hw_machine_type: 'pc', hw_video_model: 'cirrus', hw_qemu_guest_agent: 'no' } });
    const updatePropsSpy = jest.spyOn(OpenStackClient.prototype, 'updateImageProperties').mockResolvedValue(updatedGlance);
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue(updatedGlance);

    await runInCloudWorkspace(SPACE, async () => {
      const snapshot = await seedCustomSnapshot(stub, imageId, 'WinXP', 'linux');
      const asset = await collectPlatformImageAssetQuery(prisma, { snapshotId: snapshot.id, displayName: 'WinXP', ownerUserId: ADMIN.id, visibility: 'private' });

      const updated = await service.updatePlatformAsset(asset.id, { compatibilityPreset: 'legacy_os', hwVideoModel: 'cirrus', osType: 'windows', hwQemuGuestAgent: 'no' }, ADMIN);
      expect(updatePropsSpy).toHaveBeenCalledWith(imageId, { hw_disk_bus: 'ide', hw_vif_model: 'e1000', hw_machine_type: 'pc', hw_video_model: 'cirrus', os_type: 'windows', hw_qemu_guest_agent: 'no' }, 'RegionOne');
      expect((updated as { glanceProperties?: unknown }).glanceProperties).toMatchObject({ hw_disk_bus: 'ide', hw_video_model: 'cirrus' });
      expect((await prisma.cloudImageSnapshot.findUnique({ where: { id: snapshot.id } }))?.osType).toBe('windows');
      expect((await service.getPlatformAssetOpenStackProperties(asset.id, ADMIN)).glanceProperties).toMatchObject({ hw_disk_bus: 'ide', hw_vif_model: 'e1000' });

      // Clearing properties via null emits null keys to updateImageProperties (Glance JSON Patch remove)
      await service.updatePlatformAsset(asset.id, { hwDiskBus: null, hwVifModel: null, hwMachineType: 'q35' }, ADMIN);
      expect(updatePropsSpy).toHaveBeenLastCalledWith(imageId, { hw_disk_bus: null, hw_vif_model: null, hw_machine_type: 'q35' }, 'RegionOne');

      // OpenStackRequestError mapping (403/404/502 sanitized)
      jest.spyOn(OpenStackClient.prototype, 'getImage').mockRejectedValueOnce(new OpenStackRequestError({ status: 403, code: 'FORBIDDEN', service: 'image', operation: 'getImage', message: `Forbidden with ${CONTEXT.accessKeySecret}` }));
      await expect(service.getPlatformAssetOpenStackProperties(asset.id, ADMIN)).rejects.toThrow(ForbiddenException);

      updatePropsSpy.mockRejectedValueOnce(new OpenStackRequestError({ status: 404, code: 'NOT_FOUND', service: 'image', operation: 'updateImageProperties', message: 'Image not found' }));
      await expect(service.updatePlatformAsset(asset.id, { compatibilityPreset: 'legacy_os' }, ADMIN)).rejects.toThrow(NotFoundException);

      updatePropsSpy.mockRejectedValueOnce(new OpenStackRequestError({ status: 503, code: 'SERVICE_UNAVAILABLE', service: 'image', operation: 'updateImageProperties', message: `Glance down secret=${CONTEXT.accessKeySecret}` }));
      const err = await service.updatePlatformAsset(asset.id, { hwDiskBus: 'ide' }, ADMIN).catch((e) => e);
      expect(err).toBeInstanceOf(BadGatewayException);
      expect(err instanceof Error ? err.message : '').not.toContain(CONTEXT.accessKeySecret);
    });
  });
});
