import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const { verify } = vi.hoisted(() => ({ verify: vi.fn() }));
vi.mock('@aliyun-cyber-range/database/generated/client', () => ({ PrismaClient: class {} }));
vi.mock('../src/oidc-jwt-verifier', () => ({ OidcJwtVerifier: class { verifyAccessToken = verify; } }));
vi.mock('../src/oauth-broker', () => ({ unwrapBrokerAccess: async () => null }));
import { authenticateRequest } from '../src/auth';
const inbound = { headers: { authorization: 'Bearer header.payload.signature' } } as never;

beforeEach(() => {
  vi.stubEnv('PLATFORM_AUTH_MODE', 'keycloak');
  vi.stubEnv('OIDC_UNIFIED_CLIENT_SECRET', 'synthetic-service-secret');
  vi.stubEnv('OIDC_TOKEN_ENDPOINT', 'https://identity.invalid/token');
  vi.stubEnv('PLATFORM_API_BASE_URL', 'https://api.invalid');
  vi.stubEnv('OIDC_MCP_DELEGATION_KEY', 'synthetic-delegation-key-with-32-characters');
  verify.mockResolvedValue({ issuer: 'https://identity.invalid', subject: 'subject', authorizedParty: 'cyber-range',
    audience: ['cyber-range-mcp'], scopes: ['openid', 'mcp-access', 'templates:read'] });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('MCP current platform authorization', () => {
  it.each([undefined, [], ['teaching']])('rejects a missing or revoked range module: %s', async modules => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ active: true, sub: 'subject' }))
      .mockResolvedValueOnce(Response.json({ id: 'user', role: 'user', rbacMode: 'enforce', modules }));
    expect(await authenticateRequest(inbound)).toBeNull();
  });
  it('rechecks the platform session on every call and preserves the delegated scope limit', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ active: true, sub: 'subject' }))
      .mockResolvedValueOnce(Response.json({ id: 'user', role: 'user', rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'fixed-a' }))
      .mockResolvedValueOnce(Response.json({ active: true, sub: 'subject' }))
      .mockResolvedValueOnce(Response.json({ id: 'user', role: 'user', rbacMode: 'enforce', modules: [] }));
    expect((await authenticateRequest(inbound))?.scopes).toEqual(['templates:read']);
    expect(await authenticateRequest(inbound)).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(4);
  });
  it('rejects the next request after the platform tombstones the identity even if directory introspection is still active', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ active: true, sub: 'subject' }))
      .mockResolvedValueOnce(Response.json({ id: 'user', role: 'user', rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'fixed-a' }))
      .mockResolvedValueOnce(Response.json({ active: true, sub: 'subject' }))
      .mockResolvedValueOnce(Response.json({ message: 'account_deleted' }, { status: 401 }));
    expect(await authenticateRequest(inbound)).not.toBeNull();
    expect(await authenticateRequest(inbound)).toBeNull();
    expect(fetch.mock.calls.filter(call => String(call[0]).endsWith('/admin/session'))).toHaveLength(2);
  });

  it('admits a teacher with platform.mcp.use and forwards platformPermissions while rejecting learners', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ active: true, sub: 'subject' }))
      .mockResolvedValueOnce(Response.json({
        id: 'teacher-1',
        role: 'user',
        rbacMode: 'enforce',
        modules: ['workbench', 'teaching'],
        cloudWorkspaceId: 'fixed-a',
        permissionGrants: [{
          scopeType: 'workspace',
          scopeId: 'fixed-a',
          permissions: ['module.workbench.access', 'module.teaching.access', 'platform.mcp.use', 'teaching.class.read'],
        }],
      }))
      .mockResolvedValueOnce(Response.json({ active: true, sub: 'subject' }))
      .mockResolvedValueOnce(Response.json({
        id: 'learner-1',
        role: 'user',
        rbacMode: 'enforce',
        modules: ['assessment'],
        cloudWorkspaceId: 'fixed-a',
        permissionGrants: [{
          scopeType: 'platform',
          scopeId: '',
          permissions: ['module.assessment.access', 'learning.task.participate'],
        }],
      }));

    const teacherAuth = await authenticateRequest(inbound);
    expect(teacherAuth).not.toBeNull();
    expect(teacherAuth?.extra?.platformPermissions).toContain('teaching.class.read');
    expect(teacherAuth?.extra?.platformPermissions).toContain('platform.mcp.use');

    const learnerAuth = await authenticateRequest(inbound);
    expect(learnerAuth).toBeNull();
  });

});
