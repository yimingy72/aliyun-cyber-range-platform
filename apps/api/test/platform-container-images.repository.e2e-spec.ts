import { PrismaService } from '../src/database/prisma.service';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';

const url = process.env.WORKSPACE_TEST_DATABASE_URL;
const databaseDescribe = url ? describe : describe.skip;
const a = { cloudWorkspaceId: 'container-db-a', provider: 'alibaba_cloud' as const, accountUid: 'container-db-1' };
const b = { cloudWorkspaceId: 'container-db-b', provider: 'alibaba_cloud' as const, accountUid: 'container-db-2' };

databaseDescribe('container image workspace persistence', () => {
  const prisma = new PrismaService({ datasources: { db: { url } } });
  async function cleanup() {
    await runInSystemCloudWorkspaceScope(async () => {
      await prisma.platformContainerImage.deleteMany({ where: { cloudWorkspaceId: { in: [a.cloudWorkspaceId, b.cloudWorkspaceId] } } });
      await prisma.cloudWorkspace.deleteMany({ where: { id: { in: [a.cloudWorkspaceId, b.cloudWorkspaceId] } } });
    });
  }
  beforeAll(async () => {
    await cleanup();
    await runInSystemCloudWorkspaceScope(() => prisma.cloudWorkspace.createMany({ data: [a, b].map(({ cloudWorkspaceId, ...scope }) => ({ id: cloudWorkspaceId, ...scope, displayName: cloudWorkspaceId })) }));
  });
  afterAll(async () => { await cleanup(); await prisma.$disconnect(); });

  it('isolates list and delete, permits the same source ID in two spaces, and forbids moving an asset', async () => {
    const data = { sourceId: 7, displayName: 'container fixture', creator: null, imageReference: 'registry.example/team/image:1', referenceStatus: 'recorded' };
    const first = await runInCloudWorkspace(a, () => prisma.platformContainerImage.create({ data: { ...data, cloudWorkspaceId: a.cloudWorkspaceId } }));
    await expect(runInCloudWorkspace(a, () => prisma.platformContainerImage.createMany({ data: [{ ...data, cloudWorkspaceId: a.cloudWorkspaceId }], skipDuplicates: true }))).resolves.toEqual({ count: 0 });
    const second = await runInCloudWorkspace(b, () => prisma.platformContainerImage.create({ data: { ...data, cloudWorkspaceId: b.cloudWorkspaceId } }));
    expect(first.id).not.toBe(second.id);
    await runInCloudWorkspace(a, async () => {
      expect((await prisma.platformContainerImage.findMany()).map(row => row.id)).toEqual([first.id]);
      expect(await prisma.platformContainerImage.deleteMany({ where: { id: second.id } })).toEqual({ count: 0 });
    });
    await expect(runInSystemCloudWorkspaceScope(() => prisma.platformContainerImage.update({ where: { id: first.id }, data: { cloudWorkspaceId: b.cloudWorkspaceId } }))).rejects.toThrow();
    expect((await runInCloudWorkspace(b, () => prisma.platformContainerImage.findMany())).map(row => row.id)).toEqual([second.id]);
  });
});
