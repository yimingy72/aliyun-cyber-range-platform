import { randomUUID } from 'node:crypto';
import { HttpException, type INestApplication, ServiceUnavailableException } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';

import { PrismaService } from '../src/database/prisma.service';
import {
  IdentityDirectoryValidation,
  KeycloakAccountProvisioner,
} from '../src/identity/keycloak-account-provisioner';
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
import { textWorkbook } from '../src/teaching/text-workbook';
import { createGate } from './support/aliyun-harness';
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
  withDeferredRejectTrigger,
} from './support/postgres-teaching-harness';

jest.setTimeout(60000);
const databaseUrl = process.env.R12_TEST_DATABASE_URL;

(databaseUrl ? describe : describe.skip)(
  'R1.2 durable imports & R1.1 preview against isolated PostgreSQL',
  () => {
    let db: PrismaService,
      module: TestingModule,
      app: INestApplication,
      prefix: string,
      closeSuite: () => Promise<void>;
    let imports: TeachingDurableImportsService,
      preview: TeachingImportPreviewService,
      accounts: TeachingLearnerAccountsService;
    let legacy: TeachingLegacyImportReconciliationService, recovery: TeachingImportCredentialRecoveryService;
    let classes: TeachingClassService,
      worker: TeachingImportsWorkerService,
      directory: KeycloakAccountProvisioner;
    let kc: Awaited<ReturnType<typeof bootR12KeycloakSuite>>['kc'];
    const id = (name: string) => `${prefix}-${name}`;
    const request = (name = 'teacher') => makeTeachingRequest(id, name);
    const issuer = () => kc.issuer;
    const { scoped, operation, storedBatch, detail, input, confirm, run, retry, drain } =
      createR12ImportHelpers({
        getDb: () => db,
        id,
        request,
        getImports: () => imports,
        getWorker: () => worker,
      });
    const createCount = () => kc.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/users')).length;
    const { getHttp, postHttp } = createTeachingHttpClient(() => app, id);
    const uploadPreview = (
      body: { filename: string; contentBase64: string },
      actor = 'teacher',
      className = 'class',
      ws = 'space-a',
    ) => postHttp(`/admin/teaching/classes/${id(className)}/imports/preview`, body, actor, ws);
    const postPreview = (
      csv = '用户名,初始密码\n新学员,  Aa1!  ',
      actor = 'teacher',
      className = 'class',
      ws = 'space-a',
    ) =>
      uploadPreview(
        { filename: 'students.csv', contentBase64: Buffer.from(csv).toString('base64') },
        actor,
        className,
        ws,
      );
    const releaseHeld = (
      res: { statusCode: number; end: (s: string) => void },
      statusCode: number,
      body = '{}',
    ) => {
      res.statusCode = statusCode;
      res.end(body);
    };

    const legacyFixture = async (identityVersion = 1, stableTarget = true, suffix = '') =>
      scoped(async () => {
        const s = suffix ? `-${suffix}` : '',
          subject = id(`legacy-subject${s}`),
          targetUserId = stableTarget ? id(`legacy-target${s}`) : null;
        kc.identities.set(subject, {
          id: subject,
          username: learnerTechnicalUsername(targetUserId ?? id(`unproven${s}`)),
          firstName: '历史学员',
          enabled: true,
        });
        await db.importBatch.create({
          data: {
            id: id(`legacy${s}`),
            identityVersion,
            actorUserId: id('teacher'),
            cloudWorkspaceId: id('space-a'),
            rows: {
              create: {
                id: id(`legacy-row${s}`),
                operationKey: id(`legacy-key${s}`),
                lineNumber: 2,
                username: '历史学员',
                displayName: '历史学员',
                classId: id('class'),
                action: 'create',
                status: 'pending',
                externalSubject: subject,
                platformUserId: targetUserId,
              },
            },
          },
        });
        await db.identityProvisioning.create({
          data: {
            id: id(`legacy-prov${s}`),
            operationKey: id(`legacy-key${s}`),
            username: '历史学员',
            externalSubject: subject,
            platformUserId: targetUserId,
            phase: 'identity_unconfirmed',
          },
        });
        return {
          subject,
          targetUserId,
          batchId: id(`legacy${s}`),
          opKey: id(`legacy-key${s}`),
          rowId: id(`legacy-row${s}`),
        };
      });

    beforeAll(async () => {
      const s = await bootR12KeycloakSuite({
        databaseUrl: databaseUrl!,
        label: 'R1.2 durable import test',
        id,
        rejectInactiveSubject: true,
        controllers: [
          TeachingDurableImportsController,
          TeachingImportCredentialRecoveryController,
          TeachingImportPreviewController,
        ],
        providers: [
          TeachingClassService,
          TeachingLearnerAccountsService,
          TeachingLearnerLifecycleService,
          TeachingImportPreviewService,
          TeachingDurableImportsService,
          TeachingImportsWorkerService,
          TeachingLegacyImportReconciliationService,
          TeachingImportCredentialRecoveryService,
        ],
      });
      ({ db, module, app, kc, directory, close: closeSuite } = s);
      imports = module.get(TeachingDurableImportsService);
      preview = module.get(TeachingImportPreviewService);
      accounts = module.get(TeachingLearnerAccountsService);
      legacy = module.get(TeachingLegacyImportReconciliationService);
      recovery = module.get(TeachingImportCredentialRecoveryService);
      classes = module.get(TeachingClassService);
      worker = module.get(TeachingImportsWorkerService);
    });

    beforeEach(async () =>
      scoped(async () => {
        prefix = `r12-${randomUUID().slice(0, 12)}`;
        kc.reset();
        await seedR12WorkspacesAndClass(db, { id, issuer: issuer(), identities: kc.identities });
      }),
    );
    afterEach(async () =>
      scoped(async () => {
        jest.useRealTimers();
        jest.restoreAllMocks();
        kc.closeHeld();
        await cleanupR12ImportData(db, prefix);
      }),
    );
    afterAll(async () => {
      await closeSuite?.();
    });

    it('accepts durably before directory writes, deduplicates concurrent confirms/workers, blocks class deletion, skips reupload & protects CSV/XLSX', async () => {
      const payload = await input(['学员甲', '学员乙'], '=中文🔐  +密碼123!');
      const attempts = await Promise.allSettled([
        imports.confirm(request(), id('class'), payload, id('space-a')),
        imports.confirm(request(), id('class'), payload, id('space-a')),
      ]);
      expect(attempts.some((a) => a.status === 'fulfilled')).toBe(true);
      expect(createCount()).toBe(0);
      await expect(
        imports.confirm(
          request(),
          id('class'),
          {
            ...payload,
            contentBase64: Buffer.from('用户名,初始密码\n其他,').toString('base64'),
            createLineNumbers: [2],
          },
          id('space-a'),
        ),
      ).rejects.toThrow();
      await expect(
        classes.remove(request().adminUser, id('class'), id('space-a'), request()),
      ).rejects.toThrow();

      const beforeVer = payload.expectedVersion;
      const otherWorker = new TeachingImportsWorkerService(
        db,
        accounts,
        module.get(TeachingLearnerLifecycleService),
      );
      await Promise.all([run(), scoped(() => otherWorker.runOnce()), run()]);
      await drain();
      expect(createCount()).toBe(2);
      expect((await detail()).summary).toMatchObject({
        created: 2,
        pending: 0,
        failed: 0,
        credentialAvailable: 2,
      });
      expect(
        (await scoped(() => db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } })))
          .lifecycleVersion,
      ).toBeGreaterThan(beforeVer);
      const stored = await storedBatch();
      await expect(
        accounts.retry(request(), stored.rows[0].identityOperationId!, id('space-a')),
      ).rejects.toThrow();
      await retry();
      await drain();
      expect(createCount()).toBe(2);

      // D39 co-teacher/admin password reads, outsider denial, repeatable XLSX text & formula escaping, CSV safety
      const opIds = stored.rows.map((r) => r.identityOperationId!);
      const saved = await imports.passwordRecords(
        request(),
        id('batch'),
        { operationIds: opIds },
        id('space-a'),
      );
      for (const actor of ['copartner', 'admin'])
        expect(
          await imports.passwordRecords(request(actor), id('batch'), { operationIds: opIds }, id('space-a')),
        ).toEqual(saved);
      await expect(
        imports.passwordRecords(request('outsider'), id('batch'), { operationIds: opIds }, id('space-a')),
      ).rejects.toThrow();
      const xlsx1 = await imports.credentials(request(), id('batch'), { operationIds: opIds }, id('space-a'));
      expect((await unzipBuffer(xlsx1))['xl/worksheets/sheet1.xml']).toContain('=中文🔐  +密碼123!');
      expect((await unzipBuffer(xlsx1))['xl/worksheets/sheet1.xml']).not.toMatch(/<f[ >]/);
      expect(
        await imports.credentials(request(), id('batch'), { operationIds: opIds }, id('space-a')),
      ).toEqual(xlsx1);

      await scoped(() =>
        db.teachingClass.update({ where: { id: id('class') }, data: { name: '=HYPERLINK("bad")' } }),
      );
      const csv = await imports.result(request(), id('batch'), id('space-a'));
      expect(csv).toContain("'=HYPERLINK");
      expect(csv).not.toMatch(/密碼123|r12-directory-secret/);

      // Reupload skips enrolled & creates only new; completed password stays readable past material TTL; audit rollback keeps repeatable
      const reup = {
        ...(await input(['学员甲', '学员乙', '补建学员'], 'NewlyImported!123', 'reupload')),
        createLineNumbers: [4],
        skipLineNumbers: [2, 3],
      };
      await imports.confirm(request(), id('class'), reup, id('space-a'));
      await drain();
      expect((await detail('teacher', reup.operationId)).summary).toMatchObject({
        skipped: 2,
        created: 1,
        failed: 0,
      });
      expect(createCount()).toBe(3);

      const op0 = await operation(opIds[0]);
      jest.useFakeTimers({ now: op0.credentialMaterialExpiresAt!.getTime() + 1, ...FAKE_TIMER_REAL_IO });
      try {
        expect(
          (await imports.passwordRecords(request(), id('batch'), { operationIds: [op0.id] }, id('space-a')))
            .items[0].password,
        ).toBe('=中文🔐  +密碼123!');
      } finally {
        jest.useRealTimers();
      }

      await withDeferredRejectTrigger(
        db,
        {
          name: id('reject-audit'),
          table: 'PlatformAuditEvent',
          conditionSql: `NEW.action = 'teaching_import_passwords_download'`,
          errorMessage: 'controlled export audit failure',
        },
        async () => {
          await expect(
            imports.credentials(request(), id('batch'), { operationIds: [op0.id] }, id('space-a')),
          ).rejects.toThrow('controlled export audit failure');
        },
      );
      expect(
        Buffer.isBuffer(
          await imports.credentials(request(), id('batch'), { operationIds: [op0.id] }, id('space-a')),
        ),
      ).toBe(true);
    });

    it('handles HTTP 202 no-store, pagination (60 rows), stop/lease fencing, deferred commit rollback, validation renew, expired material & recovery history', async () => {
      // 1. HTTP 202 + no-store + outsider hidden + repeatable credentials
      const httpPayload = await input(['HTTP学员'], 'HttpSecret!123', 'http-batch');
      const acc = await postHttp(`/admin/teaching/classes/${id('class')}/imports`, httpPayload);
      expect([acc.status, acc.headers['cache-control']]).toEqual([202, 'no-store']);
      expect([403, 404]).toContain(
        (await getHttp(`/admin/teaching/imports/${id('http-batch')}`, 'outsider')).status,
      );
      await drain();
      const resCsv = await getHttp(`/admin/teaching/imports/${id('http-batch')}/result`);
      expect(resCsv.status).toBe(200);
      expect(resCsv.text).not.toContain('HttpSecret!123');
      const httpOpId = (await storedBatch(id('http-batch'))).rows[0].identityOperationId!;
      const cred1 = await postHttp(`/admin/teaching/imports/${id('http-batch')}/credentials`, {
        operationIds: [httpOpId],
      });
      const cred2 = await postHttp(`/admin/teaching/imports/${id('http-batch')}/credentials`, {
        operationIds: [httpOpId],
      });
      expect([cred1.status, cred2.status, cred1.headers['cache-control']]).toEqual([200, 200, 'no-store']);

      // 2. Legacy recovery endpoints return 410/404; historical recovery read/stop/retry works
      const httpRow = (await storedBatch(id('http-batch'))).rows[0];
      const httpOp = await operation(httpOpId);
      const recPayload = {
        operationId: id('new-rec'),
        mode: 'delivery_lost' as const,
        confirmPasswordReplacement: true,
        items: [
          {
            rowId: httpRow.id,
            sourceOperationId: httpOp.id,
            expectedCredentialVersion: httpOp.credentialVersion!,
            expectedIdentityVersion: 0,
          },
        ],
      };
      await expect(
        recovery.create(request(), id('http-batch'), recPayload, id('space-a')),
      ).rejects.toMatchObject({ status: 410, response: { code: 'CREDENTIAL_RECOVERY_REMOVED' } });
      await scoped(async () => {
        await db.identityAccountOperation.create({
          data: {
            id: id('hist-reset'),
            actorUserId: id('teacher'),
            targetUserId: httpOp.targetUserId,
            type: 'learner_password',
            state: 'preparing',
            stage: 'awaiting_validation',
            issuer: issuer(),
            externalSubject: httpOp.externalSubject,
            requestHash: 'hist-reset',
            requestData: { classId: id('class') },
          },
        });
        await db.importCredentialRecovery.create({
          data: {
            id: id('hist-rec'),
            batchId: id('http-batch'),
            actorUserId: id('teacher'),
            requestHash: 'hist',
            rows: { create: { operationId: id('hist-reset'), importRowId: httpRow.id } },
          },
        });
      });
      const histPath = `/admin/teaching/imports/${id('http-batch')}/credential-recoveries`;
      await getHttp(histPath).expect(200);
      await postHttp(`${histPath}/${id('hist-rec')}/stop`).expect(201);
      expect((await operation(id('hist-reset'))).state).toBe('superseded');

      // 3. Deferred PG commit failure resumes same externalSubject without second create
      await confirm(['提交故障'], '', 'commit-fail');
      const cfRow = (await storedBatch(id('commit-fail'))).rows[0];
      const cBefore = createCount();
      await withDeferredRejectTrigger(
        db,
        {
          name: id('reject-commit'),
          table: 'PlatformUser',
          conditionSql: `NEW.id = '${cfRow.platformUserId}'`,
          errorMessage: 'R12 controlled commit failure',
        },
        async () => {
          await run();
          expect((await operation(cfRow.identityOperationId!)).externalSubject).toBeTruthy();
          expect(
            await scoped(() => db.platformUser.findUnique({ where: { id: cfRow.platformUserId! } })),
          ).toBeNull();
        },
      );
      await retry('teacher', id('commit-fail'));
      await drain();
      expect((await operation(cfRow.identityOperationId!)).state).toBe('completed');
      expect(createCount()).toBe(cBefore + 1);

      // 4. Bulk confirmation commit rollback leaves zero rows/ops/audits
      await withDeferredRejectTrigger(
        db,
        {
          name: id('reject-bulk'),
          table: 'ImportRow',
          conditionSql: `NEW."batchId" = '${id('bulk-rb')}'`,
          errorMessage: 'R12 bulk failure',
        },
        async () => {
          await expect(confirm(['事务甲', '事务乙'], '', 'bulk-rb')).rejects.toThrow();
          expect((await storedBatch(id('bulk-rb'))).confirmationState).toBe('rejected');
          expect((await storedBatch(id('bulk-rb'))).rows).toHaveLength(0);
        },
      );

      // 5. Stop keeps inflight create & stops remaining; expired lease fences old execution
      await confirm(['在途甲', '在途乙'], '', 'stop-batch');
      kc.state.createMode = 'hold';
      const g1 = createGate();
      kc.state.enteredCreate = g1.release;
      const run1 = run();
      await g1.promise;
      const stopP = imports.stop(
        request(),
        id('stop-batch'),
        { expectedRevision: (await detail('teacher', id('stop-batch'))).revision },
        id('space-a'),
      );
      kc.state.createMode = 'normal';
      releaseHeld(kc.state.heldResponse!, 201);
      await Promise.all([stopP, run1]);
      await drain();
      expect((await detail('teacher', id('stop-batch'))).summary).toMatchObject({ created: 1, stopped: 1 });

      await confirm(['租约过期'], '', 'lease-batch');
      kc.state.createMode = 'hold';
      const g2 = createGate();
      kc.state.enteredCreate = g2.release;
      const oldRun = run();
      await g2.promise;
      const lOpId = (await storedBatch(id('lease-batch'))).rows[0].identityOperationId!;
      await scoped(() =>
        db.identityAccountOperation.update({
          where: { id: lOpId },
          data: { executionToken: 'newer-tok', leaseExpiresAt: new Date(1) },
        }),
      );
      kc.state.createMode = 'normal';
      releaseHeld(kc.state.heldResponse!, 201);
      await oldRun;
      expect((await operation(lOpId)).executionToken).toBe('newer-tok');
      await drain();
      expect((await operation(lOpId)).state).toBe('completed');

      // 6. Renew validation failure, renew queued & expired execution material, 60-row pagination
      await confirm(['策略失败'], '', 'rej-batch');
      kc.state.createMode = 'reject';
      await run();
      const rejRow = (await storedBatch(id('rej-batch'))).rows[0],
        rejOp = await operation(rejRow.identityOperationId!);
      expect(rejOp.state).toBe('failed');
      kc.state.createMode = 'normal';
      await imports.renewCredential(
        request(),
        id('rej-batch'),
        rejRow.id,
        { expectedUpdatedAt: rejOp.updatedAt.toISOString(), password: 'CorrectedPolicy!123' },
        id('space-a'),
      );
      await retry('teacher', id('rej-batch'));
      await drain();
      expect((await operation(rejOp.id)).state).toBe('completed');

      await confirm(['排队过期'], '', 'exp-batch');
      const expRow = (await storedBatch(id('exp-batch'))).rows[0];
      await scoped(() =>
        db.identityAccountOperation.update({
          where: { id: expRow.identityOperationId! },
          data: {
            credentialExpiresAt: new Date(1),
            credentialMaterialExpiresAt: new Date(1),
            encryptedCredential: null,
          },
        }),
      );
      await run();
      const expOp = await operation(expRow.identityOperationId!);
      expect(expOp.state).toBe('pending');
      await imports.renewCredential(
        request('admin'),
        id('exp-batch'),
        expRow.id,
        { expectedUpdatedAt: expOp.updatedAt.toISOString(), password: 'RecoveredQueued!123' },
        id('space-a'),
      );
      await drain();
      expect(
        (
          await imports.passwordRecords(
            request('admin'),
            id('exp-batch'),
            { operationIds: [expOp.id] },
            id('space-a'),
          )
        ).items[0].password,
      ).toBe('RecoveredQueued!123');

      await confirm(
        Array.from({ length: 60 }, (_, i) => `长名单${String(i).padStart(3, '0')}`),
        '',
        'long-batch',
      );
      const p2 = await imports.detail(
        request(),
        id('long-batch'),
        { page: '2', pageSize: '25' },
        id('space-a'),
      );
      expect([p2.summary.total, p2.items![0].lineNumber]).toEqual([60, 27]);
      await drain(3);
      expect((await detail('teacher', id('long-batch'))).summary.created).toBe(60);
    });

    it.each(['revoke', 'disable', 'expire', 'workspace'] as const)(
      'retains accepted child operations when %s prevents directory writes',
      async (change) => {
        await confirm(['待执行学员']);
        const accepted = await storedBatch();
        await scoped(async () => {
          if (change === 'revoke')
            await db.userRoleAssignment.update({
              where: { id: id('grant-teacher') },
              data: { status: 'revoked' },
            });
          if (change === 'disable')
            await db.platformUser.update({ where: { id: id('teacher') }, data: { status: 'disabled' } });
          if (change === 'expire')
            await db.teachingClass.update({ where: { id: id('class') }, data: { expiresAt: new Date(1) } });
          if (change === 'workspace') {
            await expect(
              db.platformUser.update({
                where: { id: id('teacher') },
                data: { cloudWorkspaceId: id('space-b') },
              }),
            ).rejects.toThrow('Teaching workspace binding is immutable');
            await db.workspaceMembership.deleteMany({
              where: { userId: id('teacher'), cloudWorkspaceId: id('space-a') },
            });
          }
        });
        await drain();
        expect(createCount()).toBe(0);
        expect((await operation(accepted.rows[0].identityOperationId!)).state).not.toBe('completed');
        expect((await detail('admin')).items!).toHaveLength(1);
      },
    );

    it.each(['unavailable', 'disconnect', 'no-subject'] as const)(
      'does not repost uncertain %s creation and requires exact subject reconciliation',
      async (mode) => {
        await confirm(['未知学员']);
        kc.state.createMode = mode;
        await run();
        const row = (await storedBatch()).rows[0];
        const unk = await operation(row.identityOperationId!);
        expect(unk.state).toBe('identity_unconfirmed');
        kc.state.createMode = 'normal';
        await retry('admin');
        await drain();
        expect(createCount()).toBe(1);
        if (mode === 'disconnect') {
          const orig = [...kc.identities.values()].find((i) => i.username === kc.createdInputs[0].username)!;
          await expect(
            accounts.reconcile(
              request('admin'),
              unk.id,
              { subject: id('subject-admin'), expectedUpdatedAt: unk.updatedAt.toISOString() },
              id('space-a'),
            ),
          ).rejects.toThrow();
          orig.serviceAccountClientId = 'protected-service';
          await expect(
            accounts.reconcile(
              request('admin'),
              unk.id,
              { subject: orig.id, expectedUpdatedAt: unk.updatedAt.toISOString() },
              id('space-a'),
            ),
          ).rejects.toThrow();
          delete orig.serviceAccountClientId;
          await accounts.reconcile(
            request('admin'),
            unk.id,
            { subject: orig.id, expectedUpdatedAt: unk.updatedAt.toISOString() },
            id('space-a'),
          );
          await drain();
          expect((await operation(unk.id)).state).toBe('completed');
          expect(createCount()).toBe(1);
        }
      },
    );

    it.each(['promotion', 'disabled', 'cleared', 'directory-protected', 'moved-class'] as const)(
      'rejects password export when selected learner becomes %s',
      async (change) => {
        await confirm();
        await drain();
        const rows = (await storedBatch()).rows;
        const victim = rows[1];
        const op = await operation(victim.identityOperationId!);
        await scoped(async () => {
          if (change === 'promotion')
            await db.userRoleAssignment.create({
              data: {
                id: randomUUID(),
                userId: victim.platformUserId!,
                roleId: 'role-platform-admin',
                scopeType: 'platform',
                scopeId: '',
              },
            });
          if (change === 'disabled')
            await db.platformUser.update({
              where: { id: victim.platformUserId! },
              data: { status: 'disabled' },
            });
          if (change === 'cleared')
            await db.identityAccountOperation.update({
              where: { id: op.id },
              data: { savedEncryptedCredential: null },
            });
          if (change === 'directory-protected')
            kc.identities.get(op.externalSubject!)!.serviceAccountClientId = 'protected-service';
          if (change === 'moved-class') {
            await db.teachingClass.create({
              data: {
                id: id('moved-c'),
                name: '转入班',
                cloudWorkspaceId: id('space-a'),
                createdByUserId: id('teacher'),
                expiresAt: new Date('2099-01-01'),
                teachers: { create: { userId: id('teacher') } },
              },
            });
            const src = await db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } });
            const dst = await db.teachingClass.findUniqueOrThrow({ where: { id: id('moved-c') } });
            await classes.transferLearner(
              request().adminUser,
              src.id,
              victim.platformUserId!,
              {
                targetClassId: dst.id,
                expectedVersion: src.lifecycleVersion,
                targetExpectedVersion: dst.lifecycleVersion,
              },
              id('space-a'),
              request(),
            );
          }
        });
        await expect(
          imports.credentials(
            request(),
            id('batch'),
            { operationIds: rows.map((r) => r.identityOperationId!) },
            id('space-a'),
          ),
        ).rejects.toMatchObject({
          response: { code: 'PASSWORD_SELECTION_CHANGED', invalidRowIds: [victim.id] },
        });
      },
    );

    it('covers policy generation, confirmation lease/rejection/stop, legacy v0/v1 reconciliation, racing reservations, inflight revoke & out-of-class receipts', async () => {
      // 1. Policy-compliant generation & impossible policy rejection
      kc.state.passwordPolicy =
        'length(12) and maxLength(12) and digits(4) and lowerCase(3) and upperCase(3) and specialChars(2)';
      await confirm(['规则甲', '规则乙'], '', 'pol-ok');
      await drain();
      expect(new Set(kc.createdInputs.map((v) => v.credentials[0].value)).size).toBe(2);
      for (const p of kc.createdInputs.map((v) => v.credentials[0].value)) expect(p.length).toBe(12);
      kc.state.passwordPolicy = 'length(12) and maxLength(8)';
      await expect(confirm(['无法生成'], '', 'pol-bad')).rejects.toBeInstanceOf(HttpException);
      kc.state.passwordPolicy = '';

      // 2. Confirmation lease fencing, terminal rejection & stop during confirming
      const leasePayload = await input(['租约验证'], '', 'conf-lease');
      kc.state.policyReadCount = 0;
      kc.state.policyFault = true;
      const g3 = createGate();
      kc.state.enterPolicy = g3.release;
      const c1 = imports.confirm(request(), id('class'), leasePayload, id('space-a')).catch((e) => e);
      await g3.promise;
      await scoped(() =>
        db.importBatch.update({
          where: { id: id('conf-lease') },
          data: { confirmationLeaseExpiresAt: new Date(1) },
        }),
      );
      kc.state.policyFault = false;
      expect((await imports.confirm(request(), id('class'), leasePayload, id('space-a'))).id).toBe(
        id('conf-lease'),
      );
      releaseHeld(kc.state.heldPolicyResponse!, 200, JSON.stringify({ realm: 'r12', passwordPolicy: '' }));
      await c1;
      expect((await storedBatch(id('conf-lease'))).rows).toHaveLength(1);

      kc.state.policyFault = true;
      kc.state.policyReadCount = 1;
      await expect(confirm(['拒绝终端'], '', 'conf-rej')).rejects.toBeInstanceOf(HttpException);
      kc.state.policyFault = false;
      await expect(confirm(['拒绝终端'], '', 'conf-rej')).rejects.toBeInstanceOf(HttpException);
      expect((await storedBatch(id('conf-rej'))).confirmationState).toBe('rejected');

      kc.state.policyReadCount = 0;
      kc.state.policyFault = true;
      const g4 = createGate();
      kc.state.enterPolicy = g4.release;
      const c2 = confirm(['停止验证'], '', 'conf-stop').catch((e) => e);
      await g4.promise;
      await imports.stop(
        request(),
        id('conf-stop'),
        { expectedRevision: (await detail('teacher', id('conf-stop'))).revision },
        id('space-a'),
      );
      kc.state.policyFault = false;
      releaseHeld(kc.state.heldPolicyResponse!, 200, JSON.stringify({ realm: 'r12', passwordPolicy: '' }));
      expect([
        (await c2) instanceof HttpException,
        (await storedBatch(id('conf-stop'))).confirmationState,
      ]).toEqual([true, 'rejected']);

      // 3. Legacy v1 reconcile + v0 blocked + protected refused + scope/snapshot checks
      const leg1 = await legacyFixture(1, true, 'v1');
      const legBefore = await legacy.detail(request('admin'), leg1.batchId, leg1.opKey, id('space-a'));
      await expect(legacy.detail(request(), leg1.batchId, leg1.opKey, id('space-a'))).rejects.toThrow();
      await expect(
        legacy.reconcile(
          request('admin'),
          leg1.batchId,
          leg1.opKey,
          {
            expectedSnapshot: legBefore.expectedSnapshot,
            subject: leg1.subject,
            issuer: 'http://foreign.invalid',
          },
          id('space-a'),
        ),
      ).rejects.toThrow();
      kc.identities.get(leg1.subject)!.serviceAccountClientId = 'protected';
      await expect(
        legacy.reconcile(
          request('admin'),
          leg1.batchId,
          leg1.opKey,
          { expectedSnapshot: legBefore.expectedSnapshot, subject: leg1.subject, issuer: issuer() },
          id('space-a'),
        ),
      ).rejects.toThrow();
      delete kc.identities.get(leg1.subject)!.serviceAccountClientId;
      expect(
        (
          await legacy.reconcile(
            request('admin'),
            leg1.batchId,
            leg1.opKey,
            { expectedSnapshot: legBefore.expectedSnapshot, subject: leg1.subject, issuer: issuer() },
            id('space-a'),
          )
        ).status,
      ).toBe('completed');

      const leg0 = await legacyFixture(0, false, 'v0');
      const v0View = await legacy.detail(request('admin'), leg0.batchId, leg0.opKey, id('space-a'));
      expect(v0View.allowedActions.reconcile).toBe(false);
      expect(
        (
          await preview.preview(
            request(),
            id('class'),
            {
              filename: 'students.csv',
              contentBase64: Buffer.from('用户名,初始密码\n历史学员,').toString('base64'),
            },
            id('space-a'),
          )
        ).rows[0].outcome,
      ).toBe('review');

      // 4. Racing reservation recheck, inflight revoke recovery, and out-of-class receipt redaction
      kc.state.policyReadCount = 0;
      kc.state.onPolicyRead = async (count) => {
        if (count !== 2) return;
        await scoped(() =>
          db.identityAccountOperation.create({
            data: {
              id: id('race-op'),
              actorUserId: id('teacher'),
              targetUserId: id('race-target'),
              type: 'learner_create',
              requestHash: 'race',
              requestData: { classId: id('class'), normalizedUsername: '预检竞争' },
              issuer: issuer(),
              state: 'queued',
            },
          }),
        );
      };
      await expect(confirm(['预检竞争'], '', 'race-batch')).rejects.toMatchObject({
        response: { code: 'IMPORT_RECHECK_REQUIRED' },
      });
      kc.state.onPolicyRead = undefined;

      await confirm(['离班历史'], 'OutPass!123', 'out-batch');
      await drain();
      const outRow = (await storedBatch(id('out-batch'))).rows[0];
      await scoped(() =>
        db.teachingClass.create({
          data: {
            id: id('foreign-class'),
            name: '他班',
            cloudWorkspaceId: id('space-a'),
            createdByUserId: id('outsider'),
            expiresAt: new Date('2099-01-01'),
            teachers: { create: { userId: id('outsider') } },
          },
        }),
      );
      const srcC = await scoped(() => db.teachingClass.findUniqueOrThrow({ where: { id: id('class') } }));
      const dstC = await scoped(() =>
        db.teachingClass.findUniqueOrThrow({ where: { id: id('foreign-class') } }),
      );
      await classes.transferLearner(
        request('admin').adminUser,
        srcC.id,
        outRow.platformUserId!,
        {
          targetClassId: dstC.id,
          expectedVersion: srcC.lifecycleVersion,
          targetExpectedVersion: dstC.lifecycleVersion,
        },
        id('space-a'),
        request('admin'),
      );
      await scoped(() =>
        db.platformUser.update({
          where: { id: outRow.platformUserId! },
          data: { status: 'disabled', accessBlockReasons: ['manual_disabled'] },
        }),
      );
      expect((await detail('teacher', id('out-batch'))).items![0]).toMatchObject({
        accountState: 'out_of_class',
        credentialAvailable: false,
      });
      expect(await imports.result(request(), id('out-batch'), id('space-a'))).toContain('已离开本班');
      await expect(
        imports.credentials(
          request(),
          id('out-batch'),
          { operationIds: [outRow.identityOperationId!] },
          id('space-a'),
        ),
      ).rejects.toThrow();

      // Inflight teacher revocation preserves receipt for admin resume
      await confirm(['在途撤权'], '', 'rev-batch');
      const revRow = (await storedBatch(id('rev-batch'))).rows[0];
      kc.state.onIdentityRead = async () => {
        await scoped(() =>
          db.userRoleAssignment.update({ where: { id: id('grant-teacher') }, data: { status: 'revoked' } }),
        );
      };
      await run();
      kc.state.onIdentityRead = undefined;
      expect((await operation(revRow.identityOperationId!)).externalSubject).toBeTruthy();
      await retry('admin', id('rev-batch'));
      await drain();
      expect((await operation(revRow.identityOperationId!)).state).toBe('completed');
    });

    it.each(['stopped', 'unknown', 'known_failed'] as const)(
      'uses the actual v2 child outcome %s when previewing the original username again',
      async (outcome) => {
        const payload = await input(['重新导入']);
        await imports.confirm(request(), id('class'), payload, id('space-a'));
        if (outcome === 'stopped') {
          await imports.stop(
            request(),
            id('batch'),
            { expectedRevision: (await detail()).revision },
            id('space-a'),
          );
        } else {
          kc.state.createMode = outcome === 'unknown' ? 'unavailable' : 'reject';
          await run();
        }
        const originalRow = (await storedBatch()).rows[0];
        expect(originalRow.status).toBe('pending');
        const op = await operation(originalRow.identityOperationId!);
        expect(op.state).toBe(
          outcome === 'stopped' ? 'superseded' : outcome === 'unknown' ? 'identity_unconfirmed' : 'failed',
        );
        expect(op.externalSubject).toBeNull();
        const rePreview = await preview.preview(
          request(),
          id('class'),
          { filename: payload.filename, contentBase64: payload.contentBase64 },
          id('space-a'),
        );
        if (outcome === 'unknown') {
          expect(rePreview.rows[0].action).toBe('conflict');
          expect(rePreview.rows[0].outcome).toBe('pending');
          expect(rePreview.rows[0].issues.map((issue) => issue.code)).toContain('PENDING_OPERATION');
        } else {
          expect(rePreview.rows[0].action).toBe('create');
          kc.state.createMode = 'normal';
          const accepted = await imports.confirm(
            request(),
            id('class'),
            { ...payload, operationId: id('replacement-batch') },
            id('space-a'),
          );
          expect(accepted.accepted).toBe(true);
          await drain();
          expect((await detail('teacher', id('replacement-batch'))).summary.created).toBe(1);
          expect((await operation(originalRow.identityOperationId!)).state).toBe(op.state);
        }
      },
    );

    it.each([0, 1])(
      'keeps identityVersion %s legacy unknown names reserved during a new preview',
      async (version) => {
        await legacyFixture(version);
        const payload = await input(['历史学员']);
        const rePreview = await preview.preview(
          request(),
          id('class'),
          { filename: payload.filename, contentBase64: payload.contentBase64 },
          id('space-a'),
        );
        expect(rePreview.rows[0].action).toBe('conflict');
        expect(rePreview.rows[0].outcome).toBe('review');
        expect(rePreview.rows[0].issues.map((issue) => issue.code)).toContain('PENDING_OPERATION');
        expect(createCount()).toBe(0);
      },
    );

    it('R1.1 preview HTTP validates duplicates/policy/aliases/permissions/guards, creates missing 30 of 40 learners & rechecks mid-parse changes', async () => {
      await scoped(async () => {
        for (const name of ['foreign', 'learner', 'staff', 'inactive', 'otherlearner']) {
          const student = name === 'learner' || name === 'otherlearner';
          const ws = id(name === 'foreign' ? 'space-b' : 'space-a');
          await seedTeachingUser(db, {
            id,
            name,
            issuer: issuer(),
            workspaceId: ws,
            roleId: student ? 'role-learner' : name === 'staff' ? 'role-platform-admin' : 'role-teacher',
            scopeType: student || name === 'staff' ? 'platform' : 'workspace',
            lifecycleType: student ? 'class_managed' : 'staff',
            membership: !student,
            identities: kc.identities,
          });
        }
        await db.teachingClass.create({
          data: {
            id: id('other-class'),
            name: '他班',
            cloudWorkspaceId: id('space-a'),
            createdByUserId: id('outsider'),
            expiresAt: new Date('2099-01-01'),
            teachers: { create: { userId: id('outsider') } },
          },
        });
        await db.classEnrollment.create({
          data: {
            id: id('enr-orig'),
            classId: id('class'),
            userId: id('learner'),
            username: '原学员',
            normalizedUsername: '原学员',
          },
        });
      });

      // 1. Safe rows + normalized duplicates + policy validation without DB writes
      kc.state.passwordPolicy = 'length(8) and digits(1)';
      const p1 = await postPreview(
        '用户名,初始密码\n001,  Aa1!  \n中文学员,\nSAME,\nＳＡＭＥ,\n坏 空格,\nweak,x',
      );
      expect(p1.status).toBe(200);
      expect(p1.headers['cache-control']).toBe('no-store');
      expect(p1.body.summary).toMatchObject({ total: 6, create: 2, conflict: 4, skip: 0 });
      expect(p1.body.rows[2].issues[0].code).toBe('DUPLICATE_USERNAME');
      expect(p1.body.rows[4].issues[0].code).toBe('USERNAME_INVALID');
      expect(p1.body.rows[5].issues[0].code).toBe('PASSWORD_POLICY');

      // 2. Disabled/high-privilege/pending/other-class aliases & closed-alias reuse
      await scoped(async () => {
        await db.platformUser.update({ where: { id: id('learner') }, data: { status: 'disabled' } });
        await db.classEnrollment.create({
          data: {
            id: id('staff-enr'),
            classId: id('class'),
            userId: id('staff'),
            username: '工作人员',
            normalizedUsername: '工作人员',
            legacyReviewRequired: true,
          },
        });
        await db.classEnrollment.create({
          data: {
            id: id('for-enr'),
            classId: id('other-class'),
            userId: id('otherlearner'),
            username: '外班同名',
            normalizedUsername: '外班同名',
          },
        });
        await db.identityAccountOperation.create({
          data: {
            id: id('pend-op'),
            actorUserId: id('teacher'),
            targetUserId: id('uncreated'),
            type: 'learner_create',
            requestHash: 'syn',
            requestData: { classId: id('class'), normalizedUsername: '待核验' },
            issuer: issuer(),
            state: 'identity_unconfirmed',
          },
        });
      });
      const p2 = await postPreview('用户名,初始密码\n原学员,x\n工作人员,\n待核验,\n外班同名,');
      expect(p2.body.rows.map((r: { outcome: string }) => r.outcome)).toEqual([
        'already_enrolled',
        'review',
        'pending',
        'create',
      ]);
      expect(p2.body.rows[2].issues[0].code).toBe('PENDING_OPERATION');

      // Closed-enrollment alias reuse & legacy normalizedUsername=null EXISTING_USERNAME conflict
      await scoped(async () => {
        await db.classEnrollment.update({ where: { id: id('enr-orig') }, data: { removedAt: new Date() } });
        await db.classEnrollment.update({ where: { id: id('staff-enr') }, data: { removedAt: new Date() } });
        await db.classEnrollment.create({
          data: {
            id: id('legacy-enr'),
            classId: id('class'),
            userId: id('staff'),
            username: 'ＳＡＭＥ',
            normalizedUsername: null,
            legacyReviewRequired: true,
          },
        });
      });
      const pClosed = await postPreview('用户名,初始密码\n原学员,\nsame,');
      expect(pClosed.status).toBe(200);
      expect(pClosed.body.rows.map((r: { action: string }) => r.action)).toEqual(['create', 'conflict']);
      expect(pClosed.body.rows[1].outcome).toBe('review');
      expect(pClosed.body.rows[1].issues[0].code).toBe('EXISTING_USERNAME');

      // 3. Cross-class/workspace/learner/inactive-session/unsupported-policy rejection
      expect((await postPreview(undefined, 'outsider')).status).toBe(404);
      expect((await postPreview(undefined, 'teacher', 'other-class')).status).toBe(404);
      expect((await postPreview(undefined, 'teacher', 'class', 'space-b')).status).toBe(403);
      expect((await postPreview(undefined, 'otherlearner')).status).toBe(404);
      expect((await postPreview(undefined, 'inactive')).status).toBe(401);
      kc.state.passwordPolicy = 'notUsername(undefined)';
      expect((await postPreview()).body.code).toBe('PASSWORD_POLICY_UNSUPPORTED');
      kc.state.passwordPolicy = '';

      // 4. 40-learner workbook: first 10 succeed, next 30 fail, reupload creates only missing 30
      const names = Array.from({ length: 40 }, (_, i) => `本班学生${String(i + 1).padStart(2, '0')}`);
      const file = {
        filename: '原始名单.xlsx',
        contentBase64: textWorkbook(
          [['用户名', '初始密码'], ...names.map((n) => [n, ''])],
          '学员导入',
        ).toString('base64'),
      };
      const lines = names.map((_, i) => i + 2);
      const origCreate = directory.createUser.bind(directory);
      const rejectSet = new Set(names.slice(10));
      jest.spyOn(directory, 'createUser').mockImplementation(async (args) => {
        if (rejectSet.has(args.displayName)) throw new IdentityDirectoryValidation('测试拒绝');
        return origCreate(args);
      });
      const initPrev = await uploadPreview(file);
      expect(initPrev.status).toBe(200);
      await postHttp(`/admin/teaching/classes/${id('class')}/imports`, {
        ...file,
        operationId: id('b40-1'),
        expectedVersion: initPrev.body.class.lifecycleVersion,
        createLineNumbers: lines,
        skipLineNumbers: [],
      }).expect(202);
      await run();
      expect((await detail('teacher', id('b40-1'))).summary).toMatchObject({ created: 10, failed: 30 });
      const rePrev = await uploadPreview(file);
      expect(rePrev.body.summary).toMatchObject({ total: 40, create: 30, skip: 10, conflict: 0 });
      rejectSet.clear();
      await postHttp(`/admin/teaching/classes/${id('class')}/imports`, {
        ...file,
        operationId: id('b40-2'),
        expectedVersion: rePrev.body.class.lifecycleVersion,
        createLineNumbers: lines.slice(10),
        skipLineNumbers: lines.slice(0, 10),
      }).expect(202);
      await run();
      expect((await detail('teacher', id('b40-2'))).summary).toMatchObject({
        created: 30,
        skipped: 10,
        failed: 0,
      });
      expect((await uploadPreview(file)).body.summary).toMatchObject({ total: 40, create: 0, skip: 40 });

      // 5. Permission separation (manage-only without create_learner -> 403), expired class & mid-parse change recheck
      await scoped(async () => {
        await db.platformRole.create({
          data: {
            id: id('mo-role'),
            key: id('mo-role'),
            name: '仅管理',
            description: '',
            permissions: {
              create: [{ permission: 'teaching.class.manage' }, { permission: 'module.teaching.access' }],
            },
          },
        });
        await db.userRoleAssignment.update({
          where: { id: id('grant-teacher') },
          data: { roleId: id('mo-role') },
        });
      });
      expect((await postPreview()).status).toBe(403);
      await scoped(() =>
        db.userRoleAssignment.update({
          where: { id: id('grant-teacher') },
          data: { roleId: 'role-teacher' },
        }),
      );

      kc.state.onPolicyRead = async () => {
        await scoped(() =>
          db.teachingClass.update({
            where: { id: id('class') },
            data: { expiresAt: new Date('2098-01-01') },
          }),
        );
      };
      expect([403, 404, 409]).toContain((await postPreview()).status);
      kc.state.onPolicyRead = undefined;
      await scoped(() =>
        db.teachingClass.update({ where: { id: id('class') }, data: { expiresAt: new Date('2020-01-01') } }),
      );
      expect((await postPreview()).body.code).toBe('CLASS_EXPIRED');
      jest
        .spyOn(directory, 'passwordPolicy')
        .mockRejectedValueOnce(
          new ServiceUnavailableException({ code: 'PASSWORD_POLICY_UNAVAILABLE', message: '不可读' }),
        );
      await scoped(() =>
        db.teachingClass.update({ where: { id: id('class') }, data: { expiresAt: new Date('2099-01-01') } }),
      );
      expect((await postPreview()).body.code).toBe('PASSWORD_POLICY_UNAVAILABLE');
    });
  },
);
