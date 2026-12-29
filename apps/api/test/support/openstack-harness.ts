import * as http from 'node:http';
import type { Response as ExpressResponse } from 'express';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AdminAuthGuard } from '../../src/admin/admin-auth.guard';
import type { BillingLedgerResourceRecord, RangeInstanceRecord } from '../../src/admin/admin-record.types';
import type { OpenStackPricingVersionRecord } from '../../src/admin/openstack-billing-estimator';
import type {
  OpenStackAuthSession,
  OpenStackFlavor,
  OpenStackImage,
  OpenStackProviderConfig,
  OpenStackServer,
} from '../../src/admin/openstack-types';
import type { SystemCloudAccountContext } from '../../src/admin/system-config.service';
import type { SessionUserProfile } from '../../src/auth/admin-auth.types';
import { runInCloudWorkspace } from '../../src/auth/cloud-workspace-scope';
import { configureApp } from '../../src/bootstrap/configure-app';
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
export const DUMMY_SERVER_CERT = '-----BEGIN CERTIFICATE-----\nMIIB_TEST_SRV\n-----END CERTIFICATE-----';
export const DUMMY_SERVER_KEY = '-----BEGIN PRIVATE KEY-----\nMIIB_TEST_KEY\n-----END PRIVATE KEY-----';
export const VALID_TEST_CA_CERT = [
  '-----BEGIN CERTIFICATE-----',
  'MIIBmDCCAT+gAwIBAgIUYgWvAZVLvee3LGsVvSb1ZHDZmqswCgYIKoZIzj0EAwIw',
  'IjEgMB4GA1UEAwwXQ3liZXItUmFuZ2UtVW5pdFRlc3QtQ0EwHhcNMjYxMjIzMDQz',
  'OTUzWhcNMzYxMjIwMDQzOTUzWjAiMSAwHgYDVQQDDBdDeWJlci1SYW5nZS1Vbml0',
  'VGVzdC1DQTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABKO2gezasyYDJ7MLj54m',
  'vZWVEVnFit6BZfAIbH7vyLcs/Tx3VE4zAX8hV8Zf1l9y7R8URNsxO5VfhllNlM5+',
  'idijUzBRMB0GA1UdDgQWBBSJdnSftRWL3UnthLifLceICgDX/zAfBgNVHSMEGDAW',
  'gBSJdnSftRWL3UnthLifLceICgDX/zAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49',
  'BAMCA0cAMEQCIGEZRRK4DjmfFaTYuw9ko+8k56AxjJ8mq4AD+C6HZfxTAiBxEJEf',
  'bn/EfsfpyaJHDYOIAP6vgcFPd3bgkc959/8CkQ==',
  '-----END CERTIFICATE-----',
].join('\n');

export const makeOpenStackProviderConfig = (
  o: Partial<OpenStackProviderConfig> = {},
): OpenStackProviderConfig => ({
  authUrl: 'https://keystone.lab.local:5000',
  authType: 'application_credential',
  projectId: OS_IDS.projectId,
  externalNetworkId: OS_IDS.extNetId,
  externalNetworkName: 'public',
  endpointInterface: 'public',
  insecure: false,
  bootFromVolume: false,
  ...o,
});
export const makeOpenStackAccount = (
  o: Partial<SystemCloudAccountContext> = {},
): SystemCloudAccountContext => ({
  provider: 'openstack',
  accountUid: `abcd1234:${OS_IDS.projectId}`,
  accountUidResolved: true,
  cloudAccountContextId: 'ctx-os-1',
  accessKeyId: 'app-cred-id-123',
  accessKeySecret: 'app-cred-secret-456',
  defaultRegion: 'RegionOne',
  defaultZoneId: 'nova',
  imageImportBucket: '',
  providerConfig: makeOpenStackProviderConfig(o.providerConfig ?? undefined),
  ...o,
});
export function makeOpenStackRuntimeConfig(
  o: Partial<ResolvedProvisioningRuntimeConfig> = {},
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
    providerConfig: makeOpenStackProviderConfig(o.providerConfig ?? undefined),
    ...o,
  };
}
export const makeFlavor = (o: Partial<OpenStackFlavor> = {}): OpenStackFlavor => ({
  id: 'flv-2c4g',
  name: 'cr.2c4g',
  vcpus: 2,
  ram: 4096,
  disk: 40,
  ephemeral: 0,
  disabled: false,
  isPublic: true,
  ...o,
});
export const makeGlanceImage = (o: Partial<OpenStackImage> = {}): OpenStackImage => ({
  id: OS_IDS.imageId,
  name: 'ubuntu-22.04',
  status: 'active',
  visibility: 'private',
  owner: OS_IDS.projectId,
  diskFormat: 'qcow2',
  containerFormat: 'bare',
  minDisk: 20,
  minRam: 512,
  size: 1024 * 1024 * 512,
  virtualSize: null,
  checksum: 'abc',
  osType: 'linux',
  osDistro: 'ubuntu',
  architecture: 'x86_64',
  hwFirmwareType: null,
  protected: false,
  tags: [],
  properties: {},
  ...o,
});
export const makeNovaServer = (o: Partial<OpenStackServer> = {}): OpenStackServer => ({
  id: OS_IDS.serverId,
  name: 'os-vm-1',
  status: 'ACTIVE',
  addresses: {
    private: [
      { addr: '10.90.10.10', version: 4, type: 'fixed' },
      { addr: '203.0.113.10', version: 4, type: 'floating' },
    ],
  },
  metadata: {},
  ...o,
});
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

export type MockFetchRoute = (
  url: string,
  init?: RequestInit,
) => Response | Promise<Response> | null | undefined;
export const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

export function makeKeystoneTokenResponse(
  opts: {
    token?: string;
    region?: string;
    baseUrl?: string;
    projectId?: string;
    endpoints?: Record<string, string>;
    includeSwift?: boolean;
    includeCinder?: boolean;
  } = {},
) {
  const base = opts.baseUrl ?? 'https://os.lab.local',
    region = opts.region ?? 'RegionOne',
    projectId = opts.projectId ?? OS_IDS.projectId;
  const ep = (url: string) => [{ interface: 'public', region, region_id: region, url }];
  const catalog: Array<{ type: string; name: string; endpoints: any[] }> = opts.endpoints
    ? Object.entries(opts.endpoints).map(([type, url]) => ({ type, name: type, endpoints: ep(url) }))
    : [
        { type: 'identity', name: 'keystone', endpoints: ep(`${base}:5000/v3`) },
        { type: 'compute', name: 'nova', endpoints: ep(`${base}:8774/v2.1`) },
        { type: 'network', name: 'neutron', endpoints: ep(`${base}:9696`) },
        { type: 'image', name: 'glance', endpoints: ep(`${base}:9292`) },
        ...(opts.includeCinder !== false
          ? [{ type: 'volumev3', name: 'cinderv3', endpoints: ep(`${base}:8776/v3/${projectId}`) }]
          : []),
        ...(opts.includeSwift
          ? [{ type: 'object-store', name: 'swift', endpoints: ep(`${base}:8080/v1/AUTH_${projectId}`) }]
          : []),
      ];
  return jsonResponse(
    {
      token: {
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        project: { id: projectId, name: 'lab' },
        catalog,
      },
    },
    201,
    { 'x-subject-token': opts.token ?? 'os-test-token' },
  );
}

export function mockOpenStackFetch(
  routes: MockFetchRoute[],
  tokenOpts?: Parameters<typeof makeKeystoneTokenResponse>[0],
) {
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : String(input?.url ?? input);
    if (url.includes('/auth/tokens') && (init?.method ?? 'GET').toUpperCase() === 'POST')
      return makeKeystoneTokenResponse(tokenOpts);
    for (const route of routes) {
      const res = await route(url, init);
      if (res) return res;
    }
    throw new Error(`Unexpected OpenStack fetch: ${init?.method ?? 'GET'} ${url}`);
  });
}

export function makeOpenStackAuthSession(
  o: {
    withSwift?: boolean;
    projectId?: string;
    glanceEndpoint?: string;
    swiftEndpoint?: string;
    token?: string;
  } = {},
): OpenStackAuthSession {
  const glance = o.glanceEndpoint ?? 'https://glance.example.internal:9292',
    swift = o.swiftEndpoint ?? 'https://swift.example.internal:8080/v1/AUTH_11111111111141118111111111111111';
  return {
    token: o.token ?? 'keystone-secret-token-abc123',
    expiresAt: new Date(Date.now() + 3600_000),
    projectId: o.projectId ?? OS_IDS.projectId,
    projectName: 'cyber-range',
    catalog: [
      {
        type: 'image',
        endpoints: [{ interface: 'public', region: 'RegionOne', region_id: 'RegionOne', url: glance }],
      },
      ...(o.withSwift
        ? [
            {
              type: 'object-store',
              endpoints: [{ interface: 'public', region: 'RegionOne', region_id: 'RegionOne', url: swift }],
            },
          ]
        : []),
    ],
  };
}

export const makeOpenStackPricingVersion = (
  o: Partial<OpenStackPricingVersionRecord> & {
    version: number;
    effectiveAt: Date;
    cloudWorkspaceId?: string;
  },
): OpenStackPricingVersionRecord => ({
  id: `pv-${o.version}`,
  cloudWorkspaceId: o.cloudWorkspaceId ?? 'ws-os-billing-4b',
  version: o.version,
  effectiveAt: o.effectiveAt,
  createdByUserId: 'admin-1',
  note: o.note ?? null,
  currency: 'CNY',
  flavorPricesJson: o.flavorPricesJson ?? { 'm1.medium': '1.000000' },
  defaultVcpuHourlyPrice: o.defaultVcpuHourlyPrice ?? '0.200000',
  defaultMemoryGbHourlyPrice: o.defaultMemoryGbHourlyPrice ?? '0.100000',
  cinderGbHourlyPrice: o.cinderGbHourlyPrice ?? '0.010000',
  floatingIpHourlyPrice: o.floatingIpHourlyPrice ?? '0.050000',
  swiftGbMonthlyPrice: o.swiftGbMonthlyPrice ?? '0.120000',
  containerPricingMode: o.containerPricingMode ?? 'host_share',
  containerCpuHourlyPrice: o.containerCpuHourlyPrice ?? '0.150000',
  containerMemoryGbHourlyPrice: o.containerMemoryGbHourlyPrice ?? '0.080000',
  containerHostHourlyPrice: o.containerHostHourlyPrice ?? '2.000000',
  chargeComputeWhenStopped: o.chargeComputeWhenStopped ?? false,
  createdAt: o.effectiveAt,
  updatedAt: o.effectiveAt,
});

export const makeOpenStackLedger = (
  o: Partial<BillingLedgerResourceRecord> = {},
): BillingLedgerResourceRecord => ({
  id: o.id ?? 'ledger-ecs-1',
  cloudWorkspaceId: o.cloudWorkspaceId ?? 'ws-os-billing-4b',
  cloudProvider: 'openstack',
  cloudAccountUid: o.cloudAccountUid ?? 'deadbeef:11111111-1111-4111-8111-111111111111',
  regionId: 'RegionOne',
  cloudResourceId: o.cloudResourceId ?? '22222222-2222-4222-8222-222222222222',
  cloudResourceType: o.cloudResourceType ?? 'ecs',
  billingScope: o.billingScope ?? 'user',
  ownerUserId: o.ownerUserId ?? 'learner-1',
  rangeInstanceId: o.rangeInstanceId ?? 'inst-1',
  singleInstanceBatchId: null,
  platformImageAssetId: null,
  sourceProvisionJobId: 'job-create-1',
  billingStartAt: o.billingStartAt ?? new Date('2026-12-01T00:00:00+08:00'),
  releasedAt: o.releasedAt ?? null,
  tagsSnapshot: o.tagsSnapshot ?? {
    CreatedBy: 'cyber-range-platform',
    PlatformManaged: 'true',
    PlatformScope: 'user',
    PlatformUserId: 'learner-1',
    RangeInstanceId: 'inst-1',
    FlavorName: 'm1.medium',
  },
  createdAt: o.createdAt ?? new Date('2026-12-01T00:00:00+08:00'),
  updatedAt: o.updatedAt ?? new Date('2026-12-01T00:00:00+08:00'),
});

export function createMockExpressResponse() {
  const headers = new Map<string, string | string[]>();
  return {
    headers,
    res: {
      setHeader: (n: string, v: string | string[]) => {
        headers.set(n.toLowerCase(), v);
      },
      getHeader: (n: string) => headers.get(n.toLowerCase()),
    } as unknown as ExpressResponse,
  };
}

export const rawHttpRequest = (opts: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  chunks?: Buffer[];
}) =>
  new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        path: opts.path,
        method: opts.method ?? 'GET',
        headers: opts.headers,
      },
      (res) => {
        const received: Buffer[] = [];
        res.on('data', (c: Buffer) => received.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 500, headers: res.headers, body: Buffer.concat(received) }),
        );
      },
    );
    req.on('error', reject);
    for (const c of opts.chunks ?? []) req.write(c);
    req.end();
  });

export async function withOpenStackHttpApp(
  controllers: any[],
  providers: any[],
  getCtx: () => {
    user: SessionUserProfile;
    space: { cloudWorkspaceId: string; provider: 'openstack'; accountUid: string; isReadOnly: boolean };
  },
  work: (port: number) => Promise<void>,
) {
  const mod = await Test.createTestingModule({ controllers, providers })
    .overrideGuard(AdminAuthGuard)
    .useValue({
      canActivate(ctx: any) {
        const req = ctx.switchToHttp().getRequest();
        const { user } = getCtx();
        req.adminUser = user;
        req.authContext = { user, source: 'web' };
        return true;
      },
    })
    .compile();
  const app: INestApplication = mod.createNestApplication();
  configureApp(app);
  app.use((_req: unknown, _res: unknown, next: () => void) => {
    void runInCloudWorkspace(getCtx().space, async () => {
      next();
    });
  });
  await app.init();
  await app.listen(0, '127.0.0.1');
  try {
    await work((app.getHttpServer().address() as { port: number }).port);
  } finally {
    await app.close();
  }
}
