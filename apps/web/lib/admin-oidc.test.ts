import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildAdminOidcAuthorizeUrl,
  buildAdminOidcLogoutUrl,
  ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY,
  ADMIN_OIDC_STATE_STORAGE_KEY,
  ADMIN_OIDC_CODE_VERIFIER_STORAGE_KEY,
  consumePendingAdminOidcLogin,
  createCodeChallenge,
  exchangeAdminOidcCode,
  parseAdminOidcSessionPayload,
  refreshAdminOidcToken,
  writePendingAdminOidcLogin,
} from './admin-oidc';

describe('admin OIDC helpers', () => {
  beforeEach(() => { vi.stubEnv('NEXT_PUBLIC_PLATFORM_AUTH_MODE', 'legacy'); window.sessionStorage.clear(); });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  it.each([['legacy', 'openid'], ['keycloak', 'openid web-access']])('builds a %s authorization url with PKCE values and its expected scope', async (mode, scope) => {
    vi.stubEnv('NEXT_PUBLIC_PLATFORM_AUTH_MODE', mode);
    const authorization = await buildAdminOidcAuthorizeUrl({
      issuer: 'http://localhost:8080/realms/cyber-range',
      clientId: 'platform-web',
      redirectUri: 'http://localhost:3000/admin/callback',
    });

    const url = new URL(authorization.url);
    expect(url.origin + url.pathname).toBe('http://localhost:8080/realms/cyber-range/protocol/openid-connect/auth');
    expect(url.searchParams.get('client_id')).toBe('platform-web');
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:3000/admin/callback');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('scope')).toBe(scope);
    expect(url.searchParams.get('state')).toBe(authorization.state);
    expect(url.searchParams.get('code_challenge')).toBeTruthy();
    expect(authorization.codeVerifier).toBeTruthy();
  });

  it('computes RFC 7636 S256 PKCE code challenge via pure-JS SHA-256 when crypto.subtle is unavailable', async () => {
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const longVerifier = 'a'.repeat(120);
    const nativeLong = await createCodeChallenge(longVerifier);
    const originalCrypto = globalThis.crypto;
    vi.stubGlobal('crypto', { getRandomValues: originalCrypto.getRandomValues.bind(originalCrypto) });
    expect(await createCodeChallenge(verifier)).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
    expect(await createCodeChallenge(longVerifier)).toBe(nativeLong);
  });

  it('atomically consumes a typed learner pending record and clears old storage keys', () => {
    const pending = { kind: 'learner' as const, state: 'state-a', codeVerifier: 'verifier-a', learnerContextId: 'c'.repeat(43) };
    writePendingAdminOidcLogin(pending);
    window.sessionStorage.setItem(ADMIN_OIDC_STATE_STORAGE_KEY, 'old-state');
    window.sessionStorage.setItem(ADMIN_OIDC_CODE_VERIFIER_STORAGE_KEY, 'old-verifier');
    expect(consumePendingAdminOidcLogin('state-a')).toEqual(pending);
    expect(consumePendingAdminOidcLogin('state-a')).toBeNull();
    expect(window.sessionStorage.getItem(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY)).toBeNull();
    expect(window.sessionStorage.getItem(ADMIN_OIDC_STATE_STORAGE_KEY)).toBeNull();
    expect(window.sessionStorage.getItem(ADMIN_OIDC_CODE_VERIFIER_STORAGE_KEY)).toBeNull();
  });

  it('does not restore legacy, malformed, or missing-kind pending records', () => {
    window.sessionStorage.setItem(ADMIN_OIDC_STATE_STORAGE_KEY, 'state-a');
    window.sessionStorage.setItem(ADMIN_OIDC_CODE_VERIFIER_STORAGE_KEY, 'verifier-a');
    expect(consumePendingAdminOidcLogin('state-a')).toBeNull();
    for (const stored of ['invalid-json', 'null', JSON.stringify({ state: 'state-a', codeVerifier: 'verifier-a' }),
      JSON.stringify({ kind: 'learner', state: 'state-a', codeVerifier: 'verifier-a' })]) {
      window.sessionStorage.setItem(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY, stored);
      expect(consumePendingAdminOidcLogin('state-a')).toBeNull();
      expect(window.sessionStorage.getItem(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY)).toBeNull();
    }
  });

  it('removes a stale learner context when a staff login begins', async () => {
    writePendingAdminOidcLogin({ kind: 'learner', state: 'old-state', codeVerifier: 'old-verifier', learnerContextId: 'c'.repeat(43) });
    const staff = await buildAdminOidcAuthorizeUrl({ issuer: 'http://issuer', clientId: 'web', redirectUri: 'http://web/admin/callback' });
    writePendingAdminOidcLogin(staff);
    expect(JSON.parse(window.sessionStorage.getItem(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY)!)).toEqual({ kind: 'staff', state: staff.state, codeVerifier: staff.codeVerifier });
  });

  it('passes typed pending metadata to the server while preserving the existing refresh grant', async () => {
    vi.stubEnv('NEXT_PUBLIC_PLATFORM_AUTH_MODE', 'keycloak');
    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ access_token: 'checked-token' })));
    vi.stubGlobal('fetch', fetchMock);
    const input = { issuer: 'http://issuer', clientId: 'web', redirectUri: 'http://web/admin/callback', code: 'code', state: 'state', codeVerifier: 'verifier' };
    await exchangeAdminOidcCode({ ...input, kind: 'learner', learnerContextId: 'c'.repeat(43) });
    await exchangeAdminOidcCode({ ...input, kind: 'staff' });
    await refreshAdminOidcToken({ issuer: input.issuer, clientId: 'web', refreshToken: 'refresh' });
    expect(fetchMock.mock.calls.map(call => call[0])).toEqual(['/auth/oidc/token', '/auth/oidc/token', '/auth/oidc/token']);
    expect(Object.fromEntries(fetchMock.mock.calls[0][1].body)).toMatchObject({ login_kind: 'learner', state: 'state', learner_context: 'c'.repeat(43) });
    expect(fetchMock.mock.calls[1][1].body.get('login_kind')).toBe('staff');
    expect(fetchMock.mock.calls[1][1].body.has('learner_context')).toBe(false);
    expect(Object.fromEntries(fetchMock.mock.calls[2][1].body)).toEqual({ grant_type: 'refresh_token', client_id: 'web', refresh_token: 'refresh' });
  });

  it('builds a Keycloak logout url that returns to the admin login page', () => {
    const logoutUrl = new URL(
      buildAdminOidcLogoutUrl({
        issuer: 'http://localhost:8080/realms/cyber-range',
        clientId: 'platform-web',
        postLogoutRedirectUri: 'http://localhost:3000/admin/login',
        idTokenHint: 'id-token-hint',
      }),
    );

    expect(logoutUrl.origin + logoutUrl.pathname).toBe(
      'http://localhost:8080/realms/cyber-range/protocol/openid-connect/logout',
    );
    expect(logoutUrl.searchParams.get('client_id')).toBe('platform-web');
    expect(logoutUrl.searchParams.get('post_logout_redirect_uri')).toBe('http://localhost:3000/admin/login');
    expect(logoutUrl.searchParams.get('id_token_hint')).toBe('id-token-hint');
  });

  it('parses an access token into an admin session payload', () => {
    const token = [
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

    expect(parseAdminOidcSessionPayload({ access_token: token, id_token: 'id-token' })).toEqual({
      token,
      idToken: 'id-token',
      profile: {
        id: 'alice-subject',
        username: 'alice',
        role: 'user',
      },
    });
  });
});
