import { type INestApplication, UnauthorizedException, ServiceUnavailableException } from '@nestjs/common';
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
import { IdentityDirectoryValidation, KeycloakAccountProvisioner } from '../src/identity/keycloak-account-provisioner';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingDurableImportsController } from '../src/teaching/teaching-durable-imports.controller';
import { TeachingDurableImportsService } from '../src/teaching/teaching-durable-imports.service';
import { TeachingImportPreviewController } from '../src/teaching/teaching-import-preview.controller';
import { TeachingImportPreviewService } from '../src/teaching/teaching-import-preview.service';
import { TeachingImportsWorkerService } from '../src/teaching/teaching-imports-worker.service';
import { TeachingLearnerAccountsService } from '../src/teaching/teaching-learner-accounts.service';
import { TeachingLearnerLifecycleService } from '../src/teaching/teaching-learner-lifecycle.service';
import { textWorkbook } from '../src/teaching/text-workbook';

const databaseUrl = process.env.R11_TEST_DATABASE_URL;
(databaseUrl ? describe : describe.skip)('R1.1 preview HTTP against isolated PostgreSQL', () => {
  let db: PrismaService;
  let app: INestApplication;
  let prefix: string;
  const env = { ...process.env };
  const issuer = 'http://r11-isolated.invalid/realms/test';
  const id = (name: string) => `${prefix}-${name}`;
  const scoped = <T>(work: () => Promise<T>) => runInSystemCloudWorkspaceScope(work);
  const rejectNames = new Set<string>();
  const identities = new Map<string, { id: string; username: string; enabled: boolean }>();
  const directory = {
    passwordPolicy: jest.fn(async () => ''),
    createUser: jest.fn(async ({ username, displayName }: Parameters<KeycloakAccountProvisioner['createUser']>[0]) => {
      if (rejectNames.has(displayName)) throw new IdentityDirectoryValidation('测试目录明确拒绝');
      const subject = randomUUID();
      const identity = { id: subject, username, enabled: true };
      identities.set(subject, identity);
      return identity;
    }),
    getUser: async (subject: string) => identities.get(subject)
      ?? { id: subject, username: subject.replace(`${prefix}-subject-`, `${prefix}-`), enabled: true },
    learnerIdentity: async (subject: string) => {
      const identity = identities.get(subject);
      if (!identity) throw new Error('Missing fixture identity');
      return identity;
    },
  };
  const upload = (input: { filename: string; contentBase64: string }, actor = 'teacher', className = 'class', workspace = 'space-a') => http(app.getHttpServer())
    .post(`/admin/teaching/classes/${id(className)}/imports/preview`)
    .set('authorization', `Bearer ${actor}.fixture.signature`).set('x-cloud-workspace-id', id(workspace)).send(input);
  const post = (csv = '用户名,初始密码\n新学员,  Aa1!  ', actor = 'teacher', className = 'class', workspace = 'space-a') =>
    upload({ filename: 'students.csv', contentBase64: Buffer.from(csv).toString('base64') }, actor, className, workspace);

  beforeAll(async () => {
    if (!['localhost','127.0.0.1','::1','m02-postgres', 'teaching-ci-postgres'].includes(new URL(databaseUrl!).hostname)) throw new Error('Requires isolated local PostgreSQL');
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.PLATFORM_AUTH_MODE = 'keycloak';
    process.env.OIDC_ISSUER = issuer;
    process.env.OIDC_UNIFIED_CLIENT_ID = 'cyber-range';
    process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY = 'b7'.repeat(32);
    db = new PrismaService({ datasources: { db: { url: databaseUrl! } } });
    const access = new PlatformAccessService(db);
    await access.ensurePresetRoles();
    const classes = new TeachingClassService(db, access);
    const module = await Test.createTestingModule({ controllers: [TeachingImportPreviewController, TeachingDurableImportsController], providers: [
      AdminAuthGuard, OidcPrincipalResolver, TeachingImportPreviewService, TeachingDurableImportsService,
      TeachingImportsWorkerService, TeachingLearnerAccountsService, TeachingLearnerLifecycleService,
      { provide: PrismaService, useValue: db }, { provide: PlatformAccessService, useValue: access },
      { provide: TeachingClassService, useValue: classes }, { provide: KeycloakAccountProvisioner, useValue: directory },
      { provide: OidcJwtVerifier, useValue: { verifyAccessToken: async (token: string) => ({ issuer, subject: id(`subject-${token.split('.')[0]}`), authorizedParty: 'cyber-range' }) } },
      { provide: KeycloakIdentityService, useValue: { confirmActive: async (subject: string) => {
        if (subject.endsWith('subject-inactive')) throw new UnauthorizedException('会话失效');
        return { username: subject };
      } } },
      { provide: ADMIN_REPOSITORY, useValue: { getPlatformUserByOidcIdentity: (oidcIssuer: string, oidcSubject: string) => db.platformUser.findUnique({ where: { oidcIssuer_oidcSubject: { oidcIssuer, oidcSubject } } }) } },
    ] }).compile();
    app = module.createNestApplication(); configureApp(app); await app.init();
  });
  beforeEach(async () => scoped(async () => {
    prefix = `r11-${randomUUID().slice(0,12)}`;
    directory.passwordPolicy.mockReset().mockResolvedValue('');
    directory.createUser.mockClear(); identities.clear(); rejectNames.clear();
    await db.cloudWorkspace.createMany({ data: ['a','b'].map(name => ({ id: id(`space-${name}`), provider: 'alibaba_cloud', accountUid: id(`account-${name}`), displayName: name })) });
    for (const name of ['admin','teacher','outsider','foreign','learner','staff','inactive','otherlearner']) {
      const student = name === 'learner' || name === 'otherlearner';
      const workspaceId = name === 'admin' ? null : id(name === 'foreign' ? 'space-b' : 'space-a');
      await db.platformUser.create({ data: { id: id(name), username: id(name), loginUsername: id(name), passwordHash: '', oidcIssuer: issuer,
        oidcSubject: id(`subject-${name}`), lifecycleType: student ? 'class_managed' : 'staff', cloudWorkspaceId: workspaceId } });
      await db.userRoleAssignment.create({ data: { id: id(`grant-${name}`), userId: id(name), roleId: student ? 'role-learner' : name === 'admin' || name === 'staff' ? 'role-platform-admin' : 'role-teacher',
        scopeType: student || name === 'admin' || name === 'staff' ? 'platform' : 'workspace', scopeId: student || name === 'admin' || name === 'staff' ? '' : workspaceId! } });
      if (workspaceId && !student) await db.workspaceMembership.create({ data: { id: randomUUID(), userId: id(name), cloudWorkspaceId: workspaceId, source: 'fixture' } });
    }
    await db.teachingClass.create({ data: { id: id('class'), code: id('code'), name: '本班', cloudWorkspaceId: id('space-a'), createdByUserId: id('teacher'), expiresAt: new Date('2099-01-01'), teachers: { create: { userId: id('teacher') } } } });
    await db.teachingClass.create({ data: { id: id('other-class'), name: '其他班', cloudWorkspaceId: id('space-a'), createdByUserId: id('outsider'), expiresAt: new Date('2099-01-01'), teachers: { create: { userId: id('outsider') } } } });
    await db.classEnrollment.create({ data: { id: id('enrollment'), classId: id('class'), userId: id('learner'), username: '原学员', normalizedUsername: '原学员' } });
  }));
  afterEach(async () => scoped(async () => {
    const created = await db.identityAccountOperation.findMany({ where: { actorUserId: id('teacher') }, select: { targetUserId: true } });
    const userWhere = { OR: [{ id: { startsWith: prefix } }, { id: { in: created.map(operation => operation.targetUserId) } }] };
    await db.platformAuditEvent.deleteMany({ where: { actorUserId: { startsWith: prefix } } });
    await db.identityProvisioning.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.importRow.deleteMany({ where: { batchId: { startsWith: prefix } } });
    await db.importBatch.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.identityAccountOperation.deleteMany({ where: { actorUserId: { startsWith: prefix } } });
    await db.classEnrollment.deleteMany({ where: { classId: { startsWith: prefix } } });
    await db.classTeacher.deleteMany({ where: { classId: { startsWith: prefix } } });
    await db.teachingClass.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.userRoleAssignment.deleteMany({ where: { user: userWhere } });
    await db.workspaceMembership.deleteMany({ where: { userId: { startsWith: prefix } } });
    await db.platformUser.deleteMany({ where: userWhere });
    await db.platformRolePermission.deleteMany({ where: { roleId: { startsWith: prefix } } });
    await db.platformRole.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.cloudWorkspace.deleteMany({ where: { id: { startsWith: prefix } } });
  }));
  afterAll(async () => { await app?.close(); await db?.$disconnect(); process.env = env; });

  it('returns exact safe rows without persistence, with normalized duplicates and custom password validation', async () => {
    directory.passwordPolicy.mockResolvedValue('length(8) and digits(1)');
    const before = await scoped(() => db.identityAccountOperation.count());
    const result = await post('用户名,初始密码\n001,  Aa1!  \n中文学员,\nSAME,\nＳＡＭＥ,\n坏 空格,\nweak,x');
    expect(result.status).toBe(200);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.body).toMatchObject({ templateVersion: 1, class: { id: id('class'), name: '本班', code: id('code') }, summary: { total: 6, create: 2, conflict: 4, skip: 0 } });
    expect(result.body.rows[0]).toEqual({ lineNumber: 2, username: '001', passwordSource: 'custom', action: 'create', outcome: 'create', issues: [] });
    expect(result.body.rows[2].issues[0].code).toBe('DUPLICATE_USERNAME');
    expect(result.body.rows[3].issues[0].code).toBe('DUPLICATE_USERNAME');
    expect(result.body.rows[4].issues[0].code).toBe('USERNAME_INVALID');
    expect(result.body.rows[5].issues[0].code).toBe('PASSWORD_POLICY');
    expect(JSON.stringify(result.body)).not.toMatch(/Aa1!|encryptedCredential|subject|requestData|technicalUsername/);
    expect(await scoped(() => db.identityAccountOperation.count())).toBe(before);
  });
  it('detects same-class disabled/high-privilege aliases and pending operations without taking over, allows other-class same-name', async () => {
    await scoped(async () => {
      await db.platformUser.update({ where: { id: id('learner') }, data: { status: 'disabled' } });
      await db.classEnrollment.create({ data: { id: id('staff-enrollment'), classId: id('class'), userId: id('staff'), username: '工作人员', normalizedUsername: '工作人员', legacyReviewRequired: true } });
      await db.classEnrollment.create({ data: { id: id('foreign-enrollment'), classId: id('other-class'), userId: id('otherlearner'), username: '外班同名', normalizedUsername: '外班同名' } });
      await db.identityAccountOperation.create({ data: { id: id('pending'), actorUserId: id('teacher'), targetUserId: id('uncreated'), type: 'learner_create', requestHash: 'synthetic', requestData: { classId: id('class'), normalizedUsername: '待核验' }, issuer, state: 'identity_unconfirmed' } });
    });
    directory.passwordPolicy.mockResolvedValue('length(8)');
    const result = await post('用户名,初始密码\n原学员,x\n工作人员,\n待核验,\n外班同名,');
    expect(result.status).toBe(200);
    expect(result.body.summary).toEqual({ total: 4, create: 1, skip: 1, conflict: 2, review: 1, pending: 1, invalid: 0 });
    expect(result.body.rows.map((row: { outcome: string }) => row.outcome)).toEqual(['already_enrolled','review','pending','create']);
    expect(result.body.rows[0]).toMatchObject({ action: 'skip', issues: [{ code: 'ALREADY_ENROLLED' }] });
    expect(result.body.rows[2].issues[0].code).toBe('PENDING_OPERATION');
    expect(JSON.stringify(result.body)).not.toContain(id('foreign'));
  });
  it('keeps legacy aliases as conflicts and permits a closed alias to be created with a new identity', async () => {
    await scoped(async () => {
      await db.classEnrollment.update({ where: { id: id('enrollment') }, data: { removedAt: new Date() } });
      await db.classEnrollment.create({ data: { id: id('legacy-enrollment'), classId: id('class'), userId: id('staff'), username: 'ＳＡＭＥ', normalizedUsername: null, legacyReviewRequired: true } });
    });
    const response = await post('用户名,初始密码\n原学员,\nsame,');
    expect(response.status).toBe(200);
    expect(response.body.rows.map((row: { action: string }) => row.action)).toEqual(['create','conflict']);
    expect(response.body.rows[1].outcome).toBe('review');
    expect(response.body.rows[1].issues[0].code).toBe('EXISTING_USERNAME');
  });

  it('requires create-learner permission independently of class-management permission', async () => {
    await scoped(async () => {
      await db.platformRole.create({ data: { id: id('manage-only-role'), key: id('manage-only'), name: '仅班级管理', description: 'R1.1 isolated permission fixture', permissions: { create: [{ permission: 'teaching.class.manage' }, { permission: 'module.teaching.access' }] } } });
      await db.userRoleAssignment.update({ where: { id: id('grant-teacher') }, data: { roleId: id('manage-only-role') } });
    });
    expect((await post()).status).toBe(403);
    expect(directory.passwordPolicy).not.toHaveBeenCalled();
  });

  it('recognizes old import rows and uncertain provisioning without claiming legacy identities', async () => {
    await scoped(async () => {
      await db.importBatch.create({ data: { id: id('old-batch'), actorUserId: id('teacher'), cloudWorkspaceId: id('space-a'), rows: { create: [
        { id: id('old-row'), operationKey: id('old-op'), lineNumber: 2, username: 'ＳＡＭＥ', displayName: '旧开通', classId: id('class'), action: 'create', status: 'pending' },
        { id: id('uncertain-row'), operationKey: id('uncertain-op'), lineNumber: 3, username: '旧失败待核验', displayName: '旧开通', classId: id('class'), action: 'create', status: 'failed' },
        { id: id('known-failed-row'), operationKey: id('known-failed-op'), lineNumber: 5, username: '已确认未创建', displayName: '旧开通', classId: id('class'), action: 'create', status: 'failed' },
        { id: id('other-row'), operationKey: id('other-op'), lineNumber: 4, username: '其他班旧开通', displayName: '旧开通', classId: id('other-class'), action: 'create', status: 'pending' },
      ] } } });
      await db.identityProvisioning.create({ data: { id: id('uncertain-provision'), operationKey: id('uncertain-op'), username: '旧失败待核验', phase: 'identity_unconfirmed' } });
    });
    const response = await post('用户名,初始密码\nsame,\n旧失败待核验,\n其他班旧开通,\n已确认未创建,');
    expect(response.status).toBe(200);
    expect(response.body.rows.map((row: { action: string }) => row.action)).toEqual(['conflict','conflict','create','create']);
    expect(response.body.rows.map((row: { outcome: string }) => row.outcome)).toEqual(['review','review','create','create']);
    expect(response.body.rows[0].issues[0].code).toBe('PENDING_OPERATION');
    expect(response.body.rows[1].issues[0].code).toBe('PENDING_OPERATION');
  });

  it('keeps independent same-name operations visible beside a verified enrollment', async () => {
    const preview = () => post('用户名,初始密码\n原学员,');
    await scoped(async () => {
      await db.importBatch.create({ data: { id: id('mixed-legacy'), actorUserId: id('teacher'), cloudWorkspaceId: id('space-a'), rows: { create: {
        id: id('linked-row'), operationKey: id('linked-op'), lineNumber: 2, username: '原学员', displayName: '原学员', classId: id('class'), action: 'create',
        status: 'completed', platformUserId: id('learner'), externalSubject: id('subject-learner'),
      } } } });
      await db.identityProvisioning.create({ data: { id: id('linked-provision'), operationKey: id('linked-op'), username: '原学员', phase: 'completed',
        platformUserId: id('learner'), externalSubject: id('subject-learner') } });
    });
    expect((await preview()).body.summary).toMatchObject({ skip: 1, pending: 0, review: 0 });
    await scoped(() => db.importRow.create({ data: { id: id('independent-row'), batchId: id('mixed-legacy'), operationKey: id('independent-op'), lineNumber: 3,
      username: '原学员', displayName: '原学员', classId: id('class'), action: 'create', status: 'failed',
      platformUserId: id('independent-target'), externalSubject: id('independent-subject') } }));
    const legacy = await preview();
    expect(legacy.body.summary).toMatchObject({ create: 0, skip: 0, review: 1 });
    expect(legacy.body.rows[0].outcome).toBe('review');
    await scoped(() => db.identityAccountOperation.create({ data: { id: id('independent-current-op'), actorUserId: id('teacher'), targetUserId: id('new-target'),
      type: 'learner_create', requestHash: 'synthetic', requestData: { classId: id('class'), normalizedUsername: '原学员' },
      issuer, state: 'identity_unconfirmed', stage: 'create_requested' } }));
    const current = await preview();
    expect(current.body.summary).toMatchObject({ create: 0, skip: 0, pending: 1 });
    expect(current.body.rows[0].outcome).toBe('pending');
  });

  it('creates only the missing 30 from the original 40-learner workbook', async () => {
    const names = Array.from({ length: 40 }, (_, index) => `本班学生${String(index + 1).padStart(2, '0')}`);
    const file = { filename: '原始名单.xlsx', contentBase64: textWorkbook([['用户名', '初始密码'], ...names.map(name => [name, ''])], '学员导入').toString('base64') };
    const actor = { id: id('teacher'), username: id('teacher'), role: 'user' as const, cloudWorkspaceId: id('space-a') };
    const members = () => app.get(TeachingClassService).learnerPage(actor, id('space-a'), { classId: id('class'), pageSize: '50', search: '本班学生' });
    const lines = names.map((_, index) => index + 2);
    const adminRequest = (method: 'get' | 'post', path: string) => http(app.getHttpServer())[method](`/admin/teaching/${path}`)
      .set('authorization', 'Bearer teacher.fixture.signature').set('x-cloud-workspace-id', id('space-a'));
    const submit = (name: string, version: number, createLineNumbers: number[], skipLineNumbers: number[]) => adminRequest('post', `classes/${id('class')}/imports`)
      .send({ ...file, operationId: id(name), expectedVersion: version, createLineNumbers, skipLineNumbers });
    const worker = app.get(TeachingImportsWorkerService);
    for (const name of names.slice(10)) rejectNames.add(name);
    const initial = await upload(file);
    expect(initial.status).toBe(200);
    expect((await submit('first-batch', initial.body.class.lifecycleVersion, lines, [])).status).toBe(202);
    await worker.runOnce();
    expect((await adminRequest('get', `imports/${id('first-batch')}`)).body.summary).toMatchObject({ created: 10, failed: 30 });
    const first = await members();
    expect(first.total).toBe(10);
    expect(first.items.map(user => user.username).sort()).toEqual(names.slice(0, 10));
    const originalIds = first.items.map(user => user.id).sort();
    const originalIdentities = [...identities.entries()];

    const again = await upload(file);
    expect(again.body.summary).toEqual({ total: 40, create: 30, skip: 10, conflict: 0, pending: 0, review: 0, invalid: 0 });
    expect(again.body.rows.map((row: { outcome: string }) => row.outcome)).toEqual([...Array(10).fill('already_enrolled'), ...Array(30).fill('create')]);
    rejectNames.clear();
    directory.createUser.mockClear();
    expect((await submit('second-batch', again.body.class.lifecycleVersion, lines.slice(10), lines.slice(0, 10))).status).toBe(202);
    await worker.runOnce();
    expect((await adminRequest('get', `imports/${id('second-batch')}`)).body.summary).toMatchObject({ created: 30, skipped: 10, failed: 0 });
    expect(directory.createUser.mock.calls.map(([input]) => input.displayName).sort()).toEqual(names.slice(10));
    expect([...identities.entries()].slice(0, 10)).toEqual(originalIdentities);
    const final = await members();
    expect(final.total).toBe(40);
    expect(final.items.filter(user => names.slice(0, 10).includes(user.username)).map(user => user.id).sort()).toEqual(originalIds);
    expect((await upload(file)).body.summary).toMatchObject({ total: 40, create: 0, skip: 40, pending: 0, review: 0 });
  }, 60000);

  it('rejects cross-class, cross-workspace, learner and inactive-session calls before policy lookup', async () => {
    expect((await post(undefined, 'outsider')).status).toBe(404);
    expect((await post(undefined, 'teacher', 'other-class')).status).toBe(404);
    expect((await post(undefined, 'teacher', 'class', 'space-b')).status).toBe(403);
    expect((await post(undefined, 'learner')).status).toBe(404);
    expect((await post(undefined, 'inactive')).status).toBe(401);
    expect(directory.passwordPolicy).not.toHaveBeenCalled();
  });
  it('rejects an expired class and rechecks revocation, class expiry or workspace changes during parsing', async () => {
    await scoped(() => db.teachingClass.update({ where: { id: id('class') }, data: { expiresAt: new Date('2020-01-01') } }));
    expect((await post()).body.code).toBe('CLASS_EXPIRED');
    expect(directory.passwordPolicy).not.toHaveBeenCalled();
  });
  it.each(['revoke','expire','workspace','version'])('rechecks %s changes before returning uploaded data', async change => {
    directory.passwordPolicy.mockImplementationOnce(async () => {
      await scoped(async () => {
        if (change === 'revoke') await db.userRoleAssignment.update({ where: { id: id('grant-teacher') }, data: { status: 'revoked' } });
        if (change === 'expire') await db.teachingClass.update({ where: { id: id('class') }, data: { expiresAt: new Date('2020-01-01') } });
        if (change === 'workspace') await db.workspaceMembership.deleteMany({ where: { userId: id('teacher'), cloudWorkspaceId: id('space-a') } });
        if (change === 'version') await db.teachingClass.update({ where: { id: id('class') }, data: { expiresAt: new Date('2098-01-01') } });
      });
      return '';
    });
    const response = await post();
    expect([403,404,409]).toContain(response.status);
    expect(response.body.rows).toBeUndefined();
  });
  it('stops safely on unavailable and unsupported directory password policies', async () => {
    directory.passwordPolicy.mockRejectedValueOnce(new ServiceUnavailableException({ code: 'PASSWORD_POLICY_UNAVAILABLE', message: '密码规则不可读' }));
    expect((await post()).body.code).toBe('PASSWORD_POLICY_UNAVAILABLE');
    directory.passwordPolicy.mockResolvedValueOnce('notUsername(undefined)');
    const response = await post();
    expect(response.status).toBe(503); expect(response.body.code).toBe('PASSWORD_POLICY_UNSUPPORTED');
  });
});
