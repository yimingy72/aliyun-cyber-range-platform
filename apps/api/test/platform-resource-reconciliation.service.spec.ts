import { BadRequestException } from '@nestjs/common';
import type { ProvisionJobRecord, RangeInstanceRecord } from '../src/admin/admin-record.types';
import { BillingSyncService } from '../src/admin/billing-sync.service';
import { ImageImportsService } from '../src/admin/image-imports.service';
import { clearOpenStackTokenCache } from '../src/admin/openstack-client';
import { buildOpenStackAccountUid } from '../src/admin/openstack-types';
import { PackedImagesService } from '../src/admin/packed-images.service';
import {
  listExecutionCloudWorkspaces,
  runInExecutionCloudWorkspace,
} from '../src/auth/background-cloud-workspace';
import {
  getCurrentCloudWorkspaceId,
  getCurrentCloudWorkspaceScope,
  runInCloudWorkspace,
  runInSystemCloudWorkspaceScope,
} from '../src/auth/cloud-workspace-scope';
import * as adminQueries from '../src/database/admin-queries';
import { rangeInstanceUpdateData } from '../src/database/admin-transactions.service';
import {
  AliyunEcsResourceClient,
  type AliyunEcsInstanceResource,
  PlatformResourceReconciliationService,
} from '../src/provisioning/platform-resource-reconciliation.service';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import { createPrismaStub } from './support/prisma-stub';

const mkClient = (instances: AliyunEcsInstanceResource[], creds: Record<string, unknown> = {}) => ({
  getDefaultCredentials: jest.fn(async () => ({
    accessKeyId: 'test-ak',
    accessKeySecret: 'test-sk',
    regionId: 'cn-hangzhou',
    ...creds,
  })),
  listPlatformManagedInstances: jest.fn(async () => instances),
  verifyRecordedDisks: jest.fn(async () => true),
  tagResources: jest.fn(async () => undefined),
});

describe('PlatformResourceReconciliationService (Aliyun & OpenStack)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('skips active ranges, records unbound legacy resources & missing-record orphans as drift without tagging or billing', async () => {
    const s1 = createPrismaStub();
    const active = await s1.adminTx.createRangeInstance({
      name: 'recoverable',
      status: 'creating',
      instanceMode: 'range',
    });
    const c1 = mkClient([
      {
        instanceId: 'i-rec',
        diskIds: ['d-rec'],
        tags: {
          CreatedBy: 'cyber-range-platform',
          PlatformManaged: 'true',
          RangeInstanceId: active.id,
          PlatformHostKey: 'entry',
        },
      },
    ]);
    await expect(
      new PlatformResourceReconciliationService(s1.prisma, c1 as any, s1.adminTx).reconcile(
        new Date('2026-07-28T00:00:00Z'),
      ),
    ).resolves.toEqual({ recovered: 0, drifts: 0, skipped: false });
    expect(await s1.prisma.rangeInstance.findUnique({ where: { id: active.id } })).toMatchObject({
      status: 'creating',
      resourceSummary: null,
    });
    expect(c1.tagResources).not.toHaveBeenCalled();

    const s2 = createPrismaStub();
    const legacy = await s2.adminTx.createRangeInstance({
      name: 'legacy',
      instanceMode: 'range',
      status: 'destroy_failed',
      ownerUserId: 'alice',
      errorSummary: 'cleanup denied',
    });
    const j2 = await s2.prisma.provisionJob.create({
      data: { rangeInstanceId: legacy.id, jobType: 'destroy', triggeredBy: 'alice', status: 'failed' },
    });
    await s2.prisma.rangeInstance.update({ where: { id: legacy.id }, data: { lastJobId: j2.id } });
    const c2 = mkClient(
      [
        {
          instanceId: 'i-unk',
          diskIds: ['d-unk'],
          tags: {
            CreatedBy: 'cyber-range-platform',
            PlatformManaged: 'true',
            RangeInstanceId: legacy.id,
            PlatformHostKey: 'entry',
            PlatformUserId: 'alice',
          },
        },
      ],
      { accountUid: 'uid-other', cloudAccountContextId: 'ctx-other', accountUidResolved: true },
    );
    expect(
      await new PlatformResourceReconciliationService(s2.prisma, c2 as any, s2.adminTx).reconcile(),
    ).toEqual({ recovered: 0, drifts: 1, skipped: false });
    expect(await s2.prisma.billingLedgerResource.findMany()).toEqual([]);
    expect(c2.tagResources).not.toHaveBeenCalled();

    const s3 = createPrismaStub();
    const drift = jest.spyOn(adminQueries, 'upsertCloudResourceDriftQuery');
    const c3 = mkClient([
      {
        instanceId: 'i-orphan',
        diskIds: ['d-orphan'],
        tags: {
          CreatedBy: 'cyber-range-platform',
          PlatformManaged: 'true',
          RangeInstanceId: 'missing-range',
          PlatformHostKey: 'entry',
        },
      },
    ]);
    await expect(
      new PlatformResourceReconciliationService(s3.prisma, c3 as any, s3.adminTx).reconcile(
        new Date('2026-07-28T00:00:00Z'),
      ),
    ).resolves.toEqual({ recovered: 0, drifts: 1, skipped: false });
    expect(drift).toHaveBeenCalledWith(
      s3.prisma,
      expect.objectContaining({
        regionId: 'cn-hangzhou',
        cloudResourceType: 'ecs',
        cloudResourceId: 'i-orphan',
        rangeInstanceId: 'missing-range',
        severity: 'critical',
      }),
    );
  });

  async function tofuFixture(count = 1) {
    const { prisma, adminTx } = createPrismaStub();
    const credentials = {
      accessKeyId: 'fixture-ak',
      accessKeySecret: 'fixture-sk',
      regionId: 'cn-hangzhou',
      accountUid: 'account-a',
      cloudAccountContextId: 'context-a',
      accountUidResolved: true,
    };
    const instances: RangeInstanceRecord[] = [];
    const jobs: ProvisionJobRecord[] = [];
    const cloud: AliyunEcsInstanceResource[] = [];
    for (let i = 0; i < count; i++) {
      const inst = await adminTx.createRangeInstance({
        name: `tofu-${i}`,
        instanceMode: 'single',
        status: 'running',
        ownerUserId: 'alice',
        singleInstanceBatchId: 'batch-a',
        singleInstanceConfig: {
          executionBackend: 'opentofu',
          cloudAccountUid: 'account-a',
          cloudAccountContextId: 'context-a',
          regionId: 'cn-hangzhou',
          hostKey: 'ecs',
        } as never,
        resourceSummary: {
          mode: 'opentofu',
          hostIds: { ecs: `i-${i}` },
          systemDiskIds: { ecs: `d-${i}` },
          diskInventoryHostIds: { ecs: `i-${i}` },
        },
      });
      const job: any = await prisma.provisionJob.create({
        data: { rangeInstanceId: inst.id, jobType: 'create', triggeredBy: 'alice', status: 'succeeded' },
      });
      await prisma.rangeInstance.update({ where: { id: inst.id }, data: { lastJobId: job.id } });
      instances.push(inst);
      jobs.push(job);
      cloud.push({
        instanceId: `i-${i}`,
        diskIds: [`d-${i}`],
        tags: {
          CreatedBy: 'cyber-range-platform',
          PlatformManaged: 'true',
          ExecutionBackend: 'opentofu',
          CloudAccountUid: 'account-a',
          CloudAccountContextId: 'context-a',
          RangeInstanceId: inst.id,
          SingleInstanceBatchId: 'batch-a',
          PlatformUserId: 'alice',
          PlatformScope: 'user',
          PlatformResourceType: 'ecs',
          PlatformHostKey: 'ecs',
          PlatformCreateJobId: job.id,
        },
      });
    }
    const client = mkClient(cloud, credentials);
    client.getDefaultCredentials.mockImplementation(async () => credentials);
    return {
      prisma,
      adminTx,
      credentials,
      instances,
      jobs,
      cloud,
      client,
      service: new PlatformResourceReconciliationService(
        prisma,
        client as unknown as AliyunEcsResourceClient,
        adminTx,
      ),
    };
  }

  it('skips active-op members, serializes with destroy locks, rejects all 12 tag/account mismatches & verifies recorded disks', async () => {
    const t50 = await tofuFixture(50);
    for (const [i, inst] of t50.instances.entries()) {
      const j = await t50.prisma.provisionJob.create({
        data: {
          rangeInstanceId: inst.id,
          triggeredBy: 'alice',
          status: i % 2 ? 'pending' : 'running',
          jobType: ['create', 'retry', 'destroy', 'refresh_status'][i % 4] as never,
        },
      });
      await t50.prisma.rangeInstance.update({ where: { id: inst.id }, data: { lastJobId: j.id } });
    }
    const upd = jest.spyOn(t50.prisma.rangeInstance, 'update');
    await expect(t50.service.reconcile()).resolves.toEqual({ recovered: 0, drifts: 0, skipped: false });
    expect(upd).not.toHaveBeenCalled();

    const tOk = await tofuFixture();
    const inst = tOk.instances[0];
    const oldStart = new Date('2026-10-01T00:00:00Z');
    const prior = await adminQueries.createBillingLedgerResourceQuery(tOk.prisma, {
      regionId: 'cn-hangzhou',
      cloudResourceId: 'i-0',
      cloudResourceType: 'ecs',
      cloudAccountUid: null,
      billingScope: 'user',
      ownerUserId: 'alice',
      rangeInstanceId: inst.id,
      singleInstanceBatchId: 'batch-a',
      sourceProvisionJobId: tOk.jobs[0].id,
      billingStartAt: oldStart,
    });
    await tOk.service.reconcile(new Date('2026-10-09T00:00:00Z'));
    const rows: any[] = await tOk.prisma.billingLedgerResource.findMany();
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === prior.id)).toMatchObject({
      cloudAccountUid: 'account-a',
      billingStartAt: oldStart,
      sourceProvisionJobId: tOk.jobs[0].id,
    });

    const tLock = await tofuFixture();
    let enter!: () => void;
    let resume!: () => void;
    const entered = new Promise<void>((r) => {
      enter = r;
    });
    const resumeRead = new Promise<void>((r) => {
      resume = r;
    });
    const origFind = adminQueries.findBillingLedgerResourceQuery;
    jest.spyOn(adminQueries, 'findBillingLedgerResourceQuery').mockImplementationOnce(async (db, f) => {
      enter();
      await resumeRead;
      return origFind(db, f);
    });
    const rec = tLock.service.reconcile();
    let destroy: Promise<void> | undefined;
    try {
      await Promise.race([
        entered,
        rec.then(() => {
          throw new Error('early');
        }),
      ]);
      let destroyEntered = false;
      destroy = tLock.adminTx.withSingleInstanceControlLock(async () => {
        destroyEntered = true;
        await tLock.prisma.rangeInstance.update({
          where: { id: tLock.instances[0].id },
          data: rangeInstanceUpdateData({ status: 'destroyed', resourceSummary: null }),
        });
      });
      await Promise.resolve();
      expect(destroyEntered).toBe(false);
    } finally {
      resume();
      await Promise.all([rec, destroy]);
    }

    for (const kind of [
      'account',
      'context',
      'region',
      'unresolved',
      'owner',
      'batch',
      'host',
      'source-job',
      'tag-account',
      'tag-context',
      'tag-mode',
      'tag-scope',
    ] as const) {
      const t = await tofuFixture();
      if (kind === 'account') t.credentials.accountUid = 'other';
      if (kind === 'context') t.credentials.cloudAccountContextId = 'other';
      if (kind === 'region') t.credentials.regionId = 'cn-beijing';
      if (kind === 'unresolved') t.credentials.accountUidResolved = false;
      if (kind === 'owner') t.cloud[0].tags.PlatformUserId = 'bob';
      if (kind === 'batch') t.cloud[0].tags.SingleInstanceBatchId = 'other';
      if (kind === 'host') t.cloud[0].tags.PlatformHostKey = 'other';
      if (kind === 'source-job') t.cloud[0].tags.PlatformCreateJobId = 'missing';
      if (kind === 'tag-account') t.cloud[0].tags.CloudAccountUid = 'other';
      if (kind === 'tag-context') t.cloud[0].tags.CloudAccountContextId = 'other';
      if (kind === 'tag-mode') t.cloud[0].tags.ExecutionBackend = 'ecs-native';
      if (kind === 'tag-scope') t.cloud[0].tags.PlatformScope = 'platform';
      const drift = jest.spyOn(adminQueries, 'upsertCloudResourceDriftQuery');
      await t.service.reconcile();
      expect(await t.prisma.billingLedgerResource.findMany()).toEqual([]);
      expect(drift).toHaveBeenCalledWith(
        t.prisma,
        expect.objectContaining({ severity: 'critical', cloudResourceId: 'i-0' }),
      );
    }

    for (const status of [
      'pending_destroy',
      'destroying',
      'destroyed',
      'destroy_failed',
      'create_failed',
    ] as const) {
      const t = await tofuFixture();
      t.client.listPlatformManagedInstances.mockImplementationOnce(async () => {
        await t.adminTx.withSingleInstanceControlLock(async () => {
          const d = await t.prisma.provisionJob.create({
            data: { rangeInstanceId: t.instances[0].id, jobType: 'destroy', triggeredBy: 'alice' },
          });
          await t.prisma.rangeInstance.update({
            where: { id: t.instances[0].id },
            data: rangeInstanceUpdateData({ status, lastJobId: d.id, resourceSummary: null }),
          });
        });
        return t.cloud;
      });
      await t.service.reconcile();
      expect(await t.prisma.billingLedgerResource.findMany()).toEqual([]);
    }

    // Verified disks + recovery inventories + AliyunEcsResourceClient disk query contract
    const diskClient = new AliyunEcsResourceClient({} as never);
    const tRec = await tofuFixture();
    const iRec = tRec.instances[0];
    const rSum = {
      ...iRec.resourceSummary!,
      hostIds: { ecs: 'i-0', 'ecs-recovery-1': 'i-recovery' },
      systemDiskIds: { ecs: 'd-0', 'ecs-recovery-1': 'd-recovery' },
      dataDiskIds: { 'ecs-recovery-1:d-data-recovery': 'd-data-recovery' },
      diskInventoryHostIds: { ecs: 'i-0', 'ecs-recovery-1': 'i-recovery' },
      diskOwnershipProofs: { 'd-data-recovery': { instanceId: 'i-recovery', method: 'persisted' as const } },
    };
    const bRec = (await tRec.prisma.rangeInstance.update({
      where: { id: iRec.id },
      data: rangeInstanceUpdateData({ status: 'destroy_failed', resourceSummary: rSum }),
    })) as unknown as RangeInstanceRecord;
    const rel = new Date('2026-10-01');
    const existing = await Promise.all(
      (
        [
          ['i-0', 'ecs'],
          ['d-0', 'disk'],
          ['i-recovery', 'ecs'],
          ['d-recovery', 'disk'],
          ['d-data-recovery', 'disk'],
        ] as const
      ).map(([cloudResourceId, cloudResourceType]) =>
        adminQueries.createBillingLedgerResourceQuery(tRec.prisma, {
          regionId: 'cn-hangzhou',
          cloudResourceId,
          cloudResourceType,
          cloudAccountUid: 'account-a',
          billingScope: 'user',
          ownerUserId: 'alice',
          rangeInstanceId: iRec.id,
          singleInstanceBatchId: 'batch-a',
          sourceProvisionJobId: tRec.jobs[0].id,
          billingStartAt: iRec.createdAt,
          releasedAt: rel,
        }),
      ),
    );
    tRec.cloud[0].instanceId = 'i-recovery';
    tRec.client.verifyRecordedDisks.mockImplementation(async () =>
      diskClient.verifyRecordedDisks(tRec.credentials, bRec, 'i-recovery'),
    );
    const rReq = jest.spyOn(global, 'fetch').mockResolvedValue(
      Response.json({
        RequestId: 'd',
        TotalCount: 2,
        PageNumber: 1,
        PageSize: 100,
        Disks: {
          Disk: [
            { DiskId: 'd-recovery', InstanceId: 'i-recovery', Type: 'system', Tags: { Tag: [] } },
            { DiskId: 'd-data-recovery', InstanceId: 'i-recovery', Type: 'data', Tags: { Tag: [] } },
          ],
        },
      }),
    );
    try {
      expect(await tRec.service.reconcile()).toEqual({ recovered: 0, drifts: 1, skipped: false });
      const ls: any[] = await tRec.prisma.billingLedgerResource.findMany();
      for (const p of existing)
        expect(ls.find((r) => r.id === p.id).releasedAt).toEqual(
          ['i-0', 'd-0'].includes(p.cloudResourceId) ? rel : null,
        );
    } finally {
      rReq.mockRestore();
    }

    const creds = {
      accessKeyId: 'f',
      accessKeySecret: 'f',
      regionId: 'cn-hangzhou',
      accountUid: 'uid',
      cloudAccountContextId: 'ctx',
      accountUidResolved: true,
    };
    const dInst = {
      id: 'range',
      ownerUserId: 'alice',
      resourceSummary: {
        mode: 'opentofu',
        hostIds: { host: 'i-owned' },
        systemDiskIds: { host: 'd-system' },
        dataDiskIds: { 'host:data': 'd-data' },
        diskInventoryHostIds: { host: 'i-owned' },
        diskOwnershipProofs: { 'd-data': { instanceId: 'i-owned', method: 'tags' } },
      },
    } as unknown as RangeInstanceRecord;
    for (const state of ['valid', 'missing', 'foreign'] as const) {
      const c = new AliyunEcsResourceClient({} as any);
      jest.spyOn(c as any, 'performRequest').mockImplementation(async (inp: any) => {
        expect([inp.action, JSON.parse(inp.parameters.DiskIds), inp.parameters.InstanceId]).toEqual([
          'DescribeDisks',
          ['d-system', 'd-data'],
          undefined,
        ]);
        const rows = [
          { DiskId: 'd-system', Type: 'system', InstanceId: 'i-owned' },
          ...(state === 'missing'
            ? []
            : [
                {
                  DiskId: 'd-data',
                  Type: 'data',
                  InstanceId: 'i-owned',
                  Tags: {
                    Tag: [{ TagKey: 'PlatformUserId', TagValue: state === 'foreign' ? 'bob' : 'alice' }],
                  },
                },
              ]),
        ];
        return {
          RequestId: 'd',
          TotalCount: rows.length,
          PageNumber: 1,
          PageSize: 100,
          Disks: { Disk: rows },
        };
      });
      expect(await c.verifyRecordedDisks(creds, dInst, 'i-owned')).toBe(state === 'valid');
    }
    const cNoInv = new AliyunEcsResourceClient({} as any);
    const qNoInv = jest.spyOn(cNoInv as any, 'performRequest');
    expect(await cNoInv.verifyRecordedDisks(creds, { ...dInst, resourceSummary: null }, 'i-owned')).toBe(
      false,
    );
    expect(qNoInv).not.toHaveBeenCalled();
    qNoInv.mockResolvedValue({
      TotalCount: 1,
      Instances: {
        Instance: [
          { InstanceId: 'i-owned', BlockDeviceMappings: { BlockDeviceMapping: [{ DiskId: 'd-unproven' }] } },
        ],
      },
    });
    expect((await cNoInv.describeInstances(creds, ['i-owned']))[0].diskIds).toEqual([]);
  });

  it('blocks OpenStack creds from Aliyun APIs, reconciles Nova metadata, skips warm container hosts & handles 503', async () => {
    const AUTH_URL = 'https://keystone.review.local:5000/v3';
    const PROJECT_ID = '11111111-2222-4333-8444-555555555555';
    const ACCOUNT_UID = buildOpenStackAccountUid(AUTH_URL, PROJECT_ID);
    const OS_SCOPE = {
      cloudWorkspaceId: 'ws-os-review',
      provider: 'openstack' as const,
      accountUid: ACCOUNT_UID,
    };
    const providerConfig = {
      authUrl: AUTH_URL,
      authType: 'application_credential' as const,
      projectId: PROJECT_ID,
    };
    const tokenResp = () =>
      new Response(
        JSON.stringify({
          token: {
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
            project: { id: PROJECT_ID },
            catalog: [
              {
                type: 'compute',
                endpoints: [
                  { interface: 'public', region_id: 'RegionOne', url: 'https://nova.review.local:8774/v2.1' },
                ],
              },
            ],
          },
        }),
        { status: 201, headers: { 'x-subject-token': 't', 'content-type': 'application/json' } },
      );

    clearOpenStackTokenCache();
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const client = new AliyunEcsResourceClient({} as any);
    const osCreds = {
      provider: 'openstack' as const,
      accessKeyId: 'ak',
      accessKeySecret: 'sk',
      regionId: 'RegionOne',
      accountUid: ACCOUNT_UID,
      accountUidResolved: true,
      cloudAccountContextId: 'ctx-1',
      providerConfig,
    };
    await expect(client.listPlatformManagedInstances(osCreds)).rejects.toThrow(
      'openstack credentials cannot be sent to the Aliyun resource API',
    );
    await expect(
      client.tagResources({
        credentials: osCreds,
        resourceType: 'disk',
        resourceIds: ['vol-1'],
        tags: { a: 'b' },
      }),
    ).rejects.toThrow('openstack credentials cannot be sent to the Aliyun resource API');
    expect(fetchSpy).not.toHaveBeenCalled();

    await runInCloudWorkspace(OS_SCOPE, async () => {
      const { prisma, adminTx } = createPrismaStub();
      const [aligned, missingTag, orphan, zombie, warmHost] = ['01', '02', '03', '04', '05'].map(
        (s) => `22222222-2222-4222-8222-2222222222${s}`,
      );
      const running = await adminTx.createRangeInstance({
        name: 'ok',
        status: 'running',
        cloudProvider: 'openstack',
        ownerUserId: 'u1',
        resourceSummary: {
          mode: 'opentofu',
          hostIds: { web: aligned },
          executionContext: {
            provider: 'openstack',
            cloudAccountContextId: 'ctx-1',
            cloudAccountUid: ACCOUNT_UID,
            regionId: 'RegionOne',
            zoneId: 'nova',
          },
        },
      });
      const okJob = await prisma.provisionJob.create({
        data: { rangeInstanceId: running.id, jobType: 'create', triggeredBy: 'u1', status: 'succeeded' },
      });
      await prisma.rangeInstance.update({ where: { id: running.id }, data: { lastJobId: okJob.id } });
      const destroyed = await adminTx.createRangeInstance({
        name: 'dead',
        status: 'destroyed',
        cloudProvider: 'openstack',
        ownerUserId: 'u1',
        resourceSummary: {
          mode: 'opentofu',
          hostIds: { db: zombie },
          executionContext: {
            provider: 'openstack',
            cloudAccountContextId: 'ctx-1',
            cloudAccountUid: ACCOUNT_UID,
            regionId: 'RegionOne',
            zoneId: 'nova',
          },
        },
      });

      fetchSpy.mockImplementation(async (input) =>
        String(input).endsWith('/auth/tokens')
          ? tokenResp()
          : Response.json({
              servers: [
                {
                  id: aligned,
                  name: 'a',
                  status: 'ACTIVE',
                  addresses: {},
                  metadata: {
                    CreatedBy: 'cyber-range-platform',
                    RangeInstanceId: running.id,
                    PlatformUserId: 'u1',
                  },
                },
                {
                  id: missingTag,
                  name: 'm',
                  status: 'ACTIVE',
                  addresses: {},
                  metadata: { CreatedBy: 'cyber-range-platform', PlatformManaged: 'true' },
                },
                {
                  id: orphan,
                  name: 'o',
                  status: 'ACTIVE',
                  addresses: {},
                  metadata: { CreatedBy: 'cyber-range-platform', RangeInstanceId: 'none' },
                },
                {
                  id: zombie,
                  name: 'z',
                  status: 'ACTIVE',
                  addresses: {},
                  metadata: {
                    CreatedBy: 'cyber-range-platform',
                    RangeInstanceId: destroyed.id,
                    PlatformUserId: 'u1',
                  },
                },
                {
                  id: warmHost,
                  name: 'w',
                  status: 'ACTIVE',
                  addresses: {},
                  metadata: {
                    CreatedBy: 'cyber-range-platform',
                    ContainerHostPoolId: 'pool-1',
                    ContainerHostPoolState: 'idle',
                  },
                },
                {
                  id: '22222222-2222-4222-8222-222222222299',
                  name: 'ext',
                  status: 'ACTIVE',
                  addresses: {},
                  metadata: { team: 'other' },
                },
              ],
            }),
      );

      const ecsClient = {
        getDefaultCredentials: jest.fn().mockResolvedValue(osCreds),
        listPlatformManagedInstances: jest.fn(),
        tagResources: jest.fn(),
      };
      const upsertSpy = jest.spyOn(adminQueries, 'upsertCloudResourceDriftQuery');
      const resolveSpy = jest.spyOn(prisma.cloudResourceDrift, 'updateMany');
      expect(
        await new PlatformResourceReconciliationService(prisma, ecsClient as any, adminTx).reconcile(
          new Date(Date.now() + 1000),
        ),
      ).toEqual({ recovered: 0, drifts: 3, skipped: false });
      expect(resolveSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ cloudProvider: 'openstack', cloudResourceId: aligned }),
        }),
      );
      const drifted = upsertSpy.mock.calls.map((c) => c[1].cloudResourceId);
      expect(drifted).toEqual(expect.arrayContaining([missingTag, orphan, zombie]));
      expect(drifted).not.toContain(warmHost);

      await expect(
        new PlatformResourceReconciliationService(
          prisma,
          {
            getDefaultCredentials: jest.fn().mockResolvedValue({ ...osCreds, providerConfig: null }),
            listPlatformManagedInstances: jest.fn(),
          } as any,
          adminTx,
        ).reconcile(),
      ).resolves.toEqual({ recovered: 0, drifts: 0, skipped: true });
      fetchSpy.mockImplementation(async (input) =>
        String(input).endsWith('/auth/tokens') ? tokenResp() : new Response('Down', { status: 503 }),
      );
      await expect(
        new PlatformResourceReconciliationService(prisma, ecsClient as any, adminTx).reconcile(),
      ).resolves.toEqual({ recovered: 0, drifts: 0, skipped: true });
    });
  });
});

describe('Frozen source workspaces for background tasks', () => {
  const spaces = [
    { id: 'account-a', provider: 'alibaba_cloud' as const, accountUid: 'uid-a', isReadOnly: false },
    { id: 'account-b', provider: 'alibaba_cloud' as const, accountUid: 'uid-b', isReadOnly: false },
    {
      id: 'account-openstack',
      provider: 'openstack' as const,
      accountUid: 'uid-openstack',
      isReadOnly: false,
    },
    { id: 'historical', provider: 'alibaba_cloud' as const, accountUid: null, isReadOnly: true },
  ];
  const scope = (id: string) => {
    const r = spaces.find((x) => x.id === id)!;
    return {
      cloudWorkspaceId: r.id,
      provider: r.provider,
      accountUid: r.accountUid,
      isReadOnly: r.isReadOnly,
    };
  };
  const runner = () => ({
    listExecutionCloudWorkspaces: jest.fn(async () => spaces),
    runInWorkspace: jest.fn(async (id: string, work: () => Promise<unknown>) =>
      runInCloudWorkspace(scope(id), work),
    ),
    getSnapshot: jest.fn(async () => ({
      provider: 'alibaba_cloud',
      defaultRegion: 'cn-hangzhou',
      defaultZoneId: 'cn-hangzhou-h',
      accessKeyId: 'f',
      accessKeySecret: 'f',
    })),
    getAccountContext: jest.fn(async () => ({
      provider: 'alibaba_cloud',
      accountUid: (getCurrentCloudWorkspaceScope() as any)?.accountUid,
      accountUidResolved: true,
      defaultRegion: 'cn-hangzhou',
    })),
  });
  const single = (stub: ReturnType<typeof createPrismaStub>, id: string, status = 'pending_create') =>
    runInCloudWorkspace(scope(id), async () => {
      const instance = await stub.adminTx.createRangeInstance({
        name: `inst-${id}`,
        instanceMode: 'single',
        status: status as any,
        singleInstanceConfig: {
          baseName: 'f',
          quantityIndex: 1,
          hostKey: 'single',
          hostName: 'f',
          platformImageAssetId: 'a',
          imageId: 'img',
          imageDisplayName: 'f',
          cpu: 2,
          memory: 4,
          systemDiskSize: 40,
          cloudAccountUid: scope(id).accountUid,
          cloudAccountContextId: `context-${id}`,
          regionId: 'cn-hangzhou',
        } as any,
        expiresAt: status === 'running' ? new Date(0).toISOString() : undefined,
      });
      const job = await stub.prisma.provisionJob.create({
        data: { rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'f' },
      });
      await stub.prisma.rangeInstance.update({
        where: { id: instance.id },
        data: rangeInstanceUpdateData({ lastJobId: job.id }),
      });
      if (status === 'running')
        await stub.prisma.provisionJob.update({
          where: { id: job.id },
          data: { status: 'succeeded', finishedAt: new Date() },
        });
      return { instance, job };
    });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('enforces frozen UID/production guards, runs single/expire/reconcile/import/pack/billing jobs in source workspaces & sanitizes logs', async () => {
    const cfg = runner();
    const exec = jest.fn(async () => undefined);
    await expect(
      runInExecutionCloudWorkspace(cfg, 'account-a', exec, {
        provider: 'alibaba_cloud',
        accountUid: 'uid-b',
      }),
    ).rejects.toThrow('frozen cloud workspace');
    expect(exec).not.toHaveBeenCalled();
    await expect(listExecutionCloudWorkspaces(cfg)).resolves.toEqual(spaces.slice(0, 3));

    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await expect(runInExecutionCloudWorkspace({}, 'account-a', async () => undefined)).rejects.toThrow(
        'verified cloud workspace runner',
      );
    } finally {
      process.env.NODE_ENV = prevEnv;
    }

    const s1 = createPrismaStub();
    const a = await single(s1, 'account-a');
    const b = await single(s1, 'account-b');
    const executed: string[] = [];
    const w1 = new ProvisioningWorkerService(
      s1.prisma,
      {} as any,
      runner() as any,
      {
        executeCreateBatch: jest.fn(async (items: any[]) => {
          await new Promise((r) => setImmediate(r));
          executed.push(getCurrentCloudWorkspaceId()!);
          for (const i of items)
            await s1.prisma.provisionJob.update({ where: { id: i.job.id }, data: { status: 'succeeded' } });
        }),
      } as any,
    );
    await runInCloudWorkspace(scope('account-openstack'), () =>
      Promise.all([w1.process(a.job.id), w1.process(b.job.id)]),
    );
    expect(executed.sort()).toEqual(['account-a', 'account-b']);

    const foreign = await runInCloudWorkspace(scope('account-b'), () =>
      s1.prisma.provisionJob.create({
        data: { rangeInstanceId: a.instance.id, jobType: 'destroy', triggeredBy: 'f' },
      }),
    );
    const exDel = { executeDestroyBatch: jest.fn() };
    await expect(
      new ProvisioningWorkerService(s1.prisma, {} as any, runner() as any, exDel as any).process(foreign.id),
    ).rejects.toThrow('different cloud workspaces');
    expect(exDel.executeDestroyBatch).not.toHaveBeenCalled();

    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const sH = createPrismaStub();
    await runInSystemCloudWorkspaceScope(async () => {
      for (let i = 0; i < 3; i++) {
        const inst = await sH.adminTx.createRangeInstance({
          cloudWorkspaceId: 'historical',
          name: `h-${i}`,
          instanceMode: 'single',
          status: 'pending_create',
        });
        await sH.prisma.provisionJob.create({
          data: {
            cloudWorkspaceId: 'historical',
            rangeInstanceId: inst.id,
            jobType: 'create',
            triggeredBy: 'f',
          },
        });
      }
    });
    jest.setSystemTime(new Date('2026-02-01T00:00:00Z'));
    const aH = await single(sH, 'account-a');
    const wH = new ProvisioningWorkerService(
      sH.prisma,
      {} as any,
      runner() as any,
      {
        executeCreateBatch: jest.fn(async (items: any[]) => {
          for (const i of items)
            await sH.prisma.provisionJob.update({ where: { id: i.job.id }, data: { status: 'succeeded' } });
        }),
      } as any,
    );
    expect(await (wH as any).startEligiblePendingJobs()).toBe(1);
    await Promise.all([...(wH as any).activeTasks]);
    expect(
      await runInSystemCloudWorkspaceScope(() =>
        sH.prisma.provisionJob.findUnique({ where: { id: aH.job.id } }),
      ),
    ).toMatchObject({ status: 'succeeded' });
    jest.useRealTimers();

    const sExp = createPrismaStub();
    const eA = await single(sExp, 'account-a', 'running');
    const eB = await single(sExp, 'account-b', 'running');
    await runInCloudWorkspace(scope('account-openstack'), () =>
      new ProvisioningWorkerService(sExp.prisma, {} as any, runner() as any).processExpiredInstances(
        new Date(),
      ),
    );
    const dJobs = (await runInSystemCloudWorkspaceScope(() => sExp.prisma.provisionJob.findMany())).filter(
      (j: any) => j.jobType === 'destroy',
    );
    expect(dJobs.map((j: any) => [j.rangeInstanceId, j.cloudWorkspaceId]).sort()).toEqual(
      [
        [eA.instance.id, 'account-a'],
        [eB.instance.id, 'account-b'],
      ].sort(),
    );

    const cZ = {
      ...runner(),
      getAccountContextById: jest.fn(async () => ({
        provider: 'alibaba_cloud',
        accountUid: 'uid-a',
        accountUidResolved: true,
        cloudAccountContextId: 'context-a',
        defaultRegion: 'cn-hangzhou',
        defaultZoneId: 'cn-hangzhou-i',
      })),
    };
    const wZ = new ProvisioningWorkerService(
      createPrismaStub().prisma,
      { mode: 'opentofu' } as any,
      cZ as any,
    );
    const zInst = {
      cloudProvider: 'alibaba_cloud',
      resourceSummary: {
        executionContext: {
          cloudAccountContextId: 'context-a',
          cloudAccountUid: 'uid-a',
          regionId: 'cn-hangzhou',
          zoneId: 'cn-hangzhou-h',
        },
      },
    };
    await expect((wZ as any).resolveRangeAccountContext(zInst, {})).resolves.toMatchObject({
      defaultZoneId: 'cn-hangzhou-h',
    });
    cZ.getAccountContextById.mockResolvedValueOnce({
      ...(await cZ.getAccountContextById()),
      accountUid: 'uid-b',
    });
    await expect((wZ as any).resolveRangeAccountContext(zInst, {})).rejects.toThrow('frozen cloud identity');

    // Multi-region reconciliation + sanitized failure logging
    const mkRegional = () => ({
      ...runner(),
      listWorkspaceAccountContextIds: jest.fn(async () =>
        getCurrentCloudWorkspaceId() === 'account-a'
          ? ['a-hangzhou', 'a-shanghai', 'a-hangzhou']
          : getCurrentCloudWorkspaceId() === 'account-b'
            ? ['b-beijing']
            : ['os-r1'],
      ),
      runInAccountContext: jest.fn(async (contextId: string, work: () => Promise<unknown>) => {
        const cur = getCurrentCloudWorkspaceScope();
        if (!cur || 'system' in cur) throw new Error('no space');
        return runInCloudWorkspace({ ...cur, cloudAccountContextId: contextId }, work);
      }),
    });
    const visited: Array<[string | null, string]> = [];
    await runInCloudWorkspace(scope('account-openstack'), () =>
      new ProvisioningWorkerService(
        createPrismaStub().prisma,
        {} as any,
        mkRegional() as any,
        {} as any,
        {
          reconcile: jest.fn(async () => {
            visited.push([
              getCurrentCloudWorkspaceId(),
              (getCurrentCloudWorkspaceScope() as any).cloudAccountContextId,
            ]);
            return {};
          }),
        } as any,
      ).reconcilePlatformResources(new Date()),
    );
    expect(visited).toEqual([
      ['account-a', 'a-hangzhou'],
      ['account-a', 'a-shanghai'],
      ['account-b', 'b-beijing'],
      ['account-openstack', 'os-r1'],
    ]);

    const visitedErr: string[] = [];
    const wErr = new ProvisioningWorkerService(
      createPrismaStub().prisma,
      {} as any,
      mkRegional() as any,
      {} as any,
      {
        reconcile: jest.fn(async () => {
          const id = (getCurrentCloudWorkspaceScope() as any).cloudAccountContextId;
          visitedErr.push(id);
          if (id === 'a-hangzhou')
            throw Object.assign(new Error('synthetic-private-password'), {
              code: 'synthetic-private-code',
              accessKeySecret: 'secret',
            });
          return {};
        }),
      } as any,
    );
    const log = jest.spyOn((wErr as any).logger, 'error').mockImplementation(() => {});
    await expect(wErr.reconcilePlatformResources(new Date())).rejects.toThrow('other source workspaces');
    expect([visitedErr, JSON.parse(String(log.mock.calls[0][0]))]).toEqual([
      ['a-hangzhou', 'a-shanghai', 'b-beijing', 'os-r1'],
      {
        provider: 'alibaba_cloud',
        workspaceId: 'account-a',
        contextId: 'a-hangzhou',
        error: { code: 'UNCLASSIFIED_RECONCILIATION_ERROR' },
      },
    ]);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/synthetic-private|secret/);

    log.mockClear();
    for (const [action, status] of [
      ['DescribeInstances', 403],
      ['DescribeDisks', 500],
      ['TagResources', 429],
    ] as const) {
      (wErr as any).logReconciliationFailure(
        { id: 'account-a', provider: 'alibaba_cloud' },
        'ctx-a',
        Object.assign(new Error(`Aliyun ${action} request failed with status ${status}`), {
          accessKeySecret: 'sk',
        }),
      );
    }
    expect(log.mock.calls.map(([v]) => JSON.parse(String(v)).error)).toEqual([
      { code: 'ALIYUN_HTTP_403', action: 'DescribeInstances', httpStatus: 403 },
      { code: 'ALIYUN_HTTP_500', action: 'DescribeDisks', httpStatus: 500 },
      { code: 'ALIYUN_HTTP_429', action: 'TagResources', httpStatus: 429 },
    ]);
    log.mockClear();
    for (const err of [
      new TypeError('priv'),
      new SyntaxError('priv'),
      new BadRequestException({ message: 'priv' }),
    ]) {
      err.name = 'spoof';
      (wErr as any).logReconciliationFailure({ id: 'account-a', provider: 'alibaba_cloud' }, null, err);
    }
    expect(log.mock.calls.map(([v]) => JSON.parse(String(v)).error)).toEqual([
      { code: 'TypeError' },
      { code: 'SyntaxError' },
      { code: 'BadRequestException' },
    ]);

    // ImageImports, PackedImages & BillingSync source-workspace scoping
    const impJobs = spaces
      .slice(0, 2)
      .map((s) => ({ id: `imp-${s.id}`, cloudWorkspaceId: s.id, cloudAccountUid: s.accountUid }));
    const impSvc = new ImageImportsService(
      { imageImportJob: { findMany: jest.fn(async (q) => (q.select ? impJobs : [])) } } as any,
      {} as any,
      runner() as any,
    );
    const impVisited: Array<[string, string | null]> = [];
    jest.spyOn(impSvc, 'refreshImport').mockImplementation(async (id) => {
      impVisited.push([id, getCurrentCloudWorkspaceId()]);
      return {} as any;
    });
    await runInCloudWorkspace(scope('account-openstack'), () => impSvc.refreshPendingImports());
    expect(impVisited.sort()).toEqual([
      ['imp-account-a', 'account-a'],
      ['imp-account-b', 'account-b'],
    ]);

    const sPack = createPrismaStub();
    const pA: any = await runInCloudWorkspace(scope('account-a'), () =>
      sPack.prisma.packedImageArtifact.create({
        data: {
          cloudProvider: 'alibaba_cloud',
          cloudAccountContextId: 'c-a',
          cloudAccountUid: 'uid-a',
          regionId: 'cn-hangzhou',
          ownerUserId: 'o',
          sourceRangeInstanceId: 'r-a',
          sourceHostKey: 'h',
          sourceInstanceId: 'i-a',
          sourceDiskIds: ['d'],
          status: 'pending',
        } as any,
      }),
    );
    const pB: any = await runInCloudWorkspace(scope('account-b'), () =>
      sPack.prisma.packedImageArtifact.create({
        data: {
          cloudProvider: 'alibaba_cloud',
          cloudAccountContextId: 'c-b',
          cloudAccountUid: 'uid-b',
          regionId: 'cn-hangzhou',
          ownerUserId: 'o',
          sourceRangeInstanceId: 'r-b',
          sourceHostKey: 'h',
          sourceInstanceId: 'i-b',
          sourceDiskIds: ['d'],
          status: 'pending',
        } as any,
      }),
    );
    const packSvc = new PackedImagesService(sPack.prisma, {} as any, runner() as any);
    jest.spyOn(packSvc, 'refresh').mockImplementation(async (id) => {
      const art: any = (await sPack.prisma.packedImageArtifact.findUnique({ where: { id } }))!;
      await adminQueries.createBillingLedgerResourceQuery(sPack.prisma, {
        cloudAccountUid: art.cloudAccountUid,
        regionId: art.regionId,
        cloudResourceId: `s-${id}`,
        cloudResourceType: 'snapshot',
        billingScope: 'user',
        ownerUserId: art.ownerUserId,
        billingStartAt: new Date(),
        tagsSnapshot: {},
      });
      return art;
    });
    await runInCloudWorkspace(scope('account-openstack'), () => packSvc.refreshPending());
    expect(
      (await runInSystemCloudWorkspaceScope(() => sPack.prisma.billingLedgerResource.findMany()))
        .map((r: any) => [r.cloudResourceId, r.cloudWorkspaceId])
        .sort(),
    ).toEqual(
      [
        [`s-${pA.id}`, 'account-a'],
        [`s-${pB.id}`, 'account-b'],
      ].sort(),
    );

    const bCalls: string[] = [];
    const bSvc = new BillingSyncService(
      createPrismaStub().prisma,
      {
        listDailyBillingItems: jest.fn(async () => {
          await new Promise((r) => setImmediate(r));
          bCalls.push(getCurrentCloudWorkspaceId()!);
          return [];
        }),
      } as any,
      runner() as any,
    );
    const bRes = await Promise.all(
      ['account-a', 'account-b'].map((id) =>
        runInCloudWorkspace(scope(id), () => bSvc.syncRange({ startAt: '2026-10-08', endAt: '2026-10-08' })),
      ),
    );
    expect([bCalls.sort(), bRes.every((r) => !('syncInProgress' in r))]).toEqual([
      ['account-a', 'account-b'],
      true,
    ]);
  });
});
