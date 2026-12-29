import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveAdminApiBaseUrl } from './admin-api-base-url';
import { resolveSameOriginVncUrl } from './admin-api';
import { resolveAdminOidcClientId, resolveAdminOidcIssuer } from './admin-oidc-config';
import { buildAdminOidcAuthorizeUrl } from './admin-oidc';
import { PLATFORM_THEME_KEY } from './platform-theme';
import {
  isKeycloakAuthMode, readServerRuntimePublicConfig, resolveRuntimeApiBaseUrl,
  resolveRuntimeOidcClientId, resolveRuntimeOidcIssuer, resolveServerInternalApiBaseUrl, serializeRuntimeConfigScript,
} from './runtime-config';

const ENV_KEYS = [
  'PLATFORM_PUBLIC_URL', 'PLATFORM_PUBLIC_API_BASE_URL', 'PLATFORM_PUBLIC_OIDC_ISSUER', 'OIDC_PUBLIC_ISSUER',
  'OIDC_ISSUER', 'PLATFORM_OIDC_CLIENT_ID', 'OIDC_PUBLIC_CLIENT_ID', 'PLATFORM_OIDC_REALM', 'KEYCLOAK_REALM',
  'PLATFORM_AUTH_MODE', 'NEXT_PUBLIC_API_BASE_URL', 'NEXT_PUBLIC_OIDC_ISSUER', 'NEXT_PUBLIC_OIDC_CLIENT_ID', 'NEXT_PUBLIC_PLATFORM_AUTH_MODE',
];

describe('runtime public configuration', () => {
  beforeEach(() => {
    delete window.__PLATFORM_RUNTIME_CONFIG__;
    window.localStorage.clear();
    for (const key of ENV_KEYS) vi.stubEnv(key, '');
  });
  afterEach(() => { delete window.__PLATFORM_RUNTIME_CONFIG__; vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it('defaults apiBaseUrl to /api and derives oidcIssuer from origin or PLATFORM_PUBLIC_URL', () => {
    expect(readServerRuntimePublicConfig({})).toEqual({
      apiBaseUrl: '/api', oidcIssuer: '', oidcRealm: 'cyber-range', oidcClientId: 'platform-web', authMode: 'legacy',
    });
    expect(resolveAdminApiBaseUrl()).toBe('/api');
    expect(readServerRuntimePublicConfig({ PLATFORM_AUTH_MODE: 'keycloak' }).oidcClientId).toBe('cyber-range');

    expect(readServerRuntimePublicConfig({
      PLATFORM_PUBLIC_URL: 'https://10.10.10.10:8443/', KEYCLOAK_REALM: 'campus-range', OIDC_PUBLIC_CLIENT_ID: 'cyber-range', PLATFORM_AUTH_MODE: 'keycloak',
    })).toEqual({
      apiBaseUrl: '/api', oidcIssuer: 'https://10.10.10.10:8443/realms/campus-range', oidcRealm: 'campus-range', oidcClientId: 'cyber-range', authMode: 'keycloak',
    });

    window.__PLATFORM_RUNTIME_CONFIG__ = Object.freeze({ apiBaseUrl: '/api', oidcIssuer: '', oidcRealm: 'cyber-range', oidcClientId: 'cyber-range', authMode: 'keycloak' });
    vi.stubGlobal('location', { origin: 'https://192.168.50.99:9443' });
    expect(resolveAdminOidcIssuer()).toBe('https://192.168.50.99:9443/realms/cyber-range');
    expect(resolveAdminOidcClientId()).toBe('cyber-range');
    expect(isKeycloakAuthMode()).toBe(true);
  });

  it('respects explicit override precedence and prefers window.__PLATFORM_RUNTIME_CONFIG__ over build env', () => {
    const explicit = readServerRuntimePublicConfig({
      PLATFORM_PUBLIC_API_BASE_URL: '/custom-api/', PLATFORM_PUBLIC_OIDC_ISSUER: 'https://idp.school.edu.cn/realms/prod', PLATFORM_OIDC_CLIENT_ID: 'school-web',
      NEXT_PUBLIC_API_BASE_URL: 'https://legacy.example/api', NEXT_PUBLIC_OIDC_ISSUER: 'https://legacy.example/realms/legacy', NEXT_PUBLIC_OIDC_CLIENT_ID: 'legacy-client',
    });
    expect(explicit).toMatchObject({ apiBaseUrl: '/custom-api', oidcIssuer: 'https://idp.school.edu.cn/realms/prod', oidcClientId: 'school-web' });

    vi.stubEnv('NEXT_PUBLIC_OIDC_ISSUER', 'https://stale.invalid/realms/cyber-range');
    vi.stubEnv('NEXT_PUBLIC_API_BASE_URL', 'https://stale.invalid/api');
    window.__PLATFORM_RUNTIME_CONFIG__ = Object.freeze({ apiBaseUrl: '/api', oidcIssuer: 'https://10.211.55.2:8443/realms/cyber-range', oidcRealm: 'cyber-range', oidcClientId: 'cyber-range', authMode: 'keycloak' });
    expect(resolveRuntimeApiBaseUrl()).toBe('/api');
    expect(resolveRuntimeOidcIssuer()).toBe('https://10.211.55.2:8443/realms/cyber-range');
    expect(resolveRuntimeOidcClientId()).toBe('cyber-range');
    expect(resolveServerInternalApiBaseUrl({ INTERNAL_API_BASE_URL: 'http://api:3001/', PLATFORM_API_BASE_URL: 'http://legacy:3001' })).toBe('http://api:3001');
    expect(resolveServerInternalApiBaseUrl({})).toBeNull();
  });

  it('escapes HTML/script-breaking characters and allowlists only public fields in serialized config script', () => {
    const script = serializeRuntimeConfigScript({
      apiBaseUrl: '/api', oidcIssuer: 'https://example.com/realms/x&y</script><img src=x>', oidcRealm: 'cyber-range',
      oidcClientId: 'web\u2028\u2029', authMode: 'legacy' as const, DATABASE_URL: 'postgresql://secret', ADMIN_TOKEN: 'secret',
    } as Parameters<typeof serializeRuntimeConfigScript>[0]);
    for (const forbidden of ['</script>', '<', '>', '&', '\u2028', '\u2029', 'DATABASE_URL', 'ADMIN_TOKEN']) expect(script).not.toContain(forbidden);
    expect(script).toContain('\\u0026');
    expect(script).toContain('\\u003c\\u002fscript\\u003e');
  });

  it('rewrites alias-host /vnc-proxy URLs and sends platform_theme only when user explicitly customized theme', async () => {
    window.__PLATFORM_RUNTIME_CONFIG__ = Object.freeze({ apiBaseUrl: '/api', oidcIssuer: 'https://10.211.55.2:8443/realms/cyber-range', oidcRealm: 'cyber-range', oidcClientId: 'cyber-range', authMode: 'keycloak' });
    vi.stubGlobal('location', { origin: 'https://127.0.0.1:8443' });
    expect(resolveSameOriginVncUrl('https://10.211.55.2:8443/vnc-proxy/vnc_auto.html?token=abc', '/api')).toBe('https://127.0.0.1:8443/vnc-proxy/vnc_auto.html?token=abc');
    expect(resolveSameOriginVncUrl('https://external-vnc.example.com/vnc-proxy/vnc_auto.html?token=abc', '/api')).toBe('https://external-vnc.example.com/vnc-proxy/vnc_auto.html?token=abc');

    const defaultAuth = await buildAdminOidcAuthorizeUrl({ issuer: 'https://10.10.10.10:8443/realms/cyber-range', clientId: 'cyber-range', redirectUri: 'https://10.10.10.10:8443/admin/callback' });
    expect(new URL(defaultAuth.url).searchParams.has('platform_theme')).toBe(false);

    window.localStorage.setItem(PLATFORM_THEME_KEY, 'data-dense');
    const explicitAuth = await buildAdminOidcAuthorizeUrl({ issuer: 'https://10.10.10.10:8443/realms/cyber-range', clientId: 'cyber-range', redirectUri: 'https://10.10.10.10:8443/admin/callback' });
    expect(new URL(explicitAuth.url).searchParams.get('platform_theme')).toBe('data-dense');
  });
});
