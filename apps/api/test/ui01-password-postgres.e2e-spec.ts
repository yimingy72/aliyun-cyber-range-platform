import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';

import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { PrismaService } from '../src/database/prisma.service';
import { encryptIdentityCredential } from '../src/identity/identity-credential';
import { PlatformAccountsController } from '../src/identity/platform-accounts.controller';
import { PlatformAccountsService } from '../src/identity/platform-accounts.service';
import { clearOlderSavedPasswords } from '../src/identity/saved-password-record';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingDurableImportsController } from '../src/teaching/teaching-durable-imports.controller';
import { TeachingDurableImportsService } from '../src/teaching/teaching-durable-imports.service';
import { TeachingImportPreviewService } from '../src/teaching/teaching-import-preview.service';
import { TeachingImportsWorkerService } from '../src/teaching/teaching-imports-worker.service';
import { TeachingLearnerAccountsController } from '../src/teaching/teaching-learner-accounts.controller';
import {
  learnerCreateCredentialContext,
  TeachingLearnerAccountsService,
} from '../src/teaching/teaching-learner-accounts.service';
import { TeachingLearnerLifecycleService } from '../src/teaching/teaching-learner-lifecycle.service';
import { TeachingLearnerPasswordResetsController } from '../src/teaching/teaching-learner-password-resets.controller';
import { TeachingLearnerPasswordResetsService } from '../src/teaching/teaching-learner-password-resets.service';
import { TeachingController } from '../src/teaching/teaching.controller';
import * as workbook from '../src/teaching/text-workbook';
import {
  bootR12KeycloakSuite,
  cleanupR12ImportData,
  createR12ImportHelpers,
  createTeachingHttpClient,
  FAKE_TIMER_REAL_IO,
  makeTeachingRequest,
  seedR12WorkspacesAndClass,
  seedTeachingUser,
  unzipBuffer,
} from './support/postgres-teaching-harness';

jest.setTimeout(60000);
const databaseUrl = process.env.UI01_TEST_DATABASE_URL;

(databaseUrl ? describe : describe.skip)(
  'UI01 repeatable saved passwords & bulk password resets (PostgreSQL)',
  () => {
    let db: PrismaService,
      module: TestingModule,
      app: INestApplication,
      prefix: string,
      closeSuite: () => Promise<void>;
    let imports: TeachingDurableImportsService,
      accounts: TeachingLearnerAccountsService,
      lifecycle: TeachingLearnerLifecycleService;
    let batches: TeachingLearnerPasswordResetsService, worker: TeachingImportsWorkerService;
    let kc: Awaited<ReturnType<typeof bootR12KeycloakSuite>>['kc'];
    const id = (name: string) => `${prefix}-${name}`;
    const request = (name = 'teacher') => makeTeachingRequest(id, name);
    const issuer = () => kc.issuer;
    const { getHttp, postHttp, postBin } = createTeachingHttpClient(() => app, id);
    const { scoped, operation, storedBatch, detail, input, confirm, run, drain } = createR12ImportHelpers({
      getDb: () => db,
      id,
      request,
      getImports: () => imports,
      getWorker: () => worker,
    });
    const writes = () =>
      kc.calls.filter((c) => c.method === 'PUT' || (c.method === 'POST' && !c.path.endsWith('/token')))
        .length;
    const teacherPermissions = async (permissions: string[]) =>
      scoped(async () => {
        const roleId = id(`custom-role-${randomUUID().slice(0, 8)}`);
        await db.platformRole.create({
          data: {
            id: roleId,
            key: roleId,
            name: '受限教师',
            description: '',
            permissions: { create: permissions.map((permission) => ({ permission })) },
          },
        });
        await db.userRoleAssignment.update({ where: { id: id('grant-teacher') }, data: { roleId } });
        return roleId;
      });
    const single = async (password = 'SingleSaved!123', opName = 'single', username = '单建学员') => {
      const receipt = await accounts.create(
        request(),
        id('class'),
        {
          operationId: id(opName),
          username,
          password,
          expectedVersion: (
            await scoped(() => db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } }))
          ).lifecycleVersion,
        },
        id('space-a'),
      );
      expect(receipt.state).toBe('completed');
      return operation(id(opName));
    };
    const reset = async (userId: string, name: string, password: string) => {
      const user = await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: userId } }));
      return lifecycle.password(
        request(),
        userId,
        { operationId: id(name), expectedVersion: user.identitySyncVersion, password },
        id('space-a'),
      );
    };
    const transferImported = async (originalTeacherManagesTarget: boolean) => {
      await confirm(['转班前别名'], 'TransferPreserved!123');
      await drain();
      const op = await operation((await storedBatch()).rows[0].identityOperationId!);
      const before = await scoped(() =>
        db.platformUser.findUniqueOrThrow({ where: { id: op.targetUserId } }),
      );
      const target = await scoped(() =>
        db.teachingClass.create({
          data: {
            id: id('transfer-target'),
            name: '转班目标',
            code: id('target-code'),
            cloudWorkspaceId: id('space-a'),
            createdByUserId: id('outsider'),
            expiresAt: new Date('2099-01-01'),
            teachers: {
              create: [id('outsider'), ...(originalTeacherManagesTarget ? [id('teacher')] : [])].map(
                (userId) => ({ userId }),
              ),
            },
          },
        }),
      );
      const source = await scoped(() => db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } }));
      const res = await postHttp(
        `/admin/teaching/classes/${source.id}/learners/${before.id}/transfer`,
        {
          targetClassId: target.id,
          username: '转班后别名',
          expectedVersion: source.lifecycleVersion,
          targetExpectedVersion: target.lifecycleVersion,
        },
        'admin',
      );
      expect(res.status).toBeLessThan(300);
      const after = await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: before.id } }));
      expect([after.id, after.oidcIssuer, after.oidcSubject, after.loginUsername]).toEqual([
        before.id,
        before.oidcIssuer,
        before.oidcSubject,
        before.loginUsername,
      ]);
      expect(after.credentialVersion).toBeGreaterThan(before.credentialVersion);
      expect((await operation(op.id)).savedEncryptedCredential).toBe(op.savedEncryptedCredential);
      expect(kc.passwordWrites).toHaveLength(0);
      return { op, target };
    };

    beforeAll(async () => {
      const s = await bootR12KeycloakSuite({
        databaseUrl: databaseUrl!,
        label: 'UI01 password test',
        expectedPath: '/ui01_password_test',
        id,
        controllers: [
          TeachingDurableImportsController,
          TeachingLearnerAccountsController,
          TeachingLearnerPasswordResetsController,
          TeachingController,
          PlatformAccountsController,
        ],
        providers: [
          PlatformAccountsService,
          TeachingClassService,
          TeachingLearnerAccountsService,
          TeachingLearnerLifecycleService,
          TeachingLearnerPasswordResetsService,
          TeachingImportPreviewService,
          TeachingDurableImportsService,
          TeachingImportsWorkerService,
        ],
      });
      ({ db, module, app, kc, close: closeSuite } = s);
      imports = module.get(TeachingDurableImportsService);
      accounts = module.get(TeachingLearnerAccountsService);
      lifecycle = module.get(TeachingLearnerLifecycleService);
      batches = module.get(TeachingLearnerPasswordResetsService);
      worker = module.get(TeachingImportsWorkerService);
    });

    beforeEach(async () =>
      scoped(async () => {
        prefix = `ui01-${randomUUID().slice(0, 12)}`;
        kc.reset();
        await seedR12WorkspacesAndClass(db, { id, issuer: issuer(), identities: kc.identities });
      }),
    );
    afterEach(async () =>
      scoped(async () => {
        jest.useRealTimers();
        kc.closeHeld();
        await cleanupR12ImportData(db, prefix, { preserveDeletedUsers: true });
        await db.learnerPasswordResetBatch.deleteMany({ where: { id: { startsWith: prefix } } });
      }),
    );
    afterAll(async () => {
      await closeSuite?.();
    });

    it('repeats single create & reset reads past TTL, enforces HTTP no-store, resists stale clear, rejected reset, disable/enable, unknown/missing/logout-retry & legacy migration', async () => {
      // 1. Single create repeatable read past TTL + HTTP no-store + co-teacher/admin access
      const op = await single('  =中文🔐_xD800_  ');
      const before = await scoped(() =>
        db.platformUser.findUniqueOrThrow({ where: { id: op.targetUserId } }),
      );
      const w0 = writes();
      const first = await accounts.credential(request(), op.id, id('space-a'));
      expect(first).toMatchObject({
        operationId: op.id,
        userId: op.targetUserId,
        password: '  =中文🔐_xD800_  ',
        passwordMeaning: 'platform_last_set',
      });
      jest.useFakeTimers(FAKE_TIMER_REAL_IO);
      jest.setSystemTime(Date.now() + 901_000);
      try {
        expect(await accounts.credential(request(), op.id, id('space-a'))).toEqual(first);
        expect(await accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).toEqual(first);
        await module.get(PlatformAccountsService).cleanupExpiredCredentials();
        expect(await accounts.credential(request(), op.id, id('space-a'))).toEqual(first);
      } finally {
        jest.useRealTimers();
      }
      expect(writes()).toBe(w0);
      expect(
        await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: op.targetUserId } })),
      ).toEqual(before);
      expect(JSON.stringify(await accounts.operation(request(), op.id, id('space-a')))).not.toMatch(
        /savedEncryptedCredential|=中文/,
      );
      for (const p of [
        `/admin/teaching/learner-operations/${op.id}/credential`,
        `/admin/teaching/learners/${op.targetUserId}/password-record`,
      ]) {
        const r = await postHttp(p);
        expect([r.status < 300, r.headers['cache-control'], r.headers.pragma, r.body.password]).toEqual([
          true,
          'no-store',
          'no-cache',
          '  =中文🔐_xD800_  ',
        ]);
      }
      for (const actor of ['copartner', 'admin']) {
        expect((await accounts.passwordRecord(request(actor), op.targetUserId, id('space-a'))).password).toBe(
          '  =中文🔐_xD800_  ',
        );
      }
      await expect(
        accounts.passwordRecord(request('outsider'), op.targetUserId, id('space-a')),
      ).rejects.toThrow();

      // 2. Disable/enable preserves saved password without directory password writes
      await lifecycle.status(
        request(),
        op.targetUserId,
        { operationId: id('dis'), expectedVersion: before.identitySyncVersion, status: 'disabled' },
        id('space-a'),
      );
      await expect(accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).rejects.toThrow();
      const dis = await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: op.targetUserId } }));
      await lifecycle.status(
        request(),
        op.targetUserId,
        { operationId: id('ena'), expectedVersion: dis.identitySyncVersion, status: 'active' },
        id('space-a'),
      );
      expect((await accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).password).toBe(
        '  =中文🔐_xD800_  ',
      );
      expect(kc.passwordWrites).toHaveLength(0);

      // 3. Rejected reset keeps old value; successful reset replaces old value; late clearOlderSavedPasswords cannot wipe newer
      kc.resetModes.set(op.externalSubject!, 'reject');
      await reset(op.targetUserId, 'rej-reset', 'Rejected!123');
      expect((await operation(id('rej-reset'))).state).toBe('failed');
      expect((await accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).password).toBe(
        '  =中文🔐_xD800_  ',
      );
      kc.resetModes.delete(op.externalSubject!);

      expect((await reset(op.targetUserId, 'ok-reset', 'Replacement!123')).state).toBe('completed');
      const latest = await accounts.credential(request(), id('ok-reset'), id('space-a'));
      expect(latest.password).toBe('Replacement!123');
      await expect(accounts.credential(request(), op.id, id('space-a'))).rejects.toThrow();
      await scoped(() => db.$transaction((tx) => clearOlderSavedPasswords(tx, op)));
      expect((await accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).password).toBe(
        'Replacement!123',
      );

      // 4. Logout failure keeps confirmed saved password across cleanup & completes on retry
      kc.logoutFailures.add(op.externalSubject!);
      await reset(op.targetUserId, 'finish-retry', 'ConfirmedBeforeFinish!123');
      const unfin = await operation(id('finish-retry'));
      expect(unfin.stage).toBe('password_updated');
      await expect(accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).rejects.toThrow();
      await scoped(() =>
        db.identityAccountOperation.update({
          where: { id: unfin.id },
          data: { credentialExpiresAt: new Date(1), credentialMaterialExpiresAt: new Date(1) },
        }),
      );
      await module.get(PlatformAccountsService).cleanupExpiredCredentials();
      expect((await operation(unfin.id)).savedEncryptedCredential).toBe(unfin.savedEncryptedCredential);
      kc.logoutFailures.delete(op.externalSubject!);
      await lifecycle.retry(request(), unfin.id, id('space-a'));
      expect((await accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).password).toBe(
        'ConfirmedBeforeFinish!123',
      );

      // 5. Missing saved value does not fall back; disconnect/unknown reset blocks old & candidate; corrupt ciphertext fails safely
      await scoped(() =>
        db.identityAccountOperation.update({
          where: { id: unfin.id },
          data: { savedEncryptedCredential: 'broken.envelope.value' },
        }),
      );
      const badCipher = await postHttp(`/admin/teaching/learners/${op.targetUserId}/password-record`);
      expect(badCipher.status).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(badCipher.body)).not.toMatch(/ConfirmedBeforeFinish|broken\.envelope/);
      await scoped(() =>
        db.identityAccountOperation.update({
          where: { id: unfin.id },
          data: { savedEncryptedCredential: null, encryptedCredential: null },
        }),
      );
      await expect(accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).rejects.toThrow();

      kc.resetModes.set(op.externalSubject!, 'disconnect');
      await reset(op.targetUserId, 'unk-reset', 'Unknown!123');
      expect((await operation(id('unk-reset'))).state).toBe('identity_unconfirmed');
      await expect(accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).rejects.toThrow();
      await expect(accounts.credential(request(), id('unk-reset'), id('space-a'))).rejects.toThrow();

      // 6. Legacy live completed credential migrates once; claimed/expired/cleared/accepted do not revive
      const migOp = await single('SingleSaved!123', 'mig-single', '迁移学员');
      const exp = new Date(Date.now() + 120_000);
      await scoped(() =>
        db.identityAccountOperation.update({
          where: { id: migOp.id },
          data: {
            savedEncryptedCredential: null,
            passwordSetAt: null,
            encryptedCredential: encryptIdentityCredential(
              learnerCreateCredentialContext(migOp.id, migOp.targetUserId, exp),
              'LegacyLive!123',
            ),
            credentialExpiresAt: exp,
            credentialMaterialExpiresAt: exp,
            credentialReadyAt: new Date(),
            credentialClaimedAt: null,
          },
        }),
      );
      await module.get(PlatformAccountsService).cleanupExpiredCredentials();
      expect(await accounts.credential(request(), migOp.id, id('space-a'))).toMatchObject({
        password: 'LegacyLive!123',
        passwordSetAt: null,
      });

      for (const [idx, state] of (['claimed', 'expired', 'cleared', 'accepted'] as const).entries()) {
        const deadOp = await single('Dead!123', `dead-${idx}`, `无效${idx}`);
        const e2 = state === 'expired' ? new Date(1) : new Date(Date.now() + 120_000);
        await scoped(() =>
          db.identityAccountOperation.update({
            where: { id: deadOp.id },
            data: {
              savedEncryptedCredential: null,
              passwordSetAt: null,
              encryptedCredential:
                state === 'cleared'
                  ? null
                  : encryptIdentityCredential(
                      learnerCreateCredentialContext(deadOp.id, deadOp.targetUserId, e2),
                      'NotProven!123',
                    ),
              credentialExpiresAt: e2,
              credentialMaterialExpiresAt: e2,
              credentialReadyAt: state === 'accepted' ? null : new Date(),
              credentialClaimedAt: state === 'claimed' ? new Date() : null,
              ...(state === 'accepted' ? { state: 'queued', stage: 'intent' } : {}),
            },
          }),
        );
        await expect(accounts.credential(request(), deadOp.id, id('space-a'))).rejects.toThrow();
      }

      // 7. Failed directory creation modes never save candidate passwords
      for (const [idx, mode] of (['reject', 'disconnect', 'no-subject'] as const).entries()) {
        kc.state.createMode = mode;
        const r = await accounts.create(
          request(),
          id('class'),
          {
            operationId: id(`fail-c-${idx}`),
            username: `未确认${idx}`,
            password: 'CandidateOnly!123',
            expectedVersion: (
              await scoped(() => db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } }))
            ).lifecycleVersion,
          },
          id('space-a'),
        );
        expect(r.state).not.toBe('completed');
        expect((await operation(id(`fail-c-${idx}`))).savedEncryptedCredential).toBeNull();
      }
      kc.state.createMode = 'normal';
    });

    it('handles import XLSX/JSON repeatable reads, workbook retry, validation race, permission separation, transfer, staff & global reset', async () => {
      // 1. Repeatable JSON + XLSX text, formula safety, no-store HTTP & workbook retry
      const password = '=中文🔐  +密碼123!';
      await confirm(['中文甲', '中文乙'], password);
      await drain();
      const opIds = (await storedBatch()).rows.map((r) => r.identityOperationId!);
      const w0 = writes();
      const json = await imports.passwordRecords(
        request(),
        id('batch'),
        { operationIds: opIds },
        id('space-a'),
      );
      expect(json.items.map((r) => r.password)).toEqual([password, password]);
      const x1 = await imports.credentials(request(), id('batch'), { operationIds: opIds }, id('space-a'));
      const sheet = (await unzipBuffer(x1))['xl/worksheets/sheet1.xml'];
      expect(sheet).not.toMatch(/<f[ >]/);
      expect(sheet.match(new RegExp(password.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'))).toHaveLength(2);
      expect(
        JSON.stringify({
          receipt: await detail(),
          csv: await imports.result(request(), id('batch'), id('space-a')),
        }),
      ).not.toContain(password);
      expect(
        (
          await imports.passwordRecords(
            request('copartner'),
            id('batch'),
            { operationIds: opIds },
            id('space-a'),
          )
        ).items,
      ).toEqual(json.items);

      const failWb = jest.spyOn(workbook, 'textWorkbook').mockImplementationOnce(() => {
        throw new Error('controlled workbook failure');
      });
      try {
        await expect(
          imports.credentials(request(), id('batch'), { operationIds: opIds }, id('space-a')),
        ).rejects.toThrow('controlled workbook failure');
      } finally {
        failWb.mockRestore();
      }
      expect(
        Buffer.isBuffer(
          await imports.credentials(request(), id('batch'), { operationIds: opIds }, id('space-a')),
        ),
      ).toBe(true);
      const httpFile = await postHttp(`/admin/teaching/imports/${id('batch')}/credentials`, {
        operationIds: opIds,
      });
      expect([httpFile.status, httpFile.headers['cache-control']]).toEqual([200, 'no-store']);

      // Same-class global admin reset propagates to import receipt deliveryOperationId
      const row0 = (await storedBatch()).rows[0];
      const platform = module.get(PlatformAccountsService);
      expect(
        (
          await platform.password(request('admin'), row0.platformUserId!, {
            operationId: id('same-class-global'),
            password: 'SameClassGlobal!123',
          })
        ).state,
      ).toBe('completed');
      expect((await detail()).items![0].deliveryOperationId).toBe(id('same-class-global'));
      await expect(
        imports.passwordRecords(
          request(),
          id('batch'),
          { operationIds: [row0.identityOperationId!] },
          id('space-a'),
        ),
      ).rejects.toThrow();
      expect(
        (
          await imports.passwordRecords(
            request(),
            id('batch'),
            { operationIds: [id('same-class-global')] },
            id('space-a'),
          )
        ).items[0].password,
      ).toBe('SameClassGlobal!123');

      // Permission separation: reset without password.read -> 403 PASSWORD_READ_FORBIDDEN; read-only allows read but blocks reset
      const oldPerms = [
        'module.teaching.access',
        'teaching.class.read',
        'teaching.class.manage',
        'iam.user.create_learner',
        'teaching.learner.reset_password',
      ];
      const customRoleId = await teacherPermissions(oldPerms);
      await module.get(PlatformAccessService).ensurePresetRoles();
      expect(
        (await scoped(() => db.platformRolePermission.findMany({ where: { roleId: customRoleId } })))
          .map((r) => r.permission)
          .sort(),
      ).toEqual([...oldPerms].sort());
      const forb = await postHttp(`/admin/teaching/learners/${row0.platformUserId!}/password-record`);
      expect([forb.status, forb.body.code, (await detail()).items![0].credentialState]).toEqual([
        403,
        'PASSWORD_READ_FORBIDDEN',
        'forbidden',
      ]);
      await teacherPermissions([
        'module.teaching.access',
        'teaching.class.read',
        'teaching.learner.password.read',
      ]);
      expect((await accounts.passwordRecord(request(), row0.platformUserId!, id('space-a'))).password).toBe(
        'SameClassGlobal!123',
      );
      await expect(reset(row0.platformUserId!, 'unauth-reset', 'MustNotSet!123')).rejects.toThrow();
      await scoped(() =>
        db.userRoleAssignment.update({
          where: { id: id('grant-teacher') },
          data: { roleId: 'role-teacher' },
        }),
      );

      // Mid-validation row removal rejects entire selected read without leaking
      const row1 = (await storedBatch()).rows[1];
      kc.state.onIdentityRead = async () => {
        await scoped(() =>
          db.classEnrollment.updateMany({
            where: { userId: row1.platformUserId! },
            data: { removedAt: new Date() },
          }),
        );
      };
      const raceRes = await postHttp(`/admin/teaching/imports/${id('batch')}/password-records`, {
        operationIds: [id('same-class-global'), row1.identityOperationId!],
      });
      kc.state.onIdentityRead = undefined;
      expect(raceRes.status).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(raceRes.body)).not.toContain(password);
      expect(writes()).toBeGreaterThanOrEqual(w0);

      // Staff create/reset repeatable reads + isolation from learner route
      const staffRec = await platform.create(request('admin'), {
        operationId: id('staff-c'),
        username: id('new-staff'),
        displayName: '新员工',
        password: 'StaffInitial!123',
        cloudWorkspaceId: id('space-a'),
        roles: [{ roleKey: 'range_author', scopeType: 'workspace', scopeId: id('space-a') }],
      });
      expect(staffRec.state).toBe('completed');
      const staffOp = await operation(id('staff-c'));
      expect((await platform.credential(request('admin'), staffOp.id)).password).toBe('StaffInitial!123');
      expect(
        (
          await platform.password(request('admin'), staffOp.targetUserId, {
            operationId: id('staff-r'),
            password: 'StaffReplacement!123',
          })
        ).state,
      ).toBe('completed');
      expect((await platform.passwordRecord(request('admin'), staffOp.targetUserId)).password).toBe(
        'StaffReplacement!123',
      );
      await expect(platform.credential(request('admin'), staffOp.id)).rejects.toThrow();
      await expect(platform.passwordRecord(request(), staffOp.targetUserId)).rejects.toThrow();
      expect(
        (await postHttp(`/admin/teaching/learners/${staffOp.targetUserId}/password-record`, {}, 'admin'))
          .status,
      ).toBe(404);
    });

    it('enforces transfer ownership, global reset visibility, 40-learner accounts.xlsx export & stale/deleted/immutability guards', async () => {
      // 1. Transfer with original teacher managing target + global reset + 40-account export
      const { op: tr, target } = await transferImported(true);
      expect(
        (await postHttp(`/admin/teaching/learners/${tr.targetUserId}/password-record`)).body,
      ).toMatchObject({ username: '转班后别名', classId: target.id, password: 'TransferPreserved!123' });
      await expect(
        imports.passwordRecords(request(), id('batch'), { operationIds: [tr.id] }, id('space-a')),
      ).rejects.toThrow();
      expect(
        (await postHttp(`/admin/teaching/learner-operations/${tr.id}/credential`)).status,
      ).toBeGreaterThanOrEqual(400);

      // Global admin reset readable via both global and teaching routes
      await postHttp(
        `/admin/identity/accounts/${tr.targetUserId}/password`,
        { operationId: id('glob-r'), password: 'GlobalLearnerReset!123' },
        'admin',
      ).expect(201);
      for (const p of [
        `/admin/identity/operations/${id('glob-r')}/credential`,
        `/admin/identity/accounts/${tr.targetUserId}/password-record`,
        `/admin/teaching/learners/${tr.targetUserId}/password-record`,
      ]) {
        expect((await postHttp(p, {}, 'admin')).body.password).toBe('GlobalLearnerReset!123');
      }

      // Export 40 selected accounts across sources (manual+reset, 2 import batches, transferred)
      const classVer = async () =>
        (await scoped(() => db.teachingClass.findUniqueOrThrow({ where: { id: target.id } })))
          .lifecycleVersion;
      const manual = await accounts.create(
        request(),
        target.id,
        {
          operationId: id('exp-single'),
          username: '目标班单建',
          password: 'ReplacedExport!123',
          expectedVersion: await classVer(),
        },
        id('space-a'),
      );
      await reset(manual.userId, 'exp-reset', '  =CurrentExport!123  ');
      const importedIds: string[] = [];
      for (const label of ['甲', '乙']) {
        const names = Array.from({ length: 19 }, (_, i) => `${label}批${i + 1}`);
        const opId = id(`exp-${label}`);
        await imports.confirm(
          request(),
          target.id,
          {
            ...(await input(names, `Saved-${label}!123`)),
            operationId: opId,
            expectedVersion: await classVer(),
          },
          id('space-a'),
        );
        await run();
        for (const r of (await storedBatch(opId)).rows)
          importedIds.push((await operation(r.identityOperationId!)).targetUserId);
      }
      const userIds = [manual.userId, ...importedIds, tr.targetUserId];
      await teacherPermissions([
        'module.teaching.access',
        'teaching.class.read',
        'teaching.learner.password.read',
      ]);
      const file = await postBin(`/admin/teaching/classes/${target.id}/learners/accounts.xlsx`, { userIds });
      expect([file.status, file.headers['cache-control']]).toEqual([200, 'no-store']);
      const xml = (await unzipBuffer(file.body))['xl/worksheets/sheet1.xml'];
      expect(xml.match(/<row /g)).toHaveLength(41);
      for (const txt of [
        '目标班单建',
        '甲批1',
        '乙批19',
        '转班后别名',
        'GlobalLearnerReset!123',
        '  =CurrentExport!123  ',
      ])
        expect(xml).toContain(txt);
      for (const bad of ['转班前别名', 'ReplacedExport!123', '<f>']) expect(xml).not.toContain(bad);
      await scoped(() =>
        db.userRoleAssignment.update({
          where: { id: id('grant-teacher') },
          data: { roleId: 'role-teacher' },
        }),
      );

      // 2. Stale/foreign/protected/deleted export rejection + mid-read unlink check + deletion tombstone + immutability
      const m2 = await single('SingleSaved!123', 'm2', '导出校验学员');
      const expUrl = `/admin/teaching/classes/${id('class')}/learners/accounts.xlsx`;
      expect((await postHttp(expUrl, { userIds: [m2.targetUserId, m2.targetUserId] })).status).toBe(400);
      expect((await postHttp(expUrl, { userIds: [m2.targetUserId] }, 'outsider')).status).toBe(404);
      expect((await postHttp(expUrl, { userIds: [m2.targetUserId, tr.targetUserId] })).status).toBe(409);
      kc.state.onIdentityRead = async () => {
        await scoped(() =>
          db.classTeacher.deleteMany({ where: { classId: id('class'), userId: id('copartner') } }),
        );
      };
      expect((await postHttp(expUrl, { userIds: [m2.targetUserId] }, 'copartner')).status).toBe(404);
      kc.state.onIdentityRead = undefined;

      await expect(
        scoped(() =>
          db.platformUser.update({
            where: { id: m2.targetUserId },
            data: { cloudWorkspaceId: id('space-b') },
          }),
        ),
      ).rejects.toThrow('immutable');
      await expect(
        scoped(() =>
          db.platformUser.update({ where: { id: m2.targetUserId }, data: { oidcSubject: 'changed' } }),
        ),
      ).rejects.toThrow();
      await expect(accounts.credential(request(), m2.id, id('space-b'))).rejects.toThrow();

      const userRow = await scoped(() =>
        db.platformUser.findUniqueOrThrow({ where: { id: m2.targetUserId } }),
      );
      expect(
        (
          await lifecycle.deleteAccount(
            request('admin'),
            userRow.id,
            { operationId: id('del-m2'), expectedVersion: userRow.identitySyncVersion },
            id('space-a'),
          )
        ).state,
      ).toBe('completed');
      const tomb = await scoped(() => db.platformUser.findUniqueOrThrow({ where: { id: userRow.id } }));
      expect(tomb.accountDeletedAt).toBeTruthy();
      await expect(accounts.passwordRecord(request('admin'), userRow.id, id('space-a'))).rejects.toThrow();
      expect((await postHttp(expUrl, { userIds: [userRow.id] }, 'admin')).status).toBe(409);
    });

    it.each([
      'removed',
      'expired',
      'disabled',
      'protected',
      'revoked',
      'unbound',
      'directory_disabled',
      'directory_protected',
      'directory_renamed',
    ] as const)('rejects saved password reads after %s change', async (change) => {
      const op = await single();
      await scoped(async () => {
        if (change === 'removed')
          await db.classEnrollment.updateMany({
            where: { userId: op.targetUserId },
            data: { removedAt: new Date() },
          });
        if (change === 'expired')
          await db.teachingClass.update({ where: { id: id('class') }, data: { expiresAt: new Date(1) } });
        if (change === 'disabled')
          await db.platformUser.update({
            where: { id: op.targetUserId },
            data: { status: 'disabled', accessBlockReasons: ['manual_disabled'] },
          });
        if (change === 'protected')
          await db.userRoleAssignment.create({
            data: {
              id: id('priv'),
              userId: op.targetUserId,
              roleId: 'role-platform-admin',
              scopeType: 'platform',
              scopeId: '',
            },
          });
        if (change === 'revoked')
          await db.userRoleAssignment.deleteMany({ where: { userId: id('teacher') } });
        if (change === 'unbound')
          await db.classTeacher.deleteMany({ where: { classId: id('class'), userId: id('teacher') } });
        if (change === 'directory_disabled') kc.identities.get(op.externalSubject!)!.enabled = false;
        if (change === 'directory_protected')
          kc.identities.get(op.externalSubject!)!.serviceAccountClientId = 'protected-service';
        if (change === 'directory_renamed') kc.identities.get(op.externalSubject!)!.username = 'changed-dir';
      });
      const w0 = writes();
      await expect(accounts.credential(request(), op.id, id('space-a'))).rejects.toThrow();
      await expect(accounts.passwordRecord(request(), op.targetUserId, id('space-a'))).rejects.toThrow();
      expect(writes()).toBe(w0);
    });

    it('executes active bulk password reset with cardinality/stale guards, concurrency, fault checkpoints, PG unresolved locks, pagination & D39 reads', async () => {
      kc.state.passwordPolicy = 'length(12) and digits(1) and upperCase(1) and lowerCase(1)';
      await scoped(async () => {
        await db.teachingClass.create({
          data: {
            id: id('other-class'),
            name: '其它班',
            code: id('other-code'),
            cloudWorkspaceId: id('space-a'),
            createdByUserId: id('outsider'),
            expiresAt: new Date('2099-01-01'),
            teachers: { create: { userId: id('outsider') } },
          },
        });
        for (const name of ['learner-a', 'learner-b', 'learner-c', 'outsider-learner']) {
          await seedTeachingUser(db, {
            id,
            name,
            issuer: issuer(),
            workspaceId: id('space-a'),
            roleId: 'role-learner',
            scopeType: 'platform',
            lifecycleType: 'class_managed',
            displayName: name,
            identities: kc.identities,
          });
          await db.classEnrollment.create({
            data: {
              id: id(`enr-${name}`),
              classId: id(name === 'outsider-learner' ? 'other-class' : 'class'),
              userId: id(name),
              username: name,
              normalizedUsername: name,
            },
          });
        }
      });

      const endpoint = '/admin/teaching/learner-password-resets';
      const mkBody = async (names = ['learner-a', 'learner-b'], opName = 'reset-batch') => ({
        operationId: id(opName),
        confirmPasswordReplacement: true,
        items: await scoped(() =>
          Promise.all(
            names.map(async (n) => {
              const u = await db.platformUser.findUniqueOrThrow({ where: { id: id(n) } });
              return {
                userId: u.id,
                expectedIdentityVersion: u.identitySyncVersion,
                expectedCredentialVersion: u.credentialVersion,
              };
            }),
          ),
        ),
      });
      const batchRows = (opName = 'reset-batch') =>
        scoped(() =>
          db.identityAccountOperation.findMany({
            where: { passwordResetBatchId: id(opName) },
            orderBy: { targetUserId: 'asc' },
          }),
        );

      // 1. Cardinality, missing confirmation & atomic stale/out-of-scope rejection
      const baseBody = await mkBody();
      for (const bad of [
        { ...baseBody, confirmPasswordReplacement: false },
        { ...baseBody, items: [] },
        { ...baseBody, items: Array.from({ length: 501 }, () => baseBody.items[0]) },
      ]) {
        expect((await postHttp(endpoint, bad)).status).toBe(400);
      }
      const staleBody = await mkBody(['learner-a', 'learner-b', 'learner-c', 'outsider-learner']);
      staleBody.items[1].expectedCredentialVersion++;
      staleBody.items[2].expectedIdentityVersion++;
      const staleRes = await postHttp(endpoint, staleBody);
      expect(staleRes.status).toBe(409);
      expect(staleRes.body.items.map((i: { userId: string }) => i.userId).sort()).toEqual(
        [id('learner-b'), id('learner-c'), id('outsider-learner')].sort(),
      );
      expect(kc.passwordWrites).toHaveLength(0);

      // 2. Deduplication, replay, PG unresolved trigger lock, concurrent worker execution, pagination, D39 reads & XLSX download
      const dupBody = { ...baseBody, items: [...baseBody.items, baseBody.items[0]] };
      const acc = await postHttp(endpoint, dupBody);
      expect([acc.status, acc.headers['cache-control']?.includes('no-store')]).toEqual([202, true]);
      await batches.create(request(), { ...baseBody, items: [...baseBody.items].reverse() }, id('space-a'));
      await expect(
        batches.create(request(), { ...baseBody, items: [baseBody.items[0]] }, id('space-a')),
      ).rejects.toThrow();

      // Unresolved PG trigger blocks transfer & privilege escalation
      await expect(
        scoped(() =>
          db.classEnrollment.update({
            where: { id: id('enr-learner-a') },
            data: { classId: id('other-class'), aliasVersion: { increment: 1 } },
          }),
        ),
      ).rejects.toThrow('Learner identity operation is unresolved');
      await expect(
        scoped(() =>
          db.userRoleAssignment.create({
            data: {
              id: id('prom-a'),
              userId: id('learner-a'),
              roleId: 'role-teacher',
              scopeType: 'workspace',
              scopeId: id('space-a'),
            },
          }),
        ),
      ).rejects.toThrow('Learner identity operation is unresolved');

      await Promise.all([
        run(),
        scoped(() => new TeachingImportsWorkerService(db, accounts, lifecycle).runOnce()),
      ]);
      const ops = await batchRows();
      expect(ops.every((o) => o.state === 'completed')).toBe(true);
      expect(kc.passwordWrites).toHaveLength(2);
      expect(kc.logoutSubjects.sort()).toEqual(ops.map((o) => o.externalSubject!).sort());

      const p1 = await getHttp(`${endpoint}/${id('reset-batch')}?page=1&pageSize=1`);
      expect([p1.status, p1.body.total, p1.body.page, p1.body.pageSize]).toEqual([200, 2, 1, 1]);
      expect(
        (await accounts.list(request(), { userId: id('learner-a') }, id('space-a'))).items[0],
      ).toMatchObject({ passwordResetBatchId: id('reset-batch') });
      const opIds = ops.map((o) => o.id);
      const saved = await batches.passwordRecords(
        request('copartner'),
        id('reset-batch'),
        { operationIds: opIds },
        id('space-a'),
      );
      expect(saved.items).toHaveLength(2);
      const dl = await postBin(
        `${endpoint}/${id('reset-batch')}/password-records.xlsx`,
        { operationIds: opIds },
        'copartner',
      );
      expect(dl.status).toBe(200);
      const dlXml = Object.values(await unzipBuffer(dl.body)).join('\n');
      expect(dlXml).toContain('inlineStr');
      expect(dlXml).not.toContain('<f>');
      for (const actor of ['learner-a', 'outsider']) {
        expect([403, 404]).toContain((await getHttp(`${endpoint}/${id('reset-batch')}`, actor)).status);
      }

      // 3. Independent success/reject/disconnect outcomes, logout resume, expired material regeneration, transfer filter & reset-only permission
      kc.resetModes.set(id('subject-learner-a'), 'reject');
      kc.resetModes.set(id('subject-learner-b'), 'disconnect');
      kc.logoutFailures.add(id('subject-learner-c'));
      await batches.create(
        request(),
        await mkBody(['learner-a', 'learner-b', 'learner-c'], 'mixed-batch'),
        id('space-a'),
      );
      await run();
      const mixed = await batchRows('mixed-batch');
      expect(mixed.find((r) => r.targetUserId === id('learner-a'))?.state).toBe('failed');
      expect(mixed.find((r) => r.targetUserId === id('learner-b'))?.stage).toBe('reset_password_requested');
      const cOp = mixed.find((r) => r.targetUserId === id('learner-c'))!;
      expect(cOp).toMatchObject({ state: 'pending', stage: 'password_updated' });
      await expect(
        lifecycle.retry(request(), mixed.find((r) => r.targetUserId === id('learner-b'))!.id, id('space-a')),
      ).rejects.toThrow();
      kc.logoutFailures.clear();
      expect((await lifecycle.retry(request(), cOp.id, id('space-a'))).state).toBe('completed');
      expect(
        (
          await batches.passwordRecords(
            request(),
            id('mixed-batch'),
            { operationIds: [cOp.id] },
            id('space-a'),
          )
        ).items[0].password,
      ).toBeTruthy();

      // Transfer filters learner-c out of batch results with hasUnavailableItems=true
      const src = await scoped(() => db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } }));
      const dst = await scoped(() =>
        db.teachingClass.findUniqueOrThrow({ where: { id: id('other-class') } }),
      );
      await module
        .get(TeachingClassService)
        .transferLearner(
          request('admin').adminUser,
          src.id,
          id('learner-c'),
          {
            targetClassId: dst.id,
            username: 'learner-c',
            expectedVersion: src.lifecycleVersion,
            targetExpectedVersion: dst.lifecycleVersion,
          },
          id('space-a'),
          request('admin'),
        );
      expect((await batches.get(request(), id('mixed-batch'), {}, id('space-a'))).hasUnavailableItems).toBe(
        true,
      );

      // Expired queued material requires explicit resetExpiredCredential: true
      kc.resetModes.clear();
      await batches.create(request(), await mkBody(['learner-a'], 'exp-batch'), id('space-a'));
      const expRow = (await batchRows('exp-batch'))[0];
      await scoped(() =>
        db.identityAccountOperation.update({
          where: { id: expRow.id },
          data: { credentialMaterialExpiresAt: new Date(Date.now() - 1000) },
        }),
      );
      await run();
      const expOp = await operation(expRow.id);
      expect(expOp.errorCode).toBe('CREDENTIAL_MATERIAL_EXPIRED');
      await expect(
        lifecycle.reconcile(
          request(),
          expOp.id,
          { expectedUpdatedAt: expOp.updatedAt.toISOString() },
          id('space-a'),
        ),
      ).rejects.toThrow();
      expect(
        (
          await lifecycle.reconcile(
            request(),
            expOp.id,
            { expectedUpdatedAt: expOp.updatedAt.toISOString(), resetExpiredCredential: true },
            id('space-a'),
          )
        ).state,
      ).toBe('completed');

      // Reset-only permission without class.manage works on disabled learner too
      await scoped(() =>
        db.platformUser.update({
          where: { id: id('learner-a') },
          data: { status: 'disabled', accessBlockReasons: ['manual'] },
        }),
      );
      kc.identities.get(id('subject-learner-a'))!.enabled = false;
      await teacherPermissions(['teaching.learner.reset_password']);
      await batches.create(request(), await mkBody(['learner-a'], 'dis-batch'), id('space-a'));
      await run();
      const disOp = (await batchRows('dis-batch'))[0];
      expect(disOp.state).toBe('completed');
      await expect(
        batches.passwordRecords(request(), id('dis-batch'), { operationIds: [disOp.id] }, id('space-a')),
      ).rejects.toThrow();
    });
  },
);
