import 'reflect-metadata';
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
import { PrismaService } from '../src/database/prisma.service';
import { OperationControlService } from '../src/operations/operation-control.service';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';
import { BadRequestException, ConflictException, NotFoundException, ValidationPipe } from '@nestjs/common';

describe('image-catalog-multi-region-sync', () => {
const account = {
  provider: 'alibaba_cloud' as const,
  accountUid: 'fixture-account',
  cloudAccountContextId: 'fixture-context',
  accountUidResolved: true,
  defaultRegion: 'cn-hangzhou',
  defaultZoneId: 'cn-hangzhou-h',
  accessKeyId: 'fixture-access-key',
  accessKeySecret: 'fixture-secret-key',
  imageImportBucket: '',
};

const failedRegion = 'cn-beijing';

const emptyRegion = 'cn-shanghai';

const regions = [account.defaultRegion, failedRegion, emptyRegion];

describe('Alibaba custom image synchronization across regions', () => {
  afterEach(() => jest.restoreAllMocks());

  it('reconciles two complete regions and retains the failed region when its second page is incomplete', async () => {
    const requests: Array<{ regionId: string; pageNumber: number }> = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const parameters = new URL(String(input)).searchParams;
      const action = parameters.get('Action');
      if (action === 'DescribeRegions') {
        return new Response(JSON.stringify({
          RequestId: 'fixture-regions',
          Regions: { Region: regions.map(regionId => ({
            RegionId: regionId,
            LocalName: regionId,
            RegionEndpoint: `ecs.${regionId}.aliyuncs.com`,
          })) },
        }));
      }
      if (action !== 'DescribeImages') throw new Error(`Unexpected cloud action ${action}`);
      const regionId = parameters.get('RegionId') ?? '';
      const pageNumber = Number(parameters.get('PageNumber'));
      requests.push({ regionId, pageNumber });
      expect(parameters.get('ImageOwnerAlias')).toBe('self');
      expect(parameters.get('Status')).toBe('ALL');
      expect(parameters.get('PageSize')).toBe('100');

      let images: Array<{ ImageId: string; ImageName: string; Status: string }>;
      let totalCount: number;
      if (regionId === account.defaultRegion && pageNumber === 1) {
        images = [
          { ImageId: 'm-shared', ImageName: 'refreshed image', Status: 'Available' },
          { ImageId: 'm-new', ImageName: 'new image', Status: 'Available' },
        ];
        totalCount = images.length;
      } else if (regionId === emptyRegion && pageNumber === 1) {
        images = [];
        totalCount = 0;
      } else if (regionId === failedRegion && (pageNumber === 1 || pageNumber === 2)) {
        images = pageNumber === 1 ? Array.from({ length: 100 }, (_, index) => ({
          ImageId: `m-partial-${index}`,
          ImageName: `partial image ${index}`,
          Status: 'Available',
        })) : [];
        totalCount = 101;
      } else {
        throw new Error(`Unexpected image page ${regionId}/${pageNumber}`);
      }
      return new Response(JSON.stringify({
        RequestId: 'fixture-images',
        TotalCount: totalCount,
        PageNumber: pageNumber,
        PageSize: 100,
        Images: { Image: images },
      }));
    });

    const repository = createMemoryAdminRepository();
    const systemConfig = {
      getSelectedAccountContext: jest.fn().mockResolvedValue(account),
    };
    const service = new ImageCatalogService(repository, systemConfig as unknown as SystemConfigService);

    await runInCloudWorkspace({
      cloudWorkspaceId: 'fixture-workspace',
      provider: account.provider,
      accountUid: account.accountUid,
      cloudAccountContextId: account.cloudAccountContextId,
      isPlatformManager: true,
    }, async () => {
      async function seed(regionId: string, imageId: string) {
        await repository.upsertImageSnapshots({
          provider: account.provider,
          accountUid: account.accountUid,
          regionId,
          scope: 'custom',
          snapshots: [{
            imageId,
            sourceImageName: `cached ${regionId}/${imageId}`,
            status: 'Available',
            isAvailable: true,
            lastSyncedAt: new Date('2026-12-01T00:00:00Z'),
          }],
        });
        const [snapshot] = await repository.listImageSnapshots({ regionId, imageId, scope: 'custom' });
        const asset = await repository.collectPlatformImageAsset({
          snapshotId: snapshot.id,
          displayName: `collected ${regionId}/${imageId}`,
          ownerUserId: 'fixture-owner',
          visibility: 'private',
          defaultHostName: 'retained-host',
          defaultPassword: 'retained-password',
        });
        await repository.setPlatformImageAssetEnabled(asset.id, true);
        return { snapshot, assetId: asset.id };
      }

      const retained = await seed(account.defaultRegion, 'm-shared');
      const vanished = await seed(account.defaultRegion, 'm-vanished');
      const failed = await seed(failedRegion, 'm-shared');
      const empty = await seed(emptyRegion, 'm-shared');
      const failedSnapshotsBefore = await repository.listImageSnapshots({ regionId: failedRegion, scope: 'custom' });
      const failedAssetBefore = await repository.getPlatformImageAssetById(failed.assetId);
      const retainedAssetBefore = await repository.getPlatformImageAssetById(retained.assetId);
      const reconcile = jest.spyOn(repository, 'reconcileImageSnapshots');

      const result = await service.syncCustomImages();

      expect(result).toMatchObject({
        snapshots: expect.any(Array),
        catalogItems: expect.any(Array),
        sync: {
          syncedRegions: expect.arrayContaining([account.defaultRegion, emptyRegion]),
          failedRegions: [failedRegion],
        },
      });
      expect(result).toHaveProperty('sync.syncedRegions.length', 2);
      expect(requests).toEqual(expect.arrayContaining([
        { regionId: account.defaultRegion, pageNumber: 1 },
        { regionId: failedRegion, pageNumber: 1 },
        { regionId: failedRegion, pageNumber: 2 },
        { regionId: emptyRegion, pageNumber: 1 },
      ]));
      expect(reconcile).toHaveBeenCalledTimes(2);
      expect(reconcile.mock.calls.map(([input]) => input.regionId).sort()).toEqual([account.defaultRegion, emptyRegion].sort());
      expect(await repository.getImageSnapshotById(retained.snapshot.id)).toMatchObject({
        sourceImageName: 'refreshed image', status: 'Available', isAvailable: true,
      });
      expect(await repository.listImageSnapshots({ regionId: account.defaultRegion, imageId: 'm-new' }))
        .toEqual([expect.objectContaining({ status: 'Available', isAvailable: true })]);
      expect(await repository.getPlatformImageAssetById(retained.assetId)).toEqual(retainedAssetBefore);
      for (const removed of [vanished, empty]) {
        expect(await repository.getImageSnapshotById(removed.snapshot.id)).toMatchObject({ status: 'Missing', isAvailable: false });
        expect(await repository.getPlatformImageAssetById(removed.assetId)).toMatchObject({ enabled: false });
      }
      expect(await repository.listImageSnapshots({ regionId: failedRegion, scope: 'custom' })).toEqual(failedSnapshotsBefore);
      expect(await repository.getPlatformImageAssetById(failed.assetId)).toEqual(failedAssetBefore);
    });
  });
});
});

describe('image-import-workspace-selection', () => {
const user = { id: 'author-a', username: 'author-a', role: 'user' as const };

const scopeA = { cloudWorkspaceId: 'workspace-a', provider: 'alibaba_cloud' as const, accountUid: 'account-a' };

const input: CreateImageImportDto = {
  displayName: 'Scoped import', osType: 'linux', architecture: 'x86_64', bootMode: 'BIOS',
  imageFormat: 'qcow2', systemDiskSize: 40, sourceFileName: 'image.qcow2', sourceSizeBytes: 4096,
};

function fixture(activeContextId: string | null = 'context-a') {
  const spaces = new Map([
    ['workspace-a', { id: 'workspace-a', activeCloudAccountContextId: activeContextId, archivedAt: null }],
    ['workspace-b', { id: 'workspace-b', activeCloudAccountContextId: 'context-b', archivedAt: null }],
  ]);
  const baseContext = {
    provider: 'alibaba_cloud' as const, regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h',
    accessKeyId: 'mock-access-key', accessKeySecret: 'mock-access-secret',
    status: 'ready' as const, bucketStatus: 'ready',
  };
  const contexts = new Map([
    ['context-a', { ...baseContext, id: 'context-a', cloudWorkspaceId: 'workspace-a', accountUid: 'account-a', imageImportBucket: 'mock-bucket-a', isActive: false }],
    ['context-b', { ...baseContext, id: 'context-b', cloudWorkspaceId: 'workspace-b', accountUid: 'account-b', imageImportBucket: 'mock-bucket-b', isActive: true }],
  ]);
  const db = {
    cloudWorkspace: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => spaces.get(where.id) ?? null) },
    cloudAccountContext: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => contexts.get(where.id) ?? null) },
    imageImportJob: { create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'mock-import-job', ...data })) },
  };
  const prisma = db as unknown as PrismaService;
  const contextService = new CloudAccountContextsService(prisma);
  const getCredentials = jest.spyOn(contextService, 'getCredentials');
  const service = new ImageImportsService(createMemoryAdminRepository(), prisma, contextService);
  return { db, service, getCredentials };
}

describe('Image import workspace context selection', () => {
  beforeEach(() => {
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected provider request'));
  });
  afterEach(() => {
    expect(globalThis.fetch).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });

  it('accepts an omitted context ID through the HTTP validation pipe', async () => {
    const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
    await expect(pipe.transform(input, { type: 'body', metatype: CreateImageImportDto })).resolves.toMatchObject(input);
  });

  it.each([null, '', ' '])('rejects an explicit invalid context ID %p with HTTP 400', async cloudContextId => {
    const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
    await expect(pipe.transform({ ...input, cloudContextId }, { type: 'body', metatype: CreateImageImportDto }))
      .rejects.toMatchObject({ status: 400 });
  });

  it('selects the fixed workspace active context without consulting the globally active context', async () => {
    const { db, service, getCredentials } = fixture();
    const result = await runInCloudWorkspace(scopeA, () => service.createUpload(input, user));

    expect(db.cloudWorkspace.findUnique).toHaveBeenNthCalledWith(1, {
      where: { id: scopeA.cloudWorkspaceId }, select: { activeCloudAccountContextId: true },
    });
    expect(getCredentials).toHaveBeenNthCalledWith(1, 'context-a', { requireReady: true, requireActive: true });
    expect(getCredentials).toHaveBeenNthCalledWith(2, 'context-a', { requireReady: true, requireActive: true, requireImageImportBucket: true });
    expect(db.cloudAccountContext.findUnique.mock.calls.every(([query]) => query.where.id === 'context-a')).toBe(true);
    expect(db.imageImportJob.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      cloudAccountContextId: 'context-a', cloudAccountUid: 'account-a', ownerUserId: user.id, creatorUserId: user.id,
    }) });
    expect(new URL(result.upload.url).hostname).toBe('mock-bucket-a.oss-cn-hangzhou.aliyuncs.com');
    expect(result.upload.url).not.toContain('mock-access-secret');
  });

  it('rejects an omitted context when there is no verified workspace scope', async () => {
    const { db, service, getCredentials } = fixture();
    await expect(service.createUpload(input, user)).rejects.toBeInstanceOf(BadRequestException);
    expect(db.cloudWorkspace.findUnique).not.toHaveBeenCalled();
    expect(getCredentials).not.toHaveBeenCalled();
    expect(db.imageImportJob.create).not.toHaveBeenCalled();
  });

  it('rejects an omitted context under system scope', async () => {
    const { db, service, getCredentials } = fixture();
    await expect(runInSystemCloudWorkspaceScope(() => service.createUpload(input, user))).rejects.toBeInstanceOf(BadRequestException);
    expect(db.cloudWorkspace.findUnique).not.toHaveBeenCalled();
    expect(getCredentials).not.toHaveBeenCalled();
    expect(db.imageImportJob.create).not.toHaveBeenCalled();
  });

  it('rejects a fixed workspace without an active context despite another global active context', async () => {
    const { db, service, getCredentials } = fixture(null);
    await expect(runInCloudWorkspace(scopeA, () => service.createUpload(input, user))).rejects.toBeInstanceOf(BadRequestException);
    expect(getCredentials).not.toHaveBeenCalled();
    expect(db.cloudAccountContext.findUnique).not.toHaveBeenCalled();
    expect(db.imageImportJob.create).not.toHaveBeenCalled();
  });

  it('retains the original credential service cross-workspace rejection for an explicit context', async () => {
    const { db, service, getCredentials } = fixture();
    await expect(runInCloudWorkspace(scopeA, () => service.createUpload({ ...input, cloudContextId: 'context-b' }, user)))
      .rejects.toBeInstanceOf(NotFoundException);
    expect(getCredentials).toHaveBeenCalledTimes(1);
    expect(getCredentials).toHaveBeenCalledWith('context-b', { requireReady: true, requireActive: true });
    expect(db.imageImportJob.create).not.toHaveBeenCalled();
  });

  it('retains explicit same-workspace context requests and their active-context checks', async () => {
    const { db, service, getCredentials } = fixture();
    await expect(runInCloudWorkspace(scopeA, () => service.createUpload({ ...input, cloudContextId: 'context-a' }, user)))
      .resolves.toMatchObject({ job: { cloudAccountContextId: 'context-a' } });
    expect(getCredentials).toHaveBeenCalledTimes(2);
    expect(db.cloudWorkspace.findUnique.mock.calls[0][0]).toEqual({ where: { id: 'workspace-a' } });

    const inactive = fixture(null);
    await expect(runInCloudWorkspace(scopeA, () => inactive.service.createUpload({ ...input, cloudContextId: 'context-a' }, user)))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(inactive.db.imageImportJob.create).not.toHaveBeenCalled();
  });
});
});

describe('image-tags-confirmation', () => {
const workspace = { cloudWorkspaceId: 'tag-fixture-space', provider: 'alibaba_cloud' as const, accountUid: '100001' };

const userMetadata = { cloudWorkspaceId: workspace.cloudWorkspaceId, isPlatformManager: false, selectedCloudWorkspaceId: null };

const admin = { ...userMetadata, id: 'tag-admin', username: 'tag-admin', role: 'admin' as const };

const owner = { ...userMetadata, id: 'tag-owner', username: 'tag-owner', role: 'user' as const };

const other = { ...userMetadata, id: 'tag-other', username: 'tag-other', role: 'user' as const };

const req = (user: { id: string; username: string; role: 'admin' | 'user' } = owner): AuthenticatedPlatformRequest => ({ headers: {}, adminUser: user, authContext: { user, source: 'mcp', oauthClientId: 'mcp-gateway' } });

async function required(action: () => unknown) {
  try { await action(); throw new Error('Expected confirmation'); }
  catch (error) {
    expect(error).toBeInstanceOf(ConflictException);
    const result = (error as ConflictException).getResponse() as { code: string; confirmationId: string; idempotencyKey: string };
    expect(result.code).toBe('CONFIRMATION_REQUIRED'); return result;
  }
}

const confirmed = (request: AuthenticatedPlatformRequest, info: { confirmationId: string; idempotencyKey: string }) => ({ ...request, headers: { 'x-confirmation-id': info.confirmationId, 'x-idempotency-key': info.idempotencyKey } });

describe('Image tag MCP confirmation and owner protection', () => {
  let repository: ReturnType<typeof createMemoryAdminRepository>;
  let service: ImageCatalogService;
  let definitions: PlatformImageTagsController;
  let assets: PlatformImagesController;
  let assetId: string;
  beforeEach(async () => runInCloudWorkspace(workspace, async () => {
    repository = createMemoryAdminRepository();
    for (const user of [admin, owner, other]) await repository.createPlatformUser({ ...user, passwordHash: 'mock' });
    service = new ImageCatalogService(repository, { getAccountContext: async () => ({ provider: 'alibaba_cloud', accountUid: '100001', defaultRegion: 'cn-hangzhou' }) } as unknown as SystemConfigService);
    const operation = new OperationControlService(repository);
    definitions = new PlatformImageTagsController(service, operation); assets = new PlatformImagesController(service, operation);
    await repository.upsertImageSnapshots({ provider: 'alibaba_cloud', accountUid: '100001', regionId: 'cn-hangzhou', scope: 'custom', snapshots: [{ imageId: 'm-owned', sourceImageName: 'owned', status: 'Available', isAvailable: true, lastSyncedAt: new Date() }] });
    const source = (await repository.listImageSnapshots({ imageId: 'm-owned' }))[0];
    assetId = (await repository.collectPlatformImageAsset({ snapshotId: source.id, displayName: 'owned-private', ownerUserId: owner.id, visibility: 'private', defaultPassword: 'hidden-test-secret' })).id;
  }));
  it('does not create a global definition before confirmation and replays the confirmed write once', async () => runInCloudWorkspace(workspace, async () => {
    const request = req(admin);
    const info = await required(() => definitions.create(request, { name: 'Web' }));
    expect(await repository.listPlatformImageTags()).toEqual([]);
    const replay = confirmed(request, info);
    expect(await definitions.create(replay, { name: 'Web' })).toMatchObject({ result: { name: 'Web' } });
    await definitions.create(replay, { name: 'Web' });
    expect(await repository.listPlatformImageTags()).toHaveLength(1);
    await expect(definitions.create(req(other), { name: 'Other' })).rejects.toThrow('Admin access');
    await expect(definitions.create(req(admin), { name: 'ＷＥＢ' })).rejects.toThrow('已存在');
  }));
  it('confirms complete association replacements and clearing without deleting global definitions or exposing passwords', async () => runInCloudWorkspace(workspace, async () => {
    const tag = await service.createPlatformImageTag({ name: 'Web' }, admin);
    const request = req(owner), input = { tagIds: [tag.id] };
    const update = jest.spyOn(repository, 'replacePlatformImageAssetTags');
    const info = await required(() => assets.setTags(request, assetId, input));
    expect(update).not.toHaveBeenCalled();
    const replay = confirmed(request, info);
    const result = await assets.setTags(replay, assetId, input);
    expect(JSON.stringify(result)).not.toContain('hidden-test-secret');
    await assets.setTags(replay, assetId, input); expect(update).toHaveBeenCalledTimes(1);
    expect((await repository.getPlatformImageAssetById(assetId))!.tags.map(t => t.id)).toEqual([tag.id]);
    const clearInfo = await required(() => assets.setTags(request, assetId, { tagIds: [] }));
    await assets.setTags(confirmed(request, clearInfo), assetId, { tagIds: [] });
    expect((await repository.getPlatformImageAssetById(assetId))!.tags).toEqual([]);
    expect(await repository.listPlatformImageTags()).toHaveLength(1);
  }));
  it('rejects another private owner, unknown tags and changed or cross-user confirmation inputs', async () => runInCloudWorkspace(workspace, async () => {
    const tag = await service.createPlatformImageTag({ name: 'Web' }, admin);
    await expect(assets.setTags(req(other), assetId, { tagIds: [tag.id] })).rejects.toBeInstanceOf(NotFoundException);
    await expect(assets.setTags(req(owner), assetId, { tagIds: ['unknown'] })).rejects.toThrow('不存在');
    const info = await required(() => assets.setTags(req(owner), assetId, { tagIds: [tag.id] }));
    await expect(assets.setTags(confirmed(req(owner), info), assetId, { tagIds: [] })).rejects.toThrow('does not match');
    await expect(assets.setTags(confirmed(req(other), info), assetId, { tagIds: [tag.id] })).rejects.toThrow('does not match');
    expect((await repository.getPlatformImageAssetById(assetId))!.tags).toEqual([]);
  }));
  it('deletes only after admin confirmation, removes associations, audits and replays once', async () => runInCloudWorkspace(workspace, async () => {
    const tag = await service.createPlatformImageTag({ name: 'Web' }, admin);
    await service.setPlatformAssetTags(assetId, { tagIds: [tag.id] }, owner);
    const remove = jest.spyOn(repository, 'deletePlatformImageTag');
    const audit = jest.spyOn(repository, 'appendOperationAuditEvent');
    await expect(definitions.remove(req(owner), tag.id)).rejects.toThrow('Admin access');
    const info = await required(() => definitions.remove(req(admin), tag.id));
    expect(remove).not.toHaveBeenCalled();
    await expect(runInCloudWorkspace({ ...workspace, cloudWorkspaceId: 'other-space' }, () => definitions.remove(confirmed(req(admin), info), tag.id))).rejects.toThrow('does not match');
    const replay = confirmed(req(admin), info);
    await expect(definitions.remove(replay, 'different-tag')).rejects.toThrow('does not match');
    await expect(definitions.remove(replay, tag.id)).resolves.toMatchObject({ result: { removed: true, platformImageTagId: tag.id } });
    await definitions.remove(replay, tag.id);
    expect(remove).toHaveBeenCalledTimes(1);
    expect((await repository.getPlatformImageAssetById(assetId))!.tags).toEqual([]);
    expect(await repository.listImageSnapshots({ imageId: 'm-owned' })).toHaveLength(1);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'platform_image_tag_delete', phase: 'succeeded', targetId: tag.id }));
  }));
  it('revalidates admin rights and tag existence at execution', async () => runInCloudWorkspace(workspace, async () => {
    const tag = await service.createPlatformImageTag({ name: 'Web' }, admin);
    const info = await required(() => definitions.remove(req(admin), tag.id));
    await expect(definitions.remove(confirmed(req({ ...admin, role: 'user' }), info), tag.id)).rejects.toThrow('Admin access');
    expect(await repository.listPlatformImageTags()).toHaveLength(1);
    await expect(service.deletePlatformImageTag('unknown', admin)).rejects.toBeInstanceOf(NotFoundException);
  }));
  it('returns a conflict when deletion races with an association write', async () => runInCloudWorkspace(workspace, async () => {
    const tag = await service.createPlatformImageTag({ name: 'Web' }, admin);
    jest.spyOn(repository, 'replacePlatformImageAssetTags').mockRejectedValueOnce({ code: 'P2025' });
    await expect(service.setPlatformAssetTags(assetId, { tagIds: [tag.id] }, owner)).rejects.toThrow('已被删除');
  }));

});
});

describe('packed-image-recovery', () => {
const context: CloudAccountContextCredentials = { id: 'ctx-owned', provider: 'alibaba_cloud', accountUid: '123456', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h',
  accessKeyId: 'synthetic-ak', accessKeySecret: 'synthetic-sk', imageImportBucket: '', status: 'ready' };

const source = { cloudAccountContextId: context.id, cloudAccountUid: context.accountUid, regionId: context.regionId, ownerUserId: 'owner',
  sourceRangeInstanceId: 'range-source', sourceHostKey: 'host', sourceInstanceId: 'i-source' };

const payload = { displayName: 'original display', defaultHostName: 'original-host', defaultPassword: 'Synthetic-Password-123!', description: 'original description' };

const identity = { ...source, id: 'artifact-source', cloudProvider: context.provider, cloudWorkspaceId: 'legacy-unbound', sourceDiskIds: ['d-source'] };

describe('Packed image submission and restart recovery', () => {
  let repository: ReturnType<typeof createMemoryAdminRepository>;
  let credentials: jest.Mock;
  let service: PackedImagesService;
  let nodes: RangeInstanceNodeActionsService;
  let rangeId: string;
  let cloudImage: any;
  let calls: string[];
  let loseCreateResponse: boolean;
  let rejectCreate: boolean;
  let auditRejection: boolean;
  const originalCloudKey = process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
  const originalImageKey = process.env.PLATFORM_IMAGE_SECRET_KEY;

  beforeEach(async () => {
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = '12'.repeat(32);
    process.env.PLATFORM_IMAGE_SECRET_KEY = 'synthetic-image-key';
    repository = createMemoryAdminRepository();
    calls = []; cloudImage = null; loseCreateResponse = false; rejectCreate = false; auditRejection = false;
    credentials = jest.fn().mockResolvedValue(context);
    service = new PackedImagesService(repository, { getCredentials: credentials } as unknown as CloudAccountContextsService);
    const account = { provider: context.provider, accountUid: context.accountUid, cloudAccountContextId: context.id, accountUidResolved: true,
      defaultRegion: context.regionId, defaultZoneId: context.zoneId, accessKeyId: context.accessKeyId, accessKeySecret: context.accessKeySecret, imageImportBucket: '' };
    nodes = new RangeInstanceNodeActionsService(repository, { getAccountContextById: async () => account } as unknown as SystemConfigService, service);
    rangeId = (await repository.createRangeInstance({ name: 'source', createdBy: 'owner', ownerUserId: 'owner', status: 'running', resourceSummary: {
      mode: 'opentofu', hostIds: { host: 'i-source' }, executionContext: { cloudAccountContextId: context.id, cloudAccountUid: context.accountUid, regionId: context.regionId },
    } as never })).id;
    jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const query = new URL(String(input)).searchParams;
      const action = query.get('Action')!; calls.push(action);
      let body: any = { RequestId: 'synthetic-request' };
      if (action === 'DescribeDisks') body = { ...body, TotalCount: 1, Disks: { Disk: [{ DiskId: 'd-source' }] } };
      if (action === 'DescribeAutoSnapshotPolicyEx') body = { ...body, TotalCount: 0, AutoSnapshotPolicies: { AutoSnapshotPolicy: [] } };
      if (action === 'CreateImage') {
        const artifact = (await repository.listPackedImageArtifacts())[0];
        expect(artifact.assetConfigCiphertext).toBeTruthy();
        expect(artifact.assetConfigCiphertext).not.toContain(payload.defaultPassword);
        expect(query.get('ImageName')).toBe(`range-pack-${artifact.id}`);
        if (rejectCreate) return new Response(JSON.stringify({ Code: 'InvalidImageName.Malformed', RequestId: 'rejected-request' }), { status: 400 });
        cloudImage = { ImageId: 'm-packed', ImageName: 'cloud display changed', Status: 'Available',
          Tags: { Tag: Object.entries(buildBillingTags({ billingScope: 'user', ownerUserId: artifact.ownerUserId, platformPackedImageArtifactId: artifact.id,
            billingStartAt: artifact.createdAt })).map(([TagKey, TagValue]) => ({ TagKey, TagValue })) },
          DiskDeviceMappings: { DiskDeviceMapping: [{ SnapshotId: 's-packed' }] } };
        if (loseCreateResponse) throw new Error('synthetic connection lost after submission');
        body = { ...body, ImageId: cloudImage.ImageId };
      }
      if (action === 'LookupEvents') {
        const artifact = (await repository.listPackedImageArtifacts())[0];
        body = { ...body, StartTime: query.get('StartTime'), EndTime: query.get('EndTime'), Events: auditRejection ? [{
          eventId: 'audit-event', eventTime: artifact.createdAt.toISOString().replace(/\.\d{3}Z$/, 'Z'), eventName: 'CreateImage', serviceName: 'Ecs', eventType: 'ApiCall',
          recipientAccountId: context.accountUid, acsRegion: context.regionId, requestId: 'original-rejected-request', errorCode: 'InvalidImageName.Malformed',
          requestParameters: { ClientToken: artifact.id, InstanceId: artifact.sourceInstanceId },
        }] : [] };
      }
      if (action === 'DescribeImages') body = { ...body, TotalCount: cloudImage ? 1 : 0, Images: { Image: cloudImage ? [cloudImage] : [] } };
      if (action === 'DescribeSnapshots') {
        const artifact = (await repository.listPackedImageArtifacts())[0];
        const rows = query.has('SnapshotIds') ? [{ SnapshotId: 's-packed', SourceDiskId: 'd-source', RegionId: context.regionId,
          CreationTime: artifact.createdAt.toISOString(), Usage: 'image', Tags: { Tag: [] } }] : [];
        body = { ...body, TotalCount: rows.length, Snapshots: { Snapshot: rows } };
      }
      return new Response(JSON.stringify(body), { status: 200 });
    });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (originalCloudKey === undefined) delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY; else process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = originalCloudKey;
    if (originalImageKey === undefined) delete process.env.PLATFORM_IMAGE_SECRET_KEY; else process.env.PLATFORM_IMAGE_SECRET_KEY = originalImageKey;
  });

  it('holds the submission lease at the exact INSERT boundary before a worker can claim or poll', async () => {
    const insert = repository.createPackedImageArtifact.bind(repository);
    jest.spyOn(repository, 'createPackedImageArtifact').mockImplementation(async input => {
      const artifact = await insert(input);
      expect(await repository.claimPackedImageArtifact(artifact.id, 'racing-worker', new Date(Date.now() + 60_000))).toBe(false);
      await service.refresh(artifact.id);
      expect(credentials).not.toHaveBeenCalled();
      return artifact;
    });
    const artifact = await service.begin({ ...source, sourceRangeInstanceId: rangeId }, context);
    expect(await repository.renewPackedImageArtifactClaim(artifact.id, artifact.submissionToken, new Date(Date.now() + 60_000))).toBe(true);
    await service.endSubmission(artifact.id, artifact.submissionToken);
    expect(await repository.claimPackedImageArtifact(artifact.id, 'after-submission', new Date(Date.now() + 60_000))).toBe(true);
  });

  it('restores exactly one private asset after imageId persistence, using original defaults despite source and AK changes', async () => {
    const claim = repository.withPackedImageArtifactClaim.bind(repository);
    let crash = true;
    jest.spyOn(repository, 'withPackedImageArtifactClaim').mockImplementation(async (id, token, work) => {
      const row = await repository.getPackedImageArtifact(id);
      if (crash && row?.imageId && !row.sourceSnapshotId) { crash = false; throw new Error('synthetic exit before asset transaction'); }
      return claim(id, token, work);
    });
    await expect(nodes.run(rangeId, 'host', 'pack-image', payload, { id: 'packing-admin', role: 'admin' })).rejects.toThrow('打包结果未完整确认');
    const artifact = (await repository.listPackedImageArtifacts())[0];
    expect(artifact).toMatchObject({ creatorUserId: 'packing-admin', imageId: 'm-packed', status: 'creating', platformImageAssetId: null, sourceSnapshotId: null });
    expect(await repository.listPlatformImageAssets()).toHaveLength(0);
    await repository.updateRangeInstance(rangeId, { name: 'source changed since submission' });
    credentials.mockResolvedValue({ ...context, accessKeyId: 'rotated-ak', accessKeySecret: 'rotated-sk' });
    const restarted = new PackedImagesService(repository, { getCredentials: credentials } as unknown as CloudAccountContextsService);
    await Promise.all([restarted.refresh(artifact.id), restarted.refresh(artifact.id)]);
    await restarted.refreshPending();
    const [asset] = await repository.listPlatformImageAssets();
    expect(await repository.listPlatformImageAssets()).toHaveLength(1);
    expect(asset).toMatchObject({ displayName: payload.displayName, defaultHostName: payload.defaultHostName, description: payload.description,
      creatorUserId: 'packing-admin', ownerUserId: 'owner', visibility: 'private', imageId: 'm-packed', enabled: true });
    expect(decryptPlatformImageDefaultPassword(asset.defaultPassword)).toBe(payload.defaultPassword);
    expect(await repository.getPackedImageArtifact(artifact.id)).toMatchObject({ status: 'available', platformImageAssetId: asset.id, sourceSnapshotId: asset.sourceSnapshotId });
    const ledger = await repository.listBillingLedgerResources();
    expect(ledger).toHaveLength(2);
    expect(ledger.every(row => row.platformImageAssetId === asset.id && row.ownerUserId === 'owner' && row.cloudAccountUid === context.accountUid)).toBe(true);
    expect(calls.filter(action => action === 'CreateImage')).toHaveLength(1);
    expect(calls.some(action => action.startsWith('Delete'))).toBe(false);
  });

  it('adopts an unknown submission only by its original tags and never resubmits CreateImage', async () => {
    loseCreateResponse = true;
    await expect(nodes.run(rangeId, 'host', 'pack-image', payload, { id: 'owner', role: 'user' })).rejects.toThrow('打包结果未完整确认');
    const artifact = (await repository.listPackedImageArtifacts())[0];
    expect(artifact.imageId).toBeNull();
    await expect(service.begin({ ...source, sourceRangeInstanceId: rangeId }, context)).rejects.toThrow('尚未确认');
    await new PackedImagesService(repository, { getCredentials: credentials } as unknown as CloudAccountContextsService).refresh(artifact.id);
    expect(await repository.getPackedImageArtifact(artifact.id)).toMatchObject({ imageId: 'm-packed', status: 'available' });
    expect(calls.filter(action => action === 'CreateImage')).toHaveLength(1);
  });

  it('keeps a Chinese display name while sending only a stable legal cloud name', async () => {
    const result = await nodes.run(rangeId, 'host', 'pack-image', { ...payload, displayName: '【亭训营】破茧-GitLab new' }, { id: 'owner', role: 'user' });
    expect(result).toMatchObject({ platformImageAsset: { displayName: '【亭训营】破茧-GitLab new' } });
    expect(calls.filter(action => action === 'CreateImage')).toHaveLength(1);
  });

  it('exposes a credential-free original task and recovers a lost response without another CreateImage', async () => {
    loseCreateResponse = true;
    await expect(nodes.run(rangeId, 'host', 'pack-image', payload, { id: 'owner', role: 'user' })).rejects.toThrow('未完整确认');
    const [task] = await service.listTasks({ id: 'owner', role: 'user' }, rangeId);
    expect(task).toMatchObject({ state: 'unconfirmed', displayName: payload.displayName, imageId: null, canVerify: true });
    expect(JSON.stringify(task)).not.toMatch(/defaultPassword|assetConfigCiphertext|leaseToken|accessKey|Synthetic-Password/);
    expect(await service.verifyTask(task.id, { id: 'owner', role: 'user' })).toMatchObject({ id: task.id, state: 'available', imageId: 'm-packed', canVerify: false });
    expect((await service.listTasks({ id: 'owner', role: 'user' }))).toHaveLength(1);
    expect(calls.filter(action => action === 'CreateImage')).toHaveLength(1);
    expect(calls.some(action => /Delete|Stop|Start|Reboot/.test(action))).toBe(false);
  });

  it('isolates tasks by owner and workspace before any cloud verification', async () => {
    await nodes.run(rangeId, 'host', 'pack-image', payload, { id: 'owner', role: 'user' });
    const [task] = await service.listTasks({ id: 'owner', role: 'user' });
    const before = calls.length;
    expect(await service.listTasks({ id: 'other', role: 'user' })).toEqual([]);
    await expect(service.getTask(task.id, { id: 'other', role: 'user' })).rejects.toThrow('无权访问');
    await expect(service.verifyTask(task.id, { id: 'other', role: 'user' })).rejects.toThrow('无权访问');
    await runInCloudWorkspace({ cloudWorkspaceId: 'other-space', provider: 'alibaba_cloud', accountUid: context.accountUid }, async () => {
      expect(await service.listTasks({ id: 'admin', role: 'admin' })).toEqual([]);
      await expect(service.verifyTask(task.id, { id: 'admin', role: 'admin' })).rejects.toThrow();
    });
    expect(calls).toHaveLength(before);
  });

  it('makes explicit rejections terminal and never resumes a deletion from the verify entry', async () => {
    rejectCreate = true;
    await expect(nodes.run(rangeId, 'host', 'pack-image', payload, { id: 'owner', role: 'user' })).rejects.toThrow('明确拒绝');
    const [artifact] = await repository.listPackedImageArtifacts();
    const before = calls.length;
    expect(await service.verifyTask(artifact.id, { id: 'owner', role: 'user' })).toMatchObject({ state: 'rejected', canVerify: false,
      diagnostic: { phase: 'create_image', cloudErrorCode: 'InvalidImageName.Malformed', cloudRequestId: 'rejected-request' } });
    await repository.updatePackedImageArtifact(artifact.id, { status: 'deleting' });
    expect(await service.verifyTask(artifact.id, { id: 'owner', role: 'user' })).toMatchObject({ state: 'deleting', canVerify: false });
    expect(calls).toHaveLength(before);
  });

  it('reports exact post-submission cloud errors and resumes only the original image after permissions recover', async () => {
    await nodes.run(rangeId, 'host', 'pack-image', payload, { id: 'owner', role: 'user' });
    const [artifact] = await repository.listPackedImageArtifacts();
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ Code: 'Forbidden.RAM', RequestId: 'denied-request' }), { status: 400 }));
    expect(await service.verifyTask(artifact.id, { id: 'owner', role: 'user' })).toMatchObject({ state: 'blocked', imageId: 'm-packed',
      diagnostic: { phase: 'describe_image', cloudErrorCode: 'Forbidden.RAM', cloudRequestId: 'denied-request' } });
    expect(await service.verifyTask(artifact.id, { id: 'owner', role: 'user' })).toMatchObject({ state: 'available', imageId: 'm-packed', diagnostic: null });
    expect(calls.filter(action => action === 'CreateImage')).toHaveLength(1);
  });

  it('reports incomplete snapshot bindings and retains the same image for a later verification', async () => {
    await nodes.run(rangeId, 'host', 'pack-image', payload, { id: 'owner', role: 'user' });
    const [artifact] = await repository.listPackedImageArtifacts();
    const mapping = cloudImage.DiskDeviceMappings;
    cloudImage.DiskDeviceMappings = {};
    expect(await service.verifyTask(artifact.id, { id: 'owner', role: 'user' })).toMatchObject({ state: 'blocked', diagnostic: { phase: 'snapshot_verify', cloudErrorCode: 'SnapshotBindingsIncomplete' } });
    cloudImage.DiskDeviceMappings = mapping;
    expect(await service.verifyTask(artifact.id, { id: 'owner', role: 'user' })).toMatchObject({ state: 'available' });
    expect(calls.filter(action => action === 'CreateImage')).toHaveLength(1);
  });

  it('records an explicit official rejection as failed and retains its safe request receipt', async () => {
    rejectCreate = true;
    await expect(nodes.run(rangeId, 'host', 'pack-image', payload, { id: 'owner', role: 'user' })).rejects.toThrow('明确拒绝');
    const [artifact] = await repository.listPackedImageArtifacts();
    expect(artifact).toMatchObject({ status: 'failed', imageId: null });
    expect(Number.isFinite(artifact.completedAt?.getTime())).toBe(true);
    expect(readPackedImageDiagnostic(artifact.errorMessage)).toMatchObject({ phase: 'create_image', cloudErrorCode: 'InvalidImageName.Malformed', cloudRequestId: 'rejected-request' });
    await service.refresh(artifact.id);
    expect((await repository.getPackedImageArtifact(artifact.id))?.status).toBe('failed');
  });

  it('does not release UNKNOWN on an empty image inventory or an empty audit lookup', async () => {
    loseCreateResponse = true;
    await expect(nodes.run(rangeId, 'host', 'pack-image', payload, { id: 'owner', role: 'user' })).rejects.toThrow('未完整确认');
    const [artifact] = await repository.listPackedImageArtifacts();
    cloudImage = null;
    await service.refresh(artifact.id);
    expect((await repository.getPackedImageArtifact(artifact.id))?.status).toBe('creating');
    await expect(service.begin({ ...source, sourceRangeInstanceId: rangeId }, context)).rejects.toThrow('尚未确认');
    expect(calls.filter(action => action === 'CreateImage')).toHaveLength(1);
  });

  it('recovers legacy UNKNOWN only from its exact official failed ClientToken event without creating resources', async () => {
    loseCreateResponse = true;
    await expect(nodes.run(rangeId, 'host', 'pack-image', payload, { id: 'owner', role: 'user' })).rejects.toThrow('未完整确认');
    const [artifact] = await repository.listPackedImageArtifacts();
    cloudImage = null; auditRejection = true;
    await service.refresh(artifact.id);
    const recovered = await repository.getPackedImageArtifact(artifact.id);
    expect(recovered).toMatchObject({ status: 'failed', imageId: null });
    expect(readPackedImageDiagnostic(recovered!.errorMessage)).toMatchObject({ cloudErrorCode: 'InvalidImageName.Malformed', cloudRequestId: 'original-rejected-request' });
    expect(calls.filter(action => action === 'CreateImage')).toHaveLength(1);
    expect(calls.some(action => action.startsWith('Delete'))).toBe(false);
  });

  it('inherits the source single-instance credential and leaves an unset hostname unset', async () => {
    await repository.updateRangeInstance(rangeId, { instanceMode: 'single', singleInstanceConfig: { hostKey: 'host', hostName: null,
      cloudAccountContextId: context.id, cloudAccountUid: context.accountUid, regionId: context.regionId } as never,
      runtimeCredentials: { host: { username: 'root', password: 'Original-Synthetic-123!' } } });
    const result = await nodes.runSingleInstanceAction(rangeId, 'pack-image', { displayName: 'inherited defaults' }, { id: 'owner', role: 'user' });
    const [asset] = await repository.listPlatformImageAssets();
    expect(asset.defaultHostName).toBeNull();
    expect(decryptPlatformImageDefaultPassword(asset.defaultPassword)).toBe('Original-Synthetic-123!');
    expect(result).toMatchObject({ defaultPassword: 'Original-Synthetic-123!' });
  });

  it('keeps legacy assets without original defaults private and disabled across Creating and Available polls', async () => {
    const artifact = await service.begin({ ...source, sourceRangeInstanceId: rangeId }, context);
    const tags = buildBillingTags({ billingScope: 'user', ownerUserId: 'owner', platformPackedImageArtifactId: artifact.id, billingStartAt: artifact.createdAt });
    cloudImage = { ImageId: 'm-legacy', ImageName: 'legacy name', Status: 'Creating', Tags: { Tag: Object.entries(tags).map(([TagKey, TagValue]) => ({ TagKey, TagValue })) },
      DiskDeviceMappings: { DiskDeviceMapping: [{ SnapshotId: 's-packed' }] } };
    await service.endSubmission(artifact.id, artifact.submissionToken);
    await service.refresh(artifact.id);
    cloudImage.Status = 'Available';
    await service.refresh(artifact.id);
    expect(await repository.listPlatformImageAssets()).toHaveLength(1);
    expect((await repository.listPlatformImageAssets())[0]).toMatchObject({ displayName: 'legacy name', ownerUserId: 'owner', visibility: 'private',
      enabled: false, defaultPassword: null, defaultHostName: null, description: null });
    expect(await repository.getPackedImageArtifact(artifact.id)).toMatchObject({ status: 'available' });
    expect(readPackedImageDiagnostic((await repository.getPackedImageArtifact(artifact.id))!.errorMessage)).toMatchObject({ phase: 'persist_asset', cloudErrorCode: 'OriginalDefaultsMissing' });
    expect(calls).not.toContain('CreateImage');
  });

  it('does not expose submission leases or encrypted configuration in the node action response', async () => {
    const result = await nodes.run(rangeId, 'host', 'pack-image', payload, { id: 'owner', role: 'user' });
    expect(JSON.stringify(result)).not.toMatch(/assetConfigCiphertext|submissionToken|leaseToken|leaseExpiresAt/);
    expect(result).toMatchObject({ status: 'accepted', defaultHostName: payload.defaultHostName, defaultPassword: payload.defaultPassword });
  });

  it('refuses to take over an existing asset owned by another user', async () => {
    await nodes.run(rangeId, 'host', 'pack-image', payload, { id: 'owner', role: 'user' });
    const [artifact] = await repository.listPackedImageArtifacts();
    const [asset] = await repository.listPlatformImageAssets();
    await repository.collectPlatformImageAsset({ snapshotId: asset.sourceSnapshotId!, displayName: 'foreign asset', ownerUserId: 'foreign', visibility: 'private' });
    const collect = jest.spyOn(repository, 'collectPlatformImageAsset');
    await service.refresh(artifact.id);
    expect(collect).not.toHaveBeenCalled();
    expect(await repository.getPackedImageArtifact(artifact.id)).toMatchObject({ status: 'creating', ownerUserId: 'owner' });
    expect(await repository.getPlatformImageAssetById(asset.id)).toMatchObject({ displayName: 'foreign asset', ownerUserId: 'foreign' });
  });

  it('fails before creating a cloud image or durable artifact when the configuration key is missing', async () => {
    delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
    await expect(nodes.run(rangeId, 'host', 'pack-image', payload, { id: 'owner', role: 'user' })).rejects.toThrow('ENCRYPTION_KEY');
    expect(await repository.listPackedImageArtifacts()).toHaveLength(0);
    expect(calls).not.toContain('CreateImage');
  });

  it('authenticates every frozen identity field and ciphertext, independent of current credentials', () => {
    const config = { ...payload, defaultPassword: encryptPlatformImageDefaultPassword(payload.defaultPassword) };
    const ciphertext = encryptPackedImageAssetConfig(identity, config);
    expect(ciphertext).not.toContain(payload.defaultPassword);
    expect(readPackedImageAssetConfig(identity, ciphertext)).toEqual(config);
    for (const key of ['id', 'cloudProvider', 'cloudWorkspaceId', 'cloudAccountContextId', 'cloudAccountUid', 'regionId', 'ownerUserId', 'sourceRangeInstanceId', 'sourceHostKey', 'sourceInstanceId']) {
      expect(() => readPackedImageAssetConfig({ ...identity, [key]: 'foreign' }, ciphertext)).toThrow('无法验证或解密');
    }
    expect(() => readPackedImageAssetConfig({ ...identity, sourceDiskIds: ['d-foreign'] }, ciphertext)).toThrow('无法验证或解密');
    const parts = ciphertext.split('.');
    parts[2] = (parts[2][0] === 'A' ? 'B' : 'A') + parts[2].slice(1);
    expect(() => readPackedImageAssetConfig(identity, parts.join('.'))).toThrow('无法验证或解密');
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = '34'.repeat(32);
    expect(() => readPackedImageAssetConfig(identity, ciphertext)).toThrow('无法验证或解密');
    expect(readPackedImageAssetConfig(identity, null)).toBeNull();
  });
});
});
