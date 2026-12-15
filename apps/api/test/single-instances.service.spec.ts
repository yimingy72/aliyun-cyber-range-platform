import type { AdminRepository } from '../src/admin/admin.repository';
import { RangeInstanceNodeActionsService } from '../src/admin/range-instance-node-actions.service';
import { SingleInstanceNetworkService } from '../src/admin/single-instance-network.service';
import { SingleInstanceBatchExecutionService } from '../src/admin/single-instance-batch-execution.service';
import { SingleInstancesService } from '../src/admin/single-instances.service';
import { SystemConfigService } from '../src/admin/system-config.service';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';
import * as tencentResources from '../src/admin/tencent-cloud-resources';
import * as imageCapacity from '../src/admin/aliyun-image-capacity';
import * as openstackScheduler from '../src/provisioning/openstack-flavor-scheduler';

beforeEach(() => jest.spyOn(imageCapacity, 'readAliyunImageSystemDisk').mockImplementation(async (_account, imageId) => ({ imageId, minimumSystemDiskSize: 20, requestId: 'image-request' })));
afterEach(() => jest.restoreAllMocks());

function createLaunchFixture() {
  const repository = createMemoryAdminRepository();
  const account = { provider: 'alibaba_cloud' as const, cloudAccountContextId: 'context-1', accountUid: 'account-1', accountUidResolved: true,
    defaultRegion: 'cn-test', defaultZoneId: 'cn-test-a', accessKeyId: 'synthetic-key', accessKeySecret: 'synthetic-secret', imageImportBucket: 'synthetic-bucket' };
  const image = { id: 'asset-1', enabled: true, visibility: 'platform', provider: account.provider,
    accountUid: account.accountUid, regionId: account.defaultRegion, sourceSnapshotId: 'source-1', imageId: 'm-fixture', displayName: 'Ubuntu', defaultHostName: null };
  const source = { id: 'source-1', isAvailable: true, osType: 'linux', imageId: image.imageId,
    provider: image.provider, accountUid: image.accountUid, regionId: image.regionId };
  jest.spyOn(repository, 'getPlatformImageAssetById').mockImplementation(async () => ({ ...image }) as never);
  jest.spyOn(repository, 'getImageSnapshotById').mockImplementation(async () => ({ ...source }) as never);
  const availability = { exactAvailable: true, matches: [{ instanceTypeId: 'ecs.fixture' }], warning: null };
  const config = { getExecutionAccountContext: jest.fn().mockImplementation(async () => ({ ...account })),
    getInstanceTypeAvailabilityInContext: jest.fn().mockResolvedValue(availability) };
  let inControlLock = false;
  const controlLock = repository.withSingleInstanceControlLock.bind(repository);
  jest.spyOn(repository, 'withSingleInstanceControlLock').mockImplementation(work => controlLock(async () => {
    inControlLock = true;
    try { return await work(); } finally { inControlLock = false; }
  }));
  const profile = { id: 'network-1', provider: account.provider, cloudAccountUid: account.accountUid, regionId: account.defaultRegion,
    zoneId: account.defaultZoneId, vpcId: 'vpc-fixture', vpcCidr: '10.200.0.0/16', vswitchIds: ['vsw-1', 'vsw-2', 'vsw-3'],
    vswitchCidrs: ['10.200.1.0/24', '10.200.2.0/24', '10.200.3.0/24'], securityGroupId: 'sg-fixture' };
  jest.spyOn(repository, 'getSingleInstanceNetworkProfileById').mockResolvedValue(profile as never);
  const network = { ensureDefaultProfile: jest.fn().mockImplementation(async () => {
    expect(inControlLock).toBe(true);
    return profile;
  }), allocateVswitch: SingleInstanceNetworkService.prototype.allocateVswitch };
  const execution = { resolveInstanceAccount: jest.fn().mockResolvedValue(account) };
  const worker = { dispatch: jest.fn() };
  const service = new SingleInstancesService(repository, config as unknown as SystemConfigService,
    network as unknown as SingleInstanceNetworkService, execution as unknown as SingleInstanceBatchExecutionService,
    worker as unknown as ProvisioningWorkerService, {} as RangeInstanceNodeActionsService);
  const input = { name: 'queued-single', platformImageAssetId: image.id, cpu: 2, memory: 2, quantity: 2,
    expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString() };
  const actor = { id: 'user-1', role: 'user' as const, username: 'fixture' };
  return { repository, account, image, source, availability, config, network, worker, service, input, actor };
}

describe('SingleInstancesService', () => {
  it('returns private credentials to the authorized owner and hides class credentials at generic entry points', async () => {
    const f = createLaunchFixture();
    const caller = { ...f.actor, rbacMode: 'enforce' as const, permissions: ['range.credentials.read'] };
    const runtimeCredentials = { host: { username: 'root', password: 'SyntheticPassword123!' } };
    const accessEntry = { hostRole: 'host', publicIp: '203.0.113.10', privateIp: '10.0.0.10', ssh: 'ssh root@203.0.113.10' };
    const single = { instanceMode: 'single' as const, status: 'running' as const, ownerUserId: caller.id, runtimeCredentials, accessEntry };
    const privateInstance = await f.repository.createRangeInstance({ ...single, name: 'Private instance' });
    const classInstance = await f.repository.createRangeInstance({ ...single, name: 'Class instance',
      teachingAttemptId: 'fixture-attempt', teachingPaperItemId: 'fixture-item' });

    await expect(f.service.getAccessById(privateInstance.id, caller)).resolves.toEqual({ id: privateInstance.id, runtimeCredentials, accessEntry });
    await expect(f.service.getAccessById(classInstance.id, caller)).rejects.toThrow('班级或来源不明的实例不能从通用入口读取凭据');
    const { standaloneInstances } = await f.service.list(caller);
    expect(standaloneInstances.find(row => row.id === privateInstance.id)).toMatchObject({ source: 'private', runtimeCredentials, accessEntry });
    expect(standaloneInstances.find(row => row.id === classInstance.id)).toMatchObject({
      source: 'class', runtimeCredentials: null, accessEntry: { publicIp: accessEntry.publicIp, ssh: null },
    });
  });

  it('defaults Alibaba disks to their real image size and rejects an explicit smaller disk before network creation', async () => {
    const f = createLaunchFixture();
    jest.mocked(imageCapacity.readAliyunImageSystemDisk).mockResolvedValue({ imageId: f.image.imageId, minimumSystemDiskSize: 64, requestId: 'image-request' });
    await expect(f.service.launch({ ...f.input, systemDiskSize: 40 }, f.actor.id)).rejects.toThrow('64 GiB');
    expect(f.repository.withSingleInstanceControlLock).not.toHaveBeenCalled();
    expect(f.network.ensureDefaultProfile).not.toHaveBeenCalled();
    expect(await f.repository.listProvisionJobs()).toEqual([]);
    const launched = await f.service.launch(f.input, f.actor.id);
    expect(launched.batch.systemDiskSize).toBe(64);
    expect(launched.instances.every(instance => instance.singleInstanceConfig?.systemDiskSize === 64)).toBe(true);
  });
  it('rejects an excessive Alibaba platform expiry before network preparation or job intake', async () => {
    const f = createLaunchFixture();
    await expect(f.service.launch({ ...f.input, expiresAt: new Date(Date.now() + 1100 * 24 * 60 * 60_000).toISOString() }, f.actor.id)).rejects.toThrow('1095');
    expect(f.network.ensureDefaultProfile).not.toHaveBeenCalled(); expect(f.config.getInstanceTypeAvailabilityInContext).not.toHaveBeenCalled();
    expect(await f.repository.listProvisionJobs()).toEqual([]);
  });
  it('rejects an invalid Alibaba password before network preparation and batch intake', async () => {
    const f = createLaunchFixture();
    await expect(f.service.launch({ ...f.input, password: 'abcdefgh' }, f.actor.id)).rejects.toThrow('密码不符合阿里云 ECS 要求');
    await expect(f.service.launch({ ...f.input, password: 'Abcd 1234!' }, f.actor.id)).rejects.toThrow('不能包含空格');
    await expect(f.service.launch({ ...f.input, password: 'Abcd123中!' }, f.actor.id)).rejects.toThrow('不能包含中文');
    expect(f.network.ensureDefaultProfile).not.toHaveBeenCalled();
    expect(f.config.getInstanceTypeAvailabilityInContext).not.toHaveBeenCalled();
    expect(await f.repository.listProvisionJobs()).toEqual([]);
    expect(await f.repository.listRangeInstances()).toEqual([]);
  });

  it('rejects a Windows password starting with a slash when the image is Windows', async () => {
    const f = createLaunchFixture();
    (f.repository.getImageSnapshotById as jest.Mock).mockResolvedValue({ ...f.source, osType: 'windows', platform: 'Windows Server 2022' });
    await expect(f.service.launch({ ...f.input, password: '/Abcd1234' }, f.actor.id)).rejects.toThrow('Windows 实例密码不能以“/”开头');
    expect(f.network.ensureDefaultProfile).not.toHaveBeenCalled();
  });

  it('accepts a Linux slash password when platform is null and the display name contains Windows', async () => {
    const f = createLaunchFixture();
    f.image.displayName = 'Windows training Ubuntu';
    (f.repository.getImageSnapshotById as jest.Mock).mockResolvedValue({ ...f.source, osType: 'linux', platform: null });

    await expect(f.service.launch({ ...f.input, password: '/Abcd1234' }, f.actor.id)).resolves.toMatchObject({ batch: { quantity: 2 } });
    expect(f.config.getInstanceTypeAvailabilityInContext).toHaveBeenCalled();
    expect(await f.repository.listProvisionJobs()).toHaveLength(2);
    for (const instance of await f.repository.listRangeInstances()) {
      expect(Object.values(instance.runtimeCredentials!)).toEqual([expect.objectContaining({ username: 'root' })]);
    }
  });

  it('accepts compliant passwords and keeps generating random passwords when blank', async () => {
    const f = createLaunchFixture();
    const launched = await f.service.launch({ ...f.input, password: 'Valid1234!' }, f.actor.id);
    expect(launched.batch.quantity).toBe(2);
    const instances = (await f.repository.listRangeInstances()).filter((instance) => instance.singleInstanceBatchId === launched.batch.id);
    expect(instances).toHaveLength(2);
    expect(instances.map((instance) => instance.runtimeCredentials?.['single-ecs-1']?.password ?? instance.runtimeCredentials?.['single-ecs-2']?.password)
      .every((password) => password === 'Valid1234!')).toBe(true);

    const blank = createLaunchFixture();
    const randomLaunched = await blank.service.launch({ ...blank.input }, blank.actor.id);
    const randomInstances = (await blank.repository.listRangeInstances()).filter((instance) => instance.singleInstanceBatchId === randomLaunched.batch.id);
    expect(randomInstances).toHaveLength(2);
    expect(randomInstances.every((instance) => Boolean(instance.runtimeCredentials?.['single-ecs-1']?.password || instance.runtimeCredentials?.['single-ecs-2']?.password))).toBe(true);
  });

  it('prepares cloud/network inputs before committing all members through the transaction repository', async () => {
    const f = createLaunchFixture();
    const transaction = f.repository.withSingleInstanceTransaction.bind(f.repository);
    const writes = ['createSingleInstanceBatch', 'createRangeInstance', 'createProvisionJob', 'updateRangeInstance'] as const;
    const transactionRepository = { ...f.repository,
      createSingleInstanceBatch: jest.fn(f.repository.createSingleInstanceBatch.bind(f.repository)),
      createRangeInstance: jest.fn(f.repository.createRangeInstance.bind(f.repository)),
      createProvisionJob: jest.fn(f.repository.createProvisionJob.bind(f.repository)),
      updateRangeInstance: jest.fn(f.repository.updateRangeInstance.bind(f.repository)) };
    for (const method of writes) {
      jest.spyOn(f.repository, method).mockImplementation(() => { throw new Error('root repository write outside atomic intake'); });
    }
    let inTransaction = false;
    const ensureNetwork = f.network.ensureDefaultProfile.getMockImplementation()!;
    f.network.ensureDefaultProfile.mockImplementation(async () => {
      expect(inTransaction).toBe(false);
      return ensureNetwork();
    });
    f.config.getExecutionAccountContext.mockImplementation(async () => {
      expect(inTransaction).toBe(false);
      return { ...f.account };
    });
    f.config.getInstanceTypeAvailabilityInContext.mockImplementation(async () => {
      expect(inTransaction).toBe(false);
      return f.availability;
    });
    jest.spyOn(f.repository, 'withSingleInstanceTransaction').mockImplementation(work => transaction(async () => {
      expect(f.network.ensureDefaultProfile).toHaveBeenCalledTimes(1);
      inTransaction = true;
      try { return await work(transactionRepository); } finally { inTransaction = false; }
    }));

    const launched = await f.service.launch(f.input, f.actor.id);
    expect(f.repository.withSingleInstanceTransaction).toHaveBeenCalledTimes(1);
    expect(transactionRepository.createSingleInstanceBatch).toHaveBeenCalledTimes(1);
    for (const method of writes.slice(1)) expect(transactionRepository[method]).toHaveBeenCalledTimes(2);
    for (const instance of launched.instances) {
      expect(instance.singleInstanceBatchId).toBe(launched.batch.id);
      expect(instance.status).toBe('pending_create');
      expect(await f.repository.getProvisionJobById(instance.lastJobId!)).toMatchObject({ rangeInstanceId: instance.id, status: 'pending' });
    }
    expect(f.worker.dispatch).not.toHaveBeenCalled();
  });

  it.each(['createRangeInstance', 'createProvisionJob', 'updateRangeInstance'] as const)
  ('rolls back the whole intake when a later %s fails without leaving orphans', async method => {
    const f = createLaunchFixture();
    await f.service.launch(f.input, f.actor.id);
    const snapshot = async () => ({ batches: await f.repository.listSingleInstanceBatchesWithInstances(),
      instances: await f.repository.listRangeInstances(), jobs: await f.repository.listProvisionJobs() });
    const before = await snapshot();
    const original = f.repository[method].bind(f.repository);
    jest.spyOn(f.repository, method).mockImplementationOnce(original as never).mockRejectedValueOnce(new Error('injected later intake failure'));

    await expect(f.service.launch(f.input, f.actor.id)).rejects.toThrow('injected later intake failure');
    expect(await snapshot()).toEqual(before);
    expect(f.worker.dispatch).not.toHaveBeenCalled();
  });

  it('shows a targeted original packed artifact safely through the existing instance getter', async () => {
    const fixture = createLaunchFixture();
    const instance = await fixture.repository.createRangeInstance({ name: 'packed-source', cloudProvider: 'tencent_cloud', instanceMode: 'single', ownerUserId: fixture.actor.id,
      singleInstanceConfig: { cloudAccountContextId: 'context-packed', cloudAccountUid: '123456', regionId: 'ap-shanghai', hostKey: 'host' } as never });
    const artifact = await fixture.repository.createPackedImageArtifact({ cloudProvider: 'tencent_cloud', cloudAccountContextId: 'context-packed', cloudAccountUid: '123456', regionId: 'ap-shanghai',
      ownerUserId: fixture.actor.id, sourceRangeInstanceId: instance.id, sourceHostKey: 'host', sourceInstanceId: 'ins-source', sourceDiskIds: ['disk-source'] });
    await fixture.repository.updatePackedImageArtifact(artifact.id, { status: 'creating', errorMessage: 'private raw legacy error' });
    expect(await fixture.service.getById(instance.id, fixture.actor as never)).toMatchObject({ packedImageArtifacts: [expect.objectContaining({ id: artifact.id, phase: 'unknown', cloudErrorCode: 'UNKNOWN' })] });
    await expect(fixture.service.getById(instance.id, { ...fixture.actor, id: 'foreign' } as never)).rejects.toThrow();
    expect(fixture.config.getExecutionAccountContext).not.toHaveBeenCalled();
  });
  it('checks the original pack source disk snapshot inventory by frozen context without creating or reclassifying resources', async () => {
    const fixture = createLaunchFixture();
    const instance = await fixture.repository.createRangeInstance({ name: 'pending-source', cloudProvider: 'tencent_cloud', instanceMode: 'single', ownerUserId: fixture.actor.id,
      singleInstanceConfig: { cloudAccountContextId: 'context-packed', cloudAccountUid: '123456', regionId: 'ap-shanghai', hostKey: 'host' } as never });
    const artifact = await fixture.repository.createPackedImageArtifact({ cloudProvider: 'tencent_cloud', cloudAccountContextId: 'context-packed', cloudAccountUid: '123456', regionId: 'ap-shanghai',
      ownerUserId: fixture.actor.id, sourceRangeInstanceId: instance.id, sourceHostKey: 'host', sourceInstanceId: 'ins-source', sourceDiskIds: ['disk-source'] });
    (fixture.config as any).getAccountContextById = jest.fn().mockResolvedValue({ provider: 'tencent_cloud', cloudAccountContextId: 'context-packed', accountUid: '123456', accountUidResolved: true,
      defaultRegion: 'ap-shanghai', accessKeyId: 'synthetic-id', accessKeySecret: 'synthetic-secret' });
    const inventory = jest.spyOn(tencentResources, 'describeTencentResourceInventory').mockImplementation(async (_account, _kind, query) => {
      query.onEvidence?.({ provider: 'tencent_cloud', accountUid: '123456', cloudAccountContextId: 'context-packed', regionId: 'ap-shanghai',
        action: 'DescribeSnapshots', requestIds: ['fixture-source-snapshot-read'], observedAt: '2026-10-10T01:02:20Z' });
      return [];
    });
    try {
      expect(await fixture.service.getById(instance.id, fixture.actor as never)).toMatchObject({ packSourceSnapshots: [{ artifactId: artifact.id, status: 'absent', scope: 'original_source_disks', ownership: 'unconfirmed', snapshotIds: [] }] });
      expect(inventory).toHaveBeenCalledWith(expect.objectContaining({ cloudAccountContextId: 'context-packed' }), 'snapshot', { diskIds: ['disk-source'], onEvidence: expect.any(Function) });
      expect(await fixture.service.getById(instance.id, fixture.actor as never)).toMatchObject({ packSourceSnapshots: [{ sourceDisks: [{ sourceDiskId: 'disk-source', status: 'absent', candidateSnapshots: [],
        evidence: [{ requestIds: ['fixture-source-snapshot-read'], action: 'DescribeSnapshots' }] }] }] });
      inventory.mockImplementationOnce(async (_account, _kind, query) => {
        query.onEvidence?.({ provider: 'tencent_cloud', accountUid: '123456', cloudAccountContextId: 'context-packed', regionId: 'ap-shanghai',
          action: 'DescribeSnapshots', requestIds: ['fixture-candidate-read'], observedAt: '2026-10-10T01:02:20Z' });
        return [{ id: 'snap-candidate', createdAt: '2026-10-10 09:02:20' }] as never;
      });
      expect(await fixture.service.getById(instance.id, fixture.actor as never)).toMatchObject({ packSourceSnapshots: [{ status: 'observed', ownership: 'unconfirmed', sourceDisks: [{ candidateSnapshots: [{ snapshotId: 'snap-candidate', createdAt: '2026-10-10 09:02:20' }] }] }] });
      inventory.mockResolvedValueOnce([]);
      expect(await fixture.service.getById(instance.id, fixture.actor as never)).toMatchObject({ packSourceSnapshots: [{ status: 'unverified' }] });
      inventory.mockRejectedValueOnce(new Error('private raw request failure'));
      expect(await fixture.service.getById(instance.id, fixture.actor as never)).toMatchObject({ packSourceSnapshots: [{ status: 'unverified', cloudErrorCode: 'UNKNOWN' }] });
      expect((await fixture.repository.getPackedImageArtifact(artifact.id))?.status).toBe('pending');
    } finally { inventory.mockRestore(); }
  });
  it('rejects a launch whose expiration time is already in the past before preparing cloud resources', async () => {
    const ensureDefaultProfile = jest.fn();
    const service = new SingleInstancesService(
      {} as AdminRepository,
      {} as SystemConfigService,
      { ensureDefaultProfile } as unknown as SingleInstanceNetworkService,
      {} as SingleInstanceBatchExecutionService,
      {} as ProvisioningWorkerService,
      {} as RangeInstanceNodeActionsService,
    );

    await expect(
      service.launch(
        {
          name: 'expired-single',
          platformImageAssetId: 'asset-1',
          cpu: 2,
          memory: 2,
          quantity: 1,
          expiresAt: '2020-01-01T00:00:00.000Z',
        },
        'user-1',
      ),
    ).rejects.toThrow('到期时间');
    expect(ensureDefaultProfile).not.toHaveBeenCalled();
  });

  it('performs slow cloud specification checks outside the intake lock and only queues OpenTofu jobs', async () => {
    const fixture = createLaunchFixture();
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    fixture.config.getInstanceTypeAvailabilityInContext.mockImplementation(async () => { enter(); await gate; return fixture.availability; });
    const launching = fixture.service.launch(fixture.input, fixture.actor.id);
    await entered;
    expect(fixture.repository.withSingleInstanceControlLock).not.toHaveBeenCalled();
    const previous = await fixture.repository.createRangeInstance({ name: 'existing', ownerUserId: fixture.actor.id, instanceMode: 'single', status: 'running' });
    const destroy = await fixture.service.destroy(previous.id, fixture.actor as never);
    expect(destroy.status).toBe('pending');
    expect(fixture.worker.dispatch).not.toHaveBeenCalled();
    release();
    const launched = await launching;
    expect(launched.instances).toHaveLength(2);
    for (const instance of launched.instances) {
      expect(instance.status).toBe('pending_create');
      const persisted = await fixture.repository.getRangeInstanceById(instance.id);
      expect(persisted?.singleInstanceConfig).toEqual(expect.objectContaining({ executionBackend: 'opentofu',
        cloudAccountUid: fixture.account.accountUid, cloudAccountContextId: fixture.account.cloudAccountContextId }));
      expect((await fixture.repository.getProvisionJobById(instance.lastJobId!))?.status).toBe('pending');
    }
    expect(fixture.worker.dispatch).not.toHaveBeenCalled();
  });

  it.each(['cloudAccountContextId', 'accountUid', 'defaultRegion', 'defaultZoneId', 'accessKeyId', 'accessKeySecret', 'imageImportBucket'] as const)
  ('rejects a changed cloud context field %s before preparing a network or recording a batch', async field => {
    const fixture = createLaunchFixture();
    fixture.config.getInstanceTypeAvailabilityInContext.mockImplementation(async () => {
      fixture.account[field] = `changed-${field}`;
      return fixture.availability;
    });
    await expect(fixture.service.launch(fixture.input, fixture.actor.id)).rejects.toThrow('云账号配置');
    expect(fixture.network.ensureDefaultProfile).not.toHaveBeenCalled();
    expect(await fixture.repository.listRangeInstances()).toEqual([]);
    expect(await fixture.repository.listSingleInstanceBatchesWithInstances()).toEqual([]);
  });

  it.each(['image', 'source'] as const)('rechecks %s eligibility after the cloud precheck', async target => {
    const fixture = createLaunchFixture();
    fixture.config.getInstanceTypeAvailabilityInContext.mockImplementation(async () => {
      if (target === 'image') fixture.image.enabled = false;
      else fixture.source.isAvailable = false;
      return fixture.availability;
    });
    await expect(fixture.service.launch(fixture.input, fixture.actor.id)).rejects.toThrow(target === 'image' ? 'not found' : 'exporting');
    expect(fixture.network.ensureDefaultProfile).not.toHaveBeenCalled();
    expect(await fixture.repository.listProvisionJobs()).toEqual([]);
  });

  it('does not enqueue when the expiration passes during first-network preparation', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-10-09T00:00:00Z'));
    try {
      const fixture = createLaunchFixture();
      fixture.input.expiresAt = new Date(Date.now() + 1000).toISOString();
      fixture.network.ensureDefaultProfile.mockImplementationOnce(async () => {
        jest.setSystemTime(new Date(Date.now() + 2000));
        return {};
      });
      await expect(fixture.service.launch(fixture.input, fixture.actor.id)).rejects.toThrow('到期时间');
      expect(await fixture.repository.listProvisionJobs()).toEqual([]);
      expect(await fixture.repository.listSingleInstanceBatchesWithInstances()).toEqual([]);
    } finally { jest.useRealTimers(); }
  });

  it.each(['image', 'source'] as const)('rechecks %s after first-network preparation before recording any jobs', async target => {
    const fixture = createLaunchFixture();
    const prepareNetwork = fixture.network.ensureDefaultProfile.getMockImplementation()!;
    fixture.network.ensureDefaultProfile.mockImplementationOnce(async () => {
      const profile = await prepareNetwork();
      if (target === 'image') fixture.image.enabled = false;
      else fixture.source.isAvailable = false;
      return profile;
    });
    await expect(fixture.service.launch(fixture.input, fixture.actor.id)).rejects.toThrow(target === 'image' ? 'not found' : 'exporting');
    expect(await fixture.repository.listProvisionJobs()).toEqual([]);
    expect(await fixture.repository.listSingleInstanceBatchesWithInstances()).toEqual([]);
  });

  it.each(['single', 'batch'])('blocks %s destruction when all members look running but the OpenTofu create jobs are unfinished', async target => {
    const fixture = createLaunchFixture();
    const launched = await fixture.service.launch(fixture.input, fixture.actor.id);
    for (const member of launched.instances) await fixture.repository.updateRangeInstance(member.id, { status: 'running' });
    const before = await fixture.repository.listProvisionJobs();
    const destruction = target === 'single' ? fixture.service.destroy(launched.instances[0].id, fixture.actor as never)
      : fixture.service.destroyBatch(launched.batch.id, fixture.actor as never);
    await expect(destruction).rejects.toThrow('批次仍在创建');
    expect(await fixture.repository.listProvisionJobs()).toHaveLength(before.length);
  });

  it('blocks an early-ready member destruction while a sibling is still creating', async () => {
    const fixture = createLaunchFixture();
    const launched = await fixture.service.launch(fixture.input, fixture.actor.id);
    await fixture.repository.updateRangeInstance(launched.instances[0].id, { status: 'running' });
    await fixture.repository.updateProvisionJob(launched.instances[0].lastJobId!, { status: 'succeeded' });
    await expect(fixture.service.destroy(launched.instances[0].id, fixture.actor as never)).rejects.toThrow('批次仍在创建');
  });

  it('freezes create retry intent so a restarted worker recovers an early-ready member', async () => {
    const fixture = createLaunchFixture();
    const launched = await fixture.service.launch({ ...fixture.input, quantity: 1 }, fixture.actor.id);
    const member = launched.instances[0];
    await fixture.repository.updateProvisionJob(member.lastJobId!, { status: 'failed' });
    await fixture.repository.updateRangeInstance(member.id, { status: 'create_failed' });
    const retry = await fixture.service.retry(member.id, fixture.actor as never);
    expect(retry.topologySnapshot?.operation).toBe('create');
    expect(retry.topologySnapshot?.scenarioTemplateSpec).toEqual({});
    expect(retry.topologySnapshot?.runtimeCredentials).toBeUndefined();
    await fixture.repository.updateRangeInstance(member.id, { status: 'running',
      accessEntry: { hostRole: 'host', publicIp: '203.0.113.1', privateIp: null, ssh: null } });
    const tofu = { executeCreateBatch: jest.fn(async (items: any[]) => {
      for (const item of items) await fixture.repository.commitSingleInstanceClaim(item.job, { status: 'running' }, { status: 'succeeded' });
    }), executeDestroyBatch: jest.fn() };
    const worker = new ProvisioningWorkerService(fixture.repository, {} as never,
      { getSnapshot: async () => fixture.account } as never, {} as never, {} as never, tofu as never);
    await worker.process(retry.id);
    expect(tofu.executeCreateBatch).toHaveBeenCalledTimes(1);
    expect(tofu.executeDestroyBatch).not.toHaveBeenCalled();
    expect((await fixture.repository.getProvisionJobById(retry.id))?.status).toBe('succeeded');
  });

  it('only queues batch destruction and retries; neither endpoint invokes the API executor', async () => {
    const fixture = createLaunchFixture();
    const launched = await fixture.service.launch(fixture.input, fixture.actor.id);
    for (const member of launched.instances) {
      await fixture.repository.updateRangeInstance(member.id, { status: 'running' });
      await fixture.repository.updateProvisionJob(member.lastJobId!, { status: 'succeeded', finishedAt: new Date() });
    }
    await fixture.service.destroyBatch(launched.batch.id, fixture.actor as never);
    for (const member of launched.instances) {
      const instance = await fixture.repository.getRangeInstanceById(member.id);
      expect(instance?.status).toBe('pending_destroy');
      expect((await fixture.repository.getProvisionJobById(instance!.lastJobId!))?.status).toBe('pending');
    }
    await fixture.repository.updateRangeInstance(launched.instances[0].id, { status: 'destroy_failed' });
    const retry = await fixture.service.retry(launched.instances[0].id, fixture.actor as never);
    expect(retry.status).toBe('pending');
    expect(retry.topologySnapshot?.operation).toBe('destroy');
    expect(fixture.worker.dispatch).not.toHaveBeenCalled();
  });

  it('resolves explicit OpenStack flavorName directly, syncs vcpus/ram/disk, and rejects disabled or undersized flavors', async () => {
    const f = createLaunchFixture();
    const osAccount = {
      ...f.account,
      provider: 'openstack' as const,
      defaultRegion: 'RegionOne',
      defaultZoneId: 'nova',
      providerConfig: {
        authUrl: 'http://127.0.0.1:5000/v3',
        bootFromVolume: false,
      },
    };
    const osImage = {
      ...f.image,
      provider: 'openstack' as const,
      regionId: 'RegionOne',
      imageId: '660e8400-e29b-41d4-a716-446655440010',
    };
    const osSource = {
      ...f.source,
      provider: 'openstack' as const,
      regionId: 'RegionOne',
      imageId: osImage.imageId,
    };
    jest.spyOn(f.repository, 'getPlatformImageAssetById').mockImplementation(async () => ({ ...osImage }) as never);
    jest.spyOn(f.repository, 'getImageSnapshotById').mockImplementation(async () => ({ ...osSource }) as never);
    f.config.getExecutionAccountContext.mockImplementation(async () => ({ ...osAccount }));
    const flavors = [
      { id: 'flv-2c2g-20', name: 'cr.2c2g.20g', vcpus: 2, ram: 2048, disk: 20, disabled: false },
      { id: 'flv-2c2g-40', name: 'cr.2c2g.40g', vcpus: 2, ram: 2048, disk: 40, disabled: false },
      { id: 'flv-disabled', name: 'cr.disabled', vcpus: 4, ram: 4096, disk: 40, disabled: true },
    ];
    const fakeOsClient = {
      listFlavors: jest.fn(async () => flavors),
      getComputeLimits: jest.fn(async () => ({
        maxTotalInstances: 10,
        totalInstancesUsed: 0,
        maxTotalCores: 32,
        totalCoresUsed: 0,
        maxTotalRAMSize: 65536,
        totalRAMUsed: 0,
      })),
      getImage: jest.fn(async () => ({
        id: osImage.imageId,
        name: 'Ubuntu 24.04',
        status: 'active',
        minDisk: 25,
      })),
      getNetworkQuotaDetails: jest.fn(async () => ({
        port: { limit: 50, used: 0, reserved: 0 },
        floatingip: { limit: 10, used: 0, reserved: 0 },
      })),
    };
    jest.spyOn(openstackScheduler, 'createOpenStackClientForProvisioning').mockReturnValue(fakeOsClient as never);
    const selectFlavorsSpy = jest.spyOn(openstackScheduler, 'selectOpenStackHostFlavors');
    jest.spyOn(openstackScheduler, 'assertOpenStackImagesAvailable').mockResolvedValue({
      [osImage.imageId]: {
        imageId: osImage.imageId,
        name: 'Ubuntu 24.04',
        minimumSystemDiskSize: 25,
        isWindows: false,
        image: { id: osImage.imageId, name: 'Ubuntu 24.04', status: 'active', minDisk: 25 } as never,
      },
    });
    jest.spyOn(openstackScheduler, 'assertOpenStackNetworkAndVolumeQuotas').mockResolvedValue(undefined);

    // Disabled flavor is rejected
    await expect(
      f.service.launch({ ...f.input, quantity: 1, flavorName: 'cr.disabled' }, f.actor.id),
    ).rejects.toThrow('不存在或已禁用');

    // Ephemeral flavor with local disk smaller than image minDisk (20 < 25) is rejected
    await expect(
      f.service.launch({ ...f.input, quantity: 1, flavorName: 'cr.2c2g.20g' }, f.actor.id),
    ).rejects.toThrow('25 GiB');

    // Exact flavor cr.2c2g.40g is chosen (NOT cr.2c2g.20g despite same vcpus/ram) and syncs cpu/memory/disk
    const launched = await f.service.launch(
      { ...f.input, cpu: 1, memory: 1, quantity: 1, flavorName: 'cr.2c2g.40g' },
      f.actor.id,
    );
    expect(f.config.getInstanceTypeAvailabilityInContext).not.toHaveBeenCalled();
    expect(launched.batch.cpu).toBe(2);
    expect(launched.batch.memory).toBe(2);
    expect(launched.batch.systemDiskSize).toBe(40);
    expect(launched.instances[0]?.singleInstanceConfig?.resolvedInstanceType).toBe('cr.2c2g.40g');
    expect(selectFlavorsSpy).toHaveBeenCalledWith(
      expect.anything(),
      [expect.objectContaining({ flavorName: 'cr.2c2g.40g', vcpus: 2, memoryGiB: 2, systemDiskGiB: 40 })],
      expect.anything(),
    );

    // bootFromVolume=true must NOT be blocked by a smaller flavor.disk (10 < image minDisk 25)
    const bfvAccount = {
      ...osAccount,
      providerConfig: { ...osAccount.providerConfig, bootFromVolume: true },
    };
    f.config.getExecutionAccountContext.mockImplementation(async () => ({ ...bfvAccount }));
    fakeOsClient.listFlavors.mockResolvedValue([
      { id: 'flv-small', name: 'cr.1c1g.10g', vcpus: 1, ram: 1024, disk: 10, disabled: false },
    ]);
    const bfvLaunched = await f.service.launch(
      { ...f.input, cpu: 1, memory: 1, quantity: 1, flavorName: 'cr.1c1g.10g' },
      f.actor.id,
    );
    expect(bfvLaunched.batch.systemDiskSize).toBe(40);
    expect(bfvLaunched.instances[0]?.singleInstanceConfig?.resolvedInstanceType).toBe('cr.1c1g.10g');
  });

  it('auto-enables BFV and Cinder quota preflight for OpenStack custom disk size (> or < flavor.disk) when Cinder is available', async () => {
    const f = createLaunchFixture();
    const osAccount = {
      ...f.account,
      provider: 'openstack' as const,
      defaultRegion: 'RegionOne',
      defaultZoneId: 'nova',
      providerConfig: {
        authUrl: 'http://127.0.0.1:5000/v3',
        bootFromVolume: false,
      },
    };
    const osImage = {
      ...f.image,
      provider: 'openstack' as const,
      regionId: 'RegionOne',
      imageId: '660e8400-e29b-41d4-a716-446655440011',
    };
    const osSource = {
      ...f.source,
      provider: 'openstack' as const,
      regionId: 'RegionOne',
      imageId: osImage.imageId,
    };
    jest.spyOn(f.repository, 'getPlatformImageAssetById').mockImplementation(async () => ({ ...osImage }) as never);
    jest.spyOn(f.repository, 'getImageSnapshotById').mockImplementation(async () => ({ ...osSource }) as never);
    f.config.getExecutionAccountContext.mockImplementation(async () => ({ ...osAccount }));
    const flavors = [
      { id: 'flv-2c2g', name: 'cr.2c2g', vcpus: 2, ram: 2048, disk: 20, disabled: false },
      { id: 'flv-4c8g', name: 'cr.4c8g', vcpus: 4, ram: 8192, disk: 60, disabled: false },
    ];
    const fakeOsClient = {
      listFlavors: jest.fn(async () => flavors),
      hasService: jest.fn(async (svc: string) => svc === 'volumev3'),
      getComputeLimits: jest.fn(async () => ({
        maxTotalInstances: 10,
        totalInstancesUsed: 0,
        maxTotalCores: 32,
        totalCoresUsed: 0,
        maxTotalRAMSize: 65536,
        totalRAMUsed: 0,
      })),
      getImage: jest.fn(async () => ({
        id: osImage.imageId,
        name: 'Ubuntu 24.04',
        status: 'active',
        minDisk: 10,
      })),
      getNetworkQuotaDetails: jest.fn(async () => ({
        port: { limit: 50, used: 0, reserved: 0 },
        floatingip: { limit: 10, used: 0, reserved: 0 },
      })),
      getVolumeLimits: jest.fn(async () => ({
        maxTotalVolumes: 100,
        totalVolumesUsed: 0,
        maxTotalVolumeGigabytes: 2000,
        totalGigabytesUsed: 0,
      })),
    };
    jest.spyOn(openstackScheduler, 'createOpenStackClientForProvisioning').mockReturnValue(fakeOsClient as never);
    jest.spyOn(openstackScheduler, 'assertOpenStackImagesAvailable').mockResolvedValue({
      [osImage.imageId]: {
        imageId: osImage.imageId,
        name: 'Ubuntu 24.04',
        minimumSystemDiskSize: 10,
        isWindows: false,
        image: { id: osImage.imageId, name: 'Ubuntu 24.04', status: 'active', minDisk: 10 } as never,
      },
    });
    const quotaSpy = jest.spyOn(openstackScheduler, 'assertOpenStackNetworkAndVolumeQuotas').mockResolvedValue(undefined);

    // 1. cr.2c2g (disk 20) + custom 25G -> auto-enables BFV & checks Cinder quota (1 volume, 25 GiB)
    const larger = await f.service.launch(
      { ...f.input, quantity: 1, flavorName: 'cr.2c2g', systemDiskSize: 25 },
      f.actor.id,
    );
    expect(larger.batch.systemDiskSize).toBe(25);
    expect(larger.instances[0]?.singleInstanceConfig?.bootFromVolume).toBe(true);
    expect(quotaSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ volume: { volumes: 1, gigabytes: 25 } }),
      expect.anything(),
    );

    // 2. cr.4c8g (disk 60) + default 20G -> auto-enables BFV & checks Cinder quota (1 volume, 20 GiB)
    const smaller = await f.service.launch(
      { ...f.input, quantity: 1, flavorName: 'cr.4c8g', systemDiskSize: 20 },
      f.actor.id,
    );
    expect(smaller.batch.systemDiskSize).toBe(20);
    expect(smaller.instances[0]?.singleInstanceConfig?.bootFromVolume).toBe(true);
    expect(quotaSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ volume: { volumes: 1, gigabytes: 20 } }),
      expect.anything(),
    );

    // 3. cr.2c2g (disk 20) + 20G -> stays ephemeral (no Cinder volume quota required)
    const exact = await f.service.launch(
      { ...f.input, quantity: 1, flavorName: 'cr.2c2g', systemDiskSize: 20 },
      f.actor.id,
    );
    expect(exact.batch.systemDiskSize).toBe(20);
    expect(exact.instances[0]?.singleInstanceConfig?.bootFromVolume).toBe(false);
    expect(quotaSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ volume: undefined }),
      expect.anything(),
    );
  });
});
