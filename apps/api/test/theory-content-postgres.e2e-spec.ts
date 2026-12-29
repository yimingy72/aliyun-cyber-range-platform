import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import http from 'supertest';

import { runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { PrismaService } from '../src/database/prisma.service';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingTheoryContentController } from '../src/teaching/teaching-theory-content.controller';
import { TeachingTheoryContentService } from '../src/teaching/teaching-theory-content.service';
import type { TheoryQuestionInput, TheoryVisibility } from '../src/teaching/theory-content-contract';
import {
  applyTeachingAuthEnv,
  assertLocalTestDatabaseUrl,
  createTeachingKeycloakApp,
} from './support/postgres-teaching-harness';

jest.setTimeout(30_000);
const databaseUrl = process.env.THEORY_CONTENT_TEST_DATABASE_URL;
const issuer = 'https://test.invalid/realms/theory-content';
const root = '/admin/teaching/theory',
  questions = `${root}/questions`,
  papers = `${root}/papers`;
const scoped = <T>(w: () => Promise<T>) => runInSystemCloudWorkspaceScope(w);
const question: TheoryQuestionInput = {
  title: '网络协议分类',
  description: '比较三种协议',
  prompt: '选择题面所指的选项。',
  type: 'single_choice',
  knowledgeType: '网络基础',
  tags: ['协议', '理论'],
  defaultPoints: 2.5,
  options: [
    { id: 'first', text: '选项甲' },
    { id: 'second', text: '选项乙' },
  ],
  correctOptionIds: ['second'],
  explanation: '教师参考答案',
};

(databaseUrl ? describe : describe.skip)('theory content HTTP and PostgreSQL', () => {
  let db: PrismaService,
    app: INestApplication,
    service: TeachingTheoryContentService,
    prefix: string,
    restoreEnv: () => void;
  const id = (n: string) => `${prefix}-${n}`;
  const auth = (role = 'owner') => ({
    authorization: `Bearer ${id(role)}.fixture.signature`,
    'x-cloud-workspace-id': id('east'),
  });
  const reqObj = (role: string): AuthenticatedPlatformRequest => {
    const adminUser = { id: id(role), username: role, role: 'user' as const };
    return {
      headers: auth(role),
      adminUser,
      authContext: { user: adminUser, source: 'web', oauthClientId: 'cyber-range' },
    };
  };
  const postQ = (fields: Partial<TheoryQuestionInput> = {}, role = 'owner') =>
    http(app.getHttpServer())
      .post(questions)
      .set(auth(role))
      .send({ ...question, ...fields })
      .expect(201);
  const get = (p: string, role = 'owner') => http(app.getHttpServer()).get(p).set(auth(role));
  const setVis = (
    p: string,
    cid: string,
    visibility: TheoryVisibility,
    expectedVersion: number,
    role = 'owner',
  ) =>
    http(app.getHttpServer())
      .patch(`${p}/${cid}/visibility`)
      .set(auth(role))
      .send({ visibility, expectedVersion });

  beforeAll(async () => {
    assertLocalTestDatabaseUrl(databaseUrl!, 'Theory content tests', '/theory_content_test');
    restoreEnv = applyTeachingAuthEnv({ issuer });
    db = new PrismaService({ datasources: { db: { url: databaseUrl! } } });
    const access = new PlatformAccessService(db);
    await access.ensurePresetRoles();
    const created = await createTeachingKeycloakApp({
      db,
      access,
      issuer: () => issuer,
      id,
      subjectFromToken: (t) => t.split('.')[0],
      controllers: [TeachingTheoryContentController],
      providers: [TeachingTheoryContentService, TeachingClassService],
      confirmActive: async (s) => ({ username: s }),
    });
    app = created.app;
    service = created.module.get(TeachingTheoryContentService);
  });

  beforeEach(async () =>
    scoped(async () => {
      prefix = `theory-${randomUUID().slice(0, 8)}`;
      await db.cloudWorkspace.createMany({
        data: ['east', 'west'].map((n) => ({
          id: id(n),
          provider: 'alibaba_cloud',
          accountUid: id(`uid-${n}`),
          displayName: n,
        })),
      });
      await db.platformRole.create({
        data: {
          id: id('read-role'),
          key: id('read-role'),
          name: '只读',
          description: '',
          permissions: {
            create: ['module.teaching.access', 'teaching.question.read', 'teaching.paper.read'].map(
              (permission) => ({ permission }),
            ),
          },
        },
      });
      for (const n of ['owner', 'peer', 'reader', 'other', 'no-content', 'admin']) {
        const ws = n === 'admin' ? null : id(n === 'other' ? 'west' : 'east');
        await db.platformUser.create({
          data: {
            id: id(n),
            username: id(n),
            loginUsername: id(n),
            displayName: n,
            passwordHash: '',
            oidcIssuer: issuer,
            oidcSubject: id(n),
            cloudWorkspaceId: ws,
          },
        });
        if (ws)
          await db.workspaceMembership.create({
            data: { id: randomUUID(), userId: id(n), cloudWorkspaceId: ws, source: 'fixture' },
          });
        await db.userRoleAssignment.create({
          data: {
            id: id(`grant-${n}`),
            userId: id(n),
            roleId:
              n === 'admin'
                ? 'role-platform-admin'
                : n === 'reader'
                  ? id('read-role')
                  : n === 'no-content'
                    ? 'role-learner'
                    : 'role-teacher',
            scopeType:
              n === 'peer' ? 'class' : n === 'admin' || n === 'no-content' ? 'platform' : 'workspace',
            scopeId: n === 'peer' ? id('class') : n === 'no-content' ? '' : (ws ?? ''),
          },
        });
      }
      await db.teachingClass.create({
        data: {
          id: id('class'),
          name: '理论班',
          cloudWorkspaceId: id('east'),
          createdByUserId: id('owner'),
          expiresAt: new Date('2099-01-01'),
          teachers: { create: [{ userId: id('owner') }, { userId: id('peer') }] },
        },
      });
    }),
  );

  afterAll(async () => {
    await app?.close();
    restoreEnv?.();
  });

  it('validates practical selection-scores, learner resources, pools/filtering, and class-scope permission intersection', async () => {
    const qRoot = (await postQ()).body;
    const vers = await scoped(() =>
      db.$transaction(
        [2, 3, 4].map((v) =>
          db.theoryQuestionVersion.create({
            data: {
              questionId: qRoot.id,
              version: v,
              type: 'practical',
              visibility: v === 4 ? 'private' : 'public',
              title: '核对',
              prompt: '核对',
              description: '',
              tags: [],
              options: [],
              correctOptionIds: [],
              explanation: '',
              defaultPoints: v,
              subquestions: [{ id: 'part', prompt: '记录', points: v, answers: ['4'] }],
            },
          }),
        ),
      ),
    );
    const scores = (vIds: string[], r = 'peer') =>
      http(app.getHttpServer()).post(`${questions}/selection-scores`).set(auth(r)).send({ versionIds: vIds });
    expect((await scores([vers[1].id, vers[0].id]).expect(200)).body).toEqual(
      [vers[1], vers[0]].map((v) => ({
        questionId: qRoot.id,
        versionId: v.id,
        subquestions: [{ id: 'part', prompt: '记录', points: v.version }],
      })),
    );
    await scores([vers[0].id, vers[2].id]).expect(404);
    await scores([vers[2].id], 'owner').expect(200);
    await scores([vers[0].id], 'no-content').expect(403);
    await scores([vers[0].id, vers[0].id]).expect(400);

    // Practical resource requirement + storage outage 502 + legacy history
    const dir = await mkdtemp(join(tmpdir(), 'prac-res-'));
    Object.assign(process.env, {
      TEACHING_ATTACHMENT_ENVIRONMENT: 'local-preview',
      TEACHING_ATTACHMENT_STORAGE: 'local-preview',
      TEACHING_ATTACHMENT_LOCAL_ROOT: dir,
    });
    const pIn = {
      title: '资料题',
      type: 'practical',
      prompt: '读资料',
      subquestions: [{ id: 'flag', prompt: 'F1', points: 2, answers: [' A ', 'B'] }],
    };
    try {
      await http(app.getHttpServer()).post(questions).set(auth()).send(pIn).expect(400);
      await http(app.getHttpServer())
        .post(questions)
        .set(auth())
        .send({ ...pIn, attachmentIds: ['missing'] })
        .expect(404);
      const file = (
        await http(app.getHttpServer())
          .post(`${root}/attachments`)
          .set(auth())
          .attach('file', Buffer.from('ds'), 'data.txt')
          .expect(201)
      ).body;
      const saved = (
        await http(app.getHttpServer())
          .post(questions)
          .set(auth())
          .send({ ...pIn, attachmentIds: [file.id], teacherWpFile: { name: 'n.md', content: '# n' } })
          .expect(201)
      ).body;
      await http(app.getHttpServer())
        .patch(`${questions}/${saved.id}`)
        .set(auth())
        .send({ ...pIn, expectedVersion: 1, attachmentIds: [] })
        .expect(400);
      await http(app.getHttpServer()).post(`${questions}/${saved.id}/copy`).set(auth()).send({}).expect(201);
      await rm(dir, { force: true, recursive: true });
      await http(app.getHttpServer())
        .patch(`${questions}/${saved.id}`)
        .set(auth())
        .send({ ...pIn, expectedVersion: 1, attachmentIds: [file.id] })
        .expect(502);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }

    // Platform/personal pools, answer withholding, no-store detail, class-scope intersection
    const priv = (await postQ({ title: '私题', visibility: 'private' })).body;
    const west = (
      await http(app.getHttpServer())
        .post(questions)
        .set({ ...auth('other'), 'x-cloud-workspace-id': id('west') })
        .send({ ...question, title: '外空间' })
        .expect(201)
    ).body;
    const filt = (
      await get(
        `${questions}?view=platform&tag=协议&knowledgeType=网络基础&type=single_choice&authorId=${id('owner')}&pageSize=1`,
        'peer',
      ).expect(200)
    ).body;
    expect(filt).toMatchObject({ total: 1, items: [{ id: qRoot.id }] });
    expect(filt.items[0]).not.toHaveProperty('correctOptionIds');
    const det = await get(`${questions}/${qRoot.id}`, 'reader').expect(200);
    expect(det.headers['cache-control']).toBe('no-store');
    await get(`${questions}/${priv.id}`, 'peer').expect(404);
    await get(`${questions}/${west.id}`, 'admin').expect(404);
    await get(questions, 'no-content').expect(403);
    await http(app.getHttpServer()).post(questions).set(auth('reader')).send(question).expect(403);

    // Module + capability must intersect at the same bound class
    await scoped(async () => {
      await db.teachingClass.create({
        data: {
          id: id('c2'),
          name: '班2',
          cloudWorkspaceId: id('east'),
          createdByUserId: id('owner'),
          expiresAt: new Date('2099-01-01'),
          teachers: { create: [{ userId: id('peer') }] },
        },
      });
      await db.userRoleAssignment.delete({ where: { id: id('grant-peer') } });
      for (const [n, perms, cid] of [
        ['mod', ['module.teaching.access'], id('class')],
        ['cnt', ['teaching.question.read', 'teaching.question.manage'], id('c2')],
      ] as const) {
        await db.platformRole.create({
          data: {
            id: id(n),
            key: id(n),
            name: n,
            description: '',
            permissions: { create: perms.map((permission) => ({ permission })) },
          },
        });
        await db.userRoleAssignment.create({
          data: { id: id(`g-${n}`), userId: id('peer'), roleId: id(n), scopeType: 'class', scopeId: cid },
        });
      }
    });
    await get(questions, 'peer').expect(403);
    await scoped(() =>
      db.userRoleAssignment.update({ where: { id: id('g-mod') }, data: { scopeId: id('c2') } }),
    );
    await get(questions, 'peer').expect(200);
    await postQ({ title: '同班可建' }, 'peer');
  });

  it('pins versions/immutability, serializes edits/visibility/deletion, checks delete-preview & protects private revisions', async () => {
    const src = (await postQ()).body;
    const priv = (await postQ({ title: '私题', visibility: 'private' })).body;
    const privRejected = await http(app.getHttpServer())
      .post(papers)
      .set(auth())
      .send({ title: '公开卷', visibility: 'public', items: [{ questionVersionId: priv.versionId }] })
      .expect(409);
    expect(privRejected.body.code).toBe('PRIVATE_PAPER_QUESTION');
    const pap = (
      await http(app.getHttpServer())
        .post(papers)
        .set(auth())
        .send({
          title: '理论卷',
          visibility: 'public',
          items: [{ questionVersionId: src.versionId, points: 3.25 }],
        })
        .expect(201)
    ).body;
    const upd = (
      await http(app.getHttpServer())
        .patch(`${questions}/${src.id}`)
        .set(auth())
        .send({
          ...question,
          title: '新版',
          correctOptionIds: ['first'],
          expectedVersion: src.version,
          visibility: 'private',
        })
        .expect(200)
    ).body;
    expect(upd.visibility).toBe('public');
    expect((await setVis(questions, src.id, 'private', 2).expect(409)).body.code).toBe(
      'QUESTION_IN_PUBLIC_PAPER',
    );
    const pub = await scoped(() =>
      db.$transaction((tx) =>
        service.getPublishablePaperVersion(reqObj('peer'), pap.versionId, id('east'), id('class'), tx),
      ),
    );
    expect(pub.items[0].points.toString()).toBe('3.25');
    await expect(
      scoped(() => db.theoryQuestionVersion.update({ where: { id: src.versionId }, data: { prompt: 'no' } })),
    ).rejects.toThrow('immutable');
    expect(
      (
        await http(app.getHttpServer())
          .delete(`${questions}/${src.id}?expectedVersion=2`)
          .set(auth())
          .expect(409)
      ).body.code,
    ).toBe('QUESTION_REFERENCED');

    // Delete-preview hides other classes, rejects stale expectedVersion & PAPER_REFERENCED, and allows delete when only ended task remains
    const stalePaper = await http(app.getHttpServer())
      .patch(`${papers}/${pap.id}`)
      .set(auth())
      .send({ title: '较旧编辑', expectedVersion: 0, items: [{ questionVersionId: src.versionId }] })
      .expect(409);
    expect(stalePaper.body.code).toBe('CONTENT_VERSION_CHANGED');
    const pap2 = (
      await http(app.getHttpServer())
        .patch(`${papers}/${pap.id}`)
        .set(auth())
        .send({ title: '二版', expectedVersion: 1, items: [{ questionVersionId: src.versionId, points: 4 }] })
        .expect(200)
    ).body;
    const mkTask = (k: string, c: string, t: string, pAt: Date | null, cAt: Date) => ({
      id: id(k),
      classId: id(c),
      createdByUserId: id('peer'),
      operationId: id(k),
      requestHash: id(k),
      title: t,
      description: '',
      className: c,
      paperTitle: pap.title,
      paperVersionId: pap.versionId,
      questions: [],
      totalPoints: 3.25,
      opensAt: new Date('2019-01-01'),
      closesAt: cAt,
      publishedAt: pAt,
      maxAttempts: 1,
      aggregation: 'highest',
    });
    await scoped(async () => {
      await db.teachingClass.create({
        data: {
          id: id('unb'),
          name: '他班',
          cloudWorkspaceId: id('east'),
          createdByUserId: id('peer'),
          expiresAt: new Date('2099-01-01'),
          teachers: { create: { userId: id('peer') } },
        },
      });
      await db.theoryAssessmentTask.createMany({
        data: [
          mkTask('hid', 'unb', '他班任务', new Date(), new Date('2098-02-01')),
          mkTask('drf', 'class', '草稿', null, new Date('2020-02-01')),
          mkTask('end', 'class', '往期', new Date('2019-01-01'), new Date('2020-02-01')),
        ],
      });
    });
    const blk = (await get(`${papers}/${pap.id}/delete-preview`).expect(200)).body;
    expect(blk).toMatchObject({ title: pap2.title, canDelete: false, hasHistory: true });
    expect(JSON.stringify(blk)).not.toContain('他班');
    const delWithBoth = await http(app.getHttpServer())
      .delete(`${papers}/${pap.id}?expectedVersion=2`)
      .set(auth())
      .expect(409);
    expect(delWithBoth.body.code).toBe('PAPER_REFERENCED');
    await scoped(() => db.theoryAssessmentTask.delete({ where: { id: id('drf') } }));
    expect((await get(`${papers}/${pap.id}/delete-preview`).expect(200)).body).toMatchObject({
      canDelete: false,
      tasks: [],
    });
    const delWithHidden = await http(app.getHttpServer())
      .delete(`${papers}/${pap.id}?expectedVersion=2`)
      .set(auth())
      .expect(409);
    expect(delWithHidden.body.code).toBe('PAPER_REFERENCED');
    await scoped(() => db.theoryAssessmentTask.delete({ where: { id: id('hid') } }));
    expect((await get(`${papers}/${pap.id}/delete-preview`).expect(200)).body).toMatchObject({
      canDelete: true,
      hasHistory: true,
      tasks: [],
    });
    await http(app.getHttpServer()).delete(`${papers}/${pap.id}?expectedVersion=2`).set(auth()).expect(200);

    // Private revisions remain protected after later public revision + concurrent edit/visibility serialization
    const pPap = (
      await http(app.getHttpServer())
        .post(papers)
        .set(auth())
        .send({ title: '私卷', items: [{ questionVersionId: priv.versionId }] })
        .expect(201)
    ).body;
    const pubQ = (await setVis(questions, priv.id, 'public', 1, 'admin').expect(200)).body;
    const stillPrivate = await setVis(papers, pPap.id, 'public', 1).expect(409);
    expect(stillPrivate.body).toMatchObject({
      code: 'PRIVATE_PAPER_QUESTION',
      questionVersionId: priv.versionId,
    });
    const drfP = (
      await http(app.getHttpServer())
        .patch(`${papers}/${pPap.id}`)
        .set(auth())
        .send({
          title: '换题',
          expectedVersion: 1,
          visibility: 'public',
          items: [{ questionVersionId: pubQ.versionId }],
        })
        .expect(200)
    ).body;
    expect(drfP.visibility).toBe('private');
    await setVis(papers, pPap.id, 'public', drfP.version).expect(200);
    await get(`${questions}/${priv.id}?versionId=${priv.versionId}`, 'peer').expect(404);
    await get(`${papers}/${pPap.id}?versionId=${pPap.versionId}`, 'peer').expect(404);
    await get(`${papers}/${pPap.id}`, 'peer').expect(200);
    await http(app.getHttpServer())
      .post(questions)
      .set(auth())
      .send({ ...question, defaultPoints: 1.005 })
      .expect(400);
    const tf = (await postQ({ type: 'true_false', correctOptionIds: ['true'], options: undefined })).body;
    const races = await Promise.all([
      setVis(questions, tf.id, 'private', 1),
      http(app.getHttpServer())
        .patch(`${questions}/${tf.id}`)
        .set(auth())
        .send({ ...question, title: '竞', expectedVersion: 1 }),
    ]);
    expect(races.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(races.find((r) => r.status === 409)?.body.code).toBe('CONTENT_VERSION_CHANGED');
    const curTf = (await get(`${questions}/${tf.id}`).expect(200)).body;
    expect((await setVis(questions, tf.id, curTf.visibility, 1).expect(409)).body.code).toBe(
      'CONTENT_VERSION_CHANGED',
    );
  });

  it('suggests bounded escaped tags and searches exact numbers, dates & timezones without matching hidden fields', async () => {
    const tagPath = `${root}/question-tags`;
    const q1 = (
      await postQ({
        title: 'Web101',
        knowledgeType: '路由基础',
        tags: ['Wireshark', '100%确定', '_分隔符', '第2班'],
        defaultPoints: 3.25,
      })
    ).body;
    const q2 = (
      await postQ({ title: '路由复习', defaultPoints: 3, visibility: 'private', tags: ['本人私有'] })
    ).body;
    await postQ({ visibility: 'private', tags: ['他人私有'] }, 'peer');
    expect((await get(tagPath).expect(200)).body.items).toEqual(
      expect.arrayContaining(['100%确定', 'Wireshark', '_分隔符', '本人私有']),
    );
    for (const [search, items] of [
      [' WiRe ', ['Wireshark']],
      ['%', ['100%确定']],
      ['_', ['_分隔符']],
      ['不存在', []],
    ] as const) {
      expect((await get(tagPath, 'reader').query({ search }).expect(200)).body).toEqual({
        items,
        truncated: false,
      });
    }
    const gen = Array.from({ length: 51 }, (_, i) => `容量${String(i).padStart(2, '0')}`);
    for (let s = 0; s < gen.length; s += 20) await postQ({ tags: gen.slice(s, s + 20) });
    expect((await get(tagPath).query({ search: '容量' }).expect(200)).body).toEqual({
      items: gen.slice(0, 50),
      truncated: true,
    });

    const q3 = (await postQ({ title: '其他理论题' })).body;
    const q4 = (await postQ({ title: '路由复习2', defaultPoints: 3 })).body;
    const mkP = async (title: string, items: Array<{ versionId: string; points: number }>) =>
      (
        await http(app.getHttpServer())
          .post(papers)
          .set(auth())
          .send({
            title,
            visibility: 'public',
            items: items.map((e) => ({ questionVersionId: e.versionId, points: e.points })),
          })
          .expect(201)
      ).body;
    const p3 = await mkP('综合测验', [
      { versionId: q1.versionId, points: 1 },
      { versionId: q3.versionId, points: 1 },
      { versionId: q4.versionId, points: 8 },
    ]);
    const pBig = await mkP('综合测验二 · 4题与400分', [{ versionId: q1.versionId, points: 35 }]);
    const pPts = await mkP('短测', [{ versionId: q1.versionId, points: 3 }]);
    await scoped(async () => {
      await db.platformUser.update({ where: { id: id('owner') }, data: { loginUsername: id('hidden-404') } });
      await db.theoryPaper.updateMany({
        where: { id: { in: [p3.id, pBig.id, pPts.id] } },
        data: { createdAt: new Date('2026-02-28T16:30:00Z') },
      });
    });
    const lk = async (p: string, q: string, extra: Record<string, unknown> = {}) =>
      (
        await get(p, 'peer')
          .query({ q, ...extra })
          .expect(200)
      ).body;
    expect(await lk(papers, '3题')).toMatchObject({ total: 1, items: [{ id: p3.id }] });
    expect(await lk(papers, '3 分')).toMatchObject({ total: 1, items: [{ id: pPts.id }] });
    expect(await lk(papers, '30')).toMatchObject({ total: 0 });
    expect(await lk(papers, '4题')).toMatchObject({ total: 0 });
    expect(await lk(papers, '2026年3月1日')).toMatchObject({ total: 3 });
    expect(await lk(papers, '2026/02/28 11:30', { timeZone: 'America/New_York' })).toMatchObject({
      total: 3,
    });
    expect(await lk(papers, '2026/02/28 11:30')).toMatchObject({ total: 0 });
    await get(papers, 'peer').query({ q: '2026年', timeZone: 'Not/AZone' }).expect(400);
    expect(await lk(questions, 'hidden-404')).toMatchObject({ total: 0 });
    expect(await lk(questions, '教师参考答案')).toMatchObject({ total: 0 });
    expect(q2.id).toBeTruthy();
  });
});
