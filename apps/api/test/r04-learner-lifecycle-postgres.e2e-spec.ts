import { randomUUID } from 'node:crypto';
import {
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
  type INestApplication,
} from '@nestjs/common';
import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import http from 'supertest';

import { runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { AuthorizationController } from '../src/authorization/authorization.controller';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { PrismaService } from '../src/database/prisma.service';
import {
  IdentityDirectoryTimeout,
  IdentityDirectoryValidation,
  KeycloakAccountProvisioner,
} from '../src/identity/keycloak-account-provisioner';
import { PlatformAccountsService } from '../src/identity/platform-accounts.service';
import { ClassIdentityWorkerService } from '../src/teaching/class-identity-worker.service';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingLearnerAccountsService } from '../src/teaching/teaching-learner-accounts.service';
import { TeachingLearnerLifecycleService } from '../src/teaching/teaching-learner-lifecycle.service';
import { TeachingController } from '../src/teaching/teaching.controller';
import { createInMemoryDirectoryMock } from './support/fake-keycloak-http-server';
import {
  applyTeachingAuthEnv,
  assertLocalTestDatabaseUrl,
  cleanupR12ImportData,
  createTeachingKeycloakApp,
  makeTeachingRequest,
  seedTeachingUser,
  seedTeachingWorkspaces,
  withDeferredRejectTrigger,
} from './support/postgres-teaching-harness';

jest.setTimeout(30_000);
const databaseUrl = process.env.R04_TEST_DATABASE_URL;
const scoped = <T>(work: () => Promise<T>) => runInSystemCloudWorkspaceScope(work);
const pendingMessage = '账号有未完成的身份操作，请先在账号操作记录中核验原操作。';

(databaseUrl ? describe : describe.skip)(
  'R0.4 learner account lifecycle against isolated PostgreSQL and directory faults',
  () => {
    let db: PrismaService, app: INestApplication, access: PlatformAccessService;
    let classes: TeachingClassService,
      lifecycle: TeachingLearnerLifecycleService,
      worker: ClassIdentityWorkerService;
    let prefix: string, restoreEnv: () => void;
    const issuer = 'http://r04-isolated.invalid/realms/test';
    const dir = createInMemoryDirectoryMock({ notFoundError: true });
    const { identities, directory } = dir;
    const id = (name: string) => `${prefix}-${name}`;
    const request = (name = 'teacher') => makeTeachingRequest(id, name);
    const read = () =>
      scoped(() =>
        db.platformUser.findUniqueOrThrow({ where: { id: id('learner') }, include: accountAccessInclude }),
      );
    const op = (opId: string) => db.identityAccountOperation.findUniqueOrThrow({ where: { id: opId } });
    const input = async (name: string) => ({
      operationId: id(name),
      expectedVersion: (await read()).identitySyncVersion,
    });
    const action = async (name: string, status: 'active' | 'disabled') =>
      lifecycle.status(request(), id('learner'), { ...(await input(name)), status });
    const ep = (m: 'post' | 'patch', p: string) =>
      http(app.getHttpServer())
        [m](p)
        .set('authorization', 'Bearer admin.fixture.signature')
        .set('x-cloud-workspace-id', id('space-a'));
    const addUnrelated = async (name: string) => {
      const t = await classes.get(request().adminUser, id('class'), id('space-a'));
      const svc = new TeachingLearnerAccountsService(
        db,
        access,
        classes,
        directory as unknown as KeycloakAccountProvisioner,
        lifecycle,
      );
      return svc.create(
        request(),
        id('class'),
        { operationId: id(`unrel-${name}`), username: `unrel-${name}`, expectedVersion: t.lifecycleVersion },
        id('space-a'),
      );
    };

    beforeAll(async () => {
      assertLocalTestDatabaseUrl(databaseUrl!, 'R0.4 learner lifecycle test');
      restoreEnv = applyTeachingAuthEnv({ issuer, encryptionKey: 'de'.repeat(32) });
      db = new PrismaService({ datasources: { db: { url: databaseUrl! } } });
      access = new PlatformAccessService(db);
      classes = new TeachingClassService(db, access);
      lifecycle = new TeachingLearnerLifecycleService(
        db,
        access,
        classes,
        directory as unknown as KeycloakAccountProvisioner,
      );
      worker = new ClassIdentityWorkerService(db, directory as unknown as KeycloakAccountProvisioner);
      await access.ensurePresetRoles();
      ({ app } = await createTeachingKeycloakApp({
        db,
        access,
        issuer: () => issuer,
        id,
        controllers: [TeachingController, AuthorizationController],
        providers: [{ provide: TeachingClassService, useValue: classes }],
        confirmActive: async (sub) => {
          const u = identities.get(sub);
          if (!u?.enabled) throw new UnauthorizedException('disabled');
          return { username: u.username };
        },
      }));
    });

    beforeEach(async () =>
      scoped(async () => {
        prefix = `r04-${randomUUID().slice(0, 12)}`;
        dir.reset();
        await seedTeachingWorkspaces(db, id, ['a', 'b']);
        for (const name of ['admin', 'teacher', 'outsider', 'foreign', 'learner']) {
          const isL = name === 'learner';
          const ws = name === 'admin' ? null : id(name === 'foreign' ? 'space-b' : 'space-a');
          await seedTeachingUser(db, {
            id,
            name,
            issuer,
            workspaceId: ws,
            roleId: isL ? 'role-learner' : name === 'admin' ? 'role-platform-admin' : 'role-teacher',
            scopeType: isL || name === 'admin' ? 'platform' : 'workspace',
            lifecycleType: isL ? 'class_managed' : 'staff',
            membership: Boolean(ws) && !isL,
            identities,
          });
        }
        await db.teachingClass.create({
          data: {
            id: id('class'),
            name: '本班',
            code: id('code'),
            cloudWorkspaceId: id('space-a'),
            createdByUserId: id('teacher'),
            expiresAt: new Date('2099-01-01'),
            teachers: { create: { userId: id('teacher') } },
          },
        });
        await db.teachingClass.create({
          data: {
            id: id('other-class'),
            name: '其他班',
            cloudWorkspaceId: id('space-a'),
            createdByUserId: id('outsider'),
            expiresAt: new Date('2099-01-01'),
            teachers: { create: { userId: id('outsider') } },
          },
        });
        await db.classEnrollment.create({
          data: {
            id: id('enrollment'),
            classId: id('class'),
            userId: id('learner'),
            username: '学员一',
            normalizedUsername: '学员一',
          },
        });
      }),
    );

    afterEach(async () =>
      scoped(() => cleanupR12ImportData(db, prefix, { preserveDeletedUsers: true, includeRanges: true })),
    );
    afterAll(async () => {
      await app?.close();
      await db?.$disconnect();
      restoreEnv?.();
    });

    it('disables/enables owned manual reason, handles preflight 503, harmless/revoked grants, and enrollment-growth retries', async () => {
      const before = await read();
      // Preflight 503 leaves account untouched and succeeds on retry
      directory.learnerIdentity.mockRejectedValueOnce(new ServiceUnavailableException('preflight down'));
      const pPay = { ...(await input('pf')), status: 'disabled' as const };
      const err = await lifecycle.status(request(), id('learner'), pPay).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(HttpException);
      expect((err as HttpException).getStatus()).toBe(503);
      expect(await db.identityAccountOperation.findUnique({ where: { id: pPay.operationId } })).toBeNull();
      expect((await lifecycle.status(request(), id('learner'), pPay)).state).toBe('completed');
      expect(identities.get(before.oidcSubject!)!.enabled).toBe(false);
      expect(directory.logout).toHaveBeenCalledWith(before.oidcSubject);

      await action('en', 'active');
      const after = await read();
      expect(accountAccessIssue(after)).toBeNull();
      expect([after.id, after.oidcIssuer, after.oidcSubject]).toEqual([
        before.id,
        before.oidcIssuer,
        before.oidcSubject,
      ]);

      // Harmless self-read + revoked privileged grant still allow lifecycle ops
      for (const [n, perm] of [
        ['harm', 'account.self.read'],
        ['revw', 'range.instance.create'],
      ]) {
        await db.platformRole.create({
          data: {
            id: id(n),
            key: id(n),
            name: n,
            description: 'fix',
            permissions: { create: { permission: perm } },
          },
        });
        await db.userRoleAssignment.create({
          data: {
            id: id(`g-${n}`),
            userId: id('learner'),
            roleId: id(n),
            scopeType: 'platform',
            scopeId: '',
            status: n === 'harm' ? 'active' : 'revoked',
          },
        });
      }
      // Disable logout failure survives unrelated enrollment growth without 2nd setEnabled
      directory.logout.mockRejectedValueOnce(new ServiceUnavailableException('logout down'));
      await action('dis-grow', 'disabled');
      expect(await op(id('dis-grow'))).toMatchObject({ state: 'pending', stage: 'disable_requested' });
      await addUnrelated('dis');
      directory.setEnabled.mockClear();
      await lifecycle.retry(request(), id('dis-grow'));
      expect((await op(id('dis-grow'))).state).toBe('completed');
      expect(directory.setEnabled).not.toHaveBeenCalled();
    });

    it.each(['external_disabled', 'class_expired:class:enrollment:1'])(
      'does not clear %s on enable or password reset',
      async (reason) => {
        await scoped(() =>
          db.platformUser.update({
            where: { id: id('learner') },
            data: { status: 'disabled', accessBlockReasons: [reason] },
          }),
        );
        identities.get(id('subject-learner'))!.enabled = false;
        await expect(action('en', 'active')).rejects.toThrow();
        await lifecycle
          .password(request(), id('learner'), { ...(await input('pw')), password: 'SyntheticReset!123' })
          .catch(() => undefined);
        expect((await read()).accessBlockReasons).toContain(reason);
        expect(directory.setEnabled.mock.calls.some(([, en]) => en)).toBe(false);
      },
    );

    it('deduplicates password resets, audits reads, handles logout/protected/policy/timeout/expired-admin recovery & global read boundaries', async () => {
      const p1 = { ...(await input('rst')), password: 'SyntheticReset!123' };
      await Promise.all([
        lifecycle.password(request(), id('learner'), p1),
        lifecycle.password(request(), id('learner'), p1),
      ]);
      expect(directory.resetPassword).toHaveBeenCalledTimes(1);
      const [r1, r2] = await Promise.all([
        lifecycle.credential(request(), p1.operationId),
        lifecycle.credential(request(), p1.operationId),
      ]);
      expect(r1).toEqual(r2);
      expect(
        await db.platformAuditEvent.findMany({
          where: { targetId: id('learner'), action: 'teaching_learner_password_read' },
        }),
      ).toHaveLength(2);
      await expect(
        lifecycle.password(request(), id('learner'), { ...p1, password: 'Diff!123' }),
      ).rejects.toThrow();

      // Admin & co-teacher read allowed; global mutation rejected; outsider/foreign 404
      const globalAcc = new PlatformAccountsService(
        db,
        access,
        directory as unknown as KeycloakAccountProvisioner,
      );
      expect((await globalAcc.credential(request('admin'), p1.operationId)).password).toBe(p1.password);
      await expect(globalAcc.retry(request('admin'), p1.operationId)).rejects.toThrow(
        '从班级中的原始操作继续',
      );
      await expect(
        lifecycle.credential(request('outsider'), p1.operationId, id('space-a')),
      ).rejects.toBeInstanceOf(NotFoundException);
      await db.classTeacher.create({ data: { classId: id('class'), userId: id('outsider') } });
      expect((await lifecycle.credential(request('outsider'), p1.operationId, id('space-a'))).password).toBe(
        p1.password,
      );
      await db.classTeacher.delete({
        where: { classId_userId: { classId: id('class'), userId: id('outsider') } },
      });

      // Logout interruption survives enrollment growth & protected identity keeps pending
      directory.logout.mockRejectedValueOnce(new ServiceUnavailableException('logout down'));
      const p2 = { ...(await input('rst-grow')), password: 'GrowReset!123' };
      await lifecycle.password(request(), id('learner'), p2);
      expect((await op(p2.operationId)).stage).toBe('password_updated');
      await addUnrelated('pw');
      identities.get(id('subject-learner'))!.protectedIdentity = true;
      await lifecycle.retry(request(), p2.operationId);
      expect((await op(p2.operationId)).state).toBe('pending');
      identities.get(id('subject-learner'))!.protectedIdentity = false;
      await lifecycle.retry(request(), p2.operationId);
      expect((await op(p2.operationId)).state).toBe('completed');
      await expect(globalAcc.credential(request('admin'), p1.operationId)).rejects.toMatchObject({
        response: { code: 'PASSWORD_RECORD_UNAVAILABLE' },
      });

      // Policy rejection terminates cleanly & accepts corrected new op
      directory.resetPassword.mockRejectedValueOnce(new IdentityDirectoryValidation('policy'));
      const pBad = { ...(await input('pw-bad')), password: 'weak' };
      await lifecycle.password(request(), id('learner'), pBad);
      expect(await op(pBad.operationId)).toMatchObject({
        state: 'failed',
        stage: 'password_policy_rejected',
      });
      const pFix = { ...(await input('pw-fix')), password: 'Corrected!123' };
      await lifecycle.password(request(), id('learner'), pFix);
      expect((await op(pFix.operationId)).state).toBe('completed');

      // Unknown timeout reset + global disable 409 + shared role fencing + expired material admin recovery
      const roleId = id('sh-role');
      await db.platformRole.create({
        data: {
          id: roleId,
          key: roleId,
          name: '自读',
          description: '',
          permissions: { create: { permission: 'account.self.read' } },
        },
      });
      await db.userRoleAssignment.create({
        data: { id: id('sh-g'), userId: id('learner'), roleId, scopeType: 'platform', scopeId: '' },
      });
      directory.resetPassword.mockRejectedValueOnce(new IdentityDirectoryTimeout());
      const pUnk = { ...(await input('pw-unk')), password: 'Frozen!123' };
      await lifecycle.password(request(), id('learner'), pUnk);
      expect((await op(pUnk.operationId)).state).toBe('identity_unconfirmed');
      await expect(
        globalAcc.setStatus(request('admin'), id('learner'), {
          operationId: id('gd-blk'),
          status: 'disabled',
        }),
      ).rejects.toMatchObject({ status: 409 });
      const rBefore = await db.platformRole.findUniqueOrThrow({ where: { id: roleId } });
      await ep('post', '/admin/authorization/assignments')
        .send({
          userId: id('outsider'),
          roleKey: roleId,
          scopeType: 'platform',
          scopeId: '',
          expectedRevision: rBefore.revision,
        })
        .expect(201);
      const rAfter = await db.platformRole.findUniqueOrThrow({ where: { id: roleId } });
      expect(
        (
          await ep('patch', `/admin/authorization/roles/${roleId}`)
            .send({
              name: rAfter.name,
              description: rAfter.description,
              permissions: ['account.self.read', 'iam.user.read'],
              expectedRevision: rAfter.revision,
            })
            .expect(409)
        ).body.message,
      ).toBe(pendingMessage);

      // Expire credential material & revoke teacher -> admin regenerates credential cleanly
      await db.identityAccountOperation.update({
        where: { id: pUnk.operationId },
        data: { encryptedCredential: null, credentialExpiresAt: new Date(1) },
      });
      await db.userRoleAssignment.update({ where: { id: id('grant-teacher') }, data: { status: 'revoked' } });
      const curUnk = await lifecycle.operation(request('admin'), pUnk.operationId, id('space-a'));
      expect(curUnk.credentialRecoveryRequired).toBe(true);
      await expect(
        lifecycle.reconcile(
          request('admin'),
          pUnk.operationId,
          { expectedUpdatedAt: curUnk.updatedAt.toISOString() },
          id('space-a'),
        ),
      ).rejects.toThrow();
      await lifecycle.reconcile(
        request('admin'),
        pUnk.operationId,
        {
          expectedUpdatedAt: curUnk.updatedAt.toISOString(),
          resetExpiredCredential: true,
          password: 'Recovered!123',
        },
        id('space-a'),
      );
      expect((await op(pUnk.operationId)).state).toBe('completed');
      expect((await lifecycle.credential(request('admin'), pUnk.operationId, id('space-a'))).password).toBe(
        'Recovered!123',
      );
      await expect(lifecycle.credential(request(), pUnk.operationId)).rejects.toThrow();
    });

    it('rejects unauthorized/privileged deletes, fences transfer/grants during uncertain delete, recovers PG commit failure & enforces permanent tombstone', async () => {
      const dPay = await input('den');
      await expect(lifecycle.deleteAccount(request(), id('learner'), dPay, id('space-b'))).rejects.toThrow();
      await expect(lifecycle.deleteAccount(request('outsider'), id('learner'), dPay)).rejects.toThrow();
      await expect(
        lifecycle.deleteAccount(request(), id('learner'), { ...dPay, expectedVersion: -1 }),
      ).rejects.toThrow();
      identities.get(id('subject-learner'))!.protectedIdentity = true;
      await expect(lifecycle.deleteAccount(request(), id('learner'), await input('prot'))).rejects.toThrow();
      identities.get(id('subject-learner'))!.protectedIdentity = false;
      await db.platformRole.create({
        data: {
          id: id('priv-r'),
          key: id('priv-r'),
          name: '高权',
          description: '',
          permissions: { create: { permission: 'range.instance.create' } },
        },
      });
      await db.userRoleAssignment.create({
        data: {
          id: id('priv-g'),
          userId: id('learner'),
          roleId: id('priv-r'),
          scopeType: 'workspace',
          scopeId: id('space-a'),
        },
      });
      await expect(lifecycle.deleteAccount(request(), id('learner'), await input('priv'))).rejects.toThrow();
      await db.userRoleAssignment.delete({ where: { id: id('priv-g') } });

      // Seed range/job/ledger ownership to verify preservation after deletion
      const before = await read();
      await scoped(async () => {
        await db.rangeInstance.create({
          data: {
            id: id('inst'),
            name: '保留',
            cloudWorkspaceId: id('space-a'),
            ownerUserId: before.id,
            createdBy: before.id,
            status: 'running',
            resourceSummary: { instanceId: 'cloud-orig' },
          },
        });
        await db.provisionJob.create({
          data: {
            id: id('job'),
            rangeInstanceId: id('inst'),
            cloudWorkspaceId: id('space-a'),
            jobType: 'destroy',
            triggeredBy: before.id,
            topologySnapshot: { ownerUserId: before.id },
          },
        });
        await db.billingLedgerResource.create({
          data: {
            id: id('led'),
            cloudWorkspaceId: id('space-a'),
            regionId: 'cn-test',
            cloudResourceId: 'cloud-orig',
            cloudResourceType: 'ecs',
            billingScope: 'user',
            ownerUserId: before.id,
            rangeInstanceId: id('inst'),
            sourceProvisionJobId: id('job'),
            billingStartAt: new Date(),
          },
        });
      });

      // Uncertain delete timeout -> HTTP 409 on transfer & role grant -> teacher revoked blocks recovery -> reconcile on 404
      directory.deleteUser.mockRejectedValueOnce(new IdentityDirectoryTimeout());
      const uDel = await input('del-unk');
      expect((await lifecycle.deleteAccount(request(), before.id, uDel)).state).toBe('identity_unconfirmed');
      const src = await db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } });
      const dst = await db.teachingClass.findUniqueOrThrow({ where: { id: id('other-class') } });
      expect(
        (
          await ep('post', `/admin/teaching/classes/${src.id}/learners/${before.id}/transfer`)
            .send({
              targetClassId: dst.id,
              expectedVersion: src.lifecycleVersion,
              targetExpectedVersion: dst.lifecycleVersion,
            })
            .expect(409)
        ).body.message,
      ).toBe(pendingMessage);
      const authorRole = await db.platformRole.findUniqueOrThrow({ where: { id: 'role-range-author' } });
      expect(
        (
          await ep('post', '/admin/authorization/assignments')
            .send({
              userId: before.id,
              roleKey: authorRole.key,
              scopeType: 'workspace',
              scopeId: id('space-a'),
              expectedRevision: authorRole.revision,
            })
            .expect(409)
        ).body.message,
      ).toBe(pendingMessage);
      await expect(
        scoped(() =>
          db.classEnrollment.update({ where: { id: id('enrollment') }, data: { removedAt: new Date() } }),
        ),
      ).rejects.toThrow();

      await db.userRoleAssignment.update({ where: { id: id('grant-teacher') }, data: { status: 'revoked' } });
      await expect(
        lifecycle.reconcile(request(), uDel.operationId, {
          expectedUpdatedAt: (await op(uDel.operationId)).updatedAt.toISOString(),
        }),
      ).rejects.toThrow();
      await db.userRoleAssignment.update({ where: { id: id('grant-teacher') }, data: { status: 'active' } });

      directory.getUser.mockRejectedValueOnce(new ServiceUnavailableException('auth fault'));
      await lifecycle
        .reconcile(request(), uDel.operationId, {
          expectedUpdatedAt: (await op(uDel.operationId)).updatedAt.toISOString(),
        })
        .catch(() => undefined);
      expect((await read()).accountDeletedAt).toBeNull();
      identities.delete(id('subject-learner'));
      await withDeferredRejectTrigger(
        db,
        {
          name: id('del-cf'),
          table: 'PlatformUser',
          event: 'UPDATE',
          conditionSql: `NEW.id = '${id('learner')}' AND NEW."accountDeletedAt" IS NOT NULL`,
          errorMessage: 'isolated deletion commit failure',
        },
        async () => {
          await lifecycle
            .reconcile(request(), uDel.operationId, {
              expectedUpdatedAt: (await op(uDel.operationId)).updatedAt.toISOString(),
            })
            .catch(() => undefined);
        },
      );
      const curDel = await op(uDel.operationId);
      if (curDel.state === 'pending') await lifecycle.retry(request(), uDel.operationId);
      else if (curDel.state !== 'completed')
        await lifecycle.reconcile(request(), uDel.operationId, {
          expectedUpdatedAt: curDel.updatedAt.toISOString(),
        });

      const after = await read();
      expect(after.accountDeletedAt).not.toBeNull();
      expect(directory.deleteUser).toHaveBeenCalledTimes(1);
      expect((await db.rangeInstance.findUniqueOrThrow({ where: { id: id('inst') } })).ownerUserId).toBe(
        before.id,
      );
      expect(
        (await db.billingLedgerResource.findUniqueOrThrow({ where: { id: id('led') } })).ownerUserId,
      ).toBe(before.id);
      await expect(
        scoped(() =>
          db.platformUser.update({
            where: { id: before.id },
            data: { accountDeletedAt: null, status: 'active', accessBlockReasons: [] },
          }),
        ),
      ).rejects.toThrow();
      const admAcc = new PlatformAccountsService(
        db,
        access,
        directory as unknown as KeycloakAccountProvisioner,
      );
      await expect(
        admAcc.setStatus(request('admin'), before.id, { operationId: id('ar'), status: 'active' }),
      ).rejects.toThrow();
      await expect(
        admAcc.adopt(request('admin'), {
          operationId: id('ad'),
          subject: before.oidcSubject!,
          roles: [{ roleKey: 'learner', scopeType: 'platform', scopeId: '' }],
        }),
      ).rejects.toThrow();
      await db.classIdentityOperation.create({
        data: {
          id: id('stale-r'),
          userId: before.id,
          classId: id('class'),
          enrollmentId: id('enrollment'),
          accountVersion: before.identitySyncVersion,
          action: 'restore',
          reason: 'class_expired:class:enrollment:1',
          issuer,
          subject: before.oidcSubject!,
          state: 'identity_unconfirmed',
          stage: 'enable_requested',
        },
      });
      await worker.runOnce();
      expect(
        (await db.classIdentityOperation.findUniqueOrThrow({ where: { id: id('stale-r') } })).state,
      ).toBe('superseded');
      const rebuilt = await new TeachingLearnerAccountsService(
        db,
        access,
        classes,
        directory as unknown as KeycloakAccountProvisioner,
        lifecycle,
      ).create(request(), id('class'), {
        operationId: id('rebuilt'),
        username: '学员一',
        expectedVersion: (await db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } }))
          .lifecycleVersion,
      });
      expect(rebuilt.userId).not.toBe(before.id);
    });

    it.each(['ok', 'setEnabled', 'logout', 'expired-end'] as const)(
      'compensates unconfirmed remote enable (%s)',
      async (mode) => {
        await action('pre-dis', 'disabled');
        directory.setEnabled.mockClear();
        directory.logout.mockClear();
        let failed = false;
        directory.getUser.mockImplementation(async (sub) => {
          const u = identities.get(sub);
          if (!u) throw new NotFoundException('原身份不存在');
          if (sub === id('subject-learner') && u.enabled && !failed) {
            failed = true;
            throw new ServiceUnavailableException('confirm down');
          }
          return { ...u };
        });
        if (mode === 'setEnabled' || mode === 'expired-end') {
          directory.setEnabled.mockImplementationOnce(async (s, e) => {
            identities.get(s)!.enabled = e;
          });
          directory.setEnabled.mockRejectedValueOnce(new IdentityDirectoryTimeout());
        } else if (mode === 'logout') {
          directory.logout.mockRejectedValueOnce(new IdentityDirectoryTimeout());
        }
        const pay = { ...(await input('unc-en')), status: 'active' as const };
        await lifecycle.status(request(), id('learner'), pay);
        expect(failed).toBe(true);
        expect((await op(pay.operationId)).state).toBe('pending');
        expect((await read()).status).toBe('disabled');
        if (mode === 'ok')
          expect(await op(pay.operationId)).toMatchObject({ stage: 'enable_safety_disabled' });
        if (mode === 'expired-end') {
          await scoped(() =>
            db.teachingClass.update({ where: { id: id('class') }, data: { expiresAt: new Date(1) } }),
          );
          await lifecycle.retry(request(), pay.operationId);
          expect(await op(pay.operationId)).toMatchObject({
            state: 'failed',
            stage: 'enable_ended_disabled',
          });
          expect(identities.get(id('subject-learner'))!.enabled).toBe(false);
          expect((await lifecycle.actions(request(), id('learner'))).allowedActions.delete).toBe(true);
          await lifecycle.deleteAccount(request(), id('learner'), await input('del-after'));
          expect((await read()).accountDeletedAt).not.toBeNull();
        }
      },
    );

    it('D2-P1-3 / P1-1 / P1-2: blocks cross-class deletion and double-disable deadlock while allowing authorized multi-class deletion', async () => {
      await scoped(() =>
        db.classEnrollment.create({
          data: {
            id: id('enr-other'),
            classId: id('other-class'),
            userId: id('learner'),
            username: '学员一-二班',
            normalizedUsername: '学员一-二班',
          },
        }),
      );
      expect((await lifecycle.actions(request('outsider'), id('learner'))).allowedActions).toMatchObject({
        disable: true,
        resetPassword: true,
        delete: false,
      });
      await expect(
        lifecycle.deleteAccount(request('outsider'), id('learner'), await input('single-del-blk')),
      ).rejects.toMatchObject({ status: 403 });
      expect((await read()).accountDeletedAt).toBeNull();

      const dis = await lifecycle.status(request('outsider'), id('learner'), {
        ...(await input('multi-dis')),
        status: 'disabled',
      });
      expect(dis).toMatchObject({ state: 'completed', classId: id('other-class') });
      expect((await lifecycle.actions(request('teacher'), id('learner'))).allowedActions).toMatchObject({
        disable: false,
        enable: false,
        delete: false,
      });
      await expect(
        lifecycle.status(request('teacher'), id('learner'), {
          ...(await input('dbl-dis-blk')),
          status: 'disabled',
        }),
      ).rejects.toMatchObject({ status: 409 });

      expect((await lifecycle.actions(request('outsider'), id('learner'))).allowedActions).toMatchObject({
        disable: false,
        enable: true,
        delete: false,
      });
      expect(
        (
          await lifecycle.status(request('outsider'), id('learner'), {
            ...(await input('multi-en')),
            status: 'active',
          })
        ).state,
      ).toBe('completed');

      expect(
        (await lifecycle.actions(request('admin'), id('learner'), id('space-a'))).allowedActions.delete,
      ).toBe(true);
      const [ca0, cb0] = await scoped(() =>
        Promise.all([
          db.teachingClass.findUniqueOrThrow({
            where: { id: id('class') },
            select: { lifecycleVersion: true },
          }),
          db.teachingClass.findUniqueOrThrow({
            where: { id: id('other-class') },
            select: { lifecycleVersion: true },
          }),
        ]),
      );
      expect(
        (
          await lifecycle.deleteAccount(
            request('admin'),
            id('learner'),
            await input('multi-del'),
            id('space-a'),
          )
        ).state,
      ).toBe('completed');
      const [rem, all, ca1, cb1] = await scoped(() =>
        Promise.all([
          db.classEnrollment.count({ where: { userId: id('learner'), removedAt: null } }),
          db.classEnrollment.findMany({ where: { userId: id('learner') }, select: { removedAt: true } }),
          db.teachingClass.findUniqueOrThrow({
            where: { id: id('class') },
            select: { lifecycleVersion: true },
          }),
          db.teachingClass.findUniqueOrThrow({
            where: { id: id('other-class') },
            select: { lifecycleVersion: true },
          }),
        ]),
      );
      expect(rem).toBe(0);
      expect(all.every((r) => r.removedAt !== null)).toBe(true);
      expect([ca1.lifecycleVersion, cb1.lifecycleVersion]).toEqual([
        ca0.lifecycleVersion + 1,
        cb0.lifecycleVersion + 1,
      ]);
    });
  },
);
