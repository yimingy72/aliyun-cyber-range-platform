import type { IncomingMessage, ServerResponse } from 'node:http';
import { ADMIN_SCOPES } from '../src/auth';
import { createHttpApp } from '../src/http-app';
import { createOAuthBroker } from '../src/oauth-broker';
import { createToolRegistry } from '../src/server';
import * as outputSchemas from '../src/tools/output-schemas';
import { settingsTools } from '../src/tools/settings';
import { PlatformApiClient, PlatformApiError } from '@aliyun-cyber-range/platform-api-client';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('tool-boundaries', () => {
describe('MCP tool scope, confirmation, and input boundaries', () => {
  it('range_instance_save_as_template requires both scopes and forwards only revision + idempotencyKey', async () => {
    const save = vi.fn().mockResolvedValue({ id: 'copy', templateId: 'copy', visibility: 'private' });
    const registry = createToolRegistry({ saveRangeInstanceAsTemplate: save } as any);
    const input = { rangeInstanceId: 'range', name: 'Copy', expectedDraftRevision: 3, idempotencyKey: 'copy-key' };
    await expect(registry.callTool('range_instance_save_as_template', ['ranges:read'], input)).rejects.toThrow('Forbidden');
    await expect(registry.callTool('range_instance_save_as_template', ['templates:write'], input)).rejects.toThrow('Forbidden');
    for (const invalid of [{ ...input, expectedDraftRevision: 0 }, { ...input, idempotencyKey: undefined }, { ...input, visibility: 'platform' }]) {
      await expect(registry.callTool('range_instance_save_as_template', ['ranges:read', 'templates:write'], invalid)).rejects.toThrow('Invalid input');
    }
    await expect(registry.callTool('range_instance_save_as_template', ['ranges:read', 'templates:write'], input)).resolves.toMatchObject({ structuredContent: { result: { templateId: 'copy' } } });
    expect(save).toHaveBeenCalledExactlyOnceWith('range', { name: 'Copy', expectedDraftRevision: 3 }, { idempotencyKey: 'copy-key' });
  });

  it('range_template_list rejects retired view=all and redacts secrets', async () => {
    const listRangeTemplates = vi.fn().mockResolvedValue([{ id: 'published-topology', customPassword: 'secret' }]);
    const registry = createToolRegistry({ listRangeTemplates } as never);
    await expect(registry.callTool('range_template_list', ['templates:read'], { view: 'all' })).rejects.toThrow('Invalid input');
    await expect(registry.callTool('range_template_list', [], { view: 'platform' })).rejects.toThrow('Forbidden');
    const result = await registry.callTool('range_template_list', ['templates:read'], { view: 'platform' });
    expect(result).toMatchObject({ structuredContent: { result: [{ id: 'published-topology' }] } });
    expect(JSON.stringify(result)).not.toContain('secret');
    listRangeTemplates.mockRejectedValue(new PlatformApiError(403, 'Workspace access denied'));
    await expect(registry.callTool('range_template_list', ['templates:read'], { view: 'platform' })).resolves.toMatchObject({ isError: true });
  });

  it('range_instance_topology_preview/apply binds exact previewToken and rejects injected topologyGraph', async () => {
    const preview = vi.fn().mockResolvedValue({ id: 'range', previewToken: 'preview', kind: 'expected-topology-diff' });
    const apply = vi.fn()
      .mockRejectedValueOnce(new PlatformApiError(409, 'confirm', { code: 'CONFIRMATION_REQUIRED', confirmationId: 'confirm', idempotencyKey: 'idem' }))
      .mockResolvedValue({ jobId: 'update-job' });
    const save = vi.fn();
    const registry = createToolRegistry({ previewRangeInstanceDraft: preview, applyRangeInstanceDraft: apply, saveRangeInstanceDraft: save } as any);
    await expect(registry.callTool('range_instance_topology_preview', ['ranges:read'], { rangeInstanceId: 'range', expectedDraftRevision: 2 }))
      .resolves.toMatchObject({ structuredContent: { result: { previewToken: 'preview' } } });
    const input = { rangeInstanceId: 'range', expectedDraftRevision: 2, previewToken: 'preview' };
    await expect(registry.callTool('range_instance_topology_apply', ['ranges:write', 'ranges:control'], input)).resolves.toMatchObject({ isError: true });
    await expect(registry.callTool('range_instance_topology_apply', ['ranges:write', 'ranges:control'], { ...input, idempotencyKey: 'idem', confirmationId: 'confirm' }))
      .resolves.toMatchObject({ structuredContent: { result: { jobId: 'update-job' } } });
    expect(save).not.toHaveBeenCalled();
    await expect(registry.callTool('range_instance_topology_apply', ['ranges:write', 'ranges:control'], { ...input, topologyGraph: {} })).rejects.toThrow('Invalid input');
  });

  it('range_instance_node_apply_dns enforces ranges:control, strict schema, and two-stage confirmation', async () => {
    const run = vi.fn()
      .mockRejectedValueOnce(new PlatformApiError(409, 'confirm', { code: 'CONFIRMATION_REQUIRED', confirmationId: 'confirm-dns', idempotencyKey: 'apply-dns' }))
      .mockResolvedValue({ status: 'verified', action: 'apply-dns' });
    const registry = createToolRegistry({ runRangeInstanceNodeAction: run } as any);
    const tool = 'range_instance_node_apply_dns';
    const input = { rangeInstanceId: 'range-1', nodeId: 'host-1' };
    expect(registry.listTools(['ranges:control']).find(item => item.name === tool)?.annotations?.destructiveHint).toBe(true);
    await expect(registry.callTool(tool, ['ranges:read'], input)).rejects.toThrow('Forbidden');
    for (const extra of [{ command: 'whoami' }, { dns: { servers: ['8.8.8.8'] } }, { instanceId: 'ins-other' }]) {
      await expect(registry.callTool(tool, ['ranges:control'], { ...input, ...extra })).rejects.toThrow('Invalid input');
    }
    await expect(registry.callTool(tool, ['ranges:control'], input)).resolves.toMatchObject({ isError: true, structuredContent: { result: { error: { code: 'CONFIRMATION_REQUIRED' } } } });
    await expect(registry.callTool(tool, ['ranges:control'], { ...input, confirmationId: 'confirm-dns', idempotencyKey: 'apply-dns' })).resolves.toMatchObject({ structuredContent: { result: { action: 'apply-dns' } } });
  });

  it('range_instance_node_reset separates read-only preview from destructive confirmed reset', async () => {
    const preview = {
      version: 1, rangeInstanceId: 'r', cloudWorkspaceId: 'space', ownerUserId: 'u', nodeId: 'n', nodeName: 'Smoke Node',
      instanceId: 'i-temp', systemDiskId: 'd-temp', imageId: 'm-image', sourceJobId: 'birth', tagJobId: 'birth',
      cloudAccountContextId: 'ctx', accountUid: '1', regionId: 'cn-beijing', originalPowerState: 'Running',
      dataDiskIds: [], networkDigest: 'a'.repeat(64), autoReleaseTime: null, expiresAt: null, hasDns: false,
      planDigest: 'b'.repeat(64), destructive: true,
    };
    const run = vi.fn()
      .mockRejectedValueOnce(new PlatformApiError(409, 'confirm', { code: 'CONFIRMATION_REQUIRED', confirmationId: 'confirm', idempotencyKey: 'reset-1' }))
      .mockResolvedValue({ status: 'accepted', action: 'reset', jobId: 'reset-job' });
    const registry = createToolRegistry({ previewRangeInstanceNodeReset: vi.fn(async () => preview), runRangeInstanceNodeAction: run } as any);
    await expect(registry.callTool('range_instance_node_reset_preview', ['ranges:read'], { rangeInstanceId: 'r', nodeId: 'n' })).resolves.toMatchObject({ structuredContent: { result: { systemDiskId: 'd-temp' } } });
    const input = { rangeInstanceId: 'r', nodeId: 'n', planDigest: preview.planDigest, confirmedNodeName: 'Smoke Node', idempotencyKey: 'reset-1' };
    await expect(registry.callTool('range_instance_node_reset', ['ranges:read'], input)).rejects.toThrow('Forbidden');
    for (const extra of [{ instanceId: 'i-foreign' }, { command: 'wipe' }]) {
      await expect(registry.callTool('range_instance_node_reset', ['ranges:control'], { ...input, ...extra })).rejects.toThrow('Invalid input');
    }
    await expect(registry.callTool('range_instance_node_reset', ['ranges:control'], input)).resolves.toMatchObject({ isError: true, structuredContent: { result: { error: { code: 'CONFIRMATION_REQUIRED' } } } });
    await expect(registry.callTool('range_instance_node_reset', ['ranges:control'], { ...input, confirmationId: 'confirm' })).resolves.toMatchObject({ structuredContent: { result: { jobId: 'reset-job' } } });
  });

  it('provision_job_get enforces jobs:read, explicit evidence flags, and bounded cloud resource IDs', async () => {
    const fetch = vi.fn(async (_url: string) => new Response(JSON.stringify({ id: 'job/source', status: 'succeeded', evidence: { coverage: 'platform_recorded_job_evidence', inventories: [], invalidInventoryCount: 0, steps: [], relatedJobs: [], billingResources: [] } })));
    const sdkRegistry = createToolRegistry(new PlatformApiClient({ baseUrl: 'https://platform.example', token: 'fixture-token', fetch: fetch as typeof globalThis.fetch }));
    await expect(sdkRegistry.callTool('provision_job_get', ['jobs:read'], { provisionJobId: 'job/source', includeEvidence: true }))
      .resolves.toMatchObject({ structuredContent: { result: { evidence: { coverage: 'platform_recorded_job_evidence' } } } });
    expect(fetch.mock.calls[0]?.[0]).toBe('https://platform.example/admin/provision-jobs/job%2Fsource?includeEvidence=true');

    const getProvisionJob = vi.fn(async () => ({ id: 'job-1', evidence: { cloudEvents: [] } }));
    const registry = createToolRegistry({ getProvisionJob } as any);
    await expect(registry.callTool('provision_job_get', [], { provisionJobId: 'job-1', includeEvidence: true })).rejects.toThrow('Forbidden');
    await expect(registry.callTool('provision_job_get', ['jobs:read'], { provisionJobId: 'job-1', includeEvidence: 'true' })).rejects.toThrow('Invalid input');
    for (const args of [{ cloudResourceIds: ['eip-owned'] }, { includeCloudEvents: true, cloudResourceIds: ['../../secret'] }, { includeCloudEvents: true, cloudResourceIds: Array.from({ length: 21 }, (_, i) => 'eip-' + i) }]) {
      await expect(registry.callTool('provision_job_get', ['jobs:read'], { provisionJobId: 'job-1', ...args })).rejects.toThrow('Invalid input');
    }
    expect(getProvisionJob).not.toHaveBeenCalled();
  });
});
});

describe('tool-contract-hardening', () => {
let server: ReturnType<typeof createHttpApp> | undefined;

let sdk: Client | undefined;

afterEach(async () => {
  await sdk?.close(); sdk = undefined;
  if (server) await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
  server = undefined;
});

async function connect(client: PlatformApiClient, scopes: string[], role?: 'admin' | 'user') {
  server = createHttpApp({ host: '127.0.0.1', port: 0, platformApiBaseUrl: 'https://fixture.invalid' }, {
    client, authenticateRequest: async () => ({ token: 'fixture-only', clientId: 'contract', scopes, extra: { role } }),
  });
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing fixture port');
  sdk = new Client({ name: 'tool-contract', version: '1' });
  await sdk.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)));
  return sdk;
}

describe('tool contract trust boundaries', () => {
  it('rejects unknown selectors over MCP before calling the platform API', async () => {
    const fetch = vi.fn();
    const client = new PlatformApiClient({ baseUrl: 'https://fixture.invalid', token: 'fixture-only', fetch });
    const sdk = await connect(client, ['ranges:control', 'instances:read', 'instances:credentials:read']);
    await sdk.listTools();
    for (const args of [{ cloudWorkspaceId: 'another-account' }, { defaultPassword: 'unexpected' }, { command: 'arbitrary' }]) {
      expect(await sdk.callTool({ name: 'range_instance_node_stop', arguments: { rangeInstanceId: 'range', nodeId: 'node', ...args } })).toMatchObject({ isError: true });
    }
    expect(await sdk.callTool({ name: 'single_instance_open_vnc', arguments: { singleInstanceId: 'single', description: 'not-a-pack' } })).toMatchObject({ isError: true });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([undefined, 'user'] as const)('does not treat admin scopes as an admin role (%s)', async role => {
    const fetch = vi.fn();
    const client = new PlatformApiClient({ baseUrl: 'https://fixture.invalid', token: 'fixture-only', fetch });
    const registry = createToolRegistry(client);
    const names = registry.listTools(ADMIN_SCOPES, role).map(tool => tool.name);
    for (const name of ['cloud_workspace_list', 'billing_summary_get', 'single_instance_network_destroy', 'cloud_config_update']) {
      expect(names).not.toContain(name);
      await expect(registry.callTool(name, ADMIN_SCOPES, {}, role)).rejects.toThrow('Forbidden tool');
    }
    const sdk = await connect(client, ADMIN_SCOPES, role);
    expect((await sdk.listTools()).tools.map(tool => tool.name)).not.toContain('billing_summary_get');
    expect(await sdk.callTool({ name: 'cloud_config_update', arguments: { defaultRegion: 'cn-shanghai' } })).toMatchObject({ isError: true });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('forwards a private catalog dependency only for administrators', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: 'private-asset', visibility: 'private' })));
    const registry = createToolRegistry(new PlatformApiClient({ baseUrl: 'https://fixture.invalid', token: 'fixture-only', fetch }));
    const input = { snapshotId: 'verified-snapshot', displayName: 'Migration VM', visibility: 'private' };
    await expect(registry.callTool('platform_image_collect', ['images:write'], input, 'user')).rejects.toThrow('Forbidden tool');
    const result = await registry.callTool('platform_image_collect', ['images:write'], input, 'admin');
    expect(result.structuredContent.result).toMatchObject({ visibility: 'private' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual(input);
  });

  it('requires both instance-control and image-write authority before creating a packed image', async () => {
    const fetch = vi.fn();
    const registry = createToolRegistry(new PlatformApiClient({ baseUrl: 'https://fixture.invalid', token: 'fixture-only', fetch }));
    for (const scopes of [['instances:control'], ['images:write']]) {
      expect(registry.listTools(scopes, 'admin').map(tool => tool.name)).not.toContain('single_instance_pack_image');
      await expect(registry.callTool('single_instance_pack_image', scopes, { singleInstanceId: 'single' }, 'admin')).rejects.toThrow('Forbidden tool');
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('forwards exact discard CAS and workspace headers through the HTTP SDK and returns platform conflicts', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ id: 'range/owned', draftRevision: 8, draftTopologyGraph: null })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ statusCode: 409, message: 'draft changed' }), { status: 409 }));
    const sdk = await connect(new PlatformApiClient({ baseUrl: 'https://fixture.invalid', token: 'actor-fixture', cloudWorkspaceId: 'space-a', fetch }), ['ranges:write']);
    await sdk.listTools();
    const args = { rangeInstanceId: 'range/owned', expectedDraftRevision: 7 };
    expect(await sdk.callTool({ name: 'range_instance_topology_discard', arguments: args })).toMatchObject({ structuredContent: { result: { id: 'range/owned', draftRevision: 8 } } });
    expect(await sdk.callTool({ name: 'range_instance_topology_discard', arguments: args })).toMatchObject({ isError: true, structuredContent: { result: { error: { statusCode: 409 } } } });
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetch.mock.calls) {
      expect(url).toBe('https://fixture.invalid/admin/ranges/range%2Fowned/draft?expectedDraftRevision=7');
      expect(init).toMatchObject({ method: 'DELETE', headers: { Authorization: 'Bearer actor-fixture', 'x-cloud-workspace-id': 'space-a' } });
      expect(init.body).toBeUndefined();
    }
  });

  it('rejects half or reversed billing windows before any synchronization or export', async () => {
    const fetch = vi.fn();
    const registry = createToolRegistry(new PlatformApiClient({ baseUrl: 'https://fixture.invalid', token: 'fixture-only', fetch }));
    for (const tool of registry.listTools(['billing:read', 'billing:sync'], 'admin')) {
      const target = tool.name === 'billing_user_summary_get' || tool.name === 'billing_user_item_list' || tool.name === 'billing_export_user_csv' ? { userId: 'user' } : {};
      for (const window of [{ startAt: '2026-10-10' }, { endAt: '2026-10-10' }, { startAt: '2026-10-11', endAt: '2026-10-10' }]) {
        await expect(registry.callTool(tool.name, tool.requiredScopes, { ...target, ...window }, 'admin')).rejects.toThrow('Invalid input');
      }
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('redacts access strings and nested default passwords from ordinary instance reads, while keeping network facts', async () => {
    const client = { getSingleInstance: vi.fn(async () => ({ id: 'single', accessEntry: { publicIp: '203.0.113.1', privateIp: '10.0.0.10', ssh: 'private-ssh' }, nested: { defaultPassword: 'private-default' }, runtimeCredentials: { host: { password: 'private-runtime' } } })) };
    const result = await createToolRegistry(client as never).callTool('single_instance_get', ['instances:read'], { singleInstanceId: 'single' });
    expect(result.structuredContent.result).toMatchObject({ accessEntry: { publicIp: '203.0.113.1', privateIp: '10.0.0.10' } });
    for (const secret of ['private-ssh', 'private-default', 'private-runtime']) expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('exports only matching batch members via the credentials API and fails on denied access', async () => {
    const access = vi.fn().mockResolvedValueOnce({ runtimeCredentials: { host: { username: 'root', password: 'explicit-secret' } }, accessEntry: { publicIp: '203.0.113.2' } })
      .mockRejectedValueOnce(new PlatformApiError(403, 'access denied'));
    const client = { listSingleInstances: async () => ({ batches: [{ batch: { id: 'owned-batch', name: 'safe' }, instances: [{ id: 'owned', name: '=formula', runtimeCredentials: { host: { password: 'incidental-list-secret' } } }] }, { batch: { id: 'unrelated' }, instances: [{ id: 'other' }] }], standaloneInstances: [] }), getSingleInstanceAccess: access };
    const registry = createToolRegistry(client as never);
    const args = { batchId: 'owned-batch', view: 'active' };
    const scopes = ['instances:read', 'instances:credentials:read'];
    const result = await registry.callTool('single_instance_batch_export_csv', scopes, args);
    expect(result.structuredContent.result).toMatchObject({ rowCount: 1, csv: "实例名,公网 IP,账号,密码\n'=formula,203.0.113.2,root,explicit-secret" });
    expect(JSON.stringify(result)).not.toContain('incidental-list-secret');
    expect(access).toHaveBeenCalledWith('owned');
    expect(await registry.callTool('single_instance_batch_export_csv', scopes, args)).toMatchObject({ isError: true });
    expect(access.mock.calls.every(([id]) => id === 'owned')).toBe(true);
  });

  it('neutralizes spreadsheet formulas in every exported credential cell', async () => {
    const client = {
      listSingleInstances: async () => ({ batches: [{ batch: { id: 'formula-batch', name: 'formula' }, instances: [{ id: 'formula-instance', name: '+name' }] }], standaloneInstances: [] }),
      getSingleInstanceAccess: async () => ({ runtimeCredentials: { host: { username: '=user', password: '+1+1' } }, accessEntry: { publicIp: '=ip' } }),
    };
    const registry = createToolRegistry(client as never);
    const result = await registry.callTool('single_instance_batch_export_csv', ['instances:read', 'instances:credentials:read'], { batchId: 'formula-batch', view: 'active' });
    expect(result.structuredContent.result).toMatchObject({ rowCount: 1, csv: "实例名,公网 IP,账号,密码\n'+name,'=ip,'=user,'+1+1" });
  });
  it('does not reflect supplied credentials or unexpected nested credential fields in platform errors', async () => {
    const secret = 'SyntheticPrivatePassword1!';
    const registry = createToolRegistry({ saveCloudConfig: async () => { throw new PlatformApiError(400, 'invalid', { code: 'REJECTED', message: `Cannot accept ${secret}`, requestId: 'safe-request', nested: { accessKeySecret: 'server-private', password: secret } }); } } as never);
    const output = await registry.callTool('cloud_config_update', ['settings:write'], { accessKeySecret: secret }, 'admin');
    expect(output).toMatchObject({ isError: true, structuredContent: { result: { error: { code: 'REJECTED', requestId: 'safe-request', message: 'Cannot accept [redacted]' } } } });
    for (const value of [secret, 'server-private']) expect(JSON.stringify(output)).not.toContain(value);
  });

  it('does not silently rebase a caller’s old whole-graph edit onto a newer template or runtime draft', async () => {
    const graph = { schemaVersion: '2.0.0', nodes: [
      { id: 'router', kind: 'router', label: 'Router' },
      { id: 'switch', kind: 'switch', label: 'Switch', zoneKey: 'zone', cidr: '10.0.0.0/24', purpose: 'private', aclRules: [], nat: { snatEnabled: false, dnatMappings: [] } },
      { id: 'host', kind: 'ecs', label: 'Host', zoneKey: 'zone', role: 'host', privateIp: '10.0.0.10', image: 'Image', imageId: 'image', platformImageAssetId: 'asset', imageStrategy: { mode: 'fixed', imageId: 'image' }, instanceTypeStrategy: { mode: 'auto' }, nics: [{ id: 'nic', switchId: 'switch', privateIp: '10.0.0.10' }] },
    ], edges: [{ id: 'router-switch', fromNodeId: 'router', toNodeId: 'switch', relationType: 'manual' }, { id: 'switch-host', fromNodeId: 'switch', toNodeId: 'host', relationType: 'manual' }] };
    const fetch = vi.fn(async (_url, init) => {
      expect(init?.method).toBe('GET');
      return new Response(JSON.stringify({ id: 'owned', revision: 8, draftRevision: 8 }));
    });
    const sdk = await connect(new PlatformApiClient({ baseUrl: 'https://fixture.invalid', token: 'fixture-only', fetch }), ['ranges:write', 'templates:write']);
    await sdk.listTools();
    expect(await sdk.callTool({ name: 'range_instance_topology_save', arguments: { rangeInstanceId: 'owned', expectedDraftRevision: 7, topologyGraph: graph } })).toMatchObject({ isError: true });
    expect(await sdk.callTool({ name: 'range_template_topology_detect_and_save', arguments: { templateId: 'owned', expectedRevision: 7, topologyGraph: graph } })).toMatchObject({ isError: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['https://fixture.invalid/admin/ranges/owned', 'https://fixture.invalid/admin/scenarios/owned']);
  });

  it('passes the caller metadata revision directly and preserves backend conflicts without fetching a newer revision', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ id: 'template', name: 'New name', revision: 8 })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ statusCode: 409, message: 'template changed' }), { status: 409 }));
    const sdk = await connect(new PlatformApiClient({ baseUrl: 'https://fixture.invalid', token: 'fixture-only', fetch }), ['templates:write']);
    await sdk.listTools();
    const args = { templateId: 'template', expectedRevision: 7, updates: { name: 'New name' } };
    expect(await sdk.callTool({ name: 'range_template_update', arguments: args })).toMatchObject({ structuredContent: { result: { revision: 8 } } });
    expect(await sdk.callTool({ name: 'range_template_update', arguments: args })).toMatchObject({ isError: true, structuredContent: { result: { error: { statusCode: 409 } } } });
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetch.mock.calls) {
      expect(url).toBe('https://fixture.invalid/admin/scenarios/template');
      expect(init).toMatchObject({ method: 'PATCH', body: JSON.stringify({ name: 'New name', expectedRevision: 7 }) });
    }
  });

  it('parses OpenStack workspace/context additive fields, validates reset preview schema, drops dead billing exports, and returns 400 on malformed OAuth broker URL', async () => {
    const osCtx = {
      cloudWorkspaceId: 'ws-os-1', id: 'ctx-os-1', provider: 'openstack' as const, displayName: 'OS Lab',
      accountUid: 'abcd1234:11111111-1111-4111-8111-111111111111', regionId: 'RegionOne', zoneId: 'nova',
      isActive: true, status: 'ready' as const, imageImportBucket: '', bucketStatus: 'unconfigured',
      providerConfig: { authUrl: 'https://keystone.lab.local:5000/v3', authType: 'application_credential' as const, targetAccessMode: 'platform_port_mapping' as const, containerRegistry: { type: 'harbor' as const, url: 'https://harbor.lab.local', pullHost: '10.37.129.10', project: 'cr', username: 'robot', hasPassword: true, futureRegistryViewField: 'ok' }, futureAdditiveField: 'ok' },
    };
    const osWs = { id: 'ws-os-1', provider: 'openstack' as const, accountUid: osCtx.accountUid, displayName: 'OS Lab', isReadOnly: false, activeCloudAccountContextId: 'ctx-os-1', contexts: [osCtx], capabilities: { provisioning: true, rangeProvisioning: true, imageImport: true, imageExport: true, objectStorage: true, billingSync: true, containerSingle: true, containerNetwork: true, containerMixedNetwork: true } };
    const wsOut = await settingsTools.find((t) => t.name === 'cloud_workspace_list')!.call({ client: { listCloudWorkspaces: vi.fn(async () => [osWs]) } as any } as any, {});
    expect((wsOut as any)[0].contexts[0].providerConfig.targetAccessMode).toBe('platform_port_mapping');
    const ctxOut = await settingsTools.find((t) => t.name === 'cloud_account_context_list')!.call({ client: { listCloudAccountContexts: vi.fn(async () => [osCtx]) } as any } as any, {});
    expect((ctxOut as any)[0].providerConfig.containerRegistry.hasPassword).toBe(true);

    const d = 'a'.repeat(64);
    const parsedReset = outputSchemas.rangeNodeResetPreviewOutputSchema.parse({
      result: { version: 1, provider: 'openstack', rangeInstanceId: 'r1', cloudWorkspaceId: 'ws1', ownerUserId: 'u1', nodeId: 'web', nodeName: 'web-01', instanceId: 'srv-1', systemDiskId: 'vol-1', imageId: 'img-1', sourceJobId: 'j1', tagJobId: 'j1', cloudAccountContextId: 'c1', accountUid: 'a1', regionId: 'RegionOne', originalPowerState: 'Running', teaching: { workspaceId: 'ws1', classId: 'cl1', learnerId: 'l1', attemptId: 'at1', paperItemId: 'pi1', deadline: '2026-12-31T00:00:00.000Z' }, dataDiskIds: [], networkDigest: d, autoReleaseTime: null, expiresAt: null, hasDns: false, planDigest: d, destructive: true },
    });
    expect((parsedReset.result as any).provider).toBe('openstack');
    expect('billingLineItemSchema' in outputSchemas).toBe(false);
    expect('billingGroupSchema' in outputSchemas).toBe(false);

    const prev = { ep: process.env.OIDC_TOKEN_ENDPOINT, sec: process.env.OIDC_UNIFIED_CLIENT_SECRET, key: process.env.OIDC_MCP_BROKER_KEY };
    process.env.OIDC_TOKEN_ENDPOINT = 'https://id.example.com/realms/cr/protocol/openid-connect/token';
    process.env.OIDC_UNIFIED_CLIENT_SECRET = 'test-client-secret';
    process.env.OIDC_MCP_BROKER_KEY = 'a'.repeat(64);
    try {
      const broker = createOAuthBroker({ port: 3001, platformApiBaseUrl: 'http://127.0.0.1:3000', publicUrl: 'https://range.example.com/mcp', oidcIssuer: 'https://id.example.com/realms/cr', oauthClientId: 'mcp-client', oauthRedirectUris: ['http://127.0.0.1:4321/callback'] } as any)!;
      let status = 200, body = '';
      const res = { get statusCode() { return status; }, set statusCode(c: number) { status = c; }, headersSent: false, writableEnded: false, destroyed: false, setHeader() {}, writeHead(c: number) { status = c; return res; }, end(chunk?: any) { body = String(chunk ?? ''); return res; }, destroy() { return res; } } as unknown as ServerResponse;
      expect(await broker({ url: 'http://[::1', method: 'GET', headers: { host: 'range.example.com' } } as IncomingMessage, res)).toBe(true);
      expect(status).toBe(400);
      expect(JSON.parse(body)).toEqual({ error: 'invalid_request' });
    } finally {
      if (prev.ep === undefined) delete process.env.OIDC_TOKEN_ENDPOINT; else process.env.OIDC_TOKEN_ENDPOINT = prev.ep;
      if (prev.sec === undefined) delete process.env.OIDC_UNIFIED_CLIENT_SECRET; else process.env.OIDC_UNIFIED_CLIENT_SECRET = prev.sec;
      if (prev.key === undefined) delete process.env.OIDC_MCP_BROKER_KEY; else process.env.OIDC_MCP_BROKER_KEY = prev.key;
    }
  });
});
});
