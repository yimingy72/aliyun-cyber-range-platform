import { createHttpApp } from '../src/http-app';
import { pickRole } from '../src/sdk-server';
import { createToolRegistry } from '../src/server';
import { billingTools } from '../src/tools/billing';
import { billingReconciliationResourceSchema, billingSummaryOutputSchema, billingUserSummarySchema } from '../src/tools/output-schemas';
import { rangeTools } from '../src/tools/ranges';
import { settingsTools } from '../src/tools/settings';
import { templateTools } from '../src/tools/templates';
import { type BillingReconciliationResource, type BillingSummary, PlatformApiClient, type PlatformApiClientLike } from '@aliyun-cyber-range/platform-api-client';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { describe, expect, it, vi } from 'vitest';

describe('cloud-workspaces', () => {
const account = { cloudWorkspaceId: 'space-a', id: 'context-a', provider: 'alibaba_cloud', displayName: '训练地域', accountUid: '111', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', isActive: false, status: 'ready', imageImportBucket: '', bucketStatus: 'unconfigured' };

const space = { id: 'space-a', provider: 'alibaba_cloud', accountUid: '111', displayName: '训练账号', isReadOnly: false, activeCloudAccountContextId: account.id, contexts: [account], capabilities: { provisioning: true, imageImport: false, billingSync: true } };

const payload = { provider: 'alibaba_cloud', cloudWorkspaceId: 'space-a', regionId: account.regionId, zoneId: account.zoneId, accessKeyId: 'fixture-key', accessKeySecret: 'fixture-secret' };

describe('cloud workspace MCP contract', () => {
  it('separates read, selection, and manager binding scopes and marks selection as an idempotent write', async () => {
    const registry = createToolRegistry({} as never);
    const read = registry.listTools(['settings:read', 'settings:write'], 'admin');
    expect(read.map(tool => tool.name)).toEqual(expect.arrayContaining(['cloud_workspace_list', 'cloud_workspace_switch']));
    expect(read.map(tool => tool.name)).toContain('cloud_account_bind');
    expect(read.find(tool => tool.name === 'cloud_workspace_switch')!.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: true, destructiveHint: false });
    await expect(registry.callTool('cloud_account_bind', ['settings:write'], payload, 'user')).rejects.toThrow('Forbidden tool');
    expect(registry.listTools(['settings:read', 'settings:write'], 'user').map(tool => tool.name)).not.toContain('cloud_workspace_list');
    expect(registry.listTools(['settings:read', 'settings:write'], 'user').map(tool => tool.name)).not.toContain('cloud_workspace_switch');
    await expect(registry.callTool('cloud_workspace_list', ['settings:read'], {}, 'user')).rejects.toThrow('Forbidden tool');
    await expect(registry.callTool('cloud_workspace_switch', ['settings:write'], { cloudWorkspaceId: 'space-a' }, 'user')).rejects.toThrow('Forbidden tool');
    await expect(registry.callTool('cloud_workspace_switch', ['images:read'], { cloudWorkspaceId: 'space-a' })).rejects.toThrow('Forbidden tool');
    await expect(registry.callTool('cloud_workspace_switch', ['settings:write'], { cloudWorkspaceId: 'space-a', confirmationId: 'unneeded' }, 'admin')).rejects.toThrow('Invalid input');
  });
  it('keeps a legacy workspace administrator outside manager-only workspace tooling', () => {
    const role = pickRole({ extra: { role: 'admin', isPlatformManager: false, cloudWorkspaceId: 'space-a' } });
    expect(role).toBe('user');
    expect(createToolRegistry({} as never).listTools(['settings:read', 'settings:write'], role).map(tool => tool.name))
      .not.toEqual(expect.arrayContaining(['cloud_workspace_list', 'cloud_workspace_switch']));
  });
  it('strips nested credentials from workspace and binding output and forwards the exact edit target', async () => {
    const secretContext = { ...account, accessKeyId: payload.accessKeyId, accessKeySecret: payload.accessKeySecret, credentials: { secret: 'nested-secret' } };
    const save = vi.fn(async () => secretContext);
    const select = vi.fn(async () => ({ ...space, contexts: [secretContext], apiToken: 'private-token' }));
    const registry = createToolRegistry({ listCloudWorkspaces: async () => [{ ...space, contexts: [secretContext] }], saveCloudAccountBinding: save, switchCloudWorkspace: select } as never);
    const listed = await registry.callTool('cloud_workspace_list', ['settings:read'], {}, 'admin');
    const switched = await registry.callTool('cloud_workspace_switch', ['settings:write'], { cloudWorkspaceId: 'space-a' }, 'admin');
    expect(select).toHaveBeenCalledWith('space-a');
    const bound = await registry.callTool('cloud_account_bind', ['settings:write'], { ...payload, idempotencyKey: 'same-key', confirmationId: 'confirmed' }, 'admin');
    expect(save).toHaveBeenCalledWith(payload, { idempotencyKey: 'same-key', confirmationId: 'confirmed' });
    for (const result of [listed, switched, bound]) for (const value of ['fixture-key', 'fixture-secret', 'nested-secret', 'private-token']) expect(JSON.stringify(result)).not.toContain(value);
  });
  it('keeps the scope and challenge frozen across binding confirmation and replay', async () => {
    const challenge = { code: 'CONFIRMATION_REQUIRED', confirmationId: 'confirmation-a', idempotencyKey: 'same-key' };
    const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(challenge), { status: 409 })).mockResolvedValueOnce(new Response(JSON.stringify({ operationId: 'operation-a', result: { result: account } })));
    const registry = createToolRegistry(new PlatformApiClient({ baseUrl: 'https://fixture.invalid', token: 'actor-a', cloudWorkspaceId: 'space-a', fetch }));
    expect(await registry.callTool('cloud_account_bind', ['settings:write'], { ...payload, idempotencyKey: 'same-key' }, 'admin')).toMatchObject({ isError: true, structuredContent: { result: { error: challenge } } });
    expect(await registry.callTool('cloud_account_bind', ['settings:write'], { ...payload, idempotencyKey: 'same-key', confirmationId: challenge.confirmationId }, 'admin')).toMatchObject({ structuredContent: { result: account } });
    expect(fetch.mock.calls[1]![1]).toMatchObject({ headers: { Authorization: 'Bearer actor-a', 'x-cloud-workspace-id': 'space-a', 'x-idempotency-key': 'same-key', 'x-confirmation-id': 'confirmation-a' }, body: JSON.stringify(payload) });
  });
  it('requires manager tooling and exact deletion target, strips credentials, and forwards confirmation metadata', async () => {
    const deleted = { id: 'space-b', provider: 'tencent_cloud', accountUid: '222', displayName: 'Account B', deletedAt: '2026-10-10T12:00:00.000Z', retainedData: true,
      accessKeyId: 'fixture-key', accessKeySecret: 'fixture-secret', nested: { token: 'private-token' } };
    const remove = vi.fn(async () => deleted);
    const registry = createToolRegistry({ deleteCloudWorkspace: remove } as never);
    await expect(registry.callTool('cloud_account_remove', ['settings:write'], { cloudWorkspaceId: 'space-b' }, 'user')).rejects.toThrow('Forbidden tool');
    await expect(registry.callTool('cloud_account_remove', ['settings:read'], { cloudWorkspaceId: 'space-b' }, 'admin')).rejects.toThrow('Forbidden tool');
    await expect(registry.callTool('cloud_account_remove', ['settings:write'], { cloudWorkspaceId: 'space-b', destroysResources: true }, 'admin')).rejects.toThrow('Invalid input');
    const result = await registry.callTool('cloud_account_remove', ['settings:write'], { cloudWorkspaceId: 'space-b', idempotencyKey: 'remove-once', confirmationId: 'confirmation-b' }, 'admin');
    expect(remove).toHaveBeenCalledWith('space-b', { idempotencyKey: 'remove-once', confirmationId: 'confirmation-b' });
    expect(result).toMatchObject({ structuredContent: { result: { id: 'space-b', retainedData: true } } });
    expect(JSON.stringify(result)).not.toContain('fixture-secret'); expect(JSON.stringify(result)).not.toContain('private-token');
    expect(registry.listTools(['settings:write'], 'admin').find(tool => tool.name === 'cloud_account_remove')!.annotations).toMatchObject({ destructiveHint: true, idempotentHint: true });
  });
});
});

describe('tencent-settings', () => {
const account = { id: 'tencent/context', provider: 'tencent_cloud', displayName: 'Tencent test account', accountUid: '100001',
  regionId: 'ap-nanjing', zoneId: 'ap-nanjing-1', isActive: false, status: 'ready', imageImportBucket: '', bucketStatus: 'not_configured' };

const payload = { provider: 'tencent_cloud', regionId: account.regionId, zoneId: account.zoneId,
  accessKeyId: 'synthetic-Tencent-key', accessKeySecret: 'synthetic-Tencent-secret' };

const names = ['cloud_account_context_list', 'tencent_cloud_account_save', 'tencent_cloud_region_list',
  'tencent_cloud_image_list', 'cloud_account_instance_type_availability'];

const scopes = ['settings:read', 'settings:write', 'images:read'];

describe('Tencent settings tools', () => {
  it('exposes all five tools only to administrators with the required scopes and correct read/write hints', async () => {
    const registry = createToolRegistry({} as never);
    const admin = registry.listTools(scopes, 'admin').filter(tool => names.includes(tool.name));
    expect(admin.map(tool => tool.name)).toEqual(names);
    expect(registry.listTools(scopes, 'user').map(tool => tool.name)).not.toEqual(expect.arrayContaining(names));
    for (const name of names) {
      expect(registry.listTools(scopes, 'user').map(tool => tool.name)).not.toContain(name);
      await expect(registry.callTool(name, scopes, {}, 'user')).rejects.toThrow('Forbidden tool');
    }
    expect(registry.listTools(['settings:read'], 'admin').map(tool => tool.name)).not.toContain('tencent_cloud_image_list');
    expect(registry.listTools(['images:read'], 'admin').map(tool => tool.name)).not.toContain('tencent_cloud_image_list');
    expect(registry.listTools(['settings:read'], 'admin').map(tool => tool.name)).not.toContain('tencent_cloud_account_save');
    for (const tool of admin) expect(tool.annotations.readOnlyHint).toBe(tool.name !== 'tencent_cloud_account_save');
  });

  it('whitelists account list and saved output so credentials and nested private fields never leak', async () => {
    const privateAccount = Object.freeze({ ...account, accessKeyId: payload.accessKeyId, accessKeySecret: payload.accessKeySecret,
      encryptedAccessKeySecret: 'private-ciphertext', credentials: { password: 'private-password' } });
    const list = vi.fn(async () => [privateAccount, { ...privateAccount, provider: 'alibaba_cloud', id: 'Aliyun context' }]);
    const save = vi.fn(async () => privateAccount);
    const registry = createToolRegistry({ listCloudAccountContexts: list, saveTencentCloudAccount: save } as never);
    expect((await registry.callTool(names[0]!, scopes, { includeInactive: true }, 'admin')).structuredContent.result).toEqual([
      account, { ...account, provider: 'alibaba_cloud', id: 'Aliyun context' },
    ]);
    expect(list).toHaveBeenCalledWith(true);
    const result = await registry.callTool(names[1]!, scopes, { ...payload, idempotencyKey: 'stable-key', confirmationId: 'confirmed' }, 'admin');
    expect(result.structuredContent.result).toEqual(account);
    expect(save).toHaveBeenCalledWith(payload, { idempotencyKey: 'stable-key', confirmationId: 'confirmed' });
    for (const value of [payload.accessKeyId, payload.accessKeySecret, 'private-ciphertext', 'private-password']) expect(JSON.stringify(result)).not.toContain(value);
    expect(privateAccount.accessKeySecret).toBe(payload.accessKeySecret);
  });

  it.each([{ ...account, provider: 'alibaba_cloud' }])('rejects a wrong-cloud save response %j', async result => {
    const registry = createToolRegistry({ saveTencentCloudAccount: async () => result } as never);
    await expect(registry.callTool('tencent_cloud_account_save', scopes, payload, 'admin')).rejects.toThrow();
  });

  it('accepts the existing active context when rebinding without claiming a workspace switch', async () => {
    const registry = createToolRegistry({ saveTencentCloudAccount: async () => ({ ...account, isActive: true }) } as never);
    expect((await registry.callTool('tencent_cloud_account_save', scopes, payload, 'admin')).structuredContent.result).toMatchObject({ isActive: true });
  });

  it.each([
    { ...payload, provider: 'alibaba_cloud' }, { ...payload, accessKeySecret: '********' }, { ...payload, accessKeyId: '********' },
    { ...payload, regionId: '' }, { ...payload, unexpected: 'unsafe' },
  ])('refuses invalid save parameters before calling the API %j', async input => {
    const save = vi.fn();
    const registry = createToolRegistry({ saveTencentCloudAccount: save } as never);
    await expect(registry.callTool('tencent_cloud_account_save', scopes, input, 'admin')).rejects.toThrow('Invalid input');
    expect(save).not.toHaveBeenCalled();
  });

  it('keeps the exact confirmation challenge and then forwards confirmed metadata through the real client', async () => {
    const challenge = { code: 'CONFIRMATION_REQUIRED', confirmationId: 'platform-confirmation', idempotencyKey: 'stable-key',
      summary: '确认保存指定腾讯云账号' };
    const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(challenge), { status: 409 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ operationId: 'operation', result: { result: { ...account, accessKeySecret: payload.accessKeySecret } } }), { status: 200 }));
    const registry = createToolRegistry(new PlatformApiClient({ baseUrl: 'https://fixture.invalid', token: 'test-token', fetch }));
    expect(await registry.callTool('tencent_cloud_account_save', scopes, { ...payload, idempotencyKey: 'stable-key' }, 'admin'))
      .toMatchObject({ isError: true, structuredContent: { result: { error: challenge } } });
    const result = await registry.callTool('tencent_cloud_account_save', scopes,
      { ...payload, idempotencyKey: 'stable-key', confirmationId: challenge.confirmationId }, 'admin');
    expect(result.structuredContent.result).toEqual(account);
    expect(fetch.mock.calls[1]![1]).toMatchObject({ headers: { Authorization: 'Bearer test-token',
      'x-idempotency-key': 'stable-key', 'x-confirmation-id': challenge.confirmationId }, body: JSON.stringify(payload) });
    expect(JSON.stringify(result)).not.toContain(payload.accessKeySecret);
  });

  it('forwards exact region, image pagination and account-specific size queries without changing the Aliyun default', async () => {
    const regions = vi.fn(async () => ({ provider: 'tencent_cloud', regions: [] }));
    const images = vi.fn(async () => ({ provider: 'tencent_cloud', items: [] }));
    const sizes = vi.fn(async () => ({ exactAvailable: false }));
    const config = vi.fn();
    const registry = createToolRegistry({ discoverTencentCloudRegions: regions, listTencentCloudImages: images,
      getCloudAccountInstanceTypeAvailability: sizes, saveCloudConfig: config } as never);
    const regionInput = { regionIds: ['ap-nanjing', 'ap-shanghai'], accessKeyId: payload.accessKeyId, accessKeySecret: payload.accessKeySecret };
    await registry.callTool('tencent_cloud_region_list', scopes, regionInput, 'admin');
    expect(regions).toHaveBeenCalledWith(regionInput);
    const imageInput = { cloudAccountContextId: account.id, scope: 'public', offset: 40, limit: 20 };
    await registry.callTool('tencent_cloud_image_list', scopes, imageInput, 'admin');
    expect(images).toHaveBeenCalledWith(imageInput);
    await registry.callTool('cloud_account_instance_type_availability', scopes, { cloudAccountContextId: account.id, cpu: 2, memory: 4 }, 'admin');
    expect(sizes).toHaveBeenCalledWith(account.id, 2, 4);
    expect(config).not.toHaveBeenCalled();
  });

  it.each([
    ['tencent_cloud_region_list', { regionIds: ['ap-nanjing', 'ap-nanjing'], accessKeyId: 'key', accessKeySecret: 'secret' }],
    ['tencent_cloud_region_list', { regionIds: ['a-a', 'a-b', 'a-c', 'a-d'], accessKeyId: 'key', accessKeySecret: 'secret' }],
    ['tencent_cloud_image_list', { cloudAccountContextId: 'context', scope: 'public', offset: -1 }],
    ['tencent_cloud_image_list', { cloudAccountContextId: 'context', scope: 'public', limit: 101 }],
    ['cloud_account_instance_type_availability', { cloudAccountContextId: 'context', cpu: 0, memory: 4 }],
  ] as const)('validates bounded read parameters for %s', async (name, input) => {
    await expect(createToolRegistry({} as never).callTool(name, scopes, input, 'admin')).rejects.toThrow('Invalid input');
  });
});
});

describe('openstack-stage4b-tools', () => {
describe('OpenStack Stage 4B MCP tools and schemas', () => {
  it('registers openstack_account_save, openstack_connection_test, openstack_resource_discover, and openstack_pricing_get', async () => {
    const names = settingsTools.map((t) => t.name);
    expect(names).toContain('openstack_account_save');
    expect(names).toContain('openstack_connection_test');
    expect(names).toContain('openstack_resource_discover');
    expect(names).toContain('openstack_pricing_get');

    const connTool = settingsTools.find((t) => t.name === 'openstack_connection_test')!;
    const testSavedOpenStackConnection = vi.fn(async () => ({
      ok: true as const,
      provider: 'openstack' as const,
      valid: true as const,
      projectId: '11111111-1111-4111-8111-111111111111',
      accountUid: 'abcd1234:11111111-1111-4111-8111-111111111111',
      regions: ['RegionOne'],
      services: ['compute', 'network', 'image'],
      expiresAt: '2026-12-15T00:00:00.000Z',
      clockSkewSeconds: 45,
      clockSkewWarning: '检测到时钟偏差 45 秒，请配置 NTP',
    }));
    const connRes = await connTool.call(
      { client: { testSavedOpenStackConnection } as any } as any,
      { cloudAccountContextId: 'ctx-os-1' },
    );
    expect(connRes).toMatchObject({ ok: true, clockSkewSeconds: 45 });

    const discoverTool = settingsTools.find((t) => t.name === 'openstack_resource_discover')!;
    const discoverOpenStackResources = vi.fn(async () => ({
      provider: 'openstack' as const,
      accountUid: 'abcd1234:11111111-1111-4111-8111-111111111111',
      projectId: '11111111-1111-4111-8111-111111111111',
      selectedRegionId: 'RegionOne',
      regions: [{ id: 'RegionOne' }],
      availabilityZones: [{ zoneName: 'nova', available: true }],
      externalNetworks: [{ id: 'ext-1', name: 'public' }],
      flavors: [{ id: 'flv-1', name: 'm1.medium', vcpus: 2, ram: 4096, disk: 40 }],
    }));
    const discRes = await discoverTool.call(
      { client: { discoverOpenStackResources } as any } as any,
      { cloudAccountContextId: 'ctx-os-1' },
    );
    expect(discRes).toMatchObject({ selectedRegionId: 'RegionOne' });

    const pricingTool = settingsTools.find((t) => t.name === 'openstack_pricing_get')!;
    const getOpenStackPricing = vi.fn(async () => ({
      billingSource: 'internal_estimate' as const,
      billingSourceLabel: '内部估算',
      pricingStatus: 'configured' as const,
      pricingStatusLabel: '内部估算',
      currentVersion: { version: 1 },
      versions: [{ version: 1 }],
    }));
    const priceRes = await pricingTool.call({ client: { getOpenStackPricing } as any } as any, {});
    expect(priceRes).toMatchObject({ billingSource: 'internal_estimate', pricingStatus: 'configured' });
  });

  it('maps OpenStack templates to openstack-enterprise-range and uses multi-cloud reset descriptions', () => {
    const resetPreview = rangeTools.find((t) => t.name === 'range_instance_node_reset_preview')!;
    const resetExec = rangeTools.find((t) => t.name === 'range_instance_node_reset')!;
    expect(resetPreview.description).toContain('OpenStack');
    expect(resetExec.description).toContain('OpenStack');
    expect(templateTools.some((t) => t.name === 'range_template_create')).toBe(true);
  });

  it('accepts OpenStack container resource types and internal_estimate billing metadata in output schemas', () => {
    for (const resourceType of ['container_host', 'container_instance', 'container_reserved_port'] as const) {
      const parsed = billingReconciliationResourceSchema.parse({
        resourceKey: `ledger:${resourceType}`,
        ledgerId: 'l-1',
        cloudWorkspaceId: 'ws-os',
        cloudProvider: 'openstack',
        cloudResourceId: 'res-1',
        cloudResourceType: resourceType,
        rangeInstanceId: 'inst-1',
        sourceProvisionJobId: 'job-1',
        ownerUserId: 'u-1',
        cloudAccountUid: 'abcd:proj',
        regionId: 'RegionOne',
        billingStartAt: '2026-12-10T00:00:00.000Z',
        releasedAt: null,
        proofFailureReason: 'BILL_DETAILS_PENDING',
      });
      expect(parsed.cloudResourceType).toBe(resourceType);
    }

    const summary = billingSummaryOutputSchema.parse({
      result: {
        startAt: '2026-12-01',
        endAt: '2026-12-10',
        billingScope: 'platform_resources',
        billingSource: 'internal_estimate',
        billingSourceLabel: '内部估算',
        pricingStatus: 'unconfigured',
        pricingStatusLabel: '未配置单价',
        totalPretaxAmount: 0,
        platformPretaxAmount: 0,
        anomalyCount: 0,
        resourceTypeTotals: [],
        dailyTotals: [],
      },
    });
    const res = summary.result as Record<string, unknown>;
    expect(res.billingSource).toBe('internal_estimate');
    expect(res.pricingStatus).toBe('unconfigured');
  });
});
});

describe('billing-contract', () => {
const pendingResource: BillingReconciliationResource = {
  resourceKey: 'ledger:ledger-original', ledgerId: 'ledger-original', cloudWorkspaceId: 'workspace-ali', cloudProvider: 'alibaba_cloud',
  cloudResourceId: 'd-original', cloudResourceType: 'disk', rangeInstanceId: 'range-original', sourceProvisionJobId: 'job-original',
  ownerUserId: 'owner-original', cloudAccountUid: '100001', regionId: 'cn-hangzhou', billingStartAt: '2026-10-10T14:10:34.771Z',
  releasedAt: '2026-10-10T14:18:58.928Z', proofFailureReason: 'SOURCE_PROOF_UNVERIFIED',
};

const pendingSummary: BillingSummary = {
  startAt: '2026-10-10', endAt: '2026-10-10', billingScope: 'platform_resources', billingStatus: 'provisional',
  platformBillingStartedAt: '2026-10-01T00:00:00.000Z',
  totalPretaxAmount: 0, platformPretaxAmount: 0, anomalyCount: 0, resourcesWithoutBillCount: 1, unallocatedCurrencyTotals: [],
  resourcesWithoutBill: [{ ...pendingResource, proofFailureReason: 'BILL_DETAILS_PENDING' }],
  reconciliationIssues: [{ resourceType: 'unknown', resourceCount: 1, reason: 'Source evidence needs verification', resources: [pendingResource] }],
  resourceTypeTotals: [], dailyTotals: [],
};

describe('billing currency and export contracts', () => {
  it('preserves pending resource identities and release times through SDK and MCP HTTP output validation', async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(pendingSummary)));
    const platformClient = new PlatformApiClient({ baseUrl: 'https://fixture.invalid', token: 'fixture-token', cloudWorkspaceId: 'workspace-ali', fetch: fetch as typeof globalThis.fetch });
    const server = createHttpApp({ host: '127.0.0.1', port: 0, platformApiBaseUrl: 'https://fixture.invalid' }, {
      authenticateRequest: async () => ({ token: 'fixture-inbound', clientId: 'fixture', scopes: ['billing:read'], extra: { role: 'admin' } }), client: platformClient,
    });
    const client = new Client({ name: 'billing-output-contract', version: '1.0.0' });
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const address = server.address(); if (!address || typeof address === 'string') throw new Error('Expected fixture server port');
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)));
      await client.listTools();
      await expect(client.callTool({ name: 'billing_summary_get', arguments: { startAt: '2026-10-10', endAt: '2026-10-10' } }))
        .resolves.toMatchObject({ structuredContent: { result: pendingSummary } });
      expect(fetch).toHaveBeenCalledWith('https://fixture.invalid/admin/billing/summary?startAt=2026-10-10&endAt=2026-10-10', expect.objectContaining({
        headers: expect.objectContaining({ 'x-cloud-workspace-id': 'workspace-ali' }),
      }));
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it('accepts both providers and incomplete historical source fields without allowing credentials or raw payloads', () => {
    expect(billingSummaryOutputSchema.parse({ result: pendingSummary })).toEqual({ result: pendingSummary });
    expect(billingReconciliationResourceSchema.parse({ ...pendingResource, cloudProvider: 'tencent_cloud', cloudResourceId: 'disk-original',
      regionId: 'ap-nanjing', proofFailureReason: 'SOURCE_JOB_CREATION_INVENTORY_MISSING' })).toMatchObject({ cloudProvider: 'tencent_cloud' });
    expect(billingReconciliationResourceSchema.parse({ ...pendingResource, resourceKey: 'image-source:artifact-original', ledgerId: null,
      cloudResourceId: null, cloudResourceType: 'image', rangeInstanceId: null, sourceProvisionJobId: null, ownerUserId: null, cloudAccountUid: null,
      regionId: '', releasedAt: null, proofFailureReason: 'SOURCE_SNAPSHOT_INVENTORY_OR_BILL_PROOF_INCOMPLETE' })).toMatchObject({ ledgerId: null });
    for (const extra of [{ password: 'secret' }, { rawPayload: {} }, { credentials: {} }]) {
      expect(billingReconciliationResourceSchema.safeParse({ ...pendingResource, ...extra }).success).toBe(false);
      expect(billingSummaryOutputSchema.safeParse({ result: { ...pendingSummary, resourcesWithoutBill: [{ ...pendingResource, ...extra }] } }).success).toBe(false);
    }
    expect(billingReconciliationResourceSchema.safeParse({ ...pendingResource, cloudProvider: 'external' }).success).toBe(false);
    expect(billingReconciliationResourceSchema.safeParse({ ...pendingResource, releasedAt: 'unknown' }).success).toBe(false);
    expect(billingReconciliationResourceSchema.safeParse({ ...pendingResource, proofFailureReason: 'INVENTED' }).success).toBe(false);
  });

  it('preserves historical disk mapping issues separately from resources missing independent bill details', () => {
    const result = { ...pendingSummary, resourcesWithoutBillCount: 3, reconciliationIssues: [{ resourceType: 'disk', resourceCount: 54,
      reason: 'Host system-disk components exist, but historical disk mappings remain unverified',
      resources: [{ ...pendingResource, proofFailureReason: 'SYSTEM_DISK_MAPPING_UNVERIFIED' }] }] };
    expect(billingSummaryOutputSchema.parse({ result })).toEqual({ result });
  });

  it('accepts mixed-currency totals without inventing a numeric combined amount', () => {
    expect(billingSummaryOutputSchema.safeParse({ result: { startAt: '2026-10-01', endAt: '2026-10-01', totalPretaxAmount: null, platformPretaxAmount: null, currency: null, currencyTotals: [{ currency: 'CNY', totalPretaxAmount: 1, platformPretaxAmount: 1 }, { currency: 'USD', totalPretaxAmount: 2, platformPretaxAmount: 0 }], anomalyCount: 0, resourceTypeTotals: [], dailyTotals: [] } }).success).toBe(true);
    expect(billingUserSummarySchema.safeParse({ userId: 'test-user', username: 'test-user', pretaxAmount: null, currency: null, amounts: [{ currency: 'CNY', pretaxAmount: 1 }, { currency: 'USD', pretaxAmount: 2 }], itemCount: 2, launchCount: 1 }).success).toBe(true);
  });

  it('counts logical CSV records with quoted newlines', async () => {
    const tool = billingTools.find(item => item.name === 'billing_export_users_csv')!;
    const csv = 'userId,username,currency,pretaxAmount\nu-1,"First\nSecond",CNY,1\nu-2,"A, B",USD,2\n';
    const result = await tool.call({ scopes: new Set(['billing:read']), client: { exportBillingUsersCsv: async () => csv } as unknown as PlatformApiClientLike }, {});
    expect(result).toMatchObject({ rowCount: 2, csv });
  });

  it('preserves platform scope and reconciliation issues without combining unallocated costs with matched totals', () => {
    const result = { startAt: '2026-10-01', endAt: '2026-10-01', totalPretaxAmount: 10, platformPretaxAmount: 2,
      billingScope: 'platform_resources', reconciliationIssues: [{ resourceType: 'snapshot', resourceCount: 1, reason: 'Awaiting split bill' }, { resourceType: 'unknown', resourceCount: 2, reason: 'Original account missing' }],
      anomalyCount: 2, resourceTypeTotals: [], dailyTotals: [], billingStatus: 'provisional', resourcesWithoutBillCount: 5,
      unallocatedCurrencyTotals: [{ currency: 'CNY', pretaxAmount: 3 }, { currency: 'USD', pretaxAmount: -1 }] };
    expect(billingSummaryOutputSchema.parse({ result })).toEqual({ result });
    expect(billingSummaryOutputSchema.safeParse({ result: { ...result, resourcesWithoutBillCount: -1 } }).success).toBe(false);
    expect(billingSummaryOutputSchema.safeParse({ result: { ...result, reconciliationIssues: [{ resourceType: 'oss', resourceCount: -1, reason: 'Invalid count' }] } }).success).toBe(false);
    expect(billingSummaryOutputSchema.safeParse({ result: { ...result, billingScope: 'cloud_account' } }).success).toBe(false);
    const { billingScope: _scope, reconciliationIssues: _issues, billingStatus: _status, unallocatedCurrencyTotals: _amounts, resourcesWithoutBillCount: _count, ...legacy } = result;
    expect(billingSummaryOutputSchema.parse({ result: legacy })).toEqual({ result: legacy });
  });

  it('enforces admin+billing:read and strict input schemas for billing_entry_* and billing_monthly_diagnose', async () => {
    const entry = { id: 'instance:failed', billingStatus: 'not_applicable', amounts: [], resourceCount: 0 };
    const diagPayload = { billingCycle: '2026-10', coverage: 'official_monthly_diagnostic_only', complete: true, billingWrites: 0, resources: [], queries: [] };
    const fetch = vi.fn(async (url: string) => {
      if (url.includes('diagnostics/monthly')) return new Response(JSON.stringify(diagPayload));
      return new Response(JSON.stringify(url.includes('entries/') ? { entry, resources: [], events: [] } : { version: 2, items: [entry], total: 1 }));
    });
    const registry = createToolRegistry(new PlatformApiClient({ baseUrl: 'https://platform.example', token: 'fixture', cloudWorkspaceId: 'workspace', fetch: fetch as typeof globalThis.fetch }));
    expect(await registry.callTool('billing_entry_list', ['billing:read'], { startAt: '2026-10-01', endAt: '2026-10-31', billStatus: 'not_applicable' }, 'admin'))
      .toMatchObject({ structuredContent: { result: { items: [entry] } } });
    expect(await registry.callTool('billing_entry_get', ['billing:read'], { entryId: entry.id }, 'admin')).toMatchObject({ structuredContent: { result: { entry } } });
    expect(fetch.mock.calls[1]![0]).toBe('https://platform.example/admin/billing/entries/instance%3Afailed');
    expect(await registry.callTool('billing_monthly_diagnose', ['billing:read'], { billingCycle: '2026-10', ledgerIds: ['ledger-1'] }, 'admin'))
      .toMatchObject({ structuredContent: { result: diagPayload } });

    expect(registry.listTools(['billing:read'], 'user').map(t => t.name)).not.toContain('billing_entry_list');
    await expect(registry.callTool('billing_entry_list', ['jobs:read'], {}, 'admin')).rejects.toThrow('Forbidden');
    await expect(registry.callTool('billing_monthly_diagnose', ['billing:read'], { billingCycle: '2026-10', ledgerIds: ['ledger-1'] }, 'user')).rejects.toThrow('Forbidden');
    for (const bad of [{ cloudAccountUid: 'foreign' }, { billStatus: 'free' }, { startAt: '2026-10-01' }]) {
      await expect(registry.callTool('billing_entry_list', ['billing:read'], bad, 'admin')).rejects.toThrow('Invalid input');
    }
    for (const bad of [{ ledgerIds: [] }, { ledgerIds: ['../foreign'] }, { billingCycle: '2026-13' }]) {
      await expect(registry.callTool('billing_monthly_diagnose', ['billing:read'], { billingCycle: '2026-10', ledgerIds: ['ledger-1'], ...bad }, 'admin')).rejects.toThrow('Invalid input');
    }
  });
});
});

describe('single-instance-isolation', () => {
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
});
