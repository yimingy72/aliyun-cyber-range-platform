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
import { OpenStackSwiftClient } from '../src/admin/openstack-swift-client';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import {
  buildOpenStackAccountUid,
  isOpenStackIdentifier,
  isOpenStackUuidV4,
  normalizeOpenStackAuthUrl,
  rewriteNoVncConsoleUrl,
  sanitizeOpenStackProviderConfig,
} from '../src/admin/openstack-types';
import { isRegionId, isZoneId } from '../src/admin/cloud-region-discovery';
import { OS_IDS } from './support/openstack-harness';

const PROJECT_ID = OS_IDS.projectId;
const SERVER_UUID = OS_IDS.serverId;
const IMAGE_UUID = OS_IDS.imageId;
const VOLUME_UUID = '770e8400-e29b-41d4-a716-446655440002';
const SNAPSHOT_UUID = '880e8400-e29b-41d4-a716-446655440003';
const EXT_NET_UUID = OS_IDS.extNetId;

function buildCatalog(region = 'RegionOne', extraRegions: string[] = []) {
  const regions = [region, ...extraRegions];
  const ep = (r: string, url: string, iface = 'public') => ({ interface: iface, region_id: r, region: r, url });
  return [
    { type: 'identity', name: 'keystone', endpoints: regions.flatMap((r) => [ep(r, `https://keystone.${r.toLowerCase()}.local:5000/v3`), ep(r, `http://keystone-int.${r.toLowerCase()}.local:5000/v3`, 'internal')]) },
    { type: 'compute', name: 'nova', endpoints: regions.flatMap((r) => [ep(r, `https://nova.${r.toLowerCase()}.local:8774/v2.1`), ep(r, `http://nova-int.${r.toLowerCase()}.local:8774/v2.1`, 'internal')]) },
    { type: 'network', name: 'neutron', endpoints: regions.map((r) => ep(r, `https://neutron.${r.toLowerCase()}.local:9696`)) },
    { type: 'image', name: 'glance', endpoints: regions.map((r) => ep(r, `https://glance.${r.toLowerCase()}.local:9292`)) },
    { type: 'block-storage', name: 'cinderv3', endpoints: regions.map((r) => ep(r, `https://cinder.${r.toLowerCase()}.local:8776/v3/${PROJECT_ID}`)) },
  ];
}

const tokenResponse = (opts: { token?: string; expiresInMs?: number; projectId?: string; projectName?: string; catalog?: ReturnType<typeof buildCatalog> } = {}) =>
  new Response(
    JSON.stringify({
      token: {
        issued_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + (opts.expiresInMs ?? 3600_000)).toISOString(),
        project: { id: opts.projectId ?? PROJECT_ID, name: opts.projectName ?? 'cyber-range-lab' },
        user: { id: 'user-1', name: 'range-operator' },
        catalog: opts.catalog ?? buildCatalog(),
      },
    }),
    { status: 201, headers: { 'Content-Type': 'application/json', 'X-Subject-Token': opts.token ?? 'tok-initial-123', 'x-openstack-request-id': 'req-auth-1' } },
  );

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { ...(status === 204 ? {} : { 'Content-Type': 'application/json' }), 'x-openstack-request-id': 'req-os-1', ...headers },
  });

const makeClient = (fetchImpl: typeof fetch, overrides: Record<string, unknown> = {}) =>
  new OpenStackClient({
    authUrl: 'https://keystone.regionone.local:5000/v3',
    authType: 'application_credential',
    accessKeyId: 'app-id',
    accessKeySecret: 'app-secret',
    regionId: 'RegionOne',
    fetchImpl,
    ...overrides,
  } as ConstructorParameters<typeof OpenStackClient>[0]);

describe('OpenStack types, identifiers, accountUid, and region/AZ validation', () => {
  it('validates UUIDv4/Keystone IDs, normalizes authUrl, relaxes OpenStack region/AZ, and sanitizes config + noVNC URLs', () => {
    expect(isOpenStackUuidV4(SERVER_UUID)).toBe(true);
    expect(isOpenStackUuidV4('550e8400-e29b-11d4-a716-446655440000')).toBe(false);
    expect(isOpenStackUuidV4(PROJECT_ID)).toBe(false);
    expect(isOpenStackIdentifier(SERVER_UUID)).toBe(true);
    expect(isOpenStackIdentifier(PROJECT_ID)).toBe(true);
    expect(isOpenStackIdentifier('not-a-uuid')).toBe(false);

    const a1 = buildOpenStackAccountUid('https://OS-A.example.com:443/v3/', PROJECT_ID.toUpperCase());
    expect(a1).toBe(buildOpenStackAccountUid('https://os-a.example.com/v3', PROJECT_ID));
    expect(a1).toBe(buildOpenStackAccountUid('https://os-a.example.com', PROJECT_ID));
    expect(a1).not.toBe(buildOpenStackAccountUid('https://os-b.example.com/v3', PROJECT_ID));
    expect(a1).toBe(`${createHash('sha256').update('https://os-a.example.com/v3').digest('hex').slice(0, 8)}:${PROJECT_ID.toLowerCase()}`);

    expect(() => normalizeOpenStackAuthUrl('ftp://bad.local/v3')).toThrow('http or https');
    expect(() => normalizeOpenStackAuthUrl('https://user:pass@os.local/v3')).toThrow('credentials');
    expect(() => normalizeOpenStackAuthUrl('https://os.local/v3?foo=bar')).toThrow('query');
    expect(() => normalizeOpenStackAuthUrl('http://169.254.169.254/v3')).toThrow('metadata');
    expect(() => rewriteNoVncConsoleUrl('javascript:alert(1)')).toThrow('http or https');

    expect(isRegionId('RegionOne', 'openstack')).toBe(true);
    expect(isRegionId('DC1_Lab.01:prod', 'openstack')).toBe(true);
    expect(isRegionId('RegionOne', 'alibaba_cloud')).toBe(false);
    expect(isRegionId('cn-hangzhou', 'alibaba_cloud')).toBe(true);
    expect(isZoneId('nova', 'RegionOne', 'openstack')).toBe(true);
    expect(isZoneId('az-compute-01', 'RegionOne', 'openstack')).toBe(true);
    expect(isZoneId('nova', 'cn-hangzhou', 'alibaba_cloud')).toBe(false);
    expect(isZoneId('cn-hangzhou-h', 'cn-hangzhou', 'alibaba_cloud')).toBe(true);

    const clean = sanitizeOpenStackProviderConfig({
      authUrl: 'https://keystone.lab.local:5000/v3/', authType: 'password', projectName: 'training', userDomainName: 'Default',
      projectDomainName: 'Default', externalNetworkId: EXT_NET_UUID, insecure: true,
      novncPublicBaseUrl: 'https://novnc.public.example.com/console/', dnsNameservers: ['223.5.5.5', '114.114.114.114'], bootFromVolume: true,
    });
    expect(clean).toMatchObject({ authUrl: 'https://keystone.lab.local:5000/v3', novncPublicBaseUrl: 'https://novnc.public.example.com/console', dnsNameservers: ['223.5.5.5', '114.114.114.114'] });

    const vncCases: Array<[string, string, string]> = [
      ['http://10.0.0.10:6080/vnc_auto.html?token=abc-123', 'https://novnc.public.example.com/console', 'https://novnc.public.example.com/console/vnc_auto.html?token=abc-123&path=console%2Fwebsockify%3Ftoken%3Dabc-123'],
      ['http://10.211.55.50:6080/vnc_lite.html?path=%3Ftoken%3D04fd0eb8-9b3c', 'https://localhost:8443/vnc-proxy', 'https://localhost:8443/vnc-proxy/vnc_lite.html?path=vnc-proxy%2F%3Ftoken%3D04fd0eb8-9b3c'],
      ['http://10.211.55.50:6080/vnc_lite.html?path=websockify%3Ftoken%3Dtok-1', 'https://range.school.edu/vnc-proxy/', 'https://range.school.edu/vnc-proxy/vnc_lite.html?path=vnc-proxy%2Fwebsockify%3Ftoken%3Dtok-1'],
      ['http://10.211.55.50:6080/vnc_lite.html?path=%2Fwebsockify%3Ftoken%3Dtok-2', 'https://range.school.edu/vnc-proxy', 'https://range.school.edu/vnc-proxy/vnc_lite.html?path=vnc-proxy%2Fwebsockify%3Ftoken%3Dtok-2'],
      ['https://localhost:8443/vnc-proxy/vnc_lite.html?path=vnc-proxy%2F%3Ftoken%3Dtok-3', 'https://localhost:8443/vnc-proxy', 'https://localhost:8443/vnc-proxy/vnc_lite.html?path=vnc-proxy%2F%3Ftoken%3Dtok-3'],
      ['http://10.211.55.50:6080/vnc_lite.html?path=%3Ftoken%3Dtok-root', 'https://novnc.public.example.com', 'https://novnc.public.example.com/vnc_lite.html?path=%3Ftoken%3Dtok-root'],
      ['http://10.211.55.50:6080/vnc_auto.html?token=tok-root', 'https://novnc.public.example.com/', 'https://novnc.public.example.com/vnc_auto.html?token=tok-root'],
    ];
    for (const [src, base, expected] of vncCases) expect(rewriteNoVncConsoleUrl(src, base)).toBe(expected);

    expect(() => sanitizeOpenStackProviderConfig({ authUrl: 'https://keystone.lab.local:5000/v3', authType: 'password' })).toThrow('projectId or projectName');
    expect(() => sanitizeOpenStackProviderConfig({ authUrl: 'https://keystone.lab.local:5000/v3', authType: 'application_credential', caCert: 'not-a-pem-cert' })).toThrow('PEM certificate');
  });
});

describe('OpenStackClient Keystone v3 auth, caching, catalog, and service methods', () => {
  beforeEach(() => clearOpenStackTokenCache());
  afterEach(() => { clearOpenStackTokenCache(); jest.restoreAllMocks(); });

  it('caches tokens, renews 60s before expiry, supports password + internal endpoint, and falls back to catalog regions on 403', async () => {
    const azBody = { availabilityZoneInfo: [{ zoneName: 'nova', zoneState: { available: true } }] };
    const fetchMock = jest.fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(tokenResponse({ token: 'tok-1', expiresInMs: 300_000 }))
      .mockResolvedValueOnce(jsonResponse(azBody))
      .mockResolvedValueOnce(jsonResponse(azBody));
    const client = makeClient(fetchMock, { authUrl: 'https://keystone.lab.local:5000', accessKeyId: 'app-cred-id-1', accessKeySecret: 'app-cred-secret-1' });
    expect(await client.listAvailabilityZones()).toEqual([{ zoneName: 'nova', available: true }]);
    expect(await client.listAvailabilityZones()).toEqual([{ zoneName: 'nova', available: true }]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0][0]).toBe('https://keystone.lab.local:5000/v3/auth/tokens');
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ auth: { identity: { methods: ['application_credential'], application_credential: { id: 'app-cred-id-1', secret: 'app-cred-secret-1' } } } });

    clearOpenStackTokenCache();
    const renewFetch = jest.fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(tokenResponse({ token: 'tok-short', expiresInMs: 30_000 }))
      .mockResolvedValueOnce(tokenResponse({ token: 'tok-renewed', expiresInMs: 3600_000 }));
    const renewClient = makeClient(renewFetch, { authUrl: 'https://keystone.lab.local:5000/v3' });
    expect((await renewClient.authenticate()).token).toBe('tok-short');
    expect((await renewClient.authenticate()).token).toBe('tok-renewed');

    // Password + internal endpoint
    clearOpenStackTokenCache();
    const pwdFetch = jest.fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(tokenResponse({ token: 'tok-pwd' }))
      .mockResolvedValueOnce(jsonResponse({ limits: { absolute: { maxTotalCores: 64, totalCoresUsed: 8, maxTotalRAMSize: 131072, totalRAMUsed: 16384, maxTotalInstances: 50, totalInstancesUsed: 4 } } }));
    const pwdClient = makeClient(pwdFetch, { authType: 'password', accessKeyId: 'admin-user', accessKeySecret: 'super-secret-pwd', projectName: 'cyber-range-lab', userDomainName: 'CorpDomain', projectDomainName: 'ProjectDomain', endpointInterface: 'internal' });
    expect(await pwdClient.getComputeLimits()).toMatchObject({ maxTotalCores: 64, totalCoresUsed: 8, maxTotalInstances: 50 });
    expect(JSON.parse(String(pwdFetch.mock.calls[0][1]?.body))).toEqual({ auth: { identity: { methods: ['password'], password: { user: { name: 'admin-user', domain: { name: 'CorpDomain' }, password: 'super-secret-pwd' } } }, scope: { project: { name: 'cyber-range-lab', domain: { name: 'ProjectDomain' } } } } });
    expect(String(pwdFetch.mock.calls[1][0])).toBe('http://nova-int.regionone.local:8774/v2.1/limits');

    // validateCredentials region fallback on 403
    clearOpenStackTokenCache();
    const valFetch = jest.fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(tokenResponse({ catalog: buildCatalog('RegionOne', ['RegionTwo']) }))
      .mockResolvedValueOnce(jsonResponse({ error: { code: 403, message: 'Not admin' } }, 403));
    const res = await makeClient(valFetch, { authUrl: 'https://keystone.lab.local:5000/v3', regionId: undefined }).validateCredentials();
    expect(res).toMatchObject({ valid: true, projectId: PROJECT_ID, regions: ['RegionOne', 'RegionTwo'], accountUid: buildOpenStackAccountUid('https://keystone.lab.local:5000/v3', PROJECT_ID) });
  });

  it('retries GET on 401/429/503, never retries POST/auth-401, scrubs secrets, and avoids evicting concurrently refreshed tokens', async () => {
    const fetchMock = jest.fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(tokenResponse({ token: 'tok-stale' }))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Token expired' } }, 401))
      .mockResolvedValueOnce(tokenResponse({ token: 'tok-fresh' }))
      .mockResolvedValueOnce(jsonResponse({ message: 'Too Many Requests' }, 429))
      .mockResolvedValueOnce(jsonResponse({ message: 'Service Unavailable' }, 503))
      .mockResolvedValueOnce(jsonResponse({ server: { id: SERVER_UUID, name: 'vm-1', status: 'ACTIVE', addresses: {}, metadata: {} } }))
      .mockResolvedValueOnce(jsonResponse({ message: 'failed with very-sensitive-secret-value' }, 503));
    const client = makeClient(fetchMock, { accessKeySecret: 'very-sensitive-secret-value', maxRetries: 3 });
    expect(await client.getServer(SERVER_UUID)).toMatchObject({ id: SERVER_UUID, name: 'vm-1', status: 'ACTIVE' });
    const postErr = await client.serverAction(SERVER_UUID, 'os-start').catch((e) => e);
    expect(postErr).toBeInstanceOf(OpenStackRequestError);
    expect(postErr.status).toBe(503);
    expect(postErr.message).not.toContain('very-sensitive-secret-value');
    expect(fetchMock).toHaveBeenCalledTimes(7);

    // No retry on Keystone 401
    clearOpenStackTokenCache();
    const auth401 = jest.fn<Promise<Response>, Parameters<typeof fetch>>().mockResolvedValue(jsonResponse({ error: { code: 401, message: 'Bad credentials' } }, 401));
    await expect(makeClient(auth401, { accessKeyId: 'bad' }).listAvailabilityZones()).rejects.toMatchObject({ status: 401, operation: 'authenticate' });
    expect(auth401).toHaveBeenCalledTimes(1);

    // Concurrent 401 does not wipe freshly refreshed token
    clearOpenStackTokenCache();
    let authCalls = 0;
    const concFetch = jest.fn<Promise<Response>, Parameters<typeof fetch>>(async (url, init) => {
      if (String(url).endsWith('/auth/tokens')) return tokenResponse({ token: `tok-gen-${++authCalls}` });
      if (new Headers(init?.headers).get('X-Auth-Token') === 'tok-gen-1') return jsonResponse({ error: { message: 'expired' } }, 401);
      return jsonResponse({ availabilityZoneInfo: [{ zoneName: 'nova', zoneState: { available: true } }] });
    });
    const concClient = makeClient(concFetch);
    const [z1, z2] = await Promise.all([concClient.listAvailabilityZones(), concClient.listAvailabilityZones()]);
    expect(z1).toEqual([{ zoneName: 'nova', available: true }]);
    expect(z2).toEqual([{ zoneName: 'nova', available: true }]);
    expect(authCalls).toBe(2);

    // Secret straddling snippet boundary is scrubbed before truncation
    const secret = 'SUPER_SECRET_CREDENTIAL_VALUE';
    const snippet = sanitizeOpenStackErrorSnippet(`${'x'.repeat(295)}${secret} trailing`, [secret], 300);
    expect(snippet.length).toBeLessThanOrEqual(300);
    expect(snippet).not.toContain('SUPER');
    expect(snippet).toContain('***');
  });

  it('covers Nova compute, Neutron network, Glance v2, Cinder v3, flavor sorting, and rebuild 2.93->2.57 fallback', async () => {
    const fetchMock = jest.fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(jsonResponse({ flavors: [{ id: 'flv-1', name: 'm1.small', vcpus: 2, ram: 4096, disk: 40, 'os-flavor-access:is_public': true }], flavors_links: [{ rel: 'next', href: 'https://nova.regionone.local:8774/v2.1/flavors/detail?marker=flv-1' }] }))
      .mockResolvedValueOnce(jsonResponse({ flavors: [{ id: 'flv-2', name: 'm1.medium', vcpus: 4, ram: 8192, disk: 80 }] }))
      .mockResolvedValueOnce(jsonResponse({ servers: [{ id: SERVER_UUID, name: 'range-host-1', status: 'ACTIVE', 'OS-EXT-AZ:availability_zone': 'nova', addresses: { private: [{ addr: '10.0.0.10', version: 4, 'OS-EXT-IPS:type': 'fixed' }] }, metadata: { RangeInstanceId: 'inst-1' } }] }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(jsonResponse({ server: { id: SERVER_UUID } }, 202))
      .mockResolvedValueOnce(jsonResponse({ image_id: IMAGE_UUID }, 202))
      .mockResolvedValueOnce(new Response(null, { status: 202, headers: { Location: `https://glance.regionone.local:9292/v2/images/${IMAGE_UUID}` } }))
      .mockResolvedValueOnce(jsonResponse({ remote_console: { protocol: 'vnc', type: 'novnc', url: 'http://10.10.0.5:6080/vnc_auto.html?token=xyz' } }))
      .mockResolvedValueOnce(jsonResponse({ volumeAttachments: [{ id: 'att-1', volumeId: VOLUME_UUID, serverId: SERVER_UUID, device: '/dev/vda', delete_on_termination: true }] }))
      .mockResolvedValueOnce(jsonResponse({ itemNotFound: { message: 'Not found' } }, 404))
      // Neutron
      .mockResolvedValueOnce(jsonResponse({ networks: [{ id: EXT_NET_UUID, name: 'external-net', 'router:external': true, subnets: ['sub-1'], tags: ['edge'] }] }))
      .mockResolvedValueOnce(jsonResponse({ subnets: [{ id: 'sub-1', name: 'dmz-sub', network_id: 'net-1', cidr: '10.0.10.0/24', ip_version: 4, gateway_ip: '10.0.10.1', dns_nameservers: ['223.5.5.5'] }] }))
      .mockResolvedValueOnce(jsonResponse({ ports: [{ id: 'port-1', name: 'p1', network_id: 'net-1', fixed_ips: [{ subnet_id: 'sub-1', ip_address: '10.0.10.10' }], security_groups: ['sg-1'] }] }))
      .mockResolvedValueOnce(jsonResponse({ routers: [{ id: 'rtr-1', name: 'r1', external_gateway_info: { network_id: EXT_NET_UUID, enable_snat: true } }] }))
      .mockResolvedValueOnce(jsonResponse({ floatingips: [{ id: 'fip-1', floating_ip_address: '198.51.100.10', floating_network_id: EXT_NET_UUID, status: 'ACTIVE' }] }))
      .mockResolvedValueOnce(jsonResponse({ port_forwardings: [{ id: 'pf-1', protocol: 'tcp', internal_ip_address: '10.0.10.10', internal_port: 22, internal_port_id: 'port-1', external_port: 2222 }] }))
      .mockResolvedValueOnce(jsonResponse({ security_groups: [{ id: 'sg-1', name: 'default', security_group_rules: [] }] }))
      .mockResolvedValueOnce(jsonResponse({ extension: { alias: 'floating-ip-port-forwarding' } }))
      .mockResolvedValueOnce(jsonResponse({ NeutronError: { type: 'ExtensionNotFound' } }, 404))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(jsonResponse({ id: 'rtr-1' }, 200))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      // Glance + Cinder
      .mockResolvedValueOnce(jsonResponse({ images: [{ id: IMAGE_UUID, name: 'ubuntu-22.04', status: 'active', visibility: 'public', disk_format: 'qcow2', min_disk: 20 }], next: `/v2/images?marker=${IMAGE_UUID}` }))
      .mockResolvedValueOnce(jsonResponse({ images: [{ id: '660e8400-e29b-41d4-a716-446655440099', name: 'kali-2025', status: 'active', visibility: 'private' }] }))
      .mockResolvedValueOnce(jsonResponse({ message: 'Not Found' }, 404))
      .mockResolvedValueOnce(jsonResponse({ id: IMAGE_UUID, name: 'custom-vm', status: 'queued', disk_format: 'qcow2', container_format: 'bare' }, 201))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(jsonResponse({ volume: { id: VOLUME_UUID, name: 'sys-vol', status: 'in-use', size: 40, bootable: 'true', attachments: [{ server_id: SERVER_UUID, device: '/dev/vda' }] } }))
      .mockResolvedValueOnce(jsonResponse({ volumes: [{ id: VOLUME_UUID, name: 'sys-vol', status: 'available', size: 40 }] }))
      .mockResolvedValueOnce(jsonResponse({ snapshots: [{ id: SNAPSHOT_UUID, name: 'snap-1', status: 'available', volume_id: VOLUME_UUID, size: 40 }] }))
      .mockResolvedValueOnce(jsonResponse({ snapshot: { id: SNAPSHOT_UUID, name: 'snap-1', status: 'available', volume_id: VOLUME_UUID, size: 40 } }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }));

    const client = makeClient(fetchMock, { novncPublicBaseUrl: 'https://vnc.campus.edu/novnc' });
    expect((await client.listFlavors()).map((f) => f.name)).toEqual(['m1.small', 'm1.medium']);
    expect((await client.listServers({ status: 'ACTIVE' }))[0]).toMatchObject({ id: SERVER_UUID, availabilityZone: 'nova', metadata: { RangeInstanceId: 'inst-1' } });
    await client.serverAction(SERVER_UUID, 'reboot', { rebootType: 'HARD' });
    expect(JSON.parse(String(fetchMock.mock.calls[4][1]?.body))).toEqual({ reboot: { type: 'HARD' } });
    await client.serverAction(SERVER_UUID, 'rebuild', { rebuild: { imageRef: IMAGE_UUID, adminPass: 'P@ss1234' } });
    expect((await client.createServerImage(SERVER_UUID, { name: 'packed-1' })).imageId).toBe(IMAGE_UUID);
    expect(new Headers(fetchMock.mock.calls[6][1]?.headers).get('OpenStack-API-Version')).toBe('compute 2.45');
    expect((await client.createServerImage(SERVER_UUID, { name: 'packed-2' })).imageId).toBe(IMAGE_UUID);
    expect((await client.createNoVncConsole(SERVER_UUID)).url).toBe('https://vnc.campus.edu/novnc/vnc_auto.html?token=xyz&path=novnc%2Fwebsockify%3Ftoken%3Dxyz');
    expect(new Headers(fetchMock.mock.calls[8][1]?.headers).get('OpenStack-API-Version')).toBe('compute 2.6');
    expect(await client.listServerVolumeAttachments(SERVER_UUID)).toEqual([{ id: 'att-1', volumeId: VOLUME_UUID, serverId: SERVER_UUID, device: '/dev/vda', deleteOnTermination: true, tag: null }]);
    await expect(client.deleteServer(SERVER_UUID, { ignoreNotFound: true })).resolves.toBeUndefined();

    expect((await client.listExternalNetworks())[0]).toMatchObject({ id: EXT_NET_UUID, external: true });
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

    expect(await client.listImages({ status: 'active' })).toHaveLength(2);
    expect(await client.getImage(IMAGE_UUID)).toBeNull();
    expect((await client.createImageRecord({ name: 'custom-vm', diskFormat: 'qcow2', minDisk: 20, osType: 'linux' })).status).toBe('queued');
    await client.uploadImageDataStream(IMAGE_UUID, (async function* () { yield Buffer.from('qcow2-part-1'); yield Buffer.from('qcow2-part-2'); })(), { contentLength: 24 });
    await client.deleteImage(IMAGE_UUID);
    expect(await client.getVolume(VOLUME_UUID)).toMatchObject({ id: VOLUME_UUID, bootable: true, size: 40 });
    expect((await client.listVolumes())[0].id).toBe(VOLUME_UUID);
    expect((await client.listSnapshots({ volumeId: VOLUME_UUID }))[0].id).toBe(SNAPSHOT_UUID);
    expect((await client.getSnapshot(SNAPSHOT_UUID))?.volumeId).toBe(VOLUME_UUID);
    await client.deleteSnapshot(SNAPSHOT_UUID);
    await client.deleteVolume(VOLUME_UUID, { cascade: true });

    // Flavor sorting across 9 tiers + rebuild microversion 2.93 -> 2.57 fallback on 406
    clearOpenStackTokenCache();
    const seenHeaders: Array<Record<string, string>> = [];
    const sortFetch = jest.fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(jsonResponse({ flavors: [
        { id: 'u1', name: 'cr.16c32g', vcpus: 16, ram: 32768, disk: 100 }, { id: 'u2', name: 'cr.2c4g', vcpus: 2, ram: 4096, disk: 40 },
        { id: 'u3', name: 'cr.4c16g', vcpus: 4, ram: 16384, disk: 60 }, { id: 'u4', name: 'cr.1c2g', vcpus: 1, ram: 2048, disk: 20 },
        { id: 'u5', name: 'cr.8c16g', vcpus: 8, ram: 16384, disk: 80 }, { id: 'u6', name: 'cr.4c4g', vcpus: 4, ram: 4096, disk: 40 },
        { id: 'u7', name: 'cr.1c1g', vcpus: 1, ram: 1024, disk: 10 }, { id: 'u8', name: 'cr.4c8g', vcpus: 4, ram: 8192, disk: 60 },
        { id: 'u9', name: 'cr.2c2g', vcpus: 2, ram: 2048, disk: 20 },
      ] }))
      .mockImplementationOnce(async (_i, init) => { seenHeaders.push({ ...(init?.headers as Record<string, string>) }); return jsonResponse({ computeFault: { message: '2.93 unsupported' } }, 406); })
      .mockImplementationOnce(async (_i, init) => { seenHeaders.push({ ...(init?.headers as Record<string, string>) }); return new Response(null, { status: 202 }); });
    const sortClient = makeClient(sortFetch);
    expect((await sortClient.listFlavors('RegionOne')).map((f) => f.name)).toEqual(['cr.1c1g', 'cr.1c2g', 'cr.2c2g', 'cr.2c4g', 'cr.4c4g', 'cr.4c8g', 'cr.4c16g', 'cr.8c16g', 'cr.16c32g']);
    expect(await sortClient.hasService('volumev3', 'RegionOne')).toBe(true);
    await sortClient.serverAction(SERVER_UUID, 'rebuild', { rebuild: { imageRef: IMAGE_UUID, userData: '#cloud-config\n' } }, 'RegionOne');
    expect(seenHeaders.map((h) => h['OpenStack-API-Version'])).toEqual(['compute 2.93', 'compute 2.57']);
  });

  it('blocks untrusted pagination links, HTTPS->HTTP catalog downgrade, scrubs rebuild secrets, and enforces nodeTlsRequest timeout', async () => {
    const badNextCases: Array<[() => Promise<unknown>, Record<string, unknown>]> = [
      [() => makeClient(jest.fn().mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(jsonResponse({ images: [{ id: IMAGE_UUID, name: 'u1', status: 'active' }], next: 'https://attacker.evil.example/steal-token' }))).listImages(), { status: 502, code: 'UNTRUSTED_PAGINATION_URL' }],
      [() => makeClient(jest.fn().mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(jsonResponse({ flavors: [{ id: 'f1', name: 'm1', vcpus: 2, ram: 4096, disk: 40 }], flavors_links: [{ rel: 'next', href: 'http://nova.regionone.local:8774/v2.1/flavors/detail?marker=f1' }] }))).listFlavors(), { status: 502, code: 'UNTRUSTED_PAGINATION_URL' }],
      [() => makeClient(jest.fn().mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(jsonResponse({ servers: [{ id: SERVER_UUID, name: 'v1', status: 'ACTIVE', addresses: {}, metadata: {} }], servers_links: [{ rel: 'next', href: 'https://user:pass@nova.regionone.local:8774/v2.1/servers/detail?marker=1' }] }))).listServers(), { status: 502, code: 'UNTRUSTED_PAGINATION_URL' }],
    ];
    for (const [run, expected] of badNextCases) { clearOpenStackTokenCache(); await expect(run()).rejects.toMatchObject(expected); }

    // Scrubs active token + adminPass and constrains error.code
    clearOpenStackTokenCache();
    const secretToken = 'tok-live-secret-987654';
    const adminPass = 'RebuildAdminP@ss!99';
    const scrubErr = await makeClient(
      jest.fn().mockResolvedValueOnce(tokenResponse({ token: secretToken })).mockResolvedValueOnce(jsonResponse({ 'bad<injected>code with spaces': { message: `Failed for ${secretToken} with ${adminPass}` } }, 400)),
    ).serverAction(SERVER_UUID, 'rebuild', { rebuild: { imageRef: IMAGE_UUID, adminPass } }).catch((e) => e);
    expect(scrubErr).toBeInstanceOf(OpenStackRequestError);
    expect(scrubErr.code).toBe('HTTP_400');
    expect(scrubErr.message).not.toContain(secretToken);
    expect(scrubErr.message).not.toContain(adminPass);

    // Blocks silent HTTPS->HTTP catalog downgrade & invalid catalog URLs
    clearOpenStackTokenCache();
    const badCatClient = makeClient(jest.fn().mockResolvedValueOnce(tokenResponse({
      catalog: [
        { type: 'compute', name: 'nova', endpoints: [{ interface: 'internal', region_id: 'RegionOne', region: 'RegionOne', url: 'http://nova-int.regionone.local:8774/v2.1' }] },
        { type: 'network', name: 'neutron', endpoints: [{ interface: 'public', region_id: 'RegionOne', region: 'RegionOne', url: 'https://user:pass@neutron.regionone.local:9696' }, { interface: 'public', region_id: 'RegionOne', region: 'RegionOne', url: 'http://169.254.169.254/latest' }] },
      ],
    })));
    await expect(badCatClient.listAvailabilityZones()).rejects.toMatchObject({ status: 502, code: 'INSECURE_ENDPOINT_DOWNGRADE' });
    await expect(badCatClient.listExternalNetworks()).rejects.toMatchObject({ status: 404, code: 'ENDPOINT_NOT_FOUND' });

    // nodeTlsRequest timeout destroys upload stream
    const server = http.createServer(() => undefined);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const uploadStream = new Readable({ read() {} });
    try {
      await expect(nodeTlsRequest({ url: `http://127.0.0.1:${port}/upload`, method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: uploadStream, timeoutMs: 80, insecure: false })).rejects.toThrow('timed out');
      expect(uploadStream.destroyed).toBe(true);
    } finally {
      uploadStream.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('paginates Neutron/Cinder *_links & Swift marker and only swallows Cinder ENDPOINT_NOT_FOUND in residual check', async () => {
    const netBase = 'https://neutron.example.test:9696';
    const volBase = 'https://cinder.example.test:8776/v3/proj-1';
    const swiftBase = 'https://swift.example.test:8080/v1/AUTH_proj1';
    const pairs: Array<[string, string, string, Record<string, unknown>, Record<string, unknown>]> = [
      [`${netBase}/v2.0/networks`, 'networks', 'networks_links', { id: 'net-1', name: 'n1' }, { id: 'net-2', name: 'n2' }],
      [`${netBase}/v2.0/subnets`, 'subnets', 'subnets_links', { id: 'sub-1', network_id: 'net-1', cidr: '10.0.1.0/24' }, { id: 'sub-2', network_id: 'net-2', cidr: '10.0.2.0/24' }],
      [`${netBase}/v2.0/ports`, 'ports', 'ports_links', { id: 'port-1', network_id: 'net-1' }, { id: 'port-2', network_id: 'net-2' }],
      [`${netBase}/v2.0/routers`, 'routers', 'routers_links', { id: 'rtr-1', name: 'r1' }, { id: 'rtr-2', name: 'r2' }],
      [`${netBase}/v2.0/floatingips`, 'floatingips', 'floatingips_links', { id: 'fip-1', floating_ip_address: '10.1.1.1' }, { id: 'fip-2', floating_ip_address: '10.1.1.2' }],
      [`${netBase}/v2.0/security-groups`, 'security_groups', 'security_groups_links', { id: 'sg-1', name: 's1' }, { id: 'sg-2', name: 's2' }],
      [`${volBase}/volumes/detail`, 'volumes', 'volumes_links', { id: 'vol-1', name: 'v1', size: 20, status: 'available' }, { id: 'vol-2', name: 'v2', size: 40, status: 'available' }],
      [`${volBase}/snapshots/detail`, 'snapshots', 'snapshots_links', { id: 'snap-1', volume_id: 'vol-1', size: 20, status: 'available' }, { id: 'snap-2', volume_id: 'vol-2', size: 40, status: 'available' }],
    ];
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.endsWith('/auth/tokens')) {
        return tokenResponse({
          token: 'tok-page',
          catalog: [
            { type: 'network', name: 'network', endpoints: [{ region_id: 'RegionOne', region: 'RegionOne', interface: 'public', url: netBase }] },
            { type: 'volumev3', name: 'volumev3', endpoints: [{ region_id: 'RegionOne', region: 'RegionOne', interface: 'public', url: volBase }] },
            { type: 'object-store', name: 'object-store', endpoints: [{ region_id: 'RegionOne', region: 'RegionOne', interface: 'public', url: swiftBase }] },
          ],
        });
      }
      const u = new URL(urlStr);
      if (u.pathname === '/v1/AUTH_proj1/my-bucket') {
        const m = u.searchParams.get('marker');
        return jsonResponse(!m ? [{ name: 'obj-1', bytes: 10 }, { name: 'obj-2', bytes: 20 }] : m === 'obj-2' ? [{ name: 'obj-3', bytes: 30 }] : []);
      }
      for (const [p, ik, lk, p1, p2] of pairs) {
        if (urlStr === p) return jsonResponse({ [ik]: [p1], [lk]: [{ rel: 'next', href: `${p}?marker=${String(p1.id)}` }] });
        if (urlStr === `${p}?marker=${String(p1.id)}`) return jsonResponse({ [ik]: [p2], [lk]: [] });
      }
      throw new Error(`Unexpected URL: ${urlStr}`);
    });

    const client = new OpenStackClient({ authType: 'application_credential', authUrl: 'https://keystone.page.test:5000/v3', accessKeyId: 'cred-page', accessKeySecret: 'sec-page', regionId: 'RegionOne' });
    expect((await client.listNetworks()).map((x) => x.id)).toEqual(['net-1', 'net-2']);
    expect((await client.listSubnets()).map((x) => x.id)).toEqual(['sub-1', 'sub-2']);
    expect((await client.listPorts()).map((x) => x.id)).toEqual(['port-1', 'port-2']);
    expect((await client.listRouters()).map((x) => x.id)).toEqual(['rtr-1', 'rtr-2']);
    expect((await client.listFloatingIps()).map((x) => x.id)).toEqual(['fip-1', 'fip-2']);
    expect((await client.listSecurityGroups()).map((x) => x.id)).toEqual(['sg-1', 'sg-2']);
    expect((await client.listVolumes()).map((x) => x.id)).toEqual(['vol-1', 'vol-2']);
    expect((await client.listSnapshots()).map((x) => x.id)).toEqual(['snap-1', 'snap-2']);

    const swift = new OpenStackSwiftClient({ authType: 'application_credential', authUrl: 'https://keystone.swift.test:5000/v3', accessKeyId: 'swift-p', accessKeySecret: 'sec-p', regionId: 'RegionOne' });
    expect((await swift.listObjects('my-bucket', { limit: 2 })).map((o) => o.name)).toEqual(['obj-1', 'obj-2', 'obj-3']);

    const worker = Object.create(ProvisioningWorkerService.prototype) as { findOpenStackResidualResources: (s: unknown, a: unknown, id?: string) => Promise<string[]> };
    const baseC = { getServer: jest.fn().mockResolvedValue(null), getVolume: jest.fn().mockResolvedValue(null), listServers: jest.fn().mockResolvedValue([]), listFloatingIps: jest.fn().mockResolvedValue([]), listRouters: jest.fn().mockResolvedValue([]), listSubnets: jest.fn().mockResolvedValue([]), listSecurityGroups: jest.fn().mockResolvedValue([]), listNetworks: jest.fn().mockResolvedValue([]), listPorts: jest.fn().mockResolvedValue([]) };
    const schedMod = await import('../src/provisioning/openstack-flavor-scheduler');
    jest.spyOn(schedMod, 'createOpenStackClientForProvisioning')
      .mockReturnValueOnce({ ...baseC, listVolumes: jest.fn().mockRejectedValue(new OpenStackRequestError({ status: 503, code: 'SERVICE_UNAVAILABLE', message: 'Cinder unavailable', service: 'volumev3', operation: 'listVolumes', retryable: true })) } as never)
      .mockReturnValueOnce({ ...baseC, listVolumes: jest.fn().mockRejectedValue(new OpenStackRequestError({ status: 404, code: 'ENDPOINT_NOT_FOUND', message: 'No volumev3', service: 'volumev3', operation: 'listVolumes', retryable: false })) } as never);
    await expect(worker.findOpenStackResidualResources({ region: 'RegionOne' }, { defaultRegion: 'RegionOne', provider: 'openstack', providerConfig: { authUrl: 'https://k/v3' } }, 'r1')).rejects.toThrow(/Cinder unavailable/);
    expect(await worker.findOpenStackResidualResources({ region: 'RegionOne' }, { defaultRegion: 'RegionOne', provider: 'openstack', providerConfig: { authUrl: 'https://k/v3' } }, 'r1')).toEqual([]);
  });
});
