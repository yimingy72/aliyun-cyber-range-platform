import { ConflictException, ForbiddenException } from '@nestjs/common';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { HostCloudReleaseDeadline } from '../src/admin/admin-record.types';
import * as aliyunImageRpc from '../src/admin/aliyun-image-rpc';
import {
  readAttachedDiskInventory,
  findExistingInventoryDiskIds,
  mergeDiskInventory,
  assertDiskInventorySafe,
  hasVerifiedSystemDiskReleasePolicy,
  verifyCloudReleaseSystemDiskPolicies,
} from '../src/admin/instance-disk-inventory';
import { verifiedExpiryEdit } from '../src/admin/instance-expiry-types';
import { InstanceExpiryController } from '../src/admin/instance-expiry.controller';
import { InstanceExpiryService } from '../src/admin/instance-expiry.service';
import { InstancePowerCloudClient } from '../src/admin/instance-power-cloud';
import { assertPowerAllowsMutation, type PowerTarget } from '../src/admin/instance-power-types';
import { InstancePowerController } from '../src/admin/instance-power.controller';
import { InstancePowerService } from '../src/admin/instance-power.service';
import { NodeResetCloudError, RangeNodeResetCloudClient } from '../src/admin/range-node-reset-cloud.client';
import { RangeNodeResetService } from '../src/admin/range-node-reset.service';
import { RangesController } from '../src/admin/ranges.controller';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { assertDelegatedApiScopes } from '../src/auth/delegated-api-scopes';
import { createBillingLedgerResourceQuery } from '../src/database/admin-queries';
import { rangeInstanceUpdateData } from '../src/database/admin-transactions.service';
import { OperationControlService } from '../src/operations/operation-control.service';
import {
  ALIBABA_MAX_RELEASE_DELAY_MS,
  assertCloudReleaseDeadlineCanCreate,
  assertPlatformExpirationSupportsCloudDeadline,
  createHostCloudReleaseDeadline,
  verifyCloudReleaseDeadlines,
} from '../src/provisioning/cloud-release-deadlines';
import {
  assertNetworkPreparationPlan,
  networkPreparationTargets,
  OpenTofuRangeProvisioner,
} from '../src/provisioning/open-tofu-range-provisioner';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import { account, actor, context, fixture, inSpace, scope } from './support/instance-control-fixture';
import { createPrismaStub } from './support/prisma-stub';

const later = (min = 120) => new Date(Math.ceil((Date.now() + min * 60_000) / 60_000) * 60_000).toISOString();

async function seedRangeBatch(
  f: Pick<Awaited<ReturnType<typeof fixture>>, 'prisma' | 'instances'>,
  opPrefix: string,
) {
  const uuid = '43d86dc7-187a-4e83-9830-a5387c79ffb9';
  for (let i = 0; i < 2; i++) {
    await f.prisma.rangeInstance.update({
      where: { id: f.instances[i].id },
      data: { name: `Range-${i + 1}` },
    });
    const rec = await f.prisma.idempotentOperation.create({
      data: {
        actorUserId: actor.id,
        toolName: 'web_range_instance_launch',
        idempotencyKey: `${uuid}-${i + 1}`,
        operationId: `${opPrefix}-${i}`,
        argumentsHash: 'f',
      },
    });
    await f.prisma.idempotentOperation.update({
      where: { id: rec.id },
      data: { status: 'succeeded', result: { id: f.instances[i].id } },
    });
  }
  return { kind: 'range_batch' as const, id: JSON.stringify([scope.cloudWorkspaceId, actor.id, uuid]) };
}

async function expirySetup(mode: 'single' | 'range' = 'single', qty = 1) {
  const f = await fixture(mode, qty);
  const cloud = {
    ...f.cloud,
    modifyReleaseTime: jest.fn(async (_a: unknown, id: string, at: string) => {
      f.hosts[id].AutoReleaseTime = at;
      return { requestId: 'expiry-r' };
    }),
  };
  const expiry = new InstanceExpiryService(f.prisma, f.service, f.config as any, cloud as any, f.adminTx);
  const submit = async (at = later(), target = f.target) =>
    expiry.submit(target, actor, at, (await expiry.preview(target, actor, at)).planDigest);
  return { ...f, cloud, expiry, submit };
}

async function resetFixture(power: 'Running' | 'Stopped' = 'Running', teaching = false) {
  const { prisma, adminTx } = createPrismaStub();
  const summary = {
    mode: 'opentofu' as const,
    executionContext: context,
    hostIds: { host: 'i-original' },
    systemDiskIds: { host: 'd-system' },
    diskInventoryHostIds: { host: 'i-original' },
    diskOwnershipProofs: {
      'd-system': { instanceId: 'i-original', method: 'persisted' as const, deleteWithInstance: true },
    },
    vpcId: 'vpc-original',
    subnetIds: { lan: 'vsw-original' },
    securityGroupIds: { host: 'sg-original' },
  };
  let instance: any = await prisma.rangeInstance.create({
    data: {
      name: 'reset-test',
      status: 'running',
      cloudProvider: 'alibaba_cloud',
      instanceMode: 'range',
      ownerUserId: actor.id,
      ...(teaching ? { teachingAttemptId: 'round', teachingPaperItemId: 'item' } : {}),
      expiresAt: new Date(Date.now() + 3600_000),
      runtimeTopologyGraph: {
        nodes: [
          { id: 'host', kind: 'ecs', label: 'Test Node', imageId: 'm-original' },
          { id: 'peer', kind: 'ecs', label: 'Untouched', imageId: 'm-original' },
        ],
      },
      resourceSummary: summary,
      runtimeCredentials: { host: { username: 'root', password: 'SyntheticPassword9!' } },
    },
  });
  const source = await prisma.provisionJob.create({
    data: { rangeInstanceId: instance.id, jobType: 'create', triggeredBy: actor.id },
  });
  await prisma.provisionJob.update({
    where: { id: source.id },
    data: { status: 'succeeded', startedAt: new Date(Date.now() - 60_000), finishedAt: new Date() },
  });
  await prisma.provisionJobStepLog.create({
    data: {
      jobId: source.id,
      stepName: 'range_resource_creation_receipt',
      status: 'succeeded',
      message: JSON.stringify({
        version: 1,
        rangeInstanceId: instance.id,
        cloudWorkspaceId: scope.cloudWorkspaceId,
        sourceJobId: source.id,
        ownerUserId: actor.id,
        cloudProvider: 'alibaba_cloud',
        executionContext: context,
        resources: [
          {
            type: 'ecs',
            providerResourceType: 'alicloud_instance',
            address: 'module.range.alicloud_instance.hosts["host"]',
            id: 'i-original',
            logicalKey: 'host',
            action: 'create',
          },
        ],
      }),
    },
  });
  await prisma.provisionJobStepLog.create({
    data: {
      jobId: source.id,
      stepName: 'range_resource_inventory',
      status: 'succeeded',
      message: JSON.stringify({
        version: 1,
        rangeInstanceId: instance.id,
        executionContext: context,
        resources: summary,
      }),
    },
  });
  instance = await prisma.rangeInstance.update({
    where: { id: instance.id },
    data: { lastJobId: source.id },
  });
  for (const [type, id] of [
    ['ecs', 'i-original'],
    ['disk', 'd-system'],
  ] as const) {
    await createBillingLedgerResourceQuery(prisma, {
      cloudProvider: 'alibaba_cloud',
      cloudAccountUid: scope.accountUid,
      regionId: context.regionId,
      cloudResourceId: id,
      cloudResourceType: type,
      billingScope: 'user',
      ownerUserId: actor.id,
      rangeInstanceId: instance.id,
      singleInstanceBatchId: null,
      sourceProvisionJobId: source.id,
      billingStartAt: new Date(Date.now() - 60_000),
    });
  }
  const tags = {
    CreatedBy: 'cyber-range-platform',
    RangeInstanceId: instance.id,
    CloudAccountUid: scope.accountUid,
    CloudAccountContextId: context.cloudAccountContextId,
    PlatformManaged: 'true',
    PlatformHostKey: 'host',
    PlatformResourceType: 'ecs',
    ExecutionBackend: 'opentofu',
    CloudProvider: 'alibaba_cloud',
    PlatformCreateJobId: source.id,
    PlatformUserId: actor.id,
  };
  const host: any = {
    InstanceId: 'i-original',
    ImageId: 'm-original',
    RegionId: context.regionId,
    Status: power,
    AutoReleaseTime: new Date(Date.now() + 3900_000).toISOString(),
    Tags: { Tag: Object.entries(tags).map(([TagKey, TagValue]) => ({ TagKey, TagValue })) },
    VpcAttributes: {
      VpcId: 'vpc-original',
      VSwitchId: 'vsw-original',
      PrivateIpAddress: { IpAddress: ['10.0.10.10'] },
    },
    PublicIpAddress: { IpAddress: [] },
    SecurityGroupIds: { SecurityGroupId: ['sg-original'] },
    NetworkInterfaces: { NetworkInterface: [{ NetworkInterfaceId: 'eni-original' }] },
  };
  const system: any = {
    DiskId: 'd-system',
    ImageId: 'm-original',
    Type: 'system',
    InstanceId: 'i-original',
    Status: 'In_use',
    DeleteWithInstance: true,
    MultiAttach: 'Disabled',
  };
  const data: any = { DiskId: 'd-data-kept', Type: 'data', InstanceId: 'i-original', Status: 'In_use' };
  const cloud = {
    verifyAccount: jest.fn(async () => undefined),
    host: jest.fn(async (_a: any, id: string) => {
      if (id !== 'i-original') throw new Error('Wrong');
      return structuredClone(host);
    }),
    disks: jest.fn(async () => structuredClone([system, data])),
    disk: jest.fn(async () => structuredClone(system)),
    image: jest.fn(async () => ({ ImageId: 'm-original', Status: 'Available' })),
    stop: jest.fn(async () => {
      host.Status = 'Stopped';
      return { requestId: 'stop-r' };
    }),
    start: jest.fn(async () => {
      host.Status = 'Running';
      return { requestId: 'start-r' };
    }),
    reinitialize: jest.fn(async () => ({ requestId: 'reset-r' })),
  };
  const config = { getExecutionAccountContext: jest.fn(async () => ({ ...account })) };
  const dns = { verify: jest.fn(async () => ({ status: 'verified' })) };
  const service = new RangeNodeResetService(
    prisma,
    config as any,
    cloud as unknown as RangeNodeResetCloudClient,
    dns as any,
    undefined,
    adminTx,
  );
  const accepted = async () => {
    const p = await service.preview(instance.id, 'host', actor);
    const r = await service.enqueue(
      instance.id,
      'host',
      { planDigest: p.planDigest, confirmedNodeName: p.nodeName },
      actor,
    );
    return (await adminTx.claimRangeProvisionJob(r.jobId, new Date()))!;
  };
  return { prisma, adminTx, instance, source, host, system, data, cloud, config, dns, service, accepted };
}

describe('economical power control, expiry edits & native RPC', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('stops/resumes single & range instances, persists/cancels/restarts schedules, and resolves range batches', async () =>
    inSpace(async () => {
      for (const mode of ['single', 'range'] as const) {
        const f = await fixture(mode);
        const before = await f.prisma.billingLedgerResource.findMany();
        const s = await f.submit();
        expect(await f.service.execute(await f.claim(s.items[0].jobId!), async () => undefined)).toEqual({
          pending: false,
          failed: false,
        });
        const stopped: any = await f.prisma.rangeInstance.findUnique({ where: { id: f.target.id } });
        expect(stopped).toMatchObject({ status: 'running', powerControl: { state: 'economical_stopped' } });
        if (mode === 'single') expect(stopped.accessEntry).toMatchObject({ publicIp: null, ssh: null });
        const r = await f.submit('resume');
        await f.service.execute(await f.claim(r.items[0].jobId!), async () => undefined);
        const running: any = await f.prisma.rangeInstance.findUnique({ where: { id: f.target.id } });
        expect([running.powerControl.state, await f.prisma.billingLedgerResource.findMany()]).toEqual([
          'running',
          before,
        ]);
        if (mode === 'single')
          expect(running.accessEntry).toMatchObject({ publicIp: '192.0.2.2', ssh: 'ssh root@192.0.2.2' });
        expect(JSON.stringify(await f.service.list(f.target, actor))).not.toContain('NeverPrintThis');
      }

      const fw = await fixture();
      await fw.prisma.rangeInstance.update({
        where: { id: fw.target.id },
        data: rangeInstanceUpdateData({
          runtimeCredentials: { host: { username: 'Administrator', password: 'NeverPrintThis9!' } },
          accessEntry: { ...fw.instances[0].accessEntry!, ssh: null },
        }),
      });
      await fw.service.execute(await fw.claim((await fw.submit()).items[0].jobId!), async () => undefined);
      await fw.service.execute(
        await fw.claim((await fw.submit('resume')).items[0].jobId!),
        async () => undefined,
      );
      expect(
        ((await fw.prisma.rangeInstance.findUnique({ where: { id: fw.target.id } })) as any)?.accessEntry,
      ).toMatchObject({ publicIp: '192.0.2.2', ssh: null });

      const fs = await fixture();
      const at = new Date(Date.now() + 180_000).toISOString();
      expect((await fs.submit('economical_stop', at)).items[0].scheduledAt).toBe(at);
      const first = ((await fs.prisma.rangeInstance.findUnique({ where: { id: fs.target.id } })) as any)!
        .powerControl!.schedule!;
      await fs.submit('economical_stop', new Date(Date.now() + 240_000).toISOString());
      await expect(
        fs.service.cancel(fs.target, actor, [
          { instanceId: fs.target.id, scheduleId: first.id, revision: 1 },
        ]),
      ).rejects.toThrow(ConflictException);
      await fs.service.cancel(fs.target, actor, [
        { instanceId: fs.target.id, scheduleId: first.id, revision: 2 },
      ]);
      await fs.service.processSchedules(new Date(Date.now() + 240_000));
      expect(
        (await fs.prisma.provisionJob.findMany()).filter((j: any) => j.jobType === 'economical_stop'),
      ).toHaveLength(0);

      const fb = await fixture('single', 2);
      const bTarget: PowerTarget = { kind: 'single_batch', id: fb.batch.id };
      const bAt = new Date(Date.now() + 60_000).toISOString();
      await fb.submit('economical_stop', bAt, bTarget);
      const restarted = new InstancePowerService(
        fb.prisma,
        fb.config as any,
        fb.cloud as any,
        undefined,
        fb.adminTx,
      );
      await restarted.processSchedules(new Date(Date.parse(bAt) + 1000));
      const bJobs = (await fb.prisma.provisionJob.findMany()).filter(
        (j: any) => j.jobType === 'economical_stop',
      );
      expect(bJobs).toHaveLength(2);
      const bRow: any = (await fb.prisma.rangeInstance.findUnique({ where: { id: fb.target.id } }))!;
      await expect(
        restarted.cancel(bTarget, actor, [
          {
            instanceId: bRow.id,
            scheduleId: bRow.powerControl.schedule.id,
            revision: bRow.powerControl.schedule.revision,
          },
        ]),
      ).rejects.toThrow();
      for (const j of bJobs) await restarted.execute(await fb.claim(j.id), async () => undefined);
      expect(await fb.submit('resume')).toMatchObject({
        status: 'accepted',
        items: [{ instanceId: fb.target.id, scheduledAt: null }],
      });

      const fr = await fixture('range', 2);
      await expect(
        fr.service.list(
          {
            kind: 'range_batch',
            id: JSON.stringify([scope.cloudWorkspaceId, actor.id, '43d86dc7-187a-4e83-9830-a5387c79ffb9']),
          },
          actor,
        ),
      ).rejects.toThrow();
      const rTarget = await seedRangeBatch(fr, 'op');
      const rAcc = await fr.submit('economical_stop', undefined, rTarget);
      for (const it of rAcc.items) await fr.service.execute(await fr.claim(it.jobId!), async () => undefined);
      expect(fr.cloud.stopEconomical).toHaveBeenCalledTimes(2);
    }));

  it('guards unsafe power schedules, ordinary stop, unknown/stock/pack/preview/workspace/scope/destroy-supersede races & native RPC', async () =>
    inSpace(async () => {
      for (const change of ['missed', 'source', 'disabled', 'destroyed', 'busy-window'] as const) {
        const f = await fixture();
        const at = new Date(Date.now() + 60_000).toISOString();
        await f.submit('economical_stop', at);
        if (change === 'source')
          await f.prisma.rangeInstance.update({
            where: { id: f.target.id },
            data: rangeInstanceUpdateData({
              resourceSummary: { ...f.instances[0].resourceSummary!, hostIds: { host: 'i-other' } },
            }),
          });
        if (change === 'disabled')
          await f.prisma.platformUser.update({ where: { id: actor.id }, data: { status: 'disabled' } });
        if (change === 'destroyed')
          await f.prisma.rangeInstance.update({ where: { id: f.target.id }, data: { status: 'destroyed' } });
        if (change === 'busy-window') {
          await f.prisma.provisionJob.create({
            data: { rangeInstanceId: f.target.id, jobType: 'refresh_status', triggeredBy: actor.id },
          });
          await f.service.processSchedules(new Date(Date.parse(at) + 1000));
          expect(
            ((await f.prisma.rangeInstance.findUnique({ where: { id: f.target.id } })) as any)?.powerControl
              ?.schedule?.status,
          ).toBe('scheduled');
        }
        await f.service.processSchedules(
          new Date(Date.parse(at) + (change === 'missed' || change === 'busy-window' ? 301_000 : 1000)),
        );
        expect(
          ((await f.prisma.rangeInstance.findUnique({ where: { id: f.target.id } })) as any)?.powerControl
            ?.schedule?.status,
        ).toBe('failed');
      }

      const fo = await fixture();
      fo.cloud.stopEconomical.mockImplementation(async (_: any, id: string) => {
        fo.hosts[id].Status = 'Stopped';
        return { requestId: 'f' };
      });
      expect(
        await fo.service.execute(await fo.claim((await fo.submit()).items[0].jobId!), async () => undefined),
      ).toMatchObject({ failed: true });
      await expect(fo.submit()).rejects.toThrow('普通停机');

      const fu = await fixture();
      fu.cloud.stopEconomical.mockRejectedValue(new Error('network fixture-secret'));
      const uId = (await fu.submit()).items[0].jobId!;
      expect(await fu.service.execute(await fu.claim(uId), async () => undefined)).toMatchObject({
        pending: true,
      });
      await fu.service.execute(await fu.claim(uId), async () => undefined);
      expect(fu.cloud.stopEconomical).toHaveBeenCalledTimes(1);
      await fu.prisma.provisionJob.update({ where: { id: uId }, data: { status: 'failed' } });
      fu.hosts['i-original-0'].Status = 'Stopped';
      fu.hosts['i-original-0'].StoppedMode = 'StopCharging';
      await fu.service.reconcile(fu.target, actor, uId);
      await fu.service.execute(await fu.claim(uId), async () => undefined, true);
      expect([
        (await fu.prisma.provisionJob.findUnique({ where: { id: uId } }))?.status,
        fu.cloud.stopEconomical.mock.calls.length,
      ]).toEqual(['succeeded', 1]);

      fu.cloud.start.mockRejectedValue(
        new NodeResetCloudError('StartInstance', 'OperationDenied.NoStock', 'safe-req', true),
      );
      const nsId = (await fu.submit('resume')).items[0].jobId!;
      await fu.service.execute(await fu.claim(nsId), async () => undefined);
      await fu.service.execute(await fu.claim(nsId), async () => undefined);
      expect((await fu.prisma.provisionJob.findUnique({ where: { id: nsId } }))?.errorSummary).toContain(
        'NoStock',
      );

      const fp = await fixture();
      const pp = await fp.service.preview(fp.target, 'economical_stop', actor);
      jest
        .spyOn(fp.prisma.packedImageArtifact, 'findFirst')
        .mockResolvedValueOnce(null)
        .mockResolvedValue({ id: 'p1' } as any);
      await expect(fp.service.submit(fp.target, 'economical_stop', actor, pp.planDigest)).rejects.toThrow(
        '未结束的镜像任务',
      );

      for (const ch of ['owner', 'context', 'tags', 'proof', 'expiry', 'active'] as const) {
        const f = await fixture();
        if (ch === 'owner')
          await expect(
            f.service.preview(f.target, 'economical_stop', { id: 'other', role: 'user' }),
          ).rejects.toThrow(ForbiddenException);
        else {
          if (ch === 'context')
            f.config.getAccountContextById.mockResolvedValue({ ...account, accountUid: 'diff' });
          if (ch === 'tags') f.hosts['i-original-0'].Tags.Tag = [];
          if (ch === 'proof')
            await f.prisma.rangeInstance.update({
              where: { id: f.target.id },
              data: rangeInstanceUpdateData({
                singleInstanceConfig: {
                  ...f.instances[0].singleInstanceConfig!,
                  nativeCreateJobId: 'unknown',
                },
              }),
            });
          if (ch === 'expiry')
            await f.prisma.rangeInstance.update({
              where: { id: f.target.id },
              data: { expiresAt: new Date(Date.now() + 30_000) },
            });
          if (ch === 'active')
            await f.prisma.provisionJob.create({
              data: { rangeInstanceId: f.target.id, jobType: 'refresh_status', triggeredBy: actor.id },
            });
          await expect(f.submit()).rejects.toThrow();
        }
      }

      const fc = await fixture();
      const ctrl = new InstancePowerController(
        fc.service,
        new OperationControlService(fc.prisma, fc.adminTx),
      );
      const pc = await fc.service.preview(fc.target, 'economical_stop', actor);
      const body = { action: 'economical_stop', planDigest: pc.planDigest };
      const req: any = {
        adminUser: actor,
        authContext: { user: actor, source: 'web', oauthClientId: 'platform-web' },
        headers: { 'x-idempotency-key': 'p-1' },
      };
      const ch: any = await ctrl
        .submit(req, 'single', fc.target.id, body)
        .catch((e: ConflictException) => e.getResponse());
      req.headers['x-confirmation-id'] = ch.confirmationId;
      await ctrl.submit(req, 'single', fc.target.id, body);
      await ctrl.submit(req, 'single', fc.target.id, body);
      expect(
        (await fc.prisma.provisionJob.findMany()).filter((j: any) => j.jobType === 'economical_stop'),
      ).toHaveLength(1);
      await runInCloudWorkspace({ ...scope, cloudWorkspaceId: 'foreign' }, () =>
        expect(fc.service.list(fc.target, actor)).rejects.toThrow(),
      );
      expect(() =>
        assertDelegatedApiScopes('GET', '/admin/instance-power/range/r', new Set(['ranges:read'])),
      ).not.toThrow();
      expect(() =>
        assertDelegatedApiScopes('POST', '/admin/instance-power/single/s', new Set(['instances:read'])),
      ).toThrow();
      expect(() =>
        assertPowerAllowsMutation({
          ...fc.instances[0],
          powerControl: { version: 1, state: 'economical_stopped' },
        }),
      ).toThrow();

      const fd = await fixture();
      const jD = await fd.claim((await fd.submit()).items[0].jobId!);
      const destroy = await fd.prisma.provisionJob.create({
        data: { rangeInstanceId: fd.target.id, jobType: 'destroy', triggeredBy: 'system:auto-expire' },
      });
      await fd.prisma.rangeInstance.update({
        where: { id: fd.target.id },
        data: { status: 'pending_destroy', lastJobId: destroy.id },
      });
      await expect(fd.service.execute(jD, async () => undefined)).rejects.toThrow();
      await fd.service.fail(jD, new Error('POWER_SOURCE_CHANGED_OR_EXPIRED'), async () => undefined);
      expect((await fd.prisma.provisionJob.findUnique({ where: { id: jD.id } }))?.status).toBe('cancelled');

      const fwIso = await fixture();
      const jIso = await fwIso.claim((await fwIso.submit()).items[0].jobId!);
      const prov = { create: jest.fn(), update: jest.fn(), destroy: jest.fn() };
      jest.spyOn(fwIso.service, 'execute').mockRejectedValue(new Error('POWER_SOURCE_ACCOUNT_CHANGED'));
      await (
        new ProvisioningWorkerService(
          fwIso.prisma,
          prov as any,
          fwIso.config as any,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          fwIso.service,
        ) as any
      ).processClaimedJob(jIso);
      expect([
        (await fwIso.prisma.provisionJob.findUnique({ where: { id: jIso.id } }))?.status,
        prov.destroy.mock.calls.length,
      ]).toEqual(['failed', 0]);

      global.fetch = jest.fn(async (u: any) => {
        const q = new URL(String(u)).searchParams;
        expect([q.get('Action'), q.get('StoppedMode'), q.get('ForceStop')]).toEqual([
          'StopInstance',
          'StopCharging',
          'false',
        ]);
        return Response.json({ RequestId: 'safe-req' });
      }) as typeof fetch;
      expect(await new InstancePowerCloudClient().stopEconomical(account, 'i-orig')).toEqual({
        requestId: 'safe-req',
      });
      for (const bad of [{}, { RequestId: account.accessKeySecret }]) {
        global.fetch = jest.fn(async () => Response.json(bad)) as typeof fetch;
        await expect(new InstancePowerCloudClient().stopEconomical(account, 'i-orig')).rejects.toThrow(
          'POWER_RECEIPT_UNVERIFIED',
        );
      }
      for (const v of [
        'PrePaid',
        'classic',
        'local',
        'persistent',
        'missing',
        'malformed',
        'supported',
      ] as const) {
        const d: any = {
          InstanceTypeId: 'ecs.e-c1m1.large',
          InstanceTypeFamily: v === 'persistent' ? 'ecs.re6p' : 'ecs.e-c1m1',
          LocalStorageAmount: v === 'local' ? 1 : v === 'malformed' ? 'unknown' : 0,
        };
        if (v === 'missing') delete d.LocalStorageAmount;
        global.fetch = jest.fn(async () =>
          Response.json({ InstanceTypes: { InstanceType: [d] } }),
        ) as typeof fetch;
        const p = new InstancePowerCloudClient().assertEconomicalSupported(account, {
          InstanceChargeType: v === 'PrePaid' ? 'PrePaid' : 'PostPaid',
          InstanceNetworkType: v === 'classic' ? 'classic' : 'vpc',
          InstanceType: 'ecs.e-c1m1.large',
        });
        if (v === 'supported' || v === 'missing') await expect(p).resolves.toBeUndefined();
        else await expect(p).rejects.toThrow('POWER_');
      }
      const fPage = jest.fn(async (u: any) => {
        const tok = new URL(String(u)).searchParams.get('NextToken');
        return Response.json({
          InstanceTypes: {
            InstanceType: tok ? [] : [{ InstanceTypeId: 'ecs.e-c1m1.large', InstanceTypeFamily: 'ecs.e' }],
          },
          NextToken: tok ? '' : 'p2',
        });
      });
      global.fetch = fPage as typeof fetch;
      await new InstancePowerCloudClient().assertEconomicalSupported(account, {
        InstanceChargeType: 'PostPaid',
        InstanceNetworkType: 'vpc',
        InstanceType: 'ecs.e-c1m1.large',
      });
      expect(fPage).toHaveBeenCalledTimes(2);
    }));

  it('extends/shortens instance expiry across single/range/stopped/batch targets and guards safety/confirmation/RPC boundaries', async () =>
    inSpace(async () => {
      for (const mode of ['single', 'range'] as const) {
        const f = await expirySetup(mode);
        const at = later();
        const before = await f.prisma.billingLedgerResource.findMany();
        const job = await f.claim((await f.submit(at)).items[0].jobId);
        expect((await f.prisma.rangeInstance.findUnique({ where: { id: f.target.id } }))?.expiresAt).toEqual(
          f.instances[0].expiresAt,
        );
        await f.expiry.execute(job, async () => undefined);
        const upd: any = await f.prisma.rangeInstance.findUnique({ where: { id: f.target.id } });
        expect([
          upd.expiresAt.toISOString(),
          upd.status,
          Boolean(await verifiedExpiryEdit(f.prisma, upd)),
        ]).toEqual([at, 'running', true]);
        expect(await f.prisma.billingLedgerResource.findMany()).toEqual(before);
      }

      const fs = await expirySetup();
      const sAt = later(40);
      const sRes = await fs.submit(sAt);
      expect(
        (await fs.prisma.rangeInstance.findUnique({ where: { id: fs.target.id } }))?.expiresAt?.toISOString(),
      ).toBe(sAt);
      fs.cloud.modifyReleaseTime.mockRejectedValueOnce(
        new aliyunImageRpc.AliyunImageRpcError('ModifyInstanceAutoReleaseTime', 'Forbidden.RAM', 403, 'r'),
      );
      const sj = await fs.claim(sRes.items[0].jobId);
      await fs.expiry.execute(sj, async () => undefined).catch((e) => fs.expiry.fail(sj, e));
      expect(await fs.prisma.provisionJob.findUnique({ where: { id: sj.id } })).toMatchObject({
        status: 'failed',
        errorSummary: expect.stringContaining('Forbidden.RAM'),
      });

      const fst = await expirySetup();
      fst.hosts['i-original-0'].Status = 'Stopped';
      fst.hosts['i-original-0'].StoppedMode = 'StopCharging';
      await fst.prisma.rangeInstance.update({
        where: { id: fst.target.id },
        data: rangeInstanceUpdateData({ powerControl: { version: 1, state: 'economical_stopped' } }),
      });
      await fst.expiry.execute(await fst.claim((await fst.submit()).items[0].jobId), async () => undefined);
      expect(fst.cloud.start).not.toHaveBeenCalled();

      for (const kind of ['single_batch', 'range_batch'] as const) {
        const f = await expirySetup(kind === 'single_batch' ? 'single' : 'range', 2);
        const target: PowerTarget =
          kind === 'range_batch' ? await seedRangeBatch(f, 'e') : { kind, id: f.batch.id };
        const res = await f.submit(later(), target);
        for (const it of res.items) await f.expiry.execute(await f.claim(it.jobId), async () => undefined);
        expect(f.cloud.modifyReleaseTime).toHaveBeenCalledTimes(2);
      }

      const fu = await expirySetup();
      const uAt = later();
      fu.cloud.modifyReleaseTime.mockRejectedValueOnce(new Error('lost'));
      const uj = await fu.claim((await fu.submit(uAt)).items[0].jobId);
      await fu.expiry.execute(uj, async () => undefined);
      const again = await fu.claim(uj.id);
      await fu.expiry
        .execute({ ...again, createdAt: new Date(Date.now() - 6 * 60_000) }, async () => undefined)
        .catch((e) => fu.expiry.fail(again, e));
      await expect(fu.expiry.preview(fu.target, actor, later(180))).rejects.toThrow('核验原任务');
      fu.hosts['i-original-0'].AutoReleaseTime = uj.topologySnapshot!.expiryPlan!.cloudReleaseAt;
      await fu.expiry.verify(fu.target, actor, uj.id);
      await fu.expiry.execute(await fu.claim(uj.id), async () => undefined);
      expect([
        (await fu.prisma.rangeInstance.findUnique({ where: { id: fu.target.id } }))?.expiresAt?.toISOString(),
        fu.cloud.modifyReleaseTime.mock.calls.length,
      ]).toEqual([uAt, 1]);

      for (const status of [
        'pending_destroy',
        'destroying',
        'destroy_failed',
        'destroyed',
        'creating',
      ] as const) {
        const f = await expirySetup();
        await f.prisma.rangeInstance.update({ where: { id: f.target.id }, data: { status } });
        await expect(f.submit()).rejects.toThrow();
      }
      const f = await expirySetup();
      for (const bad of [
        '2020-01-01T00:00:00Z',
        '2099-01-01T00:00:00Z',
        '2027-01-01T08:00',
        '2027-02-30T08:00:00Z',
        'bad',
      ])
        await expect(f.submit(bad)).rejects.toThrow();
      await expect(f.expiry.preview(f.target, { ...actor, id: 'foreign' }, later())).rejects.toThrow();
      await expect(
        runInCloudWorkspace({ ...scope, cloudWorkspaceId: 'foreign' }, () =>
          f.expiry.preview(f.target, actor, later()),
        ),
      ).rejects.toThrow();
      await expect(runInCloudWorkspace({ ...scope, isReadOnly: true }, () => f.submit())).rejects.toThrow();

      const fSch = await expirySetup();
      await fSch.service.submit(
        fSch.target,
        'economical_stop',
        actor,
        (await fSch.service.preview(fSch.target, 'economical_stop', actor, later(10))).planDigest,
        later(10),
      );
      await expect(fSch.submit()).rejects.toThrow('先取消预约');

      const fNear = await expirySetup();
      await fNear.prisma.rangeInstance.update({
        where: { id: fNear.target.id },
        data: { expiresAt: new Date(Date.now() + 120_000) },
      });
      await expect(fNear.submit()).rejects.toThrow('不足 5 分钟');

      const fStale = await expirySetup();
      const at = later();
      const pv = await fStale.expiry.preview(fStale.target, actor, at);
      await fStale.prisma.rangeInstance.update({
        where: { id: fStale.target.id },
        data: { name: 'changed' },
      });
      await expect(fStale.expiry.submit(fStale.target, actor, at, pv.planDigest)).rejects.toThrow('变化');

      const fOwn = await expirySetup();
      const jOwn = await fOwn.claim((await fOwn.submit()).items[0].jobId);
      fOwn.hosts['i-original-0'].Tags.Tag.find((r: any) => r.TagKey === 'PlatformUserId').TagValue = 'other';
      await expect(fOwn.expiry.execute(jOwn, async () => undefined)).rejects.toThrow('来源');

      const fc = await expirySetup();
      const ctrl = new InstanceExpiryController(
        fc.expiry,
        fc.service,
        new OperationControlService(fc.prisma, fc.adminTx),
      );
      const cAt = later();
      const body = {
        expiresAt: cAt,
        planDigest: (await fc.expiry.preview(fc.target, actor, cAt)).planDigest,
      };
      const req: any = {
        adminUser: actor,
        authContext: { user: actor, source: 'web', oauthClientId: 'platform-web' },
        headers: { 'x-idempotency-key': 'exp-1' },
      };
      const ch: any = await ctrl
        .submit(req, 'single', fc.target.id, body)
        .catch((e: ConflictException) => e.getResponse());
      req.headers['x-confirmation-id'] = ch.confirmationId;
      await ctrl.submit(req, 'single', fc.target.id, body);
      await ctrl.submit(req, 'single', fc.target.id, body);
      expect(
        (await fc.prisma.provisionJob.findMany()).filter((j: any) => j.jobType === 'change_expiry'),
      ).toHaveLength(1);

      for (const [k, pfx] of [
        ['single', 'instances'],
        ['single_batch', 'instances'],
        ['range', 'ranges'],
        ['range_batch', 'ranges'],
      ]) {
        expect(() =>
          assertDelegatedApiScopes('GET', `/admin/instance-expiry/${k}/id`, new Set([`${pfx}:read`])),
        ).not.toThrow();
        expect(() =>
          assertDelegatedApiScopes('POST', `/admin/instance-expiry/${k}/id`, new Set([`${pfx}:read`])),
        ).toThrow();
        expect(() =>
          assertDelegatedApiScopes(
            'GET',
            `/admin/instance-expiry/${k}/id/preview`,
            new Set([`${pfx}:control`]),
          ),
        ).not.toThrow();
      }

      const fw = await expirySetup();
      const jw = await fw.claim((await fw.submit()).items[0].jobId);
      const prov = { create: jest.fn(), update: jest.fn(), destroy: jest.fn() };
      jest.spyOn(fw.expiry, 'execute').mockRejectedValueOnce(new Error('err'));
      await (
        new ProvisioningWorkerService(
          fw.prisma,
          prov as any,
          fw.config as any,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          fw.service,
          fw.expiry,
        ) as any
      ).processClaimedJob(jw);
      expect([
        (await fw.prisma.provisionJob.findUnique({ where: { id: jw.id } }))?.status,
        prov.destroy.mock.calls.length,
      ]).toEqual(['failed', 0]);

      const fSup = await expirySetup();
      const jSup = await fSup.claim((await fSup.submit()).items[0].jobId);
      await expect(
        fSup.expiry.execute(jSup, async () => {
          throw new Error('claim lost');
        }),
      ).rejects.toThrow('claim lost');
      const des = await fSup.prisma.provisionJob.create({
        data: { rangeInstanceId: fSup.target.id, jobType: 'destroy', triggeredBy: 'f' },
      });
      await fSup.prisma.rangeInstance.update({
        where: { id: fSup.target.id },
        data: { status: 'pending_destroy', lastJobId: des.id },
      });
      await fSup.expiry.fail(jSup, new Error('fail'));
      expect((await fSup.prisma.rangeInstance.findUnique({ where: { id: fSup.target.id } }))?.lastJobId).toBe(
        des.id,
      );

      const fetcher = jest.spyOn(global, 'fetch').mockResolvedValue(Response.json({ RequestId: 'expiry-r' }));
      const rpcAt = later().replace('.000Z', 'Z');
      await new InstancePowerCloudClient().modifyReleaseTime(account as any, 'i-orig', rpcAt);
      const q = new URL(String(fetcher.mock.calls[0][0])).searchParams;
      expect([q.get('Action'), q.get('InstanceId'), q.get('AutoReleaseTime')]).toEqual([
        'ModifyInstanceAutoReleaseTime',
        'i-orig',
        rpcAt,
      ]);
      await expect(
        new InstancePowerCloudClient().modifyReleaseTime(account as any, 'i-orig', ''),
      ).rejects.toThrow();
    }));
});

describe('range node system disk reset & RPC boundary', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('resets proven system disk restoring Running/Stopped power, handles DNS restore, teaching reset & two-phase confirmation', async () =>
    inSpace(async () => {
      for (const power of ['Running', 'Stopped'] as const) {
        const f = await resetFixture(power);
        const before = await f.prisma.billingLedgerResource.findMany();
        const job = await f.accepted();
        await f.service.execute(job, async () => undefined);
        expect(f.cloud.reinitialize).toHaveBeenCalledWith(
          expect.objectContaining({ accountUid: scope.accountUid }),
          'd-system',
          'SyntheticPassword9!',
        );
        expect([f.host.Status, f.system.DiskId, f.data.DiskId]).toEqual([power, 'd-system', 'd-data-kept']);
        expect(await f.prisma.billingLedgerResource.findMany()).toEqual(before);
        const logs = await f.prisma.provisionJobStepLog.findMany({ where: { jobId: job.id } });
        expect(logs.find((s: any) => s.stepName === 'node_reset_verified')).toMatchObject({
          status: 'succeeded',
        });
        expect(logs.some((s: any) => s.message?.includes('SyntheticPassword9!'))).toBe(false);
      }

      const ft = await resetFixture('Running', true);
      const access = {
        check: jest
          .fn()
          .mockResolvedValue({
            scope: {
              workspaceId: scope.cloudWorkspaceId,
              learnerId: actor.id,
              classId: 'c',
              attemptId: 'round',
              paperItemId: 'item',
              deadline: ft.instance.expiresAt!.toISOString(),
            },
            source: {
              provider: scope.provider,
              cloudAccountUid: scope.accountUid,
              cloudAccountContextId: context.cloudAccountContextId,
            },
          }),
        guard: () => async () => {},
      };
      const tSvc = new RangeNodeResetService(
        ft.prisma,
        ft.config as never,
        ft.cloud as never,
        ft.dns as never,
        access as never,
        ft.adminTx,
      );
      const tp: any = await tSvc.teachingNode('teacher', scope.cloudWorkspaceId, ft.instance.id, 'host');
      expect(tp).not.toHaveProperty('systemDiskId');
      const ta: any = await tSvc.teachingNode('teacher', scope.cloudWorkspaceId, ft.instance.id, 'host', {
        planDigest: tp.planDigest,
        confirmedNodeName: tp.nodeName,
      });
      expect(
        await tSvc.teachingNode('teacher', scope.cloudWorkspaceId, ft.instance.id, 'host', {
          planDigest: tp.planDigest,
          confirmedNodeName: tp.nodeName,
        }),
      ).toEqual(ta);
      const tJob = await ft.adminTx.claimRangeProvisionJob(ta.jobId, new Date());
      access.check.mockRejectedValue(new ForbiddenException());
      await expect(tSvc.execute(tJob!, async () => {})).rejects.toThrow();
      expect(ft.cloud.reinitialize).not.toHaveBeenCalled();

      const fc = await resetFixture();
      const ctrl = new RangesController(
        {} as any,
        {} as any,
        new OperationControlService(fc.prisma, fc.adminTx),
        fc.service,
      );
      const p = await fc.service.preview(fc.instance.id, 'host', actor);
      const inp = { planDigest: p.planDigest, confirmedNodeName: p.nodeName };
      const req: any = {
        adminUser: actor,
        authContext: { user: actor, source: 'web', oauthClientId: 'platform-web' },
        headers: { 'x-idempotency-key': 'reset-1' },
      };
      const challenge: any = await ctrl
        .runNodeAction(req, fc.instance.id, 'host', 'reset', inp)
        .catch((e: ConflictException) => e.getResponse());
      expect(challenge).toMatchObject({
        code: 'CONFIRMATION_REQUIRED',
        summary: { systemDiskDataWillBeLost: true, dataDisksReset: false },
      });
      req.headers['x-confirmation-id'] = challenge.confirmationId;
      const r1: any = await ctrl.runNodeAction(req, fc.instance.id, 'host', 'reset', inp);
      const r2: any = await ctrl.runNodeAction(req, fc.instance.id, 'host', 'reset', inp);
      expect([Boolean(r1.jobId), r2.jobId]).toEqual([true, r1.jobId]);

      const fConc = await resetFixture();
      const pConc = await fConc.service.preview(fConc.instance.id, 'host', actor);
      expect(
        (
          await Promise.allSettled([
            fConc.service.enqueue(
              fConc.instance.id,
              'host',
              { planDigest: pConc.planDigest, confirmedNodeName: pConc.nodeName },
              actor,
            ),
            fConc.service.enqueue(
              fConc.instance.id,
              'host',
              { planDigest: pConc.planDigest, confirmedNodeName: pConc.nodeName },
              actor,
            ),
          ])
        ).filter((r) => r.status === 'fulfilled'),
      ).toHaveLength(1);
      expect(() =>
        assertDelegatedApiScopes('GET', '/admin/ranges/r/nodes/n/reset-preview', new Set(['ranges:read'])),
      ).not.toThrow();
      expect(() =>
        assertDelegatedApiScopes('POST', '/admin/ranges/r/nodes/n/actions/reset', new Set(['ranges:read'])),
      ).toThrow();

      for (const failDns of [false, true]) {
        const fd = await resetFixture(failDns ? 'Stopped' : 'Running');
        await fd.prisma.rangeInstance.update({
          where: { id: fd.instance.id },
          data: {
            runtimeTopologyGraph: {
              nodes: [
                {
                  id: 'host',
                  kind: 'ecs',
                  label: 'Test Node',
                  imageId: 'm-original',
                  dns: { servers: ['10.0.10.10'], nicIds: ['nic-1'] },
                },
              ],
            },
          },
        });
        if (failDns) fd.dns.verify.mockRejectedValue(new Error('guest down'));
        const j = await fd.accepted();
        if (failDns) {
          await expect(fd.service.execute(j, async () => undefined)).rejects.toThrow('核验');
          expect(fd.host.Status).toBe('Stopped');
        } else {
          await fd.service.execute(j, async () => undefined);
          expect(fd.dns.verify).toHaveBeenCalledWith(
            fd.instance.id,
            'host',
            { id: actor.id, role: 'user' },
            j.id,
            true,
            expect.any(Function),
          );
        }
      }
    }));

  it('guards unsafe mismatches, intent/receipt resume, rejection power restore, disk-change fence, worker isolation & RPC redaction', async () =>
    inSpace(async () => {
      const fi = await resetFixture();
      const pi = await fi.service.preview(fi.instance.id, 'host', actor);
      expect(() =>
        fi.service.validateInput({
          planDigest: pi.planDigest,
          confirmedNodeName: 'Test Node',
          script: 'wipe',
        }),
      ).toThrow();
      await expect(
        fi.service.enqueue(
          fi.instance.id,
          'host',
          { planDigest: pi.planDigest, confirmedNodeName: 'Wrong' },
          actor,
        ),
      ).rejects.toThrow();
      fi.host.Status = 'Stopped';
      await expect(
        fi.service.enqueue(
          fi.instance.id,
          'host',
          { planDigest: pi.planDigest, confirmedNodeName: 'Test Node' },
          actor,
        ),
      ).rejects.toThrow();

      for (const m of [
        'owner',
        'account',
        'disk-type',
        'disk-image',
        'missing-proof',
        'host-tags',
        'expiry',
      ] as const) {
        const f = await resetFixture();
        if (m === 'owner')
          await expect(
            f.service.preview(f.instance.id, 'host', { id: 'other', role: 'user' }),
          ).rejects.toBeInstanceOf(ForbiddenException);
        else {
          if (m === 'account')
            f.config.getExecutionAccountContext.mockResolvedValue({ ...account, accountUid: 'diff' });
          if (m === 'disk-type') f.system.Type = 'data';
          if (m === 'disk-image') f.system.ImageId = 'm-foreign';
          if (m === 'missing-proof')
            await f.prisma.rangeInstance.update({
              where: { id: f.instance.id },
              data: { resourceSummary: { ...f.instance.resourceSummary!, diskOwnershipProofs: {} } },
            });
          if (m === 'host-tags')
            f.host.Tags.Tag = f.host.Tags.Tag.filter((t: any) => t.TagKey !== 'PlatformCreateJobId');
          if (m === 'expiry')
            await f.prisma.rangeInstance.update({
              where: { id: f.instance.id },
              data: { expiresAt: new Date(Date.now() + 30_000) },
            });
          await expect(f.service.preview(f.instance.id, 'host', actor)).rejects.toThrow();
        }
        expect(f.cloud.reinitialize).not.toHaveBeenCalled();
      }

      const fInt = await resetFixture();
      const jInt = await fInt.accepted();
      await fInt.prisma.provisionJobStepLog.create({
        data: { jobId: jInt.id, stepName: 'node_reset_reinit_intent', status: 'succeeded', message: 'p' },
      });
      await expect(fInt.service.execute(jInt, async () => undefined)).rejects.toThrow('未知');
      expect(fInt.cloud.reinitialize).not.toHaveBeenCalled();

      const fRes = await resetFixture();
      const jRes = await fRes.accepted();
      for (const s of ['node_reset_reinit_intent', 'node_reset_reinit_receipt'])
        await fRes.prisma.provisionJobStepLog.create({
          data: { jobId: jRes.id, stepName: s, status: 'succeeded', message: 'p' },
        });
      fRes.host.Status = 'Stopped';
      await fRes.service.execute(jRes, async () => undefined);
      expect([fRes.cloud.reinitialize.mock.calls.length, fRes.host.Status]).toEqual([0, 'Running']);

      const fRej = await resetFixture();
      const jRej = await fRej.accepted();
      fRej.cloud.reinitialize.mockRejectedValue(
        new NodeResetCloudError('ReInitDisk', 'Forbidden.RAM', 'safe-req', true),
      );
      await expect(fRej.service.execute(jRej, async () => undefined)).rejects.toThrow('Forbidden.RAM');
      expect(fRej.host.Status).toBe('Running');

      const fChg = await resetFixture();
      const jChg = await fChg.accepted();
      fChg.cloud.stop.mockImplementation(async () => {
        fChg.host.Status = 'Stopped';
        fChg.system.InstanceId = 'i-foreign';
        return { requestId: 's' };
      });
      await expect(fChg.service.execute(jChg, async () => undefined)).rejects.toThrow(
        'RESET_SYSTEM_DISK_CHANGED',
      );
      expect(fChg.cloud.reinitialize).not.toHaveBeenCalled();

      const fTag = await resetFixture();
      const upd = await fTag.prisma.provisionJob.create({
        data: { rangeInstanceId: fTag.instance.id, jobType: 'update', triggeredBy: actor.id },
      });
      await fTag.prisma.provisionJob.update({
        where: { id: upd.id },
        data: { status: 'succeeded', startedAt: new Date(), finishedAt: new Date() },
      });
      await fTag.prisma.provisionJobStepLog.create({
        data: {
          jobId: upd.id,
          stepName: 'range_resource_inventory',
          status: 'succeeded',
          message: JSON.stringify({
            version: 1,
            rangeInstanceId: fTag.instance.id,
            executionContext: context,
            resources: fTag.instance.resourceSummary,
          }),
        },
      });
      fTag.host.Tags.Tag.find((t: any) => t.TagKey === 'PlatformCreateJobId').TagValue = upd.id;
      expect(await fTag.service.preview(fTag.instance.id, 'host', actor)).toMatchObject({
        sourceJobId: fTag.source.id,
        tagJobId: upd.id,
      });

      const fIso = await resetFixture();
      const jIso = await fIso.accepted();
      const prov = { create: jest.fn(), update: jest.fn(), destroy: jest.fn() };
      await (
        new ProvisioningWorkerService(
          fIso.prisma,
          prov as any,
          fIso.config as any,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          {
            execute: jest.fn(async () => {
              throw new ConflictException('fail');
            }),
          } as any,
        ) as any
      ).processClaimedJob(jIso);
      expect([
        (await fIso.prisma.provisionJob.findUnique({ where: { id: jIso.id } }))?.status,
        (await fIso.prisma.rangeInstance.findUnique({ where: { id: fIso.instance.id } }))?.status,
        prov.destroy.mock.calls.length,
      ]).toEqual(['failed', 'running', 0]);

      global.fetch = jest.fn(async (u: any) => {
        const q = new URL(String(u)).searchParams;
        expect([q.get('MaxResults'), q.has('PageNumber')]).toEqual(['100', false]);
        return Response.json({
          RequestId: 'r',
          TotalCount: 0,
          NextToken: '',
          Instances: { Instance: [{ InstanceId: 'i-original' }] },
        });
      }) as typeof fetch;
      await expect(new RangeNodeResetCloudClient().host(account, 'i-original')).resolves.toMatchObject({
        InstanceId: 'i-original',
      });
      global.fetch = jest.fn(async () =>
        Response.json({ Code: 'SyntheticPassword9_', RequestId: 'r', Message: 'private' }, { status: 400 }),
      ) as typeof fetch;
      const err = await new RangeNodeResetCloudClient()
        .reinitialize(account, 'd-system', 'SyntheticPassword9_')
        .catch((v) => v);
      expect(err.message).not.toMatch(/SyntheticPassword9_|private/);
    }));
});

describe('cloud release deadlines, network staging & owned ECS disk inventory', () => {
  const C = '2026-10-13T02:00:17Z';
  const deadline = (minutes = 10) =>
    createHostCloudReleaseDeadline({
      provider: 'alibaba_cloud',
      creationPhaseStartedAt: C,
      platformExpiresAt: new Date(Date.parse(C) + minutes * 60_000).toISOString(),
      sourceProvisionJobId: 'job-create',
    });
  afterEach(() => jest.restoreAllMocks());

  it('enforces Alibaba release deadline caps, rounding, timezones, readback verification, network staging & host phase execution', async () => {
    const now = new Date(C);
    const lastRelease = Math.floor((now.getTime() + ALIBABA_MAX_RELEASE_DELAY_MS) / 60_000) * 60_000;
    const lastExpiry = lastRelease - 5 * 60_000;
    expect(() =>
      assertPlatformExpirationSupportsCloudDeadline('alibaba_cloud', new Date(lastExpiry).toISOString(), now),
    ).not.toThrow();
    expect(() =>
      assertPlatformExpirationSupportsCloudDeadline(
        'alibaba_cloud',
        new Date(lastExpiry + 1).toISOString(),
        now,
      ),
    ).toThrow('1095');
    expect(() =>
      createHostCloudReleaseDeadline({
        provider: 'alibaba_cloud',
        platformExpiresAt: new Date(lastExpiry + 1).toISOString(),
        creationPhaseStartedAt: C,
        sourceProvisionJobId: 'job',
      }),
    ).toThrow('1095');
    expect(() =>
      assertCloudReleaseDeadlineCanCreate(
        {
          ...deadline(),
          platformExpiresAt: new Date(lastExpiry + 1).toISOString(),
          cloudReleaseAt: new Date(lastRelease + 60_000).toISOString(),
        },
        now,
      ),
    ).toThrow('1095');

    for (const [m, expected] of [
      [10, '2026-10-13T02:33:00Z'],
      [20, '2026-10-13T02:33:00Z'],
      [29, '2026-10-13T02:35:00Z'],
      [60, '2026-10-13T03:06:00Z'],
    ] as const) {
      expect(deadline(m).cloudReleaseAt).toBe(expected);
    }
    expect(
      createHostCloudReleaseDeadline({
        provider: 'alibaba_cloud',
        platformExpiresAt: '2026-10-13T02:20:00Z',
        creationPhaseStartedAt: '2026-10-13T02:15:41Z',
        sourceProvisionJobId: 'job',
      }),
    ).toMatchObject({
      cloudReleaseAt: '2026-10-13T02:48:00Z',
      creationPhaseStartedAt: '2026-10-13T02:15:41.000Z',
    });
    expect(
      createHostCloudReleaseDeadline({
        provider: 'alibaba_cloud',
        platformExpiresAt: '2026-10-13T10:10:17+08:00',
        creationPhaseStartedAt: '2026-10-13T10:00:17+08:00',
        sourceProvisionJobId: 'job',
      }).cloudReleaseAt,
    ).toBe(deadline().cloudReleaseAt);
    expect(() =>
      createHostCloudReleaseDeadline({
        provider: 'alibaba_cloud',
        platformExpiresAt: '2026-10-13T02:10:17',
        creationPhaseStartedAt: C,
        sourceProvisionJobId: 'job',
      }),
    ).toThrow('timezone');
    expect(() =>
      createHostCloudReleaseDeadline({
        provider: 'alibaba_cloud',
        platformExpiresAt: C,
        creationPhaseStartedAt: C,
        sourceProvisionJobId: 'job',
      }),
    ).toThrow('expiry');
    const frozen60 = deadline(60);
    const before60 = structuredClone(frozen60);
    expect(() => assertCloudReleaseDeadlineCanCreate(frozen60, new Date('2026-10-13T02:37:00Z'))).toThrow(
      'cannot be extended',
    );
    expect(frozen60).toEqual(before60);
    expect(() => assertCloudReleaseDeadlineCanCreate(deadline(), new Date('2026-10-13T02:10:17Z'))).toThrow(
      'expiry',
    );

    // Native fallback readback via imageRpc spy
    const rpcSpy = jest.spyOn(aliyunImageRpc, 'imageRpc');
    rpcSpy.mockResolvedValueOnce({
      TotalCount: 2,
      Instances: {
        Instance: [
          { InstanceId: 'i-first', AutoReleaseTime: '2026-10-13T02:33Z' },
          { InstanceId: 'i-second', AutoReleaseTime: '2026-10-13T04:00Z' },
        ],
      },
    } as any);
    const verified = await verifyCloudReleaseDeadlines({
      account,
      hostIds: { a: 'i-first', b: 'i-second' },
      deadlines: { a: deadline(), b: deadline() },
    });
    expect([
      verified.a.status,
      verified.b.status,
      verified.b.reason,
      rpcSpy.mock.calls[0][2]?.InstanceIds,
    ]).toEqual(['verified', 'unverified', 'timer_mismatch', '["i-first","i-second"]']);
    for (const mode of ['failed', 'incomplete', 'foreign'] as const) {
      if (mode === 'failed') rpcSpy.mockRejectedValueOnce(new Error('vendor data must not be shown'));
      else
        rpcSpy.mockResolvedValueOnce({
          TotalCount: mode === 'incomplete' ? 2 : 1,
          Instances: {
            Instance: [
              {
                InstanceId: mode === 'foreign' ? 'i-foreign' : 'i-first',
                AutoReleaseTime: deadline().cloudReleaseAt,
              },
            ],
          },
        } as any);
      const r = await verifyCloudReleaseDeadlines({
        account,
        hostIds: { a: 'i-first' },
        deadlines: { a: deadline() },
      });
      expect(r.a).toMatchObject({ status: 'unverified', reason: 'native_timer_check_failed' });
      expect(JSON.stringify(r)).not.toContain('vendor data');
    }
    rpcSpy.mockResolvedValueOnce({
      TotalCount: 1,
      Instances: { Instance: [{ InstanceId: 'i-first' }] },
    } as any);
    expect(
      (
        await verifyCloudReleaseDeadlines({
          account,
          hostIds: { a: 'i-first' },
          deadlines: { a: deadline() },
        })
      ).a.status,
    ).toBe('not_configured');
    expect(
      (
        await verifyCloudReleaseDeadlines({
          account,
          hostIds: { a: 'i-first', b: 'i-first' },
          deadlines: { a: deadline(), b: deadline() },
        })
      ).a,
    ).toMatchObject({ status: 'unverified', reason: 'instance_identity_unavailable' });

    // Network staging safety + freezeHostDeadlines
    const res = (type: string, actions: string[] = ['create']) => ({
      address: `module.range.${type}.range`,
      type,
      mode: 'managed',
      change: { actions },
    });
    const early = [
      res('alicloud_vpc'),
      res('alicloud_security_group'),
      res('alicloud_network_interface'),
      res('alicloud_eip_address'),
    ];
    const laterRes = [
      res('alicloud_nat_gateway'),
      res('alicloud_instance'),
      res('alicloud_forward_entry'),
      res('alicloud_network_interface_attachment'),
      res('alicloud_vswitch', ['update']),
    ];
    expect(networkPreparationTargets({ resource_changes: [...early, ...laterRes] })).toEqual(
      early.map((c) => c.address),
    );
    for (const unsafe of [
      res('alicloud_instance'),
      res('alicloud_nat_gateway'),
      res('alicloud_vswitch', ['delete']),
      res('alicloud_security_group', ['delete', 'create']),
    ]) {
      const plan = { resource_changes: [unsafe] };
      expect(() => assertNetworkPreparationPlan(plan, plan)).toThrow('unapproved');
    }
    expect(() =>
      networkPreparationTargets({
        resource_changes: [{ ...res('alicloud_vpc'), address: 'module.foreign.alicloud_vpc.range' }],
      }),
    ).toThrow('foreign');
    expect(() =>
      assertNetworkPreparationPlan(
        { resource_changes: [res('alicloud_vswitch', ['update'])] },
        { resource_changes: [] },
      ),
    ).toThrow('unapproved');

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'host-phase-'));
    const dir = path.join(root, 'workspaces', 'range-test');
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(path.join(root, 'infra/module'), { recursive: true });
    try {
      const prov = new OpenTofuRangeProvisioner({ env: {} }) as any;
      const old = deadline(60);
      const exp = new Date(Date.now() + 120 * 60_000).toISOString();
      const changed = {
        ...old,
        platformExpiresAt: exp,
        cloudReleaseAt: new Date(Date.parse(exp) + 5 * 60_000).toISOString(),
        status: 'verified',
        instanceId: 'i-original',
      };
      const inp = {
        expiresAt: exp,
        runtimeConfig: account,
        billingTags: { PlatformCreateJobId: 'new-host-job' },
        knownResourceSummary: {
          expiryChangeJobId: 'verified-edit-job',
          hostIds: { old: 'i-original' },
          cloudReleaseDeadlines: { old: changed },
        },
      };
      await fs.writeFile(path.join(dir, 'host-cloud-release-deadlines.json'), JSON.stringify({ old }));
      expect((await prov.freezeHostDeadlines(inp, { workspaceDir: dir }, [])).old).toEqual(changed);
      await fs.writeFile(path.join(dir, 'host-cloud-release-deadlines.json'), JSON.stringify({ old }));
      await expect(
        prov.freezeHostDeadlines(
          {
            ...inp,
            knownResourceSummary: {
              ...inp.knownResourceSummary,
              cloudReleaseDeadlines: { old: { ...changed, sourceProvisionJobId: 'foreign-job' } },
            },
          },
          { workspaceDir: dir },
          [],
        ),
      ).rejects.toThrow('conflicts');

      // Dynamic host add preserves old deadline & persists new once
      const dynDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dyn-deadlines-'));
      const futureExpiry = new Date(Date.now() + 50 * 60_000).toISOString();
      const known = { ...old, platformExpiresAt: futureExpiry };
      await fs.writeFile(
        path.join(dynDir, 'host-cloud-release-deadlines.json'),
        JSON.stringify({ old: known }),
      );
      const persist = jest.fn(async () => undefined);
      const dynInp = {
        expiresAt: futureExpiry,
        billingTags: { PlatformCreateJobId: 'job-new' },
        runtimeConfig: account,
        knownResourceSummary: { cloudReleaseDeadlines: { old: known } },
        onHostCreationPhase: persist,
      };
      try {
        const recs = await prov.freezeHostDeadlines(dynInp, { workspaceDir: dynDir }, ['new']);
        expect([recs.old, recs.new.sourceProvisionJobId, recs.new.platformExpiresAt]).toEqual([
          known,
          'job-new',
          futureExpiry,
        ]);
        expect(
          (
            await prov.freezeHostDeadlines(
              { ...dynInp, billingTags: { PlatformCreateJobId: 'job-retry' } },
              { workspaceDir: dynDir },
              ['new'],
            )
          ).new,
        ).toEqual(recs.new);
        expect(persist).toHaveBeenCalledTimes(2);
        await expect(
          prov.freezeHostDeadlines(
            {
              ...dynInp,
              knownResourceSummary: {
                cloudReleaseDeadlines: { old: { ...known, cloudReleaseAt: '2026-11-01T00:00:00Z' } },
              },
            },
            { workspaceDir: dynDir },
            ['new'],
          ),
        ).rejects.toThrow('conflicts');
      } finally {
        await fs.rm(dynDir, { recursive: true, force: true });
      }

      // Two-phase network -> freeze -> host apply execution
      await fs.rm(path.join(dir, 'host-cloud-release-deadlines.json'), { force: true });
      const expiry = new Date(Date.now() + 10 * 60_000).toISOString();
      const tags = {
        CloudProvider: 'alibaba_cloud',
        CloudAccountUid: account.accountUid,
        CloudAccountContextId: account.cloudAccountContextId,
        RangeInstanceId: 'range-test',
        range_instance_id: 'range-test',
        PlatformCreateJobId: 'job-create',
        CreatedBy: 'cyber-range-platform',
        PlatformManaged: 'true',
        PlatformScope: 'user',
        PlatformUserId: 'owner',
      };
      const addresses = [
        'module.range.alicloud_vpc.range',
        'module.range.alicloud_security_group.hosts["a"]',
        'module.range.alicloud_instance.hosts["a"]',
      ];
      const kinds = ['alicloud_vpc', 'alicloud_security_group', 'alicloud_instance'];
      const receipts: any[] = [];
      const events: string[] = [];
      let networkApplied = false;
      let firstApplyDoneAt = 0;
      let frozen: Record<string, HostCloudReleaseDeadline> | undefined;
      const runner = {
        init: jest.fn(async () => {
          events.push('init');
          return { stdout: '', stderr: '' };
        }),
        plan: jest.fn(async (o: any) => {
          events.push(o.targets ? 'network-plan' : 'full-plan');
          return { stdout: '', stderr: '' };
        }),
        showPlan: jest.fn(async (o: any) => {
          const net = o.planFilePath.endsWith('host-network.tfplan');
          return {
            format_version: '1.2',
            terraform_version: '1.13.1',
            errored: false,
            resource_changes: addresses
              .slice(0, net ? 2 : 3)
              .map((address, i) => ({
                address,
                type: kinds[i],
                mode: 'managed',
                change: { actions: [!net && networkApplied && i < 2 ? 'no-op' : 'create'] },
              })),
            planned_values: {
              root_module: {
                resources: addresses.slice(0, net ? 2 : 3).map((address) => ({ address, mode: 'managed' })),
              },
            },
          };
        }),
        apply: jest.fn(async (o: any) => {
          const net = o.planFilePath.endsWith('host-network.tfplan');
          events.push(net ? 'network-apply' : 'host-apply');
          if (!net) {
            expect(Date.parse(frozen!.a.creationPhaseStartedAt)).toBeGreaterThanOrEqual(firstApplyDoneAt);
            expect(
              JSON.parse(await fs.readFile(path.join(dir, 'range.auto.tfvars.json'), 'utf8')).hosts[0]
                .auto_release_time,
            ).toBe(frozen!.a.cloudReleaseAt);
          }
          for (const i of net ? [0, 1] : [2])
            o.onResourceApplied?.({
              address: addresses[i],
              resourceType: kinds[i],
              action: 'create',
              resourceId: ['vpc-a', 'sg-a', 'i-a'][i],
            });
          await fs.writeFile(
            path.join(dir, 'terraform.tfstate'),
            JSON.stringify({
              version: 4,
              lineage: 'lineage-a',
              serial: net ? 1 : 2,
              resources: kinds
                .slice(0, net ? 2 : 3)
                .map((type, i) => ({
                  module: 'module.range',
                  type,
                  name: i === 0 ? 'range' : 'hosts',
                  mode: 'managed',
                  instances: [
                    {
                      ...(i === 0 ? {} : { index_key: 'a' }),
                      attributes: {
                        id: ['vpc-a', 'sg-a', 'i-a'][i],
                        tags,
                        ...(i === 2 ? { system_disk_id: 'd-a' } : {}),
                      },
                    },
                  ],
                })),
            }),
          );
          if (net) {
            firstApplyDoneAt = Date.now();
            networkApplied = true;
          }
          return { stdout: '', stderr: '' };
        }),
        output: jest.fn(async () => ({
          resource_summary: {
            value: { vpc_id: 'vpc-a', security_group_ids: { a: 'sg-a' }, host_ids: { a: 'i-a' } },
          },
        })),
      };
      const execProv = new OpenTofuRangeProvisioner({
        projectRootDir: root,
        workspacesRootDir: path.join(root, 'workspaces'),
        runner: runner as any,
        env: {},
      }) as any;
      jest
        .spyOn(execProv, 'buildVariables')
        .mockResolvedValue({ hosts: [{ key: 'a', instance_type: 'ecs.type', image_id: 'm-a' }], tags });
      jest.spyOn(execProv, 'buildRunnerEnv').mockResolvedValue({});
      rpcSpy.mockImplementation(
        async () =>
          ({
            TotalCount: 1,
            Instances: { Instance: [{ InstanceId: 'i-a', AutoReleaseTime: frozen!.a.cloudReleaseAt }] },
          }) as any,
      );
      const result = await execProv.create({
        rangeInstanceId: 'range-test',
        templateModulePath: 'infra/module',
        allocatedCidr: null,
        expiresAt: expiry,
        runtimeConfig: account,
        billingTags: tags,
        onResourceCreated: async (e: any) => {
          receipts.push(e);
        },
        onHostCreationPhase: async (r: any) => {
          events.push('freeze');
          frozen = r;
        },
        topologySpec: {
          vpcCidr: '10.0.0.0/16',
          networkZones: [{ key: 'main', name: 'Main', purpose: 'internal', cidr: '10.0.0.0/24' }],
          hosts: [{ key: 'a', name: 'A', zoneKey: 'main', role: 'entry', privateIp: '10.0.0.10' }],
          publicEntry: { hostKey: 'a', protocols: [] },
        },
      });
      expect(events.indexOf('network-apply')).toBeLessThan(events.indexOf('freeze'));
      expect(events.indexOf('freeze')).toBeLessThan(events.indexOf('host-apply'));
      expect([result.resourceSummary.cloudReleaseDeadlines.a.status, runner.apply.mock.calls.length]).toEqual(
        ['verified', 2],
      );
      expect(receipts.map((v) => [v.type, v.id])).toEqual([
        ['vpc', 'vpc-a'],
        ['security_group', 'sg-a'],
        ['ecs', 'i-a'],
      ]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('verifies owned ECS disk inventory, release policies, untagged/foreign guards, pagination & concurrency cap', async () => {
    const expectedTags = {
      CreatedBy: 'cyber-range-platform',
      RangeInstanceId: 'range-a',
      PlatformScope: 'user',
      PlatformUserId: 'alice',
      CloudAccountUid: 'uid-a',
      CloudAccountContextId: 'ctx-a',
    };
    const tags = (patch = {}) => ({
      Tag: Object.entries({ ...expectedTags, ...patch }).map(([TagKey, TagValue]) => ({ TagKey, TagValue })),
    });
    const disk = (DiskId: string, Type: string, patch = {}) => ({
      DiskId,
      InstanceId: 'i-owned',
      Type,
      DeleteWithInstance: true,
      Tags: tags(),
      ...patch,
    });
    const page = (rows: unknown[], patch = {}) => ({
      RequestId: 'request',
      PageNumber: 1,
      PageSize: 100,
      TotalCount: rows.length,
      Disks: { Disk: rows },
      ...patch,
    });
    const read = (rpc: any, patch = {}) =>
      readAttachedDiskInventory({ rpc, instanceId: 'i-owned', expectedTags, ...patch });

    const rpc1 = jest.fn(async () =>
      page([
        disk('d-system', 'system'),
        disk('d-data1', 'data', { Tags: tags({ PlatformResourceType: 'ecs' }) }),
        disk('d-data2', 'data'),
      ]),
    );
    expect(await read(rpc1)).toMatchObject({
      systemDiskIds: ['d-system'],
      dataDiskIds: ['d-data1', 'd-data2'],
      unverifiedDisks: [],
      proofs: { 'd-data1': { instanceId: 'i-owned', method: 'tags', deleteWithInstance: true } },
    });
    expect(
      (
        await read(async () => page([disk('d-system', 'system', { Tags: undefined })]), {
          knownSystemDiskIds: ['d-system'],
        })
      ).systemDiskIds,
    ).toEqual(['d-system']);

    for (const policy of [true, false, undefined] as const) {
      const inv = await read(
        async () => page([disk('d-system', 'system', { Tags: undefined, DeleteWithInstance: policy })]),
        { knownSystemDiskIds: ['d-system'] },
      );
      const sum = mergeDiskInventory({ mode: 'opentofu' }, 'host', inv, 'i-owned');
      expect([
        sum.diskOwnershipProofs?.['d-system'].deleteWithInstance,
        hasVerifiedSystemDiskReleasePolicy(sum, 'i-owned'),
        hasVerifiedSystemDiskReleasePolicy(sum, 'i-other'),
      ]).toEqual([policy ?? null, policy === true, false]);
      const dl = {
        provider: 'alibaba_cloud' as const,
        platformExpiresAt: '2026-10-13T01:00:00Z',
        creationPhaseStartedAt: '2026-10-13T00:00:00Z',
        cloudReleaseAt: '2026-10-13T01:05:00Z',
        sourceProvisionJobId: 'job-a',
        status: 'verified' as const,
        instanceId: 'i-owned',
        verifiedAt: '2026-10-13T00:01:00Z',
      };
      expect(
        verifyCloudReleaseSystemDiskPolicies({
          ...sum,
          hostIds: { host: 'i-owned' },
          cloudReleaseDeadlines: { host: dl },
        }).cloudReleaseDeadlines?.host.status,
      ).toBe(policy === true ? 'verified' : 'unverified');
      expect(dl.status).toBe('verified');
    }

    for (const patch of [
      {},
      {
        ImageId: 'm-shared',
        SourceSnapshotId: 's-shared',
        CreationTime: '2026-10-09T08:00:00Z',
        AttachedTime: '2026-10-09T08:00:00Z',
      },
    ]) {
      const inv = await read(async () => page([disk('d-foreign', 'data', { Tags: undefined, ...patch })]));
      expect([inv.dataDiskIds, inv.unverifiedDisks.map((d) => d.id)]).toEqual([[], ['d-foreign']]);
      expect(() => assertDiskInventorySafe(inv, true)).toThrow('unverified');
    }

    const ext = await read(async () =>
      page([
        disk('d-system', 'system'),
        disk('d-external', 'data', { Tags: undefined, DeleteWithInstance: false }),
      ]),
    );
    expect(() => assertDiskInventorySafe(ext, true)).not.toThrow();
    expect(() => assertDiskInventorySafe(ext, false)).toThrow('unverified');
    expect(mergeDiskInventory({ mode: 'opentofu' }, 'host', ext, 'i-owned')).toMatchObject({
      dataDiskIds: {},
      unverifiedDiskIds: { 'host:d-external': 'd-external' },
    });

    const conflict = await read(
      async () => page([disk('d-system', 'system', { Tags: tags({ PlatformUserId: 'bob' }) })]),
      { knownSystemDiskIds: ['d-system'] },
    );
    expect(conflict.systemDiskIds).toEqual([]);
    expect(() => assertDiskInventorySafe(conflict, true)).toThrow();

    const rows = Array.from({ length: 105 }, (_, i) => disk(`d-${i}`, 'data'));
    const pagedRpc = jest.fn(async (_a, p) =>
      page(p.PageNumber === '1' ? rows.slice(0, 100) : rows.slice(100), {
        TotalCount: 105,
        PageNumber: Number(p.PageNumber),
      }),
    );
    expect([(await read(pagedRpc)).dataDiskIds.length, pagedRpc.mock.calls.length]).toEqual([105, 2]);

    for (const bad of [
      {},
      page([], { RequestId: undefined }),
      page([], { TotalCount: 1 }),
      page([], { PageNumber: 2 }),
      page([], { NextToken: 'unfinished' }),
      page([], { Code: 'Forbidden' }),
      page([], { PageSize: 1.5 }),
      page([disk('d-1', 'data'), disk('d-1', 'data')]),
      page([disk('d-1', 'data', { InstanceId: 'i-foreign' })]),
      page([disk('d-1', 'invalid')]),
    ]) {
      await expect(read(async () => bad)).rejects.toThrow();
    }

    const residualRpc = jest.fn(async () => page([{ DiskId: 'd-data', Type: 'data' }]));
    expect(await findExistingInventoryDiskIds(residualRpc, ['d-system', 'd-data'])).toEqual(['d-data']);
    await expect(findExistingInventoryDiskIds(residualRpc, ['d-system'])).rejects.toThrow('unrequested');

    const detachedRpc = jest.fn(async (_a, p) =>
      p.InstanceId
        ? page([])
        : page([disk('d-orphan', 'data', { InstanceId: undefined, DeleteWithInstance: false })]),
    );
    const detached = await read(detachedRpc);
    expect([detached.complete, detached.dataDiskIds]).toEqual([false, ['d-orphan']]);
    expect(() => assertDiskInventorySafe(detached, true)).toThrow('completeness');

    const emptyAfter = await read(async () => page([]), {
      previouslyInventoried: true,
      knownSystemDiskIds: ['d-system'],
      knownDataDiskIds: ['d-data'],
    });
    expect(() => assertDiskInventorySafe(emptyAfter, true)).not.toThrow();
    expect(
      mergeDiskInventory(
        { mode: 'opentofu', systemDiskIds: { host: 'd-system' }, dataDiskIds: { 'host:data': 'd-data' } },
        'host',
        emptyAfter,
        'i-owned',
      ),
    ).toMatchObject({ dataDiskIds: { 'host:data': 'd-data' }, diskInventoryHostIds: { host: 'i-owned' } });

    let active = 0;
    let max = 0;
    await Promise.all(
      Array.from({ length: 20 }, () =>
        read(async () => {
          max = Math.max(max, ++active);
          await new Promise((r) => setTimeout(r, 2));
          active--;
          return page([]);
        }),
      ),
    );
    expect(max).toBe(4);
  });
});
