import { completeTemplatePayload } from './support/complete-template-payload';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { compileTemplateTopology } from '@aliyun-cyber-range/scenario-runtime';

import type {
  AdminRepository,
  CreateRangeTemplateInput,
  RangeTemplateRecord,
  RangeTemplateTopologySpec,
  SaveRangeTemplateTopologyInput,
} from '../src/admin/admin.repository';
import { RangeTemplatesService } from '../src/admin/range-templates.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

const owner = {
  id: 'owner-1',
  role: 'user' as const,
};

type SystemConfigStub = {
  getExecutionAccountContext: jest.Mock;
};

const topologySpec: RangeTemplateTopologySpec = {
  vpcCidr: '10.90.0.0/16',
  networkZones: [
    {
      key: 'zone-1',
      name: 'Zone 1',
      purpose: 'business',
      cidr: '10.90.1.0/24',
      isPublicEntry: true,
    },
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
  publicEntry: {
    hostKey: 'ecs-1',
    protocols: [{ protocol: 'ssh', port: 22 }],
  },
};

const topologyPayload = completeTemplatePayload(topologySpec);

function createTemplate(overrides: Record<string, unknown> = {}) {
  const draft = {
    id: 'draft-1',
    templateId: 'template-1',
    version: 'v1',
    status: 'draft',
    modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
    topologySpec,
    topologyGraph: topologyPayload.topologyGraph,
    scenarioTemplateSpec: topologyPayload.scenarioTemplateSpec,
    compiledProvisionSpec: topologyPayload.compiledProvisionSpec,
    compiledSpec: topologyPayload.compiledSpec,
    variableSchema: {},
    outputSchema: {},
    defaultNetworkPolicy: null,
    createdAt: new Date('2026-07-22T00:00:00.000Z'),
    updatedAt: new Date('2026-07-22T00:00:00.000Z'),
  };

  return {
    id: 'template-1',
    name: 'Template 1',
    createdBy: owner.id,
    ownerUserId: owner.id,
    description: null,
    slug: 'template-1',
    version: 'v1',
    cloudProvider: 'alibaba_cloud',
    iacType: 'opentofu',
    modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
    topologySpec,
    topologyGraph: topologyPayload.topologyGraph,
    scenarioTemplateSpec: topologyPayload.scenarioTemplateSpec,
    compiledProvisionSpec: topologyPayload.compiledProvisionSpec,
    compiledSpec: topologyPayload.compiledSpec,
    variableSchema: {},
    outputSchema: {},
    defaultNetworkPolicy: null,
    visibility: 'private',
    revision: 3,
    currentDraftVersionId: draft.id,
    currentPublishedVersionId: null,
    currentDraftVersion: draft,
    currentPublishedVersion: null,
    versions: [draft],
    createdAt: new Date('2026-07-22T00:00:00.000Z'),
    updatedAt: new Date('2026-07-22T00:00:00.000Z'),
    ...overrides,
  } as unknown as RangeTemplateRecord & { revision: number };
}

function createRepository(template: ReturnType<typeof createTemplate>) {
  return {
    listRangeTemplateDirectory: jest.fn().mockResolvedValue([template]),
    getRangeTemplateById: jest.fn().mockResolvedValue(template),
    createRangeTemplate: jest.fn().mockResolvedValue(template),
    getPlatformImageAssetById: jest.fn().mockResolvedValue({
      id: 'asset-1',
      imageId: 'image-1',
      regionId: 'cn-hangzhou',
      enabled: true,
      visibility: 'private',
      ownerUserId: owner.id,
    }),
    saveRangeTemplateTopology: jest.fn().mockResolvedValue(
      createTemplate({
        revision: 4,
      }),
    ),
    publishRangeTemplateToPlatform: jest.fn().mockResolvedValue(
      createTemplate({
        revision: 4,
        visibility: 'platform',
        currentPublishedVersionId: 'published-1',
      }),
    ),
    updateRangeTemplateMetadata: jest.fn().mockResolvedValue(template),
    unshareRangeTemplate: jest.fn().mockResolvedValue(
      createTemplate({
        revision: 4,
        visibility: 'private',
        currentPublishedVersionId: 'published-1',
      }),
    ),
    listCreatorUsernames: jest.fn().mockResolvedValue([]),
  } as unknown as AdminRepository & {
    createRangeTemplate: jest.Mock;
    saveRangeTemplateTopology: jest.Mock;
    publishRangeTemplateToPlatform: jest.Mock;
    updateRangeTemplateMetadata: jest.Mock;
    unshareRangeTemplate: jest.Mock;
  };
}

describe('RangeTemplatesService state machine', () => {
  it('injects the configured default region and zone when creating a template', async () => {
    const template = createTemplate();
    const repository = createRepository(template);
    const systemConfig: SystemConfigStub = {
      getExecutionAccountContext: jest.fn().mockResolvedValue({
        provider: 'alibaba_cloud',
        defaultRegion: 'cn-hangzhou',
        defaultZoneId: 'cn-hangzhou-h',
      }),
    };
    const service = new (
      RangeTemplatesService as unknown as new (
        repository: AdminRepository,
        systemConfig: SystemConfigStub,
      ) => RangeTemplatesService
    )(repository, systemConfig);

    await service.create(
      {
        name: '后端注入地域',
        ...topologyPayload,
      },
      owner,
    );

    const createInput = repository.createRangeTemplate.mock.calls[0]![0] as Record<string, unknown>;
    expect(systemConfig.getExecutionAccountContext).toHaveBeenCalledTimes(1);
    expect(systemConfig.getExecutionAccountContext).toHaveBeenCalledWith({ regionId: 'cn-hangzhou' });
    expect(createInput.scenarioTemplateSpec).toEqual(
      expect.objectContaining({
        topology: expect.objectContaining({
          defaultRegion: 'cn-hangzhou',
          defaultZoneId: 'cn-hangzhou-h',
        }),
      }),
    );
    expect(createInput.compiledProvisionSpec).toEqual(
      expect.objectContaining({
        topology: expect.objectContaining({
          defaultRegion: 'cn-hangzhou',
          defaultZoneId: 'cn-hangzhou-h',
        }),
      }),
    );
  });

  it('rejects template persistence when backend placement defaults are not configured', async () => {
    const template = createTemplate();
    const repository = createRepository(template);
    const systemConfig: SystemConfigStub = {
      getExecutionAccountContext: jest.fn().mockResolvedValue({
        provider: 'alibaba_cloud',
        defaultRegion: '',
        defaultZoneId: '',
      }),
    };
    const service = new (
      RangeTemplatesService as unknown as new (
        repository: AdminRepository,
        systemConfig: SystemConfigStub,
      ) => RangeTemplatesService
    )(repository, systemConfig);

    await expect(
      service.create(
        {
          name: '缺少基础配置',
          ...topologyPayload,
        },
        owner,
      ),
    ).rejects.toThrow('无法核实所选镜像的部署区域和可用区');
    expect(systemConfig.getExecutionAccountContext).toHaveBeenCalledTimes(1);
    expect(systemConfig.getExecutionAccountContext).toHaveBeenCalledWith({ regionId: 'cn-hangzhou' });
    expect(repository.createRangeTemplate).not.toHaveBeenCalled();
  });

  it('creates complete same-name templates with server-owned unique slugs and internal defaults', async () => {
    const template = createTemplate();
    const repository = createRepository(template);
    const service = new RangeTemplatesService(repository);
    const input = {
      name: '同名拓扑',
      description: '完整拓扑',
      ...topologyPayload,
    };

    const first = await (
      service as unknown as {
        create(
          input: Record<string, unknown>,
          currentUser: typeof owner,
        ): Promise<Record<string, unknown>>;
      }
    ).create(input, owner);
    await (
      service as unknown as {
        create(
          input: Record<string, unknown>,
          currentUser: typeof owner,
        ): Promise<Record<string, unknown>>;
      }
    ).create(input, owner);

    const [firstCreate, secondCreate] = repository.createRangeTemplate.mock.calls.map(
      ([value]) => value as Record<string, unknown>,
    );
    expect(firstCreate.slug).toEqual(expect.any(String));
    expect(secondCreate.slug).toEqual(expect.any(String));
    expect(firstCreate.slug).not.toBe(secondCreate.slug);
    expect(firstCreate).toEqual(
      expect.objectContaining({
        version: 'v1',
        modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
        visibility: 'private',
      }),
    );
    expect(first).not.toHaveProperty('version');
    expect(first).not.toHaveProperty('currentDraftVersion');
  });

  it('returns public list items without internal version fields', async () => {
    const template = createTemplate();
    const repository = createRepository(template);
    const service = new RangeTemplatesService(repository);

    const [result] = await service.list(owner, 'mine');

    expect(repository.listRangeTemplateDirectory).toHaveBeenCalledWith({
      published: false,
      ownerUserId: owner.id,
    });
    expect(result).toEqual(
      expect.objectContaining({
        id: template.id,
        revision: 3,
        status: 'private',
        canManage: true,
      }),
    );
    expect(result).not.toHaveProperty('version');
    expect(result).not.toHaveProperty('currentDraftVersionId');
    expect(result).not.toHaveProperty('currentPublishedVersionId');
  });

  it('returns owner detail topology without internal version fields', async () => {
    const template = createTemplate();
    const repository = createRepository(template);
    const service = new RangeTemplatesService(repository);

    const result = await service.getById(template.id, owner);

    expect(result).toEqual(
      expect.objectContaining({
        id: template.id,
        revision: 3,
        status: 'private',
        canManage: true,
        topologyGraph: topologyPayload.topologyGraph,
      }),
    );
    expect(result).not.toHaveProperty('version');
    expect(result).not.toHaveProperty('currentDraftVersion');
    expect(result).not.toHaveProperty('currentPublishedVersion');
  });

  it('returns a cloned topology without internal version fields', async () => {
    const template = createTemplate();
    const clonedTemplate = createTemplate({
      id: 'template-clone',
      slug: 'template-1-copy-12345678',
      revision: 1,
    });
    const repository = createRepository(template);
    repository.createRangeTemplate.mockResolvedValueOnce(clonedTemplate);
    const service = new RangeTemplatesService(repository);

    const result = await service.clone(template.id, owner);

    expect(result).toEqual(
      expect.objectContaining({
        id: clonedTemplate.id,
        status: 'private',
        revision: 1,
      }),
    );
    expect(result).not.toHaveProperty('version');
    expect(result).not.toHaveProperty('currentDraftVersionId');
    expect(result).not.toHaveProperty('currentPublishedVersionId');
    expect(repository.createRangeTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        slug: expect.stringMatching(/^template-1-copy-[0-9a-f]{8}$/),
        visibility: 'private',
      }),
    );
  });

  it('validates and saves the exact topology payload through one repository action', async () => {
    const template = createTemplate();
    const repository = createRepository(template);
    const service = new RangeTemplatesService(repository);

    const result = await (
      service as unknown as {
        validateAndSave(
          id: string,
          input: SaveRangeTemplateTopologyInput,
          currentUser: typeof owner,
        ): Promise<Record<string, unknown>>;
      }
    ).validateAndSave(
      template.id,
      {
        ...topologyPayload,
        expectedRevision: 3,
      },
      owner,
    );

    expect(repository.saveRangeTemplateTopology).toHaveBeenCalledTimes(1);
    expect(repository.saveRangeTemplateTopology).toHaveBeenCalledWith(
      template.id,
      expect.objectContaining({
        topologySpec: topologyPayload.topologySpec,
        topologyGraph: topologyPayload.topologyGraph,
        scenarioTemplateSpec: expect.objectContaining(topologyPayload.scenarioTemplateSpec),
        compiledProvisionSpec: expect.objectContaining(topologyPayload.compiledProvisionSpec),
        compiledSpec: topologyPayload.compiledSpec,
        expectedRevision: 3,
      }),
    );
    expect(result).toEqual(
      expect.objectContaining({
        id: template.id,
        revision: 4,
        status: 'private',
      }),
    );
    expect(result).not.toHaveProperty('version');
    expect(result).not.toHaveProperty('currentDraftVersionId');
    expect(result).not.toHaveProperty('currentPublishedVersionId');
  });

  it('normalizes server-owned topology identity before saving', async () => {
    const template = createTemplate();
    const repository = createRepository(template);
    const service = new RangeTemplatesService(repository);

    await service.validateAndSave(
      template.id,
      {
        ...topologyPayload,
        scenarioTemplateSpec: {
          ...topologyPayload.scenarioTemplateSpec,
          metadata: {
            name: 'Client supplied name',
            slug: 'client-supplied-slug',
            version: 'v999',
          },
        },
        compiledProvisionSpec: {
          ...topologyPayload.compiledProvisionSpec,
          identity: {
            templateSlug: 'client-supplied-slug',
            templateVersion: 'v999',
          },
        },
        expectedRevision: template.revision,
      },
      owner,
    );

    expect(repository.saveRangeTemplateTopology).toHaveBeenCalledWith(
      template.id,
      expect.objectContaining({
        scenarioTemplateSpec: expect.objectContaining({
          metadata: expect.objectContaining({
            name: template.name,
            slug: template.slug,
            version: 'v1',
            cloudProvider: 'alibaba_cloud',
            iacType: 'opentofu',
          }),
        }),
        compiledProvisionSpec: expect.objectContaining({
          identity: expect.objectContaining({
            templateSlug: template.slug,
            templateVersion: 'v1',
            cloudProvider: 'alibaba_cloud',
            iacType: 'opentofu',
          }),
        }),
      }),
    );
  });

  it('returns 409 when the repository rejects a stale save revision', async () => {
    const template = createTemplate();
    const repository = createRepository(template);
    repository.saveRangeTemplateTopology.mockRejectedValueOnce(new Error('TEMPLATE_REVISION_CONFLICT'));
    const service = new RangeTemplatesService(repository);

    await expect(
      (
        service as unknown as {
          validateAndSave(
            id: string,
            input: SaveRangeTemplateTopologyInput,
            currentUser: typeof owner,
          ): Promise<Record<string, unknown>>;
        }
      ).validateAndSave(
        template.id,
        {
          ...topologyPayload,
          expectedRevision: 2,
        },
        owner,
      ),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('rejects publishing when a referenced image is private to the owner', async () => {
    const template = createTemplate();
    const repository = createRepository(template);
    const service = new RangeTemplatesService(repository);

    await expect(
      (
        service as unknown as {
          publishToPlatform(
            id: string,
            expectedRevision: number,
            currentUser: typeof owner,
          ): Promise<Record<string, unknown>>;
        }
      ).publishToPlatform(template.id, 3, owner),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(repository.publishRangeTemplateToPlatform).not.toHaveBeenCalled();
  });

  it('returns management capability after publishing an owned template', async () => {
    const template = createTemplate();
    const repository = createRepository(template);
    (repository as unknown as { getPlatformImageAssetById: jest.Mock }).getPlatformImageAssetById.mockResolvedValue({
      id: 'asset-1',
      imageId: 'image-1',
      enabled: true,
      visibility: 'platform',
      ownerUserId: owner.id,
    });
    const service = new RangeTemplatesService(repository);

    const result = await (
      service as unknown as {
        publishToPlatform(
          id: string,
          expectedRevision: number,
          currentUser: typeof owner,
        ): Promise<Record<string, unknown>>;
      }
    ).publishToPlatform(template.id, 3, owner);

    expect(result).toEqual(
      expect.objectContaining({
        status: 'published',
        canManage: true,
      }),
    );
  });

  it('updates metadata through a revision-checked action without changing publication state', async () => {
    const template = createTemplate({
      visibility: 'platform',
      currentPublishedVersionId: 'published-1',
    });
    const repository = createRepository(template);
    repository.updateRangeTemplateMetadata.mockResolvedValueOnce(template);
    const service = new RangeTemplatesService(repository);

    const result = await (
      service as unknown as {
        updateMetadata(
          id: string,
          input: { name: string; description: string; expectedRevision: number },
          currentUser: typeof owner,
        ): Promise<Record<string, unknown>>;
      }
    ).updateMetadata(
      template.id,
      {
        name: 'Renamed template',
        description: 'Updated description',
        expectedRevision: 3,
      },
      owner,
    );

    expect(repository.updateRangeTemplateMetadata).toHaveBeenCalledWith(template.id, {
      name: 'Renamed template',
      description: 'Updated description',
      expectedRevision: 3,
    });
    expect(result.status).toBe('published');
  });

  it('returns a published template to private through a revision-checked action', async () => {
    const template = createTemplate({
      visibility: 'platform',
      currentPublishedVersionId: 'published-1',
    });
    const repository = createRepository(template);
    const service = new RangeTemplatesService(repository);

    const result = await (
      service as unknown as {
        returnToPrivate(
          id: string,
          expectedRevision: number,
          currentUser: typeof owner,
        ): Promise<Record<string, unknown>>;
      }
    ).returnToPrivate(template.id, 3, owner);

    expect(repository.unshareRangeTemplate).toHaveBeenCalledWith(template.id, 3);
    expect(result).toEqual(
      expect.objectContaining({
        revision: 4,
        status: 'private',
      }),
    );
  });
});

describe('range template repository optimistic concurrency', () => {
  const createInput: CreateRangeTemplateInput = {
    name: 'Template 1',
    createdBy: owner.id,
    ownerUserId: owner.id,
    slug: 'template-1',
    version: 'v1',
    cloudProvider: 'alibaba_cloud',
    iacType: 'opentofu',
    modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
    ...topologyPayload,
    variableSchema: {},
    outputSchema: {},
    visibility: 'private',
  };

  it('rejects a stale repeated publish even when the template is already published', async () => {
    const repository = createMemoryAdminRepository();
    const created = await repository.createRangeTemplate(createInput);
    const published = await repository.publishRangeTemplateToPlatform(created.id, created.revision);

    await expect(
      repository.publishRangeTemplateToPlatform(created.id, created.revision),
    ).rejects.toBeInstanceOf(Error);
    expect((await repository.getRangeTemplateById(created.id))?.revision).toBe(published.revision);
  });

  it('rejects a stale repeated return-to-private even when the template is already private', async () => {
    const repository = createMemoryAdminRepository();
    const created = await repository.createRangeTemplate(createInput);
    const published = await repository.publishRangeTemplateToPlatform(created.id, created.revision);
    const privateTemplate = await repository.unshareRangeTemplate(created.id, published.revision);

    await expect(
      repository.unshareRangeTemplate(created.id, published.revision),
    ).rejects.toBeInstanceOf(Error);
    expect((await repository.getRangeTemplateById(created.id))?.revision).toBe(privateTemplate.revision);
  });

  it('validates, saves, and publishes OpenStack custom-CIDR hybrid templates with strict front/back compiler parity', async () => {
    const repository = createMemoryAdminRepository();
    const osImageAsset = {
      id: 'os-img-asset-1',
      displayName: 'OpenStack Ubuntu 24.04',
      provider: 'openstack' as const,
      accountUid: 'os-project-1',
      regionId: 'RegionOne',
      imageId: '660e8400-e29b-41d4-a716-446655440020',
      visibility: 'platform' as const,
      enabled: true,
      ownerUserId: owner.id,
      sourceSnapshotId: 'snap-os-1',
    };
    jest.spyOn(repository, 'getPlatformImageAssetById').mockResolvedValue(osImageAsset as never);

    const graph = {
      schemaVersion: '2.0.0',
      nodes: [
        { id: 'router-1', kind: 'router' as const, label: '核心路由器', routeRole: 'vpc', egressType: 'none', bindEip: false },
        { id: 'sw-1', kind: 'switch' as const, label: '教学子网', zoneKey: 'teach', cidr: '10.88.1.0/24', purpose: 'dmz' },
        { id: 'sw-2', kind: 'switch' as const, label: '靶机子网', zoneKey: 'lab', cidr: '172.22.5.0/24', purpose: 'business-zone' },
        {
          id: 'vm-1',
          kind: 'ecs' as const,
          label: '跳板机 VM',
          zoneKey: 'teach',
          role: 'entry',
          privateIp: '10.88.1.10',
          exposePublic: false,
          image: 'OpenStack Ubuntu 24.04',
          platformImageAssetId: osImageAsset.id,
          imageId: '660e8400-e29b-41d4-a716-446655440020',
          dnatMappings: [],
          networkInterfaces: [],
          portGroups: [],
          initScript: '',
          imageStrategy: { mode: 'fixed' as const, imageId: '660e8400-e29b-41d4-a716-446655440020' },
          instanceTypeStrategy: { mode: 'auto' as const },
          nics: [{ id: 'nic-1', switchId: 'sw-1', zoneKey: 'teach', privateIp: '10.88.1.10', secondaryIps: [], securityGroupRules: [] }],
        },
        {
          id: 'ctr-1',
          kind: 'container' as const,
          label: 'Web 容器',
          image: 'registry.local/dvwa:latest',
          zoneKey: 'lab',
          switchId: 'sw-2',
          fixedIp: '172.22.5.20',
        },
      ],
      edges: [
        { id: 'e-1', fromNodeId: 'router-1', toNodeId: 'sw-1', relationType: 'manual' as const },
        { id: 'e-2', fromNodeId: 'router-1', toNodeId: 'sw-2', relationType: 'manual' as const },
        { id: 'e-3', fromNodeId: 'sw-1', toNodeId: 'vm-1', relationType: 'manual' as const },
        { id: 'e-4', fromNodeId: 'sw-2', toNodeId: 'ctr-1', relationType: 'manual' as const },
      ],
    };

    const compiled = compileTemplateTopology(graph, {
      name: 'OpenStack 自定义网段混合靶场',
      slug: 'os-custom-hybrid',
      version: 'v1',
      cloudProvider: 'openstack',
      iacType: 'opentofu',
      modulePathOrRef: 'infra/opentofu/modules/openstack-enterprise-range',
    });

    const systemConfigStub = {
      getExecutionAccountContext: jest.fn(async () => ({
        provider: 'openstack',
        defaultRegion: 'RegionOne',
        defaultZoneId: 'nova',
      })),
    };
    const service = new RangeTemplatesService(repository, systemConfigStub as never);

    await runInCloudWorkspace(
      {
        cloudWorkspaceId: 'ws-os-1',
        provider: 'openstack',
        accountUid: 'os-project-1',
        isReadOnly: false,
        actorUserId: owner.id,
      },
      async () => {
        const created = await repository.createRangeTemplate({
          name: 'OpenStack 自定义网段混合靶场',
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

        const saved = await service.validateAndSave(
          created.id,
          {
            expectedRevision: created.revision,
            topologySpec: compiled.topologySpec as never,
            topologyGraph: compiled.topologyGraph as never,
            scenarioTemplateSpec: compiled.scenarioTemplateSpec as never,
            compiledProvisionSpec: compiled.compiledProvisionSpec as never,
            compiledSpec: compiled.compiledSpec as never,
          },
          owner,
        );
        expect(saved.topologySpec?.vpcCidr).toBe('10.88.0.0/16');

        const published = await service.publishToPlatform(created.id, saved.revision, owner);
        expect(published.status).toBe('published');
      },
    );
  });
});
