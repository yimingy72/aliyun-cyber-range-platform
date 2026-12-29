import { PackedImagesService } from '../src/admin/packed-images.service';
import { type CloudAccountContextCredentials, CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { type SessionUserProfile } from '../src/auth/admin-auth.types';
import { buildBillingTags } from '../src/admin/billing-tagging';
import {
  collectPlatformImageAssetQuery,
  createBillingLedgerResourceQuery,
  getPlatformImageAssetByIdQuery,
} from '../src/database/admin-queries';
import { createPrismaStub } from './support/prisma-stub';

const context: CloudAccountContextCredentials = { id: 'ctx-owned', provider: 'alibaba_cloud', accountUid: '123456', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', accessKeyId: 'mock-ak', accessKeySecret: 'mock-sk', imageImportBucket: '', status: 'ready' };
const owner = { id: 'owner', role: 'user' } as SessionUserProfile;

describe('Owned packed-image lifecycle', () => {
  let stub: ReturnType<typeof createPrismaStub>;
  let prisma: ReturnType<typeof createPrismaStub>['prisma'];
  let service: PackedImagesService;
  let artifactId: string;
  let sourceId: string;
  let assetId: string;
  let image: any;
  let snapshots: Map<string, any>;
  let calls: URLSearchParams[];
  let imageDeleteResponse: Record<string, string> | null;
  let failSnapshot: string | null;
  let contradictorySnapshot: string | null;
  let sharedSnapshot: string | null;
  let credentials: jest.Mock;

  beforeEach(async () => {
    stub = createPrismaStub();
    prisma = stub.prisma;
    credentials = jest.fn().mockResolvedValue(context);
    service = new PackedImagesService(prisma, { getCredentials: credentials } as unknown as CloudAccountContextsService, undefined, stub.adminTx);
    calls = []; imageDeleteResponse = null; failSnapshot = null; contradictorySnapshot = null; sharedSnapshot = null; snapshots = new Map(); image = null;
    jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const p = new URL(String(input)).searchParams; calls.push(p);
      const action = p.get('Action');
      let body: any = { RequestId: 'mock-request' };
      if (action === 'DescribeDisks') body = { ...body, TotalCount: 2, Disks: { Disk: [{ DiskId: 'd-system' }, { DiskId: 'd-data' }] } };
      if (action === 'DescribeImages') {
        expect(p.get('Status')).toBe('ALL');
        const sid = p.get('SnapshotId');
        const items = sid ? (image && image.DiskDeviceMappings.DiskDeviceMapping.some((i: any) => i.SnapshotId === sid) ? [image] : []) : (image ? [image] : []);
        if (sid && sid === sharedSnapshot) items.push({ ImageId: 'm-shared-external', Status: 'Available' });
        body = { ...body, TotalCount: items.length, Images: { Image: items } };
      }
      if (action === 'DescribeSnapshots') {
        const sid = JSON.parse(p.get('SnapshotIds')!)[0];
        const items = snapshots.has(sid) ? [snapshots.get(sid)] : [];
        body = { ...body, TotalCount: items.length, Snapshots: { Snapshot: sid === contradictorySnapshot ? [] : items } };
      }
      if (action === 'TagResources') {
        expect(p.get('ResourceType')).toBe('snapshot');
        const snapshot = snapshots.get(p.get('ResourceId.1')!);
        snapshot.Tags = { Tag: [] };
        for (let n = 1; p.has(`Tag.${n}.Key`); n++) snapshot.Tags.Tag.push({ TagKey: p.get(`Tag.${n}.Key`), TagValue: p.get(`Tag.${n}.Value`) });
      }
      if (action === 'DeleteImage') {
        expect(p.get('Force')).toBe('false');
        if (imageDeleteResponse) return new Response(JSON.stringify(imageDeleteResponse), { status: 200 });
        image = null;
      }
      if (action === 'DeleteSnapshot') {
        expect(p.get('Force')).toBe('false');
        const sid = p.get('SnapshotId')!;
        if (sid === failSnapshot) return new Response(JSON.stringify({ Code: 'Mock.DeleteFailure' }), { status: 200 });
        snapshots.delete(sid);
      }
      return new Response(JSON.stringify(body), { status: 200 });
    });
    const artifact = await service.begin({ cloudAccountContextId: context.id, cloudAccountUid: context.accountUid, regionId: context.regionId, ownerUserId: owner.id, sourceRangeInstanceId: 'range-new', sourceHostKey: 'ecs-new', sourceInstanceId: 'i-new' }, context);
    artifactId = artifact.id;
    const tags = buildBillingTags({ billingScope: 'user', ownerUserId: owner.id, platformPackedImageArtifactId: artifact.id, billingStartAt: artifact.createdAt });
    image = { ImageId: 'm-owned-new', ImageName: 'new-packed-image', Status: 'Creating', Tags: { Tag: Object.entries(tags).map(([TagKey, TagValue]) => ({ TagKey, TagValue })) }, DiskDeviceMappings: { DiskDeviceMapping: [{ SnapshotId: 's-system' }, { SnapshotId: 's-data' }] } };
    for (const [sid, disk] of [['s-system', 'd-system'], ['s-data', 'd-data']]) snapshots.set(sid, { SnapshotId: sid, SourceDiskId: disk, RegionId: context.regionId, CreationTime: artifact.createdAt.toISOString(), Usage: 'image', Tags: { Tag: [] } });
    await stub.adminTx.upsertImageSnapshots({ provider: context.provider, accountUid: context.accountUid, regionId: context.regionId, scope: 'custom', snapshots: [{ imageId: image.ImageId, sourceImageName: image.ImageName, status: 'Creating', isAvailable: false, lastSyncedAt: new Date() }] });
    sourceId = (await prisma.cloudImageSnapshot.findMany({ where: { imageId: image.ImageId } }))[0]!.id;
    assetId = (await collectPlatformImageAssetQuery(prisma, { snapshotId: sourceId, displayName: 'packed', defaultHostName: 'original-packed-host', ownerUserId: owner.id, visibility: 'private' })).id;
    await prisma.platformImageAsset.update({ where: { id: assetId }, data: { enabled: false } });
    await service.updateClaimed(artifact.id, artifact.submissionToken, { imageId: image.ImageId, sourceSnapshotId: sourceId, platformImageAssetId: assetId, status: 'creating' });
    await service.endSubmission(artifact.id, artifact.submissionToken);
    await service.upsertLedger((await prisma.packedImageArtifact.findUnique({ where: { id: artifact.id } })) as any, image.ImageId, 'image');
  });
  afterEach(() => jest.restoreAllMocks());

  const deletes = () => calls.filter(p => p.get('Action')?.startsWith('Delete')).map(p => p.get('Action'));
  async function ready() {
    image.Status = 'Available';
    await service.refresh(artifactId);
    expect(await prisma.packedImageArtifact.findUnique({ where: { id: artifactId } })).toMatchObject({ status: 'available' });
  }

  it('waits for every source disk, inherits source ECS billing provenance, and preserves existing ledgers on recollect', async () => {
    const sourceLedger = await createBillingLedgerResourceQuery(prisma, { cloudAccountUid: context.accountUid, regionId: context.regionId, cloudResourceId: 'i-new', cloudResourceType: 'ecs', billingScope: 'user', ownerUserId: owner.id, rangeInstanceId: 'range-new', singleInstanceBatchId: 'batch-owned', sourceProvisionJobId: 'job-successful-source', billingStartAt: new Date(), tagsSnapshot: {} });
    image.DiskDeviceMappings.DiskDeviceMapping = [{ SnapshotId: 's-system' }];
    await service.refresh(artifactId);
    expect((await prisma.packedImageArtifact.findUnique({ where: { id: artifactId } }))!.backingSnapshotIds).toEqual([]);
    expect((await getPlatformImageAssetByIdQuery(prisma, assetId))!.enabled).toBe(false);

    image.DiskDeviceMappings.DiskDeviceMapping.push({ SnapshotId: 's-data' });
    await ready();
    expect((await getPlatformImageAssetByIdQuery(prisma, assetId))!.enabled).toBe(true);
    const packedLedger = (await prisma.billingLedgerResource.findMany()).filter(r => ['image', 'snapshot'].includes(r.cloudResourceType));
    expect(packedLedger).toHaveLength(3);
    expect(packedLedger.every(r => r.singleInstanceBatchId === 'batch-owned' && r.sourceProvisionJobId === 'job-successful-source')).toBe(true);

    // Releasing source ECS does not release snapshot ledgers
    await prisma.billingLedgerResource.update({ where: { id: sourceLedger.id }, data: { releasedAt: new Date() } });
    expect((await prisma.billingLedgerResource.findMany()).filter(r => r.cloudResourceType === 'snapshot').every(r => r.releasedAt === null)).toBe(true);

    // Recollect preserves billing ownership without creating duplicate ledgers
    await prisma.platformImageAsset.delete({ where: { id: assetId } });
    const createLedger = jest.spyOn(prisma.billingLedgerResource, 'create');
    const restored = await service.restoreAsset(artifactId, sourceId, 'recollected');
    expect(restored.ownerUserId).toBe(owner.id);
    expect(createLedger).not.toHaveBeenCalled();
  });

  it('reclaims owned image & snapshots with Force=false, resumes after snapshot failure, waits for catalog deletion, and handles rejected/accepted deletes', async () => {
    await ready();
    failSnapshot = 's-data';
    await expect(service.cleanup(sourceId, owner)).rejects.toThrow('云资源清理未确认');
    expect(await prisma.packedImageArtifact.findUnique({ where: { id: artifactId } })).toMatchObject({ status: 'deleting', deletedSnapshotIds: ['s-system'] });
    expect((await getPlatformImageAssetByIdQuery(prisma, assetId))!.enabled).toBe(false);
    contradictorySnapshot = 's-data'; failSnapshot = null;
    await expect(service.cleanup(sourceId, owner)).rejects.toThrow();
    contradictorySnapshot = null;
    const res = await service.cleanup(sourceId, owner);
    expect(res).toMatchObject({ removed: true, status: 'deleted', deletedSnapshotIds: ['s-system', 's-data'] });
    expect(deletes().filter(a => a === 'DeleteImage')).toHaveLength(1);
    expect((await prisma.billingLedgerResource.findMany()).every(r => r.releasedAt)).toBe(true);
    const beforeCount = calls.length;
    expect(await service.cleanup(sourceId, owner)).toEqual(res);
    expect(calls.length).toBe(beforeCount);
  });

  it('waits for catalog deletion, restores rejected image delete, repairs ledger release on retry, and serializes claims', async () => {
    await ready();
    imageDeleteResponse = { Code: 'OperationDenied' };
    await expect(service.cleanup(sourceId, owner)).rejects.toThrow();
    expect(await prisma.cloudImageSnapshot.findUnique({ where: { id: sourceId } })).toMatchObject({ status: 'Available', isAvailable: true });
    expect(await getPlatformImageAssetByIdQuery(prisma, assetId)).toMatchObject({ enabled: true });

    imageDeleteResponse = { RequestId: 'accepted' };
    await expect(service.cleanup(sourceId, owner)).rejects.toThrow();
    await expect(service.cleanup(sourceId, owner)).rejects.toThrow();
    expect(deletes()).toEqual(['DeleteImage', 'DeleteImage']);

    // Claim serialization
    await stub.adminTx.claimPackedImageArtifact(artifactId, 'other-worker', new Date(Date.now() + 60_000));
    await expect(service.cleanup(sourceId, owner)).rejects.toThrow('正在验证或清理');
    await stub.adminTx.releasePackedImageArtifactClaim(artifactId, 'wrong-token');
    await expect(service.cleanup(sourceId, owner)).rejects.toThrow();
    await stub.adminTx.releasePackedImageArtifactClaim(artifactId, 'other-worker');

    // Ledger write failure recovers on retry
    image = null;
    const origUpdate = prisma.billingLedgerResource.update.bind(prisma.billingLedgerResource);
    let failOnce = true;
    const spy = jest.spyOn(prisma.billingLedgerResource, 'update').mockImplementation((async (args: any) => {
      if (args.data?.releasedAt && failOnce) { failOnce = false; throw new Error('mock DB unavailable'); }
      return origUpdate(args);
    }) as any);
    await expect(service.cleanup(sourceId, owner)).rejects.toThrow();
    spy.mockImplementation(origUpdate as any);
    await expect(service.cleanup(sourceId, owner)).resolves.toMatchObject({ removed: true });
    expect((await prisma.billingLedgerResource.findMany()).every(r => r.releasedAt)).toBe(true);
  });

  it.each(['foreign owner', 'foreign disk', 'foreign region', 'copied snapshot', 'shared image'])('refuses %s snapshot before deleting any cloud resource', async reason => {
    await ready();
    const snapshot = snapshots.get('s-data');
    if (reason === 'foreign owner') snapshot.Tags.Tag.find((t: any) => t.TagKey === 'PlatformUserId').TagValue = 'other-owner';
    if (reason === 'foreign disk') snapshot.SourceDiskId = 'd-external';
    if (reason === 'foreign region') snapshot.RegionId = 'cn-beijing';
    if (reason === 'copied snapshot') snapshot.SourceSnapshotId = 's-external';
    if (reason === 'shared image') sharedSnapshot = 's-data';
    await expect(service.cleanup(sourceId, owner)).rejects.toThrow();
    expect(deletes()).toEqual([]);
  });

  it('rejects incomplete mappings, account/owner mismatches, duplicate pack begins, and preserves ledgers when snapshot tagging fails', async () => {
    await expect(service.begin({ cloudAccountContextId: context.id, cloudAccountUid: context.accountUid, regionId: context.regionId, ownerUserId: owner.id, sourceRangeInstanceId: 'range-new', sourceHostKey: 'ecs-new', sourceInstanceId: 'i-new' }, context)).rejects.toThrow('尚未确认');

    const origFetch = (globalThis.fetch as jest.Mock).getMockImplementation()!;
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) =>
      new URL(String(input)).searchParams.get('Action') === 'TagResources' ? new Response(JSON.stringify({ Code: 'Forbidden' }), { status: 403 }) : origFetch(input, init));
    await service.refresh(artifactId);
    expect(await prisma.packedImageArtifact.findUnique({ where: { id: artifactId } })).toMatchObject({ status: 'creating', backingSnapshotIds: ['s-system', 's-data'] });
    expect((await prisma.billingLedgerResource.findMany()).filter(r => r.cloudResourceType === 'snapshot')).toHaveLength(2);

    jest.spyOn(globalThis, 'fetch').mockImplementation(origFetch);
    await ready();
    credentials.mockResolvedValue({ ...context, accountUid: 'other-account' });
    await expect(service.cleanup(sourceId, owner)).rejects.toThrow('云账号或地域');
    await expect(service.cleanup(sourceId, { id: 'other-owner', role: 'user' } as SessionUserProfile)).rejects.toThrow('不属于');
    await expect(service.cleanup('old-image-without-manifest', { id: 'admin', role: 'admin' } as SessionUserProfile)).rejects.toThrow('旧镜像');
    expect(deletes()).toEqual([]);
  });
});
