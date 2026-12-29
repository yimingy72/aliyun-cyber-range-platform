import { createHash } from 'node:crypto';
import * as http from 'node:http';
import { Readable } from 'node:stream';
import {
  clearOpenStackTokenCache,
  nodeTlsRequest,
  OpenStackClient,
  OpenStackRequestError,
} from '../src/admin/openstack-client';
import { sanitizeOpenStackErrorSnippet } from '../src/admin/openstack-transport';
import {
  buildOpenStackAccountUid,
  isOpenStackIdentifier,
  isOpenStackUuidV4,
  normalizeOpenStackAuthUrl,
  rewriteNoVncConsoleUrl,
  sanitizeOpenStackProviderConfig,
} from '../src/admin/openstack-types';
import { isRegionId, isZoneId } from '../src/admin/cloud-region-discovery';

const PROJECT_ID = 'a1b2c3d4e5f64789a0123456789abcde';
const SERVER_UUID = '550e8400-e29b-41d4-a716-446655440000';
const IMAGE_UUID = '660e8400-e29b-41d4-a716-446655440001';
const VOLUME_UUID = '770e8400-e29b-41d4-a716-446655440002';
const SNAPSHOT_UUID = '880e8400-e29b-41d4-a716-446655440003';
const EXT_NET_UUID = '990e8400-e29b-41d4-a716-446655440004';

function buildCatalog(region = 'RegionOne', extraRegions: string[] = []) {
  const regions = [region, ...extraRegions];
  return [
    {
      type: 'identity',
      name: 'keystone',
      endpoints: regions.flatMap((r) => [
        { interface: 'public', region_id: r, region: r, url: `https://keystone.${r.toLowerCase()}.local:5000/v3` },
        { interface: 'internal', region_id: r, region: r, url: `http://keystone-int.${r.toLowerCase()}.local:5000/v3` },
      ]),
    },
    {
      type: 'compute',
      name: 'nova',
      endpoints: regions.flatMap((r) => [
        { interface: 'public', region_id: r, region: r, url: `https://nova.${r.toLowerCase()}.local:8774/v2.1` },
        { interface: 'internal', region_id: r, region: r, url: `http://nova-int.${r.toLowerCase()}.local:8774/v2.1` },
      ]),
    },
    {
      type: 'network',
      name: 'neutron',
      endpoints: regions.map((r) => ({
        interface: 'public',
        region_id: r,
        region: r,
        url: `https://neutron.${r.toLowerCase()}.local:9696`,
      })),
    },
    {
      type: 'image',
      name: 'glance',
      endpoints: regions.map((r) => ({
        interface: 'public',
        region_id: r,
        region: r,
        url: `https://glance.${r.toLowerCase()}.local:9292`,
      })),
    },
    {
      type: 'block-storage',
      name: 'cinderv3',
      endpoints: regions.map((r) => ({
        interface: 'public',
        region_id: r,
        region: r,
        url: `https://cinder.${r.toLowerCase()}.local:8776/v3/${PROJECT_ID}`,
      })),
    },
  ];
}

function tokenResponse(options: {
  token?: string;
  expiresInMs?: number;
  projectId?: string;
  projectName?: string;
  catalog?: ReturnType<typeof buildCatalog>;
} = {}) {
  const expiresAt = new Date(Date.now() + (options.expiresInMs ?? 3600_000)).toISOString();
  return new Response(
    JSON.stringify({
      token: {
        issued_at: new Date().toISOString(),
        expires_at: expiresAt,
        project: { id: options.projectId ?? PROJECT_ID, name: options.projectName ?? 'cyber-range-lab' },
        user: { id: 'user-1', name: 'range-operator' },
        catalog: options.catalog ?? buildCatalog(),
      },
    }),
    {
      status: 201,
      headers: {
        'Content-Type': 'application/json',
        'X-Subject-Token': options.token ?? 'tok-initial-123',
        'x-openstack-request-id': 'req-auth-1',
      },
    },
  );
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: {
      ...(status === 204 ? {} : { 'Content-Type': 'application/json' }),
      'x-openstack-request-id': 'req-os-1',
      ...headers,
    },
  });
}

describe('OpenStack types, identifiers, accountUid, and region/AZ validation', () => {
  it('validates UUIDv4 and 32-char hex Keystone identifiers', () => {
    expect(isOpenStackUuidV4(SERVER_UUID)).toBe(true);
    expect(isOpenStackUuidV4('550e8400-e29b-11d4-a716-446655440000')).toBe(false); // v1, not v4
    expect(isOpenStackUuidV4(PROJECT_ID)).toBe(false);
    expect(isOpenStackIdentifier(SERVER_UUID)).toBe(true);
    expect(isOpenStackIdentifier(PROJECT_ID)).toBe(true);
    expect(isOpenStackIdentifier('not-a-uuid')).toBe(false);
  });

  it('normalizes authUrl (including /v3 and lowercase projectId) and blocks metadata endpoints', () => {
    const a1 = buildOpenStackAccountUid('https://OS-A.example.com:443/v3/', PROJECT_ID.toUpperCase());
    const a2 = buildOpenStackAccountUid('https://os-a.example.com/v3', PROJECT_ID);
    const a3 = buildOpenStackAccountUid('https://os-a.example.com', PROJECT_ID);
    const b1 = buildOpenStackAccountUid('https://os-b.example.com/v3', PROJECT_ID);

    expect(a1).toBe(a2);
    expect(a1).toBe(a3);
    expect(a1).not.toBe(b1);
    const expectedPrefix = createHash('sha256')
      .update('https://os-a.example.com/v3')
      .digest('hex')
      .slice(0, 8);
    expect(a1).toBe(`${expectedPrefix}:${PROJECT_ID.toLowerCase()}`);

    expect(() => normalizeOpenStackAuthUrl('ftp://bad.local/v3')).toThrow('http or https');
    expect(() => normalizeOpenStackAuthUrl('https://user:pass@os.local/v3')).toThrow('credentials');
    expect(() => normalizeOpenStackAuthUrl('https://os.local/v3?foo=bar')).toThrow('query');
    expect(() => normalizeOpenStackAuthUrl('http://169.254.169.254/v3')).toThrow('metadata');
    expect(() => rewriteNoVncConsoleUrl('javascript:alert(1)')).toThrow('http or https');
  });

  it('relaxes region and AZ validation for OpenStack while keeping Alibaba strict', () => {
    expect(isRegionId('RegionOne', 'openstack')).toBe(true);
    expect(isRegionId('DC1_Lab.01:prod', 'openstack')).toBe(true);
    expect(isRegionId('RegionOne', 'alibaba_cloud')).toBe(false);
    expect(isRegionId('cn-hangzhou', 'alibaba_cloud')).toBe(true);

    expect(isZoneId('nova', 'RegionOne', 'openstack')).toBe(true);
    expect(isZoneId('az-compute-01', 'RegionOne', 'openstack')).toBe(true);
    expect(isZoneId('nova', 'cn-hangzhou', 'alibaba_cloud')).toBe(false);
    expect(isZoneId('cn-hangzhou-h', 'cn-hangzhou', 'alibaba_cloud')).toBe(true);
  });

  it('sanitizes OpenStack providerConfig and rewrites noVNC console URLs', () => {
    const clean = sanitizeOpenStackProviderConfig({
      authUrl: 'https://keystone.lab.local:5000/v3/',
      authType: 'password',
      projectName: 'training',
      userDomainName: 'Default',
      projectDomainName: 'Default',
      externalNetworkId: EXT_NET_UUID,
      insecure: true,
      novncPublicBaseUrl: 'https://novnc.public.example.com/console/',
      dnsNameservers: ['223.5.5.5', '114.114.114.114'],
      bootFromVolume: true,
    });
    expect(clean.authUrl).toBe('https://keystone.lab.local:5000/v3');
    expect(clean.novncPublicBaseUrl).toBe('https://novnc.public.example.com/console');
    expect(clean.dnsNameservers).toEqual(['223.5.5.5', '114.114.114.114']);

    expect(
      rewriteNoVncConsoleUrl(
        'http://10.0.0.10:6080/vnc_auto.html?token=abc-123',
        'https://novnc.public.example.com/console',
      ),
    ).toBe(
      'https://novnc.public.example.com/console/vnc_auto.html?token=abc-123&path=console%2Fwebsockify%3Ftoken%3Dabc-123',
    );

    // OpenStack 2025.2 vnc_lite.html with subpath proxy: prefix path=?token=... so WebSocket hits /vnc-proxy/
    expect(
      rewriteNoVncConsoleUrl(
        'http://10.211.55.50:6080/vnc_lite.html?path=%3Ftoken%3D04fd0eb8-9b3c',
        'https://localhost:8443/vnc-proxy',
      ),
    ).toBe(
      'https://localhost:8443/vnc-proxy/vnc_lite.html?path=vnc-proxy%2F%3Ftoken%3D04fd0eb8-9b3c',
    );

    // Prefix websockify?token=... and /websockify?token=...
    expect(
      rewriteNoVncConsoleUrl(
        'http://10.211.55.50:6080/vnc_lite.html?path=websockify%3Ftoken%3Dtok-1',
        'https://range.school.edu/vnc-proxy/',
      ),
    ).toBe(
      'https://range.school.edu/vnc-proxy/vnc_lite.html?path=vnc-proxy%2Fwebsockify%3Ftoken%3Dtok-1',
    );
    expect(
      rewriteNoVncConsoleUrl(
        'http://10.211.55.50:6080/vnc_lite.html?path=%2Fwebsockify%3Ftoken%3Dtok-2',
        'https://range.school.edu/vnc-proxy',
      ),
    ).toBe(
      'https://range.school.edu/vnc-proxy/vnc_lite.html?path=vnc-proxy%2Fwebsockify%3Ftoken%3Dtok-2',
    );

    // Idempotent: already prefixed path is never double-prefixed
    expect(
      rewriteNoVncConsoleUrl(
        'https://localhost:8443/vnc-proxy/vnc_lite.html?path=vnc-proxy%2F%3Ftoken%3Dtok-3',
        'https://localhost:8443/vnc-proxy',
      ),
    ).toBe(
      'https://localhost:8443/vnc-proxy/vnc_lite.html?path=vnc-proxy%2F%3Ftoken%3Dtok-3',
    );

    // Root-mounted novncPublicBaseUrl (no subpath) preserves original path untouched
    expect(
      rewriteNoVncConsoleUrl(
        'http://10.211.55.50:6080/vnc_lite.html?path=%3Ftoken%3Dtok-root',
        'https://novnc.public.example.com',
      ),
    ).toBe('https://novnc.public.example.com/vnc_lite.html?path=%3Ftoken%3Dtok-root');
    expect(
      rewriteNoVncConsoleUrl(
        'http://10.211.55.50:6080/vnc_auto.html?token=tok-root',
        'https://novnc.public.example.com/',
      ),
    ).toBe('https://novnc.public.example.com/vnc_auto.html?token=tok-root');

    expect(() =>
      sanitizeOpenStackProviderConfig({
        authUrl: 'https://keystone.lab.local:5000/v3',
        authType: 'password',
      }),
    ).toThrow('projectId or projectName');

    expect(() =>
      sanitizeOpenStackProviderConfig({
        authUrl: 'https://keystone.lab.local:5000/v3',
        authType: 'application_credential',
        caCert: 'not-a-pem-cert',
      }),
    ).toThrow('PEM certificate');
  });
});

describe('OpenStackClient Keystone v3 auth, caching, catalog, and service methods', () => {
  beforeEach(() => {
    clearOpenStackTokenCache();
  });

  afterEach(() => {
    clearOpenStackTokenCache();
    jest.restoreAllMocks();
  });

  it('authenticates with application_credential, caches token, and renews 60s before expiry', async () => {
    const fetchMock = jest
      .fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(tokenResponse({ token: 'tok-1', expiresInMs: 300_000 }))
      .mockResolvedValueOnce(jsonResponse({ availabilityZoneInfo: [{ zoneName: 'nova', zoneState: { available: true } }] }))
      .mockResolvedValueOnce(jsonResponse({ availabilityZoneInfo: [{ zoneName: 'nova', zoneState: { available: true } }] }));

    const client = new OpenStackClient({
      authUrl: 'https://keystone.lab.local:5000',
      authType: 'application_credential',
      accessKeyId: 'app-cred-id-1',
      accessKeySecret: 'app-cred-secret-1',
      regionId: 'RegionOne',
      fetchImpl: fetchMock,
    });

    const zones1 = await client.listAvailabilityZones();
    const zones2 = await client.listAvailabilityZones();
    expect(zones1).toEqual([{ zoneName: 'nova', available: true }]);
    expect(zones2).toEqual([{ zoneName: 'nova', available: true }]);
    // Auth called only once for both calls
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [authUrl, authInit] = fetchMock.mock.calls[0];
    expect(authUrl).toBe('https://keystone.lab.local:5000/v3/auth/tokens');
    expect(JSON.parse(String(authInit?.body))).toEqual({
      auth: {
        identity: {
          methods: ['application_credential'],
          application_credential: { id: 'app-cred-id-1', secret: 'app-cred-secret-1' },
        },
      },
    });

    // Near-expiry token (30s left <= 60s lead) forces renewal
    clearOpenStackTokenCache();
    const renewFetch = jest
      .fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(tokenResponse({ token: 'tok-short', expiresInMs: 30_000 }))
      .mockResolvedValueOnce(tokenResponse({ token: 'tok-renewed', expiresInMs: 3600_000 }));
    const renewClient = new OpenStackClient({
      authUrl: 'https://keystone.lab.local:5000/v3',
      authType: 'application_credential',
      accessKeyId: 'app-cred-id-1',
      accessKeySecret: 'app-cred-secret-1',
      fetchImpl: renewFetch,
    });
    const first = await renewClient.authenticate();
    const second = await renewClient.authenticate();
    expect(first.token).toBe('tok-short');
    expect(second.token).toBe('tok-renewed');
    expect(renewFetch).toHaveBeenCalledTimes(2);
  });

  it('authenticates with password + domain/project scope and supports internal endpoint interface', async () => {
    const fetchMock = jest
      .fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(tokenResponse({ token: 'tok-pwd' }))
      .mockResolvedValueOnce(jsonResponse({ limits: { absolute: { maxTotalCores: 64, totalCoresUsed: 8, maxTotalRAMSize: 131072, totalRAMUsed: 16384, maxTotalInstances: 50, totalInstancesUsed: 4 } } }));

    const client = new OpenStackClient({
      authUrl: 'https://keystone.regionone.local:5000/v3',
      authType: 'password',
      accessKeyId: 'admin-user',
      accessKeySecret: 'super-secret-pwd',
      projectName: 'cyber-range-lab',
      userDomainName: 'CorpDomain',
      projectDomainName: 'ProjectDomain',
      regionId: 'RegionOne',
      endpointInterface: 'internal',
      fetchImpl: fetchMock,
    });

    const limits = await client.getComputeLimits();
    expect(limits).toMatchObject({ maxTotalCores: 64, totalCoresUsed: 8, maxTotalInstances: 50 });

    const authBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(authBody).toEqual({
      auth: {
        identity: {
          methods: ['password'],
          password: {
            user: { name: 'admin-user', domain: { name: 'CorpDomain' }, password: 'super-secret-pwd' },
          },
        },
        scope: {
          project: { name: 'cyber-range-lab', domain: { name: 'ProjectDomain' } },
        },
      },
    });
    expect(String(fetchMock.mock.calls[1][0])).toBe('http://nova-int.regionone.local:8774/v2.1/limits');
  });

  it('falls back to service catalog regions when GET /v3/regions returns 403 and validates credentials', async () => {
    const fetchMock = jest
      .fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(tokenResponse({ catalog: buildCatalog('RegionOne', ['RegionTwo']) }))
      .mockResolvedValueOnce(jsonResponse({ error: { code: 403, title: 'Forbidden', message: 'Not admin' } }, 403));

    const client = new OpenStackClient({
      authUrl: 'https://keystone.lab.local:5000/v3',
      authType: 'application_credential',
      accessKeyId: 'app-id',
      accessKeySecret: 'app-secret',
      fetchImpl: fetchMock,
    });

    const result = await client.validateCredentials();
    expect(result.valid).toBe(true);
    expect(result.projectId).toBe(PROJECT_ID);
    expect(result.regions).toEqual(['RegionOne', 'RegionTwo']);
    expect(result.accountUid).toBe(buildOpenStackAccountUid('https://keystone.lab.local:5000/v3', PROJECT_ID));
  });

  it('retries idempotent GET on 429/503 and evicts token on 401, while never retrying POST on 503 or leaking secrets', async () => {
    const fetchMock = jest
      .fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(tokenResponse({ token: 'tok-stale' }))
      // First GET returns 401 -> evicts token, re-authenticates
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Token expired' } }, 401))
      .mockResolvedValueOnce(tokenResponse({ token: 'tok-fresh' }))
      // Next GET returns 429 -> retries
      .mockResolvedValueOnce(jsonResponse({ message: 'Too Many Requests' }, 429))
      // Next GET returns 503 -> retries
      .mockResolvedValueOnce(jsonResponse({ message: 'Service Unavailable' }, 503))
      // Finally succeeds
      .mockResolvedValueOnce(jsonResponse({ server: { id: SERVER_UUID, name: 'vm-1', status: 'ACTIVE', addresses: {}, metadata: {} } }));

    const client = new OpenStackClient({
      authUrl: 'https://keystone.regionone.local:5000/v3',
      authType: 'application_credential',
      accessKeyId: 'id-1',
      accessKeySecret: 'very-sensitive-secret-value',
      regionId: 'RegionOne',
      maxRetries: 3,
      fetchImpl: fetchMock,
    });

    const server = await client.getServer(SERVER_UUID);
    expect(server).toMatchObject({ id: SERVER_UUID, name: 'vm-1', status: 'ACTIVE' });
    expect(fetchMock).toHaveBeenCalledTimes(6);

    // Non-idempotent POST must NOT retry on 503 and must scrub secrets from error messages
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ message: 'failed with very-sensitive-secret-value' }, 503),
    );
    const err = await client.serverAction(SERVER_UUID, 'os-start').catch((e) => e);
    expect(err).toBeInstanceOf(OpenStackRequestError);
    expect(err.status).toBe(503);
    expect(err.message).not.toContain('very-sensitive-secret-value');
    expect(fetchMock).toHaveBeenCalledTimes(7);
  });

  it('covers Nova compute operations: flavors, servers, actions, createServerImage (2.45 + Location fallback), noVNC, attachments, delete', async () => {
    const fetchMock = jest
      .fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(tokenResponse())
      // listFlavors page 1 + page 2
      .mockResolvedValueOnce(
        jsonResponse({
          flavors: [{ id: 'flv-1', name: 'm1.small', vcpus: 2, ram: 4096, disk: 40, 'os-flavor-access:is_public': true }],
          flavors_links: [{ rel: 'next', href: 'https://nova.regionone.local:8774/v2.1/flavors/detail?marker=flv-1' }],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          flavors: [{ id: 'flv-2', name: 'm1.medium', vcpus: 4, ram: 8192, disk: 80 }],
        }),
      )
      // listServers
      .mockResolvedValueOnce(
        jsonResponse({
          servers: [
            {
              id: SERVER_UUID,
              name: 'range-host-1',
              status: 'ACTIVE',
              'OS-EXT-STS:vm_state': 'active',
              'OS-EXT-AZ:availability_zone': 'nova',
              addresses: { private: [{ addr: '10.0.0.10', version: 4, 'OS-EXT-IPS:type': 'fixed' }] },
              metadata: { RangeInstanceId: 'inst-1' },
            },
          ],
        }),
      )
      // serverAction reboot HARD
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      // serverAction rebuild
      .mockResolvedValueOnce(jsonResponse({ server: { id: SERVER_UUID } }, 202))
      // createServerImage JSON image_id (microversion >= 2.45)
      .mockResolvedValueOnce(jsonResponse({ image_id: IMAGE_UUID }, 202))
      // createServerImage Location fallback (older microversion)
      .mockResolvedValueOnce(
        new Response(null, { status: 202, headers: { Location: `https://glance.regionone.local:9292/v2/images/${IMAGE_UUID}` } }),
      )
      // createNoVncConsole
      .mockResolvedValueOnce(
        jsonResponse({
          remote_console: { protocol: 'vnc', type: 'novnc', url: 'http://10.10.0.5:6080/vnc_auto.html?token=xyz' },
        }),
      )
      // listServerVolumeAttachments
      .mockResolvedValueOnce(
        jsonResponse({
          volumeAttachments: [{ id: 'att-1', volumeId: VOLUME_UUID, serverId: SERVER_UUID, device: '/dev/vda', delete_on_termination: true }],
        }),
      )
      // deleteServer (404 ignored)
      .mockResolvedValueOnce(jsonResponse({ itemNotFound: { message: 'Not found' } }, 404));

    const client = new OpenStackClient({
      authUrl: 'https://keystone.regionone.local:5000/v3',
      authType: 'application_credential',
      accessKeyId: 'app-id',
      accessKeySecret: 'app-secret',
      regionId: 'RegionOne',
      novncPublicBaseUrl: 'https://vnc.campus.edu/novnc',
      fetchImpl: fetchMock,
    });

    const flavors = await client.listFlavors();
    expect(flavors.map((f) => f.name)).toEqual(['m1.small', 'm1.medium']);

    const servers = await client.listServers({ status: 'ACTIVE' });
    expect(servers[0]).toMatchObject({ id: SERVER_UUID, availabilityZone: 'nova', metadata: { RangeInstanceId: 'inst-1' } });
    expect(servers[0].addresses.private[0]).toMatchObject({ addr: '10.0.0.10', type: 'fixed' });

    await client.serverAction(SERVER_UUID, 'reboot', { rebootType: 'HARD' });
    expect(JSON.parse(String(fetchMock.mock.calls[4][1]?.body))).toEqual({ reboot: { type: 'HARD' } });

    await client.serverAction(SERVER_UUID, 'rebuild', { rebuild: { imageRef: IMAGE_UUID, adminPass: 'P@ss1234' } });
    expect(JSON.parse(String(fetchMock.mock.calls[5][1]?.body))).toEqual({
      rebuild: { imageRef: IMAGE_UUID, adminPass: 'P@ss1234' },
    });

    const snap1 = await client.createServerImage(SERVER_UUID, { name: 'packed-1' });
    expect(snap1.imageId).toBe(IMAGE_UUID);
    expect(new Headers(fetchMock.mock.calls[6][1]?.headers).get('OpenStack-API-Version')).toBe('compute 2.45');

    const snap2 = await client.createServerImage(SERVER_UUID, { name: 'packed-2' });
    expect(snap2.imageId).toBe(IMAGE_UUID);

    const consoleInfo = await client.createNoVncConsole(SERVER_UUID);
    expect(consoleInfo.url).toBe(
      'https://vnc.campus.edu/novnc/vnc_auto.html?token=xyz&path=novnc%2Fwebsockify%3Ftoken%3Dxyz',
    );
    expect(new Headers(fetchMock.mock.calls[8][1]?.headers).get('OpenStack-API-Version')).toBe('compute 2.6');

    const attachments = await client.listServerVolumeAttachments(SERVER_UUID);
    expect(attachments).toEqual([
      { id: 'att-1', volumeId: VOLUME_UUID, serverId: SERVER_UUID, device: '/dev/vda', deleteOnTermination: true, tag: null },
    ]);

    await expect(client.deleteServer(SERVER_UUID, { ignoreNotFound: true })).resolves.toBeUndefined();
  });

  it('covers Neutron network listing, extension checks, and deletion helpers', async () => {
    const fetchMock = jest
      .fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(jsonResponse({ networks: [{ id: EXT_NET_UUID, name: 'external-net', 'router:external': true, subnets: ['sub-1'], tags: ['edge'] }] }))
      .mockResolvedValueOnce(jsonResponse({ subnets: [{ id: 'sub-1', name: 'dmz-sub', network_id: 'net-1', cidr: '10.0.10.0/24', ip_version: 4, gateway_ip: '10.0.10.1', dns_nameservers: ['223.5.5.5'] }] }))
      .mockResolvedValueOnce(jsonResponse({ ports: [{ id: 'port-1', name: 'p1', network_id: 'net-1', fixed_ips: [{ subnet_id: 'sub-1', ip_address: '10.0.10.10' }], security_groups: ['sg-1'] }] }))
      .mockResolvedValueOnce(jsonResponse({ routers: [{ id: 'rtr-1', name: 'r1', external_gateway_info: { network_id: EXT_NET_UUID, enable_snat: true } }] }))
      .mockResolvedValueOnce(jsonResponse({ floatingips: [{ id: 'fip-1', floating_ip_address: '198.51.100.10', floating_network_id: EXT_NET_UUID, status: 'ACTIVE' }] }))
      .mockResolvedValueOnce(jsonResponse({ port_forwardings: [{ id: 'pf-1', protocol: 'tcp', internal_ip_address: '10.0.10.10', internal_port: 22, internal_port_id: 'port-1', external_port: 2222 }] }))
      .mockResolvedValueOnce(jsonResponse({ security_groups: [{ id: 'sg-1', name: 'default', security_group_rules: [] }] }))
      .mockResolvedValueOnce(jsonResponse({ extension: { alias: 'floating-ip-port-forwarding' } }))
      .mockResolvedValueOnce(jsonResponse({ NeutronError: { type: 'ExtensionNotFound', message: 'missing' } }, 404))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(jsonResponse({ id: 'rtr-1' }, 200))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const client = new OpenStackClient({
      authUrl: 'https://keystone.regionone.local:5000/v3',
      authType: 'application_credential',
      accessKeyId: 'app-id',
      accessKeySecret: 'app-secret',
      regionId: 'RegionOne',
      fetchImpl: fetchMock,
    });

    const extNets = await client.listExternalNetworks();
    expect(extNets[0]).toMatchObject({ id: EXT_NET_UUID, name: 'external-net', external: true });
    expect(String(fetchMock.mock.calls[1][0])).toContain('/v2.0/networks?router%3Aexternal=true');

    expect((await client.listSubnets())[0]).toMatchObject({ id: 'sub-1', cidr: '10.0.10.0/24', dnsNameservers: ['223.5.5.5'] });
    expect((await client.listPorts())[0].fixedIps).toEqual([{ subnetId: 'sub-1', ipAddress: '10.0.10.10' }]);
    expect((await client.listRouters())[0].externalGatewayInfo?.networkId).toBe(EXT_NET_UUID);
    expect((await client.listFloatingIps())[0].floatingIpAddress).toBe('198.51.100.10');
    expect((await client.listPortForwardings('fip-1'))[0]).toMatchObject({ id: 'pf-1', externalPort: 2222, internalPort: 22 });
    expect((await client.listSecurityGroups())[0].id).toBe('sg-1');

    expect(await client.hasExtension('floating-ip-port-forwarding')).toBe(true);
    expect(await client.hasExtension('nonexistent-ext')).toBe(false);

    await client.deletePortForwarding('fip-1', 'pf-1');
    await client.removeRouterInterface('rtr-1', { subnetId: 'sub-1' });
    await client.deleteFloatingIp('fip-1');
  });

  it('covers Glance v2 pagination, image creation, streaming upload, and Cinder v3 volume/snapshot methods', async () => {
    const fetchMock = jest
      .fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(tokenResponse())
      // listImages page 1 + page 2
      .mockResolvedValueOnce(
        jsonResponse({
          images: [{ id: IMAGE_UUID, name: 'ubuntu-22.04', status: 'active', visibility: 'public', disk_format: 'qcow2', min_disk: 20 }],
          next: '/v2/images?marker=' + IMAGE_UUID,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          images: [{ id: '660e8400-e29b-41d4-a716-446655440099', name: 'kali-2025', status: 'active', visibility: 'private' }],
        }),
      )
      // getImage 404 -> null
      .mockResolvedValueOnce(jsonResponse({ message: 'Not Found' }, 404))
      // createImageRecord
      .mockResolvedValueOnce(
        jsonResponse({ id: IMAGE_UUID, name: 'custom-vm', status: 'queued', disk_format: 'qcow2', container_format: 'bare' }, 201),
      )
      // uploadImageDataStream
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      // deleteImage
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      // Cinder getVolume, listVolumes, listSnapshots, getSnapshot, deleteSnapshot, deleteVolume
      .mockResolvedValueOnce(jsonResponse({ volume: { id: VOLUME_UUID, name: 'sys-vol', status: 'in-use', size: 40, bootable: 'true', attachments: [{ server_id: SERVER_UUID, device: '/dev/vda' }] } }))
      .mockResolvedValueOnce(jsonResponse({ volumes: [{ id: VOLUME_UUID, name: 'sys-vol', status: 'available', size: 40 }] }))
      .mockResolvedValueOnce(jsonResponse({ snapshots: [{ id: SNAPSHOT_UUID, name: 'snap-1', status: 'available', volume_id: VOLUME_UUID, size: 40 }] }))
      .mockResolvedValueOnce(jsonResponse({ snapshot: { id: SNAPSHOT_UUID, name: 'snap-1', status: 'available', volume_id: VOLUME_UUID, size: 40 } }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }));

    const client = new OpenStackClient({
      authUrl: 'https://keystone.regionone.local:5000/v3',
      authType: 'application_credential',
      accessKeyId: 'app-id',
      accessKeySecret: 'app-secret',
      regionId: 'RegionOne',
      fetchImpl: fetchMock,
    });

    const images = await client.listImages({ status: 'active' });
    expect(images).toHaveLength(2);
    expect(images[0]).toMatchObject({ id: IMAGE_UUID, name: 'ubuntu-22.04', minDisk: 20 });

    expect(await client.getImage(IMAGE_UUID)).toBeNull();

    const created = await client.createImageRecord({ name: 'custom-vm', diskFormat: 'qcow2', minDisk: 20, osType: 'linux' });
    expect(created.status).toBe('queued');

    async function* chunks() {
      yield Buffer.from('qcow2-part-1');
      yield Buffer.from('qcow2-part-2');
    }
    await client.uploadImageDataStream(IMAGE_UUID, chunks(), { contentLength: 24 });
    const uploadCall = fetchMock.mock.calls[5];
    expect(uploadCall[0]).toBe(`https://glance.regionone.local:9292/v2/images/${IMAGE_UUID}/file`);
    expect(new Headers(uploadCall[1]?.headers).get('Content-Type')).toBe('application/octet-stream');

    await client.deleteImage(IMAGE_UUID);

    const vol = await client.getVolume(VOLUME_UUID);
    expect(vol).toMatchObject({ id: VOLUME_UUID, bootable: true, size: 40 });
    expect((await client.listVolumes())[0].id).toBe(VOLUME_UUID);
    expect((await client.listSnapshots({ volumeId: VOLUME_UUID }))[0].id).toBe(SNAPSHOT_UUID);
    expect((await client.getSnapshot(SNAPSHOT_UUID))?.volumeId).toBe(VOLUME_UUID);
    await client.deleteSnapshot(SNAPSHOT_UUID);
    await client.deleteVolume(VOLUME_UUID, { cascade: true });
    expect(String(fetchMock.mock.calls[12][0])).toContain(`volumes/${VOLUME_UUID}?cascade=true`);
  });

  it('P0-1: blocks cross-origin, protocol-downgrade, and credential-bearing pagination next links', async () => {
    const crossOriginFetch = jest
      .fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(
        jsonResponse({
          images: [{ id: IMAGE_UUID, name: 'u1', status: 'active' }],
          next: 'https://attacker.evil.example/steal-token',
        }),
      );
    const client = new OpenStackClient({
      authUrl: 'https://keystone.regionone.local:5000/v3',
      authType: 'application_credential',
      accessKeyId: 'app-id',
      accessKeySecret: 'app-secret',
      regionId: 'RegionOne',
      fetchImpl: crossOriginFetch,
    });
    await expect(client.listImages()).rejects.toMatchObject({
      status: 502,
      code: 'UNTRUSTED_PAGINATION_URL',
    });
    // Must never send X-Auth-Token to attacker host (only 1 auth + 1 page-1 call)
    expect(crossOriginFetch).toHaveBeenCalledTimes(2);

    clearOpenStackTokenCache();
    const downgradeFetch = jest
      .fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(
        jsonResponse({
          flavors: [{ id: 'flv-1', name: 'm1.small', vcpus: 2, ram: 4096, disk: 40 }],
          flavors_links: [{ rel: 'next', href: 'http://nova.regionone.local:8774/v2.1/flavors/detail?marker=flv-1' }],
        }),
      );
    const downgradeClient = new OpenStackClient({
      authUrl: 'https://keystone.regionone.local:5000/v3',
      authType: 'application_credential',
      accessKeyId: 'app-id',
      accessKeySecret: 'app-secret',
      regionId: 'RegionOne',
      fetchImpl: downgradeFetch,
    });
    await expect(downgradeClient.listFlavors()).rejects.toMatchObject({
      status: 502,
      code: 'UNTRUSTED_PAGINATION_URL',
    });
    expect(downgradeFetch).toHaveBeenCalledTimes(2);

    clearOpenStackTokenCache();
    const credLinkFetch = jest
      .fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(
        jsonResponse({
          servers: [{ id: SERVER_UUID, name: 'vm-1', status: 'ACTIVE', addresses: {}, metadata: {} }],
          servers_links: [{ rel: 'next', href: 'https://user:pass@nova.regionone.local:8774/v2.1/servers/detail?marker=1' }],
        }),
      );
    const credClient = new OpenStackClient({
      authUrl: 'https://keystone.regionone.local:5000/v3',
      authType: 'application_credential',
      accessKeyId: 'app-id',
      accessKeySecret: 'app-secret',
      regionId: 'RegionOne',
      fetchImpl: credLinkFetch,
    });
    await expect(credClient.listServers()).rejects.toMatchObject({
      status: 502,
      code: 'UNTRUSTED_PAGINATION_URL',
    });
    expect(credLinkFetch).toHaveBeenCalledTimes(2);
  });

  it('P1-1: scrubs active session token and rebuild adminPass from errors and constrains error.code', async () => {
    const secretToken = 'tok-live-secret-987654';
    const adminPass = 'RebuildAdminP@ss!99';
    const fetchMock = jest
      .fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(tokenResponse({ token: secretToken }))
      .mockResolvedValueOnce(
        jsonResponse(
          {
            'bad<injected>code with spaces': {
              message: `Failed for token ${secretToken} with pass ${adminPass}`,
            },
          },
          400,
        ),
      );

    const client = new OpenStackClient({
      authUrl: 'https://keystone.regionone.local:5000/v3',
      authType: 'application_credential',
      accessKeyId: 'app-id',
      accessKeySecret: 'app-secret',
      regionId: 'RegionOne',
      fetchImpl: fetchMock,
    });

    const err = await client
      .serverAction(SERVER_UUID, 'rebuild', { rebuild: { imageRef: IMAGE_UUID, adminPass } })
      .catch((e) => e);
    expect(err).toBeInstanceOf(OpenStackRequestError);
    expect(err.code).toBe('HTTP_400');
    expect(err.message).not.toContain(secretToken);
    expect(err.message).not.toContain(adminPass);
  });

  it('P1-3: blocks silent HTTPS to HTTP catalog endpoint downgrade and invalid catalog URLs', async () => {
    const httpOnlyCatalog = [
      {
        type: 'compute',
        name: 'nova',
        endpoints: [
          { interface: 'internal', region_id: 'RegionOne', region: 'RegionOne', url: 'http://nova-int.regionone.local:8774/v2.1' },
        ],
      },
      {
        type: 'network',
        name: 'neutron',
        endpoints: [
          { interface: 'public', region_id: 'RegionOne', region: 'RegionOne', url: 'https://user:pass@neutron.regionone.local:9696' },
          { interface: 'public', region_id: 'RegionOne', region: 'RegionOne', url: 'http://169.254.169.254/latest' },
        ],
      },
    ];
    const fetchMock = jest
      .fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(tokenResponse({ catalog: httpOnlyCatalog }));

    const client = new OpenStackClient({
      authUrl: 'https://keystone.regionone.local:5000/v3',
      authType: 'application_credential',
      accessKeyId: 'app-id',
      accessKeySecret: 'app-secret',
      regionId: 'RegionOne',
      fetchImpl: fetchMock,
    });

    await expect(client.listAvailabilityZones()).rejects.toMatchObject({
      status: 502,
      code: 'INSECURE_ENDPOINT_DOWNGRADE',
    });
    await expect(client.listExternalNetworks()).rejects.toMatchObject({
      status: 404,
      code: 'ENDPOINT_NOT_FOUND',
    });
  });

  it('P1-5: does not retry Keystone 401 authentication failure and avoids evicting a concurrently refreshed token', async () => {
    const auth401Fetch = jest
      .fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValue(jsonResponse({ error: { code: 401, title: 'Unauthorized', message: 'Bad credentials' } }, 401));
    const badClient = new OpenStackClient({
      authUrl: 'https://keystone.regionone.local:5000/v3',
      authType: 'application_credential',
      accessKeyId: 'bad-id',
      accessKeySecret: 'bad-secret',
      regionId: 'RegionOne',
      fetchImpl: auth401Fetch,
    });

    await expect(badClient.listAvailabilityZones()).rejects.toMatchObject({
      status: 401,
      operation: 'authenticate',
    });
    // Must only call Keystone once (no futile retry on auth 401)
    expect(auth401Fetch).toHaveBeenCalledTimes(1);

    // Concurrent 401 does not wipe a freshly refreshed token
    clearOpenStackTokenCache();
    let authCalls = 0;
    const concurrentFetch = jest.fn<Promise<Response>, Parameters<typeof fetch>>(async (url, init) => {
      const target = String(url);
      if (target.endsWith('/auth/tokens')) {
        authCalls += 1;
        return tokenResponse({ token: `tok-gen-${authCalls}` });
      }
      const tokenHeader = new Headers(init?.headers).get('X-Auth-Token');
      if (tokenHeader === 'tok-gen-1') {
        return jsonResponse({ error: { message: 'expired' } }, 401);
      }
      return jsonResponse({ availabilityZoneInfo: [{ zoneName: 'nova', zoneState: { available: true } }] });
    });

    const concurrentClient = new OpenStackClient({
      authUrl: 'https://keystone.regionone.local:5000/v3',
      authType: 'application_credential',
      accessKeyId: 'app-id',
      accessKeySecret: 'app-secret',
      regionId: 'RegionOne',
      fetchImpl: concurrentFetch,
    });

    const [z1, z2] = await Promise.all([
      concurrentClient.listAvailabilityZones(),
      concurrentClient.listAvailabilityZones(),
    ]);
    expect(z1).toEqual([{ zoneName: 'nova', available: true }]);
    expect(z2).toEqual([{ zoneName: 'nova', available: true }]);
    // At most 2 auth calls (initial + single refresh, never wiped into a 3rd)
    expect(authCalls).toBe(2);
  });

  it('P1-2: nodeTlsRequest enforces total timeout and destroys upload stream cleanly', async () => {
    const server = http.createServer((_req, _res) => {
      // Intentionally never respond to exercise total request timeout + upload stream cleanup.
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    const uploadStream = new Readable({
      read() {
        // Keep stream open until destroyed by timeout
      },
    });

    try {
      await expect(
        nodeTlsRequest({
          url: `http://127.0.0.1:${port}/upload`,
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: uploadStream,
          timeoutMs: 80,
          insecure: false,
        }),
      ).rejects.toThrow('timed out');
      expect(uploadStream.destroyed).toBe(true);
    } finally {
      uploadStream.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('sorts listFlavors ascending by vcpus -> ram -> disk -> name across all 9 standard tiers', async () => {
    const scrambled = [
      { id: 'u1', name: 'cr.16c32g', vcpus: 16, ram: 32768, disk: 100 },
      { id: 'u2', name: 'cr.2c4g', vcpus: 2, ram: 4096, disk: 40 },
      { id: 'u3', name: 'cr.4c16g', vcpus: 4, ram: 16384, disk: 60 },
      { id: 'u4', name: 'cr.1c2g', vcpus: 1, ram: 2048, disk: 20 },
      { id: 'u5', name: 'cr.8c16g', vcpus: 8, ram: 16384, disk: 80 },
      { id: 'u6', name: 'cr.4c4g', vcpus: 4, ram: 4096, disk: 40 },
      { id: 'u7', name: 'cr.1c1g', vcpus: 1, ram: 1024, disk: 10 },
      { id: 'u8', name: 'cr.4c8g', vcpus: 4, ram: 8192, disk: 60 },
      { id: 'u9', name: 'cr.2c2g', vcpus: 2, ram: 2048, disk: 20 },
    ];
    const fetchMock = jest
      .fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(jsonResponse({ flavors: scrambled }));

    const client = new OpenStackClient({
      authUrl: 'https://keystone.regionone.local:5000/v3',
      authType: 'application_credential',
      accessKeyId: 'app-id',
      accessKeySecret: 'app-secret',
      regionId: 'RegionOne',
      fetchImpl: fetchMock,
    });

    const flavors = await client.listFlavors('RegionOne');
    expect(flavors.map((f) => f.name)).toEqual([
      'cr.1c1g',
      'cr.1c2g',
      'cr.2c2g',
      'cr.2c4g',
      'cr.4c4g',
      'cr.4c8g',
      'cr.4c16g',
      'cr.8c16g',
      'cr.16c32g',
    ]);
    expect(await client.hasService('volumev3', 'RegionOne')).toBe(true);
  });

  it('sends Compute API microversion 2.93 on rebuild for BFV support and falls back cleanly on 406', async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    const fetchMock = jest
      .fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(tokenResponse())
      .mockImplementationOnce(async (_input, init) => {
        seenHeaders.push({ ...(init?.headers as Record<string, string>) });
        return jsonResponse({ computeFault: { message: 'Version 2.93 is not supported' } }, 406);
      })
      .mockImplementationOnce(async (_input, init) => {
        seenHeaders.push({ ...(init?.headers as Record<string, string>) });
        return new Response(null, { status: 202 });
      });

    const client = new OpenStackClient({
      authUrl: 'https://keystone.regionone.local:5000/v3',
      authType: 'application_credential',
      accessKeyId: 'app-id',
      accessKeySecret: 'app-secret',
      regionId: 'RegionOne',
      fetchImpl: fetchMock,
    });

    await client.serverAction(
      SERVER_UUID,
      'rebuild',
      { rebuild: { imageRef: IMAGE_UUID, userData: '#cloud-config\n' } },
      'RegionOne',
    );
    expect(seenHeaders[0]?.['OpenStack-API-Version']).toBe('compute 2.93');
    expect(seenHeaders[1]?.['OpenStack-API-Version']).toBe('compute 2.57');
  });

  it('redacts secrets straddling the snippet truncation boundary before slicing', () => {
    const secret = 'SUPER_SECRET_CREDENTIAL_VALUE';
    const raw = `${'x'.repeat(295)}${secret} trailing`;
    const snippet = sanitizeOpenStackErrorSnippet(raw, [secret], 300);
    expect(snippet.length).toBeLessThanOrEqual(300);
    expect(snippet).not.toContain('SUPER');
    expect(snippet).toContain('***');
  });
});
