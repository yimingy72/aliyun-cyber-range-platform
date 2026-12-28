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
import { IdentityDirectoryValidation, KeycloakAccountProvisioner } from '../src/identity/keycloak-account-provisioner';
import { learnerTechnicalUsername } from '../src/identity/learner-identity';
import { TeachingLegacyImportReconciliationService } from '../src/identity/legacy-import-reconciliation.service';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingDurableImportsController } from '../src/teaching/teaching-durable-imports.controller';
import { TeachingDurableImportsService } from '../src/teaching/teaching-durable-imports.service';
import { TeachingImportCredentialRecoveryController } from '../src/teaching/teaching-import-credential-recovery.controller';
import { TeachingImportCredentialRecoveryService } from '../src/teaching/teaching-import-credential-recovery.service';
import { TeachingImportPreviewController } from '../src/teaching/teaching-import-preview.controller';
import { TeachingImportPreviewService } from '../src/teaching/teaching-import-preview.service';
import { TeachingImportsWorkerService } from '../src/teaching/teaching-imports-worker.service';
import { TeachingLearnerAccountsService } from '../src/teaching/teaching-learner-accounts.service';
import { TeachingLearnerLifecycleService } from '../src/teaching/teaching-learner-lifecycle.service';
import * as workbook from '../src/teaching/text-workbook';
import { textWorkbook } from '../src/teaching/text-workbook';
import { HttpException, type INestApplication, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import http from 'supertest';
import { fromBuffer } from 'yauzl';

describe('r12-durable-import-postgres', () => {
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
    heldResponse?.destroy(); heldPolicyResponse?.destroy(); heldIdentityResponse?.destroy();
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
    expect(receipt.items!).toMatchObject([
      { credentialRecipient: null, credentialAvailable: false, credentialState: 'pending' },
      { credentialRecipient: null, credentialAvailable: false, credentialState: 'pending' },
    ]);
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
    const selection = { operationIds: stored.rows.map(row => row.identityOperationId!) };
    const saved = await imports.passwordRecords(request(), id('batch'), selection, id('space-a'));
    const reupload = { ...await input(['学员甲', '学员乙', '补建学员'], 'NewlyImported!123'), operationId: id('reupload'), createLineNumbers: [4], skipLineNumbers: [2, 3] };
    await imports.confirm(request(), id('class'), reupload, id('space-a')); await drain();
    const reuploaded = await detail('teacher', reupload.operationId);
    expect(reuploaded.summary).toMatchObject({ skipped: 2, created: 1, failed: 0 });
    expect(reuploaded.items!).toMatchObject([
      { username: '学员甲', status: 'skipped', errorCode: 'ALREADY_ENROLLED' },
      { username: '学员乙', status: 'skipped', errorCode: 'ALREADY_ENROLLED' },
      { username: '补建学员', status: 'completed' },
    ]);
    expect(createCount()).toBe(3);
    const after = await Promise.all(facts.map(user => scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: user.id } }))));
    expect(after).toEqual(facts);
    await expect(imports.passwordRecords(request(), id('batch'), selection, id('space-a'))).resolves.toEqual(saved);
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

  it('renews expired execution material for the same import operation and preserves the original actor and target', async () => {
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
    const selection = { operationIds: [accepted.id] };
    const saved = await imports.passwordRecords(request('admin'), id('batch'), selection, id('space-a'));
    expect(saved.items).toMatchObject([{ password: 'RecoveredQueued!123' }]);
    await expect(imports.passwordRecords(request(), id('batch'), selection, id('space-a'))).resolves.toEqual(saved);
  });

  it('allows D39 current co-teachers and administrators to read the saved password and denies the unrelated teacher', async () => {
    await confirm(['已保存密码'], 'CurrentSavedPassword!123'); await drain();
    const row = (await storedBatch()).rows[0];
    const op = await operation(row.identityOperationId!);
    const selection = { operationIds: [op.id] };
    expect((await detail('copartner')).summary.created).toBe(1);
    const saved = await imports.passwordRecords(request(), id('batch'), selection, id('space-a'));
    expect(saved.items).toMatchObject([{ password: 'CurrentSavedPassword!123' }]);
    for (const actor of ['copartner', 'admin']) {
      await expect(imports.passwordRecords(request(actor), id('batch'), selection, id('space-a'))).resolves.toEqual(saved);
    }
    await expect(imports.passwordRecords(request('outsider'), id('batch'), selection, id('space-a'))).rejects.toThrow();
    expect(await operation(op.id)).toEqual(op);
    expect(op.actorUserId).toBe(id('teacher'));
  });

  it.each(['promotion', 'disabled', 'cleared', 'directory-protected', 'moved-class'] as const)('rejects the entire password export when a selected learner becomes %s', async change => {
    await confirm(); await drain();
    const rows = (await storedBatch()).rows;
    const victim = rows[1];
    const op = await operation(victim.identityOperationId!);
    await scoped(async () => {
      if (change === 'promotion') await db.userRoleAssignment.create({ data: { id: randomUUID(), userId: victim.platformUserId!, roleId: 'role-platform-admin', scopeType: 'platform', scopeId: '' } });
      if (change === 'disabled') await db.platformUser.update({ where: { id: victim.platformUserId! }, data: { status: 'disabled' } });
      if (change === 'cleared') await db.identityAccountOperation.update({ where: { id: op.id }, data: { savedEncryptedCredential: null } });
      if (change === 'directory-protected') identities.get(op.externalSubject!)!.serviceAccountClientId = 'protected-service';
      if (change === 'moved-class') {
        await db.teachingClass.create({ data: { id: id('moved-class'), name: '转入班', cloudWorkspaceId: id('space-a'), createdByUserId: id('teacher'), expiresAt: new Date('2099-01-01'), teachers: { create: { userId: id('teacher') } } } });
        const source = await db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } });
        const target = await db.teachingClass.findUniqueOrThrow({ where: { id: id('moved-class') } });
        await classes.transferLearner(request().adminUser, source.id, victim.platformUserId!, { targetClassId: target.id, expectedVersion: source.lifecycleVersion, targetExpectedVersion: target.lifecycleVersion }, id('space-a'), request());
      }
    });
    const beforeRead = await Promise.all(rows.map(row => operation(row.identityOperationId!)));
    await expect(imports.credentials(request(), id('batch'), { operationIds: rows.map(row => row.identityOperationId!) }, id('space-a'))).rejects.toMatchObject({
      response: { code: 'PASSWORD_SELECTION_CHANGED', invalidRowIds: [victim.id] },
    });
    for (const before of beforeRead) expect(await operation(before.id)).toEqual(before);
  });

  it('repeats download of the exact selected passwords and writes formula-leading Unicode passwords as XLSX text', async () => {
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
    expect(after.items!.map(row => row.credentialState)).toEqual(['available', 'available']);
    const repeated = await imports.credentials(request(), id('batch'), { operationIds: rows.map(row => row.identityOperationId!) }, id('space-a'));
    expect(repeated).toEqual(file);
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
    await expect(imports.passwordRecords(request('admin'), id('batch'), { operationIds: [final.id] }, id('space-a')))
      .resolves.toMatchObject({ items: [{ password: createdInputs[0].credentials[0].value }] });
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


  it('returns HTTP202 before execution and serves protected progress, CSV and repeatable XLSX with no-store', async () => {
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
    expect(repeated.status).toBe(200);
    expect(repeated.headers['cache-control']).toBe('no-store');
    expect(repeated.headers['content-length']).toBe(credentials.headers['content-length']);
    expect(createCount()).toBe(1);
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

  it('retries XLSX generation as a read and preserves every selected saved password', async () => {
    await confirm(); await drain();
    const rows = (await storedBatch()).rows;
    const before = await Promise.all(rows.map(row => operation(row.identityOperationId!)));
    const failedArtifact = jest.spyOn(workbook, 'textWorkbook').mockImplementationOnce(() => { throw new Error('controlled XLSX generation failure'); });
    try {
      await expect(imports.credentials(request(), id('batch'), { operationIds: before.map(op => op.id) }, id('space-a'))).rejects.toThrow();
    } finally {
      failedArtifact.mockRestore();
    }
    const selected = { operationIds: before.map(op => op.id) };
    const retried = await imports.credentials(request(), id('batch'), selected, id('space-a'));
    expect(Buffer.isBuffer(retried)).toBe(true);
    const saved = await imports.passwordRecords(request(), id('batch'), selected, id('space-a'));
    expect(saved.items).toHaveLength(before.length);
    const directoryPasswords = new Map(createdInputs.map(input => [input.username, input.credentials[0].value]));
    for (const item of saved.items) expect(item.password).toBe(directoryPasswords.get(learnerTechnicalUsername(item.userId)));
    for (const original of before) expect(await operation(original.id)).toEqual(original);
    expect(createCount()).toBe(2);
  });

  it('keeps completed passwords readable after the execution material deadline without renewing the operation', async () => {
    await confirm(['完成后可读'], 'NoReadDeadline!123'); await drain();
    const row = (await storedBatch()).rows[0];
    const complete = await operation(row.identityOperationId!);
    expect(complete.credentialMaterialExpiresAt).toBeInstanceOf(Date);
    const future = complete.credentialMaterialExpiresAt!.getTime() + 1;
    jest.useFakeTimers({ now: future, doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    const selected = { operationIds: [complete.id] };
    try {
      expect((await detail()).items![0]).toMatchObject({ credentialAvailable: true, credentialExpiresAt: null });
      const saved = await imports.passwordRecords(request(), id('batch'), selected, id('space-a'));
      expect(saved.items).toMatchObject([{ password: 'NoReadDeadline!123' }]);
      await expect(imports.passwordRecords(request(), id('batch'), selected, id('space-a'))).resolves.toEqual(saved);
    } finally { jest.useRealTimers(); }
    expect(await operation(complete.id)).toEqual(complete);
    expect(createCount()).toBe(1);
  });

  it('rejects new legacy recovery requests and serves existing history with its original authorization', async () => {
    await confirm(['旧恢复历史'], 'HistoricalPassword!123'); await drain();
    const row = (await storedBatch()).rows[0];
    const original = await operation(row.identityOperationId!);
    const payload = { operationId: id('new-recovery'), mode: 'delivery_lost' as const, confirmPasswordReplacement: true,
      items: [{ rowId: row.id, sourceOperationId: original.id, expectedCredentialVersion: original.credentialVersion!, expectedIdentityVersion: 0 }] };
    for (const attempted of [recovery.candidates(request(), id('batch'), { mode: 'delivery_lost' }, id('space-a')),
      recovery.create(request(), id('batch'), payload, id('space-a'))]) {
      await expect(attempted).rejects.toMatchObject({ status: 410, response: { code: 'CREDENTIAL_RECOVERY_REMOVED' } });
    }
    expect(await scoped(() => db.importCredentialRecovery.count({ where: { batchId: id('batch') } }))).toBe(0);

    const recoveryId = id('historical-recovery');
    const resetId = id('historical-reset');
    await scoped(async () => {
      await db.identityAccountOperation.create({ data: { id: resetId, actorUserId: id('teacher'), targetUserId: original.targetUserId,
        type: 'learner_password', state: 'failed', stage: 'failed', issuer: issuer(), externalSubject: original.externalSubject,
        requestHash: 'historical-reset', requestData: { classId: id('class') }, errorCode: 'directory_rejected' } });
      await db.importCredentialRecovery.create({ data: { id: recoveryId, batchId: id('batch'), actorUserId: id('teacher'), requestHash: 'historical',
        rows: { create: { operationId: resetId, importRowId: row.id } } } });
    });
    const auth = { authorization: 'Bearer teacher.fixture.signature', 'x-cloud-workspace-id': id('space-a') };
    const history = `/admin/teaching/imports/${id('batch')}/credential-recoveries`;
    await http(app.getHttpServer()).get(`/admin/teaching/imports/${id('batch')}/credential-recovery-candidates`).set(auth).expect(404);
    await http(app.getHttpServer()).post(history).set(auth).send(payload).expect(404);
    const list = await http(app.getHttpServer()).get(history).set(auth).expect(200).expect('Cache-Control', 'no-store');
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0]).toMatchObject({ id: recoveryId, actorUserId: id('teacher'), summary: { total: 1, failed: 1 } });
    const receipt = await http(app.getHttpServer()).get(`${history}/${recoveryId}`).set(auth).expect(200).expect('Cache-Control', 'no-store');
    expect(receipt.body.items).toMatchObject([{ rowId: row.id, operationId: resetId, status: 'failed', errorCode: 'directory_rejected' }]);
    expect(JSON.stringify(receipt.body)).not.toContain('HistoricalPassword!123');
    const outsider = { ...auth, authorization: 'Bearer outsider.fixture.signature' };
    await http(app.getHttpServer()).get(`${history}/${recoveryId}`).set(outsider).expect(404);
    await scoped(() => db.identityAccountOperation.update({ where: { id: resetId }, data: { state: 'preparing', stage: 'awaiting_validation', errorCode: null } }));
    await http(app.getHttpServer()).post(`${history}/${recoveryId}/stop`).set(outsider).expect(404);
    expect(await operation(resetId)).toMatchObject({ state: 'preparing', stage: 'awaiting_validation' });
    const stopped = await http(app.getHttpServer()).post(`${history}/${recoveryId}/stop`).set(auth).expect(201).expect('Cache-Control', 'no-store');
    expect(stopped.body).toMatchObject({ id: recoveryId, status: 'stopped', summary: { stopped: 1 } });
    const retryReceipt = await http(app.getHttpServer()).post(`${history}/${recoveryId}/retry`).set(auth).send({}).expect(201).expect('Cache-Control', 'no-store');
    expect(retryReceipt.body).toMatchObject({ id: recoveryId, status: 'stopped', summary: { stopped: 1 } });
    expect(await operation(resetId)).toMatchObject({ state: 'superseded', stage: 'recovery_stopped' });
    expect(await operation(original.id)).toEqual(original);
    expect(directoryCalls.filter(call => call.method === 'PUT')).toHaveLength(0);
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

  it('keeps a late confirmed create and its saved password after the original execution material expires', async () => {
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
      expect(op.savedEncryptedCredential).toBeTruthy();
      expect((await detail()).items![0].credentialAvailable).toBe(true);
      await expect(imports.passwordRecords(request(), id('batch'), { operationIds: [op.id] }, id('space-a')))
        .resolves.toMatchObject({ items: [{ password: createdInputs[0].credentials[0].value }] });
      expect(createCount()).toBe(1);
    } finally {
      jest.useRealTimers();
      if (configuredTtl === undefined) delete process.env.IDENTITY_CREDENTIAL_TTL_SECONDS;
      else process.env.IDENTITY_CREDENTIAL_TTL_SECONDS = configuredTtl;
    }
  });

  it('fails a slow saved-password export if the requesting teacher is disabled during validation', async () => {
    await confirm(['领取时接收人停用']); await drain();
    const row = (await storedBatch()).rows[0];
    const original = await operation(row.identityOperationId!);
    onIdentityRead = async () => { identities.get(id('subject-teacher'))!.enabled = false; };
    await expect(imports.credentials(request(), id('batch'), { operationIds: [original.id] }, id('space-a'))).rejects.toThrow();
    const current = await operation(original.id);
    expect(current.credentialClaimedAt).toBeNull();
    expect(current.encryptedCredential).toBe(original.encryptedCredential);
    expect(directoryCalls.filter(call => call.method === 'PUT')).toHaveLength(0);
  });


  it('rolls back a failing export audit and allows the same saved password to be exported again', async () => {
    await confirm(['下载审计失败']); await drain();
    const row = (await storedBatch()).rows[0];
    const op = await operation(row.identityOperationId!);
    const selected = { operationIds: [op.id] };
    const action = 'teaching_import_passwords_download';
    const trigger = id('reject_export_audit').replace(/-/g, '_');
    await scoped(() => db.$executeRawUnsafe(`CREATE FUNCTION "${trigger}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'controlled export audit failure'; END; $$`));
    try {
      await scoped(() => db.$executeRawUnsafe(`CREATE CONSTRAINT TRIGGER "${trigger}" AFTER INSERT ON "PlatformAuditEvent"
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.action = '${action}') EXECUTE FUNCTION "${trigger}"()`));
      await expect(imports.credentials(request(), id('batch'), selected, id('space-a'))).rejects.toThrow('controlled export audit failure');
    } finally {
      await scoped(() => db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${trigger}" ON "PlatformAuditEvent"`));
      await scoped(() => db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "${trigger}"()`));
    }
    const exportAudits = () => scoped(() => db.platformAuditEvent.count({ where: { actorUserId: id('teacher'), action } }));
    expect(await exportAudits()).toBe(0);
    expect(await operation(op.id)).toEqual(op);
    expect(Buffer.isBuffer(await imports.credentials(request(), id('batch'), selected, id('space-a')))).toBe(true);
    expect(await exportAudits()).toBe(1);
    expect(createCount()).toBe(1);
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
});
});

describe('r11-import-preview-postgres', () => {
const databaseUrl = process.env.R12_TEST_DATABASE_URL;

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
});
