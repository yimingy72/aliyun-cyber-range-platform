import { HttpException, type INestApplication } from '@nestjs/common';
import http from 'supertest';
import { ADMIN_REPOSITORY } from '../src/admin/admin.repository';
import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { OidcJwtVerifier } from '../src/admin/oidc-jwt-verifier';
import { OidcPrincipalResolver } from '../src/admin/oidc-principal-resolver';
import { configureApp } from '../src/bootstrap/configure-app';
import { TeachingDurableImportsController } from '../src/teaching/teaching-durable-imports.controller';
import { Test, type TestingModule } from '@nestjs/testing';
import { once } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { fromBuffer } from 'yauzl';
import { KeycloakIdentityService } from '../src/auth/keycloak-identity.service';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import { runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { PrismaService } from '../src/database/prisma.service';
import { TeachingLegacyImportReconciliationService } from '../src/identity/legacy-import-reconciliation.service';
import { learnerTechnicalUsername } from '../src/identity/learner-identity';
import { KeycloakAccountProvisioner } from '../src/identity/keycloak-account-provisioner';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingLearnerAccountsService } from '../src/teaching/teaching-learner-accounts.service';
import { TeachingLearnerLifecycleService } from '../src/teaching/teaching-learner-lifecycle.service';
import { TeachingImportPreviewService } from '../src/teaching/teaching-import-preview.service';
import { TeachingDurableImportsService } from '../src/teaching/teaching-durable-imports.service';
import { TeachingImportsWorkerService } from '../src/teaching/teaching-imports-worker.service';
import { TeachingImportCredentialRecoveryController } from '../src/teaching/teaching-import-credential-recovery.controller';
import { TeachingImportCredentialRecoveryService } from '../src/teaching/teaching-import-credential-recovery.service';
import * as workbook from '../src/teaching/text-workbook';
import * as audit from '../src/authorization/platform-audit';

jest.setTimeout(60000);

const databaseUrl = process.env.R12_TEST_DATABASE_URL;
(databaseUrl ? describe : describe.skip)('R1.2 durable imports against isolated PostgreSQL and HTTP directory faults', () => {
  let db: PrismaService;
  let module: TestingModule;
  let app: INestApplication;
  let imports: TeachingDurableImportsService;
  let accounts: TeachingLearnerAccountsService;
  let legacy: TeachingLegacyImportReconciliationService;
  let recovery: TeachingImportCredentialRecoveryService;
  let classes: TeachingClassService;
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
  const retry = async (actor = 'teacher') => imports.retry(request(actor), id('batch'), { expectedRevision: (await detail(actor)).revision }, id('space-a'));
  const drain = async (count = 5) => { for (let index = 0; index < count; index++) await run(); };
  const createCount = () => directoryCalls.filter(call => call.method === 'POST' && call.path.endsWith('/users')).length;

  const legacyFixture = async (identityVersion = 1, stableTarget = true) => scoped(async () => {
    const subject = id('legacy-subject');
    const targetUserId = stableTarget ? id('legacy-target') : null;
    identities.set(subject, { id: subject, username: learnerTechnicalUsername(targetUserId ?? id('unproven-target')), firstName: '历史学员', enabled: true });
    await db.importBatch.create({ data: { id: id('legacy'), identityVersion, actorUserId: id('teacher'), cloudWorkspaceId: id('space-a'), rows: { create: {
      id: id('legacy-row'), operationKey: id('legacy-key'), lineNumber: 2, username: '历史学员', displayName: '历史学员', classId: id('class'), action: 'create', status: 'pending', externalSubject: subject, platformUserId: targetUserId,
    } } } });
    await db.identityProvisioning.create({ data: { id: id('legacy-provision'), operationKey: id('legacy-key'), username: '历史学员', externalSubject: subject, platformUserId: targetUserId, phase: 'identity_unconfirmed' } });
    return { subject, targetUserId };
  });

  const expireCreatedCredentials = async (names?: string[]) => {
    await confirm(names); await drain();
    const rows = (await storedBatch()).rows;
    await scoped(() => db.identityAccountOperation.updateMany({ where: { id: { in: rows.map(row => row.identityOperationId!) } }, data: { credentialExpiresAt: new Date(1), encryptedCredential: null } }));
    return rows;
  };
  const recoveryInput = async (actor = 'teacher', mode: 'expired_unclaimed' | 'delivery_lost' = 'expired_unclaimed', operationId = id('recovery')) => {
    const candidates = await recovery.candidates(request(actor), id('batch'), { mode, page: '1', pageSize: '500' }, id('space-a'));
    return { operationId, mode, confirmPasswordReplacement: true as const, items: candidates.items.filter(item => item.eligible).map(item => ({ rowId: item.rowId,
      sourceOperationId: item.sourceOperationId, expectedCredentialVersion: item.expectedCredentialVersion, expectedIdentityVersion: item.expectedIdentityVersion })) };
  };
  const recoveryDetail = (actor = 'teacher', recoveryId = id('recovery')) => recovery.detail(request(actor), id('batch'), recoveryId, {}, id('space-a'));
  const teacherPermissions = async (permissions: string[]) => scoped(async () => {
    await db.platformRole.create({ data: { id: id('custom-teacher-role'), key: id('custom-teacher-role'), name: '本测试受限教师', description: 'R12 credential permission isolation',
      permissions: { create: permissions.map(permission => ({ permission })) } } });
    await db.userRoleAssignment.update({ where: { id: id('grant-teacher') }, data: { roleId: id('custom-teacher-role') } });
  });

  const waitForAuthorizationWaiter = async (relation: string, mode: string) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const [locks] = await scoped(() => db.$queryRaw<Array<{ waiting: number }>>`SELECT count(*)::int AS waiting FROM pg_locks
        WHERE NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND relation = (SELECT oid FROM pg_class WHERE relname = ${relation} AND relnamespace = current_schema()::regnamespace)
          AND mode = ${mode}`);
      if (locks.waiting > 0) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('The competing authorized mutation did not reach the PostgreSQL lock queue');
  };

  beforeAll(async () => {
    if (!['localhost', '127.0.0.1', '::1', 'r12-postgres'].includes(new URL(databaseUrl!).hostname)) throw new Error('Requires isolated local R1.2 PostgreSQL');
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
    module = await Test.createTestingModule({ controllers: [TeachingDurableImportsController, TeachingImportCredentialRecoveryController], providers: [AdminAuthGuard, OidcPrincipalResolver, TeachingClassService, TeachingLearnerAccountsService, TeachingLearnerLifecycleService,
      TeachingImportPreviewService, TeachingDurableImportsService, TeachingImportsWorkerService, TeachingLegacyImportReconciliationService, TeachingImportCredentialRecoveryService,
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
    legacy = module.get(TeachingLegacyImportReconciliationService);
    recovery = module.get(TeachingImportCredentialRecoveryService);
    classes = module.get(TeachingClassService);
    worker = module.get(TeachingImportsWorkerService);
  });

  beforeEach(async () => scoped(async () => {
    prefix = `r12-${randomUUID().slice(0, 12)}`;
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
    await db.platformUser.deleteMany({ where: { id: { in: userIds } } });
    await db.platformRolePermission.deleteMany({ where: { roleId: { startsWith: prefix } } });
    await db.platformRole.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.cloudWorkspace.deleteMany({ where: { id: { startsWith: prefix } } });
  }));
  afterAll(async () => { await app?.close(); await db?.$disconnect(); await new Promise<void>(resolve => server?.close(() => resolve())); process.env = env; });

  it('durably accepts before any directory create and returns one batch for concurrent identical confirmations', async () => {
    const payload = await input();
    const attempts = await Promise.allSettled([imports.confirm(request(), id('class'), payload, id('space-a')), imports.confirm(request(), id('class'), payload, id('space-a'))]);
    expect(attempts.some(attempt => attempt.status === 'fulfilled')).toBe(true);
    for (const attempt of attempts) {
      if (attempt.status === 'fulfilled') expect(attempt.value.id).toBe(id('batch'));
      else {
        expect(attempt.reason).toBeInstanceOf(HttpException);
        expect((attempt.reason as HttpException).getResponse()).toMatchObject({ accepted: true, operationId: id('batch') });
      }
    }
    expect(createCount()).toBe(0);
    const batch = await storedBatch();
    expect(batch.rows).toHaveLength(2);
    const receipt = await detail();
    expect(receipt.initiator).toEqual({ id: id('teacher'), name: id('teacher') });
    expect(receipt.confirmationRequest).toEqual({ expectedVersion: payload.expectedVersion, filename: payload.filename, createLineNumbers: [2, 3], skipLineNumbers: [] });
    expect(receipt.items!.map(row => row.credentialRecipient)).toEqual([{ id: id('teacher'), name: id('teacher') }, { id: id('teacher'), name: id('teacher') }]);
    expect(new Set(batch.rows.map(row => row.platformUserId)).size).toBe(2);
    expect(new Set(batch.rows.map(row => row.identityOperationId)).size).toBe(2);
    expect(await scoped(() => db.identityAccountOperation.count({ where: { actorUserId: id('teacher') } }))).toBe(2);
    await expect(imports.confirm(request(), id('class'), { ...payload, contentBase64: Buffer.from('用户名,初始密码\n其他学员,').toString('base64'), createLineNumbers: [2] }, id('space-a'))).rejects.toThrow();
  });

  it('finishes every row after its own enrollment changes class version and never reruns completed work', async () => {
    const before = (await input()).expectedVersion;
    await confirm();
    await drain();
    const batch = await detail();
    expect(batch.summary).toMatchObject({ created: 2, pending: 0, failed: 0, unknown: 0, credentialAvailable: 2 });
    expect(createCount()).toBe(2);
    expect(new Set(createdInputs.map(input => input.credentials[0].value)).size).toBe(2);
    const target = await scoped(() => db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } }));
    expect(target.lifecycleVersion).toBeGreaterThan(before);
    const stored = await storedBatch();
    const facts = await Promise.all(stored.rows.map(row => scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: row.platformUserId! } }))));
    await Promise.all([run(), run()]); await retry(); await drain();
    expect(createCount()).toBe(2);
    const after = await Promise.all(facts.map(user => scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: user.id } }))));
    expect(after.map(user => [user.id, user.oidcIssuer, user.oidcSubject, user.loginUsername, user.cloudWorkspaceId])).toEqual(facts.map(user => [user.id, user.oidcIssuer, user.oidcSubject, user.loginUsername, user.cloudWorkspaceId]));
  });

  it('permits only one external create under concurrent workers and repeated original-operation retry', async () => {
    await confirm(['并发学员']);
    const otherWorker = new TeachingImportsWorkerService(db, accounts, module.get(TeachingLearnerLifecycleService));
    await Promise.all([run(), scoped(() => otherWorker.runOnce()), run()]);
    await drain();
    const row = (await storedBatch()).rows[0];
    await expect(accounts.retry(request(), row.identityOperationId!, id('space-a'))).rejects.toThrow();
    expect((await operation(row.identityOperationId!)).state).toBe('completed');
    expect(createCount()).toBe(1);
    expect(await scoped(() => db.classEnrollment.count({ where: { classId: id('class') } }))).toBe(1);
  });

  it.each(['revoke', 'disable', 'expire', 'workspace'] as const)('retains accepted child operations when %s prevents new directory writes', async change => {
    await confirm(['待执行学员']);
    const accepted = await storedBatch();
    await scoped(async () => {
      if (change === 'revoke') await db.userRoleAssignment.update({ where: { id: id('grant-teacher') }, data: { status: 'revoked' } });
      if (change === 'disable') await db.platformUser.update({ where: { id: id('teacher') }, data: { status: 'disabled' } });
      if (change === 'expire') await db.teachingClass.update({ where: { id: id('class') }, data: { expiresAt: new Date(1) } });
      if (change === 'workspace') {
        await expect(db.platformUser.update({ where: { id: id('teacher') }, data: { cloudWorkspaceId: id('space-b') } })).rejects.toThrow('Teaching workspace binding is immutable');
        await db.workspaceMembership.deleteMany({ where: { userId: id('teacher'), cloudWorkspaceId: id('space-a') } });
      }
    });
    await drain();
    expect(createCount()).toBe(0);
    expect((await storedBatch()).rows[0].identityOperationId).toBe(accepted.rows[0].identityOperationId);
    expect((await operation(accepted.rows[0].identityOperationId!)).state).not.toBe('completed');
    expect((await detail('admin')).items!).toHaveLength(1);
  });

  it('blocks deletion while an accepted child has no enrollment and keeps the original batch reachable', async () => {
    await confirm(['尚未入班']);
    expect(await scoped(() => db.classEnrollment.count({ where: { classId: id('class') } }))).toBe(0);
    await expect(classes.remove(request().adminUser, id('class'), id('space-a'), request())).rejects.toThrow();
    expect((await detail()).items!).toHaveLength(1);
    await drain();
    expect((await detail()).summary.created).toBe(1);
  });

  it.each(['unavailable', 'disconnect', 'no-subject'] as const)('does not repost an uncertain %s creation after retries and a fresh worker', async mode => {
    await confirm(['未知学员']); createMode = mode;
    await run();
    const row = (await storedBatch()).rows[0];
    expect((await operation(row.identityOperationId!)).state).toBe('identity_unconfirmed');
    createMode = 'normal';
    await retry('admin'); await drain();
    await expect(accounts.retry(request('admin'), row.identityOperationId!, id('space-a'))).rejects.toThrow();
    expect(createCount()).toBe(1);
    expect(directoryCalls.some(call => call.path.includes('username='))).toBe(false);
    expect(await scoped(() => db.platformUser.findUnique({ where: { id: row.platformUserId! } }))).toBeNull();
  });

  it('resumes the same identity after a real PostgreSQL deferred commit failure without a second create', async () => {
    await confirm(['提交故障']);
    const row = (await storedBatch()).rows[0];
    const triggerName = id('reject_commit').replace(/-/g, '_');
    await scoped(() => db.$executeRawUnsafe(`CREATE FUNCTION "${triggerName}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'R12 controlled commit failure'; END; $$`));
    try {
      await scoped(() => db.$executeRawUnsafe(`CREATE CONSTRAINT TRIGGER "${triggerName}" AFTER INSERT ON "PlatformUser" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.id = '${row.platformUserId}') EXECUTE FUNCTION "${triggerName}"()`));
      await run();
      const failed = await operation(row.identityOperationId!);
      expect(failed.externalSubject).toBeTruthy();
      expect(failed.state).not.toBe('completed');
      expect(await scoped(() => db.platformUser.findUnique({ where: { id: row.platformUserId! } }))).toBeNull();
      expect(createCount()).toBe(1);
    } finally {
      await scoped(() => db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}" ON "PlatformUser"`));
      await scoped(() => db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "${triggerName}"()`));
    }
    const original = await operation(row.identityOperationId!);
    await retry(); await drain();
    const local = await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: row.platformUserId! } }));
    expect(local.oidcSubject).toBe(original.externalSubject);
    expect((await operation(row.identityOperationId!)).state).toBe('completed');
    expect(createCount()).toBe(1);
  });

  it('stops only rows that have not started while keeping the inflight receipt and completed identity', async () => {
    await confirm(); createMode = 'hold';
    const entered = new Promise<void>(resolve => { enteredCreate = resolve; });
    const running = run(); await entered;
    try {
      const current = await detail();
      const stopping = imports.stop(request(), id('batch'), { expectedRevision: current.revision }, id('space-a'));
      createMode = 'normal'; heldResponse!.statusCode = 201; heldResponse!.end('{}');
      await stopping;
    } finally {
      if (!heldResponse!.writableEnded) { createMode = 'normal'; heldResponse!.statusCode = 201; heldResponse!.end('{}'); }
    }
    await running; await drain();
    const final = await detail();
    expect(final.summary).toMatchObject({ created: 1, stopped: 1 });
    expect(createCount()).toBe(1);
    await retry(); await drain();
    expect(createCount()).toBe(1);
  });

  it('does not allow an expired lease or late old execution to create a second identity', async () => {
    await confirm(['旧执行回执']); createMode = 'hold';
    const entered = new Promise<void>(resolve => { enteredCreate = resolve; });
    const oldRun = run(); await entered;
    const row = (await storedBatch()).rows[0];
    const active = await operation(row.identityOperationId!);
    try {
      await scoped(() => db.identityAccountOperation.update({ where: { id: active.id }, data: { executionToken: 'newer-execution-token', leaseExpiresAt: new Date(1) } }));
    } finally {
      createMode = 'normal'; heldResponse!.statusCode = 201; heldResponse!.end('{}');
    }
    await oldRun;
    const fenced = await operation(active.id);
    expect(fenced.executionToken).toBe('newer-execution-token');
    expect(fenced.externalSubject).toBeTruthy();
    expect(await scoped(() => db.platformUser.findUnique({ where: { id: row.platformUserId! } }))).toBeNull();
    await drain();
    expect(createCount()).toBe(1);
    const current = await operation(active.id);
    expect(current.state).toBe('completed');
    expect(current.externalSubject).toBe([...identities.values()].find(identity => identity.username === createdInputs[0].username)!.id);
  });

  it('retries a known uncreated validation failure through its original row and stable target identity', async () => {
    await confirm(['策略失败']); createMode = 'reject'; await run();
    const row = (await storedBatch()).rows[0];
    const rejected = await operation(row.identityOperationId!);
    expect(rejected.state).toBe('failed');
    expect(rejected.externalSubject).toBeNull();
    createMode = 'normal';
    await imports.renewCredential(request(), id('batch'), row.id, { expectedUpdatedAt: rejected.updatedAt.toISOString(), password: 'CorrectedPolicy!123' }, id('space-a'));
    await retry(); await drain();
    const recovered = await operation(row.identityOperationId!);
    expect(recovered.state).toBe('completed');
    expect(recovered.targetUserId).toBe(rejected.targetUserId);
    expect(createCount()).toBe(2);
    expect(createdInputs[1].credentials[0].value).toBe('CorrectedPolicy!123');
  });

  it('renews expired queued credentials for the recovery recipient without changing the original actor or target', async () => {
    await confirm(['排队过期']);
    const row = (await storedBatch()).rows[0];
    const accepted = await operation(row.identityOperationId!);
    await scoped(() => db.identityAccountOperation.update({ where: { id: accepted.id }, data: { credentialExpiresAt: new Date(1), encryptedCredential: null } }));
    await run();
    expect(createCount()).toBe(0);
    const expired = await operation(accepted.id);
    await imports.renewCredential(request('admin'), id('batch'), row.id, { expectedUpdatedAt: expired.updatedAt.toISOString(), password: 'RecoveredQueued!123' }, id('space-a'));
    await drain();
    const recovered = await operation(accepted.id);
    expect([recovered.id, recovered.actorUserId, recovered.targetUserId, recovered.requestHash]).toEqual([accepted.id, accepted.actorUserId, accepted.targetUserId, accepted.requestHash]);
    expect(recovered.credentialVersion).toBeGreaterThan(accepted.credentialVersion!);
    expect(recovered.requestData).toMatchObject({ recoveryActorUserId: id('admin'), credentialActorUserId: id('admin') });
    const recoveredReceipt = await detail('admin');
    expect(recoveredReceipt.initiator).toEqual({ id: id('teacher'), name: id('teacher') });
    expect(recoveredReceipt.items![0].credentialRecipient).toEqual({ id: id('admin'), name: id('admin') });
    await expect(imports.credentials(request(), id('batch'), { operationIds: [accepted.id] }, id('space-a'))).rejects.toThrow();
    expect(Buffer.isBuffer(await imports.credentials(request('admin'), id('batch'), { operationIds: [accepted.id] }, id('space-a')))).toBe(true);
  });

  it('keeps a co-teacher able to inspect progress while forbidding other recipients from claiming old secrets', async () => {
    await confirm(['本人接收']); await drain();
    const row = (await storedBatch()).rows[0];
    expect((await detail('copartner')).summary.created).toBe(1);
    for (const actor of ['copartner', 'admin']) await expect(imports.credentials(request(actor), id('batch'), { operationIds: [row.identityOperationId!] }, id('space-a'))).rejects.toThrow();
    expect((await operation(row.identityOperationId!)).credentialClaimedAt).toBeNull();
    expect((await operation(row.identityOperationId!)).actorUserId).toBe(id('teacher'));
  });

  it.each(['promotion', 'disabled', 'version', 'expired', 'directory-protected', 'moved-class'] as const)('rejects the entire claim when a selected learner becomes %s', async change => {
    await confirm(); await drain();
    const rows = (await storedBatch()).rows;
    const victim = rows[1];
    const op = await operation(victim.identityOperationId!);
    await scoped(async () => {
      if (change === 'promotion') await db.userRoleAssignment.create({ data: { id: randomUUID(), userId: victim.platformUserId!, roleId: 'role-platform-admin', scopeType: 'platform', scopeId: '' } });
      if (change === 'disabled') await db.platformUser.update({ where: { id: victim.platformUserId! }, data: { status: 'disabled' } });
      if (change === 'version') await db.platformUser.update({ where: { id: victim.platformUserId! }, data: { credentialVersion: { increment: 1 } } });
      if (change === 'expired') await db.identityAccountOperation.update({ where: { id: op.id }, data: { credentialExpiresAt: new Date(1) } });
      if (change === 'directory-protected') identities.get(op.externalSubject!)!.serviceAccountClientId = 'protected-service';
      if (change === 'moved-class') {
        await db.teachingClass.create({ data: { id: id('moved-class'), name: '转入班', cloudWorkspaceId: id('space-a'), createdByUserId: id('teacher'), expiresAt: new Date('2099-01-01'), teachers: { create: { userId: id('teacher') } } } });
        const source = await db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } });
        const target = await db.teachingClass.findUniqueOrThrow({ where: { id: id('moved-class') } });
        await classes.transferLearner(request().adminUser, source.id, victim.platformUserId!, { targetClassId: target.id, expectedVersion: source.lifecycleVersion, targetExpectedVersion: target.lifecycleVersion }, id('space-a'), request());
      }
    });
    const beforeClaim = await Promise.all(rows.map(row => operation(row.identityOperationId!)));
    await expect(imports.credentials(request(), id('batch'), { operationIds: rows.map(row => row.identityOperationId!) }, id('space-a'))).rejects.toThrow();
    for (const before of beforeClaim) {
      const current = await operation(before.id);
      expect(current.credentialClaimedAt).toBe(before.credentialClaimedAt);
      expect(current.encryptedCredential).toBe(before.encryptedCredential);
    }
  });

  it('consumes all selected credentials once, preserves formula-leading Unicode passwords as XLSX text, and survives a lost response as claimed', async () => {
    const password = '=中文🔐  +密碼123!';
    await confirm(['中文甲', '中文乙'], password); await drain();
    const rows = (await storedBatch()).rows;
    expect(createdInputs.map(value => value.credentials[0].value)).toEqual([password, password]);
    const file = await imports.credentials(request(), id('batch'), { operationIds: rows.map(row => row.identityOperationId!) }, id('space-a'));
    expect(Buffer.isBuffer(file)).toBe(true);
    const entries = await new Promise<Record<string, string>>((resolve, reject) => {
      fromBuffer(file, { lazyEntries: true }, (error, zip) => {
        if (error || !zip) { reject(error ?? new Error('Missing ZIP')); return; }
        const contents: Record<string, string> = {};
        zip.on('error', reject);
        zip.on('end', () => resolve(contents));
        zip.on('entry', entry => zip.openReadStream(entry, (readError, stream) => {
          if (readError || !stream) { reject(readError ?? new Error('Missing ZIP entry stream')); return; }
          const chunks: Buffer[] = [];
          stream.on('data', chunk => chunks.push(chunk));
          stream.on('error', reject);
          stream.on('end', () => { contents[entry.fileName] = Buffer.concat(chunks).toString('utf8'); zip.readEntry(); });
        }));
        zip.readEntry();
      });
    });
    expect(entries['xl/worksheets/sheet1.xml']).toContain(password);
    expect(entries['xl/worksheets/sheet1.xml']).not.toMatch(/<f[ >]/);
    const after = await detail();
    expect(after.items!.map(row => row.credentialState)).toEqual(['claimed', 'claimed']);
    await expect(imports.credentials(request(), id('batch'), { operationIds: rows.map(row => row.identityOperationId!) }, id('space-a'))).rejects.toThrow();
    expect(createdInputs).toHaveLength(2);
  });

  it('keeps ordinary results and audit free of credentials and escapes CSV formulas without changing usernames', async () => {
    const password = 'OrdinaryResultSecret!123';
    await scoped(() => db.teachingClass.update({ where: { id: id('class') }, data: { name: '=HYPERLINK("bad")' } }));
    await confirm(['中文结果'], password); await drain();
    const receipt = await detail();
    const csv = await imports.result(request(), id('batch'), id('space-a'));
    const audits = await scoped(() => db.platformAuditEvent.findMany({ where: { actorUserId: { startsWith: prefix } } }));
    expect(csv).toContain('中文结果');
    expect(csv).toContain("'=HYPERLINK");
    expect(JSON.stringify({ receipt, csv, audits })).not.toMatch(/OrdinaryResultSecret|encryptedCredential|requestHash|passwordHash|contentBase64|r12-directory-secret/);
    const op = await operation((await storedBatch()).rows[0].identityOperationId!);
    expect(csv).not.toContain(op.externalSubject!);
    expect(JSON.stringify(receipt)).not.toContain(op.externalSubject!);
  });

  it.each([0, 1])('never consumes legacy identityVersion %s rows or rewrites their historical identity facts', async identityVersion => {
    await scoped(async () => {
      await db.importBatch.create({ data: { id: id('legacy'), identityVersion, actorUserId: id('teacher'), cloudWorkspaceId: id('space-a'), rows: { create: {
        id: id('legacy-row'), operationKey: id('legacy-key'), lineNumber: 2, username: '旧学员', displayName: '旧学员', classId: id('class'), action: 'create', status: 'pending', externalSubject: id('old-subject'), platformUserId: id('old-user'),
      } } } });
      await db.identityProvisioning.create({ data: { id: id('legacy-provision'), operationKey: id('legacy-key'), username: '旧学员', externalSubject: id('old-subject'), platformUserId: id('old-user'), phase: 'identity_unconfirmed' } });
    });
    const before = await scoped(() => db.importBatch.findUniqueOrThrow({ where: { id: id('legacy') }, include: { rows: true } }));
    const provision = await scoped(() => db.identityProvisioning.findUniqueOrThrow({ where: { id: id('legacy-provision') } }));
    await confirm(['新批次']); await drain();
    expect(await scoped(() => db.importBatch.findUniqueOrThrow({ where: { id: id('legacy') }, include: { rows: true } }))).toEqual(before);
    expect(await scoped(() => db.identityProvisioning.findUniqueOrThrow({ where: { id: provision.id } }))).toEqual(provision);
    expect(createCount()).toBe(1);
  });


  it('uses only the original subject for explicit reconciliation and rejects protected or mismatched identities', async () => {
    await confirm(['原身份核验']); createMode = 'disconnect'; await run();
    const row = (await storedBatch()).rows[0];
    const unknown = await operation(row.identityOperationId!);
    const original = [...identities.values()].find(identity => identity.username === createdInputs[0].username)!;
    await expect(imports.renewCredential(request('admin'), id('batch'), row.id, { expectedUpdatedAt: unknown.updatedAt.toISOString() }, id('space-a'))).rejects.toThrow();
    await expect(accounts.reconcile(request('admin'), unknown.id, { subject: id('subject-admin'), expectedUpdatedAt: unknown.updatedAt.toISOString() }, id('space-a'))).rejects.toThrow();
    original.serviceAccountClientId = 'protected-service';
    await expect(accounts.reconcile(request('admin'), unknown.id, { subject: original.id, expectedUpdatedAt: unknown.updatedAt.toISOString() }, id('space-a'))).rejects.toThrow();
    delete original.serviceAccountClientId;
    createMode = 'normal';
    await accounts.reconcile(request('admin'), unknown.id, { subject: original.id, expectedUpdatedAt: unknown.updatedAt.toISOString() }, id('space-a'));
    await drain();
    const completed = await operation(unknown.id);
    expect(completed.state).toBe('completed');
    expect(completed.externalSubject).toBe(original.id);
    expect(completed.targetUserId).toBe(unknown.targetUserId);
    expect(completed.credentialVersion).toBe(0);
    expect(completed.encryptedCredential).toBeNull();
    expect(createCount()).toBe(1);
    const local = await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: row.platformUserId! } }));
    expect([local.oidcIssuer, local.oidcSubject, local.cloudWorkspaceId]).toEqual([issuer(), original.id, id('space-a')]);
  });

  it('retains complete summary and physical row order while serving a long batch through pages', async () => {
    const names = Array.from({ length: 60 }, (_, index) => `长名单${String(index).padStart(3, '0')}`);
    await confirm(names);
    expect(createCount()).toBe(0);
    const before = await imports.detail(request(), id('batch'), { page: '2', pageSize: '25' }, id('space-a'));
    expect(before.summary.total).toBe(60);
    expect(before.items!).toHaveLength(25);
    expect(before.items![0].lineNumber).toBe(27);
    await drain(3);
    const final = await detail();
    expect(final.summary.created).toBe(60);
    expect(final.total).toBe(60);
    expect(final.items!).toHaveLength(25);
    expect(createCount()).toBe(60);
    const listed = await imports.list(request(), { classId: id('class') }, id('space-a'));
    expect(listed).toMatchObject({ total: 1, items: [{ id: id('batch'), summary: final.summary, status: final.status }] });
    expect(listed.items[0]).not.toHaveProperty('items');
    expect((await imports.list(request(), { classId: id('absent') }, id('space-a'))).items).toEqual([]);
  });


  it('preserves the directory receipt when authorization changes during creation and resumes as the authorized recovery actor', async () => {
    await confirm(['在途撤权']);
    const row = (await storedBatch()).rows[0];
    onIdentityRead = async () => { await scoped(() => db.userRoleAssignment.update({ where: { id: id('grant-teacher') }, data: { status: 'revoked' } })); };
    await run();
    const interrupted = await operation(row.identityOperationId!);
    expect(interrupted.externalSubject).toBeTruthy();
    expect(interrupted.state).not.toBe('completed');
    expect(await scoped(() => db.platformUser.findUnique({ where: { id: row.platformUserId! } }))).toBeNull();
    onIdentityRead = undefined;
    await retry('admin'); await drain();
    const final = await operation(row.identityOperationId!);
    expect(final.state).toBe('completed');
    expect([final.externalSubject, final.actorUserId, final.targetUserId]).toEqual([interrupted.externalSubject, id('teacher'), interrupted.targetUserId]);
    expect(final.requestData).toMatchObject({ recoveryActorUserId: id('admin'), credentialActorUserId: id('teacher') });
    await expect(imports.credentials(request('admin'), id('batch'), { operationIds: [final.id] }, id('space-a'))).rejects.toThrow();
    expect(createCount()).toBe(1);
  });


  it('never claims an operation was unaccepted while an identical concurrent confirmation can still commit', async () => {
    const payload = await input(['迟到原名单']);
    policyFault = true;
    const entered = new Promise<void>(resolve => { enterPolicy = resolve; });
    const first = imports.confirm(request(), id('class'), payload, id('space-a'));
    await entered;
    let error: unknown;
    try {
      await imports.confirm(request(), id('class'), payload, id('space-a'));
    } catch (value) {
      error = value;
    } finally {
      policyFault = false;
      heldPolicyResponse!.statusCode = 200;
      heldPolicyResponse!.end(JSON.stringify({ realm: 'r12', passwordPolicy: '' }));
    }
    await first;
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getResponse()).not.toMatchObject({ accepted: false });
    expect((await storedBatch()).rows[0].username).toBe('迟到原名单');
    expect(createCount()).toBe(0);
  });


  it('returns HTTP202 before execution and serves protected progress, CSV and one-time XLSX with no-store', async () => {
    const payload = await input(['HTTP学员'], 'HttpSecret!123');
    const auth = { authorization: 'Bearer teacher.fixture.signature', 'x-cloud-workspace-id': id('space-a') };
    const response = await http(app.getHttpServer()).post(`/admin/teaching/classes/${id('class')}/imports`).set(auth).send(payload);
    expect(response.status).toBe(202);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toMatchObject({ id: id('batch'), accepted: true, operationId: id('batch') });
    expect(createCount()).toBe(0);
    const hidden = await http(app.getHttpServer()).get(`/admin/teaching/imports/${id('batch')}`).set({ ...auth, authorization: 'Bearer outsider.fixture.signature' });
    expect([403, 404]).toContain(hidden.status);
    expect(JSON.stringify(hidden.body)).not.toContain('HTTP学员');
    await drain();
    const progress = await http(app.getHttpServer()).get(`/admin/teaching/imports/${id('batch')}`).set(auth);
    expect(progress.status).toBe(200);
    expect(progress.headers['cache-control']).toBe('no-store');
    expect(JSON.stringify(progress.body)).not.toContain('HttpSecret!123');
    const result = await http(app.getHttpServer()).get(`/admin/teaching/imports/${id('batch')}/result`).set(auth);
    expect(result.status).toBe(200);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.headers['content-type']).toMatch(/^text\/csv/);
    expect(result.text).not.toContain('HttpSecret!123');
    const operationIds = (await storedBatch()).rows.map(row => row.identityOperationId!);
    const credentials = await http(app.getHttpServer()).post(`/admin/teaching/imports/${id('batch')}/credentials`).set(auth).send({ operationIds });
    expect(credentials.status).toBe(200);
    expect(credentials.headers['cache-control']).toBe('no-store');
    expect(credentials.headers['content-type']).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const repeated = await http(app.getHttpServer()).post(`/admin/teaching/imports/${id('batch')}/credentials`).set(auth).send({ operationIds });
    expect(repeated.status).toBe(409);
    expect(repeated.headers['cache-control']).toBe('no-store');
  });


  it('fences an expired confirmation lease so a late validator cannot prepare a second child operation', async () => {
    const payload = await input(['验证租约学员']);
    policyFault = true;
    const entered = new Promise<void>(resolve => { enterPolicy = resolve; });
    const first = imports.confirm(request(), id('class'), payload, id('space-a')).catch(error => error);
    await entered;
    const original = await storedBatch();
    await scoped(() => db.importBatch.update({ where: { id: id('batch') }, data: { confirmationLeaseExpiresAt: new Date(1) } }));
    policyFault = false;
    try {
      expect((await imports.confirm(request(), id('class'), payload, id('space-a'))).id).toBe(original.id);
    } finally {
      heldPolicyResponse!.statusCode = 200;
      heldPolicyResponse!.end(JSON.stringify({ realm: 'r12', passwordPolicy: '' }));
    }
    const oldResult = await first;
    if (oldResult instanceof HttpException) expect(oldResult.getResponse()).toMatchObject({ accepted: true, operationId: original.id });
    else expect(oldResult.id).toBe(original.id);
    const accepted = await storedBatch();
    expect(accepted.confirmationState).toBe('accepted');
    expect(accepted.rows).toHaveLength(1);
    expect(await scoped(() => db.identityAccountOperation.count({ where: { actorUserId: id('teacher') } }))).toBe(1);
    expect(createCount()).toBe(0);
  });

  it('makes a confirmed rejection terminal and does not reread policy or prepare identities for that operation ID', async () => {
    const payload = await input(['拒绝后不迟到']);
    policyFault = true; policyReadCount = 1;
    const failed = await imports.confirm(request(), id('class'), payload, id('space-a')).catch(error => error);
    expect(failed).toBeInstanceOf(HttpException);
    expect(failed.getResponse()).toMatchObject({ accepted: false, operationId: id('batch') });
    const reads = policyReadCount;
    policyFault = false;
    const repeated = await imports.confirm(request(), id('class'), payload, id('space-a')).catch(error => error);
    expect(repeated).toBeInstanceOf(HttpException);
    expect(repeated.getResponse()).toMatchObject({ accepted: false });
    expect(policyReadCount).toBe(reads);
    expect((await storedBatch()).confirmationState).toBe('rejected');
    expect((await storedBatch()).rows).toHaveLength(0);
    expect(await scoped(() => db.identityAccountOperation.count({ where: { actorUserId: id('teacher') } }))).toBe(0);
    expect(createCount()).toBe(0);
  });

  it('stops validation before child preparation and rejects the original late confirmation permanently', async () => {
    const payload = await input(['停止验证']);
    policyFault = true;
    const entered = new Promise<void>(resolve => { enterPolicy = resolve; });
    const first = imports.confirm(request(), id('class'), payload, id('space-a')).catch(error => error);
    await entered;
    try {
      const current = await detail();
      expect(current.status).toBe('confirming');
      await imports.stop(request(), id('batch'), { expectedRevision: current.revision }, id('space-a'));
    } finally {
      policyFault = false;
      heldPolicyResponse!.statusCode = 200;
      heldPolicyResponse!.end(JSON.stringify({ realm: 'r12', passwordPolicy: '' }));
    }
    const rejected = await first;
    expect(rejected).toBeInstanceOf(HttpException);
    expect(rejected.getResponse()).toMatchObject({ accepted: false });
    expect((await storedBatch()).rows).toHaveLength(0);
    expect((await storedBatch()).confirmationState).toBe('rejected');
    await drain();
    expect(createCount()).toBe(0);
  });


  it('reconciles a legacy unknown row into its original stable user and subject without directory creation or password writes', async () => {
    const original = await legacyFixture();
    const before = await legacy.detail(request('admin'), id('legacy'), id('legacy-key'), id('space-a'));
    const result = await legacy.reconcile(request('admin'), id('legacy'), id('legacy-key'), { expectedSnapshot: before.expectedSnapshot, subject: original.subject, issuer: issuer() }, id('space-a'));
    expect(result.status).toBe('completed');
    const user = await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: original.targetUserId! } }));
    expect([user.id, user.oidcIssuer, user.oidcSubject, user.cloudWorkspaceId]).toEqual([original.targetUserId, issuer(), original.subject, id('space-a')]);
    const stored = await scoped(() => db.importRow.findUniqueOrThrow({ where: { id: id('legacy-row') } }));
    expect([stored.platformUserId, stored.externalSubject, stored.status]).toEqual([original.targetUserId, original.subject, 'completed']);
    const op = await operation(stored.identityOperationId!);
    expect(op).toMatchObject({ actorUserId: id('teacher'), targetUserId: original.targetUserId, externalSubject: original.subject, credentialVersion: 0, encryptedCredential: null });
    expect(createCount()).toBe(0);
    expect(directoryCalls.some(call => ['POST', 'PUT', 'DELETE'].includes(call.method) && call.path !== '/token')).toBe(false);
    await expect(legacy.reconcile(request('admin'), id('legacy'), id('legacy-key'), { expectedSnapshot: before.expectedSnapshot, subject: original.subject, issuer: issuer() }, id('space-a'))).rejects.toThrow();
    expect(await scoped(() => db.classEnrollment.count({ where: { userId: user.id, removedAt: null } }))).toBe(1);
  });

  it('exposes an old v0 row missing stable identity facts as blocked and never guesses a same-name user', async () => {
    const original = await legacyFixture(0, false);
    const view = await legacy.detail(request('admin'), id('legacy'), id('legacy-key'), id('space-a'));
    expect(view.platformUserId).toBeNull();
    expect(view.blockedReason).toBeTruthy();
    expect(view.allowedActions.reconcile).toBe(false);
    await expect(legacy.reconcile(request('admin'), id('legacy'), id('legacy-key'), { expectedSnapshot: view.expectedSnapshot, subject: original.subject, issuer: issuer() }, id('space-a'))).rejects.toThrow();
    expect((await legacy.list(request('admin'), { classId: id('class') }, id('space-a'))).total).toBe(1);
    expect(await scoped(() => db.identityAccountOperation.count({ where: { actorUserId: id('teacher') } }))).toBe(0);
    expect(createCount()).toBe(0);
    expect(directoryCalls.some(call => call.path.includes('username='))).toBe(false);
  });

  it('refuses a protected directory identity when reconciling legacy facts without preparing a local operation', async () => {
    const original = await legacyFixture();
    identities.get(original.subject)!.serviceAccountClientId = 'protected-service';
    const view = await legacy.detail(request('admin'), id('legacy'), id('legacy-key'), id('space-a'));
    await expect(legacy.reconcile(request('admin'), id('legacy'), id('legacy-key'), { expectedSnapshot: view.expectedSnapshot, subject: original.subject, issuer: issuer() }, id('space-a'))).rejects.toThrow();
    expect(await scoped(() => db.platformUser.findUnique({ where: { id: original.targetUserId! } }))).toBeNull();
    expect(await scoped(() => db.identityAccountOperation.count({ where: { actorUserId: id('teacher') } }))).toBe(0);
    expect((await scoped(() => db.identityProvisioning.findUniqueOrThrow({ where: { operationKey: id('legacy-key') } }))).phase).toBe('identity_unconfirmed');
    expect(createCount()).toBe(0);
  });

  it('requires administrator scope, original subject and issuer, and a current legacy snapshot', async () => {
    const original = await legacyFixture();
    const view = await legacy.detail(request('admin'), id('legacy'), id('legacy-key'), id('space-a'));
    await expect(legacy.detail(request(), id('legacy'), id('legacy-key'), id('space-a'))).rejects.toThrow();
    await expect(legacy.detail(request('admin'), id('legacy'), id('legacy-key'), id('space-b'))).rejects.toThrow();
    await expect(legacy.reconcile(request('admin'), id('legacy'), id('legacy-key'), { expectedSnapshot: view.expectedSnapshot, subject: id('subject-admin'), issuer: issuer() }, id('space-a'))).rejects.toThrow();
    await expect(legacy.reconcile(request('admin'), id('legacy'), id('legacy-key'), { expectedSnapshot: view.expectedSnapshot, subject: original.subject, issuer: 'http://foreign.invalid' }, id('space-a'))).rejects.toThrow();
    await scoped(() => db.teachingClass.update({ where: { id: id('class') }, data: { name: '班级已修改' } }));
    await expect(legacy.reconcile(request('admin'), id('legacy'), id('legacy-key'), { expectedSnapshot: view.expectedSnapshot, subject: original.subject, issuer: issuer() }, id('space-a'))).rejects.toThrow();
    expect(createCount()).toBe(0);
    expect(await scoped(() => db.identityAccountOperation.count({ where: { actorUserId: id('teacher') } }))).toBe(0);
  });


  it.each([
    { name: 'short maximum', policy: 'length(8) and maxLength(12)', min: 8, max: 12, digits: 0, lower: 0, upper: 0, special: 0 },
    { name: 'all classes at exact maximum', policy: 'length(12) and maxLength(12) and digits(4) and lowerCase(3) and upperCase(3) and specialChars(2)', min: 12, max: 12, digits: 4, lower: 3, upper: 3, special: 2 },
    { name: 'many special characters', policy: 'length(16) and maxLength(20) and specialChars(12)', min: 16, max: 20, digits: 0, lower: 0, upper: 0, special: 12 },
  ])('generates distinct actual credentials satisfying $name before accepting and setting them', async rule => {
    policyText = rule.policy;
    await confirm(); await drain();
    expect((await detail()).summary.created).toBe(2);
    const passwords = createdInputs.map(value => value.credentials[0].value);
    expect(new Set(passwords).size).toBe(2);
    for (const password of passwords) {
      expect(password.length).toBeGreaterThanOrEqual(rule.min);
      expect(password.length).toBeLessThanOrEqual(rule.max);
      expect((password.match(/[0-9]/g) ?? []).length).toBeGreaterThanOrEqual(rule.digits);
      expect((password.match(/[a-z]/g) ?? []).length).toBeGreaterThanOrEqual(rule.lower);
      expect((password.match(/[A-Z]/g) ?? []).length).toBeGreaterThanOrEqual(rule.upper);
      expect((password.match(/[^a-zA-Z0-9]/g) ?? []).length).toBeGreaterThanOrEqual(rule.special);
    }
  });

  it.each(['length(12) and maxLength(8)', 'maxLength(8) and digits(3) and lowerCase(3) and upperCase(3)'])('rejects the impossible random-credential policy %s without child operations or directory writes', async policy => {
    policyText = policy;
    const error = await confirm(['无法生成']).catch(value => value);
    expect(error).toBeInstanceOf(HttpException);
    expect(error.getResponse()).toMatchObject({ accepted: false });
    expect((await storedBatch()).rows).toHaveLength(0);
    expect(await scoped(() => db.identityAccountOperation.count({ where: { actorUserId: id('teacher') } }))).toBe(0);
    expect(createCount()).toBe(0);
  });


  it('rolls back every prepared child, row and intent audit when a bulk confirmation transaction fails at commit', async () => {
    const triggerName = id('reject_bulk_commit').replace(/-/g, '_');
    await scoped(() => db.$executeRawUnsafe(`CREATE FUNCTION "${triggerName}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'R12 controlled bulk confirmation failure'; END; $$`));
    try {
      await scoped(() => db.$executeRawUnsafe(`CREATE CONSTRAINT TRIGGER "${triggerName}" AFTER INSERT ON "ImportRow" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW."batchId" = '${id('batch')}') EXECUTE FUNCTION "${triggerName}"()`));
      await expect(confirm(['事务甲', '事务乙'])).rejects.toThrow();
      const batch = await storedBatch();
      expect(batch.confirmationState).toBe('rejected');
      expect(batch.rows).toHaveLength(0);
      expect(await scoped(() => db.identityAccountOperation.count({ where: { actorUserId: id('teacher') } }))).toBe(0);
      expect(await scoped(() => db.platformAuditEvent.count({ where: { actorUserId: id('teacher'), action: { in: ['teaching_learner_create_intent', 'teaching_import_confirm'] } } }))).toBe(0);
      expect(createCount()).toBe(0);
    } finally {
      await scoped(() => db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}" ON "ImportRow"`));
      await scoped(() => db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "${triggerName}"()`));
    }
  });

  it.each(['queued', 'failed'])('rechecks a %s name reservation introduced after preview before preparing a bulk import', async state => {
    onPolicyRead = async count => {
      if (count !== 2) return;
      await scoped(() => db.identityAccountOperation.create({ data: { id: id('racing-op'), actorUserId: id('teacher'), targetUserId: id('racing-target'), type: 'learner_create',
        requestHash: 'controlled-racing-request', requestData: { classId: id('class'), normalizedUsername: '预检竞争' }, issuer: issuer(), state,
        ...(state === 'failed' ? { externalSubject: id('written-subject'), stage: 'identity_created' } : {}) } }));
    };
    const error = await confirm(['预检竞争']).catch(value => value);
    expect(error).toBeInstanceOf(HttpException);
    expect(error.getResponse()).toMatchObject({ accepted: false, code: 'IMPORT_RECHECK_REQUIRED' });
    expect((await storedBatch()).rows).toHaveLength(0);
    const remaining = await scoped(() => db.identityAccountOperation.findMany({ where: { actorUserId: id('teacher') }, select: { id: true } }));
    expect(remaining).toEqual([{ id: id('racing-op') }]);
    expect(createCount()).toBe(0);
  });

  it.each(['stopped', 'unknown', 'known_failed'] as const)('uses the actual v2 child outcome %s when previewing the original username again', async outcome => {
    const payload = await input(['重新导入']);
    await imports.confirm(request(), id('class'), payload, id('space-a'));
    if (outcome === 'stopped') await imports.stop(request(), id('batch'), { expectedRevision: (await detail()).revision }, id('space-a'));
    else { createMode = outcome === 'unknown' ? 'unavailable' : 'reject'; await run(); }
    const originalRow = (await storedBatch()).rows[0];
    expect(originalRow.status).toBe('pending');
    const op = await operation(originalRow.identityOperationId!);
    expect(op.state).toBe(outcome === 'stopped' ? 'superseded' : outcome === 'unknown' ? 'identity_unconfirmed' : 'failed');
    expect(op.externalSubject).toBeNull();
    const preview = await module.get(TeachingImportPreviewService).preview(request(), id('class'), { filename: payload.filename, contentBase64: payload.contentBase64 }, id('space-a'));
    if (outcome === 'unknown') {
      expect(preview.rows[0].action).toBe('conflict');
      expect(preview.rows[0].outcome).toBe('pending');
      expect(preview.rows[0].issues.map(issue => issue.code)).toContain('PENDING_OPERATION');
    } else {
      expect(preview.rows[0].action).toBe('create');
      createMode = 'normal';
      const accepted = await imports.confirm(request(), id('class'), { ...payload, operationId: id('replacement-batch') }, id('space-a'));
      expect(accepted.accepted).toBe(true);
      await drain();
      expect((await detail('teacher', id('replacement-batch'))).summary.created).toBe(1);
      expect((await operation(originalRow.identityOperationId!)).state).toBe(op.state);
    }
  });

  it.each([0, 1])('keeps identityVersion %s legacy unknown names reserved during a new preview', async version => {
    await legacyFixture(version);
    const payload = await input(['历史学员']);
    const preview = await module.get(TeachingImportPreviewService).preview(request(), id('class'), { filename: payload.filename, contentBase64: payload.contentBase64 }, id('space-a'));
    expect(preview.rows[0].action).toBe('conflict');
    expect(preview.rows[0].outcome).toBe('review');
    expect(preview.rows[0].issues.map(issue => issue.code)).toContain('PENDING_OPERATION');
    expect(createCount()).toBe(0);
  });


  it('does not renew an old known-failed identity after a replacement batch reserves or creates the same alias', async () => {
    const payload = await input(['失败后替代']);
    await imports.confirm(request(), id('class'), payload, id('space-a'));
    createMode = 'reject'; await run();
    const row = (await storedBatch()).rows[0];
    const failed = await operation(row.identityOperationId!);
    expect(failed.state).toBe('failed');
    expect(failed.externalSubject).toBeNull();
    createMode = 'normal';
    await imports.confirm(request(), id('class'), { ...payload, operationId: id('replacement-batch') }, id('space-a'));
    await expect(imports.renewCredential(request(), id('batch'), row.id, { expectedUpdatedAt: failed.updatedAt.toISOString(), password: 'MustNotRenew!123' }, id('space-a'))).rejects.toThrow();
    expect(await operation(failed.id)).toEqual(failed);
    expect(createCount()).toBe(1);
    await drain();
    expect((await detail('teacher', id('replacement-batch'))).summary.created).toBe(1);
    await expect(imports.renewCredential(request(), id('batch'), row.id, { expectedUpdatedAt: failed.updatedAt.toISOString(), password: 'MustNotRenew!123' }, id('space-a'))).rejects.toThrow();
    expect(await operation(failed.id)).toEqual(failed);
    expect(createCount()).toBe(2);
  });

  it('can explicitly renew a queued row while excluding its own pending operation from alias conflicts', async () => {
    await confirm(['自己续凭据']);
    const row = (await storedBatch()).rows[0];
    const queued = await operation(row.identityOperationId!);
    expect(queued.state).toBe('queued');
    await imports.renewCredential(request(), id('batch'), row.id, { expectedUpdatedAt: queued.updatedAt.toISOString(), password: 'RenewOwnQueued!123' }, id('space-a'));
    const renewed = await operation(queued.id);
    expect(renewed.targetUserId).toBe(queued.targetUserId);
    expect(renewed.credentialVersion).toBeGreaterThan(queued.credentialVersion!);
    expect(createCount()).toBe(0);
    await drain();
    expect((await operation(queued.id)).state).toBe('completed');
    expect(createCount()).toBe(1);
    expect(createdInputs[0].credentials[0].value).toBe('RenewOwnQueued!123');
  });


  it.each(['disabled', 'expired'] as const)('shows only an out-of-class receipt to the original teacher after transfer and %s changes in an unmanaged class', async change => {
    await confirm(['离班历史']); await drain();
    const row = (await storedBatch()).rows[0];
    const before = await operation(row.identityOperationId!);
    await scoped(() => db.teachingClass.create({ data: { id: id('foreign-class'), name: '其他老师的班', cloudWorkspaceId: id('space-a'), createdByUserId: id('outsider'), expiresAt: new Date('2099-01-01'), teachers: { create: { userId: id('outsider') } } } }));
    const source = await scoped(() => db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } }));
    const target = await scoped(() => db.teachingClass.findUniqueOrThrow({ where: { id: id('foreign-class') } }));
    await classes.transferLearner(request('admin').adminUser, source.id, row.platformUserId!, { targetClassId: target.id, expectedVersion: source.lifecycleVersion, targetExpectedVersion: target.lifecycleVersion }, id('space-a'), request('admin'));
    await scoped(async () => {
      if (change === 'disabled') await db.platformUser.update({ where: { id: row.platformUserId! }, data: { status: 'disabled', accessBlockReasons: ['manual_disabled'] } });
      else await db.teachingClass.update({ where: { id: target.id }, data: { expiresAt: new Date(1) } });
    });
    const restricted = await detail();
    expect(restricted.items![0]).toMatchObject({ userId: row.platformUserId, operationId: before.id, status: 'completed', accountState: 'out_of_class', credentialAvailable: false });
    expect(restricted.items![0].allowedActions.resetPassword).toBe(false);
    const csv = await imports.result(request(), id('batch'), id('space-a'));
    expect(csv).toContain('已离开本班');
    expect(csv).not.toMatch(/manual_disabled|class_expired|已停用|已到期/);
    const privileged = await detail('admin');
    expect(privileged.items![0].accountState).not.toBe('out_of_class');
    expect(privileged.items![0].accountState).not.toBe('active');
    await expect(imports.credentials(request(), id('batch'), { operationIds: [before.id] }, id('space-a'))).rejects.toThrow();
    await expect(imports.renewCredential(request(), id('batch'), row.id, { expectedUpdatedAt: (await operation(before.id)).updatedAt.toISOString() }, id('space-a'))).rejects.toThrow();
    expect([before.targetUserId, before.externalSubject]).toEqual([(await operation(before.id)).targetUserId, (await operation(before.id)).externalSubject]);
  });

  it('leaves every selected secret unconsumed when real XLSX generation fails', async () => {
    await confirm(); await drain();
    const rows = (await storedBatch()).rows;
    const before = await Promise.all(rows.map(row => operation(row.identityOperationId!)));
    const failedArtifact = jest.spyOn(workbook, 'textWorkbook').mockImplementationOnce(() => { throw new Error('controlled XLSX generation failure'); });
    try {
      await expect(imports.credentials(request(), id('batch'), { operationIds: before.map(op => op.id) }, id('space-a'))).rejects.toThrow();
    } finally {
      failedArtifact.mockRestore();
    }
    for (const original of before) {
      const current = await operation(original.id);
      expect(current.credentialClaimedAt).toBeNull();
      expect(current.encryptedCredential).toBe(original.encryptedCredential);
    }
  });

  it.each(['directory', 'workbook'] as const)('rechecks expiry after a slow %s phase before atomically consuming credentials', async phase => {
    await confirm(['领取中到期']); await drain();
    const selectedRow = (await storedBatch()).rows[0];
    const op = await operation(selectedRow.identityOperationId!);
    const expiry = op.credentialExpiresAt!.getTime();
    jest.useFakeTimers({ now: expiry - 1000, doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    const originalWorkbook = workbook.textWorkbook;
    let generated: jest.SpyInstance | undefined;
    if (phase === 'directory') onIdentityRead = async () => { jest.setSystemTime(expiry + 1000); };
    else generated = jest.spyOn(workbook, 'textWorkbook').mockImplementationOnce(cells => { jest.setSystemTime(expiry + 1000); return originalWorkbook(cells); });
    try {
      const error = await imports.credentials(request(), id('batch'), { operationIds: [op.id] }, id('space-a')).catch(value => value);
      expect(error).toBeInstanceOf(HttpException);
      expect(error.getResponse()).toMatchObject({ code: 'CREDENTIAL_SELECTION_CHANGED', invalidRowIds: [selectedRow.id] });
      expect(JSON.stringify(error.getResponse())).not.toContain(op.externalSubject!);
    } finally {
      generated?.mockRestore(); jest.useRealTimers(); onIdentityRead = undefined;
    }
    const current = await operation(op.id);
    expect(current.credentialClaimedAt).toBeNull();
    expect(current.encryptedCredential).toBe(op.encryptedCredential);
  });


  it('starts the delivery TTL on actual completion and never extends it by refreshing the batch', async () => {
    const configuredTtl = process.env.IDENTITY_CREDENTIAL_TTL_SECONDS;
    const startedAt = Date.now();
    process.env.IDENTITY_CREDENTIAL_TTL_SECONDS = '60';
    jest.useFakeTimers({ now: startedAt, doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    try {
      await confirm(['完成起算窗口']);
      createMode = 'hold';
      const entered = new Promise<void>(resolve => { enteredCreate = resolve; });
      const executing = run(); await entered;
      jest.setSystemTime(startedAt + 55000);
      createMode = 'normal'; heldResponse!.statusCode = 201; heldResponse!.end('{}');
      await executing;
      const row = (await storedBatch()).rows[0];
      const complete = await operation(row.identityOperationId!);
      expect(complete.state).toBe('completed');
      expect(complete.credentialExpiresAt!.getTime()).toBeGreaterThanOrEqual(startedAt + 114000);
      expect(complete.credentialExpiresAt!.getTime()).toBeLessThanOrEqual(startedAt + 116000);
      await detail();
      jest.setSystemTime(startedAt + 65000);
      expect((await detail()).items![0].credentialAvailable).toBe(true);
      expect((await operation(complete.id)).credentialExpiresAt).toEqual(complete.credentialExpiresAt);
      expect(createCount()).toBe(1);
    } finally {
      jest.useRealTimers();
      if (configuredTtl === undefined) delete process.env.IDENTITY_CREDENTIAL_TTL_SECONDS;
      else process.env.IDENTITY_CREDENTIAL_TTL_SECONDS = configuredTtl;
    }
  });


  it('durably accepts one recovery for duplicate confirmations and parallel workers without replaying original creates', async () => {
    const rows = await expireCreatedCredentials();
    const oldCreates = await Promise.all(rows.map(row => operation(row.identityOperationId!)));
    const beforeUsers = await scoped(() => db.platformUser.findMany({ where: { id: { in: rows.map(row => row.platformUserId!) } } }));
    const payload = await recoveryInput();
    const accepted = await Promise.all([recovery.create(request(), id('batch'), payload, id('space-a')), recovery.create(request(), id('batch'), payload, id('space-a'))]);
    expect(accepted.map(value => value.id)).toEqual([id('recovery'), id('recovery')]);
    expect(passwordWrites).toHaveLength(0);
    expect(await scoped(() => db.importCredentialRecovery.count({ where: { batchId: id('batch') } }))).toBe(1);
    expect(await scoped(() => db.importCredentialRecoveryRow.count({ where: { recoveryId: id('recovery') } }))).toBe(2);
    const preparedUsers = await scoped(() => db.platformUser.findMany({ where: { id: { in: beforeUsers.map(user => user.id) } }, orderBy: { id: 'asc' } }));
    expect(preparedUsers.map(user => [user.id, user.credentialVersion, user.identitySyncVersion, user.accessBlockReasons])).toEqual([...beforeUsers].sort((a,b) => a.id.localeCompare(b.id)).map(user => [user.id, user.credentialVersion, user.identitySyncVersion, user.accessBlockReasons]));
    const another = new TeachingImportsWorkerService(db, accounts, module.get(TeachingLearnerLifecycleService));
    await Promise.all([run(), scoped(() => another.runOnce())]); await drain();
    const completed = await recoveryDetail();
    expect(completed.summary).toMatchObject({ total: 2, completed: 2, pending: 0, failed: 0, unknown: 0 });
    expect(passwordWrites).toHaveLength(2);
    expect(new Set(passwordWrites.map(write => write.password)).size).toBe(2);
    expect(createCount()).toBe(2);
    for (const original of oldCreates) expect(await operation(original.id)).toEqual(original);
    expect((await detail()).summary.created).toBe(2);
    for (const user of beforeUsers) {
      const current = await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: user.id } }));
      expect([current.id, current.oidcIssuer, current.oidcSubject, current.cloudWorkspaceId]).toEqual([user.id, user.oidcIssuer, user.oidcSubject, user.cloudWorkspaceId]);
    }
    await recovery.retry(request(), id('batch'), id('recovery'), {}, id('space-a')); await drain();
    expect(passwordWrites).toHaveLength(2);
    expect(Buffer.isBuffer(await imports.credentials(request(), id('batch'), { operationIds: completed.items!.map(item => item.operationId) }, id('space-a')))).toBe(true);
  });

  it('requires explicit replacement confirmation and reports external password changes as unobservable', async () => {
    await expireCreatedCredentials(['明确覆盖']);
    const candidates = await recovery.candidates(request(), id('batch'), { mode: 'expired_unclaimed' }, id('space-a'));
    expect(candidates.externalPasswordChanges).toBe('not_observable');
    expect(candidates.items[0]).toMatchObject({ eligible: true, externalPasswordChanges: 'not_observable' });
    const payload = await recoveryInput();
    await expect(recovery.create(request(), id('batch'), { ...payload, confirmPasswordReplacement: false }, id('space-a'))).rejects.toThrow();
    expect(await scoped(() => db.importCredentialRecovery.count({ where: { batchId: id('batch') } }))).toBe(0);
    expect(passwordWrites).toHaveLength(0);
  });

  it('allows reset-only recovery and delivery while retaining create-only denial for reset operations', async () => {
    await expireCreatedCredentials(['独立重设权限']);
    await teacherPermissions(['module.teaching.access', 'teaching.class.read', 'teaching.class.manage', 'teaching.learner.reset_password']);
    const authorizedBatch = await detail();
    expect(authorizedBatch.credentialRecoveryAllowed).toBe(true);
    expect(authorizedBatch.allowedActions.stop).toBe(false);
    expect(authorizedBatch.items!.every(row => !row.allowedActions.retry && !row.allowedActions.renewCredential)).toBe(true);
    await expect(imports.stop(request(), id('batch'), { expectedRevision: authorizedBatch.revision }, id('space-a'))).rejects.toThrow();
    const payload = await recoveryInput();
    expect(payload.items).toHaveLength(1);
    await expect(imports.confirm(request(), id('class'), { ...await input(['无创建权限']), operationId: id('forbidden-new-batch') }, id('space-a'))).rejects.toThrow();
    await recovery.create(request(), id('batch'), payload, id('space-a'));
    expect((await recovery.stop(request(), id('batch'), id('recovery'), id('space-a'))).summary.stopped).toBe(1);
    const replacementId = id('reset-only-replacement');
    await recovery.create(request(), id('batch'), await recoveryInput('teacher', 'expired_unclaimed', replacementId), id('space-a')); await drain();
    const result = await recoveryDetail('teacher', replacementId);
    expect(result.summary.completed).toBe(1);
    expect(Buffer.isBuffer(await imports.credentials(request(), id('batch'), { operationIds: result.items!.map(item => item.operationId) }, id('space-a')))).toBe(true);
    expect(createCount()).toBe(1);
  });

  it('rejects recovery candidates and writes for a creator lacking independent password-reset permission', async () => {
    await expireCreatedCredentials(['仅建号']);
    await teacherPermissions(['module.teaching.access', 'teaching.class.read', 'teaching.class.manage', 'iam.user.create_learner']);
    expect((await detail()).credentialRecoveryAllowed).toBe(false);
    await expect(recovery.candidates(request(), id('batch'), { mode: 'expired_unclaimed' }, id('space-a'))).rejects.toThrow();
    const adminPayload = await recoveryInput('admin');
    await expect(recovery.create(request(), id('batch'), adminPayload, id('space-a'))).rejects.toThrow();
    expect(passwordWrites).toHaveLength(0);
  });

  it('delivers recovered secrets only to the new authorized recipient while retaining the original creation actor', async () => {
    const rows = await expireCreatedCredentials(['新接收人']);
    const payload = await recoveryInput('copartner');
    await recovery.create(request('copartner'), id('batch'), payload, id('space-a')); await drain();
    const result = await recoveryDetail('copartner');
    expect(result.recipient?.id).toBe(id('copartner'));
    expect(result.items![0].credentialRecipient.id).toBe(id('copartner'));
    expect((await operation(rows[0].identityOperationId!)).actorUserId).toBe(id('teacher'));
    expect((await detail()).initiator.id).toBe(id('teacher'));
    await expect(imports.credentials(request(), id('batch'), { operationIds: result.items!.map(item => item.operationId) }, id('space-a'))).rejects.toThrow();
    expect(Buffer.isBuffer(await imports.credentials(request('copartner'), id('batch'), { operationIds: result.items!.map(item => item.operationId) }, id('space-a')))).toBe(true);
  });

  it('keeps claimed and platform-known password changes outside default expired recovery selections', async () => {
    await confirm(); await drain();
    const rows = (await storedBatch()).rows;
    await imports.credentials(request(), id('batch'), { operationIds: [rows[0].identityOperationId!] }, id('space-a'));
    await scoped(() => db.platformUser.update({ where: { id: rows[1].platformUserId! }, data: { credentialVersion: { increment: 1 } } }));
    const defaults = await recovery.candidates(request(), id('batch'), { mode: 'expired_unclaimed' }, id('space-a'));
    expect(defaults.items.filter(item => item.eligible)).toHaveLength(0);
    const changed = defaults.items.find(item => item.rowId === rows[1].id);
    expect(changed?.reasonCode).toBe('KNOWN_PASSWORD_CHANGED');
    const lost = await recovery.candidates(request(), id('batch'), { mode: 'delivery_lost' }, id('space-a'));
    expect(lost.items.filter(item => item.eligible).map(item => item.rowId)).toEqual([rows[0].id]);
    const payload = await recoveryInput('teacher', 'delivery_lost');
    await recovery.create(request(), id('batch'), payload, id('space-a')); await drain();
    expect((await recoveryDetail()).summary.completed).toBe(1);
    expect(passwordWrites).toHaveLength(1);
    expect(passwordWrites[0].subject).toBe((await operation(rows[0].identityOperationId!)).externalSubject);
  });

  it.each(['promotion', 'disabled', 'moved'] as const)('rejects the whole recovery selection after a target becomes %s', async change => {
    const rows = await expireCreatedCredentials();
    const payload = await recoveryInput();
    const victim = rows[1];
    await scoped(async () => {
      if (change === 'promotion') await db.userRoleAssignment.create({ data: { id: randomUUID(), userId: victim.platformUserId!, roleId: 'role-platform-admin', scopeType: 'platform', scopeId: '' } });
      if (change === 'disabled') await db.platformUser.update({ where: { id: victim.platformUserId! }, data: { status: 'disabled', accessBlockReasons: ['manual_disabled'] } });
      if (change === 'moved') {
        await db.teachingClass.create({ data: { id: id('recovery-transfer-class'), name: '转入班', cloudWorkspaceId: id('space-a'), createdByUserId: id('teacher'), expiresAt: new Date('2099-01-01'), teachers: { create: { userId: id('teacher') } } } });
        const source = await db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } });
        const target = await db.teachingClass.findUniqueOrThrow({ where: { id: id('recovery-transfer-class') } });
        await classes.transferLearner(request().adminUser, source.id, victim.platformUserId!, { targetClassId: target.id, expectedVersion: source.lifecycleVersion, targetExpectedVersion: target.lifecycleVersion }, id('space-a'), request());
      }
    });
    const error = await recovery.create(request(), id('batch'), payload, id('space-a')).catch(value => value);
    expect(error).toBeInstanceOf(HttpException);
    expect(error.getResponse()).toMatchObject({ invalidRowIds: expect.arrayContaining([victim.id]) });
    expect(await scoped(() => db.importCredentialRecovery.count({ where: { batchId: id('batch') } }))).toBe(0);
    expect(await scoped(() => db.identityAccountOperation.count({ where: { actorUserId: id('teacher'), type: 'learner_password' } }))).toBe(0);
    expect(passwordWrites).toHaveLength(0);
  });


  it('keeps completed recovery results, exposes partial known failure and unknown outcome, and never blindly repeats either PUT', async () => {
    const rows = await expireCreatedCredentials(['成功恢复', '策略拒绝恢复', '未知恢复']);
    const originals = await Promise.all(rows.map(row => operation(row.identityOperationId!)));
    resetModes.set(originals[1].externalSubject!, 'reject');
    resetModes.set(originals[2].externalSubject!, 'disconnect');
    await recovery.create(request(), id('batch'), await recoveryInput(), id('space-a'));
    await drain();
    const result = await recoveryDetail();
    expect(result.summary).toMatchObject({ completed: 1, failed: 1, unknown: 1 });
    expect(passwordWrites).toHaveLength(3);
    expect((await detail()).summary.created).toBe(3);
    await recovery.retry(request(), id('batch'), id('recovery'), {}, id('space-a'));
    const freshWorker = new TeachingImportsWorkerService(db, accounts, module.get(TeachingLearnerLifecycleService));
    await scoped(() => freshWorker.runOnce()); await drain();
    expect(passwordWrites).toHaveLength(3);
    const successful = result.items!.find(item => item.status === 'completed')!;
    expect(Buffer.isBuffer(await imports.credentials(request(), id('batch'), { operationIds: [successful.operationId] }, id('space-a')))).toBe(true);
    const knownRetry = await recoveryInput('teacher', 'expired_unclaimed', id('known-failure-recovery'));
    expect(knownRetry.items.map(item => item.rowId)).toEqual([rows[1].id]);
    resetModes.set(originals[1].externalSubject!, 'normal');
    await recovery.create(request(), id('batch'), knownRetry, id('space-a')); await drain();
    expect((await recoveryDetail('teacher', id('known-failure-recovery'))).summary.completed).toBe(1);
    expect(passwordWrites).toHaveLength(4);
    expect(passwordWrites.filter(write => write.subject === originals[2].externalSubject)).toHaveLength(1);
    for (const original of originals) expect((await operation(original.id)).state).toBe('completed');
    expect(createCount()).toBe(3);
  });

  it('resumes session revocation after password_updated without a second directory PUT', async () => {
    const rows = await expireCreatedCredentials(['只续撤销会话']);
    const subject = (await operation(rows[0].identityOperationId!)).externalSubject!;
    logoutFailures.add(subject);
    await recovery.create(request(), id('batch'), await recoveryInput(), id('space-a')); await run();
    const interrupted = (await recoveryDetail()).items![0];
    expect(interrupted.stage).toBe('password_updated');
    expect(passwordWrites).toHaveLength(1);
    const beforeNewMember = await scoped(() => db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } }));
    await accounts.create(request(), id('class'), { operationId: id('normal-classmate-before-retry'), username: '重试前新增同学', expectedVersion: beforeNewMember.lifecycleVersion }, id('space-a'));
    expect((await scoped(() => db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } }))).lifecycleVersion).toBeGreaterThan(beforeNewMember.lifecycleVersion);
    logoutFailures.delete(subject);
    await recovery.retry(request(), id('batch'), id('recovery'), {}, id('space-a'));
    const freshWorker = new TeachingImportsWorkerService(db, accounts, module.get(TeachingLearnerLifecycleService));
    await scoped(() => freshWorker.runOnce()); await drain();
    expect((await recoveryDetail()).summary.completed).toBe(1);
    expect(passwordWrites).toHaveLength(1);
    expect(createCount()).toBe(2);
  });

  it('retains a late confirmed password_updated receipt while fencing the old execution and lets a new worker finish without PUT replay', async () => {
    const rows = await expireCreatedCredentials(['改密迟到回执']);
    const subject = (await operation(rows[0].identityOperationId!)).externalSubject!;
    resetModes.set(subject, 'hold');
    await recovery.create(request(), id('batch'), await recoveryInput(), id('space-a'));
    const entered = new Promise<void>(resolve => { enteredReset = resolve; });
    const running = run(); await entered;
    const row = await scoped(() => db.importCredentialRecoveryRow.findFirstOrThrow({ where: { recoveryId: id('recovery') } }));
    const active = await operation(row.operationId);
    try {
      await scoped(() => db.identityAccountOperation.update({ where: { id: active.id }, data: { executionToken: 'newer-reset-execution', leaseExpiresAt: new Date(1) } }));
    } finally {
      resetModes.set(subject, 'normal'); heldResetResponse!.statusCode = 204; heldResetResponse!.end();
    }
    await running;
    const fenced = await operation(active.id);
    expect(fenced.executionToken).toBe('newer-reset-execution');
    expect(fenced.stage).toBe('password_updated');
    const freshWorker = new TeachingImportsWorkerService(db, accounts, module.get(TeachingLearnerLifecycleService));
    await scoped(() => freshWorker.runOnce()); await drain();
    expect((await recoveryDetail()).summary.completed).toBe(1);
    expect(passwordWrites).toHaveLength(1);
    expect(passwordWrites[0].subject).toBe(subject);
    expect(createCount()).toBe(1);
  });


  it('does not execute expired creation material or revive it by refreshing a queued row', async () => {
    await confirm(['过期执行材料']);
    const row = (await storedBatch()).rows[0];
    await scoped(() => db.identityAccountOperation.update({ where: { id: row.identityOperationId! }, data: { credentialMaterialExpiresAt: new Date(1) } }));
    await detail(); await run();
    expect(createCount()).toBe(0);
    const op = await operation(row.identityOperationId!);
    expect(op.state).toBe('pending');
    expect(op.credentialReadyAt).toBeNull();
    expect(await scoped(() => db.platformUser.findUnique({ where: { id: row.platformUserId! } }))).toBeNull();
  });

  it('preserves a late created identity but clears expired material instead of inventing a fresh delivery window', async () => {
    const configuredTtl = process.env.IDENTITY_CREDENTIAL_TTL_SECONDS;
    const startedAt = Date.now();
    process.env.IDENTITY_CREDENTIAL_TTL_SECONDS = '60';
    jest.useFakeTimers({ now: startedAt, doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    try {
      await confirm(['材料到期前已创建']); createMode = 'hold';
      const entered = new Promise<void>(resolve => { enteredCreate = resolve; });
      const running = run(); await entered;
      jest.setSystemTime(startedAt + 61000);
      createMode = 'normal'; heldResponse!.statusCode = 201; heldResponse!.end('{}'); await running;
      const row = (await storedBatch()).rows[0];
      const op = await operation(row.identityOperationId!);
      expect(op.state).toBe('completed');
      expect(op.externalSubject).toBeTruthy();
      expect(op.credentialReadyAt).toBeNull();
      expect(op.encryptedCredential).toBeNull();
      expect((await detail()).items![0].credentialAvailable).toBe(false);
      expect(createCount()).toBe(1);
    } finally {
      jest.useRealTimers();
      if (configuredTtl === undefined) delete process.env.IDENTITY_CREDENTIAL_TTL_SECONDS;
      else process.env.IDENTITY_CREDENTIAL_TTL_SECONDS = configuredTtl;
    }
  });

  it('requires explicit material regeneration before resuming an expired unstarted recovery without changing its target', async () => {
    await expireCreatedCredentials(['恢复材料到期']);
    await recovery.create(request(), id('batch'), await recoveryInput(), id('space-a'));
    const child = (await recoveryDetail()).items![0];
    const initial = await operation(child.operationId);
    await scoped(() => db.identityAccountOperation.update({ where: { id: initial.id }, data: { credentialMaterialExpiresAt: new Date(1), credentialExpiresAt: new Date(1), encryptedCredential: null } }));
    await run();
    expect(passwordWrites).toHaveLength(0);
    expect((await operation(initial.id)).stage).toBe('awaiting_validation');
    await recovery.retry(request(), id('batch'), id('recovery'), {}, id('space-a')); await drain();
    expect(passwordWrites).toHaveLength(0);
    await recovery.retry(request('admin'), id('batch'), id('recovery'), { regenerateExpiredMaterial: true }, id('space-a')); await drain();
    const completed = await operation(initial.id);
    expect(completed.state).toBe('completed');
    expect([completed.id, completed.targetUserId, completed.externalSubject]).toEqual([initial.id, initial.targetUserId, initial.externalSubject]);
    expect(passwordWrites).toHaveLength(1);
    expect(createCount()).toBe(1);
    expect(completed.actorUserId).toBe(id('teacher'));
    expect(completed.requestData).toMatchObject({ credentialActorUserId: id('admin'), recoveryActorUserId: id('admin') });
    const task = await recoveryDetail('admin');
    expect(task.initiator.id).toBe(id('teacher'));
    expect(task.recipient?.id).toBe(id('admin'));
    await expect(imports.credentials(request(), id('batch'), { operationIds: [completed.id] }, id('space-a'))).rejects.toThrow();
    expect(Buffer.isBuffer(await imports.credentials(request('admin'), id('batch'), { operationIds: [completed.id] }, id('space-a')))).toBe(true);
  });

  it('keeps preparing accounts usable, permits an administrator to stop after actor revocation, and releases targets for a new recovery', async () => {
    const rows = await expireCreatedCredentials();
    const before = await scoped(() => db.platformUser.findMany({ where: { id: { in: rows.map(row => row.platformUserId!) } }, orderBy: { id: 'asc' } }));
    await recovery.create(request(), id('batch'), await recoveryInput(), id('space-a'));
    const preparing = await scoped(() => db.platformUser.findMany({ where: { id: { in: before.map(user => user.id) } }, orderBy: { id: 'asc' } }));
    expect(preparing.map(user => [user.status, user.accessBlockReasons, user.identityActiveOperationId, user.identitySyncVersion, user.credentialVersion])).toEqual(before.map(user => [user.status, user.accessBlockReasons, user.identityActiveOperationId, user.identitySyncVersion, user.credentialVersion]));
    const child = (await recoveryDetail()).items![0];
    const receipt = await module.get(TeachingLearnerLifecycleService).operation(request(), child.operationId, id('space-a'));
    expect(receipt.message).not.toMatch(/已冻结|已停用/);
    await scoped(() => db.userRoleAssignment.update({ where: { id: id('grant-teacher') }, data: { status: 'revoked' } }));
    await expect(recovery.stop(request(), id('batch'), id('recovery'), id('space-a'))).rejects.toThrow();
    await recovery.stop(request('admin'), id('batch'), id('recovery'), id('space-a'));
    const stopped = await recovery.stop(request('admin'), id('batch'), id('recovery'), id('space-a'));
    expect(stopped.summary.stopped).toBe(2);
    await drain(); expect(passwordWrites).toHaveLength(0);
    const replacement = await recoveryInput('admin', 'expired_unclaimed', id('replacement-recovery'));
    expect(replacement.items).toHaveLength(2);
    await recovery.create(request('admin'), id('batch'), replacement, id('space-a')); await drain();
    expect((await recoveryDetail('admin', id('replacement-recovery'))).summary.completed).toBe(2);
    expect((await detail('admin')).summary.created).toBe(2);
  });

  it('does not call an unknown password reset cancelled or release its target when stopping a recovery', async () => {
    const rows = await expireCreatedCredentials(['未知不可取消']);
    const subject = (await operation(rows[0].identityOperationId!)).externalSubject!;
    resetModes.set(subject, 'disconnect');
    const payload = await recoveryInput();
    await recovery.create(request(), id('batch'), payload, id('space-a')); await run();
    const unknown = (await recoveryDetail()).items![0];
    expect(unknown.status).toBe('identity_unconfirmed');
    const stopped = await recovery.stop(request(), id('batch'), id('recovery'), id('space-a'));
    expect(stopped.summary).toMatchObject({ unknown: 1, stopped: 0 });
    expect((await operation(unknown.operationId)).state).toBe('identity_unconfirmed');
    await expect(recovery.create(request(), id('batch'), { ...payload, operationId: id('forbidden-replacement') }, id('space-a'))).rejects.toThrow();
    await drain(); expect(passwordWrites).toHaveLength(1);
    expect((await detail()).summary.created).toBe(1);
  });

  it('preserves an inflight reset while stopping only safe unstarted recovery rows', async () => {
    const rows = await expireCreatedCredentials(['在途不能假停']);
    const subject = (await operation(rows[0].identityOperationId!)).externalSubject!;
    resetModes.set(subject, 'hold');
    await recovery.create(request(), id('batch'), await recoveryInput(), id('space-a'));
    const entered = new Promise<void>(resolve => { enteredReset = resolve; });
    const running = run(); await entered;
    const stopping = recovery.stop(request(), id('batch'), id('recovery'), id('space-a'));
    resetModes.set(subject, 'normal'); heldResetResponse!.statusCode = 204; heldResetResponse!.end();
    await stopping; await running; await drain();
    const result = await recoveryDetail();
    expect(result.summary).toMatchObject({ completed: 1, stopped: 0 });
    expect(passwordWrites).toHaveLength(1);
    expect((await detail()).summary.created).toBe(1);
  });

  it('enforces reset permission again at both batch and single-operation secret delivery', async () => {
    await expireCreatedCredentials(['领取再查权限']);
    await recovery.create(request(), id('batch'), await recoveryInput(), id('space-a')); await drain();
    const reset = (await recoveryDetail()).items![0];
    await teacherPermissions(['module.teaching.access', 'teaching.class.read', 'teaching.class.manage', 'iam.user.create_learner']);
    await expect(imports.credentials(request(), id('batch'), { operationIds: [reset.operationId] }, id('space-a'))).rejects.toThrow();
    await expect(module.get(TeachingLearnerLifecycleService).credential(request(), reset.operationId, id('space-a'))).rejects.toThrow();
    expect((await operation(reset.operationId)).credentialClaimedAt).toBeNull();
  });

  it('rejects an old create operation through both secret entry points while a newer recovery is preparing', async () => {
    await confirm(['旧入口不能绕计划']); await drain();
    const row = (await storedBatch()).rows[0];
    const original = await operation(row.identityOperationId!);
    await scoped(() => db.identityAccountOperation.update({ where: { id: original.id }, data: { credentialExpiresAt: new Date(1) } }));
    await recovery.create(request(), id('batch'), await recoveryInput(), id('space-a'));
    // Restore the exact old envelope deadline to prove latest-operation checks independently of TTL rejection.
    await scoped(() => db.identityAccountOperation.update({ where: { id: original.id }, data: { credentialExpiresAt: original.credentialExpiresAt } }));
    await expect(imports.credentials(request(), id('batch'), { operationIds: [original.id] }, id('space-a'))).rejects.toThrow();
    await expect(accounts.credential(request(), original.id, id('space-a'))).rejects.toThrow();
    expect((await operation(original.id)).credentialClaimedAt).toBeNull();
    expect(passwordWrites).toHaveLength(0);
  });


  it('starts reset delivery TTL on actual completion while keeping preparation material bounded and refresh read-only', async () => {
    const rows = await expireCreatedCredentials(['恢复完成起算']);
    const subject = (await operation(rows[0].identityOperationId!)).externalSubject!;
    const configuredTtl = process.env.IDENTITY_CREDENTIAL_TTL_SECONDS;
    const startedAt = Date.now();
    process.env.IDENTITY_CREDENTIAL_TTL_SECONDS = '60';
    jest.useFakeTimers({ now: startedAt, doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    try {
      await recovery.create(request(), id('batch'), await recoveryInput(), id('space-a'));
      resetModes.set(subject, 'hold');
      const entered = new Promise<void>(resolve => { enteredReset = resolve; });
      const executing = run(); await entered;
      jest.setSystemTime(startedAt + 55000);
      resetModes.set(subject, 'normal'); heldResetResponse!.statusCode = 204; heldResetResponse!.end(); await executing;
      const child = (await recoveryDetail()).items![0];
      const complete = await operation(child.operationId);
      expect(complete.state).toBe('completed');
      expect(complete.credentialMaterialExpiresAt!.getTime()).toBeLessThanOrEqual(startedAt + 61000);
      expect(complete.credentialReadyAt!.getTime()).toBe(startedAt + 55000);
      expect(complete.credentialExpiresAt!.getTime()).toBe(startedAt + 115000);
      jest.setSystemTime(startedAt + 65000);
      expect((await recoveryDetail()).items![0].credentialAvailable).toBe(true);
      expect((await operation(complete.id)).credentialExpiresAt).toEqual(complete.credentialExpiresAt);
      expect(passwordWrites).toHaveLength(1);
    } finally {
      jest.useRealTimers();
      if (configuredTtl === undefined) delete process.env.IDENTITY_CREDENTIAL_TTL_SECONDS;
      else process.env.IDENTITY_CREDENTIAL_TTL_SECONDS = configuredTtl;
    }
  });

  it('returns a durable HTTP recovery receipt before PUT and protects every recovery route with no-store', async () => {
    await expireCreatedCredentials(['HTTP恢复']);
    const auth = { authorization: 'Bearer teacher.fixture.signature', 'x-cloud-workspace-id': id('space-a') };
    const candidates = await http(app.getHttpServer()).get(`/admin/teaching/imports/${id('batch')}/credential-recovery-candidates`).set(auth);
    expect(candidates.status).toBe(200);
    expect(candidates.headers['cache-control']).toBe('no-store');
    const accepted = await http(app.getHttpServer()).post(`/admin/teaching/imports/${id('batch')}/credential-recoveries`).set(auth).send(await recoveryInput());
    expect(accepted.status).toBe(202);
    expect(accepted.headers['cache-control']).toBe('no-store');
    expect(passwordWrites).toHaveLength(0);
    const listed = await http(app.getHttpServer()).get(`/admin/teaching/imports/${id('batch')}/credential-recoveries`).set(auth);
    expect(listed.status).toBe(200);
    expect(listed.headers['cache-control']).toBe('no-store');
    expect(listed.body.items[0].id).toBe(id('recovery'));
    await drain();
    const completed = await http(app.getHttpServer()).get(`/admin/teaching/imports/${id('batch')}/credential-recoveries/${id('recovery')}`).set(auth);
    expect(completed.status).toBe(200);
    expect(completed.headers['cache-control']).toBe('no-store');
    expect(completed.body.summary.completed).toBe(1);
    expect(JSON.stringify(completed.body)).not.toContain(passwordWrites[0].password);
    expect((await detail()).summary.created).toBe(1);
  });


  it('rolls back a slow claim when the current recipient is disabled in the directory before final consumption', async () => {
    await confirm(['领取时接收人停用']); await drain();
    const row = (await storedBatch()).rows[0];
    const original = await operation(row.identityOperationId!);
    onIdentityRead = async () => { identities.get(id('subject-teacher'))!.enabled = false; };
    await expect(imports.credentials(request(), id('batch'), { operationIds: [original.id] }, id('space-a'))).rejects.toThrow();
    const current = await operation(original.id);
    expect(current.credentialClaimedAt).toBeNull();
    expect(current.encryptedCredential).toBe(original.encryptedCredential);
    expect(passwordWrites).toHaveLength(0);
  });


  it('rolls back consumption and the real claim audit when its SQL completes after the delivery deadline', async () => {
    await confirm(['审计跨领取截止']); await drain();
    const row = (await storedBatch()).rows[0];
    const op = await operation(row.identityOperationId!);
    const expiry = op.credentialExpiresAt!.getTime();
    jest.useFakeTimers({ now: expiry - 1000, doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    const originalAudit = audit.recordPlatformAudit;
    let auditCompleted = false;
    const slowAudit = jest.spyOn(audit, 'recordPlatformAudit').mockImplementation((...args) => {
      const written = originalAudit(...args);
      if (args[2] !== 'teaching_import_credentials_claim') return written;
      // The caller only awaits this client. Advance after the real transactional INSERT resolves.
      return written.then(value => { auditCompleted = true; jest.setSystemTime(expiry + 1000); return value; }) as ReturnType<typeof originalAudit>;
    });
    try {
      const error = await imports.credentials(request(), id('batch'), { operationIds: [op.id] }, id('space-a')).catch(value => value);
      expect(auditCompleted).toBe(true);
      expect(error).toBeInstanceOf(HttpException);
      expect(error.getResponse()).toMatchObject({ code: 'CREDENTIAL_SELECTION_CHANGED', invalidRowIds: [row.id] });
    } finally {
      slowAudit.mockRestore(); jest.useRealTimers();
    }
    expect((await operation(op.id)).credentialClaimedAt).toBeNull();
    expect((await operation(op.id)).encryptedCredential).toBe(op.encryptedCredential);
    expect(await scoped(() => db.platformAuditEvent.count({ where: { actorUserId: id('teacher'), action: 'teaching_import_credentials_claim' } }))).toBe(0);
  });

  it('explicitly regenerates expired prepared-intent material and performs exactly one reset on the original target', async () => {
    await expireCreatedCredentials(['已准备材料过期']);
    await recovery.create(request(), id('batch'), await recoveryInput(), id('space-a'));
    const child = (await recoveryDetail()).items![0];
    const lifecycle = module.get(TeachingLearnerLifecycleService);
    expect(await lifecycle.prepareRecovery(request(), child.operationId, id('space-a'))).toBe(true);
    const prepared = await operation(child.operationId);
    expect(prepared.stage).toBe('intent');
    expect(prepared.state).toBe('queued');
    await scoped(() => db.identityAccountOperation.update({ where: { id: prepared.id }, data: { credentialMaterialExpiresAt: new Date(1) } }));
    await run();
    const expired = await operation(prepared.id);
    expect(expired).toMatchObject({ state: 'pending', stage: 'intent', errorCode: 'CREDENTIAL_MATERIAL_EXPIRED' });
    expect(passwordWrites).toHaveLength(0);
    expect(directoryCalls.some(call => call.path.endsWith('/logout'))).toBe(false);
    const stopped = await recovery.stop(request(), id('batch'), id('recovery'), id('space-a'));
    expect(stopped.summary.stopped).toBe(0);
    expect((await operation(prepared.id)).state).toBe('pending');
    await recovery.retry(request(), id('batch'), id('recovery'), { regenerateExpiredMaterial: true }, id('space-a'));
    await drain();
    const completed = await operation(prepared.id);
    expect(completed.state).toBe('completed');
    expect([completed.id, completed.targetUserId, completed.issuer, completed.externalSubject, completed.credentialVersion]).toEqual([prepared.id, prepared.targetUserId, prepared.issuer, prepared.externalSubject, prepared.credentialVersion]);
    expect(passwordWrites).toHaveLength(1);
    expect(passwordWrites[0].subject).toBe(prepared.externalSubject);
    expect(createCount()).toBe(1);
    expect((await detail()).summary.created).toBe(1);
  });

  it('does not PUT or logout when a target directory read crosses the prepared reset material deadline', async () => {
    await expireCreatedCredentials(['目录慢读跨材料期限']);
    await recovery.create(request(), id('batch'), await recoveryInput(), id('space-a'));
    const child = (await recoveryDetail()).items![0];
    const lifecycle = module.get(TeachingLearnerLifecycleService);
    expect(await lifecycle.prepareRecovery(request(), child.operationId, id('space-a'))).toBe(true);
    const prepared = await operation(child.operationId);
    const deadline = prepared.credentialMaterialExpiresAt!.getTime();
    jest.useFakeTimers({ now: deadline - 1000, doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    onIdentityRead = async () => { jest.setSystemTime(deadline + 1000); };
    try { await run(); }
    finally { jest.useRealTimers(); onIdentityRead = undefined; }
    expect(await operation(prepared.id)).toMatchObject({ state: 'pending', stage: 'intent', errorCode: 'CREDENTIAL_MATERIAL_EXPIRED', externalSubject: prepared.externalSubject });
    expect(passwordWrites).toHaveLength(0);
    expect(directoryCalls.some(call => call.path.endsWith('/logout'))).toBe(false);
    expect((await detail()).summary.created).toBe(1);
  });

  it('does not POST when reading the current creation policy crosses its execution material deadline', async () => {
    await confirm(['策略慢读跨材料期限']);
    const row = (await storedBatch()).rows[0];
    const op = await operation(row.identityOperationId!);
    const deadline = op.credentialMaterialExpiresAt!.getTime();
    jest.useFakeTimers({ now: deadline - 1000, doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    onPolicyRead = async () => { jest.setSystemTime(deadline + 1000); };
    try { await run(); }
    finally { jest.useRealTimers(); onPolicyRead = undefined; }
    expect(createCount()).toBe(0);
    expect((await operation(op.id)).externalSubject).toBeNull();
    expect((await operation(op.id)).state).not.toBe('identity_unconfirmed');
    expect(await scoped(() => db.platformUser.findUnique({ where: { id: row.platformUserId! } }))).toBeNull();
  });


  it('completes an active reset after a normal unrelated classmate enrolls and keeps an earlier completed secret available', async () => {
    const rows = await expireCreatedCredentials(['先完成学员', '在途改密学员']);
    await recovery.create(request(), id('batch'), await recoveryInput(), id('space-a'));
    const links = await scoped(() => db.importCredentialRecoveryRow.findMany({ where: { recoveryId: id('recovery') }, include: { operation: true } }));
    const first = links.find(link => link.operation.targetUserId === rows[0].platformUserId)!.operation;
    const second = links.find(link => link.operation.targetUserId === rows[1].platformUserId)!.operation;
    const lifecycle = module.get(TeachingLearnerLifecycleService);
    expect(await lifecycle.prepareRecovery(request(), first.id, id('space-a'))).toBe(true);
    await lifecycle.execute(request(), first.id, id('space-a'));
    const completedFirst = await operation(first.id);
    expect(completedFirst.state).toBe('completed');
    const newBatchId = id('unrelated-classmate-batch');
    await imports.confirm(request(), id('class'), { ...await input(['无关新增同学']), operationId: newBatchId }, id('space-a'));
    const newcomer = (await storedBatch(newBatchId)).rows[0];
    holdIdentityUsername = learnerTechnicalUsername(newcomer.platformUserId!);
    const identityEntered = new Promise<void>(resolve => { enteredIdentityRead = resolve; });
    const creatingNewcomer = accounts.execute(request(), newcomer.identityOperationId!, id('space-a'));
    await identityEntered;
    expect(await lifecycle.prepareRecovery(request(), second.id, id('space-a'))).toBe(true);
    const prepared = await operation(second.id);
    const originalClass = await scoped(() => db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } }));
    const originalEnrollment = await scoped(() => db.classEnrollment.findFirstOrThrow({ where: { userId: second.targetUserId, removedAt: null } }));
    const originalUser = await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: second.targetUserId } }));
    resetModes.set(second.externalSubject!, 'hold');
    const resetEntered = new Promise<void>(resolve => { enteredReset = resolve; });
    const resetting = lifecycle.execute(request(), second.id, id('space-a'));
    await resetEntered;
    try {
      heldIdentityResponse!.statusCode = 200; heldIdentityResponse!.end(JSON.stringify(heldIdentityBody));
      await waitForAuthorizationWaiter('UserRoleAssignment', 'ShareRowExclusiveLock');
    } finally {
      resetModes.set(second.externalSubject!, 'normal'); heldResetResponse!.statusCode = 204; heldResetResponse!.end();
      if (!heldIdentityResponse!.writableEnded) { heldIdentityResponse!.statusCode = 200; heldIdentityResponse!.end(JSON.stringify(heldIdentityBody)); }
    }
    await Promise.all([creatingNewcomer, resetting]);
    expect((await operation(newcomer.identityOperationId!)).state).toBe('completed');
    expect((await operation(second.id)).state).toBe('completed');
    expect((await recoveryDetail()).summary.completed).toBe(2);
    expect((await scoped(() => db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } }))).lifecycleVersion).toBeGreaterThan(originalClass.lifecycleVersion);
    const currentEnrollment = await scoped(() => db.classEnrollment.findFirstOrThrow({ where: { userId: second.targetUserId, removedAt: null } }));
    const currentUser = await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: second.targetUserId } }));
    expect([currentEnrollment.id, currentEnrollment.classId, currentEnrollment.aliasVersion]).toEqual([originalEnrollment.id, originalEnrollment.classId, originalEnrollment.aliasVersion]);
    expect([currentUser.id, currentUser.oidcIssuer, currentUser.oidcSubject, currentUser.identitySyncVersion, currentUser.credentialVersion]).toEqual([originalUser.id, originalUser.oidcIssuer, originalUser.oidcSubject, originalUser.identitySyncVersion, originalUser.credentialVersion]);
    expect((await operation(second.id)).accountVersion).toBe(prepared.accountVersion);
    expect(await operation(first.id)).toEqual(completedFirst);
    expect(passwordWrites).toHaveLength(2);
    expect(createCount()).toBe(3);
    expect((await detail()).summary.created).toBe(2);
    expect((await detail()).summary.credentialAvailable).toBe(2);
    expect(Buffer.isBuffer(await imports.credentials(request(), id('batch'), { operationIds: [first.id, second.id] }, id('space-a')))).toBe(true);
  });

  it.each(['expiry', 'actor_revocation'] as const)('still refuses reset completion when a real %s mutation commits after PUT', async change => {
    const rows = await expireCreatedCredentials(['真实政策变化']);
    await recovery.create(request(), id('batch'), await recoveryInput(), id('space-a'));
    const reset = (await recoveryDetail()).items![0];
    const original = await operation(reset.operationId);
    resetModes.set(original.externalSubject!, 'hold');
    const entered = new Promise<void>(resolve => { enteredReset = resolve; });
    const running = run(); await entered;
    const policyChanged = scoped(async () => {
      if (change === 'expiry') await db.teachingClass.update({ where: { id: id('class') }, data: { expiresAt: new Date(1) } });
      else await db.userRoleAssignment.update({ where: { id: id('grant-teacher') }, data: { status: 'revoked' } });
    });
    try {
      await waitForAuthorizationWaiter(change === 'expiry' ? 'TeachingClass' : 'UserRoleAssignment', 'RowExclusiveLock');
    } finally {
      resetModes.set(original.externalSubject!, 'normal'); heldResetResponse!.statusCode = 204; heldResetResponse!.end();
    }
    await policyChanged; await running;
    const current = await operation(original.id);
    expect(current.state).not.toBe('completed');
    expect(current.stage).toBe('password_updated');
    expect(current.externalSubject).toBe(original.externalSubject);
    expect(passwordWrites).toHaveLength(1);
    expect(directoryCalls.some(call => call.path.endsWith('/logout'))).toBe(false);
    await drain(); expect(passwordWrites).toHaveLength(1);
    expect((await operation(rows[0].identityOperationId!)).state).toBe('completed');
  });

});
