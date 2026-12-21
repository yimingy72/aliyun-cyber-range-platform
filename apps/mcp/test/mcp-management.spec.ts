import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { getActiveMcpToolCatalog } from '@aliyun-cyber-range/scenario-runtime';

import { ADMIN_SCOPES, END_USER_SCOPES } from '../src/auth';
import { createHttpApp } from '../src/http-app';
import { createRuntimePolicyCache } from '../src/runtime-policy';
import {
  createToolRegistry,
  getRegisteredTools,
  MCP_SERVER_DISABLED_MESSAGE,
  MCP_TOOL_DISABLED_MESSAGE,
  MCP_TOOL_FORBIDDEN_MESSAGE,
} from '../src/server';
import { createClientStub } from './support/platform-client-stub';

const TEACHER_PERMISSIONS = [
  'module.workbench.access',
  'module.teaching.access',
  'account.self.read',
  'platform.mcp.use',
  'teaching.class.read',
  'teaching.question.read',
  'teaching.paper.read',
  'teaching.task.read',
  'teaching.instance.read',
];

const RANGE_AUTHOR_PERMISSIONS = [
  'module.workbench.access',
  'module.range.access',
  'account.self.read',
  'platform.mcp.use',
  'range.image.read',
  'range.image.private.read',
  'range.image.write',
  'range.image.publish',
  'range.image.delete',
  'range.template.read',
  'range.template.private.read',
  'range.template.write',
  'range.template.publish',
  'range.template.delete',
  'range.instance.read',
  'range.instance.create',
  'range.instance.control',
  'range.instance.destroy',
  'range.orchestration.read',
  'range.orchestration.create',
  'range.orchestration.write',
  'range.orchestration.control',
  'range.orchestration.destroy',
  'range.credentials.read',
  'range.job.read',
];

describe('MCP catalog consistency and runtime policy enforcement', () => {
  let server: ReturnType<typeof createHttpApp> | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (!server) return;
    await new Promise<void>((resolve, reject) => {
      server?.close((err) => {
        server = null;
        if (err) reject(err);
        else resolve();
      });
    });
  });

  it('keeps shared MCP_TOOL_CATALOG 100% consistent with registered MCP tools in both auth modes', () => {
    for (const mode of ['legacy', 'keycloak'] as const) {
      const registered = getRegisteredTools(mode);
      const catalog = getActiveMcpToolCatalog(mode);
      const registeredNames = registered.map((t) => t.name).sort();
      const catalogNames = catalog.map((t) => t.name).sort();

      expect(catalogNames).toEqual(registeredNames);

      const catalogByName = new Map(catalog.map((item) => [item.name, item]));
      for (const tool of registered) {
        const entry = catalogByName.get(tool.name);
        expect(entry).toBeDefined();
        expect(entry?.adminOnly).toBe(tool.adminOnly === true);
      }
    }
  });

  it('keeps /healthz HTTP 200 and rejects /mcp calls when MCP Server is globally disabled', async () => {
    const client = createClientStub();
    let enabled = false;

    server = createHttpApp(
      { host: '127.0.0.1', port: 0, platformApiBaseUrl: 'https://platform.example' },
      {
        authenticateRequest: async () => ({
          token: 'admin-token',
          clientId: 'admin-client',
          scopes: [...ADMIN_SCOPES],
          extra: { role: 'admin', isPlatformManager: true, rbacMode: 'enforce', platformPermissions: ['platform.mcp.use', 'platform.mcp.manage'] },
        }),
        client,
        getRuntimePolicy: async () => ({ enabled, disabledTools: [] }),
      },
    );
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected bound server');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const healthz = await fetch(`${baseUrl}/healthz`);
    expect(healthz.status).toBe(200);
    expect(await healthz.json()).toEqual({ ok: true, service: 'mcp', mcpEnabled: false });

    const mcpResp = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(mcpResp.status).toBe(503);
    expect(await mcpResp.json()).toMatchObject({
      error: { message: MCP_SERVER_DISABLED_MESSAGE },
    });

    // Re-enable live without restarting server.
    enabled = true;
    const healthzAfter = await fetch(`${baseUrl}/healthz`);
    expect(healthzAfter.status).toBe(200);
    expect(await healthzAfter.json()).toEqual({ ok: true, service: 'mcp', mcpEnabled: true });
  });

  it('hides disabled tools from tools/list and rejects direct tools/call with Chinese message', async () => {
    const platformClient = createClientStub();
    const disabledTools = ['range_template_list'];

    server = createHttpApp(
      { host: '127.0.0.1', port: 0, platformApiBaseUrl: 'https://platform.example' },
      {
        authenticateRequest: async () => ({
          token: 'admin-token',
          clientId: 'admin-client',
          scopes: [...ADMIN_SCOPES],
          extra: {
            role: 'admin',
            isPlatformManager: true,
            rbacMode: 'enforce',
            platformPermissions: ['platform.mcp.use', 'platform.mcp.manage', 'module.range.access', 'range.image.read', 'range.template.read'],
          },
        }),
        client: platformClient,
        getRuntimePolicy: async () => ({ enabled: true, disabledTools }),
      },
    );
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected bound server');

    const sdk = new Client({ name: 'disabled-tool-test', version: '1.0.0' });
    await sdk.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
        requestInit: { headers: { Authorization: 'Bearer admin-token' } },
      }),
    );

    try {
      const names = (await sdk.listTools()).tools.map((t) => t.name);
      expect(names).not.toContain('range_template_list');
      expect(names).toContain('platform_image_list');

      const blocked = await sdk.callTool({ name: 'range_template_list', arguments: {} });
      expect(blocked.isError).toBe(true);
      expect(JSON.stringify(blocked.content)).toContain(MCP_TOOL_DISABLED_MESSAGE);
      expect(platformClient.listRangeTemplates).not.toHaveBeenCalled();
    } finally {
      await sdk.close();
    }
  });

  it('filters tools/list and enforces tools/call dynamically for teacher vs range_author', async () => {
    const platformClient = createClientStub();
    let currentAuth: AuthInfo = {
      token: 'teacher-token',
      clientId: 'teacher-client',
      scopes: [...END_USER_SCOPES],
      extra: {
        role: 'user',
        isPlatformManager: false,
        rbacMode: 'enforce',
        cloudWorkspaceId: 'ws-1',
        platformPermissions: TEACHER_PERMISSIONS,
      },
    };

    server = createHttpApp(
      { host: '127.0.0.1', port: 0, platformApiBaseUrl: 'https://platform.example' },
      {
        authenticateRequest: async () => currentAuth,
        client: platformClient,
        getRuntimePolicy: async () => ({ enabled: true, disabledTools: [] }),
      },
    );
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected bound server');

    // 1. Teacher sees only teaching tools and cannot call range or billing tools.
    const teacherSdk = new Client({ name: 'teacher-test', version: '1.0.0' });
    await teacherSdk.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
        requestInit: { headers: { Authorization: 'Bearer teacher-token' } },
      }),
    );
    try {
      const teacherTools = (await teacherSdk.listTools()).tools.map((t) => t.name);
      expect(teacherTools).toEqual(
        expect.arrayContaining([
          'teaching_class_list',
          'teaching_learner_list',
          'teaching_question_list',
          'teaching_paper_list',
          'teaching_task_list',
          'teaching_instance_list',
        ]),
      );
      expect(teacherTools).not.toContain('range_template_list');
      expect(teacherTools).not.toContain('billing_summary_get');

      const allowedResult = await teacherSdk.callTool({ name: 'teaching_class_list', arguments: {} });
      expect(allowedResult.isError).not.toBe(true);
      expect(platformClient.listTeachingClasses).toHaveBeenCalledTimes(1);

      const forbiddenResult = await teacherSdk.callTool({ name: 'range_template_list', arguments: {} });
      expect(forbiddenResult.isError).toBe(true);
      expect(JSON.stringify(forbiddenResult.content)).toContain(MCP_TOOL_FORBIDDEN_MESSAGE);
      expect(platformClient.listRangeTemplates).not.toHaveBeenCalled();
    } finally {
      await teacherSdk.close();
    }

    // 2. Range author sees range tools, cannot call teaching or admin-only billing/settings tools.
    currentAuth = {
      token: 'author-token',
      clientId: 'author-client',
      scopes: [...END_USER_SCOPES],
      extra: {
        role: 'user',
        isPlatformManager: false,
        rbacMode: 'enforce',
        cloudWorkspaceId: 'ws-1',
        platformPermissions: RANGE_AUTHOR_PERMISSIONS,
      },
    };
    const authorSdk = new Client({ name: 'author-test', version: '1.0.0' });
    await authorSdk.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
        requestInit: { headers: { Authorization: 'Bearer author-token' } },
      }),
    );
    try {
      const authorTools = (await authorSdk.listTools()).tools.map((t) => t.name);
      expect(authorTools).toContain('range_template_list');
      expect(authorTools).toContain('platform_image_list');
      expect(authorTools).not.toContain('teaching_class_list');
      expect(authorTools).not.toContain('billing_summary_get');
      expect(authorTools).not.toContain('cloud_account_bind');

      const ok = await authorSdk.callTool({ name: 'range_template_list', arguments: {} });
      expect(ok.isError).not.toBe(true);
      expect(platformClient.listRangeTemplates).toHaveBeenCalledTimes(1);

      const blockedTeaching = await authorSdk.callTool({ name: 'teaching_class_list', arguments: {} });
      expect(blockedTeaching.isError).toBe(true);
      expect(JSON.stringify(blockedTeaching.content)).toContain(MCP_TOOL_FORBIDDEN_MESSAGE);
    } finally {
      await authorSdk.close();
    }
  });

  it('refreshes runtime policy from API channel after short TTL without restart and falls back safely', async () => {
    const client = createClientStub();
    vi.mocked(client.getMcpRuntimePolicy)
      .mockResolvedValueOnce({ enabled: true, disabledTools: [], updatedAt: '2026-12-15T00:00:00Z' })
      .mockResolvedValueOnce({ enabled: false, disabledTools: ['range_template_list'], updatedAt: '2026-12-15T00:00:05Z' })
      .mockRejectedValueOnce(new Error('network blip'));

    const cache = createRuntimePolicyCache({ ttlMs: 30, readDatabaseFallback: async () => null });

    const first = await cache.getForClient(client);
    expect(first).toEqual({ enabled: true, disabledTools: [] });
    // Cached hit within TTL does not refetch.
    const cachedHit = await cache.getForClient(client);
    expect(cachedHit).toEqual({ enabled: true, disabledTools: [] });
    expect(client.getMcpRuntimePolicy).toHaveBeenCalledTimes(1);

    await new Promise((resolve) => setTimeout(resolve, 45));
    const refreshed = await cache.getForClient(client);
    expect(refreshed).toEqual({ enabled: false, disabledTools: ['range_template_list'] });
    expect(client.getMcpRuntimePolicy).toHaveBeenCalledTimes(2);

    await new Promise((resolve) => setTimeout(resolve, 45));
    // Fallback retains last known policy when API fails.
    const fallback = await cache.getForClient(client);
    expect(fallback).toEqual({ enabled: false, disabledTools: ['range_template_list'] });
  });

  it('enforces disabled server and disabled tools directly in createToolRegistry', async () => {
    const client = createClientStub();
    const disabledServerRegistry = createToolRegistry(client, { runtimePolicy: { enabled: false, disabledTools: [] } });
    expect(disabledServerRegistry.listTools([...ADMIN_SCOPES], 'admin')).toEqual([]);
    await expect(disabledServerRegistry.callTool('range_template_list', [...ADMIN_SCOPES], {}, 'admin')).rejects.toThrow(MCP_SERVER_DISABLED_MESSAGE);

    const disabledToolRegistry = createToolRegistry(client, { runtimePolicy: { enabled: true, disabledTools: ['platform_image_list'] } });
    expect(disabledToolRegistry.listTools([...ADMIN_SCOPES], 'admin').some((t) => t.name === 'platform_image_list')).toBe(false);
    await expect(disabledToolRegistry.callTool('platform_image_list', [...ADMIN_SCOPES], {}, 'admin')).rejects.toThrow(MCP_TOOL_DISABLED_MESSAGE);
  });
});
