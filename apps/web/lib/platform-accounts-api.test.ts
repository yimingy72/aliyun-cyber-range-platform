import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearAdminSession, writeAdminSession } from './admin-auth-storage';
import { setCloudWorkspaceSelection } from './cloud-workspace-selection';
import { claimIdentityCredential, readPlatformAccountPassword, createPlatformAccount, deletePlatformRole, fetchPlatformAccounts, fetchPlatformRoles, fetchPlatformRolesPage, fetchPlatformRole, fetchRoleDeletionImpact, fetchRoleImpact, reconcileIdentityOperation, retryIdentityOperation, roleScopeTypes, savePlatformRole } from './platform-accounts-api';

const request = vi.fn();
const base = 'https://fixture.invalid';
beforeEach(() => {
  window.localStorage.clear(); clearAdminSession();
  writeAdminSession({ token: 'token', profile: { id: 'admin', username: 'admin', role: 'admin', isPlatformManager: true } });
  setCloudWorkspaceSelection('admin', 'selected-space');
  request.mockReset().mockImplementation(async () => new Response('{}')); vi.stubGlobal('fetch', request);
});
afterEach(() => { vi.unstubAllGlobals(); clearAdminSession(); });

describe('global platform management contract', () => {
  it('sends directory views with server filters and the configured workspace', async () => {
    const signal = new AbortController().signal;
    await fetchPlatformAccounts(base, 'token', { view: 'platform', search: '张 老师', status: 'active', workspaceId: 'selected-space', roleKey: 'teacher', page: 2, pageSize: 20 }, signal);
    const [url, options] = request.mock.calls[0];
    expect(new URL(url).searchParams.get('search')).toBe('张 老师');
    expect(new URL(url).searchParams.get('workspaceId')).toBe('selected-space');
    expect(new URL(url).searchParams.get('view')).toBe('platform');
    expect(new URL(url).searchParams.get('page')).toBe('2');
    expect(options.signal).toBe(signal);
    expect(options.headers['x-cloud-workspace-id']).toBe('selected-space');
  });
  it('deletes a role with its confirmed revision independently of the working space', async () => {
    const signal = new AbortController().signal;
    await deletePlatformRole(base, 'token', 'role/a', 7, signal);
    expect(request.mock.calls[0][0]).toBe(`${base}/admin/authorization/roles/role%2Fa?expectedRevision=7`);
    expect(request.mock.calls[0][1]).toMatchObject({ method: 'DELETE', signal });
    expect(request.mock.calls[0][1].headers['x-cloud-workspace-id']).toBeUndefined();
  });
  it('previews current affected accounts without cache and sends the reviewed token for forced deletion', async () => {
    const signal = new AbortController().signal;
    await fetchRoleDeletionImpact(base, 'token', 'role/a', 2, signal, 'selected-space');
    await deletePlatformRole(base, 'token', 'role/a', 9, signal, { impactToken: 'impact+/=', workspaceId: 'selected-space' });
    expect(request.mock.calls[0][0]).toBe(`${base}/admin/authorization/roles/role%2Fa/deletion-impact?page=2&pageSize=20`);
    expect(request.mock.calls[0][1]).toMatchObject({ cache: 'no-store', signal, headers: { 'x-cloud-workspace-id': 'selected-space' } });
    const forceUrl = new URL(request.mock.calls[1][0]);
    expect(forceUrl.pathname).toBe('/admin/authorization/roles/role%2Fa');
    expect(Object.fromEntries(forceUrl.searchParams)).toEqual({ expectedRevision: '9', force: 'true', impactToken: 'impact+/=' });
    expect(request.mock.calls[1][1]).toMatchObject({ method: 'DELETE', signal, headers: { 'x-cloud-workspace-id': 'selected-space' } });
  });
  it('keeps the unpaged role catalog compatible and reads paged lists and stable details without a space header', async () => {
    const signal = new AbortController().signal;
    await fetchPlatformRoles(base, 'token', signal);
    await fetchPlatformRolesPage(base, 'token', { search: '观察 员', type: 'custom', page: 3, pageSize: 50 }, signal);
    await fetchPlatformRole(base, 'token', 'role/a', signal);
    expect(request.mock.calls[0][0]).toBe(`${base}/admin/authorization/roles`);
    const paged = new URL(request.mock.calls[1][0]);
    expect(Object.fromEntries(paged.searchParams)).toEqual({ search: '观察 员', type: 'custom', page: '3', pageSize: '50' });
    expect(request.mock.calls[2][0]).toBe(`${base}/admin/authorization/roles/role%2Fa`);
    for (const [, options] of request.mock.calls) {
      expect(options.signal).toBe(signal);
      expect(options.headers['x-cloud-workspace-id']).toBeUndefined();
    }
  });
  it('keeps create retries on one operation and treats the result as an operation', async () => {
    const input = { operationId: 'same-operation', username: 'teacher', displayName: '老师', cloudWorkspaceId: 'fixed-a', roles: [{ roleKey: 'teacher', scopeType: 'workspace' as const, scopeId: 'fixed-a', expectedRevision: 4 }] };
    request.mockImplementation(async () => new Response(JSON.stringify({ id: input.operationId, status: 'pending', retryable: true })));
    const operation = await createPlatformAccount(base, 'token', input);
    await createPlatformAccount(base, 'token', input);
    expect(operation.id).toBe('same-operation');
    expect(request.mock.calls.map(call => JSON.parse(call[1].body))).toEqual([input, input]);
    expect(operation).not.toHaveProperty('password');
  });
  it('uses paginated impact and the revision field accepted by role writes', async () => {
    await fetchRoleImpact(base, 'token', 'role/a', 3);
    await savePlatformRole(base, 'token', 'role/a', { name: '观察员', permissions: ['account.self.read'], expectedVersion: 6 });
    expect(request.mock.calls[0][0]).toBe(`${base}/admin/authorization/roles/role%2Fa/impact?page=3&pageSize=20`);
    expect(JSON.parse(request.mock.calls[1][1].body)).toMatchObject({ expectedVersion: 6 });
    expect(JSON.parse(request.mock.calls[1][1].body)).not.toHaveProperty('expectedRevision');
    expect(roleScopeTypes({ availableScopes: [] })).toEqual([]);
  });
  it('retries and reconciles the original persisted operation without creating another identity', async () => {
    await retryIdentityOperation(base, 'token', 'existing/op');
    const input = { expectedUpdatedAt: '2026-11-13T00:00:00.000Z', subject: 'verified-subject', roles: [{ roleKey: 'teacher', scopeType: 'workspace' as const, scopeId: 'fixed-a', expectedRevision: 7 }] };
    await reconcileIdentityOperation(base, 'token', 'existing/op', input);
    expect(request.mock.calls.map(call => call[0])).toEqual([`${base}/admin/identity/operations/existing%2Fop/retry`, `${base}/admin/identity/operations/existing%2Fop/reconcile`]);
    expect(JSON.parse(request.mock.calls[1][1].body)).toEqual(input);
  });
});

it('reads account and operation saved passwords with no browser cache and the configured workspace', async () => {
  const signal = new AbortController().signal;
  await readPlatformAccountPassword(base, 'token', 'user/a', signal);
  await claimIdentityCredential(base, 'token', 'op/a', signal);
  expect(request.mock.calls.map(call => call[0])).toEqual([`${base}/admin/identity/accounts/user%2Fa/password-record`, `${base}/admin/identity/operations/op%2Fa/credential`]);
  for (const [, options] of request.mock.calls) {
    expect(options).toMatchObject({ method: 'POST', cache: 'no-store', signal });
    expect(options.headers['x-cloud-workspace-id']).toBe('selected-space');
  }
});
