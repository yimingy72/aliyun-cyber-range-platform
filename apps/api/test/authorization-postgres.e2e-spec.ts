import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import http from 'supertest';

import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { OidcJwtVerifier } from '../src/admin/oidc-jwt-verifier';
import { OidcPrincipalResolver } from '../src/admin/oidc-principal-resolver';
import { runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import type { KeycloakIdentityService } from '../src/auth/keycloak-identity.service';
import { AuthorizationController } from '../src/authorization/authorization.controller';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { PrismaService } from '../src/database/prisma.service';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { createGate } from './support/aliyun-harness';
import {
  applyTeachingAuthEnv,
  cleanupR12ImportData,
  makeTeachingActor,
  makeTeachingRequest,
  seedTeachingUser,
} from './support/postgres-teaching-harness';

jest.setTimeout(30_000);
const url = process.env.RBAC_TEST_DATABASE_URL;
const scoped = <T>(w: () => Promise<T>) => runInSystemCloudWorkspaceScope(w);

(url ? describe : describe.skip)('RBAC PostgreSQL concurrency and scoped assignments', () => {
  let prisma: PrismaService,
    access: PlatformAccessService,
    authorization: AuthorizationController,
    classes: TeachingClassService;
  let prefix: string, restoreEnv: () => void;
  const issuer = 'http://isolated-rbac.invalid/realms/test';
  const id = (n: string) => `${prefix}-${n}`;
  const user = (uid: string, admin = false) => makeTeachingActor(() => uid, admin ? 'admin' : 'user');
  const req = (uid: string) => makeTeachingRequest(() => uid, 'admin') as never;

  beforeAll(async () => {
    restoreEnv = applyTeachingAuthEnv({ issuer });
    prisma = new PrismaService({ datasources: { db: { url: url! } } });
    access = new PlatformAccessService(prisma);
    authorization = new AuthorizationController(access, prisma);
    classes = new TeachingClassService(prisma, access);
    await access.ensurePresetRoles();
  });

  beforeEach(async () =>
    scoped(async () => {
      prefix = `rbac-${randomUUID().slice(0, 24)}`;
      await prisma.cloudWorkspace.create({
        data: {
          id: id('teaching-space'),
          provider: 'alibaba_cloud',
          accountUid: id('teaching-account'),
          displayName: 'Synthetic teaching space',
        },
      });
      for (const n of ['admin-a', 'admin-b', 'teacher-a', 'teacher-b', 'observer']) {
        const isT = n.startsWith('teacher'),
          isA = n.startsWith('admin');
        await seedTeachingUser(prisma, {
          id,
          name: n,
          username: n,
          issuer,
          workspaceId: isT ? id('teaching-space') : null,
          roleId: isA ? 'role-platform-admin' : isT ? 'role-teacher' : undefined,
          scopeType: 'platform',
          membership: isT,
        });
      }
    }),
  );

  afterEach(async () => scoped(() => cleanupR12ImportData(prisma, prefix)));
  afterAll(async () => {
    await prisma?.$disconnect();
    restoreEnv?.();
  });

  it('serializes last-admin revocations, self-unbinds, role deletion impact/archiving & forced deletion vs assign races', async () => {
    const revOuts = await Promise.allSettled(
      ['admin-a', 'admin-b'].map((n) => authorization.revoke(req(id(n)), id(`grant-${n}`))),
    );
    expect(revOuts.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const activeAdm = (
      await prisma.userRoleAssignment.findFirstOrThrow({
        where: { userId: { startsWith: prefix }, roleId: 'role-platform-admin', status: 'active' },
      })
    ).userId;
    const formerAdm = activeAdm === id('admin-a') ? id('admin-b') : id('admin-a');
    await expect(
      authorization.assign(req(formerAdm), {
        userId: id('observer'),
        roleKey: 'platform_admin',
        scopeType: 'platform',
        scopeId: '',
      }),
    ).rejects.toThrow('无权授予角色');

    const admin = req(activeAdm),
      ws = id('teaching-space'),
      clsId = id('class');
    await scoped(() =>
      prisma.teachingClass.create({
        data: {
          id: clsId,
          name: '权限班',
          cloudWorkspaceId: ws,
          createdByUserId: id('teacher-a'),
          teachers: { create: [id('teacher-a'), id('teacher-b')].map((userId) => ({ userId })) },
        },
      }),
    );
    const unbOuts = await Promise.allSettled(
      ['teacher-a', 'teacher-b'].map((n) => classes.unbindTeacher(user(id(n)), clsId, id(n), true, ws)),
    );
    expect(unbOuts.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await prisma.classTeacher.count({ where: { classId: clsId } })).toBe(1);

    // Unused role revision validation + preset protection + revoked archive + global visibility
    const r1 = await authorization.createRole(admin, {
      name: id('unused'),
      permissions: ['teaching.class.read'],
    });
    await expect(authorization.deleteRole(admin, r1.id, '0')).rejects.toMatchObject({ status: 400 });
    await expect(authorization.deleteRole(admin, r1.id, '2')).rejects.toMatchObject({ status: 409 });
    await expect(authorization.deleteRole(admin, 'role-platform-admin', '1')).rejects.toThrow(
      '预置角色不能删除',
    );
    const g1 = await authorization.assign(admin, {
      userId: id('observer'),
      roleKey: r1.key,
      scopeType: 'platform',
      scopeId: '',
    });
    await expect(authorization.deleteRole(admin, r1.id, '2')).rejects.toThrow('请先查看删除影响');
    await authorization.revoke(admin, g1.id);
    await expect(authorization.deleteRole(admin, r1.id, '3')).resolves.toEqual({ id: r1.id, deleted: true });
    expect(
      await prisma.platformAuditEvent.findFirstOrThrow({
        where: { action: 'platform_role_assignment_archive', targetId: g1.id },
      }),
    ).toBeTruthy();

    // Paginated impact + forced delete keeps users/memberships/other grants & serializes against assign
    await prisma.platformUser.update({ where: { id: activeAdm }, data: { selectedCloudWorkspaceId: ws } });
    const r2 = await authorization.createRole(admin, {
      operationId: randomUUID(),
      name: id('multi'),
      permissions: ['teaching.class.manage', 'teaching.class.read'],
    });
    await authorization.assign(admin, {
      userId: id('teacher-a'),
      roleKey: r2.key,
      scopeType: 'workspace',
      scopeId: ws,
    });
    await authorization.assign(admin, {
      userId: id('teacher-a'),
      roleKey: r2.key,
      scopeType: 'class',
      scopeId: clsId,
    });
    await authorization.assign(admin, {
      userId: id('teacher-b'),
      roleKey: r2.key,
      scopeType: 'platform',
      scopeId: '',
    });
    const p1 = await authorization.deletionImpact(admin, r2.id, { page: '1', pageSize: '1' });
    const p2 = await authorization.deletionImpact(admin, r2.id, { page: '2', pageSize: '1' });
    expect([p1.total, p2.impactToken]).toEqual([2, p1.impactToken]);
    const raceDel = await Promise.allSettled([
      authorization.deleteRole(admin, r2.id, '4', 'true', p1.impactToken),
      authorization.assign(admin, {
        userId: id('observer'),
        roleKey: r2.key,
        scopeType: 'platform',
        scopeId: '',
        expectedRevision: 4,
      }),
    ]);
    expect(raceDel.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const confirmActive = jest.fn();
    const resolver = new OidcPrincipalResolver(prisma, {
      confirmActive,
    } as unknown as KeycloakIdentityService);
    await expect(resolver.resolve({ issuer, subject: id('subject-teacher-a') })).resolves.toMatchObject({
      id: id('teacher-a'),
      status: 'active',
    });
  });

  it('enforces workspace boundaries, last-teacher/pending-op blocks, scope expansion rejection, mid-flight revocation & HTTP workspace check', async () => {
    const actorId = id('admin-a'),
      admin = req(actorId),
      ws = id('teaching-space'),
      otherWs = id('other-space');
    await scoped(async () => {
      await prisma.cloudWorkspace.create({
        data: { id: otherWs, provider: 'alibaba_cloud', accountUid: id('other-acc'), displayName: 'Other' },
      });
      await prisma.platformUser.update({ where: { id: id('admin-b') }, data: { cloudWorkspaceId: otherWs } });
      await prisma.platformUser.create({
        data: {
          id: id('other-t'),
          username: id('other-t'),
          loginUsername: id('other-t'),
          passwordHash: '',
          cloudWorkspaceId: otherWs,
          oidcIssuer: issuer,
          oidcSubject: id('subject-other-t'),
        },
      });
    });

    // Cross-workspace role deletion blocked without leaking outside accounts
    const rCross = await authorization.createRole(admin, {
      name: id('cross'),
      permissions: ['teaching.class.read'],
    });
    await authorization.assign(admin, {
      userId: id('teacher-a'),
      roleKey: rCross.key,
      scopeType: 'workspace',
      scopeId: ws,
    });
    await authorization.assign(admin, {
      userId: id('admin-b'),
      roleKey: rCross.key,
      scopeType: 'workspace',
      scopeId: otherWs,
    });
    await authorization.assign(admin, {
      userId: id('other-t'),
      roleKey: rCross.key,
      scopeType: 'platform',
      scopeId: '',
    });
    const unsel = await authorization.deletionImpact(admin, rCross.id);
    expect(unsel.blockedReason).toContain('基础配置选择');
    await prisma.platformUser.update({ where: { id: actorId }, data: { selectedCloudWorkspaceId: ws } });
    const sc = await authorization.deletionImpact(admin, rCross.id);
    expect(sc.blockedReason).toContain('当前管理范围');
    expect(JSON.stringify(sc)).not.toContain(id('other-t'));
    await expect(authorization.deleteRole(admin, rCross.id, '4', 'true', sc.impactToken)).rejects.toThrow(
      '当前管理范围',
    );

    // Last-teacher & pending learner_password block deletion; read-only role ignores unrelated unstaffed class
    const rMgr = await authorization.createRole(admin, {
      name: id('mgr'),
      permissions: ['teaching.class.manage'],
    });
    await authorization.assign(admin, {
      userId: id('teacher-a'),
      roleKey: rMgr.key,
      scopeType: 'workspace',
      scopeId: ws,
    });
    await scoped(async () => {
      await prisma.userRoleAssignment.update({
        where: { id: id('grant-teacher-a') },
        data: { status: 'revoked' },
      });
      await prisma.teachingClass.create({
        data: {
          id: id('handover'),
          name: '交接班',
          cloudWorkspaceId: ws,
          createdByUserId: id('teacher-a'),
          teachers: { create: { userId: id('teacher-a') } },
        },
      });
    });
    expect((await authorization.deletionImpact(admin, rMgr.id)).blockedReason).toContain('至少需要保留一位');
    await scoped(() =>
      prisma.classTeacher.create({ data: { classId: id('handover'), userId: id('teacher-b') } }),
    );
    const okImp = await authorization.deletionImpact(admin, rMgr.id);
    expect(okImp.blockedReason).toBeNull();
    const opId = id('pend-op');
    await prisma.identityAccountOperation.create({
      data: {
        id: opId,
        actorUserId: actorId,
        targetUserId: id('teacher-a'),
        type: 'learner_password',
        requestHash: 'f',
        requestData: {},
        issuer,
      },
    });
    expect((await authorization.deletionImpact(admin, rMgr.id)).blockedReason).toContain('未完成的身份操作');
    await prisma.identityAccountOperation.update({ where: { id: opId }, data: { state: 'completed' } });
    await expect(
      authorization.deleteRole(admin, rMgr.id, '2', 'true', okImp.impactToken),
    ).resolves.toMatchObject({ deleted: true });

    // Custom role assignment/revocation + role edit expanding platform grant rejected
    const rCustom = await authorization.createRole(admin, {
      name: id('cust'),
      permissions: ['module.range.access', 'range.template.read'],
    });
    const obs = user(id('observer'));
    await authorization.bindAccountWorkspace(admin, obs.id, { cloudWorkspaceId: ws });
    const asg = await authorization.assign(admin, {
      userId: obs.id,
      roleKey: rCustom.key,
      scopeType: 'workspace',
      scopeId: ws,
    });
    expect((await access.allows(obs, 'range.template.read', { type: 'workspace', id: ws })).ok).toBe(true);
    expect((await access.allows(obs, 'range.template.read', { type: 'workspace', id: 'other' })).ok).toBe(
      false,
    );
    await authorization.revoke(admin, asg.id);
    expect((await access.allows(obs, 'range.template.read', { type: 'workspace', id: ws })).ok).toBe(false);

    const rExp = await authorization.createRole(admin, {
      name: id('exp'),
      permissions: ['teaching.class.read'],
    });
    await authorization.assign(admin, {
      userId: obs.id,
      roleKey: rExp.key,
      scopeType: 'platform',
      scopeId: '',
    });
    await expect(
      authorization.updateRole(admin, rExp.id, {
        name: id('exp'),
        permissions: ['module.range.access', 'range.instance.create'],
      }),
    ).rejects.toThrow('新权限不适用于现有授权范围');

    // Mid-flight deletion permission recheck
    const rMid = await authorization.createRole(req(id('admin-b')), {
      name: id('mid'),
      permissions: ['teaching.class.read'],
    });
    await authorization.assign(req(id('admin-b')), {
      userId: obs.id,
      roleKey: rMid.key,
      scopeType: 'platform',
      scopeId: '',
    });
    const midImp = await authorization.deletionImpact(req(id('admin-b')), rMid.id);
    const origAllows = access.allows.bind(access),
      chk = createGate(),
      pau = createGate();
    let first = true;
    const spy = jest.spyOn(access, 'allows').mockImplementation(async (...args) => {
      const r = await origAllows(...args);
      if (args[0].id === id('admin-b') && first) {
        first = false;
        chk.release();
        await pau.promise;
      }
      return r;
    });
    const expRej = expect(
      authorization.deleteRole(req(id('admin-b')), rMid.id, '2', 'true', midImp.impactToken),
    ).rejects.toThrow('无权授予角色');
    await chk.promise;
    try {
      await authorization.revoke(admin, id('grant-admin-b'));
    } finally {
      pau.release();
    }
    await expRej;
    spy.mockRestore();

    // HTTP forged workspace header rejected, selected workspace confirmed deletion succeeds
    await prisma.platformUser.update({ where: { id: actorId }, data: { selectedCloudWorkspaceId: null } });
    const testing = await Test.createTestingModule({
      controllers: [AuthorizationController],
      providers: [
        PlatformAccessService,
        AdminAuthGuard,
        { provide: PrismaService, useValue: prisma },
        {
          provide: OidcJwtVerifier,
          useValue: {
            verifyAccessToken: async () => ({
              issuer: 'test',
              subject: actorId,
              authorizedParty: 'cyber-range',
            }),
          },
        },
        { provide: OidcPrincipalResolver, useValue: { resolve: async () => user(actorId, true) } },
      ],
    }).compile();
    const app = testing.createNestApplication();
    await app.init();
    try {
      const cr = await http(app.getHttpServer())
        .post('/admin/authorization/roles')
        .set('authorization', 'Bearer f.p.s')
        .send({ name: id('http-r'), permissions: ['range.template.read', 'module.range.access'] })
        .expect(201);
      const rUrl = `/admin/authorization/roles/${cr.body.id}`;
      await authorization.assign(admin, {
        userId: id('teacher-a'),
        roleKey: cr.body.key,
        scopeType: 'workspace',
        scopeId: ws,
      });
      await http(app.getHttpServer())
        .get(`${rUrl}/deletion-impact`)
        .set('authorization', 'Bearer f.p.s')
        .set('x-cloud-workspace-id', ws)
        .expect(409);
      await prisma.platformUser.update({ where: { id: actorId }, data: { selectedCloudWorkspaceId: ws } });
      const imp = await http(app.getHttpServer())
        .get(`${rUrl}/deletion-impact`)
        .set('authorization', 'Bearer f.p.s')
        .set('x-cloud-workspace-id', ws)
        .expect(200);
      await http(app.getHttpServer())
        .delete(rUrl)
        .set('authorization', 'Bearer f.p.s')
        .query({ expectedRevision: 2, force: true, impactToken: imp.body.impactToken })
        .expect(200);
      expect(await prisma.platformRole.count({ where: { id: cr.body.id } })).toBe(0);
    } finally {
      await app.close();
    }
  });
});
