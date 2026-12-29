import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { OidcPrincipalResolver } from '../src/admin/oidc-principal-resolver';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap/configure-app';
import { PrismaService } from '../src/database/prisma.service';
import { makeAliyunAvailableZonesResponse, makeAliyunInstanceTypesResponse } from './support/aliyun-harness';
import { createTestAccessToken, overrideTestOidc } from './support/test-oidc';

const MASKED = '********';
const AUTH = `Bearer ${createTestAccessToken('admin-oidc')}`;
const jsonRes = (payload: unknown, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: jest.fn().mockResolvedValue(payload),
  }) as unknown as Response;

function createFakePrisma() {
  let row: Record<string, unknown> | null = null;
  return {
    cloudAccountContext: { findFirst: jest.fn().mockResolvedValue(null) },
    systemCloudConfig: {
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) =>
        row && row.id === where.id ? { ...row } : null,
      ),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const now = new Date();
        row =
          row && row.id === where.id
            ? { ...row, ...update, updatedAt: now }
            : { ...create, createdAt: now, updatedAt: now };
        return { ...row };
      }),
    },
  };
}

async function withApp(
  prisma = createFakePrisma(),
  saveFromCloudConfig = jest.fn().mockResolvedValue({ status: 'ready' }),
  fn: (app: INestApplication) => Promise<void>,
) {
  const b = overrideTestOidc(Test.createTestingModule({ imports: [AppModule] }));
  b.overrideProvider(PrismaService).useValue(prisma);
  b.overrideProvider(CloudAccountContextsService).useValue({
    saveFromCloudConfig: async (s: Record<string, string>) => {
      const r = await saveFromCloudConfig(s as never);
      const { imageImportBucket: _b, ...cfg } = s;
      await prisma.systemCloudConfig.upsert({
        where: { id: 'default' },
        update: cfg,
        create: { id: 'default', ...cfg },
      });
      return r;
    },
  });
  b.overrideProvider(OidcPrincipalResolver).useValue({
    resolve: jest
      .fn()
      .mockResolvedValue({
        id: 'admin',
        username: 'admin',
        role: 'admin',
        status: 'active',
        isPlatformManager: true,
        cloudWorkspaceId: null,
      }),
  });
  const app = (await b.compile()).createNestApplication();
  configureApp(app);
  await app.init();
  try {
    await fn(app);
  } finally {
    await app.close();
  }
}

describe('Admin system config', () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;
  const seedEnv = (withAli = true) => {
    Object.assign(process.env, {
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'change-me',
      ADMIN_TOKEN: 'dev-admin-token',
    });
    if (withAli)
      Object.assign(process.env, {
        ALICLOUD_REGION: 'cn-hangzhou',
        ALICLOUD_ZONE_ID: 'cn-hangzhou-h',
        ALICLOUD_ACCESS_KEY: 'test-ak',
        ALICLOUD_SECRET_KEY: 'test-sk',
      });
    else
      for (const k of ['ALICLOUD_REGION', 'ALICLOUD_ZONE_ID', 'ALICLOUD_ACCESS_KEY', 'ALICLOUD_SECRET_KEY'])
        delete process.env[k];
  };
  afterEach(() => {
    process.env = { ...originalEnv };
    global.fetch = originalFetch;
  });

  it('reads masked defaults, persists patched cloud config, and survives app reload', async () => {
    seedEnv(true);
    const saveMock = jest.fn().mockResolvedValue({ status: 'ready' });
    await withApp(createFakePrisma(), saveMock, async (app) => {
      const init = await request(app.getHttpServer())
        .get('/admin/system-config')
        .set('authorization', AUTH)
        .expect(200);
      expect(init.body).toEqual({
        provider: 'alibaba_cloud',
        defaultRegion: 'cn-hangzhou',
        defaultZoneId: 'cn-hangzhou-h',
        accessKeyId: MASKED,
        accessKeySecret: MASKED,
        imageImportBucket: '',
      });
      const patch = {
        provider: 'alibaba_cloud',
        defaultRegion: 'cn-beijing',
        defaultZoneId: 'cn-beijing-k',
        accessKeyId: 'LTAI-updated',
        accessKeySecret: 'updated-secret',
        imageImportBucket: '',
      };
      const res = await request(app.getHttpServer())
        .patch('/admin/system-config')
        .set('authorization', AUTH)
        .send(patch)
        .expect(200);
      expect(res.body).toEqual({ ...patch, accessKeyId: MASKED, accessKeySecret: MASKED });
      expect(saveMock).toHaveBeenCalledWith(patch);
      expect(
        (
          await request(app.getHttpServer())
            .get('/admin/system-config')
            .set('authorization', AUTH)
            .expect(200)
        ).body,
      ).toEqual(res.body);
    });

    seedEnv(false);
    const shared = createFakePrisma();
    await withApp(shared, undefined, async (app) => {
      await request(app.getHttpServer())
        .patch('/admin/system-config')
        .set('authorization', AUTH)
        .send({
          provider: 'alibaba_cloud',
          defaultRegion: 'cn-shanghai',
          defaultZoneId: 'cn-shanghai-b',
          accessKeyId: 'reload-ak',
          accessKeySecret: 'reload-secret',
          imageImportBucket: '',
        })
        .expect(200);
    });
    seedEnv(false);
    await withApp(shared, undefined, async (app) => {
      expect(
        (
          await request(app.getHttpServer())
            .get('/admin/system-config')
            .set('authorization', AUTH)
            .expect(200)
        ).body,
      ).toEqual({
        provider: 'alibaba_cloud',
        defaultRegion: 'cn-shanghai',
        defaultZoneId: 'cn-shanghai-b',
        accessKeyId: MASKED,
        accessKeySecret: MASKED,
        imageImportBucket: '',
      });
      expect(shared.systemCloudConfig.findUnique).toHaveBeenCalledWith({ where: { id: 'default' } });
    });
  });

  it('filters instance-type availability to supported single-instance types, warns on 1C2G, and rejects bad query params', async () => {
    seedEnv(true);
    await withApp(createFakePrisma(), undefined, async (app) => {
      const fetchOk = jest
        .fn()
        .mockResolvedValueOnce(
          jsonRes(
            makeAliyunAvailableZonesResponse([
              { value: 'ecs.e-c1m2.large' },
              { value: 'ecs.c7.large' },
              { value: 'ecs.g7.large' },
              { value: 'ecs.c8y.small', status: 'SoldOut' },
            ]),
          ),
        )
        .mockResolvedValueOnce(
          jsonRes(
            makeAliyunInstanceTypesResponse([
              { id: 'ecs.e-c1m2.large', cpu: 2, mem: 4, family: 'ecs.e', gen: 'ecs-1' },
              { id: 'ecs.c7.large', cpu: 2, mem: 4, family: 'ecs.c7', gen: 'ecs-7' },
              { id: 'ecs.c8y.small', cpu: 1, mem: 2, family: 'ecs.c8y', gen: 'ecs-8', arch: 'ARM' },
            ]),
          ),
        );
      global.fetch = fetchOk as typeof global.fetch;
      expect(
        (
          await request(app.getHttpServer())
            .get('/admin/system-config/instance-type-availability?cpu=2&memory=4')
            .set('authorization', AUTH)
            .expect(200)
        ).body,
      ).toEqual({
        cpu: 2,
        memory: 4,
        regionId: 'cn-hangzhou',
        zoneId: 'cn-hangzhou-h',
        exactAvailable: true,
        warning: null,
        matches: [
          {
            instanceTypeId: 'ecs.e-c1m2.large',
            cpu: 2,
            memoryGiB: 4,
            family: 'ecs.e',
            generation: 'ecs-1',
            architecture: 'X86',
          },
        ],
      });

      global.fetch = jest
        .fn()
        .mockResolvedValueOnce(
          jsonRes(makeAliyunAvailableZonesResponse([{ value: 'ecs.c8y.small' }, { value: 'ecs.c7.large' }])),
        )
        .mockResolvedValueOnce(
          jsonRes(
            makeAliyunInstanceTypesResponse([
              { id: 'ecs.c8y.small', cpu: 1, mem: 2, family: 'ecs.c8y', gen: 'ecs-8', arch: 'ARM' },
              { id: 'ecs.c7.large', cpu: 2, mem: 4, family: 'ecs.c7', gen: 'ecs-7' },
            ]),
          ),
        ) as typeof global.fetch;
      expect(
        (
          await request(app.getHttpServer())
            .get('/admin/system-config/instance-type-availability?cpu=1&memory=2')
            .set('authorization', AUTH)
            .expect(200)
        ).body,
      ).toEqual({
        cpu: 1,
        memory: 2,
        regionId: 'cn-hangzhou',
        zoneId: 'cn-hangzhou-h',
        exactAvailable: false,
        matches: [],
        warning: '平台单实例执行器不支持 1C2G 规格。',
      });

      const noCall = jest.fn();
      global.fetch = noCall as typeof global.fetch;
      expect(
        (
          await request(app.getHttpServer())
            .get('/admin/system-config/instance-type-availability?cpu=0&memory=abc')
            .set('authorization', AUTH)
            .expect(400)
        ).body.message,
      ).toBe('cpu 和 memory 必须是大于 0 的整数');
      expect(noCall).not.toHaveBeenCalled();
    });
  });
});
