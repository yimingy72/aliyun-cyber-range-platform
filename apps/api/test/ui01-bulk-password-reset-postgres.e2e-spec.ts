import { type INestApplication } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import http from 'supertest';
import { fromBuffer } from 'yauzl';
import { ADMIN_REPOSITORY } from '../src/admin/admin.repository';
import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { OidcJwtVerifier } from '../src/admin/oidc-jwt-verifier';
import { OidcPrincipalResolver } from '../src/admin/oidc-principal-resolver';
import { runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { KeycloakIdentityService } from '../src/auth/keycloak-identity.service';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { configureApp } from '../src/bootstrap/configure-app';
import { PrismaService } from '../src/database/prisma.service';
import { KeycloakAccountProvisioner } from '../src/identity/keycloak-account-provisioner';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingImportsWorkerService } from '../src/teaching/teaching-imports-worker.service';
import { TeachingLearnerAccountsController } from '../src/teaching/teaching-learner-accounts.controller';
import { TeachingLearnerAccountsService } from '../src/teaching/teaching-learner-accounts.service';
import { TeachingLearnerLifecycleService } from '../src/teaching/teaching-learner-lifecycle.service';
import { TeachingLearnerPasswordResetsController } from '../src/teaching/teaching-learner-password-resets.controller';
import { TeachingLearnerPasswordResetsService } from '../src/teaching/teaching-learner-password-resets.service';

jest.setTimeout(60000);
const databaseUrl = process.env.UI01_BULK_TEST_DATABASE_URL ?? process.env.UI01_TEST_DATABASE_URL;
(databaseUrl ? describe : describe.skip)('UI01 active bulk password reset against dedicated PostgreSQL and HTTP directory faults', () => {
  let db: PrismaService;
  let module: TestingModule;
  let app: INestApplication;
  let server: Server;
  let baseUrl: string;
  let prefix: string;
  let lifecycle: TeachingLearnerLifecycleService;
  let accounts: TeachingLearnerAccountsService;
  let batches: TeachingLearnerPasswordResetsService;
  let worker: TeachingImportsWorkerService;
  const originalEnv = { ...process.env };
  type Identity = { id: string; username: string; firstName: string; enabled: boolean; serviceAccountClientId?: string };
  const identities = new Map<string, Identity>();
  const resetModes = new Map<string, 'reject' | 'disconnect'>();
  const passwordWrites: Array<{ subject: string; password: string }> = [];
  const logoutSubjects: string[] = [];
  const logoutFailures = new Set<string>();
  const scoped = <T>(work: () => Promise<T>) => runInSystemCloudWorkspaceScope(work);
  const id = (name: string) => `${prefix}-${name}`;
  const issuer = () => `${baseUrl}/realms/r12`;
  const request = (name = 'teacher'): AuthenticatedPlatformRequest => ({ headers: {},
    adminUser: { id: id(name), username: id(name), role: name === 'admin' ? 'admin' : 'user', isPlatformManager: name === 'admin' },
    authContext: { source: 'web', oauthClientId: 'fixture' },
  } as AuthenticatedPlatformRequest);
  const auth = (name = 'teacher') => ({ authorization: `Bearer ${name}.fixture.signature`, 'x-cloud-workspace-id': id('space') });
  const endpoint = '/admin/teaching/learner-password-resets';
  const run = () => scoped(() => worker.runOnce());
  const operation = (operationId: string) => scoped(() => db.identityAccountOperation.findUniqueOrThrow({ where: { id: operationId } }));
  const rows = () => scoped(() => db.identityAccountOperation.findMany({ where: { passwordResetBatchId: id('batch') }, orderBy: { targetUserId: 'asc' } }));
  const detail = (name = 'teacher', query = {}) => batches.get(request(name), id('batch'), query, id('space'));
  const snapshot = () => scoped(() => db.platformUser.findMany({ where: { id: { startsWith: prefix } }, orderBy: { id: 'asc' } }));
  const input = async (names = ['learner-a', 'learner-b']) => ({ operationId: id('batch'), confirmPasswordReplacement: true,
    items: await scoped(async () => Promise.all(names.map(async name => {
      const user = await db.platformUser.findUniqueOrThrow({ where: { id: id(name) } });
      return { userId: user.id, expectedIdentityVersion: user.identitySyncVersion, expectedCredentialVersion: user.credentialVersion };
    }))),
  });
  const create = async (names?: string[]) => batches.create(request(), await input(names), id('space'));
  const grant = async (permissions: string[]) => scoped(async () => {
    const roleId = id(`custom-${randomUUID()}`);
    await db.platformRole.create({ data: { id: roleId, key: roleId, name: '验证专用角色', description: 'UI01 isolated permission contract',
      permissions: { create: permissions.map(permission => ({ permission })) } } });
    await db.userRoleAssignment.update({ where: { id: id('grant-teacher') }, data: { roleId } });
  });
  const readable = (operationIds: string[], name = 'teacher') => batches.passwordRecords(request(name), id('batch'), { operationIds }, id('space'));
  const workbookText = (file: Buffer) => new Promise<string>((resolve, reject) => {
    fromBuffer(file, { lazyEntries: true }, (error, zip) => {
      if (error || !zip) return reject(error ?? new Error('Missing ZIP'));
      const texts: string[] = [];
      zip.on('error', reject); zip.on('end', () => resolve(texts.join('\n')));
      zip.on('entry', entry => zip.openReadStream(entry, (readError, stream) => {
        if (readError || !stream) return reject(readError ?? new Error('Missing ZIP entry'));
        const chunks: Buffer[] = [];
        stream.on('error', reject); stream.on('data', chunk => chunks.push(Buffer.from(chunk)));
        stream.on('end', () => { texts.push(Buffer.concat(chunks).toString('utf8')); zip.readEntry(); });
      }));
      zip.readEntry();
    });
  });

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (url.pathname !== '/ui01_bulk_password_test' || !['localhost', '127.0.0.1', '::1', 'r12-postgres'].includes(url.hostname)) {
      throw new Error('Bulk integration requires its dedicated local ui01_bulk_password_test database');
    }
    server = createServer(async (req, res) => {
      const path = req.url!;
      res.setHeader('Content-Type', 'application/json');
      const reply = (status: number, data: unknown = {}) => { res.statusCode = status; res.end(JSON.stringify(data)); };
      if (path === '/token') return reply(200, { access_token: 'isolated-directory-token', expires_in: 120 });
      if (path === '/admin/realms/r12') return reply(200, { realm: 'r12', passwordPolicy: 'length(12) and digits(1) and upperCase(1) and lowerCase(1)' });
      if (path.startsWith('/admin/realms/r12/clients?')) return reply(200, [{ id: 'realm-manager', clientId: 'realm-management' }]);
      if (path.includes('/role-mappings/')) return reply(200, []);
      if (req.method === 'PUT' && path.endsWith('/reset-password')) {
        const subject = decodeURIComponent(path.slice('/admin/realms/r12/users/'.length, -'/reset-password'.length));
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        passwordWrites.push({ subject, password: JSON.parse(Buffer.concat(chunks).toString('utf8')).value });
        if (resetModes.get(subject) === 'reject') return reply(400);
        if (resetModes.get(subject) === 'disconnect') { req.socket.destroy(); return; }
        res.statusCode = 204; res.end(); return;
      }
      if (req.method === 'POST' && path.endsWith('/logout')) {
        const subject = path.slice('/admin/realms/r12/users/'.length, -'/logout'.length);
        logoutSubjects.push(subject); if (logoutFailures.has(subject)) return reply(503);
        res.statusCode = 204; res.end(); return;
      }
      if (req.method === 'GET' && path.startsWith('/admin/realms/r12/users/')) {
        const identity = identities.get(decodeURIComponent(path.slice('/admin/realms/r12/users/'.length)));
        return reply(identity ? 200 : 404, identity);
      }
      return reply(404, { message: 'unexpected isolated directory route' });
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    Object.assign(process.env, { PLATFORM_RBAC_MODE: 'enforce', PLATFORM_AUTH_MODE: 'keycloak', OIDC_ISSUER: issuer(), OIDC_UNIFIED_CLIENT_ID: 'cyber-range',
      IDENTITY_CREDENTIAL_ENCRYPTION_KEY: 'c8'.repeat(32), KEYCLOAK_PROVISIONER_CLIENT_ID: 'isolated-provisioner', KEYCLOAK_PROVISIONER_CLIENT_SECRET: 'fixture-secret',
      OIDC_TOKEN_ENDPOINT: `${baseUrl}/token`, KEYCLOAK_ADMIN_BASE_URL: baseUrl, KEYCLOAK_REALM: 'r12' });
    db = new PrismaService({ datasources: { db: { url: databaseUrl! } } });
    const directory = new KeycloakAccountProvisioner();
    const access = new PlatformAccessService(db);
    await access.ensurePresetRoles();
    module = await Test.createTestingModule({ controllers: [TeachingLearnerPasswordResetsController, TeachingLearnerAccountsController],
      providers: [AdminAuthGuard, OidcPrincipalResolver, TeachingClassService, TeachingLearnerLifecycleService, TeachingLearnerAccountsService,
        TeachingLearnerPasswordResetsService, TeachingImportsWorkerService,
        { provide: PrismaService, useValue: db }, { provide: PlatformAccessService, useValue: access }, { provide: KeycloakAccountProvisioner, useValue: directory },
        { provide: OidcJwtVerifier, useValue: { verifyAccessToken: async (token: string) => ({ issuer: issuer(), subject: id(`subject-${token.split('.')[0]}`), authorizedParty: 'cyber-range' }) } },
        { provide: ADMIN_REPOSITORY, useValue: { getPlatformUserByOidcIdentity: (oidcIssuer: string, oidcSubject: string) => db.platformUser.findUnique({ where: { oidcIssuer_oidcSubject: { oidcIssuer, oidcSubject } } }) } },
        { provide: KeycloakIdentityService, useValue: { confirmActive: async (subject: string) => {
          const user = await directory.getUser(subject); if (!user.enabled) throw new Error('Fixture identity disabled'); return { username: user.username };
        } } },
      ] }).compile();
    app = module.createNestApplication(); configureApp(app); await app.init();
    lifecycle = module.get(TeachingLearnerLifecycleService); accounts = module.get(TeachingLearnerAccountsService);
    batches = module.get(TeachingLearnerPasswordResetsService); worker = module.get(TeachingImportsWorkerService);
  });
  beforeEach(async () => scoped(async () => {
    prefix = `ui01-bulk-${randomUUID().slice(0, 12)}`;
    identities.clear(); resetModes.clear(); passwordWrites.length = 0; logoutSubjects.length = 0; logoutFailures.clear();
    await db.cloudWorkspace.create({ data: { id: id('space'), provider: 'alibaba_cloud', accountUid: id('account'), displayName: '独立测试空间' } });
    for (const name of ['admin', 'teacher', 'copartner', 'outsider']) {
      const subject = id(`subject-${name}`);
      identities.set(subject, { id: subject, username: id(name), firstName: name, enabled: true });
      await db.platformUser.create({ data: { id: id(name), username: id(name), loginUsername: id(name), passwordHash: '', oidcIssuer: issuer(), oidcSubject: subject,
        lifecycleType: 'staff', cloudWorkspaceId: name === 'admin' ? null : id('space') } });
      await db.userRoleAssignment.create({ data: { id: id(`grant-${name}`), userId: id(name), roleId: name === 'admin' ? 'role-platform-admin' : 'role-teacher',
        scopeType: name === 'admin' ? 'platform' : 'workspace', scopeId: name === 'admin' ? '' : id('space') } });
      if (name !== 'admin') await db.workspaceMembership.create({ data: { id: randomUUID(), userId: id(name), cloudWorkspaceId: id('space'), source: 'fixture' } });
    }
    for (const name of ['class', 'other-class']) await db.teachingClass.create({ data: { id: id(name), name: name === 'class' ? '当前班级' : '其它班级', code: id(`${name}-code`),
      cloudWorkspaceId: id('space'), createdByUserId: id('teacher'), expiresAt: new Date('2099-01-01'),
      teachers: { create: (name === 'class' ? ['teacher', 'copartner'] : ['outsider']).map(user => ({ userId: id(user) })) } } });
    for (const name of ['learner-a', 'learner-b', 'learner-c', 'outsider-learner']) {
      const subject = id(`subject-${name}`);
      identities.set(subject, { id: subject, username: id(name), firstName: name, enabled: true });
      await db.platformUser.create({ data: { id: id(name), username: id(name), loginUsername: id(name), passwordHash: '', displayName: name, oidcIssuer: issuer(), oidcSubject: subject,
        lifecycleType: 'class_managed', cloudWorkspaceId: id('space'), roleAssignments: { create: { id: id(`grant-${name}`), roleId: 'role-learner', scopeType: 'platform', scopeId: '' } },
        classEnrollments: { create: { id: id(`enrollment-${name}`), classId: id(name === 'outsider-learner' ? 'other-class' : 'class'), username: name, normalizedUsername: name } } } });
    }
  }));
  afterEach(async () => scoped(async () => {
    await db.platformAuditEvent.deleteMany({ where: { actorUserId: { startsWith: prefix } } });
    await db.identityAccountOperation.deleteMany({ where: { actorUserId: { startsWith: prefix } } });
    await db.learnerPasswordResetBatch.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.classEnrollment.deleteMany({ where: { userId: { startsWith: prefix } } });
    await db.classTeacher.deleteMany({ where: { classId: { startsWith: prefix } } });
    await db.teachingClass.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.userRoleAssignment.deleteMany({ where: { userId: { startsWith: prefix } } });
    await db.workspaceMembership.deleteMany({ where: { userId: { startsWith: prefix } } });
    await db.platformUser.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.platformRolePermission.deleteMany({ where: { roleId: { startsWith: prefix } } });
    await db.platformRole.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.cloudWorkspace.deleteMany({ where: { id: { startsWith: prefix } } });
  }));
  afterAll(async () => { await app?.close(); await db?.$disconnect(); if (server) await new Promise<void>(resolve => server.close(() => resolve())); process.env = originalEnv; });

  it('rejects absent confirmation and invalid target cardinality before any persistent intent or directory write', async () => {
    const body = await input();
    for (const bad of [{ ...body, confirmPasswordReplacement: false }, { ...body, items: [] }, { ...body, items: Array.from({ length: 501 }, () => body.items[0]) }]) {
      const response = await http(app.getHttpServer()).post(endpoint).set(auth()).send(bad);
      expect(response.status).toBe(400);
    }
    expect(await rows()).toHaveLength(0); expect(passwordWrites).toHaveLength(0);
    expect(await scoped(() => db.learnerPasswordResetBatch.count({ where: { id: id('batch') } }))).toBe(0);
  });

  it('atomically rejects precise stale and out-of-scope targets without reserving valid accounts', async () => {
    const body = await input(['learner-a', 'learner-b', 'learner-c', 'outsider-learner']); body.items[1].expectedCredentialVersion++; body.items[2].expectedIdentityVersion++;
    const before = await snapshot();
    const response = await http(app.getHttpServer()).post(endpoint).set(auth()).send(body);
    expect(response.status).toBe(409); expect(response.body.accepted).toBe(false);
    expect(response.body.items.map((item: { userId: string }) => item.userId).sort()).toEqual([id('learner-b'), id('learner-c'), id('outsider-learner')].sort());
    expect(await snapshot()).toEqual(before); expect(await rows()).toHaveLength(0); expect(passwordWrites).toHaveLength(0);
    expect(await scoped(() => db.learnerPasswordResetBatch.count({ where: { id: id('batch') } }))).toBe(0);
  });

  it('freezes exact deduplicated targets and replays reordered same-version input while rejecting a changed fingerprint', async () => {
    const body = await input(); body.items.push(body.items[0]);
    await batches.create(request(), body, id('space'));
    expect((await rows()).map(row => row.targetUserId).sort()).toEqual([id('learner-a'), id('learner-b')].sort());
    await batches.create(request(), { ...body, items: [...body.items].reverse() }, id('space'));
    expect(await rows()).toHaveLength(2); expect(passwordWrites).toHaveLength(0);
    await expect(batches.create(request(), { ...body, items: [body.items[0]] }, id('space'))).rejects.toThrow();
    await expect(batches.create(request(), { ...body, items: [body.items[0], { ...body.items[0], expectedCredentialVersion: 1 }] }, id('space'))).rejects.toThrow();
  });

  it('executes without import history, survives concurrent workers and worker reconstruction, and never repeats completed writes', async () => {
    const body = await input(); await batches.create(request(), body, id('space'));
    await Promise.all([run(), scoped(() => new TeachingImportsWorkerService(db, accounts, lifecycle).runOnce())]);
    worker = new TeachingImportsWorkerService(db, accounts, lifecycle);
    await run(); await batches.create(request(), body, id('space')); await run();
    const operations = await rows(); expect(operations.every(row => row.state === 'completed')).toBe(true);
    expect(passwordWrites).toHaveLength(2); expect(new Set(passwordWrites.map(write => write.subject)).size).toBe(2);
    expect(new Set(passwordWrites.map(write => write.password)).size).toBe(2);
    expect(logoutSubjects.sort()).toEqual(operations.map(row => row.externalSubject!).sort());
    expect(await scoped(() => db.importBatch.count())).toBe(0);
    expect(await scoped(() => db.importCredentialRecovery.count())).toBe(0);
    expect((await snapshot()).filter(row => row.lifecycleType === 'class_managed').map(row => [row.id, row.oidcSubject, row.loginUsername]))
      .toEqual(['learner-a', 'learner-b', 'learner-c', 'outsider-learner'].map(name => [id(name), id(`subject-${name}`), id(name)]).sort((a, b) => a[0].localeCompare(b[0])));
  });

  it('keeps success, definite rejection and unknown independent and blocks blind resend of the unknown row', async () => {
    resetModes.set(id('subject-learner-a'), 'reject'); resetModes.set(id('subject-learner-b'), 'disconnect');
    await create(['learner-a', 'learner-b', 'learner-c']); await run();
    const operations = await rows();
    expect(operations.find(row => row.targetUserId === id('learner-c'))?.state).toBe('completed');
    expect(operations.find(row => row.targetUserId === id('learner-a'))?.state).toBe('failed');
    const unknown = operations.find(row => row.targetUserId === id('learner-b'))!;
    expect(unknown.stage).toBe('reset_password_requested'); expect(unknown.state).not.toBe('completed');
    await run(); await run(); await expect(lifecycle.retry(request(), unknown.id, id('space'))).rejects.toThrow();
    expect(passwordWrites).toHaveLength(3);
    expect((await detail()).summary).toMatchObject({ completed: 1, failed: 1 });
  });

  it('resumes the durable password_updated checkpoint after service reconstruction without writing the successful password again', async () => {
    logoutFailures.add(id('subject-learner-a')); await create(['learner-a']); await run();
    const op = (await rows())[0]; expect(op.state).toBe('pending'); expect(op.stage).toBe('password_updated');
    expect(op.savedEncryptedCredential).toBeTruthy(); expect(passwordWrites).toHaveLength(1);
    logoutFailures.clear();
    const restarted = new TeachingLearnerLifecycleService(db, module.get(PlatformAccessService), module.get(TeachingClassService), new KeycloakAccountProvisioner());
    expect((await restarted.retry(request(), op.id, id('space'))).state).toBe('completed');
    await run(); expect(passwordWrites).toHaveLength(1);
    expect((await readable([op.id])).items[0].password).toBe(passwordWrites[0].password);
  });

  it.each(['revoke', 'unlink', 'external-promote'] as const)('rechecks %s after acceptance and before directory reset', async change => {
    await create(['learner-a']);
    await scoped(async () => {
      if (change === 'revoke') await db.userRoleAssignment.update({ where: { id: id('grant-teacher') }, data: { status: 'revoked' } });
      if (change === 'unlink') await db.classTeacher.delete({ where: { classId_userId: { classId: id('class'), userId: id('teacher') } } });
      if (change === 'external-promote') identities.get(id('subject-learner-a'))!.serviceAccountClientId = 'protected-external-account';
    });
    await run(); expect(passwordWrites).toHaveLength(0);
    const op = (await rows())[0]; expect(op.state).toBe('pending'); expect(op.errorCode).toBe('authorization_or_class_changed');
  });

  it('keeps unresolved targets stable by rejecting concurrent class transfer and platform privilege escalation in PostgreSQL', async () => {
    await create(['learner-a']);
    const before = await scoped(() => db.classEnrollment.findUniqueOrThrow({ where: { id: id('enrollment-learner-a') } }));
    await expect(scoped(() => db.classEnrollment.update({ where: { id: before.id }, data: { classId: id('other-class'), aliasVersion: { increment: 1 } } })))
      .rejects.toThrow('Learner identity operation is unresolved');
    await expect(scoped(() => db.userRoleAssignment.create({ data: { id: id('promoted'), userId: id('learner-a'), roleId: 'role-teacher', scopeType: 'workspace', scopeId: id('space') } })))
      .rejects.toThrow('Learner identity operation is unresolved');
    expect(await scoped(() => db.classEnrollment.findUniqueOrThrow({ where: { id: before.id } }))).toEqual(before);
    expect(await scoped(() => db.userRoleAssignment.count({ where: { id: id('promoted') } }))).toBe(0);
    await run(); expect((await rows())[0].state).toBe('completed'); expect(passwordWrites).toHaveLength(1);
  });

  it('supports reset-only permission without class.manage for both single and bulk while denying saved-password reads', async () => {
    await grant(['teaching.learner.reset_password']);
    expect((await lifecycle.password(request(), id('learner-a'), { operationId: id('single'), expectedVersion: 0, password: 'SingleReset!1234' }, id('space'))).state).toBe('completed');
    await create(['learner-b']); await run(); expect((await rows())[0].state).toBe('completed');
    expect(passwordWrites).toHaveLength(2);
    await expect(readable([(await rows())[0].id])).rejects.toThrow();
    expect((await detail()).items[0].allowedActions.viewPassword).toBe(false);
  });

  it('uses the normal single-reset eligibility for a disabled ordinary learner', async () => {
    await scoped(() => db.platformUser.updateMany({ where: { id: { in: [id('learner-a'), id('learner-b')] } }, data: { status: 'disabled', accessBlockReasons: ['manual_fixture_block'] } }));
    identities.get(id('subject-learner-a'))!.enabled = false; identities.get(id('subject-learner-b'))!.enabled = false;
    expect((await lifecycle.password(request(), id('learner-a'), { operationId: id('single'), expectedVersion: 0, password: 'SingleReset!1234' }, id('space'))).state).toBe('completed');
    await create(['learner-b']); await run(); expect((await rows())[0].state).toBe('completed'); expect(passwordWrites).toHaveLength(2);
  });

  it('paginates safe results, reenters through original account records and permits D39 current co-teacher reads and repeat text downloads', async () => {
    const accepted = await http(app.getHttpServer()).post(endpoint).set(auth()).send(await input());
    expect(accepted.status).toBe(202); expect(accepted.headers['cache-control']).toContain('no-store');
    await run();
    const operations = await rows(); const operationIds = operations.map(row => row.id);
    const first = await http(app.getHttpServer()).get(`${endpoint}/${id('batch')}?page=1&pageSize=1`).set(auth());
    const second = await detail('teacher', { page: '2', pageSize: '1' });
    expect(first.status).toBe(200); expect(first.headers['cache-control']).toContain('no-store');
    expect(first.body).toMatchObject({ total: 2, page: 1, pageSize: 1 }); expect(first.body.items).toHaveLength(1);
    expect(second.items).toHaveLength(1); expect(second.items[0].id).not.toBe(first.body.items[0].id);
    const history = await accounts.list(request(), { userId: id('learner-a') }, id('space'));
    expect(history.items[0]).toMatchObject({ passwordResetBatchId: id('batch') });
    const saved = await readable(operationIds, 'copartner'); expect(saved.items).toHaveLength(2);
    expect(await readable(operationIds, 'admin')).toEqual(saved);
    const count = passwordWrites.length;
    const downloadRequest = (selected = operationIds) => http(app.getHttpServer()).post(`${endpoint}/${id('batch')}/password-records.xlsx`).set(auth('copartner')).buffer(true).parse((res, callback) => {
      const chunks: Buffer[] = []; res.on('data', chunk => chunks.push(Buffer.from(chunk)));
      res.on('end', () => callback(null, Buffer.concat(chunks))); res.on('error', callback);
    }).send({ operationIds: selected });
    const download = await downloadRequest();
    expect(download.status).toBe(200); expect(download.headers['cache-control']).toContain('no-store');
    expect((await downloadRequest([id('foreign-operation')])).status).toBe(409);
    const repeatedDownload = await downloadRequest(); expect(repeatedDownload.status).toBe(200);
    expect(repeatedDownload.body).toEqual(download.body);
    const xml = await workbookText(download.body);
    for (const item of saved.items) {
      expect(xml).toContain(item.password.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')); expect(xml).toContain(item.username);
      expect(JSON.stringify(first.body)).not.toContain(item.password); expect(JSON.stringify(history)).not.toContain(item.password);
      expect(JSON.stringify(await scoped(() => db.platformAuditEvent.findMany({ where: { actorUserId: { startsWith: prefix } } })))).not.toContain(item.password);
    }
    expect(xml).toContain('inlineStr'); expect(xml).not.toContain('<f>');
    expect(await readable(operationIds, 'copartner')).toEqual(saved); expect(passwordWrites).toHaveLength(count);
    expect(JSON.stringify(first.body)).not.toMatch(/encryptedCredential|requestData|executionToken|externalSubject/);
    await expect(readable([id('foreign-operation')], 'copartner')).rejects.toThrow();
  });

  it('permits read-only D39 access while refusing a new reset and immediately drops secrets after class unlink', async () => {
    await create(['learner-a']); await run(); const operationIds = (await rows()).map(row => row.id);
    await grant(['teaching.learner.password.read']);
    expect((await readable(operationIds)).items).toHaveLength(1);
    const resetBody = await input(['learner-b']); resetBody.operationId = id('second-batch');
    await expect(batches.create(request(), resetBody, id('space'))).rejects.toThrow();
    await scoped(() => db.classTeacher.delete({ where: { classId_userId: { classId: id('class'), userId: id('teacher') } } }));
    await expect(readable(operationIds)).rejects.toThrow();
    const response = await http(app.getHttpServer()).post(`${endpoint}/${id('batch')}/password-records`).set(auth()).send({ operationIds });
    expect([403, 404]).toContain(response.status); expect(response.body).not.toHaveProperty('items'); expect(passwordWrites).toHaveLength(1);
  });

  it('requires explicit regeneration for expired queued material and resumes the same operation exactly once', async () => {
    await create(['learner-a']); const reserved = (await rows())[0];
    await scoped(() => db.identityAccountOperation.update({ where: { id: reserved.id }, data: { credentialMaterialExpiresAt: new Date(Date.now() - 1000) } }));
    await run(); const expired = await operation(reserved.id);
    expect(expired).toMatchObject({ state: 'pending', stage: 'awaiting_validation', errorCode: 'CREDENTIAL_MATERIAL_EXPIRED' });
    expect(passwordWrites).toHaveLength(0);
    await expect(lifecycle.reconcile(request(), expired.id, { expectedUpdatedAt: expired.updatedAt.toISOString() }, id('space'))).rejects.toThrow();
    expect(passwordWrites).toHaveLength(0);
    expect((await lifecycle.reconcile(request(), expired.id, { expectedUpdatedAt: expired.updatedAt.toISOString(), resetExpiredCredential: true }, id('space'))).state).toBe('completed');
    await run(); expect(passwordWrites).toHaveLength(1); expect((await rows())[0].id).toBe(reserved.id);
    expect((await readable([reserved.id])).items[0].password).toBe(passwordWrites[0].password);
  });

  it.each(['transfer', 'promote'] as const)('filters a completed %s target from batch results and secrets with an explicit unavailable-items signal', async change => {
    await create(); await run(); const operations = await rows();
    await scoped(async () => {
      if (change === 'transfer') {
        const source = await db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } });
        const target = await db.teachingClass.findUniqueOrThrow({ where: { id: id('other-class') } });
        await module.get(TeachingClassService).transferLearner(request('admin').adminUser, source.id, id('learner-b'), {
          targetClassId: target.id, username: 'learner-b', expectedVersion: source.lifecycleVersion, targetExpectedVersion: target.lifecycleVersion,
        }, id('space'), request('admin'));
      }
      if (change === 'promote') await db.userRoleAssignment.create({ data: { id: id('promoted'), userId: id('learner-b'), roleId: 'role-teacher', scopeType: 'workspace', scopeId: id('space') } });
    });
    const result = await detail();
    expect(result).toMatchObject({ total: 1, hasUnavailableItems: true, status: 'attention' });
    expect(result.items.map(item => item.userId)).toEqual([id('learner-a')]);
    await expect(readable(operations.map(row => row.id))).rejects.toThrow();
    expect((await readable([operations.find(row => row.targetUserId === id('learner-a'))!.id])).items).toHaveLength(1);
    expect(passwordWrites).toHaveLength(2);
  });

  it('denies learner and unrelated teacher access through ordinary HTTP routes without returning batch or password rows', async () => {
    await create(['learner-a']); await run(); const operationIds = (await rows()).map(row => row.id);
    for (const actor of ['learner-a', 'outsider']) {
      const detailResponse = await http(app.getHttpServer()).get(`${endpoint}/${id('batch')}`).set(auth(actor));
      const passwordResponse = await http(app.getHttpServer()).post(`${endpoint}/${id('batch')}/password-records`).set(auth(actor)).send({ operationIds });
      expect([403, 404]).toContain(detailResponse.status); expect(detailResponse.body).not.toHaveProperty('items');
      expect([403, 404]).toContain(passwordResponse.status); expect(passwordResponse.body).not.toHaveProperty('items');
    }
    expect(passwordWrites).toHaveLength(1);
  });

  it('continues a reserved operation through the original single retry without requiring import recovery', async () => {
    await create(['learner-a']); const reserved = (await rows())[0]; expect(reserved.stage).toBe('awaiting_validation');
    expect((await lifecycle.retry(request(), reserved.id, id('space'))).state).toBe('completed');
    await run(); expect(passwordWrites).toHaveLength(1); expect((await operation(reserved.id)).state).toBe('completed');
  });
});
