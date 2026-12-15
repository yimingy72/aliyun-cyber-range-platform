import {
  clearOpenStackTokenCache,
  OpenStackClient,
  OpenStackRequestError,
  type OpenStackComputeLimits,
  type OpenStackFlavor,
  type OpenStackImage,
  type OpenStackNetworkQuotaDetails,
  type OpenStackVolumeLimits,
} from '../src/admin/openstack-client';
import {
  assertOpenStackImagesAvailable,
  assertOpenStackNetworkAndVolumeQuotas,
  estimateOpenStackRangeQuotaDemand,
  selectOpenStackHostFlavors,
  shouldBootOpenStackHostFromVolume,
} from '../src/provisioning/openstack-flavor-scheduler';
import type { ResolvedProvisioningRuntimeConfig } from '../src/provisioning/provisioning.types';

const PROJECT_ID = 'a1b2c3d4e5f64789a0123456789abcde';
const IMAGE_UUID = '660e8400-e29b-41d4-a716-446655440001';
const WIN_IMAGE_UUID = '660e8400-e29b-41d4-a716-446655440002';

const baseAccount: ResolvedProvisioningRuntimeConfig = {
  provider: 'openstack',
  accountUid: `abcd1234:${PROJECT_ID}`,
  cloudAccountContextId: 'ctx-os-1',
  accessKeyId: 'app-cred-id',
  accessKeySecret: 'app-cred-secret',
  defaultRegion: 'RegionOne',
  defaultZoneId: 'nova',
  providerConfig: {
    authUrl: 'https://keystone.local:5000/v3',
    authType: 'application_credential',
    projectId: PROJECT_ID,
    externalNetworkId: '990e8400-e29b-41d4-a716-446655440004',
    externalNetworkName: 'public',
    bootFromVolume: false,
  },
};

const sampleFlavors: OpenStackFlavor[] = [
  { id: 'flv-disabled', name: 'm1.disabled', vcpus: 2, ram: 4096, disk: 40, disabled: true },
  { id: 'flv-small-disk', name: 'm1.small-disk', vcpus: 2, ram: 4096, disk: 20, disabled: false },
  { id: 'flv-exact', name: 'm1.medium', vcpus: 2, ram: 4096, disk: 50, disabled: false },
  { id: 'flv-over-ram', name: 'm1.medium-highmem', vcpus: 2, ram: 8192, disk: 50, disabled: false },
  { id: 'flv-large', name: 'm1.large', vcpus: 4, ram: 8192, disk: 80, disabled: false },
  { id: 'flv-zero-disk', name: 'm1.zerodisk', vcpus: 4, ram: 8192, disk: 0, disabled: false },
];

const healthyLimits: OpenStackComputeLimits = {
  maxTotalInstances: 20,
  totalInstancesUsed: 2,
  maxTotalCores: 64,
  totalCoresUsed: 8,
  maxTotalRAMSize: 131072,
  totalRAMUsed: 16384,
};

function makeNetworkQuotas(
  overrides: Partial<OpenStackNetworkQuotaDetails> = {},
): OpenStackNetworkQuotaDetails {
  return {
    router: { limit: 10, used: 1, reserved: 0 },
    network: { limit: 20, used: 2, reserved: 0 },
    subnet: { limit: 20, used: 2, reserved: 0 },
    port: { limit: 100, used: 10, reserved: 0 },
    floatingip: { limit: 20, used: 2, reserved: 0 },
    securityGroup: { limit: 50, used: 5, reserved: 0 },
    securityGroupRule: { limit: 500, used: 20, reserved: 0 },
    ...overrides,
  };
}

function makeVolumeLimits(overrides: Partial<OpenStackVolumeLimits> = {}): OpenStackVolumeLimits {
  return {
    maxTotalVolumes: 20,
    totalVolumesUsed: 2,
    maxTotalVolumeGigabytes: 1000,
    totalGigabytesUsed: 100,
    ...overrides,
  };
}

describe('OpenStack Flavor scheduler & Nova/Neutron/Cinder quota preflight', () => {
  afterEach(() => {
    clearOpenStackTokenCache();
    jest.restoreAllMocks();
  });

  it('prefers exact vCPU/RAM match, excludes disabled flavors, and enforces ephemeral disk size', async () => {
    const client = {
      listFlavors: jest.fn().mockResolvedValue(sampleFlavors),
      getComputeLimits: jest.fn().mockResolvedValue(healthyLimits),
    };

    const result = await selectOpenStackHostFlavors(
      baseAccount,
      [{ key: 'dmz', vcpus: 2, memoryGiB: 4, systemDiskGiB: 40, bootFromVolume: false }],
      { client },
    );

    expect(result.dmz).toEqual({
      flavorId: 'flv-exact',
      flavorName: 'm1.medium',
      vcpus: 2,
      ramMiB: 4096,
      diskGiB: 50,
      bootFromVolume: false,
    });
  });

  it('ignores flavor.disk when bootFromVolume is true and picks smallest over-provision when exact match is missing', async () => {
    const client = {
      listFlavors: jest.fn().mockResolvedValue([
        { id: 'flv-tiny-disk', name: 'm1.bfv', vcpus: 2, ram: 4096, disk: 10, disabled: false },
        { id: 'flv-big', name: 'm1.big', vcpus: 8, ram: 16384, disk: 100, disabled: false },
        { id: 'flv-mid', name: 'm1.mid', vcpus: 4, ram: 8192, disk: 40, disabled: false },
      ]),
      getComputeLimits: jest.fn().mockResolvedValue(healthyLimits),
    };

    const result = await selectOpenStackHostFlavors(
      baseAccount,
      [
        { key: 'bfv-host', vcpus: 2, memoryGiB: 4, systemDiskGiB: 80, bootFromVolume: true },
        { key: 'over-host', vcpus: 3, memoryGiB: 6, systemDiskGiB: 80, bootFromVolume: true },
      ],
      { client },
    );

    expect(result['bfv-host'].flavorId).toBe('flv-tiny-disk');
    expect(result['over-host'].flavorId).toBe('flv-mid');
  });

  it('validates explicit flavorId / flavorName pass-through and rejects disabled or undersized ephemeral flavors', async () => {
    const client = {
      listFlavors: jest.fn().mockResolvedValue(sampleFlavors),
      getComputeLimits: jest.fn().mockResolvedValue(healthyLimits),
    };

    const direct = await selectOpenStackHostFlavors(
      baseAccount,
      [{ key: 'h1', flavorName: 'm1.zerodisk', systemDiskGiB: 100, bootFromVolume: false }],
      { client },
    );
    expect(direct.h1.flavorId).toBe('flv-zero-disk');

    await expect(
      selectOpenStackHostFlavors(baseAccount, [{ key: 'h2', flavorId: 'flv-disabled' }], { client }),
    ).rejects.toThrow('不存在或已禁用');

    await expect(
      selectOpenStackHostFlavors(
        baseAccount,
        [{ key: 'h3', flavorId: 'flv-small-disk', systemDiskGiB: 40, bootFromVolume: false }],
        { client },
      ),
    ).rejects.toThrow('本地根盘');
  });

  it('blocks with clear Chinese quota errors when Nova instances/cores/RAM limits are insufficient', async () => {
    const client = {
      listFlavors: jest.fn().mockResolvedValue(sampleFlavors),
      getComputeLimits: jest.fn().mockResolvedValue({
        maxTotalInstances: 3,
        totalInstancesUsed: 2,
        maxTotalCores: 64,
        totalCoresUsed: 0,
        maxTotalRAMSize: 65536,
        totalRAMUsed: 0,
      }),
    };

    await expect(
      selectOpenStackHostFlavors(
        baseAccount,
        [
          { key: 'h1', vcpus: 2, memoryGiB: 4 },
          { key: 'h2', vcpus: 2, memoryGiB: 4 },
        ],
        { client },
      ),
    ).rejects.toThrow('实例配额不足');

    client.getComputeLimits.mockResolvedValueOnce({
      maxTotalInstances: -1,
      totalInstancesUsed: 0,
      maxTotalCores: 4,
      totalCoresUsed: 3,
      maxTotalRAMSize: -1,
      totalRAMUsed: 0,
    });
    await expect(
      selectOpenStackHostFlavors(baseAccount, [{ key: 'h1', vcpus: 2, memoryGiB: 4 }], { client }),
    ).rejects.toThrow('vCPU 配额不足');

    client.getComputeLimits.mockResolvedValueOnce({
      maxTotalInstances: -1,
      totalInstancesUsed: 0,
      maxTotalCores: -1,
      totalCoresUsed: 0,
      maxTotalRAMSize: 4096,
      totalRAMUsed: 2048,
    });
    await expect(
      selectOpenStackHostFlavors(baseAccount, [{ key: 'h1', vcpus: 2, memoryGiB: 4 }], { client }),
    ).rejects.toThrow('内存配额不足');
  });

  it('sanitizes OpenStackRequestError without exposing raw remote response payloads', async () => {
    const client = {
      listFlavors: jest.fn().mockRejectedValue(
        new OpenStackRequestError({
          status: 403,
          code: 'FORBIDDEN',
          message: 'raw secret token leak inside body',
          service: 'compute',
          operation: 'listFlavors',
        }),
      ),
      getComputeLimits: jest.fn().mockResolvedValue(healthyLimits),
    };

    const err = await selectOpenStackHostFlavors(baseAccount, [{ key: 'h1', vcpus: 2, memoryGiB: 4 }], {
      client,
    }).catch((e: Error) => e);
    expect(err.message).toContain('FORBIDDEN');
    expect(err.message).not.toContain('raw secret token leak');
  });

  it('validates Glance image availability, minDisk, and Windows OS metadata', async () => {
    const linuxImage: OpenStackImage = {
      id: IMAGE_UUID,
      name: 'ubuntu-24.04',
      status: 'active',
      minDisk: 20,
      osType: 'linux',
      tags: [],
      properties: {},
    };
    const windowsImage: OpenStackImage = {
      id: WIN_IMAGE_UUID,
      name: 'win-server-2022',
      status: 'active',
      minDisk: 50,
      osType: 'windows',
      tags: [],
      properties: {},
    };
    const client = {
      getImage: jest.fn().mockImplementation(async (id: string) => {
        if (id === IMAGE_UUID) return linuxImage;
        if (id === WIN_IMAGE_UUID) return windowsImage;
        return null;
      }),
    };

    const result = await assertOpenStackImagesAvailable(baseAccount, [IMAGE_UUID, WIN_IMAGE_UUID], {
      client,
    });
    expect(result[IMAGE_UUID]).toMatchObject({ minimumSystemDiskSize: 20, isWindows: false });
    expect(result[WIN_IMAGE_UUID]).toMatchObject({ minimumSystemDiskSize: 50, isWindows: true });

    await expect(
      assertOpenStackImagesAvailable(baseAccount, ['not-a-uuid'], { client }),
    ).rejects.toThrow('镜像 ID 格式无效');
  });

  it('checks Neutron network quotas (all 7 dimensions) and Cinder volume quotas before apply', async () => {
    const demand = estimateOpenStackRangeQuotaDemand({
      network_zones: [
        { key: 'dmz', enable_snat: true },
        { key: 'internal', enable_snat: false },
      ],
      non_snat_zone_mode: 'isolated_router',
      hosts: [
        { key: 'web', boot_from_volume: true, system_disk_size: 40 },
        { key: 'db', boot_from_volume: true, system_disk_size: 80, data_disks: [{ size: 100 }] },
      ],
      network_interfaces: [
        { key: 'web-0', host_key: 'web', device_index: 0 },
        { key: 'web-1', host_key: 'web', device_index: 1 },
        { key: 'db-0', host_key: 'db', device_index: 0 },
      ],
      security_group_rules: [
        { host_key: 'web', device_index: 0, direction: 'ingress', action: 'ACCEPT' },
        { host_key: 'db', device_index: 0, direction: 'ingress', action: 'ACCEPT' },
      ],
      default_egress_allow_all: true,
      eips: [{ key: 'eip-1' }],
      dnat_entries: [{ key: 'dnat-1' }],
    });

    expect(demand.network).toEqual({
      router: 2,
      network: 2,
      subnet: 2,
      port: 6, // 3 NICs + 2 router interfaces + 1 external gateway
      floatingip: 1,
      securityGroup: 3,
      securityGroupRule: 5, // 2 ingress + 3 default egress
    });
    expect(demand.volume).toEqual({
      volumes: 3,
      gigabytes: 220,
    });

    // NIC with port_security_enabled=false (router/firewall VM) should not consume SG or SG rule quota
    const l2Demand = estimateOpenStackRangeQuotaDemand({
      network_zones: [{ key: 'dmz', enable_snat: true }],
      hosts: [{ key: 'fw', boot_from_volume: false }],
      network_interfaces: [
        { key: 'fw-0', host_key: 'fw', device_index: 0, port_security_enabled: false },
        { key: 'fw-1', host_key: 'fw', device_index: 1, port_security_enabled: true },
      ],
      security_group_rules: [
        { host_key: 'fw', device_index: 0, direction: 'ingress', action: 'ACCEPT' },
        { host_key: 'fw', device_index: 1, direction: 'ingress', action: 'ACCEPT' },
      ],
      default_egress_allow_all: true,
      eips: [],
      dnat_entries: [],
    });
    expect(l2Demand.network.securityGroup).toBe(1);
    expect(l2Demand.network.securityGroupRule).toBe(2); // 1 ingress + 1 default egress on fw-1 only

    const client = {
      getNetworkQuotaDetails: jest.fn().mockResolvedValue(makeNetworkQuotas()),
      getVolumeLimits: jest.fn().mockResolvedValue(makeVolumeLimits()),
    };
    await expect(assertOpenStackNetworkAndVolumeQuotas(baseAccount, demand, { client })).resolves.toBeUndefined();

    // Insufficient floatingip
    client.getNetworkQuotaDetails.mockResolvedValueOnce(
      makeNetworkQuotas({ floatingip: { limit: 2, used: 2, reserved: 0 } }),
    );
    await expect(assertOpenStackNetworkAndVolumeQuotas(baseAccount, demand, { client })).rejects.toThrow(
      '浮动 IP（floatingip）配额不足',
    );

    // Insufficient router
    client.getNetworkQuotaDetails.mockResolvedValueOnce(
      makeNetworkQuotas({ router: { limit: 2, used: 1, reserved: 0 } }),
    );
    await expect(assertOpenStackNetworkAndVolumeQuotas(baseAccount, demand, { client })).rejects.toThrow(
      '路由器（router）配额不足',
    );

    // Insufficient Cinder gigabytes
    client.getVolumeLimits.mockResolvedValueOnce(
      makeVolumeLimits({ maxTotalVolumeGigabytes: 250, totalGigabytesUsed: 100 }),
    );
    await expect(assertOpenStackNetworkAndVolumeQuotas(baseAccount, demand, { client })).rejects.toThrow(
      '卷容量（gigabytes）配额不足',
    );

    // Insufficient Cinder volume count
    client.getVolumeLimits.mockResolvedValueOnce(
      makeVolumeLimits({ maxTotalVolumes: 4, totalVolumesUsed: 2 }),
    );
    await expect(assertOpenStackNetworkAndVolumeQuotas(baseAccount, demand, { client })).rejects.toThrow(
      '卷数量（volumes）配额不足',
    );
  });

  it('OpenStackClient.getNetworkQuotaDetails uses details.json and falls back to /quotas + collection counts on 404, and getVolumeLimits reads Cinder /limits', async () => {
    const authPayload = {
      token: {
        issued_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        project: { id: PROJECT_ID, name: 'lab' },
        user: { id: 'u1', name: 'op' },
        catalog: [
          {
            type: 'network',
            endpoints: [{ interface: 'public', region_id: 'RegionOne', url: 'https://neutron.local:9696' }],
          },
          {
            type: 'volumev3',
            endpoints: [
              { interface: 'public', region_id: 'RegionOne', url: `https://cinder.local:8776/v3/${PROJECT_ID}` },
            ],
          },
        ],
      },
    };

    const jsonResp = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });

    // 1. Native details.json + Cinder /limits
    const fetch1 = jest.fn(async (url: string | URL) => {
      const target = String(url);
      if (target.endsWith('/auth/tokens')) {
        return new Response(JSON.stringify(authPayload), {
          status: 201,
          headers: { 'Content-Type': 'application/json', 'X-Subject-Token': 'tok-1' },
        });
      }
      if (target.includes(`/v2.0/quotas/${PROJECT_ID}/details.json`)) {
        return jsonResp({
          quota: {
            router: { limit: 10, used: 3, reserved: 1 },
            network: { limit: 50, used: 4, reserved: 0 },
            subnet: { limit: 50, used: 4, reserved: 0 },
            port: { limit: 200, used: 12, reserved: 0 },
            floatingip: { limit: 25, used: 5, reserved: 0 },
            security_group: { limit: 40, used: 6, reserved: 0 },
            security_group_rule: { limit: 400, used: 18, reserved: 0 },
          },
        });
      }
      if (target.includes(`/v3/${PROJECT_ID}/limits`)) {
        return jsonResp({
          limits: {
            absolute: {
              maxTotalVolumes: 15,
              totalVolumesUsed: 3,
              maxTotalVolumeGigabytes: 500,
              totalGigabytesUsed: 120,
            },
          },
        });
      }
      throw new Error(`Unexpected URL: ${target}`);
    });

    const client1 = new OpenStackClient({
      authUrl: 'https://keystone.local:5000/v3',
      authType: 'application_credential',
      accessKeyId: 'cred-1',
      accessKeySecret: 'sec-1',
      projectId: PROJECT_ID,
      regionId: 'RegionOne',
      fetchImpl: fetch1 as unknown as typeof fetch,
    });

    const details = await client1.getNetworkQuotaDetails('RegionOne');
    expect(details.router).toEqual({ limit: 10, used: 3, reserved: 1 });
    expect(details.securityGroupRule).toEqual({ limit: 400, used: 18, reserved: 0 });

    const volLimits = await client1.getVolumeLimits('RegionOne');
    expect(volLimits).toMatchObject({
      maxTotalVolumes: 15,
      totalVolumesUsed: 3,
      maxTotalVolumeGigabytes: 500,
      totalGigabytesUsed: 120,
    });

    // 2. Fallback when details.json returns 404
    clearOpenStackTokenCache();
    const fetch2 = jest.fn(async (url: string | URL) => {
      const target = String(url);
      if (target.endsWith('/auth/tokens')) {
        return new Response(JSON.stringify(authPayload), {
          status: 201,
          headers: { 'Content-Type': 'application/json', 'X-Subject-Token': 'tok-2' },
        });
      }
      if (target.includes('/details.json')) {
        return jsonResp({ NeutronError: { type: 'PolicyNotAuthorized' } }, 403);
      }
      if (target.endsWith(`/v2.0/quotas/${PROJECT_ID}`)) {
        return jsonResp({
          quota: {
            router: 5,
            network: 10,
            subnet: 10,
            port: 50,
            floatingip: 8,
            security_group: 12,
            security_group_rule: 100,
          },
        });
      }
      if (target.includes('/v2.0/routers')) {
        return jsonResp({ routers: [{ id: 'r1', name: 'r1', project_id: PROJECT_ID }] });
      }
      if (target.includes('/v2.0/networks')) {
        return jsonResp({ networks: [{ id: 'n1', name: 'n1', project_id: PROJECT_ID }] });
      }
      if (target.includes('/v2.0/subnets')) {
        return jsonResp({ subnets: [{ id: 's1', name: 's1', network_id: 'n1', cidr: '10.0.0.0/24', project_id: PROJECT_ID }] });
      }
      if (target.includes('/v2.0/ports')) {
        return jsonResp({ ports: [{ id: 'p1', name: 'p1', network_id: 'n1', project_id: PROJECT_ID }, { id: 'p2', name: 'p2', network_id: 'n1', project_id: PROJECT_ID }] });
      }
      if (target.includes('/v2.0/floatingips')) {
        return jsonResp({ floatingips: [{ id: 'f1', floating_ip_address: '1.2.3.4', floating_network_id: 'ext', project_id: PROJECT_ID }] });
      }
      if (target.includes('/v2.0/security-groups')) {
        return jsonResp({
          security_groups: [
            { id: 'sg1', name: 'default', project_id: PROJECT_ID, security_group_rules: [{ id: 'r1' }, { id: 'r2' }] },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${target}`);
    });

    const client2 = new OpenStackClient({
      authUrl: 'https://keystone.local:5000/v3',
      authType: 'application_credential',
      accessKeyId: 'cred-2',
      accessKeySecret: 'sec-2',
      projectId: PROJECT_ID,
      regionId: 'RegionOne',
      fetchImpl: fetch2 as unknown as typeof fetch,
    });

    const fallback = await client2.getNetworkQuotaDetails('RegionOne');
    expect(fallback).toEqual({
      router: { limit: 5, used: 1, reserved: 0 },
      network: { limit: 10, used: 1, reserved: 0 },
      subnet: { limit: 10, used: 1, reserved: 0 },
      port: { limit: 50, used: 2, reserved: 0 },
      floatingip: { limit: 8, used: 1, reserved: 0 },
      securityGroup: { limit: 12, used: 1, reserved: 0 },
      securityGroupRule: { limit: 100, used: 2, reserved: 0 },
    });
  });

  it('auto-enables bootFromVolume when Cinder is available and custom systemDiskGiB differs from flavor.disk (larger or smaller)', async () => {
    const nineFlavors: OpenStackFlavor[] = [
      { id: 'f-2c2g', name: 'cr.2c2g', vcpus: 2, ram: 2048, disk: 20, disabled: false },
      { id: 'f-4c8g', name: 'cr.4c8g', vcpus: 4, ram: 8192, disk: 60, disabled: false },
      { id: 'f-zero', name: 'cr.zero', vcpus: 2, ram: 4096, disk: 0, disabled: false },
    ];
    const client = {
      listFlavors: jest.fn().mockResolvedValue(nineFlavors),
      getComputeLimits: jest.fn().mockResolvedValue(healthyLimits),
      hasService: jest.fn().mockResolvedValue(true),
    };

    const selected = await selectOpenStackHostFlavors(
      baseAccount, // providerConfig.bootFromVolume = false, but Cinder is available!
      [
        { key: 'larger-disk', flavorName: 'cr.2c2g', systemDiskGiB: 50 },
        { key: 'smaller-disk', flavorName: 'cr.4c8g', systemDiskGiB: 20 },
        { key: 'exact-disk', flavorName: 'cr.2c2g', systemDiskGiB: 20 },
        { key: 'zero-disk', flavorName: 'cr.zero', systemDiskGiB: 25 },
      ],
      { client },
    );

    expect(selected['larger-disk']?.bootFromVolume).toBe(true);
    expect(selected['smaller-disk']?.bootFromVolume).toBe(true);
    expect(selected['exact-disk']?.bootFromVolume).toBe(false);
    expect(selected['zero-disk']?.bootFromVolume).toBe(true);

    expect(
      shouldBootOpenStackHostFromVolume({
        configuredBootFromVolume: false,
        cinderAvailable: false,
        flavorDiskGiB: 20,
        systemDiskGiB: 50,
      }),
    ).toBe(false);
  });
});
