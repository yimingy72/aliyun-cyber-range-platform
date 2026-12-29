import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import * as imageCapacity from '../src/admin/aliyun-image-capacity';
import { SingleInstanceNetworkService } from '../src/admin/single-instance-network.service';
import { SingleInstancesService } from '../src/admin/single-instances.service';
import { SystemConfigService } from '../src/admin/system-config.service';
import { AppModule } from '../src/app.module';
import * as workspaceScope from '../src/auth/cloud-workspace-scope';
import { configureApp } from '../src/bootstrap/configure-app';
import { collectPlatformImageAssetQuery } from '../src/database/admin-queries';
import { AdminTransactionsService } from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import { SingleInstanceNetworkBootstrapService } from '../src/provisioning/single-instance-network-bootstrap';
import { withEcsResponseContract } from './support/ecs-response-contract';
import { useFastSingleInstanceVerification } from './support/fast-single-instance-verification';
import { markQueuedInstancesAsLegacyNative, pumpLegacySingleInstanceWorker, seedLegacyNativeCreateJob } from './support/legacy-single-instance-worker';
import { createPrismaStub } from './support/prisma-stub';
import { loginAsStubUser, overrideTestOidc } from './support/test-oidc';

const futureExpiration = new Date(Date.now() + 48 * 3600_000).toISOString();
const frozenSingleAccount = { cloudAccountUid: 'single-test-account', cloudAccountContextId: 'single-test-context', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h' };

describe('single instances', () => {
  useFastSingleInstanceVerification();
  let app: INestApplication;
  let stub: ReturnType<typeof createPrismaStub>;
  let prisma: PrismaService;
  let fetchMock: jest.SpiedFunction<typeof fetch>;
  let bootstrapServiceStub: { bootstrapDefaultProfile: jest.Mock; readRecoveryProfile: jest.Mock };
  let adminToken: string;
  let platformAssetId: string;

  beforeEach(async () => {
    jest.spyOn(imageCapacity, 'readAliyunImageSystemDisk').mockImplementation(async (_a, imageId) => ({ imageId, minimumSystemDiskSize: 20, requestId: 'img-req' }));
    jest.spyOn(workspaceScope, 'requireCurrentCloudWorkspaceId').mockReturnValue('legacy-unbound');
    process.env.ADMIN_USERNAME = 'admin';
    process.env.ADMIN_PASSWORD = 'change-me';
    process.env.ADMIN_TOKEN = 'dev-admin-token';

    fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(withEcsResponseContract(async () => new Response(JSON.stringify({ RequestId: 'ok' }), { status: 200 })));
    const implement = fetchMock.mockImplementation.bind(fetchMock);
    fetchMock.mockImplementation = ((handler: typeof fetch) => implement(withEcsResponseContract(handler))) as typeof fetchMock.mockImplementation;

    bootstrapServiceStub = {
      readRecoveryProfile: jest.fn().mockResolvedValue(null),
      bootstrapDefaultProfile: jest.fn().mockResolvedValue({
        provider: 'alibaba_cloud', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h',
        vpcId: 'vpc-bootstrap-real', vpcCidr: '10.200.0.0/16',
        vswitchIds: ['vsw-bootstrap-1', 'vsw-bootstrap-2', 'vsw-bootstrap-3'],
        vswitchCidrs: ['10.200.1.0/24', '10.200.2.0/24', '10.200.3.0/24'],
        securityGroupId: 'sg-bootstrap-real', securityGroupName: 'default-open-all',
      }),
    };

    stub = createPrismaStub();
    prisma = stub.prisma;
    const accountCtx = { provider: 'alibaba_cloud', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h', accessKeyId: 'test-ak', accessKeySecret: 'test-sk', accountUid: 'single-test-account', accountUidResolved: true, cloudAccountContextId: 'single-test-context' };
    const moduleRef = await overrideTestOidc(Test.createTestingModule({ imports: [AppModule] }), prisma)
      .overrideProvider(PrismaService).useValue(prisma)
      .overrideProvider(AdminTransactionsService).useValue(stub.adminTx)
      .overrideProvider(SystemConfigService).useValue({
        getInstanceTypeAvailabilityInContext: jest.fn().mockResolvedValue({ exactAvailable: true, matches: [{ instanceTypeId: 'ecs.e-c1m1.large' }], warning: null }),
        getSnapshot: jest.fn().mockResolvedValue(accountCtx),
        getAccountContextById: jest.fn().mockResolvedValue(accountCtx),
        getExecutionAccountContext: jest.fn().mockResolvedValue(accountCtx),
      })
      .overrideProvider(SingleInstanceNetworkBootstrapService).useValue(bootstrapServiceStub)
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();

    await stub.adminTx.upsertImageSnapshots({
      provider: 'alibaba_cloud', accountUid: 'single-test-account', regionId: 'cn-hangzhou', scope: 'custom',
      snapshots: [{ imageId: 'm-platform-image-1', sourceImageName: 'Ubuntu 24.04', status: 'Available', isAvailable: true, lastSyncedAt: new Date('2026-07-08T00:00:00.000Z') }],
    });
    const [snap] = await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'm-platform-image-1' } });
    platformAssetId = (await collectPlatformImageAssetQuery(prisma, { snapshotId: snap!.id, displayName: 'Ubuntu 24.04', visibility: 'platform' })).id;
    adminToken = await loginAsStubUser(prisma, 'admin');
  });

  afterEach(async () => {
    const worker = app.get(ProvisioningWorkerService) as unknown as { activeTasks: Set<Promise<void>> };
    while (worker.activeTasks.size > 0) await Promise.allSettled([...worker.activeTasks]);
    fetchMock.mockRestore();
    jest.restoreAllMocks();
    await app.close();
  });

  it('queues default OpenTofu batch launches with 8h default expiry, confirmation summary, distinct/shared passwords, Windows username, and private image visibility', async () => {
    // Confirmation summary
    const conf = await app.get(SingleInstancesService).prepareLaunchConfirmation(
      { platformImageAssetId: platformAssetId, name: 'web-lab', cpu: 2, memory: 2, quantity: 2, expiresAt: futureExpiration },
      'admin',
    );
    expect(conf.summary).toMatchObject({ targetName: 'web-lab', cpu: 2, memory: 2, quantity: 2 });

    // Omitted expiry defaults to ~8h & omitted password generates distinct passwords per batch member
    const beforeMs = Date.now();
    const res = await request(app.getHttpServer()).post('/admin/instances/launch').set('authorization', `Bearer ${adminToken}`).set('x-idempotency-key', randomUUID())
      .send({ platformImageAssetId: platformAssetId, name: 'batch-auto', cpu: 2, memory: 2, quantity: 2 }).expect(201);
    expect(res.body.instances).toHaveLength(2);
    expect(res.body.instances[0].status).toBe('pending_create');
    const expDiffH = (new Date(res.body.instances[0].expiresAt).getTime() - beforeMs) / 3600_000;
    expect(expDiffH).toBeGreaterThan(7.5);
    expect(expDiffH).toBeLessThan(8.5);
    const [r0, r1] = await Promise.all(res.body.instances.map((i: any) => prisma.rangeInstance.findUnique({ where: { id: i.id } })));
    const p0 = (r0?.runtimeCredentials as any)?.[(r0?.singleInstanceConfig as any).hostKey]?.password;
    const p1 = (r1?.runtimeCredentials as any)?.[(r1?.singleInstanceConfig as any).hostKey]?.password;
    expect(p0).toBeTruthy();
    expect(p0).not.toBe(p1);

    // Explicit password reused across batch
    const shared = await request(app.getHttpServer()).post('/admin/instances/launch').set('authorization', `Bearer ${adminToken}`).set('x-idempotency-key', randomUUID())
      .send({ platformImageAssetId: platformAssetId, name: 'batch-shared', cpu: 2, memory: 2, quantity: 2, password: 'SharedPassword123!', expiresAt: futureExpiration }).expect(201);
    for (const item of shared.body.instances) {
      const row = await prisma.rangeInstance.findUnique({ where: { id: item.id } });
      expect((row?.runtimeCredentials as any)?.[(row?.singleInstanceConfig as any).hostKey]?.password).toBe('SharedPassword123!');
    }

    // Windows image uses Administrator username; exporting private image or another admin's private image is rejected
    await stub.adminTx.upsertImageSnapshots({
      provider: 'alibaba_cloud', accountUid: 'single-test-account', regionId: 'cn-hangzhou', scope: 'custom',
      snapshots: [
        { imageId: 'm-win-1', sourceImageName: 'Win2022', osType: 'windows', status: 'Available', isAvailable: true, lastSyncedAt: new Date() },
        { imageId: 'm-exporting', sourceImageName: 'Exporting', status: 'Creating', isAvailable: false, lastSyncedAt: new Date() },
      ],
    });
    const [winSnap] = await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'm-win-1' } });
    const [expSnap] = await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'm-exporting' } });
    const winAsset = await collectPlatformImageAssetQuery(prisma, { snapshotId: winSnap!.id, displayName: 'Win2022', ownerUserId: 'admin', visibility: 'private' });
    const expAsset = await collectPlatformImageAssetQuery(prisma, { snapshotId: expSnap!.id, displayName: 'Exporting', ownerUserId: 'admin', visibility: 'private' });
    const otherAdminAsset = await prisma.platformImageAsset.create({ data: { provider: 'alibaba_cloud', accountUid: 'single-test-account', accountScopeKey: 'single-test-account', regionId: 'cn-hangzhou', sourceScope: 'custom', sourceSnapshotId: winSnap!.id, imageId: 'm-other-priv', displayName: 'Other Priv', ownerUserId: 'other-admin', visibility: 'private', enabled: true } });

    const winRes = await request(app.getHttpServer()).post('/admin/instances/launch').set('authorization', `Bearer ${adminToken}`).set('x-idempotency-key', randomUUID())
      .send({ platformImageAssetId: winAsset.id, name: 'win-box', cpu: 2, memory: 4, quantity: 1, expiresAt: futureExpiration }).expect(201);
    const winRow = await prisma.rangeInstance.findUnique({ where: { id: winRes.body.instances[0].id } });
    expect((winRow?.runtimeCredentials as any)?.[(winRow?.singleInstanceConfig as any).hostKey]?.username).toBe('Administrator');

    await request(app.getHttpServer()).post('/admin/instances/launch').set('authorization', `Bearer ${adminToken}`).set('x-idempotency-key', randomUUID())
      .send({ platformImageAssetId: expAsset.id, name: 'exp-box', cpu: 2, memory: 2, quantity: 1, expiresAt: futureExpiration }).expect(409);
    await request(app.getHttpServer()).post('/admin/instances/launch').set('authorization', `Bearer ${adminToken}`).set('x-idempotency-key', randomUUID())
      .send({ platformImageAssetId: otherAdminAsset.id, name: 'other-box', cpu: 2, memory: 2, quantity: 1, expiresAt: futureExpiration }).expect(404);
  });

  it('enforces regular-user isolation, grouped batch views, stop rejection, concurrent default network bootstrap single-flight, and legacy native worker create/destroy lifecycle', async () => {
    // Concurrent default network bootstrap serializes into one profile
    const netSvc = app.get(SingleInstanceNetworkService);
    const [pA, pB] = await Promise.all([netSvc.ensureDefaultProfile(), netSvc.ensureDefaultProfile()]);
    expect(pA.id).toBe(pB.id);
    expect(bootstrapServiceStub.bootstrapDefaultProfile).toHaveBeenCalledTimes(1);

    // Regular user isolation & grouped batch listing
    const aliceId = randomUUID();
    const bobId = randomUUID();
    await prisma.platformUser.create({ data: { id: aliceId, username: 'alice-s', loginUsername: 'alice-s', role: 'user', passwordHash: 'u', status: 'active' } });
    await prisma.platformUser.create({ data: { id: bobId, username: 'bob-s', loginUsername: 'bob-s', role: 'user', passwordHash: 'u', status: 'active' } });
    const aliceToken = await loginAsStubUser(prisma, 'alice-s');
    const bobToken = await loginAsStubUser(prisma, 'bob-s');

    const aliceLaunch = await request(app.getHttpServer()).post('/admin/instances/launch').set('authorization', `Bearer ${aliceToken}`).set('x-idempotency-key', randomUUID())
      .send({ platformImageAssetId: platformAssetId, name: 'alice-single', cpu: 2, memory: 2, quantity: 1, expiresAt: futureExpiration }).expect(201);
    const aliceInstId = aliceLaunch.body.instances[0].id;
    await request(app.getHttpServer()).get(`/admin/instances/${aliceInstId}`).set('authorization', `Bearer ${aliceToken}`).expect(200);
    await request(app.getHttpServer()).get(`/admin/instances/${aliceInstId}`).set('authorization', `Bearer ${bobToken}`).expect(403);

    const groupsRes = await request(app.getHttpServer()).get('/admin/instances').set('authorization', `Bearer ${aliceToken}`).expect(200);
    expect(groupsRes.body.batches.some((b: any) => b.instances?.some((i: any) => i.id === aliceInstId))).toBe(true);

    // Stop action rejected on single instances
    await request(app.getHttpServer()).post(`/admin/instances/${aliceInstId}/actions/stop`).set('authorization', `Bearer ${aliceToken}`).send({}).expect(404);

    // Legacy native worker create + public-IP refresh + destroy lifecycle
    const launchedUrls: string[] = [];
    let destroyedOnCloud = false;
    fetchMock.mockImplementation(async (input, init) => {
      const reqStr = `${String(input)}&${typeof init?.body === 'string' ? init.body : ''}`;
      launchedUrls.push(reqStr);
      if (reqStr.includes('Action=RunInstances')) return new Response(JSON.stringify({ RequestId: 'r1', InstanceIdSets: { InstanceIdSet: ['i-legacy-1'] } }), { status: 200 });
      if (reqStr.includes('Action=DescribeInstances')) {
        if (destroyedOnCloud) return new Response(JSON.stringify({ RequestId: 'r2', PageNumber: 1, PageSize: 100, TotalCount: 0, Instances: { Instance: [] } }), { status: 200 });
        return new Response(JSON.stringify({ RequestId: 'r2', PageNumber: 1, PageSize: 100, TotalCount: 1, Instances: { Instance: [{ InstanceId: 'i-legacy-1', Status: 'Running', PublicIpAddress: { IpAddress: ['47.99.1.1'] }, VpcAttributes: { PrivateIpAddress: { IpAddress: ['10.200.1.10'] } }, Tags: { Tag: [{ TagKey: 'CreatedBy', TagValue: 'cyber-range-platform' }, { TagKey: 'PlatformManaged', TagValue: 'true' }, { TagKey: 'PlatformScope', TagValue: 'user' }, { TagKey: 'PlatformUserId', TagValue: aliceId }, { TagKey: 'RangeInstanceId', TagValue: aliceInstId }, { TagKey: 'SingleInstanceBatchId', TagValue: aliceLaunch.body.batch.id }, { TagKey: 'CloudAccountUid', TagValue: 'single-test-account' }, { TagKey: 'CloudAccountContextId', TagValue: 'single-test-context' }] } }] } }), { status: 200 });
      }
      if (reqStr.includes('Action=DescribeDisks')) {
        return new Response(JSON.stringify({ RequestId: 'r3', PageNumber: 1, PageSize: 100, TotalCount: destroyedOnCloud ? 0 : 1, Disks: { Disk: destroyedOnCloud ? [] : [{ DiskId: 'd-legacy-1', InstanceId: 'i-legacy-1', Type: 'system', DeleteWithInstance: true }] } }), { status: 200 });
      }
      if (reqStr.includes('Action=DeleteInstance')) { destroyedOnCloud = true; return new Response(JSON.stringify({ RequestId: 'r4' }), { status: 200 }); }
      return new Response(JSON.stringify({ RequestId: 'ok' }), { status: 200 });
    });

    await markQueuedInstancesAsLegacyNative(prisma, [aliceInstId]);
    await pumpLegacySingleInstanceWorker(app.get(ProvisioningWorkerService), prisma);
    const afterCreate = await prisma.rangeInstance.findUnique({ where: { id: aliceInstId } });
    expect(afterCreate?.status).toBe('running');
    expect((afterCreate?.accessEntry as any)?.publicIp).toBe('47.99.1.1');
    expect(launchedUrls.some((u) => u.includes('Action=RunInstances') && u.includes('CreatedBy'))).toBe(true);

    // Destroy batch through API + worker
    await request(app.getHttpServer()).post(`/admin/instances/batches/${aliceLaunch.body.batch.id}/destroy-all`).set('authorization', `Bearer ${aliceToken}`).set('x-idempotency-key', randomUUID()).send({}).expect(201);
    await pumpLegacySingleInstanceWorker(app.get(ProvisioningWorkerService), prisma);
    const afterDestroy = await prisma.rangeInstance.findUnique({ where: { id: aliceInstId } });
    expect(afterDestroy?.errorSummary).toBeNull();
    expect(afterDestroy?.status).toBe('destroyed');
    expect(app.get(SingleInstancesService)).toBeDefined();
  });
});
