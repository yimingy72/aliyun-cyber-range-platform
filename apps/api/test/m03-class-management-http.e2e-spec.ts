import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import http from 'supertest';

import { ADMIN_REPOSITORY } from '../src/admin/admin.repository';
import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { OidcJwtVerifier } from '../src/admin/oidc-jwt-verifier';
import { OidcPrincipalResolver } from '../src/admin/oidc-principal-resolver';
import { KeycloakIdentityService } from '../src/auth/keycloak-identity.service';
import { runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { configureApp } from '../src/bootstrap/configure-app';
import { PrismaService } from '../src/database/prisma.service';
import { IdentityDirectoryTimeout, KeycloakAccountProvisioner } from '../src/identity/keycloak-account-provisioner';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingController } from '../src/teaching/teaching.controller';
import { TeachingLearnerAccountsController } from '../src/teaching/teaching-learner-accounts.controller';
import { TeachingLearnerLifecycleService } from '../src/teaching/teaching-learner-lifecycle.service';
import { TeachingLearnerAccountsService } from '../src/teaching/teaching-learner-accounts.service';

const databaseUrl = process.env.M03_HTTP_TEST_DATABASE_URL;
(databaseUrl ? describe : describe.skip)('M03 teaching HTTP routes with real authorization and PostgreSQL', () => {
  let app: INestApplication;
  let db: PrismaService;
  let prefix: string;
  const originalEnv = { ...process.env };
  const issuer = 'http://m03-http-isolated.invalid/realms/test';
  const identities = new Map<string, { id: string; username: string; displayName: string; enabled: boolean }>();
  const directory = {
    learnerIdentity: jest.fn(async (subject: string) => {
      const user = identities.get(subject);
      if (!user) throw new Error('Missing fixture identity');
      return { ...user, protectedIdentity: false };
    }),
    getUser: jest.fn(async (subject: string) => {
      const user = identities.get(subject);
      if (!user) throw new Error('Missing fixture identity');
      return { ...user };
    }),
    createUser: jest.fn(async ({ username, displayName }: { username: string; displayName: string }) => {
      const subject = `kc-${randomUUID()}`;
      identities.set(subject, { id: subject, username, displayName, enabled: true });
      return { id: subject };
    }),
  };
  const id = (name: string) => `${prefix}-${name}`;
  const scoped = <T>(work: () => Promise<T>) => runInSystemCloudWorkspaceScope(work);
  const endpoint = (name: string, method: 'get' | 'post' | 'patch' | 'delete', path: string, workspace?: string) => {
    const request = http(app.getHttpServer())[method](path).set('authorization', `Bearer ${id(name)}.fixture.signature`);
    return workspace ? request.set('x-cloud-workspace-id', workspace) : request;
  };
  const classPath = (name = 'one') => `/admin/teaching/classes/${id(name)}`;
  const operationPath = (operationId: string) => `/admin/teaching/learner-operations/${operationId}`;

  beforeAll(async () => {
    if (!['localhost', '127.0.0.1', '::1', 'm02-postgres', 'teaching-ci-postgres'].includes(new URL(databaseUrl!).hostname)) {
      throw new Error('M03 HTTP tests require isolated local PostgreSQL');
    }
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.PLATFORM_AUTH_MODE = 'keycloak';
    process.env.OIDC_ISSUER = issuer;
    process.env.OIDC_UNIFIED_CLIENT_ID = 'cyber-range';
    process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY = 'cd'.repeat(32);
    db = new PrismaService({ datasources: { db: { url: databaseUrl! } } });
    const module = await Test.createTestingModule({
      controllers: [TeachingController, TeachingLearnerAccountsController],
      providers: [AdminAuthGuard, OidcPrincipalResolver, PlatformAccessService, TeachingClassService, TeachingLearnerAccountsService, TeachingLearnerLifecycleService,
        { provide: PrismaService, useValue: db },
        { provide: KeycloakAccountProvisioner, useValue: directory },
        { provide: OidcJwtVerifier, useValue: {
          verifyAccessToken: async (token: string) => ({ issuer, subject: token.split('.')[0], authorizedParty: 'cyber-range' }),
        } },
        { provide: KeycloakIdentityService, useValue: {
          confirmActive: async (subject: string) => {
            if (!identities.get(subject)?.enabled) throw new UnauthorizedException('Fixture identity is disabled');
            return { username: identities.get(subject)!.username };
          },
        } },
        { provide: ADMIN_REPOSITORY, useValue: {
          getPlatformUserByOidcIdentity: (oidcIssuer: string, oidcSubject: string) => db.platformUser.findUnique({
            where: { oidcIssuer_oidcSubject: { oidcIssuer, oidcSubject } },
          }),
        } },
      ],
    }).compile();
    await module.get(PlatformAccessService).ensurePresetRoles();
    app = module.createNestApplication();
    configureApp(app);
    await app.init();
  });

  beforeEach(async () => scoped(async () => {
    prefix = `m03-http-${randomUUID().slice(0, 10)}`;
    identities.clear();
    jest.clearAllMocks();
    await db.cloudWorkspace.createMany({ data: ['a', 'b'].map(name => ({
      id: id(`space-${name}`), provider: 'alibaba_cloud', accountUid: id(`account-${name}`), displayName: name,
    })) });
    for (const name of ['admin', 'teacher', 'teacher2', 'outsider', 'foreign', 'learner', 'other-learner']) {
      const learner = name.endsWith('learner');
      const workspaceId = name === 'admin' ? null : id(name === 'foreign' ? 'space-b' : 'space-a');
      identities.set(id(name), { id: id(name), username: id(name), displayName: name, enabled: true });
      await db.platformUser.create({ data: {
        id: id(name), username: id(name), loginUsername: id(name), displayName: name, passwordHash: '',
        oidcIssuer: issuer, oidcSubject: id(name), lifecycleType: learner ? 'class_managed' : 'staff', cloudWorkspaceId: workspaceId,
      } });
      await db.userRoleAssignment.create({ data: {
        id: randomUUID(), userId: id(name), roleId: name === 'admin' ? 'role-platform-admin' : learner ? 'role-learner' : 'role-teacher',
        scopeType: name === 'admin' || learner ? 'platform' : 'workspace', scopeId: name === 'admin' || learner ? '' : workspaceId!,
      } });
      if (workspaceId && !learner) await db.workspaceMembership.create({ data: {
        id: randomUUID(), userId: id(name), cloudWorkspaceId: workspaceId, source: 'fixture',
      } });
    }
    for (const name of ['one', 'two', 'unrelated', 'foreign']) {
      const teachers = name === 'foreign' ? ['foreign'] : name === 'unrelated' ? ['outsider'] : ['teacher', 'teacher2'];
      await db.teachingClass.create({ data: {
        id: id(name), name, code: id(`code-${name}`), cloudWorkspaceId: id(name === 'foreign' ? 'space-b' : 'space-a'),
        createdByUserId: id('admin'), expiresAt: new Date('2099-01-01T00:00:00Z'),
        teachers: { create: teachers.map(name => ({ userId: id(name) })) },
      } });
    }
    await db.classEnrollment.createMany({ data: [
      { id: id('enrollment'), classId: id('one'), userId: id('learner'), username: 'same', normalizedUsername: 'same' },
      { id: id('other-enrollment'), classId: id('unrelated'), userId: id('other-learner'), username: 'hidden', normalizedUsername: 'hidden' },
    ] });
  }));

  afterEach(async () => scoped(async () => {
    const operations = await db.identityAccountOperation.findMany({ where: { actorUserId: { startsWith: prefix } }, select: { targetUserId: true } });
    const users = await db.platformUser.findMany({ where: { id: { startsWith: prefix } }, select: { id: true } });
    const userIds = [...users.map(user => user.id), ...operations.map(operation => operation.targetUserId)];
    await db.platformAuditEvent.deleteMany({ where: { actorUserId: { startsWith: prefix } } });
    await db.classIdentityOperation.deleteMany({ where: { userId: { in: userIds } } });
    await db.identityAccountOperation.deleteMany({ where: { actorUserId: { startsWith: prefix } } });
    await db.classEnrollment.deleteMany({ where: { userId: { in: userIds } } });
    await db.classTeacher.deleteMany({ where: { class: { createdByUserId: { startsWith: prefix } } } });
    await db.teachingClass.deleteMany({ where: { createdByUserId: { startsWith: prefix } } });
    await db.userRoleAssignment.deleteMany({ where: { userId: { in: userIds } } });
    await db.workspaceMembership.deleteMany({ where: { userId: { in: userIds } } });
    await db.platformUser.deleteMany({ where: { id: { in: userIds } } });
    await db.cloudWorkspace.deleteMany({ where: { id: { startsWith: prefix } } });
  }));
  afterAll(async () => { await app?.close(); await db?.$disconnect(); process.env = originalEnv; });

  it('requires a bearer token, infers the teacher workspace and rejects a foreign workspace header', async () => {
    await http(app.getHttpServer()).get(classPath()).expect(401);
    await http(app.getHttpServer()).get(classPath()).set('authorization', 'Bearer malformed').expect(401);
    const classes = await endpoint('teacher', 'get', '/admin/teaching/classes').expect(200);
    expect(classes.body.map((item: { id: string }) => item.id)).toEqual([id('one'), id('two')]);
    await endpoint('teacher', 'get', classPath(), id('space-b')).expect(403);
    await endpoint('teacher', 'get', '/admin/teaching/classes?scope=all').expect(403);
    await endpoint('teacher', 'get', '/admin/teaching/learner-operations?scope=all').expect(403);
  });

  it('pages and filters classes within the actual teacher scope and omits member payload on demand', async () => {
    const first = await endpoint('teacher', 'get', '/admin/teaching/classes').query({ page: 1, pageSize: 1 }).expect(200);
    const second = await endpoint('teacher', 'get', '/admin/teaching/classes').query({ page: 2, pageSize: 1 }).expect(200);
    expect(first.body).toMatchObject({ page: 1, pageSize: 1, total: 2 });
    expect(second.body).toMatchObject({ page: 2, pageSize: 1, total: 2 });
    expect(new Set([...first.body.items, ...second.body.items].map((row: { id: string }) => row.id))).toEqual(new Set([id('one'), id('two')]));
    const filtered = await endpoint('teacher', 'get', '/admin/teaching/classes').query({ page: 1, search: id('code-two'), status: 'active' }).expect(200);
    expect(filtered.body).toMatchObject({ total: 1, items: [expect.objectContaining({ id: id('two') })] });
    await endpoint('teacher', 'get', '/admin/teaching/classes').query({ page: 1, teacherId: id('outsider') }).expect(403);
    await endpoint('teacher', 'get', '/admin/teaching/classes').query({ page: 1, pageSize: 101 }).expect(400);
    await endpoint('admin', 'get', '/admin/teaching/classes?page=1&teacherId=a&teacherId=b', id('space-a')).expect(400);
    await endpoint('teacher', 'get', '/admin/teaching/learners?page=1&classId=a&classId=b').expect(400);
    const detail = await endpoint('teacher', 'get', classPath()).query({ includeLearners: '0' }).expect(200);
    expect(detail.body).toMatchObject({ id: id('one'), learnerCount: 1 });
    expect(detail.body.learners).toBeUndefined();
  });

  it('selects real teachers before creation and durably replays a class creation without duplicating it', async () => {
    const candidates = await endpoint('teacher', 'get', '/admin/teaching/classes/teachers/candidates').expect(200);
    expect(candidates.body.items.map((row: { id: string }) => row.id)).toEqual(expect.arrayContaining([id('teacher'), id('teacher2')]));
    expect(candidates.body.items.map((row: { id: string }) => row.id)).not.toContain(id('foreign'));
    await endpoint('admin', 'post', '/admin/teaching/classes', id('space-a')).send({ name: '缺少负责老师', expiresAt: '2099-01-01T00:00:00Z' }).expect(400);
    await endpoint('admin', 'post', '/admin/teaching/classes', id('space-a')).send({ name: '跨空间老师', expiresAt: '2099-01-01T00:00:00Z', teacherIds: [id('foreign')] }).expect(409);
    const input = { name: '新建共管班', expiresAt: '2099-01-01T00:00:00Z', operationId: randomUUID(), teacherIds: [id('teacher2')] };
    const results = await Promise.all([1, 2].map(() => endpoint('teacher', 'post', '/admin/teaching/classes').send(input).expect(201)));
    expect(results[0].body.id).toBe(results[1].body.id);
    expect(results[0].body.teacherIds.sort()).toEqual([id('teacher'), id('teacher2')].sort());
    expect(await db.teachingClass.count({ where: { createdByUserId: id('teacher'), name: input.name } })).toBe(1);
    await endpoint('teacher', 'post', '/admin/teaching/classes').send({ ...input, name: '不同请求' }).expect(409);
    const assigned = await endpoint('admin', 'post', '/admin/teaching/classes', id('space-a')).send({
      name: '管理员指定负责老师', expiresAt: input.expiresAt, operationId: randomUUID(), teacherIds: [id('teacher2')],
    }).expect(201);
    expect(assigned.body.teacherIds).toEqual([id('teacher2')]);
    expect(assigned.body.teacherIds).not.toContain(id('admin'));
    await endpoint('teacher2', 'get', `/admin/teaching/classes/${assigned.body.id}`).expect(200);
    await db.cloudWorkspace.update({ where: { id: id('space-a') }, data: { isReadOnly: true } });
    await endpoint('admin', 'get', '/admin/teaching/classes/teachers/candidates', id('space-a')).expect(200);
    await endpoint('admin', 'post', '/admin/teaching/classes', id('space-a')).send({
      name: '只读空间拒绝创建', expiresAt: input.expiresAt, teacherIds: [id('teacher2')],
    }).expect(403);
  });

  it('creates a Chinese username with its default display name and pages filtered learner receipts', async () => {
    const input = { operationId: randomUUID(), username: '学员Ａ12', expectedVersion: 1 };
    const created = await endpoint('teacher', 'post', `${classPath()}/learners/create`).send(input).expect(201);
    expect(created.body).toMatchObject({ state: 'completed', username: input.username, displayName: input.username });
    const alias = await db.classEnrollment.findFirstOrThrow({ where: { userId: created.body.userId, removedAt: null } });
    expect(alias).toMatchObject({ username: input.username, normalizedUsername: '学员a12' });
    const current = await endpoint('teacher', 'get', classPath()).query({ includeLearners: 0 }).expect(200);
    await endpoint('teacher', 'post', `${classPath()}/learners/create`).send({ operationId: randomUUID(), username: '学员a12', expectedVersion: current.body.lifecycleVersion }).expect(409);
    const sameName = await endpoint('teacher', 'post', `${classPath('two')}/learners/create`).send({ ...input, operationId: randomUUID() }).expect(201);
    expect(sameName.body.userId).not.toBe(created.body.userId);
    const listed = await endpoint('teacher', 'get', '/admin/teaching/learners').query({ page: 1, pageSize: 1, search: '学员', classId: id('one'), status: 'active' }).expect(200);
    expect(listed.body).toMatchObject({ total: 1, pageSize: 1, items: [expect.objectContaining({ id: created.body.userId })] });
    await db.platformUser.update({ where: { id: created.body.userId }, data: { status: 'disabled' } });
    const disabled = await endpoint('teacher', 'get', '/admin/teaching/learners').query({ page: 1, classId: id('one'), status: 'disabled' }).expect(200);
    expect(disabled.body).toMatchObject({ total: 1, items: [expect.objectContaining({ id: created.body.userId, accountState: 'disabled' })] });
    const receipts = await endpoint('teacher', 'get', '/admin/teaching/learner-operations').query({ page: 1, pageSize: 1, userId: sameName.body.userId, classId: id('two') }).expect(200);
    expect(receipts.body).toMatchObject({ total: 1, pageSize: 1, items: [expect.objectContaining({ userId: sameName.body.userId })] });
    const hidden = await endpoint('outsider', 'get', '/admin/teaching/learner-operations').query({ userId: created.body.userId }).expect(200);
    expect(hidden.body.total).toBe(0);
    const historical = await db.classEnrollment.findUniqueOrThrow({ where: { id: id('enrollment') } });
    expect(historical).toMatchObject({ userId: id('learner'), username: 'same', normalizedUsername: 'same' });
    await expect(db.classEnrollment.update({ where: { id: alias.id }, data: { normalizedUsername: 'different' } })).rejects.toThrow();
  });

  it('pages by the current class before newer historical relations and hides a learner after transfer', async () => {
    await db.classEnrollment.create({ data: { classId: id('unrelated'), userId: id('learner'), username: 'old-alias', normalizedUsername: 'old-alias', removedAt: new Date() } });
    const current = await endpoint('teacher', 'get', '/admin/teaching/learners').query({ page: 1, classId: id('one'), search: 'same' }).expect(200);
    expect(current.body).toMatchObject({ total: 1, items: [expect.objectContaining({ id: id('learner'), currentClassId: id('one') })] });
    const source = await endpoint('admin', 'get', classPath(), id('space-a')).expect(200);
    const target = await endpoint('admin', 'get', classPath('unrelated'), id('space-a')).expect(200);
    await endpoint('admin', 'post', `${classPath()}/learners/${id('learner')}/transfer`, id('space-a')).send({
      targetClassId: id('unrelated'), expectedVersion: source.body.lifecycleVersion, targetExpectedVersion: target.body.lifecycleVersion,
    }).expect(201);
    const hidden = await endpoint('teacher', 'get', '/admin/teaching/learners').query({ page: 1 }).expect(200);
    expect(hidden.body.total).toBe(0);
    const visible = await endpoint('outsider', 'get', '/admin/teaching/learners').query({ page: 1, classId: id('unrelated') }).expect(200);
    expect(visible.body.total).toBe(2);
    await endpoint('teacher', 'get', `/admin/teaching/learners/${id('learner')}`).expect(404);
  });

  it('hides unrelated and foreign classes from teacher reads and writes', async () => {
    for (const name of ['unrelated', 'foreign']) {
      await endpoint('teacher', 'get', classPath(name)).expect(404);
      await endpoint('teacher', 'get', `${classPath(name)}/teachers/candidates`).expect(404);
      await endpoint('teacher', 'patch', classPath(name)).send({ name: 'forbidden', expectedVersion: 1 }).expect(404);
      await endpoint('teacher', 'post', `${classPath(name)}/learners/create`).send({
        operationId: randomUUID(), username: 'denied', displayName: '越权开通', expectedVersion: 1,
      }).expect(404);
      await endpoint('teacher', 'post', `${classPath()}/learners/${id('learner')}/transfer`).send({
        targetClassId: id(name), expectedVersion: 1, targetExpectedVersion: 1,
      }).expect(404);
    }
    await endpoint('teacher', 'get', `/admin/teaching/learners/${id('other-learner')}`).expect(404);
    expect(directory.createUser).not.toHaveBeenCalled();
  });

  it('checks update versions and shortening impact through the class controller', async () => {
    const current = await endpoint('teacher2', 'get', classPath()).expect(200);
    await endpoint('teacher2', 'patch', classPath()).send({ name: 'missing-version' }).expect(409);
    const expiresAt = new Date(1).toISOString();
    await endpoint('teacher2', 'patch', classPath()).send({ expiresAt, expectedVersion: current.body.lifecycleVersion }).expect(409);
    const impact = await endpoint('teacher2', 'get', `${classPath()}/expiry-impact`).query({ expiresAt }).expect(200);
    expect(impact.body).toMatchObject({ affectedLearnerCount: 1, openTaskCount: 0, scheduledTaskCount: 0, runningInstanceCount: 0, taskIntegration: 'available' });
    const changed = await endpoint('teacher2', 'patch', classPath()).send({
      name: '到期班', expiresAt, expectedVersion: current.body.lifecycleVersion, impactToken: impact.body.impactToken, confirmImpact: true,
    }).expect(200);
    expect(changed.body).toMatchObject({ name: '到期班', status: 'expired', lifecycleVersion: current.body.lifecycleVersion + 1 });
    await endpoint('teacher', 'patch', classPath()).send({ name: 'stale', expectedVersion: current.body.lifecycleVersion }).expect(409);
    const learners = await endpoint('teacher', 'get', '/admin/teaching/learners?status=expired&search=same').expect(200);
    expect(learners.body.map((item: { id: string }) => item.id)).toEqual([id('learner')]);
    const expiredPage = await endpoint('teacher', 'get', '/admin/teaching/learners').query({ page: 1, status: 'expired', search: 'same' }).expect(200);
    expect(expiredPage.body).toMatchObject({ total: 1, items: [expect.objectContaining({ id: id('learner'), accountState: 'expired' })] });
    for (const paging of [{}, { page: 1 }]) {
      const filtered = await endpoint('teacher', 'get', '/admin/teaching/learners').query({ ...paging, classId: id('one'), status: 'disabled' }).expect(200);
      expect((filtered.body.items ?? filtered.body).map((row: { id: string }) => row.id)).toEqual([id('learner')]);
    }
    const active = await endpoint('teacher', 'get', '/admin/teaching/learners').query({ page: 1, classId: id('one'), status: 'active' }).expect(200);
    expect(active.body).toMatchObject({ total: 0, items: [] });
    await endpoint('learner', 'get', classPath()).expect(401);
    await endpoint('teacher', 'get', classPath()).expect(200);
  });

  it('uses candidate selection, explicit self confirmation and final teacher protection', async () => {
    const candidates = await endpoint('teacher', 'get', `${classPath()}/teachers/candidates`).query({ search: id('outsider') }).expect(200);
    expect(candidates.body.items.map((item: { id: string }) => item.id)).toEqual([id('outsider')]);
    await endpoint('teacher', 'post', `${classPath()}/teachers`).send({ userId: id('foreign') }).expect(409);
    await endpoint('teacher', 'post', `${classPath()}/teachers`).send({ userId: id('outsider') }).expect(201);
    await endpoint('teacher', 'delete', `${classPath()}/teachers/${id('teacher')}`).expect(409);
    await endpoint('teacher', 'delete', `${classPath()}/teachers/${id('teacher')}?confirmSelf=1`).expect(200);
    await endpoint('teacher2', 'delete', `${classPath()}/teachers/${id('outsider')}`).expect(200);
    await endpoint('teacher2', 'delete', `${classPath()}/teachers/${id('teacher2')}?confirmSelf=1`).expect(409);
    await endpoint('teacher', 'get', classPath()).expect(404);
  });

  it('keeps credentials out of receipts and allows repeated no-store reads by the bound teachers', async () => {
    const created = await endpoint('teacher', 'post', `${classPath()}/learners/create`).send({
      operationId: randomUUID(), username: 'new-learner', displayName: '新学员', studentNo: 'student-metadata',
      password: 'M03-HTTP-Test-Password-123!', expectedVersion: 1,
    }).expect(201);
    expect(created.body).toMatchObject({ state: 'completed', credentialAvailable: true });
    const receipt = await endpoint('teacher', 'get', operationPath(created.body.id)).expect('cache-control', 'no-store').expect(200);
    expect(receipt.body).toMatchObject({ userId: created.body.userId, reconciliation: null });
    const list = await endpoint('teacher', 'get', '/admin/teaching/learner-operations?page=1').expect('cache-control', 'no-store').expect(200);
    expect(list.body).toMatchObject({ page: 1, total: 1, items: [expect.objectContaining({ id: created.body.id })] });
    await endpoint('outsider', 'get', operationPath(created.body.id)).expect(404);
    await endpoint('outsider', 'post', `${operationPath(created.body.id)}/credential`).send({}).expect(404);
    const credential = await endpoint('teacher', 'post', `${operationPath(created.body.id)}/credential`).send({})
      .expect('cache-control', 'no-store').expect('pragma', 'no-cache').expect(201);
    expect(credential.body.password).toBe('M03-HTTP-Test-Password-123!');
    for (const name of ['teacher', 'teacher2']) {
      const reread = await endpoint(name, 'post', `${operationPath(created.body.id)}/credential`).send({}).expect('cache-control', 'no-store').expect(201);
      expect(reread.body.password).toBe(credential.body.password);
    }
    expect(JSON.stringify([created.body, receipt.body, list.body])).not.toContain(credential.body.password);
  });

  it('refuses subject reconciliation by ordinary teachers and accepts the original administrator review', async () => {
    let subject = '';
    directory.createUser.mockImplementationOnce(async ({ username, displayName }) => {
      subject = `kc-${randomUUID()}`;
      identities.set(subject, { id: subject, username, displayName, enabled: true });
      throw new IdentityDirectoryTimeout();
    });
    const created = await endpoint('teacher', 'post', `${classPath()}/learners/create`).send({
      operationId: randomUUID(), username: 'uncertain', displayName: '结果待核验', expectedVersion: 1,
    }).expect(201);
    expect(created.body).toMatchObject({ state: 'identity_unconfirmed', allowedActions: { reconcile: false } });
    const input = { subject, expectedUpdatedAt: created.body.updatedAt };
    await endpoint('teacher', 'post', `${operationPath(created.body.id)}/reconcile`).send(input).expect(403);
    await endpoint('teacher2', 'post', `${operationPath(created.body.id)}/reconcile`).send(input).expect(403);
    await endpoint('teacher', 'post', `${operationPath(created.body.id)}/retry`).send({}).expect(409);
    const reviewed = await endpoint('admin', 'post', `${operationPath(created.body.id)}/reconcile`, id('space-a')).send(input).expect(201);
    expect(reviewed.body).toMatchObject({ state: 'completed', credentialAvailable: false });
    expect(directory.createUser).toHaveBeenCalledTimes(1);
  });

  it('preserves the stable learner and closes old enrollment across HTTP transfer and restore', async () => {
    const moved = await endpoint('teacher', 'post', `${classPath()}/learners/${id('learner')}/transfer`).send({
      targetClassId: id('two'), expectedVersion: 1, targetExpectedVersion: 1,
    }).expect(201);
    expect(moved.body).toMatchObject({ userId: id('learner'), targetClassId: id('two') });
    const old = await db.classEnrollment.findUniqueOrThrow({ where: { id: id('enrollment') } });
    expect(old.removedAt).not.toBeNull();
    await endpoint('teacher', 'delete', `${classPath('two')}/learners/${id('learner')}`).expect(200);
    const unassigned = await endpoint('teacher', 'get', '/admin/teaching/learners').query({ page: 1, status: 'unassigned', classId: id('two') }).expect(200);
    expect(unassigned.body).toMatchObject({ total: 1, items: [expect.objectContaining({ id: id('learner'), accountState: 'unassigned' })] });
    const target = await endpoint('teacher', 'get', classPath()).expect(200);
    await endpoint('teacher', 'post', `${classPath()}/learners/${id('learner')}/restore`).send({ expectedVersion: target.body.lifecycleVersion }).expect(201);
    const detail = await endpoint('teacher', 'get', `/admin/teaching/learners/${id('learner')}`).expect(200);
    expect(detail.body).toMatchObject({ id: id('learner'), currentClassId: id('one') });
    expect((await db.classEnrollment.findUniqueOrThrow({ where: { id: id('enrollment') } })).removedAt).toEqual(old.removedAt);
  });
});
