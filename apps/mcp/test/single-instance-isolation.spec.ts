import { describe, expect, it, vi } from 'vitest';
import { createToolRegistry } from '../src/server';
import { PlatformApiClient } from '@aliyun-cyber-range/platform-api-client';
const member = (id: string) => ({ id, name: id, singleInstanceConfig: { hostKey: 'ecs', imageDisplayName: 'Ubuntu' }, runtimeCredentials: { ecs: { username: 'root', password: 'synthetic-only' } } });
describe('single instance MCP isolation', () => {
  it('uses the original timing endpoints, scopes, preview and confirmation for a scheduled start', async () => {
    const at = '2028-01-01T09:30:00+08:00', digest = 'a'.repeat(64);
    const calls: Array<{ url: URL; method: string; body: unknown; headers: Headers }> = [];
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      const request = { url: new URL(url), method: init.method!, body: init.body ? JSON.parse(String(init.body)) : null, headers: new Headers(init.headers) };
      calls.push(request);
      if (request.method === 'GET') return Response.json({ target: { kind: 'single', id: 'single' }, action: 'resume', scheduledAt: at,
        planDigest: digest, warnings: [], plans: [{ instanceId: 'single', instanceName: '单机', expiresAt: at,
          accountUid: 'private-origin', hosts: [{ name: '主机', originalStatus: 'Stopped', diskIds: ['private-disk'] }] }] });
      return Response.json({ status: 'scheduled' });
    });
    const registry = createToolRegistry(new PlatformApiClient({ baseUrl: 'http://platform.test', token: 'test', fetch: fetch as typeof globalThis.fetch }));
    const args = { singleInstanceId: 'single', action: 'resume', at };
    await expect(registry.callTool('single_instance_timing_preview', ['instances:read'], args)).rejects.toThrow('Forbidden');
    const result = await registry.callTool('single_instance_timing_preview', ['instances:control'], args);
    expect(calls[0].url.pathname).toBe('/admin/instance-power/single/single/preview');
    expect(calls[0].url.searchParams.get('scheduledAt')).toBe(at);
    expect(JSON.stringify(result)).not.toMatch(/private-origin|private-disk/);
    await registry.callTool('single_instance_timing_submit', ['instances:control'], { ...args, planDigest: digest, confirmationId: 'confirm', idempotencyKey: 'key' });
    expect(calls[1].body).toEqual({ action: 'resume', scheduledAt: at, planDigest: digest });
    expect(calls[1].headers.get('x-confirmation-id')).toBe('confirm');
    expect(calls[1].headers.get('x-idempotency-key')).toBe('key');
    await registry.callTool('single_instance_schedule_cancel', ['instances:control'], { singleInstanceId: 'single', scheduleId: 'appointment', revision: 3 });
    expect(calls[2].body).toEqual({ schedules: [{ instanceId: 'single', scheduleId: 'appointment', revision: 3 }] });
  });
  it('confirms immediate single power on the exact target without a schedule', async () => {
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      expect(new URL(url).pathname).toBe('/admin/instances/one/actions/power');
      expect(JSON.parse(String(init.body))).toEqual({ action: 'resume' });
      expect(new Headers(init.headers).get('x-confirmation-id')).toBe('original');
      return Response.json({ status: 'accepted', jobId: 'job-1' });
    });
    const registry = createToolRegistry(new PlatformApiClient({ baseUrl: 'http://platform.test', token: 'fixture', fetch: fetch as typeof globalThis.fetch }));
    const args = { singleInstanceId: 'one', action: 'resume', confirmationId: 'original', idempotencyKey: 'same' };
    await expect(registry.callTool('single_instance_power', ['instances:read'], args)).rejects.toThrow('Forbidden');
    await registry.callTool('single_instance_power', ['instances:control'], args);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('routes delegated range maintenance to the scoped endpoints and preserves confirmation metadata', async () => {
    const paths: string[] = [];
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname; paths.push(path);
      if (!init.method || init.method === 'GET') return Response.json({ version: 'v', nodes: [{ id: 'h', name: '应用', state: 'running', canStart: false, canStop: true, canReboot: true, operation: null }] });
      expect(new Headers(init.headers).get('x-confirmation-id')).toBe('review');
      return Response.json({ status: 'accepted' });
    });
    const registry = createToolRegistry(new PlatformApiClient({ baseUrl: 'http://platform.test', token: 'fixture', fetch: fetch as typeof globalThis.fetch }));
    const args = { rangeInstanceId: 'range' }, confirmation = { confirmationId: 'review', idempotencyKey: 'stable' };
    await registry.callTool('range_instance_delegated_nodes', ['ranges:control'], args);
    await registry.callTool('range_instance_delegated_node_power', ['ranges:control'], { ...args, ...confirmation, nodeId: 'h', action: 'stop' });
    await expect(registry.callTool('range_instance_delegated_release', ['ranges:control'], { ...args, ...confirmation })).rejects.toThrow('Forbidden');
    await registry.callTool('range_instance_delegated_release', ['ranges:destroy'], { ...args, ...confirmation });
    expect(paths).toEqual(['/admin/ranges/range/delegated/node-power', '/admin/ranges/range/delegated/nodes/h/power', '/admin/ranges/range/delegated-release']);
  });
  it('reaches the exact detail endpoint and preserves destroyed-source pack receipt evidence through MCP redaction and schema', async () => {
    const calls: string[] = [];
    const packedImageArtifacts = [{ id: 'original-artifact', status: 'creating', phase: 'unknown', cloudErrorCode: 'UNKNOWN', sourceDiskIds: ['disk-original'] }];
    const packSourceSnapshots = [{ artifactId: 'original-artifact', status: 'absent', ownership: 'unconfirmed', scope: 'original_source_disks', sourceDisks: [{ sourceDiskId: 'disk-original', candidateSnapshots: [],
      evidence: [{ action: 'DescribeSnapshots', requestIds: ['original-context-read'], observedAt: '2026-10-10T01:02:20Z' }] }] }];
    const client = new PlatformApiClient({ baseUrl: 'https://fixture.example', token: 'fixture-token', cloudWorkspaceId: 'original-space', fetch: (async (input: string, init: RequestInit) => {
      calls.push(input); expect(input).toBe('https://fixture.example/admin/instances/destroyed-source');
      expect(init.headers).toMatchObject({ 'x-cloud-workspace-id': 'original-space' });
      return new Response(JSON.stringify({ id: 'destroyed-source', status: 'destroyed', resourceSummary: null, packedImageArtifacts, packSourceSnapshots,
        runtimeCredentials: { host: { password: 'synthetic-private-password' } } }), { status: 200 });
    }) as typeof fetch });
    const registry = createToolRegistry(client);
    const output = await registry.callTool('single_instance_get', ['instances:read'], { singleInstanceId: 'destroyed-source' });
    expect(output.structuredContent.result).toMatchObject({ packedImageArtifacts, packSourceSnapshots });
    expect(JSON.stringify(output)).not.toContain('synthetic-private-password'); expect(calls).toHaveLength(1);
    const tool = registry.listTools(['instances:read']).find(item => item.name === 'single_instance_get')!;
    expect(tool.outputSchema.safeParse(output.structuredContent).success).toBe(true);
  });
  it('keeps recorded CBS absence RequestIds in the existing read-only status tool without accepting cloud IDs', async () => {
    const result = { singleInstanceId: 'single', regionId: 'ap-shanghai', exists: false, instanceIds: [], checkedAt: '2026-10-10T00:00:00Z', recordedResourceStatus: {
      provider: 'tencent_cloud', cloudAccountContextId: 'original-context', cloudAccountUid: 'synthetic-uid', regionId: 'ap-shanghai', checkedAt: '2026-10-10T00:00:00Z', coverage: 'persisted_instance_compute_resource_ids', allKnownAbsent: true,
      resources: [{ cloudResourceType: 'disk', cloudResourceId: 'disk-known', sources: ['ledger'], ledgerIds: ['ledger-known'], exists: false }],
      evidence: [{ provider: 'tencent_cloud', cloudAccountContextId: 'original-context', accountUid: 'synthetic-uid', regionId: 'ap-shanghai', action: 'DescribeDisks', requestIds: ['cloud-request-id'], observedAt: '2026-10-10T00:00:00Z' }], excludedUnverifiedDiskIds: [], unsupportedLedgerResourceTypes: [],
    } };
    const registry = createToolRegistry({ getSingleInstanceCloudResourceStatus: async () => result } as any);
    const output = await registry.callTool('single_instance_cloud_resource_status', ['instances:read'], { singleInstanceId: 'single' });
    expect(output.structuredContent.result).toEqual(result);
    const tool = registry.listTools(['instances:read']).find(entry => entry.name === 'single_instance_cloud_resource_status')!;
    expect(tool.annotations.readOnlyHint).toBe(true); expect(tool.outputSchema.safeParse(output.structuredContent).success).toBe(true);
    expect(tool.inputSchema.safeParse({ singleInstanceId: 'single', diskIds: ['disk-arbitrary'] }).success).toBe(false);
  });
  it('removes credentials from ordinary read tools, while explicit sensitive CSV merges active and history', async () => {
    const registry = createToolRegistry({ listSingleInstances: async (view: string) => ({ batches: [{ batch: { id: 'batch', name: 'batch' }, instances: [member(view)] }], standaloneInstances: [] }), getSingleInstance: async () => member('single'), getSingleInstanceAccess: async (id: string) => member(id) } as any);
    const scopes = ['instances:read'];
    for (const [name, args] of [['single_instance_list', {}], ['single_instance_get', { singleInstanceId: 'single' }]] as const) {
      const output = await registry.callTool(name, scopes, args);
      expect(JSON.stringify(output)).not.toContain('synthetic-only');
      expect(JSON.stringify(output)).not.toContain('runtimeCredentials');
    }
    await expect(registry.callTool('single_instance_get_access', scopes, { singleInstanceId: 'single' })).rejects.toThrow('Forbidden');
    const csv = await registry.callTool('single_instance_batch_export_csv', [...scopes, 'instances:credentials:read'], { batchId: 'batch' });
    expect(csv.structuredContent.result).toMatchObject({ rowCount: 2 });
  });
  it('requires settings write and destroy scopes for explicit network cleanup', async () => {
    const registry = createToolRegistry({ destroySingleInstanceNetwork: async (id: string) => ({ networkProfileId: id, status: 'destroyed' }) } as any);
    await expect(registry.callTool('single_instance_network_destroy', ['instances:destroy'], { networkProfileId: 'profile',cleanupRunId:'synthetic-run' }, 'admin')).rejects.toThrow('Forbidden');
    expect((await registry.callTool('single_instance_network_destroy', ['instances:destroy', 'settings:write'], { networkProfileId: 'profile',cleanupRunId:'synthetic-run' }, 'admin')).structuredContent.result).toMatchObject({ networkProfileId: 'profile', status: 'destroyed' });
  });
  it('creates only the shared network through an admin-only confirmed tool contract', async () => {
    const createSingleInstanceNetwork = vi.fn(async () => ({ networkProfileId:'profile',status:'ready',vpcId:'vpc' }));
    const registry = createToolRegistry({ createSingleInstanceNetwork } as any);
    await expect(registry.callTool('single_instance_network_create',['settings:write'],{},'admin')).rejects.toThrow('Forbidden');
    expect((await registry.callTool('single_instance_network_create',['settings:write','instances:create'],{},'admin')).structuredContent.result).toMatchObject({networkProfileId:'profile',status:'ready'});
    expect(createSingleInstanceNetwork).toHaveBeenCalledWith({idempotencyKey:undefined,confirmationId:undefined});
  });
});
