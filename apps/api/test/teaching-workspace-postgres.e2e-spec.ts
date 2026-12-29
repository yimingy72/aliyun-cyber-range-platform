import { randomUUID } from 'node:crypto';
import { Controller, Get, UseGuards, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import http from 'supertest';

import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import {
  CloudWorkspacesController,
  PlatformSessionController,
} from '../src/admin/cloud-workspaces.controller';
import { CloudWorkspacesService } from '../src/admin/cloud-workspaces.service';
import { OidcJwtVerifier } from '../src/admin/oidc-jwt-verifier';
import { OidcPrincipalResolver } from '../src/admin/oidc-principal-resolver';
import { runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { AuthorizationController } from '../src/authorization/authorization.controller';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { PrismaService } from '../src/database/prisma.service';
import { KeycloakAccountProvisioner } from '../src/identity/keycloak-account-provisioner';
import { OperationControlService } from '../src/operations/operation-control.service';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingController } from '../src/teaching/teaching.controller';
import { cleanupR12ImportData } from './support/postgres-teaching-harness';

jest.setTimeout(30_000);
const url = process.env.M01_WORKSPACE_TEST_DATABASE_URL;
const scoped = <T>(w: () => Promise<T>) => runInSystemCloudWorkspaceScope(w);

@Controller('admin/scenarios')
@UseGuards(AdminAuthGuard)
class RangeBoundaryController {
  @Get() get() {
    return { reached: true };
  }
}

(url ? describe : describe.skip)('teaching cloud workspace isolation (real PostgreSQL and HTTP)', () => {
  let db: PrismaService,
    access: PlatformAccessService,
    classes: TeachingClassService,
    authorization: AuthorizationController,
    app: INestApplication;
  let prefix: string, spaceA: string, spaceB: string, classA: string, classB: string, pendingClass: string;
  const directory = { findByUsername: jest.fn(), createUser: jest.fn() };
  const origEnv = { ...process.env };
  const id = (n: string) => `${prefix}-${n}`;
  const actor = (n: string) => ({
    id: id(n),
    username: n,
    role: n === 'admin' ? ('admin' as const) : ('user' as const),
    isPlatformManager: n === 'admin',
    cloudWorkspaceId:
      n === 'admin' || n === 'unbound-teacher' ? null : n === 'foreign-learner' ? spaceB : spaceA,
  });
  const authReq = () =>
    ({
      headers: {},
      adminUser: actor('admin'),
      authContext: { source: 'web', oauthClientId: 'fixture' },
    }) as never;
  const ep = (n: string, m: 'get' | 'post' | 'patch' | 'delete', p: string, ws?: string) => {
    const r = http(app.getHttpServer())
      [m](p)
      .set('authorization', `Bearer ${id(n)}.fixture.signature`);
    return ws ? r.set('x-cloud-workspace-id', ws) : r;
  };
  const grant = (
    n: string,
    roleId: string,
    scopeType: 'platform' | 'workspace' | 'class',
    scopeId: string,
    suf = roleId,
  ) =>
    db.userRoleAssignment.create({
      data: { id: id(`grant-${n}-${suf}`), userId: id(n), roleId, scopeType, scopeId, status: 'active' },
    });
  const member = (n: string, cloudWorkspaceId: string) =>
    db.workspaceMembership.create({
      data: { id: randomUUID(), userId: id(n), cloudWorkspaceId, source: 'fixture' },
    });

  beforeAll(async () => {
    Object.assign(process.env, {
      PLATFORM_RBAC_MODE: 'enforce',
      PLATFORM_AUTH_MODE: 'legacy',
      OIDC_ISSUER: 'http://isolated-identity.invalid/realms/fixture',
    });
    db = new PrismaService({ datasources: { db: { url: url! } } });
    const mod = await Test.createTestingModule({
      controllers: [
        TeachingController,
        CloudWorkspacesController,
        PlatformSessionController,
        AuthorizationController,
        RangeBoundaryController,
      ],
      providers: [
        AdminAuthGuard,
        PlatformAccessService,
        TeachingClassService,
        CloudWorkspacesService,
        { provide: PrismaService, useValue: db },
        { provide: KeycloakAccountProvisioner, useValue: directory },
        { provide: OperationControlService, useValue: {} },
        {
          provide: OidcJwtVerifier,
          useValue: {
            verifyAccessToken: async (t: string) => ({
              issuer: 'fixture',
              subject: t.split('.')[0],
              authorizedParty: 'web',
            }),
          },
        },
        {
          provide: OidcPrincipalResolver,
          useValue: {
            resolve: async ({ subject }: { subject: string }) => ({
              ...actor(subject.slice(prefix.length + 1)),
              id: subject,
            }),
          },
        },
      ],
    }).compile();
    access = mod.get(PlatformAccessService);
    classes = mod.get(TeachingClassService);
    authorization = mod.get(AuthorizationController);
    await access.ensurePresetRoles();
    app = mod.createNestApplication();
    await app.init();
  });

  beforeEach(async () =>
    scoped(async () => {
      prefix = `m01-${randomUUID().slice(0, 16)}`;
      spaceA = id('space-a');
      spaceB = id('space-b');
      classA = id('class-a');
      classB = id('class-b');
      pendingClass = id('class-pending');
      directory.findByUsername.mockReset().mockResolvedValue(null);
      directory.createUser
        .mockReset()
        .mockImplementation(async ({ username }: { username: string }) => ({ id: `subject-${username}` }));
      await db.cloudWorkspace.createMany({
        data: [spaceA, spaceB].map((s, i) => ({
          id: s,
          provider: 'alibaba_cloud',
          accountUid: id(`acc-${i}`),
          displayName: `空间${i ? 'B' : 'A'}`,
        })),
      });
      await db.platformUser.createMany({
        data: [
          'admin',
          'teacher',
          'collaborator',
          'platform-teacher',
          'class-teacher',
          'learner',
          'foreign-learner',
          'member-only',
          'unbound-teacher',
        ].map((n) => ({
          id: id(n),
          username: n,
          loginUsername: id(n),
          cloudWorkspaceId: actor(n).cloudWorkspaceId,
          passwordHash: '',
          role: 'user',
          status: 'active',
          lifecycleType: n.endsWith('learner') ? 'class_managed' : 'staff',
          oidcIssuer: process.env.OIDC_ISSUER,
          oidcSubject: `subject-${id(n)}`,
        })),
      });
      await db.platformRole.create({
        data: {
          id: id('reader-role'),
          key: id('reader-role'),
          name: id('reader-role'),
          description: 'fix',
          permissions: {
            create: ['module.teaching.access', 'teaching.class.read'].map((permission) => ({ permission })),
          },
        },
      });
      await grant('admin', 'role-platform-admin', 'platform', '');
      await grant('teacher', 'role-teacher', 'workspace', spaceA);
      await grant('teacher', id('reader-role'), 'workspace', spaceB, 'reader');
      await grant('collaborator', 'role-teacher', 'workspace', spaceA);
      await grant('platform-teacher', 'role-teacher', 'platform', '');
      await grant('unbound-teacher', 'role-teacher', 'platform', '');
      await grant('class-teacher', 'role-teacher', 'class', classA);
      await grant('learner', 'role-learner', 'platform', '');
      await grant('foreign-learner', 'role-learner', 'platform', '');
      for (const [n, s] of [
        ['teacher', spaceA],
        ['teacher', spaceB],
        ['platform-teacher', spaceA],
        ['class-teacher', spaceA],
        ['member-only', spaceA],
      ])
        await member(n, s);
      for (const [cid, s] of [
        [classA, spaceA],
        [classB, spaceB],
      ])
        await db.teachingClass.create({
          data: {
            id: cid,
            name: '一班',
            expiresAt: new Date('2099-01-01T00:00:00Z'),
            cloudWorkspaceId: s,
            createdByUserId: id('admin'),
            teachers: {
              create: [
                'admin',
                'teacher',
                ...(cid === classA ? ['platform-teacher', 'class-teacher'] : []),
              ].map((n) => ({ userId: id(n) })),
            },
          },
        });
      await db.teachingClass.create({
        data: {
          id: pendingClass,
          name: '待确认',
          createdByUserId: id('admin'),
          teachers: { create: [{ userId: id('admin') }] },
        },
      });
      await db.classEnrollment.createMany({
        data: [
          {
            classId: classA,
            userId: id('learner'),
            username: id('learner'),
            normalizedUsername: id('learner'),
          },
          {
            classId: classB,
            userId: id('foreign-learner'),
            username: id('foreign-learner'),
            normalizedUsername: id('foreign-learner'),
          },
        ],
      });
    }),
  );

  afterEach(async () => scoped(() => cleanupR12ImportData(db, prefix, { includeRanges: true })));
  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    process.env = origEnv;
  });

  it('enforces workspace defaults, cross-workspace denial, custom teaching roles, range boundary & lookup isolation', async () => {
    expect(
      (await ep('admin', 'get', '/admin/teaching/classes', spaceA).expect(200)).body.map((r: any) => r.id),
    ).toEqual([classA]);
    expect(
      (await ep('teacher', 'get', '/admin/teaching/classes').expect(200)).body.map((r: any) => r.id),
    ).toEqual([classA]);
    expect(
      (await ep('admin', 'get', '/admin/teaching/classes?scope=all').expect(200)).body.filter((r: any) =>
        r.id.startsWith(prefix),
      ),
    ).toHaveLength(3);
    await ep('teacher', 'get', '/admin/teaching/classes?scope=all', spaceA).expect(403);
    await ep('admin', 'get', '/admin/teaching/classes').expect(400);
    await ep('teacher', 'get', `/admin/teaching/classes/${classA}`, spaceB).expect(403);
    await ep('teacher', 'get', `/admin/teaching/classes/${classB}`, spaceB).expect(403);
    await ep('teacher', 'post', '/admin/teaching/classes', spaceB).send({ name: 'no' }).expect(403);
    expect(
      (
        await ep('teacher', 'post', '/admin/teaching/classes', spaceA)
          .send({ name: '新班', cloudWorkspaceId: spaceB, expiresAt: '2099-01-01T00:00:00Z' })
          .expect(201)
      ).body.cloudWorkspaceId,
    ).toBe(spaceA);
    await ep('class-teacher', 'get', `/admin/teaching/classes/${classA}`, spaceA).expect(200);
    await ep('class-teacher', 'post', '/admin/teaching/classes', spaceA)
      .send({ name: 'no', expiresAt: '2099-01-01T00:00:00Z' })
      .expect(403);
    await ep('platform-teacher', 'get', '/admin/teaching/classes', spaceB).expect(403);

    // Custom teaching role, membership/grant revocation recheck, cloud workspace metadata & range boundary
    await ep('teacher', 'post', `/admin/teaching/classes/${classA}/teachers`, spaceA)
      .send({ userId: id('collaborator') })
      .expect(409);
    const role = await authorization.createRole(authReq(), {
      name: id('ct'),
      permissions: ['module.teaching.access', 'teaching.class.manage', 'teaching.class.read'],
    });
    await authorization.assign(authReq(), {
      userId: id('collaborator'),
      roleKey: `custom-${role.id}`,
      scopeType: 'workspace',
      scopeId: spaceA,
    });
    await ep('teacher', 'post', `/admin/teaching/classes/${classA}/teachers`, spaceA)
      .send({ userId: id('collaborator') })
      .expect(201);
    await db.workspaceMembership.deleteMany({
      where: { userId: id('collaborator'), cloudWorkspaceId: spaceA },
    });
    await ep('collaborator', 'get', `/admin/teaching/classes/${classA}`, spaceA).expect(404);
    await ep('teacher', 'get', '/admin/cloud-workspaces').expect(403);
    expect((await ep('teacher', 'get', '/admin/cloud-workspaces/current').expect(200)).body).toMatchObject({
      id: spaceA,
      contexts: [],
      accountUid: null,
    });
    await ep('teacher', 'get', '/admin/scenarios', spaceA).expect(403);
    expect((await ep('learner', 'get', '/admin/session').expect(200)).body).toMatchObject({
      workspaceOptional: true,
      modules: ['assessment'],
    });
    expect((await ep('unbound-teacher', 'get', '/admin/cloud-workspaces/current').expect(200)).text).toBe(
      'null',
    );

    // Foreign lookup & membership-based class hijacking blocked
    await ep(
      'teacher',
      'get',
      `/admin/teaching/learners/lookup?username=${id('foreign-learner')}`,
      spaceA,
    ).expect(404);
    await ep('teacher', 'post', `/admin/teaching/classes/${classA}/learners`, spaceA)
      .send({ userId: id('foreign-learner') })
      .expect(404);
    await db.teachingClass.create({
      data: {
        id: id('hid-c'),
        cloudWorkspaceId: spaceA,
        name: '他班',
        createdByUserId: id('admin'),
        teachers: { create: [{ userId: id('admin') }] },
      },
    });
    await db.classEnrollment.updateMany({
      where: { classId: classA, userId: id('learner'), removedAt: null },
      data: { removedAt: new Date() },
    });
    await db.classEnrollment.create({
      data: {
        classId: id('hid-c'),
        userId: id('learner'),
        username: id('learner'),
        normalizedUsername: id('learner'),
      },
    });
    await member('learner', spaceA);
    await ep('teacher', 'get', `/admin/teaching/learners/lookup?username=${id('learner')}`).expect(404);
  });

  it('guards legacy pending-class binding, explicit account adoption, username/asset collisions & archived workspace protection', async () => {
    // Pending class rejects unbound teacher / foreign disabled learner, succeeds once resolved, then immutable
    await ep('admin', 'get', `/admin/teaching/classes/${pendingClass}`, spaceA).expect(404);
    await ep('teacher', 'post', `/admin/teaching/classes/${pendingClass}/workspace`, spaceA).expect(403);
    await db.classTeacher.deleteMany({ where: { classId: pendingClass } });
    await db.classTeacher.create({ data: { classId: pendingClass, userId: id('unbound-teacher') } });
    await ep('admin', 'post', `/admin/teaching/classes/${pendingClass}/workspace`, spaceA).expect(409);

    // Adoption checks: username collision & foreign owned template block adoption; valid adoption is immutable
    await expect(
      authorization.assign(authReq(), {
        userId: id('unbound-teacher'),
        roleKey: 'teacher',
        scopeType: 'workspace',
        scopeId: spaceA,
      }),
    ).rejects.toThrow('明确纳管');
    await scoped(() =>
      db.platformUser.create({
        data: {
          id: id('col'),
          username: 'unbound-teacher',
          loginUsername: id('col'),
          passwordHash: '',
          cloudWorkspaceId: spaceA,
        },
      }),
    );
    await expect(
      authorization.bindAccountWorkspace(authReq(), id('unbound-teacher'), { cloudWorkspaceId: spaceA }),
    ).rejects.toThrow('相同内部用户名');
    await db.platformUser.delete({ where: { id: id('col') } });
    await db.rangeTemplate.create({
      data: {
        id: id('f-own'),
        cloudWorkspaceId: spaceB,
        ownerUserId: id('unbound-teacher'),
        name: '旧',
        slug: id('f-own'),
        version: '1',
        modulePathOrRef: 'fix',
        variableSchema: {},
        outputSchema: {},
      },
    });
    await expect(
      authorization.bindAccountWorkspace(authReq(), id('unbound-teacher'), { cloudWorkspaceId: spaceA }),
    ).rejects.toThrow('其它空间的素材或资源');
    await db.rangeTemplate.delete({ where: { id: id('f-own') } });
    await ep('admin', 'post', `/admin/authorization/accounts/${id('unbound-teacher')}/workspace`)
      .send({ cloudWorkspaceId: spaceA })
      .expect(201);
    await expect(
      db.platformUser.update({ where: { id: id('unbound-teacher') }, data: { cloudWorkspaceId: spaceB } }),
    ).rejects.toThrow('immutable');

    // Disabled foreign learner in pending class blocks binding until removed
    await scoped(() =>
      db.platformUser.update({ where: { id: id('foreign-learner') }, data: { status: 'disabled' } }),
    );
    await db.classEnrollment.deleteMany({ where: { classId: classB, userId: id('foreign-learner') } });
    await db.classEnrollment.create({
      data: { classId: pendingClass, userId: id('foreign-learner'), legacyReviewRequired: true },
    });
    await ep('admin', 'post', `/admin/teaching/classes/${pendingClass}/workspace`, spaceA).expect(409);
    await db.classEnrollment.deleteMany({ where: { classId: pendingClass, userId: id('foreign-learner') } });
    await ep('admin', 'post', `/admin/teaching/classes/${pendingClass}/workspace`, spaceA)
      .send({ cloudWorkspaceId: spaceB })
      .expect(201);
    expect((await db.teachingClass.findUniqueOrThrow({ where: { id: pendingClass } })).cloudWorkspaceId).toBe(
      spaceA,
    );
    await expect(
      db.teachingClass.update({ where: { id: pendingClass }, data: { cloudWorkspaceId: spaceB } }),
    ).rejects.toThrow('immutable');

    // Workspace archiving blocked while teaching class references it & writes rejected when archived
    const spaces = new CloudWorkspacesService(db);
    await scoped(() =>
      db.platformUser.update({ where: { id: id('admin') }, data: { selectedCloudWorkspaceId: spaceA } }),
    );
    await expect(spaces.remove(actor('admin'), spaceB)).rejects.toThrow('教学班级引用');
    await db.cloudWorkspace.update({ where: { id: spaceB }, data: { archivedAt: new Date() } });
    await expect(
      db.teachingClass.create({
        data: { id: id('arch-c'), name: '拒绝', createdByUserId: id('admin'), cloudWorkspaceId: spaceB },
      }),
    ).rejects.toThrow('unavailable');
    await expect(classes.create(actor('admin'), '拒绝', spaceB, '2099-01-01T00:00:00Z')).rejects.toThrow(
      '已归档',
    );
  });
});
