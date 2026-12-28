import { PlatformApiClient } from '../../../packages/platform-api-client/src/client';
import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import type { CreateIdempotentOperationInput, RangeInstanceRecord, RangeLaunchReceipt } from '../src/admin/admin.repository';
import * as imageCapacity from '../src/admin/aliyun-image-capacity';
import { syncRangeInstanceBillingLedger } from '../src/admin/billing-ledger-sync';
import { rangePackedImageArtifactSummaries } from '../src/admin/packed-image-diagnostic';
import { readPackedImageSourceSnapshots } from '../src/admin/packed-image-source-observation';
import { buildRangeChangeApproval, rangeDraftSourceDigest, rangeRuntimeIdentityDigest } from '../src/admin/range-draft-change-policy';
import { RangeInstanceNodeActionsService } from '../src/admin/range-instance-node-actions.service';
import { buildRangeRecoverySummary } from '../src/admin/range-instance-recovery';
import { RangeInstancesService } from '../src/admin/range-instances.service';
import { rangeLaunchBatches } from '../src/admin/range-launch-batches';
import { RangeTemplatesService } from '../src/admin/range-templates.service';
import { RangesController } from '../src/admin/ranges.controller';
import { SingleInstanceNetworkService } from '../src/admin/single-instance-network.service';
import { SingleInstancesController } from '../src/admin/single-instances.controller';
import { SingleInstancesService } from '../src/admin/single-instances.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { OperationControlService } from '../src/operations/operation-control.service';
import { buildEnterpriseProvisionPlan } from '../src/provisioning/enterprise-provision-plan';
import { OpenTofuRangeProvisioner } from '../src/provisioning/open-tofu-range-provisioner';
import { assertWorkspaceCanApply, type WorkspaceState } from '../src/provisioning/opentofu-state-evidence';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import { assertApprovedRangeUpdatePlan, preserveDeployedRangeHostFacts, type RangeChangeApproval } from '../src/provisioning/range-update-plan-safety';
import * as tencentScheduler from '../src/provisioning/tencent-cloud-zone-instance-scheduler';
import { teachingGraphFields } from '../src/teaching/teaching-topology-draft';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';
import { createTencentBillingProof } from './support/create-tencent-billing-fixture';
import { tencentPackBaselineFixture } from './support/tencent-pack-baseline-fixture';
import { compileTemplateTopology, type ScenarioGraphDraft, type TemplateAuthoringMetadata } from '@aliyun-cyber-range/scenario-runtime/compiled';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';

describe('range-instance-preview', () => {
const actor = { id: 'owner', role: 'user' as const };

const scope = { cloudWorkspaceId: 'template-copy-workspace', provider: 'alibaba_cloud' as const, accountUid: '1001', cloudAccountContextId: 'context-a' };

async function fixture(provider: 'alibaba_cloud' | 'tencent_cloud' = 'alibaba_cloud') {
 const repository = createMemoryAdminRepository();
 const actualScope = { ...scope, provider };
 const run = <T>(work: () => T) => runInCloudWorkspace(actualScope, work);
 const metadata: TemplateAuthoringMetadata = { name: 'Original', slug: 'original', version: 'v1', cloudProvider: provider, iacType: 'opentofu', modulePathOrRef: `infra/opentofu/modules/${provider === 'alibaba_cloud' ? 'alicloud' : 'tencentcloud'}-enterprise-range`, primaryVpcCidr: '10.0.0.0/16', defaultRegion: provider === 'alibaba_cloud' ? 'cn-hangzhou' : 'ap-nanjing', defaultZoneId: provider === 'alibaba_cloud' ? 'cn-hangzhou-h' : 'ap-nanjing-1' };
 return run(async () => {
  await repository.upsertImageSnapshots({ provider, accountUid: scope.accountUid, regionId: metadata.defaultRegion!, scope: 'public', snapshots: [{ imageId: 'img-entry', sourceImageName: 'Image', status: 'Available', isAvailable: true, lastSyncedAt: new Date() }] });
  const [snapshot] = await repository.listImageSnapshots({ imageId: 'img-entry' });
  const asset = await repository.collectPlatformImageAsset({ snapshotId: snapshot.id, displayName: 'Image', ownerUserId: actor.id, visibility: 'private' });
  const graph: ScenarioGraphDraft = { schemaVersion: '2.0.0', nodes: [
   { id: 'router', kind: 'router', label: 'Router', routeRole: 'vpc', egressType: 'none', bindEip: false },
   { id: 'switch', kind: 'switch', label: 'Switch', zoneKey: 'dmz', cidr: '10.0.1.0/24', purpose: 'public-entry', aclRules: [], nat: { snatEnabled: provider === 'tencent_cloud', dnatMappings: [{ key: 'ssh', targetHostId: 'entry', externalPort: 22, internalPort: 22, protocol: 'tcp' }] } },
   { id: 'entry', kind: 'ecs', label: 'Entry', zoneKey: 'dmz', role: 'entry', privateIp: '10.0.1.10', exposePublic: true, image: 'Image', imageId: 'img-entry', platformImageAssetId: asset.id, imageStrategy: { mode: 'fixed', imageId: 'img-entry' }, instanceTypeStrategy: { mode: 'auto' }, nics: [{ id: 'nic', switchId: 'switch', privateIp: '10.0.1.10', secondaryIps: [], securityGroupRules: [] }], networkInterfaces: [], dnatMappings: [], portGroups: [], initScript: '', customPassword: 'Legacy-Password!123' },
  ], edges: [{ id: 'a', fromNodeId: 'router', toNodeId: 'switch', relationType: 'manual' }, { id: 'b', fromNodeId: 'switch', toNodeId: 'entry', relationType: 'manual' }] };
  (graph as any).runtimeCredentials = { password: 'TopLevel-Runtime!123' }; (graph.nodes[2] as any).cloudInstanceId = 'i-annotated'; (graph.nodes[2] as any).nics[0].networkInterfaceId = 'eni-annotated';
  const compiled = JSON.parse(JSON.stringify(compileTemplateTopology(graph, metadata)));
  const source = await repository.createRangeTemplate({ ...compiled, name: 'Original', slug: 'original', version: 'v1', modulePathOrRef: metadata.modulePathOrRef, cloudProvider: provider, createdBy: 'author', ownerUserId: 'author', visibility: 'platform' });
  const instance = await repository.createRangeInstance({ name: 'Running', expiresAt: '2099-01-01T00:00:00Z', status: 'running', instanceMode: 'range', ownerUserId: actor.id, templateId: source.id, sourceTemplateVersionId: source.currentDraftVersionId, templateSlugSnapshot: 'original', templateVersionSnapshot: 'v1', templateModulePathSnapshot: metadata.modulePathOrRef, runtimeTopologyGraph: compiled.topologyGraph, runtimeScenarioTemplateSpec: compiled.scenarioTemplateSpec, runtimeCompiledProvisionSpec: compiled.compiledProvisionSpec, runtimeCredentials: { entry: { username: 'root', password: 'Runtime-Password!123' } }, resourceSummary: { mode: 'opentofu', vpcId: 'vpc-original', hostIds: { entry: 'i-original' }, executionContext: { provider, cloudAccountContextId: scope.cloudAccountContextId, cloudAccountUid: scope.accountUid, regionId: metadata.defaultRegion!, zoneId: metadata.defaultZoneId! } }, draftTopologyGraph: compiled.topologyGraph, draftTopologySpec: compiled.topologySpec, draftScenarioTemplateSpec: compiled.scenarioTemplateSpec, draftCompiledProvisionSpec: compiled.compiledProvisionSpec, draftRevision: 1 });
  const worker = { dispatch: jest.fn() };
  const system = { getExecutionAccountContext: jest.fn().mockResolvedValue({ provider, defaultRegion: metadata.defaultRegion, defaultZoneId: metadata.defaultZoneId, accountUid: scope.accountUid, cloudAccountContextId: scope.cloudAccountContextId, accountUidResolved: true }) };
  const service = new RangeInstancesService(repository, new RangeTemplatesService(repository, system as any), system as any, {} as any, worker as any);
  return { repository, source, instance, service, worker, run, asset, system };
 });
}

const payload = { expectedDraftRevision: 1 };

describe('preview-bound runtime apply', () => {
 it('returns expected changes without credentials or claiming an actual OpenTofu plan, then freezes approval in one job', async () => {
  const f = await fixture(); await f.run(async () => {
   const preview = await f.service.previewDraft(f.instance.id, payload, actor);
   expect(preview).toMatchObject({ kind: 'expected-topology-diff', addedHosts: [], deletedHosts: [], ruleChanges: [] });
   expect(preview.previewToken).toBeTruthy(); expect(preview.sourceDigest).toMatch(/^[A-Za-z0-9_-]{43}$/);
   expect(JSON.stringify(preview)).not.toMatch(/Runtime-Password|Legacy-Password|TopLevel-Runtime|runtimeCredentials|initScript/);
   expect(f.worker.dispatch).not.toHaveBeenCalled(); expect(await f.repository.listProvisionJobs()).toHaveLength(0);
   const job = await f.service.applyDraft(f.instance.id, { ...payload, previewToken: preview.previewToken }, actor);
   expect(job.topologySnapshot?.changeApproval).toMatchObject({ version: 1, addedHostKeys: [], deletedHostKeys: [] });
   expect(f.worker.dispatch).toHaveBeenCalledTimes(1); expect(f.worker.dispatch).toHaveBeenCalledWith(job.id);
   await expect(f.service.applyDraft(f.instance.id, { ...payload, previewToken: preview.previewToken }, actor)).rejects.toThrow();
   expect(await f.repository.listProvisionJobs()).toHaveLength(1);
  });
 });
 it.each(['revision', 'host-id', 'expiry', 'last-job', 'account', 'actor', 'expired-token'] as const)('rejects stale %s authorization before enqueuing or touching resources', async cause => {
  const f = await fixture(); await f.run(async () => {
   const preview = await f.service.previewDraft(f.instance.id, payload, actor);
   if (cause === 'revision') await f.repository.updateRangeInstance(f.instance.id, { draftRevision: 2 });
   if (cause === 'host-id') await f.repository.updateRangeInstance(f.instance.id, { resourceSummary: { ...f.instance.resourceSummary!, hostIds: { entry: 'i-replacement' } } });
   if (cause === 'expiry') await f.repository.updateRangeInstance(f.instance.id, { expiresAt: new Date('2098-01-01') });
   if (cause === 'last-job') await f.repository.updateRangeInstance(f.instance.id, { lastJobId: 'other-job' });
   if (cause === 'account') await f.repository.updateRangeInstance(f.instance.id, { resourceSummary: { ...f.instance.resourceSummary!, executionContext: { ...f.instance.resourceSummary!.executionContext!, cloudAccountUid: 'different' } } });
   if (cause === 'expired-token') { const actual = f.repository.getOperationConfirmationById.bind(f.repository); jest.spyOn(f.repository, 'getOperationConfirmationById').mockImplementation(async id => { const current = await actual(id); return current ? { ...current, expiresAt: new Date(0) } : null; }); }
   await expect(f.service.applyDraft(f.instance.id, { ...payload, previewToken: preview.previewToken }, cause === 'actor' ? { id: 'admin', role: 'admin' } : actor)).rejects.toThrow();
   expect(await f.repository.listProvisionJobs()).toHaveLength(0); expect(f.worker.dispatch).not.toHaveBeenCalled();
  });
 });
 it('rejects a source mutation after service checks at the atomic enqueue boundary', async () => {
  const f = await fixture(); await f.run(async () => {
   const preview = await f.service.previewDraft(f.instance.id, payload, actor);
   const enqueue = f.repository.applyRangeInstanceDraft.bind(f.repository);
   jest.spyOn(f.repository, 'applyRangeInstanceDraft').mockImplementation(async input => { await f.repository.updateRangeInstance(f.instance.id, { expiresAt: new Date('2098-01-01') }); return enqueue(input); });
   await expect(f.service.applyDraft(f.instance.id, { ...payload, previewToken: preview.previewToken }, actor)).rejects.toThrow();
   expect(await f.repository.listProvisionJobs()).toHaveLength(0);
   expect((await f.repository.getOperationConfirmationById(preview.previewToken))!.consumedAt).toBeNull();
  });
 });
 it('allows old disabled images for a rule-only update and never recreates an old host to regain availability', async () => {
  const f = await fixture(); await f.run(async () => {
   await f.repository.setPlatformImageAssetEnabled(f.asset.id, false);
   const graph = structuredClone(f.instance.runtimeTopologyGraph!) as unknown as ScenarioGraphDraft;
   const switchNode = graph.nodes.find(node => node.kind === 'switch')! as any;
   switchNode.aclRules = [{ key: 'deny', direction: 'inbound', protocol: 'tcp', portRange: '445/445', sourceCidr: '0.0.0.0/0', policy: 'drop', priority: 10 }];
   const compiled = JSON.parse(JSON.stringify(compileTemplateTopology(graph, { name: 'Original', slug: 'original', version: 'v1', cloudProvider: 'alibaba_cloud', iacType: 'opentofu', modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range', primaryVpcCidr: '10.0.0.0/16', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h' })));
   const saved = await f.service.saveDraft(f.instance.id, { expectedDraftRevision: 1, draftTopologyGraph: compiled.topologyGraph, draftTopologySpec: compiled.topologySpec, draftScenarioTemplateSpec: compiled.scenarioTemplateSpec, draftCompiledProvisionSpec: compiled.compiledProvisionSpec }, actor);
   const preview = await f.service.previewDraft(f.instance.id, { expectedDraftRevision: saved.draftRevision! }, actor);
   expect(preview.ruleChanges).toEqual([{ nodeId: 'switch', name: 'Switch', nodeKind: 'switch' }]);
   await expect(f.service.applyDraft(f.instance.id, { expectedDraftRevision: saved.draftRevision!, previewToken: preview.previewToken }, actor)).resolves.toMatchObject({ jobType: 'update' });
  });
 });
});

describe('runtime immutable identity policy', () => {
 it.each(['imageId', 'cpu', 'privateIp', 'initScript', 'customPassword', 'dns', 'nic-ip', 'nic-order', 'cidr'] as const)('blocks changing deployed %s', async field => {
  const f = await fixture(); const graph = structuredClone(f.instance.runtimeTopologyGraph!) as any; const host = graph.nodes.find((node: any) => node.kind === 'ecs');
  if (field === 'nic-ip') host.nics[0].privateIp = '10.0.1.12';
  else if (field === 'nic-order') host.nics.unshift({ ...host.nics[0], id: 'other-nic', privateIp: '10.0.1.11' });
  else if (field === 'cidr') graph.nodes.find((node: any) => node.kind === 'switch').cidr = '10.0.2.0/24';
  else host[field] = field === 'cpu' ? 8 : field === 'dns' ? { servers: ['10.0.1.2'], nicIds: ['nic'] } : 'different';
  expect(() => buildRangeChangeApproval(f.instance, { draftRevision: 1, topologyGraph: graph, topologySpec: {}, scenarioTemplateSpec: {}, compiledProvisionSpec: {}, compiledSpec: {}, templateModulePath: 'fixture' })).toThrow();
 });
 it('keeps runtime identity stable across claim bookkeeping and read-only DNS verification', async () => {
  const f = await fixture(); const original = rangeRuntimeIdentityDigest(f.instance);
  expect(rangeRuntimeIdentityDigest({ ...f.instance, lastJobId: 'new-update-job', status: 'running', draftRevision: 100, resourceSummary: { ...f.instance.resourceSummary!, dnsVerification: {} } })).toBe(original);
  expect(rangeDraftSourceDigest(f.instance, actor.id, scope.cloudWorkspaceId)).not.toBe(rangeDraftSourceDigest({ ...f.instance, lastJobId: 'changed' }, actor.id, scope.cloudWorkspaceId));
 });
 it('treats missing, null and empty ID maps alike while detecting newly observed native IDs', async () => {
  const f = await fixture(); const summary = { ...f.instance.resourceSummary! };
  delete summary.dataDiskIds;
  const before = { ...f.instance, resourceSummary: summary };
  const original = rangeRuntimeIdentityDigest(before);
  expect(rangeRuntimeIdentityDigest({ ...before, resourceSummary: { ...summary, dataDiskIds: {} } })).toBe(original);
  expect(rangeRuntimeIdentityDigest({ ...before, resourceSummary: { ...summary, dataDiskIds: null } })).toBe(original);
  expect(rangeRuntimeIdentityDigest({ ...before, resourceSummary: { ...summary, dataDiskIds: { 'entry:disk-added': 'disk-added' } } })).not.toBe(original);
 });
 it('describes explicit added/deleted hosts and removal of DNAT/SNAT as expected candidates', async () => {
  const f = await fixture(); const graph = structuredClone(f.instance.runtimeTopologyGraph!) as any;
  const host = graph.nodes.find((node: any) => node.kind === 'ecs'); host.id = 'new-host'; host.nics = [{ ...host.nics[0], id: 'new-nic', privateIp: '10.0.1.20' }]; host.privateIp = '10.0.1.20';
  const original = { ...f.instance, expiresAt: new Date('2099-01-01'), runtimeCompiledProvisionSpec: { dnatEntries: [{ key: 'entry-dnat' }], snatEntries: [{ key: 'entry-snat' }] } };
  const snapshot = { draftRevision: 1, topologyGraph: graph, topologySpec: {}, scenarioTemplateSpec: {}, compiledProvisionSpec: { dnatEntries: [], snatEntries: [] }, compiledSpec: {}, templateModulePath: 'fixture' };
  expect(buildRangeChangeApproval(original, snapshot)).toMatchObject({ addedHostKeys: ['new-host'], deletedHostKeys: ['entry'], allowDnatRemoval: true, allowSnatRemoval: true });
  expect(() => buildRangeChangeApproval({ ...original, expiresAt: new Date(0) }, snapshot)).toThrow('到期');
 });
});

describe('expected topology inventory preview', () => {
 it('includes added switches with their subnet instead of hiding network creation', async () => {
  const { expectedRangeChangeSummary } = await import('../src/admin/range-draft-change-policy');
  const f = await fixture();
  const newSwitch = { id: 'switch-new', kind: 'switch', label: '新增交换机', zoneKey: 'network-new', cidr: '10.0.20.0/24' };
  const graph = { ...f.instance.runtimeTopologyGraph, nodes: [...(f.instance.runtimeTopologyGraph!.nodes as any[]), newSwitch] };
  const preview = expectedRangeChangeSummary(f.instance, { topologyGraph: graph, draftRevision: 2 } as any, {
   version: 1, addedHostKeys: [], deletedHostKeys: [], runtimeIdentityDigest: 'runtime', topologyDigest: 'draft', allowDnatRemoval: false, allowSnatRemoval: false,
  });
  expect(preview.addedNetworks).toEqual([{ nodeId: 'switch-new', name: '新增交换机', zoneKey: 'network-new', cidr: '10.0.20.0/24' }]);
 });
});
});

describe('range-instance-recovery', () => {
function createRangeInstanceRecord(
  overrides: Partial<RangeInstanceRecord> = {},
): RangeInstanceRecord {
  return {
    id: 'range-1',
    name: '恢复实例',
    createdBy: 'admin',
    ownerUserId: null,
    instanceMode: 'range',
    singleInstanceConfig: null,
    templateId: 'template-1',
    sourceTemplateVersionId: null,
    templateNameSnapshot: null,
    templateSlugSnapshot: null,
    templateVersionSnapshot: null,
    templateModulePathSnapshot: null,
    runtimeTopologyGraph: null,
    runtimeScenarioTemplateSpec: null,
    runtimeCompiledProvisionSpec: null,
    runtimeCredentials: null,
    draftTopologyGraph: null,
    draftScenarioTemplateSpec: null,
    draftCompiledProvisionSpec: null,
    draftUpdatedBy: null,
    draftUpdatedAt: null,
    status: 'create_failed',
    allocatedCidr: null,
    cloudProvider: 'alibaba_cloud',
    accessEntry: null,
    resourceSummary: null,
    errorSummary: null,
    expiresAt: null,
    lastJobId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe('buildRangeRecoverySummary', () => {
  it('classifies capacity failures as retryable warnings', () => {
    const summary = buildRangeRecoverySummary({
      instance: createRangeInstanceRecord({
        id: 'range-1',
        name: '恢复实例 1',
        errorSummary: 'No saleable ECS instance type found',
        lastJobId: 'job-1',
      }),
      job: {
        id: 'job-1',
        rangeInstanceId: 'range-1',
        jobType: 'create',
        topologySnapshot: null,
        status: 'failed',
        triggeredBy: 'admin',
        startedAt: null,
        finishedAt: null,
        retryCount: 0,
        errorSummary: 'No saleable ECS instance type found',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      steps: [],
    });

    expect(summary).toEqual(
      expect.objectContaining({
        category: 'capacity',
        severity: 'warning',
        canRetry: true,
      }),
    );
  });

  it('classifies credential failures as non-retryable critical issues', () => {
    const summary = buildRangeRecoverySummary({
      instance: createRangeInstanceRecord({
        id: 'range-2',
        name: '恢复实例 2',
        errorSummary: 'Missing required OpenTofu setting: ALICLOUD_ACCESS_KEY',
        lastJobId: 'job-2',
      }),
      job: null,
      steps: [],
    });

    expect(summary).toEqual(
      expect.objectContaining({
        category: 'credentials',
        severity: 'critical',
        canRetry: false,
      }),
    );
  });
});
});

describe('range-instance-template-copy', () => {
const actor = { id: 'owner', role: 'user' as const };

const scope = { cloudWorkspaceId: 'template-copy-workspace', provider: 'alibaba_cloud' as const, accountUid: '1001', cloudAccountContextId: 'context-a' };

const scoped = <T>(work: () => T) => runInCloudWorkspace(scope, work);

async function fixture(provider: 'alibaba_cloud' | 'tencent_cloud' = 'alibaba_cloud', teaching = false) {
 const repository = createMemoryAdminRepository();
 const actualScope = { ...scope, provider };
 const run = <T>(work: () => T) => runInCloudWorkspace(actualScope, work);
 const metadata: TemplateAuthoringMetadata = { name: 'Original', slug: 'original', version: 'v1', cloudProvider: provider, iacType: 'opentofu', modulePathOrRef: `infra/opentofu/modules/${provider === 'alibaba_cloud' ? 'alicloud' : 'tencentcloud'}-enterprise-range`, primaryVpcCidr: '10.0.0.0/16', defaultRegion: provider === 'alibaba_cloud' ? 'cn-hangzhou' : 'ap-nanjing', defaultZoneId: provider === 'alibaba_cloud' ? 'cn-hangzhou-h' : 'ap-nanjing-1' };
 return run(async () => {
  await repository.upsertImageSnapshots({ provider, accountUid: scope.accountUid, regionId: metadata.defaultRegion!, scope: 'public', snapshots: [{ imageId: 'img-entry', sourceImageName: 'Image', status: 'Available', isAvailable: true, lastSyncedAt: new Date() }] });
  const [snapshot] = await repository.listImageSnapshots({ imageId: 'img-entry' });
  const asset = await repository.collectPlatformImageAsset({ snapshotId: snapshot.id, displayName: 'Image', ownerUserId: actor.id, visibility: 'private' });
  const graph: ScenarioGraphDraft = { schemaVersion: '2.0.0', nodes: [
   { id: 'router', kind: 'router', label: 'Router', routeRole: 'vpc', egressType: 'none', bindEip: false },
   { id: 'switch', kind: 'switch', label: 'Switch', zoneKey: 'dmz', cidr: '10.0.1.0/24', purpose: 'public-entry', aclRules: [], nat: { snatEnabled: provider === 'tencent_cloud', dnatMappings: [{ key: 'ssh', targetHostId: 'entry', externalPort: 22, internalPort: 22, protocol: 'tcp' }] } },
   { id: 'entry', kind: 'ecs', label: 'Entry', zoneKey: 'dmz', role: 'entry', privateIp: '10.0.1.10', exposePublic: true, image: 'Image', imageId: 'img-entry', platformImageAssetId: asset.id, imageStrategy: { mode: 'fixed', imageId: 'img-entry' }, instanceTypeStrategy: { mode: 'auto' }, nics: [{ id: 'nic', switchId: 'switch', privateIp: '10.0.1.10', secondaryIps: [], securityGroupRules: [] }], networkInterfaces: [], dnatMappings: [], portGroups: [], initScript: '', customPassword: 'Legacy-Password!123' },
  ], edges: [{ id: 'a', fromNodeId: 'router', toNodeId: 'switch', relationType: 'manual' }, { id: 'b', fromNodeId: 'switch', toNodeId: 'entry', relationType: 'manual' }] };
  (graph as any).runtimeCredentials = { password: 'TopLevel-Runtime!123' }; (graph.nodes[2] as any).cloudInstanceId = 'i-annotated'; (graph.nodes[2] as any).nics[0].networkInterfaceId = 'eni-annotated';
  const compiled = JSON.parse(JSON.stringify(compileTemplateTopology(graph, metadata)));
  const source = await repository.createRangeTemplate({ ...compiled, name: 'Original', slug: 'original', version: 'v1', modulePathOrRef: metadata.modulePathOrRef, cloudProvider: provider, createdBy: 'author', ownerUserId: 'author', visibility: 'platform' });
  const instance = await repository.createRangeInstance({ name: 'Running', status: 'running', instanceMode: 'range', ownerUserId: actor.id, ...(teaching ? { teachingAttemptId: 'round', teachingPaperItemId: 'item', expiresAt: new Date(Date.now() + 3600_000).toISOString() } : {}), templateId: source.id, sourceTemplateVersionId: source.currentDraftVersionId, templateSlugSnapshot: 'original', templateVersionSnapshot: 'v1', templateModulePathSnapshot: metadata.modulePathOrRef, runtimeTopologyGraph: compiled.topologyGraph, runtimeScenarioTemplateSpec: compiled.scenarioTemplateSpec, runtimeCompiledProvisionSpec: compiled.compiledProvisionSpec, runtimeCredentials: { entry: { username: 'root', password: 'Runtime-Password!123' } }, resourceSummary: { mode: 'opentofu', vpcId: 'vpc-original', hostIds: { entry: 'i-original' }, executionContext: { provider, cloudAccountContextId: scope.cloudAccountContextId, cloudAccountUid: scope.accountUid, regionId: metadata.defaultRegion!, zoneId: metadata.defaultZoneId! } }, draftTopologyGraph: compiled.topologyGraph, draftTopologySpec: compiled.topologySpec, draftScenarioTemplateSpec: compiled.scenarioTemplateSpec, draftCompiledProvisionSpec: compiled.compiledProvisionSpec, draftRevision: 1 });
  const worker = { dispatch: jest.fn() };
  const system = { getExecutionAccountContext: jest.fn().mockResolvedValue({ provider, defaultRegion: metadata.defaultRegion, defaultZoneId: metadata.defaultZoneId, accountUid: scope.accountUid, cloudAccountContextId: scope.cloudAccountContextId, accountUidResolved: true }) };
  const service = new RangeInstancesService(repository, new RangeTemplatesService(repository, system as any), system as any, {} as any, worker as any);
  return { repository, source, instance, service, worker, run, asset, system };
 });
}

describe('save runtime draft as new private template', () => {
 it('saves, previews, copies and writes back the authorized teaching draft while keeping advanced drafts protected', async () => {
  const f = await fixture('alibaba_cloud', true), operator = { id: 'author', role: 'user' as const, permissions: ['range.template.write'] };
  const binding = { classId: 'class', workspaceId: scope.cloudWorkspaceId, learnerId: actor.id, attemptId: 'round', paperItemId: 'item', deadline: f.instance.expiresAt!.toISOString() };
  const permit = { check: async () => ({ scope: binding, source: { provider: scope.provider, cloudAccountUid: scope.accountUid, cloudAccountContextId: scope.cloudAccountContextId,
    nodes: [{ key: 'entry', imageSource: { assetId: f.asset.id } }] } }), guard: () => async () => {}, templateAuthor: async () => {} };
  const ranges = new RangeInstancesService(f.repository, new RangeTemplatesService(f.repository, f.system as never), f.system as never, {} as never, f.worker as never,
    undefined, undefined, permit as never);
  const call = (action: Parameters<typeof ranges.teachingDraft>[3], body?: Parameters<typeof ranges.teachingDraft>[4]) => ranges.teachingDraft(operator, scope.cloudWorkspaceId, f.instance.id, action, body);
  const edits = teachingGraphFields(f.instance.runtimeTopologyGraph!);
  edits.nodes[0].label = '更新后的 VPC';
  await call('save', { expectedDraftRevision: 1, graph: edits });
  const preview = await call('preview', { expectedDraftRevision: 2 });
  if (!('previewToken' in preview) || !preview.previewToken) throw new Error('Missing authorized change preview');
  expect(JSON.stringify(preview)).not.toContain('Password!');
  const copyInput = { expectedDraftRevision: 2, expectedTemplateRevision: f.source.revision, name: '教学副本', requestId: 'a1234567-abcd-4abc-9abc-123456789012' };
  await expect(call('copy', copyInput)).rejects.toThrow('无权使用所选镜像');
  await f.run(() => f.repository.updatePlatformImageAsset(f.asset.id, { displayName: '教学镜像', visibility: 'platform' }));
  const copy = await call('copy', copyInput);
  if (!('templateId' in copy) || !copy.templateId) throw new Error('Missing copy');
  expect(JSON.stringify(await f.run(() => f.repository.getRangeTemplateById(copy.templateId!)))).not.toContain('Password!');
  expect(await call('sync', { expectedDraftRevision: 2, expectedTemplateRevision: f.source.revision })).toMatchObject({ templateId: f.source.id });
  await expect(call('apply', { expectedDraftRevision: 1, previewToken: preview.previewToken })).rejects.toThrow();
  expect(await call('apply', { expectedDraftRevision: 2, previewToken: preview.previewToken })).toHaveProperty('jobId');
  const changed = structuredClone(f.instance.runtimeTopologyGraph!); (changed.nodes as Record<string,unknown>[])[2].initScript = 'private author change';
  await f.run(() => f.repository.updateRangeInstance(f.instance.id, { status: 'running', draftTopologyGraph: changed, draftRevision: 3 }));
  await expect(call('discard', { expectedDraftRevision: 3 })).rejects.toThrow();
  await expect(call('save', { expectedDraftRevision: 3, graph: edits })).rejects.toThrow();
 });
 it.each(['alibaba_cloud', 'tencent_cloud'] as const)('preserves original %s template/version/instance and strips runtime credentials', async provider => {
  const f = await fixture(provider);
  await f.run(async () => {
   const before = await f.repository.getRangeInstanceById(f.instance.id);
   const original = await f.repository.getRangeTemplateById(f.source.id);
   const result = await f.service.saveAsNewTemplate(f.instance.id, { name: 'Copy', expectedDraftRevision: 1 }, actor, 'copy-1');
   const copy = await f.repository.getRangeTemplateById(result.templateId as string);
   expect(copy).toMatchObject({ name: 'Copy', ownerUserId: actor.id, createdBy: actor.id, visibility: 'private', revision: 1, currentPublishedVersionId: null, cloudProvider: provider });
   expect(copy!.id).not.toBe(f.source.id); expect(copy!.slug).not.toBe(f.source.slug);
   expect(copy!.versions).toHaveLength(1); expect(copy!.currentDraftVersion).toMatchObject({ status: 'draft' });
   expect(copy!.scenarioTemplateSpec).toMatchObject({ metadata: { name: 'Copy', slug: copy!.slug }, topology: { defaultRegion: provider === 'alibaba_cloud' ? 'cn-hangzhou' : 'ap-nanjing' } });
   for (const forbidden of ['Runtime-Password', 'Legacy-Password', 'vpc-original', 'i-original', 'runtimeCredentials', 'workspaceDir', 'customPassword', 'TopLevel-Runtime', 'i-annotated', 'eni-annotated']) expect(JSON.stringify(copy)).not.toContain(forbidden);
   expect(await f.repository.getRangeTemplateById(f.source.id)).toEqual(original);
   expect(await f.repository.getRangeInstanceById(f.instance.id)).toEqual(before);
   expect(f.worker.dispatch).not.toHaveBeenCalled();
   expect(f.system.getExecutionAccountContext).toHaveBeenCalledWith({ cloudAccountContextId: scope.cloudAccountContextId });
  });
 });
 it('keeps saved visual regions when copying the instance draft into a private template', async () => {
  const f = await fixture();
  const regions = [{ kind: 'manual', id: 'copy-area', title: '教学标注', color: '#247a51',
    borderStyle: 'dashed', fill: 'none', x: 12, y: 24, width: 200, height: 100 }];
  await f.run(async () => {
   await f.repository.updateRangeInstance(f.instance.id, { draftTopologyGraph: { ...f.instance.draftTopologyGraph, regions } });
   const result = await f.service.saveAsNewTemplate(f.instance.id, { name: 'Copy', expectedDraftRevision: 1 }, actor, 'copy-visual-regions');
   const copy = await f.repository.getRangeTemplateById(result.templateId as string);
   expect(copy?.currentDraftVersion?.topologyGraph?.regions).toEqual(regions);
   expect(f.worker.dispatch).not.toHaveBeenCalled();
  });
 });
 it('accepts the normal request workspace scope without an execution context field', async () => {
  const f = await fixture();
  const { cloudAccountContextId: _context, ...requestScope } = scope;
  await expect(runInCloudWorkspace(requestScope, () => f.service.saveAsNewTemplate(f.instance.id, { name: 'Copy', expectedDraftRevision: 1 }, actor, 'normal-scope'))).resolves.toMatchObject({ visibility: 'private' });
 });
 it('replays an uncertain response with the same key and rejects changed arguments', async () => {
  const f = await fixture(); await f.run(async () => {
   const payload = { name: 'Copy', expectedDraftRevision: 1 };
   const first = await f.service.saveAsNewTemplate(f.instance.id, payload, actor, 'stable');
   await f.repository.updateRangeInstance(f.instance.id, { draftRevision: 2, draftTopologyGraph: null });
   expect(await f.service.saveAsNewTemplate(f.instance.id, payload, actor, 'stable')).toEqual(first);
   expect(await f.repository.listRangeTemplates()).toHaveLength(2);
   await expect(f.service.saveAsNewTemplate(f.instance.id, { ...payload, name: 'Different' }, actor, 'stable')).rejects.toThrow('another request');
  });
 });
 it.each(['other-owner', 'stale', 'missing', 'wrong-account', 'disabled-image'] as const)('rejects %s without creating a template or job', async cause => {
  const f = await fixture(); await f.run(async () => {
   if (cause === 'missing') await f.repository.updateRangeInstance(f.instance.id, { draftTopologyGraph: null });
   if (cause === 'wrong-account') await f.repository.updateRangeInstance(f.instance.id, { resourceSummary: { mode: 'opentofu', executionContext: { provider: 'alibaba_cloud', cloudAccountContextId: 'different', cloudAccountUid: '1001', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h' } } });
   if (cause === 'disabled-image') await f.repository.setPlatformImageAssetEnabled(f.asset.id, false);
   await expect(f.service.saveAsNewTemplate(f.instance.id, { name: 'Copy', expectedDraftRevision: cause === 'stale' ? 2 : 1 }, cause === 'other-owner' ? { id: 'other', role: 'user' } : actor, 'rejected')).rejects.toThrow();
   expect(await f.repository.listRangeTemplates()).toHaveLength(1); expect(await f.repository.listProvisionJobs()).toHaveLength(0);
  });
 });
 it('rejects a changed default region for the same UID instead of exporting unusable images', async () => {
  const f = await fixture(); await f.run(async () => {
   f.system.getExecutionAccountContext.mockResolvedValue({ provider: 'alibaba_cloud', accountUid: scope.accountUid, accountUidResolved: true, cloudAccountContextId: 'beijing-context', defaultRegion: 'cn-beijing', defaultZoneId: 'cn-beijing-h' });
   await expect(f.service.saveAsNewTemplate(f.instance.id, { name: 'Copy', expectedDraftRevision: 1 }, actor, 'region-change')).rejects.toThrow('地域');
   expect(await f.repository.listRangeTemplates()).toHaveLength(1);
  });
 });
 it('atomically rejects source revision change after compilation', async () => {
  const f = await fixture(); await f.run(async () => {
   const create = f.repository.createRangeTemplateFromInstance.bind(f.repository);
   jest.spyOn(f.repository, 'createRangeTemplateFromInstance').mockImplementation(async input => { await f.repository.updateRangeInstance(f.instance.id, { draftRevision: 2 }); return create(input); });
   await expect(f.service.saveAsNewTemplate(f.instance.id, { name: 'Copy', expectedDraftRevision: 1 }, actor, 'race')).rejects.toThrow('changed');
   expect(await f.repository.listRangeTemplates()).toHaveLength(1);
  });
 });
 it('keeps workspace isolation even for administrators', async () => {
  const f = await fixture();
  await expect(runInCloudWorkspace({ ...scope, cloudWorkspaceId: 'other-workspace' }, () => f.service.saveAsNewTemplate(f.instance.id, { name: 'Copy', expectedDraftRevision: 1 }, { id: 'admin', role: 'admin' }, 'key'))).rejects.toThrow('not found');
 });
});
});

describe('range-instances-retry', () => {
describe('RangeInstancesService retry flow', () => {
  it('moves failed creates into history while keeping destroy failures in the active list', async () => {
    const repository = createMemoryAdminRepository();
    const service = new RangeInstancesService(
      repository,
      new RangeTemplatesService(repository),
      {} as never,
      {
        serialize: async <T>(handler: () => Promise<T>) => handler(),
        getPool: () => [],
        allocate: () => null,
      } as never,
      {
        dispatch: () => undefined,
      } as never,
    );

    const [running, failedCreate, failedDestroy, destroyed] = await Promise.all([
      repository.createRangeInstance({ name: 'running-range', status: 'running' }),
      repository.createRangeInstance({ name: 'failed-create-range', status: 'create_failed' }),
      repository.createRangeInstance({ name: 'failed-destroy-range', status: 'destroy_failed' }),
      repository.createRangeInstance({ name: 'destroyed-range', status: 'destroyed' }),
    ]);

    const administrator = { id: 'admin', role: 'admin' } as const;
    await expect(service.list(administrator, 'active', 'all')).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: running.id }),
        expect.objectContaining({ id: failedDestroy.id }),
      ]),
    );
    await expect(service.list(administrator, 'active', 'all')).resolves.not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: failedCreate.id }),
        expect.objectContaining({ id: destroyed.id }),
      ]),
    );
    await expect(service.list(administrator, 'history', 'all')).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: failedCreate.id, status: 'create_failed' }),
        expect.objectContaining({ id: destroyed.id, status: 'destroyed' }),
      ]),
    );
  });

  it('rejects starting a draft range without a future expiration time', async () => {
    const repository = createMemoryAdminRepository();
    const dispatched: string[] = [];
    const service = new RangeInstancesService(
      repository,
      new RangeTemplatesService(repository),
      {} as never,
      {
        serialize: async <T>(handler: () => Promise<T>) => handler(),
        getPool: () => [],
        allocate: () => null,
      } as never,
      {
        dispatch: (jobId: string) => dispatched.push(jobId),
      } as never,
    );
    const instance = await repository.createRangeInstance({
      name: 'unbounded-draft',
      templateId: 'missing-template',
      status: 'draft',
    });

    await expect(service.triggerCreate(instance.id, 'admin')).rejects.toThrow('到期时间');
    expect(dispatched).toEqual([]);
  });

  it('rejects retrying a failed range without a future expiration time', async () => {
    const repository = createMemoryAdminRepository();
    const dispatched: string[] = [];
    const service = new RangeInstancesService(
      repository,
      new RangeTemplatesService(repository),
      {} as never,
      {
        serialize: async <T>(handler: () => Promise<T>) => handler(),
        getPool: () => [],
        allocate: () => null,
      } as never,
      {
        dispatch: (jobId: string) => dispatched.push(jobId),
      } as never,
    );
    const instance = await repository.createRangeInstance({
      name: 'unbounded-retry',
      templateId: 'missing-template',
      status: 'create_failed',
    });

    await expect(service.triggerRetry(instance.id, 'admin')).rejects.toThrow('到期时间');
    expect(dispatched).toEqual([]);
  });

  it('rejects launching a range with an expiration time in the past', async () => {
    const repository = createMemoryAdminRepository();
    const dispatched: string[] = [];
    const service = new RangeInstancesService(
      repository,
      new RangeTemplatesService(repository),
      {} as never,
      {
        serialize: async <T>(handler: () => Promise<T>) => handler(),
        getPool: () => [],
        allocate: () => null,
      } as never,
      {
        dispatch: (jobId: string) => dispatched.push(jobId),
      } as never,
    );

    await expect(
      service.launch(
        {
          templateId: 'missing-template',
          name: 'expired-range',
          expiresAt: '2020-01-01T00:00:00.000Z',
        },
        { id: 'user-1', role: 'user' },
      ),
    ).rejects.toThrow('到期时间');
    expect(dispatched).toEqual([]);
  });

  it('blocks launching a legacy template that directly references an Alibaba Cloud image', async () => {
    const repository = createMemoryAdminRepository();
    const dispatched: string[] = [];
    const service = new RangeInstancesService(
      repository,
      new RangeTemplatesService(repository),
      {} as never,
      {
        serialize: async <T>(handler: () => Promise<T>) => handler(),
        getPool: () => [],
        allocate: () => null,
      } as never,
      {
        dispatch: (jobId: string) => dispatched.push(jobId),
      } as never,
    );
    const template = await repository.createRangeTemplate({
      name: 'Legacy image template',
      slug: 'legacy-image-template-service-spec',
      version: 'v1',
      createdBy: 'user-1',
      ownerUserId: 'user-1',
      modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
      topologySpec: {
        vpcCidr: '10.92.0.0/16',
        networkZones: [{ key: 'dmz', name: 'DMZ', purpose: 'public-entry', cidr: '10.92.10.0/24' }],
        hosts: [{ key: 'entry-host', name: '入口 ECS', zoneKey: 'dmz', role: 'entry', privateIp: '10.92.10.10' }],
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

    await expect(
      service.launch(
        {
          templateId: template.id,
          name: 'legacy-range',
          expiresAt: new Date(Date.now() + 30 * 24 * 3600_000).toISOString(),
        },
        { id: 'user-1', role: 'user' },
      ),
    ).rejects.toThrow('入口 ECS 请选择镜像');
    expect(dispatched).toEqual([]);
  });

  it('creates a retry job and resets a failed create instance back to pending_create', async () => {
    const repository = createMemoryAdminRepository();
    const cidrPoolService = {
      serialize: async <T>(handler: () => Promise<T>) => handler(),
      getPool: () => [],
      allocate: () => null,
    };
    const dispatched: string[] = [];
    const provisioningWorkerService = {
      dispatch: (jobId: string) => {
        dispatched.push(jobId);
      },
    };

    await repository.upsertImageSnapshots({
      provider: 'alibaba_cloud',
      accountUid: null,
      regionId: 'cn-hangzhou',
      scope: 'custom',
      snapshots: [
        {
          imageId: 'm-retry-image',
          sourceImageName: 'Retry image',
          status: 'Available',
          isAvailable: true,
          lastSyncedAt: new Date('2026-07-21T00:00:00.000Z'),
        },
      ],
    });
    const [imageSnapshot] = await repository.listImageSnapshots({
      provider: 'alibaba_cloud',
      accountUid: null,
      regionId: 'cn-hangzhou',
      scope: 'custom',
      imageId: 'm-retry-image',
    });
    const imageAsset = await repository.collectPlatformImageAsset({
      snapshotId: imageSnapshot!.id,
      displayName: 'Retry image',
      visibility: 'platform',
    });
    const service = new RangeInstancesService(
      repository,
      new RangeTemplatesService(repository),
      {} as never,
      cidrPoolService as never,
      provisioningWorkerService as never,
    );

    const template = await repository.createRangeTemplate({
      name: 'Retry Template',
      slug: 'retry-template-service-spec',
      version: 'v1',
      modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
      topologySpec: {
        vpcCidr: '10.90.0.0/16',
        networkZones: [
          { key: 'dmz', name: 'DMZ', purpose: 'public-entry', cidr: '10.90.10.0/24', isPublicEntry: true },
          { key: 'office', name: 'Office', purpose: 'user-workstations', cidr: '10.90.20.0/24' },
          { key: 'server', name: 'Server', purpose: 'application-servers', cidr: '10.90.30.0/24' },
        ],
        hosts: [
          { key: 'dmz-entry', name: 'DMZ Entry', zoneKey: 'dmz', role: 'entry', privateIp: '10.90.10.10', exposePublic: true },
          { key: 'office-client', name: 'Office Client', zoneKey: 'office', role: 'workstation', privateIp: '10.90.20.10' },
          { key: 'server-app', name: 'Server App', zoneKey: 'server', role: 'app', privateIp: '10.90.30.10' },
        ],
        publicEntry: { hostKey: 'dmz-entry', protocols: [{ protocol: 'ssh', port: 22 }] },
      },
      topologyGraph: {
        schemaVersion: '2.0.0',
        nodes: ['dmz-entry', 'office-client', 'server-app'].map((id) => ({
          id,
          kind: 'ecs',
          label: id,
          platformImageAssetId: imageAsset.id,
          image: imageAsset.displayName,
          imageName: imageAsset.displayName,
          imageId: imageAsset.imageId,
          imageStrategy: { mode: 'fixed', imageId: imageAsset.imageId },
        })),
        edges: [],
      },
    });
    await repository.publishRangeTemplateToPlatform(template.id, template.revision);

    const instance = await repository.createRangeInstance({
      name: '重试实例',
      templateId: template.id,
      status: 'create_failed',
      allocatedCidr: '10.90.0.0/16',
      errorSummary: 'OpenTofu plan failed',
      expiresAt: '2030-07-22T00:00:00.000Z',
    });
    const failedJob = await repository.createProvisionJob({
      rangeInstanceId: instance.id,
      jobType: 'create',
      triggeredBy: 'admin',
    });
    await repository.updateProvisionJob(failedJob.id, {
      status: 'failed',
      retryCount: 0,
      errorSummary: 'OpenTofu plan failed',
    });
    await repository.updateRangeInstance(instance.id, {
      lastJobId: failedJob.id,
    });

    const retryJob = await service.triggerRetry(instance.id, 'admin');

    expect(retryJob).toEqual(
      expect.objectContaining({
        rangeInstanceId: instance.id,
        jobType: 'retry',
        status: 'pending',
        retryCount: 1,
      }),
    );

    await expect(repository.getRangeInstanceById(instance.id)).resolves.toEqual(
      expect.objectContaining({
        id: instance.id,
        status: 'pending_create',
        errorSummary: null,
        lastJobId: retryJob.id,
      }),
    );
    expect(dispatched).toEqual([retryJob.id]);

    await repository.updateRangeInstance(instance.id, {
      status: 'create_failed',
      errorSummary: 'OpenTofu apply partially created cloud resources',
    });

    await expect(service.triggerDestroy(instance.id, 'admin')).rejects.toThrow('active operation');
    await repository.updateProvisionJob(retryJob.id, { status: 'failed', finishedAt: new Date() });
    const destroyJob = await service.triggerDestroy(instance.id, 'admin');

    expect(destroyJob).toEqual(
      expect.objectContaining({
        rangeInstanceId: instance.id,
        jobType: 'destroy',
        status: 'pending',
      }),
    );
    await expect(repository.getRangeInstanceById(instance.id)).resolves.toEqual(
      expect.objectContaining({
        id: instance.id,
        status: 'pending_destroy',
        lastJobId: destroyJob.id,
      }),
    );
    expect(dispatched).toEqual([retryJob.id, destroyJob.id]);
  });
});
});

describe('range-launch-batches', () => {
const batch = '6c305d42-78f1-4f81-bdef-040c31f44586';

const scope = { cloudWorkspaceId: 'workspace-a', provider: 'alibaba_cloud' as const, accountUid: 'fixture-account' };

function instance(index: number, overrides: Partial<RangeInstanceRecord> = {}): RangeInstanceRecord {
  return { id: `range-${index}`, cloudWorkspaceId: scope.cloudWorkspaceId, ownerUserId: 'owner-a', instanceMode: 'range',
    name: `批量靶场-${index}`, templateId: 'template-a', status: 'running', ...overrides } as RangeInstanceRecord;
}

function receipt(index: number, overrides: Partial<RangeLaunchReceipt> = {}): RangeLaunchReceipt {
  return { cloudWorkspaceId: scope.cloudWorkspaceId, actorUserId: 'owner-a', rangeInstanceId: `range-${index}`,
    idempotencyKey: `${batch}-${index}`, ...overrides };
}

describe('range batch membership from durable launch receipts', () => {
  it('recognizes existing batches across active/history views without grouping by time', () => {
    const result = rangeLaunchBatches([instance(1), instance(2, { status: 'destroyed' })], [receipt(2), receipt(1)]);
    expect(result.get('range-1')).toMatchObject({ name: '批量靶场', index: 1, quantity: 2 });
    expect(result.get('range-2')).toMatchObject({ id: result.get('range-1')!.id, index: 2, quantity: 2 });
  });
  it('does not infer membership from names or standalone request keys', () => {
    expect(rangeLaunchBatches([instance(1), instance(2)], []).size).toBe(0);
    expect(rangeLaunchBatches([instance(1)], [receipt(1, { idempotencyKey: batch })]).size).toBe(0);
  });
  it.each([
    { actorUserId: 'other-owner' }, { cloudWorkspaceId: 'other-space' },
    { idempotencyKey: `${batch}-0` }, { idempotencyKey: `${batch}-100` }, { idempotencyKey: 'arbitrary-key-1' },
  ])('rejects unproven receipt identity: %p', changes => {
    expect(rangeLaunchBatches([instance(1)], [receipt(1, changes)]).size).toBe(0);
  });
  it.each([{ name: '另一个名字-2' }, { templateId: 'other-template' }, { name: '批量靶场-1' }])('leaves inconsistent groups standalone: %p', changes => {
    const records = [instance(1), instance(2, changes)];
    const receipts = changes.name === '批量靶场-1' ? [receipt(1), receipt(2, { idempotencyKey: `${batch}-1` })] : [receipt(1), receipt(2)];
    expect(rangeLaunchBatches(records, receipts).size).toBe(0);
  });
  it('keeps two owners with the same request prefix in separate batches', () => {
    const result = rangeLaunchBatches([instance(1), instance(2, { ownerUserId: 'owner-b' })], [receipt(1), receipt(2, { actorUserId: 'owner-b' })]);
    expect(result.get('range-1')!.id).not.toBe(result.get('range-2')!.id);
    expect(result.get('range-1')!.quantity).toBe(1);
  });
  it('does not count unsubmitted members or accept two receipts for the same instance', () => {
    expect(rangeLaunchBatches([instance(1)], [receipt(1)]).get('range-1')!.quantity).toBe(1);
    const other = receipt(1, { idempotencyKey: '7c305d42-78f1-4f81-bdef-040c31f44586-1' });
    expect(rangeLaunchBatches([instance(1)], [receipt(1), other]).size).toBe(0);
  });
  it('does not create range batches for single instances', () => {
    expect(rangeLaunchBatches([instance(1, { instanceMode: 'single' })], [receipt(1)]).size).toBe(0);
  });
});

describe('batch list integration and receipt visibility', () => {
  it('projects batch membership but never exposes keys or saved credentials, and preserves owner/view isolation', async () => {
    const repository = createMemoryAdminRepository();
    await runInCloudWorkspace(scope, async () => {
      const first = await repository.createRangeInstance({ name: '批量靶场-1', ownerUserId: 'owner-a', instanceMode: 'range', status: 'running', expiresAt: '2099-01-01T00:00:00Z' });
      const second = await repository.createRangeInstance({ name: '批量靶场-2', ownerUserId: 'owner-a', instanceMode: 'range', status: 'destroyed' });
      const foreign = await repository.createRangeInstance({ name: '他人的靶场', ownerUserId: 'owner-b', instanceMode: 'range', status: 'running' });
      for (const [index, record] of [first, second].entries()) {
        const operation = await repository.createIdempotentOperation({ actorUserId: 'owner-a', toolName: 'web_range_instance_launch',
          idempotencyKey: `${batch}-${index + 1}`, argumentsHash: 'fixture', operationId: `launch-${index}` });
        await repository.updateIdempotentOperation(operation.id, { status: 'succeeded', result: { id: record.id, runtimeCredentials: { host: { password: 'fixture-secret-not-public' } } } });
      }
      const service = new RangeInstancesService(repository, {} as never, {} as never, {} as never, {} as never);
      const active = await service.list({ id: 'owner-a', role: 'user' });
      expect(active.map(record => record.id)).toEqual([first.id]);
      expect(active[0].launchBatch).toMatchObject({ name: '批量靶场', quantity: 2, index: 1 });
      expect(active[0].expiresAt).toEqual(new Date('2099-01-01T00:00:00Z'));
      expect(JSON.stringify(active)).not.toContain('fixture-secret-not-public');
      expect(JSON.stringify(active)).not.toContain('idempotencyKey');
      const history = await service.list({ id: 'owner-a', role: 'user' }, 'history');
      expect(history[0].launchBatch!.id).toEqual(active[0].launchBatch!.id);
      expect((await service.list({ id: 'owner-b', role: 'user' })).map(record => record.id)).toEqual([foreign.id]);
    });
    expect(await runInCloudWorkspace({ ...scope, cloudWorkspaceId: 'workspace-b' }, () => repository.listRangeLaunchReceipts(['any-id']))).toEqual([]);
  });
  it('ignores failed intakes and receipts from other operations', async () => runInCloudWorkspace(scope, async () => {
    const repository = createMemoryAdminRepository();
    for (const toolName of ['web_range_instance_launch', 'web_single_instance_batch_launch']) {
      const op = await repository.createIdempotentOperation({ actorUserId: 'owner-a', toolName, idempotencyKey: `${batch}-1`, argumentsHash: 'fixture', operationId: toolName });
      await repository.updateIdempotentOperation(op.id, { status: toolName === 'web_range_instance_launch' ? 'failed' : 'succeeded', result: { id: 'range-1' } });
    }
    expect(await repository.listRangeLaunchReceipts(['range-1'])).toEqual([]);
  }));
});
});

describe('range-pack-source-observation', () => {
const account = { provider:'tencent_cloud',cloudAccountContextId:'fixture-context',accountUid:'100001',accountUidResolved:true,
  defaultRegion:'ap-shanghai',defaultZoneId:'ap-shanghai-1',accessKeyId:'synthetic-id',accessKeySecret:'synthetic-secret' };

async function fixture() {
  const repository = createMemoryAdminRepository();
  const source = await createTencentBillingProof(repository,{ownerUserId:'owner'});
  const summary = source.instance.resourceSummary!;
  // Use the production writer: it first emits an initial receipt with no attachments, then the completed inventory.
  for (const resourceSummary of [summary, { ...summary, diskOwnershipProofs: { 'disk-system': { instanceId: 'ins-owned', method: 'persisted' as const } } }]) {
    await syncRangeInstanceBillingLedger({ repository, instance: source.instance, regionId: 'ap-shanghai', cloudAccountUid: '100001',
      resourceSummary, sourceProvisionJobId: source.job.id, billingStartAt: source.instance.createdAt });
  }
  await repository.updateBillingLedgerResource(source.ledgers[0].id,{releasedAt:new Date()});
  const input = {id:'range-pack-artifact',cloudProvider:'tencent_cloud' as const,cloudAccountContextId:'fixture-context',cloudAccountUid:'100001',regionId:'ap-shanghai',ownerUserId:'owner',
    sourceRangeInstanceId:source.instance.id,sourceHostKey:'host',sourceInstanceId:'ins-owned',sourceDiskIds:['disk-system']};
  const artifact = await repository.createPackedImageArtifact({...input,sourceSnapshotBaseline:tencentPackBaselineFixture(input)});
  await repository.updatePackedImageArtifact(artifact.id,{status:'creating'});
  const instance = await repository.updateRangeInstance(source.instance.id,{instanceMode:'range',status:'destroyed',resourceSummary:null});
  const system = {getAccountContextById:jest.fn(async()=>account)};
  const service = new RangeInstancesService(repository,{} as never,system as never,{} as never,{} as never);
  jest.spyOn(service as any,'attachRecoverySummary').mockImplementation(async(value:unknown)=>value);
  jest.spyOn(service as any,'resolveNodeFacts').mockResolvedValue({nodeStatuses:null,nodeBillingTags:null});
  jest.spyOn(service as any,'resolveSourceTemplateRevision').mockResolvedValue(null);
  return {repository,source,instance,artifact,system,service};
}

afterEach(()=>jest.restoreAllMocks());

describe('destroyed Tencent range pack source observations',()=>{
  it('retains same-job historical proof and exposes empty source disk request receipts through the exact detail getter',async()=>{
    const f=await fixture();
    expect((await f.repository.listBillingLedgerResources()).find(row=>row.id===f.source.ledgers[0].id)!.tagsSnapshot).toEqual({});
    const fetch=jest.spyOn(globalThis,'fetch').mockImplementation(async(_url,options)=>{
      expect((options!.headers as Record<string,string>)['X-TC-Action']).toBe('DescribeSnapshots');
      expect(JSON.parse(options!.body as string).Filters).toEqual([{Name:'disk-id',Values:['disk-system']}]);
      return new Response(JSON.stringify({Response:{RequestId:'original-disk-receipt',TotalCount:0,SnapshotSet:[]}}));
    });
    const client=new PlatformApiClient({baseUrl:'https://platform.example',token:'synthetic-token',fetch:async(input,options)=>{
      expect(input).toBe(`https://platform.example/admin/ranges/${f.instance.id}`);expect(options?.method).toBe('GET');
      return new Response(JSON.stringify(await f.service.getById(f.instance.id,{id:'owner',role:'user'})));
    }});
    const view=await client.getRangeInstance(f.instance.id);
    expect(view.packedImageArtifacts).toEqual([expect.objectContaining({id:f.artifact.id,status:'creating',phase:'unknown'})]);
    expect(view.packSourceSnapshots).toEqual([expect.objectContaining({artifactId:f.artifact.id,status:'absent',ownership:'unconfirmed',sourceDisks:[expect.objectContaining({
      sourceDiskId:'disk-system',candidateSnapshots:[],evidence:[expect.objectContaining({action:'DescribeSnapshots',requestIds:['original-disk-receipt']})],
    })]})]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await f.repository.getPackedImageArtifact(f.artifact.id))!.status).toBe('creating');
  });
  it('denies foreign owner before any cloud observation',async()=>{
    const f=await fixture();const fetch=jest.spyOn(globalThis,'fetch');
    await expect(f.service.getById(f.instance.id,{id:'foreign',role:'user'})).rejects.toThrow('access denied');
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each(['cloudAccountContextId','cloudAccountUid','regionId','sourceInstanceId','sourceDiskIds','ownerUserId'])('rejects conflicting artifact %s even with a copied baseline',async field=>{
    const f=await fixture();const rows=await f.repository.listPackedImageArtifacts();
    jest.spyOn(f.repository,'listPackedImageArtifacts').mockResolvedValue(rows.map(row=>({...row,[field]:field==='sourceDiskIds'?['disk-foreign']:'foreign'})));
    expect(await rangePackedImageArtifactSummaries(f.instance,f.repository)).toEqual([]);
  });
  it('does not borrow another job inventory or turn a missing receipt into absence',async()=>{
    const f=await fixture();jest.spyOn(f.repository,'listProvisionJobStepLogs').mockImplementation(async()=>[{jobId:'foreign-job',status:'succeeded',stepName:'platform_billing_creation_inventory',message:'{}'}] as never);
    expect(await rangePackedImageArtifactSummaries(f.instance,f.repository)).toEqual([]);
    jest.restoreAllMocks();const summaries=await rangePackedImageArtifactSummaries(f.instance,f.repository);
    jest.spyOn(globalThis,'fetch').mockResolvedValue(new Response(JSON.stringify({Response:{TotalCount:0,SnapshotSet:[]}})));
    expect(await readPackedImageSourceSnapshots(summaries,f.system as never)).toEqual([expect.objectContaining({status:'unverified',ownership:'unconfirmed'})]);
  });
  it.each(['missing','null','foreign-instance','foreign-method','foreign-disk'])('rejects an incomplete/conflicting persisted disk attachment (%s), even with empty ledger tags',async kind=>{
    const f=await fixture();const logs=await f.repository.listProvisionJobStepLogs(f.source.job.id);
    const complete=JSON.parse(logs[1].message!);
    if(kind==='missing') delete complete.diskAttachments;
    else if(kind==='null') complete.diskAttachments['disk-system'].instanceId=null;
    else if(kind==='foreign-instance') complete.diskAttachments['disk-system'].instanceId='ins-other-host';
    else if(kind==='foreign-method') complete.diskAttachments['disk-system'].method='tags';
    else complete.resources=complete.resources.filter((row:{cloudResourceId:string})=>row.cloudResourceId!=='disk-system');
    jest.spyOn(f.repository,'listProvisionJobStepLogs').mockResolvedValue([logs[0],{...logs[1],message:JSON.stringify(complete)}]);
    expect(await rangePackedImageArtifactSummaries(f.instance,f.repository)).toEqual([]);
  });
  it('rejects missing/foreign sourceJob and provider/UID/workspace context without repairing empty-tag ledgers',async()=>{
    const f=await fixture();const original=f.repository.listBillingLedgerResources.bind(f.repository);
    for(const [field,value] of [['sourceProvisionJobId',null],['sourceProvisionJobId','other-job'],['cloudProvider','alibaba_cloud'],['cloudAccountUid','foreign'],['cloudWorkspaceId','foreign']] as Array<[string,string|null]>){
      jest.spyOn(f.repository,'listBillingLedgerResources').mockImplementation(async()=> (await original()).map(row=>({...row,[field]:value})) as never);
      expect(await rangePackedImageArtifactSummaries(f.instance,f.repository)).toEqual([]);
    }
    expect((await original()).find(row=>row.id===f.source.ledgers[0].id)!.tagsSnapshot).toEqual({});
  });
  it('does not stitch the CVM from an initial receipt to disks from another incomplete receipt',async()=>{
    const f=await fixture();const logs=await f.repository.listProvisionJobStepLogs(f.source.job.id),complete=JSON.parse(logs[1].message!);
    complete.resources=complete.resources.filter((row:{cloudResourceType:string})=>row.cloudResourceType!=='ecs');
    jest.spyOn(f.repository,'listProvisionJobStepLogs').mockResolvedValue([logs[0],{...logs[1],message:JSON.stringify(complete)}]);
    expect(await rangePackedImageArtifactSummaries(f.instance,f.repository)).toEqual([]);
  });
});
});

describe('range-recovery-intake', () => {
const scope = { cloudWorkspaceId: 'recovery-intake-a', provider: 'alibaba_cloud' as const, accountUid: '100001' };

const context = { user: { id: 'owner-a', username: 'owner-a', role: 'user' as const }, source: 'web' as const, oauthClientId: 'platform-web' };

const metadata = { requestId: 'request', idempotencyKey: 'original-recovery-key', confirmationId: null };

async function fixture() {
  const repository = createMemoryAdminRepository();
  const instance = await repository.createRangeInstance({ name: 'failed range', instanceMode: 'range', status: 'create_failed', ownerUserId: context.user.id });
  const service = new OperationControlService(repository);
  const operation = service.prepareRangeRecoveryIntake(context, metadata, instance.id, 'retry');
  const queue = async (intakeOperation: CreateIdempotentOperationInput) => {
    const job = await repository.queueRangeInstanceJob({ rangeInstanceId: instance.id, jobType: 'retry', triggeredBy: context.user.id,
      expectedStatus: 'create_failed', expectedOwnerUserId: context.user.id, nextStatus: 'pending_create', intakeOperation });
    if (!job) throw new ConflictException('Range state changed');
    return job;
  };
  const intake = (execute = queue) => service.executeRangeRecoveryIntake({ context, metadata, rangeInstanceId: instance.id, trigger: 'retry', execute });
  return { repository, instance, service, operation, queue, intake };
}

describe('durable range recovery intake', () => {
  it('keeps an unconfirmed lookup empty while validation is running and later associates its original job', async () => runInCloudWorkspace(scope, async () => {
    const f = await fixture();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const original = f.intake(async operation => { await gate; return f.queue(operation); });
    expect(await f.service.readRangeRecoveryIntake(f.operation)).toBeNull();
    release();
    const id = await original;
    expect(await f.service.readRangeRecoveryIntake(f.operation)).toMatchObject({ status: 'succeeded', result: { id } });
  }));

  it('never creates a second job for the same key even when the first job has already failed', async () => runInCloudWorkspace(scope, async () => {
    const f = await fixture();
    const id = await f.intake();
    await f.repository.updateProvisionJob(id, { status: 'failed' });
    await f.repository.updateRangeInstance(f.instance.id, { status: 'create_failed' });
    const validation = jest.fn().mockRejectedValue(new BadRequestException('expired since the first request'));
    await expect(f.intake(validation)).resolves.toBe(id);
    expect(validation).not.toHaveBeenCalled();
    expect(await f.repository.listProvisionJobs()).toHaveLength(1);
  }));

  it('keeps the receipt accepted after the actual worker failure finalizer and returns it from recovery GET', async () => runInCloudWorkspace(scope, async () => {
    const f = await fixture();
    const id = await f.intake();
    const claim = await f.repository.claimRangeProvisionJob(id, new Date());
    const instance = (await f.repository.getRangeInstanceById(f.instance.id))!;
    const worker = new ProvisioningWorkerService(f.repository, {} as never, {} as never) as unknown as {
      failJob: (job: NonNullable<typeof claim>, range: typeof instance, message: string) => Promise<void> };
    await worker.failJob(claim!, instance, 'fixture capacity failure');
    expect((await f.repository.getProvisionJobById(id))!.status).toBe('failed');
    expect(await f.service.readRangeRecoveryIntake(f.operation)).toMatchObject({ status: 'succeeded', result: { id } });
    await expect(f.intake()).resolves.toBe(id);
    const controller = new RangesController({
      getById: async () => f.repository.getRangeInstanceById(f.instance.id),
      getRecordedRecoveryJob: async () => f.repository.getProvisionJobById(id),
    } as never, {} as never, f.service);
    await expect(controller.recoveryStatus({ adminUser: context.user, authContext: context,
      headers: { 'x-idempotency-key': metadata.idempotencyKey } } as never, f.instance.id, 'retry'))
      .resolves.toEqual({ state: 'accepted', jobId: id });
    expect(await f.repository.listProvisionJobs()).toHaveLength(1);
  }));

  it('fences a delayed original handler after a same-key validation rejection', async () => runInCloudWorkspace(scope, async () => {
    const f = await fixture();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const original = f.intake(async operation => { await gate; return f.queue(operation); }).catch(error => error);
    await expect(f.intake(async () => { throw new BadRequestException('image became unavailable'); })).rejects.toThrow('image became unavailable');
    expect(await f.service.readRangeRecoveryIntake(f.operation)).toMatchObject({ status: 'failed', errorCode: 'HTTP_400' });
    release();
    expect(await original).toBeInstanceOf(ConflictException);
    expect(await f.repository.listProvisionJobs()).toHaveLength(0);
  }));

  it('keeps the accepted receipt after a response is lost and safely replays it', async () => runInCloudWorkspace(scope, async () => {
    const f = await fixture();
    jest.spyOn(f.service, 'audit').mockResolvedValueOnce({} as never).mockRejectedValueOnce(new Error('response lost')).mockResolvedValue({} as never);
    await expect(f.intake()).rejects.toThrow('response lost');
    const recorded = await f.service.readRangeRecoveryIntake(f.operation);
    expect(recorded).toMatchObject({ status: 'succeeded' });
    expect(await f.intake()).toBe(recorded!.result!.id);
    expect(await f.repository.listProvisionJobs()).toHaveLength(1);
  }));

  it('does not expose another actor or workspace receipt or bind the key to another range', async () => runInCloudWorkspace(scope, async () => {
    const f = await fixture();
    await f.intake();
    const otherActor = f.service.prepareRangeRecoveryIntake({ ...context, user: { ...context.user, id: 'owner-b' } }, metadata, f.instance.id, 'retry');
    expect(await f.service.readRangeRecoveryIntake(otherActor)).toBeNull();
    await expect(f.service.readRangeRecoveryIntake(f.service.prepareRangeRecoveryIntake(context, metadata, 'another-range', 'retry'))).rejects.toBeInstanceOf(ConflictException);
    await runInCloudWorkspace({ ...scope, cloudWorkspaceId: 'recovery-intake-b' }, async () => {
      expect(await f.service.readRangeRecoveryIntake(f.service.prepareRangeRecoveryIntake(context, metadata, f.instance.id, 'retry'))).toBeNull();
    });
  }));
});
});

describe('range-update-plan-safety', () => {
function fixture(tencent: boolean) {
  const account = { provider: tencent ? 'tencent_cloud' as const : 'alibaba_cloud' as const, accountUid: 'owned-account', cloudAccountContextId: 'owned-context', defaultRegion: tencent ? 'ap-nanjing' : 'cn-hangzhou', defaultZoneId: tencent ? 'ap-nanjing-1' : 'cn-hangzhou-h', accessKeyId: 'fixture', accessKeySecret: 'fixture' };
  const tags = { CloudProvider: account.provider, CloudAccountUid: account.accountUid, CloudAccountContextId: account.cloudAccountContextId, RangeInstanceId: 'range-owned', CreatedBy: 'cyber-range-platform', PlatformScope: 'user', PlatformUserId: 'owner' };
  const prior: Record<string, any> = { tags, region: account.defaultRegion, zone_id: account.defaultZoneId, resource_name_prefix: 'owned', vpc_cidr: '10.0.0.0/16', secondary_vpc_cidrs: [], network_zones: [{ key: 'main', cidr: '10.0.0.0/24', name: 'main' }], hosts: [{ key: 'old', name: 'Old', zone_key: 'main', private_ip: '10.0.0.10', instance_type: 'original-type', image_id: 'original-image', system_disk_size: 50, system_disk_type: 'CLOUD_PREMIUM', user_data: 'original bytes', terminate_at: '2026-12-10T00:00:00Z', creation_intent_id: 'old-intent' }], host_passwords: { old: 'Original123!' }, host_network_interfaces: [{ host_key: 'old', interfaces: [{ nic_id: 'nic-main', device_index: 0, zone_key: 'main', private_ip: '10.0.0.10' }] }], network_interfaces: [{ key: 'old-0', host_key: 'old', device_index: 0, zone_key: 'main', private_ip: '10.0.0.10', secondary_ips: [] }], security_group_rules: [], acls: [], nat_gateways: [], eips: [], snat_entries: [], dnat_entries: [], system_disk_size: 50, system_disk_category: 'cloud_essd', image_id: 'original-image', instance_type: 'original-type' };
  const names: Array<[string, string, string | null, string]> = tencent ? [
    ['tencentcloud_vpc','range',null,'vpc-owned'], ['tencentcloud_subnet','zones','main','subnet-owned'], ['tencentcloud_route_table','zones','main','rtb-owned'], ['tencentcloud_route_table_association','zones','main','assoc-owned'], ['tencentcloud_instance','hosts','old','ins-owned'], ['tencentcloud_security_group','nics','old-0','sg-owned'], ['tencentcloud_security_group_rule_set','nics','old-0','sg-owned'],
  ] : [ ['alicloud_vpc','range',null,'vpc-owned'], ['alicloud_vswitch','zones','main','vsw-owned'], ['alicloud_instance','hosts','old','i-owned'], ['alicloud_security_group','hosts','old','sg-owned'] ];
  const state: WorkspaceState = { lineage: 'owned-lineage', serial: 1, instances: names.map(([type, name, key, id]) => ({ address: `module.range.${type}.${name}${key === null ? '' : `[${JSON.stringify(key)}]`}`, type, module: 'module.range', tainted: false, attributes: { id, ...(type.includes('instance') ? { tags, availability_zone: account.defaultZoneId, image_id: 'original-image', instance_type: 'original-type', private_ip: '10.0.0.10', system_disk_size: 50, user_data: 'original bytes' } : type.includes('association') || type.includes('rule_set') ? {} : { tags }) } })) };
  const plan: any = { format_version: '1.2', terraform_version: '1.13.1', errored: false, complete: true, planned_values: { root_module: { child_modules: [{ address: 'module.range', resources: state.instances.map(resource => ({ address: resource.address, type: resource.type, mode: 'managed' })) }] } }, resource_changes: state.instances.map(resource => ({ address: resource.address, type: resource.type, mode: 'managed', change: { actions: ['no-op'], before: structuredClone(resource.attributes), after: structuredClone(resource.attributes), after_unknown: {} } })) };
  const approval: RangeChangeApproval = { version: 1, addedHostKeys: [], deletedHostKeys: [], runtimeIdentityDigest: 'a'.repeat(43), topologyDigest: 'b'.repeat(43), allowDnatRemoval: false, allowSnatRemoval: false };
  const knownResourceSummary = { mode:'opentofu' as const, executionContext:{provider:account.provider,cloudAccountUid:account.accountUid,cloudAccountContextId:account.cloudAccountContextId,regionId:account.defaultRegion,zoneId:account.defaultZoneId},vpcId:'vpc-owned',subnetIds:{main:tencent?'subnet-owned':'vsw-owned'},hostIds:{old:tencent?'ins-owned':'i-owned'},securityGroupIds:{[tencent?'old-0':'old']:'sg-owned'},...(tencent ? {routeTableIds:{main:'rtb-owned'}} : {}),natGatewayIds:{},eipAllocationIds:{},dnatEntryIds:{} };
  const input = { plan, state, priorVariables: prior, nextVariables: structuredClone(prior), approval, account, rangeInstanceId: 'range-owned', billingTags: tags, knownResourceSummary };
  return { ...input, input };
}

const vm = (f: ReturnType<typeof fixture>) => f.plan.resource_changes.find((resource: any) => resource.type.endsWith('_instance'));

describe.each([false, true])('approved runtime update safety, Tencent=%s', tencent => {
  it('rejects recreation of an original cloud-released host even when refresh plans the same logical address', () => {
    const f = fixture(tencent), original = vm(f);
    original.change.actions = ['create']; original.change.before = null; delete original.change.after.id; original.change.after_unknown = { id: true };
    expect(() => assertApprovedRangeUpdatePlan(f.input)).toThrow();
    expect(f.approval.addedHostKeys).toEqual([]);
  });
  it('refuses a network-only state when the original exact platform host inventory still exists', async () => {
    const f = fixture(tencent), dir = await fs.mkdtemp(path.join(os.tmpdir(), 'missing-host-state-'));
    const workspace = path.join(dir, f.rangeInstanceId); await fs.mkdir(workspace);
    await fs.writeFile(path.join(workspace, 'terraform.tfstate'), JSON.stringify({ version: 4, lineage: 'owned-lineage', serial: 2,
      resources: [{ module: 'module.range', mode: 'managed', type: tencent ? 'tencentcloud_vpc' : 'alicloud_vpc', name: 'range', instances: [{ attributes: { id: 'vpc-owned', tags: f.billingTags } }] }] }));
    const runner = { init: jest.fn(), plan: jest.fn(), apply: jest.fn(), destroy: jest.fn() };
    const provisioner = new OpenTofuRangeProvisioner({ projectRootDir: path.resolve(__dirname, '../../..'), workspacesRootDir: dir, runner: runner as any, env: {} }) as any;
    const applyStart = jest.fn();
    try {
      await expect(provisioner.prepareWorkspace({ rangeInstanceId: f.rangeInstanceId, templateModulePath: `infra/opentofu/modules/${tencent ? 'tencentcloud' : 'alicloud'}-enterprise-range`,
        runtimeConfig: f.account, knownResourceSummary: f.knownResourceSummary, requirePersistedState: true, onApplyStart: applyStart },
        { preserveWorkspaceState: true, requireRuntimePasswords: true })).rejects.toThrow('Original host state is missing');
      expect(runner.apply).not.toHaveBeenCalled(); expect(runner.destroy).not.toHaveBeenCalled(); expect(applyStart).not.toHaveBeenCalled();
      expect(JSON.parse(await fs.readFile(path.join(workspace, 'terraform.tfstate'), 'utf8')).serial).toBe(2);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
  it('accepts a complete same-identity no-op plan', () => expect(() => assertApprovedRangeUpdatePlan(fixture(tencent).input)).not.toThrow());
  it.each(['image_id','instance_type','system_disk_size','private_ip','user_data','password','availability_zone'])('rejects implicit VM change in %s', field => {
    const f = fixture(tencent); vm(f).change.actions = ['update']; vm(f).change.after[field] = 'changed';
    expect(() => assertApprovedRangeUpdatePlan(f.input)).toThrow('existing host configuration');
  });
  it.each([{actions:['delete','create']},{actions:['create','delete']},{actions:['create']},{actions:['delete']}])('rejects implicit VM action %j', ({actions}) => {
    const f = fixture(tencent); vm(f).change.actions = actions;
    expect(() => assertApprovedRangeUpdatePlan(f.input)).toThrow();
  });
  it('rejects absent, tainted or foreign native identity', () => {
    for (const mutation of [(f: any) => vm(f).change.before.id = 'foreign', (f: any) => f.state.instances.find((entry: any) => entry.type.endsWith('_instance')).tainted = true, (f: any) => f.priorVariables.tags.CloudAccountUid = 'other', (f: any) => vm(f).address = 'module.other.hosts["old"]']) {
      const f = fixture(tencent); mutation(f); expect(() => assertApprovedRangeUpdatePlan(f.input)).toThrow();
    }
  });
  it('rejects state identities that differ from the platform ledger even when state tags appear owned', () => {
    const f=fixture(tencent); f.knownResourceSummary.hostIds.old=tencent?'ins-other':'i-other'; expect(()=>assertApprovedRangeUpdatePlan(f.input)).toThrow('platform inventory');
  });
  it('rejects incomplete, deferred, duplicate or omitted resource actions', () => {
    for (const mutate of [(f: any) => f.plan.complete = false, (f: any) => f.plan.deferred_changes = [{}], (f: any) => f.plan.resource_changes.pop(), (f: any) => f.plan.resource_changes.push(f.plan.resource_changes[0]), (f: any) => f.plan.planned_values.root_module.child_modules[0].resources.push({address:'module.range.unknown.resource',mode:'managed'})]) {
      const f = fixture(tencent); mutate(f); expect(() => assertApprovedRangeUpdatePlan(f.input)).toThrow();
    }
  });
  it('retains the creation job and billing start on existing VMs across topology updates', () => {
    const f = fixture(tencent);
    const change = vm(f).change;
    change.actions = ['update'];
    Object.assign(change.before.tags, { PlatformCreateJobId: 'original-job', BillingStartAt: '2026-11-01' });
    Object.assign(change.after.tags, change.before.tags, { role: 'teaching' });
    expect(() => assertApprovedRangeUpdatePlan(f.input)).not.toThrow();
    for (const key of ['PlatformCreateJobId', 'BillingStartAt']) {
      const original = change.after.tags[key];
      change.after.tags[key] = 'replacement';
      expect(() => assertApprovedRangeUpdatePlan(f.input)).toThrow('billing origin');
      change.after.tags[key] = original;
    }
  });
  it('permits an explicit deleted host and its own security group, retaining VPC and subnet', () => {
    const f = fixture(tencent); f.approval.deletedHostKeys = ['old']; f.nextVariables.hosts = []; f.nextVariables.host_network_interfaces = []; f.nextVariables.network_interfaces = [];
    const deleting = f.plan.resource_changes.filter((entry: any) => ['alicloud_instance','tencentcloud_instance','alicloud_security_group','tencentcloud_security_group','tencentcloud_security_group_rule_set'].includes(entry.type));
    for (const entry of deleting) { entry.change.actions = ['delete']; entry.change.after = null; }
    f.plan.planned_values.root_module.child_modules[0].resources = f.plan.planned_values.root_module.child_modules[0].resources.filter((entry: any) => !deleting.some((item: any) => item.address === entry.address));
    expect(() => assertApprovedRangeUpdatePlan(f.input)).not.toThrow();
    f.approval.deletedHostKeys = []; expect(() => assertApprovedRangeUpdatePlan(f.input)).toThrow('confirmed preview');
  });
  it('permits a new explicitly approved host and rejects extra hidden hosts', () => {
    const f = fixture(tencent); f.approval.addedHostKeys = ['new']; f.nextVariables.hosts.push({ ...f.nextVariables.hosts[0], key:'new', private_ip:'10.0.0.20' });
    const entries = tencent ? [['tencentcloud_instance','hosts','new'], ['tencentcloud_security_group','nics','new-0'], ['tencentcloud_security_group_rule_set','nics','new-0']] : [['alicloud_instance','hosts','new'],['alicloud_security_group','hosts','new']];
    if (tencent) f.nextVariables.network_interfaces.push({...f.nextVariables.network_interfaces[0],key:'new-0',host_key:'new',private_ip:'10.0.0.20'}); else f.nextVariables.host_network_interfaces.push({host_key:'new',interfaces:[{device_index:0,zone_key:'main',private_ip:'10.0.0.20'}]});
    for (const [type,name,key] of entries) { const address = `module.range.${type}.${name}[${JSON.stringify(key)}]`; f.plan.planned_values.root_module.child_modules[0].resources.push({address,type,mode:'managed'}); f.plan.resource_changes.push({address,type,mode:'managed',change:{actions:['create'],before:null,after:{tags:f.billingTags},after_unknown:{id:true}}}); }
    expect(() => assertApprovedRangeUpdatePlan(f.input)).not.toThrow();
    f.approval.addedHostKeys = []; expect(() => assertApprovedRangeUpdatePlan(f.input)).toThrow('confirmed preview');
  });
  it('rejects VPC/subnet replacements even when host deletion was approved', () => {
    const f = fixture(tencent); const entry = f.plan.resource_changes.find((resource: any) => resource.type === (tencent ? 'tencentcloud_subnet' : 'alicloud_vswitch')); entry.change.actions = ['delete','create'];
    expect(() => assertApprovedRangeUpdatePlan(f.input)).toThrow('replacement');
  });
  it('permits confirmed public-entry retirement but forbids implicit EIP/NAT replacement', () => {
    const f=fixture(tencent);
    f.priorVariables.nat_gateways=[{key:'shared',zone_key:'main'}]; f.priorVariables.eips=[{key:'dnat-eip',nat_key:'shared',bind_target_type:'nat_gateway',bind_target_key:'shared'}]; f.priorVariables.dnat_entries=[{key:'entry',nat_key:'shared',nat_gateway_key:'shared',eip_key:'dnat-eip',host_key:'old',backend_host_key:'old'}];
    Object.assign(f.knownResourceSummary,{natGatewayIds:{shared:tencent?'nat-owned':'ngw-owned'},eipAllocationIds:{'dnat-eip':'eip-owned'},dnatEntryIds:{entry:'dnat-owned'}});
    const records = tencent ? [['tencentcloud_nat_gateway','shared','shared','nat-owned'],['tencentcloud_eip','range','dnat-eip','eip-owned'],['tencentcloud_dnat','entry','entry','dnat-owned']] : [['alicloud_nat_gateway','gateways','shared','ngw-owned'],['alicloud_eip_address','addresses','dnat-eip','eip-owned'],['alicloud_eip_association','nat_targets','dnat-eip','assoc-eip-owned'],['alicloud_forward_entry','entries','entry','dnat-owned']];
    for(const [type,name,key,id] of records) { const address=`module.range.${type}.${name}[${JSON.stringify(key)}]`, attributes={id,...(!type.includes('association') && !type.includes('dnat') && !type.includes('forward_entry') ? {tags:f.billingTags} : {})}; f.state.instances.push({address,type,module:'module.range',tainted:false,attributes}); f.plan.resource_changes.push({address,type,mode:'managed',change:{actions:['delete'],before:attributes,after:null,after_unknown:{}}}); }
    expect(()=>assertApprovedRangeUpdatePlan(f.input)).toThrow('not confirmed');
    f.approval.allowDnatRemoval=true; expect(()=>assertApprovedRangeUpdatePlan(f.input)).not.toThrow();
    f.nextVariables.eips=structuredClone(f.priorVariables.eips); const eip=f.plan.resource_changes.find((record:any)=>record.type === (tencent ? 'tencentcloud_eip' : 'alicloud_eip_address')); eip.change.actions=['delete','create'];
    expect(()=>assertApprovedRangeUpdatePlan(f.input)).toThrow();
  });
  it.each(['replacement','callback'] as const)('rejects a real provisioner %s before apply or command intent and preserves prior completion evidence', async rejection => {
    const f = fixture(tencent), root = await fs.mkdtemp(path.join(os.tmpdir(), 'range-update-guard-'));
    const modulePath = tencent ? 'infra/opentofu/modules/tencentcloud-enterprise-range' : 'infra/module';
    const dir = path.join(root,'workspaces','range-owned'); await fs.mkdir(path.join(root,modulePath),{recursive:true}); await fs.mkdir(dir,{recursive:true});
    const resources = f.state.instances.map(resource => { const match = resource.address.match(/^module\.range\.([^.]+)\.([^\[]+)(?:\[(.*)\])?$/)!; return {mode:'managed',module:'module.range',type:match[1],name:match[2],instances:[{...(match[3] ? {index_key:JSON.parse(match[3])} : {}),attributes:resource.attributes}]}; });
    const originalState=JSON.stringify({version:4,lineage:f.state.lineage,serial:1,resources});
    const originalCompletion=JSON.stringify({version:1,addresses:f.state.instances.map(resource=>resource.address),createAddresses:[],priorIds:{},priorLineage:f.state.lineage});
    await fs.writeFile(path.join(dir,'terraform.tfstate'),originalState); await fs.writeFile(path.join(dir,'.range-apply-complete.json'),originalCompletion); await fs.writeFile(path.join(dir,'range.auto.tfvars.json'),JSON.stringify({...f.priorVariables,bootstrap_scripts:[]}));
    if (tencent) await fs.writeFile(path.join(dir,'tencent-range-identity.json'),JSON.stringify({provider:f.account.provider,cloudAccountContextId:f.account.cloudAccountContextId,cloudAccountUid:f.account.accountUid,regionId:f.account.defaultRegion,zoneId:f.account.defaultZoneId,rangeInstanceId:'range-owned'}));
    if(rejection==='replacement') vm(f).change.actions=['delete','create'];
    const runner = { init:jest.fn(async()=>({stdout:'',stderr:''})),plan:jest.fn(async()=>({stdout:'',stderr:''})),showPlan:jest.fn(async()=>f.plan),apply:jest.fn() };
    const provisioner = new OpenTofuRangeProvisioner({runner:runner as any,projectRootDir:root,workspacesRootDir:path.join(root,'workspaces')});
    jest.spyOn(provisioner as any,'buildVariables').mockResolvedValue({...f.nextVariables,bootstrap_scripts:[]}); jest.spyOn(provisioner as any,'buildRunnerEnv').mockResolvedValue({});
    const onApplyStart=jest.fn(async()=>{throw new Error('Controlled pre-apply expiry rejection');});
    try {
      await expect(provisioner.create({rangeInstanceId:'range-owned',templateModulePath:modulePath,allocatedCidr:null,runtimeConfig:f.account,runtimeCredentials:{old:{username:'root',password:'Original123!'}},billingTags:f.billingTags,knownResourceSummary:f.knownResourceSummary,preserveWorkspaceState:true,requirePersistedState:true,changeApproval:f.approval,onApplyStart,topologySpec:{vpcCidr:'10.0.0.0/16',networkZones:[{key:'main',name:'Main',purpose:'internal',cidr:'10.0.0.0/24'}],hosts:[{key:'old',name:'Old',zoneKey:'main',role:'entry',privateIp:'10.0.0.10'}],publicEntry:{hostKey:'old',protocols:[]}}})).rejects.toThrow(rejection==='replacement'?'replacement':'Controlled pre-apply expiry rejection');
      expect(runner.apply).not.toHaveBeenCalled(); expect(onApplyStart).toHaveBeenCalledTimes(rejection==='replacement'?0:1); await expect(fs.stat(path.join(dir,'.range-apply-started'))).rejects.toMatchObject({code:'ENOENT'});
      expect(await fs.readFile(path.join(dir,'terraform.tfstate'),'utf8')).toBe(originalState); expect(await fs.readFile(path.join(dir,'.range-apply-complete.json'),'utf8')).toBe(originalCompletion);
      await expect(assertWorkspaceCanApply(dir,true)).resolves.toMatchObject({lineage:f.state.lineage});
      const persisted = JSON.parse(await fs.readFile(path.join(dir,'range.auto.tfvars.json'),'utf8')); expect(persisted.hosts[0]).toEqual(f.priorVariables.hosts[0]);
    } finally { await fs.rm(root,{recursive:true,force:true}); }
  });
  it('freezes old image, type, disk, password, startup bytes, placement and creation intent while leaving new hosts new', () => {
    const f = fixture(tencent); const next = f.nextVariables; next.hosts[0] = {...next.hosts[0], image_id:'new-rendered-image',instance_type:'new-type',system_disk_size:200,user_data:'new-script',creation_intent_id:'new-intent'}; next.host_passwords.old = 'NewPassword123!'; next.zone_id = 'new-zone'; next.system_disk_size = 200; next.hosts.push({...next.hosts[0],key:'new',private_ip:'10.0.0.20'});
    const result = preserveDeployedRangeHostFacts(f.state,f.priorVariables,next,f.account);
    expect(result.hosts[0]).toEqual(f.priorVariables.hosts[0]); expect(result.host_passwords.old).toBe('Original123!'); expect(result.hosts[1].system_disk_size).toBe(200); expect(result.zone_id).toBe(f.account.defaultZoneId);
    if (!tencent) expect(result.system_disk_size).toBe(50);
  });
  it('rejects host movement or existing NIC drift rather than silently applying it', () => {
    for (const mutate of [(next:any) => next.hosts[0].private_ip='10.0.0.99', (next:any) => next.network_zones[0].cidr='10.0.9.0/24', (next:any) => next[tencent?'network_interfaces':'host_network_interfaces']=[]]) {
      const f = fixture(tencent); mutate(f.nextVariables); expect(() => preserveDeployedRangeHostFacts(f.state,f.priorVariables,f.nextVariables,f.account)).toThrow();
    }
  });
});

describe('only newly added hosts are resolved during runtime updates', () => {
  afterEach(() => jest.restoreAllMocks());
  const topology = {vpcCidr:'10.0.0.0/16',networkZones:[{key:'main',name:'Main',purpose:'internal',cidr:'10.0.0.0/24'}],hosts:[{key:'old',name:'Old',zoneKey:'main',role:'entry',privateIp:'10.0.0.10'},{key:'new',name:'New',zoneKey:'main',role:'server',privateIp:'10.0.0.20'}],publicEntry:{hostKey:'old',protocols:[]}};
  const graph = {nodes:[{id:'old',kind:'ecs',cpu:2,memory:4,imageId:'img-old'},{id:'new',kind:'ecs',cpu:2,memory:4,imageId:'img-new'}]};
  it('Alibaba selects only added hosts within the original zone and retains old image/type without availability queries', async () => {
    const capacity = jest.spyOn(imageCapacity, 'readAliyunImageSystemDisk').mockResolvedValue({ imageId: 'img-new', minimumSystemDiskSize: 40, requestId: 'capacity-receipt' });
    const f=fixture(false), resolver=jest.fn(async(_input:any)=> 'ecs.new-type'); const provisioner=new OpenTofuRangeProvisioner({enableZoneScheduling:false,availableInstanceTypeResolver:resolver,env:{OPENTOFU_INSTANCE_TYPE:'auto'}});
    f.account.defaultZoneId='cn-hangzhou-a';
    const result=await (provisioner as any).buildVariables({rangeInstanceId:'range-owned',templateModulePath:'infra/module',allocatedCidr:null,runtimeConfig:f.account,topologySpec:topology,topologyGraph:graph,runtimeCredentials:{old:{password:'Original123!'},new:{password:'NewPassword123!'}}},{requireRuntimePasswords:true,priorState:f.state,priorVariables:f.priorVariables});
    expect(capacity).toHaveBeenCalledTimes(1); expect(capacity).toHaveBeenCalledWith(expect.any(Object), 'img-new'); expect(resolver).toHaveBeenCalledTimes(1); expect(resolver.mock.calls[0][0]).toMatchObject({zoneId:'cn-hangzhou-h'}); expect(result.hosts.find((host:any)=>host.key==='old')).toMatchObject({image_id:'original-image',instance_type:'original-type'}); expect(result.zone_id).toBe('cn-hangzhou-h');
  });
  it('Tencent image disk floor is per new host; retired/old images are not queried', async () => {
    const f=fixture(true), select=jest.spyOn(tencentScheduler,'selectTencentHostInstanceTypes').mockResolvedValue({new:{instanceType:'S5.MEDIUM4',cpu:2}}), images=jest.spyOn(tencentScheduler,'assertTencentImagesAvailable').mockResolvedValue({'img-new':{minimumSystemDiskSize:200,architecture:'x86_64',isWindows:false}});
    f.priorVariables.hosts[0].image_id='img-retired';
    const provisioner=new OpenTofuRangeProvisioner({workspacesRootDir:'/tmp/no-runtime-fixture-workspace',env:{}});
    const input={rangeInstanceId:'range-owned',templateModulePath:'infra/opentofu/modules/tencentcloud-enterprise-range',allocatedCidr:null,runtimeConfig:f.account,topologySpec:topology,topologyGraph:graph,compiledSpec:{resources:graph.nodes.map(node=>({id:node.id,type:'host',config:node})),topology:{}},expiresAt:new Date(Date.now()+3600000).toISOString(),runtimeCredentials:{old:{username:'root',password:'Original123!'},new:{username:'root',password:'NewPassword123!'}},billingTags:{...f.billingTags,PlatformCreateJobId:'update-job'}};
    const plan=buildEnterpriseProvisionPlan({...input,compiledSpec:undefined});
    const result=await (provisioner as any).buildTencentVariables(input,plan,f.account,{requireRuntimePasswords:true,priorState:f.state,priorVariables:f.priorVariables});
    expect(select.mock.calls[0][1].map(host=>host.key)).toEqual(['new']); expect(images.mock.calls[0][1]).toEqual(['img-new']);
    expect(result.hosts.find((host:any)=>host.key==='old')).toMatchObject({system_disk_size:50,image_id:'img-retired',instance_type:'original-type'}); expect(result.hosts.find((host:any)=>host.key==='new')).toMatchObject({system_disk_size:200});
  });
});
});

describe('web-launch-idempotency.http', () => {
describe.each(['ranges', 'instances'])('Web %s launch durable intake', kind => {
  const workspace = { cloudWorkspaceId: 'workspace-a', provider: 'alibaba_cloud' as const, accountUid: 'account-a' };
  let app: any;
  let launch: jest.Mock;
  let repository: ReturnType<typeof createMemoryAdminRepository>;
  const payload = { name: 'same launch', templateId: 'template-a', quantity: 2 };
  const toolName = kind === 'ranges' ? 'web_range_instance_launch' : 'web_single_instance_batch_launch';
  beforeEach(async () => {
    repository = createMemoryAdminRepository();
    launch = jest.fn().mockResolvedValue(kind === 'ranges'
      ? { id: 'range-a', lastJobId: 'job-a', status: 'pending_create', runtimeCredentials: { host: { password: 'generated-secret' } } }
      : { batch: { id: 'batch-a' }, instances: [{ id: 'member-a', runtimeCredentials: { host: { password: 'generated-secret' } } }] });
    const module = await Test.createTestingModule({ controllers: [RangesController, SingleInstancesController], providers: [
      { provide: RangeInstancesService, useValue: { launch } }, { provide: SingleInstancesService, useValue: { launch } },
      { provide: RangeInstanceNodeActionsService, useValue: {} }, { provide: SingleInstanceNetworkService, useValue: {} },
      { provide: OperationControlService, useValue: new OperationControlService(repository) },
    ] }).overrideGuard(AdminAuthGuard).useValue({ canActivate(context: any) {
      const req = context.switchToHttp().getRequest();
      req.adminUser = { id: req.headers['x-test-user'] ?? 'alice', role: 'user' };
      req.authContext = { user: req.adminUser, source: 'web', oauthClientId: 'platform-web' };
      return true;
    } }).compile();
    app = module.createNestApplication();
    app.use((req: any, _res: any, next: () => void) => runInCloudWorkspace({ ...workspace, cloudWorkspaceId: req.headers['x-test-workspace'] ?? workspace.cloudWorkspaceId }, next));
    await app.init();
  });
  afterEach(async () => { await app.close(); });
  const post = (app: any, key = 'stable-request') => request(app.getHttpServer()).post(`/admin/${kind}/launch`).set('x-idempotency-key', key);

  it('replays the same accepted result after the original HTTP response is lost without retaining credentials', async () => {
    const accepted = await post(app).send(payload).expect(201);
    // The client discards the first response and submits the exact same logical request again.
    const retried = await post(app).send(payload).expect(201);
    expect(retried.body).toEqual(accepted.body);
    expect(launch).toHaveBeenCalledTimes(1);
    const saved = await runInCloudWorkspace(workspace, () => repository.getIdempotentOperation('alice', toolName, 'stable-request'));
    expect(saved?.result).toEqual(accepted.body);
    expect(JSON.stringify(saved)).not.toContain('generated-secret');
  });

  it('refuses missing keys and changed arguments before creating another resource', async () => {
    await request(app.getHttpServer()).post(`/admin/${kind}/launch`).send(payload).expect(400);
    await post(app).send(payload).expect(201);
    await post(app).send({ ...payload, quantity: 50 }).expect(409);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('reserves the key before execution and refuses a simultaneous duplicate', async () => {
    let finish!: (value: any) => void;
    let started!: () => void;
    const executing = new Promise<void>(resolve => { started = resolve; });
    launch.mockImplementationOnce(() => { started(); return new Promise(resolve => { finish = resolve; }); });
    const first = post(app).send(payload).then((response: any) => response);
    await executing;
    const concurrent = await post(app).send(payload).expect(409);
    expect(concurrent.body.code).toBe('OPERATION_IN_PROGRESS');
    finish({ id: 'accepted-a', status: 'pending_create' });
    expect((await first).status).toBe(201);
    await post(app).send(payload).expect(201);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('does not retry creation after a service exception with an unknown outcome', async () => {
    launch.mockRejectedValueOnce(new Error('response lost after intake'));
    await post(app).send(payload).expect(500);
    await post(app).send(payload).expect(409);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('replays the accepted receipt when the response fails after resource intake completed', async () => {
    const append = repository.appendOperationAuditEvent;
    jest.spyOn(repository, 'appendOperationAuditEvent').mockImplementationOnce(append)
      .mockRejectedValueOnce(new Error('audit persistence unavailable after intake'));
    await post(app).send(payload).expect(500);
    const response = await post(app).send(payload).expect(201);
    expect(kind === 'ranges' ? response.body.id : response.body.batch.id).toBe(kind === 'ranges' ? 'range-a' : 'batch-a');
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('isolates identical keys across platform users and cloud workspaces', async () => {
    await post(app).send(payload).expect(201);
    await post(app).set('x-test-user', 'bob').send(payload).expect(201);
    await post(app).set('x-test-workspace', 'workspace-b').send(payload).expect(201);
    expect(launch).toHaveBeenCalledTimes(3);
  });
});
});
