import { randomUUID } from 'node:crypto';
import { collectPlatformImageAssetQuery } from '../src/database/admin-queries';
import {
  AdminTransactionsService,
  listPlatformImageAssetsQuery,
} from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/cyber_range?schema=public';

describe('PrismaAdminRepository multi-user postgres integration', () => {
  let prisma: PrismaService, adminTx: AdminTransactionsService;
  let userIds: string[] = [],
    snapIds: string[] = [],
    assetIds: string[] = [];

  beforeAll(async () => {
    process.env.DATABASE_URL = DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    adminTx = new AdminTransactionsService(prisma);
  });
  afterEach(async () => {
    if (assetIds.length) {
      await prisma.platformImageAsset.deleteMany({ where: { id: { in: assetIds } } });
      assetIds = [];
    }
    if (snapIds.length) {
      await prisma.cloudImageSnapshot.deleteMany({ where: { id: { in: snapIds } } });
      snapIds = [];
    }
    if (userIds.length) {
      await prisma.platformUser.deleteMany({ where: { id: { in: userIds } } });
      userIds = [];
    }
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('recovers abandoned claims without stealing a live heartbeat or accepting an old owner', async () => {
    const inst = await adminTx.createRangeInstance({ name: `hb-${randomUUID()}`, status: 'creating' });
    try {
      const job = await prisma.provisionJob.create({
        data: { rangeInstanceId: inst.id, jobType: 'create', triggeredBy: 'admin' },
      });
      const claimedAt = new Date(Date.now() - 10 * 60_000),
        hbAt = new Date();
      await adminTx.claimProvisionJob(job.id, claimedAt);
      await expect(adminTx.heartbeatProvisionJob(job.id, claimedAt, hbAt)).resolves.toBe(true);
      await adminTx.requeueInterruptedProvisionJobs(new Date(hbAt.getTime() - 5 * 60_000));
      expect((await prisma.provisionJob.findUnique({ where: { id: job.id } }))?.status).toBe('running');

      await adminTx.heartbeatProvisionJob(job.id, claimedAt, new Date(hbAt.getTime() - 6 * 60_000));
      await adminTx.requeueInterruptedProvisionJobs(new Date(hbAt.getTime() - 5 * 60_000));
      expect(await prisma.provisionJob.findUnique({ where: { id: job.id } })).toMatchObject({
        status: 'pending',
        retryCount: 1,
      });
      await adminTx.claimProvisionJob(job.id, hbAt);
      await expect(adminTx.heartbeatProvisionJob(job.id, claimedAt, new Date())).resolves.toBe(false);
      await expect(adminTx.heartbeatProvisionJob(job.id, hbAt, new Date())).resolves.toBe(true);
    } finally {
      await prisma.rangeInstance.delete({ where: { id: inst.id } });
    }
  });

  it('persists users and image asset ownership/visibility through the real prisma repository', async () => {
    const suf = randomUUID();
    const owner = await prisma.platformUser.create({
      data: {
        id: `repo-owner-${suf}`,
        username: `repo-owner-${suf}`,
        loginUsername: `repo-owner-${suf}`,
        passwordHash: `h-${suf}`,
        role: 'user',
        status: 'active',
      },
    });
    userIds.push(owner.id);
    await adminTx.upsertImageSnapshots({
      provider: 'alibaba_cloud',
      accountUid: `repo-acc-${suf}`,
      regionId: 'cn-hangzhou',
      scope: 'custom',
      snapshots: [
        {
          imageId: `repo-priv-${suf}`,
          sourceImageName: 'priv',
          lastSyncedAt: new Date('2026-07-10T00:00:00Z'),
          isAvailable: true,
        },
        {
          imageId: `repo-plat-${suf}`,
          sourceImageName: 'plat',
          lastSyncedAt: new Date('2026-07-10T00:00:01Z'),
          isAvailable: true,
        },
      ],
    });
    const snaps = await prisma.cloudImageSnapshot.findMany({
      where: {
        provider: 'alibaba_cloud',
        accountUid: `repo-acc-${suf}`,
        regionId: 'cn-hangzhou',
        scope: 'custom',
      },
    });
    const privS = snaps.find((s) => s.imageId === `repo-priv-${suf}`)!,
      platS = snaps.find((s) => s.imageId === `repo-plat-${suf}`)!;
    snapIds.push(privS.id, platS.id);
    const privA = await collectPlatformImageAssetQuery(prisma, {
      snapshotId: privS.id,
      displayName: 'priv',
      ownerUserId: owner.id,
      visibility: 'private',
    });
    const platA = await collectPlatformImageAssetQuery(prisma, {
      snapshotId: platS.id,
      displayName: 'plat',
      visibility: 'platform',
    });
    assetIds.push(privA.id, platA.id);
    expect(privA).toMatchObject({ ownerUserId: owner.id, visibility: 'private' });
    expect(platA).toMatchObject({ ownerUserId: null, visibility: 'platform' });
    expect(
      (await listPlatformImageAssetsQuery(prisma, { ownerUserId: owner.id })).map((i) => i.id),
    ).toContain(privA.id);
    expect(
      (await listPlatformImageAssetsQuery(prisma, { visibility: 'platform' })).map((i) => i.id),
    ).toContain(platA.id);
  });
});
