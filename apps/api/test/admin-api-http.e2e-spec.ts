import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import {
  compileTemplateTopology,
  type ScenarioGraphDraft,
  type TemplateAuthoringMetadata,
} from '@aliyun-cyber-range/scenario-runtime/compiled';
import request from 'supertest';

import { BillingBssClient } from '../src/admin/billing-bss-client';
import { generateAliyunEcsPassword } from '../src/admin/ecs-password-generator';
import { RangeInstancesService } from '../src/admin/range-instances.service';
import * as workspaceScope from '../src/auth/cloud-workspace-scope';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { collectPlatformImageAssetQuery, getRangeTemplateByIdQuery } from '../src/database/admin-queries';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import type { RangeProvisioner } from '../src/provisioning/provisioning.types';
import { createProvenBillingLedger } from './support/create-billing-fixture';
import { createPrismaStub } from './support/prisma-stub';
import {
  collectRangeFixtureImage,
  createRangeApiFixture,
  futureExpiration,
  rangeTemplatePayload,
} from './support/range-api-fixture';
import { loginAsStubUser } from './support/test-oidc';
import { makeSimpleRangeGraph } from './support/topology-builder';

const jsonRes = (payload: unknown, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
const countClasses = (v: string) =>
  [/[A-Z]/, /[a-z]/, /[0-9]/, /[^A-Za-z0-9\s]/].filter((r) => r.test(v)).length;
const baseMeta: TemplateAuthoringMetadata = {
  name: 'Range API Template',
  slug: 'range-api-template',
  version: 'v1',
  cloudProvider: 'alibaba_cloud',
  iacType: 'opentofu',
  modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
  primaryVpcCidr: '10.77.0.0/16',
};

describe('Admin & Range HTTP APIs (scenarios, visibility, catalog, billing, drafts, apply, sync-template, launch & node actions)', () => {
  const prevEncKey = process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
  const prevImgKey = process.env.PLATFORM_IMAGE_SECRET_KEY;
  let fx: Awaited<ReturnType<typeof createRangeApiFixture>>;
  let wsSpy: jest.SpiedFunction<typeof workspaceScope.requireCurrentCloudWorkspaceId>;
  let fetchMock: jest.SpiedFunction<typeof fetch>;
  let aliceToken: string;
  let bobToken: string;
  let userToken: string;
  let ownerToken: string;
  let sharedImage: Awaited<ReturnType<typeof collectRangeFixtureImage>>;
  let fixtureAsset: Awaited<ReturnType<typeof collectRangeFixtureImage>>;
  let validGraph: ScenarioGraphDraft & { viewport: { x: number; y: number; zoom: number } };
  let compiledDraft: ReturnType<typeof compileTemplateTopology>;
  let validDraftPayload: Record<string, any>;
  let cloudDeleted = false;
  let customImageDeleted = false;
  let nextImageId = 'm-packed-image-123';
  const createImageUrls: string[] = [];

  const draftUser = { id: 'draft-user-1', username: 'draft-user' };
  const instanceOwner = { id: 'instance-owner', username: 'instance-owner' };
  const imageOwner = { id: 'user-image-owner', username: 'image-owner' };
  const resourceSummary = {
    mode: 'opentofu' as const,
    hostIds: { entry: 'i-admin-resource' },
    systemDiskIds: { entry: 'd-admin-resource' },
  };
  const provisioner: RangeProvisioner & { create: jest.Mock; destroy: jest.Mock } = {
    mode: 'opentofu',
    inspectResources: jest.fn(async () => resourceSummary),
    create: jest.fn(async (input) => {
      await input.onApplyStart?.();
      cloudDeleted = false;
      return {
        accessEntry: {
          hostRole: 'entry',
          publicIp: null,
          privateIp: '10.70.10.10',
          url: 'https://range.local/fake',
          ssh: 'ssh root@range.local',
        },
        resourceSummary,
      };
    }),
    destroy: jest.fn(async () => {
      cloudDeleted = true;
    }),
  };

  const api = (token = fx.adminToken) => ({
    get: (p: string) => request(fx.app.getHttpServer()).get(p).set('authorization', `Bearer ${token}`),
    post: (p: string) => request(fx.app.getHttpServer()).post(p).set('authorization', `Bearer ${token}`),
    patch: (p: string) => request(fx.app.getHttpServer()).patch(p).set('authorization', `Bearer ${token}`),
    put: (p: string) => request(fx.app.getHttpServer()).put(p).set('authorization', `Bearer ${token}`),
    del: (p: string) => request(fx.app.getHttpServer()).delete(p).set('authorization', `Bearer ${token}`),
  });

  beforeAll(async () => {
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = 'ab'.repeat(32);
    process.env.PLATFORM_IMAGE_SECRET_KEY = 'node-action-test-image-secret';
    wsSpy = jest.spyOn(workspaceScope, 'requireCurrentCloudWorkspaceId').mockReturnValue('legacy-unbound');

    fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      const q = new URL(url).searchParams;
      const action = q.get('Action');
      const meta = { RequestId: 'r', PageNumber: 1, PageSize: 100 };
      if (action === 'DescribeRegions')
        return jsonRes({
          RequestId: 'r-reg',
          Regions: { Region: [{ RegionId: 'cn-hangzhou', LocalName: 'cn-hangzhou' }] },
        });
      if (action === 'DescribeInstanceVncUrl') return jsonRes({ VncUrl: 'wss://vnc.example.test' });
      if (action === 'CreateImage') {
        createImageUrls.push(url);
        return jsonRes({ ImageId: nextImageId });
      }
      if (action === 'DeleteImage') {
        customImageDeleted = true;
        return jsonRes({ RequestId: 'r-del' });
      }
      if (action === 'DescribeImages') {
        const imageId = q.get('ImageId');
        if (customImageDeleted && imageId === 'm-alice-1')
          return jsonRes({ ...meta, TotalCount: 0, Images: { Image: [] } });
        const resolvedId = imageId ?? 'm-custom-sync';
        return jsonRes({
          ...meta,
          TotalCount: 1,
          Images: {
            Image: [
              {
                ImageId: resolvedId,
                ImageName: 'Synced Custom',
                Status: 'Available',
                Progress: '100%',
                DiskDeviceMappings: { DiskDeviceMapping: [{ SnapshotId: `s-${resolvedId}` }] },
              },
            ],
          },
        });
      }
      if (action === 'DescribeDisks')
        return jsonRes({
          ...meta,
          TotalCount: q.has('InstanceId') ? 1 : 0,
          Disks: {
            Disk: q.has('InstanceId')
              ? [
                  {
                    DiskId: 'd-admin-resource',
                    InstanceId: q.get('InstanceId'),
                    Type: 'system',
                    DeleteWithInstance: true,
                  },
                ]
              : [],
          },
        });
      if (action === 'DescribeInstances')
        return jsonRes({ ...meta, TotalCount: 0, Instances: { Instance: [] } });
      return jsonRes({ RequestId: 'ok' });
    });

    const acct = {
      provider: 'alibaba_cloud' as const,
      accountUid: '1234567890',
      accountUidResolved: true,
      defaultRegion: 'cn-hangzhou',
      defaultZoneId: 'cn-hangzhou-h',
      accessKeyId: 'ak',
      accessKeySecret: 'sk',
      imageImportBucket: '',
      cloudAccountContextId: 'ctx-1',
    };
    fx = await createRangeApiFixture({
      provisioner,
      systemConfig: {
        getSnapshot: jest.fn().mockResolvedValue(acct),
        getAccountContext: jest.fn().mockResolvedValue(acct),
        getSelectedAccountContext: jest.fn().mockResolvedValue(acct),
        getExecutionAccountContext: jest.fn().mockResolvedValue(acct),
        prepareImageRegion: jest.fn().mockResolvedValue(undefined),
      },
      customize: (builder) => {
        builder.overrideProvider(BillingBssClient).useValue({
          listDailyBillingItems: jest.fn(async () => [
            {
              ProductCode: 'ecs',
              ProductDetail: '云服务器ECS-按量付费',
              BillingItem: '云服务器配置',
              InstanceID: 'i-test-1',
              PretaxAmount: 1.25,
              Currency: 'CNY',
            },
          ]),
        });
      },
    });

    for (const u of [
      { id: 'alice-id', username: 'alice' },
      { id: 'bob-id', username: 'bob' },
      draftUser,
      instanceOwner,
      imageOwner,
    ]) {
      await fx.prisma.platformUser.create({
        data: {
          id: u.id,
          username: u.username,
          loginUsername: u.username,
          passwordHash: 'u',
          role: 'user',
          status: 'active',
        },
      });
    }
    [aliceToken, bobToken, userToken, ownerToken] = await Promise.all(
      ['alice', 'bob', draftUser.username, instanceOwner.username].map((u) => loginAsStubUser(fx.prisma, u)),
    );
    sharedImage = await collectRangeFixtureImage(fx.prisma, fx.adminTx, {
      imageId: 'm-admin-shared',
      displayName: 'Admin Shared Image',
      accountUid: '1234567890',
      osType: 'windows',
      visibility: 'platform',
    });
    fixtureAsset = await collectRangeFixtureImage(fx.prisma, fx.adminTx, {
      imageId: 'img-entry',
      displayName: 'Draft fixture image',
      scope: 'public',
      accountUid: null,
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
    compiledDraft = JSON.parse(JSON.stringify(compileTemplateTopology(validGraph, baseMeta)));
    validDraftPayload = {
      draftTopologyGraph: { ...compiledDraft.topologyGraph, viewport: validGraph.viewport },
      draftTopologySpec: compiledDraft.topologySpec,
      draftScenarioTemplateSpec: compiledDraft.scenarioTemplateSpec,
      draftCompiledProvisionSpec: compiledDraft.compiledProvisionSpec,
    };
  });

  afterAll(async () => {
    if (prevEncKey === undefined) delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
    else process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = prevEncKey;
    if (prevImgKey === undefined) delete process.env.PLATFORM_IMAGE_SECRET_KEY;
    else process.env.PLATFORM_IMAGE_SECRET_KEY = prevImgKey;
    fetchMock?.mockRestore();
    jest.restoreAllMocks();
    await fx?.app.close();
  });

  const tplPayload = (name: string, vpcCidr = '10.70.0.0/16') =>
    rangeTemplatePayload(sharedImage, name, vpcCidr);

  it('handles scenario CRUD, clone, revision checks, share/unshare demotion, catalog isolation, and owner boundaries', async () => {
    await request(fx.app.getHttpServer()).get('/health').expect(200).expect({ status: 'ok', service: 'api' });

    const created = await api()
      .post('/admin/scenarios')
      .send(tplPayload('Enterprise Practice Range'))
      .expect(201);
    expect(created.body).toMatchObject({ name: 'Enterprise Practice Range', status: 'private', revision: 1 });
    expect(created.body.slug).toMatch(/^enterprise-practice-range-[0-9a-f]{8}$/);
    expect(created.body).not.toHaveProperty('version');
    expect((await api().get('/admin/scenarios?view=mine').expect(200)).body).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: created.body.id })]),
    );

    const cloned = await api().post(`/admin/scenarios/${created.body.id}/clone`).expect(201);
    expect(cloned.body).toMatchObject({
      name: 'Enterprise Practice Range 副本',
      status: 'private',
      revision: 1,
    });
    expect(cloned.body).not.toHaveProperty('currentDraftVersionId');

    const base = tplPayload('Invalid');
    for (const field of ['slug', 'version', 'cloudProvider', 'modulePathOrRef']) {
      expect(
        (
          await api()
            .post('/admin/scenarios')
            .send({ ...base, [field]: 'client-value' })
            .expect(400)
        ).body.message,
      ).toEqual(expect.arrayContaining([`property ${field} should not exist`]));
    }
    await api()
      .post('/admin/scenarios')
      .send({ ...base, topologyGraph: null })
      .expect(400);
    await api()
      .post('/admin/scenarios')
      .send({ ...base, compiledSpec: [] })
      .expect(400);
    const { topologySpec: _m, ...noSpec } = tplPayload('NoSpec');
    await api().post('/admin/scenarios').send(noSpec).expect(400);
    const badZone = tplPayload('BadZone');
    (badZone.topologySpec.hosts as Array<{ zoneKey: string }>)[0]!.zoneKey = 'missing-zone';
    expect((await api().post('/admin/scenarios').send(badZone).expect(400)).body.message).toContain(
      'unknown network zone',
    );
    const mismatch = tplPayload('Mismatch');
    (mismatch.compiledSpec.topology as { publicEntryHostKey: string }).publicEntryHostKey = 'wrong-host';
    expect((await api().post('/admin/scenarios').send(mismatch).expect(400)).body.message).toContain(
      'compiledSpec does not match topologyGraph',
    );

    expect(
      (
        await api()
          .patch(`/admin/scenarios/${created.body.id}`)
          .send({ name: 'Renamed', description: 'Meta', expectedRevision: 1 })
          .expect(200)
      ).body,
    ).toMatchObject({ name: 'Renamed', revision: 2 });
    await api()
      .patch(`/admin/scenarios/${created.body.id}`)
      .send({ topologyGraph: {}, expectedRevision: 2 })
      .expect(400);
    const { name: _n, ...topo } = tplPayload('Renamed', '10.71.0.0/16');
    expect(
      (
        await api()
          .post(`/admin/scenarios/${created.body.id}/validate-and-save`)
          .send({ ...topo, expectedRevision: 2 })
          .expect(200)
      ).body,
    ).toMatchObject({ revision: 3 });
    await api()
      .post(`/admin/scenarios/${created.body.id}/validate-and-save`)
      .send({ ...topo, expectedRevision: 2 })
      .expect(409);

    const savedBefore = await getRangeTemplateByIdQuery(fx.prisma, created.body.id);
    const dup = structuredClone(topo);
    (dup.topologyGraph as any).nodes.push(structuredClone((dup.topologyGraph as any).nodes[1]!));
    expect(
      (
        await api()
          .post(`/admin/scenarios/${created.body.id}/validate-and-save`)
          .send({ ...dup, expectedRevision: 3 })
          .expect(400)
      ).body.message,
    ).toContain('节点 ID 无效或重复：switch-dmz');
    expect(await getRangeTemplateByIdQuery(fx.prisma, created.body.id)).toEqual(savedBefore);

    const aliceTpl = await api(aliceToken)
      .post('/admin/scenarios')
      .send(tplPayload('Alice State', '10.66.0.0/16'))
      .expect(201);
    const pub = await api(aliceToken)
      .post(`/admin/scenarios/${aliceTpl.body.id}/share`)
      .send({ expectedRevision: 1 })
      .expect(200);
    expect(pub.body).toMatchObject({ status: 'published', visibility: 'platform', revision: 2 });
    expect(
      (
        await api(aliceToken)
          .post(`/admin/scenarios/${aliceTpl.body.id}/share`)
          .send({ expectedRevision: 2 })
          .expect(200)
      ).body.revision,
    ).toBe(2);
    await api(aliceToken)
      .post(`/admin/scenarios/${aliceTpl.body.id}/share`)
      .send({ expectedRevision: 1 })
      .expect(409);
    await api(aliceToken)
      .post(`/admin/scenarios/${aliceTpl.body.id}/unshare`)
      .send({ expectedRevision: 2 })
      .expect(200);
    await api(aliceToken)
      .post(`/admin/scenarios/${aliceTpl.body.id}/unshare`)
      .send({ expectedRevision: 2 })
      .expect(409);
    const reshared = await api(aliceToken)
      .post(`/admin/scenarios/${aliceTpl.body.id}/share`)
      .send({ expectedRevision: 3 })
      .expect(200);
    const pubVerId = (await fx.prisma.rangeTemplate.findUnique({ where: { id: aliceTpl.body.id } }))!
      .currentPublishedVersionId!;
    const bobPinned = await api(bobToken)
      .post('/admin/ranges')
      .send({ name: 'bob-pinned', templateId: aliceTpl.body.id })
      .expect(201);
    expect(bobPinned.body.sourceTemplateVersionId).toBe(pubVerId);

    const { name: _an, ...aliceMod } = tplPayload('Alice State', '10.83.0.0/16');
    expect(
      (
        await api(aliceToken)
          .post(`/admin/scenarios/${aliceTpl.body.id}/validate-and-save`)
          .send({ ...aliceMod, expectedRevision: reshared.body.revision })
          .expect(200)
      ).body,
    ).toMatchObject({ status: 'private', visibility: 'private' });
    await api(bobToken).post(`/admin/scenarios/${aliceTpl.body.id}/clone`).expect(403);
    await api(bobToken)
      .post('/admin/ranges')
      .send({ name: 'bob-denied', templateId: aliceTpl.body.id })
      .expect(403);
    expect(
      (
        (await fx.prisma.rangeTemplateVersion.findUnique({ where: { id: pubVerId } }))
          ?.compiledProvisionSpec as any
      )?.topology?.vpcCidr,
    ).toBe('10.66.0.0/16');

    const bobPriv = await api(bobToken).post('/admin/scenarios').send(tplPayload('Bob Private')).expect(201);
    expect(
      (await api(bobToken).get('/admin/scenarios?view=platform').expect(200)).body.some(
        (t: any) => t.id === aliceTpl.body.id || t.id === bobPriv.body.id,
      ),
    ).toBe(false);
    expect(
      (await api(bobToken).get('/admin/scenarios?view=mine').expect(200)).body.map((t: any) => t.id),
    ).toEqual([bobPriv.body.id]);

    for (const call of [
      () =>
        api(bobToken).patch(`/admin/scenarios/${aliceTpl.body.id}`).send({ name: 'X', expectedRevision: 1 }),
      () => api(bobToken).post(`/admin/scenarios/${aliceTpl.body.id}/share`).send({ expectedRevision: 1 }),
      () => api(bobToken).post(`/admin/scenarios/${aliceTpl.body.id}/unshare`).send({ expectedRevision: 1 }),
      () => api(bobToken).del(`/admin/scenarios/${aliceTpl.body.id}`),
    ])
      await call().expect(403);

    const aliceInst = await fx.prisma.rangeInstance.create({
      data: {
        name: 'alice-range',
        createdBy: 'alice-id',
        ownerUserId: 'alice-id',
        templateId: aliceTpl.body.id,
        instanceMode: 'range',
        status: 'running',
        resourceSummary: { mode: 'opentofu', hostIds: { entry: 'i-alice-1' } },
      },
    });
    expect(
      (await api(bobToken).get('/admin/ranges').expect(200)).body.some((r: any) => r.id === aliceInst.id),
    ).toBe(false);
    await api(bobToken).post(`/admin/ranges/${aliceInst.id}/nodes/entry/actions/reboot`).send({}).expect(403);
    expect(
      String(
        (
          await api(aliceToken)
            .post(`/admin/ranges/${aliceInst.id}/nodes/entry/actions/pack-image`)
            .send({ displayName: { bad: true } })
            .expect(400)
        ).body.message,
      ),
    ).toContain('displayName must be a string');
    expect(
      (
        await api(bobToken)
          .post(`/admin/ranges/${bobPinned.body.id}/create`)
          .send({ triggeredBy: 'malicious' })
          .expect(400)
      ).body.message,
    ).toEqual(expect.arrayContaining(['property triggeredBy should not exist']));
  });

  it('provisions/destroys ranges via worker, enforces transition & template-delete guards, and validates dual-NIC DNS contracts', async () => {
    const tpl = await api().post('/admin/scenarios').send(tplPayload('Worker Lifecycle')).expect(201);
    const inst = await api()
      .post('/admin/ranges')
      .send({ name: 'worker-lc', templateId: tpl.body.id, expiresAt: futureExpiration() })
      .expect(201);
    await api()
      .post(`/admin/ranges/${inst.body.id}/destroy`)
      .set('x-idempotency-key', 'd-draft')
      .send({})
      .expect(409);

    const createJob = await api()
      .post(`/admin/ranges/${inst.body.id}/create`)
      .set('x-idempotency-key', 'c-1')
      .send({})
      .expect(201);
    expect(provisioner.create).not.toHaveBeenCalled();
    await fx.worker.process(createJob.body.id);
    expect((await fx.prisma.rangeInstance.findUnique({ where: { id: inst.body.id } }))?.status).toBe(
      'running',
    );
    await api()
      .post(`/admin/ranges/${inst.body.id}/create`)
      .set('x-idempotency-key', 'c-2')
      .send({})
      .expect(409);
    await api()
      .post(`/admin/ranges/${inst.body.id}/retry`)
      .set('x-idempotency-key', 'r-1')
      .send({})
      .expect(409);
    await api().del(`/admin/scenarios/${tpl.body.id}`).expect(409);
    await api().del(`/admin/ranges/${inst.body.id}`).expect(404);

    const destroyJob = await api()
      .post(`/admin/ranges/${inst.body.id}/destroy`)
      .set('x-idempotency-key', 'd-1')
      .send({})
      .expect(201);
    await fx.worker.process(destroyJob.body.id);
    expect([
      (await fx.prisma.rangeInstance.findUnique({ where: { id: inst.body.id } }))?.status,
      cloudDeleted,
    ]).toEqual(['destroyed', true]);
    await api().del(`/admin/scenarios/${tpl.body.id}`).expect(204);
    expect(await fx.prisma.rangeTemplate.findUnique({ where: { id: tpl.body.id } })).toBeNull();

    const dns = { servers: ['10.1.0.10', '10.1.0.11'], nicIds: ['nic-secondary'], domain: 'lab.example' };
    const dnsPayload = (name: string) => {
      const g = tplPayload(name, '10.0.0.0/16').topologyGraph as ScenarioGraphDraft;
      g.nodes.push({
        id: 'switch-internal',
        kind: 'switch',
        label: 'Internal',
        zoneKey: 'internal',
        cidr: '10.0.20.0/24',
        purpose: 'internal',
        aclRules: [],
        nat: { snatEnabled: false, dnatMappings: [] },
      });
      const host = g.nodes.find((n) => n.kind === 'ecs') as any;
      host.dns = dns;
      host.hostName = 'windows-member';
      host.nics.push({
        id: 'nic-secondary',
        switchId: 'switch-internal',
        privateIp: '10.0.20.10',
        secondaryIps: [],
        securityGroupRules: [],
      });
      g.edges.push(
        {
          id: 'router-internal',
          fromNodeId: 'router-main',
          toNodeId: 'switch-internal',
          relationType: 'manual',
        },
        { id: 'internal-host', fromNodeId: 'switch-internal', toNodeId: host.id, relationType: 'manual' },
      );
      return {
        name,
        ...compileTemplateTopology(g, {
          name,
          slug: 'fixture',
          version: 'v1',
          cloudProvider: 'alibaba_cloud',
          iacType: 'opentofu',
          modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
        }),
      } as any;
    };
    const body = dnsPayload('Windows dual NIC DNS');
    const created = await api().post('/admin/scenarios').send(body).expect(201);
    expect(created.body.topologySpec.hosts[0]).toMatchObject({ hostName: 'windows-member', dns });
    const { name: _dn, ...dTopo } = body;
    expect(
      (
        await api()
          .post(`/admin/scenarios/${created.body.id}/validate-and-save`)
          .send({ ...dTopo, expectedRevision: created.body.revision })
          .expect(200)
      ).body.topologySpec.hosts[0].dns,
    ).toEqual(dns);
    const launched = await api()
      .post('/admin/ranges/launch')
      .set('x-idempotency-key', 'dns-launch')
      .send({ templateId: created.body.id, name: 'DNS launch', expiresAt: futureExpiration() })
      .expect(201);
    expect(
      (
        (await fx.prisma.rangeInstance.findUnique({ where: { id: launched.body.id } }))!
          .runtimeTopologyGraph as any
      ).nodes.find((n: any) => n.kind === 'ecs').dns,
    ).toEqual(dns);

    const foreign = dnsPayload('Foreign NIC');
    (foreign.topologyGraph.nodes.find((n: any) => n.kind === 'ecs') as any).dns = {
      ...dns,
      nicIds: ['another-host-nic'],
    };
    expect(String((await api().post('/admin/scenarios').send(foreign).expect(400)).body.message)).toContain(
      'nicIds',
    );
    const extra = dnsPayload('Extra DNS');
    (extra.topologySpec.hosts[0] as any).dns = { ...dns, provider: 'tencent_cloud' };
    expect(String((await api().post('/admin/scenarios').send(extra).expect(400)).body.message)).toContain(
      'property provider should not exist',
    );
  });

  it('enforces image catalog visibility, tag RBAC, cached/sync reads, publish/remove, and billing routes + CORS + precision errors', async () => {
    const seedSnap = async (
      imageId: string,
      o: { accountUid?: string; status?: string; isAvailable?: boolean } = {},
    ) => {
      await fx.adminTx.upsertImageSnapshots({
        provider: 'alibaba_cloud',
        accountUid: o.accountUid ?? '1234567890',
        regionId: 'cn-hangzhou',
        scope: 'custom',
        snapshots: [
          {
            imageId,
            sourceImageName: `Img ${imageId}`,
            status: o.status ?? 'Available',
            isAvailable: o.isAvailable ?? true,
            lastSyncedAt: new Date(),
          },
        ],
      });
      return (
        await fx.prisma.cloudImageSnapshot.findMany({ where: { imageId, regionId: 'cn-hangzhou' } })
      )[0]!;
    };
    const [platSnap, privSnap] = await Promise.all([
      seedSnap('m-plat-1'),
      seedSnap('m-priv-1', { status: 'Creating', isAvailable: false }),
    ]);
    const platAsset = await collectPlatformImageAssetQuery(fx.prisma, {
      snapshotId: platSnap.id,
      displayName: 'Ubuntu Platform',
      visibility: 'platform',
    });
    const privAsset = await collectPlatformImageAssetQuery(fx.prisma, {
      snapshotId: privSnap.id,
      displayName: 'Alice Exporting',
      ownerUserId: 'alice-id',
      visibility: 'private',
    });

    expect(
      (await api(aliceToken).get('/admin/platform-images?view=platform').expect(200)).body.items,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: platAsset.id, accountScopeKey: '1234567890', visibility: 'platform' }),
      ]),
    );
    expect((await api(aliceToken).get('/admin/platform-images?view=mine').expect(200)).body.items).toEqual([
      expect.objectContaining({ id: privAsset.id, visibility: 'private', sourceSnapshotAvailable: false }),
    ]);

    await api(aliceToken).post('/admin/platform-image-tags').send({ name: 'web' }).expect(403);
    const tag = await api().post('/admin/platform-image-tags').send({ name: 'web' }).expect(201);
    await api(aliceToken)
      .put(`/admin/platform-images/${privAsset.id}/tags`)
      .send({ tagIds: [tag.body.id] })
      .expect(200);
    await api(bobToken)
      .put(`/admin/platform-images/${privAsset.id}/tags`)
      .send({ tagIds: [tag.body.id] })
      .expect(404);

    fetchMock.mockClear();
    await api().get('/admin/image-catalog/custom').expect(200);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      (await api().post('/admin/image-catalog/custom/sync').expect(201)).body.snapshots.some(
        (s: any) => s.imageId === 'm-custom-sync',
      ),
    ).toBe(true);

    const [unownedSnap, foreignSnap, aliceSnap, liveSnap] = await Promise.all([
      seedSnap('m-unowned-1'),
      seedSnap('m-foreign-1', { accountUid: '9999999999' }),
      seedSnap('m-alice-1'),
      seedSnap('m-live-1'),
    ]);
    await api(aliceToken)
      .post('/admin/platform-images')
      .send({ snapshotId: unownedSnap.id, displayName: 'X' })
      .expect(403);
    await api()
      .post('/admin/platform-images')
      .send({ snapshotId: foreignSnap.id, displayName: 'Foreign' })
      .expect(404);
    const col = await api()
      .post('/admin/platform-images')
      .send({ snapshotId: unownedSnap.id, displayName: 'Unowned Base' })
      .expect(201);
    await api()
      .patch(`/admin/platform-images/${col.body.id}`)
      .send({ displayName: 'Renamed Base' })
      .expect(200);
    await api().del(`/admin/platform-images/${col.body.id}`).expect(204);

    const aliceAsset = await collectPlatformImageAssetQuery(fx.prisma, {
      snapshotId: aliceSnap.id,
      displayName: 'Alice Custom',
      ownerUserId: 'alice-id',
      visibility: 'private',
    });
    await api(bobToken).post(`/admin/platform-images/${aliceAsset.id}/publish`).expect(404);
    expect(
      (await api(aliceToken).post(`/admin/platform-images/${aliceAsset.id}/publish`).expect(200)).body
        .visibility,
    ).toBe('platform');
    await api(bobToken).post(`/admin/platform-images/${aliceAsset.id}/unpublish`).expect(404);
    expect(
      (await api(aliceToken).post(`/admin/platform-images/${aliceAsset.id}/unpublish`).expect(200)).body
        .visibility,
    ).toBe('private');
    await api(aliceToken).del(`/admin/platform-images/${aliceAsset.id}`).expect(403);
    await api(bobToken).del(`/admin/image-catalog/custom/${aliceSnap.id}`).expect(403);
    await api().del(`/admin/image-catalog/custom/${aliceSnap.id}`).expect(200);
    expect(await fx.prisma.platformImageAsset.findUnique({ where: { id: aliceAsset.id } })).toBeNull();

    const liveAsset = await collectPlatformImageAssetQuery(fx.prisma, {
      snapshotId: liveSnap.id,
      displayName: 'In Use',
      ownerUserId: 'admin',
      visibility: 'private',
    });
    await fx.prisma.rangeInstance.create({
      data: {
        name: 'live-ref',
        instanceMode: 'single',
        status: 'running',
        singleInstanceConfig: { platformImageAssetId: liveAsset.id, imageId: 'm-live-1' },
      },
    });
    await api().del(`/admin/image-catalog/custom/${liveSnap.id}`).expect(400);

    const cors = await request(fx.app.getHttpServer())
      .options('/admin/billing/entries')
      .set('Origin', 'https://billing-ui.example')
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'authorization,cache-control,x-cloud-workspace-id')
      .expect(204);
    expect(cors.headers['access-control-allow-headers']).toContain('cache-control');
    await api(aliceToken).get('/admin/billing/summary').expect(403);

    const { ledger: userL } = await createProvenBillingLedger(fx.prisma, {
      cloudAccountUid: '1234567890',
      regionId: 'cn-hangzhou',
      cloudResourceId: 'i-test-1',
      cloudResourceType: 'ecs',
      billingScope: 'user',
      ownerUserId: 'alice-id',
      billingStartAt: new Date('2026-07-16T00:00:00Z'),
      tagsSnapshot: { CreatedBy: 'cyber-range-platform' },
    });
    const { ledger: platL } = await createProvenBillingLedger(fx.prisma, {
      cloudAccountUid: '1234567890',
      regionId: 'cn-hangzhou',
      cloudResourceId: 'eip-1',
      cloudResourceType: 'eip',
      billingScope: 'platform',
      billingStartAt: new Date('2026-07-16T00:00:00Z'),
      tagsSnapshot: { CreatedBy: 'cyber-range-platform' },
    });
    await fx.adminTx.replaceBillingDay({
      cloudProvider: 'alibaba_cloud',
      cloudAccountUid: '1234567890',
      billingDate: '2026-07-16',
      lineItems: [
        {
          cloudAccountUid: '1234567890',
          syncBatchId: 'sync-1',
          sourceFingerprint: 'line-1',
          billCycle: '2026-07',
          billingDate: '2026-07-16',
          productCode: 'ecs',
          productDetail: '云服务器ECS-按量付费',
          billItem: '云服务器配置',
          cloudResourceId: 'i-test-1',
          cloudResourceType: 'ecs',
          pretaxAmount: 1.25,
          currency: 'CNY',
          billingScope: 'user',
          ownerUserId: 'alice-id',
          matchedLedgerId: userL.id,
          rawPayload: {},
        },
        {
          cloudAccountUid: '1234567890',
          syncBatchId: 'sync-1',
          sourceFingerprint: 'line-2',
          billCycle: '2026-07',
          billingDate: '2026-07-16',
          productCode: 'eip',
          productDetail: '弹性公网IP',
          billItem: '公网IP保有费',
          cloudResourceId: 'eip-1',
          cloudResourceType: 'eip',
          pretaxAmount: 0.5,
          currency: 'CNY',
          billingScope: 'platform',
          matchedLedgerId: platL.id,
          rawPayload: {},
        },
      ],
      anomalies: [
        {
          cloudAccountUid: '1234567890',
          syncBatchId: 'sync-1',
          sourceFingerprint: 'anomaly-1',
          billCycle: '2026-07',
          billingDate: '2026-07-16',
          cloudResourceId: 'cn-hangzhou',
          cloudResourceType: 'snapshot_region',
          pretaxAmount: 0.88,
          currency: 'CNY',
          reason: 'missing aggregation rule',
          rawPayload: {},
        },
      ],
    });

    const q = 'startAt=2026-07-16&endAt=2026-07-16';
    expect((await api().get(`/admin/billing/summary?${q}`).expect(200)).body).toMatchObject({
      totalPretaxAmount: 1.75,
      platformPretaxAmount: 0.5,
      anomalyCount: 0,
      billingScope: 'platform_resources',
      billingStatus: 'provisional',
    });
    expect((await api().get(`/admin/billing/users?${q}`).expect(200)).body.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ userId: 'alice-id', username: 'alice', pretaxAmount: 1.25 }),
      ]),
    );
    expect((await api().get(`/admin/billing/user-groups?${q}`).expect(200)).body.items[0]).toMatchObject({
      kind: 'range_launch',
      pretaxAmount: 1.25,
    });
    expect((await api().get(`/admin/billing/platform/groups?${q}`).expect(200)).body.items[0]).toMatchObject({
      kind: 'range_launch',
      pretaxAmount: 0.5,
    });
    expect((await api().get(`/admin/billing/users/alice-id/items?${q}`).expect(200)).body).toEqual([
      expect.objectContaining({ cloudResourceId: 'i-test-1', pretaxAmount: 1.25 }),
    ]);
    expect((await api().get(`/admin/billing/platform/items?${q}`).expect(200)).body).toEqual([
      expect.objectContaining({ cloudResourceId: 'eip-1', pretaxAmount: 0.5 }),
    ]);
    await api().get(`/admin/billing/anomalies?${q}`).expect(200).expect([]);
    await api()
      .post('/admin/billing/sync')
      .send({ startAt: '2026-07-16', endAt: '2026-07-16' })
      .expect(201)
      .expect({ syncedDays: 1, importedLineItems: 1, anomalyCount: 0, deferredCount: 0 });
    const csv = await api().get(`/admin/billing/export/users.csv?${q}`).expect(200);
    expect(csv.text).toContain('userId,username,currency,pretaxAmount,itemCount');
    expect(csv.text).toContain('alice-id,alice');

    (fx.app.get(BillingBssClient).listDailyBillingItems as jest.Mock).mockRejectedValueOnce(
      new Error('BSS PretaxAmount exceeds ledger precision; upstream-private-detail'),
    );
    const errRes = await api()
      .post('/admin/billing/sync')
      .send({ startAt: '2026-07-16', endAt: '2026-07-16' })
      .expect(502);
    expect(errRes.body.code).toBe('BILLING_AMOUNT_PRECISION');
    expect(errRes.text).not.toContain('upstream-private-detail');
  });

  it('manages range drafts, teaching additions, zone-less OpenStack saveAsNewTemplate, draft apply & template sync', async () => {
    const { teachingGraphDiff, teachingGraphDraft, teachingGraphFields } =
      await import('../src/teaching/teaching-topology-draft');
    const graph = structuredClone(validGraph);
    const orig: any = graph.nodes.find((n) => n.kind === 'ecs')!;
    orig.customPassword = 'Fixture-Only9!';
    orig.initScript = 'fixture startup';
    const edits = teachingGraphFields(graph);
    const added = {
      id: 'host-12345678-abcd-4abc-9abc-123456789012',
      label: '新增教学主机',
      sourceNodeId: orig.id,
      privateIp: '10.77.10.15',
    };
    const graphInput = { ...edits, nodes: [...edits.nodes, added] };
    expect(() => teachingGraphDraft(graph, graphInput)).toThrow();
    const compiled = compileTemplateTopology(
      teachingGraphDraft(graph, graphInput, new Set([orig.id])) as ScenarioGraphDraft,
      baseMeta,
    );
    expect(compiled.topologyGraph.nodes.find((n) => n.id === added.id)).toMatchObject({
      platformImageAssetId: orig.platformImageAssetId,
      initScript: '',
      exposePublic: false,
    });
    expect(compiled.topologyGraph.nodes.find((n) => n.id === added.id)).not.toHaveProperty('customPassword');
    expect(teachingGraphDiff(graph, compiled.topologyGraph).nodes).toEqual([
      expect.objectContaining({ added: true, name: added.label }),
    ]);

    const tpl = await fx.prisma.rangeTemplate.create({
      data: {
        name: 'Draft Template',
        createdBy: draftUser.id,
        ownerUserId: draftUser.id,
        slug: 'draft-template',
        visibility: 'private',
        version: 'v1',
        modulePathOrRef: baseMeta.modulePathOrRef,
        topologySpec: validDraftPayload.draftTopologySpec,
        variableSchema: {},
        outputSchema: {},
      },
    });
    const inst = await fx.prisma.rangeInstance.create({
      data: {
        name: 'draft-range',
        createdBy: draftUser.id,
        ownerUserId: draftUser.id,
        templateId: tpl.id,
        status: 'running',
        runtimeTopologyGraph: {
          schemaVersion: '1',
          nodes: [{ id: 'host-checker', kind: 'ecs', data: { label: 'checker' } }],
          edges: [],
        },
        runtimeScenarioTemplateSpec: {
          metadata: {
            name: baseMeta.name,
            slug: baseMeta.slug,
            version: 'v1',
            cloudProvider: 'alibaba_cloud',
            iacType: 'opentofu',
          },
          topology: { vpcCidr: '10.77.0.0/16' },
        },
        runtimeCompiledProvisionSpec: { topology: { vpcCidr: '10.77.0.0/16' } },
      },
    });
    const regions = [
      {
        kind: 'manual',
        id: 'area-1',
        title: '演示标注',
        x: 20,
        y: 30,
        width: 200,
        height: 120,
        color: '#3571a1',
        borderStyle: 'dashed',
        fill: 'tint',
      },
      {
        kind: 'network',
        id: 'zone/switch-dmz',
        title: '演示网段',
        color: '#127a42',
        borderStyle: 'dotted',
        fill: 'none',
      },
    ];
    const saved = await api(userToken)
      .patch(`/admin/ranges/${inst.id}/draft`)
      .send({
        ...validDraftPayload,
        draftTopologyGraph: { ...validDraftPayload.draftTopologyGraph, regions },
        expectedDraftRevision: 0,
      })
      .expect(200);
    expect(saved.body).toMatchObject({ status: 'running', draftRevision: 1, draftUpdatedBy: draftUser.id });
    expect(saved.body.draftTopologyGraph.regions).toEqual(regions);

    await api(userToken)
      .patch(`/admin/ranges/${inst.id}/draft`)
      .send({
        ...validDraftPayload,
        expectedDraftRevision: 1,
        draftCompiledProvisionSpec: {
          ...validDraftPayload.draftCompiledProvisionSpec,
          topology: {
            ...validDraftPayload.draftCompiledProvisionSpec.topology,
            entryHostKey: 'ecs-not-entry',
          },
        },
      })
      .expect(400);
    await api(userToken)
      .patch(`/admin/ranges/${inst.id}/draft`)
      .send({ ...validDraftPayload, expectedDraftRevision: 1 })
      .expect(200);
    await api(userToken)
      .patch(`/admin/ranges/${inst.id}/draft`)
      .send({ ...validDraftPayload, expectedDraftRevision: 1 })
      .expect(409);
    expect((await api(userToken).del(`/admin/ranges/${inst.id}/draft`).expect(200)).body).toMatchObject({
      draftTopologyGraph: null,
      draftUpdatedBy: null,
      draftRevision: 3,
    });
    expect(
      (
        await api(userToken)
          .patch(`/admin/ranges/${inst.id}/draft`)
          .send({ ...validDraftPayload, expectedDraftRevision: 3, draftUpdatedBy: 'malicious' })
          .expect(400)
      ).body.message,
    ).toEqual(expect.arrayContaining(['property draftUpdatedBy should not exist']));

    const hist = await fx.prisma.rangeInstance.create({
      data: {
        name: 'hist-draft',
        createdBy: draftUser.id,
        ownerUserId: draftUser.id,
        templateId: 'hist-tpl',
        status: 'destroyed',
        ...validDraftPayload,
        draftRevision: 1,
      },
    });
    await api(userToken)
      .patch(`/admin/ranges/${hist.id}/draft`)
      .send({ ...validDraftPayload, expectedDraftRevision: 1 })
      .expect(409);
    await api(userToken).del(`/admin/ranges/${hist.id}/draft`).expect(409);

    wsSpy.mockRestore();
    const osInst = {
      id: 'inst-os-1',
      cloudWorkspaceId: 'ws-os',
      cloudProvider: 'openstack',
      instanceMode: 'range',
      status: 'running',
      ownerUserId: 'admin-1',
      draftRevision: 2,
      draftTopologyGraph: { nodes: [] },
      draftTopologySpec: { hosts: [] },
      draftScenarioTemplateSpec: {},
      draftCompiledProvisionSpec: {},
      resourceSummary: {
        executionContext: {
          provider: 'openstack',
          cloudAccountContextId: 'ctx-os',
          cloudAccountUid: 'os:proj-1',
          regionId: 'RegionOne',
          zoneId: '',
        },
      },
    };
    const sysCfg = {
      getExecutionAccountContext: jest
        .fn()
        .mockResolvedValue({
          provider: 'openstack',
          cloudAccountContextId: 'ctx-os',
          accountUidResolved: true,
          accountUid: 'os:proj-1',
          defaultRegion: 'RegionOne',
          defaultZoneId: '',
        }),
    };
    const svc = new RangeInstancesService(
      {
        idempotentOperation: { findUnique: jest.fn().mockResolvedValue(null) },
        rangeInstance: { findUnique: jest.fn().mockResolvedValue(osInst) },
      } as never,
      { preparePrivateTemplateFromInstance: jest.fn().mockResolvedValue({ name: 'Saved Copy' }) } as never,
      sysCfg as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      undefined,
      { createRangeTemplateFromInstance: jest.fn().mockResolvedValue({ id: 'tpl-new' }) } as never,
    );
    jest
      .spyOn(svc as never, 'resolveDraftCompilationMetadata' as never)
      .mockResolvedValue({
        cloudProvider: 'openstack',
        defaultRegion: 'RegionOne',
        defaultZoneId: '',
      } as never);
    jest
      .spyOn(svc as never, 'validateDraftPayloadWithImageOs' as never)
      .mockResolvedValue({ topologyGraph: { nodes: [] } } as never);
    const osScope = {
      cloudWorkspaceId: 'ws-os',
      provider: 'openstack' as const,
      accountUid: 'os:proj-1',
      cloudAccountContextId: 'ctx-os',
      isReadOnly: false,
    };
    const admin = { id: 'admin-1', role: 'admin', isPlatformManager: true } as never;
    expect(
      await runInCloudWorkspace(osScope, () =>
        svc.saveAsNewTemplate(
          'inst-os-1',
          { name: 'Saved Copy', expectedDraftRevision: 2 } as never,
          admin,
          'idem-1',
        ),
      ),
    ).toEqual({ id: 'tpl-new' });
    sysCfg.getExecutionAccountContext.mockResolvedValueOnce({
      provider: 'openstack',
      cloudAccountContextId: 'ctx-os',
      accountUidResolved: true,
      accountUid: 'os:proj-1',
      defaultRegion: 'RegionOne',
      defaultZoneId: 'nova',
    });
    await expect(
      runInCloudWorkspace(osScope, () =>
        svc.saveAsNewTemplate(
          'inst-os-1',
          { name: 'Saved Copy', expectedDraftRevision: 2 } as never,
          admin,
          'idem-2',
        ),
      ),
    ).rejects.toThrow(ConflictException);
    wsSpy = jest.spyOn(workspaceScope, 'requireCurrentCloudWorkspaceId').mockReturnValue('legacy-unbound');

    // Apply draft + sync-template + worker promotion
    const applyTpl = await fx.adminTx.createRangeTemplate({
      name: 'Apply Template',
      slug: 'apply-template',
      version: 'v1',
      modulePathOrRef: baseMeta.modulePathOrRef,
      topologySpec: compiledDraft.topologySpec as any,
      variableSchema: {},
      outputSchema: {},
    });
    const applyInst = await fx.prisma.rangeInstance.create({
      data: {
        name: 'apply-range',
        expiresAt: new Date(Date.now() + 30 * 86_400_000),
        createdBy: 'admin',
        templateId: applyTpl.id,
        sourceTemplateVersionId: applyTpl.currentDraftVersionId,
        status: 'running',
        runtimeTopologyGraph: { schemaVersion: '1', nodes: [], edges: [] },
        runtimeScenarioTemplateSpec: {
          metadata: {
            name: baseMeta.name,
            slug: baseMeta.slug,
            version: 'v1',
            cloudProvider: 'alibaba_cloud',
            iacType: 'opentofu',
          },
          topology: { vpcCidr: '10.77.0.0/16' },
        },
        runtimeCompiledProvisionSpec: { topology: { vpcCidr: '10.77.0.0/16' } },
        templateNameSnapshot: baseMeta.name,
        templateSlugSnapshot: baseMeta.slug,
        templateVersionSnapshot: 'v1',
        templateModulePathSnapshot: baseMeta.modulePathOrRef,
      },
    });
    await api()
      .patch(`/admin/ranges/${applyInst.id}/draft`)
      .send({
        draftTopologyGraph: compiledDraft.topologyGraph,
        draftTopologySpec: compiledDraft.topologySpec,
        draftScenarioTemplateSpec: compiledDraft.scenarioTemplateSpec,
        draftCompiledProvisionSpec: compiledDraft.compiledProvisionSpec,
        expectedDraftRevision: 0,
      })
      .expect(200);
    await api().post(`/admin/ranges/${applyInst.id}/apply`).send({ expectedDraftRevision: 0 }).expect(400);
    const previewToken = (
      await fx.app
        .get(RangeInstancesService)
        .previewDraft(applyInst.id, { expectedDraftRevision: 1 }, { id: 'admin', role: 'admin' })
    ).previewToken;
    const jobRes = await api()
      .post(`/admin/ranges/${applyInst.id}/apply`)
      .send({ expectedDraftRevision: 1, previewToken })
      .expect(201);
    expect(jobRes.body).toMatchObject({
      jobType: 'update',
      status: 'pending',
      rangeInstanceId: applyInst.id,
    });
    await api()
      .post(`/admin/ranges/${applyInst.id}/apply`)
      .send({ expectedDraftRevision: 1, previewToken })
      .expect(409);
    await api()
      .post(`/admin/ranges/${applyInst.id}/apply`)
      .send({ expectedDraftRevision: 99, previewToken })
      .expect(409);

    const mkSync = async (
      o: {
        status?: 'running' | 'destroyed';
        instOwner?: string;
        tplOwner?: string;
        withDraft?: boolean;
        publish?: boolean;
      } = {},
    ) => {
      const sfx = randomUUID().slice(0, 8);
      const g = makeSimpleRangeGraph({
        vpcCidr: '10.77.0.0/16',
        subnetCidr: '10.77.10.0/24',
        hostId: 'ecs-entry',
        privateIp: '10.77.10.10',
        imageId: 'img-entry',
        platformImageAssetId: fixtureAsset.id,
        dnatPort: 22,
      });
      const meta: TemplateAuthoringMetadata = { ...baseMeta, name: `Sync ${sfx}`, slug: `sync-${sfx}` };
      const src = compileTemplateTopology(structuredClone(g), meta);
      (g.nodes.find((n) => n.kind === 'ecs') as any).memory = 4;
      const comp = compileTemplateTopology(g, meta);
      let t = await fx.adminTx.createRangeTemplate({
        name: meta.name,
        slug: meta.slug,
        version: 'v1',
        modulePathOrRef: meta.modulePathOrRef,
        ownerUserId: o.tplOwner ?? 'admin',
        topologySpec: src.topologySpec as any,
        topologyGraph: src.topologyGraph as any,
        scenarioTemplateSpec: src.scenarioTemplateSpec as any,
        compiledProvisionSpec: src.compiledProvisionSpec as any,
        compiledSpec: src.compiledSpec as any,
      });
      if (o.publish) t = await fx.adminTx.publishRangeTemplateToPlatform(t.id, t.revision);
      const i = await fx.prisma.rangeInstance.create({
        data: {
          name: `sync-${sfx}`,
          createdBy: o.instOwner ?? 'admin',
          ownerUserId: o.instOwner ?? 'admin',
          templateId: t.id,
          sourceTemplateVersionId: t.currentDraftVersionId,
          templateNameSnapshot: t.name,
          templateSlugSnapshot: t.slug,
          templateVersionSnapshot: 'v1',
          templateModulePathSnapshot: meta.modulePathOrRef,
          status: o.status ?? 'running',
          runtimeTopologyGraph: src.topologyGraph as any,
          runtimeScenarioTemplateSpec: src.scenarioTemplateSpec as any,
          runtimeCompiledProvisionSpec: src.compiledProvisionSpec as any,
          ...(o.withDraft === false
            ? {}
            : {
                draftTopologyGraph: comp.topologyGraph as any,
                draftTopologySpec: comp.topologySpec as any,
                draftScenarioTemplateSpec: comp.scenarioTemplateSpec as any,
                draftCompiledProvisionSpec: comp.compiledProvisionSpec as any,
                draftRevision: 1,
              }),
        },
      });
      return { comp, i, t };
    };
    const rtOnly = await mkSync({ withDraft: false });
    await api()
      .post(`/admin/ranges/${rtOnly.i.id}/sync-template`)
      .send({ expectedDraftRevision: 1, expectedTemplateRevision: rtOnly.t.revision })
      .expect(409);
    await api()
      .post(`/admin/ranges/${rtOnly.i.id}/sync-template`)
      .send({ expectedDraftRevision: 0, expectedTemplateRevision: 0 })
      .expect(400);
    const histSync = await mkSync({ status: 'destroyed' });
    await api()
      .post(`/admin/ranges/${histSync.i.id}/sync-template`)
      .send({ expectedDraftRevision: 1, expectedTemplateRevision: histSync.t.revision })
      .expect(409);
    const otherSync = await mkSync({ instOwner: instanceOwner.id, tplOwner: 'template-owner' });
    await api(ownerToken)
      .post(`/admin/ranges/${otherSync.i.id}/sync-template`)
      .send({ expectedDraftRevision: 1, expectedTemplateRevision: otherSync.t.revision })
      .expect(403);
    const pub = await mkSync({ publish: true });
    await api()
      .post(`/admin/ranges/${pub.i.id}/sync-template`)
      .send({ expectedDraftRevision: 2, expectedTemplateRevision: pub.t.revision })
      .expect(409);
    const synced = await api()
      .post(`/admin/ranges/${pub.i.id}/sync-template`)
      .send({ expectedDraftRevision: 1, expectedTemplateRevision: pub.t.revision })
      .expect(201);
    expect(synced.body).toMatchObject({ id: pub.t.id, status: 'published', revision: pub.t.revision + 1 });
    const reloaded = await fx.prisma.rangeTemplate.findUnique({
      where: { id: pub.t.id },
      include: { currentDraftVersion: true, currentPublishedVersion: true },
    });
    expect([reloaded?.currentPublishedVersionId, reloaded?.currentDraftVersion?.topologyGraph]).toEqual([
      pub.t.currentPublishedVersionId,
      pub.comp.topologyGraph,
    ]);

    // Worker promotes update snapshot to runtime & clears draft
    const wStub = createPrismaStub();
    const prov: RangeProvisioner = {
      mode: 'dry-run',
      create: jest
        .fn()
        .mockResolvedValue({
          accessEntry: {
            hostRole: 'entry',
            publicIp: '1.2.3.4',
            privateIp: '10.77.10.10',
            url: 'https://range.local',
            ssh: 'ssh root@1.2.3.4',
          },
          resourceSummary: { mode: 'dry-run' },
        }),
      destroy: jest.fn().mockResolvedValue(undefined),
    };
    const ctx = {
      provider: 'alibaba_cloud',
      defaultRegion: 'cn-hangzhou',
      defaultZoneId: 'cn-hangzhou-h',
      accessKeyId: 'ak',
      accessKeySecret: 'sk',
      accountUid: 'u',
      accountUidResolved: true,
    };
    const worker = new ProvisioningWorkerService(wStub.prisma, prov, {
      getExecutionAccountContext: jest.fn(async () => ctx),
      getAccountContext: jest.fn(async () => ctx),
    } as any);
    const wInst = await wStub.prisma.rangeInstance.create({
      data: {
        name: 'w-upd',
        status: 'running',
        allocatedCidr: '10.77.0.0/16',
        runtimeCredentials: { 'ecs-entry': { username: 'root', password: 'UpdatePass123!' } },
        runtimeTopologyGraph: { schemaVersion: '1', nodes: [], edges: [] },
        draftTopologyGraph: compiledDraft.topologyGraph as any,
        draftTopologySpec: compiledDraft.topologySpec as any,
        draftScenarioTemplateSpec: compiledDraft.scenarioTemplateSpec as any,
        draftCompiledProvisionSpec: compiledDraft.compiledProvisionSpec as any,
        draftRevision: 1,
      },
    });
    const wJob = await wStub.prisma.provisionJob.create({
      data: {
        rangeInstanceId: wInst.id,
        jobType: 'update',
        status: 'pending',
        triggeredBy: 'admin',
        topologySnapshot: {
          source: 'instance_draft',
          draftRevision: 1,
          templateModulePath: baseMeta.modulePathOrRef,
          topologyGraph: compiledDraft.topologyGraph,
          topologySpec: compiledDraft.topologySpec,
          scenarioTemplateSpec: compiledDraft.scenarioTemplateSpec,
          compiledProvisionSpec: compiledDraft.compiledProvisionSpec,
          compiledSpec: compiledDraft.compiledSpec,
        } as any,
      },
    });
    await wStub.prisma.rangeInstance.update({ where: { id: wInst.id }, data: { lastJobId: wJob.id } });
    await worker.process(wJob.id);
    const wAfter = await wStub.prisma.rangeInstance.findUnique({ where: { id: wInst.id } });
    expect([wAfter?.status, wAfter?.runtimeTopologyGraph, wAfter?.draftTopologyGraph]).toEqual([
      'running',
      compiledDraft.topologyGraph,
      null,
    ]);
  });

  it('normalizes ECS passwords, launches with per-host credentials & snapshot guards, and runs reboot/VNC/pack-image node actions', async () => {
    for (const len of [Number.NaN, 7.8]) {
      const pw = generateAliyunEcsPassword(len);
      expect(pw.length).toBeGreaterThanOrEqual(8);
      expect(pw.length).toBeLessThanOrEqual(30);
      expect(pw).not.toMatch(/\s/);
      expect(countClasses(pw)).toBeGreaterThanOrEqual(3);
    }
    expect(generateAliyunEcsPassword(7.8)).toHaveLength(8);

    const launchImg = await collectRangeFixtureImage(fx.prisma, fx.adminTx, {
      imageId: 'm-range-launch-image',
      displayName: 'Range launch image',
      accountUid: null,
      ownerUserId: draftUser.id,
      visibility: 'private',
    });
    const launchTpl = await fx.adminTx.createRangeTemplate({
      name: 'Launchable Template',
      createdBy: draftUser.id,
      ownerUserId: draftUser.id,
      slug: 'launchable-template',
      visibility: 'private',
      version: 'v1',
      modulePathOrRef: baseMeta.modulePathOrRef,
      variableSchema: {},
      outputSchema: {},
      topologySpec: {
        vpcCidr: '10.90.0.0/16',
        networkZones: [
          { key: 'dmz', name: 'DMZ', purpose: 'public-entry', cidr: '10.90.10.0/24', isPublicEntry: true },
        ],
        hosts: [
          {
            key: 'entry-host',
            name: 'entry-host',
            zoneKey: 'dmz',
            role: 'entry',
            privateIp: '10.90.10.10',
            exposePublic: true,
          },
          { key: 'db-host', name: 'db-host', zoneKey: 'dmz', role: 'target', privateIp: '10.90.10.20' },
        ],
        publicEntry: { hostKey: 'entry-host', protocols: [{ protocol: 'ssh', port: 22 }] },
      },
      topologyGraph: {
        schemaVersion: '1',
        nodes: ['entry-host', 'db-host'].map((id) => ({
          id,
          kind: 'ecs',
          data: {
            label: id,
            platformImageAssetId: launchImg.id,
            image: launchImg.displayName,
            imageName: launchImg.displayName,
            imageId: launchImg.imageId,
            imageStrategy: { mode: 'fixed', imageId: launchImg.imageId },
          },
        })),
        edges: [],
      },
      scenarioTemplateSpec: {
        metadata: { name: 'Launchable Template' },
        hosts: [
          {
            key: 'entry-host',
            platformImageAssetId: launchImg.id,
            imageId: launchImg.imageId,
            imageStrategy: { mode: 'fixed', imageId: launchImg.imageId },
            accountPreset: { password: '  TemplateSecret123!  ' },
          },
          {
            key: 'db-host',
            platformImageAssetId: launchImg.id,
            imageId: launchImg.imageId,
            imageStrategy: { mode: 'fixed', imageId: launchImg.imageId },
            accountPreset: { password: '' },
          },
        ],
      },
      compiledProvisionSpec: {
        topology: { vpcCidr: '10.90.0.0/16' },
        hosts: ['entry-host', 'db-host'].map((key) => ({
          key,
          platformImageAssetId: launchImg.id,
          imageId: launchImg.imageId,
          imageStrategy: { mode: 'fixed', imageId: launchImg.imageId },
        })),
      },
    });
    const exp = futureExpiration();
    const launched = await api(userToken)
      .post('/admin/ranges/launch')
      .set('x-idempotency-key', randomUUID())
      .send({ templateId: launchTpl.id, name: '攻防实例-一号', expiresAt: exp })
      .expect(201);
    expect(launched.body).toMatchObject({
      name: '攻防实例-一号',
      status: 'pending_create',
      createdBy: draftUser.username,
      ownerUserId: draftUser.id,
      expiresAt: exp,
    });
    expect(launched.body.runtimeCredentials).toBeUndefined();

    const access = await api(userToken).get(`/admin/ranges/${launched.body.id}/access`).expect(200);
    expect(access.body.runtimeCredentials['entry-host']).toEqual({
      username: 'root',
      password: 'TemplateSecret123!',
    });
    expect(countClasses(access.body.runtimeCredentials['db-host'].password)).toBeGreaterThanOrEqual(3);
    expect(
      (await api(userToken).get(`/admin/ranges/${launched.body.id}`).expect(200)).body.runtimeCredentials,
    ).toEqual(access.body.runtimeCredentials);

    const legacy = await fx.adminTx.createRangeTemplate({
      name: 'Legacy',
      createdBy: draftUser.id,
      ownerUserId: draftUser.id,
      slug: 'legacy-image-template',
      visibility: 'private',
      version: 'v1',
      modulePathOrRef: baseMeta.modulePathOrRef,
      variableSchema: {},
      outputSchema: {},
      topologySpec: {
        vpcCidr: '10.91.0.0/16',
        networkZones: [
          { key: 'dmz', name: 'DMZ', purpose: 'public-entry', cidr: '10.91.10.0/24', isPublicEntry: true },
        ],
        hosts: [
          {
            key: 'entry-host',
            name: 'entry-host',
            zoneKey: 'dmz',
            role: 'entry',
            privateIp: '10.91.10.10',
            exposePublic: true,
          },
        ],
        publicEntry: { hostKey: 'entry-host', protocols: [{ protocol: 'ssh', port: 22 }] },
      },
      topologyGraph: {
        schemaVersion: '2.0.0',
        nodes: [
          {
            id: 'entry-host',
            kind: 'ecs',
            label: '入口 ECS',
            imageId: 'ubuntu_22_04_x64_20G_alibase_20260615.vhd',
            imageStrategy: { mode: 'fixed', imageId: 'ubuntu_22_04_x64_20G_alibase_20260615.vhd' },
          },
        ],
        edges: [],
      },
    });
    expect(
      (
        await api(userToken)
          .post('/admin/ranges/launch')
          .set('x-idempotency-key', randomUUID())
          .send({ templateId: legacy.id, name: '旧模板实例', expiresAt: exp })
          .expect(400)
      ).body.message,
    ).toBe('入口 ECS 请选择镜像');
    expect(
      (
        await api(userToken)
          .post('/admin/ranges/launch')
          .set('x-idempotency-key', randomUUID())
          .send({ templateId: launchTpl.id, name: '攻防实例-三号', expiresAt: exp, triggeredBy: 'malicious' })
          .expect(400)
      ).body.message,
    ).toEqual(expect.arrayContaining(['property triggeredBy should not exist']));

    const singleImg = await collectRangeFixtureImage(fx.prisma, fx.adminTx, {
      imageId: 'm-image-123',
      displayName: 'Ubuntu',
      accountUid: '1234567890',
      osType: 'linux',
    });
    const nodeRange = await fx.prisma.rangeInstance.create({
      data: {
        name: 'node-action-range',
        createdBy: 'admin',
        status: 'running',
        resourceSummary: { mode: 'opentofu', hostIds: { 'ecs-1': 'i-instance-123' } },
      },
    });
    const nodeSingle = await fx.prisma.rangeInstance.create({
      data: {
        name: 'node-action-single',
        createdBy: 'admin',
        instanceMode: 'single',
        status: 'running',
        singleInstanceConfig: {
          baseName: 'node-action-single',
          quantityIndex: 1,
          hostKey: 'single-ecs-1',
          hostName: 'single-ecs-1',
          platformImageAssetId: singleImg.id,
          imageId: 'm-image-123',
          imageDisplayName: 'Ubuntu',
          cpu: 2,
          memory: 2,
          systemDiskSize: 40,
        },
        resourceSummary: { mode: 'opentofu', hostIds: { 'single-ecs-1': 'i-instance-single-123' } },
      },
    });

    expect(
      (
        await api()
          .post(`/admin/ranges/${nodeRange.id}/nodes/ecs-1/actions/reboot`)
          .send({ triggeredBy: 'admin' })
          .expect(201)
      ).body.status,
    ).toBe('accepted');
    expect(
      (
        await api()
          .post(`/admin/ranges/${nodeRange.id}/nodes/ecs-1/actions/open-vnc`)
          .send({ triggeredBy: 'admin' })
          .expect(201)
      ).body,
    ).toMatchObject({
      vncUrl: 'wss://vnc.example.test',
      webTerminalUrl: expect.stringContaining('instanceId=i-instance-123'),
    });
    const sVnc = await api()
      .post(`/admin/instances/${nodeSingle.id}/actions/open-vnc`)
      .send({ triggeredBy: 'admin' })
      .expect(201);
    expect(sVnc.body.webTerminalUrl).toContain('instanceId=i-instance-single-123');
    expect(sVnc.body.webTerminalUrl).toContain('isWindows=false');

    const dryRun = await fx.prisma.rangeInstance.create({
      data: {
        name: 'dry-run-range',
        createdBy: 'admin',
        status: 'running',
        resourceSummary: { mode: 'dry-run' },
      },
    });
    expect(
      (await api().post(`/admin/ranges/${dryRun.id}/nodes/ecs-1/actions/reboot`).send({}).expect(409)).body
        .message,
    ).toContain('dry-run 模式创建');
    await api()
      .post(`/admin/instances/${nodeSingle.id}/actions/pack-image`)
      .send({ displayName: { bad: true } })
      .expect(400);

    nextImageId = 'm-packed-image-123';
    const rPack = await api()
      .post(`/admin/ranges/${nodeRange.id}/nodes/ecs-1/actions/pack-image`)
      .send({
        displayName: 'checker-snapshot',
        defaultHostName: 'checker-host',
        defaultPassword: 'DefaultPass123!',
        description: 'note',
      })
      .expect(201);
    expect(rPack.body.platformImageAsset).toMatchObject({
      imageId: 'm-packed-image-123',
      defaultPassword: expect.stringMatching(/^enc:v1:/),
      ownerUserId: 'admin',
      visibility: 'private',
      enabled: false,
    });
    expect(createImageUrls.at(-1)).toContain('PlatformPackedImageArtifactId');

    nextImageId = 'm-image-single-456';
    const sPack = await api()
      .post(`/admin/instances/${nodeSingle.id}/actions/pack-image`)
      .send({
        displayName: 'single-snapshot',
        defaultHostName: 'single-host',
        defaultPassword: 'SinglePass123!',
      })
      .expect(201);
    expect(createImageUrls.at(-1)).toContain('BillingStartAt');

    const ownerSingle = await fx.prisma.rangeInstance.create({
      data: {
        name: 'owner-single',
        createdBy: imageOwner.id,
        ownerUserId: imageOwner.id,
        instanceMode: 'single',
        status: 'running',
        singleInstanceConfig: {
          baseName: 'owner-single',
          quantityIndex: 1,
          hostKey: 'single-ecs-owner',
          hostName: 'single-ecs-owner',
          platformImageAssetId: singleImg.id,
          imageId: 'm-image-123',
          imageDisplayName: 'Ubuntu',
          cpu: 2,
          memory: 2,
          systemDiskSize: 40,
        },
        resourceSummary: { mode: 'opentofu', hostIds: { 'single-ecs-owner': 'i-owner-123' } },
      },
    });
    nextImageId = 'm-image-owner-789';
    expect(
      (
        await api()
          .post(`/admin/instances/${ownerSingle.id}/actions/pack-image`)
          .send({ displayName: 'owner-snapshot', defaultPassword: 'OwnerPass123!' })
          .expect(201)
      ).body.platformImageAsset,
    ).toMatchObject({ imageId: 'm-image-owner-789', ownerUserId: imageOwner.id, visibility: 'private' });

    const ownerRange = await fx.prisma.rangeInstance.create({
      data: {
        name: 'owner-range',
        createdBy: imageOwner.id,
        ownerUserId: imageOwner.id,
        status: 'running',
        resourceSummary: { mode: 'opentofu', hostIds: { 'ecs-owner': 'i-range-owner-123' } },
      },
    });
    nextImageId = 'm-image-range-owner-790';
    expect(
      (
        await api()
          .post(`/admin/ranges/${ownerRange.id}/nodes/ecs-owner/actions/pack-image`)
          .send({ displayName: 'range-owner-snapshot', defaultPassword: 'RangeOwnerPass123!' })
          .expect(201)
      ).body.platformImageAsset,
    ).toMatchObject({
      imageId: 'm-image-range-owner-790',
      ownerUserId: imageOwner.id,
      visibility: 'private',
    });

    expect(await fx.prisma.billingLedgerResource.findMany()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          cloudResourceId: 'm-image-single-456',
          cloudResourceType: 'image',
          platformImageAssetId: sPack.body.platformImageAsset.id,
        }),
        expect.objectContaining({
          cloudResourceId: 'm-image-owner-789',
          ownerUserId: imageOwner.id,
          billingScope: 'user',
          rangeInstanceId: ownerSingle.id,
        }),
        expect.objectContaining({
          cloudResourceId: 'm-image-range-owner-790',
          ownerUserId: imageOwner.id,
          billingScope: 'user',
          rangeInstanceId: ownerRange.id,
        }),
      ]),
    );
  });
});
