import { cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAdminSession } from '@/components/admin/use-admin-session';
import { ADMIN_SESSION_STORAGE_KEY, writeAdminSession } from '@/lib/admin-auth-storage';

const replace = vi.fn();
const navigate = vi.fn();
const storage = new Map<string, string>();
const sessionStorageState = new Map<string, string>();
const LEGACY_ADMIN_TOKEN_STORAGE_KEY = 'aliyun-cyber-range-admin-token';
const ADMIN_PROFILE = {
  id: 'admin',
  username: 'admin',
  role: 'admin' as const,
};
const ORIGINAL_NEXT_PUBLIC_OIDC_ISSUER = process.env.NEXT_PUBLIC_OIDC_ISSUER;
const ORIGINAL_NEXT_PUBLIC_OIDC_CLIENT_ID = process.env.NEXT_PUBLIC_OIDC_CLIENT_ID;

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    replace,
  }),
}));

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
    getItem: (key: string) => sessionStorageState.get(key) ?? null,
    setItem: (key: string, value: string) => {
      sessionStorageState.set(key, value);
    },
    removeItem: (key: string) => {
      sessionStorageState.delete(key);
    },
  },
});

Object.defineProperty(window, 'location', {
  configurable: true,
  value: {
    origin: 'http://localhost:3000',
    replace: navigate,
  },
});

import AdminLoginPage from './page';

describe('AdminLoginPage', () => {
  beforeEach(() => {
    replace.mockReset();
    navigate.mockReset();
    storage.clear();
    sessionStorageState.clear();
    process.env.NEXT_PUBLIC_OIDC_ISSUER = 'http://localhost:8080/realms/cyber-range';
    process.env.NEXT_PUBLIC_OIDC_CLIENT_ID = 'platform-web';
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    if (typeof ORIGINAL_NEXT_PUBLIC_OIDC_ISSUER === 'string') {
      process.env.NEXT_PUBLIC_OIDC_ISSUER = ORIGINAL_NEXT_PUBLIC_OIDC_ISSUER;
    } else {
      delete process.env.NEXT_PUBLIC_OIDC_ISSUER;
    }
    if (typeof ORIGINAL_NEXT_PUBLIC_OIDC_CLIENT_ID === 'string') {
      process.env.NEXT_PUBLIC_OIDC_CLIENT_ID = ORIGINAL_NEXT_PUBLIC_OIDC_CLIENT_ID;
    } else {
      delete process.env.NEXT_PUBLIC_OIDC_CLIENT_ID;
    }
  });

  it('redirects to the Keycloak authorization endpoint with PKCE as soon as the page loads', async () => {
    vi.stubEnv('NEXT_PUBLIC_PLATFORM_AUTH_MODE', 'legacy');
    render(<AdminLoginPage />);
    expect(screen.getByRole('status').textContent).toContain('正在连接登录服务');
    expect(screen.getByRole('status').getAttribute('aria-busy')).toBe('true');
    await waitFor(() => {
      expect(navigate).toHaveBeenCalledTimes(1);
    });

    const authorizeUrl = new URL(String(navigate.mock.calls[0][0]));
    expect(authorizeUrl.origin + authorizeUrl.pathname).toBe(
      'http://localhost:8080/realms/cyber-range/protocol/openid-connect/auth',
    );
    expect(authorizeUrl.searchParams.get('client_id')).toBe('platform-web');
    expect(authorizeUrl.searchParams.get('response_type')).toBe('code');
    expect(authorizeUrl.searchParams.get('scope')).toBe('openid');
    expect(authorizeUrl.searchParams.get('redirect_uri')).toBe('http://localhost:3000/admin/callback');
    expect(authorizeUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorizeUrl.searchParams.get('state')).toBeTruthy();
    expect(authorizeUrl.searchParams.get('code_challenge')).toBeTruthy();
    expect(JSON.parse(window.sessionStorage.getItem('aliyun-cyber-range-admin-oidc-pending-login')!)).toMatchObject({
      kind: 'staff', state: authorizeUrl.searchParams.get('state'), codeVerifier: expect.any(String),
    });
  });

  it('leaves the username and password form to Keycloak', async () => {
    render(<AdminLoginPage />);

    await waitFor(() => expect(navigate).toHaveBeenCalledOnce());
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('starts the unified browser flow with a fresh Keycloak login and the saved theme', async () => {
    vi.stubEnv('NEXT_PUBLIC_PLATFORM_AUTH_MODE', 'keycloak');
    const returnTo = '/admin/teaching/content?view=mine-papers&search=100';
    vi.stubGlobal('location', { ...window.location, search: `?${new URLSearchParams({ returnTo })}` });
    window.localStorage.setItem('range-platform-theme', 'data-dense');
    render(<AdminLoginPage />);
    await waitFor(() => expect(navigate).toHaveBeenCalledOnce());
    const url = new URL(navigate.mock.calls[0][0]);
    expect(url.searchParams.get('scope')).toBe('openid web-access');
    expect(url.searchParams.get('prompt')).toBe('login');
    expect(url.searchParams.get('platform_theme')).toBe('data-dense');
    expect(url.searchParams.has('returnTo')).toBe(false);
    expect(JSON.parse(window.sessionStorage.getItem('aliyun-cyber-range-admin-oidc-pending-login')!)).toMatchObject({
      kind: 'browser', state: url.searchParams.get('state'), returnTo,
    });
  });

  it.each([
    ['original', '/admin/teaching/questions?view=mine-questions', true],
    ['unrelated', '/admin/teaching/questions?view=mine-questions', false],
    ['original', 'https://elsewhere.invalid', false],
  ])('renews an expired login while validating its original destination (%s, %s)', async (marker, returnTo, keep) => {
    vi.stubEnv('NEXT_PUBLIC_PLATFORM_AUTH_MODE', 'keycloak');
    vi.stubGlobal('location', { ...window.location, search: '', hash: `#restart=${marker}` });
    const key = 'aliyun-cyber-range-admin-oidc-pending-login';
    window.sessionStorage.setItem(key, JSON.stringify({ kind: 'browser', state: 'original', codeVerifier: 'old', returnTo }));
    render(<AdminLoginPage />);
    await waitFor(() => expect(navigate).toHaveBeenCalledOnce());
    const next = JSON.parse(window.sessionStorage.getItem(key)!);
    expect(next.returnTo).toBe(keep ? returnTo : undefined);
    expect(next.state).not.toBe('original');
    expect(next.codeVerifier).not.toBe('old');
    expect(new URL(navigate.mock.calls[0][0]).searchParams.get('state')).toBe(next.state);
  });

  it('normalizes shared admin sessions before persisting them', async () => {
    const { result } = renderHook(() => useAdminSession());

    await waitFor(() => {
      expect(result.current.isReady).toBe(true);
    });

    (result.current.login as unknown as (payload: { token: string; profile: typeof ADMIN_PROFILE }) => unknown)({
      token: '  normalized-admin-token  ',
      profile: ADMIN_PROFILE,
    });

    await waitFor(() => {
      expect(JSON.parse(window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY) ?? 'null')).toEqual({
        token: 'normalized-admin-token',
        sessionGeneration: 0,
        profile: ADMIN_PROFILE,
      });
    });
  });

  it('clears blank session tokens when shared admin storage rejects them', async () => {
    const { result } = renderHook(() => useAdminSession());

    await waitFor(() => {
      expect(result.current.isReady).toBe(true);
    });

    window.localStorage.setItem(
      ADMIN_SESSION_STORAGE_KEY,
      JSON.stringify({
        token: 'existing-admin-token',
        profile: ADMIN_PROFILE,
      }),
    );

    (result.current.login as unknown as (payload: { token: string; profile: typeof ADMIN_PROFILE }) => unknown)({
      token: '   ',
      profile: ADMIN_PROFILE,
    });

    await waitFor(() => {
      expect(window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY)).toBeNull();
    });
  });

  it('clears blank persisted session tokens when restoring the admin session', async () => {
    window.localStorage.setItem(
      ADMIN_SESSION_STORAGE_KEY,
      JSON.stringify({
        token: '   ',
        profile: ADMIN_PROFILE,
      }),
    );

    const { result } = renderHook(() => useAdminSession());

    await waitFor(() => {
      expect(result.current.isReady).toBe(true);
    });

    expect(result.current.token).toBeNull();
    expect(result.current.profile).toBeNull();
    expect(window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY)).toBeNull();
  });

  it('clears persisted sessions when the stored profile is missing', async () => {
    window.localStorage.setItem(
      ADMIN_SESSION_STORAGE_KEY,
      JSON.stringify({
        token: 'persisted-admin-token',
      }),
    );

    const { result } = renderHook(() => useAdminSession());

    await waitFor(() => {
      expect(result.current.isReady).toBe(true);
    });

    expect(result.current.token).toBeNull();
    expect(result.current.profile).toBeNull();
    expect(window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY)).toBeNull();
  });

  it('uses controlled migration for legacy token-only storage by clearing it and keeping the user logged out', async () => {
    window.localStorage.setItem(LEGACY_ADMIN_TOKEN_STORAGE_KEY, ' legacy-admin-token ');

    const { result } = renderHook(() => useAdminSession());

    await waitFor(() => {
      expect(result.current.isReady).toBe(true);
    });

    expect(result.current.token).toBeNull();
    expect(result.current.profile).toBeNull();
    expect(window.localStorage.getItem(LEGACY_ADMIN_TOKEN_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY)).toBeNull();
  });

  it('restores the persisted admin session once the admin session is ready', async () => {
    window.localStorage.setItem(
      ADMIN_SESSION_STORAGE_KEY,
      JSON.stringify({
        token: 'persisted-admin-token',
        profile: ADMIN_PROFILE,
      }),
    );

    const { result } = renderHook(() => useAdminSession());

    await waitFor(() => {
      expect(result.current.isReady).toBe(true);
    });

    expect(result.current.token).toBe('persisted-admin-token');
    expect(result.current.profile).toEqual(ADMIN_PROFILE);
    expect(result.current.isAdmin).toBe(true);
  });

  it('keeps login and logout callbacks stable across rerenders', async () => {
    const { result, rerender } = renderHook(() => useAdminSession());

    await waitFor(() => {
      expect(result.current.isReady).toBe(true);
    });

    const firstLogin = result.current.login;
    const firstLogout = result.current.logout;

    rerender();

    expect(result.current.login).toBe(firstLogin);
    expect(result.current.logout).toBe(firstLogout);
  });
});
