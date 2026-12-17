import { Test } from '@nestjs/testing';
import { Controller, Get, Post, UseGuards, type INestApplication } from '@nestjs/common';
import { createHash, createSign, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import http from 'supertest';

import { ADMIN_REPOSITORY } from '../src/admin/admin.repository';
import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { PlatformSessionController } from '../src/admin/cloud-workspaces.controller';
import { OidcJwtVerifier } from '../src/admin/oidc-jwt-verifier';
import { OidcPrincipalResolver } from '../src/admin/oidc-principal-resolver';
import { KeycloakIdentityService } from '../src/auth/keycloak-identity.service';
import { runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { PrismaService } from '../src/database/prisma.service';
import { LearnerAuthController } from '../src/identity/learner-auth.controller';
import { LearnerAuthService } from '../src/identity/learner-auth.service';
import { IdentityImportService } from '../src/identity/identity-import.service';
import { KeycloakAccountProvisioner } from '../src/identity/keycloak-account-provisioner';
import { TeachingClassService } from '../src/teaching/teaching-class.service';

const databaseUrl = process.env.M01_IDENTITY_TEST_DATABASE_URL;
const isolated = databaseUrl ? describe : describe.skip;

@Controller('admin/ranges')
@UseGuards(AdminAuthGuard)
class LegacyRangeBoundaryController {
  @Get() list() { return { reached: true }; }
  @Post() create() { return { reached: true }; }
}

isolated('learner identities (real PostgreSQL, signed JWT, HTTP)', () => {
  let db: PrismaService;
  let auth: LearnerAuthService;
  let resolver: OidcPrincipalResolver;
  let classes: TeachingClassService;
  let imports: IdentityImportService;
  let app: INestApplication;
  let issuer: string;
  let prefix: string;
  const browserSecret = randomBytes(32).toString('base64url');
  const previousEnv = { ...process.env };
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const identity = { confirmActive: jest.fn().mockResolvedValue({ username: 'fixture' }), resolve: jest.fn() };
  const directory = { findByUsername: jest.fn(), createUser: jest.fn() };
  const jwks = createServer((_req, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'fixture', alg: 'RS256', use: 'sig' }] }));
  });
  const id = (name: string) => `${prefix}-${name}`;
  const subject = (name: string) => id(`subject-${name}`);
  const token = (name = 'a', overrides: Record<string, unknown> = {}) => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const data = `${encode({ alg: 'RS256', kid: 'fixture' })}.${encode({ iss: issuer, sub: subject(name), aud: 'cyber-range-web',
      azp: 'cyber-range', typ: 'Bearer', scope: 'openid profile', exp: Math.floor(Date.now() / 1000) + 300, ...overrides })}`;
    return `${data}.${createSign('RSA-SHA256').update(data).sign(keys.privateKey).toString('base64url')}`;
  };
  const flow = (username = 'same', className = 'class-a') => {
    const state = randomBytes(32).toString('base64url');
    const codeVerifier = randomBytes(32).toString('base64url');
    return { username, classId: id(className), state, codeVerifier, codeChallenge: createHash('sha256').update(codeVerifier).digest('base64url') };
  };
  const context = async (input = flow()) => ({ ...await auth.createContext(input, id('client')), state: input.state, codeVerifier: input.codeVerifier });
  const grant = async (name: string, roleId = 'role-learner') => db.userRoleAssignment.create({ data: {
    id: randomUUID(), userId: id(name), roleId, scopeType: 'platform', scopeId: '',
  } });

  beforeAll(async () => {
    jwks.listen(0, '127.0.0.1'); await once(jwks, 'listening');
    issuer = `http://127.0.0.1:${(jwks.address() as import('node:net').AddressInfo).port}`;
    process.env.PLATFORM_AUTH_MODE = 'keycloak'; process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.OIDC_ISSUER = issuer; process.env.OIDC_JWKS_URL = `${issuer}/jwks`; process.env.OIDC_UNIFIED_CLIENT_ID = 'cyber-range';
    process.env.OIDC_UNIFIED_CLIENT_SECRET = browserSecret;
    db = new PrismaService({ datasources: { db: { url: databaseUrl! } } });
    const module = await Test.createTestingModule({ controllers: [LearnerAuthController, PlatformSessionController, LegacyRangeBoundaryController], providers: [
      LearnerAuthService, OidcJwtVerifier, OidcPrincipalResolver, AdminAuthGuard, PlatformAccessService, IdentityImportService, TeachingClassService,
      { provide: PrismaService, useValue: db }, { provide: KeycloakIdentityService, useValue: identity }, { provide: KeycloakAccountProvisioner, useValue: directory },
      { provide: ADMIN_REPOSITORY, useValue: { getPlatformUserByOidcIdentity: (oidcIssuer: string, oidcSubject: string) => db.platformUser.findUnique({ where: { oidcIssuer_oidcSubject: { oidcIssuer, oidcSubject } } }) } },
    ] }).compile();
    auth = module.get(LearnerAuthService); resolver = module.get(OidcPrincipalResolver); classes = module.get(TeachingClassService); imports = module.get(IdentityImportService);
    await module.get(PlatformAccessService).ensurePresetRoles();
    app = module.createNestApplication(); await app.init();
  });

  beforeEach(async () => runInSystemCloudWorkspaceScope(async () => {
    process.env.PLATFORM_RBAC_MODE = 'enforce'; prefix = `id1-${randomUUID().slice(0, 12)}`;
    identity.confirmActive.mockReset().mockResolvedValue({ username: 'fixture' });
    identity.resolve.mockReset().mockResolvedValue({ username: 'fixture', role: 'user', workspaceIds: [id('space-a')] });
    directory.findByUsername.mockReset().mockResolvedValue(null);
    directory.createUser.mockReset().mockImplementation(async ({ username }: { username: string }) => ({ id: `kc-${username}` }));
    await db.cloudWorkspace.createMany({ data: ['a', 'b'].map(name => ({ id: id(`space-${name}`), provider: 'alibaba_cloud', accountUid: id(`account-${name}`), displayName: name })) });
    await db.platformUser.createMany({ data: ['staff', 'a', 'b', 'c', 'review'].map(name => ({
      id: id(name), username: `learner-${id(name)}`, loginUsername: `learner-${id(name)}`, passwordHash: '',
      cloudWorkspaceId: id('space-a'), lifecycleType: name === 'staff' ? 'staff' : name === 'review' ? 'legacy_review' : 'class_managed',
      oidcIssuer: issuer, oidcSubject: subject(name),
    })) });
    await db.teachingClass.createMany({ data: ['a', 'b', 'foreign'].map(name => ({ id: id(`class-${name}`), code: id(`code-${name}`),
      name: '同名班级', cloudWorkspaceId: id(name === 'foreign' ? 'space-b' : 'space-a'), expiresAt: new Date('2099-01-01T00:00:00Z'), createdByUserId: id('staff') })) });
    await db.classEnrollment.createMany({ data: ['a', 'b'].map(name => ({ id: id(`enrollment-${name}`), classId: id(`class-${name}`), userId: id(name), username: 'Same', normalizedUsername: 'same' })) });
    await db.classEnrollment.createMany({ data: ['a', 'b'].map(name => ({ classId: id(`class-${name}`), userId: id('review'), legacyReviewRequired: true })) });
    await db.classTeacher.create({ data: { classId: id('class-a'), userId: id('staff') } });
    await db.workspaceMembership.create({ data: { id: randomUUID(), userId: id('staff'), cloudWorkspaceId: id('space-a'), source: 'fixture' } });
    await grant('staff', 'role-teacher'); await grant('a'); await grant('b'); await grant('c'); await grant('review');
    await db.rangeTemplate.create({ data: { id: id('asset'), cloudWorkspaceId: id('space-a'), name: '旧资产', slug: id('asset'), version: '1',
      modulePathOrRef: 'fixture', variableSchema: {}, outputSchema: {}, ownerUserId: id('review') } });
    await db.learnerAuthRateLimit.deleteMany();
  }));

  afterEach(async () => runInSystemCloudWorkspaceScope(async () => {
    const imported = await db.importRow.findMany({ where: { batch: { actorUserId: id('staff') } }, select: { platformUserId: true } });
    const userIds = [...(await db.platformUser.findMany({ where: { id: { startsWith: prefix } }, select: { id: true } })).map(user => user.id), ...imported.map(row => row.platformUserId!).filter(Boolean)];
    await db.rangeTemplate.deleteMany({ where: { id: id('asset') } });
    await db.learnerLoginContext.deleteMany({ where: { userId: { in: userIds } } });
    await db.identityProvisioning.deleteMany({ where: { platformUserId: { in: userIds } } });
    await db.importRow.deleteMany({ where: { batch: { actorUserId: id('staff') } } });
    await db.importBatch.deleteMany({ where: { actorUserId: id('staff') } });
    await db.classEnrollment.deleteMany({ where: { class: { createdByUserId: id('staff') } } });
    await db.classTeacher.deleteMany({ where: { class: { createdByUserId: id('staff') } } });
    await db.teachingClass.deleteMany({ where: { createdByUserId: id('staff') } });
    await db.userRoleAssignment.deleteMany({ where: { userId: { in: userIds } } });
    await db.workspaceMembership.deleteMany({ where: { userId: { in: userIds } } });
    await db.platformUser.deleteMany({ where: { id: { in: userIds } } });
    await db.cloudWorkspace.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.learnerAuthRateLimit.deleteMany();
  }));
  afterAll(async () => {
    await app?.close(); await db?.$disconnect(); await new Promise<void>(resolve => jwks.close(() => resolve())); process.env = previousEnv;
  });

  it('normalizes aliases and exposes at most the matching class locator, with no cache', async () => {
    const response = await http(app.getHttpServer()).post('/auth/learners/classes').send({ username: ' ＳＡＭＥ ' }).expect(200);
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.body.classes).toEqual(['a', 'b'].map(name => ({ id: id(`class-${name}`), name: '同名班级', code: id(`code-${name}`) })));
    expect(Object.keys(response.body.classes[0]).sort()).toEqual(['code', 'id', 'name']);
    await http(app.getHttpServer()).post('/auth/learners/classes').send({ username: '*' }).expect(400);
    expect(await auth.classes('missing', id('client'))).toEqual({ classes: [] });
  });

  it('binds identical aliases in different classes to different signed subjects and never trusts login_hint', async () => {
    const a = await context(); const b = await context(flow('SAME', 'class-b'));
    expect(a.loginHint).not.toBe(b.loginHint);
    await expect(auth.complete(token('b'), a)).rejects.toThrow('登录上下文无效');
    expect((await db.learnerLoginContext.findFirstOrThrow({ where: { userId: id('a') } })).consumedAt).toBeNull();
    await expect(auth.complete(token('a'), a)).resolves.toEqual({ ok: true });
    await expect(auth.complete(token('b'), b)).resolves.toEqual({ ok: true });
    expect(identity.confirmActive).toHaveBeenCalledWith(subject('a'), expect.any(String));
  });

  it('binds a Keycloak browser class choice to the signed subject and single use PKCE transaction', async () => {
    const input = flow();
    const api = http(app.getHttpServer());
    const endpoint = '/auth/learners/keycloak-browser';
    await api.post(endpoint).set('Authorization', 'Bearer unrelated-secret')
      .send({ username: input.username, classId: input.classId }).expect(401);
    const candidates = await api.post(endpoint).set('Authorization', `Bearer ${browserSecret}`)
      .send({ username: input.username }).expect(200);
    expect(candidates.body.classes).toEqual(['a', 'b'].map(name => ({
      id: id(`class-${name}`), name: '同名班级', code: id(`code-${name}`), binding: expect.stringMatching(/^[0-9a-f]{64}$/),
    })));
    const choice = { ...input, binding: candidates.body.classes[0].binding };
    const binding = await api.post(endpoint).set('Authorization', `Bearer ${browserSecret}`)
      .send(choice).expect(200);
    expect(binding.body).toEqual({ subject: subject('a') });
    const claims = { scope: 'openid web-access' };
    const browser = { browser: true, state: input.state, codeVerifier: input.codeVerifier };
    await expect(auth.complete(token('a', claims), { ...browser, codeVerifier: 'v'.repeat(43) })).rejects.toThrow('登录上下文无效');
    await expect(auth.complete(token('b', claims), browser)).rejects.toThrow('登录上下文无效');
    await expect(auth.complete(token('a', claims), browser)).resolves.toEqual({ ok: true });
    await expect(auth.complete(token('a', claims), browser)).rejects.toThrow('登录上下文无效');
    await expect(auth.keycloakBrowser(browserSecret, choice)).rejects.toThrow('登录上下文无效');
    await expect(auth.complete(token('staff', claims), browser)).resolves.toEqual({ ok: true });
  });

  it('keeps an expired or disabled same-name class ambiguous and rejects a stale selection', async () => {
    const input = flow();
    const endpoint = '/auth/learners/keycloak-browser';
    const send = (body: object) => http(app.getHttpServer()).post(endpoint).set('Authorization', `Bearer ${browserSecret}`).send(body);
    const candidates = (await send({ username: input.username }).expect(200)).body.classes;
    await runInSystemCloudWorkspaceScope(async () => {
      await db.teachingClass.update({ where: { id: id('class-a') }, data: { expiresAt: new Date(0), lifecycleVersion: { increment: 1 } } });
      await db.platformUser.update({ where: { id: id('b') }, data: { lifecycleVersion: { increment: 1 } } });
    });
    expect((await send({ username: input.username }).expect(200)).body.classes.map((item: { id: string }) => item.id))
      .toEqual([id('class-a'), id('class-b')]);
    await send({ ...input, binding: candidates[0].binding }).expect(401);
    await send({ ...input, classId: id('class-b'), binding: candidates[1].binding }).expect(401);
    await runInSystemCloudWorkspaceScope(() => db.platformUser.update({
      where: { id: id('b') }, data: { status: 'disabled', lifecycleVersion: { increment: 1 } },
    }));
    const disabled = (await send({ username: input.username }).expect(200)).body.classes;
    expect(disabled).toHaveLength(2);
    await send({ ...input, classId: id('class-b'), binding: disabled[1].binding }).expect(401);
  });

  it('verifies the real signature, audience, issuer, expiry, OAuth client and web scope before consumption', async () => {
    const value = await context();
    const invalid = [token('a', { aud: 'cyber-range-mcp' }), token('a', { iss: issuer + '/other' }), token('a', { exp: 1 }),
      token('a', { azp: 'other-client' }), token('a', { scope: 'openid mcp-access' }), token('a', { scope: 'profile' })];
    const parts = token().split('.'); parts[2] = `${parts[2][0] === 'a' ? 'b' : 'a'}${parts[2].slice(1)}`; invalid.push(parts.join('.'));
    for (const jwt of invalid) await expect(auth.complete(jwt, value)).rejects.toThrow();
    expect((await db.learnerLoginContext.findFirstOrThrow({ where: { userId: id('a') } })).consumedAt).toBeNull();
    await expect(auth.complete(token(), value)).resolves.toEqual({ ok: true });
  });

  it('requires state and PKCE proof, expires contexts, and consumes concurrent callbacks exactly once', async () => {
    const value = await context();
    await expect(auth.complete(token(), { ...value, state: randomBytes(32).toString('base64url') })).rejects.toThrow();
    await expect(auth.complete(token(), { ...value, codeVerifier: randomBytes(32).toString('base64url') })).rejects.toThrow();
    await expect(auth.complete(token(), { contextId: value.contextId })).rejects.toThrow();
    const results = await Promise.allSettled([auth.complete(token(), value), auth.complete(token(), value)]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    await expect(auth.complete(token(), value)).rejects.toThrow();
    const expired = await context();
    await db.learnerLoginContext.updateMany({ where: { consumedAt: null, userId: id('a') }, data: { expiresAt: new Date(1) } });
    await expect(auth.complete(token(), expired)).rejects.toThrow();
    expect((await db.learnerLoginContext.findFirstOrThrow({ where: { consumedAt: null, userId: id('a') } })).tokenHash).not.toBe(expired.contextId);
  });

  it('invalidates an issued context when an alias changes, even if it is changed back', async () => {
    const value = await context();
    await db.classEnrollment.update({ where: { id: id('enrollment-a') }, data: { username: 'new', normalizedUsername: 'new' } });
    await db.classEnrollment.update({ where: { id: id('enrollment-a') }, data: { username: 'Same', normalizedUsername: 'same' } });
    await expect(auth.complete(token(), value)).rejects.toThrow();
    expect((await db.classEnrollment.findUniqueOrThrow({ where: { id: id('enrollment-a') } })).aliasVersion).toBe(3);
  });

  it('freezes expired learners on new and existing sessions despite an added staff role, but leaves teachers and legacy assets intact', async () => {
    const value = await context(); await grant('a', 'role-teacher');
    const before = await db.platformUser.findUniqueOrThrow({ where: { id: id('review') } });
    await db.teachingClass.update({ where: { id: id('class-a') }, data: { expiresAt: new Date(1) } });
    await expect(auth.complete(token(), value)).rejects.toThrow();
    await expect(context()).rejects.toThrow();
    await http(app.getHttpServer()).get('/admin/session').set('Authorization', `Bearer ${token()}`).expect(401);
    await http(app.getHttpServer()).post('/auth/learners/complete').set('Authorization', `Bearer ${token('staff')}`).send({}).expect(200);
    const after = await db.platformUser.findUniqueOrThrow({ where: { id: id('review') } });
    expect([after.id, after.oidcIssuer, after.oidcSubject]).toEqual([before.id, before.oidcIssuer, before.oidcSubject]);
    expect((await db.rangeTemplate.findUniqueOrThrow({ where: { id: id('asset') } })).ownerUserId).toBe(before.id);
    expect(await db.classEnrollment.count({ where: { userId: id('review') } })).toBe(2);
    await expect(auth.complete(token('review'), {})).rejects.toThrow();
  });

  it.each(['off', 'shadow', 'enforce'])('preserves explicit staff login in %s and rejects a learner without a context', async mode => {
    process.env.PLATFORM_RBAC_MODE = mode;
    await expect(auth.complete(token('staff'), {})).resolves.toEqual({ ok: true });
    await expect(auth.complete(token('a'), {})).rejects.toThrow();
    if (mode !== 'enforce') await expect(context()).rejects.toThrow('尚未开放');
  });

  it.each(['off', 'shadow'])('rejects class-managed legacy-role access through the real resolver and range/session guards in %s', async mode => {
    process.env.PLATFORM_RBAC_MODE = mode;
    // The identity service still reports the old Keycloak user role and a legitimate workspace.
    identity.resolve.mockResolvedValue({ username: 'legacy-user', role: 'user', workspaceIds: [id('space-a')] });
    await expect(resolver.resolve({ issuer, subject: subject('a') }, token())).rejects.toThrow('learner_access_requires_enforce');
    await expect(resolver.resolve({ issuer, subject: subject('staff') }, token('staff'))).resolves.toMatchObject({ id: id('staff'), role: 'user' });
    for (const path of ['/admin/session', '/admin/ranges']) {
      await http(app.getHttpServer()).get(path).set('Authorization', `Bearer ${token()}`).expect(401);
      await http(app.getHttpServer()).get(path).set('Authorization', `Bearer ${token('staff')}`).expect(200);
    }
    await http(app.getHttpServer()).post('/admin/ranges').set('Authorization', `Bearer ${token()}`).send({}).expect(401);
  });

  it('refuses pending provisioning, manual blocks, missing expiry, unavailable workspace, and missing current class', async () => {
    for (const issue of ['pending', 'manual', 'expiry', 'workspace', 'no-class']) {
      const value = await context();
      if (issue === 'pending') await db.identityProvisioning.create({ data: { id: randomUUID(), operationKey: randomUUID(), username: 'fixture', platformUserId: id('a'), phase: 'identity_unconfirmed' } });
      if (issue === 'manual') await db.platformUser.update({ where: { id: id('a') }, data: { accessBlockReasons: ['manual_disabled'] } });
      if (issue === 'expiry') await db.teachingClass.update({ where: { id: id('class-a') }, data: { expiresAt: null } });
      if (issue === 'workspace') await db.cloudWorkspace.update({ where: { id: id('space-a') }, data: { archivedAt: new Date() } });
      if (issue === 'no-class') await db.classEnrollment.update({ where: { id: id('enrollment-a') }, data: { removedAt: new Date() } });
      await expect(auth.complete(token(), value)).rejects.toThrow();
      await db.identityProvisioning.deleteMany({ where: { platformUserId: id('a') } });
      await db.platformUser.update({ where: { id: id('a') }, data: { accessBlockReasons: [] } });
      await db.teachingClass.update({ where: { id: id('class-a') }, data: { expiresAt: new Date('2099-01-01T00:00:00Z') } });
      await db.cloudWorkspace.update({ where: { id: id('space-a') }, data: { archivedAt: null } });
    }
  });

  it('allows multi-class enrollments within one workspace while serializing same-class duplicate and alias conflicts in PostgreSQL, without losing history', async () => {
    const results = await Promise.allSettled(['u1', 'u2'].map(alias => db.classEnrollment.create({ data: {
      classId: id('class-a'), userId: id('c'), username: alias, normalizedUsername: alias,
    } })));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const current = await db.classEnrollment.findFirstOrThrow({ where: { classId: id('class-a'), userId: id('c'), removedAt: null } });
    const secondClass = await db.classEnrollment.create({ data: {
      classId: id('class-b'), userId: id('c'), username: 'unique', normalizedUsername: 'unique',
    } });
    expect(secondClass.classId).toBe(id('class-b'));
    await expect(db.classEnrollment.create({ data: { classId: id('class-foreign'), userId: id('c'), username: 'unique', normalizedUsername: 'unique' } })).rejects.toThrow('fixed workspace');
    await db.classEnrollment.update({ where: { id: current.id }, data: { removedAt: new Date() } });
    await expect(db.classEnrollment.update({ where: { id: current.id }, data: { removedAt: null } })).rejects.toThrow('Closed enrollment');
    await expect(db.classEnrollment.create({ data: { classId: id('class-a'), userId: id('c'), username: 'ＳＡＭＥ', normalizedUsername: 'same' } })).rejects.toThrow();
    const next = await db.classEnrollment.create({ data: { classId: id('class-a'), userId: id('c'), username: 'unique', normalizedUsername: 'unique' } });
    expect(next.id).not.toBe(current.id);
    expect(await db.classEnrollment.count({ where: { classId: id('class-a'), userId: id('c') } })).toBe(2);
    expect(await db.classEnrollment.count({ where: { userId: id('c') } })).toBe(3);
  });

  it('exposes only the current caller learner locator in session, with no space or other learner information', async () => {
    await grant('a', 'role-teacher');
    const learner = await http(app.getHttpServer()).get('/admin/session').set('Authorization', `Bearer ${token()}`).expect(200);
    expect(learner.body).toMatchObject({ username: 'Same', accountLifecycle: 'class_managed', learnerLogin: { username: 'Same', classId: id('class-a'), classCode: id('code-a') } });
    expect(learner.body.currentClass).toEqual({ name: '同名班级', expiresAt: '2099-01-01T00:00:00.000Z' });
    const staff = await http(app.getHttpServer()).get('/admin/session').set('Authorization', `Bearer ${token('staff')}`).expect(200);
    expect(staff.body.accountLifecycle).toBe('staff'); expect(staff.body.learnerLogin).toBeUndefined(); expect(staff.body.currentClass).toBeUndefined();
  });

  it('closes current aliases on class deletion, preserves enrollment history, invalidates contexts and permits a new enrollment', async () => {
    const value = await context();
    const before = await db.classEnrollment.findUniqueOrThrow({ where: { id: id('enrollment-a') } });
    await classes.remove({ id: id('staff'), role: 'user' }, id('class-a'));
    const closed = await db.classEnrollment.findUniqueOrThrow({ where: { id: id('enrollment-a') } });
    expect(closed.removedAt).toBeInstanceOf(Date);
    expect([closed.id, closed.userId, closed.classId, closed.createdAt, closed.username, closed.normalizedUsername])
      .toEqual([before.id, before.userId, before.classId, before.createdAt, before.username, before.normalizedUsername]);
    expect((await db.teachingClass.findUniqueOrThrow({ where: { id: id('class-a') } })).deletedAt).toEqual(closed.removedAt);
    await expect(auth.complete(token(), value)).rejects.toThrow();
    expect((await auth.classes('same', id('deleted-class-client'))).classes.map(row => row.id)).not.toContain(id('class-a'));
    const next = await db.classEnrollment.create({ data: { classId: id('class-b'), userId: id('a'), username: 'new-alias', normalizedUsername: 'new-alias' } });
    expect(next.id).not.toBe(closed.id);
    expect(await db.classEnrollment.count({ where: { userId: id('a') } })).toBe(2);
    await expect(auth.complete(token(), value)).rejects.toThrow();
    expect(await db.classEnrollment.count({ where: { classId: id('class-a') } })).toBe(2);
  });

  it('generates immutable class codes and requires a future zoned expiry for new classes', async () => {
    const actor = { id: id('staff'), role: 'user' as const };
    await expect(classes.create(actor, '新班')).rejects.toThrow('时区');
    await expect(classes.create(actor, '新班', undefined, '2099-01-01T00:00:00')).rejects.toThrow('时区');
    const created = await classes.create(actor, '新班', undefined, '2099-01-01T00:00:00Z');
    expect(created.code).toBeTruthy(); expect(created.expiresAt).toBe('2099-01-01T00:00:00.000Z');
    await expect(db.teachingClass.update({ where: { id: created.id }, data: { code: 'changed' } })).rejects.toThrow('immutable');
  });

  it('retires synchronous import writes while preserving historical results and refusing directory takeover', async () => {
    const actor = { id: id('staff'), role: 'user' as const };
    await db.teachingClass.update({ where: { id: id('class-a') }, data: { name: '一班' } });
    const csv = (username: string) => Buffer.from(`username,displayName,studentNo,className\n${username},学员,,一班\n`);
    const usersBefore = await db.platformUser.count(), enrollmentsBefore = await db.classEnrollment.count();
    const rejected = await imports.confirm(actor, 'fixture.csv', csv('same-new')).catch(error => error);
    expect(rejected.getResponse()).toMatchObject({ code: 'LEGACY_IMPORT_READ_ONLY' });
    expect(directory.createUser).not.toHaveBeenCalled();
    expect(await db.platformUser.count()).toBe(usersBefore);
    expect(await db.classEnrollment.count()).toBe(enrollmentsBefore);
    // Class aliases, stable IDs and technical usernames are now exercised by the R1.2 durable import suite.
    const legacy = await db.importBatch.create({ data: { id: id('legacy-import'), actorUserId: actor.id, cloudWorkspaceId: id('space-a') } });
    const row = await db.importRow.create({ data: { id: id('legacy-row'), batchId: legacy.id, operationKey: id('legacy-key'), lineNumber: 2,
      username: 'legacy-pending', displayName: '历史待核验', classId: id('class-a'), platformUserId: id('legacy-target'), action: 'create', status: 'pending' } });
    const original = await db.identityProvisioning.create({ data: { id: id('legacy-provisioning'), operationKey: row.operationKey, username: row.username,
      platformUserId: row.platformUserId, externalSubject: id('original-legacy-subject'), phase: 'identity_unconfirmed' } });
    const retried = await imports.retry(actor, legacy.id, row.operationKey).catch(error => error);
    expect(retried.getResponse()).toMatchObject({ code: 'LEGACY_IMPORT_READ_ONLY' });
    await expect(imports.result(actor, legacy.id)).resolves.toContain('legacy-pending');
    expect(await db.importRow.findUnique({ where: { id: row.id } })).toEqual(row);
    expect(await db.identityProvisioning.findUnique({ where: { id: original.id } })).toEqual(original);
    directory.findByUsername.mockResolvedValue({ id: 'unowned-directory-subject', enabled: true });
    const collision = await imports.confirm(actor, 'fixture.csv', csv('no-takeover')).catch(error => error);
    expect(collision.getResponse()).toMatchObject({ code: 'LEGACY_IMPORT_READ_ONLY' });
    expect(directory.findByUsername).not.toHaveBeenCalled(); expect(directory.createUser).not.toHaveBeenCalled();
    expect(await db.platformUser.count()).toBe(usersBefore); expect(await db.classEnrollment.count()).toBe(enrollmentsBefore);
  });

  it('limits public enumeration by address and never returns more than ten locators', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      const extra = Array.from({ length: 11 }, (_, index) => `extra-${index}`);
      await db.platformUser.createMany({ data: extra.map(name => ({ id: id(name), username: id(name), loginUsername: id(name),
        passwordHash: '', lifecycleType: 'class_managed', cloudWorkspaceId: id('space-a') })) });
      await db.teachingClass.createMany({ data: extra.map(name => ({ id: id(`class-${name}`), name, cloudWorkspaceId: id('space-a'),
        createdByUserId: id('staff'), expiresAt: new Date('2099-01-01T00:00:00Z') })) });
      await db.classEnrollment.createMany({ data: extra.map(name => ({ classId: id(`class-${name}`), userId: id(name), username: 'same', normalizedUsername: 'same' })) });
      // Fifty distinct aliases may each make candidate + context requests with three attempts behind one NAT.
      for (let index = 0; index < 300; index += 1) await auth.classes(`classroom-${index % 50}`, id('rate-client'));
      await expect(auth.createContext(flow(), id('rate-client'))).rejects.toMatchObject({ status: 429 });
      expect((await auth.classes('same', id('another-client'))).classes).toHaveLength(10);
      for (let index = 0; index < 60; index += 1) await auth.classes('one-alias', id(`username-client-${index}`));
      await expect(auth.classes('one-alias', id('username-client-61'))).rejects.toMatchObject({ status: 429 });
    } finally { clock.mockRestore(); }
  }, 30_000);
});
