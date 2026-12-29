import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

import { buildBillingTags } from '../src/admin/billing-tagging';
import { CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { ImageCatalogService } from '../src/admin/image-catalog.service';
import { ImageImportsService } from '../src/admin/image-imports.service';
import { encryptPackedImageAssetConfig } from '../src/admin/packed-image-asset-config';
import { PackedImagesService } from '../src/admin/packed-images.service';
import {
  decryptPlatformImageDefaultPassword,
  encryptPlatformImageDefaultPassword,
} from '../src/admin/platform-image-password';
import { SystemConfigService } from '../src/admin/system-config.service';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import * as adminQueries from '../src/database/admin-queries';
import {
  AdminTransactionsService,
  listPlatformImageAssetsQuery,
} from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { assertLocalTestDatabaseUrl } from './support/postgres-teaching-harness';

jest.setTimeout(40_000);
const url = process.env.PACKED_IMAGE_TEST_DATABASE_URL;
const scoped = <T>(w: () => Promise<T>) => runInSystemCloudWorkspaceScope(w);

(url ? describe : describe.skip)(
  'Packed image recovery, image tags, Tencent source proof & removal reservations (PostgreSQL)',
  () => {
    let prisma: PrismaService, adminTx: AdminTransactionsService;
    const origCloudKey = process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY,
      origImgKey = process.env.PLATFORM_IMAGE_SECRET_KEY;
    const source = {
      id: 'packed-proof',
      cloudProvider: 'alibaba_cloud' as const,
      cloudWorkspaceId: 'legacy-unbound',
      cloudAccountContextId: 'ctx-frozen',
      cloudAccountUid: '100001',
      regionId: 'cn-hangzhou',
      ownerUserId: 'packed-owner',
      sourceRangeInstanceId: 'packed-range',
      sourceHostKey: 'host',
      sourceInstanceId: 'i-source',
      sourceDiskIds: ['d-source'],
    };
    const baseline = (ident: Record<string, unknown>) => ({
      ...ident,
      kind:
        ident.cloudProvider === 'tencent_cloud'
          ? 'native_tencent_pack_snapshot_baseline_v1'
          : 'native_alibaba_pack_snapshot_baseline_v1',
    });

    const cleanup = async () => {
      await prisma.imageImportJob.deleteMany();
      await prisma.packedImageArtifact.deleteMany();
      await prisma.billingLedgerResource.deleteMany();
      await prisma.platformImageAssetTag.deleteMany();
      await prisma.platformImageTag.deleteMany();
      await prisma.platformImageAsset.deleteMany();
      await prisma.cloudImageSnapshot.deleteMany();
      await prisma.cloudImageImportBucket.deleteMany();
      await prisma.rangeInstance.deleteMany();
      await prisma.cloudAccountContext.deleteMany();
      await prisma.platformUser.deleteMany({
        where: {
          id: {
            in: [
              source.ownerUserId,
              'owner',
              'image-tags-admin',
              'image-tags-owner',
              'image-source-actor',
              'foreign-image-source-actor',
            ],
          },
        },
      });
      await prisma.cloudWorkspace.deleteMany({
        where: { id: { in: ['image-proof-fixture', 'foreign-fixture'] } },
      });
    };

    beforeAll(async () => {
      assertLocalTestDatabaseUrl(url!, 'Packed image DB tests', '/packed_image_test');
      Object.assign(process.env, {
        CLOUD_CREDENTIALS_ENCRYPTION_KEY: '12'.repeat(32),
        PLATFORM_IMAGE_SECRET_KEY: 'synthetic-image-key',
      });
      prisma = new PrismaService({ datasources: { db: { url: url! } } });
      await prisma.$connect();
      adminTx = new AdminTransactionsService(prisma);
    });
    beforeEach(cleanup);
    afterAll(async () => {
      if (prisma) {
        await cleanup();
        await prisma.$disconnect();
      }
      if (origCloudKey === undefined) delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
      else process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = origCloudKey;
      if (origImgKey === undefined) delete process.env.PLATFORM_IMAGE_SECRET_KEY;
      else process.env.PLATFORM_IMAGE_SECRET_KEY = origImgKey;
    });

    it.each(['alibaba_cloud', 'tencent_cloud'] as const)(
      'enforces immutable %s baseline/config/identity and lease fencing',
      async (cloudProvider) => {
        const ident = { ...source, cloudProvider },
          proof = baseline(ident);
        const art = await prisma.packedImageArtifact.create({
          data: { ...ident, sourceSnapshotBaseline: proof as any },
        });
        await prisma.packedImageArtifact.update({
          where: { id: art.id },
          data: { imageId: cloudProvider === 'tencent_cloud' ? 'img-f' : 'm-f', status: 'creating' },
        });
        for (const data of [
          { sourceSnapshotBaseline: { ...proof, observedAt: 'x' } },
          { ownerUserId: 'f' },
          { cloudAccountUid: 'f' },
          { regionId: 'f' },
          { sourceDiskIds: ['d-f'] },
        ]) {
          await expect(prisma.packedImageArtifact.update({ where: { id: art.id }, data })).rejects.toThrow();
        }
        await expect(
          prisma.$executeRaw`UPDATE "PackedImageArtifact" SET "sourceSnapshotBaseline" = NULL WHERE id = ${art.id}`,
        ).rejects.toThrow();
        const wrongKind =
          cloudProvider === 'tencent_cloud'
            ? 'native_alibaba_pack_snapshot_baseline_v1'
            : 'native_tencent_pack_snapshot_baseline_v1';
        await expect(
          prisma.packedImageArtifact.create({
            data: {
              ...ident,
              id: 'wk',
              sourceSnapshotBaseline: { ...proof, id: 'wk', kind: wrongKind } as any,
            },
          }),
        ).rejects.toThrow();
        await expect(
          prisma.packedImageArtifact.create({
            data: {
              ...ident,
              id: 'st',
              sourceSnapshotBaseline: baseline({ ...ident, id: 'st' }),
              status: 'creating',
            },
          }),
        ).rejects.toThrow();

        if (cloudProvider === 'alibaba_cloud') {
          const ct = encryptPackedImageAssetConfig(
            { ...source, id: 'cfg-art' },
            {
              displayName: 'orig',
              defaultHostName: 'orig-h',
              defaultPassword: encryptPlatformImageDefaultPassword('Syn-123!'),
              description: 'd',
            },
          );
          const ca = await prisma.packedImageArtifact.create({
            data: {
              ...source,
              id: 'cfg-art',
              assetConfigCiphertext: ct,
              leaseToken: 'sub',
              leaseExpiresAt: new Date(Date.now() + 60_000),
            },
          });
          await expect(
            prisma.packedImageArtifact.update({
              where: { id: ca.id },
              data: { assetConfigCiphertext: null },
            }),
          ).rejects.toThrow();
          await expect(
            prisma.packedImageArtifact.create({
              data: { ...source, id: 'plain', assetConfigCiphertext: 'not-enc' },
            }),
          ).rejects.toThrow();
          const leg = await prisma.packedImageArtifact.create({ data: { ...source, id: 'leg-null' } });
          await expect(
            prisma.packedImageArtifact.update({ where: { id: leg.id }, data: { assetConfigCiphertext: ct } }),
          ).rejects.toThrow();
          // Lease fencing
          const worker = new AdminTransactionsService(prisma);
          expect(await worker.claimPackedImageArtifact(ca.id, 'racer', new Date(Date.now() + 60_000))).toBe(
            false,
          );
          await adminTx.withPackedImageArtifactClaim(ca.id, 'sub', (tx) =>
            tx.packedImageArtifact.update({
              where: { id: ca.id },
              data: { imageId: 'm-k', status: 'creating' },
            }),
          );
          await prisma.packedImageArtifact.update({
            where: { id: ca.id },
            data: { leaseExpiresAt: new Date(0) },
          });
          expect(await worker.claimPackedImageArtifact(ca.id, 'rec', new Date(Date.now() + 60_000))).toBe(
            true,
          );
          await expect(
            adminTx.withPackedImageArtifactClaim(ca.id, 'sub', (tx) =>
              tx.packedImageArtifact.update({ where: { id: ca.id }, data: { status: 'available' } }),
            ),
          ).rejects.toThrow();
        }
      },
    );

    it('recovers one asset after a real API process exit following durable imageId without a second CreateImage', async () => {
      await prisma.platformUser.create({
        data: {
          id: source.ownerUserId,
          username: source.ownerUserId,
          loginUsername: source.ownerUserId,
          passwordHash: 'syn',
          role: 'user',
        },
      });
      const range = await adminTx.createRangeInstance({
        name: 'restart-src',
        createdBy: source.ownerUserId,
        ownerUserId: source.ownerUserId,
        status: 'running',
        resourceSummary: {
          mode: 'opentofu',
          hostIds: { host: source.sourceInstanceId },
          executionContext: {
            cloudAccountContextId: source.cloudAccountContextId,
            cloudAccountUid: source.cloudAccountUid,
            regionId: source.regionId,
          },
        } as never,
      });
      const compiled = resolve(__dirname, '../dist/apps/api/src');
      const script = `
      const { PrismaService } = require(${JSON.stringify(compiled + '/database/prisma.service.js')});
      const { AdminTransactionsService } = require(${JSON.stringify(compiled + '/database/admin-transactions.service.js')});
      const { PackedImagesService } = require(${JSON.stringify(compiled + '/admin/packed-images.service.js')});
      const { RangeInstanceNodeActionsService } = require(${JSON.stringify(compiled + '/admin/range-instance-node-actions.service.js')});
      const prisma = new PrismaService();
      const adminTx = new AdminTransactionsService(prisma);
      const account = {
        provider: 'alibaba_cloud',
        cloudAccountContextId: 'ctx-frozen',
        accountUid: '100001',
        accountUidResolved: true,
        defaultRegion: 'cn-hangzhou',
        defaultZoneId: 'cn-hangzhou-h',
        accessKeyId: 'syn-ak',
        accessKeySecret: 'syn-sk',
        imageImportBucket: '',
      };
      global.fetch = async inp => {
        const a = new URL(String(inp)).searchParams.get('Action');
        let b = { RequestId: 'r' };
        if (a === 'DescribeDisks') b = { ...b, TotalCount: 1, Disks: { Disk: [{ DiskId: 'd-source' }] } };
        else if (a === 'DescribeAutoSnapshotPolicyEx') b = { ...b, TotalCount: 0, AutoSnapshotPolicies: { AutoSnapshotPolicy: [] } };
        else if (a === 'DescribeSnapshots') b = { ...b, TotalCount: 0, Snapshots: { Snapshot: [] } };
        else if (a === 'CreateImage') { process.stdout.write('CREATE_IMAGE\\n'); b.ImageId = 'm-process-packed'; }
        else throw new Error('Unexpected: ' + a);
        return new Response(JSON.stringify(b), { status: 200 });
      };
      const persist = adminTx.withPackedImageArtifactClaim.bind(adminTx);
      adminTx.withPackedImageArtifactClaim = async (id, token, work) => {
        const row = await prisma.packedImageArtifact.findUnique({ where: { id } });
        if (row.imageId && !row.sourceSnapshotId) { process.exit(73); }
        return persist(id, token, work);
      };
      const nodes = new RangeInstanceNodeActionsService(
        prisma,
        { getAccountContextById: async () => account },
        new PackedImagesService(prisma, {}, undefined, adminTx),
        undefined,
        adminTx,
      );
      nodes
        .run(
          ${JSON.stringify(range.id)},
          'host',
          'pack-image',
          {
            displayName: 'orig display',
            defaultHostName: 'orig-host',
            defaultPassword: 'Synthetic-Password-123!',
            description: 'orig desc',
          },
          { id: 'packed-owner', role: 'user' },
        )
        .then(() => process.exit(1))
        .catch(e => {
          process.stderr.write(e.message);
          process.exit(2);
        });
    `;
      const exited = spawnSync(process.execPath, ['-e', script], {
        env: { ...process.env, DATABASE_URL: url!, NODE_ENV: 'test' },
        encoding: 'utf8',
        timeout: 25_000,
      });
      expect({ status: exited.status, stderr: exited.stderr }).toMatchObject({ status: 73, stderr: '' });
      expect(exited.stdout.match(/CREATE_IMAGE/g)).toHaveLength(1);
      const [art] = await prisma.packedImageArtifact.findMany();
      expect(art).toMatchObject({
        imageId: 'm-process-packed',
        status: 'creating',
        platformImageAssetId: null,
      });
      expect(art.assetConfigCiphertext).not.toContain('Synthetic-Password-123!');
      await prisma.packedImageArtifact.update({
        where: { id: art.id },
        data: { leaseExpiresAt: new Date(0) },
      });
      const tags = buildBillingTags({
        billingScope: 'user',
        ownerUserId: art.ownerUserId,
        platformPackedImageArtifactId: art.id,
        billingStartAt: art.createdAt,
      });
      const calls: string[] = [];
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (inp) => {
        const a = new URL(String(inp)).searchParams.get('Action')!;
        calls.push(a);
        let b: any = { RequestId: 'r' };
        if (a === 'DescribeImages')
          b = {
            ...b,
            TotalCount: 1,
            Images: {
              Image: [
                {
                  ImageId: art.imageId,
                  ImageName: 'changed',
                  Status: 'Available',
                  Tags: { Tag: Object.entries(tags).map(([TagKey, TagValue]) => ({ TagKey, TagValue })) },
                  DiskDeviceMappings: { DiskDeviceMapping: [{ SnapshotId: 's-proc' }] },
                },
              ],
            },
          };
        else if (a === 'DescribeSnapshots')
          b = {
            ...b,
            TotalCount: 1,
            Snapshots: {
              Snapshot: [
                {
                  SnapshotId: 's-proc',
                  SourceDiskId: 'd-source',
                  RegionId: source.regionId,
                  CreationTime: art.createdAt.toISOString(),
                  Usage: 'image',
                  Tags: { Tag: [] },
                },
              ],
            },
          };
        return new Response(JSON.stringify(b), { status: 200 });
      });
      const restarted = new PrismaService({ datasources: { db: { url: url! } } });
      try {
        const worker = new PackedImagesService(restarted, {
          getCredentials: async () => ({
            id: source.cloudAccountContextId,
            provider: source.cloudProvider,
            accountUid: source.cloudAccountUid,
            regionId: source.regionId,
            zoneId: 'cn-hangzhou-h',
            accessKeyId: 'rot-ak',
            accessKeySecret: 'rot-sk',
            imageImportBucket: '',
            status: 'ready',
          }),
        } as unknown as CloudAccountContextsService);
        const failWrite = jest
          .spyOn(adminQueries, 'collectPlatformImageAssetQuery')
          .mockRejectedValueOnce(new Error('tx fail'));
        await worker.refresh(art.id);
        failWrite.mockRestore();
        expect(await listPlatformImageAssetsQuery(restarted)).toHaveLength(0);
        await Promise.all([worker.refresh(art.id), worker.refresh(art.id)]);
        const assets = await listPlatformImageAssetsQuery(restarted);
        expect(assets).toHaveLength(1);
        expect(decryptPlatformImageDefaultPassword(assets[0].defaultPassword)).toBe(
          'Synthetic-Password-123!',
        );
        expect(calls).not.toContain('CreateImage');
      } finally {
        fetchSpy.mockRestore();
        await restarted.$disconnect();
      }
    });

    it('fences snapshot/import workers, preserves missing sources, manages tags & enforces Tencent bucket/removal isolation', async () => {
      const admin = { id: 'image-tags-admin', username: 'image-tags-admin', role: 'admin' as const };
      const owner = { id: 'owner', username: 'owner', role: 'user' as const };
      for (const u of [admin, owner])
        await prisma.platformUser.create({ data: { ...u, loginUsername: u.username, passwordHash: 'm' } });

      // Snapshot preservation + Deleted terminal guard
      const snapIn = {
        provider: 'alibaba_cloud' as const,
        accountUid: '100001',
        regionId: 'cn-hangzhou',
        scope: 'custom' as const,
        snapshots: [
          {
            imageId: 'm-owned',
            sourceImageName: 'orig',
            status: 'Available',
            isAvailable: true,
            lastSyncedAt: new Date(),
          },
        ],
      };
      await adminTx.upsertImageSnapshots(snapIn);
      const [srcSnap] = await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'm-owned' } });
      const asset = await adminQueries.collectPlatformImageAssetQuery(prisma, {
        snapshotId: srcSnap.id,
        displayName: 'priv',
        ownerUserId: 'owner',
        visibility: 'private',
        defaultHostName: 'ret-h',
        defaultPassword: 'enc',
        description: 'ret',
      });
      await prisma.platformImageAsset.update({ where: { id: asset.id }, data: { enabled: false } });
      await adminQueries.collectPlatformImageAssetQuery(prisma, {
        snapshotId: srcSnap.id,
        displayName: 'rep',
        ownerUserId: null,
        visibility: 'platform',
        preserveExisting: true,
      });
      expect(await adminQueries.getPlatformImageAssetByIdQuery(prisma, asset.id)).toMatchObject({
        ownerUserId: 'owner',
        defaultHostName: 'ret-h',
        enabled: false,
      });
      await adminTx.reconcileImageSnapshots({ ...snapIn, snapshots: [] });
      expect(await prisma.cloudImageSnapshot.findUnique({ where: { id: srcSnap.id } })).toMatchObject({
        status: 'Missing',
        isAvailable: false,
      });
      await adminTx.upsertImageSnapshots({
        ...snapIn,
        snapshots: [{ ...snapIn.snapshots[0], status: 'Deleted', isAvailable: false }],
      });
      await adminTx.upsertImageSnapshots(snapIn);
      expect((await prisma.cloudImageSnapshot.findUnique({ where: { id: srcSnap.id } }))?.status).toBe(
        'Deleted',
      );

      // Import worker lease fencing
      await prisma.cloudAccountContext.create({
        data: {
          id: 'ctx',
          displayName: 'f',
          accountUid: '100001',
          regionId: 'cn-hangzhou',
          zoneId: 'cn-hangzhou-h',
          accessKeyId: 'm',
          accessKeySecret: 'm',
          imageImportBucket: 'b',
        },
      });
      const impJob = await prisma.imageImportJob.create({
        data: {
          cloudAccountContextId: 'ctx',
          cloudAccountUid: '100001',
          regionId: 'cn-hangzhou',
          imageImportBucket: 'b',
          ownerUserId: 'owner',
          displayName: 'f',
          osType: 'linux',
          architecture: 'x86_64',
          bootMode: 'BIOS',
          imageFormat: 'qcow2',
          systemDiskSize: 40,
          sourceFileName: 'f.qcow2',
          sourceContentType: 'application/octet-stream',
          sourceSizeBytes: '1024',
          objectKey: 'f/o',
          uploadExpiresAt: new Date(Date.now() + 60_000),
        },
      });
      const ia = new ImageImportsService(prisma, {} as CloudAccountContextsService) as any,
        ib = new ImageImportsService(prisma, {} as CloudAccountContextsService) as any;
      let rel!: () => void, ent!: () => void, stale: any;
      const pBlk = new Promise<void>((r) => {
          rel = r;
        }),
        pAcq = new Promise<void>((r) => {
          ent = r;
        });
      const f1 = ia.withClaim(impJob.id, async (h: any) => {
        stale = h;
        await ia.updateJob(h, {
          status: 'failed',
          imageId: 'm-f',
          backingSnapshotIds: ['s1', 's2'],
          deletedSnapshotIds: ['s1'],
        });
        ent();
        await pBlk;
      });
      await pAcq;
      let overlapped = false;
      await ib.withClaim(impJob.id, async () => {
        overlapped = true;
      });
      expect(overlapped).toBe(false);
      await prisma.imageImportJob.update({ where: { id: impJob.id }, data: { leaseExpiresAt: new Date(0) } });
      await ib.withClaim(impJob.id, async (h: any) => {
        await expect(ia.updateJob(stale, { snapshotCleanupCompletedAt: new Date() })).rejects.toThrow();
        await ib.updateJob(h, { deletedSnapshotIds: ['s1', 's2'] });
      });
      rel();
      await f1;
      expect(await prisma.imageImportJob.findUnique({ where: { id: impJob.id } })).toMatchObject({
        deletedSnapshotIds: ['s1', 's2'],
        snapshotCleanupCompletedAt: null,
      });

      // Image tags normalization, RBAC & cascade deletion
      const catalog = new ImageCatalogService(prisma, {
        getAccountContext: async () => ({
          provider: 'alibaba_cloud',
          accountUid: '100001',
          defaultRegion: 'cn-hangzhou',
        }),
      } as unknown as SystemConfigService);
      const tWeb = await catalog.createPlatformImageTag({ name: '  Ｗｅｂ  ' }, admin);
      const tKeep = await catalog.createPlatformImageTag({ name: 'Keep' }, admin);
      await expect(catalog.createPlatformImageTag({ name: 'WEB' }, admin)).rejects.toThrow('已存在');
      await expect(catalog.createPlatformImageTag({ name: 'U' }, owner)).rejects.toThrow('Admin');
      await catalog.setPlatformAssetTags(asset.id, { tagIds: [tKeep.id, tWeb.id] }, owner);
      await expect(catalog.setPlatformAssetTags(asset.id, { tagIds: [] }, admin)).rejects.toThrow(
        'not found',
      );
      const delRace = await Promise.allSettled([
        catalog.setPlatformAssetTags(asset.id, { tagIds: [tKeep.id, tWeb.id] }, owner),
        catalog.deletePlatformImageTag(tWeb.id, admin),
      ]);
      expect(delRace[1].status).toBe('fulfilled');
      expect(
        (await adminQueries.getPlatformImageAssetByIdQuery(prisma, asset.id))!.tags.map((t) => t.id),
      ).toEqual([tKeep.id]);

      // Tencent source proof + active bucket slot + foreign isolation + image removal reservation
      const tScope = {
        cloudWorkspaceId: 'image-proof-fixture',
        provider: 'tencent_cloud' as const,
        accountUid: '123456',
        isReadOnly: false,
      };
      const fScope = { ...tScope, cloudWorkspaceId: 'foreign-fixture', accountUid: '654321' };
      await prisma.cloudWorkspace.createMany({
        data: [
          { id: tScope.cloudWorkspaceId, provider: 'tencent_cloud', accountUid: '123456', displayName: 't' },
          { id: fScope.cloudWorkspaceId, provider: 'tencent_cloud', accountUid: '654321', displayName: 'f' },
        ],
      });
      await runInCloudWorkspace(tScope, async () => {
        await adminTx.upsertImageSnapshots({
          provider: 'tencent_cloud',
          accountUid: tScope.accountUid,
          regionId: 'ap-guangzhou',
          scope: 'custom',
          snapshots: [
            {
              imageId: 'img-owned',
              sourceImageName: 'f',
              minimumSystemDiskSize: 80,
              lastSyncedAt: new Date(),
            },
          ],
        });
        await adminTx.upsertImageSnapshots({
          provider: 'tencent_cloud',
          accountUid: tScope.accountUid,
          regionId: 'ap-guangzhou',
          scope: 'custom',
          snapshots: [
            { imageId: 'img-owned', sourceImageName: 'f', status: 'Deleting', lastSyncedAt: new Date() },
          ],
        });
        expect(
          (await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'img-owned' } }))[0]
            .minimumSystemDiskSize,
        ).toBe(80);
        const bIn = (nonce: string) => ({
          cloudAccountContextId: 'ctx-f',
          cloudProvider: 'tencent_cloud' as const,
          cloudAccountUid: tScope.accountUid,
          appId: '1250000000',
          regionId: 'ap-guangzhou',
          bucketName: `f-${nonce}-1250000000`,
          creationNonce: nonce,
          creatorUserId: 'owner',
          ownershipMarkerKey: `p/${nonce}.json`,
          activeSlot: 'slot-1',
        });
        expect(
          (
            await Promise.allSettled(
              ['1', '2'].map((n) => prisma.cloudImageImportBucket.create({ data: bIn(n) as never })),
            )
          ).filter((r) => r.status === 'fulfilled'),
        ).toHaveLength(1);
        const row = (await prisma.cloudImageImportBucket.findUnique({ where: { activeSlot: 'slot-1' } }))!;
        await expect(
          prisma.cloudImageImportBucket.update({
            where: { id: row.id },
            data: { cloudAccountContextId: 'other' },
          }),
        ).rejects.toThrow('immutable');
        await expect(
          runInCloudWorkspace(fScope, () =>
            prisma.cloudImageImportBucket.update({ where: { id: row.id }, data: { status: 'ready' } }),
          ),
        ).rejects.toThrow();
      });

      // Cloud image removal reservation & restore/complete
      const rWs = randomUUID();
      const rIdent = {
        cloudWorkspaceId: rWs,
        provider: 'alibaba_cloud' as const,
        accountUid: rWs,
        regionId: 'cn-hangzhou',
        imageId: 'm-del-fix',
      };
      const cols = { ...rIdent, accountScopeKey: rWs, sourceImageName: 'Ret', lastSyncedAt: new Date() };
      try {
        await scoped(async () => {
          await prisma.cloudWorkspace.create({
            data: { id: rWs, provider: 'alibaba_cloud', accountUid: rWs, displayName: 'del' },
          });
          await prisma.cloudImageSnapshot.createMany({
            data: [
              { ...cols, scope: 'custom', status: 'Available', isAvailable: true },
              { ...cols, scope: 'public', status: 'Missing', isAvailable: false },
              { ...cols, provider: 'tencent_cloud', scope: 'custom', status: 'Available', isAvailable: true },
            ],
          });
        });
        const claims = await Promise.all(
          [1, 2].map(() => runInCloudWorkspace(rIdent, () => adminTx.guardCloudImageRemoval(rIdent, true))),
        );
        expect(claims.filter(Boolean)).toHaveLength(1);
        await runInCloudWorkspace(rIdent, () =>
          adminTx.restoreRejectedCloudImageRemoval(claims.find(Boolean)!),
        );
        const next = (await runInCloudWorkspace(rIdent, () => adminTx.guardCloudImageRemoval(rIdent, true)))!;
        await runInCloudWorkspace(rIdent, () => adminTx.completeCloudImageRemoval(rIdent));
        await runInCloudWorkspace(rIdent, () => adminTx.restoreRejectedCloudImageRemoval(next));
        expect(
          await runInCloudWorkspace(rIdent, () => adminTx.guardCloudImageRemoval(rIdent, true)),
        ).toBeNull();
      } finally {
        await scoped(async () => {
          await prisma.cloudImageSnapshot.deleteMany({ where: { cloudWorkspaceId: rWs } });
          await prisma.cloudWorkspace.deleteMany({ where: { id: rWs } });
        });
      }
    });
  },
);
