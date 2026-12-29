import { BadRequestException } from '@nestjs/common';
import { compileTemplateTopology, type ScenarioGraphDraft } from '@aliyun-cyber-range/scenario-runtime/compiled';

import type { RangeTemplateCompiledSpec, RangeTemplateRecord, RangeTemplateVersionRecord } from '../src/admin/admin-record.types';
import { RangeTemplatesService } from '../src/admin/range-templates.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { completeTemplatePayload } from './support/complete-template-payload';

function createDraftVersion(overrides: Partial<RangeTemplateVersionRecord> = {}): RangeTemplateVersionRecord {
  return {
    id: 'draft-1',
    templateId: 'template-1',
    version: 'v1',
    status: 'draft',
    modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
    topologySpec: {
      vpcCidr: '10.70.0.0/16',
      networkZones: [
        { key: 'dmz', name: 'DMZ', purpose: 'public-entry', cidr: '10.70.10.0/24', isPublicEntry: true },
        { key: 'office', name: 'Office', purpose: 'user-workstations', cidr: '10.70.20.0/24' },
      ],
      hosts: [
        { key: 'dmz-entry', name: 'DMZ Entry', zoneKey: 'dmz', role: 'entry', privateIp: '10.70.10.10', exposePublic: true },
        { key: 'office-client', name: 'Office Client', zoneKey: 'office', role: 'workstation', privateIp: '10.70.20.10' },
      ],
      publicEntry: { hostKey: 'dmz-entry', protocols: [{ protocol: 'ssh', port: 22 }] },
    },
    topologyGraph: null,
    scenarioTemplateSpec: null,
    compiledProvisionSpec: null,
    compiledSpec: {
      schemaVersion: '1.0.0',
      resources: [
        { id: 'switch-dmz', type: 'switch', provider: 'alibaba_cloud', config: { label: 'DMZ', zoneKey: 'dmz', cidr: '10.70.10.0/24', purpose: 'public-entry' } },
        { id: 'switch-office', type: 'switch', provider: 'alibaba_cloud', config: { label: 'Office', zoneKey: 'office', cidr: '10.70.20.0/24', purpose: 'user-workstations' } },
        { id: 'dmz-entry', type: 'host', provider: 'alibaba_cloud', config: { label: 'DMZ Entry', zoneKey: 'dmz', role: 'entry', privateIp: '10.70.10.10', exposePublic: true } },
        { id: 'office-client', type: 'host', provider: 'alibaba_cloud', config: { label: 'Office Client', zoneKey: 'office', role: 'workstation', privateIp: '10.70.20.10', exposePublic: false } },
      ],
      topology: { vpcCidr: '10.70.0.0/16', publicEntryHostKey: 'dmz-entry', networkZoneKeys: ['dmz', 'office'], hostKeys: ['dmz-entry', 'office-client'] },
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
    id: 'template-1', name: 'Enterprise Template', createdBy: 'admin', ownerUserId: null, description: null,
    slug: 'enterprise-template', version: 'v1', cloudProvider: 'alibaba_cloud', iacType: 'opentofu',
    modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
    topologySpec: null, topologyGraph: null, scenarioTemplateSpec: null, compiledProvisionSpec: null, compiledSpec: null,
    variableSchema: {}, outputSchema: {}, defaultNetworkPolicy: null, visibility: 'private', revision: 1,
    currentDraftVersionId: 'draft-1', currentPublishedVersionId: null,
    currentDraftVersion: createDraftVersion(), currentPublishedVersion: null, versions: [],
    createdAt: new Date('2026-06-25T00:00:00Z'), updatedAt: new Date('2026-06-25T00:00:00Z'),
    ...overrides,
  };
}

function createServiceHarness(template: RangeTemplateRecord) {
  const prisma = {
    platformImageAsset: {
      findUnique: jest.fn(async ({ where }: any) => where.id === 'asset-1' ? {
        id: 'asset-1', provider: template.cloudProvider, accountUid: null, enabled: true, visibility: 'platform',
        regionId: template.cloudProvider === 'tencent_cloud' ? 'ap-guangzhou' : 'cn-hangzhou', imageId: 'image-1', sourceSnapshotId: null, tags: [],
      } : null),
    },
    platformUser: { findMany: jest.fn(async () => []) },
    rangeTemplate: {
      findUnique: jest.fn(async () => template),
      create: jest.fn(async () => template),
    },
  };
  const adminTx = {
    createRangeTemplate: jest.fn<Promise<RangeTemplateRecord>, any[]>(async () => template),
    saveRangeTemplateTopology: jest.fn<Promise<RangeTemplateRecord>, any[]>(async () => template),
    updateRangeTemplateMetadata: jest.fn<Promise<RangeTemplateRecord>, any[]>(async () => template),
    publishRangeTemplateToPlatform: jest.fn<Promise<RangeTemplateRecord>, any[]>(async () => ({ ...template, visibility: 'platform', revision: template.revision + 1, currentPublishedVersionId: template.currentDraftVersionId })),
    unshareRangeTemplate: jest.fn<Promise<RangeTemplateRecord>, any[]>(async () => ({ ...template, visibility: 'private', revision: template.revision + 1, currentPublishedVersionId: null })),
  };
  return { prisma, adminTx, service: new RangeTemplatesService(prisma as any, undefined, adminTx as any) };
}

describe('RangeTemplatesService publish precheck', () => {
  const ownerUser = { id: 'owner-user', username: 'owner-user', role: 'user' as const };
  let imageSpy: jest.SpiedFunction<RangeTemplatesService['assertTemplateEcsImageSelections']>;

  beforeEach(() => {
    imageSpy = jest.spyOn(RangeTemplatesService.prototype, 'assertTemplateEcsImageSelections').mockResolvedValue('cn-hangzhou');
  });
  afterEach(() => imageSpy.mockRestore());

  it.each([
    ['alibaba_cloud', 'private'], ['tencent_cloud', 'private'],
    ['alibaba_cloud', 'snat'], ['tencent_cloud', 'snat'],
    ['alibaba_cloud', 'multiple-dnat'], ['tencent_cloud', 'multiple-dnat'],
  ] as const)('creates, saves and publishes a compiled %s %s topology', async (provider, mode) => {
    imageSpy.mockRestore();
    const source = createDraftVersion().topologySpec!;
    const graph = completeTemplatePayload(source).topologyGraph as unknown as ScenarioGraphDraft;
    for (const node of graph.nodes) {
      if (node.kind !== 'switch') continue;
      const host = source.hosts.find((c) => c.zoneKey === node.zoneKey)!;
      node.nat = {
        snatEnabled: mode !== 'private',
        dnatMappings: mode === 'multiple-dnat' ? [{ key: `${host.key}-ssh`, targetHostId: host.key, protocol: 'tcp', externalPort: node.zoneKey === 'dmz' ? 2222 : 2223, internalPort: 22 }] : [],
      };
    }
    const modulePathOrRef = `infra/opentofu/modules/${provider === 'tencent_cloud' ? 'tencentcloud' : 'alicloud'}-enterprise-range`;
    const payload = JSON.parse(JSON.stringify(compileTemplateTopology(graph, {
      name: 'Enterprise Template', slug: 'enterprise-template', version: 'v1', cloudProvider: provider,
      iacType: 'opentofu', primaryVpcCidr: source.vpcCidr, secondaryVpcCidrs: [], modulePathOrRef,
    }))) as ReturnType<typeof completeTemplatePayload>;
    const template = createTemplateRecord({ cloudProvider: provider, modulePathOrRef, ...payload, currentDraftVersion: createDraftVersion({ modulePathOrRef, ...payload }) });
    const { adminTx, service } = createServiceHarness(template);

    await runInCloudWorkspace({ cloudWorkspaceId: `${provider}-ws`, provider, accountUid: null }, async () => {
      await expect(service.create({ name: template.name, ...payload })).resolves.toMatchObject({ id: template.id });
      await expect(service.validateAndSave(template.id, { expectedRevision: template.revision, ...payload })).resolves.toMatchObject({ id: template.id });
      await expect(service.publishToPlatform(template.id, template.revision)).resolves.toMatchObject({ id: template.id });
    });

    const saved = adminTx.saveRangeTemplateTopology.mock.calls[0]![1];
    expect(saved.topologySpec.hosts.map((h: { exposePublic: boolean }) => h.exposePublic)).toEqual(mode === 'multiple-dnat' ? [true, true] : [false, false]);
    expect(saved.compiledProvisionSpec.dnatEntries).toHaveLength(mode === 'multiple-dnat' ? 2 : 0);
    if (mode === 'private') { expect(saved.compiledProvisionSpec.natGateways).toEqual([]); expect(saved.compiledProvisionSpec.eips).toEqual([]); }
    expect(adminTx.publishRangeTemplateToPlatform).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['dmz-entry', true, false], ['dmz-entry', false, true],
    ['office-client', true, false], ['office-client', false, true],
    ['dmz-entry', undefined, false], ['office-client', undefined, true],
  ] as const)('rejects %s public exposure changing from %s to %s in compiled resources', async (hostKey, declared, compiled) => {
    const draft = createDraftVersion();
    draft.topologySpec!.hosts.find((h) => h.key === hostKey)!.exposePublic = declared;
    (draft.compiledSpec as RangeTemplateCompiledSpec).resources.find((r) => r.id === hostKey)!.config.exposePublic = compiled;
    const { adminTx, service } = createServiceHarness(createTemplateRecord({ currentDraftVersion: draft }));
    const err = await service.publishToPlatform('template-1', 1).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toMatchObject({ message: expect.arrayContaining([`Compiled host resource public access mismatch for host ${hostKey}`]) });
    expect(adminTx.publishRangeTemplateToPlatform).not.toHaveBeenCalled();
  });

  it('validates save & publish preconditions (duplicate zone, CIDR/IP bounds, missing/conflicting compiled resources, unknown extended/NAT targets)', async () => {
    const base = createTemplateRecord({ ownerUserId: ownerUser.id });
    const { adminTx, service } = createServiceHarness(base);
    const saveInvalid = (topologySpec: any) =>
      service.validateAndSave(base.id, { topologySpec, topologyGraph: { schemaVersion: '2.0.0', nodes: [], edges: [] }, scenarioTemplateSpec: {}, compiledProvisionSpec: {}, compiledSpec: base.currentDraftVersion!.compiledSpec!, expectedRevision: 1 }, ownerUser);

    await expect(saveInvalid({ ...base.currentDraftVersion!.topologySpec!, networkZones: [base.currentDraftVersion!.topologySpec!.networkZones[0]!, { ...base.currentDraftVersion!.topologySpec!.networkZones[1]!, key: 'dmz' }] })).rejects.toThrow(BadRequestException);
    await expect(saveInvalid({ ...base.currentDraftVersion!.topologySpec!, networkZones: [{ ...base.currentDraftVersion!.topologySpec!.networkZones[0]!, cidr: '10.99.10.0/24' }, base.currentDraftVersion!.topologySpec!.networkZones[1]!] })).rejects.toThrow(BadRequestException);
    await expect(saveInvalid({ ...base.currentDraftVersion!.topologySpec!, hosts: [{ ...base.currentDraftVersion!.topologySpec!.hosts[0]!, privateIp: '10.70.99.10' }, base.currentDraftVersion!.topologySpec!.hosts[1]!] })).rejects.toThrow(BadRequestException);
    expect(adminTx.saveRangeTemplateTopology).not.toHaveBeenCalled();

    // Missing compiled nodes
    const baseCompiled = createDraftVersion().compiledSpec as RangeTemplateCompiledSpec;
    const missingDraft = createDraftVersion({ compiledSpec: { ...baseCompiled, resources: baseCompiled.resources.filter((r) => r.id === 'switch-dmz' || r.id === 'dmz-entry') } });
    const errMissing = await createServiceHarness(createTemplateRecord({ currentDraftVersion: missingDraft })).service.publishToPlatform('template-1', 1).catch((e) => e);
    expect((errMissing as BadRequestException).getResponse()).toMatchObject({ message: expect.arrayContaining(['Missing switch resource for network zone: office', 'Missing host resource for topology host: office-client']) });

    // Conflicting switch & host fields
    const conflictDraft = createDraftVersion();
    const conflictCompiled = conflictDraft.compiledSpec as RangeTemplateCompiledSpec;
    (conflictCompiled.resources[0]!.config as any).cidr = '10.70.99.0/24';
    Object.assign(conflictCompiled.resources[2]!.config, { zoneKey: 'dmz-alt', role: 'jumpbox', privateIp: '10.70.10.99', exposePublic: false });
    const errConflict = await createServiceHarness(createTemplateRecord({ currentDraftVersion: conflictDraft })).service.publishToPlatform('template-1', 1).catch((e) => e);
    expect((errConflict as BadRequestException).getResponse()).toMatchObject({ message: expect.arrayContaining([
      'Compiled switch resource cidr mismatch for zone dmz', 'Compiled host resource zoneKey mismatch for host dmz-entry',
      'Compiled host resource role mismatch for host dmz-entry', 'Compiled host resource privateIp mismatch for host dmz-entry',
    ]) });

    // Unknown extended network & SNAT/DNAT targets
    const extDraft = createDraftVersion({
      compiledSpec: {
        ...baseCompiled,
        resources: [
          ...baseCompiled.resources,
          { id: 'nat-o', type: 'nat_gateway', provider: 'alibaba_cloud', config: { label: 'NAT', zoneKey: 'ghost-zone', snatEnabled: true } },
          { id: 'eip-o', type: 'eip', provider: 'alibaba_cloud', config: { label: 'EIP', bindTargetType: 'nat_gateway', bindTargetKey: 'nat-missing', bandwidthMbps: 20 } },
          { id: 'acl-o', type: 'acl', provider: 'alibaba_cloud', config: { label: 'ACL', zoneKey: 'ghost-zone', direction: 'inbound', policy: 'allow', protocol: 'tcp', portRange: '3389/3389', sourceCidr: '0.0.0.0/0', priority: 1 } },
          { id: 'sg-o', type: 'security_group_rule', provider: 'alibaba_cloud', config: { label: 'SG', targetHostKey: 'ghost-host', direction: 'ingress', policy: 'accept', protocol: 'tcp', portRange: '22/22', sourceCidr: '0.0.0.0/0', priority: 1 } },
          { id: 'snat-o', type: 'snat_entry', provider: 'alibaba_cloud', config: { label: 'SNAT', natGatewayKey: 'ghost-nat', sourceZoneKey: 'ghost-zone', eipKey: 'ghost-eip' } },
          { id: 'dnat-o', type: 'dnat_entry', provider: 'alibaba_cloud', config: { label: 'DNAT', natGatewayKey: 'ghost-nat', eipKey: 'ghost-eip', backendHostKey: 'ghost-host', externalPort: 8080, internalPort: 80, protocol: 'tcp' } },
        ],
      },
    });
    const errExt = await createServiceHarness(createTemplateRecord({ currentDraftVersion: extDraft })).service.publishToPlatform('template-1', 1).catch((e) => e);
    expect((errExt as BadRequestException).getResponse()).toMatchObject({ message: expect.arrayContaining([
      'Compiled nat gateway references unknown network zone: ghost-zone',
      'Compiled EIP references unknown nat gateway target: nat-missing',
      'Compiled ACL references unknown network zone: ghost-zone',
      'Compiled security group rule references unknown host target: ghost-host',
      'Compiled SNAT entry references unknown nat gateway target: ghost-nat',
      'Compiled DNAT entry references unknown backend host target: ghost-host',
    ]) });
  });

  it('publishes without legacy compiledSpec when compiledProvisionSpec is present and preserves published state on metadata-only edits', async () => {
    const compiled = compileTemplateTopology(completeTemplatePayload(createDraftVersion().topologySpec!).topologyGraph as unknown as ScenarioGraphDraft, {
      name: 'Enterprise Template', slug: 'enterprise-template', version: 'v1', cloudProvider: 'alibaba_cloud', iacType: 'opentofu',
      primaryVpcCidr: '10.70.0.0/16', secondaryVpcCidrs: [], modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
    });
    const tpl = createTemplateRecord({
      currentDraftVersion: createDraftVersion({ compiledSpec: null, scenarioTemplateSpec: compiled.scenarioTemplateSpec as any, compiledProvisionSpec: compiled.compiledProvisionSpec as any, topologySpec: compiled.topologySpec as any }),
    });
    const { adminTx, service } = createServiceHarness(tpl);
    await expect(service.publishToPlatform(tpl.id, 1)).resolves.toMatchObject({ status: 'published', revision: 2 });
    expect(adminTx.publishRangeTemplateToPlatform).toHaveBeenCalledWith(tpl.id, 1);

    const published = createTemplateRecord({ visibility: 'platform', currentPublishedVersionId: 'draft-1', currentPublishedVersion: createDraftVersion({ status: 'published' }) });
    const h2 = createServiceHarness(published);
    await expect(h2.service.updateMetadata(published.id, { name: 'Renamed', expectedRevision: 1 })).resolves.toMatchObject({ status: 'published' });
    await expect(h2.service.returnToPrivate(published.id, 1)).resolves.toMatchObject({ status: 'private', revision: 2 });
  });
});
