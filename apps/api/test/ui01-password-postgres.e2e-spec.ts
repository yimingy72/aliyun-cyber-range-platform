import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { ADMIN_REPOSITORY } from '../src/admin/admin.repository';
import { OidcJwtVerifier } from '../src/admin/oidc-jwt-verifier';
import { OidcPrincipalResolver } from '../src/admin/oidc-principal-resolver';
import { runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { KeycloakIdentityService } from '../src/auth/keycloak-identity.service';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { configureApp } from '../src/bootstrap/configure-app';
import { PrismaService } from '../src/database/prisma.service';
import { encryptIdentityCredential } from '../src/identity/identity-credential';
import { KeycloakAccountProvisioner } from '../src/identity/keycloak-account-provisioner';
import { PlatformAccountsController } from '../src/identity/platform-accounts.controller';
import { PlatformAccountsService } from '../src/identity/platform-accounts.service';
import { clearOlderSavedPasswords } from '../src/identity/saved-password-record';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingDurableImportsController } from '../src/teaching/teaching-durable-imports.controller';
import { TeachingDurableImportsService } from '../src/teaching/teaching-durable-imports.service';
import { TeachingImportPreviewService } from '../src/teaching/teaching-import-preview.service';
import { TeachingImportsWorkerService } from '../src/teaching/teaching-imports-worker.service';
import { TeachingLearnerAccountsController } from '../src/teaching/teaching-learner-accounts.controller';
import { learnerCreateCredentialContext, TeachingLearnerAccountsService } from '../src/teaching/teaching-learner-accounts.service';
import { TeachingLearnerLifecycleService } from '../src/teaching/teaching-learner-lifecycle.service';
import { TeachingLearnerPasswordResetsController } from '../src/teaching/teaching-learner-password-resets.controller';
import { TeachingLearnerPasswordResetsService } from '../src/teaching/teaching-learner-password-resets.service';
import { TeachingController } from '../src/teaching/teaching.controller';
import * as workbook from '../src/teaching/text-workbook';
import type { INestApplication } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import http from 'supertest';
import { fromBuffer } from 'yauzl';

describe('ui01-password-postgres', () => {
jest.setTimeout(60000);

const databaseUrl = process.env.UI01_TEST_DATABASE_URL;

(databaseUrl ? describe : describe.skip)('UI01 repeatable saved password reads against isolated PostgreSQL and HTTP directory faults', () => {
  let db: PrismaService;
  let module: TestingModule;
  let app: INestApplication;
  let imports: TeachingDurableImportsService;
  let accounts: TeachingLearnerAccountsService;
  let worker: TeachingImportsWorkerService;
  let directory: KeycloakAccountProvisioner;
  let server: Server;
  let prefix: string;
  let baseUrl: string;
  let createMode: 'normal' | 'reject' | 'unavailable' | 'disconnect' | 'no-subject' | 'hold';
  let heldResponse: ServerResponse | undefined;
  let heldPolicyResponse: ServerResponse | undefined;
  let heldIdentityResponse: ServerResponse | undefined;
  let heldIdentityBody: Identity | undefined;
  let holdIdentityUsername: string | undefined;
  let enteredIdentityRead: (() => void) | undefined;
  let heldResetResponse: ServerResponse | undefined;
  let enteredReset: (() => void) | undefined;
  const resetModes = new Map<string, 'normal' | 'reject' | 'unavailable' | 'disconnect' | 'hold'>();
  const passwordWrites: Array<{ subject: string; password: string }> = [];
  const logoutFailures = new Set<string>();
  let enterPolicy: (() => void) | undefined;
  let policyFault = false;
  let policyReadCount = 0;
  let policyText = '';
  let enteredCreate: (() => void) | undefined;
  let onIdentityRead: (() => Promise<void>) | undefined;
  let onPolicyRead: ((count: number) => Promise<void>) | undefined;
  const env = { ...process.env };
  type Identity = { id: string; username: string; firstName: string; enabled: boolean; serviceAccountClientId?: string };
  const identities = new Map<string, Identity>();
  const createdInputs: Array<{ username: string; firstName: string; credentials: Array<{ value: string }> }> = [];
  const directoryCalls: Array<{ method: string; path: string }> = [];
  const id = (name: string) => `${prefix}-${name}`;
  const scoped = <T>(work: () => Promise<T>) => runInSystemCloudWorkspaceScope(work);
  const request = (name = 'teacher'): AuthenticatedPlatformRequest => ({ headers: {},
    adminUser: { id: id(name), username: id(name), role: name === 'admin' ? 'admin' : 'user', isPlatformManager: name === 'admin' },
    authContext: { source: 'web', oauthClientId: 'fixture' },
  } as AuthenticatedPlatformRequest);
  const issuer = () => `${baseUrl}/realms/r12`;
  const operation = (operationId: string) => scoped(() => db.identityAccountOperation.findUniqueOrThrow({ where: { id: operationId } }));
  const storedBatch = (batchId = id('batch')) => scoped(() => db.importBatch.findUniqueOrThrow({ where: { id: batchId }, include: { rows: { orderBy: { lineNumber: 'asc' } } } }));
  const detail = (name = 'teacher', batchId = id('batch')) => imports.detail(request(name), batchId, {}, id('space-a'));
  const input = async (names = ['学员甲', '学员乙'], password = '') => ({ operationId: id('batch'),
    expectedVersion: (await scoped(() => db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } }))).lifecycleVersion,
    filename: 'students.csv', contentBase64: Buffer.from(`用户名,初始密码\n${names.map(name => `${name},${password}`).join('\n')}`).toString('base64'),
    createLineNumbers: names.map((_, index) => index + 2), skipLineNumbers: [] as number[],
  });
  const confirm = async (names?: string[], password?: string) => imports.confirm(request(), id('class'), await input(names, password), id('space-a'));
  const run = () => scoped(() => worker.runOnce());
  const drain = async (count = 5) => { for (let index = 0; index < count; index++) await run(); };

  const teacherPermissions = async (permissions: string[]) => scoped(async () => {
    await db.platformRole.create({ data: { id: id('custom-teacher-role'), key: id('custom-teacher-role'), name: '本测试受限教师', description: 'R12 credential permission isolation',
      permissions: { create: permissions.map(permission => ({ permission })) } } });
    await db.userRoleAssignment.update({ where: { id: id('grant-teacher') }, data: { roleId: id('custom-teacher-role') } });
  });

  beforeAll(async () => {
    if (new URL(databaseUrl!).pathname !== '/ui01_password_test') throw new Error('UI01 tests require their dedicated database');
    if (!['localhost', '127.0.0.1', '::1', 'r12-postgres', 'teaching-ci-postgres'].includes(new URL(databaseUrl!).hostname)) throw new Error('Requires isolated local R1.2 PostgreSQL');
    server = createServer(async (req, res) => {
      const path = req.url!;
      directoryCalls.push({ method: req.method!, path });
      res.setHeader('Content-Type', 'application/json');
      const reply = (status: number, data: unknown = {}) => { res.statusCode = status; res.end(JSON.stringify(data)); };
      if (path === '/token') return reply(200, { access_token: 'r12-directory-service-token', expires_in: 120 });
      if (path === '/admin/realms/r12') {
        policyReadCount++;
        await onPolicyRead?.(policyReadCount);
        if (policyFault && policyReadCount === 1) { heldPolicyResponse = res; enterPolicy?.(); return; }
        if (policyFault) return reply(503);
        return reply(200, { realm: 'r12', passwordPolicy: policyText });
      }
      if (req.method === 'POST' && path === '/admin/realms/r12/users') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        createdInputs.push(payload);
        if (createMode === 'reject') return reply(400, { message: 'controlled password policy rejection' });
        if (createMode === 'unavailable') return reply(503, { message: 'controlled uncertain response' });
        const subject = `subject-${randomUUID()}`;
        identities.set(subject, { id: subject, username: payload.username, firstName: payload.firstName, enabled: true });
        if (createMode === 'disconnect') { req.socket.destroy(); return; }
        if (createMode === 'no-subject') return reply(201);
        res.setHeader('Location', `${baseUrl}/admin/realms/r12/users/${subject}`);
        if (createMode === 'hold') { heldResponse = res; enteredCreate?.(); return; }
        return reply(201);
      }
      if (req.method === 'PUT' && path.endsWith('/reset-password')) {
        const subject = decodeURIComponent(path.slice('/admin/realms/r12/users/'.length, -'/reset-password'.length));
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        passwordWrites.push({ subject, password: payload.value });
        const mode = resetModes.get(subject) ?? 'normal';
        if (mode === 'reject') return reply(400);
        if (mode === 'unavailable') return reply(503);
        if (mode === 'disconnect') { req.socket.destroy(); return; }
        if (mode === 'hold') { heldResetResponse = res; enteredReset?.(); return; }
        res.statusCode = 204; res.end(); return;
      }
      if (req.method === 'POST' && path.endsWith('/logout')) {
        const subject = decodeURIComponent(path.slice('/admin/realms/r12/users/'.length, -'/logout'.length));
        if (logoutFailures.has(subject)) return reply(503);
        res.statusCode = 204; res.end(); return;
      }
      if (req.method === 'PUT' && path.startsWith('/admin/realms/r12/users/')) {
        const subject = decodeURIComponent(path.slice('/admin/realms/r12/users/'.length));
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const identity = identities.get(subject);
        if (!identity) return reply(404);
        Object.assign(identity, payload);
        res.statusCode = 204; res.end(); return;
      }
      if (req.method === 'DELETE' && path.startsWith('/admin/realms/r12/users/')) {
        const subject = decodeURIComponent(path.slice('/admin/realms/r12/users/'.length));
        identities.delete(subject);
        res.statusCode = 204; res.end(); return;
      }
      if (path.startsWith('/admin/realms/r12/clients?')) return reply(200, [{ id: 'realm-manager', clientId: 'realm-management' }]);
      if (path.includes('/role-mappings/')) return reply(200, []);
      if (req.method === 'GET' && path.startsWith('/admin/realms/r12/users/')) {
        const subject = decodeURIComponent(path.slice('/admin/realms/r12/users/'.length));
        const identity = identities.get(subject);
        if (identity && identity.username === holdIdentityUsername) {
          holdIdentityUsername = undefined; heldIdentityResponse = res; heldIdentityBody = { ...identity }; enteredIdentityRead?.(); return;
        }
        if (identity && createdInputs.some(input => input.username === identity.username) && onIdentityRead) {
          const change = onIdentityRead; onIdentityRead = undefined; await change();
        }
        return reply(identity ? 200 : 404, identity);
      }
      return reply(404, { message: 'unexpected directory fixture route' });
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    Object.assign(process.env, { PLATFORM_RBAC_MODE: 'enforce', PLATFORM_AUTH_MODE: 'keycloak', OIDC_ISSUER: issuer(),
      OIDC_UNIFIED_CLIENT_ID: 'cyber-range', IDENTITY_CREDENTIAL_ENCRYPTION_KEY: 'b7'.repeat(32),
      KEYCLOAK_PROVISIONER_CLIENT_ID: 'r12-provisioner', KEYCLOAK_PROVISIONER_CLIENT_SECRET: 'r12-directory-secret',
      OIDC_TOKEN_ENDPOINT: `${baseUrl}/token`, KEYCLOAK_ADMIN_BASE_URL: baseUrl, KEYCLOAK_REALM: 'r12' });
    db = new PrismaService({ datasources: { db: { url: databaseUrl! } } });
    directory = new KeycloakAccountProvisioner();
    const access = new PlatformAccessService(db);
    await access.ensurePresetRoles();
    module = await Test.createTestingModule({ controllers: [TeachingDurableImportsController, TeachingLearnerAccountsController, TeachingController, PlatformAccountsController], providers: [AdminAuthGuard, OidcPrincipalResolver, PlatformAccountsService, TeachingClassService, TeachingLearnerAccountsService, TeachingLearnerLifecycleService,
      TeachingImportPreviewService, TeachingDurableImportsService, TeachingImportsWorkerService,
      { provide: OidcJwtVerifier, useValue: { verifyAccessToken: async (token: string) => ({ issuer: issuer(), subject: id(`subject-${token.split('.')[0]}`), authorizedParty: 'cyber-range' }) } },
      { provide: ADMIN_REPOSITORY, useValue: { getPlatformUserByOidcIdentity: (oidcIssuer: string, oidcSubject: string) => db.platformUser.findUnique({ where: { oidcIssuer_oidcSubject: { oidcIssuer, oidcSubject } } }) } },
      { provide: PrismaService, useValue: db }, { provide: PlatformAccessService, useValue: access },
      { provide: KeycloakAccountProvisioner, useValue: directory },
      { provide: KeycloakIdentityService, useValue: { confirmActive: async (subject: string) => {
        const identity = await directory.getUser(subject);
        if (!identity.enabled) throw new Error('Fixture identity disabled');
        return { username: identity.username };
      } } },
    ] }).compile();
    app = module.createNestApplication(); configureApp(app); await app.init();
    imports = module.get(TeachingDurableImportsService);
    accounts = module.get(TeachingLearnerAccountsService);
    worker = module.get(TeachingImportsWorkerService);
  });

  beforeEach(async () => scoped(async () => {
    prefix = `ui01-${randomUUID().slice(0, 12)}`;
    identities.clear(); createdInputs.length = 0; directoryCalls.length = 0;
    passwordWrites.length = 0; resetModes.clear(); logoutFailures.clear(); heldResetResponse = undefined; enteredReset = undefined;
    createMode = 'normal'; heldResponse = undefined; enteredCreate = undefined; onIdentityRead = undefined;
    heldPolicyResponse = undefined; heldIdentityResponse = undefined; heldIdentityBody = undefined; holdIdentityUsername = undefined; enteredIdentityRead = undefined; enterPolicy = undefined; policyFault = false; policyReadCount = 0; policyText = ''; onPolicyRead = undefined;
    await db.cloudWorkspace.createMany({ data: ['a', 'b'].map(name => ({ id: id(`space-${name}`), provider: 'alibaba_cloud', accountUid: id(`account-${name}`), displayName: name })) });
    for (const name of ['admin', 'teacher', 'copartner', 'outsider']) {
      const workspaceId = name === 'admin' ? null : id('space-a');
      const subject = id(`subject-${name}`);
      identities.set(subject, { id: subject, username: id(name), firstName: name, enabled: true });
      await db.platformUser.create({ data: { id: id(name), username: id(name), loginUsername: id(name), passwordHash: '', oidcIssuer: issuer(),
        oidcSubject: subject, lifecycleType: 'staff', cloudWorkspaceId: workspaceId } });
      await db.userRoleAssignment.create({ data: { id: id(`grant-${name}`), userId: id(name), roleId: name === 'admin' ? 'role-platform-admin' : 'role-teacher',
        scopeType: name === 'admin' ? 'platform' : 'workspace', scopeId: workspaceId ?? '' } });
      if (workspaceId) await db.workspaceMembership.create({ data: { id: randomUUID(), userId: id(name), cloudWorkspaceId: workspaceId, source: 'fixture' } });
    }
    await db.teachingClass.create({ data: { id: id('class'), name: '本班', code: id('code'), cloudWorkspaceId: id('space-a'), createdByUserId: id('teacher'),
      expiresAt: new Date('2099-01-01'), teachers: { create: [{ userId: id('teacher') }, { userId: id('copartner') }] } } });
  }));

  afterEach(async () => scoped(async () => {
    jest.useRealTimers();
    heldResponse?.destroy(); heldPolicyResponse?.destroy(); heldResetResponse?.destroy(); heldIdentityResponse?.destroy();
    const batches = await db.importBatch.findMany({ where: { actorUserId: { startsWith: prefix } }, select: { id: true } });
    const batchIds = batches.map(batch => batch.id);
    const operations = await db.identityAccountOperation.findMany({ where: { actorUserId: { startsWith: prefix } }, select: { targetUserId: true } });
    const targetIds = operations.map(op => op.targetUserId);
    const userWhere = { OR: [{ id: { startsWith: prefix } }, { id: { in: targetIds } }] };
    const userIds = (await db.platformUser.findMany({ where: userWhere, select: { id: true } })).map(user => user.id);
    await db.platformAuditEvent.deleteMany({ where: { OR: [{ actorUserId: { startsWith: prefix } }, { targetId: { in: [...batchIds, ...targetIds] } }] } });
    await db.importCredentialRecoveryRow.deleteMany({ where: { recovery: { batchId: { in: batchIds } } } });
    await db.importCredentialRecovery.deleteMany({ where: { batchId: { in: batchIds } } });
    await db.importRow.deleteMany({ where: { batchId: { in: batchIds } } });
    await db.importBatch.deleteMany({ where: { id: { in: batchIds } } });
    await db.identityProvisioning.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.classIdentityOperation.deleteMany({ where: { userId: { in: userIds } } });
    await db.identityAccountOperation.deleteMany({ where: { actorUserId: { startsWith: prefix } } });
    await db.classEnrollment.deleteMany({ where: { userId: { in: userIds } } });
    await db.classTeacher.deleteMany({ where: { classId: { startsWith: prefix } } });
    await db.teachingClass.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.userRoleAssignment.deleteMany({ where: { userId: { in: userIds } } });
    await db.workspaceMembership.deleteMany({ where: { userId: { in: userIds } } });
    await db.platformUser.deleteMany({ where: { id: { in: userIds }, accountDeletedAt: null } });
    await db.platformRolePermission.deleteMany({ where: { roleId: { startsWith: prefix } } });
    await db.platformRole.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.cloudWorkspace.deleteMany({ where: { id: { startsWith: prefix }, platformUserRows: { none: {} } } });
  }));
  afterAll(async () => { await app?.close(); await db?.$disconnect(); await new Promise<void>(resolve => server?.close(() => resolve())); process.env = env; });

  const auth = (actor = 'teacher') => ({ authorization: `Bearer ${actor}.fixture.signature`, 'x-cloud-workspace-id': id('space-a') });
  const single = async (password = 'SingleSaved!123') => {
    const receipt = await accounts.create(request(), id('class'), { operationId: id('single'), username: '单建学员', password,
      expectedVersion: (await scoped(() => db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } }))).lifecycleVersion }, id('space-a'));
    expect(receipt.state).toBe('completed');
    return operation(id('single'));
  };
  const reset = async (userId: string, name: string, password: string) => {
    const user = await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: userId } }));
    return module.get(TeachingLearnerLifecycleService).password(request(), userId, { operationId: id(name), expectedVersion: user.identitySyncVersion, password }, id('space-a'));
  };
  const writes = () => directoryCalls.filter(call => call.method === 'PUT' || call.method === 'POST' && !call.path.endsWith('/token')).length;
  const unzip = (file: Buffer) => new Promise<Record<string, string>>((resolve, reject) => {
    fromBuffer(file, { lazyEntries: true }, (error, zip) => {
      if (error || !zip) { reject(error ?? new Error('Missing ZIP')); return; }
      const contents: Record<string, string> = {};
      zip.on('error', reject);
      zip.on('end', () => resolve(contents));
      zip.on('entry', entry => zip.openReadStream(entry, (readError, stream) => {
        if (readError || !stream) { reject(readError ?? new Error('Missing ZIP entry')); return; }
        const chunks: Buffer[] = [];
        stream.on('data', chunk => chunks.push(Buffer.from(chunk)));
        stream.on('error', reject);
        stream.on('end', () => { contents[entry.fileName] = Buffer.concat(chunks).toString('utf8'); zip.readEntry(); });
      }));
      zip.readEntry();
    });
  });

  const transferImported = async (originalTeacherManagesTarget: boolean) => {
    await confirm(['转班前别名'], 'TransferPreserved!123'); await drain();
    const row = (await storedBatch()).rows[0];
    const op = await operation(row.identityOperationId!);
    const before = await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: op.targetUserId } }));
    const target = await scoped(() => db.teachingClass.create({ data: { id: id('transfer-target'), name: '转班目标', code: id('target-code'),
      cloudWorkspaceId: id('space-a'), createdByUserId: id('outsider'), expiresAt: new Date('2099-01-01'),
      teachers: { create: [id('outsider'), ...(originalTeacherManagesTarget ? [id('teacher')] : [])].map(userId => ({ userId })) } } }));
    const source = await scoped(() => db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } }));
    const response = await http(app.getHttpServer()).post(`/admin/teaching/classes/${source.id}/learners/${before.id}/transfer`).set(auth('admin')).send({
      targetClassId: target.id, username: '转班后别名', expectedVersion: source.lifecycleVersion, targetExpectedVersion: target.lifecycleVersion,
    });
    expect(response.status).toBeLessThan(300);
    expect(response.body).toMatchObject({ userId: before.id, targetClassId: target.id, username: '转班后别名' });
    const after = await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: before.id } }));
    expect([after.id, after.oidcIssuer, after.oidcSubject, after.loginUsername]).toEqual([before.id, before.oidcIssuer, before.oidcSubject, before.loginUsername]);
    expect(after.credentialVersion).toBeGreaterThan(before.credentialVersion);
    expect((await operation(op.id)).savedEncryptedCredential).toBe(op.savedEncryptedCredential);
    expect(passwordWrites).toHaveLength(0);
    return { op, target };
  };

  it('repeats successful single creation reads after the old TTL without directory writes or identity changes', async () => {
    const op = await single('  =中文🔐_xD800_  ');
    const before = await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: op.targetUserId } }));
    const writeCount = writes();
    const first = await accounts.credential(request(), op.id, id('space-a'));
    expect(first).toMatchObject({ operationId: op.id, userId: op.targetUserId, password: '  =中文🔐_xD800_  ', passwordMeaning: 'platform_last_set' });
    expect(first.passwordSetAt).toBeTruthy();
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'hrtime'] });
    jest.setSystemTime(Date.now() + 901_000);
    try {
      expect(await accounts.credential(request(), op.id, id('space-a'))).toEqual(first);
      expect(await accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).toEqual(first);
      await module.get(PlatformAccountsService).cleanupExpiredCredentials();
      expect(await accounts.credential(request(), op.id, id('space-a'))).toEqual(first);
    } finally { jest.useRealTimers(); }
    expect(writes()).toBe(writeCount);
    expect(await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: op.targetUserId } }))).toEqual(before);
    expect((await operation(op.id)).savedEncryptedCredential).not.toContain(first.password);
    expect((await operation(op.id)).credentialClaimedAt).toBeNull();
    const metadata = await accounts.operation(request(), op.id, id('space-a'));
    expect(JSON.stringify(metadata)).not.toContain(first.password);
    expect(JSON.stringify(metadata)).not.toContain('savedEncryptedCredential');
  });

  it('reads a completed single reset repeatedly and rejects the previous successful value', async () => {
    const op = await single();
    expect((await reset(op.targetUserId, 'reset', 'Replacement!123')).state).toBe('completed');
    expect(passwordWrites).toEqual([{ subject: op.externalSubject, password: 'Replacement!123' }]);
    const count = writes();
    const first = await accounts.credential(request(), id('reset'), id('space-a'));
    expect(first.password).toBe('Replacement!123');
    expect(await accounts.credential(request(), id('reset'), id('space-a'))).toEqual(first);
    expect(await accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).toEqual(first);
    expect((await accounts.credential(request('copartner'), id('reset'), id('space-a'))).password).toBe('Replacement!123');
    await expect(accounts.credential(request(), op.id, id('space-a'))).rejects.toThrow();
    expect(writes()).toBe(count);
  });

  it('does not let a late old completion clear a newer successful saved password', async () => {
    const old = await single();
    await reset(old.targetUserId, 'newer-reset', 'NewerSuccess!123');
    const current = await operation(id('newer-reset'));
    expect(current.savedEncryptedCredential).toBeTruthy();
    await scoped(() => db.$transaction(tx => clearOlderSavedPasswords(tx, old)));
    expect((await operation(current.id)).savedEncryptedCredential).toBe(current.savedEncryptedCredential);
    expect((await accounts.passwordRecord(request(), old.targetUserId, id('space-a'))).password).toBe('NewerSuccess!123');
  });

  it('keeps a known no-write reset rejection from replacing the previous saved value', async () => {
    const op = await single();
    resetModes.set(op.externalSubject!, 'reject');
    await reset(op.targetUserId, 'rejected-reset', 'Rejected!123');
    expect((await operation(id('rejected-reset'))).state).toBe('failed');
    expect((await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: op.targetUserId } }))).credentialVersion).toBeGreaterThan(op.credentialVersion!);
    const count = writes();
    expect((await accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).password).toBe('SingleSaved!123');
    await expect(accounts.credential(request(), id('rejected-reset'), id('space-a'))).rejects.toThrow();
    expect(writes()).toBe(count);
  });

  it('preserves the confirmed saved value through disable and enable without rolling account versions back', async () => {
    const op = await single();
    const lifecycle = module.get(TeachingLearnerLifecycleService);
    const before = await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: op.targetUserId } }));
    await lifecycle.status(request(), op.targetUserId, { operationId: id('disable'), expectedVersion: before.identitySyncVersion, status: 'disabled' }, id('space-a'));
    await expect(accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).rejects.toThrow();
    const disabled = await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: op.targetUserId } }));
    await lifecycle.status(request(), op.targetUserId, { operationId: id('enable'), expectedVersion: disabled.identitySyncVersion, status: 'active' }, id('space-a'));
    const enabled = await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: op.targetUserId } }));
    expect(enabled.credentialVersion).toBeGreaterThan(before.credentialVersion);
    expect(enabled.identitySyncVersion).toBeGreaterThan(disabled.identitySyncVersion);
    const count = writes();
    expect((await accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).password).toBe('SingleSaved!123');
    expect(passwordWrites).toHaveLength(0);
    expect(writes()).toBe(count);
  });

  it('blocks old and candidate values when reset outcome is unknown without retrying the directory write', async () => {
    const op = await single();
    resetModes.set(op.externalSubject!, 'disconnect');
    await reset(op.targetUserId, 'unknown-reset', 'Unknown!123');
    expect((await operation(id('unknown-reset'))).state).toBe('identity_unconfirmed');
    const count = writes();
    await expect(accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).rejects.toThrow();
    await expect(accounts.credential(request(), op.id, id('space-a'))).rejects.toThrow();
    await expect(accounts.credential(request(), id('unknown-reset'), id('space-a'))).rejects.toThrow();
    expect(writes()).toBe(count);
  });

  it('does not fall back when the latest completed password has no saved value', async () => {
    const op = await single();
    await reset(op.targetUserId, 'reset', 'Latest!123');
    await scoped(() => db.identityAccountOperation.update({ where: { id: id('reset') }, data: { savedEncryptedCredential: null, encryptedCredential: null } }));
    await expect(accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).rejects.toThrow();
    await expect(accounts.credential(request(), op.id, id('space-a'))).rejects.toThrow();
  });

  it('keeps a confirmed reset value through finishing failure and expired execution cleanup', async () => {
    const op = await single();
    logoutFailures.add(op.externalSubject!);
    await reset(op.targetUserId, 'finish-retry', 'ConfirmedBeforeFinish!123');
    const unfinished = await operation(id('finish-retry'));
    expect(unfinished.stage).toBe('password_updated');
    expect(unfinished.savedEncryptedCredential).toBeTruthy();
    await expect(accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).rejects.toThrow();
    await scoped(() => db.identityAccountOperation.update({ where: { id: unfinished.id }, data: { credentialExpiresAt: new Date(1), credentialMaterialExpiresAt: new Date(1) } }));
    await module.get(PlatformAccountsService).cleanupExpiredCredentials();
    expect((await operation(unfinished.id)).savedEncryptedCredential).toBe(unfinished.savedEncryptedCredential);
    logoutFailures.delete(op.externalSubject!);
    await module.get(TeachingLearnerLifecycleService).retry(request(), unfinished.id, id('space-a'));
    expect((await operation(unfinished.id)).state).toBe('completed');
    expect((await accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).password).toBe('ConfirmedBeforeFinish!123');
    expect(passwordWrites).toHaveLength(1);
  });

  it('returns identical selected JSON and repeatable XLSX text while keeping ordinary data free of secrets', async () => {
    const password = '=中文🔐  +密碼123!';
    await confirm(['中文甲', '中文乙'], password); await drain();
    const operationIds = (await storedBatch()).rows.map(row => row.identityOperationId!);
    const count = writes();
    const json = await imports.passwordRecords(request(), id('batch'), { operationIds }, id('space-a'));
    expect(json.items.map(row => row.password)).toEqual([password, password]);
    const first = await imports.credentials(request(), id('batch'), { operationIds }, id('space-a'));
    const second = await imports.credentials(request(), id('batch'), { operationIds }, id('space-a'));
    for (const file of [first, second]) {
      const entries = await unzip(file);
      expect(entries['xl/worksheets/sheet1.xml']).toContain(password);
      expect(entries['xl/worksheets/sheet1.xml']).not.toMatch(/<f[ >]/);
      expect(entries['xl/worksheets/sheet1.xml'].match(new RegExp(password.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'))).toHaveLength(2);
    }
    const receipt = await detail();
    const csv = await imports.result(request(), id('batch'), id('space-a'));
    const audits = await scoped(() => db.platformAuditEvent.findMany({ where: { actorUserId: { startsWith: prefix } } }));
    expect(JSON.stringify({ receipt, csv, audits })).not.toContain(password);
    expect(JSON.stringify({ receipt, csv, audits })).not.toMatch(/savedEncryptedCredential|encryptedCredential|requestHash|passwordHash|contentBase64/);
    expect(await imports.passwordRecords(request(), id('batch'), { operationIds }, id('space-a'))).toEqual(json);
    expect((await imports.passwordRecords(request('copartner'), id('batch'), { operationIds }, id('space-a'))).items.map(item => item.password)).toEqual([password, password]);
    expect(Buffer.isBuffer(await imports.credentials(request('copartner'), id('batch'), { operationIds }, id('space-a')))).toBe(true);
    expect(writes()).toBe(count);
  });

  it('retries workbook generation failure as a read with the same password and no reset', async () => {
    await confirm(['下载失败'], 'DownloadRetry!123'); await drain();
    const operationIds = (await storedBatch()).rows.map(row => row.identityOperationId!);
    const count = writes();
    const fail = jest.spyOn(workbook, 'textWorkbook').mockImplementationOnce(() => { throw new Error('controlled workbook failure'); });
    try { await expect(imports.credentials(request(), id('batch'), { operationIds }, id('space-a'))).rejects.toThrow('controlled workbook failure'); }
    finally { fail.mockRestore(); }
    expect(Buffer.isBuffer(await imports.credentials(request(), id('batch'), { operationIds }, id('space-a')))).toBe(true);
    expect((await imports.passwordRecords(request(), id('batch'), { operationIds }, id('space-a'))).items[0].password).toBe('DownloadRetry!123');
    expect(writes()).toBe(count);
  });

  it('rejects an entire selected read when another selected row leaves the current class during validation', async () => {
    await confirm(['并发甲', '并发乙'], 'SelectedOnly!123'); await drain();
    const rows = (await storedBatch()).rows;
    const operationIds = rows.map(row => row.identityOperationId!);
    onIdentityRead = async () => { await scoped(() => db.classEnrollment.updateMany({ where: { userId: rows[1].platformUserId! }, data: { removedAt: new Date() } })); };
    const count = writes();
    const response = await http(app.getHttpServer()).post(`/admin/teaching/imports/${id('batch')}/password-records`).set(auth()).send({ operationIds });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(response.body)).not.toContain('SelectedOnly!123');
    expect(response.body.items).toBeUndefined();
    await expect(imports.credentials(request(), id('batch'), { operationIds }, id('space-a'))).rejects.toThrow();
    expect(writes()).toBe(count);
    for (const operationId of operationIds) expect((await operation(operationId)).credentialClaimedAt).toBeNull();
  });

  it('returns HTTP no-store secret responses repeatedly through both stable-user and operation routes', async () => {
    const op = await single();
    for (const path of [`/admin/teaching/learner-operations/${op.id}/credential`, `/admin/teaching/learners/${op.targetUserId}/password-record`]) {
      for (let read = 0; read < 2; read++) {
        const response = await http(app.getHttpServer()).post(path).set(auth()).send({});
        expect(response.status).toBeLessThan(300);
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.headers.pragma).toBe('no-cache');
        expect(response.body).toMatchObject({ userId: op.targetUserId, password: 'SingleSaved!123', passwordMeaning: 'platform_last_set' });
      }
    }
  });

  it('uses no-store HTTP responses for selected JSON and repeated workbook downloads', async () => {
    await confirm(['HTTP结果'], 'HttpSaved!123'); await drain();
    const operationIds = (await storedBatch()).rows.map(row => row.identityOperationId!);
    const count = writes();
    for (let read = 0; read < 2; read++) {
      const json = await http(app.getHttpServer()).post(`/admin/teaching/imports/${id('batch')}/password-records`).set(auth()).send({ operationIds });
      expect(json.status).toBeLessThan(300);
      expect(json.headers['cache-control']).toBe('no-store');
      expect(json.headers.pragma).toBe('no-cache');
      expect(json.body.items[0]).toMatchObject({ password: 'HttpSaved!123', passwordMeaning: 'platform_last_set' });
      const file = await http(app.getHttpServer()).post(`/admin/teaching/imports/${id('batch')}/credentials`).set(auth()).send({ operationIds });
      expect(file.status).toBe(200);
      expect(file.headers['cache-control']).toBe('no-store');
      expect(file.headers.pragma).toBe('no-cache');
      expect(file.headers['content-type']).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    }
    expect(writes()).toBe(count);
  });

  it('exports exactly 40 selected accounts across multiple sources with current aliases and the latest saved passwords', async () => {
    const { op: transferred, target } = await transferImported(true);
    const classVersion = async () => (await scoped(() => db.teachingClass.findUniqueOrThrow({ where: { id: target.id } }))).lifecycleVersion;
    const manual = await accounts.create(request(), target.id, { operationId: id('export-single'), username: '目标班单建',
      password: 'ReplacedExport!123', expectedVersion: await classVersion() }, id('space-a'));
    expect(manual.state).toBe('completed');
    expect((await reset(manual.userId, 'export-reset', '  =CurrentExport!123  ')).state).toBe('completed');
    const batches = [];
    for (const label of ['甲', '乙']) {
      const names = Array.from({ length: 19 }, (_, index) => `${label}批学员${index + 1}`);
      const operationId = id(`export-${label}`);
      await imports.confirm(request(), target.id, { ...await input(names, `Saved-${label}!123`), operationId, expectedVersion: await classVersion() }, id('space-a'));
      batches.push(operationId);
    }
    await run();
    const imported = [];
    for (const batchId of batches) {
      const batch = await storedBatch(batchId);
      for (const row of batch.rows) imported.push((await operation(row.identityOperationId!)).targetUserId);
    }
    const userIds = [manual.userId, ...imported, transferred.targetUserId];
    const before = writes();
    await teacherPermissions(['module.teaching.access', 'teaching.class.read', 'teaching.learner.password.read']);
    const actorReads = directoryCalls.filter(call => call.path.endsWith(`/users/${id('subject-teacher')}`)).length;
    const path = `/admin/teaching/classes/${target.id}/learners/accounts.xlsx`;
    const readFile = (actor: string) => http(app.getHttpServer()).post(path).set(auth(actor)).send({ userIds })
      .buffer(true).parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(Buffer.from(chunk)));
        response.on('end', () => callback(null, Buffer.concat(chunks)));
      });
    const file = await readFile('teacher');
    expect(file.status).toBe(200);
    expect(file.headers['cache-control']).toBe('no-store');
    expect(file.headers.pragma).toBe('no-cache');
    expect(file.headers['content-type']).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const contents = await unzip(file.body);
    const sheet = contents['xl/worksheets/sheet1.xml'];
    expect(sheet.match(/<row /g)).toHaveLength(41);
    for (const text of ['目标班单建', '甲批学员1', '乙批学员19', '转班后别名', 'TransferPreserved!123', '  =CurrentExport!123  ']) expect(sheet).toContain(text);
    for (const text of ['转班前别名', 'ReplacedExport!123', '<f>']) expect(sheet).not.toContain(text);
    expect(directoryCalls.filter(call => call.path.endsWith(`/users/${id('subject-teacher')}`)).length - actorReads).toBeLessThanOrEqual(4);
    const audit = await scoped(() => db.platformAuditEvent.findFirstOrThrow({ where: { action: 'teaching_class_accounts_download', targetId: target.id } }));
    expect(audit.changes).toMatchObject({ userIds, count: 40 });
    expect(JSON.stringify(audit.changes)).not.toContain('CurrentExport');
    expect((await readFile('admin')).body.equals(file.body)).toBe(true);
    expect(writes()).toBe(before);
  });

  it('rejects a stale or unavailable selection without exporting other selected passwords or resetting them', async () => {
    const { op: transferred } = await transferImported(false);
    const manual = await single();
    const path = `/admin/teaching/classes/${id('class')}/learners/accounts.xlsx`;
    const exportAccounts = (userIds: string[], actor = 'teacher', headers = auth(actor)) =>
      http(app.getHttpServer()).post(path).set(headers).send({ userIds });
    const before = writes();
    expect((await exportAccounts([manual.targetUserId, manual.targetUserId])).status).toBe(400);
    expect((await exportAccounts([manual.targetUserId], 'outsider')).status).toBe(404);
    expect((await exportAccounts([manual.targetUserId], 'admin', { ...auth('admin'), 'x-cloud-workspace-id': id('space-b') })).status).toBe(404);
    const stale = await exportAccounts([manual.targetUserId, transferred.targetUserId]);
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'CLASS_ACCOUNT_EXPORT_UNAVAILABLE', items: [{ userId: transferred.targetUserId }] });
    expect(JSON.stringify(stale.body)).not.toContain('SingleSaved!');
    identities.get(manual.externalSubject!)!.serviceAccountClientId = 'protected-account';
    expect((await exportAccounts([manual.targetUserId])).status).toBe(409);
    delete identities.get(manual.externalSubject!)!.serviceAccountClientId;
    await scoped(() => db.platformUser.update({ where: { id: manual.targetUserId }, data: { identityActiveOperationId: manual.id } }));
    const pending = await exportAccounts([manual.targetUserId]);
    expect(pending.body.items).toEqual([{ userId: manual.targetUserId, message: '账号操作尚未完成，请先核验原操作。' }]);
    await scoped(async () => {
      await db.platformUser.update({ where: { id: manual.targetUserId }, data: { identityActiveOperationId: null } });
      await db.identityAccountOperation.update({ where: { id: manual.id }, data: { savedEncryptedCredential: null, encryptedCredential: null } });
    });
    const missing = await exportAccounts([manual.targetUserId]);
    expect(missing.status).toBe(409);
    expect(missing.body.items[0].message).toContain('没有可读取的保存密码');
    await scoped(() => db.classTeacher.deleteMany({ where: { classId: id('class'), userId: id('copartner') } }));
    expect((await exportAccounts([manual.targetUserId], 'copartner')).status).toBe(404);
    await teacherPermissions(['module.teaching.access', 'teaching.class.read', 'teaching.learner.reset_password']);
    expect((await exportAccounts([manual.targetUserId])).status).toBe(404);
    expect(writes()).toBe(before);
    const user = await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: manual.targetUserId } }));
    const removed = await module.get(TeachingLearnerLifecycleService).deleteAccount(request('admin'), user.id,
      { operationId: id('export-delete'), expectedVersion: user.identitySyncVersion }, id('space-a'));
    expect(removed.state).toBe('completed');
    const deleted = await exportAccounts([manual.targetUserId], 'admin');
    expect(deleted.status).toBe(409);
    expect(deleted.body.items[0].message).toContain('不在可读取范围');
  });

  it('checks class authority again when a binding is lost while the directory is being read', async () => {
    const manual = await single();
    onIdentityRead = async () => {
      await scoped(() => db.classTeacher.deleteMany({ where: { classId: id('class'), userId: id('copartner') } }));
    };
    const response = await http(app.getHttpServer()).post(`/admin/teaching/classes/${id('class')}/learners/accounts.xlsx`)
      .set(auth('copartner')).send({ userIds: [manual.targetUserId] });
    expect(response.status).toBe(404);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(JSON.stringify(response.body)).not.toContain('SingleSaved!');
    expect(await scoped(() => db.platformAuditEvent.count({ where: { action: 'teaching_class_accounts_download', targetId: id('class') } }))).toBe(0);
  });

  it.each(['reject', 'disconnect', 'no-subject'] as const)('does not treat %s directory creation as a successful saved value', async mode => {
    createMode = mode;
    const receipt = await accounts.create(request(), id('class'), { operationId: id('failed-create'), username: '未确认创建', password: 'CandidateOnly!123',
      expectedVersion: (await scoped(() => db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } }))).lifecycleVersion }, id('space-a'));
    expect(receipt.state).not.toBe('completed');
    const op = await operation(id('failed-create'));
    expect(op.savedEncryptedCredential).toBeNull();
    const count = writes();
    await expect(accounts.credential(request(), op.id, id('space-a'))).rejects.toThrow();
    await expect(accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).rejects.toThrow();
    expect(writes()).toBe(count);
  });

  it('allows current managing teachers and administrators to read another setter saved learner password', async () => {
    const op = await single();
    const count = writes();
    for (const actor of ['copartner', 'admin']) {
      expect((await accounts.credential(request(actor), op.id, id('space-a'))).password).toBe('SingleSaved!123');
      expect((await accounts.passwordRecord(request(actor), op.targetUserId, id('space-a'))).password).toBe('SingleSaved!123');
    }
    await expect(accounts.credential(request('outsider'), op.id, id('space-a'))).rejects.toThrow();
    await expect(accounts.passwordRecord(request('outsider'), op.targetUserId, id('space-a'))).rejects.toThrow();
    const profile = await http(app.getHttpServer()).get(`/admin/teaching/learners/${op.targetUserId}`).set(auth('copartner'));
    expect(profile.status).toBe(200);
    const shared = await http(app.getHttpServer()).post(`/admin/teaching/learners/${op.targetUserId}/password-record`).set(auth('copartner')).send({});
    expect(shared.status).toBeLessThan(300);
    expect(shared.body.password).toBe('SingleSaved!123');
    expect(writes()).toBe(count);
  });

  it('allows the independent password read permission without creating or resetting learners', async () => {
    await confirm(['只读密码'], 'SingleSaved!123'); await drain();
    const row = (await storedBatch()).rows[0];
    const op = await operation(row.identityOperationId!);
    await teacherPermissions(['module.teaching.access', 'teaching.class.read', 'teaching.learner.password.read']);
    const count = writes();
    expect((await accounts.credential(request(), op.id, id('space-a'))).password).toBe('SingleSaved!123');
    expect((await accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).password).toBe('SingleSaved!123');
    expect((await accounts.operation(request(), op.id, id('space-a'))).allowedActions.viewPassword).toBe(true);
    const operationIds = [op.id];
    expect((await imports.passwordRecords(request(), id('batch'), { operationIds }, id('space-a'))).items[0].password).toBe('SingleSaved!123');
    expect(Buffer.isBuffer(await imports.credentials(request(), id('batch'), { operationIds }, id('space-a')))).toBe(true);
    expect((await detail()).items![0].credentialAvailable).toBe(true);
    await expect(reset(op.targetUserId, 'unauthorized-reset', 'MustNotSet!123')).rejects.toThrow();
    expect(passwordWrites).toHaveLength(0);
    expect(writes()).toBe(count);
  });

  it('keeps reset without password-read locally forbidden and does not silently grant the key to custom roles', async () => {
    await confirm(['独立查看权限'], 'ReadPermission!123'); await drain();
    const row = (await storedBatch()).rows[0];
    const op = await operation(row.identityOperationId!);
    const oldPermissions = ['module.teaching.access', 'teaching.class.read', 'teaching.class.manage', 'iam.user.create_learner', 'teaching.learner.reset_password'];
    await teacherPermissions(oldPermissions);
    await module.get(PlatformAccessService).ensurePresetRoles();
    const savedPermissions = await scoped(() => db.platformRolePermission.findMany({ where: { roleId: id('custom-teacher-role') } }));
    expect(savedPermissions.map(row => row.permission).sort()).toEqual([...oldPermissions].sort());
    const profile = await http(app.getHttpServer()).get(`/admin/teaching/learners/${op.targetUserId}`).set(auth());
    expect(profile.status).toBe(200);
    const createForbidden = await http(app.getHttpServer()).post(`/admin/teaching/learner-operations/${op.id}/credential`).set(auth()).send({});
    expect(createForbidden.status).toBe(403);
    expect(createForbidden.body.code).toBe('PASSWORD_READ_FORBIDDEN');
    const metadata = await accounts.operation(request(), op.id, id('space-a'));
    expect(metadata.credentialAvailable).toBe(false);
    expect(metadata.credentialState).toBe('forbidden');
    expect(metadata.passwordSetAt).toEqual(op.passwordSetAt);
    const importMetadata = await detail();
    expect(importMetadata.items![0].credentialState).toBe('forbidden');
    expect(importMetadata.items![0].credentialAvailable).toBe(false);
    const operationIds = [op.id];
    for (const suffix of ['password-records', 'credentials']) {
      const rejected = await http(app.getHttpServer()).post(`/admin/teaching/imports/${id('batch')}/${suffix}`).set(auth()).send({ operationIds });
      expect(rejected.status).toBe(403);
      expect(rejected.body.code).toBe('PASSWORD_READ_FORBIDDEN');
      expect(JSON.stringify(rejected.body)).not.toContain('ReadPermission!123');
    }
    await reset(op.targetUserId, 'reset', 'PermissionReset!123');
    expect((await operation(id('reset'))).state).toBe('completed');
    await expect(accounts.credential(request(), id('reset'), id('space-a'))).rejects.toThrow();
    const resetForbidden = await http(app.getHttpServer()).post(`/admin/teaching/learners/${op.targetUserId}/password-record`).set(auth()).send({});
    expect(resetForbidden.status).toBe(403);
    expect(resetForbidden.body.code).toBe('PASSWORD_READ_FORBIDDEN');
    expect((await http(app.getHttpServer()).get(`/admin/teaching/learners/${op.targetUserId}`).set(auth())).status).toBe(200);
  });

  it.each(['other_class', 'wrong_workspace', 'inactive_actor'] as const)('keeps %s failures distinct from password-only permission denial', async change => {
    const op = await single();
    if (change === 'other_class') await scoped(async () => {
      await db.classEnrollment.updateMany({ where: { userId: op.targetUserId }, data: { removedAt: new Date() } });
      await db.teachingClass.create({ data: { id: id('other-class'), name: '其他班', code: id('other-code'), cloudWorkspaceId: id('space-a'), createdByUserId: id('outsider'),
        expiresAt: new Date('2099-01-01'), teachers: { create: { userId: id('outsider') } } } });
      await db.classEnrollment.create({ data: { classId: id('other-class'), userId: op.targetUserId, username: '转入学员', normalizedUsername: '转入学员' } });
    });
    if (change === 'inactive_actor') await scoped(() => db.platformUser.update({ where: { id: id('teacher') }, data: { status: 'disabled', accessBlockReasons: ['manual_disabled'] } }));
    const headers = { ...auth(), ...(change === 'wrong_workspace' ? { 'x-cloud-workspace-id': id('space-b') } : {}) };
    const response = await http(app.getHttpServer()).post(`/admin/teaching/learners/${op.targetUserId}/password-record`).set(headers).send({});
    expect([401, 403, 404]).toContain(response.status);
    expect(response.body.code).not.toBe('PASSWORD_READ_FORBIDDEN');
    expect(JSON.stringify(response.body)).not.toContain('SingleSaved!123');
  });

  it('reads the same saved value under the current class and alias after an authorized transfer', async () => {
    const { op, target } = await transferImported(true);
    const count = writes();
    const response = await http(app.getHttpServer()).post(`/admin/teaching/learners/${op.targetUserId}/password-record`).set(auth()).send({});
    expect(response.status).toBeLessThan(300);
    expect(response.body).toMatchObject({ userId: op.targetUserId, operationId: op.id, username: '转班后别名', classId: target.id,
      className: target.name, classCode: target.code, password: 'TransferPreserved!123', passwordMeaning: 'platform_last_set' });
    expect(response.body.passwordSetAt).toBe(op.passwordSetAt!.toISOString());
    expect(writes()).toBe(count);
  });

  it('rejects the original recipient after transfer when only the old class remains authorized', async () => {
    const { op } = await transferImported(false);
    const response = await http(app.getHttpServer()).post(`/admin/teaching/learners/${op.targetUserId}/password-record`).set(auth()).send({});
    expect([403, 404]).toContain(response.status);
    expect(response.body.code).not.toBe('PASSWORD_READ_FORBIDDEN');
    expect(JSON.stringify(response.body)).not.toContain('TransferPreserved!123');
  });

  it('allows the authorized new class teacher to read the existing saved password after transfer', async () => {
    const { op } = await transferImported(false);
    const profile = await http(app.getHttpServer()).get(`/admin/teaching/learners/${op.targetUserId}`).set(auth('outsider'));
    expect(profile.status).toBe(200);
    const response = await http(app.getHttpServer()).post(`/admin/teaching/learners/${op.targetUserId}/password-record`).set(auth('outsider')).send({});
    expect(response.status).toBeLessThan(300);
    expect(response.body).toMatchObject({ password: 'TransferPreserved!123', username: '转班后别名' });
  });

  it('keeps original operation and import password reads bound to the source class after transfer', async () => {
    const { op } = await transferImported(true);
    const operationIds = [op.id];
    const count = writes();
    const original = await http(app.getHttpServer()).post(`/admin/teaching/learner-operations/${op.id}/credential`).set(auth()).send({});
    expect(original.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(original.body)).not.toContain('TransferPreserved!123');
    await expect(imports.passwordRecords(request(), id('batch'), { operationIds }, id('space-a'))).rejects.toThrow();
    await expect(imports.credentials(request(), id('batch'), { operationIds }, id('space-a'))).rejects.toThrow();
    expect((await accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).username).toBe('转班后别名');
    expect(writes()).toBe(count);
  });

  it.each(['removed', 'expired', 'disabled', 'protected', 'revoked', 'unbound', 'directory_disabled', 'directory_protected'] as const)('rejects saved reads after %s changes', async change => {
    const op = await single();
    await scoped(async () => {
      if (change === 'removed') await db.classEnrollment.updateMany({ where: { userId: op.targetUserId }, data: { removedAt: new Date() } });
      if (change === 'expired') await db.teachingClass.update({ where: { id: id('class') }, data: { expiresAt: new Date(1) } });
      if (change === 'disabled') await db.platformUser.update({ where: { id: op.targetUserId }, data: { status: 'disabled', accessBlockReasons: ['manual_disabled'] } });
      if (change === 'protected') await db.userRoleAssignment.create({ data: { id: id('privileged'), userId: op.targetUserId, roleId: 'role-platform-admin', scopeType: 'platform', scopeId: '' } });
      if (change === 'revoked') await db.userRoleAssignment.deleteMany({ where: { userId: id('teacher') } });
      if (change === 'unbound') await db.classTeacher.deleteMany({ where: { classId: id('class'), userId: id('teacher') } });
      if (change === 'directory_disabled') identities.get(op.externalSubject!)!.enabled = false;
      if (change === 'directory_protected') identities.get(op.externalSubject!)!.serviceAccountClientId = 'protected-service';
    });
    const count = writes();
    await expect(accounts.credential(request(), op.id, id('space-a'))).rejects.toThrow();
    await expect(accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).rejects.toThrow();
    expect(writes()).toBe(count);
  });

  it('stops reading after account deletion while preserving the stable tombstone and original operation', async () => {
    const op = await single();
    const user = await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: op.targetUserId } }));
    const deleted = await module.get(TeachingLearnerLifecycleService).deleteAccount(request(), user.id, { operationId: id('delete'), expectedVersion: user.identitySyncVersion }, id('space-a'));
    expect(deleted.state).toBe('completed');
    const tombstone = await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: user.id } }));
    expect(tombstone.accountDeletedAt).toBeTruthy();
    expect([tombstone.id, tombstone.oidcIssuer, tombstone.oidcSubject]).toEqual([user.id, user.oidcIssuer, user.oidcSubject]);
    const count = writes();
    await expect(accounts.credential(request(), op.id, id('space-a'))).rejects.toThrow();
    await expect(accounts.passwordRecord(request(), user.id, id('space-a'))).rejects.toThrow();
    expect((await operation(op.id)).targetUserId).toBe(user.id);
    expect(writes()).toBe(count);
  });

  it('keeps workspace and subject immutable and rejects a wrong workspace or changed directory identity', async () => {
    const op = await single();
    await expect(scoped(() => db.platformUser.update({ where: { id: op.targetUserId }, data: { cloudWorkspaceId: id('space-b') } }))).rejects.toThrow('immutable');
    await expect(scoped(() => db.platformUser.update({ where: { id: op.targetUserId }, data: { oidcSubject: 'changed-subject' } }))).rejects.toThrow();
    await expect(accounts.credential(request(), op.id, id('space-b'))).rejects.toThrow();
    identities.get(op.externalSubject!)!.username = 'changed-directory-username';
    const count = writes();
    await expect(accounts.credential(request(), op.id, id('space-a'))).rejects.toThrow();
    await expect(accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).rejects.toThrow();
    expect(writes()).toBe(count);
  });

  it('rechecks authorization after a slow directory read', async () => {
    const op = await single();
    onIdentityRead = async () => { await scoped(() => db.userRoleAssignment.deleteMany({ where: { userId: id('teacher') } })); };
    await expect(accounts.credential(request(), op.id, id('space-a'))).rejects.toThrow();
  });

  it('fails corrupt ciphertext reads without changing the password or emitting the candidate', async () => {
    const op = await single();
    await scoped(() => db.identityAccountOperation.update({ where: { id: op.id }, data: { savedEncryptedCredential: 'broken.envelope.value' } }));
    const count = writes();
    const response = await http(app.getHttpServer()).post(`/admin/teaching/learners/${op.targetUserId}/password-record`).set(auth()).send({});
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(response.body)).not.toMatch(/SingleSaved!123|broken.envelope.value/);
    expect(JSON.stringify(response.body)).not.toContain('重新发起密码重置');
    expect(writes()).toBe(count);
  });

  it('saves completed staff creation and reset values for repeated administrator reads', async () => {
    const platform = module.get(PlatformAccountsService);
    const receipt = await platform.create(request('admin'), { operationId: id('staff-create'), username: id('new-staff'), displayName: '新工作人员',
      password: 'StaffInitial!123', cloudWorkspaceId: id('space-a'), roles: [{ roleKey: 'range_author', scopeType: 'workspace', scopeId: id('space-a') }] });
    expect(receipt.state).toBe('completed');
    const op = await operation(id('staff-create'));
    const first = await platform.credential(request('admin'), op.id);
    expect(first.password).toBe('StaffInitial!123');
    expect(await platform.passwordRecord(request('admin'), op.targetUserId)).toEqual(first);
    expect(await platform.credential(request('admin'), op.id)).toEqual(first);
    expect((await platform.password(request('admin'), op.targetUserId, { operationId: id('staff-reset'), password: 'StaffReplacement!123' })).state).toBe('completed');
    const count = writes();
    const latest = await platform.passwordRecord(request('admin'), op.targetUserId);
    expect(latest.password).toBe('StaffReplacement!123');
    expect(await platform.credential(request('admin'), id('staff-reset'))).toEqual(latest);
    await expect(platform.credential(request('admin'), op.id)).rejects.toThrow();
    await expect(platform.passwordRecord(request(), op.targetUserId)).rejects.toThrow();
    await scoped(() => db.userRoleAssignment.update({ where: { id: id('grant-copartner') }, data: { roleId: 'role-platform-admin', scopeType: 'platform', scopeId: '' } }));
    await expect(platform.credential(request('copartner'), id('staff-reset'))).rejects.toThrow();
    const nonLearner = await http(app.getHttpServer()).post(`/admin/teaching/learners/${op.targetUserId}/password-record`).set(auth('admin')).send({});
    expect(nonLearner.status).toBe(404);
    expect(JSON.stringify(nonLearner.body)).not.toContain('StaffReplacement!123');
    expect(writes()).toBe(count);
  });

  it('allows current scoped password readers across teacher and global learner password sources', async () => {
    const { op, target } = await transferImported(true);
    const accepted = await http(app.getHttpServer()).post(`/admin/identity/accounts/${op.targetUserId}/password`).set(auth('admin')).send({
      operationId: id('global-learner-reset'), password: 'GlobalLearnerReset!123',
    });
    expect(accepted.status).toBeLessThan(300);
    expect(accepted.body.state).toBe('completed');
    const resetOperation = await operation(id('global-learner-reset'));
    expect(resetOperation.type).toBe('password');
    expect(passwordWrites).toEqual([{ subject: op.externalSubject, password: 'GlobalLearnerReset!123' }]);
    const count = writes();
    for (const path of [`/admin/identity/operations/${resetOperation.id}/credential`, `/admin/identity/accounts/${op.targetUserId}/password-record`, `/admin/teaching/learners/${op.targetUserId}/password-record`]) {
      const response = await http(app.getHttpServer()).post(path).set(auth('admin')).send({});
      expect(response.status).toBeLessThan(300);
      expect(response.body).toMatchObject({ operationId: resetOperation.id, userId: op.targetUserId, username: '转班后别名',
        classId: target.id, className: target.name, classCode: target.code, password: 'GlobalLearnerReset!123', passwordMeaning: 'platform_last_set' });
    }
    const teacher = await http(app.getHttpServer()).post(`/admin/teaching/learners/${op.targetUserId}/password-record`).set(auth()).send({});
    expect(teacher.status).toBeLessThan(300);
    expect(teacher.body.password).toBe('GlobalLearnerReset!123');
    await scoped(() => db.userRoleAssignment.update({ where: { id: id('grant-copartner') }, data: { roleId: 'role-platform-admin', scopeType: 'platform', scopeId: '' } }));
    for (const path of [`/admin/identity/accounts/${op.targetUserId}/password-record`, `/admin/teaching/learners/${op.targetUserId}/password-record`]) {
      const otherAdmin = await http(app.getHttpServer()).post(path).set(auth('copartner')).send({});
      expect(otherAdmin.status).toBeLessThan(300);
      expect(otherAdmin.body.password).toBe('GlobalLearnerReset!123');
    }
    expect(writes()).toBe(count);
  });

  it('reads the latest global reset value through the existing unchanged-class import context', async () => {
    await confirm(['同班全局重置'], 'ImportedBeforeGlobal!123'); await drain();
    const row = (await storedBatch()).rows[0];
    const platform = module.get(PlatformAccountsService);
    expect((await platform.password(request('admin'), row.platformUserId!, { operationId: id('same-class-global-reset'), password: 'SameClassGlobal!123' })).state).toBe('completed');
    const count = writes();
    const receipt = await detail();
    expect(receipt.items![0].credentialAvailable).toBe(true);
    expect(receipt.allowedActions.claimCredentials).toBe(true);
    expect(receipt.items![0].deliveryOperationId).toBe(id('same-class-global-reset'));
    const staleSelection = { operationIds: [row.identityOperationId!] };
    await expect(imports.passwordRecords(request(), id('batch'), staleSelection, id('space-a'))).rejects.toThrow();
    await expect(imports.credentials(request(), id('batch'), staleSelection, id('space-a'))).rejects.toThrow();
    const operationIds = [id('same-class-global-reset')];
    expect((await imports.passwordRecords(request(), id('batch'), { operationIds }, id('space-a'))).items[0].password).toBe('SameClassGlobal!123');
    expect((await unzip(await imports.credentials(request(), id('batch'), { operationIds }, id('space-a'))))['xl/worksheets/sheet1.xml']).toContain('SameClassGlobal!123');
    expect((await accounts.passwordRecord(request('admin'), row.platformUserId!, id('space-a'))).password).toBe('SameClassGlobal!123');
    expect(writes()).toBe(count);
  });

  it('converts only a live old completed value once and preserves unknown historical setting time', async () => {
    const op = await single();
    const expiry = new Date(Date.now() + 120_000);
    await scoped(() => db.identityAccountOperation.update({ where: { id: op.id }, data: { savedEncryptedCredential: null, passwordSetAt: null,
      encryptedCredential: encryptIdentityCredential(learnerCreateCredentialContext(op.id, op.targetUserId, expiry), 'LegacyLive!123'),
      credentialExpiresAt: expiry, credentialMaterialExpiresAt: expiry, credentialReadyAt: new Date(), credentialClaimedAt: null } }));
    const count = writes();
    await module.get(PlatformAccountsService).cleanupExpiredCredentials();
    const migrated = (await operation(op.id)).savedEncryptedCredential;
    expect(migrated).toBeTruthy();
    await module.get(PlatformAccountsService).cleanupExpiredCredentials();
    expect((await operation(op.id)).savedEncryptedCredential).toBe(migrated);
    const first = await accounts.credential(request(), op.id, id('space-a'));
    expect(first).toMatchObject({ password: 'LegacyLive!123', passwordSetAt: null });
    const saved = (await operation(op.id)).savedEncryptedCredential;
    expect(saved).toBeTruthy();
    expect(await accounts.credential(request(), op.id, id('space-a'))).toEqual(first);
    expect((await operation(op.id)).savedEncryptedCredential).toBe(saved);
    expect(writes()).toBe(count);
  });

  it.each(['claimed', 'expired', 'cleared', 'accepted'] as const)('does not revive %s old execution or delivery material', async state => {
    const op = await single();
    const expiry = state === 'expired' ? new Date(1) : new Date(Date.now() + 120_000);
    await scoped(() => db.identityAccountOperation.update({ where: { id: op.id }, data: { savedEncryptedCredential: null, passwordSetAt: null,
      encryptedCredential: state === 'cleared' ? null : encryptIdentityCredential(learnerCreateCredentialContext(op.id, op.targetUserId, expiry), 'NotProven!123'),
      credentialExpiresAt: expiry, credentialMaterialExpiresAt: expiry, credentialReadyAt: state === 'accepted' ? null : new Date(),
      credentialClaimedAt: state === 'claimed' ? new Date() : null, ...(state === 'accepted' ? { state: 'queued', stage: 'intent' } : {}) } }));
    const count = writes();
    await expect(accounts.credential(request(), op.id, id('space-a'))).rejects.toThrow();
    expect((await operation(op.id)).savedEncryptedCredential).toBeNull();
    expect(writes()).toBe(count);
  });
});
});

describe('ui01-bulk-password-reset-postgres', () => {
jest.setTimeout(60000);

const databaseUrl = process.env.UI01_TEST_DATABASE_URL;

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
    if (url.pathname !== '/ui01_password_test' || !['localhost', '127.0.0.1', '::1', 'r12-postgres', 'teaching-ci-postgres'].includes(url.hostname)) {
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
});
