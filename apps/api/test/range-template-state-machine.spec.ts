import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  INestApplication,
  Post,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import {
  compileTemplateTopology,
  type ScenarioGraphDraft,
} from '@aliyun-cyber-range/scenario-runtime/compiled';
import type {
  RangeTemplateCompiledSpec,
  RangeTemplateRecord,
  RangeTemplateTopologySpec,
  RangeTemplateVersionRecord,
} from '../src/admin/admin-record.types';
import { validateRangeInstanceDraftPayload } from '../src/admin/range-instance-draft.validation';
import { RangeTemplatesService } from '../src/admin/range-templates.service';
import { preserveOmittedHostPasswords } from '../src/admin/topology-secret-preservation';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { configureApp } from '../src/bootstrap/configure-app';
import * as adminQueries from '../src/database/admin-queries';
import type { PrismaService } from '../src/database/prisma.service';
import { completeTemplatePayload } from './support/complete-template-payload';
import { createPrismaStub } from './support/prisma-stub';

const owner = { id: 'owner-1', role: 'user' as const };
const topologySpec: RangeTemplateTopologySpec = {
  vpcCidr: '10.90.0.0/16',
  networkZones: [
    { key: 'zone-1', name: 'Zone 1', purpose: 'business', cidr: '10.90.1.0/24', isPublicEntry: true },
  ],
  hosts: [
    {
      key: 'ecs-1',
      name: 'ECS 1',
      zoneKey: 'zone-1',
      role: 'entry',
      privateIp: '10.90.1.10',
      exposePublic: true,
    },
  ],
  publicEntry: { hostKey: 'ecs-1', protocols: [{ protocol: 'ssh', port: 22 }] },
};
const topologyPayload = completeTemplatePayload(topologySpec);

async function seedImageAsset(prisma: any, overrides: Record<string, unknown> = {}) {
  const snap = await prisma.cloudImageSnapshot.create({
    data: {
      provider: 'alibaba_cloud',
      accountUid: null,
      regionId: 'cn-hangzhou',
      scope: 'custom',
      imageId: 'image-1',
      sourceImageName: 'Img',
      status: 'Available',
      isAvailable: true,
      lastSyncedAt: new Date(),
    },
  });
  return prisma.platformImageAsset.create({
    data: {
      id: 'asset-1',
      sourceSnapshotId: snap.id,
      provider: 'alibaba_cloud',
      regionId: 'cn-hangzhou',
      imageId: 'image-1',
      displayName: 'Img',
      visibility: 'private',
      enabled: true,
      ownerUserId: owner.id,
      ...overrides,
    },
  });
}

const draftTopologySpec: RangeTemplateTopologySpec = {
  vpcCidr: '10.70.0.0/16',
  networkZones: [
    { key: 'dmz', name: 'DMZ', purpose: 'public-entry', cidr: '10.70.10.0/24', isPublicEntry: true },
    { key: 'office', name: 'Office', purpose: 'user-workstations', cidr: '10.70.20.0/24' },
  ],
  hosts: [
    {
      key: 'dmz-entry',
      name: 'DMZ Entry',
      zoneKey: 'dmz',
      role: 'entry',
      privateIp: '10.70.10.10',
      exposePublic: true,
    },
    {
      key: 'office-client',
      name: 'Office Client',
      zoneKey: 'office',
      role: 'workstation',
      privateIp: '10.70.20.10',
    },
  ],
  publicEntry: { hostKey: 'dmz-entry', protocols: [{ protocol: 'ssh', port: 22 }] },
};

function createDraftVersion(overrides: Partial<RangeTemplateVersionRecord> = {}): RangeTemplateVersionRecord {
  const ts = structuredClone(draftTopologySpec);
  return {
    id: 'draft-1',
    templateId: 'template-1',
    version: 'v1',
    status: 'draft',
    modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
    topologySpec: ts,
    topologyGraph: null,
    scenarioTemplateSpec: null,
    compiledProvisionSpec: null,
    compiledSpec: {
      schemaVersion: '1.0.0',
      resources: [
        ...ts.networkZones.map((z) => ({
          id: `switch-${z.key}`,
          type: 'switch' as const,
          provider: 'alibaba_cloud' as const,
          config: { label: z.name, zoneKey: z.key, cidr: z.cidr, purpose: z.purpose },
        })),
        ...ts.hosts.map((h) => ({
          id: h.key,
          type: 'host' as const,
          provider: 'alibaba_cloud' as const,
          config: {
            label: h.name,
            zoneKey: h.zoneKey,
            role: h.role,
            privateIp: h.privateIp,
            exposePublic: Boolean(h.exposePublic),
          },
        })),
      ],
      topology: {
        vpcCidr: ts.vpcCidr,
        publicEntryHostKey: 'dmz-entry',
        networkZoneKeys: ['dmz', 'office'],
        hostKeys: ['dmz-entry', 'office-client'],
      },
    },
    variableSchema: {},
    outputSchema: {},
    defaultNetworkPolicy: null,
    createdAt: new Date('2026-06-25T00:00:00Z'),
    updatedAt: new Date('2026-06-25T00:00:00Z'),
    ...overrides,
  };
}

function createTemplateRecord(overrides: Partial<RangeTemplateRecord> = {}): RangeTemplateRecord {
  return {
    id: 'template-1',
    name: 'Enterprise Template',
    createdBy: 'admin',
    ownerUserId: null,
    description: null,
    slug: 'enterprise-template',
    version: 'v1',
    cloudProvider: 'alibaba_cloud',
    iacType: 'opentofu',
    modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
    topologySpec: null,
    topologyGraph: null,
    scenarioTemplateSpec: null,
    compiledProvisionSpec: null,
    compiledSpec: null,
    variableSchema: {},
    outputSchema: {},
    defaultNetworkPolicy: null,
    visibility: 'private',
    revision: 1,
    currentDraftVersionId: 'draft-1',
    currentPublishedVersionId: null,
    currentDraftVersion: createDraftVersion(),
    currentPublishedVersion: null,
    versions: [],
    createdAt: new Date('2026-06-25T00:00:00Z'),
    updatedAt: new Date('2026-06-25T00:00:00Z'),
    ...overrides,
  };
}

function createMockHarness(template: RangeTemplateRecord) {
  const prisma = {
    platformImageAsset: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 'asset-1'
          ? {
              id: 'asset-1',
              provider: template.cloudProvider,
              accountUid: null,
              enabled: true,
              visibility: 'platform',
              regionId: template.cloudProvider === 'tencent_cloud' ? 'ap-guangzhou' : 'cn-hangzhou',
              imageId: 'image-1',
              sourceSnapshotId: null,
              tags: [],
            }
          : null,
      ),
    },
    platformUser: { findMany: jest.fn(async () => []) },
    rangeTemplate: { findUnique: jest.fn(async () => template), create: jest.fn(async () => template) },
  };
  const adminTx = {
    createRangeTemplate: jest.fn(async () => template),
    saveRangeTemplateTopology: jest.fn<Promise<RangeTemplateRecord>, any[]>(async () => template),
    updateRangeTemplateMetadata: jest.fn(async () => template),
    publishRangeTemplateToPlatform: jest.fn(async () => ({
      ...template,
      visibility: 'platform',
      revision: template.revision + 1,
      currentPublishedVersionId: template.currentDraftVersionId,
    })),
    unshareRangeTemplate: jest.fn(async () => ({
      ...template,
      visibility: 'private',
      revision: template.revision + 1,
      currentPublishedVersionId: null,
    })),
  };
  return { adminTx, service: new RangeTemplatesService(prisma as any, undefined, adminTx as any) };
}

describe('RangeTemplatesService state machine, publish precheck & secret preservation', () => {
  it('injects placement defaults, creates unique slugs without version fields, enforces image visibility & revisions, and supports OpenStack hybrid compile parity', async () => {
    const { prisma, adminTx } = createPrismaStub();
    await seedImageAsset(prisma);
    const sysOk = {
      getExecutionAccountContext: jest
        .fn()
        .mockResolvedValue({
          provider: 'alibaba_cloud',
          defaultRegion: 'cn-hangzhou',
          defaultZoneId: 'cn-hangzhou-h',
        }),
    };
    const createSpy = jest.spyOn(adminTx, 'createRangeTemplate');
    const created = await new RangeTemplatesService(prisma, sysOk as any, adminTx).create(
      { name: '同名拓扑', ...topologyPayload },
      owner,
    );
    expect(sysOk.getExecutionAccountContext).toHaveBeenCalledWith({ regionId: 'cn-hangzhou' });
    expect((createSpy.mock.calls[0]![0] as any).compiledProvisionSpec.topology).toMatchObject({
      defaultRegion: 'cn-hangzhou',
      defaultZoneId: 'cn-hangzhou-h',
    });
    await expect(
      new RangeTemplatesService(
        prisma,
        {
          getExecutionAccountContext: jest
            .fn()
            .mockResolvedValue({ provider: 'alibaba_cloud', defaultRegion: '', defaultZoneId: '' }),
        } as any,
        adminTx,
      ).create({ name: '缺配置', ...topologyPayload }, owner),
    ).rejects.toThrow('无法核实所选镜像的部署区域和可用区');

    const service = new RangeTemplatesService(prisma, undefined, adminTx);
    const second = await service.create({ name: '同名拓扑', ...topologyPayload }, owner);
    expect(created.slug).not.toBe(second.slug);
    for (const view of [
      created,
      (await service.list(owner, 'mine'))[0],
      await service.getById(created.id, owner),
      await service.clone(created.id, owner),
    ]) {
      expect(view).toMatchObject({ status: 'private', canManage: true });
      for (const hidden of [
        'version',
        'currentDraftVersion',
        'currentDraftVersionId',
        'currentPublishedVersionId',
      ])
        expect(view).not.toHaveProperty(hidden);
    }

    const updatedPayload = completeTemplatePayload({
      ...topologySpec,
      hosts: [{ ...topologySpec.hosts[0], name: 'ECS 1 Updated' }],
    });
    const saved = await service.validateAndSave(
      created.id,
      {
        ...updatedPayload,
        scenarioTemplateSpec: {
          ...updatedPayload.scenarioTemplateSpec,
          metadata: { name: 'Spoof', slug: 'spoof', version: 'v999' },
        },
        compiledProvisionSpec: {
          ...updatedPayload.compiledProvisionSpec,
          identity: { templateSlug: 'spoof', templateVersion: 'v999' },
        },
        expectedRevision: created.revision,
      },
      owner,
    );
    expect(saved.revision).toBe(created.revision + 1);
    expect((saved.compiledProvisionSpec as any).identity).toMatchObject({
      templateSlug: created.slug,
      templateVersion: 'v1',
    });
    await expect(
      service.validateAndSave(created.id, { ...topologyPayload, expectedRevision: 0 }, owner),
    ).rejects.toBeInstanceOf(ConflictException);

    // Visibility gate, publish, metadata edit, returnToPrivate, stale transition rejection
    await expect(service.publishToPlatform(created.id, saved.revision, owner)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await prisma.platformImageAsset.update({ where: { id: 'asset-1' }, data: { visibility: 'platform' } });
    const published = await service.publishToPlatform(created.id, saved.revision, owner);
    expect(published).toMatchObject({ status: 'published', canManage: true });
    await expect(adminTx.publishRangeTemplateToPlatform(created.id, saved.revision)).rejects.toThrow();
    const renamed = await service.updateMetadata(
      created.id,
      { name: 'Renamed', description: 'Updated', expectedRevision: published.revision },
      owner,
    );
    expect(renamed).toMatchObject({ status: 'published', name: 'Renamed' });
    const returned = await service.returnToPrivate(created.id, renamed.revision, owner);
    expect(returned).toMatchObject({ status: 'private', revision: renamed.revision + 1 });
    await expect(adminTx.unshareRangeTemplate(created.id, renamed.revision)).rejects.toThrow();

    // OpenStack custom-CIDR hybrid compile parity
    const osImageId = '660e8400-e29b-41d4-a716-446655440020';
    const ws = {
      cloudWorkspaceId: 'ws-os-1',
      provider: 'openstack' as const,
      accountUid: 'os-project-1',
      isReadOnly: false,
      actorUserId: owner.id,
    };
    const graph: ScenarioGraphDraft = {
      schemaVersion: '2.0.0',
      nodes: [
        {
          id: 'router-1',
          kind: 'router',
          label: '核心路由器',
          routeRole: 'vpc',
          egressType: 'none',
          bindEip: false,
        },
        {
          id: 'sw-1',
          kind: 'switch',
          label: '教学子网',
          zoneKey: 'teach',
          cidr: '10.88.1.0/24',
          purpose: 'dmz',
        },
        {
          id: 'sw-2',
          kind: 'switch',
          label: '靶机子网',
          zoneKey: 'lab',
          cidr: '172.22.5.0/24',
          purpose: 'business-zone',
        },
        {
          id: 'vm-1',
          kind: 'ecs',
          label: '跳板机 VM',
          zoneKey: 'teach',
          role: 'entry',
          privateIp: '10.88.1.10',
          exposePublic: false,
          image: 'OS',
          platformImageAssetId: 'os-img-asset-1',
          imageId: osImageId,
          dnatMappings: [],
          networkInterfaces: [],
          portGroups: [],
          initScript: '',
          imageStrategy: { mode: 'fixed', imageId: osImageId },
          instanceTypeStrategy: { mode: 'auto' },
          nics: [
            {
              id: 'nic-1',
              switchId: 'sw-1',
              zoneKey: 'teach',
              privateIp: '10.88.1.10',
              secondaryIps: [],
              securityGroupRules: [],
            },
          ],
        },
        {
          id: 'ctr-1',
          kind: 'container',
          label: 'Web 容器',
          image: 'registry.local/dvwa:latest',
          zoneKey: 'lab',
          switchId: 'sw-2',
          fixedIp: '172.22.5.20',
        },
      ],
      edges: [
        { id: 'e-1', fromNodeId: 'router-1', toNodeId: 'sw-1', relationType: 'manual' },
        { id: 'e-2', fromNodeId: 'router-1', toNodeId: 'sw-2', relationType: 'manual' },
        { id: 'e-3', fromNodeId: 'sw-1', toNodeId: 'vm-1', relationType: 'manual' },
        { id: 'e-4', fromNodeId: 'sw-2', toNodeId: 'ctr-1', relationType: 'manual' },
      ],
    };
    const compiled = compileTemplateTopology(graph, {
      name: 'OS Hybrid',
      slug: 'os-custom-hybrid',
      version: 'v1',
      cloudProvider: 'openstack',
      iacType: 'opentofu',
      modulePathOrRef: 'infra/opentofu/modules/openstack-enterprise-range',
    });
    const osSvc = new RangeTemplatesService(
      prisma,
      {
        getExecutionAccountContext: jest.fn(async () => ({
          provider: 'openstack',
          defaultRegion: 'RegionOne',
          defaultZoneId: 'nova',
        })),
      } as never,
      adminTx,
    );
    await runInCloudWorkspace(ws, async () => {
      const snap = await prisma.cloudImageSnapshot.create({
        data: {
          provider: 'openstack',
          accountUid: 'os-project-1',
          accountScopeKey: 'os-project-1',
          regionId: 'RegionOne',
          scope: 'public',
          imageId: osImageId,
          sourceImageName: 'Ubuntu',
          status: 'Available',
          isAvailable: true,
          lastSyncedAt: new Date(),
        },
      });
      await prisma.platformImageAsset.create({
        data: {
          id: 'os-img-asset-1',
          sourceSnapshotId: snap.id,
          provider: 'openstack',
          accountUid: 'os-project-1',
          accountScopeKey: 'os-project-1',
          sourceScope: 'public',
          regionId: 'RegionOne',
          imageId: osImageId,
          displayName: 'Ubuntu',
          visibility: 'platform',
          enabled: true,
          ownerUserId: owner.id,
        },
      });
      const osTpl = await adminTx.createRangeTemplate({
        name: 'OS Hybrid',
        createdBy: owner.id,
        ownerUserId: owner.id,
        slug: 'os-custom-hybrid',
        version: 'v1',
        cloudProvider: 'openstack',
        iacType: 'opentofu',
        modulePathOrRef: 'infra/opentofu/modules/openstack-enterprise-range',
        topologySpec: compiled.topologySpec as never,
        topologyGraph: compiled.topologyGraph as never,
        scenarioTemplateSpec: compiled.scenarioTemplateSpec as never,
        compiledProvisionSpec: compiled.compiledProvisionSpec as never,
        compiledSpec: compiled.compiledSpec as never,
        variableSchema: {},
        outputSchema: {},
        visibility: 'private',
      });
      const osSaved = await osSvc.validateAndSave(
        osTpl.id,
        {
          expectedRevision: osTpl.revision,
          topologySpec: compiled.topologySpec as never,
          topologyGraph: compiled.topologyGraph as never,
          scenarioTemplateSpec: compiled.scenarioTemplateSpec as never,
          compiledProvisionSpec: compiled.compiledProvisionSpec as never,
          compiledSpec: compiled.compiledSpec as never,
        },
        owner,
      );
      expect(osSaved.topologySpec?.vpcCidr).toBe('10.88.0.0/16');
      expect((await osSvc.publishToPlatform(osTpl.id, osSaved.revision, owner)).status).toBe('published');
    });
  });

  it.each([
    ['alibaba_cloud', 'private'],
    ['tencent_cloud', 'private'],
    ['alibaba_cloud', 'snat'],
    ['tencent_cloud', 'snat'],
    ['alibaba_cloud', 'multiple-dnat'],
    ['tencent_cloud', 'multiple-dnat'],
  ] as const)('creates, saves and publishes compiled %s %s topology', async (provider, mode) => {
    const source = createDraftVersion().topologySpec!;
    const graph = completeTemplatePayload(source).topologyGraph as unknown as ScenarioGraphDraft;
    for (const node of graph.nodes) {
      if (node.kind !== 'switch') continue;
      const host = source.hosts.find((c) => c.zoneKey === node.zoneKey)!;
      node.nat = {
        snatEnabled: mode !== 'private',
        dnatMappings:
          mode === 'multiple-dnat'
            ? [
                {
                  key: `${host.key}-ssh`,
                  targetHostId: host.key,
                  protocol: 'tcp',
                  externalPort: node.zoneKey === 'dmz' ? 2222 : 2223,
                  internalPort: 22,
                },
              ]
            : [],
      };
    }
    const modulePathOrRef = `infra/opentofu/modules/${provider === 'tencent_cloud' ? 'tencentcloud' : 'alicloud'}-enterprise-range`;
    const payload = JSON.parse(
      JSON.stringify(
        compileTemplateTopology(graph, {
          name: 'Enterprise Template',
          slug: 'enterprise-template',
          version: 'v1',
          cloudProvider: provider,
          iacType: 'opentofu',
          primaryVpcCidr: source.vpcCidr,
          secondaryVpcCidrs: [],
          modulePathOrRef,
        }),
      ),
    );
    const template = createTemplateRecord({
      cloudProvider: provider,
      modulePathOrRef,
      ...payload,
      currentDraftVersion: createDraftVersion({ modulePathOrRef, ...payload }),
    });
    const { adminTx, service } = createMockHarness(template);
    await runInCloudWorkspace(
      { cloudWorkspaceId: `${provider}-ws`, provider, accountUid: null },
      async () => {
        await expect(service.create({ name: template.name, ...payload })).resolves.toMatchObject({
          id: template.id,
        });
        await expect(
          service.validateAndSave(template.id, { expectedRevision: template.revision, ...payload }),
        ).resolves.toMatchObject({ id: template.id });
        await expect(service.publishToPlatform(template.id, template.revision)).resolves.toMatchObject({
          id: template.id,
        });
      },
    );
    const saved = adminTx.saveRangeTemplateTopology.mock.calls[0]![1];
    expect(saved.topologySpec.hosts.map((h: { exposePublic: boolean }) => h.exposePublic)).toEqual(
      mode === 'multiple-dnat' ? [true, true] : [false, false],
    );
    expect(saved.compiledProvisionSpec.dnatEntries).toHaveLength(mode === 'multiple-dnat' ? 2 : 0);
    if (mode === 'private') {
      expect(saved.compiledProvisionSpec.natGateways).toEqual([]);
      expect(saved.compiledProvisionSpec.eips).toEqual([]);
    }
  });

  it('validates save & publish preconditions (exposure drift, CIDR/IP bounds, missing/conflicting compiled resources, unknown targets, legacy-free compiledProvisionSpec)', async () => {
    const imgSpy = jest
      .spyOn(RangeTemplatesService.prototype, 'assertTemplateEcsImageSelections')
      .mockResolvedValue('cn-hangzhou');
    const expectPublishErrs = async (draft: RangeTemplateVersionRecord, expected: string[]) => {
      const { adminTx, service } = createMockHarness(createTemplateRecord({ currentDraftVersion: draft }));
      const err = await service.publishToPlatform('template-1', 1).catch((e) => e);
      expect((err as BadRequestException).getResponse()).toMatchObject({
        message: expect.arrayContaining(expected),
      });
      expect(adminTx.publishRangeTemplateToPlatform).not.toHaveBeenCalled();
    };
    try {
      for (const [hostKey, declared, compiled] of [
        ['dmz-entry', true, false],
        ['dmz-entry', false, true],
        ['office-client', true, false],
        ['office-client', false, true],
        ['dmz-entry', undefined, false],
        ['office-client', undefined, true],
      ] as const) {
        const draft = createDraftVersion();
        draft.topologySpec!.hosts.find((h) => h.key === hostKey)!.exposePublic = declared;
        (draft.compiledSpec as RangeTemplateCompiledSpec).resources.find(
          (r) => r.id === hostKey,
        )!.config.exposePublic = compiled;
        await expectPublishErrs(draft, [`Compiled host resource public access mismatch for host ${hostKey}`]);
      }

      const base = createTemplateRecord({ ownerUserId: owner.id });
      const { adminTx, service } = createMockHarness(base);
      const saveBad = (spec: any) =>
        service.validateAndSave(
          base.id,
          {
            topologySpec: spec,
            topologyGraph: { schemaVersion: '2.0.0', nodes: [], edges: [] },
            scenarioTemplateSpec: {},
            compiledProvisionSpec: {},
            compiledSpec: base.currentDraftVersion!.compiledSpec!,
            expectedRevision: 1,
          },
          owner,
        );
      const ts = base.currentDraftVersion!.topologySpec!;
      await expect(
        saveBad({ ...ts, networkZones: [ts.networkZones[0]!, { ...ts.networkZones[1]!, key: 'dmz' }] }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        saveBad({
          ...ts,
          networkZones: [{ ...ts.networkZones[0]!, cidr: '10.99.10.0/24' }, ts.networkZones[1]!],
        }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        saveBad({ ...ts, hosts: [{ ...ts.hosts[0]!, privateIp: '10.70.99.10' }, ts.hosts[1]!] }),
      ).rejects.toThrow(BadRequestException);
      expect(adminTx.saveRangeTemplateTopology).not.toHaveBeenCalled();

      const baseCompiled = createDraftVersion().compiledSpec as RangeTemplateCompiledSpec;
      await expectPublishErrs(
        createDraftVersion({
          compiledSpec: {
            ...baseCompiled,
            resources: baseCompiled.resources.filter((r) => r.id === 'switch-dmz' || r.id === 'dmz-entry'),
          },
        }),
        [
          'Missing switch resource for network zone: office',
          'Missing host resource for topology host: office-client',
        ],
      );

      const conflictDraft = createDraftVersion();
      (conflictDraft.compiledSpec as RangeTemplateCompiledSpec).resources[0]!.config.cidr = '10.70.99.0/24';
      Object.assign((conflictDraft.compiledSpec as RangeTemplateCompiledSpec).resources[2]!.config, {
        zoneKey: 'dmz-alt',
        role: 'jumpbox',
        privateIp: '10.70.10.99',
        exposePublic: false,
      });
      await expectPublishErrs(conflictDraft, [
        'Compiled switch resource cidr mismatch for zone dmz',
        'Compiled host resource zoneKey mismatch for host dmz-entry',
        'Compiled host resource role mismatch for host dmz-entry',
        'Compiled host resource privateIp mismatch for host dmz-entry',
      ]);

      await expectPublishErrs(
        createDraftVersion({
          compiledSpec: {
            ...baseCompiled,
            resources: [
              ...baseCompiled.resources,
              {
                id: 'nat-o',
                type: 'nat_gateway',
                provider: 'alibaba_cloud',
                config: { label: 'NAT', zoneKey: 'ghost-zone', snatEnabled: true },
              },
              {
                id: 'eip-o',
                type: 'eip',
                provider: 'alibaba_cloud',
                config: {
                  label: 'EIP',
                  bindTargetType: 'nat_gateway',
                  bindTargetKey: 'nat-missing',
                  bandwidthMbps: 20,
                },
              },
              {
                id: 'acl-o',
                type: 'acl',
                provider: 'alibaba_cloud',
                config: {
                  label: 'ACL',
                  zoneKey: 'ghost-zone',
                  direction: 'inbound',
                  policy: 'allow',
                  protocol: 'tcp',
                  portRange: '3389/3389',
                  sourceCidr: '0.0.0.0/0',
                  priority: 1,
                },
              },
              {
                id: 'sg-o',
                type: 'security_group_rule',
                provider: 'alibaba_cloud',
                config: {
                  label: 'SG',
                  targetHostKey: 'ghost-host',
                  direction: 'ingress',
                  policy: 'accept',
                  protocol: 'tcp',
                  portRange: '22/22',
                  sourceCidr: '0.0.0.0/0',
                  priority: 1,
                },
              },
              {
                id: 'snat-o',
                type: 'snat_entry',
                provider: 'alibaba_cloud',
                config: {
                  label: 'SNAT',
                  natGatewayKey: 'ghost-nat',
                  sourceZoneKey: 'ghost-zone',
                  eipKey: 'ghost-eip',
                },
              },
              {
                id: 'dnat-o',
                type: 'dnat_entry',
                provider: 'alibaba_cloud',
                config: {
                  label: 'DNAT',
                  natGatewayKey: 'ghost-nat',
                  eipKey: 'ghost-eip',
                  backendHostKey: 'ghost-host',
                  externalPort: 8080,
                  internalPort: 80,
                  protocol: 'tcp',
                },
              },
            ],
          },
        }),
        [
          'Compiled nat gateway references unknown network zone: ghost-zone',
          'Compiled EIP references unknown nat gateway target: nat-missing',
          'Compiled ACL references unknown network zone: ghost-zone',
          'Compiled security group rule references unknown host target: ghost-host',
          'Compiled SNAT entry references unknown nat gateway target: ghost-nat',
          'Compiled DNAT entry references unknown backend host target: ghost-host',
        ],
      );

      const compiled = compileTemplateTopology(
        completeTemplatePayload(ts).topologyGraph as unknown as ScenarioGraphDraft,
        {
          name: 'Enterprise Template',
          slug: 'enterprise-template',
          version: 'v1',
          cloudProvider: 'alibaba_cloud',
          iacType: 'opentofu',
          primaryVpcCidr: '10.70.0.0/16',
          secondaryVpcCidrs: [],
          modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
        },
      );
      await expect(
        createMockHarness(
          createTemplateRecord({
            currentDraftVersion: createDraftVersion({
              compiledSpec: null,
              scenarioTemplateSpec: compiled.scenarioTemplateSpec as any,
              compiledProvisionSpec: compiled.compiledProvisionSpec as any,
              topologySpec: compiled.topologySpec as any,
            }),
          }),
        ).service.publishToPlatform('template-1', 1),
      ).resolves.toMatchObject({ status: 'published', revision: 2 });
    } finally {
      imgSpy.mockRestore();
    }
  });

  it('preserves opaque omitted host passwords across draft & service recompiles and rejects forged snapshots', async () => {
    const metadata = {
      name: 'Template 1',
      slug: 'template-1',
      version: 'v1',
      cloudProvider: 'alibaba_cloud' as const,
      iacType: 'opentofu' as const,
      modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
      primaryVpcCidr: '10.0.0.0/16',
      secondaryVpcCidrs: [],
      publicEntryProtocols: [{ protocol: 'ssh', port: 22 }],
    };
    const base = completeTemplatePayload({
      vpcCidr: '10.0.0.0/16',
      networkZones: [{ key: 'zone', name: 'Zone', purpose: 'business', cidr: '10.0.0.0/24' }],
      hosts: [
        {
          key: 'host',
          name: 'Host',
          zoneKey: 'zone',
          role: 'entry',
          privateIp: '10.0.0.10',
          exposePublic: true,
        },
      ],
      publicEntry: { hostKey: 'host', protocols: metadata.publicEntryProtocols },
    });
    const source = {
      ...base.topologyGraph,
      nodes: (base.topologyGraph.nodes as any[]).map((n) =>
        n.kind === 'ecs' ? { ...n, customPassword: 'OpaqueExisting1!' } : n,
      ),
    };
    const requested = {
      nodes: [
        { id: 'host', kind: 'ecs' },
        { id: 'new-host', kind: 'ecs' },
        { id: 'not-host', kind: 'switch' },
      ],
    };
    expect(preserveOmittedHostPasswords(source, requested).nodes).toEqual([
      { id: 'host', kind: 'ecs', customPassword: 'OpaqueExisting1!' },
      { id: 'new-host', kind: 'ecs' },
      { id: 'not-host', kind: 'switch' },
    ]);
    expect(requested.nodes[0]).not.toHaveProperty('customPassword');
    expect(
      preserveOmittedHostPasswords(source, {
        nodes: [{ id: 'host', kind: 'ecs', customPassword: 'ExplicitNew2!' }],
      }).nodes,
    ).toEqual([{ id: 'host', kind: 'ecs', customPassword: 'ExplicitNew2!' }]);

    const compiled = JSON.parse(
      JSON.stringify(compileTemplateTopology(base.topologyGraph as ScenarioGraphDraft, metadata)),
    );
    const draftInput = {
      draftTopologyGraph: compiled.topologyGraph,
      draftTopologySpec: compiled.topologySpec,
      draftScenarioTemplateSpec: compiled.scenarioTemplateSpec,
      draftCompiledProvisionSpec: compiled.compiledProvisionSpec,
    };
    const restored = validateRangeInstanceDraftPayload(draftInput, metadata, source);
    expect((restored.topologyGraph.nodes as any[]).find((n) => n.id === 'host').customPassword).toBe(
      'OpaqueExisting1!',
    );
    expect(() =>
      validateRangeInstanceDraftPayload(
        {
          ...draftInput,
          draftCompiledProvisionSpec: {
            ...compiled.compiledProvisionSpec,
            identity: { ...compiled.compiledProvisionSpec.identity, templateSlug: 'forged' },
          },
        },
        metadata,
        source,
      ),
    ).toThrow('does not match');

    const spy = jest
      .spyOn(adminQueries, 'getPlatformImageAssetByIdQuery')
      .mockResolvedValue({
        id: 'asset-1',
        imageId: 'image-1',
        regionId: 'cn-hangzhou',
        enabled: true,
        visibility: 'private',
        ownerUserId: 'owner',
      } as any);
    try {
      const svc = new RangeTemplatesService({} as unknown as PrismaService);
      const edited = {
        ...base.topologyGraph,
        nodes: (base.topologyGraph.nodes as any[]).map((n) =>
          n.kind === 'ecs' ? { ...n, label: 'Edited label' } : n,
        ),
      };
      const payload = JSON.parse(
        JSON.stringify(compileTemplateTopology(edited as ScenarioGraphDraft, metadata)),
      );
      const svcRestored = await (svc as any).normalizeAndValidateTopology(
        { ...metadata, topologyGraph: source },
        payload,
        { id: 'owner', role: 'user' },
      );
      expect(svcRestored.topologyGraph.nodes.find((n: any) => n.id === 'host')).toMatchObject({
        label: 'Edited label',
        customPassword: 'OpaqueExisting1!',
      });
      await expect(
        (svc as any).normalizeAndValidateTopology(
          { ...metadata, topologyGraph: source },
          {
            ...payload,
            compiledProvisionSpec: {
              ...payload.compiledProvisionSpec,
              topology: { ...payload.compiledProvisionSpec.topology, entryHostKey: 'foreign' },
            },
          },
          { id: 'owner', role: 'user' },
        ),
      ).rejects.toThrow('does not match');
    } finally {
      spy.mockRestore();
    }
  });
});

@Controller('parser-probe')
class ParserProbeController {
  calls = 0;
  @Post()
  accept(@Body() body: { topologyGraph: { nodes: Array<{ initScript: string }> } }) {
    this.calls++;
    return { nodes: body.topologyGraph.nodes.length };
  }
}

describe('bounded topology JSON request parsing', () => {
  let app: INestApplication;
  let controller: ParserProbeController;
  beforeAll(async () => {
    const mod = await Test.createTestingModule({ controllers: [ParserProbeController] }).compile();
    app = mod.createNestApplication();
    configureApp(app);
    await app.init();
    controller = app.get(ParserProbeController);
  });
  afterAll(async () => {
    await app.close();
  });

  it('accepts >100 KiB topology payloads, rejects >8 MiB with 413, and rejects malformed JSON with 400', async () => {
    await request(app.getHttpServer())
      .post('/parser-probe')
      .send({
        topologyGraph: { nodes: Array.from({ length: 3 }, () => ({ initScript: 'x'.repeat(60 * 1024) })) },
      })
      .expect(201, { nodes: 3 });
    const prior = controller.calls;
    await request(app.getHttpServer())
      .post('/parser-probe')
      .send({ topologyGraph: { nodes: [{ initScript: 'x'.repeat(8 * 1024 * 1024) }] } })
      .expect(413);
    await request(app.getHttpServer())
      .post('/parser-probe')
      .set('Content-Type', 'application/json')
      .send('{"topologyGraph":')
      .expect(400);
    expect(controller.calls).toBe(prior);
  });
});
