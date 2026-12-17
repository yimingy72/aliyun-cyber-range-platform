import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@aliyun-cyber-range/database/generated/client';
import { getCurrentCloudWorkspaceScope, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { GLOBAL_PLATFORM_MODELS, scopePrismaQuery, scopePrismaResult } from '../src/database/prisma-workspace-scope';
import type { PrismaService } from '../src/database/prisma.service';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingTheoryContentService } from '../src/teaching/teaching-theory-content.service';
import { TheoryAssessmentService } from '../src/assessment/theory-assessment.service';
import { TheoryAssessmentWorkerService } from '../src/assessment/theory-assessment-worker.service';
import { practicalScoringVersion, scoreAttempt } from '../src/assessment/theory-assessment-paper';

const databaseUrl = process.env.THEORY_ASSESSMENT_TEST_DATABASE_URL;
const issuer = 'http://theory-assessment-perf.local.invalid/realms/test';
const scoped = <T>(work: () => Promise<T>) => runInSystemCloudWorkspaceScope(work);

function makeReq(userId: string, workspaceId: string): AuthenticatedPlatformRequest {
  const user = { id: userId, username: userId, role: 'user' as const, cloudWorkspaceId: workspaceId, rbacMode: 'enforce' as const };
  return {
    headers: { 'x-cloud-workspace-id': workspaceId },
    adminUser: user,
    authContext: { user, source: 'web', oauthClientId: null },
  } as unknown as AuthenticatedPlatformRequest;
}

function buildMixedPaper(prefix: string, attachmentId: string) {
  const questions: any[] = [];
  for (let i = 0; i < 20; i++) {
    questions.push({
      id: `${prefix}-tq-${i}`,
      type: i % 3 === 0 ? 'multiple_choice' : 'single_choice',
      title: `理论题 ${i + 1}`,
      stem: `第 ${i + 1} 题题干：` + 'S'.repeat(250),
      points: 2,
      options: [
        { id: 'a', text: '选项甲' },
        { id: 'b', text: '选项乙' },
        { id: 'c', text: '选项丙' },
        { id: 'd', text: '选项丁' },
      ],
      correctOptionIds: i % 3 === 0 ? ['a', 'c'] : ['a'],
      learnerExplanation: `解析 ${i + 1}`,
    });
  }
  for (let i = 0; i < 5; i++) {
    questions.push({
      id: `${prefix}-pq-${i}`,
      type: 'practical',
      title: `实操题 ${i + 1}`,
      stem: `实操题说明 ${i + 1}`,
      points: 12,
      options: [],
      correctOptionIds: [],
      attachments: [{ id: attachmentId, name: `lab-${i}.zip`, size: 2048 }],
      subquestions: [
        { id: 's1', prompt: 'Flag 1', points: 4, answers: [`flag{${prefix}_${i}_1}`] },
        { id: 's2', prompt: 'Flag 2', points: 4, answers: [`flag{${prefix}_${i}_2}`] },
        { id: 's3', prompt: 'Flag 3', points: 4, answers: [`flag{${prefix}_${i}_3}`] },
      ],
    });
  }
  return questions;
}

(databaseUrl ? describe : describe.skip)('Multi-user exam score sync concurrency & SQL budget in isolated PostgreSQL', () => {
  let rawDb: PrismaClient;
  let db: PrismaService;
  let service: TheoryAssessmentService;
  let worker: TheoryAssessmentWorkerService;
  let queryCount = 0;
  const previousMode = process.env.PLATFORM_RBAC_MODE;
  const previousIssuer = process.env.OIDC_ISSUER;

  const countQueries = async <T>(work: () => Promise<T>) => {
    const before = queryCount;
    const result = await work();
    return { queries: queryCount - before, result };
  };

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (!['127.0.0.1', 'teaching-ci-postgres'].includes(url.hostname) || !/^\/theory_assessment(?:_v[23])?_test$/.test(url.pathname)) {
      throw new Error('Requires dedicated isolated PostgreSQL');
    }
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.OIDC_ISSUER = issuer;

    rawDb = new PrismaClient({
      datasources: { db: { url: databaseUrl! } },
      log: [{ emit: 'event', level: 'query' }],
    });
    (rawDb as any).$on('query', () => { queryCount++; });
    db = rawDb.$extends({
      name: 'cloud-workspace-isolation',
      query: {
        $allModels: {
          async $allOperations({ model, operation, args, query }) {
            const scope = getCurrentCloudWorkspaceScope();
            if (!scope && process.env.NODE_ENV !== 'test' && !GLOBAL_PLATFORM_MODELS.has(model)) {
              throw new Error('Cloud workspace scope is required');
            }
            const res = await query(scopePrismaQuery(model, operation, args, scope) as typeof args);
            return scopePrismaResult(model, res, args, scope);
          },
        },
      },
    }) as unknown as PrismaService;

    const access = new PlatformAccessService(db);
    await access.ensurePresetRoles();
    const classes = new TeachingClassService(db, access);
    const content = new TeachingTheoryContentService(db, access, classes);
    service = new TheoryAssessmentService(db, access, classes, content);
    worker = new TheoryAssessmentWorkerService(db, service);
  });

  afterAll(async () => {
    await rawDb?.$disconnect();
    if (previousMode === undefined) delete process.env.PLATFORM_RBAC_MODE;
    else process.env.PLATFORM_RBAC_MODE = previousMode;
    if (previousIssuer === undefined) delete process.env.OIDC_ISSUER;
    else process.env.OIDC_ISSUER = previousIssuer;
  });

  it('keeps 100-student batch sync, 150-student worker drain, concurrent submit, and roster queries within strict SQL budgets and 100% score accuracy', async () => {
    const prefix = `perf-${randomUUID().slice(0, 8)}`;
    const id = (name: string) => `${prefix}-${name}`;
    const wsId = id('ws');
    const classId = id('class');
    const teacherId = id('teacher');
    const graderId = id('grader');
    const paperId = id('paper');
    const paperVersionId = id('paper-v1');
    const attachmentId = id('att');
    const now = new Date();
    const opensAt = new Date(now.getTime() - 60_000);
    const closesAt = new Date(now.getTime() + 3_600_000);
    const learnerIds = Array.from({ length: 150 }, (_, i) => id(`l-${String(i).padStart(3, '0')}`));
    const questions = buildMixedPaper(prefix, attachmentId);
    const totalPoints = 100;

    await scoped(async () => {
      await db.cloudWorkspace.create({ data: { id: wsId, displayName: 'Perf WS', provider: 'alibaba_cloud', accountUid: id('acc') } });
      await db.platformUser.createMany({
        data: [
          { id: teacherId, username: teacherId, loginUsername: teacherId, passwordHash: '', oidcIssuer: issuer, oidcSubject: id('sub-t'), cloudWorkspaceId: wsId },
          { id: graderId, username: graderId, loginUsername: graderId, passwordHash: '', oidcIssuer: issuer, oidcSubject: id('sub-g'), cloudWorkspaceId: wsId },
          ...learnerIds.map((uid, i) => ({
            id: uid, username: uid, loginUsername: uid, passwordHash: '', oidcIssuer: issuer, oidcSubject: id(`sub-l-${i}`),
            cloudWorkspaceId: wsId, lifecycleType: 'class_managed' as const,
          })),
        ],
      });
      await db.workspaceMembership.createMany({
        data: [
          { id: id('wm-t'), userId: teacherId, cloudWorkspaceId: wsId, source: 'perf' },
          { id: id('wm-g'), userId: graderId, cloudWorkspaceId: wsId, source: 'perf' },
        ],
      });
      await db.platformRole.create({
        data: {
          id: id('grade-role'), key: id('grade-role'), name: 'Grader', description: '',
          permissions: { create: ['module.teaching.access', 'teaching.grade.read'].map(permission => ({ permission })) },
        },
      });
      await db.userRoleAssignment.createMany({
        data: [
          { id: id('ra-t'), userId: teacherId, roleId: 'role-teacher', scopeType: 'workspace', scopeId: wsId },
          { id: id('ra-g'), userId: graderId, roleId: id('grade-role'), scopeType: 'workspace', scopeId: wsId },
          ...learnerIds.map((uid, i) => ({
            id: id(`ra-l-${i}`), userId: uid, roleId: 'role-learner', scopeType: 'platform' as const, scopeId: '',
          })),
        ],
      });
      await db.teachingClass.create({
        data: {
          id: classId, code: id('code'), name: '并发考核班', createdByUserId: teacherId,
          expiresAt: new Date(now.getTime() + 86_400_000), cloudWorkspaceId: wsId,
          teachers: { create: [{ userId: teacherId }, { userId: graderId }] },
        },
      });
      await db.classEnrollment.createMany({
        data: learnerIds.map((uid, i) => ({
          id: id(`enr-${i}`), classId, userId: uid,
          username: `学员-${String(i).padStart(3, '0')}`, normalizedUsername: `学员-${String(i).padStart(3, '0')}`,
        })),
      });
      await db.teachingQuestionAttachment.create({
        data: { id: attachmentId, cloudWorkspaceId: wsId, uploadedByUserId: teacherId, name: 'lab.zip', size: 2048, objectKey: id('obj'), sha256: 'b'.repeat(64), verifiedAt: now, linkedAt: now },
      });
      await db.theoryPaper.create({ data: { id: paperId, cloudWorkspaceId: wsId, createdByUserId: teacherId, visibility: 'public' } });
      await db.theoryPaperVersion.create({
        data: { id: paperVersionId, paperId, version: 1, title: '综合压测卷', description: '', visibility: 'public', questionCount: 25, totalPoints, practicalQuestionCount: 5, practicalPoints: 60 },
      });
      await db.theoryPaper.update({ where: { id: paperId }, data: { currentVersionId: paperVersionId } });
    });

    const seedTask = async (suffix: string, taskClosesAt = closesAt) => {
      const taskId = id(suffix);
      await scoped(async () => {
        await db.theoryAssessmentTask.create({
          data: {
            id: taskId, classId, kind: 'assessment', createdByUserId: teacherId, paperVersionId,
            operationId: randomUUID(), requestHash: randomUUID(), title: `考核-${suffix}`, description: '',
            className: '并发考核班', paperTitle: '综合压测卷', questions, totalPoints,
            opensAt, closesAt: taskClosesAt, durationMinutes: 60, maxAttempts: 1,
            aggregation: 'highest', scoringVersion: practicalScoringVersion, revision: 2, publishedAt: opensAt,
          },
        });
        await db.theoryAssessmentPaperSnapshot.create({
          data: { taskId, revision: 2, paperVersionId, questions, totalPoints, scoringVersion: practicalScoringVersion },
        });
        await db.theoryAssessmentParticipant.createMany({
          data: learnerIds.map((uid, i) => ({ taskId, userId: uid, username: `学员-${String(i).padStart(3, '0')}` })),
        });
      });
      return taskId;
    };

    // 1. 60 learners concurrently start, save, and submit
    const liveTaskId = await seedTask('live');
    const active = learnerIds.slice(0, 60);
    const started = await countQueries(() => Promise.all(active.map(uid => service.start(makeReq(uid, wsId), liveTaskId, randomUUID()))));
    expect(started.queries / 60).toBeLessThanOrEqual(20);

    const saved = await countQueries(() => Promise.all(started.result.map((att, i) =>
      service.save(makeReq(active[i], wsId), att.id, questions[0].id, att.revision, i % 2 === 0 ? ['a', 'c'] : ['a']),
    )));
    expect(saved.queries / 60).toBeLessThanOrEqual(19);

    const submitted = await countQueries(() => Promise.all(saved.result.map((att, i) =>
      service.submit(makeReq(active[i], wsId), att.id, att.revision),
    )));
    expect(submitted.queries / 60).toBeLessThanOrEqual(20);
    for (const receipt of submitted.result) {
      expect(receipt.scoreStatus).toBe('unpublished');
      expect(receipt).not.toHaveProperty('score');
    }

    // 2. 100-student batch reconcileAttempts -> O(1) queries (<= 18) & 100% score accuracy
    const syncTaskId = await seedTask('sync-100', new Date(now.getTime() - 1000));
    const syncAttemptIds: string[] = [];
    const expectedScores = new Map<string, number>();
    await scoped(async () => {
      const attRows = learnerIds.slice(0, 100).map((uid, i) => {
        const aid = id(`sync-${i}`);
        syncAttemptIds.push(aid);
        return { id: aid, taskId: syncTaskId, userId: uid, number: 1, state: 'in_progress' as const, startedAt: opensAt, deadline: new Date(now.getTime() - 1000), paperRevision: 2 };
      });
      await db.theoryAssessmentAttempt.createMany({ data: attRows });
      const ansRows: any[] = [];
      for (let i = 0; i < 100; i++) {
        const aid = syncAttemptIds[i];
        const studentAnswers = [
          { questionId: questions[0].id, selectedOptionIds: ['a', 'c'], textAnswer: null as string | null },
          { questionId: questions[1].id, selectedOptionIds: i % 2 === 0 ? ['a'] : ['b'], textAnswer: null as string | null },
          { questionId: `${questions[20].id}:s1`, selectedOptionIds: [], textAnswer: `flag{${prefix}_0_1}` },
        ];
        expectedScores.set(aid, scoreAttempt(practicalScoringVersion, questions, studentAnswers).score);
        for (const ans of studentAnswers) ansRows.push({ attemptId: aid, ...ans, savedAt: now });
      }
      await db.theoryAssessmentAnswer.createMany({ data: ansRows });
    });

    const reconciled = await countQueries(() => service.reconcileAttempts(syncAttemptIds));
    expect(reconciled.result).toBe(100);
    expect(reconciled.queries).toBeLessThanOrEqual(18);

    const persisted = await scoped(() => db.theoryAssessmentResult.findMany({
      where: { attemptId: { in: syncAttemptIds } }, select: { attemptId: true, status: true, score: true },
    }));
    expect(persisted).toHaveLength(100);
    for (const row of persisted) {
      expect(row.status).toBe('scored');
      expect(Number(row.score)).toBe(expectedScores.get(row.attemptId));
    }

    // 3. 150-student exam close drained completely in ONE worker.runOnce() + 8x concurrent coalescing
    await worker.runOnce();
    const workerTaskId = await seedTask('worker-150', new Date(now.getTime() - 1000));
    const workerAttemptIds = learnerIds.map((_, i) => id(`w-${i}`));
    await scoped(async () => {
      await db.theoryAssessmentAttempt.createMany({
        data: learnerIds.map((uid, i) => ({
          id: workerAttemptIds[i], taskId: workerTaskId, userId: uid, number: 1, state: 'in_progress' as const,
          startedAt: opensAt, deadline: new Date(now.getTime() - 1000), paperRevision: 2,
        })),
      });
    });
    const drained = await countQueries(() => worker.runOnce());
    // 2 due batches (100 + 50) + optional 1 rotating check on any pre-existing open attempts (vs ~921+ BEFORE for just 100!)
    expect(drained.queries).toBeLessThanOrEqual(55);
    expect(await scoped(() => db.theoryAssessmentResult.count({ where: { attemptId: { in: workerAttemptIds } } }))).toBe(150);

    const coalesceTaskId = await seedTask('coalesce-50', new Date(now.getTime() - 1000));
    const coalesceIds = learnerIds.slice(0, 50).map((_, i) => id(`c-${i}`));
    await scoped(async () => {
      await db.theoryAssessmentAttempt.createMany({
        data: learnerIds.slice(0, 50).map((uid, i) => ({
          id: coalesceIds[i], taskId: coalesceTaskId, userId: uid, number: 1, state: 'in_progress' as const,
          startedAt: opensAt, deadline: new Date(now.getTime() - 1000), paperRevision: 2,
        })),
      });
    });
    const coalesced = await countQueries(() => Promise.all(Array.from({ length: 8 }, () => worker.runOnce())));
    // 8 concurrent triggers coalesce into at most 2 passes (vs ~513+ BEFORE!)
    expect(coalesced.queries).toBeLessThanOrEqual(50);
    expect(await scoped(() => db.theoryAssessmentResult.count({ where: { attemptId: { in: coalesceIds } } }))).toBe(50);

    // 4. Teacher score list, graded roster, grader permission lookup, and learner polling SQL budgets
    const teacherResults = await countQueries(() => service.results(makeReq(teacherId, wsId), syncTaskId, { page: '1', pageSize: '100' }));
    expect(teacherResults.result.items).toHaveLength(100);
    expect(teacherResults.queries).toBeLessThanOrEqual(24);

    const graderTask = await countQueries(() => service.task(makeReq(graderId, wsId), syncTaskId));
    expect(graderTask.queries).toBeLessThanOrEqual(20);

    const recordsPoll = await countQueries(() => Promise.all(learnerIds.slice(0, 50).map(uid =>
      service.records(makeReq(uid, wsId), { taskId: syncTaskId }),
    )));
    expect(recordsPoll.queries / 50).toBeLessThanOrEqual(16);
    for (const page of recordsPoll.result) {
      expect(page.total).toBe(1);
      expect(page.items[0].score).toBe(expectedScores.get(page.items[0].attemptId));
    }
  }, 30_000);
});
