export type McpConfig = {
  port: number;
  host: string;
  platformApiBaseUrl: string;
  publicUrl?: string;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  oidcIssuer?: string;
  oidcJwksUrl?: string;
  oidcTokenEndpoint?: string;
  oidcClientId?: string;
  oidcClientSecret?: string;
  mcpOidcAudience?: string;
  platformApiAudience?: string;
};

export function normalizePlatformPublicUrl(raw?: string | null): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\t\s]/.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${pathname}`;
  } catch {
    return undefined;
  }
}

export function resolveMcpOidcIssuer(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.OIDC_ISSUER?.trim();
  if (explicit) return explicit;
  const publicUrl = normalizePlatformPublicUrl(env.PLATFORM_PUBLIC_URL);
  if (!publicUrl) return undefined;
  const realmRaw = env.KEYCLOAK_REALM?.trim();
  const realm = realmRaw && /^[A-Za-z0-9._-]{1,128}$/.test(realmRaw) ? realmRaw : 'cyber-range';
  return `${publicUrl}/realms/${realm}`;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
  const platformPublicUrl = normalizePlatformPublicUrl(env.PLATFORM_PUBLIC_URL);
  const publicUrl =
    env.MCP_PUBLIC_URL?.trim() || (platformPublicUrl ? `${platformPublicUrl}/mcp` : undefined);
  const allowedOrigins = parseList(env.MCP_ALLOWED_ORIGINS);
  if (platformPublicUrl) {
    const platformOrigin = new URL(platformPublicUrl).origin;
    if (!allowedOrigins.some(origin => origin.toLowerCase() === platformOrigin.toLowerCase())) {
      allowedOrigins.push(platformOrigin);
    }
  }
  return {
    port: Number(env.MCP_PORT ?? '8787'),
    host: env.MCP_HOST ?? '127.0.0.1',
    platformApiBaseUrl: requireEnv(env, 'PLATFORM_API_BASE_URL'),
    publicUrl,
    allowedHosts: parseList(env.MCP_ALLOWED_HOSTS),
    allowedOrigins,
    oidcIssuer: resolveMcpOidcIssuer(env),
    oidcJwksUrl: env.OIDC_JWKS_URL?.trim() || undefined,
    oidcTokenEndpoint: env.OIDC_TOKEN_ENDPOINT?.trim() || undefined,
    oidcClientId: env.MCP_OIDC_CLIENT_ID?.trim() || undefined,
    oidcClientSecret: env.MCP_OIDC_CLIENT_SECRET?.trim() || undefined,
    mcpOidcAudience: env.MCP_OIDC_AUDIENCE?.trim() || 'mcp-gateway',
    platformApiAudience: env.PLATFORM_API_AUDIENCE?.trim() || 'platform-api',
  };
}

function requireEnv(env: NodeJS.ProcessEnv, name: string) {
  const value = env[name]?.trim();

  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
}

function parseList(value?: string) {
  return value?.split(',').map(item => item.trim()).filter(Boolean) ?? [];
}
