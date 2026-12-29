import 'reflect-metadata';
import { BadRequestException, ConflictException, NotFoundException, ValidationPipe } from '@nestjs/common';
import type {
  BillingLedgerResourceRecord,
  PackedImageArtifactRecord,
  ProvisionJobRecord,
} from '../src/admin/admin-record.types';
import { AliyunImageRpcError, imageRpc } from '../src/admin/aliyun-image-rpc';
import { readAliyunPackedImageRejection } from '../src/admin/aliyun-packed-image-rejection';
import {
  ALIYUN_PACK_SNAPSHOT_BASELINE_KIND,
  type AliyunSnapshotEvent,
  type AliyunSnapshotHistory,
  aliyunSnapshotHistoryStartAt,
  collectAliyunPackSnapshotBaseline,
  collectAliyunSnapshotHistory,
  readAliyunPackSnapshotBaseline,
  readAliyunSnapshotEcsScope,
  verifyAliyunSnapshotEcsBillEvidence,
} from '../src/admin/aliyun-snapshot-ecs-evidence';
import type { PlatformBillingProof } from '../src/admin/billing-platform-scope';
import { buildBillingTags } from '../src/admin/billing-tagging';
import {
  type CloudAccountContextCredentials,
  CloudAccountContextsService,
} from '../src/admin/cloud-account-contexts.service';
import { CreateImageImportDto } from '../src/admin/dto/image-import.dto';
import { ImageCatalogService } from '../src/admin/image-catalog.service';
import { ImageImportsService } from '../src/admin/image-imports.service';
import {
  encryptPackedImageAssetConfig,
  readPackedImageAssetConfig,
} from '../src/admin/packed-image-asset-config';
import { packedImageDiagnostic, readPackedImageDiagnostic } from '../src/admin/packed-image-diagnostic';
import { PackedImagesService } from '../src/admin/packed-images.service';
import { PlatformImageTagsController } from '../src/admin/platform-image-tags.controller';
import { PlatformImagesController } from '../src/admin/platform-images.controller';
import {
  decryptPlatformImageDefaultPassword,
  encryptPlatformImageDefaultPassword,
} from '../src/admin/platform-image-password';
import { RangeInstanceNodeActionsService } from '../src/admin/range-instance-node-actions.service';
import { SingleInstanceBatchExecutionService } from '../src/admin/single-instance-batch-execution.service';
import { SystemConfigService } from '../src/admin/system-config.service';
import type { SessionUserProfile } from '../src/auth/admin-auth.types';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import {
  collectPlatformImageAssetQuery,
  createBillingLedgerResourceQuery,
  getPlatformImageAssetByIdQuery,
} from '../src/database/admin-queries';
import {
  AdminTransactionsService,
  listPlatformImageAssetsQuery,
} from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { OperationControlService } from '../src/operations/operation-control.service';
import { expiredSingleDestroyDecision } from '../src/provisioning/automatic-destroy-policy';
import { resolveAliyunWindowsDnsHostImages } from '../src/provisioning/open-tofu-range-provisioner';
import { createGate, ecsTags as mkTags, jsonRes, makeAliyunAccount, saveEnv } from './support/aliyun-harness';
import { createPrismaStub } from './support/prisma-stub';

const OWNER = { id: 'owner-1', username: 'owner', role: 'user' as const };
const ADMIN = { id: 'admin-1', username: 'admin', role: 'admin' as const };
const CTX: CloudAccountContextCredentials = {
  id: 'ctx-1',
  provider: 'alibaba_cloud',
  accountUid: '123456',
  regionId: 'cn-hangzhou',
  zoneId: 'cn-hangzhou-h',
  accessKeyId: 'mock-ak',
  accessKeySecret: 'mock-sk',
  imageImportBucket: 'cyber-range-image-test',
  status: 'ready',
};
const ACCOUNT = makeAliyunAccount({
  accountUid: CTX.accountUid,
  cloudAccountContextId: CTX.id,
  defaultRegion: CTX.regionId,
  defaultZoneId: CTX.zoneId,
  accessKeyId: CTX.accessKeyId,
  accessKeySecret: CTX.accessKeySecret,
});
const ecsTags = (v: Record<string, string>) => ({ Tag: mkTags(v) });
const imgRes = (images: unknown[], extra: Record<string, unknown> = {}) =>
  jsonRes({
    RequestId: 'r',
    TotalCount: images.length,
    PageNumber: 1,
    PageSize: 100,
    Images: { Image: images },
    ...extra,
  });

async function seedCustomSnapshot(
  prisma: ReturnType<typeof createPrismaStub>['prisma'],
  adminTx: ReturnType<typeof createPrismaStub>['adminTx'],
  imageId: string,
  opts: {
    regionId?: string;
    status?: string;
    isAvailable?: boolean;
    displayName?: string;
    ownerUserId?: string;
    enabled?: boolean;
    defaultPassword?: string;
  } = {},
) {
  const regionId = opts.regionId ?? ACCOUNT.defaultRegion;
  await adminTx.upsertImageSnapshots({
    provider: ACCOUNT.provider,
    accountUid: ACCOUNT.accountUid,
    regionId,
    scope: 'custom',
    snapshots: [
      {
        imageId,
        sourceImageName: `src-${imageId}`,
        status: opts.status ?? 'Available',
        isAvailable: opts.isAvailable ?? true,
        lastSyncedAt: new Date('2026-12-01T00:00:00Z'),
      },
    ],
  });
  const [snapshot] = await prisma.cloudImageSnapshot.findMany({
    where: { regionId, imageId, scope: 'custom' },
  });
  const asset = await collectPlatformImageAssetQuery(prisma, {
    snapshotId: snapshot!.id,
    displayName: opts.displayName ?? `d-${imageId}`,
    ownerUserId: opts.ownerUserId ?? OWNER.id,
    visibility: 'private',
    defaultHostName: 'h',
    defaultPassword: opts.defaultPassword ?? 'p',
  });
  if (opts.enabled !== undefined)
    await prisma.platformImageAsset.update({ where: { id: asset.id }, data: { enabled: opts.enabled } });
  return { snapshot: snapshot!, assetId: asset.id };
}

const packedArtData = (sourceSnapshotId: string, patch: Record<string, unknown> = {}) => ({
  cloudAccountContextId: CTX.id,
  cloudAccountUid: CTX.accountUid,
  regionId: CTX.regionId,
  ownerUserId: OWNER.id,
  sourceRangeInstanceId: 'r',
  sourceHostKey: 'h',
  sourceInstanceId: 'i',
  sourceDiskIds: ['d'],
  imageId: 'm-existing',
  sourceSnapshotId,
  status: 'available',
  ...patch,
});

function matchesWhere(row: any, where: any): boolean {
  return Object.entries(where).every(([k, w]: [string, any]) => {
    if (k === 'OR') return w.some((c: any) => matchesWhere(row, c));
    if (k === 'AND') return w.every((c: any) => matchesWhere(row, c));
    const v = row[k];
    if (w && typeof w === 'object' && !(w instanceof Date)) {
      if ('in' in w && !w.in.includes(v)) return false;
      if ('not' in w && v === w.not) return false;
      if ('gt' in w && !(v > w.gt)) return false;
      if ('lt' in w && !(v < w.lt)) return false;
      if ('lte' in w && !(v <= w.lte)) return false;
      return true;
    }
    return v === w;
  });
}

describe('image-catalog sync, reliability, deletion & reference guards', () => {
  afterEach(() => jest.restoreAllMocks());

  it('reconciles complete regions while preserving cached records on incomplete region pages', async () => {
    const regions = [ACCOUNT.defaultRegion, 'cn-beijing', 'cn-shanghai'];
    const requests: Array<{ regionId: string; pageNumber: number }> = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const p = new URL(String(input)).searchParams;
      if (p.get('Action') === 'DescribeRegions') {
        return jsonRes({
          RequestId: 'r',
          Regions: {
            Region: regions.map((r) => ({
              RegionId: r,
              LocalName: r,
              RegionEndpoint: `ecs.${r}.aliyuncs.com`,
            })),
          },
        });
      }
      const regionId = p.get('RegionId') ?? '';
      const pageNumber = Number(p.get('PageNumber'));
      requests.push({ regionId, pageNumber });
      expect([p.get('ImageOwnerAlias'), p.get('Status')]).toEqual(['self', 'ALL']);
      if (regionId === 'cn-hangzhou' && pageNumber === 1) {
        return imgRes(
          [
            { ImageId: 'm-shared', ImageName: 'refreshed', Status: 'Available' },
            { ImageId: 'm-new', ImageName: 'new', Status: 'Available' },
          ],
          { PageNumber: pageNumber },
        );
      }
      if (regionId === 'cn-beijing') {
        const imgs =
          pageNumber === 1
            ? Array.from({ length: 100 }, (_, i) => ({
                ImageId: `m-p-${i}`,
                ImageName: `p-${i}`,
                Status: 'Available',
              }))
            : [];
        return imgRes(imgs, { TotalCount: 101, PageNumber: pageNumber });
      }
      return imgRes([], { PageNumber: pageNumber });
    });

    const { prisma, adminTx } = createPrismaStub();
    const svc = new ImageCatalogService(
      prisma,
      { getSelectedAccountContext: jest.fn().mockResolvedValue(ACCOUNT) } as unknown as SystemConfigService,
      undefined,
      adminTx,
    );
    await runInCloudWorkspace(
      {
        cloudWorkspaceId: 'ws-sync',
        provider: ACCOUNT.provider,
        accountUid: ACCOUNT.accountUid,
        cloudAccountContextId: ACCOUNT.cloudAccountContextId ?? undefined,
        isPlatformManager: true,
      },
      async () => {
        const retained = await seedCustomSnapshot(prisma, adminTx, 'm-shared', {
          regionId: 'cn-hangzhou',
          ownerUserId: 'o1',
          enabled: true,
        });
        const vanished = await seedCustomSnapshot(prisma, adminTx, 'm-vanished', {
          regionId: 'cn-hangzhou',
          ownerUserId: 'o1',
          enabled: true,
        });
        const failed = await seedCustomSnapshot(prisma, adminTx, 'm-shared', {
          regionId: 'cn-beijing',
          ownerUserId: 'o1',
          enabled: true,
        });
        const empty = await seedCustomSnapshot(prisma, adminTx, 'm-shared', {
          regionId: 'cn-shanghai',
          ownerUserId: 'o1',
          enabled: true,
        });
        const failedBefore = await getPlatformImageAssetByIdQuery(prisma, failed.assetId);
        const reconcile = jest.spyOn(adminTx, 'reconcileImageSnapshots');

        const res = await svc.syncCustomImages();
        expect(res.sync).toMatchObject({
          syncedRegions: expect.arrayContaining(['cn-hangzhou', 'cn-shanghai']),
          failedRegions: ['cn-beijing'],
        });
        expect(reconcile).toHaveBeenCalledTimes(2);
        expect(
          await prisma.cloudImageSnapshot.findUnique({ where: { id: retained.snapshot.id } }),
        ).toMatchObject({ sourceImageName: 'refreshed', isAvailable: true });
        for (const rem of [vanished, empty]) {
          expect(
            await prisma.cloudImageSnapshot.findUnique({ where: { id: rem.snapshot.id } }),
          ).toMatchObject({ status: 'Missing', isAvailable: false });
          expect(await getPlatformImageAssetByIdQuery(prisma, rem.assetId)).toMatchObject({ enabled: false });
        }
        expect(await getPlatformImageAssetByIdQuery(prisma, failed.assetId)).toEqual(failedBefore);
        expect(requests).toEqual(expect.arrayContaining([{ regionId: 'cn-beijing', pageNumber: 2 }]));
      },
    );
  });

  it('preserves cached sources on malformed responses, tracks owned snapshot cleanup visibility, and handles custom deletion lifecycle', async () => {
    const { prisma, adminTx } = createPrismaStub();
    await prisma.platformUser.create({
      data: {
        id: OWNER.id,
        username: OWNER.username,
        loginUsername: OWNER.username,
        passwordHash: 'm',
        role: 'user',
      },
    });
    const { snapshot, assetId } = await seedCustomSnapshot(prisma, adminTx, 'm-existing', {
      displayName: 'owner img',
    });
    const sourceId = snapshot.id;
    const svc = new ImageCatalogService(
      prisma,
      { getAccountContext: jest.fn().mockResolvedValue(ACCOUNT) } as unknown as SystemConfigService,
      { hasPending: jest.fn().mockResolvedValue(false) } as unknown as PackedImagesService,
      adminTx,
    );
    const fetchMock = jest.spyOn(globalThis, 'fetch');
    const mockCloud = (impl: typeof fetch) =>
      fetchMock.mockImplementation(async (inp, init) =>
        new URL(String(inp)).searchParams.get('Action') === 'DescribeRegions'
          ? jsonRes({ RequestId: 'r', Regions: { Region: [{ RegionId: ACCOUNT.defaultRegion }] } })
          : impl(inp, init),
      );

    // Legacy capacity read without overwriting OS metadata
    const beforeSnap = await prisma.cloudImageSnapshot.findUnique({ where: { id: sourceId } });
    fetchMock.mockImplementation(async () =>
      imgRes([{ ImageId: 'm-existing', Status: 'Available', Size: 64 }]),
    );
    expect((await svc.listPlatformAssets(OWNER, 'mine')).items[0].minimumSystemDiskSize).toBe(64);
    expect(await prisma.cloudImageSnapshot.findUnique({ where: { id: sourceId } })).toEqual(beforeSnap);

    // Malformed sync bodies, invalid JSON & sole-region 403 retain cached source/asset
    await prisma.platformImageAsset.update({ where: { id: assetId }, data: { enabled: false } });
    for (const body of [
      { Code: 'InvalidAccessKeyId.NotFound' },
      { Success: false, TotalCount: 0 },
      { TotalCount: 0, Images: 'bad' },
      {
        TotalCount: 1,
        PageNumber: 2,
        PageSize: 100,
        Images: { Image: [{ ImageId: 'm-o', Status: 'Available' }] },
      },
      { TotalCount: null, Images: { Image: [] } },
      { TotalCount: 2, Images: { Image: [] } },
      { TotalCount: 1, Images: { Image: [{ ImageId: 'm-o' }] } },
      {
        TotalCount: 2,
        Images: {
          Image: [
            { ImageId: 'm-o', Status: 'Available' },
            { ImageId: 'm-o', Status: 'Creating' },
          ],
        },
      },
    ]) {
      mockCloud(async () => jsonRes(body));
      await expect(svc.syncCustomImages()).rejects.toThrow();
      expect(await prisma.cloudImageSnapshot.findUnique({ where: { id: sourceId } })).toMatchObject({
        status: 'Available',
        isAvailable: true,
      });
    }
    mockCloud(async () => new Response('not-json'));
    await expect(svc.syncCustomImages()).rejects.toThrow('invalid JSON');
    mockCloud(async () => jsonRes({ Code: 'OperationDenied', RequestId: 'd' }, 403));
    await expect(svc.syncCustomImages()).rejects.toMatchObject({
      action: 'DescribeImages',
      cloudCode: 'OperationDenied',
      cloudStatus: 403,
    });

    // Owned snapshot cleanup visibility across states & non-advertising guards
    for (const kind of [
      'legacy',
      'foreign account',
      'foreign region',
      'different image',
      'incomplete manifest',
      'still creating',
    ] as const) {
      await prisma.packedImageArtifact.deleteMany();
      if (kind !== 'legacy') {
        await prisma.packedImageArtifact.create({
          data: packedArtData(sourceId, {
            cloudAccountUid: kind === 'foreign account' ? 'other' : ACCOUNT.accountUid,
            regionId: kind === 'foreign region' ? 'cn-beijing' : ACCOUNT.defaultRegion,
            imageId: kind === 'different image' ? 'm-other' : 'm-existing',
            status: kind === 'still creating' ? 'creating' : 'available',
            backingSnapshotIds: kind === 'incomplete manifest' ? [] : ['s-1'],
          }),
        });
      }
      expect((await svc.listCustom()).snapshots[0]).not.toHaveProperty('ownedSnapshotCleanup');
    }
    await prisma.packedImageArtifact.deleteMany();
    const art = await prisma.packedImageArtifact.create({
      data: packedArtData(sourceId, { sourceDiskIds: ['d1', 'd2'], backingSnapshotIds: ['s1', 's2'] }),
    });
    expect((await svc.listCustom()).snapshots[0]).toMatchObject({
      ownedSnapshotCleanup: { snapshotCount: 2, status: 'ready' },
    });
    await prisma.packedImageArtifact.update({
      where: { id: art.id },
      data: { status: 'deleting', deletedSnapshotIds: ['s1'] },
    });
    expect((await svc.listCustom()).snapshots[0]).toMatchObject({
      ownedSnapshotCleanup: { snapshotCount: 1, status: 'deleting' },
    });
    await prisma.packedImageArtifact.update({
      where: { id: art.id },
      data: { status: 'deleted', deletedSnapshotIds: ['s1', 's2'] },
    });
    await adminTx.upsertImageSnapshots({
      provider: ACCOUNT.provider,
      accountUid: ACCOUNT.accountUid,
      regionId: ACCOUNT.defaultRegion,
      scope: 'custom',
      snapshots: [
        {
          imageId: 'm-existing',
          sourceImageName: 'existing',
          status: 'Deleted',
          isAvailable: false,
          lastSyncedAt: new Date(),
        },
      ],
    });
    expect((await svc.listCustom()).snapshots).toEqual([]);
    await prisma.packedImageArtifact.deleteMany();
    await prisma.cloudImageSnapshot.update({
      where: { id: sourceId },
      data: { status: 'Available', isAvailable: true },
    });
    await prisma.platformImageAsset.update({ where: { id: assetId }, data: { enabled: true } });

    // Default cloud delete: rejection restores available, accepted-still-present stays Deleting, verified absence releases only matching image ledger
    const baseL = {
      cloudAccountUid: ACCOUNT.accountUid,
      regionId: ACCOUNT.defaultRegion,
      billingScope: 'user' as const,
      ownerUserId: OWNER.id,
      platformImageAssetId: assetId,
      billingStartAt: new Date(),
      tagsSnapshot: {},
    };
    const lImg = await createBillingLedgerResourceQuery(prisma, {
      ...baseL,
      cloudResourceId: 'm-existing',
      cloudResourceType: 'image',
    });
    const lSnap = await createBillingLedgerResourceQuery(prisma, {
      ...baseL,
      cloudResourceId: 's-kept',
      cloudResourceType: 'snapshot',
    });
    const lForeign = await createBillingLedgerResourceQuery(prisma, {
      ...baseL,
      cloudAccountUid: 'foreign-account',
      cloudResourceId: 'm-existing',
      cloudResourceType: 'image',
      billingScope: 'platform',
      ownerUserId: undefined,
      platformImageAssetId: undefined,
    });
    const cloudImg = (st: string | null) =>
      imgRes(st ? [{ ImageId: 'm-existing', ImageName: 'existing', Status: st }] : []);

    mockCloud(async (inp) =>
      new URL(String(inp)).searchParams.get('Action') === 'DeleteImage'
        ? jsonRes({ Code: 'ImageUsingByInstance' }, 403)
        : cloudImg('Available'),
    );
    await expect(svc.deleteCustomSnapshot(sourceId, {}, ADMIN)).rejects.toThrow('ImageUsingByInstance');
    expect(await prisma.cloudImageSnapshot.findUnique({ where: { id: sourceId } })).toMatchObject({
      status: 'Available',
      isAvailable: true,
    });
    expect(await getPlatformImageAssetByIdQuery(prisma, assetId)).toMatchObject({ enabled: true });

    let exists = true;
    mockCloud(async (inp) =>
      new URL(String(inp)).searchParams.get('Action') === 'DeleteImage'
        ? jsonRes({ RequestId: 'del-ok' })
        : cloudImg(exists ? 'Deleting' : null),
    );
    await expect(svc.deleteCustomSnapshot(sourceId, {}, ADMIN)).rejects.toThrow('删除尚未确认');
    expect(await prisma.cloudImageSnapshot.findUnique({ where: { id: sourceId } })).toMatchObject({
      status: 'Deleting',
      isAvailable: false,
    });
    exists = false;
    await expect(svc.deleteCustomSnapshot(sourceId, {}, ADMIN)).resolves.toEqual({
      removed: true,
      snapshotId: sourceId,
    });
    const rows = await prisma.billingLedgerResource.findMany();
    expect(rows.find((r: any) => r.id === lImg.id)!.releasedAt).toBeInstanceOf(Date);
    expect([
      rows.find((r: any) => r.id === lSnap.id)!.releasedAt,
      rows.find((r: any) => r.id === lForeign.id)!.releasedAt,
    ]).toEqual([null, null]);
  });

  it('enforces active-import blocks, external collection/publish/retract, reference guards & owner reference privacy', async () => {
    const { prisma, adminTx } = createPrismaStub();
    await prisma.platformUser.create({
      data: {
        id: OWNER.id,
        username: OWNER.username,
        loginUsername: OWNER.username,
        role: 'user',
        passwordHash: 'u',
      },
    });
    const { snapshot: impSnap, assetId } = await seedCustomSnapshot(prisma, adminTx, 'm-imp', {
      status: 'Creating',
      isAvailable: false,
      displayName: 'Imp',
    });
    await adminTx.upsertImageSnapshots({
      provider: 'alibaba_cloud',
      accountUid: ACCOUNT.accountUid,
      regionId: ACCOUNT.defaultRegion,
      scope: 'custom',
      snapshots: [
        {
          imageId: 'm-ext',
          sourceImageName: 'Ext',
          status: 'Available',
          isAvailable: true,
          lastSyncedAt: new Date(),
        },
      ],
    });
    const [extSnap] = await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'm-ext' } });
    await prisma.imageImportJob.create({
      data: {
        cloudAccountContextId: 'ctx-1',
        cloudAccountUid: ACCOUNT.accountUid,
        regionId: ACCOUNT.defaultRegion,
        ownerUserId: OWNER.id,
        displayName: 'Imp',
        osType: 'linux',
        architecture: 'x86_64',
        bootMode: 'BIOS',
        imageFormat: 'qcow2',
        systemDiskSize: 40,
        imageImportBucket: 'b',
        objectKey: 'k',
        sourceFileName: 'f',
        sourceContentType: 'application/octet-stream',
        sourceSizeBytes: '1',
        uploadExpiresAt: new Date(Date.now() + 3600_000),
        status: 'importing',
        imageId: 'm-imp',
        sourceSnapshotId: impSnap.id,
        platformImageAssetId: assetId,
      },
    });
    const svc = new ImageCatalogService(
      prisma,
      { getAccountContext: jest.fn().mockResolvedValue(ACCOUNT) } as any,
      undefined,
      adminTx,
    );

    for (const call of [
      () => svc.updatePlatformAsset(assetId, { visibility: 'platform' }, OWNER),
      () => svc.deleteOwnedImage(assetId, OWNER),
      () => svc.deleteCustomSnapshot(impSnap.id),
    ]) {
      await expect(call()).rejects.toThrow('正在导入');
    }
    await prisma.imageImportJob.updateMany({
      where: {},
      data: { platformImageAssetId: null, sourceSnapshotId: null },
    });
    await expect(svc.updatePlatformAsset(assetId, { visibility: 'platform' }, OWNER)).rejects.toThrow(
      '正在导入',
    );

    // External collection & publish/retract/admin rules
    await expect(svc.collectPlatformAsset(extSnap!.id, 'X', OWNER, 'private')).rejects.toThrow(
      'Admin access required',
    );
    expect(await svc.collectPlatformAsset(extSnap!.id, 'Platform Ubuntu', ADMIN)).toMatchObject({
      ownerUserId: null,
      visibility: 'platform',
    });
    await prisma.imageImportJob.deleteMany();
    await prisma.cloudImageSnapshot.update({
      where: { id: impSnap.id },
      data: { status: 'Available', isAvailable: true },
    });
    await prisma.platformImageAsset.update({ where: { id: assetId }, data: { enabled: true } });
    await expect(svc.updatePlatformAsset(assetId, { displayName: 'X' }, ADMIN)).rejects.toThrow('not found');
    await expect(svc.updatePlatformAsset(assetId, { visibility: 'platform' }, OWNER)).resolves.toMatchObject({
      visibility: 'platform',
    });
    await expect(svc.deleteOwnedImage(assetId, ADMIN)).rejects.toThrow('只能删除自己创建');
    await expect(svc.updatePlatformAsset(assetId, { visibility: 'private' }, ADMIN)).resolves.toMatchObject({
      visibility: 'private',
    });

    // Published template, current draft & live instance reference guards
    await prisma.platformImageAsset.update({ where: { id: assetId }, data: { visibility: 'platform' } });
    const mkVer = (id: string, imageId: string) => ({
      id,
      topologySpec: {},
      topologyGraph: { nodes: [{ id: 'ecs-1', imageId }] },
      scenarioTemplateSpec: { hosts: [{ key: 'ecs-1', imageId }] },
      compiledProvisionSpec: { hosts: [{ key: 'ecs-1', imageId }] },
      compiledSpec: { resources: [{ id: 'ecs-1', config: { imageId } }] },
    });
    const oldV = mkVer('v-old', 'm-imp');
    const curV = mkVer('v-cur', 'm-other');
    await prisma.rangeTemplateVersion.create({
      data: {
        ...oldV,
        templateId: 'tpl-1',
        version: 'v1',
        status: 'published',
        modulePathOrRef: 'm',
        variableSchema: {},
        outputSchema: {},
      },
    });
    await prisma.rangeTemplateVersion.create({
      data: {
        ...curV,
        templateId: 'tpl-1',
        version: 'v2',
        status: 'draft',
        modulePathOrRef: 'm',
        variableSchema: {},
        outputSchema: {},
      },
    });
    await prisma.rangeTemplate.create({
      data: {
        id: 'tpl-1',
        name: 't1',
        slug: 't1',
        version: 'v1',
        ownerUserId: OWNER.id,
        visibility: 'platform',
        modulePathOrRef: 'm',
        variableSchema: {},
        outputSchema: {},
        currentDraftVersionId: curV.id,
        currentPublishedVersionId: oldV.id,
        scenarioTemplateSpec: oldV.scenarioTemplateSpec,
        compiledProvisionSpec: oldV.compiledProvisionSpec,
        compiledSpec: oldV.compiledSpec,
      },
    });
    await expect(svc.updatePlatformAsset(assetId, { visibility: 'private' }, OWNER)).rejects.toThrow(
      '已发布',
    );
    await expect(svc.deleteCustomSnapshot(impSnap.id, {}, ADMIN)).rejects.toThrow('重新发布或回退为私有');
    await prisma.rangeTemplate.update({ where: { id: 'tpl-1' }, data: { visibility: 'private' } });
    await prisma.rangeTemplateVersion.update({
      where: { id: curV.id },
      data: {
        scenarioTemplateSpec: oldV.scenarioTemplateSpec,
        compiledProvisionSpec: oldV.compiledProvisionSpec,
        topologyGraph: oldV.topologyGraph,
      },
    });
    expect(
      await svc.prepareCustomDelete(impSnap.id, ADMIN, false).catch((e) => e.getResponse()),
    ).toMatchObject({ references: [{ kind: 'template', id: 'tpl-1', basis: ['current-draft'] }] });

    const cleanup = jest.fn().mockResolvedValue({ removed: true, status: 'deleted' });
    const svcPack = new ImageCatalogService(
      prisma,
      { getAccountContext: jest.fn().mockResolvedValue(ACCOUNT) } as any,
      { cleanup } as any,
      adminTx,
    );
    await prisma.packedImageArtifact.create({ data: packedArtData(impSnap.id, { imageId: 'm-imp' }) });
    expect(
      await svcPack.prepareCustomDelete(impSnap.id, OWNER, true).catch((e) => e.getResponse()),
    ).not.toHaveProperty('references');
    await prisma.rangeTemplateVersion.update({
      where: { id: curV.id },
      data: {
        scenarioTemplateSpec: curV.scenarioTemplateSpec,
        compiledProvisionSpec: curV.compiledProvisionSpec,
        topologyGraph: curV.topologyGraph,
      },
    });
    const live = await prisma.rangeInstance.create({
      data: {
        name: 'running-test',
        status: 'running',
        runtimeScenarioTemplateSpec: oldV.scenarioTemplateSpec,
      },
    });
    await expect(svc.deleteCustomSnapshot(impSnap.id, {}, ADMIN)).rejects.toThrow('销毁相关实例');
    await prisma.rangeInstance.update({ where: { id: live.id }, data: { status: 'destroyed' } });
    await expect(
      svcPack.deleteCustomSnapshot(impSnap.id, { deleteOwnedSnapshots: true }, OWNER),
    ).resolves.toMatchObject({ removed: true });
    expect(cleanup).toHaveBeenCalledWith(impSnap.id, OWNER);
  });
});

describe('image-import workspace selection & image-tags confirmation', () => {
  afterEach(() => jest.restoreAllMocks());

  it('validates DTO context IDs, binds to workspace active context, and rejects missing/system/cross-workspace scopes', async () => {
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no cloud'));
    const input: CreateImageImportDto = {
      displayName: 'Scoped',
      osType: 'linux',
      architecture: 'x86_64',
      bootMode: 'BIOS',
      imageFormat: 'qcow2',
      systemDiskSize: 40,
      sourceFileName: 'i.qcow2',
      sourceSizeBytes: 4096,
    };
    const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
    await expect(
      pipe.transform(input, { type: 'body', metatype: CreateImageImportDto }),
    ).resolves.toMatchObject(input);
    for (const bad of [null, '', ' '])
      await expect(
        pipe.transform({ ...input, cloudContextId: bad }, { type: 'body', metatype: CreateImageImportDto }),
      ).rejects.toMatchObject({ status: 400 });

    const mkFx = (activeId: string | null = 'ctx-a') => {
      const spaces = new Map([
        ['ws-a', { id: 'ws-a', activeCloudAccountContextId: activeId, archivedAt: null }],
        ['ws-b', { id: 'ws-b', activeCloudAccountContextId: 'ctx-b', archivedAt: null }],
      ]);
      const base = {
        provider: 'alibaba_cloud' as const,
        regionId: 'cn-hangzhou',
        zoneId: 'cn-hangzhou-h',
        accessKeyId: 'ak',
        accessKeySecret: 'sk',
        status: 'ready' as const,
        bucketStatus: 'ready',
      };
      const ctxs = new Map([
        [
          'ctx-a',
          {
            ...base,
            id: 'ctx-a',
            cloudWorkspaceId: 'ws-a',
            accountUid: 'acc-a',
            imageImportBucket: 'bkt-a',
            isActive: false,
          },
        ],
        [
          'ctx-b',
          {
            ...base,
            id: 'ctx-b',
            cloudWorkspaceId: 'ws-b',
            accountUid: 'acc-b',
            imageImportBucket: 'bkt-b',
            isActive: true,
          },
        ],
      ]);
      const db = {
        cloudWorkspace: { findUnique: jest.fn(async ({ where }: any) => spaces.get(where.id) ?? null) },
        cloudAccountContext: { findUnique: jest.fn(async ({ where }: any) => ctxs.get(where.id) ?? null) },
        imageImportJob: { create: jest.fn(async ({ data }: any) => ({ id: 'job', ...data })) },
      };
      return new ImageImportsService(
        db as unknown as PrismaService,
        new CloudAccountContextsService(db as unknown as PrismaService),
        undefined,
        createPrismaStub().adminTx,
      );
    };
    const scopeA = { cloudWorkspaceId: 'ws-a', provider: 'alibaba_cloud' as const, accountUid: 'acc-a' };
    const svc = mkFx();
    expect(
      new URL((await runInCloudWorkspace(scopeA, () => svc.createUpload(input, OWNER))).upload.url).hostname,
    ).toBe('bkt-a.oss-cn-hangzhou.aliyuncs.com');
    await expect(svc.createUpload(input, OWNER)).rejects.toBeInstanceOf(BadRequestException);
    await expect(runInSystemCloudWorkspaceScope(() => svc.createUpload(input, OWNER))).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      runInCloudWorkspace(scopeA, () => mkFx(null).createUpload(input, OWNER)),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      runInCloudWorkspace(scopeA, () => svc.createUpload({ ...input, cloudContextId: 'ctx-b' }, OWNER)),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      runInCloudWorkspace(scopeA, () =>
        mkFx(null).createUpload({ ...input, cloudContextId: 'ctx-a' }, OWNER),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('enforces MCP tag confirmation, replay, password redaction, RBAC & delete race conflicts', async () => {
    const ws = {
      cloudWorkspaceId: 'tag-space',
      provider: 'alibaba_cloud' as const,
      accountUid: ACCOUNT.accountUid,
    };
    const meta = {
      cloudWorkspaceId: ws.cloudWorkspaceId,
      isPlatformManager: false,
      selectedCloudWorkspaceId: null,
    };
    const admin = { ...meta, id: 't-admin', username: 't-admin', role: 'admin' as const };
    const owner = { ...meta, id: 't-owner', username: 't-owner', role: 'user' as const };
    const other = { ...meta, id: 't-other', username: 't-other', role: 'user' as const };
    const req = (u: any): AuthenticatedPlatformRequest => ({
      headers: {},
      adminUser: u,
      authContext: { user: u, source: 'mcp', oauthClientId: 'mcp-gateway' },
    });
    const conf = (r: AuthenticatedPlatformRequest, i: any) => ({
      ...r,
      headers: { 'x-confirmation-id': i.confirmationId, 'x-idempotency-key': i.idempotencyKey },
    });
    const required = async (fn: () => unknown) => {
      try {
        await fn();
        throw new Error('expected');
      } catch (e) {
        expect(e).toBeInstanceOf(ConflictException);
        const r = (e as ConflictException).getResponse() as any;
        expect(r.code).toBe('CONFIRMATION_REQUIRED');
        return r;
      }
    };

    await runInCloudWorkspace(ws, async () => {
      const { prisma, adminTx } = createPrismaStub();
      for (const u of [admin, owner, other])
        await prisma.platformUser.create({ data: { ...u, loginUsername: u.username, passwordHash: 'm' } });
      const svc = new ImageCatalogService(
        prisma,
        { getAccountContext: async () => ACCOUNT } as any,
        undefined,
        adminTx,
      );
      const op = new OperationControlService(prisma, adminTx);
      const defs = new PlatformImageTagsController(svc, op);
      const assets = new PlatformImagesController(svc, op);
      const { assetId } = await seedCustomSnapshot(prisma, adminTx, 'm-owned', {
        displayName: 'priv',
        ownerUserId: owner.id,
        defaultPassword: 'hidden-test-secret',
      });

      const cInfo = await required(() => defs.create(req(admin), { name: 'Web' }));
      const created = (await defs.create(conf(req(admin), cInfo), { name: 'Web' })) as any;
      await defs.create(conf(req(admin), cInfo), { name: 'Web' });
      expect(await prisma.platformImageTag.findMany()).toHaveLength(1);
      await expect(defs.create(req(other), { name: 'Other' })).rejects.toThrow('Admin access');
      await expect(defs.create(req(admin), { name: 'ＷＥＢ' })).rejects.toThrow('已存在');

      const tagId = created.result.id as string;
      const setSpy = jest.spyOn(prisma.platformImageAsset, 'update');
      const sInfo = await required(() => assets.setTags(req(owner), assetId, { tagIds: [tagId] }));
      await expect(assets.setTags(conf(req(other), sInfo), assetId, { tagIds: [tagId] })).rejects.toThrow(
        'does not match',
      );
      expect(
        JSON.stringify(await assets.setTags(conf(req(owner), sInfo), assetId, { tagIds: [tagId] })),
      ).not.toContain('hidden-test-secret');
      await assets.setTags(conf(req(owner), sInfo), assetId, { tagIds: [tagId] });
      expect(setSpy).toHaveBeenCalledTimes(1);
      setSpy.mockRejectedValueOnce({ code: 'P2025' } as never);
      await expect(svc.setPlatformAssetTags(assetId, { tagIds: [tagId] }, owner)).rejects.toThrow('已被删除');

      const dInfo1 = await required(() => defs.remove(req(admin), tagId));
      await expect(defs.remove(conf(req({ ...admin, role: 'user' }), dInfo1), tagId)).rejects.toThrow(
        'Admin access',
      );
      const dInfo = await required(() => defs.remove(req(admin), tagId));
      await expect(
        runInCloudWorkspace({ ...ws, cloudWorkspaceId: 'other-space' }, () =>
          defs.remove(conf(req(admin), dInfo), tagId),
        ),
      ).rejects.toThrow('does not match');
      await expect(defs.remove(conf(req(admin), dInfo), tagId)).resolves.toMatchObject({
        result: { removed: true, platformImageTagId: tagId },
      });
      expect((await getPlatformImageAssetByIdQuery(prisma, assetId))!.tags).toEqual([]);
      expect(
        await prisma.operationAuditEvent.findMany({
          where: { toolName: 'platform_image_tag_delete', phase: 'succeeded', targetId: tagId },
        }),
      ).toHaveLength(1);
    });
  });
});

describe('image-import ownership, recovery & lease fencing', () => {
  let stub: ReturnType<typeof createPrismaStub>,
    prisma: ReturnType<typeof createPrismaStub>['prisma'],
    service: ImageImportsService;
  let job: any,
    image: any,
    snapshots: Map<string, any>,
    calls: Array<{ action: string; parameters: URLSearchParams }>,
    credentials: jest.Mock,
    imageImportJob: any;
  let fault:
    | ((action: string, p: URLSearchParams) => Promise<Response | undefined> | Response | undefined)
    | undefined;
  let restoreEnv: () => void;
  const ownership = () => ({
    CreatedBy: 'cyber-range-platform',
    PlatformImageImportJobId: job.id,
    CyberRangeOwnerUserId: OWNER.id,
    CyberRangeCloudContextId: CTX.id,
  });
  const actions = () => calls.map((c) => c.action);
  const cloudWrites = () =>
    actions().filter((a) =>
      ['ImportImage', 'DeleteImage', 'DeleteSnapshot', 'OSS_DELETE', 'TagResources'].includes(a),
    );
  const submitted = async () => {
    const r = await service.completeUpload(job.id, OWNER);
    expect(r).toMatchObject({ status: 'importing', imageId: 'm-imported' });
    return r;
  };
  const failAndClean = async () => {
    image.Status = 'UnAvailable';
    job.uploadExpiresAt = new Date(0);
    return service.refreshImport(job.id);
  };

  beforeEach(() => {
    restoreEnv = saveEnv('PLATFORM_IMAGE_SECRET_KEY', 'IMAGE_IMPORT_MAX_DURATION_MS');
    process.env.PLATFORM_IMAGE_SECRET_KEY = 'unit-test-image-encryption-key';
    stub = createPrismaStub();
    prisma = stub.prisma;
    job = {
      id: 'image-import-1',
      cloudWorkspaceId: 'legacy-unbound',
      cloudProvider: 'alibaba_cloud',
      cloudAccountContextId: CTX.id,
      cloudAccountUid: CTX.accountUid,
      regionId: CTX.regionId,
      imageImportBucket: CTX.imageImportBucket,
      ownerUserId: OWNER.id,
      displayName: 'Ubuntu Import',
      defaultHostName: 'ubuntu-import',
      defaultPassword: encryptPlatformImageDefaultPassword('SecretPass123!'),
      description: 'local',
      osType: 'linux',
      platform: 'Ubuntu',
      architecture: 'x86_64',
      bootMode: 'BIOS',
      imageFormat: 'qcow2',
      systemDiskSize: 40,
      sourceFileName: 'ubuntu.qcow2',
      sourceContentType: 'application/octet-stream',
      sourceSizeBytes: '4096',
      objectKey: 'image-imports/user-1/request-1/ubuntu.qcow2',
      uploadExpiresAt: new Date(Date.now() + 1800000),
      uploadCompletedAt: null,
      submissionRejected: false,
      lastPolledAt: null,
      status: 'awaiting_upload',
      imageId: null,
      taskId: null,
      sourceSnapshotId: null,
      platformImageAssetId: null,
      cloudImageDeletedAt: null,
      backingSnapshotIds: [],
      deletedSnapshotIds: [],
      snapshotCleanupCompletedAt: null,
      temporaryObjectDeletedAt: null,
      leaseToken: null,
      leaseExpiresAt: null,
      errorMessage: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    image = null;
    snapshots = new Map();
    calls = [];
    fault = undefined;
    imageImportJob = {
      create: jest.fn(async ({ data }) => ({ ...job, ...data })),
      findUnique: jest.fn(async ({ where }) => (where.id === job.id ? { ...job } : null)),
      findMany: jest.fn(async ({ where, take }) =>
        matchesWhere(job, where) ? [{ ...job }].slice(0, take) : [],
      ),
      updateMany: jest.fn(async ({ where, data }) => {
        if (!matchesWhere(job, where)) return { count: 0 };
        Object.assign(job, data, { updatedAt: new Date() });
        return { count: 1 };
      }),
      update: jest.fn(async ({ where, data }) => {
        if (!matchesWhere(job, where)) throw new Error('Lost image import lease');
        Object.assign(job, data, { updatedAt: new Date() });
        return { ...job };
      }),
    };
    (prisma as any).imageImportJob = imageImportJob;
    credentials = jest.fn().mockResolvedValue(CTX);
    service = new ImageImportsService(
      prisma,
      { getCredentials: credentials } as unknown as CloudAccountContextsService,
      undefined,
      stub.adminTx,
    );
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const p = new URL(String(input)).searchParams;
      const action = p.get('Action') ?? `OSS_${init?.method}`;
      calls.push({ action, parameters: p });
      const ov = await fault?.(action, p);
      if (ov) return ov;
      if (action === 'OSS_HEAD') return jsonRes({}, 200, { 'content-length': '4096' });
      if (action === 'OSS_DELETE') return jsonRes(undefined, 204);
      if (action === 'ImportImage') {
        expect([job.status, job.uploadCompletedAt instanceof Date]).toEqual(['importing', true]);
        image = {
          ImageId: 'm-imported',
          ImageName: job.displayName,
          Status: 'Creating',
          Tags: ecsTags(ownership()),
          DiskDeviceMappings: { DiskDeviceMapping: [{ SnapshotId: 's-system' }] },
        };
        snapshots.set('s-system', { SnapshotId: 's-system', Usage: 'image', Tags: ecsTags({}) });
        return jsonRes({ ImageId: image.ImageId, TaskId: 'task-1' });
      }
      if (action === 'DescribeImages') {
        const res =
          image &&
          (!p.get('SnapshotId') ||
            image.DiskDeviceMappings.DiskDeviceMapping.some((m: any) => m.SnapshotId === p.get('SnapshotId')))
            ? [image]
            : [];
        return imgRes(res);
      }
      if (action === 'DescribeSnapshots') {
        const sid = JSON.parse(p.get('SnapshotIds')!)[0];
        const res = snapshots.has(sid) ? [snapshots.get(sid)] : [];
        return jsonRes({ TotalCount: res.length, Snapshots: { Snapshot: res } });
      }
      if (action === 'TagResources') {
        const target = p.get('ResourceType') === 'image' ? image : snapshots.get(p.get('ResourceId.1')!);
        const vals = Object.fromEntries(target.Tags.Tag.map((i: any) => [i.TagKey, i.TagValue]));
        for (let i = 1; p.has(`Tag.${i}.Key`); i++) vals[p.get(`Tag.${i}.Key`)!] = p.get(`Tag.${i}.Value`)!;
        target.Tags = ecsTags(vals);
      }
      if (action === 'DeleteImage') {
        expect(p.get('Force')).toBe('false');
        image = null;
      }
      if (action === 'DeleteSnapshot') {
        expect(p.get('Force')).toBe('false');
        snapshots.delete(p.get('SnapshotId')!);
      }
      return jsonRes({ RequestId: 'mock-request' });
    });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    restoreEnv();
  });

  it('freezes creator, masks secrets, binds ledgers/frozen OSS bucket, drains expired grants, recreates removed assets & retries OSS cleanup', async () => {
    const up = await service.createUpload(
      {
        cloudContextId: CTX.id,
        displayName: job.displayName,
        defaultHostName: job.defaultHostName,
        defaultPassword: 'SecretPass123!',
        osType: 'linux',
        platform: 'Ubuntu',
        architecture: 'x86_64',
        bootMode: 'BIOS',
        imageFormat: 'qcow2',
        systemDiskSize: 40,
        sourceFileName: 'ubuntu.qcow2',
        sourceContentType: job.sourceContentType,
        sourceSizeBytes: 4096,
        creatorUserId: 'spoofed',
      } as any,
      OWNER,
    );
    expect(imageImportJob.create.mock.calls[0][0].data).toMatchObject({
      creatorUserId: OWNER.id,
      ownerUserId: OWNER.id,
      cloudAccountUid: CTX.accountUid,
      defaultPassword: expect.stringMatching(/^enc:v1:/),
    });
    expect(up.job).not.toHaveProperty('defaultPassword');
    expect(up.job).not.toHaveProperty('objectKey');
    expect(up.job).not.toHaveProperty('leaseToken');
    expect(up.upload.url).not.toContain(CTX.accessKeySecret);

    job.creatorUserId = 'original-initiator';
    await service.completeUpload(job.id, { id: 'later-admin', username: 'later-admin', role: 'admin' });
    expect((await listPlatformImageAssetsQuery(prisma))[0]).toMatchObject({
      creatorUserId: 'original-initiator',
      ownerUserId: OWNER.id,
      enabled: false,
    });
    expect(
      (await prisma.billingLedgerResource.findMany())
        .map((r) => [r.cloudResourceType, r.cloudAccountUid])
        .sort(),
    ).toEqual([
      ['image', CTX.accountUid],
      ['snapshot', CTX.accountUid],
    ]);

    image.Progress = '65%';
    await service.refreshImport(job.id);
    expect(await prisma.cloudImageSnapshot.findUnique({ where: { id: job.sourceSnapshotId } })).toMatchObject(
      { status: 'Creating 65%', isAvailable: false },
    );
    image.Status = 'Available';
    const spy = jest
      .spyOn(prisma.platformImageAsset, 'update')
      .mockRejectedValueOnce(new Error('asset unavailable'));
    expect(await service.refreshImport(job.id)).toMatchObject({
      status: 'importing',
      errorMessage: 'asset unavailable',
    });
    spy.mockRestore();
    await prisma.platformImageAsset.delete({ where: { id: job.platformImageAssetId } });
    expect(await service.refreshImport(job.id)).toMatchObject({
      status: 'available',
      temporaryObjectDeletedAt: null,
    });
    expect(await getPlatformImageAssetByIdQuery(prisma, job.platformImageAssetId)).toMatchObject({
      enabled: true,
      ownerUserId: OWNER.id,
    });
    job.uploadExpiresAt = new Date(Date.now() - 60_000);
    await service.refreshPendingImports();
    expect(job.temporaryObjectDeletedAt).toBeNull();
    credentials.mockResolvedValue({ ...CTX, imageImportBucket: 'replacement-bucket' });
    job.uploadExpiresAt = new Date(Date.now() - 6 * 60_000);
    fault = (a) => (a === 'OSS_DELETE' ? jsonRes({}, 500) : undefined);
    await service.refreshImport(job.id);
    expect(job.temporaryObjectDeletedAt).toBeNull();
    fault = undefined;
    await service.refreshPendingImports();
    expect(job.temporaryObjectDeletedAt).toBeInstanceOf(Date);
    expect(job.errorMessage).toBeNull();
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('https://cyber-range-image-test.oss-cn-hangzhou.aliyuncs.com/'),
      expect.objectContaining({ method: 'DELETE' }),
    );

    await service.list({ id: 'admin', username: 'admin', role: 'admin' });
    expect(imageImportJob.findMany).toHaveBeenCalledWith({
      where: { ownerUserId: 'admin' },
      orderBy: { createdAt: 'desc' },
    });
    await service.refreshPendingImports();
    expect(imageImportJob.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 20,
        orderBy: [{ lastPolledAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }],
      }),
    );
  });

  it('recovers overdue Available imports (with or without ImageId) and never times out unconfirmed cloud results', async () => {
    for (const lostImageId of [false, true]) {
      await submitted();
      image.Status = 'Available';
      job.uploadCompletedAt = new Date(Date.now() - 25 * 3_600_000);
      job.uploadExpiresAt = new Date(0);
      if (lostImageId) job.imageId = null;
      calls.length = 0;
      const fresh = new ImageImportsService(
        prisma,
        { getCredentials: credentials } as unknown as CloudAccountContextsService,
        undefined,
        stub.adminTx,
      );
      expect(await fresh.refreshImport(job.id)).toMatchObject({
        status: 'available',
        imageId: 'm-imported',
        cloudImageDeletedAt: null,
      });
      expect(actions().filter((a) => a.startsWith('Delete'))).toEqual([]);
      job.status = 'awaiting_upload';
      job.imageId = null;
      job.temporaryObjectDeletedAt = null;
      job.uploadExpiresAt = new Date(Date.now() + 1800000);
    }
    await submitted();
    job.uploadCompletedAt = new Date(Date.now() - 25 * 3_600_000);
    calls.length = 0;
    for (const err of ['invisible', 'query failure'] as const) {
      fault = (a) =>
        a === 'DescribeImages'
          ? err === 'invisible'
            ? imgRes([])
            : jsonRes({ Code: 'Forbidden' }, 403)
          : undefined;
      expect(await service.refreshImport(job.id)).toMatchObject({
        status: 'importing',
        cloudImageDeletedAt: null,
      });
      expect(actions().filter((a) => a.includes('DELETE') || a.startsWith('Delete'))).toEqual([]);
    }
    fault = undefined;
    process.env.IMAGE_IMPORT_MAX_DURATION_MS = '1';
    job.uploadCompletedAt = new Date(Date.now() - 10_000);
    credentials.mockRejectedValueOnce(new Error('creds down'));
    await service.refreshImport(job.id);
    expect(job.snapshotCleanupCompletedAt).toBeNull();
    await service.refreshImport(job.id);
    expect([job.status, job.snapshotCleanupCompletedAt instanceof Date]).toEqual(['failed', true]);
  });

  it('reclaims failed multi-disk imports and scopes ledger release to the owning account', async () => {
    await submitted();
    await createBillingLedgerResourceQuery(prisma, {
      cloudAccountUid: 'other-account',
      regionId: 'cn-beijing',
      cloudResourceId: 'm-imported',
      cloudResourceType: 'image',
      billingScope: 'platform',
      billingStartAt: new Date(),
      tagsSnapshot: { PlatformImageImportJobId: job.id },
    });
    image.DiskDeviceMappings.DiskDeviceMapping.push({ SnapshotId: 's-data' });
    snapshots.set('s-data', { SnapshotId: 's-data', Usage: 'image', Tags: ecsTags({}) });
    await service.refreshImport(job.id);
    fault = (a, p) =>
      a === 'DeleteSnapshot' && p.get('SnapshotId') === 's-data'
        ? jsonRes({ Code: 'SnapshotBusy' }, 409)
        : undefined;
    await failAndClean();
    expect(job).toMatchObject({
      cloudImageDeletedAt: expect.any(Date),
      deletedSnapshotIds: ['s-system'],
      snapshotCleanupCompletedAt: null,
    });
    fault = undefined;
    await new ImageImportsService(
      prisma,
      { getCredentials: credentials } as unknown as CloudAccountContextsService,
      undefined,
      stub.adminTx,
    ).refreshPendingImports();
    expect(job).toMatchObject({
      snapshotCleanupCompletedAt: expect.any(Date),
      deletedSnapshotIds: ['s-system', 's-data'],
    });
    const ledgers = await prisma.billingLedgerResource.findMany();
    expect(ledgers.find((r) => r.cloudAccountUid === 'other-account')?.releasedAt).toBeNull();
    expect(ledgers.filter((r) => r.cloudAccountUid === CTX.accountUid).every((r) => r.releasedAt)).toBe(true);
  });

  it.each([
    'image still present',
    'snapshot still present',
    'malformed image result',
    'malformed snapshot result',
    'cross-account snapshot',
    'shared snapshot',
    'disk dependency',
    'empty mapping',
    'accepted-image-delete',
  ] as const)('does not falsely finish cleanup for %s', async (reason) => {
    await submitted();
    fault = (a, p) => {
      if ((reason === 'image still present' || reason === 'accepted-image-delete') && a === 'DeleteImage')
        return jsonRes({ RequestId: 'accepted' });
      if (reason === 'snapshot still present' && a === 'DeleteSnapshot') return jsonRes({});
      if (reason === 'malformed image result' && a === 'DescribeImages') return imgRes([], { TotalCount: 1 });
      if (reason === 'malformed snapshot result' && a === 'DescribeSnapshots')
        return jsonRes({ Snapshots: { Snapshot: [] }, TotalCount: 1 });
      if (reason === 'shared snapshot' && a === 'DescribeImages' && p.has('SnapshotId'))
        return imgRes([{ ImageId: 'm-shared', Status: 'Available' }]);
      return undefined;
    };
    if (reason === 'cross-account snapshot')
      snapshots.get('s-system').Tags = ecsTags({ ...ownership(), PlatformImageImportJobId: 'other-job' });
    if (reason === 'disk dependency') snapshots.get('s-system').Usage = 'image_disk';
    if (reason === 'empty mapping') image.DiskDeviceMappings.DiskDeviceMapping = [];
    await failAndClean();
    expect(job.snapshotCleanupCompletedAt).toBeNull();
    if (reason === 'accepted-image-delete') {
      expect(actions().filter((a) => a === 'DeleteImage')).toHaveLength(1);
      expect(actions()).not.toContain('DeleteSnapshot');
      image = null;
      await service.refreshPendingImports();
      expect(job.snapshotCleanupCompletedAt).toBeInstanceOf(Date);
    }
  });

  it('guards unknown submissions, explicit retries, lease takeovers, legacy manifest absence, size checks & account/region mismatches', async () => {
    fault = (a) => (a === 'OSS_HEAD' ? jsonRes({}, 200, { 'content-length': '8192' }) : undefined);
    await expect(service.completeUpload(job.id, OWNER)).rejects.toThrow('大小');
    expect(actions()).not.toContain('ImportImage');
    fault = undefined;
    job.uploadExpiresAt = new Date(0);
    await service.refreshPendingImports();
    expect(job).toMatchObject({ status: 'cancelled', temporaryObjectDeletedAt: expect.any(Date) });

    job.status = 'awaiting_upload';
    job.uploadExpiresAt = new Date(Date.now() + 1800000);
    job.temporaryObjectDeletedAt = null;
    calls.length = 0;
    fault = (a) => {
      if (a === 'ImportImage') {
        image = {
          ImageId: 'm-unk',
          Status: 'Creating',
          Tags: ecsTags(ownership()),
          DiskDeviceMappings: { DiskDeviceMapping: [{ SnapshotId: 's-unk' }] },
        };
        snapshots.set('s-unk', { SnapshotId: 's-unk', Usage: 'image', Tags: ecsTags({}) });
        throw new Error('disconnect');
      }
      return undefined;
    };
    expect(await service.completeUpload(job.id, OWNER)).toMatchObject({ status: 'importing', imageId: null });
    fault = undefined;
    job.uploadExpiresAt = new Date(0);
    await service.refreshPendingImports();
    expect([job.imageId, job.status, actions().filter((a) => a === 'ImportImage').length]).toEqual([
      'm-unk',
      'importing',
      1,
    ]);

    for (const bad of [
      'account',
      'region',
      'multiple',
      'foreign-owner',
      'wrong-id',
      'http200-err',
    ] as const) {
      calls.length = 0;
      credentials.mockResolvedValue(CTX);
      fault = undefined;
      if (bad === 'account') credentials.mockResolvedValue({ ...CTX, accountUid: 'other' });
      if (bad === 'region') credentials.mockResolvedValue({ ...CTX, regionId: 'cn-beijing' });
      if (bad === 'multiple') {
        job.imageId = null;
        fault = (a) => (a === 'DescribeImages' ? imgRes([image, { ...image, ImageId: 'm-2' }]) : undefined);
      }
      if (bad === 'foreign-owner') image.Tags = ecsTags({ ...ownership(), CyberRangeOwnerUserId: 'other' });
      if (bad === 'wrong-id') image.ImageId = 'm-wrong';
      if (bad === 'http200-err')
        fault = (a) =>
          a === 'DescribeImages' ? jsonRes({ Code: 'Forbidden', Message: CTX.accessKeySecret }) : undefined;
      await service.refreshImport(job.id);
      expect(cloudWrites()).toEqual([]);
      expect(job.errorMessage).not.toContain(CTX.accessKeySecret);
      image.ImageId = 'm-unk';
      image.Tags = ecsTags(ownership());
      job.imageId = 'm-unk';
    }

    credentials.mockResolvedValue(CTX);
    fault = undefined;
    image = null;
    job.status = 'failed';
    job.cloudImageDeletedAt = new Date();
    job.backingSnapshotIds = [];
    await service.refreshPendingImports();
    expect(job.snapshotCleanupCompletedAt).toBeNull();
    expect(job.errorMessage).toContain('真实快照清单');

    // Explicit retry only on proven rejection, anti-starvation, and lease takeover fencing
    job.status = 'awaiting_upload';
    job.imageId = null;
    job.cloudImageDeletedAt = null;
    job.uploadExpiresAt = new Date(Date.now() + 1800000);
    job.temporaryObjectDeletedAt = null;
    calls.length = 0;
    fault = (a) => (a === 'ImportImage' ? jsonRes({ Code: 'Throttling.User' }, 429) : undefined);
    expect(await service.completeUpload(job.id, OWNER)).toMatchObject({
      status: 'failed',
      submissionRejected: true,
    });
    fault = undefined;
    expect(await service.retry(job.id, OWNER)).toMatchObject({ status: 'importing', imageId: 'm-imported' });
    const reqs = calls
      .filter((c) => c.action === 'ImportImage')
      .map((c) =>
        Object.fromEntries([...c.parameters].filter(([k]) => k.startsWith('Tag.') || k === 'ClientToken')),
      );
    expect(reqs).toHaveLength(2);
    expect(reqs[0]).toEqual(reqs[1]);

    job.status = 'awaiting_upload';
    job.imageId = null;
    job.uploadCompletedAt = new Date(Date.now() - 25 * 3_600_000);
    job.uploadExpiresAt = new Date(0);
    job.submissionRejected = true;
    job.temporaryObjectDeletedAt = null;
    calls.length = 0;
    const unknown20 = Array.from({ length: 20 }, (_, i) => ({
      ...job,
      id: `unk-${i}`,
      submissionRejected: false,
    }));
    imageImportJob.findMany.mockImplementation(async ({ where, take }: any) =>
      [...unknown20, job].filter((r) => matchesWhere(r, where)).slice(0, take),
    );
    expect(await service.refreshPendingImports()).toBe(1);
    expect([job.status, cloudWrites()]).toEqual(['cancelled', ['OSS_DELETE']]);

    job.status = 'awaiting_upload';
    job.uploadExpiresAt = new Date(Date.now() + 1800000);
    job.submissionRejected = false;
    job.leaseToken = null;
    job.leaseExpiresAt = null;
    calls.length = 0;
    const gate = createGate(),
      atHead = createGate();
    fault = async (a) => {
      if (a === 'OSS_HEAD') {
        atHead.release();
        await gate.promise;
      }
      return undefined;
    };
    const first = service.completeUpload(job.id, OWNER);
    await atHead.promise;
    await service.completeUpload(job.id, OWNER);
    expect(actions()).toEqual(['OSS_HEAD']);
    job.leaseToken = 'replacement';
    job.leaseExpiresAt = new Date(Date.now() + 300000);
    gate.release();
    await expect(first).rejects.toThrow('Lost image import lease');
    expect(actions()).not.toContain('ImportImage');
  });
});

describe('packed-image lifecycle, crash recovery & AAD config', () => {
  const owner = { id: 'owner', role: 'user' } as SessionUserProfile;
  let restoreEnv: () => void;

  beforeEach(() => {
    restoreEnv = saveEnv('CLOUD_CREDENTIALS_ENCRYPTION_KEY', 'PLATFORM_IMAGE_SECRET_KEY');
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = '12'.repeat(32);
    process.env.PLATFORM_IMAGE_SECRET_KEY = 'synthetic-image-key';
  });
  afterEach(() => {
    jest.restoreAllMocks();
    restoreEnv();
  });

  async function lifecycleFixture() {
    const stub = createPrismaStub();
    const { prisma, adminTx } = stub;
    const credentials = jest.fn().mockResolvedValue(CTX);
    const service = new PackedImagesService(
      prisma,
      { getCredentials: credentials } as unknown as CloudAccountContextsService,
      undefined,
      adminTx,
    );
    const state = {
      image: null as any,
      snapshots: new Map<string, any>(),
      calls: [] as URLSearchParams[],
      imageDeleteResponse: null as any,
      failSnapshot: null as string | null,
      contradictorySnapshot: null as string | null,
      sharedSnapshot: null as string | null,
    };
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const p = new URL(String(input)).searchParams;
      state.calls.push(p);
      const action = p.get('Action');
      let body: any = { RequestId: 'mock-request' };
      if (action === 'DescribeDisks')
        body = { ...body, TotalCount: 2, Disks: { Disk: [{ DiskId: 'd-system' }, { DiskId: 'd-data' }] } };
      if (action === 'DescribeImages') {
        const sid = p.get('SnapshotId');
        const items = sid
          ? state.image?.DiskDeviceMappings.DiskDeviceMapping.some((i: any) => i.SnapshotId === sid)
            ? [state.image]
            : []
          : state.image
            ? [state.image]
            : [];
        if (sid && sid === state.sharedSnapshot) items.push({ ImageId: 'm-shared', Status: 'Available' });
        body = { ...body, TotalCount: items.length, Images: { Image: items } };
      }
      if (action === 'DescribeSnapshots') {
        const sid = JSON.parse(p.get('SnapshotIds')!)[0];
        const items = state.snapshots.has(sid) ? [state.snapshots.get(sid)] : [];
        body = {
          ...body,
          TotalCount: items.length,
          Snapshots: { Snapshot: sid === state.contradictorySnapshot ? [] : items },
        };
      }
      if (action === 'TagResources') {
        const snap = state.snapshots.get(p.get('ResourceId.1')!);
        snap.Tags = { Tag: [] };
        for (let n = 1; p.has(`Tag.${n}.Key`); n++)
          snap.Tags.Tag.push({ TagKey: p.get(`Tag.${n}.Key`), TagValue: p.get(`Tag.${n}.Value`) });
      }
      if (action === 'DeleteImage') {
        expect(p.get('Force')).toBe('false');
        if (state.imageDeleteResponse) return jsonRes(state.imageDeleteResponse);
        state.image = null;
      }
      if (action === 'DeleteSnapshot') {
        expect(p.get('Force')).toBe('false');
        const sid = p.get('SnapshotId')!;
        if (sid === state.failSnapshot) return jsonRes({ Code: 'Mock.Fail' });
        state.snapshots.delete(sid);
      }
      return jsonRes(body);
    });
    const art = await service.begin(
      {
        cloudAccountContextId: CTX.id,
        cloudAccountUid: CTX.accountUid,
        regionId: CTX.regionId,
        ownerUserId: owner.id,
        sourceRangeInstanceId: 'range-new',
        sourceHostKey: 'ecs-new',
        sourceInstanceId: 'i-new',
      },
      CTX,
    );
    const bTags = buildBillingTags({
      billingScope: 'user',
      ownerUserId: owner.id,
      platformPackedImageArtifactId: art.id,
      billingStartAt: art.createdAt,
    });
    state.image = {
      ImageId: 'm-owned-new',
      ImageName: 'new-packed',
      Status: 'Creating',
      Tags: ecsTags(bTags),
      DiskDeviceMappings: { DiskDeviceMapping: [{ SnapshotId: 's-system' }, { SnapshotId: 's-data' }] },
    };
    for (const [sid, disk] of [
      ['s-system', 'd-system'],
      ['s-data', 'd-data'],
    ])
      state.snapshots.set(sid, {
        SnapshotId: sid,
        SourceDiskId: disk,
        RegionId: CTX.regionId,
        CreationTime: art.createdAt.toISOString(),
        Usage: 'image',
        Tags: ecsTags({}),
      });
    const { snapshot, assetId } = await seedCustomSnapshot(prisma, adminTx, state.image.ImageId, {
      status: 'Creating',
      isAvailable: false,
      displayName: 'packed',
      ownerUserId: owner.id,
      enabled: false,
    });
    await service.updateClaimed(art.id, art.submissionToken, {
      imageId: state.image.ImageId,
      sourceSnapshotId: snapshot.id,
      platformImageAssetId: assetId,
      status: 'creating',
    });
    await service.endSubmission(art.id, art.submissionToken);
    await service.upsertLedger(
      (await prisma.packedImageArtifact.findUnique({ where: { id: art.id } })) as any,
      state.image.ImageId,
      'image',
    );
    const ready = async () => {
      state.image.Status = 'Available';
      await service.refresh(art.id);
      expect((await prisma.packedImageArtifact.findUnique({ where: { id: art.id } }))?.status).toBe(
        'available',
      );
    };
    const deletes = () =>
      state.calls.filter((p) => p.get('Action')?.startsWith('Delete')).map((p) => p.get('Action'));
    return {
      stub,
      prisma,
      adminTx,
      service,
      credentials,
      artifactId: art.id,
      sourceId: snapshot.id,
      assetId,
      state,
      ready,
      deletes,
    };
  }

  it('tracks multi-disk provenance, resumes partial snapshot cleanup, handles rejections/claims/ledger retries, and blocks foreign snapshots', async () => {
    const f = await lifecycleFixture();
    const srcLedger = await createBillingLedgerResourceQuery(f.prisma, {
      cloudAccountUid: CTX.accountUid,
      regionId: CTX.regionId,
      cloudResourceId: 'i-new',
      cloudResourceType: 'ecs',
      billingScope: 'user',
      ownerUserId: owner.id,
      rangeInstanceId: 'range-new',
      singleInstanceBatchId: 'batch-owned',
      sourceProvisionJobId: 'job-src',
      billingStartAt: new Date(),
      tagsSnapshot: {},
    });
    f.state.image.DiskDeviceMappings.DiskDeviceMapping = [{ SnapshotId: 's-system' }];
    await f.service.refresh(f.artifactId);
    expect((await getPlatformImageAssetByIdQuery(f.prisma, f.assetId))!.enabled).toBe(false);
    f.state.image.DiskDeviceMappings.DiskDeviceMapping.push({ SnapshotId: 's-data' });
    await f.ready();
    expect(
      (await f.prisma.billingLedgerResource.findMany())
        .filter((r) => ['image', 'snapshot'].includes(r.cloudResourceType))
        .every((r) => r.singleInstanceBatchId === 'batch-owned' && r.sourceProvisionJobId === 'job-src'),
    ).toBe(true);
    await f.prisma.billingLedgerResource.update({
      where: { id: srcLedger.id },
      data: { releasedAt: new Date() },
    });
    await f.prisma.platformImageAsset.delete({ where: { id: f.assetId } });
    const createSpy = jest.spyOn(f.prisma.billingLedgerResource, 'create');
    expect((await f.service.restoreAsset(f.artifactId, f.sourceId, 'recollected')).ownerUserId).toBe(
      owner.id,
    );
    expect(createSpy).not.toHaveBeenCalled();

    f.state.failSnapshot = 's-data';
    await expect(f.service.cleanup(f.sourceId, owner)).rejects.toThrow('云资源清理未确认');
    expect(await f.prisma.packedImageArtifact.findUnique({ where: { id: f.artifactId } })).toMatchObject({
      status: 'deleting',
      deletedSnapshotIds: ['s-system'],
    });
    f.state.contradictorySnapshot = 's-data';
    f.state.failSnapshot = null;
    await expect(f.service.cleanup(f.sourceId, owner)).rejects.toThrow();
    f.state.contradictorySnapshot = null;
    const done = await f.service.cleanup(f.sourceId, owner);
    expect(done).toMatchObject({
      removed: true,
      status: 'deleted',
      deletedSnapshotIds: ['s-system', 's-data'],
    });
    const beforeCalls = f.state.calls.length;
    expect(await f.service.cleanup(f.sourceId, owner)).toEqual(done);
    expect(f.state.calls.length).toBe(beforeCalls);

    const f2 = await lifecycleFixture();
    await f2.ready();
    f2.state.imageDeleteResponse = { Code: 'OperationDenied' };
    await expect(f2.service.cleanup(f2.sourceId, owner)).rejects.toThrow();
    expect(await getPlatformImageAssetByIdQuery(f2.prisma, f2.assetId)).toMatchObject({ enabled: true });
    f2.state.imageDeleteResponse = { RequestId: 'accepted' };
    await expect(f2.service.cleanup(f2.sourceId, owner)).rejects.toThrow();
    await f2.adminTx.claimPackedImageArtifact(f2.artifactId, 'other-worker', new Date(Date.now() + 60_000));
    await expect(f2.service.cleanup(f2.sourceId, owner)).rejects.toThrow('正在验证或清理');
    await f2.adminTx.releasePackedImageArtifactClaim(f2.artifactId, 'other-worker');
    f2.state.image = null;
    const origUpd = f2.prisma.billingLedgerResource.update.bind(f2.prisma.billingLedgerResource);
    let failOnce = true;
    const uSpy = jest.spyOn(f2.prisma.billingLedgerResource, 'update').mockImplementation((async (a: any) => {
      if (a.data?.releasedAt && failOnce) {
        failOnce = false;
        throw new Error('db down');
      }
      return origUpd(a);
    }) as any);
    await expect(f2.service.cleanup(f2.sourceId, owner)).rejects.toThrow();
    uSpy.mockImplementation(origUpd as any);
    await expect(f2.service.cleanup(f2.sourceId, owner)).resolves.toMatchObject({ removed: true });

    for (const reason of [
      'foreign owner',
      'foreign disk',
      'foreign region',
      'copied snapshot',
      'shared image',
    ] as const) {
      const f3 = await lifecycleFixture();
      await f3.ready();
      const snap = f3.state.snapshots.get('s-data');
      if (reason === 'foreign owner')
        snap.Tags.Tag.find((t: any) => t.TagKey === 'PlatformUserId').TagValue = 'other';
      if (reason === 'foreign disk') snap.SourceDiskId = 'd-ext';
      if (reason === 'foreign region') snap.RegionId = 'cn-beijing';
      if (reason === 'copied snapshot') snap.SourceSnapshotId = 's-ext';
      if (reason === 'shared image') f3.state.sharedSnapshot = 's-data';
      await expect(f3.service.cleanup(f3.sourceId, owner)).rejects.toThrow();
      expect(f3.deletes()).toEqual([]);
    }
    const f4 = await lifecycleFixture();
    await f4.ready();
    f4.credentials.mockResolvedValue({ ...CTX, accountUid: 'other' });
    await expect(f4.service.cleanup(f4.sourceId, owner)).rejects.toThrow('云账号或地域');
    await expect(
      f4.service.cleanup(f4.sourceId, { id: 'other', role: 'user' } as SessionUserProfile),
    ).rejects.toThrow('不属于');
    await expect(
      f4.service.cleanup('old-without-manifest', { id: 'admin', role: 'admin' } as SessionUserProfile),
    ).rejects.toThrow('旧镜像');
  });

  it('recovers crashed/lost/rejected packs via tags or audit, enforces encrypted config AAD & single-instance password inheritance', async () => {
    const payload = {
      displayName: 'orig display',
      defaultHostName: 'orig-host',
      defaultPassword: 'Synthetic-Password-123!',
      description: 'desc',
    };
    async function mkRecovery() {
      const { prisma, adminTx } = createPrismaStub();
      const credentials = jest.fn().mockResolvedValue(CTX);
      const svc = new PackedImagesService(
        prisma,
        { getCredentials: credentials } as unknown as CloudAccountContextsService,
        undefined,
        adminTx,
      );
      const nodes = new RangeInstanceNodeActionsService(
        prisma,
        {
          getAccountContextById: async () => ACCOUNT,
          getExecutionAccountContext: async () => ACCOUNT,
        } as unknown as SystemConfigService,
        svc,
      );
      const rangeId = (
        await prisma.rangeInstance.create({
          data: {
            name: 'source',
            createdBy: 'owner',
            ownerUserId: 'owner',
            status: 'running',
            resourceSummary: {
              mode: 'opentofu',
              hostIds: { host: 'i-source' },
              executionContext: {
                cloudAccountContextId: CTX.id,
                cloudAccountUid: CTX.accountUid,
                regionId: CTX.regionId,
              },
            } as never,
          },
        })
      ).id;
      const st = { cloudImage: null as any, loseCreate: false, rejectCreate: false, auditRej: false };
      jest.spyOn(globalThis, 'fetch').mockImplementation(async (inp) => {
        const q = new URL(String(inp)).searchParams;
        const action = q.get('Action')!;
        let body: any = { RequestId: 'r' };
        if (action === 'DescribeDisks')
          body = { ...body, TotalCount: 1, Disks: { Disk: [{ DiskId: 'd-source' }] } };
        if (action === 'DescribeAutoSnapshotPolicyEx')
          body = { ...body, TotalCount: 0, AutoSnapshotPolicies: { AutoSnapshotPolicy: [] } };
        if (action === 'CreateImage') {
          const art = (await prisma.packedImageArtifact.findMany())[0]!;
          expect(art.assetConfigCiphertext).toBeTruthy();
          expect(art.assetConfigCiphertext).not.toContain(payload.defaultPassword);
          if (st.rejectCreate)
            return jsonRes({ Code: 'InvalidImageName.Malformed', RequestId: 'rej-req' }, 400);
          st.cloudImage = {
            ImageId: 'm-packed',
            ImageName: 'changed',
            Status: 'Available',
            Tags: ecsTags(
              buildBillingTags({
                billingScope: 'user',
                ownerUserId: art.ownerUserId,
                platformPackedImageArtifactId: art.id,
                billingStartAt: art.createdAt,
              }),
            ),
            DiskDeviceMappings: { DiskDeviceMapping: [{ SnapshotId: 's-packed' }] },
          };
          if (st.loseCreate) throw new Error('lost');
          body = { ...body, ImageId: st.cloudImage.ImageId };
        }
        if (action === 'LookupEvents') {
          const art = (await prisma.packedImageArtifact.findMany())[0]!;
          body = {
            ...body,
            StartTime: q.get('StartTime'),
            EndTime: q.get('EndTime'),
            Events: st.auditRej
              ? [
                  {
                    eventId: 'ae',
                    eventTime: art.createdAt.toISOString().replace(/\.\d{3}Z$/, 'Z'),
                    eventName: 'CreateImage',
                    serviceName: 'Ecs',
                    eventType: 'ApiCall',
                    recipientAccountId: CTX.accountUid,
                    acsRegion: CTX.regionId,
                    requestId: 'rej-audit',
                    errorCode: 'InvalidImageName.Malformed',
                    requestParameters: { ClientToken: art.id, InstanceId: art.sourceInstanceId },
                  },
                ]
              : [],
          };
        }
        if (action === 'DescribeImages')
          body = {
            ...body,
            TotalCount: st.cloudImage ? 1 : 0,
            Images: { Image: st.cloudImage ? [st.cloudImage] : [] },
          };
        if (action === 'DescribeSnapshots') {
          const art = (await prisma.packedImageArtifact.findMany())[0]!;
          const rows = q.has('SnapshotIds')
            ? [
                {
                  SnapshotId: 's-packed',
                  SourceDiskId: 'd-source',
                  RegionId: CTX.regionId,
                  CreationTime: art.createdAt.toISOString(),
                  Usage: 'image',
                  Tags: ecsTags({}),
                },
              ]
            : [];
          body = { ...body, TotalCount: rows.length, Snapshots: { Snapshot: rows } };
        }
        return jsonRes(body);
      });
      return { prisma, svc, nodes, credentials, rangeId, st };
    }

    const r1 = await mkRecovery();
    const origClaim = AdminTransactionsService.prototype.withPackedImageArtifactClaim;
    let crash = true;
    const cSpy = jest
      .spyOn(AdminTransactionsService.prototype, 'withPackedImageArtifactClaim')
      .mockImplementation(async function (this: AdminTransactionsService, id, token, work) {
        const row = await r1.prisma.packedImageArtifact.findUnique({ where: { id } });
        if (crash && row?.imageId && !row.sourceSnapshotId) {
          crash = false;
          throw new Error('crash');
        }
        return origClaim.call(this, id, token, work);
      });
    await expect(
      r1.nodes.run(r1.rangeId, 'host', 'pack-image', payload, { id: 'packing-admin', role: 'admin' }),
    ).rejects.toThrow('打包结果未完整确认');
    cSpy.mockRestore();
    r1.credentials.mockResolvedValue({ ...CTX, accessKeyId: 'rot-ak', accessKeySecret: 'rot-sk' });
    const a1 = (await r1.prisma.packedImageArtifact.findMany())[0]!;
    await Promise.all([r1.svc.refresh(a1.id), r1.svc.refresh(a1.id)]);
    const [asset] = await listPlatformImageAssetsQuery(r1.prisma);
    expect(asset).toMatchObject({
      displayName: payload.displayName,
      creatorUserId: 'packing-admin',
      ownerUserId: 'owner',
      enabled: true,
    });
    expect(decryptPlatformImageDefaultPassword(asset!.defaultPassword)).toBe(payload.defaultPassword);

    const r2 = await mkRecovery();
    r2.st.loseCreate = true;
    await expect(r2.nodes.run(r2.rangeId, 'host', 'pack-image', payload, owner)).rejects.toThrow(
      '未完整确认',
    );
    const [task] = await r2.svc.listTasks(owner, r2.rangeId);
    expect(task).toMatchObject({ state: 'unconfirmed', canVerify: true });
    expect(JSON.stringify(task)).not.toMatch(/defaultPassword|assetConfigCiphertext|Synthetic-Password/);
    expect(await r2.svc.verifyTask(task.id, owner)).toMatchObject({
      state: 'available',
      imageId: 'm-packed',
    });
    expect(await r2.svc.listTasks({ id: 'other', role: 'user' })).toEqual([]);
    await runInCloudWorkspace(
      { cloudWorkspaceId: 'other-space', provider: 'alibaba_cloud', accountUid: CTX.accountUid },
      async () => expect(await r2.svc.listTasks({ id: 'admin', role: 'admin' })).toEqual([]),
    );

    const r3 = await mkRecovery();
    r3.st.loseCreate = true;
    r3.st.auditRej = true;
    await expect(r3.nodes.run(r3.rangeId, 'host', 'pack-image', payload, owner)).rejects.toThrow(
      '未完整确认',
    );
    r3.st.cloudImage = null;
    const [a3] = await r3.prisma.packedImageArtifact.findMany();
    await r3.svc.refresh(a3!.id);
    expect((await r3.prisma.packedImageArtifact.findUnique({ where: { id: a3!.id } }))?.status).toBe(
      'failed',
    );

    const r4 = await mkRecovery();
    r4.st.rejectCreate = true;
    await expect(r4.nodes.run(r4.rangeId, 'host', 'pack-image', payload, owner)).rejects.toThrow('明确拒绝');
    expect(
      readPackedImageDiagnostic((await r4.prisma.packedImageArtifact.findMany())[0]!.errorMessage),
    ).toMatchObject({ phase: 'create_image', cloudErrorCode: 'InvalidImageName.Malformed' });

    const identity = {
      id: 'art',
      cloudProvider: CTX.provider,
      cloudWorkspaceId: 'legacy-unbound',
      cloudAccountContextId: CTX.id,
      cloudAccountUid: CTX.accountUid,
      regionId: CTX.regionId,
      ownerUserId: 'owner',
      sourceRangeInstanceId: 'r',
      sourceHostKey: 'h',
      sourceInstanceId: 'i',
      sourceDiskIds: ['d'],
    };
    const cfg = { ...payload, defaultPassword: encryptPlatformImageDefaultPassword(payload.defaultPassword) };
    const ct = encryptPackedImageAssetConfig(identity, cfg);
    expect(readPackedImageAssetConfig(identity, ct)).toEqual(cfg);
    for (const k of [
      'id',
      'cloudProvider',
      'cloudWorkspaceId',
      'cloudAccountContextId',
      'cloudAccountUid',
      'regionId',
      'ownerUserId',
      'sourceRangeInstanceId',
      'sourceHostKey',
      'sourceInstanceId',
    ]) {
      expect(() => readPackedImageAssetConfig({ ...identity, [k]: 'foreign' }, ct)).toThrow('无法验证或解密');
    }
    const r5 = await mkRecovery();
    await r5.prisma.rangeInstance.update({
      where: { id: r5.rangeId },
      data: {
        instanceMode: 'single',
        singleInstanceConfig: {
          hostKey: 'host',
          hostName: null,
          cloudAccountContextId: CTX.id,
          cloudAccountUid: CTX.accountUid,
          regionId: CTX.regionId,
        } as never,
        runtimeCredentials: { host: { username: 'root', password: 'Original-Synthetic-123!' } },
      },
    });
    expect(
      await r5.nodes.runSingleInstanceAction(r5.rangeId, 'pack-image', { displayName: 'GitLab new' }, owner),
    ).toMatchObject({
      defaultPassword: 'Original-Synthetic-123!',
      platformImageAsset: { displayName: 'GitLab new', defaultHostName: null },
    });
  });
});

describe('aliyun-packed-image-rejection, rpc-boundaries & snapshot-ecs-evidence', () => {
  const originalFetch = global.fetch;
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('validates official ActionTrail CreateImage rejection evidence and bounds diagnostic redaction', async () => {
    const ctx = {
      ...CTX,
      id: 'context',
      regionId: 'cn-beijing',
      accessKeyId: 'synthetic-key',
      accessKeySecret: 'synthetic-secret',
    };
    const art = {
      id: 'artifact',
      cloudProvider: 'alibaba_cloud',
      cloudAccountContextId: 'context',
      cloudAccountUid: '123456',
      regionId: 'cn-beijing',
      sourceInstanceId: 'i-original',
      imageId: null,
      sourceSnapshotId: null,
      platformImageAssetId: null,
      backingSnapshotIds: [],
      createdAt: new Date('2026-10-20T00:13:29Z'),
    } as unknown as PackedImageArtifactRecord;
    const ev = {
      eventId: 'e1',
      eventTime: '2026-10-20T00:13:30Z',
      eventName: 'CreateImage',
      serviceName: 'Ecs',
      eventType: 'ApiCall',
      recipientAccountId: '123456',
      acsRegion: 'cn-beijing',
      requestId: 'request-original',
      errorCode: 'InvalidImageName.Malformed',
      requestParameters: { ClientToken: 'artifact', InstanceId: 'i-original' },
    };
    const mkDeps = (
      events: unknown[],
      opts: { more?: boolean; denied?: boolean; failNextPage?: boolean } = {},
    ) => ({
      now: () => new Date('2026-10-20T00:20:00Z'),
      pause: async () => undefined,
      fetch: jest.fn(async (input: unknown) => {
        const u = new URL(String(input));
        expect([
          u.hostname,
          u.searchParams.get('Action'),
          u.searchParams.get('LookupAttribute.1.Value'),
        ]).toEqual(['actiontrail.cn-beijing.aliyuncs.com', 'LookupEvents', 'CreateImage']);
        return jsonRes(
          {
            StartTime: u.searchParams.get('StartTime'),
            EndTime: u.searchParams.get('EndTime'),
            RequestId: 'r',
            Events: events,
            ...(opts.more ? { NextToken: 'next' } : {}),
          },
          opts.denied || (opts.failNextPage && u.searchParams.has('NextToken')) ? 403 : 200,
        );
      }) as unknown as typeof fetch,
    });

    expect(await readAliyunPackedImageRejection(art, ctx, mkDeps([ev]))).toEqual({
      phase: 'create_image',
      cloudErrorCode: 'InvalidImageName.Malformed',
      cloudRequestId: 'request-original',
    });
    for (const bad of [
      [],
      [{ ...ev, errorCode: 'InternalError' }],
      [{ ...ev, recipientAccountId: 'foreign' }],
      [{ ...ev, requestParameters: { ClientToken: 'foreign', InstanceId: 'i-original' } }],
      [{ ...ev, responseElements: { ImageId: 'm-created' } }],
    ]) {
      expect(await readAliyunPackedImageRejection(art, ctx, mkDeps(bad))).toBeNull();
    }
    for (const opts of [{ more: true, failNextPage: true }, { more: true }, { denied: true }]) {
      expect(await readAliyunPackedImageRejection(art, ctx, mkDeps([ev], opts))).toBeNull();
    }
    const foreignDeps = mkDeps([ev]);
    expect(
      await readAliyunPackedImageRejection(art, { ...ctx, accountUid: 'foreign' }, foreignDeps),
    ).toBeNull();
    expect(foreignDeps.fetch).not.toHaveBeenCalled();

    expect(
      packedImageDiagnostic(
        new AliyunImageRpcError('CreateImage', 'Forbidden.RAM', 403, 'req-1'),
        'create_image',
      ),
    ).toEqual({ phase: 'create_image', cloudErrorCode: 'Forbidden.RAM', cloudRequestId: 'req-1' });
    expect(
      packedImageDiagnostic(
        new AliyunImageRpcError('CreateImage', 'synthetic-secret', 400, 'synthetic-secret'),
        'create_image',
        ['synthetic-secret'],
      ),
    ).toEqual({ phase: 'create_image', cloudErrorCode: 'UNKNOWN' });
  });

  it('sanitizes RPC errors across system/range/image, terminates stalled requests, and preserves body-timeout retries', async () => {
    const creds = {
      accessKeyId: 'SyntheticCloudKey0123456789',
      accessKeySecret: 'SyntheticCloudSecret0123456789',
      regionId: 'cn-test',
    };
    const invoke = (kind: 'native' | 'system' | 'range' | 'sts' | 'image') => {
      if (kind === 'native')
        return (
          new SingleInstanceBatchExecutionService({} as never, {} as never) as any
        ).performAliyunRpcRequest({ ...creds, action: 'DescribeInstances', parameters: {} });
      if (kind === 'system')
        return new SystemConfigService({} as never, {} as never).getInstanceTypeAvailabilityInContext(
          { cpu: 2, memory: 2 },
          {
            ...creds,
            provider: 'alibaba_cloud',
            defaultRegion: creds.regionId,
            defaultZoneId: 'cn-test-a',
            accountUid: '100001',
            accountUidResolved: true,
            imageImportBucket: '',
          },
        );
      if (kind === 'image') return imageRpc(creds, 'DescribeImages');
      if (kind === 'sts')
        return (new CloudAccountContextsService({} as never) as any).resolveAccountUid(
          creds.accessKeyId,
          creds.accessKeySecret,
        );
      return resolveAliyunWindowsDnsHostImages({
        hosts: [{ key: 'host', dns: { servers: ['10.0.0.1'] } }],
        hostImageIds: { host: 'm-f' },
        fallbackImageId: 'm-f',
        runtimeConfig: {
          ...creds,
          provider: 'alibaba_cloud',
          defaultRegion: 'cn-test',
          defaultZoneId: 'cn-test-a',
        },
      } as any);
    };

    for (const kind of ['system', 'range', 'image'] as const) {
      for (const status of [403, 200]) {
        for (const code of [
          'Forbidden',
          `Forbidden.${creds.accessKeyId}`,
          `Forbidden.${creds.accessKeySecret}`,
        ]) {
          global.fetch = jest
            .fn()
            .mockResolvedValue(
              jsonRes({ Code: code, Message: `echo ${creds.accessKeySecret}` }, status),
            ) as typeof fetch;
          const err = (await invoke(kind).catch((v: unknown) => v)) as Error;
          expect(err.message).not.toContain(creds.accessKeyId);
          expect(err.message).not.toContain(creds.accessKeySecret);
          expect(err.message).not.toContain('echo');
          if (code === 'Forbidden') expect(err.message).toContain('Forbidden');
        }
      }
    }

    const timeout = jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => originalTimeout(20));
    global.fetch = jest
      .fn()
      .mockImplementation(
        (_u, init: RequestInit) =>
          new Promise((_r, rej) =>
            init.signal!.addEventListener('abort', () => rej(init.signal!.reason), { once: true }),
          ),
      ) as typeof fetch;
    for (const kind of ['native', 'system', 'range', 'sts'] as const) {
      expect(await invoke(kind).catch((v: unknown) => v)).toBeInstanceOf(Error);
      expect(timeout).toHaveBeenCalledWith(kind === 'sts' ? 15_000 : 30_000);
    }

    global.fetch = jest
      .fn()
      .mockImplementation(async (_u, init: RequestInit) => ({
        ok: true,
        status: 200,
        json: () =>
          new Promise((_r, rej) =>
            init.signal!.addEventListener('abort', () => rej(init.signal!.reason), { once: true }),
          ),
      })) as typeof fetch;
    const finishedAt = new Date('2026-10-14T00:00:00Z');
    for (const kind of ['native', 'system', 'range'] as const) {
      const err = (await invoke(kind).catch((v: unknown) => v)) as Error;
      expect(err.message).toMatch(/timeout|timed out/i);
      expect(
        expiredSingleDestroyDecision(
          {
            id: 's',
            instanceMode: 'single',
            status: 'destroy_failed',
            expiresAt: finishedAt,
            lastJobId: 'd',
            singleInstanceConfig: {
              cloudAccountContextId: 'c',
              cloudAccountUid: '100001',
              regionId: 'cn-test',
            },
          },
          {
            id: 'd',
            rangeInstanceId: 's',
            jobType: 'destroy',
            status: 'failed',
            triggeredBy: 'system:auto-expire',
            retryCount: 0,
            finishedAt,
            errorSummary: err.message,
          },
          new Date(finishedAt.getTime() + 60_000),
        ),
      ).toEqual({ retryCount: 1, supersedeJobId: null });
    }
  });

  it('verifies source-ECS snapshot totals, pre-October parents, audit history & submission-time baselines safely', async () => {
    const creds = {
      provider: 'alibaba_cloud',
      accountUid: '123456',
      accessKeyId: 'mock-ak',
      accessKeySecret: 'mock-sk',
      cloudAccountContextId: 'ctx-owned',
    };
    const now = () => new Date('2026-10-12T02:00:00.000Z');
    const source = (): BillingLedgerResourceRecord => ({
      id: 'ledger-host',
      cloudWorkspaceId: 'space-owned',
      cloudProvider: 'alibaba_cloud',
      cloudAccountUid: '123456',
      regionId: 'cn-hangzhou',
      cloudResourceType: 'ecs',
      cloudResourceId: 'i-owned',
      billingScope: 'user',
      ownerUserId: 'user-owned',
      rangeInstanceId: 'range-owned',
      singleInstanceBatchId: null,
      sourceProvisionJobId: 'job-create',
      billingStartAt: new Date('2026-10-09T00:00:00Z'),
      createdAt: new Date('2026-10-09T00:00:30Z'),
      releasedAt: new Date('2026-10-09T01:30:00Z'),
      tagsSnapshot: {},
      platformImageAssetId: null,
      updatedAt: new Date('2026-10-09T01:30:00Z'),
    });
    const artifact = (): PackedImageArtifactRecord => {
      const row = {
        id: 'artifact-owned',
        cloudProvider: 'alibaba_cloud',
        cloudWorkspaceId: 'space-owned',
        cloudAccountContextId: 'ctx-owned',
        cloudAccountUid: '123456',
        regionId: 'cn-hangzhou',
        ownerUserId: 'user-owned',
        sourceRangeInstanceId: 'range-owned',
        sourceHostKey: 'ecs-owned',
        sourceInstanceId: 'i-owned',
        sourceDiskIds: ['d-owned'],
        imageId: 'm-owned',
        backingSnapshotIds: ['s-owned'],
        sourceSnapshotId: null,
        sourceSnapshotBaseline: null,
        platformImageAssetId: null,
        status: 'deleted',
        deletedSnapshotIds: ['s-owned'],
        createdAt: new Date('2026-10-09T01:00:00Z'),
        updatedAt: new Date('2026-10-10T01:00:00Z'),
        cloudImageDeletedAt: new Date('2026-10-10T01:00:00Z'),
        completedAt: null,
        lastPolledAt: null,
        errorMessage: null,
      } as PackedImageArtifactRecord;
      row.sourceSnapshotBaseline = {
        ...row,
        kind: ALIYUN_PACK_SNAPSHOT_BASELINE_KIND,
        sourceDisks: [{ sourceDiskId: 'd-owned', snapshotIds: [], requestIds: ['snap-req'] }],
        autoSnapshotPolicyIds: [],
        policyRequestIds: ['pol-req'],
        observedAt: '2026-10-09T00:59:50Z',
      };
      return row;
    };
    const proof = (): PlatformBillingProof => {
      const h = source();
      const d = {
        ...h,
        id: 'ledger-disk',
        cloudResourceType: 'disk',
        cloudResourceId: 'd-owned',
      } as BillingLedgerResourceRecord;
      const s = {
        ...h,
        id: 'ledger-snapshot',
        cloudResourceType: 'snapshot',
        cloudResourceId: 's-owned',
        billingStartAt: new Date('2026-10-09T01:00:00Z'),
        releasedAt: new Date('2026-10-10T01:00:00Z'),
      } as BillingLedgerResourceRecord;
      return {
        ledgers: [h, d, s],
        packedImages: [artifact()],
        imageImports: [],
        createdLedgerIds: new Set([h.id, d.id, s.id]),
        unverifiedSourceLedgerIds: new Set(),
        creationJobs: new Map([
          [
            h.id,
            {
              id: 'job-create',
              createdAt: new Date('2026-10-09T00:00:00Z'),
              startedAt: new Date('2026-10-09T00:00:00Z'),
            } as ProvisionJobRecord,
          ],
        ]),
      };
    };
    const ev = (i: Partial<AliyunSnapshotEvent> = {}): AliyunSnapshotEvent => ({
      id: 'ev',
      time: '2026-10-09T01:00:01Z',
      name: 'CreateImage',
      type: 'ApiCall',
      failed: false,
      requestResourceIds: ['i-owned'],
      responseResourceIds: ['m-owned'],
      resourceIds: [],
      ...i,
    });
    const history = (): AliyunSnapshotHistory => ({
      version: 1,
      provider: 'alibaba_cloud',
      cloudWorkspaceId: 'space-owned',
      cloudAccountUid: '123456',
      regionId: 'cn-hangzhou',
      sourceInstanceId: 'i-owned',
      startAt: '2026-10-08T23:59:59Z',
      endAt: '2026-10-10T15:59:59Z',
      observedAt: now().toISOString(),
      requestIds: ['lookup'],
      events: [
        ev({
          id: 'born',
          name: 'RunInstances',
          time: '2026-10-09T00:00:10Z',
          requestResourceIds: [],
          responseResourceIds: ['i-owned'],
        }),
        ev({ id: 'img' }),
        ev({
          id: 'del',
          name: 'DeleteSnapshot',
          time: '2026-10-10T01:00:00Z',
          requestResourceIds: ['s-owned'],
          responseResourceIds: [],
        }),
      ],
    });
    const line = () => ({
      __platformBillingSource: 'DescribeSplitItemBill',
      __platformCloudProvider: 'alibaba_cloud',
      ProductCode: 'snapshot',
      SplitItemID: 'i-owned',
      RegionId: 'cn-hangzhou',
      OwnerID: '123456',
      SplitAccountID: '123456',
      PretaxAmount: '0.000123456789',
      Item: 'PayAsYouGoBill',
    });
    const verify = (c: Partial<Parameters<typeof verifyAliyunSnapshotEcsBillEvidence>[0]> = {}) =>
      verifyAliyunSnapshotEcsBillEvidence({
        line: line(),
        billingDate: '2026-10-10',
        cloudAccountUid: '123456',
        proof: proof(),
        history: history(),
        ...c,
      });

    expect(
      verify({ line: { ...line(), RegionId: undefined, Region: '华东1（杭州）', InstanceID: 'cn-hangzhou' } })
        ?.sourceInstanceId,
    ).toBe('i-owned');
    for (const Item of ['Refund', 'Adjustment']) expect(verify({ line: { ...line(), Item } })).toBeNull();
    const ok = verify()!;
    expect(ok).toMatchObject({
      kind: 'snapshot_ecs',
      sourceLedgerId: 'ledger-host',
      snapshotIds: ['s-owned'],
      artifactIds: ['artifact-owned'],
    });
    expect(ok).not.toHaveProperty('amount');
    expect(
      readAliyunSnapshotEcsScope(
        { ...line(), __platformSnapshotEcsScope: ok },
        proof(),
        '2026-10-10',
        '123456',
      ),
    ).toEqual(ok);

    // Pre-October parent with/without chargeable prior snapshot
    const full = proof();
    const oldImg = artifact();
    Object.assign(oldImg, {
      id: 'art-old',
      imageId: 'm-old',
      backingSnapshotIds: ['s-old'],
      createdAt: new Date('2026-09-20T01:00:00Z'),
      sourceSnapshotBaseline: null,
    });
    full.packedImages.push(oldImg);
    const oldSnap: BillingLedgerResourceRecord = {
      ...full.ledgers[2],
      id: 'ledger-oldsnap',
      cloudResourceId: 's-old',
      billingStartAt: new Date('2026-09-20T01:00:00Z'),
      releasedAt: null,
    };
    full.ledgers.push(oldSnap);
    full.createdLedgerIds.add(oldSnap.id);
    (full.packedImages[0].sourceSnapshotBaseline!.sourceDisks as any[])[0].snapshotIds = ['s-old'];
    full.ledgers
      .filter((r) => ['ecs', 'disk'].includes(r.cloudResourceType))
      .forEach((r) => {
        r.billingStartAt = new Date('2026-09-15T00:00:00Z');
        r.createdAt = new Date('2026-09-15T00:00:30Z');
      });
    Object.assign(full.creationJobs!.get('ledger-host')!, {
      createdAt: new Date('2026-09-15T00:00:00Z'),
      startedAt: new Date('2026-09-15T00:00:00Z'),
    });
    const cur: PlatformBillingProof & { snapshotParentProof: PlatformBillingProof } = {
      ...full,
      ledgers: full.ledgers.filter((r) => r.id === 'ledger-snapshot'),
      packedImages: [full.packedImages[0]],
      createdLedgerIds: new Set(['ledger-snapshot']),
      creationJobs: new Map(),
      snapshotParentProof: full,
    };
    const hPre = history();
    hPre.startAt = '2026-09-14T23:59:59Z';
    hPre.events[0].time = '2026-09-15T00:00:10Z';
    hPre.events.push(ev({ id: 'old-img', time: '2026-09-20T01:00:01Z', responseResourceIds: ['m-old'] }));
    expect(verify({ proof: cur, history: hPre })).toBeNull();
    oldSnap.releasedAt = new Date('2026-09-30T01:00:00Z');
    (full.packedImages[0].sourceSnapshotBaseline!.sourceDisks as any[])[0].snapshotIds = [];
    expect(verify({ proof: cur, history: hPre })?.snapshotIds).toEqual(['s-old', 's-owned']);
    expect(aliyunSnapshotHistoryStartAt(full.ledgers[0], cur)?.toISOString()).toBe(
      '2026-09-14T23:59:59.000Z',
    );

    // Tampered events, baselines, birth/history & scopes
    for (const name of [
      'CreateSnapshot',
      'CreateSnapshotGroup',
      'CopySnapshot',
      'ImportSnapshot',
      'AttachDisk',
      'DetachDisk',
      'ReplaceSystemDisk',
      'ApplyAutoSnapshotPolicy',
      'CreateAutoSnapshotPolicy',
      'ModifyAutoSnapshotPolicyEx',
      'DeleteAutoSnapshotPolicy',
    ]) {
      const h = history();
      h.events.push(
        ev({
          id: 'x',
          name,
          requestResourceIds: ['i-owned', 'd-owned', 's-owned', 'sp-1'],
          responseResourceIds: ['s-foreign'],
        }),
      );
      expect(verify({ history: h })).toBeNull();
    }
    const mutateProof = (fn: (p: PlatformBillingProof) => void) => {
      const p = proof();
      fn(p);
      return p;
    };
    for (const p of [
      mutateProof((x) => {
        x.packedImages[0].sourceSnapshotBaseline = null;
      }),
      mutateProof((x) => {
        x.packedImages[0].sourceSnapshotBaseline!.autoSnapshotPolicyIds = ['sp-f'];
      }),
      mutateProof((x) => {
        (x.packedImages[0].sourceSnapshotBaseline!.sourceDisks as any[])[0].snapshotIds = ['s-f'];
      }),
      mutateProof((x) => {
        x.packedImages[0].sourceSnapshotBaseline!.observedAt = '2026-10-10T15:55:00Z';
      }),
      mutateProof((x) => {
        x.createdLedgerIds.delete('ledger-disk');
      }),
    ])
      expect(verify({ proof: p })).toBeNull();
    for (const h of [
      { ...history(), startAt: '2026-10-09T00:01:00Z' },
      { ...history(), observedAt: '2026-10-10T16:00:00Z' },
      { ...history(), events: history().events.filter((r) => r.name !== 'RunInstances') },
      { ...history(), events: history().events.filter((r) => r.name !== 'CreateImage') },
      { ...history(), events: history().events.map((r, i) => (i === 1 ? { ...r, failed: true } : r)) },
      ...(['cloudWorkspaceId', 'cloudAccountUid', 'regionId', 'sourceInstanceId'] as const).map((k) => ({
        ...history(),
        [k]: 'foreign',
      })),
    ])
      expect(verify({ history: h })).toBeNull();
    expect(verify({ line: { ...line(), SplitItemID: 'cn-hangzhou' } })).toBeNull();
    expect(verify({ line: { ...line(), SplitAccountID: 'foreign' } })).toBeNull();
    for (const k of [
      'sourceLedgerId',
      'sourceInstanceId',
      'cloudWorkspaceId',
      'cloudAccountUid',
      'regionId',
    ]) {
      expect(
        readAliyunSnapshotEcsScope(
          { ...line(), __platformSnapshotEcsScope: { ...ok, [k]: 'foreign' } },
          proof(),
          '2026-10-10',
          '123456',
        ),
      ).toBeNull();
    }
    expect(
      readAliyunSnapshotEcsScope(
        { ...line(), __platformSnapshotEcsScope: ok },
        mutateProof((x) => {
          x.packedImages[0].ownerUserId = 'foreign';
        }),
        '2026-10-10',
        '123456',
      ),
    ).toBeNull();

    // Multi-page/29-day history & baseline collection
    const rawEv = (i: Record<string, unknown> = {}) => ({
      eventId: 'e1',
      eventTime: '2026-10-09T01:00:01Z',
      eventName: 'CreateImage',
      eventType: 'ApiCall',
      eventCategory: 'Management',
      serviceName: 'Ecs',
      acsRegion: 'cn-hangzhou',
      userIdentity: { accountId: '123456', accessKeyId: 'never-store' },
      requestParameters: { instanceId: 'i-owned', password: 'never-store' },
      responseElements: { imageId: 'm-owned' },
      ...i,
    });
    const qHist = (d: Parameters<typeof collectAliyunSnapshotHistory>[2]) =>
      collectAliyunSnapshotHistory(
        creds,
        {
          sourceLedger: source(),
          sourceCreatedAt: new Date('2026-10-08T23:59:59Z'),
          billingDate: '2026-10-10',
        },
        { now, pause: async () => {}, ...d },
      );

    const calls: URLSearchParams[] = [];
    const okH = await qHist({
      fetch: jest.fn(async (u: any) => {
        const p = new URL(String(u)).searchParams;
        calls.push(p);
        const next = p.get('NextToken');
        return jsonRes({
          RequestId: next ? 'r2' : 'r1',
          StartTime: p.get('StartTime'),
          EndTime: p.get('EndTime'),
          Events: [rawEv({ eventId: next ? 'e2' : 'e1' })],
          ...(next ? {} : { NextToken: 'p2' }),
        });
      }) as typeof fetch,
    });
    expect([
      okH?.requestIds,
      okH?.events.length,
      calls[0].get('LookupAttribute.1.Value'),
      calls[0].has('ResourceName'),
    ]).toEqual([['r1', 'r2'], 2, 'Ecs', false]);
    expect(JSON.stringify(okH)).not.toContain('never-store');

    for (const reason of [
      'repeat-token',
      'repeat-event',
      'no-events',
      'invalid-window',
      'foreign-account',
      'missing-region',
      'invalid-token',
      'http-error',
    ] as const) {
      let n = 0;
      const f = jest.fn(async (u: any) => {
        n++;
        const p = new URL(String(u)).searchParams;
        const b: any = {
          RequestId: `r-${n}`,
          StartTime: p.get('StartTime'),
          EndTime: p.get('EndTime'),
          Events: [rawEv({ eventId: `e-${n}` })],
        };
        if (reason === 'repeat-token') b.NextToken = 'same';
        if (reason === 'repeat-event') {
          b.NextToken = n === 1 ? 'next' : undefined;
          b.Events[0].eventId = 'same';
        }
        if (reason === 'no-events') {
          b.Events = [];
          b.NextToken = 'next';
        }
        if (reason === 'invalid-window') b.StartTime = '2026-10-09T01:00:00Z';
        if (reason === 'foreign-account') b.Events[0].userIdentity.accountId = 'foreign';
        if (reason === 'missing-region') delete b.Events[0].acsRegion;
        if (reason === 'invalid-token') b.NextToken = 2;
        return jsonRes(b, reason === 'http-error' ? 403 : 200);
      });
      expect(await qHist({ fetch: f as typeof fetch })).toBeNull();
    }
    const unused = jest.fn();
    expect(await qHist({ now: () => new Date('2027-03-01'), fetch: unused })).toBeNull();
    expect(await qHist({ now: () => new Date('2026-10-10T16:00:00Z'), fetch: unused })).toBeNull();
    expect(unused).not.toHaveBeenCalled();

    const sysH = await qHist({
      fetch: (async (u: any) => {
        const p = new URL(String(u)).searchParams;
        return jsonRes({
          RequestId: 'r',
          StartTime: p.get('StartTime'),
          EndTime: p.get('EndTime'),
          Events: [
            rawEv({
              eventId: '96.227_1606286128938_1',
              eventType: 'AliyunServiceEvent',
              userIdentity: { type: 'system' },
            }),
          ],
        });
      }) as typeof fetch,
    });
    expect(sysH?.events[0].id).toBe('96.227_1606286128938_1');
    const wCalls: URLSearchParams[] = [];
    const wH = await collectAliyunSnapshotHistory(
      creds,
      {
        sourceLedger: source(),
        sourceCreatedAt: new Date('2026-09-01T00:00:00Z'),
        billingDate: '2026-10-10',
      },
      {
        now,
        pause: async () => {},
        fetch: jest.fn(async (u: any) => {
          const p = new URL(String(u)).searchParams;
          wCalls.push(p);
          return jsonRes({
            RequestId: `w-${wCalls.length}`,
            StartTime: p.get('StartTime'),
            EndTime: p.get('EndTime'),
            Events: [
              rawEv({
                eventId: 'eb',
                eventTime: wCalls.length === 1 ? p.get('EndTime') : p.get('StartTime'),
              }),
            ],
          });
        }) as typeof fetch,
      },
    );
    expect([
      wCalls.length,
      wCalls[0].get('EndTime') === wCalls[1].get('StartTime'),
      wH?.events.length,
    ]).toEqual([2, true, 1]);

    const mkBaseFetch = (out: URLSearchParams[], mutate?: (action: string, body: any) => void) =>
      (async (u: any) => {
        const p = new URL(String(u)).searchParams;
        out.push(p);
        const action = p.get('Action')!;
        const body: any = {
          RequestId: `${action}-req`,
          TotalCount: 0,
          ...(action === 'DescribeAutoSnapshotPolicyEx'
            ? { AutoSnapshotPolicies: { AutoSnapshotPolicy: [] } }
            : action === 'DescribeSnapshots'
              ? { Snapshots: { Snapshot: [] } }
              : {}),
        };
        mutate?.(action, body);
        return jsonRes(body);
      }) as typeof fetch;

    const base = await collectAliyunPackSnapshotBaseline(creds, artifact(), { now, fetch: mkBaseFetch([]) });
    expect(base).toMatchObject({
      kind: ALIYUN_PACK_SNAPSHOT_BASELINE_KIND,
      cloudAccountUid: '123456',
      sourceInstanceId: 'i-owned',
      autoSnapshotPolicyIds: [],
    });
    expect(readAliyunPackSnapshotBaseline({ ...artifact(), sourceSnapshotBaseline: base })).toEqual(base);
    expect(
      readAliyunPackSnapshotBaseline({
        ...artifact(),
        sourceSnapshotBaseline: { ...base!, cloudAccountUid: 'foreign' },
      }),
    ).toBeNull();
    for (const reason of [
      'missing-total',
      'count-gap',
      'wrong-disk',
      'duplicate-policy',
      'inventory-error',
    ] as const) {
      expect(
        await collectAliyunPackSnapshotBaseline(creds, artifact(), {
          now,
          fetch: mkBaseFetch([], (a, b) => {
            if (reason === 'missing-total') delete b.TotalCount;
            if (reason === 'count-gap') b.TotalCount = 1;
            if (reason === 'wrong-disk' && a === 'DescribeSnapshots') {
              b.TotalCount = 1;
              b.Snapshots.Snapshot = [{ SnapshotId: 's', SourceDiskId: 'd-foreign' }];
            }
            if (reason === 'duplicate-policy' && a === 'DescribeAutoSnapshotPolicyEx') {
              b.TotalCount = 2;
              b.AutoSnapshotPolicies.AutoSnapshotPolicy = [
                { AutoSnapshotPolicyId: 'sp' },
                { AutoSnapshotPolicyId: 'sp' },
              ];
            }
            if (reason === 'inventory-error') b.Code = 'Forbidden';
          }),
        }),
      ).toBeNull();
    }
    expect(
      (
        await collectAliyunPackSnapshotBaseline(creds, artifact(), {
          now,
          fetch: mkBaseFetch([], (a, b) => {
            if (a === 'DescribeSnapshots') {
              b.TotalCount = 1;
              b.Snapshots.Snapshot = [{ SnapshotId: 's-f', SourceDiskId: 'd-owned' }];
            }
          }),
        })
      )?.sourceDisks[0].snapshotIds,
    ).toEqual(['s-f']);

    for (const complete of [true, false]) {
      const { prisma, adminTx } = createPrismaStub();
      const pCalls: URLSearchParams[] = [];
      jest.spyOn(globalThis, 'fetch').mockImplementation(
        mkBaseFetch(pCalls, (a, b) => {
          if (a === 'DescribeDisks') {
            b.TotalCount = 1;
            b.Disks = { Disk: [{ DiskId: 'd-owned' }] };
          }
          if (!complete && a === 'DescribeAutoSnapshotPolicyEx') b.Code = 'Forbidden';
        }),
      );
      const val = await new PackedImagesService(
        prisma,
        {} as CloudAccountContextsService,
        undefined,
        adminTx,
      ).begin(
        {
          cloudAccountContextId: CTX.id,
          cloudAccountUid: CTX.accountUid,
          regionId: CTX.regionId,
          ownerUserId: 'user-owned',
          sourceRangeInstanceId: 'range-owned',
          sourceHostKey: 'ecs-owned',
          sourceInstanceId: 'i-owned',
        },
        CTX,
      );
      expect([
        Boolean(val.sourceSnapshotBaseline),
        pCalls.every((p) => p.get('Action')?.startsWith('Describe')),
      ]).toEqual([complete, true]);
    }
  });
});
