import { compileTemplateTopology, type ScenarioGraphDraft } from '@aliyun-cyber-range/scenario-runtime/compiled';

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
  const image = opts.image ?? DEFAULT_FIXTURE_IMAGE;
  const privateIp = opts.privateIp ?? '10.70.10.10';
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

export function makeSimpleRangeGraph(opts: {
  image?: FixtureImageRef;
  vpcCidr?: string;
  subnetCidr?: string;
  hostId?: string;
  zoneKey?: string;
  privateIp?: string;
  imageId?: string;
  platformImageAssetId?: string;
  dnatPort?: number;
} = {}): ScenarioGraphDraft {
  const vpcCidr = opts.vpcCidr ?? '10.70.0.0/16';
  const prefix = vpcCidr.split('.').slice(0, 2).join('.');
  const hostId = opts.hostId ?? 'dmz-entry';
  const zoneKey = opts.zoneKey ?? 'dmz';
  const image: FixtureImageRef = opts.image ?? {
    id: opts.platformImageAssetId ?? DEFAULT_FIXTURE_IMAGE.id,
    imageId: opts.imageId ?? DEFAULT_FIXTURE_IMAGE.imageId,
    displayName: DEFAULT_FIXTURE_IMAGE.displayName,
  };
  const dnatPort = opts.dnatPort ?? 22;
  return {
    schemaVersion: '2.0.0',
    nodes: [
      { id: 'router-main', kind: 'router', label: 'VPC', routeRole: 'vpc', egressType: 'none', bindEip: false },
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
          dnatMappings: [{ key: 'entry-ssh', targetHostId: hostId, externalPort: dnatPort, internalPort: dnatPort, protocol: 'tcp' }],
        },
      },
      makeEcsNode({ id: hostId, label: 'Entry', zoneKey, privateIp: opts.privateIp ?? `${prefix}.10.10`, image }),
    ],
    edges: [
      { id: 'router-switch', fromNodeId: 'router-main', toNodeId: 'switch-dmz', relationType: 'manual' },
      { id: 'switch-entry', fromNodeId: 'switch-dmz', toNodeId: hostId, relationType: 'manual' },
    ],
  };
}

export function buildCompiledTemplatePayload(opts: {
  name?: string;
  slug?: string;
  vpcCidr?: string;
  cloudProvider?: 'alibaba_cloud' | 'openstack';
  image?: FixtureImageRef;
  graph?: ScenarioGraphDraft;
} = {}) {
  const name = opts.name ?? 'Template 1';
  const vpcCidr = opts.vpcCidr ?? '10.70.0.0/16';
  const cloudProvider = opts.cloudProvider ?? 'alibaba_cloud';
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
    id: overrides.id ?? 'range-1',
    cloudWorkspaceId: overrides.cloudWorkspaceId ?? 'ws-1',
    cloudProvider: overrides.cloudProvider ?? 'alibaba_cloud',
    name: overrides.name ?? 'Range 1',
    createdBy: overrides.createdBy ?? 'admin',
    creatorUserId: overrides.creatorUserId ?? 'admin',
    ownerUserId: overrides.ownerUserId ?? 'admin',
    templateId: overrides.templateId ?? 'tpl-1',
    sourceTemplateVersionId: overrides.sourceTemplateVersionId ?? null,
    templateNameSnapshot: overrides.templateNameSnapshot ?? 'Template 1',
    templateSlugSnapshot: overrides.templateSlugSnapshot ?? 'template-1',
    templateVersionSnapshot: overrides.templateVersionSnapshot ?? 'v1',
    templateModulePathSnapshot: overrides.templateModulePathSnapshot ?? 'infra/opentofu/modules/alicloud-enterprise-range',
    runtimeTopologyGraph: overrides.runtimeTopologyGraph ?? null,
    runtimeScenarioTemplateSpec: overrides.runtimeScenarioTemplateSpec ?? null,
    runtimeCompiledProvisionSpec: overrides.runtimeCompiledProvisionSpec ?? null,
    runtimeCredentials: overrides.runtimeCredentials ?? null,
    draftTopologyGraph: overrides.draftTopologyGraph ?? null,
    draftTopologySpec: overrides.draftTopologySpec ?? null,
    draftScenarioTemplateSpec: overrides.draftScenarioTemplateSpec ?? null,
    draftCompiledProvisionSpec: overrides.draftCompiledProvisionSpec ?? null,
    draftRevision: overrides.draftRevision ?? 0,
    draftUpdatedBy: overrides.draftUpdatedBy ?? null,
    draftUpdatedAt: overrides.draftUpdatedAt ?? null,
    status: overrides.status ?? 'running',
    instanceMode: overrides.instanceMode ?? 'range',
    singleInstanceBatchId: overrides.singleInstanceBatchId ?? null,
    singleInstanceConfig: overrides.singleInstanceConfig ?? null,
    allocatedCidr: overrides.allocatedCidr ?? '10.70.0.0/16',
    accessEntry: overrides.accessEntry ?? null,
    resourceSummary: overrides.resourceSummary ?? null,
    errorSummary: overrides.errorSummary ?? null,
    expiresAt: overrides.expiresAt ?? new Date(now.getTime() + 3_600_000),
    lastJobId: overrides.lastJobId ?? null,
    powerControl: overrides.powerControl ?? null,
    teachingAttemptId: overrides.teachingAttemptId ?? null,
    teachingPaperItemId: overrides.teachingPaperItemId ?? null,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
  };
}
