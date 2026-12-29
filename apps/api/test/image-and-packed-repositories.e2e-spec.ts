import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { buildBillingTags } from '../src/admin/billing-tagging';
import { CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { ImageCatalogService } from '../src/admin/image-catalog.service';
import { ImageImportsService } from '../src/admin/image-imports.service';
import { encryptPackedImageAssetConfig } from '../src/admin/packed-image-asset-config';
import { PackedImagesService } from '../src/admin/packed-images.service';
import { decryptPlatformImageDefaultPassword, encryptPlatformImageDefaultPassword } from '../src/admin/platform-image-password';
import { SystemConfigService } from '../src/admin/system-config.service';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import * as adminQueries from '../src/database/admin-queries';
import { AdminTransactionsService, listPlatformImageAssetsQuery } from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';

describe('packed-image-recovery.repository', () => {
const url = process.env.PACKED_IMAGE_TEST_DATABASE_URL;
if (url && (!['packed-image-test-postgres', 'localhost', '127.0.0.1'].includes(new URL(url).hostname) || new URL(url).pathname !== '/packed_image_test')) throw new Error('Packed recovery tests require isolated packed_image_test');
const describeDb = url ? describe : describe.skip;
const originalCloudKey = process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
const originalImageKey = process.env.PLATFORM_IMAGE_SECRET_KEY;

describeDb('Packed image migration and process restart in PostgreSQL', () => {
  let prisma: PrismaService;
  let adminTx: AdminTransactionsService;
  const source = { id: 'packed-proof', cloudProvider: 'alibaba_cloud' as const, cloudWorkspaceId: 'legacy-unbound', cloudAccountContextId: 'ctx-frozen',
    cloudAccountUid: '100001', regionId: 'cn-hangzhou', ownerUserId: 'packed-owner', sourceRangeInstanceId: 'packed-range', sourceHostKey: 'host',
    sourceInstanceId: 'i-source', sourceDiskIds: ['d-source'] };
  const config = () => ({ displayName: 'original display', defaultHostName: 'original-host', defaultPassword: encryptPlatformImageDefaultPassword('Synthetic-Password-123!'), description: 'original description' });
  const baseline = (identity: typeof source | Record<string, unknown>) => ({ ...identity,
    kind: identity.cloudProvider === 'tencent_cloud' ? 'native_tencent_pack_snapshot_baseline_v1' : 'native_alibaba_pack_snapshot_baseline_v1' });

  beforeAll(async () => {
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = '12'.repeat(32);
    process.env.PLATFORM_IMAGE_SECRET_KEY = 'synthetic-image-key';
    prisma = new PrismaService({ datasources: { db: { url } } });
    await prisma.$connect(); adminTx = new AdminTransactionsService(prisma);
  });
  beforeEach(async () => {
    await prisma.packedImageArtifact.deleteMany(); await prisma.billingLedgerResource.deleteMany(); await prisma.platformImageAsset.deleteMany();
    await prisma.cloudImageSnapshot.deleteMany(); await prisma.rangeInstance.deleteMany();
    await prisma.platformUser.deleteMany({ where: { id: source.ownerUserId } });
  });
  afterAll(async () => {
    if (prisma) {
      await prisma.packedImageArtifact.deleteMany(); await prisma.billingLedgerResource.deleteMany(); await prisma.platformImageAsset.deleteMany();
      await prisma.cloudImageSnapshot.deleteMany(); await prisma.rangeInstance.deleteMany();
      await prisma.platformUser.deleteMany({ where: { id: source.ownerUserId } });
      await prisma.$disconnect();
    }
    if (originalCloudKey === undefined) delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY; else process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = originalCloudKey;
    if (originalImageKey === undefined) delete process.env.PLATFORM_IMAGE_SECRET_KEY; else process.env.PLATFORM_IMAGE_SECRET_KEY = originalImageKey;
  });

  it.each(['alibaba_cloud', 'tencent_cloud'] as const)('accepts only %s matching kind and frozen identity, then protects baseline updates', async cloudProvider => {
    const identity = { ...source, cloudProvider };
    const proof = baseline(identity);
    const artifact = await prisma.packedImageArtifact.create({ data: { ...identity, sourceSnapshotBaseline: proof as any } });
    expect(artifact.sourceSnapshotBaseline).toEqual(proof);
    await prisma.packedImageArtifact.update({ where: { id: artifact.id }, data: { imageId: cloudProvider === 'tencent_cloud' ? 'img-frozen' : 'm-frozen', status: 'creating' } });
    for (const data of [{ sourceSnapshotBaseline: { ...proof, observedAt: 'replaced' } }, { sourceSnapshotBaseline: null as never },
      { ownerUserId: 'foreign' }, { cloudAccountUid: 'foreign' }, { regionId: 'foreign' }, { cloudAccountContextId: 'foreign' },
      { sourceRangeInstanceId: 'foreign' }, { sourceHostKey: 'foreign' }, { sourceInstanceId: 'foreign' }, { sourceDiskIds: ['d-foreign'] }]) {
      if ('sourceSnapshotBaseline' in data && data.sourceSnapshotBaseline === null) continue;
      await expect(prisma.packedImageArtifact.update({ where: { id: artifact.id }, data })).rejects.toThrow();
    }
    await expect(prisma.$executeRaw`UPDATE "PackedImageArtifact" SET "sourceSnapshotBaseline" = NULL WHERE id = ${artifact.id}`).rejects.toThrow();
    expect((await prisma.packedImageArtifact.findUnique({ where: { id: artifact.id } }))?.sourceSnapshotBaseline).toEqual(proof);
    const otherKind = cloudProvider === 'tencent_cloud' ? 'native_alibaba_pack_snapshot_baseline_v1' : 'native_tencent_pack_snapshot_baseline_v1';
    await expect(prisma.packedImageArtifact.create({ data: { ...identity, id: 'wrong-kind', sourceSnapshotBaseline: { ...proof, id: 'wrong-kind', kind: otherKind } as any } })).rejects.toThrow();
    const insertSource = { ...identity, id: 'wrong-identity' };
    for (const key of ['id', 'cloudProvider', 'cloudWorkspaceId', 'cloudAccountContextId', 'cloudAccountUid', 'regionId', 'ownerUserId', 'sourceRangeInstanceId', 'sourceHostKey', 'sourceInstanceId']) {
      await expect(prisma.packedImageArtifact.create({ data: { ...insertSource, sourceSnapshotBaseline: { ...baseline(insertSource), [key]: 'foreign' } as any } })).rejects.toThrow();
    }
    await expect(prisma.packedImageArtifact.create({ data: { ...insertSource, sourceSnapshotBaseline: { ...baseline(insertSource), sourceDiskIds: ['d-foreign'] } as any } })).rejects.toThrow();
    await expect(prisma.packedImageArtifact.create({ data: { ...insertSource, sourceSnapshotBaseline: baseline(insertSource), status: 'creating' } })).rejects.toThrow();
    await expect(prisma.packedImageArtifact.create({ data: { ...insertSource, sourceSnapshotBaseline: baseline(insertSource), imageId: 'm-already-submitted' } })).rejects.toThrow();
  });

  it('freezes encrypted configuration and its complete identity even without a historical snapshot baseline', async () => {
    const ciphertext = encryptPackedImageAssetConfig(source, config());
    const artifact = await prisma.packedImageArtifact.create({ data: { ...source, assetConfigCiphertext: ciphertext } });
    await prisma.packedImageArtifact.update({ where: { id: artifact.id }, data: { imageId: 'm-known', status: 'creating', lastPolledAt: new Date() } });
    await expect(prisma.packedImageArtifact.update({ where: { id: artifact.id }, data: { assetConfigCiphertext: ciphertext + '-replacement' } })).rejects.toThrow();
    await expect(prisma.packedImageArtifact.update({ where: { id: artifact.id }, data: { assetConfigCiphertext: null } })).rejects.toThrow();
    for (const key of ['id', 'cloudWorkspaceId', 'cloudAccountContextId', 'cloudAccountUid', 'regionId', 'ownerUserId', 'sourceRangeInstanceId', 'sourceHostKey', 'sourceInstanceId']) {
      await expect(prisma.packedImageArtifact.update({ where: { id: artifact.id }, data: { [key]: 'foreign' } })).rejects.toThrow();
    }
    await expect(prisma.packedImageArtifact.update({ where: { id: artifact.id }, data: { cloudProvider: 'tencent_cloud' } })).rejects.toThrow();
    await expect(prisma.packedImageArtifact.update({ where: { id: artifact.id }, data: { sourceDiskIds: ['d-foreign'] } })).rejects.toThrow();
    const legacy = await prisma.packedImageArtifact.create({ data: { ...source, id: 'legacy-null' } });
    await expect(prisma.packedImageArtifact.update({ where: { id: legacy.id }, data: { assetConfigCiphertext: ciphertext } })).rejects.toThrow();
    await expect(prisma.packedImageArtifact.update({ where: { id: legacy.id }, data: { sourceSnapshotBaseline: baseline({ ...source, id: legacy.id }) } })).rejects.toThrow();
    expect((await prisma.packedImageArtifact.findUnique({ where: { id: legacy.id } }))?.assetConfigCiphertext).toBeNull();
    await expect(prisma.packedImageArtifact.create({ data: { ...source, id: 'plaintext-config', assetConfigCiphertext: 'not-encrypted' } })).rejects.toThrow();
    await expect(prisma.packedImageArtifact.create({ data: { ...source, id: 'late-config', assetConfigCiphertext: ciphertext, status: 'creating' } })).rejects.toThrow();
    expect((await prisma.packedImageArtifact.findUnique({ where: { id: artifact.id } }))?.assetConfigCiphertext).toBe(ciphertext);
  });

  it('inserts the submission lease atomically and fences an expired submitter after a worker takes over', async () => {
    const expiresAt = new Date(Date.now() + 60_000);
    const artifact = await prisma.packedImageArtifact.create({ data: { ...source, leaseToken: 'api-submitter', leaseExpiresAt: expiresAt } });
    expect(await prisma.packedImageArtifact.findUnique({ where: { id: artifact.id } })).toMatchObject({ leaseToken: 'api-submitter', leaseExpiresAt: expiresAt });
    const worker = new AdminTransactionsService(prisma);
    expect(await worker.claimPackedImageArtifact(artifact.id, 'racing-worker', new Date(Date.now() + 60_000))).toBe(false);
    await adminTx.withPackedImageArtifactClaim(artifact.id, 'api-submitter', tx => tx.packedImageArtifact.update({ where: { id: artifact.id }, data: { imageId: 'm-known', status: 'creating' } }));
    await prisma.packedImageArtifact.update({ where: { id: artifact.id }, data: { leaseExpiresAt: new Date(0) } });
    expect(await worker.claimPackedImageArtifact(artifact.id, 'recovery-worker', new Date(Date.now() + 60_000))).toBe(true);
    await expect(adminTx.withPackedImageArtifactClaim(artifact.id, 'api-submitter', tx => tx.packedImageArtifact.update({ where: { id: artifact.id }, data: { status: 'available' } }))).rejects.toThrow();
    expect((await prisma.packedImageArtifact.findUnique({ where: { id: artifact.id } }))?.status).toBe('creating');
  });

  it('recovers one asset after a real API process exit following durable imageId without a second CreateImage', async () => {
    await prisma.platformUser.create({ data: { id: source.ownerUserId, username: source.ownerUserId, loginUsername: source.ownerUserId, passwordHash: 'synthetic', role: 'user' } });
    const range = await adminTx.createRangeInstance({ name: 'process-restart-source', createdBy: source.ownerUserId, ownerUserId: source.ownerUserId,
      status: 'running', resourceSummary: { mode: 'opentofu', hostIds: { host: source.sourceInstanceId }, executionContext: {
        cloudAccountContextId: source.cloudAccountContextId, cloudAccountUid: source.cloudAccountUid, regionId: source.regionId,
      } } as never });
    const compiled = resolve(__dirname, '../dist/apps/api/src');
    const script = `
      const { PrismaService } = require(${JSON.stringify(compiled + '/database/prisma.service.js')});
      const { AdminTransactionsService } = require(${JSON.stringify(compiled + '/database/admin-transactions.service.js')});
      const { PackedImagesService } = require(${JSON.stringify(compiled + '/admin/packed-images.service.js')});
      const { RangeInstanceNodeActionsService } = require(${JSON.stringify(compiled + '/admin/range-instance-node-actions.service.js')});
      const prisma = new PrismaService(); const adminTx = new AdminTransactionsService(prisma);
      const account = { provider: 'alibaba_cloud', cloudAccountContextId: 'ctx-frozen', accountUid: '100001', accountUidResolved: true,
        defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h', accessKeyId: 'synthetic-ak', accessKeySecret: 'synthetic-sk', imageImportBucket: '' };
      global.fetch = async input => {
        const action = new URL(String(input)).searchParams.get('Action'); let body = { RequestId: 'synthetic-request' };
        if (action === 'DescribeDisks') body = { ...body, TotalCount: 1, Disks: { Disk: [{ DiskId: 'd-source' }] } };
        else if (action === 'DescribeAutoSnapshotPolicyEx') body = { ...body, TotalCount: 0, AutoSnapshotPolicies: { AutoSnapshotPolicy: [] } };
        else if (action === 'DescribeSnapshots') body = { ...body, TotalCount: 0, Snapshots: { Snapshot: [] } };
        else if (action === 'CreateImage') { process.stdout.write('CREATE_IMAGE\\n'); body.ImageId = 'm-process-packed'; }
        else throw new Error('Unexpected cloud action: ' + action);
        return new Response(JSON.stringify(body), { status: 200 });
      };
      const persist = adminTx.withPackedImageArtifactClaim.bind(adminTx);
      adminTx.withPackedImageArtifactClaim = async (id, token, work) => {
        const row = await prisma.packedImageArtifact.findUnique({ where: { id } });
        if (row.imageId && !row.sourceSnapshotId) { process.stdout.write('EXIT_AFTER_IMAGE_ID\\n'); process.exit(73); }
        return persist(id, token, work);
      };
      const packed = new PackedImagesService(prisma, {}, undefined, adminTx);
      const nodes = new RangeInstanceNodeActionsService(prisma, { getAccountContextById: async () => account }, packed, undefined, adminTx);
      nodes.run(${JSON.stringify(range.id)}, 'host', 'pack-image', { displayName: 'original display', defaultHostName: 'original-host',
        defaultPassword: 'Synthetic-Password-123!', description: 'original description' }, { id: 'packed-owner', role: 'user' })
        .then(() => process.exit(1)).catch(error => { process.stderr.write(error.message); process.exit(2); });
    `;
    const exited = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, DATABASE_URL: url!, NODE_ENV: 'test' }, encoding: 'utf8', timeout: 25_000 });
    expect({ status: exited.status, stderr: exited.stderr, error: exited.error?.message }).toMatchObject({ status: 73, stderr: '' });
    expect(exited.stdout.match(/CREATE_IMAGE/g)).toHaveLength(1);
    const [artifact] = await prisma.packedImageArtifact.findMany();
    expect(artifact).toMatchObject({ imageId: 'm-process-packed', status: 'creating', sourceSnapshotId: null, platformImageAssetId: null });
    expect(await listPlatformImageAssetsQuery(prisma)).toHaveLength(0);
    expect(artifact.sourceSnapshotBaseline).toMatchObject({ kind: 'native_alibaba_pack_snapshot_baseline_v1' });
    const row = await prisma.packedImageArtifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(row.leaseToken).toBeTruthy(); expect(row.assetConfigCiphertext).toBeTruthy();
    expect(row.assetConfigCiphertext).not.toContain('Synthetic-Password-123!');
    await prisma.packedImageArtifact.update({ where: { id: artifact.id }, data: { leaseExpiresAt: new Date(0) } });
    const tags = buildBillingTags({ billingScope: 'user', ownerUserId: artifact.ownerUserId, platformPackedImageArtifactId: artifact.id, billingStartAt: artifact.createdAt });
    const cloudCalls: string[] = [];
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const action = new URL(String(input)).searchParams.get('Action')!; cloudCalls.push(action);
      let body: any = { RequestId: 'synthetic-request' };
      if (action === 'DescribeImages') body = { ...body, TotalCount: 1, Images: { Image: [{ ImageId: artifact.imageId, ImageName: 'changed cloud name', Status: 'Available',
        Tags: { Tag: Object.entries(tags).map(([TagKey, TagValue]) => ({ TagKey, TagValue })) }, DiskDeviceMappings: { DiskDeviceMapping: [{ SnapshotId: 's-process-packed' }] } }] } };
      else if (action === 'DescribeSnapshots') body = { ...body, TotalCount: 1, Snapshots: { Snapshot: [{ SnapshotId: 's-process-packed', SourceDiskId: 'd-source',
        RegionId: source.regionId, CreationTime: artifact.createdAt.toISOString(), Usage: 'image', Tags: { Tag: [] } }] } };
      else if (action !== 'TagResources') throw new Error('Recovery attempted an unexpected mutation: ' + action);
      return new Response(JSON.stringify(body), { status: 200 });
    });
    const restarted = new PrismaService({ datasources: { db: { url } } });
    try {
      const worker = new PackedImagesService(restarted, { getCredentials: async () => ({ id: source.cloudAccountContextId, provider: source.cloudProvider, accountUid: source.cloudAccountUid,
        regionId: source.regionId, zoneId: 'cn-hangzhou-h', accessKeyId: 'rotated-ak', accessKeySecret: 'rotated-sk', imageImportBucket: '', status: 'ready' }) } as unknown as CloudAccountContextsService);
      const failedAssetWrite = jest.spyOn(adminQueries, 'collectPlatformImageAssetQuery').mockRejectedValueOnce(new Error('synthetic asset transaction failure'));
      await worker.refresh(artifact.id);
      failedAssetWrite.mockRestore();
      expect(await restarted.packedImageArtifact.findUnique({ where: { id: artifact.id } })).toMatchObject({ status: 'creating', platformImageAssetId: null });
      expect(await restarted.cloudImageSnapshot.findMany({ where: { imageId: artifact.imageId! } })).toHaveLength(0);
      expect(await listPlatformImageAssetsQuery(restarted)).toHaveLength(0);
      await Promise.all([worker.refresh(artifact.id), worker.refresh(artifact.id)]);
      await worker.refreshPending();
      const assets = await listPlatformImageAssetsQuery(restarted);
      expect(assets).toHaveLength(1);
      expect(assets[0]).toMatchObject({ displayName: 'original display', defaultHostName: 'original-host', description: 'original description', ownerUserId: source.ownerUserId,
        imageId: artifact.imageId, visibility: 'private', enabled: true });
      expect(decryptPlatformImageDefaultPassword(assets[0].defaultPassword)).toBe('Synthetic-Password-123!');
      expect(await restarted.packedImageArtifact.findUnique({ where: { id: artifact.id } })).toMatchObject({ status: 'available', platformImageAssetId: assets[0].id });
      const ledger = await restarted.billingLedgerResource.findMany(); expect(ledger).toHaveLength(2);
      expect(ledger.every(resource => resource.platformImageAssetId === assets[0].id && resource.ownerUserId === source.ownerUserId)).toBe(true);
      expect(cloudCalls).not.toContain('CreateImage'); expect(cloudCalls.some(action => action.startsWith('Delete'))).toBe(false);
    } finally { fetchMock.mockRestore(); await restarted.$disconnect(); }
  }, 40_000);
});
});

describe('packed-images.repository', () => {
const url = process.env.PACKED_IMAGE_TEST_DATABASE_URL;
if (url && (!['packed-image-test-postgres', 'localhost', '127.0.0.1'].includes(new URL(url).hostname) || new URL(url).pathname !== '/packed_image_test')) throw new Error('Packed-image DB tests require isolated packed_image_test');
const describeDb = url ? describe : describe.skip;

describeDb('Packed-image repository in isolated PostgreSQL', () => {
  let prisma: PrismaService;
  let adminTx: AdminTransactionsService;
  beforeAll(async () => {
    prisma = new PrismaService({ datasources: { db: { url } } });
    adminTx = new AdminTransactionsService(prisma);
    await prisma.$connect();
  });
  afterAll(async () => {
    if (prisma) {
      await prisma.imageImportJob.deleteMany(); await prisma.cloudAccountContext.deleteMany();
      await prisma.platformImageAsset.deleteMany(); await prisma.cloudImageSnapshot.deleteMany(); await prisma.packedImageArtifact.deleteMany();
      await prisma.platformUser.deleteMany({ where: { id: 'owner' } });
      await prisma.$disconnect();
    }
  });
  beforeEach(async () => {
    await prisma.imageImportJob.deleteMany(); await prisma.cloudAccountContext.deleteMany();
    await prisma.platformImageAsset.deleteMany(); await prisma.cloudImageSnapshot.deleteMany(); await prisma.packedImageArtifact.deleteMany();
    await prisma.platformUser.deleteMany({ where: { id: 'owner' } });
  });
  const newArtifact = () => prisma.packedImageArtifact.create({ data: { cloudAccountContextId: 'ctx', cloudAccountUid: '100001', regionId: 'cn-hangzhou', ownerUserId: 'owner', sourceRangeInstanceId: 'range', sourceHostKey: 'ecs', sourceInstanceId: 'i-owned', sourceDiskIds: ['d-owned'] } });
  it('keeps new baseline JSON and source identity immutable while leaving old NULL artifacts unupgraded', async () => {
    const source = { id: 'baseline-pg', cloudProvider: 'alibaba_cloud' as const, cloudWorkspaceId: 'legacy-unbound', cloudAccountContextId: 'ctx', cloudAccountUid: '100001', regionId: 'cn-hangzhou',
      ownerUserId: 'owner', sourceRangeInstanceId: 'range', sourceHostKey: 'host', sourceInstanceId: 'i-source', sourceDiskIds: ['d-source'] };
    const baseline = { ...source, kind: 'native_alibaba_pack_snapshot_baseline_v1', sourceDisks: [{ sourceDiskId: 'd-source', snapshotIds: [], requestIds: ['req-1'] }], autoSnapshotPolicyIds: [], policyRequestIds: ['req-2'], observedAt: '2026-10-01T00:00:00.000Z' };
    const created = await prisma.packedImageArtifact.create({ data: { ...source, sourceSnapshotBaseline: baseline } });
    expect(created.sourceSnapshotBaseline).toEqual(baseline);
    await prisma.packedImageArtifact.update({ where: { id: created.id }, data: { status: 'creating', imageId: 'm-owned' } });
    await expect(prisma.packedImageArtifact.update({ where: { id: created.id }, data: { sourceSnapshotBaseline: { ...baseline, observedAt: '2026-10-02T00:00:00.000Z' } } })).rejects.toThrow();
    await expect(prisma.packedImageArtifact.update({ where: { id: created.id }, data: { ownerUserId: 'foreign' } })).rejects.toThrow();
    expect((await prisma.packedImageArtifact.findUnique({ where: { id: created.id } }))?.sourceSnapshotBaseline).toEqual(baseline);
    const legacy = await newArtifact(); expect(legacy.sourceSnapshotBaseline).toBeNull();
    await expect(prisma.packedImageArtifact.update({ where: { id: legacy.id }, data: { sourceSnapshotBaseline: baseline } })).rejects.toThrow();
    expect((await prisma.packedImageArtifact.findUnique({ where: { id: legacy.id } }))?.sourceSnapshotBaseline).toBeNull();
  });
  it('serializes claim acquisition, fences stale writers, and preserves progress across a new holder', async () => {
    const artifact = await newArtifact();
    const results = await Promise.all(['A', 'B'].map(token => adminTx.claimPackedImageArtifact(artifact.id, token, new Date(Date.now() + 60_000))));
    expect(results.filter(Boolean)).toHaveLength(1);
    const held = results[0] ? 'A' : 'B';
    await adminTx.withPackedImageArtifactClaim(artifact.id, held, tx => tx.packedImageArtifact.update({ where: { id: artifact.id }, data: { status: 'deleting', imageId: 'm-owned', backingSnapshotIds: ['s-owned'] } }));
    await prisma.packedImageArtifact.update({ where: { id: artifact.id }, data: { leaseExpiresAt: new Date(Date.now() - 1000) } });
    expect(await adminTx.claimPackedImageArtifact(artifact.id, 'recovery', new Date(Date.now() + 60_000))).toBe(true);
    await expect(adminTx.withPackedImageArtifactClaim(artifact.id, held, tx => tx.packedImageArtifact.update({ where: { id: artifact.id }, data: { status: 'available' } }))).rejects.toThrow();
    await adminTx.releasePackedImageArtifactClaim(artifact.id, held);
    expect(await adminTx.renewPackedImageArtifactClaim(artifact.id, 'recovery', new Date(Date.now() + 60_000))).toBe(true);
    expect(await prisma.packedImageArtifact.findUnique({ where: { id: artifact.id } })).toMatchObject({ status: 'deleting', backingSnapshotIds: ['s-owned'] });
  });
  it('retains missing sources, excludes unverified sources and restores only the exact source link without clearing defaults', async () => {
    await prisma.platformUser.create({ data: { id: 'owner', username: 'owner', loginUsername: 'owner', passwordHash: 'mock', role: 'user' } });
    const input = { provider: 'alibaba_cloud' as const, accountUid: '100001', regionId: 'cn-hangzhou', scope: 'custom' as const, snapshots: [{ imageId: 'm-owned', sourceImageName: 'original', status: 'Available', isAvailable: true, lastSyncedAt: new Date() }] };
    await adminTx.upsertImageSnapshots(input);
    const source = (await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'm-owned' } }))[0];
    const asset = await adminQueries.collectPlatformImageAssetQuery(prisma, { snapshotId: source.id, displayName: 'private', ownerUserId: 'owner', visibility: 'private', defaultHostName: 'retained-host', defaultPassword: 'encrypted', description: 'retained' });
    await prisma.platformImageAsset.update({ where: { id: asset.id }, data: { enabled: false } });
    await adminQueries.collectPlatformImageAssetQuery(prisma, { snapshotId: source.id, displayName: 'replace', ownerUserId: null, visibility: 'platform', preserveExisting: true });
    expect(await adminQueries.getPlatformImageAssetByIdQuery(prisma, asset.id)).toMatchObject({ ownerUserId: 'owner', defaultHostName: 'retained-host', defaultPassword: 'encrypted', enabled: false, visibility: 'private', displayName: 'private' });
    await prisma.platformImageAsset.update({ where: { id: asset.id }, data: { sourceSnapshotId: null } });
    expect(await listPlatformImageAssetsQuery(prisma, { onlyAvailableSourceSnapshots: true })).toEqual([]);
    await adminTx.upsertImageSnapshots(input);
    expect(await adminQueries.getPlatformImageAssetByIdQuery(prisma, asset.id)).toMatchObject({ sourceSnapshotId: source.id, ownerUserId: 'owner', defaultHostName: 'retained-host', enabled: false });
    await adminTx.reconcileImageSnapshots({ ...input, snapshots: [] });
    expect(await prisma.cloudImageSnapshot.findUnique({ where: { id: source.id } })).toMatchObject({ status: 'Missing', isAvailable: false });
    expect(await adminQueries.getPlatformImageAssetByIdQuery(prisma, asset.id)).toMatchObject({ sourceSnapshotId: source.id, enabled: false });
    expect(await listPlatformImageAssetsQuery(prisma, { onlyAvailableSourceSnapshots: true })).toEqual([]);
    await adminTx.upsertImageSnapshots({ ...input, snapshots: [{ ...input.snapshots[0], status: 'Deleted', isAvailable: false }] });
    await adminTx.upsertImageSnapshots(input);
    expect(await prisma.cloudImageSnapshot.findUnique({ where: { id: source.id } })).toMatchObject({ status: 'Deleted', isAvailable: false });
  });
  it('fences concurrent import workers and stale cleanup writers while retaining exact snapshot progress', async () => {
    await prisma.platformUser.create({ data: { id: 'owner', username: 'owner', loginUsername: 'owner', passwordHash: 'mock', role: 'user' } });
    await prisma.cloudAccountContext.create({ data: { id: 'ctx', displayName: 'fixture', accountUid: '100001', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', accessKeyId: 'mock', accessKeySecret: 'mock', imageImportBucket: 'fixture-bucket' } });
    const job = await prisma.imageImportJob.create({ data: { cloudAccountContextId: 'ctx', cloudAccountUid: '100001', regionId: 'cn-hangzhou', imageImportBucket: 'fixture-bucket', ownerUserId: 'owner', displayName: 'fixture', osType: 'linux', architecture: 'x86_64', bootMode: 'BIOS', imageFormat: 'qcow2', systemDiskSize: 40, sourceFileName: 'fixture.qcow2', sourceContentType: 'application/octet-stream', sourceSizeBytes: '1024', objectKey: 'fixture/object', uploadExpiresAt: new Date(Date.now() + 60000) } });
    const a = new ImageImportsService(prisma, {} as CloudAccountContextsService) as any;
    const b = new ImageImportsService(prisma, {} as CloudAccountContextsService) as any;
    let release!: () => void, entered!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const acquired = new Promise<void>(resolve => { entered = resolve; });
    let stale: any;
    const first = a.withClaim(job.id, async (held: any) => { stale = held; await a.updateJob(held, { status: 'failed', imageId: 'm-fixture', backingSnapshotIds: ['s-first', 's-second'], deletedSnapshotIds: ['s-first'] }); entered(); await blocked; });
    await acquired;
    let overlapped = false;
    await b.withClaim(job.id, async () => { overlapped = true; });
    expect(overlapped).toBe(false);
    await prisma.imageImportJob.update({ where: { id: job.id }, data: { leaseExpiresAt: new Date(0) } });
    await b.withClaim(job.id, async (held: any) => {
      await expect(a.updateJob(stale, { snapshotCleanupCompletedAt: new Date() })).rejects.toThrow();
      await b.updateJob(held, { deletedSnapshotIds: ['s-first', 's-second'] });
    });
    release(); await first;
    expect(await prisma.imageImportJob.findUnique({ where: { id: job.id } })).toMatchObject({ backingSnapshotIds: ['s-first', 's-second'], deletedSnapshotIds: ['s-first', 's-second'], snapshotCleanupCompletedAt: null, leaseToken: null });
  });
});
});

describe('tencent-image-source-proof.repository', () => {
const url = process.env.PACKED_IMAGE_TEST_DATABASE_URL;
if (url && (!['packed-image-test-postgres', 'localhost', '127.0.0.1'].includes(new URL(url).hostname) || new URL(url).pathname !== '/packed_image_test')) throw new Error('Image source proof tests require the isolated fixture database');

(url ? describe : describe.skip)('Tencent image source proof in isolated PostgreSQL', () => {
  let prisma: PrismaService; let adminTx: AdminTransactionsService;
  const scope = { cloudWorkspaceId: 'image-proof-fixture', provider: 'tencent_cloud' as const, accountUid: '123456', isReadOnly: false };
  beforeAll(async () => {
    prisma = new PrismaService({ datasources: { db: { url } } }); await prisma.$connect(); adminTx = new AdminTransactionsService(prisma);
    await prisma.cloudWorkspace.upsert({ where: { id: scope.cloudWorkspaceId }, create: { id: scope.cloudWorkspaceId, provider: 'tencent_cloud', accountUid: '123456', displayName: 'synthetic image workspace' }, update: {} });
  });
  afterAll(async () => { await prisma.imageImportJob.deleteMany({ where: { cloudWorkspaceId: { in: [scope.cloudWorkspaceId, 'foreign-fixture'] } } }); await prisma.platformUser.deleteMany({ where: { cloudWorkspaceId: { in: [scope.cloudWorkspaceId, 'foreign-fixture'] } } }); await prisma.cloudAccountContext.deleteMany({ where: { cloudWorkspaceId: { in: [scope.cloudWorkspaceId, 'foreign-fixture'] } } }); await prisma.cloudImageImportBucket.deleteMany({ where: { cloudWorkspaceId: { in: [scope.cloudWorkspaceId, 'foreign-fixture'] } } }); await prisma.cloudImageSnapshot.deleteMany({ where: { cloudWorkspaceId: { in: [scope.cloudWorkspaceId, 'foreign-fixture'] } } }); await prisma.cloudWorkspace.deleteMany({ where: { id: { in: [scope.cloudWorkspaceId, 'foreign-fixture'] } } }); await prisma.$disconnect(); });
  it('preserves the cloud minimum through lifecycle-only updates without inventing a default', async () => runInCloudWorkspace(scope, async () => {
    await adminTx.upsertImageSnapshots({ provider: 'tencent_cloud', accountUid: scope.accountUid, regionId: 'ap-guangzhou', scope: 'custom', snapshots: [{ imageId: 'img-owned', sourceImageName: 'fixture', minimumSystemDiskSize: 80, lastSyncedAt: new Date() }] });
    await adminTx.upsertImageSnapshots({ provider: 'tencent_cloud', accountUid: scope.accountUid, regionId: 'ap-guangzhou', scope: 'custom', snapshots: [{ imageId: 'img-owned', sourceImageName: 'fixture', status: 'Deleting', lastSyncedAt: new Date() }] });
    expect((await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'img-owned' } }))[0].minimumSystemDiskSize).toBe(80);
  }));
  it('serializes the same active bucket slot, retains full creation proof and hides it in another workspace', async () => runInCloudWorkspace(scope, async () => {
    const input = (nonce: string) => ({ cloudAccountContextId: 'context-frozen', cloudProvider: 'tencent_cloud' as const, cloudAccountUid: scope.accountUid, appId: '1250000000', regionId: 'ap-guangzhou', bucketName: `fixture-${nonce}-1250000000`, creationNonce: nonce, creatorUserId: 'owner', ownershipMarkerKey: `proof/${nonce}.json`, activeSlot: 'image-proof-slot' });
    const attempts = await Promise.allSettled(['one', 'two'].map(nonce => prisma.cloudImageImportBucket.create({ data: input(nonce) as never })));
    expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const row = await prisma.cloudImageImportBucket.findUnique({ where: { activeSlot: 'image-proof-slot' } });
    expect(row).toMatchObject({ cloudWorkspaceId: scope.cloudWorkspaceId, cloudAccountUid: scope.accountUid, cloudProvider: 'tencent_cloud', cloudAccountContextId: 'context-frozen' });
    await expect(runInCloudWorkspace({ ...scope, cloudWorkspaceId: 'other-workspace' }, () => prisma.cloudImageImportBucket.findUnique({ where: { id: row!.id } }))).resolves.toBeNull();
    await prisma.cloudImageImportBucket.update({ where: { id: row!.id }, data: { status: 'deleted', activeSlot: null, ownershipProof: { requestId: 'synthetic-request', source: 'platform-created' } } });
    await prisma.cloudImageImportBucket.create({ data: input('three') as never });
    expect(await prisma.cloudImageImportBucket.count()).toBe(2);
  }));
  it('rejects foreign updates/upserts and scalar or nested import attachments at the database boundary', async () => runInCloudWorkspace(scope, async () => {
    const row = await prisma.cloudImageImportBucket.findUnique({ where: { activeSlot: 'image-proof-slot' } });
    await expect(prisma.cloudImageImportBucket.update({ where: { id: row!.id }, data: { cloudAccountContextId: 'other-context' } })).rejects.toThrow('immutable');
    const foreign = { ...scope, cloudWorkspaceId: 'foreign-fixture', accountUid: '654321' };
    await prisma.cloudWorkspace.upsert({ where: { id: foreign.cloudWorkspaceId }, create: { id: foreign.cloudWorkspaceId, provider: 'tencent_cloud', accountUid: foreign.accountUid, displayName: 'synthetic foreign workspace' }, update: {} });
    await expect(runInCloudWorkspace(foreign, () => prisma.cloudImageImportBucket.update({ where: { id: row!.id }, data: { status: 'ready' } }))).rejects.toThrow();
    await expect(runInCloudWorkspace(foreign, () => prisma.cloudImageImportBucket.upsert({ where: { id: row!.id }, update: { status: 'ready' }, create: { id: row!.id, cloudAccountContextId: 'context', cloudAccountUid: foreign.accountUid, appId: '1250000000', regionId: 'ap-guangzhou', bucketName: 'foreign-fixture-1250000000', creationNonce: 'foreign-fixture', creatorUserId: 'owner', ownershipMarkerKey: 'foreign-marker' } as never }))).rejects.toThrow();
    const foreignActor = await runInCloudWorkspace(foreign, () => prisma.platformUser.create({ data: { id: 'foreign-image-source-actor', username: 'foreign-image-source-actor', loginUsername: 'foreign-image-source-actor', passwordHash: 'synthetic', role: 'user' } as never }));
    const actor = await prisma.platformUser.create({ data: { id: 'image-source-actor', username: 'image-source-actor', loginUsername: 'image-source-actor', passwordHash: 'synthetic', role: 'user' } as never });
    const context = await prisma.cloudAccountContext.create({ data: { cloudWorkspaceId: scope.cloudWorkspaceId, displayName: 'fixture', provider: 'tencent_cloud', accountUid: scope.accountUid, regionId: 'ap-guangzhou', zoneId: 'ap-guangzhou-3', accessKeyId: 'synthetic', accessKeySecret: 'synthetic', imageImportBucket: '', status: 'ready' } });
    const data = { cloudAccountContextId: context.id, ownerUserId: actor.id, cloudProvider: 'tencent_cloud' as const, displayName: 'fixture', osType: 'linux', architecture: 'x86_64', bootMode: 'BIOS', imageFormat: 'qcow2', systemDiskSize: 40, sourceFileName: 'fixture.qcow2', sourceContentType: 'application/octet-stream', sourceSizeBytes: '1', objectKey: 'fixture-key', uploadExpiresAt: new Date(Date.now()+60000) };
    await expect(runInCloudWorkspace(foreign, () => prisma.imageImportJob.create({ data: { ...data, managedBucketId: row!.id } }))).rejects.toThrow();
    await expect(runInCloudWorkspace(foreign, () => prisma.imageImportJob.create({ data: { ...data, ownerUserId: undefined, ownerUser: { connect: { id: foreignActor.id } }, cloudAccountContextId: undefined, cloudAccountContext: { connect: { id: context.id } }, managedBucket: { connect: { id: row!.id } } } as never }))).rejects.toThrow();
    expect(await prisma.imageImportJob.count()).toBe(0);
  }));
});
});

describe('image-tags.repository', () => {
const url = process.env.PACKED_IMAGE_TEST_DATABASE_URL;
if (url && (!['packed-image-test-postgres', 'postgres', 'localhost', '127.0.0.1'].includes(new URL(url).hostname) || new URL(url).pathname !== '/packed_image_test')) throw new Error('Tag DB tests require isolated packed_image_test');
const describeDb = url ? describe : describe.skip;
const admin = { id: 'image-tags-admin', username: 'image-tags-admin', role: 'admin' as const };
const owner = { id: 'image-tags-owner', username: 'image-tags-owner', role: 'user' as const };

describeDb('Image tag existing capabilities in isolated PostgreSQL', () => {
  let prisma: PrismaService, adminTx: AdminTransactionsService, service: ImageCatalogService;
  beforeAll(async () => {
    prisma = new PrismaService({ datasources: { db: { url } } }); await prisma.$connect(); adminTx = new AdminTransactionsService(prisma);
    service = new ImageCatalogService(prisma, { getAccountContext: async () => ({ provider: 'alibaba_cloud', accountUid: '100001', defaultRegion: 'cn-hangzhou' }) } as unknown as SystemConfigService);
  });
  afterAll(async () => {
    if (prisma) {
      await prisma.platformImageAsset.deleteMany(); await prisma.cloudImageSnapshot.deleteMany(); await prisma.platformImageTag.deleteMany();
      await prisma.platformUser.deleteMany({ where: { id: { in: [admin.id, owner.id] } } });
      await prisma.$disconnect();
    }
  });
  beforeEach(async () => {
    await prisma.platformImageAsset.deleteMany(); await prisma.cloudImageSnapshot.deleteMany(); await prisma.platformImageTag.deleteMany();
    await prisma.platformUser.deleteMany({ where: { id: { in: [admin.id, owner.id] } } });
    for (const user of [admin, owner]) await prisma.platformUser.create({ data: { ...user, loginUsername: user.username, passwordHash: 'mock' } });
  });
  it('creates dictionary definitions, normalizes duplicates, and rejects simultaneous duplicate inserts', async () => {
    const tag = await service.createPlatformImageTag({ name: '  Ｗｅｂ  ' }, admin);
    expect(tag.name).toBe('Ｗｅｂ');
    await expect(service.createPlatformImageTag({ name: 'WEB' }, admin)).rejects.toThrow('已存在');
    await expect(service.createPlatformImageTag({ name: 'User tag' }, owner)).rejects.toThrow('Admin');
    const results = await Promise.allSettled(['Service', 'SERVICE'].map(name => service.createPlatformImageTag({ name }, admin)));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect((await prisma.platformImageTag.findMany()).map(t => t.normalizedName).sort()).toEqual(['service', 'web']);
  });
  it('lets owners tag private images and administrators clear platform image tags while keeping definitions', async () => {
    const tag = await service.createPlatformImageTag({ name: 'Web' }, admin);
    await adminTx.upsertImageSnapshots({ provider: 'alibaba_cloud', accountUid: '100001', regionId: 'cn-hangzhou', scope: 'custom', snapshots: [{ imageId: 'm-tagged', sourceImageName: 'tagged', status: 'Available', isAvailable: true, lastSyncedAt: new Date() }] });
    const source = (await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'm-tagged' } }))[0];
    const asset = await adminQueries.collectPlatformImageAssetQuery(prisma, { snapshotId: source.id, displayName: 'private', ownerUserId: owner.id, visibility: 'private' });
    const otherUser = { ...owner, id: 'other-user' };

    await service.setPlatformAssetTags(asset.id, { tagIds: [tag.id] }, owner);
    await expect(service.setPlatformAssetTags(asset.id, { tagIds: [] }, otherUser)).rejects.toThrow('not found');
    await expect(service.setPlatformAssetTags(asset.id, { tagIds: [] }, admin)).rejects.toThrow('not found');
    await expect(service.setPlatformAssetTags(asset.id, { tagIds: ['missing'] }, owner)).rejects.toThrow('不存在');
    expect((await adminQueries.getPlatformImageAssetByIdQuery(prisma, asset.id))!.tags.map(t => t.id)).toEqual([tag.id]);

    await prisma.platformImageAsset.update({ where: { id: asset.id }, data: { displayName: asset.displayName, visibility: 'platform' } });
    await expect(service.setPlatformAssetTags(asset.id, { tagIds: [] }, otherUser)).rejects.toThrow('not found');
    await service.setPlatformAssetTags(asset.id, { tagIds: [] }, admin);
    expect((await adminQueries.getPlatformImageAssetByIdQuery(prisma, asset.id))!.tags).toEqual([]);
    expect(await prisma.platformImageTag.findMany()).toHaveLength(1);
  });
  it('atomically cascades tag deletion, preserving assets and surviving concurrent association writes', async () => {
    const removedTag = await service.createPlatformImageTag({ name: 'Remove' }, admin);
    const keepTag = await service.createPlatformImageTag({ name: 'Keep' }, admin);
    await adminTx.upsertImageSnapshots({ provider: 'alibaba_cloud', accountUid: '100001', regionId: 'cn-hangzhou', scope: 'custom', snapshots: ['m-delete-tag', 'm-delete-tag-other'].map(imageId => ({ imageId, sourceImageName: 'tagged', status: 'Available', isAvailable: true, lastSyncedAt: new Date() })) });
    const [source] = await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'm-delete-tag' } });
    const asset = await adminQueries.collectPlatformImageAssetQuery(prisma, { snapshotId: source.id, displayName: 'private', ownerUserId: owner.id, visibility: 'private' });
    await service.setPlatformAssetTags(asset.id, { tagIds: [keepTag.id, removedTag.id] }, owner);
    const [otherSource] = await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'm-delete-tag-other' } });
    const otherAsset = await adminQueries.collectPlatformImageAssetQuery(prisma, { snapshotId: otherSource.id, displayName: 'platform', ownerUserId: admin.id, visibility: 'platform' });
    await service.setPlatformAssetTags(otherAsset.id, { tagIds: [keepTag.id, removedTag.id] }, admin);
    const results = await Promise.allSettled([
      service.setPlatformAssetTags(asset.id, { tagIds: [keepTag.id, removedTag.id] }, owner),
      service.deletePlatformImageTag(removedTag.id, admin),
    ]);
    expect(results[1].status).toBe('fulfilled');
    expect((await adminQueries.getPlatformImageAssetByIdQuery(prisma, asset.id))!.tags.map(tag => tag.id)).toEqual([keepTag.id]);
    expect(await prisma.platformImageAssetTag.count({ where: { tagId: removedTag.id } })).toBe(0);
    expect((await adminQueries.getPlatformImageAssetByIdQuery(prisma, otherAsset.id))!.tags.map(tag => tag.id)).toEqual([keepTag.id]);
    expect(await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'm-delete-tag' } })).toHaveLength(1);
    await expect(service.setPlatformAssetTags(asset.id, { tagIds: [removedTag.id] }, owner)).rejects.toThrow('不存在');
    await expect(service.createPlatformImageTag({ name: 'Remove' }, admin)).resolves.toMatchObject({ name: 'Remove' });
  });
});
});

describe('_image-catalog-removal-pg', () => {
const account = { provider: 'alibaba_cloud' as const, defaultRegion: 'cn-hangzhou' };
const databaseUrl = process.env.PACKED_IMAGE_TEST_DATABASE_URL;

(databaseUrl ? describe : describe.skip)('cloud image removal reservations in PostgreSQL', () => {
  it('allows one writer per physical image and restores only the rejected reservation', async () => {
    if (!databaseUrl || !['packed-image-test-postgres', 'postgres', 'localhost', '127.0.0.1'].includes(new URL(databaseUrl).hostname) || new URL(databaseUrl).pathname !== '/packed_image_test') {
      throw new Error('Requires the dedicated isolated image catalog database');
    }
    const workspaceId = randomUUID();
    const db = new PrismaService({ datasources: { db: { url: databaseUrl } } });
    const adminTx = new AdminTransactionsService(db);
    const identity = { cloudWorkspaceId: workspaceId, provider: account.provider, accountUid: workspaceId, regionId: account.defaultRegion, imageId: 'm-delete-fixture' };
    const columns = { ...identity, accountScopeKey: workspaceId, sourceImageName: 'Retained Name', lastSyncedAt: new Date() };
    const observed = () => runInSystemCloudWorkspaceScope(() => db.cloudImageSnapshot.findMany({
      where: { cloudWorkspaceId: workspaceId, imageId: identity.imageId },
      orderBy: [{ provider: 'asc' }, { scope: 'asc' }],
      select: { provider: true, scope: true, status: true, isAvailable: true, lastSyncedAt: true, sourceImageName: true },
    }));
    const reserve = () => runInCloudWorkspace(identity, () => adminTx.guardCloudImageRemoval(identity, true));
    const restore = (reservation: NonNullable<Awaited<ReturnType<typeof reserve>>>) =>
      runInCloudWorkspace(identity, () => adminTx.restoreRejectedCloudImageRemoval(reservation));
    try {
      await runInSystemCloudWorkspaceScope(async () => {
        await db.cloudWorkspace.create({ data: { id: workspaceId, provider: account.provider, accountUid: workspaceId, displayName: 'Deletion verification' } });
        await db.cloudImageSnapshot.createMany({ data: [
          { ...columns, scope: 'custom', status: 'Available', isAvailable: true },
          { ...columns, scope: 'public', status: 'Missing', isAvailable: false },
          { ...columns, provider: 'tencent_cloud', scope: 'custom', status: 'Available', isAvailable: true },
        ] });
      });
      const before = await observed();
      const claims = await Promise.all([reserve(), reserve()]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(await observed()).toEqual(before.map(row => row.provider === account.provider
        ? { ...row, status: 'Deleting', isAvailable: false } : row));
      await restore(claims.find(Boolean)!);
      expect(await observed()).toEqual(before);

      const next = (await reserve())!;
      expect(next.snapshots).toHaveLength(2);
      await runInCloudWorkspace(identity, () => adminTx.completeCloudImageRemoval(identity));
      await restore(next);
      expect(await reserve()).toBeNull();
      expect(await observed()).toEqual(before.map(row => row.provider === account.provider
        ? { ...row, status: 'Deleted', isAvailable: false, lastSyncedAt: expect.any(Date) } : row));
    } finally {
      await runInSystemCloudWorkspaceScope(async () => {
        await db.cloudImageSnapshot.deleteMany({ where: { cloudWorkspaceId: workspaceId } });
        await db.cloudWorkspace.deleteMany({ where: { id: workspaceId } });
      });
      await db.$disconnect();
    }
  });
});
});
