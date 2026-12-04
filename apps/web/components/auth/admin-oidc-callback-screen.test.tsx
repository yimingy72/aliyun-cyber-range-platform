import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const replace = vi.fn();
const fetchMock = vi.fn();
const searchParamsState = {
  value: new URLSearchParams('code=oidc-code&state=oidc-state'),
};
const storage = new Map<string, string>();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
  useSearchParams: () => searchParamsState.value,
}));

vi.stubGlobal('fetch', fetchMock);

Object.defineProperty(window, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
  },
});

Object.defineProperty(window, 'sessionStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
  },
});

Object.defineProperty(window, 'location', {
  configurable: true,
  value: {
    origin: 'http://localhost:3000',
  },
});

import { ADMIN_SESSION_STORAGE_KEY } from '../../lib/admin-auth-storage';
import {
  ADMIN_OIDC_CODE_VERIFIER_STORAGE_KEY,
  ADMIN_OIDC_STATE_STORAGE_KEY,
  ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY,
  writePendingAdminOidcLogin,
} from '../../lib/admin-oidc';
import { AdminOidcCallbackScreen } from './admin-oidc-callback-screen';

const callbackScreen = <AdminOidcCallbackScreen oidcIssuer="http://localhost:8080/realms/cyber-range" oidcClientId="platform-web" />;
const accessTokenFor = (username: string) =>
  `header.${Buffer.from(JSON.stringify({ sub: username, preferred_username: username, realm_access: { roles: ['user'] } })).toString('base64url')}.signature`;
const tokenResponseFor = (username: string) => Response.json({ access_token: accessTokenFor(username) });
const profileResponseFor = (username: string) => Response.json({ id: username, username, role: 'user' });

describe('AdminOidcCallbackScreen', () => {
  beforeEach(() => {
    replace.mockReset();
    fetchMock.mockReset();
    storage.clear();
    searchParamsState.value = new URLSearchParams('code=oidc-code&state=oidc-state');
    vi.stubEnv('NEXT_PUBLIC_PLATFORM_AUTH_MODE', 'legacy');
    writePendingAdminOidcLogin({ kind: 'staff', state: 'oidc-state', codeVerifier: 'oidc-code-verifier' });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('exchanges the code, stores the session, and redirects to /admin/scenarios', async () => {
    const accessToken = [
      Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url'),
      Buffer.from(
        JSON.stringify({
          sub: 'alice-subject',
          preferred_username: 'alice',
          realm_access: { roles: ['user'] },
        }),
      ).toString('base64url'),
      'signature',
    ].join('.');
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ access_token: accessToken }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id: 'alice-subject', username: 'alice', role: 'user' }), { status: 200 }));

    render(<AdminOidcCallbackScreen oidcIssuer="http://localhost:8080/realms/cyber-range" oidcClientId="platform-web" />);

    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith('/admin/scenarios');
    });

    expect(screen.queryByText('正在完成登录...')).toBeNull();
    expect(JSON.parse(window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY) ?? 'null')).toEqual({
      token: accessToken,
      sessionGeneration: 0,
      profile: {
        id: 'alice-subject',
        username: 'alice',
        role: 'user',
      },
    });
  });

  it('accepts a new learner with no old Keycloak role and restores its scoped session', async () => {
    vi.stubEnv('NEXT_PUBLIC_PLATFORM_AUTH_MODE', 'keycloak');
    writePendingAdminOidcLogin({ kind: 'learner', state: 'oidc-state', codeVerifier: 'oidc-code-verifier', learnerContextId: 'c'.repeat(43) });
    const accessToken = `header.${Buffer.from(JSON.stringify({ sub: 'new-subject', preferred_username: 'new-learner' })).toString('base64url')}.signature`;
    const profile = { id: 'business-user', username: 'new-learner', role: 'user', rbacMode: 'enforce', modules: [],
      workspaceOptional: true, permissions: ['account.self.read'], permissionGrants: [{ scopeType: 'platform', scopeId: '', permissions: ['account.self.read'] }] };
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: accessToken }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(profile), { status: 200 }));
    render(<AdminOidcCallbackScreen oidcIssuer="http://localhost:8080/realms/cyber-range" oidcClientId="cyber-range" />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/admin/account'));
    expect(fetchMock.mock.calls[0][0]).toBe('/auth/oidc/token');
    expect(fetchMock.mock.calls[0][1].body.get('login_kind')).toBe('learner');
    expect(fetchMock.mock.calls[0][1].body.get('learner_context')).toBe('c'.repeat(43));
    expect(fetchMock.mock.calls[0][1].body.get('state')).toBe('oidc-state');
    expect(window.sessionStorage.getItem(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY)).toBeNull();
    expect(JSON.parse(window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY)!).profile).toEqual(profile);
    vi.unstubAllEnvs();
  });

  it('exchanges a matched code exactly once during StrictMode effect replay', async () => {
    fetchMock.mockResolvedValueOnce(tokenResponseFor('alice')).mockResolvedValueOnce(profileResponseFor('alice'));
    render(<StrictMode>{callbackScreen}</StrictMode>);
    await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith('/admin/scenarios'));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1].body.get('code')).toBe('oidc-code');
    expect(storage.has(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY)).toBe(false);
    expect(JSON.parse(storage.get(ADMIN_SESSION_STORAGE_KEY)!).profile.id).toBe('alice');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('hands the state-bound destination to the workspace landing after a unified login', async () => {
    vi.stubEnv('NEXT_PUBLIC_PLATFORM_AUTH_MODE', 'keycloak');
    const returnTo = '/admin/teaching/content?view=mine-papers&search=100';
    writePendingAdminOidcLogin({ kind: 'browser', state: 'oidc-state', codeVerifier: 'oidc-code-verifier', returnTo });
    const accessToken = `header.${Buffer.from(JSON.stringify({ sub: 'staff', preferred_username: 'staff' })).toString('base64url')}.signature`;
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: accessToken }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'staff', username: 'staff', role: 'user' }), { status: 200 }));
    render(<AdminOidcCallbackScreen oidcIssuer="http://localhost:8080/realms/cyber-range" oidcClientId="cyber-range" />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith(`/admin?${new URLSearchParams({ returnTo })}`));
    expect(fetchMock.mock.calls[0][1].body.get('returnTo')).toBeNull();
    expect(window.sessionStorage.getItem(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY)).toBeNull();
  });

  it('offers a fresh login when a callback has already been consumed', async () => {
    storage.delete(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY);

    render(callbackScreen);

    expect((await screen.findByRole('alert')).textContent).toBe('此登录请求已失效，请在当前标签页重新登录。');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: '重新登录' }).getAttribute('href')).toBe('/admin/login');
  });

  it.each(['', 'code=oidc-code', 'code=old-code&state=old-state', 'error=access_denied&state=old-state'])(
    'keeps the current pending login when the callback does not match it (%s)', async query => {
      searchParamsState.value = new URLSearchParams(query);
      const pending = storage.get(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY);
      render(callbackScreen);
      expect((await screen.findByRole('alert')).textContent).toBe('此登录请求已失效，请在当前标签页重新登录。');
      expect(screen.getByRole('link', { name: '重新登录' }).getAttribute('href')).toBe('/admin/login');
      expect(storage.get(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY)).toBe(pending);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    { state: 'oidc-state', codeVerifier: 'verifier' },
    { kind: 'learner', state: 'oidc-state', codeVerifier: 'verifier' },
    { kind: 'staff', state: 'oidc-state', codeVerifier: 'verifier', learnerContextId: 'c'.repeat(43) },
  ])('rejects missing or inconsistent pending metadata %# without falling back to staff', async pending => {
    storage.set(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY, JSON.stringify(pending));
    storage.set(ADMIN_OIDC_STATE_STORAGE_KEY, 'legacy-state');
    storage.set(ADMIN_OIDC_CODE_VERIFIER_STORAGE_KEY, 'legacy-verifier');
    render(<AdminOidcCallbackScreen oidcIssuer="http://localhost:8080/realms/cyber-range" oidcClientId="cyber-range" />);
    expect((await screen.findByRole('alert')).textContent).toBe('此登录请求已失效，请在当前标签页重新登录。');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY)).toBeNull();
    expect(window.sessionStorage.getItem(ADMIN_OIDC_STATE_STORAGE_KEY)).toBeNull();
    expect(window.sessionStorage.getItem(ADMIN_OIDC_CODE_VERIFIER_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY)).toBeNull();
  });

  it('does not store a session when the server rejects the selected learner identity', async () => {
    vi.stubEnv('NEXT_PUBLIC_PLATFORM_AUTH_MODE', 'keycloak');
    writePendingAdminOidcLogin({ kind: 'learner', state: 'oidc-state', codeVerifier: 'oidc-code-verifier', learnerContextId: 'c'.repeat(43) });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'login_required' }), { status: 401 }));
    render(<AdminOidcCallbackScreen oidcIssuer="http://localhost:8080/realms/cyber-range" oidcClientId="cyber-range" />);
    expect((await screen.findByRole('alert')).textContent).toBe('登录请求被拒绝，请重新登录。');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(replace).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY)).toBeNull();
    expect(window.sessionStorage.getItem(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY)).toBeNull();
  });

  it.each(['network', 'invalid-json', '503'])('offers login recovery when token exchange fails with %s', async failure => {
    if (failure === 'network') fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    else if (failure === 'invalid-json') fetchMock.mockResolvedValueOnce(new Response('invalid-json', { status: 200 }));
    else fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));

    render(callbackScreen);

    expect((await screen.findByRole('alert')).textContent).toBe('登录服务暂不可用，请稍后重新登录。');
    expect(screen.getByRole('link', { name: '重新登录' }).getAttribute('href')).toBe('/admin/login');
    expect(window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY)).toBeNull();
    expect(replace).not.toHaveBeenCalled();
  });

  it.each([
    ['/admin/teaching/content?view=mine-papers', '/admin/login?returnTo=%2Fadmin%2Fteaching%2Fcontent%3Fview%3Dmine-papers'],
    ['https://example.test/', '/admin/login'],
  ])('offers a fresh login with a safe destination after authentication is denied (%s)', async (returnTo, retryHref) => {
    searchParamsState.value = new URLSearchParams('error=access_denied&state=oidc-state');
    writePendingAdminOidcLogin({ kind: 'browser', state: 'oidc-state', codeVerifier: 'oidc-code-verifier', returnTo });
    render(callbackScreen);

    expect((await screen.findByRole('alert')).textContent).toBe('登录请求被拒绝，请重新登录。');
    expect(screen.getByRole('link', { name: '重新登录' }).getAttribute('href')).toBe(retryHref);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY)).toBeNull();
  });

  it('reports an identity service outage without displaying the provider details', async () => {
    searchParamsState.value = new URLSearchParams('error=temporarily_unavailable&state=oidc-state&error_description=private+reason');
    render(callbackScreen);
    expect((await screen.findByRole('alert')).textContent).toBe('登录服务暂不可用，请稍后重新登录。');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(storage.has(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY)).toBe(false);
  });

  it.each([
    [403, '登录请求被拒绝，请重新登录。'],
    [503, '登录服务暂不可用，请稍后重新登录。'],
  ])('preserves the safe login destination when the authenticated profile responds with %s', async (status, message) => {
    const returnTo = '/admin/teaching/content?view=mine-papers';
    writePendingAdminOidcLogin({ kind: 'browser', state: 'oidc-state', codeVerifier: 'oidc-code-verifier', returnTo });
    fetchMock.mockResolvedValueOnce(tokenResponseFor('alice')).mockResolvedValueOnce(Response.json({ message: 'private reason' }, { status }));
    render(callbackScreen);
    expect((await screen.findByRole('alert')).textContent).toBe(message);
    expect(screen.getByRole('link', { name: '重新登录' }).getAttribute('href')).toBe(`/admin/login?${new URLSearchParams({ returnTo })}`);
    expect(storage.has(ADMIN_SESSION_STORAGE_KEY)).toBe(false);
    expect(replace).not.toHaveBeenCalled();
  });

  it('reports when the browser cannot read the pending login', async () => {
    vi.spyOn(window.sessionStorage, 'getItem').mockImplementation(() => { throw new DOMException('Storage unavailable'); });
    render(callbackScreen);
    expect((await screen.findByRole('alert')).textContent).toBe('无法读取登录状态，请允许此网站使用浏览器存储后重新登录。');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it.each(['blocked storage', 'invalid session'])('reports when the verified session cannot be stored (%s)', async failure => {
    if (failure === 'blocked storage') {
      vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => { throw new DOMException('Storage unavailable'); });
    }
    fetchMock.mockResolvedValueOnce(tokenResponseFor('alice'))
      .mockResolvedValueOnce(failure === 'invalid session' ? Response.json({}) : profileResponseFor('alice'));
    render(callbackScreen);
    expect((await screen.findByRole('alert')).textContent).toBe('无法保存登录状态，请重新登录。');
    expect(storage.has(ADMIN_SESSION_STORAGE_KEY)).toBe(false);
    expect(replace).not.toHaveBeenCalled();
  });

  it('does not restore a cancelled login when its token response arrives late', async () => {
    let resolveResponse!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>(resolve => { resolveResponse = resolve; }));
    const view = render(<AdminOidcCallbackScreen oidcIssuer="http://localhost:8080/realms/cyber-range" oidcClientId="platform-web" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    view.unmount();
    await act(async () => resolveResponse(tokenResponseFor('old-user')));
    expect(storage.has(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY)).toBe(false);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY)).toBeNull();
    expect(replace).not.toHaveBeenCalled();
  });

  it('does not let an older callback overwrite a newer identity on the same screen', async () => {
    let resolveProfile!: (response: Response) => void;
    fetchMock.mockResolvedValueOnce(tokenResponseFor('old-user'))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { resolveProfile = resolve; }))
      .mockResolvedValueOnce(tokenResponseFor('new-user'))
      .mockResolvedValueOnce(profileResponseFor('new-user'));
    const view = render(callbackScreen);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    writePendingAdminOidcLogin({ kind: 'staff', state: 'new-state', codeVerifier: 'new-verifier' });
    searchParamsState.value = new URLSearchParams('code=new-code&state=new-state');
    view.rerender(<AdminOidcCallbackScreen oidcIssuer="http://localhost:8080/realms/cyber-range" oidcClientId="platform-web" />);
    await waitFor(() => expect(replace).toHaveBeenCalledOnce());
    await act(async () => resolveProfile(profileResponseFor('old-user')));

    expect(JSON.parse(storage.get(ADMIN_SESSION_STORAGE_KEY)!).profile.id).toBe('new-user');
    expect(replace).toHaveBeenCalledOnce();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('offers a fresh login if a newer request starts before this callback finishes', async () => {
    let resolveProfile!: (response: Response) => void;
    writePendingAdminOidcLogin({ kind: 'staff', state: 'oidc-state', codeVerifier: 'oidc-code-verifier',
      returnTo: '/admin/teaching/content?view=mine-papers' });
    fetchMock.mockResolvedValueOnce(tokenResponseFor('old-user'))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { resolveProfile = resolve; }));
    render(callbackScreen);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    writePendingAdminOidcLogin({ kind: 'staff', state: 'new-state', codeVerifier: 'new-verifier' });
    await act(async () => resolveProfile(profileResponseFor('old-user')));

    expect((await screen.findByRole('alert')).textContent).toBe('此登录请求已失效，请在当前标签页重新登录。');
    expect(screen.getByRole('link', { name: '重新登录' }).getAttribute('href')).toBe('/admin/login');
    expect(JSON.parse(storage.get(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY)!).state).toBe('new-state');
    expect(storage.has(ADMIN_SESSION_STORAGE_KEY)).toBe(false);
    expect(replace).not.toHaveBeenCalled();
  });
});
