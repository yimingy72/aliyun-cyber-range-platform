import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import http from 'supertest';

import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { encryptCloudCredential } from '../src/admin/cloud-credential-encryption';
import { RangeInstancesService } from '../src/admin/range-instances.service';
import { RangeTemplatesService } from '../src/admin/range-templates.service';
import { SystemConfigService } from '../src/admin/system-config.service';
import { frozenQuestions } from '../src/assessment/theory-assessment-paper';
import {
  LearningTheoryAssessmentController,
  TeachingTheoryAssessmentController,
} from '../src/assessment/theory-assessment.controller';
import { TheoryAssessmentWorkerService } from '../src/assessment/theory-assessment-worker.service';
import { TheoryAssessmentService } from '../src/assessment/theory-assessment.service';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { McpResponseInterceptor } from '../src/auth/mcp-response.interceptor';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import { lockAuthorization } from '../src/authorization/authorization-invariants';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { AdminTransactionsService } from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { CidrPoolService } from '../src/provisioning/cidr-pool.service';
import { DryRunRangeProvisioner } from '../src/provisioning/dry-run-range-provisioner';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import { TeachingEnvironmentClosureService } from '../src/provisioning/teaching-environment-closure.service';
import { LearnerEnvironmentService } from '../src/teaching/learner-environment.service';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { frozenTeachingImage, requireTeachingImageSource } from '../src/teaching/teaching-image-source';
import { TeachingInstancesService } from '../src/teaching/teaching-instances.service';
import { requirePublishedTaskTemplateSource } from '../src/teaching/teaching-template-source';
import { TeachingTheoryContentController } from '../src/teaching/teaching-theory-content.controller';
import { TeachingTheoryContentService } from '../src/teaching/teaching-theory-content.service';
import { createGate } from './support/aliyun-harness';
import {
  assertLocalTestDatabaseUrl,
  FAKE_TIMER_REAL_IO,
  seedTeachingImageAsset,
} from './support/postgres-teaching-harness';

const { seedTeachingTemplate } = require('./fixtures/teaching-template.cjs');

jest.setTimeout(30_000);
const databaseUrl = process.env.THEORY_ASSESSMENT_TEST_DATABASE_URL;
const teacherApi = '/admin/teaching/theory';
const learnerApi = '/admin/learning/theory';
const issuer = 'http://theory-assessment.local.invalid/realms/test';
const scoped = <T>(work: () => Promise<T>) => runInSystemCloudWorkspaceScope(work);
const later = (ms: number) => new Date(Date.now() + ms);

(databaseUrl ? describe : describe.skip)('R4 theory assessment in isolated PostgreSQL', () => {
  let db: PrismaService;
  let app: INestApplication;
  let worker: TheoryAssessmentWorkerService;
  let prefix: string;
  let attachmentRoot: string;
  const prevEnv = { ...process.env };
  const id = (name: string) => `${prefix}-${name}`;
  const taskPath = (taskId: string) => `${teacherApi}/tasks/${taskId}`;
  const learningTask = (taskId: string) => `${learnerApi}/tasks/${taskId}`;
  const attemptPath = (attemptId: string) => `${learnerApi}/attempts/${attemptId}`;
  const req = (method: 'get' | 'put' | 'post' | 'patch', path: string, actor = 'teacher') =>
    http(app.getHttpServer())
      [method](path)
      .set('x-test-actor', actor)
      .set('x-cloud-workspace-id', id('workspace'));

  async function learners(names: string[], className = 'class') {
    await db.platformUser.createMany({
      data: names.map((n) => ({
        id: id(n),
        username: id(n),
        loginUsername: id(n),
        passwordHash: '',
        oidcIssuer: issuer,
        oidcSubject: id(`subject-${n}`),
        cloudWorkspaceId: id('workspace'),
        lifecycleType: 'class_managed',
      })),
    });
    await db.userRoleAssignment.createMany({
      data: names.map((n) => ({
        id: id(`grant-${n}`),
        userId: id(n),
        roleId: 'role-learner',
        scopeType: 'platform',
        scopeId: '',
      })),
    });
    await db.classEnrollment.createMany({
      data: names.map((n) => ({
        id: id(`seat-${n}`),
        userId: id(n),
        classId: id(className),
        username: `学员-${n}`,
        normalizedUsername: `学员-${n}`,
      })),
    });
  }

  beforeAll(async () => {
    assertLocalTestDatabaseUrl(databaseUrl!, 'Theory assessment tests');
    if (!/^\/theory_assessment(?:_v[23])?_test$/.test(new URL(databaseUrl!).pathname))
      throw new Error('Requires dedicated isolated PostgreSQL');
    attachmentRoot = await mkdtemp(join(tmpdir(), 'teaching-attachments-'));
    Object.assign(process.env, {
      PLATFORM_RBAC_MODE: 'enforce',
      OIDC_ISSUER: issuer,
      TEACHING_ATTACHMENT_STORAGE: 'local-preview',
      TEACHING_ATTACHMENT_ENVIRONMENT: 'local-preview',
      TEACHING_ATTACHMENT_LOCAL_ROOT: attachmentRoot,
    });
    db = new PrismaService({ datasources: { db: { url: databaseUrl! } } });
    const access = new PlatformAccessService(db);
    await access.ensurePresetRoles();
    const mod = await Test.createTestingModule({
      controllers: [
        TeachingTheoryAssessmentController,
        LearningTheoryAssessmentController,
        TeachingTheoryContentController,
      ],
      providers: [
        TheoryAssessmentService,
        TheoryAssessmentWorkerService,
        TeachingClassService,
        TeachingTheoryContentService,
        { provide: APP_INTERCEPTOR, useClass: McpResponseInterceptor },
        { provide: PrismaService, useValue: db },
        { provide: PlatformAccessService, useValue: access },
      ],
    })
      .overrideGuard(AdminAuthGuard)
      .useValue({
        canActivate(ctx: ExecutionContext) {
          const r = ctx.switchToHttp().getRequest();
          r.adminUser = { id: id(r.headers['x-test-actor'] ?? ''), role: 'user', rbacMode: 'enforce' };
          r.authContext = { user: r.adminUser, source: 'web', oauthClientId: null };
          return true;
        },
      })
      .compile();
    worker = mod.get(TheoryAssessmentWorkerService);
    app = mod.createNestApplication();
    await app.listen(0, '127.0.0.1');
  });

  beforeEach(async () =>
    scoped(async () => {
      prefix = randomUUID();
      await db.cloudWorkspace.create({
        data: {
          id: id('workspace'),
          displayName: '考核测试空间',
          provider: 'alibaba_cloud',
          accountUid: id('account'),
        },
      });
      for (const n of ['teacher', 'other-teacher', 'grader']) {
        await db.platformUser.create({
          data: {
            id: id(n),
            username: id(n),
            loginUsername: id(n),
            passwordHash: '',
            oidcIssuer: issuer,
            oidcSubject: id(`subject-${n}`),
            cloudWorkspaceId: id('workspace'),
          },
        });
        await db.workspaceMembership.create({
          data: {
            id: id(`membership-${n}`),
            userId: id(n),
            cloudWorkspaceId: id('workspace'),
            source: 'test',
          },
        });
      }
      await db.platformRole.create({
        data: {
          id: id('grade-role'),
          key: id('grade-role'),
          name: '本班只读成绩',
          description: '',
          permissions: {
            create: ['module.teaching.access', 'teaching.grade.read'].map((permission) => ({ permission })),
          },
        },
      });
      await db.userRoleAssignment.createMany({
        data: ['teacher', 'other-teacher', 'grader'].map((n) => ({
          id: id(`grant-${n}`),
          userId: id(n),
          roleId: n === 'grader' ? id('grade-role') : 'role-teacher',
          scopeType: 'workspace',
          scopeId: id('workspace'),
        })),
      });
      await db.teachingClass.create({
        data: {
          id: id('class'),
          code: id('code'),
          name: '理论班',
          createdByUserId: id('teacher'),
          expiresAt: later(86_400_000),
          cloudWorkspaceId: id('workspace'),
          teachers: { create: ['teacher', 'grader'].map((n) => ({ userId: id(n) })) },
        },
      });
      await db.teachingClass.create({
        data: {
          id: id('other-class'),
          name: '短期限班',
          createdByUserId: id('other-teacher'),
          expiresAt: later(600_000),
          cloudWorkspaceId: id('workspace'),
          teachers: { create: { userId: id('other-teacher') } },
        },
      });
      await learners(['first', 'second']);
      await learners(['outsider'], 'other-class');
      const paper = await db.theoryPaper.create({
        data: { id: id('paper'), cloudWorkspaceId: id('workspace'), createdByUserId: id('teacher') },
      });
      const ver = await db.theoryPaperVersion.create({
        data: {
          id: id('paper-v1'),
          paperId: paper.id,
          title: '固定理论卷',
          description: '',
          version: 1,
          questionCount: 3,
          totalPoints: 10,
        },
      });
      for (const [i, type, points, keys] of [
        [1, 'single_choice', 2.25, ['right']],
        [2, 'multiple_choice', 3.5, ['right', 'extra']],
        [3, 'true_false', 4.25, ['right']],
      ] as const) {
        const q = await db.theoryQuestion.create({
          data: {
            id: id(`question-${i}`),
            cloudWorkspaceId: id('workspace'),
            createdByUserId: id('teacher'),
          },
        });
        const qv = await db.theoryQuestionVersion.create({
          data: {
            id: id(`version-${i}`),
            questionId: q.id,
            version: 1,
            title: `固定题 ${i}`,
            description: '',
            prompt: `原卷题干 ${i}`,
            type,
            explanation: '密阅解析',
            tags: [],
            options: [
              { id: 'wrong', text: '甲' },
              { id: 'right', text: '乙' },
              ...(type === 'multiple_choice' ? [{ id: 'extra', text: '丙' }] : []),
            ],
            defaultPoints: points,
            correctOptionIds: [...keys],
          },
        });
        await db.theoryQuestion.update({ where: { id: q.id }, data: { currentVersionId: qv.id } });
        await db.theoryPaperItem.create({
          data: {
            id: id(`item-${i}`),
            paperVersionId: ver.id,
            questionVersionId: qv.id,
            position: i,
            points,
          },
        });
      }
      await db.theoryPaper.update({ where: { id: paper.id }, data: { currentVersionId: ver.id } });
    }),
  );

  afterAll(async () => {
    await app?.close();
    if (attachmentRoot) await rm(attachmentRoot, { force: true, recursive: true });
    process.env = prevEnv;
  });

  async function createTask(maxAttempts = 2, aggregation = 'highest') {
    const data = {
      operationId: randomUUID(),
      classId: id('class'),
      paperVersionId: id('paper-v1'),
      title: '理论考核',
      opensAt: later(-60_000).toISOString(),
      closesAt: later(7_200_000).toISOString(),
      durationMinutes: 30,
      maxAttempts,
      aggregation,
    };
    const draft = (await req('post', `${teacherApi}/tasks`).send(data).expect(201)).body;
    expect((await req('post', `${teacherApi}/tasks`).send(data).expect(201)).body.id).toBe(draft.id);
    const preview = (await req('get', taskPath(draft.id)).expect(200)).body;
    await req('get', taskPath(draft.id), 'grader').expect(404);
    expect(preview.eligibleParticipantCount).toBeGreaterThan(0);
    expect(preview.participantCount).toBe(0);
    return (
      await req('post', `${taskPath(draft.id)}/publish`)
        .send({ expectedRevision: 1 })
        .expect(200)
    ).body;
  }
  const start = (taskId: string, user = 'first', operationId = randomUUID()) =>
    req('post', `${learningTask(taskId)}/attempts`, user).send({ operationId });
  const save = (attemptId: string, q: number, expectedRevision: number, selectedOptionIds: string[]) =>
    req('put', `${attemptPath(attemptId)}/answers/${id(`item-${q}`)}`, 'first').send({
      expectedRevision,
      selectedOptionIds,
    });
  const submit = (attemptId: string, expectedRevision: number, user = 'first') =>
    req('post', `${attemptPath(attemptId)}/submit`, user).send({ expectedRevision });
  const publishTask = (taskId: string, expectedRevision = 1) =>
    req('post', `${taskPath(taskId)}/publish`).send({ expectedRevision });
  const publishScores = (taskId: string, expectedRevision: number, user = 'teacher') =>
    req('post', `${taskPath(taskId)}/publish-results`, user).send({ expectedRevision });
  const moveSeat = (
    seatId: string,
    user: string,
    targetClass: string,
    newSeatId?: string,
    username = `学员-${user}`,
  ) =>
    scoped(() =>
      db.$transaction(async (tx) => {
        await tx.classEnrollment.update({ where: { id: id(seatId) }, data: { removedAt: new Date() } });
        await tx.classEnrollment.create({
          data: {
            ...(newSeatId ? { id: id(newSeatId) } : {}),
            classId: id(targetClass),
            userId: id(user),
            username,
            normalizedUsername: username,
          },
        });
      }),
    );

  async function createAndPublish(body: Record<string, unknown>) {
    const draft = (
      await req('post', `${teacherApi}/tasks`)
        .send({
          operationId: randomUUID(),
          classId: id('class'),
          paperVersionId: id('paper-v1'),
          opensAt: later(-60_000).toISOString(),
          closesAt: later(3_600_000).toISOString(),
          ...body,
        })
        .expect(201)
    ).body;
    return (await publishTask(draft.id).expect(200)).body;
  }
  async function closurePaper() {
    const att = (
      await req('post', `${teacherApi}/attachments`)
        .attach('file', Buffer.from('fixture instructions'), 'fixture.txt')
        .expect(201)
    ).body;
    const p = (
      await req('post', `${teacherApi}/questions`)
        .send({
          title: '关闭环境实操',
          prompt: '按附件作答。',
          type: 'practical',
          attachmentIds: [att.id],
          subquestions: [{ id: 'first', prompt: '提交答案。', points: 1, answers: ['expected'] }],
        })
        .expect(201)
    ).body;
    return (
      await req('post', `${teacherApi}/papers`)
        .send({ title: '关闭环境验收卷', items: [{ questionVersionId: p.versionId }] })
        .expect(201)
    ).body;
  }
  const environmentTask = (paperVersionId: string, kind: 'assessment' | 'practice' = 'assessment') =>
    createAndPublish({ kind, title: '待回收环境的任务', paperVersionId });
  const boundEnvironment = (
    attempt: { id: string; questions: { id: string }[] },
    learner: string,
    name: string,
    instanceMode: 'single' | 'range',
    status: 'pending_create' | 'creating' | 'running',
  ) =>
    scoped(() =>
      db.rangeInstance.create({
        data: {
          id: id(name),
          name,
          cloudWorkspaceId: id('workspace'),
          ownerUserId: id(learner),
          creatorUserId: id(learner),
          teachingAttemptId: attempt.id,
          teachingPaperItemId: attempt.questions[0].id,
          instanceMode,
          status,
          ...(instanceMode === 'single'
            ? {
                singleInstanceConfig: {
                  hostKey: 'main',
                  cloudAccountUid: id('account'),
                  cloudAccountContextId: id('context'),
                  regionId: 'cn-hangzhou',
                },
              }
            : {}),
          ...(instanceMode === 'range' && status === 'running'
            ? { resourceSummary: { mode: 'dry-run' } }
            : {}),
        },
      }),
    );
  function provisioningClosures() {
    const cfg = {
      getExecutionAccountContext: async () => ({ provider: 'alibaba_cloud', defaultRegion: 'cn-hangzhou' }),
      runInWorkspace: <T>(ws: string, w: () => Promise<T>) => {
        expect(ws).toBe(id('workspace'));
        return runInCloudWorkspace(
          { cloudWorkspaceId: ws, provider: 'alibaba_cloud', accountUid: id('account') },
          w,
        );
      },
    };
    const prov = new DryRunRangeProvisioner();
    return {
      create: jest.spyOn(prov, 'create'),
      destroy: jest.spyOn(prov, 'destroy'),
      worker: new ProvisioningWorkerService(
        db,
        prov,
        cfg as never,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        new TeachingEnvironmentClosureService(db),
      ),
    };
  }

  it.each([
    ['opensAt', '2100-02-29T00:15+14:00'],
    ['closesAt', '2100-02-30T23:45:00.123-12:00'],
    ['opensAt', '2104-02-30T08:00:00Z'],
    ['closesAt', '2104-04-31T08:00:00+08:00'],
  ] as const)('rejects nonexistent calendar date in %s (%s)', async (field, value) => {
    await scoped(() =>
      db.teachingClass.update({
        where: { id: id('class') },
        data: { expiresAt: new Date('2105-01-01T00:00:00Z') },
      }),
    );
    const inp = {
      kind: 'assessment',
      classId: id('class'),
      paperVersionId: id('paper-v1'),
      title: '考核日期校验',
      opensAt: '2100-01-01T00:00:00Z',
      closesAt: '2104-12-31T00:00:00Z',
    };
    const draft = (
      await req('post', `${teacherApi}/tasks`)
        .send({ ...inp, operationId: randomUUID() })
        .expect(201)
    ).body;
    const c = await req('post', `${teacherApi}/tasks`).send({
      ...inp,
      operationId: randomUUID(),
      [field]: value,
    });
    const u = await req('patch', taskPath(draft.id)).send({ expectedRevision: 1, [field]: value });
    expect([c.status, u.status, c.body.message, u.body.message]).toEqual([
      400,
      400,
      '请提供带时区的有效日期。',
      '请提供带时区的有效日期。',
    ]);
    expect(await scoped(() => db.theoryAssessmentTask.count({ where: { classId: id('class') } }))).toBe(1);
  });

  it('preserves valid zoned timestamps and propagates revised environmentLimit after publication', async () => {
    await scoped(() =>
      db.teachingClass.update({
        where: { id: id('class') },
        data: { expiresAt: new Date('2105-01-01T00:00:00Z') },
      }),
    );
    for (const [opensAt, closesAt] of [
      ['2104-02-29T00:15+14:00', '2104-02-29T23:45:00.123-12:00'],
      ['2104-02-29T12:00:00Z', '2104-02-29T24:00Z'],
      ['2104-02-29T00:15:00.1+08:00', '2104-02-29T23:45:00.12-05:30'],
    ]) {
      const exp = { opensAt: new Date(opensAt).toISOString(), closesAt: new Date(closesAt).toISOString() };
      const d = (
        await req('post', `${teacherApi}/tasks`)
          .send({
            operationId: randomUUID(),
            kind: 'assessment',
            classId: id('class'),
            paperVersionId: id('paper-v1'),
            title: '合法考核日期',
            opensAt,
            closesAt,
          })
          .expect(201)
      ).body;
      expect(d).toMatchObject(exp);
      expect(
        (await req('patch', taskPath(d.id)).send({ expectedRevision: 1, opensAt, closesAt }).expect(200))
          .body,
      ).toMatchObject({ ...exp, revision: 2 });
    }
    const base = {
      operationId: randomUUID(),
      classId: id('class'),
      paperVersionId: id('paper-v1'),
      title: '并发实操题数',
      opensAt: later(-60_000).toISOString(),
      closesAt: later(7_200_000).toISOString(),
    };
    const task = (await req('post', `${teacherApi}/tasks`).send(base).expect(201)).body;
    expect(task).toMatchObject({ environmentLimit: 3, hasEnvironmentQuestions: false });
    expect(
      (
        await req('post', `${teacherApi}/tasks`)
          .send({ ...base, environmentLimit: 3 })
          .expect(201)
      ).body.id,
    ).toBe(task.id);
    await req('post', `${teacherApi}/tasks`)
      .send({ ...base, environmentLimit: 2 })
      .expect(409);
    await req('patch', taskPath(task.id)).send({ expectedRevision: 1, environmentLimit: 0 }).expect(400);
    await req('patch', taskPath(task.id)).send({ expectedRevision: 1, environmentLimit: 2 }).expect(200);
    expect(
      (
        await req('patch', taskPath(task.id))
          .send({ expectedRevision: 2, title: '已保留原题数上限' })
          .expect(200)
      ).body.environmentLimit,
    ).toBe(2);
    await req('post', `${taskPath(task.id)}/publish`)
      .send({ expectedRevision: 3 })
      .expect(200);
    await req('patch', taskPath(task.id)).send({ expectedRevision: 4, environmentLimit: 4 }).expect(200);
    expect((await req('get', learningTask(task.id), 'first').expect(200)).body.environmentLimit).toBe(4);
    expect((await start(task.id).expect(200)).body.environmentLimit).toBe(4);
  });

  it('pins published topology exercises, physical images (Alibaba & Tencent multi-region), hidden dependencies, concurrent launch & reselection', async () => {
    const ws = id('workspace'),
      acc = id('account'),
      regionId = 'cn-hangzhou';
    await scoped(async () => {
      for (const [r, z] of [
        [regionId, 'cn-hangzhou-i'],
        ['cn-shanghai', 'cn-shanghai-b'],
        ['cn-beijing', 'cn-beijing-i'],
      ]) {
        await db.cloudAccountContext.create({
          data: {
            id: id(r),
            provider: 'alibaba_cloud',
            cloudWorkspaceId: ws,
            accountUid: acc,
            regionId: r,
            zoneId: z,
            status: 'ready',
            displayName: r,
            accessKeyId: 'fixture-ak',
            accessKeySecret: 'fixture-sk',
            imageImportBucket: '',
          },
        });
      }
      for (const [name, r, vis, en, avail, scope] of [
        ['desktop', regionId, 'platform', true, true, 'public'],
        ['archive', regionId, 'platform', true, true, 'public'],
        ['other-region', 'cn-shanghai', 'platform', true, true, 'public'],
        ['b', 'cn-beijing', 'platform', true, true, 'custom'],
        ['private', regionId, 'private', true, true, 'custom'],
        ['disabled', regionId, 'platform', false, true, 'custom'],
        ['missing', regionId, 'platform', true, false, 'custom'],
        ['binding', regionId, 'platform', true, true, 'custom'],
      ] as const) {
        await seedTeachingImageAsset(db, {
          cloudWorkspaceId: ws,
          accountUid: acc,
          regionId: r,
          assetId: id('asset-' + name),
          imageId: id('os-' + name),
          displayName: '普通系统' + name,
          scope,
          sourceScope: name === 'binding' ? 'public' : scope,
          visibility: vis,
          enabled: en,
          isAvailable: avail,
        });
      }
    });
    const mkTpl = (hidden: string, name: string) =>
      scoped<{ templateId: string; versionId: string; name: string }>(() =>
        seedTeachingTemplate(db, {
          workspaceId: ws,
          ownerUserId: id('teacher'),
          assetId: id('asset-desktop'),
          hiddenAssetId: id('asset-' + hidden),
          name,
        }),
      );
    const good = await mkTpl('archive', '普通编排'),
      second = await mkTpl('archive', '普通编排乙');
    const broken = await mkTpl('archive', '空依赖'),
      mixed = await mkTpl('other-region', '跨地域');
    await scoped(() =>
      db.rangeTemplateVersion.update({
        where: { id: broken.versionId },
        data: { compiledProvisionSpec: { hosts: [] } },
      }),
    );

    // Template candidate pagination, node inspection, RBAC, question/paper/task freeze, concurrent launch under native intake lock
    const cands = `${teacherApi}/template-candidates`,
      qs = `${teacherApi}/questions`;
    const pages = await Promise.all(
      [1, 2].map((p) => req('get', cands).query({ page: p, pageSize: 1 }).expect(200)),
    );
    expect(pages.map((p) => p.body.total)).toEqual([2, 2]);
    expect(
      pages
        .flatMap((p) => p.body.items)
        .map((r: { id: string }) => r.id)
        .sort(),
    ).toEqual([good.templateId, second.templateId].sort());
    const details = (
      await req('get', `${cands}/${good.templateId}`).query({ versionId: good.versionId }).expect(200)
    ).body;
    expect(details.nodes).toEqual([
      { key: 'desktop', name: '学员桌面' },
      { key: 'archive', name: '内部资料库' },
    ]);
    expect(JSON.stringify(details)).not.toContain('imageId');
    await req('get', `${cands}/${good.templateId}`).query({ versionId: mixed.versionId }).expect(409);
    await scoped(() =>
      db.platformRolePermission.createMany({
        data: ['teaching.question.manage', 'teaching.question.read'].map((permission) => ({
          roleId: id('grade-role'),
          permission,
        })),
      }),
    );
    await req('get', cands, 'grader').expect(403);
    await req('get', `${teacherApi}/image-candidates`, 'grader').expect(403);

    const tplQ = {
      title: '应用资料整理',
      type: 'practical',
      prompt: '填写桌面资料编号。',
      subquestions: [{ id: 'one', prompt: '编号', points: 2, answers: ['example'] }],
      templateVersionId: good.versionId,
      visibleNodes: [{ key: 'desktop', ports: [8080] }],
    };
    await req('post', qs, 'grader').send(tplQ).expect(403);
    await req('post', qs)
      .send({ ...tplQ, imageAssetId: id('asset-desktop') })
      .expect(400);
    await req('post', qs)
      .send({ ...tplQ, visibleNodes: [{ key: 'unknown', ports: [] }] })
      .expect(400);
    await req('post', qs)
      .send({ ...tplQ, templateVersionId: broken.versionId })
      .expect(409);
    const q1 = (await req('post', qs).send(tplQ).expect(201)).body;
    expect((await req('post', `${qs}/${q1.id}/copy`).send({}).expect(201)).body).toMatchObject({
      visibleNodes: tplQ.visibleNodes,
      template: q1.template,
    });
    const p1 = (
      await req('post', `${teacherApi}/papers`)
        .send({ title: '编排卷', items: [{ questionVersionId: q1.versionId }] })
        .expect(201)
    ).body;
    const t1 = await environmentTask(p1.versionId, 'practice');
    const src = frozenQuestions(
      (await scoped(() => db.theoryAssessmentTask.findUniqueOrThrow({ where: { id: t1.id } }))).questions,
    )[0].templateSource!;
    const verifyTpl = (w: string) =>
      scoped(() => db.$transaction((tx) => requirePublishedTaskTemplateSource(tx, w, src)));
    await scoped(async () => {
      await db.rangeTemplate.update({ where: { id: good.templateId }, data: { visibility: 'private' } });
      await db.platformImageAsset.updateMany({
        where: { cloudWorkspaceId: ws },
        data: { visibility: 'private' },
      });
    });
    expect((await verifyTpl(ws)).id).toBe(good.versionId);
    await expect(verifyTpl(id('other-space'))).rejects.toThrow();

    const att1 = (await start(t1.id).expect(200)).body,
      item1 = att1.questions[0];
    const att2 = (await start(t1.id, 'second').expect(200)).body;
    const adminTx = new AdminTransactionsService(db);
    const sysCfg = new SystemConfigService(db, new CloudAccountContextsService(db));
    const ranges = new RangeInstancesService(
      db,
      new RangeTemplatesService(db, sysCfg),
      sysCfg,
      new CidrPoolService(),
      new ProvisioningWorkerService(db, new DryRunRangeProvisioner(), sysCfg),
    );
    const envs = new LearnerEnvironmentService(db, {} as never, ranges);
    const launch = (actor: string, attemptId: string, paperItemId: string, requestId: string) => {
      const user: AuthenticatedPlatformRequest['adminUser'] = {
        id: id(actor),
        username: id(actor),
        role: 'user',
      };
      return envs.launch(
        {
          headers: { 'x-cloud-workspace-id': ws },
          adminUser: user,
          authContext: { user, source: 'web', oauthClientId: null },
        },
        { attemptId, paperItemId },
        requestId,
      );
    };
    const locked = createGate(),
      rel = createGate();
    const intake = adminTx.withSingleInstanceControlLock(async () => {
      locked.release();
      await rel.promise;
    });
    await locked.promise;
    try {
      const rid = randomUUID();
      const [a, dup, o] = await Promise.all([
        launch('first', att1.id, item1.id, rid),
        launch('first', att1.id, item1.id, rid),
        launch('second', att2.id, att2.questions[0].id, randomUUID()),
      ]);
      expect(a).toEqual(dup);
      expect(o.instanceId).not.toBe(a.instanceId);
    } finally {
      rel.release();
      await intake;
    }
    for (const bad of [
      good.templateId,
      good.versionId,
      'archive',
      '内部资料库',
      'templateSource',
      'assetId',
      'imageId',
      'cloudAccount',
    ])
      expect(JSON.stringify(item1)).not.toContain(bad);

    // Publish v2 + snapshot unavailable blocks launch + scoring still works
    const nextV = await scoped(async () => {
      const old = await db.rangeTemplateVersion.findUniqueOrThrow({ where: { id: good.versionId } });
      await db.rangeTemplateVersion.update({ where: { id: old.id }, data: { status: 'archived' } });
      const nxt = await db.rangeTemplateVersion.create({
        data: {
          cloudWorkspaceId: ws,
          templateId: old.templateId,
          version: 'v2',
          status: 'draft',
          modulePathOrRef: old.modulePathOrRef,
          topologySpec: old.topologySpec!,
          topologyGraph: old.topologyGraph!,
          scenarioTemplateSpec: old.scenarioTemplateSpec!,
          compiledProvisionSpec: old.compiledProvisionSpec!,
          compiledSpec: old.compiledSpec!,
          variableSchema: {},
          outputSchema: {},
        },
      });
      await db.rangeTemplate.update({
        where: { id: old.templateId },
        data: { visibility: 'private', currentDraftVersionId: nxt.id, currentPublishedVersionId: null },
      });
      await db.platformImageAsset.updateMany({
        where: { id: { in: [id('asset-desktop'), id('asset-archive'), id('asset-b')] } },
        data: { visibility: 'platform' },
      });
      return nxt.id;
    });
    const rootTpl = await scoped(() =>
      db.rangeTemplate.findUniqueOrThrow({ where: { id: good.templateId } }),
    );
    await runInCloudWorkspace({ cloudWorkspaceId: ws, provider: 'alibaba_cloud', accountUid: acc }, () =>
      adminTx.publishRangeTemplateToPlatform(rootTpl.id, rootTpl.revision),
    );
    expect((await req('get', cands).expect(200)).body.items).toContainEqual(
      expect.objectContaining({ versionId: nextV }),
    );
    await scoped(() =>
      db.cloudImageSnapshot.updateMany({
        where: { cloudWorkspaceId: ws, imageId: id('os-archive') },
        data: { isAvailable: false, status: 'Missing' },
      }),
    );
    await expect(verifyTpl(ws)).rejects.toThrow();
    expect(
      (await req('get', attemptPath(att1.id), 'first').expect(200)).body.questions[0].canCreateEnvironment,
    ).toBe(false);
    await req('put', `${attemptPath(att1.id)}/answers/${item1.subquestions[0].id}`, 'first')
      .send({ expectedRevision: att1.revision, textAnswer: 'example' })
      .expect(200);
    await req('post', `${attemptPath(att1.id)}/submit`, 'first')
      .send({ expectedRevision: att1.revision + 1 })
      .expect(200);
    expect(
      (
        await scoped(() => db.theoryAssessmentResult.findUniqueOrThrow({ where: { attemptId: att1.id } }))
      ).score?.toString(),
    ).toBe('2');

    // Practical image question freeze, invalid assets rejected, reselectImage recovery & secret redaction
    const imgIn = {
      type: 'practical',
      title: '镜像核对',
      prompt: '填写编号',
      imageAssetId: id('asset-desktop'),
      ports: [8080, 443],
      subquestions: [{ id: 'one', prompt: '编号', points: 3, answers: ['Hello'] }],
    };
    for (const k of ['private', 'disabled', 'missing', 'binding', 'unknown'])
      await req('post', qs)
        .send({ ...imgIn, imageAssetId: id('asset-' + k) })
        .expect(409);
    await req('post', qs)
      .send({ ...imgIn, ports: [0, 65536] })
      .expect(400);
    const iq = (await req('post', qs).send(imgIn).expect(201)).body;
    expect(JSON.stringify(iq)).not.toMatch(/fixture-ak|fixture-sk|cloudAccountContextId/);
    const ip = (
      await req('post', `${teacherApi}/papers`)
        .send({ title: '镜像卷', items: [{ questionVersionId: iq.versionId }] })
        .expect(201)
    ).body;
    const itask = await environmentTask(ip.versionId);
    const iatt = (await start(itask.id).expect(200)).body;
    expect(JSON.stringify(iatt)).not.toMatch(/assetId|imageSource|cloudAccount|regionId|Hello/);
    await scoped(async () => {
      const asset = await db.platformImageAsset.findUniqueOrThrow({ where: { id: id('asset-desktop') } });
      await db.cloudImageSnapshot.update({
        where: { id: asset.sourceSnapshotId! },
        data: { imageId: id('replacement') },
      });
      await db.platformImageAsset.update({
        where: { id: asset.id },
        data: { imageId: id('replacement'), visibility: 'platform' },
      });
    });
    const edit = { ...imgIn, expectedVersion: iq.version, prompt: '再次核对' };
    await req('patch', `${qs}/${iq.id}`).send(edit).expect(409);
    await req('patch', `${qs}/${iq.id}`)
      .send({ ...edit, imageAssetId: undefined, reselectImage: true })
      .expect(400);
    const rec = (
      await req('patch', `${qs}/${iq.id}`)
        .send({ ...edit, reselectImage: true })
        .expect(200)
    ).body;
    const oldSrc = frozenQuestions(
      (await scoped(() => db.theoryAssessmentTask.findUniqueOrThrow({ where: { id: itask.id } }))).questions,
    )[0].imageSource!;
    await expect(
      scoped(() => db.$transaction((tx) => requireTeachingImageSource(tx, ws, oldSrc))),
    ).rejects.toThrow('不可用');
    const newBind = await scoped(() =>
      db.theoryQuestionVersion.findUniqueOrThrow({ where: { id: rec.versionId } }),
    );
    await expect(
      scoped(() =>
        db.$transaction((tx) =>
          requireTeachingImageSource(tx, ws, frozenTeachingImage(newBind.imageSource)!),
        ),
      ),
    ).resolves.toMatchObject({ imageId: id('replacement') });
    expect((await start(itask.id, 'second').expect(200)).body.questions[0].canCreateEnvironment).toBe(false);

    // Same-region Tencent snapshot & execution context resolution when different region is active
    const tKey = randomBytes(32);
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = tKey.toString('hex');
    const tUid = String(Date.now());
    await scoped(async () => {
      await db.cloudWorkspace.update({
        where: { id: ws },
        data: { provider: 'tencent_cloud', accountUid: tUid },
      });
      for (const r of ['ap-guangzhou', 'ap-shanghai']) {
        await db.cloudAccountContext.create({
          data: {
            id: id(r),
            cloudWorkspaceId: ws,
            provider: 'tencent_cloud',
            accountUid: tUid,
            regionId: r,
            zoneId: `${r}-3`,
            displayName: r,
            status: 'ready',
            accessKeyId: 'test',
            accessKeySecret: encryptCloudCredential(
              'fixture',
              { provider: 'tencent_cloud', accountUid: tUid, regionId: r, accessKeyId: 'test' },
              tKey,
            ),
            imageImportBucket: '',
          },
        });
        await seedTeachingImageAsset(db, {
          cloudWorkspaceId: ws,
          provider: 'tencent_cloud',
          accountUid: tUid,
          regionId: r,
          assetId: id('asset-' + r),
          imageId: 'img-identical',
          displayName: '相同镜像',
          scope: 'public',
        });
      }
      await db.cloudWorkspace.update({
        where: { id: ws },
        data: { activeCloudAccountContextId: id('ap-guangzhou') },
      });
    });
    expect((await req('get', `${teacherApi}/image-candidates`).expect(200)).body.total).toBe(2);
    const sel = await scoped(() =>
      db.$transaction((tx) => requireTeachingImageSource(tx, ws, id('asset-ap-shanghai'))),
    );
    const tScope = {
      cloudWorkspaceId: ws,
      cloudAccountContextId: sel.cloudAccountContextId,
      provider: sel.provider,
      accountUid: sel.cloudAccountUid,
    };
    expect(await runInCloudWorkspace(tScope, () => sysCfg.getExecutionAccountContext())).toMatchObject({
      cloudAccountContextId: id('ap-shanghai'),
      defaultRegion: 'ap-shanghai',
    });
    await scoped(() =>
      db.cloudAccountContext.update({ where: { id: id('ap-shanghai') }, data: { status: 'disabled' } }),
    );
    await expect(
      scoped(() => db.$transaction((tx) => requireTeachingImageSource(tx, ws, sel))),
    ).rejects.toThrow('不可用');
    await expect(runInCloudWorkspace(tScope, () => sysCfg.getExecutionAccountContext())).rejects.toThrow();
  });

  it('closes teaching environments on submit/expiry/revoke/transfer, takes over throttled destroys & preserves late receipts', async () => {
    await scoped(() => learners(['third']));
    const paper = await closurePaper();
    const task = await environmentTask(paper.versionId),
      pTask = await environmentTask(paper.versionId, 'practice'),
      openTask = await environmentTask(paper.versionId);
    const [sub, exp, rev] = await Promise.all(
      ['first', 'second', 'third'].map(async (u) => (await start(task.id, u).expect(200)).body),
    );
    const prac = (await start(pTask.id).expect(200)).body,
      other = (await start(openTask.id).expect(200)).body;
    const [range, running, unopened, exercise, unrelated] = await Promise.all([
      boundEnvironment(sub, 'first', 'sub-range', 'range', 'running'),
      boundEnvironment(exp, 'second', 'exp-single', 'single', 'running'),
      boundEnvironment(rev, 'third', 'unopened', 'single', 'pending_create'),
      boundEnvironment(prac, 'first', 'old-prac', 'range', 'running'),
      boundEnvironment(other, 'first', 'open-ass', 'range', 'running'),
    ]);
    const queued = await scoped(() =>
      db.$transaction(async (tx) => {
        const c = await tx.provisionJob.create({
          data: {
            rangeInstanceId: unopened.id,
            cloudWorkspaceId: id('workspace'),
            jobType: 'create',
            triggeredBy: id('third'),
          },
        });
        await tx.rangeInstance.update({ where: { id: unopened.id }, data: { lastJobId: c.id } });
        await tx.rangeInstance.create({
          data: {
            id: id('private-env'),
            cloudWorkspaceId: id('workspace'),
            creatorUserId: id('first'),
            ownerUserId: id('first'),
            name: 'private',
            status: 'running',
          },
        });
        return c;
      }),
    );
    await submit(sub.id, 1).expect(200);
    await scoped(() =>
      db.theoryAssessmentAttempt.update({ where: { id: exp.id }, data: { deadline: later(-1000) } }),
    );
    await req('post', `${taskPath(task.id)}/participants/${id('third')}/revoke`)
      .send({ expectedRevision: task.revision })
      .expect(200);
    await moveSeat('seat-first', 'first', 'other-class', undefined, '转入');
    await worker.runOnce();
    const w1 = provisioningClosures(),
      w2 = provisioningClosures();
    await w1.worker.process(queued.id);
    expect((await scoped(() => db.provisionJob.findUniqueOrThrow({ where: { id: queued.id } }))).status).toBe(
      'cancelled',
    );
    expect(w1.create).not.toHaveBeenCalled();
    await Promise.all([
      w1.worker.processTeachingEnvironmentClosures(new Date()),
      w2.worker.processTeachingEnvironmentClosures(new Date()),
    ]);
    const rows = new Map(
      (
        await scoped(() =>
          db.rangeInstance.findMany({
            where: {
              id: { in: [range.id, running.id, unopened.id, exercise.id, unrelated.id, id('private-env')] },
            },
            include: { jobs: true },
          }),
        )
      ).map((r) => [r.id, r]),
    );
    for (const r of [range, running, exercise])
      expect(rows.get(r.id)).toMatchObject({
        status: 'pending_destroy',
        jobs: [{ jobType: 'destroy', status: 'pending', triggeredBy: 'system:teaching-attempt-close' }],
      });
    expect(rows.get(unopened.id)).toMatchObject({
      status: 'destroyed',
      jobs: [{ jobType: 'create', status: 'cancelled' }],
    });
    for (const u of [unrelated.id, id('private-env')])
      expect(rows.get(u)).toMatchObject({ status: 'running', jobs: [] });
    const tUser = {
      id: id('teacher'),
      username: 'teacher',
      role: 'user' as const,
      rbacMode: 'enforce' as const,
    };
    const instSvc = new TeachingInstancesService(
      db,
      new TeachingClassService(db, new PlatformAccessService(db)),
      {} as never,
    );
    await expect(
      instSvc.release(
        {
          adminUser: tUser,
          headers: { 'x-cloud-workspace-id': id('workspace') },
          authContext: { user: tUser, source: 'web', oauthClientId: null },
        },
        'range',
        exercise.id,
        exercise.updatedAt.toISOString(),
      ),
    ).resolves.toEqual({ status: 'pending_destroy', jobId: rows.get(exercise.id)!.lastJobId });
    await w2.worker.process(rows.get(range.id)!.lastJobId!);
    expect(w2.destroy).toHaveBeenCalledWith(expect.objectContaining({ rangeInstanceId: range.id }));
    expect((await scoped(() => db.rangeInstance.findUnique({ where: { id: range.id } })))?.status).toBe(
      'destroyed',
    );

    // Throttled learner destroy takeover vs ambiguous failure, plus late create & unknown power preservation
    const t2 = await environmentTask(paper.versionId);
    const a2 = (await start(t2.id, 'second').expect(200)).body;
    const single = await boundEnvironment(a2, 'second', 'fail-dest', 'single', 'running');
    const finishedAt = new Date();
    const origJob = await scoped(() =>
      db.$transaction(async (tx) => {
        const j = await tx.provisionJob.create({
          data: {
            rangeInstanceId: single.id,
            cloudWorkspaceId: id('workspace'),
            triggeredBy: id('second'),
            jobType: 'destroy',
            status: 'failed',
            finishedAt,
            errorSummary: 'ownership unknown',
          },
        });
        await tx.rangeInstance.update({
          where: { id: single.id },
          data: { status: 'destroy_failed', lastJobId: j.id },
        });
        return j;
      }),
    );
    await req('post', `${attemptPath(a2.id)}/submit`, 'second')
      .send({ expectedRevision: 1 })
      .expect(200);
    const closure = new TeachingEnvironmentClosureService(db);
    const afterDelay = new Date(finishedAt.valueOf() + 61_000);
    expect(await closure.queue(single.id, afterDelay)).toBeNull();
    await scoped(() =>
      db.provisionJob.update({
        where: { id: origJob.id },
        data: { errorSummary: 'Throttling: RequestLimit' },
      }),
    );
    expect(await closure.queue(single.id, new Date())).toBeNull();
    expect(await closure.queue(single.id, afterDelay)).toEqual(expect.any(String));
    expect(await closure.queue(single.id, afterDelay)).toBeNull();

    const t3 = await environmentTask(paper.versionId);
    const a3 = (await start(t3.id, 'second').expect(200)).body;
    const a3b = (await start(t3.id, 'third').expect(200)).body;
    const late = await boundEnvironment(a3, 'second', 'late-create', 'single', 'creating');
    const unk = await boundEnvironment(a3b, 'third', 'unk-power', 'single', 'running');
    const [jLate, jUnk] = await scoped(() =>
      db.$transaction(async (tx) => {
        const js = await Promise.all(
          [late, unk].map((r, i) =>
            tx.provisionJob.create({
              data: {
                rangeInstanceId: r.id,
                cloudWorkspaceId: id('workspace'),
                jobType: i === 0 ? 'create' : 'resume',
                triggeredBy: r.ownerUserId!,
                status: 'running',
                startedAt: new Date(),
              },
            }),
          ),
        );
        await tx.rangeInstance.update({ where: { id: late.id }, data: { lastJobId: js[0].id } });
        await tx.rangeInstance.update({ where: { id: unk.id }, data: { lastJobId: js[1].id } });
        return js;
      }),
    );
    await req('post', `${attemptPath(a3.id)}/submit`, 'second')
      .send({ expectedRevision: 1 })
      .expect(200);
    await req('post', `${attemptPath(a3b.id)}/submit`, 'third')
      .send({ expectedRevision: 1 })
      .expect(200);
    const adminTx = new AdminTransactionsService(db);
    await provisioningClosures().worker.processTeachingEnvironmentClosures(new Date());
    const readInst = (rid: string) =>
      scoped(() => db.rangeInstance.findUniqueOrThrow({ where: { id: rid }, include: { jobs: true } }));
    expect((await readInst(late.id)).jobs).toHaveLength(1);
    expect(
      await scoped(() =>
        adminTx.commitSingleInstanceClaim(
          jLate as any,
          {
            status: 'running',
            accessEntry: { hostRole: 'main', publicIp: '192.0.2.5', privateIp: null, ssh: null },
            resourceSummary: { mode: 'ecs-native', hostIds: { main: 'i-late-proof' } },
          },
          { status: 'succeeded', finishedAt: new Date() },
        ),
      ),
    ).toBe(true);
    expect(await readInst(late.id)).toMatchObject({
      status: 'creating',
      accessEntry: null,
      resourceSummary: { hostIds: { main: 'i-late-proof' } },
    });
    await scoped(() =>
      db.$transaction(async (tx) => {
        await tx.rangeInstance.update({ where: { id: unk.id }, data: { expiresAt: later(-1000) } });
        await tx.provisionJob.update({
          where: { id: jUnk.id },
          data: { status: 'pending', startedAt: null, retryCount: 1 },
        });
      }),
    );
    await expect(
      scoped(() => adminTx.queueExpiredSingleInstanceDestroy({ rangeInstanceId: unk.id, now: new Date() })),
    ).resolves.toBeNull();
    await scoped(() =>
      db.$transaction(async (tx) => {
        await tx.provisionJob.update({
          where: { id: jUnk.id },
          data: { status: 'failed', finishedAt: new Date(), errorSummary: 'unknown' },
        });
        await tx.rangeInstance.update({
          where: { id: unk.id },
          data: { powerControl: { state: 'unknown', jobId: jUnk.id } },
        });
      }),
    );
    await provisioningClosures().worker.processTeachingEnvironmentClosures(new Date());
    for (const r of [late, unk]) expect((await readInst(r.id)).status).toBe('pending_destroy');
    expect((await readInst(unk.id)).powerControl).toEqual({ state: 'unknown', jobId: jUnk.id });
  }, 15_000);

  it('keeps teacher Markdown WP private/pinned, freezes mixed papers with attachments, and scores exact subquestions & practice feedback', async () => {
    const qs = `${teacherApi}/questions`,
      ps = `${teacherApi}/papers`;
    const md = '# 教师参考\r\n\r\n    保留缩进和末尾空格  \r\n';
    const bytes = Buffer.from('测试附件内容');
    const att = (await req('post', `${teacherApi}/attachments`).attach('file', bytes, 'seed.txt').expect(201))
      .body;
    const inp = {
      type: 'practical',
      title: '附件读题',
      prompt: '按附件作答',
      attachmentIds: [att.id],
      subquestions: [
        { id: 'first', prompt: '标签1', points: 1, answers: [' InPut ', ' AltKey '] },
        { id: 'second', prompt: '标签2', points: 3, answers: ['CaseSensitive'] },
      ],
    };
    const up = (
      await req('post', qs)
        .send({ ...inp, teacherWpFile: { name: '参考.md', content: md } })
        .expect(201)
    ).body;
    const ver = (vid: string) =>
      scoped(() =>
        db.theoryQuestionVersion.findUniqueOrThrow({
          where: { id: vid },
          include: { teacherWpObject: true },
        }),
      );
    const obj = (await ver(up.versionId)).teacherWpObject!;
    expect(obj).toMatchObject({
      name: '参考.md',
      size: Buffer.byteLength(md),
      sha256: createHash('sha256').update(md).digest('hex'),
    });
    expect(await readFile(join(attachmentRoot, obj.objectKey))).toEqual(Buffer.from(md));
    await req('get', `${qs}/${up.id}/attachments/${obj.id}`).expect(404);
    await req('get', `${qs}/${up.id}`, 'first').expect(403);
    await req('post', qs)
      .send({ ...inp, attachmentIds: [obj.id] })
      .expect(404);

    // Pinning across edit/copy/visibility + blocked storage rollback + clear
    const u2 = (
      await req('patch', `${qs}/${up.id}`)
        .send({ ...inp, title: '改名保留', expectedVersion: 1 })
        .expect(200)
    ).body;
    const cp = (
      await req('post', `${qs}/${up.id}/copy`, 'other-teacher').send({ versionId: up.versionId }).expect(201)
    ).body;
    const pr = (
      await req('patch', `${qs}/${up.id}/visibility`)
        .send({ expectedVersion: 2, visibility: 'private' })
        .expect(200)
    ).body;
    for (const r of [u2, cp, pr]) expect((await ver(r.versionId)).teacherWpObjectId).toBe(obj.id);
    const blocked = join(attachmentRoot, id('blocked-root'));
    await writeFile(blocked, 'block');
    process.env.TEACHING_ATTACHMENT_LOCAL_ROOT = blocked;
    try {
      await req('patch', `${qs}/${up.id}`)
        .send({ ...inp, expectedVersion: pr.version, teacherWpFile: { name: '新.md', content: '# 新\n' } })
        .expect(502);
    } finally {
      process.env.TEACHING_ATTACHMENT_LOCAL_ROOT = attachmentRoot;
    }
    const cleared = (
      await req('patch', `${qs}/${up.id}`)
        .send({ ...inp, expectedVersion: pr.version, teacherWp: '' })
        .expect(200)
    ).body;
    expect(cleared).toMatchObject({ teacherWp: '', hasWp: false });
    expect((await ver(up.versionId)).teacherWpObjectId).toBe(obj.id);

    // Legacy practical without attachment fails publish with PRACTICAL_CONTENT_NOT_READY
    const legQ = await scoped(() =>
      db.$transaction(async (tx) => {
        const r = await tx.theoryQuestion.create({
          data: { cloudWorkspaceId: id('workspace'), createdByUserId: id('teacher'), visibility: 'public' },
        });
        const v = await tx.theoryQuestionVersion.create({
          data: {
            questionId: r.id,
            version: 1,
            type: 'practical',
            visibility: 'public',
            title: '无附件',
            description: '',
            explanation: '',
            prompt: '无',
            options: [],
            correctOptionIds: [],
            tags: [],
            subquestions: inp.subquestions,
            defaultPoints: 4,
          },
        });
        await tx.theoryQuestion.update({ where: { id: r.id }, data: { currentVersionId: v.id } });
        return v.id;
      }),
    );
    const badP = (
      await req('post', ps)
        .send({ title: '缺附件卷', items: [{ questionVersionId: legQ }] })
        .expect(201)
    ).body;
    const badD = (
      await req('post', `${teacherApi}/tasks`)
        .send({
          operationId: randomUUID(),
          classId: id('class'),
          title: '混',
          paperVersionId: badP.versionId,
          opensAt: later(-60_000).toISOString(),
          closesAt: later(7_200_000).toISOString(),
        })
        .expect(201)
    ).body;
    expect(
      (
        await req('post', `${taskPath(badD.id)}/publish`)
          .send({ expectedRevision: 1 })
          .expect(409)
      ).body.code,
    ).toBe('PRACTICAL_CONTENT_NOT_READY');

    // Mixed paper scoring + attachment download access + practice immediate feedback vs exam no-feedback
    const mixP = (
      await req('post', ps)
        .send({
          title: '混合卷',
          items: [
            { questionVersionId: id('version-1') },
            { questionVersionId: id('version-2') },
            { questionVersionId: up.versionId, subquestionPoints: { first: 2.5 } },
          ],
        })
        .expect(201)
    ).body;
    expect(mixP).toMatchObject({ category: 'mixed', totalPoints: 11.25 });
    const exam = await environmentTask(mixP.versionId, 'assessment'),
      prac = await environmentTask(mixP.versionId, 'practice');
    const pAtt = (await start(prac.id).expect(200)).body;
    const [qS, qM, qPr] = pAtt.questions;
    const [sq1, sq2] = qPr.subquestions;
    expect(JSON.stringify(pAtt)).not.toMatch(/AltKey|CaseSensitive|correctOptionIds|teacherWp/);
    const fileUrl = `${attemptPath(pAtt.id)}/questions/${qPr.id}/attachments/${att.id}`;
    await req('get', `${attemptPath(pAtt.id)}/questions/${qPr.id}/attachments/${obj.id}`, 'first').expect(
      404,
    );
    await req('get', fileUrl, 'second').expect(404);
    expect((await req('get', fileUrl, 'first').expect(200)).body).toEqual(bytes);

    let rev = pAtt.revision;
    for (const [qid, body, ok] of [
      [qS.id, { selectedOptionIds: ['right'] }, true],
      [qM.id, { selectedOptionIds: ['right'] }, false],
      [qM.id, { selectedOptionIds: ['extra', 'right'] }, true],
      [sq1.id, { textAnswer: 'altkey' }, false],
      [sq1.id, { textAnswer: ' AltKey ' }, true],
    ] as const) {
      const r = (
        await req('put', `${attemptPath(pAtt.id)}/answers/${qid}`, 'first')
          .send({ expectedRevision: rev, ...body })
          .expect(200)
      ).body;
      expect(r.answers.find((a: { questionId: string }) => a.questionId === qid)?.correct).toBe(ok);
      rev = r.revision;
    }
    await req('put', `${attemptPath(pAtt.id)}/answers/${sq1.id}`, 'first')
      .send({ expectedRevision: rev - 1, textAnswer: ' AltKey ' })
      .expect(200);
    await req('put', `${attemptPath(pAtt.id)}/answers/${sq1.id}`, 'first')
      .send({ expectedRevision: rev - 1, textAnswer: 'diff' })
      .expect(409);
    await req('put', `${attemptPath(pAtt.id)}/answers/${sq2.id}`, 'first')
      .send({ expectedRevision: rev++, textAnswer: 'casesensitive' })
      .expect(200);
    await req('post', `${attemptPath(pAtt.id)}/submit`, 'first')
      .send({ expectedRevision: rev })
      .expect(200);
    await req('get', fileUrl, 'first').expect(404);
    expect((await req('get', `${taskPath(prac.id)}/results/${pAtt.id}`).expect(200)).body).toMatchObject({
      score: 8.25,
    });

    const eAtt = (await start(exam.id).expect(200)).body;
    const eSave = (
      await req('put', `${attemptPath(eAtt.id)}/answers/${qS.id}`, 'first')
        .send({ expectedRevision: eAtt.revision, selectedOptionIds: ['right'] })
        .expect(200)
    ).body;
    expect(eSave.answers[0]).not.toHaveProperty('correct');
    expect(eSave).not.toHaveProperty('score');
  });

  it('controls practice feedback/explanations, unlimited rounds, schedule/DST windows & local deadline ranking', async () => {
    const q = (
      await req('post', `${teacherApi}/questions`)
        .send({
          title: '日期',
          type: 'true_false',
          prompt: '含年份',
          correctOptionIds: ['true'],
          defaultPoints: 2.5,
          explanation: '教师私有备注',
          learnerExplanation: '公开讲解内容',
        })
        .expect(201)
    ).body;
    const p = (
      await req('post', `${teacherApi}/papers`)
        .send({ title: '日历卷', items: [{ questionVersionId: q.versionId }] })
        .expect(201)
    ).body;
    const cfg = {
      operationId: randomUUID(),
      kind: 'practice',
      classId: id('class'),
      paperVersionId: p.versionId,
      title: '日期练习',
      opensAt: later(-60_000).toISOString(),
      closesAt: later(3_600_000).toISOString(),
      practiceFeedbackTiming: 'after_submit',
      showPracticeExplanations: true,
    };
    const d1 = (await req('post', `${teacherApi}/tasks`).send(cfg).expect(201)).body;
    await req('post', `${teacherApi}/tasks`)
      .send({ ...cfg, showPracticeExplanations: false })
      .expect(409);
    await req('post', `${teacherApi}/tasks`)
      .send({ ...cfg, operationId: randomUUID(), kind: 'assessment' })
      .expect(400);
    await req('post', `${taskPath(d1.id)}/publish`)
      .send({ expectedRevision: 1 })
      .expect(200);
    const r1 = (await start(d1.id).expect(200)).body;
    await req('get', `${learnerApi}/records/${r1.id}`, 'first').expect(404);
    expect(
      (
        await req('post', `${attemptPath(r1.id)}/submit`, 'first')
          .send({ expectedRevision: r1.revision })
          .expect(200)
      ).body,
    ).toMatchObject({ state: 'submitted', scoreStatus: 'published', score: 0 });
    const rec = (await req('get', `${learnerApi}/records/${r1.id}`, 'first').expect(200)).body;
    expect(rec).toMatchObject({ items: [{ score: 0, learnerExplanation: '公开讲解内容' }] });
    expect(JSON.stringify(rec)).not.toMatch(/教师私有备注|correctOptionIds/);
    await req('get', `${learnerApi}/records/${r1.id}`, 'second').expect(404);
    await req('patch', taskPath(d1.id))
      .send({ expectedRevision: 2, practiceFeedbackTiming: 'after_close' })
      .expect(200);
    await req('get', `${learnerApi}/records/${r1.id}`, 'first').expect(404);

    // Late learner joins unlimited practice, then leaves class -> active attempt interrupted, submitted retained
    await scoped(() => learners(['late']));
    const op = randomUUID();
    const [la1, laDup] = await Promise.all([
      start(d1.id, 'late', op).expect(200),
      start(d1.id, 'late').expect(200),
    ]);
    expect(laDup.body.id).toBe(la1.body.id);
    await submit(la1.body.id, 1, 'late').expect(200);
    const la2 = (await start(d1.id, 'late').expect(200)).body;
    expect(la2.number).toBe(2);
    await moveSeat('seat-late', 'late', 'other-class', 'seat-late-m');
    expect((await req('get', attemptPath(la2.id), 'late').expect(200)).body).toMatchObject({
      state: 'interrupted',
      endReason: 'practice_membership_changed',
    });
    await scoped(() =>
      db.theoryAssessmentTask.update({ where: { id: d1.id }, data: { closesAt: later(-1000) } }),
    );
    expect((await req('get', `${learnerApi}/records?kind=practice`, 'late').expect(200)).body.total).toBe(1);

    // Schedule today/upcoming + local day deadline ranking (Asia/Shanghai) + 25h DST day (America/New_York)
    const hr = 3_600_000,
      shMid = new Date(Date.now() + 8 * hr);
    shMid.setUTCHours(-8, 0, 0, 0);
    const tSh = (h: number) => new Date(shMid.valueOf() + h * hr);
    await scoped(() =>
      db.theoryAssessmentTask.update({
        where: { id: d1.id },
        data: { opensAt: tSh(-48), closesAt: tSh(-24) },
      }),
    );
    const task = await createTask();
    const six = Array.from({ length: 6 }, (_, i) => `starts-${i}`);
    await scoped(async () => {
      const tpl = await db.theoryAssessmentTask.findUniqueOrThrow({ where: { id: task.id } });
      await db.theoryAssessmentTask.update({
        where: { id: task.id },
        data: { title: six[0], opensAt: tSh(-12), closesAt: tSh(16) },
      });
      await db.theoryAssessmentTask.createMany({
        data: [
          ...six
            .slice(1)
            .map((n, i) => ({
              ...tpl,
              id: id(n),
              operationId: id(n),
              title: n,
              questions: [],
              opensAt: tSh(i - 10),
              closesAt: tSh(17 + i),
            })),
          {
            ...tpl,
            id: id('first-dl'),
            operationId: id('first-dl'),
            title: 'first-deadline',
            questions: [],
            opensAt: tSh(6),
            closesAt: tSh(8),
          },
          {
            ...tpl,
            id: id('out-sc'),
            operationId: id('out-sc'),
            title: 'outside-scope',
            questions: [],
            classId: id('other-class'),
            opensAt: tSh(-2),
            closesAt: tSh(1),
          },
          {
            ...tpl,
            id: id('dst-hit'),
            operationId: id('dst-hit'),
            title: 'last-local-half-hour',
            questions: [],
            opensAt: new Date('2026-11-02T04:30:00Z'),
            closesAt: new Date('2026-11-02T04:50:00Z'),
          },
          {
            ...tpl,
            id: id('dst-miss'),
            operationId: id('dst-miss'),
            title: 'opening-at-end',
            questions: [],
            opensAt: new Date('2026-11-02T05:00:00Z'),
            closesAt: new Date('2026-11-02T06:00:00Z'),
          },
        ],
      });
    });
    const sh = (await req('get', `${teacherApi}/schedule?timeZone=Asia%2FShanghai`).expect(200)).body;
    expect(sh.today).toMatchObject({ total: 7, more: true });
    expect(sh.today.itemsByDeadline.map((r: { title: string }) => r.title)).toEqual([
      'first-deadline',
      ...six.slice(0, 5),
    ]);
    await req('get', `${teacherApi}/schedule?timeZone=invalid`).expect(400);
    expect(
      (
        await req('get', `${teacherApi}/tasks`)
          .query({ scheduleDate: '2026-11-01', scheduleDays: '1', timeZone: 'America/New_York' })
          .expect(200)
      ).body,
    ).toMatchObject({ total: 1, items: [{ title: 'last-local-half-hour' }] });
    await req('get', `${teacherApi}/tasks`)
      .query({ scheduleDate: '2026-02-29', scheduleDays: '1', timeZone: 'UTC' })
      .expect(400);
  });

  it('freezes paper/roster, gates scores & grader RBAC, settles prior rounds, caps class moves & snapshots 500 learners', async () => {
    await scoped(() => learners(Array.from({ length: 498 }, (_, i) => `r-${i}`)));
    const task = await createTask(2, 'highest');
    expect(task.participantCount).toBe(500);
    await scoped(async () => {
      await learners(['late-no']);
      const old = await db.theoryQuestionVersion.findUniqueOrThrow({ where: { id: id('version-1') } });
      await db.theoryQuestionVersion.create({
        data: {
          ...old,
          templateSource: undefined,
          visibleNodes: old.visibleNodes!,
          imageSource: undefined,
          options: old.options!,
          subquestions: [],
          attachments: [],
          id: id('v-new'),
          version: 2,
          prompt: '已改',
          correctOptionIds: ['wrong'],
        },
      });
      await db.theoryQuestion.update({
        where: { id: id('question-1') },
        data: { currentVersionId: id('v-new') },
      });
    });
    await req('get', `${teacherApi}/tasks`, 'grader').expect(403);
    await req('get', `${teacherApi}/grades/tasks`, 'grader').expect(200);
    await req('get', `${taskPath(task.id)}/participants`, 'grader').expect(404);
    await req('get', `${taskPath(task.id)}/results`, 'other-teacher').expect(404);
    await start(task.id, 'late-no').expect(404);

    const op = randomUUID();
    const [a1, dup, tab] = await Promise.all([
      start(task.id, 'first', op).expect(200),
      start(task.id, 'first', op).expect(200),
      start(task.id).expect(200),
    ]);
    const att = a1.body;
    expect([dup.body.id, tab.body.id]).toEqual([att.id, att.id]);
    expect(JSON.stringify(att)).not.toMatch(/correctOptionIds|密阅解析|已改/);
    await save(att.id, 1, 1, ['extra']).expect(400);
    await save(att.id, 1, 1, ['right']).expect(200);
    await save(att.id, 2, 1, ['right']).expect(409);
    await save(att.id, 2, 2, ['extra', 'right']).expect(200);
    await save(att.id, 3, 3, ['right']).expect(200);
    const subs = await Promise.all(
      [1, 2].map(() =>
        req('post', `${attemptPath(att.id)}/submit`, 'first')
          .send({ expectedRevision: 4 })
          .expect(200),
      ),
    );
    expect(subs.map((s) => s.body.scoreStatus)).toEqual(['unpublished', 'unpublished']);
    expect(
      (await req('get', `${taskPath(task.id)}/results/${att.id}`, 'grader').expect(200)).body.score,
    ).toBe(10);
    await publishScores(task.id, task.revision).expect(409);
    const att2 = (await start(task.id).expect(200)).body;
    await req('post', `${attemptPath(att2.id)}/submit`, 'first')
      .send({ expectedRevision: 1 })
      .expect(200);
    await start(task.id).expect(409);
    const peer = (await start(task.id, 'second').expect(200)).body;

    // Close task -> first sees both scores, second sees grading until worker runs
    const closesAt = later(-1000);
    await scoped(async () => {
      await db.theoryAssessmentTask.update({ where: { id: task.id }, data: { closesAt } });
      await db.theoryAssessmentAttempt.update({ where: { id: peer.id }, data: { deadline: closesAt } });
    });
    expect(
      (await req('get', `${learnerApi}/records`, 'first').expect(200)).body.items.map(
        (r: { score: number; aggregateScore: number }) => [r.score, r.aggregateScore],
      ),
    ).toEqual([
      [0, 10],
      [10, 10],
    ]);
    expect((await req('get', learningTask(task.id), 'second').expect(200)).body.resultStatus).toBe('grading');
    await publishScores(task.id, task.revision, 'grader').expect(404);
    await publishScores(task.id, task.revision).expect(200);
    await req('post', `${taskPath(task.id)}/participants/${id('first')}/revoke`)
      .send({ expectedRevision: task.revision })
      .expect(409);

    // Swap grader role to task.read -> can read participants, loses grades
    await scoped(() =>
      db.platformRolePermission.update({
        where: { roleId_permission: { roleId: id('grade-role'), permission: 'teaching.grade.read' } },
        data: { permission: 'teaching.task.read' },
      }),
    );
    await req('get', `${taskPath(task.id)}/participants`, 'grader').expect(200);
    await req('get', `${taskPath(task.id)}/graded-roster`, 'grader').expect(404);
    await req('get', `${taskPath(task.id)}/results/${att.id}`, 'grader').expect(404);
    await scoped(() =>
      db.platformRolePermission.update({
        where: { roleId_permission: { roleId: id('grade-role'), permission: 'teaching.task.read' } },
        data: { permission: 'teaching.grade.read' },
      }),
    );

    // Class move race with lockAuthorization + worker auto-submit + role revocation & explicit revoke
    const t2 = await createTask(1);
    const mAtt = (await start(t2.id).expect(200)).body;
    const revAtt = (await start(t2.id, 'second').expect(200)).body;
    await save(mAtt.id, 1, 1, ['right']).expect(200);
    const short = later(120_000);
    const wReady = createGate(),
      waitR = createGate();
    const writer = scoped(() =>
      db.$transaction(async (tx) => {
        await lockAuthorization(tx);
        wReady.release();
        await waitR.promise;
        await tx.teachingClass.update({ where: { id: id('other-class') }, data: { expiresAt: short } });
        await tx.classEnrollment.update({ where: { id: id('seat-first') }, data: { removedAt: new Date() } });
        await tx.classEnrollment.create({
          data: {
            id: id('s-m'),
            classId: id('other-class'),
            userId: id('first'),
            username: '学员-first',
            normalizedUsername: '学员-first',
          },
        });
        await tx.classEnrollment.update({ where: { id: id('s-m') }, data: { removedAt: new Date() } });
        await tx.classEnrollment.create({
          data: {
            id: id('s-r'),
            classId: id('class'),
            userId: id('first'),
            username: '学员-first',
            normalizedUsername: '学员-first',
          },
        });
      }),
    );
    await wReady.promise;
    const readP = req('get', attemptPath(mAtt.id), 'first')
      .expect(200)
      .then((r) => r.body);
    waitR.release();
    expect((await Promise.all([writer, readP]))[1].deadline).toBe(short.toISOString());
    await scoped(() =>
      db.theoryAssessmentAttempt.update({ where: { id: mAtt.id }, data: { deadline: later(-500) } }),
    );
    await Promise.all([worker.runOnce(), worker.runOnce()]);
    expect((await save(mAtt.id, 2, 2, ['right', 'extra']).expect(200)).body).toMatchObject({
      state: 'auto_submitted',
      endReason: 'deadline',
    });
    expect((await req('get', `${taskPath(t2.id)}/results/${mAtt.id}`).expect(200)).body.score).toBe(2.25);

    await req('post', `${taskPath(t2.id)}/participants/${id('second')}/revoke`)
      .send({ expectedRevision: t2.revision })
      .expect(200);
    expect((await req('get', attemptPath(revAtt.id), 'second').expect(200)).body).toMatchObject({
      state: 'interrupted',
      endReason: 'eligibility_revoked',
    });
    await scoped(() =>
      db.userRoleAssignment.update({ where: { id: id('grant-first') }, data: { status: 'revoked' } }),
    );
    await req('get', attemptPath(mAtt.id), 'first').expect(403);
  });

  it('handles draft edit concurrency, grading failure, expired disabled auto-submit, paper/settings sync & atomic practice restart', async () => {
    // 1. Draft edit concurrency + grading failure (unsupported_fixture_v2) + disabled class_expired auto-submit
    const d = (
      await req('post', `${teacherApi}/tasks`)
        .send({
          operationId: randomUUID(),
          classId: id('class'),
          paperVersionId: id('paper-v1'),
          title: '草稿',
          opensAt: later(-60_000).toISOString(),
          closesAt: later(7_200_000).toISOString(),
        })
        .expect(201)
    ).body;
    const edits = await Promise.all([
      req('patch', taskPath(d.id)).send({ expectedRevision: 1, title: '改甲', durationMinutes: 20 }),
      req('patch', taskPath(d.id)).send({ expectedRevision: 1, title: '改乙' }),
    ]);
    expect(edits.map((e) => e.status).sort()).toEqual([200, 409]);
    await req('post', `${taskPath(d.id)}/publish`)
      .send({ expectedRevision: 2 })
      .expect(200);
    const gAtt = (await start(d.id).expect(200)).body;
    await save(gAtt.id, 1, 1, ['right']).expect(200);
    await scoped(() =>
      db.theoryAssessmentPaperSnapshot.update({
        where: { taskId_revision: { taskId: d.id, revision: 3 } },
        data: { scoringVersion: 'unsupported_fixture_v2' },
      }),
    );
    const failSub = (
      await req('post', `${attemptPath(gAtt.id)}/submit`, 'first')
        .send({ expectedRevision: 2 })
        .expect(200)
    ).body;
    expect(failSub).toMatchObject({ state: 'submitted', scoreStatus: 'needs_review' });
    expect(failSub).not.toHaveProperty('score');
    expect((await req('get', `${taskPath(d.id)}/results/${gAtt.id}`).expect(200)).body).toMatchObject({
      scoreStatus: 'failed',
      score: null,
    });

    // 2. Paper & task settings sync + fake-timer duration shortening + publisher permission recheck + running class delete block
    const tSync = await createTask();
    await expect(
      app.get(TeachingClassService).remove({ id: id('teacher'), role: 'user' }, id('class'), id('workspace')),
    ).rejects.toMatchObject({ status: 409 });
    const sFirst = (await start(tSync.id).expect(200)).body;
    await save(sFirst.id, 1, 1, ['right']).expect(200);
    const uq = (
      await req('patch', `${teacherApi}/questions/${id('question-1')}`)
        .send({
          expectedVersion: 1,
          title: '修订题',
          prompt: '新题干',
          type: 'single_choice',
          defaultPoints: 5,
          options: [
            { id: 'right', text: '甲' },
            { id: 'wrong', text: '乙' },
          ],
          correctOptionIds: ['wrong'],
        })
        .expect(200)
    ).body;
    const upP = (
      await req('patch', `${teacherApi}/papers/${id('paper')}`)
        .send({
          expectedVersion: 1,
          title: '新卷',
          items: [
            { questionVersionId: uq.versionId, points: 5 },
            { questionVersionId: id('version-2'), points: 3.5 },
          ],
        })
        .expect(200)
    ).body;
    expect((await req('get', taskPath(tSync.id)).expect(200)).body).toMatchObject({
      paperVersionId: upP.versionId,
      totalPoints: 8.5,
    });
    expect((await req('get', attemptPath(sFirst.id), 'first').expect(200)).body.questions[0].stem).toBe(
      '原卷题干 1',
    );
    const sSecond = (await start(tSync.id, 'second').expect(200)).body;
    expect(sSecond.questions[0].stem).toBe('新题干');

    const savedAt = new Date(new Date(sSecond.startedAt).getTime() + 120_000);
    jest.useFakeTimers({ now: savedAt, ...FAKE_TIMER_REAL_IO });
    try {
      await req('put', `${attemptPath(sSecond.id)}/answers/${sSecond.questions[0].id}`, 'second')
        .send({ expectedRevision: sSecond.revision, selectedOptionIds: ['wrong'] })
        .expect(200);
      const shortAt = new Date(savedAt.getTime() + 1000);
      jest.setSystemTime(shortAt);
      const curRev = (await req('get', taskPath(tSync.id)).expect(200)).body.revision;
      await req('patch', taskPath(tSync.id))
        .send({ expectedRevision: curRev, durationMinutes: 1 })
        .expect(200);
      expect((await req('get', attemptPath(sSecond.id), 'second').expect(200)).body).toMatchObject({
        state: 'auto_submitted',
        endReason: 'deadline',
        endedAt: shortAt.toISOString(),
      });
      expect(
        (await req('get', `${taskPath(tSync.id)}/results/${sSecond.id}`).expect(200)).body,
      ).toMatchObject({ score: 5, totalPoints: 8.5 });
    } finally {
      jest.useRealTimers();
    }

    // 3. Atomic practice abandon & restart + closure queue + close-boundary settle + exam restart 409
    const cPaper = await closurePaper();
    const pDraft = (
      await req('post', `${teacherApi}/tasks`)
        .send({
          operationId: randomUUID(),
          kind: 'practice',
          classId: id('class'),
          paperVersionId: cPaper.versionId,
          title: '重开练习',
          opensAt: later(-60_000).toISOString(),
          closesAt: later(300_000).toISOString(),
          practiceFeedbackTiming: 'after_submit',
        })
        .expect(201)
    ).body;
    await req('post', `${taskPath(pDraft.id)}/publish`)
      .send({ expectedRevision: 1 })
      .expect(200);
    const p1 = (await start(pDraft.id).expect(200)).body;
    await req('put', `${attemptPath(p1.id)}/answers/${p1.questions[0].subquestions[0].id}`, 'first')
      .send({ expectedRevision: 1, textAnswer: 'expected' })
      .expect(200);
    const env1 = await boundEnvironment(p1, 'first', 'old-prac-rng', 'range', 'running');
    const rBody = { operationId: randomUUID(), attemptId: p1.id, expectedRevision: 2 };
    const restart = (actor: string, b: object) =>
      req('post', `${learningTask(pDraft.id)}/attempts/restart`, actor).send(b);
    await restart('second', rBody).expect(404);
    await restart('first', { ...rBody, expectedRevision: 1 }).expect(409);
    const [ra, rb] = await Promise.all([
      restart('first', rBody).expect(200),
      restart('first', rBody).expect(200),
    ]);
    expect(ra.body).toMatchObject({ state: 'in_progress', number: 2, answers: [] });
    expect(ra.body.id).toBe(rb.body.id);
    expect(await new TeachingEnvironmentClosureService(db).queue(env1.id, new Date())).toEqual(
      expect.any(String),
    );
    jest.useFakeTimers({ now: new Date(pDraft.closesAt), ...FAKE_TIMER_REAL_IO });
    try {
      const atClose = {
        operationId: randomUUID(),
        attemptId: ra.body.id,
        expectedRevision: ra.body.revision,
      };
      const settled = (await restart('first', atClose).expect(200)).body;
      expect(settled).toMatchObject({ id: ra.body.id, state: 'auto_submitted', number: 2 });
      expect((await restart('first', atClose).expect(200)).body).toEqual(settled);
    } finally {
      jest.useRealTimers();
    }
    await req('post', `${learningTask(tSync.id)}/attempts/restart`, 'first')
      .send({ operationId: randomUUID(), attemptId: sFirst.id, expectedRevision: sFirst.revision })
      .expect(409);

    // 4. Ordinary class expiry disables learner -> worker still collects saved answers
    const expAt = later(-1000);
    await scoped(async () => {
      await db.teachingClass.update({ where: { id: id('class') }, data: { expiresAt: expAt } });
      await db.platformUser.update({
        where: { id: id('first') },
        data: {
          status: 'disabled',
          classDisabledByOperationId: id('cw-dis'),
          accessBlockReasons: [`class_expired:${id('class')}:${id('seat-first')}:1`],
        },
      });
    });
    await req('get', attemptPath(sFirst.id), 'first').expect(403);
    await worker.runOnce();
    expect((await req('get', `${taskPath(tSync.id)}/results/${sFirst.id}`).expect(200)).body).toMatchObject({
      state: 'auto_submitted',
      endedAt: expAt.toISOString(),
      score: 2.25,
    });
  });

  it('D2-P1-3: isolates multi-class deadline triggers, rosters, practice tasks, and per-class expiry across Class A and Class B', async () => {
    const classATask = await createTask(1);
    const classAAttempt = (await start(classATask.id, 'first').expect(200)).body;
    const originalDeadline = classAAttempt.deadline;
    expect(new Date(originalDeadline).getTime()).toBeGreaterThan(Date.now() + 20 * 60_000);

    await scoped(async () => {
      await db.classEnrollment.create({
        data: {
          id: id('seat-first-class-b'),
          classId: id('other-class'),
          userId: id('first'),
          username: '学员B-first',
          normalizedUsername: '学员b-first',
        },
      });
      await db.teachingClass.update({
        where: { id: id('other-class') },
        data: { expiresAt: later(120_000) },
      });
      await db.classTeacher.create({ data: { classId: id('other-class'), userId: id('teacher') } });
    });
    expect((await req('get', attemptPath(classAAttempt.id), 'first').expect(200)).body).toMatchObject({
      state: 'in_progress',
      deadline: originalDeadline,
    });

    const classBExam = await createAndPublish({
      classId: id('other-class'),
      title: '班级B考核',
      durationMinutes: 30,
      maxAttempts: 1,
    });
    expect(classBExam.participantCount).toBe(2);
    const classBPractice = await createAndPublish({
      kind: 'practice',
      classId: id('other-class'),
      title: '班级B练习',
    });

    expect(
      (await req('get', `${learnerApi}/tasks?kind=practice`, 'first').expect(200)).body.items.map(
        (i: { id: string }) => i.id,
      ),
    ).toContain(classBPractice.id);
    const classBPracticeAttempt = (await start(classBPractice.id, 'first').expect(200)).body;
    await worker.runOnce();
    expect((await req('get', attemptPath(classBPracticeAttempt.id), 'first').expect(200)).body.state).toBe(
      'in_progress',
    );

    await scoped(() =>
      db.teachingClass.update({ where: { id: id('other-class') }, data: { expiresAt: later(-2_000) } }),
    );
    expect((await req('get', learningTask(classBExam.id), 'first').expect(200)).body).toMatchObject({
      canStart: false,
      unavailableReason: 'class_expired',
    });
    await start(classBExam.id, 'first').expect(403);
    await worker.runOnce();
    expect((await req('get', attemptPath(classBPracticeAttempt.id), 'first').expect(200)).body).toMatchObject(
      { state: 'auto_submitted', endReason: 'deadline' },
    );
    expect((await req('get', attemptPath(classAAttempt.id), 'first').expect(200)).body).toMatchObject({
      state: 'in_progress',
      deadline: originalDeadline,
    });
  });
});
