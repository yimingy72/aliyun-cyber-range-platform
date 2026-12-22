import type { AdminSessionPayload } from './admin-types';
import { PLATFORM_THEME_KEY, readExplicitPlatformTheme } from './platform-theme';
import { isKeycloakAuthMode, resolveRuntimeOidcClientId } from './runtime-config';

export const ADMIN_OIDC_STATE_STORAGE_KEY = 'aliyun-cyber-range-admin-oidc-state';
export const ADMIN_OIDC_CODE_VERIFIER_STORAGE_KEY = 'aliyun-cyber-range-admin-oidc-code-verifier';
export const ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY = 'aliyun-cyber-range-admin-oidc-pending-login';

export type AdminOidcAuthorizeInput = {
  issuer: string;
  clientId: string;
  redirectUri: string;
  action?: 'UPDATE_PASSWORD';
};

export type AdminOidcPendingLogin = {
  state: string;
  codeVerifier: string;
} & ({ kind: 'staff' | 'browser'; returnTo?: string } | { kind: 'learner'; learnerContextId: string });

export type AdminOidcTokenResponse = {
  access_token?: string;
  id_token?: string;
  refresh_token?: string;
};

export async function buildAdminOidcAuthorizeUrl(input: AdminOidcAuthorizeInput) {
  const state = createRandomString();
  const codeVerifier = createRandomString();
  const codeChallenge = await createCodeChallenge(codeVerifier);
  const url = new URL(`${trimTrailingSlash(input.issuer)}/protocol/openid-connect/auth`);

  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', isKeycloakAuthMode() ? 'openid web-access' : 'openid');
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  try {
    const explicitTheme = readExplicitPlatformTheme(window.localStorage.getItem(PLATFORM_THEME_KEY));
    if (explicitTheme) {
      url.searchParams.set('platform_theme', explicitTheme);
    }
  } catch {}
  if (input.action) url.searchParams.set('kc_action', input.action);

  return {
    url: url.toString(),
    state,
    codeVerifier,
    codeChallenge,
    kind: 'staff' as const,
  };
}

export function writePendingAdminOidcLogin(pendingLogin: AdminOidcPendingLogin) {
  if (typeof window === 'undefined') {
    return;
  }

  clearPendingAdminOidcLogin();
  window.sessionStorage.setItem(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY, JSON.stringify({
    kind: pendingLogin.kind, state: pendingLogin.state, codeVerifier: pendingLogin.codeVerifier,
    ...(pendingLogin.kind === 'learner' ? { learnerContextId: pendingLogin.learnerContextId } : { returnTo: pendingLogin.returnTo }),
  }));
}

export function consumePendingAdminOidcLogin(expectedState: string) {
  if (typeof window === 'undefined') {
    return null;
  }

  const stored = window.sessionStorage.getItem(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY);
  let pending: Partial<AdminOidcPendingLogin> | null = null;
  try {
    if (stored) pending = JSON.parse(stored) as Partial<AdminOidcPendingLogin>;
  } catch {}
  // A stale callback must leave another login in the same tab available.
  if (typeof pending?.state === 'string' && pending.state !== expectedState) return null;
  clearPendingAdminOidcLogin();
  if (!pending || pending.state !== expectedState || typeof pending.codeVerifier !== 'string' || !pending.codeVerifier
    || (pending.kind !== 'staff' && pending.kind !== 'browser' && pending.kind !== 'learner')) return null;
  if (pending.kind === 'learner') {
    if (typeof pending.learnerContextId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(pending.learnerContextId)) return null;
    return { kind: 'learner', state: expectedState, codeVerifier: pending.codeVerifier, learnerContextId: pending.learnerContextId } as const;
  }
  if ('learnerContextId' in pending) return null;
  return { kind: pending.kind, state: expectedState, codeVerifier: pending.codeVerifier,
    ...('returnTo' in pending && typeof pending.returnTo === 'string' ? { returnTo: pending.returnTo } : {}) } as const;
}

export function clearPendingAdminOidcLogin() {
  if (typeof window === 'undefined') {
    return;
  }

  window.sessionStorage.removeItem(ADMIN_OIDC_STATE_STORAGE_KEY);
  window.sessionStorage.removeItem(ADMIN_OIDC_CODE_VERIFIER_STORAGE_KEY);
  window.sessionStorage.removeItem(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY);
}

export function buildAdminOidcLogoutUrl(input: {
  issuer: string;
  clientId: string;
  postLogoutRedirectUri: string;
  idTokenHint?: string | null;
}) {
  const url = new URL(`${trimTrailingSlash(input.issuer)}/protocol/openid-connect/logout`);

  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('post_logout_redirect_uri', input.postLogoutRedirectUri);

  const idTokenHint = normalizeText(input.idTokenHint);
  if (idTokenHint) {
    url.searchParams.set('id_token_hint', idTokenHint);
  }

  return url.toString();
}

export async function exchangeAdminOidcCode(input: {
  issuer: string;
  clientId: string;
  redirectUri: string;
  code: string;
} & AdminOidcPendingLogin) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: input.clientId,
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.codeVerifier,
    state: input.state,
    login_kind: input.kind,
  });
  if (input.kind === 'learner') body.set('learner_context', input.learnerContextId);
  const response = await fetch(input.kind === 'learner' ? '/auth/oidc/token' : adminTokenEndpoint(input.issuer), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });
  return response.ok
    ? { ok: true as const, tokens: await response.json() as AdminOidcTokenResponse }
    : { ok: false as const, status: response.status };
}

export async function refreshAdminOidcToken(input: {
  issuer: string;
  clientId: string;
  refreshToken: string;
}) {
  const response = await fetch(adminTokenEndpoint(input.issuer), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: input.clientId,
      refresh_token: input.refreshToken,
    }),
  });

  if (!response.ok) {
    return null;
  }

  return (await response.json()) as AdminOidcTokenResponse;
}

function adminTokenEndpoint(issuer: string) {
  return isKeycloakAuthMode()
    ? '/auth/oidc/token' : `${trimTrailingSlash(issuer)}/protocol/openid-connect/token`;
}

export function parseAdminOidcSessionPayload(tokenResponse: AdminOidcTokenResponse): AdminSessionPayload | null {
  const accessToken = normalizeText(tokenResponse.access_token);
  const idToken = normalizeText(tokenResponse.id_token);
  const refreshToken = normalizeText(tokenResponse.refresh_token);

  if (!accessToken) {
    return null;
  }

  const payload = decodeJwtPayload(accessToken);
  const subject = normalizeText(payload?.sub);
  const username = normalizeText(payload?.preferred_username) ?? normalizeText(payload?.email) ?? subject;
  const keycloakMode = isKeycloakAuthMode();
  const clientRoles = payload?.resource_access?.[resolveRuntimeOidcClientId()]?.roles;
  const configuredRoles = keycloakMode ? clientRoles : payload?.realm_access?.roles;
  const roles = Array.isArray(configuredRoles) ? configuredRoles : [];
  // The API verifies identity and decides business access; the token may have no legacy client roles.
  const role = roles.includes('admin') ? 'admin' : roles.includes('user')
    || keycloakMode ? 'user' : null;

  if (!subject || !username || !role) {
    return null;
  }

  return {
    token: accessToken,
    ...(idToken ? { idToken } : {}),
    ...(refreshToken ? { refreshToken } : {}),
    profile: {
      id: subject,
      username,
      role,
    },
  };
}

export function readAdminOidcTokenExpiresAt(token: string) {
  const payload = decodeJwtPayload(token) as { exp?: number } | null;
  return typeof payload?.exp === 'number' ? payload.exp * 1000 : null;
}

function decodeJwtPayload(token: string) {
  const [, encodedPayload] = token.split('.');

  if (!encodedPayload) {
    return null;
  }

  try {
    return JSON.parse(decodeBase64UrlToUtf8(encodedPayload)) as {
      sub?: string;
      preferred_username?: string;
      email?: string;
      realm_access?: { roles?: string[] };
      resource_access?: Record<string, { roles?: string[] }>;
    };
  } catch {
    return null;
  }
}

function normalizeText(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

async function createCodeChallenge(codeVerifier: string) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier));
  return encodeBase64Url(new Uint8Array(digest));
}

function createRandomString() {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes);
}

function trimTrailingSlash(value: string) {
  return value.endsWith('/') ? value.slice(0, -1) : value;
}

function encodeBase64Url(bytes: Uint8Array) {
  let value = '';

  for (const byte of bytes) {
    value += String.fromCharCode(byte);
  }

  return btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function decodeBase64UrlToUtf8(value: string) {
  const normalizedValue = value.replace(/-/g, '+').replace(/_/g, '/');
  const paddingLength = (4 - (normalizedValue.length % 4)) % 4;
  const paddedValue = normalizedValue + '='.repeat(paddingLength);
  const binary = atob(paddedValue);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));

  return new TextDecoder().decode(bytes);
}
