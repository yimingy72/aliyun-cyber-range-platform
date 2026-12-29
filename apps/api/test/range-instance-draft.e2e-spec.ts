import { ConflictException, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  compileTemplateTopology,
  type ScenarioGraphDraft,
  type TemplateAuthoringMetadata,
} from '@aliyun-cyber-range/scenario-runtime';
import request from 'supertest';

import { RangeInstancesService } from '../src/admin/range-instances.service';
import { AppModule } from '../src/app.module';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { configureApp } from '../src/bootstrap/configure-app';
import { collectPlatformImageAssetQuery } from '../src/database/admin-queries';
import { AdminTransactionsService } from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { teachingGraphDiff, teachingGraphDraft, teachingGraphFields } from '../src/teaching/teaching-topology-draft';
import { createPrismaStub } from './support/prisma-stub';
import { loginAsStubUser, overrideTestOidc } from './support/test-oidc';
import { makeSimpleRangeGraph } from './support/topology-builder';

describe('Range instance draft API', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let instanceId: string;
  let userToken: string;

  const draftUser = { id: 'draft-user-1', username: 'draft-user' };
  const draftMetadata: TemplateAuthoringMetadata = {
    name: 'Draft Template',
    slug: 'draft-template',
    version: 'v1',
    cloudProvider: 'alibaba_cloud',
    iacType: 'opentofu',
    modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
    primaryVpcCidr: '10.77.0.0/16',
  };
  let validGraph: ScenarioGraphDraft & { viewport: { x: number; y: number; zoom: number } };
  let validDraftPayload: Record<string, any>;

  beforeAll(async () => {
    process.env.ADMIN_USERNAME = 'admin';
    process.env.ADMIN_PASSWORD = 'change-me';
    process.env.ADMIN_TOKEN = 'dev-admin-token';

    const stub = createPrismaStub();
    prisma = stub.prisma;
    const moduleRef = await overrideTestOidc(Test.createTestingModule({ imports: [AppModule] }), prisma)
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(AdminTransactionsService)
      .useValue(stub.adminTx)
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();

    await stub.adminTx.upsertImageSnapshots({
      provider: 'alibaba_cloud',
      accountUid: null,
      regionId: 'cn-hangzhou',
      scope: 'public',
      snapshots: [{ imageId: 'img-entry', sourceImageName: 'Draft fixture image', status: 'Available', isAvailable: true, lastSyncedAt: new Date() }],
    });
    const [fixtureSnapshot] = await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'img-entry' } });
    const fixtureAsset = await collectPlatformImageAssetQuery(prisma, {
      snapshotId: fixtureSnapshot!.id,
      displayName: 'Draft fixture image',
      ownerUserId: 'admin',
      visibility: 'platform',
    });

    validGraph = {
      ...makeSimpleRangeGraph({
        vpcCidr: '10.77.0.0/16',
        subnetCidr: '10.77.10.0/24',
        hostId: 'ecs-entry',
        privateIp: '10.77.10.10',
        imageId: 'img-entry',
        platformImageAssetId: fixtureAsset.id,
        dnatPort: 22,
      }),
      viewport: { x: 24, y: 48, zoom: 1 },
    };
    const compiled = JSON.parse(JSON.stringify(compileTemplateTopology(validGraph, draftMetadata)));
    validDraftPayload = {
      draftTopologyGraph: { ...compiled.topologyGraph, viewport: validGraph.viewport },
      draftTopologySpec: compiled.topologySpec,
      draftScenarioTemplateSpec: compiled.scenarioTemplateSpec,
      draftCompiledProvisionSpec: compiled.compiledProvisionSpec,
    };

    await prisma.platformUser.create({
      data: { id: draftUser.id, username: draftUser.username, loginUsername: draftUser.username, passwordHash: 'unused-test-hash', role: 'user', status: 'active' },
    });
    const template = await prisma.rangeTemplate.create({
      data: {
        name: 'Draft Template',
        createdBy: draftUser.id,
        ownerUserId: draftUser.id,
        slug: 'draft-template',
        visibility: 'private',
        version: 'v1',
        modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
        topologySpec: validDraftPayload.draftTopologySpec,
        variableSchema: {},
        outputSchema: {},
      },
    });
    const instance = await prisma.rangeInstance.create({
      data: {
        name: 'draft-range',
        createdBy: draftUser.id,
        ownerUserId: draftUser.id,
        templateId: template.id,
        status: 'running',
        runtimeTopologyGraph: { schemaVersion: '1', nodes: [{ id: 'host-checker', kind: 'ecs', data: { label: 'checker' } }], edges: [] },
        runtimeScenarioTemplateSpec: { metadata: { name: draftMetadata.name, slug: draftMetadata.slug, version: draftMetadata.version, cloudProvider: draftMetadata.cloudProvider, iacType: draftMetadata.iacType }, topology: { vpcCidr: draftMetadata.primaryVpcCidr } },
        runtimeCompiledProvisionSpec: { topology: { vpcCidr: '10.77.0.0/16' } },
      },
    });
    instanceId = instance.id;
    userToken = await loginAsStubUser(prisma, draftUser.username);
  });

  afterAll(async () => {
    await app.close();
  });

  it('compiles an added teaching host without copying password or startup script', () => {
    const graph = structuredClone(validGraph);
    const original: any = graph.nodes.find((node) => node.kind === 'ecs')!;
    original.customPassword = 'Fixture-Only9!';
    original.initScript = 'fixture startup';
    const edits = teachingGraphFields(graph);
    const added = { id: 'host-12345678-abcd-4abc-9abc-123456789012', label: '新增教学主机', sourceNodeId: original.id, privateIp: '10.77.10.15' };
    const graphInput = { ...edits, nodes: [...edits.nodes, added] };
    const allowed = new Set([original.id]);
    expect(() => teachingGraphDraft(graph, graphInput)).toThrow();
    const compiled = compileTemplateTopology(teachingGraphDraft(graph, graphInput, allowed) as ScenarioGraphDraft, draftMetadata);
    expect(compiled.topologyGraph.nodes.find((n) => n.id === added.id)).toMatchObject({ platformImageAssetId: original.platformImageAssetId, initScript: '', exposePublic: false });
    expect(compiled.topologyGraph.nodes.find((n) => n.id === added.id)).not.toHaveProperty('customPassword');
    expect(teachingGraphDiff(graph, compiled.topologyGraph).nodes).toEqual([expect.objectContaining({ added: true, name: added.label })]);
  });

  it('saves visual regions, enforces optimistic revision & artifact integrity, discards cleanly, and keeps destroyed drafts immutable', async () => {
    const regions = [
      { kind: 'manual', id: 'area-1', title: '演示标注', x: 20, y: 30, width: 200, height: 120, color: '#3571a1', borderStyle: 'dashed', fill: 'tint' },
      { kind: 'network', id: 'zone/switch-dmz', title: '演示网段', color: '#127a42', borderStyle: 'dotted', fill: 'none' },
    ];
    const saved = await request(app.getHttpServer())
      .patch(`/admin/ranges/${instanceId}/draft`)
      .set('authorization', `Bearer ${userToken}`)
      .send({ ...validDraftPayload, draftTopologyGraph: { ...validDraftPayload.draftTopologyGraph, regions }, expectedDraftRevision: 0 })
      .expect(200);
    expect(saved.body).toMatchObject({ status: 'running', draftRevision: 1, draftUpdatedBy: draftUser.id });
    expect(saved.body.draftTopologyGraph.regions).toEqual(regions);

    // Mismatched entryHostKey rejected (400)
    await request(app.getHttpServer())
      .patch(`/admin/ranges/${instanceId}/draft`)
      .set('authorization', `Bearer ${userToken}`)
      .send({ ...validDraftPayload, expectedDraftRevision: 1, draftCompiledProvisionSpec: { ...validDraftPayload.draftCompiledProvisionSpec, topology: { ...validDraftPayload.draftCompiledProvisionSpec.topology, entryHostKey: 'ecs-not-entry' } } })
      .expect(400);

    // Optimistic revision check (200 then 409)
    await request(app.getHttpServer()).patch(`/admin/ranges/${instanceId}/draft`).set('authorization', `Bearer ${userToken}`).send({ ...validDraftPayload, expectedDraftRevision: 1 }).expect(200);
    await request(app.getHttpServer()).patch(`/admin/ranges/${instanceId}/draft`).set('authorization', `Bearer ${userToken}`).send({ ...validDraftPayload, expectedDraftRevision: 1 }).expect(409);

    // Discard clears draft
    const discarded = await request(app.getHttpServer()).delete(`/admin/ranges/${instanceId}/draft`).set('authorization', `Bearer ${userToken}`).expect(200);
    expect(discarded.body).toMatchObject({ draftTopologyGraph: null, draftTopologySpec: null, draftUpdatedBy: null, draftRevision: 3 });

    // Client-sent draftUpdatedBy rejected (400)
    const badField = await request(app.getHttpServer()).patch(`/admin/ranges/${instanceId}/draft`).set('authorization', `Bearer ${userToken}`).send({ ...validDraftPayload, expectedDraftRevision: 3, draftUpdatedBy: 'malicious-client' }).expect(400);
    expect(badField.body.message).toEqual(expect.arrayContaining(['property draftUpdatedBy should not exist']));

    // Destroyed instance draft stays immutable (409)
    const historical = await prisma.rangeInstance.create({
      data: { name: 'historical-draft-range', createdBy: draftUser.id, ownerUserId: draftUser.id, templateId: 'historical-template', status: 'destroyed', ...validDraftPayload, draftRevision: 1 },
    });
    await request(app.getHttpServer()).patch(`/admin/ranges/${historical.id}/draft`).set('authorization', `Bearer ${userToken}`).send({ ...validDraftPayload, expectedDraftRevision: 1 }).expect(409);
    await request(app.getHttpServer()).delete(`/admin/ranges/${historical.id}/draft`).set('authorization', `Bearer ${userToken}`).expect(409);
  });

  it('allows zone-less OpenStack workspace in saveAsNewTemplate() while rejecting drifted zones (Bug 13)', async () => {
    const instance = {
      id: 'inst-os-1', cloudWorkspaceId: 'ws-os', cloudProvider: 'openstack', instanceMode: 'range', status: 'running', ownerUserId: 'admin-1',
      draftRevision: 2, draftTopologyGraph: { nodes: [] }, draftTopologySpec: { hosts: [] }, draftScenarioTemplateSpec: {}, draftCompiledProvisionSpec: {},
      resourceSummary: { executionContext: { provider: 'openstack', cloudAccountContextId: 'ctx-os', cloudAccountUid: 'os:proj-1', regionId: 'RegionOne', zoneId: '' } },
    };
    const prismaMock = {
      idempotentOperation: { findUnique: jest.fn().mockResolvedValue(null) },
      rangeInstance: { findUnique: jest.fn().mockResolvedValue(instance) },
    };
    const adminTxMock = { createRangeTemplateFromInstance: jest.fn().mockResolvedValue({ id: 'tpl-new' }) };
    const sysCfg = {
      getExecutionAccountContext: jest.fn().mockResolvedValue({ provider: 'openstack', cloudAccountContextId: 'ctx-os', accountUidResolved: true, accountUid: 'os:proj-1', defaultRegion: 'RegionOne', defaultZoneId: '' }),
    };
    const svc = new RangeInstancesService(
      prismaMock as never,
      { preparePrivateTemplateFromInstance: jest.fn().mockResolvedValue({ name: 'Saved Copy' }) } as never,
      sysCfg as never,
      {} as never,
      {} as never,
      undefined, undefined, undefined, undefined,
      adminTxMock as never,
    );
    jest.spyOn(svc as never, 'resolveDraftCompilationMetadata' as never).mockResolvedValue({ cloudProvider: 'openstack', defaultRegion: 'RegionOne', defaultZoneId: '' } as never);
    jest.spyOn(svc as never, 'validateDraftPayloadWithImageOs' as never).mockResolvedValue({ topologyGraph: { nodes: [] } } as never);

    const scope = { cloudWorkspaceId: 'ws-os', provider: 'openstack' as const, accountUid: 'os:proj-1', cloudAccountContextId: 'ctx-os', isReadOnly: false };
    const admin = { id: 'admin-1', role: 'admin', isPlatformManager: true } as never;
    expect(await runInCloudWorkspace(scope, () => svc.saveAsNewTemplate('inst-os-1', { name: 'Saved Copy', expectedDraftRevision: 2 } as never, admin, 'idem-1'))).toEqual({ id: 'tpl-new' });

    sysCfg.getExecutionAccountContext.mockResolvedValueOnce({ provider: 'openstack', cloudAccountContextId: 'ctx-os', accountUidResolved: true, accountUid: 'os:proj-1', defaultRegion: 'RegionOne', defaultZoneId: 'nova' });
    await expect(runInCloudWorkspace(scope, () => svc.saveAsNewTemplate('inst-os-1', { name: 'Saved Copy', expectedDraftRevision: 2 } as never, admin, 'idem-2'))).rejects.toThrow(ConflictException);
  });
});
