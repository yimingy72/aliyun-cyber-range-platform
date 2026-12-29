import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import * as imageCapacity from '../src/admin/aliyun-image-capacity';
import { RangeInstanceNodeActionsService } from '../src/admin/range-instance-node-actions.service';
import {
  SingleInstanceBatchExecutionService,
  type SingleInstanceExecutionItem,
} from '../src/admin/single-instance-batch-execution.service';
import { SingleInstanceNetworkService } from '../src/admin/single-instance-network.service';
import type { SingleInstanceOpenTofuBatchLease } from '../src/admin/single-instance-opentofu-execution.service';
import { SingleInstancesService } from '../src/admin/single-instances.service';
import { SystemConfigService } from '../src/admin/system-config.service';
import { AppModule } from '../src/app.module';
import * as workspaceScope from '../src/auth/cloud-workspace-scope';
import { configureApp } from '../src/bootstrap/configure-app';
import * as adminQueries from '../src/database/admin-queries';
import { AdminTransactionsService } from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { CidrPoolService } from '../src/provisioning/cidr-pool.service';
import * as openstackScheduler from '../src/provisioning/openstack-flavor-scheduler';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import {
  SingleInstanceNetworkBootstrapService,
  singleNetworkWorkspaceKey,
} from '../src/provisioning/single-instance-network-bootstrap';
import {
  createGate as gate,
  ecsTags,
  makeAliyunAccount,
  makeSystemConfigStub,
} from './support/aliyun-harness';
import { withEcsResponseContract } from './support/ecs-response-contract';
import { useFastSingleInstanceVerification } from './support/fast-single-instance-verification';
import {
  markQueuedInstancesAsLegacyNative,
  pumpLegacySingleInstanceWorker,
} from './support/legacy-single-instance-worker';
import { createPrismaStub } from './support/prisma-stub';
import { loginAsStubUser, overrideTestOidc } from './support/test-oidc';

useFastSingleInstanceVerification();

const BASE_ACCOUNT = makeAliyunAccount({
  cloudAccountContextId: 'source-context',
  accountUid: 'source-account',
  accessKeyId: 'fixture',
  accessKeySecret: 'fixture',
});

describe('native-create-intent-recovery & aliyun-rpc-sanitization', () => {
  const owner = { id: 'alice', username: 'Alice', role: 'user' as const };
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  async function fixture() {
    const { prisma, adminTx } = createPrismaStub();
    const profile = await adminQueries.upsertSingleInstanceNetworkProfileQuery(prisma, {
      provider: 'alibaba_cloud',
      cloudAccountUid: BASE_ACCOUNT.accountUid,
      cloudAccountContextId: BASE_ACCOUNT.cloudAccountContextId,
      regionId: BASE_ACCOUNT.defaultRegion,
      zoneId: BASE_ACCOUNT.defaultZoneId,
      vpcId: 'vpc-recovery',
      vpcCidr: '10.99.0.0/16',
      vswitchIds: ['vsw-recovery'],
      vswitchCidrs: ['10.99.1.0/24'],
      securityGroupId: 'sg-recovery',
      securityGroupName: 'recovery',
    });
    const instance: any = await prisma.rangeInstance.create({
      data: {
        name: 'native-recovery',
        ownerUserId: owner.id,
        createdBy: owner.id,
        instanceMode: 'single',
        status: 'pending_create',
        expiresAt: new Date(Date.now() + 3_600_000),
        runtimeCredentials: { entry: { username: 'root', password: 'Synthetic123!' } },
        singleInstanceConfig: {
          executionBackend: 'ecs-native',
          baseName: 'native-recovery',
          quantityIndex: 1,
          hostKey: 'entry',
          hostName: 'recovery',
          platformImageAssetId: 'fixture-image',
          imageId: 'm-fixture',
          imageDisplayName: 'Fixture',
          cpu: 2,
          memory: 4,
          systemDiskSize: 40,
          cloudAccountUid: BASE_ACCOUNT.accountUid,
          cloudAccountContextId: BASE_ACCOUNT.cloudAccountContextId,
          regionId: BASE_ACCOUNT.defaultRegion,
          zoneId: BASE_ACCOUNT.defaultZoneId,
          networkProfileId: profile.id,
          assignedVswitchId: profile.vswitchIds[0],
          resolvedInstanceType: 'ecs.fixture',
        } as any,
      },
    });
    const job = await prisma.provisionJob.create({
      data: { rangeInstanceId: instance.id, jobType: 'create', triggeredBy: owner.id },
    });
    await prisma.rangeInstance.update({
      where: { id: instance.id },
      data: {
        lastJobId: job.id,
        singleInstanceConfig: { ...instance.singleInstanceConfig!, nativeCreateJobId: job.id },
      },
    });
    const config: any = makeSystemConfigStub(BASE_ACCOUNT, { instanceTypeId: 'ecs.fixture' });
    const native = new SingleInstanceBatchExecutionService(prisma, config);
    const tags = {
      CreatedBy: 'cyber-range-platform',
      PlatformScope: 'user',
      PlatformUserId: owner.id,
      RangeInstanceId: instance.id,
    };
    const cloud = new Set(['i-original-accepted']);
    const rpc = jest
      .spyOn(native as any, 'performAliyunRpcRequest')
      .mockImplementation(async (input: any) => {
        const p = input.parameters;
        const meta = {
          RequestId: 'fixture-request',
          PageNumber: Number(p.PageNumber ?? 1),
          PageSize: Number(p.PageSize ?? 100),
        };
        if (input.action === 'RunInstances') {
          cloud.add('i-retry-created');
          return { InstanceIdSets: { InstanceIdSet: ['i-retry-created'] } };
        }
        if (input.action === 'DescribeInstances') {
          const ids = p.InstanceIds ? JSON.parse(p.InstanceIds) : [...cloud];
          const rows = [...cloud]
            .filter((id) => ids.includes(id))
            .map((InstanceId) => ({
              InstanceId,
              Status: 'Running',
              Tags: { Tag: ecsTags(tags) },
              PublicIpAddress: { IpAddress: ['192.0.2.10'] },
              VpcAttributes: { PrivateIpAddress: { IpAddress: ['10.99.1.10'] } },
            }));
          return { ...meta, TotalCount: rows.length, Instances: { Instance: rows } };
        }
        if (input.action === 'DescribeDisks') {
          const ids = p.DiskIds ? JSON.parse(p.DiskIds) : null;
          const rows = [...cloud]
            .filter((id) => (p.InstanceId ? id === p.InstanceId : ids?.includes(`d-${id}`)))
            .map((InstanceId) => ({
              DiskId: `d-${InstanceId}`,
              InstanceId,
              Type: 'system',
              DeleteWithInstance: true,
              Tags: { Tag: ecsTags(tags) },
            }));
          return { ...meta, TotalCount: rows.length, Disks: { Disk: rows } };
        }
        if (input.action === 'DeleteInstances') {
          for (const [k, id] of Object.entries(p))
            if (k.startsWith('InstanceId.')) cloud.delete(id as string);
          return { RequestId: 'deleted' };
        }
        if (input.action === 'TagResources') return { RequestId: 'tagged' };
        throw new Error(`Unexpected fixture RPC: ${input.action}`);
      });
    const worker = new ProvisioningWorkerService(prisma, {} as any, config, native);
    const service = new SingleInstancesService(prisma, config, {} as any, native, worker, {} as any);
    return { prisma, adminTx, instance, job, config, native, cloud, rpc, worker, service };
  }

  it('retains unknown acceptance, recovers legacy retries with original identity, gates fresh create on verified cleanup & protects copied tags', async () => {
    const f1 = await fixture();
    jest
      .spyOn(f1.prisma.singleInstanceNetworkProfile, 'findUnique')
      .mockRejectedValueOnce(new Error('Temporary outage') as never);
    await f1.worker.process(f1.job.id);
    expect(await f1.prisma.rangeInstance.findUnique({ where: { id: f1.instance.id } })).toMatchObject({
      status: 'destroy_failed',
      singleInstanceConfig: { nativeCreateJobId: f1.job.id },
    });
    const r1 = await f1.service.retry(f1.instance.id, owner);
    expect(r1.topologySnapshot?.operation).toBe('destroy');
    await f1.worker.process(r1.id);
    expect([
      (await f1.prisma.rangeInstance.findUnique({ where: { id: f1.instance.id } }))?.status,
      f1.cloud.size,
    ]).toEqual(['destroy_failed', 1]);
    expect(
      f1.rpc.mock.calls.some(([i]: any[]) => i.action === 'DeleteInstances' || i.action === 'RunInstances'),
    ).toBe(false);

    const f2 = await fixture();
    await f2.prisma.provisionJob.update({
      where: { id: f2.job.id },
      data: { status: 'failed', startedAt: new Date(), finishedAt: new Date() },
    });
    await f2.prisma.rangeInstance.update({
      where: { id: f2.instance.id },
      data: {
        status: 'create_failed',
        resourceSummary: { mode: 'ecs-native', hostIds: { entry: 'i-original-accepted' } },
      },
    });
    f2.config.getInstanceTypeAvailabilityInContext.mockRejectedValue(new Error('unavailable'));
    const r2 = await f2.service.retry(f2.instance.id, owner);
    await f2.worker.process(r2.id);
    expect(f2.config.getInstanceTypeAvailabilityInContext).not.toHaveBeenCalled();
    expect(f2.rpc.mock.calls.some(([i]: any[]) => i.action === 'RunInstances')).toBe(false);
    expect(await f2.prisma.rangeInstance.findUnique({ where: { id: f2.instance.id } })).toMatchObject({
      singleInstanceConfig: { nativeCreateJobId: f2.job.id },
      resourceSummary: { hostIds: { entry: 'i-original-accepted' } },
    });
    expect((await f2.prisma.provisionJob.findUnique({ where: { id: r2.id } }))?.status).toBe('succeeded');

    const f3 = await fixture();
    await f3.prisma.rangeInstance.update({
      where: { id: f3.instance.id },
      data: { resourceSummary: { mode: 'ecs-native', hostIds: { entry: 'i-original-accepted' } } },
    });
    jest.spyOn(f3.native as any, 'waitForSystemDisks').mockRejectedValueOnce(new Error('disk outage'));
    await f3.worker.process(f3.job.id);
    expect([
      (await f3.prisma.rangeInstance.findUnique({ where: { id: f3.instance.id } }))?.status,
      f3.cloud.size,
    ]).toEqual(['create_failed', 0]);
    const r3 = await f3.service.retry(f3.instance.id, owner);
    await f3.worker.process(r3.id);
    expect(f3.rpc.mock.calls.filter(([i]: any[]) => i.action === 'RunInstances')).toHaveLength(1);
    expect(f3.cloud).toEqual(new Set(['i-retry-created']));

    const f4 = await fixture();
    await f4.prisma.provisionJob.update({
      where: { id: f4.job.id },
      data: { status: 'failed', startedAt: new Date(), finishedAt: new Date() },
    });
    await f4.prisma.rangeInstance.update({
      where: { id: f4.instance.id },
      data: {
        status: 'destroy_failed',
        resourceSummary: { mode: 'ecs-native', hostIds: { entry: 'i-original-accepted' } },
      },
    });
    f4.cloud.add('i-copied-tags');
    const r4 = await f4.service.retry(f4.instance.id, owner);
    await f4.worker.process(r4.id);
    expect((await f4.prisma.rangeInstance.findUnique({ where: { id: f4.instance.id } }))?.status).toBe(
      'destroy_failed',
    );
    expect(f4.rpc.mock.calls.some(([i]: any[]) => i.action === 'DeleteInstances')).toBe(false);
    expect(f4.cloud).toEqual(new Set(['i-original-accepted', 'i-copied-tags']));
    expect(
      (await f4.prisma.billingLedgerResource.findMany()).some(
        (r: any) => r.cloudResourceId === 'i-copied-tags',
      ),
    ).toBe(false);
  });

  it('sanitizes Aliyun RPC errors, strips secrets/raw messages, rejects malformed bodies & returns valid payloads', async () => {
    const callRpc = (input: Record<string, unknown> = {}) =>
      (
        new SingleInstanceBatchExecutionService(
          {} as unknown as PrismaService,
          {} as unknown as SystemConfigService,
        ) as any
      ).performAliyunRpcRequest({
        accessKeyId: 'synthetic-key',
        accessKeySecret: 'synthetic-secret',
        regionId: 'cn-test',
        action: 'RunInstances',
        method: 'POST',
        parameters: {},
        ...input,
      });

    for (const [status, body, extra, expected, forbidden] of [
      [
        400,
        JSON.stringify({ Code: 'InvalidParameter.Password', Message: 'private-value-123' }),
        {},
        'Aliyun RunInstances request failed with status 400 (InvalidParameter.Password)',
        'private-value-123',
      ],
      [
        400,
        JSON.stringify({ Code: 'IncorrectInstanceStatus.Initializing', Message: 'busy' }),
        { action: 'TerminateInstance' },
        'Aliyun TerminateInstance request failed with status 400 (IncorrectInstanceStatus.Initializing)',
      ],
      [
        404,
        JSON.stringify({ Code: 'InvalidInstanceId.NotFound' }),
        { action: 'TerminateInstance' },
        'Aliyun TerminateInstance request failed with status 404 (InvalidInstanceId.NotFound)',
      ],
      [
        200,
        JSON.stringify({ Code: 'InvalidParameter.Password', Message: 'private-value-456' }),
        {},
        'Aliyun RunInstances rejected: InvalidParameter.Password',
        'private-value-456',
      ],
      [
        200,
        JSON.stringify({ Code: 'not a valid code !', Message: 'raw' }),
        {},
        'Aliyun RunInstances rejected: UNCLASSIFIED',
      ],
    ] as Array<[number, string, Record<string, unknown>, string, string?]>) {
      global.fetch = jest.fn().mockResolvedValue(new Response(body, { status })) as unknown as typeof fetch;
      const err = (await callRpc(extra).catch((v: unknown) => v)) as Error;
      expect(err.message).toBe(expected);
      if (forbidden) expect(err.message).not.toContain(forbidden);
    }

    const ak = 'SyntheticCloudKey0123456789';
    const sk = 'SyntheticCloudSecret0123456789';
    for (const status of [400, 200]) {
      for (const secret of [ak, sk]) {
        global.fetch = jest
          .fn()
          .mockResolvedValue(
            new Response(JSON.stringify({ Code: `Forbidden.${secret}` }), { status }),
          ) as unknown as typeof fetch;
        const err = (await callRpc({ accessKeyId: ak, accessKeySecret: sk }).catch(
          (v: unknown) => v,
        )) as Error;
        expect(err.message).toBe(
          status === 200
            ? 'Aliyun RunInstances rejected: UNCLASSIFIED'
            : 'Aliyun RunInstances request failed with status 400',
        );
        expect(err.message).not.toContain(secret);
      }
    }
    for (const body of [
      '<html>gateway</html>',
      '',
      JSON.stringify({ Code: 'bad code with spaces' }),
      JSON.stringify({ Code: { nested: 'raw' } }),
    ]) {
      global.fetch = jest
        .fn()
        .mockResolvedValue(new Response(body, { status: 502 })) as unknown as typeof fetch;
      expect(((await callRpc().catch((v: unknown) => v)) as Error).message).toBe(
        'Aliyun RunInstances request failed with status 502',
      );
    }
    for (const body of ['private-value-123', '', 'null', '[]', '123']) {
      global.fetch = jest
        .fn()
        .mockResolvedValue(new Response(body, { status: 200 })) as unknown as typeof fetch;
      const err = (await callRpc().catch((v: unknown) => v)) as Error;
      expect(err.message).toBe('Aliyun RunInstances returned an invalid response');
      expect(err.message).not.toMatch(/private-value-123|Unexpected token/);
    }
    global.fetch = jest
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ InstanceIdSets: { InstanceIdSet: ['i-synthetic'] } }), { status: 200 }),
      ) as unknown as typeof fetch;
    await expect(callRpc()).resolves.toEqual({ InstanceIdSets: { InstanceIdSet: ['i-synthetic'] } });
  });
});

describe('single-network-intent & single-opentofu-worker', () => {
  const account = {
    ...BASE_ACCOUNT,
    accountUid: 'test-account',
    cloudAccountContextId: 'test-context',
    accessKeyId: 'never-expose-ak',
    accessKeySecret: 'never-expose-sk',
  };
  const admin = { id: 'creator', role: 'admin' } as any;
  const workspaceKey = singleNetworkWorkspaceKey(
    account.accountUid,
    account.defaultRegion,
    account.defaultZoneId,
  );
  const tags = { CloudAccountUid: account.accountUid, PlatformManaged: 'true' };
  const stateResources = [
    {
      module: 'module.network',
      mode: 'managed',
      type: 'alicloud_vpc',
      name: 'default',
      instances: [{ attributes: { id: 'vpc-fixture', tags } }],
    },
    {
      module: 'module.network',
      mode: 'managed',
      type: 'alicloud_vswitch',
      name: 'default',
      instances: [0, 1, 2].map((i) => ({ index_key: i, attributes: { id: `vsw-fixture-${i}`, tags } })),
    },
    {
      module: 'module.network',
      mode: 'managed',
      type: 'alicloud_security_group',
      name: 'default',
      instances: [{ attributes: { id: 'sg-fixture', tags } }],
    },
  ];
  const addresses = [
    'module.network.alicloud_vpc.default',
    ...[0, 1, 2].map((i) => `module.network.alicloud_vswitch.default[${i}]`),
    'module.network.alicloud_security_group.default',
  ];

  async function netFixture() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'single-network-intent-'));
    const dir = path.join(root, workspaceKey);
    const stub = createPrismaStub();
    const audit = jest.spyOn(adminQueries, 'appendOperationAuditEventQuery');
    const cidr = new CidrPoolService();
    jest.spyOn(cidr, 'getPool').mockReturnValue(['10.80.0.0/16']);
    const bootstrap = new SingleInstanceNetworkBootstrapService(cidr);
    (bootstrap as any).workspacesRootDir = root;
    (bootstrap as any).projectRootDir = path.resolve(__dirname, '../../..');
    let mode: 'success' | 'unknown' | 'complete_then_fail' = 'success';
    const runner = {
      init: jest.fn().mockResolvedValue({}),
      plan: jest.fn().mockResolvedValue({}),
      showPlan: jest
        .fn()
        .mockResolvedValue({
          planned_values: {
            root_module: { resources: addresses.map((address) => ({ mode: 'managed', address })) },
          },
          resource_changes: addresses.map((address) => ({
            mode: 'managed',
            address,
            change: { actions: ['create'] },
          })),
        }),
      apply: jest.fn(async () => {
        const [pending] = await stub.prisma.singleInstanceNetworkProfile.findMany();
        expect(pending).toMatchObject({
          status: 'destroying',
          vpcId: '',
          cloudAccountUid: account.accountUid,
          workspaceKey,
          vpcCidr: '10.80.0.0/16',
        });
        expect(audit.mock.calls.some(([, e]) => e.phase === 'dispatched' && e.targetId === pending.id)).toBe(
          true,
        );
        await fs.writeFile(
          path.join(dir, 'terraform.tfstate'),
          JSON.stringify({
            version: 4,
            serial: 1,
            lineage: 'fixture-network',
            resources: mode === 'unknown' ? [] : stateResources,
          }),
        );
        if (mode !== 'success')
          throw new Error(
            mode === 'unknown' ? 'create response lost' : 'command failed after complete state',
          );
        return {};
      }),
      output: jest
        .fn()
        .mockResolvedValue({
          vpc_id: { value: 'vpc-fixture' },
          vswitch_ids: { value: [0, 1, 2].map((i) => `vsw-fixture-${i}`) },
          security_group_id: { value: 'sg-fixture' },
        }),
      destroy: jest.fn(async () => {
        await fs.writeFile(
          path.join(dir, 'terraform.tfstate'),
          JSON.stringify({ version: 4, serial: 2, lineage: 'fixture-network', resources: [] }),
        );
        return {};
      }),
    };
    (bootstrap as any).runner = runner;
    const mkSvc = (patrol?: any) =>
      new SingleInstanceNetworkService(
        stub.prisma,
        {
          getExecutionAccountContext: async () => account,
          getAccountContext: async () => account,
          getAccountContextById: async () => account,
        } as any,
        bootstrap,
        new CidrPoolService(),
        { assertNetworkUnused: async () => undefined } as any,
        patrol,
        stub.adminTx,
      );
    return {
      root,
      dir,
      prisma: stub.prisma,
      adminTx: stub.adminTx,
      audit,
      runner,
      service: mkSvc(),
      mkSvc,
      setMode: (m: typeof mode) => {
        mode = m;
      },
      cleanup: () => fs.rm(root, { recursive: true, force: true }),
    };
  }

  afterEach(() => jest.restoreAllMocks());

  it('persists network intent/audit before apply, blocks pre-apply/workspace-loss/candidate errors, and clears verified empty applies', async () => {
    const f = await netFixture();
    try {
      const ready = await f.service.ensureDefaultProfile(account, admin.id);
      expect(ready).toMatchObject({ status: 'ready', vpcId: 'vpc-fixture' });
      expect(f.audit.mock.calls.map(([, e]) => e.phase)).toEqual(['dispatched', 'succeeded']);
      expect(JSON.stringify(f.audit.mock.calls.map(([, e]) => e))).not.toMatch(/never-expose-(ak|sk)/);

      await f.service.registerCleanup(
        ready.id,
        'fixture-cleanup',
        new Date(Date.now() - 5000).toISOString(),
        [admin.id],
        admin,
      );
      await f.service.destroy(ready.id, admin, 'fixture-cleanup');
      expect(await f.prisma.singleInstanceNetworkProfile.findUnique({ where: { id: ready.id } })).toBeNull();
      await expect(fs.stat(f.dir)).rejects.toThrow();
      const destroyEvents = f.audit.mock.calls
        .map(([, e]) => e)
        .filter((e) => e.toolName === 'single_instance_network_destroy');
      expect(destroyEvents.map((e) => e.phase)).toEqual(['requested', 'succeeded']);
      expect(destroyEvents[1].sanitizedInput).toMatchObject({
        networkProfileId: ready.id,
        vpcId: 'vpc-fixture',
        workspaceKey,
        cleanupRunId: 'fixture-cleanup',
      });

      // Pre-apply intent persistence failures
      for (const failure of ['database', 'audit', 'double-db'] as const) {
        const ff = await netFixture();
        const upsertSpy =
          failure === 'audit'
            ? null
            : jest
                .spyOn(adminQueries, 'upsertSingleInstanceNetworkProfileQuery')
                .mockRejectedValue(new Error('database unavailable'));
        const origGet = adminQueries.getSingleInstanceNetworkProfileQuery;
        const getSpy =
          failure === 'double-db'
            ? jest
                .spyOn(adminQueries, 'getSingleInstanceNetworkProfileQuery')
                .mockImplementationOnce((...a) => origGet(...a))
                .mockRejectedValue(new Error('database unavailable'))
            : null;
        try {
          if (failure === 'audit') ff.audit.mockRejectedValueOnce(new Error('audit unavailable'));
          await expect(ff.service.ensureDefaultProfile(account, admin.id)).rejects.toThrow();
          expect(ff.runner.apply).not.toHaveBeenCalled();
          if (failure === 'double-db')
            await expect(fs.stat(path.join(ff.dir, '.range-apply-started'))).resolves.toBeDefined();
          else {
            upsertSpy?.mockRestore();
            expect(await ff.prisma.singleInstanceNetworkProfile.findMany()).toEqual([]);
            await expect(ff.service.ensureDefaultProfile(account, admin.id)).resolves.toMatchObject({
              status: 'ready',
            });
          }
        } finally {
          upsertSpy?.mockRestore();
          getSpy?.mockRestore();
          await ff.cleanup();
        }
      }

      // Unknown empty apply: cloud-tag candidate preserved vs empty scan destroyed, complete-then-fail compensation & workspace loss
      f.setMode('unknown');
      await expect(f.service.ensureDefaultProfile(account, admin.id)).rejects.toThrow('cleanup is required');
      const evPath = path.join(f.dir, '.range-apply-started');
      const ev = JSON.parse(await fs.readFile(evPath, 'utf8'));
      ev.submittedAt = new Date(Date.now() - 120_000).toISOString();
      ev.addresses.push('module.network.alicloud_security_group_rule.open_all_ingress');
      ev.createAddresses.push('module.network.alicloud_security_group_rule.open_all_ingress');
      await fs.writeFile(evPath, JSON.stringify(ev));
      const [pending] = await f.prisma.singleInstanceNetworkProfile.findMany();

      const svcFound = f.mkSvc({
        findAliyunDefaultNetworkCandidates: async () => [{ type: 'vpc', id: 'vpc-late' }],
      });
      await svcFound.registerCleanup(
        pending.id,
        'unknown-candidate',
        new Date(Date.now() - 300_000).toISOString(),
        [admin.id],
        admin,
      );
      await expect(svcFound.destroy(pending.id, admin, 'unknown-candidate')).rejects.toThrow(
        'tagged cloud resources',
      );
      await expect(fs.stat(evPath)).resolves.toBeDefined();

      const patrol = { findAliyunDefaultNetworkCandidates: jest.fn().mockResolvedValue([]) };
      await expect(f.mkSvc(patrol).destroy(pending.id, admin, 'unknown-candidate')).resolves.toMatchObject({
        status: 'destroyed',
        vpcId: '',
      });
      expect(patrol.findAliyunDefaultNetworkCandidates).toHaveBeenCalledWith(
        expect.objectContaining({ accountUid: account.accountUid }),
        expect.objectContaining({ id: pending.id }),
      );
      await expect(fs.stat(f.dir)).rejects.toThrow();

      f.setMode('complete_then_fail');
      await expect(f.service.ensureDefaultProfile(account, admin.id)).rejects.toThrow('command failed');
      expect(await f.prisma.singleInstanceNetworkProfile.findMany()).toEqual([]);
      jest
        .spyOn(f.prisma.singleInstanceNetworkProfile, 'delete')
        .mockRejectedValueOnce(new Error('db delete failed') as never);
      await expect(f.service.ensureDefaultProfile(account, admin.id)).rejects.toThrow('cleanup is required');
      const [p2] = await f.prisma.singleInstanceNetworkProfile.findMany();
      await f.service.registerCleanup(
        p2.id,
        'rec',
        new Date(Date.now() - 5000).toISOString(),
        [admin.id],
        admin,
      );
      await f.service.destroy(p2.id, admin, 'rec');
      expect(await f.prisma.singleInstanceNetworkProfile.findMany()).toEqual([]);

      f.setMode('unknown');
      await expect(f.service.ensureDefaultProfile(account, admin.id)).rejects.toThrow('cleanup is required');
      await fs.rm(f.dir, { recursive: true, force: true });
      await expect(f.service.ensureDefaultProfile(account, admin.id)).rejects.toThrow('cleanup is required');
    } finally {
      await f.cleanup();
    }
  });

  it('claims OpenTofu batches behind leases, isolates recovery/legacy deletes, recovers 50 early-running members, pages >100 & schedules readiness polls', async () => {
    const snapshot = {
      provider: 'alibaba_cloud',
      defaultRegion: 'cn-hangzhou',
      defaultZoneId: 'cn-hangzhou-h',
      accessKeyId: 'fixture',
      accessKeySecret: 'fixture',
    };
    const config = { getSnapshot: async () => snapshot };
    async function mkWorker(quantity = 2) {
      const { prisma, adminTx } = createPrismaStub();
      const batch = await prisma.singleInstanceBatch.create({
        data: {
          name: 'queued-tofu',
          platformImageAssetId: 'asset',
          imageId: 'image',
          imageDisplayName: 'fixture',
          cpu: 2,
          memory: 4,
          systemDiskSize: 40,
          quantity,
          ownerUserId: 'owner-a',
        },
      });
      const items = [];
      for (let i = 0; i < quantity; i++) {
        const inst: any = await prisma.rangeInstance.create({
          data: {
            name: `single-${i}`,
            instanceMode: 'single',
            status: 'pending_create',
            ownerUserId: 'owner-a',
            singleInstanceBatchId: batch.id,
            singleInstanceConfig: {
              executionBackend: 'opentofu',
              cloudAccountContextId: 'context-a',
              cloudAccountUid: 'uid-a',
              regionId: 'cn-hangzhou',
              zoneId: 'cn-hangzhou-h',
              networkProfileId: 'profile-a',
              baseName: 'single',
              hostName: null,
              quantityIndex: i + 1,
              hostKey: `host-${i}`,
              platformImageAssetId: 'asset',
              imageId: 'image',
              imageDisplayName: 'fixture',
              cpu: 2,
              memory: 4,
              systemDiskSize: 40,
            } as any,
          },
        });
        const job = await prisma.provisionJob.create({
          data: { rangeInstanceId: inst.id, jobType: 'create', triggeredBy: 'owner-a' },
        });
        items.push({
          instance: (await prisma.rangeInstance.update({
            where: { id: inst.id },
            data: { lastJobId: job.id },
          })) as any,
          job,
        });
      }
      const native = {
        executeCreateBatch: jest.fn(),
        executeDestroyBatch: jest.fn(),
        refreshSingleInstanceAccessEntry: jest.fn(),
      };
      const tofu = {
        executeCreateBatch: jest.fn(
          async (claimed: SingleInstanceExecutionItem[], lease: SingleInstanceOpenTofuBatchLease) => {
            await lease.assertCurrent();
            for (const item of claimed)
              await adminTx.commitSingleInstanceClaim(
                item.job,
                {
                  status: 'running',
                  resourceSummary: {
                    mode: 'opentofu',
                    hostIds: { [item.instance.singleInstanceConfig!.hostKey]: `i-${item.instance.id}` },
                  },
                  accessEntry: { hostRole: 'host', publicIp: '192.0.2.1', privateIp: null, ssh: null },
                },
                { status: 'succeeded', finishedAt: new Date() },
              );
          },
        ),
        executeDestroyBatch: jest.fn(
          async (claimed: SingleInstanceExecutionItem[], lease: SingleInstanceOpenTofuBatchLease) => {
            await lease.assertCurrent();
            for (const item of claimed)
              await adminTx.commitSingleInstanceClaim(
                item.job,
                { status: 'destroyed', resourceSummary: null, accessEntry: null },
                { status: 'succeeded', finishedAt: new Date() },
              );
          },
        ),
      };
      return {
        prisma,
        adminTx,
        batch,
        items,
        native,
        tofu,
        worker: new ProvisioningWorkerService(
          prisma,
          {} as any,
          config as any,
          native as any,
          {} as any,
          tofu as any,
        ),
      };
    }

    const f1 = await mkWorker(2);
    await f1.worker.process(f1.items[0].job.id);
    const normal = await f1.prisma.provisionJob.create({
      data: { rangeInstanceId: f1.items[0].instance.id, jobType: 'destroy', triggeredBy: 'owner-a' },
    });
    const recovery = await f1.prisma.provisionJob.create({
      data: {
        rangeInstanceId: f1.items[1].instance.id,
        jobType: 'destroy',
        triggeredBy: 'resource-alert:admin',
        topologySnapshot: { resourceAlertPlan: { mode: 'confirmed_inventory' } } as any,
      },
    });
    for (const [it, j] of [
      [f1.items[0], normal],
      [f1.items[1], recovery],
    ] as const)
      await f1.prisma.rangeInstance.update({
        where: { id: it.instance.id },
        data: { status: 'pending_destroy', lastJobId: j.id },
      });
    await f1.worker.process(normal.id);
    expect([
      f1.tofu.executeDestroyBatch.mock.calls[0][0].map((i: any) => i.job.id),
      (await f1.prisma.provisionJob.findUnique({ where: { id: recovery.id } }))?.status,
      f1.native.executeDestroyBatch.mock.calls.length,
    ]).toEqual([[normal.id], 'pending', 0]);

    const f50 = await mkWorker(50);
    for (const it of f50.items.slice(0, 20))
      await f50.prisma.rangeInstance.update({ where: { id: it.instance.id }, data: { status: 'running' } });
    await f50.prisma.provisionJob.update({
      where: { id: f50.items[48].job.id },
      data: { status: 'succeeded' },
    });
    await f50.prisma.rangeInstance.update({
      where: { id: f50.items[48].instance.id },
      data: { status: 'running' },
    });
    await f50.prisma.provisionJob.update({
      where: { id: f50.items[49].job.id },
      data: { status: 'succeeded' },
    });
    const refJob = await f50.prisma.provisionJob.create({
      data: { rangeInstanceId: f50.items[49].instance.id, jobType: 'refresh_status', triggeredBy: 'owner-a' },
    });
    await f50.prisma.rangeInstance.update({
      where: { id: f50.items[49].instance.id },
      data: { status: 'running', lastJobId: refJob.id },
    });
    await f50.worker.process(f50.items[20].job.id);
    expect([
      f50.tofu.executeCreateBatch.mock.calls.length,
      f50.tofu.executeCreateBatch.mock.calls[0][0].length,
      (await f50.prisma.provisionJob.findUnique({ where: { id: refJob.id } }))?.status,
    ]).toEqual([1, 48, 'pending']);

    const fRace = await mkWorker(3);
    const paused = gate();
    const started = gate();
    const orig = fRace.tofu.executeCreateBatch.getMockImplementation()!;
    fRace.tofu.executeCreateBatch.mockImplementation(async (items, lease) => {
      started.release();
      await paused.promise;
      await orig(items, lease);
    });
    const second = new ProvisioningWorkerService(
      fRace.prisma,
      {} as any,
      config as any,
      fRace.native as any,
      {} as any,
      fRace.tofu as any,
    );
    const firstRun = fRace.worker.process(fRace.items[0].job.id);
    await started.promise;
    await second.process(fRace.items[1].job.id);
    expect([
      fRace.tofu.executeCreateBatch.mock.calls.length,
      (second as any).failedTaskRetryAfter.has(`single-batch:${fRace.batch.id}`),
    ]).toEqual([1, true]);
    paused.release();
    await firstRun;
    expect((await fRace.prisma.provisionJob.findMany()).every((j: any) => j.status === 'succeeded')).toBe(
      true,
    );

    const fLeg = await mkWorker(1);
    const legItem = fLeg.items[0];
    await fLeg.prisma.provisionJob.update({ where: { id: legItem.job.id }, data: { status: 'succeeded' } });
    const dJob = await fLeg.prisma.provisionJob.create({
      data: { rangeInstanceId: legItem.instance.id, jobType: 'destroy', triggeredBy: 'owner-a' },
    });
    await fLeg.prisma.rangeInstance.update({
      where: { id: legItem.instance.id },
      data: {
        status: 'pending_destroy',
        lastJobId: dJob.id,
        singleInstanceConfig: { ...legItem.instance.singleInstanceConfig!, executionBackend: 'ecs-native' },
      },
    });
    await fLeg.worker.process(dJob.id);
    expect([
      fLeg.native.executeDestroyBatch.mock.calls.length,
      fLeg.tofu.executeDestroyBatch.mock.calls.length,
    ]).toEqual([1, 0]);

    const fPage = await mkWorker(101);
    const pGate = gate();
    const other = await fPage.prisma.rangeInstance.create({
      data: {
        name: 'other-user',
        instanceMode: 'single',
        status: 'pending_create',
        ownerUserId: 'owner-b',
        singleInstanceBatchId: 'other-batch',
      },
    });
    await fPage.prisma.provisionJob.create({
      data: { rangeInstanceId: other.id, jobType: 'create', triggeredBy: 'owner-b' },
    });
    const calls = jest.spyOn(fPage.worker, 'process').mockImplementation(() => pGate.promise);
    expect(await (fPage.worker as any).startEligiblePendingJobs()).toBe(2);
    expect(calls).toHaveBeenCalledTimes(2);
    pGate.release();
    await Promise.all([...(fPage.worker as any).activeTasks]);

    const fPoll = await mkWorker(1);
    const pItem = fPoll.items[0];
    await fPoll.prisma.provisionJob.update({ where: { id: pItem.job.id }, data: { status: 'succeeded' } });
    const refresh = await fPoll.prisma.provisionJob.create({
      data: { rangeInstanceId: pItem.instance.id, jobType: 'refresh_status', triggeredBy: 'owner-a' },
    });
    await fPoll.prisma.rangeInstance.update({
      where: { id: pItem.instance.id },
      data: {
        status: 'creating',
        lastJobId: refresh.id,
        resourceSummary: {
          mode: 'opentofu',
          hostIds: { [pItem.instance.singleInstanceConfig!.hostKey]: 'i-pending' },
        },
      },
    });
    const readonly = new SingleInstanceBatchExecutionService(fPoll.prisma, {
      ...config,
      getAccountContextById: async () => ({
        ...snapshot,
        cloudAccountContextId: 'context-a',
        accountUid: 'uid-a',
        accountUidResolved: true,
      }),
    } as any);
    jest
      .spyOn(readonly as any, 'describeInstances')
      .mockResolvedValue([
        {
          instanceId: 'i-pending',
          status: 'Starting',
          instanceName: 'fixture',
          hostName: '',
          privateIp: null,
          publicIp: null,
          tags: {},
        },
      ]);
    const before = new Date();
    await new ProvisioningWorkerService(
      fPoll.prisma,
      {} as any,
      config as any,
      readonly,
      {} as any,
      fPoll.tofu as any,
    ).process(refresh.id);
    const queued: any = (await fPoll.prisma.provisionJob.findMany()).find(
      (j: any) => j.status === 'pending',
    )!;
    expect([
      queued.jobType,
      queued.availableAt!.getTime() >= before.getTime() + 2000,
      (readonly as any).inFlight,
    ]).toEqual(['refresh_status', true, 0]);
    expect(await adminQueries.listPendingProvisionJobsQuery(fPoll.prisma, { now: before })).toEqual([]);
    expect(
      (await adminQueries.listPendingProvisionJobsQuery(fPoll.prisma, { now: queued.availableAt })).map(
        (j) => j.id,
      ),
    ).toEqual([queued.id]);
  });
});

describe('SingleInstancesService unit rules & OpenStack flavor/BFV', () => {
  beforeEach(() =>
    jest
      .spyOn(imageCapacity, 'readAliyunImageSystemDisk')
      .mockImplementation(async (_a, imageId) => ({
        imageId,
        minimumSystemDiskSize: 20,
        requestId: 'image-request',
      })),
  );
  afterEach(() => jest.restoreAllMocks());

  function createLaunchFixture() {
    const { prisma, adminTx } = createPrismaStub();
    const account = {
      ...BASE_ACCOUNT,
      cloudAccountContextId: 'context-1',
      accountUid: 'account-1',
      defaultRegion: 'cn-test',
      defaultZoneId: 'cn-test-a',
      accessKeyId: 'synthetic-key',
      accessKeySecret: 'synthetic-secret',
      imageImportBucket: 'synthetic-bucket',
    };
    const image = {
      id: 'asset-1',
      enabled: true,
      visibility: 'platform',
      provider: account.provider,
      accountUid: account.accountUid,
      regionId: account.defaultRegion,
      sourceSnapshotId: 'source-1',
      imageId: 'm-fixture',
      displayName: 'Ubuntu',
      defaultHostName: null,
    };
    const source = {
      id: 'source-1',
      isAvailable: true,
      osType: 'linux',
      platform: null as string | null,
      imageId: image.imageId,
      provider: image.provider,
      accountUid: image.accountUid,
      regionId: image.regionId,
    };
    const getAssetSpy = jest
      .spyOn(adminQueries, 'getPlatformImageAssetByIdQuery')
      .mockImplementation(async () => ({ ...image }) as never);
    const getSnapSpy = jest
      .spyOn(prisma.cloudImageSnapshot, 'findUnique')
      .mockImplementation((async () => ({ ...source })) as never);
    const availability = {
      exactAvailable: true,
      matches: [{ instanceTypeId: 'ecs.fixture' }],
      warning: null,
    };
    const config = {
      getExecutionAccountContext: jest.fn().mockImplementation(async () => ({ ...account })),
      getInstanceTypeAvailabilityInContext: jest.fn().mockResolvedValue(availability),
    };
    let inControlLock = false;
    const origControlLock = adminTx.withSingleInstanceControlLock.bind(adminTx);
    const controlLockSpy = jest.spyOn(adminTx, 'withSingleInstanceControlLock').mockImplementation((work) =>
      origControlLock(async () => {
        inControlLock = true;
        try {
          return await work();
        } finally {
          inControlLock = false;
        }
      }),
    );
    const profile = {
      id: 'network-1',
      provider: account.provider,
      cloudAccountUid: account.accountUid,
      regionId: account.defaultRegion,
      zoneId: account.defaultZoneId,
      vpcId: 'vpc-fixture',
      vpcCidr: '10.200.0.0/16',
      vswitchIds: ['vsw-1', 'vsw-2', 'vsw-3'],
      vswitchCidrs: ['10.200.1.0/24', '10.200.2.0/24', '10.200.3.0/24'],
      securityGroupId: 'sg-fixture',
    };
    jest.spyOn(prisma.singleInstanceNetworkProfile, 'findUnique').mockResolvedValue(profile as never);
    const network = {
      ensureDefaultProfile: jest.fn().mockImplementation(async () => {
        expect(inControlLock).toBe(true);
        return profile;
      }),
      allocateVswitch: SingleInstanceNetworkService.prototype.allocateVswitch,
    };
    const worker = { dispatch: jest.fn() };
    const service = new SingleInstancesService(
      prisma,
      config as unknown as SystemConfigService,
      network as unknown as SingleInstanceNetworkService,
      {
        resolveInstanceAccount: jest.fn().mockResolvedValue(account),
      } as unknown as SingleInstanceBatchExecutionService,
      worker as unknown as ProvisioningWorkerService,
      {} as RangeInstanceNodeActionsService,
      undefined,
      undefined,
      adminTx,
    );
    const input = {
      name: 'queued-single',
      platformImageAssetId: image.id,
      cpu: 2,
      memory: 2,
      quantity: 2,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    };
    const actor = { id: 'user-1', role: 'user' as const, username: 'fixture' };
    return {
      prisma,
      adminTx,
      getAssetSpy,
      getSnapSpy,
      controlLockSpy,
      account,
      image,
      source,
      availability,
      config,
      network,
      worker,
      service,
      input,
      actor,
    };
  }

  function setupOpenStackFixture(opts: {
    imageId: string;
    minDisk: number;
    flavors: Array<{ id: string; name: string; vcpus: number; ram: number; disk: number; disabled: boolean }>;
    hasCinder?: boolean;
  }) {
    const f = createLaunchFixture();
    const osAccount = {
      ...f.account,
      provider: 'openstack' as const,
      defaultRegion: 'RegionOne',
      defaultZoneId: 'nova',
      providerConfig: { authUrl: 'http://127.0.0.1:5000/v3', bootFromVolume: false },
    };
    f.getAssetSpy.mockImplementation(
      async () =>
        ({ ...f.image, provider: 'openstack', regionId: 'RegionOne', imageId: opts.imageId }) as never,
    );
    f.getSnapSpy.mockImplementation((async () => ({
      ...f.source,
      provider: 'openstack',
      regionId: 'RegionOne',
      imageId: opts.imageId,
    })) as never);
    f.config.getExecutionAccountContext.mockImplementation(async () => ({ ...osAccount }));
    const fakeOsClient = {
      listFlavors: jest.fn(async () => opts.flavors),
      hasService: jest.fn(async (svc: string) => Boolean(opts.hasCinder) && svc === 'volumev3'),
      getComputeLimits: jest.fn(async () => ({
        maxTotalInstances: 10,
        totalInstancesUsed: 0,
        maxTotalCores: 32,
        totalCoresUsed: 0,
        maxTotalRAMSize: 65536,
        totalRAMUsed: 0,
      })),
      getImage: jest.fn(async () => ({
        id: opts.imageId,
        name: 'Ubuntu 24.04',
        status: 'active',
        minDisk: opts.minDisk,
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
    jest
      .spyOn(openstackScheduler, 'createOpenStackClientForProvisioning')
      .mockReturnValue(fakeOsClient as never);
    const selectFlavorsSpy = jest.spyOn(openstackScheduler, 'selectOpenStackHostFlavors');
    jest
      .spyOn(openstackScheduler, 'assertOpenStackImagesAvailable')
      .mockResolvedValue({
        [opts.imageId]: {
          imageId: opts.imageId,
          name: 'Ubuntu 24.04',
          minimumSystemDiskSize: opts.minDisk,
          isWindows: false,
          image: { id: opts.imageId, name: 'Ubuntu 24.04', status: 'active', minDisk: opts.minDisk } as never,
        },
      });
    const quotaSpy = jest
      .spyOn(openstackScheduler, 'assertOpenStackNetworkAndVolumeQuotas')
      .mockResolvedValue(undefined);
    return { f, osAccount, fakeOsClient, selectFlavorsSpy, quotaSpy };
  }

  it('enforces credential visibility, Alibaba validation, atomic intake, context/image rechecks, batch destroy/retry guards & OpenStack flavor/BFV', async () => {
    const f = createLaunchFixture();
    const caller = { ...f.actor, rbacMode: 'enforce' as const, permissions: ['range.credentials.read'] };
    const runtimeCredentials = { host: { username: 'root', password: 'SyntheticPassword123!' } };
    const accessEntry = {
      hostRole: 'host',
      publicIp: '203.0.113.10',
      privateIp: '10.0.0.10',
      ssh: 'ssh root@203.0.113.10',
    };
    const priv = await f.prisma.rangeInstance.create({
      data: {
        instanceMode: 'single',
        status: 'running',
        ownerUserId: caller.id,
        runtimeCredentials,
        accessEntry,
        name: 'Private',
      },
    });
    const cls = await f.prisma.rangeInstance.create({
      data: {
        instanceMode: 'single',
        status: 'running',
        ownerUserId: caller.id,
        runtimeCredentials,
        accessEntry,
        name: 'Class',
        teachingAttemptId: 'att',
        teachingPaperItemId: 'item',
      },
    });
    await expect(f.service.getAccessById(priv.id, caller)).resolves.toEqual({
      id: priv.id,
      runtimeCredentials,
      accessEntry,
    });
    await expect(f.service.getAccessById(cls.id, caller)).rejects.toThrow(
      '班级或来源不明的实例不能从通用入口读取凭据',
    );
    const { standaloneInstances } = await f.service.list(caller);
    expect(standaloneInstances.find((r) => r.id === priv.id)).toMatchObject({
      source: 'private',
      runtimeCredentials,
      accessEntry,
    });
    expect(standaloneInstances.find((r) => r.id === cls.id)).toMatchObject({
      source: 'class',
      runtimeCredentials: null,
      accessEntry: { publicIp: accessEntry.publicIp, ssh: null },
    });

    const packedInst = await f.prisma.rangeInstance.create({
      data: {
        name: 'packed-src',
        cloudProvider: 'alibaba_cloud',
        instanceMode: 'single',
        ownerUserId: f.actor.id,
        singleInstanceConfig: {
          cloudAccountContextId: 'ctx',
          cloudAccountUid: '123456',
          regionId: 'cn-hangzhou',
          hostKey: 'host',
        } as never,
      },
    });
    const art = await f.prisma.packedImageArtifact.create({
      data: {
        cloudProvider: 'alibaba_cloud',
        cloudAccountContextId: 'ctx',
        cloudAccountUid: '123456',
        regionId: 'cn-hangzhou',
        ownerUserId: f.actor.id,
        sourceRangeInstanceId: packedInst.id,
        sourceHostKey: 'host',
        sourceInstanceId: 'i-src',
        sourceDiskIds: ['d-src'],
        status: 'creating',
        errorMessage: 'private raw',
      } as any,
    });
    expect(await f.service.getById(packedInst.id, f.actor as never)).toMatchObject({
      packedImageArtifacts: [
        expect.objectContaining({ id: art.id, phase: 'unknown', cloudErrorCode: 'UNKNOWN' }),
      ],
    });
    await expect(f.service.getById(packedInst.id, { ...f.actor, id: 'foreign' } as never)).rejects.toThrow();

    // Alibaba min disk, expiry, OS-aware password validation
    jest
      .mocked(imageCapacity.readAliyunImageSystemDisk)
      .mockResolvedValue({ imageId: f.image.imageId, minimumSystemDiskSize: 64, requestId: 'req' });
    await expect(f.service.launch({ ...f.input, systemDiskSize: 40 }, f.actor.id)).rejects.toThrow('64 GiB');
    await expect(
      f.service.launch({ ...f.input, expiresAt: '2020-01-01T00:00:00.000Z' }, f.actor.id),
    ).rejects.toThrow('到期时间');
    await expect(
      f.service.launch(
        { ...f.input, expiresAt: new Date(Date.now() + 1100 * 86_400_000).toISOString() },
        f.actor.id,
      ),
    ).rejects.toThrow('1095');
    for (const [password, msg] of [
      ['abcdefgh', '密码不符合阿里云 ECS 要求'],
      ['Abcd 1234!', '不能包含空格'],
      ['Abcd123中!', '不能包含中文'],
    ])
      await expect(f.service.launch({ ...f.input, password }, f.actor.id)).rejects.toThrow(msg);
    expect(f.controlLockSpy).not.toHaveBeenCalled();
    expect((await f.service.launch(f.input, f.actor.id)).batch.systemDiskSize).toBe(64);

    const fWin = createLaunchFixture();
    fWin.getSnapSpy.mockResolvedValue({
      ...fWin.source,
      osType: 'windows',
      platform: 'Windows Server 2022',
    } as never);
    await expect(
      fWin.service.launch({ ...fWin.input, password: '/Abcd1234' }, fWin.actor.id),
    ).rejects.toThrow('Windows 实例密码不能以“/”开头');
    const fLin = createLaunchFixture();
    fLin.image.displayName = 'Windows training Ubuntu';
    fLin.getSnapSpy.mockResolvedValue({ ...fLin.source, osType: 'linux', platform: null } as never);
    await expect(
      fLin.service.launch({ ...fLin.input, password: '/Abcd1234' }, fLin.actor.id),
    ).resolves.toMatchObject({ batch: { quantity: 2 } });

    // Atomic rollback, lock-free cloud precheck, context mutation & image recheck
    const fTx = createLaunchFixture();
    const before = await fTx.prisma.rangeInstance.findMany();
    jest
      .spyOn(fTx.prisma.provisionJob, 'createMany')
      .mockRejectedValueOnce(new Error('injected failure') as never);
    await expect(fTx.service.launch(fTx.input, fTx.actor.id)).rejects.toThrow('injected failure');
    expect(await fTx.prisma.rangeInstance.findMany()).toEqual(before);

    for (const field of [
      'cloudAccountContextId',
      'accountUid',
      'defaultRegion',
      'defaultZoneId',
      'accessKeyId',
      'accessKeySecret',
      'imageImportBucket',
    ] as const) {
      const fc = createLaunchFixture();
      fc.config.getInstanceTypeAvailabilityInContext.mockImplementation(async () => {
        fc.account[field] = `changed-${field}`;
        return fc.availability;
      });
      await expect(fc.service.launch(fc.input, fc.actor.id)).rejects.toThrow('云账号配置');
      expect(fc.network.ensureDefaultProfile).not.toHaveBeenCalled();
    }
    for (const target of ['image', 'source'] as const) {
      const fi = createLaunchFixture();
      const prep = fi.network.ensureDefaultProfile.getMockImplementation()!;
      fi.network.ensureDefaultProfile.mockImplementationOnce(async () => {
        const p = await prep();
        if (target === 'image') fi.image.enabled = false;
        else fi.source.isAvailable = false;
        return p;
      });
      await expect(fi.service.launch(fi.input, fi.actor.id)).rejects.toThrow(
        target === 'image' ? 'not found' : 'exporting',
      );
    }

    // Unfinished batch destroy block + retry intent freeze
    const fBlock = createLaunchFixture();
    const launched = await fBlock.service.launch(fBlock.input, fBlock.actor.id);
    for (const m of launched.instances)
      await fBlock.prisma.rangeInstance.update({ where: { id: m.id }, data: { status: 'running' } });
    await expect(fBlock.service.destroy(launched.instances[0].id, fBlock.actor as never)).rejects.toThrow(
      '批次仍在创建',
    );
    await expect(fBlock.service.destroyBatch(launched.batch.id, fBlock.actor as never)).rejects.toThrow(
      '批次仍在创建',
    );
    for (const m of launched.instances)
      await fBlock.prisma.provisionJob.update({
        where: { id: m.lastJobId! },
        data: { status: 'succeeded', finishedAt: new Date() },
      });
    await fBlock.service.destroyBatch(launched.batch.id, fBlock.actor as never);
    await fBlock.prisma.rangeInstance.update({
      where: { id: launched.instances[0].id },
      data: { status: 'destroy_failed' },
    });
    expect(await fBlock.service.retry(launched.instances[0].id, fBlock.actor as never)).toMatchObject({
      status: 'pending',
      topologySnapshot: expect.objectContaining({ operation: 'destroy' }),
    });

    // OpenStack explicit flavor + auto-BFV + Cinder quota
    const s1 = setupOpenStackFixture({
      imageId: '660e8400-e29b-41d4-a716-446655440010',
      minDisk: 25,
      flavors: [
        { id: 'f20', name: 'cr.2c2g.20g', vcpus: 2, ram: 2048, disk: 20, disabled: false },
        { id: 'f40', name: 'cr.2c2g.40g', vcpus: 2, ram: 2048, disk: 40, disabled: false },
        { id: 'fdis', name: 'cr.disabled', vcpus: 4, ram: 4096, disk: 40, disabled: true },
      ],
    });
    await expect(
      s1.f.service.launch({ ...s1.f.input, quantity: 1, flavorName: 'cr.disabled' }, s1.f.actor.id),
    ).rejects.toThrow('不存在或已禁用');
    await expect(
      s1.f.service.launch({ ...s1.f.input, quantity: 1, flavorName: 'cr.2c2g.20g' }, s1.f.actor.id),
    ).rejects.toThrow('25 GiB');
    const exact = await s1.f.service.launch(
      { ...s1.f.input, cpu: 1, memory: 1, quantity: 1, flavorName: 'cr.2c2g.40g' },
      s1.f.actor.id,
    );
    expect([
      exact.batch.cpu,
      exact.batch.systemDiskSize,
      exact.instances[0]?.singleInstanceConfig?.resolvedInstanceType,
    ]).toEqual([2, 40, 'cr.2c2g.40g']);

    const s2 = setupOpenStackFixture({
      imageId: '660e8400-e29b-41d4-a716-446655440011',
      minDisk: 10,
      hasCinder: true,
      flavors: [
        { id: 'f2', name: 'cr.2c2g', vcpus: 2, ram: 2048, disk: 20, disabled: false },
        { id: 'f4', name: 'cr.4c8g', vcpus: 4, ram: 8192, disk: 60, disabled: false },
      ],
    });
    for (const [flavorName, systemDiskSize, expectedBfv, expectedVol] of [
      ['cr.2c2g', 25, true, { volumes: 1, gigabytes: 25 }],
      ['cr.4c8g', 20, true, { volumes: 1, gigabytes: 20 }],
      ['cr.2c2g', 20, false, undefined],
    ] as const) {
      const res = await s2.f.service.launch(
        { ...s2.f.input, quantity: 1, flavorName, systemDiskSize },
        s2.f.actor.id,
      );
      expect([res.batch.systemDiskSize, res.instances[0]?.singleInstanceConfig?.bootFromVolume]).toEqual([
        systemDiskSize,
        expectedBfv,
      ]);
      expect(s2.quotaSpy).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ volume: expectedVol }),
        expect.anything(),
      );
    }
  });
});

describe('Single instances HTTP API & legacy native worker e2e', () => {
  const futureExpiration = new Date(Date.now() + 48 * 3600_000).toISOString();
  let app: INestApplication;
  let stub: ReturnType<typeof createPrismaStub>;
  let prisma: PrismaService;
  let fetchMock: jest.SpiedFunction<typeof fetch>;
  let bootstrapServiceStub: { bootstrapDefaultProfile: jest.Mock; readRecoveryProfile: jest.Mock };
  let adminToken: string;
  let platformAssetId: string;

  beforeAll(async () => {
    process.env.ADMIN_USERNAME = 'admin';
    process.env.ADMIN_PASSWORD = 'change-me';
    process.env.ADMIN_TOKEN = 'dev-admin-token';
    jest
      .spyOn(imageCapacity, 'readAliyunImageSystemDisk')
      .mockImplementation(async (_a, imageId) => ({
        imageId,
        minimumSystemDiskSize: 20,
        requestId: 'img-req',
      }));
    jest.spyOn(workspaceScope, 'requireCurrentCloudWorkspaceId').mockReturnValue('legacy-unbound');
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(withEcsResponseContract(async () => Response.json({ RequestId: 'ok' })));
    const implement = fetchMock.mockImplementation.bind(fetchMock);
    fetchMock.mockImplementation = ((handler: typeof fetch) =>
      implement(withEcsResponseContract(handler))) as typeof fetchMock.mockImplementation;

    bootstrapServiceStub = {
      readRecoveryProfile: jest.fn().mockResolvedValue(null),
      bootstrapDefaultProfile: jest
        .fn()
        .mockResolvedValue({
          provider: 'alibaba_cloud',
          regionId: 'cn-hangzhou',
          zoneId: 'cn-hangzhou-h',
          vpcId: 'vpc-bootstrap-real',
          vpcCidr: '10.200.0.0/16',
          vswitchIds: ['vsw-1', 'vsw-2', 'vsw-3'],
          vswitchCidrs: ['10.200.1.0/24', '10.200.2.0/24', '10.200.3.0/24'],
          securityGroupId: 'sg-bootstrap-real',
          securityGroupName: 'default-open-all',
        }),
    };
    stub = createPrismaStub();
    prisma = stub.prisma;
    const accountCtx = {
      ...BASE_ACCOUNT,
      accountUid: 'single-test-account',
      cloudAccountContextId: 'single-test-context',
    };
    const moduleRef = await overrideTestOidc(Test.createTestingModule({ imports: [AppModule] }), prisma)
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(AdminTransactionsService)
      .useValue(stub.adminTx)
      .overrideProvider(SystemConfigService)
      .useValue(makeSystemConfigStub(accountCtx))
      .overrideProvider(SingleInstanceNetworkBootstrapService)
      .useValue(bootstrapServiceStub)
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();

    await stub.adminTx.upsertImageSnapshots({
      provider: 'alibaba_cloud',
      accountUid: 'single-test-account',
      regionId: 'cn-hangzhou',
      scope: 'custom',
      snapshots: [
        {
          imageId: 'm-platform-image-1',
          sourceImageName: 'Ubuntu 24.04',
          status: 'Available',
          isAvailable: true,
          lastSyncedAt: new Date('2026-07-08T00:00:00.000Z'),
        },
      ],
    });
    const [snap] = await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'm-platform-image-1' } });
    platformAssetId = (
      await adminQueries.collectPlatformImageAssetQuery(prisma, {
        snapshotId: snap!.id,
        displayName: 'Ubuntu 24.04',
        visibility: 'platform',
      })
    ).id;
    adminToken = await loginAsStubUser(prisma, 'admin');
  });

  afterAll(async () => {
    const worker = app?.get(ProvisioningWorkerService) as unknown as
      { activeTasks: Set<Promise<void>> } | undefined;
    while (worker && worker.activeTasks.size > 0) await Promise.allSettled([...worker.activeTasks]);
    fetchMock?.mockRestore();
    jest.restoreAllMocks();
    await app?.close();
  });

  it('launches batches with 8h default expiry, distinct/shared passwords, Windows username, user isolation, single-flight network & legacy native worker', async () => {
    expect(
      (
        await app
          .get(SingleInstancesService)
          .prepareLaunchConfirmation(
            {
              platformImageAssetId: platformAssetId,
              name: 'web-lab',
              cpu: 2,
              memory: 2,
              quantity: 2,
              expiresAt: futureExpiration,
            },
            'admin',
          )
      ).summary,
    ).toMatchObject({ targetName: 'web-lab', quantity: 2 });

    const beforeMs = Date.now();
    const res = await request(app.getHttpServer())
      .post('/admin/instances/launch')
      .set('authorization', `Bearer ${adminToken}`)
      .set('x-idempotency-key', randomUUID())
      .send({ platformImageAssetId: platformAssetId, name: 'batch-auto', cpu: 2, memory: 2, quantity: 2 })
      .expect(201);
    const expDiffH = (new Date(res.body.instances[0].expiresAt).getTime() - beforeMs) / 3600_000;
    expect(expDiffH).toBeGreaterThan(7.5);
    expect(expDiffH).toBeLessThan(8.5);
    const [r0, r1] = await Promise.all(
      res.body.instances.map((i: any) => prisma.rangeInstance.findUnique({ where: { id: i.id } })),
    );
    const p0 = (r0?.runtimeCredentials as any)?.[(r0?.singleInstanceConfig as any).hostKey]?.password;
    const p1 = (r1?.runtimeCredentials as any)?.[(r1?.singleInstanceConfig as any).hostKey]?.password;
    expect(p0).toBeTruthy();
    expect(p0).not.toBe(p1);

    const shared = await request(app.getHttpServer())
      .post('/admin/instances/launch')
      .set('authorization', `Bearer ${adminToken}`)
      .set('x-idempotency-key', randomUUID())
      .send({
        platformImageAssetId: platformAssetId,
        name: 'batch-shared',
        cpu: 2,
        memory: 2,
        quantity: 2,
        password: 'SharedPassword123!',
        expiresAt: futureExpiration,
      })
      .expect(201);
    for (const item of shared.body.instances) {
      const row = await prisma.rangeInstance.findUnique({ where: { id: item.id } });
      expect((row?.runtimeCredentials as any)?.[(row?.singleInstanceConfig as any).hostKey]?.password).toBe(
        'SharedPassword123!',
      );
    }

    await stub.adminTx.upsertImageSnapshots({
      provider: 'alibaba_cloud',
      accountUid: 'single-test-account',
      regionId: 'cn-hangzhou',
      scope: 'custom',
      snapshots: [
        {
          imageId: 'm-win-1',
          sourceImageName: 'Win2022',
          osType: 'windows',
          status: 'Available',
          isAvailable: true,
          lastSyncedAt: new Date(),
        },
        {
          imageId: 'm-exporting',
          sourceImageName: 'Exporting',
          status: 'Creating',
          isAvailable: false,
          lastSyncedAt: new Date(),
        },
      ],
    });
    const [winSnap] = await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'm-win-1' } });
    const [expSnap] = await prisma.cloudImageSnapshot.findMany({ where: { imageId: 'm-exporting' } });
    const winAsset = await adminQueries.collectPlatformImageAssetQuery(prisma, {
      snapshotId: winSnap!.id,
      displayName: 'Win2022',
      ownerUserId: 'admin',
      visibility: 'private',
    });
    const expAsset = await adminQueries.collectPlatformImageAssetQuery(prisma, {
      snapshotId: expSnap!.id,
      displayName: 'Exporting',
      ownerUserId: 'admin',
      visibility: 'private',
    });
    const otherAdminAsset = await prisma.platformImageAsset.create({
      data: {
        provider: 'alibaba_cloud',
        accountUid: 'single-test-account',
        accountScopeKey: 'single-test-account',
        regionId: 'cn-hangzhou',
        sourceScope: 'custom',
        sourceSnapshotId: winSnap!.id,
        imageId: 'm-other-priv',
        displayName: 'Other Priv',
        ownerUserId: 'other-admin',
        visibility: 'private',
        enabled: true,
      },
    });

    const winRes = await request(app.getHttpServer())
      .post('/admin/instances/launch')
      .set('authorization', `Bearer ${adminToken}`)
      .set('x-idempotency-key', randomUUID())
      .send({
        platformImageAssetId: winAsset.id,
        name: 'win-box',
        cpu: 2,
        memory: 4,
        quantity: 1,
        expiresAt: futureExpiration,
      })
      .expect(201);
    const winRow = await prisma.rangeInstance.findUnique({ where: { id: winRes.body.instances[0].id } });
    expect(
      (winRow?.runtimeCredentials as any)?.[(winRow?.singleInstanceConfig as any).hostKey]?.username,
    ).toBe('Administrator');
    await request(app.getHttpServer())
      .post('/admin/instances/launch')
      .set('authorization', `Bearer ${adminToken}`)
      .set('x-idempotency-key', randomUUID())
      .send({
        platformImageAssetId: expAsset.id,
        name: 'exp-box',
        cpu: 2,
        memory: 2,
        quantity: 1,
        expiresAt: futureExpiration,
      })
      .expect(409);
    await request(app.getHttpServer())
      .post('/admin/instances/launch')
      .set('authorization', `Bearer ${adminToken}`)
      .set('x-idempotency-key', randomUUID())
      .send({
        platformImageAssetId: otherAdminAsset.id,
        name: 'other-box',
        cpu: 2,
        memory: 2,
        quantity: 1,
        expiresAt: futureExpiration,
      })
      .expect(404);

    // Concurrent network bootstrap single-flight + regular-user isolation + legacy native worker create/destroy
    const netSvc = app.get(SingleInstanceNetworkService);
    const [pA, pB] = await Promise.all([netSvc.ensureDefaultProfile(), netSvc.ensureDefaultProfile()]);
    expect([pA.id, bootstrapServiceStub.bootstrapDefaultProfile.mock.calls.length]).toEqual([pB.id, 1]);

    const aliceId = randomUUID();
    const bobId = randomUUID();
    await prisma.platformUser.create({
      data: {
        id: aliceId,
        username: 'alice-s',
        loginUsername: 'alice-s',
        role: 'user',
        passwordHash: 'u',
        status: 'active',
      },
    });
    await prisma.platformUser.create({
      data: {
        id: bobId,
        username: 'bob-s',
        loginUsername: 'bob-s',
        role: 'user',
        passwordHash: 'u',
        status: 'active',
      },
    });
    const aliceToken = await loginAsStubUser(prisma, 'alice-s');
    const bobToken = await loginAsStubUser(prisma, 'bob-s');
    const aliceLaunch = await request(app.getHttpServer())
      .post('/admin/instances/launch')
      .set('authorization', `Bearer ${aliceToken}`)
      .set('x-idempotency-key', randomUUID())
      .send({
        platformImageAssetId: platformAssetId,
        name: 'alice-single',
        cpu: 2,
        memory: 2,
        quantity: 1,
        expiresAt: futureExpiration,
      })
      .expect(201);
    const aliceInstId = aliceLaunch.body.instances[0].id;
    await request(app.getHttpServer())
      .get(`/admin/instances/${aliceInstId}`)
      .set('authorization', `Bearer ${aliceToken}`)
      .expect(200);
    await request(app.getHttpServer())
      .get(`/admin/instances/${aliceInstId}`)
      .set('authorization', `Bearer ${bobToken}`)
      .expect(403);
    expect(
      (
        await request(app.getHttpServer())
          .get('/admin/instances')
          .set('authorization', `Bearer ${aliceToken}`)
          .expect(200)
      ).body.batches.some((b: any) => b.instances?.some((i: any) => i.id === aliceInstId)),
    ).toBe(true);
    await request(app.getHttpServer())
      .post(`/admin/instances/${aliceInstId}/actions/stop`)
      .set('authorization', `Bearer ${aliceToken}`)
      .send({})
      .expect(404);

    let destroyedOnCloud = false;
    fetchMock.mockImplementation(async (input, init) => {
      const reqStr = `${String(input)}&${typeof init?.body === 'string' ? init.body : ''}`;
      if (reqStr.includes('Action=RunInstances'))
        return Response.json({ RequestId: 'r1', InstanceIdSets: { InstanceIdSet: ['i-legacy-1'] } });
      if (reqStr.includes('Action=DescribeInstances'))
        return Response.json({
          RequestId: 'r2',
          PageNumber: 1,
          PageSize: 100,
          TotalCount: destroyedOnCloud ? 0 : 1,
          Instances: {
            Instance: destroyedOnCloud
              ? []
              : [
                  {
                    InstanceId: 'i-legacy-1',
                    Status: 'Running',
                    PublicIpAddress: { IpAddress: ['47.99.1.1'] },
                    VpcAttributes: { PrivateIpAddress: { IpAddress: ['10.200.1.10'] } },
                    Tags: {
                      Tag: [
                        { TagKey: 'CreatedBy', TagValue: 'cyber-range-platform' },
                        { TagKey: 'PlatformManaged', TagValue: 'true' },
                        { TagKey: 'PlatformScope', TagValue: 'user' },
                        { TagKey: 'PlatformUserId', TagValue: aliceId },
                        { TagKey: 'RangeInstanceId', TagValue: aliceInstId },
                        { TagKey: 'SingleInstanceBatchId', TagValue: aliceLaunch.body.batch.id },
                        { TagKey: 'CloudAccountUid', TagValue: 'single-test-account' },
                        { TagKey: 'CloudAccountContextId', TagValue: 'single-test-context' },
                      ],
                    },
                  },
                ],
          },
        });
      if (reqStr.includes('Action=DescribeDisks'))
        return Response.json({
          RequestId: 'r3',
          PageNumber: 1,
          PageSize: 100,
          TotalCount: destroyedOnCloud ? 0 : 1,
          Disks: {
            Disk: destroyedOnCloud
              ? []
              : [
                  {
                    DiskId: 'd-legacy-1',
                    InstanceId: 'i-legacy-1',
                    Type: 'system',
                    DeleteWithInstance: true,
                  },
                ],
          },
        });
      if (reqStr.includes('Action=DeleteInstance')) {
        destroyedOnCloud = true;
        return Response.json({ RequestId: 'r4' });
      }
      return Response.json({ RequestId: 'ok' });
    });

    await prisma.provisionJob.updateMany({
      where: { rangeInstanceId: { not: aliceInstId } },
      data: { status: 'succeeded' },
    });
    await markQueuedInstancesAsLegacyNative(prisma, [aliceInstId]);
    await pumpLegacySingleInstanceWorker(app.get(ProvisioningWorkerService), prisma);
    expect(await prisma.rangeInstance.findUnique({ where: { id: aliceInstId } })).toMatchObject({
      status: 'running',
      accessEntry: expect.objectContaining({ publicIp: '47.99.1.1' }),
    });
    await request(app.getHttpServer())
      .post(`/admin/instances/batches/${aliceLaunch.body.batch.id}/destroy-all`)
      .set('authorization', `Bearer ${aliceToken}`)
      .set('x-idempotency-key', randomUUID())
      .send({})
      .expect(201);
    await pumpLegacySingleInstanceWorker(app.get(ProvisioningWorkerService), prisma);
    expect(await prisma.rangeInstance.findUnique({ where: { id: aliceInstId } })).toMatchObject({
      status: 'destroyed',
      errorSummary: null,
    });
  });
});
