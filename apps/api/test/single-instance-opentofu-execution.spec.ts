import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  ProvisionJobRecord,
  ProvisionJobStepLogRecord,
  RangeInstanceRecord,
} from '../src/admin/admin-record.types';
import * as imageCapacity from '../src/admin/aliyun-image-capacity';
import { SingleInstanceBatchExecutionService } from '../src/admin/single-instance-batch-execution.service';
import {
  SingleInstanceOpenTofuExecutionService,
  SingleInstanceOpenTofuLeaseLostError,
} from '../src/admin/single-instance-opentofu-execution.service';
import { SystemConfigService } from '../src/admin/system-config.service';
import type { PrismaService } from '../src/database/prisma.service';
import * as deadlines from '../src/provisioning/cloud-release-deadlines';
import { createGate, ecsTags, jsonRes, makeAliyunAccount, saveEnv } from './support/aliyun-harness';
import { FAKE_TIMER_REAL_IO } from './support/postgres-teaching-harness';

const okResult = () => ({ command: 'tofu', args: [], exitCode: 0, stdout: '', stderr: '' });
const progressEvent = (id: string) => ({
  address: `module.single_batch.alicloud_instance.members[${JSON.stringify(id)}]`,
  resourceType: 'alicloud_instance',
  action: 'create',
  resourceId: `i-${id}`,
});
const waitFor = async (check: () => boolean) => {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('progress did not become observable');
};

describe('single-instance OpenTofu batch execution', () => {
  let root: string;
  let batchSeq = 0;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'single-tofu-test-'));
    jest
      .spyOn(imageCapacity, 'readAliyunImageSystemDisk')
      .mockImplementation(async (_a, imageId) => ({
        imageId,
        minimumSystemDiskSize: 20,
        requestId: 'image-request',
      }));
    jest
      .spyOn(deadlines, 'verifyCloudReleaseDeadlines')
      .mockImplementation(async (input) =>
        Object.fromEntries(
          Object.entries(input.deadlines).map(([k, r]) => [
            k,
            { ...r, status: 'unverified' as const, reason: 'native_timer_check_failed' },
          ]),
        ),
      );
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  function fixture(count = 2) {
    const batchId = `batch-${++batchSeq}`,
      instances: RangeInstanceRecord[] = [],
      jobs = new Map<string, ProvisionJobRecord>(),
      stepLogs: ProvisionJobStepLogRecord[] = [],
      ledger: any[] = [];
    const account = makeAliyunAccount({
      accountUid: 'uid-a',
      cloudAccountContextId: 'ctx-a',
      accessKeyId: 'test-access-key',
      accessKeySecret: 'test-secret-key',
    });
    for (let i = 1; i <= count; i++) {
      const job = {
        id: `job-${i}`,
        rangeInstanceId: `member-${i}`,
        jobType: 'create',
        status: 'running',
        startedAt: new Date(),
        createdAt: new Date(),
      } as ProvisionJobRecord;
      jobs.set(job.id, job);
      instances.push({
        id: job.rangeInstanceId,
        name: `instance-${i}`,
        ownerUserId: 'alice',
        instanceMode: 'single',
        status: 'creating',
        cloudProvider: 'alibaba_cloud',
        singleInstanceBatchId: batchId,
        lastJobId: job.id,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 3_600_000),
        resourceSummary: null,
        runtimeTopologyGraph: { nodes: [{ id: `host-${i}`, data: { privateIp: 'static-placeholder' } }] },
        runtimeCredentials: { [`host-${i}`]: { username: 'root', password: `test-Passw0rd-${i}!` } },
        singleInstanceConfig: {
          executionBackend: 'opentofu',
          cloudAccountContextId: 'ctx-a',
          cloudAccountUid: 'uid-a',
          regionId: 'cn-hangzhou',
          zoneId: 'cn-hangzhou-h',
          networkProfileId: 'profile-a',
          assignedVswitchId: 'vsw-a',
          hostKey: `host-${i}`,
          hostName: `instance-${i}`,
          resolvedInstanceType: 'ecs.e-c1m1.large',
          imageId: 'm-test',
          systemDiskSize: 40,
          autoReleaseTime: null,
        },
      } as unknown as RangeInstanceRecord);
    }
    const commitSingleInstanceClaim = jest.fn(
      async (job: ProvisionJobRecord, patch: object, jobPatch?: object) => {
        const inst = instances.find((v) => v.id === job.rangeInstanceId)!;
        if (inst.lastJobId !== job.id || jobs.get(job.id)?.status !== 'running') return false;
        Object.assign(inst, patch);
        if (jobPatch) Object.assign(jobs.get(job.id)!, jobPatch);
        return true;
      },
    );
    const updateBillingLedgerResource = jest.fn(async (id: string, patch: object) =>
      Object.assign(
        ledger.find((v) => v.id === id),
        patch,
      ),
    );
    const prisma = {
      singleInstanceBatch: {
        findUnique: jest.fn(async () => ({ id: batchId, ownerUserId: 'alice', instances })),
        findMany: jest.fn(async () => [{ id: batchId, ownerUserId: 'alice', instances }]),
      },
      singleInstanceNetworkProfile: {
        findUnique: jest.fn(async () => ({
          id: 'profile-a',
          provider: 'alibaba_cloud',
          status: 'ready',
          cloudAccountUid: 'uid-a',
          cloudAccountContextId: 'ctx-a',
          regionId: 'cn-hangzhou',
          zoneId: 'cn-hangzhou-h',
          securityGroupId: 'sg-a',
          vswitchIds: ['vsw-a'],
        })),
      },
      rangeInstance: {
        findUnique: jest.fn(async ({ where }: any) => instances.find((x) => x.id === where.id) ?? null),
        findMany: jest.fn(async () => instances),
      },
      provisionJob: {
        findUnique: jest.fn(async ({ where }: any) => jobs.get(where.id) ?? null),
        updateMany: jest.fn(async ({ where }: any) => ({
          count: jobs.get(where.id)?.status === 'running' ? 1 : 0,
        })),
      },
      provisionJobStepLog: {
        findMany: jest.fn(async ({ where }: any) =>
          stepLogs.filter((l) => !where?.jobId || l.jobId === where.jobId),
        ),
        create: jest.fn(async ({ data }: any) => {
          const now = new Date(),
            l = {
              id: `step-${stepLogs.length + 1}`,
              createdAt: now,
              updatedAt: now,
              stdoutExcerpt: null,
              stderrExcerpt: null,
              ...data,
            };
          stepLogs.push(l);
          return l;
        }),
      },
      billingLedgerResource: {
        findMany: jest.fn(async () => ledger),
        findUnique: jest.fn(async ({ where }: any) => {
          const w: any =
            where && typeof Object.values(where)[0] === 'object' && Object.values(where)[0] !== null
              ? Object.values(where)[0]
              : where;
          return (
            ledger.find((v) =>
              w.id
                ? v.id === w.id
                : v.cloudResourceId === w.cloudResourceId && v.cloudResourceType === w.cloudResourceType,
            ) ?? null
          );
        }),
        findFirst: jest.fn(
          async ({ where }: any) =>
            ledger.find(
              (v) =>
                (!where?.cloudResourceId || v.cloudResourceId === where.cloudResourceId) &&
                (!where?.cloudResourceType || v.cloudResourceType === where.cloudResourceType) &&
                (!where?.cloudAccountUid || v.cloudAccountUid === where.cloudAccountUid) &&
                (!where?.regionId || v.regionId === where.regionId),
            ) ?? null,
        ),
        create: jest.fn(async ({ data }: any) => {
          const r = { id: `ledger-${ledger.length}`, releasedAt: null, ...data };
          ledger.push(r);
          return r;
        }),
        update: jest.fn(async ({ where, data }: any) => updateBillingLedgerResource(where.id, data)),
      },
      $transaction: async (fn: any) => fn(prisma),
    } as unknown as PrismaService;
    const adminTx = {
      heartbeatProvisionJob: jest.fn(async (id: string) => jobs.get(id)?.status === 'running'),
      commitSingleInstanceClaim,
      repairBillingLedgerOrigin: jest.fn(async ({ expected, sourceProvisionJobId }: any) => {
        const r = ledger.find((v) => v.id === expected.id && v.sourceProvisionJobId === null);
        if (!r) return false;
        r.sourceProvisionJobId = sourceProvisionJobId;
        return true;
      }),
    };
    const repository = { commitSingleInstanceClaim, updateBillingLedgerResource },
      cloud = new Map<string, any>(),
      controller = new AbortController();
    const native = {
      resolveInstanceAccount: jest.fn(async () => account),
      captureInstanceDisks: jest.fn(async (_i: unknown, _a: unknown, s: any) => s),
      assertInstanceDisksAbsent: jest.fn(async () => {}),
      readOpenTofuInstances: jest.fn(async (_a: unknown, ids: string[]) =>
        ids.flatMap((id) => (cloud.has(id) ? [cloud.get(id)] : [])),
      ),
      readOpenTofuInstancesByTag: jest.fn(async (inst: RangeInstanceRecord) =>
        [...cloud.values()].filter((v) => v.tags.RangeInstanceId === inst.id),
      ),
      deleteOwnedUntrackedOpenTofuInstances: jest.fn(
        async (_i: unknown, ids: string[], assertLease: () => Promise<void>) => {
          await assertLease();
          ids.forEach((id) => cloud.delete(id));
        },
      ),
      executeDestroyBatch: jest.fn(),
      executeCreateBatch: jest.fn(() => {
        throw new Error('native cloud creation must never be used');
      }),
    };
    const lease = { batchId, signal: controller.signal, assertCurrent: jest.fn(async () => {}) },
      stateMembers = new Map<string, any>();
    let workspace = '',
      lastPlan: any,
      onApply: ((o: any) => Promise<void>) | undefined,
      customPlan: (() => any) | undefined,
      applyCalls = 0;
    const saveState = async () =>
      fs.writeFile(
        path.join(workspace, 'terraform.tfstate'),
        JSON.stringify({
          version: 4,
          lineage: 'test-lineage',
          serial: applyCalls,
          resources: stateMembers.size
            ? [
                {
                  module: 'module.single_batch',
                  mode: 'managed',
                  type: 'alicloud_instance',
                  name: 'members',
                  instances: [...stateMembers].map(([index_key, value]) => ({ index_key, ...value })),
                },
              ]
            : [],
        }),
      );
    const createMember = async (
      id: string,
      o: { tainted?: boolean; status?: string; disk?: boolean; nativeId?: string; diskId?: string } = {},
    ) => {
      const def = JSON.parse(await fs.readFile(path.join(workspace, 'terraform.tfvars.json'), 'utf8'))
          .members[id],
        cloudId = o.nativeId ?? `i-${id}`;
      stateMembers.set(id, {
        ...(o.tainted ? { status: 'tainted' } : {}),
        attributes: {
          id: cloudId,
          status: o.status ?? 'Running',
          system_disk_id: o.disk === false ? '' : (o.diskId ?? `d-${id}`),
          tags: def.tags,
          private_ip: '172.16.1.20',
          public_ip: '203.0.113.1',
        },
      });
      cloud.set(cloudId, {
        instanceId: cloudId,
        privateIp: '172.16.1.20',
        publicIp: '203.0.113.1',
        status: o.status ?? 'Running',
        tags: def.tags,
      });
      await saveState();
    };
    const runner = {
      init: jest.fn(async (o: any) => {
        workspace = o.workspaceDir;
        return okResult();
      }),
      plan: jest.fn(async (o: any) => {
        lastPlan = o;
        return okResult();
      }),
      showPlan: jest.fn(async () =>
        customPlan
          ? customPlan()
          : {
              format_version: '1.2',
              resource_changes: lastPlan.targets.map((address: string) => ({
                address,
                type: 'alicloud_instance',
                change: { actions: [lastPlan.destroy ? 'delete' : 'create'] },
              })),
            },
      ),
      apply: jest.fn(async (o: any) => {
        applyCalls++;
        if (onApply) await onApply(o);
        else
          for (const address of lastPlan.targets) {
            const id = JSON.parse(address.slice(address.indexOf('[') + 1, -1));
            if (lastPlan.destroy) {
              cloud.delete(stateMembers.get(id)?.attributes.id);
              stateMembers.delete(id);
              await saveState();
            } else await createMember(id);
          }
        return okResult();
      }),
      output: jest.fn(),
    };
    const mkService = (envOverrides: Record<string, string> = {}) =>
      new SingleInstanceOpenTofuExecutionService(
        prisma,
        {} as SystemConfigService,
        native as unknown as SingleInstanceBatchExecutionService,
        {
          projectRootDir: path.resolve(__dirname, '../../..'),
          workspacesRootDir: root,
          env: {
            TENCENTCLOUD_PROVIDER_ZIP_PATH: '',
            TENCENTCLOUD_PROVIDER_UNPACKED_MIRROR_ROOT: '',
            RANGE_PROVISIONER_MODE: 'opentofu',
            ALICLOUD_PROVIDER_ZIP_PATH: '',
            OPENTOFU_PROVIDER_UNPACKED_MIRROR_ROOT: '',
            ...envOverrides,
          },
          runner,
          adminTx: adminTx as any,
        },
      );
    const service = mkService(),
      items = instances.map((instance) => ({ instance, job: jobs.get(instance.lastJobId!)! }));
    const queueDestroy = (idx: number, retry = false) => {
      const instance = instances[idx],
        job = {
          id: `${retry ? 'retry' : 'destroy'}-${idx}`,
          rangeInstanceId: instance.id,
          jobType: retry ? 'retry' : 'destroy',
          status: 'running',
          startedAt: new Date(),
          createdAt: new Date(),
        } as ProvisionJobRecord;
      jobs.set(job.id, job);
      instance.lastJobId = job.id;
      instance.status = retry ? 'creating' : 'destroying';
      return { instance, job };
    };
    return {
      service,
      mkService,
      prisma,
      adminTx,
      repository,
      native,
      runner,
      lease,
      controller,
      instances,
      items,
      jobs,
      stepLogs,
      ledger,
      cloud,
      stateMembers,
      account,
      createMember,
      saveState,
      queueDestroy,
      get workspace() {
        return workspace;
      },
      set onApply(v: ((o: any) => Promise<void>) | undefined) {
        onApply = v;
      },
      set customPlan(v: (() => any) | undefined) {
        customPlan = v;
      },
      get lastPlan() {
        return lastPlan;
      },
    };
  }

  it('creates all claimed members with one init/plan/apply, validates generated HCL with tofu, and freezes actual cloud IPs', async () => {
    const t = fixture();
    await t.service.executeCreateBatch(t.items, t.lease);
    expect([
      t.runner.init.mock.calls.length,
      t.runner.plan.mock.calls.length,
      t.runner.apply.mock.calls.length,
    ]).toEqual([1, 1, 1]);
    expect(t.runner.init.mock.calls[0][0].upgrade).toBe(true);
    expect(t.native.executeCreateBatch).not.toHaveBeenCalled();
    expect(t.instances.map((i) => i.status)).toEqual(['running', 'running']);
    expect(t.ledger).toHaveLength(4);
    expect((t.instances[0].runtimeTopologyGraph?.nodes as any[])[0].data.privateIp).toBe('172.16.1.20');
    await expect(fs.stat(path.join(t.workspace, '.single-batch-apply-started'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await fs.readFile(path.join(t.workspace, 'versions.tf'), 'utf8')).toContain(
      'version = "= 1.282.0-range.1"',
    );
    const execute = promisify(execFile);
    await execute(process.env.OPENTOFU_BINARY ?? 'tofu', ['fmt', '-write=false', t.workspace]);
    if (process.env.SINGLE_TOFU_OFFLINE_VALIDATION === '1') {
      const cliConfig = path.join(t.workspace, 'offline-validation.tfrc');
      const mirrorRoot =
        process.env.SINGLE_TOFU_PROVIDER_MIRROR_PATH ??
        path.resolve(__dirname, '../../../.local/provider-mirror');
      await fs.writeFile(
        cliConfig,
        `provider_installation {\n  filesystem_mirror { path = ${JSON.stringify(mirrorRoot)} }\n}\n`,
      );
      const env = { ...process.env, TF_CLI_CONFIG_FILE: cliConfig };
      await execute(
        process.env.OPENTOFU_BINARY ?? 'tofu',
        ['init', '-backend=false', '-input=false', '-no-color'],
        { cwd: t.workspace, env },
      );
      await execute(process.env.OPENTOFU_BINARY ?? 'tofu', ['validate', '-no-color'], {
        cwd: t.workspace,
        env,
      });
    }
  });

  it('retains disk-to-host inventory after destroy, backfills null ledger origins on retry, guards data disks, and destroys selectively', async () => {
    const t = fixture(2);
    await t.service.executeCreateBatch(
      t.items.map((i) => ({ ...i, instance: structuredClone(i.instance) })),
      t.lease,
    );
    const inv = t.stepLogs.filter((l) => l.stepName === 'range_resource_inventory');
    expect(inv).toHaveLength(2);
    expect(JSON.parse(inv[0].message!)).toMatchObject({
      version: 1,
      rangeInstanceId: 'member-1',
      sourceJobId: 'job-1',
      resources: { hostIds: { 'host-1': 'i-member-1' }, systemDiskIds: { 'host-1': 'd-member-1' } },
    });
    expect(inv[0].message).not.toMatch(/test-Passw0rd|test-secret-key/);

    // Selective member destroy preserves sibling state, cloud & billing
    const sibState = JSON.stringify(t.stateMembers.get('member-2'));
    await t.service.executeDestroyBatch([t.queueDestroy(0)], t.lease);
    expect(t.instances.map((i) => i.status)).toEqual(['destroyed', 'running']);
    expect(JSON.stringify(t.stateMembers.get('member-2'))).toBe(sibState);
    expect(
      t.ledger.filter((r) => r.rangeInstanceId === 'member-1').every((r) => r.releasedAt instanceof Date),
    ).toBe(true);
    expect(t.ledger.filter((r) => r.rangeInstanceId === 'member-2').every((r) => r.releasedAt === null)).toBe(
      true,
    );
    await t.service.executeDestroyBatch([t.queueDestroy(1)], t.lease);
    expect(t.instances.every((i) => i.status === 'destroyed' && i.resourceSummary === null)).toBe(true);
    expect(t.stepLogs.filter((l) => l.stepName === 'range_resource_inventory')).toEqual(inv);

    // Unclaimed siblings frozen in manifest without creation
    const tFreez = fixture();
    await tFreez.service.executeCreateBatch([tFreez.items[0]], tFreez.lease);
    expect(tFreez.lastPlan.targets).toEqual(['module.single_batch.alicloud_instance.members["member-1"]']);
    expect([tFreez.cloud.size, tFreez.instances[1].status]).toEqual([1, 'creating']);
    expect(
      Object.keys(
        JSON.parse(await fs.readFile(path.join(tFreez.workspace, 'single-batch-manifest.json'), 'utf8'))
          .members,
      ),
    ).toEqual(['member-1', 'member-2']);

    // Backfills null ledger sourceProvisionJobId on retry reuse
    const tBf = fixture(1);
    await tBf.service.executeCreateBatch(tBf.items, tBf.lease);
    tBf.jobs.get('job-1')!.status = 'failed';
    tBf.ledger.forEach((r) => {
      r.sourceProvisionJobId = null;
    });
    tBf.customPlan = () => ({
      format_version: '1.2',
      resource_changes: [
        {
          address: 'module.single_batch.alicloud_instance.members["member-1"]',
          type: 'alicloud_instance',
          change: { actions: ['no-op'] },
        },
      ],
    });
    tBf.onApply = async () => {};
    const retry = tBf.queueDestroy(0, true);
    await tBf.service.executeCreateBatch([retry], tBf.lease);
    expect(retry.job.status).toBe('succeeded');
    expect(tBf.ledger.every((r) => r.sourceProvisionJobId === 'job-1')).toBe(true);

    // Keeps data-disk billing active when disk remains after ECS deletion
    const tDisk = fixture(1);
    tDisk.native.captureInstanceDisks.mockImplementation(async (_i, _a, s) => ({
      ...s,
      dataDiskIds: { 'host-1:d-data': 'd-data' },
    }));
    await tDisk.service.executeCreateBatch(tDisk.items, tDisk.lease);
    tDisk.native.assertInstanceDisksAbsent.mockRejectedValue(new Error('ECS disks remain: d-data'));
    await tDisk.service.executeDestroyBatch([tDisk.queueDestroy(0)], tDisk.lease);
    expect(tDisk.instances[0]).toMatchObject({
      status: 'destroy_failed',
      resourceSummary: { dataDiskIds: { 'host-1:d-data': 'd-data' } },
    });
    expect(tDisk.ledger.every((r) => r.releasedAt === null)).toBe(true);
  });

  it('publishes 50 verified members early in one read, keeps retry/observer errors private, and preserves early-ready members on failure', async () => {
    const t50 = fixture(50);
    t50.onApply = async (o) => {
      for (const inst of t50.instances) await t50.createMember(inst.id);
      for (const inst of t50.instances) o.onResourceApplied(progressEvent(inst.id));
      const state = await fs.readFile(path.join(t50.workspace, 'terraform.tfstate'));
      await fs.writeFile(path.join(t50.workspace, 'terraform.tfstate'), '{partial-write');
      await waitFor(() => t50.instances.every((i) => i.status === 'running'));
      expect(t50.native.readOpenTofuInstances).toHaveBeenCalledTimes(1);
      expect(t50.native.readOpenTofuInstances.mock.calls[0][1]).toHaveLength(50);
      expect([...t50.jobs.values()].every((j) => j.status === 'running')).toBe(true);
      expect(t50.ledger).toHaveLength(0);
      await fs.writeFile(path.join(t50.workspace, 'terraform.tfstate'), state);
    };
    await t50.service.executeCreateBatch(t50.items, t50.lease);
    expect([...t50.jobs.values()].every((j) => j.status === 'succeeded')).toBe(true);
    expect(t50.ledger).toHaveLength(100);
    expect(deadlines.verifyCloudReleaseDeadlines).toHaveBeenCalledTimes(1);
    expect(
      new Set(t50.instances.map((i) => i.singleInstanceConfig!.cloudReleaseDeadline!.sourceProvisionJobId))
        .size,
    ).toBe(50);

    // Legacy retry skips early read; observer error kept private
    const tRetry = fixture(1);
    tRetry.items[0].job.jobType = 'retry';
    tRetry.onApply = async (o) => {
      await tRetry.createMember('member-1');
      o.onResourceApplied(progressEvent('member-1'));
      await new Promise((r) => setTimeout(r, 150));
      expect(tRetry.instances[0].status).toBe('creating');
      expect(tRetry.native.readOpenTofuInstances).not.toHaveBeenCalled();
    };
    await tRetry.service.executeCreateBatch(tRetry.items, tRetry.lease);
    expect(tRetry.instances[0].status).toBe('running');

    const tErr = fixture(1);
    tErr.native.readOpenTofuInstances.mockRejectedValueOnce(new Error('test-secret-key test-Passw0rd-1!'));
    tErr.onApply = async (o) => {
      await tErr.createMember('member-1');
      o.onResourceApplied(progressEvent('member-1'));
      await new Promise((r) => setTimeout(r, 150));
      expect(tErr.instances[0].errorSummary).toBeUndefined();
    };
    await tErr.service.executeCreateBatch(tErr.items, tErr.lease);
    expect(tErr.instances[0]).toMatchObject({ status: 'running', errorSummary: null });

    // Early-ready member preserved after later failure & state persistence failure retains errored.tfstate
    const tPart = fixture();
    tPart.onApply = async (o) => {
      await tPart.createMember('member-1');
      o.onResourceApplied(progressEvent('member-1'));
      await waitFor(() => tPart.instances[0].status === 'running');
      tPart.onApply = undefined;
      throw new Error('second member failed');
    };
    await tPart.service.executeCreateBatch(tPart.items, tPart.lease);
    expect(tPart.instances.map((i) => i.status)).toEqual(['running', 'destroy_failed']);
    expect(tPart.ledger).toHaveLength(2);

    const tStateFail = fixture(1);
    tStateFail.onApply = async (o) => {
      await tStateFail.createMember('member-1');
      o.onResourceApplied(progressEvent('member-1'));
      await waitFor(() => tStateFail.instances[0].status === 'running');
      await fs.rename(
        path.join(tStateFail.workspace, 'terraform.tfstate'),
        path.join(tStateFail.workspace, 'errored.tfstate'),
      );
      throw new Error('state failed');
    };
    await tStateFail.service.executeCreateBatch(tStateFail.items, tStateFail.lease);
    expect(tStateFail.instances[0]).toMatchObject({
      status: 'destroy_failed',
      resourceSummary: { hostIds: { 'host-1': 'i-member-1' } },
    });
    expect(tStateFail.ledger).toHaveLength(0);
    await expect(fs.stat(path.join(tStateFail.workspace, 'errored.tfstate'))).resolves.toBeDefined();
  });

  it.each(['owner', 'account', 'job', 'batch', 'ip', 'status', 'foreign-event', 'duplicate-event'])(
    'does not publish unverified progress for %s',
    async (mismatch) => {
      const t = fixture(1);
      t.onApply = async (o) => {
        await t.createMember('member-1');
        const d = t.cloud.get('i-member-1'),
          orig = structuredClone(d);
        if (mismatch === 'owner') d.tags.PlatformUserId = 'bob';
        if (mismatch === 'account') d.tags.CloudAccountUid = 'other';
        if (mismatch === 'job') d.tags.PlatformCreateJobId = 'different-job';
        if (mismatch === 'batch') d.tags.SingleInstanceBatchId = 'other';
        if (mismatch === 'ip') d.publicIp = null;
        if (mismatch === 'status') d.status = 'Pending';
        o.onResourceApplied(progressEvent(mismatch === 'foreign-event' ? 'unknown-member' : 'member-1'));
        if (mismatch === 'duplicate-event')
          o.onResourceApplied({ ...progressEvent('member-1'), resourceId: 'i-other' });
        await new Promise((r) => setTimeout(r, 150));
        expect(t.instances[0].status).toBe('creating');
        expect(t.ledger).toHaveLength(0);
        t.cloud.set('i-member-1', orig);
      };
      await t.service.executeCreateBatch(t.items, t.lease);
      expect(t.instances[0].status).toBe('running');
    },
  );

  it.each(['abort', 'superseded', 'lease'] as const)(
    'fences in-flight progress writes after %s',
    async (kind) => {
      const t = fixture(1);
      const gate = createGate();
      t.native.readOpenTofuInstances.mockImplementationOnce(async () => {
        await gate.promise;
        return [...t.cloud.values()];
      });
      t.onApply = async (o) => {
        t.repository.commitSingleInstanceClaim.mockClear();
        await t.createMember('member-1');
        o.onResourceApplied(progressEvent('member-1'));
        await waitFor(() => t.native.readOpenTofuInstances.mock.calls.length === 1);
        if (kind === 'abort') t.controller.abort();
        if (kind === 'superseded') t.instances[0].lastJobId = 'replacement-job';
        if (kind === 'lease') t.lease.assertCurrent.mockRejectedValue(new Error('lease gone'));
        gate.release();
        await new Promise((r) => setTimeout(r, 10));
        expect(t.repository.commitSingleInstanceClaim).not.toHaveBeenCalled();
      };
      if (kind === 'superseded') await t.service.executeCreateBatch(t.items, t.lease);
      else
        await expect(t.service.executeCreateBatch(t.items, t.lease)).rejects.toBeInstanceOf(
          SingleInstanceOpenTofuLeaseLostError,
        );
      expect(t.repository.commitSingleInstanceClaim).not.toHaveBeenCalled();
    },
  );

  it('handles partial/tainted cleanup, fresh retry attribution, plan/expiry/membership/manifest guards, and emergency API fencing', async () => {
    // Tainted cleanup preserves healthy sibling; cleanup failure retains state & open billing
    const tTaint = fixture();
    tTaint.onApply = async () => {
      await tTaint.createMember('member-1');
      await tTaint.createMember('member-2', { tainted: true });
      tTaint.onApply = undefined;
      throw new Error('partial');
    };
    await tTaint.service.executeCreateBatch(tTaint.items, tTaint.lease);
    expect(tTaint.instances.map((i) => i.status)).toEqual(['running', 'create_failed']);
    expect([...tTaint.cloud.keys()]).toEqual(['i-member-1']);

    const tFailClean = fixture(1);
    tFailClean.onApply = async () => {
      await tFailClean.createMember('member-1', { tainted: true });
      throw new Error('cleanup failed');
    };
    await tFailClean.service.executeCreateBatch(tFailClean.items, tFailClean.lease);
    expect(tFailClean.instances[0]).toMatchObject({
      status: 'destroy_failed',
      resourceSummary: { hostIds: { 'host-1': 'i-member-1' } },
    });

    // Explicit retry after proven cleanup attributes new job & leaves old released
    const tAttr = fixture(1);
    tAttr.onApply = async () => {
      await tAttr.createMember('member-1', { tainted: true });
      tAttr.onApply = undefined;
      throw new Error('first failed');
    };
    await tAttr.service.executeCreateBatch(tAttr.items, tAttr.lease);
    const retry1 = tAttr.queueDestroy(0, true);
    retry1.job.topologySnapshot = {
      operation: 'create',
      draftRevision: 0,
      topologyGraph: {},
      topologySpec: {},
      scenarioTemplateSpec: {},
      compiledProvisionSpec: {},
      compiledSpec: {},
      templateModulePath: 'infra/opentofu/modules/alicloud-single-instance-batch',
    };
    tAttr.onApply = async () => {
      await tAttr.createMember('member-1', { nativeId: 'i-retry1', diskId: 'd-retry1' });
      tAttr.onApply = undefined;
    };
    await tAttr.service.executeCreateBatch([retry1], tAttr.lease);
    expect(tAttr.cloud.get('i-retry1').tags.PlatformCreateJobId).toBe(retry1.job.id);
    expect(
      tAttr.ledger
        .filter((r) => ['i-retry1', 'd-retry1'].includes(r.cloudResourceId))
        .every((r) => r.sourceProvisionJobId === retry1.job.id && !r.releasedAt),
    ).toBe(true);
    expect(
      tAttr.ledger
        .filter((r) => ['i-member-1', 'd-member-1'].includes(r.cloudResourceId))
        .every((r) => r.sourceProvisionJobId === 'job-1' && r.releasedAt),
    ).toBe(true);

    // Bad plan, malformed plan, expired launch, mid-plan expiry, mixed membership & job mismatch rejected before apply
    for (const bad of [
      'sibling-delete',
      'malformed',
      'expired',
      'mid-plan-expiry',
      'job-mismatch',
      'owner',
      'uid',
      'region',
      'profile',
    ] as const) {
      const tb = fixture();
      if (bad === 'sibling-delete')
        tb.customPlan = () => ({
          format_version: '1.2',
          resource_changes: [
            {
              address: 'module.single_batch.alicloud_instance.members["member-2"]',
              type: 'alicloud_instance',
              change: { actions: ['delete'] },
            },
          ],
        });
      if (bad === 'malformed') tb.customPlan = () => ({});
      if (bad === 'expired') tb.instances[0].expiresAt = new Date(Date.now() - 1);
      if (bad === 'mid-plan-expiry') {
        const orig = tb.runner.showPlan.getMockImplementation()!;
        tb.runner.showPlan.mockImplementation(async () => {
          const r = await orig();
          tb.instances[0].expiresAt = new Date(Date.now() - 1);
          return r;
        });
      }
      if (bad === 'job-mismatch') tb.items[0].job.rangeInstanceId = 'member-2';
      if (bad === 'owner') tb.instances[1].ownerUserId = 'bob';
      if (bad === 'uid') tb.instances[1].singleInstanceConfig!.cloudAccountUid = 'uid-b';
      if (bad === 'region') tb.instances[1].singleInstanceConfig!.regionId = 'cn-beijing';
      if (bad === 'profile') tb.instances[1].singleInstanceConfig!.networkProfileId = 'profile-b';
      await tb.service.executeCreateBatch(
        bad === 'sibling-delete' || bad === 'job-mismatch' || bad === 'expired' || bad === 'mid-plan-expiry'
          ? [tb.items[0]]
          : tb.items,
        tb.lease,
      );
      expect(tb.runner.apply).not.toHaveBeenCalled();
    }

    // Emergency-api cleanup masks secrets; missing tag search/manifest/forged tags/foreign owner/lost lease never delete
    const tEmerg = fixture();
    tEmerg.onApply = async (o) => {
      await tEmerg.createMember('member-1');
      await tEmerg.createMember('member-2');
      o.onResourceApplied?.(progressEvent('member-1'));
      o.onResourceApplied?.(progressEvent('member-2'));
      await fs.rm(path.join(tEmerg.workspace, 'terraform.tfstate'));
      tEmerg.stateMembers.clear();
      throw new Error('fail test-Passw0rd-1! test-access-key test-secret-key');
    };
    await tEmerg.service.executeCreateBatch(tEmerg.items, tEmerg.lease);
    expect([
      tEmerg.native.deleteOwnedUntrackedOpenTofuInstances.mock.calls.length,
      tEmerg.cloud.size,
    ]).toEqual([2, 0]);
    for (const inst of tEmerg.instances) {
      expect(inst.errorSummary).toContain('emergency-api');
      expect(inst.errorSummary).not.toMatch(/test-Passw0rd|test-access-key|test-secret-key/);
    }

    const tNoTag = fixture(1);
    tNoTag.onApply = async () => {
      await tNoTag.createMember('member-1', { nativeId: 'i-forged' });
      await fs.rm(path.join(tNoTag.workspace, 'terraform.tfstate'));
      tNoTag.stateMembers.clear();
      throw new Error('lost');
    };
    await tNoTag.service.executeCreateBatch(tNoTag.items, tNoTag.lease);
    expect([tNoTag.instances[0].status, tNoTag.cloud.has('i-forged')]).toEqual(['destroy_failed', true]);
    expect(tNoTag.native.deleteOwnedUntrackedOpenTofuInstances).not.toHaveBeenCalled();

    // Real emergency API helper fences lease loss & rejects foreign UID before delete
    const tApi = fixture(1);
    const item = tApi.items[0];
    item.instance.singleInstanceConfig!.opentofuCreateJobId = item.job.id;
    item.instance.resourceSummary = {
      mode: 'opentofu',
      hostIds: { 'host-1': 'i-owned' },
      executionContext: {
        provider: 'alibaba_cloud',
        cloudAccountContextId: 'ctx-a',
        cloudAccountUid: 'uid-a',
        regionId: 'cn-hangzhou',
        zoneId: 'cn-hangzhou-h',
      },
    };
    const realNative = new SingleInstanceBatchExecutionService(tApi.prisma, {
      getAccountContextById: async () => tApi.account,
    } as unknown as SystemConfigService);
    const restoreInt = saveEnv('SINGLE_INSTANCE_DESTROY_RETRY_INTERVAL_MS');
    process.env.SINGLE_INSTANCE_DESTROY_RETRY_INTERVAL_MS = '0';
    let deleted = 0;
    const mkTagResp = (id: string, uid: string) =>
      jsonRes({
        RequestId: 't',
        TotalCount: 1,
        Instances: {
          Instance: [
            {
              InstanceId: id,
              Tags: {
                Tag: ecsTags({
                  RangeInstanceId: item.instance.id,
                  SingleInstanceBatchId: item.instance.singleInstanceBatchId!,
                  PlatformUserId: 'alice',
                  PlatformScope: 'user',
                  CreatedBy: 'cyber-range-platform',
                  CloudAccountUid: uid,
                  CloudAccountContextId: 'ctx-a',
                  ExecutionBackend: 'opentofu',
                }),
              },
            },
          ],
        },
      });
    const fSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (inp, init) => {
      const q = new URLSearchParams(
        init?.method === 'POST' ? String(init.body) : new URL(String(inp)).search,
      );
      if (q.get('Action') === 'DeleteInstances') {
        deleted++;
        tApi.controller.abort();
        return jsonRes({ Code: 'IncorrectInstanceStatus.Initializing' }, 400);
      }
      return mkTagResp('i-owned', 'uid-a');
    });
    try {
      await expect(
        realNative.deleteOwnedUntrackedOpenTofuInstances(item, ['i-owned'], async () => {
          if (tApi.controller.signal.aborted) throw new Error('lease lost');
        }),
      ).rejects.toThrow('lease lost');
      expect(deleted).toBe(1);
      fSpy.mockResolvedValueOnce(mkTagResp('i-foreign', 'uid-b'));
      await expect(
        realNative.deleteOwnedUntrackedOpenTofuInstances(item, ['i-foreign'], async () => {}),
      ).rejects.toThrow('ownership');
    } finally {
      fSpy.mockRestore();
      restoreInt();
    }
  });

  it('guards JSON diagnostics, undersized disks, workspace loss intent, billing release retries, corrupted markers/states, dry-run & legacy native paths', async () => {
    // JSON diagnostics masked
    const tDiag = fixture(1);
    tDiag.onApply = async () => {
      throw Object.assign(new Error('tofu apply failed'), {
        stdout: [
          JSON.stringify({
            type: 'diagnostic',
            diagnostic: {
              severity: 'error',
              summary: 'ECS failed',
              detail:
                'InvalidSystemDiskSize.LessThanImageSize test-Passw0rd-1! test-access-key test-secret-key',
            },
          }),
          JSON.stringify({ type: 'outputs', outputs: { password: 'do-not-project' } }),
        ].join('\n'),
      });
    };
    await tDiag.service.executeCreateBatch(tDiag.items, tDiag.lease);
    expect(tDiag.instances[0].errorSummary).toContain('InvalidSystemDiskSize.LessThanImageSize');
    expect(tDiag.instances[0].errorSummary).not.toMatch(
      /test-Passw0rd|test-access-key|test-secret-key|do-not-project/,
    );

    // Undersized disk rejected before apply; legacy rejection recovered from frozen image
    const tDisk = fixture(1);
    jest
      .mocked(imageCapacity.readAliyunImageSystemDisk)
      .mockResolvedValueOnce({ imageId: 'm-test', minimumSystemDiskSize: 64, requestId: 'img-req' });
    await tDisk.service.executeCreateBatch(tDisk.items, tDisk.lease);
    expect(tDisk.runner.apply).not.toHaveBeenCalled();
    expect(tDisk.instances[0]).toMatchObject({
      status: 'create_failed',
      singleInstanceConfig: { opentofuCreateJobId: null },
    });

    const tRec = fixture(1);
    tRec.onApply = async () => {
      throw new Error('lost output');
    };
    await tRec.service.executeCreateBatch(tRec.items, tRec.lease);
    jest
      .mocked(imageCapacity.readAliyunImageSystemDisk)
      .mockResolvedValueOnce({ imageId: 'm-test', minimumSystemDiskSize: 64, requestId: 'verified-req' });
    await tRec.service.executeDestroyBatch([tRec.queueDestroy(0)], tRec.lease);
    expect(tRec.instances[0].status).toBe('destroyed');
    expect(tRec.stepLogs.find((l) => l.stepName === 'single_instance_create_rejection')?.message).toContain(
      'verified-req',
    );

    // DB create intent blocks second apply after full workspace loss & fails closed when commit fails
    const tWsLoss = fixture(1);
    tWsLoss.onApply = async (o) => {
      await tWsLoss.createMember('member-1');
      o.onResourceApplied?.(progressEvent('member-1'));
      tWsLoss.stateMembers.clear();
      await fs.rm(tWsLoss.workspace, { recursive: true });
      throw new Error('ws lost');
    };
    tWsLoss.native.readOpenTofuInstancesByTag.mockResolvedValue([]);
    await tWsLoss.service.executeCreateBatch(tWsLoss.items, tWsLoss.lease);
    await tWsLoss.service.executeCreateBatch([tWsLoss.queueDestroy(0, true)], tWsLoss.lease);
    expect(tWsLoss.runner.apply).toHaveBeenCalledTimes(1);
    tWsLoss.native.readOpenTofuInstancesByTag.mockImplementation(async () => [...tWsLoss.cloud.values()]);
    await tWsLoss.service.executeDestroyBatch([tWsLoss.queueDestroy(0)], tWsLoss.lease);
    expect([tWsLoss.instances[0].status, tWsLoss.cloud.size, tWsLoss.ledger[0].sourceProvisionJobId]).toEqual(
      ['destroyed', 0, 'job-1'],
    );

    // Billing ledger release failure stays retryable; malformed state/markers/backup/errored preserved
    const tBill = fixture(1);
    await tBill.service.executeCreateBatch(tBill.items, tBill.lease);
    const origUpd = tBill.repository.updateBillingLedgerResource.getMockImplementation()!;
    let failRel = true;
    tBill.repository.updateBillingLedgerResource.mockImplementation(async (id, p) => {
      if ((p as any).releasedAt && failRel) {
        failRel = false;
        throw new Error('db down');
      }
      return origUpd(id, p);
    });
    await tBill.service.executeDestroyBatch([tBill.queueDestroy(0)], tBill.lease);
    expect(tBill.instances[0].status).toBe('destroy_failed');
    await tBill.service.executeDestroyBatch([tBill.queueDestroy(0)], tBill.lease);
    expect(tBill.instances[0].status).toBe('destroyed');

    for (const marker of ['null', 'false', '[]']) {
      const tm = fixture(1);
      await tm.service.executeCreateBatch(tm.items, tm.lease);
      await fs.writeFile(path.join(tm.workspace, '.single-batch-apply-started'), marker);
      await tm.service.executeDestroyBatch([tm.queueDestroy(0)], tm.lease);
      expect([tm.instances[0].status, tm.cloud.size]).toEqual(['destroy_failed', 1]);
    }
    const tBadState = fixture(1);
    await tBadState.service.executeCreateBatch(tBadState.items, tBadState.lease);
    await fs.writeFile(
      path.join(tBadState.workspace, 'terraform.tfstate'),
      '{"password":"test-Passw0rd-1!", broken',
    );
    await tBadState.service.executeDestroyBatch([tBadState.queueDestroy(0)], tBadState.lease);
    expect(tBadState.instances[0].status).toBe('destroy_failed');
    expect(tBadState.instances[0].errorSummary).not.toContain('test-Passw0rd');

    // Legacy native destroy & dry-run isolation
    const tLeg = fixture(1);
    delete tLeg.instances[0].singleInstanceConfig!.executionBackend;
    await tLeg.service.executeDestroyBatch(tLeg.items, tLeg.lease);
    expect(tLeg.native.executeDestroyBatch).toHaveBeenCalledWith(tLeg.items);

    const tDry = fixture();
    await tDry
      .mkService({ RANGE_PROVISIONER_MODE: 'dry-run', ALICLOUD_PROVIDER_ZIP_PATH: '/nonexistent.zip' })
      .executeCreateBatch(tDry.items, tDry.lease);
    expect(tDry.instances.every((i) => i.resourceSummary?.mode === 'dry-run')).toBe(true);
    expect(tDry.runner.init).not.toHaveBeenCalled();

    const tDryGuard = fixture(1);
    await tDryGuard.service.executeCreateBatch(tDryGuard.items, tDryGuard.lease);
    const dItem = tDryGuard.queueDestroy(0);
    await tDryGuard
      .mkService({ RANGE_PROVISIONER_MODE: 'dry-run' })
      .executeDestroyBatch([dItem], tDryGuard.lease);
    expect([dItem.instance.status, tDryGuard.cloud.size]).toEqual(['destroy_failed', 1]);
  });

  it('freezes & verifies host cloud release deadlines, honors fake-timer boundaries, expiry edits, and fresh retry resets', async () => {
    // Freeze after init, restore from manifest on interrupted commit, and disk policy verification
    const tDead = fixture(1);
    tDead.repository.commitSingleInstanceClaim.mockResolvedValueOnce(false);
    await expect(tDead.service.executeCreateBatch(tDead.items, tDead.lease)).rejects.toBeInstanceOf(
      SingleInstanceOpenTofuLeaseLostError,
    );
    const origDl = JSON.parse(
      await fs.readFile(path.join(tDead.workspace, 'single-batch-manifest.json'), 'utf8'),
    ).members['member-1'].cloudReleaseDeadline;
    await tDead.service.executeCreateBatch(tDead.items, tDead.lease);
    expect(tDead.instances[0].singleInstanceConfig!.cloudReleaseDeadline).toMatchObject({
      creationPhaseStartedAt: origDl.creationPhaseStartedAt,
      cloudReleaseAt: origDl.cloudReleaseAt,
    });

    for (const delWithInst of [true, false, null]) {
      const td = fixture(1);
      (deadlines.verifyCloudReleaseDeadlines as jest.Mock).mockImplementationOnce(async (inp) =>
        Object.fromEntries(
          Object.entries(inp.deadlines).map(([k, v]) => [
            k,
            { ...(v as object), status: 'verified', verifiedAt: new Date().toISOString() },
          ]),
        ),
      );
      td.native.captureInstanceDisks.mockImplementationOnce(async (_i, _a, s) => ({
        ...s,
        diskOwnershipProofs: {
          'd-member-1': { instanceId: 'i-member-1', method: 'persisted', deleteWithInstance: delWithInst },
        },
      }));
      await td.service.executeCreateBatch(td.items, td.lease);
      expect(td.instances[0].resourceSummary!.cloudReleaseDeadlines!['host-1'].status).toBe(
        delWithInst === true ? 'verified' : 'unverified',
      );
    }

    // Fake timers: C based on post-init time & refuses too-close frozen deadline on retry
    const started = Date.parse('2026-10-13T01:00:17Z');
    jest.useFakeTimers({ now: started, ...FAKE_TIMER_REAL_IO });
    try {
      const tC = fixture(1);
      tC.instances[0].expiresAt = new Date(started + 10 * 60_000);
      const origInit = tC.runner.init.getMockImplementation()!;
      tC.runner.init.mockImplementation(async (o) => {
        const r = await origInit(o);
        jest.setSystemTime(started + 5 * 60_000);
        return r;
      });
      await tC.service.executeCreateBatch(tC.items, tC.lease);
      expect(tC.instances[0].singleInstanceConfig!.cloudReleaseDeadline).toMatchObject({
        creationPhaseStartedAt: '2026-10-13T01:05:17.000Z',
        cloudReleaseAt: '2026-10-13T01:38:00Z',
      });

      jest.setSystemTime(Date.parse('2026-10-13T01:00:00Z'));
      const tClose = fixture(1);
      const origPlan = tClose.runner.plan.getMockImplementation()!;
      tClose.runner.plan.mockImplementation(async (o) => {
        const r = await origPlan(o);
        jest.setSystemTime(Date.parse('2026-10-13T01:36:00Z'));
        return r;
      });
      await tClose.service.executeCreateBatch(tClose.items, tClose.lease);
      expect(tClose.runner.apply).not.toHaveBeenCalled();
      await tClose.service.executeCreateBatch([tClose.queueDestroy(0, true)], tClose.lease);
      expect(tClose.runner.apply).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }

    // Destroy after authorized expiry edit & fresh retry after destroy resets verified status
    for (const variant of ['succeeded', 'failed', 'legacy'] as const) {
      const te = fixture(1);
      await te.service.executeCreateBatch(te.items, te.lease);
      const inst = te.instances[0],
        orig = structuredClone(inst.singleInstanceConfig!.cloudReleaseDeadline!);
      if (variant === 'legacy') {
        const mf = path.join(te.workspace, 'single-batch-manifest.json');
        const m = JSON.parse(await fs.readFile(mf, 'utf8'));
        delete m.members[inst.id].cloudReleaseDeadline;
        await fs.writeFile(mf, JSON.stringify(m));
      }
      const at = new Date(Date.now() + (variant === 'failed' ? 40 : 120) * 60_000).toISOString();
      const cloudReleaseAt = new Date(Date.parse(at) + 5 * 60_000).toISOString();
      const expiryJob = {
        ...te.jobs.get('job-1')!,
        id: 'expiry-edit',
        jobType: 'change_expiry',
        status: variant === 'failed' ? 'failed' : 'succeeded',
        topologySnapshot: {
          expiryPlan: {
            version: 1,
            instanceId: inst.id,
            cloudWorkspaceId: inst.cloudWorkspaceId,
            ownerUserId: inst.ownerUserId,
            cloudAccountContextId: 'ctx-a',
            accountUid: 'uid-a',
            regionId: 'cn-hangzhou',
            effectiveExpiresAt: at,
            requestedExpiresAt: at,
            cloudReleaseAt,
            hosts: [{ nodeId: 'host-1', instanceId: 'i-member-1', sourceJobId: orig.sourceProvisionJobId }],
          },
        },
      } as ProvisionJobRecord;
      te.jobs.set(expiryJob.id, expiryJob);
      inst.expiresAt = new Date(at);
      inst.resourceSummary!.expiryChangeJobId = expiryJob.id;
      if (variant !== 'failed') {
        inst.singleInstanceConfig!.cloudReleaseDeadline = {
          ...orig,
          instanceId: 'i-member-1',
          platformExpiresAt: at,
          cloudReleaseAt,
          status: 'verified',
        };
        inst.singleInstanceConfig!.autoReleaseTime = cloudReleaseAt;
      }
      await te.service.executeDestroyBatch([te.queueDestroy(0)], te.lease);
      expect([inst.status, te.cloud.size]).toEqual(['destroyed', 0]);
    }
  });
});
