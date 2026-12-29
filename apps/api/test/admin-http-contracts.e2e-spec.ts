import { compileTemplateTopology, type ScenarioGraphDraft } from '@aliyun-cyber-range/scenario-runtime/compiled';
import request from 'supertest';

import * as workspaceScope from '../src/auth/cloud-workspace-scope';
import { getRangeTemplateByIdQuery } from '../src/database/admin-queries';
import { collectRangeFixtureImage, createRangeApiFixture, futureExpiration, rangeTemplatePayload } from './support/range-api-fixture';

describe('Admin HTTP validation, health, DNS, and duplicate-graph contracts', () => {
  let fixture: Awaited<ReturnType<typeof createRangeApiFixture>>;
  let image: Awaited<ReturnType<typeof collectRangeFixtureImage>>;

  beforeAll(async () => {
    jest.spyOn(workspaceScope, 'requireCurrentCloudWorkspaceId').mockReturnValue('legacy-unbound');
    fixture = await createRangeApiFixture();
    image = await collectRangeFixtureImage(fixture.prisma, fixture.adminTx);
    await fixture.adminTx.upsertImageSnapshots({
      provider: 'alibaba_cloud',
      accountUid: null,
      regionId: 'cn-hangzhou',
      scope: 'custom',
      snapshots: [{
        imageId: image.imageId,
        sourceImageName: image.displayName,
        status: 'Available',
        isAvailable: true,
        osType: 'windows',
        platform: 'Windows Server 2019',
        lastSyncedAt: new Date(),
      }],
    });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await fixture.app.close();
  });

  const post = (path: string, body: object) =>
    request(fixture.app.getHttpServer()).post(path).set('authorization', `Bearer ${fixture.adminToken}`).send(body);

  function rangeAction(id: string, action: string) {
    return request(fixture.app.getHttpServer())
      .post(`/admin/ranges/${id}/${action}`)
      .set('x-idempotency-key', `${id}-${action}`)
      .set('authorization', `Bearer ${fixture.adminToken}`)
      .send({});
  }

  async function createProvisioningFixture(name = 'Fixture Template') {
    const template = await post('/admin/scenarios', rangeTemplatePayload(image, name)).expect(201);
    await post(`/admin/scenarios/${template.body.id}/share`, { expectedRevision: template.body.revision }).expect(200);
    const instance = await post('/admin/ranges', {
      name: `${name} Range`,
      templateId: template.body.id,
      expiresAt: futureExpiration(),
    }).expect(201);
    return instance.body.id as string;
  }

  it('returns service health metadata', async () => {
    await request(fixture.app.getHttpServer()).get('/health').expect(200).expect({ status: 'ok', service: 'api' });
  });

  it('rejects client-controlled metadata, missing topology fields, unknown zones, and mismatched compilation', async () => {
    for (const field of ['slug', 'cloudProvider', 'modulePathOrRef']) {
      const response = await post('/admin/scenarios', { ...rangeTemplatePayload(image, 'Managed'), [field]: 'client-value' }).expect(400);
      expect(response.body.message).toEqual(expect.arrayContaining([`property ${field} should not exist`]));
    }

    const { topologySpec: _missing, ...noSpec } = rangeTemplatePayload(image, 'Missing topology');
    await post('/admin/scenarios', noSpec).expect(400);

    const noCidr = rangeTemplatePayload(image, 'Missing CIDR');
    delete (noCidr.topologySpec as any).vpcCidr;
    expect(String((await post('/admin/scenarios', noCidr).expect(400)).body.message)).toContain('vpcCidr');

    const badZone = rangeTemplatePayload(image, 'Unknown zone');
    (badZone.topologySpec.hosts as Array<{ zoneKey: string }>)[0]!.zoneKey = 'missing-zone';
    expect((await post('/admin/scenarios', badZone).expect(400)).body.message).toContain('unknown network zone');

    const mismatch = rangeTemplatePayload(image, 'Mismatched compilation');
    (mismatch.compiledSpec.topology as { publicEntryHostKey: string }).publicEntryHostKey = 'wrong-host';
    expect((await post('/admin/scenarios', mismatch).expect(400)).body.message).toContain('compiledSpec does not match topologyGraph');
  });

  it('enforces range lifecycle transition conflicts (destroy draft, double create, retry running)', async () => {
    const id = await createProvisioningFixture('Lifecycle Guard');
    await rangeAction(id, 'destroy').expect(409);

    const job = await rangeAction(id, 'create').expect(201);
    await fixture.worker.process(job.body.id);
    expect((await fixture.prisma.rangeInstance.findUnique({ where: { id } }))!.status).toBe('running');
    await rangeAction(id, 'create').expect(409);
    await rangeAction(id, 'retry').expect(409);
  });

  it('rejects injected duplicate graph node IDs through HTTP save without mutating persisted state', async () => {
    const { name: _name, ...payload } = rangeTemplatePayload(image, 'Duplicate save', '10.0.0.0/16');
    const created = await post('/admin/scenarios', { name: 'Duplicate save', ...payload }).expect(201);
    const savedBefore = await getRangeTemplateByIdQuery(fixture.prisma, created.body.id);
    const save = jest.spyOn(fixture.adminTx, 'saveRangeTemplateTopology');
    (payload.topologyGraph as any).nodes.push(structuredClone((payload.topologyGraph as any).nodes[1]!));
    const response = await post(`/admin/scenarios/${created.body.id}/validate-and-save`, {
      ...payload,
      expectedRevision: created.body.revision,
    }).expect(400);
    expect(response.body.message).toContain('节点 ID 无效或重复：switch-dmz');
    expect(save).not.toHaveBeenCalled();
    expect(await getRangeTemplateByIdQuery(fixture.prisma, created.body.id)).toEqual(savedBefore);
  });

  it('validates dual-NIC DNS create/save/launch and rejects foreign NICs or unknown nested DNS fields', async () => {
    const dns = { servers: ['10.1.0.10', '10.1.0.11'], nicIds: ['nic-secondary'], domain: 'lab.example' };
    function dnsPayload(name: string) {
      const graph = rangeTemplatePayload(image, name, '10.0.0.0/16').topologyGraph as ScenarioGraphDraft;
      graph.nodes.push({ id: 'switch-internal', kind: 'switch', label: 'Internal', zoneKey: 'internal', cidr: '10.0.20.0/24', purpose: 'internal', aclRules: [], nat: { snatEnabled: false, dnatMappings: [] } });
      const host = graph.nodes.find((node) => node.kind === 'ecs') as any;
      host.dns = dns;
      host.hostName = 'windows-member';
      host.nics.push({ id: 'nic-secondary', switchId: 'switch-internal', privateIp: '10.0.20.10', secondaryIps: [], securityGroupRules: [] });
      graph.edges.push(
        { id: 'router-internal', fromNodeId: 'router-main', toNodeId: 'switch-internal', relationType: 'manual' },
        { id: 'internal-host', fromNodeId: 'switch-internal', toNodeId: host.id, relationType: 'manual' },
      );
      return { name, ...compileTemplateTopology(graph, { name, slug: 'fixture', version: 'v1', cloudProvider: 'alibaba_cloud', iacType: 'opentofu', modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range' }) } as any;
    }

    const body = dnsPayload('Windows dual NIC DNS');
    const created = await post('/admin/scenarios', body).expect(201);
    expect(created.body.topologySpec.hosts[0]).toMatchObject({ privateIp: '10.0.10.10', hostName: 'windows-member', dns });
    const { name: _name, ...topology } = body;
    const saved = await post(`/admin/scenarios/${created.body.id}/validate-and-save`, { ...topology, expectedRevision: created.body.revision }).expect(200);
    expect(saved.body.topologySpec.hosts[0].dns).toEqual(dns);

    const launched = await request(fixture.app.getHttpServer())
      .post('/admin/ranges/launch')
      .set('authorization', `Bearer ${fixture.adminToken}`)
      .set('x-idempotency-key', 'dns-contract-launch')
      .send({ templateId: created.body.id, name: 'DNS launch contract', expiresAt: futureExpiration() })
      .expect(201);
    const instance: any = await fixture.prisma.rangeInstance.findUnique({ where: { id: launched.body.id } });
    expect((instance!.runtimeTopologyGraph!.nodes as any[]).find((node) => node.kind === 'ecs').dns).toEqual(dns);

    const foreign = dnsPayload('Foreign NIC');
    (foreign.topologyGraph.nodes.find((node: any) => node.kind === 'ecs') as any).dns = { ...dns, nicIds: ['another-host-nic'] };
    expect(String((await post('/admin/scenarios', foreign).expect(400)).body.message)).toContain('nicIds');

    const extraField = dnsPayload('Unknown DNS property');
    (extraField.topologySpec.hosts[0] as any).dns = { ...dns, provider: 'tencent_cloud' };
    expect(String((await post('/admin/scenarios', extraField).expect(400)).body.message)).toContain('property provider should not exist');
  });
});
