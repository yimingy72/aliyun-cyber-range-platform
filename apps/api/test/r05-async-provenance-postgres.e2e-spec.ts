import { randomUUID } from 'node:crypto';
import { ImageImportsService } from '../src/admin/image-imports.service';
import { PackedImagesService } from '../src/admin/packed-images.service';
import type { CloudAccountContextsService, CloudAccountContextCredentials } from '../src/admin/cloud-account-contexts.service';
import { encryptPackedImageAssetConfig } from '../src/admin/packed-image-asset-config';
import { PrismaAdminRepository } from '../src/database/prisma-admin.repository';
import { PrismaService } from '../src/database/prisma.service';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';

const databaseUrl = process.env.R05_ASYNC_PROVENANCE_TEST_DATABASE_URL;
const tags = (values: Record<string, string>) => ({ Tag: Object.entries(values).map(([TagKey, TagValue]) => ({ TagKey, TagValue })) });

(databaseUrl ? describe : describe.skip)('R0.5 persisted async creator write chains against PostgreSQL and cloud substitutes', () => {
  let db: PrismaService;
  let repository: PrismaAdminRepository;
  let prefix: string;
  let context: CloudAccountContextCredentials;
  let imageTags: Record<string, string>;
  let available: boolean;
  let actions: string[];
  const originalCloudKey = process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
  const id = (name: string) => `${prefix}-${name}`;
  const system = <T>(work: () => Promise<T>) => runInSystemCloudWorkspaceScope(work);
  const run = <T>(work: () => Promise<T>) => runInCloudWorkspace({ cloudWorkspaceId: id('workspace'), provider: 'alibaba_cloud',
    accountUid: id('account'), actorUserId: id('later-operator') }, work);

  beforeAll(() => {
    db = new PrismaService({ datasources: { db: { url: databaseUrl! } } });
    repository = new PrismaAdminRepository(db);
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = 'ab'.repeat(32);
  });
  beforeEach(async () => {
    prefix = `r05-async-${randomUUID().slice(0, 12)}`;
    available = false; actions = []; imageTags = {};
    context = { id: id('context'), provider: 'alibaba_cloud', accountUid: id('account'), regionId: 'cn-r05', zoneId: 'cn-r05-a',
      accessKeyId: 'synthetic-key', accessKeySecret: 'synthetic-secret', imageImportBucket: 'synthetic-bucket', status: 'ready' };
    await system(async () => {
      await db.cloudWorkspace.create({ data: { id: id('workspace'), provider: 'alibaba_cloud', accountUid: context.accountUid, displayName: 'Async isolated fixture' } });
      for (const name of ['owner', 'admin']) await db.platformUser.create({ data: { id: id(name), cloudWorkspaceId: id('workspace'),
        username: id(name), loginUsername: id(name), passwordHash: '', role: name === 'admin' ? 'admin' : 'user' } });
      const { providerConfig: _providerConfig, ...contextData } = context;
      await db.cloudAccountContext.create({ data: { ...contextData, cloudWorkspaceId: id('workspace'), displayName: 'Synthetic cloud context' } });
      await db.rangeInstance.create({ data: { id: id('source'), name: 'Source owned by another user', cloudWorkspaceId: id('workspace'),
        ownerUserId: id('owner'), creatorUserId: id('owner'), createdBy: id('owner'), instanceMode: 'single', status: 'running' } });
    });
    jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const parameters = new URL(String(input)).searchParams;
      const action = parameters.get('Action') ?? 'unexpected-object-operation';
      actions.push(action);
      if (action === 'DescribeImages') return new Response(JSON.stringify({ TotalCount: 1, Images: { Image: [{
        ImageId: `m-${prefix}`, ImageName: 'Persisted image', Status: available ? 'Available' : 'Creating', Tags: tags(imageTags),
        DiskDeviceMappings: { DiskDeviceMapping: available ? [{ SnapshotId: `s-${prefix}` }] : [] },
      }] } }));
      if (action === 'DescribeSnapshots') return new Response(JSON.stringify({ TotalCount: 1, Snapshots: { Snapshot: [{
        SnapshotId: `s-${prefix}`, RegionId: context.regionId, SourceDiskId: 'd-source', CreationTime: new Date().toISOString(), Usage: 'image', Tags: tags({}),
      }] } }));
      if (action === 'TagResources') return new Response(JSON.stringify({ RequestId: 'synthetic-tag-receipt' }));
      throw new Error(`Unexpected cloud operation ${action}`);
    });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await system(async () => {
      const where = { cloudWorkspaceId: id('workspace') };
      await db.billingLedgerResource.deleteMany({ where });
      await db.packedImageArtifact.deleteMany({ where });
      await db.imageImportJob.deleteMany({ where });
      await db.platformImageAsset.deleteMany({ where });
      await db.cloudImageSnapshot.deleteMany({ where });
      await db.rangeInstance.deleteMany({ where });
      await db.cloudAccountContext.deleteMany({ where });
      await db.platformUser.deleteMany({ where });
      await db.cloudWorkspace.deleteMany({ where: { id: id('workspace') } });
    });
  });
  afterAll(async () => {
    await db?.$disconnect();
    if (originalCloudKey === undefined) delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
    else process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = originalCloudKey;
  });

  for (const kind of ['import', 'pack'] as const) {
    it.each(['known', 'legacy-null'] as const)(`${kind} refresh propagates frozen %s creator through completion and retry upserts without claiming the owner`, async mode => run(async () => {
      const creatorUserId = mode === 'known' ? id('admin') : null;
      const credentials = { getCredentials: jest.fn(async () => context) } as unknown as CloudAccountContextsService;
      const imports = new ImageImportsService(repository, db, credentials);
      const packed = new PackedImagesService(repository, credentials);
      let refresh: () => Promise<unknown>;
      if (kind === 'import') {
        await db.imageImportJob.create({ data: { id: id('job'), creatorUserId, ownerUserId: id('owner'), cloudAccountContextId: context.id,
          cloudAccountUid: context.accountUid, regionId: context.regionId, imageImportBucket: context.imageImportBucket,
          displayName: 'Imported asset', osType: 'linux', architecture: 'x86_64', bootMode: 'BIOS', imageFormat: 'qcow2', systemDiskSize: 40,
          sourceFileName: 'fixture.qcow2', sourceContentType: 'application/octet-stream', sourceSizeBytes: '4096', objectKey: id('object'),
          uploadExpiresAt: new Date(Date.now() + 1800_000), uploadCompletedAt: new Date(), status: 'importing', imageId: `m-${prefix}` } });
        imageTags = { CreatedBy: 'cyber-range-platform', PlatformImageImportJobId: id('job'), CyberRangeOwnerUserId: id('owner'), CyberRangeCloudContextId: context.id };
        refresh = () => imports.refreshImport(id('job'));
      } else {
        const identity = { id: id('job'), cloudProvider: 'alibaba_cloud' as const, cloudWorkspaceId: id('workspace'),
          cloudAccountContextId: context.id, cloudAccountUid: context.accountUid, regionId: context.regionId, ownerUserId: id('owner'),
          sourceRangeInstanceId: id('source'), sourceHostKey: 'host', sourceInstanceId: 'i-source', sourceDiskIds: ['d-source'] };
        await repository.createPackedImageArtifact({ ...identity, creatorUserId, assetConfigCiphertext: encryptPackedImageAssetConfig(identity,
          { displayName: 'Packed asset', defaultHostName: 'packed-host', defaultPassword: null, description: null }) });
        await repository.updatePackedImageArtifact(id('job'), { imageId: `m-${prefix}`, status: 'creating' });
        imageTags = { CreatedBy: 'cyber-range-platform', PlatformPackedImageArtifactId: id('job'), PlatformImageOrigin: 'instance_pack', PlatformUserId: id('owner') };
        refresh = () => packed.refresh(id('job'));
      }
      const firstResult = await refresh();
      expect(firstResult).toMatchObject({ errorMessage: null, platformImageAssetId: expect.any(String) });
      const [first] = await repository.listPlatformImageAssets({ imageId: `m-${prefix}` });
      expect(first).toMatchObject({ creatorUserId, ownerUserId: id('owner'), enabled: false });
      expect(first.id).toBeTruthy();
      // Recreate the persisted-link gap after asset insertion, as on a partially committed earlier attempt.
      if (kind === 'import') await db.imageImportJob.update({ where: { id: id('job') }, data: { sourceSnapshotId: null, platformImageAssetId: null } });
      else await repository.updatePackedImageArtifact(id('job'), { sourceSnapshotId: null, platformImageAssetId: null });
      available = true;
      await refresh();
      const [completed] = await repository.listPlatformImageAssets({ imageId: `m-${prefix}` });
      expect(completed).toMatchObject({ id: first.id, creatorUserId, ownerUserId: id('owner'), enabled: true });
      const job = kind === 'import' ? await db.imageImportJob.findUniqueOrThrow({ where: { id: id('job') } }) : await repository.getPackedImageArtifact(id('job'));
      expect(job).toMatchObject({ creatorUserId, ownerUserId: id('owner'), status: 'available', platformImageAssetId: first.id });
      for (const preserveExisting of [true, false]) {
        const retried = await repository.collectPlatformImageAsset({ snapshotId: completed.sourceSnapshotId!, displayName: completed.displayName,
          creatorUserId: id('later-operator'), ownerUserId: id('owner'), preserveExisting });
        expect(retried).toMatchObject({ id: first.id, creatorUserId, ownerUserId: id('owner') });
      }
      expect((await repository.getRangeInstanceById(id('source')))?.ownerUserId).toBe(id('owner'));
      const ledgers = await repository.listBillingLedgerResources();
      expect(ledgers).toHaveLength(2);
      if (kind === 'pack') expect(ledgers.every(row => row.ownerUserId === id('owner') && row.rangeInstanceId === id('source'))).toBe(true);
      else expect(ledgers.every(row => row.billingScope === 'platform' && row.ownerUserId === null)).toBe(true);
      expect(actions).toEqual(expect.arrayContaining(['DescribeImages', 'DescribeSnapshots', 'TagResources']));
      expect(actions.some(action => ['CreateImage', 'ImportImage', 'DeleteImage', 'DeleteSnapshot'].includes(action))).toBe(false);
    }));
  }
});
