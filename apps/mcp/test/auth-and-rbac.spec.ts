import { createServer } from 'node:http';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';

const { verify, lookup } = vi.hoisted(() => ({ verify: vi.fn(), lookup: vi.fn() }));
vi.mock('@aliyun-cyber-range/database/generated/client', () => ({ PrismaClient: class { platformUser = { findFirst: lookup }; } }));
vi.mock('../src/oidc-jwt-verifier', () => ({ OidcJwtVerifier: class { verifyAccessToken = verify; } }));
vi.mock('../src/oauth-broker', () => ({ unwrapBrokerAccess: async () => null }));

import { accountAccessInclude } from '@aliyun-cyber-range/database/account-lifecycle';
import { ADMIN_SCOPES, authenticateRequest, END_USER_SCOPES, scopesForRole } from '../src/auth';
import { createSdkServer } from '../src/sdk-server';

afterEach(() => {
  verify.mockReset();
  lookup.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  delete process.env.MCP_STATIC_BEARER_TOKEN;
});

describe('MCP auth static rejection & scopes', () => {
  it('rejects configured static credentials and legacy platform session tokens', async () => {
    process.env.MCP_STATIC_BEARER_TOKEN = 'shared-static';
    await expect(authenticateRequest({ headers: { authorization: 'Bearer shared-static' } } as never)).resolves.toBeNull();
    await expect(authenticateRequest({ headers: { authorization: 'Bearer legacy-session-token' } } as never)).resolves.toBeNull();
  });

  it('keeps end-user scopes as subset of admin scopes and intersects explicit business scopes strictly', () => {
    expect(END_USER_SCOPES.length).toBeGreaterThan(0);
    expect(new Set(ADMIN_SCOPES)).toEqual(new Set([...END_USER_SCOPES, ...ADMIN_SCOPES]));
    expect(END_USER_SCOPES).not.toContain('billing:read');
    expect(ADMIN_SCOPES).toEqual(expect.arrayContaining(['billing:read', 'billing:sync']));

    expect(scopesForRole('admin', ['openid', 'profile'])).toEqual(ADMIN_SCOPES);
    expect(scopesForRole('admin', ['some-unknown-scope'])).toEqual([]);
    expect(scopesForRole('admin', ['openid', 'some-unknown-scope', 'images:read'])).toEqual(['images:read']);
    expect(scopesForRole('admin', ['images:read'])).toEqual(['images:read']);
    expect(scopesForRole('user', ['settings:write'])).toEqual([]);
  });

  it('never restores constructor scopes when request auth explicitly has no scopes', async () => {
    const listRangeTemplates = vi.fn();
    const app = createServer(async (req, res) => {
      const server = createSdkServer({ listRangeTemplates } as never, ['templates:read'], 'user');
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      try {
        (req as typeof req & { auth: AuthInfo }).auth = { token: 'fixture', clientId: 'fixture-client', scopes: [], extra: { role: 'user' } };
        await server.connect(transport);
        await transport.handleRequest(req, res);
      } finally {
        await transport.close();
        await server.close();
      }
    });
    const client = new Client({ name: 'scope-test', version: 'fixture' });
    try {
      app.listen(0, '127.0.0.1');
      await once(app, 'listening');
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(app.address() as import('node:net').AddressInfo).port}/mcp`)));
      expect(await client.callTool({ name: 'range_template_list', arguments: {} })).toMatchObject({ isError: true });
      expect(listRangeTemplates).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await new Promise<void>((resolve, reject) => app.close(error => (error ? reject(error) : resolve())));
    }
  });
});

describe('MCP identity and live account authority', () => {
  const issuer = 'https://issuer.invalid';
  const request = { headers: { authorization: 'Bearer header.payload.signature' } } as never;
  const principal = (subject = 'alice') => ({ issuer, subject, audience: ['mcp-gateway'], authorizedParty: 'same-oauth-client' });
  const user = (id = 'alice', role = 'user') => ({ id, username: id, role, cloudWorkspaceId: `workspace-${id}`, isPlatformManager: false, status: 'active', lifecycleType: 'staff', accessBlockReasons: [], classEnrollments: [] });

  it('keeps users of the same OAuth client distinct and refreshes role/status every request', async () => {
    verify.mockResolvedValueOnce(principal('alice')).mockResolvedValueOnce(principal('bob'));
    lookup.mockResolvedValueOnce(user('alice')).mockResolvedValueOnce(user('bob'));
    const a = await authenticateRequest(request);
    const b = await authenticateRequest(request);
    expect(a?.clientId).toBe(b?.clientId);
    expect(a?.extra).toMatchObject({ userId: 'alice', subject: 'alice', cloudWorkspaceId: 'workspace-alice' });
    expect(b?.extra).toMatchObject({ userId: 'bob', subject: 'bob', cloudWorkspaceId: 'workspace-bob' });
    expect(lookup).toHaveBeenNthCalledWith(2, { where: { oidcIssuer: issuer, oidcSubject: 'bob', status: 'active' }, include: accountAccessInclude });

    verify.mockResolvedValue(principal());
    lookup.mockResolvedValueOnce(user('alice', 'admin')).mockResolvedValueOnce(user('alice', 'user')).mockResolvedValueOnce(null);
    expect((await authenticateRequest(request))?.scopes).toContain('users:write');
    expect((await authenticateRequest(request))?.scopes).not.toContain('users:write');
    expect(await authenticateRequest(request)).toBeNull();
  });

  it('freezes expired class-managed identities, rejects legacy class-managed MCP, blocks missing azp/malformed headers & intersects scopes', async () => {
    vi.stubEnv('PLATFORM_RBAC_MODE', 'enforce');
    verify.mockResolvedValue(principal());
    lookup.mockResolvedValue({ ...user('alice', 'admin'), lifecycleType: 'class_managed', classEnrollments: [{ removedAt: null, legacyReviewRequired: false, normalizedUsername: 'alice', class: { deletedAt: null, expiresAt: new Date(1), cloudWorkspaceId: 'workspace-alice', cloudWorkspace: { archivedAt: null, isReadOnly: false, accountUid: 'synthetic' } } }] });
    expect(await authenticateRequest(request)).toBeNull();

    for (const mode of ['off', 'shadow']) {
      vi.stubEnv('PLATFORM_RBAC_MODE', mode);
      vi.stubEnv('PLATFORM_AUTH_MODE', 'legacy');
      verify.mockResolvedValue(principal());
      lookup.mockResolvedValueOnce({ ...user(), lifecycleType: 'class_managed', classEnrollments: [{ removedAt: null, legacyReviewRequired: false, normalizedUsername: 'alice', class: { deletedAt: null, expiresAt: new Date('2099-01-01T00:00:00Z'), cloudWorkspaceId: 'workspace-alice', cloudWorkspace: { archivedAt: null, isReadOnly: false, accountUid: 'synthetic' } } }] }).mockResolvedValueOnce(user());
      expect(await authenticateRequest(request)).toBeNull();
      expect(await authenticateRequest(request)).toMatchObject({ extra: { userId: 'alice', role: 'user' } });
    }

    verify.mockResolvedValue({ ...principal(), authorizedParty: null });
    expect(await authenticateRequest(request)).toBeNull();

    verify.mockResolvedValue({ ...principal(), scopes: ['openid', 'images:read', 'settings:write'] });
    lookup.mockResolvedValue(user());
    expect(await authenticateRequest(request)).toMatchObject({ scopes: ['images:read'], extra: { businessScopeRestricted: true } });

    verify.mockResolvedValue({ ...principal(), scopes: ['openid', 'unknown-scope'] });
    lookup.mockResolvedValue(user('alice', 'admin'));
    expect(await authenticateRequest(request)).toMatchObject({ scopes: [], extra: { businessScopeRestricted: true } });

    for (const authorization of ['Bearer header.payload.signature trailing', 'Bearer', 'Basic header.payload.signature']) {
      expect(await authenticateRequest({ headers: { authorization } } as never)).toBeNull();
    }
  });
});

describe('MCP current platform authorization (Keycloak unified mode)', () => {
  const inbound = { headers: { authorization: 'Bearer header.payload.signature' } } as never;

  beforeEach(() => {
    vi.stubEnv('PLATFORM_AUTH_MODE', 'keycloak');
    vi.stubEnv('OIDC_UNIFIED_CLIENT_SECRET', 'synthetic-service-secret');
    vi.stubEnv('OIDC_TOKEN_ENDPOINT', 'https://identity.invalid/token');
    vi.stubEnv('PLATFORM_API_BASE_URL', 'https://api.invalid');
    vi.stubEnv('OIDC_MCP_DELEGATION_KEY', 'synthetic-delegation-key-with-32-characters');
    verify.mockResolvedValue({ issuer: 'https://identity.invalid', subject: 'subject', authorizedParty: 'cyber-range', audience: ['cyber-range-mcp'], scopes: ['openid', 'mcp-access', 'templates:read'] });
  });

  it.each([undefined, [], ['teaching']])('rejects a missing or revoked range module: %s', async modules => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ active: true, sub: 'subject' })).mockResolvedValueOnce(Response.json({ id: 'user', role: 'user', rbacMode: 'enforce', modules }));
    expect(await authenticateRequest(inbound)).toBeNull();
  });

  it('rechecks platform session on every call, rejects tombstoned identities & admits teachers with platform.mcp.use while rejecting learners', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ active: true, sub: 'subject' }))
      .mockResolvedValueOnce(Response.json({ id: 'user', role: 'user', rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'fixed-a' }))
      .mockResolvedValueOnce(Response.json({ active: true, sub: 'subject' }))
      .mockResolvedValueOnce(Response.json({ message: 'account_deleted' }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ active: true, sub: 'subject' }))
      .mockResolvedValueOnce(Response.json({ id: 'teacher-1', role: 'user', rbacMode: 'enforce', modules: ['workbench', 'teaching'], cloudWorkspaceId: 'fixed-a', permissionGrants: [{ scopeType: 'workspace', scopeId: 'fixed-a', permissions: ['module.workbench.access', 'module.teaching.access', 'platform.mcp.use', 'teaching.class.read'] }] }))
      .mockResolvedValueOnce(Response.json({ active: true, sub: 'subject' }))
      .mockResolvedValueOnce(Response.json({ id: 'learner-1', role: 'user', rbacMode: 'enforce', modules: ['assessment'], cloudWorkspaceId: 'fixed-a', permissionGrants: [{ scopeType: 'platform', scopeId: '', permissions: ['module.assessment.access', 'learning.task.participate'] }] }));

    expect((await authenticateRequest(inbound))?.scopes).toEqual(['templates:read']);
    expect(await authenticateRequest(inbound)).toBeNull();
    const teacher = await authenticateRequest(inbound);
    expect(teacher?.extra?.platformPermissions).toEqual(expect.arrayContaining(['teaching.class.read', 'platform.mcp.use']));
    expect(await authenticateRequest(inbound)).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(8);
  });
});
