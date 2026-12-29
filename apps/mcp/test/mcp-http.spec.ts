import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { PlatformApiClient, PlatformApiError } from '@aliyun-cyber-range/platform-api-client';

import { withMcpHttpServer } from './support/mcp-test-harness';
import { createClientStub } from './support/platform-client-stub';

describe('mcp http e2e', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('forwards each authenticated request workspace through the real HTTP gateway without retaining another client scope', async () => {
    const originalFetch = globalThis.fetch;
    const downstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith('https://workspace-fixture.invalid')) return originalFetch(input, init);
      const scope = (init!.headers as Record<string, string>)['x-cloud-workspace-id'];
      return new Response(JSON.stringify({ items: [{ id: `image-${scope}`, displayName: `镜像 ${scope}` }] }));
    });
    vi.stubGlobal('fetch', downstream);
    await withMcpHttpServer(
      {
        resolvePlatformApiToken: async () => 'fixture-downstream-token',
        authenticateRequest: async () => ({ token: 'fixture-inbound-token', clientId: 'fixture', scopes: ['images:read'], extra: { role: 'admin', isPlatformManager: true } }),
      },
      async (app) => {
        for (const scope of ['space-a', 'space-b', 'space-a']) {
          await app.withClient(
            async (client) => {
              expect(await client.callTool({ name: 'platform_image_list', arguments: {} }))
                .toMatchObject({ structuredContent: { result: [{ id: `image-${scope}` }] } });
            },
            { name: scope, headers: { Authorization: 'Bearer fixture-inbound-token', 'x-cloud-workspace-id': scope } },
          );
        }
      },
      { platformApiBaseUrl: 'https://workspace-fixture.invalid' },
    );
    const apiCalls = downstream.mock.calls.filter(([input]) => String(input).startsWith('https://workspace-fixture.invalid'));
    expect(apiCalls.map(([, init]) => (init!.headers as Record<string, string>)['x-cloud-workspace-id'])).toEqual(['space-a', 'space-b', 'space-a']);
    expect(apiCalls.every(([, init]) => (init!.headers as Record<string, string>).Authorization === 'Bearer fixture-downstream-token')).toBe(true);
  });

  it('rejects a foreign workspace header for an ordinary user before calling the platform API', async () => {
    const client = createClientStub();
    await withMcpHttpServer(
      {
        authenticateRequest: async () => ({
          token: 'fixture-token', clientId: 'fixture', scopes: ['images:read'],
          extra: { role: 'user', isPlatformManager: false, cloudWorkspaceId: 'space-a' },
        }),
        client,
      },
      async ({ baseUrl }) => {
        const response = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: { Authorization: 'Bearer fixture-token', 'x-cloud-workspace-id': 'space-b', 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        });
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ error: { message: 'Insufficient platform permissions' } });
        expect(client.listPlatformImages).not.toHaveBeenCalled();
      },
    );
  });

  it('passes the authenticated user role into image tool discovery and rejects hidden admin tools', async () => {
    const platformClient = createClientStub();
    const auth: AuthInfo = { token: 'user-token', clientId: 'owner', scopes: ['images:read', 'images:write'], extra: { role: 'user' } };
    await withMcpHttpServer({ authenticateRequest: async () => auth, client: platformClient }, (app) =>
      app.withClient(async (client) => {
        const names = (await client.listTools()).tools.map((tool) => tool.name);
        expect(names).toContain('platform_image_tag_list');
        expect(names).toContain('platform_image_tags_set');
        for (const name of ['platform_image_tag_create', 'platform_image_tag_delete', 'platform_image_collect']) expect(names).not.toContain(name);
        await expect(client.callTool({ name: 'platform_image_tag_create', arguments: { name: 'blocked' } })).resolves.toMatchObject({ isError: true });
        expect(platformClient.createPlatformImageTag).not.toHaveBeenCalled();
      }, { name: 'role-test', headers: { Authorization: 'Bearer user-token' } }),
    );
  });

  it('preserves platform query failures through the SDK output validator', async () => {
    const platformClient = createClientStub();
    const details = { statusCode: 400, error: 'Bad Request', message: '阿里云可售机型查询失败（HTTP 404，InvalidRegionId.NotFound）。' };
    vi.mocked(platformClient.getCloudAccountInstanceTypeAvailability).mockRejectedValue(new PlatformApiError(400, details.message, details));
    await withMcpHttpServer(
      { authenticateRequest: async () => ({ token: 'fixture-inbound-token', clientId: 'fixture', scopes: ['settings:read'], extra: { role: 'admin' } }), client: platformClient },
      (app) => app.withClient(async (client) => {
        await client.listTools();
        const result = await client.callTool({ name: 'cloud_account_instance_type_availability', arguments: { cloudAccountContextId: 'context-beijing', cpu: 2, memory: 4 } });
        expect(result).toMatchObject({ isError: true, structuredContent: { result: { error: details } } });
        expect(result.content).toEqual([{ type: 'text', text: JSON.stringify({ result: { error: details } }, null, 2) }]);
        expect(platformClient.getCloudAccountInstanceTypeAvailability).toHaveBeenCalledWith('context-beijing', 2, 4);
      }, { name: 'platform-query-error', headers: { Authorization: 'Bearer fixture-inbound-token' } }),
    );
  });

  it('delivers a confirmation challenge and accepts only the explicitly confirmed retry', async () => {
    const platformClient = createClientStub();
    const challenge = { code: 'CONFIRMATION_REQUIRED', confirmationId: 'confirmation-platform', idempotencyKey: 'stable-idempotency', summary: { targetName: 'fixture-range', createsCloudResources: true } };
    vi.mocked(platformClient.launchRange).mockRejectedValueOnce(new PlatformApiError(409, 'confirmation required', challenge)).mockResolvedValueOnce({ id: 'fixture-range' } as never);
    const args = { templateId: 'fixture-template', name: 'fixture-range', expiresAt: '2027-01-01T00:00:00.000Z', idempotencyKey: challenge.idempotencyKey };
    await withMcpHttpServer(
      { authenticateRequest: async () => ({ token: 'fixture-inbound-token', clientId: 'fixture', scopes: ['ranges:create'], extra: { role: 'admin' } }), client: platformClient },
      (app) => app.withClient(async (client) => {
        await client.listTools();
        expect(await client.callTool({ name: 'range_instance_launch', arguments: args })).toMatchObject({ isError: true, structuredContent: { result: { error: challenge } } });
        expect(platformClient.launchRange).toHaveBeenCalledTimes(1);
        expect(await client.callTool({ name: 'range_instance_launch', arguments: { ...args, confirmationId: challenge.confirmationId } })).toMatchObject({ structuredContent: { result: { id: 'fixture-range' } } });
        expect(platformClient.launchRange).toHaveBeenNthCalledWith(2, { templateId: args.templateId, name: args.name, expiresAt: args.expiresAt }, { idempotencyKey: challenge.idempotencyKey, confirmationId: challenge.confirmationId });
      }, { name: 'platform-confirmation', headers: { Authorization: 'Bearer fixture-inbound-token' } }),
    );
  });

  it('lists scoped tools and calls one tool over streamable http', async () => {
    const platformClient = createClientStub();
    const auth: AuthInfo = { token: 'token-1', clientId: 'alice', scopes: ['templates:read', 'instances:read'] };
    await withMcpHttpServer({ authenticateRequest: async () => auth, client: platformClient }, (app) =>
      app.withClient(async (appClient) => {
        const tools = await appClient.listTools();
        const names = tools.tools.map((tool) => tool.name);
        expect(names).toEqual(expect.arrayContaining(['range_template_list', 'single_instance_get', 'single_instance_cloud_resource_status']));
        expect(names).not.toContain('single_instance_destroy');
        expect(tools.tools.find((tool) => tool.name === 'single_instance_spec_check')?.inputSchema).toMatchObject({
          type: 'object',
          properties: { cpu: { type: 'integer' }, memory: { type: 'integer' } },
          required: ['cpu', 'memory'],
        });

        const result = await appClient.callTool({ name: 'single_instance_get', arguments: { singleInstanceId: 'ins-1' } });
        expect(platformClient.getSingleInstance).toHaveBeenCalledWith('ins-1');
        expect(result.structuredContent).toEqual({ result: { id: 'ins-1' } });

        const specResult = await appClient.callTool({ name: 'single_instance_spec_check', arguments: { cpu: 2, memory: 4 } });
        expect(platformClient.getInstanceTypeAvailability).toHaveBeenCalledWith(2, 4);
        expect(specResult.structuredContent).toMatchObject({ result: { exactAvailable: true } });
      }, { headers: { Authorization: 'Bearer token-1' } }),
    );
  });

  it('returns the published template after a confirmed publish response', async () => {
    const platformClient = new PlatformApiClient({
      baseUrl: 'https://platform.example',
      token: 'token-1',
      fetch: vi.fn(async (input: string) => {
        if (input.endsWith('/admin/scenarios/tpl-1')) {
          return new Response(JSON.stringify({ id: 'tpl-1', revision: 1 }), { status: 200 });
        }
        if (input.endsWith('/admin/scenarios/tpl-1/share')) {
          return new Response(JSON.stringify({ operationId: 'operation-publish-1', result: { result: { id: 'tpl-1', visibility: 'platform', status: 'published', revision: 2 } } }), { status: 200 });
        }
        throw new Error(`Unexpected platform request: ${input}`);
      }) as typeof fetch,
    });
    const auth: AuthInfo = { token: 'token-1', clientId: 'alice', scopes: ['templates:read', 'templates:publish'] };
    await withMcpHttpServer({ authenticateRequest: async () => auth, client: platformClient }, (app) =>
      app.withClient(async (appClient) => {
        const result = await appClient.callTool({ name: 'range_template_publish', arguments: { templateId: 'tpl-1', confirmationId: 'confirmation-1' } });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toEqual({ result: { id: 'tpl-1', visibility: 'platform', status: 'published', revision: 2 } });
      }, { headers: { Authorization: 'Bearer token-1' } }),
    );
  });
});
