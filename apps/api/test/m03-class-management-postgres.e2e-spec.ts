import { randomUUID } from 'node:crypto';
import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import http from 'supertest';

import { runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { assertAuthorizationManagers } from '../src/authorization/authorization-invariants';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { PrismaService } from '../src/database/prisma.service';
import {
  IdentityDirectoryTimeout,
  KeycloakAccountProvisioner,
} from '../src/identity/keycloak-account-provisioner';
import { PlatformAccountsService } from '../src/identity/platform-accounts.service';
import { ClassIdentityWorkerService } from '../src/teaching/class-identity-worker.service';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingLearnerAccountsController } from '../src/teaching/teaching-learner-accounts.controller';
import { TeachingLearnerAccountsService } from '../src/teaching/teaching-learner-accounts.service';
import { TeachingLearnerLifecycleService } from '../src/teaching/teaching-learner-lifecycle.service';
import { TeachingController } from '../src/teaching/teaching.controller';
import { createInMemoryDirectoryMock } from './support/fake-keycloak-http-server';
import {
  applyTeachingAuthEnv,
  assertLocalTestDatabaseUrl,
  cleanupR12ImportData,
  createTeachingKeycloakApp,
  makeTeachingActor,
  makeTeachingRequest,
  seedTeachingUser,
  seedTeachingWorkspaces,
} from './support/postgres-teaching-harness';

jest.setTimeout(30_000);
const url = process.env.M03_TEST_DATABASE_URL;
const scope = <T>(fn: () => Promise<T>) => runInSystemCloudWorkspaceScope(fn);

(url ? describe : describe.skip)('M03 class management & HTTP routes with real PostgreSQL', () => {
  let db: PrismaService, access: PlatformAccessService, classes: TeachingClassService;
  let learners: TeachingLearnerAccountsService, worker: ClassIdentityWorkerService, app: INestApplication;
  let prefix: string, restoreEnv: () => void;
  const dir = createInMemoryDirectoryMock();
  const { identities, directory } = dir;
  const issuer = 'http://isolated-m03.invalid/realms/m03';
  const id = (p: string) => `${prefix}-${p}`,
    actor = (name = 'teacher') => makeTeachingActor(id, name),
    req = (name = 'teacher') => makeTeachingRequest(id, name) as never;
  const expiry = () => new Date(Date.now() + 86_400_000).toISOString(),
    ver = async (name = 'one', who = 'teacher', ws?: string) =>
      (await classes.get(actor(who), id(name), ws)).lifecycleVersion;
  const read = () =>
    scope(() =>
      db.platformUser.findUniqueOrThrow({ where: { id: id('learner') }, include: accountAccessInclude }),
    );
  const setExpiry = (classId: string, at: string) =>
    scope(() => db.teachingClass.update({ where: { id: classId }, data: { expiresAt: new Date(at) } }));
  const ep = (name: string, m: 'get' | 'post' | 'patch' | 'delete', p: string, ws?: string) => {
    const r = http(app.getHttpServer())[m](p).set('authorization', `Bearer ${name}.fixture.signature`);
    return ws ? r.set('x-cloud-workspace-id', ws) : r;
  };
  const classPath = (name = 'one') => `/admin/teaching/classes/${id(name)}`,
    opPath = (opId: string) => `/admin/teaching/learner-operations/${opId}`;

  beforeAll(async () => {
    assertLocalTestDatabaseUrl(url!);
    restoreEnv = applyTeachingAuthEnv({ issuer, encryptionKey: 'cd'.repeat(32) });
    db = new PrismaService({ datasources: { db: { url: url! } } });
    access = new PlatformAccessService(db);
    await access.ensurePresetRoles();
    classes = new TeachingClassService(db, access);
    worker = new ClassIdentityWorkerService(db, directory as never);
    learners = new TeachingLearnerAccountsService(
      db,
      access,
      classes,
      directory as never,
      new TeachingLearnerLifecycleService(db, access, classes, directory as never),
    );
    ({ app } = await createTeachingKeycloakApp({
      db,
      access,
      issuer: () => issuer,
      id,
      controllers: [TeachingController, TeachingLearnerAccountsController],
      providers: [
        { provide: TeachingClassService, useValue: classes },
        { provide: TeachingLearnerAccountsService, useValue: learners },
        TeachingLearnerLifecycleService,
        { provide: KeycloakAccountProvisioner, useValue: directory },
      ],
      confirmActive: async (sub) => {
        if (!identities.get(sub)?.enabled) throw new UnauthorizedException('Fixture identity is disabled');
        return { username: identities.get(sub)!.username };
      },
    }));
  });

  beforeEach(async () =>
    scope(async () => {
      prefix = `m03-${randomUUID().slice(0, 10)}`;
      dir.reset();
      await seedTeachingWorkspaces(db, id, ['a', 'b']);
      for (const name of [
        'admin',
        'teacher',
        'teacher2',
        'outsider',
        'teacher-b',
        'learner',
        'other-learner',
      ]) {
        const isL = name.endsWith('learner');
        const ws = name === 'admin' ? null : id(name === 'teacher-b' ? 'space-b' : 'space-a');
        await seedTeachingUser(db, {
          id,
          name,
          username: name,
          issuer,
          workspaceId: ws,
          roleId: name === 'admin' ? 'role-platform-admin' : isL ? 'role-learner' : 'role-teacher',
          scopeType: name === 'admin' || isL ? 'platform' : 'workspace',
          lifecycleType: isL ? 'class_managed' : 'staff',
          membership: Boolean(ws && !isL),
          grantId: randomUUID(),
          identities,
        });
      }
      for (const [name, ws, ts] of [
        ['one', 'space-a', ['teacher', 'teacher2']],
        ['two', 'space-a', ['teacher', 'teacher2']],
        ['unrelated', 'space-a', ['outsider']],
        ['foreign', 'space-b', ['teacher-b']],
      ] as const) {
        await db.teachingClass.create({
          data: {
            id: id(name),
            name,
            code: id(`code-${name}`),
            cloudWorkspaceId: id(ws),
            createdByUserId: id(name === 'foreign' ? 'admin' : 'teacher'),
            expiresAt: new Date(expiry()),
            teachers: { create: ts.map((u) => ({ userId: id(u) })) },
          },
        });
      }
      await db.classEnrollment.createMany({
        data: [
          {
            id: id('enrollment'),
            classId: id('one'),
            userId: id('learner'),
            username: 'Same',
            normalizedUsername: 'same',
          },
          {
            id: id('other-enrollment'),
            classId: id('unrelated'),
            userId: id('other-learner'),
            username: 'hidden',
            normalizedUsername: 'hidden',
          },
        ],
      });
    }),
  );

  afterEach(async () => scope(() => cleanupR12ImportData(db, prefix)));
  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    restoreEnv?.();
  });

  it('previews shortening impact, rejects stale versions/memberships, selects teachers, enforces takeover & protects enrollments', async () => {
    const curVer = await ver(),
      past = new Date(1).toISOString();
    await expect(
      classes.update(actor(), id('one'), { expiresAt: past, expectedVersion: curVer }),
    ).rejects.toThrow('预览');
    const imp = await classes.expiryImpact(actor(), id('one'), past);
    expect(imp).toMatchObject({
      affectedLearnerCount: 1,
      taskIntegration: 'available',
      openTaskCount: 0,
      runningInstanceCount: 0,
    });
    await classes.removeLearner(actor(), id('one'), id('learner'));
    const rmVer = await ver();
    await expect(
      classes.update(actor(), id('one'), {
        expiresAt: past,
        expectedVersion: rmVer,
        impactToken: imp.impactToken,
        confirmImpact: true,
      }),
    ).rejects.toThrow('重新预览');
    await classes.restoreLearner(actor(), id('one'), id('learner'), { expectedVersion: rmVer });
    const v2 = await ver(),
      imp2 = await classes.expiryImpact(actor(), id('one'), past);
    expect(
      (
        await classes.update(actor(), id('one'), {
          expiresAt: past,
          expectedVersion: v2,
          impactToken: imp2.impactToken,
          confirmImpact: true,
        })
      ).lifecycleVersion,
    ).toBe(v2 + 1);
    await expect(classes.update(actor(), id('one'), { name: 'stale', expectedVersion: v2 })).rejects.toThrow(
      '变化',
    );
    expect(accountAccessIssue(await read())).toBe('class_expired');

    const candIds = (await classes.teacherCandidates(actor(), id('one'), undefined)).items.map((c) => c.id);
    expect(candIds).toEqual(expect.arrayContaining([id('teacher'), id('teacher2')]));
    expect(candIds).not.toContain(id('teacher-b'));
    await expect(classes.bindTeacher(actor(), id('one'), id('teacher-b'))).rejects.toThrow();
    await expect(classes.unbindTeacher(actor(), id('one'), id('teacher'), false)).rejects.toThrow('解除');
    await classes.unbindTeacher(actor(), id('one'), id('teacher'), true);
    await expect(classes.unbindTeacher(actor('teacher2'), id('one'), id('teacher2'), true)).rejects.toThrow(
      '保留',
    );

    await scope(() =>
      db.platformUser.updateMany({
        where: { id: { in: [id('teacher'), id('teacher2')] } },
        data: { status: 'disabled', accessBlockReasons: ['manual_disabled'] },
      }),
    );
    const affected = await scope(() =>
      db.$transaction((tx) => assertAuthorizationManagers(tx, false, [id('teacher'), id('teacher2')], true)),
    );
    expect([
      affected.map((c) => c.id).includes(id('one')),
      (await db.teachingClass.findUniqueOrThrow({ where: { id: id('one') } })).takeoverRequired,
    ]).toEqual([true, true]);
  });

  it('transfers stably, blocks cross-space/admin removal, hides staff & former learners from lookup, and restores deleted-class learners', async () => {
    const srcVer = await ver('one'),
      dstVer = await ver('two'),
      before = await read();
    await expect(
      classes.transferLearner(
        actor('admin'),
        id('one'),
        id('learner'),
        { targetClassId: id('foreign'), expectedVersion: srcVer, targetExpectedVersion: 1 },
        id('space-a'),
      ),
    ).rejects.toThrow();
    await scope(() =>
      db.platformUser.update({ where: { id: id('learner') }, data: { studentNo: id('priv-no') } }),
    );
    expect((await classes.lookup(actor(), { studentNo: id('priv-no') })).id).toBe(id('learner'));
    await scope(async () => {
      await db.platformUser.update({ where: { id: id('teacher2') }, data: { studentNo: id('staff-no') } });
      await db.userRoleAssignment.updateMany({
        where: { userId: id('teacher2') },
        data: { status: 'revoked' },
      });
    });
    await expect(classes.lookup(actor(), { studentNo: id('staff-no') })).rejects.toThrow('未找到');
    await expect(
      classes.lookup(actor('admin'), { studentNo: id('staff-no') }, id('space-a')),
    ).rejects.toThrow('未找到');
    await scope(() =>
      db.userRoleAssignment.updateMany({ where: { userId: id('teacher2') }, data: { status: 'active' } }),
    );

    const pGrant = id('cm-admin');
    await scope(() =>
      db.userRoleAssignment.create({
        data: {
          id: pGrant,
          userId: id('learner'),
          roleId: 'role-platform-admin',
          scopeType: 'platform',
          scopeId: '',
        },
      }),
    );
    await expect(classes.removeLearner(actor(), id('one'), id('learner'))).rejects.toMatchObject({
      status: 409,
    });
    await scope(() => db.userRoleAssignment.update({ where: { id: pGrant }, data: { status: 'revoked' } }));

    expect(
      (
        await classes.transferLearner(actor(), id('one'), id('learner'), {
          targetClassId: id('two'),
          expectedVersion: srcVer,
          targetExpectedVersion: dstVer,
        })
      ).username,
    ).toBe('Same');
    const after = await read(),
      oldEnr = await db.classEnrollment.findUniqueOrThrow({ where: { id: id('enrollment') } });
    expect([after.id, after.oidcSubject, after.loginUsername, Boolean(oldEnr.removedAt)]).toEqual([
      before.id,
      before.oidcSubject,
      before.loginUsername,
      true,
    ]);
    await expect(
      db.classEnrollment.update({ where: { id: oldEnr.id }, data: { removedAt: null } }),
    ).rejects.toThrow('immutable');

    await classes.unbindTeacher(actor(), id('two'), id('teacher'), true);
    await expect(classes.learnerDetail(actor(), id('learner'))).rejects.toThrow();
    await classes.removeLearner(actor('teacher2'), id('two'), id('learner'));
    await expect(classes.lookup(actor(), { studentNo: id('priv-no') })).rejects.toThrow('未找到');
    await expect(classes.addLearner(actor(), id('one'), id('learner'))).rejects.toThrow();
    await worker.runOnce();
    const firstSnap = await read();
    await worker.runOnce();
    expect((await read()).accessBlockReasons).toEqual(firstSnap.accessBlockReasons);

    await classes.restoreLearner(
      actor('admin'),
      id('one'),
      id('learner'),
      { expectedVersion: await ver('one', 'admin', id('space-a')) },
      id('space-a'),
    );
    await classes.remove(actor(), id('one'));
    await worker.runOnce();
    expect((await classes.learnerDetail(actor('admin'), id('learner'), id('space-a'))).accountState).toBe(
      'unassigned',
    );
    await classes.restoreLearner(
      actor('admin'),
      id('two'),
      id('learner'),
      { expectedVersion: await ver('two', 'admin', id('space-a')) },
      id('space-a'),
    );
    await worker.runOnce();
    expect(accountAccessIssue(await read())).toBeNull();
  });

  it('handles class expiry sweeps, manual/external blocks, timeouts, transfer/lease races & stale snapshots', async () => {
    // Expiry -> disable + rename preservation + manual disable + extension + admin lift
    await setExpiry(id('one'), new Date(1).toISOString());
    await worker.runOnce();
    expect(identities.get(id('subject-learner'))!.enabled).toBe(false);
    expect(directory.logout).toHaveBeenCalledWith(id('subject-learner'));
    await scope(() => db.teachingClass.update({ where: { id: id('one') }, data: { name: '更名仍到期' } }));
    await worker.runOnce();
    const accounts = new PlatformAccountsService(db, access, directory as never);
    await accounts.setStatus(req('admin'), id('learner'), { operationId: randomUUID(), status: 'disabled' });
    await setExpiry(id('one'), expiry());
    await worker.runOnce();
    expect((await read()).accessBlockReasons).toEqual(['manual_disabled']);
    expect(identities.get(id('subject-learner'))!.enabled).toBe(false);
    await accounts.setStatus(req('admin'), id('learner'), { operationId: randomUUID(), status: 'active' });
    expect(accountAccessIssue(await read())).toBeNull();
    expect(identities.get(id('subject-learner'))!.enabled).toBe(true);

    // Late disable during transfer + recovery
    await setExpiry(id('one'), new Date(1).toISOString());
    directory.setEnabled.mockImplementationOnce(async (sub, enabled) => {
      identities.get(sub)!.enabled = enabled;
      const s = await classes.get(actor(), id('one')),
        t = await classes.get(actor(), id('two'));
      await classes.transferLearner(actor(), id('one'), id('learner'), {
        targetClassId: id('two'),
        expectedVersion: s.lifecycleVersion,
        targetExpectedVersion: t.lifecycleVersion,
      });
    });
    await worker.runOnce();
    await worker.runOnce();
    expect(accountAccessIssue(await read())).toBeNull();
    expect(identities.get(id('subject-learner'))!.enabled).toBe(true);

    // Timeout -> identity_unconfirmed -> retry; lost execution token; replacement lease race; stale disabled snapshot
    await setExpiry(id('two'), new Date(1).toISOString());
    directory.setEnabled.mockRejectedValueOnce(new IdentityDirectoryTimeout());
    await worker.runOnce();
    const unconf = await db.classIdentityOperation.findFirstOrThrow({
      where: { userId: id('learner'), state: 'identity_unconfirmed' },
    });
    await db.classIdentityOperation.update({ where: { id: unconf.id }, data: { retryAt: new Date(1) } });
    await worker.runOnce();
    expect(identities.get(id('subject-learner'))!.enabled).toBe(false);

    // Replacement worker completes restore before late worker commits
    await setExpiry(id('two'), expiry());
    directory.setEnabled.mockClear();
    directory.logout.mockClear();
    const repl = new ClassIdentityWorkerService(db, directory as never);
    directory.setEnabled.mockImplementationOnce(async (sub, enabled) => {
      identities.get(sub)!.enabled = enabled;
      const running = await db.classIdentityOperation.findFirstOrThrow({
        where: { userId: id('learner'), action: 'restore', state: 'running' },
      });
      await db.classIdentityOperation.update({
        where: { id: running.id },
        data: { leaseExpiresAt: new Date(1) },
      });
      await repl.runOnce();
    });
    await worker.runOnce();
    expect(directory.setEnabled.mock.calls.map(([, e]) => e)).toEqual([true]);
    expect(identities.get(id('subject-learner'))!.enabled).toBe(true);

    // Lost execution token prevents directory write + stale disabled snapshot rejected
    await setExpiry(id('two'), new Date(1).toISOString());
    directory.setEnabled.mockClear();
    directory.getUser.mockImplementationOnce(async (sub) => {
      await db.classIdentityOperation.updateMany({
        where: { userId: id('learner'), state: 'running' },
        data: { executionToken: 'other-worker' },
      });
      return { ...identities.get(sub)! };
    });
    await worker.runOnce();
    expect(directory.setEnabled).not.toHaveBeenCalled();

    // Revoked role blocks restore; delayed enable cannot escape newer manual disable
    await db.classIdentityOperation.deleteMany({ where: { userId: id('learner') } });
    await worker.runOnce();
    await db.userRoleAssignment.updateMany({ where: { userId: id('learner') }, data: { status: 'revoked' } });
    await setExpiry(id('two'), expiry());
    await worker.runOnce();
    expect(identities.get(id('subject-learner'))!.enabled).toBe(false);
    await db.userRoleAssignment.updateMany({ where: { userId: id('learner') }, data: { status: 'active' } });
    directory.setEnabled.mockImplementationOnce(async (sub, enabled) => {
      identities.get(sub)!.enabled = enabled;
      await scope(() =>
        db.platformUser.update({
          where: { id: id('learner') },
          data: {
            status: 'disabled',
            accessBlockReasons: { push: 'manual_disabled' },
            identitySyncVersion: { increment: 1 },
            identityActiveOperationId: 'new-manual',
          },
        }),
      );
    });
    await worker.runOnce();
    expect(identities.get(id('subject-learner'))!.enabled).toBe(false);
    expect((await read()).identityActiveOperationId).toBe('new-manual');
  });

  it.each(['manual_disabled', 'external_disabled', 'legacy_review', 'password_reset_pending'])(
    'does not clear %s during extension and preserves external_disabled',
    async (reason) => {
      if (reason === 'external_disabled') identities.get(id('subject-learner'))!.enabled = false;
      await setExpiry(id('one'), new Date(1).toISOString());
      await worker.runOnce();
      if (reason !== 'external_disabled')
        await scope(() =>
          db.platformUser.update({
            where: { id: id('learner') },
            data: { accessBlockReasons: { push: reason } },
          }),
        );
      await setExpiry(id('one'), expiry());
      await worker.runOnce();
      expect(identities.get(id('subject-learner'))!.enabled).toBe(false);
      expect((await read()).accessBlockReasons).toContain(reason);
    },
  );

  it.each([
    ['pending', 'intent', false],
    ['pending', 'profile_updated', false],
    ['running', 'intent', false],
    ['running', 'profile_updated', false],
    ['running', 'intent', true],
    ['running', 'profile_updated', true],
  ] as const)(
    'prioritizes expiry over %s/%s profile op (activeLease=%s)',
    async (state, stage, activeLease) => {
      const opId = randomUUID();
      await scope(async () => {
        const u = await db.platformUser.update({
          where: { id: id('learner') },
          data: { identitySyncVersion: { increment: 1 }, identityActiveOperationId: opId },
        });
        await db.identityAccountOperation.create({
          data: {
            id: opId,
            actorUserId: id('admin'),
            targetUserId: u.id,
            type: 'profile',
            state,
            stage,
            requestHash: 'exp-prof',
            requestData: { displayName: '待同步' },
            issuer: u.oidcIssuer!,
            externalSubject: u.oidcSubject,
            accountVersion: u.identitySyncVersion,
            executionToken: state === 'running' ? 'prof-w' : null,
            leaseExpiresAt: state === 'running' ? new Date(activeLease ? Date.now() + 60_000 : 1) : null,
          },
        });
      });
      await setExpiry(id('one'), new Date(1).toISOString());
      await worker.runOnce();
      const op = await db.identityAccountOperation.findUniqueOrThrow({ where: { id: opId } });
      expect(accountAccessIssue(await read())).toMatch(/^class_expired:/);
      if (activeLease) {
        expect(op).toMatchObject({ state: 'running', stage, executionToken: 'prof-w' });
        expect(directory.setEnabled).not.toHaveBeenCalled();
      } else {
        expect(op).toMatchObject({ state: 'superseded', errorCode: 'class_lifecycle_priority' });
        expect(identities.get(id('subject-learner'))!.enabled).toBe(false);
      }
    },
  );

  it('creates learners idempotently, serves co-teacher passwords, blocks protected/reconcile abuse & keeps equal studentNo distinct', async () => {
    const t1 = await classes.get(actor(), id('one')),
      opId = randomUUID();
    const inp = {
      operationId: opId,
      username: 'new-user',
      displayName: '新学员',
      studentNo: '001',
      password: 'M03-Test-Password-123!',
      expectedVersion: t1.lifecycleVersion,
    };
    const [c1, c2] = await Promise.all([
      learners.create(req(), id('one'), inp),
      learners.create(req(), id('one'), inp),
    ]);
    expect(c1.userId).toBe(c2.userId);
    expect(directory.createUser).toHaveBeenCalledTimes(1);
    const [cred1, cred2] = await Promise.all([
      learners.credential(req(), opId),
      learners.credential(req('teacher2'), opId),
    ]);
    expect(cred1).toEqual(cred2);
    expect(cred1.password).toBe(inp.password);
    await expect(learners.credential(req('teacher-b'), opId)).rejects.toMatchObject({ status: 404 });
    await expect(
      learners.create(req(), id('one'), {
        ...inp,
        operationId: randomUUID(),
        expectedVersion: (await classes.get(actor(), id('one'))).lifecycleVersion,
      }),
    ).rejects.toThrow('同名');
    const cOther = await learners.create(req(), id('two'), {
      operationId: randomUUID(),
      username: 'other-user',
      displayName: '乙',
      studentNo: '001',
      expectedVersion: (await classes.get(actor(), id('two'))).lifecycleVersion,
    });
    expect(cOther.userId).not.toBe(c1.userId);

    // Protected directory identity refuses saved password read; transfer denies old class read
    const stored = await scope(() => db.identityAccountOperation.findUniqueOrThrow({ where: { id: opId } }));
    identities.get(stored.externalSubject!)!.protectedIdentity = true;
    await expect(learners.credential(req(), opId)).rejects.toMatchObject({
      status: 409,
      response: { code: 'PASSWORD_RECORD_UNAVAILABLE' },
    });
    identities.get(stored.externalSubject!)!.protectedIdentity = false;
    await classes.transferLearner(actor(), id('one'), c1.userId, {
      targetClassId: id('two'),
      expectedVersion: (await classes.get(actor(), id('one'))).lifecycleVersion,
      targetExpectedVersion: (await classes.get(actor(), id('two'))).lifecycleVersion,
    });
    await expect(learners.credential(req(), opId)).rejects.toMatchObject({ status: 404 });

    // Uncertain create across service restart requires admin reconciliation
    let createdSub = '';
    directory.createUser.mockImplementationOnce(async ({ username, displayName }) => {
      createdSub = `kc-${randomUUID()}`;
      identities.set(createdSub, { id: createdSub, username, displayName, enabled: true });
      throw new IdentityDirectoryTimeout();
    });
    const uOp = randomUUID();
    const unk = await learners.create(req(), id('one'), {
      operationId: uOp,
      username: 'uncertain',
      displayName: '待核验',
      email: 'u@example.test',
      expectedVersion: (await classes.get(actor(), id('one'))).lifecycleVersion,
    });
    expect(unk.state).toBe('identity_unconfirmed');
    const restarted = new TeachingLearnerAccountsService(
      db,
      access,
      classes,
      directory as never,
      new TeachingLearnerLifecycleService(db, access, classes, directory as never),
    );
    await expect(restarted.retry(req(), uOp)).rejects.toThrow('核验');
    await expect(
      restarted.reconcile(req(), uOp, {
        subject: createdSub,
        expectedUpdatedAt: unk.updatedAt.toISOString(),
      }),
    ).rejects.toThrow('管理员');
    const rec = await restarted.reconcile(
      req('admin'),
      uOp,
      { subject: createdSub, expectedUpdatedAt: unk.updatedAt.toISOString() },
      id('space-a'),
    );
    expect(rec).toMatchObject({ state: 'completed', credentialAvailable: false });
    expect((await classes.learnerDetail(actor(), rec.userId)).email).toBe('u@example.test');
  });

  it('enforces M03 HTTP auth, pagination, class creation, Chinese alias normalization, hiding, expiry, teacher unbind, credentials & transfer', async () => {
    await http(app.getHttpServer()).get(classPath()).expect(401);
    await http(app.getHttpServer()).get(classPath()).set('authorization', 'Bearer malformed').expect(401);
    expect(
      (await ep('teacher', 'get', '/admin/teaching/classes').expect(200)).body.map(
        (i: { id: string }) => i.id,
      ),
    ).toEqual([id('one'), id('two')]);
    await ep('teacher', 'get', classPath(), id('space-b')).expect(403);
    await ep('teacher', 'get', '/admin/teaching/classes?scope=all').expect(403);
    await ep('teacher', 'get', '/admin/teaching/learner-operations?scope=all').expect(403);

    // Paging, validation & includeLearners=0
    const p1 = await ep('teacher', 'get', '/admin/teaching/classes')
      .query({ page: 1, pageSize: 1 })
      .expect(200);
    const p2 = await ep('teacher', 'get', '/admin/teaching/classes')
      .query({ page: 2, pageSize: 1 })
      .expect(200);
    expect(new Set([...p1.body.items, ...p2.body.items].map((r: { id: string }) => r.id))).toEqual(
      new Set([id('one'), id('two')]),
    );
    await ep('teacher', 'get', '/admin/teaching/classes')
      .query({ page: 1, teacherId: id('outsider') })
      .expect(403);
    await ep('teacher', 'get', '/admin/teaching/classes').query({ page: 1, pageSize: 101 }).expect(400);
    await ep('admin', 'get', '/admin/teaching/classes?page=1&teacherId=a&teacherId=b', id('space-a')).expect(
      400,
    );
    expect(
      (await ep('teacher', 'get', classPath()).query({ includeLearners: '0' }).expect(200)).body.learners,
    ).toBeUndefined();

    // Class creation idempotency + admin teacherIds + read-only workspace 403
    await ep('admin', 'post', '/admin/teaching/classes', id('space-a'))
      .send({ name: '缺老师', expiresAt: '2099-01-01T00:00:00Z' })
      .expect(400);
    await ep('admin', 'post', '/admin/teaching/classes', id('space-a'))
      .send({ name: '跨空间', expiresAt: '2099-01-01T00:00:00Z', teacherIds: [id('teacher-b')] })
      .expect(409);
    const cIn = {
      name: '新建共管班',
      expiresAt: '2099-01-01T00:00:00Z',
      operationId: randomUUID(),
      teacherIds: [id('teacher2')],
    };
    const [cr1, cr2] = await Promise.all(
      [1, 2].map(() => ep('teacher', 'post', '/admin/teaching/classes').send(cIn).expect(201)),
    );
    expect(cr1.body.id).toBe(cr2.body.id);
    await ep('teacher', 'post', '/admin/teaching/classes')
      .send({ ...cIn, name: '不同' })
      .expect(409);
    const admC = await ep('admin', 'post', '/admin/teaching/classes', id('space-a'))
      .send({
        name: '指定',
        expiresAt: cIn.expiresAt,
        operationId: randomUUID(),
        teacherIds: [id('teacher2')],
      })
      .expect(201);
    expect(admC.body.teacherIds).toEqual([id('teacher2')]);

    // Unrelated/foreign classes hidden from reads & writes
    for (const n of ['unrelated', 'foreign']) {
      await ep('teacher', 'get', classPath(n)).expect(404);
      await ep('teacher', 'patch', classPath(n)).send({ name: 'no', expectedVersion: 1 }).expect(404);
      await ep('teacher', 'post', `${classPath(n)}/learners/create`)
        .send({ operationId: randomUUID(), username: 'no', expectedVersion: 1 })
        .expect(404);
    }
    await ep('teacher', 'get', `/admin/teaching/learners/${id('other-learner')}`).expect(404);

    // Chinese username, no-store credentials, reconcile RBAC & HTTP transfer/remove/restore
    const cn = await ep('teacher', 'post', `${classPath()}/learners/create`)
      .send({
        operationId: randomUUID(),
        username: '学员Ａ12',
        password: 'M03-HTTP-Test-Password-123!',
        expectedVersion: 1,
      })
      .expect(201);
    expect(cn.body).toMatchObject({ state: 'completed', credentialAvailable: true, displayName: '学员Ａ12' });
    const rec = await ep('teacher', 'get', opPath(cn.body.id))
      .expect('cache-control', 'no-store')
      .expect(200);
    await ep('outsider', 'get', opPath(cn.body.id)).expect(404);
    const cred = await ep('teacher', 'post', `${opPath(cn.body.id)}/credential`)
      .send({})
      .expect('cache-control', 'no-store')
      .expect('pragma', 'no-cache')
      .expect(201);
    expect(cred.body.password).toBe('M03-HTTP-Test-Password-123!');
    expect(
      (
        await ep('teacher2', 'post', `${opPath(cn.body.id)}/credential`)
          .send({})
          .expect(201)
      ).body.password,
    ).toBe(cred.body.password);
    expect(JSON.stringify([cn.body, rec.body])).not.toContain(cred.body.password);

    let sub = '';
    directory.createUser.mockImplementationOnce(async ({ username, displayName }) => {
      sub = `kc-${randomUUID()}`;
      identities.set(sub, { id: sub, username, displayName, enabled: true });
      throw new IdentityDirectoryTimeout();
    });
    const curVer = (await ep('teacher', 'get', classPath()).expect(200)).body.lifecycleVersion;
    const unk = await ep('teacher', 'post', `${classPath()}/learners/create`)
      .send({ operationId: randomUUID(), username: 'unc-http', expectedVersion: curVer })
      .expect(201);
    const recBody = { subject: sub, expectedUpdatedAt: unk.body.updatedAt };
    await ep('teacher', 'post', `${opPath(unk.body.id)}/reconcile`)
      .send(recBody)
      .expect(403);
    await ep('teacher', 'post', `${opPath(unk.body.id)}/retry`)
      .send({})
      .expect(409);
    expect(
      (
        await ep('admin', 'post', `${opPath(unk.body.id)}/reconcile`, id('space-a'))
          .send(recBody)
          .expect(201)
      ).body,
    ).toMatchObject({ state: 'completed', credentialAvailable: false });

    // HTTP transfer, remove, restore & teacher candidate/unbind
    const s1 = (await ep('teacher', 'get', classPath()).expect(200)).body.lifecycleVersion;
    const s2 = (await ep('teacher', 'get', classPath('two')).expect(200)).body.lifecycleVersion;
    await ep('teacher', 'post', `${classPath()}/learners/${id('learner')}/transfer`)
      .send({ targetClassId: id('two'), expectedVersion: s1, targetExpectedVersion: s2 })
      .expect(201);
    await ep('teacher', 'delete', `${classPath('two')}/learners/${id('learner')}`).expect(200);
    expect(
      (
        await ep('teacher', 'get', '/admin/teaching/learners')
          .query({ page: 1, status: 'unassigned', classId: id('two') })
          .expect(200)
      ).body.total,
    ).toBe(1);
    const s1b = (await ep('teacher', 'get', classPath()).expect(200)).body.lifecycleVersion;
    await ep('teacher', 'post', `${classPath()}/learners/${id('learner')}/restore`)
      .send({ expectedVersion: s1b })
      .expect(201);
    expect(
      (await ep('teacher', 'get', `/admin/teaching/learners/${id('learner')}`).expect(200)).body
        .currentClassId,
    ).toBe(id('one'));

    await ep('teacher', 'post', `${classPath()}/teachers`)
      .send({ userId: id('outsider') })
      .expect(201);
    await ep('teacher', 'delete', `${classPath()}/teachers/${id('teacher')}`).expect(409);
    await ep('teacher', 'delete', `${classPath()}/teachers/${id('teacher')}?confirmSelf=1`).expect(200);
    await ep('teacher2', 'delete', `${classPath()}/teachers/${id('outsider')}`).expect(200);
    await ep('teacher2', 'delete', `${classPath()}/teachers/${id('teacher2')}?confirmSelf=1`).expect(409);

    // Expiry shortening via HTTP + read-only workspace block
    const vNow = (await ep('teacher2', 'get', classPath()).expect(200)).body.lifecycleVersion;
    const expIso = new Date(1).toISOString();
    const imp = (
      await ep('teacher2', 'get', `${classPath()}/expiry-impact`).query({ expiresAt: expIso }).expect(200)
    ).body;
    await ep('teacher2', 'patch', classPath())
      .send({
        name: '到期班',
        expiresAt: expIso,
        expectedVersion: vNow,
        impactToken: imp.impactToken,
        confirmImpact: true,
      })
      .expect(200);
    expect(
      (
        await ep('teacher2', 'get', '/admin/teaching/learners')
          .query({ page: 1, status: 'expired', search: 'Same' })
          .expect(200)
      ).body.total,
    ).toBe(1);
    await db.cloudWorkspace.update({ where: { id: id('space-a') }, data: { isReadOnly: true } });
    await ep('admin', 'post', '/admin/teaching/classes', id('space-a'))
      .send({ name: '只读拒绝', expiresAt: cIn.expiresAt, teacherIds: [id('teacher2')] })
      .expect(403);
  });
});
