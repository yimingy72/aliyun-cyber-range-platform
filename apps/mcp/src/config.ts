import {
  normalizePlatformPublicUrl as normalizeSharedPlatformPublicUrl,
  resolveOidcIssuer,
} from '@aliyun-cyber-range/scenario-runtime';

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
  return normalizeSharedPlatformPublicUrl(raw) ?? undefined;
}

export function resolveMcpOidcIssuer(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return resolveOidcIssuer(env);
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
  const platformPublicUrl = normalizePlatformPublicUrl(env.PLATFORM_PUBLIC_URL);
  const mcpOriginUrl = normalizePlatformPublicUrl(env.OIDC_MCP_PUBLIC_ORIGIN);
  const explicitPublicUrl = env.MCP_PUBLIC_URL?.trim();
  const publicUrl =
    (explicitPublicUrl
      ? (normalizePlatformPublicUrl(explicitPublicUrl) ?? explicitPublicUrl)
      : undefined) ||
    (mcpOriginUrl ? `${mcpOriginUrl}/mcp` : undefined) ||
    (platformPublicUrl ? `${platformPublicUrl}/mcp` : undefined) ||
    normalizePlatformPublicUrl(env.MCP_PUBLIC_URL_DEFAULT);
  const allowedOrigins = parseList(env.MCP_ALLOWED_ORIGINS);
  for (const originSource of [mcpOriginUrl, platformPublicUrl]) {
    if (!originSource) continue;
    const origin = new URL(originSource).origin;
    if (!allowedOrigins.some(item => item.toLowerCase() === origin.toLowerCase())) {
      allowedOrigins.push(origin);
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
