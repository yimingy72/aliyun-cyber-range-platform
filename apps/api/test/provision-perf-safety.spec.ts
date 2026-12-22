import { resolveOpenTofuRangeParallelism } from '../src/provisioning/open-tofu-range-provisioner';
import { clearAliyunCapacityCache, readAliyunCapacity, readAllAliyunInstanceTypes } from '../src/provisioning/aliyun-capacity-read';
import { ShortTtlMetadataCache } from '../src/provisioning/provision-perf.utils';
import { PrismaAdminRepository } from '../src/database/prisma-admin.repository';
import { clearAliyunImageSystemDiskCache } from '../src/admin/aliyun-image-capacity';
import { clearTencentCapacityCache, selectTencentHostInstanceTypes } from '../src/provisioning/tencent-cloud-zone-instance-scheduler';

describe('provisioning parallelism, metadata cache isolation, and batch persistence safety', () => {
  let savedCacheFlag: string | undefined;

  beforeEach(() => {
    savedCacheFlag = process.env.PROVISION_METADATA_CACHE_ENABLED;
    clearAliyunCapacityCache();
    clearAliyunImageSystemDiskCache();
    clearTencentCapacityCache();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (savedCacheFlag === undefined) delete process.env.PROVISION_METADATA_CACHE_ENABLED;
    else process.env.PROVISION_METADATA_CACHE_ENABLED = savedCacheFlag;
    clearAliyunCapacityCache();
    clearAliyunImageSystemDiskCache();
    clearTencentCapacityCache();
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
});
