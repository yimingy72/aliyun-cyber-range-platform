import {
  compileTemplateTopology,
  type ScenarioGraphDraft,
} from '@aliyun-cyber-range/scenario-runtime/compiled';
import type {
  PlatformImageAssetRecord,
  RangeInstanceRecord,
  RangeTemplateCompiledSpec,
  RangeTemplateTopologySpec,
} from '../../src/admin/admin-record.types';

export type FixtureImageRef = Pick<PlatformImageAssetRecord, 'id' | 'imageId' | 'displayName'>;
export const DEFAULT_FIXTURE_IMAGE: FixtureImageRef = {
  id: 'asset-1',
  imageId: 'image-1',
  displayName: 'Fixture Image',
};

export function makeEcsNode(opts: {
  id: string;
  label?: string;
  zoneKey?: string;
  switchId?: string;
  role?: string;
  privateIp?: string;
  exposePublic?: boolean;
  image?: FixtureImageRef;
  initScript?: string;
}) {
  const image = opts.image ?? DEFAULT_FIXTURE_IMAGE,
    privateIp = opts.privateIp ?? '10.70.10.10';
  return {
    id: opts.id,
    kind: 'ecs' as const,
    label: opts.label ?? opts.id,
    zoneKey: opts.zoneKey ?? 'dmz',
    role: opts.role ?? 'entry',
    privateIp,
    exposePublic: opts.exposePublic ?? true,
    image: image.displayName,
    imageName: image.displayName,
    imageId: image.imageId,
    platformImageAssetId: image.id,
    imageStrategy: { mode: 'fixed' as const, imageId: image.imageId },
    instanceTypeStrategy: { mode: 'auto' as const },
    nics: [
      {
        id: `${opts.id}-nic`,
        switchId: opts.switchId ?? 'switch-dmz',
        privateIp,
        secondaryIps: [],
        securityGroupRules: [],
      },
    ],
    dnatMappings: [],
    networkInterfaces: [],
    portGroups: [],
    initScript: opts.initScript ?? '',
  };
}

export function makeSimpleRangeGraph(
  opts: {
    image?: FixtureImageRef;
    vpcCidr?: string;
    subnetCidr?: string;
    hostId?: string;
    zoneKey?: string;
    privateIp?: string;
    imageId?: string;
    platformImageAssetId?: string;
    dnatPort?: number;
  } = {},
): ScenarioGraphDraft {
  const vpcCidr = opts.vpcCidr ?? '10.70.0.0/16',
    prefix = vpcCidr.split('.').slice(0, 2).join('.'),
    hostId = opts.hostId ?? 'dmz-entry',
    zoneKey = opts.zoneKey ?? 'dmz',
    dnatPort = opts.dnatPort ?? 22;
  const image: FixtureImageRef = opts.image ?? {
    id: opts.platformImageAssetId ?? DEFAULT_FIXTURE_IMAGE.id,
    imageId: opts.imageId ?? DEFAULT_FIXTURE_IMAGE.imageId,
    displayName: DEFAULT_FIXTURE_IMAGE.displayName,
  };
  return {
    schemaVersion: '2.0.0',
    nodes: [
      {
        id: 'router-main',
        kind: 'router',
        label: 'VPC',
        routeRole: 'vpc',
        egressType: 'none',
        bindEip: false,
      },
      {
        id: 'switch-dmz',
        kind: 'switch',
        label: 'DMZ',
        zoneKey,
        cidr: opts.subnetCidr ?? `${prefix}.10.0/24`,
        purpose: 'public-entry',
        aclRules: [],
        nat: {
          snatEnabled: false,
          dnatMappings: [
            {
              key: 'entry-ssh',
              targetHostId: hostId,
              externalPort: dnatPort,
              internalPort: dnatPort,
              protocol: 'tcp',
            },
          ],
        },
      },
      makeEcsNode({
        id: hostId,
        label: 'Entry',
        zoneKey,
        privateIp: opts.privateIp ?? `${prefix}.10.10`,
        image,
      }),
    ],
    edges: [
      { id: 'router-switch', fromNodeId: 'router-main', toNodeId: 'switch-dmz', relationType: 'manual' },
      { id: 'switch-entry', fromNodeId: 'switch-dmz', toNodeId: hostId, relationType: 'manual' },
    ],
  };
}

export function buildCompiledTemplatePayload(
  opts: {
    name?: string;
    slug?: string;
    vpcCidr?: string;
    cloudProvider?: 'alibaba_cloud' | 'openstack';
    image?: FixtureImageRef;
    graph?: ScenarioGraphDraft;
  } = {},
) {
  const name = opts.name ?? 'Template 1',
    vpcCidr = opts.vpcCidr ?? '10.70.0.0/16',
    cloudProvider = opts.cloudProvider ?? 'alibaba_cloud';
  const graph = opts.graph ?? makeSimpleRangeGraph({ image: opts.image, vpcCidr });
  const compiled = JSON.parse(
    JSON.stringify(
      compileTemplateTopology(graph, {
        name,
        slug: opts.slug ?? 'fixture',
        version: 'v1',
        cloudProvider,
        iacType: 'opentofu',
        modulePathOrRef:
          cloudProvider === 'openstack'
            ? 'infra/opentofu/modules/openstack-enterprise-range'
            : 'infra/opentofu/modules/alicloud-enterprise-range',
        primaryVpcCidr: vpcCidr,
        secondaryVpcCidrs: [],
      }),
    ),
  ) as ReturnType<typeof compileTemplateTopology>;
  return {
    name,
    topologyGraph: compiled.topologyGraph as unknown as Record<string, unknown>,
    topologySpec: compiled.topologySpec as RangeTemplateTopologySpec,
    scenarioTemplateSpec: compiled.scenarioTemplateSpec,
    compiledProvisionSpec: compiled.compiledProvisionSpec,
    compiledSpec: compiled.compiledSpec as RangeTemplateCompiledSpec,
  };
}

export function makeRangeInstanceFixture(overrides: Partial<RangeInstanceRecord> = {}): RangeInstanceRecord {
  const now = new Date();
  return {
    id: 'range-1',
    cloudWorkspaceId: 'ws-1',
    cloudProvider: 'alibaba_cloud',
    name: 'Range 1',
    createdBy: 'admin',
    creatorUserId: 'admin',
    ownerUserId: 'admin',
    templateId: 'tpl-1',
    sourceTemplateVersionId: null,
    templateNameSnapshot: 'Template 1',
    templateSlugSnapshot: 'template-1',
    templateVersionSnapshot: 'v1',
    templateModulePathSnapshot: 'infra/opentofu/modules/alicloud-enterprise-range',
    runtimeTopologyGraph: null,
    runtimeScenarioTemplateSpec: null,
    runtimeCompiledProvisionSpec: null,
    runtimeCredentials: null,
    draftTopologyGraph: null,
    draftTopologySpec: null,
    draftScenarioTemplateSpec: null,
    draftCompiledProvisionSpec: null,
    draftRevision: 0,
    draftUpdatedBy: null,
    draftUpdatedAt: null,
    status: 'running',
    instanceMode: 'range',
    singleInstanceBatchId: null,
    singleInstanceConfig: null,
    allocatedCidr: '10.70.0.0/16',
    accessEntry: null,
    resourceSummary: null,
    errorSummary: null,
    expiresAt: new Date(now.getTime() + 3_600_000),
    lastJobId: null,
    powerControl: null,
    teachingAttemptId: null,
    teachingPaperItemId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}
