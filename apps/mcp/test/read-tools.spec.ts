import { describe, expect, it, vi } from 'vitest';
import { PlatformApiClient, PlatformApiError } from '@aliyun-cyber-range/platform-api-client';
import type { ScenarioGraphDraft } from '@aliyun-cyber-range/scenario-runtime';

import { createToolRegistry } from '../src/server';
import { createClientStub as createBaseClientStub } from './support/platform-client-stub';

const authoringGraph: ScenarioGraphDraft = {
  schemaVersion: '2.0.0',
  nodes: [
    { id: 'router-main', kind: 'router', label: '主 VPC', routeRole: 'vpc', egressType: 'none', bindEip: false },
    {
      id: 'switch-dmz', kind: 'switch', label: 'DMZ 交换机', zoneKey: 'dmz', cidr: '10.0.0.0/24', purpose: 'dmz',
      nat: { snatEnabled: true, dnatMappings: [{ key: 'nginx-80', targetHostId: 'ecs-nginx', externalPort: 80, internalPort: 80, protocol: 'tcp' }] },
      aclRules: [],
    },
    {
      id: 'ecs-nginx', kind: 'ecs', label: 'Nginx', zoneKey: 'dmz', role: 'web', privateIp: '10.0.0.10', exposePublic: false,
      image: 'img-nginx', imageId: 'img-nginx', platformImageAssetId: 'asset-nginx',
      dnatMappings: [], networkInterfaces: [], portGroups: [], initScript: '',
      imageStrategy: { mode: 'fixed', imageId: 'img-nginx' }, instanceTypeStrategy: { mode: 'auto' },
      nics: [{ id: 'nic-nginx', switchId: 'switch-dmz', privateIp: '10.0.0.10', secondaryIps: [], securityGroupRules: [{ key: 'http', direction: 'ingress', protocol: 'tcp', portRange: '80/80', sourceCidr: '0.0.0.0/0', policy: 'accept', priority: 1 }] }],
    },
  ],
  edges: [
    { id: 'router-to-switch-dmz', fromNodeId: 'router-main', toNodeId: 'switch-dmz', relationType: 'manual' },
    { id: 'switch-dmz-to-nginx', fromNodeId: 'switch-dmz', toNodeId: 'ecs-nginx', relationType: 'manual' },
  ],
};

const createAuthoringTemplate = (topologyGraph = authoringGraph) => ({
  id: 'tpl-1', name: 'Web DMZ', slug: 'web-dmz', version: '1.0.0', cloudProvider: 'alibaba_cloud',
  iacType: 'opentofu', modulePathOrRef: 'modules/enterprise-range', revision: 7, topologyGraph,
});

const withEcsMutated = (mutate: (node: any) => void) => {
  const g = structuredClone(authoringGraph);
  mutate(g.nodes.find((n) => n.kind === 'ecs')!);
  return g;
};

function createClientStub() {
  return {
    ...createBaseClientStub(),
    saveRangeTemplateTopology: vi.fn().mockResolvedValue({ id: 'tpl-1', revision: 8 }),
    listImageCatalog: vi.fn().mockResolvedValue({ snapshots: [{ id: 'snapshot-1' }], catalogItems: [] }),
    syncImageCatalog: vi.fn().mockResolvedValue({ snapshots: [{ id: 'snapshot-1' }], catalogItems: [] }),
    listImageImportJobs: vi.fn().mockResolvedValue({ items: [{ id: 'import-1', status: 'failed' }] }),
    listSingleInstances: vi.fn().mockResolvedValue({
      batches: [{ batch: { id: 'batch-1', name: 'batch-a' }, instances: [{ id: 'ins-1', name: 'ins-1', accessEntry: { publicIp: '1.1.1.1' }, runtimeCredentials: { 'single-ecs-1': { username: 'root', password: 'secret' } }, singleInstanceConfig: { hostKey: 'single-ecs-1', imageDisplayName: 'Ubuntu 24.04' } }] }],
      standaloneInstances: [{ id: 'ins-1' }],
    }),
    getSingleInstanceAccess: vi.fn().mockResolvedValue({ accessEntry: { publicIp: '1.1.1.1' }, runtimeCredentials: { 'single-ecs-1': { username: 'root', password: 'secret' } } }),
    getBillingSummary: vi.fn().mockResolvedValue({ totalPretaxAmount: 12.5 }),
    listBillingUsers: vi.fn().mockResolvedValue({ items: [{ userId: 'user-1', username: 'alice' }], page: 1, pageSize: 20, total: 1 }),
    listBillingUserGroups: vi.fn().mockResolvedValue({ items: [{ id: 'group-1' }], page: 1, pageSize: 20, total: 1 }),
    listBillingPlatformGroups: vi.fn().mockResolvedValue({ items: [{ id: 'group-2' }], page: 1, pageSize: 20, total: 1 }),
    listBillingUserItems: vi.fn().mockResolvedValue([{ id: 'bill-user-1' }]),
    listBillingPlatformItems: vi.fn().mockResolvedValue([{ id: 'bill-platform-1' }]),
    listBillingAnomalies: vi.fn().mockResolvedValue([{ id: 'anomaly-1' }]),
    syncBilling: vi.fn().mockResolvedValue({ syncedDays: 1, importedLineItems: 2, anomalyCount: 0, deferredCount: 0 }),
    exportPlatformBillingCsv: vi.fn().mockResolvedValue('startAt,2026-07-01\n'),
    exportBillingUsersCsv: vi.fn().mockResolvedValue('userId,username\n'),
    exportBillingUserItemsCsv: vi.fn().mockResolvedValue('billingDate,amount\n'),
  };
}

describe('MCP read & authoring tools', () => {
  it('verifies fixed DNS readback with strict IDs, confirmation replay, and forwards owned-image cleanup', async () => {
    const client = createClientStub();
    const verification = { status: 'failed', method: 'readback', expected: [{ nicId: 'nic-1', privateIp: '10.0.50.20', servers: ['10.0.50.10'] }], actual: [], resolutionStatus: 'not_requested' };
    const action = vi.mocked(client.runRangeInstanceNodeAction);
    action.mockRejectedValueOnce(new PlatformApiError(409, 'confirmation required', { code: 'CONFIRMATION_REQUIRED', confirmationId: 'dns-confirm', idempotencyKey: 'dns-request' }))
      .mockResolvedValue({ status: 'failed', action: 'verify-dns', dnsVerification: verification });
    const registry = createToolRegistry(client);
    const tool = registry.listTools(['ranges:control']).find((i) => i.name === 'range_instance_node_verify_dns')!;
    expect(tool.annotations?.destructiveHint).toBe(false);
    await expect(registry.callTool(tool.name, ['ranges:read'], { rangeInstanceId: 'range-1', nodeId: 'host-1' })).rejects.toThrow('Forbidden tool');
    for (const extra of [{ command: 'whoami' }, { instanceId: 'ins-other' }, { displayName: 'irrelevant' }]) {
      await expect(registry.callTool(tool.name, ['ranges:control'], { rangeInstanceId: 'range-1', nodeId: 'host-1', ...extra })).rejects.toThrow('Invalid input');
    }
    await expect(registry.callTool(tool.name, ['ranges:control'], { rangeInstanceId: 'range-1', nodeId: 'host-1' })).resolves.toMatchObject({ isError: true, structuredContent: { result: { error: { code: 'CONFIRMATION_REQUIRED', confirmationId: 'dns-confirm' } } } });
    await expect(registry.callTool(tool.name, ['ranges:control'], { rangeInstanceId: 'range-1', nodeId: 'host-1', confirmationId: 'dns-confirm', idempotencyKey: 'dns-request' }))
      .resolves.toMatchObject({ structuredContent: { result: { action: 'verify-dns', dnsVerification: verification } } });
    expect(action).toHaveBeenLastCalledWith('range-1', 'host-1', 'verify-dns', {}, { confirmationId: 'dns-confirm', idempotencyKey: 'dns-request' });

    vi.mocked(client.removeCustomImageSnapshot).mockResolvedValue({ removed: true, status: 'deleted', snapshotId: 'source-new', snapshotIds: ['s-new'], deletedSnapshotIds: ['s-new'] });
    await expect(registry.callTool('image_catalog_custom_delete', ['images:write'], { snapshotId: 'source-new', deleteOwnedSnapshots: true, idempotencyKey: 'cleanup-new', confirmationId: 'confirmed-new' }))
      .resolves.toMatchObject({ structuredContent: { result: { removed: true, status: 'deleted', snapshotIds: ['s-new'] } } });
    expect(client.removeCustomImageSnapshot).toHaveBeenCalledWith('source-new', { deleteOwnedSnapshots: true }, { idempotencyKey: 'cleanup-new', confirmationId: 'confirmed-new' });
  });

  it('preserves destroyed range pack artifacts through SDK + MCP while redacting runtime credentials', async () => {
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      expect(input).toBe('https://platform.example/admin/ranges/range%2Fsource');
      expect(init?.method).toBe('GET');
      return new Response(JSON.stringify({
        id: 'range/source', status: 'destroyed', resourceSummary: null, runtimeCredentials: { entry: { password: 'private-password' } },
        packedImageArtifacts: [{ id: 'artifact-source', status: 'creating', phase: 'create_image', cloudErrorCode: 'InvalidParameterValue', cloudParameterName: 'TagSpecification', cloudErrorHint: 'invalid_value' }],
        packSourceSnapshots: [{ artifactId: 'artifact-source', status: 'absent', ownership: 'unconfirmed', sourceDisks: [{ sourceDiskId: 'disk-source', status: 'absent', candidateSnapshots: [], evidence: [{ provider: 'tencent_cloud', action: 'DescribeSnapshots', requestIds: ['original-disk-receipt'] }] }] }],
      }));
    });
    const registry = createToolRegistry(new PlatformApiClient({ baseUrl: 'https://platform.example', token: 'synthetic-token', fetch: fetchMock as typeof fetch }));
    const result = await registry.callTool('range_instance_get', ['ranges:read'], { rangeInstanceId: 'range/source' });
    expect(result).toMatchObject({ structuredContent: { result: { packedImageArtifacts: [{ id: 'artifact-source', cloudParameterName: 'TagSpecification' }] } } });
    expect(JSON.stringify(result)).not.toContain('private-password');
  });

  it('enforces role, scope, schema, and confirmation contracts for platform image tags and tool catalog', async () => {
    const client = createClientStub();
    const registry = createToolRegistry(client);
    const userImageTools = registry.listTools(['images:read', 'images:write'], 'user').map((t) => t.name);
    expect(userImageTools).not.toEqual(expect.arrayContaining(['platform_image_collect', 'platform_image_tag_create', 'platform_image_tag_delete']));
    expect(userImageTools).toEqual(expect.arrayContaining(['platform_image_tag_list', 'platform_image_tags_set']));
    await expect(registry.callTool('platform_image_tag_create', ['images:write'], { name: 'blocked' }, 'user')).rejects.toThrow('Forbidden tool');
    await expect(registry.callTool('platform_image_tag_delete', ['images:write'], { platformImageTagId: 'tag-1' }, 'user')).rejects.toThrow('Forbidden tool');

    await expect(registry.callTool('platform_image_tag_list', ['images:read'], {})).resolves.toMatchObject({ structuredContent: { result: [{ id: 'tag-1', name: 'Web' }] } });
    await registry.callTool('platform_image_tag_create', ['images:write'], { name: ' Service ', idempotencyKey: 'create-tag', confirmationId: 'confirm-tag' }, 'admin');
    expect(client.createPlatformImageTag).toHaveBeenCalledWith('Service', { idempotencyKey: 'create-tag', confirmationId: 'confirm-tag' });
    await registry.callTool('platform_image_tags_set', ['images:write'], { platformImageAssetId: 'img-1', tagIds: [], idempotencyKey: 'clear-tags', confirmationId: 'confirm-clear' });
    expect(client.setPlatformImageTags).toHaveBeenCalledWith('img-1', [], { idempotencyKey: 'clear-tags', confirmationId: 'confirm-clear' });
    await registry.callTool('platform_image_tag_delete', ['images:write'], { platformImageTagId: 'tag-1', idempotencyKey: 'delete-tag', confirmationId: 'delete-confirm' }, 'admin');
    expect(client.deletePlatformImageTag).toHaveBeenCalledWith('tag-1', { idempotencyKey: 'delete-tag', confirmationId: 'delete-confirm' });
    const setSchema = registry.listTools(['images:write']).find((t) => t.name === 'platform_image_tags_set')!.inputSchema!;
    expect(setSchema.safeParse({ platformImageAssetId: 'img-1', tagIds: ['tag-1', 'tag-1'] }).success).toBe(false);

    const allScopes = ['templates:read', 'templates:write', 'templates:publish', 'templates:delete', 'images:read', 'images:write', 'ranges:read', 'ranges:create', 'ranges:write', 'ranges:control', 'ranges:destroy', 'instances:read', 'instances:create', 'instances:destroy', 'instances:control', 'instances:credentials:read', 'jobs:read', 'users:read', 'users:write', 'billing:read', 'billing:sync', 'settings:read', 'settings:write'];
    const allTools = registry.listTools(allScopes, 'admin');
    expect(new Set(allTools.map((t) => t.name)).size).toBe(allTools.length);
    expect(allTools.every((t) => t.inputSchema && t.outputSchema?.safeParse({}).success === false)).toBe(true);
    expect(allTools.map((t) => t.name)).toEqual(expect.arrayContaining(['resource_patrol_get', 'resource_alert_list', 'resource_alert_reclaim', 'range_template_create', 'single_instance_spec_check']));
    expect(allTools.filter((t) => !/[^\x00-\x7F]/.test(t.title) || !/[^\x00-\x7F]/.test(t.description))).toEqual([]);
  });

  it.each([undefined, false, true])('forwards includeNetworkDiagnostics (%s) and rejects untyped/forged selectors', async (includeNetworkDiagnostics) => {
    const client = createClientStub();
    const registry = createToolRegistry(client);
    const networkDiagnostics = { status: 'succeeded', checkedAt: '2026-10-09T00:00:00Z', regionId: 'cn-hangzhou', cloudAccountUid: 'mock-account', vpcId: 'vpc-mock', instances: [{ nodeId: 'entry', privateIp: '10.0.40.10' }], networkInterfaces: [], natGateways: [], forwardEntries: [], snatEntries: [], routeTables: [], networkAcls: [], securityGroups: [] };
    vi.mocked(client.getRangeInstance).mockResolvedValue({ id: 'range-1', status: 'running', networkDiagnostics, runtimeCredentials: { password: 'mock-hidden' } });
    const res = await registry.callTool('range_instance_get', ['ranges:read'], { rangeInstanceId: 'range-1', ...(includeNetworkDiagnostics === undefined ? {} : { includeNetworkDiagnostics }) });
    expect(client.getRangeInstance).toHaveBeenCalledWith('range-1', includeNetworkDiagnostics === undefined ? undefined : { includeNetworkDiagnostics });
    expect(JSON.stringify(res)).not.toContain('mock-hidden');
    for (const invalid of [{ includeNetworkDiagnostics: 'true' }, { includeNetworkDiagnostics: true, vpcId: 'foreign-vpc' }]) {
      await expect(registry.callTool('range_instance_get', ['ranges:read'], { rangeInstanceId: 'range-1', ...invalid })).rejects.toThrow('Invalid input');
    }
    await expect(registry.callTool('range_instance_get', [], { rangeInstanceId: 'range-1', includeNetworkDiagnostics: true })).rejects.toThrow('Forbidden');
  });

  it('compiles templates and instance drafts, respects OS hints & OpenStack metadata, and redacts/preserves custom passwords', async () => {
    const client = createClientStub();
    const registry = createToolRegistry(client);

    // Alibaba Cloud template create + derived-field rejection
    await registry.callTool('range_template_create', ['templates:write'], { name: 'Web DMZ', description: 'Public web', topologyGraph: authoringGraph });
    const createPayload = vi.mocked(client.createRangeTemplate).mock.calls[0]![0] as any;
    expect(createPayload).toMatchObject({ name: 'Web DMZ', topologyGraph: authoringGraph, topologySpec: expect.objectContaining({ publicEntry: expect.objectContaining({ hostKey: 'ecs-nginx' }) }) });
    expect(createPayload).not.toHaveProperty('slug');
    await expect(registry.callTool('range_template_create', ['templates:write'], { name: 'Bad', topologyGraph: authoringGraph, compiledProvisionSpec: { forged: true } })).rejects.toThrow('compiledProvisionSpec');
    await expect(registry.callTool('range_template_update', ['templates:write'], { templateId: 'tpl-1', expectedRevision: 7, updates: { compiledProvisionSpec: { forged: true } } })).rejects.toThrow('compiledProvisionSpec');

    // OpenStack workspace derivation
    vi.mocked(client.getCurrentCloudWorkspace).mockResolvedValue({ id: 'os-ws', provider: 'openstack', accountUid: null, isReadOnly: false, activeCloudAccountContextId: null, contexts: [], capabilities: { provisioning: true, rangeProvisioning: true, imageImport: true, billingSync: true } });
    await registry.callTool('range_template_create', ['templates:write'], { name: 'OS靶场', topologyGraph: withEcsMutated((n) => { n.cpu = 2; n.memory = 2; }) }, 'user');
    const osPayload = vi.mocked(client.createRangeTemplate).mock.calls[1]![0] as any;
    expect(osPayload.scenarioTemplateSpec.metadata.cloudProvider).toBe('openstack');
    expect(JSON.stringify(osPayload.scenarioTemplateSpec.runtimePreferences.instanceTypePolicies)).not.toContain('ecs.');

    // OS hints for Windows vs Linux password validation (plus fallback when catalog view fails)
    vi.mocked(client.getCurrentCloudWorkspace).mockResolvedValue({ id: 'ali-ws', provider: 'alibaba_cloud', accountUid: '100', isReadOnly: false, activeCloudAccountContextId: 'ctx', contexts: [], capabilities: { provisioning: true } } as any);
    vi.mocked(client.listPlatformImages).mockResolvedValue([{ id: 'asset-nginx', osType: 'windows', platform: 'Windows Server 2022' }]);
    await expect(registry.callTool('range_template_create', ['templates:write'], { name: 'WinBad', topologyGraph: withEcsMutated((n) => { n.imageName = 'Server 2022'; n.customPassword = '/Abcd1234'; }) }))
      .rejects.toThrow('Windows instance passwords must not start with a forward slash');
    vi.mocked(client.listPlatformImages).mockRejectedValueOnce(new PlatformApiError(403, 'denied')).mockResolvedValueOnce([{ id: 'asset-nginx', osType: 'linux', platform: 'Ubuntu 24.04' }]);
    await registry.callTool('range_template_create', ['templates:write'], { name: 'LinuxAlias', topologyGraph: withEcsMutated((n) => { n.imageName = 'Windows-compatible Ubuntu'; n.customPassword = '/Abcd1234'; }) });

    // Password redaction on read & detect-and-save + preservation on omitted replacement
    const secretGraph = withEcsMutated((n) => { n.customPassword = 'SecretPass123!'; });
    vi.mocked(client.getRangeTemplate).mockResolvedValue(createAuthoringTemplate(secretGraph));
    const readRes = await registry.callTool('range_template_get', ['templates:read'], { templateId: 'tpl-1' });
    expect(JSON.stringify(readRes)).not.toContain('SecretPass123!');
    const saveRes = await registry.callTool('range_template_topology_detect_and_save', ['templates:write'], { templateId: 'tpl-1', expectedRevision: 7, topologyGraph: structuredClone(authoringGraph) });
    expect(JSON.stringify(saveRes)).not.toContain('SecretPass123!');
    expect(client.saveRangeTemplateTopology).toHaveBeenCalledWith('tpl-1', expect.objectContaining({
      expectedRevision: 7,
      topologyGraph: expect.objectContaining({ nodes: expect.arrayContaining([expect.objectContaining({ id: 'ecs-nginx', customPassword: 'SecretPass123!' })]) }),
    }), { idempotencyKey: undefined, confirmationId: undefined });

    // Instance draft save, apply, and template sync
    vi.mocked(client.getRangeInstance).mockResolvedValue({ id: 'range-1', name: 'R1', cloudProvider: 'openstack', draftRevision: 7, draftScenarioTemplateSpec: { metadata: { cloudProvider: 'openstack' } } });
    await registry.callTool('range_instance_topology_save', ['ranges:write'], { rangeInstanceId: 'range-1', expectedDraftRevision: 7, topologyGraph: authoringGraph });
    expect(client.saveRangeInstanceDraft).toHaveBeenCalledWith('range-1', expect.objectContaining({ expectedDraftRevision: 7, draftScenarioTemplateSpec: expect.objectContaining({ metadata: expect.objectContaining({ cloudProvider: 'openstack' }) }) }));
    await registry.callTool('range_instance_topology_apply', ['ranges:write', 'ranges:control'], { rangeInstanceId: 'range-1', expectedDraftRevision: 8, previewToken: 'preview-8' });
    expect(client.applyRangeInstanceDraft).toHaveBeenCalledWith('range-1', 8, 'preview-8', { idempotencyKey: undefined, confirmationId: undefined });
    vi.mocked(client.syncRangeInstanceTemplate)
      .mockRejectedValueOnce(new PlatformApiError(409, 'confirm', { code: 'CONFIRMATION_REQUIRED', confirmationId: 'c-1', idempotencyKey: 'i-1' }))
      .mockResolvedValue({ templateId: 'tpl-1', rangeInstanceId: 'range-1' });
    expect(await registry.callTool('range_instance_sync_template', ['ranges:write', 'templates:write'], { rangeInstanceId: 'range-1', expectedDraftRevision: 8, expectedTemplateRevision: 11 })).toMatchObject({ isError: true });
    expect(await registry.callTool('range_instance_sync_template', ['ranges:write', 'templates:write'], { rangeInstanceId: 'range-1', expectedDraftRevision: 8, expectedTemplateRevision: 11, confirmationId: 'c-1', idempotencyKey: 'i-1' })).toMatchObject({ structuredContent: { result: { id: 'tpl-1' } } });
  });

  it.each([null, { isReadOnly: true }, { provider: 'unknown' }, { capabilities: { provisioning: false } }])('refuses unverified workspace %j on template create', async (overrides) => {
    const client = createClientStub();
    const current = await client.getCurrentCloudWorkspace();
    vi.mocked(client.getCurrentCloudWorkspace).mockReset().mockResolvedValue(overrides === null ? null : { ...current, ...overrides } as any);
    await expect(createToolRegistry(client).callTool('range_template_create', ['templates:write'], { name: 'blocked', topologyGraph: authoringGraph })).rejects.toThrow('已验证');
    expect(client.createRangeTemplate).not.toHaveBeenCalled();
  });

  it('handles range launch, cloud config metadata separation, single-instance spec check/launch, VNC, and CSV export', async () => {
    const client = createClientStub();
    const registry = createToolRegistry(client);

    await registry.callTool('range_instance_list', ['ranges:read'], { view: 'history', owner: 'all', source: 'class' });
    expect(client.listRangeInstances).toHaveBeenCalledWith('history', 'all', 'class');
    const singles = await registry.callTool('single_instance_list', ['instances:read'], { source: 'private' });
    expect(JSON.stringify(singles)).not.toContain('runtimeCredentials');

    vi.mocked(client.launchRange).mockResolvedValueOnce({ rangeInstanceId: 'range-2', jobId: 'job-2' });
    await expect(registry.callTool('range_instance_launch', ['ranges:create'], { templateId: 'tpl-1', name: 'range-a', expiresAt: '2026-07-20T00:00:00.000Z', idempotencyKey: 'idem-1', confirmationId: 'confirm-1' }))
      .resolves.toMatchObject({ structuredContent: { result: { id: 'range-2', jobId: 'job-2' } } });

    await registry.callTool('cloud_config_update', ['settings:write'], { defaultRegion: 'cn-shanghai', idempotencyKey: 'cfg-1', confirmationId: 'c-1' }, 'admin');
    expect(client.saveCloudConfig).toHaveBeenCalledWith({ defaultRegion: 'cn-shanghai' }, { idempotencyKey: 'cfg-1', confirmationId: 'c-1' });

    const vnc = await registry.callTool('single_instance_open_vnc', ['instances:read', 'instances:credentials:read'], { singleInstanceId: 'ins-1' });
    expect(vnc.structuredContent).toEqual({ result: { status: 'accepted', vncUrl: 'wss://vnc' } });
    const csv = await registry.callTool('single_instance_batch_export_csv', ['instances:read', 'instances:credentials:read'], { batchId: 'batch-1' });
    expect(csv.structuredContent).toEqual({ result: { batchId: 'batch-1', batchName: 'batch-a', fileName: 'batch-a-instances.csv', rowCount: 1, csv: '实例名,公网 IP,账号,密码\nins-1,1.1.1.1,root,secret' } });

    await expect(registry.callTool('single_instance_spec_check', ['instances:read'], { cpu: 2, memory: 4 })).resolves.toMatchObject({ structuredContent: { result: { exactAvailable: true } } });
    await registry.callTool('single_instance_batch_launch', ['instances:read', 'instances:create'], { name: 'host', platformImageAssetId: 'img-1', cpu: 2, memory: 4, expiresAt: '2026-07-20T00:00:00.000Z', quantity: 1 });
    expect(client.launchSingleInstances).toHaveBeenCalledTimes(1);

    client.getInstanceTypeAvailability.mockResolvedValueOnce({ cpu: 2, memory: 4, regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', exactAvailable: false, matches: [], warning: '规格不可售' });
    await expect(registry.callTool('single_instance_batch_launch', ['instances:read', 'instances:create'], { name: 'host', platformImageAssetId: 'img-1', cpu: 2, memory: 4, expiresAt: '2026-07-20T00:00:00.000Z', quantity: 1 })).rejects.toThrow('规格不可售');
    expect(client.launchSingleInstances).toHaveBeenCalledTimes(1);
  });
});
