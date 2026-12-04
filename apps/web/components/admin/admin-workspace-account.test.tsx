import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminProfile } from '@/lib/admin-types';
import { clearAdminSession, writeAdminSession } from '@/lib/admin-auth-storage';

const mocks = vi.hoisted(() => ({ pathname: '/admin/account', replace: vi.fn(), fetch: vi.fn() }));
const router = { replace: mocks.replace };
vi.mock('next/navigation', () => ({ usePathname: () => mocks.pathname, useRouter: () => router, useSearchParams: () => new URLSearchParams() }));
import { AdminWorkspaceShell } from './admin-workspace-shell';
import { PersonalAccountScreen } from './personal-account-screen';

const member: AdminProfile = { id: 'member', username: 'member', role: 'user', isPlatformManager: false,
  cloudWorkspaceId: 'fixed-a', rbacMode: 'enforce', modules: ['range'], workspaceOptional: false,
  permissions: ['account.self.read'], permissionGrants: [{ scopeType: 'workspace', scopeId: 'fixed-a', permissions: ['module.range.access'] }] };
const jwt = (expiresInSeconds = 3600) => `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify({
  sub: member.id, exp: Math.floor(Date.now() / 1000) + expiresInSeconds,
})).toString('base64url')}.fixture`;

beforeEach(() => {
  vi.clearAllMocks(); window.localStorage.clear(); window.sessionStorage.clear(); clearAdminSession();
  mocks.pathname = '/admin/account';
  vi.stubEnv('NEXT_PUBLIC_PLATFORM_AUTH_MODE', 'keycloak');
  mocks.fetch.mockImplementation(async (url: string) => {
    if (url.endsWith('/admin/session')) return new Response(JSON.stringify(member), { status: 200 });
    if (url.endsWith('/admin/cloud-workspaces/current')) return new Response(JSON.stringify({ message: 'metadata temporarily unavailable' }), { status: 503 });
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal('fetch', mocks.fetch);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); clearAdminSession(); });

describe('authenticated account access during workspace metadata failures', () => {
  it('renders the real personal account screen when a verified profile is followed by current 503', async () => {
    writeAdminSession({ token: jwt(), profile: member });
    render(<AdminWorkspaceShell><PersonalAccountScreen /></AdminWorkspaceShell>);
    await waitFor(() => expect(mocks.fetch.mock.calls.some(([url]) => url.endsWith('/admin/cloud-workspaces/current'))).toBe(true));
    expect(await screen.findByRole('heading', { name: '个人账号' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '修改密码' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('账号配置加载失败，请重试或联系管理员。')).toBeNull();
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it('continues blocking business pages after the same current 503', async () => {
    mocks.pathname = '/admin/scenarios'; writeAdminSession({ token: jwt(), profile: member });
    render(<AdminWorkspaceShell><div>business content</div></AdminWorkspaceShell>);
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '账号配置加载失败，请重试或联系管理员。重试加载');
    expect(screen.queryByText('business content')).toBeNull();
    expect(screen.getByRole('button', { name: '重试加载' })).toBeTruthy();
  });

  it('still requires an authenticated session for the personal account route', async () => {
    render(<AdminWorkspaceShell><PersonalAccountScreen /></AdminWorkspaceShell>);
    await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith('/admin/login?returnTo=%2Fadmin%2Faccount'));
    expect(screen.queryByRole('heading', { name: '个人账号' })).toBeNull();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('still waits for initial token renewal before rendering the personal account screen', async () => {
    mocks.fetch.mockReturnValue(new Promise<Response>(() => undefined));
    writeAdminSession({ token: jwt(30), refreshToken: 'refresh-fixture', profile: member });
    render(<AdminWorkspaceShell><PersonalAccountScreen /></AdminWorkspaceShell>);
    expect(await screen.findByLabelText('正在续期管理会话')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '个人账号' })).toBeNull();
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    expect(mocks.fetch.mock.calls[0][0]).toBe('/auth/oidc/token');
  });
});
