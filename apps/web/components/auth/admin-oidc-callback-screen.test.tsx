import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const replace = vi.fn();
const fetchMock = vi.fn();
const searchParamsState = { value: new URLSearchParams('code=oidc-code&state=oidc-state') };
const storage = new Map<string, string>();

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }), useSearchParams: () => searchParamsState.value }));
vi.stubGlobal('fetch', fetchMock);
const memStorage = { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => { storage.set(k, v); }, removeItem: (k: string) => { storage.delete(k); } };
Object.defineProperty(window, 'localStorage', { configurable: true, value: memStorage });
Object.defineProperty(window, 'sessionStorage', { configurable: true, value: memStorage });
Object.defineProperty(window, 'location', { configurable: true, value: { origin: 'http://localhost:3000' } });

import { ADMIN_SESSION_STORAGE_KEY } from '../../lib/admin-auth-storage';
import { ADMIN_OIDC_CODE_VERIFIER_STORAGE_KEY, ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY, ADMIN_OIDC_STATE_STORAGE_KEY, writePendingAdminOidcLogin } from '../../lib/admin-oidc';
import { AdminOidcCallbackScreen } from './admin-oidc-callback-screen';

const callbackScreen = <AdminOidcCallbackScreen oidcIssuer="http://localhost:8080/realms/cyber-range" oidcClientId="platform-web" />;
const accessTokenFor = (u: string) => `header.${Buffer.from(JSON.stringify({ sub: u, preferred_username: u, realm_access: { roles: ['user'] } })).toString('base64url')}.signature`;
const tokenResponseFor = (u: string) => Response.json({ access_token: accessTokenFor(u) });
const profileResponseFor = (u: string) => Response.json({ id: u, username: u, role: 'user' });

describe('AdminOidcCallbackScreen', () => {
  beforeEach(() => {
    replace.mockReset(); fetchMock.mockReset(); storage.clear();
    searchParamsState.value = new URLSearchParams('code=oidc-code&state=oidc-state');
    vi.stubEnv('NEXT_PUBLIC_PLATFORM_AUTH_MODE', 'legacy');
    writePendingAdminOidcLogin({ kind: 'staff', state: 'oidc-state', codeVerifier: 'oidc-code-verifier' });
  });
  afterEach(() => { cleanup(); vi.clearAllMocks(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it('exchanges code once under StrictMode, stores verified session, and supports learner & state-bound returnTo', async () => {
    fetchMock.mockResolvedValueOnce(tokenResponseFor('alice')).mockResolvedValueOnce(profileResponseFor('alice'));
    render(<StrictMode>{callbackScreen}</StrictMode>);
    await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith('/admin/scenarios'));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(storage.get(ADMIN_SESSION_STORAGE_KEY)!).profile.id).toBe('alice');
    expect(storage.has(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY)).toBe(false);
    cleanup();

    vi.stubEnv('NEXT_PUBLIC_PLATFORM_AUTH_MODE', 'keycloak');
    const returnTo = '/admin/teaching/papers?view=mine-papers&search=100';
    writePendingAdminOidcLogin({ kind: 'browser', state: 'oidc-state', codeVerifier: 'oidc-code-verifier', returnTo });
    fetchMock.mockResolvedValueOnce(tokenResponseFor('staff')).mockResolvedValueOnce(profileResponseFor('staff'));
    render(<AdminOidcCallbackScreen oidcIssuer="http://localhost:8080/realms/cyber-range" oidcClientId="cyber-range" />);
    await waitFor(() => expect(replace).toHaveBeenLastCalledWith(`/admin?${new URLSearchParams({ returnTo })}`));
    cleanup();

    writePendingAdminOidcLogin({ kind: 'learner', state: 'oidc-state', codeVerifier: 'oidc-code-verifier', learnerContextId: 'c'.repeat(43) });
    const learnerProfile = { id: 'business-user', username: 'new-learner', role: 'user', rbacMode: 'enforce', modules: [], workspaceOptional: true, permissions: ['account.self.read'], permissionGrants: [{ scopeType: 'platform', scopeId: '', permissions: ['account.self.read'] }] };
    fetchMock.mockResolvedValueOnce(tokenResponseFor('new-learner')).mockResolvedValueOnce(Response.json(learnerProfile));
    render(<AdminOidcCallbackScreen oidcIssuer="http://localhost:8080/realms/cyber-range" oidcClientId="cyber-range" />);
    await waitFor(() => expect(replace).toHaveBeenLastCalledWith('/admin/account'));
    expect(fetchMock.mock.calls.at(-2)![1].body.get('learner_context')).toBe('c'.repeat(43));
  });

  it.each(['', 'code=oidc-code', 'code=old-code&state=old-state', 'error=access_denied&state=old-state'])('rejects mismatched callback (%s) without clearing pending login', async query => {
    searchParamsState.value = new URLSearchParams(query);
    const pending = storage.get(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY);
    render(callbackScreen);
    expect((await screen.findByRole('alert')).textContent).toBe('此登录请求已失效，请在当前标签页重新登录。');
    expect(storage.get(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY)).toBe(pending);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { state: 'oidc-state', codeVerifier: 'verifier' },
    { kind: 'learner', state: 'oidc-state', codeVerifier: 'verifier' },
    { kind: 'staff', state: 'oidc-state', codeVerifier: 'verifier', learnerContextId: 'c'.repeat(43) },
  ])('clears inconsistent pending metadata %# without falling back to staff', async pending => {
    storage.set(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY, JSON.stringify(pending));
    storage.set(ADMIN_OIDC_STATE_STORAGE_KEY, 'legacy-state');
    storage.set(ADMIN_OIDC_CODE_VERIFIER_STORAGE_KEY, 'legacy-verifier');
    render(<AdminOidcCallbackScreen oidcIssuer="http://localhost:8080/realms/cyber-range" oidcClientId="cyber-range" />);
    expect((await screen.findByRole('alert')).textContent).toBe('此登录请求已失效，请在当前标签页重新登录。');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(storage.has(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY)).toBe(false);
    expect(storage.has(ADMIN_OIDC_STATE_STORAGE_KEY)).toBe(false);
  });

  it.each([
    ['/admin/teaching/papers?view=mine-papers', '/admin/login?returnTo=%2Fadmin%2Fteaching%2Fpapers%3Fview%3Dmine-papers'],
    ['https://example.test/', '/admin/login'],
  ])('preserves only safe retry returnTo on access_denied (%s) and sanitizes outages', async (returnTo, retryHref) => {
    searchParamsState.value = new URLSearchParams('error=access_denied&state=oidc-state');
    writePendingAdminOidcLogin({ kind: 'browser', state: 'oidc-state', codeVerifier: 'oidc-code-verifier', returnTo });
    render(callbackScreen);
    expect((await screen.findByRole('alert')).textContent).toBe('登录请求被拒绝，请重新登录。');
    expect(screen.getByRole('link', { name: '重新登录' }).getAttribute('href')).toBe(retryHref);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [403, '登录请求被拒绝，请重新登录。'],
    [503, '登录服务暂不可用，请稍后重新登录。'],
  ])('preserves safe returnTo when profile endpoint returns %s', async (status, message) => {
    const returnTo = '/admin/teaching/papers?view=mine-papers';
    writePendingAdminOidcLogin({ kind: 'browser', state: 'oidc-state', codeVerifier: 'oidc-code-verifier', returnTo });
    fetchMock.mockResolvedValueOnce(tokenResponseFor('alice')).mockResolvedValueOnce(Response.json({ message: 'private' }, { status }));
    render(callbackScreen);
    expect((await screen.findByRole('alert')).textContent).toBe(message);
    expect(screen.getByRole('link', { name: '重新登录' }).getAttribute('href')).toBe(`/admin/login?${new URLSearchParams({ returnTo })}`);
    expect(storage.has(ADMIN_SESSION_STORAGE_KEY)).toBe(false);
  });

  it('handles storage failures, unmounted late responses, and stale callback race conditions', async () => {
    vi.spyOn(window.localStorage, 'setItem').mockImplementationOnce(() => { throw new DOMException('Storage unavailable'); });
    fetchMock.mockResolvedValueOnce(tokenResponseFor('alice')).mockResolvedValueOnce(profileResponseFor('alice'));
    render(callbackScreen);
    expect((await screen.findByRole('alert')).textContent).toBe('无法保存登录状态，请重新登录。');
    cleanup();

    let resolveProfile!: (r: Response) => void;
    fetchMock.mockResolvedValueOnce(tokenResponseFor('old-user'))
      .mockImplementationOnce(() => new Promise<Response>(r => { resolveProfile = r; }))
      .mockResolvedValueOnce(tokenResponseFor('new-user'))
      .mockResolvedValueOnce(profileResponseFor('new-user'));
    writePendingAdminOidcLogin({ kind: 'staff', state: 'oidc-state', codeVerifier: 'oidc-code-verifier' });
    const view = render(callbackScreen);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    writePendingAdminOidcLogin({ kind: 'staff', state: 'new-state', codeVerifier: 'new-verifier' });
    searchParamsState.value = new URLSearchParams('code=new-code&state=new-state');
    view.rerender(<AdminOidcCallbackScreen oidcIssuer="http://localhost:8080/realms/cyber-range" oidcClientId="platform-web" />);
    await waitFor(() => expect(replace).toHaveBeenCalledOnce());
    await act(async () => resolveProfile(profileResponseFor('old-user')));
    expect(JSON.parse(storage.get(ADMIN_SESSION_STORAGE_KEY)!).profile.id).toBe('new-user');
  });
});
