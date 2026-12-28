import { CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { SystemConfigService } from '../src/admin/system-config.service';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { PrismaAdminRepository } from '../src/database/prisma-admin.repository';
import { PrismaService } from '../src/database/prisma.service';

describe('settings-boundaries', () => {
const url = process.env.SETTINGS_SWITCH_TEST_DATABASE_URL;

const isolated = url ? describe : describe.skip;

isolated('Cloud config boundary persistence (isolated PostgreSQL)', () => {
  let prisma: PrismaService; let cloud: CloudAccountContextsService; let system: SystemConfigService;
  const environment = { ...process.env };
  const scope = { cloudWorkspaceId: 'boundary-space', provider: 'alibaba_cloud' as const, accountUid: 'synthetic-old-account', isPlatformManager: true, actorUserId: 'fixture-manager' };
  beforeAll(() => { prisma = new PrismaService({ datasources: { db: { url: url! } } }); cloud = new CloudAccountContextsService(prisma); system = new SystemConfigService(prisma, cloud); });
  beforeEach(async () => {
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = '12'.repeat(32);
    await prisma.$executeRaw`TRUNCATE TABLE "CloudAccountContext", "SystemCloudConfig", "RangeInstance", "ProvisionJob", "BillingLedgerResource", "ImageImportJob" CASCADE`;
    await prisma.cloudWorkspace.upsert({ where: { id: scope.cloudWorkspaceId }, create: { id: scope.cloudWorkspaceId, provider: scope.provider, accountUid: scope.accountUid, displayName: 'Synthetic workspace' }, update: { activeCloudAccountContextId: null } });
    await prisma.cloudAccountContext.create({ data: { id: 'boundary-old', cloudWorkspaceId: scope.cloudWorkspaceId, provider: 'alibaba_cloud', displayName: 'Synthetic context', accountUid: 'synthetic-old-account', regionId: 'cn-beijing', zoneId: 'cn-beijing-h', accessKeyId: 'synthetic-key', accessKeySecret: 'synthetic-secret', imageImportBucket: '', status: 'ready', isActive: true } });
    await prisma.cloudWorkspace.update({ where: { id: scope.cloudWorkspaceId }, data: { activeCloudAccountContextId: 'boundary-old' } });
  });
  afterEach(() => { jest.restoreAllMocks(); process.env = { ...environment }; });
  afterAll(async () => prisma.$disconnect());
  it('does not persist a region-only update that would retain a zone from another region', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch');
    await expect(runInCloudWorkspace(scope, () => system.updateSnapshot({ defaultRegion: 'cn-hangzhou' }))).rejects.toThrow(/地域|可用区/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await prisma.cloudAccountContext.findMany({ where: { isActive: true } })).toEqual([expect.objectContaining({ regionId: 'cn-beijing', zoneId: 'cn-beijing-h' })]);
    expect(await prisma.cloudAccountContext.count()).toBe(1);
  });
  it('persists an unavailable NoSuchBucket result and prevents upload credentials from being issued', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ AccountId: scope.accountUid }), { status: 200 })).mockResolvedValueOnce(new Response(null, { status: 404, headers: { 'x-oss-err': Buffer.from('<Error><Code>NoSuchBucket</Code><Message>synthetic-private-text</Message></Error>').toString('base64') } }));
    await runInCloudWorkspace(scope, () => system.updateSnapshot({ defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h', accessKeyId: 'synthetic-new-key', accessKeySecret: 'synthetic-new-secret', imageImportBucket: 'synthetic-import-bucket' }));
    const workspace = await prisma.cloudWorkspace.findUniqueOrThrow({ where: { id: scope.cloudWorkspaceId } });
    const active = await prisma.cloudAccountContext.findUniqueOrThrow({ where: { id: workspace.activeCloudAccountContextId! } });
    expect(active).toMatchObject({ regionId: 'cn-hangzhou', bucketStatus: 'unavailable', lastVerifiedAt: null });
    expect(active.lastError).not.toContain('synthetic-private-text');
    await expect(cloud.getCredentials(active.id, { requireImageImportBucket: true })).rejects.toThrow('Bucket 不可用');
  });
});
});

describe('tencent-context-persistence', () => {
const url = process.env.SETTINGS_SWITCH_TEST_DATABASE_URL;

const isolated = url ? describe : describe.skip;

const input = { provider: 'tencent_cloud' as const, regionId: 'ap-shanghai', zoneId: 'ap-shanghai-2', accessKeyId: 'synthetic-tencent-key', accessKeySecret: 'synthetic-tencent-secret' };

isolated('Tencent account persistence (isolated PostgreSQL)', () => {
  let prisma: PrismaService;
  let service: CloudAccountContextsService;
  const priorKey = process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
  beforeAll(() => {
    prisma = new PrismaService({ datasources: { db: { url: url! } } });
    service = new CloudAccountContextsService(prisma);
  });
  beforeEach(async () => {
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = '12'.repeat(32);
    await prisma.$executeRaw`TRUNCATE TABLE "CloudAccountContext", "SystemCloudConfig", "RangeInstance", "ProvisionJob", "BillingLedgerResource", "ImageImportJob", "CloudWorkspace" CASCADE`;
    await prisma.cloudWorkspace.create({ data: { id: 'ali-workspace', provider: 'alibaba_cloud', accountUid: 'synthetic-alibaba-uid', displayName: 'Synthetic Alibaba workspace' } });
    await prisma.cloudAccountContext.create({ data: { id: 'synthetic-active-alibaba', cloudWorkspaceId: 'ali-workspace', provider: 'alibaba_cloud', displayName: 'Synthetic Alibaba context', accountUid: 'synthetic-alibaba-uid', regionId: 'cn-beijing', zoneId: 'cn-beijing-h', accessKeyId: 'synthetic-alibaba-key', accessKeySecret: 'synthetic-alibaba-secret', imageImportBucket: '', status: 'ready', isActive: true } });
    await prisma.cloudWorkspace.update({ where: { id: 'ali-workspace' }, data: { activeCloudAccountContextId: 'synthetic-active-alibaba' } });
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, request) => {
      const action = (request?.headers as Record<string, string>)['X-TC-Action'];
      const data = action === 'GetCallerIdentity' ? { AccountId: '100001', UserId: '200001' }
        : { TotalCount: 1, ZoneSet: [{ Zone: input.zoneId, ZoneState: 'AVAILABLE' }] };
      return new Response(JSON.stringify({ Response: { RequestId: 'synthetic-request', ...data } }));
    });
  });
  afterEach(() => { jest.restoreAllMocks(); });
  afterAll(async () => {
    await prisma.cloudWorkspace.upsert({
      where: { id: 'legacy-unbound' },
      update: {},
      create: { id: 'legacy-unbound', provider: 'alibaba_cloud', accountUid: null, displayName: '历史未绑定来源', isReadOnly: true },
    });
    await prisma.$disconnect();
    if (priorKey === undefined) delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
    else process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = priorKey;
  });
  it('persists the Tencent enum and encrypted secret while preserving the active Alibaba account', async () => {
    const saved = await service.saveAccountBinding(input);
    const raw = await prisma.cloudAccountContext.findUniqueOrThrow({ where: { id: saved.id } });
    const workspace = await prisma.cloudWorkspace.findUniqueOrThrow({ where: { id: raw.cloudWorkspaceId } });
    expect(workspace).toMatchObject({ provider: 'tencent_cloud', accountUid: '100001', activeCloudAccountContextId: raw.id });
    expect(raw).toMatchObject({ provider: 'tencent_cloud', accountUid: '100001', isActive: false, imageImportBucket: '' });
    expect(raw.accessKeySecret).toMatch(/^cloud-credential:v1:/); expect(raw.accessKeySecret).not.toContain(input.accessKeySecret);
    await expect(service.getCredentials(raw.id)).resolves.toMatchObject({ provider: 'tencent_cloud', accessKeySecret: input.accessKeySecret });
    expect(await prisma.cloudAccountContext.findMany({ where: { isActive: true } })).toEqual([expect.objectContaining({ id: 'synthetic-active-alibaba', accessKeySecret: 'synthetic-alibaba-secret' })]);
    expect(await prisma.systemCloudConfig.count()).toBe(0);
    expect((await service.list({ includeInactive: true })).every((row) => !Object.hasOwn(row, 'accessKeySecret') && !Object.hasOwn(row, 'accessKeyId'))).toBe(true);
  });
  it('coalesces simultaneous verified saves by provider, root account and region', async () => {
    const results = await Promise.all([service.saveAccountBinding(input), service.saveAccountBinding(input)]);
    expect(results[0].id).toBe(results[1].id);
    expect(await prisma.cloudAccountContext.count({ where: { provider: 'tencent_cloud' } })).toBe(1);
    await expect(service.getCredentials(results[0].id)).resolves.toMatchObject({ accessKeySecret: input.accessKeySecret });
    await expect(service.activate(results[0].id)).rejects.toThrow('仅支持将阿里云');
    expect(await prisma.cloudAccountContext.count({ where: { isActive: true, provider: 'alibaba_cloud' } })).toBe(1);
  });
});
});

describe('billing-oss-binding', () => {
const url = process.env.BILLING_TEST_DATABASE_URL;

if (url) {
  const parsed = new URL(url);
  if (!['postgres', 'localhost', '127.0.0.1', 'billing-test-postgres'].includes(parsed.hostname) || parsed.pathname !== '/billing_test') {
    throw new Error('OSS binding CAS verification requires the isolated billing_test database');
  }
}

const describeDb = url ? describe : describe.skip;

describeDb('OSS binding terminal CAS in isolated PostgreSQL', () => {
  // describe.skip still executes this factory, so the client must stay lazy: a
  // missing BILLING_TEST_DATABASE_URL has to skip the suite, not crash it.
  let prisma: PrismaService;
  let repository: PrismaAdminRepository;
  const scope = { cloudWorkspaceId: 'oss-binding-cas-space', provider: 'alibaba_cloud' as const, accountUid: '100001' };
  beforeAll(async () => {
    prisma = new PrismaService({ datasources: { db: { url } } });
    repository = new PrismaAdminRepository(prisma);
    await prisma.$connect();
    await runInSystemCloudWorkspaceScope(() => prisma.cloudWorkspace.upsert({ where: { id: scope.cloudWorkspaceId }, update: {}, create: { id: scope.cloudWorkspaceId,
      provider: scope.provider, accountUid: scope.accountUid, displayName: 'isolated OSS binding test' } }));
  });
  afterAll(async () => {
    await runInSystemCloudWorkspaceScope(async () => {
      await prisma.billingLedgerResource.deleteMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId } });
      await prisma.cloudWorkspace.deleteMany({ where: { id: scope.cloudWorkspaceId } });
    });
    await prisma.$disconnect();
  });
  const fixture = (bucketName: string) => runInCloudWorkspace(scope, () => repository.createBillingLedgerResource({
    cloudProvider: scope.provider, cloudAccountUid: scope.accountUid, regionId: 'cn-hangzhou', cloudResourceId: bucketName,
    cloudResourceType: 'oss_bucket', billingScope: 'platform', billingStartAt: new Date('2026-09-30T16:00:00Z'),
    tagsSnapshot: { unrelated: { retained: true }, aliyunOssDedicatedBilling: { version: 1, dedicated: true,
      effectiveStartAt: '2026-09-30T16:00:00.000Z', effectiveEndAt: null, bucketName, officialRequestId: 'fixture-request' } },
  }));

  it('only one simultaneous close succeeds; another workspace and stale request cannot move the terminal time', async () => {
    const ledger = await fixture('test-race-bucket');
    const firstEnd = new Date(), secondEnd = new Date(firstEnd.getTime() + 1);
    const outcomes = await Promise.all([firstEnd, secondEnd].map(end => runInCloudWorkspace(scope, () => repository.endOssBillingBinding(ledger, end))));
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    const record = await runInCloudWorkspace(scope, async () => (await repository.listBillingLedgerResources()).find(row => row.id === ledger.id)!);
    const expectedEnd = (outcomes[0] ? firstEnd : secondEnd).toISOString();
    expect(record.tagsSnapshot).toEqual({ ...ledger.tagsSnapshot,
      aliyunOssDedicatedBilling: { ...(ledger.tagsSnapshot.aliyunOssDedicatedBilling as object), effectiveEndAt: expectedEnd } });
    expect(record.releasedAt).toBeNull();
    expect(await runInCloudWorkspace(scope, () => repository.endOssBillingBinding(ledger, new Date()))).toBe(false);
    expect(await runInCloudWorkspace({ ...scope, cloudWorkspaceId: 'foreign' }, () => repository.endOssBillingBinding(ledger, new Date()))).toBe(false);
    expect(await runInCloudWorkspace(scope, () => repository.findBillingLedgerResource({ cloudProvider: scope.provider,
      regionId: ledger.regionId, cloudResourceId: ledger.cloudResourceId, cloudResourceType: 'oss_bucket' }))).toEqual(record);
  });

  it('rejects stale evidence after another writer changed the proof and leaves all identity and lifecycle fields unchanged', async () => {
    const ledger = await fixture('test-evidence-bucket');
    const changed = await runInCloudWorkspace(scope, () => repository.updateBillingLedgerResource(ledger.id, {
      tagsSnapshot: { ...ledger.tagsSnapshot, unrelated: { retained: true, changed: true } },
    }));
    expect(await runInCloudWorkspace(scope, () => repository.endOssBillingBinding(ledger, new Date()))).toBe(false);
    const rows = await runInCloudWorkspace(scope, () => repository.listBillingLedgerResources());
    expect(rows.find(row => row.id === ledger.id)).toEqual(changed);
  });
});
});
