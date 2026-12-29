import type { RangeInstanceRecord } from '../src/admin/admin-record.types';
import { SingleInstanceBatchExecutionService } from '../src/admin/single-instance-batch-execution.service';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import type { RangeProvisioner } from '../src/provisioning/provisioning.types';
import { withEcsResponseContract } from './support/ecs-response-contract';
import { useFastSingleInstanceVerification } from './support/fast-single-instance-verification';
import { createPrismaStub } from './support/prisma-stub';

const frozenSingleAccount = {
  cloudAccountUid: 'worker-test-account',
  cloudAccountContextId: 'worker-test-context',
  regionId: 'cn-hangzhou',
  zoneId: 'cn-hangzhou-h',
};

function createSystemConfigStub(overrides: Record<string, unknown> = {}) {
  const ctx = {
    provider: 'alibaba_cloud',
    cloudAccountContextId: frozenSingleAccount.cloudAccountContextId,
    accountUid: frozenSingleAccount.cloudAccountUid,
    accountUidResolved: true,
    defaultRegion: frozenSingleAccount.regionId,
    defaultZoneId: frozenSingleAccount.zoneId,
    accessKeyId: 'test-ak',
    accessKeySecret: 'test-sk',
    ...overrides,
  };
  return {
    getAccountContext: jest.fn().mockResolvedValue(ctx),
    getAccountContextById: jest.fn().mockResolvedValue(ctx),
    getExecutionAccountContext: jest.fn().mockResolvedValue(ctx),
    getInstanceTypeAvailabilityInContext: jest.fn().mockResolvedValue({ exactAvailable: true, matches: [{ instanceTypeId: 'ecs.e-c1m1.large' }], warning: null }),
    getSnapshot: jest.fn().mockResolvedValue(ctx),
  };
}

function makeFrozenUpdateSnapshot(draftRevision = 1) {
  return {
    source: 'instance_draft',
    draftRevision,
    topologyGraph: { schemaVersion: '2.0.0', nodes: [{ id: 'router-main', kind: 'router', label: 'Frozen VPC' }, { id: 'switch-dmz', kind: 'switch', label: 'Frozen DMZ' }, { id: 'ecs-entry', kind: 'ecs', label: 'Frozen entry' }], edges: [] },
    topologySpec: { vpcCidr: '10.88.0.0/16', networkZones: [{ key: 'dmz', name: 'Frozen DMZ', purpose: 'public-entry', cidr: '10.88.10.0/24' }], hosts: [{ key: 'ecs-entry', name: 'Frozen entry', zoneKey: 'dmz', role: 'entry', privateIp: '10.88.10.10' }], publicEntry: { hostKey: 'ecs-entry', protocols: [{ protocol: 'ssh', port: 22 }] } },
    scenarioTemplateSpec: { metadata: { name: 'Frozen update', slug: 'frozen-update', version: 'v1', cloudProvider: 'alibaba_cloud', iacType: 'opentofu' }, topology: { vpcCidr: '10.88.0.0/16', entryHostKey: 'ecs-entry' }, networkZones: [{ key: 'dmz', name: 'Frozen DMZ', purpose: 'public-entry', cidr: '10.88.10.0/24' }], hosts: [{ key: 'ecs-entry', name: 'Frozen entry', zoneKey: 'dmz', role: 'entry', primaryPrivateIp: '10.88.10.10' }] },
    compiledProvisionSpec: { topology: { vpcCidr: '10.88.0.0/16', entryHostKey: 'ecs-entry' }, networkZones: [{ key: 'dmz', name: 'Frozen DMZ', purpose: 'public-entry', cidr: '10.88.10.0/24' }], hosts: [{ key: 'ecs-entry', name: 'Frozen entry', zoneKey: 'dmz', role: 'entry', primaryPrivateIp: '10.88.10.10' }] },
    templateModulePath: 'infra/opentofu/modules/frozen-range',
  };
}

describe('ProvisioningWorkerService concurrency, recovery, batch & snapshot isolation', () => {
  useFastSingleInstanceVerification();
  afterEach(() => jest.restoreAllMocks());

  it('requeues stale running jobs on restart, keeps active heartbeated jobs alive, and prevents duplicate concurrent claims', async () => {
    jest.useFakeTimers({ now: new Date('2026-07-28T00:00:00.000Z') });
    try {
      const { prisma, adminTx } = createPrismaStub();
      const inst = await prisma.rangeInstance.create({ data: { name: 'interrupted-range', status: 'creating' } });
      const job = await prisma.provisionJob.create({ data: { rangeInstanceId: inst.id, jobType: 'create', triggeredBy: 'admin' } });
      const startedAt = new Date();
      await adminTx.claimProvisionJob(job.id, startedAt);

      const worker = new ProvisioningWorkerService(prisma, { create: jest.fn(), destroy: jest.fn() } as unknown as RangeProvisioner, createSystemConfigStub() as any);
      // Freshly heartbeated job is NOT requeued at +2m
      await adminTx.heartbeatProvisionJob(job.id, startedAt, new Date('2026-07-28T00:02:00.000Z'));
      expect(await worker.recoverInterruptedJobs(new Date('2026-07-28T00:04:00.000Z'))).toBe(0);
      // Stale job (>5m past last heartbeat) IS requeued
      expect(await worker.recoverInterruptedJobs(new Date('2026-07-28T00:10:00.000Z'))).toBe(1);
      expect(await prisma.provisionJob.findUnique({ where: { id: job.id } })).toMatchObject({ status: 'pending', retryCount: 1, startedAt: null, finishedAt: null });

      // Concurrent claims of the same pending job succeed exactly once
      const [c1, c2] = await Promise.all([adminTx.claimProvisionJob(job.id, new Date()), adminTx.claimProvisionJob(job.id, new Date())]);
      expect([c1, c2].filter(Boolean)).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('destroys partially created resources on create failure, marks failed destroy retry as destroy_failed, and retains destroy_failed when cloud residuals persist', async () => {
    const { prisma, adminTx } = createPrismaStub();
    let partialDestroyed = false;
    const destroyMock = jest.fn().mockImplementation(async () => { partialDestroyed = true; });
    const provisioner: RangeProvisioner = {
      mode: 'opentofu',
      inspectResources: jest.fn(async () => ({ mode: 'opentofu' as const, vpcId: 'vpc-partial', hostIds: { entry: 'i-partial' } })),
      create: jest.fn(async (input) => {
        await input.onApplyStart?.();
        throw new Error('tofu apply failed mid-run');
      }),
      destroy: destroyMock,
    };
    const worker = new ProvisioningWorkerService(prisma, provisioner, createSystemConfigStub() as any);
    const rpcSpy = jest.spyOn(worker as any, 'performAliyunRpcRequest').mockImplementation(async (req: any) => {
      if (req.action === 'DescribeInstances') {
        const list = !partialDestroyed && String(req.parameters?.InstanceIds ?? '').includes('i-partial')
          ? [{ InstanceId: 'i-partial', Status: 'Running' }] : [];
        return { RequestId: 'ok', PageNumber: 1, PageSize: 100, TotalCount: list.length, Instances: { Instance: list } };
      }
      if (req.action === 'DescribeVpcs') return { RequestId: 'ok', PageNumber: 1, PageSize: 50, TotalCount: 0, Vpcs: { Vpc: [] } };
      if (req.action === 'DescribeVSwitches') return { RequestId: 'ok', PageNumber: 1, PageSize: 100, TotalCount: 0, VSwitches: { VSwitch: [] } };
      if (req.action === 'DescribeDisks' && !partialDestroyed && req.parameters?.InstanceId === 'i-partial') {
        return { RequestId: 'ok', PageNumber: 1, PageSize: 100, TotalCount: 1, Disks: { Disk: [{ DiskId: 'd-partial', InstanceId: 'i-partial', Type: 'system', DeleteWithInstance: true, Tags: { Tag: [{ TagKey: 'CreatedBy', TagValue: 'cyber-range-platform' }, { TagKey: 'RangeInstanceId', TagValue: inst.id }, { TagKey: 'PlatformScope', TagValue: 'platform' }, { TagKey: 'CloudAccountUid', TagValue: frozenSingleAccount.cloudAccountUid }, { TagKey: 'CloudAccountContextId', TagValue: frozenSingleAccount.cloudAccountContextId }] } }] } };
      }
      return { RequestId: 'ok', PageNumber: 1, PageSize: 100, TotalCount: 0, Disks: { Disk: [] } };
    });

    const tpl = await adminTx.createRangeTemplate({
      name: 'T', slug: 't', version: 'v1', modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range', variableSchema: {}, outputSchema: {},
      topologySpec: { vpcCidr: '10.91.0.0/16', networkZones: [{ key: 'dmz', name: 'DMZ', purpose: 'public-entry', cidr: '10.91.10.0/24' }], hosts: [{ key: 'entry', name: 'E', zoneKey: 'dmz', role: 'entry', privateIp: '10.91.10.10' }], publicEntry: { hostKey: 'entry', protocols: [{ protocol: 'ssh', port: 22 }] } },
    });
    const inst = await prisma.rangeInstance.create({ data: { name: 'partial-range', templateId: tpl.id, sourceTemplateVersionId: tpl.currentDraftVersionId, status: 'pending_create', allocatedCidr: '10.91.0.0/16', runtimeCredentials: { entry: { username: 'root', password: 'Pass123!' } } } });
    const createJob = await prisma.provisionJob.create({ data: { rangeInstanceId: inst.id, jobType: 'create', triggeredBy: 'admin' } });
    await prisma.rangeInstance.update({ where: { id: inst.id }, data: { lastJobId: createJob.id } });

    await worker.process(createJob.id);
    expect((await prisma.provisionJob.findUnique({ where: { id: createJob.id } }))?.errorSummary).toBe('tofu apply failed mid-run');
    expect(destroyMock).toHaveBeenCalled();
    expect((await prisma.rangeInstance.findUnique({ where: { id: inst.id } }))?.status).toBe('create_failed');

    // Destroy job when residual vswitch still exists -> destroy_failed
    rpcSpy.mockImplementation(async (req: any) => {
      if (req.action === 'DescribeVSwitches') return { RequestId: 'ok', TotalCount: 1, VSwitches: { VSwitch: [{ VSwitchId: 'vsw-stuck' }] } };
      return { RequestId: 'ok', TotalCount: 0, Instances: { Instance: [] }, Vpcs: { Vpc: [] }, Disks: { Disk: [] } };
    });
    const inst2 = await prisma.rangeInstance.create({ data: { name: 'stuck-destroy', templateId: tpl.id, sourceTemplateVersionId: tpl.currentDraftVersionId, status: 'pending_destroy', allocatedCidr: '10.92.0.0/16', resourceSummary: { mode: 'opentofu', vpcId: 'vpc-gone', subnetIds: { dmz: 'vsw-stuck' }, executionContext: { provider: 'alibaba_cloud', ...frozenSingleAccount } } } });
    const destroyJob = await prisma.provisionJob.create({ data: { rangeInstanceId: inst2.id, jobType: 'destroy', triggeredBy: 'admin' } });
    await prisma.rangeInstance.update({ where: { id: inst2.id }, data: { lastJobId: destroyJob.id } });
    await worker.process(destroyJob.id);
    expect((await prisma.rangeInstance.findUnique({ where: { id: inst2.id } }))?.status).toBe('destroy_failed');

    // Failed retry of destroy stays destroy_failed (never create_failed)
    destroyMock.mockRejectedValueOnce(new Error('cloud busy'));
    const retryDestroy = await prisma.provisionJob.create({ data: { rangeInstanceId: inst2.id, jobType: 'retry', triggeredBy: 'admin', topologySnapshot: { retryTargetJobType: 'destroy' } as any } });
    await prisma.rangeInstance.update({ where: { id: inst2.id }, data: { lastJobId: retryDestroy.id } });
    await worker.process(retryDestroy.id);
    expect((await prisma.rangeInstance.findUnique({ where: { id: inst2.id } }))?.status).toBe('destroy_failed');
  });

  it('passes runtimeCredentials & published compiledProvisionSpec into create/update, retains newer drafts after update, and rejects updates without immutable snapshot', async () => {
    const { prisma, adminTx } = createPrismaStub();
    const createMock = jest.fn().mockResolvedValue({ accessEntry: { hostRole: 'entry', publicIp: '1.2.3.4', privateIp: '10.88.10.10', url: 'https://r', ssh: 'ssh root@1.2.3.4' }, resourceSummary: { mode: 'dry-run' } });
    const worker = new ProvisioningWorkerService(prisma, { create: createMock, destroy: jest.fn() } as unknown as RangeProvisioner, createSystemConfigStub() as any);

    const tpl = await adminTx.createRangeTemplate({
      name: 'Published Compiled', slug: 'pub-compiled', version: 'v1', modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
      topologySpec: makeFrozenUpdateSnapshot().topologySpec as any,
      scenarioTemplateSpec: makeFrozenUpdateSnapshot().scenarioTemplateSpec as any,
      compiledProvisionSpec: makeFrozenUpdateSnapshot().compiledProvisionSpec as any,
    });
    const published = await adminTx.publishRangeTemplateToPlatform(tpl.id, tpl.revision);
    const creds = { 'ecs-entry': { username: 'root', password: 'CredSecret123!' } };
    const inst = await prisma.rangeInstance.create({
      data: { name: 'cred-range', templateId: published.id, sourceTemplateVersionId: published.currentPublishedVersionId, status: 'pending_create', allocatedCidr: '10.88.0.0/16', runtimeCredentials: creds },
    });
    const cJob = await prisma.provisionJob.create({ data: { rangeInstanceId: inst.id, jobType: 'create', triggeredBy: 'admin' } });
    await worker.process(cJob.id);
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({
      runtimeCredentials: creds,
      compiledProvisionSpec: expect.objectContaining({ topology: expect.objectContaining({ entryHostKey: 'ecs-entry' }) }),
    }));

    // Update uses immutable job snapshot and preserves newer draft (draftRevision=2 > snapshot draftRevision=1)
    await prisma.rangeInstance.update({ where: { id: inst.id }, data: { status: 'running', draftRevision: 2, draftTopologyGraph: { schemaVersion: '2.0.0', nodes: [{ id: 'newer-node' }], edges: [] } } });
    const uJob = await prisma.provisionJob.create({ data: { rangeInstanceId: inst.id, jobType: 'update', triggeredBy: 'admin', topologySnapshot: makeFrozenUpdateSnapshot(1) as any } });
    await worker.process(uJob.id);
    const afterUpdate = await prisma.rangeInstance.findUnique({ where: { id: inst.id } });
    expect(afterUpdate?.status).toBe('running');
    expect((afterUpdate?.draftTopologyGraph as any)?.nodes?.[0]?.id).toBe('newer-node');
    expect(afterUpdate?.draftRevision).toBe(2);

    // Update job without immutable snapshot fails cleanly without reading mutable draft
    const badUJob = await prisma.provisionJob.create({ data: { rangeInstanceId: inst.id, jobType: 'update', triggeredBy: 'admin' } });
    await prisma.rangeInstance.update({ where: { id: inst.id }, data: { lastJobId: badUJob.id } });
    await worker.process(badUJob.id);
    expect((await prisma.provisionJob.findUnique({ where: { id: badUJob.id } }))?.status).toBe('failed');
  });

  it('provisions single-instance jobs without templateId, tags system disk & normalizes numeric host names, and uses launch-time region/zone on destroy', async () => {
    const { prisma } = createPrismaStub();
    const fetchCalls: string[] = [];
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(withEcsResponseContract(async (input, init) => {
      const reqStr = `${String(input)}&${typeof init?.body === 'string' ? init.body : ''}`;
      fetchCalls.push(reqStr);
      if (reqStr.includes('Action=RunInstances')) return new Response(JSON.stringify({ RequestId: 'r1', InstanceIdSets: { InstanceIdSet: ['i-single-num'] } }), { status: 200 });
      if (reqStr.includes('Action=DescribeInstances')) return new Response(JSON.stringify({ RequestId: 'r2', PageNumber: 1, PageSize: 100, TotalCount: 1, Instances: { Instance: [{ InstanceId: 'i-single-num', Status: 'Running', PublicIpAddress: { IpAddress: [] }, VpcAttributes: { PrivateIpAddress: { IpAddress: ['10.200.1.9'] } } }] } }), { status: 200 });
      if (reqStr.includes('Action=DescribeDisks')) return new Response(JSON.stringify({ RequestId: 'r3', PageNumber: 1, PageSize: 100, TotalCount: 1, Disks: { Disk: [{ DiskId: 'd-single-num', InstanceId: 'i-single-num', Type: 'system', DeleteWithInstance: true }] } }), { status: 200 });
      return new Response(JSON.stringify({ RequestId: 'ok' }), { status: 200 });
    }));
    try {
      const frozenCtx = createSystemConfigStub();
      const sysCfg = {
        ...createSystemConfigStub({ defaultRegion: 'cn-beijing', defaultZoneId: 'cn-beijing-a' }),
        getAccountContextById: frozenCtx.getAccountContextById,
        getExecutionAccountContext: frozenCtx.getExecutionAccountContext,
      };
      const batchSvc = new SingleInstanceBatchExecutionService(prisma, sysCfg as any);
      const worker = new ProvisioningWorkerService(prisma, { create: jest.fn(), destroy: jest.fn() } as unknown as RangeProvisioner, sysCfg as any, batchSvc);

      const netProfile = await prisma.singleInstanceNetworkProfile.create({
        data: {
          provider: 'alibaba_cloud', cloudAccountUid: frozenSingleAccount.cloudAccountUid,
          regionId: frozenSingleAccount.regionId, zoneId: frozenSingleAccount.zoneId, status: 'ready',
          vpcId: 'vpc-1', vpcCidr: '10.200.0.0/16', vswitchIds: ['vsw-1'], vswitchCidrs: ['10.200.1.0/24'], securityGroupId: 'sg-1', securityGroupName: 'default',
        },
      });
      const inst = await prisma.rangeInstance.create({
        data: {
          name: '123-numeric-box', instanceMode: 'single', status: 'pending_create', templateId: null,
          singleInstanceConfig: {
            executionBackend: 'ecs-native', baseName: '123-numeric-box', quantityIndex: 1, hostKey: 'h1', hostName: '123-numeric-box',
            imageId: 'm-1', cpu: 2, memory: 2, systemDiskSize: 40, networkProfileId: netProfile.id, assignedVswitchId: 'vsw-1',
            ...frozenSingleAccount,
          },
          runtimeCredentials: { h1: { username: 'root', password: 'Pass123!' } },
        },
      });
      const job = await prisma.provisionJob.create({ data: { rangeInstanceId: inst.id, jobType: 'create', triggeredBy: 'admin' } });
      await prisma.rangeInstance.update({ where: { id: inst.id }, data: { lastJobId: job.id } });
      await worker.process(job.id);
      expect((await prisma.provisionJob.findUnique({ where: { id: job.id } }))?.errorSummary).toBeNull();

      const runUrl = fetchCalls.find((u) => u.includes('Action=RunInstances')) ?? '';
      expect(runUrl).toContain('RegionId=cn-hangzhou');
      expect(runUrl).not.toContain('InstanceName=123-numeric-box');
      expect(fetchCalls.some((u) => u.includes('Action=TagResources') && (u.includes('d-single-num') || u.includes('i-single-num')))).toBe(true);

      // Without public IP yet, worker schedules a refresh_status job
      const jobs = await prisma.provisionJob.findMany({ where: { rangeInstanceId: inst.id } });
      expect(jobs.some((j: any) => j.jobType === 'refresh_status')).toBe(true);

      // Destroy uses launch-time regionId/zoneId even after system defaults changed to cn-beijing
      const destroyMock = jest.fn().mockResolvedValue(undefined);
      const opentofuWorker = new ProvisioningWorkerService(prisma, { mode: 'opentofu', inspectResources: jest.fn(async () => ({ mode: 'opentofu' as const, hostIds: { h1: 'i-ot-1' } })), create: jest.fn(), destroy: destroyMock } as unknown as RangeProvisioner, sysCfg as any);
      const otInst = await prisma.rangeInstance.create({
        data: {
          name: 'ot-range-frozen', instanceMode: 'range', status: 'pending_destroy', templateId: null,
          resourceSummary: { mode: 'opentofu', region: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', executionContext: { provider: 'alibaba_cloud', ...frozenSingleAccount }, hostIds: { h1: 'i-ot-1' }, diskInventoryHostIds: { h1: 'i-ot-1' } },
        },
      });
      const dJob = await prisma.provisionJob.create({ data: { rangeInstanceId: otInst.id, jobType: 'destroy', triggeredBy: 'admin' } });
      await prisma.rangeInstance.update({ where: { id: otInst.id }, data: { lastJobId: dJob.id } });
      jest.spyOn(opentofuWorker as any, 'performAliyunRpcRequest').mockImplementation(async (req: any) => ({
        RequestId: 'ok', PageNumber: 1, PageSize: req.action === 'DescribeVpcs' ? 50 : 100, TotalCount: 0,
        Instances: { Instance: [] }, Vpcs: { Vpc: [] }, VSwitches: { VSwitch: [] }, Disks: { Disk: [] },
      }));
      await opentofuWorker.process(dJob.id);
      expect((await prisma.provisionJob.findUnique({ where: { id: dJob.id } }))?.errorSummary).toBeNull();
      expect(destroyMock).toHaveBeenCalledWith(expect.objectContaining({
        runtimeConfig: expect.objectContaining({ defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h' }),
      }));
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
