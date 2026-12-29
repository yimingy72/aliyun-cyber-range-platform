import type {
  OpenStackFlavor,
  OpenStackImage,
  OpenStackProviderConfig,
  OpenStackServer,
} from '../../src/admin/openstack-types';
import type { RangeInstanceRecord } from '../../src/admin/admin-record.types';
import type { SystemCloudAccountContext } from '../../src/admin/system-config.service';
import type { ResolvedProvisioningRuntimeConfig } from '../../src/provisioning/provisioning.types';
import { makeRangeInstanceFixture } from './topology-builder';

export const OS_IDS = {
  projectId: 'a1b2c3d4e5f64789a0123456789abcde',
  extNetId: '990e8400-e29b-41d4-a716-446655440004',
  imageId: '660e8400-e29b-41d4-a716-446655440001',
  serverId: '550e8400-e29b-41d4-a716-446655440000',
  netId: '110e8400-e29b-41d4-a716-446655440011',
  subnetId: '220e8400-e29b-41d4-a716-446655440022',
  sgId: '330e8400-e29b-41d4-a716-446655440033',
  routerId: '440e8400-e29b-41d4-a716-446655440044',
  fipId: '770e8400-e29b-41d4-a716-446655440077',
  portId: '880e8400-e29b-41d4-a716-446655440088',
  dnatId: 'aa0e8400-e29b-41d4-a716-4466554400aa',
  volumeId: 'bb0e8400-e29b-41d4-a716-4466554400bb',
} as const;

export const SAMPLE_OS_PEM =
  '-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA\n-----END CERTIFICATE-----';

export function makeOpenStackProviderConfig(
  overrides: Partial<OpenStackProviderConfig> = {},
): OpenStackProviderConfig {
  return {
    authUrl: 'https://keystone.lab.local:5000',
    authType: 'application_credential',
    projectId: OS_IDS.projectId,
    externalNetworkId: OS_IDS.extNetId,
    externalNetworkName: 'public',
    endpointInterface: 'public',
    insecure: false,
    bootFromVolume: false,
    ...overrides,
  };
}

export function makeOpenStackAccount(
  overrides: Partial<SystemCloudAccountContext> = {},
): SystemCloudAccountContext {
  return {
    provider: 'openstack',
    accountUid: `abcd1234:${OS_IDS.projectId}`,
    accountUidResolved: true,
    cloudAccountContextId: 'ctx-os-1',
    accessKeyId: 'app-cred-id-123',
    accessKeySecret: 'app-cred-secret-456',
    defaultRegion: 'RegionOne',
    defaultZoneId: 'nova',
    imageImportBucket: '',
    providerConfig: makeOpenStackProviderConfig(overrides.providerConfig ?? undefined),
    ...overrides,
  };
}

export function makeOpenStackRuntimeConfig(
  overrides: Partial<ResolvedProvisioningRuntimeConfig> = {},
): ResolvedProvisioningRuntimeConfig {
  const acc = makeOpenStackAccount();
  return {
    provider: 'openstack',
    accountUid: acc.accountUid!,
    cloudAccountContextId: acc.cloudAccountContextId!,
    accessKeyId: acc.accessKeyId,
    accessKeySecret: acc.accessKeySecret,
    defaultRegion: acc.defaultRegion,
    defaultZoneId: acc.defaultZoneId,
    providerConfig: makeOpenStackProviderConfig(overrides.providerConfig ?? undefined),
    ...overrides,
  };
}

export function makeFlavor(overrides: Partial<OpenStackFlavor> = {}): OpenStackFlavor {
  return {
    id: overrides.id ?? 'flv-2c4g',
    name: overrides.name ?? 'cr.2c4g',
    vcpus: overrides.vcpus ?? 2,
    ram: overrides.ram ?? 4096,
    disk: overrides.disk ?? 40,
    ephemeral: overrides.ephemeral ?? 0,
    disabled: overrides.disabled ?? false,
    isPublic: overrides.isPublic ?? true,
    ...overrides,
  };
}

export function makeGlanceImage(overrides: Partial<OpenStackImage> = {}): OpenStackImage {
  return {
    id: overrides.id ?? OS_IDS.imageId,
    name: overrides.name ?? 'ubuntu-22.04',
    status: overrides.status ?? 'active',
    visibility: overrides.visibility ?? 'private',
    owner: overrides.owner === undefined ? OS_IDS.projectId : overrides.owner,
    diskFormat: overrides.diskFormat === undefined ? 'qcow2' : overrides.diskFormat,
    containerFormat: overrides.containerFormat === undefined ? 'bare' : overrides.containerFormat,
    minDisk: overrides.minDisk ?? 20,
    minRam: overrides.minRam ?? 512,
    size: overrides.size === undefined ? 1024 * 1024 * 512 : overrides.size,
    virtualSize: overrides.virtualSize === undefined ? null : overrides.virtualSize,
    checksum: overrides.checksum === undefined ? 'abc' : overrides.checksum,
    osType: overrides.osType === undefined ? 'linux' : overrides.osType,
    osDistro: overrides.osDistro === undefined ? 'ubuntu' : overrides.osDistro,
    architecture: overrides.architecture === undefined ? 'x86_64' : overrides.architecture,
    hwFirmwareType: overrides.hwFirmwareType === undefined ? null : overrides.hwFirmwareType,
    protected: overrides.protected ?? false,
    tags: overrides.tags ?? [],
    properties: overrides.properties ?? {},
    ...overrides,
  };
}

export function makeNovaServer(overrides: Partial<OpenStackServer> = {}): OpenStackServer {
  return {
    id: overrides.id ?? OS_IDS.serverId,
    name: overrides.name ?? 'os-vm-1',
    status: overrides.status ?? 'ACTIVE',
    addresses: overrides.addresses ?? {
      private: [
        { addr: '10.90.10.10', version: 4, type: 'fixed' },
        { addr: '203.0.113.10', version: 4, type: 'floating' },
      ],
    },
    metadata: overrides.metadata ?? {},
    ...overrides,
  };
}

export function makeOpenStackInstanceRow(overrides: Partial<RangeInstanceRecord> = {}): RangeInstanceRecord {
  const account = makeOpenStackAccount();
  return makeRangeInstanceFixture({
    cloudProvider: 'openstack',
    templateModulePathSnapshot: 'infra/opentofu/modules/openstack-enterprise-range',
    resourceSummary: {
      mode: 'opentofu',
      executionContext: {
        provider: 'openstack',
        cloudAccountContextId: account.cloudAccountContextId!,
        cloudAccountUid: account.accountUid!,
        regionId: account.defaultRegion,
        zoneId: account.defaultZoneId,
      },
      hostIds: { 'dmz-entry': OS_IDS.serverId },
    },
    ...overrides,
  });
}

export type MockFetchRoute = (url: string, init?: RequestInit) => Response | Promise<Response> | null | undefined;

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export function makeKeystoneTokenResponse(opts: {
  token?: string;
  region?: string;
  baseUrl?: string;
  projectId?: string;
  endpoints?: Record<string, string>;
  includeSwift?: boolean;
  includeCinder?: boolean;
} = {}) {
  const base = opts.baseUrl ?? 'https://os.lab.local';
  const region = opts.region ?? 'RegionOne';
  const projectId = opts.projectId ?? OS_IDS.projectId;
  const ep = (url: string) => [{ interface: 'public', region, region_id: region, url }];
  const catalog: Array<{ type: string; name: string; endpoints: any[] }> = opts.endpoints
    ? Object.entries(opts.endpoints).map(([type, url]) => ({ type, name: type, endpoints: ep(url) }))
    : [
        { type: 'identity', name: 'keystone', endpoints: ep(`${base}:5000/v3`) },
        { type: 'compute', name: 'nova', endpoints: ep(`${base}:8774/v2.1`) },
        { type: 'network', name: 'neutron', endpoints: ep(`${base}:9696`) },
        { type: 'image', name: 'glance', endpoints: ep(`${base}:9292`) },
        ...(opts.includeCinder !== false ? [{ type: 'volumev3', name: 'cinderv3', endpoints: ep(`${base}:8776/v3/${projectId}`) }] : []),
        ...(opts.includeSwift ? [{ type: 'object-store', name: 'swift', endpoints: ep(`${base}:8080/v1/AUTH_${projectId}`) }] : []),
      ];
  return jsonResponse(
    { token: { expires_at: new Date(Date.now() + 3_600_000).toISOString(), project: { id: projectId, name: 'lab' }, catalog } },
    201,
    { 'x-subject-token': opts.token ?? 'os-test-token' },
  );
}

export function mockOpenStackFetch(routes: MockFetchRoute[], tokenOpts?: Parameters<typeof makeKeystoneTokenResponse>[0]) {
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : String(input?.url ?? input);
    if (url.includes('/auth/tokens') && (init?.method ?? 'GET').toUpperCase() === 'POST') {
      return makeKeystoneTokenResponse(tokenOpts);
    }
    for (const route of routes) {
      const res = await route(url, init);
      if (res) return res;
    }
    throw new Error(`Unexpected OpenStack fetch: ${init?.method ?? 'GET'} ${url}`);
  });
}
