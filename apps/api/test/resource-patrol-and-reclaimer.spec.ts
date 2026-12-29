import { setTimeout as sleep } from 'node:timers/promises';
import { AliyunVpcReadPacingService } from '../src/admin/aliyun-vpc-read-pacing.service';
import { ResourceAlertReclaimer } from '../src/admin/resource-alert-reclaimer';
import { ResourceAlertsService } from '../src/admin/resource-alerts.service';
import { CloudPatrolReadError, ResourcePatrolCloudClient } from '../src/admin/resource-patrol-cloud-client';
import {
  patrolResourceIdentities,
  patrolResourceKey,
  readPatrolInventories,
} from '../src/admin/resource-patrol-inventory';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import {
  createBillingLedgerResourceQuery,
  updateBillingLedgerResourceQuery,
  upsertSingleInstanceNetworkProfileQuery,
} from '../src/database/admin-queries';
import { rangeInstanceUpdateData } from '../src/database/admin-transactions.service';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import { createMemoryResourcePatrolRepository } from './support/create-memory-resource-patrol-repository';
import { createPrismaStub } from './support/prisma-stub';

jest.mock('node:timers/promises', () => ({ setTimeout: jest.fn(async () => undefined) }));

describe('resource-patrol-origin & reclaimer', () => {
  async function originFixture(
    provider: 'alibaba_cloud' | 'tencent_cloud' = 'alibaba_cloud',
    single = false,
  ) {
    const scope = { cloudWorkspaceId: 'origin-space', provider, accountUid: 'owned-uid' };
    const context = {
      provider,
      cloudAccountUid: scope.accountUid,
      cloudAccountContextId: 'original-context',
      regionId: provider === 'alibaba_cloud' ? 'cn-hangzhou' : 'ap-nanjing',
      zoneId: provider === 'alibaba_cloud' ? 'cn-hangzhou-j' : 'ap-nanjing-1',
    };
    const { prisma, adminTx } = createPrismaStub();
    return runInCloudWorkspace(scope, async () => {
      const instance = await adminTx.createRangeInstance({
        name: 'origin',
        status: 'destroyed',
        cloudProvider: provider,
        ownerUserId: 'owner',
        instanceMode: single ? 'single' : 'range',
        singleInstanceBatchId: single ? 'batch-a' : undefined,
        singleInstanceConfig: single ? ({ hostKey: 'new' } as any) : undefined,
      });
      const job = async (jobType: any, operation?: 'create' | 'update' | 'destroy') => {
        const c = await prisma.provisionJob.create({
          data: {
            rangeInstanceId: instance.id,
            jobType,
            triggeredBy: 'owner',
            topologySnapshot: operation ? ({ operation } as any) : undefined,
          },
        });
        return prisma.provisionJob.update({
          where: { id: c.id },
          data: { status: 'failed', startedAt: new Date() },
        });
      };
      const log = (jobId: string, stepName: string, resources: any, ov: any = {}) =>
        prisma.provisionJobStepLog.create({
          data: {
            jobId,
            stepName,
            status: 'succeeded',
            message: JSON.stringify({
              version: 1,
              cloudProvider: provider,
              cloudWorkspaceId: scope.cloudWorkspaceId,
              rangeInstanceId: instance.id,
              sourceJobId: jobId,
              ownerUserId: 'owner',
              executionContext: context,
              resources,
              ...ov,
            }),
          },
        });
      const read = () =>
        runInCloudWorkspace(scope, async () =>
          readPatrolInventories(
            {
              listProvisionJobStepLogs: (jobId: string) =>
                prisma.provisionJobStepLog.findMany({
                  where: { jobId },
                  orderBy: { createdAt: 'asc' },
                }) as any,
            },
            (await prisma.rangeInstance.findMany()) as any,
            (await prisma.provisionJob.findMany()) as any,
            scope,
          ),
        );
      const ids =
        provider === 'alibaba_cloud'
          ? { old: 'i-old', new: 'i-new', oldDisk: 'd-old', newDisk: 'd-new' }
          : { old: 'ins-old', new: 'ins-new', oldDisk: 'disk-old', newDisk: 'disk-new' };
      const observation = {
        hostIds: { old: ids.old, new: ids.new },
        systemDiskIds: { old: ids.oldDisk, new: ids.newDisk },
        diskInventoryHostIds: { old: ids.old, new: ids.new },
        diskOwnershipProofs: {
          [ids.oldDisk]: { instanceId: ids.old, method: 'persisted', deleteWithInstance: true },
          [ids.newDisk]: { instanceId: ids.new, method: 'persisted', deleteWithInstance: true },
        },
      };
      const receipt = {
        type: 'ecs',
        id: ids.new,
        logicalKey: 'new',
        address: `module.range.${provider === 'alibaba_cloud' ? 'alicloud' : 'tencentcloud'}_instance.hosts["new"]`,
        providerResourceType: provider === 'alibaba_cloud' ? 'alicloud_instance' : 'tencentcloud_instance',
      };
      return { scope, context, prisma, adminTx, instance, job, log, read, ids, observation, receipt };
    });
  }

  it('separates patrol creation authority from observation across create/update/destroy/single receipts and mismatch guards', async () => {
    for (const [type, op] of [
      ['destroy', undefined],
      ['retry', 'destroy'],
      ['update', 'update'],
      ['retry', undefined],
    ] as const) {
      const f = await originFixture();
      await runInCloudWorkspace(f.scope, async () => {
        const j = await f.job(type, op);
        await f.log(j.id, 'range_resource_inventory', f.observation);
      });
      const [inv] = await f.read();
      expect([inv.proven.size, inv.birthSources.size]).toEqual([0, 0]);
      expect(inv.resources).toEqual(
        expect.arrayContaining([
          { type: 'ecs', id: f.ids.new },
          { type: 'disk', id: f.ids.newDisk },
        ]),
      );
    }
    for (const [type, op] of [
      ['create', undefined],
      ['retry', 'create'],
    ] as const) {
      const f = await originFixture();
      let src: any;
      await runInCloudWorkspace(f.scope, async () => {
        src = await f.job(type, op);
        await f.log(src.id, 'range_resource_inventory', f.observation);
      });
      expect((await f.read())[0].birthSources.get(`ecs:${f.ids.new}`)).toBe(src.id);
    }

    // Tagless current summary queried without birth proof; update receipt proves exact host + implicit disk + network entities
    const fCur = await originFixture();
    await runInCloudWorkspace(fCur.scope, () =>
      fCur.prisma.rangeInstance.update({
        where: { id: fCur.instance.id },
        data: rangeInstanceUpdateData({
          resourceSummary: {
            mode: 'opentofu',
            executionContext: fCur.context,
            hostIds: { new: fCur.ids.new },
          },
        }),
      }),
    );
    expect([(await fCur.read())[0].resources, (await fCur.read())[0].proven.size]).toEqual([
      expect.arrayContaining([{ type: 'ecs', id: fCur.ids.new }]),
      0,
    ]);

    const fUpd = await originFixture('alibaba_cloud');
    let upd: any;
    await runInCloudWorkspace(fUpd.scope, async () => {
      upd = await fUpd.job('update', 'update');
      await fUpd.log(upd.id, 'range_resource_inventory', fUpd.observation);
      await fUpd.log(upd.id, 'range_resource_creation_receipt', [fUpd.receipt]);
    });
    const [invU] = await fUpd.read();
    expect(invU.proven).toEqual(new Set([`ecs:${fUpd.ids.new}`, `disk:${fUpd.ids.newDisk}`]));
    expect([
      invU.birthSources.get(`disk:${fUpd.ids.newDisk}`),
      invU.birthSources.has(`ecs:${fUpd.ids.old}`),
    ]).toEqual([upd.id, false]);

    const fNet = await originFixture('alibaba_cloud');
    const ents = [
      ['vpc', 'vpc-new', 'alicloud_vpc'],
      ['vswitch', 'vsw-new', 'alicloud_vswitch'],
      ['security_group', 'sg-new', 'alicloud_security_group'],
      ['network_acl', 'nacl-new', 'alicloud_network_acl'],
      ['eni', 'eni-new', 'alicloud_network_interface'],
      ['nat_gateway', 'ngw-new', 'alicloud_nat_gateway'],
      ['eip', 'eip-new', 'alicloud_eip_address'],
      ['route_table', 'vtb-new', 'alicloud_route_table'],
      ['snat_entry', 'stb-new:snat-new', 'alicloud_snat_entry'],
      ['dnat_entry', 'ftb-new:fwd-new', 'alicloud_forward_entry'],
    ];
    await runInCloudWorkspace(fNet.scope, async () => {
      const s = await fNet.job('update', 'update');
      await fNet.log(
        s.id,
        'range_resource_creation_receipt',
        ents.map(([type, id, providerResourceType]) => ({
          type,
          id,
          providerResourceType,
          logicalKey: type,
          address: `module.range.${providerResourceType}.nodes["${type}"]`,
        })),
      );
    });
    expect((await fNet.read())[0].proven).toEqual(new Set(ents.map(([t, id]) => `${t}:${id}`)));

    // Destroy retry & later observing job & 8 receipt mismatches & 4 disk mismatches rejected
    const fDes = await originFixture();
    await runInCloudWorkspace(fDes.scope, async () => {
      const r = await fDes.job('retry', 'destroy');
      await fDes.log(r.id, 'range_resource_creation_receipt', [fDes.receipt]);
      await fDes.log(r.id, 'range_resource_inventory', fDes.observation);
    });
    expect((await fDes.read())[0].proven.size).toBe(0);

    const fLat = await originFixture();
    await runInCloudWorkspace(fLat.scope, async () => {
      const j1 = await fLat.job('update', 'update');
      await fLat.log(j1.id, 'range_resource_creation_receipt', [fLat.receipt]);
      const j2 = await fLat.job('update', 'update');
      await fLat.log(j2.id, 'range_resource_inventory', fLat.observation);
    });
    expect((await fLat.read())[0].proven).toEqual(new Set([`ecs:${fLat.ids.new}`]));

    for (const m of [
      'account',
      'workspace',
      'job',
      'owner',
      'type',
      'address',
      'update_action',
      'association',
    ] as const) {
      const f = await originFixture();
      await runInCloudWorkspace(f.scope, async () => {
        const u = await f.job('update', 'update');
        await f.log(u.id, 'range_resource_inventory', f.observation);
        const r: any = { ...f.receipt },
          ov: any = {};
        if (m === 'account') ov.executionContext = { ...f.context, cloudAccountUid: 'foreign' };
        if (m === 'workspace') ov.cloudWorkspaceId = 'foreign';
        if (m === 'job') ov.sourceJobId = 'foreign';
        if (m === 'owner') ov.ownerUserId = 'foreign';
        if (m === 'type') r.type = 'security_group';
        if (m === 'address') r.address = 'module.foreign.alicloud_instance.hosts["new"]';
        if (m === 'update_action') r.action = 'update';
        if (m === 'association')
          Object.assign(r, {
            type: 'security_group',
            id: 'sg-old',
            providerResourceType: 'alicloud_security_group_rule',
            address: 'module.range.alicloud_security_group_rule.rules["new"]',
          });
        await f.log(u.id, 'range_resource_creation_receipt', [r], ov);
      });
      expect((await f.read())[0].proven.size).toBe(0);
    }
    for (const m of ['tag_proof', 'wrong_host', 'wrong_key', 'incomplete'] as const) {
      const f = await originFixture();
      await runInCloudWorkspace(f.scope, async () => {
        const u = await f.job('update', 'update'),
          stock: any = structuredClone(f.observation);
        if (m === 'tag_proof') stock.diskOwnershipProofs[f.ids.newDisk].method = 'tags';
        if (m === 'wrong_host') stock.diskOwnershipProofs[f.ids.newDisk].instanceId = f.ids.old;
        if (m === 'wrong_key') stock.systemDiskIds = { wrong: f.ids.newDisk };
        if (m === 'incomplete') stock.diskInventoryHostIds = {};
        await f.log(u.id, 'range_resource_creation_receipt', [f.receipt]);
        await f.log(u.id, 'range_resource_inventory', stock);
      });
      expect((await f.read())[0].proven).toEqual(new Set([`ecs:${f.ids.new}`]));
    }

    // Single retry requires single_instance_creation_receipt & never grants network IDs; destroy retry inspects without billing
    const fS = await originFixture('alibaba_cloud', true);
    await runInCloudWorkspace(fS.scope, async () => {
      const r = await fS.job('retry');
      await fS.log(r.id, 'range_resource_inventory', { ...fS.observation, vpcId: 'vpc-shared' });
      expect((await fS.read())[0].proven.size).toBe(0);
      await fS.log(r.id, 'single_instance_creation_receipt', {
        hostIds: { new: fS.ids.new },
        vpcId: 'vpc-shared',
      });
    });
    expect((await fS.read())[0].proven).toEqual(new Set([`ecs:${fS.ids.new}`, `disk:${fS.ids.newDisk}`]));

    const fScan = await originFixture();
    await runInCloudWorkspace(fScan.scope, async () => {
      const r = await fScan.job('retry', 'destroy');
      await fScan.log(r.id, 'range_resource_inventory', fScan.observation);
    });
    const store = createMemoryResourcePatrolRepository(fScan.prisma, {
      managerUserId: 'manager',
      managerUsername: 'manager',
      ...fScan.scope,
      cloudAccountContextId: fScan.context.cloudAccountContextId,
    });
    const acc = {
      provider: fScan.scope.provider,
      accountUid: fScan.scope.accountUid,
      accountUidResolved: true,
      cloudAccountContextId: fScan.context.cloudAccountContextId,
      defaultRegion: fScan.context.regionId,
      defaultZoneId: fScan.context.zoneId,
      accessKeyId: 'f',
      accessKeySecret: 'f',
    };
    const cloud = {
      verifyAccount: jest.fn(),
      inspect: jest.fn(async () => [
        {
          type: 'ecs',
          id: fScan.ids.new,
          parentId: null,
          attachedInstanceId: null,
          systemDisk: false,
          tags: {},
          raw: {},
        },
      ]),
    };
    await new ResourceAlertsService(
      fScan.prisma,
      {
        runInWorkspace: (_id: string, fn: () => Promise<any>) => runInCloudWorkspace(fScan.scope, fn),
        getExecutionAccountContext: async () => acc,
      } as any,
      store,
      cloud as any,
    ).scanCurrent();
    expect([
      store.alerts.length,
      (await runInCloudWorkspace(fScan.scope, () => fScan.prisma.billingLedgerResource.findMany())).length,
    ]).toEqual([0, 0]);
  });

  async function reclaimerFixture(single = false) {
    const provider = 'alibaba_cloud' as const,
      scope = { cloudWorkspaceId: 'fixture-space', provider, accountUid: 'fixture-uid' };
    return runInCloudWorkspace(scope, async () => {
      const { prisma, adminTx } = createPrismaStub(),
        ctx = {
          provider,
          cloudAccountUid: scope.accountUid,
          cloudAccountContextId: 'original-context',
          regionId: 'cn-hangzhou',
          zoneId: 'cn-hangzhou-j',
        };
      const row = await adminTx.createRangeInstance({
        name: 'missing-state',
        status: 'destroyed',
        instanceMode: single ? 'single' : 'range',
        cloudProvider: provider,
        ...(single
          ? {
              singleInstanceBatchId: 'batch-1',
              singleInstanceConfig: {
                executionBackend: 'opentofu',
                hostKey: 'node',
                cloudAccountUid: scope.accountUid,
                cloudAccountContextId: ctx.cloudAccountContextId,
                regionId: ctx.regionId,
                zoneId: ctx.zoneId,
              } as any,
            }
          : {}),
      });
      const sourceRaw = await prisma.provisionJob.create({
        data: { rangeInstanceId: row.id, jobType: 'create', triggeredBy: 'admin' },
      });
      const source = await prisma.provisionJob.update({
        where: { id: sourceRaw.id },
        data: { status: 'failed', startedAt: new Date() },
      });
      const summary: any = {
        mode: 'opentofu' as const,
        executionContext: ctx,
        hostIds: { node: 'i-owned' },
        systemDiskIds: { node: 'd-owned' },
        ...(!single
          ? {
              vpcId: 'vpc-owned',
              subnetIds: { subnet: 'vsw-owned' },
              securityGroupIds: { group: 'sg-owned' },
              networkAclIds: { acl: 'acl-owned' },
              secondaryNetworkInterfaceIds: { aux: 'eni-owned' },
              natGatewayIds: { gateway: 'ngw-owned' },
              eipAllocationIds: { address: 'eip-owned' },
              snatEntryIds: { snat: 'stb-owned:snat-owned' },
              dnatEntryIds: { dnat: 'ftb-owned:fwd-owned' },
            }
          : {}),
      };
      await prisma.provisionJobStepLog.create({
        data: {
          jobId: source.id,
          stepName: 'range_resource_inventory',
          status: 'succeeded',
          message: JSON.stringify({
            version: 1,
            rangeInstanceId: row.id,
            executionContext: ctx,
            resources: summary,
          }),
        },
      });
      const resources = patrolResourceIdentities(summary),
        creationProofs = Object.fromEntries(resources.map((r) => [patrolResourceKey(r), source.id]));
      const jobRaw = await prisma.provisionJob.create({
        data: {
          rangeInstanceId: row.id,
          jobType: 'destroy',
          triggeredBy: 'resource-alert:admin',
          topologySnapshot: {
            resourceAlertPlan: {
              version: 1,
              mode: 'confirmed_inventory',
              cloudWorkspaceId: scope.cloudWorkspaceId,
              alertId: 'fixture-alert',
              provider,
              accountUid: scope.accountUid,
              regionId: ctx.regionId,
              ownerUserId: null,
              executionContext: ctx,
              resources,
              creationProofs,
              planDigest: 'a'.repeat(64),
            },
          } as any,
        },
      });
      const job = await prisma.provisionJob.update({
        where: { id: jobRaw.id },
        data: { status: 'running', startedAt: new Date() },
      });
      const instance: any = await prisma.rangeInstance.update({
        where: { id: row.id },
        data: rangeInstanceUpdateData({ status: 'destroying', lastJobId: job.id, resourceSummary: summary }),
      });
      const state = new Map<string, any>(),
        calls: Array<{ action: string; parameters: any }> = [];
      for (const r of resources)
        state.set(patrolResourceKey(r), {
          ...r,
          tags: { CreatedBy: 'cyber-range-platform' },
          parentId:
            ['vswitch', 'security_group', 'network_acl', 'eni', 'ecs', 'nat_gateway'].includes(r.type) &&
            !single
              ? 'vpc-owned'
              : ['snat_entry', 'dnat_entry'].includes(r.type)
                ? 'ngw-owned'
                : null,
          attachedInstanceId:
            r.type === 'eni' || r.type === 'disk' ? 'i-owned' : r.type === 'eip' ? 'ngw-owned' : null,
          systemDisk: r.type === 'disk',
          raw:
            r.type === 'disk'
              ? { DeleteWithInstance: true }
              : r.type === 'network_acl'
                ? { relatedSubnetIds: [] }
                : ['snat_entry', 'dnat_entry'].includes(r.type)
                  ? {
                      NatGatewaySnatId: 'snat-owned',
                      IpProtocol: 'TCP',
                      PublicIpAddress: '203.0.113.1',
                      PublicPort: 3389,
                      PrivateIpAddress: '10.0.0.10',
                      PrivatePort: 3389,
                    }
                  : {},
        });
      state.set('eni:eni-primary', {
        type: 'eni',
        id: 'eni-primary',
        isPrimary: true,
        attachedInstanceId: 'i-owned',
        parentId: single ? 'vpc-pool' : 'vpc-owned',
        tags: {},
        raw: {},
      });
      const cloud = {
        verifyAccount: jest.fn(async () => undefined),
        inspect: jest.fn(async () => [...state.values()]),
        exact: jest.fn(async (_a: any, ids: any[]) =>
          ids.map((id) => state.get(patrolResourceKey(id))).filter(Boolean),
        ),
        attachedDisks: jest.fn(async (_a: any, id: string) =>
          [...state.values()].filter((r) => r.type === 'disk' && r.attachedInstanceId === id),
        ),
        attachedInterfaces: jest.fn(async (_a: any, id: string) =>
          [...state.values()].filter((r) => r.type === 'eni' && r.attachedInstanceId === id),
        ),
        mutate: jest.fn(async (_a: any, _s: any, action: string, parameters: any) => {
          calls.push({ action, parameters });
          if (['DeleteSnatEntry', 'DeleteForwardEntry'].includes(action)) {
            const t = action.includes('Snat') ? 'snat_entry' : 'dnat_entry';
            for (const [k, v] of state) if (v.type === t) state.delete(k);
            return { requestId: 'rule-receipt' };
          }
          const id =
            parameters.NetworkInterfaceId ??
            parameters['InstanceId.1'] ??
            parameters.AllocationId ??
            parameters.NatGatewayId ??
            parameters.SecurityGroupId ??
            parameters.NetworkAclId ??
            parameters.VSwitchId ??
            parameters.VpcId;
          if (action === 'DetachNetworkInterface' || action === 'UnassociateEipAddress') {
            for (const v of state.values()) if (v.id === id) v.attachedInstanceId = null;
          } else
            for (const [k, v] of state) {
              if (v.id === id || (action === 'DeleteInstances' && v.attachedInstanceId === id))
                state.delete(k);
              if (action === 'DeleteNatGateway' && v.attachedInstanceId === id) v.attachedInstanceId = null;
            }
          return { requestId: 'safe-receipt' };
        }),
      };
      const alerts = createMemoryResourcePatrolRepository(prisma, { ...scope });
      alerts.alerts.push({
        id: 'fixture-alert',
        cloudWorkspaceId: scope.cloudWorkspaceId,
        provider,
        accountUid: scope.accountUid,
        regionId: ctx.regionId,
        type: 'ecs',
        resourceId: 'i-owned',
        rangeInstanceId: instance.id,
        rangeName: instance.name,
        status: 'reclaiming',
        reason: 'f',
        firstSeenAt: new Date(),
        lastSeenAt: new Date(),
        evidenceSummary: { recordedInventory: true, sourceJobIds: [source.id], accountVerified: true },
        remainingResources: resources,
        errorSummary: null,
        jobId: job.id,
        evidence: {},
        updatedAt: new Date(),
      });
      const account = {
        provider,
        accountUid: scope.accountUid,
        cloudAccountContextId: ctx.cloudAccountContextId,
        defaultRegion: ctx.regionId,
        defaultZoneId: ctx.zoneId,
        accountUidResolved: true,
        accessKeyId: 'fixture-ak',
        accessKeySecret: 'fixture-sk',
        imageImportBucket: '',
      };
      const config = {
        getExecutionAccountContext: jest.fn(async () => account),
        runInWorkspace: async (_id: string, work: any) => runInCloudWorkspace(scope, work),
      };
      const service = new ResourceAlertReclaimer(prisma, config as any, cloud as any, alerts);
      jest.spyOn(service as any, 'pause').mockResolvedValue(undefined);
      const claim = jest.fn(async () => {
        if ((await prisma.rangeInstance.findUnique({ where: { id: instance.id } }))?.lastJobId !== job.id)
          throw new Error('lost claim');
      });
      return {
        scope,
        prisma,
        adminTx,
        job: job as any,
        instance,
        source,
        state,
        calls,
        cloud,
        alerts,
        config,
        service,
        claim,
      };
    });
  }

  it('reclaims confirmed inventories in dependency order via worker, handles partial/timer/lost-response, and enforces strict safety boundaries', async () => {
    // Dependency order without Terraform state
    const f1 = await reclaimerFixture();
    await runInCloudWorkspace(f1.scope, () => f1.service.execute(f1.job, f1.instance, f1.claim));
    const names = f1.calls.map((c) => c.action);
    expect([f1.state.size, f1.alerts.alerts[0].status]).toEqual([0, 'resolved']);
    expect(names.indexOf('DetachNetworkInterface')).toBeLessThan(names.indexOf('DeleteInstances'));
    expect(names.indexOf('ReleaseEipAddress')).toBeLessThan(names.indexOf('DeleteNatGateway'));
    expect(names.indexOf('DeleteNatGateway')).toBeLessThan(names.indexOf('DeleteVpc'));

    // Worker dispatches native branch before ordinary Tofu destroy
    const fW = await reclaimerFixture();
    await runInCloudWorkspace(fW.scope, async () => {
      await fW.prisma.provisionJob.update({
        where: { id: fW.job.id },
        data: { status: 'pending', startedAt: null },
      });
      await fW.prisma.rangeInstance.update({
        where: { id: fW.instance.id },
        data: { status: 'pending_destroy' },
      });
    });
    const tofu = {
      mode: 'opentofu',
      destroy: jest.fn(async () => {
        throw new Error('state missing');
      }),
    };
    await new ProvisioningWorkerService(
      fW.prisma,
      tofu as any,
      fW.config as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      fW.service,
    ).process(fW.job.id);
    expect([tofu.destroy.mock.calls.length, fW.state.size]).toEqual([0, 0]);

    // Timer-released ECS continues cleanup; lost delete response reconciles without second delete; missing RequestId checks absence
    const fT = await reclaimerFixture();
    fT.state.delete('ecs:i-owned');
    fT.state.delete('disk:d-owned');
    fT.state.delete('eni:eni-primary');
    fT.state.get('eni:eni-owned').attachedInstanceId = null;
    await runInCloudWorkspace(fT.scope, () => fT.service.execute(fT.job, fT.instance, fT.claim));
    expect([fT.calls.some((c) => c.action === 'DeleteInstances'), fT.state.size]).toEqual([false, 0]);

    const fLost = await reclaimerFixture(true),
      mLost = fLost.cloud.mutate.getMockImplementation()!;
    fLost.cloud.mutate.mockImplementation(async (...a: any[]) => {
      const r = await (mLost as any)(...a);
      if (a[2] === 'DeleteInstances') throw new Error('lost');
      return r;
    });
    await runInCloudWorkspace(fLost.scope, () =>
      fLost.service.execute(fLost.job, fLost.instance, fLost.claim),
    );
    expect([
      fLost.calls.filter((c) => c.action === 'DeleteInstances').length,
      fLost.alerts.alerts[0].status,
    ]).toEqual([1, 'resolved']);

    for (const gone of [true, false]) {
      const fNoId = await reclaimerFixture(true),
        m = fNoId.cloud.mutate.getMockImplementation()!;
      fNoId.cloud.mutate.mockImplementation(async (...a: any[]) => {
        if (gone) await (m as any)(...a);
        else fNoId.calls.push({ action: a[2], parameters: a[3] });
        return {} as any;
      });
      await runInCloudWorkspace(fNoId.scope, async () => {
        if (gone) await fNoId.service.execute(fNoId.job, fNoId.instance, fNoId.claim);
        else
          await expect(fNoId.service.execute(fNoId.job, fNoId.instance, fNoId.claim)).rejects.toThrow(
            'preserved',
          );
      });
      expect(fNoId.alerts.alerts[0].status).toBe(gone ? 'resolved' : 'failed');
    }

    // Partial failure closes only physically absent ledgers
    const fPart = await reclaimerFixture();
    await runInCloudWorkspace(fPart.scope, async () => {
      for (const [type, id] of [
        ['ecs', 'i-owned'],
        ['nat_gateway', 'ngw-owned'],
      ] as const)
        await createBillingLedgerResourceQuery(fPart.prisma, {
          cloudProvider: 'alibaba_cloud',
          cloudAccountUid: fPart.scope.accountUid,
          regionId: 'cn-hangzhou',
          cloudResourceId: id,
          cloudResourceType: type,
          billingScope: 'platform',
          ownerUserId: null,
          rangeInstanceId: fPart.instance.id,
          sourceProvisionJobId: fPart.source.id,
          billingStartAt: new Date(),
        });
      const m = fPart.cloud.mutate.getMockImplementation()!;
      fPart.cloud.mutate.mockImplementation(async (...a: any[]) => {
        if (a[2] === 'DeleteNatGateway') throw new Error('timeout');
        return (m as any)(...a);
      });
      await expect(fPart.service.execute(fPart.job, fPart.instance, fPart.claim)).rejects.toThrow(
        'preserved',
      );
      const ls: any[] = await fPart.prisma.billingLedgerResource.findMany();
      expect([
        ls.find((r) => r.cloudResourceType === 'ecs')?.releasedAt instanceof Date,
        ls.find((r) => r.cloudResourceType === 'nat_gateway')?.releasedAt,
      ]).toEqual([true, null]);
    });

    // Rejections: forged receipt, foreign dependant, active platform ref, unconfirmed data disk, omitted SG, DeleteWithInstance=false/unverified, residual system disk
    for (const guard of [
      'forged',
      'foreign-dep',
      'active-ref',
      'unconfirmed-disk',
      'omitted-sg',
      'disk-keep',
      'disk-unverified',
      'residual-sysdisk',
    ] as const) {
      const f = await reclaimerFixture(
        ['unconfirmed-disk', 'disk-keep', 'disk-unverified', 'residual-sysdisk'].includes(guard),
      );
      if (guard === 'forged')
        (f.job.topologySnapshot as any).resourceAlertPlan.creationProofs['ecs:i-owned'] = 'foreign';
      if (guard === 'foreign-dep')
        f.state.set('ecs:i-foreign', {
          type: 'ecs',
          id: 'i-foreign',
          parentId: 'vpc-owned',
          tags: {},
          raw: {},
        });
      if (guard === 'active-ref')
        await runInCloudWorkspace(f.scope, () =>
          f.adminTx.createRangeInstance({
            name: 'live',
            status: 'running',
            resourceSummary: { mode: 'opentofu', vpcId: 'vpc-owned' },
          }),
        );
      if (guard === 'unconfirmed-disk')
        f.state.set('disk:d-f', {
          type: 'disk',
          id: 'd-f',
          attachedInstanceId: 'i-owned',
          systemDisk: false,
          raw: { DeleteWithInstance: true },
        });
      if (guard === 'omitted-sg')
        (f.job.topologySnapshot as any).resourceAlertPlan.resources = (
          f.job.topologySnapshot as any
        ).resourceAlertPlan.resources.filter((r: any) => r.type !== 'security_group');
      if (guard === 'disk-keep') f.state.get('disk:d-owned').raw = { DeleteWithInstance: false };
      if (guard === 'disk-unverified') f.state.get('disk:d-owned').raw = {};
      if (guard === 'residual-sysdisk') {
        f.state.delete('ecs:i-owned');
        f.state.delete('eni:eni-primary');
        f.state.get('disk:d-owned').attachedInstanceId = null;
      }
      await runInCloudWorkspace(f.scope, () =>
        expect(f.service.execute(f.job, f.instance, f.claim)).rejects.toThrow(),
      );
      expect(f.calls).toHaveLength(0);
    }
  });
});

describe('resource patrol bounded cloud reads & cursor pagination', () => {
  const account = {
    provider: 'alibaba_cloud' as const,
    cloudAccountContextId: 'ctx-a',
    accountUid: '1000001',
    accountUidResolved: true,
    defaultRegion: 'cn-hangzhou',
    defaultZoneId: 'cn-hangzhou-j',
    accessKeyId: 'fixture-ak',
    accessKeySecret: 'fixture-sk',
    imageImportBucket: '',
  };
  const resp = (value: unknown, status = 200, headers?: Headers) =>
    ({ ok: status === 200, status, headers, json: async () => value }) as Response;
  const original = global.fetch;

  beforeEach(() => jest.mocked(sleep).mockReset().mockResolvedValue(undefined));
  afterEach(() => {
    global.fetch = original;
    jest.restoreAllMocks();
  });

  it('verifies identity, backs off throttled reads, respects Retry-After/budget/pacing, never retries writes, and deduplicates VPCs', async () => {
    global.fetch = jest.fn(async () => resp({ AccountId: '1000002', RequestId: 'id' }));
    await expect(new ResourcePatrolCloudClient().verifyAccount(account)).rejects.toThrow('IDENTITY_MISMATCH');

    for (const code of ['raw\nprivate', account.accessKeyId, account.accessKeySecret]) {
      global.fetch = jest.fn(async () => resp({ Code: code, RequestId: 'safe', Message: 'private' }, 400));
      await expect(new ResourcePatrolCloudClient().verifyAccount(account)).rejects.toMatchObject({
        action: 'GetCallerIdentity',
        code: 'UNKNOWN',
        requestId: 'safe',
      });
    }

    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(resp({ Code: 'Throttling.User', RequestId: 'lim' }, 400))
      .mockResolvedValueOnce(resp({ RequestId: 'ok', TotalCount: 0, NetworkAcls: { NetworkAcl: [] } }));
    await expect(
      (new ResourcePatrolCloudClient() as any).list(account, 'network_acl', ['acl-1']),
    ).resolves.toEqual([]);
    const qs = (global.fetch as jest.Mock).mock.calls.map(([u]) => new URL(String(u)).searchParams);
    expect(qs[0].get('SignatureNonce')).not.toBe(qs[1].get('SignatureNonce'));

    // Bounded persistent throttle (6 attempts), Retry-After cooldown, budget cap, missing receipt, never retry mutate
    global.fetch = jest.fn(async () => resp({ Code: 'Throttling.User', RequestId: 'lim' }, 400));
    await expect(
      (new ResourcePatrolCloudClient() as any).list(account, 'network_acl', ['acl-1']),
    ).rejects.toMatchObject({ code: 'Throttling.User' });
    expect(global.fetch).toHaveBeenCalledTimes(6);

    const pacing = { wait: jest.fn(async () => undefined), cooldown: jest.fn(async () => undefined) };
    const pacedClient: any = new ResourcePatrolCloudClient(pacing as unknown as AliyunVpcReadPacingService);
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(
        resp({ Code: 'Throttling.User', RequestId: 'l' }, 400, new Headers({ 'retry-after': '12' })),
      )
      .mockResolvedValueOnce(resp({ RequestId: 'ok', TotalCount: 0, NetworkAcls: { NetworkAcl: [] } }));
    await pacedClient.list(account, 'network_acl', ['acl-1']);
    expect(pacing.cooldown).toHaveBeenCalledWith(account.accountUid, 12000);

    global.fetch = jest.fn(async () =>
      resp({ Code: 'Throttling.User', RequestId: 'l' }, 400, new Headers({ 'retry-after': '180' })),
    );
    await expect(
      (new ResourcePatrolCloudClient() as any).list(account, 'network_acl', ['acl-1']),
    ).rejects.toMatchObject({ attempts: 1 });
    global.fetch = jest.fn(async () => resp({ Code: 'Throttling.User', RequestId: 'w' }, 400));
    await expect(
      new ResourcePatrolCloudClient().mutate(account, 'vpc', 'DeleteNetworkAcl', { NetworkAclId: 'acl-1' }),
    ).rejects.toMatchObject({ code: 'Throttling.User' });
    expect(global.fetch).toHaveBeenCalledTimes(1);

    // Consecutive ACL pacing + shared VPC budget
    global.fetch = jest.fn(async () =>
      resp({ RequestId: 'ok', TotalCount: 0, NetworkAcls: { NetworkAcl: [] } }),
    );
    await (new ResourcePatrolCloudClient() as any).list(account, 'network_acl', ['acl-1', 'acl-2']);
    expect(jest.mocked(sleep).mock.calls.some(([ms]) => Number(ms) > 1000 && Number(ms) <= 3000)).toBe(true);

    // Mutate RequestId validation & exact VPC/ENI absence
    for (const id of [undefined, null, 123, '', 'bad\nval', account.accessKeyId]) {
      global.fetch = jest.fn(async () => resp({ RequestId: id }));
      await expect(
        new ResourcePatrolCloudClient().mutate(account, 'ecs', 'DeleteInstances', {}),
      ).rejects.toThrow();
    }
    global.fetch = jest.fn(async () => resp({ Code: 'InvalidVpcID.NotFound', RequestId: 'nf' }, 404));
    await expect((new ResourcePatrolCloudClient() as any).list(account, 'vpc', ['vpc-1'])).resolves.toEqual(
      [],
    );
    global.fetch = jest.fn(async () => resp({ Code: 'Forbidden', RequestId: 'f' }, 403));
    await expect((new ResourcePatrolCloudClient() as any).list(account, 'vpc', ['vpc-1'])).rejects.toThrow();

    // Shared VPC deduplication & inconsistent parent check
    const cDedup: any = new ResourcePatrolCloudClient();
    const vpc = {
      type: 'vpc',
      id: 'vpc-s',
      tags: {},
      parentId: null,
      attachedInstanceId: null,
      systemDisk: false,
      raw: {},
    };
    const listSpy = jest
      .spyOn(cDedup, 'list')
      .mockImplementation(async (_a: any, t: any, ids: any) => (t === 'vpc' && ids?.length ? [vpc] : []));
    const aliSpy = jest
      .spyOn(cDedup, 'aliList')
      .mockImplementation(async (_a: any, t: any, p: any) =>
        t === 'network_acl' && p.VpcId
          ? [{ ...vpc, type: 'network_acl', id: 'acl-p', parentId: 'vpc-s' }]
          : [],
      );
    await cDedup.inspect(account, [
      { type: 'vpc', id: 'vpc-s' },
      { type: 'vpc', id: 'vpc-s' },
      { type: 'network_acl', id: 'acl-p' },
      { type: 'network_acl', id: 'acl-m' },
    ]);
    expect([
      aliSpy.mock.calls.filter((a: any) => a[1] === 'network_acl').length,
      listSpy.mock.calls.filter((a: any) => a[1] === 'network_acl').map((a: any) => a[2]),
    ]).toEqual([1, [['acl-m']]]);

    const cInc = new ResourcePatrolCloudClient();
    jest
      .spyOn(cInc as any, 'list')
      .mockImplementation(async (...args: unknown[]) => (args[1] === 'vpc' && !args[2] ? [vpc] : []));
    await expect(cInc.inspect(account, [{ type: 'vpc', id: 'vpc-s' }])).rejects.toThrow(
      'INCONSISTENT_PARENT_RESOURCE_LOOKUP',
    );
  });

  it('validates ECS/disk/SG/ACL/ENI cursor pagination, duplicate tags, TotalCount guards, and released-VPC child checks', async () => {
    for (const payload of [
      { TotalCount: 2, RequestId: 'p', Instances: { Instance: null } },
      { TotalCount: 0, RequestId: 'p', NextToken: 'n', Instances: { Instance: [] } },
      { TotalCount: 1, RequestId: 'p', Instances: { Instance: [{ InstanceId: 'i-other' }] } },
    ]) {
      global.fetch = jest.fn(async () => resp(payload));
      await expect((new ResourcePatrolCloudClient() as any).list(account, 'ecs', ['i-1'])).rejects.toThrow();
    }
    global.fetch = jest.fn(async () =>
      resp({
        RequestId: 'safe-page',
        TotalCount: 1,
        NextToken: 'private-cursor',
        Instances: { Instance: [] },
        Message: 'private vendor text',
      }),
    );
    const incompletePaginationErr = await (new ResourcePatrolCloudClient() as any)
      .aliList(account, 'ecs', {})
      .catch((error: unknown) => error);
    expect(incompletePaginationErr).toMatchObject({
      action: 'DescribeInstances',
      status: 200,
      code: 'INCOMPLETE_RESOURCE_PAGINATION',
      requestId: 'safe-page',
      pagination: { page: 1, totalCount: 1, rowCount: 0, hasNextToken: true },
    });
    expect(JSON.stringify(incompletePaginationErr)).not.toMatch(/private-cursor|private vendor text/);
    expect(String((incompletePaginationErr as Error).message)).not.toMatch(
      /private-cursor|private vendor text/,
    );
    global.fetch = jest.fn(async () =>
      resp({
        TotalCount: 1,
        RequestId: 'p',
        Instances: {
          Instance: [
            {
              InstanceId: 'i-1',
              Tags: {
                Tag: [
                  { TagKey: 'CreatedBy', TagValue: 'a' },
                  { TagKey: 'CreatedBy', TagValue: 'b' },
                ],
              },
            },
          ],
        },
      }),
    );
    await expect((new ResourcePatrolCloudClient() as any).list(account, 'ecs', ['i-1'])).rejects.toThrow(
      'TAG',
    );

    // ECS/Disk/SG cursor pagination & fail-closed invalid cursor modes
    for (const [type, container, setKey, idKey] of [
      ['ecs', 'Instances', 'Instance', 'InstanceId'],
      ['disk', 'Disks', 'Disk', 'DiskId'],
    ] as const) {
      global.fetch = jest.fn(async (u: any) => {
        const second = new URL(String(u)).searchParams.has('NextToken');
        return resp({
          RequestId: 'c',
          TotalCount: second ? 0 : 96,
          NextToken: second ? '' : 'n2',
          [container]: {
            [setKey]: Array.from({ length: second ? 46 : 50 }, (_, i) => ({
              [idKey]: `${type}-${second ? i + 50 : i}`,
              Type: 'system',
            })),
          },
        });
      });
      expect(await (new ResourcePatrolCloudClient() as any).aliList(account, type, {})).toHaveLength(96);
    }
    for (const mode of [
      'repeated-id',
      'repeated-token',
      'empty-middle',
      'bad-token',
      'missing-set',
      'missing-request-id',
      'bound',
    ] as const) {
      let page = 0;
      global.fetch = jest.fn(async () => {
        page++;
        return resp({
          RequestId: mode === 'missing-request-id' ? undefined : 'c',
          TotalCount: 0,
          NextToken: mode === 'bad-token' ? 123 : mode === 'repeated-token' ? 'same' : `n-${page}`,
          Instances:
            mode === 'missing-set'
              ? {}
              : {
                  Instance:
                    mode === 'empty-middle'
                      ? []
                      : [{ InstanceId: mode === 'repeated-id' ? 'i-s' : `i-${page}` }],
                },
        });
      });
      await expect((new ResourcePatrolCloudClient() as any).aliList(account, 'ecs', {})).rejects.toThrow();
      expect(global.fetch).toHaveBeenCalledTimes(
        mode === 'bound' ? 100 : ['repeated-id', 'repeated-token'].includes(mode) ? 2 : 1,
      );
    }

    // ACL decimal-string count & unsafe counts
    global.fetch = jest.fn(async (u: any) => {
      const p = new URL(String(u)).searchParams.get('PageNumber');
      return resp({
        RequestId: 'a',
        TotalCount: p === '1' ? '2' : 2,
        NetworkAcls: { NetworkAcl: [{ NetworkAclId: `acl-${p}` }] },
      });
    });
    expect(await (new ResourcePatrolCloudClient() as any).aliList(account, 'network_acl', {})).toHaveLength(
      2,
    );
    for (const bad of ['', ' ', '1.0', '+1', '1e0', '9007199254740992', '-1']) {
      global.fetch = jest.fn(async () =>
        resp({ RequestId: 'a', TotalCount: bad, NetworkAcls: { NetworkAcl: [] } }),
      );
      await expect(
        (new ResourcePatrolCloudClient() as any).aliList(account, 'network_acl', {}),
      ).rejects.toThrow('PAGINATION');
    }

    // ENI indexed exact query, absence code, token pagination, meaningless TotalCount, malformed pages & bound
    global.fetch = jest.fn(async (u: any) => {
      const p = new URL(String(u)).searchParams;
      expect([p.get('NetworkInterfaceId.1'), p.get('MaxResults'), p.has('PageNumber')]).toEqual([
        'eni-1',
        '100',
        false,
      ]);
      return resp({
        RequestId: 'e',
        TotalCount: '0',
        NextToken: '',
        NetworkInterfaceSets: { NetworkInterfaceSet: [{ NetworkInterfaceId: 'eni-1' }] },
      });
    });
    await expect((new ResourcePatrolCloudClient() as any).list(account, 'eni', ['eni-1'])).resolves.toEqual([
      expect.objectContaining({ type: 'eni', id: 'eni-1' }),
    ]);
    global.fetch = jest.fn(async () => resp({ RequestId: 'e', Code: 'InvalidEniId.NotFound' }, 404));
    await expect((new ResourcePatrolCloudClient() as any).list(account, 'eni', ['eni-1'])).resolves.toEqual(
      [],
    );
    for (const bad of [
      {},
      { NetworkInterfaceSets: { NetworkInterfaceSet: [] }, NextToken: 'n' },
      {
        NetworkInterfaceSets: {
          NetworkInterfaceSet: [{ NetworkInterfaceId: 'e1' }, { NetworkInterfaceId: 'e1' }],
        },
      },
      { NetworkInterfaceSets: { NetworkInterfaceSet: [{ NetworkInterfaceId: ' ' }] } },
    ]) {
      global.fetch = jest.fn(async () => resp({ RequestId: 'e', TotalCount: 0, ...bad }));
      await expect(
        (new ResourcePatrolCloudClient() as any).aliList(account, 'eni', {}),
      ).rejects.toMatchObject({ action: 'DescribeNetworkInterfaces' });
    }
    let ePage = 0;
    global.fetch = jest.fn(async () =>
      resp({
        RequestId: 'e',
        TotalCount: 0,
        NextToken: `n-${++ePage}`,
        NetworkInterfaceSets: { NetworkInterfaceSet: [{ NetworkInterfaceId: `eni-${ePage}` }] },
      }),
    );
    await expect((new ResourcePatrolCloudClient() as any).aliList(account, 'eni', {})).rejects.toThrow(
      'ENI_PAGINATION_LIMIT',
    );

    // Released VPC still checks recorded child exact ID
    const emptySets: Record<string, any> = {
      DescribeInstances: { Instances: { Instance: [] } },
      DescribeDisks: { Disks: { Disk: [] } },
      DescribeEipAddresses: { EipAddresses: { EipAddress: [] } },
      DescribeNatGateways: { NatGateways: { NatGateway: [] } },
      DescribeNetworkInterfaces: { NetworkInterfaceSets: { NetworkInterfaceSet: [] }, NextToken: '' },
      DescribeVpcs: { Vpcs: { Vpc: [] } },
      DescribeVSwitches: { VSwitches: { VSwitch: [] } },
      DescribeSecurityGroups: { SecurityGroups: { SecurityGroup: [] } },
    };
    global.fetch = jest.fn(async (u: any) => {
      const q = new URL(String(u)).searchParams,
        a = q.get('Action')!;
      expect(q.has('VpcId') && a !== 'DescribeVpcs').toBe(false);
      return a === 'DescribeVSwitches' && q.get('VSwitchId') === 'vsw-rem'
        ? resp({
            RequestId: 'c',
            TotalCount: 1,
            VSwitches: { VSwitch: [{ VSwitchId: 'vsw-rem', VpcId: 'vpc-rel' }] },
          })
        : resp({ RequestId: 'b', TotalCount: 0, ...emptySets[a] });
    });
    expect(
      await new ResourcePatrolCloudClient().inspect(account, [
        { type: 'vpc', id: 'vpc-rel' },
        { type: 'vswitch', id: 'vsw-rem' },
      ]),
    ).toEqual([expect.objectContaining({ type: 'vswitch', id: 'vsw-rem' })]);
  });
});

describe('current-account residual patrol alerts', () => {
  const scope = { cloudWorkspaceId: 'space-a', provider: 'alibaba_cloud' as const, accountUid: 'uid-a' };
  const manager = { id: 'admin', username: 'admin', role: 'admin' as const, isPlatformManager: true };
  const context = {
    provider: 'alibaba_cloud',
    cloudAccountUid: 'uid-a',
    cloudAccountContextId: 'ctx-a',
    regionId: 'cn-hangzhou',
    zoneId: 'cn-hangzhou-j',
  };
  const cloudRow = (type: string, id: string, parentId: string | null = null) => ({
    type,
    id,
    parentId,
    tags: { CreatedBy: 'cyber-range-platform' },
    systemDisk: type === 'disk',
    attachedInstanceId: null,
    raw: {},
  });

  async function alertFixture() {
    const { prisma, adminTx } = createPrismaStub();
    const store = createMemoryResourcePatrolRepository(prisma, {
      managerUserId: 'admin',
      managerUsername: 'admin',
      ...scope,
      cloudAccountContextId: 'ctx-a',
    });
    const account = {
      provider: 'alibaba_cloud' as const,
      cloudAccountContextId: 'ctx-a',
      accountUid: 'uid-a',
      accountUidResolved: true,
      defaultRegion: 'cn-hangzhou',
      defaultZoneId: 'cn-hangzhou-j',
      accessKeyId: 'f',
      accessKeySecret: 'f',
      imageImportBucket: '',
    };
    const config = {
      runInWorkspace: async (id: string, work: () => Promise<any>) =>
        runInCloudWorkspace({ ...scope, cloudWorkspaceId: id }, work),
      getExecutionAccountContext: jest.fn(async () => account),
    };
    const cloud = {
      verifyAccount: jest.fn(async () => undefined),
      inspect: jest.fn(async (): Promise<any[]> => []),
      exact: jest.fn(async (): Promise<any[]> => []),
    };
    const service = new ResourceAlertsService(
      prisma,
      config as any,
      store,
      cloud as unknown as ResourcePatrolCloudClient,
    );
    const instance = await runInCloudWorkspace(scope, async () => {
      const row = await adminTx.createRangeInstance({
        name: 'historical',
        status: 'destroyed',
        instanceMode: 'range',
        cloudProvider: 'alibaba_cloud',
      });
      const source = await prisma.provisionJob.create({
        data: {
          rangeInstanceId: row.id,
          jobType: 'create',
          triggeredBy: 'admin',
          status: 'failed',
          startedAt: new Date('2026-10-13T00:00:00Z'),
        },
      });
      await prisma.provisionJobStepLog.create({
        data: {
          jobId: source.id,
          stepName: 'range_resource_inventory',
          status: 'succeeded',
          message: JSON.stringify({
            version: 1,
            rangeInstanceId: row.id,
            executionContext: context,
            resources: {
              mode: 'opentofu',
              executionContext: context,
              hostIds: { node: 'i-real' },
              systemDiskIds: { node: 'd-real' },
              vpcId: 'vpc-real',
              natGatewayIds: { main: 'ngw-real' },
            },
          }),
        },
      });
      return prisma.rangeInstance.update({
        where: { id: row.id },
        data: rangeInstanceUpdateData({ lastJobId: source.id, resourceSummary: null }),
      });
    });
    return { prisma, adminTx, store, cloud, service, instance };
  }

  it('enforces manager RBAC, tracks tagless residuals, retains alerts on API errors, resolves on absence, and enforces lease/reclaim/proof guards', async () => {
    const f = await alertFixture();
    expect(await f.service.setPatrolManager(manager, {})).toMatchObject({ managerUserId: manager.id });
    for (const call of [
      () => f.service.setPatrolManager({ ...manager, isPlatformManager: false }, {}),
      () => f.service.setPatrolManager(manager, { managerUserId: '' }),
      () => f.service.getPatrol({ ...manager, isPlatformManager: false }),
    ])
      await expect(call()).rejects.toThrow();

    f.cloud.inspect.mockResolvedValue([
      { ...cloudRow('ecs', 'i-real'), tags: {} },
      cloudRow('eip', 'eip-forged'),
      cloudRow('vpc', 'vpc-ext'),
    ] as never[]);
    await f.service.scanCurrent();
    await f.service.scanCurrent();
    expect([f.store.alerts.length, f.store.alerts[0].resourceId, f.store.alerts[0].status]).toEqual([
      1,
      'i-real',
      'pending',
    ]);
    await runInCloudWorkspace({ ...scope, cloudWorkspaceId: 'space-b', accountUid: 'uid-b' }, async () =>
      expect(f.service.preview(manager, f.store.alerts[0].id)).rejects.toThrow(),
    );

    const log = jest.fn();
    (f.service as any).logger.error = log;
    f.cloud.inspect.mockRejectedValue(
      new CloudPatrolReadError('DescribeVSwitches', 403, 'Forbidden.RAM', 'safe-req'),
    );
    await f.service.scanCurrent();
    expect(f.store.settingsValue.lastScanError).toMatch(
      /DescribeVSwitches.*HTTP 403，Forbidden\.RAM.*safe-req/,
    );
    f.cloud.inspect.mockRejectedValue(
      new CloudPatrolReadError('DescribeNetworkAcls', 400, 'Throttling.User', 'lim', undefined, 6),
    );
    await f.service.scanCurrent();
    expect(f.store.settingsValue.lastScanError).toMatch(/查询触发限流.*已尝试 6 次/);
    log.mockClear();
    f.cloud.inspect.mockRejectedValue(new Error('INCOMPLETE_ENI_PAGINATION'));
    await f.service.scanCurrent();
    expect(f.store.settingsValue.lastScanError).toContain('INCOMPLETE_ENI_PAGINATION');
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
      event: 'resource_patrol_failed',
      stage: 'cloud_inventory',
      region: 'cn-hangzhou',
    });
    f.cloud.inspect.mockRejectedValue(new TypeError('private signed URL and credentials'));
    await f.service.scanCurrent();
    expect(log.mock.calls[1][0]).toContain('TypeError');
    expect(log.mock.calls[1][0]).not.toMatch(/signed|credentials|private/);
    expect(f.store.settingsValue.lastScanError).not.toMatch(/signed|credentials|private/);
    expect(f.store.alerts[0].status).toBe('pending');

    const readCompletedAt = new Date();
    f.cloud.inspect.mockResolvedValue([]);
    await f.service.scanCurrent(new Date('2025-01-01T00:00:00Z'));
    expect(f.store.alerts[0].status).toBe('resolved');
    await runInCloudWorkspace(scope, async () =>
      expect(
        ((await f.prisma.billingLedgerResource.findMany())[0] as any).releasedAt!.getTime(),
      ).toBeGreaterThanOrEqual(readCompletedAt.getTime()),
    );

    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    f.cloud.inspect.mockImplementation(async () => {
      await gate;
      return [];
    });
    const first = f.service.scanCurrent();
    await new Promise((r) => setImmediate(r));
    await expect(f.service.scanCurrent()).resolves.toMatchObject({ skipped: true });
    release();
    await first;

    const fp = await alertFixture();
    await runInCloudWorkspace(scope, () =>
      upsertSingleInstanceNetworkProfileQuery(fp.prisma, {
        provider: 'alibaba_cloud',
        cloudAccountUid: 'uid-a',
        regionId: 'cn-hangzhou',
        zoneId: 'cn-hangzhou-j',
        vpcId: 'vpc-pool',
        vpcCidr: '10.42.0.0/16',
        vswitchIds: ['vsw-pool'],
        vswitchCidrs: ['10.42.0.0/24'],
        securityGroupId: 'sg-pool',
        securityGroupName: 'pool',
      }),
    );
    fp.cloud.inspect.mockResolvedValue([
      cloudRow('vpc', 'vpc-pool'),
      cloudRow('vswitch', 'vsw-pool', 'vpc-pool'),
    ] as never[]);
    await fp.service.scanCurrent();
    expect(fp.store.alerts).toHaveLength(0);

    // Preview/reclaim digest & idempotency + active/foreign/reattached guards + workspace switch abort
    const fr = await alertFixture();
    fr.cloud.inspect.mockResolvedValue([
      cloudRow('ecs', 'i-real'),
      cloudRow('nat_gateway', 'ngw-real', 'vpc-real'),
    ] as never[]);
    await fr.service.scanCurrent();
    await runInCloudWorkspace(scope, async () => {
      const alert = fr.store.alerts[0],
        plan = await fr.service.preview(manager, alert.id);
      expect(plan).toMatchObject({
        reclaimable: true,
        resources: [
          { type: 'ecs', id: 'i-real' },
          { type: 'nat_gateway', id: 'ngw-real' },
        ],
      });
      fr.cloud.inspect.mockResolvedValue([cloudRow('ecs', 'i-real')] as never[]);
      await expect(
        fr.service.reclaim(manager, alert.id, { planDigest: plan.planDigest, idempotencyKey: 'k1' }),
      ).rejects.toThrow('清单已变化');
      fr.cloud.inspect.mockResolvedValue([
        cloudRow('ecs', 'i-real'),
        cloudRow('nat_gateway', 'ngw-real', 'vpc-real'),
      ] as never[]);
      const one = await fr.service.reclaim(manager, alert.id, {
        planDigest: plan.planDigest,
        idempotencyKey: 'k1',
      });
      const two = await fr.service.reclaim(manager, alert.id, {
        planDigest: plan.planDigest,
        idempotencyKey: 'k2',
      });
      expect(one.jobId).toBe(two.jobId);
      await fr.prisma.provisionJob.update({ where: { id: one.jobId }, data: { status: 'failed' } });
      await fr.prisma.rangeInstance.update({
        where: { id: fr.instance.id },
        data: { status: 'destroy_failed' },
      });
    });
    await fr.service.scanCurrent();
    expect(fr.store.alerts[0].status).toBe('failed');
    fr.cloud.inspect.mockResolvedValue([]);
    await fr.service.scanCurrent();
    expect(fr.store.alerts[0].status).toBe('resolved');

    const fb = await alertFixture();
    fb.cloud.inspect.mockResolvedValue([cloudRow('ecs', 'i-real')] as never[]);
    await fb.service.scanCurrent();
    await runInCloudWorkspace(scope, async () => {
      await fb.prisma.rangeInstance.update({ where: { id: fb.instance.id }, data: { status: 'running' } });
      expect((await fb.service.preview(manager, fb.store.alerts[0].id)).reclaimable).toBe(false);
      await fb.prisma.rangeInstance.update({ where: { id: fb.instance.id }, data: { status: 'destroyed' } });
      fb.cloud.inspect.mockResolvedValue([
        cloudRow('ecs', 'i-real'),
        cloudRow('ecs', 'i-foreign', 'vpc-real'),
      ] as never[]);
      expect((await fb.service.preview(manager, fb.store.alerts[0].id)).reason).toContain('关联资源');
      await fb.prisma.provisionJobStepLog.create({
        data: {
          jobId: fb.instance.lastJobId!,
          stepName: 'range_resource_inventory',
          status: 'succeeded',
          message: JSON.stringify({
            version: 1,
            rangeInstanceId: fb.instance.id,
            executionContext: context,
            resources: { secondaryNetworkInterfaceIds: { aux: 'eni-orig' } },
          }),
        },
      });
    });
    fb.cloud.inspect.mockResolvedValue([
      { ...cloudRow('eni', 'eni-orig', 'vpc-real'), attachedInstanceId: 'i-ext' },
    ] as never[]);
    await fb.service.scanCurrent();
    await runInCloudWorkspace(scope, async () =>
      expect(
        (await fb.service.preview(manager, fb.store.alerts.find((a) => a.resourceId === 'eni-orig')!.id))
          .reason,
      ).toContain('其他云主机'),
    );

    const fSw = await alertFixture();
    const obs = fSw.store.observe.bind(fSw.store);
    jest.spyOn(fSw.store, 'observe').mockImplementation(async (inp) => {
      await obs(inp);
      fSw.store.targetValue.cloudWorkspaceId = 'space-b';
    });
    fSw.cloud.inspect.mockResolvedValue([cloudRow('ecs', 'i-real')] as never[]);
    await fSw.service.scanCurrent();
    expect(fSw.store.settingsValue.lastScanError).toBeTruthy();
    await runInCloudWorkspace(scope, () =>
      expect(fSw.prisma.billingLedgerResource.findMany()).resolves.toEqual([]),
    );

    // Reopen wrongly released ledgers, hide legacy/unproven/ambiguous alerts & fail list on proof read error
    const fRe = await alertFixture();
    await runInCloudWorkspace(scope, async () => {
      const row = await createBillingLedgerResourceQuery(fRe.prisma, {
        cloudProvider: 'alibaba_cloud',
        cloudAccountUid: 'uid-a',
        regionId: 'cn-hangzhou',
        cloudResourceId: 'i-real',
        cloudResourceType: 'ecs',
        billingScope: 'platform',
        ownerUserId: null,
        rangeInstanceId: fRe.instance.id,
        singleInstanceBatchId: null,
        sourceProvisionJobId: fRe.instance.lastJobId,
        billingStartAt: new Date('2026-10-13T00:00:00Z'),
      });
      await updateBillingLedgerResourceQuery(fRe.prisma, row.id, {
        releasedAt: new Date('2026-10-13T00:05:00Z'),
      });
    });
    fRe.cloud.inspect.mockResolvedValue([cloudRow('ecs', 'i-real'), cloudRow('eip', 'eip-ext')] as never[]);
    await fRe.service.scanCurrent();
    await runInCloudWorkspace(scope, async () => {
      const ls = await fRe.prisma.billingLedgerResource.findMany();
      expect([ls.length, ls[0].cloudResourceId, ls[0].releasedAt]).toEqual([1, 'i-real', null]);
      expect(
        (await fRe.prisma.provisionJobStepLog.findMany({ where: { jobId: fRe.instance.lastJobId! } })).find(
          (l: any) => l.stepName === 'resource_patrol_billing_continues',
        )?.message,
      ).toContain('previousReleasedAt');
      fRe.store.alerts[0].remainingResources = [
        { type: 'ecs', id: 'i-real' },
        { type: 'eip', id: 'eip-ext' },
      ];
      expect(await fRe.service.list(manager, { status: 'pending' })).toMatchObject([
        { resourceId: 'i-real', remainingResources: [{ type: 'ecs', id: 'i-real' }] },
      ]);
      jest.spyOn(fRe.prisma.provisionJob, 'findMany').mockRejectedValueOnce(new Error('proof read failed'));
      await expect(fRe.service.list(manager)).rejects.toThrow('proof read failed');
    });

    const fLeg = await alertFixture();
    await runInCloudWorkspace(scope, () =>
      fLeg.store.observe({
        provider: 'alibaba_cloud',
        accountUid: 'uid-a',
        regionId: 'cn-hangzhou',
        resource: { type: 'eip', id: 'eip-unp' },
        rangeInstanceId: null,
        status: 'unverified',
        reason: 'legacy',
        now: new Date(),
        evidence: {
          recordedInventory: true,
          sourceJobIds: [fLeg.instance.lastJobId!],
          accountVerified: true,
        },
      }),
    );
    for (const status of ['pending', 'unverified', 'reclaiming', 'failed', 'resolved'] as const) {
      fLeg.store.alerts[0].status = status;
      await runInCloudWorkspace(scope, async () => {
        expect(await fLeg.service.list(manager, { status })).toEqual([]);
        expect((await fLeg.service.preview(manager, fLeg.store.alerts[0].id)).reclaimable).toBe(false);
      });
    }
    for (const ov of [
      { accountUid: 'foreign' },
      { regionId: 'cn-beijing' },
      { rangeInstanceId: 'foreign' },
      { resourceId: 'i-foreign' },
    ]) {
      const fm = await alertFixture();
      fm.cloud.inspect.mockResolvedValue([cloudRow('ecs', 'i-real')] as never[]);
      await fm.service.scanCurrent();
      Object.assign(fm.store.alerts[0], ov);
      await runInCloudWorkspace(scope, () => expect(fm.service.list(manager)).resolves.toEqual([]));
    }
    for (const sit of ['missing-source', 'ambiguous-owner'] as const) {
      const fs = await alertFixture();
      fs.cloud.inspect.mockResolvedValue([cloudRow('ecs', 'i-real')] as never[]);
      await fs.service.scanCurrent();
      await runInCloudWorkspace(scope, async () => {
        if (sit === 'missing-source')
          jest.spyOn(fs.prisma.provisionJobStepLog, 'findMany').mockResolvedValue([]);
        else {
          const s2 = await fs.adminTx.createRangeInstance({
            name: 'dup',
            status: 'destroyed',
            instanceMode: 'range',
            cloudProvider: 'alibaba_cloud',
          });
          const j2 = await fs.prisma.provisionJob.create({
            data: {
              rangeInstanceId: s2.id,
              jobType: 'create',
              triggeredBy: 'admin',
              status: 'failed',
              startedAt: new Date(),
            },
          });
          await fs.prisma.provisionJobStepLog.create({
            data: {
              jobId: j2.id,
              stepName: 'range_resource_inventory',
              status: 'succeeded',
              message: JSON.stringify({
                version: 1,
                rangeInstanceId: s2.id,
                executionContext: context,
                resources: { mode: 'opentofu', hostIds: { node: 'i-real' } },
              }),
            },
          });
        }
        expect(await fs.service.list(manager)).toEqual([]);
      });
    }
  });
});
