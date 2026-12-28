import type { BillingLedgerResourceRecord, CreateBillingLineItemInput, RangeResourceSummary } from '../src/admin/admin.repository';
import { aliyunPackSnapshotBaselineIssue } from '../src/admin/aliyun-snapshot-ecs-evidence';
import { BillingBssClient } from '../src/admin/billing-bss-client';
import { cdtBillingIdentity } from '../src/admin/billing-classifier';
import { releaseRangeInstanceBillingLedger, syncRangeInstanceBillingLedger } from '../src/admin/billing-ledger-sync';
import { BillingLifecycleController } from '../src/admin/billing-lifecycle.controller';
import { aliyunOssBindingCoversBillingDay, readAliyunOssDedicatedBilling, refreshAliyunOssBindingVerification } from '../src/admin/billing-oss-binding-proof';
import { BillingOssBindingController } from '../src/admin/billing-oss-binding.controller';
import { BillingOssBindingService } from '../src/admin/billing-oss-binding.service';
import { billRegionConflict, isPlatformCreatedLedger, loadPlatformBillingProof, pendingPlatformBillingEvidence } from '../src/admin/billing-platform-scope';
import { BillingReconciliationService } from '../src/admin/billing-reconciliation.service';
import { BillingSyncService } from '../src/admin/billing-sync.service';
import { systemDiskBillingCoverage } from '../src/admin/billing-system-disk-coverage';
import { BillingService, platformBillingItems } from '../src/admin/billing.service';
import { BindBillingOssBucketDto } from '../src/admin/dto/billing-oss-binding.dto';
import type { SystemCloudAccountContext, SystemConfigService } from '../src/admin/system-config.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { PrismaAdminRepository } from '../src/database/prisma-admin.repository';
import type { OperationControlService } from '../src/operations/operation-control.service';
import { createProvenBillingLedger } from './support/create-billing-fixture';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';
import { createTencentBillingProof, TENCENT_BILLING_DAY as DAY, signedTencentBillingResponse, TENCENT_BILLING_WINDOW, tencentBill, tencentBillingContext, tencentBillingSync, TENCENT_BILLING_WINDOW as WINDOW } from './support/create-tencent-billing-fixture';
import { ForbiddenException } from '@nestjs/common';
import { validate } from 'class-validator';

describe('billing-oss-binding', () => {
const scope = { cloudWorkspaceId: 'oss-space', provider: 'alibaba_cloud' as const, accountUid: '1672470067548805',
  cloudAccountContextId: 'context-oss', actorUserId: 'manager', isPlatformManager: true };

const context: SystemCloudAccountContext = { provider: 'alibaba_cloud', accountUid: scope.accountUid, accountUidResolved: true,
  cloudAccountContextId: scope.cloudAccountContextId, defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h',
  imageImportBucket: 'platform-only', accessKeyId: 'fixture-key', accessKeySecret: 'fixture-secret' };

const payload: BindBillingOssBucketDto = { bucketName: 'platform-only', dedicated: true, effectiveStartAt: '2026-09-01T00:00:00+08:00' };

function bucketXml(overrides: Partial<{ bucket: string; uid: string; region: string; birth: string }> = {}) {
  return `<?xml version="1.0"?><BucketInfo><Bucket><Name>${overrides.bucket ?? 'platform-only'}</Name><Location>oss-${overrides.region ?? 'cn-hangzhou'}</Location><CreationDate>${overrides.birth ?? '2026-08-01T00:00:00.000Z'}</CreationDate><Owner><ID>${overrides.uid ?? scope.accountUid}</ID></Owner></Bucket></BucketInfo>`;
}

function fixture() {
  const repository = createMemoryAdminRepository();
  const config = { getSelectedAccountContext: jest.fn(async () => ({ ...context })) } as unknown as SystemConfigService;
  const service = new BillingOssBindingService(repository, config);
  const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(bucketXml(), { status: 200, headers: { 'x-oss-request-id': 'official-request' } }));
  return { repository, config, service, fetchMock, bind: (input = payload) => runInCloudWorkspace(scope, () => service.bind(input)),
    ledger: () => runInCloudWorkspace(scope, async () => (await repository.listBillingLedgerResources())[0]) };
}

const originalStart = process.env.PLATFORM_BILLING_STARTED_AT;

beforeEach(() => { jest.useFakeTimers().setSystemTime(new Date('2026-10-12T00:00:00Z')); process.env.PLATFORM_BILLING_STARTED_AT = '2026-09-30T16:00:00.000Z'; });

afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); if (originalStart === undefined) delete process.env.PLATFORM_BILLING_STARTED_AT; else process.env.PLATFORM_BILLING_STARTED_AT = originalStart; });

it('uses the verified active account for ordinary workspace requests while refusing an explicit mismatched context', async () => {
  const f = fixture();
  expect(await runInCloudWorkspace({ ...scope, cloudAccountContextId: undefined }, () => f.service.contextForWrite(false))).toMatchObject({
    cloudAccountContextId: context.cloudAccountContextId, accountUid: scope.accountUid });
  await expect(runInCloudWorkspace({ ...scope, cloudAccountContextId: 'context-other' }, () => f.service.contextForWrite(false))).rejects.toThrow('请选择已验证');
  expect(f.fetchMock).not.toHaveBeenCalled();
});

it('does not infer ownership from configured bucket; binds only verified dedicated statement and preserves immutable evidence', async () => {
  const f = fixture();
  expect(await runInCloudWorkspace(scope, () => f.service.list())).toEqual([]);
  const bound = await f.bind();
  const ledger = await f.ledger();
  expect(bound).toMatchObject({ bucketName: payload.bucketName, cloudAccountUid: scope.accountUid, effectiveStartAt: '2026-09-30T16:00:00.000Z', status: 'active' });
  expect(ledger).toMatchObject({ cloudWorkspaceId: scope.cloudWorkspaceId, billingScope: 'platform', ownerUserId: null,
    rangeInstanceId: null, sourceProvisionJobId: null, releasedAt: null });
  const proof = readAliyunOssDedicatedBilling(ledger)!;
  expect(proof).toMatchObject({ version: 1, dedicated: true, bucketCreatedAt: '2026-08-01T00:00:00.000Z', officialRequestId: 'official-request', declaredByUserId: 'manager' });
  expect(await f.bind()).toEqual(bound);
  expect(await f.ledger()).toEqual(ledger);
  const [url, options] = f.fetchMock.mock.calls[0];
  expect(url).toBe('https://platform-only.oss-cn-hangzhou.aliyuncs.com/?bucketInfo');
  expect(options).toMatchObject({ method: 'GET', redirect: 'error', headers: { Authorization: expect.stringMatching(/^OSS fixture-key:/) } });
});

it('starts no earlier than new bucket birth even when current platform cutoff is earlier', async () => {
  const f = fixture(); f.fetchMock.mockImplementation(async () => new Response(bucketXml({ birth: '2026-10-03T03:04:00Z' }), { headers: { 'x-oss-request-id': 'birth' } }));
  const bound = await f.bind();
  expect(bound.effectiveStartAt).toBe('2026-10-03T03:04:00.000Z');
  const proof = readAliyunOssDedicatedBilling(await f.ledger())!;
  expect(aliyunOssBindingCoversBillingDay(proof, '2026-10-03')).toBe(false);
  expect(aliyunOssBindingCoversBillingDay(proof, '2026-10-04')).toBe(true);
});

it.each([{ uid: '999' }, { bucket: 'other-business' }, { region: 'cn-beijing' }, { birth: '2027-01-01T00:00:00Z' }])('rejects mismatched official bucket identity %j', async overrides => {
  const f = fixture(); f.fetchMock.mockImplementation(async () => new Response(bucketXml(overrides), { headers: { 'x-oss-request-id': 'id' } }));
  await expect(f.bind()).rejects.toThrow('未绑定费用');
  expect(await f.ledger()).toBeUndefined();
});

it.each([
  { ...payload, bucketName: 'other-business' }, { ...payload, dedicated: false }, { ...payload, effectiveStartAt: 'now' },
  { ...payload, effectiveStartAt: '2027-01-01T00:00:00Z' }, { ...payload, bucketName: 'bad/path' },
])('rejects statements outside configured dedicated bucket/date %j before cloud access', async input => {
  const f = fixture(); await expect(f.bind(input as BindBillingOssBucketDto)).rejects.toThrow(); expect(f.fetchMock).not.toHaveBeenCalled();
});

it('rejects non-managers, read-only spaces and frozen UID/context mismatch before any write', async () => {
  const f = fixture();
  await expect(runInCloudWorkspace({ ...scope, isPlatformManager: false }, () => f.service.bind(payload))).rejects.toBeInstanceOf(ForbiddenException);
  await expect(runInCloudWorkspace({ ...scope, isReadOnly: true }, () => f.service.bind(payload))).rejects.toBeInstanceOf(ForbiddenException);
  await expect(runInCloudWorkspace({ ...scope, accountUid: 'different' }, () => f.service.bind(payload))).rejects.toThrow('已验证');
  await expect(runInCloudWorkspace({ ...scope, cloudAccountContextId: 'different' }, () => f.service.bind(payload))).rejects.toThrow('已验证');
  expect(f.fetchMock).not.toHaveBeenCalled();
});

it('will not take over existing unproved ledger or overwrite a prior declaration date', async () => {
  const f = fixture(); await f.bind(); const before = await f.ledger();
  await expect(f.bind({ ...payload, effectiveStartAt: '2026-10-02T00:00:00+08:00' })).rejects.toThrow('不能覆盖历史');
  expect(await f.ledger()).toEqual(before);
  await runInCloudWorkspace(scope, () => f.repository.updateBillingLedgerResource(before.id, { tagsSnapshot: { unrelated: true } }));
  await expect(f.bind()).rejects.toThrow('不能覆盖历史');
});

it('terminates statement without pretending bucket was deleted; first terminal time cannot move in a later CAS race', async () => {
  const f = fixture(); const bound = await f.bind(); const stale = await f.ledger();
  const ended = await runInCloudWorkspace(scope, () => f.service.end(bound.ledgerId));
  expect(ended).toMatchObject({ status: 'ended', effectiveEndAt: '2026-10-12T00:00:00.000Z' });
  jest.setSystemTime(new Date('2026-10-13T00:00:00Z'));
  expect(await runInCloudWorkspace(scope, () => f.repository.endOssBillingBinding(stale, new Date()))).toBe(false);
  expect(await runInCloudWorkspace(scope, () => f.service.end(bound.ledgerId))).toEqual(ended);
  const ledger = await f.ledger(); expect(ledger.releasedAt).toBeNull();
  const proof = readAliyunOssDedicatedBilling(ledger)!;
  expect(aliyunOssBindingCoversBillingDay(proof, '2026-09-30')).toBe(false);
  expect(aliyunOssBindingCoversBillingDay(proof, '2026-10-01')).toBe(true);
  expect(aliyunOssBindingCoversBillingDay(proof, '2026-10-11')).toBe(true);
  expect(aliyunOssBindingCoversBillingDay(proof, '2026-10-12')).toBe(false);
  await expect(f.bind()).rejects.toThrow('已终止');
  expect(await runInCloudWorkspace({ ...scope, cloudWorkspaceId: 'different' }, () => f.service.list())).toEqual([]);
  await expect(runInCloudWorkspace({ ...scope, cloudWorkspaceId: 'different' }, () => f.service.end(bound.ledgerId))).rejects.toThrow('当前工作空间');
});

it.each(['cloudWorkspaceId', 'cloudAccountUid', 'cloudResourceId', 'regionId', 'billingScope', 'ownerUserId', 'sourceProvisionJobId'] as const)('proof rejects mismatched ledger %s', async key => {
  const f = fixture(); await f.bind(); const ledger = await f.ledger();
  expect(readAliyunOssDedicatedBilling({ ...ledger, [key]: 'external' })).toBeNull();
});

it('rejects recreated names and unavailable re-verification without modifying statement or historical amount', async () => {
  const f = fixture(); await f.bind(); const ledger = await f.ledger();
  expect(await refreshAliyunOssBindingVerification(ledger, context)).toEqual({ verified: true, reason: null });
  f.fetchMock.mockImplementation(async () => new Response(bucketXml({ birth: '2026-10-11T00:00:00Z' }), { headers: { 'x-oss-request-id': 'recreated' } }));
  expect(await refreshAliyunOssBindingVerification(ledger, context)).toEqual({ verified: false, reason: 'OSS_BUCKET_RECREATED' });
  f.fetchMock.mockImplementation(async () => new Response('denied', { status: 403 }));
  expect(await refreshAliyunOssBindingVerification(ledger, context)).toEqual({ verified: false, reason: 'OSS_BUCKET_VERIFY_HTTP_403' });
  expect(await f.ledger()).toEqual(ledger);
});

it('strict DTO requires explicit true dedicated declaration and fixed ISO offset', async () => {
  expect(await validate(Object.assign(new BindBillingOssBucketDto(), payload))).toHaveLength(0);
  expect(await validate(Object.assign(new BindBillingOssBucketDto(), { ...payload, dedicated: undefined, effectiveStartAt: '2026-10-01' }))).not.toHaveLength(0);
});

it('Prisma terminal CAS predicates identity and complete evidence and never marks cloud release', async () => {
  const f = fixture(); await f.bind(); const ledger = await f.ledger();
  const prisma = { billingLedgerResource: { updateMany: jest.fn(async () => ({ count: 1 })) } };
  const repository = new PrismaAdminRepository(prisma as never);
  expect(await runInCloudWorkspace(scope, () => repository.endOssBillingBinding(ledger, new Date()))).toBe(true);
  expect(prisma.billingLedgerResource.updateMany).toHaveBeenCalledWith({ where: expect.objectContaining({ id: ledger.id,
    cloudWorkspaceId: scope.cloudWorkspaceId, cloudAccountUid: scope.accountUid, cloudResourceType: 'oss_bucket', releasedAt: null,
    sourceProvisionJobId: null, tagsSnapshot: { equals: ledger.tagsSnapshot } }), data: { tagsSnapshot: expect.objectContaining({
      aliyunOssDedicatedBilling: expect.objectContaining({ effectiveEndAt: '2026-10-12T00:00:00.000Z' }) }) } });
  prisma.billingLedgerResource.updateMany.mockClear();
  expect(await runInCloudWorkspace({ ...scope, cloudWorkspaceId: 'foreign' }, () => repository.endOssBillingBinding(ledger, new Date()))).toBe(false);
  expect(prisma.billingLedgerResource.updateMany).not.toHaveBeenCalled();
});

it('controller requires manager and sends MCP mutation through existing confirmation contract', async () => {
  const f = fixture();
  const operations = { executeConfirmed: jest.fn(async input => ({ confirmed: input.toolName })), audit: jest.fn(async () => null) };
  const controller = new BillingOssBindingController(f.service, operations as unknown as OperationControlService);
  const request = { headers: {}, adminUser: { id: 'manager', role: 'admin', isPlatformManager: true },
    authContext: { user: { id: 'manager', role: 'admin' }, source: 'mcp', oauthClientId: 'mcp-gateway' } };
  await expect(controller.bind({ ...request, adminUser: { ...request.adminUser, isPlatformManager: false } } as never, payload)).rejects.toBeInstanceOf(ForbiddenException);
  expect(await controller.bind(request as never, payload)).toEqual({ confirmed: 'billing_oss_bucket_bind' });
  expect(operations.executeConfirmed).toHaveBeenCalledWith(expect.objectContaining({ arguments: payload, targetType: 'billing_oss_bucket_binding' }));
  expect(f.fetchMock).not.toHaveBeenCalled();
});
});

describe('billing-platform-scope', () => {
const DAY = '2026-10-01';

const UID = 'platform-cloud';

const base = { cloudAccountUid: UID, regionId: 'cn-hangzhou', cloudResourceId: 'i-owned', cloudResourceType: 'ecs' as const,
  billingScope: 'platform' as const, billingStartAt: new Date('2026-09-01') };

const bill = (overrides: Record<string, unknown> = {}) => ({ OwnerID: UID, Region: 'cn-hangzhou', ProductCode: 'ecs', InstanceID: 'i-owned', Currency: 'CNY', PretaxAmount: 1, BillingDate: DAY, ...overrides });

const sync = (repository: ReturnType<typeof createMemoryAdminRepository>, rows: Record<string, unknown>[]) => new BillingSyncService(repository,
  { listDailyBillingItems: async () => rows } as unknown as BillingBssClient,
  { getAccountContext: async () => ({ provider: 'alibaba_cloud', accountUid: UID, accountUidResolved: true, defaultRegion: 'cn-hangzhou', imageImportBucket: 'configured-shared-bucket' }) } as unknown as SystemConfigService).syncRange({ startAt: DAY, endAt: DAY });

async function snapshotFixture() {
  const repository = createMemoryAdminRepository();
  const artifact = await repository.createPackedImageArtifact({ cloudAccountContextId: 'context', cloudAccountUid: UID, regionId: 'cn-hangzhou', ownerUserId: 'user-1', sourceRangeInstanceId: 'source-range', sourceHostKey: 'host', sourceInstanceId: 'i-owned', sourceDiskIds: ['d-owned'] });
  await repository.updatePackedImageArtifact(artifact.id, { imageId: 'm-owned', backingSnapshotIds: ['s-owned'] });
  const ledger = await repository.createBillingLedgerResource({ ...base, cloudResourceId: 's-owned', cloudResourceType: 'snapshot', billingScope: 'user', ownerUserId: 'user-1', rangeInstanceId: 'source-range', billingStartAt: artifact.createdAt });
  return { repository, artifact, ledger };
}

afterEach(() => jest.useRealTimers());

describe('platform-created billing scope', () => {
  it.each(['ecs', 'disk', 'eip', 'nat_gateway'] as const)('matches actual source jobs for %s resources, including failed launches', async type => {
    const repository = createMemoryAdminRepository();
    const f = await createProvenBillingLedger(repository, { ...base, cloudResourceType: type });
    await repository.updateProvisionJob(f.job.id, { status: 'failed' });
    const proof = await loadPlatformBillingProof(repository);
    expect(isPlatformCreatedLedger(f.ledger, proof)).toBe(true);
  });

  it('retains each learner and staff owner across administrative retries, and holds conflicting charges for review', async () => {
    const repository = createMemoryAdminRepository();
    const owners = ['learner-owner', 'teacher-owner', 'range-author-owner'];
    const ownedCharges = [];
    for (const ownerUserId of owners) {
      const { ledger, instance } = await createProvenBillingLedger(repository, { ...base, cloudResourceId: `i-${ownerUserId}`,
        billingScope: 'user', ownerUserId });
      const retry = await repository.createProvisionJob({ rangeInstanceId: instance.id, jobType: 'retry', triggeredBy: 'admin-operator' });
      await repository.updateRangeInstance(instance.id, { lastJobId: retry.id });
      ownedCharges.push(bill({ InstanceID: ledger.cloudResourceId, Tag: `key:PlatformScope value:user; key:PlatformUserId value:${ownerUserId}` }));
    }
    const shared = await createProvenBillingLedger(repository, { ...base, cloudResourceId: 'i-shared', ownerUserId: owners[0],
      billingScope: 'user', tagsSnapshot: { PlatformNetworkProfileKey: 'shared-network' } });
    const sharedCharge = bill({ InstanceID: shared.ledger.cloudResourceId, Tag: 'key:PlatformNetworkProfileKey value:shared-network' });
    const conflicting = bill({ ...ownedCharges[0], PretaxAmount: 7, Tag: 'key:PlatformScope value:user; key:PlatformUserId value:admin-operator' });
    await sync(repository, [...ownedCharges, ownedCharges[0], sharedCharge, conflicting]);
    const fees = await repository.listBillingLineItems();
    expect(fees).toHaveLength(4);
    expect(new Set(fees.map(row => row.sourceFingerprint)).size).toBe(4);
    expect(fees.map(row => row.ownerUserId)).toEqual(expect.arrayContaining([...owners, null]));
    expect(fees.find(row => row.matchedLedgerId === shared.ledger.id)).toMatchObject({ billingScope: 'platform', ownerUserId: null });
    expect((await repository.listBillingLedgerResources()).find(row => row.id === shared.ledger.id)).toMatchObject({
      billingScope: 'user', ownerUserId: owners[0],
    });
    expect(await repository.listBillingAnomalies()).toEqual([expect.objectContaining({ rawPayload: expect.objectContaining({
      __platformBillingScope: expect.objectContaining({ kind: 'source_pending' }),
    }) })]);
    const oldLedgerRow = fees.find(row => row.ownerUserId === owners[0])!;
    const proof = await loadPlatformBillingProof(repository);
    expect(platformBillingItems([{ ...oldLedgerRow, rawPayload: conflicting }], proof)).toEqual([]);
    expect(platformBillingItems(fees, proof).map(row => row.ownerUserId)).toEqual(expect.arrayContaining([...owners, null]));
  });

  it('does not accept tagged external resources or a forged range reference without a creation job', async () => {
    const repository = createMemoryAdminRepository();
    await repository.createBillingLedgerResource({ ...base, rangeInstanceId: 'some-range', tagsSnapshot: { CreatedBy: 'cyber-range-platform' } });
    await sync(repository, [bill({ Tag: 'key:CreatedBy value:cyber-range-platform; key:PlatformScope value:platform' })]);
    expect(await repository.listBillingLineItems()).toEqual([]);
    expect(await repository.listBillingAnomalies()).toEqual([]);
  });

  it('requires the recorded account and region and refuses an unrelated job', async () => {
    const repository = createMemoryAdminRepository();
    const f = await createProvenBillingLedger(repository, base);
    await repository.updateBillingLedgerResource(f.ledger.id, { cloudAccountUid: 'other-account' });
    expect((await loadPlatformBillingProof(repository)).createdLedgerIds.size).toBe(0);
    await repository.updateBillingLedgerResource(f.ledger.id, { cloudAccountUid: UID, sourceProvisionJobId: 'made-up-job' });
    expect((await loadPlatformBillingProof(repository)).createdLedgerIds.size).toBe(0);
  });

  it('keeps a legacy range source with a failed create job visible when the ledger job link is missing', async () => {
    const repository = createMemoryAdminRepository();
    const { ledger, job } = await createProvenBillingLedger(repository, base);
    await repository.updateProvisionJob(job.id, { status: 'failed' });
    await repository.updateBillingLedgerResource(ledger.id, { sourceProvisionJobId: null });
    const proof = await loadPlatformBillingProof(repository);
    expect(proof.createdLedgerIds.has(ledger.id)).toBe(false);
    expect(proof.unverifiedSourceLedgerIds.has(ledger.id)).toBe(true);
  });

  it('keeps a real creation source visible for investigation when owner scope has been overwritten', async () => {
    const repository = createMemoryAdminRepository();
    const { ledger } = await createProvenBillingLedger(repository, { ...base, billingScope: 'user', ownerUserId: 'user-1' });
    await repository.updateBillingLedgerResource(ledger.id, { billingScope: 'platform' });
    const proof = await loadPlatformBillingProof(repository);
    expect(proof.createdLedgerIds.has(ledger.id)).toBe(false);
    expect(proof.unverifiedSourceLedgerIds.has(ledger.id)).toBe(true);
  });

  it('keeps historical creation proof when successful cleanup cleared the resource summary', async () => {
    const repository = createMemoryAdminRepository();
    const f = await createProvenBillingLedger(repository, base);
    await repository.updateRangeInstance(f.instance.id, { resourceSummary: null, status: 'destroyed' });
    expect((await loadPlatformBillingProof(repository)).createdLedgerIds.has(f.ledger.id)).toBe(true);
    await sync(repository, [bill()]);
    expect(await repository.listBillingLineItems()).toHaveLength(1);
  });

  it('does not claim an imported catalog image, its tagged snapshot, or an entire configured bucket', async () => {
    const repository = createMemoryAdminRepository();
    for (const [cloudResourceId, cloudResourceType] of [['m-collected', 'image'], ['s-collected', 'snapshot'], ['configured-shared-bucket', 'oss_bucket']] as const) {
      await repository.createBillingLedgerResource({ ...base, cloudResourceId, cloudResourceType, platformImageAssetId: 'collected-asset', tagsSnapshot: { PlatformImageAssetId: 'collected-asset', PlatformImageImportJobId: 'forged' } });
    }
    await sync(repository, [bill({ ProductCode: 'image', InstanceID: 'm-collected' }), bill({ ProductCode: 'snapshot', InstanceID: 's-collected' }), bill({ ProductCode: 'oss', InstanceID: 'configured-shared-bucket;standard' })]);
    expect(await repository.listBillingLineItems()).toEqual([]);
    expect(await repository.listBillingAnomalies()).toEqual([]);
  });

  it('charges proven resources after local release and applies refunds without double-counted anomalies', async () => {
    const repository = createMemoryAdminRepository();
    const f = await createProvenBillingLedger(repository, { ...base, releasedAt: new Date('2026-09-02') });
    await sync(repository, [bill(), bill({ Item: 'Refund', PretaxAmount: -0.4 })]);
    expect(await repository.listBillingLineItems()).toEqual(expect.arrayContaining([expect.objectContaining({ pretaxAmount: -0.4, matchedLedgerId: f.ledger.id }), expect.objectContaining({ pretaxAmount: 1, matchedLedgerId: f.ledger.id, rawPayload: expect.objectContaining({ __platformPostReleaseCharge: true }) })]));
    expect(await repository.listBillingAnomalies()).toEqual([]);
  });

  it('ignores external aggregates without platform snapshot or upload candidates', async () => {
    const repository = createMemoryAdminRepository();
    await createProvenBillingLedger(repository, base);
    await sync(repository, [bill({ ProductCode: 'snapshot', InstanceID: 'cn-hangzhou' }), bill({ ProductCode: 'oss', InstanceID: 'cn-hangzhou;standard' })]);
    expect(await repository.listBillingAnomalies()).toEqual([]);
  });

  it('retains only same-account same-region live snapshot candidates and preserves their source proof after ECS release', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-09-01'));
    const { repository, ledger } = await snapshotFixture();
    const proof = await loadPlatformBillingProof(repository);
    const evidence = pendingPlatformBillingEvidence({ line: bill({ ProductCode: 'snapshot', InstanceID: 'cn-hangzhou', SplitItemID: 'i-owned' }), cloudAccountUid: UID, billingDate: DAY, proof });
    expect(evidence).toEqual({ kind: 'aggregate_pending', ledgerIds: [ledger.id], imageImportJobIds: [] });
    for (const line of [bill({ ProductCode: 'snapshot', InstanceID: 'cn-beijing', Region: 'cn-beijing' }), bill({ ProductCode: 'snapshot', InstanceID: 'cn-hangzhou', SplitItemID: 'i-external' })]) {
      expect(pendingPlatformBillingEvidence({ line, cloudAccountUid: UID, billingDate: DAY, proof })).toBeNull();
    }
  });

  it('repairs catalog-overwritten image attribution from exact persisted pack artifacts without reopening released resources', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-09-01'));
    const { repository, ledger } = await snapshotFixture();
    await repository.updateBillingLedgerResource(ledger.id, { billingScope: 'platform', ownerUserId: null, rangeInstanceId: null, releasedAt: new Date('2026-09-30') });
    jest.setSystemTime(new Date('2026-10-09'));
    await sync(repository, [bill({ ProductCode: 'snapshot', InstanceID: 's-owned' })]);
    expect(await repository.listBillingLineItems()).toEqual([expect.objectContaining({ ownerUserId: null, billingScope: 'platform' })]);
    expect((await repository.listBillingLedgerResources())[0]).toMatchObject({ ownerUserId: 'user-1', billingScope: 'user', releasedAt: new Date('2026-09-30') });
  });

  it('rejects contradictory region fields without losing the known platform-resource investigation', async () => {
    const repository = createMemoryAdminRepository();
    await createProvenBillingLedger(repository, base);
    await sync(repository, [bill({ RegionId: 'cn-beijing' })]);
    expect(await repository.listBillingLineItems()).toEqual([]);
    const pending = await repository.listBillingAnomalies();
    expect(pending).toHaveLength(1);
    expect(pending[0].rawPayload).toMatchObject({ __platformBillingScope: { kind: 'source_pending' } });
  });
});
});

describe('billing-resource-query-paths', () => {
const day = '2026-10-14';

const scope = { cloudWorkspaceId: 'network-bill-paths', provider: 'alibaba_cloud' as const, accountUid: '100001', actorUserId: 'alice', isPlatformManager: true };

const context: any = { provider: scope.provider, accountUid: scope.accountUid, accountUidResolved: true, cloudAccountContextId: 'fixture-context', defaultRegion: 'cn-beijing', accessKeyId: 'fixture-key', accessKeySecret: 'fixture-secret' };

const config: any = { getAccountContext: async () => context, getExecutionAccountContext: async () => context };

const inScope = <T>(work: () => Promise<T>) => runInCloudWorkspace(scope, work);

const line = (overrides = {}) => ({ OwnerID: scope.accountUid, BillingDate: day, SplitBillingDate: day, ProductCode: 'cbwp', InstanceID: 'cbwp-parent', Region: 'cn-beijing', Currency: 'CNY', CommodityCode: 'cbwp', BillingItemCode: 'Bandwidth', Item: 'PayAsYouGoBill', PretaxAmount: 2, ...overrides });

const response = (rows: unknown[]) => new Response(JSON.stringify({ Success: true, Code: 'Success', RequestId: 'official-filter', Data: { AccountID: scope.accountUid, BillingCycle: '2026-10', TotalCount: rows.length, Items: rows } }));

async function fixture() {
  const repository = createMemoryAdminRepository();
  const origin = await createProvenBillingLedger(repository, { cloudAccountUid: scope.accountUid, cloudResourceId: 'eip-owned', cloudResourceType: 'eip', regionId: 'cn-beijing', ownerUserId: 'alice', billingScope: 'user', billingStartAt: new Date(day) });
  const bss = { listDailyBillingItems: jest.fn().mockResolvedValue([]), listDailySplitBillingItems: jest.fn().mockResolvedValue([]) };
  const sync = new BillingSyncService(repository, bss as any, config);
  const store: any = { snapshotArchive: async () => null, enqueue: jest.fn().mockResolvedValue({ id: 'planner' }), setMode: jest.fn(), settings: async () => ({ mode: 'resource' }) };
  const data: any = { entries: [{ id: 'entry', resources: [{ ledgerId: origin.ledger.id }] }], scope, settings: { workspace: { provider: scope.provider }, mode: 'resource', generation: 0 }, window: { startAtText: day, endAtText: day } };
  store.tasks = async () => data.tasks ?? [];
  const service = new BillingReconciliationService(store, { load: async () => data, loadProof: async () => data } as any, repository, config, bss as any, sync);
  const task: any = { id: 'query', kind: 'direct', billingDate: new Date(day), instanceId: 'eip-owned', cloudAccountUid: scope.accountUid, regionId: 'cn-beijing', targetLedgerIds: [origin.ledger.id] };
  return { repository, origin, bss, sync, store, service, task, data };
}

describe('resource-filtered EIP and snapshot billing paths', () => {
  beforeEach(() => jest.useFakeTimers().setSystemTime(new Date(day)));
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });
  it('discovers the EIP split across products while keeping the exact resource, date and account filters', async () => {
    const fetcher = jest.spyOn(global, 'fetch').mockResolvedValue(response([line({ SplitItemID: 'eip-owned' })]));
    const client = new BillingBssClient(config);
    await client.listDailySplitBillingItems({ billingDate: day, splitItemId: 'eip-owned' }, context);
    const params = new URL(String(fetcher.mock.calls[0][0])).searchParams;
    expect(params.get('SplitItemID')).toBe('eip-owned'); expect(params.has('ProductCode')).toBe(false);
    expect(params.get('BillOwnerId')).toBe(scope.accountUid); expect(params.get('IsHideZeroCharge')).toBe('false');
    await expect(client.listDailySplitBillingItems({ billingDate: day }, context)).rejects.toThrow('Invalid split');
  });
  it.each(['resource', 'account', 'date'])('rejects an unrelated %s in a filtered EIP split response', async mismatch => {
    jest.spyOn(global, 'fetch').mockResolvedValue(response([line({ SplitItemID: mismatch === 'resource' ? 'eip-foreign' : 'eip-owned', OwnerID: mismatch === 'account' ? '200002' : scope.accountUid, SplitBillingDate: mismatch === 'date' ? '2026-10-15' : day })]));
    await expect(new BillingBssClient(config).listDailySplitBillingItems({ billingDate: day, splitItemId: 'eip-owned' }, context)).rejects.toThrow();
  });
  it('limits historical native-ID discovery to the original range tag', async () => {
    const fetcher = jest.spyOn(global, 'fetch').mockResolvedValue(response([]));
    await new BillingBssClient(config).listDailySplitBillingItems({ billingDate: day, tagFilter: { key: 'RangeInstanceId', value: 'original-range' } }, context);
    const params = new URL(String(fetcher.mock.calls[0][0])).searchParams;
    expect(params.get('TagFilter.1.TagKey')).toBe('RangeInstanceId'); expect(params.get('TagFilter.1.TagValues.1')).toBe('original-range');
    expect(params.get('BillOwnerId')).toBe(scope.accountUid);
  });
  it.each(['matching', 'foreign', 'missing'])('validates the returned original range tag: %s', async state => {
    jest.spyOn(global, 'fetch').mockResolvedValue(response([line({ SplitItemID: 'eip-owned', Tag: state === 'missing' ? undefined : `key:RangeInstanceId value:${state === 'matching' ? 'original-range' : 'foreign-range'}; key:CloudProvider value:alibaba_cloud` })]));
    const read = new BillingBssClient(config).listDailySplitBillingItems({ billingDate: day, tagFilter: { key: 'RangeInstanceId', value: 'original-range' } }, context);
    if (state === 'matching') await expect(read).resolves.toHaveLength(1);
    else await expect(read).rejects.toThrow('BILLING_TAG_FILTER_UNVERIFIED');
  });
  it('adopts only the exact EIP share after the entire parent group balances, including an external remainder', async () => inScope(async () => {
    const f = await fixture();
    f.bss.listDailySplitBillingItems.mockResolvedValue([line({ SplitItemID: 'eip-owned', PretaxAmount: 0.75 }), line({ SplitItemID: 'eip-external', PretaxAmount: 1.25 })]);
    const result = await f.sync.prepareScopedRows({ billingDate: day, context, items: [line()], splitInstanceId: 'cbwp-parent', splitProducts: ['cbwp'] });
    expect(result.issue).toBeUndefined(); expect(result.groups.flatMap(g => g.items)).toMatchObject([{ cloudResourceId: 'eip-owned', pretaxAmount: 0.75 }]);
    expect(result.coveredCategories?.[f.origin.ledger.id]).toEqual(['network_usage']);
    f.bss.listDailySplitBillingItems.mockResolvedValue([line({ SplitItemID: 'eip-owned', PretaxAmount: 0.75 })]);
    const unsafe = await f.sync.prepareScopedRows({ billingDate: day, context, items: [line()], splitInstanceId: 'cbwp-parent', splitProducts: ['cbwp'] });
    expect(unsafe.issue?.code).toBe('ALLOCATION_PENDING'); expect(unsafe.groups).toEqual([]);
  }));
  it('finds shared-bandwidth fees when the native EIP bill is empty without querying all account bills', async () => inScope(async () => {
    const f = await fixture(); const proof = await loadPlatformBillingProof(f.repository);
    f.bss.listDailyBillingItems.mockImplementation(async input => input.instanceId === 'cbwp-parent' ? [line()] : []);
    f.bss.listDailySplitBillingItems.mockImplementation(async input => input.splitItemId ? [line({ SplitItemID: 'eip-owned', PretaxAmount: 0.75 })] : [line({ SplitItemID: 'eip-owned', PretaxAmount: 0.75 }), line({ SplitItemID: 'eip-external', PretaxAmount: 1.25 })]);
    const result = await (f.service as any).query({ task: f.task }, context, proof);
    expect(result.coveredLedgerIds).toEqual([f.origin.ledger.id]); expect(result.groups.flatMap((g: any) => g.items)).toMatchObject([{ pretaxAmount: 0.75 }]);
    expect(f.bss.listDailySplitBillingItems).toHaveBeenCalledWith({ billingDate: day, splitItemId: 'eip-owned' }, context);
    expect(f.bss.listDailyBillingItems.mock.calls.every(([input]) => Boolean(input.instanceId))).toBe(true);
  }));
  it('keeps a no-row EIP result unknown after both native and split queries', async () => inScope(async () => {
    const f = await fixture(); const result = await (f.service as any).query({ task: f.task }, context, await loadPlatformBillingProof(f.repository));
    expect(result).toMatchObject({ groups: [], coveredLedgerIds: [], rowCount: 0, evidence: { emptyReason: 'EIP_BILL_NOT_RETURNED' } });
  }));
  it('discovers single-VM traffic from an exact historical CDT ID without mixing in snapshot or another host fees', async () => inScope(async () => {
    const f=await fixture();
    const source=await createProvenBillingLedger(f.repository,{cloudAccountUid:scope.accountUid,cloudResourceId:'i-network',cloudResourceType:'ecs',regionId:'cn-beijing',ownerUserId:'alice',billingScope:'user',billingStartAt:new Date(day)});
    const nativeId='i-network;cn-beijing;BGP;0';
    const raw=line({ProductCode:'cdt',CommodityCode:'cdt',InstanceID:nativeId,SplitItemID:'i-network',PretaxAmount:0.125});
    f.bss.listDailyBillingItems.mockImplementation(async input=>input.instanceId===nativeId?[raw]:[]);
    f.bss.listDailySplitBillingItems.mockImplementation(async input=>input.tagFilter?[raw,{...raw,InstanceID:'i-other;cn-beijing;BGP;0',SplitItemID:'i-other'}]:input.instanceId===nativeId?[raw]:[]);
    const task={...f.task,kind:'discovery',productCode:'cdt',instanceId:'i-network',targetLedgerIds:[source.ledger.id]};
    const result=await (f.service as any).query({task},context,await loadPlatformBillingProof(f.repository));
    expect(result.groups.flatMap((group:any)=>group.items)).toMatchObject([{cloudResourceId:'i-network',pretaxAmount:0.125,billingScope:'user',ownerUserId:'alice'}]);
    expect(f.bss.listDailyBillingItems.mock.calls.every(([input])=>Boolean(input.instanceId)&&input.productCode==='cdt')).toBe(true);
    expect(f.bss.listDailySplitBillingItems.mock.calls.every(([input])=>input.productCode==='cdt')).toBe(true);
  }));
  it('discovers and matches an exact historical CDT compound ID without guessing aliases or taking another EIP fee', async () => inScope(async () => {
    const f = await fixture(), nativeId = 'eip-owned;cn-beijing;BGP;0';
    const raw = line({ ProductCode: 'cdt', CommodityCode: 'cdt', InstanceID: nativeId, SplitItemID: 'UNSPLIT_ITEM', PretaxAmount: 0.0625 });
    f.bss.listDailyBillingItems.mockImplementation(async input => input.instanceId === nativeId ? [raw] : []);
    f.bss.listDailySplitBillingItems.mockImplementation(async input => input.tagFilter ? [raw, { ...raw, InstanceID: 'eip-external;cn-beijing;BGP;0' }] : input.instanceId === nativeId ? [raw] : []);
    const result = await (f.service as any).query({ task: f.task }, context, await loadPlatformBillingProof(f.repository));
    expect(result.issue).toBeUndefined(); expect(result.groups.flatMap((g: any) => g.items)).toMatchObject([{ cloudResourceId: 'eip-owned', pretaxAmount: 0.0625 }]);
    expect(f.bss.listDailySplitBillingItems).toHaveBeenCalledWith({ billingDate: day, tagFilter: { key: 'RangeInstanceId', value: f.origin.instance.id } }, context);
    expect(f.bss.listDailyBillingItems.mock.calls.every(([input]) => Boolean(input.instanceId))).toBe(true);
    expect(f.bss.listDailyBillingItems).not.toHaveBeenCalledWith(expect.objectContaining({ instanceId: 'eip-external;cn-beijing;BGP;0' }), context);
  }));
  it('retains an official zero CDT compound bill and rejects conflicting regions or malformed identities', async () => inScope(async () => {
    const f = await fixture(), raw = line({ ProductCode: 'cdt', CommodityCode: 'cdt', InstanceID: 'eip-owned;cn-beijing;BGP;0', Region: undefined, PretaxAmount: 0 });
    f.bss.listDailySplitBillingItems.mockResolvedValue([{ ...raw, SplitItemID: 'UNSPLIT_ITEM' }]);
    const result = await f.sync.prepareScopedRows({ billingDate: day, context, items: [raw], splitInstanceId: raw.InstanceID, splitProducts: ['cdt'] });
    expect(result.groups.flatMap(g => g.items)).toMatchObject([{ cloudResourceId: 'eip-owned', pretaxAmount: 0 }]);
    expect(billRegionConflict({ ...raw, RegionId: 'cn-shanghai' })).toBe(true);
    for (const id of ['eip-owned;cn-beijing;BGP;0;other', 'eip-owned;unknown;BGP;0', 'eip-owned;cn-beijing;BGP;0junk']) expect(cdtBillingIdentity(id)).toBeNull();
  }));
  it('retains the native 18-month query path outside the shorter split-bill history', async () => inScope(async () => {
    const f = await fixture(); jest.setSystemTime(new Date('2027-11-01'));
    await (f.service as any).query({ task: f.task }, context, await loadPlatformBillingProof(f.repository));
    expect(f.bss.listDailyBillingItems).toHaveBeenCalled(); expect(f.bss.listDailySplitBillingItems).not.toHaveBeenCalled();
  }));
  it('does not count a native EIP financial group twice when the same group is also returned through splits', async () => inScope(async () => {
    const f = await fixture(), raw = line({ ProductCode: 'eip', CommodityCode: 'eip', InstanceID: 'eip-owned', PretaxAmount: 1 });
    f.bss.listDailyBillingItems.mockResolvedValue([raw]); f.bss.listDailySplitBillingItems.mockResolvedValue([{ ...raw, SplitItemID: 'eip-owned' }]);
    const result = await (f.service as any).query({ task: f.task }, context, await loadPlatformBillingProof(f.repository));
    expect(result.groups).toHaveLength(1); expect(result.groups[0].items).toHaveLength(1); expect(result.groups[0].items[0].pretaxAmount).toBe(1);
  }));
  it('checks an exact snapshot bill before attempting source-ECS allocation', async () => inScope(async () => {
    const f = await fixture();
    const artifact = await f.repository.createPackedImageArtifact({ cloudAccountContextId: 'fixture-context', cloudAccountUid: scope.accountUid, regionId: 'cn-beijing', ownerUserId: 'alice', sourceRangeInstanceId: f.origin.instance.id, sourceHostKey: 'host', sourceInstanceId: 'i-source', sourceDiskIds: ['d-source'] });
    await f.repository.updatePackedImageArtifact(artifact.id, { imageId: 'm-owned', backingSnapshotIds: ['s-owned'] });
    const snapshot = await f.repository.createBillingLedgerResource({ cloudAccountUid: scope.accountUid, regionId: 'cn-beijing', cloudResourceType: 'snapshot', cloudResourceId: 's-owned', billingScope: 'user', ownerUserId: 'alice', rangeInstanceId: f.origin.instance.id, billingStartAt: new Date(day) });
    const task = { ...f.task, kind: 'snapshot_source', productCode: 'snapshot', instanceId: 'i-source', splitItemId: 's-owned', targetLedgerIds: [snapshot.id] };
    f.bss.listDailyBillingItems.mockResolvedValue([line({ ProductCode: 'snapshot', InstanceID: 's-owned', PretaxAmount: 0.125 })]);
    const result = await (f.service as any).query({ task }, context, await loadPlatformBillingProof(f.repository));
    expect(result.coveredLedgerIds).toEqual([snapshot.id]); expect(f.bss.listDailySplitBillingItems).not.toHaveBeenCalled();
    f.bss.listDailyBillingItems.mockResolvedValue([]);
    f.bss.listDailySplitBillingItems.mockImplementation(async input => input.splitItemId === 'i-source' ? [line({ ProductCode: 'snapshot', SplitItemID: 'i-source' })] : []);
    const blocked = await (f.service as any).query({ task }, context, await loadPlatformBillingProof(f.repository));
    expect(blocked.issue?.code).toBe('SNAPSHOT_BASELINE_MISSING'); expect(blocked.groups).toEqual([]);
    expect(f.bss.listDailyBillingItems.mock.calls.at(-1)?.[0]).toMatchObject({ instanceId: 's-owned' });
    expect(aliyunPackSnapshotBaselineIssue(artifact, day)).toBe('SNAPSHOT_BASELINE_MISSING');
  }));
  it('queues only the requested visible resource IDs and rejects another resource before switching legacy mode', async () => inScope(async () => {
    const f = await fixture();
    await f.service.request({ startAt: day, endAt: day, ledgerIds: [f.origin.ledger.id] });
    expect(f.store.enqueue.mock.calls[0][0].targetLedgerIds).toEqual([f.origin.ledger.id]);
    f.data.settings.mode = 'legacy';
    await expect(f.service.request({ startAt: day, endAt: day, ledgerIds: ['foreign-ledger'] })).rejects.toThrow('资源不在');
    expect(f.store.setMode).not.toHaveBeenCalled();
    const controller = new BillingLifecycleController({} as any, f.service);
    expect(() => controller.schedule({ ledgerIds: [f.origin.ledger.id, f.origin.ledger.id] })).toThrow('准确账目');
  }));
  it('reports only queries for the selected resources, period and latest original planner attempt', async () => inScope(async () => {
    const f = await fixture(), ledger = f.origin.ledger;
    f.data.ledgers = [ledger]; f.data.proof = { packedImages: [] };
    const task: any = { id: 'planner', kind: 'planner', status: 'planned', billingDate: new Date(day), targetLedgerIds: [ledger.id], queryPlan: { input: { startAt: day, endAt: day } } };
    f.store.task = async () => task;
    f.store.attempts = async () => [{ id: 'attempt', startedAt: new Date(day), evidence: {} }];
    const child = { ...task, id: 'query', kind: 'direct', status: 'empty', lastQueriedAt: new Date(day + 'T01:00:00Z'), queryPlan: { resourceQueryVersion: 2 } };
    f.data.tasks = [child, { ...child, targetLedgerIds: ['foreign-ledger'] }, { ...child, billingDate: new Date('2026-10-13') }, { ...child, queryPlan: { resourceQueryVersion: 2, transactionProbe: true } }];
    const details = await f.service.taskDetails('planner');
    expect(details.resourceRecheck).toMatchObject({ targetResources: 1, resourceDayQueries: 1, queriedResourceDays: 1, queriedResources: 1, outcomes: { empty: 1 } });
  }));
});
});

describe('billing-system-disk-coverage', () => {
const UID = '1672470067548805', REGION = 'cn-hangzhou';

const WINDOW = { startAt: '2026-10-09', endAt: '2026-10-09' };

const context = { provider: 'alibaba_cloud' as const, cloudAccountContextId: 'account-frozen', cloudAccountUid: UID, regionId: REGION, zoneId: 'cn-hangzhou-h' };

async function fixture(summary: Partial<RangeResourceSummary> = {}) {
  const repository = createMemoryAdminRepository();
  const instance = await repository.createRangeInstance({ name: 'disk-billing', cloudProvider: 'alibaba_cloud', ownerUserId: 'alice',
    resourceSummary: { mode: 'opentofu', executionContext: context, hostIds: { host: 'i-platform' }, systemDiskIds: { host: 'd-system' }, ...summary } });
  const job = await repository.createProvisionJob({ rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'alice' });
  const create = (cloudResourceId: string, cloudResourceType: BillingLedgerResourceRecord['cloudResourceType']) => repository.createBillingLedgerResource({
    cloudProvider: 'alibaba_cloud', cloudAccountUid: UID, regionId: REGION, cloudResourceId, cloudResourceType, billingScope: 'user',
    ownerUserId: 'alice', rangeInstanceId: instance.id, sourceProvisionJobId: job.id, billingStartAt: new Date('2026-10-09T00:00:00Z'),
    releasedAt: new Date('2026-10-09T01:00:00Z') });
  const host = await create('i-platform', 'ecs'), disk = await create('d-system', 'disk');
  const bill: CreateBillingLineItemInput = { cloudProvider: 'alibaba_cloud', cloudAccountUid: UID, cloudWorkspaceId: host.cloudWorkspaceId,
    syncBatchId: 'sync', sourceFingerprint: 'system-disk-charge', billCycle: '2026-10', billingDate: WINDOW.startAt, productCode: 'ecs',
    billItem: '系统盘', cloudResourceId: host.cloudResourceId, cloudResourceType: 'ecs', pretaxAmount: 0.013906704, currency: 'CNY',
    billingScope: 'user', ownerUserId: 'alice', matchedLedgerId: host.id,
    rawPayload: { ProductCode: 'ecs', InstanceID: host.cloudResourceId, OwnerID: UID, Region: REGION, BillingItemCode: 'SystemDiskSize', BillingItem: '系统盘' } };
  await repository.upsertBillingLineItems([bill]);
  return { repository, service: new BillingService(repository), instance, job, host, disk, create, bill };
}

describe('embedded system-disk billing coverage', () => {
  beforeEach(() => jest.useFakeTimers().setSystemTime(new Date('2026-10-09T00:00:00Z')));
  afterEach(() => jest.useRealTimers());

  it('does not count a proven system disk twice when the official component is billed under its host', async () => {
    const f = await fixture();
    await expect(f.service.getSummary(WINDOW)).resolves.toMatchObject({ totalPretaxAmount: 0.013906704, resourcesWithoutBillCount: 0, resourcesWithoutBill: [], reconciliationIssues: [] });
    await expect(f.service.listUserItems('alice', WINDOW)).resolves.toEqual([expect.objectContaining({ cloudResourceId: 'i-platform', pretaxAmount: 0.013906704 })]);
  });

  it('recognizes Tencent root-disk components without hiding separately billed data disks', async () => {
    jest.setSystemTime(new Date('2026-09-01'));
    const repository = createMemoryAdminRepository();
    await createTencentBillingProof(repository, { ownerUserId: 'alice' });
    jest.setSystemTime(new Date('2026-10-09'));
    const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(signedTencentBillingResponse([tencentBill()]));
    try {
      await tencentBillingSync(repository).syncRange(TENCENT_BILLING_WINDOW);
      await expect(new BillingService(repository).getSummary(TENCENT_BILLING_WINDOW)).resolves.toMatchObject({
        totalPretaxAmount: 0.300000003, resourcesWithoutBillCount: 3, reconciliationIssues: [] });
    } finally { fetch.mockRestore(); }
  });

  it('does not treat CPU, network or a different host component as a disk bill', async () => {
    const f = await fixture();
    await f.repository.upsertBillingLineItems([{ ...f.bill, rawPayload: { ...f.bill.rawPayload, BillingItemCode: 'InstanceType', BillingItem: '云服务器配置' } }]);
    await expect(f.service.getSummary(WINDOW)).resolves.toMatchObject({ resourcesWithoutBillCount: 1, reconciliationIssues: [] });
  });

  it('keeps an accurately identified data disk awaiting its independent bill', async () => {
    const f = await fixture({ systemDiskIds: {}, dataDiskIds: { data: 'd-system' } });
    await expect(runInCloudWorkspace({ cloudWorkspaceId: f.instance.cloudWorkspaceId!, provider: 'alibaba_cloud', accountUid: UID,
      actorUserId: 'admin', isPlatformManager: true }, () => f.service.getSummary(WINDOW))).resolves.toMatchObject({
      resourcesWithoutBillCount: 1, resourcesWithoutBill: [{ cloudResourceId: 'd-system', proofFailureReason: 'BILL_DETAILS_PENDING' }], reconciliationIssues: [] });
  });

  it('does not cover one host\'s disk using another host\'s system-disk component', async () => {
    const f = await fixture({ hostIds: { host: 'i-platform', other: 'i-other' }, systemDiskIds: { other: 'd-system' } });
    const coverage = await systemDiskBillingCoverage(f.repository, [f.disk], [f.host, f.disk], await f.repository.listBillingLineItems({}));
    expect(coverage.covered.size).toBe(0);
    expect(coverage.mappingPending.has(f.disk.id)).toBe(true);
  });

  it('does not use an official component from before the disk lifecycle', async () => {
    const f = await fixture();
    const disk = { ...f.disk, billingStartAt: new Date('2026-10-10T00:00:00Z'), releasedAt: null };
    const coverage = await systemDiskBillingCoverage(f.repository, [disk], [f.host, disk], await f.repository.listBillingLineItems({}));
    expect(coverage.covered.size).toBe(0);
    expect(coverage.mappingPending.size).toBe(0);
  });

  it('separates a lost historical mapping from an unbilled resource without inventing disk fees', async () => {
    const f = await fixture();
    await f.repository.updateRangeInstance(f.instance.id, { status: 'destroyed', resourceSummary: null });
    const result = await runInCloudWorkspace({ cloudWorkspaceId: f.instance.cloudWorkspaceId!, provider: 'alibaba_cloud', accountUid: UID,
      actorUserId: 'admin', isPlatformManager: true }, () => f.service.getSummary(WINDOW));
    expect(result).toMatchObject({ totalPretaxAmount: 0.013906704, resourcesWithoutBillCount: 0,
      reconciliationIssues: [{ resourceType: 'disk', resourceCount: 1, reason: expect.stringContaining('不能据此确认每块盘已出账'),
        resources: [{ ledgerId: f.disk.id, cloudResourceId: f.disk.cloudResourceId, sourceProvisionJobId: f.job.id, proofFailureReason: 'SYSTEM_DISK_MAPPING_UNVERIFIED' }] }] });
  });

  it('uses the original frozen inventory after runtime resources have been cleared', async () => {
    const f = await fixture();
    await f.repository.createProvisionJobStepLog({ jobId: f.job.id, stepName: 'range_resource_inventory', status: 'succeeded',
      message: JSON.stringify({ version: 1, rangeInstanceId: f.instance.id, executionContext: context,
        resources: { hostIds: { host: 'i-platform' }, systemDiskIds: { host: 'd-system' } } }), startedAt: new Date(), finishedAt: new Date(), stdoutExcerpt: null, stderrExcerpt: null });
    await f.repository.updateRangeInstance(f.instance.id, { status: 'destroyed', resourceSummary: null });
    await expect(f.service.getSummary(WINDOW)).resolves.toMatchObject({ resourcesWithoutBillCount: 0, reconciliationIssues: [] });
  });

  it.each([
    ['workspace', { cloudWorkspaceId: 'another-workspace' }], ['owner', { ownerUserId: 'bob' }],
    ['account', { executionContext: { ...context, cloudAccountUid: 'other-account' } }],
    ['provider', { executionContext: { ...context, provider: 'tencent_cloud' } }],
    ['region', { executionContext: { ...context, regionId: 'cn-beijing' } }],
    ['instance', { rangeInstanceId: 'other-instance' }], ['job', { sourceJobId: 'other-job' }],
    ['batch', { singleInstanceBatchId: 'other-batch' }],
  ])('does not cover a historical disk using an inventory with conflicting %s', async (_name, mismatch) => {
    const f = await fixture();
    await f.repository.createProvisionJobStepLog({ jobId: f.job.id, stepName: 'range_resource_inventory', status: 'succeeded',
      message: JSON.stringify({ version: 1, rangeInstanceId: f.instance.id, executionContext: context,
        resources: { hostIds: { host: 'i-platform' }, systemDiskIds: { host: 'd-system' } }, ...mismatch }),
      startedAt: new Date(), finishedAt: new Date(), stdoutExcerpt: null, stderrExcerpt: null });
    await f.repository.updateRangeInstance(f.instance.id, { status: 'destroyed', resourceSummary: null });
    const coverage = await systemDiskBillingCoverage(f.repository, [f.disk], [f.host, f.disk], await f.repository.listBillingLineItems({}));
    expect(coverage.covered.size).toBe(0);
    expect(coverage.mappingPending.has(f.disk.id)).toBe(true);
  });

  it.each([
    ['account', { cloudAccountUid: 'other-account' }], ['owner', { ownerUserId: 'bob' }],
    ['workspace', { cloudWorkspaceId: 'other-workspace' }], ['provider', { cloudProvider: 'tencent_cloud' as const }],
    ['region', { regionId: 'cn-beijing' }], ['source job', { sourceProvisionJobId: 'other-job' }],
    ['instance', { rangeInstanceId: 'other-instance' }], ['batch', { singleInstanceBatchId: 'other-batch' }],
  ])('does not use another %s ledger as the billed parent', async (_name, mismatch) => {
    const f = await fixture();
    const coverage = await systemDiskBillingCoverage(f.repository, [f.disk], [{ ...f.host, ...mismatch }, f.disk], await f.repository.listBillingLineItems({}));
    expect(coverage.covered.size).toBe(0);
    expect(coverage.mappingPending.size).toBe(0);
  });

  it('keeps conflicting system and data roles unverified', async () => {
    const f = await fixture({ dataDiskIds: { data: 'd-system' } });
    await expect(f.service.getSummary(WINDOW)).resolves.toMatchObject({ resourcesWithoutBillCount: 0,
      reconciliationIssues: [{ resourceType: 'disk', resourceCount: 1 }] });
  });

  it('reclassifies the 76-record case into 3 snapshot details and 54 historical disk mappings', async () => {
    const f = await fixture();
    const hostIds: Record<string, string> = {}, systemDiskIds: Record<string, string> = {};
    for (let index = 0; index < 70; index++) {
      const host = index ? await f.create(`i-platform-${index}`, 'ecs') : f.host;
      const disk = index ? await f.create(`d-system-${index}`, 'disk') : f.disk;
      hostIds[`host-${index}`] = host.cloudResourceId;
      if (index < 16) systemDiskIds[`host-${index}`] = disk.cloudResourceId;
      if (index) await f.repository.upsertBillingLineItems([{ ...f.bill, sourceFingerprint: `system-disk-${index}`,
        cloudResourceId: host.cloudResourceId, matchedLedgerId: host.id, rawPayload: { ...f.bill.rawPayload, InstanceID: host.cloudResourceId } }]);
    }
    await f.repository.updateRangeInstance(f.instance.id, { resourceSummary: { mode: 'opentofu', executionContext: context, hostIds, systemDiskIds } });
    for (let index = 0; index < 3; index++) {
      const artifact = await f.repository.createPackedImageArtifact({ cloudAccountContextId: context.cloudAccountContextId, cloudAccountUid: UID, regionId: REGION,
        ownerUserId: 'alice', sourceRangeInstanceId: f.instance.id, sourceHostKey: 'host-0', sourceInstanceId: f.host.cloudResourceId, sourceDiskIds: [f.disk.cloudResourceId] });
      await f.repository.updatePackedImageArtifact(artifact.id, { imageId: `m-platform-${index}`, backingSnapshotIds: [`s-platform-${index}`] });
      await f.create(`m-platform-${index}`, 'image');
      await f.create(`s-platform-${index}`, 'snapshot');
    }
    await f.repository.createBillingAnomaly({ cloudAccountUid: UID, syncBatchId: 'sync', sourceFingerprint: 'snapshot-region', billCycle: '2026-10',
      billingDate: WINDOW.startAt, cloudResourceId: REGION, cloudResourceType: 'snapshot_region', pretaxAmount: 1234, currency: 'CNY',
      reason: 'mixed regional snapshots', rawPayload: { ProductCode: 'snapshot', InstanceID: REGION, OwnerID: UID, Region: REGION } });
    const result = await f.service.getSummary(WINDOW);
    expect(result.resourcesWithoutBillCount).toBe(3);
    expect(result.reconciliationIssues).toEqual(expect.arrayContaining([
      expect.objectContaining({ resourceType: 'disk', resourceCount: 54 }), expect.objectContaining({ resourceType: 'snapshot', resourceCount: 3 }),
    ]));
    expect(result.totalPretaxAmount).toBe(0.97346928);
    expect(result.unallocatedCurrencyTotals).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('1234');
  });
});
});

describe('tencent-billing-history-source', () => {
const context={provider:'tencent_cloud' as const,cloudAccountContextId:'frozen-context',cloudAccountUid:'100001',regionId:'ap-shanghai',zoneId:'ap-shanghai-1'};

const summary=(nat:string)=>({mode:'opentofu' as const,executionContext:context,natGatewayIds:{edge:nat},eipAllocationIds:{first:`eip-${nat}`,second:`eip-${nat}2`},
  snatEntryIds:{first:`${nat}#subnet-first`,second:`${nat}#subnet-second`},dnatEntryIds:{entry:`TCP://vpc-fixture:${nat}@192.0.2.1:18081`}});

async function fixture(){
  const repository=createMemoryAdminRepository();let instance=await repository.createRangeInstance({cloudProvider:'tencent_cloud',name:'history',ownerUserId:'owner',status:'running',resourceSummary:summary('nat-old')});
  const first=await repository.createProvisionJob({rangeInstanceId:instance.id,jobType:'create',triggeredBy:'owner'});
  const update=await repository.createProvisionJob({rangeInstanceId:instance.id,jobType:'update',triggeredBy:'owner'});
  const destroy=await repository.createProvisionJob({rangeInstanceId:instance.id,jobType:'destroy',triggeredBy:'owner'});
  const sync=async(jobId:string,resourceSummary:ReturnType<typeof summary>,previousResourceSummary?:ReturnType<typeof summary>)=>syncRangeInstanceBillingLedger({repository,instance,resourceSummary,previousResourceSummary,regionId:context.regionId,
    cloudAccountUid:context.cloudAccountUid,sourceProvisionJobId:jobId,billingStartAt:new Date('2026-09-01')});
  await sync(first.id,summary('nat-old'));await repository.updateProvisionJob(first.id,{status:'failed'});
  const startedAt=new Date('2026-09-02');
  await repository.updateProvisionJob(update.id,{status:'running',startedAt});
  await repository.createProvisionJobStepLog({jobId:update.id,stepName:'tofu_apply',status:'succeeded',startedAt});
  await sync(update.id,summary('nat-new'),summary('nat-old'));await repository.updateProvisionJob(update.id,{status:'succeeded'});
  const rows=await repository.listBillingLedgerResources();
  for(const row of rows)await repository.updateBillingLedgerResource(row.id,{sourceProvisionJobId:row.cloudResourceId.includes('nat-new')?first.id:destroy.id});
  await releaseRangeInstanceBillingLedger(repository,instance,new Date('2026-09-30T12:00:00Z'));
  instance=await repository.updateRangeInstance(instance.id,{status:'destroyed',resourceSummary:null});
  return {repository,instance,first,update,destroy,rows,sync};
}

afterEach(()=>jest.restoreAllMocks());

describe('read-only original Tencent creation inventory recovery',()=>{
  it('recovers failed original and update-created NAT/EIP/SNAT/DNAT costs without changing historical wrong pointers',async()=>{
    const f=await fixture();const before=await f.repository.listBillingLedgerResources();
    const proof=await loadPlatformBillingProof(f.repository);expect(proof.createdLedgerIds.size).toBe(12);expect(proof.unverifiedSourceLedgerIds.size).toBe(0);
    expect(await f.repository.listBillingLedgerResources()).toEqual(before);
    jest.spyOn(globalThis,'fetch').mockResolvedValue(signedTencentBillingResponse([tencentBill({ResourceId:'nat-new',BusinessCode:'p_nat',ComponentSet:[{RealCost:'0.25'}]}),
      tencentBill({Id:'external',ResourceId:'nat-external',BusinessCode:'p_nat',ComponentSet:[{RealCost:'9'}]})]));
    await tencentBillingSync(f.repository).syncRange(TENCENT_BILLING_WINDOW);
    expect((await new BillingService(f.repository).getSummary(TENCENT_BILLING_WINDOW)).totalPretaxAmount).toBe(0.25);
  });
  const creationLogs = async (f: Awaited<ReturnType<typeof fixture>>, jobId: string) =>
    (await f.repository.listProvisionJobStepLogs(jobId)).filter(log => log.stepName === 'platform_billing_creation_inventory');

  it('excludes later inventories of old IDs by trusted first ledger/journal timestamps',async()=>{
    const f=await fixture();const logs=await creationLogs(f,f.update.id),prior=await creationLogs(f,f.first.id);
    const inventory=JSON.parse(prior[0].message!);inventory.sourceJobId=f.update.id;
    jest.spyOn(f.repository,'listProvisionJobStepLogs').mockImplementation(async id=> id===f.update.id ? [...logs,{...logs[0],createdAt:new Date(Math.max(...f.rows.map(row=>row.createdAt.getTime()))+1000),message:JSON.stringify(inventory)}] : id===f.first.id?prior:[]);
    expect((await loadPlatformBillingProof(f.repository)).createdLedgerIds.size).toBe(12);
  });
  it('keeps a valid existing source with a later same-job completed inventory',async()=>{
    const f=await fixture();for(const row of f.rows)await f.repository.updateBillingLedgerResource(row.id,{sourceProvisionJobId:row.cloudResourceId.includes('nat-new')?f.update.id:f.first.id});
    const prior=await creationLogs(f,f.first.id),logs=await creationLogs(f,f.update.id);
    jest.spyOn(f.repository,'listProvisionJobStepLogs').mockImplementation(async id=>(id===f.first.id?prior:id===f.update.id?logs:[])
      .flatMap(log=>[log,{...log,createdAt:new Date(Math.max(...f.rows.map(row=>row.createdAt.getTime()))+1000)}]));
    expect((await loadPlatformBillingProof(f.repository)).createdLedgerIds.size).toBe(12);
  });
  it('does not treat a later observer pointer as creator and recovers only the unique original receipt',async()=>{
    const f=await fixture();const later=await f.repository.createProvisionJob({rangeInstanceId:f.instance.id,jobType:'update',triggeredBy:'owner'});
    const oldLogs=await creationLogs(f,f.first.id),newLogs=await creationLogs(f,f.update.id);
    for(const row of f.rows)await f.repository.updateBillingLedgerResource(row.id,{sourceProvisionJobId:later.id});
    const observations=[...oldLogs,...newLogs].map(log=>{const inventory=JSON.parse(log.message!);inventory.sourceJobId=later.id;return {...log,jobId:later.id,
      createdAt:new Date(Math.max(...f.rows.map(row=>row.createdAt.getTime()))+1000),message:JSON.stringify(inventory)};});
    jest.spyOn(f.repository,'listProvisionJobStepLogs').mockImplementation(async id=>id===later.id?observations:id===f.first.id?oldLogs:id===f.update.id?newLogs:[]);
    expect((await loadPlatformBillingProof(f.repository)).createdLedgerIds.size).toBe(12);
    jest.spyOn(f.repository,'listProvisionJobStepLogs').mockImplementation(async id=>id===later.id?observations:[]);
    expect((await loadPlatformBillingProof(f.repository)).createdLedgerIds.size).toBe(0);
  });
  it('keeps NULL sources without an eligible original receipt unknown',async()=>{
    const f=await fixture();for(const row of f.rows)await f.repository.updateBillingLedgerResource(row.id,{sourceProvisionJobId:null});
    jest.spyOn(f.repository,'listProvisionJobStepLogs').mockResolvedValue([]);
    expect((await loadPlatformBillingProof(f.repository)).createdLedgerIds.size).toBe(0);
    expect((await f.repository.listBillingLedgerResources()).every(row=>row.sourceProvisionJobId===null)).toBe(true);
  });
  it.each(['ledger','journal'])('rejects untrusted string timestamps instead of parsing a %s clock',async target=>{
    const f=await fixture();
    if(target==='ledger'){
      const rows=await f.repository.listBillingLedgerResources();jest.spyOn(f.repository,'listBillingLedgerResources').mockResolvedValue(rows.map(row=>({...row,createdAt:row.createdAt.toISOString()})) as never);
    }else{
      const read=f.repository.listProvisionJobStepLogs.bind(f.repository);jest.spyOn(f.repository,'listProvisionJobStepLogs').mockImplementation(async id=>(await read(id)).map(log=>({...log,createdAt:log.createdAt.toISOString()})) as never);
    }
    expect((await loadPlatformBillingProof(f.repository)).createdLedgerIds.size).toBe(0);
  });
  it.each(['cloudAccountContextId','zoneId'])('rejects a nonempty foreign %s against a retained frozen binding',async field=>{
    const f=await fixture();await f.repository.updateRangeInstance(f.instance.id,{resourceSummary:{mode:'opentofu',executionContext:context}});
    const read=f.repository.listProvisionJobStepLogs.bind(f.repository);jest.spyOn(f.repository,'listProvisionJobStepLogs').mockImplementation(async id=>(await read(id)).map(log=>{
      if (log.stepName !== 'platform_billing_creation_inventory') return log;
      const inventory=JSON.parse(log.message!);inventory.executionContext[field]='foreign-value';return {...log,message:JSON.stringify(inventory)};
    }));
    expect((await loadPlatformBillingProof(f.repository)).createdLedgerIds.size).toBe(0);
  });
  it('keeps multiple eligible original-job candidates unknown rather than selecting first/earliest',async()=>{
    const f=await fixture();const logs=await creationLogs(f,f.update.id),prior=await creationLogs(f,f.first.id);
    const inventory=JSON.parse(logs[0].message!);inventory.sourceJobId=f.first.id;
    const inserted={...prior[0],message:JSON.stringify(inventory),createdAt:new Date(0)};
    jest.spyOn(f.repository,'listProvisionJobStepLogs').mockImplementation(async id=>id===f.first.id?[...prior,inserted]:id===f.update.id?logs:[]);
    expect((await loadPlatformBillingProof(f.repository)).createdLedgerIds.size).toBe(12); // The stored first pointer has its own valid receipt and remains authoritative.
    for(const row of f.rows.filter(row=>row.cloudResourceId.includes('nat-new')))await f.repository.updateBillingLedgerResource(row.id,{sourceProvisionJobId:f.destroy.id});
    expect((await loadPlatformBillingProof(f.repository)).createdLedgerIds.size).toBe(6);
  });
  it.each(['cloudWorkspaceId','ownerUserId','provider','cloudAccountUid','cloudAccountContextId','regionId','zoneId','sourceJobId'])('rejects foreign or incomplete frozen proof %s',async field=>{
    const f=await fixture();const logs=await creationLogs(f,f.update.id);const inventory=JSON.parse(logs[0].message!);
    if(['provider','cloudAccountUid','regionId'].includes(field))inventory.executionContext[field]='foreign';
    else if(field==='cloudAccountContextId'||field==='zoneId')inventory.executionContext[field]='';else inventory[field]='foreign';
    jest.spyOn(f.repository,'listProvisionJobStepLogs').mockImplementation(async id=>id===f.update.id?[{...logs[0],message:JSON.stringify(inventory)}]:[]);
    const proof=await loadPlatformBillingProof(f.repository);expect(proof.createdLedgerIds.size).toBe(0);expect(proof.unverifiedSourceLedgerIds.size).toBe(12);
  });
});
});

describe('tencent-billing-sync', () => {
const scope = { cloudWorkspaceId: 'tencent-billing-fixture', provider: 'tencent_cloud' as const, accountUid: '100001', isPlatformManager: true };

let fetchMock: jest.SpyInstance;

beforeEach(() => { fetchMock = jest.spyOn(global, 'fetch'); });

afterEach(() => { fetchMock.mockRestore(); });

describe('Tencent signed official billing pipeline', () => {
  it.each([
    { label: 'foreign row', change: { Currency: 'USD' } },
    { label: 'foreign component', change: { ComponentSet: [{ RealCost: '100', Currency: 'USD' }] } },
    { label: 'noncanonical CNY component', change: { ComponentSet: [{ RealCost: '100', Currency: 'cny' }] } },
    { label: 'blank row', change: { Currency: ' ' } },
    { label: 'wrong component type', change: { ComponentSet: [{ RealCost: '100', Currency: 123 }] } },
  ])('imports the observed domestic empty currency without payment inflation and retains old lines for $label', async ({ change }) => {
    const repository = createMemoryAdminRepository();
    await runInCloudWorkspace(scope, async () => {
      await createTencentBillingProof(repository);
      const bill = tencentBill();
      fetchMock.mockImplementation(async () => signedTencentBillingResponse([{ ...bill, Currency: '', ComponentSet: bill.ComponentSet.map(component => ({ ...component, Currency: '' })) }]));
      expect(await tencentBillingSync(repository).syncRange(WINDOW)).toMatchObject({ importedLineItems: 2 });
      const before = await repository.listBillingLineItems();
      expect(before.every(item => item.currency === 'CNY')).toBe(true);
      expect((await new BillingService(repository).getSummary(WINDOW)).totalPretaxAmount).toBe(0.300000003);
      fetchMock.mockImplementation(async () => signedTencentBillingResponse([tencentBill(change)]));
      await expect(tencentBillingSync(repository).syncRange(WINDOW)).rejects.toThrow(/unsupported (row|component) currency/);
      expect(await repository.listBillingLineItems()).toEqual(before);
      expect((await new BillingService(repository).getSummary(WINDOW)).totalPretaxAmount).toBe(0.300000003);
    });
  });

  it('persists component yuan amounts once, retains signed refunds and allocates only exact platform resources', async () => {
    const repository = createMemoryAdminRepository();
    await runInCloudWorkspace(scope, async () => {
      const { ledgers } = await createTencentBillingProof(repository);
      fetchMock.mockImplementation(async () => signedTencentBillingResponse([tencentBill(), tencentBill({ Id: 'refund', ActionType: 'postpay_refund_h',
        ComponentSet: [{ ComponentCode: 'v_cvm_cpu', RealCost: '-0.000000001', CashPayAmount: '-10' }] }),
        tencentBill({ Id: 'disk', ResourceId: 'disk-data', BusinessCode: 'p_cbs', ProductCode: 'sp_cbs', ComponentSet: [{ RealCost: '0.4' }] }),
        tencentBill({ Id: 'eip', ResourceId: 'eip-owned', BusinessCode: 'p_eip', ComponentSet: [{ RealCost: '0.5' }] }),
        tencentBill({ Id: 'nat', ResourceId: 'nat-owned', BusinessCode: 'p_nat', ComponentSet: [{ RealCost: '0.6' }] }),
        tencentBill({ Id: 'external', ResourceId: 'ins-external', ComponentSet: [{ RealCost: '999' }] }),
        tencentBill({ Id: 'cos-aggregate', ResourceId: '100001;4;cos', BusinessCode: 'p_cos', ComponentSet: [{ RealCost: '888' }] })]));
      expect(await tencentBillingSync(repository).syncRange(WINDOW)).toMatchObject({ syncedDays: 1, importedLineItems: 6, anomalyCount: 0 });
      const summary = await new BillingService(repository).getSummary(WINDOW);
      expect(summary).toMatchObject({ totalPretaxAmount: 1.800000002, resourcesWithoutBillCount: 0, anomalyCount: 0 });
      const items = await repository.listBillingLineItems();
      // The root disk is billed in the CVM component; only the data disk has its own CBS row.
      expect(items.filter(item => item.cloudResourceId === 'disk-system')).toHaveLength(0);
      expect(items.filter(item => item.cloudResourceId === 'disk-data')).toHaveLength(1);
      expect(items.every(item => item.cloudProvider === 'tencent_cloud' && item.matchedLedgerId && ledgers.some(ledger => ledger.id === item.matchedLedgerId))).toBe(true);
      expect(items.some(item => item.pretaxAmount === -0.000000001)).toBe(true);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://billing.tencentcloudapi.com/');
      expect(init.headers.Authorization).toMatch(/^TC3-HMAC-SHA256 Credential=fixture-key\//);
      await tencentBillingSync(repository).syncRange(WINDOW);
      expect(await repository.listBillingLineItems()).toHaveLength(6);
    });
  });

  it.each([{ RegionId: '9999' }, { RegionId: '8' }, { BusinessCode: 'p_other' }])('keeps exact-source conflicts out of totals with reconciliation notice %j', async overrides => {
    const repository = createMemoryAdminRepository();
    await runInCloudWorkspace(scope, async () => {
      await createTencentBillingProof(repository);
      fetchMock.mockImplementation(async () => signedTencentBillingResponse([tencentBill(overrides)]));
      await tencentBillingSync(repository).syncRange(WINDOW);
      expect(await repository.listBillingLineItems()).toEqual([]);
      expect(await new BillingService(repository).getSummary(WINDOW)).toMatchObject({ totalPretaxAmount: 0, anomalyCount: 0,
        resourcesWithoutBillCount: 5, reconciliationIssues: [expect.objectContaining({ resourceType: 'unknown' })] });
    });
  });

  it.each(['context', 'inventory', 'source-job'])('requires the frozen provider/account context, exact inventory and source job: %s', async missing => {
    const repository = createMemoryAdminRepository();
    await runInCloudWorkspace(scope, async () => {
      const summary = { mode: 'opentofu', executionContext: { cloudAccountContextId: 'ctx', cloudAccountUid: '100001', regionId: 'ap-shanghai', zoneId: 'ap-shanghai-1',
        ...(missing === 'context' ? {} : { provider: 'tencent_cloud' }) }, hostIds: missing === 'inventory' ? {} : { host: 'ins-owned' } } as RangeResourceSummary;
      const proof = await createTencentBillingProof(repository, { summary });
      if (missing === 'source-job') {
        await repository.updateBillingLedgerResource(proof.ledgers[0].id, { sourceProvisionJobId: null });
        jest.spyOn(repository, 'listProvisionJobStepLogs').mockResolvedValue([]);
      }
      expect((await loadPlatformBillingProof(repository)).createdLedgerIds.has(proof.ledgers[0].id)).toBe(false);
      fetchMock.mockImplementation(async () => signedTencentBillingResponse([tencentBill()]));
      await tencentBillingSync(repository).syncRange(WINDOW);
      expect((await new BillingService(repository).getSummary(WINDOW)).totalPretaxAmount).toBe(0);
    });
  });

  it('retains the previous day if a later monthly page fails or changes account; future days never erase data', async () => {
    const repository = createMemoryAdminRepository();
    await runInCloudWorkspace(scope, async () => {
      await createTencentBillingProof(repository);
      fetchMock.mockImplementation(async () => signedTencentBillingResponse([tencentBill()]));
      await tencentBillingSync(repository).syncRange(WINDOW);
      const before = await repository.listBillingLineItems();
      fetchMock.mockReset().mockImplementationOnce(async () => signedTencentBillingResponse(Array.from({ length: 300 }, (_, index) => tencentBill({ Id: `record-${index}` })), { Total: 301, Context: 'opaque-fixture' }))
        .mockImplementationOnce(async () => signedTencentBillingResponse([tencentBill({ Id: 'last', OwnerUin: '200002' })], { Total: 301 }));
      await expect(tencentBillingSync(repository).syncRange(WINDOW)).rejects.toThrow('different resource or payer account');
      expect(await repository.listBillingLineItems()).toEqual(before);
      const calls = fetchMock.mock.calls.length;
      expect(await tencentBillingSync(repository).syncRange({ startAt: '2099-01-01', endAt: '2099-01-02' })).toMatchObject({ syncedDays: 0, deferredDates: ['2099-01-01', '2099-01-02'] });
      expect(fetchMock).toHaveBeenCalledTimes(calls);
    });
  });

  it.each(['0.123456789123456789', '99999999999.123456789'])('preserves the exact supported amount %s', async cost => {
    const repository = createMemoryAdminRepository();
    await runInCloudWorkspace(scope, async () => {
      await createTencentBillingProof(repository);
      fetchMock.mockImplementation(async () => signedTencentBillingResponse([tencentBill({ ComponentSet: [{ RealCost: cost }] })]));
      await expect(tencentBillingSync(repository).syncRange(WINDOW)).resolves.toMatchObject({ syncedDays: 1, importedLineItems: 1 });
      expect(await repository.listBillingLineItems()).toMatchObject([{ pretaxAmountExact: cost }]);
      await expect(new BillingService(repository).getSummary(WINDOW)).resolves.toMatchObject({ totalPretaxAmountExact: cost });
    });
  });

  it.each(['0.0000000000000000001', '0.1234567891234567891', '100000000000'])('retains prior bills when a component exceeds ledger precision: %s', async cost => {
    const repository = createMemoryAdminRepository();
    await runInCloudWorkspace(scope, async () => {
      await createTencentBillingProof(repository);
      fetchMock.mockImplementation(async () => signedTencentBillingResponse([tencentBill()]));
      await tencentBillingSync(repository).syncRange(WINDOW);
      const before = await repository.listBillingLineItems();
      fetchMock.mockImplementation(async () => signedTencentBillingResponse([tencentBill({ ComponentSet: [{ RealCost: cost }] })]));
      await expect(tencentBillingSync(repository).syncRange(WINDOW)).rejects.toThrow('precision');
      expect(await repository.listBillingLineItems()).toEqual(before);
    });
  });

  it('preserves higher-precision components and refunds while ignoring unsupported external amounts', async () => {
    const repository = createMemoryAdminRepository();
    await runInCloudWorkspace(scope, async () => {
      await createTencentBillingProof(repository);
      fetchMock.mockImplementation(async () => signedTencentBillingResponse([
        tencentBill({ ComponentSet: [{ RealCost: '0.1325781504' }, { RealCost: '-0.0000000001' }] }),
        tencentBill({ Id: 'external', ResourceId: 'ins-external', ComponentSet: [{ RealCost: '0.0000000000000000001' }] }),
      ]));
      await tencentBillingSync(repository).syncRange(WINDOW);
      expect((await repository.listBillingLineItems()).map(item => item.pretaxAmount).sort((a, b) => a - b)).toEqual([-0.0000000001, 0.1325781504]);
      expect((await new BillingService(repository).getSummary(WINDOW)).totalPretaxAmount).toBe(0.1325781503);
    });
  });

  it('reads one monthly revision for multiple bill days and retains late official refunds after release', async () => {
    const repository = createMemoryAdminRepository();
    await runInCloudWorkspace(scope, async () => {
      const { ledgers } = await createTencentBillingProof(repository);
      await repository.updateBillingLedgerResource(ledgers[0].id, { releasedAt: new Date('2026-09-10') });
      fetchMock.mockImplementation(async () => signedTencentBillingResponse([tencentBill({ ActionType: 'postpay_refund_h', ComponentSet: [{ RealCost: '-1' }] })]));
      await tencentBillingSync(repository).syncRange({ startAt: '2026-09-29', endAt: DAY });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(await repository.listBillingLineItems()).toEqual([expect.objectContaining({ pretaxAmount: -1,
        rawPayload: expect.objectContaining({ __platformPostReleaseCharge: true }) })]);
      expect((await new BillingService(repository).getSummary(WINDOW)).totalPretaxAmount).toBe(-1);
    });
  });

  it('keeps its workspace synchronization lock until the full monthly query and day persistence finish', async () => {
    const repository = createMemoryAdminRepository();
    await runInCloudWorkspace(scope, async () => {
      await createTencentBillingProof(repository);
      let markStarted!: () => void;
      let release!: (response: Response) => void;
      const started = new Promise<void>(resolve => { markStarted = resolve; });
      fetchMock.mockImplementation(() => { markStarted(); return new Promise<Response>(resolve => { release = resolve; }); });
      const service = tencentBillingSync(repository);
      const first = service.syncRange(WINDOW);
      await started;
      expect(await service.syncRange(WINDOW)).toMatchObject({ syncedDays: 0, syncInProgress: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      release(signedTencentBillingResponse([tencentBill()]));
      expect(await first).toMatchObject({ syncedDays: 1, importedLineItems: 2 });
      fetchMock.mockImplementation(async () => signedTencentBillingResponse([tencentBill()]));
      expect(await service.syncRange(WINDOW)).toMatchObject({ syncedDays: 1 });
    });
  });

  it('rejects workspace/account mismatch before any signed request', async () => {
    const repository = createMemoryAdminRepository();
    await runInCloudWorkspace(scope, async () => {
      await expect(tencentBillingSync(repository, { ...tencentBillingContext, accountUid: '200002' }).syncRange(WINDOW)).rejects.toThrow('does not match');
      expect(fetchMock).not.toHaveBeenCalled();
      await expect(repository.replaceBillingDay({ cloudAccountUid: '100001', billingDate: DAY, lineItems: [], anomalies: [] })).rejects.toThrow('provider');
    });
  });
});
});
