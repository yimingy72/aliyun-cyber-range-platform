import { describe, expect, it, vi } from 'vitest';
import { type BillingReconciliationResource, type BillingSummary, PlatformApiClient, type PlatformApiClientLike } from '@aliyun-cyber-range/platform-api-client';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { createHttpApp } from '../src/http-app';
import { pickRole } from '../src/sdk-server';
import { createToolRegistry } from '../src/server';
import { billingTools } from '../src/tools/billing';
import { billingReconciliationResourceSchema, billingSummaryOutputSchema, billingUserSummarySchema } from '../src/tools/output-schemas';
import { rangeTools } from '../src/tools/ranges';
import { settingsTools } from '../src/tools/settings';
import { templateTools } from '../src/tools/templates';

const account = { cloudWorkspaceId: 'space-a', id: 'context-a', provider: 'alibaba_cloud' as const, displayName: '训练地域', accountUid: '111', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', isActive: false, status: 'ready' as const, imageImportBucket: '', bucketStatus: 'unconfigured' };
const space = { id: 'space-a', provider: 'alibaba_cloud' as const, accountUid: '111', displayName: '训练账号', isReadOnly: false, activeCloudAccountContextId: account.id, contexts: [account], capabilities: { provisioning: true, imageImport: false, billingSync: true } };
const bindPayload = { provider: 'alibaba_cloud', cloudWorkspaceId: 'space-a', regionId: account.regionId, zoneId: account.zoneId, accessKeyId: 'fixture-key', accessKeySecret: 'fixture-secret' };

describe('cloud workspaces, OpenStack Stage 4B, billing & single-instance MCP contracts', () => {
  it('enforces manager-only cloud workspace, binding, removal & account-context scopes and strips nested secrets', async () => {
    expect(pickRole({ extra: { role: 'admin', isPlatformManager: false, cloudWorkspaceId: 'space-a' } })).toBe('user');
    const secretContext = { ...account, accessKeyId: bindPayload.accessKeyId, accessKeySecret: bindPayload.accessKeySecret, encryptedAccessKeySecret: 'cipher', credentials: { secret: 'nested-secret' } };
    const save = vi.fn(async () => secretContext);
    const select = vi.fn(async () => ({ ...space, contexts: [secretContext], apiToken: 'private-token' }));
    const remove = vi.fn(async () => ({ id: 'space-b', provider: 'openstack', accountUid: '222', displayName: 'Account B', deletedAt: '2026-10-10T12:00:00.000Z', retainedData: true, accessKeySecret: 'fixture-secret', nested: { token: 'private-token' } }));
    const listCtx = vi.fn(async () => [secretContext]);
    const sizes = vi.fn(async () => ({ exactAvailable: false }));
    const registry = createToolRegistry({ listCloudWorkspaces: async () => [{ ...space, contexts: [secretContext] }], saveCloudAccountBinding: save, switchCloudWorkspace: select, deleteCloudWorkspace: remove, listCloudAccountContexts: listCtx, getCloudAccountInstanceTypeAvailability: sizes } as never);

    for (const [tool, scopes, args] of [
      ['cloud_workspace_list', ['settings:read'], {}],
      ['cloud_workspace_switch', ['settings:write'], { cloudWorkspaceId: 'space-a' }],
      ['cloud_account_bind', ['settings:write'], bindPayload],
      ['cloud_account_remove', ['settings:write'], { cloudWorkspaceId: 'space-b' }],
      ['cloud_account_context_list', ['settings:read'], {}],
    ] as const) {
      await expect(registry.callTool(tool, [...scopes], args, 'user')).rejects.toThrow('Forbidden tool');
    }

    const listed = await registry.callTool('cloud_workspace_list', ['settings:read'], {}, 'admin');
    const switched = await registry.callTool('cloud_workspace_switch', ['settings:write'], { cloudWorkspaceId: 'space-a' }, 'admin');
    const bound = await registry.callTool('cloud_account_bind', ['settings:write'], { ...bindPayload, idempotencyKey: 'same-key', confirmationId: 'confirmed' }, 'admin');
    const removed = await registry.callTool('cloud_account_remove', ['settings:write'], { cloudWorkspaceId: 'space-b', idempotencyKey: 'remove-once', confirmationId: 'confirmation-b' }, 'admin');
    const contexts = await registry.callTool('cloud_account_context_list', ['settings:read'], { includeInactive: true }, 'admin');
    for (const res of [listed, switched, bound, removed, contexts]) {
      for (const secret of ['fixture-key', 'fixture-secret', 'nested-secret', 'private-token', 'cipher']) expect(JSON.stringify(res)).not.toContain(secret);
    }
    await registry.callTool('cloud_account_instance_type_availability', ['settings:read'], { cloudAccountContextId: account.id, cpu: 2, memory: 4 }, 'admin');
    expect(sizes).toHaveBeenCalledWith(account.id, 2, 4);
    await expect(registry.callTool('cloud_account_remove', ['settings:write'], { cloudWorkspaceId: 'space-b', destroysResources: true }, 'admin')).rejects.toThrow('Invalid input');
  });

  it('freezes scope and challenge headers across cloud_account_bind confirmation replay', async () => {
    const challenge = { code: 'CONFIRMATION_REQUIRED', confirmationId: 'confirmation-a', idempotencyKey: 'same-key' };
    const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(challenge), { status: 409 })).mockResolvedValueOnce(new Response(JSON.stringify({ operationId: 'op-a', result: { result: account } })));
    const registry = createToolRegistry(new PlatformApiClient({ baseUrl: 'https://fixture.invalid', token: 'actor-a', cloudWorkspaceId: 'space-a', fetch }));
    expect(await registry.callTool('cloud_account_bind', ['settings:write'], { ...bindPayload, idempotencyKey: 'same-key' }, 'admin')).toMatchObject({ isError: true });
    expect(await registry.callTool('cloud_account_bind', ['settings:write'], { ...bindPayload, idempotencyKey: 'same-key', confirmationId: 'confirmation-a' }, 'admin')).toMatchObject({ structuredContent: { result: account } });
    expect(fetch.mock.calls[1]![1]).toMatchObject({ headers: { Authorization: 'Bearer actor-a', 'x-cloud-workspace-id': 'space-a', 'x-idempotency-key': 'same-key', 'x-confirmation-id': 'confirmation-a' } });
  });

  it('registers OpenStack Stage 4B settings, reset descriptions, and container/estimate billing schemas', async () => {
    const names = settingsTools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['openstack_account_save', 'openstack_connection_test', 'openstack_resource_discover', 'openstack_pricing_get']));
    expect(rangeTools.find((t) => t.name === 'range_instance_node_reset_preview')!.description).toContain('OpenStack');
    expect(templateTools.some((t) => t.name === 'range_template_create')).toBe(true);

    const connRes = await settingsTools.find((t) => t.name === 'openstack_connection_test')!.call({ client: { testSavedOpenStackConnection: vi.fn(async () => ({ ok: true, clockSkewSeconds: 45 })) } as any } as any, { cloudAccountContextId: 'ctx-os-1' });
    expect(connRes).toMatchObject({ ok: true, clockSkewSeconds: 45 });
    const priceRes = await settingsTools.find((t) => t.name === 'openstack_pricing_get')!.call({ client: { getOpenStackPricing: vi.fn(async () => ({ billingSource: 'internal_estimate', pricingStatus: 'configured' })) } as any } as any, {});
    expect(priceRes).toMatchObject({ billingSource: 'internal_estimate', pricingStatus: 'configured' });

    for (const resourceType of ['container_host', 'container_instance', 'container_reserved_port'] as const) {
      expect(billingReconciliationResourceSchema.parse({ resourceKey: `ledger:${resourceType}`, ledgerId: 'l-1', cloudWorkspaceId: 'ws-os', cloudProvider: 'openstack', cloudResourceId: 'res-1', cloudResourceType: resourceType, rangeInstanceId: 'inst-1', sourceProvisionJobId: 'job-1', ownerUserId: 'u-1', cloudAccountUid: 'abcd:proj', regionId: 'RegionOne', billingStartAt: '2026-12-10T00:00:00.000Z', releasedAt: null, proofFailureReason: 'BILL_DETAILS_PENDING' }).cloudResourceType).toBe(resourceType);
    }
    const summary = billingSummaryOutputSchema.parse({ result: { startAt: '2026-12-01', endAt: '2026-12-10', billingScope: 'platform_resources', billingSource: 'internal_estimate', pricingStatus: 'unconfigured', totalPretaxAmount: 0, platformPretaxAmount: 0, anomalyCount: 0, resourceTypeTotals: [], dailyTotals: [] } });
    expect((summary.result as any).billingSource).toBe('internal_estimate');
  });

  it('validates billing summary HTTP output, mixed currencies, CSV quoted newlines, and entry/diagnostic scopes', async () => {
    const pendingResource: BillingReconciliationResource = { resourceKey: 'ledger:l1', ledgerId: 'l1', cloudWorkspaceId: 'ws-ali', cloudProvider: 'alibaba_cloud', cloudResourceId: 'd-1', cloudResourceType: 'disk', rangeInstanceId: 'r-1', sourceProvisionJobId: 'j-1', ownerUserId: 'u-1', cloudAccountUid: '100001', regionId: 'cn-hangzhou', billingStartAt: '2026-10-10T14:10:34.771Z', releasedAt: '2026-10-10T14:18:58.928Z', proofFailureReason: 'SOURCE_PROOF_UNVERIFIED' };
    const pendingSummary: BillingSummary = { startAt: '2026-10-10', endAt: '2026-10-10', billingScope: 'platform_resources', billingStatus: 'provisional', platformBillingStartedAt: '2026-10-01T00:00:00.000Z', totalPretaxAmount: 0, platformPretaxAmount: 0, anomalyCount: 0, resourcesWithoutBillCount: 1, unallocatedCurrencyTotals: [], resourcesWithoutBill: [{ ...pendingResource, proofFailureReason: 'BILL_DETAILS_PENDING' }], reconciliationIssues: [{ resourceType: 'unknown', resourceCount: 1, reason: 'Source evidence needs verification', resources: [pendingResource] }], resourceTypeTotals: [], dailyTotals: [] };

    const fetch = vi.fn(async () => new Response(JSON.stringify(pendingSummary)));
    const server = createHttpApp({ host: '127.0.0.1', port: 0, platformApiBaseUrl: 'https://fixture.invalid' }, {
      authenticateRequest: async () => ({ token: 'fixture-inbound', clientId: 'fixture', scopes: ['billing:read'], extra: { role: 'admin' } }),
      client: new PlatformApiClient({ baseUrl: 'https://fixture.invalid', token: 'fixture-token', cloudWorkspaceId: 'ws-ali', fetch: fetch as typeof globalThis.fetch }),
    });
    const client = new Client({ name: 'billing-output-contract', version: '1.0.0' });
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as any).port;
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
      await expect(client.callTool({ name: 'billing_summary_get', arguments: { startAt: '2026-10-10', endAt: '2026-10-10' } })).resolves.toMatchObject({ structuredContent: { result: pendingSummary } });
    } finally {
      await client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    expect(billingReconciliationResourceSchema.safeParse({ ...pendingResource, password: 'secret' }).success).toBe(false);
    expect(billingUserSummarySchema.safeParse({ userId: 'u1', username: 'u1', pretaxAmount: null, currency: null, amounts: [{ currency: 'CNY', pretaxAmount: 1 }, { currency: 'USD', pretaxAmount: 2 }], itemCount: 2, launchCount: 1 }).success).toBe(true);
    const csvTool = billingTools.find((i) => i.name === 'billing_export_users_csv')!;
    expect(await csvTool.call({ scopes: new Set(['billing:read']), client: { exportBillingUsersCsv: async () => 'userId,username,currency,pretaxAmount\nu-1,"First\nSecond",CNY,1\nu-2,"A, B",USD,2\n' } as unknown as PlatformApiClientLike }, {})).toMatchObject({ rowCount: 2 });

    const entryFetch = vi.fn(async (url: string) => new Response(JSON.stringify(url.includes('diagnostics/monthly') ? { billingCycle: '2026-10', coverage: 'official_monthly_diagnostic_only', complete: true, billingWrites: 0, resources: [], queries: [] } : { version: 2, items: [{ id: 'instance:failed', billingStatus: 'not_applicable', amounts: [], resourceCount: 0 }], total: 1 })));
    const reg = createToolRegistry(new PlatformApiClient({ baseUrl: 'https://platform.example', token: 'fixture', cloudWorkspaceId: 'ws', fetch: entryFetch as typeof globalThis.fetch }));
    await expect(reg.callTool('billing_entry_list', ['billing:read'], { startAt: '2026-10-01', endAt: '2026-10-31', billStatus: 'not_applicable' }, 'admin')).resolves.toMatchObject({ structuredContent: { result: { total: 1 } } });
    await expect(reg.callTool('billing_monthly_diagnose', ['billing:read'], { billingCycle: '2026-10', ledgerIds: ['l-1'] }, 'user')).rejects.toThrow('Forbidden');
    await expect(reg.callTool('billing_monthly_diagnose', ['billing:read'], { billingCycle: '2026-13', ledgerIds: ['l-1'] }, 'admin')).rejects.toThrow('Invalid input');
  });

  it('enforces single-instance power timing, delegated maintenance, network scopes, and credential redaction', async () => {
    const at = '2028-01-01T09:30:00+08:00', digest = 'a'.repeat(64);
    const paths: string[] = [];
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      paths.push(path);
      if (path.endsWith('/preview')) return Response.json({ target: { kind: 'single', id: 'single' }, action: 'resume', scheduledAt: at, planDigest: digest, warnings: [], plans: [{ instanceId: 'single', instanceName: '单机', expiresAt: at, accountUid: 'private-origin', hosts: [{ name: '主机', originalStatus: 'Stopped', diskIds: ['private-disk'] }] }] });
      if (path.endsWith('/node-power')) return Response.json({ version: 'v', nodes: [{ id: 'h', name: '应用', state: 'running', canStart: false, canStop: true, canReboot: true, operation: null }] });
      return Response.json({ status: 'accepted' });
    });
    const registry = createToolRegistry(new PlatformApiClient({ baseUrl: 'http://platform.test', token: 'test', fetch: fetch as typeof globalThis.fetch }));
    await expect(registry.callTool('single_instance_timing_preview', ['instances:read'], { singleInstanceId: 'single', action: 'resume', at })).rejects.toThrow('Forbidden');
    const preview = await registry.callTool('single_instance_timing_preview', ['instances:control'], { singleInstanceId: 'single', action: 'resume', at });
    expect(JSON.stringify(preview)).not.toMatch(/private-origin|private-disk/);
    await registry.callTool('single_instance_timing_submit', ['instances:control'], { singleInstanceId: 'single', action: 'resume', at, planDigest: digest, confirmationId: 'confirm', idempotencyKey: 'key' });
    await registry.callTool('single_instance_power', ['instances:control'], { singleInstanceId: 'one', action: 'resume', confirmationId: 'orig', idempotencyKey: 'same' });
    await registry.callTool('range_instance_delegated_nodes', ['ranges:control'], { rangeInstanceId: 'range' });
    await registry.callTool('range_instance_delegated_node_power', ['ranges:control'], { rangeInstanceId: 'range', nodeId: 'h', action: 'stop', confirmationId: 'r', idempotencyKey: 's' });
    await expect(registry.callTool('range_instance_delegated_release', ['ranges:control'], { rangeInstanceId: 'range', confirmationId: 'r', idempotencyKey: 's' })).rejects.toThrow('Forbidden');
    await registry.callTool('range_instance_delegated_release', ['ranges:destroy'], { rangeInstanceId: 'range', confirmationId: 'r', idempotencyKey: 's' });
    expect(paths).toContain('/admin/ranges/range/delegated-release');

    const netReg = createToolRegistry({ destroySingleInstanceNetwork: async (id: string) => ({ networkProfileId: id, status: 'destroyed' }), createSingleInstanceNetwork: async () => ({ networkProfileId: 'p', status: 'ready', vpcId: 'vpc' }) } as any);
    await expect(netReg.callTool('single_instance_network_destroy', ['instances:destroy'], { networkProfileId: 'p', cleanupRunId: 'run' }, 'admin')).rejects.toThrow('Forbidden');
    await expect(netReg.callTool('single_instance_network_destroy', ['instances:destroy', 'settings:write'], { networkProfileId: 'p', cleanupRunId: 'run' }, 'admin')).resolves.toMatchObject({ structuredContent: { result: { status: 'destroyed' } } });
    await expect(netReg.callTool('single_instance_network_create', ['settings:write'], {}, 'admin')).rejects.toThrow('Forbidden');
    await expect(netReg.callTool('single_instance_network_create', ['settings:write', 'instances:create'], {}, 'admin')).resolves.toMatchObject({ structuredContent: { result: { status: 'ready' } } });
  });
});
