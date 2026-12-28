import { HttpException, NotFoundException, ServiceUnavailableException, UnauthorizedException, type INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import http from 'supertest';
import { ADMIN_REPOSITORY } from '../src/admin/admin.repository';
import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { OidcJwtVerifier } from '../src/admin/oidc-jwt-verifier';
import { OidcPrincipalResolver } from '../src/admin/oidc-principal-resolver';
import { KeycloakIdentityService } from '../src/auth/keycloak-identity.service';
import { AuthorizationController } from '../src/authorization/authorization.controller';
import { configureApp } from '../src/bootstrap/configure-app';
import { TeachingController } from '../src/teaching/teaching.controller';
import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import { runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { PrismaService } from '../src/database/prisma.service';
import { IdentityDirectoryTimeout, IdentityDirectoryValidation, KeycloakAccountProvisioner } from '../src/identity/keycloak-account-provisioner';
import { PlatformAccountsService } from '../src/identity/platform-accounts.service';
import { ClassIdentityWorkerService } from '../src/teaching/class-identity-worker.service';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingLearnerAccountsService } from '../src/teaching/teaching-learner-accounts.service';
import { TeachingLearnerLifecycleService } from '../src/teaching/teaching-learner-lifecycle.service';

const databaseUrl = process.env.R04_TEST_DATABASE_URL;
(databaseUrl ? describe : describe.skip)('R0.4 learner account lifecycle against isolated PostgreSQL and directory faults', () => {
  let db: PrismaService;
  let app: INestApplication;
  let access: PlatformAccessService;
  let classes: TeachingClassService;
  let lifecycle: TeachingLearnerLifecycleService;
  let worker: ClassIdentityWorkerService;
  let prefix: string;
  const originalEnv = { ...process.env };
  const issuer = 'http://r04-isolated.invalid/realms/test';
  type Identity = { id: string; username: string; displayName: string; enabled: boolean; protectedIdentity: boolean };
  const identities = new Map<string, Identity>();
  const directory = {
    getUser: jest.fn(async (subject: string) => {
      const identity = identities.get(subject);
      if (!identity) throw new NotFoundException('原身份不存在');
      return { ...identity };
    }),
    learnerIdentity: jest.fn(async (subject: string): Promise<Identity> => directory.getUser(subject)),
    setEnabled: jest.fn(async (subject: string, enabled: boolean) => { identities.get(subject)!.enabled = enabled; }),
    logout: jest.fn(async () => undefined),
    resetPassword: jest.fn(async (_subject: string, _password: string) => undefined),
    deleteUser: jest.fn(async (subject: string) => { identities.delete(subject); }),
    createUser: jest.fn(async ({ username, displayName }: { username: string; displayName: string }) => {
      const subject = `subject-${randomUUID()}`;
      identities.set(subject, { id: subject, username, displayName, enabled: true, protectedIdentity: false });
      return { id: subject };
    }),
  };
  const id = (name: string) => `${prefix}-${name}`;
  const scoped = <T>(work: () => Promise<T>) => runInSystemCloudWorkspaceScope(work);
  const request = (name = 'teacher'): AuthenticatedPlatformRequest => ({
    headers: {}, adminUser: { id: id(name), username: id(name), role: name === 'admin' ? 'admin' : 'user', isPlatformManager: name === 'admin' },
    authContext: { source: 'web', oauthClientId: 'fixture' },
  } as AuthenticatedPlatformRequest);
  const read = () => scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: id('learner') }, include: accountAccessInclude }));
  const operation = (operationId: string) => db.identityAccountOperation.findUniqueOrThrow({ where: { id: operationId } });
  const input = async (name: string) => ({ operationId: id(name), expectedVersion: (await read()).identitySyncVersion });
  const addUnrelatedLearner = async (name: string) => {
    const target = await classes.get(request().adminUser, id('class'), id('space-a'));
    const accounts = new TeachingLearnerAccountsService(db, access, classes, directory as unknown as KeycloakAccountProvisioner, lifecycle);
    const receipt = await accounts.create(request(), id('class'), { operationId: id(`unrelated-${name}`), username: `unrelated-${name}`, expectedVersion: target.lifecycleVersion }, id('space-a'));
    expect(receipt.state).toBe('completed');
    return receipt;
  };

  const endpoint = (method: 'post' | 'patch', path: string) => http(app.getHttpServer())[method](path)
    .set('authorization', 'Bearer admin.fixture.signature').set('x-cloud-workspace-id', id('space-a'));
  const pendingMessage = '账号有未完成的身份操作，请先在账号操作记录中核验原操作。';
  const action = async (name: string, status: 'active' | 'disabled') => lifecycle.status(request(), id('learner'), { ...await input(name), status });

  beforeAll(async () => {
    if (!['localhost', '127.0.0.1', '::1', 'm02-postgres', 'r12-postgres', 'teaching-ci-postgres'].includes(new URL(databaseUrl!).hostname)) throw new Error('R0.4 requires the isolated local PostgreSQL container');
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.OIDC_ISSUER = issuer;
    process.env.PLATFORM_AUTH_MODE = 'keycloak';
    process.env.OIDC_UNIFIED_CLIENT_ID = 'cyber-range';
    process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY = 'de'.repeat(32);
    db = new PrismaService({ datasources: { db: { url: databaseUrl! } } });
    access = new PlatformAccessService(db);
    classes = new TeachingClassService(db, access);
    lifecycle = new TeachingLearnerLifecycleService(db, access, classes, directory as unknown as KeycloakAccountProvisioner);
    worker = new ClassIdentityWorkerService(db, directory as unknown as KeycloakAccountProvisioner);
    await access.ensurePresetRoles();
    const module = await Test.createTestingModule({
      controllers: [TeachingController, AuthorizationController],
      providers: [AdminAuthGuard, OidcPrincipalResolver,
        { provide: PlatformAccessService, useValue: access }, { provide: TeachingClassService, useValue: classes },
        { provide: PrismaService, useValue: db },
        { provide: OidcJwtVerifier, useValue: { verifyAccessToken: async (token: string) => ({ issuer, subject: id(`subject-${token.split('.')[0]}`), authorizedParty: 'cyber-range' }) } },
        { provide: KeycloakIdentityService, useValue: { confirmActive: async (subject: string) => {
          const identity = identities.get(subject);
          if (!identity?.enabled) throw new UnauthorizedException('Fixture identity disabled');
          return { username: identity.username };
        } } },
        { provide: ADMIN_REPOSITORY, useValue: { getPlatformUserByOidcIdentity: (oidcIssuer: string, oidcSubject: string) => db.platformUser.findUnique({ where: { oidcIssuer_oidcSubject: { oidcIssuer, oidcSubject } } }) } },
      ],
    }).compile();
    app = module.createNestApplication(); configureApp(app); await app.init();
  });
  beforeEach(async () => scoped(async () => {
    prefix = `r04-${randomUUID().slice(0, 12)}`;
    identities.clear(); jest.clearAllMocks();
    directory.getUser.mockImplementation(async subject => {
      const identity = identities.get(subject);
      if (!identity) throw new NotFoundException('原身份不存在');
      return { ...identity };
    });
    directory.learnerIdentity.mockImplementation(subject => directory.getUser(subject));
    directory.deleteUser.mockImplementation(async subject => { identities.delete(subject); });
    await db.cloudWorkspace.createMany({ data: ['a', 'b'].map(name => ({ id: id(`space-${name}`), provider: 'alibaba_cloud', accountUid: id(`account-${name}`), displayName: name })) });
    for (const name of ['admin', 'teacher', 'outsider', 'foreign', 'learner']) {
      const learner = name === 'learner';
      const workspaceId = name === 'admin' ? null : id(name === 'foreign' ? 'space-b' : 'space-a');
      const subject = id(`subject-${name}`);
      identities.set(subject, { id: subject, username: id(name), displayName: name, enabled: true, protectedIdentity: false });
      await db.platformUser.create({ data: { id: id(name), username: id(name), loginUsername: id(name), passwordHash: '', oidcIssuer: issuer,
        oidcSubject: subject, lifecycleType: learner ? 'class_managed' : 'staff', cloudWorkspaceId: workspaceId } });
      await db.userRoleAssignment.create({ data: { id: id(`grant-${name}`), userId: id(name), roleId: learner ? 'role-learner' : name === 'admin' ? 'role-platform-admin' : 'role-teacher',
        scopeType: learner || name === 'admin' ? 'platform' : 'workspace', scopeId: learner || name === 'admin' ? '' : workspaceId! } });
      if (workspaceId && !learner) await db.workspaceMembership.create({ data: { id: randomUUID(), userId: id(name), cloudWorkspaceId: workspaceId, source: 'fixture' } });
    }
    await db.teachingClass.create({ data: { id: id('class'), name: '本班', code: id('code'), cloudWorkspaceId: id('space-a'), createdByUserId: id('teacher'),
      expiresAt: new Date('2099-01-01'), teachers: { create: { userId: id('teacher') } } } });
    await db.teachingClass.create({ data: { id: id('other-class'), name: '其他班', cloudWorkspaceId: id('space-a'), createdByUserId: id('outsider'),
      expiresAt: new Date('2099-01-01'), teachers: { create: { userId: id('outsider') } } } });
    await db.classEnrollment.create({ data: { id: id('enrollment'), classId: id('class'), userId: id('learner'), username: '学员一', normalizedUsername: '学员一' } });
  }));
  afterEach(async () => scoped(async () => {
    const users = await db.platformUser.findMany({ where: { OR: [{ id: { startsWith: prefix } }, { classEnrollments: { some: { classId: { startsWith: prefix } } } }] }, select: { id: true } });
    const userIds = users.map(user => user.id);
    await db.billingLedgerResource.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.provisionJob.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.rangeInstance.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.rangeTemplate.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.platformAuditEvent.deleteMany({ where: { OR: [{ actorUserId: { startsWith: prefix } }, { targetId: { in: userIds } }] } });
    await db.classIdentityOperation.deleteMany({ where: { userId: { in: userIds } } });
    await db.identityAccountOperation.deleteMany({ where: { OR: [{ actorUserId: { startsWith: prefix } }, { targetUserId: { in: userIds } }] } });
    await db.classEnrollment.deleteMany({ where: { userId: { in: userIds } } });
    await db.classTeacher.deleteMany({ where: { classId: { startsWith: prefix } } });
    await db.teachingClass.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.userRoleAssignment.deleteMany({ where: { userId: { in: userIds } } });
    await db.workspaceMembership.deleteMany({ where: { userId: { in: userIds } } });
    // Tombstones are permanent even in fixtures. The isolated database is discarded after the batch.
    await db.platformUser.deleteMany({ where: { id: { in: userIds }, accountDeletedAt: null } });
    await db.platformRole.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.cloudWorkspace.deleteMany({ where: { id: { startsWith: prefix }, platformUserRows: { none: {} } } });
  }));
  afterAll(async () => { await app?.close(); await db?.$disconnect(); process.env = originalEnv; });

  it('disables and restores only the owned manual reason, with bounded directory writes and unchanged identity', async () => {
    const before = await read();
    await action('disable', 'disabled');
    expect((await operation(id('disable'))).state).toBe('completed');
    expect(accountAccessIssue(await read())).toBeTruthy();
    expect(identities.get(before.oidcSubject!)!.enabled).toBe(false);
    expect(directory.logout).toHaveBeenCalledWith(before.oidcSubject);
    await action('enable', 'active');
    const after = await read();
    expect(accountAccessIssue(after)).toBeNull();
    expect([after.id, after.oidcIssuer, after.oidcSubject, after.loginUsername]).toEqual([before.id, before.oidcIssuer, before.oidcSubject, before.loginUsername]);
    expect(directory.setEnabled.mock.calls.every(([subject]) => subject === before.oidcSubject)).toBe(true);
  });

  it.each(['external_disabled', 'class_expired:class:enrollment:1'])('does not clear %s by enabling or resetting a password', async reason => {
    await scoped(() => db.platformUser.update({ where: { id: id('learner') }, data: { status: 'disabled', accessBlockReasons: [reason] } }));
    identities.get(id('subject-learner'))!.enabled = false;
    await expect(action('enable', 'active')).rejects.toThrow();
    await lifecycle.password(request(), id('learner'), { ...await input('password'), password: 'SyntheticReset!123' }).catch(() => undefined);
    const user = await read();
    expect(user.accessBlockReasons).toContain(reason);
    expect(accountAccessIssue(user)).toBeTruthy();
    expect(directory.setEnabled.mock.calls.some(([, enabled]) => enabled)).toBe(false);
  });

  it('deduplicates concurrent password resets and audits each repeatable read of the saved value', async () => {
    const payload = { ...await input('reset'), password: 'SyntheticReset!123' };
    await Promise.all([lifecycle.password(request(), id('learner'), payload), lifecycle.password(request(), id('learner'), payload)]);
    expect((await operation(payload.operationId)).state).toBe('completed');
    expect(directory.resetPassword).toHaveBeenCalledTimes(1);
    expect(directory.logout).toHaveBeenCalledTimes(1);
    const records = await Promise.all([lifecycle.credential(request(), payload.operationId), lifecycle.credential(request(), payload.operationId)]);
    expect(records[0]).toMatchObject({ userId: id('learner'), classId: id('class'), operationId: payload.operationId,
      password: payload.password, passwordMeaning: 'platform_last_set' });
    expect(records[1]).toEqual(records[0]);
    expect(directory.resetPassword).toHaveBeenCalledTimes(1);
    expect(directory.logout).toHaveBeenCalledTimes(1);
    expect((await operation(payload.operationId)).credentialClaimedAt).toBeNull();
    expect(JSON.stringify(await lifecycle.operation(request(), payload.operationId))).not.toContain(payload.password);
    const audit = await db.platformAuditEvent.findMany({ where: { targetId: id('learner') } });
    expect(JSON.stringify(audit)).not.toMatch(/SyntheticReset|encryptedCredential/);
    const reads = audit.filter(event => event.action === 'teaching_learner_password_read');
    expect(reads).toHaveLength(2);
    for (const event of reads) expect(event).toMatchObject({ actorUserId: id('teacher'), changes: { operationId: payload.operationId } });
    await expect(lifecycle.password(request(), id('learner'), { ...payload, password: 'DifferentReset!123' })).rejects.toThrow();
  });

  it('finishes a single password reset after unrelated enrollment growth without another PUT', async () => {
    directory.logout.mockRejectedValueOnce(new ServiceUnavailableException('controlled session revocation interruption'));
    const payload = { ...await input('password-member-growth'), password: 'SingleResetGrowth!123' };
    await lifecycle.password(request(), id('learner'), payload);
    const pending = await operation(payload.operationId);
    expect(pending).toMatchObject({ state: 'pending', stage: 'password_updated' });
    await addUnrelatedLearner('password');
    const currentClass = await classes.get(request().adminUser, id('class'), id('space-a'));
    expect(currentClass.lifecycleVersion).toBeGreaterThan((pending.requestData as { classVersion: number }).classVersion);
    await lifecycle.retry(request(), payload.operationId);
    expect((await operation(payload.operationId)).state).toBe('completed');
    expect(directory.resetPassword).toHaveBeenCalledTimes(1);
    expect(directory.logout).toHaveBeenCalledTimes(2);
    expect(await lifecycle.credential(request(), payload.operationId)).toMatchObject({ password: payload.password });
  });

  it('finishes a disable after unrelated enrollment growth without another disable write', async () => {
    directory.logout.mockRejectedValueOnce(new ServiceUnavailableException('controlled logout interruption'));
    await action('disable-member-growth', 'disabled');
    expect(await operation(id('disable-member-growth'))).toMatchObject({ state: 'pending', stage: 'disable_requested' });
    await addUnrelatedLearner('disable');
    await lifecycle.retry(request(), id('disable-member-growth'));
    expect((await operation(id('disable-member-growth'))).state).toBe('completed');
    expect(directory.setEnabled.mock.calls).toEqual([[id('subject-learner'), false]]);
    expect((await read()).accessBlockReasons).toContain(`teacher_manual_disabled:${id('class')}`);
    expect((await read()).status).toBe('disabled');
  });

  it('keeps a single password reset pending when its confirmed target becomes protected before session revocation', async () => {
    directory.logout.mockRejectedValueOnce(new ServiceUnavailableException('controlled logout interruption'));
    const payload = { ...await input('protected-after-put'), password: 'ProtectedAfterWrite!123' };
    await lifecycle.password(request(), id('learner'), payload);
    expect((await operation(payload.operationId)).stage).toBe('password_updated');
    identities.get(id('subject-learner'))!.protectedIdentity = true;
    await lifecycle.retry(request(), payload.operationId);
    expect((await operation(payload.operationId)).state).toBe('pending');
    expect(directory.resetPassword).toHaveBeenCalledTimes(1);
    expect(directory.logout).toHaveBeenCalledTimes(1);
    expect((await read()).accessBlockReasons).toContain('password_reset_pending');
  });

  it('rejects foreign headers, unrelated teachers, stale account versions and actual privileged capabilities', async () => {
    const payload = await input('denied');
    await expect(lifecycle.deleteAccount(request(), id('learner'), payload, id('space-b'))).rejects.toThrow();
    await expect(lifecycle.deleteAccount(request('outsider'), id('learner'), payload)).rejects.toThrow();
    await expect(lifecycle.deleteAccount(request('foreign'), id('learner'), payload)).rejects.toThrow();
    await expect(lifecycle.deleteAccount(request(), id('learner'), { ...payload, expectedVersion: -1 })).rejects.toThrow();
    await db.platformRole.create({ data: { id: id('custom-role'), key: id('custom-role'), name: '自定义维护能力', description: 'fixture', permissions: { create: { permission: 'range.instance.create' } } } });
    await db.userRoleAssignment.create({ data: { id: id('privileged-grant'), userId: id('learner'), roleId: id('custom-role'), scopeType: 'workspace', scopeId: id('space-a') } });
    await expect(lifecycle.deleteAccount(request(), id('learner'), await input('privileged'))).rejects.toThrow();
    expect(directory.deleteUser).not.toHaveBeenCalled();
    expect((await read()).status).toBe('active');
  });

  it('protects service and externally privileged identities using directory evidence', async () => {
    identities.get(id('subject-learner'))!.protectedIdentity = true;
    await expect(lifecycle.deleteAccount(request(), id('learner'), await input('service-account'))).rejects.toThrow();
    expect(directory.deleteUser).not.toHaveBeenCalled();
  });

  it('closes access before an uncertain delete and confirms only the original subject 404 without repeating DELETE', async () => {
    directory.deleteUser.mockImplementationOnce(async () => { throw new IdentityDirectoryTimeout(); });
    const payload = await input('delete-unknown');
    const accepted = await lifecycle.deleteAccount(request(), id('learner'), payload);
    expect(accepted).not.toHaveProperty('accepted', false);
    expect(accepted).toMatchObject({ operationId: payload.operationId, state: 'identity_unconfirmed' });
    expect(accountAccessIssue(await read())).toBeTruthy();
    expect((await operation(payload.operationId)).state).not.toBe('completed');
    const beforeAuthFailure = await lifecycle.operation(request(), payload.operationId);
    directory.getUser.mockRejectedValueOnce(new ServiceUnavailableException('目录认证/服务故障'));
    await lifecycle.reconcile(request(), payload.operationId, { expectedUpdatedAt: beforeAuthFailure.updatedAt.toISOString() }).catch(() => undefined);
    expect((await operation(payload.operationId)).state).not.toBe('completed');
    expect((await read()).accountDeletedAt).toBeNull();
    identities.delete(id('subject-learner'));
    const latest = await lifecycle.operation(request(), payload.operationId);
    await lifecycle.reconcile(request(), payload.operationId, { expectedUpdatedAt: latest.updatedAt.toISOString() });
    expect((await operation(payload.operationId)).state).toBe('completed');
    expect((await read()).accountDeletedAt).not.toBeNull();
    expect(directory.deleteUser).toHaveBeenCalledTimes(1);
    expect(directory.getUser.mock.calls.every(([subject]) => subject === id('subject-learner'))).toBe(true);
  });

  it('preserves owner, ledger, state and cleanup context while making the deletion tombstone permanent', async () => {
    const before = await read();
    await scoped(async () => {
      await db.rangeInstance.create({ data: { id: id('instance'), name: '保留实例', cloudWorkspaceId: id('space-a'), ownerUserId: before.id, createdBy: before.id, status: 'running', resourceSummary: { instanceId: 'cloud-original' } } });
      await db.provisionJob.create({ data: { id: id('cleanup'), rangeInstanceId: id('instance'), cloudWorkspaceId: id('space-a'), jobType: 'destroy', triggeredBy: before.id, topologySnapshot: { ownerUserId: before.id, accountUid: 'frozen-account' } } });
      await db.billingLedgerResource.create({ data: { id: id('ledger'), cloudWorkspaceId: id('space-a'), regionId: 'cn-test', cloudResourceId: 'cloud-original', cloudResourceType: 'ecs', billingScope: 'user', ownerUserId: before.id, rangeInstanceId: id('instance'), sourceProvisionJobId: id('cleanup'), billingStartAt: new Date() } });
    });
    await lifecycle.deleteAccount(request(), before.id, await input('delete'));
    const after = await read();
    expect(after.accountDeletedAt).not.toBeNull();
    expect([after.id, after.oidcIssuer, after.oidcSubject, after.loginUsername]).toEqual([before.id, before.oidcIssuer, before.oidcSubject, before.loginUsername]);
    expect((await db.classEnrollment.findUniqueOrThrow({ where: { id: id('enrollment') } })).removedAt).not.toBeNull();
    expect(await db.rangeInstance.findUniqueOrThrow({ where: { id: id('instance') } })).toMatchObject({ ownerUserId: before.id, status: 'running', resourceSummary: { instanceId: 'cloud-original' } });
    expect(await db.provisionJob.findUniqueOrThrow({ where: { id: id('cleanup') } })).toMatchObject({ triggeredBy: before.id, topologySnapshot: { ownerUserId: before.id, accountUid: 'frozen-account' } });
    expect(await db.billingLedgerResource.findUniqueOrThrow({ where: { id: id('ledger') } })).toMatchObject({ ownerUserId: before.id, sourceProvisionJobId: id('cleanup') });
    await expect(scoped(() => db.platformUser.update({ where: { id: before.id }, data: { accountDeletedAt: null, status: 'active', accessBlockReasons: [] } }))).rejects.toThrow();
    await expect(scoped(() => db.platformUser.update({ where: { id: before.id }, data: { oidcSubject: 'replacement-subject' } }))).rejects.toThrow();
    const adminAccounts = new PlatformAccountsService(db, access, directory as unknown as KeycloakAccountProvisioner);
    await expect(adminAccounts.setStatus(request('admin'), before.id, { operationId: id('admin-restore'), status: 'active' })).rejects.toThrow();
    await expect(adminAccounts.adopt(request('admin'), { operationId: id('readopt'), subject: before.oidcSubject!, roles: [{ roleKey: 'learner', scopeType: 'platform', scopeId: '' }] })).rejects.toThrow();
    await db.userRoleAssignment.create({ data: { id: id('added-admin'), userId: before.id, roleId: 'role-platform-admin', scopeType: 'platform' } });
    await db.classIdentityOperation.create({ data: { id: id('stale-restore'), userId: before.id, classId: id('class'), enrollmentId: id('enrollment'),
      accountVersion: before.identitySyncVersion, action: 'restore', reason: 'class_expired:class:enrollment:1', issuer, subject: before.oidcSubject!, state: 'identity_unconfirmed', stage: 'enable_requested' } });
    await worker.runOnce();
    expect((await db.classIdentityOperation.findUniqueOrThrow({ where: { id: id('stale-restore') } })).state).toBe('superseded');
    expect(accountAccessIssue(await read())).toBeTruthy();
    expect(identities.has(before.oidcSubject!)).toBe(false);
    expect(directory.setEnabled.mock.calls.some(([, enabled]) => enabled)).toBe(false);
    const creator = new TeachingLearnerAccountsService(db, access, classes, directory as unknown as KeycloakAccountProvisioner, lifecycle);
    const currentClass = await db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } });
    const rebuilt = await creator.create(request(), id('class'), { operationId: id('same-name-create'), username: '学员一', expectedVersion: currentClass.lifecycleVersion });
    expect(rebuilt.state).toBe('completed');
    expect(rebuilt.userId).not.toBe(before.id);
    const replacement = await db.platformUser.findUniqueOrThrow({ where: { id: rebuilt.userId } });
    expect(replacement.oidcSubject).not.toBe(before.oidcSubject);
    expect((await db.rangeInstance.findUniqueOrThrow({ where: { id: id('instance') } })).ownerUserId).toBe(before.id);
    expect((await db.billingLedgerResource.findUniqueOrThrow({ where: { id: id('ledger') } })).ownerUserId).toBe(before.id);
  });
  it('allows administrator and current co-teacher reads while rejecting global mutation and stale scoped access', async () => {
    const original = { ...await input('scoped-reset'), password: 'ScopedReset!123' };
    await lifecycle.password(request(), id('learner'), original);
    const globalAccounts = new PlatformAccountsService(db, access, directory as unknown as KeycloakAccountProvisioner);
    const expected = { userId: id('learner'), classId: id('class'), operationId: original.operationId,
      password: original.password, passwordMeaning: 'platform_last_set' };
    expect(await globalAccounts.credential(request('admin'), original.operationId)).toMatchObject(expected);
    expect(await globalAccounts.passwordRecord(request('admin'), id('learner'))).toMatchObject(expected);
    const metadata = await globalAccounts.operation(request('admin'), original.operationId);
    expect(metadata).toMatchObject({ credentialAvailable: true, allowedActions: ['credential'] });
    expect(JSON.stringify(metadata)).not.toContain(original.password);
    await expect(globalAccounts.retry(request('admin'), original.operationId)).rejects.toThrow('从班级中的原始操作继续');
    const current = await operation(original.operationId);
    await expect(globalAccounts.reconcile(request('admin'), current.id, { expectedUpdatedAt: current.updatedAt.toISOString() }))
      .rejects.toThrow('从班级中的原始操作核验');
    await expect(globalAccounts.credential(request('outsider'), original.operationId)).rejects.toThrow();
    await expect(lifecycle.credential(request('outsider'), original.operationId, id('space-a'))).rejects.toBeInstanceOf(NotFoundException);
    await expect(lifecycle.credential(request('foreign'), original.operationId, id('space-b'))).rejects.toBeInstanceOf(NotFoundException);
    await expect(lifecycle.credential(request('admin'), original.operationId, id('space-b'))).rejects.toBeInstanceOf(NotFoundException);
    await db.classTeacher.create({ data: { classId: id('class'), userId: id('outsider') } });
    expect(await lifecycle.credential(request('outsider'), original.operationId, id('space-a'))).toMatchObject(expected);
    await db.classTeacher.delete({ where: { classId_userId: { classId: id('class'), userId: id('outsider') } } });
    await expect(lifecycle.credential(request('outsider'), original.operationId, id('space-a'))).rejects.toBeInstanceOf(NotFoundException);
    expect(directory.resetPassword).toHaveBeenCalledTimes(1);
    expect(directory.logout).toHaveBeenCalledTimes(1);
    expect((await operation(current.id)).credentialClaimedAt).toBeNull();
    const replacement = { ...await input('replaced-scoped-reset'), password: 'NewScopedValue!123' };
    await lifecycle.password(request(), id('learner'), replacement);
    await expect(globalAccounts.credential(request('admin'), current.id)).rejects.toMatchObject({
      response: { code: 'PASSWORD_RECORD_UNAVAILABLE' },
    });
    expect(await globalAccounts.passwordRecord(request('admin'), id('learner'))).toMatchObject({
      operationId: replacement.operationId, password: replacement.password,
    });
    expect((await operation(current.id)).savedEncryptedCredential).toBeNull();
    expect(directory.resetPassword).toHaveBeenCalledTimes(2);
  });

  it('rechecks the current teacher authority when recovering the original uncertain deletion', async () => {
    directory.deleteUser.mockRejectedValueOnce(new IdentityDirectoryTimeout());
    const payload = await input('revoked-delete');
    await lifecycle.deleteAccount(request(), id('learner'), payload);
    await db.userRoleAssignment.update({ where: { id: id('grant-teacher') }, data: { status: 'revoked' } });
    const current = await operation(payload.operationId);
    await expect(lifecycle.reconcile(request(), payload.operationId, { expectedUpdatedAt: current.updatedAt.toISOString() })).rejects.toThrow();
    await expect(lifecycle.retry(request(), payload.operationId)).rejects.toThrow();
    expect(directory.deleteUser).toHaveBeenCalledTimes(1);
    expect((await read()).accountDeletedAt).toBeNull();
    expect(accountAccessIssue(await read())).toBeTruthy();
  });

  it('fences a transfer while an original deletion outcome is unresolved', async () => {
    directory.deleteUser.mockRejectedValueOnce(new IdentityDirectoryTimeout());
    const payload = await input('transferred-delete');
    await lifecycle.deleteAccount(request(), id('learner'), payload);
    await expect(scoped(() => db.classEnrollment.update({ where: { id: id('enrollment') }, data: { removedAt: new Date() } }))).rejects.toThrow();
    expect((await read()).classEnrollments[0].classId).toBe(id('class'));
    expect(directory.deleteUser).toHaveBeenCalledTimes(1);
    expect((await read()).accountDeletedAt).toBeNull();
  });

  it('keeps the applied password checkpoint when logout fails and retries only session revocation', async () => {
    directory.logout.mockRejectedValueOnce(new ServiceUnavailableException('session service offline'));
    const payload = { ...await input('logout-failure'), password: 'AppliedBeforeLogout!123' };
    await lifecycle.password(request(), id('learner'), payload);
    expect((await operation(payload.operationId)).state).not.toBe('completed');
    await expect(lifecycle.credential(request(), payload.operationId)).rejects.toThrow();
    expect(accountAccessIssue(await read())).toBeTruthy();
    await lifecycle.retry(request(), payload.operationId);
    expect((await operation(payload.operationId)).state).toBe('completed');
    expect(directory.resetPassword).toHaveBeenCalledTimes(1);
    expect(directory.logout).toHaveBeenCalledTimes(2);
    expect(await lifecycle.credential(request(), payload.operationId)).toMatchObject({ password: payload.password });
  });

  it('allows a harmless self-read grant and ignores a revoked privileged grant', async () => {
    for (const [name, permission] of [['harmless', 'account.self.read'], ['revoked-write', 'range.instance.create']]) {
      await db.platformRole.create({ data: { id: id(name), key: id(name), name, description: 'fixture', permissions: { create: { permission } } } });
      await db.userRoleAssignment.create({ data: { id: id(`grant-${name}`), userId: id('learner'), roleId: id(name), scopeType: 'platform',
        scopeId: '', status: name === 'harmless' ? 'active' : 'revoked' } });
    }
    await action('harmless-disable', 'disabled');
    expect((await operation(id('harmless-disable'))).state).toBe('completed');
    expect(directory.setEnabled).toHaveBeenCalledWith(id('subject-learner'), false);
  });

  it('keeps an unknown password write on the original operation until explicit reconciliation', async () => {
    directory.resetPassword.mockRejectedValueOnce(new IdentityDirectoryTimeout());
    const payload = { ...await input('unknown-password'), password: 'FrozenUnknownReset!123' };
    await lifecycle.password(request(), id('learner'), payload);
    const original = await lifecycle.operation(request(), payload.operationId);
    expect(original.state).toBe('identity_unconfirmed');
    await expect(access.ensurePresetRoles()).resolves.toBeUndefined();
    expect(original.allowedActions.retry).toBe(false);
    expect(original.credentialAvailable).toBe(false);
    await lifecycle.password(request(), id('learner'), payload);
    await expect(lifecycle.retry(request(), payload.operationId)).rejects.toThrow();
    expect(directory.resetPassword).toHaveBeenCalledTimes(1);
    const current = await lifecycle.operation(request(), payload.operationId);
    await lifecycle.reconcile(request(), payload.operationId, { expectedUpdatedAt: current.updatedAt.toISOString() });
    expect((await operation(payload.operationId)).state).toBe('completed');
    expect(directory.resetPassword).toHaveBeenCalledTimes(2);
    expect(directory.resetPassword.mock.calls.map(([, password]) => password)).toEqual([payload.password, payload.password]);
    expect(await lifecycle.credential(request(), payload.operationId)).toMatchObject({ password: payload.password });
  });

  it('renews an expired unknown reset explicitly for the current authorized administrator without transferring the operation', async () => {
    directory.resetPassword.mockRejectedValueOnce(new IdentityDirectoryTimeout());
    const payload = { ...await input('expired-password'), password: 'ExpiredUnconfirmed!123' };
    await lifecycle.password(request(), id('learner'), payload);
    const frozen = await operation(payload.operationId);
    await db.identityAccountOperation.update({ where: { id: frozen.id }, data: { encryptedCredential: null, credentialExpiresAt: new Date(1) } });
    await expect(lifecycle.credential(request(), frozen.id)).rejects.toThrow();
    await expect(lifecycle.retry(request(), frozen.id)).rejects.toThrow();
    expect(directory.resetPassword).toHaveBeenCalledTimes(1);
    await db.userRoleAssignment.update({ where: { id: id('grant-teacher') }, data: { status: 'revoked' } });
    const current = await lifecycle.operation(request('admin'), frozen.id, id('space-a'));
    expect(current.credentialRecoveryRequired).toBe(true);
    expect(current.allowedActions.regenerateCredential).toBe(true);
    await expect(lifecycle.reconcile(request('admin'), frozen.id, { expectedUpdatedAt: current.updatedAt.toISOString() }, id('space-a'))).rejects.toThrow();
    await lifecycle.reconcile(request('admin'), frozen.id, { expectedUpdatedAt: current.updatedAt.toISOString(), resetExpiredCredential: true, password: 'RecoveredExpired!123' }, id('space-a'));
    const recovered = await operation(frozen.id);
    expect(recovered.state).toBe('completed');
    expect([recovered.actorUserId, recovered.requestHash]).toEqual([frozen.actorUserId, frozen.requestHash]);
    expect(recovered.credentialVersion).toBeGreaterThan(frozen.credentialVersion!);
    expect((await read()).credentialVersion).toBe(recovered.credentialVersion);
    expect(directory.resetPassword.mock.calls.map(([, password]) => password)).toEqual([payload.password, 'RecoveredExpired!123']);
    const availableReceipt = await lifecycle.operation(request('admin'), frozen.id, id('space-a'));
    expect(availableReceipt.actors).toMatchObject({ initiator: { id: id('teacher') }, recovery: { id: id('admin') }, credentialRecipient: { id: id('admin') } });
    expect(availableReceipt.credentialDelivery).toMatchObject({ status: 'available', claimedAt: null, claimant: null });
    expect(JSON.stringify(availableReceipt)).not.toMatch(/RecoveredExpired!123|ExpiredUnconfirmed!123|encryptedCredential|requestHash|requestData|passwordHash/);
    await expect(lifecycle.credential(request(), frozen.id)).rejects.toThrow();
    const record = await lifecycle.credential(request('admin'), frozen.id, id('space-a'));
    expect(record).toMatchObject({ password: 'RecoveredExpired!123', userId: id('learner'), operationId: frozen.id, passwordMeaning: 'platform_last_set' });
    expect(await lifecycle.credential(request('admin'), frozen.id, id('space-a'))).toEqual(record);
    const readAgainReceipt = await lifecycle.operation(request('admin'), frozen.id, id('space-a'));
    expect(readAgainReceipt.actors).toEqual(availableReceipt.actors);
    expect(readAgainReceipt.credentialDelivery).toEqual(availableReceipt.credentialDelivery);
    expect(readAgainReceipt.credentialAvailable).toBe(true);
    expect((await operation(frozen.id)).credentialClaimedAt).toBeNull();
    expect(directory.resetPassword).toHaveBeenCalledTimes(2);
    expect(directory.logout).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(readAgainReceipt)).not.toMatch(/RecoveredExpired!123|ExpiredUnconfirmed!123|encryptedCredential|requestHash|requestData|passwordHash/);
  });

  it('terminates a known password policy rejection, preserves unrelated blocks and accepts a corrected new operation', async () => {
    await scoped(() => db.platformUser.update({ where: { id: id('learner') }, data: { status: 'disabled', accessBlockReasons: ['external_disabled'] } }));
    identities.get(id('subject-learner'))!.enabled = false;
    directory.resetPassword.mockRejectedValueOnce(new IdentityDirectoryValidation('Password policy rejected'));
    const rejected = await input('policy-rejected');
    await lifecycle.password(request(), id('learner'), { ...rejected, password: 'RejectedByDirectory!123' });
    expect(await operation(rejected.operationId)).toMatchObject({ state: 'failed', stage: 'password_policy_rejected',
      errorCode: 'identity_validation', encryptedCredential: null, executionToken: null, leaseExpiresAt: null });
    expect(await read()).toMatchObject({ status: 'disabled', identityActiveOperationId: null, accessBlockReasons: ['external_disabled'] });
    await expect(lifecycle.credential(request(), rejected.operationId)).rejects.toThrow();
    expect(directory.logout).not.toHaveBeenCalled();
    const corrected = await input('policy-corrected');
    await lifecycle.password(request(), id('learner'), { ...corrected, password: 'AcceptedCorrected!123' });
    expect((await operation(corrected.operationId)).state).toBe('completed');
    expect(await read()).toMatchObject({ status: 'disabled', identityActiveOperationId: null, accessBlockReasons: ['external_disabled'] });
    expect(directory.resetPassword.mock.calls.map(([, password]) => password)).toEqual(['RejectedByDirectory!123', 'AcceptedCorrected!123']);
    expect(directory.setEnabled).not.toHaveBeenCalled();
  });

  it('compensates an unconfirmed remote enable by disabling the exact original subject and keeping the local gate closed', async () => {
    await action('before-uncertain-enable', 'disabled');
    directory.setEnabled.mockClear();
    directory.logout.mockClear();
    let confirmationFailed = false;
    directory.getUser.mockImplementation(async subject => {
      const identity = identities.get(subject);
      if (!identity) throw new NotFoundException('原身份不存在');
      if (subject === id('subject-learner') && identity.enabled && !confirmationFailed) {
        confirmationFailed = true;
        throw new ServiceUnavailableException('Enable confirmation unavailable');
      }
      return { ...identity };
    });
    await action('uncertain-enable', 'active');
    expect(confirmationFailed).toBe(true);
    expect(await operation(id('uncertain-enable'))).toMatchObject({ state: 'pending', stage: 'enable_safety_disabled' });
    expect((await read()).status).toBe('disabled');
    expect(accountAccessIssue(await read())).toBeTruthy();
    expect(identities.get(id('subject-learner'))!.enabled).toBe(false);
    expect(directory.setEnabled.mock.calls).toEqual([[id('subject-learner'), true], [id('subject-learner'), false]]);
    expect(directory.logout).toHaveBeenCalledWith(id('subject-learner'));
    const receipt = await lifecycle.operation(request(), id('uncertain-enable'));
    expect(receipt.effects.loginAccount).toBe('pending');
  });

  it('reports a proven preflight rejection without changing the account and accepts the same request after directory recovery', async () => {
    const before = await read();
    const payload = { ...await input('preflight-unavailable'), status: 'disabled' as const };
    directory.learnerIdentity.mockRejectedValueOnce(new ServiceUnavailableException('Directory preflight unavailable'));
    const failure = await lifecycle.status(request(), id('learner'), payload).then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(HttpException);
    expect((failure as HttpException).getStatus()).toBe(503);
    expect((failure as HttpException).getResponse()).toMatchObject({ accepted: false, operationId: payload.operationId });
    expect(await db.identityAccountOperation.findUnique({ where: { id: payload.operationId } })).toBeNull();
    expect(await read()).toMatchObject({ status: before.status, identitySyncVersion: before.identitySyncVersion,
      credentialVersion: before.credentialVersion, identityActiveOperationId: before.identityActiveOperationId, accessBlockReasons: before.accessBlockReasons });
    expect(await db.platformAuditEvent.count({ where: { targetId: before.id } })).toBe(0);
    expect(directory.setEnabled).not.toHaveBeenCalled();
    expect(directory.logout).not.toHaveBeenCalled();
    const recovered = await lifecycle.status(request(), id('learner'), payload);
    expect(recovered).toMatchObject({ operationId: payload.operationId, state: 'completed' });
    expect((await operation(payload.operationId)).state).toBe('completed');
    expect(directory.setEnabled).toHaveBeenCalledTimes(1);
    expect(directory.setEnabled).toHaveBeenCalledWith(before.oidcSubject, false);
  });

  it('returns actionable HTTP409 for transfer and role grants while the original deletion is unresolved', async () => {
    directory.deleteUser.mockRejectedValueOnce(new IdentityDirectoryTimeout());
    const payload = await input('http-pending-delete');
    await lifecycle.deleteAccount(request(), id('learner'), payload);
    const before = await read();
    const source = await db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } });
    const target = await db.teachingClass.findUniqueOrThrow({ where: { id: id('other-class') } });
    const transfer = await endpoint('post', `/admin/teaching/classes/${source.id}/learners/${before.id}/transfer`).send({
      targetClassId: target.id, expectedVersion: source.lifecycleVersion, targetExpectedVersion: target.lifecycleVersion,
    }).expect(409);
    expect(transfer.body.message).toBe(pendingMessage);
    const role = await db.platformRole.findUniqueOrThrow({ where: { id: 'role-range-author' } });
    const grant = await endpoint('post', '/admin/authorization/assignments').send({ userId: before.id, roleKey: role.key,
      scopeType: 'workspace', scopeId: id('space-a'), expectedRevision: role.revision }).expect(409);
    expect(grant.body.message).toBe(pendingMessage);
    expect(await read()).toMatchObject({ identitySyncVersion: before.identitySyncVersion, identityActiveOperationId: payload.operationId });
    expect((await read()).classEnrollments.map(row => row.id)).toEqual([id('enrollment')]);
    expect(await db.userRoleAssignment.count({ where: { userId: before.id, roleId: role.id } })).toBe(0);
    expect((await operation(payload.operationId)).state).toBe('identity_unconfirmed');
  });

  it('allows an unrelated grant of the same role while still fencing a pending learner role definition', async () => {
    const roleId = id('shared-self-role');
    await db.platformRole.create({ data: { id: roleId, key: roleId, name: '普通自读', description: 'self read', permissions: { create: { permission: 'account.self.read' } } } });
    await db.userRoleAssignment.create({ data: { id: id('shared-learner-grant'), userId: id('learner'), roleId, scopeType: 'platform', scopeId: '' } });
    directory.resetPassword.mockRejectedValueOnce(new IdentityDirectoryTimeout());
    const payload = { ...await input('shared-role-unknown'), password: 'SharedRoleUnknown!123' };
    await lifecycle.password(request(), id('learner'), payload);
    const before = await db.platformRole.findUniqueOrThrow({ where: { id: roleId } });
    await endpoint('post', '/admin/authorization/assignments').send({ userId: id('outsider'), roleKey: roleId,
      scopeType: 'platform', scopeId: '', expectedRevision: before.revision }).expect(201);
    expect(await db.userRoleAssignment.count({ where: { userId: id('outsider'), roleId, status: 'active' } })).toBe(1);
    const revised = await db.platformRole.findUniqueOrThrow({ where: { id: roleId } });
    expect(revised.revision).toBeGreaterThan(before.revision);
    const changed = await endpoint('patch', `/admin/authorization/roles/${roleId}`).send({ name: revised.name,
      description: revised.description, permissions: ['account.self.read', 'iam.user.read'], expectedRevision: revised.revision }).expect(409);
    expect(changed.body.message).toBe(pendingMessage);
    await expect(db.platformRolePermission.create({ data: { roleId, permission: 'module.workbench.access' } })).rejects.toThrow();
    expect((await operation(payload.operationId)).state).toBe('identity_unconfirmed');
  });

  it('preserves a scoped pending reset when global disable is rejected and recovers the original operation first', async () => {
    directory.resetPassword.mockRejectedValueOnce(new IdentityDirectoryTimeout());
    const payload = { ...await input('scoped-before-global-disable'), password: 'RecoverOriginalReset!123' };
    await lifecycle.password(request(), id('learner'), payload);
    const before = await read();
    const globalAccounts = new PlatformAccountsService(db, access, directory as unknown as KeycloakAccountProvisioner);
    const globalId = id('global-disable-pending');
    const failure = await globalAccounts.setStatus(request('admin'), before.id, { operationId: globalId, status: 'disabled' })
      .then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(HttpException);
    expect((failure as HttpException).getStatus()).toBe(409);
    expect((failure as HttpException).getResponse()).toMatchObject({ message: pendingMessage });
    expect(await read()).toMatchObject({ identitySyncVersion: before.identitySyncVersion, identityActiveOperationId: payload.operationId,
      credentialVersion: before.credentialVersion, accessBlockReasons: before.accessBlockReasons });
    expect(await db.identityAccountOperation.findUnique({ where: { id: globalId } })).toBeNull();
    const current = await lifecycle.operation(request('admin'), payload.operationId, id('space-a'));
    await lifecycle.reconcile(request('admin'), payload.operationId, { expectedUpdatedAt: current.updatedAt.toISOString() }, id('space-a'));
    expect((await operation(payload.operationId)).state).toBe('completed');
    await globalAccounts.setStatus(request('admin'), before.id, { operationId: globalId, status: 'disabled' });
    expect((await operation(globalId)).state).toBe('completed');
    expect((await read()).status).toBe('disabled');
  });

  it('recovers a real PostgreSQL commit failure after remote deletion and unrelated enrollment growth without another DELETE', async () => {
    const payload = await input('delete-commit-failure');
    const triggerName = `${prefix.replace(/-/g, '_')}_delete_commit_failure`;
    await scoped(() => db.$executeRawUnsafe(`CREATE FUNCTION "${triggerName}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'isolated deletion commit failure'; END; $$`));
    try {
      await scoped(() => db.$executeRawUnsafe(`CREATE CONSTRAINT TRIGGER "${triggerName}" AFTER UPDATE ON "PlatformUser" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.id = '${id('learner')}' AND NEW."accountDeletedAt" IS NOT NULL) EXECUTE FUNCTION "${triggerName}"()`));
      const receipt = await lifecycle.deleteAccount(request(), id('learner'), payload);
      expect(receipt.state).toBe('pending');
      expect(receipt).not.toHaveProperty('accepted', false);
      expect(directory.deleteUser).toHaveBeenCalledTimes(1);
      expect(identities.has(id('subject-learner'))).toBe(false);
      const local = await read();
      expect(local.accountDeletedAt).toBeNull();
      expect(local.identityActiveOperationId).toBe(payload.operationId);
      expect(local.accessBlockReasons).toContain('account_delete_pending');
      expect(local.classEnrollments.map(row => row.id)).toEqual([id('enrollment')]);
      expect(accountAccessIssue(local)).toBeTruthy();
      expect(await operation(payload.operationId)).toMatchObject({ state: 'pending', stage: 'delete_requested', externalSubject: id('subject-learner') });
    } finally {
      await scoped(() => db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}" ON "PlatformUser"`));
      await scoped(() => db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "${triggerName}"()`));
    }
    const pending = await operation(payload.operationId);
    await addUnrelatedLearner('delete');
    expect((await classes.get(request().adminUser, id('class'), id('space-a'))).lifecycleVersion).toBeGreaterThan((pending.requestData as { classVersion: number }).classVersion);
    await lifecycle.retry(request(), payload.operationId);
    expect((await operation(payload.operationId)).state).toBe('completed');
    expect((await read()).accountDeletedAt).not.toBeNull();
    expect(directory.deleteUser).toHaveBeenCalledTimes(1);
  });

  it.each(['setEnabled', 'logout'])('keeps the original enable pending and locally blocked when %s compensation fails', async failureStage => {
    await action('disable-before-compensation-failure', 'disabled');
    directory.setEnabled.mockClear(); directory.logout.mockClear();
    let confirmationFailed = false;
    directory.getUser.mockImplementation(async subject => {
      const identity = identities.get(subject);
      if (!identity) throw new NotFoundException('原身份不存在');
      if (subject === id('subject-learner') && identity.enabled && !confirmationFailed) {
        confirmationFailed = true;
        throw new ServiceUnavailableException('Enable confirmation unavailable');
      }
      return { ...identity };
    });
    if (failureStage === 'setEnabled') {
      directory.setEnabled.mockImplementationOnce(async (subject, enabled) => { identities.get(subject)!.enabled = enabled; });
      directory.setEnabled.mockRejectedValueOnce(new IdentityDirectoryTimeout());
    } else {
      directory.logout.mockRejectedValueOnce(new IdentityDirectoryTimeout());
    }
    const payload = { ...await input('failed-enable-compensation'), status: 'active' as const };
    const receipt = await lifecycle.status(request(), id('learner'), payload);
    expect(confirmationFailed).toBe(true);
    expect(receipt.effects.loginAccount).toBe('pending');
    expect((await operation(payload.operationId)).state).toBe('pending');
    expect(await read()).toMatchObject({ status: 'disabled', identityActiveOperationId: payload.operationId });
    expect(accountAccessIssue(await read())).toBeTruthy();
    expect(directory.setEnabled.mock.calls.every(([subject]) => subject === id('subject-learner'))).toBe(true);
    expect(directory.setEnabled.mock.calls).toEqual([[id('subject-learner'), true], [id('subject-learner'), false]]);
    expect(identities.get(id('subject-learner'))!.enabled).toBe(failureStage === 'setEnabled');
  });

  it('ends an expired pending enable only after confirming the exact identity disabled and permits a later deletion', async () => {
    await action('disable-before-expired-enable', 'disabled');
    directory.setEnabled.mockClear(); directory.logout.mockClear();
    let confirmationFailed = false;
    directory.getUser.mockImplementation(async subject => {
      const identity = identities.get(subject);
      if (!identity) throw new NotFoundException('原身份不存在');
      if (subject === id('subject-learner') && identity.enabled && !confirmationFailed) {
        confirmationFailed = true;
        throw new ServiceUnavailableException('Enable confirmation unavailable');
      }
      return { ...identity };
    });
    directory.setEnabled.mockImplementationOnce(async (subject, enabled) => { identities.get(subject)!.enabled = enabled; });
    directory.setEnabled.mockRejectedValueOnce(new IdentityDirectoryTimeout());
    const payload = { ...await input('expires-before-enable-retry'), status: 'active' as const };
    await lifecycle.status(request(), id('learner'), payload);
    expect((await operation(payload.operationId)).state).toBe('pending');
    expect(identities.get(id('subject-learner'))!.enabled).toBe(true);
    await scoped(() => db.teachingClass.update({ where: { id: id('class') }, data: { expiresAt: new Date(1) } }));
    await lifecycle.retry(request(), payload.operationId);
    expect(await operation(payload.operationId)).toMatchObject({ state: 'failed', stage: 'enable_ended_disabled' });
    const ended = await read();
    expect(ended.identityActiveOperationId).toBeNull();
    expect(ended.status).toBe('disabled');
    expect(ended.accessBlockReasons).toContain(`teacher_manual_disabled:${id('class')}`);
    expect(ended.accessBlockReasons).not.toContain('identity_sync_pending');
    expect(identities.get(id('subject-learner'))!.enabled).toBe(false);
    expect(directory.logout).toHaveBeenCalledWith(id('subject-learner'));
    expect((await lifecycle.actions(request(), id('learner'))).allowedActions.delete).toBe(true);
    await lifecycle.deleteAccount(request(), id('learner'), await input('delete-after-expired-enable'));
    expect((await operation(id('delete-after-expired-enable'))).state).toBe('completed');
    expect((await read()).accountDeletedAt).not.toBeNull();
  });

  it('D2-P1-3 / P1-1 / P1-2: blocks cross-class deletion and double-disable deadlock while allowing authorized multi-class deletion', async () => {
    await scoped(() => db.classEnrollment.create({
      data: {
        id: id('enrollment-other'),
        classId: id('other-class'),
        userId: id('learner'),
        username: '学员一-二班',
        normalizedUsername: '学员一-二班',
      },
    }));

    // Single-class teacher (`outsider`, managing ONLY `other-class`) can inspect actions, disable, and re-enable,
    // but MUST NOT be allowed to delete an account still enrolled in non-managed `class`.
    const actionsForSecondTeacher = await lifecycle.actions(request('outsider'), id('learner'));
    expect(actionsForSecondTeacher.allowedActions).toMatchObject({ disable: true, resetPassword: true, delete: false });
    await expect(
      lifecycle.deleteAccount(request('outsider'), id('learner'), await input('single-teacher-delete-blocked')),
    ).rejects.toMatchObject({ status: 403 });
    expect((await read()).accountDeletedAt).toBeNull();
    expect(await scoped(() => db.classEnrollment.count({ where: { userId: id('learner'), removedAt: null } }))).toBe(2);

    // Disable from `other-class`
    const disabled = await lifecycle.status(request('outsider'), id('learner'), { ...await input('multi-disable'), status: 'disabled' });
    expect(disabled.state).toBe('completed');
    expect(disabled.classId).toBe(id('other-class'));

    // P1-2: Another class teacher (`teacher`) MUST NOT stack a second teacher_manual_disabled reason (prevents permanent deadlock),
    // nor see enable=true for a disable owned by `other-class`.
    const actionsForFirstTeacherWhileDisabled = await lifecycle.actions(request('teacher'), id('learner'));
    expect(actionsForFirstTeacherWhileDisabled.allowedActions).toMatchObject({ disable: false, enable: false, delete: false });
    await expect(
      lifecycle.status(request('teacher'), id('learner'), { ...await input('double-disable-blocked'), status: 'disabled' }),
    ).rejects.toMatchObject({ status: 409 });

    // Original disabling class teacher (`outsider`) sees enable=true and can re-enable cleanly
    const actionsForDisabler = await lifecycle.actions(request('outsider'), id('learner'));
    expect(actionsForDisabler.allowedActions).toMatchObject({ disable: false, enable: true, delete: false });
    const enabled = await lifecycle.status(request('outsider'), id('learner'), { ...await input('multi-enable'), status: 'active' });
    expect(enabled.state).toBe('completed');
    expect(enabled.classId).toBe(id('other-class'));

    // Platform admin (or dual-class teacher managing ALL active classes) sees delete=true and closes ALL active enrollments
    const actionsForAdmin = await lifecycle.actions(request('admin'), id('learner'), id('space-a'));
    expect(actionsForAdmin.allowedActions.delete).toBe(true);

    const [classABefore, classBBefore] = await scoped(() => Promise.all([
      db.teachingClass.findUniqueOrThrow({ where: { id: id('class') }, select: { lifecycleVersion: true } }),
      db.teachingClass.findUniqueOrThrow({ where: { id: id('other-class') }, select: { lifecycleVersion: true } }),
    ]));

    const deleted = await lifecycle.deleteAccount(request('admin'), id('learner'), await input('multi-delete'), id('space-a'));
    expect(deleted.state).toBe('completed');

    const [remainingActive, allEnrollments, classAAfter, classBAfter] = await scoped(() => Promise.all([
      db.classEnrollment.count({ where: { userId: id('learner'), removedAt: null } }),
      db.classEnrollment.findMany({ where: { userId: id('learner') }, select: { id: true, removedAt: true } }),
      db.teachingClass.findUniqueOrThrow({ where: { id: id('class') }, select: { lifecycleVersion: true } }),
      db.teachingClass.findUniqueOrThrow({ where: { id: id('other-class') }, select: { lifecycleVersion: true } }),
    ]));
    expect(remainingActive).toBe(0);
    expect(allEnrollments).toHaveLength(2);
    expect(allEnrollments.every(row => row.removedAt !== null)).toBe(true);
    expect(classAAfter.lifecycleVersion).toBe(classABefore.lifecycleVersion + 1);
    expect(classBAfter.lifecycleVersion).toBe(classBBefore.lifecycleVersion + 1);
  });

});
