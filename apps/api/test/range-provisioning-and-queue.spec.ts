import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { RangeResourceSummary } from '../src/admin/admin-record.types';
import * as imageCapacity from '../src/admin/aliyun-image-capacity';
import { FAILED_CREATE_CLEANUP_PROOF_STEP } from '../src/admin/failed-create-cleanup-evidence';
import { buildRangeChangeApproval, rangeRuntimeIdentityDigest } from '../src/admin/range-draft-change-policy';
import { SingleInstanceBatchExecutionService } from '../src/admin/single-instance-batch-execution.service';
import { listPendingProvisionJobsQuery } from '../src/database/admin-queries';
import { AdminTransactionsService } from '../src/database/admin-transactions.service';
import { OpenTofuRangeProvisioner } from '../src/provisioning/open-tofu-range-provisioner';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import type {
  RangeProvisionCreateInput,
  RangeProvisionDestroyInput,
  RangeProvisioner,
  RangeProvisionStepEvent,
} from '../src/provisioning/provisioning.types';
import {
  createRangeResourceReceiptObserver,
  RangeCreationReceiptPersistenceError,
  validRangeResourceCreatedEvent,
} from '../src/provisioning/range-resource-creation-receipts';
import { fixturePlan } from './opentofu-state-fixture';
import {
  createGate as gate,
  ecsTags,
  makeAliyunAccount,
  makeOpenTofuRunnerStub,
  makeSimpleTopologySpec,
  makeSystemConfigStub,
  saveEnv,
} from './support/aliyun-harness';
import { withEcsResponseContract } from './support/ecs-response-contract';
import { useFastSingleInstanceVerification } from './support/fast-single-instance-verification';
import { createPrismaStub } from './support/prisma-stub';

describe('OpenTofu destroy recovery, provisioning queue, worker scheduling, cost safety & birth receipts', () => {
  useFastSingleInstanceVerification();
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  describe('OpenTofu persisted destroy recovery & state inspection', () => {
    const instanceId = 'range-destroy-recovery';
    const runtimeConfig = {
      accessKeyId: 'test-ak',
      accessKeySecret: 'test-sk',
      defaultRegion: 'cn-hangzhou',
      defaultZoneId: 'cn-hangzhou-h',
    };
    const input = {
      rangeInstanceId: instanceId,
      templateModulePath: 'infra/missing-current-module',
      allocatedCidr: null,
      runtimeConfig,
    };
    const savedFiles: Record<string, string> = {
      'main.tf': 'provider "alicloud" {}\n',
      'variables.tf': 'variable "zone_id" { type = string }\n',
      'outputs.tf': 'output "original" { value = "saved" }\n',
      'versions.tf': 'terraform { required_version = ">= 1.8.0" }\n',
      'range.auto.tfvars.json': '{"zone_id":"cn-hangzhou-original","instance_type":"ecs.saved.large"}\n',
      'terraform.tfstate': '{"version":4,"lineage":"test-lineage","serial":1,"resources":[]}\n',
    };
    const topologySpec = makeSimpleTopologySpec('10.0', 'entry', '10');

    async function mkDestroyFixture() {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'range-destroy-recovery-'));
      const workspacesRootDir = path.join(root, 'workspaces');
      const workspaceDir = path.join(workspacesRootDir, instanceId);
      await fs.mkdir(workspaceDir, { recursive: true });
      const runner = makeOpenTofuRunnerStub({
        init: jest.fn().mockResolvedValue({ stdout: 'init ok', stderr: '' }),
        apply: jest.fn(),
        output: jest.fn(),
        showPlan: jest.fn().mockResolvedValue(fixturePlan),
        destroy: jest.fn().mockResolvedValue({ stdout: 'destroy ok', stderr: '' }),
      });
      const instanceTypeResolver = jest.fn().mockRejectedValue(new Error('No saleable ECS'));
      const imageResolver = jest.fn().mockRejectedValue(new Error('Catalog unavailable'));
      const cloudRequest = jest
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('No cloud lookup allowed'));
      const options = {
        runner,
        projectRootDir: root,
        workspacesRootDir,
        availableInstanceTypeResolver: instanceTypeResolver,
        availableImageIdResolver: imageResolver,
        env: { OPENTOFU_INSTANCE_TYPE: 'auto' },
      };
      const writeSaved = () =>
        Promise.all(
          Object.entries(savedFiles).map(([f, c]) => fs.writeFile(path.join(workspaceDir, f), c, 'utf8')),
        );
      const assertNoLookup = () => {
        expect(instanceTypeResolver).not.toHaveBeenCalled();
        expect(imageResolver).not.toHaveBeenCalled();
        expect(cloudRequest).not.toHaveBeenCalled();
      };
      return {
        root,
        workspaceDir,
        runner,
        options,
        provisioner: new OpenTofuRangeProvisioner(options),
        writeSaved,
        assertNoLookup,
      };
    }

    it('destroys with saved config offline, rejects missing/corrupt/recovery state, guards fresh/retry creates, and inspects owned state safely', async () => {
      const f = await mkDestroyFixture();
      await f.writeSaved();
      const events: RangeProvisionStepEvent[] = [];
      await f.provisioner.destroy({
        ...input,
        reportStep: async (e) => {
          events.push(e);
        },
      });
      expect(f.runner.destroy).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceDir: f.workspaceDir,
          varsFilePath: path.join(f.workspaceDir, 'range.auto.tfvars.json'),
        }),
      );
      expect(events.map((e) => [e.stepName, e.status])).toEqual([
        ['render_template', 'running'],
        ['render_template', 'succeeded'],
        ['tofu_init', 'running'],
        ['tofu_init', 'succeeded'],
        ['destroy', 'running'],
        ['destroy', 'succeeded'],
      ]);
      expect(f.runner.validate).not.toHaveBeenCalled();
      f.assertNoLookup();

      // Missing persisted config files refused when state exists
      for (const file of ['main.tf', 'variables.tf', 'outputs.tf', 'versions.tf', 'range.auto.tfvars.json']) {
        const fm = await mkDestroyFixture();
        await fm.writeSaved();
        await fs.unlink(path.join(fm.workspaceDir, file));
        await expect(fm.provisioner.destroy(input)).rejects.toThrow(
          'Persisted OpenTofu destroy configuration is missing',
        );
        expect(fm.runner.destroy).not.toHaveBeenCalled();
      }
      // Recovery artifacts, bad states, directory state rejected; pre-apply no-op succeeds
      for (const file of ['.range-apply-started', 'terraform.tfstate.backup', 'errored.tfstate']) {
        const fe = await mkDestroyFixture();
        await fs.writeFile(path.join(fe.workspaceDir, file), 'evidence');
        await expect(fe.provisioner.destroy(input)).rejects.toThrow('OpenTofu state recovery is required');
      }
      for (const state of ['', 'broken state', '{"version":4}', '{"version":3,"resources":[]}']) {
        const fb = await mkDestroyFixture();
        await fb.writeSaved();
        await fs.writeFile(path.join(fb.workspaceDir, 'terraform.tfstate'), state);
        await expect(fb.provisioner.destroy(input)).rejects.toThrow('OpenTofu state recovery is required');
      }
      const fDir = await mkDestroyFixture();
      await fs.mkdir(path.join(fDir.workspaceDir, 'terraform.tfstate'));
      await expect(fDir.provisioner.destroy(input)).rejects.toThrow('OpenTofu state recovery is required');
      const fNoop = await mkDestroyFixture();
      await fs.writeFile(path.join(fNoop.workspaceDir, 'main.tf'), savedFiles['main.tf']);
      await fNoop.provisioner.destroy(input);
      expect(fNoop.runner.destroy).not.toHaveBeenCalled();

      // Fresh create / retry state protection
      for (const file of [
        'terraform.tfstate',
        'terraform.tfstate.backup',
        'errored.tfstate',
        '.range-apply-started',
      ]) {
        const fc = await mkDestroyFixture();
        await fs.mkdir(path.join(fc.root, 'infra/module'), { recursive: true });
        await fs.writeFile(path.join(fc.workspaceDir, file), 'evidence');
        await expect(
          fc.provisioner.create({ ...input, templateModulePath: 'infra/module', topologySpec }),
        ).rejects.toThrow('Cannot replace an OpenTofu workspace');
        if (file !== 'terraform.tfstate') {
          await expect(
            fc.provisioner.create({
              ...input,
              templateModulePath: 'infra/module',
              topologySpec,
              preserveWorkspaceState: true,
            }),
          ).rejects.toThrow('OpenTofu state recovery is required');
        }
      }

      // Apply-attempt evidence persisted before apply; inspectResources whitelists owned IDs + deposed replacements
      const cap = jest
        .spyOn(imageCapacity, 'readAliyunImageSystemDisk')
        .mockResolvedValue({ imageId: 'mock.vhd', minimumSystemDiskSize: 40, requestId: 'cap' });
      const fa = await mkDestroyFixture();
      await fs.mkdir(path.join(fa.root, 'infra/module'), { recursive: true });
      const onApplyStart = jest.fn(async () => undefined);
      fa.runner.apply.mockImplementation(async () => {
        expect(onApplyStart).toHaveBeenCalledTimes(1);
        await fs.writeFile(path.join(fa.workspaceDir, 'terraform.tfstate'), savedFiles['terraform.tfstate']);
        throw new Error('apply failed after partial state');
      });
      await expect(
        new OpenTofuRangeProvisioner({
          ...fa.options,
          env: { OPENTOFU_INSTANCE_TYPE: 'ecs.saved.large', OPENTOFU_IMAGE_ID: 'mock.vhd' },
        }).create({
          ...input,
          templateModulePath: 'infra/module',
          topologySpec,
          onApplyStart,
          runtimeCredentials: { entry: { username: 'root', password: 'TestPassword123!' } },
        }),
      ).rejects.toThrow('apply failed after partial state');
      await expect(fa.provisioner.destroy(input)).rejects.toThrow('previous apply outcome is unknown');
      expect(cap).toHaveBeenCalledTimes(1);

      const dir = path.join(fa.root, 'inspect', instanceId);
      await fs.mkdir(dir, { recursive: true });
      const mkRes = (type: string, name: string, id: string, extra = {}) => ({
        module: 'module.range',
        type,
        name,
        mode: 'managed',
        instances: [
          {
            index_key: 'entry',
            attributes: { id, tags: { range_instance_id: instanceId }, password: 'never-return', ...extra },
          },
        ],
      });
      const state: any = {
        version: 4,
        lineage: 'ins',
        serial: 2,
        resources: [
          mkRes('alicloud_instance', 'hosts', 'i-known', { system_disk_id: 'd-known' }),
          mkRes('alicloud_eip_address', 'addresses', 'eip-known'),
        ],
      };
      await fs.writeFile(path.join(dir, 'terraform.tfstate'), JSON.stringify(state));
      const pIns = new OpenTofuRangeProvisioner({ workspacesRootDir: path.join(fa.root, 'inspect') });
      const sum = await pIns.inspectResources(input);
      expect(sum).toMatchObject({
        hostIds: { entry: 'i-known' },
        systemDiskIds: { entry: 'd-known' },
        eipAllocationIds: { entry: 'eip-known' },
      });
      expect(JSON.stringify(sum)).not.toContain('never-return');
      state.resources[0].instances.push({
        ...structuredClone(state.resources[0].instances[0]),
        deposed: 'old-1',
        attributes: {
          ...state.resources[0].instances[0].attributes,
          id: 'i-old-1',
          system_disk_id: 'd-old-1',
        },
      });
      await fs.writeFile(path.join(dir, 'terraform.tfstate'), JSON.stringify(state));
      expect(Object.values((await pIns.inspectResources(input))!.hostIds!)).toEqual(['i-known', 'i-old-1']);
      state.resources[0].instances[0].attributes.tags.range_instance_id = 'foreign';
      await fs.writeFile(path.join(dir, 'terraform.tfstate'), JSON.stringify(state));
      await expect(pIns.inspectResources(input)).rejects.toThrow('ownership');
    });
  });

  describe('provisioning queue repository & worker bounded scheduling', () => {
    const cfg = {
      getSnapshot: async () => ({
        provider: 'alibaba_cloud',
        defaultRegion: 'cn-hangzhou',
        defaultZoneId: 'cn-hangzhou-h',
        accessKeyId: 'f',
        accessKeySecret: 'f',
      }),
    };
    const dryRes = {
      accessEntry: { hostRole: 'entry', publicIp: null, privateIp: null, ssh: null },
      resourceSummary: { mode: 'dry-run' as const },
    };
    const sched = (w: ProvisioningWorkerService) =>
      w as unknown as {
        startEligiblePendingJobs(): Promise<number>;
        dispatchSingleInstanceJob(id: string): Promise<void>;
        activeTasks: Set<Promise<void>>;
      };

    async function mkRanges(count: number) {
      const { prisma, adminTx } = createPrismaStub();
      const tpl = await adminTx.createRangeTemplate({
        name: 'Sched',
        slug: 'sched',
        version: 'v1',
        modulePathOrRef: 'fixture/range',
        topologySpec: makeSimpleTopologySpec('10.0', 'entry', '10'),
      });
      const pub = await adminTx.publishRangeTemplateToPlatform(tpl.id, tpl.revision);
      const jobs = [];
      for (let i = 0; i < count; i++) {
        const owner = await prisma.platformUser.create({
          data: {
            id: `so-${i}`,
            username: `so-${i}`,
            loginUsername: `so-${i}`,
            role: 'user',
            passwordHash: 'f',
          },
        });
        const inst = await prisma.rangeInstance.create({
          data: {
            name: `r-${i}`,
            ownerUserId: owner.id,
            createdBy: owner.id,
            templateId: tpl.id,
            sourceTemplateVersionId: pub.currentPublishedVersionId,
            status: 'pending_create',
          },
        });
        const job = await prisma.provisionJob.create({
          data: { rangeInstanceId: inst.id, jobType: 'create', triggeredBy: owner.id },
        });
        await prisma.rangeInstance.update({ where: { id: inst.id }, data: { lastJobId: job.id } });
        jobs.push(job);
      }
      return { prisma, adminTx, jobs };
    }

    async function mkSingles(prisma: any, count: number) {
      const jobs = [];
      for (let i = 0; i < count; i++) {
        const inst = await prisma.rangeInstance.create({
          data: {
            name: `s-${i}`,
            instanceMode: 'single',
            singleInstanceBatchId: `b-${i}`,
            status: 'pending_create',
          },
        });
        const job = await prisma.provisionJob.create({
          data: { rangeInstanceId: inst.id, jobType: 'create', triggeredBy: 'o' },
        });
        await prisma.rangeInstance.update({ where: { id: inst.id }, data: { lastJobId: job.id } });
        jobs.push(job);
      }
      return jobs;
    }

    async function drain(workers: ProvisioningWorkerService[], prisma: any) {
      while (
        (await prisma.provisionJob.findMany()).some((j: any) => ['pending', 'running'].includes(j.status))
      ) {
        await Promise.all(workers.map((w) => sched(w).startEligiblePendingJobs()));
        const active = workers.flatMap((w) => [...sched(w).activeTasks]);
        if (!active.length) throw new Error('No progress');
        await Promise.race(active);
      }
      await Promise.all(workers.flatMap((w) => [...sched(w).activeTasks]));
    }

    it('pages pending jobs FIFO with cursor/availableAt, enforces batch lock leases, and pushes bounded SQL selection', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-10-09T00:00:00Z'));
      const { prisma, adminTx } = createPrismaStub();
      const inst = await prisma.rangeInstance.create({ data: { name: 'q', status: 'pending_create' } });
      const jobs = [];
      for (let i = 0; i < 12; i++)
        jobs.push(
          await prisma.provisionJob.create({
            data: { rangeInstanceId: inst.id, jobType: 'create', triggeredBy: 't' },
          }),
        );
      await prisma.provisionJob.update({ where: { id: jobs[2].id }, data: { status: 'succeeded' } });
      await prisma.provisionJob.update({ where: { id: jobs[4].id }, data: { status: 'running' } });
      const p1 = await listPendingProvisionJobsQuery(prisma, { limit: 3 });
      const p2 = await listPendingProvisionJobsQuery(prisma, { limit: 100, after: p1[2] });
      expect([...p1, ...p2].map((j) => j.id)).toEqual(
        jobs
          .filter((_, i) => ![2, 4].includes(i))
          .map((j) => j.id)
          .sort(),
      );
      expect(Object.keys(p1[0]).sort()).toEqual([
        'cloudWorkspaceId',
        'createdAt',
        'id',
        'jobType',
        'rangeInstanceId',
        'status',
      ]);
      const now = new Date();
      const delayed = await prisma.provisionJob.create({
        data: {
          rangeInstanceId: inst.id,
          jobType: 'refresh_status',
          triggeredBy: 's',
          availableAt: new Date(now.getTime() + 2000),
        },
      });
      expect(
        (await listPendingProvisionJobsQuery(prisma, { now: new Date(now.getTime() + 1000) })).map(
          (j) => j.id,
        ),
      ).not.toContain(delayed.id);
      expect(
        (await listPendingProvisionJobsQuery(prisma, { now: new Date(now.getTime() + 2000) })).map(
          (j) => j.id,
        ),
      ).toContain(delayed.id);

      // Batch lock non-blocking & failure release
      const g = gate();
      const first = adminTx.tryWithSingleInstanceBatchProvisionLock('batch-a', () => g.promise);
      expect(await adminTx.tryWithSingleInstanceBatchProvisionLock('batch-a', jest.fn())).toEqual({
        acquired: false,
      });
      expect(await adminTx.tryWithSingleInstanceBatchProvisionLock('batch-b', async () => 7)).toEqual({
        acquired: true,
        result: 7,
      });
      g.release();
      await first;
      await expect(
        adminTx.tryWithSingleInstanceBatchProvisionLock('batch-a', async () => {
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      expect(await adminTx.tryWithSingleInstanceBatchProvisionLock('batch-a', async () => 8)).toEqual({
        acquired: true,
        result: 8,
      });

      // Lease heartbeat/deadline abort & post-end refusal
      for (const fail of ['heartbeat', 'deadline'] as const) {
        const q = jest.fn().mockResolvedValue([{ acquired: true }]);
        const txSvc = new AdminTransactionsService({
          $transaction: (w: any) => w({ $queryRaw: q }),
        } as never);
        const entered = gate();
        const run = txSvc.tryWithSingleInstanceBatchProvisionLock('s', async (lease) => {
          entered.release();
          return new Promise<void>((_, rej) =>
            lease.signal.addEventListener('abort', () => rej(lease.signal.reason), { once: true }),
          );
        });
        const expRej = expect(run).rejects.toThrow('lease');
        await entered.promise;
        if (fail === 'heartbeat') q.mockRejectedValue(new Error('conn lost'));
        await jest.advanceTimersByTimeAsync(fail === 'heartbeat' ? 30_000 : 14 * 60_000);
        await expRej;
        expect(jest.getTimerCount()).toBe(0);
      }
      let assertHeld!: () => Promise<void>;
      await new AdminTransactionsService({
        $transaction: (w: any) => w({ $queryRaw: jest.fn().mockResolvedValue([{ acquired: true }]) }),
      } as never).tryWithSingleInstanceBatchProvisionLock('s', async (l) => {
        assertHeld = l.assertHeld;
      });
      await expect(assertHeld()).rejects.toThrow('lease has ended');

      // SQL pushdown & invalid page size rejection
      const findMany = jest.fn().mockResolvedValue([]);
      await listPendingProvisionJobsQuery({ provisionJob: { findMany } } as never, {
        after: { createdAt: now, id: 'c' },
        limit: 40,
        now,
      });
      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 40, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
      );
      for (const bad of [0, -1, 1001, 1.5, NaN])
        expect(() =>
          listPendingProvisionJobsQuery({ provisionJob: { findMany } } as never, { limit: bad }),
        ).toThrow('page size');
    });

    it('bounds range & native concurrency, fences same-instance/refresh jobs, preserves atomic multi-worker claims & releases failed slots', async () => {
      const restoreEnv = saveEnv(
        'PROVISIONING_WORKER_RANGE_CONCURRENCY',
        'PROVISIONING_WORKER_SINGLE_BATCH_CONCURRENCY',
      );
      try {
        process.env.PROVISIONING_WORKER_RANGE_CONCURRENCY = '2';
        const f = await mkRanges(5),
          rel = gate(),
          started = gate();
        let active = 0,
          peak = 0;
        const create = jest.fn(async () => {
          active++;
          peak = Math.max(peak, active);
          if (active === 2) started.release();
          await rel.promise;
          active--;
          return dryRes;
        });
        const w = new ProvisioningWorkerService(
          f.prisma,
          { mode: 'dry-run', create, destroy: jest.fn() },
          cfg as any,
        );
        expect(await sched(w).startEligiblePendingJobs()).toBe(2);
        await started.promise;
        expect(await sched(w).startEligiblePendingJobs()).toBe(0);
        rel.release();
        await drain([w], f.prisma);
        expect([peak, create.mock.calls.length]).toEqual([2, 5]);

        // Invalid range/single concurrency falls back to defaults (10 / 3)
        process.env.PROVISIONING_WORKER_RANGE_CONCURRENCY = 'invalid';
        const f11 = await mkRanges(11),
          g11 = gate();
        const w11 = new ProvisioningWorkerService(f11.prisma, {} as RangeProvisioner, cfg as any);
        jest.spyOn(w11, 'process').mockImplementation(() => g11.promise);
        expect(await sched(w11).startEligiblePendingJobs()).toBe(10);
        g11.release();
        await Promise.all([...sched(w11).activeTasks]);

        process.env.PROVISIONING_WORKER_SINGLE_BATCH_CONCURRENCY = '2';
        const s = createPrismaStub(),
          sJobs = await mkSingles(s.prisma, 5),
          gS = gate();
        const wS = new ProvisioningWorkerService(s.prisma, {} as RangeProvisioner, cfg as any);
        const pSpy = jest.spyOn(wS, 'process').mockImplementation(async (id) => {
          await s.adminTx.claimProvisionJob(id, new Date());
          await gS.promise;
          await s.prisma.provisionJob.update({
            where: { id },
            data: { status: 'succeeded', finishedAt: new Date() },
          });
        });
        await Promise.all(sJobs.map((j) => sched(wS).dispatchSingleInstanceJob(j.id)));
        expect(pSpy).toHaveBeenCalledTimes(2);
        gS.release();
        await Promise.all([...sched(wS).activeTasks]);
        await drain([wS], s.prisma);
        expect(pSpy).toHaveBeenCalledTimes(5);

        // Stale refresh fenced during destroy
        const sf = createPrismaStub(),
          gF = gate(),
          sF = gate();
        const inst = await sf.prisma.rangeInstance.create({
          data: {
            name: 'fenced',
            instanceMode: 'single',
            status: 'pending_destroy',
            singleInstanceConfig: {
              baseName: 'f',
              quantityIndex: 1,
              hostKey: 's',
              hostName: 's',
              platformImageAssetId: 'a',
              imageId: 'i',
              imageDisplayName: 'd',
              cpu: 2,
              memory: 4,
              systemDiskSize: 40,
            } as any,
          },
        });
        const refJ = await sf.prisma.provisionJob.create({
          data: { rangeInstanceId: inst.id, jobType: 'refresh_status', triggeredBy: 'o' },
        });
        const desJ = await sf.prisma.provisionJob.create({
          data: { rangeInstanceId: inst.id, jobType: 'destroy', triggeredBy: 'o' },
        });
        await sf.prisma.rangeInstance.update({ where: { id: inst.id }, data: { lastJobId: desJ.id } });
        const exec = {
          executeDestroyBatch: jest.fn(async () => {
            sF.release();
            await gF.promise;
          }),
          refreshSingleInstanceAccessEntry: jest.fn(),
        };
        const wF = new ProvisioningWorkerService(
          sf.prisma,
          {} as RangeProvisioner,
          cfg as any,
          exec as unknown as SingleInstanceBatchExecutionService,
        );
        await sched(wF).dispatchSingleInstanceJob(desJ.id);
        await sF.promise;
        await sched(wF).dispatchSingleInstanceJob(refJ.id);
        await new Promise((r) => setImmediate(r));
        expect(exec.refreshSingleInstanceAccessEntry).not.toHaveBeenCalled();
        gF.release();
        await Promise.all([...sched(wF).activeTasks]);

        // Atomic claims across 2 workers + stage failure slot release
        const f2 = await mkRanges(6);
        const seen: string[] = [];
        const c2 = jest.fn(async (i: { rangeInstanceId: string }) => {
          seen.push(i.rangeInstanceId);
          await new Promise((r) => setTimeout(r, 10));
          return dryRes;
        });
        await drain(
          [0, 1].map(
            () =>
              new ProvisioningWorkerService(
                f2.prisma,
                { mode: 'dry-run', create: c2, destroy: jest.fn() },
                cfg as any,
              ),
          ),
          f2.prisma,
        );
        expect([seen.length, new Set(seen).size]).toEqual([6, 6]);

        for (const stage of ['read', 'claim', 'persist'] as const) {
          process.env.PROVISIONING_WORKER_RANGE_CONCURRENCY = '2';
          const fe = await mkRanges(3),
            ge = gate(),
            se = gate();
          const failId = (await listPendingProvisionJobsQuery(fe.prisma, { limit: 1 }))[0].id;
          const fail = () => Promise.reject(new Error('fixture secret'));
          if (stage === 'claim') {
            const o = AdminTransactionsService.prototype.claimRangeProvisionJob;
            jest
              .spyOn(AdminTransactionsService.prototype, 'claimRangeProvisionJob')
              .mockImplementation(function (this: any, id, w) {
                return id === failId ? fail() : o.call(this, id, w);
              });
          } else if (stage === 'read') {
            const o = fe.prisma.provisionJob.findUnique.bind(fe.prisma.provisionJob);
            jest
              .spyOn(fe.prisma.provisionJob, 'findUnique')
              .mockImplementation(((a: any) => (a?.where?.id === failId ? fail() : o(a))) as any);
          } else {
            const o = AdminTransactionsService.prototype.updateRangeInstanceForProvisionJob;
            jest
              .spyOn(AdminTransactionsService.prototype, 'updateRangeInstanceForProvisionJob')
              .mockImplementation(function (this: any, id, w, inp) {
                return id === failId ? fail() : o.call(this, id, w, inp);
              });
          }
          const ce = jest.fn(async () => {
            if (ce.mock.calls.length === 1) se.release();
            await ge.promise;
            return dryRes;
          });
          const we = new ProvisioningWorkerService(
            fe.prisma,
            { mode: 'dry-run', create: ce, destroy: jest.fn() },
            cfg as any,
          );
          const errs = jest.spyOn((we as any).logger, 'error').mockImplementation(() => {});
          expect(await sched(we).startEligiblePendingJobs()).toBe(2);
          await Promise.race([...sched(we).activeTasks]);
          await se.promise;
          expect(await sched(we).startEligiblePendingJobs()).toBe(1);
          ge.release();
          await Promise.all([...sched(we).activeTasks]);
          expect(JSON.stringify(errs.mock.calls)).not.toContain('fixture secret');
          if (stage === 'persist')
            expect(await we.recoverInterruptedJobs(new Date(Date.now() + 600_000))).toBe(1);
          jest.restoreAllMocks();
        }
      } finally {
        restoreEnv();
      }
    });

    it('requeues stale jobs, compensates partial create/residual destroy, preserves immutable snapshots & handles numeric single hosts', async () => {
      const frozen = {
        cloudAccountUid: 'worker-acc',
        cloudAccountContextId: 'worker-ctx',
        regionId: 'cn-hangzhou',
        zoneId: 'cn-hangzhou-h',
      };
      const mkCfg = (ov: Record<string, unknown> = {}) =>
        makeSystemConfigStub({
          cloudAccountContextId: frozen.cloudAccountContextId,
          accountUid: frozen.cloudAccountUid,
          defaultRegion: frozen.regionId,
          defaultZoneId: frozen.zoneId,
          accessKeyId: 'ak',
          accessKeySecret: 'sk',
          ...ov,
        });
      const mkSnap = (draftRevision = 1) => {
        const topologySpec = makeSimpleTopologySpec('10.88', 'ecs-entry', '10');
        const hosts = [
          { key: 'ecs-entry', name: 'E', zoneKey: 'dmz', role: 'entry', primaryPrivateIp: '10.88.10.10' },
        ];
        return {
          source: 'instance_draft',
          draftRevision,
          templateModulePath: 'infra/opentofu/modules/frozen-range',
          topologyGraph: {
            schemaVersion: '2.0.0',
            nodes: [
              { id: 'router-main', kind: 'router', label: 'V' },
              { id: 'switch-dmz', kind: 'switch', label: 'D' },
              { id: 'ecs-entry', kind: 'ecs', label: 'E' },
            ],
            edges: [],
          },
          topologySpec,
          scenarioTemplateSpec: {
            metadata: {
              name: 'F',
              slug: 'f',
              version: 'v1',
              cloudProvider: 'alibaba_cloud',
              iacType: 'opentofu',
            },
            topology: { vpcCidr: '10.88.0.0/16', entryHostKey: 'ecs-entry' },
            networkZones: topologySpec.networkZones,
            hosts,
          },
          compiledProvisionSpec: {
            topology: { vpcCidr: '10.88.0.0/16', entryHostKey: 'ecs-entry' },
            networkZones: topologySpec.networkZones,
            hosts,
          },
        };
      };

      jest.useFakeTimers({ now: new Date('2026-07-28T00:00:00Z') });
      const { prisma, adminTx } = createPrismaStub();
      const inst = await prisma.rangeInstance.create({ data: { name: 'int', status: 'creating' } });
      const job = await prisma.provisionJob.create({
        data: { rangeInstanceId: inst.id, jobType: 'create', triggeredBy: 'admin' },
      });
      const startedAt = new Date();
      await adminTx.claimProvisionJob(job.id, startedAt);
      const w0 = new ProvisioningWorkerService(
        prisma,
        { create: jest.fn(), destroy: jest.fn() } as any,
        mkCfg() as any,
      );
      await adminTx.heartbeatProvisionJob(job.id, startedAt, new Date('2026-07-28T00:02:00Z'));
      expect(await w0.recoverInterruptedJobs(new Date('2026-07-28T00:04:00Z'))).toBe(0);
      expect(await w0.recoverInterruptedJobs(new Date('2026-07-28T00:10:00Z'))).toBe(1);
      expect(await prisma.provisionJob.findUnique({ where: { id: job.id } })).toMatchObject({
        status: 'pending',
        retryCount: 1,
      });
      expect(
        (
          await Promise.all([
            adminTx.claimProvisionJob(job.id, new Date()),
            adminTx.claimProvisionJob(job.id, new Date()),
          ])
        ).filter(Boolean),
      ).toHaveLength(1);
      jest.useRealTimers();

      // Partial create compensation, residual vswitch -> destroy_failed, retry destroy -> destroy_failed
      let partialDestroyed = false;
      const destroyMock = jest.fn(async () => {
        partialDestroyed = true;
      });
      const worker = new ProvisioningWorkerService(
        prisma,
        {
          mode: 'opentofu',
          inspectResources: jest.fn(async () => ({
            mode: 'opentofu' as const,
            vpcId: 'vpc-p',
            hostIds: { entry: 'i-p' },
          })),
          create: jest.fn(async (i) => {
            await i.onApplyStart?.();
            throw new Error('mid-run fail');
          }),
          destroy: destroyMock,
        } as RangeProvisioner,
        mkCfg() as any,
      );
      const tpl = await adminTx.createRangeTemplate({
        name: 'T',
        slug: 't',
        version: 'v1',
        modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
        variableSchema: {},
        outputSchema: {},
        topologySpec: mkSnap().topologySpec as any,
      });
      const pInst = await prisma.rangeInstance.create({
        data: {
          name: 'p',
          templateId: tpl.id,
          sourceTemplateVersionId: tpl.currentDraftVersionId,
          status: 'pending_create',
          allocatedCidr: '10.91.0.0/16',
          runtimeCredentials: { entry: { username: 'root', password: 'Pass123!' } },
        },
      });
      const cJob = await prisma.provisionJob.create({
        data: { rangeInstanceId: pInst.id, jobType: 'create', triggeredBy: 'admin' },
      });
      await prisma.rangeInstance.update({ where: { id: pInst.id }, data: { lastJobId: cJob.id } });
      const rpcSpy = jest
        .spyOn(worker as any, 'performAliyunRpcRequest')
        .mockImplementation(async (req: any) => {
          if (req.action === 'DescribeInstances')
            return {
              RequestId: 'ok',
              PageNumber: 1,
              PageSize: 100,
              TotalCount: partialDestroyed ? 0 : 1,
              Instances: { Instance: partialDestroyed ? [] : [{ InstanceId: 'i-p', Status: 'Running' }] },
            };
          if (req.action === 'DescribeDisks' && !partialDestroyed && req.parameters?.InstanceId === 'i-p')
            return {
              RequestId: 'ok',
              PageNumber: 1,
              PageSize: 100,
              TotalCount: 1,
              Disks: {
                Disk: [
                  {
                    DiskId: 'd-p',
                    InstanceId: 'i-p',
                    Type: 'system',
                    DeleteWithInstance: true,
                    Tags: {
                      Tag: ecsTags({
                        CreatedBy: 'cyber-range-platform',
                        RangeInstanceId: pInst.id,
                        PlatformScope: 'platform',
                        CloudAccountUid: frozen.cloudAccountUid,
                        CloudAccountContextId: frozen.cloudAccountContextId,
                      }),
                    },
                  },
                ],
              },
            };
          return {
            RequestId: 'ok',
            PageNumber: 1,
            PageSize: req.action === 'DescribeVpcs' ? 50 : 100,
            TotalCount: 0,
            Vpcs: { Vpc: [] },
            VSwitches: { VSwitch: [] },
            Disks: { Disk: [] },
          };
        });
      await worker.process(cJob.id);
      expect([
        destroyMock.mock.calls.length > 0,
        (await prisma.rangeInstance.findUnique({ where: { id: pInst.id } }))?.status,
      ]).toEqual([true, 'create_failed']);

      rpcSpy.mockImplementation(async (req: any) =>
        req.action === 'DescribeVSwitches'
          ? { RequestId: 'ok', TotalCount: 1, VSwitches: { VSwitch: [{ VSwitchId: 'vsw-stuck' }] } }
          : {
              RequestId: 'ok',
              TotalCount: 0,
              Instances: { Instance: [] },
              Vpcs: { Vpc: [] },
              Disks: { Disk: [] },
            },
      );
      const sInst = await prisma.rangeInstance.create({
        data: {
          name: 'stuck',
          templateId: tpl.id,
          sourceTemplateVersionId: tpl.currentDraftVersionId,
          status: 'pending_destroy',
          allocatedCidr: '10.92.0.0/16',
          resourceSummary: {
            mode: 'opentofu',
            vpcId: 'vpc-g',
            subnetIds: { dmz: 'vsw-stuck' },
            executionContext: { provider: 'alibaba_cloud', ...frozen },
          },
        },
      });
      const dJob = await prisma.provisionJob.create({
        data: { rangeInstanceId: sInst.id, jobType: 'destroy', triggeredBy: 'admin' },
      });
      await prisma.rangeInstance.update({ where: { id: sInst.id }, data: { lastJobId: dJob.id } });
      await worker.process(dJob.id);
      expect((await prisma.rangeInstance.findUnique({ where: { id: sInst.id } }))?.status).toBe(
        'destroy_failed',
      );
      destroyMock.mockRejectedValueOnce(new Error('busy'));
      const rJob = await prisma.provisionJob.create({
        data: {
          rangeInstanceId: sInst.id,
          jobType: 'retry',
          triggeredBy: 'admin',
          topologySnapshot: { retryTargetJobType: 'destroy' } as any,
        },
      });
      await prisma.rangeInstance.update({ where: { id: sInst.id }, data: { lastJobId: rJob.id } });
      await worker.process(rJob.id);
      expect((await prisma.rangeInstance.findUnique({ where: { id: sInst.id } }))?.status).toBe(
        'destroy_failed',
      );

      // Immutable snapshots/newer drafts on updates + numeric single-instance hosts + frozen region on destroy
      const createMock = jest
        .fn()
        .mockResolvedValue({
          accessEntry: {
            hostRole: 'entry',
            publicIp: '1.2.3.4',
            privateIp: '10.88.10.10',
            url: 'https://r',
            ssh: 'ssh root@1.2.3.4',
          },
          resourceSummary: { mode: 'dry-run' },
        });
      const w = new ProvisioningWorkerService(
        prisma,
        { create: createMock, destroy: jest.fn() } as any,
        mkCfg() as any,
      );
      const snap = mkSnap();
      const pub = await adminTx.publishRangeTemplateToPlatform(
        (
          await adminTx.createRangeTemplate({
            name: 'Pub',
            slug: 'pub',
            version: 'v1',
            modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
            topologySpec: snap.topologySpec as any,
            scenarioTemplateSpec: snap.scenarioTemplateSpec as any,
            compiledProvisionSpec: snap.compiledProvisionSpec as any,
          })
        ).id,
        1,
      );
      const creds = { 'ecs-entry': { username: 'root', password: 'CredSecret123!' } };
      const cInst = await prisma.rangeInstance.create({
        data: {
          name: 'c',
          templateId: pub.id,
          sourceTemplateVersionId: pub.currentPublishedVersionId,
          status: 'pending_create',
          allocatedCidr: '10.88.0.0/16',
          runtimeCredentials: creds,
        },
      });
      await w.process(
        (
          await prisma.provisionJob.create({
            data: { rangeInstanceId: cInst.id, jobType: 'create', triggeredBy: 'admin' },
          })
        ).id,
      );
      expect(createMock).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimeCredentials: creds,
          compiledProvisionSpec: expect.objectContaining({
            topology: expect.objectContaining({ entryHostKey: 'ecs-entry' }),
          }),
        }),
      );
      await prisma.rangeInstance.update({
        where: { id: cInst.id },
        data: {
          status: 'running',
          draftRevision: 2,
          draftTopologyGraph: { schemaVersion: '2.0.0', nodes: [{ id: 'newer' }], edges: [] },
        },
      });
      await w.process(
        (
          await prisma.provisionJob.create({
            data: {
              rangeInstanceId: cInst.id,
              jobType: 'update',
              triggeredBy: 'admin',
              topologySnapshot: mkSnap(1) as any,
            },
          })
        ).id,
      );
      expect(await prisma.rangeInstance.findUnique({ where: { id: cInst.id } })).toMatchObject({
        status: 'running',
        draftRevision: 2,
        draftTopologyGraph: { nodes: [{ id: 'newer' }] },
      });
      const badU = await prisma.provisionJob.create({
        data: { rangeInstanceId: cInst.id, jobType: 'update', triggeredBy: 'admin' },
      });
      await prisma.rangeInstance.update({ where: { id: cInst.id }, data: { lastJobId: badU.id } });
      await w.process(badU.id);
      expect((await prisma.provisionJob.findUnique({ where: { id: badU.id } }))?.status).toBe('failed');

      const fetchCalls: string[] = [];
      jest.spyOn(globalThis, 'fetch').mockImplementation(
        withEcsResponseContract(async (input, init) => {
          const s = `${String(input)}&${typeof init?.body === 'string' ? init.body : ''}`;
          fetchCalls.push(s);
          if (s.includes('Action=RunInstances'))
            return Response.json({ RequestId: 'r1', InstanceIdSets: { InstanceIdSet: ['i-num'] } });
          if (s.includes('Action=DescribeInstances'))
            return Response.json({
              RequestId: 'r2',
              PageNumber: 1,
              PageSize: 100,
              TotalCount: 1,
              Instances: {
                Instance: [
                  {
                    InstanceId: 'i-num',
                    Status: 'Running',
                    PublicIpAddress: { IpAddress: [] },
                    VpcAttributes: { PrivateIpAddress: { IpAddress: ['10.200.1.9'] } },
                  },
                ],
              },
            });
          if (s.includes('Action=DescribeDisks'))
            return Response.json({
              RequestId: 'r3',
              PageNumber: 1,
              PageSize: 100,
              TotalCount: 1,
              Disks: {
                Disk: [{ DiskId: 'd-num', InstanceId: 'i-num', Type: 'system', DeleteWithInstance: true }],
              },
            });
          return Response.json({ RequestId: 'ok' });
        }),
      );
      const frozenCfg = mkCfg(),
        sysCfg = {
          ...mkCfg({ defaultRegion: 'cn-beijing', defaultZoneId: 'cn-beijing-a' }),
          getAccountContextById: frozenCfg.getAccountContextById,
          getExecutionAccountContext: frozenCfg.getExecutionAccountContext,
        };
      const net = await prisma.singleInstanceNetworkProfile.create({
        data: {
          provider: 'alibaba_cloud',
          cloudAccountUid: frozen.cloudAccountUid,
          regionId: frozen.regionId,
          zoneId: frozen.zoneId,
          status: 'ready',
          vpcId: 'vpc-1',
          vpcCidr: '10.200.0.0/16',
          vswitchIds: ['vsw-1'],
          vswitchCidrs: ['10.200.1.0/24'],
          securityGroupId: 'sg-1',
          securityGroupName: 'd',
        },
      });
      const numInst = await prisma.rangeInstance.create({
        data: {
          name: '123-num',
          instanceMode: 'single',
          status: 'pending_create',
          templateId: null,
          singleInstanceConfig: {
            executionBackend: 'ecs-native',
            baseName: '123-num',
            quantityIndex: 1,
            hostKey: 'h1',
            hostName: '123-num',
            imageId: 'm-1',
            cpu: 2,
            memory: 2,
            systemDiskSize: 40,
            networkProfileId: net.id,
            assignedVswitchId: 'vsw-1',
            ...frozen,
          },
          runtimeCredentials: { h1: { username: 'root', password: 'Pass123!' } },
        },
      });
      const sj = await prisma.provisionJob.create({
        data: { rangeInstanceId: numInst.id, jobType: 'create', triggeredBy: 'admin' },
      });
      await prisma.rangeInstance.update({ where: { id: numInst.id }, data: { lastJobId: sj.id } });
      await new ProvisioningWorkerService(
        prisma,
        { create: jest.fn(), destroy: jest.fn() } as any,
        sysCfg as any,
        new SingleInstanceBatchExecutionService(prisma, sysCfg as any),
      ).process(sj.id);
      const runUrl = fetchCalls.find((u) => u.includes('Action=RunInstances')) ?? '';
      expect([
        runUrl.includes('RegionId=cn-hangzhou'),
        runUrl.includes('InstanceName=123-num'),
        (await prisma.provisionJob.findMany({ where: { rangeInstanceId: numInst.id } })).some(
          (j: any) => j.jobType === 'refresh_status',
        ),
      ]).toEqual([true, false, true]);

      const dMock = jest.fn().mockResolvedValue(undefined);
      const otW = new ProvisioningWorkerService(
        prisma,
        {
          mode: 'opentofu',
          inspectResources: jest.fn(async () => ({ mode: 'opentofu' as const, hostIds: { h1: 'i-ot' } })),
          create: jest.fn(),
          destroy: dMock,
        } as any,
        sysCfg as any,
      );
      const otI = await prisma.rangeInstance.create({
        data: {
          name: 'ot',
          instanceMode: 'range',
          status: 'pending_destroy',
          templateId: null,
          resourceSummary: {
            mode: 'opentofu',
            region: 'cn-hangzhou',
            zoneId: 'cn-hangzhou-h',
            executionContext: { provider: 'alibaba_cloud', ...frozen },
            hostIds: { h1: 'i-ot' },
            diskInventoryHostIds: { h1: 'i-ot' },
          },
        },
      });
      const dJ = await prisma.provisionJob.create({
        data: { rangeInstanceId: otI.id, jobType: 'destroy', triggeredBy: 'admin' },
      });
      await prisma.rangeInstance.update({ where: { id: otI.id }, data: { lastJobId: dJ.id } });
      jest
        .spyOn(otW as any, 'performAliyunRpcRequest')
        .mockResolvedValue({
          RequestId: 'ok',
          PageNumber: 1,
          PageSize: 100,
          TotalCount: 0,
          Instances: { Instance: [] },
          Vpcs: { Vpc: [] },
          VSwitches: { VSwitch: [] },
          Disks: { Disk: [] },
        });
      await otW.process(dJ.id);
      expect(dMock).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimeConfig: expect.objectContaining({
            defaultRegion: 'cn-hangzhou',
            defaultZoneId: 'cn-hangzhou-h',
          }),
        }),
      );
    });
  });

  describe('range worker durable cost safety & creation receipts', () => {
    const account = makeAliyunAccount({
      accessKeyId: 'fixture-key',
      accessKeySecret: 'fixture-secret',
      cloudAccountContextId: 'context-source',
      accountUid: 'uid-source',
    });
    const binding = {
      cloudAccountContextId: account.cloudAccountContextId,
      cloudAccountUid: account.accountUid,
      regionId: account.defaultRegion,
      zoneId: account.defaultZoneId,
    };
    const resources: RangeResourceSummary = {
      mode: 'opentofu',
      hostIds: { entry: 'i-owned' },
      systemDiskIds: { entry: 'd-owned' },
      eipAllocationIds: { entry: 'eip-owned' },
    };
    const output = {
      accessEntry: { hostRole: 'entry', publicIp: '192.0.2.1', privateIp: '10.0.1.10', ssh: null },
      resourceSummary: resources,
    };

    async function mkCostFixture(kind: 'create' | 'destroy' = 'create', dnsVerification?: any) {
      const { prisma, adminTx } = createPrismaStub();
      const tpl = await adminTx.createRangeTemplate({
        name: 'Cost',
        slug: 'cost',
        version: 'v1',
        modulePathOrRef: 'fixture/range',
        topologySpec: makeSimpleTopologySpec('10.0', 'entry', '1'),
      });
      const instance = await prisma.rangeInstance.create({
        data: {
          name: 'Guard',
          instanceMode: 'range',
          ownerUserId: 'alice',
          templateId: tpl.id,
          status: kind === 'create' ? 'pending_create' : 'pending_destroy',
          allocatedCidr: '10.0.0.0/16',
          ...(kind === 'destroy'
            ? {
                resourceSummary: { ...resources, executionContext: binding, creationAttempted: true } as any,
                runtimeTopologyGraph: {
                  nodes: [{ id: 'entry', kind: 'ecs', privateIp: '10.0.1.10' }],
                  edges: [],
                },
              }
            : {}),
        },
      });
      const job = await prisma.provisionJob.create({
        data: { rangeInstanceId: instance.id, jobType: kind, triggeredBy: 'alice' },
      });
      await prisma.rangeInstance.update({ where: { id: instance.id }, data: { lastJobId: job.id } });
      const system = {
        getAccountContext: jest.fn(async () => account),
        getAccountContextById: jest.fn(async () => account),
        getSnapshot: jest.fn(async () => ({ ...account, accountUid: 'wrong', accessKeyId: 'wrong' })),
      };
      let cloudPresent = true;
      const provisioner = {
        mode: 'opentofu' as const,
        create: jest.fn(async (i: RangeProvisionCreateInput) => {
          await i.onApplyStart?.();
          return output;
        }),
        inspectResources: jest.fn(async (): Promise<RangeResourceSummary | null> => resources),
        destroy: jest.fn(async (_i: RangeProvisionDestroyInput) => {
          cloudPresent = false;
        }),
      };
      const worker = new ProvisioningWorkerService(
        prisma,
        provisioner,
        system as any,
        undefined,
        undefined,
        undefined,
        dnsVerification,
      );
      const query = jest
        .spyOn(worker as any, 'performAliyunRpcRequest')
        .mockImplementation(async (inp: any) => {
          const cols: Record<string, [string, string]> = {
            DescribeInstances: ['Instances', 'Instance'],
            DescribeDisks: ['Disks', 'Disk'],
            DescribeEipAddresses: ['EipAddresses', 'EipAddress'],
            DescribeSecurityGroups: ['SecurityGroups', 'SecurityGroup'],
            DescribeNetworkAcls: ['NetworkAcls', 'NetworkAcl'],
            DescribeSnatTableEntries: ['SnatTableEntries', 'SnatTableEntry'],
            DescribeForwardTableEntries: ['ForwardTableEntries', 'ForwardTableEntry'],
          };
          if (inp.action === 'DescribeDisks' && inp.parameters.InstanceId && cloudPresent)
            return {
              RequestId: 'd',
              TotalCount: 1,
              PageNumber: 1,
              PageSize: 100,
              Disks: {
                Disk: [
                  { DiskId: 'd-owned', InstanceId: 'i-owned', Type: 'system', DeleteWithInstance: true },
                ],
              },
            };
          const [col, item] = cols[inp.action] ?? [];
          if (!col) throw new Error(`Unexpected ${inp.action}`);
          return { RequestId: 'r', TotalCount: 0, PageSize: 100, PageNumber: 1, [col]: { [item]: [] } };
        });
      return { prisma, adminTx, instance, job, system, provisioner, worker, query };
    }

    it('binds execution/billing account, keeps original context on switch, preserves identity across phases, verifies cloud evidence & handles partial-create', async () => {
      // Create + DNS failure does not destroy/recreate + no extra patrol
      const dns = {
        scheduleAll: jest.fn(() => {
          throw new Error('DNS unavailable');
        }),
      };
      const fc = await mkCostFixture('create', dns);
      const nextScan = Date.now() + 3_600_000;
      (fc.worker as any).nextResourceReconciliationAt = nextScan;
      await fc.worker.process(fc.job.id);
      expect(fc.system.getSnapshot).not.toHaveBeenCalled();
      expect((fc.worker as any).nextResourceReconciliationAt).toBe(nextScan);
      expect(await fc.prisma.rangeInstance.findUnique({ where: { id: fc.instance.id } })).toMatchObject({
        status: 'running',
        resourceSummary: { executionContext: binding, creationAttempted: true, hostIds: resources.hostIds },
      });
      expect(
        (await fc.prisma.billingLedgerResource.findMany()).every(
          (r: any) => r.cloudAccountUid === account.accountUid && !r.releasedAt,
        ),
      ).toBe(true);

      // Destroy uses original context even after active account switches & writes inventory log
      const fd = await mkCostFixture('destroy');
      fd.system.getAccountContext.mockResolvedValue({
        ...account,
        cloudAccountContextId: 'other',
        accountUid: 'other',
      });
      await fd.worker.process(fd.job.id);
      expect(fd.system.getAccountContextById).toHaveBeenCalledWith('context-source');
      expect(await fd.prisma.rangeInstance.findUnique({ where: { id: fd.instance.id } })).toMatchObject({
        status: 'destroyed',
        resourceSummary: { creationAttempted: false, executionContext: binding },
      });
      expect((await fd.prisma.billingLedgerResource.findMany()).every((r: any) => r.releasedAt)).toBe(true);
      const invLog = (await fd.prisma.provisionJobStepLog.findMany({ where: { jobId: fd.job.id } })).find(
        (l: any) => l.stepName === 'range_resource_inventory',
      )!;
      expect(invLog.message).not.toContain(account.accessKeySecret);

      // Legacy runtime identity stable across phases; missing/changed binding & malformed evidence fail closed
      const fl = await mkCostFixture('destroy');
      const cl = (await fl.adminTx.claimRangeProvisionJob(fl.job.id, new Date()))!;
      const bef: any = await fl.prisma.rangeInstance.findUnique({ where: { id: fl.instance.id } });
      const dig = rangeRuntimeIdentityDigest(bef);
      await (fl.worker as any).recordRangeApplyStart(bef, cl, account);
      expect(
        rangeRuntimeIdentityDigest(
          (await fl.prisma.rangeInstance.findUnique({ where: { id: fl.instance.id } }))! as any,
        ),
      ).toBe(dig);

      for (const bad of ['missing', 'changed', 'malformed'] as const) {
        const fb = await mkCostFixture('destroy');
        if (bad === 'missing')
          await fb.prisma.rangeInstance.update({
            where: { id: fb.instance.id },
            data: { resourceSummary: resources as any },
          });
        if (bad === 'changed')
          fb.system.getAccountContextById.mockResolvedValue({ ...account, accountUid: 'changed' });
        if (bad === 'malformed') {
          const q = fb.query.getMockImplementation()!;
          fb.query.mockImplementation(async (i: any) =>
            i.action === 'DescribeDisks' && i.parameters.InstanceId ? q(i) : {},
          );
        }
        await fb.worker.process(fb.job.id);
        expect(await fb.prisma.rangeInstance.findUnique({ where: { id: fb.instance.id } })).toMatchObject({
          status: 'destroy_failed',
        });
      }

      // Partial-create cleanup proof vs malformed proof; billing release failure keeps inventory
      for (const malformed of [true, false]) {
        const fp = await mkCostFixture();
        fp.provisioner.create.mockImplementationOnce(async (i) => {
          await i.onApplyStart!();
          throw new Error('partial fail');
        });
        if (malformed) fp.query.mockResolvedValue({ Code: 'Forbidden', RequestId: 'd' });
        await fp.worker.process(fp.job.id);
        expect((await fp.prisma.rangeInstance.findUnique({ where: { id: fp.instance.id } }))?.status).toBe(
          malformed ? 'destroy_failed' : 'create_failed',
        );
        expect(
          (await fp.prisma.provisionJobStepLog.findMany({ where: { jobId: fp.job.id } })).some(
            (l: any) => l.stepName === FAILED_CREATE_CLEANUP_PROOF_STEP,
          ),
        ).toBe(!malformed);
      }

      // Inherited full-image data disk recorded as disk charge; expired create refused before apply; soft-abort on claim loss
      const fi = await mkCostFixture();
      const baseQ = fi.query.getMockImplementation()!;
      fi.query.mockImplementation(async (i: any) => {
        const b: any = await baseQ(i);
        if (i.action === 'DescribeDisks' && i.parameters.InstanceId) {
          b.Disks.Disk.push({
            DiskId: 'd-img',
            InstanceId: 'i-owned',
            Type: 'data',
            DeleteWithInstance: true,
            Tags: {
              Tag: Object.entries({
                CreatedBy: 'cyber-range-platform',
                RangeInstanceId: fi.instance.id,
                PlatformScope: 'user',
                PlatformUserId: 'alice',
                CloudAccountUid: account.accountUid,
                CloudAccountContextId: account.cloudAccountContextId,
                PlatformResourceType: 'ecs',
              }).map(([TagKey, TagValue]) => ({ TagKey, TagValue })),
            },
          });
          b.TotalCount++;
        }
        return b;
      });
      await fi.worker.process(fi.job.id);
      expect(await fi.prisma.billingLedgerResource.findMany()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ cloudResourceId: 'd-img', cloudResourceType: 'disk' }),
        ]),
      );

      const fExp = await mkCostFixture();
      await fExp.prisma.rangeInstance.update({
        where: { id: fExp.instance.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      fExp.provisioner.inspectResources.mockResolvedValue(null);
      let mutated = false;
      fExp.provisioner.create.mockImplementation(async (i) => {
        await i.onApplyStart!();
        mutated = true;
        return output;
      });
      await fExp.worker.process(fExp.job.id);
      expect(mutated).toBe(false);
    });

    it('guards update DNS/disk/retired-resource/cancellation/requeue safety and claim-loss soft-abort', async () => {
      // Blocks DNS change, unverified disk removal, and preserves running state on missing-state error
      const f = await mkCostFixture('destroy');
      const host = {
        id: 'entry',
        kind: 'ecs',
        initScript: '',
        nics: [{ id: 'nic', privateIp: '10.0.1.10' }],
        dns: { servers: ['10.0.1.1'], nicIds: ['nic'] },
      };
      const inst = await f.prisma.rangeInstance.update({
        where: { id: f.instance.id },
        data: { status: 'running', runtimeTopologyGraph: { nodes: [host] } },
      });
      const cl = await f.adminTx.claimProvisionJob(f.job.id, new Date());
      const mkSnap = (nodes: any[]) => ({
        draftRevision: 1,
        templateModulePath: 'fixture/range',
        topologyGraph: { nodes, edges: [] },
        topologySpec: { vpcCidr: '10.0.0.0/16', networkZones: [], hosts: [], publicEntry: {} },
        scenarioTemplateSpec: { metadata: {}, topology: {}, networkZones: [], hosts: [] },
        compiledProvisionSpec: { topology: {}, networkZones: [], hosts: [] },
        compiledSpec: { resources: [], topology: {} },
      });
      await expect(
        (f.worker as any).processRangeInstanceUpdateJob({
          instance: inst,
          job: {
            ...cl,
            topologySnapshot: mkSnap([{ ...host, dns: { servers: ['10.0.1.2'], nicIds: ['nic'] } }]),
          },
          runtimeConfig: account,
          accountContext: account,
          reportStep: async () => {},
          onApplyStart: () => {},
        }),
      ).rejects.toThrow('不能');

      // Removed host disk verification (retained vs deleted)
      for (const retained of [true, false]) {
        const fr = await mkCostFixture('destroy');
        const bq = fr.query.getMockImplementation()!;
        fr.query.mockImplementation(async (i: any) => {
          const b: any = await bq(i);
          if (i.action === 'DescribeDisks' && i.parameters.InstanceId) {
            b.Disks.Disk.push({
              DiskId: 'd-data',
              InstanceId: 'i-owned',
              Type: 'data',
              DeleteWithInstance: false,
              Tags: {
                Tag: Object.entries({
                  CreatedBy: 'cyber-range-platform',
                  RangeInstanceId: fr.instance.id,
                  PlatformScope: 'user',
                  PlatformUserId: 'alice',
                  CloudAccountUid: account.accountUid,
                  CloudAccountContextId: account.cloudAccountContextId,
                }).map(([TagKey, TagValue]) => ({ TagKey, TagValue })),
              },
            });
            b.TotalCount++;
          } else if (
            retained &&
            i.action === 'DescribeDisks' &&
            JSON.parse(i.parameters.DiskIds).includes('d-data')
          ) {
            b.Disks.Disk = [{ DiskId: 'd-data' }];
            b.TotalCount = 1;
          }
          return b;
        });
        fr.provisioner.create.mockImplementation(async () => {
          await fr.provisioner.destroy({} as any);
          return {
            ...output,
            resourceSummary: {
              mode: 'opentofu',
              hostIds: {},
              systemDiskIds: {},
              eipAllocationIds: resources.eipAllocationIds,
            },
          };
        });
        const claim = await fr.adminTx.claimProvisionJob(fr.job.id, new Date());
        const snap = mkSnap([]);
        jest
          .spyOn(AdminTransactionsService.prototype, 'completeRangeInstanceDraftApply')
          .mockImplementation(
            async (id, patch) =>
              fr.prisma.rangeInstance.update({
                where: { id },
                data: { resourceSummary: patch.resourceSummary as any },
              }) as any,
          );
        const approved = {
          ...snap,
          changeApproval: buildRangeChangeApproval(
            (await fr.prisma.rangeInstance.findUnique({ where: { id: fr.instance.id } }))! as any,
            snap,
          ),
        };
        const op = (fr.worker as any).processRangeInstanceUpdateJob({
          instance: fr.instance,
          job: { ...claim, topologySnapshot: approved },
          runtimeConfig: account,
          accountContext: account,
          reportStep: async () => {},
          onApplyStart: () => {},
        });
        if (retained) await expect(op).rejects.toThrow('Replaced range resources remain');
        else await expect(op).resolves.toBeUndefined();
      }

      // Soft-abort on claim loss
      jest.useFakeTimers();
      const fa = await mkCostFixture();
      const started = gate();
      fa.provisioner.create.mockImplementation(async (i) => {
        await i.onApplyStart!();
        started.release();
        return new Promise((_, rej) =>
          i.signal!.addEventListener('abort', () => rej(i.signal!.reason), { once: true }),
        );
      });
      const running = fa.worker.process(fa.job.id);
      await started.promise;
      await fa.prisma.provisionJob.update({ where: { id: fa.job.id }, data: { status: 'cancelled' } });
      await fa.prisma.rangeInstance.update({
        where: { id: fa.instance.id },
        data: { lastJobId: 'newer-claim' },
      });
      await jest.advanceTimersByTimeAsync(30_001);
      await running;
      expect(fa.provisioner.destroy).not.toHaveBeenCalled();
      expect(await fa.prisma.rangeInstance.findUnique({ where: { id: fa.instance.id } })).toMatchObject({
        lastJobId: 'newer-claim',
      });
    });

    it('validates creation receipt observer, NAT compound IDs, async drain, and worker receipt binding', async () => {
      const addr = 'module.range.alicloud_instance.hosts["new"]';
      const ev = {
        address: addr,
        resourceType: 'alicloud_instance',
        action: 'create' as const,
        resourceId: 'i-new',
      };
      const created = {
        address: addr,
        providerResourceType: 'alicloud_instance',
        type: 'ecs' as const,
        id: 'i-new',
        logicalKey: 'new',
      };
      const plan = {
        resource_changes: [
          { address: addr, type: 'alicloud_instance', mode: 'managed', change: { actions: ['create'] } },
        ],
      };

      const sink = jest.fn(async () => undefined);
      const obs = createRangeResourceReceiptObserver({
        plan,
        priorState: null,
        provider: 'alibaba_cloud',
        onCreated: sink,
      });
      obs.onResourceApplied({ ...ev, stdout: 'private', password: 'secret' } as any);
      obs.onResourceApplied(ev);
      await obs.drain();
      expect(sink).toHaveBeenCalledTimes(1);
      expect(sink).toHaveBeenCalledWith(created);
      obs.onResourceApplied({ ...ev, resourceId: 'i-conflict' });
      await expect(obs.drain()).rejects.toBeInstanceOf(RangeCreationReceiptPersistenceError);

      // Ignores non-birth, foreign, malformed, prior-state IDs & malformed plan action
      for (const bad of [
        { ...ev, action: 'update' },
        { ...ev, action: 'delete' },
        { ...ev, address: 'module.foreign.alicloud_instance.hosts["new"]' },
        { ...ev, resourceType: 'tencentcloud_instance' },
        { ...ev, resourceId: 'bad!' },
      ]) {
        const s = jest.fn();
        const o = createRangeResourceReceiptObserver({
          plan,
          priorState: null,
          provider: 'alibaba_cloud',
          onCreated: s,
        });
        o.onResourceApplied(bad as any);
        await o.drain();
        expect(s).not.toHaveBeenCalled();
      }
      const sPrior = jest.fn();
      const oPrior = createRangeResourceReceiptObserver({
        plan,
        priorState: {
          lineage: 'l',
          serial: 1,
          instances: [
            {
              address: 'module.range.alicloud_instance.hosts["old"]',
              type: 'alicloud_instance',
              tainted: false,
              attributes: { id: 'i-new' },
            },
          ],
        },
        provider: 'alibaba_cloud',
        onCreated: sPrior,
      });
      oPrior.onResourceApplied(ev);
      await oPrior.drain();
      expect(sPrior).not.toHaveBeenCalled();

      // Alibaba NAT compound IDs
      expect(
        validRangeResourceCreatedEvent(
          {
            address: 'module.range.alicloud_snat_entry.entries["r"]',
            providerResourceType: 'alicloud_snat_entry',
            type: 'snat_entry',
            id: 'stb-1:snat-1',
          },
          'alibaba_cloud',
        ),
      ).toBe(true);
      expect(
        validRangeResourceCreatedEvent(
          {
            address: 'module.range.alicloud_forward_entry.entries["r"]',
            providerResourceType: 'alicloud_forward_entry',
            type: 'dnat_entry',
            id: 'ftb-1:fwd-1',
          },
          'alibaba_cloud',
        ),
      ).toBe(true);
      expect(
        validRangeResourceCreatedEvent(
          {
            address: 'module.range.alicloud_snat_entry.entries["r"]',
            providerResourceType: 'alicloud_snat_entry',
            type: 'snat_entry',
            id: 'snat-1',
          },
          'alibaba_cloud',
        ),
      ).toBe(false);
      expect(
        validRangeResourceCreatedEvent(
          {
            address: 'module.range.alicloud_forward_entry.entries["r"]',
            providerResourceType: 'alicloud_forward_entry',
            type: 'dnat_entry',
            id: 'ftb-1:snat-1',
          },
          'alibaba_cloud',
        ),
      ).toBe(false);

      // Worker receipt persistence & mismatch rejection
      const ctx = {
        provider: 'alibaba_cloud' as const,
        accountUid: '12345',
        cloudAccountContextId: 'ctx-a',
        defaultRegion: 'cn-hangzhou',
        defaultZoneId: 'cn-hangzhou-h',
        accessKeyId: 'k',
        accessKeySecret: 'never-expose',
      };
      const mkW = () => {
        const instance: any = {
          id: 'range-a',
          cloudWorkspaceId: 'ws-a',
          instanceMode: 'range',
          cloudProvider: 'alibaba_cloud',
          ownerUserId: 'alice',
          resourceSummary: {
            mode: 'opentofu',
            executionContext: {
              provider: 'alibaba_cloud',
              cloudAccountUid: '12345',
              cloudAccountContextId: 'ctx-a',
              regionId: 'cn-hangzhou',
              zoneId: 'cn-hangzhou-h',
            },
          },
        };
        const job: any = {
          id: 'job-a',
          rangeInstanceId: 'range-a',
          cloudWorkspaceId: 'ws-a',
          jobType: 'update',
          startedAt: new Date(),
        };
        const prisma = {
          rangeInstance: { findUnique: jest.fn(async () => instance) },
          provisionJobStepLog: { create: jest.fn(async () => ({ id: 'step-a' })) },
        };
        const hb = jest
          .spyOn(AdminTransactionsService.prototype, 'heartbeatRangeProvisionJob')
          .mockResolvedValue(true);
        return {
          instance,
          job,
          prisma,
          hb,
          worker: new ProvisioningWorkerService(
            prisma as any,
            { mode: 'opentofu' } as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
          ) as any,
        };
      };
      const wOk = mkW();
      await wOk.worker.persistRangeCreationReceipt(wOk.job, wOk.instance, ctx, created);
      expect((wOk.prisma.provisionJobStepLog.create.mock.calls[0] as any[])[0].data.message).not.toContain(
        'never-expose',
      );
      for (const m of ['claim', 'account', 'workspace', 'provider', 'destroy-retry'] as const) {
        const wm = mkW();
        if (m === 'claim') wm.hb.mockResolvedValue(false);
        if (m === 'account') wm.instance.resourceSummary.executionContext.cloudAccountUid = 'foreign';
        if (m === 'workspace') wm.instance.cloudWorkspaceId = 'ws-b';
        if (m === 'provider') wm.instance.cloudProvider = 'tencent_cloud';
        if (m === 'destroy-retry') {
          wm.job.jobType = 'retry';
          wm.job.topologySnapshot = { operation: 'destroy' };
        }
        await expect(
          wm.worker.persistRangeCreationReceipt(wm.job, wm.instance, ctx, created),
        ).rejects.toThrow();
      }
    });
  });
});
