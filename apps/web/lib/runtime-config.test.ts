import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveAdminApiBaseUrl } from './admin-api-base-url';
import { resolveSameOriginVncUrl } from './admin-api';
import { resolveAdminOidcClientId, resolveAdminOidcIssuer } from './admin-oidc-config';
import { buildAdminOidcAuthorizeUrl } from './admin-oidc';
import { PLATFORM_THEME_KEY } from './platform-theme';
import {
  isKeycloakAuthMode,
  readServerRuntimePublicConfig,
  resolveRuntimeApiBaseUrl,
  resolveRuntimeOidcClientId,
  resolveRuntimeOidcIssuer,
  resolveServerInternalApiBaseUrl,
  serializeRuntimeConfigScript,
} from './runtime-config';

describe('runtime public configuration', () => {
  beforeEach(() => {
    delete window.__PLATFORM_RUNTIME_CONFIG__;
    window.localStorage.clear();
    for (const key of [
      'PLATFORM_PUBLIC_URL',
      'PLATFORM_PUBLIC_API_BASE_URL',
      'PLATFORM_PUBLIC_OIDC_ISSUER',
      'OIDC_PUBLIC_ISSUER',
      'OIDC_ISSUER',
      'PLATFORM_OIDC_CLIENT_ID',
      'OIDC_PUBLIC_CLIENT_ID',
      'PLATFORM_OIDC_REALM',
      'KEYCLOAK_REALM',
      'PLATFORM_AUTH_MODE',
      'NEXT_PUBLIC_API_BASE_URL',
      'NEXT_PUBLIC_OIDC_ISSUER',
      'NEXT_PUBLIC_OIDC_CLIENT_ID',
      'NEXT_PUBLIC_PLATFORM_AUTH_MODE',
    ]) {
      vi.stubEnv(key, '');
    }
  });

  afterEach(() => {
    delete window.__PLATFORM_RUNTIME_CONFIG__;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('defaults apiBaseUrl to same-origin /api when no env or runtime config is set', () => {
    const serverConfig = readServerRuntimePublicConfig({});
    expect(serverConfig).toEqual({
      apiBaseUrl: '/api',
      oidcIssuer: '',
      oidcRealm: 'cyber-range',
      oidcClientId: 'platform-web',
      authMode: 'legacy',
    });
    expect(resolveRuntimeApiBaseUrl(undefined, {})).toBe('/api');
    expect(resolveAdminApiBaseUrl()).toBe('/api');
  });

  it('derives oidcIssuer dynamically from window.location.origin when server oidcIssuer is unset', () => {
    window.__PLATFORM_RUNTIME_CONFIG__ = Object.freeze({
      apiBaseUrl: '/api',
      oidcIssuer: '',
      oidcRealm: 'cyber-range',
      oidcClientId: 'cyber-range',
      authMode: 'keycloak',
    });
    vi.stubGlobal('location', { origin: 'https://192.168.50.99:9443' });

    expect(resolveAdminApiBaseUrl()).toBe('/api');
    expect(resolveAdminOidcIssuer()).toBe('https://192.168.50.99:9443/realms/cyber-range');
    expect(resolveAdminOidcClientId()).toBe('cyber-range');
    expect(isKeycloakAuthMode()).toBe(true);
  });

  it('derives oidcIssuer from PLATFORM_PUBLIC_URL and supports custom realm and port', () => {
    const cfg = readServerRuntimePublicConfig({
      PLATFORM_PUBLIC_URL: 'https://10.10.10.10:8443/',
      KEYCLOAK_REALM: 'campus-range',
      OIDC_PUBLIC_CLIENT_ID: 'cyber-range',
      PLATFORM_AUTH_MODE: 'keycloak',
    });
    expect(cfg).toEqual({
      apiBaseUrl: '/api',
      oidcIssuer: 'https://10.10.10.10:8443/realms/campus-range',
      oidcRealm: 'campus-range',
      oidcClientId: 'cyber-range',
      authMode: 'keycloak',
    });
  });

  it('preserves explicit override precedence for legacy 39-server deployments', () => {
    const cfg = readServerRuntimePublicConfig({
      PLATFORM_PUBLIC_URL: 'https://10.10.10.10:8443',
      NEXT_PUBLIC_API_BASE_URL: 'https://39.107.114.93/api',
      NEXT_PUBLIC_OIDC_ISSUER: 'https://39.107.114.93/realms/cyber-range',
      NEXT_PUBLIC_OIDC_CLIENT_ID: 'cyber-range',
      NEXT_PUBLIC_PLATFORM_AUTH_MODE: 'keycloak',
    });
    expect(cfg.apiBaseUrl).toBe('https://39.107.114.93/api');
    expect(cfg.oidcIssuer).toBe('https://39.107.114.93/realms/cyber-range');
    expect(cfg.oidcClientId).toBe('cyber-range');
    expect(cfg.authMode).toBe('keycloak');

    const explicitNew = readServerRuntimePublicConfig({
      PLATFORM_PUBLIC_API_BASE_URL: '/custom-api/',
      PLATFORM_PUBLIC_OIDC_ISSUER: 'https://idp.school.edu.cn/realms/prod',
      PLATFORM_OIDC_CLIENT_ID: 'school-web',
      NEXT_PUBLIC_API_BASE_URL: 'https://legacy.example/api',
      NEXT_PUBLIC_OIDC_ISSUER: 'https://legacy.example/realms/legacy',
      NEXT_PUBLIC_OIDC_CLIENT_ID: 'legacy-client',
    });
    expect(explicitNew.apiBaseUrl).toBe('/custom-api');
    expect(explicitNew.oidcIssuer).toBe('https://idp.school.edu.cn/realms/prod');
    expect(explicitNew.oidcClientId).toBe('school-web');
  });

  it('defaults oidcClientId to cyber-range in keycloak auth mode when clientId is unset', () => {
    const cfg = readServerRuntimePublicConfig({
      PLATFORM_AUTH_MODE: 'keycloak',
    });
    expect(cfg.oidcClientId).toBe('cyber-range');
    expect(resolveRuntimeOidcClientId(undefined, { PLATFORM_AUTH_MODE: 'keycloak' })).toBe('cyber-range');
  });

  it('prefers window.__PLATFORM_RUNTIME_CONFIG__ over build/env values in the browser', () => {
    vi.stubEnv('NEXT_PUBLIC_OIDC_ISSUER', 'https://stale-build.invalid/realms/cyber-range');
    vi.stubEnv('NEXT_PUBLIC_OIDC_CLIENT_ID', 'stale-client');
    vi.stubEnv('NEXT_PUBLIC_API_BASE_URL', 'https://stale-build.invalid/api');

    window.__PLATFORM_RUNTIME_CONFIG__ = Object.freeze({
      apiBaseUrl: '/api',
      oidcIssuer: 'https://10.211.55.2:8443/realms/cyber-range',
      oidcRealm: 'cyber-range',
      oidcClientId: 'cyber-range',
      authMode: 'keycloak',
    });

    expect(resolveRuntimeApiBaseUrl()).toBe('/api');
    expect(resolveRuntimeOidcIssuer()).toBe('https://10.211.55.2:8443/realms/cyber-range');
    expect(resolveRuntimeOidcClientId()).toBe('cyber-range');
    expect(isKeycloakAuthMode()).toBe(true);
  });

  it('escapes HTML/script-breaking characters including ampersand and strictly allowlists only public fields', () => {
    const poisoned = {
      apiBaseUrl: '/api',
      oidcIssuer: 'https://example.com/realms/x&y</script><img src=x>',
      oidcRealm: 'cyber-range',
      oidcClientId: 'web\u2028\u2029',
      authMode: 'legacy' as const,
      DATABASE_URL: 'postgresql://secret:pass@db/prod',
      ADMIN_TOKEN: 'super-secret-token',
    };

    const script = serializeRuntimeConfigScript(poisoned);
    expect(script).not.toContain('</script>');
    expect(script).not.toContain('<');
    expect(script).not.toContain('>');
    expect(script).not.toContain('&');
    expect(script).not.toContain('\u2028');
    expect(script).not.toContain('\u2029');
    expect(script).not.toContain('DATABASE_URL');
    expect(script).not.toContain('super-secret-token');
    expect(script).toContain('\\u0026');
    expect(script).toContain('\\u003c\\u002fscript\\u003e');
    expect(script).toContain('window.__PLATFORM_RUNTIME_CONFIG__=Object.freeze(');
  });

  it('rewrites alias-host /vnc-proxy URLs to window.location.origin under relative /api while leaving external VNC hosts untouched', () => {
    window.__PLATFORM_RUNTIME_CONFIG__ = Object.freeze({
      apiBaseUrl: '/api',
      oidcIssuer: 'https://10.211.55.2:8443/realms/cyber-range',
      oidcRealm: 'cyber-range',
      oidcClientId: 'cyber-range',
      authMode: 'keycloak',
    });
    vi.stubGlobal('location', { origin: 'https://127.0.0.1:8443' });

    expect(
      resolveSameOriginVncUrl('https://10.211.55.2:8443/vnc-proxy/vnc_auto.html?token=abc', '/api'),
    ).toBe('https://127.0.0.1:8443/vnc-proxy/vnc_auto.html?token=abc');

    expect(
      resolveSameOriginVncUrl('https://external-vnc.example.com/vnc-proxy/vnc_auto.html?token=abc', '/api'),
    ).toBe('https://external-vnc.example.com/vnc-proxy/vnc_auto.html?token=abc');
  });

  it('resolves internal server API base URL from INTERNAL_API_BASE_URL or PLATFORM_API_BASE_URL', () => {
    expect(
      resolveServerInternalApiBaseUrl({
        INTERNAL_API_BASE_URL: 'http://api:3001/',
        PLATFORM_API_BASE_URL: 'http://legacy-api:3001',
      }),
    ).toBe('http://api:3001');
    expect(
      resolveServerInternalApiBaseUrl({
        PLATFORM_API_BASE_URL: 'http://api:3001',
      }),
    ).toBe('http://api:3001');
    expect(resolveServerInternalApiBaseUrl({})).toBeNull();
  });

  it('does not send platform_theme query param on OIDC login unless the user explicitly customized theme', async () => {
    const defaultAuth = await buildAdminOidcAuthorizeUrl({
      issuer: 'https://10.10.10.10:8443/realms/cyber-range',
      clientId: 'cyber-range',
      redirectUri: 'https://10.10.10.10:8443/admin/callback',
    });
    expect(new URL(defaultAuth.url).searchParams.has('platform_theme')).toBe(false);
    expect(window.localStorage.getItem(PLATFORM_THEME_KEY)).toBeNull();

    window.localStorage.setItem(PLATFORM_THEME_KEY, 'cel');
    const explicitAuth = await buildAdminOidcAuthorizeUrl({
      issuer: 'https://10.10.10.10:8443/realms/cyber-range',
      clientId: 'cyber-range',
      redirectUri: 'https://10.10.10.10:8443/admin/callback',
    });
    expect(new URL(explicitAuth.url).searchParams.get('platform_theme')).toBe('cel');
  });
});
