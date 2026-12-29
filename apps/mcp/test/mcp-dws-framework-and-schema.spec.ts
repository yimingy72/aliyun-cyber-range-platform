import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { PlatformApiError } from '@aliyun-cyber-range/platform-api-client';
import { MCP_TOOL_CATALOG, getMcpToolCatalogEntry } from '@aliyun-cyber-range/scenario-runtime';

import { ADMIN_SCOPES, END_USER_SCOPES } from '../src/auth';
import { createHttpApp } from '../src/http-app';
import { runSchemaCli } from '../src/schema-cli';
import { createToolRegistry, getRegisteredTools } from '../src/server';
import { classifyToolError, extractCompletenessMeta, redactSensitiveFields, sanitizeToolError } from '../src/tools/tool-result';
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
  });

  it('redacts hyphen/underscore secret keys, inline auth headers/schemes, and non-PlatformApiError throws', async () => {
    const sensitivePayload = {
      safe: 'keep-me',
      access_token: 'tok-a',
      refresh_token: 'tok-r',
      private_key: 'pem-key',
      temp_url_key: 'swift-key',
      access_key_secret: 'ak-sec',
      'x-auth-token': 'ks-auth',
      'x-subject-token': 'ks-subj',
      'x-account-meta-temp-url-key': 'acct-temp',
      'x-container-meta-temp-url-key': 'cont-temp',
      'proxy-authorization': 'Basic cHJveHk6cGFzcw==',
      client_secret: 'oidc-sec',
      api_key: 'api-k',
      cookie: 'sid=123',
      'set-cookie': 'sid=456',
    };
    const redactedObj = redactSensitiveFields(sensitivePayload);
    expect(redactedObj).toEqual({ safe: 'keep-me' });

    const scrubbedMsg = sanitizeToolError(
      'Upstream failed with Bearer eyJ.secret.jwt, Basic dXNlcjpwYXNz, Authorization: raw-auth, Proxy-Authorization: raw-proxy, X-Auth-Token: ks-tok-1, X-Subject-Token: ks-sub-2, and custom SecretPass99!',
      { password: 'SecretPass99!' },
    ) as string;
    for (const leaked of ['eyJ.secret.jwt', 'dXNlcjpwYXNz', 'raw-auth', 'raw-proxy', 'ks-tok-1', 'ks-sub-2', 'SecretPass99!']) {
      expect(scrubbedMsg).not.toContain(leaked);
    }
    expect(scrubbedMsg).toContain('Bearer [redacted]');
    expect(scrubbedMsg).toContain('Basic [redacted]');
    expect(scrubbedMsg).toContain('Authorization: [redacted]');
    expect(scrubbedMsg).toContain('Proxy-Authorization: [redacted]');
    expect(scrubbedMsg).toContain('X-Auth-Token: [redacted]');
    expect(scrubbedMsg).toContain('X-Subject-Token: [redacted]');

    // Non-PlatformApiError ordinary Error thrown inside tool call must be scrubbed in both registry and HTTP SDK
    const client = createClientStub();
    vi.mocked(client.saveCloudConfig).mockRejectedValue(
      new Error('Keystone rejected Bearer leaked-jwt-token with X-Auth-Token: leaked-ks-token and key MySecretKey88!'),
    );
    const registry = createToolRegistry(client);
    await expect(
      registry.callTool('cloud_config_update', ['settings:write'], { accessKeySecret: 'MySecretKey88!' }, 'admin'),
    ).rejects.toThrow(/Bearer \[redacted\].*X-Auth-Token: \[redacted\].*\[redacted\]/);

    server = createHttpApp(
      { host: '127.0.0.1', port: 0, platformApiBaseUrl: 'https://platform.example' },
      {
        authenticateRequest: async () => ({
          token: 'admin-token',
          clientId: 'redact-test',
          scopes: [...ADMIN_SCOPES],
          extra: { role: 'admin', isPlatformManager: true },
        }),
        client,
      },
    );
    await new Promise<void>((resolveListen) => server!.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected bound server');

    const sdk = new Client({ name: 'redact-http-client', version: '1.0.0' });
    await sdk.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
        requestInit: { headers: { Authorization: 'Bearer admin-token' } },
      }),
    );
    try {
      const res = await sdk.callTool({ name: 'cloud_config_update', arguments: { accessKeySecret: 'MySecretKey88!' } });
      expect(res.isError).toBe(true);
      const serialized = JSON.stringify(res);
      for (const secret of ['leaked-jwt-token', 'leaked-ks-token', 'MySecretKey88!']) {
        expect(serialized).not.toContain(secret);
      }
      expect(serialized).toContain('[redacted]');
    } finally {
      await sdk.close();
    }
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

  it('exposes 4-level progressive schema MCP Resources with strict authorization, disabled-tool filtering, and level checks', async () => {
    const client = createClientStub();
    let mode: 'admin' | 'teacher' = 'admin';
    let disabledTools: string[] = [];

    server = createHttpApp(
      { host: '127.0.0.1', port: 0, platformApiBaseUrl: 'https://platform.example' },
      {
        authenticateRequest: async () =>
          mode === 'admin'
            ? {
                token: 'admin-token',
                clientId: 'schema-admin',
                scopes: [...ADMIN_SCOPES],
                extra: { role: 'admin', isPlatformManager: true },
              }
            : {
                token: 'teacher-token',
                clientId: 'schema-teacher',
                scopes: [...END_USER_SCOPES],
                extra: {
                  role: 'user',
                  isPlatformManager: false,
                  rbacMode: 'enforce',
                  cloudWorkspaceId: 'ws-1',
                  platformPermissions: [
                    'module.teaching.access',
                    'platform.mcp.use',
                    'teaching.class.read',
                    'teaching.question.read',
                    'teaching.paper.read',
                    'teaching.task.read',
                    'teaching.instance.read',
                  ],
                },
              },
        client,
        getRuntimePolicy: async () => ({ enabled: true, disabledTools }),
      },
    );
    await new Promise<void>((resolveListen) => server!.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected bound server');

    const readResourceJson = async (sdkClient: Client, uri: string) => {
      const res = await sdkClient.readResource({ uri });
      return JSON.parse((res.contents[0] as { text: string }).text);
    };

    // 1. Admin sees all 117 tools and strict URI level enforcement works
    const adminSdk = new Client({ name: 'schema-admin-client', version: '1.0.0' });
    await adminSdk.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
        requestInit: { headers: { Authorization: 'Bearer admin-token' } },
      }),
    );
    try {
      const l1 = await readResourceJson(adminSdk, 'cyber-range://schema');
      expect(l1.level).toBe('domains');
      expect(l1.totalTools).toBe(117);

      const l2 = await readResourceJson(adminSdk, 'cyber-range://schema/domains/cloud');
      expect(l2.level).toBe('domain');
      expect(l2.skill).toBe('cyber-range-cloud');
      expect(l2.toolCount).toBe(50);

      const l3 = await readResourceJson(adminSdk, 'cyber-range://schema/groups/openstack');
      expect(l3.level).toBe('group');
      expect(l3.tools.map((t: { name: string }) => t.name)).toContain('openstack_connection_test');

      const l4 = await readResourceJson(adminSdk, 'cyber-range://schema/tools/range_instance_node_reset');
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
      expect(l4.tool.constraints).toMatchObject({ strictUnknownKeysRejected: true, requiresUserConfirmation: true });

      // Cross-level mismatched URIs must be rejected
      await expect(adminSdk.readResource({ uri: 'cyber-range://schema/domains/range_template_list' })).rejects.toThrow();
      await expect(adminSdk.readResource({ uri: 'cyber-range://schema/domains/openstack' })).rejects.toThrow();
      await expect(adminSdk.readResource({ uri: 'cyber-range://schema/groups/range_template_list' })).rejects.toThrow();
      await expect(adminSdk.readResource({ uri: 'cyber-range://schema/groups/topology' })).rejects.toThrow();
      await expect(adminSdk.readResource({ uri: 'cyber-range://schema/tools/topology' })).rejects.toThrow();
      await expect(adminSdk.readResource({ uri: 'cyber-range://schema/tools/openstack' })).rejects.toThrow();
    } finally {
      await adminSdk.close();
    }

    // 2. Disabled tools are hidden from schema resources even for admin
    disabledTools = ['range_template_list'];
    const policySdk = new Client({ name: 'schema-policy-client', version: '1.0.0' });
    await policySdk.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
        requestInit: { headers: { Authorization: 'Bearer admin-token' } },
      }),
    );
    try {
      const topo = await readResourceJson(policySdk, 'cyber-range://schema/domains/topology');
      expect(topo.tools.map((t: { name: string }) => t.name)).not.toContain('range_template_list');
      await expect(policySdk.readResource({ uri: 'cyber-range://schema/tools/range_template_list' })).rejects.toThrow();
    } finally {
      await policySdk.close();
    }

    // 3. Teacher only sees teaching domain and cannot read unauthorized domain/tool schemas
    mode = 'teacher';
    disabledTools = [];
    const teacherSdk = new Client({ name: 'schema-teacher-client', version: '1.0.0' });
    await teacherSdk.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
        requestInit: { headers: { Authorization: 'Bearer teacher-token' } },
      }),
    );
    try {
      const l1 = await readResourceJson(teacherSdk, 'cyber-range://schema');
      expect(l1.totalTools).toBe(6);
      expect(l1.domains.map((d: { domain: string }) => d.domain)).toEqual(['teaching']);
      await expect(teacherSdk.readResource({ uri: 'cyber-range://schema/domains/cloud' })).rejects.toThrow();
      await expect(teacherSdk.readResource({ uri: 'cyber-range://schema/tools/billing_summary_get' })).rejects.toThrow();
      const allowedLeaf = await readResourceJson(teacherSdk, 'cyber-range://schema/tools/teaching_class_list');
      expect(allowedLeaf.tool.name).toBe('teaching_class_list');
    } finally {
      await teacherSdk.close();
    }
  });

  it('supports 4-level schema CLI, strict flag/positional validation, and zero-dist tsx invocation', () => {
    const l1 = runSchemaCli(['--compact']);
    expect(l1.exitCode).toBe(0);
    expect(JSON.parse(l1.stdout).domains).toHaveLength(5);

    const leaf = runSchemaCli(['single_instance_batch_launch', '--compact', '--fields', 'effect,risk,confirmation,requiredScope', '--format', 'json']);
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

    // Strict CLI flag & argument validation (all exit code 2)
    for (const invalidArgs of [
      ['--bogus'],
      ['--fields'],
      ['--fields', '--compact'],
      ['--fields='],
      ['--format'],
      ['--format', '--compact'],
      ['--format', 'yaml'],
      ['--format=yaml'],
      ['cloud', 'extra-target'],
    ]) {
      const res = runSchemaCli(invalidArgs);
      expect(res.exitCode, `expected exit 2 for ${invalidArgs.join(' ')}`).toBe(2);
      expect(JSON.parse(res.stdout).error.category).toBe('validation');
    }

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
