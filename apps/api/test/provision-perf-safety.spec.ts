import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { HostCloudReleaseDeadline } from '../src/admin/admin.repository';
import * as imageCapacity from '../src/admin/aliyun-image-capacity';
import { clearAliyunImageSystemDiskCache } from '../src/admin/aliyun-image-capacity';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { PrismaAdminRepository } from '../src/database/prisma-admin.repository';
import { clearAliyunCapacityCache, readAliyunCapacity, readAllAliyunInstanceTypes } from '../src/provisioning/aliyun-capacity-read';
import { selectZoneAndHostInstanceTypes } from '../src/provisioning/aliyun-zone-instance-scheduler';
import * as deadlines from '../src/provisioning/cloud-release-deadlines';
import { OpenTofuRangeProvisioner, resolveOpenTofuRangeParallelism } from '../src/provisioning/open-tofu-range-provisioner';
import { ShortTtlMetadataCache } from '../src/provisioning/provision-perf.utils';
import { clearTencentCapacityCache, selectTencentHostInstanceTypes } from '../src/provisioning/tencent-cloud-zone-instance-scheduler';

describe('provisioning parallelism, metadata cache isolation, and batch persistence safety', () => {
  let tmpRoot: string;
  let savedCacheFlag: string | undefined;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'provision-perf-safety-'));
    savedCacheFlag = process.env.PROVISION_METADATA_CACHE_ENABLED;
    clearAliyunCapacityCache();
    clearAliyunImageSystemDiskCache();
    clearTencentCapacityCache();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    if (savedCacheFlag === undefined) delete process.env.PROVISION_METADATA_CACHE_ENABLED;
    else process.env.PROVISION_METADATA_CACHE_ENABLED = savedCacheFlag;
    clearAliyunCapacityCache();
    clearAliyunImageSystemDiskCache();
    clearTencentCapacityCache();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('validates OPENTOFU_RANGE_PARALLELISM env parsing and fallback bounds', () => {
    const warnings: string[] = [];
    expect(resolveOpenTofuRangeParallelism({}, (m) => warnings.push(m))).toBe(12);
    expect(warnings).toHaveLength(0);

    expect(
      resolveOpenTofuRangeParallelism(
        { OPENTOFU_RANGE_PARALLELISM: 'not-a-num', OPENTOFU_PARALLELISM: '8' },
        (m) => warnings.push(m),
      ),
    ).toBe(8);
    expect(warnings).toHaveLength(1);

    expect(
      resolveOpenTofuRangeParallelism(
        { OPENTOFU_RANGE_PARALLELISM: '99', OPENTOFU_PARALLELISM: '0' },
        (m) => warnings.push(m),
      ),
    ).toBe(12);
    expect(warnings).toHaveLength(3);
  });

  it('caches only complete aggregated DescribeInstanceTypes pagination results, never partial pages', async () => {
    process.env.PROVISION_METADATA_CACHE_ENABLED = '1';
    let page1Calls = 0;
    let page2Calls = 0;
    jest.spyOn(global, 'fetch').mockImplementation(async (inputUrl) => {
      const token = new URL(String(inputUrl)).searchParams.get('NextToken');
      if (!token) {
        page1Calls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            NextToken: `tok-${page1Calls}`,
            InstanceTypes: { InstanceType: [{ InstanceTypeId: 'ecs.g7.large', CpuArchitecture: 'X86', CpuCoreCount: 2, MemorySize: 8 }] },
          }),
        } as Response;
      }
      page2Calls += 1;
      if (page2Calls === 1) {
        return { ok: false, status: 400, json: async () => ({ Code: 'InvalidNextToken' }) } as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          InstanceTypes: { InstanceType: [{ InstanceTypeId: 'ecs.c7.large', CpuArchitecture: 'X86', CpuCoreCount: 2, MemorySize: 4 }] },
        }),
      } as Response;
    });

    const pageInput = { accessKeyId: 'ak-page', accessKeySecret: 'sk-page', regionId: 'cn-hangzhou', pageSize: 100 };
    await expect(readAllAliyunInstanceTypes(pageInput)).rejects.toThrow('InvalidNextToken');
    const allTypes = await readAllAliyunInstanceTypes(pageInput);
    expect(allTypes.map((item) => item.InstanceTypeId)).toEqual(['ecs.g7.large', 'ecs.c7.large']);
    expect((await readAllAliyunInstanceTypes(pageInput)).map((item) => item.InstanceTypeId)).toEqual(['ecs.g7.large', 'ecs.c7.large']);
    expect(page1Calls).toBe(2);

    await readAliyunCapacity({ accessKeyId: 'ak-page', accessKeySecret: 'sk-page', regionId: 'cn-hangzhou', action: 'DescribeInstanceTypes' });
    await readAliyunCapacity({ accessKeyId: 'ak-page', accessKeySecret: 'sk-page', regionId: 'cn-hangzhou', action: 'DescribeInstanceTypes' });
    expect(page1Calls).toBe(4);
  });

  it('rejects malformed Tencent InstanceTypeQuotaSet without caching it', async () => {
    let tcAttempt = 0;
    jest.spyOn(global, 'fetch').mockImplementation(async () => {
      tcAttempt += 1;
      if (tcAttempt === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ Response: { RequestId: 'tc-bad', InstanceTypeQuotaSet: [{ Zone: 'ap-beijing-1', InstanceChargeType: 'POSTPAID_BY_HOUR', InstanceType: 'S5.MEDIUM4', Cpu: 2, Memory: 4, Status: 'SELL' }] } }),
        } as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ Response: { RequestId: 'tc-ok', InstanceTypeQuotaSet: [{ Zone: 'ap-shanghai-2', InstanceChargeType: 'POSTPAID_BY_HOUR', InstanceType: 'S5.MEDIUM4', Cpu: 2, Memory: 4, Status: 'SELL', CpuType: 'Intel' }] } }),
      } as Response;
    });
    const tcAccount = {
      provider: 'tencent_cloud' as const,
      defaultRegion: 'ap-shanghai',
      defaultZoneId: 'ap-shanghai-2',
      accessKeyId: 'tc-ak-p23',
      accessKeySecret: 'tc-sk-p23',
      accountUid: '100002',
      cloudAccountContextId: 'tc-ctx-p23',
    };
    await expect(selectTencentHostInstanceTypes(tcAccount, [{ key: 'h1', cpu: 2, memory: 4 }])).rejects.toThrow(
      'Tencent saleable type response is incomplete or outside the frozen zone',
    );
    expect(await selectTencentHostInstanceTypes(tcAccount, [{ key: 'h1', cpu: 2, memory: 4 }])).toEqual({ h1: { instanceType: 'S5.MEDIUM4', cpu: 2 } });
    expect(tcAttempt).toBe(2);
  });

  it('isolates ShortTtlMetadataCache clones and clear() epochs, and verifies Prisma batch row counts', async () => {
    const cache = new ShortTtlMetadataCache<{ items: string[] }>(16);
    let releaseShared!: () => void;
    const sharedGate = new Promise<void>((resolve) => { releaseShared = resolve; });
    const pA = cache.getOrLoad('shared-zero', 0, async () => { await sharedGate; return { items: ['orig'] }; });
    const pB = cache.getOrLoad('shared-zero', 0, async () => ({ items: ['should-not-run'] }));
    releaseShared();
    const [resA, resB] = await Promise.all([pA, pB]);
    resA.items.push('mutated-by-A');
    expect(resB.items).toEqual(['orig']);

    let releaseStale!: () => void;
    const staleGate = new Promise<void>((resolve) => { releaseStale = resolve; });
    const stalePromise = cache.getOrLoad('epoch-key', 60_000, async () => { await staleGate; return { items: ['stale'] }; });
    cache.clear();
    expect(await cache.getOrLoad('epoch-key', 60_000, async () => ({ items: ['fresh'] }))).toEqual({ items: ['fresh'] });
    releaseStale();
    await stalePromise;
    expect(await cache.getOrLoad('epoch-key', 60_000, async () => ({ items: ['unexpected'] }))).toEqual({ items: ['fresh'] });

    const prismaRepo = new PrismaAdminRepository({
      rangeInstance: { createMany: jest.fn(async () => ({ count: 2 })), findMany: jest.fn(async () => []) },
      provisionJob: { createMany: jest.fn(async () => ({ count: 2 })) },
      $executeRaw: jest.fn(async () => 1),
    } as any);
    await expect(
      prismaRepo.createSingleInstanceBatchMembers({
        batchId: 'batch-p25',
        triggeredBy: 'alice',
        members: [
          { name: 'm1', ownerUserId: 'alice', status: 'creating', instanceMode: 'single' },
          { name: 'm2', ownerUserId: 'alice', status: 'creating', instanceMode: 'single' },
        ],
      }),
    ).rejects.toThrow('Batched single-instance lastJobId update count mismatch: expected 2, updated 1');
  });

  it('isolates regional capacity metadata cache across workspaces/accounts and never caches upstream errors', async () => {
    process.env.PROVISION_METADATA_CACHE_ENABLED = '1';
    let fetchCount = 0;
    const actionCounts: Record<string, number> = {};
    jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const params = new URL(String(input)).searchParams;
      const action = params.get('Action') ?? 'unknown';
      const ak = params.get('AccessKeyId') ?? '';
      fetchCount += 1;
      actionCounts[action] = (actionCounts[action] ?? 0) + 1;
      if (ak === 'broken-ak') {
        return { ok: false, status: 400, json: async () => ({ Code: 'InvalidAccessKeyId.NotFound' }) } as Response;
      }
      if (action === 'DescribeInstanceTypes') {
        if (!params.get('NextToken')) {
          return {
            ok: true,
            json: async () => ({
              NextToken: 'page-2',
              InstanceTypes: { InstanceType: [{ InstanceTypeId: 'ecs.page1.large', CpuArchitecture: 'x86_64', CpuCoreCount: 2, MemorySize: 4, EniQuantity: 2 }] },
            }),
          } as Response;
        }
        return {
          ok: true,
          json: async () => ({
            InstanceTypes: {
              InstanceType: [
                { InstanceTypeId: ak === 'ak-a' ? 'ecs.type-a.large' : 'ecs.type-b.large', CpuArchitecture: 'x86_64', CpuCoreCount: 2, MemorySize: 4, EniQuantity: 3 },
              ],
            },
          }),
        } as Response;
      }
      if (action === 'DescribeAvailableResource') {
        return {
          ok: true,
          json: async () => ({
            AvailableZones: {
              AvailableZone: {
                AvailableResources: {
                  AvailableResource: {
                    Type: 'InstanceType',
                    SupportedResources: {
                      SupportedResource: [{ Value: ak === 'ak-a' ? 'ecs.type-a.large' : 'ecs.type-b.large', Status: 'Available' }],
                    },
                  },
                },
              },
            },
          }),
        } as Response;
      }
      throw new Error(`Unexpected action ${action}`);
    });

    const runScheduler = (ak: string) =>
      selectZoneAndHostInstanceTypes({
        regionId: 'cn-hangzhou',
        defaultZoneId: 'cn-hangzhou-h',
        systemDiskCategory: 'cloud_essd',
        account: { accessKeyId: ak, accessKeySecret: `${ak}-secret` },
        hostRequests: [
          { hostKey: 'h1', cpu: 2, memoryGiB: 4, preferredInstanceTypes: ['ecs.type-a.large', 'ecs.type-b.large'], networkInterfaceCount: 1 },
          { hostKey: 'h2', cpu: 2, memoryGiB: 4, preferredInstanceTypes: ['ecs.type-a.large', 'ecs.type-b.large'], networkInterfaceCount: 1 },
        ],
      });

    const first = await runInCloudWorkspace(
      { cloudWorkspaceId: 'ws-a', provider: 'alibaba_cloud', accountUid: '111', actorUserId: 'u1' },
      () => runScheduler('ak-a'),
    );
    expect(first.hostInstanceTypes).toEqual({ h1: 'ecs.type-a.large', h2: 'ecs.type-a.large' });
    expect(fetchCount).toBe(3);

    const warm = await runInCloudWorkspace(
      { cloudWorkspaceId: 'ws-a', provider: 'alibaba_cloud', accountUid: '111', actorUserId: 'u1' },
      () => runScheduler('ak-a'),
    );
    expect(warm.hostInstanceTypes).toEqual({ h1: 'ecs.type-a.large', h2: 'ecs.type-a.large' });
    expect(fetchCount).toBe(3);

    // Different account/workspace MUST NOT reuse ws-a/ak-a cache
    const other = await runInCloudWorkspace(
      { cloudWorkspaceId: 'ws-b', provider: 'alibaba_cloud', accountUid: '222', actorUserId: 'u2' },
      () => runScheduler('ak-b'),
    );
    expect(other.hostInstanceTypes).toEqual({ h1: 'ecs.type-b.large', h2: 'ecs.type-b.large' });
    expect(fetchCount).toBe(6);

    // Upstream errors are never cached
    await expect(readAliyunCapacity({ accessKeyId: 'broken-ak', accessKeySecret: 's', regionId: 'cn-hangzhou', action: 'DescribeZones' })).rejects.toThrow();
    await expect(readAliyunCapacity({ accessKeyId: 'broken-ak', accessKeySecret: 's', regionId: 'cn-hangzhou', action: 'DescribeZones' })).rejects.toThrow();
    expect(actionCounts.DescribeZones).toBe(2);
  });

  it('never passes -refresh=false when retrying a range with persisted network-only state or preserveWorkspaceState=true', async () => {
    const rangeModuleDir = path.join(tmpRoot, 'infra/opentofu/modules/alicloud-enterprise-range');
    const singleModuleDir = path.join(tmpRoot, 'infra/opentofu/modules/alicloud-vpc-single-ecs');
    const workspacesRootDir = path.join(tmpRoot, 'workspaces');
    await fs.mkdir(rangeModuleDir, { recursive: true });
    await fs.mkdir(singleModuleDir, { recursive: true });
    await fs.writeFile(path.join(rangeModuleDir, 'main.tf'), '# stub\n');
    await fs.writeFile(path.join(singleModuleDir, 'main.tf'), '# stub\n');

    const account = {
      provider: 'alibaba_cloud' as const,
      cloudAccountContextId: 'ctx-retry',
      accountUid: 'uid-retry',
      accountUidResolved: true,
      defaultRegion: 'cn-hangzhou',
      defaultZoneId: 'cn-hangzhou-h',
      accessKeyId: 'retry-ak',
      accessKeySecret: 'retry-sk',
      imageImportBucket: 'retry-bucket',
    };
    const tags = {
      CreatedBy: 'cyber-range-platform',
      RangeInstanceId: 'range-net-only-retry',
      PlatformScope: 'user',
      PlatformUserId: 'alice',
      CloudAccountUid: account.accountUid,
      CloudAccountContextId: account.cloudAccountContextId,
      PlatformCreateJobId: 'pj-retry-1',
    };

    const existingWorkspaceDir = path.join(workspacesRootDir, 'range-net-only-retry');
    await fs.mkdir(existingWorkspaceDir, { recursive: true });
    await fs.writeFile(
      path.join(existingWorkspaceDir, 'terraform.tfstate'),
      JSON.stringify({
        version: 4,
        lineage: 'net-only-lineage',
        serial: 1,
        resources: [
          { module: 'module.range', type: 'alicloud_vpc', name: 'range', mode: 'managed', instances: [{ attributes: { id: 'vpc-existing', tags } }] },
          { module: 'module.range', type: 'alicloud_vswitch', name: 'zones', mode: 'managed', instances: [{ index_key: 'dmz', attributes: { id: 'vsw-existing', tags } }] },
        ],
      }),
    );

    let frozenDeadline = '';
    jest.spyOn(imageCapacity, 'readAliyunImageSystemDisk').mockResolvedValue({
      imageId: 'm-imgretry',
      minimumSystemDiskSize: 40,
      requestId: 'req-img-retry',
    });
    jest.spyOn(deadlines, 'verifyCloudReleaseDeadlines').mockImplementation(async (input) =>
      Object.fromEntries(
        Object.entries(input.hostIds).map(([hostKey, cloudInstanceId]) => [
          hostKey,
          {
            ...input.deadlines[hostKey]!,
            cloudInstanceId,
            cloudReleaseAt: frozenDeadline || input.deadlines[hostKey]?.cloudReleaseAt || new Date(Date.now() + 2 * 3600_000).toISOString(),
            verifiedAt: new Date().toISOString(),
            status: 'verified' as const,
          },
        ]),
      ),
    );
    jest.spyOn(global, 'fetch').mockImplementation(async (inputUrl) => {
      const action = new URL(String(inputUrl)).searchParams.get('Action');
      if (action === 'DescribeInstanceTypes') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ InstanceTypes: { InstanceType: [{ InstanceTypeId: 'ecs.e-c1m1.large', CpuArchitecture: 'X86', CpuCoreCount: 2, MemorySize: 2, EniQuantity: 2 }] } }),
        } as Response;
      }
      if (action === 'DescribeAvailableResource') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ AvailableZones: { AvailableZone: [{ AvailableResources: { AvailableResource: [{ Type: 'InstanceType', SupportedResources: { SupportedResource: [{ Status: 'Available', Value: 'ecs.e-c1m1.large' }] } }] } }] } }),
        } as Response;
      }
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    });

    const planCalls: Array<{ planFilePath: string; refresh?: boolean }> = [];
    const runner = {
      init: jest.fn(async () => ({ stdout: '', stderr: '' })),
      plan: jest.fn(async (options: any) => {
        planCalls.push({ planFilePath: options.planFilePath, refresh: options.refresh });
        await fs.writeFile(options.planFilePath, 'plan');
        return { stdout: '', stderr: '' };
      }),
      showPlan: jest.fn(async (options: any) => {
        const isNet = options.planFilePath.endsWith('host-network.tfplan');
        const netChanges = [
          { address: 'module.range.alicloud_vpc.range', type: 'alicloud_vpc', mode: 'managed', change: { actions: ['no-op'] } },
          { address: 'module.range.alicloud_vswitch.zones["dmz"]', type: 'alicloud_vswitch', mode: 'managed', change: { actions: ['no-op'] } },
        ];
        const hostChanges = [{ address: 'module.range.alicloud_instance.hosts["web"]', type: 'alicloud_instance', mode: 'managed', change: { actions: ['create'] } }];
        const selected = isNet ? netChanges : [...netChanges, ...hostChanges];
        return {
          format_version: '1.2',
          terraform_version: '1.13.1',
          errored: false,
          resource_changes: selected,
          planned_values: { root_module: { resources: selected.map((item) => ({ address: item.address, mode: 'managed' })) } },
        };
      }),
      apply: jest.fn(async (options: any) => {
        const rangeId = path.basename(options.workspaceDir);
        const isSingle = rangeId.startsWith('single-');
        const appliedTags = { ...tags, RangeInstanceId: rangeId };
        await fs.writeFile(
          path.join(options.workspaceDir, 'terraform.tfstate'),
          JSON.stringify({
            version: 4,
            lineage: isSingle ? 'single-lineage' : 'net-only-lineage',
            serial: 2,
            resources: [
              { module: 'module.range', type: 'alicloud_vpc', name: 'range', mode: 'managed', instances: [{ attributes: { id: 'vpc-existing', tags: appliedTags } }] },
              { module: 'module.range', type: 'alicloud_vswitch', name: 'zones', mode: 'managed', instances: [{ index_key: 'dmz', attributes: { id: 'vsw-existing', tags: appliedTags } }] },
              { module: 'module.range', type: 'alicloud_instance', name: 'hosts', mode: 'managed', instances: [{ index_key: 'web', attributes: { id: 'i-web', system_disk_id: 'd-web', tags: appliedTags } }] },
            ],
          }),
        );
        return { stdout: '', stderr: '' };
      }),
      output: jest.fn(async () => ({
        public_entry: { value: { host_role: 'web', public_ip: '203.0.113.30', private_ip: '10.10.1.10', ssh: 'ssh root@203.0.113.30' } },
        resource_summary: { value: { vpc_id: 'vpc-existing', subnet_ids: { dmz: 'vsw-existing' }, host_ids: { web: 'i-web' } } },
      })),
    };

    const provisioner = new OpenTofuRangeProvisioner({
      projectRootDir: tmpRoot,
      workspacesRootDir,
      runner: runner as any,
      env: { OPENTOFU_INSTANCE_TYPE_PREFERENCES: 'ecs.e-c1m1.large' },
    });

    await provisioner.create({
      rangeInstanceId: 'range-net-only-retry',
      templateModulePath: 'infra/opentofu/modules/alicloud-enterprise-range',
      allocatedCidr: '10.10.0.0/16',
      expiresAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
      preserveWorkspaceState: true,
      runtimeConfig: account,
      runtimeCredentials: { web: { username: 'root', password: 'RetryPass!1' } },
      billingTags: tags,
      onHostCreationPhase: async (records: Record<string, HostCloudReleaseDeadline>) => {
        frozenDeadline = Object.values(records)[0]!.cloudReleaseAt;
      },
      topologySpec: {
        vpcCidr: '10.10.0.0/16',
        networkZones: [{ key: 'dmz', name: 'DMZ', purpose: 'entry', cidr: '10.10.1.0/24', isPublicEntry: true }],
        hosts: [{ key: 'web', name: 'web', zoneKey: 'dmz', role: 'entry', privateIp: '10.10.1.10', exposePublic: true }],
        publicEntry: { hostKey: 'web', protocols: [{ protocol: 'ssh', port: 22 }] },
      },
      compiledProvisionSpec: { hosts: [{ key: 'web', imageId: 'm-imgretry' }] },
    });
    expect(planCalls.length).toBeGreaterThanOrEqual(2);
    expect(planCalls.every((p) => p.refresh === undefined)).toBe(true);

    // Single-instance retry with preserveWorkspaceState=true (both existing state and absent state)
    const singleWorkspaceDir = path.join(workspacesRootDir, 'single-retry-1');
    await fs.mkdir(singleWorkspaceDir, { recursive: true });
    await fs.writeFile(
      path.join(singleWorkspaceDir, 'terraform.tfstate'),
      JSON.stringify({
        version: 4,
        lineage: 'single-lineage',
        serial: 1,
        resources: [{ module: 'module.single', type: 'alicloud_vpc', name: 'vpc', mode: 'managed', instances: [{ attributes: { id: 'vpc-s1' } }] }],
      }),
    );
    const baseSingleInput = {
      instanceMode: 'single' as const,
      allocatedCidr: null,
      templateModulePath: 'infra/opentofu/modules/alicloud-vpc-single-ecs',
      preserveWorkspaceState: true,
      runtimeConfig: account,
      runtimeCredentials: { primary: { username: 'root', password: 'SingleRetry!1' } },
      singleInstanceConfig: {
        hostKey: 'primary', hostName: 'single-retry', cpu: 2, memory: 2, imageId: 'm-imgretry',
        instanceType: 'ecs.e-c1m1.large', systemDiskSize: 40, systemDiskCategory: 'cloud_essd',
        osType: 'linux', networkProfileId: 'np-1', assignedVswitchId: 'vsw-s1', publicIpEnabled: true,
      } as any,
      singleNetworkProfile: {
        id: 'np-1', name: 'default', vpcId: 'vpc-s1', vpcCidr: '10.20.0.0/16',
        vswitchIds: ['vsw-s1'], vswitchCidrs: ['10.20.1.0/24'], securityGroupId: 'sg-s1',
        zoneId: account.defaultZoneId, regionId: account.defaultRegion,
      } as any,
    };

    for (const id of ['single-retry-1', 'single-preserve-empty']) {
      planCalls.length = 0;
      await provisioner.create({ ...baseSingleInput, rangeInstanceId: id });
      expect(planCalls).toHaveLength(1);
      expect(planCalls[0]!.refresh).toBeUndefined();
    }
  });
});
