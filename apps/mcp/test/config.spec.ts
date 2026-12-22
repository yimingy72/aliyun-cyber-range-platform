import { describe, expect, it } from 'vitest';
import { readConfig } from '../src/config';

describe('MCP authentication configuration', () => {
  it('does not inherit identity administration credentials or a shared API token', () => {
    const config = readConfig({ PLATFORM_API_BASE_URL: 'https://platform.invalid', KEYCLOAK_ADMIN_CLIENT_ID: 'identity-admin', KEYCLOAK_ADMIN_CLIENT_SECRET: 'admin-secret', PLATFORM_API_TOKEN: 'service-token' });
    expect(config.oidcClientId).toBeUndefined(); expect(config.oidcClientSecret).toBeUndefined();
    expect(config).not.toHaveProperty('platformApiToken'); expect(config.mcpOidcAudience).toBe('mcp-gateway');
  });
  it('reads explicit public entry points', () => {
    expect(readConfig({ PLATFORM_API_BASE_URL: 'https://platform.invalid', MCP_PUBLIC_URL: 'https://gateway.example/mcp', MCP_ALLOWED_HOSTS: 'mcp:8787, gateway.example', MCP_ALLOWED_ORIGINS: 'https://console.example' })).toMatchObject({ publicUrl: 'https://gateway.example/mcp', allowedHosts: ['mcp:8787', 'gateway.example'], allowedOrigins: ['https://console.example'] });
  });
  it('derives publicUrl, oidcIssuer, and allowedOrigins from PLATFORM_PUBLIC_URL with explicit override precedence', () => {
    expect(
      readConfig({
        PLATFORM_API_BASE_URL: 'http://api:3001',
        PLATFORM_PUBLIC_URL: 'https://10.211.55.2:8443/',
      }),
    ).toMatchObject({
      publicUrl: 'https://10.211.55.2:8443/mcp',
      oidcIssuer: 'https://10.211.55.2:8443/realms/cyber-range',
      allowedOrigins: ['https://10.211.55.2:8443'],
    });
    expect(
      readConfig({
        PLATFORM_API_BASE_URL: 'http://api:3001',
        PLATFORM_PUBLIC_URL: 'https://10.211.55.2:8443',
        MCP_PUBLIC_URL: 'https://mcp.custom.example/mcp',
        OIDC_ISSUER: 'https://sso.custom.example/realms/prod',
        MCP_ALLOWED_ORIGINS: 'https://extra.example',
      }),
    ).toMatchObject({
      publicUrl: 'https://mcp.custom.example/mcp',
      oidcIssuer: 'https://sso.custom.example/realms/prod',
      allowedOrigins: ['https://extra.example', 'https://10.211.55.2:8443'],
    });
    expect(
      readConfig({
        PLATFORM_API_BASE_URL: 'http://api:3001',
        PLATFORM_PUBLIC_URL: 'https://10.211.55.2:8443/',
        OIDC_MCP_PUBLIC_ORIGIN: 'https://mcp.school.edu.cn/',
      }),
    ).toMatchObject({
      publicUrl: 'https://mcp.school.edu.cn/mcp',
      oidcIssuer: 'https://10.211.55.2:8443/realms/cyber-range',
      allowedOrigins: ['https://mcp.school.edu.cn', 'https://10.211.55.2:8443'],
    });
    expect(
      readConfig({
        PLATFORM_API_BASE_URL: 'http://api:3001',
        MCP_PUBLIC_URL: 'https://10.211.55.2:8443//mcp/',
        OIDC_ISSUER: 'https://10.211.55.2:8443//realms/cyber-range/',
      }),
    ).toMatchObject({
      publicUrl: 'https://10.211.55.2:8443/mcp',
      oidcIssuer: 'https://10.211.55.2:8443/realms/cyber-range',
    });
  });
});
