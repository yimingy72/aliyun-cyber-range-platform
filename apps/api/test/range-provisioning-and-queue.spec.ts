import type { RangeResourceSummary } from '../src/admin/admin-record.types';
import * as imageCapacity from '../src/admin/aliyun-image-capacity';
import { FAILED_CREATE_CLEANUP_PROOF_STEP } from '../src/admin/failed-create-cleanup-evidence';
import { buildRangeChangeApproval, rangeRuntimeIdentityDigest } from '../src/admin/range-draft-change-policy';
import type { SingleInstanceBatchExecutionService } from '../src/admin/single-instance-batch-execution.service';
import { listPendingProvisionJobsQuery } from '../src/database/admin-queries';
import { AdminTransactionsService } from '../src/database/admin-transactions.service';
import { OpenTofuRangeProvisioner } from '../src/provisioning/open-tofu-range-provisioner';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import type { RangeProvisionCreateInput, RangeProvisionDestroyInput, RangeProvisioner, RangeProvisionStepEvent } from '../src/provisioning/provisioning.types';
import { createRangeResourceReceiptObserver, RangeCreationReceiptPersistenceError, validRangeResourceCreatedEvent } from '../src/provisioning/range-resource-creation-receipts';
import { fixturePlan } from './opentofu-state-fixture';
import { createPrismaStub } from './support/prisma-stub';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

describe('open-tofu-destroy-recovery', () => {
const instanceId = 'range-destroy-recovery';

const runtimeConfig = {
  accessKeyId: 'test-ak', accessKeySecret: 'test-sk',
  defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h',
};

const input = {
  rangeInstanceId: instanceId, templateModulePath: 'infra/missing-current-module',
  allocatedCidr: null, runtimeConfig,
};

const savedFiles = {
  'main.tf': 'provider "alicloud" {}\n',
  'variables.tf': 'variable "zone_id" { type = string }\n',
  'outputs.tf': 'output "original" { value = "saved" }\n',
  'versions.tf': 'terraform { required_version = ">= 1.8.0" }\n',
  'range.auto.tfvars.json': '{"zone_id":"cn-hangzhou-original","instance_type":"ecs.saved.large"}\n',
  'terraform.tfstate': '{"version":4,"lineage":"test-lineage","serial":1,"resources":[]}\n',
};

describe('OpenTofu persisted destroy recovery', () => {
  afterEach(() => jest.restoreAllMocks());

  async function fixture() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'range-destroy-recovery-'));
    const workspacesRootDir = path.join(root, 'workspaces');
    const workspaceDir = path.join(workspacesRootDir, instanceId);
    await fs.mkdir(workspaceDir, { recursive: true });
    const runner = {
      init: jest.fn().mockResolvedValue({ stdout: 'init ok', stderr: '' }),
      validate: jest.fn().mockResolvedValue({ stdout: 'validate ok', stderr: '' }),
      plan: jest.fn().mockResolvedValue({ stdout: 'plan ok', stderr: '' }),
      apply: jest.fn(), output: jest.fn(), showPlan: jest.fn().mockResolvedValue(fixturePlan),
      destroy: jest.fn().mockResolvedValue({ stdout: 'destroy ok', stderr: '' }),
    };
    const instanceTypeResolver = jest.fn().mockRejectedValue(new Error('No saleable ECS instance type'));
    const imageResolver = jest.fn().mockRejectedValue(new Error('Image catalog unavailable'));
    const cloudRequest = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No cloud lookup allowed'));
    const options = {
      runner, projectRootDir: root, workspacesRootDir,
      availableInstanceTypeResolver: instanceTypeResolver, availableImageIdResolver: imageResolver,
      env: { OPENTOFU_INSTANCE_TYPE: 'auto' },
    };
    const provisioner = new OpenTofuRangeProvisioner(options);
    const writeSavedFiles = () => Promise.all(Object.entries(savedFiles).map(([file, content]) =>
      fs.writeFile(path.join(workspaceDir, file), content, 'utf8')));
    const assertNoLookup = () => {
      expect(instanceTypeResolver).not.toHaveBeenCalled();
      expect(imageResolver).not.toHaveBeenCalled();
      expect(cloudRequest).not.toHaveBeenCalled();
    };
    return { root, workspaceDir, runner, options, provisioner, writeSavedFiles, assertNoLookup };
  }

  it('destroys with the exact saved configuration while all catalogs and the current module are unavailable', async () => {
    const f = await fixture(); await f.writeSavedFiles();
    const events: RangeProvisionStepEvent[] = [];
    await f.provisioner.destroy({ ...input, reportStep: async event => { events.push(event); } });
    expect(f.runner.init).toHaveBeenCalledWith(expect.objectContaining({ workspaceDir: f.workspaceDir }));
    expect(f.runner.destroy).toHaveBeenCalledWith(expect.objectContaining({
      workspaceDir: f.workspaceDir, varsFilePath: path.join(f.workspaceDir, 'range.auto.tfvars.json'),
    }));
    for (const [file, content] of Object.entries(savedFiles)) {
      expect(await fs.readFile(path.join(f.workspaceDir, file), 'utf8')).toBe(content);
    }
    expect(events.map(event => [event.stepName, event.status])).toEqual([
      ['render_template', 'running'], ['render_template', 'succeeded'],
      ['tofu_init', 'running'], ['tofu_init', 'succeeded'],
      ['destroy', 'running'], ['destroy', 'succeeded'],
    ]);
    expect(f.runner.validate).not.toHaveBeenCalled();
    f.assertNoLookup();
  });

  it.each(['main.tf', 'variables.tf', 'outputs.tf', 'versions.tf', 'range.auto.tfvars.json'])(
    'refuses to guess %s when state already exists', async file => {
      const f = await fixture(); await f.writeSavedFiles(); await fs.unlink(path.join(f.workspaceDir, file));
      await expect(f.provisioner.destroy(input)).rejects.toThrow('Persisted OpenTofu destroy configuration is missing');
      expect(await fs.readFile(path.join(f.workspaceDir, 'terraform.tfstate'), 'utf8')).toBe(savedFiles['terraform.tfstate']);
      expect(f.runner.init).not.toHaveBeenCalled(); expect(f.runner.destroy).not.toHaveBeenCalled(); f.assertNoLookup();
    },
  );

  it.each(['.range-apply-started', 'terraform.tfstate.backup', 'errored.tfstate'])(
    'does not report cleanup success when only %s remains', async file => {
      const f = await fixture(); await fs.writeFile(path.join(f.workspaceDir, file), 'retained evidence');
      await expect(f.provisioner.destroy(input)).rejects.toThrow('OpenTofu state recovery is required');
      expect(await fs.readFile(path.join(f.workspaceDir, file), 'utf8')).toBe('retained evidence');
      expect(f.runner.destroy).not.toHaveBeenCalled(); f.assertNoLookup();
    },
  );

  it('rejects errored recovery state even if the main state exists', async () => {
    const f = await fixture(); await f.writeSavedFiles(); await fs.writeFile(path.join(f.workspaceDir, 'errored.tfstate'), 'newer recovery state');
    await expect(f.provisioner.destroy(input)).rejects.toThrow('OpenTofu state recovery is required');
    expect(f.runner.destroy).not.toHaveBeenCalled(); f.assertNoLookup();
  });

  it.each(['', 'broken state', '{"version":4}', '{"version":3,"resources":[]}'])(
    'rejects incomplete or unsupported main state %s instead of claiming resources are absent', async state => {
      const f = await fixture(); await f.writeSavedFiles();
      await fs.writeFile(path.join(f.workspaceDir, 'terraform.tfstate'), state);
      await fs.writeFile(path.join(f.workspaceDir, '.range-apply-started'), '');
      await expect(f.provisioner.destroy(input)).rejects.toThrow('OpenTofu state recovery is required');
      expect(await fs.readFile(path.join(f.workspaceDir, 'terraform.tfstate'), 'utf8')).toBe(state);
      expect(f.runner.destroy).not.toHaveBeenCalled(); f.assertNoLookup();
    },
  );

  it('rejects a directory in place of the main state', async () => {
    const f = await fixture(); await fs.mkdir(path.join(f.workspaceDir, 'terraform.tfstate'));
    await expect(f.provisioner.destroy(input)).rejects.toThrow('OpenTofu state recovery is required');
    expect(f.runner.destroy).not.toHaveBeenCalled(); f.assertNoLookup();
  });

  it('is a safe no-op when creation never reached apply and no state exists', async () => {
    const f = await fixture(); await fs.writeFile(path.join(f.workspaceDir, 'main.tf'), savedFiles['main.tf']);
    await f.provisioner.destroy(input);
    expect(f.runner.init).not.toHaveBeenCalled(); expect(f.runner.destroy).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(f.workspaceDir, 'main.tf'), 'utf8')).toBe(savedFiles['main.tf']); f.assertNoLookup();
  });

  const topologySpec = {
    vpcCidr: '10.0.0.0/16',
    networkZones: [{ key: 'dmz', name: 'DMZ', purpose: 'public-entry', cidr: '10.0.10.0/24' }],
    hosts: [{ key: 'entry', name: 'Entry', zoneKey: 'dmz', role: 'entry', privateIp: '10.0.10.10' }],
    publicEntry: { hostKey: 'entry', protocols: [{ protocol: 'ssh', port: 22 }] },
  };

  it.each(['terraform.tfstate', 'terraform.tfstate.backup', 'errored.tfstate', '.range-apply-started'])(
    'does not replace a fresh-create workspace containing %s', async file => {
      const f = await fixture(); await fs.mkdir(path.join(f.root, 'infra/module'), { recursive: true });
      await fs.writeFile(path.join(f.workspaceDir, file), 'retained evidence');
      await expect(f.provisioner.create({ ...input, templateModulePath: 'infra/module', topologySpec })).rejects.toThrow('Cannot replace an OpenTofu workspace');
      expect(await fs.readFile(path.join(f.workspaceDir, file), 'utf8')).toBe('retained evidence'); f.assertNoLookup();
    },
  );

  it.each(['terraform.tfstate.backup', 'errored.tfstate', '.range-apply-started', 'empty-main-state'])(
    'refuses to apply again when recovering a workspace with %s', async file => {
      const f = await fixture(); await fs.mkdir(path.join(f.root, 'infra/module'), { recursive: true });
      const evidencePath = path.join(f.workspaceDir, file === 'empty-main-state' ? 'terraform.tfstate' : file);
      const evidence = file === 'empty-main-state' ? '' : 'retained recovery evidence';
      await fs.writeFile(evidencePath, evidence);
      await expect(f.provisioner.create({ ...input, templateModulePath: 'infra/module', topologySpec,
        preserveWorkspaceState: true,
      })).rejects.toThrow('OpenTofu state recovery is required');
      expect(await fs.readFile(evidencePath, 'utf8')).toBe(evidence);
      expect(f.runner.apply).not.toHaveBeenCalled(); f.assertNoLookup();
    },
  );

  it('persists apply-attempt evidence before invoking apply and reuses partial state for compensation', async () => {
    const capacity = jest.spyOn(imageCapacity, 'readAliyunImageSystemDisk').mockResolvedValue({ imageId: 'mock.vhd', minimumSystemDiskSize: 40, requestId: 'capacity-receipt' });
    const f = await fixture(); await fs.mkdir(path.join(f.root, 'infra/module'), { recursive: true });
    const onApplyStart = jest.fn(async () => undefined);
    f.runner.apply.mockImplementation(async () => {
      expect(onApplyStart).toHaveBeenCalledTimes(1);
      expect(JSON.parse(await fs.readFile(path.join(f.workspaceDir, '.range-apply-started'), 'utf8')).addresses).toEqual(['terraform_data.fixture']);
      await fs.writeFile(path.join(f.workspaceDir, 'terraform.tfstate'), savedFiles['terraform.tfstate']);
      throw new Error('apply failed after partial state');
    });
    const create = new OpenTofuRangeProvisioner({ ...f.options, env: {
      OPENTOFU_INSTANCE_TYPE: 'ecs.saved.large', OPENTOFU_IMAGE_ID: 'mock.vhd',
    } });
    await expect(create.create({ ...input, templateModulePath: 'infra/module', topologySpec,
      onApplyStart,
      runtimeCredentials: { entry: { username: 'root', password: 'TestPassword123!' } },
    })).rejects.toThrow('apply failed after partial state');
    const originalVars = await fs.readFile(path.join(f.workspaceDir, 'range.auto.tfvars.json'), 'utf8');
    await expect(f.provisioner.destroy(input)).rejects.toThrow('previous apply outcome is unknown');
    expect(f.runner.destroy).toHaveBeenCalled();
    expect(capacity).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(path.join(f.workspaceDir, 'range.auto.tfvars.json'), 'utf8')).toBe(originalVars); f.assertNoLookup();
  });
});

it('returns only owned whitelisted resource IDs for partial-state cleanup and billing', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'range-inspect-'));
  const dir = path.join(root, instanceId);
  await fs.mkdir(dir);
  const make = (type: string, name: string, id: string, extra = {}) => ({ module: 'module.range', type, name, mode: 'managed', instances: [{ index_key: 'entry', attributes: { id, tags: { range_instance_id: instanceId }, password: 'never-return-this', ...extra } }] });
  const state = { version: 4, lineage: 'inspection', serial: 2, resources: [
    make('alicloud_instance', 'hosts', 'i-known', { system_disk_id: 'd-known' }),
    make('alicloud_eip_address', 'addresses', 'eip-known'),
  ] };
  await fs.writeFile(path.join(dir, 'terraform.tfstate'), JSON.stringify(state));
  await fs.writeFile(path.join(dir, '.range-apply-started'), 'unknown old attempt');
  const provisioner = new OpenTofuRangeProvisioner({ workspacesRootDir: root });
  const summary = await provisioner.inspectResources(input);
  expect(summary).toMatchObject({ hostIds: { entry: 'i-known' }, systemDiskIds: { entry: 'd-known' }, eipAllocationIds: { entry: 'eip-known' } });
  expect(JSON.stringify(summary)).not.toContain('never-return-this');
  const oldCopies = [1, 2].map(index => ({ ...structuredClone(state.resources[0].instances[0]), deposed: `old-${index}`, attributes: { ...state.resources[0].instances[0].attributes, id: `i-old-${index}`, system_disk_id: `d-old-${index}` } }));
  state.resources[0].instances.push(...oldCopies);
  await fs.writeFile(path.join(dir, 'terraform.tfstate'), JSON.stringify(state));
  const withReplacements = await provisioner.inspectResources(input);
  expect(Object.values(withReplacements!.hostIds!)).toEqual(['i-known', 'i-old-1', 'i-old-2']);
  expect(Object.values(withReplacements!.systemDiskIds!)).toEqual(['d-known', 'd-old-1', 'd-old-2']);
  state.resources[0].instances[0].attributes.tags.range_instance_id = 'another-range';
  await fs.writeFile(path.join(dir, 'terraform.tfstate'), JSON.stringify(state));
  await expect(provisioner.inspectResources(input)).rejects.toThrow('ownership');
  await fs.rm(root, { recursive: true, force: true });
});
});

describe('provisioning-queue.repository', () => {
describe('provisioning queue repository', () => {
  it('pages pending jobs FIFO with an ID tie breaker and delayed availableAt without snapshots or completed history', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-10-09T00:00:00Z'));
    try {
      const { prisma } = createPrismaStub();
      const instance = await prisma.rangeInstance.create({ data: { name: 'queued', status: 'pending_create' } });
      const jobs = [];
      for (let index = 0; index < 12; index++) {
        jobs.push(await prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'test' } }));
      }
      await prisma.provisionJob.update({ where: { id: jobs[2].id }, data: { status: 'succeeded' } });
      await prisma.provisionJob.update({ where: { id: jobs[4].id }, data: { status: 'running' } });
      const first = await listPendingProvisionJobsQuery(prisma, { limit: 3 });
      const second = await listPendingProvisionJobsQuery(prisma, { limit: 100, after: first[2] });
      const expected = jobs.filter((_, index) => ![2, 4].includes(index)).map(job => job.id).sort();
      expect([...first, ...second].map(job => job.id)).toEqual(expected);
      expect(first).toHaveLength(3);
      expect(Object.keys(first[0]).sort()).toEqual(['cloudWorkspaceId', 'createdAt', 'id', 'jobType', 'rangeInstanceId', 'status']);
      expect(await listPendingProvisionJobsQuery(prisma, { after: second.at(-1) })).toEqual([]);

      const now = new Date();
      const delayed = await prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'refresh_status', triggeredBy: 's', availableAt: new Date(now.getTime() + 2000) } });
      const eager = await prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'destroy', triggeredBy: 's' } });
      expect((await listPendingProvisionJobsQuery(prisma, { now: new Date(now.getTime() + 1000) })).map(j => j.id)).toContain(eager.id);
      expect((await listPendingProvisionJobsQuery(prisma, { now: new Date(now.getTime() + 1000) })).map(j => j.id)).not.toContain(delayed.id);
      expect((await listPendingProvisionJobsQuery(prisma, { now: new Date(now.getTime() + 2000) })).map(j => j.id)).toContain(delayed.id);
    } finally { jest.useRealTimers(); }
  });

  it('does not wait for a held batch lock, permits another batch and releases after success or failure', async () => {
    const { adminTx } = createPrismaStub();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const first = adminTx.tryWithSingleInstanceBatchProvisionLock('batch-a', () => gate);
    const work = jest.fn();
    expect(await adminTx.tryWithSingleInstanceBatchProvisionLock('batch-a', work)).toEqual({ acquired: false });
    expect(work).not.toHaveBeenCalled();
    expect(await adminTx.tryWithSingleInstanceBatchProvisionLock('batch-b', async () => 7)).toEqual({ acquired: true, result: 7 });
    release();
    await first;
    await expect(adminTx.tryWithSingleInstanceBatchProvisionLock('batch-a', async () => { throw new Error('synthetic failure'); })).rejects.toThrow('synthetic failure');
    expect(await adminTx.tryWithSingleInstanceBatchProvisionLock('batch-a', async () => 8)).toEqual({ acquired: true, result: 8 });
  });

  it.each(['heartbeat', 'deadline'] as const)('aborts ongoing work on lease %s failure and clears timers', async failure => {
    jest.useFakeTimers();
    try {
      const query = jest.fn().mockResolvedValue([{ acquired: true }]);
      const adminTx = new AdminTransactionsService({ $transaction: (work: (tx: unknown) => Promise<unknown>) => work({ $queryRaw: query }) } as never);
      let enter!: () => void;
      const entered = new Promise<void>(resolve => { enter = resolve; });
      const running = adminTx.tryWithSingleInstanceBatchProvisionLock('synthetic', async lease => {
        enter();
        return new Promise<void>((_, reject) => lease.signal.addEventListener('abort', () => reject(lease.signal.reason), { once: true }));
      });
      const rejected = expect(running).rejects.toThrow('lease');
      await entered;
      if (failure === 'heartbeat') query.mockRejectedValue(new Error('synthetic connection loss'));
      await jest.advanceTimersByTimeAsync(failure === 'heartbeat' ? 30_000 : 14 * 60_000);
      await rejected;
      expect(jest.getTimerCount()).toBe(0);
    } finally { jest.useRealTimers(); }
  });

  it('refuses assertions after a batch transaction ends', async () => {
    const query = jest.fn().mockResolvedValue([{ acquired: true }]);
    const adminTx = new AdminTransactionsService({ $transaction: (work: (tx: unknown) => Promise<unknown>) => work({ $queryRaw: query }) } as never);
    let assertHeld!: () => Promise<void>;
    let signal!: AbortSignal;
    await adminTx.tryWithSingleInstanceBatchProvisionLock('synthetic', async lease => { assertHeld = lease.assertHeld; signal = lease.signal; });
    expect(signal.aborted).toBe(true);
    await expect(assertHeld()).rejects.toThrow('lease has ended');
  });

  it('pushes bounded stable pending selection into PostgreSQL with a lightweight projection and rejects invalid page sizes', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const cursor = { createdAt: new Date('2026-10-09T00:00:00Z'), id: 'cursor' };
    const now = new Date('2026-10-09T01:00:00Z');
    await listPendingProvisionJobsQuery({ provisionJob: { findMany } } as never, { after: cursor, limit: 40, now });
    expect(findMany).toHaveBeenCalledWith({ where: { status: 'pending', availableAt: { lte: now }, OR: [
      { createdAt: { gt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { gt: cursor.id } },
    ] }, take: 40, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: {
      cloudWorkspaceId: true, id: true, rangeInstanceId: true, jobType: true, status: true, createdAt: true,
    } });
    await listPendingProvisionJobsQuery({ provisionJob: { findMany } } as never);
    expect(findMany.mock.calls[1][0].take).toBe(100);
    findMany.mockClear();
    for (const limit of [0, -1, 1001, 1.5, NaN]) {
      expect(() => listPendingProvisionJobsQuery({ provisionJob: { findMany } } as never, { limit })).toThrow('page size');
    }
    expect(findMany).not.toHaveBeenCalled();
  });
});
});

describe('provisioning-worker-scheduling', () => {
const config = {
  getSnapshot: async () => ({ provider: 'alibaba_cloud', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h', accessKeyId: 'fixture', accessKeySecret: 'fixture' }),
};
const result = { accessEntry: { hostRole: 'entry', publicIp: null, privateIp: null, ssh: null }, resourceSummary: { mode: 'dry-run' as const } };
const scheduler = (worker: ProvisioningWorkerService) => worker as unknown as {
  startEligiblePendingJobs(): Promise<number>;
  dispatchSingleInstanceJob(id: string): Promise<void>;
  activeTasks: Set<Promise<void>>;
};
const gate = () => { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; };
const envKeys = ['PROVISIONING_WORKER_RANGE_CONCURRENCY', 'PROVISIONING_WORKER_SINGLE_BATCH_CONCURRENCY'] as const;
let savedEnv: Array<string | undefined>;
beforeEach(() => { savedEnv = envKeys.map(key => process.env[key]); envKeys.forEach(key => delete process.env[key]); });
afterEach(() => { jest.restoreAllMocks(); envKeys.forEach((key, index) => { if (savedEnv[index] === undefined) delete process.env[key]; else process.env[key] = savedEnv[index]; }); });

async function ranges(count: number) {
  const { prisma, adminTx } = createPrismaStub();
  const template = await adminTx.createRangeTemplate({
    name: 'Scheduling fixture', slug: 'scheduling-fixture', version: 'v1', modulePathOrRef: 'fixture/range',
    topologySpec: { vpcCidr: '10.0.0.0/16', networkZones: [{ key: 'dmz', name: 'DMZ', purpose: 'entry', cidr: '10.0.10.0/24' }], hosts: [{ key: 'entry', name: 'entry', zoneKey: 'dmz', role: 'entry', privateIp: '10.0.10.10' }], publicEntry: { hostKey: 'entry', protocols: [{ protocol: 'ssh', port: 22 }] } },
  });
  const published = await adminTx.publishRangeTemplateToPlatform(template.id, template.revision);
  const jobs = [];
  for (let index = 0; index < count; index += 1) {
    const owner = await prisma.platformUser.create({ data: { id: `scheduler-owner-${index}`, username: `scheduler-owner-${index}`, loginUsername: `scheduler-owner-${index}`, role: 'user', passwordHash: 'fixture' } });
    const instance = await prisma.rangeInstance.create({ data: { name: `range-${index}`, ownerUserId: owner.id, createdBy: owner.id, templateId: template.id, sourceTemplateVersionId: published.currentPublishedVersionId, status: 'pending_create' } });
    const job = await prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'create', triggeredBy: owner.id } });
    await prisma.rangeInstance.update({ where: { id: instance.id }, data: { lastJobId: job.id } });
    jobs.push(job);
  }
  return { prisma, adminTx, jobs };
}

async function singles(prisma: any, count: number) {
  const jobs = [];
  for (let index = 0; index < count; index += 1) {
    const instance = await prisma.rangeInstance.create({ data: { name: `single-${index}`, instanceMode: 'single', singleInstanceBatchId: `batch-${index}`, status: 'pending_create' } });
    const job = await prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'fixture-owner' } });
    await prisma.rangeInstance.update({ where: { id: instance.id }, data: { lastJobId: job.id } }); jobs.push(job);
  }
  return jobs;
}

async function drain(workers: ProvisioningWorkerService[], prisma: any) {
  while ((await prisma.provisionJob.findMany()).some((job: any) => ['pending', 'running'].includes(job.status))) {
    await Promise.all(workers.map(worker => scheduler(worker).startEligiblePendingJobs()));
    const active = workers.flatMap(worker => [...scheduler(worker).activeTasks]);
    if (!active.length) throw new Error('Pending workload made no progress');
    await Promise.race(active);
  }
  await Promise.all(workers.flatMap(worker => [...scheduler(worker).activeTasks]));
}

describe('Provisioning worker bounded scheduling', () => {
  it('runs different owners and instances in parallel within an explicit range budget, leaving excess jobs pending', async () => {
    process.env.PROVISIONING_WORKER_RANGE_CONCURRENCY = '2';
    const f = await ranges(5), release = gate(), started = gate();
    let active = 0, peak = 0;
    const create = jest.fn(async () => { active += 1; peak = Math.max(peak, active); if (active === 2) started.release(); await release.promise; active -= 1; return result; });
    const worker = new ProvisioningWorkerService(f.prisma, { mode: 'dry-run', create, destroy: jest.fn() }, config as any);
    expect(await scheduler(worker).startEligiblePendingJobs()).toBe(2);
    await started.promise;
    expect(await scheduler(worker).startEligiblePendingJobs()).toBe(0);
    expect((await f.prisma.provisionJob.findMany()).filter((job: any) => job.status === 'pending')).toHaveLength(3);
    release.release();
    await drain([worker], f.prisma);
    expect(peak).toBe(2); expect(create).toHaveBeenCalledTimes(5);
    for (const job of f.jobs) {
      expect(await f.prisma.provisionJob.findUnique({ where: { id: job.id } })).toMatchObject({ status: 'succeeded' });
      expect(await f.prisma.rangeInstance.findUnique({ where: { id: job.rangeInstanceId } })).toMatchObject({ status: 'running', ownerUserId: job.triggeredBy });
    }
  });

  it('keeps a second operation on the same range out of a reserved instance slot', async () => {
    const f = await ranges(1), release = gate();
    await f.prisma.provisionJob.create({ data: { rangeInstanceId: f.jobs[0].rangeInstanceId, jobType: 'destroy', triggeredBy: f.jobs[0].triggeredBy } });
    const worker = new ProvisioningWorkerService(f.prisma, {} as RangeProvisioner, config as any);
    const processSpy = jest.spyOn(worker, 'process').mockImplementation(() => release.promise);
    expect(await scheduler(worker).startEligiblePendingJobs()).toBe(1);
    expect(await scheduler(worker).startEligiblePendingJobs()).toBe(0);
    expect(processSpy).toHaveBeenCalledTimes(1);
    release.release(); await Promise.all([...scheduler(worker).activeTasks]);
  });

  it.each(['0', '-2', '1.5', 'Infinity', 'invalid'])('uses the safe default range budget for invalid configuration %s', async value => {
    process.env.PROVISIONING_WORKER_RANGE_CONCURRENCY = value;
    const f = await ranges(11), release = gate();
    const worker = new ProvisioningWorkerService(f.prisma, {} as RangeProvisioner, config as any);
    jest.spyOn(worker, 'process').mockImplementation(() => release.promise);
    expect(await scheduler(worker).startEligiblePendingJobs()).toBe(10);
    release.release(); await Promise.all([...scheduler(worker).activeTasks]);
  });

  it('shares the native batch budget between immediate dispatch and polling, retaining overflow for the next poll', async () => {
    process.env.PROVISIONING_WORKER_SINGLE_BATCH_CONCURRENCY = '2';
    const { prisma, adminTx } = createPrismaStub(), jobs = await singles(prisma, 5), release = gate();
    const worker = new ProvisioningWorkerService(prisma, {} as RangeProvisioner, config as any);
    const processSpy = jest.spyOn(worker, 'process').mockImplementation(async id => {
      await adminTx.claimProvisionJob(id, new Date());
      await release.promise;
      await prisma.provisionJob.update({ where: { id }, data: { status: 'succeeded', finishedAt: new Date() } });
    });
    await Promise.all(jobs.map(job => scheduler(worker).dispatchSingleInstanceJob(job.id)));
    expect(processSpy).toHaveBeenCalledTimes(2);
    expect(await scheduler(worker).startEligiblePendingJobs()).toBe(0);
    expect((await prisma.provisionJob.findMany()).filter((job: any) => job.status === 'pending')).toHaveLength(3);
    release.release(); await Promise.all([...scheduler(worker).activeTasks]);
    expect(await scheduler(worker).startEligiblePendingJobs()).toBe(2);
    await drain([worker], prisma);
    expect(processSpy).toHaveBeenCalledTimes(5);
  });

  it('keeps the default native budget at three even when its configuration is invalid', async () => {
    process.env.PROVISIONING_WORKER_SINGLE_BATCH_CONCURRENCY = '0';
    const { prisma } = createPrismaStub(), jobs = await singles(prisma, 6), release = gate();
    const worker = new ProvisioningWorkerService(prisma, {} as RangeProvisioner, config as any);
    const processSpy = jest.spyOn(worker, 'process').mockImplementation(() => release.promise);
    await Promise.all(jobs.map(job => scheduler(worker).dispatchSingleInstanceJob(job.id)));
    expect(processSpy).toHaveBeenCalledTimes(3); expect(scheduler(worker).activeTasks.size).toBe(3);
    release.release(); await Promise.all([...scheduler(worker).activeTasks]);
  });

  it('does not execute a stale refresh alongside the current destroy on the same single instance', async () => {
    const { prisma } = createPrismaStub(), release = gate(), started = gate();
    const instance = await prisma.rangeInstance.create({ data: { name: 'single-fenced', instanceMode: 'single', status: 'pending_destroy', singleInstanceConfig: { baseName: 'fenced', quantityIndex: 1, hostKey: 'single', hostName: 'single', platformImageAssetId: 'fixture-asset', imageId: 'fixture-image', imageDisplayName: 'fixture', cpu: 2, memory: 4, systemDiskSize: 40 } as any } });
    const refresh = await prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'refresh_status', triggeredBy: 'fixture-owner' } });
    const destroy = await prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'destroy', triggeredBy: 'fixture-owner' } });
    await prisma.rangeInstance.update({ where: { id: instance.id }, data: { lastJobId: destroy.id } });
    const executor = { executeDestroyBatch: jest.fn(async () => { started.release(); await release.promise; }), refreshSingleInstanceAccessEntry: jest.fn() };
    const worker = new ProvisioningWorkerService(prisma, {} as RangeProvisioner, config as any, executor as unknown as SingleInstanceBatchExecutionService);
    await scheduler(worker).dispatchSingleInstanceJob(destroy.id); await started.promise;
    await scheduler(worker).dispatchSingleInstanceJob(refresh.id);
    await new Promise(resolve => setImmediate(resolve));
    expect(executor.refreshSingleInstanceAccessEntry).not.toHaveBeenCalled();
    expect(executor.executeDestroyBatch).toHaveBeenCalledTimes(1);
    release.release(); await Promise.all([...scheduler(worker).activeTasks]);
  });

  it('keeps atomic claims across two worker instances and never runs a job twice', async () => {
    const f = await ranges(6); const seen: string[] = [];
    const create = jest.fn(async (input: { rangeInstanceId: string }) => { seen.push(input.rangeInstanceId); await new Promise(resolve => setTimeout(resolve, 15)); return result; });
    const workers = [0, 1].map(() => new ProvisioningWorkerService(f.prisma, { mode: 'dry-run', create, destroy: jest.fn() }, config as any));
    await drain(workers, f.prisma);
    expect(seen).toHaveLength(6); expect(new Set(seen).size).toBe(6);
    expect((await f.prisma.provisionJob.findMany()).every((job: any) => job.status === 'succeeded')).toBe(true);
  });

  it.each(['read', 'claim', 'persist'] as const)('releases a failed %s slot without rejecting the loop or interrupting another owner', async stage => {
    process.env.PROVISIONING_WORKER_RANGE_CONCURRENCY = '2';
    const f = await ranges(3), release = gate(), started = gate();
    const failedId = (await listPendingProvisionJobsQuery(f.prisma, { limit: 1 }))[0].id;
    const fail = () => Promise.reject(new Error('fixture secret must not be logged'));
    if (stage === 'claim') {
      const orig = AdminTransactionsService.prototype.claimRangeProvisionJob;
      jest.spyOn(AdminTransactionsService.prototype, 'claimRangeProvisionJob').mockImplementation(function (this: AdminTransactionsService, id, when) { return id === failedId ? fail() : orig.call(this, id, when); });
    } else if (stage === 'read') {
      const orig = f.prisma.provisionJob.findUnique.bind(f.prisma.provisionJob);
      jest.spyOn(f.prisma.provisionJob, 'findUnique').mockImplementation(((args: any) => args?.where?.id === failedId ? fail() : orig(args)) as any);
    } else {
      const orig = AdminTransactionsService.prototype.updateRangeInstanceForProvisionJob;
      jest.spyOn(AdminTransactionsService.prototype, 'updateRangeInstanceForProvisionJob').mockImplementation(function (this: AdminTransactionsService, id, when, input) { return id === failedId ? fail() : orig.call(this, id, when, input); });
    }
    const create = jest.fn(async () => { if (create.mock.calls.length === 1) started.release(); await release.promise; return result; });
    const worker = new ProvisioningWorkerService(f.prisma, { mode: 'dry-run', create, destroy: jest.fn() }, config as any);
    const errors = jest.spyOn((worker as any).logger, 'error').mockImplementation(() => {});
    expect(await scheduler(worker).startEligiblePendingJobs()).toBe(2);
    const firstTasks = [...scheduler(worker).activeTasks];
    await Promise.race(firstTasks); await started.promise;
    const failedJob = (await f.prisma.provisionJob.findMany()).find((job: any) => job.id === failedId)!;
    expect(failedJob.status).toBe(stage === 'persist' ? 'running' : 'pending');
    expect(failedJob.startedAt === null).toBe(stage !== 'persist');
    expect(await scheduler(worker).startEligiblePendingJobs()).toBe(1);
    release.release(); await Promise.all([...scheduler(worker).activeTasks]);
    expect(create).toHaveBeenCalledTimes(2);
    expect((await f.prisma.provisionJob.findMany()).filter((job: any) => job.status === 'succeeded')).toHaveLength(2);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(errors.mock.calls)).not.toContain('fixture secret');
    if (stage === 'persist') {
      await expect(worker.recoverInterruptedJobs(new Date(Date.now() + 10 * 60_000))).resolves.toBe(1);
      expect((await f.prisma.provisionJob.findMany()).find((job: any) => job.id === failedId)).toMatchObject({ status: 'pending', retryCount: 1 });
    }
  });

  it('reserves one native slot when polling and immediate dispatch race, and expires dispatch failure bookkeeping', async () => {
    const { prisma, adminTx } = createPrismaStub(), [job] = await singles(prisma, 1), release = gate();
    const worker = new ProvisioningWorkerService(prisma, {} as RangeProvisioner, config as any);
    const processSpy = jest.spyOn(worker, 'process').mockImplementation(async id => { await adminTx.claimProvisionJob(id, new Date()); await release.promise; });
    await Promise.all([scheduler(worker).startEligiblePendingJobs(), scheduler(worker).dispatchSingleInstanceJob(job.id)]);
    expect(processSpy).toHaveBeenCalledTimes(1); expect(scheduler(worker).activeTasks.size).toBe(1);
    release.release(); await Promise.all([...scheduler(worker).activeTasks]);

    const s2 = createPrismaStub(), jobs = await singles(s2.prisma, 2);
    const w2 = new ProvisioningWorkerService(s2.prisma, {} as RangeProvisioner, config as any);
    jest.spyOn(w2, 'process').mockRejectedValue(new Error('fixture failure'));
    jest.spyOn((w2 as any).logger, 'error').mockImplementation(() => {});
    await scheduler(w2).dispatchSingleInstanceJob(jobs[0].id);
    await Promise.all([...scheduler(w2).activeTasks]);
    expect((w2 as any).failedTaskRetryAfter.size).toBe(1);
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    try {
      await scheduler(w2).dispatchSingleInstanceJob(jobs[1].id);
      await Promise.all([...scheduler(w2).activeTasks]);
      expect((w2 as any).failedTaskRetryAfter.size).toBe(1);
      expect((w2 as any).failedTaskRetryAfter.has(jobs[0].id)).toBe(false);
    } finally { now.mockRestore(); }
  });
});
});

describe('range-worker-cost-safety', () => {
const account = { provider: 'alibaba_cloud' as const, accessKeyId: 'fixture-source-key', accessKeySecret: 'fixture-source-secret',
  defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h', imageImportBucket: '', cloudAccountContextId: 'context-source', accountUid: 'uid-source', accountUidResolved: true };

const binding = { cloudAccountContextId: account.cloudAccountContextId, cloudAccountUid: account.accountUid, regionId: account.defaultRegion, zoneId: account.defaultZoneId };

const resources: RangeResourceSummary = { mode: 'opentofu', hostIds: { entry: 'i-owned' }, systemDiskIds: { entry: 'd-owned' }, eipAllocationIds: { entry: 'eip-owned' } };

const output = { accessEntry: { hostRole: 'entry', publicIp: '192.0.2.1', privateIp: '10.0.1.10', ssh: null }, resourceSummary: resources };

async function fixture(kind: 'create' | 'destroy' = 'create', dnsVerification?: any) {
  const { prisma, adminTx } = createPrismaStub();
  const template = await adminTx.createRangeTemplate({ name: 'Cost guard fixture', slug: 'cost-guard', version: 'v1', modulePathOrRef: 'fixture/range', topologySpec: {
    vpcCidr: '10.0.0.0/16', networkZones: [{ key: 'dmz', name: 'DMZ', purpose: 'entry', cidr: '10.0.1.0/24' }],
    hosts: [{ key: 'entry', name: 'Entry', zoneKey: 'dmz', role: 'entry', privateIp: '10.0.1.10' }], publicEntry: { hostKey: 'entry', protocols: [{ protocol: 'ssh', port: 22 }] },
  } });
  const instance = await prisma.rangeInstance.create({ data: { name: 'Guard fixture', instanceMode: 'range', ownerUserId: 'alice', templateId: template.id,
    status: kind === 'create' ? 'pending_create' : 'pending_destroy', allocatedCidr: '10.0.0.0/16',
    ...(kind === 'destroy' ? { resourceSummary: { ...resources, executionContext: binding, creationAttempted: true } as any, runtimeTopologyGraph: { nodes: [{ id: 'entry', kind: 'ecs', privateIp: '10.0.1.10' }], edges: [] } } : {}) } });
  const job = await prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: kind, triggeredBy: 'alice' } });
  await prisma.rangeInstance.update({ where: { id: instance.id }, data: { lastJobId: job.id } });
  const system = { getAccountContext: jest.fn(async () => account), getAccountContextById: jest.fn(async () => account), getSnapshot: jest.fn(async () => ({ ...account, accountUid: 'wrong-snapshot-uid', accessKeyId: 'wrong-key' })) };
  let cloudPresent = true;
  const provisioner = { mode: 'opentofu' as const,
    create: jest.fn(async (input: RangeProvisionCreateInput) => { await input.onApplyStart?.(); return output; }),
    inspectResources: jest.fn(async (_input: RangeProvisionDestroyInput): Promise<RangeResourceSummary | null> => resources),
    destroy: jest.fn(async (_input: RangeProvisionDestroyInput) => { cloudPresent = false; }),
  };
  const worker = new ProvisioningWorkerService(prisma, provisioner, system as any, undefined, undefined, undefined, dnsVerification);
  const query = jest.spyOn(worker as any, 'performAliyunRpcRequest').mockImplementation(async (input: any) => {
    const collections: Record<string, [string,string]> = { DescribeInstances: ['Instances','Instance'], DescribeDisks: ['Disks','Disk'], DescribeEipAddresses: ['EipAddresses','EipAddress'] };
    if (input.action === 'DescribeDisks' && input.parameters.InstanceId && cloudPresent) return {
      RequestId:'disk-inventory', TotalCount:1, PageNumber:1, PageSize:100, Disks:{Disk:[{DiskId:'d-owned',InstanceId:'i-owned',Type:'system',DeleteWithInstance:true}]} };
    const [collection,item] = collections[input.action] ?? [];
    if (!collection) throw new Error(`Unexpected verification query ${input.action}`);
    return { RequestId: 'fixture-request', TotalCount: 0, PageSize: 100, PageNumber: 1, [collection]: { [item]: [] } };
  });
  return { prisma, adminTx, instance, job, system, provisioner, worker, query };
}

describe('range worker durable cost safety', () => {
  afterEach(() => jest.restoreAllMocks());
  it.each(['create', 'destroy'] as const)('does not trigger an extra inventory patrol after %s', async kind => {
    const f = await fixture(kind);
    const nextScan = Date.now() + 3_600_000;
    (f.worker as any).nextResourceReconciliationAt = nextScan;
    await f.worker.process(f.job.id);
    expect(await f.prisma.provisionJob.findUnique({ where: { id: f.job.id } })).toMatchObject({ status: 'succeeded' });
    expect((f.worker as any).nextResourceReconciliationAt).toBe(nextScan);
  });

  it('guest verification failure cannot destroy or recreate successful cloud resources', async () => {
    const dns = { scheduleAll: jest.fn().mockImplementation(() => { throw new Error('DNS verification unavailable'); }) };
    const f = await fixture('create', dns);
    await f.worker.process(f.job.id);
    expect(dns.scheduleAll).toHaveBeenCalledWith(f.instance.id, f.job.id, f.instance.cloudWorkspaceId);
    expect(f.provisioner.create).toHaveBeenCalledTimes(1);
    expect(f.provisioner.destroy).not.toHaveBeenCalled();
    expect(await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } })).toMatchObject({ status: 'running', resourceSummary: { hostIds: resources.hostIds } });
    expect(await f.prisma.provisionJob.findUnique({ where: { id: f.job.id } })).toMatchObject({ status: 'succeeded' });
    expect((await f.prisma.billingLedgerResource.findMany()).every((row: any) => !row.releasedAt)).toBe(true);
  });

  it('uses one verified account for execution and billing and persists apply intent before cloud mutations', async () => {
    const f = await fixture();
    f.provisioner.create.mockImplementationOnce(async input => {
      await input.onApplyStart!();
      expect(await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } })).toMatchObject({ resourceSummary: { executionContext: binding, creationAttempted: true } });
      expect(input.runtimeConfig).toMatchObject(account);
      return output;
    });
    await f.worker.process(f.job.id);
    expect(f.system.getSnapshot).not.toHaveBeenCalled();
    expect(await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } })).toMatchObject({ status: 'running', resourceSummary: { executionContext: binding, creationAttempted: true, hostIds: resources.hostIds } });
    const ledgers = await f.prisma.billingLedgerResource.findMany();
    expect(ledgers).toHaveLength(3);
    expect(ledgers.every((row: any) => row.cloudAccountUid === account.accountUid && row.ownerUserId === 'alice' && row.sourceProvisionJobId === f.job.id)).toBe(true);
  });

  it('uses the original context after the active account switches', async () => {
    const f = await fixture('destroy');
    f.system.getAccountContext.mockResolvedValue({ ...account, cloudAccountContextId: 'context-other', accountUid: 'uid-other' });
    await f.worker.process(f.job.id);
    expect(f.system.getAccountContextById).toHaveBeenCalledWith('context-source');
    expect(f.system.getAccountContext).not.toHaveBeenCalled();
    expect(f.provisioner.destroy).toHaveBeenCalledWith(expect.objectContaining({ runtimeConfig: account, requirePersistedState: true, signal: expect.any(AbortSignal) }));
    expect(await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } })).toMatchObject({ status: 'destroyed',
      resourceSummary: { mode: 'opentofu', creationAttempted: false, executionContext: binding } });
    expect((await f.prisma.billingLedgerResource.findMany()).every((row: any) => row.releasedAt)).toBe(true);
    expect(f.query.mock.calls.map(([input]: any[]) => input.action).sort()).toEqual(['DescribeDisks', 'DescribeDisks', 'DescribeEipAddresses', 'DescribeInstances']);
    const inventoryLog = (await f.prisma.provisionJobStepLog.findMany({ where: { jobId: f.job.id } })).find((log: any) => log.stepName === 'range_resource_inventory')!;
    expect(JSON.parse(inventoryLog.message!)).toMatchObject({ executionContext: binding, resources: { hostIds: resources.hostIds, systemDiskIds: resources.systemDiskIds } });
    expect(inventoryLog.message).not.toContain(account.accessKeySecret);
  });

  it('does not invalidate a confirmed legacy runtime identity between network and host apply phases', async () => {
    const f = await fixture('destroy');
    const claimed = (await f.adminTx.claimRangeProvisionJob(f.job.id, new Date()))!;
    const before: any = (await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } }))!;
    const digest = rangeRuntimeIdentityDigest(before);
    expect(before.resourceSummary?.executionContext).not.toHaveProperty('provider');
    for (let phase = 0; phase < 2; phase++) {
      await (f.worker as any).recordRangeApplyStart(before, claimed, account);
      const after: any = (await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } }))!;
      expect(after.resourceSummary?.executionContext).toEqual(binding);
      expect(rangeRuntimeIdentityDigest(after)).toBe(digest);
    }
  });

  it.each(['missing binding', 'changed identity'])('refuses cloud cleanup with %s instead of using the current account as absence proof', async reason => {
    const f = await fixture('destroy');
    if (reason === 'missing binding') await f.prisma.rangeInstance.update({ where: { id: f.instance.id }, data: { resourceSummary: resources as any } });
    else f.system.getAccountContextById.mockResolvedValue({ ...account, accountUid: 'changed-uid' });
    await f.worker.process(f.job.id);
    expect(f.provisioner.destroy).not.toHaveBeenCalled(); expect(f.query).not.toHaveBeenCalled();
    expect(await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } })).toMatchObject({ status: 'destroy_failed', resourceSummary: { hostIds: resources.hostIds } });
  });

  it('preserves known IDs and open ledgers when destroy CLI succeeds but independent evidence is malformed', async () => {
    const f = await fixture('destroy'); const query = f.query.getMockImplementation()!;
    f.query.mockImplementation(async (input:any) => input.action === 'DescribeDisks' && input.parameters.InstanceId ? query(input) : {});
    await f.worker.process(f.job.id);
    expect(f.provisioner.destroy).toHaveBeenCalledTimes(1);
    expect(await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } })).toMatchObject({ status: 'destroy_failed', resourceSummary: { hostIds: resources.hostIds, executionContext: binding } });
    expect((await f.prisma.billingLedgerResource.findMany()).every((row: any) => !row.releasedAt)).toBe(true);
  });

  it('continues range network destruction after the recorded host and system disk were released by the cloud', async () => {
    const f = await fixture('destroy');
    const summary = { ...resources, executionContext: binding, diskInventoryHostIds: { entry: 'i-owned' },
      securityGroupIds: { entry: 'sg-owned' }, networkAclIds: { zone: 'nacl-owned' },
      snatEntryIds: { zone: 'stb-owned:snat-owned' }, dnatEntryIds: { entry: 'ftb-owned:fwd-owned' } };
    await f.prisma.rangeInstance.update({ where: { id: f.instance.id }, data: { resourceSummary: summary as any } }); f.provisioner.inspectResources.mockResolvedValue(summary);
    const collections: Record<string, [string, string]> = { DescribeInstances: ['Instances', 'Instance'], DescribeDisks: ['Disks', 'Disk'], DescribeEipAddresses: ['EipAddresses', 'EipAddress'],
      DescribeSecurityGroups: ['SecurityGroups', 'SecurityGroup'], DescribeNetworkAcls: ['NetworkAcls', 'NetworkAcl'], DescribeSnatTableEntries: ['SnatTableEntries', 'SnatTableEntry'], DescribeForwardTableEntries: ['ForwardTableEntries', 'ForwardTableEntry'] };
    f.query.mockImplementation(async (input: any) => {
      const [collection, item] = collections[input.action];
      return { RequestId: 'receipt', TotalCount: 0, PageNumber: 1, PageSize: 100, [collection]: { [item]: [] } };
    });
    await f.worker.process(f.job.id);
    expect(f.provisioner.create).not.toHaveBeenCalled(); expect(f.provisioner.destroy).toHaveBeenCalledTimes(1);
    expect(await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } })).toMatchObject({ status: 'destroyed' });
    expect(f.query.mock.calls.map(([input]: any[]) => input.action)).toEqual(expect.arrayContaining(['DescribeSecurityGroups', 'DescribeNetworkAcls', 'DescribeSnatTableEntries', 'DescribeForwardTableEntries']));
    expect((await f.prisma.billingLedgerResource.findMany()).every((row: any) => row.releasedAt)).toBe(true);
    expect((await f.prisma.provisionJobStepLog.findMany({ where: { jobId: f.job.id } })).some((log: any) => log.stepName === 'range_resource_inventory' && log.message?.includes('i-owned'))).toBe(true);
  });

  it('keeps the resource inventory if releasing billing fails after verified cloud deletion', async () => {
    const f = await fixture('destroy');
    const orig = f.prisma.billingLedgerResource.update.bind(f.prisma.billingLedgerResource);
    jest.spyOn(f.prisma.billingLedgerResource, 'update').mockImplementation((async (args: any) => { if (args?.data?.releasedAt) throw new Error('Injected release failure'); return orig(args); }) as any);
    await f.worker.process(f.job.id);
    expect(await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } })).toMatchObject({ status: 'destroy_failed', resourceSummary: { hostIds: resources.hostIds } });
    expect((await f.prisma.provisionJobStepLog.findMany({ where: { jobId: f.job.id } })).some((log: any) => log.stepName === FAILED_CREATE_CLEANUP_PROOF_STEP)).toBe(false);
  });

  it.each([true,false])('retains partial-create inventory and bills until independent deletion is proven: malformed=%s', async malformed => {
    const f = await fixture();
    f.provisioner.create.mockImplementationOnce(async input => { await input.onApplyStart!(); throw new Error('Injected apply interruption after partial allocation'); });
    if (malformed) f.query.mockResolvedValue({ Code: 'Forbidden', RequestId: 'denied' });
    await f.worker.process(f.job.id);
    expect(f.provisioner.inspectResources).toHaveBeenCalledWith(expect.objectContaining({ requirePersistedState: true }));
    const current: any = await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } });
    expect(current?.status).toBe(malformed ? 'destroy_failed' : 'create_failed');
    if (malformed) expect(current?.resourceSummary).toMatchObject({ hostIds: resources.hostIds, creationAttempted: true, executionContext: binding });
    else {
      expect(current?.resourceSummary?.hostIds ?? null).toBeNull();
      expect(current?.resourceSummary?.creationAttempted).toBe(false);
      expect(current?.resourceSummary?.executionContext).toMatchObject(binding);
    }
    expect((await f.prisma.billingLedgerResource.findMany()).every((row: any) => Boolean(row.releasedAt) === !malformed)).toBe(true);
    expect((await f.prisma.provisionJobStepLog.findMany({ where: { jobId: f.job.id } })).some((log: any) => log.stepName === FAILED_CREATE_CLEANUP_PROOF_STEP)).toBe(!malformed);
  });

  it('records inherited full-image data disks as disk charges in addition to the system disk', async () => {
    const f = await fixture(); const base = f.query.getMockImplementation()!;
    f.query.mockImplementation(async (input:any) => {
      const body:any = await base(input);
      if (input.action === 'DescribeDisks' && input.parameters.InstanceId) {
        body.Disks.Disk.push({DiskId:'d-image-data',InstanceId:'i-owned',Type:'data',DeleteWithInstance:true,
          Tags:{Tag:Object.entries({CreatedBy:'cyber-range-platform',RangeInstanceId:f.instance.id,PlatformScope:'user',PlatformUserId:'alice',
            CloudAccountUid:account.accountUid,CloudAccountContextId:account.cloudAccountContextId,PlatformResourceType:'ecs'}).map(([TagKey,TagValue])=>({TagKey,TagValue}))}});
        body.TotalCount++;
      }
      return body;
    });
    await f.worker.process(f.job.id);
    expect(await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } })).toMatchObject({status:'running',resourceSummary:{dataDiskIds:{'entry:d-image-data':'d-image-data'}}});
    expect(await f.prisma.billingLedgerResource.findMany()).toEqual(expect.arrayContaining([expect.objectContaining({cloudResourceId:'d-image-data',cloudResourceType:'disk',ownerUserId:'alice',releasedAt:null})]));
  });

  it('rejects queued DNS/bootstrap changes before an OpenTofu update can replace a running host', async () => {
    const f = await fixture('destroy');
    const host = { id: 'entry', kind: 'ecs', initScript: '', nics: [{id: 'nic', privateIp: '10.0.1.10'}], dns: {servers: ['10.0.1.1'], nicIds: ['nic']} };
    const instance = await f.prisma.rangeInstance.update({ where: { id: f.instance.id }, data: { status: 'running', runtimeTopologyGraph: {nodes: [host]} } });
    const claimed = await f.adminTx.claimProvisionJob(f.job.id,new Date());
    const snapshot = { draftRevision:1, templateModulePath:'fixture/range', topologyGraph:{nodes:[{...host,dns:{servers:['10.0.1.2'],nicIds:['nic']}}],edges:[]},
      topologySpec:{vpcCidr:'10.0.0.0/16',networkZones:[],hosts:[],publicEntry:{}}, scenarioTemplateSpec:{metadata:{},topology:{},networkZones:[],hosts:[]},
      compiledProvisionSpec:{topology:{},networkZones:[],hosts:[]}, compiledSpec:{resources:[],topology:{}} };
    await expect((f.worker as any).processRangeInstanceUpdateJob({ instance, job:{...claimed,topologySnapshot:snapshot}, runtimeConfig:account,accountContext:account,reportStep:async()=>{},onApplyStart:()=>{} })).rejects.toThrow('不能');
    expect(f.provisioner.create).not.toHaveBeenCalled();
    expect(f.provisioner.destroy).not.toHaveBeenCalled();
  });

  it('keeps the original range running and records a pre-apply state recovery error without invoking cleanup', async () => {
    const f = await fixture('destroy');
    await f.prisma.provisionJob.update({ where: { id: f.job.id }, data: { status: 'failed', finishedAt: new Date() } });
    const before: any = await f.prisma.rangeInstance.update({ where: { id: f.instance.id }, data: { status: 'running', expiresAt: new Date(Date.now() + 60 * 60_000) } });
    const snapshot: any = { operation: 'update', draftRevision: 1, templateModulePath: 'fixture/range', topologyGraph: before.runtimeTopologyGraph,
      topologySpec: { vpcCidr: '10.0.0.0/16', networkZones: [], hosts: [], publicEntry: {} }, scenarioTemplateSpec: { metadata: {}, topology: {}, networkZones: [], hosts: [] },
      compiledProvisionSpec: { topology: {}, networkZones: [], hosts: [] }, compiledSpec: { topology: {}, resources: [] } };
    snapshot.changeApproval = buildRangeChangeApproval(before, snapshot);
    const update = await f.prisma.provisionJob.create({ data: { rangeInstanceId: before.id, jobType: 'update', triggeredBy: 'alice', topologySnapshot: snapshot } });
    await f.prisma.rangeInstance.update({ where: { id: before.id }, data: { lastJobId: update.id } });
    f.provisioner.create.mockRejectedValueOnce(new Error('Original host state is missing; recovery is required without recreating the range'));
    await f.worker.process(update.id);
    expect(await f.prisma.rangeInstance.findUnique({ where: { id: before.id } })).toMatchObject({ status: 'running', resourceSummary: { hostIds: resources.hostIds }, errorSummary: expect.stringContaining('Original host state is missing') });
    expect(await f.prisma.provisionJob.findUnique({ where: { id: update.id } })).toMatchObject({ status: 'failed' });
    expect(f.provisioner.destroy).not.toHaveBeenCalled();
  });

  it('checks external disk deletion safety before an update can remove a topology node', async () => {
    const f = await fixture('destroy'); const base = f.query.getMockImplementation()!;
    f.query.mockImplementation(async (input:any) => {
      const body:any = await base(input);
      if (input.action === 'DescribeDisks' && input.parameters.InstanceId) { body.Disks.Disk.push({DiskId:'d-external',InstanceId:'i-owned',Type:'data',DeleteWithInstance:true}); body.TotalCount++; }
      return body;
    });
    const claimed = await f.adminTx.claimProvisionJob(f.job.id,new Date());
    const snapshot = { draftRevision:1,templateModulePath:'fixture/range',topologyGraph:{nodes:[],edges:[]},
      topologySpec:{vpcCidr:'10.0.0.0/16',networkZones:[],hosts:[],publicEntry:{}}, scenarioTemplateSpec:{metadata:{},topology:{},networkZones:[],hosts:[]},
      compiledProvisionSpec:{topology:{},networkZones:[],hosts:[]}, compiledSpec:{resources:[],topology:{}} };
    const approved = { ...snapshot, changeApproval: buildRangeChangeApproval((await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } }))! as any, snapshot) };
    await expect((f.worker as any).processRangeInstanceUpdateJob({ instance:f.instance,job:{...claimed,topologySnapshot:approved},
      runtimeConfig:account,accountContext:account,reportStep:async()=>{},onApplyStart:()=>{} })).rejects.toThrow('unverified');
    expect(f.provisioner.create).not.toHaveBeenCalled();
    expect(await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } })).toMatchObject({resourceSummary:{unverifiedDiskIds:{'entry:d-external':'d-external'}}});
    expect((await f.prisma.billingLedgerResource.findMany()).some((row: any)=>row.cloudResourceId==='d-external')).toBe(false);
  });

  it.each([true,false])('verifies removed host disks before closing their billing after update: retained=%s', async retained => {
    const f = await fixture('destroy'); const base = f.query.getMockImplementation()!;
    f.query.mockImplementation(async (input:any) => {
      const body:any = await base(input);
      if (input.action === 'DescribeDisks' && input.parameters.InstanceId) {
        body.Disks.Disk.push({DiskId:'d-data',InstanceId:'i-owned',Type:'data',DeleteWithInstance:false,
          Tags:{Tag:Object.entries({CreatedBy:'cyber-range-platform',RangeInstanceId:f.instance.id,PlatformScope:'user',PlatformUserId:'alice',
            CloudAccountUid:account.accountUid,CloudAccountContextId:account.cloudAccountContextId}).map(([TagKey,TagValue])=>({TagKey,TagValue}))}}); body.TotalCount++;
      } else if (retained && input.action === 'DescribeDisks' && JSON.parse(input.parameters.DiskIds).includes('d-data')) {
        body.Disks.Disk = [{DiskId:'d-data'}]; body.TotalCount = 1;
      }
      return body;
    });
    f.provisioner.create.mockImplementation(async () => { await f.provisioner.destroy({} as any); return {...output,resourceSummary:{mode:'opentofu',hostIds:{},systemDiskIds:{},eipAllocationIds:resources.eipAllocationIds}}; });
    const claimed=await f.adminTx.claimProvisionJob(f.job.id,new Date());
    const snapshot={draftRevision:1,templateModulePath:'fixture/range',topologyGraph:{nodes:[],edges:[]},
      topologySpec:{vpcCidr:'10.0.0.0/16',networkZones:[],hosts:[],publicEntry:{}},scenarioTemplateSpec:{metadata:{},topology:{},networkZones:[],hosts:[]},
      compiledProvisionSpec:{topology:{},networkZones:[],hosts:[]},compiledSpec:{resources:[],topology:{}}};
    jest.spyOn(AdminTransactionsService.prototype,'completeRangeInstanceDraftApply').mockImplementation(async (id, patch) => f.prisma.rangeInstance.update({ where: { id }, data: { resourceSummary: patch.resourceSummary as any } }) as any);
    const approved = { ...snapshot, changeApproval: buildRangeChangeApproval((await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } }))! as any, snapshot) };
    const operation = (f.worker as any).processRangeInstanceUpdateJob({instance:f.instance,job:{...claimed,topologySnapshot:approved},
      runtimeConfig:account,accountContext:account,reportStep:async()=>{},onApplyStart:()=>{}});
    if (retained) {
      await expect(operation).rejects.toThrow('Replaced range resources remain');
      expect(await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } })).toMatchObject({resourceSummary:{hostIds:{},retiredResources:{hostIds:{'i-owned':'i-owned'},systemDiskIds:{'d-owned':'d-owned'},dataDiskIds:{'d-data':'d-data'}}}});
    } else {
      await expect(operation).resolves.toBeUndefined();
      expect(await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } })).toMatchObject({resourceSummary:{hostIds:{},retiredResources:null}});
    }
    const ledger=await f.prisma.billingLedgerResource.findMany();
    expect(ledger.filter((row: any)=>['i-owned','d-owned','d-data'].includes(row.cloudResourceId)).every((row: any)=>Boolean(row.releasedAt)!==retained)).toBe(true);
    expect(ledger.find((row: any)=>row.cloudResourceId==='eip-owned')?.releasedAt).toBeNull();
  });

  it('requires persisted state when durable intent survives complete workspace loss and never silently creates again', async () => {
    const f = await fixture();
    await f.prisma.rangeInstance.update({ where: { id: f.instance.id }, data: { resourceSummary: { mode: 'opentofu', executionContext: binding, creationAttempted: true } as any } });
    f.provisioner.create.mockImplementation(async input => { expect(input.requirePersistedState).toBe(true); throw new Error('Persisted state is missing'); });
    f.provisioner.inspectResources.mockRejectedValue(new Error('Persisted state is missing'));
    await f.worker.process(f.job.id); await f.worker.process(f.job.id);
    expect(f.provisioner.create).toHaveBeenCalledTimes(1); expect(f.provisioner.destroy).not.toHaveBeenCalled();
    expect(await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } })).toMatchObject({ status: 'destroy_failed', resourceSummary: { creationAttempted: true, executionContext: binding } });
  });

  it('captures partial update resources after apply cancellation without recreating or destroying the environment', async () => {
    const f = await fixture('destroy'), controller = new AbortController();
    const instance: any = await f.prisma.rangeInstance.update({ where: { id: f.instance.id }, data: {status:'running',expiresAt:new Date(Date.now()+900000),resourceSummary:{...(f.instance.resourceSummary as any)!,dataDiskIds:{}}} });
    await f.prisma.provisionJob.update({ where: { id: f.job.id }, data: {status:'cancelled'} });
    const snapshot = {draftRevision:1,templateModulePath:'fixture/range',topologyGraph:{nodes:[...(instance.runtimeTopologyGraph!.nodes as any[]),{id:'added',kind:'ecs',privateIp:'10.0.1.20'}],edges:[]},
      topologySpec:{vpcCidr:'10.0.0.0/16',networkZones:[],hosts:[],publicEntry:{}},scenarioTemplateSpec:{metadata:{},topology:{},networkZones:[],hosts:[]},
      compiledProvisionSpec:{topology:{},networkZones:[],hosts:[]},compiledSpec:{resources:[],topology:{}}};
    const update = await f.prisma.provisionJob.create({ data: {rangeInstanceId:instance.id,jobType:'update',triggeredBy:'alice',topologySnapshot:{...snapshot,changeApproval:buildRangeChangeApproval(instance,snapshot)} as any} });
    await f.prisma.rangeInstance.update({ where: { id: instance.id }, data: {lastJobId:update.id} });
    const claimed = await f.adminTx.claimProvisionJob(update.id,new Date());
    f.provisioner.inspectResources.mockResolvedValue({...resources,hostIds:{entry:'i-owned',added:'i-added'},systemDiskIds:{entry:'d-owned',added:'d-added'}});
    const query = f.query.getMockImplementation()!;
    f.query.mockImplementation(async (input:any) => input.action==='DescribeDisks' && input.parameters.InstanceId==='i-added' ? {RequestId:'added-disk',TotalCount:1,PageNumber:1,PageSize:100,Disks:{Disk:[{DiskId:'d-added',InstanceId:'i-added',Type:'system',DeleteWithInstance:true}]}} : query(input));
    f.provisioner.create.mockImplementation(async input => {await input.onApplyStart!(); controller.abort(new Error('Controlled apply cancellation')); input.signal!.throwIfAborted(); return output;});
    await (f.worker as any).processClaimedJob(claimed,undefined,controller.signal);
    expect(f.provisioner.create).toHaveBeenCalledTimes(1); expect(f.provisioner.destroy).not.toHaveBeenCalled();
    expect(await f.prisma.provisionJob.findUnique({ where: { id: update.id } })).toMatchObject({status:'failed',errorSummary:'Controlled apply cancellation'});
    expect(await f.prisma.rangeInstance.findUnique({ where: { id: instance.id } })).toMatchObject({status:'destroy_failed',resourceSummary:{hostIds:{entry:'i-owned',added:'i-added'},systemDiskIds:{entry:'d-owned',added:'d-added'}}});
    const ledger=await f.prisma.billingLedgerResource.findMany({ where: { rangeInstanceId: instance.id } });
    expect(ledger).toEqual(expect.arrayContaining([expect.objectContaining({cloudResourceId:'i-added',releasedAt:null}),expect.objectContaining({cloudResourceId:'d-added',releasedAt:null})]));
  });

  it('recovers inventory and fees after an interrupted update is requeued without submitting a second apply', async () => {
    const f = await fixture('destroy');
    const instance: any = await f.prisma.rangeInstance.update({ where: { id: f.instance.id }, data: {status:'running',expiresAt:new Date(Date.now()+900000),resourceSummary:{...(f.instance.resourceSummary as any)!,dataDiskIds:{}}} });
    await f.prisma.provisionJob.update({ where: { id: f.job.id }, data: {status:'cancelled'} });
    const snapshot = {draftRevision:1,templateModulePath:'fixture/range',topologyGraph:{nodes:[...(instance.runtimeTopologyGraph!.nodes as any[]),{id:'added',kind:'ecs',privateIp:'10.0.1.20'}],edges:[]},
      topologySpec:{vpcCidr:'10.0.0.0/16',networkZones:[],hosts:[],publicEntry:{}},scenarioTemplateSpec:{metadata:{},topology:{},networkZones:[],hosts:[]},
      compiledProvisionSpec:{topology:{},networkZones:[],hosts:[]},compiledSpec:{resources:[],topology:{}}};
    const update = await f.prisma.provisionJob.create({ data: {rangeInstanceId:instance.id,jobType:'update',triggeredBy:'alice',retryCount:1,topologySnapshot:{...snapshot,changeApproval:buildRangeChangeApproval(instance,snapshot)} as any} });
    await f.prisma.rangeInstance.update({ where: { id: instance.id }, data: {lastJobId:update.id} });
    await f.prisma.provisionJobStepLog.create({ data: {jobId:update.id,stepName:'tofu_apply',status:'running',startedAt:new Date(Date.now()-60_000),finishedAt:null,message:null,stdoutExcerpt:null,stderrExcerpt:null} });
    f.provisioner.inspectResources.mockResolvedValue({...resources,hostIds:{entry:'i-owned',added:'i-added'},systemDiskIds:{entry:'d-owned',added:'d-added'}});
    const query = f.query.getMockImplementation()!;
    f.query.mockImplementation(async (input:any) => input.action==='DescribeDisks' && input.parameters.InstanceId==='i-added' ? {RequestId:'added-disk',TotalCount:1,PageNumber:1,PageSize:100,Disks:{Disk:[{DiskId:'d-added',InstanceId:'i-added',Type:'system',DeleteWithInstance:true}]}} : query(input));
    f.provisioner.create.mockRejectedValue(new Error('Persisted pending state requires recovery'));
    await f.worker.process(update.id);
    expect(f.provisioner.create).not.toHaveBeenCalled(); expect(f.provisioner.destroy).not.toHaveBeenCalled();
    expect(await f.prisma.rangeInstance.findUnique({ where: { id: instance.id } })).toMatchObject({status:'destroy_failed',resourceSummary:{hostIds:{entry:'i-owned',added:'i-added'}}});
    expect(await f.prisma.billingLedgerResource.findMany({ where: { rangeInstanceId: instance.id } })).toEqual(expect.arrayContaining([
      expect.objectContaining({cloudResourceId:'i-added',sourceProvisionJobId:update.id,releasedAt:null}),
      expect.objectContaining({cloudResourceId:'d-added',sourceProvisionJobId:update.id,releasedAt:null})]));
  });

  it('soft-aborts the running CLI after claim loss and never lets the stale worker clean or overwrite the newer claim', async () => {
    jest.useFakeTimers();
    try {
      const f = await fixture(); let started!: () => void; const start = new Promise<void>(resolve => { started = resolve; });
      f.provisioner.create.mockImplementation(async input => { await input.onApplyStart!(); started(); return await new Promise((_,reject) => input.signal!.addEventListener('abort', () => reject(input.signal!.reason), { once: true })); });
      const running = f.worker.process(f.job.id); await start;
      await f.prisma.provisionJob.update({ where: { id: f.job.id }, data: { status: 'cancelled' } });
      await f.prisma.rangeInstance.update({ where: { id: f.instance.id }, data: { lastJobId: 'newer-claim' } });
      await jest.advanceTimersByTimeAsync(30_001); await running;
      expect(f.provisioner.destroy).not.toHaveBeenCalled();
      expect(await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } })).toMatchObject({ lastJobId: 'newer-claim', resourceSummary: { creationAttempted: true } });
    } finally { jest.useRealTimers(); }
  });

  it('refuses a new apply after expiry without dropping the account binding', async () => {
    const f = await fixture();
    await f.prisma.rangeInstance.update({ where: { id: f.instance.id }, data: { expiresAt: new Date(Date.now()-1000) } });
    f.provisioner.inspectResources.mockResolvedValue(null);
    let mutated = false;
    f.provisioner.create.mockImplementation(async input => { await input.onApplyStart!(); mutated = true; return output; });
    await f.worker.process(f.job.id);
    expect(mutated).toBe(false); expect((await f.prisma.provisionJob.findUnique({ where: { id: f.job.id } }))?.status).toBe('failed');
  });
});
});

describe('range-resource-creation-receipts', () => {
const address = 'module.range.alicloud_instance.hosts["new"]';

const event = { address, resourceType: 'alicloud_instance', action: 'create' as const, resourceId: 'i-new' };

const created = { address, providerResourceType:'alicloud_instance',type:'ecs' as const,id:'i-new',logicalKey:'new' };

const plan = { resource_changes: [{ address, type:'alicloud_instance',mode:'managed',change:{actions:['create']} }] };

const gate = () => { let resolve!:()=>void; const promise = new Promise<void>(done=>{resolve=done;}); return {promise,resolve}; };

it('does not turn state observations into birth evidence without a creation completion event', async()=>{
  const sink=jest.fn();const observer=createRangeResourceReceiptObserver({plan,priorState:{lineage:'old',serial:1,instances:[{address,type:'alicloud_instance',tainted:false,attributes:{id:'i-old'}}]},provider:'alibaba_cloud',onCreated:sink});
  await observer.drain();expect(sink).not.toHaveBeenCalled();
});

it('forwards only the approved completion identity and drops unrelated diagnostics and secrets', async()=>{
  const sink=jest.fn(async()=>undefined);const observer=createRangeResourceReceiptObserver({plan,priorState:null,provider:'alibaba_cloud',onCreated:sink});
  observer.onResourceApplied({...event,stdout:'private-state',password:'never-expose-this'} as any);await observer.drain();
  expect(sink).toHaveBeenCalledWith(created);expect(JSON.stringify(sink.mock.calls)).not.toContain('private-state');expect(JSON.stringify(sink.mock.calls)).not.toContain('never-expose');
});

it.each([
  {...event,action:'update'}, {...event,action:'delete'}, {...event,address:'module.foreign.alicloud_instance.hosts["new"]'},
  {...event,resourceType:'tencentcloud_instance'}, {...event,resourceId:'raw-state-or-password!'},
])('ignores a non-birth, foreign or malformed callback %j', async value=>{
  const sink=jest.fn();const observer=createRangeResourceReceiptObserver({plan,priorState:null,provider:'alibaba_cloud',onCreated:sink});
  observer.onResourceApplied(value as any);await observer.drain();expect(sink).not.toHaveBeenCalled();
});

it('does not treat malformed plan action text as an approved create action', async()=>{
  const sink=jest.fn();const observer=createRangeResourceReceiptObserver({plan:{resource_changes:[{address,type:'alicloud_instance',mode:'managed',change:{actions:'create'}}]},priorState:null,provider:'alibaba_cloud',onCreated:sink});
  observer.onResourceApplied(event);await observer.drain();expect(sink).not.toHaveBeenCalled();
});

it('does not grant birth to a physical ID already in before-state or to a rule-set parent ID', async()=>{
  const sink=jest.fn();const observer=createRangeResourceReceiptObserver({plan,priorState:{lineage:'old',serial:1,instances:[{address:'module.range.alicloud_instance.hosts["old"]',type:'alicloud_instance',tainted:false,attributes:{id:'i-new'}}]},provider:'alibaba_cloud',onCreated:sink});
  observer.onResourceApplied(event);await observer.drain();expect(sink).not.toHaveBeenCalled();
  const rule='module.range.tencentcloud_security_group_rule_set.nics["old-0"]';
  const relation=createRangeResourceReceiptObserver({plan:{resource_changes:[{address:rule,type:'tencentcloud_security_group_rule_set',mode:'managed',change:{actions:['create']}}]},priorState:null,provider:'tencent_cloud',onCreated:sink});
  relation.onResourceApplied({address:rule,resourceType:'tencentcloud_security_group_rule_set',resourceId:'sg-parent',action:'create'});await relation.drain();expect(sink).not.toHaveBeenCalled();
});

it('deduplicates repeated completions but rejects conflicting physical IDs', async()=>{
  const sink=jest.fn(async()=>undefined);const observer=createRangeResourceReceiptObserver({plan,priorState:null,provider:'alibaba_cloud',onCreated:sink});
  observer.onResourceApplied(event);observer.onResourceApplied(event);await observer.drain();expect(sink).toHaveBeenCalledTimes(1);
  observer.onResourceApplied({...event,resourceId:'i-conflicting'});await expect(observer.drain()).rejects.toBeInstanceOf(RangeCreationReceiptPersistenceError);expect(sink).toHaveBeenCalledTimes(1);
});

it('drains asynchronous writes and reports database failure without exposing its private error', async()=>{
  const pause=gate();const sink=jest.fn(async()=>{await pause.promise;throw new Error('secret-database-diagnostic');});
  const observer=createRangeResourceReceiptObserver({plan,priorState:null,provider:'alibaba_cloud',onCreated:sink});observer.onResourceApplied(event);
  let done=false;const drained=observer.drain().catch(error=>{done=true;return error;});await Promise.resolve();expect(done).toBe(false);pause.resolve();
  const error=await drained;expect(error).toBeInstanceOf(RangeCreationReceiptPersistenceError);expect(error.message).not.toContain('secret-database');
});

it.each([
  ['alicloud_snat_entry','snat_entry','stb-owned:snat-new'],
  ['alicloud_forward_entry','dnat_entry','ftb-owned:fwd-new'],
])('preserves the exact Alibaba NAT compound identity for %s creation', async (providerResourceType,type,id)=>{
  const address=`module.range.${providerResourceType}.entries["new-rule"]`;
  const sink=jest.fn(async()=>undefined);
  const observer=createRangeResourceReceiptObserver({plan:{resource_changes:[{address,type:providerResourceType,mode:'managed',change:{actions:['create']}}]},priorState:null,provider:'alibaba_cloud',onCreated:sink});
  observer.onResourceApplied({address,resourceType:providerResourceType,action:'create',resourceId:id});await observer.drain();
  expect(sink).toHaveBeenCalledWith({address,providerResourceType,type,id,logicalKey:'new-rule'});
});

it.each([
  ['alicloud_snat_entry','snat_entry','snat-new'],
  ['alicloud_snat_entry','snat_entry','stb-owned:fwd-new'],
  ['alicloud_forward_entry','dnat_entry','fwd-new'],
  ['alicloud_forward_entry','dnat_entry','ftb-owned:snat-new'],
])('rejects an incomplete or mismatched Alibaba NAT compound identity: %s %s %s', (providerResourceType,type,id)=>{
  expect(validRangeResourceCreatedEvent({address:`module.range.${providerResourceType}.entries["new-rule"]`,providerResourceType,type,id} as any,'alibaba_cloud')).toBe(false);
});

it.each([false,true])('drains receipts before a successful or failed provider apply returns (provider failure=%s)', async fails=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'range-receipt-'));const pause=gate();const sink=jest.fn(async()=>pause.promise);
  const original=JSON.stringify({version:1,addresses:[address]});await fs.writeFile(path.join(root,'.range-apply-started'),original);
  const runner={apply:jest.fn(async(options:any)=>{options.onResourceApplied(event);if(fails)throw new Error('provider partial apply failed');return {stdout:'',stderr:''};})};
  const provisioner=new OpenTofuRangeProvisioner({runner:runner as any,env:{}}) as any;
  let returned=false;const result=provisioner.applyWithCreationReceipts({runtimeConfig:{provider:'alibaba_cloud'},onResourceCreated:sink},{workspaceDir:root,runnerEnv:{}},'saved-plan',plan,null)
    .then(()=>{returned=true;return null;},(error:any)=>{returned=true;return error;});
  try {await new Promise(resolve=>setTimeout(resolve,10));expect(returned).toBe(false);pause.resolve();const error=await result;expect(Boolean(error)).toBe(fails);expect(sink).toHaveBeenCalledWith(created);expect(await fs.readFile(path.join(root,'.range-apply-started'),'utf8')).toBe(original);}
  finally {pause.resolve();await fs.rm(root,{recursive:true,force:true});}
});

it('keeps the original apply marker and propagates receipt persistence failure even after provider success', async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'range-receipt-failed-'));await fs.writeFile(path.join(root,'.range-apply-started'),'original');
  const runner={apply:jest.fn(async(options:any)=>{options.onResourceApplied(event);return {stdout:'',stderr:''};})};
  const provisioner=new OpenTofuRangeProvisioner({runner:runner as any,env:{}}) as any;
  try {await expect(provisioner.applyWithCreationReceipts({runtimeConfig:{provider:'alibaba_cloud'},onResourceCreated:async()=>{throw new Error('private-db');}},{workspaceDir:root,runnerEnv:{}},'plan',plan,null)).rejects.toBeInstanceOf(RangeCreationReceiptPersistenceError);expect(await fs.readFile(path.join(root,'.range-apply-started'),'utf8')).toBe('original');expect(runner.apply).toHaveBeenCalledTimes(1);}
  finally {await fs.rm(root,{recursive:true,force:true});}
});

function workerFixture() {
  const context={provider:'alibaba_cloud' as const,accountUid:'12345',cloudAccountContextId:'ctx-a',defaultRegion:'cn-hangzhou',defaultZoneId:'cn-hangzhou-h',accessKeyId:'never-expose-key',accessKeySecret:'never-expose-secret'};
  const instance:any={id:'range-a',cloudWorkspaceId:'ws-a',instanceMode:'range',cloudProvider:'alibaba_cloud',ownerUserId:'alice',resourceSummary:{mode:'opentofu',executionContext:{provider:'alibaba_cloud',cloudAccountUid:context.accountUid,cloudAccountContextId:context.cloudAccountContextId,regionId:context.defaultRegion,zoneId:context.defaultZoneId}}};
  const job:any={id:'job-a',rangeInstanceId:instance.id,cloudWorkspaceId:'ws-a',jobType:'update',startedAt:new Date()};
  const prisma={rangeInstance:{findUnique:jest.fn(async()=>instance)},provisionJobStepLog:{create:jest.fn(async(_input:any)=>({id:'step-a'}))}};
  const heartbeat=jest.spyOn(AdminTransactionsService.prototype,'heartbeatRangeProvisionJob').mockResolvedValue(true);
  const worker=new ProvisioningWorkerService(prisma as any,{mode:'opentofu'} as any,{} as any,{} as any,{} as any,{} as any) as any;
  return {context,instance,job,prisma,heartbeat,worker};
}

it('writes only immutable exact birth facts bound to the original job, workspace and frozen account', async()=>{
  const f=workerFixture();await f.worker.persistRangeCreationReceipt(f.job,f.instance,f.context,created);
  const request=f.prisma.provisionJobStepLog.create.mock.calls[0][0].data as any;
  expect(request).toMatchObject({jobId:'job-a',cloudWorkspaceId:'ws-a',stepName:'range_resource_creation_receipt',status:'succeeded',stdoutExcerpt:null,stderrExcerpt:null});
  expect(JSON.parse(request.message)).toEqual({version:1,cloudProvider:'alibaba_cloud',cloudWorkspaceId:'ws-a',rangeInstanceId:'range-a',sourceJobId:'job-a',ownerUserId:'alice',executionContext:f.instance.resourceSummary.executionContext,resources:[created]});
  expect(request.message).not.toContain('never-expose');
});

it.each(['claim','account','workspace','provider','destroy-retry'])('does not append a birth receipt after %s changes', async mismatch=>{
  const f=workerFixture();
  if(mismatch==='claim')f.heartbeat.mockResolvedValue(false);
  if(mismatch==='account')f.instance.resourceSummary.executionContext.cloudAccountUid='foreign';
  if(mismatch==='workspace')f.instance.cloudWorkspaceId='ws-b';
  if(mismatch==='provider')f.instance.cloudProvider='tencent_cloud';
  if(mismatch==='destroy-retry'){f.job.jobType='retry';f.job.topologySnapshot={operation:'destroy'};}
  await expect(f.worker.persistRangeCreationReceipt(f.job,f.instance,f.context,created)).rejects.toThrow();expect(f.prisma.provisionJobStepLog.create).not.toHaveBeenCalled();
});
});
