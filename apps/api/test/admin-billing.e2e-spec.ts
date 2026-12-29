import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { BillingBssClient } from '../src/admin/billing-bss-client';
import { SystemConfigService } from '../src/admin/system-config.service';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap/configure-app';
import { AdminTransactionsService } from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { createProvenBillingLedger } from './support/create-billing-fixture';
import { createPrismaStub } from './support/prisma-stub';
import { loginAsStubUser, overrideTestOidc } from './support/test-oidc';

describe('Admin billing', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    process.env.ADMIN_USERNAME = 'admin';
    process.env.ADMIN_PASSWORD = 'change-me';
    process.env.ADMIN_TOKEN = 'dev-admin-token';

    const stub = createPrismaStub();
    prisma = stub.prisma;
    await prisma.platformUser.create({ data: { id: 'admin', username: 'admin', loginUsername: 'admin', passwordHash: 'unused', role: 'admin', status: 'active' } });
    await prisma.platformUser.create({ data: { id: 'user-1', username: 'alice', loginUsername: 'alice', passwordHash: 'unused', role: 'user', status: 'active' } });

    const { ledger } = await createProvenBillingLedger(prisma, {
      cloudAccountUid: '1234567890', regionId: 'cn-hangzhou', cloudResourceId: 'i-test-1', cloudResourceType: 'ecs',
      billingScope: 'user', ownerUserId: 'user-1', billingStartAt: new Date('2026-07-16T00:00:00.000Z'), tagsSnapshot: { CreatedBy: 'cyber-range-platform' },
    });
    const { ledger: platformLedger } = await createProvenBillingLedger(prisma, {
      cloudAccountUid: '1234567890', regionId: 'cn-hangzhou', cloudResourceId: 'eip-1', cloudResourceType: 'eip',
      billingScope: 'platform', billingStartAt: new Date('2026-07-16T00:00:00.000Z'), tagsSnapshot: { CreatedBy: 'cyber-range-platform' },
    });

    await stub.adminTx.replaceBillingDay({
      cloudProvider: 'alibaba_cloud',
      cloudAccountUid: '1234567890',
      billingDate: '2026-07-16',
      lineItems: [
        { cloudAccountUid: '1234567890', syncBatchId: 'sync-1', sourceFingerprint: 'line-1', billCycle: '2026-07', billingDate: '2026-07-16', productCode: 'ecs', productDetail: '云服务器ECS-按量付费', billItem: '云服务器配置', cloudResourceId: 'i-test-1', cloudResourceType: 'ecs', pretaxAmount: 1.25, currency: 'CNY', billingScope: 'user', ownerUserId: 'user-1', matchedLedgerId: ledger.id, rawPayload: {} },
        { cloudAccountUid: '1234567890', syncBatchId: 'sync-1', sourceFingerprint: 'line-2', billCycle: '2026-07', billingDate: '2026-07-16', productCode: 'eip', productDetail: '弹性公网IP', billItem: '公网IP保有费', cloudResourceId: 'eip-1', cloudResourceType: 'eip', pretaxAmount: 0.5, currency: 'CNY', billingScope: 'platform', matchedLedgerId: platformLedger.id, rawPayload: {} },
      ],
      anomalies: [
        { cloudAccountUid: '1234567890', syncBatchId: 'sync-1', sourceFingerprint: 'anomaly-1', billCycle: '2026-07', billingDate: '2026-07-16', cloudResourceId: 'cn-hangzhou', cloudResourceType: 'snapshot_region', pretaxAmount: 0.88, currency: 'CNY', reason: 'missing aggregation rule', rawPayload: {} },
      ],
    });

    const moduleRef = await overrideTestOidc(Test.createTestingModule({ imports: [AppModule] }), prisma)
      .overrideProvider(PrismaService).useValue(prisma)
      .overrideProvider(AdminTransactionsService).useValue(stub.adminTx)
      .overrideProvider(SystemConfigService).useValue({
        getAccountContext: jest.fn().mockResolvedValue({ provider: 'alibaba_cloud', accountUid: '1234567890', accountUidResolved: true, defaultRegion: 'cn-hangzhou', imageImportBucket: '' }),
      })
      .overrideProvider(BillingBssClient).useValue({
        listDailyBillingItems: jest.fn(async () => [{ ProductCode: 'ecs', ProductDetail: '云服务器ECS-按量付费', BillingItem: '云服务器配置', InstanceID: 'i-test-1', PretaxAmount: 1.25, Currency: 'CNY' }]),
      })
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  it('permits CORS cache-control header, enforces admin-only billing routes, serves summary/users/groups/items/sync/CSV, and sanitizes precision errors', async () => {
    const cors = await request(app.getHttpServer()).options('/admin/billing/entries')
      .set('Origin', 'https://billing-ui.example')
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'authorization,cache-control,x-cloud-workspace-id')
      .expect(204);
    expect(cors.headers['access-control-allow-headers']).toContain('cache-control');

    const userToken = await loginAsStubUser(prisma, 'alice');
    await request(app.getHttpServer()).get('/admin/billing/summary').set('authorization', `Bearer ${userToken}`).expect(403);

    const adminToken = await loginAsStubUser(prisma, 'admin');
    const q = 'startAt=2026-07-16&endAt=2026-07-16';
    const summary = await request(app.getHttpServer()).get(`/admin/billing/summary?${q}`).set('authorization', `Bearer ${adminToken}`).expect(200);
    expect(summary.body).toMatchObject({ totalPretaxAmount: 1.75, platformPretaxAmount: 0.5, anomalyCount: 0, billingScope: 'platform_resources', billingStatus: 'provisional' });

    const users = await request(app.getHttpServer()).get(`/admin/billing/users?${q}`).set('authorization', `Bearer ${adminToken}`).expect(200);
    expect(users.body).toMatchObject({ total: 2, items: [expect.objectContaining({ userId: 'user-1', username: 'alice', pretaxAmount: 1.25 }), expect.objectContaining({ userId: 'admin', pretaxAmount: 0 })] });

    const userGroups = await request(app.getHttpServer()).get(`/admin/billing/user-groups?${q}`).set('authorization', `Bearer ${adminToken}`).expect(200);
    expect(userGroups.body.items[0]).toMatchObject({ kind: 'range_launch', pretaxAmount: 1.25 });

    const platformGroups = await request(app.getHttpServer()).get(`/admin/billing/platform/groups?${q}`).set('authorization', `Bearer ${adminToken}`).expect(200);
    expect(platformGroups.body.items[0]).toMatchObject({ kind: 'range_launch', pretaxAmount: 0.5 });

    const userItems = await request(app.getHttpServer()).get(`/admin/billing/users/user-1/items?${q}`).set('authorization', `Bearer ${adminToken}`).expect(200);
    expect(userItems.body).toEqual([expect.objectContaining({ cloudResourceId: 'i-test-1', pretaxAmount: 1.25 })]);

    const platformItems = await request(app.getHttpServer()).get(`/admin/billing/platform/items?${q}`).set('authorization', `Bearer ${adminToken}`).expect(200);
    expect(platformItems.body).toEqual([expect.objectContaining({ cloudResourceId: 'eip-1', pretaxAmount: 0.5 })]);

    await request(app.getHttpServer()).get(`/admin/billing/anomalies?${q}`).set('authorization', `Bearer ${adminToken}`).expect(200).expect([]);

    await request(app.getHttpServer()).post('/admin/billing/sync').set('authorization', `Bearer ${adminToken}`).send({ startAt: '2026-07-16', endAt: '2026-07-16' }).expect(201).expect({ syncedDays: 1, importedLineItems: 1, anomalyCount: 0, deferredCount: 0 });

    const csv = await request(app.getHttpServer()).get(`/admin/billing/export/users.csv?${q}`).set('authorization', `Bearer ${adminToken}`).expect(200);
    expect(csv.text).toContain('userId,username,currency,pretaxAmount,itemCount');
    expect(csv.text).toContain('user-1,alice');

    (app.get(BillingBssClient).listDailyBillingItems as jest.Mock).mockRejectedValueOnce(new Error('BSS PretaxAmount exceeds ledger precision; upstream-private-detail'));
    const errRes = await request(app.getHttpServer()).post('/admin/billing/sync').set('authorization', `Bearer ${adminToken}`).send({ startAt: '2026-07-16', endAt: '2026-07-16' }).expect(502);
    expect(errRes.body.code).toBe('BILLING_AMOUNT_PRECISION');
    expect(errRes.text).not.toContain('upstream-private-detail');
  });
});
