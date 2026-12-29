import { ImageCatalogService } from '../src/admin/image-catalog.service';
import type { PackedImagesService } from '../src/admin/packed-images.service';
import { SystemConfigService } from '../src/admin/system-config.service';
import { collectPlatformImageAssetQuery, getPlatformImageAssetByIdQuery } from '../src/database/admin-queries';
import { createPrismaStub } from './support/prisma-stub';

const OWNER = { id: 'owner-1', username: 'owner', role: 'user' as const };
const ADMIN = { id: 'admin-1', username: 'admin', role: 'admin' as const };
const originalFetch = global.fetch;

describe('ImageCatalogService import operation & reference guards', () => {
  afterEach(() => { global.fetch = originalFetch; jest.restoreAllMocks(); });

  async function createFixture(opts: { packedImages?: PackedImagesService; activeImport?: boolean; snapshotAvailable?: boolean } = {}) {
    const stub = createPrismaStub();
    const { prisma, adminTx } = stub;
    await prisma.platformUser.create({ data: { id: OWNER.id, username: OWNER.username, loginUsername: OWNER.username, role: 'user', passwordHash: 'u' } });
    await stub.adminTx.upsertImageSnapshots({
      provider: 'alibaba_cloud', accountUid: '1234567890', regionId: 'cn-hangzhou', scope: 'custom',
      snapshots: [{ imageId: 'm-importing-image', sourceImageName: 'Importing Ubuntu', osType: 'linux', platform: 'Ubuntu', architecture: 'x86_64', minimumSystemDiskSize: 20, status: opts.snapshotAvailable ? 'Available' : 'Creating', isAvailable: Boolean(opts.snapshotAvailable), lastSyncedAt: new Date() }],
    });
    const [snapshot] = await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'm-importing-image' } });
    const asset = await collectPlatformImageAssetQuery(prisma, { snapshotId: snapshot!.id, displayName: 'Importing Ubuntu', ownerUserId: OWNER.id, visibility: 'private' });
    if (!opts.snapshotAvailable) await prisma.platformImageAsset.update({ where: { id: asset.id }, data: { enabled: false } });
    if (opts.activeImport !== false) {
      await prisma.imageImportJob.create({
        data: {
          cloudAccountContextId: 'ctx-1', cloudAccountUid: '1234567890', regionId: 'cn-hangzhou', ownerUserId: OWNER.id,
          displayName: 'Importing Ubuntu', osType: 'linux', architecture: 'x86_64', bootMode: 'BIOS', imageFormat: 'qcow2',
          systemDiskSize: 40, imageImportBucket: 'b', objectKey: 'k', sourceFileName: 'f', sourceContentType: 'application/octet-stream', sourceSizeBytes: '1', uploadExpiresAt: new Date(Date.now() + 3600_000),
          status: 'importing', imageId: 'm-importing-image', sourceSnapshotId: snapshot!.id, platformImageAssetId: asset.id,
        },
      });
    }
    const sysCfg = {
      getAccountContext: jest.fn().mockResolvedValue({
        provider: 'alibaba_cloud', accountUid: '1234567890', accountUidResolved: true, defaultRegion: 'cn-hangzhou',
        accessKeyId: 'test-access-key', accessKeySecret: 'test-access-secret',
      }),
    };
    const service = new ImageCatalogService(prisma, sysCfg as unknown as SystemConfigService, opts.packedImages, adminTx);
    return { stub, prisma, adminTx, service, asset, snapshot: snapshot! };
  }

  function makeVersion(id: string, imageId: string) {
    return {
      id, topologySpec: {}, topologyGraph: { nodes: [{ id: 'ecs-1', imageId }] },
      scenarioTemplateSpec: { hosts: [{ key: 'ecs-1', imageId }] },
      compiledProvisionSpec: { hosts: [{ key: 'ecs-1', imageId }] },
      compiledSpec: { resources: [{ id: 'ecs-1', config: { imageId } }] },
    };
  }

  function mockCloudDelete() {
    let exists = true;
    global.fetch = jest.fn().mockImplementation(async (input) => {
      const action = new URL(String(input)).searchParams.get('Action');
      if (action === 'DeleteImage') { exists = false; return new Response('{}', { status: 200 }); }
      return new Response(JSON.stringify({ TotalCount: exists ? 1 : 0, Images: { Image: exists ? [{ ImageId: 'm-importing-image', Status: 'Available' }] : [] } }), { status: 200 });
    });
  }

  it('blocks publish, deleteOwnedImage, and deleteCustomSnapshot during active import (including ImageId-only link)', async () => {
    const f = await createFixture({ activeImport: true });
    await expect(f.service.updatePlatformAsset(f.asset.id, { visibility: 'platform' }, OWNER)).rejects.toThrow('正在导入');
    await expect(f.service.deleteOwnedImage(f.asset.id, OWNER)).rejects.toThrow('正在导入');
    await expect(f.service.deleteCustomSnapshot(f.snapshot.id)).rejects.toThrow('正在导入');

    // Also blocks when import job only persisted imageId (null asset/snapshot links)
    await f.prisma.imageImportJob.updateMany({ where: {}, data: { platformImageAssetId: null, sourceSnapshotId: null } });
    await expect(f.service.updatePlatformAsset(f.asset.id, { visibility: 'platform' }, OWNER)).rejects.toThrow('正在导入');
  });

  it('handles external collection (platform & private), capabilities, owner publish / admin retract, and owned cloud image deletion', async () => {
    const f = await createFixture({ activeImport: false, snapshotAvailable: true });
    // Separate unowned snapshot for collection tests
    await f.adminTx.upsertImageSnapshots({
      provider: 'alibaba_cloud', accountUid: '1234567890', regionId: 'cn-hangzhou', scope: 'custom',
      snapshots: [{ imageId: 'm-ext-1', sourceImageName: 'Ext', status: 'Available', isAvailable: true, lastSyncedAt: new Date() }],
    });
    const [extSnap] = await f.prisma.cloudImageSnapshot.findMany({ where: { imageId: 'm-ext-1' } });
    global.fetch = jest.fn();
    await expect(f.service.collectPlatformAsset(extSnap!.id, 'Source VM', OWNER, 'private')).rejects.toThrow('Admin access required');
    const collected = await f.service.collectPlatformAsset(extSnap!.id, 'Platform Ubuntu', ADMIN);
    expect(collected).toMatchObject({ displayName: 'Platform Ubuntu', ownerUserId: null, visibility: 'platform' });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(await f.prisma.billingLedgerResource.findMany()).toHaveLength(0);

    // Capabilities & publish/retract boundaries
    const mine = await f.service.listPlatformAssets(OWNER, 'mine');
    expect(mine.items).toEqual([expect.objectContaining({ id: f.asset.id, canManage: true, canChangeVisibility: true })]);
    await expect(f.service.updatePlatformAsset(f.asset.id, { displayName: 'Other' }, ADMIN)).rejects.toThrow('not found');
    await expect(f.service.updatePlatformAsset(f.asset.id, { visibility: 'platform' }, OWNER)).resolves.toMatchObject({ visibility: 'platform', ownerUserId: OWNER.id });
    await expect(f.service.deleteOwnedImage(f.asset.id, ADMIN)).rejects.toThrow('只能删除自己创建');
    await expect(f.service.updatePlatformAsset(f.asset.id, { visibility: 'private' }, ADMIN)).resolves.toMatchObject({ visibility: 'private', ownerUserId: OWNER.id });
    await expect(f.service.updatePlatformAsset(f.asset.id, { displayName: 'Other' }, ADMIN)).rejects.toThrow('not found');

    // Public asset directory-only removal does not hit cloud
    await f.prisma.platformImageAsset.update({ where: { id: f.asset.id }, data: { sourceScope: 'public' } });
    await f.service.removePlatformAsset(f.asset.id, OWNER);
    expect(await getPlatformImageAssetByIdQuery(f.prisma, f.asset.id)).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();

    // Proven personal cloud image deletion verifies ownership via completed import job
    const f2 = await createFixture({ activeImport: false, snapshotAvailable: true });
    await expect(f2.service.deleteOwnedImage(f2.asset.id, OWNER)).rejects.toThrow('来源可核验');
    await f2.prisma.imageImportJob.create({
      data: {
        cloudAccountContextId: 'ctx-1', cloudAccountUid: '1234567890', regionId: 'cn-hangzhou', ownerUserId: OWNER.id,
        displayName: 'Done', osType: 'linux', architecture: 'x86_64', bootMode: 'BIOS', imageFormat: 'qcow2',
        systemDiskSize: 40, imageImportBucket: 'b', objectKey: 'k', sourceFileName: 'f', sourceContentType: 'application/octet-stream', sourceSizeBytes: '1', uploadExpiresAt: new Date(Date.now() + 3600_000),
        status: 'available', imageId: f2.snapshot.imageId, sourceSnapshotId: f2.snapshot.id, platformImageAssetId: f2.asset.id,
      },
    });
    mockCloudDelete();
    await expect(f2.service.deleteOwnedImage(f2.asset.id, OWNER)).resolves.toMatchObject({ removed: true });
    expect(await getPlatformImageAssetByIdQuery(f2.prisma, f2.asset.id)).toBeNull();
  });

  it('protects published topologies, current drafts, legacy fallbacks, live instances, and hides foreign reference details from ordinary owners', async () => {
    const f = await createFixture({ activeImport: false, snapshotAvailable: true });
    await f.prisma.platformImageAsset.update({ where: { id: f.asset.id }, data: { visibility: 'platform', enabled: true } });

    // Published template referencing asset in scenarioTemplateSpec / compiledProvisionSpec / compiledSpec blocks retract & delete
    const oldVer = makeVersion('ver-old', f.snapshot.imageId);
    const curVer = makeVersion('ver-cur', 'm-replacement');
    await f.prisma.rangeTemplateVersion.create({ data: { ...oldVer, templateId: 'tpl-1', version: 'v1', status: 'published', modulePathOrRef: 'm', variableSchema: {}, outputSchema: {} } });
    await f.prisma.rangeTemplateVersion.create({ data: { ...curVer, templateId: 'tpl-1', version: 'v2', status: 'draft', modulePathOrRef: 'm', variableSchema: {}, outputSchema: {} } });
    await f.prisma.rangeTemplate.create({
      data: {
        id: 'tpl-1', name: 'test1-test1', slug: 't1', version: 'v1', ownerUserId: OWNER.id, visibility: 'platform',
        modulePathOrRef: 'm', variableSchema: {}, outputSchema: {},
        currentDraftVersionId: curVer.id, currentPublishedVersionId: oldVer.id,
        scenarioTemplateSpec: oldVer.scenarioTemplateSpec, compiledProvisionSpec: oldVer.compiledProvisionSpec, compiledSpec: oldVer.compiledSpec,
      },
    });
    await expect(f.service.updatePlatformAsset(f.asset.id, { visibility: 'private' }, ADMIN)).rejects.toThrow('已发布');
    await expect(f.service.updatePlatformAsset(f.asset.id, { visibility: 'private' }, OWNER)).rejects.toThrow('已发布');
    await expect(f.service.deleteCustomSnapshot(f.snapshot.id, {}, ADMIN)).rejects.toThrow('重新发布或回退为私有');

    // Return template to private -> old published version & destroyed instance no longer block deletion!
    await f.prisma.rangeTemplate.update({ where: { id: 'tpl-1' }, data: { visibility: 'private' } });
    await f.prisma.rangeInstance.create({ data: { name: 'old-inst', status: 'destroyed', runtimeScenarioTemplateSpec: oldVer.scenarioTemplateSpec } });
    mockCloudDelete();
    await expect(f.service.prepareCustomDelete(f.snapshot.id, ADMIN, false)).resolves.toMatchObject({ imageId: f.snapshot.imageId });
    expect(global.fetch).not.toHaveBeenCalled();

    // Current draft referencing image blocks with template-specific remedy & exact admin preflight details, but hides details from ordinary owner
    await f.prisma.rangeTemplateVersion.update({ where: { id: curVer.id }, data: { scenarioTemplateSpec: oldVer.scenarioTemplateSpec, compiledProvisionSpec: oldVer.compiledProvisionSpec, topologyGraph: oldVer.topologyGraph } });
    const adminErr = await f.service.prepareCustomDelete(f.snapshot.id, ADMIN, false).catch((e) => e.getResponse());
    expect(adminErr).toMatchObject({ references: [{ kind: 'template', id: 'tpl-1', name: 'test1-test1', ownerId: OWNER.id, basis: ['current-draft'] }] });

    const cleanup = jest.fn().mockResolvedValue({ removed: true, status: 'deleted' });
    const svcWithPack = new ImageCatalogService(f.prisma, { getAccountContext: jest.fn().mockResolvedValue({ provider: 'alibaba_cloud', accountUid: '1234567890', accountUidResolved: true, defaultRegion: 'cn-hangzhou', accessKeyId: 'ak', accessKeySecret: 'sk' }) } as any, { cleanup } as any, f.adminTx);
    await f.prisma.packedImageArtifact.create({ data: { cloudAccountContextId: 'ctx', cloudAccountUid: '1234567890', regionId: 'cn-hangzhou', ownerUserId: OWNER.id, sourceRangeInstanceId: 'r', sourceHostKey: 'h', sourceInstanceId: 'i', sourceDiskIds: ['d'], imageId: f.snapshot.imageId, sourceSnapshotId: f.snapshot.id, status: 'available' } });
    const ownerErr = await svcWithPack.prepareCustomDelete(f.snapshot.id, OWNER, true).catch((e) => e.getResponse());
    expect(ownerErr).toMatchObject({ message: expect.stringContaining('替换镜像并检测保存') });
    expect(ownerErr).not.toHaveProperty('references');

    // Live instance blocks with instance-specific remedy; clearing draft allows owned cleanup
    await f.prisma.rangeTemplateVersion.update({ where: { id: curVer.id }, data: { scenarioTemplateSpec: curVer.scenarioTemplateSpec, compiledProvisionSpec: curVer.compiledProvisionSpec, topologyGraph: curVer.topologyGraph } });
    const liveInst = await f.prisma.rangeInstance.create({ data: { name: 'running-test', status: 'running', runtimeScenarioTemplateSpec: oldVer.scenarioTemplateSpec } });
    const instErr = await f.service.deleteCustomSnapshot(f.snapshot.id, {}, ADMIN).then(() => '', (e: Error) => e.message);
    expect(instErr).toContain('实例“running-test”');
    expect(instErr).toContain('销毁相关实例');
    await f.prisma.rangeInstance.update({ where: { id: liveInst.id }, data: { status: 'destroyed' } });
    await expect(svcWithPack.deleteCustomSnapshot(f.snapshot.id, { deleteOwnedSnapshots: true }, OWNER)).resolves.toMatchObject({ removed: true, status: 'deleted' });
    expect(cleanup).toHaveBeenCalledWith(f.snapshot.id, OWNER);
  });
});
