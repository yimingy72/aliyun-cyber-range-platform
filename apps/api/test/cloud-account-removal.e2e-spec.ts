import { ForbiddenException } from '@nestjs/common';
import { CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { CloudWorkspacesService } from '../src/admin/cloud-workspaces.service';
import { SystemConfigService } from '../src/admin/system-config.service';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { PrismaService } from '../src/database/prisma.service';

jest.setTimeout(30_000);
const url = process.env.CLOUD_ACCOUNT_REMOVAL_TEST_DATABASE_URL;
const manager = {
  id: 'removal-manager',
  username: 'admin',
  role: 'admin' as const,
  isPlatformManager: true,
  cloudWorkspaceId: null,
};
const scope = {
  cloudWorkspaceId: 'removal-a',
  provider: 'alibaba_cloud' as const,
  accountUid: '111',
  isPlatformManager: true,
  actorUserId: manager.id,
};
const target = 'removal-b';

(url ? describe : describe.skip)('cloud account removal (isolated PostgreSQL)', () => {
  let db: PrismaService, spaces: CloudWorkspacesService;
  const prevKey = process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
  const remove = () => runInCloudWorkspace(scope, () => spaces.remove(manager, target));
  const assertKeysRetained = async () =>
    expect(
      await db.cloudAccountContext.findUniqueOrThrow({ where: { id: 'removal-context-b' } }),
    ).toMatchObject({ accessKeyId: 'fixture-b-key', accessKeySecret: 'fixture-b-secret', status: 'ready' });

  beforeAll(() => {
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = 'ab'.repeat(32);
    db = new PrismaService({ datasources: { db: { url: url! } } });
    spaces = new CloudWorkspacesService(db);
  });
  afterAll(async () => {
    await db.$disconnect();
    if (prevKey === undefined) delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
    else process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = prevKey;
  });
  beforeEach(async () =>
    runInSystemCloudWorkspaceScope(async () => {
      await db.$executeRawUnsafe('TRUNCATE TABLE "CloudWorkspace" CASCADE');
      await db.systemCloudConfig.deleteMany();
      await db.cloudWorkspace.createMany({
        data: [
          {
            id: scope.cloudWorkspaceId,
            provider: scope.provider,
            accountUid: scope.accountUid,
            displayName: 'A',
            activeCloudAccountContextId: 'removal-context-a',
          },
          {
            id: target,
            provider: 'alibaba_cloud',
            accountUid: '222',
            displayName: 'B',
            activeCloudAccountContextId: 'removal-context-b',
          },
          { id: 'legacy-unbound', provider: 'alibaba_cloud', displayName: 'History', isReadOnly: true },
        ],
      });
      await db.cloudAccountContext.createMany({
        data: [
          {
            id: 'removal-context-a',
            cloudWorkspaceId: scope.cloudWorkspaceId,
            provider: 'alibaba_cloud',
            accountUid: '111',
            displayName: 'Ali',
            regionId: 'cn-hangzhou',
            zoneId: 'cn-hangzhou-h',
            accessKeyId: 'fixture-a-key',
            accessKeySecret: 'fixture-a-secret',
            imageImportBucket: '',
            status: 'ready',
            isActive: true,
          },
          {
            id: 'removal-context-b',
            cloudWorkspaceId: target,
            provider: 'alibaba_cloud',
            accountUid: '222',
            displayName: 'Ali B',
            regionId: 'cn-beijing',
            zoneId: 'cn-beijing-h',
            accessKeyId: 'fixture-b-key',
            accessKeySecret: 'fixture-b-secret',
            imageImportBucket: '',
            status: 'ready',
          },
        ],
      });
      await db.platformUser.createMany({
        data: [
          {
            ...manager,
            loginUsername: manager.id,
            passwordHash: 'h',
            selectedCloudWorkspaceId: scope.cloudWorkspaceId,
          },
          {
            id: 'removal-other-manager',
            username: 'other',
            loginUsername: 'other',
            isPlatformManager: true,
            passwordHash: 'h',
            selectedCloudWorkspaceId: target,
          },
          {
            id: 'removal-member',
            username: 'member',
            loginUsername: 'member',
            cloudWorkspaceId: target,
            passwordHash: 'h',
          },
        ],
      });
      await db.rangeTemplate.create({
        data: {
          id: 'removal-template',
          cloudWorkspaceId: target,
          name: 'Saved',
          slug: 'saved',
          version: '1',
          cloudProvider: 'alibaba_cloud',
          modulePathOrRef: 'fix',
          variableSchema: {},
          outputSchema: {},
        },
      });
      await db.rangeInstance.create({
        data: {
          id: 'removal-history',
          cloudWorkspaceId: target,
          name: 'Closed',
          cloudProvider: 'alibaba_cloud',
          status: 'destroyed',
        },
      });
      await db.billingLedgerResource.create({
        data: {
          id: 'removal-ledger',
          cloudWorkspaceId: target,
          cloudProvider: 'alibaba_cloud',
          cloudAccountUid: '222',
          cloudResourceId: 'fix-closed',
          cloudResourceType: 'ecs',
          regionId: 'cn-beijing',
          billingScope: 'platform',
          billingStartAt: new Date(),
          releasedAt: new Date(),
        },
      });
      await db.billingLineItem.create({
        data: {
          id: 'removal-bill',
          cloudWorkspaceId: target,
          cloudProvider: 'alibaba_cloud',
          cloudAccountUid: '222',
          syncBatchId: 'fix',
          sourceFingerprint: 'fix-b',
          billCycle: '2026-10',
          billingDate: new Date(),
          productCode: 'ecs',
          billItem: 'compute',
          cloudResourceId: 'fix-closed',
          cloudResourceType: 'ecs',
          pretaxAmount: '0.12',
          currency: 'CNY',
          billingScope: 'platform',
        },
      });
    }),
  );

  it('unbinds without cloud calls, retains data/billing, blocks post-unbind admissions & rebinds cleanly into original namespace', async () => {
    const cloud = jest.spyOn(globalThis, 'fetch');
    try {
      await db.systemCloudConfig.create({
        data: {
          id: 'default',
          provider: 'tencent_cloud',
          defaultRegion: 'ap-nanjing',
          defaultZoneId: 'ap-nanjing-1',
          accessKeyId: 'fixture-b-key',
          accessKeySecret: 'fixture-b-secret',
        },
      });
      await expect(
        runInCloudWorkspace(
          { ...scope, cloudWorkspaceId: target, provider: 'tencent_cloud', accountUid: '222' },
          () => spaces.remove(manager, target),
        ),
      ).rejects.toThrow('先切换');
      await expect(spaces.remove({ ...manager, isPlatformManager: false }, target)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(spaces.remove(manager, 'legacy-unbound')).rejects.toThrow('历史工作空间');
      await expect(spaces.remove(manager, 'missing')).rejects.toThrow('不存在');

      expect(await remove()).toMatchObject({ id: target, retainedData: true });
      expect(cloud).not.toHaveBeenCalled();
      expect(
        await db.cloudAccountContext.findUniqueOrThrow({ where: { id: 'removal-context-b' } }),
      ).toMatchObject({ accessKeyId: '', accessKeySecret: '', status: 'disabled', isActive: false });
      expect(await db.systemCloudConfig.findUniqueOrThrow({ where: { id: 'default' } })).toMatchObject({
        accessKeyId: '',
        accessKeySecret: '',
      });
      expect(
        await db.platformUser.findUniqueOrThrow({ where: { id: 'removal-other-manager' } }),
      ).toMatchObject({ selectedCloudWorkspaceId: null });
      expect(await db.rangeTemplate.count({ where: { cloudWorkspaceId: target } })).toBe(1);
      const accs = new CloudAccountContextsService(db);
      await expect(accs.getCredentials('removal-context-b')).rejects.toThrow('绑定已删除');
      await expect(new SystemConfigService(db, accs).runInWorkspace(target, async () => 1)).rejects.toThrow(
        '绑定已删除',
      );
      await expect(
        db.rangeInstance.create({
          data: { cloudWorkspaceId: target, cloudProvider: 'tencent_cloud', name: 'Stale' },
        }),
      ).rejects.toThrow('binding was deleted');
      await db.billingLineItem.create({
        data: {
          cloudWorkspaceId: target,
          cloudProvider: 'tencent_cloud',
          cloudAccountUid: '222',
          syncBatchId: 'late',
          sourceFingerprint: 'late',
          billCycle: '2026-10',
          billingDate: new Date(),
          productCode: 'cvm',
          billItem: 'c',
          cloudResourceId: 'fix-closed',
          cloudResourceType: 'ecs',
          pretaxAmount: '0.01',
          currency: 'CNY',
          billingScope: 'platform',
          matchedLedgerId: 'removal-ledger',
        },
      });
      expect(await db.billingLineItem.count({ where: { cloudWorkspaceId: target } })).toBe(2);

      // Rebind into original workspace & context identity
      cloud.mockResolvedValueOnce(new Response(JSON.stringify({ AccountId: '222' })));
      expect(
        await accs.saveAccountBinding({
          provider: 'alibaba_cloud',
          regionId: 'cn-beijing',
          zoneId: 'cn-beijing-h',
          accessKeyId: 'new-k',
          accessKeySecret: 'new-s',
        }),
      ).toMatchObject({ id: 'removal-context-b', cloudWorkspaceId: target });
      expect((await spaces.switch(manager, target)).id).toBe(target);
    } finally {
      cloud.mockRestore();
    }
  });

  it('blocks unresolved instances/jobs/ledgers/artifacts/networks/buckets/imports & concurrent admissions/bindings', async () => {
    for (const status of [
      'pending_create',
      'creating',
      'running',
      'create_failed',
      'pending_destroy',
      'destroying',
      'destroy_failed',
    ] as const) {
      await db.rangeInstance.update({ where: { id: 'removal-history' }, data: { status } });
      await expect(remove()).rejects.toThrow('未回收资源');
    }
    await db.rangeInstance.update({
      where: { id: 'removal-history' },
      data: { status: 'destroyed', resourceSummary: { inventory: { nativeId: 'f' } } },
    });
    await expect(remove()).rejects.toThrow('未回收资源');
    await db.rangeInstance.update({ where: { id: 'removal-history' }, data: { resourceSummary: undefined } });

    const pj = await db.provisionJob.create({
      data: {
        cloudWorkspaceId: target,
        rangeInstanceId: 'removal-history',
        jobType: 'refresh_status',
        triggeredBy: manager.id,
        status: 'running',
      },
    });
    await expect(remove()).rejects.toThrow('未回收资源');
    await db.provisionJob.delete({ where: { id: pj.id } });

    await db.billingLedgerResource.update({
      where: { id: 'removal-ledger' },
      data: { releasedAt: null, cloudResourceType: 'snapshot' },
    });
    await expect(remove()).rejects.toThrow('未回收资源');
    await assertKeysRetained();
    await db.billingLedgerResource.update({
      where: { id: 'removal-ledger' },
      data: { releasedAt: new Date() },
    });

    await db.packedImageArtifact.create({
      data: {
        cloudWorkspaceId: target,
        cloudProvider: 'tencent_cloud',
        cloudAccountContextId: 'removal-context-b',
        cloudAccountUid: '222',
        regionId: 'ap-nanjing',
        ownerUserId: 'removal-member',
        sourceRangeInstanceId: 'removal-history',
        sourceHostKey: 'h',
        sourceInstanceId: 'fix-closed',
        sourceDiskIds: [],
      },
    });
    await expect(remove()).rejects.toThrow('未回收资源');
    await db.packedImageArtifact.deleteMany();

    await db.singleInstanceNetworkProfile.create({
      data: {
        cloudWorkspaceId: target,
        provider: 'tencent_cloud',
        cloudAccountUid: '222',
        cloudAccountContextId: 'removal-context-b',
        regionId: 'ap-nanjing',
        zoneId: 'ap-nanjing-1',
        managedByPlatform: true,
        vpcId: 'v',
        vpcCidr: '10.1.0.0/16',
        vswitchIds: [],
        vswitchCidrs: [],
        securityGroupId: 'sg',
        securityGroupName: 'f',
      },
    });
    await expect(remove()).rejects.toThrow('未回收资源');
    await db.singleInstanceNetworkProfile.deleteMany();

    await db.cloudImageImportBucket.create({
      data: {
        cloudWorkspaceId: target,
        cloudProvider: 'tencent_cloud',
        cloudAccountContextId: 'removal-context-b',
        cloudAccountUid: '222',
        appId: 'a',
        regionId: 'ap-nanjing',
        bucketName: 'b',
        creationNonce: 'n',
        creatorUserId: 'removal-member',
        ownershipMarkerKey: 'm',
        status: 'deleted',
      },
    });
    await expect(remove()).rejects.toThrow('未回收资源');
    await db.cloudImageImportBucket.deleteMany();

    await db.imageImportJob.create({
      data: {
        cloudWorkspaceId: target,
        cloudProvider: 'tencent_cloud',
        cloudAccountContextId: 'removal-context-b',
        cloudAccountUid: '222',
        regionId: 'ap-nanjing',
        ownerUserId: 'removal-member',
        displayName: 'F',
        osType: 'windows',
        architecture: 'x86_64',
        bootMode: 'BIOS',
        imageFormat: 'QCOW2',
        systemDiskSize: 50,
        sourceFileName: 'f.qcow2',
        sourceContentType: 'application/octet-stream',
        sourceSizeBytes: '100',
        objectKey: 'o',
        uploadExpiresAt: new Date(),
        status: 'failed',
      },
    });
    await expect(remove()).rejects.toThrow('未回收资源');
    await db.imageImportJob.updateMany({
      where: { cloudWorkspaceId: target },
      data: {
        temporaryObjectDeletedAt: new Date(),
        snapshotCleanupCompletedAt: new Date(),
        submissionRejected: true,
      },
    });

    // Concurrent admission transaction fails closed
    let adm!: () => void, rel!: () => void;
    const pAdm = new Promise<void>((r) => {
        adm = r;
      }),
      pHold = new Promise<void>((r) => {
        rel = r;
      });
    const tx = db.$transaction(
      async (t) => {
        await t.rangeInstance.create({
          data: {
            id: 'in-flight',
            cloudWorkspaceId: target,
            cloudProvider: 'tencent_cloud',
            name: 'A',
            status: 'pending_create',
          },
        });
        adm();
        await pHold;
      },
      { timeout: 10_000 },
    );
    await pAdm;
    try {
      await expect(remove()).rejects.toThrow('正在变化');
    } finally {
      rel();
      await tx;
    }
    await expect(remove()).rejects.toThrow('未回收资源');
  });

  it.each([true, false])(
    'rolls back stale binding after deletion (explicitEdit=%s)',
    async (explicitEdit) => {
      const accs = new CloudAccountContextsService(db);
      const orig = (accs as any).resolveBindingWorkspace.bind(accs);
      let paused!: () => void, resume!: () => void;
      const pPause = new Promise<void>((r) => {
          paused = r;
        }),
        pGate = new Promise<void>((r) => {
          resume = r;
        });
      const spy = jest
        .spyOn(accs as any, 'resolveBindingWorkspace')
        .mockImplementation(async (...args: unknown[]) => {
          const w = await orig(...args);
          paused();
          await pGate;
          return w;
        });
      const cloud = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(JSON.stringify({ AccountId: '222' })));
      const save = accs
        .saveAccountBinding({
          ...(explicitEdit ? { cloudWorkspaceId: target } : {}),
          provider: 'alibaba_cloud',
          regionId: 'cn-beijing',
          zoneId: 'cn-beijing-h',
          accessKeyId: 'sk',
          accessKeySecret: 'ss',
        })
        .catch((e) => e);
      try {
        await pPause;
        await remove();
        resume();
        expect(await save).toMatchObject({ message: expect.stringContaining('绑定已删除或变化') });
        expect(await db.cloudWorkspace.findUniqueOrThrow({ where: { id: target } })).toMatchObject({
          archivedAt: expect.any(Date),
          activeCloudAccountContextId: null,
        });
      } finally {
        resume();
        cloud.mockRestore();
        spy.mockRestore();
      }
    },
  );
});
