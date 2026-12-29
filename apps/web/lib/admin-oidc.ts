import type { AdminSessionPayload } from './admin-types';
import { PLATFORM_THEME_KEY, readExplicitPlatformTheme } from './platform-theme';
import { isKeycloakAuthMode, resolveRuntimeOidcClientId } from './runtime-config';

export const ADMIN_OIDC_STATE_STORAGE_KEY = 'aliyun-cyber-range-admin-oidc-state';
export const ADMIN_OIDC_CODE_VERIFIER_STORAGE_KEY = 'aliyun-cyber-range-admin-oidc-code-verifier';
export const ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY = 'aliyun-cyber-range-admin-oidc-pending-login';

export type AdminOidcAuthorizeInput = { issuer: string; clientId: string; redirectUri: string; action?: 'UPDATE_PASSWORD' };
export type AdminOidcPendingLogin = { state: string; codeVerifier: string }
  & ({ kind: 'staff' | 'browser'; returnTo?: string } | { kind: 'learner'; learnerContextId: string });
export type AdminOidcTokenResponse = { access_token?: string; id_token?: string; refresh_token?: string };

const trimTrailingSlash = (value: string) => (value.endsWith('/') ? value.slice(0, -1) : value);
const normalizeText = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
const adminTokenEndpoint = (issuer: string) =>
  isKeycloakAuthMode() ? '/auth/oidc/token' : `${trimTrailingSlash(issuer)}/protocol/openid-connect/token`;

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
    if (explicitTheme) url.searchParams.set('platform_theme', explicitTheme);
  } catch {}
  if (input.action) url.searchParams.set('kc_action', input.action);
  return { url: url.toString(), state, codeVerifier, codeChallenge, kind: 'staff' as const };
}

export function writePendingAdminOidcLogin(pendingLogin: AdminOidcPendingLogin) {
  if (typeof window === 'undefined') return;
  clearPendingAdminOidcLogin();
  window.sessionStorage.setItem(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY, JSON.stringify({
    kind: pendingLogin.kind, state: pendingLogin.state, codeVerifier: pendingLogin.codeVerifier,
    ...(pendingLogin.kind === 'learner' ? { learnerContextId: pendingLogin.learnerContextId } : { returnTo: pendingLogin.returnTo }),
  }));
}

export function consumePendingAdminOidcLogin(expectedState: string) {
  if (typeof window === 'undefined') return null;
  const stored = window.sessionStorage.getItem(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY);
  let pending: Partial<AdminOidcPendingLogin> | null = null;
  try { if (stored) pending = JSON.parse(stored) as Partial<AdminOidcPendingLogin>; } catch {}
  if (typeof pending?.state === 'string' && pending.state !== expectedState) return null;
  clearPendingAdminOidcLogin();
  if (!pending || pending.state !== expectedState || typeof pending.codeVerifier !== 'string' || !pending.codeVerifier
    || (pending.kind !== 'staff' && pending.kind !== 'browser' && pending.kind !== 'learner')) return null;
  if (pending.kind === 'learner') {
    if (typeof pending.learnerContextId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(pending.learnerContextId)) return null;
    return { kind: 'learner', state: expectedState, codeVerifier: pending.codeVerifier, learnerContextId: pending.learnerContextId } as const;
  }
  if ('learnerContextId' in pending) return null;
  return {
    kind: pending.kind, state: expectedState, codeVerifier: pending.codeVerifier,
    ...('returnTo' in pending && typeof pending.returnTo === 'string' ? { returnTo: pending.returnTo } : {}),
  } as const;
}

export function clearPendingAdminOidcLogin() {
  if (typeof window === 'undefined') return;
  window.sessionStorage.removeItem(ADMIN_OIDC_STATE_STORAGE_KEY);
  window.sessionStorage.removeItem(ADMIN_OIDC_CODE_VERIFIER_STORAGE_KEY);
  window.sessionStorage.removeItem(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY);
}

export function buildAdminOidcLogoutUrl(input: { issuer: string; clientId: string; postLogoutRedirectUri: string; idTokenHint?: string | null }) {
  const url = new URL(`${trimTrailingSlash(input.issuer)}/protocol/openid-connect/logout`);
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('post_logout_redirect_uri', input.postLogoutRedirectUri);
  const idTokenHint = normalizeText(input.idTokenHint);
  if (idTokenHint) url.searchParams.set('id_token_hint', idTokenHint);
  return url.toString();
}

const postTokenForm = (endpoint: string, body: URLSearchParams) =>
  fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });

export async function exchangeAdminOidcCode(input: { issuer: string; clientId: string; redirectUri: string; code: string } & AdminOidcPendingLogin) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code', client_id: input.clientId, code: input.code,
    redirect_uri: input.redirectUri, code_verifier: input.codeVerifier, state: input.state, login_kind: input.kind,
  });
  if (input.kind === 'learner') body.set('learner_context', input.learnerContextId);
  const response = await postTokenForm(input.kind === 'learner' ? '/auth/oidc/token' : adminTokenEndpoint(input.issuer), body);
  return response.ok
    ? { ok: true as const, tokens: (await response.json()) as AdminOidcTokenResponse }
    : { ok: false as const, status: response.status };
}

export async function refreshAdminOidcToken(input: { issuer: string; clientId: string; refreshToken: string }) {
  const response = await postTokenForm(adminTokenEndpoint(input.issuer), new URLSearchParams({
    grant_type: 'refresh_token', client_id: input.clientId, refresh_token: input.refreshToken,
  }));
  return response.ok ? ((await response.json()) as AdminOidcTokenResponse) : null;
}

export function parseAdminOidcSessionPayload(tokenResponse: AdminOidcTokenResponse): AdminSessionPayload | null {
  const accessToken = normalizeText(tokenResponse.access_token);
  const idToken = normalizeText(tokenResponse.id_token);
  const refreshToken = normalizeText(tokenResponse.refresh_token);
  if (!accessToken) return null;

  const payload = decodeJwtPayload(accessToken);
  const subject = normalizeText(payload?.sub);
  const username = normalizeText(payload?.preferred_username) ?? normalizeText(payload?.email) ?? subject;
  const keycloakMode = isKeycloakAuthMode();
  const configuredRoles = keycloakMode ? payload?.resource_access?.[resolveRuntimeOidcClientId()]?.roles : payload?.realm_access?.roles;
  const roles = Array.isArray(configuredRoles) ? configuredRoles : [];
  const role = roles.includes('admin') ? 'admin' : roles.includes('user') || keycloakMode ? 'user' : null;
  if (!subject || !username || !role) return null;

  return { token: accessToken, ...(idToken ? { idToken } : {}), ...(refreshToken ? { refreshToken } : {}), profile: { id: subject, username, role } };
}

export function readAdminOidcTokenExpiresAt(token: string) {
  const payload = decodeJwtPayload(token) as { exp?: number } | null;
  return typeof payload?.exp === 'number' ? payload.exp * 1000 : null;
}

function decodeJwtPayload(token: string) {
  const [, encodedPayload] = token.split('.');
  if (!encodedPayload) return null;
  try {
    return JSON.parse(decodeBase64UrlToUtf8(encodedPayload)) as {
      sub?: string; preferred_username?: string; email?: string;
      realm_access?: { roles?: string[] }; resource_access?: Record<string, { roles?: string[] }>;
    };
  } catch { return null; }
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const rotr32 = (value: number, bits: number) => (value >>> bits) | (value << (32 - bits));

function sha256Fallback(message: Uint8Array): Uint8Array {
  const bitLength = message.length * 8;
  const paddedLength = Math.ceil((message.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(message);
  padded[message.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);

  const hash = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = hash;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const temp1 = (h + s1 + ((e & f) ^ (~e & g)) + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const temp2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0; d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    [a, b, c, d, e, f, g, h].forEach((val, i) => { hash[i] = (hash[i] + val) >>> 0; });
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  hash.forEach((val, i) => outView.setUint32(i * 4, val, false));
  return out;
}

export async function createCodeChallenge(codeVerifier: string) {
  const bytes = new TextEncoder().encode(codeVerifier);
  if (typeof globalThis.crypto?.subtle?.digest === 'function') {
    return encodeBase64Url(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes)));
  }
  return encodeBase64Url(sha256Fallback(bytes));
}

function createRandomString() {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes);
}

function encodeBase64Url(bytes: Uint8Array) {
  let value = '';
  for (const byte of bytes) value += String.fromCharCode(byte);
  return btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function decodeBase64UrlToUtf8(value: string) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normalized + '='.repeat((4 - (normalized.length % 4)) % 4));
  return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
}
