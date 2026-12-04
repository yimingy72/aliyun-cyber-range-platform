import { BadRequestException, ConflictException, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import http from 'supertest';
import { PrismaService } from '../src/database/prisma.service';
import { runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { OidcJwtVerifier } from '../src/admin/oidc-jwt-verifier';
import { OidcPrincipalResolver } from '../src/admin/oidc-principal-resolver';
import { AuthorizationController } from '../src/authorization/authorization.controller';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { PlatformAccountsController, TeachingTeachersController } from '../src/identity/platform-accounts.controller';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingController } from '../src/teaching/teaching.controller';
import { PlatformAccountsService } from '../src/identity/platform-accounts.service';
import { encryptIdentityCredential } from '../src/identity/identity-credential';
import { IdentityDirectoryTimeout, KeycloakAccountProvisioner } from '../src/identity/keycloak-account-provisioner';

const databaseUrl = process.env.M02_IDENTITY_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
suite('M02 actual PostgreSQL account intents, HTTP authorization and directory recovery', () => {
  let db: PrismaService, access: PlatformAccessService, accounts: PlatformAccountsService, authorization: AuthorizationController;
  let prefix: string;
  const env = { ...process.env };
  const issuer = 'http://m02-isolated.invalid/realms/test';
  const directoryUsers = new Map<string, { id: string; username: string; displayName: string; enabled: boolean }>();
  const directory = {
    getUser: jest.fn(async (subject: string) => { const found = directoryUsers.get(subject); if (!found) throw new Error('fixture identity missing'); return { ...found }; }),
    learnerIdentity: jest.fn(async (subject: string) => ({ ...directoryUsers.get(subject)!, protectedIdentity: subject.endsWith('protected') })),
    createUser: jest.fn(async (input: { username: string; displayName: string; temporaryPassword: string }) => {
      const id = `subject-${input.username}`;
      directoryUsers.set(id, { id, username: input.username, displayName: input.displayName, enabled: true });
      return { id };
    }),
    updateProfile: jest.fn(async (subject: string, name: string) => { directoryUsers.get(subject)!.displayName = name; }),
    setEnabled: jest.fn(async (subject: string, enabled: boolean) => { directoryUsers.get(subject)!.enabled = enabled; }),
    logout: jest.fn(async () => undefined),
    resetPassword: jest.fn(async () => undefined),
  };
  const id = (value: string) => `${prefix}-${value}`;
  const req = (name = 'admin-a') => ({ headers: {}, adminUser: { id: id(name), username: id(name), role: 'admin', isPlatformManager: true },
    authContext: { source: 'web', oauthClientId: 'test' } }) as AuthenticatedPlatformRequest;
  const role = () => [{ roleKey: 'teacher', scopeType: 'workspace' as const, scopeId: id('space') }];
  const input = (extra: Record<string, unknown> = {}) => ({ operationId: id('create'), username: id('new-teacher'), displayName: '新老师', cloudWorkspaceId: id('space'), roles: role(), ...extra });

  beforeAll(async () => {
    const parsed = new URL(databaseUrl!);
    if (!['localhost', '127.0.0.1', '::1', 'm02-postgres', 'teaching-ci-postgres'].includes(parsed.hostname)) throw new Error('M02 tests require the isolated local PostgreSQL container');
    process.env.PLATFORM_RBAC_MODE = 'enforce'; process.env.OIDC_ISSUER = issuer;
    process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY = 'ab'.repeat(32);
    db = new PrismaService({ datasources: { db: { url: databaseUrl! } } });
    access = new PlatformAccessService(db);
    accounts = new PlatformAccountsService(db, access, directory as unknown as KeycloakAccountProvisioner);
    authorization = new AuthorizationController(access, db);
    await access.ensurePresetRoles();
  });
  beforeEach(async () => {
    prefix = `m02-${randomUUID().slice(0, 16)}`;
    directoryUsers.clear(); jest.clearAllMocks();
    await runInSystemCloudWorkspaceScope(async () => {
      await db.cloudWorkspace.create({ data: { id: id('space'), displayName: '固定空间', provider: 'alibaba_cloud', accountUid: id('account') } });
      for (const name of ['admin-a', 'admin-b', 'teacher']) {
        const subject = id(`subject-${name}`);
        directoryUsers.set(subject, { id: subject, username: id(name), displayName: name, enabled: true });
        await db.platformUser.create({ data: { id: id(name), loginUsername: id(name), username: id(name), displayName: name, passwordHash: '', oidcIssuer: issuer,
          oidcSubject: subject, cloudWorkspaceId: name === 'teacher' ? id('space') : null } });
        await db.userRoleAssignment.create({ data: { id: id(`grant-${name}`), userId: id(name), roleId: name === 'teacher' ? 'role-teacher' : 'role-platform-admin',
          scopeType: name === 'teacher' ? 'workspace' : 'platform', scopeId: name === 'teacher' ? id('space') : '' } });
      }
      await db.workspaceMembership.create({ data: { id: id('member'), userId: id('teacher'), cloudWorkspaceId: id('space'), source: 'fixture' } });
    });
  });
  afterEach(async () => runInSystemCloudWorkspaceScope(async () => {
    const created = await db.identityAccountOperation.findMany({ where: { id: { startsWith: prefix } }, select: { targetUserId: true } });
    const fixtureUsers = await db.platformUser.findMany({ where: { id: { startsWith: prefix } }, select: { id: true } });
    const userIds = [...fixtureUsers.map(user => user.id), ...created.map(op => op.targetUserId)];
    await db.platformAuditEvent.deleteMany({ where: { OR: [{ actorUserId: { startsWith: prefix } }, { targetId: { in: userIds } }] } });
    await db.identityAccountOperation.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.identityProvisioning.deleteMany({ where: { platformUserId: { in: userIds } } });
    await db.classTeacher.deleteMany({ where: { userId: { in: userIds } } });
    await db.classEnrollment.deleteMany({ where: { userId: { in: userIds } } });
    await db.teachingClass.deleteMany({ where: { createdByUserId: { in: userIds } } });
    await db.userRoleAssignment.deleteMany({ where: { userId: { in: userIds } } });
    await db.workspaceMembership.deleteMany({ where: { userId: { in: userIds } } });
    await db.platformUser.deleteMany({ where: { id: { in: userIds } } });
    await db.platformRole.deleteMany({ where: { preset: false, name: { startsWith: prefix } } });
    await db.cloudWorkspace.deleteMany({ where: { id: { startsWith: prefix } } });
  }));

  it('paginates the current workspace and applies learner availability before filtering and counting', async () => {
    const current = id('space'), other = id('other-space');
    await runInSystemCloudWorkspaceScope(async () => {
      await db.cloudWorkspace.create({ data: { id: other, displayName: '另一空间', provider: 'alibaba_cloud', accountUid: id('other-account') } });
      await db.platformUser.update({ where: { id: id('admin-a') }, data: { selectedCloudWorkspaceId: current } });
      await db.platformUser.update({ where: { id: id('admin-b') }, data: { cloudWorkspaceId: other } });
      for (const [name, workspace, lifecycleType] of [
        ['another-staff', other, 'staff'], ['review', null, 'legacy_review'],
        ['valid-learner', current, 'class_managed'], ['expired-learner', current, 'class_managed'],
        ['another-learner', other, 'class_managed'],
      ] as const) {
        await db.platformUser.create({ data: { id: id(name), username: id(name), loginUsername: id(name), passwordHash: '', oidcIssuer: issuer,
          oidcSubject: id(`subject-${name}`), lifecycleType, cloudWorkspaceId: workspace } });
        if (lifecycleType === 'class_managed') {
          const classId = id(`class-${name}`);
          await db.teachingClass.create({ data: { id: classId, name, cloudWorkspaceId: workspace, createdByUserId: id('admin-a'),
            expiresAt: new Date(Date.now() + (name === 'expired-learner' ? -86_400_000 : 86_400_000)) } });
          await db.classEnrollment.create({ data: { classId, userId: id(name), username: name, normalizedUsername: name } });
        }
      }
    });
    const report = { search: prefix, workspaceId: current };
    const people = await accounts.list(req(), { ...report, view: 'platform' });
    expect(people.items.map(row => row.id).sort()).toEqual([id('admin-a'), id('admin-b'), id('review'), id('teacher')].sort());
    await expect(accounts.detail(req(), id('admin-b'))).resolves.toMatchObject({ id: id('admin-b'), cloudWorkspaceId: null, classes: [], availableClasses: [] });
    expect((await accounts.list(req(), { ...report, view: 'platform', roleKey: 'teacher' })).items.map(row => row.id)).toEqual([id('teacher')]);
    const page = await accounts.list(req(), { ...report, view: 'learners', page: '2', pageSize: '1' });
    expect(page).toMatchObject({ total: 2, page: 2, items: [expect.objectContaining({ cloudWorkspaceId: current })] });
    const options = await accounts.learnerClasses(req());
    expect(options.map(row => row.id)).toContain(id('class-valid-learner'));
    expect(options.map(row => row.id)).not.toContain(id('class-another-learner'));
    const filtered = { ...report, view: 'learners', classId: id('class-valid-learner'), pageSize: '1' };
    expect(await accounts.list(req(), filtered)).toMatchObject({ total: 1, items: [{ id: id('valid-learner') }] });
    expect(await accounts.list(req(), { ...filtered, page: '2' })).toMatchObject({ total: 1, items: [] });
    expect(await accounts.list(req(), { ...filtered, status: 'disabled' })).toMatchObject({ total: 0, items: [] });
    expect(await accounts.list(req(), { ...filtered, classId: id('class-another-learner') })).toMatchObject({ total: 0, items: [] });
    const available = await accounts.list(req(), { ...report, view: 'learners', status: 'active' });
    expect(available.items).toMatchObject([{ id: id('valid-learner'), accessIssue: null }]);
    const unavailable = await accounts.list(req(), { ...report, view: 'learners', status: 'disabled' });
    expect(unavailable.items).toMatchObject([{ id: id('expired-learner'), accessIssue: 'class_expired' }]);
    await expect(accounts.list(req(), { ...report, workspaceId: other, view: 'platform' })).rejects.toMatchObject({ status: 409 });
    await expect(accounts.detail(req(), id('another-staff'), { workspaceId: current, view: 'directory' })).rejects.toMatchObject({ status: 404 });
    const mismatchedRequest = { ...req(), headers: { 'x-cloud-workspace-id': current } };
    await expect(accounts.create(mismatchedRequest, input({ cloudWorkspaceId: other }))).rejects.toThrow('账号必须归属当前工作空间');
    expect(directory.createUser).not.toHaveBeenCalled();
    const created = await accounts.create(mismatchedRequest, input());
    await runInSystemCloudWorkspaceScope(() => db.platformUser.update({ where: { id: id('admin-a') }, data: { selectedCloudWorkspaceId: other } }));
    await expect(accounts.detail(req(), created.userId)).rejects.toMatchObject({ status: 404 });
    await expect(accounts.detail(mismatchedRequest, created.userId)).rejects.toMatchObject({ status: 409 });
    await expect(accounts.update(req(), created.userId, { displayName: '跨空间改名', expectedVersion: 1 })).rejects.toMatchObject({ status: 404 });
    await expect(accounts.setStatus(req(), created.userId, { operationId: id('stale-disable'), status: 'disabled' })).rejects.toMatchObject({ status: 404 });
    await expect(accounts.password(req(), created.userId, { operationId: id('stale-password') })).rejects.toMatchObject({ status: 404 });
    await expect(accounts.passwordRecord(req(), created.userId)).rejects.toMatchObject({ status: 404 });
    await expect(accounts.credential(req(), created.id)).rejects.toMatchObject({ status: 404 });
    await expect(accounts.retry(req(), created.id)).rejects.toMatchObject({ status: 404 });
    await expect(accounts.create(mismatchedRequest, input())).rejects.toMatchObject({ status: 409 });
    await expect(accounts.detail(req(), id('admin-b'))).resolves.toMatchObject({ id: id('admin-b') });
    expect(directory.createUser).toHaveBeenCalledTimes(1);
    expect(directory.updateProfile).not.toHaveBeenCalled();
    expect(directory.resetPassword).not.toHaveBeenCalled();
  });
  it('limits grants and revocations for a globally visible administrator to the selected workspace', async () => {
    const current = id('space');
    const other = id('other-space');
    const otherClass = id('other-class');
    const target = id('admin-b');
    await runInSystemCloudWorkspaceScope(async () => {
      await db.cloudWorkspace.create({ data: { id: other, displayName: '另一空间', provider: 'alibaba_cloud', accountUid: id('other-account') } });
      await db.platformUser.update({ where: { id: target }, data: { cloudWorkspaceId: other } });
      await db.platformUser.update({ where: { id: id('admin-a') }, data: { selectedCloudWorkspaceId: other } });
      await db.teachingClass.create({ data: { id: otherClass, name: '另一空间班级', cloudWorkspaceId: other,
        createdByUserId: id('admin-a'), expiresAt: new Date(Date.now() + 86_400_000) } });
    });
    const role = await authorization.createRole(req(), { name: id('teaching-reader'), permissions: ['teaching.class.read'] });
    const workspaceGrant = { userId: target, roleKey: role.key, scopeType: 'workspace' as const, scopeId: other };
    const classGrant = { userId: target, roleKey: role.key, scopeType: 'class' as const, scopeId: otherClass };
    const workspaceAssignment = await authorization.assign(req(), workspaceGrant);
    const classAssignment = await authorization.assign(req(), classGrant);

    await runInSystemCloudWorkspaceScope(() => db.platformUser.update({ where: { id: id('admin-a') }, data: { selectedCloudWorkspaceId: current } }));
    const currentRequest = { ...req(), headers: { 'x-cloud-workspace-id': current } };
    const detail = await accounts.detail(currentRequest, target);
    expect(detail.assignments.map(assignment => assignment.id)).toEqual([id('grant-admin-b')]);
    expect(detail.availableClasses).toEqual([]);
    await expect(authorization.assign(currentRequest, workspaceGrant)).rejects.toMatchObject({ status: 404 });
    await expect(authorization.assign(currentRequest, classGrant)).rejects.toMatchObject({ status: 404 });
    await expect(authorization.revoke(currentRequest, workspaceAssignment.id)).rejects.toMatchObject({ status: 404 });
    await expect(authorization.revoke(currentRequest, classAssignment.id)).rejects.toMatchObject({ status: 404 });
    expect(await db.userRoleAssignment.count({ where: { roleId: role.id, status: 'active' } })).toBe(2);
    expect(await db.platformRole.findUnique({ where: { id: role.id } })).toMatchObject({ revision: 3 });

    const platformAssignment = await authorization.assign(currentRequest, { userId: target, roleKey: role.key, scopeType: 'platform', scopeId: '' });
    await expect(authorization.revoke(currentRequest, platformAssignment.id)).resolves.toEqual({ id: platformAssignment.id, revoked: true });
  });

  afterAll(async () => { await db?.$disconnect(); process.env = env; });

  it('allows an explicitly assigned teaching administrator to manage only ordinary teachers and classes in its fixed space', async () => {
    const scoped = (name: string, workspace = id('space')) => ({ ...req(name), headers: { 'x-cloud-workspace-id': workspace } });
    const created = await accounts.create(req(), input({ operationId: id('teaching-manager-create'), username: id('teaching-manager'),
      roles: [{ roleKey: 'teaching_admin', scopeType: 'workspace', scopeId: id('space') }] }));
    expect(created.status).toBe('completed');
    const manager = { ...scoped('teaching-manager'), adminUser: { ...scoped('teaching-manager').adminUser, id: created.userId, role: 'user' as const, isPlatformManager: false } };
    const teacher = scoped('teacher');
    const workspaceId = await accounts.teacherWorkspace(manager);
    expect(await access.summarize(manager.adminUser.id)).toMatchObject({ roles: [{ id: 'role-teaching-admin', name: '教学管理员' }],
      permissionGrants: [{ scopeType: 'workspace', scopeId: workspaceId,
        permissions: expect.arrayContaining(['teaching.teacher.manage', 'teaching.class.scope_all']) }] });
    await expect(accounts.list(manager)).rejects.toMatchObject({ status: 403 });
    await expect(accounts.teacherWorkspace(teacher)).rejects.toMatchObject({ status: 403 });
    await expect(accounts.teacherWorkspace({ ...manager, headers: { 'x-cloud-workspace-id': id('others') } })).rejects.toMatchObject({ status: 403 });
    expect((await accounts.listTeachers(manager, {})).items.map(row => row.id)).toEqual([id('teacher')]);
    await expect(accounts.password(manager, id('admin-a'), { operationId: id('privileged-reset') }, workspaceId)).rejects.toMatchObject({ status: 404 });
    const normal = input({ operationId: id('scoped-create'), username: id('scoped-teacher'),
      roles: [{ roleKey: 'platform_admin', scopeType: 'platform', scopeId: '' }] });
    const receipt = await accounts.create(manager, normal, workspaceId);
    expect(receipt).toMatchObject({ status: 'completed', credentialAvailable: true });
    expect(await db.userRoleAssignment.findMany({ where: { userId: receipt.userId }, select: { roleId: true, scopeType: true, scopeId: true } }))
      .toEqual([{ roleId: 'role-teacher', scopeType: 'workspace', scopeId: workspaceId }]);
    expect(await accounts.credential(manager, receipt.id, workspaceId)).toMatchObject({ username: normal.username, passwordMeaning: 'platform_last_set' });
    await expect(accounts.operation(teacher, receipt.id, workspaceId)).rejects.toMatchObject({ status: 403 });
    const classes = new TeachingClassService(db, access);
    const expiry = new Date(Date.now() + 86_400_000).toISOString();
    const defined = await classes.create(teacher.adminUser, '未绑定管理员的新班', workspaceId, expiry);
    expect((await classes.page(manager.adminUser, workspaceId, {})).items.map(row => row.id)).toEqual([defined.id]);
    expect((await classes.manageable(manager.adminUser, defined.id, workspaceId)).teacherIds).toEqual([teacher.adminUser.id]);
    await expect(classes.manageable({ id: receipt.userId, role: 'user' }, defined.id, workspaceId)).rejects.toMatchObject({ status: 404 });
    await expect(accounts.setStatus(manager, teacher.adminUser.id, { operationId: id('last-teacher'), status: 'disabled' }, workspaceId)).rejects.toThrow('请先交接班级');
    expect((await accounts.setStatus(manager, receipt.userId, { operationId: id('scope-disable'), status: 'disabled' }, workspaceId)).status).toBe('completed');
    expect((await accounts.setStatus(manager, receipt.userId, { operationId: id('scope-enable'), status: 'active' }, workspaceId)).status).toBe('completed');
    await db.userRoleAssignment.create({ data: { id: id('composite'), userId: receipt.userId, roleId: 'role-range-author', scopeType: 'workspace', scopeId: workspaceId } });
    await expect(accounts.password(manager, receipt.userId, { operationId: id('composite-reset') }, workspaceId)).rejects.toMatchObject({ status: 404 });
    const currentDirectoryIdentity = directory.learnerIdentity.getMockImplementation()!;
    directory.learnerIdentity.mockImplementationOnce(currentDirectoryIdentity).mockImplementationOnce(async subject => {
      await db.userRoleAssignment.updateMany({ where: { userId: manager.adminUser.id, roleId: 'role-teaching-admin' }, data: { status: 'revoked' } });
      return currentDirectoryIdentity(subject);
    });
    const editOperationId = id('revoked-before-directory-write');
    await expect(accounts.update(manager, teacher.adminUser.id, { operationId: editOperationId, expectedVersion: 1, displayName: '不应写入目录' }, workspaceId))
      .rejects.toMatchObject({ status: 403 });
    expect(directory.updateProfile).not.toHaveBeenCalled();
    expect(await accounts.operation(req(), editOperationId)).toMatchObject({ status: 'pending', errorCode: 'authorization_changed' });
    await expect(accounts.listTeachers(manager, {})).rejects.toMatchObject({ status: 403 });
  });

  it('creates once under concurrent retries, serves repeat password reads and rejects changed payload', async () => {
    const payload = input({ password: 'OnlyTheDirectorySetsPolicy!' });
    const results = await Promise.all([accounts.create(req(), payload), accounts.create(req(), payload)]);
    const result = await accounts.operation(req(), payload.operationId);
    expect(result.status).toBe('completed'); expect(directory.createUser).toHaveBeenCalledTimes(1);
    expect(await db.platformUser.count({ where: { loginUsername: payload.username } })).toBe(1);
    expect(JSON.stringify(results)).not.toContain('OnlyTheDirectorySetsPolicy!');
    expect(JSON.stringify(await accounts.detail(req(), result.userId))).not.toMatch(/OnlyTheDirectory|encryptedCredential|requestHash|requestData|passwordHash/);
    expect(JSON.stringify(await accounts.audit(req()))).not.toMatch(/OnlyTheDirectory|encryptedCredential|requestHash/);
    const [saved, repeated] = await Promise.all([accounts.credential(req(), payload.operationId), accounts.credential(req(), payload.operationId)]);
    expect(saved).toMatchObject({ username: payload.username, password: 'OnlyTheDirectorySetsPolicy!', passwordMeaning: 'platform_last_set' });
    expect(repeated).toEqual(saved);
    expect(directory.createUser).toHaveBeenCalledTimes(1);
    await expect(accounts.create(req(), { ...payload, displayName: '变更姓名' })).rejects.toThrow('不同请求');
  });

  it('never adopts the identity returned by a 409 and never retries an uncertain create', async () => {
    directory.createUser.mockRejectedValueOnce(new ConflictException('collision'));
    const conflict = await accounts.create(req(), input());
    expect(conflict.status).toBe('failed'); expect(conflict.errorCode).toBe('identity_conflict');
    expect(await db.platformUser.count({ where: { loginUsername: input().username } })).toBe(0);
    directory.createUser.mockRejectedValueOnce(new IdentityDirectoryTimeout());
    const unknownInput = input({ operationId: id('unknown'), username: id('unknown-user') });
    const unknown = await accounts.create(req(), unknownInput);
    expect(unknown.status).toBe('pending_verification');
    expect(unknown.allowedActions).toEqual(['reconcile']);
    expect(unknown.retryable).toBe(false);
    await expect(accounts.retry(req(), unknown.id)).rejects.toThrow('核验并继续');
    expect(directory.createUser).toHaveBeenCalledTimes(2);
    const subject = id('confirmed-external');
    directoryUsers.set(subject, { id: subject, username: unknownInput.username, displayName: '核验老师', enabled: true });
    const reconciled = await accounts.reconcile(req(), unknown.id, { subject, expectedUpdatedAt: unknown.updatedAt.toISOString() });
    expect(reconciled.status).toBe('completed'); expect(reconciled.credentialAvailable).toBe(false);
    const user = await db.platformUser.findUniqueOrThrow({ where: { id: unknown.userId } });
    expect(reconciled.userId).toBe(unknown.userId);
    await expect(accounts.reconcile(req(), unknown.id, { subject, expectedUpdatedAt: unknown.updatedAt.toISOString() })).rejects.toThrow('操作已结束');
    expect(user.oidcSubject).toBe(subject); expect(directory.createUser).toHaveBeenCalledTimes(2);
  });

  it('keeps an external subject after final permission loss and retries it without recreate', async () => {
    directory.createUser.mockImplementationOnce(async value => {
      const subject = `subject-${value.username}`;
      directoryUsers.set(subject, { id: subject, username: value.username, displayName: value.displayName, enabled: true });
      await db.userRoleAssignment.update({ where: { id: id('grant-admin-a') }, data: { status: 'revoked' } });
      return { id: subject };
    });
    await expect(accounts.create(req(), input())).rejects.toThrow('仅有效');
    const saved = await db.identityAccountOperation.findUniqueOrThrow({ where: { id: id('create') } });
    expect(saved.externalSubject).toBeTruthy(); expect(saved.state).toBe('pending');
    expect(await db.platformUser.count({ where: { id: saved.targetUserId } })).toBe(0);
    expect((await accounts.retry(req('admin-b'), saved.id)).status).toBe('completed');
    expect(directory.createUser).toHaveBeenCalledTimes(1);
    await expect(accounts.credential(req('admin-b'), saved.id)).rejects.toMatchObject({ status: 403, response: { code: 'PASSWORD_READ_FORBIDDEN' } });
  });

  it('detects changed role snapshots, requires a new preview and never broadens ownership', async () => {
    directory.createUser.mockImplementationOnce(async value => {
      const subject = `subject-${value.username}`;
      directoryUsers.set(subject, { id: subject, username: value.username, displayName: value.displayName, enabled: true });
      await db.platformRole.update({ where: { id: 'role-teacher' }, data: { revision: { increment: 1 } } });
      return { id: subject };
    });
    const operation = await accounts.create(req(), input());
    expect(operation.errorCode).toBe('role_changed');
    expect(operation.allowedActions).toEqual(['reconcile']);
    await expect(accounts.retry(req(), operation.id)).rejects.toThrow('核验并继续');
    await expect(accounts.reconcile(req(), operation.id, { expectedUpdatedAt: operation.updatedAt.toISOString() })).rejects.toThrow('当前角色版本');
    await expect(accounts.reconcile(req(), operation.id, { roles: role(), expectedUpdatedAt: operation.updatedAt.toISOString() })).rejects.toThrow('当前角色版本');
    const latest = await accounts.operation(req(), operation.id);
    const revision = (await db.platformRole.findUniqueOrThrow({ where: { id: 'role-teacher' } })).revision;
    expect((await accounts.reconcile(req(), operation.id, { roles: [{ ...role()[0], expectedRevision: revision }], expectedUpdatedAt: latest.updatedAt.toISOString() })).status).toBe('completed');
    const detail = await accounts.detail(req(), operation.userId);
    expect(detail.cloudWorkspaceId).toBe(id('space')); expect(detail.accountLifecycle).toBe('staff');
  });

  it('gates an emergency last teacher immediately, keeps history and reports classes needing takeover', async () => {
    await db.teachingClass.create({ data: { id: id('class'), name: '待接管班', expiresAt: new Date('2099-01-01'), cloudWorkspaceId: id('space'), createdByUserId: id('teacher'), teachers: { create: { userId: id('teacher') } } } });
    directory.logout.mockRejectedValueOnce(new Error('directory offline'));
    const operation = await accounts.setStatus(req(), id('teacher'), { operationId: id('disable'), status: 'disabled' });
    expect(operation.status).toBe('pending'); expect(operation.affectedClasses).toEqual([{ id: id('class'), name: '待接管班' }]);
    const user = await db.platformUser.findUniqueOrThrow({ where: { id: id('teacher') } });
    expect(user.status).toBe('disabled'); expect(user.accessBlockReasons).toContain('manual_disabled');
    expect(await db.classTeacher.count({ where: { classId: id('class') } })).toBe(1);
    expect((await accounts.retry(req(), operation.id)).status).toBe('completed');
    expect(directoryUsers.get(user.oidcSubject!)!.enabled).toBe(false);
  });

  it('serializes last-admin disables and ignores unbound or wrong-issuer admin seats', async () => {
    const outcomes = await Promise.allSettled([
      accounts.setStatus(req('admin-a'), id('admin-b'), { operationId: id('disable-b'), status: 'disabled' }),
      accounts.setStatus(req('admin-b'), id('admin-a'), { operationId: id('disable-a'), status: 'disabled' }),
    ]);
    expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await db.platformUser.count({ where: { id: { in: [id('admin-a'), id('admin-b')] }, status: 'active', accessBlockReasons: { isEmpty: true } } })).toBe(1);
    const active = await db.platformUser.findFirstOrThrow({ where: { id: { in: [id('admin-a'), id('admin-b')] }, status: 'active' } });
    const other = active.id === id('admin-a') ? 'admin-b' : 'admin-a';
    const grant = id(`grant-${active.id === id('admin-a') ? 'admin-a' : 'admin-b'}`);
    await db.platformUser.update({ where: { id: id(other) }, data: { status: 'active', accessBlockReasons: [], oidcIssuer: 'http://wrong.invalid' } }).catch(() => undefined);
    // Stable identities cannot be rewritten; use a separate unmapped seat instead.
    await db.platformUser.create({ data: { id: id('unmapped'), username: id('unmapped'), loginUsername: id('unmapped'), passwordHash: '' } });
    await db.userRoleAssignment.create({ data: { id: id('unmapped-grant'), userId: id('unmapped'), roleId: 'role-platform-admin', scopeType: 'platform' } });
    await expect(authorization.revoke(req(active.id === id('admin-a') ? 'admin-a' : 'admin-b'), grant)).rejects.toThrow('至少一位');
    await db.userRoleAssignment.delete({ where: { id: id('unmapped-grant') } }); await db.platformUser.delete({ where: { id: id('unmapped') } });
  });

  it('compensates a late enable with the newer disable and never runs them externally in parallel', async () => {
    await accounts.setStatus(req(), id('teacher'), { operationId: id('initial-disable'), status: 'disabled' });
    let started!: () => void, resume!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; }); const paused = new Promise<void>(resolve => { resume = resolve; });
    directory.setEnabled.mockImplementationOnce(async (subject, enabled) => { expect(enabled).toBe(true); started(); await paused; directoryUsers.get(subject)!.enabled = enabled; });
    const enabling = accounts.setStatus(req(), id('teacher'), { operationId: id('enable'), status: 'active' });
    await entered;
    const disable = await accounts.setStatus(req('admin-b'), id('teacher'), { operationId: id('new-disable'), status: 'disabled' });
    expect(disable.status).toBe('queued');
    resume(); await enabling;
    const user = await db.platformUser.findUniqueOrThrow({ where: { id: id('teacher') } });
    expect(user.status).toBe('disabled'); expect(directoryUsers.get(user.oidcSubject!)!.enabled).toBe(false);
    expect((await accounts.operation(req(), id('enable'))).status).toBe('superseded');
    expect((await accounts.operation(req(), id('new-disable'))).status).toBe('completed');
  });

  it('only explicitly restores external disable and never clears unrelated lifecycle blocks', async () => {
    directoryUsers.get(id('subject-teacher'))!.enabled = false;
    const operation = await accounts.setStatus(req(), id('teacher'), { operationId: id('enable-external'), status: 'active' });
    expect(operation.errorCode).toBe('external_disabled'); expect(directory.setEnabled).not.toHaveBeenCalled();
    expect(operation.allowedActions).toEqual(['reconcile']); expect(operation.requiresReview).toBe(true);
    await expect(accounts.retry(req(), operation.id)).rejects.toThrow('核验并继续');
    await expect(accounts.reconcile(req(), operation.id, { expectedUpdatedAt: operation.updatedAt.toISOString() })).rejects.toThrow('明确确认');
    const confirmed = await accounts.reconcile(req(), operation.id, { confirmExternalDisabled: true, expectedUpdatedAt: operation.updatedAt.toISOString() });
    expect(confirmed.status).toBe('completed');
    await db.platformUser.update({ where: { id: id('teacher') }, data: { accessBlockReasons: ['class_expired'], status: 'disabled' } });
    await expect(accounts.setStatus(req(), id('teacher'), { operationId: id('bad-enable'), status: 'active', confirmExternalDisabled: true })).rejects.toThrow('其它冻结');
  });

  it('does not deliver a reset until logout succeeds, invalidates older credentials and cleans policy failures', async () => {
    const created = await accounts.create(req(), input());
    directory.logout.mockRejectedValueOnce(new Error('logout offline'));
    const reset = await accounts.password(req(), created.userId, { operationId: id('reset'), password: 'NewDirectoryPolicy!123' });
    expect(reset.status).toBe('pending'); expect(reset.credentialAvailable).toBe(false);
    await expect(accounts.credential(req(), created.id)).rejects.toMatchObject({ response: { code: 'PASSWORD_OPERATION_PENDING' } });
    await expect(accounts.credential(req(), reset.id)).rejects.toMatchObject({ response: { code: 'PASSWORD_OPERATION_PENDING' } });
    expect((await accounts.retry(req(), reset.id)).status).toBe('completed');
    await expect(accounts.credential(req(), created.id)).rejects.toMatchObject({ response: { code: 'PASSWORD_RECORD_UNAVAILABLE' } });
    expect(directory.resetPassword).toHaveBeenCalledTimes(1);
    expect(await accounts.credential(req(), reset.id)).toMatchObject({ password: 'NewDirectoryPolicy!123' });
    directory.resetPassword.mockRejectedValueOnce(new BadRequestException('policy'));
    const denied = await accounts.password(req(), created.userId, { operationId: id('policy-reset'), password: 'weak' });
    expect(denied.status).toBe('failed');
    await expect(accounts.credential(req(), reset.id)).resolves.toMatchObject({ password: 'NewDirectoryPolicy!123' });
    expect((await db.platformUser.findUniqueOrThrow({ where: { id: created.userId } })).accessBlockReasons).not.toContain('password_reset_pending');
    expect((await accounts.password(req(), created.userId, { operationId: id('after-policy'), password: 'Next!123' })).status).toBe('completed');
  });

  it('keeps the saved value after execution material expires, refuses self administration and needs no key to disable', async () => {
    await expect(accounts.password(req(), id('admin-a'), { operationId: id('self-password') })).rejects.toThrow('个人账号');
    await expect(accounts.setStatus(req(), id('admin-a'), { operationId: id('self-disable'), status: 'disabled' })).rejects.toThrow('另一位');
    expect(await db.identityAccountOperation.count({ where: { id: { in: [id('self-password'), id('self-disable')] } } })).toBe(0);
    const created = await accounts.create(req(), input({ password: 'SavedEmployeePassword!123' }));
    await db.identityAccountOperation.update({ where: { id: created.id }, data: { credentialExpiresAt: new Date(0) } });
    await accounts.cleanupExpiredCredentials();
    expect((await db.identityAccountOperation.findUniqueOrThrow({ where: { id: created.id } })).encryptedCredential).toBeNull();
    await expect(accounts.credential(req(), created.id)).resolves.toMatchObject({ password: 'SavedEmployeePassword!123' });
    delete process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY;
    try {
      await expect(accounts.create(req(), input({ operationId: id('no-key'), username: id('no-key-user') }))).rejects.toThrow('未配置');
      expect((await accounts.setStatus(req(), id('teacher'), { operationId: id('no-key-disable'), status: 'disabled' })).status).toBe('completed');
    } finally { process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY = 'ab'.repeat(32); }
  });

  it.each(['policy_failure', 'superseded'])('clears only its password gate after a newer disable: %s', async outcome => {
    let entered!: () => void, resume!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const paused = new Promise<void>(resolve => { resume = resolve; });
    directory.resetPassword.mockImplementationOnce(async () => {
      entered(); await paused;
      if (outcome === 'policy_failure') throw new BadRequestException('directory policy');
    });
    const resetting = accounts.password(req(), id('teacher'), { operationId: id('slow-reset'), password: 'directory-accepted' });
    await started;
    const disable = await accounts.setStatus(req('admin-b'), id('teacher'), { operationId: id('new-disable'), status: 'disabled' });
    expect(disable.status).toBe('queued');
    await db.platformUser.update({ where: { id: id('teacher') }, data: { accessBlockReasons: { push: ['class_expired', 'identity_review_required'] } } });
    resume(); await resetting;
    const account = await db.platformUser.findUniqueOrThrow({ where: { id: id('teacher') } });
    expect(account.accessBlockReasons).toEqual(expect.arrayContaining(['manual_disabled', 'class_expired', 'identity_review_required']));
    expect(account.accessBlockReasons).not.toContain('password_reset_pending');
    expect(account.identityActiveOperationId).toBeNull(); expect(account.status).toBe('disabled');
    expect((await accounts.operation(req(), id('new-disable'))).status).toBe('completed');
    expect((await accounts.operation(req(), id('slow-reset'))).status).toBe(outcome === 'policy_failure' ? 'failed' : 'superseded');
    await expect(accounts.credential(req(), id('slow-reset'))).rejects.toMatchObject({ response: { code: 'PASSWORD_RECORD_UNAVAILABLE' } });
  });

  it('authenticates legacy ciphertext with its original deadline and migrates only the still readable value', async () => {
    const password = 'LegacyStaffPassword!123';
    const expiresAt = new Date(Date.now() + 60_000);
    const legacyCreate = async (name: string, deadline: Date) => {
      const created = await accounts.create(req(), input({ operationId: id(name), username: id(`${name}-user`), password }));
      const operation = await db.identityAccountOperation.findUniqueOrThrow({ where: { id: created.id } });
      const encryptedCredential = encryptIdentityCredential(JSON.stringify({ operationId: operation.id, userId: created.userId,
        purpose: 'create', version: operation.credentialVersion, expiresAt: deadline.toISOString() }), password);
      return db.identityAccountOperation.update({ where: { id: operation.id }, data: {
        encryptedCredential, credentialExpiresAt: deadline, savedEncryptedCredential: null, passwordSetAt: null,
      } });
    };
    const legacy = await legacyCreate('legacy-receipt', expiresAt);
    await db.identityAccountOperation.update({ where: { id: legacy.id }, data: { credentialExpiresAt: new Date(expiresAt.getTime() + 1_000) } });
    await expect(accounts.credential(req(), legacy.id)).rejects.toMatchObject({ response: { code: 'PASSWORD_RECORD_UNREADABLE' } });
    await db.identityAccountOperation.update({ where: { id: legacy.id }, data: { credentialExpiresAt: expiresAt } });
    const expired = await legacyCreate('expired-receipt', new Date(0));
    await accounts.cleanupExpiredCredentials();
    const converted = await db.identityAccountOperation.findUniqueOrThrow({ where: { id: legacy.id } });
    expect(converted.encryptedCredential).toBeNull();
    expect(converted.savedEncryptedCredential).toBeTruthy();
    expect(await db.identityAccountOperation.findUniqueOrThrow({ where: { id: expired.id } })).toMatchObject({ encryptedCredential: null, savedEncryptedCredential: null });
    await expect(accounts.credential(req(), legacy.id)).resolves.toMatchObject({ password, passwordSetAt: null });
    await expect(accounts.credential(req(), expired.id)).rejects.toMatchObject({ response: { code: 'PASSWORD_RECORD_UNAVAILABLE' } });
  });

  it('rejects an old reconciliation version and concurrent reconcile cannot replace the stable target', async () => {
    directory.createUser.mockRejectedValueOnce(new IdentityDirectoryTimeout());
    const payload = input(); const unknown = await accounts.create(req(), payload);
    const subject = id('verified-subject');
    directoryUsers.set(subject, { id: subject, username: payload.username, displayName: '核验老师', enabled: true });
    await db.identityAccountOperation.update({ where: { id: unknown.id }, data: { updatedAt: new Date(unknown.updatedAt.getTime() + 1_000) } });
    await expect(accounts.reconcile(req(), unknown.id, { subject, expectedUpdatedAt: unknown.updatedAt.toISOString() })).rejects.toThrow('当前版本');
    const current = await accounts.operation(req(), unknown.id);
    const results = await Promise.allSettled([1, 2].map(() => accounts.reconcile(req(), current.id, { subject, expectedUpdatedAt: current.updatedAt.toISOString() })));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect((await accounts.operation(req(), current.id)).userId).toBe(unknown.userId);
    expect(await db.platformUser.count({ where: { oidcIssuer: issuer, oidcSubject: subject } })).toBe(1);
    expect(directory.createUser).toHaveBeenCalledTimes(1);
    await db.identityAccountOperation.update({ where: { id: current.id }, data: { state: 'running', leaseExpiresAt: new Date(Date.now() + 60_000) } });
    expect((await accounts.operation(req(), current.id)).allowedActions).toEqual([]);
    await db.identityAccountOperation.update({ where: { id: current.id }, data: { leaseExpiresAt: new Date(0) } });
    expect((await accounts.operation(req(), current.id)).allowedActions).toEqual(['retry']);
  });

  it('does not count wrong-issuer, missing-subject or unfinished identities as the last administrator', async () => {
    await db.userRoleAssignment.update({ where: { id: id('grant-admin-b') }, data: { status: 'revoked' } });
    for (const [name, oidcIssuer, oidcSubject] of [['no-subject', issuer, null], ['wrong-issuer', 'http://other.invalid', id('other-subject')], ['unfinished', issuer, id('unfinished-subject')]] as const) {
      await db.platformUser.create({ data: { id: id(name), username: id(name), loginUsername: id(name), passwordHash: '', oidcIssuer, oidcSubject } });
      await db.userRoleAssignment.create({ data: { id: id(`grant-${name}`), userId: id(name), roleId: 'role-platform-admin', scopeType: 'platform' } });
    }
    await db.identityProvisioning.create({ data: { id: id('pending-admin'), operationKey: id('pending-admin'), username: id('unfinished'), platformUserId: id('unfinished'), phase: 'identity_unconfirmed' } });
    await expect(authorization.revoke(req(), id('grant-admin-a'))).rejects.toThrow('至少一位');
    await expect(accounts.list(req('no-subject'))).rejects.toThrow('仅有效');
    await expect(authorization.roles(req('unfinished'))).rejects.toThrow('无权授予角色');
  });

  it('refuses teacher candidates without a current login, with pending provisioning or lifecycle blocks over HTTP', async () => {
    const classes = new TeachingClassService(db, access);
    await db.teachingClass.create({ data: { id: id('class'), name: '身份核验班', cloudWorkspaceId: id('space'), expiresAt: new Date('2099-01-01'), createdByUserId: id('admin-a'), teachers: { create: { userId: id('teacher') } } } });
    const candidates = [['no-subject', issuer, null], ['wrong-issuer', 'http://other.invalid', id('other-subject')], ['unfinished', issuer, id('unfinished-subject')], ['blocked', issuer, id('blocked-subject')]];
    for (const [name, oidcIssuer, oidcSubject] of candidates) {
      await db.platformUser.create({ data: { id: id(name!), username: id(name!), loginUsername: id(name!), passwordHash: '', cloudWorkspaceId: id('space'), oidcIssuer, oidcSubject,
        accessBlockReasons: name === 'blocked' ? ['identity_review_required'] : [] } });
      await db.userRoleAssignment.create({ data: { id: id(`grant-${name}`), userId: id(name!), roleId: 'role-teacher', scopeType: 'workspace', scopeId: id('space') } });
      await db.workspaceMembership.create({ data: { id: id(`member-${name}`), userId: id(name!), cloudWorkspaceId: id('space'), source: 'fixture' } });
    }
    await db.identityProvisioning.create({ data: { id: id('pending-teacher'), operationKey: id('pending-teacher'), username: id('unfinished'), platformUserId: id('unfinished'), phase: 'authorization_pending' } });
    const testing = await Test.createTestingModule({ controllers: [TeachingController], providers: [PlatformAccessService, AdminAuthGuard,
      { provide: PrismaService, useValue: db }, { provide: TeachingClassService, useValue: classes },
      { provide: OidcJwtVerifier, useValue: { verifyAccessToken: async () => ({ subject: id('admin-a'), issuer, authorizedParty: 'cyber-range' }) } },
      { provide: OidcPrincipalResolver, useValue: { resolve: async () => ({ id: id('admin-a'), username: id('admin-a'), role: 'admin', isPlatformManager: true }) } },
    ] }).compile();
    const app = testing.createNestApplication(); await app.init();
    try {
      for (const [name] of candidates) await http(app.getHttpServer()).post(`/admin/teaching/classes/${id('class')}/teachers`)
        .set('authorization', 'Bearer fixture.payload.signature').set('x-cloud-workspace-id', id('space')).send({ userId: id(name!) }).expect(409);
      expect(await db.classTeacher.count({ where: { classId: id('class') } })).toBe(1);
    } finally { await app.close(); }
  });

  it('versions the complete role impact including assignment/revoke changes and rejects incompatible roles', async () => {
    await expect(authorization.createRole(req(), { name: id('bad-role'), permissions: ['range.template.read', 'teaching.class.read'] })).rejects.toThrow('共同适用范围');
    const role = await authorization.createRole(req(), { name: id('observer'), permissions: ['module.range.access', 'range.template.read'] });
    const preview = await authorization.impact(req(), role.id, { page: '1', pageSize: '20' });
    expect(preview).toMatchObject({ revision: 1, total: 0 });
    const assignment = await authorization.assign(req(), { userId: id('teacher'), roleKey: role.key, scopeType: 'workspace', scopeId: id('space') });
    await expect(authorization.updateRole(req(), role.id, { name: id('observer'), permissions: ['range.template.read'], expectedVersion: 1 })).rejects.toThrow('已变化');
    const current = await authorization.impact(req(), role.id, { page: '1' });
    expect(current).toMatchObject({ revision: 2, total: 1 });
    expect(await authorization.updateRole(req(), role.id, { name: id('observer'), permissions: ['range.template.read'], expectedVersion: 2 })).toMatchObject({ revision: 3 });
    await authorization.revoke(req(), assignment.id);
    expect(await authorization.impact(req(), role.id, { page: '1' })).toMatchObject({ revision: 4, total: 0 });
  });

  it('does not resurrect a deleted role when an in-flight account provision resumes', async () => {
    const role = await authorization.createRole(req(), { name: id('deleted-role'), permissions: ['teaching.class.read'] });
    let notifyStarted!: () => void;
    let resumeDirectory!: () => void;
    const started = new Promise<void>(resolve => { notifyStarted = resolve; });
    const waiting = new Promise<void>(resolve => { resumeDirectory = resolve; });
    const createIdentity = directory.createUser.getMockImplementation()!;
    directory.createUser.mockImplementationOnce(async fixture => {
      const identity = await createIdentity(fixture);
      notifyStarted();
      await waiting;
      return identity;
    });
    const payload = input({ roles: [{ roleKey: role.key, scopeType: 'workspace', scopeId: id('space'), expectedRevision: 1 }] });
    const creation = accounts.create(req(), payload);
    await Promise.race([started, creation.then(() => { throw new Error('Expected directory call to remain in progress'); })]);
    try {
      const preview = await authorization.deletionImpact(req(), role.id);
      expect(preview).toMatchObject({ total: 0, blockedReason: expect.stringContaining('账号开通或纳管') });
      await expect(authorization.deleteRole(req(), role.id, '1')).rejects.toThrow('账号开通或纳管');
      await authorization.updateRole(req(), role.id, { name: id('deleted-role'), description: '新版描述', permissions: ['teaching.class.read'], expectedRevision: 1 });
    } finally {
      resumeDirectory();
    }
    const operation = await creation;
    expect(operation).toMatchObject({ status: 'pending', errorCode: 'role_changed' });
    await expect(authorization.deleteRole(req(), role.id, '2')).resolves.toMatchObject({ deleted: true });
    await expect(accounts.create(req(), payload)).resolves.toMatchObject({ status: 'pending', errorCode: 'role_changed' });
    expect(await db.platformRole.findUnique({ where: { id: role.id } })).toBeNull();
    expect(await db.userRoleAssignment.count({ where: { roleId: role.id } })).toBe(0);
    expect(await db.platformUser.count({ where: { loginUsername: payload.username } })).toBe(0);
    expect(directory.createUser).toHaveBeenCalledTimes(1);
  });

  it('serves stable role details and paginates roles while counting each member once across scopes', async () => {
    const role = await authorization.createRole(req(), { name: id('observer'), permissions: ['teaching.class.read'] });
    const other = await authorization.createRole(req(), { name: id('other'), permissions: ['teaching.class.read'] });
    await authorization.assign(req(), { userId: id('teacher'), roleKey: role.key, scopeType: 'workspace', scopeId: id('space') });
    await authorization.assign(req(), { userId: id('teacher'), roleKey: role.key, scopeType: 'platform', scopeId: '' });
    const detail = await authorization.role(req(), role.id);
    expect(detail).toMatchObject({ id: role.id, memberCount: 1, assignmentCount: 2, revision: 3 });
    const catalog = await authorization.roles(req());
    expect(Array.isArray(catalog)).toBe(true);
    expect(catalog).toEqual(expect.arrayContaining([detail]));
    const first = await authorization.roles(req(), { page: '1', pageSize: '1', search: prefix, type: 'custom' });
    const second = await authorization.roles(req(), { page: '2', pageSize: '1', search: prefix, type: 'custom' });
    if (Array.isArray(first) || Array.isArray(second)) throw new Error('Expected paginated roles');
    expect(first).toMatchObject({ total: 2, page: 1, pageSize: 1 });
    expect(second).toMatchObject({ total: 2, page: 2, pageSize: 1 });
    expect(new Set([...first.items, ...second.items].map(item => item.id))).toEqual(new Set([role.id, other.id]));
    expect(await authorization.roles(req(), { page: '1', search: prefix, type: 'preset' })).toMatchObject({ items: [], total: 0 });
    const impact = await authorization.impact(req(), role.id, { page: '1', pageSize: '1' });
    expect(impact).toMatchObject({ total: 2, revision: detail.revision });
    await expect(authorization.role(req(), id('missing-role'))).rejects.toThrow('角色不存在');
  });

  it('resolves audit targets by event kind and limits account history to the real account or grant', async () => {
    const teacherId = id('teacher');
    const auditEvent = (event: string, targetType: string, action: string, changes: Record<string, string | Record<string, string>>, targetId = teacherId) => ({
      id: id(event), requestId: id(event), actorUserId: id('admin-a'), source: 'web' as const, action, targetType, targetId, changes,
    });
    await runInSystemCloudWorkspaceScope(async () => {
      await db.platformRole.create({ data: { id: teacherId, key: id('collision-role'), name: id('当前角色名'), description: '隔离夹具' } });
      await db.platformAuditEvent.createMany({ data: [
        auditEvent('profile-event', 'platform_account', 'platform_account_profile', { before: { displayName: '原姓名', password: 'AMBER_SECRET' }, after: { displayName: '事件记录的姓名', encryptedCredential: 'CIPHER_FIXTURE' } }),
        auditEvent('role-event', 'platform_authorization', 'platform_role_update', { after: { name: '事件记录的角色名称' }, requestHash: 'HASH_FIXTURE' }),
        auditEvent('role-fallback', 'platform_authorization', 'platform_role_update', {}),
        auditEvent('role-assigned', 'platform_authorization', 'platform_role_assign', { userId: teacherId, roleKey: 'teacher' }, id('assignment')),
        auditEvent('role-revoked', 'platform_authorization', 'platform_role_revoke', { userId: teacherId, roleKey: id('old-role') }, id('old-assignment')),
        auditEvent('role-other', 'platform_authorization', 'platform_role_assign', { userId: id('admin-b'), roleKey: 'teacher' }),
        auditEvent('bind-legacy', 'platform_authorization', 'platform_account_workspace_bind', { after: { cloudWorkspaceId: id('space') } }),
        auditEvent('bind-current', 'platform_account', 'platform_account_workspace_bind', { after: { cloudWorkspaceId: id('space') } }),
        auditEvent('unrecognized-authorization', 'platform_authorization', 'unknown_action', { userId: teacherId, name: 'UNRELATED_ACCOUNT_NAME' }),
        auditEvent('class-event', 'teaching_class', 'teaching_class_update', { after: { name: '事件记录的班级', password: 'CLASS_SECRET' } }),
        auditEvent('paper-event', 'theory_paper', 'teaching_paper_update', { title: '事件记录的试卷', answer: 'PAPER_SECRET' }),
        auditEvent('question-event', 'theory_question', 'teaching_question_delete', { questionTitle: '事件记录的题名', name: 'UNRELATED_ACCOUNT_NAME', correctAnswer: 'QUESTION_SECRET' }),
        auditEvent('task-event', 'theory_assessment', 'theory_assessment_publish', { className: '无关班级名', userId: teacherId, answer: 'TASK_SECRET' }),
      ] });
    });
    await expect(accounts.audit(req('teacher'))).rejects.toThrow('仅有效的平台管理员');
    const report = await accounts.audit(req(), { actorUserId: id('admin-a') });
    const byEvent = new Map(report.items.map(event => [event.id, event]));
    expect(byEvent.get(id('profile-event'))).toMatchObject({ targetKind: 'platform_account', targetName: '事件记录的姓名', target: { id: teacherId } });
    expect(byEvent.get(id('role-event'))).toMatchObject({ targetKind: 'role', targetName: '事件记录的角色名称', target: null, targetId: teacherId });
    expect(byEvent.get(id('role-fallback'))).toMatchObject({ targetKind: 'role', targetName: id('当前角色名'), target: null });
    expect(byEvent.get(id('role-assigned'))).toMatchObject({ targetKind: 'role_assignment', targetName: '老师 · teacher', target: null });
    expect(byEvent.get(id('role-revoked'))).toMatchObject({ targetKind: 'role_assignment', targetName: `${id('old-role')} · teacher`, target: null, details: { userId: teacherId } });
    expect(byEvent.get(id('bind-legacy'))).toMatchObject({ targetKind: 'platform_account', targetName: 'teacher', target: { id: teacherId } });
    expect(byEvent.get(id('bind-current'))).toMatchObject({ targetKind: 'platform_account', targetName: 'teacher', target: { id: teacherId } });
    expect(byEvent.get(id('unrecognized-authorization'))).toMatchObject({ targetKind: 'platform_authorization', targetName: null, target: null });
    expect(byEvent.get(id('class-event'))).toMatchObject({ targetKind: 'teaching_class', targetName: '事件记录的班级', target: null });
    expect(byEvent.get(id('paper-event'))).toMatchObject({ targetKind: 'theory_paper', targetName: '事件记录的试卷', target: null });
    expect(byEvent.get(id('question-event'))).toMatchObject({ targetKind: 'theory_question', targetName: '事件记录的题名', target: null });
    expect(byEvent.get(id('task-event'))).toMatchObject({ targetKind: 'theory_assessment', targetName: null, target: null });
    const account = await accounts.detail(req(), teacherId);
    expect(account.lastAudit.map(event => event.id).sort()).toEqual(['profile-event', 'role-assigned', 'role-revoked', 'bind-legacy', 'bind-current'].map(id).sort());
    expect(JSON.stringify({ report, history: account.lastAudit })).not.toMatch(/_SECRET|CIPHER_FIXTURE|HASH_FIXTURE|UNRELATED_ACCOUNT_NAME|无关班级名/);
  });

  it('replays concurrent role creation with one role and one audit and rejects changed payloads', async () => {
    const operationId = randomUUID();
    const payload = { operationId, name: id('observer'), description: '只读角色', permissions: ['module.range.access', 'range.template.read'] };
    const results = await Promise.all([
      authorization.createRole(req(), payload),
      authorization.createRole(req(), { ...payload, operationId: operationId.toUpperCase(), name: ` ${payload.name} `, permissions: [...payload.permissions].reverse() }),
      authorization.createRole(req(), payload),
    ]);
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
    expect(await db.platformRole.count({ where: { id: results[0].id } })).toBe(1);
    const audits = await db.platformAuditEvent.findMany({ where: { action: 'platform_role_create', targetId: results[0].id } });
    expect(audits).toHaveLength(1);
    expect(audits[0].changes).toMatchObject({ operationId, name: payload.name, description: payload.description,
      permissions: [...payload.permissions].sort(), requestHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    for (const change of [{ name: id('different') }, { description: '不同说明' }, { permissions: ['range.template.read'] }]) {
      await expect(authorization.createRole(req(), { ...payload, ...change })).rejects.toThrow('不同请求');
    }
    expect(await db.platformAuditEvent.count({ where: { action: 'platform_role_create', targetId: results[0].id } })).toBe(1);
  });

  it('keeps role operation IDs scoped to the administrator and requires the original audit evidence', async () => {
    const payload = { operationId: randomUUID(), name: id('observer'), permissions: ['range.template.read'] };
    const first = await authorization.createRole(req(), payload);
    const second = await authorization.createRole(req('admin-b'), payload);
    expect(second.id).not.toBe(first.id);
    expect(await authorization.createRole(req('admin-b'), payload)).toEqual(second);
    await db.platformAuditEvent.updateMany({ where: { action: 'platform_role_create', targetId: first.id }, data: { actorUserId: id('admin-b') } });
    await expect(authorization.createRole(req(), payload)).rejects.toThrow('缺少可核验记录');
    await db.platformAuditEvent.deleteMany({ where: { action: 'platform_role_create', targetId: second.id } });
    await expect(authorization.createRole(req('admin-b'), payload)).rejects.toThrow('缺少可核验记录');
    expect(await db.platformRole.count({ where: { id: { in: [first.id, second.id] } } })).toBe(2);
  });

  it('preserves legacy role creation without operation IDs', async () => {
    const payload = { name: id('legacy'), permissions: ['range.template.read'] };
    const first = await authorization.createRole(req(), payload);
    const second = await authorization.createRole(req(), payload);
    expect(second.id).not.toBe(first.id);
    expect(first.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await db.platformAuditEvent.count({ where: { action: 'platform_role_create', targetId: { in: [first.id, second.id] } } })).toBe(2);
  });

  it('serializes role grants against the expected role revision', async () => {
    const role = await authorization.createRole(req(), { name: id('versioned'), permissions: ['range.template.read'] });
    await db.workspaceMembership.deleteMany({ where: { userId: id('teacher'), cloudWorkspaceId: id('space') } });
    const grant = { userId: id('teacher'), roleKey: role.key, scopeType: 'workspace' as const, scopeId: id('space'), expectedRevision: role.revision };
    const results = await Promise.allSettled([authorization.assign(req(), grant), authorization.assign(req(), grant)]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const failure = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
    expect(failure.reason).toBeInstanceOf(ConflictException);
    expect(failure.reason.getStatus()).toBe(409);
    expect(await db.userRoleAssignment.count({ where: { roleId: role.id } })).toBe(1);
    expect(await db.workspaceMembership.count({ where: { userId: id('teacher'), cloudWorkspaceId: id('space') } })).toBe(1);
    expect(await db.platformRole.findUnique({ where: { id: role.id } })).toMatchObject({ revision: 2 });
    const assignment = await db.userRoleAssignment.findFirstOrThrow({ where: { roleId: role.id } });
    expect(await db.platformAuditEvent.count({ where: { action: 'platform_role_assign', targetId: assignment.id } })).toBe(1);
  });

  it('rejects teacher HTTP users, roles, audit and credential calls and marks credential responses no-store', async () => {
    const testing = await Test.createTestingModule({ controllers: [PlatformAccountsController, TeachingTeachersController, AuthorizationController], providers: [PlatformAccessService, AdminAuthGuard,
      { provide: PrismaService, useValue: db }, { provide: PlatformAccountsService, useValue: accounts },
      { provide: OidcJwtVerifier, useValue: { verifyAccessToken: async (token: string) => ({ subject: token.split('.')[0], issuer, authorizedParty: 'cyber-range' }) } },
      { provide: OidcPrincipalResolver, useValue: { resolve: async (identity: { subject: string }) => ({ id: identity.subject, username: identity.subject,
        role: 'user', isPlatformManager: identity.subject === id('admin-a'),
        cloudWorkspaceId: identity.subject === id('teacher') ? id('space') : null }) } },
    ] }).compile();
    const app = testing.createNestApplication(); app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true })); await app.init();
    try {
      const teacherRoute = '/admin/teaching/teachers';
      const scope = id('space');
      const administratorToken = `Bearer ${id('admin-a')}.payload.signature`;
      const teacherToken = `Bearer ${id('teacher')}.payload.signature`;
      await http(app.getHttpServer()).get(teacherRoute).set('authorization', teacherToken).set('x-cloud-workspace-id', scope).expect(403);
      await http(app.getHttpServer()).get(teacherRoute).set('authorization', administratorToken).set('x-cloud-workspace-id', scope).expect('Cache-Control', 'no-store').expect(200);
      await http(app.getHttpServer()).post(teacherRoute).set('authorization', administratorToken).set('x-cloud-workspace-id', scope)
        .send({ operationId: id('forged-role'), username: id('forged'), displayName: '越权请求', cloudWorkspaceId: scope,
          roles: [{ roleKey: 'platform_admin', scopeType: 'platform', scopeId: '' }] }).expect(400);
      const managerOnly = await db.platformRole.create({ data: { id: id('management-only'), key: id('management-only'),
        name: id('management-only'), description: '无模块授权的管理角色',
        permissions: { create: { permission: 'teaching.teacher.manage' } } } });
      await db.userRoleAssignment.updateMany({ where: { userId: id('teacher') }, data: { status: 'revoked' } });
      await db.userRoleAssignment.create({ data: { id: id('grant-management-only'), userId: id('teacher'), roleId: managerOnly.id,
        scopeType: 'workspace', scopeId: scope } });
      const teacherApi = http(app.getHttpServer());
      const emptyOperation = id('management-only-operation');
      const target = `${teacherRoute}/${id('admin-b')}`;
      const operation = `${teacherRoute}/operations/${emptyOperation}`;
      const teacherCalls = [
        () => teacherApi.get(teacherRoute),
        () => teacherApi.post(teacherRoute).send({ operationId: emptyOperation, username: id('no-module'), displayName: '无模块' }),
        () => teacherApi.patch(target).send({ operationId: emptyOperation, displayName: '无模块', expectedVersion: 1 }),
        () => teacherApi.post(`${target}/status`).send({ operationId: emptyOperation, status: 'disabled' }),
        () => teacherApi.post(`${target}/password`).send({ operationId: emptyOperation }),
        () => teacherApi.get(operation),
        () => teacherApi.post(`${operation}/retry`),
        () => teacherApi.post(`${operation}/credential`),
      ];
      for (const call of teacherCalls) await call().set('authorization', teacherToken).set('x-cloud-workspace-id', scope).expect(403);
      expect(directory.createUser).not.toHaveBeenCalled();
      expect(directory.updateProfile).not.toHaveBeenCalled();
      expect(directory.setEnabled).not.toHaveBeenCalled();
      expect(directory.resetPassword).not.toHaveBeenCalled();
      for (const route of ['/admin/identity/accounts', `/admin/identity/accounts/${id('admin-a')}`, '/admin/authorization/roles', '/admin/authorization/roles/role-teacher', '/admin/identity/audit']) {
        await http(app.getHttpServer()).get(route).set('authorization', `Bearer ${id('teacher')}.payload.signature`).expect(403);
      }
      for (const query of ['page=0', 'page=1.5', 'pageSize=101', 'pageSize=abc', 'type=unknown']) {
        await http(app.getHttpServer()).get(`/admin/authorization/roles?${query}`).set('authorization', `Bearer ${id('admin-a')}.payload.signature`).expect(400);
      }
      await http(app.getHttpServer()).get('/admin/authorization/roles/role-teacher/impact?pageSize=101')
        .set('authorization', `Bearer ${id('admin-a')}.payload.signature`).expect(400);
      await http(app.getHttpServer()).post('/admin/authorization/roles').set('authorization', `Bearer ${id('admin-a')}.payload.signature`)
        .send({ operationId: 'invalid-operation-id', name: id('invalid-role'), permissions: ['range.template.read'] }).expect(400);
      const created = await http(app.getHttpServer()).post('/admin/identity/accounts').set('authorization', `Bearer ${id('admin-a')}.payload.signature`).send(input()).expect(201);
      expect(created.body.status).toBe('completed');
      const role = await authorization.createRole(req(), { name: id('http-observer'), permissions: ['range.template.read'] });
      const grant = { userId: created.body.userId, roleKey: role.key, scopeType: 'workspace', scopeId: id('space'), expectedRevision: role.revision };
      await http(app.getHttpServer()).post('/admin/authorization/assignments').set('authorization', `Bearer ${id('admin-a')}.payload.signature`).send(grant).expect(201);
      await db.workspaceMembership.deleteMany({ where: { userId: id('teacher'), cloudWorkspaceId: id('space') } });
      await http(app.getHttpServer()).post('/admin/authorization/assignments').set('authorization', `Bearer ${id('admin-a')}.payload.signature`)
        .send({ ...grant, userId: id('teacher') }).expect(409);
      expect(await db.userRoleAssignment.count({ where: { roleId: role.id, userId: id('teacher') } })).toBe(0);
      expect(await db.workspaceMembership.count({ where: { userId: id('teacher'), cloudWorkspaceId: id('space') } })).toBe(0);
      expect(await db.platformRole.findUnique({ where: { id: role.id } })).toMatchObject({ revision: 2 });
      for (const expectedRevision of [0, -1, 1.5, '2', null]) {
        await http(app.getHttpServer()).post('/admin/authorization/assignments').set('authorization', `Bearer ${id('admin-a')}.payload.signature`)
          .send({ ...grant, expectedRevision }).expect(400);
      }
      await http(app.getHttpServer()).get(`/admin/identity/accounts/${created.body.userId}`).set('authorization', `Bearer ${id('admin-a')}.payload.signature`).expect('cache-control', 'no-store').expect(200);
      await http(app.getHttpServer()).post(`/admin/identity/operations/${created.body.id}/credential`).set('authorization', `Bearer ${id('teacher')}.payload.signature`).expect(403);
      const credential = await http(app.getHttpServer()).post(`/admin/identity/operations/${created.body.id}/credential`).set('authorization', `Bearer ${id('admin-a')}.payload.signature`)
        .expect('cache-control', 'no-store').expect('pragma', 'no-cache').expect(201);
      expect(credential.body.password).toBeTruthy();
    } finally { await app.close(); }
  });
});
