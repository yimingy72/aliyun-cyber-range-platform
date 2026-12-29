export type PlatformAuthMode = 'legacy' | 'keycloak';
export type PlatformRuntimePublicConfig = {
  apiBaseUrl: string; oidcIssuer: string; oidcRealm: string; oidcClientId: string; authMode: PlatformAuthMode;
};

declare global {
  interface Window { __PLATFORM_RUNTIME_CONFIG__?: Readonly<Partial<PlatformRuntimePublicConfig>>; }
}

export const DEFAULT_RUNTIME_API_BASE_URL = '/api';
export const DEFAULT_RUNTIME_OIDC_REALM = 'cyber-range';
export const DEFAULT_LEGACY_OIDC_CLIENT_ID = 'platform-web';
export const DEFAULT_KEYCLOAK_OIDC_CLIENT_ID = 'cyber-range';
export const DEFAULT_NODE_FALLBACK_OIDC_ISSUER = 'http://localhost:8080/realms/cyber-range';

type EnvRecord = Record<string, string | undefined>;
const AUTH_MODE_KEYS = ['PLATFORM_AUTH_MODE', 'NEXT_PUBLIC_PLATFORM_AUTH_MODE'] as const;
const REALM_KEYS = ['PLATFORM_OIDC_REALM', 'KEYCLOAK_REALM'] as const;
const API_BASE_KEYS = ['PLATFORM_PUBLIC_API_BASE_URL', 'NEXT_PUBLIC_API_BASE_URL'] as const;
const OIDC_ISSUER_KEYS = ['PLATFORM_PUBLIC_OIDC_ISSUER', 'OIDC_PUBLIC_ISSUER', 'NEXT_PUBLIC_OIDC_ISSUER', 'OIDC_ISSUER'] as const;
const OIDC_CLIENT_KEYS = ['PLATFORM_OIDC_CLIENT_ID', 'OIDC_PUBLIC_CLIENT_ID', 'NEXT_PUBLIC_OIDC_CLIENT_ID'] as const;

function readDynamicEnv(key: string, env?: EnvRecord): string | undefined {
  const source = env ?? (typeof process !== 'undefined' ? (process.env as EnvRecord) : undefined);
  const raw = source?.[key];
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined;
}

const firstDynamicEnv = (keys: readonly string[], env?: EnvRecord) => {
  for (const key of keys) { const val = readDynamicEnv(key, env); if (val !== undefined) return val; }
  return undefined;
};

export function normalizePublicHttpUrl(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\t\s]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) return null;
    return `${parsed.origin}${parsed.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

export function normalizeRuntimeApiBaseUrl(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\t\s]/.test(trimmed)) return null;
  if (trimmed.startsWith('/')) return trimmed.startsWith('//') ? null : trimmed.replace(/\/+$/, '') || '/';
  return normalizePublicHttpUrl(trimmed);
}

export const normalizeOidcRealm = (raw?: string | null) =>
  raw?.trim() && /^[A-Za-z0-9._-]{1,128}$/.test(raw.trim()) ? raw.trim() : DEFAULT_RUNTIME_OIDC_REALM;

export const normalizeAuthMode = (raw?: string | null): PlatformAuthMode =>
  raw?.trim() === 'keycloak' ? 'keycloak' : 'legacy';

const readWindowRuntimeConfig = (): Readonly<Partial<PlatformRuntimePublicConfig>> | null => {
  if (typeof window === 'undefined') return null;
  const cfg = window.__PLATFORM_RUNTIME_CONFIG__;
  return cfg && typeof cfg === 'object' ? cfg : null;
};

export function readServerRuntimePublicConfig(env?: EnvRecord): PlatformRuntimePublicConfig {
  const authMode = normalizeAuthMode(firstDynamicEnv(AUTH_MODE_KEYS, env));
  const oidcRealm = normalizeOidcRealm(firstDynamicEnv(REALM_KEYS, env));
  const platformPublicUrl = normalizePublicHttpUrl(readDynamicEnv('PLATFORM_PUBLIC_URL', env));
  const apiBaseUrl = normalizeRuntimeApiBaseUrl(firstDynamicEnv(API_BASE_KEYS, env)) ?? DEFAULT_RUNTIME_API_BASE_URL;
  const oidcIssuer = normalizePublicHttpUrl(firstDynamicEnv(OIDC_ISSUER_KEYS, env))
    ?? (platformPublicUrl ? `${platformPublicUrl}/realms/${oidcRealm}` : '');
  const defaultClientId = authMode === 'keycloak'
    ? (readDynamicEnv('OIDC_UNIFIED_CLIENT_ID', env) ?? DEFAULT_KEYCLOAK_OIDC_CLIENT_ID)
    : DEFAULT_LEGACY_OIDC_CLIENT_ID;
  const oidcClientId = firstDynamicEnv(OIDC_CLIENT_KEYS, env) ?? defaultClientId;
  return { apiBaseUrl, oidcIssuer, oidcRealm, oidcClientId, authMode };
}

export function serializeRuntimeConfigScript(config: PlatformRuntimePublicConfig): string {
  const allowlisted: PlatformRuntimePublicConfig = {
    apiBaseUrl: config.apiBaseUrl, oidcIssuer: config.oidcIssuer, oidcRealm: config.oidcRealm,
    oidcClientId: config.oidcClientId, authMode: config.authMode,
  };
  const safeJson = JSON.stringify(allowlisted)
    .replace(/&/g, '\\u0026').replace(/</g, '\\u003c').replace(/>/g, '\\u003e')
    .replace(/\//g, '\\u002f').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `window.__PLATFORM_RUNTIME_CONFIG__=Object.freeze(${safeJson});`;
}

export function resolveRuntimePublicOrigin(env?: EnvRecord): string | null {
  const candidates = [readWindowRuntimeConfig()?.oidcIssuer, readDynamicEnv('PLATFORM_PUBLIC_URL', env), ...OIDC_ISSUER_KEYS.map((k) => readDynamicEnv(k, env))];
  for (const candidate of candidates) {
    const normalized = normalizePublicHttpUrl(candidate);
    if (!normalized) continue;
    try { return new URL(normalized).origin; } catch { /* Try next candidate. */ }
  }
  return null;
}

export function resolveRuntimeAuthMode(env?: EnvRecord): PlatformAuthMode {
  const winMode = readWindowRuntimeConfig()?.authMode;
  return winMode === 'keycloak' || winMode === 'legacy' ? winMode : normalizeAuthMode(firstDynamicEnv(AUTH_MODE_KEYS, env));
}

export const isKeycloakAuthMode = (env?: EnvRecord) => resolveRuntimeAuthMode(env) === 'keycloak';

export function resolveRuntimeApiBaseUrl(explicitValue?: string, env?: EnvRecord): string {
  return normalizeRuntimeApiBaseUrl(explicitValue)
    ?? normalizeRuntimeApiBaseUrl(readWindowRuntimeConfig()?.apiBaseUrl)
    ?? normalizeRuntimeApiBaseUrl(firstDynamicEnv(API_BASE_KEYS, env))
    ?? DEFAULT_RUNTIME_API_BASE_URL;
}

export function resolveRuntimeOidcRealm(env?: EnvRecord): string {
  return normalizeOidcRealm(readWindowRuntimeConfig()?.oidcRealm ?? firstDynamicEnv(REALM_KEYS, env));
}

export function resolveRuntimeOidcIssuer(explicitValue?: string, env?: EnvRecord): string {
  const direct = normalizePublicHttpUrl(explicitValue)
    ?? normalizePublicHttpUrl(readWindowRuntimeConfig()?.oidcIssuer)
    ?? normalizePublicHttpUrl(firstDynamicEnv(OIDC_ISSUER_KEYS, env));
  if (direct) return direct;
  const realm = resolveRuntimeOidcRealm(env);
  const publicOrigin = normalizePublicHttpUrl(readDynamicEnv('PLATFORM_PUBLIC_URL', env))
    ?? (typeof window !== 'undefined' && window.location?.origin ? normalizePublicHttpUrl(window.location.origin) : null);
  return publicOrigin ? `${publicOrigin}/realms/${realm}` : DEFAULT_NODE_FALLBACK_OIDC_ISSUER;
}

export function resolveRuntimeOidcClientId(explicitValue?: string, env?: EnvRecord): string {
  const direct = explicitValue?.trim() || readWindowRuntimeConfig()?.oidcClientId?.trim() || firstDynamicEnv(OIDC_CLIENT_KEYS, env);
  if (direct) return direct;
  return resolveRuntimeAuthMode(env) === 'keycloak'
    ? (readDynamicEnv('OIDC_UNIFIED_CLIENT_ID', env) ?? DEFAULT_KEYCLOAK_OIDC_CLIENT_ID)
    : DEFAULT_LEGACY_OIDC_CLIENT_ID;
}

export function resolveServerInternalApiBaseUrl(env?: EnvRecord): string | null {
  return normalizePublicHttpUrl(firstDynamicEnv(['INTERNAL_API_BASE_URL', 'PLATFORM_API_BASE_URL'], env));
}
