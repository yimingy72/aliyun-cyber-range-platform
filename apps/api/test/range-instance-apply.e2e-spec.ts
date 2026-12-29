import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { compileTemplateTopology, type TemplateAuthoringMetadata } from '@aliyun-cyber-range/scenario-runtime/compiled';
import request from 'supertest';

import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { RangeInstancesService } from '../src/admin/range-instances.service';
import { SystemConfigService } from '../src/admin/system-config.service';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap/configure-app';
import { collectPlatformImageAssetQuery } from '../src/database/admin-queries';
import { AdminTransactionsService } from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import type { RangeProvisioner } from '../src/provisioning/provisioning.types';
import { createPrismaStub } from './support/prisma-stub';
import { makeSimpleRangeGraph } from './support/topology-builder';

const applyDraftMetadata: TemplateAuthoringMetadata = {
  name: 'Apply Template', slug: 'apply-template', version: 'v1', cloudProvider: 'alibaba_cloud',
  iacType: 'opentofu', modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range', primaryVpcCidr: '10.77.0.0/16',
};

describe('Range instance apply, template-sync & worker update flow', () => {
  let app: INestApplication;
  let stub: ReturnType<typeof createPrismaStub>;
  let prisma: PrismaService;
  let instanceId: string;
  let fixtureAssetId: string;
  let compiledApplyDraft: ReturnType<typeof compileTemplateTopology>;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.ADMIN_TOKEN = 'dev-admin-token';
    process.env.OIDC_ISSUER = 'https://test-issuer.example/realms/cyber-range';
    process.env.OIDC_JWKS_URL = 'https://test-issuer.example/realms/cyber-range/certs';
    process.env.OIDC_TOKEN_ENDPOINT = 'https://test-issuer.example/realms/cyber-range/token';

    stub = createPrismaStub();
    prisma = stub.prisma;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService).useValue(prisma)
      .overrideProvider(AdminTransactionsService).useValue(stub.adminTx)
      .overrideGuard(AdminAuthGuard).useValue({
        canActivate: (ctx: any) => {
          const req = ctx.switchToHttp().getRequest();
          const user = req.headers?.['x-test-user'] === 'instance-owner'
            ? { id: 'instance-owner', username: 'instance-owner', role: 'user' }
            : { id: 'admin', username: 'admin', role: 'admin' };
          req.adminUser = user;
          req.authContext = { user, source: 'web' };
          return true;
        },
      })
      .overrideProvider(SystemConfigService).useValue({
        getAccountContext: jest.fn().mockResolvedValue({ provider: 'alibaba_cloud', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h', accessKeyId: 'test-ak', accessKeySecret: 'test-sk', cloudAccountContextId: 'fixture-context', accountUid: 'fixture-uid', accountUidResolved: true }),
        getSnapshot: jest.fn().mockResolvedValue({ provider: 'alibaba_cloud', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h', accessKeyId: 'test-ak', accessKeySecret: 'test-sk' }),
      })
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();

    await stub.adminTx.upsertImageSnapshots({
      provider: 'alibaba_cloud', accountUid: null, regionId: 'cn-hangzhou', scope: 'public',
      snapshots: [{ imageId: 'img-entry', sourceImageName: 'Draft fixture image', status: 'Available', isAvailable: true, lastSyncedAt: new Date() }],
    });
    const [snap] = await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'img-entry' } });
    fixtureAssetId = (await collectPlatformImageAssetQuery(prisma, { snapshotId: snap!.id, displayName: 'Draft fixture image', ownerUserId: 'admin', visibility: 'platform' })).id;

    const graph = makeSimpleRangeGraph({ vpcCidr: '10.77.0.0/16', subnetCidr: '10.77.10.0/24', hostId: 'ecs-entry', privateIp: '10.77.10.10', imageId: 'img-entry', platformImageAssetId: fixtureAssetId, dnatPort: 22 });
    compiledApplyDraft = JSON.parse(JSON.stringify(compileTemplateTopology(graph, applyDraftMetadata)));

    const template = await stub.adminTx.createRangeTemplate({
      name: 'Apply Template', slug: 'apply-template', version: 'v1', modulePathOrRef: applyDraftMetadata.modulePathOrRef, topologySpec: compiledApplyDraft.topologySpec as any, variableSchema: {}, outputSchema: {},
    });
    instanceId = (await prisma.rangeInstance.create({
      data: {
        name: 'apply-range', expiresAt: new Date(Date.now() + 30 * 24 * 3600_000), createdBy: 'admin',
        templateId: template.id, sourceTemplateVersionId: template.currentDraftVersionId, status: 'running',
        runtimeTopologyGraph: { schemaVersion: '1', nodes: [], edges: [] },
        runtimeScenarioTemplateSpec: { metadata: { name: applyDraftMetadata.name, slug: applyDraftMetadata.slug, version: applyDraftMetadata.version, cloudProvider: 'alibaba_cloud', iacType: 'opentofu' }, topology: { vpcCidr: '10.77.0.0/16' } },
        runtimeCompiledProvisionSpec: { topology: { vpcCidr: '10.77.0.0/16' } },
        templateNameSnapshot: applyDraftMetadata.name, templateSlugSnapshot: applyDraftMetadata.slug, templateVersionSnapshot: 'v1', templateModulePathSnapshot: applyDraftMetadata.modulePathOrRef,
      },
    })).id;
  });

  afterAll(async () => { await app?.close(); });

  const previewToken = async (id: string, expectedDraftRevision: number) =>
    (await app.get(RangeInstancesService).previewDraft(id, { expectedDraftRevision }, { id: 'admin', role: 'admin' })).previewToken;

  async function createSyncFixture(opts: { instanceStatus?: 'running' | 'destroyed'; instanceOwnerId?: string; templateOwnerId?: string; withDraft?: boolean; publishTemplate?: boolean } = {}) {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const graph = makeSimpleRangeGraph({ vpcCidr: '10.77.0.0/16', subnetCidr: '10.77.10.0/24', hostId: 'ecs-entry', privateIp: '10.77.10.10', imageId: 'img-entry', platformImageAssetId: fixtureAssetId, dnatPort: 22 });
    const metadata: TemplateAuthoringMetadata = { ...applyDraftMetadata, name: `Sync ${suffix}`, slug: `sync-${suffix}` };
    const sourceCompiled = compileTemplateTopology(structuredClone(graph), metadata);
    (graph.nodes.find((n) => n.kind === 'ecs') as any).memory = 4;
    const compiled = compileTemplateTopology(graph, metadata);
    let template = await stub.adminTx.createRangeTemplate({
      name: metadata.name, slug: metadata.slug, version: 'v1', modulePathOrRef: metadata.modulePathOrRef, ownerUserId: opts.templateOwnerId ?? 'admin',
      topologySpec: sourceCompiled.topologySpec as any, topologyGraph: sourceCompiled.topologyGraph as any,
      scenarioTemplateSpec: sourceCompiled.scenarioTemplateSpec as any, compiledProvisionSpec: sourceCompiled.compiledProvisionSpec as any, compiledSpec: sourceCompiled.compiledSpec as any,
    });
    if (opts.publishTemplate) template = await stub.adminTx.publishRangeTemplateToPlatform(template.id, template.revision);
    const instance = await prisma.rangeInstance.create({
      data: {
        name: `sync-inst-${suffix}`, createdBy: opts.instanceOwnerId ?? 'admin', ownerUserId: opts.instanceOwnerId ?? 'admin',
        templateId: template.id, sourceTemplateVersionId: template.currentDraftVersionId, templateNameSnapshot: template.name, templateSlugSnapshot: template.slug, templateVersionSnapshot: 'v1', templateModulePathSnapshot: metadata.modulePathOrRef,
        status: opts.instanceStatus ?? 'running',
        runtimeTopologyGraph: sourceCompiled.topologyGraph as any, runtimeScenarioTemplateSpec: sourceCompiled.scenarioTemplateSpec as any, runtimeCompiledProvisionSpec: sourceCompiled.compiledProvisionSpec as any,
        ...(opts.withDraft === false ? {} : { draftTopologyGraph: compiled.topologyGraph as any, draftTopologySpec: compiled.topologySpec as any, draftScenarioTemplateSpec: compiled.scenarioTemplateSpec as any, draftCompiledProvisionSpec: compiled.compiledProvisionSpec as any, draftRevision: 1 }),
      },
    });
    return { compiled, instance, template };
  }

  it('freezes saved draft into update job, blocks duplicate/stale/non-running/non-canonical applies', async () => {
    await request(app.getHttpServer()).patch(`/admin/ranges/${instanceId}/draft`).set('authorization', 'Bearer dev-admin-token')
      .send({ draftTopologyGraph: compiledApplyDraft.topologyGraph, draftTopologySpec: compiledApplyDraft.topologySpec, draftScenarioTemplateSpec: compiledApplyDraft.scenarioTemplateSpec, draftCompiledProvisionSpec: compiledApplyDraft.compiledProvisionSpec, expectedDraftRevision: 0 })
      .expect(200);

    await request(app.getHttpServer()).post(`/admin/ranges/${instanceId}/apply`).set('authorization', 'Bearer dev-admin-token').send({ expectedDraftRevision: 0 }).expect(400);

    const token = await previewToken(instanceId, 1);
    const jobRes = await request(app.getHttpServer()).post(`/admin/ranges/${instanceId}/apply`).set('authorization', 'Bearer dev-admin-token').send({ expectedDraftRevision: 1, previewToken: token }).expect(201);
    expect(jobRes.body).toMatchObject({ jobType: 'update', status: 'pending', rangeInstanceId: instanceId });
    const storedJob = await prisma.provisionJob.findUnique({ where: { id: jobRes.body.id } });
    expect((storedJob?.topologySnapshot as any)?.draftRevision).toBe(1);

    // Duplicate while pending (409) & stale revision (409)
    await request(app.getHttpServer()).post(`/admin/ranges/${instanceId}/apply`).set('authorization', 'Bearer dev-admin-token').send({ expectedDraftRevision: 1, previewToken: token }).expect(409);
    await request(app.getHttpServer()).post(`/admin/ranges/${instanceId}/apply`).set('authorization', 'Bearer dev-admin-token').send({ expectedDraftRevision: 99, previewToken: token }).expect(409);

    // Non-running instance rejected (409)
    const draftInst = await prisma.rangeInstance.create({ data: { name: 'not-running', createdBy: 'admin', status: 'draft', draftRevision: 1, draftTopologyGraph: compiledApplyDraft.topologyGraph as any, draftTopologySpec: compiledApplyDraft.topologySpec as any, draftScenarioTemplateSpec: compiledApplyDraft.scenarioTemplateSpec as any, draftCompiledProvisionSpec: compiledApplyDraft.compiledProvisionSpec as any } });
    await request(app.getHttpServer()).post(`/admin/ranges/${draftInst.id}/apply`).set('authorization', 'Bearer dev-admin-token').send({ expectedDraftRevision: 1, previewToken: 'tok' }).expect(409);
  });

  it('syncs saved draft back to template draft without touching published version, and enforces ownership/revision/status guards', async () => {
    const rtOnly = await createSyncFixture({ withDraft: false });
    await request(app.getHttpServer()).post(`/admin/ranges/${rtOnly.instance.id}/sync-template`).set('authorization', 'Bearer dev-admin-token').send({ expectedDraftRevision: 1, expectedTemplateRevision: rtOnly.template.revision }).expect(409);
    await request(app.getHttpServer()).post(`/admin/ranges/${rtOnly.instance.id}/sync-template`).set('authorization', 'Bearer dev-admin-token').send({ expectedDraftRevision: 0, expectedTemplateRevision: 0 }).expect(400);

    const hist = await createSyncFixture({ instanceStatus: 'destroyed' });
    await request(app.getHttpServer()).post(`/admin/ranges/${hist.instance.id}/sync-template`).set('authorization', 'Bearer dev-admin-token').send({ expectedDraftRevision: 1, expectedTemplateRevision: hist.template.revision }).expect(409);

    const other = await createSyncFixture({ instanceOwnerId: 'instance-owner', templateOwnerId: 'template-owner' });
    await request(app.getHttpServer()).post(`/admin/ranges/${other.instance.id}/sync-template`).set('authorization', 'Bearer dev-admin-token').set('x-test-user', 'instance-owner').send({ expectedDraftRevision: 1, expectedTemplateRevision: other.template.revision }).expect(403);

    const pub = await createSyncFixture({ publishTemplate: true });
    await request(app.getHttpServer()).post(`/admin/ranges/${pub.instance.id}/sync-template`).set('authorization', 'Bearer dev-admin-token').send({ expectedDraftRevision: 2, expectedTemplateRevision: pub.template.revision }).expect(409);
    await request(app.getHttpServer()).post(`/admin/ranges/${pub.instance.id}/sync-template`).set('authorization', 'Bearer dev-admin-token').send({ expectedDraftRevision: 1, expectedTemplateRevision: pub.template.revision + 1 }).expect(409);

    const synced = await request(app.getHttpServer()).post(`/admin/ranges/${pub.instance.id}/sync-template`).set('authorization', 'Bearer dev-admin-token').send({ expectedDraftRevision: 1, expectedTemplateRevision: pub.template.revision }).expect(201);
    expect(synced.body).toMatchObject({ id: pub.template.id, status: 'published', revision: pub.template.revision + 1 });
    const reloaded = await prisma.rangeTemplate.findUnique({ where: { id: pub.template.id }, include: { currentDraftVersion: true, currentPublishedVersion: true } });
    expect(reloaded?.currentPublishedVersionId).toBe(pub.template.currentPublishedVersionId);
    expect(reloaded?.currentDraftVersion?.topologyGraph).toEqual(pub.compiled.topologyGraph);
  });

  it('promotes frozen update snapshot to runtime snapshots in ProvisioningWorkerService after update succeeds', async () => {
    const wStub = createPrismaStub();
    const provisioner: RangeProvisioner = {
      mode: 'dry-run',
      create: jest.fn().mockResolvedValue({ accessEntry: { hostRole: 'entry', publicIp: '1.2.3.4', privateIp: '10.77.10.10', url: 'https://range.local', ssh: 'ssh root@1.2.3.4' }, resourceSummary: { mode: 'dry-run' } }),
      destroy: jest.fn().mockResolvedValue(undefined),
    };
    const worker = new ProvisioningWorkerService(
      wStub.prisma,
      provisioner,
      { getExecutionAccountContext: jest.fn(async () => ({ provider: 'alibaba_cloud', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h', accessKeyId: 'ak', accessKeySecret: 'sk', accountUid: 'u', accountUidResolved: true })), getAccountContext: jest.fn(async () => ({ provider: 'alibaba_cloud', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h', accessKeyId: 'ak', accessKeySecret: 'sk', accountUid: 'u', accountUidResolved: true })) } as any,
    );

    const inst = await wStub.prisma.rangeInstance.create({
      data: {
        name: 'worker-update-inst', status: 'running', allocatedCidr: '10.77.0.0/16',
        runtimeCredentials: { 'ecs-entry': { username: 'root', password: 'UpdatePass123!' } },
        runtimeTopologyGraph: { schemaVersion: '1', nodes: [], edges: [] },
        draftTopologyGraph: compiledApplyDraft.topologyGraph as any, draftTopologySpec: compiledApplyDraft.topologySpec as any,
        draftScenarioTemplateSpec: compiledApplyDraft.scenarioTemplateSpec as any, draftCompiledProvisionSpec: compiledApplyDraft.compiledProvisionSpec as any,
        draftRevision: 1,
      },
    });
    const job = await wStub.prisma.provisionJob.create({
      data: {
        rangeInstanceId: inst.id, jobType: 'update', status: 'pending', triggeredBy: 'admin',
        topologySnapshot: { source: 'instance_draft', draftRevision: 1, templateModulePath: applyDraftMetadata.modulePathOrRef, topologyGraph: compiledApplyDraft.topologyGraph, topologySpec: compiledApplyDraft.topologySpec, scenarioTemplateSpec: compiledApplyDraft.scenarioTemplateSpec, compiledProvisionSpec: compiledApplyDraft.compiledProvisionSpec, compiledSpec: compiledApplyDraft.compiledSpec } as any,
      },
    });
    await wStub.prisma.rangeInstance.update({ where: { id: inst.id }, data: { lastJobId: job.id } });
    await worker.process(job.id);
    expect((await wStub.prisma.provisionJob.findUnique({ where: { id: job.id } }))?.errorSummary).toBeNull();
    const updated = await wStub.prisma.rangeInstance.findUnique({ where: { id: inst.id } });
    expect(updated?.status).toBe('running');
    expect(updated?.runtimeTopologyGraph).toEqual(compiledApplyDraft.topologyGraph);
    expect(updated?.draftTopologyGraph).toBeNull();
  });
});
