export type PlatformAuthMode = 'legacy' | 'keycloak';

export type PlatformRuntimePublicConfig = {
  apiBaseUrl: string;
  oidcIssuer: string;
  oidcRealm: string;
  oidcClientId: string;
  authMode: PlatformAuthMode;
};

declare global {
  interface Window {
    __PLATFORM_RUNTIME_CONFIG__?: Readonly<Partial<PlatformRuntimePublicConfig>>;
  }
}

export const DEFAULT_RUNTIME_API_BASE_URL = '/api';
export const DEFAULT_RUNTIME_OIDC_REALM = 'cyber-range';
export const DEFAULT_LEGACY_OIDC_CLIENT_ID = 'platform-web';
export const DEFAULT_KEYCLOAK_OIDC_CLIENT_ID = 'cyber-range';
export const DEFAULT_NODE_FALLBACK_OIDC_ISSUER = 'http://localhost:8080/realms/cyber-range';

type EnvRecord = Record<string, string | undefined>;

/**
 * Dynamic env reader using bracket indexing so Next.js / Webpack never
 * statically inline `process.env.NEXT_PUBLIC_*` at `next build` time.
 */
function readDynamicEnv(key: string, env?: EnvRecord): string | undefined {
  const source = env ?? (typeof process !== 'undefined' ? (process.env as EnvRecord) : undefined);
  const raw = source?.[key];
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined;
}

export function normalizePublicHttpUrl(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\t\s]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    const pathname = parsed.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
    return `${parsed.origin}${pathname}`;
  } catch {
    return null;
  }
}

export function normalizeRuntimeApiBaseUrl(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\t\s]/.test(trimmed)) return null;
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) return null;
    const withoutTrailing = trimmed.replace(/\/+$/, '');
    return withoutTrailing || '/';
  }
  return normalizePublicHttpUrl(trimmed);
}

export function normalizeOidcRealm(raw?: string | null): string {
  const trimmed = raw?.trim();
  if (trimmed && /^[A-Za-z0-9._-]{1,128}$/.test(trimmed)) {
    return trimmed;
  }
  return DEFAULT_RUNTIME_OIDC_REALM;
}

export function normalizeAuthMode(raw?: string | null): PlatformAuthMode {
  return raw?.trim() === 'keycloak' ? 'keycloak' : 'legacy';
}

function readWindowRuntimeConfig(): Readonly<Partial<PlatformRuntimePublicConfig>> | null {
  if (typeof window === 'undefined') return null;
  const cfg = window.__PLATFORM_RUNTIME_CONFIG__;
  return cfg && typeof cfg === 'object' ? cfg : null;
}

/**
 * Reads ONLY strictly allowlisted, non-secret public configuration on the
 * server at request time. Never reads or serializes arbitrary `process.env`.
 */
export function readServerRuntimePublicConfig(env?: EnvRecord): PlatformRuntimePublicConfig {
  const authMode = normalizeAuthMode(
    readDynamicEnv('PLATFORM_AUTH_MODE', env) ?? readDynamicEnv('NEXT_PUBLIC_PLATFORM_AUTH_MODE', env),
  );
  const oidcRealm = normalizeOidcRealm(
    readDynamicEnv('PLATFORM_OIDC_REALM', env) ?? readDynamicEnv('KEYCLOAK_REALM', env),
  );
  const platformPublicUrl = normalizePublicHttpUrl(readDynamicEnv('PLATFORM_PUBLIC_URL', env));

  const apiBaseUrl =
    normalizeRuntimeApiBaseUrl(
      readDynamicEnv('PLATFORM_PUBLIC_API_BASE_URL', env) ??
        readDynamicEnv('NEXT_PUBLIC_API_BASE_URL', env),
    ) ?? DEFAULT_RUNTIME_API_BASE_URL;

  const explicitIssuer = normalizePublicHttpUrl(
    readDynamicEnv('PLATFORM_PUBLIC_OIDC_ISSUER', env) ??
      readDynamicEnv('OIDC_PUBLIC_ISSUER', env) ??
      readDynamicEnv('NEXT_PUBLIC_OIDC_ISSUER', env) ??
      readDynamicEnv('OIDC_ISSUER', env),
  );
  const oidcIssuer =
    explicitIssuer ?? (platformPublicUrl ? `${platformPublicUrl}/realms/${oidcRealm}` : '');

  const explicitClientId =
    readDynamicEnv('PLATFORM_OIDC_CLIENT_ID', env) ??
    readDynamicEnv('OIDC_PUBLIC_CLIENT_ID', env) ??
    readDynamicEnv('NEXT_PUBLIC_OIDC_CLIENT_ID', env);
  const defaultClientId =
    authMode === 'keycloak'
      ? (readDynamicEnv('OIDC_UNIFIED_CLIENT_ID', env) ?? DEFAULT_KEYCLOAK_OIDC_CLIENT_ID)
      : DEFAULT_LEGACY_OIDC_CLIENT_ID;
  const oidcClientId = explicitClientId ?? defaultClientId;

  return {
    apiBaseUrl,
    oidcIssuer,
    oidcRealm,
    oidcClientId,
    authMode,
  };
}

/**
 * Serializes the allowlisted runtime public config for safe inline `<script>`
 * injection in RootLayout, escaping `<`, `>`, `/`, U+2028, and U+2029 against XSS.
 */
export function serializeRuntimeConfigScript(config: PlatformRuntimePublicConfig): string {
  const allowlisted: PlatformRuntimePublicConfig = {
    apiBaseUrl: config.apiBaseUrl,
    oidcIssuer: config.oidcIssuer,
    oidcRealm: config.oidcRealm,
    oidcClientId: config.oidcClientId,
    authMode: config.authMode,
  };
  const safeJson = JSON.stringify(allowlisted)
    .replace(/&/g, '\\u0026')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\//g, '\\u002f')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return `window.__PLATFORM_RUNTIME_CONFIG__=Object.freeze(${safeJson});`;
}

export function resolveRuntimePublicOrigin(env?: EnvRecord): string | null {
  const winCfg = readWindowRuntimeConfig();
  const candidates = [
    winCfg?.oidcIssuer,
    readDynamicEnv('PLATFORM_PUBLIC_URL', env),
    readDynamicEnv('PLATFORM_PUBLIC_OIDC_ISSUER', env),
    readDynamicEnv('OIDC_PUBLIC_ISSUER', env),
    readDynamicEnv('NEXT_PUBLIC_OIDC_ISSUER', env),
    readDynamicEnv('OIDC_ISSUER', env),
  ];
  for (const candidate of candidates) {
    const normalized = normalizePublicHttpUrl(candidate);
    if (!normalized) continue;
    try {
      return new URL(normalized).origin;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

export function resolveRuntimeAuthMode(env?: EnvRecord): PlatformAuthMode {
  const winCfg = readWindowRuntimeConfig();
  if (winCfg?.authMode === 'keycloak' || winCfg?.authMode === 'legacy') {
    return winCfg.authMode;
  }
  return normalizeAuthMode(
    readDynamicEnv('PLATFORM_AUTH_MODE', env) ?? readDynamicEnv('NEXT_PUBLIC_PLATFORM_AUTH_MODE', env),
  );
}

export function isKeycloakAuthMode(env?: EnvRecord): boolean {
  return resolveRuntimeAuthMode(env) === 'keycloak';
}

export function resolveRuntimeApiBaseUrl(explicitValue?: string, env?: EnvRecord): string {
  const explicit = normalizeRuntimeApiBaseUrl(explicitValue);
  if (explicit) return explicit;

  const winCfg = readWindowRuntimeConfig();
  const fromWindow = normalizeRuntimeApiBaseUrl(winCfg?.apiBaseUrl);
  if (fromWindow) return fromWindow;

  const fromEnv = normalizeRuntimeApiBaseUrl(
    readDynamicEnv('PLATFORM_PUBLIC_API_BASE_URL', env) ??
      readDynamicEnv('NEXT_PUBLIC_API_BASE_URL', env),
  );
  if (fromEnv) return fromEnv;

  return DEFAULT_RUNTIME_API_BASE_URL;
}

export function resolveRuntimeOidcRealm(env?: EnvRecord): string {
  const winCfg = readWindowRuntimeConfig();
  if (winCfg?.oidcRealm) {
    return normalizeOidcRealm(winCfg.oidcRealm);
  }
  return normalizeOidcRealm(
    readDynamicEnv('PLATFORM_OIDC_REALM', env) ?? readDynamicEnv('KEYCLOAK_REALM', env),
  );
}

export function resolveRuntimeOidcIssuer(explicitValue?: string, env?: EnvRecord): string {
  const explicit = normalizePublicHttpUrl(explicitValue);
  if (explicit) return explicit;

  const winCfg = readWindowRuntimeConfig();
  const fromWindow = normalizePublicHttpUrl(winCfg?.oidcIssuer);
  if (fromWindow) return fromWindow;

  const fromEnv = normalizePublicHttpUrl(
    readDynamicEnv('PLATFORM_PUBLIC_OIDC_ISSUER', env) ??
      readDynamicEnv('OIDC_PUBLIC_ISSUER', env) ??
      readDynamicEnv('NEXT_PUBLIC_OIDC_ISSUER', env) ??
      readDynamicEnv('OIDC_ISSUER', env),
  );
  if (fromEnv) return fromEnv;

  const realm = resolveRuntimeOidcRealm(env);
  const platformPublicUrl = normalizePublicHttpUrl(readDynamicEnv('PLATFORM_PUBLIC_URL', env));
  if (platformPublicUrl) {
    return `${platformPublicUrl}/realms/${realm}`;
  }

  if (typeof window !== 'undefined' && window.location?.origin) {
    const origin = normalizePublicHttpUrl(window.location.origin);
    if (origin) {
      return `${origin}/realms/${realm}`;
    }
  }

  return DEFAULT_NODE_FALLBACK_OIDC_ISSUER;
}

export function resolveRuntimeOidcClientId(explicitValue?: string, env?: EnvRecord): string {
  const explicit = explicitValue?.trim();
  if (explicit) return explicit;

  const winCfg = readWindowRuntimeConfig();
  const fromWindow = winCfg?.oidcClientId?.trim();
  if (fromWindow) return fromWindow;

  const fromEnv =
    readDynamicEnv('PLATFORM_OIDC_CLIENT_ID', env) ??
    readDynamicEnv('OIDC_PUBLIC_CLIENT_ID', env) ??
    readDynamicEnv('NEXT_PUBLIC_OIDC_CLIENT_ID', env);
  if (fromEnv) return fromEnv;

  if (resolveRuntimeAuthMode(env) === 'keycloak') {
    return readDynamicEnv('OIDC_UNIFIED_CLIENT_ID', env) ?? DEFAULT_KEYCLOAK_OIDC_CLIENT_ID;
  }

  return DEFAULT_LEGACY_OIDC_CLIENT_ID;
}

/**
 * Resolves server-to-server internal API base URL for Next.js Route Handlers
 * and Server Components (never exposed to browsers).
 */
export function resolveServerInternalApiBaseUrl(env?: EnvRecord): string | null {
  return normalizePublicHttpUrl(
    readDynamicEnv('INTERNAL_API_BASE_URL', env) ?? readDynamicEnv('PLATFORM_API_BASE_URL', env),
  );
}
