import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import {
  appendOperationAuditEventQuery,
  collectPlatformImageAssetQuery,
  createBillingLedgerResourceQuery,
  getPlatformImageAssetByIdQuery,
  getRangeTemplateByIdQuery,
} from '../src/database/admin-queries';
import {
  AdminTransactionsService,
  findVisiblePlatformUserById,
  listBillingLineItemsQuery,
  listPlatformImageAssetsQuery,
  listVisibleCreatorUsernames,
} from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';

const url = process.env.WORKSPACE_TEST_DATABASE_URL;
const a = {
  cloudWorkspaceId: 'workspace-fixture-a',
  provider: 'alibaba_cloud' as const,
  accountUid: '100001',
};
const b = {
  cloudWorkspaceId: 'workspace-fixture-b',
  provider: 'tencent_cloud' as const,
  accountUid: '100001',
};

(url ? describe : describe.skip)('Prisma cloud workspace isolation', () => {
  const prisma = new PrismaService({ datasources: { db: { url } } }),
    adminTx = new AdminTransactionsService(prisma);

  const cleanup = () =>
    runInSystemCloudWorkspaceScope(async () => {
      const where = { cloudWorkspaceId: { in: [a.cloudWorkspaceId, b.cloudWorkspaceId] } };
      await prisma.operationConfirmation.deleteMany({ where });
      await prisma.idempotentOperation.deleteMany({ where });
      await prisma.operationAuditEvent.deleteMany({ where });
      await prisma.platformImageAssetTag.deleteMany({ where });
      await prisma.platformImageTag.deleteMany({ where });
      await prisma.billingLineItem.deleteMany({ where });
      await prisma.billingAnomaly.deleteMany({ where });
      await prisma.billingLedgerResource.deleteMany({ where });
      await prisma.provisionJobStepLog.deleteMany({ where });
      await prisma.rangeInstance.updateMany({ where, data: { lastJobId: null } });
      await prisma.provisionJob.deleteMany({ where });
      await prisma.rangeInstance.deleteMany({ where });
      await prisma.singleInstanceBatch.deleteMany({ where });
      await prisma.rangeTemplate.updateMany({
        where,
        data: { currentDraftVersionId: null, currentPublishedVersionId: null },
      });
      await prisma.rangeTemplateVersion.deleteMany({ where });
      await prisma.rangeTemplate.deleteMany({ where });
      await prisma.platformImageAsset.deleteMany({ where });
      await prisma.imageCatalogItem.deleteMany({ where });
      await prisma.cloudImageSnapshot.deleteMany({ where });
      await prisma.platformUser.deleteMany({ where: { OR: [where, { id: 'workspace-fixture-root' }] } });
      await prisma.cloudWorkspace.deleteMany({
        where: { id: { in: [a.cloudWorkspaceId, b.cloudWorkspaceId] } },
      });
    });

  beforeAll(cleanup);
  beforeEach(async () => {
    await cleanup();
    await runInSystemCloudWorkspaceScope(async () => {
      await prisma.cloudWorkspace.createMany({
        data: [a, b].map(({ cloudWorkspaceId, ...id }) => ({
          id: cloudWorkspaceId,
          ...id,
          displayName: cloudWorkspaceId,
        })),
      });
      await prisma.platformUser.create({
        data: {
          id: 'workspace-fixture-root',
          username: 'fixture-root',
          loginUsername: 'fixture-root',
          passwordHash: 'f',
          role: 'admin',
          isPlatformManager: true,
          cloudWorkspaceId: null,
        },
      });
    });
    await runInCloudWorkspace(a, () =>
      prisma.platformUser.create({
        data: {
          id: 'workspace-fixture-user-a',
          username: 'alice',
          loginUsername: 'alice-a',
          passwordHash: 'f',
          role: 'user',
        },
      }),
    );
    await runInCloudWorkspace(b, () =>
      prisma.platformUser.create({
        data: {
          id: 'workspace-fixture-user-b',
          username: 'alice',
          loginUsername: 'alice-b',
          passwordHash: 'f',
          role: 'user',
        },
      }),
    );
  });
  afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
  });

  it('isolates users, templates, public images/tags, foreign refs, billing/idempotency & production/read-only guards', async () => {
    // 1. Users & mutations
    await runInCloudWorkspace(a, async () => {
      expect((await prisma.platformUser.findMany()).map((r) => r.id)).toEqual(['workspace-fixture-user-a']);
      expect(
        await listVisibleCreatorUsernames(prisma, [
          'workspace-fixture-root',
          'workspace-fixture-user-a',
          'workspace-fixture-user-b',
        ]),
      ).toHaveLength(2);
      expect(await findVisiblePlatformUserById(prisma, 'workspace-fixture-user-b')).toBeNull();
      await expect(
        prisma.platformUser.update({
          where: { id: 'workspace-fixture-user-b' },
          data: { passwordHash: 'x' },
        }),
      ).rejects.toThrow();
      expect(
        await prisma.platformUser.updateMany({
          where: { id: 'workspace-fixture-user-b' },
          data: { status: 'disabled' },
        }),
      ).toEqual({ count: 0 });
    });
    expect(
      await runInCloudWorkspace(b, () => prisma.platformUser.findFirst({ where: { username: 'alice' } })),
    ).toMatchObject({ passwordHash: 'f', status: 'active' });

    // 2. Templates & draft versions
    const mkTpl = () =>
      adminTx.createRangeTemplate({
        name: 'Same',
        slug: 'same-template',
        version: '1',
        modulePathOrRef: './f',
        topologySpec: {
          vpcCidr: '10.0.0.0/16',
          networkZones: [],
          hosts: [],
          publicEntry: { hostKey: '', protocols: [] },
        },
      });
    const [tA, tB] = [await runInCloudWorkspace(a, mkTpl), await runInCloudWorkspace(b, mkTpl)];
    await runInCloudWorkspace(a, async () => {
      expect(await getRangeTemplateByIdQuery(prisma, tB.id)).toBeNull();
      expect(
        await prisma.rangeTemplateVersion.findUnique({ where: { id: tB.currentDraftVersionId! } }),
      ).toBeNull();
      expect(await prisma.rangeTemplate.deleteMany({ where: { id: tB.id } })).toEqual({ count: 0 });
    });

    // 3. Public image collection & tag definitions
    const collect = async (id: typeof a | typeof b) => {
      await adminTx.upsertImageSnapshots({
        provider: id.provider,
        regionId: 'same',
        scope: 'public',
        accountUid: null,
        snapshots: [{ imageId: 'same-pub', sourceImageName: 'f', lastSyncedAt: new Date() }],
      });
      const [snap] = await prisma.cloudImageSnapshot.findMany();
      const img = await collectPlatformImageAssetQuery(prisma, {
        snapshotId: snap.id,
        displayName: 'f',
        ownerUserId: 'workspace-fixture-root',
        visibility: 'platform',
      });
      const tag = await prisma.platformImageTag.create({
        data: { name: 'Linux', normalizedName: 'linux', createdByUserId: 'workspace-fixture-root' },
      });
      await prisma.platformImageAsset.update({
        where: { id: img.id },
        data: { tags: { deleteMany: {}, create: [{ tagId: tag.id }] } },
      });
      return { img, tag };
    };
    const [iA, iB] = [
      await runInCloudWorkspace(a, () => collect(a)),
      await runInCloudWorkspace(b, () => collect(b)),
    ];
    await runInCloudWorkspace(a, async () => {
      expect((await listPlatformImageAssetsQuery(prisma, {})).map((r) => r.id)).toEqual([iA.img.id]);
      expect(await getPlatformImageAssetByIdQuery(prisma, iB.img.id)).toBeNull();
      await expect(
        prisma.platformImageAsset.update({
          where: { id: iA.img.id },
          data: { tags: { deleteMany: {}, create: [{ tagId: iB.tag.id }] } },
        }),
      ).rejects.toThrow();
      expect((await prisma.platformImageTag.deleteMany({ where: { id: iB.tag.id } })).count).toBe(0);
    });

    // 4. Foreign refs/upserts, billing/idempotency & production fail-closed / legacy read-only
    const foreign = await runInCloudWorkspace(b, () => adminTx.createRangeInstance({ name: 'other' }));
    await runInCloudWorkspace(a, async () => {
      await expect(
        adminTx.createRangeInstance({ name: 'x', ownerUserId: 'workspace-fixture-user-b' }),
      ).rejects.toThrow();
      await expect(
        prisma.rangeInstance.upsert({
          where: { id: foreign.id },
          create: { id: foreign.id, name: 'h' },
          update: { status: 'destroyed' },
        }),
      ).rejects.toThrow();
      await prisma.$transaction(async (tx) => {
        expect(await tx.platformUser.count()).toBe(1);
      });
    });
    const mkBill = async (id: typeof a | typeof b) => {
      const l = await createBillingLedgerResourceQuery(prisma, {
        cloudProvider: id.provider,
        cloudAccountUid: id.accountUid,
        regionId: 'same',
        cloudResourceId: 'same-r',
        cloudResourceType: 'ecs',
        billingScope: 'platform',
        billingStartAt: new Date(),
      });
      await adminTx.replaceBillingDay({
        cloudProvider: id.provider,
        cloudAccountUid: id.accountUid,
        billingDate: '2026-10-09',
        anomalies: [],
        lineItems: [
          {
            cloudProvider: id.provider,
            cloudAccountUid: id.accountUid,
            syncBatchId: 's',
            sourceFingerprint: 'fp',
            billCycle: '2026-10',
            billingDate: '2026-10-09',
            productCode: 'ecs',
            billItem: 'CPU',
            cloudResourceId: l.cloudResourceId,
            cloudResourceType: 'ecs',
            pretaxAmount: 1,
            currency: 'CNY',
            billingScope: 'platform',
            matchedLedgerId: l.id,
          },
        ],
      });
      return prisma.idempotentOperation.create({
        data: {
          actorUserId: 'workspace-fixture-root',
          toolName: 'launch',
          idempotencyKey: 'k',
          argumentsHash: 'h',
          operationId: `op-${id.cloudWorkspaceId}`,
        },
      });
    };
    await runInCloudWorkspace(a, () => mkBill(a));
    await runInCloudWorkspace(b, () => mkBill(b));
    await runInCloudWorkspace(a, () =>
      adminTx.replaceBillingDay({
        cloudAccountUid: a.accountUid,
        billingDate: '2026-10-09',
        lineItems: [],
        anomalies: [],
      }),
    );
    expect(await runInCloudWorkspace(b, () => listBillingLineItemsQuery(prisma))).toHaveLength(1);
    expect(
      await runInCloudWorkspace(a, () =>
        prisma.idempotentOperation.findUnique({ where: { operationId: `op-${b.cloudWorkspaceId}` } }),
      ),
    ).toBeNull();

    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await expect(prisma.rangeInstance.findMany()).rejects.toThrow('scope is required');
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
    await runInCloudWorkspace(
      { cloudWorkspaceId: 'legacy-unbound', provider: 'alibaba_cloud', accountUid: null, isReadOnly: true },
      async () => {
        await expect(adminTx.createRangeInstance({ name: 'no' })).rejects.toThrow('read-only');
        const aud = await appendOperationAuditEventQuery(prisma, {
          operationId: 'leg-a',
          requestId: 'r',
          actorUserId: 'workspace-fixture-root',
          source: 'web',
          toolName: 'lookup',
          phase: 'requested',
        });
        await runInSystemCloudWorkspaceScope(() =>
          prisma.operationAuditEvent.delete({ where: { id: aud.id } }),
        );
      },
    );
  });
});
