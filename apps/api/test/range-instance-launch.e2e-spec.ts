import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { generateAliyunEcsPassword } from '../src/admin/ecs-password-generator';
import { SystemConfigService } from '../src/admin/system-config.service';
import { AppModule } from '../src/app.module';
import * as workspaceScope from '../src/auth/cloud-workspace-scope';
import { configureApp } from '../src/bootstrap/configure-app';
import { collectPlatformImageAssetQuery } from '../src/database/admin-queries';
import { AdminTransactionsService } from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { createPrismaStub } from './support/prisma-stub';
import { loginAsStubUser, overrideTestOidc } from './support/test-oidc';

const countClasses = (v: string) => [/[A-Z]/, /[a-z]/, /[0-9]/, /[^A-Za-z0-9\s]/].filter((r) => r.test(v)).length;

describe('ECS password generator & Range instance launch API', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let templateId: string;
  let userToken: string;
  const launchUser = { id: 'range-user-1', username: 'range-user' };

  beforeAll(async () => {
    jest.spyOn(workspaceScope, 'requireCurrentCloudWorkspaceId').mockReturnValue('legacy-unbound');
    process.env.ADMIN_USERNAME = 'admin';
    process.env.ADMIN_PASSWORD = 'change-me';
    process.env.ADMIN_TOKEN = 'dev-admin-token';

    const stub = createPrismaStub();
    prisma = stub.prisma;
    const moduleRef = await overrideTestOidc(Test.createTestingModule({ imports: [AppModule] }), prisma)
      .overrideProvider(PrismaService).useValue(prisma)
      .overrideProvider(AdminTransactionsService).useValue(stub.adminTx)
      .overrideProvider(SystemConfigService).useValue({
        getSnapshot: jest.fn().mockResolvedValue({ provider: 'alibaba_cloud', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h', accessKeyId: 'test-ak', accessKeySecret: 'test-sk' }),
      })
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();

    await prisma.platformUser.create({ data: { id: launchUser.id, username: launchUser.username, loginUsername: launchUser.username, passwordHash: 'unused', role: 'user', status: 'active' } });
    await stub.adminTx.upsertImageSnapshots({
      provider: 'alibaba_cloud', accountUid: null, regionId: 'cn-hangzhou', scope: 'custom',
      snapshots: [{ imageId: 'm-range-launch-image', sourceImageName: 'Range launch image', status: 'Available', isAvailable: true, lastSyncedAt: new Date('2026-07-21T00:00:00.000Z') }],
    });
    const [imageSnapshot] = await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'm-range-launch-image' } });
    const imageAsset = await collectPlatformImageAssetQuery(prisma, { snapshotId: imageSnapshot!.id, displayName: 'Range launch image', ownerUserId: launchUser.id, visibility: 'private' });

    const template = await stub.adminTx.createRangeTemplate({
      name: 'Launchable Template', createdBy: launchUser.id, ownerUserId: launchUser.id, slug: 'launchable-template',
      visibility: 'private', version: 'v1', modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
      variableSchema: {}, outputSchema: {},
      topologySpec: {
        vpcCidr: '10.90.0.0/16',
        networkZones: [{ key: 'dmz', name: 'DMZ', purpose: 'public-entry', cidr: '10.90.10.0/24', isPublicEntry: true }],
        hosts: [
          { key: 'entry-host', name: 'entry-host', zoneKey: 'dmz', role: 'entry', privateIp: '10.90.10.10', exposePublic: true },
          { key: 'db-host', name: 'db-host', zoneKey: 'dmz', role: 'target', privateIp: '10.90.10.20' },
        ],
        publicEntry: { hostKey: 'entry-host', protocols: [{ protocol: 'ssh', port: 22 }] },
      },
      topologyGraph: {
        schemaVersion: '1',
        nodes: ['entry-host', 'db-host'].map((id) => ({
          id, kind: 'ecs', data: { label: id, platformImageAssetId: imageAsset.id, image: imageAsset.displayName, imageName: imageAsset.displayName, imageId: imageAsset.imageId, imageStrategy: { mode: 'fixed', imageId: imageAsset.imageId } },
        })),
        edges: [],
      },
      scenarioTemplateSpec: {
        metadata: { name: 'Launchable Template' },
        hosts: [
          { key: 'entry-host', platformImageAssetId: imageAsset.id, imageId: imageAsset.imageId, imageStrategy: { mode: 'fixed', imageId: imageAsset.imageId }, accountPreset: { password: '  TemplateSecret123!  ' } },
          { key: 'db-host', platformImageAssetId: imageAsset.id, imageId: imageAsset.imageId, imageStrategy: { mode: 'fixed', imageId: imageAsset.imageId }, accountPreset: { password: '' } },
        ],
      },
      compiledProvisionSpec: {
        topology: { vpcCidr: '10.90.0.0/16' },
        hosts: ['entry-host', 'db-host'].map((key) => ({ key, platformImageAssetId: imageAsset.id, imageId: imageAsset.imageId, imageStrategy: { mode: 'fixed', imageId: imageAsset.imageId } })),
      },
    });
    templateId = template.id;
    userToken = await loginAsStubUser(prisma, launchUser.username);
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app.close();
  });

  it('normalizes NaN/fractional lengths in ECS password generator', () => {
    for (const len of [Number.NaN, 7.8]) {
      const pw = generateAliyunEcsPassword(len);
      expect(pw.length).toBeGreaterThanOrEqual(8);
      expect(pw.length).toBeLessThanOrEqual(30);
      expect(pw).not.toMatch(/\s/);
      expect(countClasses(pw)).toBeGreaterThanOrEqual(3);
    }
    expect(generateAliyunEcsPassword(7.8)).toHaveLength(8);
  });

  it('launches atomically with snapshots & per-host credentials, rejects legacy raw-image templates, and blocks client triggeredBy', async () => {
    const expiresAt = new Date(Date.now() + 30 * 24 * 3600_000).toISOString();
    const res = await request(app.getHttpServer())
      .post('/admin/ranges/launch')
      .set('x-idempotency-key', randomUUID())
      .set('authorization', `Bearer ${userToken}`)
      .send({ templateId, name: '攻防实例-一号', expiresAt })
      .expect(201);
    expect(res.body).toMatchObject({
      name: '攻防实例-一号', status: 'pending_create', createdBy: launchUser.username, ownerUserId: launchUser.id,
      expiresAt, templateNameSnapshot: 'Launchable Template', templateSlugSnapshot: 'launchable-template',
    });
    expect(res.body.runtimeCredentials).toBeUndefined();

    const access = await request(app.getHttpServer()).get(`/admin/ranges/${res.body.id}/access`).set('authorization', `Bearer ${userToken}`).expect(200);
    expect(access.body.runtimeCredentials['entry-host']).toEqual({ username: 'root', password: 'TemplateSecret123!' });
    const dbPw = access.body.runtimeCredentials['db-host'].password;
    expect(dbPw).not.toBe('TemplateSecret123!');
    expect(dbPw.length).toBeGreaterThanOrEqual(8);
    expect(countClasses(dbPw)).toBeGreaterThanOrEqual(3);

    const detail = await request(app.getHttpServer()).get(`/admin/ranges/${res.body.id}`).set('authorization', `Bearer ${userToken}`).expect(200);
    expect(detail.body.runtimeCredentials).toEqual(access.body.runtimeCredentials);

    // Reject legacy template directly referencing raw cloud image ID
    const legacy = await app.get(AdminTransactionsService).createRangeTemplate({
      name: 'Legacy', createdBy: launchUser.id, ownerUserId: launchUser.id, slug: 'legacy-image-template', visibility: 'private', version: 'v1', modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range', variableSchema: {}, outputSchema: {},
      topologySpec: { vpcCidr: '10.91.0.0/16', networkZones: [{ key: 'dmz', name: 'DMZ', purpose: 'public-entry', cidr: '10.91.10.0/24', isPublicEntry: true }], hosts: [{ key: 'entry-host', name: 'entry-host', zoneKey: 'dmz', role: 'entry', privateIp: '10.91.10.10', exposePublic: true }], publicEntry: { hostKey: 'entry-host', protocols: [{ protocol: 'ssh', port: 22 }] } },
      topologyGraph: { schemaVersion: '2.0.0', nodes: [{ id: 'entry-host', kind: 'ecs', label: '入口 ECS', imageId: 'ubuntu_22_04_x64_20G_alibase_20260615.vhd', imageStrategy: { mode: 'fixed', imageId: 'ubuntu_22_04_x64_20G_alibase_20260615.vhd' } }], edges: [] },
    });
    const legacyRes = await request(app.getHttpServer())
      .post('/admin/ranges/launch').set('x-idempotency-key', randomUUID()).set('authorization', `Bearer ${userToken}`)
      .send({ templateId: legacy.id, name: '旧模板实例', expiresAt }).expect(400);
    expect(legacyRes.body.message).toBe('入口 ECS 请选择镜像');

    // Reject client-sent triggeredBy
    const badRes = await request(app.getHttpServer())
      .post('/admin/ranges/launch').set('x-idempotency-key', randomUUID()).set('authorization', `Bearer ${userToken}`)
      .send({ templateId, name: '攻防实例-三号', expiresAt, triggeredBy: 'malicious-client' }).expect(400);
    expect(badRes.body.message).toEqual(expect.arrayContaining(['property triggeredBy should not exist']));
  });
});
