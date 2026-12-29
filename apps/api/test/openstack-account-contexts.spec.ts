import { CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { CloudWorkspacesService } from '../src/admin/cloud-workspaces.service';
import { clearOpenStackTokenCache } from '../src/admin/openstack-client';
import { buildOpenStackAccountUid } from '../src/admin/openstack-types';
import { SystemConfigService } from '../src/admin/system-config.service';
import { jsonResponse, makeKeystoneTokenResponse, OS_IDS } from './support/openstack-harness';

const PROJECT_ID = OS_IDS.projectId;
const EXT_NET_ID = OS_IDS.extNetId;
const AUTH_URL = 'https://keystone.lab.local:5000/v3';
const EXPECTED_ACCOUNT_UID = buildOpenStackAccountUid(AUTH_URL, PROJECT_ID);

const baseInput = {
  provider: 'openstack' as const, regionId: 'RegionOne', zoneId: 'nova',
  accessKeyId: 'app-cred-id-001', accessKeySecret: 'app-cred-secret-001',
  providerConfig: { authUrl: AUTH_URL, authType: 'application_credential' as const, externalNetworkName: 'public-ext', novncPublicBaseUrl: 'https://novnc.lab.local', dnsNameservers: ['223.5.5.5'], bootFromVolume: true },
};

const tokenResp = (regions = ['RegionOne']) =>
  new Response(
    JSON.stringify({
      token: {
        issued_at: new Date().toISOString(), expires_at: new Date(Date.now() + 3600_000).toISOString(),
        project: { id: PROJECT_ID, name: 'cyber-range-project' }, user: { id: 'os-user-1', name: 'operator' },
        catalog: [
          { type: 'identity', endpoints: regions.map((r) => ({ interface: 'public', region_id: r, region: r, url: AUTH_URL })) },
          { type: 'compute', endpoints: regions.map((r) => ({ interface: 'public', region_id: r, region: r, url: `https://nova.${r.toLowerCase()}.local:8774/v2.1` })) },
          { type: 'network', endpoints: regions.map((r) => ({ interface: 'public', region_id: r, region: r, url: `https://neutron.${r.toLowerCase()}.local:9696` })) },
          { type: 'image', endpoints: regions.map((r) => ({ interface: 'public', region_id: r, region: r, url: `https://glance.${r.toLowerCase()}.local:9292` })) },
        ],
      },
    }),
    { status: 201, headers: { 'Content-Type': 'application/json', 'X-Subject-Token': 'tok-os-test' } },
  );

function fixture() {
  let context: any = null; let workspace: any = null;
  const db: any = {
    cloudWorkspace: {
      findUnique: jest.fn(async () => workspace), findUniqueOrThrow: jest.fn(async () => workspace),
      upsert: jest.fn(async ({ create, update }: any) => (workspace = workspace ? { ...workspace, ...update } : { id: 'openstack-workspace', isReadOnly: false, activeCloudAccountContextId: null, archivedAt: null, ...create })),
      update: jest.fn(async ({ data }: any) => (workspace = { ...workspace, ...data })),
      updateMany: jest.fn(async ({ data }: any) => { workspace = { ...workspace, ...data }; return { count: 1 }; }),
    },
    cloudAccountContext: {
      findUnique: jest.fn(async () => context), findUniqueOrThrow: jest.fn(async () => context),
      findFirst: jest.fn(async () => (context ? { regionId: context.regionId, zoneId: context.zoneId } : null)),
      findMany: jest.fn(async () => (context ? [context] : [])),
      upsert: jest.fn(async ({ create, update }: any) => (context = context ? { ...context, ...update } : { id: 'openstack-context', createdAt: new Date(), updatedAt: new Date(), ...create })),
      updateMany: jest.fn(), update: jest.fn(),
    },
    systemCloudConfig: { upsert: jest.fn() },
    $executeRaw: jest.fn(),
    $transaction: jest.fn(async (cb: any) => cb(db)),
  };
  return { db, service: new CloudAccountContextsService(db as never) };
}

describe('OpenStack account binding, discovery, flavor availability, and capabilities', () => {
  const previousKey = process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
  beforeEach(() => { clearOpenStackTokenCache(); process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = 'ab'.repeat(32); });
  afterEach(() => { clearOpenStackTokenCache(); jest.restoreAllMocks(); });
  afterAll(() => { if (previousKey === undefined) delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY; else process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = previousKey; });

  const mockBind = (regions = ['RegionOne']) => jest.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(tokenResp(regions))
    .mockResolvedValueOnce(jsonResponse({ regions: regions.map((id) => ({ id, description: id })) }))
    .mockResolvedValueOnce(jsonResponse({ availabilityZoneInfo: [{ zoneName: 'nova', zoneState: { available: true } }] }))
    .mockResolvedValueOnce(jsonResponse({ networks: [{ id: EXT_NET_ID, name: 'public-ext', 'router:external': true, subnets: [], tags: [] }] }));

  it('verifies Keystone v3, encrypts secrets, resolves external network, syncs sibling contexts & rejects missing key/bucket', async () => {
    const { db, service } = fixture();
    delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    await expect(service.saveAccountBinding(baseInput)).rejects.toThrow('加密密钥未配置');
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = 'ab'.repeat(32);
    await expect(service.saveAccountBinding({ ...baseInput, imageImportBucket: 'oss-not-allowed' })).rejects.toThrow('Glance');
    expect(fetchSpy).not.toHaveBeenCalled();

    mockBind();
    const saved = await service.saveAccountBinding(baseInput);
    expect(saved).toMatchObject({
      provider: 'openstack', accountUid: EXPECTED_ACCOUNT_UID, regionId: 'RegionOne', zoneId: 'nova', isActive: false, status: 'ready', imageImportBucket: '', bucketStatus: 'unconfigured',
      providerConfig: { authUrl: AUTH_URL, authType: 'application_credential', projectId: PROJECT_ID, projectName: 'cyber-range-project', externalNetworkId: EXT_NET_ID, externalNetworkName: 'public-ext', novncPublicBaseUrl: 'https://novnc.lab.local', dnsNameservers: ['223.5.5.5'], bootFromVolume: true },
    });
    expect(saved).not.toHaveProperty('accessKeyId');
    expect(saved).not.toHaveProperty('accessKeySecret');
    expect(JSON.stringify(db.cloudAccountContext.upsert.mock.calls)).not.toContain(baseInput.accessKeySecret);
    expect(await service.getCredentials(saved.id, { requireReady: true })).toMatchObject({ provider: 'openstack', accountUid: EXPECTED_ACCOUNT_UID, accessKeyId: baseInput.accessKeyId, accessKeySecret: baseInput.accessKeySecret, providerConfig: expect.objectContaining({ projectId: PROJECT_ID, externalNetworkId: EXT_NET_ID }) });
    await expect(service.getCredentials(saved.id, { requireImageImportBucket: true })).rejects.toThrow('Glance');

    // Sibling regional context receives updated providerConfig
    db.cloudAccountContext.findMany.mockResolvedValueOnce([{ id: 'openstack-context-region-two' }]);
    mockBind(['RegionOne', 'RegionTwo']);
    await service.saveAccountBinding({ ...baseInput, providerConfig: { ...baseInput.providerConfig, novncPublicBaseUrl: 'https://novnc-v2.lab.local' } });
    expect(db.cloudAccountContext.update).toHaveBeenCalledWith({ where: { id: 'openstack-context-region-two' }, data: { providerConfig: expect.objectContaining({ novncPublicBaseUrl: 'https://novnc-v2.lab.local' }) } });
  });

  it('supports testConnection, discoverResources, error sanitization & SystemConfigService flavor availability', async () => {
    const { db, service } = fixture();
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = String(input);
      if (u.endsWith('/auth/tokens')) return tokenResp();
      if (u.endsWith('/regions')) return jsonResponse({ regions: [{ id: 'RegionOne' }] });
      if (u.includes('/os-availability-zone')) return jsonResponse({ availabilityZoneInfo: [{ zoneName: 'nova', zoneState: { available: true } }] });
      if (u.includes('/networks')) return jsonResponse({ networks: [{ id: EXT_NET_ID, name: 'public-ext', 'router:external': true, subnets: [], tags: [] }] });
      if (u.includes('/flavors/detail')) return jsonResponse({ flavors: [{ id: 'flv-2c4g', name: 'range.2c4g', vcpus: 2, ram: 4096, disk: 40 }, { id: 'flv-4c8g', name: 'range.4c8g', vcpus: 4, ram: 8192, disk: 80 }, { id: 'flv-dis', name: 'disabled.2c4g', vcpus: 2, ram: 4096, disk: 40, 'OS-FLV-DISABLED:disabled': true }] });
      if (u.includes('/limits')) return jsonResponse({ limits: { absolute: { maxTotalCores: 128, totalCoresUsed: 12, maxTotalRAMSize: 262144, totalRAMUsed: 24576, maxTotalInstances: 100, totalInstancesUsed: 6 } } });
      return jsonResponse({ error: { message: `unexpected ${u}` } }, 404);
    });
    const probe = { accessKeyId: baseInput.accessKeyId, accessKeySecret: baseInput.accessKeySecret, providerConfig: baseInput.providerConfig };
    expect(await service.testOpenStackConnection(probe)).toMatchObject({ ok: true, provider: 'openstack', accountUid: EXPECTED_ACCOUNT_UID, projectId: PROJECT_ID, regions: ['RegionOne'] });
    expect(await service.discoverOpenStackResources(probe)).toMatchObject({
      provider: 'openstack', accountUid: EXPECTED_ACCOUNT_UID, selectedRegionId: 'RegionOne',
      availabilityZones: [{ zoneName: 'nova', available: true }],
      externalNetworks: [expect.objectContaining({ id: EXT_NET_ID, name: 'public-ext' })],
      flavors: expect.arrayContaining([expect.objectContaining({ id: 'flv-2c4g', name: 'range.2c4g', vcpus: 2, ram: 4096 })]),
      computeLimits: expect.objectContaining({ maxTotalCores: 128 }),
    });
    expect(db.cloudAccountContext.upsert).not.toHaveBeenCalled();

    const avail = await new SystemConfigService(db as never, service).getInstanceTypeAvailabilityInContext(
      { cpu: 2, memory: 4 },
      { provider: 'openstack', cloudAccountContextId: 'os-ctx-1', accountUid: EXPECTED_ACCOUNT_UID, accountUidResolved: true, defaultRegion: 'RegionOne', defaultZoneId: 'nova', accessKeyId: baseInput.accessKeyId, accessKeySecret: baseInput.accessKeySecret, imageImportBucket: '', providerConfig: { authUrl: AUTH_URL, authType: 'application_credential', projectId: PROJECT_ID } },
    );
    expect(avail).toMatchObject({ cpu: 2, memory: 4, regionId: 'RegionOne', zoneId: 'nova', exactAvailable: true, warning: null, matches: [{ instanceTypeId: 'range.2c4g', cpu: 2, memoryGiB: 4, family: 'openstack', architecture: 'X86_64' }] });

    // Error sanitization
    clearOpenStackTokenCache();
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({ error: { code: 403, message: 'INTERNAL_SECRET_LEAK' } }, 403));
    const e1 = await service.testOpenStackConnection(probe).catch((e) => e);
    expect(e1.message).toContain('OpenStack 连通性测试失败'); expect(e1.message).not.toContain('INTERNAL_SECRET_LEAK');
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({ error: { code: 403, message: 'REMOTE_BODY_LEAK' } }, 403));
    const e2 = await service.discoverOpenStackResources(probe).catch((e) => e);
    expect(e2.message).toContain('OpenStack 资源发现失败'); expect(e2.message).not.toContain('REMOTE_BODY_LEAK');
    expect(makeKeystoneTokenResponse()).toBeTruthy();
  });

  it('exposes accurate fine-grained capabilities across Alibaba, Tencent, and OpenStack workspaces', async () => {
    const spaces = [
      { id: 'space-ali', provider: 'alibaba_cloud', accountUid: '111', displayName: '阿里云', isReadOnly: false, activeCloudAccountContextId: 'ctx-ali', cloudAccountContextRows: [{ id: 'ctx-ali', cloudWorkspaceId: 'space-ali', provider: 'alibaba_cloud', accountUid: '111', displayName: 'ali', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', imageImportBucket: 'oss-b', bucketStatus: 'ready', providerConfig: null, status: 'ready', lastVerifiedAt: null }] },
      { id: 'space-tc', provider: 'tencent_cloud', accountUid: '222', displayName: '腾讯云', isReadOnly: false, activeCloudAccountContextId: 'ctx-tc', cloudAccountContextRows: [{ id: 'ctx-tc', cloudWorkspaceId: 'space-tc', provider: 'tencent_cloud', accountUid: '222', displayName: 'tc', regionId: 'ap-shanghai', zoneId: 'ap-shanghai-2', imageImportBucket: '', bucketStatus: 'unconfigured', providerConfig: null, status: 'ready', lastVerifiedAt: null }] },
      { id: 'space-os', provider: 'openstack', accountUid: EXPECTED_ACCOUNT_UID, displayName: 'OpenStack', isReadOnly: false, activeCloudAccountContextId: 'ctx-os', cloudAccountContextRows: [{ id: 'ctx-os', cloudWorkspaceId: 'space-os', provider: 'openstack', accountUid: EXPECTED_ACCOUNT_UID, displayName: 'os', regionId: 'RegionOne', zoneId: 'nova', imageImportBucket: '', bucketStatus: 'unconfigured', providerConfig: { authUrl: AUTH_URL, authType: 'application_credential', projectId: PROJECT_ID }, status: 'ready', lastVerifiedAt: null }] },
    ];
    const listed = await new CloudWorkspacesService({ cloudWorkspace: { findMany: jest.fn(async () => spaces) } } as never).list({ id: 'mgr', username: 'admin', role: 'admin', isPlatformManager: true, cloudWorkspaceId: null });
    expect(listed[0].capabilities).toEqual({ provisioning: true, rangeProvisioning: true, imageImport: true, imageExport: false, objectStorage: true, billingSync: true, powerControl: true, nodeReset: true, expiryUpdate: true, guestDnsCommand: true, platformBackup: true, containerSingle: false, containerNetwork: false, containerMixedNetwork: false });
    expect(listed[1].capabilities).toEqual({ provisioning: true, rangeProvisioning: false, imageImport: false, imageExport: false, objectStorage: false, billingSync: true, powerControl: true, nodeReset: true, expiryUpdate: true, guestDnsCommand: true, platformBackup: false, containerSingle: false, containerNetwork: false, containerMixedNetwork: false });
    expect(listed[2].capabilities).toEqual({ provisioning: true, rangeProvisioning: true, imageImport: true, imageExport: true, objectStorage: false, billingSync: true, powerControl: true, nodeReset: true, expiryUpdate: true, guestDnsCommand: false, platformBackup: true, containerSingle: true, containerNetwork: true, containerMixedNetwork: true });
    expect((listed[2].contexts[0] as any).providerConfig).toEqual({ authUrl: AUTH_URL, authType: 'application_credential', projectId: PROJECT_ID });
  });
});
