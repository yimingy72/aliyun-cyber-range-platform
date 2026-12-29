import {
  normalizePlatformPublicUrl,
  resolveAllowedCorsOrigins,
  resolveMcpPublicUrl,
  resolveNestCorsOrigin,
  resolveOidcIssuer,
  resolveOpenStackNoVncPublicBaseUrlFromEnv,
  resolvePlatformPublicHost,
  resolvePlatformPublicOrigin,
} from '../src/config/platform-public-url';
import { resolveOpenStackNoVncPublicBaseUrl } from '../src/admin/openstack-account-client';
import { resolvePlatformPortMappingPublicHost } from '../src/admin/platform-port-mapping.service';
import { configureApp } from '../src/bootstrap/configure-app';
import { resolveAllowedContainerWsOrigins } from '../src/container-runtime/container-exec-ws.gateway';

describe('PLATFORM_PUBLIC_URL single-source derivation', () => {
  it('normalizes valid http(s) public URLs and rejects invalid or credentialed URLs', () => {
    expect(normalizePlatformPublicUrl('https://10.211.55.2:8443/')).toBe('https://10.211.55.2:8443');
    expect(normalizePlatformPublicUrl('https://range.school.edu.cn')).toBe('https://range.school.edu.cn');
    expect(normalizePlatformPublicUrl('ftp://range.school.edu.cn')).toBeNull();
    expect(normalizePlatformPublicUrl('https://user:pass@range.school.edu.cn')).toBeNull();
    expect(normalizePlatformPublicUrl('not a url')).toBeNull();
    expect(resolvePlatformPublicOrigin({ PLATFORM_PUBLIC_URL: 'https://10.211.55.2:8443/' })).toBe(
      'https://10.211.55.2:8443',
    );
    expect(resolvePlatformPublicHost({ PLATFORM_PUBLIC_URL: 'https://10.211.55.2:8443' })).toBe(
      '10.211.55.2',
    );
  });

  it('derives OIDC_ISSUER from PLATFORM_PUBLIC_URL while giving explicit OIDC_ISSUER precedence', () => {
    expect(
      resolveOidcIssuer({ PLATFORM_PUBLIC_URL: 'https://10.211.55.2:8443' }),
    ).toBe('https://10.211.55.2:8443/realms/cyber-range');

    expect(
      resolveOidcIssuer({
        PLATFORM_PUBLIC_URL: 'https://range.school.edu.cn/',
        KEYCLOAK_REALM: 'custom-realm',
      }),
    ).toBe('https://range.school.edu.cn/realms/custom-realm');

    expect(
      resolveOidcIssuer({
        PLATFORM_PUBLIC_URL: 'https://range.school.edu.cn',
        OIDC_ISSUER: 'https://sso.school.edu.cn/realms/cyber-range',
      }),
    ).toBe('https://sso.school.edu.cn/realms/cyber-range');

    expect(resolveOidcIssuer({}, 'http://localhost:8080/realms/cyber-range')).toBe(
      'http://localhost:8080/realms/cyber-range',
    );
  });

  it('derives MCP_PUBLIC_URL from PLATFORM_PUBLIC_URL while honoring explicit MCP_PUBLIC_URL', () => {
    expect(resolveMcpPublicUrl({ PLATFORM_PUBLIC_URL: 'https://10.211.55.2:8443/' })).toBe(
      'https://10.211.55.2:8443/mcp',
    );
    expect(
      resolveMcpPublicUrl({
        PLATFORM_PUBLIC_URL: 'https://10.211.55.2:8443',
        MCP_PUBLIC_URL: 'https://mcp.school.edu.cn/mcp',
      }),
    ).toBe('https://mcp.school.edu.cn/mcp');
    expect(resolveMcpPublicUrl({})).toBeNull();
  });

  it('derives OPENSTACK_NOVNC_PUBLIC_BASE_URL from PLATFORM_PUBLIC_URL with account & env override precedence', () => {
    expect(
      resolveOpenStackNoVncPublicBaseUrlFromEnv({ PLATFORM_PUBLIC_URL: 'https://10.211.55.2:8443' }),
    ).toBe('https://10.211.55.2:8443/vnc-proxy');

    expect(
      resolveOpenStackNoVncPublicBaseUrl(
        { providerConfig: undefined },
        { PLATFORM_PUBLIC_URL: 'https://10.211.55.2:8443' },
      ),
    ).toBe('https://10.211.55.2:8443/vnc-proxy');

    expect(
      resolveOpenStackNoVncPublicBaseUrl(
        { providerConfig: undefined },
        {
          PLATFORM_PUBLIC_URL: 'https://10.211.55.2:8443',
          OPENSTACK_NOVNC_PUBLIC_BASE_URL: 'https://vnc.school.edu.cn/vnc-proxy',
        },
      ),
    ).toBe('https://vnc.school.edu.cn/vnc-proxy');

    expect(
      resolveOpenStackNoVncPublicBaseUrl(
        {
          providerConfig: {
            authType: 'application_credential',
            authUrl: 'http://10.0.0.10:5000/v3',
            projectId: 'p1',
            novncPublicBaseUrl: 'https://account-vnc.school.edu.cn/vnc-proxy',
          },
        },
        {
          PLATFORM_PUBLIC_URL: 'https://10.211.55.2:8443',
          OPENSTACK_NOVNC_PUBLIC_BASE_URL: 'https://vnc.school.edu.cn/vnc-proxy',
        },
      ),
    ).toBe('https://account-vnc.school.edu.cn/vnc-proxy');
  });

  it('derives OPENSTACK_PORT_MAPPING_PUBLIC_HOST from PLATFORM_PUBLIC_URL with explicit precedence', () => {
    expect(
      resolvePlatformPortMappingPublicHost(null, {
        PLATFORM_PUBLIC_URL: 'https://10.211.55.2:8443',
      }),
    ).toBe('10.211.55.2');

    expect(
      resolvePlatformPortMappingPublicHost(null, {
        PLATFORM_PUBLIC_URL: 'https://10.211.55.2:8443',
        OPENSTACK_PORT_MAPPING_PUBLIC_HOST: 'ingress.school.edu.cn',
      }),
    ).toBe('ingress.school.edu.cn');

    expect(
      resolvePlatformPortMappingPublicHost(
        {
          authType: 'application_credential',
          authUrl: 'http://10.0.0.10:5000/v3',
          projectId: 'p1',
          platformIngressHost: '39.107.114.93',
        },
        {
          PLATFORM_PUBLIC_URL: 'https://10.211.55.2:8443',
          OPENSTACK_PORT_MAPPING_PUBLIC_HOST: 'ingress.school.edu.cn',
        },
      ),
    ).toBe('39.107.114.93');
  });

  it('derives strict CORS origins from PLATFORM_PUBLIC_URL / CORS_ORIGINS without wildcard reflection', () => {
    expect(resolveNestCorsOrigin({})).toEqual(['http://localhost:3000', 'http://127.0.0.1:3000']);
    expect(resolveNestCorsOrigin({ NODE_ENV: 'production' })).toBe(false);
    expect(resolveNestCorsOrigin({ PLATFORM_PUBLIC_URL: 'https://10.211.55.2:8443' })).toEqual([
      'https://10.211.55.2:8443',
    ]);
    expect(
      resolveAllowedCorsOrigins({
        PLATFORM_PUBLIC_URL: 'https://10.211.55.2:8443/',
        CORS_ORIGINS: 'https://extra.school.edu.cn, https://10.211.55.2:8443',
      }),
    ).toEqual(['https://extra.school.edu.cn', 'https://10.211.55.2:8443']);
    expect(
      resolveNestCorsOrigin({
        PLATFORM_PUBLIC_URL: 'https://10.211.55.2:8443',
        CORS_ORIGINS: 'https://extra.school.edu.cn',
      }),
    ).toEqual(['https://extra.school.edu.cn', 'https://10.211.55.2:8443']);
    // Fail closed when CORS_ORIGINS is explicitly configured but contains only malformed origins.
    expect(resolveNestCorsOrigin({ CORS_ORIGINS: 'not-a-valid-origin, ftp://bad.example' })).toBe(false);
    expect(resolveNestCorsOrigin({ CORS_ORIGINS: '*' })).toBe(true);
    expect(
      resolveNestCorsOrigin({
        NODE_ENV: 'production',
        CORS_ORIGINS: '*',
        PLATFORM_PUBLIC_URL: 'https://10.211.55.2:8443',
      }),
    ).toEqual(['https://10.211.55.2:8443']);
  });

  it('normalizes trailing slashes and double slashes in PLATFORM_PUBLIC_URL and explicit service URLs', () => {
    expect(resolveOidcIssuer({ PLATFORM_PUBLIC_URL: 'https://10.211.55.2:8443/' })).toBe(
      'https://10.211.55.2:8443/realms/cyber-range',
    );
    expect(resolveOidcIssuer({ OIDC_ISSUER: 'https://10.211.55.2:8443//realms/cyber-range/' })).toBe(
      'https://10.211.55.2:8443/realms/cyber-range',
    );
    expect(resolveMcpPublicUrl({ MCP_PUBLIC_URL: 'https://10.211.55.2:8443//mcp/' })).toBe(
      'https://10.211.55.2:8443/mcp',
    );
    expect(
      resolveOpenStackNoVncPublicBaseUrlFromEnv({
        OPENSTACK_NOVNC_PUBLIC_BASE_URL: 'https://10.211.55.2:8443//vnc-proxy/',
      }),
    ).toBe('https://10.211.55.2:8443/vnc-proxy');
  });

  it('includes PLATFORM_PUBLIC_URL in container exec WebSocket allowed origins', () => {
    const origins = resolveAllowedContainerWsOrigins(
      { headers: {} },
      { PLATFORM_PUBLIC_URL: 'https://10.211.55.2:8443' },
    );
    expect(origins.has('https://10.211.55.2:8443')).toBe(true);
  });

  it('enables case sensitive routing, scoped trust proxy, and strict CORS origins in configureApp()', () => {
    const settings = new Map<string, unknown>();
    const corsConfigs: unknown[] = [];
    const mockApp = {
      getHttpServer: () => undefined,
      set: (key: string, value: unknown) => { settings.set(key, value); return mockApp; },
      useBodyParser: jest.fn(),
      useGlobalPipes: jest.fn(),
      enableCors: (cfg: unknown) => { corsConfigs.push(cfg); },
    };
    configureApp(mockApp as never);
    expect(settings.get('case sensitive routing')).toBe(true);
    expect(settings.get('trust proxy')).toEqual(['loopback', 'linklocal', 'uniquelocal']);
    expect((corsConfigs[0] as { credentials?: boolean }).credentials).toBe(true);
    expect(resolveAllowedCorsOrigins({ WEB_PUBLIC_URL: 'https://web.school.edu.cn', WEB_ORIGIN: 'https://alt.school.edu.cn' })).toEqual([
      'https://web.school.edu.cn',
      'https://alt.school.edu.cn',
    ]);
  });
});
