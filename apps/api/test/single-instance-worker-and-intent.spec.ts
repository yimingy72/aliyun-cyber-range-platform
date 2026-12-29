import type { PrismaService } from '../src/database/prisma.service';
import * as adminQueries from '../src/database/admin-queries';
import { SingleInstanceBatchExecutionService, type SingleInstanceExecutionItem } from '../src/admin/single-instance-batch-execution.service';
import { SingleInstanceNetworkService } from '../src/admin/single-instance-network.service';
import type { SingleInstanceOpenTofuBatchLease } from '../src/admin/single-instance-opentofu-execution.service';
import { SingleInstancesService } from '../src/admin/single-instances.service';
import type { SystemConfigService } from '../src/admin/system-config.service';
import { CidrPoolService } from '../src/provisioning/cidr-pool.service';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import { SingleInstanceNetworkBootstrapService, singleNetworkWorkspaceKey } from '../src/provisioning/single-instance-network-bootstrap';
import { createPrismaStub } from './support/prisma-stub';
import { useFastSingleInstanceVerification } from './support/fast-single-instance-verification';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

describe('native-create-intent-recovery', () => {
const owner = { id: 'alice', username: 'Alice', role: 'user' as const };

const account = { provider: 'alibaba_cloud' as const, cloudAccountContextId: 'source-context', accountUid: 'source-account',
  accountUidResolved: true, defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h', accessKeyId: 'fixture', accessKeySecret: 'fixture' };

async function fixture() {
  const { prisma, adminTx } = createPrismaStub();
  const profile = await adminQueries.upsertSingleInstanceNetworkProfileQuery(prisma, { provider: 'alibaba_cloud', cloudAccountUid: account.accountUid,
    cloudAccountContextId: account.cloudAccountContextId, regionId: account.defaultRegion, zoneId: account.defaultZoneId,
    vpcId: 'vpc-recovery', vpcCidr: '10.99.0.0/16', vswitchIds: ['vsw-recovery'], vswitchCidrs: ['10.99.1.0/24'],
    securityGroupId: 'sg-recovery', securityGroupName: 'recovery' });
  const instance: any = await prisma.rangeInstance.create({ data: { name: 'native-recovery', ownerUserId: owner.id, createdBy: owner.id,
    instanceMode: 'single', status: 'pending_create', expiresAt: new Date(Date.now() + 3_600_000),
    runtimeCredentials: { entry: { username: 'root', password: 'Synthetic123!' } }, singleInstanceConfig: {
      executionBackend: 'ecs-native', baseName: 'native-recovery', quantityIndex: 1, hostKey: 'entry', hostName: 'recovery',
      platformImageAssetId: 'fixture-image', imageId: 'm-fixture', imageDisplayName: 'Fixture', cpu: 2, memory: 4, systemDiskSize: 40,
      cloudAccountUid: account.accountUid, cloudAccountContextId: account.cloudAccountContextId,
      regionId: account.defaultRegion, zoneId: account.defaultZoneId, networkProfileId: profile.id,
      assignedVswitchId: profile.vswitchIds[0], resolvedInstanceType: 'ecs.fixture',
    } as any } });
  const job = await prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'create', triggeredBy: owner.id } });
  await prisma.rangeInstance.update({ where: { id: instance.id }, data: { lastJobId: job.id, singleInstanceConfig: { ...instance.singleInstanceConfig!, nativeCreateJobId: job.id } } });
  const config: any = { getSnapshot: jest.fn(async () => account), getAccountContext: jest.fn(async () => account),
    getAccountContextById: jest.fn(async () => account),
    getInstanceTypeAvailabilityInContext: jest.fn(async () => ({ exactAvailable: true, matches: [{ instanceTypeId: 'ecs.fixture' }], warning: null })) };
  const native = new SingleInstanceBatchExecutionService(prisma, config);
  const tags = { CreatedBy: 'cyber-range-platform', PlatformScope: 'user', PlatformUserId: owner.id, RangeInstanceId: instance.id };
  const cloud = new Set(['i-original-accepted']);
  const rpc = jest.spyOn(native as any, 'performAliyunRpcRequest').mockImplementation(async (input: any) => {
    const p = input.parameters;
    const metadata = { RequestId: 'fixture-request', PageNumber: Number(p.PageNumber ?? 1), PageSize: Number(p.PageSize ?? 100) };
    if (input.action === 'RunInstances') { cloud.add('i-retry-created'); return { InstanceIdSets: { InstanceIdSet: ['i-retry-created'] } }; }
    if (input.action === 'DescribeInstances') {
      const ids = p.InstanceIds ? JSON.parse(p.InstanceIds) : [...cloud];
      const rows = [...cloud].filter(id => ids.includes(id)).map(InstanceId => ({ InstanceId, Status: 'Running',
        Tags: { Tag: Object.entries(tags).map(([TagKey, TagValue]) => ({ TagKey, TagValue })) },
        PublicIpAddress: { IpAddress: ['192.0.2.10'] }, VpcAttributes: { PrivateIpAddress: { IpAddress: ['10.99.1.10'] } } }));
      return { ...metadata, TotalCount: rows.length, Instances: { Instance: rows } };
    }
    if (input.action === 'DescribeDisks') {
      const ids = p.DiskIds ? JSON.parse(p.DiskIds) : null;
      const rows = [...cloud].filter(id => p.InstanceId ? id === p.InstanceId : ids?.includes(`d-${id}`)).map(InstanceId => ({
        DiskId: `d-${InstanceId}`, InstanceId, Type: 'system', DeleteWithInstance: true,
        Tags: { Tag: Object.entries(tags).map(([TagKey, TagValue]) => ({ TagKey, TagValue })) },
      }));
      return { ...metadata, TotalCount: rows.length, Disks: { Disk: rows } };
    }
    if (input.action === 'DeleteInstances') {
      for (const [key, id] of Object.entries(p)) if (key.startsWith('InstanceId.')) cloud.delete(id as string);
      return { RequestId: 'deleted' };
    }
    if (input.action === 'TagResources') return { RequestId: 'tagged' };
    throw new Error(`Unexpected fixture RPC: ${input.action}`);
  });
  const worker = new ProvisioningWorkerService(prisma, {} as any, config, native);
  const service = new SingleInstancesService(prisma, config, {} as any, native, worker, {} as any);
  return { prisma, adminTx, instance, job, config, native, cloud, rpc, worker, service };
}

useFastSingleInstanceVerification();

describe('native create intent recovery', () => {
  it('retains unknown acceptance through cleanup retries without adopting tags or creating another ECS', async () => {
    const f = await fixture();
    jest.spyOn(f.prisma.singleInstanceNetworkProfile, 'findUnique').mockRejectedValueOnce(new Error('Temporary profile lookup outage') as never);
    await f.worker.process(f.job.id);
    const failed: any = (await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } }))!;
    expect(failed.status).toBe('destroy_failed');
    expect(failed.singleInstanceConfig?.nativeCreateJobId).toBe(f.job.id);
    const retry = await f.service.retry(f.instance.id, owner);
    expect(retry.topologySnapshot?.operation).toBe('destroy');
    await f.worker.process(retry.id);
    expect((await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } }))?.status).toBe('destroy_failed');
    expect(f.cloud.size).toBe(1);
    expect(f.rpc.mock.calls.some(([input]: any[]) => input.action === 'DeleteInstances')).toBe(false);
    expect(f.rpc.mock.calls.some(([input]: any[]) => input.action === 'RunInstances')).toBe(false);
  });

  it('recovers a legacy create retry using the original request identity instead of a new job token or new specification lookup', async () => {
    const f = await fixture();
    await f.prisma.provisionJob.update({ where: { id: f.job.id }, data: { status: 'failed', startedAt: new Date(), finishedAt: new Date() } });
    await f.prisma.rangeInstance.update({ where: { id: f.instance.id }, data: { status: 'create_failed', resourceSummary: { mode: 'ecs-native', hostIds: { entry: 'i-original-accepted' } } } });
    f.config.getInstanceTypeAvailabilityInContext.mockRejectedValue(new Error('Specification service unavailable'));
    const retry = await f.service.retry(f.instance.id, owner);
    await f.worker.process(retry.id);
    expect(f.config.getInstanceTypeAvailabilityInContext).not.toHaveBeenCalled();
    expect(f.rpc.mock.calls.some(([input]: any[]) => input.action === 'RunInstances')).toBe(false);
    expect(f.cloud).toEqual(new Set(['i-original-accepted']));
    const recovered: any = (await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } }))!;
    expect(recovered.singleInstanceConfig?.nativeCreateJobId).toBe(f.job.id);
    expect(recovered.resourceSummary?.hostIds).toEqual({ entry: 'i-original-accepted' });
    expect((await f.prisma.provisionJob.findUnique({ where: { id: retry.id } }))?.status).toBe('succeeded');
  });

  it('allows a new creation only after the previous attempt has a verified complete cleanup', async () => {
    const f = await fixture();
    await f.prisma.rangeInstance.update({ where: { id: f.instance.id }, data: { resourceSummary: { mode: 'ecs-native', hostIds: { entry: 'i-original-accepted' } } } });
    jest.spyOn(f.native as any, 'waitForSystemDisks').mockRejectedValueOnce(new Error('Temporary disk lookup failure'));
    await f.worker.process(f.job.id);
    const failed: any = (await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } }))!;
    expect(failed.status).toBe('create_failed');
    expect(failed.singleInstanceConfig?.nativeCreateJobId).toBeUndefined();
    expect(f.cloud.size).toBe(0);
    const retry = await f.service.retry(f.instance.id, owner);
    await f.worker.process(retry.id);
    expect(f.rpc.mock.calls.filter(([input]: any[]) => input.action === 'RunInstances')).toHaveLength(1);
    expect(f.cloud).toEqual(new Set(['i-retry-created']));
  });
  it('never deletes an additional native ECS carrying copied tags during confirmed cleanup', async () => {
    const f = await fixture();
    await f.prisma.provisionJob.update({ where: { id: f.job.id }, data: { status: 'failed', startedAt: new Date(), finishedAt: new Date() } });
    await f.prisma.rangeInstance.update({ where: { id: f.instance.id }, data: { status: 'destroy_failed', resourceSummary: { mode: 'ecs-native', hostIds: { entry: 'i-original-accepted' } } } });
    f.cloud.add('i-copied-tags');
    const retry = await f.service.retry(f.instance.id, owner); await f.worker.process(retry.id);
    expect((await f.prisma.rangeInstance.findUnique({ where: { id: f.instance.id } }))?.status).toBe('destroy_failed');
    expect(f.rpc.mock.calls.some(([input]: any[]) => input.action === 'DeleteInstances')).toBe(false);
    expect(f.cloud).toEqual(new Set(['i-original-accepted', 'i-copied-tags']));
    expect((await f.prisma.billingLedgerResource.findMany()).some((row: any) => row.cloudResourceId === 'i-copied-tags')).toBe(false);
  });
});
});

describe('single-instance-aliyun-error-sanitization', () => {
type RpcInput = {
  accessKeyId: string;
  accessKeySecret: string;
  regionId: string;
  action: string;
  method?: 'GET' | 'POST';
  parameters?: Record<string, string>;
};

function createService() {
  return new SingleInstanceBatchExecutionService({} as unknown as PrismaService, {} as unknown as SystemConfigService);
}

function callRpc(service: SingleInstanceBatchExecutionService, input?: Partial<RpcInput>) {
  const invoke = (service as unknown as { performAliyunRpcRequest: (value: RpcInput) => Promise<unknown> })
    .performAliyunRpcRequest.bind(service);
  return invoke({ accessKeyId: 'synthetic-key', accessKeySecret: 'synthetic-secret', regionId: 'cn-test',
    action: 'RunInstances', method: 'POST', parameters: {}, ...input });
}

describe('single-instance Aliyun error surfacing', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('keeps only the machine-readable code and status for HTTP error bodies', async () => {
    global.fetch = jest.fn().mockResolvedValue(new Response(JSON.stringify({
      RequestId: 'request-1',
      HostId: 'ecs.cn-test.aliyuncs.com',
      Code: 'InvalidParameter.Password',
      Message: 'The password should contain private-value-123',
    }), { status: 400 })) as unknown as typeof fetch;

    const failure = (await callRpc(createService()).catch((value: unknown) => value)) as Error;
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toBe('Aliyun RunInstances request failed with status 400 (InvalidParameter.Password)');
    expect(failure.message).not.toContain('private-value-123');
  });

  it('retains destroy classification codes used by verification and retries', async () => {
    global.fetch = jest.fn().mockResolvedValue(new Response(JSON.stringify({
      Code: 'IncorrectInstanceStatus.Initializing',
      Message: 'The operation is not allowed while preparing',
    }), { status: 400 })) as unknown as typeof fetch;
    const retryable = (await callRpc(createService(), { action: 'TerminateInstance' }).catch((value: unknown) => value)) as Error;
    expect(retryable.message).toBe('Aliyun TerminateInstance request failed with status 400 (IncorrectInstanceStatus.Initializing)');

    global.fetch = jest.fn().mockResolvedValue(new Response(JSON.stringify({
      Code: 'InvalidInstanceId.NotFound',
    }), { status: 404 })) as unknown as typeof fetch;
    const gone = (await callRpc(createService(), { action: 'TerminateInstance' }).catch((value: unknown) => value)) as Error;
    expect(gone.message).toBe('Aliyun TerminateInstance request failed with status 404 (InvalidInstanceId.NotFound)');
  });

  it.each([400, 200])('does not surface credentials even when reflected as a valid code (HTTP %i)', async status => {
    const accessKeyId = 'SyntheticCloudKey0123456789';
    const accessKeySecret = 'SyntheticCloudSecret0123456789';
    for (const secret of [accessKeyId, accessKeySecret]) {
      global.fetch = jest.fn().mockResolvedValue(new Response(JSON.stringify({
        Code: `Forbidden.${secret}`,
      }), { status })) as unknown as typeof fetch;
      const failure = await callRpc(createService(), { accessKeyId, accessKeySecret }).catch(value => value) as Error;
      expect(failure.message).toBe(status === 200
        ? 'Aliyun RunInstances rejected: UNCLASSIFIED'
        : 'Aliyun RunInstances request failed with status 400');
      expect(failure.message).not.toContain(secret);
    }
  });

  it('keeps only the status when the body is HTML, empty, or carries an invalid code', async () => {
    for (const body of ['<html><body>gateway failure</body></html>', '', JSON.stringify({ Code: 'bad code with spaces', Message: 'raw' }),
      JSON.stringify({ Code: { nested: 'raw-code' } })]) {
      global.fetch = jest.fn().mockResolvedValue(new Response(body, { status: 502 })) as unknown as typeof fetch;
      const failure = (await callRpc(createService()).catch((value: unknown) => value)) as Error;
      expect(failure.message).toBe('Aliyun RunInstances request failed with status 502');
    }
  });

  it('never echoes non-JSON success bodies through parse errors', async () => {
    for (const body of ['private-value-123', '', 'null', '[]', '123']) {
      global.fetch = jest.fn().mockResolvedValue(new Response(body, { status: 200 })) as unknown as typeof fetch;
      const failure = (await callRpc(createService()).catch((value: unknown) => value)) as Error;
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).toBe('Aliyun RunInstances returned an invalid response');
      expect(failure.message).not.toContain('private-value-123');
      expect(failure.message).not.toContain('Unexpected token');
    }
  });

  it('sanitizes the HTTP 200 rejection branch with the same code rules', async () => {
    global.fetch = jest.fn().mockResolvedValue(new Response(JSON.stringify({
      Code: 'InvalidParameter.Password',
      Message: 'raw message with private-value-456',
    }), { status: 200 })) as unknown as typeof fetch;
    const failure = (await callRpc(createService()).catch((value: unknown) => value)) as Error;
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toBe('Aliyun RunInstances rejected: InvalidParameter.Password');
    expect(failure.message).not.toContain('private-value-456');

    global.fetch = jest.fn().mockResolvedValue(new Response(JSON.stringify({
      Code: 'not a valid code !',
      Message: 'raw message',
    }), { status: 200 })) as unknown as typeof fetch;
    await expect(callRpc(createService())).rejects.toThrow('Aliyun RunInstances rejected: UNCLASSIFIED');
  });

  it('returns successful payloads untouched', async () => {
    global.fetch = jest.fn().mockResolvedValue(new Response(JSON.stringify({
      InstanceIdSets: { InstanceIdSet: ['i-synthetic'] },
    }), { status: 200 })) as unknown as typeof fetch;
    await expect(callRpc(createService())).resolves.toEqual({ InstanceIdSets: { InstanceIdSet: ['i-synthetic'] } });
  });
});
});

describe('single-network-intent', () => {
const account = { provider: 'alibaba_cloud' as const, accountUid: 'test-account', accountUidResolved: true, cloudAccountContextId: 'test-context', imageImportBucket: '', accessKeyId: 'never-expose-ak', accessKeySecret: 'never-expose-sk', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h' };

const admin = { id: 'creator', role: 'admin' } as any;

const workspaceKey = singleNetworkWorkspaceKey(account.accountUid, account.defaultRegion, account.defaultZoneId);

const tags = { CloudAccountUid: account.accountUid, PlatformManaged: 'true' };

const stateResources = [
  { module: 'module.network', mode: 'managed', type: 'alicloud_vpc', name: 'default', instances: [{ attributes: { id: 'vpc-fixture', tags } }] },
  { module: 'module.network', mode: 'managed', type: 'alicloud_vswitch', name: 'default', instances: [0, 1, 2].map(index => ({ index_key: index, attributes: { id: `vsw-fixture-${index}`, tags } })) },
  { module: 'module.network', mode: 'managed', type: 'alicloud_security_group', name: 'default', instances: [{ attributes: { id: 'sg-fixture', tags } }] },
];

const addresses = ['module.network.alicloud_vpc.default', ...[0, 1, 2].map(index => `module.network.alicloud_vswitch.default[${index}]`), 'module.network.alicloud_security_group.default'];

describe('shared network durable apply intent', () => {
  let root: string;
  let dir: string;
  let prisma: PrismaService;
  let adminTx: ReturnType<typeof createPrismaStub>['adminTx'];
  let bootstrap: SingleInstanceNetworkBootstrapService;
  let service: SingleInstanceNetworkService;
  let audit: jest.SpyInstance;
  let runner: any;
  let mode: 'success' | 'unknown' | 'complete_then_fail';
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'single-network-intent-'));
    dir = path.join(root, workspaceKey);
    const stub = createPrismaStub();
    prisma = stub.prisma;
    adminTx = stub.adminTx;
    audit = jest.spyOn(adminQueries, 'appendOperationAuditEventQuery');
    const cidr = new CidrPoolService();
    jest.spyOn(cidr, 'getPool').mockReturnValue(['10.80.0.0/16']);
    bootstrap = new SingleInstanceNetworkBootstrapService(cidr);
    (bootstrap as any).workspacesRootDir = root;
    (bootstrap as any).projectRootDir = path.resolve(__dirname, '../../..');
    mode = 'success';
    runner = {
      init: jest.fn().mockResolvedValue({}), plan: jest.fn().mockResolvedValue({}),
      showPlan: jest.fn().mockResolvedValue({ planned_values: { root_module: { resources: addresses.map(address => ({ mode: 'managed', address })) } }, resource_changes: addresses.map(address => ({ mode: 'managed', address, change: { actions: ['create'] } })) }),
      apply: jest.fn(async () => {
        const [pending] = await prisma.singleInstanceNetworkProfile.findMany();
        expect(pending).toMatchObject({ status: 'destroying', vpcId: '', cloudAccountUid: account.accountUid, cloudAccountContextId: account.cloudAccountContextId, workspaceKey, vpcCidr: '10.80.0.0/16' });
        expect(audit.mock.calls.some(([, event]) => event.phase === 'dispatched' && event.targetId === pending.id)).toBe(true);
        if (mode === 'unknown') {
          await fs.writeFile(path.join(dir, 'terraform.tfstate'), JSON.stringify({ version: 4, serial: 1, lineage: 'fixture-network', resources: [] }));
          throw new Error('create response lost');
        }
        await fs.writeFile(path.join(dir, 'terraform.tfstate'), JSON.stringify({ version: 4, serial: 1, lineage: 'fixture-network', resources: stateResources }));
        if (mode === 'complete_then_fail') throw new Error('command failed after complete state');
        return {};
      }),
      output: jest.fn().mockResolvedValue({ vpc_id: { value: 'vpc-fixture' }, vswitch_ids: { value: [0, 1, 2].map(index => `vsw-fixture-${index}`) }, security_group_id: { value: 'sg-fixture' } }),
      destroy: jest.fn(async () => {
        await fs.writeFile(path.join(dir, 'terraform.tfstate'), JSON.stringify({ version: 4, serial: 2, lineage: 'fixture-network', resources: [] }));
        return {};
      }),
    };
    (bootstrap as any).runner = runner;
    service = new SingleInstanceNetworkService(prisma, {
      getExecutionAccountContext: async () => account, getAccountContext: async () => account, getAccountContextById: async () => account,
    } as any, bootstrap, cidr, { assertNetworkUnused: async () => undefined } as any, undefined, adminTx);
  });
  afterEach(async () => { jest.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

  it('persists the account-bound pending profile and audit before apply, then explicitly makes the same profile ready', async () => {
    const ready = await service.ensureDefaultProfile(account, admin.id);
    expect(ready.status).toBe('ready');
    expect(ready.vpcId).toBe('vpc-fixture');
    const phases = audit.mock.calls.map(([, event]) => event.phase);
    expect(phases).toEqual(['dispatched', 'succeeded']);
    expect(new Set(audit.mock.calls.map(([, event]) => event.operationId)).size).toBe(1);
    expect(audit.mock.calls.every(([, event]) => event.actorUserId === admin.id && event.source === 'system' && event.targetId === ready.id)).toBe(true);
    expect(JSON.stringify(audit.mock.calls.map(([, e]) => e))).not.toMatch(/never-expose-(ak|sk)/);
  });

  it.each(['database', 'audit'])('does not start apply when %s intent persistence fails', async failure => {
    if (failure === 'database') jest.spyOn(adminQueries, 'upsertSingleInstanceNetworkProfileQuery').mockRejectedValueOnce(new Error('database unavailable'));
    else audit.mockRejectedValueOnce(new Error('audit unavailable'));
    await expect(service.ensureDefaultProfile(account, admin.id)).rejects.toThrow();
    expect(runner.apply).not.toHaveBeenCalled();
    expect(await prisma.singleInstanceNetworkProfile.findMany()).toEqual([]);
    await expect(fs.stat(dir)).rejects.toThrow();
    await expect(service.ensureDefaultProfile(account, admin.id)).resolves.toMatchObject({ status: 'ready' });
  });

  it('keeps intent evidence when both pre-apply persistence and cleanup verification lose database access', async () => {
    jest.spyOn(adminQueries, 'upsertSingleInstanceNetworkProfileQuery').mockRejectedValue(new Error('database unavailable'));
    const origGet = adminQueries.getSingleInstanceNetworkProfileQuery;
    jest.spyOn(adminQueries, 'getSingleInstanceNetworkProfileQuery')
      .mockImplementationOnce((...args) => origGet(...args))
      .mockRejectedValue(new Error('database unavailable'));
    await expect(service.ensureDefaultProfile(account, admin.id)).rejects.toThrow('database unavailable');
    expect(runner.apply).not.toHaveBeenCalled();
    await expect(fs.stat(path.join(dir, '.range-apply-started'))).resolves.toBeDefined();
  });

  it('keeps blocking a second create after the entire workspace is lost', async () => {
    mode = 'unknown';
    await expect(service.ensureDefaultProfile(account, admin.id)).rejects.toThrow('cleanup is required');
    await fs.rm(dir, { recursive: true, force: true });
    await expect(service.ensureDefaultProfile(account, admin.id)).rejects.toThrow('cleanup is required');
    expect(runner.apply).toHaveBeenCalledTimes(1);
    expect((await prisma.singleInstanceNetworkProfile.findMany())[0]).toMatchObject({ status: 'destroying', cloudAccountUid: account.accountUid });
  });

  it('clears an old unknown empty apply only after the exact cloud-tag scan proves absence', async () => {
    mode = 'unknown';
    await expect(service.ensureDefaultProfile(account, admin.id)).rejects.toThrow('cleanup is required');
    const evidencePath = path.join(dir,'.range-apply-started');
    const evidence = JSON.parse(await fs.readFile(evidencePath,'utf8'));
    evidence.submittedAt = new Date(Date.now()-120_000).toISOString();
    evidence.addresses.push('module.network.alicloud_security_group_rule.open_all_ingress');
    evidence.createAddresses.push('module.network.alicloud_security_group_rule.open_all_ingress');
    await fs.writeFile(evidencePath,JSON.stringify(evidence));
    const [pending] = await prisma.singleInstanceNetworkProfile.findMany();
    const patrol = { findAliyunDefaultNetworkCandidates: jest.fn().mockResolvedValue([]) };
    service = new SingleInstanceNetworkService(prisma, {
      getExecutionAccountContext: async () => account, getAccountContext: async () => account, getAccountContextById: async () => account,
    } as any, bootstrap, new CidrPoolService(), { assertNetworkUnused: async () => undefined } as any, patrol as any, adminTx);
    await service.registerCleanup(pending.id,'unknown-empty',new Date(Date.now()-300_000).toISOString(),[admin.id],admin);
    await expect(service.destroy(pending.id,admin,'unknown-empty')).resolves.toMatchObject({status:'destroyed',vpcId:''});
    expect(patrol.findAliyunDefaultNetworkCandidates).toHaveBeenCalledWith(expect.objectContaining({accountUid:account.accountUid}),expect.objectContaining({id:pending.id}));
    expect(await prisma.singleInstanceNetworkProfile.findMany()).toEqual([]);
    await expect(fs.stat(dir)).rejects.toThrow();
  });

  it('preserves an unknown empty apply when the cloud-tag scan finds a candidate', async () => {
    mode = 'unknown';
    await expect(service.ensureDefaultProfile(account, admin.id)).rejects.toThrow('cleanup is required');
    const evidencePath = path.join(dir,'.range-apply-started');
    const evidence = JSON.parse(await fs.readFile(evidencePath,'utf8'));
    evidence.submittedAt = new Date(Date.now()-120_000).toISOString();
    evidence.addresses.push('module.network.alicloud_security_group_rule.open_all_ingress');
    evidence.createAddresses.push('module.network.alicloud_security_group_rule.open_all_ingress');
    await fs.writeFile(evidencePath,JSON.stringify(evidence));
    const [pending] = await prisma.singleInstanceNetworkProfile.findMany();
    service = new SingleInstanceNetworkService(prisma, {
      getExecutionAccountContext: async () => account, getAccountContext: async () => account, getAccountContextById: async () => account,
    } as any, bootstrap, new CidrPoolService(), { assertNetworkUnused: async () => undefined } as any,
    { findAliyunDefaultNetworkCandidates: async () => [{type:'vpc',id:'vpc-late'}] } as any, adminTx);
    await service.registerCleanup(pending.id,'unknown-candidate',new Date(Date.now()-300_000).toISOString(),[admin.id],admin);
    await expect(service.destroy(pending.id,admin,'unknown-candidate')).rejects.toThrow('tagged cloud resources');
    expect(await prisma.singleInstanceNetworkProfile.findUnique({ where: { id: pending.id } })).not.toBeNull();
    await expect(fs.stat(evidencePath)).resolves.toBeDefined();
  });

  it('clears a verified failed bootstrap and can create again while retaining the old permanent resource audit', async () => {
    mode = 'complete_then_fail';
    await expect(service.ensureDefaultProfile(account, admin.id)).rejects.toThrow('command failed');
    expect(await prisma.singleInstanceNetworkProfile.findMany()).toEqual([]);
    await expect(fs.stat(dir)).rejects.toThrow();
    const cleaned = audit.mock.calls.find(([, event]) => event.toolName === 'single_instance_network_bootstrap_cleanup' && event.phase === 'succeeded')![1];
    expect(cleaned.sanitizedInput).toMatchObject({ vpcId: 'vpc-fixture', securityGroupId: 'sg-fixture', cleanupVerified: true });
    mode = 'success';
    const next = await service.ensureDefaultProfile(account, admin.id);
    expect(next.status).toBe('ready');
    expect(next.id).not.toBe(cleaned.targetId);
    expect(audit.mock.calls.some(([, event]) => event.targetId === cleaned.targetId && event.phase === 'succeeded')).toBe(true);
  });

  it('retains empty state and known cloud IDs if database deletion fails after verified compensation', async () => {
    mode = 'complete_then_fail';
    jest.spyOn(prisma.singleInstanceNetworkProfile, 'delete').mockRejectedValueOnce(new Error('database delete failed') as never);
    await expect(service.ensureDefaultProfile(account, admin.id)).rejects.toThrow('cleanup is required');
    const [pending] = await prisma.singleInstanceNetworkProfile.findMany();
    expect(pending).toMatchObject({ status: 'destroying', vpcId: 'vpc-fixture', securityGroupId: 'sg-fixture' });
    expect(JSON.parse(await fs.readFile(path.join(dir, 'terraform.tfstate'), 'utf8')).resources).toEqual([]);
    await service.registerCleanup(pending.id, 'fixture-recovery', new Date(Date.now() - 5000).toISOString(), [admin.id], admin);
    await service.destroy(pending.id, admin, 'fixture-recovery');
    expect(await prisma.singleInstanceNetworkProfile.findMany()).toEqual([]);
    await expect(fs.stat(dir)).rejects.toThrow();
    expect(audit.mock.calls.some(([, event]) => event.toolName === 'single_instance_network_destroy' && event.phase === 'succeeded' && event.targetId === pending.id)).toBe(true);
  });

  it('logs resource IDs permanently on normal destroy before the profile and workspace disappear', async () => {
    const ready = await service.ensureDefaultProfile(account, admin.id);
    await service.registerCleanup(ready.id, 'fixture-cleanup', new Date(Date.now() - 5000).toISOString(), [admin.id], admin);
    await service.destroy(ready.id, admin, 'fixture-cleanup');
    expect(await prisma.singleInstanceNetworkProfile.findUnique({ where: { id: ready.id } })).toBeNull();
    await expect(fs.stat(dir)).rejects.toThrow();
    const events = audit.mock.calls.map(([, event]) => event).filter(event => event.toolName === 'single_instance_network_destroy');
    expect(events.map(event => event.phase)).toEqual(['requested', 'succeeded']);
    expect(events[1].sanitizedInput).toMatchObject({ networkProfileId: ready.id, vpcId: 'vpc-fixture', workspaceKey, cleanupRunId: 'fixture-cleanup' });
  });
});
});

describe('single-opentofu-worker', () => {
const snapshot = { provider: 'alibaba_cloud', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h', accessKeyId: 'fixture', accessKeySecret: 'fixture' };

const config = { getSnapshot: async () => snapshot };

const scheduler = (worker: ProvisioningWorkerService) => worker as any;

const gate = () => { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; };

async function fixture(quantity = 2) {
  const { prisma, adminTx } = createPrismaStub();
  const batch = await prisma.singleInstanceBatch.create({ data: { name: 'queued-tofu', platformImageAssetId: 'asset', imageId: 'image', imageDisplayName: 'fixture', cpu: 2, memory: 4, systemDiskSize: 40, quantity, ownerUserId: 'owner-a' } });
  const items = [];
  for (let index = 0; index < quantity; index++) {
    const instance: any = await prisma.rangeInstance.create({ data: { name: `single-${index}`, instanceMode: 'single', status: 'pending_create', ownerUserId: 'owner-a', singleInstanceBatchId: batch.id,
      singleInstanceConfig: { executionBackend: 'opentofu', cloudAccountContextId: 'context-a', cloudAccountUid: 'uid-a', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', networkProfileId: 'profile-a',
        baseName: 'single', hostName: null, quantityIndex: index + 1, hostKey: `host-${index}`, platformImageAssetId: 'asset', imageId: 'image', imageDisplayName: 'fixture', cpu: 2, memory: 4, systemDiskSize: 40 } as any } });
    const job = await prisma.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'owner-a' } });
    items.push({ instance: (await prisma.rangeInstance.update({ where: { id: instance.id }, data: { lastJobId: job.id } })) as any, job });
  }
  const native = { executeCreateBatch: jest.fn(), executeDestroyBatch: jest.fn(), refreshSingleInstanceAccessEntry: jest.fn() };
  const tofu = { executeCreateBatch: jest.fn(async (claimed: SingleInstanceExecutionItem[], lease: SingleInstanceOpenTofuBatchLease) => {
    await lease.assertCurrent();
    for (const item of claimed) await adminTx.commitSingleInstanceClaim(item.job, { status: 'running', resourceSummary: { mode: 'opentofu', hostIds: { [item.instance.singleInstanceConfig!.hostKey]: `i-${item.instance.id}` } }, accessEntry: { hostRole: 'host', publicIp: '192.0.2.1', privateIp: null, ssh: null } }, { status: 'succeeded', finishedAt: new Date() });
  }), executeDestroyBatch: jest.fn(async (claimed: SingleInstanceExecutionItem[], lease: SingleInstanceOpenTofuBatchLease) => {
    await lease.assertCurrent();
    for (const item of claimed) await adminTx.commitSingleInstanceClaim(item.job, { status: 'destroyed', resourceSummary: null, accessEntry: null }, { status: 'succeeded', finishedAt: new Date() });
  }) };
  const worker = new ProvisioningWorkerService(prisma, {} as any, config as any, native as any, {} as any, tofu as any);
  return { prisma, adminTx, batch, items, native, tofu, worker };
}

describe('OpenTofu single-instance worker integration', () => {
  it('does not absorb a confirmed native recovery into another member normal destroy batch', async () => {
    const f = await fixture(2); await f.worker.process(f.items[0].job.id);
    const normal = await f.prisma.provisionJob.create({ data: { rangeInstanceId: f.items[0].instance.id, jobType: 'destroy', triggeredBy: 'owner-a' } });
    const recovery = await f.prisma.provisionJob.create({ data: { rangeInstanceId: f.items[1].instance.id, jobType: 'destroy', triggeredBy: 'resource-alert:admin',
      topologySnapshot: { resourceAlertPlan: { mode: 'confirmed_inventory' } } as any } });
    for (const [item, job] of [[f.items[0], normal], [f.items[1], recovery]] as const)
      await f.prisma.rangeInstance.update({ where: { id: item.instance.id }, data: { status: 'pending_destroy', lastJobId: job.id } });
    await f.worker.process(normal.id);
    expect(f.tofu.executeDestroyBatch.mock.calls[0][0].map((item: any) => item.job.id)).toEqual([normal.id]);
    expect((await f.prisma.provisionJob.findUnique({ where: { id: recovery.id } }))?.status).toBe('pending');
  });
  it('recovers all 50 members including early-running members without claiming other operations', async () => {
    const f = await fixture(50);
    for (const item of f.items.slice(0, 20)) await f.prisma.rangeInstance.update({ where: { id: item.instance.id }, data: { status: 'running' } });
    const finished = f.items[48], refresh = f.items[49];
    await f.prisma.provisionJob.update({ where: { id: finished.job.id }, data: { status: 'succeeded' } });
    await f.prisma.rangeInstance.update({ where: { id: finished.instance.id }, data: { status: 'running' } });
    await f.prisma.provisionJob.update({ where: { id: refresh.job.id }, data: { status: 'succeeded' } });
    const refreshJob = await f.prisma.provisionJob.create({ data: { rangeInstanceId: refresh.instance.id, jobType: 'refresh_status', triggeredBy: 'owner-a' } });
    await f.prisma.rangeInstance.update({ where: { id: refresh.instance.id }, data: { status: 'running', lastJobId: refreshJob.id } });
    await f.worker.process(f.items[20].job.id);
    expect(f.tofu.executeCreateBatch).toHaveBeenCalledTimes(1);
    expect(f.tofu.executeCreateBatch.mock.calls[0][0]).toHaveLength(48);
    expect(f.tofu.executeCreateBatch.mock.calls[0][0].map((item: any) => item.instance.id).sort())
      .toEqual(f.items.slice(0, 48).map(item => item.instance.id).sort());
    expect((await f.prisma.provisionJob.findUnique({ where: { id: refreshJob.id } }))?.status).toBe('pending');
    expect(f.native.executeCreateBatch).not.toHaveBeenCalled();
  });

  it('claims the complete batch behind its database lease and calls OpenTofu once without native create', async () => {
    const f = await fixture(3);
    await f.worker.process(f.items[0].job.id);
    expect(f.tofu.executeCreateBatch).toHaveBeenCalledTimes(1);
    expect(f.tofu.executeCreateBatch.mock.calls[0][0].map((item: any) => item.instance.id).sort()).toEqual(f.items.map(item => item.instance.id).sort());
    expect(f.native.executeCreateBatch).not.toHaveBeenCalled();
    expect((await f.prisma.provisionJob.findMany()).every((job: any) => job.status === 'succeeded')).toBe(true);
  });

  it('does not split a shared workspace when two worker instances race different members', async () => {
    const f = await fixture(3), paused = gate(), started = gate();
    const original = f.tofu.executeCreateBatch.getMockImplementation()!;
    f.tofu.executeCreateBatch.mockImplementation(async (items, lease) => { started.release(); await paused.promise; await original(items, lease); });
    const second = new ProvisioningWorkerService(f.prisma, {} as any, config as any, f.native as any, {} as any, f.tofu as any);
    const firstRun = f.worker.process(f.items[0].job.id);
    await started.promise;
    await second.process(f.items[1].job.id);
    expect(f.tofu.executeCreateBatch).toHaveBeenCalledTimes(1);
    expect(scheduler(second).failedTaskRetryAfter.has(`single-batch:${f.batch.id}`)).toBe(true);
    paused.release(); await firstRun;
    expect((await f.prisma.provisionJob.findMany()).every((job: any) => job.status === 'succeeded')).toBe(true);
  });

  it('routes a single-member delete through its batch lease without calling legacy deletion', async () => {
    const f = await fixture(2); await f.worker.process(f.items[0].job.id);
    const target = f.items[1].instance;
    const job = await f.prisma.provisionJob.create({ data: { rangeInstanceId: target.id, jobType: 'destroy', triggeredBy: 'owner-a' } });
    await f.prisma.rangeInstance.update({ where: { id: target.id }, data: { status: 'pending_destroy', lastJobId: job.id } });
    await f.worker.process(job.id);
    expect(f.tofu.executeDestroyBatch.mock.calls[0][0]).toHaveLength(1);
    expect(f.native.executeDestroyBatch).not.toHaveBeenCalled();
    expect((await f.prisma.rangeInstance.findUnique({ where: { id: f.items[0].instance.id } }))?.status).toBe('running');
    expect((await f.prisma.rangeInstance.findUnique({ where: { id: target.id } }))?.status).toBe('destroyed');
  });

  it('keeps existing API-managed resources on legacy delete instead of adopting their state', async () => {
    const f = await fixture(1), item = f.items[0];
    await f.prisma.provisionJob.update({ where: { id: item.job.id }, data: { status: 'succeeded' } });
    const job = await f.prisma.provisionJob.create({ data: { rangeInstanceId: item.instance.id, jobType: 'destroy', triggeredBy: 'owner-a' } });
    await f.prisma.rangeInstance.update({ where: { id: item.instance.id }, data: { status: 'pending_destroy', lastJobId: job.id, singleInstanceConfig: { ...item.instance.singleInstanceConfig!, executionBackend: 'ecs-native' } } });
    await f.worker.process(job.id);
    expect(f.native.executeDestroyBatch).toHaveBeenCalledTimes(1);
    expect(f.tofu.executeDestroyBatch).not.toHaveBeenCalled();
  });

  it('pages past 100 members of an already active batch to find another user workload', async () => {
    const f = await fixture(101), paused = gate();
    const other = await f.prisma.rangeInstance.create({ data: { name: 'other-user', instanceMode: 'single', status: 'pending_create', ownerUserId: 'owner-b', singleInstanceBatchId: 'other-batch' } });
    await f.prisma.provisionJob.create({ data: { rangeInstanceId: other.id, jobType: 'create', triggeredBy: 'owner-b' } });
    const calls = jest.spyOn(f.worker, 'process').mockImplementation(() => paused.promise);
    expect(await scheduler(f.worker).startEligiblePendingJobs()).toBe(2);
    expect(calls).toHaveBeenCalledTimes(2);
    paused.release(); await Promise.all([...scheduler(f.worker).activeTasks]);
  });

  it('releases a readiness-poll slot after one incomplete read and schedules a future job', async () => {
    const f = await fixture(1), item = f.items[0];
    await f.prisma.provisionJob.update({ where: { id: item.job.id }, data: { status: 'succeeded' } });
    const refresh = await f.prisma.provisionJob.create({ data: { rangeInstanceId: item.instance.id, jobType: 'refresh_status', triggeredBy: 'owner-a' } });
    await f.prisma.rangeInstance.update({ where: { id: item.instance.id }, data: { status: 'creating', lastJobId: refresh.id, resourceSummary: { mode: 'opentofu', hostIds: { [item.instance.singleInstanceConfig!.hostKey]: 'i-pending' } } } });
    const readonly = new SingleInstanceBatchExecutionService(f.prisma, { ...config, getAccountContextById: async () => ({ ...snapshot, cloudAccountContextId: 'context-a', accountUid: 'uid-a', accountUidResolved: true }) } as any);
    const read = jest.spyOn(readonly as any, 'describeInstances').mockResolvedValue([{ instanceId: 'i-pending', status: 'Starting', instanceName: 'fixture', hostName: '', privateIp: null, publicIp: null, tags: {} }]);
    const worker = new ProvisioningWorkerService(f.prisma, {} as any, config as any, readonly, {} as any, f.tofu as any);
    const before = new Date(); await worker.process(refresh.id);
    expect(read).toHaveBeenCalledTimes(1);
    expect((await f.prisma.provisionJob.findUnique({ where: { id: refresh.id } }))?.status).toBe('succeeded');
    const queued: any = (await f.prisma.provisionJob.findMany()).find((job: any) => job.status === 'pending')!;
    expect(queued.jobType).toBe('refresh_status');
    expect(queued.availableAt!.getTime()).toBeGreaterThanOrEqual(before.getTime() + 2000);
    expect(await adminQueries.listPendingProvisionJobsQuery(f.prisma, { now: before })).toEqual([]);
    expect((await adminQueries.listPendingProvisionJobsQuery(f.prisma, { now: queued.availableAt })).map(job => job.id)).toEqual([queued.id]);
    expect((readonly as any).inFlight).toBe(0);
  });
});
});
