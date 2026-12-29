import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap/configure-app';
import { PrismaService } from '../src/database/prisma.service';
import { OidcJwtVerifier } from '../src/admin/oidc-jwt-verifier';
import { runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { encryptCloudCredential } from '../src/admin/cloud-credential-encryption';
import { saveEnv } from './support/aliyun-harness';

const url = process.env.WORKSPACE_TEST_DATABASE_URL,
  issuer = 'https://workspace-fixture.invalid/realms/platform';

(url ? describe : describe.skip)(
  'Cloud workspace HTTP selection and authorization (isolated PostgreSQL)',
  () => {
    let app: INestApplication, prisma: PrismaService, restoreEnv: () => void;
    const req = (m: 'get' | 'post' | 'delete', p: string, sub = 'manager', ws?: string) => {
      const r = request(app.getHttpServer())[m](p).set('authorization', `Bearer ${sub}.fixture.jwt`);
      return ws ? r.set('x-cloud-workspace-id', ws) : r;
    };

    beforeAll(async () => {
      restoreEnv = saveEnv('CLOUD_WORKSPACE_ENFORCE_TEST_SCOPE', 'CLOUD_CREDENTIALS_ENCRYPTION_KEY');
      process.env.CLOUD_WORKSPACE_ENFORCE_TEST_SCOPE = '1';
      process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = 'ab'.repeat(32);
      prisma = new PrismaService({ datasources: { db: { url: url! } } });
      const mod = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(PrismaService)
        .useValue(prisma)
        .overrideProvider(OidcJwtVerifier)
        .useValue({
          verifyAccessToken: async (t: string) => ({
            issuer,
            subject: t.split('.')[0],
            authorizedParty: 'platform-web',
          }),
        })
        .compile();
      app = mod.createNestApplication();
      configureApp(app);
      await app.init();
    });

    beforeEach(async () =>
      runInSystemCloudWorkspaceScope(async () => {
        await prisma.$executeRawUnsafe('TRUNCATE TABLE "CloudWorkspace" CASCADE');
        await prisma.cloudWorkspace.createMany({
          data: [
            {
              id: 'space-a',
              provider: 'alibaba_cloud',
              accountUid: '100001',
              displayName: 'Account A',
              activeCloudAccountContextId: 'context-a',
            },
            {
              id: 'space-b',
              provider: 'tencent_cloud',
              accountUid: '100002',
              displayName: 'Account B',
              activeCloudAccountContextId: 'context-b',
            },
            {
              id: 'legacy-unbound',
              provider: 'alibaba_cloud',
              accountUid: null,
              displayName: 'Unverified history',
              isReadOnly: true,
            },
          ],
        });
        const binding = {
          provider: 'tencent_cloud' as const,
          accountUid: '100002',
          regionId: 'ap-nanjing',
          accessKeyId: 'synthetic-tencent-id',
        };
        await prisma.cloudAccountContext.createMany({
          data: [
            {
              id: 'context-a',
              cloudWorkspaceId: 'space-a',
              provider: 'alibaba_cloud',
              accountUid: '100001',
              displayName: 'Ali A',
              regionId: 'cn-hangzhou',
              zoneId: 'cn-hangzhou-h',
              accessKeyId: 'synthetic-ali-id',
              accessKeySecret: 'synthetic-ali-secret',
              status: 'ready',
              imageImportBucket: '',
              isActive: true,
            },
            {
              id: 'context-b',
              cloudWorkspaceId: 'space-b',
              ...binding,
              displayName: 'Tencent B',
              zoneId: 'ap-nanjing-1',
              accessKeySecret: encryptCloudCredential(
                'synthetic-tencent-secret',
                binding,
                Buffer.from('ab'.repeat(32), 'hex'),
              ),
              status: 'ready',
              imageImportBucket: '',
              isActive: false,
            },
          ],
        });
        await prisma.platformUser.createMany({
          data: [
            {
              id: 'manager',
              username: 'manager',
              loginUsername: 'manager',
              isPlatformManager: true,
              cloudWorkspaceId: null,
              selectedCloudWorkspaceId: 'space-a',
              oidcIssuer: issuer,
              oidcSubject: 'manager',
              passwordHash: 'synthetic-hash',
              role: 'admin',
            },
            {
              id: 'alice',
              username: 'alice',
              loginUsername: 'alice-a',
              cloudWorkspaceId: 'space-a',
              oidcIssuer: issuer,
              oidcSubject: 'alice',
              passwordHash: 'synthetic-hash',
              role: 'user',
            },
            {
              id: 'bob',
              username: 'bob',
              loginUsername: 'bob-b',
              cloudWorkspaceId: 'space-b',
              oidcIssuer: issuer,
              oidcSubject: 'bob',
              passwordHash: 'synthetic-hash',
              role: 'admin',
            },
          ],
        });
        for (const [id, provider] of [
          ['space-a', 'alibaba_cloud'],
          ['space-b', 'tencent_cloud'],
        ] as const) {
          await prisma.rangeTemplate.create({
            data: {
              id: `template-${id}`,
              cloudWorkspaceId: id,
              name: `Template ${id}`,
              slug: 'same-template',
              version: '1',
              cloudProvider: provider,
              modulePathOrRef: 'fixture',
              ownerUserId: 'manager',
              visibility: 'platform',
              variableSchema: {},
              outputSchema: {},
            },
          });
          const pub = await prisma.rangeTemplateVersion.create({
            data: {
              cloudWorkspaceId: id,
              templateId: `template-${id}`,
              version: '1',
              status: 'published',
              modulePathOrRef: 'fixture',
              variableSchema: {},
              outputSchema: {},
            },
          });
          await prisma.rangeTemplate.update({
            where: { id: `template-${id}` },
            data: { currentPublishedVersionId: pub.id },
          });
        }
      }),
    );

    afterAll(async () => {
      await app?.close();
      await prisma?.$disconnect();
      restoreEnv();
    });

    it('verifies session, workspace switching, per-window header isolation, RBAC denials, read-only legacy & deletion history preservation', async () => {
      expect((await req('get', '/admin/session', 'manager', 'missing-space').expect(200)).body).toMatchObject(
        { id: 'manager', isPlatformManager: true, cloudWorkspaceId: null },
      );

      const before = await runInSystemCloudWorkspaceScope(() =>
        prisma.cloudAccountContext.findMany({ orderBy: { id: 'asc' } }),
      );
      expect(
        (await req('get', '/admin/scenarios?view=platform').expect(200)).body.map(
          (i: { id: string }) => i.id,
        ),
      ).toEqual(['template-space-a']);
      await req('post', '/admin/cloud-workspaces/space-b/switch').send({}).expect(201);
      expect(
        (await req('get', '/admin/scenarios?view=platform').expect(200)).body.map(
          (i: { id: string }) => i.id,
        ),
      ).toEqual(['template-space-b']);
      await req('get', '/admin/scenarios/template-space-a').expect(404);
      await req('post', '/admin/cloud-workspaces/space-a/switch').send({}).expect(201);
      expect(
        (await req('get', '/admin/scenarios?view=platform').expect(200)).body.map(
          (i: { id: string }) => i.id,
        ),
      ).toEqual(['template-space-a']);
      expect(
        await runInSystemCloudWorkspaceScope(() =>
          prisma.cloudAccountContext.findMany({ orderBy: { id: 'asc' } }),
        ),
      ).toEqual(before);

      // Per-window selection & invalid header 404
      await req('post', '/admin/cloud-workspaces/space-b/switch').send({}).expect(201);
      expect(
        (await req('get', '/admin/cloud-workspaces/current', 'manager', 'space-a').expect(200)).body.id,
      ).toBe('space-a');
      expect((await req('get', '/admin/cloud-workspaces/current').expect(200)).body.id).toBe('space-b');
      await req('get', '/admin/cloud-workspaces/current', 'manager', 'not-real').expect(404);

      // Business user / admin isolation
      await req('post', '/admin/cloud-workspaces/space-b/switch', 'alice').send({}).expect(403);
      await req('get', '/admin/scenarios?view=platform', 'alice', 'space-b').expect(403);
      await req('get', '/admin/cloud-workspaces', 'bob').expect(403);
      await req('post', '/admin/cloud-workspaces/space-b/switch', 'bob').expect(403);
      await req(
        'get',
        '/admin/cloud-contexts/context-a/instance-type-availability?cpu=2&memory=4',
        'bob',
      ).expect(404);

      // Read-only legacy workspace & deletion guards preserving history
      await req('get', '/admin/scenarios?view=platform', 'manager', 'legacy-unbound').expect(200);
      await req('post', '/admin/scenarios', 'manager', 'legacy-unbound')
        .send({ name: 'readonly-blocked' })
        .expect(403);
      await req('post', '/admin/cloud-workspaces/space-a/switch', 'manager', 'legacy-unbound')
        .send({})
        .expect(201);
      await req('delete', '/admin/cloud-workspaces/space-b', 'bob').expect(403);
      await req('delete', '/admin/cloud-workspaces/space-a').expect(409);
      const removed = await req('delete', '/admin/cloud-workspaces/space-b').expect(200);
      expect(removed.body).toMatchObject({ id: 'space-b', retainedData: true });
      expect(JSON.stringify(removed.body)).not.toContain('synthetic-tencent');
      expect(
        (await req('get', '/admin/cloud-workspaces').expect(200)).body.map((s: { id: string }) => s.id),
      ).not.toContain('space-b');
      await req('post', '/admin/cloud-workspaces/space-b/switch').send({}).expect(409);
      expect(
        await runInSystemCloudWorkspaceScope(() =>
          prisma.rangeTemplate.count({ where: { cloudWorkspaceId: 'space-b' } }),
        ),
      ).toBe(1);
      expect(
        await runInSystemCloudWorkspaceScope(() =>
          prisma.operationAuditEvent.findMany({
            where: { toolName: 'cloud_account_remove', targetId: 'space-b', phase: 'succeeded' },
          }),
        ),
      ).toHaveLength(1);
    });
  },
);
