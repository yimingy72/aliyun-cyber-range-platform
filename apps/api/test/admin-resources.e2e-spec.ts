import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { SystemConfigService } from '../src/admin/system-config.service';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap/configure-app';
import { collectPlatformImageAssetQuery } from '../src/database/admin-queries';
import { AdminTransactionsService } from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { OperationControlService } from '../src/operations/operation-control.service';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import { RANGE_PROVISIONER, type RangeProvisioner } from '../src/provisioning/provisioning.types';
import { completeTemplatePayload } from './support/complete-template-payload';
import { createPrismaStub } from './support/prisma-stub';

let platformImageAssetId = '';
const platformImageId = 'm-admin-resources-image';

function createTemplatePayload(input: { name: string; description?: string; hostName?: string; vpcCidr?: string }) {
  const vpcCidr = input.vpcCidr ?? '10.70.0.0/16';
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
  return { name: input.name, description: input.description, variableSchema: {}, outputSchema: {}, ...payload };
}

describe('Admin resources', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cloudDeleted = false;
  const resourceSummary = { mode: 'opentofu' as const, hostIds: { entry: 'i-admin-resource' }, systemDiskIds: { entry: 'd-admin-resource' } };
  const provisioner: RangeProvisioner & { create: jest.Mock; destroy: jest.Mock } = {
    mode: 'opentofu',
    inspectResources: jest.fn(async () => resourceSummary),
    create: jest.fn(async (input) => {
      await input.onApplyStart?.();
      cloudDeleted = false;
      return { accessEntry: { hostRole: 'entry', publicIp: null, privateIp: '10.70.10.10', url: 'https://range.local/fake', ssh: 'ssh root@range.local' }, resourceSummary };
    }),
    destroy: jest.fn(async () => { cloudDeleted = true; }),
  };

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.ADMIN_TOKEN = 'dev-admin-token';
    process.env.OIDC_ISSUER = 'https://test-issuer.example/realms/cyber-range';
    process.env.OIDC_JWKS_URL = 'https://test-issuer.example/realms/cyber-range/certs';
    process.env.OIDC_TOKEN_ENDPOINT = 'https://test-issuer.example/realms/cyber-range/token';
    process.env.RANGE_PROVISIONER_MODE = 'dry-run';
    process.env.RANGE_CIDR_POOL = '10.200.0.0/16';

    const stub = createPrismaStub();
    prisma = stub.prisma;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService).useValue(prisma)
      .overrideProvider(AdminTransactionsService).useValue(stub.adminTx)
      .overrideProvider(RANGE_PROVISIONER).useValue(provisioner)
      .overrideProvider(OperationControlService).useValue({ executeRangeRecoveryIntake: async (input: { execute: (op: never) => Promise<{ id: string }> }) => (await input.execute(undefined as never)).id })
      .overrideGuard(AdminAuthGuard).useValue({
        canActivate: (ctx: any) => {
          const req = ctx.switchToHttp().getRequest();
          req.adminUser = { id: 'admin', username: 'admin', role: 'admin' };
          req.authContext = { user: req.adminUser, source: 'web' };
          return true;
        },
      })
      .overrideProvider(SystemConfigService).useValue({
        getSnapshot: jest.fn().mockResolvedValue({ provider: 'alibaba_cloud', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h', accessKeyId: 'test-ak', accessKeySecret: 'test-sk' }),
        getAccountContext: jest.fn().mockResolvedValue({ provider: 'alibaba_cloud', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h', accessKeyId: 'test-ak', accessKeySecret: 'test-sk', accountUid: 'admin-resource-account', cloudAccountContextId: 'admin-resource-context', accountUidResolved: true }),
      })
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();

    await stub.adminTx.upsertImageSnapshots({
      provider: 'alibaba_cloud', accountUid: 'admin-resource-account', regionId: 'cn-hangzhou', scope: 'custom',
      snapshots: [{ imageId: platformImageId, sourceImageName: 'Admin Resources Image', status: 'Available', isAvailable: true, lastSyncedAt: new Date('2026-07-22T00:00:00.000Z') }],
    });
    const [snap] = await prisma.cloudImageSnapshot.findMany({ where: { imageId: platformImageId } });
    platformImageAssetId = (await collectPlatformImageAssetQuery(prisma, { snapshotId: snap!.id, displayName: 'Admin Resources Image', ownerUserId: null, visibility: 'platform' })).id;
  });

  afterAll(async () => { await app?.close(); });

  const createTpl = (name: string, overrides?: Partial<Parameters<typeof createTemplatePayload>[0]>) =>
    request(app.getHttpServer()).post('/admin/scenarios').set('authorization', 'Bearer dev-admin-token').send(createTemplatePayload({ name, ...overrides })).expect(201);

  it('creates, lists, clones, validates/saves with revision checks, shares, and rejects invalid/client-owned template fields', async () => {
    const created = await createTpl('Enterprise Practice Range', { description: 'Default enterprise exercise topology' });
    expect(created.body).toMatchObject({ name: 'Enterprise Practice Range', status: 'private', revision: 1 });
    expect(created.body.slug).toMatch(/^enterprise-practice-range-[0-9a-f]{8}$/);
    expect(created.body).not.toHaveProperty('version');

    const listed = await request(app.getHttpServer()).get('/admin/scenarios?view=mine').set('authorization', 'Bearer dev-admin-token').expect(200);
    expect(listed.body).toEqual(expect.arrayContaining([expect.objectContaining({ id: created.body.id })]));

    const cloned = await request(app.getHttpServer()).post(`/admin/scenarios/${created.body.id}/clone`).set('authorization', 'Bearer dev-admin-token').expect(201);
    expect(cloned.body).toMatchObject({ name: 'Enterprise Practice Range 副本', status: 'private', revision: 1 });
    expect(cloned.body).not.toHaveProperty('currentDraftVersionId');

    // Invalid payloads & client-owned fields rejected
    const base = createTemplatePayload({ name: 'Invalid' });
    await request(app.getHttpServer()).post('/admin/scenarios').set('authorization', 'Bearer dev-admin-token').send({ ...base, topologyGraph: null }).expect(400);
    await request(app.getHttpServer()).post('/admin/scenarios').set('authorization', 'Bearer dev-admin-token').send({ ...base, compiledSpec: [] }).expect(400);
    const bad = await request(app.getHttpServer()).post('/admin/scenarios').set('authorization', 'Bearer dev-admin-token').send({ ...base, slug: 'owned', version: 'v9' }).expect(400);
    expect(bad.body.message).toEqual(expect.arrayContaining(['property slug should not exist', 'property version should not exist']));

    // Metadata PATCH, validate-and-save, stale revision 409, share
    const patched = await request(app.getHttpServer()).patch(`/admin/scenarios/${created.body.id}`).set('authorization', 'Bearer dev-admin-token').send({ name: 'Renamed', description: 'Meta', expectedRevision: 1 }).expect(200);
    expect(patched.body).toMatchObject({ name: 'Renamed', revision: 2 });
    await request(app.getHttpServer()).patch(`/admin/scenarios/${created.body.id}`).set('authorization', 'Bearer dev-admin-token').send({ topologyGraph: {}, expectedRevision: 2 }).expect(400);

    const { name: _n, description: _d, variableSchema: _v, outputSchema: _o, ...topo } = createTemplatePayload({ name: 'Renamed', hostName: 'entry-updated', vpcCidr: '10.71.0.0/16' });
    const saveBody = { ...topo, expectedRevision: 2 };
    const saved = await request(app.getHttpServer()).post(`/admin/scenarios/${created.body.id}/validate-and-save`).set('authorization', 'Bearer dev-admin-token').send(saveBody).expect(200);
    expect(saved.body).toMatchObject({ revision: 3, topologySpec: expect.objectContaining({ vpcCidr: '10.71.0.0/16' }) });
    await request(app.getHttpServer()).post(`/admin/scenarios/${created.body.id}/validate-and-save`).set('authorization', 'Bearer dev-admin-token').send(saveBody).expect(409);

    const shared = await request(app.getHttpServer()).post(`/admin/scenarios/${created.body.id}/share`).set('authorization', 'Bearer dev-admin-token').send({ expectedRevision: 3 }).expect(200);
    expect(shared.body).toMatchObject({ status: 'published', revision: 4 });
    expect(shared.body).not.toHaveProperty('currentPublishedVersionId');
  });

  it('provisions & destroys range via worker, enforces template delete guards, and blocks physical instance DELETE', async () => {
    const worker = app.get(ProvisioningWorkerService);
    const tpl = await createTpl('Worker Lifecycle Template');
    const inst = await request(app.getHttpServer()).post('/admin/ranges').set('authorization', 'Bearer dev-admin-token').send({ name: 'worker-lifecycle', templateId: tpl.body.id, expiresAt: new Date(Date.now() + 8 * 3600_000).toISOString() }).expect(201);
    expect(inst.body).toMatchObject({ status: 'draft', templateId: tpl.body.id });
    const createJob = await request(app.getHttpServer()).post(`/admin/ranges/${inst.body.id}/create`).set('authorization', 'Bearer dev-admin-token').send({}).expect(201);
    expect(provisioner.create).not.toHaveBeenCalled();

    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const q = new URL(String(input)).searchParams;
      const meta = { RequestId: 'r', PageNumber: 1, PageSize: 100 };
      if (q.get('Action') === 'DescribeDisks') {
        return new Response(JSON.stringify({ ...meta, TotalCount: q.has('InstanceId') ? 1 : 0, Disks: { Disk: q.has('InstanceId') ? [{ DiskId: 'd-admin-resource', InstanceId: 'i-admin-resource', Type: 'system', DeleteWithInstance: true }] : [] } }));
      }
      if (q.get('Action') === 'DescribeInstances') return new Response(JSON.stringify({ ...meta, TotalCount: 0, Instances: { Instance: [] } }));
      throw new Error(`Unexpected action: ${q.get('Action')}`);
    });
    try {
      await worker.process(createJob.body.id);
      expect((await prisma.rangeInstance.findUnique({ where: { id: inst.body.id } }))?.status).toBe('running');
      // Cannot delete template referenced by running instance (409), nor physically DELETE instance (404)
      await request(app.getHttpServer()).delete(`/admin/scenarios/${tpl.body.id}`).set('authorization', 'Bearer dev-admin-token').expect(409);
      await request(app.getHttpServer()).delete(`/admin/ranges/${inst.body.id}`).set('authorization', 'Bearer dev-admin-token').expect(404);

      const destroyJob = await request(app.getHttpServer()).post(`/admin/ranges/${inst.body.id}/destroy`).set('authorization', 'Bearer dev-admin-token').set('x-idempotency-key', 'admin-resource-destroy').send({}).expect(201);
      await worker.process(destroyJob.body.id);
      expect((await prisma.rangeInstance.findUnique({ where: { id: inst.body.id } }))?.status).toBe('destroyed');
      expect(cloudDeleted).toBe(true);

      // Once all referencing instances are destroyed, template can be deleted (204)
      await request(app.getHttpServer()).delete(`/admin/scenarios/${tpl.body.id}`).set('authorization', 'Bearer dev-admin-token').expect(204);
      expect(await prisma.rangeTemplate.findUnique({ where: { id: tpl.body.id } })).toBeNull();
    } finally {
      fetchMock.mockRestore();
    }
  });
});
