import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { AdminRepository, HostCloudReleaseDeadline, ProvisionJobRecord, ProvisionJobStepLogRecord, RangeInstanceRecord } from '../src/admin/admin.repository';
import { SingleInstancesService } from '../src/admin/single-instances.service';
import { SingleInstanceNetworkService } from '../src/admin/single-instance-network.service';
import { SingleInstanceBatchExecutionService } from '../src/admin/single-instance-batch-execution.service';
import { SingleInstanceOpenTofuExecutionService } from '../src/admin/single-instance-opentofu-execution.service';
import { RangeInstanceNodeActionsService } from '../src/admin/range-instance-node-actions.service';
import { SystemConfigService } from '../src/admin/system-config.service';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import { OpenTofuRangeProvisioner, resolveOpenTofuRangeParallelism } from '../src/provisioning/open-tofu-range-provisioner';
import { selectZoneAndHostInstanceTypes } from '../src/provisioning/aliyun-zone-instance-scheduler';
import { clearAliyunCapacityCache, readAliyunCapacity, readAllAliyunInstanceTypes } from '../src/provisioning/aliyun-capacity-read';
import { ShortTtlMetadataCache } from '../src/provisioning/provision-perf.utils';
import { PrismaAdminRepository } from '../src/database/prisma-admin.repository';
import { clearAliyunImageSystemDiskCache, readAliyunImageSystemDisk } from '../src/admin/aliyun-image-capacity';
import { requestTencentCloud, TencentCloudRequestError } from '../src/admin/tencent-cloud-client';
import { clearTencentCapacityCache, selectTencentHostInstanceTypes } from '../src/provisioning/tencent-cloud-zone-instance-scheduler';
import * as imageCapacity from '../src/admin/aliyun-image-capacity';
import * as deadlines from '../src/provisioning/cloud-release-deadlines';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('instance provisioning end-to-end performance and reliability benchmarks', () => {
  let tmpRoot: string;
  let savedCacheFlag: string | undefined;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'perf-provision-bench-'));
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

  it('overlaps API pre-checks and uses batched O(1) member persistence for 5 single instances', async () => {
    const repository = createMemoryAdminRepository();
    const account = {
      provider: 'alibaba_cloud' as const,
      cloudAccountContextId: 'ctx-perf',
      accountUid: 'uid-perf',
      accountUidResolved: true,
      defaultRegion: 'cn-hangzhou',
      defaultZoneId: 'cn-hangzhou-h',
      accessKeyId: 'perf-ak',
      accessKeySecret: 'perf-sk',
      imageImportBucket: 'perf-bucket',
    };
    const image = {
      id: 'asset-perf',
      enabled: true,
      visibility: 'platform',
      provider: account.provider,
      accountUid: account.accountUid,
      regionId: account.defaultRegion,
      sourceSnapshotId: 'snap-perf',
      imageId: 'm-perf-ubuntu',
      displayName: 'Ubuntu Perf',
      defaultHostName: 'perf-host',
    };
    const snapshot = {
      id: 'snap-perf',
      isAvailable: true,
      osType: 'linux',
      platform: 'Ubuntu',
      imageId: image.imageId,
      provider: image.provider,
      accountUid: image.accountUid,
      regionId: image.regionId,
    };
    jest.spyOn(repository, 'getPlatformImageAssetById').mockResolvedValue(image as never);
    jest.spyOn(repository, 'getImageSnapshotById').mockResolvedValue(snapshot as never);

    let activePrechecks = 0;
    let peakPrechecks = 0;
    const config = {
      getExecutionAccountContext: jest.fn(async () => ({ ...account })),
      getInstanceTypeAvailabilityInContext: jest.fn(async () => {
        activePrechecks += 1;
        peakPrechecks = Math.max(peakPrechecks, activePrechecks);
        await delay(60);
        activePrechecks -= 1;
        return { exactAvailable: true, matches: [{ instanceTypeId: 'ecs.e-c1m1.large' }], warning: null };
      }),
    };
    jest.spyOn(imageCapacity, 'readAliyunImageSystemDisk').mockImplementation(async (_acc, imageId) => {
      activePrechecks += 1;
      peakPrechecks = Math.max(peakPrechecks, activePrechecks);
      await delay(60);
      activePrechecks -= 1;
      return { imageId, minimumSystemDiskSize: 40, requestId: 'req-disk' };
    });

    const profile = {
      id: 'net-perf',
      provider: account.provider,
      cloudAccountUid: account.accountUid,
      regionId: account.defaultRegion,
      zoneId: account.defaultZoneId,
      vpcId: 'vpc-perf',
      vpcCidr: '10.200.0.0/16',
      vswitchIds: ['vsw-1', 'vsw-2', 'vsw-3'],
      vswitchCidrs: ['10.200.1.0/24', '10.200.2.0/24', '10.200.3.0/24'],
      securityGroupId: 'sg-perf',
    };
    const network = {
      ensureDefaultProfile: jest.fn(async () => profile),
      allocateVswitch: SingleInstanceNetworkService.prototype.allocateVswitch,
    };

    // Compare simulated sequential 3N writes vs batched 4-query persistence (8ms per SQL round-trip).
    const sqlLatencyMs = 8;
    const makeService = (useBatched: boolean) => {
      const repo = Object.create(repository) as AdminRepository;
      let dbRoundTrips = 0;
      const baseCreateInstance = repository.createRangeInstance.bind(repository);
      const baseCreateJob = repository.createProvisionJob.bind(repository);
      const baseUpdateInstance = repository.updateRangeInstance.bind(repository);
      repo.createRangeInstance = async (input, initialJob) => {
        dbRoundTrips += 1;
        await delay(sqlLatencyMs);
        return baseCreateInstance(input, initialJob);
      };
      repo.createProvisionJob = async (input) => {
        dbRoundTrips += 1;
        await delay(sqlLatencyMs);
        return baseCreateJob(input);
      };
      repo.updateRangeInstance = async (id, input) => {
        dbRoundTrips += 1;
        await delay(sqlLatencyMs);
        return baseUpdateInstance(id, input);
      };
      if (useBatched) {
        repo.createSingleInstanceBatchMembers = async ({ batchId, members, triggeredBy }) => {
          // Simulates 4 constant SQL round-trips: createMany instances, createMany jobs, bulk UPDATE lastJobId, findMany.
          dbRoundTrips += 4;
          await delay(sqlLatencyMs * 4);
          const created: RangeInstanceRecord[] = [];
          for (const member of members) {
            const instance = await baseCreateInstance({ ...member, singleInstanceBatchId: batchId });
            const job = await baseCreateJob({ rangeInstanceId: instance.id, jobType: 'create', triggeredBy });
            created.push(await baseUpdateInstance(instance.id, { lastJobId: job.id }));
          }
          return created;
        };
      }
      repo.withSingleInstanceTransaction = (work) => work(repo);
      const service = new SingleInstancesService(
        repo,
        config as unknown as SystemConfigService,
        network as unknown as SingleInstanceNetworkService,
        { resolveInstanceAccount: jest.fn(async () => account) } as unknown as SingleInstanceBatchExecutionService,
        { dispatch: jest.fn() } as unknown as ProvisioningWorkerService,
        {} as RangeInstanceNodeActionsService,
      );
      return { service, getDbRoundTrips: () => dbRoundTrips };
    };

    const launchInput = {
      name: 'batch-single-5',
      platformImageAssetId: image.id,
      cpu: 2,
      memory: 2,
      quantity: 5,
      expiresAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
    };

    const sequentialRun = makeService(false);
    const seqStart = performance.now();
    const seqResult = await sequentialRun.service.launch(launchInput, 'user-perf');
    const seqElapsedMs = Math.round(performance.now() - seqStart);

    const batchedRun = makeService(true);
    const batchStart = performance.now();
    const batchResult = await batchedRun.service.launch(launchInput, 'user-perf');
    const batchElapsedMs = Math.round(performance.now() - batchStart);

    expect(peakPrechecks).toBe(2);
    expect(seqResult.instances).toHaveLength(5);
    expect(batchResult.instances).toHaveLength(5);
    expect(sequentialRun.getDbRoundTrips()).toBe(15); // 3 * 5
    expect(batchedRun.getDbRoundTrips()).toBe(4); // O(1) batched
    expect(batchElapsedMs).toBeLessThan(seqElapsedMs);
    console.info(
      `BENCH_SINGLE_API_LAUNCH ${JSON.stringify({
        quantity: 5,
        peakPrechecks,
        sequentialDbRoundTrips: sequentialRun.getDbRoundTrips(),
        batchedDbRoundTrips: batchedRun.getDbRoundTrips(),
        sequentialElapsedMs: seqElapsedMs,
        batchedElapsedMs: batchElapsedMs,
      })}`,
    );
  });

  it('deduplicates image checks, uses refresh=false on fresh create, parallelizes completeCreated, and rolls back partial failures cleanly for 5 single instances', async () => {
    const readDiskMock = jest.spyOn(imageCapacity, 'readAliyunImageSystemDisk').mockImplementation(async (_acc, imageId) => {
      await delay(30);
      return { imageId, minimumSystemDiskSize: 20, requestId: 'img-req' };
    });
    jest.spyOn(deadlines, 'verifyCloudReleaseDeadlines').mockImplementation(async (input) => {
      await delay(30);
      return Object.fromEntries(
        Object.entries(input.deadlines).map(([key, record]) => [
          key,
          { ...record, instanceId: input.hostIds[key], status: 'verified' as const, verifiedAt: new Date().toISOString() },
        ]),
      );
    });

    const buildBatchFixture = (failMemberId?: string) => {
      const instances: RangeInstanceRecord[] = [];
      const jobs = new Map<string, ProvisionJobRecord>();
      const stepLogs: ProvisionJobStepLogRecord[] = [];
      const ledger: any[] = [];
      const account = {
        provider: 'alibaba_cloud' as const,
        accountUid: 'uid-bench',
        cloudAccountContextId: 'ctx-bench',
        accountUidResolved: true,
        defaultRegion: 'cn-hangzhou',
        defaultZoneId: 'cn-hangzhou-h',
        accessKeyId: 'bench-ak',
        accessKeySecret: 'bench-sk',
      };
      for (let i = 1; i <= 5; i += 1) {
        const job = {
          id: `job-b-${i}`,
          rangeInstanceId: `member-b-${i}`,
          jobType: 'create',
          status: 'running',
          startedAt: new Date(),
          createdAt: new Date(),
        } as ProvisionJobRecord;
        jobs.set(job.id, job);
        instances.push({
          id: job.rangeInstanceId,
          name: `single-b-${i}`,
          ownerUserId: 'alice',
          instanceMode: 'single',
          status: 'creating',
          cloudProvider: 'alibaba_cloud',
          singleInstanceBatchId: failMemberId ? 'batch-partial' : 'batch-5',
          lastJobId: job.id,
          createdAt: new Date(),
          expiresAt: new Date(Date.now() + 2 * 3600_000),
          resourceSummary: null,
          runtimeTopologyGraph: { nodes: [{ id: `host-${i}`, data: { privateIp: '10.0.0.1' } }] },
          runtimeCredentials: { [`host-${i}`]: { username: 'root', password: `BenchPass0${i}!` } },
          singleInstanceConfig: {
            executionBackend: 'opentofu',
            cloudAccountContextId: account.cloudAccountContextId,
            cloudAccountUid: account.accountUid,
            regionId: account.defaultRegion,
            zoneId: account.defaultZoneId,
            networkProfileId: 'profile-bench',
            assignedVswitchId: 'vsw-bench',
            hostKey: `host-${i}`,
            hostName: `single-b-${i}`,
            resolvedInstanceType: 'ecs.e-c1m1.large',
            imageId: 'm-shared-image',
            systemDiskSize: 40,
            autoReleaseTime: null,
          },
        } as unknown as RangeInstanceRecord);
      }

      const repository = {
        getSingleInstanceBatchWithInstancesById: jest.fn(async () => ({
          batch: { id: failMemberId ? 'batch-partial' : 'batch-5', ownerUserId: 'alice' },
          instances,
        })),
        getSingleInstanceNetworkProfileById: jest.fn(async () => ({
          id: 'profile-bench',
          provider: 'alibaba_cloud',
          status: 'ready',
          cloudAccountUid: account.accountUid,
          cloudAccountContextId: account.cloudAccountContextId,
          regionId: account.defaultRegion,
          zoneId: account.defaultZoneId,
          securityGroupId: 'sg-bench',
          vswitchIds: ['vsw-bench'],
        })),
        getRangeInstanceById: jest.fn(async (id: string) => instances.find((x) => x.id === id) ?? null),
        getProvisionJobById: jest.fn(async (id: string) => jobs.get(id) ?? null),
        listProvisionJobStepLogs: jest.fn(async (jobId: string) => stepLogs.filter((l) => l.jobId === jobId)),
        createProvisionJobStepLog: jest.fn(async (input: Omit<ProvisionJobStepLogRecord, 'id' | 'createdAt' | 'updatedAt'>) => {
          const now = new Date();
          const log = { id: `step-${stepLogs.length + 1}`, createdAt: now, updatedAt: now, ...input };
          stepLogs.push(log);
          return log;
        }),
        heartbeatProvisionJob: jest.fn(async (id: string) => jobs.get(id)?.status === 'running'),
        commitSingleInstanceClaim: jest.fn(async (job: ProvisionJobRecord, patch: object, jobPatch?: object) => {
          const inst = instances.find((x) => x.id === job.rangeInstanceId)!;
          if (inst.lastJobId !== job.id || jobs.get(job.id)?.status !== 'running') return false;
          Object.assign(inst, patch);
          if (jobPatch) Object.assign(jobs.get(job.id)!, jobPatch);
          return true;
        }),
        listBillingLedgerResources: jest.fn(async () => ledger),
        findBillingLedgerResource: jest.fn(async (query: any) =>
          ledger.find((row) => row.cloudResourceId === query.cloudResourceId && row.cloudResourceType === query.cloudResourceType) ?? null),
        createBillingLedgerResource: jest.fn(async (input: any) => {
          const row = { id: `ledger-${ledger.length + 1}`, releasedAt: null, ...input };
          ledger.push(row);
          return row;
        }),
        updateBillingLedgerResource: jest.fn(async (id: string, patch: object) => {
          const row = ledger.find((r) => r.id === id);
          Object.assign(row, patch);
          return row;
        }),
        repairBillingLedgerOrigin: jest.fn(async () => true),
      };

      const cloud = new Map<string, any>();
      let activeDiskCaptures = 0;
      let peakDiskCaptures = 0;
      const native = {
        resolveInstanceAccount: jest.fn(async () => account),
        captureInstanceDisks: jest.fn(async (_item: unknown, _account: unknown, summary: any) => {
          activeDiskCaptures += 1;
          peakDiskCaptures = Math.max(peakDiskCaptures, activeDiskCaptures);
          await delay(40);
          activeDiskCaptures -= 1;
          const hostKey = Object.keys(summary.hostIds)[0]!;
          const diskId = summary.systemDiskIds?.[hostKey] ?? `d-${hostKey}`;
          return {
            ...summary,
            systemDiskIds: { [hostKey]: diskId },
            diskInventoryHostIds: { [hostKey]: summary.hostIds[hostKey] },
            diskOwnershipProofs: { [diskId]: { instanceId: summary.hostIds[hostKey], method: 'persisted', deleteWithInstance: true } },
          };
        }),
        assertInstanceDisksAbsent: jest.fn(async () => undefined),
        readOpenTofuInstances: jest.fn(async (_acc: unknown, ids: string[]) => {
          await delay(30);
          return ids.flatMap((id) => (cloud.has(id) ? [cloud.get(id)] : []));
        }),
        readOpenTofuInstancesByTag: jest.fn(async (inst: RangeInstanceRecord) =>
          [...cloud.values()].filter((v) => v.tags.RangeInstanceId === inst.id)),
        deleteOwnedUntrackedOpenTofuInstances: jest.fn(async (_item: unknown, ids: string[]) => {
          ids.forEach((id) => cloud.delete(id));
        }),
        executeDestroyBatch: jest.fn(),
        executeCreateBatch: jest.fn(),
      };

      let workspace = '';
      let lastPlan: any;
      const stateMembers = new Map<string, any>();
      const saveState = async () => {
        await fs.writeFile(
          path.join(workspace, 'terraform.tfstate'),
          JSON.stringify({
            version: 4,
            lineage: 'bench-lineage',
            serial: 1,
            resources: stateMembers.size
              ? [{
                  module: 'module.single_batch',
                  mode: 'managed',
                  type: 'alicloud_instance',
                  name: 'members',
                  instances: [...stateMembers].map(([index_key, value]) => ({ index_key, ...value })),
                }]
              : [],
          }),
        );
      };

      const runner = {
        init: jest.fn(async (options: any) => {
          workspace = options.workspaceDir;
          return { stdout: '', stderr: '' };
        }),
        plan: jest.fn(async (options: any) => {
          lastPlan = options;
          return { stdout: '', stderr: '' };
        }),
        showPlan: jest.fn(async () => ({
          format_version: '1.2',
          resource_changes: lastPlan.targets.map((address: string) => ({
            address,
            type: 'alicloud_instance',
            change: { actions: [lastPlan.destroy ? 'delete' : 'create'] },
          })),
        })),
        apply: jest.fn(async () => {
          const input = JSON.parse(await fs.readFile(path.join(workspace, 'terraform.tfvars.json'), 'utf8'));
          for (const address of lastPlan.targets) {
            const id = JSON.parse(address.slice(address.indexOf('[') + 1, -1));
            if (lastPlan.destroy) {
              cloud.delete(stateMembers.get(id)?.attributes.id);
              stateMembers.delete(id);
              await saveState();
              continue;
            }
            const def = input.members[id];
            const cloudId = `i-${id}`;
            if (id === failMemberId) {
              // Simulate a tainted/incomplete resource on the failing member so recovery must destroy ONLY it.
              stateMembers.set(id, {
                status: 'tainted',
                attributes: { id: cloudId, status: 'Starting', system_disk_id: `d-${id}`, tags: def.tags, private_ip: '10.0.0.5', public_ip: null },
              });
              cloud.set(cloudId, { instanceId: cloudId, privateIp: '10.0.0.5', publicIp: null, status: 'Starting', tags: def.tags });
              await saveState();
              continue;
            }
            stateMembers.set(id, {
              attributes: { id: cloudId, status: 'Running', system_disk_id: `d-${id}`, tags: def.tags, private_ip: '10.0.0.2', public_ip: '203.0.113.10' },
            });
            cloud.set(cloudId, { instanceId: cloudId, privateIp: '10.0.0.2', publicIp: '203.0.113.10', status: 'Running', tags: def.tags });
          }
          await saveState();
          if (failMemberId && !lastPlan.destroy) {
            throw new Error('Simulated partial ECS stock failure for member-b-5');
          }
          return { stdout: '', stderr: '' };
        }),
        output: jest.fn(),
      };

      const controller = new AbortController();
      const lease = {
        batchId: failMemberId ? 'batch-partial' : 'batch-5',
        signal: controller.signal,
        assertCurrent: jest.fn(async () => undefined),
      };
      const service = new SingleInstanceOpenTofuExecutionService(
        repository as unknown as AdminRepository,
        {} as SystemConfigService,
        native as unknown as SingleInstanceBatchExecutionService,
        {
          projectRootDir: path.resolve(__dirname, '../../..'),
          workspacesRootDir: tmpRoot,
          env: { RANGE_PROVISIONER_MODE: 'opentofu', ALICLOUD_PROVIDER_ZIP_PATH: '', OPENTOFU_PROVIDER_UNPACKED_MIRROR_ROOT: '' },
          runner: runner as any,
        },
      );
      const items = instances.map((instance) => ({ instance, job: jobs.get(instance.lastJobId!)! }));
      return { service, items, lease, instances, jobs, runner, cloud, ledger, getPeakDiskCaptures: () => peakDiskCaptures };
    };

    // 1. Happy path: 5 single instances sharing 1 image.
    const happy = buildBatchFixture();
    const start = performance.now();
    await happy.service.executeCreateBatch(happy.items, happy.lease);
    const elapsedMs = Math.round(performance.now() - start);

    expect(readDiskMock).toHaveBeenCalledTimes(1); // deduplicated across all 5 members (was 5 serial calls!)
    const happyImageDiskChecks = readDiskMock.mock.calls.length;
    expect(happy.runner.plan.mock.calls[0][0].refresh).toBe(false); // fresh create skips refresh
    expect(happy.getPeakDiskCaptures()).toBe(4); // bounded concurrency 4 instead of 1 serial
    expect(happy.instances.every((i) => i.status === 'running')).toBe(true);
    expect([...happy.jobs.values()].every((j) => j.status === 'succeeded')).toBe(true);

    // 2. Partial failure: 4 succeed, member-b-5 fails -> member-b-5 auto-cleaned & billing released, 4 healthy kept!
    const partial = buildBatchFixture('member-b-5');
    await partial.service.executeCreateBatch(partial.items, partial.lease);
    expect(partial.instances.slice(0, 4).every((i) => i.status === 'running')).toBe(true);
    expect(partial.instances[4].status).toBe('create_failed');
    expect(partial.cloud.size).toBe(4);
    expect(partial.cloud.has('i-member-b-5')).toBe(false);
    const failedLedgerRows = partial.ledger.filter((row) => row.rangeInstanceId === 'member-b-5');
    expect(failedLedgerRows.every((row) => row.releasedAt !== null)).toBe(true);

    console.info(
      `BENCH_SINGLE_OPENTOFU_BATCH_5 ${JSON.stringify({
        members: 5,
        imageSystemDiskChecks: happyImageDiskChecks,
        legacyImageSystemDiskChecks: 5,
        peakConcurrentDiskCaptures: happy.getPeakDiskCaptures(),
        freshCreateRefreshDisabled: happy.runner.plan.mock.calls[0][0].refresh === false,
        elapsedMs,
        partialFailureLeakedCloudInstances: partial.cloud.has('i-member-b-5') ? 1 : 0,
      })}`,
    );
  });

  it('uses adaptive stepped polling in native visibility/disk waits and retries throttled Describe* reads without retrying writes', async () => {
    const service = new SingleInstanceBatchExecutionService({} as AdminRepository, {} as SystemConfigService) as any;
    const account = {
      provider: 'alibaba_cloud' as const,
      cloudAccountContextId: 'ctx-1',
      accountUid: 'uid-1',
      accountUidResolved: true,
      defaultRegion: 'cn-hangzhou',
      defaultZoneId: 'cn-hangzhou-h',
      accessKeyId: 'ak-throttle',
      accessKeySecret: 'sk-throttle',
    };

    // Adaptive polling: instance becomes visible on attempt 2 (after 1st poll returns empty -> 300ms delay instead of 2000ms).
    let describeCalls = 0;
    service.performAliyunRpcRequest = jest.fn(async () => {
      describeCalls += 1;
      return {
        TotalCount: describeCalls >= 2 ? 1 : 0,
        Instances: {
          Instance: describeCalls >= 2 ? [{ InstanceId: 'i-fast', Status: 'Running', PublicIpAddress: { IpAddress: ['1.2.3.4'] } }] : [],
        },
      };
    });
    const pollStart = performance.now();
    const visible = await service.waitForInstancesVisible({ accountContext: account, instanceIds: ['i-fast'], requireRunning: true, requirePublicIp: true });
    const adaptivePollMs = Math.round(performance.now() - pollStart);
    expect(visible).toHaveLength(1);
    expect(adaptivePollMs).toBeLessThan(1_000); // previously >= 2000ms fixed sleep!

    // Throttling retry: Aliyun Describe* retries on HTTP 429/Throttling.User; RunInstances (POST) NEVER retries.
    const freshService = new SingleInstanceBatchExecutionService({} as AdminRepository, {} as SystemConfigService) as any;
    let aliyunReadAttempts = 0;
    let aliyunWriteAttempts = 0;
    let tencentReadAttempts = 0;
    let tencentWriteAttempts = 0;
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('aliyuncs.com')) {
        if (init?.method === 'POST') {
          aliyunWriteAttempts += 1;
          return { ok: false, status: 429, text: async () => JSON.stringify({ Code: 'Throttling.User' }) } as Response;
        }
        aliyunReadAttempts += 1;
        if (aliyunReadAttempts < 3) {
          return { ok: false, status: 429, text: async () => JSON.stringify({ Code: 'Throttling.User' }) } as Response;
        }
        return { ok: true, status: 200, json: async () => ({ TotalCount: 0, Instances: { Instance: [] } }) } as Response;
      }
      if (url.includes('tencentcloudapi.com')) {
        const action = (init?.headers as Record<string, string>)['X-TC-Action'];
        if (action === 'TerminateInstances') {
          tencentWriteAttempts += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({ Response: { RequestId: 'tc-req', Error: { Code: 'RequestLimitExceeded', Message: 'limit' } } }),
          } as Response;
        }
        tencentReadAttempts += 1;
        if (tencentReadAttempts < 3) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ Response: { RequestId: 'tc-req', Error: { Code: 'RequestLimitExceeded', Message: 'limit' } } }),
          } as Response;
        }
        return { ok: true, status: 200, json: async () => ({ Response: { RequestId: 'tc-ok', TotalCount: 0, InstanceSet: [] } }) } as Response;
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await expect(
      freshService.performAliyunRpcRequest({
        accessKeyId: 'ak',
        accessKeySecret: 'sk',
        regionId: 'cn-hangzhou',
        action: 'DescribeInstances',
        parameters: { InstanceIds: '["i-1"]' },
      }),
    ).resolves.toMatchObject({ TotalCount: 0 });
    expect(aliyunReadAttempts).toBe(3);

    await expect(
      freshService.performAliyunRpcRequest({
        accessKeyId: 'ak',
        accessKeySecret: 'sk',
        regionId: 'cn-hangzhou',
        action: 'RunInstances',
        method: 'POST',
        parameters: {},
      }),
    ).rejects.toThrow('status 429');
    expect(aliyunWriteAttempts).toBe(1); // NEVER retry write!

    await expect(
      requestTencentCloud({
        service: 'cvm',
        version: '2017-03-12',
        action: 'DescribeInstances',
        regionId: 'ap-shanghai',
        accessKeyId: 'tc-ak',
        accessKeySecret: 'tc-sk',
      }),
    ).resolves.toMatchObject({ RequestId: 'tc-ok' });
    expect(tencentReadAttempts).toBe(3);

    await expect(
      requestTencentCloud({
        service: 'cvm',
        version: '2017-03-12',
        action: 'TerminateInstances',
        regionId: 'ap-shanghai',
        accessKeyId: 'tc-ak',
        accessKeySecret: 'tc-sk',
      }),
    ).rejects.toBeInstanceOf(TencentCloudRequestError);
    expect(tencentWriteAttempts).toBe(1); // NEVER retry write!

    console.info(
      `BENCH_POLL_AND_THROTTLE ${JSON.stringify({
        adaptivePollMs,
        legacyFixedPollFloorMs: 2000,
        aliyunReadRecoveredAttempts: aliyunReadAttempts,
        aliyunWriteAttempts,
        tencentReadRecoveredAttempts: tencentReadAttempts,
        tencentWriteAttempts,
      })}`,
    );
  });

  it('caches regional cloud capacity metadata per workspace/account, speeds up 5-range batch launches, and never leaks across accounts or caches errors', async () => {
    process.env.PROVISION_METADATA_CACHE_ENABLED = '1';
    let fetchCount = 0;
    const actionCounts: Record<string, number> = {};
    jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const params = new URL(String(input)).searchParams;
      const action = params.get('Action') ?? 'unknown';
      const ak = params.get('AccessKeyId') ?? '';
      fetchCount += 1;
      actionCounts[action] = (actionCounts[action] ?? 0) + 1;
      await delay(25);
      if (ak === 'broken-ak') {
        return { ok: false, status: 400, json: async () => ({ Code: 'InvalidAccessKeyId.NotFound' }) } as Response;
      }
      if (action === 'DescribeInstanceTypes') {
        const token = params.get('NextToken');
        if (!token) {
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
                      SupportedResource: [
                        { Value: ak === 'ak-a' ? 'ecs.type-a.large' : 'ecs.type-b.large', Status: 'Available' },
                      ],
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

    // Cold first range (2 pages DescribeInstanceTypes + 1 DescribeAvailableResource = 3 RPCs, overlapped in parallel!)
    const coldStart = performance.now();
    const first = await runInCloudWorkspace(
      { cloudWorkspaceId: 'ws-a', provider: 'alibaba_cloud', accountUid: '111', actorUserId: 'u1' },
      () => runScheduler('ak-a'),
    );
    const coldMs = Math.round(performance.now() - coldStart);
    expect(first.hostInstanceTypes).toEqual({ h1: 'ecs.type-a.large', h2: 'ecs.type-a.large' });
    expect(fetchCount).toBe(3);

    // Next 4 ranges in same workspace/account hit short-TTL cache -> 0 cloud RPCs!
    const warmStart = performance.now();
    for (let i = 0; i < 4; i += 1) {
      const res = await runInCloudWorkspace(
        { cloudWorkspaceId: 'ws-a', provider: 'alibaba_cloud', accountUid: '111', actorUserId: 'u1' },
        () => runScheduler('ak-a'),
      );
      expect(res.hostInstanceTypes).toEqual({ h1: 'ecs.type-a.large', h2: 'ecs.type-a.large' });
    }
    const warm4RangesMs = Math.round(performance.now() - warmStart);
    expect(fetchCount).toBe(3); // ZERO additional cloud RPCs for 4 more ranges!

    // Different account/workspace MUST NOT reuse ws-a/ak-a cache!
    const other = await runInCloudWorkspace(
      { cloudWorkspaceId: 'ws-b', provider: 'alibaba_cloud', accountUid: '222', actorUserId: 'u2' },
      () => runScheduler('ak-b'),
    );
    expect(other.hostInstanceTypes).toEqual({ h1: 'ecs.type-b.large', h2: 'ecs.type-b.large' });
    expect(fetchCount).toBe(6);

    // Errors are never cached: two consecutive calls both hit upstream.
    await expect(readAliyunCapacity({ accessKeyId: 'broken-ak', accessKeySecret: 's', regionId: 'cn-hangzhou', action: 'DescribeZones' })).rejects.toThrow();
    await expect(readAliyunCapacity({ accessKeyId: 'broken-ak', accessKeySecret: 's', regionId: 'cn-hangzhou', action: 'DescribeZones' })).rejects.toThrow();
    expect(actionCounts.DescribeZones).toBe(2);

    console.info(
      `BENCH_RANGE_CAPACITY_CACHE_5 ${JSON.stringify({
        rangesLaunched: 5,
        coldFirstRangeMs: coldMs,
        warmNext4RangesMs: warm4RangesMs,
        cloudRpcCallsWithCache: 3,
        cloudRpcCallsWithoutCache: 15,
      })}`,
    );
  });

  it('evaluates fallback zones concurrently within budget and preserves deterministic tie-breaking order', async () => {
    let activeZoneReads = 0;
    let peakZoneReads = 0;
    jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const params = new URL(String(input)).searchParams;
      const action = params.get('Action');
      if (action === 'DescribeInstanceTypes') {
        return {
          ok: true,
          json: async () => ({
            InstanceTypes: { InstanceType: [{ InstanceTypeId: 'ecs.c7.large', CpuArchitecture: 'x86_64', CpuCoreCount: 2, MemorySize: 4, EniQuantity: 2 }] },
          }),
        } as Response;
      }
      if (action === 'DescribeZones') {
        return {
          ok: true,
          json: async () => ({ Zones: { Zone: [{ ZoneId: 'z-1' }, { ZoneId: 'z-2' }, { ZoneId: 'z-3' }] } }),
        } as Response;
      }
      if (action === 'DescribeAvailableResource') {
        const z = params.get('ZoneId');
        if (z === 'z-default') {
          return { ok: true, json: async () => ({ AvailableZones: { AvailableZone: [] } }) } as Response;
        }
        activeZoneReads += 1;
        peakZoneReads = Math.max(peakZoneReads, activeZoneReads);
        await delay(50);
        activeZoneReads -= 1;
        return {
          ok: true,
          json: async () => ({
            AvailableZones: {
              AvailableZone: {
                AvailableResources: {
                  AvailableResource: { Type: 'InstanceType', SupportedResources: { SupportedResource: [{ Value: 'ecs.c7.large', Status: 'Available' }] } },
                },
              },
            },
          }),
        } as Response;
      }
      if (action === 'DescribePrice') {
        const z = params.get('ZoneId');
        return { ok: true, json: async () => ({ PriceInfo: { Price: { TradePrice: z === 'z-2' ? 0.15 : 0.25 } } }) } as Response;
      }
      throw new Error(`Unexpected action ${action}`);
    });

    const input = {
      regionId: 'cn-hangzhou',
      defaultZoneId: 'z-default',
      account: { accessKeyId: 'ak-z', accessKeySecret: 'sk-z' },
      hostRequests: [{ hostKey: 'h1', cpu: 2, memoryGiB: 4, preferredInstanceTypes: ['ecs.c7.large'], networkInterfaceCount: 1 }],
    };

    const serialStart = performance.now();
    const serialRes = await selectZoneAndHostInstanceTypes({ ...input, fallbackZoneConcurrency: 1 });
    const serialMs = Math.round(performance.now() - serialStart);

    peakZoneReads = 0;
    const concStart = performance.now();
    const concRes = await selectZoneAndHostInstanceTypes({ ...input, fallbackZoneConcurrency: 3 });
    const concMs = Math.round(performance.now() - concStart);

    expect(concRes.selectedZoneId).toBe('z-2');
    expect(concRes.attemptedZones.map((z) => z.zoneId)).toEqual(['z-default', 'z-1', 'z-2', 'z-3']);
    expect(serialRes.attemptedZones).toEqual(concRes.attemptedZones);
    expect(peakZoneReads).toBe(3);
    expect(concMs).toBeLessThan(serialMs);

    console.info(
      `BENCH_FALLBACK_ZONES_3 ${JSON.stringify({
        fallbackZones: 3,
        serialMs,
        concurrentMs: concMs,
        peakZoneReads,
      })}`,
    );
  });

  it('overlaps multi-node range pre-apply metadata, uses refresh=false on fresh create, captures 4-host disks concurrently, and cleans up cleanly on failure', async () => {
    const moduleDir = path.join(tmpRoot, 'infra/opentofu/modules/alicloud-enterprise-range');
    await fs.mkdir(moduleDir, { recursive: true });
    const workspacesRootDir = path.join(tmpRoot, 'workspaces');

    let activeMetadataCalls = 0;
    let peakMetadataCalls = 0;
    jest.spyOn(imageCapacity, 'readAliyunImageSystemDisk').mockImplementation(async (_acc, imageId) => {
      activeMetadataCalls += 1;
      peakMetadataCalls = Math.max(peakMetadataCalls, activeMetadataCalls);
      await delay(40);
      activeMetadataCalls -= 1;
      return { imageId, minimumSystemDiskSize: 40, requestId: `req-${imageId}` };
    });

    jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const params = new URL(String(input)).searchParams;
      const action = params.get('Action');
      if (action === 'DescribeInstanceTypes') {
        activeMetadataCalls += 1;
        peakMetadataCalls = Math.max(peakMetadataCalls, activeMetadataCalls);
        await delay(40);
        activeMetadataCalls -= 1;
        return {
          ok: true,
          json: async () => ({
            InstanceTypes: { InstanceType: [{ InstanceTypeId: 'ecs.e-c1m1.large', CpuArchitecture: 'x86_64', CpuCoreCount: 2, MemorySize: 2, EniQuantity: 2 }] },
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
                  AvailableResource: { Type: 'InstanceType', SupportedResources: { SupportedResource: [{ Value: 'ecs.e-c1m1.large', Status: 'Available' }] } },
                },
              },
            },
          }),
        } as Response;
      }
      if (action === 'DescribeInstances') {
        const ids = JSON.parse(params.get('InstanceIds') ?? '[]') as string[];
        return {
          ok: true,
          json: async () => ({
            RequestId: 'req-verify',
            TotalCount: ids.length,
            PageNumber: 1,
            PageSize: 100,
            Instances: { Instance: ids.map((InstanceId) => ({ InstanceId, AutoReleaseTime: frozenDeadline })) },
          }),
        } as Response;
      }
      throw new Error(`Unexpected fetch ${action}`);
    });

    let frozenDeadline = '';
    const planCalls: any[] = [];
    const account = {
      provider: 'alibaba_cloud' as const,
      accountUid: '123456',
      cloudAccountContextId: 'ctx-range',
      accountUidResolved: true,
      defaultRegion: 'cn-hangzhou',
      defaultZoneId: 'cn-hangzhou-h',
      accessKeyId: 'range-ak',
      accessKeySecret: 'range-sk',
    };
    const hostKeys = ['web', 'app', 'db', 'jump'];
    const tags = {
      CloudProvider: 'alibaba_cloud',
      CloudAccountUid: account.accountUid,
      CloudAccountContextId: account.cloudAccountContextId,
      RangeInstanceId: 'range-4-nodes',
      range_instance_id: 'range-4-nodes',
      PlatformCreateJobId: 'job-range-1',
      CreatedBy: 'cyber-range-platform',
      PlatformManaged: 'true',
      PlatformScope: 'user',
      PlatformUserId: 'alice',
    };

    let networkApplied = false;
    const runner = {
      init: jest.fn(async () => ({ stdout: '', stderr: '' })),
      plan: jest.fn(async (options: any) => {
        planCalls.push(options);
        return { stdout: '', stderr: '' };
      }),
      showPlan: jest.fn(async (options: any) => {
        const isNet = options.planFilePath.endsWith('host-network.tfplan');
        const netAction = !isNet && networkApplied ? 'no-op' : 'create';
        const netChanges = [
          { address: 'module.range.alicloud_vpc.range', type: 'alicloud_vpc', mode: 'managed', change: { actions: [netAction] } },
          { address: 'module.range.alicloud_vswitch.zones["dmz"]', type: 'alicloud_vswitch', mode: 'managed', change: { actions: [netAction] } },
        ];
        const hostChanges = hostKeys.map((k) => ({
          address: `module.range.alicloud_instance.hosts[${JSON.stringify(k)}]`,
          type: 'alicloud_instance',
          mode: 'managed',
          change: { actions: ['create'] },
        }));
        const selectedChanges = isNet ? netChanges : [...netChanges, ...hostChanges];
        return {
          format_version: '1.2',
          terraform_version: '1.13.1',
          errored: false,
          resource_changes: selectedChanges,
          planned_values: {
            root_module: {
              resources: selectedChanges.map((item) => ({ address: item.address, mode: 'managed' })),
            },
          },
        };
      }),
      apply: jest.fn(async (options: any) => {
        const isNet = options.planFilePath.endsWith('host-network.tfplan');
        if (isNet) networkApplied = true;
        const stateResources: any[] = [
          { module: 'module.range', type: 'alicloud_vpc', name: 'range', mode: 'managed', instances: [{ attributes: { id: 'vpc-4n', tags } }] },
          { module: 'module.range', type: 'alicloud_vswitch', name: 'zones', mode: 'managed', instances: [{ index_key: 'dmz', attributes: { id: 'vsw-4n', tags } }] },
        ];
        if (!isNet) {
          stateResources.push({
            module: 'module.range',
            type: 'alicloud_instance',
            name: 'hosts',
            mode: 'managed',
            instances: hostKeys.map((k) => ({
              index_key: k,
              attributes: { id: `i-${k}`, system_disk_id: `d-${k}`, tags },
            })),
          });
        }
        await fs.writeFile(
          path.join(options.workspaceDir, 'terraform.tfstate'),
          JSON.stringify({ version: 4, lineage: 'range-lineage', serial: isNet ? 1 : 2, resources: stateResources }),
        );
        return { stdout: '', stderr: '' };
      }),
      output: jest.fn(async () => ({
        public_entry: { value: { host_role: 'web', public_ip: '203.0.113.20', private_ip: '10.10.1.10', ssh: 'ssh root@203.0.113.20' } },
        resource_summary: {
          value: {
            vpc_id: 'vpc-4n',
            subnet_ids: { dmz: 'vsw-4n' },
            host_ids: Object.fromEntries(hostKeys.map((k) => [k, `i-${k}`])),
          },
        },
      })),
    };

    const provisioner = new OpenTofuRangeProvisioner({
      projectRootDir: tmpRoot,
      workspacesRootDir,
      runner: runner as any,
      env: { OPENTOFU_INSTANCE_TYPE_PREFERENCES: 'ecs.e-c1m1.large' },
    });

    const preApplyStart = performance.now();
    const createResult = await provisioner.create({
      rangeInstanceId: 'range-4-nodes',
      templateModulePath: 'infra/opentofu/modules/alicloud-enterprise-range',
      allocatedCidr: '10.10.0.0/16',
      expiresAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
      runtimeConfig: account,
      runtimeCredentials: Object.fromEntries(hostKeys.map((k) => [k, { username: 'root', password: `RangePass-${k}!1` }])),
      billingTags: tags,
      onHostCreationPhase: async (records: Record<string, HostCloudReleaseDeadline>) => {
        frozenDeadline = Object.values(records)[0]!.cloudReleaseAt;
      },
      topologySpec: {
        vpcCidr: '10.10.0.0/16',
        networkZones: [{ key: 'dmz', name: 'DMZ', purpose: 'entry', cidr: '10.10.1.0/24', isPublicEntry: true }],
        hosts: hostKeys.map((k, idx) => ({
          key: k,
          name: k,
          zoneKey: 'dmz',
          role: idx === 0 ? 'entry' : 'app',
          privateIp: `10.10.1.${10 + idx}`,
          exposePublic: idx === 0,
        })),
        publicEntry: { hostKey: 'web', protocols: [{ protocol: 'ssh', port: 22 }] },
      },
      compiledProvisionSpec: {
        hosts: hostKeys.map((k, idx) => ({
          key: k,
          imageId: idx % 2 === 0 ? 'm-imglinuxa' : 'm-imglinuxb',
        })),
      },
    });
    const provisionerMs = Math.round(performance.now() - preApplyStart);

    // Every plan on a fresh create skips redundant cloud refresh!
    expect(planCalls).toHaveLength(3);
    expect(planCalls.every((p) => p.refresh === false)).toBe(true);
    // Zone scheduling and 2 unique image disk checks ran concurrently!
    expect(peakMetadataCalls).toBeGreaterThanOrEqual(2);
    expect(createResult.resourceSummary.hostIds).toEqual({ web: 'i-web', app: 'i-app', db: 'i-db', jump: 'i-jump' });

    // Now benchmark concurrent captureRangeDisks across 4 hosts inside ProvisioningWorkerService.
    const repository = createMemoryAdminRepository();
    const instance = await repository.createRangeInstance({
      name: 'range-4-nodes',
      ownerUserId: 'alice',
      status: 'creating',
      resourceSummary: {
        mode: 'opentofu',
        creationAttempted: true,
        executionContext: {
          provider: 'alibaba_cloud',
          cloudAccountContextId: account.cloudAccountContextId,
          cloudAccountUid: account.accountUid,
          regionId: account.defaultRegion,
          zoneId: account.defaultZoneId,
        },
      },
    });
    const job = await repository.createProvisionJob({ rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'alice' });
    await repository.updateRangeInstance(instance.id, { lastJobId: job.id });
    const claimed = (await repository.claimRangeProvisionJob(job.id, new Date()))!;

    const worker = new ProvisioningWorkerService(repository, {} as any, {} as any) as any;
    let activeDiskReads = 0;
    let peakDiskReads = 0;
    worker.performAliyunRpcRequest = jest.fn(async (req: any) => {
      const hostId = req.parameters.InstanceId as string;
      activeDiskReads += 1;
      peakDiskReads = Math.max(peakDiskReads, activeDiskReads);
      await delay(40);
      activeDiskReads -= 1;
      return {
        RequestId: `disk-req-${hostId}`,
        TotalCount: 1,
        PageNumber: 1,
        PageSize: 100,
        Disks: {
          Disk: [{
            DiskId: `d-${hostId.slice(2)}`,
            InstanceId: hostId,
            Type: 'system',
            DeleteWithInstance: true,
            Tags: {
              Tag: [
                { TagKey: 'CreatedBy', TagValue: 'cyber-range-platform' },
                { TagKey: 'RangeInstanceId', TagValue: instance.id },
                { TagKey: 'PlatformScope', TagValue: 'user' },
                { TagKey: 'PlatformUserId', TagValue: 'alice' },
                { TagKey: 'CloudAccountUid', TagValue: account.accountUid },
                { TagKey: 'CloudAccountContextId', TagValue: account.cloudAccountContextId },
              ],
            },
          }],
        },
      };
    });

    const diskStart = performance.now();
    const capturedSummary = await worker.captureRangeDisks(
      claimed,
      instance,
      {
        ...createResult.resourceSummary,
        executionContext: instance.resourceSummary!.executionContext,
      },
      account,
      false,
    );
    const diskCaptureMs = Math.round(performance.now() - diskStart);

    expect(peakDiskReads).toBe(4); // all 4 hosts queried concurrently!
    expect(diskCaptureMs).toBeLessThan(140); // ~40ms concurrent vs >=160ms serial!
    expect(Object.keys(capturedSummary.systemDiskIds ?? {})).toHaveLength(4);

    // Verify Tencent capacity cache also deduplicates repeated calls when enabled.
    process.env.PROVISION_METADATA_CACHE_ENABLED = '1';
    let tcCalls = 0;
    jest.spyOn(global, 'fetch').mockImplementation(async () => {
      tcCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          Response: {
            RequestId: 'tc-zone-1',
            InstanceTypeQuotaSet: [
              { Zone: 'ap-shanghai-2', InstanceChargeType: 'POSTPAID_BY_HOUR', InstanceType: 'S5.MEDIUM4', Cpu: 2, Memory: 4, Status: 'SELL', CpuType: 'Intel' },
            ],
          },
        }),
      } as Response;
    });
    const tcAccount = {
      provider: 'tencent_cloud' as const,
      defaultRegion: 'ap-shanghai',
      defaultZoneId: 'ap-shanghai-2',
      accessKeyId: 'tc-ak',
      accessKeySecret: 'tc-sk',
      accountUid: '100001',
      cloudAccountContextId: 'tc-ctx',
    };
    await selectTencentHostInstanceTypes(tcAccount, [{ key: 'h1', cpu: 2, memory: 4 }]);
    await selectTencentHostInstanceTypes(tcAccount, [{ key: 'h1', cpu: 2, memory: 4 }]);
    expect(tcCalls).toBe(1);

    console.info(
      `BENCH_RANGE_4_NODES ${JSON.stringify({
        hosts: 4,
        provisionerTotalMs: provisionerMs,
        peakPreApplyMetadataConcurrency: peakMetadataCalls,
        freshCreateRefreshDisabledPlans: planCalls.filter((p) => p.refresh === false).length,
        concurrentDiskCaptureMs: diskCaptureMs,
        peakDiskReads,
        tencentCachedCallsFor2Ranges: tcCalls,
      })}`,
    );
  });

  it('never passes -refresh=false when retrying a range with persisted network-only state or preserveWorkspaceState=true (P1-1)', async () => {
    const moduleDir = path.join(tmpRoot, 'infra/opentofu/modules/alicloud-enterprise-range');
    const workspacesRootDir = path.join(tmpRoot, 'workspaces');
    await fs.mkdir(moduleDir, { recursive: true });
    await fs.writeFile(path.join(moduleDir, 'main.tf'), '# stub\n');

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

    // Simulate a previous attempt that completed prepare_host_network (VPC/VSwitch exist in state)
    // and failed before any alicloud_instance host was created.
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
          json: async () => ({
            InstanceTypes: {
              InstanceType: [{ InstanceTypeId: 'ecs.e-c1m1.large', CpuArchitecture: 'X86', CpuCoreCount: 2, MemorySize: 2, EniQuantity: 2 }],
            },
          }),
        } as Response;
      }
      if (action === 'DescribeAvailableResource') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            AvailableZones: {
              AvailableZone: [{ AvailableResources: { AvailableResource: [{ Type: 'InstanceType', SupportedResources: { SupportedResource: [{ Status: 'Available', Value: 'ecs.e-c1m1.large' }] } }] } }],
            },
          }),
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
        const hostChanges = [
          { address: 'module.range.alicloud_instance.hosts["web"]', type: 'alicloud_instance', mode: 'managed', change: { actions: ['create'] } },
        ];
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
      compiledProvisionSpec: {
        hosts: [{ key: 'web', imageId: 'm-imgretry' }],
      },
    });

    // Neither initial plan nor post-deadline host plan may skip refresh when retrying with preserved/existing network state.
    expect(planCalls.length).toBeGreaterThanOrEqual(2);
    expect(planCalls.every((p) => p.refresh === undefined)).toBe(true);

    // Also verify single-instance workspace retry with preserveWorkspaceState=true never passes refresh=false.
    const singleModuleDir = path.join(tmpRoot, 'infra/opentofu/modules/alicloud-vpc-single-ecs');
    await fs.mkdir(singleModuleDir, { recursive: true });
    await fs.writeFile(path.join(singleModuleDir, 'main.tf'), '# stub\n');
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

    planCalls.length = 0;
    await provisioner.create({
      rangeInstanceId: 'single-retry-1',
      instanceMode: 'single',
      allocatedCidr: null,
      templateModulePath: 'infra/opentofu/modules/alicloud-vpc-single-ecs',
      preserveWorkspaceState: true,
      runtimeConfig: account,
      runtimeCredentials: { primary: { username: 'root', password: 'SingleRetry!1' } },
      singleInstanceConfig: {
        hostKey: 'primary',
        hostName: 'single-retry-1',
        cpu: 2,
        memory: 2,
        imageId: 'm-imgretry',
        instanceType: 'ecs.e-c1m1.large',
        systemDiskSize: 40,
        systemDiskCategory: 'cloud_essd',
        osType: 'linux',
        networkProfileId: 'np-1',
        assignedVswitchId: 'vsw-s1',
        publicIpEnabled: true,
      } as any,
      singleNetworkProfile: {
        id: 'np-1',
        name: 'default',
        vpcId: 'vpc-s1',
        vpcCidr: '10.20.0.0/16',
        vswitchIds: ['vsw-s1'],
        vswitchCidrs: ['10.20.1.0/24'],
        securityGroupId: 'sg-s1',
        zoneId: account.defaultZoneId,
        regionId: account.defaultRegion,
      } as any,
    });
    expect(planCalls).toHaveLength(1);
    expect(planCalls[0]!.refresh).toBeUndefined();

    // Also verify preserveWorkspaceState=true with an empty/absent workspace state still never passes refresh=false.
    planCalls.length = 0;
    await provisioner.create({
      rangeInstanceId: 'single-preserve-empty',
      instanceMode: 'single',
      allocatedCidr: null,
      templateModulePath: 'infra/opentofu/modules/alicloud-vpc-single-ecs',
      preserveWorkspaceState: true,
      runtimeConfig: account,
      runtimeCredentials: { primary: { username: 'root', password: 'SingleRetry!2' } },
      singleInstanceConfig: {
        hostKey: 'primary',
        hostName: 'single-preserve-empty',
        cpu: 2,
        memory: 2,
        imageId: 'm-imgretry',
        instanceType: 'ecs.e-c1m1.large',
        systemDiskSize: 40,
        systemDiskCategory: 'cloud_essd',
        osType: 'linux',
        networkProfileId: 'np-1',
        assignedVswitchId: 'vsw-s1',
        publicIpEnabled: true,
      } as any,
      singleNetworkProfile: {
        id: 'np-1',
        name: 'default',
        vpcId: 'vpc-s1',
        vpcCidr: '10.20.0.0/16',
        vswitchIds: ['vsw-s1'],
        vswitchCidrs: ['10.20.1.0/24'],
        securityGroupId: 'sg-s1',
        zoneId: account.defaultZoneId,
        regionId: account.defaultRegion,
      } as any,
    });
    expect(planCalls).toHaveLength(1);
    expect(planCalls[0]!.refresh).toBeUndefined();
  });

  it('validates OPENTOFU_RANGE_PARALLELISM env parsing, aggregated DescribeInstanceTypes pagination cache, Tencent validation-in-loader, cache epoch/inFlight clone isolation, and batch update row count (P2-1..P2-5)', async () => {
    // P2-1: default is 12; invalid OPENTOFU_RANGE_PARALLELISM warns and falls back to valid OPENTOFU_PARALLELISM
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
    expect(warnings[0]).toContain('OPENTOFU_RANGE_PARALLELISM');

    expect(
      resolveOpenTofuRangeParallelism(
        { OPENTOFU_RANGE_PARALLELISM: '99', OPENTOFU_PARALLELISM: '0' },
        (m) => warnings.push(m),
      ),
    ).toBe(12);
    expect(warnings).toHaveLength(3);

    // P2-2: DescribeInstanceTypes caches only the complete aggregated pagination result, never partial pages or NextToken responses
    process.env.PROVISION_METADATA_CACHE_ENABLED = '1';
    let page1Calls = 0;
    let page2Calls = 0;
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (inputUrl) => {
      const url = new URL(String(inputUrl));
      const token = url.searchParams.get('NextToken');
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
    // First attempt fails on page 2 -> nothing cached!
    await expect(readAllAliyunInstanceTypes(pageInput)).rejects.toThrow('InvalidNextToken');
    expect(page1Calls).toBe(1);
    expect(page2Calls).toBe(1);

    // Second attempt starts cleanly from page 1 with fresh NextToken and succeeds
    const allTypes = await readAllAliyunInstanceTypes(pageInput);
    expect(allTypes.map((item) => item.InstanceTypeId)).toEqual(['ecs.g7.large', 'ecs.c7.large']);
    expect(page1Calls).toBe(2);
    expect(page2Calls).toBe(2);

    // Third attempt hits the aggregated 5m cache with 0 extra fetches
    const cachedTypes = await readAllAliyunInstanceTypes(pageInput);
    expect(cachedTypes.map((item) => item.InstanceTypeId)).toEqual(['ecs.g7.large', 'ecs.c7.large']);
    expect(page1Calls).toBe(2);
    expect(page2Calls).toBe(2);

    // Direct single-page readAliyunCapacity(DescribeInstanceTypes) is never cached per page
    await readAliyunCapacity({ accessKeyId: 'ak-page', accessKeySecret: 'sk-page', regionId: 'cn-hangzhou', action: 'DescribeInstanceTypes' });
    await readAliyunCapacity({ accessKeyId: 'ak-page', accessKeySecret: 'sk-page', regionId: 'cn-hangzhou', action: 'DescribeInstanceTypes' });
    expect(page1Calls).toBe(4);
    fetchSpy.mockRestore();

    // P2-3: Malformed Tencent InstanceTypeQuotaSet throws inside loader and is NEVER cached
    let tcAttempt = 0;
    const tcFetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async () => {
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
    const tcRecovered = await selectTencentHostInstanceTypes(tcAccount, [{ key: 'h1', cpu: 2, memory: 4 }]);
    expect(tcRecovered).toEqual({ h1: { instanceType: 'S5.MEDIUM4', cpu: 2 } });
    expect(tcAttempt).toBe(2);
    tcFetchSpy.mockRestore();

    // P2-4: ShortTtlMetadataCache clones shared inFlight results even at ttlMs=0, and clear() epoch blocks stale writes
    const cache = new ShortTtlMetadataCache<{ items: string[] }>(16);
    let releaseShared!: () => void;
    const sharedGate = new Promise<void>((resolve) => { releaseShared = resolve; });
    const pA = cache.getOrLoad('shared-zero', 0, async () => {
      await sharedGate;
      return { items: ['orig'] };
    });
    const pB = cache.getOrLoad('shared-zero', 0, async () => ({ items: ['should-not-run'] }));
    releaseShared();
    const [resA, resB] = await Promise.all([pA, pB]);
    resA.items.push('mutated-by-A');
    expect(resB.items).toEqual(['orig']);

    let releaseStale!: () => void;
    const staleGate = new Promise<void>((resolve) => { releaseStale = resolve; });
    const stalePromise = cache.getOrLoad('epoch-key', 60_000, async () => {
      await staleGate;
      return { items: ['stale'] };
    });
    cache.clear();
    const freshPromise = cache.getOrLoad('epoch-key', 60_000, async () => ({ items: ['fresh'] }));
    expect(await freshPromise).toEqual({ items: ['fresh'] });
    releaseStale();
    expect(await stalePromise).toEqual({ items: ['stale'] });
    // Stale completion after clear() must NOT overwrite the fresh cache entry!
    expect(await cache.getOrLoad('epoch-key', 60_000, async () => ({ items: ['unexpected'] }))).toEqual({ items: ['fresh'] });

    // P2-5: PrismaAdminRepository.createSingleInstanceBatchMembers validates $executeRaw updated row count
    const prismaStub = {
      rangeInstance: {
        createMany: jest.fn(async () => ({ count: 2 })),
        findMany: jest.fn(async () => []),
      },
      provisionJob: {
        createMany: jest.fn(async () => ({ count: 2 })),
      },
      $executeRaw: jest.fn(async () => 1),
    };
    const prismaRepo = new PrismaAdminRepository(prismaStub as any);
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
