import { randomUUID } from 'node:crypto';
import { TemplateRevisionConflictError } from '../src/admin/admin-record.types';
import { AdminTransactionsService } from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';

(process.env.DATABASE_URL ? describe : describe.skip)('Prisma range template state transactions', () => {
  let prisma: PrismaService,
    adminTx: AdminTransactionsService,
    templateId: string | null = null;
  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    adminTx = new AdminTransactionsService(prisma);
  });
  afterEach(async () => {
    if (templateId) {
      await prisma.rangeTemplate.deleteMany({ where: { id: templateId } });
      templateId = null;
    }
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('serializes publish, save, and return-to-private by revision without partial state', async () => {
    const suffix = randomUUID();
    const topologySpec = {
      vpcCidr: '10.210.0.0/16',
      networkZones: [
        { key: 'dmz', name: 'DMZ', purpose: 'public-entry', cidr: '10.210.10.0/24', isPublicEntry: true },
      ],
      hosts: [
        {
          key: 'entry',
          name: 'Entry',
          zoneKey: 'dmz',
          role: 'entry',
          privateIp: '10.210.10.10',
          exposePublic: true,
        },
      ],
      publicEntry: { hostKey: 'entry', protocols: [{ protocol: 'ssh', port: 22 }] },
    };
    const init = {
      topologySpec,
      topologyGraph: {
        schemaVersion: '2.0.0',
        nodes: [{ id: 'entry', kind: 'ecs', label: 'Entry' }],
        edges: [],
      },
      scenarioTemplateSpec: { topology: { vpcCidr: topologySpec.vpcCidr, entryHostKey: 'entry' } },
      compiledProvisionSpec: { topology: { vpcCidr: topologySpec.vpcCidr, entryHostKey: 'entry' } },
      compiledSpec: {
        schemaVersion: '1.0.0',
        resources: [],
        topology: {
          vpcCidr: topologySpec.vpcCidr,
          publicEntryHostKey: 'entry',
          networkZoneKeys: ['dmz'],
          hostKeys: ['entry'],
        },
      },
    };
    const created = await adminTx.createRangeTemplate({
      name: `tx-tpl-${suffix}`,
      slug: `tx-tpl-${suffix}`,
      version: 'v1',
      modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
      ...init,
      variableSchema: {},
      outputSchema: {},
      visibility: 'private',
    });
    templateId = created.id;

    const pubs = await Promise.allSettled([
      adminTx.publishRangeTemplateToPlatform(created.id, created.revision),
      adminTx.publishRangeTemplateToPlatform(created.id, created.revision),
    ]);
    const okPub = pubs.filter((r) => r.status === 'fulfilled') as Array<
      PromiseFulfilledResult<Awaited<ReturnType<typeof adminTx.publishRangeTemplateToPlatform>>>
    >;
    const badPub = pubs.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect([okPub.length, badPub.length]).toEqual([1, 1]);
    expect(badPub[0].reason).toBeInstanceOf(TemplateRevisionConflictError);
    const pub = okPub[0].value,
      snap1 = pub.currentPublishedVersionId;
    expect(pub).toMatchObject({ visibility: 'platform', revision: 2 });
    expect(
      (await adminTx.publishRangeTemplateToPlatform(created.id, pub.revision)).currentPublishedVersionId,
    ).toBe(snap1);

    const saved = await adminTx.saveRangeTemplateTopology(created.id, {
      ...init,
      topologyGraph: { ...init.topologyGraph, nodes: [{ id: 'entry', kind: 'ecs', label: 'Changed' }] },
      expectedRevision: pub.revision,
    });
    expect(saved).toMatchObject({ visibility: 'private', revision: 3, currentPublishedVersionId: null });
    expect((await prisma.rangeTemplateVersion.findUnique({ where: { id: snap1! } }))?.status).toBe(
      'archived',
    );
    await expect(adminTx.publishRangeTemplateToPlatform(created.id, pub.revision)).rejects.toBeInstanceOf(
      TemplateRevisionConflictError,
    );

    const repub = await adminTx.publishRangeTemplateToPlatform(created.id, saved.revision);
    expect(repub).toMatchObject({ visibility: 'platform', revision: 4 });
    expect(repub.currentPublishedVersionId).not.toBe(snap1);

    const rets = await Promise.allSettled([
      adminTx.unshareRangeTemplate(created.id, repub.revision),
      adminTx.unshareRangeTemplate(created.id, repub.revision),
    ]);
    const okRet = rets.filter((r) => r.status === 'fulfilled') as Array<
      PromiseFulfilledResult<Awaited<ReturnType<typeof adminTx.unshareRangeTemplate>>>
    >;
    expect(okRet).toHaveLength(1);
    expect((rets.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(
      TemplateRevisionConflictError,
    );
    expect(okRet[0].value).toMatchObject({ visibility: 'private', revision: 5 });
    expect((await adminTx.unshareRangeTemplate(created.id, okRet[0].value.revision)).revision).toBe(5);
    const versions = await prisma.rangeTemplateVersion.findMany({ where: { templateId: created.id } });
    expect(versions.filter((v) => v.status === 'published')).toHaveLength(1);
    expect(versions.filter((v) => v.status === 'draft')).toHaveLength(1);
  });
});
