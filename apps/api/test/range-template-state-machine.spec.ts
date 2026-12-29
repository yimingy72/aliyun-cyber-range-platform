import { ConflictException, ForbiddenException } from '@nestjs/common';
import { compileTemplateTopology } from '@aliyun-cyber-range/scenario-runtime';
import type { RangeTemplateTopologySpec } from '../src/admin/admin-record.types';
import { RangeTemplatesService } from '../src/admin/range-templates.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { completeTemplatePayload } from './support/complete-template-payload';
import { createPrismaStub } from './support/prisma-stub';

const owner = { id: 'owner-1', role: 'user' as const };
const topologySpec: RangeTemplateTopologySpec = {
  vpcCidr: '10.90.0.0/16',
  networkZones: [{ key: 'zone-1', name: 'Zone 1', purpose: 'business', cidr: '10.90.1.0/24', isPublicEntry: true }],
  hosts: [{ key: 'ecs-1', name: 'ECS 1', zoneKey: 'zone-1', role: 'entry', privateIp: '10.90.1.10', exposePublic: true }],
  publicEntry: { hostKey: 'ecs-1', protocols: [{ protocol: 'ssh', port: 22 }] },
};
const topologyPayload = completeTemplatePayload(topologySpec);

async function seedImageAsset(prisma: any, overrides: Record<string, unknown> = {}) {
  const snap = await prisma.cloudImageSnapshot.create({
    data: { provider: 'alibaba_cloud', accountUid: null, regionId: 'cn-hangzhou', scope: 'custom', imageId: 'image-1', sourceImageName: 'Img', status: 'Available', isAvailable: true, lastSyncedAt: new Date() },
  });
  return prisma.platformImageAsset.create({
    data: { id: 'asset-1', sourceSnapshotId: snap.id, provider: 'alibaba_cloud', regionId: 'cn-hangzhou', imageId: 'image-1', displayName: 'Img', visibility: 'private', enabled: true, ownerUserId: owner.id, ...overrides },
  });
}

describe('RangeTemplatesService state machine', () => {
  it('injects configured default region/zone on create and rejects when placement defaults are unconfigured', async () => {
    const { prisma, adminTx } = createPrismaStub();
    await seedImageAsset(prisma);
    const sysOk = { getExecutionAccountContext: jest.fn().mockResolvedValue({ provider: 'alibaba_cloud', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h' }) };
    const spy = jest.spyOn(adminTx, 'createRangeTemplate');
    const created = await new RangeTemplatesService(prisma, sysOk as any, adminTx).create({ name: '后端注入地域', ...topologyPayload }, owner);
    expect(sysOk.getExecutionAccountContext).toHaveBeenCalledWith({ regionId: 'cn-hangzhou' });
    expect((spy.mock.calls[0]![0] as any).scenarioTemplateSpec.topology).toMatchObject({ defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h' });
    expect((spy.mock.calls[0]![0] as any).compiledProvisionSpec.topology).toMatchObject({ defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h' });
    expect(created).not.toHaveProperty('version');

    const sysEmpty = { getExecutionAccountContext: jest.fn().mockResolvedValue({ provider: 'alibaba_cloud', defaultRegion: '', defaultZoneId: '' }) };
    await expect(new RangeTemplatesService(prisma, sysEmpty as any, adminTx).create({ name: '缺少基础配置', ...topologyPayload }, owner)).rejects.toThrow('无法核实所选镜像的部署区域和可用区');
  });

  it('creates unique slugs for same-name templates, strips internal version fields across list/detail/clone, normalizes identity on save, and handles 409 conflicts', async () => {
    const { prisma, adminTx } = createPrismaStub();
    await seedImageAsset(prisma);
    const service = new RangeTemplatesService(prisma, undefined, adminTx);
    const first = await service.create({ name: '同名拓扑', description: '完整拓扑', ...topologyPayload }, owner);
    const second = await service.create({ name: '同名拓扑', description: '完整拓扑', ...topologyPayload }, owner);
    expect(first.slug).not.toBe(second.slug);
    for (const view of [first, (await service.list(owner, 'mine'))[0], await service.getById(first.id, owner), await service.clone(first.id, owner)]) {
      expect(view).toMatchObject({ status: 'private', canManage: true });
      expect(view).not.toHaveProperty('version');
      expect(view).not.toHaveProperty('currentDraftVersion');
      expect(view).not.toHaveProperty('currentDraftVersionId');
      expect(view).not.toHaveProperty('currentPublishedVersionId');
    }

    const updatedPayload = completeTemplatePayload({
      ...topologySpec,
      hosts: [{ ...topologySpec.hosts[0], name: 'ECS 1 Updated' }],
    });
    const saved = await service.validateAndSave(first.id, {
      ...updatedPayload,
      scenarioTemplateSpec: { ...updatedPayload.scenarioTemplateSpec, metadata: { name: 'Spoof', slug: 'spoof', version: 'v999' } },
      compiledProvisionSpec: { ...updatedPayload.compiledProvisionSpec, identity: { templateSlug: 'spoof', templateVersion: 'v999' } },
      expectedRevision: first.revision,
    }, owner);
    expect(saved.revision).toBe(first.revision + 1);
    expect((saved.scenarioTemplateSpec as any).metadata).toMatchObject({ name: first.name, slug: first.slug, version: 'v1', cloudProvider: 'alibaba_cloud', iacType: 'opentofu' });
    expect((saved.compiledProvisionSpec as any).identity).toMatchObject({ templateSlug: first.slug, templateVersion: 'v1' });
    await expect(service.validateAndSave(first.id, { ...topologyPayload, expectedRevision: 0 }, owner)).rejects.toBeInstanceOf(ConflictException);
  });

  it('enforces image visibility on publish, supports revision-checked metadata/unshare, and rejects stale repeated transitions', async () => {
    const { prisma, adminTx } = createPrismaStub();
    await seedImageAsset(prisma, { visibility: 'private' });
    const service = new RangeTemplatesService(prisma, undefined, adminTx);
    const created = await service.create({ name: 'Template 1', ...topologyPayload }, owner);
    await expect(service.publishToPlatform(created.id, created.revision, owner)).rejects.toBeInstanceOf(ForbiddenException);

    await prisma.platformImageAsset.update({ where: { id: 'asset-1' }, data: { visibility: 'platform' } });
    const published = await service.publishToPlatform(created.id, created.revision, owner);
    expect(published).toMatchObject({ status: 'published', canManage: true });
    await expect(adminTx.publishRangeTemplateToPlatform(created.id, created.revision)).rejects.toThrow();

    const renamed = await service.updateMetadata(created.id, { name: 'Renamed', description: 'Updated', expectedRevision: published.revision }, owner);
    expect(renamed).toMatchObject({ status: 'published', name: 'Renamed' });

    const returned = await service.returnToPrivate(created.id, renamed.revision, owner);
    expect(returned).toMatchObject({ status: 'private', revision: renamed.revision + 1 });
    await expect(adminTx.unshareRangeTemplate(created.id, renamed.revision)).rejects.toThrow();
  });

  it('validates, saves, and publishes OpenStack custom-CIDR hybrid templates with strict front/back compiler parity', async () => {
    const { prisma, adminTx } = createPrismaStub();
    const osImageId = '660e8400-e29b-41d4-a716-446655440020';
    const ws = { cloudWorkspaceId: 'ws-os-1', provider: 'openstack' as const, accountUid: 'os-project-1', isReadOnly: false, actorUserId: owner.id };
    const graph = {
      schemaVersion: '2.0.0',
      nodes: [
        { id: 'router-1', kind: 'router' as const, label: '核心路由器', routeRole: 'vpc', egressType: 'none', bindEip: false },
        { id: 'sw-1', kind: 'switch' as const, label: '教学子网', zoneKey: 'teach', cidr: '10.88.1.0/24', purpose: 'dmz' },
        { id: 'sw-2', kind: 'switch' as const, label: '靶机子网', zoneKey: 'lab', cidr: '172.22.5.0/24', purpose: 'business-zone' },
        {
          id: 'vm-1', kind: 'ecs' as const, label: '跳板机 VM', zoneKey: 'teach', role: 'entry', privateIp: '10.88.1.10', exposePublic: false,
          image: 'OpenStack Ubuntu 24.04', platformImageAssetId: 'os-img-asset-1', imageId: osImageId,
          dnatMappings: [], networkInterfaces: [], portGroups: [], initScript: '',
          imageStrategy: { mode: 'fixed' as const, imageId: osImageId }, instanceTypeStrategy: { mode: 'auto' as const },
          nics: [{ id: 'nic-1', switchId: 'sw-1', zoneKey: 'teach', privateIp: '10.88.1.10', secondaryIps: [], securityGroupRules: [] }],
        },
        { id: 'ctr-1', kind: 'container' as const, label: 'Web 容器', image: 'registry.local/dvwa:latest', zoneKey: 'lab', switchId: 'sw-2', fixedIp: '172.22.5.20' },
      ],
      edges: [
        { id: 'e-1', fromNodeId: 'router-1', toNodeId: 'sw-1', relationType: 'manual' as const },
        { id: 'e-2', fromNodeId: 'router-1', toNodeId: 'sw-2', relationType: 'manual' as const },
        { id: 'e-3', fromNodeId: 'sw-1', toNodeId: 'vm-1', relationType: 'manual' as const },
        { id: 'e-4', fromNodeId: 'sw-2', toNodeId: 'ctr-1', relationType: 'manual' as const },
      ],
    };
    const compiled = compileTemplateTopology(graph, {
      name: 'OpenStack 自定义网段混合靶场', slug: 'os-custom-hybrid', version: 'v1', cloudProvider: 'openstack', iacType: 'opentofu',
      modulePathOrRef: 'infra/opentofu/modules/openstack-enterprise-range',
    });
    const sysCfg = { getExecutionAccountContext: jest.fn(async () => ({ provider: 'openstack', defaultRegion: 'RegionOne', defaultZoneId: 'nova' })) };
    const service = new RangeTemplatesService(prisma, sysCfg as never, adminTx);

    await runInCloudWorkspace(ws, async () => {
      const snap = await prisma.cloudImageSnapshot.create({
        data: { provider: 'openstack', accountUid: 'os-project-1', accountScopeKey: 'os-project-1', regionId: 'RegionOne', scope: 'public', imageId: osImageId, sourceImageName: 'Ubuntu', status: 'Available', isAvailable: true, lastSyncedAt: new Date() },
      });
      await prisma.platformImageAsset.create({
        data: { id: 'os-img-asset-1', sourceSnapshotId: snap.id, provider: 'openstack', accountUid: 'os-project-1', accountScopeKey: 'os-project-1', sourceScope: 'public', regionId: 'RegionOne', imageId: osImageId, displayName: 'OpenStack Ubuntu 24.04', visibility: 'platform', enabled: true, ownerUserId: owner.id },
      });
      const created = await adminTx.createRangeTemplate({
        name: 'OpenStack 自定义网段混合靶场', createdBy: owner.id, ownerUserId: owner.id, slug: 'os-custom-hybrid', version: 'v1',
        cloudProvider: 'openstack', iacType: 'opentofu', modulePathOrRef: 'infra/opentofu/modules/openstack-enterprise-range',
        topologySpec: compiled.topologySpec as never, topologyGraph: compiled.topologyGraph as never,
        scenarioTemplateSpec: compiled.scenarioTemplateSpec as never, compiledProvisionSpec: compiled.compiledProvisionSpec as never,
        compiledSpec: compiled.compiledSpec as never, variableSchema: {}, outputSchema: {}, visibility: 'private',
      });
      const saved = await service.validateAndSave(created.id, {
        expectedRevision: created.revision, topologySpec: compiled.topologySpec as never, topologyGraph: compiled.topologyGraph as never,
        scenarioTemplateSpec: compiled.scenarioTemplateSpec as never, compiledProvisionSpec: compiled.compiledProvisionSpec as never, compiledSpec: compiled.compiledSpec as never,
      }, owner);
      expect(saved.topologySpec?.vpcCidr).toBe('10.88.0.0/16');
      expect((await service.publishToPlatform(created.id, saved.revision, owner)).status).toBe('published');
    });
  });
});
