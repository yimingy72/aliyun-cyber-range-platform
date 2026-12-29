import 'reflect-metadata';
import { BadRequestException, ConflictException, NotFoundException, ValidationPipe } from '@nestjs/common';

import { buildBillingTags } from '../src/admin/billing-tagging';
import { type CloudAccountContextCredentials, CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { CreateImageImportDto } from '../src/admin/dto/image-import.dto';
import { ImageCatalogService } from '../src/admin/image-catalog.service';
import { ImageImportsService } from '../src/admin/image-imports.service';
import { encryptPackedImageAssetConfig, readPackedImageAssetConfig } from '../src/admin/packed-image-asset-config';
import { readPackedImageDiagnostic } from '../src/admin/packed-image-diagnostic';
import { PackedImagesService } from '../src/admin/packed-images.service';
import { decryptPlatformImageDefaultPassword, encryptPlatformImageDefaultPassword } from '../src/admin/platform-image-password';
import { PlatformImageTagsController } from '../src/admin/platform-image-tags.controller';
import { PlatformImagesController } from '../src/admin/platform-images.controller';
import { RangeInstanceNodeActionsService } from '../src/admin/range-instance-node-actions.service';
import { SystemConfigService } from '../src/admin/system-config.service';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import {
  collectPlatformImageAssetQuery,
  getPlatformImageAssetByIdQuery,
} from '../src/database/admin-queries';
import { AdminTransactionsService, listPlatformImageAssetsQuery } from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { OperationControlService } from '../src/operations/operation-control.service';
import { createPrismaStub } from './support/prisma-stub';

describe('image-catalog-multi-region-sync', () => {
  const account = {
    provider: 'alibaba_cloud' as const, accountUid: 'fixture-account', cloudAccountContextId: 'fixture-context',
    accountUidResolved: true, defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h',
    accessKeyId: 'fixture-access-key', accessKeySecret: 'fixture-secret-key', imageImportBucket: '',
  };
  const failedRegion = 'cn-beijing';
  const emptyRegion = 'cn-shanghai';
  const regions = [account.defaultRegion, failedRegion, emptyRegion];

  afterEach(() => jest.restoreAllMocks());

  it('reconciles complete regions and retains cached records when another region page is incomplete', async () => {
    const requests: Array<{ regionId: string; pageNumber: number }> = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const p = new URL(String(input)).searchParams;
      if (p.get('Action') === 'DescribeRegions') {
        return new Response(JSON.stringify({ RequestId: 'r', Regions: { Region: regions.map(r => ({ RegionId: r, LocalName: r, RegionEndpoint: `ecs.${r}.aliyuncs.com` })) } }));
      }
      const regionId = p.get('RegionId') ?? '';
      const pageNumber = Number(p.get('PageNumber'));
      requests.push({ regionId, pageNumber });
      expect(p.get('ImageOwnerAlias')).toBe('self');
      expect(p.get('Status')).toBe('ALL');
      let images: Array<{ ImageId: string; ImageName: string; Status: string }> = [];
      let totalCount = 0;
      if (regionId === account.defaultRegion && pageNumber === 1) {
        images = [{ ImageId: 'm-shared', ImageName: 'refreshed image', Status: 'Available' }, { ImageId: 'm-new', ImageName: 'new image', Status: 'Available' }];
        totalCount = 2;
      } else if (regionId === failedRegion) {
        images = pageNumber === 1 ? Array.from({ length: 100 }, (_, i) => ({ ImageId: `m-partial-${i}`, ImageName: `p-${i}`, Status: 'Available' })) : [];
        totalCount = 101;
      }
      return new Response(JSON.stringify({ RequestId: 'i', TotalCount: totalCount, PageNumber: pageNumber, PageSize: 100, Images: { Image: images } }));
    });

    const { prisma, adminTx } = createPrismaStub();
    const service = new ImageCatalogService(prisma, { getSelectedAccountContext: jest.fn().mockResolvedValue(account) } as unknown as SystemConfigService, undefined, adminTx);

    await runInCloudWorkspace({ cloudWorkspaceId: 'fixture-workspace', provider: account.provider, accountUid: account.accountUid, cloudAccountContextId: account.cloudAccountContextId, isPlatformManager: true }, async () => {
      const seed = async (regionId: string, imageId: string) => {
        await adminTx.upsertImageSnapshots({ provider: account.provider, accountUid: account.accountUid, regionId, scope: 'custom', snapshots: [{ imageId, sourceImageName: `cached ${regionId}/${imageId}`, status: 'Available', isAvailable: true, lastSyncedAt: new Date('2026-12-01T00:00:00Z') }] });
        const [snapshot] = await prisma.cloudImageSnapshot.findMany({ where: { regionId, imageId, scope: 'custom' } });
        const asset = await collectPlatformImageAssetQuery(prisma, { snapshotId: snapshot!.id, displayName: `collected ${regionId}/${imageId}`, ownerUserId: 'fixture-owner', visibility: 'private', defaultHostName: 'retained-host', defaultPassword: 'retained-password' });
        await prisma.platformImageAsset.update({ where: { id: asset.id }, data: { enabled: true } });
        return { snapshot: snapshot!, assetId: asset.id };
      };
      const retained = await seed(account.defaultRegion, 'm-shared');
      const vanished = await seed(account.defaultRegion, 'm-vanished');
      const failed = await seed(failedRegion, 'm-shared');
      const empty = await seed(emptyRegion, 'm-shared');
      const failedSnapsBefore = await prisma.cloudImageSnapshot.findMany({ where: { regionId: failedRegion, scope: 'custom' } });
      const failedAssetBefore = await getPlatformImageAssetByIdQuery(prisma, failed.assetId);
      const retainedAssetBefore = await getPlatformImageAssetByIdQuery(prisma, retained.assetId);
      const reconcile = jest.spyOn(adminTx, 'reconcileImageSnapshots');

      const result = await service.syncCustomImages();
      expect(result.sync).toMatchObject({ syncedRegions: expect.arrayContaining([account.defaultRegion, emptyRegion]), failedRegions: [failedRegion] });
      expect(reconcile).toHaveBeenCalledTimes(2);
      expect(await prisma.cloudImageSnapshot.findUnique({ where: { id: retained.snapshot.id } })).toMatchObject({ sourceImageName: 'refreshed image', status: 'Available', isAvailable: true });
      expect(await prisma.cloudImageSnapshot.findMany({ where: { regionId: account.defaultRegion, imageId: 'm-new' } })).toEqual([expect.objectContaining({ status: 'Available', isAvailable: true })]);
      expect(await getPlatformImageAssetByIdQuery(prisma, retained.assetId)).toEqual(retainedAssetBefore);
      for (const removed of [vanished, empty]) {
        expect(await prisma.cloudImageSnapshot.findUnique({ where: { id: removed.snapshot.id } })).toMatchObject({ status: 'Missing', isAvailable: false });
        expect(await getPlatformImageAssetByIdQuery(prisma, removed.assetId)).toMatchObject({ enabled: false });
      }
      expect(await prisma.cloudImageSnapshot.findMany({ where: { regionId: failedRegion, scope: 'custom' } })).toEqual(failedSnapsBefore);
      expect(await getPlatformImageAssetByIdQuery(prisma, failed.assetId)).toEqual(failedAssetBefore);
      expect(requests).toEqual(expect.arrayContaining([{ regionId: failedRegion, pageNumber: 2 }]));
    });
  });
});

describe('image-import-workspace-selection', () => {
  const user = { id: 'author-a', username: 'author-a', role: 'user' as const };
  const scopeA = { cloudWorkspaceId: 'workspace-a', provider: 'alibaba_cloud' as const, accountUid: 'account-a' };
  const input: CreateImageImportDto = { displayName: 'Scoped import', osType: 'linux', architecture: 'x86_64', bootMode: 'BIOS', imageFormat: 'qcow2', systemDiskSize: 40, sourceFileName: 'image.qcow2', sourceSizeBytes: 4096 };

  function fixture(activeContextId: string | null = 'context-a') {
    const spaces = new Map([['workspace-a', { id: 'workspace-a', activeCloudAccountContextId: activeContextId, archivedAt: null }], ['workspace-b', { id: 'workspace-b', activeCloudAccountContextId: 'context-b', archivedAt: null }]]);
    const baseCtx = { provider: 'alibaba_cloud' as const, regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', accessKeyId: 'mock-access-key', accessKeySecret: 'mock-access-secret', status: 'ready' as const, bucketStatus: 'ready' };
    const contexts = new Map([['context-a', { ...baseCtx, id: 'context-a', cloudWorkspaceId: 'workspace-a', accountUid: 'account-a', imageImportBucket: 'mock-bucket-a', isActive: false }], ['context-b', { ...baseCtx, id: 'context-b', cloudWorkspaceId: 'workspace-b', accountUid: 'account-b', imageImportBucket: 'mock-bucket-b', isActive: true }]]);
    const db = {
      cloudWorkspace: { findUnique: jest.fn(async ({ where }: any) => spaces.get(where.id) ?? null) },
      cloudAccountContext: { findUnique: jest.fn(async ({ where }: any) => contexts.get(where.id) ?? null) },
      imageImportJob: { create: jest.fn(async ({ data }: any) => ({ id: 'mock-import-job', ...data })) },
    };
    const prisma = db as unknown as PrismaService;
    const contextService = new CloudAccountContextsService(prisma);
    const getCredentials = jest.spyOn(contextService, 'getCredentials');
    const stub = createPrismaStub();
    return { db, service: new ImageImportsService(prisma, contextService, undefined, stub.adminTx), getCredentials };
  }

  beforeEach(() => { jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected provider request')); });
  afterEach(() => { expect(globalThis.fetch).not.toHaveBeenCalled(); jest.restoreAllMocks(); });

  it('validates DTO context IDs, binds to workspace active context, and rejects missing/system/cross-workspace scopes', async () => {
    const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
    await expect(pipe.transform(input, { type: 'body', metatype: CreateImageImportDto })).resolves.toMatchObject(input);
    for (const bad of [null, '', ' ']) {
      await expect(pipe.transform({ ...input, cloudContextId: bad }, { type: 'body', metatype: CreateImageImportDto })).rejects.toMatchObject({ status: 400 });
    }

    const { db, service, getCredentials } = fixture();
    const res = await runInCloudWorkspace(scopeA, () => service.createUpload(input, user));
    expect(new URL(res.upload.url).hostname).toBe('mock-bucket-a.oss-cn-hangzhou.aliyuncs.com');
    expect(res.upload.url).not.toContain('mock-access-secret');
    expect(db.imageImportJob.create).toHaveBeenCalledWith({ data: expect.objectContaining({ cloudAccountContextId: 'context-a', cloudAccountUid: 'account-a', ownerUserId: user.id }) });

    await expect(service.createUpload(input, user)).rejects.toBeInstanceOf(BadRequestException);
    await expect(runInSystemCloudWorkspaceScope(() => service.createUpload(input, user))).rejects.toBeInstanceOf(BadRequestException);
    await expect(runInCloudWorkspace(scopeA, () => fixture(null).service.createUpload(input, user))).rejects.toBeInstanceOf(BadRequestException);
    await expect(runInCloudWorkspace(scopeA, () => service.createUpload({ ...input, cloudContextId: 'context-b' }, user))).rejects.toBeInstanceOf(NotFoundException);
    await expect(runInCloudWorkspace(scopeA, () => service.createUpload({ ...input, cloudContextId: 'context-a' }, user))).resolves.toMatchObject({ job: { cloudAccountContextId: 'context-a' } });
    await expect(runInCloudWorkspace(scopeA, () => fixture(null).service.createUpload({ ...input, cloudContextId: 'context-a' }, user))).rejects.toBeInstanceOf(BadRequestException);
    expect(getCredentials).toHaveBeenCalled();
  });
});

describe('image-tags-confirmation', () => {
  const workspace = { cloudWorkspaceId: 'tag-fixture-space', provider: 'alibaba_cloud' as const, accountUid: '100001' };
  const meta = { cloudWorkspaceId: workspace.cloudWorkspaceId, isPlatformManager: false, selectedCloudWorkspaceId: null };
  const admin = { ...meta, id: 'tag-admin', username: 'tag-admin', role: 'admin' as const };
  const owner = { ...meta, id: 'tag-owner', username: 'tag-owner', role: 'user' as const };
  const other = { ...meta, id: 'tag-other', username: 'tag-other', role: 'user' as const };
  const req = (u: { id: string; username: string; role: 'admin' | 'user' } = owner): AuthenticatedPlatformRequest => ({ headers: {}, adminUser: u, authContext: { user: u, source: 'mcp', oauthClientId: 'mcp-gateway' } });
  const confirmed = (r: AuthenticatedPlatformRequest, info: { confirmationId: string; idempotencyKey: string }) => ({ ...r, headers: { 'x-confirmation-id': info.confirmationId, 'x-idempotency-key': info.idempotencyKey } });

  async function required(action: () => unknown) {
    try { await action(); throw new Error('Expected confirmation'); }
    catch (error) {
      expect(error).toBeInstanceOf(ConflictException);
      const r = (error as ConflictException).getResponse() as { code: string; confirmationId: string; idempotencyKey: string };
      expect(r.code).toBe('CONFIRMATION_REQUIRED');
      return r;
    }
  }

  it('enforces MCP confirmation, idempotent replay, password redaction, owner/admin RBAC, and delete race conflicts', async () => runInCloudWorkspace(workspace, async () => {
    const { prisma, adminTx } = createPrismaStub();
    for (const u of [admin, owner, other]) await prisma.platformUser.create({ data: { ...u, loginUsername: u.username, passwordHash: 'mock' } });
    const service = new ImageCatalogService(prisma, { getAccountContext: async () => ({ provider: 'alibaba_cloud', accountUid: '100001', defaultRegion: 'cn-hangzhou' }) } as unknown as SystemConfigService, undefined, adminTx);
    const operation = new OperationControlService(prisma, adminTx);
    const definitions = new PlatformImageTagsController(service, operation);
    const assets = new PlatformImagesController(service, operation);
    await adminTx.upsertImageSnapshots({ provider: 'alibaba_cloud', accountUid: '100001', regionId: 'cn-hangzhou', scope: 'custom', snapshots: [{ imageId: 'm-owned', sourceImageName: 'owned', status: 'Available', isAvailable: true, lastSyncedAt: new Date() }] });
    const [source] = await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'm-owned' } });
    const assetId = (await collectPlatformImageAssetQuery(prisma, { snapshotId: source!.id, displayName: 'owned-private', ownerUserId: owner.id, visibility: 'private', defaultPassword: 'hidden-test-secret' })).id;

    // Create global tag with confirmation & replay
    const createInfo = await required(() => definitions.create(req(admin), { name: 'Web' }));
    expect(await prisma.platformImageTag.findMany()).toEqual([]);
    const createReplay = confirmed(req(admin), createInfo);
    const created = (await definitions.create(createReplay, { name: 'Web' })) as any;
    expect(created).toMatchObject({ result: { name: 'Web' } });
    await definitions.create(createReplay, { name: 'Web' });
    expect(await prisma.platformImageTag.findMany()).toHaveLength(1);
    await expect(definitions.create(req(other), { name: 'Other' })).rejects.toThrow('Admin access');
    await expect(definitions.create(req(admin), { name: 'ＷＥＢ' })).rejects.toThrow('已存在');

    const tagId = created.result.id as string;
    const setSpy = jest.spyOn(prisma.platformImageAsset, 'update');
    const setInfo = await required(() => assets.setTags(req(owner), assetId, { tagIds: [tagId] }));
    expect(setSpy).not.toHaveBeenCalled();
    await expect(assets.setTags(confirmed(req(owner), setInfo), assetId, { tagIds: [] })).rejects.toThrow('does not match');
    await expect(assets.setTags(confirmed(req(other), setInfo), assetId, { tagIds: [tagId] })).rejects.toThrow('does not match');
    const setRes = await assets.setTags(confirmed(req(owner), setInfo), assetId, { tagIds: [tagId] });
    expect(JSON.stringify(setRes)).not.toContain('hidden-test-secret');
    await assets.setTags(confirmed(req(owner), setInfo), assetId, { tagIds: [tagId] });
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect((await getPlatformImageAssetByIdQuery(prisma, assetId))!.tags.map(t => t.id)).toEqual([tagId]);

    await expect(assets.setTags(req(other), assetId, { tagIds: [tagId] })).rejects.toBeInstanceOf(NotFoundException);
    await expect(assets.setTags(req(owner), assetId, { tagIds: ['unknown'] })).rejects.toThrow('不存在');

    // Race P2025 conflict
    setSpy.mockRejectedValueOnce({ code: 'P2025' } as never);
    await expect(service.setPlatformAssetTags(assetId, { tagIds: [tagId] }, owner)).rejects.toThrow('已被删除');

    // Confirmed admin tag deletion clears associations, audits, and revalidates rights
    await expect(definitions.remove(req(owner), tagId)).rejects.toThrow('Admin access');
    const delInfo1 = await required(() => definitions.remove(req(admin), tagId));
    await expect(definitions.remove(confirmed(req({ ...admin, role: 'user' }), delInfo1), tagId)).rejects.toThrow('Admin access');
    const delInfo = await required(() => definitions.remove(req(admin), tagId));
    await expect(runInCloudWorkspace({ ...workspace, cloudWorkspaceId: 'other-space' }, () => definitions.remove(confirmed(req(admin), delInfo), tagId))).rejects.toThrow('does not match');
    await expect(definitions.remove(confirmed(req(admin), delInfo), tagId)).resolves.toMatchObject({ result: { removed: true, platformImageTagId: tagId } });
    expect((await getPlatformImageAssetByIdQuery(prisma, assetId))!.tags).toEqual([]);
    expect(await prisma.operationAuditEvent.findMany({ where: { toolName: 'platform_image_tag_delete', phase: 'succeeded', targetId: tagId } })).toHaveLength(1);
    await expect(service.deletePlatformImageTag('unknown', admin)).rejects.toBeInstanceOf(NotFoundException);
  }));
});

describe('packed-image-recovery', () => {
  const context: CloudAccountContextCredentials = { id: 'ctx-owned', provider: 'alibaba_cloud', accountUid: '123456', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', accessKeyId: 'synthetic-ak', accessKeySecret: 'synthetic-sk', imageImportBucket: '', status: 'ready' };
  const source = { cloudAccountContextId: context.id, cloudAccountUid: context.accountUid, regionId: context.regionId, ownerUserId: 'owner', sourceRangeInstanceId: 'range-source', sourceHostKey: 'host', sourceInstanceId: 'i-source' };
  const payload = { displayName: 'original display', defaultHostName: 'original-host', defaultPassword: 'Synthetic-Password-123!', description: 'original description' };
  const identity = { ...source, id: 'artifact-source', cloudProvider: context.provider, cloudWorkspaceId: 'legacy-unbound', sourceDiskIds: ['d-source'] };

  let stub: ReturnType<typeof createPrismaStub>;
  let prisma: PrismaService;
  let credentials: jest.Mock;
  let service: PackedImagesService;
  let nodes: RangeInstanceNodeActionsService;
  let rangeId: string;
  let cloudImage: any;
  let calls: string[];
  let loseCreateResponse: boolean;
  let rejectCreate: boolean;
  let auditRejection: boolean;
  const origCloudKey = process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
  const origImageKey = process.env.PLATFORM_IMAGE_SECRET_KEY;

  beforeEach(async () => {
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = '12'.repeat(32);
    process.env.PLATFORM_IMAGE_SECRET_KEY = 'synthetic-image-key';
    stub = createPrismaStub();
    prisma = stub.prisma;
    calls = []; cloudImage = null; loseCreateResponse = false; rejectCreate = false; auditRejection = false;
    credentials = jest.fn().mockResolvedValue(context);
    service = new PackedImagesService(prisma, { getCredentials: credentials } as unknown as CloudAccountContextsService, undefined, stub.adminTx);
    const account = { provider: context.provider, accountUid: context.accountUid, cloudAccountContextId: context.id, accountUidResolved: true, defaultRegion: context.regionId, defaultZoneId: context.zoneId, accessKeyId: context.accessKeyId, accessKeySecret: context.accessKeySecret, imageImportBucket: '' };
    nodes = new RangeInstanceNodeActionsService(prisma, { getAccountContextById: async () => account, getExecutionAccountContext: async () => account } as unknown as SystemConfigService, service);
    rangeId = (await prisma.rangeInstance.create({ data: { name: 'source', createdBy: 'owner', ownerUserId: 'owner', status: 'running', resourceSummary: { mode: 'opentofu', hostIds: { host: 'i-source' }, executionContext: { cloudAccountContextId: context.id, cloudAccountUid: context.accountUid, regionId: context.regionId } } as never } })).id;
    jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const q = new URL(String(input)).searchParams;
      const action = q.get('Action')!; calls.push(action);
      let body: any = { RequestId: 'synthetic-request' };
      if (action === 'DescribeDisks') body = { ...body, TotalCount: 1, Disks: { Disk: [{ DiskId: 'd-source' }] } };
      if (action === 'DescribeAutoSnapshotPolicyEx') body = { ...body, TotalCount: 0, AutoSnapshotPolicies: { AutoSnapshotPolicy: [] } };
      if (action === 'CreateImage') {
        const artifact = (await prisma.packedImageArtifact.findMany())[0]!;
        expect(artifact.assetConfigCiphertext).toBeTruthy();
        expect(artifact.assetConfigCiphertext).not.toContain(payload.defaultPassword);
        expect(q.get('ImageName')).toBe(`range-pack-${artifact.id}`);
        if (rejectCreate) return new Response(JSON.stringify({ Code: 'InvalidImageName.Malformed', RequestId: 'rejected-request' }), { status: 400 });
        cloudImage = { ImageId: 'm-packed', ImageName: 'cloud display changed', Status: 'Available', Tags: { Tag: Object.entries(buildBillingTags({ billingScope: 'user', ownerUserId: artifact.ownerUserId, platformPackedImageArtifactId: artifact.id, billingStartAt: artifact.createdAt })).map(([TagKey, TagValue]) => ({ TagKey, TagValue })) }, DiskDeviceMappings: { DiskDeviceMapping: [{ SnapshotId: 's-packed' }] } };
        if (loseCreateResponse) throw new Error('synthetic connection lost after submission');
        body = { ...body, ImageId: cloudImage.ImageId };
      }
      if (action === 'LookupEvents') {
        const artifact = (await prisma.packedImageArtifact.findMany())[0]!;
        body = { ...body, StartTime: q.get('StartTime'), EndTime: q.get('EndTime'), Events: auditRejection ? [{ eventId: 'audit-event', eventTime: artifact.createdAt.toISOString().replace(/\.\d{3}Z$/, 'Z'), eventName: 'CreateImage', serviceName: 'Ecs', eventType: 'ApiCall', recipientAccountId: context.accountUid, acsRegion: context.regionId, requestId: 'original-rejected-request', errorCode: 'InvalidImageName.Malformed', requestParameters: { ClientToken: artifact.id, InstanceId: artifact.sourceInstanceId } }] : [] };
      }
      if (action === 'DescribeImages') body = { ...body, TotalCount: cloudImage ? 1 : 0, Images: { Image: cloudImage ? [cloudImage] : [] } };
      if (action === 'DescribeSnapshots') {
        const artifact = (await prisma.packedImageArtifact.findMany())[0]!;
        const rows = q.has('SnapshotIds') ? [{ SnapshotId: 's-packed', SourceDiskId: 'd-source', RegionId: context.regionId, CreationTime: artifact.createdAt.toISOString(), Usage: 'image', Tags: { Tag: [] } }] : [];
        body = { ...body, TotalCount: rows.length, Snapshots: { Snapshot: rows } };
      }
      return new Response(JSON.stringify(body), { status: 200 });
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (origCloudKey === undefined) delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY; else process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = origCloudKey;
    if (origImageKey === undefined) delete process.env.PLATFORM_IMAGE_SECRET_KEY; else process.env.PLATFORM_IMAGE_SECRET_KEY = origImageKey;
  });

  it('holds submission lease at INSERT boundary and restores private asset after crash despite source/AK changes', async () => {
    const origCreate = prisma.packedImageArtifact.create.bind(prisma.packedImageArtifact);
    jest.spyOn(prisma.packedImageArtifact, 'create').mockImplementationOnce((async (args: any) => {
      const artifact = await origCreate(args);
      expect(await stub.adminTx.claimPackedImageArtifact(artifact.id, 'racing-worker', new Date(Date.now() + 60_000))).toBe(false);
      return artifact;
    }) as any);
    const a0 = await service.begin({ ...source, sourceRangeInstanceId: rangeId }, context);
    await service.endSubmission(a0.id, a0.submissionToken);
    expect(await stub.adminTx.claimPackedImageArtifact(a0.id, 'after-sub', new Date(Date.now() + 60_000))).toBe(true);
    await prisma.packedImageArtifact.deleteMany();

    const origWithClaim = AdminTransactionsService.prototype.withPackedImageArtifactClaim;
    let crash = true;
    jest.spyOn(AdminTransactionsService.prototype, 'withPackedImageArtifactClaim').mockImplementation(async function (this: AdminTransactionsService, id, token, work) {
      const row = await prisma.packedImageArtifact.findUnique({ where: { id } });
      if (crash && row?.imageId && !row.sourceSnapshotId) { crash = false; throw new Error('synthetic exit before asset tx'); }
      return origWithClaim.call(this, id, token, work);
    });
    await expect(nodes.run(rangeId, 'host', 'pack-image', payload, { id: 'packing-admin', role: 'admin' })).rejects.toThrow('打包结果未完整确认');
    const artifact = (await prisma.packedImageArtifact.findMany())[0]!;
    await prisma.rangeInstance.update({ where: { id: rangeId }, data: { name: 'changed' } });
    credentials.mockResolvedValue({ ...context, accessKeyId: 'rotated-ak', accessKeySecret: 'rotated-sk' });
    const restarted = new PackedImagesService(prisma, { getCredentials: credentials } as unknown as CloudAccountContextsService, undefined, stub.adminTx);
    await Promise.all([restarted.refresh(artifact.id), restarted.refresh(artifact.id)]);
    const [asset] = await listPlatformImageAssetsQuery(prisma);
    expect(asset).toMatchObject({ displayName: payload.displayName, creatorUserId: 'packing-admin', ownerUserId: 'owner', visibility: 'private', imageId: 'm-packed', enabled: true });
    expect(decryptPlatformImageDefaultPassword(asset!.defaultPassword)).toBe(payload.defaultPassword);
    expect(await prisma.billingLedgerResource.findMany()).toHaveLength(2);
    expect(calls.filter(a => a === 'CreateImage')).toHaveLength(1);
  });

  it('recovers lost responses by tags or official audit rejection, enforces owner/workspace task isolation, and handles rejections & snapshot blocks', async () => {
    loseCreateResponse = true;
    await expect(nodes.run(rangeId, 'host', 'pack-image', payload, { id: 'owner', role: 'user' })).rejects.toThrow('未完整确认');
    const [task] = await service.listTasks({ id: 'owner', role: 'user' }, rangeId);
    expect(task).toMatchObject({ state: 'unconfirmed', displayName: payload.displayName, imageId: null, canVerify: true });
    expect(JSON.stringify(task)).not.toMatch(/defaultPassword|assetConfigCiphertext|leaseToken|Synthetic-Password/);
    await expect(service.begin({ ...source, sourceRangeInstanceId: rangeId }, context)).rejects.toThrow('尚未确认');
    expect(await service.verifyTask(task.id, { id: 'owner', role: 'user' })).toMatchObject({ id: task.id, state: 'available', imageId: 'm-packed', canVerify: false });
    expect(calls.filter(a => a === 'CreateImage')).toHaveLength(1);

    // Owner/workspace isolation & foreign asset non-takeover
    expect(await service.listTasks({ id: 'other', role: 'user' })).toEqual([]);
    await expect(service.verifyTask(task.id, { id: 'other', role: 'user' })).rejects.toThrow('无权访问');
    await runInCloudWorkspace({ cloudWorkspaceId: 'other-space', provider: 'alibaba_cloud', accountUid: context.accountUid }, async () => {
      expect(await service.listTasks({ id: 'admin', role: 'admin' })).toEqual([]);
    });

    // Incomplete snapshot bindings on creating artifact -> blocked, then recovers
    await prisma.packedImageArtifact.update({ where: { id: task.id }, data: { status: 'creating', backingSnapshotIds: [] } });
    const mapping = cloudImage.DiskDeviceMappings;
    cloudImage.DiskDeviceMappings = {};
    expect(await service.verifyTask(task.id, { id: 'owner', role: 'user' })).toMatchObject({ state: 'blocked', diagnostic: { phase: 'snapshot_verify', cloudErrorCode: 'SnapshotBindingsIncomplete' } });
    cloudImage.DiskDeviceMappings = mapping;
    expect(await service.verifyTask(task.id, { id: 'owner', role: 'user' })).toMatchObject({ state: 'available' });

    // Audit rejection recovery for lost response with no cloud image
    await prisma.packedImageArtifact.deleteMany();
    auditRejection = true;
    await expect(nodes.run(rangeId, 'host', 'pack-image', payload, { id: 'owner', role: 'user' })).rejects.toThrow('未完整确认');
    cloudImage = null;
    const [a2] = await prisma.packedImageArtifact.findMany();
    await service.refresh(a2!.id);
    expect(await prisma.packedImageArtifact.findUnique({ where: { id: a2!.id } })).toMatchObject({ status: 'failed', imageId: null });

    // Explicit rejection is terminal & missing encryption key fails before CreateImage
    await prisma.packedImageArtifact.deleteMany();
    loseCreateResponse = false; rejectCreate = true;
    await expect(nodes.run(rangeId, 'host', 'pack-image', payload, { id: 'owner', role: 'user' })).rejects.toThrow('明确拒绝');
    const [a3] = await prisma.packedImageArtifact.findMany();
    expect(readPackedImageDiagnostic(a3!.errorMessage)).toMatchObject({ phase: 'create_image', cloudErrorCode: 'InvalidImageName.Malformed', cloudRequestId: 'rejected-request' });

    delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
    await expect(nodes.run(rangeId, 'host', 'pack-image', payload, { id: 'owner', role: 'user' })).rejects.toThrow('ENCRYPTION_KEY');
  });

  it('authenticates every frozen identity field in encrypted asset config and inherits single-instance password', async () => {
    const cfg = { ...payload, defaultPassword: encryptPlatformImageDefaultPassword(payload.defaultPassword) };
    const ct = encryptPackedImageAssetConfig(identity, cfg);
    expect(readPackedImageAssetConfig(identity, ct)).toEqual(cfg);
    for (const key of ['id', 'cloudProvider', 'cloudWorkspaceId', 'cloudAccountContextId', 'cloudAccountUid', 'regionId', 'ownerUserId', 'sourceRangeInstanceId', 'sourceHostKey', 'sourceInstanceId']) {
      expect(() => readPackedImageAssetConfig({ ...identity, [key]: 'foreign' }, ct)).toThrow('无法验证或解密');
    }
    expect(() => readPackedImageAssetConfig({ ...identity, sourceDiskIds: ['d-foreign'] }, ct)).toThrow('无法验证或解密');
    expect(readPackedImageAssetConfig(identity, null)).toBeNull();

    await prisma.rangeInstance.update({ where: { id: rangeId }, data: { instanceMode: 'single', singleInstanceConfig: { hostKey: 'host', hostName: null, cloudAccountContextId: context.id, cloudAccountUid: context.accountUid, regionId: context.regionId } as never, runtimeCredentials: { host: { username: 'root', password: 'Original-Synthetic-123!' } } } });
    const res = await nodes.runSingleInstanceAction(rangeId, 'pack-image', { displayName: '【亭训营】破茧-GitLab new' }, { id: 'owner', role: 'user' });
    expect(res).toMatchObject({ defaultPassword: 'Original-Synthetic-123!', platformImageAsset: { displayName: '【亭训营】破茧-GitLab new', defaultHostName: null } });
  });
});
