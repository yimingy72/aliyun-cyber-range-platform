const DEFAULT_KEYCLOAK_REALM = 'cyber-range';
const DEFAULT_LOCAL_DEV_CORS_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
];

export type EnvRecord = Record<string, string | undefined>;

function defaultEnv(): EnvRecord {
  return typeof process !== 'undefined' && process?.env ? process.env : {};
}

export function normalizePlatformPublicUrl(raw?: string | null): string | null {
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

export function normalizeExplicitServiceUrl(raw?: string | null): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return normalizePlatformPublicUrl(trimmed) ?? trimmed.replace(/\/+$/, '');
}

export function resolvePlatformPublicUrl(env: EnvRecord = defaultEnv()): string | null {
  return normalizePlatformPublicUrl(env.PLATFORM_PUBLIC_URL);
}

export function resolvePlatformPublicOrigin(env: EnvRecord = defaultEnv()): string | null {
  const normalized = resolvePlatformPublicUrl(env);
  if (!normalized) return null;
  try {
    return new URL(normalized).origin;
  } catch {
    return null;
  }
}

export function resolvePlatformPublicHost(env: EnvRecord = defaultEnv()): string | null {
  const normalized = resolvePlatformPublicUrl(env);
  if (!normalized) return null;
  try {
    const host = new URL(normalized).hostname.replace(/^\[|\]$/g, '').trim();
    return host || null;
  } catch {
    return null;
  }
}

function resolveKeycloakRealm(env: EnvRecord = defaultEnv()): string {
  const realm = env.KEYCLOAK_REALM?.trim();
  if (realm && /^[A-Za-z0-9._-]{1,128}$/.test(realm)) {
    return realm;
  }
  return DEFAULT_KEYCLOAK_REALM;
}

export function resolveOidcIssuer(
  env: EnvRecord = defaultEnv(),
  fallback?: string,
): string | undefined {
  const explicit = normalizeExplicitServiceUrl(env.OIDC_ISSUER);
  if (explicit) return explicit;
  const publicUrl = resolvePlatformPublicUrl(env);
  if (publicUrl) {
    return `${publicUrl}/realms/${resolveKeycloakRealm(env)}`;
  }
  const defaultIssuer = normalizeExplicitServiceUrl(env.OIDC_ISSUER_DEFAULT);
  if (defaultIssuer) return defaultIssuer;
  return fallback;
}

export function resolveMcpPublicUrl(env: EnvRecord = defaultEnv()): string | null {
  const explicit = normalizeExplicitServiceUrl(env.MCP_PUBLIC_URL);
  if (explicit) return explicit;
  const publicUrl = resolvePlatformPublicUrl(env);
  if (publicUrl) {
    return `${publicUrl}/mcp`;
  }
  return null;
}

export function resolveOpenStackNoVncPublicBaseUrlFromEnv(
  env: EnvRecord = defaultEnv(),
): string | undefined {
  const explicit = normalizeExplicitServiceUrl(env.OPENSTACK_NOVNC_PUBLIC_BASE_URL);
  if (explicit) return explicit;
  const publicUrl = resolvePlatformPublicUrl(env);
  if (publicUrl) {
    return `${publicUrl}/vnc-proxy`;
  }
  return undefined;
}

export function resolveAllowedCorsOrigins(env: EnvRecord = defaultEnv()): string[] {
  const origins: string[] = [];
  const seen = new Set<string>();

  const add = (raw?: string | null) => {
    const normalized = normalizePlatformPublicUrl(raw);
    if (!normalized) return;
    let origin: string;
    try {
      origin = new URL(normalized).origin;
    } catch {
      return;
    }
    const key = origin.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      origins.push(origin);
    }
  };

  for (const part of (env.CORS_ORIGINS ?? '').split(',')) {
    add(part);
  }
  add(env.PLATFORM_PUBLIC_URL);
  add(env.WEB_PUBLIC_URL);
  add(env.WEB_ORIGIN);
  add(env.OIDC_UNIFIED_WEB_ORIGIN);

  return origins;
}

export function resolveNestCorsOrigin(env: EnvRecord = defaultEnv()): boolean | string[] {
  const rawCors = env.CORS_ORIGINS?.trim();
  if (rawCors === '*') {
    if (env.NODE_ENV === 'production') {
      const derived = resolveAllowedCorsOrigins(env);
      return derived.length > 0 ? derived : false;
    }
    return true;
  }
  if (rawCors) {
    const origins = resolveAllowedCorsOrigins(env);
    return origins.length > 0 ? origins : false;
  }
  const derived = resolveAllowedCorsOrigins(env);
  if (derived.length > 0) {
    return derived;
  }
  if (env.NODE_ENV !== 'production') {
    return [...DEFAULT_LOCAL_DEV_CORS_ORIGINS];
  }
  return false;
}
