import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readAliyunResourceCloudEvents } from '../src/admin/aliyun-resource-cloud-events';
import { readAliyunResourceConfigTimelines } from '../src/admin/aliyun-resource-config-timeline';
import { OpenTofuRangeProvisioner } from '../src/provisioning/open-tofu-range-provisioner';
import { APPLY_PENDING_FILE } from '../src/provisioning/opentofu-state-evidence';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import { aliyunRangeHostAddress } from '../src/provisioning/range-resource-creation-receipts';
import { jsonRes, makeAliyunAccount, makeOpenTofuRunnerStub } from './support/aliyun-harness';

const baseAccount = makeAliyunAccount({
  cloudAccountContextId: 'context-a',
  defaultZoneId: 'cn-hangzhou-i',
  accessKeyId: 'fixture',
  accessKeySecret: 'fixture',
});

describe('alibaba-unknown-apply-absence', () => {
  const account = baseAccount;
  const intent = {
    sourceProvisionJobId: 'source-job',
    submittedAt: '2026-10-10T12:00:01Z',
    hostKeys: ['host-a'],
    eipNames: ['Range-EIP'],
  };
  const source = {
    id: 'source-job',
    rangeInstanceId: 'range-a',
    cloudWorkspaceId: 'workspace-a',
    jobType: 'create',
    startedAt: new Date('2026-10-10T12:00:00Z'),
  };
  const instance: any = {
    id: 'range-a',
    cloudWorkspaceId: 'workspace-a',
    cloudProvider: 'alibaba_cloud',
    ownerUserId: 'owner-a',
    resourceSummary: {
      mode: 'opentofu',
      vpcId: 'vpc-owned',
      executionContext: {
        provider: account.provider,
        cloudAccountContextId: account.cloudAccountContextId,
        cloudAccountUid: account.accountUid,
        regionId: account.defaultRegion,
        zoneId: account.defaultZoneId,
      },
      hostIds: { 'host-a': 'i-owned' },
      systemDiskIds: { 'host-a': 'd-owned' },
      diskInventoryHostIds: { 'host-a': 'i-owned' },
      diskOwnershipProofs: { 'd-owned': { instanceId: 'i-owned', method: 'persisted' } },
      unverifiedDiskIds: {},
    },
  };
  const ledger = ['ecs', 'disk'].map((type, i) => ({
    id: `ledger-${i}`,
    rangeInstanceId: instance.id,
    cloudProvider: account.provider,
    cloudAccountUid: account.accountUid,
    regionId: account.defaultRegion,
    ownerUserId: instance.ownerUserId,
    cloudResourceType: type,
    cloudResourceId: i ? 'd-owned' : 'i-owned',
    releasedAt: null,
  }));

  function fixture() {
    const repository = {
      listProvisionJobStepLogs: jest.fn().mockResolvedValue([]),
      getProvisionJobById: jest.fn().mockResolvedValue(source),
      listBillingLedgerResources: jest.fn().mockResolvedValue(ledger),
      getRangeInstanceById: jest.fn().mockResolvedValue(null),
    };
    const prisma = {
      provisionJobStepLog: { findMany: (a?: any) => repository.listProvisionJobStepLogs(a?.where?.jobId) },
      provisionJob: { findUnique: (a?: any) => repository.getProvisionJobById(a?.where?.id) },
      billingLedgerResource: { findMany: (a?: any) => repository.listBillingLedgerResources(a?.where ?? {}) },
      rangeInstance: { findUnique: (a?: any) => repository.getRangeInstanceById(a?.where?.id) },
    };
    const worker = new ProvisioningWorkerService(
      prisma as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    ) as any;
    const claim = jest.spyOn(worker, 'ownsProvisionJobClaim').mockResolvedValue(true);
    const known = jest.spyOn(worker, 'findResidualCloudResources').mockResolvedValue([]);
    const rpc = jest.spyOn(worker, 'performAliyunRpcRequest') as jest.SpyInstance<
      Promise<unknown>,
      [{ action: string; parameters: Record<string, string> }]
    >;
    rpc.mockResolvedValue({
      RequestId: 'receipt-1',
      TotalCount: 0,
      PageNumber: 1,
      PageSize: 50,
      EipAddresses: { EipAddress: [] },
    });
    return { worker, repository, prisma, claim, known, rpc };
  }

  function concurrentRangesFixture() {
    const f = fixture();
    const other: any = {
      ...structuredClone(instance),
      id: 'range-b',
      ownerUserId: 'owner-b',
      status: 'running',
      resourceSummary: {
        mode: 'opentofu',
        executionContext: { ...instance.resourceSummary.executionContext, zoneId: 'cn-hangzhou-k' },
        vpcId: 'vpc-other',
        eipAllocationIds: { shared: 'eip-other' },
        hostIds: { 'host-b': 'i-other' },
      },
    };
    const birth: any = { ...source, id: 'birth-b', rangeInstanceId: other.id };
    const update: any = {
      ...birth,
      id: 'update-b',
      jobType: 'update',
      topologySnapshot: { operation: 'update' },
    };
    const ownedLedger: any = {
      ...ledger[0],
      id: 'other-ledger',
      cloudWorkspaceId: instance.cloudWorkspaceId,
      rangeInstanceId: other.id,
      cloudResourceType: 'eip',
      cloudResourceId: 'eip-other',
      ownerUserId: other.ownerUserId,
      billingScope: 'user',
      sourceProvisionJobId: birth.id,
    };
    const tagValues: Record<string, string> = {
      CreatedBy: 'cyber-range-platform',
      PlatformManaged: 'true',
      CloudProvider: account.provider,
      CloudAccountUid: account.accountUid,
      CloudAccountContextId: account.cloudAccountContextId,
      PlatformResourceType: 'eip',
      PlatformScope: 'user',
      PlatformUserId: other.ownerUserId,
      RangeInstanceId: other.id,
      range_instance_id: other.id,
      PlatformCreateJobId: update.id,
    };
    const row = {
      AllocationId: 'eip-other',
      Name: '共享-SNAT-EIP',
      RegionId: account.defaultRegion,
      Tags: { Tag: Object.entries(tagValues).map(([Key, Value]) => ({ Key, Value })) },
    };
    f.repository.getRangeInstanceById.mockImplementation(async (id) => (id === other.id ? other : null));
    f.repository.listBillingLedgerResources.mockImplementation(async (filter) =>
      filter.rangeInstanceId === other.id ? [ownedLedger] : ledger,
    );
    f.repository.getProvisionJobById.mockImplementation(async (id) =>
      id === birth.id ? birth : id === update.id ? update : source,
    );
    f.rpc.mockResolvedValue({
      RequestId: 'receipt-other',
      TotalCount: 1,
      PageNumber: 1,
      PageSize: 50,
      EipAddresses: { EipAddress: [row] },
    });
    return { ...f, other, birth, update, ownedLedger, row, submitted: { ...intent, eipNames: [row.Name] } };
  }

  afterEach(() => jest.restoreAllMocks());

  it('requires two tracked-resource and regional EIP reads, fails closed on context/ledger/claim faults, and enforces ECS stock rejection proof', async () => {
    const f = fixture();
    await f.worker.verifyAlibabaUnknownApplyAbsent(instance, { id: 'destroy-job' }, account, intent);
    expect(f.known).toHaveBeenCalledTimes(2);
    expect(f.known).toHaveBeenCalledWith(instance.resourceSummary, account);
    expect(f.rpc).toHaveBeenCalledTimes(2);
    expect(f.rpc.mock.calls[0][0]).toMatchObject({
      action: 'DescribeEipAddresses',
      parameters: { RegionId: 'cn-hangzhou', PageSize: '50', PageNumber: '1' },
    });

    for (const scenario of [
      'foreign-account',
      'foreign-source',
      'missing-disk',
      'invalid-time',
      'missing-ledger',
    ] as const) {
      const ff = fixture();
      const val = structuredClone(instance);
      const sub = { ...intent };
      if (scenario === 'foreign-account') val.resourceSummary.executionContext.cloudAccountUid = 'other';
      if (scenario === 'foreign-source')
        ff.repository.getProvisionJobById.mockResolvedValue({ ...source, cloudWorkspaceId: 'other' });
      if (scenario === 'missing-disk') delete val.resourceSummary.diskInventoryHostIds['host-a'];
      if (scenario === 'invalid-time') sub.submittedAt = 'invalid';
      if (scenario === 'missing-ledger') ff.repository.listBillingLedgerResources.mockResolvedValue([]);
      await expect(ff.worker.verifyAlibabaUnknownApplyAbsent(val, {}, account, sub)).rejects.toThrow(
        /Alibaba (?:unknown apply|missing hosts)/,
      );
      expect(ff.known).not.toHaveBeenCalled();
      expect(ff.rpc).not.toHaveBeenCalled();
    }

    for (const scenario of [
      'named-untagged-eip',
      'tagged-eip',
      'incomplete-page',
      'missing-receipt',
      'remaining-disk',
      'lost-claim',
    ] as const) {
      const ff = fixture();
      if (scenario === 'named-untagged-eip' || scenario === 'tagged-eip') {
        ff.rpc.mockResolvedValue({
          RequestId: 'receipt-1',
          TotalCount: 1,
          PageNumber: 1,
          PageSize: 50,
          EipAddresses: {
            EipAddress: [
              {
                AllocationId: 'eip-hidden',
                Name: scenario === 'named-untagged-eip' ? 'Range-EIP' : 'Other',
                Tags: {
                  Tag: scenario === 'tagged-eip' ? [{ Key: 'RangeInstanceId', Value: instance.id }] : [],
                },
              },
            ],
          },
        });
      }
      if (scenario === 'incomplete-page')
        ff.rpc.mockResolvedValue({
          RequestId: 'receipt-1',
          TotalCount: 1,
          PageNumber: 1,
          PageSize: 50,
          EipAddresses: { EipAddress: [] },
        });
      if (scenario === 'missing-receipt')
        ff.rpc.mockResolvedValue({
          TotalCount: 0,
          PageNumber: 1,
          PageSize: 50,
          EipAddresses: { EipAddress: [] },
        });
      if (scenario === 'remaining-disk') ff.known.mockResolvedValue(['disk:d-owned']);
      if (scenario === 'lost-claim') ff.claim.mockResolvedValue(false);
      await expect(
        ff.worker.verifyAlibabaUnknownApplyAbsent(instance, {}, account, intent),
      ).rejects.toThrow();
    }

    for (const scenario of [
      'verified',
      'different-host',
      'older-submission',
      'missing-create-intent',
    ] as const) {
      const ff = fixture();
      const val = structuredClone(instance);
      Object.assign(val.resourceSummary, {
        hostIds: {},
        systemDiskIds: {},
        diskInventoryHostIds: {},
        diskOwnershipProofs: {},
      });
      ff.repository.listBillingLedgerResources.mockResolvedValue([]);
      ff.repository.getProvisionJobById.mockResolvedValue({
        ...source,
        status: 'failed',
        retryCount: 0,
      } as typeof source);
      const rejection = JSON.stringify({
        '@module': 'tofu.ui',
        '@timestamp': scenario === 'older-submission' ? '2026-10-10T12:00:00Z' : '2026-10-10T12:00:02Z',
        type: 'diagnostic',
        diagnostic: {
          severity: 'error',
          address: aliyunRangeHostAddress(scenario === 'different-host' ? 'host-b' : 'host-a'),
          summary:
            'Resource alicloud_instance RunInstances Failed\nStatusCode: 403\nCode: OperationDenied.NoStock\nData: ' +
            JSON.stringify({
              Code: 'OperationDenied.NoStock',
              HostId: 'ecs.cn-hangzhou.aliyuncs.com',
              RequestId: 'receipt-stock',
            }),
        },
      });
      ff.repository.listProvisionJobStepLogs.mockResolvedValue([
        {
          jobId: source.id,
          cloudWorkspaceId: source.cloudWorkspaceId,
          stepName: 'tofu_apply',
          status: 'failed',
          startedAt: source.startedAt,
          finishedAt: new Date('2026-10-10T12:00:03Z'),
          stdoutExcerpt: rejection,
        },
      ]);
      const p = ff.worker.verifyAlibabaUnknownApplyAbsent(val, { id: 'destroy-job' }, account, {
        ...intent,
        newHostKeys: scenario === 'missing-create-intent' ? [] : ['host-a'],
      });
      if (scenario === 'verified') {
        await expect(p).resolves.toBeUndefined();
        expect(ff.known).toHaveBeenCalledTimes(2);
        expect(ff.rpc).toHaveBeenCalledTimes(2);
      } else {
        await expect(p).rejects.toThrow('no definitive creation rejection evidence');
        expect(ff.known).not.toHaveBeenCalled();
      }
    }
  });

  it('verifies private IP rejection absence evidence and rejects missing/ambiguous evidence or live compute/disks', async () => {
    const empty = { RequestId: 'cloud-read', TotalCount: 0, PageNumber: 1, PageSize: 100 };
    function rejectedCreate() {
      const f = fixture();
      const target = structuredClone(instance);
      const original = { ...source, status: 'failed', retryCount: 0 };
      const submitted = { ...intent, hostKeys: [...intent.hostKeys, 'host-b'] };
      const failedApply = {
        jobId: original.id,
        cloudWorkspaceId: original.cloudWorkspaceId,
        stepName: 'tofu_apply',
        status: 'failed',
        startedAt: original.startedAt,
        finishedAt: new Date('2026-10-10T12:00:03Z'),
        stdoutExcerpt:
          '… SDKError: Code: InvalidPrivateIpAddress.Duplicated\\nMessage: The specified private IP address is duplicated.',
      };
      f.repository.getProvisionJobById.mockResolvedValue(original);
      f.repository.listProvisionJobStepLogs.mockResolvedValue([failedApply]);
      f.rpc.mockImplementation(async ({ action }) =>
        action === 'DescribeInstances'
          ? { ...empty, Instances: { Instance: [] } }
          : action === 'DescribeDisks'
            ? { ...empty, Disks: { Disk: [] } }
            : { ...empty, PageSize: 50, EipAddresses: { EipAddress: [] } },
      );
      return {
        ...f,
        target,
        original,
        submitted,
        failedApply,
        run: (job = { id: 'destroy-job', startedAt: new Date() }) =>
          f.worker.verifyAlibabaUnknownApplyAbsent(target, job, account, submitted),
      };
    }

    for (const op of ['automatic compensation', 'later destroy retry'] as const) {
      const f = rejectedCreate();
      if (op === 'automatic compensation') f.original.status = 'running';
      await expect(f.run(op === 'automatic compensation' ? f.original : undefined)).resolves.toBeUndefined();
      expect(f.known).toHaveBeenCalledTimes(2);
      for (const action of ['DescribeInstances', 'DescribeDisks']) {
        const reqs = f.rpc.mock.calls.filter(([r]) => r.action === action);
        expect(reqs).toHaveLength(2);
        reqs.forEach(([r]) =>
          expect(r.parameters).toEqual({
            RegionId: account.defaultRegion,
            'Tag.1.Key': 'RangeInstanceId',
            'Tag.1.Value': instance.id,
            PageNumber: '1',
            PageSize: '100',
          }),
        );
      }
      expect(f.rpc.mock.calls.filter(([r]) => r.action === 'DescribeEipAddresses')).toHaveLength(2);
    }

    for (const bad of [
      'unrelated job log',
      'stale failed step',
      'different provider error',
      'several missing hosts',
      'partial host inventory',
      'another active claim',
    ] as const) {
      const f = rejectedCreate();
      if (bad === 'unrelated job log') f.failedApply.jobId = 'another-job';
      if (bad === 'stale failed step') f.failedApply.finishedAt = f.original.startedAt;
      if (bad === 'different provider error')
        f.failedApply.stdoutExcerpt = 'Code: InvalidPrivateIpAddress.Duplicated.Unknown';
      if (bad === 'several missing hosts') f.submitted.hostKeys.push('host-c');
      if (bad === 'partial host inventory')
        f.target.resourceSummary.diskInventoryHostIds['host-b'] = 'i-unconfirmed';
      if (bad === 'another active claim') f.original.status = 'running';
      await expect(f.run()).rejects.toThrow('no definitive creation rejection evidence');
      expect(f.rpc).not.toHaveBeenCalled();
    }

    for (const live of ['live ECS', 'live disk', 'incomplete disk response'] as const) {
      const f = rejectedCreate();
      f.rpc.mockImplementation(async ({ action }) =>
        action === 'DescribeInstances'
          ? live === 'live ECS'
            ? { ...empty, TotalCount: 1, Instances: { Instance: [{ InstanceId: 'i-unrecorded' }] } }
            : { ...empty, Instances: { Instance: [] } }
          : live === 'live disk'
            ? { ...empty, TotalCount: 1, Disks: { Disk: [{ DiskId: 'd-unrecorded' }] } }
            : { ...empty, NextToken: 'unknown-page', Disks: { Disk: [] } },
      );
      await expect(f.run()).rejects.toThrow(
        'verification response is incomplete or contains unexpected resource identities',
      );
      expect(f.known).toHaveBeenCalledTimes(1);
    }
  });

  it('excludes independently proven concurrent namesake EIPs, rechecks second read, and rejects all 19 unproven namesake mismatches', async () => {
    const f = concurrentRangesFixture();
    const unchanged = structuredClone({
      other: f.other,
      ledger: f.ownedLedger,
      birth: f.birth,
      update: f.update,
    });
    await f.worker.verifyAlibabaUnknownApplyAbsent(instance, { id: 'destroy-job' }, account, f.submitted);
    expect(f.rpc).toHaveBeenCalledTimes(2);
    expect({ other: f.other, ledger: f.ownedLedger, birth: f.birth, update: f.update }).toEqual(unchanged);

    const fRecheck = concurrentRangesFixture();
    fRecheck.repository.getRangeInstanceById
      .mockResolvedValueOnce(fRecheck.other)
      .mockResolvedValueOnce(null);
    await expect(
      fRecheck.worker.verifyAlibabaUnknownApplyAbsent(
        instance,
        { id: 'destroy-job' },
        account,
        fRecheck.submitted,
      ),
    ).rejects.toThrow('EIP candidate remains');
    expect(fRecheck.rpc).toHaveBeenCalledTimes(2);

    const mismatches = [
      'tracked-id',
      'ledger-only-id',
      'current-range-tag',
      'conflicting-alias',
      'missing-range',
      'foreign-workspace',
      'foreign-account',
      'foreign-region',
      'wrong-context-tag',
      'wrong-owner-tag',
      'wrong-type-tag',
      'missing-ledger',
      'released-ledger',
      'wrong-ledger-owner',
      'foreign-ledger-workspace',
      'wrong-birth-range',
      'destroy-birth',
      'wrong-tag-job',
      'duplicate-range-tag',
    ] as const;
    for (const s of mismatches) {
      const fm = concurrentRangesFixture();
      const val = structuredClone(instance);
      const tag = (k: string) => fm.row.Tags.Tag.find((i) => i.Key === k)!;
      if (s === 'tracked-id') val.resourceSummary.eipAllocationIds = { owned: fm.row.AllocationId };
      if (s === 'tracked-id' || s === 'ledger-only-id')
        fm.repository.listBillingLedgerResources.mockImplementation(async (fl) =>
          fl.rangeInstanceId === instance.id
            ? [...ledger, { ...ledger[0], cloudResourceType: 'eip', cloudResourceId: fm.row.AllocationId }]
            : [fm.ownedLedger],
        );
      if (s === 'current-range-tag') tag('RangeInstanceId').Value = instance.id;
      if (s === 'conflicting-alias') tag('range_instance_id').Value = instance.id;
      if (s === 'missing-range') fm.repository.getRangeInstanceById.mockResolvedValue(null);
      if (s === 'foreign-workspace') fm.other.cloudWorkspaceId = 'workspace-foreign';
      if (s === 'foreign-account') fm.other.resourceSummary.executionContext.cloudAccountUid = 'foreign';
      if (s === 'foreign-region') fm.other.resourceSummary.executionContext.regionId = 'cn-beijing';
      if (s === 'wrong-context-tag') tag('CloudAccountContextId').Value = 'foreign';
      if (s === 'wrong-owner-tag') tag('PlatformUserId').Value = 'foreign';
      if (s === 'wrong-type-tag') tag('PlatformResourceType').Value = 'disk';
      if (s === 'missing-ledger')
        fm.repository.listBillingLedgerResources.mockImplementation(async (fl) =>
          fl.rangeInstanceId === instance.id ? ledger : [],
        );
      if (s === 'released-ledger') fm.ownedLedger.releasedAt = new Date();
      if (s === 'wrong-ledger-owner') fm.ownedLedger.ownerUserId = 'foreign';
      if (s === 'foreign-ledger-workspace') fm.ownedLedger.cloudWorkspaceId = 'workspace-foreign';
      if (s === 'wrong-birth-range') fm.birth.rangeInstanceId = 'foreign';
      if (s === 'destroy-birth') fm.birth.jobType = 'destroy';
      if (s === 'wrong-tag-job') fm.update.cloudWorkspaceId = 'workspace-foreign';
      if (s === 'duplicate-range-tag') fm.row.Tags.Tag.push({ Key: 'RangeInstanceId', Value: instance.id });
      await expect(
        fm.worker.verifyAlibabaUnknownApplyAbsent(val, { id: 'destroy-job' }, account, fm.submitted),
      ).rejects.toThrow();
      expect(fm.rpc).toHaveBeenCalledTimes(1);
    }
  });

  it('guards unresolved Alibaba apply marker lifecycle, generation/prefix/lineage checks, and concurrent cleanup isolation', async () => {
    const dirs: string[] = [];
    async function setup(target = instance, sourceJob = source) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'alibaba-absence-'));
      dirs.push(dir);
      const pending = {
        version: 1,
        addresses: ['module.range.alicloud_forward_entry.entries["missing"]'],
        createAddresses: ['module.range.alicloud_forward_entry.entries["missing"]'],
        priorLineage: 'original-lineage',
        priorIds: {},
        submittedAt: intent.submittedAt,
        sourceProvisionJobId: sourceJob.id,
      };
      await fs.writeFile(path.join(dir, APPLY_PENDING_FILE), JSON.stringify(pending));
      await fs.writeFile(
        path.join(dir, 'terraform.tfstate'),
        JSON.stringify({ version: 4, lineage: 'original-lineage', serial: 7, resources: [] }),
      );
      const vars = path.join(dir, 'range.auto.tfvars.json');
      await fs.writeFile(
        vars,
        JSON.stringify({
          resource_name_prefix: `range-${target.id.slice(0, 9)}`,
          zone_id: account.defaultZoneId,
          hosts: Object.keys(target.resourceSummary.hostIds).map((key) => ({ key })),
          eips: [{ name: 'Range EIP' }],
          tags: {
            CloudProvider: account.provider,
            CreatedBy: 'cyber-range-platform',
            PlatformManaged: 'true',
            RangeInstanceId: target.id,
            range_instance_id: target.id,
            CloudAccountUid: account.accountUid,
            CloudAccountContextId: account.cloudAccountContextId,
            PlatformCreateJobId: sourceJob.id,
            PlatformScope: 'user',
            PlatformUserId: target.ownerUserId,
          },
        }),
      );
      const runner = makeOpenTofuRunnerStub();
      const provisioner = new OpenTofuRangeProvisioner({ runner, env: {} }) as any;
      jest
        .spyOn(provisioner, 'prepareDestroyWorkspace')
        .mockResolvedValue({ workspaceDir: dir, varsFilePath: vars, runnerEnv: {} });
      const input = {
        rangeInstanceId: target.id,
        templateModulePath: 'infra/opentofu/modules/alicloud-enterprise-range',
        allocatedCidr: null,
        runtimeConfig: account,
        billingTags: { PlatformScope: 'user', PlatformUserId: target.ownerUserId },
      };
      return { dir, vars, pending, runner, provisioner, input };
    }

    try {
      const f = await setup();
      await expect(f.provisioner.destroy(f.input)).rejects.toThrow('outcome is unknown');
      const proof = jest
        .fn()
        .mockRejectedValueOnce(new Error('tracked disk remains'))
        .mockResolvedValueOnce(undefined);
      await expect(
        f.provisioner.destroy({ ...f.input, verifyUnresolvedApplyAbsence: proof }),
      ).rejects.toThrow('tracked disk remains');
      await f.provisioner.destroy({ ...f.input, verifyUnresolvedApplyAbsence: proof });
      expect(proof).toHaveBeenLastCalledWith(intent);
      await expect(fs.stat(path.join(f.dir, APPLY_PENDING_FILE))).rejects.toMatchObject({ code: 'ENOENT' });

      // Generation change, shortened prefix, foreign identity, lineage/serial guards
      const fGen = await setup();
      await expect(
        fGen.provisioner.destroy({
          ...fGen.input,
          verifyUnresolvedApplyAbsence: async () => {
            await fs.writeFile(
              path.join(fGen.dir, APPLY_PENDING_FILE),
              JSON.stringify({ ...fGen.pending, sourceProvisionJobId: 'later-job' }),
            );
          },
        }),
      ).rejects.toThrow('generation changed');
      expect(
        JSON.parse(await fs.readFile(path.join(fGen.dir, APPLY_PENDING_FILE), 'utf8')).sourceProvisionJobId,
      ).toBe('later-job');

      const fShort = await setup();
      const rangeId = 'cmv2hfnqo002hog2uwyo4kn8f';
      const sv = JSON.parse(await fs.readFile(fShort.vars, 'utf8'));
      sv.resource_name_prefix = 'range-cmv2hfnqo';
      sv.tags.RangeInstanceId = rangeId;
      sv.tags.range_instance_id = rangeId;
      await fs.writeFile(fShort.vars, JSON.stringify(sv));
      await fShort.provisioner.destroy({
        ...fShort.input,
        rangeInstanceId: rangeId,
        verifyUnresolvedApplyAbsence: jest.fn().mockResolvedValue(undefined),
      });
      await expect(fs.stat(path.join(fShort.dir, APPLY_PENDING_FILE))).rejects.toMatchObject({
        code: 'ENOENT',
      });

      for (const mismatch of ['range-a', 'range-other', 'wrong-full-id-tag'] as const) {
        const fm = await setup();
        const v = JSON.parse(await fs.readFile(fm.vars, 'utf8'));
        if (mismatch === 'wrong-full-id-tag') v.tags.range_instance_id = 'range-other';
        else v.resource_name_prefix = mismatch;
        await fs.writeFile(fm.vars, JSON.stringify(v));
        const p = jest.fn();
        await expect(
          fm.provisioner.destroy({ ...fm.input, verifyUnresolvedApplyAbsence: p }),
        ).rejects.toThrow('intent differs');
        expect(p).not.toHaveBeenCalled();
      }
      for (const scenario of ['foreign-lineage', 'rewound-serial'] as const) {
        const fa = await setup();
        await fs.writeFile(
          path.join(fa.dir, APPLY_PENDING_FILE),
          JSON.stringify({
            ...fa.pending,
            priorLineage: scenario === 'foreign-lineage' ? 'foreign-ancestor' : fa.pending.priorLineage,
            priorSerial: scenario === 'rewound-serial' ? 8 : 7,
          }),
        );
        await expect(
          fa.provisioner.destroy({ ...fa.input, verifyUnresolvedApplyAbsence: jest.fn() }),
        ).rejects.toThrow('ancestor state');
        expect(fa.runner.destroy).not.toHaveBeenCalled();
      }

      // Concurrent cleanups preserve third running range with same EIP name
      const otherCleanup = { ...structuredClone(instance), id: 'range-c', ownerUserId: 'owner-c' };
      Object.assign(otherCleanup.resourceSummary, {
        hostIds: { 'host-c': 'i-cleanup-c' },
        systemDiskIds: { 'host-c': 'd-cleanup-c' },
        diskInventoryHostIds: { 'host-c': 'i-cleanup-c' },
        diskOwnershipProofs: { 'd-cleanup-c': { instanceId: 'i-cleanup-c', method: 'persisted' } },
      });
      const sourceC = { ...source, id: 'source-c', rangeInstanceId: otherCleanup.id };
      const first = await setup();
      const second = await setup(otherCleanup, sourceC);
      const cf = concurrentRangesFixture();
      const ledgerC = ledger.map((e, i) => ({
        ...e,
        id: `ledger-c-${i}`,
        rangeInstanceId: otherCleanup.id,
        ownerUserId: otherCleanup.ownerUserId,
        cloudResourceId: i ? 'd-cleanup-c' : 'i-cleanup-c',
      }));
      cf.repository.listBillingLedgerResources.mockImplementation(async (fl) =>
        fl.rangeInstanceId === cf.other.id
          ? [cf.ownedLedger]
          : fl.rangeInstanceId === otherCleanup.id
            ? ledgerC
            : ledger,
      );
      cf.repository.getProvisionJobById.mockImplementation(async (id) =>
        id === cf.birth.id
          ? cf.birth
          : id === cf.update.id
            ? cf.update
            : id === sourceC.id
              ? sourceC
              : source,
      );
      const third = structuredClone({ instance: cf.other, ledger: cf.ownedLedger, row: cf.row });
      for (const cur of [first, second]) {
        const v = JSON.parse(await fs.readFile(cur.vars, 'utf8'));
        v.eips = [{ name: '共享 SNAT EIP' }];
        await fs.writeFile(cur.vars, JSON.stringify(v));
      }
      await Promise.all(
        [first, second].map((cur) =>
          cur.provisioner.destroy({
            ...cur.input,
            verifyUnresolvedApplyAbsence: (sub: typeof intent) =>
              cf.worker.verifyAlibabaUnknownApplyAbsent(
                cur === first ? instance : otherCleanup,
                { id: cur.dir },
                account,
                sub,
              ),
          }),
        ),
      );
      for (const cur of [first, second])
        await expect(fs.stat(path.join(cur.dir, APPLY_PENDING_FILE))).rejects.toMatchObject({
          code: 'ENOENT',
        });
      expect(cf.rpc).toHaveBeenCalledTimes(4);
      expect({ instance: cf.other, ledger: cf.ownedLedger, row: cf.row }).toEqual(third);
    } finally {
      await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
    }
  });
});

describe('aliyun-destroy-absence-receipts', () => {
  const account = { ...baseAccount, defaultZoneId: 'cn-hangzhou-h' };
  const summary = {
    mode: 'opentofu',
    vpcId: 'vpc-owned',
    subnetIds: { primary: 'vsw-owned' },
    executionContext: {
      provider: account.provider,
      cloudAccountUid: account.accountUid,
      cloudAccountContextId: account.cloudAccountContextId,
      regionId: account.defaultRegion,
      zoneId: account.defaultZoneId,
    },
  };
  const receipt = (Code: string, RequestId = 'request-owned') => ({
    Code,
    RequestId,
    Message: 'private token must not appear',
  });
  const vpcPage = (total: number, rows: unknown[], pageNumber = 1) => ({
    RequestId: 'request-vpcs',
    PageNumber: pageNumber,
    PageSize: 50,
    TotalCount: total,
    Vpcs: { Vpc: rows },
  });
  const emptyAttr = { RequestId: 'request-empty-vpc', VpcId: '', RegionId: '' };

  function fixture(handler: (action: string, request: URL) => { status: number; body: unknown }) {
    const repository = { updateBillingLedgerResource: jest.fn() };
    const worker = new ProvisioningWorkerService(
      repository as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    ) as any;
    const query = jest.spyOn(global, 'fetch');
    query.mockClear();
    query.mockImplementation(async (url) => {
      const req = new URL(String(url));
      const { status, body } = handler(req.searchParams.get('Action')!, req);
      return jsonRes(body, status);
    });
    return { worker, repository, query };
  }

  afterEach(() => jest.restoreAllMocks());

  it('validates exact VPC/VSwitch missing receipts, frozen context/ID guards, unapproved error/success receipts, and diagnostic redaction', async () => {
    for (const [status, code] of [
      [400, 'Forbidden.VpcNotFound'],
      [404, 'InvalidVpcId.NotFound'],
    ] as const) {
      const { worker, query, repository } = fixture((action, req) => {
        expect(req.searchParams.get('RegionId')).toBe(account.defaultRegion);
        if (action === 'DescribeVpcAttribute') {
          expect(req.searchParams.get('VpcId')).toBe(summary.vpcId);
          return { status, body: receipt(code) };
        }
        expect([
          action,
          req.searchParams.get('VSwitchId'),
          req.searchParams.get('PageSize'),
          req.searchParams.has('VpcId'),
        ]).toEqual(['DescribeVSwitches', 'vsw-owned', '50', false]);
        return { status: 404, body: receipt('InvalidVSwitchId.NotFound') };
      });
      await expect(worker.findResidualCloudResources(summary, account)).resolves.toEqual([]);
      expect(query).toHaveBeenCalledTimes(2);
      expect(repository.updateBillingLedgerResource).not.toHaveBeenCalled();
    }

    for (const field of [
      'provider',
      'accountUid',
      'cloudAccountContextId',
      'defaultRegion',
      'defaultZoneId',
      'accountUidResolved',
    ] as const) {
      const { worker } = fixture(() => ({ status: 400, body: receipt('Forbidden.VpcNotFound') }));
      await expect(
        worker.findResidualCloudResources(summary, {
          ...account,
          [field]: field === 'accountUidResolved' ? false : 'other',
        }),
      ).rejects.toThrow();
    }

    for (const [status, code, reqId] of [
      [400, 'InvalidVpcId.NotFound', 'request-owned'],
      [403, 'Forbidden.VpcNotFound', 'request-owned'],
      [400, 'Forbidden.RAM', 'request-owned'],
      [400, 'InvalidAccount.NotFound', 'request-owned'],
      [404, 'InvalidRegionId.NotFound', 'request-owned'],
      [400, 'Forbidden.VpcNotFound', ''],
      [400, 'Forbidden.VpcNotFound', 'request\nprivate'],
      [200, 'Forbidden.VpcNotFound', 'request-owned'],
      [400, 'raw\nprivate token', 'request-owned'],
    ] as const) {
      const { worker } = fixture(() => ({ status, body: receipt(code, reqId) }));
      const err = await worker.findResidualCloudResources(summary, account).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).not.toMatch(/private|token/);
    }

    const { worker: wCtx } = fixture(() => ({ status: 400, body: receipt('Forbidden.VpcNotFound') }));
    await expect(
      wCtx.findResidualCloudResources({ ...summary, executionContext: undefined }, account),
    ).rejects.toThrow();
    await expect(
      wCtx.findResidualCloudResources({ ...summary, vpcId: 'invalid' }, account),
    ).rejects.toThrow();

    for (const extra of [
      { VpcId: 'vpc-other' },
      { RegionId: 'cn-shanghai' },
      { RegionId: null },
      { RequestId: '' },
      { RequestId: 'raw\nprivate' },
    ]) {
      const { worker } = fixture(() => ({
        status: 200,
        body: { RequestId: 'request-owned', VpcId: summary.vpcId, RegionId: account.defaultRegion, ...extra },
      }));
      await expect(worker.findResidualCloudResources(summary, account)).rejects.toThrow(
        'unexpected resource identity',
      );
    }

    const { worker: wDiag } = fixture(() => ({
      status: 200,
      body: {
        RequestId: 'raw\nprivate token',
        VpcId: '',
        Message: 'private token',
        RegionId: 'raw\nprivate',
      },
    }));
    await expect(wDiag.findResidualCloudResources(summary, account)).rejects.toThrow(
      'VpcId=empty, RegionId=invalid, RequestId=invalid',
    );
    await expect(wDiag.findResidualCloudResources(summary, account)).rejects.not.toThrow('private');

    const { worker: wNoReg } = fixture(() => ({
      status: 200,
      body: { RequestId: 'request-owned', VpcId: summary.vpcId },
    }));
    await expect(wNoReg.findResidualCloudResources({ ...summary, subnetIds: {} }, account)).resolves.toEqual([
      'vpc:vpc-owned',
    ]);

    const { worker: wBoth } = fixture((a) =>
      a === 'DescribeVpcAttribute'
        ? {
            status: 200,
            body: { RequestId: 'request-owned', VpcId: summary.vpcId, RegionId: account.defaultRegion },
          }
        : {
            status: 200,
            body: {
              RequestId: 'request-owned',
              TotalCount: 0,
              PageSize: 50,
              PageNumber: 1,
              VSwitches: { VSwitch: [] },
            },
          },
    );
    await expect(wBoth.findResidualCloudResources(summary, account)).resolves.toEqual(['vpc:vpc-owned']);

    const { worker: wSw } = fixture(() => ({ status: 400, body: receipt('Forbidden.VpcNotFound') }));
    await expect(wSw.findResidualCloudResources({ ...summary, vpcId: undefined }, account)).rejects.toThrow(
      'DescribeVSwitches',
    );
    for (const action of ['DescribeNatGateways', 'DescribeEipAddresses'] as const) {
      const { worker } = fixture(() => ({
        status: 404,
        body: receipt(
          action === 'DescribeNatGateways' ? 'InvalidNatGatewayId.NotFound' : 'InvalidAllocationId.NotFound',
        ),
      }));
      await expect(
        worker.findResidualCloudResources(
          {
            ...summary,
            vpcId: undefined,
            subnetIds: {},
            ...(action === 'DescribeNatGateways'
              ? { natGatewayIds: { nat: 'ngw-owned' } }
              : { eipAllocationId: 'eip-owned' }),
          },
          account,
        ),
      ).rejects.toThrow(action);
    }
  });

  it('requires two complete stable regional VPC inventories after empty Attribute and rejects incomplete/drifting/over-capped pages', async () => {
    for (const VpcId of ['', undefined]) {
      const { worker, query } = fixture((a, r) =>
        a === 'DescribeVpcAttribute'
          ? { status: 200, body: { ...emptyAttr, VpcId } }
          : (expect(r.searchParams.get('RegionId')).toBe(account.defaultRegion),
            expect(['true', 'false']).toContain(r.searchParams.get('IsDefault')),
            { status: 200, body: vpcPage(0, []) }),
      );
      await expect(
        worker.findResidualCloudResources({ ...summary, subnetIds: {} }, account),
      ).resolves.toEqual([]);
      expect(query).toHaveBeenCalledTimes(5);
    }

    for (const m of ['context', 'uid', 'region', 'provider', 'resolved', 'invalid-id'] as const) {
      const { worker, query } = fixture(() => ({ status: 200, body: emptyAttr }));
      const orig = {
        ...account,
        ...(m === 'context'
          ? { cloudAccountContextId: 'other' }
          : m === 'uid'
            ? { accountUid: 'other' }
            : m === 'region'
              ? { defaultRegion: 'cn-shanghai' }
              : m === 'provider'
                ? { provider: 'other' }
                : m === 'resolved'
                  ? { accountUidResolved: false }
                  : {}),
      };
      await expect(
        worker.findResidualCloudResources(
          { ...summary, vpcId: m === 'invalid-id' ? 'invalid' : summary.vpcId, subnetIds: {} },
          orig,
        ),
      ).rejects.toThrow('unexpected resource identity');
      expect(query).toHaveBeenCalledTimes(1);
    }

    const pageRows = Array.from({ length: 50 }, (_, i) => ({
      VpcId: `vpc-other${i}`,
      RegionId: account.defaultRegion,
    }));
    const { worker: wFound, query: qFound } = fixture((a, r) =>
      a === 'DescribeVpcAttribute'
        ? { status: 200, body: emptyAttr }
        : r.searchParams.get('IsDefault') === 'true'
          ? { status: 200, body: vpcPage(0, []) }
          : {
              status: 200,
              body: vpcPage(
                51,
                Number(r.searchParams.get('PageNumber')) === 1 ? pageRows : [{ VpcId: summary.vpcId }],
                Number(r.searchParams.get('PageNumber')),
              ),
            },
    );
    await expect(wFound.findResidualCloudResources({ ...summary, subnetIds: {} }, account)).resolves.toEqual([
      'vpc:vpc-owned',
    ]);
    expect(qFound).toHaveBeenCalledTimes(7);

    const badPages = [
      {},
      { RequestId: '' },
      { RequestId: 'raw\nprivate' },
      { PageNumber: 2 },
      { PageSize: 100 },
      { TotalCount: -1 },
      { TotalCount: 2501 },
      { TotalCount: 1 },
      { Vpcs: null },
      { Vpcs: { Vpc: {} } },
      { NextToken: 'more' },
      { TotalCount: 1, Vpcs: { Vpc: [{ VpcId: 'invalid' }] } },
      { TotalCount: 1, Vpcs: { Vpc: [{ VpcId: 'vpc-other', RegionId: 'cn-shanghai' }] } },
      { TotalCount: 2, Vpcs: { Vpc: [{ VpcId: 'vpc-other' }, { VpcId: 'vpc-other' }] } },
    ];
    for (const extra of badPages) {
      const { worker } = fixture((a) =>
        a === 'DescribeVpcAttribute'
          ? { status: 200, body: emptyAttr }
          : { status: 200, body: Object.keys(extra).length ? { ...vpcPage(0, []), ...extra } : {} },
      );
      await expect(worker.findResidualCloudResources({ ...summary, subnetIds: {} }, account)).rejects.toThrow(
        'Cloud VPC inventory',
      );
    }

    const { worker: wPerm } = fixture((a) =>
      a === 'DescribeVpcAttribute'
        ? { status: 200, body: emptyAttr }
        : { status: 403, body: receipt('Forbidden.RAM') },
    );
    await expect(wPerm.findResidualCloudResources({ ...summary, subnetIds: {} }, account)).rejects.toThrow(
      '403 (Forbidden.RAM)',
    );

    for (const kind of ['count', 'duplicate', 'changed-snapshot'] as const) {
      let reads = 0;
      const { worker } = fixture((a, r) => {
        if (a === 'DescribeVpcAttribute') return { status: 200, body: emptyAttr };
        reads++;
        if (kind === 'changed-snapshot')
          return { status: 200, body: vpcPage(1, [{ VpcId: reads <= 2 ? 'vpc-first' : 'vpc-second' }]) };
        if (r.searchParams.get('IsDefault') === 'true') return { status: 200, body: vpcPage(0, []) };
        const p = Number(r.searchParams.get('PageNumber'));
        return {
          status: 200,
          body: vpcPage(
            p === 2 && kind === 'count' ? 50 : 51,
            p === 1 ? pageRows : [{ VpcId: 'vpc-other0' }],
            p,
          ),
        };
      });
      await expect(worker.findResidualCloudResources({ ...summary, subnetIds: {} }, account)).rejects.toThrow(
        'Cloud VPC inventory',
      );
    }

    const { worker: wCap, query: qCap } = fixture((a, r) =>
      a === 'DescribeVpcAttribute'
        ? { status: 200, body: emptyAttr }
        : {
            status: 200,
            body: vpcPage(
              2500,
              Array.from({ length: 50 }, (_, i) => ({
                VpcId: `vpc-${r.searchParams.get('PageNumber')}other${i}`,
              })),
              Number(r.searchParams.get('PageNumber')),
            ),
          },
    );
    await expect(wCap.findResidualCloudResources({ ...summary, subnetIds: {} }, account)).rejects.toThrow(
      'page limit',
    );
    expect(qCap).toHaveBeenCalledTimes(51);
  });
});

describe('aliyun-resource-cloud-events', () => {
  const now = new Date('2026-11-02T07:00:00Z');
  const context: any = makeAliyunAccount({
    cloudAccountContextId: 'context-1',
    accountUid: '100001',
    defaultRegion: 'cn-beijing',
    accessKeyId: 'fixture-key',
    accessKeySecret: 'fixture-secret',
  });
  const ledger: any = {
    cloudResourceId: 'i-owned',
    cloudResourceType: 'ecs',
    cloudAccountUid: '100001',
    regionId: 'cn-beijing',
    billingStartAt: new Date('2026-10-20T03:33:58Z'),
    releasedAt: new Date('2026-10-28T02:13:33Z'),
    tagsSnapshot: { CloudAccountContextId: 'context-1' },
  };
  const event = (overrides = {}) => ({
    eventId: 'event-delete',
    eventTime: '2026-10-20T14:03:00Z',
    eventName: 'DeleteInstance',
    eventType: 'ApiCall',
    serviceName: 'Ecs',
    eventRW: 'Write',
    recipientAccountId: '100001',
    acsRegion: 'cn-beijing',
    requestId: 'native-delete-request',
    requestParameters: { instanceId: 'i-owned', password: 'private-password', UserData: 'private-script' },
    ...overrides,
  });
  const deps = (events: any[] = [event()], extra = {}) => ({
    fetch: jest.fn(async (input: any) => {
      const q = new URL(String(input)).searchParams;
      return jsonRes({
        RequestId: 'audit-query',
        StartTime: q.get('StartTime'),
        EndTime: q.get('EndTime'),
        Events: events,
        ...extra,
      });
    }) as unknown as typeof globalThis.fetch,
    pause: async () => {},
    now: () => now,
  });

  it('projects ActionTrail write events with redaction, scope/window guards, and error retention', async () => {
    const d = deps([
      event(),
      event({ eventId: 'read-event', eventName: 'DescribeInstances', eventRW: 'Read' }),
    ]);
    const res = await readAliyunResourceCloudEvents(context, ledger, d);
    expect(res).toMatchObject({
      complete: true,
      errorCode: null,
      requestIds: ['audit-query'],
      events: [
        {
          eventName: 'DeleteInstance',
          eventTime: '2026-10-20T14:03:00.000Z',
          parameters: { InstanceId: 'i-owned' },
          errorCode: null,
        },
      ],
    });
    expect(JSON.stringify(res)).not.toMatch(
      /fixture-key|fixture-secret|private-password|private-script|requestParameters/,
    );
    const q = new URL(String((d.fetch as jest.Mock).mock.calls[0][0])).searchParams;
    expect([
      q.get('Action'),
      q.get('Version'),
      q.get('LookupAttribute.1.Key'),
      q.get('LookupAttribute.1.Value'),
      q.get('StartTime'),
      q.get('EndTime'),
    ]).toEqual([
      'LookupEvents',
      '2020-07-06',
      'ResourceName',
      'i-owned',
      '2026-10-20T03:28:58Z',
      '2026-10-28T02:18:33Z',
    ]);

    for (const change of [
      { accountUid: 'other' },
      { defaultRegion: 'cn-hangzhou' },
      { provider: 'tencent_cloud' },
    ]) {
      const dm = deps();
      expect((await readAliyunResourceCloudEvents({ ...context, ...change }, ledger, dm)).complete).toBe(
        false,
      );
      expect(dm.fetch).not.toHaveBeenCalled();
    }
    for (const change of [{ recipientAccountId: 'other' }, { eventTime: '2026-10-19T00:00:00Z' }]) {
      expect(await readAliyunResourceCloudEvents(context, ledger, deps([event(change)]))).toMatchObject({
        complete: false,
        errorCode: 'CLOUD_EVENTS_INCOMPLETE',
      });
    }
    expect(
      (
        await readAliyunResourceCloudEvents(
          context,
          ledger,
          deps([event({ errorCode: 'OperationConflict' })]),
        )
      ).events[0].errorCode,
    ).toBe('OperationConflict');
    expect(await readAliyunResourceCloudEvents(context, ledger, deps([]))).toMatchObject({
      complete: true,
      events: [],
    });
    expect(
      (await readAliyunResourceCloudEvents(context, ledger, deps([event()], { NextToken: 'same-token' })))
        .complete,
    ).toBe(false);
    const dErr = deps();
    dErr.fetch = jest.fn(
      async () =>
        new Response(JSON.stringify({ Code: 'Forbidden', Message: 'fixture-secret' }), { status: 403 }),
    ) as any;
    const rej = await readAliyunResourceCloudEvents(context, ledger, dErr);
    expect(rej).toMatchObject({ complete: false, errorCode: 'Forbidden' });
    expect(JSON.stringify(rej)).not.toContain('fixture-secret');
  });

  it('projects config timelines with redaction, permission short-circuit, and bounded selection', async () => {
    const timelineNow = new Date('2026-11-03T02:00:00Z');
    const record = {
      AccountId: context.accountUid,
      Region: context.defaultRegion,
      ResourceId: ledger.cloudResourceId,
      ResourceType: 'ACS::ECS::Instance',
      ResourceEventType: 'REMOVE',
      CaptureTime: String(Date.parse('2026-10-20T14:10:00Z')),
      ResourceCreateTime: String(Date.parse('2026-10-20T03:39:00Z')),
      ConfigurationDiff: 'private secret script',
      Tags: 'fixture-secret',
    };
    const cfgResp = (timeline: any): any => ({
      ok: true,
      json: async () => ({ RequestId: 'request-config', ResourceConfigurationTimeline: timeline }),
    });
    const cfgDeps = (fetch: any) => ({ fetch, pause: async () => {}, now: () => timelineNow });

    const fetchOk = jest
      .fn()
      .mockResolvedValueOnce(cfgResp({ MaxResults: 100, ConfigurationList: [record], NextToken: 'page-2' }))
      .mockResolvedValueOnce(
        cfgResp({
          MaxResults: 100,
          ConfigurationList: [
            {
              ...record,
              CaptureTime: String(Date.parse('2026-10-20T03:40:00Z')),
              ResourceEventType: 'DISCOVERED',
            },
          ],
        }),
      );
    const okRes = await readAliyunResourceConfigTimelines(context, [ledger], cfgDeps(fetchOk));
    expect(okRes).toMatchObject({
      complete: true,
      resources: [
        { complete: true, records: [{ resourceEventType: 'REMOVE' }, { resourceEventType: 'DISCOVERED' }] },
      ],
    });
    expect(JSON.stringify(okRes)).not.toMatch(/private|secret|ConfigurationDiff|Tags/);

    const fetchDenied = jest
      .fn()
      .mockResolvedValue({
        ok: false,
        json: async () => ({
          Code: 'NoPermission',
          RequestId: 'request-denied',
          Message: context.accessKeySecret,
        }),
      });
    const denied = await readAliyunResourceConfigTimelines(
      context,
      [ledger, { ...ledger, cloudResourceId: 'd-owned', cloudResourceType: 'disk' }],
      cfgDeps(fetchDenied),
    );
    expect(denied).toMatchObject({
      complete: false,
      resources: [{ errorCode: 'NoPermission' }],
      unqueriedResourceIds: ['d-owned'],
    });
    expect(fetchDenied).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(denied)).not.toContain(context.accessKeySecret);

    for (const bad of [
      { ...record, AccountId: 'foreign' },
      { ...record, ResourceId: 'i-foreign' },
      { ...record, CaptureTime: '0' },
    ]) {
      expect(
        await readAliyunResourceConfigTimelines(
          context,
          [ledger],
          cfgDeps(jest.fn().mockResolvedValue(cfgResp({ TotalCount: 1, ConfigurationList: [bad] }))),
        ),
      ).toMatchObject({ complete: false, resources: [{ errorCode: 'CONFIG_TIMELINE_INCOMPLETE' }] });
    }
    for (const badScope of [
      { ...ledger, cloudAccountUid: 'foreign' },
      { ...ledger, tagsSnapshot: {} },
      { ...ledger, billingStartAt: new Date('2020-01-01') },
    ]) {
      const f = jest.fn();
      expect(await readAliyunResourceConfigTimelines(context, [badScope], cfgDeps(f))).toMatchObject({
        complete: false,
      });
      expect(f).not.toHaveBeenCalled();
    }
    const fUnused = jest.fn();
    expect(
      await readAliyunResourceConfigTimelines(
        context,
        Array.from({ length: 21 }, (_, n) => ({ ...ledger, cloudResourceId: 'i-' + n })),
        cfgDeps(fUnused),
      ),
    ).toMatchObject({ complete: false, reasonCode: 'SELECT_1_TO_20_RESOURCES' });
    expect(fUnused).not.toHaveBeenCalled();
  });
});
