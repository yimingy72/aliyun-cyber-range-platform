import { PrismaService } from '../src/database/prisma.service';
import {
  AdminTransactionsService,
  findVisiblePlatformUserById,
  listBillingLineItemsQuery,
  listPlatformImageAssetsQuery,
  listVisibleCreatorUsernames,
} from '../src/database/admin-transactions.service';
import {
  appendOperationAuditEventQuery,
  collectPlatformImageAssetQuery,
  createBillingLedgerResourceQuery,
  getPlatformImageAssetByIdQuery,
  getRangeTemplateByIdQuery,
} from '../src/database/admin-queries';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';

const url = process.env.WORKSPACE_TEST_DATABASE_URL;
const databaseDescribe = url ? describe : describe.skip;
const a = { cloudWorkspaceId: 'workspace-fixture-a', provider: 'alibaba_cloud' as const, accountUid: '100001' };
const b = { cloudWorkspaceId: 'workspace-fixture-b', provider: 'tencent_cloud' as const, accountUid: '100001' };

databaseDescribe('Prisma cloud workspace isolation', () => {
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const adminTx = new AdminTransactionsService(prisma);

  async function cleanup() {
    await runInSystemCloudWorkspaceScope(async () => {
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
      await prisma.rangeTemplate.updateMany({ where, data: { currentDraftVersionId: null, currentPublishedVersionId: null } });
      await prisma.rangeTemplateVersion.deleteMany({ where });
      await prisma.rangeTemplate.deleteMany({ where });
      await prisma.platformImageAsset.deleteMany({ where });
      await prisma.imageCatalogItem.deleteMany({ where });
      await prisma.cloudImageSnapshot.deleteMany({ where });
      await prisma.platformUser.deleteMany({ where: { OR: [where, { id: 'workspace-fixture-root' }] } });
      await prisma.cloudWorkspace.deleteMany({ where: { id: { in: [a.cloudWorkspaceId, b.cloudWorkspaceId] } } });
    });
  }

  beforeAll(async () => { await cleanup(); });
  beforeEach(async () => {
    await cleanup();
    await runInSystemCloudWorkspaceScope(async () => {
      await prisma.cloudWorkspace.createMany({ data: [a, b].map(({ cloudWorkspaceId, ...identity }) => ({ id: cloudWorkspaceId, ...identity, displayName: cloudWorkspaceId })) });
      await prisma.platformUser.create({ data: { id: 'workspace-fixture-root', username: 'fixture-root', loginUsername: 'fixture-root', passwordHash: 'fixture-only', role: 'admin', isPlatformManager: true, cloudWorkspaceId: null } });
    });
    await runInCloudWorkspace(a, () => prisma.platformUser.create({ data: { id: 'workspace-fixture-user-a', username: 'alice', loginUsername: 'alice-a', passwordHash: 'fixture-only', role: 'user' } }));
    await runInCloudWorkspace(b, () => prisma.platformUser.create({ data: { id: 'workspace-fixture-user-b', username: 'alice', loginUsername: 'alice-b', passwordHash: 'fixture-only', role: 'user' } }));
  });
  afterAll(async () => { await cleanup(); await prisma.$disconnect(); });

  it('isolates user list, username, ID, mutations and passwords', async () => {
    await runInCloudWorkspace(a, async () => {
      expect((await prisma.platformUser.findMany()).map(row => row.id)).toEqual(['workspace-fixture-user-a']);
      expect(await listVisibleCreatorUsernames(prisma, ['workspace-fixture-root', 'workspace-fixture-user-a', 'workspace-fixture-user-b'])).toEqual(
        expect.arrayContaining([
          { id: 'workspace-fixture-root', username: 'fixture-root' },
          { id: 'workspace-fixture-user-a', username: 'alice' },
        ]),
      );
      expect(await listVisibleCreatorUsernames(prisma, ['workspace-fixture-root', 'workspace-fixture-user-a', 'workspace-fixture-user-b'])).toHaveLength(2);
      expect(await prisma.platformUser.findFirst({ where: { username: 'alice' } })).toMatchObject({ id: 'workspace-fixture-user-a', loginUsername: 'alice-a' });
      expect(await findVisiblePlatformUserById(prisma, 'workspace-fixture-user-b')).toBeNull();
      expect(await findVisiblePlatformUserById(prisma, 'workspace-fixture-root')).toMatchObject({ isPlatformManager: true, cloudWorkspaceId: null });
      await expect(prisma.platformUser.update({ where: { id: 'workspace-fixture-user-b' }, data: { passwordHash: 'wrong-workspace' } })).rejects.toThrow();
      expect(await prisma.platformUser.updateMany({ where: { id: 'workspace-fixture-user-b' }, data: { status: 'disabled' } })).toEqual({ count: 0 });
    });
    expect(await runInCloudWorkspace(b, () => prisma.platformUser.findFirst({ where: { username: 'alice' } }))).toMatchObject({ passwordHash: 'fixture-only', status: 'active' });
  });

  it('isolates same-name templates, draft versions, nested reads, ID updates and deletes', async () => {
    const create = () => adminTx.createRangeTemplate({ name: 'Same template', slug: 'same-template', version: '1', modulePathOrRef: './fixture', topologySpec: { vpcCidr: '10.0.0.0/16', networkZones: [], hosts: [], publicEntry: { hostKey: '', protocols: [] } } });
    const first = await runInCloudWorkspace(a, create);
    const second = await runInCloudWorkspace(b, create);
    expect(first.id).not.toBe(second.id);
    await runInCloudWorkspace(a, async () => {
      expect((await prisma.rangeTemplate.findMany()).map(row => row.id)).toEqual([first.id]);
      expect((await getRangeTemplateByIdQuery(prisma, first.id))?.versions).toHaveLength(1);
      expect(await prisma.rangeTemplateVersion.findUnique({ where: { id: second.currentDraftVersionId! } })).toBeNull();
      expect(await getRangeTemplateByIdQuery(prisma, second.id)).toBeNull();
      expect(await prisma.rangeTemplate.deleteMany({ where: { id: second.id } })).toEqual({ count: 0 });
    });
    expect(await runInCloudWorkspace(b, () => getRangeTemplateByIdQuery(prisma, second.id))).toMatchObject({ cloudProvider: 'tencent_cloud' });
  });

  it('scopes public image collection and tag definitions even when physical IDs are identical', async () => {
    const collect = async (identity: typeof a | typeof b) => {
      await adminTx.upsertImageSnapshots({ provider: identity.provider, regionId: 'same-region', scope: 'public', accountUid: null, snapshots: [{ imageId: 'same-public-image', sourceImageName: 'fixture', lastSyncedAt: new Date() }] });
      const [snapshot] = await prisma.cloudImageSnapshot.findMany();
      const image = await collectPlatformImageAssetQuery(prisma, { snapshotId: snapshot.id, displayName: 'fixture', ownerUserId: 'workspace-fixture-root', visibility: 'platform' });
      const tag = await prisma.platformImageTag.create({ data: { name: 'Linux', normalizedName: 'linux', createdByUserId: 'workspace-fixture-root' } });
      await prisma.platformImageAsset.update({ where: { id: image.id }, data: { tags: { deleteMany: {}, create: [{ tagId: tag.id }] } } });
      return { image, tag };
    };
    const first = await runInCloudWorkspace(a, () => collect(a));
    const second = await runInCloudWorkspace(b, () => collect(b));
    expect(first.image.id).not.toBe(second.image.id);
    await runInCloudWorkspace(a, async () => {
      expect((await listPlatformImageAssetsQuery(prisma, {})).map(row => row.id)).toEqual([first.image.id]);
      expect((await getPlatformImageAssetByIdQuery(prisma, first.image.id))?.tags.map(tag => tag.id)).toEqual([first.tag.id]);
      expect(await getPlatformImageAssetByIdQuery(prisma, second.image.id)).toBeNull();
      await expect(prisma.platformImageAsset.update({ where: { id: first.image.id }, data: { tags: { deleteMany: {}, create: [{ tagId: second.tag.id }] } } })).rejects.toThrow();
      expect((await getPlatformImageAssetByIdQuery(prisma, first.image.id))?.tags.map(tag => tag.id)).toEqual([first.tag.id]);
      expect((await prisma.platformImageTag.deleteMany({ where: { id: second.tag.id } })).count).toBe(0);
      expect((await prisma.platformImageTag.deleteMany({ where: { id: first.tag.id } })).count).toBe(1);
      expect((await getPlatformImageAssetByIdQuery(prisma, first.image.id))?.tags).toEqual([]);
    });
    expect((await runInCloudWorkspace(b, () => getPlatformImageAssetByIdQuery(prisma, second.image.id)))?.tags.map(tag => tag.id)).toEqual([second.tag.id]);
    expect(await runInCloudWorkspace(b, () => prisma.platformImageTag.findMany())).toHaveLength(1);
  });

  it('rejects direct foreign workspace references and upsert attempts instead of mutating another account', async () => {
    const foreign = await runInCloudWorkspace(b, () => adminTx.createRangeInstance({ name: 'other-account' }));
    await runInCloudWorkspace(a, async () => {
      await expect(adminTx.createRangeInstance({ name: 'wrong-owner', ownerUserId: 'workspace-fixture-user-b' })).rejects.toThrow();
      await expect(prisma.rangeInstance.upsert({ where: { id: foreign.id }, create: { id: foreign.id, name: 'hijack' }, update: { status: 'destroyed' } })).rejects.toThrow();
      expect(await prisma.rangeInstance.deleteMany({ where: { id: foreign.id } })).toEqual({ count: 0 });
    });
    expect(await runInCloudWorkspace(b, () => prisma.rangeInstance.findUnique({ where: { id: foreign.id } }))).toMatchObject({ name: 'other-account', status: 'draft' });
  });

  it('keeps bills and idempotency separate while transactions retain the selected workspace', async () => {
    const make = async (identity: typeof a | typeof b) => {
      const ledger = await createBillingLedgerResourceQuery(prisma, { cloudProvider: identity.provider, cloudAccountUid: identity.accountUid, regionId: 'same-region', cloudResourceId: 'same-resource-id', cloudResourceType: 'ecs', billingScope: 'platform', billingStartAt: new Date() });
      await adminTx.replaceBillingDay({ cloudProvider: identity.provider, cloudAccountUid: identity.accountUid, billingDate: '2026-10-09', anomalies: [], lineItems: [{ cloudProvider: identity.provider, cloudAccountUid: identity.accountUid, syncBatchId: 'same-sync', sourceFingerprint: 'same-fingerprint', billCycle: '2026-10', billingDate: '2026-10-09', productCode: 'ecs', billItem: 'CPU', cloudResourceId: ledger.cloudResourceId, cloudResourceType: 'ecs', pretaxAmount: 1, currency: 'CNY', billingScope: 'platform', matchedLedgerId: ledger.id }] });
      return prisma.idempotentOperation.create({ data: { actorUserId: 'workspace-fixture-root', toolName: 'launch', idempotencyKey: 'same-key', argumentsHash: 'same-hash', operationId: `op-${identity.cloudWorkspaceId}` } });
    };
    await runInCloudWorkspace(a, () => make(a));
    await runInCloudWorkspace(b, () => make(b));
    await runInCloudWorkspace(a, () => adminTx.replaceBillingDay({ cloudAccountUid: a.accountUid, billingDate: '2026-10-09', lineItems: [], anomalies: [] }));
    expect(await runInCloudWorkspace(a, () => listBillingLineItemsQuery(prisma))).toEqual([]);
    expect(await runInCloudWorkspace(b, () => listBillingLineItemsQuery(prisma))).toHaveLength(1);
    expect(await runInCloudWorkspace(a, () => prisma.idempotentOperation.findUnique({ where: { operationId: `op-${b.cloudWorkspaceId}` } }))).toBeNull();
    await runInCloudWorkspace(a, async () => {
      await prisma.$transaction(async tx => {
        expect(await tx.platformUser.findUnique({ where: { id: 'workspace-fixture-user-b' } })).toBeNull();
        expect(await tx.platformUser.count()).toBe(1);
      });
    });
  });

  it('fails closed without production scope and keeps legacy history read-only', async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try { await expect(prisma.rangeInstance.findMany()).rejects.toThrow('scope is required'); }
    finally { process.env.NODE_ENV = previous; }
    await runInCloudWorkspace({ cloudWorkspaceId: 'legacy-unbound', provider: 'alibaba_cloud', accountUid: null, isReadOnly: true }, async () => {
      await expect(adminTx.createRangeInstance({ name: 'forbidden' })).rejects.toThrow('read-only');
      const audit = await appendOperationAuditEventQuery(prisma, { operationId: 'fixture-legacy-audit', requestId: 'request', actorUserId: 'workspace-fixture-root', source: 'web', toolName: 'lookup', phase: 'requested' });
      expect(audit.cloudWorkspaceId).toBe('legacy-unbound');
      await runInSystemCloudWorkspaceScope(() => prisma.operationAuditEvent.delete({ where: { id: audit.id } }));
    });
  });
});
