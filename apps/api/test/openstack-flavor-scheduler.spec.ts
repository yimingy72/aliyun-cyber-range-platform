import {
  clearOpenStackTokenCache,
  OpenStackClient,
  OpenStackRequestError,
  type OpenStackComputeLimits,
  type OpenStackFlavor,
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
import { jsonResponse, makeFlavor, makeGlanceImage, makeKeystoneTokenResponse, makeOpenStackRuntimeConfig, OS_IDS } from './support/openstack-harness';

const PROJECT_ID = OS_IDS.projectId;
const IMAGE_UUID = OS_IDS.imageId;
const WIN_IMAGE_UUID = '660e8400-e29b-41d4-a716-446655440002';
const baseAccount = makeOpenStackRuntimeConfig();

const sampleFlavors: OpenStackFlavor[] = [
  makeFlavor({ id: 'flv-disabled', name: 'm1.disabled', vcpus: 2, ram: 4096, disk: 40, disabled: true }),
  makeFlavor({ id: 'flv-small-disk', name: 'm1.small-disk', vcpus: 2, ram: 4096, disk: 20 }),
  makeFlavor({ id: 'flv-exact', name: 'm1.medium', vcpus: 2, ram: 4096, disk: 50 }),
  makeFlavor({ id: 'flv-over-ram', name: 'm1.medium-highmem', vcpus: 2, ram: 8192, disk: 50 }),
  makeFlavor({ id: 'flv-large', name: 'm1.large', vcpus: 4, ram: 8192, disk: 80 }),
  makeFlavor({ id: 'flv-zero-disk', name: 'm1.zerodisk', vcpus: 4, ram: 8192, disk: 0 }),
];
const healthyLimits: OpenStackComputeLimits = { maxTotalInstances: 20, totalInstancesUsed: 2, maxTotalCores: 64, totalCoresUsed: 8, maxTotalRAMSize: 131072, totalRAMUsed: 16384 };
const makeNetQ = (o: Partial<OpenStackNetworkQuotaDetails> = {}): OpenStackNetworkQuotaDetails => ({
  router: { limit: 10, used: 1, reserved: 0 }, network: { limit: 20, used: 2, reserved: 0 }, subnet: { limit: 20, used: 2, reserved: 0 },
  port: { limit: 100, used: 10, reserved: 0 }, floatingip: { limit: 20, used: 2, reserved: 0 }, securityGroup: { limit: 50, used: 5, reserved: 0 }, securityGroupRule: { limit: 500, used: 20, reserved: 0 }, ...o,
});
const makeVolL = (o: Partial<OpenStackVolumeLimits> = {}): OpenStackVolumeLimits => ({ maxTotalVolumes: 20, totalVolumesUsed: 2, maxTotalVolumeGigabytes: 1000, totalGigabytesUsed: 100, ...o });

describe('OpenStack Flavor scheduler & Nova/Neutron/Cinder quota preflight', () => {
  afterEach(() => { clearOpenStackTokenCache(); jest.restoreAllMocks(); });

  it('selects flavors (exact/BFV/over-provision/pass-through/auto-BFV), checks Nova quotas, sanitizes errors & validates Glance images', async () => {
    const client = { listFlavors: jest.fn().mockResolvedValue(sampleFlavors), getComputeLimits: jest.fn().mockResolvedValue(healthyLimits) };
    expect((await selectOpenStackHostFlavors(baseAccount, [{ key: 'dmz', vcpus: 2, memoryGiB: 4, systemDiskGiB: 40, bootFromVolume: false }], { client })).dmz)
      .toEqual({ flavorId: 'flv-exact', flavorName: 'm1.medium', vcpus: 2, ramMiB: 4096, diskGiB: 50, bootFromVolume: false });

    const bfvClient = { listFlavors: jest.fn().mockResolvedValue([makeFlavor({ id: 'flv-tiny-disk', name: 'm1.bfv', disk: 10 }), makeFlavor({ id: 'flv-big', name: 'm1.big', vcpus: 8, ram: 16384, disk: 100 }), makeFlavor({ id: 'flv-mid', name: 'm1.mid', vcpus: 4, ram: 8192, disk: 40 })]), getComputeLimits: jest.fn().mockResolvedValue(healthyLimits) };
    const bfvRes = await selectOpenStackHostFlavors(baseAccount, [{ key: 'bfv-host', vcpus: 2, memoryGiB: 4, systemDiskGiB: 80, bootFromVolume: true }, { key: 'over-host', vcpus: 3, memoryGiB: 6, systemDiskGiB: 80, bootFromVolume: true }], { client: bfvClient });
    expect([bfvRes['bfv-host'].flavorId, bfvRes['over-host'].flavorId]).toEqual(['flv-tiny-disk', 'flv-mid']);

    // Explicit flavorId/Name + disabled/undersized rejections
    expect((await selectOpenStackHostFlavors(baseAccount, [{ key: 'h1', flavorName: 'm1.zerodisk', systemDiskGiB: 100, bootFromVolume: false }], { client })).h1.flavorId).toBe('flv-zero-disk');
    await expect(selectOpenStackHostFlavors(baseAccount, [{ key: 'h2', flavorId: 'flv-disabled' }], { client })).rejects.toThrow('不存在或已禁用');
    await expect(selectOpenStackHostFlavors(baseAccount, [{ key: 'h3', flavorId: 'flv-small-disk', systemDiskGiB: 40, bootFromVolume: false }], { client })).rejects.toThrow('本地根盘');

    // Nova quota errors (instances, vCPU, RAM)
    client.getComputeLimits.mockResolvedValueOnce({ maxTotalInstances: 3, totalInstancesUsed: 2, maxTotalCores: 64, totalCoresUsed: 0, maxTotalRAMSize: 65536, totalRAMUsed: 0 });
    await expect(selectOpenStackHostFlavors(baseAccount, [{ key: 'h1', vcpus: 2, memoryGiB: 4 }, { key: 'h2', vcpus: 2, memoryGiB: 4 }], { client })).rejects.toThrow('实例配额不足');
    client.getComputeLimits.mockResolvedValueOnce({ maxTotalInstances: -1, totalInstancesUsed: 0, maxTotalCores: 4, totalCoresUsed: 3, maxTotalRAMSize: -1, totalRAMUsed: 0 });
    await expect(selectOpenStackHostFlavors(baseAccount, [{ key: 'h1', vcpus: 2, memoryGiB: 4 }], { client })).rejects.toThrow('vCPU 配额不足');
    client.getComputeLimits.mockResolvedValueOnce({ maxTotalInstances: -1, totalInstancesUsed: 0, maxTotalCores: -1, totalCoresUsed: 0, maxTotalRAMSize: 4096, totalRAMUsed: 2048 });
    await expect(selectOpenStackHostFlavors(baseAccount, [{ key: 'h1', vcpus: 2, memoryGiB: 4 }], { client })).rejects.toThrow('内存配额不足');

    // Error sanitization
    client.listFlavors.mockRejectedValueOnce(new OpenStackRequestError({ status: 403, code: 'FORBIDDEN', message: 'raw secret token leak', service: 'compute', operation: 'listFlavors' }));
    const err = await selectOpenStackHostFlavors(baseAccount, [{ key: 'h1', vcpus: 2, memoryGiB: 4 }], { client }).catch((e: Error) => e);
    expect(err.message).toContain('FORBIDDEN');
    expect(err.message).not.toContain('raw secret token leak');

    // Auto-BFV when Cinder is available and systemDiskGiB differs from flavor.disk
    const autoBfv = await selectOpenStackHostFlavors(
      baseAccount,
      [{ key: 'larger', flavorName: 'cr.2c2g', systemDiskGiB: 50 }, { key: 'smaller', flavorName: 'cr.4c8g', systemDiskGiB: 20 }, { key: 'exact', flavorName: 'cr.2c2g', systemDiskGiB: 20 }, { key: 'zero', flavorName: 'cr.zero', systemDiskGiB: 25 }],
      { client: { listFlavors: jest.fn().mockResolvedValue([makeFlavor({ id: 'f1', name: 'cr.2c2g', ram: 2048, disk: 20 }), makeFlavor({ id: 'f2', name: 'cr.4c8g', vcpus: 4, ram: 8192, disk: 60 }), makeFlavor({ id: 'f3', name: 'cr.zero', disk: 0 })]), getComputeLimits: jest.fn().mockResolvedValue(healthyLimits), hasService: jest.fn().mockResolvedValue(true) } },
    );
    expect([autoBfv.larger.bootFromVolume, autoBfv.smaller.bootFromVolume, autoBfv.exact.bootFromVolume, autoBfv.zero.bootFromVolume]).toEqual([true, true, false, true]);
    expect(shouldBootOpenStackHostFromVolume({ configuredBootFromVolume: false, cinderAvailable: false, flavorDiskGiB: 20, systemDiskGiB: 50 })).toBe(false);

    // Glance image availability, minDisk & Windows detection
    const imgClient = { getImage: jest.fn(async (id: string) => id === IMAGE_UUID ? makeGlanceImage({ name: 'ubuntu-24.04', minDisk: 20, osType: 'linux' }) : id === WIN_IMAGE_UUID ? makeGlanceImage({ id: WIN_IMAGE_UUID, name: 'win-server-2022', minDisk: 50, osType: 'windows' }) : null) };
    const imgs = await assertOpenStackImagesAvailable(baseAccount, [IMAGE_UUID, WIN_IMAGE_UUID], { client: imgClient });
    expect(imgs[IMAGE_UUID]).toMatchObject({ minimumSystemDiskSize: 20, isWindows: false });
    expect(imgs[WIN_IMAGE_UUID]).toMatchObject({ minimumSystemDiskSize: 50, isWindows: true });
    await expect(assertOpenStackImagesAvailable(baseAccount, ['not-a-uuid'], { client: imgClient })).rejects.toThrow('镜像 ID 格式无效');
  });

  it('estimates & enforces Neutron 7-dimension + Cinder quotas and falls back cleanly when details.json is 403', async () => {
    const demand = estimateOpenStackRangeQuotaDemand({
      network_zones: [{ key: 'dmz', enable_snat: true }, { key: 'internal', enable_snat: false }], non_snat_zone_mode: 'isolated_router',
      hosts: [{ key: 'web', boot_from_volume: true, system_disk_size: 40 }, { key: 'db', boot_from_volume: true, system_disk_size: 80, data_disks: [{ size: 100 }] }],
      network_interfaces: [{ key: 'web-0', host_key: 'web', device_index: 0 }, { key: 'web-1', host_key: 'web', device_index: 1 }, { key: 'db-0', host_key: 'db', device_index: 0 }],
      security_group_rules: [{ host_key: 'web', device_index: 0, direction: 'ingress', action: 'ACCEPT' }, { host_key: 'db', device_index: 0, direction: 'ingress', action: 'ACCEPT' }],
      default_egress_allow_all: true, eips: [{ key: 'eip-1' }], dnat_entries: [{ key: 'dnat-1' }],
    });
    expect(demand).toEqual({ network: { router: 2, network: 2, subnet: 2, port: 6, floatingip: 1, securityGroup: 3, securityGroupRule: 5 }, volume: { volumes: 3, gigabytes: 220 } });

    const l2 = estimateOpenStackRangeQuotaDemand({
      network_zones: [{ key: 'dmz', enable_snat: true }], hosts: [{ key: 'fw', boot_from_volume: false }],
      network_interfaces: [{ key: 'fw-0', host_key: 'fw', device_index: 0, port_security_enabled: false }, { key: 'fw-1', host_key: 'fw', device_index: 1, port_security_enabled: true }],
      security_group_rules: [{ host_key: 'fw', device_index: 0, direction: 'ingress', action: 'ACCEPT' }, { host_key: 'fw', device_index: 1, direction: 'ingress', action: 'ACCEPT' }],
      default_egress_allow_all: true, eips: [], dnat_entries: [],
    });
    expect([l2.network.securityGroup, l2.network.securityGroupRule]).toEqual([1, 2]);

    const qClient = { getNetworkQuotaDetails: jest.fn().mockResolvedValue(makeNetQ()), getVolumeLimits: jest.fn().mockResolvedValue(makeVolL()) };
    await expect(assertOpenStackNetworkAndVolumeQuotas(baseAccount, demand, { client: qClient })).resolves.toBeUndefined();
    qClient.getNetworkQuotaDetails.mockResolvedValueOnce(makeNetQ({ floatingip: { limit: 2, used: 2, reserved: 0 } }));
    await expect(assertOpenStackNetworkAndVolumeQuotas(baseAccount, demand, { client: qClient })).rejects.toThrow('浮动 IP（floatingip）配额不足');
    qClient.getNetworkQuotaDetails.mockResolvedValueOnce(makeNetQ({ router: { limit: 2, used: 1, reserved: 0 } }));
    await expect(assertOpenStackNetworkAndVolumeQuotas(baseAccount, demand, { client: qClient })).rejects.toThrow('路由器（router）配额不足');
    qClient.getVolumeLimits.mockResolvedValueOnce(makeVolL({ maxTotalVolumeGigabytes: 250, totalGigabytesUsed: 100 }));
    await expect(assertOpenStackNetworkAndVolumeQuotas(baseAccount, demand, { client: qClient })).rejects.toThrow('卷容量（gigabytes）配额不足');
    qClient.getVolumeLimits.mockResolvedValueOnce(makeVolL({ maxTotalVolumes: 4, totalVolumesUsed: 2 }));
    await expect(assertOpenStackNetworkAndVolumeQuotas(baseAccount, demand, { client: qClient })).rejects.toThrow('卷数量（volumes）配额不足');

    // OpenStackClient.getNetworkQuotaDetails native details.json + Cinder /limits + 403 fallback
    const mkClient = (fn: (url: string) => Response) => new OpenStackClient({
      authUrl: 'https://keystone.local:5000/v3', authType: 'application_credential', accessKeyId: 'c1', accessKeySecret: 's1', projectId: PROJECT_ID, regionId: 'RegionOne',
      fetchImpl: jest.fn(async (u: any) => String(u).endsWith('/auth/tokens') ? makeKeystoneTokenResponse({ baseUrl: 'https://os.local', projectId: PROJECT_ID }) : fn(String(u))) as never,
    });
    const c1 = mkClient((u) => u.includes('/details.json')
      ? jsonResponse({ quota: { router: { limit: 10, used: 3, reserved: 1 }, network: { limit: 50, used: 4, reserved: 0 }, subnet: { limit: 50, used: 4, reserved: 0 }, port: { limit: 200, used: 12, reserved: 0 }, floatingip: { limit: 25, used: 5, reserved: 0 }, security_group: { limit: 40, used: 6, reserved: 0 }, security_group_rule: { limit: 400, used: 18, reserved: 0 } } })
      : jsonResponse({ limits: { absolute: { maxTotalVolumes: 15, totalVolumesUsed: 3, maxTotalVolumeGigabytes: 500, totalGigabytesUsed: 120 } } }));
    expect((await c1.getNetworkQuotaDetails('RegionOne')).router).toEqual({ limit: 10, used: 3, reserved: 1 });
    expect(await c1.getVolumeLimits('RegionOne')).toMatchObject({ maxTotalVolumes: 15, totalVolumesUsed: 3, maxTotalVolumeGigabytes: 500, totalGigabytesUsed: 120 });

    clearOpenStackTokenCache();
    const c2 = mkClient((u) => {
      if (u.includes('/details.json')) return jsonResponse({ NeutronError: { type: 'PolicyNotAuthorized' } }, 403);
      if (u.endsWith(`/v2.0/quotas/${PROJECT_ID}`)) return jsonResponse({ quota: { router: 5, network: 10, subnet: 10, port: 50, floatingip: 8, security_group: 12, security_group_rule: 100 } });
      if (u.includes('/routers')) return jsonResponse({ routers: [{ id: 'r1', project_id: PROJECT_ID }] });
      if (u.includes('/networks')) return jsonResponse({ networks: [{ id: 'n1', project_id: PROJECT_ID }] });
      if (u.includes('/subnets')) return jsonResponse({ subnets: [{ id: 's1', network_id: 'n1', cidr: '10.0.0.0/24', project_id: PROJECT_ID }] });
      if (u.includes('/ports')) return jsonResponse({ ports: [{ id: 'p1', network_id: 'n1', project_id: PROJECT_ID }, { id: 'p2', network_id: 'n1', project_id: PROJECT_ID }] });
      if (u.includes('/floatingips')) return jsonResponse({ floatingips: [{ id: 'f1', floating_ip_address: '1.2.3.4', floating_network_id: 'ext', project_id: PROJECT_ID }] });
      return jsonResponse({ security_groups: [{ id: 'sg1', project_id: PROJECT_ID, security_group_rules: [{ id: 'r1' }, { id: 'r2' }] }] });
    });
    expect(await c2.getNetworkQuotaDetails('RegionOne')).toEqual({
      router: { limit: 5, used: 1, reserved: 0 }, network: { limit: 10, used: 1, reserved: 0 }, subnet: { limit: 10, used: 1, reserved: 0 },
      port: { limit: 50, used: 2, reserved: 0 }, floatingip: { limit: 8, used: 1, reserved: 0 }, securityGroup: { limit: 12, used: 1, reserved: 0 }, securityGroupRule: { limit: 100, used: 2, reserved: 0 },
    });
  });
});
