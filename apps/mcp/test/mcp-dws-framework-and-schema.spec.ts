import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { PlatformApiError } from '@aliyun-cyber-range/platform-api-client';
import { MCP_TOOL_CATALOG, getMcpToolCatalogEntry } from '@aliyun-cyber-range/scenario-runtime';

import { ADMIN_SCOPES } from '../src/auth';
import { createHttpApp } from '../src/http-app';
import { runSchemaCli } from '../src/schema-cli';
import { createToolRegistry, getRegisteredTools } from '../src/server';
import { classifyToolError, extractCompletenessMeta } from '../src/tools/tool-result';
import { createClientStub } from './support/platform-client-stub';

const MCP_DIR = resolve(__dirname, '..');

describe('DWS-style Managed MCP Framework, Structured Errors, Resources, and Schema CLI', () => {
  let server: ReturnType<typeof createHttpApp> | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (!server) return;
    await new Promise<void>((resolveClose, reject) => {
      server?.close((err) => {
        server = null;
        if (err) reject(err);
        else resolveClose();
      });
    });
  });

  it('binds every registered MCP tool directly to MCP_TOOL_CATALOG metadata and annotations', () => {
    const registered = getRegisteredTools();
    expect(registered.length).toBe(MCP_TOOL_CATALOG.length);
    for (const tool of registered) {
      const entry = getMcpToolCatalogEntry(tool.name);
      expect(entry, `${tool.name} missing from catalog`).toBeDefined();
      expect(tool.title).toBe(entry!.title);
      expect(tool.adminOnly === true).toBe(entry!.adminOnly);
      expect(tool.readOnlyHint === true).toBe(entry!.annotations.readOnlyHint);
      expect(tool.annotations).toEqual({
        destructiveHint: entry!.annotations.destructiveHint,
        idempotentHint: entry!.annotations.idempotentHint,
        openWorldHint: entry!.annotations.openWorldHint,
      });
    }
  });

  it('classifies errors into DWS categories, redacts secrets, and suggests similar tool names', () => {
    const confirm = classifyToolError(
      new PlatformApiError(409, 'confirm', { code: 'CONFIRMATION_REQUIRED', confirmationId: 'c-1' }),
    );
    expect(confirm).toMatchObject({ code: 'CONFIRMATION_REQUIRED', category: 'confirmation_required', retryable: false });

    const rateLimited = classifyToolError(
      new PlatformApiError(429, 'too many requests', { statusCode: 429, retryAfterSeconds: 12 }),
    );
    expect(rateLimited).toMatchObject({ category: 'rate_limit', retryable: true, retryAfterSeconds: 12 });

    const authErr = classifyToolError(new PlatformApiError(401, 'token expired'));
    expect(authErr).toMatchObject({ category: 'auth', retryable: false });

    const permErr = classifyToolError(new PlatformApiError(403, 'forbidden'));
    expect(permErr).toMatchObject({ category: 'permission', retryable: false });

    const conflictErr = classifyToolError(new PlatformApiError(409, 'revision stale'));
    expect(conflictErr).toMatchObject({ category: 'conflict', retryable: false });

    const upstreamErr = classifyToolError(new PlatformApiError(503, 'upstream timeout'));
    expect(upstreamErr).toMatchObject({ category: 'upstream', retryable: true });

    const unknownTool = classifyToolError(new Error('Unknown tool: range_instance_destory'), undefined, 'range_instance_destory');
    expect(unknownTool.category).toBe('not_found');
    expect(unknownTool.suggestions).toContain('range_instance_destroy');

    const secretErr = classifyToolError(
      new PlatformApiError(400, 'invalid secret TopSecret123!', { message: 'invalid secret TopSecret123!', privateKey: 'PEM' }),
      { password: 'TopSecret123!' },
    );
    expect(secretErr.category).toBe('validation');
    expect(secretErr.message).not.toContain('TopSecret123!');
    expect(secretErr.message).toContain('[redacted]');
  });

  it('attaches completeness metadata for array and paginated responses without mutating structuredContent', async () => {
    expect(extractCompletenessMeta([{ id: '1' }, { id: '2' }])).toEqual({
      count: 2,
      total: 2,
      complete: true,
      hasMore: false,
    });
    expect(extractCompletenessMeta({ items: [{ id: '1' }], page: 1, pageSize: 20, total: 45 })).toEqual({
      total: 45,
      count: 1,
      page: 1,
      pageSize: 20,
      complete: false,
      hasMore: true,
    });

    const client = createClientStub();
    vi.mocked(client.listPlatformImages).mockResolvedValue([{ id: 'img-1' }] as never);
    const registry = createToolRegistry(client);
    const result = await registry.callTool('platform_image_list', ['images:read'], {});
    expect(result.structuredContent).toEqual({ result: [{ id: 'img-1' }] });
    expect((result as { _meta?: unknown })._meta).toEqual({
      completeness: { count: 1, total: 1, complete: true, hasMore: false },
    });
  });

  it('exposes 4-level progressive schema MCP Resources over Streamable HTTP', async () => {
    const client = createClientStub();
    server = createHttpApp(
      { host: '127.0.0.1', port: 0, platformApiBaseUrl: 'https://platform.example' },
      {
        authenticateRequest: async () => ({
          token: 'admin-token',
          clientId: 'schema-test',
          scopes: [...ADMIN_SCOPES],
          extra: { role: 'admin', isPlatformManager: true },
        }),
        client,
      },
    );
    await new Promise<void>((resolveListen) => server!.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected bound server');

    const sdk = new Client({ name: 'schema-resource-client', version: '1.0.0' });
    await sdk.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
        requestInit: { headers: { Authorization: 'Bearer admin-token' } },
      }),
    );

    try {
      const l1Res = await sdk.readResource({ uri: 'cyber-range://schema' });
      const l1 = JSON.parse((l1Res.contents[0] as { text: string }).text);
      expect(l1.level).toBe('domains');
      expect(l1.totalTools).toBe(117);

      const l2Res = await sdk.readResource({ uri: 'cyber-range://schema/domains/cloud' });
      const l2 = JSON.parse((l2Res.contents[0] as { text: string }).text);
      expect(l2.level).toBe('domain');
      expect(l2.skill).toBe('cyber-range-cloud');
      expect(l2.toolCount).toBe(50);

      const l3Res = await sdk.readResource({ uri: 'cyber-range://schema/groups/openstack' });
      const l3 = JSON.parse((l3Res.contents[0] as { text: string }).text);
      expect(l3.level).toBe('group');
      expect(l3.tools.map((t: { name: string }) => t.name)).toContain('openstack_connection_test');

      const l4Res = await sdk.readResource({ uri: 'cyber-range://schema/tools/range_instance_node_reset' });
      const l4 = JSON.parse((l4Res.contents[0] as { text: string }).text);
      expect(l4.level).toBe('leaf');
      expect(l4.tool).toMatchObject({
        name: 'range_instance_node_reset',
        domain: 'topology',
        skill: 'cyber-range-topology',
        effect: 'destructive',
        risk: 'high',
        confirmation: 'user_required',
      });
      expect(l4.tool.parameters).toHaveProperty('planDigest');
      expect(l4.tool.constraints).toMatchObject({
        strictUnknownKeysRejected: true,
        requiresUserConfirmation: true,
      });
    } finally {
      await sdk.close();
    }
  });

  it('supports 4-level schema CLI via runSchemaCli and zero-dist tsx invocation', () => {
    const l1 = runSchemaCli(['--compact']);
    expect(l1.exitCode).toBe(0);
    expect(JSON.parse(l1.stdout).domains).toHaveLength(5);

    const leaf = runSchemaCli(['single_instance_batch_launch', '--compact', '--fields', 'effect,risk,confirmation,requiredScope']);
    expect(leaf.exitCode).toBe(0);
    expect(JSON.parse(leaf.stdout).tool).toEqual({
      name: 'single_instance_batch_launch',
      effect: 'write',
      risk: 'high',
      confirmation: 'user_required',
      requiredScope: ['instances:read', 'instances:create'],
    });

    const missing = runSchemaCli(['billing_sumary_get']);
    expect(missing.exitCode).toBe(1);
    expect(JSON.parse(missing.stdout).suggestions).toContain('billing_summary_get');

    const badFlag = runSchemaCli(['--bogus']);
    expect(badFlag.exitCode).toBe(2);
    expect(JSON.parse(badFlag.stdout).error.code).toBe('UNKNOWN_FLAG');

    const auditAll = runSchemaCli(['--all', '--compact']);
    expect(auditAll.exitCode).toBe(0);
    expect(JSON.parse(auditAll.stdout)).toMatchObject({ level: 'all', auditOnly: true, totalTools: 117 });

    const tsxBin = resolve(MCP_DIR, 'node_modules/.bin/tsx');
    const cliOut = execFileSync(tsxBin, ['src/main.ts', 'schema', 'platform', '--compact'], {
      cwd: MCP_DIR,
      encoding: 'utf8',
    });
    const parsed = JSON.parse(cliOut);
    expect(parsed.level).toBe('domain');
    expect(parsed.skill).toBe('cyber-range-platform');
    expect(parsed.toolCount).toBe(6);
  });
});
