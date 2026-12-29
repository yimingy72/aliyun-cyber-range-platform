import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { SystemConfigService } from '../src/admin/system-config.service';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap/configure-app';
import { collectPlatformImageAssetQuery } from '../src/database/admin-queries';
import { AdminTransactionsService } from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { createPrismaStub } from './support/prisma-stub';
import { loginAsStubUser, overrideTestOidc } from './support/test-oidc';

describe('Range instance node actions API', () => {
  const originalCredentialKey = process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
  let app: INestApplication;
  let prisma: PrismaService;
  let instanceId: string;
  let singleInstanceId: string;
  let singleAssetId: string;
  let fetchMock: jest.SpiedFunction<typeof fetch>;
  let adminToken: string;
  let nextImageId = 'm-packed-image-123';
  const createImageUrls: string[] = [];

  beforeAll(async () => {
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = 'ab'.repeat(32);
    process.env.ADMIN_USERNAME = 'admin';
    process.env.ADMIN_PASSWORD = 'change-me';
    process.env.ADMIN_TOKEN = 'dev-admin-token';
    process.env.PLATFORM_IMAGE_SECRET_KEY = 'node-action-test-image-secret';

    fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('DescribeDisks')) return new Response(JSON.stringify({ TotalCount: 1, Disks: { Disk: [{ DiskId: 'd-instance-system' }] } }), { status: 200 });
      if (url.includes('DescribeInstanceVncUrl')) return new Response(JSON.stringify({ VncUrl: 'wss://vnc.example.test' }), { status: 200 });
      if (url.includes('CreateImage')) { createImageUrls.push(url); return new Response(JSON.stringify({ ImageId: nextImageId }), { status: 200 }); }
      if (url.includes('DescribeImages')) return new Response(JSON.stringify({ Images: { Image: [{ ImageId: nextImageId, DiskDeviceMappings: { DiskDeviceMapping: [{ SnapshotId: `s-${nextImageId}` }] } }] } }), { status: 200 });
      return new Response(JSON.stringify({ RequestId: 'ok' }), { status: 200 });
    });

    const stub = createPrismaStub();
    prisma = stub.prisma;
    const moduleRef = await overrideTestOidc(Test.createTestingModule({ imports: [AppModule] }), prisma)
      .overrideProvider(PrismaService).useValue(prisma)
      .overrideProvider(AdminTransactionsService).useValue(stub.adminTx)
      .overrideProvider(SystemConfigService).useValue({
        getSnapshot: jest.fn().mockResolvedValue({ provider: 'alibaba_cloud', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h', accessKeyId: 'test-ak', accessKeySecret: 'test-sk' }),
        getAccountContext: jest.fn().mockResolvedValue({ provider: 'alibaba_cloud', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h', accessKeyId: 'test-ak', accessKeySecret: 'test-sk', accountUid: '1234567890', cloudAccountContextId: 'context-test', imageImportBucket: '', accountUidResolved: true }),
        getExecutionAccountContext: jest.fn().mockResolvedValue({ provider: 'alibaba_cloud', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h', accessKeyId: 'test-ak', accessKeySecret: 'test-sk', accountUid: '1234567890', cloudAccountContextId: 'context-test', imageImportBucket: '', accountUidResolved: true }),
      })
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();

    const template = await prisma.rangeTemplate.create({
      data: {
        name: 'Node Action Template', slug: 'node-action-template', version: 'v1', modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range', variableSchema: {}, outputSchema: {},
        topologySpec: { vpcCidr: '10.33.0.0/16', networkZones: [{ key: 'dmz', name: 'DMZ', purpose: 'public-entry', cidr: '10.33.10.0/24', isPublicEntry: true }], hosts: [{ key: 'ecs-1', name: 'ecs-1', zoneKey: 'dmz', role: 'entry', privateIp: '10.33.10.10', exposePublic: true }], publicEntry: { hostKey: 'ecs-1', protocols: [{ protocol: 'ssh', port: 22 }] } },
      },
    });
    instanceId = (await prisma.rangeInstance.create({ data: { name: 'node-action-range', createdBy: 'admin', templateId: template.id, status: 'running', resourceSummary: { mode: 'opentofu', hostIds: { 'ecs-1': 'i-instance-123' } } } })).id;

    await stub.adminTx.upsertImageSnapshots({
      provider: 'alibaba_cloud', accountUid: '1234567890', regionId: 'cn-hangzhou', scope: 'custom',
      snapshots: [{ imageId: 'm-image-123', sourceImageName: 'Ubuntu image', osType: 'linux', platform: 'Ubuntu', status: 'Available', isAvailable: true, lastSyncedAt: new Date('2026-07-08T08:00:00.000Z') }],
    });
    const [snap] = await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'm-image-123' } });
    singleAssetId = (await collectPlatformImageAssetQuery(prisma, { snapshotId: snap!.id, displayName: 'Ubuntu', visibility: 'platform' })).id;
    singleInstanceId = (await prisma.rangeInstance.create({
      data: {
        name: 'node-action-single', createdBy: 'admin', instanceMode: 'single', status: 'running',
        singleInstanceConfig: { baseName: 'node-action-single', quantityIndex: 1, hostKey: 'single-ecs-1', hostName: 'single-ecs-1', platformImageAssetId: singleAssetId, imageId: 'm-image-123', imageDisplayName: 'Ubuntu', cpu: 2, memory: 2, systemDiskSize: 40 },
        resourceSummary: { mode: 'opentofu', hostIds: { 'single-ecs-1': 'i-instance-single-123' } },
      },
    })).id;
    adminToken = await loginAsStubUser(prisma, 'admin');
  });

  afterAll(async () => {
    if (originalCredentialKey === undefined) delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
    else process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = originalCredentialKey;
    fetchMock.mockRestore();
    await app.close();
  });

  it('reboots, opens VNC for range & single instances, and rejects dry-run or malformed metadata', async () => {
    const reboot = await request(app.getHttpServer()).post(`/admin/ranges/${instanceId}/nodes/ecs-1/actions/reboot`).set('authorization', `Bearer ${adminToken}`).send({ triggeredBy: 'admin' }).expect(201);
    expect(reboot.body.status).toBe('accepted');

    const vnc = await request(app.getHttpServer()).post(`/admin/ranges/${instanceId}/nodes/ecs-1/actions/open-vnc`).set('authorization', `Bearer ${adminToken}`).send({ triggeredBy: 'admin' }).expect(201);
    expect(vnc.body.vncUrl).toBe('wss://vnc.example.test');
    expect(vnc.body.webTerminalUrl).toContain('instanceId=i-instance-123');

    const singleVnc = await request(app.getHttpServer()).post(`/admin/instances/${singleInstanceId}/actions/open-vnc`).set('authorization', `Bearer ${adminToken}`).send({ triggeredBy: 'admin' }).expect(201);
    expect(singleVnc.body.webTerminalUrl).toContain('instanceId=i-instance-single-123');
    expect(singleVnc.body.webTerminalUrl).toContain('isWindows=false');

    const dryRun = await prisma.rangeInstance.create({ data: { name: 'dry-run-range', createdBy: 'admin', status: 'running', resourceSummary: { mode: 'dry-run' } } });
    const dryRes = await request(app.getHttpServer()).post(`/admin/ranges/${dryRun.id}/nodes/ecs-1/actions/reboot`).set('authorization', `Bearer ${adminToken}`).send({}).expect(409);
    expect(dryRes.body.message).toContain('dry-run 模式创建');

    await request(app.getHttpServer()).post(`/admin/instances/${singleInstanceId}/actions/pack-image`).set('authorization', `Bearer ${adminToken}`).send({ displayName: { bad: true } }).expect(400);
  });

  it('packs range & single images with encrypted passwords, billing ledgers, and preserves instance owner attribution', async () => {
    nextImageId = 'm-packed-image-123';
    const rangePack = await request(app.getHttpServer())
      .post(`/admin/ranges/${instanceId}/nodes/ecs-1/actions/pack-image`).set('authorization', `Bearer ${adminToken}`)
      .send({ displayName: 'checker-snapshot', defaultHostName: 'checker-host', defaultPassword: 'DefaultPass123!', description: 'snapshot note' }).expect(201);
    expect(rangePack.body).toMatchObject({ imageId: 'm-packed-image-123', defaultHostName: 'checker-host', defaultPassword: 'DefaultPass123!', imageReady: false });
    expect(rangePack.body.platformImageAsset).toMatchObject({ imageId: 'm-packed-image-123', defaultPassword: expect.stringMatching(/^enc:v1:/), ownerUserId: 'admin', visibility: 'private', enabled: false });
    expect(createImageUrls.at(-1)).toContain('PlatformPackedImageArtifactId');

    nextImageId = 'm-image-single-456';
    const singlePack = await request(app.getHttpServer())
      .post(`/admin/instances/${singleInstanceId}/actions/pack-image`).set('authorization', `Bearer ${adminToken}`)
      .send({ displayName: 'single-snapshot', defaultHostName: 'single-host', defaultPassword: 'SinglePass123!', description: 'note' }).expect(201);
    expect(singlePack.body.platformImageAsset).toMatchObject({ imageId: 'm-image-single-456', ownerUserId: 'admin', visibility: 'private' });
    expect(createImageUrls.at(-1)).toEqual(expect.stringContaining('BillingStartAt'));

    // Admin packing another user's single & range instances attributes asset & ledger to the instance owner
    const owner = await prisma.platformUser.create({ data: { id: 'user-image-owner', username: 'image-owner', loginUsername: 'image-owner', passwordHash: 'unused', role: 'user' } });
    const ownerSingle = await prisma.rangeInstance.create({
      data: {
        name: 'owner-single', createdBy: owner.id, ownerUserId: owner.id, instanceMode: 'single', status: 'running',
        singleInstanceConfig: { baseName: 'owner-single', quantityIndex: 1, hostKey: 'single-ecs-owner', hostName: 'single-ecs-owner', platformImageAssetId: singleAssetId, imageId: 'm-image-123', imageDisplayName: 'Ubuntu', cpu: 2, memory: 2, systemDiskSize: 40 },
        resourceSummary: { mode: 'opentofu', hostIds: { 'single-ecs-owner': 'i-owner-123' } },
      },
    });
    nextImageId = 'm-image-owner-789';
    const ownerSinglePack = await request(app.getHttpServer()).post(`/admin/instances/${ownerSingle.id}/actions/pack-image`).set('authorization', `Bearer ${adminToken}`).send({ displayName: 'owner-snapshot', defaultPassword: 'OwnerPass123!' }).expect(201);
    expect(ownerSinglePack.body.platformImageAsset).toMatchObject({ imageId: 'm-image-owner-789', ownerUserId: owner.id, visibility: 'private' });

    const ownerRange = await prisma.rangeInstance.create({
      data: { name: 'owner-range', createdBy: owner.id, ownerUserId: owner.id, status: 'running', resourceSummary: { mode: 'opentofu', hostIds: { 'ecs-owner': 'i-range-owner-123' } } },
    });
    nextImageId = 'm-image-range-owner-790';
    const ownerRangePack = await request(app.getHttpServer()).post(`/admin/ranges/${ownerRange.id}/nodes/ecs-owner/actions/pack-image`).set('authorization', `Bearer ${adminToken}`).send({ displayName: 'range-owner-snapshot', defaultPassword: 'RangeOwnerPass123!' }).expect(201);
    expect(ownerRangePack.body.platformImageAsset).toMatchObject({ imageId: 'm-image-range-owner-790', ownerUserId: owner.id, visibility: 'private' });

    const ledgers = await prisma.billingLedgerResource.findMany();
    expect(ledgers).toEqual(expect.arrayContaining([
      expect.objectContaining({ cloudResourceId: 'm-image-single-456', cloudResourceType: 'image', platformImageAssetId: singlePack.body.platformImageAsset.id }),
      expect.objectContaining({ cloudResourceId: 'm-image-owner-789', ownerUserId: owner.id, billingScope: 'user', rangeInstanceId: ownerSingle.id }),
      expect.objectContaining({ cloudResourceId: 'm-image-range-owner-790', ownerUserId: owner.id, billingScope: 'user', rangeInstanceId: ownerRange.id }),
    ]));
  });
});
