import { Controller, Get, UseGuards, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import http from 'supertest';

import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { CloudWorkspacesController, PlatformSessionController } from '../src/admin/cloud-workspaces.controller';
import { CloudWorkspacesService } from '../src/admin/cloud-workspaces.service';
import { OidcJwtVerifier } from '../src/admin/oidc-jwt-verifier';
import { OidcPrincipalResolver } from '../src/admin/oidc-principal-resolver';
import { runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { AuthorizationController } from '../src/authorization/authorization.controller';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { PrismaService } from '../src/database/prisma.service';
import { IdentityImportController } from '../src/identity/identity-import.controller';
import { IdentityImportService } from '../src/identity/identity-import.service';
import { IdentityDirectoryTimeout, KeycloakAccountProvisioner } from '../src/identity/keycloak-account-provisioner';
import { OperationControlService } from '../src/operations/operation-control.service';
import { TeachingController } from '../src/teaching/teaching.controller';
import { TeachingClassService } from '../src/teaching/teaching-class.service';

const url = process.env.M01_WORKSPACE_TEST_DATABASE_URL ?? process.env.RBAC_TEST_DATABASE_URL;
const isolated = url ? describe : describe.skip;
@Controller('admin/scenarios')
@UseGuards(AdminAuthGuard)
class RangeBoundaryController {
  @Get() get() { return { reached: true }; }
}

isolated('teaching cloud workspace isolation (real PostgreSQL and HTTP)', () => {
  let db: PrismaService;
  let access: PlatformAccessService;
  let classes: TeachingClassService;
  let imports: IdentityImportService;
  let authorization: AuthorizationController;
  let app: INestApplication;
  let prefix: string;
  let spaceA: string;
  let spaceB: string;
  let classA: string;
  let classB: string;
  let pendingClass: string;
  const directory = { findByUsername: jest.fn(), createUser: jest.fn() };
  const originalEnv = { ...process.env };
  const id = (name: string) => `${prefix}-${name}`;
  const actor = (name: string) => ({ id: id(name), username: name, role: name === 'admin' ? 'admin' as const : 'user' as const,
    isPlatformManager: name === 'admin', cloudWorkspaceId: name === 'admin' || name === 'unbound-teacher' ? null : name === 'foreign-learner' ? spaceB : spaceA });
  const authRequest = () => ({ headers: {}, adminUser: actor('admin'), authContext: { source: 'web', oauthClientId: 'fixture' } }) as never;
  const endpoint = (name: string, method: 'get' | 'post' | 'patch' | 'delete', path: string, workspace?: string) => {
    const request = http(app.getHttpServer())[method](path).set('authorization', `Bearer ${id(name)}.fixture.signature`);
    return workspace ? request.set('x-cloud-workspace-id', workspace) : request;
  };
  const csv = (username: string, className = '一班') => Buffer.from(`username,displayName,studentNo,className\n${username},学员,,${className}\n`);
  const grant = async (name: string, roleId: string, scopeType: 'platform' | 'workspace' | 'class', scopeId: string, suffix = roleId) => db.userRoleAssignment.create({
    data: { id: id(`grant-${name}-${suffix}`), userId: id(name), roleId, scopeType, scopeId, status: 'active' },
  });
  const member = async (name: string, cloudWorkspaceId: string) => db.workspaceMembership.create({ data: { id: randomUUID(), userId: id(name), cloudWorkspaceId, source: 'fixture' } });

  beforeAll(async () => {
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.PLATFORM_AUTH_MODE = 'legacy';
    process.env.OIDC_ISSUER = 'http://isolated-identity.invalid/realms/fixture';
    db = new PrismaService({ datasources: { db: { url: url! } } });
    const module = await Test.createTestingModule({ controllers: [TeachingController, IdentityImportController, CloudWorkspacesController,
      PlatformSessionController, AuthorizationController, RangeBoundaryController], providers: [AdminAuthGuard, PlatformAccessService, TeachingClassService,
      IdentityImportService, CloudWorkspacesService, { provide: PrismaService, useValue: db },
      { provide: KeycloakAccountProvisioner, useValue: directory }, { provide: OperationControlService, useValue: {} },
      { provide: OidcJwtVerifier, useValue: { verifyAccessToken: async (token: string) => ({ issuer: 'fixture', subject: token.split('.')[0], authorizedParty: 'web' }) } },
      { provide: OidcPrincipalResolver, useValue: { resolve: async ({ subject }: { subject: string }) => ({ ...actor(subject.slice(prefix.length + 1)), id: subject }) } },
    ] }).compile();
    access = module.get(PlatformAccessService); classes = module.get(TeachingClassService); imports = module.get(IdentityImportService);
    authorization = module.get(AuthorizationController);
    await access.ensurePresetRoles();
    app = module.createNestApplication(); await app.init();
  });

  beforeEach(async () => runInSystemCloudWorkspaceScope(async () => {
    prefix = `m01-${randomUUID().slice(0, 16)}`; spaceA = id('space-a'); spaceB = id('space-b'); classA = id('class-a'); classB = id('class-b'); pendingClass = id('class-pending');
    directory.findByUsername.mockReset().mockResolvedValue(null);
    directory.createUser.mockReset().mockImplementation(async ({ username }: { username: string }) => ({ id: `subject-${username}` }));
    await db.cloudWorkspace.createMany({ data: [spaceA, spaceB].map((space, index) => ({ id: space, provider: 'alibaba_cloud', accountUid: id(`account-${index}`), displayName: `空间${index ? 'B' : 'A'}` })) });
    await db.platformUser.createMany({ data: ['admin', 'teacher', 'collaborator', 'platform-teacher', 'class-teacher', 'learner', 'foreign-learner', 'member-only', 'unbound-teacher'].map(name => ({
      id: id(name), username: name, loginUsername: id(name), cloudWorkspaceId: actor(name).cloudWorkspaceId, passwordHash: '', role: 'user', status: 'active', lifecycleType: name === 'learner' || name === 'foreign-learner' ? 'class_managed' : 'staff',
      oidcIssuer: process.env.OIDC_ISSUER, oidcSubject: `subject-${id(name)}`,
    })) });
    await db.platformRole.create({ data: { id: id('reader-role'), key: id('reader-role'), name: id('reader-role'), description: 'fixture',
      permissions: { create: ['module.teaching.access', 'teaching.class.read'].map(permission => ({ permission })) } } });
    await grant('admin', 'role-platform-admin', 'platform', '');
    await grant('teacher', 'role-teacher', 'workspace', spaceA);
    await grant('teacher', id('reader-role'), 'workspace', spaceB, 'reader');
    await grant('collaborator', 'role-teacher', 'workspace', spaceA);
    await grant('platform-teacher', 'role-teacher', 'platform', '');
    await grant('unbound-teacher', 'role-teacher', 'platform', '');
    await grant('class-teacher', 'role-teacher', 'class', classA);
    await grant('learner', 'role-learner', 'platform', '');
    await grant('foreign-learner', 'role-learner', 'platform', '');
    for (const [name, space] of [['teacher', spaceA], ['teacher', spaceB], ['platform-teacher', spaceA], ['class-teacher', spaceA], ['member-only', spaceA]]) await member(name, space);
    for (const [classId, space] of [[classA, spaceA], [classB, spaceB]]) await db.teachingClass.create({ data: { id: classId, name: '一班', expiresAt: new Date('2099-01-01T00:00:00Z'), cloudWorkspaceId: space, createdByUserId: id('admin'),
      teachers: { create: ['admin', 'teacher', ...(classId === classA ? ['platform-teacher', 'class-teacher'] : [])].map(name => ({ userId: id(name) })) } } });
    await db.teachingClass.create({ data: { id: pendingClass, name: '待确认', createdByUserId: id('admin'), teachers: { create: [{ userId: id('admin') }] } } });
    await db.classEnrollment.createMany({ data: [{ classId: classA, userId: id('learner'), username: id('learner'), normalizedUsername: id('learner') }, { classId: classB, userId: id('foreign-learner'), username: id('foreign-learner'), normalizedUsername: id('foreign-learner') }] });
  }));

  afterEach(async () => runInSystemCloudWorkspaceScope(async () => {
    await db.platformAuditEvent.deleteMany({ where: { actorUserId: { startsWith: prefix } } });
    const importedUserIds = (await db.importRow.findMany({ where: { batch: { actorUserId: { startsWith: prefix } } }, select: { platformUserId: true } })).map(row => row.platformUserId!).filter(Boolean);
    await db.identityProvisioning.deleteMany({ where: { platformUserId: { in: importedUserIds } } });
    await db.importRow.deleteMany({ where: { batch: { actorUserId: { startsWith: prefix } } } });
    await db.importBatch.deleteMany({ where: { actorUserId: { startsWith: prefix } } });
    await db.identityProvisioning.deleteMany({ where: { username: { startsWith: prefix } } });
    await db.classEnrollment.deleteMany({ where: { class: { createdByUserId: { startsWith: prefix } } } });
    await db.classTeacher.deleteMany({ where: { class: { createdByUserId: { startsWith: prefix } } } });
    await db.teachingClass.deleteMany({ where: { createdByUserId: { startsWith: prefix } } });
    const users = await db.platformUser.findMany({ where: { OR: [{ id: { startsWith: prefix } }, { loginUsername: { startsWith: prefix } }, { id: { in: importedUserIds } }] }, select: { id: true } });
    const userIds = users.map(row => row.id);
    await db.userRoleAssignment.deleteMany({ where: { userId: { in: userIds } } });
    await db.workspaceMembership.deleteMany({ where: { userId: { in: userIds } } });
    await db.platformUser.deleteMany({ where: { id: { in: userIds } } });
    await db.platformRole.deleteMany({ where: { name: { startsWith: prefix }, preset: false } });
    await db.cloudWorkspace.deleteMany({ where: { id: { startsWith: prefix } } });
  }));
  afterAll(async () => { await app?.close(); await db?.$disconnect(); process.env = originalEnv; });

  it('defaults administrators to the current workspace and requires explicit admin all-scope', async () => {
    const current = await endpoint('admin', 'get', '/admin/teaching/classes', spaceA).expect(200);
    expect(current.body.map((row: any) => row.id)).toEqual([classA]);
    expect(current.body[0]).toMatchObject({ cloudWorkspaceId: spaceA, cloudWorkspace: { id: spaceA, displayName: '空间A' }, workspaceBindingStatus: 'bound' });
    expect((await endpoint('teacher', 'get', '/admin/teaching/classes').expect(200)).body.map((row: any) => row.id)).toEqual([classA]);
    expect((await classes.list(actor('teacher'))).map(row => row.id)).toEqual([classA]);
    await expect(classes.list({ ...actor('teacher'), cloudWorkspaceId: spaceB } as never, spaceB)).rejects.toThrow('无权访问');
    const all = await endpoint('admin', 'get', '/admin/teaching/classes?scope=all').expect(200);
    expect(all.body.filter((row: any) => row.id.startsWith(prefix))).toHaveLength(3); expect(all.body.find((row: any) => row.id === pendingClass)).toMatchObject({ cloudWorkspaceId: null, cloudWorkspace: null, workspaceBindingStatus: 'pending' });
    await endpoint('teacher', 'get', '/admin/teaching/classes?scope=all', spaceA).expect(403);
    await endpoint('admin', 'get', '/admin/teaching/classes').expect(400);
    const learners = await endpoint('teacher', 'get', '/admin/teaching/learners', spaceA).expect(200);
    expect(learners.body).toHaveLength(1); expect(learners.body[0].classes[0]).toMatchObject({ id: classA, cloudWorkspaceId: spaceA });
    await endpoint('teacher', 'get', `/admin/teaching/classes/${classA}`, spaceB).expect(403);
    await endpoint('teacher', 'patch', `/admin/teaching/classes/${classA}`, spaceB).send({ name: '越界' }).expect(403);
    expect((await db.teachingClass.findUniqueOrThrow({ where: { id: classA } })).name).toBe('一班');
  });

  it('keeps legacy classes pending and permits one audited administrator binding without moving identities', async () => {
    const before = await runInSystemCloudWorkspaceScope(() => db.platformUser.findUniqueOrThrow({ where: { id: id('admin') } }));
    await endpoint('admin', 'get', `/admin/teaching/classes/${pendingClass}`, spaceA).expect(404);
    await endpoint('teacher', 'post', `/admin/teaching/classes/${pendingClass}/workspace`, spaceA).expect(403);
    await endpoint('admin', 'post', `/admin/teaching/classes/${pendingClass}/workspace`, spaceA).send({ cloudWorkspaceId: spaceB }).expect(201);
    expect((await db.teachingClass.findUniqueOrThrow({ where: { id: pendingClass } })).cloudWorkspaceId).toBe(spaceA);
    await endpoint('admin', 'post', `/admin/teaching/classes/${pendingClass}/workspace`, spaceB).expect(409);
    expect(await db.platformAuditEvent.count({ where: { targetId: pendingClass, action: 'teaching_class_workspace_bind' } })).toBe(1);
    await expect(db.teachingClass.update({ where: { id: pendingClass }, data: { cloudWorkspaceId: spaceB } })).rejects.toThrow('immutable');
    const after = await runInSystemCloudWorkspaceScope(() => db.platformUser.findUniqueOrThrow({ where: { id: id('admin') } }));
    expect([after.id, after.oidcIssuer, after.oidcSubject, after.cloudWorkspaceId]).toEqual([before.id, before.oidcIssuer, before.oidcSubject, before.cloudWorkspaceId]);
  });

  it('rejects all cross-workspace requests despite stale B grants and creates only in the fixed account workspace', async () => {
    await endpoint('teacher', 'get', `/admin/teaching/classes/${classB}`, spaceB).expect(403);
    await endpoint('teacher', 'patch', `/admin/teaching/classes/${classB}`, spaceB).send({ name: '无写权' }).expect(403);
    await endpoint('teacher', 'post', '/admin/teaching/classes', spaceB).send({ name: '无写权' }).expect(403);
    const created = await endpoint('teacher', 'post', '/admin/teaching/classes', spaceA).send({ name: '新班', cloudWorkspaceId: spaceB, expiresAt: '2099-01-01T00:00:00Z' }).expect(201);
    expect(created.body.cloudWorkspaceId).toBe(spaceA);
    await endpoint('class-teacher', 'get', `/admin/teaching/classes/${classA}`, spaceA).expect(200);
    await endpoint('class-teacher', 'post', '/admin/teaching/classes', spaceA).send({ name: '不能用单班授权创建', expiresAt: '2099-01-01T00:00:00Z' }).expect(403);
    await endpoint('platform-teacher', 'get', '/admin/teaching/classes', spaceA).expect(200);
    await endpoint('platform-teacher', 'get', '/admin/teaching/classes', spaceB).expect(403);
  });

  it('rechecks member, grant and teacher binding and accepts genuine custom teaching roles', async () => {
    await endpoint('teacher', 'post', `/admin/teaching/classes/${classA}/teachers`, spaceA).send({ userId: id('collaborator') }).expect(409);
    const role = await authorization.createRole(authRequest(), { name: id('custom-teacher'), permissions: ['module.teaching.access', 'teaching.class.manage', 'teaching.class.read'] });
    await authorization.assign(authRequest(), { userId: id('collaborator'), roleKey: `custom-${role.id}`, scopeType: 'workspace', scopeId: spaceA });
    await endpoint('teacher', 'post', `/admin/teaching/classes/${classA}/teachers`, spaceA).send({ userId: id('collaborator') }).expect(201);
    const current = await endpoint('collaborator', 'get', `/admin/teaching/classes/${classA}`, spaceA).expect(200);
    await endpoint('collaborator', 'patch', `/admin/teaching/classes/${classA}`, spaceA).send({ name: '共管', expectedVersion: current.body.lifecycleVersion }).expect(200);
    await db.workspaceMembership.deleteMany({ where: { userId: id('collaborator'), cloudWorkspaceId: spaceA } });
    await endpoint('collaborator', 'get', `/admin/teaching/classes/${classA}`, spaceA).expect(404);
    await endpoint('collaborator', 'get', '/admin/teaching/classes', spaceA).expect(403);
    await endpoint('collaborator', 'post', '/admin/identity/imports/preview', spaceA).send({ contentBase64: csv(id('new')).toString('base64') }).expect(403);
    await authorization.revoke(authRequest(), id('grant-teacher-role-teacher'));
    await endpoint('teacher', 'get', `/admin/teaching/classes/${classA}`, spaceA).expect(404);
    await endpoint('teacher', 'get', '/admin/teaching/learners', spaceA).expect(403);
  });

  it('returns teaching metadata without cloud configuration or range capability, and leaves workspace-free personal login available', async () => {
    await endpoint('teacher', 'get', '/admin/cloud-workspaces').expect(403);
    const current = await endpoint('teacher', 'get', '/admin/cloud-workspaces/current').expect(200);
    expect(current.body.id).toBe(spaceA);
    expect(current.body).toMatchObject({ contexts: [], accountUid: null, activeCloudAccountContextId: null,
      capabilities: { provisioning: false, rangeProvisioning: false, imageImport: false, billingSync: false } });
    await endpoint('teacher', 'post', `/admin/cloud-workspaces/${spaceB}/switch`).expect(403);
    await endpoint('teacher', 'post', `/admin/cloud-workspaces/${spaceA}/switch`).expect(403);
    await endpoint('teacher', 'get', '/admin/cloud-workspaces/current', spaceB).expect(403);
    await endpoint('teacher', 'get', '/admin/scenarios', spaceA).expect(403);
    await endpoint('member-only', 'get', '/admin/cloud-workspaces').expect(403);
    const learner = await endpoint('learner', 'get', '/admin/session').expect(200);
    expect(learner.body).toMatchObject({ workspaceOptional: true, modules: [] });
    await endpoint('learner', 'get', '/admin/cloud-workspaces').expect(403);
    const empty = await endpoint('unbound-teacher', 'get', '/admin/cloud-workspaces/current').expect(200);
    expect(empty.body).toBeNull();
    expect(empty.text).toBe('null');
    await endpoint('unbound-teacher', 'get', '/admin/cloud-workspaces/current', spaceA).expect(403);
  });

  it('keeps learner lookup and enrollment inside authorized scope without username takeover', async () => {
    await endpoint('teacher', 'get', `/admin/teaching/learners/lookup?username=${id('foreign-learner')}`, spaceA).expect(404);
    await endpoint('teacher', 'post', `/admin/teaching/classes/${classA}/learners`, spaceA).send({ userId: id('foreign-learner') }).expect(404);
    expect(await db.classEnrollment.count({ where: { classId: classA, userId: id('foreign-learner') } })).toBe(0);
    const preview = await imports.preview(actor('teacher'), 'learners.csv', csv(id('foreign-learner')), spaceA);
    expect(preview.rows[0]).toMatchObject({ action: 'create', platformUserId: null, revealRoles: null });
    directory.findByUsername.mockResolvedValue({ id: 'unclaimed-directory-subject', enabled: true });
    const result = await imports.confirm(actor('teacher'), 'learners.csv', csv(id('unclaimed')), spaceA);
    expect(result.rows[0]).toMatchObject({ status: 'failed', errorCode: 'identity_conflict' });
    expect(await runInSystemCloudWorkspaceScope(() => db.platformUser.count({ where: { loginUsername: id('unclaimed') } }))).toBe(0);
    expect(directory.createUser).not.toHaveBeenCalled();
  });

  it('freezes import scope, rejects legacy batches, and blocks retry and export after unbinding', async () => {
    const result = await imports.confirm(actor('teacher'), 'learners.csv', csv(id('new-student')), spaceA);
    expect(result.rows[0].status).toBe('completed'); expect(result.credentials).toHaveLength(1);
    expect((await db.importBatch.findUniqueOrThrow({ where: { id: result.batchId } })).cloudWorkspaceId).toBe(spaceA);
    const user = await runInSystemCloudWorkspaceScope(() => db.platformUser.findUniqueOrThrow({ where: { id: result.rows[0].platformUserId! } }));
    expect(user.cloudWorkspaceId).toBe(spaceA); expect(user.oidcSubject).toBe(`subject-${user.loginUsername}`);
    await endpoint('teacher', 'get', `/admin/identity/imports/${result.batchId}/result`, spaceA).expect(200);
    await endpoint('teacher', 'get', `/admin/identity/imports/${result.batchId}/result`, spaceB).expect(403);
    await db.importBatch.create({ data: { id: id('legacy-batch'), actorUserId: id('teacher') } });
    await endpoint('teacher', 'get', `/admin/identity/imports/${id('legacy-batch')}/result`, spaceA).expect(403);
    await endpoint('admin', 'delete', `/admin/teaching/classes/${classA}/teachers/${id('teacher')}`, spaceA).expect(200);
    await endpoint('teacher', 'get', `/admin/identity/imports/${result.batchId}/result`, spaceA).expect(403);
    await endpoint('teacher', 'post', `/admin/identity/imports/${result.batchId}/rows/${result.rows[0].operationKey}/retry`, spaceA).expect(403);
  });

  it('matches the stable preview user and issuer/subject and never reactivates a revoked learner role', async () => {
    directory.findByUsername.mockResolvedValue({ id: 'wrong-subject', enabled: true });
    const failed = await imports.confirm(actor('teacher'), 'learners.csv', csv(id('learner')), spaceA);
    expect(failed.rows[0]).toMatchObject({ platformUserId: id('learner'), status: 'failed', errorCode: 'identity_conflict' });
    expect((await runInSystemCloudWorkspaceScope(() => db.platformUser.findUniqueOrThrow({ where: { id: id('learner') } }))).oidcSubject).toBe(`subject-${id('learner')}`);
    await db.userRoleAssignment.update({ where: { id: id('grant-learner-role-learner') }, data: { status: 'revoked' } });
    directory.findByUsername.mockResolvedValue({ id: `subject-${id('learner')}`, enabled: true });
    await imports.retry(actor('teacher'), failed.batchId, failed.rows[0].operationKey, spaceA);
    expect((await db.userRoleAssignment.findUniqueOrThrow({ where: { id: id('grant-learner-role-learner') } })).status).toBe('revoked');
  });

  it('rechecks teacher authorization in the locked transaction after an external directory call', async () => {
    let entered!: () => void; let resume!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; }); const hold = new Promise<void>(resolve => { resume = resolve; });
    directory.createUser.mockImplementation(async () => { entered(); await hold; return { id: id('created-external-subject') }; });
    const pending = imports.confirm(actor('teacher'), 'learners.csv', csv(id('revoked-during-directory')), spaceA);
    const rejected = expect(pending).rejects.toThrow('教学管理权限');
    await started;
    try { await authorization.revoke(authRequest(), id('grant-teacher-role-teacher')); }
    finally { resume(); }
    await rejected;
    expect(await runInSystemCloudWorkspaceScope(() => db.platformUser.count({ where: { loginUsername: id('revoked-during-directory') } }))).toBe(0);
    expect(await db.classEnrollment.count({ where: { classId: classA } })).toBe(1);
  });

  it('prevents cloud workspace archiving while a teaching class references it and rejects writes to archived spaces', async () => {
    const spaces = new CloudWorkspacesService(db);
    await runInSystemCloudWorkspaceScope(() => db.platformUser.update({ where: { id: id('admin') }, data: { selectedCloudWorkspaceId: spaceA } }));
    await expect(spaces.remove(actor('admin'), spaceB)).rejects.toThrow('教学班级引用');
    await db.cloudWorkspace.update({ where: { id: spaceB }, data: { archivedAt: new Date() } });
    await expect(db.teachingClass.create({ data: { id: id('archived-class'), name: '拒绝', createdByUserId: id('admin'), cloudWorkspaceId: spaceB } })).rejects.toThrow('unavailable');
    await expect(classes.create(actor('admin'), '拒绝', spaceB, '2099-01-01T00:00:00Z')).rejects.toThrow('已归档');
  });

  it('requires an explicit audited account adoption and never changes a bound identity', async () => {
    await expect(authorization.assign(authRequest(), { userId: id('unbound-teacher'), roleKey: 'teacher', scopeType: 'workspace', scopeId: spaceA })).rejects.toThrow('明确纳管');
    await endpoint('teacher', 'post', `/admin/authorization/accounts/${id('unbound-teacher')}/workspace`).send({ cloudWorkspaceId: spaceA }).expect(403);
    const before = await runInSystemCloudWorkspaceScope(() => db.platformUser.findUniqueOrThrow({ where: { id: id('unbound-teacher') } }));
    await endpoint('admin', 'post', `/admin/authorization/accounts/${id('unbound-teacher')}/workspace`).send({ cloudWorkspaceId: spaceA }).expect(201);
    const after = await runInSystemCloudWorkspaceScope(() => db.platformUser.findUniqueOrThrow({ where: { id: id('unbound-teacher') } }));
    expect([after.id, after.loginUsername, after.username, after.oidcIssuer, after.oidcSubject]).toEqual([before.id, before.loginUsername, before.username, before.oidcIssuer, before.oidcSubject]);
    expect(after.cloudWorkspaceId).toBe(spaceA);
    expect(await db.platformAuditEvent.count({ where: { targetId: after.id, action: 'platform_account_workspace_bind' } })).toBe(1);
    await endpoint('admin', 'post', `/admin/authorization/accounts/${after.id}/workspace`).send({ cloudWorkspaceId: spaceB }).expect(409);
    await expect(db.platformUser.update({ where: { id: after.id }, data: { cloudWorkspaceId: spaceB } })).rejects.toThrow('immutable');
  });

  it('keeps pending class relations during explicit account review and rejects binding until teachers and learners are resolved', async () => {
    await db.classTeacher.deleteMany({ where: { classId: pendingClass } });
    await db.classTeacher.create({ data: { classId: pendingClass, userId: id('unbound-teacher') } });
    await endpoint('admin', 'post', `/admin/teaching/classes/${pendingClass}/workspace`, spaceA).expect(409);
    await authorization.bindAccountWorkspace(authRequest(), id('unbound-teacher'), { cloudWorkspaceId: spaceA });
    await db.classEnrollment.create({ data: { classId: pendingClass, userId: id('foreign-learner'), legacyReviewRequired: true } });
    await endpoint('admin', 'post', `/admin/teaching/classes/${pendingClass}/workspace`, spaceA).expect(409);
    await db.classEnrollment.deleteMany({ where: { classId: pendingClass, userId: id('foreign-learner'), legacyReviewRequired: true } });
    await endpoint('admin', 'post', `/admin/teaching/classes/${pendingClass}/workspace`, spaceA).expect(201);
  });

  it('rejects a pending-class binding when its only learner is disabled and fixed to another workspace', async () => {
    await runInSystemCloudWorkspaceScope(() => db.platformUser.update({ where: { id: id('foreign-learner') }, data: { status: 'disabled' } }));
    await db.classEnrollment.deleteMany({ where: { classId: classB, userId: id('foreign-learner') } });
    await db.classEnrollment.create({ data: { classId: pendingClass, userId: id('foreign-learner'), legacyReviewRequired: true } });

    const result = await endpoint('admin', 'post', `/admin/teaching/classes/${pendingClass}/workspace`, spaceA).expect(409);
    expect(result.body.message).toContain('固定云空间');
    expect((await db.teachingClass.findUniqueOrThrow({ where: { id: pendingClass } })).cloudWorkspaceId).toBeNull();
    expect(await db.platformAuditEvent.count({ where: { targetId: pendingClass, action: 'teaching_class_workspace_bind' } })).toBe(0);
    expect((await endpoint('teacher', 'get', '/admin/teaching/learners').expect(200)).body.map((learner: { id: string }) => learner.id))
      .not.toContain(id('foreign-learner'));
  });

  it('reports adoption username collisions and retains existing cross-space owners for administrator review', async () => {
    await runInSystemCloudWorkspaceScope(() => db.platformUser.create({ data: { id: id('name-collision'), username: 'unbound-teacher',
      loginUsername: id('name-collision'), passwordHash: '', cloudWorkspaceId: spaceA } }));
    await expect(authorization.bindAccountWorkspace(authRequest(), id('unbound-teacher'), { cloudWorkspaceId: spaceA })).rejects.toThrow('相同内部用户名');
    expect((await runInSystemCloudWorkspaceScope(() => db.platformUser.findUniqueOrThrow({ where: { id: id('unbound-teacher') } }))).cloudWorkspaceId).toBeNull();
    await db.rangeTemplate.create({ data: { id: id('foreign-owned'), cloudWorkspaceId: spaceB, ownerUserId: id('unbound-teacher'),
      name: '旧素材', slug: id('foreign-owned'), version: '1', modulePathOrRef: 'fixture', variableSchema: {}, outputSchema: {} } });
    try {
      await expect(authorization.bindAccountWorkspace(authRequest(), id('unbound-teacher'), { cloudWorkspaceId: spaceA })).rejects.toThrow('其它空间的素材或资源');
    } finally { await db.rangeTemplate.delete({ where: { id: id('foreign-owned') } }); }
  });

  it('does not use membership to acquire another teacher class or implicitly move an enrolled learner', async () => {
    const hiddenClass = id('hidden-class');
    await db.teachingClass.create({ data: { id: hiddenClass, cloudWorkspaceId: spaceA, name: '其它老师班', createdByUserId: id('admin'),
      teachers: { create: [{ userId: id('admin') }] } } });
    await db.classEnrollment.updateMany({ where: { classId: classA, userId: id('learner'), removedAt: null }, data: { removedAt: new Date() } });
    await db.classEnrollment.create({ data: { classId: hiddenClass, userId: id('learner'), username: id('learner'), normalizedUsername: id('learner') } });
    await member('learner', spaceA);
    await endpoint('teacher', 'get', `/admin/teaching/learners/lookup?username=${id('learner')}`).expect(404);
    await endpoint('teacher', 'post', `/admin/teaching/classes/${classA}/learners`).send({ userId: id('learner') }).expect(404);
    const preview = await imports.preview(actor('teacher'), 'learners.csv', csv(id('learner')));
    expect(preview.rows[0]).toMatchObject({ action: 'create' });
  });

  it('creates distinct internal usernames for learners with identical display names', async () => {
    const result = await imports.confirm(actor('teacher'), 'learners.csv', Buffer.from(`username,displayName,studentNo,className\n${id('same-name-a')},同名,,一班\n${id('same-name-b')},同名,,一班`));
    expect(result.rows.map(row => row.status)).toEqual(['completed', 'completed']);
    const users = await runInSystemCloudWorkspaceScope(() => db.platformUser.findMany({ where: { id: { in: result.rows.map(row => row.platformUserId!) } } }));
    expect(users.map(user => user.displayName)).toEqual(['同名', '同名']);
    expect(new Set(users.map(user => user.username)).size).toBe(2);
    expect(users.every(user => user.cloudWorkspaceId === spaceA)).toBe(true);
  });

  it('does not freeze reused accounts on directory timeout and ignores late pending callbacks after completion', async () => {
    directory.findByUsername.mockRejectedValueOnce(new IdentityDirectoryTimeout('fixture timeout'));
    const reused = await imports.confirm(actor('teacher'), 'learners.csv', csv(id('learner')));
    expect(reused.rows[0]).toMatchObject({ status: 'pending', errorCode: 'identity_unconfirmed' });
    expect(await db.identityProvisioning.count({ where: { platformUserId: id('learner'), NOT: { phase: 'completed' } } })).toBe(0);
    const created = await imports.confirm(actor('teacher'), 'learners.csv', csv(id('late-pending')));
    expect(created.rows[0].status).toBe('completed');
    await (imports as any).pending(created.rows[0], 'identity_unconfirmed');
    expect((await db.importRow.findUniqueOrThrow({ where: { id: created.rows[0].id } })).status).toBe('completed');
    expect((await db.identityProvisioning.findUniqueOrThrow({ where: { operationKey: created.rows[0].operationKey } })).phase).toBe('completed');
  });
});
