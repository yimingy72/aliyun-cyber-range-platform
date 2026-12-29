import { createHash, createSign, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Controller, Get, Post, UseGuards, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import http from 'supertest';

import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { PlatformSessionController } from '../src/admin/cloud-workspaces.controller';
import { OidcJwtVerifier } from '../src/admin/oidc-jwt-verifier';
import { OidcPrincipalResolver } from '../src/admin/oidc-principal-resolver';
import { runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { KeycloakIdentityService } from '../src/auth/keycloak-identity.service';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { PrismaService } from '../src/database/prisma.service';
import { KeycloakAccountProvisioner } from '../src/identity/keycloak-account-provisioner';
import { LearnerAuthController } from '../src/identity/learner-auth.controller';
import { LearnerAuthService } from '../src/identity/learner-auth.service';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { saveEnv } from './support/aliyun-harness';
import { cleanupR12ImportData, seedTeachingWorkspaces } from './support/postgres-teaching-harness';

jest.setTimeout(30_000);
const databaseUrl = process.env.M01_IDENTITY_TEST_DATABASE_URL;
const scoped = <T>(w: () => Promise<T>) => runInSystemCloudWorkspaceScope(w);

@Controller('admin/ranges')
@UseGuards(AdminAuthGuard)
class LegacyRangeBoundaryController {
  @Get() list() {
    return { reached: true };
  }
  @Post() create() {
    return { reached: true };
  }
}

(databaseUrl ? describe : describe.skip)('learner identities (real PostgreSQL, signed JWT, HTTP)', () => {
  let db: PrismaService,
    auth: LearnerAuthService,
    resolver: OidcPrincipalResolver,
    classes: TeachingClassService,
    app: INestApplication,
    issuer: string,
    prefix: string,
    restoreEnv: () => void;
  const browserSecret = randomBytes(32).toString('base64url'),
    keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const identity = {
    confirmActive: jest.fn().mockResolvedValue({ username: 'fixture' }),
    resolve: jest.fn(),
  };
  const directory = { findByUsername: jest.fn(), createUser: jest.fn() };
  const jwks = createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'fixture', alg: 'RS256', use: 'sig' }],
      }),
    );
  });
  const id = (n: string) => `${prefix}-${n}`,
    subject = (n: string) => id(`subject-${n}`);
  const token = (n = 'a', overrides: Record<string, unknown> = {}) => {
    const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const header = enc({ alg: 'RS256', kid: 'fixture' });
    const payload = enc({
      iss: issuer,
      sub: subject(n),
      aud: 'cyber-range-web',
      azp: 'cyber-range',
      typ: 'Bearer',
      scope: 'openid profile',
      exp: Math.floor(Date.now() / 1000) + 300,
      ...overrides,
    });
    const data = `${header}.${payload}`;
    return `${data}.${createSign('RSA-SHA256').update(data).sign(keys.privateKey).toString('base64url')}`;
  };
  const flow = (username = 'same', className = 'class-a') => {
    const state = randomBytes(32).toString('base64url'),
      codeVerifier = randomBytes(32).toString('base64url');
    return {
      username,
      classId: id(className),
      state,
      codeVerifier,
      codeChallenge: createHash('sha256').update(codeVerifier).digest('base64url'),
    };
  };
  const ctx = async (inp = flow()) => ({
    ...(await auth.createContext(inp, id('client'))),
    state: inp.state,
    codeVerifier: inp.codeVerifier,
  });
  const grant = (n: string, roleId = 'role-learner') =>
    db.userRoleAssignment.create({
      data: { id: randomUUID(), userId: id(n), roleId, scopeType: 'platform', scopeId: '' },
    });

  beforeAll(async () => {
    restoreEnv = saveEnv(
      'PLATFORM_AUTH_MODE',
      'PLATFORM_RBAC_MODE',
      'OIDC_ISSUER',
      'OIDC_JWKS_URL',
      'OIDC_UNIFIED_CLIENT_ID',
      'OIDC_UNIFIED_CLIENT_SECRET',
    );
    jwks.listen(0, '127.0.0.1');
    await once(jwks, 'listening');
    issuer = `http://127.0.0.1:${(jwks.address() as import('node:net').AddressInfo).port}`;
    Object.assign(process.env, {
      PLATFORM_AUTH_MODE: 'keycloak',
      PLATFORM_RBAC_MODE: 'enforce',
      OIDC_ISSUER: issuer,
      OIDC_JWKS_URL: `${issuer}/jwks`,
      OIDC_UNIFIED_CLIENT_ID: 'cyber-range',
      OIDC_UNIFIED_CLIENT_SECRET: browserSecret,
    });
    db = new PrismaService({ datasources: { db: { url: databaseUrl! } } });
    const mod = await Test.createTestingModule({
      controllers: [LearnerAuthController, PlatformSessionController, LegacyRangeBoundaryController],
      providers: [
        LearnerAuthService,
        OidcJwtVerifier,
        OidcPrincipalResolver,
        AdminAuthGuard,
        PlatformAccessService,
        TeachingClassService,
        { provide: PrismaService, useValue: db },
        { provide: KeycloakIdentityService, useValue: identity },
        { provide: KeycloakAccountProvisioner, useValue: directory },
      ],
    }).compile();
    auth = mod.get(LearnerAuthService);
    resolver = mod.get(OidcPrincipalResolver);
    classes = mod.get(TeachingClassService);
    await mod.get(PlatformAccessService).ensurePresetRoles();
    app = mod.createNestApplication();
    await app.init();
  });

  beforeEach(async () =>
    scoped(async () => {
      process.env.PLATFORM_RBAC_MODE = 'enforce';
      prefix = `id1-${randomUUID().slice(0, 12)}`;
      identity.confirmActive.mockReset().mockResolvedValue({ username: 'fixture' });
      identity.resolve
        .mockReset()
        .mockResolvedValue({ username: 'fixture', role: 'user', workspaceIds: [id('space-a')] });
      directory.findByUsername.mockReset().mockResolvedValue(null);
      directory.createUser
        .mockReset()
        .mockImplementation(async ({ username }: { username: string }) => ({ id: `kc-${username}` }));
      await seedTeachingWorkspaces(db, id, ['a', 'b']);
      await db.platformUser.createMany({
        data: ['staff', 'a', 'b', 'c', 'review'].map((n) => ({
          id: id(n),
          username: `learner-${id(n)}`,
          loginUsername: `learner-${id(n)}`,
          passwordHash: '',
          cloudWorkspaceId: id('space-a'),
          lifecycleType: n === 'staff' ? 'staff' : n === 'review' ? 'legacy_review' : 'class_managed',
          oidcIssuer: issuer,
          oidcSubject: subject(n),
        })),
      });
      await db.teachingClass.createMany({
        data: ['a', 'b', 'foreign'].map((n) => ({
          id: id(`class-${n}`),
          code: id(`code-${n}`),
          name: '同名班级',
          cloudWorkspaceId: id(n === 'foreign' ? 'space-b' : 'space-a'),
          expiresAt: new Date('2099-01-01T00:00:00Z'),
          createdByUserId: id('staff'),
        })),
      });
      await db.classEnrollment.createMany({
        data: [
          ...['a', 'b'].map((n) => ({
            id: id(`enrollment-${n}`),
            classId: id(`class-${n}`),
            userId: id(n),
            username: 'Same',
            normalizedUsername: 'same',
          })),
          ...['a', 'b'].map((n) => ({
            classId: id(`class-${n}`),
            userId: id('review'),
            legacyReviewRequired: true,
          })),
        ],
      });
      await db.classTeacher.create({ data: { classId: id('class-a'), userId: id('staff') } });
      await db.workspaceMembership.create({
        data: { id: randomUUID(), userId: id('staff'), cloudWorkspaceId: id('space-a'), source: 'fixture' },
      });
      await grant('staff', 'role-teacher');
      for (const n of ['a', 'b', 'c', 'review']) await grant(n);
      await db.rangeTemplate.create({
        data: {
          id: id('asset'),
          cloudWorkspaceId: id('space-a'),
          name: '旧资产',
          slug: id('asset'),
          version: '1',
          modulePathOrRef: 'fixture',
          variableSchema: {},
          outputSchema: {},
          ownerUserId: id('review'),
        },
      });
      await db.learnerAuthRateLimit.deleteMany();
    }),
  );

  afterEach(async () =>
    scoped(async () => {
      await db.rangeTemplate.deleteMany({ where: { id: id('asset') } });
      await db.learnerLoginContext.deleteMany({ where: { userId: { startsWith: prefix } } });
      await db.learnerAuthRateLimit.deleteMany();
      await cleanupR12ImportData(db, prefix);
    }),
  );
  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    await new Promise<void>((r) => jwks.close(() => r()));
    restoreEnv();
  });

  it('normalizes aliases, binds signed subjects & PKCE/Keycloak browser flows, validates JWT claims & single-use consumption', async () => {
    const res = await http(app.getHttpServer())
      .post('/auth/learners/classes')
      .send({ username: ' ＳＡＭＥ ' })
      .expect(200);
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.body.classes).toEqual(
      ['a', 'b'].map((n) => ({ id: id(`class-${n}`), name: '同名班级', code: id(`code-${n}`) })),
    );
    await http(app.getHttpServer()).post('/auth/learners/classes').send({ username: '*' }).expect(400);

    // Identical aliases bind distinct subjects & verify JWT sig/aud/iss/exp/azp/scope/PKCE/state/single-use
    const a = await ctx(),
      b = await ctx(flow('SAME', 'class-b'));
    expect(a.loginHint).not.toBe(b.loginHint);
    const parts = token().split('.');
    parts[2] = `${parts[2][0] === 'a' ? 'b' : 'a'}${parts[2].slice(1)}`;
    for (const bad of [
      token('b'),
      token('a', { aud: 'cyber-range-mcp' }),
      token('a', { iss: issuer + '/x' }),
      token('a', { exp: 1 }),
      token('a', { azp: 'other' }),
      token('a', { scope: 'openid mcp-access' }),
      parts.join('.'),
    ]) {
      await expect(auth.complete(bad, a)).rejects.toThrow();
    }
    await expect(
      auth.complete(token(), { ...a, state: randomBytes(32).toString('base64url') }),
    ).rejects.toThrow();
    await expect(
      auth.complete(token(), { ...a, codeVerifier: randomBytes(32).toString('base64url') }),
    ).rejects.toThrow();
    const race = await Promise.allSettled([auth.complete(token('a'), a), auth.complete(token('a'), a)]);
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    await expect(auth.complete(token('b'), b)).resolves.toEqual({ ok: true });

    // Keycloak browser flow + expired/disabled ambiguity & stale binding rejection
    const inp = flow(),
      kbEp = '/auth/learners/keycloak-browser';
    const sendKb = (body: object) =>
      http(app.getHttpServer()).post(kbEp).set('Authorization', `Bearer ${browserSecret}`).send(body);
    await http(app.getHttpServer())
      .post(kbEp)
      .set('Authorization', 'Bearer bad')
      .send({ username: inp.username, classId: inp.classId })
      .expect(401);
    const cands = (await sendKb({ username: inp.username }).expect(200)).body.classes;
    const choice = { ...inp, binding: cands[0].binding };
    expect((await sendKb(choice).expect(200)).body).toEqual({ subject: subject('a') });
    const browser = { browser: true, state: inp.state, codeVerifier: inp.codeVerifier },
      claims = { scope: 'openid web-access' };
    await expect(auth.complete(token('b', claims), browser)).rejects.toThrow('登录上下文无效');
    await expect(auth.complete(token('a', claims), browser)).resolves.toEqual({ ok: true });
    await expect(auth.complete(token('a', claims), browser)).rejects.toThrow('登录上下文无效');
    await expect(auth.complete(token('staff', claims), browser)).resolves.toEqual({ ok: true });

    // Alias change invalidates context even when changed back; expired context fails
    const c2 = await ctx();
    await db.classEnrollment.update({
      where: { id: id('enrollment-a') },
      data: { username: 'new', normalizedUsername: 'new' },
    });
    await db.classEnrollment.update({
      where: { id: id('enrollment-a') },
      data: { username: 'Same', normalizedUsername: 'same' },
    });
    await expect(auth.complete(token(), c2)).rejects.toThrow();
    expect(
      (await db.classEnrollment.findUniqueOrThrow({ where: { id: id('enrollment-a') } })).aliasVersion,
    ).toBe(3);
    const expC = await ctx();
    await db.learnerLoginContext.updateMany({
      where: { consumedAt: null, userId: id('a') },
      data: { expiresAt: new Date(1) },
    });
    await expect(auth.complete(token(), expC)).rejects.toThrow();

    // Session locator exposure + stale binding after class expiry
    const sL = await http(app.getHttpServer())
      .get('/admin/session')
      .set('Authorization', `Bearer ${token()}`)
      .expect(200);
    expect(sL.body).toMatchObject({
      username: 'Same',
      accountLifecycle: 'class_managed',
      learnerLogin: { classId: id('class-a') },
    });
    const sS = await http(app.getHttpServer())
      .get('/admin/session')
      .set('Authorization', `Bearer ${token('staff')}`)
      .expect(200);
    expect(sS.body.learnerLogin).toBeUndefined();
    const cands2 = (await sendKb({ username: 'same' }).expect(200)).body.classes;
    await db.teachingClass.update({
      where: { id: id('class-a') },
      data: { expiresAt: new Date(0), lifecycleVersion: { increment: 1 } },
    });
    expect((await sendKb({ username: 'same' }).expect(200)).body.classes).toHaveLength(2);
    await sendKb({ ...flow(), binding: cands2[0].binding }).expect(401);
  });

  it('freezes expired learners on new and existing sessions despite an added staff role, but leaves teachers and legacy assets intact', async () => {
    const value = await ctx();
    await grant('a', 'role-teacher');
    const before = await db.platformUser.findUniqueOrThrow({ where: { id: id('review') } });
    await db.teachingClass.update({ where: { id: id('class-a') }, data: { expiresAt: new Date(1) } });
    await expect(auth.complete(token(), value)).rejects.toThrow();
    await expect(ctx()).rejects.toThrow();
    await http(app.getHttpServer())
      .get('/admin/session')
      .set('Authorization', `Bearer ${token()}`)
      .expect(401);
    await http(app.getHttpServer())
      .post('/auth/learners/complete')
      .set('Authorization', `Bearer ${token('staff')}`)
      .send({})
      .expect(200);
    const after = await db.platformUser.findUniqueOrThrow({ where: { id: id('review') } });
    expect([after.id, after.oidcIssuer, after.oidcSubject]).toEqual([
      before.id,
      before.oidcIssuer,
      before.oidcSubject,
    ]);
    expect((await db.rangeTemplate.findUniqueOrThrow({ where: { id: id('asset') } })).ownerUserId).toBe(
      before.id,
    );
    expect(await db.classEnrollment.count({ where: { userId: id('review') } })).toBe(2);
    await expect(auth.complete(token('review'), {})).rejects.toThrow();
  });

  it('closes current aliases on class deletion, preserves enrollment history, invalidates contexts and permits a new enrollment', async () => {
    const delCtx = await ctx(flow('same', 'class-a'));
    const before = await db.classEnrollment.findUniqueOrThrow({ where: { id: id('enrollment-a') } });
    await classes.remove({ id: id('staff'), role: 'user' }, id('class-a'));
    const closed = await db.classEnrollment.findUniqueOrThrow({ where: { id: id('enrollment-a') } });
    expect(closed.removedAt).toBeInstanceOf(Date);
    expect([
      closed.id,
      closed.userId,
      closed.classId,
      closed.createdAt,
      closed.username,
      closed.normalizedUsername,
    ]).toEqual([
      before.id,
      before.userId,
      before.classId,
      before.createdAt,
      before.username,
      before.normalizedUsername,
    ]);
    expect((await db.teachingClass.findUniqueOrThrow({ where: { id: id('class-a') } })).deletedAt).toEqual(
      closed.removedAt,
    );
    await expect(auth.complete(token(), delCtx)).rejects.toThrow();
    expect(
      (await auth.classes('same', id('deleted-class-client'))).classes.map((row) => row.id),
    ).not.toContain(id('class-a'));
    const next = await db.classEnrollment.create({
      data: {
        classId: id('class-b'),
        userId: id('a'),
        username: 'new-alias',
        normalizedUsername: 'new-alias',
      },
    });
    expect(next.id).not.toBe(closed.id);
    expect(await db.classEnrollment.count({ where: { userId: id('a') } })).toBe(2);
    await expect(auth.complete(token(), delCtx)).rejects.toThrow();
    expect(await db.classEnrollment.count({ where: { classId: id('class-a') } })).toBe(2);
  });

  it.each(['off', 'shadow', 'enforce'])(
    'enforces RBAC mode %s boundaries for learners vs staff across resolver and HTTP guards',
    async (mode) => {
      process.env.PLATFORM_RBAC_MODE = mode;
      await expect(auth.complete(token('staff'), {})).resolves.toEqual({ ok: true });
      await expect(auth.complete(token('a'), {})).rejects.toThrow();
      if (mode !== 'enforce') {
        await expect(ctx()).rejects.toThrow('尚未开放');
        await expect(resolver.resolve({ issuer, subject: subject('a') }, token())).rejects.toThrow(
          'learner_access_requires_enforce',
        );
        for (const p of ['/admin/session', '/admin/ranges']) {
          await http(app.getHttpServer()).get(p).set('Authorization', `Bearer ${token()}`).expect(401);
          await http(app.getHttpServer())
            .get(p)
            .set('Authorization', `Bearer ${token('staff')}`)
            .expect(200);
        }
      }
    },
  );

  it('enforces lifecycle blocks, multi-class PG constraints, class deletion closure, immutable class codes & rate limits', async () => {
    for (const issue of ['pending', 'manual', 'expiry', 'workspace', 'no-class'] as const) {
      const v = await ctx();
      if (issue === 'pending')
        await db.identityProvisioning.create({
          data: {
            id: randomUUID(),
            operationKey: randomUUID(),
            username: 'f',
            platformUserId: id('a'),
            phase: 'identity_unconfirmed',
          },
        });
      if (issue === 'manual')
        await db.platformUser.update({
          where: { id: id('a') },
          data: { accessBlockReasons: ['manual_disabled'] },
        });
      if (issue === 'expiry')
        await db.teachingClass.update({ where: { id: id('class-a') }, data: { expiresAt: null } });
      if (issue === 'workspace')
        await db.cloudWorkspace.update({ where: { id: id('space-a') }, data: { archivedAt: new Date() } });
      if (issue === 'no-class')
        await db.classEnrollment.update({
          where: { id: id('enrollment-a') },
          data: { removedAt: new Date() },
        });
      await expect(auth.complete(token(), v)).rejects.toThrow();
      await db.identityProvisioning.deleteMany({ where: { platformUserId: id('a') } });
      await db.platformUser.update({ where: { id: id('a') }, data: { accessBlockReasons: [] } });
      await db.teachingClass.update({
        where: { id: id('class-a') },
        data: { expiresAt: new Date('2099-01-01T00:00:00Z') },
      });
      await db.cloudWorkspace.update({ where: { id: id('space-a') }, data: { archivedAt: null } });
    }

    // Multi-class enrollment constraints + fixed workspace + closed enrollment immutability
    const dups = await Promise.allSettled(
      ['u1', 'u2'].map((u) =>
        db.classEnrollment.create({
          data: { classId: id('class-a'), userId: id('c'), username: u, normalizedUsername: u },
        }),
      ),
    );
    expect(dups.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const cur = await db.classEnrollment.findFirstOrThrow({
      where: { classId: id('class-a'), userId: id('c'), removedAt: null },
    });
    await db.classEnrollment.create({
      data: { classId: id('class-b'), userId: id('c'), username: 'uniq', normalizedUsername: 'uniq' },
    });
    await expect(
      db.classEnrollment.create({
        data: { classId: id('class-foreign'), userId: id('c'), username: 'uniq', normalizedUsername: 'uniq' },
      }),
    ).rejects.toThrow('fixed workspace');
    await db.classEnrollment.update({ where: { id: cur.id }, data: { removedAt: new Date() } });
    await expect(
      db.classEnrollment.update({ where: { id: cur.id }, data: { removedAt: null } }),
    ).rejects.toThrow('Closed enrollment');

    // Class codes are immutable & require zoned expiry
    await expect(classes.create({ id: id('staff'), role: 'user' }, '新班')).rejects.toThrow('时区');
    await expect(
      classes.create({ id: id('staff'), role: 'user' }, '新班', undefined, '2099-01-01T00:00:00'),
    ).rejects.toThrow('时区');
    const cr = await classes.create(
      { id: id('staff'), role: 'user' },
      '新班',
      undefined,
      '2099-01-01T00:00:00Z',
    );
    await expect(
      db.teachingClass.update({ where: { id: cr.id }, data: { code: 'changed' } }),
    ).rejects.toThrow('immutable');

    // Rate limit & max-10 locators
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      const extra = Array.from({ length: 11 }, (_, i) => `ex-${i}`);
      await db.platformUser.createMany({
        data: extra.map((n) => ({
          id: id(n),
          username: id(n),
          loginUsername: id(n),
          passwordHash: '',
          lifecycleType: 'class_managed',
          cloudWorkspaceId: id('space-a'),
        })),
      });
      await db.teachingClass.createMany({
        data: extra.map((n) => ({
          id: id(`class-${n}`),
          name: n,
          cloudWorkspaceId: id('space-a'),
          createdByUserId: id('staff'),
          expiresAt: new Date('2099-01-01T00:00:00Z'),
        })),
      });
      await db.classEnrollment.createMany({
        data: extra.map((n) => ({
          classId: id(`class-${n}`),
          userId: id(n),
          username: 'same',
          normalizedUsername: 'same',
        })),
      });
      expect((await auth.classes('same', id('c-cap'))).classes).toHaveLength(10);
      for (let i = 0; i < 60; i++) await auth.classes('one-alias', id(`uc-${i}`));
      await expect(auth.classes('one-alias', id('uc-61'))).rejects.toMatchObject({ status: 429 });
    } finally {
      clock.mockRestore();
    }
  });
});
