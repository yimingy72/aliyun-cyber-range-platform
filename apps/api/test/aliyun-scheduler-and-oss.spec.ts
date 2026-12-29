import { ForbiddenException } from '@nestjs/common';
import { validate } from 'class-validator';
import { AliyunOssManagedBucketService } from '../src/admin/aliyun-oss-managed-bucket.service';
import { BillingOssBindingController } from '../src/admin/billing-oss-binding.controller';
import { BillingOssBindingService } from '../src/admin/billing-oss-binding.service';
import {
  aliyunOssBindingCoversBillingDay,
  readAliyunOssDedicatedBilling,
} from '../src/admin/billing-oss-binding-proof';
import { CreateBillingOssBucketDto } from '../src/admin/dto/billing-oss-binding.dto';
import type { SystemCloudAccountContext } from '../src/admin/system-config.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { selectZoneAndHostInstanceTypes } from '../src/provisioning/aliyun-zone-instance-scheduler';
import { createPrismaStub } from './support/prisma-stub';

type CatalogRow = {
  InstanceTypeId: string;
  CpuArchitecture: string;
  CpuCoreCount: number;
  MemorySize: number;
  EniQuantity: number;
};

describe('Aliyun zone/instance-type scheduler', () => {
  const mkRow = (id: string, cpu = 2, mem = 4, eni = 3, arch = 'x86_64'): CatalogRow => ({
    InstanceTypeId: id,
    CpuArchitecture: arch,
    CpuCoreCount: cpu,
    MemorySize: mem,
    EniQuantity: eni,
  });
  const baseReq = (types: string[], hosts = 1) => ({
    regionId: 'cn-hangzhou',
    defaultZoneId: 'default',
    systemDiskCategory: 'cloud_essd',
    account: { accessKeyId: 'test-ak', accessKeySecret: 'test-sk' },
    hostRequests: Array.from({ length: hosts }, (_, i) => ({
      hostKey: `host${i}`,
      cpu: 2,
      memoryGiB: 4,
      preferredInstanceTypes: types,
      networkInterfaceCount: 1,
    })),
  });
  const actionCalls = (spy: jest.SpyInstance, action: string) =>
    spy.mock.calls.filter(([url]) => new URL(String(url)).searchParams.get('Action') === action);

  function mockScheduling(opts: {
    catalog: CatalogRow[];
    available: Record<string, string[]>;
    zones?: string[];
    quote?: (params: URLSearchParams) => Promise<number | null> | number | null;
    onInstanceTypes?: (params: URLSearchParams) => unknown;
  }) {
    return jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      const p = new URL(String(url)).searchParams;
      const action = p.get('Action');
      let payload: unknown;
      if (action === 'DescribeInstanceTypes')
        payload = opts.onInstanceTypes
          ? opts.onInstanceTypes(p)
          : { TotalCount: opts.catalog.length, InstanceTypes: { InstanceType: opts.catalog } };
      else if (action === 'DescribeAvailableResource')
        payload = {
          AvailableZones: {
            AvailableZone: {
              AvailableResources: {
                AvailableResource: {
                  Type: 'InstanceType',
                  SupportedResources: {
                    SupportedResource: (opts.available[p.get('ZoneId')!] ?? []).map((Value) => ({
                      Value,
                      Status: 'Available',
                    })),
                  },
                },
              },
            },
          },
        };
      else if (action === 'DescribeZones')
        payload = { Zones: { Zone: (opts.zones ?? []).map((ZoneId) => ({ ZoneId, Status: 'Available' })) } };
      else if (action === 'DescribePrice') {
        const price = await opts.quote!(p);
        payload = { PriceInfo: { Price: price === null ? {} : { TradePrice: price } } };
      } else throw new Error(`Unexpected scheduling action: ${action}`);
      return { ok: true, json: async () => payload } as Response;
    });
  }

  afterEach(() => jest.restoreAllMocks());

  it('upgrades multi-NIC hosts to least-cost saleable type, enforces exact vCPU/GiB matches & paginates with NextToken', async () => {
    const c1 = [
      mkRow('ecs.e-c1m1.large', 2, 2, 2),
      mkRow('ecs.c6.xlarge', 4, 8, 3),
      mkRow('ecs.hfc6.xlarge', 4, 8, 3),
    ];
    const spy1 = mockScheduling({
      catalog: c1,
      available: { 'cn-hangzhou-h': c1.map((r) => r.InstanceTypeId) },
      quote: (p) => (p.get('InstanceType') === 'ecs.c6.xlarge' ? 0.7898 : 0.90563333),
    });
    const r1 = await selectZoneAndHostInstanceTypes({
      regionId: 'cn-hangzhou',
      defaultZoneId: 'cn-hangzhou-h',
      systemDiskCategory: 'cloud_essd',
      account: { accessKeyId: 'test-ak', accessKeySecret: 'test-sk' },
      hostRequests: [
        {
          hostKey: 'pivot-host',
          cpu: 2,
          memoryGiB: 2,
          preferredInstanceTypes: ['ecs.e-c1m1.large'],
          networkInterfaceCount: 3,
        } as never,
      ],
    });
    expect([r1.selectedZoneId, r1.hostInstanceTypes, actionCalls(spy1, 'DescribePrice').length]).toEqual([
      'cn-hangzhou-h',
      { 'pivot-host': 'ecs.c6.xlarge' },
      2,
    ]);

    for (const [cpu, mem] of [
      [1, 2],
      [4, 4],
    ] as const) {
      jest.restoreAllMocks();
      const catalog = [
        mkRow('ecs.exact-a', cpu, mem, 2),
        mkRow('ecs.exact-b', cpu, mem, 2),
        mkRow('ecs.larger', cpu * 2, mem * 2, 3),
        mkRow('ecs.arm', cpu, mem, 3, 'arm64'),
        mkRow('ecs.nic-short', cpu, mem, 1),
        mkRow('ecs.unavailable', cpu, mem, 2),
      ];
      const quotes: string[] = [];
      mockScheduling({
        catalog,
        available: {
          zone: catalog.filter((r) => r.InstanceTypeId !== 'ecs.unavailable').map((r) => r.InstanceTypeId),
        },
        quote: (p) => {
          const id = p.get('InstanceType')!;
          quotes.push(id);
          return id === 'ecs.exact-b' ? 0.1 : 0.2;
        },
      });
      const input = {
        regionId: 'cn-test',
        defaultZoneId: 'zone',
        account: { accessKeyId: 'test', accessKeySecret: 'test' },
        hostRequests: [
          {
            hostKey: 'source',
            cpu,
            memoryGiB: mem,
            exactResources: true,
            preferredInstanceTypes: ['ecs.larger'],
            networkInterfaceCount: 2,
          },
        ],
      };
      expect((await selectZoneAndHostInstanceTypes(input)).hostInstanceTypes).toEqual({
        source: 'ecs.exact-b',
      });
      expect(quotes).toEqual(['ecs.exact-a', 'ecs.exact-b']);
      input.hostRequests[0].networkInterfaceCount = 3;
      await expect(selectZoneAndHostInstanceTypes(input)).rejects.toThrow(
        'no exact saleable X86 on-demand match',
      );
    }

    jest.restoreAllMocks();
    const reqs: URLSearchParams[] = [];
    mockScheduling({
      catalog: [],
      available: { 'test-zone': ['ecs.exact'] },
      quote: () => 0.1,
      onInstanceTypes: (p) => {
        reqs.push(p);
        return p.get('NextToken')
          ? { InstanceTypes: { InstanceType: [mkRow('ecs.exact', 1, 2, 2)] } }
          : { InstanceTypes: { InstanceType: [] }, NextToken: 'page-two' };
      },
    });
    const req = {
      regionId: 'test',
      defaultZoneId: 'test-zone',
      account: { accessKeyId: 'test', accessKeySecret: 'test' },
      hostRequests: [
        { hostKey: 'host', cpu: 1, memoryGiB: 2, exactResources: true, preferredInstanceTypes: [] },
      ],
    };
    expect((await selectZoneAndHostInstanceTypes(req)).hostInstanceTypes).toEqual({ host: 'ecs.exact' });
    expect([
      reqs.length,
      reqs[0].get('MaxResults'),
      reqs[0].has('PageNumber'),
      reqs[1].get('NextToken'),
    ]).toEqual([2, '100', false, 'page-two']);

    jest.restoreAllMocks();
    mockScheduling({
      catalog: [],
      available: {},
      onInstanceTypes: () => ({ InstanceTypes: { InstanceType: [] }, NextToken: 'same' }),
    });
    await expect(selectZoneAndHostInstanceTypes(req)).rejects.toThrow(
      'Repeated ECS instance-type pagination token',
    );

    jest.restoreAllMocks();
    const c2 = [
      mkRow('ecs.wrong-size', 2, 8, 3, 'X86'),
      mkRow('ecs.exact-a', 2, 4, 3, 'X86'),
      mkRow('ecs.exact-b', 2, 4, 3, 'X86'),
    ];
    const prices: string[] = [];
    mockScheduling({
      catalog: c2,
      available: { zone: c2.map((r) => r.InstanceTypeId) },
      quote: (p) => {
        const t = p.get('InstanceType')!;
        prices.push(t);
        return t === 'ecs.exact-b' ? 0.1 : 0.2;
      },
    });
    expect(
      (
        await selectZoneAndHostInstanceTypes({
          regionId: 'region',
          defaultZoneId: 'zone',
          account: { accessKeyId: 'test', accessKeySecret: 'test' },
          hostRequests: [
            {
              hostKey: 'host',
              cpu: 2,
              memoryGiB: 4,
              preferredInstanceTypes: ['ecs.preferred'],
              networkInterfaceCount: 1,
            },
          ],
        })
      ).hostInstanceTypes,
    ).toEqual({ host: 'ecs.exact-b' });
    expect(prices).toEqual(['ecs.exact-a', 'ecs.exact-b']);
  });

  it('reuses quotes with bounded concurrency, keeps unpriced default fast path, tie order, missing-price fallback & isolation', async () => {
    const types5 = ['ecs.a', 'ecs.b', 'ecs.c', 'ecs.d', 'ecs.e'];
    let active = 0;
    let maxActive = 0;
    const spy1 = mockScheduling({
      catalog: types5.map((t) => mkRow(t)),
      available: { default: [], fallback: types5 },
      zones: ['fallback'],
      quote: async (p) => {
        active++;
        maxActive = Math.max(maxActive, active);
        try {
          await new Promise((r) =>
            setTimeout(r, (types5.length - types5.indexOf(p.get('InstanceType')!)) * 5),
          );
          return 0.2;
        } finally {
          active--;
        }
      },
    });
    const r1 = await selectZoneAndHostInstanceTypes(baseReq(types5, 4));
    expect([
      r1.hostInstanceTypes,
      r1.attemptedZones[1].estimatedTotalPrice,
      actionCalls(spy1, 'DescribePrice').length,
      maxActive,
      active,
    ]).toEqual([{ host0: 'ecs.a', host1: 'ecs.a', host2: 'ecs.a', host3: 'ecs.a' }, 0.8, 5, 3, 0]);

    jest.restoreAllMocks();
    const types2 = ['ecs.b', 'ecs.a'];
    const spy2 = mockScheduling({
      catalog: types2.map((t) => mkRow(t)),
      available: { default: types2 },
      quote: () => 0.1,
    });
    expect(await selectZoneAndHostInstanceTypes(baseReq(types2, 2))).toMatchObject({
      selectedZoneId: 'default',
      hostInstanceTypes: { host0: 'ecs.b', host1: 'ecs.b' },
    });
    expect([actionCalls(spy2, 'DescribePrice').length, actionCalls(spy2, 'DescribeZones').length]).toEqual([
      0, 0,
    ]);

    jest.restoreAllMocks();
    const spy3 = mockScheduling({
      catalog: types2.map((t) => mkRow(t)),
      available: { default: [], zoneB: types2, zoneA: types2 },
      zones: ['zoneB', 'zoneA'],
      quote: async (p) => {
        if (p.get('InstanceType') === 'ecs.b') await new Promise((r) => setTimeout(r, 5));
        return 0.2;
      },
    });
    const r3 = await selectZoneAndHostInstanceTypes(baseReq(types2, 2));
    expect([
      r3.selectedZoneId,
      r3.attemptedZones.map((z) => z.zoneId),
      actionCalls(spy3, 'DescribePrice').length,
    ]).toEqual(['zoneB', ['default', 'zoneB', 'zoneA'], 4]);

    jest.restoreAllMocks();
    mockScheduling({
      catalog: types2.map((t) => mkRow(t)),
      available: { default: [], unavailablePrice: types2, priced: types2 },
      zones: ['unavailablePrice', 'priced'],
      quote: (p) => {
        if (p.get('ZoneId') === 'unavailablePrice') throw new Error('unavailable');
        return p.get('InstanceType') === 'ecs.a' ? 0.1 : 0.2;
      },
    });
    const r4 = await selectZoneAndHostInstanceTypes(baseReq(types2, 2));
    expect(r4).toMatchObject({
      selectedZoneId: 'priced',
      hostInstanceTypes: { host0: 'ecs.a', host1: 'ecs.a' },
    });
    expect(r4.attemptedZones[1]).toMatchObject({ canCreateAllHosts: true, estimatedTotalPrice: null });

    jest.restoreAllMocks();
    const typesAB = ['ecs.a', 'ecs.b'];
    const spy5 = mockScheduling({
      catalog: typesAB.map((t) => mkRow(t)),
      available: { default: typesAB },
      zones: ['default'],
      quote: () => null,
    });
    const multiNic = baseReq(typesAB);
    multiNic.hostRequests[0].networkInterfaceCount = 3;
    await expect(selectZoneAndHostInstanceTypes(multiNic)).rejects.toThrow(
      'no priceable candidate compatible with the selected system disk',
    );
    expect(actionCalls(spy5, 'DescribePrice')).toHaveLength(2);

    jest.restoreAllMocks();
    const spy6 = mockScheduling({
      catalog: typesAB.map((t) => mkRow(t)),
      available: { default: [], fallback: typesAB },
      zones: ['fallback'],
      quote: async (p) => {
        await new Promise((r) => setTimeout(r, 5));
        const chooseA = p.get('AccessKeyId') === 'account-a' && p.get('SystemDiskCategory') === 'cloud_essd';
        return (p.get('InstanceType') === 'ecs.a') === chooseA ? 0.1 : 0.2;
      },
    });
    const reqA = { ...baseReq(typesAB, 2), account: { accessKeyId: 'account-a', accessKeySecret: 'fake-a' } };
    const reqB = { ...baseReq(typesAB, 2), account: { accessKeyId: 'account-b', accessKeySecret: 'fake-b' } };
    const [a, b] = await Promise.all([
      selectZoneAndHostInstanceTypes(reqA),
      selectZoneAndHostInstanceTypes(reqB),
    ]);
    const diskChanged = await selectZoneAndHostInstanceTypes({ ...reqA, systemDiskCategory: 'cloud_ssd' });
    expect([
      a.hostInstanceTypes.host0,
      b.hostInstanceTypes.host0,
      diskChanged.hostInstanceTypes.host0,
      actionCalls(spy6, 'DescribePrice').length,
    ]).toEqual(['ecs.a', 'ecs.b', 'ecs.b', 6]);
  });
});

describe('Aliyun OSS managed bucket creation, proof & recovery', () => {
  const scope = {
    cloudWorkspaceId: 'create-oss-space',
    provider: 'alibaba_cloud' as const,
    accountUid: '1672470067548805',
    cloudAccountContextId: 'create-oss-context',
    actorUserId: 'manager',
    isPlatformManager: true,
  };
  const payload = { dedicated: true as const };
  const cutoff = process.env.PLATFORM_BILLING_STARTED_AT;
  const CORS =
    '<CORSConfiguration><CORSRule>' +
    '<AllowedOrigin>*</AllowedOrigin>' +
    '<AllowedMethod>PUT</AllowedMethod><AllowedMethod>GET</AllowedMethod><AllowedMethod>HEAD</AllowedMethod>' +
    '<AllowedHeader>*</AllowedHeader><ExposeHeader>ETag</ExposeHeader>' +
    '</CORSRule></CORSConfiguration>';

  function fixture() {
    const context: SystemCloudAccountContext = {
      provider: 'alibaba_cloud',
      accountUid: scope.accountUid,
      accountUidResolved: true,
      cloudAccountContextId: scope.cloudAccountContextId,
      defaultRegion: 'cn-hangzhou',
      defaultZoneId: 'cn-hangzhou-h',
      imageImportBucket: '',
      accessKeyId: 'fixture-key',
      accessKeySecret: 'fixture-secret',
    };
    let row: any = null;
    let remoteName = '';
    let birth = '2026-10-12T03:04:00.000Z';
    let owner = scope.accountUid;
    let privateAcl = true;
    let unknown = false;
    let unknownAbsent = false;
    let rejected = false;
    let corsFail = false;
    let stsOwner = scope.accountUid;
    let preExisting = false;
    let nonEmpty = false;
    let creates = 0;
    let remoteTags: Record<string, string> = {};
    let overrideTags: Record<string, string> | null = null;
    const copy = (v: any) => v && structuredClone(v);
    const prisma = {
      cloudImageImportBucket: {
        findUnique: jest.fn(async ({ where }: any) =>
          row && Object.entries(where).every(([k, v]) => row[k] === v) ? copy(row) : null,
        ),
        create: jest.fn(async ({ data }: any) => {
          if (row) throw { code: 'P2002' };
          row = {
            id: 'oss-create-id',
            status: 'pending',
            preflightAbsentAt: null,
            creationStartedAt: null,
            creationRequestId: null,
            leaseToken: null,
            leaseExpiresAt: null,
            deletedAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...data,
          };
          return copy(row);
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const matched =
            row &&
            Object.entries(where).every(([k, v]: any) =>
              k === 'OR'
                ? v.some((p: any) =>
                    p.leaseToken === null
                      ? row.leaseToken === null
                      : row.leaseExpiresAt <= p.leaseExpiresAt.lte,
                  )
                : k === 'leaseExpiresAt'
                  ? row.leaseExpiresAt > v.gt
                  : row[k] === v,
            );
          if (!matched) return { count: 0 };
          Object.assign(row, data, { updatedAt: new Date() });
          return { count: 1 };
        }),
      },
      cloudAccountContext: {
        updateMany: jest.fn(async ({ where, data }: any) => {
          if (
            where.cloudWorkspaceId !== scope.cloudWorkspaceId ||
            where.accountUid !== context.accountUid ||
            where.regionId !== context.defaultRegion ||
            where.id !== context.cloudAccountContextId ||
            where.imageImportBucket !== context.imageImportBucket
          )
            return { count: 0 };
          context.imageImportBucket = data.imageImportBucket;
          return { count: 1 };
        }),
      },
    };
    const stub = createPrismaStub();
    const bindings = new BillingOssBindingService(stub.prisma, {
      getSelectedAccountContext: jest.fn(async () => ({ ...context })),
    } as never);
    const service = new AliyunOssManagedBucketService(prisma as never, bindings);
    const res = (body: string, status = 200) =>
      new Response(body, { status, headers: { 'x-oss-request-id': `fixture-${status}` } });
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, opts) => {
      const url = new URL(String(input));
      if (url.hostname === 'sts.aliyuncs.com')
        return Response.json({ AccountId: stsOwner, RequestId: 'sts-proof' });
      const name = url.hostname.split('.')[0]!;
      if (opts?.method === 'PUT' && !url.search) {
        creates++;
        if (rejected) return res('<Error><Code>BucketAlreadyExists</Code></Error>', 409);
        if (!unknownAbsent) {
          remoteName = name;
          remoteTags = Object.fromEntries(
            new URLSearchParams((opts?.headers as Record<string, string>)['x-oss-bucket-tagging']),
          );
        }
        if (unknown) {
          unknown = false;
          throw new Error('timeout');
        }
        return res('');
      }
      if (url.search === '?bucketInfo')
        return remoteName === name || preExisting
          ? res(
              `<BucketInfo><Bucket><Name>${name}</Name>` +
                '<Location>oss-cn-hangzhou</Location><StorageClass>Standard</StorageClass>' +
                `<CreationDate>${birth}</CreationDate><Owner><ID>${owner}</ID></Owner>` +
                '</Bucket></BucketInfo>',
            )
          : res('<Error><Code>NoSuchBucket</Code></Error>', 404);
      if (url.search === '?acl')
        return res(
          `<AccessControlPolicy><Owner><ID>${owner}</ID></Owner><AccessControlList><Grant>${privateAcl ? 'private' : 'public-read'}</Grant></AccessControlList></AccessControlPolicy>`,
        );
      if (url.search === '?tagging')
        return res(
          `<Tagging><TagSet>${Object.entries(overrideTags ?? remoteTags)
            .map(([k, v]) => `<Tag><Key>${k}</Key><Value>${v}</Value></Tag>`)
            .join('')}</TagSet></Tagging>`,
        );
      if (url.search === '?cors' && opts?.method === 'PUT') return res('', corsFail ? 403 : 200);
      if (url.search === '?cors') return res(CORS);
      if (!url.search && opts?.method === 'GET')
        return res(
          `<ListBucketResult><Name>${name}</Name><IsTruncated>false</IsTruncated>${nonEmpty ? '<Contents><Key>other</Key></Contents>' : ''}</ListBucketResult>`,
        );
      throw new Error('Unexpected OSS request');
    });
    return {
      service,
      bindings,
      context,
      row: () => copy(row),
      creates: () => creates,
      create: () => runInCloudWorkspace(scope, () => service.create(payload)),
      ledger: () =>
        runInCloudWorkspace(
          scope,
          async () => (await stub.prisma.billingLedgerResource.findMany())[0] as any,
        ),
      settings: (v: Record<string, any>) => {
        if (v.unknown !== undefined) unknown = v.unknown;
        if (v.unknownAbsent !== undefined) unknownAbsent = v.unknownAbsent;
        if (v.rejected !== undefined) rejected = v.rejected;
        if (v.corsFail !== undefined) corsFail = v.corsFail;
        if (v.stsOwner !== undefined) stsOwner = v.stsOwner;
        if (v.owner !== undefined) owner = v.owner;
        if (v.privateAcl !== undefined) privateAcl = v.privateAcl;
        if (v.preExisting !== undefined) preExisting = v.preExisting;
        if (v.birth !== undefined) birth = v.birth;
        if (v.nonEmpty !== undefined) nonEmpty = v.nonEmpty;
        if (v.tags !== undefined) overrideTags = v.tags;
      },
    };
  }

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-10-12T03:04:00.123Z'));
    process.env.PLATFORM_BILLING_STARTED_AT = '2026-09-30T16:00:00.000Z';
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    if (cutoff === undefined) delete process.env.PLATFORM_BILLING_STARTED_AT;
    else process.env.PLATFORM_BILLING_STARTED_AT = cutoff;
  });

  it('creates a private Standard bucket idempotently, freezes billing proof/cutoff, and handles CORS/lease/confirmation/timeout recovery', async () => {
    const f = fixture();
    const bound = await f.create();
    const row = f.row();
    expect(row).toMatchObject({
      appId: 'not-applicable',
      status: 'available',
      cloudProvider: 'alibaba_cloud',
      creationRequestId: 'fixture-200',
      leaseToken: null,
    });
    expect([bound.bucketName, f.context.imageImportBucket]).toEqual([row.bucketName, row.bucketName]);
    const proof = readAliyunOssDedicatedBilling(await f.ledger())!;
    expect(proof.platformCreation).toMatchObject({
      managedBucketId: row.id,
      creationRequestId: 'fixture-200',
      preflightRequestId: 'fixture-404',
      storageClass: 'Standard',
    });
    expect([
      aliyunOssBindingCoversBillingDay(proof, '2026-10-11'),
      aliyunOssBindingCoversBillingDay(proof, '2026-10-12'),
      aliyunOssBindingCoversBillingDay(
        { ...proof, effectiveStartAt: '2026-10-12T04:00:00.000Z' },
        '2026-10-12',
      ),
    ]).toEqual([false, true, false]);
    expect([await f.create(), f.creates()]).toEqual([bound, 1]);
    expect(bound).not.toHaveProperty('creationNonce');

    for (const key of [
      'creationNonce',
      'preflightRequestId',
      'creationStartedAt',
      'ownerUid',
      'storageClass',
    ] as const) {
      const l = await f.ledger();
      const p = l.tagsSnapshot.aliyunOssDedicatedBilling as any;
      const broken = {
        ...p,
        platformCreation: { ...p.platformCreation, [key]: key === 'preflightRequestId' ? '' : 'unrelated' },
      };
      expect([
        readAliyunOssDedicatedBilling({ ...l, tagsSnapshot: { aliyunOssDedicatedBilling: broken } }),
        aliyunOssBindingCoversBillingDay(broken, '2026-10-12'),
      ]).toEqual([null, false]);
    }

    const fCors = fixture();
    fCors.settings({ corsFail: true });
    await expect(fCors.create()).rejects.toThrow('已创建并登记费用');
    const lCors = await fCors.ledger();
    fCors.settings({ corsFail: false });
    expect([(await fCors.create()).ledgerId, fCors.creates()]).toEqual([lCors.id, 1]);

    const fConc = fixture();
    expect(
      (await Promise.allSettled([fConc.create(), fConc.create()])).filter((v) => v.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(fConc.creates()).toBe(1);

    const fExist = fixture();
    fExist.context.imageImportBucket = 'other';
    await expect(fExist.create()).rejects.toThrow('其他 OSS 桶');
    expect(fExist.creates()).toBe(0);

    const fConf = fixture();
    expect(await validate(Object.assign(new CreateBillingOssBucketDto(), payload))).toHaveLength(0);
    expect(await validate(Object.assign(new CreateBillingOssBucketDto(), {}))).not.toHaveLength(0);
    expect(await runInCloudWorkspace(scope, () => fConf.service.confirmation(payload))).toMatchObject({
      summary: { quantity: 1, retainedForPlatform: true },
    });
    const ops = { executeConfirmed: jest.fn(async (i: any) => i.toolName), audit: jest.fn() };
    expect(
      await runInCloudWorkspace(scope, () =>
        new BillingOssBindingController(fConf.bindings, ops as never, fConf.service).create(
          {
            headers: {},
            adminUser: { id: 'manager', isPlatformManager: true },
            authContext: { source: 'mcp', oauthClientId: 'mcp' },
          } as never,
          payload,
        ),
      ),
    ).toBe('billing_oss_bucket_create');

    // Timeout recovery via atomic nonce tags & unverified/foreign/non-empty/rejected/STS/role guards
    const fTo = fixture();
    fTo.settings({ unknown: true });
    await expect(fTo.create()).rejects.toThrow('结果未知');
    const orig = fTo.row();
    const rec = await fTo.create();
    expect([rec.bucketName, fTo.creates()]).toEqual([orig.bucketName, 1]);
    const pTo = readAliyunOssDedicatedBilling(await fTo.ledger())!;
    expect([
      pTo.platformCreation!.creationRequestId,
      aliyunOssBindingCoversBillingDay(pTo, '2026-10-12'),
      aliyunOssBindingCoversBillingDay(pTo, '2026-10-13'),
    ]).toEqual([null, false, true]);

    const fAbs = fixture();
    fAbs.settings({ unknown: true, unknownAbsent: true });
    await expect(fAbs.create()).rejects.toThrow('结果未知');
    await expect(fAbs.create()).rejects.toThrow('尚待身份核验');
    fAbs.settings({ preExisting: true });
    await expect(fAbs.create()).rejects.toThrow('原子创建标签');
    expect([fAbs.creates(), await fAbs.ledger()]).toEqual([1, undefined]);

    for (const failure of ['missing', 'nonce', 'late_birth'] as const) {
      const fu = fixture();
      fu.settings({ unknown: true });
      await expect(fu.create()).rejects.toThrow('结果未知');
      if (failure === 'missing') fu.settings({ tags: {} });
      if (failure === 'nonce')
        fu.settings({
          tags: {
            PlatformManagedBucketId: fu.row().id,
            PlatformCreationNonce: 'wrong',
            CloudWorkspaceId: scope.cloudWorkspaceId,
          },
        });
      if (failure === 'late_birth') {
        fu.settings({ birth: '2026-10-12T03:10:00.000Z' });
        jest.setSystemTime(new Date('2026-10-12T04:00:00Z'));
      }
      await expect(fu.create()).rejects.toThrow();
      expect([fu.creates(), await fu.ledger()]).toEqual([1, undefined]);
      jest.setSystemTime(new Date('2026-10-12T03:04:00.123Z'));
    }
    for (const bad of [
      { tags: {} },
      { owner: '999' },
      { privateAcl: false },
      { birth: '2026-10-11T00:00:00.000Z' },
      { nonEmpty: true },
    ]) {
      const fb = fixture();
      fb.settings(bad);
      await expect(fb.create()).rejects.toThrow();
      expect([await fb.ledger(), fb.creates()]).toEqual([undefined, 1]);
    }
    for (const rej of [{ rejected: true }, { preExisting: true }]) {
      const fr = fixture();
      fr.settings(rej);
      await expect(fr.create()).rejects.toThrow();
      const n = fr.creates();
      await expect(fr.create()).rejects.toThrow('不会接管');
      expect(fr.creates()).toBe(n);
    }
    const fSts = fixture();
    fSts.settings({ stsOwner: '999' });
    await expect(fSts.create()).rejects.toThrow('主账号身份未确认');
    expect(fSts.creates()).toBe(0);
    await expect(
      runInCloudWorkspace({ ...scope, isPlatformManager: false }, () => fSts.service.create(payload)),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
