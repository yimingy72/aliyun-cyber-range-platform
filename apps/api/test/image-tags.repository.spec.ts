import { PrismaService } from '../src/database/prisma.service';
import { PrismaAdminRepository } from '../src/database/prisma-admin.repository';
import { ImageCatalogService } from '../src/admin/image-catalog.service';
import { SystemConfigService } from '../src/admin/system-config.service';
const url = process.env.IMAGE_TAG_TEST_DATABASE_URL;
if (url && (new URL(url).hostname !== 'image-tags-test-postgres' || new URL(url).pathname !== '/image_tags_test')) throw new Error('Tag DB tests require isolated image_tags_test');
const describeDb = url ? describe : describe.skip;
const admin = { id: 'image-tags-admin', username: 'image-tags-admin', role: 'admin' as const };
const owner = { id: 'image-tags-owner', username: 'image-tags-owner', role: 'user' as const };

describeDb('Image tag existing capabilities in isolated PostgreSQL', () => {
  let prisma: PrismaService, repository: PrismaAdminRepository, service: ImageCatalogService;
  beforeAll(async () => {
    prisma = new PrismaService({ datasources: { db: { url } } }); await prisma.$connect(); repository = new PrismaAdminRepository(prisma);
    service = new ImageCatalogService(repository, { getAccountContext: async () => ({ provider: 'alibaba_cloud', accountUid: '100001', defaultRegion: 'cn-hangzhou' }) } as unknown as SystemConfigService);
  });
  afterAll(async () => { await prisma?.$disconnect(); });
  beforeEach(async () => {
    await prisma.platformImageAsset.deleteMany(); await prisma.cloudImageSnapshot.deleteMany(); await prisma.platformImageTag.deleteMany();
    await prisma.platformUser.deleteMany({ where: { id: { in: [admin.id, owner.id] } } });
    for (const user of [admin, owner]) await repository.createPlatformUser({ ...user, passwordHash: 'mock' });
  });
  it('creates dictionary definitions, normalizes duplicates, and rejects simultaneous duplicate inserts', async () => {
    const tag = await service.createPlatformImageTag({ name: '  Ｗｅｂ  ' }, admin);
    expect(tag.name).toBe('Ｗｅｂ');
    await expect(service.createPlatformImageTag({ name: 'WEB' }, admin)).rejects.toThrow('已存在');
    await expect(service.createPlatformImageTag({ name: 'User tag' }, owner)).rejects.toThrow('Admin');
    const results = await Promise.allSettled(['Service', 'SERVICE'].map(name => service.createPlatformImageTag({ name }, admin)));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect((await repository.listPlatformImageTags()).map(t => t.normalizedName).sort()).toEqual(['service', 'web']);
  });
  it('lets owners tag private images and administrators clear platform image tags while keeping definitions', async () => {
    const tag = await service.createPlatformImageTag({ name: 'Web' }, admin);
    await repository.upsertImageSnapshots({ provider: 'alibaba_cloud', accountUid: '100001', regionId: 'cn-hangzhou', scope: 'custom', snapshots: [{ imageId: 'm-tagged', sourceImageName: 'tagged', status: 'Available', isAvailable: true, lastSyncedAt: new Date() }] });
    const source = (await repository.listImageSnapshots({ imageId: 'm-tagged' }))[0];
    const asset = await repository.collectPlatformImageAsset({ snapshotId: source.id, displayName: 'private', ownerUserId: owner.id, visibility: 'private' });
    const otherUser = { ...owner, id: 'other-user' };

    await service.setPlatformAssetTags(asset.id, { tagIds: [tag.id] }, owner);
    await expect(service.setPlatformAssetTags(asset.id, { tagIds: [] }, otherUser)).rejects.toThrow('not found');
    await expect(service.setPlatformAssetTags(asset.id, { tagIds: [] }, admin)).rejects.toThrow('not found');
    await expect(service.setPlatformAssetTags(asset.id, { tagIds: ['missing'] }, owner)).rejects.toThrow('不存在');
    expect((await repository.getPlatformImageAssetById(asset.id))!.tags.map(t => t.id)).toEqual([tag.id]);

    await repository.updatePlatformImageAsset(asset.id, { displayName: asset.displayName, visibility: 'platform' });
    await expect(service.setPlatformAssetTags(asset.id, { tagIds: [] }, otherUser)).rejects.toThrow('not found');
    await service.setPlatformAssetTags(asset.id, { tagIds: [] }, admin);
    expect((await repository.getPlatformImageAssetById(asset.id))!.tags).toEqual([]);
    expect(await repository.listPlatformImageTags()).toHaveLength(1);
  });
  it('atomically cascades tag deletion, preserving assets and surviving concurrent association writes', async () => {
    const removedTag = await service.createPlatformImageTag({ name: 'Remove' }, admin);
    const keepTag = await service.createPlatformImageTag({ name: 'Keep' }, admin);
    await repository.upsertImageSnapshots({ provider: 'alibaba_cloud', accountUid: '100001', regionId: 'cn-hangzhou', scope: 'custom', snapshots: ['m-delete-tag', 'm-delete-tag-other'].map(imageId => ({ imageId, sourceImageName: 'tagged', status: 'Available', isAvailable: true, lastSyncedAt: new Date() })) });
    const [source] = await repository.listImageSnapshots({ imageId: 'm-delete-tag' });
    const asset = await repository.collectPlatformImageAsset({ snapshotId: source.id, displayName: 'private', ownerUserId: owner.id, visibility: 'private' });
    await service.setPlatformAssetTags(asset.id, { tagIds: [keepTag.id, removedTag.id] }, owner);
    const [otherSource] = await repository.listImageSnapshots({ imageId: 'm-delete-tag-other' });
    const otherAsset = await repository.collectPlatformImageAsset({ snapshotId: otherSource.id, displayName: 'platform', ownerUserId: admin.id, visibility: 'platform' });
    await service.setPlatformAssetTags(otherAsset.id, { tagIds: [keepTag.id, removedTag.id] }, admin);
    const results = await Promise.allSettled([
      service.setPlatformAssetTags(asset.id, { tagIds: [keepTag.id, removedTag.id] }, owner),
      service.deletePlatformImageTag(removedTag.id, admin),
    ]);
    expect(results[1].status).toBe('fulfilled');
    expect((await repository.getPlatformImageAssetById(asset.id))!.tags.map(tag => tag.id)).toEqual([keepTag.id]);
    expect(await prisma.platformImageAssetTag.count({ where: { tagId: removedTag.id } })).toBe(0);
    expect((await repository.getPlatformImageAssetById(otherAsset.id))!.tags.map(tag => tag.id)).toEqual([keepTag.id]);
    expect(await repository.listImageSnapshots({ imageId: 'm-delete-tag' })).toHaveLength(1);
    await expect(service.setPlatformAssetTags(asset.id, { tagIds: [removedTag.id] }, owner)).rejects.toThrow('不存在');
    await expect(service.createPlatformImageTag({ name: 'Remove' }, admin)).resolves.toMatchObject({ name: 'Remove' });
  });

});
