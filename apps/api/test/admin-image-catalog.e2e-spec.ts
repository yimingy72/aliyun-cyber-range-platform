import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { SystemConfigService } from '../src/admin/system-config.service';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap/configure-app';
import { collectPlatformImageAssetQuery } from '../src/database/admin-queries';
import { AdminTransactionsService } from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { createPrismaStub } from './support/prisma-stub';
import { loginAsStubUser, overrideTestOidc } from './support/test-oidc';

function jsonRes(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

describe('Admin image catalog APIs', () => {
  const originalFetch = global.fetch;
  let app: INestApplication;
  let stub: ReturnType<typeof createPrismaStub>;
  let prisma: PrismaService;
  let adminToken: string;
  let aliceToken: string;
  let bobToken: string;

  beforeEach(async () => {
    process.env.ADMIN_USERNAME = 'admin';
    process.env.ADMIN_PASSWORD = 'change-me';
    process.env.ADMIN_TOKEN = 'dev-admin-token';

    let customDeleted = false;
    global.fetch = jest.fn().mockImplementation(async (input) => {
      const params = new URL(String(input)).searchParams;
      if (params.get('Action') === 'DescribeRegions') {
        return jsonRes({ RequestId: 'r-reg', Regions: { Region: [{ RegionId: 'cn-hangzhou', LocalName: 'cn-hangzhou' }] } });
      }
      if (params.get('Action') === 'DeleteImage') {
        customDeleted = true;
        return jsonRes({ RequestId: 'r-del' });
      }
      if (params.get('Action') === 'DescribeImages') {
        const imageId = params.get('ImageId');
        if (customDeleted && imageId === 'm-alice-1') return jsonRes({ TotalCount: 0, PageNumber: 1, PageSize: 100, Images: { Image: [] } });
        return jsonRes({ TotalCount: 1, PageNumber: 1, PageSize: 100, Images: { Image: [{ ImageId: imageId ?? 'm-custom-sync', ImageName: 'Synced Custom', Status: 'Available', Progress: '100%' }] } });
      }
      return jsonRes({ RequestId: 'ok' });
    });

    stub = createPrismaStub();
    prisma = stub.prisma;
    await prisma.platformUser.create({ data: { id: 'admin', username: 'admin', loginUsername: 'admin', passwordHash: 'u', role: 'admin', status: 'active' } });
    await prisma.platformUser.create({ data: { id: 'alice-id', username: 'alice', loginUsername: 'alice', passwordHash: 'u', role: 'user', status: 'active' } });
    await prisma.platformUser.create({ data: { id: 'bob-id', username: 'bob', loginUsername: 'bob', passwordHash: 'u', role: 'user', status: 'active' } });

    const moduleRef = await overrideTestOidc(Test.createTestingModule({ imports: [AppModule] }), prisma)
      .overrideProvider(PrismaService).useValue(prisma)
      .overrideProvider(AdminTransactionsService).useValue(stub.adminTx)
      .overrideProvider(SystemConfigService).useValue({
        getSelectedAccountContext: jest.fn().mockResolvedValue({
          provider: 'alibaba_cloud', accountUid: '1234567890', accountUidResolved: true, defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h',
          accessKeyId: 'ak', accessKeySecret: 'sk', imageImportBucket: '', cloudAccountContextId: 'ctx-1',
        }),
        getAccountContext: jest.fn().mockResolvedValue({
          provider: 'alibaba_cloud', accountUid: '1234567890', accountUidResolved: true, defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h',
          accessKeyId: 'ak', accessKeySecret: 'sk', imageImportBucket: '', cloudAccountContextId: 'ctx-1',
        }),
        prepareImageRegion: jest.fn().mockResolvedValue(undefined),
      })
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    adminToken = await loginAsStubUser(prisma, 'admin');
    aliceToken = await loginAsStubUser(prisma, 'alice');
    bobToken = await loginAsStubUser(prisma, 'bob');
  });

  afterEach(async () => {
    if (app) await app.close();
    global.fetch = originalFetch;
  });

  async function seedSnapshot(imageId: string, opts: { scope?: 'public' | 'custom'; regionId?: string; accountUid?: string; status?: string; isAvailable?: boolean } = {}) {
    await stub.adminTx.upsertImageSnapshots({
      provider: 'alibaba_cloud', accountUid: opts.accountUid ?? '1234567890', regionId: opts.regionId ?? 'cn-hangzhou', scope: opts.scope ?? 'custom',
      snapshots: [{ imageId, sourceImageName: `Img ${imageId}`, status: opts.status ?? 'Available', isAvailable: opts.isAvailable ?? true, lastSyncedAt: new Date() }],
    });
    return (await prisma.cloudImageSnapshot.findMany({ where: { imageId, regionId: opts.regionId ?? 'cn-hangzhou' } }))[0]!;
  }

  it('distinguishes view=platform vs view=mine (including exporting private assets), enforces tag RBAC, and serves cached catalog scopes & custom sync', async () => {
    const platSnap = await seedSnapshot('m-plat-1');
    const privSnap = await seedSnapshot('m-priv-1', { status: 'Creating', isAvailable: false });
    const platAsset = await collectPlatformImageAssetQuery(prisma, { snapshotId: platSnap.id, displayName: 'Ubuntu Platform', visibility: 'platform' });
    const privAsset = await collectPlatformImageAssetQuery(prisma, { snapshotId: privSnap.id, displayName: 'Alice Exporting', ownerUserId: 'alice-id', visibility: 'private' });

    const platRes = await request(app.getHttpServer()).get('/admin/platform-images?view=platform').set('authorization', `Bearer ${aliceToken}`).expect(200);
    expect(platRes.body.items).toEqual([expect.objectContaining({ id: platAsset.id, accountScopeKey: '1234567890', visibility: 'platform' })]);

    const mineRes = await request(app.getHttpServer()).get('/admin/platform-images?view=mine').set('authorization', `Bearer ${aliceToken}`).expect(200);
    expect(mineRes.body.items).toEqual([expect.objectContaining({ id: privAsset.id, visibility: 'private', sourceSnapshotAvailable: false })]);

    // Tags: only admin can create tags; owner or admin can assign existing tags; non-owner blocked
    await request(app.getHttpServer()).post('/admin/platform-image-tags').set('authorization', `Bearer ${aliceToken}`).send({ name: 'web' }).expect(403);
    const tagRes = await request(app.getHttpServer()).post('/admin/platform-image-tags').set('authorization', `Bearer ${adminToken}`).send({ name: 'web' }).expect(201);
    await request(app.getHttpServer()).put(`/admin/platform-images/${privAsset.id}/tags`).set('authorization', `Bearer ${aliceToken}`).send({ tagIds: [tagRes.body.id] }).expect(200);
    await request(app.getHttpServer()).put(`/admin/platform-images/${privAsset.id}/tags`).set('authorization', `Bearer ${bobToken}`).send({ tagIds: [tagRes.body.id] }).expect(404);

    // Cached scope read does NOT call cloud; POST custom/sync calls DescribeImages
    (global.fetch as jest.Mock).mockClear();
    await request(app.getHttpServer()).get('/admin/image-catalog/custom').set('authorization', `Bearer ${adminToken}`).expect(200);
    expect(global.fetch).not.toHaveBeenCalled();

    const syncRes = await request(app.getHttpServer()).post('/admin/image-catalog/custom/sync').set('authorization', `Bearer ${adminToken}`).expect(201);
    expect(syncRes.body.snapshots.some((s: any) => s.imageId === 'm-custom-sync')).toBe(true);
  });

  it('enforces collect/rename/publish/unpublish/remove RBAC, scope boundaries, and blocks deleting cloud images referenced by live instances', async () => {
    const unownedSnap = await seedSnapshot('m-unowned-1');
    const foreignSnap = await seedSnapshot('m-foreign-1', { accountUid: '9999999999' });
    const aliceSnap = await seedSnapshot('m-alice-1');
    const liveSnap = await seedSnapshot('m-live-1');

    // Non-admin cannot collect; out-of-scope snapshot rejected
    await request(app.getHttpServer()).post('/admin/platform-images').set('authorization', `Bearer ${aliceToken}`).send({ snapshotId: unownedSnap.id, displayName: 'X' }).expect(403);
    await request(app.getHttpServer()).post('/admin/platform-images').set('authorization', `Bearer ${adminToken}`).send({ snapshotId: foreignSnap.id, displayName: 'Foreign' }).expect(404);

    // Collect, rename, remove unowned platform asset
    const collected = await request(app.getHttpServer()).post('/admin/platform-images').set('authorization', `Bearer ${adminToken}`).send({ snapshotId: unownedSnap.id, displayName: 'Unowned Base' }).expect(201);
    await request(app.getHttpServer()).patch(`/admin/platform-images/${collected.body.id}`).set('authorization', `Bearer ${adminToken}`).send({ displayName: 'Renamed Base' }).expect(200);
    await request(app.getHttpServer()).delete(`/admin/platform-images/${collected.body.id}`).set('authorization', `Bearer ${adminToken}`).expect(204);

    // Owner publish/unpublish vs non-owner 403/404
    const aliceAsset = await collectPlatformImageAssetQuery(prisma, { snapshotId: aliceSnap.id, displayName: 'Alice Custom', ownerUserId: 'alice-id', visibility: 'private' });
    await request(app.getHttpServer()).post(`/admin/platform-images/${aliceAsset.id}/publish`).set('authorization', `Bearer ${bobToken}`).expect(404);
    const pub = await request(app.getHttpServer()).post(`/admin/platform-images/${aliceAsset.id}/publish`).set('authorization', `Bearer ${aliceToken}`).expect(200);
    expect(pub.body.visibility).toBe('platform');
    await request(app.getHttpServer()).post(`/admin/platform-images/${aliceAsset.id}/unpublish`).set('authorization', `Bearer ${bobToken}`).expect(404);
    const unpub = await request(app.getHttpServer()).post(`/admin/platform-images/${aliceAsset.id}/unpublish`).set('authorization', `Bearer ${aliceToken}`).expect(200);
    expect(unpub.body.visibility).toBe('private');

    // Legacy directory removal rejects owned custom image; non-owner blocked from cloud delete; owner cloud delete removes asset
    await request(app.getHttpServer()).delete(`/admin/platform-images/${aliceAsset.id}`).set('authorization', `Bearer ${aliceToken}`).expect(403);
    await request(app.getHttpServer()).delete(`/admin/image-catalog/custom/${aliceSnap.id}`).set('authorization', `Bearer ${bobToken}`).expect(403);
    await request(app.getHttpServer()).delete(`/admin/image-catalog/custom/${aliceSnap.id}`).set('authorization', `Bearer ${adminToken}`).expect(200);
    expect(await prisma.platformImageAsset.findUnique({ where: { id: aliceAsset.id } })).toBeNull();

    // Cloud image referenced by a live instance cannot be deleted (409)
    const liveAsset = await collectPlatformImageAssetQuery(prisma, { snapshotId: liveSnap.id, displayName: 'In Use', ownerUserId: 'admin', visibility: 'private' });
    await prisma.rangeInstance.create({ data: { name: 'live-ref', instanceMode: 'single', status: 'running', singleInstanceConfig: { platformImageAssetId: liveAsset.id, imageId: 'm-live-1' } } });
    await request(app.getHttpServer()).delete(`/admin/image-catalog/custom/${liveSnap.id}`).set('authorization', `Bearer ${adminToken}`).expect(400);
  });
});
