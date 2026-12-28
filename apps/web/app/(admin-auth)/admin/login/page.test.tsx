import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const replace = vi.fn();
const navigate = vi.fn();
const storage = new Map<string, string>();
const sessionStorageState = new Map<string, string>();
const ORIGINAL_OIDC_ISSUER = process.env.NEXT_PUBLIC_OIDC_ISSUER;
const ORIGINAL_OIDC_CLIENT_ID = process.env.NEXT_PUBLIC_OIDC_CLIENT_ID;

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }));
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
    getItem: (k: string) => sessionStorageState.get(k) ?? null,
    setItem: (k: string, v: string) => { sessionStorageState.set(k, v); },
    removeItem: (k: string) => { sessionStorageState.delete(k); },
  },
});
Object.defineProperty(window, 'location', {
  configurable: true,
  value: { origin: 'http://localhost:3000', replace: navigate },
});

import AdminLoginPage from './page';

describe('AdminLoginPage PKCE & Keycloak theme redirect', () => {
  beforeEach(() => {
    replace.mockReset(); navigate.mockReset(); storage.clear(); sessionStorageState.clear();
    process.env.NEXT_PUBLIC_OIDC_ISSUER = 'http://localhost:8080/realms/cyber-range';
    process.env.NEXT_PUBLIC_OIDC_CLIENT_ID = 'platform-web';
  });

  afterEach(() => {
    cleanup(); vi.clearAllMocks(); vi.unstubAllEnvs();
    if (typeof ORIGINAL_OIDC_ISSUER === 'string') process.env.NEXT_PUBLIC_OIDC_ISSUER = ORIGINAL_OIDC_ISSUER;
    else delete process.env.NEXT_PUBLIC_OIDC_ISSUER;
    if (typeof ORIGINAL_OIDC_CLIENT_ID === 'string') process.env.NEXT_PUBLIC_OIDC_CLIENT_ID = ORIGINAL_OIDC_CLIENT_ID;
    else delete process.env.NEXT_PUBLIC_OIDC_CLIENT_ID;
  });

  it('redirects immediately to Keycloak OIDC with S256 PKCE and no local password form', async () => {
    vi.stubEnv('NEXT_PUBLIC_PLATFORM_AUTH_MODE', 'legacy');
    render(<AdminLoginPage />);
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1));
    const url = new URL(String(navigate.mock.calls[0]![0]));
    expect(url.origin + url.pathname).toBe('http://localhost:8080/realms/cyber-range/protocol/openid-connect/auth');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:3000/admin/callback');
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('passes saved platform_theme and validates returnTo on fresh & restarted Keycloak logins', async () => {
    vi.stubEnv('NEXT_PUBLIC_PLATFORM_AUTH_MODE', 'keycloak');
    const returnTo = '/admin/teaching/content?view=mine-papers&search=100';
    vi.stubGlobal('location', { ...window.location, search: `?${new URLSearchParams({ returnTo })}`, hash: '' });
    window.localStorage.setItem('range-platform-theme', 'data-dense');
    render(<AdminLoginPage />);
    await waitFor(() => expect(navigate).toHaveBeenCalledOnce());
    const url = new URL(navigate.mock.calls[0]![0]);
    expect(url.searchParams.get('scope')).toBe('openid web-access');
    expect(url.searchParams.get('prompt')).toBe('login');
    expect(url.searchParams.get('platform_theme')).toBe('data-dense');
    expect(JSON.parse(window.sessionStorage.getItem('aliyun-cyber-range-admin-oidc-pending-login')!)).toMatchObject({
      kind: 'browser', state: url.searchParams.get('state'), returnTo,
    });
    cleanup();

    navigate.mockReset();
    vi.stubGlobal('location', { ...window.location, search: '', hash: '#restart=original' });
    window.sessionStorage.setItem('aliyun-cyber-range-admin-oidc-pending-login', JSON.stringify({
      kind: 'browser', state: 'original', codeVerifier: 'old', returnTo: 'https://elsewhere.invalid',
    }));
    render(<AdminLoginPage />);
    await waitFor(() => expect(navigate).toHaveBeenCalledOnce());
    const next = JSON.parse(window.sessionStorage.getItem('aliyun-cyber-range-admin-oidc-pending-login')!);
    expect(next.returnTo).toBeUndefined();
    expect(next.state).not.toBe('original');
  });
});
