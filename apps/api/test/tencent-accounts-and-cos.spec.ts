import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { CloudAccountContextsController } from '../src/admin/cloud-account-contexts.controller';
import { CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { SystemConfigService } from '../src/admin/system-config.service';
import { COS_SINGLE_PUT_MAX_BYTES, presignCosObject, requestCos, requestCosObject, signCosRequest } from '../src/admin/tencent-cos-client';
import { parseCosXml, xmlText } from '../src/admin/tencent-cos-xml';
import { configureApp } from '../src/bootstrap/configure-app';
import { OperationControlService } from '../src/operations/operation-control.service';
import { TencentCloudOpenTofuRenderer, type TencentCloudSingleInstanceBatchRendererInput } from '../src/provisioning/renderers/tencent-cloud-opentofu-renderer';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash, createHmac } from 'node:crypto';
import request from 'supertest';

describe('tencent-cloud-account-contexts', () => {
const input = { provider: 'tencent_cloud' as const, regionId: 'ap-shanghai', zoneId: 'ap-shanghai-2', accessKeyId: 'synthetic-tencent-key', accessKeySecret: 'synthetic-tencent-secret' };

const json = (value: unknown) => new Response(JSON.stringify({ Response: { RequestId: 'synthetic-request', ...(value as object) } }));

function fixture() {
  let context: any = null;
  let workspace: any = null;
  const db = {
    cloudWorkspace: {
      findUnique: jest.fn(async () => workspace), findUniqueOrThrow: jest.fn(async () => workspace),
      upsert: jest.fn(async ({ create, update }) => { workspace = workspace ? { ...workspace, ...update } : { id: 'tencent-workspace', isReadOnly: false, activeCloudAccountContextId: null, ...create }; return workspace; }),
      update: jest.fn(async ({ data }) => { workspace = { ...workspace, ...data }; return workspace; }),
      updateMany: jest.fn(async ({ data }) => { workspace = { ...workspace, ...data }; return { count: 1 }; }),
    },
    cloudAccountContext: {
      findUnique: jest.fn(async () => context),
      findUniqueOrThrow: jest.fn(async () => context),
      findFirst: jest.fn(async () => context ? { regionId: context.regionId, zoneId: context.zoneId } : null),
      findMany: jest.fn(async () => context ? [context] : []),
      upsert: jest.fn(async ({ create, update }) => {
        context = context ? { ...context, ...update } : { id: 'tencent-context', createdAt: new Date(), updatedAt: new Date(), ...create };
        return context;
      }),
      updateMany: jest.fn(), update: jest.fn(),
    },
    systemCloudConfig: { upsert: jest.fn() }, $executeRaw: jest.fn(), $transaction: jest.fn(),
  };
  db.$transaction.mockImplementation(async callback => callback(db));
  return { db, service: new CloudAccountContextsService(db as never) };
}

describe('Tencent cloud account persistence and isolation', () => {
  const previousKey = process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
  beforeEach(() => { process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = '12'.repeat(32); });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => { if (previousKey === undefined) delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY; else process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = previousKey; });
  function validCloud() {
    return jest.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_url, init) => {
      const headers = new Headers(init?.headers);
      if (headers.get('x-tc-region') !== input.regionId)
        return json({ Error: { Code: 'MissingParameter' } });
      return json({ AccountId: '100001', UserId: '200001' });
    })
      .mockResolvedValueOnce(json({ TotalCount: 1, ZoneSet: [{ Zone: input.zoneId, ZoneState: 'AVAILABLE' }] }));
  }
  it('verifies the root AccountId and zone, stores an encrypted inactive context, and leaves Alibaba global config alone', async () => {
    const { db, service } = fixture(); const fetch = validCloud();
    const saved = await service.saveTencentCloudContext(input);
    expect(saved).toMatchObject({ provider: 'tencent_cloud', accountUid: '100001', isActive: false, imageImportBucket: '', bucketStatus: 'unconfigured', status: 'ready' });
    expect(saved.cloudWorkspaceId).toBe('tencent-workspace');
    expect(db.cloudWorkspace.update).toHaveBeenCalledWith({ where: { id: 'tencent-workspace' }, data: { activeCloudAccountContextId: saved.id, archivedAt: null } });
    expect(saved).not.toHaveProperty('accessKeyId'); expect(saved).not.toHaveProperty('accessKeySecret');
    expect(db.cloudAccountContext.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { provider_accountUid_regionId: { provider: 'tencent_cloud', accountUid: '100001', regionId: input.regionId } },
      create: expect.objectContaining({ accessKeySecret: expect.stringMatching(/^cloud-credential:v1:/), isActive: false }),
    }));
    expect(JSON.stringify(db.cloudAccountContext.upsert.mock.calls)).not.toContain(input.accessKeySecret);
    expect(db.systemCloudConfig.upsert).not.toHaveBeenCalled(); expect(db.cloudAccountContext.updateMany).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(service.getCredentials(saved.id, { requireReady: true })).resolves.toMatchObject({ provider: 'tencent_cloud', accountUid: '100001', accessKeySecret: input.accessKeySecret });
    await expect(service.getCredentials(saved.id, { requireActive: true })).rejects.toThrow('已启用');
    await expect(service.getCredentials(saved.id, { requireImageImportBucket: true })).rejects.toThrow('专属 COS 来源由上传入口核验');
    await expect(service.activate(saved.id)).rejects.toThrow('仅支持将阿里云'); expect(db.$transaction).toHaveBeenCalledTimes(1);
  });
  it('upserts a verified identity rather than a subaccount identity while retaining inactive status', async () => {
    const { db, service } = fixture(); validCloud(); await service.saveTencentCloudContext(input);
    jest.restoreAllMocks(); validCloud(); const saved = await service.saveTencentCloudContext({ ...input, zoneId: input.zoneId, accessKeySecret: 'rotated-tencent-secret' });
    expect(saved).toMatchObject({ id: 'tencent-context', isActive: false, accountUid: '100001' });
    expect(db.cloudAccountContext.upsert).toHaveBeenCalledTimes(2);
    await expect(service.getCredentials(saved.id)).resolves.toMatchObject({ accessKeySecret: 'rotated-tencent-secret' });
  });
  it('retains the existing workspace and placement when binding with only provider and credentials', async () => {
    const { db, service } = fixture();
    const cloud = validCloud();
    const original = await service.saveAccountBinding(input);
    const workspaceBefore = await db.cloudWorkspace.findUnique();
    jest.clearAllMocks();
    db.cloudAccountContext.findMany.mockResolvedValue([]);
    cloud.mockResolvedValueOnce(json({ AccountId: '100001', UserId: '200001' }));

    const saved = await service.saveAccountBinding({
      provider: 'tencent_cloud', accessKeyId: 'rotated-tencent-key', accessKeySecret: 'rotated-tencent-secret',
    });

    expect(saved).toMatchObject({
      id: original.id, cloudWorkspaceId: original.cloudWorkspaceId,
      provider: 'tencent_cloud', accountUid: '100001', regionId: input.regionId, zoneId: input.zoneId,
    });
    expect(db.cloudAccountContext.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { cloudWorkspaceId: original.cloudWorkspaceId, provider: 'tencent_cloud', accountUid: '100001', id: original.id },
      select: { regionId: true, zoneId: true },
    }));
    expect(db.cloudAccountContext.upsert).toHaveBeenCalledTimes(1);
    expect(db.cloudAccountContext.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { provider_accountUid_regionId: { provider: 'tencent_cloud', accountUid: '100001', regionId: input.regionId } },
      update: expect.objectContaining({ cloudWorkspaceId: original.cloudWorkspaceId, regionId: input.regionId, zoneId: input.zoneId }),
    }));
    expect(await db.cloudWorkspace.findUnique()).toEqual(workspaceBefore);
    await expect(service.getCredentials(saved.id, { requireReady: true })).resolves.toMatchObject({
      accessKeyId: 'rotated-tencent-key', accessKeySecret: 'rotated-tencent-secret',
    });
    expect(saved).not.toHaveProperty('accessKeyId');
    expect(saved).not.toHaveProperty('accessKeySecret');
    expect(cloud).toHaveBeenCalledTimes(1);
    const [url, init] = cloud.mock.calls[0];
    const headers = new Headers(init?.headers);
    expect(new URL(String(url)).hostname).toBe('sts.tencentcloudapi.com');
    expect(headers.get('X-TC-Action')).toBe('GetCallerIdentity');
    expect(headers.get('X-TC-Region')).toBe('ap-guangzhou');
  });
  it('encrypts a newly bound Alibaba secret and preserves its verified source for decryption', async () => {
    const { db, service } = fixture();
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ AccountId: '100001' })));
    const payload = { ...input, provider: 'alibaba_cloud' as const, regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h' };
    const saved = await service.saveAccountBinding(payload);
    expect(saved).toMatchObject({ provider: 'alibaba_cloud', accountUid: '100001', isActive: false });
    expect(db.cloudAccountContext.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ accessKeySecret: expect.stringMatching(/^cloud-credential:v1:/) }) }));
    expect(JSON.stringify(db.cloudAccountContext.upsert.mock.calls)).not.toContain(payload.accessKeySecret);
    await expect(service.getCredentials(saved.id, { requireReady: true })).resolves.toMatchObject({ provider: 'alibaba_cloud', accountUid: '100001', accessKeySecret: payload.accessKeySecret });
  });
  it('rejects a missing encryption key before an Alibaba binding identity query or write', async () => {
    delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY; const { db, service } = fixture(); const fetch = jest.spyOn(globalThis, 'fetch');
    await expect(service.saveAccountBinding({ ...input, provider: 'alibaba_cloud', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h' })).rejects.toThrow('加密密钥未配置');
    expect(fetch).not.toHaveBeenCalled(); expect(db.cloudWorkspace.upsert).not.toHaveBeenCalled(); expect(db.cloudAccountContext.upsert).not.toHaveBeenCalled();
  });
  it('rejects missing encryption before cloud reads and persistence', async () => {
    delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY; const { db, service } = fixture(); const fetch = jest.spyOn(globalThis, 'fetch');
    await expect(service.saveTencentCloudContext(input)).rejects.toThrow('加密密钥未配置');
    expect(fetch).not.toHaveBeenCalled(); expect(db.cloudAccountContext.upsert).not.toHaveBeenCalled();
  });
  it.each([{ AccountId: '' }, { AccountId: 100001 }, { AccountId: 'role:session' }, { UserId: '100001' }])('requires an explicit root AccountId: %j', async (identity) => {
    const { db, service } = fixture(); jest.spyOn(globalThis, 'fetch').mockResolvedValue(json(identity));
    await expect(service.saveTencentCloudContext(input)).rejects.toThrow('主账号 AccountId'); expect(db.cloudAccountContext.upsert).not.toHaveBeenCalled();
  });
  it.each([
    { TotalCount: 2, ZoneSet: [{ Zone: input.zoneId, ZoneState: 'AVAILABLE' }] },
    { TotalCount: 1, ZoneSet: [{ Zone: 'ap-beijing-1', ZoneState: 'AVAILABLE' }] },
    { TotalCount: 1, ZoneSet: [{ Zone: input.zoneId, ZoneState: 'UNAVAILABLE' }] },
    { TotalCount: 0, ZoneSet: [] }, {},
  ])('does not persist an unavailable, mismatched, or incomplete zone response %j', async (zones) => {
    const { db, service } = fixture(); jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({ AccountId: '100001' })).mockResolvedValueOnce(json(zones));
    await expect(service.saveTencentCloudContext(input)).rejects.toThrow('可用区未通过云端校验'); expect(db.cloudAccountContext.upsert).not.toHaveBeenCalled();
  });
  it.each([{ zoneId: 'ap-beijing-1' }, { regionId: '../bad' }, { accessKeySecret: '********' }, { accessKeySecret: '' }, { accessKeyId: '' }, { provider: 'alibaba_cloud' }, { imageImportBucket: 'not-supported' }])('rejects invalid explicit inputs before cloud or database writes %j', async (patch) => {
    const { db, service } = fixture(); const fetch = jest.spyOn(globalThis, 'fetch');
    await expect(service.saveTencentCloudContext({ ...input, ...patch } as never)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled(); expect(db.cloudAccountContext.upsert).not.toHaveBeenCalled();
  });
  it('rejects a Tencent provider sent to the Alibaba save path before reading identity', async () => {
    const { db, service } = fixture(); const fetch = jest.spyOn(globalThis, 'fetch');
    await expect(service.saveFromCloudConfig({ provider: 'tencent_cloud', defaultRegion: input.regionId, defaultZoneId: input.zoneId, accessKeyId: input.accessKeyId, accessKeySecret: input.accessKeySecret })).rejects.toThrow('不能写入阿里云');
    expect(fetch).not.toHaveBeenCalled(); expect(db.systemCloudConfig.upsert).not.toHaveBeenCalled();
  });
});
});

describe('tencent-cloud-contexts-validation', () => {
const input = { provider: 'tencent_cloud', regionId: 'ap-shanghai', zoneId: 'ap-shanghai-2', accessKeyId: 'synthetic-key', accessKeySecret: 'synthetic-secret' };

describe('Cloud contexts HTTP trust boundaries', () => {
  let app: INestApplication;
  let role = 'admin';
  let isPlatformManager = true;
  const save = jest.fn().mockResolvedValue({ id: 'tencent-context', provider: 'tencent_cloud', isActive: false });
  const list = jest.fn().mockResolvedValue([]);
  const getAccountContextById = jest.fn().mockResolvedValue({ provider: 'tencent_cloud' });
  const getInstanceTypeAvailabilityInContext = jest.fn().mockResolvedValue({ matches: [] });
  const audit = jest.fn().mockResolvedValue(undefined);
  const executeConfirmed = jest.fn();
  let source = 'web';
  beforeAll(async () => {
    const module = await Test.createTestingModule({ controllers: [CloudAccountContextsController], providers: [
      { provide: CloudAccountContextsService, useValue: { saveAccountBinding: save, list } },
      { provide: SystemConfigService, useValue: { getAccountContextById, getInstanceTypeAvailabilityInContext } },
      { provide: OperationControlService, useValue: { audit, executeConfirmed } },
    ] }).overrideGuard(AdminAuthGuard).useValue({ canActivate(context: any) {
      const req = context.switchToHttp().getRequest(); req.adminUser = { id: 'admin-fixture', role, isPlatformManager }; req.authContext = { user: req.adminUser, source, oauthClientId: 'fixture' }; return true;
    } }).compile();
    app = module.createNestApplication(); configureApp(app); await app.init();
  });
  beforeEach(() => { jest.clearAllMocks(); role = 'admin'; source = 'web'; isPlatformManager = true; });
  afterAll(async () => app.close());
  it('accepts only explicit Tencent account inputs at the independent save endpoint', async () => {
    const response = await request(app.getHttpServer()).post('/admin/cloud-contexts').send(input).expect(201);
    expect(response.body).toEqual({ id: 'tencent-context', provider: 'tencent_cloud', isActive: false });
    expect(save).toHaveBeenCalledWith(expect.objectContaining(input));
    expect(audit.mock.calls.map(([event]) => event.phase)).toEqual(['requested', 'succeeded']);
  });
  it('requires MCP confirmation before credentials are verified or persisted', async () => {
    source = 'mcp';
    executeConfirmed.mockResolvedValue({ confirmationRequired: true });
    await request(app.getHttpServer()).post('/admin/cloud-contexts').set('x-idempotency-key', 'fixture-idempotency').send(input).expect(201);
    expect(save).not.toHaveBeenCalled();
    const control = executeConfirmed.mock.calls[0][0];
    expect(control.toolName).toBe('cloud_account_bind');
    expect(control.metadata.idempotencyKey).toBe('fixture-idempotency');
    const confirmation = await control.resolveConfirmation();
    expect(confirmation.summary.switchesWorkspace).toBe(false);
    expect(JSON.stringify(confirmation)).not.toContain(input.accessKeySecret);
    await control.execute();
    expect(save).toHaveBeenCalledWith(expect.objectContaining(input));
  });
  it.each([{}, { ...input, provider: 'unsupported_cloud' }, { ...input, accessKeyId: null }, { ...input, accessKeySecret: 123 }, { ...input, accessKeySecret: '********' }, { ...input, imageImportBucket: 'x'.repeat(64) }, { ...input, isActive: true }, { ...input, displayName: 'x'.repeat(81) }, { ...input, cloudWorkspaceId: '' }])('rejects incomplete or unsupported writes before service %j', async (payload) => {
    await request(app.getHttpServer()).post('/admin/cloud-contexts').send(payload).expect(400);
    expect(save).not.toHaveBeenCalled();
  });
  it('accepts explicit Alibaba binding and edit-target metadata through the generic endpoint', async () => {
    const payload = { ...input, provider: 'alibaba_cloud', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', cloudWorkspaceId: 'workspace-ali', displayName: '训练账号', imageImportBucket: 'existing-bucket' };
    await request(app.getHttpServer()).post('/admin/cloud-contexts').send(payload).expect(201);
    expect(save).toHaveBeenCalledWith(expect.objectContaining(payload));
  });
  it('rejects a workspace administrator who is not a platform manager before binding or audit', async () => {
    isPlatformManager = false;
    await request(app.getHttpServer()).post('/admin/cloud-contexts').send(input).expect(403);
    expect(save).not.toHaveBeenCalled(); expect(audit).not.toHaveBeenCalled();
  });
  it('keeps ordinary listings active-only and allows inactive catalog only for administrators', async () => {
    await request(app.getHttpServer()).get('/admin/cloud-contexts').expect(200);
    expect(list).toHaveBeenLastCalledWith({ includeInactive: false });
    await request(app.getHttpServer()).get('/admin/cloud-contexts?includeInactive=true').expect(200);
    expect(list).toHaveBeenLastCalledWith({ includeInactive: true });
    role = 'user'; isPlatformManager = false; list.mockClear();
    await request(app.getHttpServer()).get('/admin/cloud-contexts?includeInactive=true').expect(403);
    await request(app.getHttpServer()).get('/admin/cloud-contexts?includeInactive=1').expect(400);
    expect(list).not.toHaveBeenCalled();
  });
  it.each(['cpu=2x&memory=4', 'cpu=0&memory=4', 'cpu=2&memory=-1', 'cpu=2&memory=4.5', 'cpu=2'])('rejects malformed bound-context shapes before reading credentials %s', async (query) => {
    await request(app.getHttpServer()).get(`/admin/cloud-contexts/tencent-context/instance-type-availability?${query}`).expect(400);
    expect(getAccountContextById).not.toHaveBeenCalled();
  });
  it('uses the explicitly selected context for the exact shape query', async () => {
    await request(app.getHttpServer()).get('/admin/cloud-contexts/tencent-context/instance-type-availability?cpu=2&memory=4').expect(200);
    expect(getAccountContextById).toHaveBeenCalledWith('tencent-context');
    expect(getInstanceTypeAvailabilityInContext).toHaveBeenCalledWith({ cpu: 2, memory: 4 }, { provider: 'tencent_cloud' });
  });
});
});

describe('tencent-cloud-opentofu-renderer', () => {
function input(): TencentCloudSingleInstanceBatchRendererInput {
  return {
    batchId: 'batch-1', cloudAccountUid: '100000000001', region: 'ap-shanghai', zoneId: 'ap-shanghai-2',
    vpcId: 'vpc-fixture', securityGroupId: 'sg-fixture',
    members: [
      { rangeInstanceId: 'member-1', ownerUserId: 'owner-1', creationIntentId: 'intent-1', instanceName: 'first', instanceType: 'S5.MEDIUM4', imageId: 'img-fixture', subnetId: 'subnet-first', password: 'FirstFixture123!' },
      { rangeInstanceId: 'member-2', ownerUserId: 'owner-2', creationIntentId: 'intent-2', instanceName: 'second', instanceType: 'S5.MEDIUM4', imageId: 'img-fixture', subnetId: 'subnet-second', password: 'SecondFixture123!', internetMaxBandwidthOut: 5 },
    ],
  };
}

describe('TencentCloudOpenTofuRenderer', () => {
  const renderer = new TencentCloudOpenTofuRenderer();

  it('keeps frozen account, per-user ownership, network assignments and secrets separate', () => {
    const rendered = renderer.render(input());
    expect(rendered).toMatchObject({ batch_id: 'batch-1', cloud_account_uid: '100000000001', region: 'ap-shanghai', zone_id: 'ap-shanghai-2' });
    expect(rendered.members['member-1']).toMatchObject({ system_disk_type: 'CLOUD_PREMIUM', system_disk_size: 50, internet_max_bandwidth_out: 0, subnet_id: 'subnet-first', tags: { RangeInstanceId: 'member-1', OwnerUserId: 'owner-1', PlatformUserId: 'owner-1', CloudAccountUid: '100000000001', CreationIntentId: 'intent-1' } });
    expect(rendered.members['member-2']).toMatchObject({ internet_max_bandwidth_out: 5, subnet_id: 'subnet-second', tags: { RangeInstanceId: 'member-2', OwnerUserId: 'owner-2' } });
    expect(JSON.stringify(rendered.members)).not.toContain('Fixture123!');
    expect(rendered.member_passwords).toEqual({ 'member-1': 'FirstFixture123!', 'member-2': 'SecondFixture123!' });
    expect(rendered.members['member-1'].client_token).toBe('intent-1');
  });

  it('preserves stable identifiers for a fifty-member plan', () => {
    const request = input();
    request.members = Array.from({ length: 50 }, (_, index) => ({ ...request.members[0], rangeInstanceId: `member-${index}`, creationIntentId: `intent-${index}`, ownerUserId: `owner-${index % 2}` }));
    const rendered = renderer.render(request);
    expect(Object.keys(rendered.members)).toHaveLength(50);
    expect(rendered.members['member-49'].tags).toMatchObject({ RangeInstanceId: 'member-49', OwnerUserId: 'owner-1', CreationIntentId: 'intent-49' });
    expect(renderer.render(request)).toEqual(rendered);
  });

  it.each([
    ['duplicated member', (request: TencentCloudSingleInstanceBatchRendererInput) => { request.members[1].rangeInstanceId = request.members[0].rangeInstanceId; }],
    ['duplicated intent', (request: TencentCloudSingleInstanceBatchRendererInput) => { request.members[1].creationIntentId = request.members[0].creationIntentId; }],
    ['mixed region', (request: TencentCloudSingleInstanceBatchRendererInput) => { request.zoneId = 'ap-guangzhou-2'; }],
    ['cloud UID', (request: TencentCloudSingleInstanceBatchRendererInput) => { request.cloudAccountUid = ''; }],
    ['missing owner', (request: TencentCloudSingleInstanceBatchRendererInput) => { request.members[0].ownerUserId = ''; }],
    ['invalid image', (request: TencentCloudSingleInstanceBatchRendererInput) => { request.members[0].imageId = 'aliyun-image'; }],
    ['invalid disk size', (request: TencentCloudSingleInstanceBatchRendererInput) => { request.members[0].systemDiskSize = 19; }],
    ['fractional disk size', (request: TencentCloudSingleInstanceBatchRendererInput) => { request.members[0].systemDiskSize = 50.5; }],
    ['weak password', (request: TencentCloudSingleInstanceBatchRendererInput) => { request.members[0].password = 'abcdefghijk'; }],
    ['Windows hostname', (request: TencentCloudSingleInstanceBatchRendererInput) => { request.members[0].windows = true; request.members[0].hostName = 'long-windows-hostname'; }],
    ['invalid bandwidth', (request: TencentCloudSingleInstanceBatchRendererInput) => { request.members[0].internetMaxBandwidthOut = -1; }],
    ['too many members', (request: TencentCloudSingleInstanceBatchRendererInput) => { request.members = Array.from({ length: 100 }, (_, index) => ({ ...request.members[0], rangeInstanceId: `member-${index}`, creationIntentId: `intent-${index}` })); }],
  ])('rejects %s before writing a workspace', (_, mutate) => {
    const request = input();
    mutate(request);
    expect(() => renderer.render(request)).toThrow();
  });

  it('supports a complete empty definition for destroying batch members', () => {
    const request = input();
    request.members = [];
    expect(renderer.render(request)).toMatchObject({ members: {}, member_passwords: {}, vpc_id: 'vpc-fixture' });
  });
});
});

describe('tencent-cos-client', () => {
const context = { id: 'fixture-context', provider: 'tencent_cloud', accountUid: '100001', appId: '1250000000', regionId: 'ap-shanghai', accessKeyId: 'fixture-id', accessKeySecret: 'fixture-secret' };

const bucket = 'fixture-bucket-1250000000';

const headers = { 'Content-Type': 'application/octet-stream', 'Content-Length': '5', 'x-cos-forbid-overwrite': 'true',
  'x-cos-meta-platform-image-job': 'job-1', 'x-cos-meta-platform-image-owner': 'owner-1', 'x-cos-meta-platform-cloud-context': context.id };

describe('COS XML signing and bounded object transport', () => {
  it('matches the official canonical SHA1/HMAC derivation including empty query values and UTF8 paths', () => {
    const start = new Date('2026-10-10T00:00:00Z'), end = new Date(start.getTime() + 60000);
    const keyTime = `${start.getTime() / 1000};${end.getTime() / 1000}`;
    const host = `${bucket}.cos.ap-shanghai.myqcloud.com`;
    const canonical = `get\n/目录(1)\nacl=&prefix=a%20b%2B%2F\nhost=${host}\n`;
    const key = createHmac('sha1', 'fixture-secret').update(keyTime).digest('hex');
    const signature = createHmac('sha1', key).update(`sha1\n${keyTime}\n${createHash('sha1').update(canonical).digest('hex')}\n`).digest('hex');
    const signed = signCosRequest({ contextCredentials: context, method: 'GET', host, path: '/目录(1)', query: { prefix: 'a b+/', acl: '' }, startsAt: start, expiresAt: end });
    expect(signed.authorization).toContain(`q-url-param-list=acl;prefix&q-signature=${signature}`);
  });
  it('binds upload size/owner/job/context and overwrite refusal while omitting browser-forbidden headers', () => {
    const signed = presignCosObject({ contextCredentials: context, bucketName: bucket, objectKey: 'job-1/目录(1).qcow2', method: 'PUT', headers, expiresAt: new Date(Date.now() + 60000) });
    const url = new URL(signed.url);
    expect(url.pathname).toBe('/job-1/%E7%9B%AE%E5%BD%95%281%29.qcow2');
    expect(url.searchParams.get('q-header-list')).toContain('content-length');
    expect(signed.headers).not.toHaveProperty('content-length');
    expect(signed.headers).not.toHaveProperty('host');
    expect(signed.headers['x-cos-meta-platform-cloud-context']).toBe('fixture-context');
    const temporary = presignCosObject({ contextCredentials: { ...context, securityToken: 'fixture-token+/=' }, bucketName: bucket, objectKey: 'file', method: 'GET', expiresAt: new Date(Date.now() + 60000) });
    expect(new URL(temporary.url).searchParams.get('x-cos-security-token')).toBe('fixture-token+/=');
    expect(new URL(temporary.url).searchParams.get('q-url-param-list')).toBe('x-cos-security-token');
    expect(new URL(temporary.url).searchParams.get('q-header-list')).not.toContain('x-cos-security-token');
  });
  it.each([{ provider: 'alibaba_cloud' }, { appId: '9999' }, { appId: undefined }, { accountUid: null }, { regionId: 'evil.invalid' }])('rejects wrong or unknown context %j', change => {
    expect(() => presignCosObject({ contextCredentials: { ...context, ...change }, bucketName: bucket, objectKey: 'file', method: 'GET', expiresAt: new Date(Date.now() + 60000) })).toThrow('INVALID_REQUEST');
  });
  it.each(['../file', 'dir/../file', '/file', 'dir//file', 'file\n', ''])('rejects unsafe object path %j', objectKey => {
    expect(() => presignCosObject({ contextCredentials: context, bucketName: bucket, objectKey, method: 'GET', expiresAt: new Date(Date.now() + 60000) })).toThrow('INVALID_REQUEST');
  });
  it.each([{ 'Content-Length': String(COS_SINGLE_PUT_MAX_BYTES + 1) }, { 'Content-Length': '0' }, { 'x-cos-forbid-overwrite': 'false' }, { 'x-cos-meta-platform-cloud-context': 'foreign' }])('rejects unsafe PUT constraint %j', change => {
    expect(() => presignCosObject({ contextCredentials: context, bucketName: bucket, objectKey: 'file', method: 'PUT', headers: { ...headers, ...change }, expiresAt: new Date(Date.now() + 60000) })).toThrow('INVALID_REQUEST');
  });
  it('never follows redirects or leaks URL/headers in transport failures', async () => {
    const fetch = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('secret-bearing fake request failure'));
    await expect(requestCosObject({ contextCredentials: context, bucketName: bucket, objectKey: 'file', method: 'HEAD' })).rejects.toThrow('NETWORK_OR_TIMEOUT');
    expect(fetch.mock.calls[0][1]).toMatchObject({ redirect: 'error', signal: expect.anything() });
    fetch.mockRestore();
  });
  it('parses only complete bounded XML and rejects DTD, entity expansion, duplicate scalars and truncated documents', () => {
    expect(xmlText(parseCosXml('<?xml version="1.0"?><Owner><ID>a&amp;b</ID></Owner>', 'Owner'), 'ID')).toBe('a&b');
    for (const xml of ['<!DOCTYPE Owner><Owner/>', '<Owner><ID>&external;</ID></Owner>', '<Owner><ID>a</Owner>', '<Owner/>junk', '<Other/>']) expect(() => parseCosXml(xml, 'Owner')).toThrow();
    expect(() => xmlText(parseCosXml('<Owner><ID>a</ID><ID>b</ID></Owner>', 'Owner'), 'ID')).toThrow();
  });
  it('rejects a failed PUT while retaining explicit 404 evidence for HEAD and idempotent DELETE', async () => {
    const fetch = jest.spyOn(global, 'fetch').mockResolvedValue(new Response('', { status:404,headers:{'x-cos-request-id':'fixture-not-found'} }));
    await expect(requestCos({contextCredentials:context,bucketName:bucket,method:'PUT',query:{cors:''},body:'fixture'})).rejects.toThrow('HTTP_404');
    await expect(requestCos({contextCredentials:context,bucketName:bucket,method:'HEAD'})).resolves.toMatchObject({status:404});
    await expect(requestCos({contextCredentials:context,bucketName:bucket,method:'DELETE'})).resolves.toMatchObject({status:404});
    fetch.mockRestore();
  });

});
});
