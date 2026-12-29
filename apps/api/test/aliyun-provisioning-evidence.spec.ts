import { readAliyunResourceCloudEvents } from '../src/admin/aliyun-resource-cloud-events';
import { readAliyunResourceConfigTimelines } from '../src/admin/aliyun-resource-config-timeline';
import { OpenTofuRangeProvisioner } from '../src/provisioning/open-tofu-range-provisioner';
import { APPLY_PENDING_FILE } from '../src/provisioning/opentofu-state-evidence';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import { aliyunRangeHostAddress } from '../src/provisioning/range-resource-creation-receipts';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

describe('alibaba-unknown-apply-absence', () => {
const account = { provider: 'alibaba_cloud', accountUid: '100000000001', accountUidResolved: true,
  cloudAccountContextId: 'context-a', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-i', accessKeyId: 'fixture', accessKeySecret: 'fixture' };

const intent = { sourceProvisionJobId: 'source-job', submittedAt: '2026-10-10T12:00:01Z', hostKeys: ['host-a'], eipNames: ['Range-EIP'] };

const source = { id: 'source-job', rangeInstanceId: 'range-a', cloudWorkspaceId: 'workspace-a', jobType: 'create', startedAt: new Date('2026-10-10T12:00:00Z') };

const instance: any = { id: 'range-a', cloudWorkspaceId: 'workspace-a', cloudProvider: 'alibaba_cloud', ownerUserId: 'owner-a', resourceSummary: {
  mode: 'opentofu', vpcId: 'vpc-owned', executionContext: { provider: account.provider, cloudAccountContextId: account.cloudAccountContextId,
    cloudAccountUid: account.accountUid, regionId: account.defaultRegion, zoneId: account.defaultZoneId },
  hostIds: { 'host-a': 'i-owned' }, systemDiskIds: { 'host-a': 'd-owned' }, diskInventoryHostIds: { 'host-a': 'i-owned' },
  diskOwnershipProofs: { 'd-owned': { instanceId: 'i-owned', method: 'persisted' } }, unverifiedDiskIds: {},
} };

const ledger = ['ecs','disk'].map((type,index) => ({ id: 'ledger-' + index, rangeInstanceId: instance.id, cloudProvider: account.provider,
  cloudAccountUid: account.accountUid, regionId: account.defaultRegion, ownerUserId: instance.ownerUserId,
  cloudResourceType: type, cloudResourceId: index ? 'd-owned' : 'i-owned', releasedAt: null }));

function fixture() {
  const repository = {
    listProvisionJobStepLogs: jest.fn().mockResolvedValue([]),
    getProvisionJobById: jest.fn().mockResolvedValue(source),
    listBillingLedgerResources: jest.fn().mockResolvedValue(ledger),
    getRangeInstanceById: jest.fn().mockResolvedValue(null),
  };
  const prisma = {
    provisionJobStepLog: { findMany: (args?: any) => repository.listProvisionJobStepLogs(args?.where?.jobId) },
    provisionJob: { findUnique: (args?: any) => repository.getProvisionJobById(args?.where?.id) },
    billingLedgerResource: { findMany: (args?: any) => repository.listBillingLedgerResources(args?.where ?? {}) },
    rangeInstance: { findUnique: (args?: any) => repository.getRangeInstanceById(args?.where?.id) },
  };
  const worker = new ProvisioningWorkerService(prisma as any, {} as any, {} as any, {} as any, {} as any, {} as any) as any;
  const claim = jest.spyOn(worker,'ownsProvisionJobClaim').mockResolvedValue(true);
  const known = jest.spyOn(worker,'findResidualCloudResources').mockResolvedValue([]);
  const rpc = jest.spyOn(worker, 'performAliyunRpcRequest') as jest.SpyInstance<Promise<unknown>, [{
    action: string;
    parameters: Record<string, string>;
  }]>;
  rpc.mockResolvedValue({ RequestId: 'receipt-1', TotalCount: 0, PageNumber: 1, PageSize: 50, EipAddresses: { EipAddress: [] } });
  return { worker, repository, prisma, claim, known, rpc };
}

afterEach(() => jest.restoreAllMocks());

it('uses two independent tracked-resource and complete regional EIP reads before accepting absence', async () => {
  const { worker, rpc, known } = fixture();
  await worker.verifyAlibabaUnknownApplyAbsent(instance, { id: 'destroy-job' }, account, intent);
  expect(known).toHaveBeenCalledTimes(2);
  expect(known).toHaveBeenCalledWith(instance.resourceSummary,account);
  expect(rpc).toHaveBeenCalledTimes(2);
  expect(rpc.mock.calls[0][0]).toMatchObject({ action: 'DescribeEipAddresses', parameters: { RegionId: 'cn-hangzhou', PageSize: '50', PageNumber: '1' } });
});

it.each(['verified', 'different-host', 'older-submission', 'missing-create-intent'] as const)(
  'requires a matching official absence proof for an ECS stock rejection (%s)', async scenario => {
    const f = fixture();
    const value = structuredClone(instance);
    Object.assign(value.resourceSummary, { hostIds: {}, systemDiskIds: {}, diskInventoryHostIds: {}, diskOwnershipProofs: {} });
    f.repository.listBillingLedgerResources.mockResolvedValue([]);
    f.repository.getProvisionJobById.mockResolvedValue({ ...source, status: 'failed', retryCount: 0 } as typeof source);
    const address = aliyunRangeHostAddress(scenario === 'different-host' ? 'host-b' : 'host-a');
    const rejection = JSON.stringify({ '@module': 'tofu.ui', '@timestamp': scenario === 'older-submission' ? '2026-10-10T12:00:00Z' : '2026-10-10T12:00:02Z',
      type: 'diagnostic', diagnostic: { severity: 'error', address,
        summary: 'Resource alicloud_instance RunInstances Failed\nStatusCode: 403\nCode: OperationDenied.NoStock\nData: '
          + JSON.stringify({ Code: 'OperationDenied.NoStock', HostId: 'ecs.cn-hangzhou.aliyuncs.com', RequestId: 'receipt-stock' }) } });
    f.repository.listProvisionJobStepLogs.mockResolvedValue([{
      jobId: source.id, cloudWorkspaceId: source.cloudWorkspaceId, stepName: 'tofu_apply', status: 'failed',
      startedAt: source.startedAt, finishedAt: new Date('2026-10-10T12:00:03Z'), stdoutExcerpt: rejection,
    }]);
    const requested = { ...intent, newHostKeys: scenario === 'missing-create-intent' ? [] : ['host-a'] };
    const proof = f.worker.verifyAlibabaUnknownApplyAbsent(value, { id: 'destroy-job' }, account, requested);
    if (scenario === 'verified') {
      await expect(proof).resolves.toBeUndefined();
      expect(f.known).toHaveBeenCalledTimes(2);
      expect(f.rpc).toHaveBeenCalledTimes(2);
    } else {
      await expect(proof).rejects.toThrow('no definitive creation rejection evidence');
      expect(f.known).not.toHaveBeenCalled();
    }
  },
);

it.each(['foreign-account','foreign-source','missing-disk','invalid-time','missing-ledger'])('fails closed before cloud queries for %s', async scenario => {
  const f = fixture(); const value = structuredClone(instance); const submitted = { ...intent };
  if (scenario === 'foreign-account') value.resourceSummary.executionContext.cloudAccountUid = 'other';
  if (scenario === 'foreign-source') f.repository.getProvisionJobById.mockResolvedValue({ ...source, cloudWorkspaceId: 'other' });
  if (scenario === 'missing-disk') delete value.resourceSummary.diskInventoryHostIds['host-a'];
  if (scenario === 'invalid-time') submitted.submittedAt = 'invalid';
  if (scenario === 'missing-ledger') f.repository.listBillingLedgerResources.mockResolvedValue([]);
  await expect(f.worker.verifyAlibabaUnknownApplyAbsent(value, {}, account, submitted)).rejects.toThrow(/Alibaba (?:unknown apply|missing hosts)/);
  expect(f.known).not.toHaveBeenCalled(); expect(f.rpc).not.toHaveBeenCalled();
});

it.each(['named-untagged-eip','tagged-eip','incomplete-page','missing-receipt','remaining-disk','lost-claim'])('preserves recovery for %s', async scenario => {
  const f = fixture();
  if (scenario === 'named-untagged-eip' || scenario === 'tagged-eip') f.rpc.mockResolvedValue({ RequestId: 'receipt-1', TotalCount: 1, PageNumber: 1, PageSize: 50,
    EipAddresses: { EipAddress: [{ AllocationId: 'eip-hidden', Name: scenario === 'named-untagged-eip' ? 'Range-EIP' : 'Other',
      Tags: { Tag: scenario === 'tagged-eip' ? [{ Key: 'RangeInstanceId', Value: instance.id }] : [] } }] } });
  if (scenario === 'incomplete-page') f.rpc.mockResolvedValue({ RequestId: 'receipt-1', TotalCount: 1, PageNumber: 1, PageSize: 50, EipAddresses: { EipAddress: [] } });
  if (scenario === 'missing-receipt') f.rpc.mockResolvedValue({ TotalCount: 0, PageNumber: 1, PageSize: 50, EipAddresses: { EipAddress: [] } });
  if (scenario === 'remaining-disk') f.known.mockResolvedValue(['disk:d-owned']);
  if (scenario === 'lost-claim') f.claim.mockResolvedValue(false);
  await expect(f.worker.verifyAlibabaUnknownApplyAbsent(instance, {}, account, intent)).rejects.toThrow();
});

describe('Alibaba private IP rejection during the original create', () => {
  function rejectedCreate() {
    const f = fixture();
    const target = structuredClone(instance);
    const original = { ...source, status: 'failed', retryCount: 0 };
    const submitted = { ...intent, hostKeys: [...intent.hostKeys, 'host-b'] };
    const failedApply = {
      jobId: original.id, cloudWorkspaceId: original.cloudWorkspaceId, stepName: 'tofu_apply', status: 'failed',
      startedAt: original.startedAt, finishedAt: new Date('2026-10-10T12:00:03Z'),
      stdoutExcerpt: '… SDKError: Code: InvalidPrivateIpAddress.Duplicated\\nMessage: The specified private IP address is duplicated.',
    };
    const empty = { RequestId: 'cloud-read', TotalCount: 0, PageNumber: 1, PageSize: 100 };
    f.repository.getProvisionJobById.mockResolvedValue(original);
    f.repository.listProvisionJobStepLogs.mockResolvedValue([failedApply]);
    f.rpc.mockImplementation(async ({ action }: { action: string }) => {
      if (action === 'DescribeInstances') return { ...empty, Instances: { Instance: [] } };
      if (action === 'DescribeDisks') return { ...empty, Disks: { Disk: [] } };
      return { ...empty, PageSize: 50, EipAddresses: { EipAddress: [] } };
    });
    const run = (job = { id: 'destroy-job', startedAt: new Date() }) =>
      f.worker.verifyAlibabaUnknownApplyAbsent(target, job, account, submitted);
    return { ...f, target, original, submitted, failedApply, run };
  }

  it.each(['automatic compensation', 'later destroy retry'])('verifies scoped compute and network absence during %s', async operation => {
    const f = rejectedCreate();
    if (operation === 'automatic compensation') f.original.status = 'running';
    await expect(f.run(operation === 'automatic compensation' ? f.original : undefined)).resolves.toBeUndefined();
    expect(f.known).toHaveBeenCalledTimes(2);
    for (const action of ['DescribeInstances', 'DescribeDisks']) {
      const requests = f.rpc.mock.calls.filter(([request]) => request.action === action);
      expect(requests).toHaveLength(2);
      for (const [request] of requests) expect(request.parameters).toEqual({
        RegionId: account.defaultRegion, 'Tag.1.Key': 'RangeInstanceId', 'Tag.1.Value': instance.id, PageNumber: '1', PageSize: '100',
      });
    }
    expect(f.rpc.mock.calls.filter(([request]) => request.action === 'DescribeEipAddresses')).toHaveLength(2);
  });

  it.each(['unrelated job log', 'stale failed step', 'different provider error', 'several missing hosts', 'partial host inventory', 'another active claim'])
  ('keeps recovery pending without original rejection evidence: %s', async scenario => {
    const f = rejectedCreate();
    if (scenario === 'unrelated job log') f.failedApply.jobId = 'another-job';
    if (scenario === 'stale failed step') f.failedApply.finishedAt = f.original.startedAt;
    if (scenario === 'different provider error') f.failedApply.stdoutExcerpt = 'Code: InvalidPrivateIpAddress.Duplicated.Unknown';
    if (scenario === 'several missing hosts') f.submitted.hostKeys.push('host-c');
    if (scenario === 'partial host inventory') f.target.resourceSummary.diskInventoryHostIds['host-b'] = 'i-unconfirmed';
    if (scenario === 'another active claim') f.original.status = 'running';
    await expect(f.run()).rejects.toThrow('no definitive creation rejection evidence');
    expect(f.rpc).not.toHaveBeenCalled();
  });

  it.each(['live ECS', 'live disk', 'incomplete disk response'])('refuses to close recovery with %s', async scenario => {
    const f = rejectedCreate();
    const empty = { RequestId: 'cloud-read', TotalCount: 0, PageNumber: 1, PageSize: 100 };
    f.rpc.mockImplementation(async ({ action }: { action: string }) => {
      if (action === 'DescribeInstances') return scenario === 'live ECS'
        ? { ...empty, TotalCount: 1, Instances: { Instance: [{ InstanceId: 'i-unrecorded' }] } }
        : { ...empty, Instances: { Instance: [] } };
      return scenario === 'live disk'
        ? { ...empty, TotalCount: 1, Disks: { Disk: [{ DiskId: 'd-unrecorded' }] } }
        : { ...empty, NextToken: 'unknown-page', Disks: { Disk: [] } };
    });
    await expect(f.run()).rejects.toThrow('verification response is incomplete or contains unexpected resource identities');
    expect(f.known).toHaveBeenCalledTimes(1);
  });
});

function concurrentRangesFixture() {
  const f = fixture();
  const other: any = { ...structuredClone(instance), id: 'range-b', ownerUserId: 'owner-b', status: 'running', resourceSummary: {
    mode: 'opentofu', executionContext: { ...instance.resourceSummary.executionContext, zoneId: 'cn-hangzhou-k' },
    vpcId: 'vpc-other', eipAllocationIds: { shared: 'eip-other' }, hostIds: { 'host-b': 'i-other' },
  } };
  const birth: any = { ...source, id: 'birth-b', rangeInstanceId: other.id };
  const update: any = { ...birth, id: 'update-b', jobType: 'update', topologySnapshot: { operation: 'update' } };
  const ownedLedger: any = { ...ledger[0], id: 'other-ledger', cloudWorkspaceId: instance.cloudWorkspaceId,
    rangeInstanceId: other.id, cloudResourceType: 'eip', cloudResourceId: 'eip-other', ownerUserId: other.ownerUserId,
    billingScope: 'user', sourceProvisionJobId: birth.id };
  const values: Record<string, string> = { CreatedBy: 'cyber-range-platform', PlatformManaged: 'true', CloudProvider: account.provider,
    CloudAccountUid: account.accountUid, CloudAccountContextId: account.cloudAccountContextId, PlatformResourceType: 'eip',
    PlatformScope: 'user', PlatformUserId: other.ownerUserId, RangeInstanceId: other.id, range_instance_id: other.id,
    PlatformCreateJobId: update.id };
  const row = { AllocationId: 'eip-other', Name: '共享-SNAT-EIP', RegionId: account.defaultRegion,
    Tags: { Tag: Object.entries(values).map(([Key, Value]) => ({ Key, Value })) } };
  f.repository.getRangeInstanceById.mockImplementation(async id => id === other.id ? other : null);
  f.repository.listBillingLedgerResources.mockImplementation(async filter => filter.rangeInstanceId === other.id ? [ownedLedger] : ledger);
  f.repository.getProvisionJobById.mockImplementation(async id => id === birth.id ? birth : id === update.id ? update : source);
  f.rpc.mockResolvedValue({ RequestId: 'receipt-other', TotalCount: 1, PageNumber: 1, PageSize: 50, EipAddresses: { EipAddress: [row] } });
  return { ...f, other, birth, update, ownedLedger, row, submitted: { ...intent, eipNames: [row.Name] } };
}

it('excludes an independently recorded namesake in another user range, including a different zone and later update tags', async () => {
  const f = concurrentRangesFixture();
  const unchanged = structuredClone({ other: f.other, ledger: f.ownedLedger, birth: f.birth, update: f.update });
  await f.worker.verifyAlibabaUnknownApplyAbsent(instance, { id: 'destroy-job' }, account, f.submitted);
  expect(f.rpc).toHaveBeenCalledTimes(2);
  f.rpc.mock.calls.forEach(([request]) => expect(request).toMatchObject({ action: 'DescribeEipAddresses' }));
  expect({ other: f.other, ledger: f.ownedLedger, birth: f.birth, update: f.update }).toEqual(unchanged);
});

it.each(['tracked-id', 'ledger-only-id', 'current-range-tag', 'conflicting-alias', 'missing-range', 'foreign-workspace', 'foreign-account', 'foreign-region',
  'wrong-context-tag', 'wrong-owner-tag', 'wrong-type-tag', 'missing-ledger', 'released-ledger', 'wrong-ledger-owner', 'foreign-ledger-workspace',
  'wrong-birth-range', 'destroy-birth', 'wrong-tag-job', 'duplicate-range-tag'])('does not accept an unproven namesake: %s', async scenario => {
  const f = concurrentRangesFixture(); const value = structuredClone(instance);
  const tag = (key: string) => f.row.Tags.Tag.find(item => item.Key === key)!;
  if (scenario === 'tracked-id') value.resourceSummary.eipAllocationIds = { owned: f.row.AllocationId };
  if (scenario === 'tracked-id' || scenario === 'ledger-only-id') f.repository.listBillingLedgerResources.mockImplementation(async filter => filter.rangeInstanceId === instance.id
    ? [...ledger, { ...ledger[0], cloudResourceType: 'eip', cloudResourceId: f.row.AllocationId }] : [f.ownedLedger]);
  if (scenario === 'current-range-tag') tag('RangeInstanceId').Value = instance.id;
  if (scenario === 'conflicting-alias') tag('range_instance_id').Value = instance.id;
  if (scenario === 'missing-range') f.repository.getRangeInstanceById.mockResolvedValue(null);
  if (scenario === 'foreign-workspace') f.other.cloudWorkspaceId = 'workspace-foreign';
  if (scenario === 'foreign-account') f.other.resourceSummary.executionContext.cloudAccountUid = 'foreign';
  if (scenario === 'foreign-region') f.other.resourceSummary.executionContext.regionId = 'cn-beijing';
  if (scenario === 'wrong-context-tag') tag('CloudAccountContextId').Value = 'foreign';
  if (scenario === 'wrong-owner-tag') tag('PlatformUserId').Value = 'foreign';
  if (scenario === 'wrong-type-tag') tag('PlatformResourceType').Value = 'disk';
  if (scenario === 'missing-ledger') f.repository.listBillingLedgerResources.mockImplementation(async filter => filter.rangeInstanceId === instance.id ? ledger : []);
  if (scenario === 'released-ledger') f.ownedLedger.releasedAt = new Date();
  if (scenario === 'wrong-ledger-owner') f.ownedLedger.ownerUserId = 'foreign';
  if (scenario === 'foreign-ledger-workspace') f.ownedLedger.cloudWorkspaceId = 'workspace-foreign';
  if (scenario === 'wrong-birth-range') f.birth.rangeInstanceId = 'foreign';
  if (scenario === 'destroy-birth') f.birth.jobType = 'destroy';
  if (scenario === 'wrong-tag-job') f.update.cloudWorkspaceId = 'workspace-foreign';
  if (scenario === 'duplicate-range-tag') f.row.Tags.Tag.push({ Key: 'RangeInstanceId', Value: instance.id });
  await expect(f.worker.verifyAlibabaUnknownApplyAbsent(value, { id: 'destroy-job' }, account, f.submitted)).rejects.toThrow();
  expect(f.rpc).toHaveBeenCalledTimes(1);
  f.rpc.mock.calls.forEach(([request]) => expect(request).toMatchObject({ action: 'DescribeEipAddresses' }));
});

it('rechecks ownership on the second cloud receipt instead of trusting the first namesake proof', async () => {
  const f = concurrentRangesFixture();
  f.repository.getRangeInstanceById.mockResolvedValueOnce(f.other).mockResolvedValueOnce(null);
  await expect(f.worker.verifyAlibabaUnknownApplyAbsent(instance, { id: 'destroy-job' }, account, f.submitted)).rejects.toThrow('EIP candidate remains');
  expect(f.rpc).toHaveBeenCalledTimes(2);
});

describe('unresolved Alibaba apply marker lifecycle', () => {
  async function setup(target = instance, sourceJob = source) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(),'alibaba-absence-'));
    const pending = { version: 1, addresses: ['module.range.alicloud_forward_entry.entries["missing"]'], createAddresses: ['module.range.alicloud_forward_entry.entries["missing"]'],
      priorLineage: 'original-lineage', priorIds: {}, submittedAt: intent.submittedAt, sourceProvisionJobId: sourceJob.id };
    await fs.writeFile(path.join(dir,APPLY_PENDING_FILE),JSON.stringify(pending));
    await fs.writeFile(path.join(dir,'terraform.tfstate'),JSON.stringify({ version: 4, lineage: 'original-lineage', serial: 7, resources: [] }));
    const vars = path.join(dir,'range.auto.tfvars.json');
    await fs.writeFile(vars,JSON.stringify({ resource_name_prefix: `range-${target.id.slice(0, 9)}`, zone_id: account.defaultZoneId, hosts: Object.keys(target.resourceSummary.hostIds).map(key => ({ key })), eips: [{ name: 'Range EIP' }],
      tags: { CloudProvider: account.provider, CreatedBy: 'cyber-range-platform', PlatformManaged: 'true', RangeInstanceId: target.id, range_instance_id: target.id,
        CloudAccountUid: account.accountUid, CloudAccountContextId: account.cloudAccountContextId, PlatformCreateJobId: sourceJob.id, PlatformScope: 'user', PlatformUserId: target.ownerUserId } }));
    const runner = { init: jest.fn().mockResolvedValue({ stdout: '', stderr: '' }), destroy: jest.fn().mockResolvedValue({ stdout: '', stderr: '' }),
      validate: jest.fn(), plan: jest.fn(), apply: jest.fn(), output: jest.fn(), showPlan: jest.fn() };
    const provisioner = new OpenTofuRangeProvisioner({ runner, env: {} }) as any;
    jest.spyOn(provisioner,'prepareDestroyWorkspace').mockResolvedValue({ workspaceDir: dir, varsFilePath: vars, runnerEnv: {} });
    const input = { rangeInstanceId: target.id, templateModulePath: 'infra/opentofu/modules/alicloud-enterprise-range', allocatedCidr: null,
      runtimeConfig: account, billingTags: { PlatformScope: 'user', PlatformUserId: target.ownerUserId } };
    return { dir, vars, pending, runner, provisioner, input };
  }
  it('keeps the marker if independent proof is missing or fails; clears only after proof and verified empty state', async () => {
    const f = await setup();
    try {
      await expect(f.provisioner.destroy(f.input)).rejects.toThrow('outcome is unknown');
      expect(JSON.parse(await fs.readFile(path.join(f.dir,APPLY_PENDING_FILE),'utf8'))).toEqual(f.pending);
      const proof = jest.fn().mockRejectedValueOnce(new Error('tracked disk remains')).mockResolvedValueOnce(undefined);
      await expect(f.provisioner.destroy({ ...f.input, verifyUnresolvedApplyAbsence: proof })).rejects.toThrow('tracked disk remains');
      expect(await fs.stat(path.join(f.dir,APPLY_PENDING_FILE))).toBeTruthy();
      await f.provisioner.destroy({ ...f.input, verifyUnresolvedApplyAbsence: proof });
      expect(proof).toHaveBeenLastCalledWith(intent);
      await expect(fs.stat(path.join(f.dir,APPLY_PENDING_FILE))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await fs.rm(f.dir,{ recursive:true,force:true }); }
  });
  it('does not erase a different pending generation created during absence verification', async () => {
    const f = await setup();
    try {
      const proof = async () => fs.writeFile(path.join(f.dir,APPLY_PENDING_FILE),JSON.stringify({ ...f.pending, sourceProvisionJobId: 'later-job' }));
      await expect(f.provisioner.destroy({ ...f.input, verifyUnresolvedApplyAbsence: proof })).rejects.toThrow('generation changed');
      expect(JSON.parse(await fs.readFile(path.join(f.dir,APPLY_PENDING_FILE),'utf8')).sourceProvisionJobId).toBe('later-job');
    } finally { await fs.rm(f.dir,{ recursive:true,force:true }); }
  });
  it('finishes two concurrent cleanup attempts without modifying a third running range with the same EIP name', async () => {
    const otherCleanup = { ...structuredClone(instance), id: 'range-c', ownerUserId: 'owner-c' };
    otherCleanup.resourceSummary.hostIds = { 'host-c': 'i-cleanup-c' };
    otherCleanup.resourceSummary.systemDiskIds = { 'host-c': 'd-cleanup-c' };
    otherCleanup.resourceSummary.diskInventoryHostIds = { 'host-c': 'i-cleanup-c' };
    otherCleanup.resourceSummary.diskOwnershipProofs = { 'd-cleanup-c': { instanceId: 'i-cleanup-c', method: 'persisted' } };
    const sourceC = { ...source, id: 'source-c', rangeInstanceId: otherCleanup.id };
    const first = await setup(); const second = await setup(otherCleanup, sourceC);
    const f = concurrentRangesFixture();
    const ledgerC = ledger.map((entry, index) => ({ ...entry, id: `ledger-c-${index}`, rangeInstanceId: otherCleanup.id,
      ownerUserId: otherCleanup.ownerUserId, cloudResourceId: index ? 'd-cleanup-c' : 'i-cleanup-c' }));
    f.repository.listBillingLedgerResources.mockImplementation(async filter => filter.rangeInstanceId === f.other.id ? [f.ownedLedger]
      : filter.rangeInstanceId === otherCleanup.id ? ledgerC : ledger);
    f.repository.getProvisionJobById.mockImplementation(async id => id === f.birth.id ? f.birth : id === f.update.id ? f.update
      : id === sourceC.id ? sourceC : source);
    const third = structuredClone({ instance: f.other, ledger: f.ownedLedger, row: f.row });
    try {
      for (const current of [first, second]) {
        const vars = JSON.parse(await fs.readFile(current.vars, 'utf8'));
        vars.eips = [{ name: '共享 SNAT EIP' }];
        await fs.writeFile(current.vars, JSON.stringify(vars));
      }
      await Promise.all([first, second].map(current => current.provisioner.destroy({ ...current.input,
        verifyUnresolvedApplyAbsence: (submitted: typeof intent) => f.worker.verifyAlibabaUnknownApplyAbsent(current === first ? instance : otherCleanup,
          { id: current.dir }, account, submitted) })));
      for (const current of [first, second]) {
        await expect(fs.stat(path.join(current.dir, APPLY_PENDING_FILE))).rejects.toMatchObject({ code: 'ENOENT' });
        expect(current.runner.destroy).toHaveBeenCalledWith(expect.objectContaining({ workspaceDir: current.dir, varsFilePath: current.vars }));
      }
      expect(f.rpc).toHaveBeenCalledTimes(4);
      f.rpc.mock.calls.forEach(([request]) => expect(request).toMatchObject({ action: 'DescribeEipAddresses' }));
      expect({ instance: f.other, ledger: f.ownedLedger, row: f.row }).toEqual(third);
    } finally {
      await Promise.all([first, second].map(current => fs.rm(current.dir, { recursive: true, force: true })));
    }
  });
  it('accepts the actual Alibaba shortened prefix while still binding the full range ID tags', async () => {
    const f = await setup();
    try {
      const rangeId = 'cmv2hfnqo002hog2uwyo4kn8f';
      const variables = JSON.parse(await fs.readFile(f.vars,'utf8'));
      variables.resource_name_prefix = 'range-cmv2hfnqo';
      variables.tags.RangeInstanceId = rangeId;
      variables.tags.range_instance_id = rangeId;
      await fs.writeFile(f.vars,JSON.stringify(variables));
      const proof = jest.fn().mockResolvedValue(undefined);
      await f.provisioner.destroy({ ...f.input, rangeInstanceId: rangeId, verifyUnresolvedApplyAbsence: proof });
      expect(proof).toHaveBeenCalledWith(intent);
      await expect(fs.stat(path.join(f.dir,APPLY_PENDING_FILE))).rejects.toMatchObject({ code:'ENOENT' });
    } finally { await fs.rm(f.dir,{recursive:true,force:true}); }
  });
  it.each(['range-a','range-other','wrong-full-id-tag'])('rejects foreign or non-rendered Alibaba identity %s before independent proof', async mismatch => {
    const f = await setup();
    try {
      const variables = JSON.parse(await fs.readFile(f.vars,'utf8'));
      if (mismatch === 'wrong-full-id-tag') variables.tags.range_instance_id = 'range-other';
      else variables.resource_name_prefix = mismatch;
      await fs.writeFile(f.vars,JSON.stringify(variables));
      const proof = jest.fn().mockResolvedValue(undefined);
      await expect(f.provisioner.destroy({ ...f.input, verifyUnresolvedApplyAbsence: proof })).rejects.toThrow('intent differs');
      expect(proof).not.toHaveBeenCalled();
      expect(await fs.stat(path.join(f.dir,APPLY_PENDING_FILE))).toBeTruthy();
    } finally { await fs.rm(f.dir,{recursive:true,force:true}); }
  });
  it.each(['foreign-lineage','rewound-serial'])('blocks %s before cloud destruction or clearing the pending marker',async scenario=>{
    const f=await setup();
    try {
      const pending={...f.pending,priorLineage:scenario==='foreign-lineage'?'foreign-ancestor':f.pending.priorLineage,priorSerial:scenario==='rewound-serial'?8:7};
      await fs.writeFile(path.join(f.dir,APPLY_PENDING_FILE),JSON.stringify(pending));
      const proof=jest.fn().mockResolvedValue(undefined);
      await expect(f.provisioner.destroy({...f.input,verifyUnresolvedApplyAbsence:proof})).rejects.toThrow('ancestor state');
      expect(f.runner.destroy).not.toHaveBeenCalled();expect(proof).not.toHaveBeenCalled();
      expect(JSON.parse(await fs.readFile(path.join(f.dir,APPLY_PENDING_FILE),'utf8'))).toEqual(pending);
    } finally {await fs.rm(f.dir,{recursive:true,force:true});}
  });
});
});

describe('aliyun-destroy-absence-receipts', () => {
const account = { provider: 'alibaba_cloud', accountUid: '100000000001', accountUidResolved: true,
  cloudAccountContextId: 'context-a', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h', accessKeyId: 'fake', accessKeySecret: 'fake' };

const summary = { mode: 'opentofu', vpcId: 'vpc-owned', subnetIds: { primary: 'vsw-owned' }, executionContext: {
  provider: account.provider, cloudAccountUid: account.accountUid, cloudAccountContextId: account.cloudAccountContextId,
  regionId: account.defaultRegion, zoneId: account.defaultZoneId } };

const receipt = (Code: string, RequestId = 'request-owned') => ({ Code, RequestId, Message: 'private token must not appear' });

function fixture(handler: (action: string, request: URL) => { status: number; body: unknown }) {
  const repository = { updateBillingLedgerResource: jest.fn() };
  const worker = new ProvisioningWorkerService(repository as never, {} as never, {} as never, {} as never, {} as never, {} as never) as any;
  const query = jest.spyOn(global, 'fetch').mockImplementation(async url => {
    const request = new URL(String(url));
    const { status, body } = handler(request.searchParams.get('Action')!, request);
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  });
  return { worker, repository, query };
}

afterEach(() => jest.restoreAllMocks());

it.each([[400, 'Forbidden.VpcNotFound'], [404, 'InvalidVpcId.NotFound']])('accepts only documented exact VPC missing receipt %s/%s in the original inventory context', async (status, code) => {
  const { worker, query, repository } = fixture((action, request) => {
    expect(request.searchParams.get('RegionId')).toBe(account.defaultRegion);
    if (action === 'DescribeVpcAttribute') { expect(request.searchParams.get('VpcId')).toBe(summary.vpcId); return { status: Number(status), body: receipt(String(code)) }; }
    expect(action).toBe('DescribeVSwitches'); expect(request.searchParams.get('VSwitchId')).toBe('vsw-owned');
    expect(request.searchParams.get('PageSize')).toBe('50');
    expect(request.searchParams.has('VpcId')).toBe(false);
    return { status: 404, body: receipt('InvalidVSwitchId.NotFound') };
  });
  await expect(worker.findResidualCloudResources(summary, account)).resolves.toEqual([]);
  expect(query).toHaveBeenCalledTimes(2);
  expect(repository.updateBillingLedgerResource).not.toHaveBeenCalled();
});

it.each(['provider', 'accountUid', 'cloudAccountContextId', 'defaultRegion', 'defaultZoneId', 'accountUidResolved'])('does not accept missing-ID receipts after frozen %s changes', async field => {
  const { worker } = fixture(() => ({ status: 400, body: receipt('Forbidden.VpcNotFound') }));
  const other = { ...account, [field]: field === 'accountUidResolved' ? false : 'other' };
  await expect(worker.findResidualCloudResources(summary, other)).rejects.toThrow();
});

it.each([
  [400, 'InvalidVpcId.NotFound', 'request-owned'], [403, 'Forbidden.VpcNotFound', 'request-owned'],
  [400, 'Forbidden.RAM', 'request-owned'], [400, 'InvalidAccount.NotFound', 'request-owned'],
  [404, 'InvalidRegionId.NotFound', 'request-owned'], [400, 'Forbidden.VpcNotFound', ''],
  [400, 'Forbidden.VpcNotFound', 'request\nprivate'], [200, 'Forbidden.VpcNotFound', 'request-owned'],
  [400, 'raw\nprivate token', 'request-owned'],
])('keeps failed verification for unapproved status/code/receipt %j %j %j', async (status, code, requestId) => {
  const { worker } = fixture(() => ({ status: Number(status), body: receipt(String(code), String(requestId)) }));
  let failure: Error | null = null;
  try { await worker.findResidualCloudResources(summary, account); } catch (error) { failure = error as Error; }
  expect(failure).toBeInstanceOf(Error); expect(failure!.message).not.toMatch(/private|token/);
});

it('requires recorded exact inventory and rejects missing-context or malformed IDs', async () => {
  const { worker } = fixture(() => ({ status: 400, body: receipt('Forbidden.VpcNotFound') }));
  await expect(worker.findResidualCloudResources({ ...summary, executionContext: undefined }, account)).rejects.toThrow();
  await expect(worker.findResidualCloudResources({ ...summary, vpcId: 'invalid' }, account)).rejects.toThrow();
});

it.each([{ VpcId: 'vpc-other' }, { RegionId: 'cn-shanghai' }, { RegionId: null }, { RequestId: '' }, { RequestId: 'raw\nprivate' }])('rejects conflicting success receipt %j', async extra => {
  const { worker } = fixture(() => ({ status: 200, body: { RequestId: 'request-owned', VpcId: summary.vpcId, RegionId: account.defaultRegion, ...extra } }));
  await expect(worker.findResidualCloudResources(summary, account)).rejects.toThrow('unexpected resource identity');
});

function vpcPage(total: number, rows: unknown[], pageNumber = 1) {
  return { RequestId: 'request-vpcs', PageNumber: pageNumber, PageSize: 50, TotalCount: total, Vpcs: { Vpc: rows } };
}

const emptyAttribute = { RequestId: 'request-empty-vpc', VpcId: '', RegionId: '' };

it.each(['', undefined])('proves absence after an empty Attribute only with two complete stable region inventories: %j', async VpcId => {
  const { worker, query } = fixture((action, request) => {
    if (action === 'DescribeVpcAttribute') return { status: 200, body: { ...emptyAttribute, VpcId } };
    expect(action).toBe('DescribeVpcs'); expect(request.searchParams.get('RegionId')).toBe(account.defaultRegion);
    expect(request.searchParams.get('PageSize')).toBe('50'); expect(request.searchParams.get('PageNumber')).toBe('1');
    expect(request.searchParams.has('VpcId')).toBe(false); expect(request.searchParams.has('VpcName')).toBe(false);
    expect([...request.searchParams.keys()].some(key => key.startsWith('Tag.'))).toBe(false);
    expect(['true', 'false']).toContain(request.searchParams.get('IsDefault'));
    return { status: 200, body: vpcPage(0, []) };
  });
  await expect(worker.findResidualCloudResources({ ...summary, subnetIds: {} }, account)).resolves.toEqual([]);
  expect(query).toHaveBeenCalledTimes(5);
});

it.each(['context', 'uid', 'region', 'provider', 'resolved', 'invalid-id'])('does not enumerate an unfrozen %s source after an empty Attribute', async mismatch => {
  const { worker, query } = fixture(() => ({ status: 200, body: emptyAttribute }));
  const original = { ...account };
  if (mismatch === 'context') original.cloudAccountContextId = 'other';
  if (mismatch === 'uid') original.accountUid = 'other';
  if (mismatch === 'region') original.defaultRegion = 'cn-shanghai';
  if (mismatch === 'provider') original.provider = 'other';
  if (mismatch === 'resolved') original.accountUidResolved = false;
  await expect(worker.findResidualCloudResources({ ...summary, vpcId: mismatch === 'invalid-id' ? 'invalid' : summary.vpcId, subnetIds: {} }, original)).rejects.toThrow('unexpected resource identity');
  expect(query).toHaveBeenCalledTimes(1);
});

it('finds a recorded VPC on a later non-default page instead of falsely releasing its ledger', async () => {
  const rows = Array.from({ length: 50 }, (_, index) => ({ VpcId: `vpc-other${index}`, RegionId: account.defaultRegion }));
  const { worker, query, repository } = fixture((action, request) => {
    if (action === 'DescribeVpcAttribute') return { status: 200, body: emptyAttribute };
    if (request.searchParams.get('IsDefault') === 'true') return { status: 200, body: vpcPage(0, []) };
    const page = Number(request.searchParams.get('PageNumber'));
    return { status: 200, body: vpcPage(51, page === 1 ? rows : [{ VpcId: summary.vpcId }], page) };
  });
  await expect(worker.findResidualCloudResources({ ...summary, subnetIds: {} }, account)).resolves.toEqual(['vpc:vpc-owned']);
  expect(query).toHaveBeenCalledTimes(7); expect(repository.updateBillingLedgerResource).not.toHaveBeenCalled();
});

it.each([
  {}, { RequestId: '' }, { RequestId: 'raw\nprivate' }, { PageNumber: 2 }, { PageSize: 100 }, { TotalCount: -1 },
  { TotalCount: 2501 }, { TotalCount: 1 }, { Vpcs: null }, { Vpcs: { Vpc: {} } }, { NextToken: 'more' },
  { TotalCount: 1, Vpcs: { Vpc: [{ VpcId: 'invalid' }] } },
  { TotalCount: 1, Vpcs: { Vpc: [{ VpcId: 'vpc-other', RegionId: 'cn-shanghai' }] } },
  { TotalCount: 2, Vpcs: { Vpc: [{ VpcId: 'vpc-other' }, { VpcId: 'vpc-other' }] } },
])('rejects incomplete regional absence evidence %j', async extra => {
  const { worker } = fixture(action => action === 'DescribeVpcAttribute' ? { status: 200, body: emptyAttribute }
    : { status: 200, body: Object.keys(extra).length ? { ...vpcPage(0, []), ...extra } : {} });
  await expect(worker.findResidualCloudResources({ ...summary, subnetIds: {} }, account)).rejects.toThrow('Cloud VPC inventory');
});

it('rejects a permission failure on the regional list and retains its safe error code', async () => {
  const { worker } = fixture(action => action === 'DescribeVpcAttribute' ? { status: 200, body: emptyAttribute }
    : { status: 403, body: receipt('Forbidden.RAM') });
  await expect(worker.findResidualCloudResources({ ...summary, subnetIds: {} }, account)).rejects.toThrow('403 (Forbidden.RAM)');
});

it.each(['count', 'duplicate', 'changed-snapshot'])('rejects pagination drift: %s', async kind => {
  let listReads = 0;
  const rows = Array.from({ length: 50 }, (_, index) => ({ VpcId: `vpc-other${index}` }));
  const { worker } = fixture((action, request) => {
    if (action === 'DescribeVpcAttribute') return { status: 200, body: emptyAttribute };
    listReads++;
    if (kind === 'changed-snapshot') return { status: 200, body: vpcPage(1, [{ VpcId: listReads <= 2 ? 'vpc-first' : 'vpc-second' }]) };
    if (request.searchParams.get('IsDefault') === 'true') return { status: 200, body: vpcPage(0, []) };
    const page = Number(request.searchParams.get('PageNumber'));
    return { status: 200, body: vpcPage(page === 2 && kind === 'count' ? 50 : 51, page === 1 ? rows : [{ VpcId: 'vpc-other0' }], page) };
  });
  await expect(worker.findResidualCloudResources({ ...summary, subnetIds: {} }, account)).rejects.toThrow('Cloud VPC inventory');
});

it('caps regional enumeration even when the cloud claims many valid pages', async () => {
  const { worker, query } = fixture((action, request) => {
    if (action === 'DescribeVpcAttribute') return { status: 200, body: emptyAttribute };
    const page = Number(request.searchParams.get('PageNumber'));
    const rows = Array.from({ length: 50 }, (_, index) => ({ VpcId: `vpc-${page}other${index}` }));
    return { status: 200, body: vpcPage(2500, rows, page) };
  });
  await expect(worker.findResidualCloudResources({ ...summary, subnetIds: {} }, account)).rejects.toThrow('page limit');
  expect(query).toHaveBeenCalledTimes(51);
});

it('accepts a documented exact VPC success receipt without optional RegionId and keeps the VPC residual', async () => {
  const { worker } = fixture(() => ({ status: 200, body: { RequestId: 'request-owned', VpcId: summary.vpcId } }));
  await expect(worker.findResidualCloudResources({ ...summary, subnetIds: {} }, account)).resolves.toEqual(['vpc:vpc-owned']);
});

it('limits malformed success diagnostics to safe identity fields without copying cloud content', async () => {
  const { worker } = fixture(() => ({ status: 200, body: { RequestId: 'raw\nprivate token', VpcId: '', Message: 'private token', RegionId: 'raw\nprivate' } }));
  await expect(worker.findResidualCloudResources(summary, account)).rejects.toThrow('VpcId=empty, RegionId=invalid, RequestId=invalid');
  await expect(worker.findResidualCloudResources(summary, account)).rejects.not.toThrow('private');
});

it('still reports an existing exact VPC and refuses malformed empty-list evidence for switches', async () => {
  const { worker } = fixture(action => action === 'DescribeVpcAttribute'
    ? { status: 200, body: { RequestId: 'request-owned', VpcId: summary.vpcId, RegionId: account.defaultRegion } }
    : { status: 200, body: { RequestId: 'request-owned', TotalCount: 0, PageSize: 50, PageNumber: 1, VSwitches: { VSwitch: [] } } });
  await expect(worker.findResidualCloudResources(summary, account)).resolves.toEqual(['vpc:vpc-owned']);
});

it('does not treat missing-VPC errors as proof that a specific switch disappeared', async () => {
  const { worker } = fixture(() => ({ status: 400, body: receipt('Forbidden.VpcNotFound') }));
  await expect(worker.findResidualCloudResources({ ...summary, vpcId: undefined }, account)).rejects.toThrow('DescribeVSwitches');
});

it.each(['DescribeNatGateways', 'DescribeEipAddresses'])('does not generalize unapproved missing-resource codes to %s', async action => {
  const { worker } = fixture(() => ({ status: 404, body: receipt(action === 'DescribeNatGateways' ? 'InvalidNatGatewayId.NotFound' : 'InvalidAllocationId.NotFound') }));
  const input = { ...summary, vpcId: undefined, subnetIds: {}, ...(action === 'DescribeNatGateways' ? { natGatewayIds: { nat: 'ngw-owned' } } : { eipAllocationId: 'eip-owned' }) };
  await expect(worker.findResidualCloudResources(input, account)).rejects.toThrow(action);
});
});

describe('aliyun-resource-cloud-events', () => {
const now = new Date('2026-11-02T07:00:00Z');

const context: any = { provider: 'alibaba_cloud', cloudAccountContextId: 'context-1', accountUid: '100001', accountUidResolved: true,
  defaultRegion: 'cn-beijing', accessKeyId: 'fixture-key', accessKeySecret: 'fixture-secret' };

const ledger: any = { cloudResourceId: 'i-owned', cloudResourceType: 'ecs', cloudAccountUid: '100001', regionId: 'cn-beijing',
  billingStartAt: new Date('2026-10-20T03:33:58Z'), releasedAt: new Date('2026-10-28T02:13:33Z'), tagsSnapshot: { CloudAccountContextId: 'context-1' } };

const event = (overrides = {}) => ({ eventId: 'event-delete', eventTime: '2026-10-20T14:03:00Z', eventName: 'DeleteInstance',
  eventType: 'ApiCall', serviceName: 'Ecs', eventRW: 'Write', recipientAccountId: '100001', acsRegion: 'cn-beijing', requestId: 'native-delete-request',
  requestParameters: { instanceId: 'i-owned', password: 'private-password', UserData: 'private-script' }, ...overrides });

function deps(events: any[] = [event()], extra = {}) {
  const fetch = jest.fn(async (input: any) => {
    const query = new URL(String(input)).searchParams;
    return new Response(JSON.stringify({ RequestId: 'audit-query', StartTime: query.get('StartTime'), EndTime: query.get('EndTime'), Events: events, ...extra }));
  });
  return { fetch: fetch as typeof globalThis.fetch, pause: async () => {}, now: () => now };
}

describe('native cloud resource event evidence', () => {
  it('queries only the recorded ID and time window and projects write events without credentials or raw arguments', async () => {
    const d = deps([event(), event({ eventId: 'read-event', eventName: 'DescribeInstances', eventRW: 'Read' })]);
    const result = await readAliyunResourceCloudEvents(context, ledger, d);
    expect(result).toMatchObject({ complete: true, errorCode: null, requestIds: ['audit-query'], events: [{
      eventName: 'DeleteInstance', eventTime: '2026-10-20T14:03:00.000Z', parameters: { InstanceId: 'i-owned' }, errorCode: null,
    }] });
    expect(result.events).toHaveLength(1);
    expect(JSON.stringify(result)).not.toMatch(/fixture-key|fixture-secret|private-password|private-script|requestParameters/);
    const query = new URL(String((d.fetch as jest.Mock).mock.calls[0][0])).searchParams;
    expect(query.get('Action')).toBe('LookupEvents'); expect(query.get('Version')).toBe('2020-07-06');
    expect(query.get('LookupAttribute.1.Key')).toBe('ResourceName'); expect(query.get('LookupAttribute.1.Value')).toBe('i-owned');
    expect(query.get('StartTime')).toBe('2026-10-20T03:28:58Z'); expect(query.get('EndTime')).toBe('2026-10-28T02:18:33Z');
  });
  it.each([{ accountUid: 'other' }, { defaultRegion: 'cn-hangzhou' }, { provider: 'tencent_cloud' }])
    ('rejects an account or region mismatch before calling the cloud: %j', async change => {
      const d = deps(); const result = await readAliyunResourceCloudEvents({ ...context, ...change }, ledger, d);
      expect(result.complete).toBe(false); expect(d.fetch).not.toHaveBeenCalled();
    });
  it.each([{ recipientAccountId: 'other' }, { eventTime: '2026-10-19T00:00:00Z' }])
    ('does not adopt a page containing foreign or out-of-window events: %j', async change => {
      const result = await readAliyunResourceCloudEvents(context, ledger, deps([event(change)]));
      expect(result.complete).toBe(false); expect(result.errorCode).toBe('CLOUD_EVENTS_INCOMPLETE');
    });
  it('retains a failed delete as a failure and never treats an empty lookup as proof of deletion', async () => {
    const failed = await readAliyunResourceCloudEvents(context, ledger, deps([event({ errorCode: 'OperationConflict' })]));
    expect(failed.events[0].errorCode).toBe('OperationConflict');
    expect(await readAliyunResourceCloudEvents(context, ledger, deps([]))).toMatchObject({ complete: true, events: [] });
  });
  it('rejects repeated pages and does not expose cloud response messages', async () => {
    const repeated = await readAliyunResourceCloudEvents(context, ledger, deps([event()], { NextToken: 'same-token' }));
    expect(repeated.complete).toBe(false);
    const d = deps(); d.fetch = jest.fn(async () => new Response(JSON.stringify({ Code: 'Forbidden', Message: 'fixture-secret' }), { status: 403 })) as any;
    const rejected = await readAliyunResourceCloudEvents(context, ledger, d);
    expect(rejected).toMatchObject({ complete: false, errorCode: 'Forbidden' }); expect(JSON.stringify(rejected)).not.toContain('fixture-secret');
  });

  it('projects config timelines with redaction, permission short-circuit, and bounded selection', async () => {
    const timelineNow = new Date('2026-11-03T02:00:00Z');
    const record = { AccountId: context.accountUid, Region: context.defaultRegion, ResourceId: ledger.cloudResourceId, ResourceType: 'ACS::ECS::Instance',
      ResourceEventType: 'REMOVE', CaptureTime: String(Date.parse('2026-10-20T14:10:00Z')), ResourceCreateTime: String(Date.parse('2026-10-20T03:39:00Z')),
      ConfigurationDiff: 'private secret script', Tags: 'fixture-secret' };
    const cfgResp = (timeline: any): any => ({ ok: true, json: async () => ({ RequestId: 'request-config', ResourceConfigurationTimeline: timeline }) });
    const cfgDeps = (fetch: any) => ({ fetch, pause: async () => {}, now: () => timelineNow });

    const fetchOk = jest.fn().mockResolvedValueOnce(cfgResp({ MaxResults: 100, ConfigurationList: [record], NextToken: 'page-2' }))
      .mockResolvedValueOnce(cfgResp({ MaxResults: 100, ConfigurationList: [{ ...record, CaptureTime: String(Date.parse('2026-10-20T03:40:00Z')), ResourceEventType: 'DISCOVERED' }] }));
    const okResult = await readAliyunResourceConfigTimelines(context, [ledger], cfgDeps(fetchOk));
    expect(okResult).toMatchObject({ complete: true, resources: [{ complete: true, records: [{ resourceEventType: 'REMOVE' }, { resourceEventType: 'DISCOVERED' }] }] });
    expect(JSON.stringify(okResult)).not.toMatch(/private|secret|ConfigurationDiff|Tags/);

    const fetchDenied = jest.fn().mockResolvedValue({ ok: false, json: async () => ({ Code: 'NoPermission', RequestId: 'request-denied', Message: context.accessKeySecret }) });
    const deniedResult = await readAliyunResourceConfigTimelines(context, [ledger, { ...ledger, cloudResourceId: 'd-owned', cloudResourceType: 'disk' }], cfgDeps(fetchDenied));
    expect(deniedResult).toMatchObject({ complete: false, resources: [{ errorCode: 'NoPermission' }], unqueriedResourceIds: ['d-owned'] });
    expect(fetchDenied).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(deniedResult)).not.toContain(context.accessKeySecret);

    for (const bad of [{ ...record, AccountId: 'foreign' }, { ...record, ResourceId: 'i-foreign' }, { ...record, CaptureTime: '0' }]) {
      const badFetch = jest.fn().mockResolvedValue(cfgResp({ TotalCount: 1, ConfigurationList: [bad] }));
      expect(await readAliyunResourceConfigTimelines(context, [ledger], cfgDeps(badFetch))).toMatchObject({ complete: false, resources: [{ errorCode: 'CONFIG_TIMELINE_INCOMPLETE' }] });
    }

    for (const invalidScope of [{ ...ledger, cloudAccountUid: 'foreign' }, { ...ledger, tagsSnapshot: {} }, { ...ledger, billingStartAt: new Date('2020-01-01') }]) {
      const scopeFetch = jest.fn();
      expect(await readAliyunResourceConfigTimelines(context, [invalidScope], cfgDeps(scopeFetch))).toMatchObject({ complete: false });
      expect(scopeFetch).not.toHaveBeenCalled();
    }

    const fetchUnused = jest.fn();
    expect(await readAliyunResourceConfigTimelines(context, Array.from({ length: 21 }, (_, n) => ({ ...ledger, cloudResourceId: 'i-' + n })), cfgDeps(fetchUnused)))
      .toMatchObject({ complete: false, reasonCode: 'SELECT_1_TO_20_RESOURCES' });
    expect(fetchUnused).not.toHaveBeenCalled();
  });
});
});
