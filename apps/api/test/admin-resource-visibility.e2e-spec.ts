import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { SystemConfigService } from '../src/admin/system-config.service';
import { AppModule } from '../src/app.module';
import * as workspaceScope from '../src/auth/cloud-workspace-scope';
import { configureApp } from '../src/bootstrap/configure-app';
import { collectPlatformImageAssetQuery } from '../src/database/admin-queries';
import { AdminTransactionsService } from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { completeTemplatePayload } from './support/complete-template-payload';
import { createPrismaStub } from './support/prisma-stub';

let platformImageAssetId = '';
let tplSeq = 0;
const platformImageId = 'm-visibility-shared-image';

function createTemplatePayload(input: { name: string; hostName?: string; vpcCidr?: string }) {
  const vpcCidr = input.vpcCidr ?? '10.66.0.0/16';
  const prefix = vpcCidr.split('.').slice(0, 2).join('.');
  const payload = completeTemplatePayload(
    {
      vpcCidr,
      networkZones: [{ key: 'dmz', name: 'DMZ', purpose: 'public-entry', cidr: `${prefix}.10.0/24`, isPublicEntry: true }],
      hosts: [{ key: 'entry', name: input.hostName ?? 'entry', zoneKey: 'dmz', role: 'entry', privateIp: `${prefix}.10.10`, exposePublic: true }],
      publicEntry: { hostKey: 'entry', protocols: [{ protocol: 'ssh', port: 22 }] },
    },
    { id: platformImageAssetId, imageId: platformImageId, displayName: 'Fixture image' },
  );
  return { name: input.name, ...payload };
}

describe('Admin resource visibility', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fetchMock: jest.SpiedFunction<typeof fetch>;
  const alice = { id: 'user-alice', username: 'alice' };
  const bob = { id: 'user-bob', username: 'bob' };

  beforeAll(async () => {
    jest.spyOn(workspaceScope, 'requireCurrentCloudWorkspaceId').mockReturnValue('legacy-unbound');
    process.env.NODE_ENV = 'test';
    process.env.ADMIN_TOKEN = 'dev-admin-token';
    process.env.OIDC_ISSUER = 'https://test-issuer.example/realms/cyber-range';
    process.env.OIDC_JWKS_URL = 'https://test-issuer.example/realms/cyber-range/certs';
    process.env.OIDC_TOKEN_ENDPOINT = 'https://test-issuer.example/realms/cyber-range/token';
    fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ RequestId: 'ok' }), { status: 200 }));

    const stub = createPrismaStub();
    prisma = stub.prisma;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService).useValue(prisma)
      .overrideProvider(AdminTransactionsService).useValue(stub.adminTx)
      .overrideGuard(AdminAuthGuard).useValue({
        canActivate: (ctx: any) => {
          const req = ctx.switchToHttp().getRequest();
          const username = req.headers.authorization?.replace(/^Bearer\s+/i, '') || 'admin';
          const user = username === alice.username ? { ...alice, role: 'user' } : username === bob.username ? { ...bob, role: 'user' } : { id: 'admin', username: 'admin', role: 'admin' };
          req.adminUser = user;
          req.authContext = { user, source: 'web' };
          return true;
        },
      })
      .overrideProvider(SystemConfigService).useValue({
        getSnapshot: jest.fn().mockResolvedValue({ provider: 'alibaba_cloud', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h', accessKeyId: 'test-ak', accessKeySecret: 'test-sk' }),
        getAccountContext: jest.fn().mockResolvedValue({ provider: 'alibaba_cloud', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h', accessKeyId: 'test-ak', accessKeySecret: 'test-sk', accountUid: null, accountUidResolved: false }),
      })
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();

    await prisma.platformUser.create({ data: { id: alice.id, username: alice.username, loginUsername: alice.username, passwordHash: 'u', role: 'user', status: 'active' } });
    await prisma.platformUser.create({ data: { id: bob.id, username: bob.username, loginUsername: bob.username, passwordHash: 'u', role: 'user', status: 'active' } });
    await stub.adminTx.upsertImageSnapshots({
      provider: 'alibaba_cloud', accountUid: null, regionId: 'cn-hangzhou', scope: 'custom',
      snapshots: [{ imageId: platformImageId, sourceImageName: 'Visibility Shared Image', status: 'Available', isAvailable: true, lastSyncedAt: new Date('2026-07-22T00:00:00.000Z') }],
    });
    const [snap] = await prisma.cloudImageSnapshot.findMany({ where: { imageId: platformImageId } });
    platformImageAssetId = (await collectPlatformImageAssetQuery(prisma, { snapshotId: snap!.id, displayName: 'Visibility Shared Image', ownerUserId: null, visibility: 'platform' })).id;
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    fetchMock?.mockRestore();
    await app?.close();
  });

  const savePayload = (input: Parameters<typeof createTemplatePayload>[0], expectedRevision: number) => {
    const { name: _n, ...topo } = createTemplatePayload(input);
    return { ...topo, expectedRevision };
  };

  it('publishes/unshares with idempotent revision checks, demotes modified published templates to private, and isolates view=platform vs view=mine', async () => {
    const created = await request(app.getHttpServer()).post('/admin/scenarios').set('authorization', `Bearer ${alice.username}`).send(createTemplatePayload({ name: 'Alice State Template' })).expect(201);
    expect(created.body).toMatchObject({ createdBy: alice.username, ownerUserId: alice.id, status: 'private', revision: 1 });

    const pub = await request(app.getHttpServer()).post(`/admin/scenarios/${created.body.id}/share`).set('authorization', `Bearer ${alice.username}`).send({ expectedRevision: 1 }).expect(200);
    expect(pub.body).toMatchObject({ status: 'published', visibility: 'platform', revision: 2 });
    // Idempotent share + stale 409
    await request(app.getHttpServer()).post(`/admin/scenarios/${created.body.id}/share`).set('authorization', `Bearer ${alice.username}`).send({ expectedRevision: 2 }).expect(200).expect(({ body }) => expect(body.revision).toBe(2));
    await request(app.getHttpServer()).post(`/admin/scenarios/${created.body.id}/share`).set('authorization', `Bearer ${alice.username}`).send({ expectedRevision: 1 }).expect(409);

    const unshared = await request(app.getHttpServer()).post(`/admin/scenarios/${created.body.id}/unshare`).set('authorization', `Bearer ${alice.username}`).send({ expectedRevision: 2 }).expect(200);
    expect(unshared.body).toMatchObject({ status: 'private', visibility: 'private', revision: 3 });
    await request(app.getHttpServer()).post(`/admin/scenarios/${created.body.id}/unshare`).set('authorization', `Bearer ${alice.username}`).send({ expectedRevision: 2 }).expect(409);

    // Re-share then modify -> demotes to private & pins bob's instance to published snapshot
    const reshared = await request(app.getHttpServer()).post(`/admin/scenarios/${created.body.id}/share`).set('authorization', `Bearer ${alice.username}`).send({ expectedRevision: 3 }).expect(200);
    const publishedVerId = (await prisma.rangeTemplate.findUnique({ where: { id: created.body.id } }))!.currentPublishedVersionId!;

    const bobInst = await request(app.getHttpServer()).post('/admin/ranges').set('authorization', `Bearer ${bob.username}`).send({ name: 'bob-pinned', templateId: created.body.id }).expect(201);
    expect(bobInst.body.sourceTemplateVersionId).toBe(publishedVerId);

    const modified = await request(app.getHttpServer()).post(`/admin/scenarios/${created.body.id}/validate-and-save`).set('authorization', `Bearer ${alice.username}`).send(savePayload({ name: 'Alice State Template', vpcCidr: '10.83.0.0/16' }, reshared.body.revision)).expect(200);
    expect(modified.body).toMatchObject({ status: 'private', visibility: 'private' });
    await request(app.getHttpServer()).post(`/admin/scenarios/${created.body.id}/clone`).set('authorization', `Bearer ${bob.username}`).expect(403);
    await request(app.getHttpServer()).post('/admin/ranges').set('authorization', `Bearer ${bob.username}`).send({ name: 'bob-denied', templateId: created.body.id }).expect(403);

    const pinnedVer = await prisma.rangeTemplateVersion.findUnique({ where: { id: publishedVerId } });
    expect((pinnedVer?.compiledProvisionSpec as any)?.topology?.vpcCidr).toBe('10.66.0.0/16');

    // Catalog isolation: bob's view=platform excludes private templates, view=mine is owner-scoped
    const bobPrivate = await request(app.getHttpServer()).post('/admin/scenarios').set('authorization', `Bearer ${bob.username}`).send(createTemplatePayload({ name: 'Bob Private' })).expect(201);
    const plat = await request(app.getHttpServer()).get('/admin/scenarios?view=platform').set('authorization', `Bearer ${bob.username}`).expect(200);
    expect(plat.body.some((t: any) => t.id === created.body.id || t.id === bobPrivate.body.id)).toBe(false);
    const mine = await request(app.getHttpServer()).get('/admin/scenarios?view=mine').set('authorization', `Bearer ${bob.username}`).expect(200);
    expect(mine.body.map((t: any) => t.id)).toEqual([bobPrivate.body.id]);
  });

  it('enforces owner boundaries across template mutations, ranges, node actions, and DTO validation', async () => {
    const priv = await request(app.getHttpServer()).post('/admin/scenarios').set('authorization', `Bearer ${alice.username}`).send(createTemplatePayload({ name: 'Alice Locked' })).expect(201);
    await request(app.getHttpServer()).patch(`/admin/scenarios/${priv.body.id}`).set('authorization', `Bearer ${bob.username}`).send({ name: 'X', expectedRevision: 1 }).expect(403);
    await request(app.getHttpServer()).post(`/admin/scenarios/${priv.body.id}/validate-and-save`).set('authorization', `Bearer ${bob.username}`).send(savePayload({ name: 'X' }, 1)).expect(403);
    await request(app.getHttpServer()).post(`/admin/scenarios/${priv.body.id}/share`).set('authorization', `Bearer ${bob.username}`).send({ expectedRevision: 1 }).expect(403);
    await request(app.getHttpServer()).post(`/admin/scenarios/${priv.body.id}/unshare`).set('authorization', `Bearer ${bob.username}`).send({ expectedRevision: 1 }).expect(403);
    await request(app.getHttpServer()).delete(`/admin/scenarios/${priv.body.id}`).set('authorization', `Bearer ${bob.username}`).expect(403);

    const aliceInst = await prisma.rangeInstance.create({ data: { name: 'alice-range', createdBy: alice.id, ownerUserId: alice.id, templateId: priv.body.id, instanceMode: 'range', status: 'running', resourceSummary: { mode: 'opentofu', hostIds: { entry: 'i-alice-1' } } } });
    const bobTpl = await prisma.rangeTemplate.create({ data: { ...(createTemplatePayload({ name: 'Bob Tpl' }) as any), slug: `vis-${++tplSeq}`, version: 'v1', modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range', createdBy: bob.id, ownerUserId: bob.id, visibility: 'private', variableSchema: {}, outputSchema: {} } });
    const bobInst = await prisma.rangeInstance.create({ data: { name: 'bob-range', createdBy: bob.id, ownerUserId: bob.id, templateId: bobTpl.id, instanceMode: 'range', status: 'draft' } });

    const ranges = await request(app.getHttpServer()).get('/admin/ranges').set('authorization', `Bearer ${bob.username}`).expect(200);
    expect(ranges.body.some((r: any) => r.id === bobInst.id)).toBe(true);
    expect(ranges.body.some((r: any) => r.id === aliceInst.id)).toBe(false);

    await request(app.getHttpServer()).post(`/admin/ranges/${aliceInst.id}/nodes/entry/actions/reboot`).set('authorization', `Bearer ${bob.username}`).send({}).expect(403);
    const badMeta = await request(app.getHttpServer()).post(`/admin/ranges/${aliceInst.id}/nodes/entry/actions/pack-image`).set('authorization', `Bearer ${alice.username}`).send({ displayName: { bad: true } }).expect(400);
    expect(String(badMeta.body.message)).toContain('displayName must be a string');

    const badTrig = await request(app.getHttpServer()).post(`/admin/ranges/${bobInst.id}/create`).set('authorization', `Bearer ${bob.username}`).send({ triggeredBy: 'malicious' }).expect(400);
    expect(badTrig.body.message).toEqual(expect.arrayContaining(['property triggeredBy should not exist']));
  });
});
