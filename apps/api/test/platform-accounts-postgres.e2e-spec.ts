import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import http from 'supertest';

import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { OidcJwtVerifier } from '../src/admin/oidc-jwt-verifier';
import { OidcPrincipalResolver } from '../src/admin/oidc-principal-resolver';
import { runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { AuthorizationController } from '../src/authorization/authorization.controller';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { PrismaService } from '../src/database/prisma.service';
import { encryptIdentityCredential } from '../src/identity/identity-credential';
import {
  IdentityDirectoryTimeout,
  KeycloakAccountProvisioner,
} from '../src/identity/keycloak-account-provisioner';
import {
  PlatformAccountsController,
  TeachingTeachersController,
} from '../src/identity/platform-accounts.controller';
import { PlatformAccountsService } from '../src/identity/platform-accounts.service';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingController } from '../src/teaching/teaching.controller';
import { createInMemoryDirectoryMock } from './support/fake-keycloak-http-server';
import {
  applyTeachingAuthEnv,
  assertLocalTestDatabaseUrl,
  cleanupR12ImportData,
  makeTeachingRequest,
  seedTeachingUser,
} from './support/postgres-teaching-harness';

jest.setTimeout(30_000);
const databaseUrl = process.env.M02_IDENTITY_TEST_DATABASE_URL;
const scoped = <T>(work: () => Promise<T>) => runInSystemCloudWorkspaceScope(work);

(databaseUrl ? describe : describe.skip)(
  'M02 actual PostgreSQL account intents, HTTP authorization and directory recovery',
  () => {
    let db: PrismaService,
      access: PlatformAccessService,
      accounts: PlatformAccountsService,
      authorization: AuthorizationController;
    let prefix: string, restoreEnv: () => void;
    const issuer = 'http://m02-isolated.invalid/realms/test';
    const dir = createInMemoryDirectoryMock({ protectedSuffix: 'protected' });
    const { identities: directoryUsers, directory } = dir;
    const id = (v: string) => `${prefix}-${v}`;
    const req = (name = 'admin-a') => makeTeachingRequest(id, name);
    const role = () => [{ roleKey: 'teacher', scopeType: 'workspace' as const, scopeId: id('space') }];
    const input = (extra: Record<string, unknown> = {}) => ({
      operationId: id('create'),
      username: id('new-teacher'),
      displayName: '新老师',
      cloudWorkspaceId: id('space'),
      roles: role(),
      ...extra,
    });

    beforeAll(async () => {
      assertLocalTestDatabaseUrl(databaseUrl!, 'M02 platform accounts test');
      restoreEnv = applyTeachingAuthEnv({ issuer, encryptionKey: 'ab'.repeat(32) });
      db = new PrismaService({ datasources: { db: { url: databaseUrl! } } });
      access = new PlatformAccessService(db);
      accounts = new PlatformAccountsService(db, access, directory as unknown as KeycloakAccountProvisioner);
      authorization = new AuthorizationController(access, db);
      await access.ensurePresetRoles();
    });

    beforeEach(async () => {
      prefix = `m02-${randomUUID().slice(0, 16)}`;
      dir.reset();
      directory.createUser.mockImplementation(async (inp: { username: string; displayName: string }) => {
        const sub = `subject-${inp.username}`;
        directoryUsers.set(sub, {
          id: sub,
          username: inp.username,
          displayName: inp.displayName,
          enabled: true,
          protectedIdentity: false,
        });
        return { id: sub };
      });
      await scoped(async () => {
        await db.cloudWorkspace.create({
          data: {
            id: id('space'),
            displayName: '固定空间',
            provider: 'alibaba_cloud',
            accountUid: id('account'),
          },
        });
        for (const name of ['admin-a', 'admin-b', 'teacher']) {
          await seedTeachingUser(db, {
            id,
            name,
            issuer,
            displayName: name,
            workspaceId: name === 'teacher' ? id('space') : null,
            roleId: name === 'teacher' ? 'role-teacher' : 'role-platform-admin',
            scopeType: name === 'teacher' ? 'workspace' : 'platform',
            membership: name === 'teacher',
            identities: directoryUsers,
          });
        }
      });
    });

    afterEach(async () => scoped(() => cleanupR12ImportData(db, prefix)));
    afterAll(async () => {
      await db?.$disconnect();
      restoreEnv?.();
    });

    it('scopes workspace pagination, learner availability, global admin grants & teaching_admin boundaries', async () => {
      const cur = id('space'),
        other = id('other-space'),
        oClass = id('other-class');
      await scoped(async () => {
        await db.cloudWorkspace.create({
          data: {
            id: other,
            displayName: '另一空间',
            provider: 'alibaba_cloud',
            accountUid: id('other-account'),
          },
        });
        await db.platformUser.update({
          where: { id: id('admin-a') },
          data: { selectedCloudWorkspaceId: cur },
        });
        await db.platformUser.update({ where: { id: id('admin-b') }, data: { cloudWorkspaceId: other } });
        await db.teachingClass.create({
          data: {
            id: oClass,
            name: '另一班',
            cloudWorkspaceId: other,
            createdByUserId: id('admin-a'),
            expiresAt: new Date(Date.now() + 86_400_000),
          },
        });
        for (const [n, ws, lt] of [
          ['other-staff', other, 'staff'],
          ['review', null, 'legacy_review'],
          ['valid-l', cur, 'class_managed'],
          ['exp-l', cur, 'class_managed'],
          ['other-l', other, 'class_managed'],
        ] as const) {
          await db.platformUser.create({
            data: {
              id: id(n),
              username: id(n),
              loginUsername: id(n),
              passwordHash: '',
              oidcIssuer: issuer,
              oidcSubject: id(`subject-${n}`),
              lifecycleType: lt,
              cloudWorkspaceId: ws,
            },
          });
          if (lt === 'class_managed') {
            const cid = id(`class-${n}`);
            await db.teachingClass.create({
              data: {
                id: cid,
                name: n,
                cloudWorkspaceId: ws,
                createdByUserId: id('admin-a'),
                expiresAt: new Date(Date.now() + (n === 'exp-l' ? -86_400_000 : 86_400_000)),
              },
            });
            await db.classEnrollment.create({
              data: { classId: cid, userId: id(n), username: n, normalizedUsername: n },
            });
          }
        }
      });
      const rep = { search: prefix, workspaceId: cur };
      expect(
        (await accounts.list(req(), { ...rep, view: 'platform' })).items.map((r) => r.id).sort(),
      ).toEqual([id('admin-a'), id('admin-b'), id('review'), id('teacher')].sort());
      expect(
        (await accounts.list(req(), { ...rep, view: 'learners', status: 'active' })).items,
      ).toMatchObject([{ id: id('valid-l'), accessIssue: null }]);
      expect(
        (await accounts.list(req(), { ...rep, view: 'learners', status: 'disabled' })).items,
      ).toMatchObject([{ id: id('exp-l'), accessIssue: 'class_expired' }]);
      await expect(
        accounts.list(req(), { ...rep, workspaceId: other, view: 'platform' }),
      ).rejects.toMatchObject({ status: 409 });
      const hdrReq = { ...req(), headers: { 'x-cloud-workspace-id': cur } };
      await expect(accounts.create(hdrReq, input({ cloudWorkspaceId: other }))).rejects.toThrow(
        '账号必须归属当前工作空间',
      );
      const created = await accounts.create(hdrReq, input());

      // Global admin grants in other workspace hidden & rejected when selected workspace changes
      const rRead = await authorization.createRole(req(), {
        name: id('t-reader'),
        permissions: ['teaching.class.read'],
      });
      await scoped(() =>
        db.platformUser.update({ where: { id: id('admin-a') }, data: { selectedCloudWorkspaceId: other } }),
      );
      await expect(accounts.detail(req(), created.userId)).rejects.toMatchObject({ status: 404 });
      await expect(accounts.detail(hdrReq, created.userId)).rejects.toMatchObject({ status: 409 });
      const wGrant = await authorization.assign(req(), {
        userId: id('admin-b'),
        roleKey: rRead.key,
        scopeType: 'workspace',
        scopeId: other,
      });
      await scoped(() =>
        db.platformUser.update({ where: { id: id('admin-a') }, data: { selectedCloudWorkspaceId: cur } }),
      );
      expect((await accounts.detail(hdrReq, id('admin-b'))).assignments.map((a) => a.id)).toEqual([
        id('grant-admin-b'),
      ]);
      await expect(authorization.revoke(hdrReq, wGrant.id)).rejects.toMatchObject({ status: 404 });
      const pGrant = await authorization.assign(hdrReq, {
        userId: id('admin-b'),
        roleKey: rRead.key,
        scopeType: 'platform',
        scopeId: '',
      });
      await expect(authorization.revoke(hdrReq, pGrant.id)).resolves.toEqual({
        id: pGrant.id,
        revoked: true,
      });

      // Teaching administrator scoped management & mid-flight revocation
      const tm = await accounts.create(
        req(),
        input({
          operationId: id('tm-c'),
          username: id('tm'),
          roles: [{ roleKey: 'teaching_admin', scopeType: 'workspace', scopeId: cur }],
        }),
      );
      const mgr = {
        ...req('tm'),
        headers: { 'x-cloud-workspace-id': cur },
        adminUser: { ...req('tm').adminUser, id: tm.userId, role: 'user' as const, isPlatformManager: false },
      };
      const wsId = await accounts.teacherWorkspace(mgr);
      await expect(accounts.list(mgr)).rejects.toMatchObject({ status: 403 });
      await expect(
        accounts.password(mgr, id('admin-a'), { operationId: id('priv-r') }, wsId),
      ).rejects.toMatchObject({ status: 404 });
      const rec = await accounts.create(
        mgr,
        input({
          operationId: id('sc-c'),
          username: id('sc-t'),
          roles: [{ roleKey: 'platform_admin', scopeType: 'platform', scopeId: '' }],
        }),
        wsId,
      );
      expect(
        await db.userRoleAssignment.findMany({ where: { userId: rec.userId }, select: { roleId: true } }),
      ).toEqual([{ roleId: 'role-teacher' }]);
      const clsSvc = new TeachingClassService(db, access);
      const cls = await clsSvc.create(
        { ...req('teacher').adminUser },
        '新班',
        wsId,
        new Date(Date.now() + 86_400_000).toISOString(),
      );
      expect((await clsSvc.page(mgr.adminUser, wsId, {})).items.map((r) => r.id)).toContain(cls.id);
      await expect(
        accounts.setStatus(mgr, id('teacher'), { operationId: id('last-t'), status: 'disabled' }, wsId),
      ).rejects.toThrow('请先交接班级');
      await db.userRoleAssignment.create({
        data: {
          id: id('comp'),
          userId: rec.userId,
          roleId: 'role-range-author',
          scopeType: 'workspace',
          scopeId: wsId,
        },
      });
      await expect(
        accounts.password(mgr, rec.userId, { operationId: id('comp-r') }, wsId),
      ).rejects.toMatchObject({ status: 404 });
      const origId = directory.learnerIdentity.getMockImplementation()!;
      directory.learnerIdentity.mockImplementationOnce(origId).mockImplementationOnce(async (s) => {
        await db.userRoleAssignment.updateMany({
          where: { userId: mgr.adminUser.id, roleId: 'role-teaching-admin' },
          data: { status: 'revoked' },
        });
        return origId(s);
      });
      await expect(
        accounts.update(
          mgr,
          id('teacher'),
          { operationId: id('rev-mid'), expectedVersion: 1, displayName: '不写' },
          wsId,
        ),
      ).rejects.toMatchObject({ status: 403 });
      expect(directory.updateProfile).not.toHaveBeenCalled();
    });

    it('handles create idempotency, 409/timeout reconcile, post-create permission loss, role snapshot change & deleted role fencing', async () => {
      const p1 = input({ password: 'OnlyTheDirectorySetsPolicy!' });
      const [r1, r2] = await Promise.all([accounts.create(req(), p1), accounts.create(req(), p1)]);
      expect(directory.createUser).toHaveBeenCalledTimes(1);
      expect(JSON.stringify([r1, r2, await accounts.detail(req(), r1.userId)])).not.toMatch(
        /OnlyTheDirectory|encryptedCredential|passwordHash/,
      );
      const [s1, s2] = await Promise.all([
        accounts.credential(req(), p1.operationId),
        accounts.credential(req(), p1.operationId),
      ]);
      expect(s1).toEqual(s2);
      await expect(accounts.create(req(), { ...p1, displayName: '变更' })).rejects.toThrow('不同请求');

      // 409 conflict & timeout reconciliation with version/concurrency checks
      directory.createUser.mockRejectedValueOnce(new ConflictException('collision'));
      expect(
        (await accounts.create(req(), input({ operationId: id('c409'), username: id('u409') }))).errorCode,
      ).toBe('identity_conflict');
      directory.createUser.mockRejectedValueOnce(new IdentityDirectoryTimeout());
      const uIn = input({ operationId: id('unk'), username: id('u-unk') });
      const unk = await accounts.create(req(), uIn);
      expect(unk).toMatchObject({
        status: 'pending_verification',
        allowedActions: ['reconcile'],
        retryable: false,
      });
      await expect(accounts.retry(req(), unk.id)).rejects.toThrow('核验并继续');
      const sub = id('verified-sub');
      directoryUsers.set(sub, { id: sub, username: uIn.username, displayName: '核验', enabled: true });
      await db.identityAccountOperation.update({
        where: { id: unk.id },
        data: { updatedAt: new Date(unk.updatedAt.getTime() + 1000) },
      });
      await expect(
        accounts.reconcile(req(), unk.id, { subject: sub, expectedUpdatedAt: unk.updatedAt.toISOString() }),
      ).rejects.toThrow('当前版本');
      const curUnk = await accounts.operation(req(), unk.id);
      const recs = await Promise.allSettled(
        [1, 2].map(() =>
          accounts.reconcile(req(), curUnk.id, {
            subject: sub,
            expectedUpdatedAt: curUnk.updatedAt.toISOString(),
          }),
        ),
      );
      expect(recs.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      await db.identityAccountOperation.update({
        where: { id: curUnk.id },
        data: { state: 'running', leaseExpiresAt: new Date(Date.now() + 60_000) },
      });
      expect((await accounts.operation(req(), curUnk.id)).allowedActions).toEqual([]);
      await db.identityAccountOperation.update({
        where: { id: curUnk.id },
        data: { leaseExpiresAt: new Date(0) },
      });
      expect((await accounts.operation(req(), curUnk.id)).allowedActions).toEqual(['retry']);

      // Role revision change & deleted role not resurrected by inflight create
      const dRole = await authorization.createRole(req(), {
        name: id('del-r'),
        permissions: ['teaching.class.read'],
      });
      let started!: () => void, resume!: () => void;
      const pStart = new Promise<void>((r) => {
          started = r;
        }),
        pWait = new Promise<void>((r) => {
          resume = r;
        });
      const baseCreate = directory.createUser.getMockImplementation()!;
      directory.createUser.mockImplementationOnce(async (f) => {
        const res = await baseCreate(f);
        started();
        await pWait;
        return res;
      });
      const delPay = input({
        operationId: id('del-c'),
        username: id('del-u'),
        roles: [{ roleKey: dRole.key, scopeType: 'workspace', scopeId: id('space'), expectedRevision: 1 }],
      });
      const inflight = accounts.create(req(), delPay);
      await pStart;
      try {
        await expect(authorization.deleteRole(req(), dRole.id, '1')).rejects.toThrow('账号开通或纳管');
        await authorization.updateRole(req(), dRole.id, {
          name: id('del-r'),
          description: 'v2',
          permissions: ['teaching.class.read'],
          expectedRevision: 1,
        });
      } finally {
        resume();
      }
      expect(await inflight).toMatchObject({ status: 'pending', errorCode: 'role_changed' });
      await expect(authorization.deleteRole(req(), dRole.id, '2')).resolves.toMatchObject({ deleted: true });
      expect(await accounts.create(req(), delPay)).toMatchObject({
        status: 'pending',
        errorCode: 'role_changed',
      });
      expect(await db.platformRole.findUnique({ where: { id: dRole.id } })).toBeNull();

      // Post-create admin permission loss resumes without recreate & forbids password read by another admin
      const cBefore = directory.createUser.mock.calls.length;
      directory.createUser.mockImplementationOnce(async (v) => {
        const s = `subject-${v.username}`;
        directoryUsers.set(s, { id: s, username: v.username, displayName: v.displayName, enabled: true });
        await db.userRoleAssignment.update({
          where: { id: id('grant-admin-a') },
          data: { status: 'revoked' },
        });
        return { id: s };
      });
      await expect(
        accounts.create(req(), input({ operationId: id('perm-loss'), username: id('u-loss') })),
      ).rejects.toThrow('仅有效');
      expect((await accounts.retry(req('admin-b'), id('perm-loss'))).status).toBe('completed');
      expect(directory.createUser.mock.calls.length).toBe(cBefore + 1);
      await expect(accounts.credential(req('admin-b'), id('perm-loss'))).rejects.toMatchObject({
        status: 403,
        response: { code: 'PASSWORD_READ_FORBIDDEN' },
      });
    });

    it('handles status/password recovery, last-admin/last-teacher guards, legacy ciphertext migration & external disable', async () => {
      // Emergency last teacher disable + retry
      await db.teachingClass.create({
        data: {
          id: id('cls'),
          name: '待接管班',
          expiresAt: new Date('2099-01-01'),
          cloudWorkspaceId: id('space'),
          createdByUserId: id('teacher'),
          teachers: { create: { userId: id('teacher') } },
        },
      });
      directory.logout.mockRejectedValueOnce(new Error('offline'));
      const dis = await accounts.setStatus(req(), id('teacher'), {
        operationId: id('dis'),
        status: 'disabled',
      });
      expect(dis).toMatchObject({
        status: 'pending',
        affectedClasses: [{ id: id('cls'), name: '待接管班' }],
      });
      expect((await accounts.retry(req(), dis.id)).status).toBe('completed');

      // Late enable compensated by newer disable
      let s1!: () => void, r1!: () => void;
      const p1 = new Promise<void>((r) => {
          s1 = r;
        }),
        w1 = new Promise<void>((r) => {
          r1 = r;
        });
      directory.setEnabled.mockImplementationOnce(async (sub, en) => {
        expect(en).toBe(true);
        s1();
        await w1;
        directoryUsers.get(sub)!.enabled = en;
      });
      const enabling = accounts.setStatus(req(), id('teacher'), { operationId: id('en1'), status: 'active' });
      await p1;
      expect(
        (
          await accounts.setStatus(req('admin-b'), id('teacher'), {
            operationId: id('dis2'),
            status: 'disabled',
          })
        ).status,
      ).toBe('queued');
      r1();
      await enabling;
      expect((await accounts.operation(req(), id('en1'))).status).toBe('superseded');
      expect((await accounts.operation(req(), id('dis2'))).status).toBe('completed');

      // External disable explicit confirm + unrelated block preserved
      await accounts.setStatus(req(), id('teacher'), { operationId: id('en-ok'), status: 'active' });
      directoryUsers.get(id('subject-teacher'))!.enabled = false;
      const ext = await accounts.setStatus(req(), id('teacher'), {
        operationId: id('en-ext'),
        status: 'active',
      });
      expect(ext.errorCode).toBe('external_disabled');
      await expect(
        accounts.reconcile(req(), ext.id, { expectedUpdatedAt: ext.updatedAt.toISOString() }),
      ).rejects.toThrow('明确确认');
      expect(
        (
          await accounts.reconcile(req(), ext.id, {
            confirmExternalDisabled: true,
            expectedUpdatedAt: ext.updatedAt.toISOString(),
          })
        ).status,
      ).toBe('completed');

      // Password reset logout fence, policy failure cleanup, self-admin refused, no-key disable & legacy ciphertext migration
      await expect(accounts.password(req(), id('admin-a'), { operationId: id('sp') })).rejects.toThrow(
        '个人账号',
      );
      await expect(
        accounts.setStatus(req(), id('admin-a'), { operationId: id('sd'), status: 'disabled' }),
      ).rejects.toThrow('另一位');
      const c = await accounts.create(
        req(),
        input({ operationId: id('pw-c'), username: id('pw-u'), password: 'Init!123' }),
      );
      directory.logout.mockRejectedValueOnce(new Error('offline'));
      const rst = await accounts.password(req(), c.userId, {
        operationId: id('pw-r'),
        password: 'NewDir!123',
      });
      expect(rst.status).toBe('pending');
      await expect(accounts.credential(req(), c.id)).rejects.toMatchObject({
        response: { code: 'PASSWORD_OPERATION_PENDING' },
      });
      expect((await accounts.retry(req(), rst.id)).status).toBe('completed');
      await expect(accounts.credential(req(), c.id)).rejects.toMatchObject({
        response: { code: 'PASSWORD_RECORD_UNAVAILABLE' },
      });
      expect((await accounts.credential(req(), rst.id)).password).toBe('NewDir!123');
      directory.resetPassword.mockRejectedValueOnce(new BadRequestException('policy'));
      expect(
        (await accounts.password(req(), c.userId, { operationId: id('pw-bad'), password: 'w' })).status,
      ).toBe('failed');
      expect((await accounts.credential(req(), rst.id)).password).toBe('NewDir!123');

      // Legacy ciphertext tamper detection & cleanup migration + no-key disable
      const dl = new Date(Date.now() + 60_000);
      const legC = await accounts.create(
        req(),
        input({ operationId: id('leg-c'), username: id('leg-u'), password: 'Legacy!123' }),
      );
      const opRow = await db.identityAccountOperation.findUniqueOrThrow({ where: { id: legC.id } });
      const enc = encryptIdentityCredential(
        JSON.stringify({
          operationId: opRow.id,
          userId: legC.userId,
          purpose: 'create',
          version: opRow.credentialVersion,
          expiresAt: dl.toISOString(),
        }),
        'Legacy!123',
      );
      await db.identityAccountOperation.update({
        where: { id: opRow.id },
        data: {
          encryptedCredential: enc,
          credentialExpiresAt: new Date(dl.getTime() + 1000),
          savedEncryptedCredential: null,
          passwordSetAt: null,
        },
      });
      await expect(accounts.credential(req(), opRow.id)).rejects.toMatchObject({
        response: { code: 'PASSWORD_RECORD_UNREADABLE' },
      });
      await db.identityAccountOperation.update({
        where: { id: opRow.id },
        data: { credentialExpiresAt: dl },
      });
      await accounts.cleanupExpiredCredentials();
      expect((await accounts.credential(req(), opRow.id)).password).toBe('Legacy!123');
      delete process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY;
      try {
        await expect(
          accounts.create(req(), input({ operationId: id('nk'), username: id('nku') })),
        ).rejects.toThrow('未配置');
        expect(
          (await accounts.setStatus(req(), c.userId, { operationId: id('nkd'), status: 'disabled' })).status,
        ).toBe('completed');
      } finally {
        process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY = 'ab'.repeat(32);
      }

      // Concurrent last-admin disable & wrong-issuer/missing-subject/unfinished excluded
      const outs = await Promise.allSettled([
        accounts.setStatus(req('admin-a'), id('admin-b'), { operationId: id('db'), status: 'disabled' }),
        accounts.setStatus(req('admin-b'), id('admin-a'), { operationId: id('da'), status: 'disabled' }),
      ]);
      expect(outs.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const activeAdm = await db.platformUser.findFirstOrThrow({
        where: { id: { in: [id('admin-a'), id('admin-b')] }, status: 'active' },
      });
      const admKey = activeAdm.id === id('admin-a') ? 'admin-a' : 'admin-b';
      for (const [n, iss, sub] of [
        ['no-sub', issuer, null],
        ['bad-iss', 'http://other.invalid', id('os')],
        ['unfin', issuer, id('us')],
      ] as const) {
        await db.platformUser.create({
          data: {
            id: id(n),
            username: id(n),
            loginUsername: id(n),
            passwordHash: '',
            oidcIssuer: iss,
            oidcSubject: sub,
          },
        });
        await db.userRoleAssignment.create({
          data: { id: id(`g-${n}`), userId: id(n), roleId: 'role-platform-admin', scopeType: 'platform' },
        });
      }
      await db.identityProvisioning.create({
        data: {
          id: id('p-adm'),
          operationKey: id('p-adm'),
          username: id('unfin'),
          platformUserId: id('unfin'),
          phase: 'identity_unconfirmed',
        },
      });
      await expect(authorization.revoke(req(admKey), id(`grant-${admKey}`))).rejects.toThrow('至少一位');
      await expect(accounts.list(req('no-sub'))).rejects.toThrow('仅有效');
    });

    it.each(['policy_failure', 'superseded'])(
      'clears only password gate after newer disable (%s)',
      async (outcome) => {
        let entered!: () => void, resume!: () => void;
        const pStart = new Promise<void>((r) => {
            entered = r;
          }),
          pWait = new Promise<void>((r) => {
            resume = r;
          });
        directory.resetPassword.mockImplementationOnce(async () => {
          entered();
          await pWait;
          if (outcome === 'policy_failure') throw new BadRequestException('policy');
        });
        const resetting = accounts.password(req(), id('teacher'), { operationId: id('sr'), password: 'ok' });
        await pStart;
        expect(
          (
            await accounts.setStatus(req('admin-b'), id('teacher'), {
              operationId: id('nd'),
              status: 'disabled',
            })
          ).status,
        ).toBe('queued');
        await db.platformUser.update({
          where: { id: id('teacher') },
          data: { accessBlockReasons: { push: ['class_expired', 'identity_review_required'] } },
        });
        resume();
        await resetting;
        const u = await db.platformUser.findUniqueOrThrow({ where: { id: id('teacher') } });
        expect(u.accessBlockReasons).toEqual(
          expect.arrayContaining(['manual_disabled', 'class_expired', 'identity_review_required']),
        );
        expect(u.accessBlockReasons).not.toContain('password_reset_pending');
        expect((await accounts.operation(req(), id('sr'))).status).toBe(
          outcome === 'policy_failure' ? 'failed' : 'superseded',
        );
      },
    );

    it('covers role versioning/idempotency/revision concurrency, audit resolution, and HTTP RBAC & validation', async () => {
      // Role impact versioning, idempotent create, actor scoping & revision serialization
      await expect(
        authorization.createRole(req(), {
          name: id('bad'),
          permissions: ['range.template.read', 'teaching.class.read'],
        }),
      ).rejects.toThrow('共同适用范围');
      const opId = randomUUID();
      const rp = {
        operationId: opId,
        name: id('obs'),
        description: '只读',
        permissions: ['module.range.access', 'range.template.read'],
      };
      const [rA, rB] = await Promise.all([
        authorization.createRole(req(), rp),
        authorization.createRole(req(), { ...rp, operationId: opId.toUpperCase(), name: ` ${rp.name} ` }),
      ]);
      expect(rA).toEqual(rB);
      await expect(authorization.createRole(req(), { ...rp, name: id('diff') })).rejects.toThrow('不同请求');
      const rOther = await authorization.createRole(req('admin-b'), rp);
      expect(rOther.id).not.toBe(rA.id);
      await db.platformAuditEvent.deleteMany({
        where: { action: 'platform_role_create', targetId: rOther.id },
      });
      await expect(authorization.createRole(req('admin-b'), rp)).rejects.toThrow('缺少可核验记录');

      await db.workspaceMembership.deleteMany({
        where: { userId: id('teacher'), cloudWorkspaceId: id('space') },
      });
      const gIn = {
        userId: id('teacher'),
        roleKey: rA.key,
        scopeType: 'workspace' as const,
        scopeId: id('space'),
        expectedRevision: rA.revision,
      };
      const grants = await Promise.allSettled([
        authorization.assign(req(), gIn),
        authorization.assign(req(), gIn),
      ]);
      expect(grants.filter((g) => g.status === 'fulfilled')).toHaveLength(1);
      expect((grants.find((g) => g.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(
        ConflictException,
      );
      const pg1 = await authorization.roles(req(), {
        page: '1',
        pageSize: '1',
        search: prefix,
        type: 'custom',
      });
      expect(pg1).toMatchObject({ total: 2, page: 1, pageSize: 1 });

      // Audit target resolution, lastAudit isolation & secret redaction
      const tid = id('teacher');
      const ev = (k: string, tt: string, act: string, ch: Record<string, any>, targetId = tid) => ({
        id: id(k),
        requestId: id(k),
        actorUserId: id('admin-a'),
        source: 'web' as const,
        action: act,
        targetType: tt,
        targetId,
        changes: ch,
      });
      await scoped(async () => {
        await db.platformAuditEvent.deleteMany({ where: { actorUserId: id('admin-a') } });
        await db.platformRole.create({
          data: { id: tid, key: id('col-r'), name: id('当前角色名'), description: 'iso' },
        });
        await db.platformAuditEvent.createMany({
          data: [
            ev('profile-event', 'platform_account', 'platform_account_profile', {
              before: { displayName: '原', password: 'AMBER_SECRET' },
              after: { displayName: '事件名', encryptedCredential: 'CIPHER_FIXTURE' },
            }),
            ev('role-event', 'platform_authorization', 'platform_role_update', {
              after: { name: '角色事件' },
              requestHash: 'HASH_FIXTURE',
            }),
            ev('role-fallback', 'platform_authorization', 'platform_role_update', {}),
            ev(
              'role-assigned',
              'platform_authorization',
              'platform_role_assign',
              { userId: tid, roleKey: 'teacher' },
              id('asgn'),
            ),
            ev(
              'role-revoked',
              'platform_authorization',
              'platform_role_revoke',
              { userId: tid, roleKey: id('old-role') },
              id('old-asgn'),
            ),
            ev('role-other', 'platform_authorization', 'platform_role_assign', {
              userId: id('admin-b'),
              roleKey: 'teacher',
            }),
            ev('bind-legacy', 'platform_authorization', 'platform_account_workspace_bind', {
              after: { cloudWorkspaceId: id('space') },
            }),
            ev('bind-current', 'platform_account', 'platform_account_workspace_bind', {
              after: { cloudWorkspaceId: id('space') },
            }),
            ev('unrecognized-authorization', 'platform_authorization', 'unknown_action', {
              userId: tid,
              name: 'UNRELATED_ACCOUNT_NAME',
            }),
            ev('class-event', 'teaching_class', 'teaching_class_update', {
              after: { name: '班级事件', password: 'CLASS_SECRET' },
            }),
            ev('paper-event', 'theory_paper', 'teaching_paper_update', {
              title: '事件记录的试卷',
              answer: 'PAPER_SECRET',
            }),
            ev('question-event', 'theory_question', 'teaching_question_delete', {
              questionTitle: '题名',
              name: 'UNRELATED_ACCOUNT_NAME',
              correctAnswer: 'Q_SECRET',
            }),
            ev('task-event', 'theory_assessment', 'theory_assessment_publish', {
              className: '无关班级名',
              userId: tid,
              answer: 'TASK_SECRET',
            }),
          ],
        });
      });
      await expect(accounts.audit(req('teacher'))).rejects.toThrow('仅有效的平台管理员');
      const report = await accounts.audit(req(), { actorUserId: id('admin-a') });
      const byId = new Map(report.items.map((e) => [e.id, e]));
      expect(byId.get(id('profile-event'))).toMatchObject({
        targetKind: 'platform_account',
        targetName: '事件名',
        target: { id: tid },
      });
      expect(byId.get(id('role-event'))).toMatchObject({
        targetKind: 'role',
        targetName: '角色事件',
        target: null,
        targetId: tid,
      });
      expect(byId.get(id('role-fallback'))).toMatchObject({
        targetKind: 'role',
        targetName: id('当前角色名'),
        target: null,
      });
      expect(byId.get(id('role-assigned'))).toMatchObject({
        targetKind: 'role_assignment',
        targetName: '老师 · teacher',
        target: null,
      });
      expect(byId.get(id('role-revoked'))).toMatchObject({
        targetKind: 'role_assignment',
        targetName: `${id('old-role')} · teacher`,
        target: null,
        details: { userId: tid },
      });
      expect(byId.get(id('bind-legacy'))).toMatchObject({
        targetKind: 'platform_account',
        targetName: 'teacher',
        target: { id: tid },
      });
      expect(byId.get(id('bind-current'))).toMatchObject({
        targetKind: 'platform_account',
        targetName: 'teacher',
        target: { id: tid },
      });
      expect(byId.get(id('unrecognized-authorization'))).toMatchObject({
        targetKind: 'platform_authorization',
        targetName: null,
        target: null,
      });
      expect(byId.get(id('class-event'))).toMatchObject({
        targetKind: 'teaching_class',
        targetName: '班级事件',
        target: null,
      });
      expect(byId.get(id('paper-event'))).toMatchObject({
        targetKind: 'theory_paper',
        targetName: '事件记录的试卷',
        target: null,
      });
      expect(byId.get(id('question-event'))).toMatchObject({
        targetKind: 'theory_question',
        targetName: '题名',
        target: null,
      });
      expect(byId.get(id('task-event'))).toMatchObject({
        targetKind: 'theory_assessment',
        targetName: null,
        target: null,
      });
      const accountDetail = await accounts.detail(req(), tid);
      expect(accountDetail.lastAudit.map((event) => event.id).sort()).toEqual(
        ['profile-event', 'role-assigned', 'role-revoked', 'bind-legacy', 'bind-current'].map(id).sort(),
      );
      expect(JSON.stringify({ report, history: accountDetail.lastAudit })).not.toMatch(
        /_SECRET|CIPHER_FIXTURE|HASH_FIXTURE|UNRELATED_ACCOUNT_NAME|无关班级名/,
      );

      // HTTP RBAC, teacher candidate guards, validation & no-store headers
      const testing = await Test.createTestingModule({
        controllers: [
          PlatformAccountsController,
          TeachingTeachersController,
          AuthorizationController,
          TeachingController,
        ],
        providers: [
          PlatformAccessService,
          AdminAuthGuard,
          TeachingClassService,
          { provide: PrismaService, useValue: db },
          { provide: PlatformAccountsService, useValue: accounts },
          {
            provide: OidcJwtVerifier,
            useValue: {
              verifyAccessToken: async (t: string) => ({
                subject: t.split('.')[0],
                issuer,
                authorizedParty: 'cyber-range',
              }),
            },
          },
          {
            provide: OidcPrincipalResolver,
            useValue: {
              resolve: async (i: { subject: string }) => ({
                id: i.subject,
                username: i.subject,
                role: 'user',
                isPlatformManager: i.subject === id('admin-a'),
                cloudWorkspaceId: i.subject === id('teacher') ? id('space') : null,
              }),
            },
          },
        ],
      }).compile();
      const app = testing.createNestApplication();
      app.useGlobalPipes(
        new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
      );
      await app.init();
      try {
        const scope = id('space'),
          aTok = `Bearer ${id('admin-a')}.p.s`,
          tTok = `Bearer ${id('teacher')}.p.s`,
          tRoute = '/admin/teaching/teachers';
        await http(app.getHttpServer())
          .get(tRoute)
          .set('authorization', tTok)
          .set('x-cloud-workspace-id', scope)
          .expect(403);
        await http(app.getHttpServer())
          .get(tRoute)
          .set('authorization', aTok)
          .set('x-cloud-workspace-id', scope)
          .expect('Cache-Control', 'no-store')
          .expect(200);
        await http(app.getHttpServer())
          .post(tRoute)
          .set('authorization', aTok)
          .set('x-cloud-workspace-id', scope)
          .send({
            operationId: id('fr'),
            username: id('fr'),
            displayName: '越权',
            cloudWorkspaceId: scope,
            roles: [{ roleKey: 'platform_admin', scopeType: 'platform', scopeId: '' }],
          })
          .expect(400);
        // Management-only without module.teaching.access -> 403 across all teacher routes
        const mo = await db.platformRole.create({
          data: {
            id: id('mo'),
            key: id('mo'),
            name: id('mo'),
            description: '',
            permissions: { create: { permission: 'teaching.teacher.manage' } },
          },
        });
        await db.userRoleAssignment.updateMany({
          where: { userId: id('teacher') },
          data: { status: 'revoked' },
        });
        await db.userRoleAssignment.create({
          data: {
            id: id('g-mo'),
            userId: id('teacher'),
            roleId: mo.id,
            scopeType: 'workspace',
            scopeId: scope,
          },
        });
        for (const route of [
          tRoute,
          '/admin/identity/accounts',
          '/admin/authorization/roles',
          '/admin/identity/audit',
        ]) {
          await http(app.getHttpServer())
            .get(route)
            .set('authorization', tTok)
            .set('x-cloud-workspace-id', scope)
            .expect(403);
        }
        for (const q of ['page=0', 'pageSize=101', 'type=unknown'])
          await http(app.getHttpServer())
            .get(`/admin/authorization/roles?${q}`)
            .set('authorization', aTok)
            .expect(400);
        const created = await http(app.getHttpServer())
          .post('/admin/identity/accounts')
          .set('authorization', aTok)
          .send(input())
          .expect(201);
        await http(app.getHttpServer())
          .get(`/admin/identity/accounts/${created.body.userId}`)
          .set('authorization', aTok)
          .expect('cache-control', 'no-store')
          .expect(200);
        await http(app.getHttpServer())
          .post(`/admin/identity/operations/${created.body.id}/credential`)
          .set('authorization', tTok)
          .expect(403);
        const cred = await http(app.getHttpServer())
          .post(`/admin/identity/operations/${created.body.id}/credential`)
          .set('authorization', aTok)
          .expect('cache-control', 'no-store')
          .expect('pragma', 'no-cache')
          .expect(201);
        expect(cred.body.password).toBeTruthy();

        // Rejects teacher candidates without valid OIDC identity or with lifecycle blocks
        await db.teachingClass.create({
          data: {
            id: id('c-http'),
            name: '核验班',
            cloudWorkspaceId: scope,
            expiresAt: new Date('2099-01-01'),
            createdByUserId: id('admin-a'),
            teachers: { create: { userId: id('teacher') } },
          },
        });
        for (const [n, iss, sub] of [
          ['c-nosub', issuer, null],
          ['c-badiss', 'http://other.invalid', id('os2')],
          ['c-blk', issuer, id('bs2')],
        ] as const) {
          await db.platformUser.create({
            data: {
              id: id(n),
              username: id(n),
              loginUsername: id(n),
              passwordHash: '',
              cloudWorkspaceId: scope,
              oidcIssuer: iss,
              oidcSubject: sub,
              accessBlockReasons: n === 'c-blk' ? ['identity_review_required'] : [],
            },
          });
          await db.userRoleAssignment.create({
            data: {
              id: id(`gc-${n}`),
              userId: id(n),
              roleId: 'role-teacher',
              scopeType: 'workspace',
              scopeId: scope,
            },
          });
          await db.workspaceMembership.create({
            data: { id: id(`mc-${n}`), userId: id(n), cloudWorkspaceId: scope, source: 'fix' },
          });
          await http(app.getHttpServer())
            .post(`/admin/teaching/classes/${id('c-http')}/teachers`)
            .set('authorization', aTok)
            .set('x-cloud-workspace-id', scope)
            .send({ userId: id(n) })
            .expect(409);
        }
      } finally {
        await app.close();
      }
    });
  },
);
