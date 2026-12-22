import { createClientStub as createBaseClientStub } from './support/platform-client-stub';
import { describe, expect, it, vi } from 'vitest';

import { PlatformApiClient, PlatformApiError } from '@aliyun-cyber-range/platform-api-client';
import {
  resolveUniqueDnatEntryHost,
  type ScenarioGraphDraft,
} from '@aliyun-cyber-range/scenario-runtime';

import { createToolRegistry } from '../src/server';

const authoringGraph: ScenarioGraphDraft = {
  schemaVersion: '2.0.0',
  nodes: [
    {
      id: 'router-main', kind: 'router', label: '主 VPC', routeRole: 'vpc', egressType: 'none', bindEip: false,
    },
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
    { id: 'router-to-switch-dmz', fromNodeId: 'router-main', toNodeId: 'switch-dmz', relationType: 'manual' as const },
    { id: 'switch-dmz-to-nginx', fromNodeId: 'switch-dmz', toNodeId: 'ecs-nginx', relationType: 'manual' as const },
  ],
};

describe('resolveUniqueDnatEntryHost', () => {
  it('exposes controlled fixed DNS readback with strict IDs and forwards the exact confirmation replay', async () => {
    const client = createClientStub();
    const verification = { status: 'failed', method: 'readback', expected: [{ nicId: 'nic-1', privateIp: '10.0.50.20', servers: ['10.0.50.10'] }], actual: [], resolutionStatus: 'not_requested' };
    const action = vi.mocked(client.runRangeInstanceNodeAction);
    action.mockRejectedValueOnce(new PlatformApiError(409, 'confirmation required', { code: 'CONFIRMATION_REQUIRED', confirmationId: 'dns-confirm', idempotencyKey: 'dns-request' }))
      .mockResolvedValue({ status: 'failed', action: 'verify-dns', dnsVerification: verification });
    const registry = createToolRegistry(client);
    const tool = registry.listTools(['ranges:control']).find((item) => item.name === 'range_instance_node_verify_dns')!;
    expect(tool.annotations?.destructiveHint).toBe(false);
    await expect(registry.callTool(tool.name, ['ranges:read'], { rangeInstanceId: 'range-1', nodeId: 'host-1' })).rejects.toThrow('Forbidden tool');
    for (const extra of [{ command: 'whoami' }, { instanceId: 'ins-other' }, { displayName: 'irrelevant' }]) {
      await expect(registry.callTool(tool.name, ['ranges:control'], { rangeInstanceId: 'range-1', nodeId: 'host-1', ...extra })).rejects.toThrow('Invalid input');
    }
    await expect(registry.callTool(tool.name, ['ranges:control'], { rangeInstanceId: 'range-1', nodeId: 'host-1' })).resolves.toMatchObject({ isError: true, structuredContent: { result: { error: { code: 'CONFIRMATION_REQUIRED', confirmationId: 'dns-confirm' } } } });
    await expect(registry.callTool(tool.name, ['ranges:control'], { rangeInstanceId: 'range-1', nodeId: 'host-1', confirmationId: 'dns-confirm', idempotencyKey: 'dns-request' }))
      .resolves.toMatchObject({ structuredContent: { result: { action: 'verify-dns', dnsVerification: verification } } });
    expect(action).toHaveBeenLastCalledWith('range-1', 'host-1', 'verify-dns', {}, { confirmationId: 'dns-confirm', idempotencyKey: 'dns-request' });
    expect(action).toHaveBeenCalledTimes(2);
    expect(client.retryRangeInstance).not.toHaveBeenCalled();
    expect(client.launchRange).not.toHaveBeenCalled();
  });
  it('preserves destroyed range pack artifacts and empty original-disk receipts through the actual SDK and MCP path', async () => {
    const fetchMock=vi.fn(async(input:string,init?:RequestInit)=>{
      expect(input).toBe('https://platform.example/admin/ranges/range%2Fsource'); expect(init?.method).toBe('GET');
      return new Response(JSON.stringify({id:'range/source',status:'destroyed',resourceSummary:null,runtimeCredentials:{entry:{password:'private-password'}},
        packedImageArtifacts:[{id:'artifact-source',status:'creating',phase:'create_image',cloudErrorCode:'InvalidParameterValue',cloudParameterName:'TagSpecification',cloudErrorHint:'invalid_value'}],
        packSourceSnapshots:[{artifactId:'artifact-source',status:'absent',ownership:'unconfirmed',sourceDisks:[{sourceDiskId:'disk-source',status:'absent',candidateSnapshots:[],
          evidence:[{provider:'tencent_cloud',action:'DescribeSnapshots',requestIds:['original-disk-receipt']}]}]}]}));
    });
    const registry=createToolRegistry(new PlatformApiClient({baseUrl:'https://platform.example',token:'synthetic-token',fetch:fetchMock as typeof fetch}));
    const result=await registry.callTool('range_instance_get',['ranges:read'],{rangeInstanceId:'range/source'});
    expect(result).toMatchObject({structuredContent:{result:{packedImageArtifacts:[{id:'artifact-source',cloudParameterName:'TagSpecification'}],
      packSourceSnapshots:[{artifactId:'artifact-source',sourceDisks:[{evidence:[{requestIds:['original-disk-receipt']}]}]}]}}});
    expect(JSON.stringify(result)).not.toContain('private-password'); expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('exposes distinct read-only Tencent pack validation without creating a real pack request', async () => {
    const client = createClientStub();
    client.validateRangeInstanceNodePackImage = vi.fn().mockResolvedValue({status:'rejected',dryRun:true,cloudParameterName:'TagSpecification',cloudErrorHint:'invalid_value',cloudRequestId:'dry-run-receipt'});
    const registry = createToolRegistry(client);
    const scopes = ['ranges:read','images:read'];
    const tool = registry.listTools(scopes).find(tool=>tool.name==='range_instance_node_pack_image_validate')!;
    expect(tool.annotations?.readOnlyHint).toBe(true);
    await expect(registry.callTool(tool.name,scopes,{rangeInstanceId:'range-1',nodeId:'host',displayName:'Exact image',description:'Exact description'}))
      .resolves.toMatchObject({structuredContent:{result:{dryRun:true,cloudParameterName:'TagSpecification'}}});
    expect(client.validateRangeInstanceNodePackImage).toHaveBeenCalledWith('range-1','host',{displayName:'Exact image',description:'Exact description'});
    expect(client.runRangeInstanceNodeAction).not.toHaveBeenCalled();
    await expect(registry.callTool(tool.name,['ranges:read'],{rangeInstanceId:'range-1',nodeId:'host',displayName:'Exact image'})).rejects.toThrow('Forbidden tool');
    await expect(registry.callTool(tool.name,scopes,{rangeInstanceId:'range-1',nodeId:'host',displayName:'Exact image',DryRun:false})).rejects.toThrow('Invalid input');
  });
  it('forwards owned-image cleanup consent and confirmation while preserving the verified cloud result', async () => {
    const client = createClientStub();
    vi.mocked(client.removeCustomImageSnapshot).mockResolvedValue({ removed: true, status: 'deleted', snapshotId: 'source-new', snapshotIds: ['s-new'], deletedSnapshotIds: ['s-new'] });
    const registry = createToolRegistry(client);
    await expect(registry.callTool('image_catalog_custom_delete', ['images:write'], { snapshotId: 'source-new', deleteOwnedSnapshots: true, idempotencyKey: 'cleanup-new', confirmationId: 'confirmed-new' })).resolves.toMatchObject({ structuredContent: { result: { removed: true, status: 'deleted', snapshotIds: ['s-new'] } } });
    expect(client.removeCustomImageSnapshot).toHaveBeenCalledWith('source-new', { deleteOwnedSnapshots: true }, { idempotencyKey: 'cleanup-new', confirmationId: 'confirmed-new' });
  });
});

function addEcsNode(
  graph: ScenarioGraphDraft,
  input: {
    id: string;
    label: string;
    zoneKey: string;
    switchId: string;
    privateIp: string;
    role?: string;
    exposePublic?: boolean;
  },
) {
  graph.nodes.push({
    id: input.id,
    kind: 'ecs',
    label: input.label,
    zoneKey: input.zoneKey,
    role: input.role ?? 'host',
    privateIp: input.privateIp,
    exposePublic: input.exposePublic ?? false,
    image: 'img-nginx',
    imageId: 'img-nginx',
    platformImageAssetId: 'asset-nginx',
    dnatMappings: [],
    networkInterfaces: [],
    portGroups: [],
    initScript: '',
    imageStrategy: { mode: 'fixed', imageId: 'img-nginx' },
    instanceTypeStrategy: { mode: 'auto' },
    nics: [{
      id: `nic-${input.id}`,
      switchId: input.switchId,
      privateIp: input.privateIp,
      secondaryIps: [],
      securityGroupRules: [],
    }],
  });
  graph.edges.push({
    id: `${input.switchId}-to-${input.id}`,
    fromNodeId: input.switchId,
    toNodeId: input.id,
    relationType: 'manual',
  });
}

const minimalAuthoringGraph = {
  schemaVersion: '2.0.0',
  nodes: [
    { id: 'router-main', kind: 'router', label: '主 VPC' },
    { id: 'switch-dmz', kind: 'switch', label: 'DMZ 交换机', zoneKey: 'dmz', cidr: '10.0.0.0/24', purpose: 'dmz' },
    {
      id: 'ecs-entry', kind: 'ecs', label: '入口主机', zoneKey: 'dmz', role: 'entry', privateIp: '10.0.0.10', exposePublic: true,
      image: 'm-entry-image', nics: [{ id: 'nic-entry', switchId: 'switch-dmz', privateIp: '10.0.0.10' }],
    },
  ],
  edges: [
    { id: 'router-to-switch-dmz', fromNodeId: 'router-main', toNodeId: 'switch-dmz', relationType: 'manual' },
    { id: 'switch-dmz-to-entry', fromNodeId: 'switch-dmz', toNodeId: 'ecs-entry', relationType: 'manual' },
  ],
} as unknown as ScenarioGraphDraft;

function createAuthoringTemplate(topologyGraph = authoringGraph, topologySpec?: Record<string, unknown>) {
  return {
    id: 'tpl-1',
    name: 'Web DMZ',
    slug: 'web-dmz',
    version: '1.0.0',
    cloudProvider: 'alibaba_cloud',
    iacType: 'opentofu',
    modulePathOrRef: 'modules/enterprise-range',
    revision: 7,
    topologyGraph,
    ...(topologySpec ? { topologySpec } : {}),
  };
}

function createClientStub() {
  return {
    ...createBaseClientStub(),
    saveRangeTemplateTopology: vi.fn().mockResolvedValue({ id: 'tpl-1', revision: 8 }),
    listImageCatalog: vi.fn().mockResolvedValue({ snapshots: [{ id: 'snapshot-1' }], catalogItems: [] }),
    syncImageCatalog: vi.fn().mockResolvedValue({ snapshots: [{ id: 'snapshot-1' }], catalogItems: [] }),
    listImageImportJobs: vi.fn().mockResolvedValue({ items: [{ id: 'import-1', status: 'failed' }] }),
    listSingleInstances: vi.fn().mockResolvedValue({ batches: [{ batch: { id: 'batch-1', name: 'batch-a' }, instances: [{ id: 'ins-1', name: 'ins-1', accessEntry: { publicIp: '1.1.1.1' }, runtimeCredentials: { 'single-ecs-1': { username: 'root', password: 'secret' } }, singleInstanceConfig: { hostKey: 'single-ecs-1', imageDisplayName: 'Ubuntu 24.04' } }] }], standaloneInstances: [{ id: 'ins-1' }] }),
    getSingleInstanceAccess: vi.fn().mockResolvedValue({ accessEntry: { publicIp: '1.1.1.1' }, runtimeCredentials: { 'single-ecs-1': { username: 'root', password: 'secret' } } }),
    getBillingSummary: vi.fn().mockResolvedValue({ totalPretaxAmount: 12.5 }),
    listBillingUsers: vi.fn().mockResolvedValue({
      items: [{ userId: 'user-1', username: 'alice' }],
      page: 1,
      pageSize: 20,
      total: 1,
    }),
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

describe('tool registry', () => {
  it('filters admin-only image tools using the authenticated role without granting new scopes', async () => {
    const client = createClientStub(); const registry = createToolRegistry(client);
    const names = registry.listTools(['images:read', 'images:write'], 'user').map(tool => tool.name);
    for (const name of ['platform_image_collect', 'platform_image_tag_create', 'platform_image_tag_delete']) expect(names).not.toContain(name);
    expect(names).toContain('platform_image_tag_list'); expect(names).toContain('platform_image_tags_set');
    await expect(registry.callTool('platform_image_tag_create', ['images:write'], { name: 'blocked' }, 'user')).rejects.toThrow('Forbidden tool');
    expect(client.createPlatformImageTag).not.toHaveBeenCalled();
    expect(registry.listTools(['images:write'], 'admin').map(tool => tool.name)).toContain('platform_image_tag_create');
  });

  it('exposes existing tag capabilities with strict schemas and forwards full replacements and confirmations', async () => {
    const client = createClientStub();
    const registry = createToolRegistry(client);
    expect(registry.listTools(['images:read']).map(tool => tool.name)).toContain('platform_image_tag_list');
    expect(registry.listTools(['images:read']).map(tool => tool.name)).not.toContain('platform_image_tag_create');
    expect(registry.listTools(['images:write']).map(tool => tool.name)).toContain('platform_image_tags_set');
    await expect(registry.callTool('platform_image_tag_list', ['images:read'], {})).resolves.toMatchObject({ structuredContent: { result: [{ id: 'tag-1', name: 'Web' }] } });
    await registry.callTool('platform_image_tag_create', ['images:write'], { name: ' Service ', idempotencyKey: 'create-tag', confirmationId: 'confirm-tag' }, 'admin');
    expect(client.createPlatformImageTag).toHaveBeenCalledWith('Service', { idempotencyKey: 'create-tag', confirmationId: 'confirm-tag' });
    await registry.callTool('platform_image_tags_set', ['images:write'], { platformImageAssetId: 'img-1', tagIds: [], idempotencyKey: 'clear-tags', confirmationId: 'confirm-clear' });
    expect(client.setPlatformImageTags).toHaveBeenCalledWith('img-1', [], { idempotencyKey: 'clear-tags', confirmationId: 'confirm-clear' });
    const schema = registry.listTools(['images:write']).find(tool => tool.name === 'platform_image_tags_set')!.inputSchema!;
    expect(schema.safeParse({ platformImageAssetId: 'img-1', tagIds: ['tag-1', 'tag-1'] }).success).toBe(false);
    expect(schema.safeParse({ platformImageAssetId: 'img-1' }).success).toBe(false);
    const names = registry.listTools(['images:read', 'images:write'], 'admin').map(tool => tool.name);
    expect(names).toContain('platform_image_tag_delete');
    await registry.callTool('platform_image_tag_delete', ['images:write'], { platformImageTagId: 'tag-1', idempotencyKey: 'delete-tag', confirmationId: 'delete-confirm' }, 'admin');
    expect(client.deletePlatformImageTag).toHaveBeenCalledWith('tag-1', { idempotencyKey: 'delete-tag', confirmationId: 'delete-confirm' });
    await expect(registry.callTool('platform_image_tag_delete', ['images:write'], { platformImageTagId: 'tag-1' }, 'user')).rejects.toThrow('Forbidden tool');
    expect(registry.listTools(['images:read'], 'admin').map(tool => tool.name)).not.toContain('platform_image_tag_delete');
    expect(names).not.toContain('platform_image_tag_rename');
  });

  it('publishes every template orchestration tool with a complete MCP definition', () => {
    const registry = createToolRegistry(createClientStub());
    const tools = registry.listTools([
      'templates:read',
      'templates:write',
      'templates:publish',
      'templates:delete',
    ]);
    const expectedNames = [
      'range_template_list',
      'range_template_get',
      'range_template_create',
      'range_template_update',
      'range_template_clone',
      'range_template_topology_detect_and_save',
      'range_template_publish',
      'range_template_return_to_private',
      'range_template_delete',
    ];

    expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(expectedNames));

    for (const name of expectedNames) {
      const tool = tools.find((item) => item.name === name) as Record<string, unknown> | undefined;

      expect(tool).toMatchObject({
        name,
        title: expect.any(String),
        description: expect.any(String),
        inputSchema: expect.anything(),
        outputSchema: expect.anything(),
        annotations: expect.any(Object),
      });
    }

    expect(tools.find((tool) => tool.name === 'range_template_list')?.annotations).toMatchObject({
      readOnlyHint: true,
    });
    expect(tools.find((tool) => tool.name === 'range_template_delete')?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(tools.map((tool) => tool.name)).not.toContain('range_template_unpublish');
    expect(tools.find((tool) => tool.name === 'range_template_return_to_private')?.annotations).toMatchObject({
      readOnlyHint: false,
      idempotentHint: false,
    });
    expect(tools.find((tool) => tool.name === 'range_template_topology_detect_and_save')?.annotations).toMatchObject({
      readOnlyHint: false,
      idempotentHint: false,
    });
  });

  it('exposes template authoring tools only with the matching write scope', () => {
    const registry = createToolRegistry(createClientStub());

    expect(registry.listTools(['templates:read']).map((tool) => tool.name)).toContain('range_template_get');
    expect(registry.listTools(['templates:read']).map((tool) => tool.name)).not.toContain('range_template_create');
    expect(registry.listTools(['templates:write']).map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        'range_template_create',
        'range_template_update',
        'range_template_topology_detect_and_save',
      ]),
    );
  });

  it.each([undefined, false, true])('forwards the optional read-only range network diagnostic flag (%s)', async (includeNetworkDiagnostics) => {
    const client = createClientStub();
    const registry = createToolRegistry(client);
    const networkDiagnostics = {
      status: 'succeeded', checkedAt: '2026-10-09T00:00:00Z', regionId: 'cn-hangzhou',
      cloudAccountUid: 'mock-account', vpcId: 'vpc-mock', instances: [{ nodeId: 'entry', privateIp: '10.0.40.10' }],
      networkInterfaces: [], natGateways: [], forwardEntries: [], snatEntries: [], routeTables: [], networkAcls: [], securityGroups: [],
    };
    const snapshot = { id: 'range-1', status: 'running', networkDiagnostics, runtimeCredentials: { password: 'mock-hidden' } };
    (client.getRangeInstance as ReturnType<typeof vi.fn>).mockResolvedValue(snapshot);

    const result = await registry.callTool('range_instance_get', ['ranges:read'], {
      rangeInstanceId: 'range-1', ...(includeNetworkDiagnostics === undefined ? {} : { includeNetworkDiagnostics }),
    });

    expect(client.getRangeInstance).toHaveBeenCalledWith('range-1', includeNetworkDiagnostics === undefined
      ? undefined : { includeNetworkDiagnostics });
    expect(result.structuredContent).toEqual({ result: { id: 'range-1', status: 'running', networkDiagnostics } });
    expect(JSON.stringify(result)).not.toContain('mock-hidden');
    expect(snapshot.runtimeCredentials.password).toBe('mock-hidden');
    const tool = registry.listTools(['ranges:read']).find((entry) => entry.name === 'range_instance_get')!;
    expect(tool.annotations.readOnlyHint).toBe(true);
    expect(tool.requiredScopes).toEqual(['ranges:read']);
    expect(tool.outputSchema.safeParse(result.structuredContent).success).toBe(true);
  });

  it('rejects untyped diagnostic flags and caller-supplied cloud targets before forwarding', async () => {
    const client = createClientStub();
    const registry = createToolRegistry(client);
    for (const invalid of [
      { includeNetworkDiagnostics: 'true' },
      { includeNetworkDiagnostics: null },
      { includeNetworkDiagnostics: true, vpcId: 'foreign-vpc' },
      { includeNetworkDiagnostics: true, instanceId: 'foreign-ecs' },
      { includeNetworkDiagnostics: true, regionId: 'foreign-region' },
    ]) {
      await expect(registry.callTool('range_instance_get', ['ranges:read'], { rangeInstanceId: 'range-1', ...invalid }))
        .rejects.toThrow('Invalid input for range_instance_get');
    }
    await expect(registry.callTool('range_instance_get', [], { rangeInstanceId: 'range-1', includeNetworkDiagnostics: true }))
      .rejects.toThrow('Forbidden tool: range_instance_get');
    expect(client.getRangeInstance).not.toHaveBeenCalled();
  });

  it('passes source and lifecycle through the original instance tools and keeps their read scopes', async () => {
    const client = createClientStub();
    const registry = createToolRegistry(client);
    await registry.callTool('range_instance_list', ['ranges:read'], { view: 'history', owner: 'all', source: 'class' });
    expect(client.listRangeInstances).toHaveBeenCalledWith('history', 'all', 'class');
    const singles = await registry.callTool('single_instance_list', ['instances:read'], { source: 'private' });
    expect(client.listSingleInstances).toHaveBeenCalledWith('active', undefined, 'private');
    expect(JSON.stringify(singles)).not.toContain('runtimeCredentials');
    await expect(registry.callTool('single_instance_list', [], { source: 'class' })).rejects.toThrow('Forbidden tool');
    await expect(registry.callTool('range_instance_list', ['ranges:read'], { source: 'invalid' })).rejects.toThrow('Invalid input');
  });

  it('publishes every front-end range-instance operation as a complete MCP tool', () => {
    const registry = createToolRegistry(createClientStub());
    const tools = registry.listTools([
      'ranges:read',
      'ranges:create',
      'ranges:write',
      'ranges:control',
      'ranges:destroy',
      'instances:credentials:read',
      'templates:write',
      'images:write',
    ]);
    const expectedNames = [
      'range_instance_list',
      'range_instance_get',
      'range_instance_get_access',
      'range_instance_launch',
      'range_instance_topology_save',
      'range_instance_topology_apply',
      'range_instance_sync_template',
      'range_instance_retry',
      'range_instance_node_start',
      'range_instance_node_stop',
      'range_instance_node_reboot',
      'range_instance_node_open_vnc',
      'range_instance_node_pack_image',
      'range_instance_destroy',
    ];

    expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(expectedNames));

    for (const name of expectedNames) {
      expect(tools.find((tool) => tool.name === name)).toMatchObject({
        name,
        title: expect.any(String),
        description: expect.any(String),
        inputSchema: expect.anything(),
        outputSchema: expect.anything(),
        annotations: expect.any(Object),
      });
    }
  });

  it('compiles complete instance topology before saving a range-instance change', async () => {
    const client = createClientStub();
    (client.getRangeInstance as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'range-1',
      name: 'Web DMZ 练习环境',
      draftRevision: 7,
      runtimeScenarioTemplateSpec: {
        metadata: {
          name: 'Web DMZ',
          slug: 'web-dmz',
          version: '1.0.0',
          cloudProvider: 'alibaba_cloud',
          iacType: 'opentofu',
        },
        topology: {
          vpcCidr: '10.0.0.0/16',
        },
      },
    });
    const registry = createToolRegistry(client);

    await registry.callTool('range_instance_topology_save', ['ranges:write'], {
      rangeInstanceId: 'range-1',
      expectedDraftRevision: 7,
      topologyGraph: authoringGraph,
    });

    expect(client.saveRangeInstanceDraft).toHaveBeenCalledWith(
      'range-1',
      expect.objectContaining({
        draftTopologyGraph: authoringGraph,
        draftTopologySpec: expect.objectContaining({
          publicEntry: expect.objectContaining({ hostKey: 'ecs-nginx' }),
        }),
        draftScenarioTemplateSpec: expect.objectContaining({
          metadata: expect.objectContaining({ slug: 'web-dmz' }),
          topology: expect.objectContaining({
            vpcCidr: '10.0.0.0/16',
            secondaryVpcCidrs: ['172.16.0.0/16', '192.168.0.0/16'],
          }),
        }),
        draftCompiledProvisionSpec: expect.any(Object),
        expectedDraftRevision: 7,
      }),
    );
  });

  it('applies only the exact previewed saved revision without implicitly saving a graph', async () => {
    const client = createClientStub(); const registry = createToolRegistry(client);
    await registry.callTool('range_instance_topology_apply', ['ranges:write', 'ranges:control'], { rangeInstanceId: 'range-1', expectedDraftRevision: 8, previewToken: 'preview-8' });
    expect(client.applyRangeInstanceDraft).toHaveBeenCalledWith('range-1', 8, 'preview-8', { idempotencyKey: undefined, confirmationId: undefined });
    expect(client.saveRangeInstanceDraft).not.toHaveBeenCalled();
  });

  it('replays sync confirmation for exactly the saved draft and source template versions without an implicit write', async () => {
    const client = createClientStub();
    const sync = client.syncRangeInstanceTemplate as ReturnType<typeof vi.fn>;
    sync.mockRejectedValueOnce(new PlatformApiError(409, 'confirmation required', { code: 'CONFIRMATION_REQUIRED', confirmationId: 'confirm-1', idempotencyKey: 'idem-1' }))
      .mockResolvedValue({ templateId: 'tpl-1', rangeInstanceId: 'range-1' });
    const registry = createToolRegistry(client);
    const args = { rangeInstanceId: 'range-1', expectedDraftRevision: 8, expectedTemplateRevision: 11 };
    const scopes = ['ranges:write', 'templates:write'];
    expect(await registry.callTool('range_instance_sync_template', scopes, args)).toMatchObject({ isError: true });
    expect(await registry.callTool('range_instance_sync_template', scopes, { ...args, confirmationId: 'confirm-1', idempotencyKey: 'idem-1' }))
      .toMatchObject({ structuredContent: { result: { id: 'tpl-1' } } });
    expect(sync).toHaveBeenLastCalledWith('range-1', 8, 11, { confirmationId: 'confirm-1', idempotencyKey: 'idem-1' });
    expect(client.saveRangeInstanceDraft).not.toHaveBeenCalled();
    expect(client.getRangeInstance).not.toHaveBeenCalled();
    await expect(registry.callTool('range_instance_sync_template', scopes, { ...args, topologyGraph: authoringGraph })).rejects.toThrow('Invalid input');
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it('derives Tencent creation metadata from the verified fixed workspace for an ordinary template author', async () => {
    const client = createClientStub();
    (client.getCurrentCloudWorkspace as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'tencent-workspace', provider: 'tencent_cloud', accountUid: null, isReadOnly: false,
      activeCloudAccountContextId: null, contexts: [], capabilities: { provisioning: true, rangeProvisioning: false, imageImport: true, billingSync: false } });
    const registry = createToolRegistry(client);
    const graph = structuredClone(authoringGraph);
    const host = graph.nodes.find(node => node.kind === 'ecs')!;
    if (host.kind === 'ecs') { host.cpu = 2; host.memory = 2; }
    await registry.callTool('range_template_create', ['templates:write'], { name: '腾讯靶场', topologyGraph: graph }, 'user');
    const payload = (client.createRangeTemplate as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(JSON.stringify(payload.scenarioTemplateSpec.runtimePreferences.instanceTypePolicies)).not.toContain('ecs.');
    expect(client.getCurrentCloudWorkspace).toHaveBeenCalledOnce();
    expect(client.fetchCloudConfig).not.toHaveBeenCalled();
    expect(client.createRangeTemplate).toHaveBeenCalledWith(expect.objectContaining({
      scenarioTemplateSpec: expect.objectContaining({ metadata: expect.objectContaining({ cloudProvider: 'tencent_cloud' }) }),
      compiledProvisionSpec: expect.objectContaining({ identity: expect.objectContaining({ cloudProvider: 'tencent_cloud' }) }),
      compiledSpec: expect.objectContaining({ resources: expect.arrayContaining([expect.objectContaining({ provider: 'tencent_cloud' })]) }),
    }), expect.anything());
  });

  it('prefers resolved platform image OS metadata when compiling authored templates', async () => {
    const client = createClientStub();
    const registry = createToolRegistry(client);
    (client.listPlatformImages as ReturnType<typeof vi.fn>).mockResolvedValue([{ id: 'asset-nginx', osType: 'linux', platform: 'Ubuntu 24.04' }]);

    const compatibleGraph = structuredClone(authoringGraph);
    const compatibleHost = compatibleGraph.nodes.find((node) => node.kind === 'ecs')!;
    if (compatibleHost.kind === 'ecs') {
      compatibleHost.imageName = 'Windows-compatible Ubuntu';
      compatibleHost.customPassword = '/Abcd1234';
    }
    await registry.callTool('range_template_create', ['templates:write'], { name: '兼容别名靶场', topologyGraph: compatibleGraph });
    expect(client.createRangeTemplate).toHaveBeenCalledTimes(1);

    const renamedGraph = structuredClone(authoringGraph);
    const renamedHost = renamedGraph.nodes.find((node) => node.kind === 'ecs')!;
    (client.listPlatformImages as ReturnType<typeof vi.fn>).mockResolvedValue([{ id: 'asset-nginx', osType: 'windows', platform: 'Windows Server 2022' }]);
    (client.createRangeTemplate as ReturnType<typeof vi.fn>).mockClear();
    if (renamedHost.kind === 'ecs') {
      renamedHost.imageName = 'Server 2022';
      renamedHost.customPassword = '/Abcd1234';
    }
    await expect(registry.callTool('range_template_create', ['templates:write'], { name: '改名靶场', topologyGraph: renamedGraph }))
      .rejects.toThrow('Windows instance passwords must not start with a forward slash');
    expect(client.createRangeTemplate).not.toHaveBeenCalled();
  });

  it('skips local Windows password guesses when the image catalog cannot be read', async () => {
    const client = createClientStub();
    (client.listPlatformImages as ReturnType<typeof vi.fn>).mockRejectedValue(new PlatformApiError(403, 'delegated token lacks images:read'));

    const graph = structuredClone(authoringGraph);
    const host = graph.nodes.find((node) => node.kind === 'ecs')!;
    if (host.kind === 'ecs') {
      host.imageName = 'Windows-compatible Ubuntu';
      host.customPassword = '/Abcd1234';
    }

    await createToolRegistry(client).callTool('range_template_create', ['templates:write'], { name: '降级靶场', topologyGraph: graph });
    expect(client.createRangeTemplate).toHaveBeenCalledTimes(1);
  });

  it('keeps OS hints from a readable catalog view when the other view fails', async () => {
    const client = createClientStub();
    (client.listPlatformImages as ReturnType<typeof vi.fn>)
      .mockRejectedValueOnce(new PlatformApiError(403, 'platform view denied'))
      .mockResolvedValueOnce([{ id: 'asset-nginx', osType: 'linux', platform: 'Ubuntu 24.04' }]);

    const graph = structuredClone(authoringGraph);
    const host = graph.nodes.find((node) => node.kind === 'ecs')!;
    if (host.kind === 'ecs') {
      host.imageName = 'Windows-compatible Ubuntu';
      host.customPassword = '/Abcd1234';
    }

    await createToolRegistry(client).callTool('range_template_create', ['templates:write'], { name: '视图隔离靶场', topologyGraph: graph });
    expect(client.createRangeTemplate).toHaveBeenCalledTimes(1);
  });

  it('prefers resolved platform image OS metadata when saving an instance draft', async () => {
    const client = createClientStub();
    (client.getRangeInstance as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'range-1',
      name: 'Range',
      cloudProvider: 'alibaba_cloud',
      draftRevision: 3,
      draftTopologyGraph: authoringGraph,
      draftScenarioTemplateSpec: { metadata: { cloudProvider: 'alibaba_cloud' } },
    });
    (client.listPlatformImages as ReturnType<typeof vi.fn>).mockResolvedValue([{ id: 'asset-nginx', osType: 'linux', platform: 'Ubuntu 24.04' }]);

    const graph = structuredClone(authoringGraph);
    const host = graph.nodes.find((node) => node.kind === 'ecs')!;
    if (host.kind === 'ecs') {
      host.imageName = 'Windows-compatible Ubuntu';
      host.customPassword = '/Abcd1234';
    }

    await createToolRegistry(client).callTool('range_instance_topology_save', ['ranges:write'], { rangeInstanceId: 'range-1', expectedDraftRevision: 3, topologyGraph: graph });
    expect(client.saveRangeInstanceDraft).toHaveBeenCalled();
  });

  it('preserves Tencent metadata when compiling an existing instance draft', async () => {
    const client = createClientStub();
    (client.getRangeInstance as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'tencent-range', name: 'Tencent range', cloudProvider: 'tencent_cloud', draftRevision: 1,
      draftScenarioTemplateSpec: { metadata: { cloudProvider: 'tencent_cloud' } } });
    await createToolRegistry(client).callTool('range_instance_topology_save', ['ranges:write'], { rangeInstanceId: 'tencent-range', expectedDraftRevision: 1, topologyGraph: authoringGraph });
    expect(client.saveRangeInstanceDraft).toHaveBeenCalledWith('tencent-range', expect.objectContaining({
      draftScenarioTemplateSpec: expect.objectContaining({ metadata: expect.objectContaining({ cloudProvider: 'tencent_cloud' }) }),
      draftCompiledProvisionSpec: expect.objectContaining({ identity: expect.objectContaining({ cloudProvider: 'tencent_cloud' }) }),
    }));
  });

  it.each([null, { isReadOnly: true }, { provider: 'unknown' }, { capabilities: { provisioning: false } }, { capabilities: null }])('refuses unverified creation workspace %j before a template write', async overrides => {
    const client = createClientStub();
    const current = await client.getCurrentCloudWorkspace();
    (client.getCurrentCloudWorkspace as ReturnType<typeof vi.fn>).mockReset().mockResolvedValue(overrides === null ? null : { ...current, ...overrides });
    await expect(createToolRegistry(client).callTool('range_template_create', ['templates:write'], { name: 'blocked', topologyGraph: authoringGraph })).rejects.toThrow('已验证');
    expect(client.createRangeTemplate).not.toHaveBeenCalled();
    expect(client.fetchCloudConfig).not.toHaveBeenCalled();
  });

  it('compiles a new topology graph before forwarding template creation', async () => {
    const client = createClientStub();
    const registry = createToolRegistry(client);

    await registry.callTool('range_template_create', ['templates:write'], {
      name: 'Web DMZ',
      topologyGraph: authoringGraph,
    });

    expect(client.createRangeTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        topologyGraph: authoringGraph,
        topologySpec: expect.objectContaining({ publicEntry: { hostKey: 'ecs-nginx', protocols: [{ protocol: 'ssh', port: 22 }, { protocol: 'http', port: 80 }] } }),
        scenarioTemplateSpec: expect.objectContaining({
          metadata: expect.objectContaining({ name: 'Web DMZ' }),
          topology: expect.objectContaining({
            vpcCidr: '10.0.0.0/16',
            secondaryVpcCidrs: ['172.16.0.0/16', '192.168.0.0/16'],
          }),
        }),
        compiledProvisionSpec: expect.objectContaining({ dnatEntries: [expect.objectContaining({ hostKey: 'ecs-nginx', externalPort: 80 })] }),
        compiledSpec: expect.objectContaining({
          schemaVersion: '1.0.0',
          topology: expect.objectContaining({ publicEntryHostKey: 'ecs-nginx' }),
          resources: expect.arrayContaining([
            expect.objectContaining({ id: 'router-main', type: 'router' }),
            expect.objectContaining({ id: 'switch-dmz', type: 'switch' }),
            expect.objectContaining({ id: 'ecs-nginx', type: 'host' }),
          ]),
        }),
      }),
      { idempotencyKey: undefined, confirmationId: undefined },
    );

    const payload = (client.createRangeTemplate as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
      topologyGraph: ScenarioGraphDraft;
      topologySpec: { hosts: Array<{ key: string; exposePublic: boolean }> };
      scenarioTemplateSpec: { hosts: Array<{ key: string; exposePublic: boolean }> };
      compiledProvisionSpec: { hosts: Array<{ key: string; exposePublic: boolean }> };
      compiledSpec: { resources: Array<{ id: string; config: { exposePublic?: boolean } }> };
    };
    expect(payload.topologyGraph.nodes.find((node) => node.id === 'ecs-nginx')).toMatchObject({
      exposePublic: false,
      role: 'web',
    });
    expect(payload.topologySpec.hosts).toEqual([expect.objectContaining({ key: 'ecs-nginx', exposePublic: true })]);
    expect(payload.scenarioTemplateSpec.hosts).toEqual([expect.objectContaining({ key: 'ecs-nginx', exposePublic: true })]);
    expect(payload.compiledProvisionSpec.hosts).toEqual([expect.objectContaining({ key: 'ecs-nginx', exposePublic: true })]);
    expect(payload.compiledSpec.resources.find((resource) => resource.id === 'ecs-nginx')?.config.exposePublic).toBe(true);
  });

  it('creates a template with the API contract instead of caller-supplied server metadata', async () => {
    const client = createClientStub();
    const registry = createToolRegistry(client);

    await registry.callTool('range_template_create', ['templates:write'], {
      name: 'Web DMZ',
      description: 'Public web entry template',
      topologyGraph: authoringGraph,
    });

    const payload = (client.createRangeTemplate as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload).toMatchObject({
      name: 'Web DMZ',
      description: 'Public web entry template',
      topologyGraph: authoringGraph,
    });
    expect(payload).not.toHaveProperty('slug');
    expect(payload).not.toHaveProperty('version');
    expect(payload).not.toHaveProperty('cloudProvider');
    expect(payload).not.toHaveProperty('iacType');
    expect(payload).not.toHaveProperty('modulePathOrRef');
  });

  it('detects and saves a complete topology only after compilation succeeds', async () => {
    const client = createClientStub();
    (client.getRangeTemplate as ReturnType<typeof vi.fn>).mockResolvedValue(createAuthoringTemplate());
    const registry = createToolRegistry(client);

    await registry.callTool('range_template_topology_detect_and_save', ['templates:write'], {
      templateId: 'tpl-1',
      expectedRevision: 7,
      topologyGraph: authoringGraph,
    });

    expect(client.saveRangeTemplateTopology).toHaveBeenCalledWith(
      'tpl-1',
      expect.objectContaining({
        expectedRevision: 7,
        topologyGraph: authoringGraph,
        topologySpec: expect.objectContaining({
          publicEntry: { hostKey: 'ecs-nginx', protocols: [{ protocol: 'ssh', port: 22 }, { protocol: 'http', port: 80 }] },
        }),
        scenarioTemplateSpec: expect.any(Object),
        compiledProvisionSpec: expect.any(Object),
      }),
      { idempotencyKey: undefined, confirmationId: undefined },
    );
  });

  it('detects and saves a template when public detail hides server-owned metadata', async () => {
    const client = createClientStub();
    const { version: _version, modulePathOrRef: _modulePathOrRef, ...publicTemplate } = createAuthoringTemplate();
    (client.getRangeTemplate as ReturnType<typeof vi.fn>).mockResolvedValue(publicTemplate);
    const registry = createToolRegistry(client);

    await registry.callTool('range_template_topology_detect_and_save', ['templates:write'], {
      templateId: 'tpl-1',
      expectedRevision: 7,
      topologyGraph: authoringGraph,
    });

    expect(client.saveRangeTemplateTopology).toHaveBeenCalledWith(
      'tpl-1',
      expect.objectContaining({
        scenarioTemplateSpec: expect.objectContaining({
          metadata: expect.objectContaining({ version: 'v1' }),
        }),
      }),
      { idempotencyKey: undefined, confirmationId: undefined },
    );
  });

  it('rejects caller-supplied compiled artifacts during template creation', async () => {
    const client = createClientStub();
    const registry = createToolRegistry(client);

    await expect(
      registry.callTool('range_template_create', ['templates:write'], {
        name: 'Web DMZ',
        topologyGraph: authoringGraph,
        compiledProvisionSpec: { forged: true },
      }),
    ).rejects.toThrow('compiledProvisionSpec');
    expect(client.createRangeTemplate).not.toHaveBeenCalled();
  });

  it('redacts template custom passwords from a read-only MCP response', async () => {
    const client = createClientStub();
    const graph = structuredClone(authoringGraph);
    const host = graph.nodes.find((node) => node.id === 'ecs-nginx')!;

    if (host.kind !== 'ecs') {
      throw new Error('Expected an ECS node');
    }

    host.customPassword = 'SecretPass123!';
    (client.getRangeTemplate as ReturnType<typeof vi.fn>).mockResolvedValue(createAuthoringTemplate(graph));
    const registry = createToolRegistry(client);

    const result = await registry.callTool('range_template_get', ['templates:read'], { templateId: 'tpl-1' });

    expect(JSON.stringify(result)).not.toContain('SecretPass123!');
    expect(JSON.stringify(result)).not.toContain('customPassword');
  });

  it('redacts custom passwords from detection-and-save results', async () => {
    const graph = structuredClone(authoringGraph);
    const host = graph.nodes.find((node) => node.id === 'ecs-nginx')!;

    if (host.kind !== 'ecs') {
      throw new Error('Expected an ECS node');
    }

    host.customPassword = 'SecretPass123!';
    const client = createClientStub();
    (client.getRangeTemplate as ReturnType<typeof vi.fn>).mockResolvedValue(createAuthoringTemplate(graph));
    const registry = createToolRegistry(client);

    const result = await registry.callTool('range_template_topology_detect_and_save', ['templates:write'], {
      templateId: 'tpl-1',
      expectedRevision: 7,
      topologyGraph: graph,
    });

    expect(JSON.stringify(result)).not.toContain('SecretPass123!');
    expect(JSON.stringify(result)).not.toContain('customPassword');
  });

  it('preserves a redacted custom password during a whole-graph replacement unless explicitly changed', async () => {
    const client = createClientStub();
    const storedGraph = structuredClone(authoringGraph);
    const storedHost = storedGraph.nodes.find((node) => node.id === 'ecs-nginx')!;

    if (storedHost.kind !== 'ecs') {
      throw new Error('Expected an ECS node');
    }

    storedHost.customPassword = 'SecretPass123!';
    (client.getRangeTemplate as ReturnType<typeof vi.fn>).mockResolvedValue(createAuthoringTemplate(storedGraph));
    const registry = createToolRegistry(client);

    await registry.callTool('range_template_topology_detect_and_save', ['templates:write'], {
      templateId: 'tpl-1',
      expectedRevision: 7,
      topologyGraph: structuredClone(authoringGraph),
    });

    expect(client.saveRangeTemplateTopology).toHaveBeenCalledWith(
      'tpl-1',
      expect.objectContaining({
        expectedRevision: 7,
        topologyGraph: expect.objectContaining({
          nodes: expect.arrayContaining([expect.objectContaining({ id: 'ecs-nginx', customPassword: 'SecretPass123!' })]),
        }),
      }),
      { idempotencyKey: undefined, confirmationId: undefined },
    );
  });

  it('publishes structured schemas for the frontend template workflows', () => {
    const registry = createToolRegistry(createClientStub());
    const tools = registry.listTools(['templates:write']);
    const create = tools.find((tool) => tool.name === 'range_template_create');
    const update = tools.find((tool) => tool.name === 'range_template_update');
    const detectAndSave = tools.find((tool) => tool.name === 'range_template_topology_detect_and_save');

    expect(create?.inputSchema).toBeDefined();
    expect(update?.inputSchema).toBeDefined();
    expect(detectAndSave?.inputSchema).toBeDefined();
    expect(create?.inputSchema?.safeParse({ name: 'only-a-name' }).success).toBe(false);
    expect(create?.inputSchema?.safeParse({ name: 'Web DMZ', topologyGraph: authoringGraph }).success).toBe(true);
    expect(
      create?.inputSchema?.safeParse({
        name: 'Web DMZ',
        slug: 'caller-must-not-set-this',
        topologyGraph: authoringGraph,
      }).success,
    ).toBe(false);
    expect(update?.inputSchema?.safeParse({ templateId: 'tpl-1', updates: { compiledProvisionSpec: { forged: true } } }).success).toBe(false);
    expect(detectAndSave?.inputSchema?.safeParse({ templateId: 'tpl-1' }).success).toBe(false);
  });

  it('publishes a structured input schema for every exposed tool', () => {
    const registry = createToolRegistry(createClientStub());
    const scopes = [
      'templates:read', 'templates:write', 'templates:publish', 'templates:delete',
      'images:read', 'images:write', 'ranges:read', 'ranges:create', 'ranges:write', 'ranges:control', 'ranges:destroy',
      'instances:read', 'instances:create', 'instances:destroy', 'instances:control', 'instances:credentials:read',
      'jobs:read', 'users:read', 'users:write', 'billing:read', 'billing:sync', 'settings:read', 'settings:write',
    ];

    const tools = registry.listTools(scopes, 'admin');

    expect(new Set(tools.map(tool => tool.name)).size).toBe(tools.length);
    expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
      'resource_patrol_get', 'resource_patrol_manager_set', 'resource_alert_list',
      'resource_alert_reclaim_preview', 'resource_alert_reclaim',
    ]));
    expect(tools.every((tool) => tool.inputSchema)).toBe(true);
    expect(tools.every((tool) => tool.outputSchema?.safeParse({}).success === false)).toBe(true);
    expect(
      tools
        .filter((tool) => !/[^\x00-\x7F]/.test(tool.title) || !/[^\x00-\x7F]/.test(tool.description))
        .map((tool) => tool.name),
    ).toEqual([]);
  });

  it('exposes every safe-to-automate image-center action from the frontend', () => {
    const registry = createToolRegistry(createClientStub());
    const tools = registry.listTools(['images:read', 'images:write'], 'admin');
    const expectedNames = [
      'image_catalog_list',
      'image_catalog_sync',
      'image_catalog_custom_delete',
      'image_import_job_list',
      'image_import_job_retry',
    ];

    expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(expectedNames));

    for (const name of expectedNames) {
      expect(tools.find((tool) => tool.name === name)).toMatchObject({
        name,
        title: expect.any(String),
        description: expect.stringMatching(/[^\x00-\x7F]/),
        inputSchema: expect.anything(),
        outputSchema: expect.anything(),
        annotations: expect.any(Object),
      });
    }
  });

  it('exposes every billing page action with a scoped MCP definition', () => {
    const registry = createToolRegistry(createClientStub());
    const tools = registry.listTools(['billing:read', 'billing:sync'], 'admin');
    const expectedNames = [
      'billing_summary_get',
      'billing_user_list',
      'billing_user_summary_get',
      'billing_user_group_list',
      'billing_platform_group_list',
      'billing_user_item_list',
      'billing_platform_item_list',
      'billing_anomaly_list',
      'billing_sync',
      'billing_export_platform_csv',
      'billing_export_users_csv',
      'billing_export_user_csv',
    ];

    expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(expectedNames));

    for (const name of expectedNames) {
      expect(tools.find((tool) => tool.name === name)).toMatchObject({
        name,
        title: expect.any(String),
        description: expect.stringMatching(/[^\x00-\x7F]/),
        inputSchema: expect.anything(),
        outputSchema: expect.anything(),
        annotations: expect.any(Object),
      });
    }
  });

  it('returns a result envelope for arrays and objects', async () => {
    const registry = createToolRegistry(createClientStub());

    await expect(registry.callTool('platform_image_list', ['images:read'], {})).resolves.toMatchObject({
      structuredContent: {
        result: [{ id: 'img-1' }],
      },
      content: [{ type: 'text', text: expect.stringContaining('"result"') }],
    });
  });

  it('restricts container collection to admins and forwards the confirmed digest and idempotency key', async () => {
    const client = createClientStub();
    const registry = createToolRegistry(client);
    const digest = 'a'.repeat(64);
    await expect(registry.callTool('mogong_container_collect_preview', ['images:read'], {}, 'admin')).resolves.toMatchObject({ structuredContent: { result: { digest, toCollect: 1 } } });
    await expect(registry.callTool('mogong_container_collect_all', ['images:write'], { catalogDigest: digest, confirmationId: 'confirm', idempotencyKey: 'once' }, 'admin')).resolves.toMatchObject({ structuredContent: { result: { added: 1 } } });
    expect(client.collectMogongContainers).toHaveBeenCalledWith(digest, { confirmationId: 'confirm', idempotencyKey: 'once' });
    await expect(registry.callTool('mogong_container_collect_all', ['images:write'], { catalogDigest: digest }, 'user')).rejects.toThrow('Forbidden tool');
  });

  it('rejects caller-supplied derived fields during a template update', async () => {
    const registry = createToolRegistry(createClientStub());

    await expect(
      registry.callTool('range_template_update', ['templates:write'], {
        templateId: 'tpl-1',
        expectedRevision: 7,
        updates: { compiledProvisionSpec: { forged: true } },
      }),
    ).rejects.toThrow('compiledProvisionSpec');
  });

  it('filters tools by scopes', () => {
    const registry = createToolRegistry(createClientStub());
    const tools = registry.listTools(['templates:read', 'instances:read']);

    expect(tools.map((tool) => tool.name)).toContain('range_template_list');
    expect(tools.map((tool) => tool.name)).toContain('single_instance_get');
    expect(tools.map((tool) => tool.name)).not.toContain('single_instance_destroy');
  });

  it('maps mutation tools to client calls', async () => {
    const client = createClientStub();
    const registry = createToolRegistry(client);

    await registry.callTool('range_instance_launch', ['ranges:create'], {
      templateId: 'tpl-1',
      name: 'range-a',
      expiresAt: '2026-07-20T00:00:00.000Z',
      idempotencyKey: 'idem-1',
      confirmationId: 'confirm-1',
    });

    expect(client.launchRange).toHaveBeenCalledWith(
      { templateId: 'tpl-1', name: 'range-a', expiresAt: '2026-07-20T00:00:00.000Z' },
      { idempotencyKey: 'idem-1', confirmationId: 'confirm-1' },
    );
  });

  it('normalizes confirmed range lifecycle results to stable resource IDs', async () => {
    const client = createClientStub();
    (client.getRangeInstance as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'range-2',
      draftRevision: 7,
      sourceTemplateRevision: 11,
      runtimeScenarioTemplateSpec: {
        metadata: {
          name: 'Web DMZ',
          slug: 'web-dmz',
          version: '1.0.0',
          cloudProvider: 'alibaba_cloud',
          iacType: 'opentofu',
        },
        topology: {
          vpcCidr: '10.0.0.0/16',
        },
      },
    });
    (client.saveRangeInstanceDraft as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'range-2',
      draftRevision: 8,
      sourceTemplateRevision: 11,
    });
    (client.launchRange as ReturnType<typeof vi.fn>).mockResolvedValue({
      rangeInstanceId: 'range-2',
      jobId: 'job-2',
    });
    (client.syncRangeInstanceTemplate as ReturnType<typeof vi.fn>).mockResolvedValue({
      rangeInstanceId: 'range-2',
      templateId: 'tpl-2',
    });
    const registry = createToolRegistry(client);

    await expect(
      registry.callTool('range_instance_launch', ['ranges:create'], {
        templateId: 'tpl-1',
        name: 'range-a',
        expiresAt: '2026-07-20T00:00:00.000Z',
      }),
    ).resolves.toMatchObject({
      structuredContent: { result: { id: 'range-2', jobId: 'job-2' } },
    });

    await expect(
      registry.callTool('range_instance_sync_template', ['ranges:write', 'templates:write'], {
        rangeInstanceId: 'range-2',
        expectedDraftRevision: 8, expectedTemplateRevision: 11,
      }),
    ).resolves.toMatchObject({
      structuredContent: { result: { id: 'tpl-2', rangeInstanceId: 'range-2' } },
    });
    expect(client.syncRangeInstanceTemplate).toHaveBeenCalledWith(
      'range-2',
      8,
      11,
      { idempotencyKey: undefined, confirmationId: undefined },
    );
  });

  it('keeps cloud-config operation metadata out of the configuration payload', async () => {
    const client = createClientStub();
    const registry = createToolRegistry(client);

    await registry.callTool('cloud_config_update', ['settings:write'], {
      defaultRegion: 'cn-shanghai',
      idempotencyKey: 'config-update-1',
      confirmationId: 'confirm-1',
    }, 'admin');

    expect(client.saveCloudConfig).toHaveBeenCalledWith(
      { defaultRegion: 'cn-shanghai' },
      { idempotencyKey: 'config-update-1', confirmationId: 'confirm-1' },
    );
  });

  it('keeps admin-user operation metadata out of the user payload', async () => {
    const client = createClientStub();
    const registry = createToolRegistry(client);

    await registry.callTool('admin_user_create', ['users:write'], {
      username: 'mcp-test-user',
      password: 'TestPassword123!',
      role: 'user',
      idempotencyKey: 'user-create-1',
      confirmationId: 'confirm-1',
    }, 'admin');

    expect(client.createAdminUser).toHaveBeenCalledWith(
      { username: 'mcp-test-user', password: 'TestPassword123!', role: 'user' },
      { idempotencyKey: 'user-create-1', confirmationId: 'confirm-1' },
    );
  });

  it('returns a structured confirmation requirement', async () => {
    const client = createClientStub();
    (client.launchRange as ReturnType<typeof vi.fn>).mockRejectedValue(
      new PlatformApiError(409, 'confirmation required', {
        message: { code: 'CONFIRMATION_REQUIRED', confirmationId: 'confirm-1', idempotencyKey: 'idem-1' },
      }),
    );
    const registry = createToolRegistry(client);

    await expect(
      registry.callTool('range_instance_launch', ['ranges:create'], {
        templateId: 'tpl-1',
        name: 'range-a',
        expiresAt: '2026-07-20T00:00:00.000Z',
        idempotencyKey: 'idem-1',
      }),
    ).resolves.toMatchObject({
      isError: true,
      structuredContent: {
        result: {
          error: { message: { code: 'CONFIRMATION_REQUIRED', confirmationId: 'confirm-1', idempotencyKey: 'idem-1' } },
        },
      },
    });
  });

  it('opens vnc without confirmation fields', async () => {
    const client = createClientStub();
    const registry = createToolRegistry(client);

    const result = await registry.callTool('single_instance_open_vnc', ['instances:read', 'instances:credentials:read'], {
      singleInstanceId: 'ins-1',
    });

    expect(client.openSingleInstanceVnc).toHaveBeenCalledWith('ins-1');
    expect(result.structuredContent).toEqual({ result: { status: 'accepted', vncUrl: 'wss://vnc' } });
  });

  it('exports a single instance batch as csv', async () => {
    const registry = createToolRegistry(createClientStub());

    const result = await registry.callTool('single_instance_batch_export_csv', ['instances:read', 'instances:credentials:read'], {
      batchId: 'batch-1',
    });

    expect(result.structuredContent).toEqual({
      result: {
        batchId: 'batch-1',
        batchName: 'batch-a',
        fileName: 'batch-a-instances.csv',
        rowCount: 1,
        csv: '实例名,公网 IP,账号,密码\nins-1,1.1.1.1,root,secret',
      },
    });
  });

  it('exposes a read-only single-instance specification check', async () => {
    const client = createClientStub();
    const registry = createToolRegistry(client);

    expect(registry.listTools(['instances:read']).map((tool) => tool.name)).toContain('single_instance_spec_check');

    await expect(
      registry.callTool('single_instance_spec_check', ['instances:read'], { cpu: 2, memory: 4 }),
    ).resolves.toMatchObject({
      structuredContent: {
        result: {
          exactAvailable: true,
          matches: [{ instanceTypeId: 'ecs.e-c1m2.large' }],
        },
      },
    });
    expect(client.getInstanceTypeAvailability).toHaveBeenCalledWith(2, 4);
  });

  it('checks availability before forwarding a single-instance launch', async () => {
    const client = createClientStub();
    const registry = createToolRegistry(client);

    await registry.callTool('single_instance_batch_launch', ['instances:read', 'instances:create'], {
      name: 'training-host',
      platformImageAssetId: 'img-1',
      cpu: 2,
      memory: 4,
      expiresAt: '2026-07-20T00:00:00.000Z',
      quantity: 1,
    });

    expect(client.getInstanceTypeAvailability).toHaveBeenCalledWith(2, 4);
    expect(client.launchSingleInstances).toHaveBeenCalledTimes(1);
    expect(client.getInstanceTypeAvailability.mock.invocationCallOrder[0]).toBeLessThan(
      (client.launchSingleInstances as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0],
    );
  });

  it('does not forward a single-instance launch when the specification is unavailable', async () => {
    const client = createClientStub();
    client.getInstanceTypeAvailability.mockResolvedValue({
      cpu: 2,
      memory: 4,
      regionId: 'cn-hangzhou',
      zoneId: 'cn-hangzhou-h',
      exactAvailable: false,
      matches: [],
      warning: '当前默认可用区没有精确匹配规格。',
    });
    const registry = createToolRegistry(client);

    await expect(
      registry.callTool('single_instance_batch_launch', ['instances:read', 'instances:create'], {
        name: 'training-host',
        platformImageAssetId: 'img-1',
        cpu: 2,
        memory: 4,
        expiresAt: '2026-07-20T00:00:00.000Z',
        quantity: 1,
      }),
    ).rejects.toThrow('当前默认可用区没有精确匹配规格。');
    expect(client.launchSingleInstances).not.toHaveBeenCalled();
  });

  it('does not forward a single-instance launch when the specification check fails', async () => {
    const client = createClientStub();
    client.getInstanceTypeAvailability.mockRejectedValue(new Error('规格校验服务暂不可用'));
    const registry = createToolRegistry(client);

    await expect(
      registry.callTool('single_instance_batch_launch', ['instances:read', 'instances:create'], {
        name: 'training-host',
        platformImageAssetId: 'img-1',
        cpu: 2,
        memory: 4,
        expiresAt: '2026-07-20T00:00:00.000Z',
        quantity: 1,
      }),
    ).rejects.toThrow('规格校验服务暂不可用');
    expect(client.launchSingleInstances).not.toHaveBeenCalled();
  });
});
