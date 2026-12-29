import { CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import {
  FAILED_CREATE_CLEANUP_PROOF_STEP,
  FAILED_CREATE_SWITCH_PROOF_STEP,
} from '../src/admin/failed-create-cleanup-evidence';
import { signAliyunRpcQuery } from '../src/admin/image-catalog-rpc-signer';
import { buildSingleInstanceBlueprint } from '../src/admin/single-instance-blueprint';
import { SystemConfigService } from '../src/admin/system-config.service';
import { PrismaService } from '../src/database/prisma.service';
import { createGate, jsonRes } from './support/aliyun-harness';

jest.setTimeout(30_000);
const originalFetch = global.fetch;
const base = {
  provider: 'alibaba_cloud' as const,
  displayName: 'Test account',
  accountUid: 'test-old-account',
  regionId: 'cn-beijing',
  zoneId: 'cn-beijing-h',
  accessKeyId: 'test-old-id',
  accessKeySecret: 'test-old-secret',
  imageImportBucket: '',
  status: 'ready' as const,
  bucketStatus: 'unconfigured',
  isActive: true,
  createdAt: new Date('2026-10-07T00:00:00Z'),
};
const target = {
  defaultRegion: 'cn-hangzhou',
  defaultZoneId: 'cn-hangzhou-h',
  accessKeyId: 'test-new-id',
  accessKeySecret: 'test-new-secret',
  imageImportBucket: '',
};
const emptyEcs = {
  RequestId: 'test-ecs-request',
  PageNumber: 1,
  PageSize: 1,
  TotalCount: 0,
  Instances: { Instance: [] },
};
const claimStartedAt = new Date('2026-10-08T00:00:00Z');

(process.env.SETTINGS_SWITCH_TEST_DATABASE_URL ? describe : describe.skip)(
  'atomic cloud configuration switch safety (isolated PostgreSQL)',
  () => {
    let prisma: PrismaService, cloud: CloudAccountContextsService, system: SystemConfigService;

    const seed = async () => {
      await prisma.cloudAccountContext.create({ data: { id: 'context-old', ...base } });
      await prisma.systemCloudConfig.create({
        data: {
          id: 'default',
          provider: 'alibaba_cloud',
          defaultRegion: base.regionId,
          defaultZoneId: base.zoneId,
          accessKeyId: base.accessKeyId,
          accessKeySecret: base.accessKeySecret,
        },
      });
    };
    const failed = async (mode: 'single' | 'range' = 'single') => {
      const bp = buildSingleInstanceBlueprint({
        name: 'test-failed',
        hostKey: 'test-ecs',
        hostName: 'test-ecs',
        privateIp: '10.99.1.10',
        password: 'Test-fixture-password-only!',
        cpu: 2,
        memory: 4,
        image: { imageId: 'test-image' } as never,
        regionId: base.regionId,
        zoneId: base.zoneId,
        vpcCidr: '10.99.0.0/16',
        zoneKey: 'dmz',
        zoneCidr: '10.99.1.0/24',
      });
      const instance = await prisma.rangeInstance.create({
        data: {
          name: 'test failed',
          status: 'create_failed',
          instanceMode: mode,
          runtimeScenarioTemplateSpec: bp.runtimeScenarioTemplateSpec as never,
          runtimeCompiledProvisionSpec: bp.runtimeCompiledProvisionSpec as never,
          singleInstanceConfig:
            mode === 'single'
              ? {
                  baseName: 'test-failed',
                  quantityIndex: 1,
                  hostKey: 'test-ecs',
                  hostName: 'test-ecs',
                  platformImageAssetId: 'test-platform-image',
                  imageId: 'test-image',
                  imageDisplayName: 'Test image',
                  cpu: 2,
                  memory: 4,
                  systemDiskSize: 40,
                  remark: null,
                  assignedVswitchId: 'vsw-test-source',
                }
              : undefined,
        },
      });
      const job = await prisma.provisionJob.create({
        data: {
          rangeInstanceId: instance.id,
          jobType: 'create',
          status: 'failed',
          triggeredBy: 'test',
          startedAt: claimStartedAt,
          finishedAt: new Date(),
        },
      });
      await prisma.rangeInstance.update({ where: { id: instance.id }, data: { lastJobId: job.id } });
      return { instance, job };
    };
    const provider = (accountUid = base.accountUid, resp: unknown = emptyEcs) => {
      const mock = jest.fn(async (url: string) =>
        jsonRes(
          new URL(url).searchParams.get('Action') === 'GetCallerIdentity' ? { AccountId: accountUid } : resp,
        ),
      );
      global.fetch = mock as typeof global.fetch;
      return mock;
    };
    const unchanged = async () => {
      expect([await prisma.cloudAccountContext.count(), await prisma.provisionJobStepLog.count()]).toEqual([
        1, 0,
      ]);
      expect(await prisma.cloudAccountContext.findUnique({ where: { id: 'context-old' } })).toMatchObject(
        base,
      );
      expect(await prisma.systemCloudConfig.findUnique({ where: { id: 'default' } })).toMatchObject({
        defaultRegion: 'cn-beijing',
        accessKeyId: 'test-old-id',
        accessKeySecret: 'test-old-secret',
      });
    };
    const proofRecord = (entry: Awaited<ReturnType<typeof failed>>, override: Record<string, unknown> = {}) =>
      prisma.provisionJobStepLog.create({
        data: {
          jobId: entry.job.id,
          stepName: FAILED_CREATE_CLEANUP_PROOF_STEP,
          status: 'succeeded',
          message: JSON.stringify({
            version: 1,
            rangeInstanceId: entry.instance.id,
            provisionJobId: entry.job.id,
            claimStartedAt: claimStartedAt.toISOString(),
            cloudAccountContextId: 'context-old',
            cloudAccountUid: base.accountUid,
            regionId: base.regionId,
            ...override,
          }),
          startedAt: new Date(),
          finishedAt: new Date(),
        },
      });
    const verifySig = (url: URL, secret: string) => {
      const p = Object.fromEntries(url.searchParams);
      delete p.Signature;
      expect(new URLSearchParams(signAliyunRpcQuery(p, secret)).get('Signature')).toBe(
        url.searchParams.get('Signature'),
      );
    };

    beforeAll(async () => {
      prisma = new PrismaService({
        datasources: { db: { url: process.env.SETTINGS_SWITCH_TEST_DATABASE_URL! } },
      });
      cloud = new CloudAccountContextsService(prisma);
      system = new SystemConfigService(prisma, cloud);
      await prisma.$connect();
    });
    beforeEach(async () => {
      await prisma.$executeRawUnsafe(
        'TRUNCATE TABLE "CloudAccountContext", "SystemCloudConfig", "RangeInstance", "BillingLedgerResource", "ImageImportJob" CASCADE',
      );
      global.fetch = jest.fn().mockRejectedValue(new Error('Unplanned cloud call blocked'));
    });
    afterAll(async () => {
      global.fetch = originalFetch;
      await prisma.$disconnect();
    });

    it('switches legacy failed singles with verified signing & credentials across same/different/inactive accounts', async () => {
      await seed();
      const entries = await Promise.all([failed(), failed()]);
      const mock1 = provider();
      expect(await system.updateSnapshot(target)).toMatchObject({
        defaultRegion: 'cn-hangzhou',
        defaultZoneId: 'cn-hangzhou-h',
      });
      const reqs = mock1.mock.calls.slice(1).map(([u]) => new URL(u));
      expect(reqs.map((u) => u.searchParams.get('Tag.1.Value')).sort()).toEqual(
        entries.map((e) => e.instance.id).sort(),
      );
      for (const u of reqs) {
        expect(u.searchParams.get('RegionId')).toBe('cn-beijing');
        verifySig(u, 'test-new-secret');
      }
      const logs = await prisma.provisionJobStepLog.findMany();
      expect(logs.every((l) => l.stepName === FAILED_CREATE_SWITCH_PROOF_STEP)).toBe(true);
      expect(JSON.stringify(logs)).not.toMatch(/test-(?:old|new)-(?:id|secret)/);

      // Different STS account uses old account credentials; inactive source region queried directly
      await prisma.$executeRawUnsafe(
        'TRUNCATE TABLE "CloudAccountContext", "SystemCloudConfig", "RangeInstance" CASCADE',
      );
      await seed();
      const e2 = await failed();
      await prisma.cloudAccountContext.update({ where: { id: 'context-old' }, data: { isActive: false } });
      await prisma.cloudAccountContext.create({
        data: {
          id: 'context-cur',
          ...base,
          regionId: 'cn-shanghai',
          zoneId: 'cn-shanghai-g',
          accountUid: 'test-cur-acc',
          accessKeyId: 'test-cur-id',
          accessKeySecret: 'test-cur-sk',
        },
      });
      const mock2 = provider('test-cur-acc');
      await system.updateSnapshot(target);
      const u2 = new URL(mock2.mock.calls[1][0]);
      expect([u2.searchParams.get('RegionId'), u2.searchParams.get('AccessKeyId')]).toEqual([
        'cn-beijing',
        'test-old-id',
      ]);
      verifySig(u2, 'test-old-secret');
      expect(
        JSON.parse(
          (await prisma.provisionJobStepLog.findFirstOrThrow({ where: { jobId: e2.job.id } })).message!,
        ),
      ).toMatchObject({ cloudAccountContextId: 'context-old', regionId: 'cn-beijing' });
    });

    it.each([
      'missing',
      'conflicting',
      'malformed compiled',
      'no context',
      'multiple accounts',
      'missing assigned switch',
      'late source context',
      'summary',
      'missing claim',
    ])('rejects %s source data before any ECS call', async (kind) => {
      await seed();
      const entry = await failed();
      if (kind === 'missing')
        await prisma.rangeInstance.update({
          where: { id: entry.instance.id },
          data: { runtimeScenarioTemplateSpec: { topology: {} } },
        });
      if (kind === 'conflicting')
        await prisma.rangeInstance.update({
          where: { id: entry.instance.id },
          data: { runtimeCompiledProvisionSpec: { topology: { defaultRegion: 'cn-shanghai' } } },
        });
      if (kind === 'malformed compiled')
        await prisma.rangeInstance.update({
          where: { id: entry.instance.id },
          data: { runtimeCompiledProvisionSpec: { topology: { defaultRegion: null } } },
        });
      if (kind === 'no context')
        await prisma.rangeInstance.update({
          where: { id: entry.instance.id },
          data: { runtimeScenarioTemplateSpec: { topology: { defaultRegion: 'cn-shanghai' } } },
        });
      if (kind === 'multiple accounts')
        await prisma.cloudAccountContext.create({
          data: { id: 'context-amb', ...base, accountUid: 'other', isActive: false },
        });
      if (kind === 'missing assigned switch')
        await prisma.rangeInstance.update({
          where: { id: entry.instance.id },
          data: { singleInstanceConfig: { cpu: 2, memory: 4 } },
        });
      if (kind === 'late source context')
        await prisma.cloudAccountContext.update({
          where: { id: 'context-old' },
          data: { createdAt: new Date(claimStartedAt.getTime() + 1) },
        });
      if (kind === 'summary')
        await prisma.rangeInstance.update({
          where: { id: entry.instance.id },
          data: { resourceSummary: { hostIds: { ecs: 'k' } } },
        });
      if (kind === 'missing claim')
        await prisma.provisionJob.update({ where: { id: entry.job.id }, data: { startedAt: null } });
      const mock = provider();
      await expect(system.updateSnapshot(target)).rejects.toMatchObject({ status: 409 });
      expect(mock).toHaveBeenCalledTimes(1);
      expect(await prisma.provisionJobStepLog.count()).toBe(0);
    });

    it.each([
      ['missing total', { ...emptyEcs, TotalCount: undefined }],
      ['missing instances', { ...emptyEcs, Instances: undefined }],
      ['invalid array', { ...emptyEcs, Instances: { Instance: {} } }],
      ['error payload', { ...emptyEcs, Code: 'Forbidden' }],
      ['count inconsistency', { ...emptyEcs, Instances: { Instance: [{ InstanceId: 'live' }] } }],
      ['resource count', { ...emptyEcs, TotalCount: 1, Instances: { Instance: [{ InstanceId: 'live' }] } }],
      ['string count', { ...emptyEcs, TotalCount: '0' }],
      ['wrong page', { ...emptyEcs, PageNumber: 2 }],
      ['missing request id', { ...emptyEcs, RequestId: undefined }],
    ])('fails closed for %s ECS response', async (_n, payload) => {
      await seed();
      await failed();
      provider(base.accountUid, payload);
      await expect(system.updateSnapshot(target)).rejects.toMatchObject({ status: 409 });
      await unchanged();
    });

    it('enforces range cleanup proof binding, active/destroyed/ledger guards, in-flight mutation fencing, rollback & table locks', async () => {
      // Unknown failed range blocked; valid proof passes; forged proofs rejected; generic step log rejected
      await seed();
      const rEntry = await failed('range');
      provider();
      await expect(system.updateSnapshot(target)).rejects.toMatchObject({ status: 409 });
      for (const ov of [
        { claimStartedAt: '2020-01-01T00:00:00Z' },
        { provisionJobId: 'other' },
        { rangeInstanceId: 'other' },
        { cloudAccountUid: 'other' },
        { regionId: 'cn-hangzhou' },
      ]) {
        await prisma.provisionJobStepLog.deleteMany();
        await proofRecord(rEntry, ov);
        provider();
        await expect(system.updateSnapshot(target)).rejects.toMatchObject({ status: 409 });
      }
      await prisma.provisionJobStepLog.deleteMany();
      await prisma.provisionJobStepLog.create({
        data: {
          jobId: rEntry.job.id,
          stepName: 'cleanup_failed_create_resources',
          status: 'succeeded',
          startedAt: new Date(),
          finishedAt: new Date(),
        },
      });
      provider();
      await expect(system.updateSnapshot(target)).rejects.toMatchObject({ status: 409 });
      await proofRecord(rEntry);
      provider();
      await system.updateSnapshot(target);

      // Destroyed+pending/running job, destroy_failed, unreleased ledger, network/403/bad JSON & in-flight mutation all 409
      await prisma.$executeRawUnsafe(
        'TRUNCATE TABLE "CloudAccountContext", "SystemCloudConfig", "RangeInstance", "BillingLedgerResource" CASCADE',
      );
      await seed();
      const dest = await prisma.rangeInstance.create({ data: { name: 'd', status: 'destroyed' } });
      const pj = await prisma.provisionJob.create({
        data: { rangeInstanceId: dest.id, jobType: 'destroy', status: 'pending', triggeredBy: 't' },
      });
      provider();
      await expect(system.updateSnapshot(target)).rejects.toMatchObject({ status: 409 });
      await prisma.provisionJob.delete({ where: { id: pj.id } });
      await prisma.rangeInstance.update({ where: { id: dest.id }, data: { status: 'destroy_failed' } });
      await expect(system.updateSnapshot(target)).rejects.toMatchObject({ status: 409 });
      await prisma.rangeInstance.delete({ where: { id: dest.id } });
      await prisma.billingLedgerResource.create({
        data: {
          cloudAccountUid: base.accountUid,
          regionId: base.regionId,
          cloudResourceId: 'img',
          cloudResourceType: 'image',
          billingScope: 'platform',
          billingStartAt: new Date(),
        },
      });
      await expect(system.updateSnapshot(target)).rejects.toMatchObject({ status: 409 });
      await prisma.billingLedgerResource.deleteMany();

      // In-flight claim/job/config changes & network/403/bad JSON + row-lock 409
      const f1 = await failed();
      for (const kind of ['network', '403', 'bad JSON'] as const) {
        global.fetch = jest
          .fn()
          .mockResolvedValueOnce(
            new Response(JSON.stringify({ AccountId: base.accountUid }), { status: 200 }),
          )
          .mockImplementationOnce(async () => {
            if (kind === 'network') throw new Error('net');
            return new Response(kind === 'bad JSON' ? 'broken' : '{}', {
              status: kind === '403' ? 403 : 200,
            });
          });
        await expect(system.updateSnapshot(target)).rejects.toMatchObject({ status: 409 });
      }
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({ AccountId: base.accountUid }), { status: 200 }))
        .mockImplementationOnce(async () => {
          await prisma.provisionJob.create({
            data: { rangeInstanceId: f1.instance.id, jobType: 'create', status: 'pending', triggeredBy: 't' },
          });
          return new Response(JSON.stringify(emptyEcs), { status: 200 });
        });
      await expect(system.updateSnapshot(target)).rejects.toMatchObject({ status: 409 });
      await prisma.provisionJob.deleteMany({ where: { status: 'pending' } });
      await prisma.rangeInstance.delete({ where: { id: f1.instance.id } });

      // Table lock 409 + concurrent first saves serialize cleanly
      provider();
      const held = createGate(),
        unb = createGate();
      const holder = prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`LOCK TABLE "RangeInstance" IN ROW EXCLUSIVE MODE`;
          held.release();
          await unb.promise;
        },
        { timeout: 10_000 },
      );
      await held.promise;
      try {
        await expect(system.updateSnapshot(target)).rejects.toMatchObject({ status: 409 });
        await unchanged();
      } finally {
        unb.release();
        await holder;
      }

      await prisma.$executeRawUnsafe('TRUNCATE TABLE "CloudAccountContext", "SystemCloudConfig" CASCADE');
      provider();
      const firstSaves = await Promise.allSettled([
        cloud.saveFromCloudConfig(target),
        cloud.saveFromCloudConfig({
          ...target,
          defaultRegion: 'cn-shanghai',
          defaultZoneId: 'cn-shanghai-g',
        }),
      ]);
      expect(firstSaves.some((r) => r.status === 'fulfilled')).toBe(true);
      expect(await prisma.cloudAccountContext.count({ where: { isActive: true } })).toBe(1);
    });

    it.each(['upsert', 'clear active', 'activate', 'system config'] as const)(
      'rolls back %s failure atomically',
      async (stage) => {
        await seed();
        provider();
        const wrapped = new Proxy(prisma, {
          get(db, key) {
            if (key !== '$transaction') return Reflect.get(db, key);
            return (cb: (tx: unknown) => unknown, opts: unknown) =>
              db.$transaction(async (tx) => {
                const del = stage === 'system config' ? 'systemCloudConfig' : 'cloudAccountContext';
                const meth =
                  stage === 'clear active' ? 'updateMany' : stage === 'activate' ? 'update' : 'upsert';
                return cb(
                  new Proxy(tx, {
                    get(inner, n) {
                      return n !== del
                        ? Reflect.get(inner, n)
                        : new Proxy(Reflect.get(inner, n), {
                            get(m, op) {
                              return op === meth
                                ? jest.fn().mockRejectedValue(new Error(`Injected ${stage}`))
                                : Reflect.get(m, op);
                            },
                          });
                    },
                  }),
                );
              }, opts as never);
          },
        });
        await expect(new CloudAccountContextsService(wrapped).saveFromCloudConfig(target)).rejects.toThrow(
          `Injected ${stage}`,
        );
        await unchanged();
      },
    );
  },
);
