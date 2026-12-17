import { CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { CloudWorkspacesService } from '../src/admin/cloud-workspaces.service';
import { clearOpenStackTokenCache } from '../src/admin/openstack-client';
import { buildOpenStackAccountUid } from '../src/admin/openstack-types';
import { SystemConfigService } from '../src/admin/system-config.service';

const PROJECT_ID = 'a1b2c3d4e5f64789a0123456789abcde';
const EXT_NET_ID = '990e8400-e29b-41d4-a716-446655440004';
const AUTH_URL = 'https://keystone.lab.local:5000/v3';
const EXPECTED_ACCOUNT_UID = buildOpenStackAccountUid(AUTH_URL, PROJECT_ID);

const baseInput = {
  provider: 'openstack' as const,
  regionId: 'RegionOne',
  zoneId: 'nova',
  accessKeyId: 'app-cred-id-001',
  accessKeySecret: 'app-cred-secret-001',
  providerConfig: {
    authUrl: AUTH_URL,
    authType: 'application_credential' as const,
    externalNetworkName: 'public-ext',
    novncPublicBaseUrl: 'https://novnc.lab.local',
    dnsNameservers: ['223.5.5.5'],
    bootFromVolume: true,
  },
};

function keystoneTokenResponse(regions = ['RegionOne']) {
  return new Response(
    JSON.stringify({
      token: {
        issued_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        project: { id: PROJECT_ID, name: 'cyber-range-project' },
        user: { id: 'os-user-1', name: 'operator' },
        catalog: [
          {
            type: 'identity',
            endpoints: regions.map((r) => ({ interface: 'public', region_id: r, region: r, url: AUTH_URL })),
          },
          {
            type: 'compute',
            endpoints: regions.map((r) => ({
              interface: 'public',
              region_id: r,
              region: r,
              url: `https://nova.${r.toLowerCase()}.local:8774/v2.1`,
            })),
          },
          {
            type: 'network',
            endpoints: regions.map((r) => ({
              interface: 'public',
              region_id: r,
              region: r,
              url: `https://neutron.${r.toLowerCase()}.local:9696`,
            })),
          },
          {
            type: 'image',
            endpoints: regions.map((r) => ({
              interface: 'public',
              region_id: r,
              region: r,
              url: `https://glance.${r.toLowerCase()}.local:9292`,
            })),
          },
        ],
      },
    }),
    {
      status: 201,
      headers: { 'Content-Type': 'application/json', 'X-Subject-Token': 'tok-os-test' },
    },
  );
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

function fixture() {
  let context: any = null;
  let workspace: any = null;
  const db = {
    cloudWorkspace: {
      findUnique: jest.fn(async () => workspace),
      findUniqueOrThrow: jest.fn(async () => workspace),
      upsert: jest.fn(async ({ create, update }) => {
        workspace = workspace
          ? { ...workspace, ...update }
          : { id: 'openstack-workspace', isReadOnly: false, activeCloudAccountContextId: null, archivedAt: null, ...create };
        return workspace;
      }),
      update: jest.fn(async ({ data }) => {
        workspace = { ...workspace, ...data };
        return workspace;
      }),
      updateMany: jest.fn(async ({ data }) => {
        workspace = { ...workspace, ...data };
        return { count: 1 };
      }),
    },
    cloudAccountContext: {
      findUnique: jest.fn(async () => context),
      findUniqueOrThrow: jest.fn(async () => context),
      findFirst: jest.fn(async () => (context ? { regionId: context.regionId, zoneId: context.zoneId } : null)),
      findMany: jest.fn(async () => (context ? [context] : [])),
      upsert: jest.fn(async ({ create, update }) => {
        context = context
          ? { ...context, ...update }
          : { id: 'openstack-context', createdAt: new Date(), updatedAt: new Date(), ...create };
        return context;
      }),
      updateMany: jest.fn(),
      update: jest.fn(),
    },
    systemCloudConfig: { upsert: jest.fn() },
    $executeRaw: jest.fn(),
    $transaction: jest.fn(),
  };
  db.$transaction.mockImplementation(async (callback) => callback(db));
  return { db, service: new CloudAccountContextsService(db as never) };
}

describe('OpenStack account binding, discovery, flavor availability, and capabilities', () => {
  const previousKey = process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;

  beforeEach(() => {
    clearOpenStackTokenCache();
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = 'ab'.repeat(32);
  });

  afterEach(() => {
    clearOpenStackTokenCache();
    jest.restoreAllMocks();
  });

  afterAll(() => {
    if (previousKey === undefined) delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
    else process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = previousKey;
  });

  function mockValidOpenStackBind() {
    return jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(keystoneTokenResponse(['RegionOne']))
      .mockResolvedValueOnce(json({ regions: [{ id: 'RegionOne', description: 'Primary' }] }))
      .mockResolvedValueOnce(json({ availabilityZoneInfo: [{ zoneName: 'nova', zoneState: { available: true } }] }))
      .mockResolvedValueOnce(
        json({ networks: [{ id: EXT_NET_ID, name: 'public-ext', 'router:external': true, subnets: [], tags: [] }] }),
      );
  }

  it('verifies Keystone v3, encrypts secret, resolves external network ID, and persists providerConfig', async () => {
    const { db, service } = fixture();
    mockValidOpenStackBind();

    const saved = await service.saveAccountBinding(baseInput);
    expect(saved).toMatchObject({
      provider: 'openstack',
      accountUid: EXPECTED_ACCOUNT_UID,
      regionId: 'RegionOne',
      zoneId: 'nova',
      isActive: false,
      status: 'ready',
      imageImportBucket: '',
      bucketStatus: 'unconfigured',
      providerConfig: {
        authUrl: AUTH_URL,
        authType: 'application_credential',
        projectId: PROJECT_ID,
        projectName: 'cyber-range-project',
        externalNetworkId: EXT_NET_ID,
        externalNetworkName: 'public-ext',
        novncPublicBaseUrl: 'https://novnc.lab.local',
        dnsNameservers: ['223.5.5.5'],
        bootFromVolume: true,
      },
    });
    expect(saved).not.toHaveProperty('accessKeyId');
    expect(saved).not.toHaveProperty('accessKeySecret');
    expect(JSON.stringify(db.cloudAccountContext.upsert.mock.calls)).not.toContain(baseInput.accessKeySecret);

    const creds = await service.getCredentials(saved.id, { requireReady: true });
    expect(creds).toMatchObject({
      provider: 'openstack',
      accountUid: EXPECTED_ACCOUNT_UID,
      accessKeyId: baseInput.accessKeyId,
      accessKeySecret: baseInput.accessKeySecret,
      providerConfig: expect.objectContaining({ projectId: PROJECT_ID, externalNetworkId: EXT_NET_ID }),
    });

    await expect(service.getCredentials(saved.id, { requireImageImportBucket: true })).rejects.toThrow('Glance');
  });

  it('rejects missing encryption key or invalid inputs before any OpenStack network call', async () => {
    delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
    const { db, service } = fixture();
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(service.saveAccountBinding(baseInput)).rejects.toThrow('加密密钥未配置');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(db.cloudAccountContext.upsert).not.toHaveBeenCalled();

    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = 'ab'.repeat(32);
    await expect(
      service.saveAccountBinding({ ...baseInput, imageImportBucket: 'oss-not-allowed' }),
    ).rejects.toThrow('Glance');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('supports testOpenStackConnection and discoverOpenStackResources without persisting credentials', async () => {
    const { db, service } = fixture();
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/auth/tokens')) return keystoneTokenResponse(['RegionOne']);
      if (url.endsWith('/regions')) return json({ regions: [{ id: 'RegionOne' }] });
      if (url.includes('/os-availability-zone')) {
        return json({ availabilityZoneInfo: [{ zoneName: 'nova', zoneState: { available: true } }] });
      }
      if (url.includes('/networks')) {
        return json({ networks: [{ id: EXT_NET_ID, name: 'public-ext', 'router:external': true, subnets: [], tags: [] }] });
      }
      if (url.includes('/flavors/detail')) {
        return json({ flavors: [{ id: 'flv-2c4g', name: 'range.2c4g', vcpus: 2, ram: 4096, disk: 40 }] });
      }
      if (url.includes('/limits')) {
        return json({
          limits: {
            absolute: {
              maxTotalCores: 128,
              totalCoresUsed: 12,
              maxTotalRAMSize: 262144,
              totalRAMUsed: 24576,
              maxTotalInstances: 100,
              totalInstancesUsed: 6,
            },
          },
        });
      }
      return json({ error: { message: `unexpected ${url}` } }, 404);
    });

    const testResult = await service.testOpenStackConnection({
      accessKeyId: baseInput.accessKeyId,
      accessKeySecret: baseInput.accessKeySecret,
      providerConfig: baseInput.providerConfig,
    });
    expect(testResult).toMatchObject({
      ok: true,
      provider: 'openstack',
      accountUid: EXPECTED_ACCOUNT_UID,
      projectId: PROJECT_ID,
      regions: ['RegionOne'],
    });

    const discovered = await service.discoverOpenStackResources({
      accessKeyId: baseInput.accessKeyId,
      accessKeySecret: baseInput.accessKeySecret,
      providerConfig: baseInput.providerConfig,
    });
    expect(discovered).toMatchObject({
      provider: 'openstack',
      accountUid: EXPECTED_ACCOUNT_UID,
      selectedRegionId: 'RegionOne',
      availabilityZones: [{ zoneName: 'nova', available: true }],
      externalNetworks: [expect.objectContaining({ id: EXT_NET_ID, name: 'public-ext' })],
      flavors: [expect.objectContaining({ id: 'flv-2c4g', name: 'range.2c4g', vcpus: 2, ram: 4096 })],
      computeLimits: expect.objectContaining({ maxTotalCores: 128 }),
    });
    expect(db.cloudAccountContext.upsert).not.toHaveBeenCalled();
  });

  it('resolves OpenStack Nova flavors via SystemConfigService.getInstanceTypeAvailabilityInContext', async () => {
    const { db, service } = fixture();
    const systemConfig = new SystemConfigService(db as never, service);
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(keystoneTokenResponse(['RegionOne']))
      .mockResolvedValueOnce(
        json({
          flavors: [
            { id: 'flv-1', name: 'range.2c4g', vcpus: 2, ram: 4096, disk: 40 },
            { id: 'flv-2', name: 'range.4c8g', vcpus: 4, ram: 8192, disk: 80 },
            { id: 'flv-disabled', name: 'disabled.2c4g', vcpus: 2, ram: 4096, disk: 40, 'OS-FLV-DISABLED:disabled': true },
          ],
        }),
      );

    const snapshot = await systemConfig.getInstanceTypeAvailabilityInContext(
      { cpu: 2, memory: 4 },
      {
        provider: 'openstack',
        cloudAccountContextId: 'os-ctx-1',
        accountUid: EXPECTED_ACCOUNT_UID,
        accountUidResolved: true,
        defaultRegion: 'RegionOne',
        defaultZoneId: 'nova',
        accessKeyId: baseInput.accessKeyId,
        accessKeySecret: baseInput.accessKeySecret,
        imageImportBucket: '',
        providerConfig: { authUrl: AUTH_URL, authType: 'application_credential', projectId: PROJECT_ID },
      },
    );

    expect(snapshot).toMatchObject({
      cpu: 2,
      memory: 4,
      regionId: 'RegionOne',
      zoneId: 'nova',
      exactAvailable: true,
      warning: null,
      matches: [{ instanceTypeId: 'range.2c4g', cpu: 2, memoryGiB: 4, family: 'openstack', architecture: 'X86_64' }],
    });
  });

  it('exposes accurate fine-grained capabilities across Alibaba, Tencent, and OpenStack workspaces', async () => {
    const manager = { id: 'mgr', username: 'admin', role: 'admin' as const, isPlatformManager: true, cloudWorkspaceId: null };
    const spaces = [
      { id: 'space-ali', provider: 'alibaba_cloud', accountUid: '111', displayName: '阿里云', isReadOnly: false, activeCloudAccountContextId: 'ctx-ali' },
      { id: 'space-tc', provider: 'tencent_cloud', accountUid: '222', displayName: '腾讯云', isReadOnly: false, activeCloudAccountContextId: 'ctx-tc' },
      { id: 'space-os', provider: 'openstack', accountUid: EXPECTED_ACCOUNT_UID, displayName: 'OpenStack', isReadOnly: false, activeCloudAccountContextId: 'ctx-os' },
    ];
    const contexts = [
      { id: 'ctx-ali', cloudWorkspaceId: 'space-ali', provider: 'alibaba_cloud', accountUid: '111', displayName: 'ali', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', imageImportBucket: 'oss-b', bucketStatus: 'ready', providerConfig: null, status: 'ready', lastVerifiedAt: null },
      { id: 'ctx-tc', cloudWorkspaceId: 'space-tc', provider: 'tencent_cloud', accountUid: '222', displayName: 'tc', regionId: 'ap-shanghai', zoneId: 'ap-shanghai-2', imageImportBucket: '', bucketStatus: 'unconfigured', providerConfig: null, status: 'ready', lastVerifiedAt: null },
      { id: 'ctx-os', cloudWorkspaceId: 'space-os', provider: 'openstack', accountUid: EXPECTED_ACCOUNT_UID, displayName: 'os', regionId: 'RegionOne', zoneId: 'nova', imageImportBucket: '', bucketStatus: 'unconfigured', providerConfig: { authUrl: AUTH_URL, authType: 'application_credential', projectId: PROJECT_ID }, status: 'ready', lastVerifiedAt: null },
    ];
    const db = {
      cloudWorkspace: {
        findMany: jest.fn(async () =>
          spaces.map((space) => ({
            ...space,
            cloudAccountContextRows: contexts.filter((ctx) => ctx.cloudWorkspaceId === space.id),
          })),
        ),
      },
    };
    const workspacesService = new CloudWorkspacesService(db as never);
    const listed = await workspacesService.list(manager);

    expect(listed[0].capabilities).toEqual({
      provisioning: true,
      rangeProvisioning: true,
      imageImport: true,
      imageExport: false,
      objectStorage: true,
      billingSync: true,
      powerControl: true,
      nodeReset: true,
      expiryUpdate: true,
      guestDnsCommand: true,
      platformBackup: true,
      containerSingle: false,
      containerNetwork: false,
      containerMixedNetwork: false,
    });
    expect(listed[1].capabilities).toEqual({
      provisioning: true,
      rangeProvisioning: process.env.TENCENTCLOUD_RANGE_NAT_EXECUTION_ENABLED === '1',
      imageImport: true,
      imageExport: false,
      objectStorage: true,
      billingSync: true,
      powerControl: true,
      nodeReset: true,
      expiryUpdate: true,
      guestDnsCommand: true,
      platformBackup: false,
      containerSingle: false,
      containerNetwork: false,
      containerMixedNetwork: false,
    });
    expect(listed[2].capabilities).toEqual({
      provisioning: true,
      rangeProvisioning: true,
      imageImport: true,
      imageExport: true,
      objectStorage: false,
      billingSync: true,
      powerControl: true,
      nodeReset: true,
      expiryUpdate: true,
      guestDnsCommand: false,
      platformBackup: true,
      containerSingle: true,
      containerNetwork: true,
      containerMixedNetwork: true,
    });
    expect((listed[2].contexts[0] as any).providerConfig).toEqual({
      authUrl: AUTH_URL,
      authType: 'application_credential',
      projectId: PROJECT_ID,
    });
  });

  it('P1-1: sanitizes remote OpenStack error messages in test and discovery endpoints', async () => {
    const { service } = fixture();
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      json({ error: { code: 403, title: 'Forbidden', message: 'INTERNAL_SECRET_DIAGNOSTIC_LEAK' } }, 403),
    );

    const err = await service
      .testOpenStackConnection({
        accessKeyId: baseInput.accessKeyId,
        accessKeySecret: baseInput.accessKeySecret,
        providerConfig: baseInput.providerConfig,
      })
      .catch((e) => e);
    expect(err.message).toContain('OpenStack 连通性测试失败');
    expect(err.message).not.toContain('INTERNAL_SECRET_DIAGNOSTIC_LEAK');

    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      json({ error: { code: 403, title: 'Forbidden', message: 'ANOTHER_REMOTE_BODY_LEAK' } }, 403),
    );
    const discoverErr = await service
      .discoverOpenStackResources({
        accessKeyId: baseInput.accessKeyId,
        accessKeySecret: baseInput.accessKeySecret,
        providerConfig: baseInput.providerConfig,
      })
      .catch((e) => e);
    expect(discoverErr.message).toContain('OpenStack 资源发现失败');
    expect(discoverErr.message).not.toContain('ANOTHER_REMOTE_BODY_LEAK');
  });

  it('P2: syncs updated providerConfig to sibling regional OpenStack contexts when explicit regionId is saved', async () => {
    const { db, service } = fixture();
    mockValidOpenStackBind();
    await service.saveAccountBinding(baseInput);

    // Simulate a sibling regional context in the same workspace
    db.cloudAccountContext.findMany.mockResolvedValueOnce([{ id: 'openstack-context-region-two' }]);
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(keystoneTokenResponse(['RegionOne', 'RegionTwo']))
      .mockResolvedValueOnce(json({ regions: [{ id: 'RegionOne' }, { id: 'RegionTwo' }] }))
      .mockResolvedValueOnce(json({ availabilityZoneInfo: [{ zoneName: 'nova', zoneState: { available: true } }] }))
      .mockResolvedValueOnce(
        json({ networks: [{ id: EXT_NET_ID, name: 'public-ext', 'router:external': true, subnets: [], tags: [] }] }),
      );

    await service.saveAccountBinding({
      ...baseInput,
      providerConfig: {
        ...baseInput.providerConfig,
        novncPublicBaseUrl: 'https://novnc-v2.lab.local',
      },
    });

    expect(db.cloudAccountContext.update).toHaveBeenCalledWith({
      where: { id: 'openstack-context-region-two' },
      data: {
        providerConfig: expect.objectContaining({
          novncPublicBaseUrl: 'https://novnc-v2.lab.local',
        }),
      },
    });
  });
});
