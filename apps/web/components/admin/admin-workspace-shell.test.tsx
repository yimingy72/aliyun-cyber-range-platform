import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminSessionPayload, CloudWorkspaceView } from '../../lib/admin-types';

const { assignMock, replaceMock, pushMock, pathnameState, sessionOverrideState, cloudWorkspaceState } = vi.hoisted(() => ({
  assignMock: vi.fn(), replaceMock: vi.fn(), pushMock: vi.fn(),
  pathnameState: { value: '/admin/scenarios' },
  sessionOverrideState: { value: null as { token: string | null; idToken: string | null; refreshToken: string | null; profile: AdminSessionPayload['profile'] | null; isAdmin: boolean; isReady: boolean; login: (s: AdminSessionPayload) => void; logout: () => void } | null },
  cloudWorkspaceState: { value: null as { profile: AdminSessionPayload['profile'] | null; workspace: CloudWorkspaceView | null; isReady: boolean; isSwitching: boolean; error: string | null; retry: () => void; resetSelection: () => void } | null },
}));

const storage = new Map<string, string>();
const oidcStorage = new Map<string, string>();
const fetchMock = vi.fn();

function createJwt(options?: { exp?: number; sub?: string; username?: string; role?: 'admin' | 'user' }) {
  return [
    Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url'),
    Buffer.from(JSON.stringify({
      exp: options?.exp ?? Math.floor(Date.now() / 1000) + 3600,
      sub: options?.sub ?? 'admin',
      preferred_username: options?.username ?? 'admin',
      realm_access: { roles: [options?.role ?? 'admin'] },
    })).toString('base64url'),
    'signature',
  ].join('.');
}

Object.defineProperty(window, 'localStorage', {
  configurable: true,
  value: {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v); },
    removeItem: (k: string) => { storage.delete(k); },
  },
});
Object.defineProperty(window, 'sessionStorage', {
  configurable: true,
  value: {
    getItem: (k: string) => oidcStorage.get(k) ?? null,
    setItem: (k: string, v: string) => { oidcStorage.set(k, v); },
    removeItem: (k: string) => { oidcStorage.delete(k); },
  },
});
Object.defineProperty(window, 'location', { configurable: true, value: { origin: 'http://localhost:3000', assign: assignMock } });
vi.stubGlobal('fetch', fetchMock);
vi.mock('next/navigation', () => ({ usePathname: () => pathnameState.value, useRouter: () => ({ replace: replaceMock, push: pushMock, prefetch: vi.fn() }) }));
vi.mock('./admin-page-cache', () => ({
  preloadAdminScreen: vi.fn(), isDirectAdminEntry: () => false,
  AdminPageCache: ({ children, pathname }: { children: React.ReactNode; pathname: string }) => <div data-route={pathname}>{children}</div>,
}));
vi.mock('./cloud-workspace-provider', () => ({
  CloudWorkspaceProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useCloudWorkspace: () => cloudWorkspaceState.value,
  cloudProviderLabel: (p: string) => (p === 'openstack' ? '私有云' : '阿里云'),
}));
vi.mock('../../lib/admin-api', async () => ({
  ...(await vi.importActual<typeof import('../../lib/admin-api')>('../../lib/admin-api')),
  fetchAuthenticatedAdminProfile: async (_url: string, token: string) => {
    const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());
    return { id: payload.sub, username: payload.preferred_username, role: payload.realm_access.roles.includes('admin') ? 'admin' : 'user' };
  },
}));
vi.mock('./use-admin-session', async importOriginal => {
  const actual = await importOriginal<typeof import('./use-admin-session')>();
  return { ...actual, useAdminSession: () => sessionOverrideState.value ?? actual.useAdminSession() };
});

import { ADMIN_SESSION_STORAGE_KEY, clearAdminSession, writeAdminSession } from '../../lib/admin-auth-storage';
import { AdminApiError, notifyUnauthorized } from '../../lib/api-client';
import { AdminWorkspaceShell } from './admin-workspace-shell';

function createSession(overrides?: Partial<AdminSessionPayload>): AdminSessionPayload {
  return {
    token: overrides?.token ?? createJwt(),
    idToken: overrides?.idToken,
    refreshToken: overrides?.refreshToken,
    profile: { id: 'admin', username: 'admin', role: 'admin', ...overrides?.profile },
  };
}
function openAccountMenu() {
  fireEvent.keyDown(within(screen.getByLabelText('当前登录用户')).getByRole('button'), { key: 'Enter' });
  return within(screen.getByRole('menu'));
}

describe('AdminWorkspaceShell security & session invariants', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_PLATFORM_AUTH_MODE', 'legacy');
    vi.stubEnv('NEXT_PUBLIC_OIDC_ISSUER', 'http://localhost:8080/realms/cyber-range');
    vi.stubEnv('NEXT_PUBLIC_OIDC_CLIENT_ID', 'platform-web');
    assignMock.mockReset(); replaceMock.mockReset(); pushMock.mockReset();
    pathnameState.value = '/admin/scenarios';
    sessionOverrideState.value = null; cloudWorkspaceState.value = null;
    storage.clear(); oidcStorage.clear(); fetchMock.mockReset(); clearAdminSession();
  });
  afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.clearAllMocks(); });

  it('ends Keycloak browser session on explicit logout and redirects unauthenticated users with returnTo', async () => {
    writeAdminSession(createSession({ idToken: 'id-token-hint' }));
    render(<AdminWorkspaceShell><div>workspace content</div></AdminWorkspaceShell>);
    await screen.findByText('workspace content');
    fireEvent.click(openAccountMenu().getByRole('menuitem', { name: '退出登录' }));
    expect(window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY)).toBeNull();
    const logoutUrl = new URL(String(assignMock.mock.calls[0]![0]));
    expect(logoutUrl.pathname).toContain('/protocol/openid-connect/logout');
    expect(logoutUrl.searchParams.get('id_token_hint')).toBe('id-token-hint');
    cleanup();

    pathnameState.value = '/admin/teaching/papers';
    vi.stubGlobal('location', { ...window.location, search: '?view=mine-papers', hash: '' });
    render(<AdminWorkspaceShell><div>workspace content</div></AdminWorkspaceShell>);
    await waitFor(() => expect(replaceMock).toHaveBeenCalledWith('/admin/login?returnTo=%2Fadmin%2Fteaching%2Fpapers%3Fview%3Dmine-papers'));
  });

  it('keeps unsaved workspace state mounted during background token renewal and guards against logout/new-login races', async () => {
    let completeRenewal!: (response: Response) => void;
    fetchMock.mockReturnValue(new Promise<Response>(resolve => { completeRenewal = resolve; }));
    writeAdminSession(createSession({ refreshToken: 'refresh-token-1' }));
    const mount = vi.fn();
    function DraftEditor() {
      const [draft, setDraft] = React.useState('');
      React.useEffect(() => { mount(); }, []);
      return <input aria-label="未保存拓扑" value={draft} onChange={e => setDraft(e.target.value)} />;
    }
    render(<AdminWorkspaceShell><DraftEditor /></AdminWorkspaceShell>);
    fireEvent.change(await screen.findByLabelText('未保存拓扑'), { target: { value: '草稿修改' } });

    act(() => {
      writeAdminSession(createSession({ token: createJwt({ exp: Math.floor(Date.now() / 1000) + 30 }), refreshToken: 'refresh-token-1' }));
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await act(async () => {
      completeRenewal(new Response(JSON.stringify({ access_token: createJwt(), refresh_token: 'refresh-token-2' }), { status: 200 }));
    });
    expect((screen.getByLabelText('未保存拓扑') as HTMLInputElement).value).toBe('草稿修改');
    expect(mount).toHaveBeenCalledOnce();
    cleanup();

    // Failed refresh from older tab must not overwrite a newer login
    fetchMock.mockReset();
    let finishOld!: (response: Response) => void;
    writeAdminSession(createSession({ token: createJwt({ exp: Math.floor(Date.now() / 1000) + 30 }), refreshToken: 'old-refresh' }));
    fetchMock.mockReturnValue(new Promise<Response>(resolve => { finishOld = resolve; }));
    render(<AdminWorkspaceShell><div>workspace content</div></AdminWorkspaceShell>);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    act(() => writeAdminSession(createSession({ refreshToken: 'new-refresh' })));
    await act(async () => { finishOld(new Response(null, { status: 401 })); });
    expect(JSON.parse(window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY) ?? '{}').refreshToken).toBe('new-refresh');
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('does not restore a refreshed session after explicit logout or another tab clearing storage', async () => {
    let resolveRefresh!: (response: Response) => void;
    writeAdminSession(createSession({ token: createJwt({ exp: Math.floor(Date.now() / 1000) + 30 }), refreshToken: 'r1' }));
    fetchMock.mockReturnValue(new Promise<Response>(resolve => { resolveRefresh = resolve; }));
    render(<AdminWorkspaceShell><div>workspace content</div></AdminWorkspaceShell>);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    act(() => { clearAdminSession(); });
    await act(async () => {
      resolveRefresh(new Response(JSON.stringify({ access_token: createJwt(), refresh_token: 'r2' }), { status: 200 }));
    });
    expect(window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY)).toBeNull();
  });

  it('blocks deeper pages without required permission and evicts retained page state when effective modules shrink', () => {
    pathnameState.value = '/admin/scenarios/example';
    const observer: AdminSessionPayload['profile'] = {
      id: 'observer', username: '观察员', role: 'user', rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'space-a',
      permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['module.range.access', 'range.instance.read', 'range.job.read'] }],
    };
    sessionOverrideState.value = { token: 'observer-token', idToken: null, refreshToken: null, profile: observer, isAdmin: false, isReady: true, login: vi.fn(), logout: vi.fn() };
    render(<AdminWorkspaceShell><div>protected topology</div></AdminWorkspaceShell>);
    expect(screen.queryByText('protected topology')).toBeNull();
    expect(screen.getByRole('link', { name: '返回可用页面' }).getAttribute('href')).toBe('/admin/instances');
    cleanup();

    pathnameState.value = '/admin/workbench';
    const staff: AdminSessionPayload['profile'] = {
      id: 'staff', username: 'staff', role: 'user', rbacMode: 'enforce', modules: ['workbench', 'range'], cloudWorkspaceId: 'space-a',
      permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['module.workbench.access', 'module.range.access', 'range.template.read'] }],
    };
    sessionOverrideState.value = { token: 'staff-token', idToken: null, refreshToken: null, profile: staff, isAdmin: false, isReady: true, login: vi.fn(), logout: vi.fn() };
    function Draft() { const [v, setV] = React.useState(''); return <input aria-label="cached draft" value={v} onChange={e => setV(e.target.value)} />; }
    const view = render(<AdminWorkspaceShell><Draft /></AdminWorkspaceShell>);
    fireEvent.change(screen.getByLabelText('cached draft'), { target: { value: 'old draft' } });
    sessionOverrideState.value = { ...sessionOverrideState.value, profile: { ...staff, modules: ['workbench'] } };
    view.rerender(<AdminWorkspaceShell><Draft /></AdminWorkspaceShell>);
    expect(screen.getByLabelText('cached draft')).toHaveProperty('value', '');
  });

  it('logs out on matching global 401 token and ignores stale-token 401 notifications', async () => {
    vi.stubGlobal('location', { origin: 'http://localhost:3000', assign: assignMock, search: '', hash: '' });
    const currentToken = createJwt();
    writeAdminSession(createSession({ token: currentToken }));
    render(<AdminWorkspaceShell><div>workspace content</div></AdminWorkspaceShell>);
    await screen.findByText('workspace content');

    act(() => {
      notifyUnauthorized('stale-token', new AdminApiError(401, 'expired'));
    });
    expect(window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY)).not.toBeNull();
    expect(replaceMock).not.toHaveBeenCalled();

    act(() => {
      notifyUnauthorized(currentToken, new AdminApiError(401, 'expired'));
    });
    expect(window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY)).toBeNull();
    expect(replaceMock).toHaveBeenCalledWith('/admin/login?returnTo=%2Fadmin%2Fscenarios');

    const callsAfterLogout = replaceMock.mock.calls.length;
    act(() => {
      notifyUnauthorized(currentToken, new AdminApiError(401, 'expired'));
    });
    expect(replaceMock).toHaveBeenCalledTimes(callsAfterLogout);
  });
});
