import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import http from 'supertest';
import { ADMIN_REPOSITORY } from '../src/admin/admin.repository';
import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { OidcJwtVerifier } from '../src/admin/oidc-jwt-verifier';
import { OidcPrincipalResolver } from '../src/admin/oidc-principal-resolver';
import { KeycloakIdentityService } from '../src/auth/keycloak-identity.service';
import { runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { configureApp } from '../src/bootstrap/configure-app';
import { PrismaService } from '../src/database/prisma.service';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingTheoryContentController } from '../src/teaching/teaching-theory-content.controller';
import { TeachingTheoryContentService } from '../src/teaching/teaching-theory-content.service';
import type { TheoryQuestionInput, TheoryVisibility } from '../src/teaching/theory-content-contract';

const databaseUrl = process.env.THEORY_CONTENT_TEST_DATABASE_URL;
const issuer = 'https://test.invalid/realms/theory-content';
const root = '/admin/teaching/theory';
const questions = `${root}/questions`;
const papers = `${root}/papers`;
const question: TheoryQuestionInput = {
  title: '网络协议分类', description: '比较三种协议', prompt: '选择题面所指的选项。', type: 'single_choice',
  knowledgeType: '网络基础', tags: ['协议', '理论'], defaultPoints: 2.5,
  options: [{ id: 'first', text: '选项甲' }, { id: 'second', text: '选项乙' }],
  correctOptionIds: ['second'], explanation: '教师参考答案',
};

(databaseUrl ? describe : describe.skip)('theory content HTTP and PostgreSQL', () => {
  let db: PrismaService;
  let app: INestApplication;
  let service: TeachingTheoryContentService;
  let prefix: string;
  const id = (name: string) => `${prefix}-${name}`;
  const env = { ...process.env };
  const auth = (role = 'owner') => ({ authorization: `Bearer ${id(role)}.fixture.signature`, 'x-cloud-workspace-id': id('east') });
  const request = (role: string): AuthenticatedPlatformRequest => {
    const adminUser = { id: id(role), username: role, role: 'user' as const };
    return { headers: auth(role), adminUser, authContext: { user: adminUser, source: 'web', oauthClientId: 'cyber-range' } };
  };

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (url.pathname !== '/theory_content_test' || !['localhost', '127.0.0.1', 'theory-content-postgres', 'teaching-ci-postgres'].includes(url.hostname)) {
      throw new Error('Theory content tests require their dedicated isolated database');
    }
    Object.assign(process.env, { PLATFORM_RBAC_MODE: 'enforce', PLATFORM_AUTH_MODE: 'keycloak', OIDC_ISSUER: issuer, OIDC_UNIFIED_CLIENT_ID: 'cyber-range' });
    db = new PrismaService({ datasources: { db: { url: databaseUrl! } } });
    const access = new PlatformAccessService(db);
    await access.ensurePresetRoles();
    const module = await Test.createTestingModule({
      controllers: [TeachingTheoryContentController],
      providers: [AdminAuthGuard, OidcPrincipalResolver, TeachingTheoryContentService, TeachingClassService,
        { provide: PrismaService, useValue: db },
        { provide: PlatformAccessService, useValue: access },
        { provide: OidcJwtVerifier, useValue: { verifyAccessToken: (token: string) => ({ issuer, subject: token.split('.')[0], authorizedParty: 'cyber-range' }) } },
        { provide: KeycloakIdentityService, useValue: { confirmActive: async (subject: string) => ({ username: subject }) } },
        { provide: ADMIN_REPOSITORY, useValue: { getPlatformUserByOidcIdentity: (oidcIssuer: string, oidcSubject: string) =>
          db.platformUser.findUnique({ where: { oidcIssuer_oidcSubject: { oidcIssuer, oidcSubject } } }) } }],
    }).compile();
    app = module.createNestApplication();
    configureApp(app);
    await app.init();
    service = module.get(TeachingTheoryContentService);
  });

  beforeEach(async () => runInSystemCloudWorkspaceScope(async () => {
    prefix = `theory-${randomUUID().slice(0, 8)}`;
    await db.cloudWorkspace.createMany({ data: ['east', 'west'].map(name => ({ id: id(name), provider: 'alibaba_cloud', accountUid: id(`uid-${name}`), displayName: name })) });
    await db.platformRole.create({ data: { id: id('read-role'), key: id('read-role'), name: '题卷只读', description: '',
      permissions: { create: ['module.teaching.access', 'teaching.question.read', 'teaching.paper.read'].map(permission => ({ permission })) } } });
    for (const name of ['owner', 'peer', 'reader', 'other', 'no-content', 'admin']) {
      const workspaceId = name === 'admin' ? null : id(name === 'other' ? 'west' : 'east');
      await db.platformUser.create({ data: { id: id(name), username: id(name), loginUsername: id(name), displayName: name,
        passwordHash: '', oidcIssuer: issuer, oidcSubject: id(name), cloudWorkspaceId: workspaceId } });
      if (workspaceId) await db.workspaceMembership.create({ data: { id: randomUUID(), userId: id(name), cloudWorkspaceId: workspaceId, source: 'fixture' } });
      await db.userRoleAssignment.create({ data: { id: id(`grant-${name}`), userId: id(name),
        roleId: name === 'admin' ? 'role-platform-admin' : name === 'reader' ? id('read-role') : name === 'no-content' ? 'role-learner' : 'role-teacher',
        scopeType: name === 'peer' ? 'class' : name === 'admin' || name === 'no-content' ? 'platform' : 'workspace',
        scopeId: name === 'peer' ? id('class') : name === 'no-content' ? '' : workspaceId ?? '' } });
    }
    await db.teachingClass.create({ data: { id: id('class'), name: '理论练习班', cloudWorkspaceId: id('east'),
      createdByUserId: id('owner'), expiresAt: new Date('2099-01-01'),
      teachers: { create: [{ userId: id('owner') }, { userId: id('peer') }] } } });
  }));

  afterAll(async () => {
    await app?.close();
    process.env = env;
  });

  const postQuestion = (fields: Partial<TheoryQuestionInput> = {}, role = 'owner') =>
    http(app.getHttpServer()).post(questions).set(auth(role)).send({ ...question, ...fields }).expect(201);
  const get = (path: string, role = 'owner') => http(app.getHttpServer()).get(path).set(auth(role));
  const setVisibility = (path: string, contentId: string, visibility: TheoryVisibility, expectedVersion: number, role = 'owner') =>
    http(app.getHttpServer()).patch(`${path}/${contentId}/visibility`).set(auth(role)).send({ visibility, expectedVersion });

  it('reads selected practical scores in order and rejects a batch containing an inaccessible version', async () => {
    const root = (await postQuestion()).body;
    const versions = await runInSystemCloudWorkspaceScope(() => db.$transaction([2, 3, 4].map(version =>
      db.theoryQuestionVersion.create({ data: { questionId: root.id, version, type: 'practical',
        visibility: version === 4 ? 'private' : 'public', title: '资料核对', prompt: '核对资料。',
        description: '', tags: [], options: [], correctOptionIds: [], explanation: '', defaultPoints: version,
        subquestions: [{ id: 'part', prompt: '记录数量', points: version, answers: ['4'] }],
      } }))));
    const scores = (versionIds: string[], role = 'peer') => http(app.getHttpServer())
      .post(`${questions}/selection-scores`).set(auth(role)).send({ versionIds });
    const selected = [versions[1], versions[0]];
    const response = await scores(selected.map(v => v.id)).expect(200);
    expect(response.body).toEqual(selected.map(v => ({ questionId: root.id, versionId: v.id,
      subquestions: [{ id: 'part', prompt: '记录数量', points: v.version }] })));
    await scores([versions[0].id, versions[2].id]).expect(404);
    await scores([versions[2].id], 'owner').expect(200);
    await scores([versions[0].id], 'no-content').expect(403);
    await scores([versions[0].id, versions[0].id]).expect(400);
  });

  it('requires a real learner resource on create, edit and copy while preserving historical answers and records', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const directory = await mkdtemp(join(tmpdir(), 'practical-resource-'));
    Object.assign(process.env, { TEACHING_ATTACHMENT_ENVIRONMENT:'local-preview', TEACHING_ATTACHMENT_STORAGE:'local-preview', TEACHING_ATTACHMENT_LOCAL_ROOT:directory });
    const input = { title:'资料题', type:'practical', prompt:'读取资料回答。', subquestions:[{id:'flag',prompt:'Flag 1',points:2,answers:[' A ','B']}] };
    const post = (body: object) => http(app.getHttpServer()).post(questions).set(auth()).send(body);
    try {
      await post(input).expect(400);
      await post({...input, teacherWp:'# 教师参考'}).expect(400);
      await post({...input, attachmentIds:['missing']}).expect(404);
      const file = (await http(app.getHttpServer()).post(`${root}/attachments`).set(auth()).attach('file',Buffer.from('dataset'),'data.txt').expect(201)).body;
      const saved = (await post({...input,attachmentIds:[file.id],teacherWpFile:{name:'notes.md',content:'# notes'}}).expect(201)).body;
      expect(saved).toMatchObject({teacherWpFilename:'notes.md',attachments:[file],subquestions:input.subquestions});
      const path = `${questions}/${saved.id}`;
      await get(path).expect(200).expect(r => expect(r.body.teacherWpFilename).toBe('notes.md'));
      await http(app.getHttpServer()).patch(path).set(auth()).send({...input,expectedVersion:1,attachmentIds:[]}).expect(400);
      await http(app.getHttpServer()).post(`${path}/copy`).set(auth()).send({}).expect(201).expect(r => expect(r.body.subquestions).toEqual(input.subquestions));
      await rm(directory,{force:true,recursive:true});
      await http(app.getHttpServer()).patch(path).set(auth()).send({...input,expectedVersion:1,attachmentIds:[file.id]}).expect(502);
      await http(app.getHttpServer()).post(`${path}/copy`).set(auth()).send({}).expect(502);
      const legacy = await runInSystemCloudWorkspaceScope(async () => {
        const revision = await db.theoryQuestionVersion.create({data:{questionId:saved.id,version:2,visibility:'private',type:'practical',title:input.title,
          prompt:input.prompt,description:'',options:[],correctOptionIds:[],tags:[],explanation:'',defaultPoints:2,subquestions:input.subquestions}});
        await db.theoryQuestion.update({where:{id:saved.id},data:{visibility:'private',currentVersionId:revision.id}});
        return revision;
      });
      await http(app.getHttpServer()).post(`${path}/copy`).set(auth()).send({}).expect(400);
      await get(`${path}?versionId=${saved.versionId}`).expect(200).expect(r => expect(r.body).toMatchObject({versionId:saved.versionId,subquestions:input.subquestions}));
      await setVisibility(questions,saved.id,'public',legacy.version).expect(400);
    } finally { await rm(directory,{force:true,recursive:true}); }
  });

  it('keeps platform and personal pools separate, filters before pagination, and withholds answers from all list rows', async () => {
    const own = (await postQuestion()).body;
    const privateQuestion = (await postQuestion({ title: '仅创建人可读', visibility: 'private' })).body;
    const peer = (await postQuestion({ title: '多选数据', type: 'multiple_choice', correctOptionIds: ['first', 'second'] }, 'peer')).body;
    const west = await http(app.getHttpServer()).post(questions).set({ ...auth('other'), 'x-cloud-workspace-id': id('west') })
      .send({ ...question, title: '其它空间' }).expect(201);
    const filtered = (await get(`${questions}?view=platform&tag=协议&knowledgeType=网络基础&type=single_choice&authorId=${id('owner')}&pageSize=1`, 'peer').expect(200)).body;
    expect(filtered).toMatchObject({ total: 1, page: 1, pageSize: 1, items: [{ id: own.id, visibility: 'public', createdByUserId: id('owner') }] });
    expect(filtered.items[0]).not.toHaveProperty('correctOptionIds');
    expect(filtered.items[0]).not.toHaveProperty('options');
    expect(filtered.items[0]).not.toHaveProperty('prompt');
    expect((await get(`${questions}/authors`, 'peer').expect(200)).body).toEqual({
      items: [{ id: id('owner'), displayName: 'owner' }, { id: id('peer'), displayName: 'peer' }], truncated: false,
    });
    expect((await get(`${questions}?view=mine`, 'peer').expect(200)).body.items.map((row: { id: string }) => row.id)).toEqual([peer.id]);
    expect((await get(`${questions}?view=mine`, 'admin').expect(200)).body.total).toBe(0);
    const publicDetail = await get(`${questions}/${own.id}`, 'reader').expect(200);
    expect(publicDetail.headers['cache-control']).toBe('no-store');
    expect(publicDetail.body).toMatchObject({ correctOptionIds: ['second'], allowedActions: { edit: false, delete: false, copy: false } });
    await get(`${questions}/${privateQuestion.id}`, 'peer').expect(404);
    await get(`${questions}/${west.body.id}`, 'admin').expect(404);
    await get(questions, 'no-content').expect(403);
    await http(app.getHttpServer()).post(questions).set(auth('reader')).send(question).expect(403);
    await runInSystemCloudWorkspaceScope(() => db.classTeacher.delete({ where: { classId_userId: { classId: id('class'), userId: id('peer') } } }));
    await get(questions, 'peer').expect(403);
  });

  it('pins published and copied versions, keeps source history immutable, and rejects conflicting references', async () => {
    const source = (await postQuestion()).body;
    const privateQuestion = (await postQuestion({ title: '私有题', visibility: 'private' })).body;
    const savePaper = (body: unknown) => http(app.getHttpServer()).post(papers).set(auth()).send(body as object);
    const privateRejected = await savePaper({ title: '公开卷', visibility: 'public', items: [{ questionVersionId: privateQuestion.versionId }] }).expect(409);
    expect(privateRejected.body.code).toBe('PRIVATE_PAPER_QUESTION');
    const paper = (await savePaper({ title: '理论卷', visibility: 'public', items: [{ questionVersionId: source.versionId, points: 3.25 }] }).expect(201)).body;
    const republish = http(app.getHttpServer()).patch(`${questions}/${source.id}`).set(auth()).send({
      ...question, title: '新版原题', correctOptionIds: ['first'], expectedVersion: source.version, visibility: 'private',
    });
    const updated = (await republish.expect(200)).body;
    expect(updated).toMatchObject({ createdAt: source.createdAt, visibility: 'public' });
    expect(updated.versionId).not.toBe(source.versionId);
    expect((await get(`${questions}/${source.id}?versionId=${source.versionId}`).expect(200)).body.correctOptionIds).toEqual(['second']);
    await http(app.getHttpServer()).patch(`${questions}/${source.id}`).set(auth('peer')).send({ ...question, expectedVersion: 2 }).expect(403);
    const visibility = await setVisibility(questions, source.id, 'private', 2).expect(409);
    expect(visibility.body).toMatchObject({ code: 'QUESTION_IN_PUBLIC_PAPER', papers: [{ id: paper.id }] });
    const copied = (await http(app.getHttpServer()).post(`${papers}/${paper.id}/copy`).set(auth('peer')).send({ versionId: paper.versionId }).expect(201)).body;
    expect(copied).toMatchObject({ visibility: 'private', createdByUserId: id('peer'), totalPoints: 3.25,
      items: [{ questionVersionId: source.versionId, points: 3.25, question: { title: source.title } }] });
    expect(copied.id).not.toBe(paper.id);
    expect(copied.items[0].question).not.toHaveProperty('correctOptionIds');
    const published = await runInSystemCloudWorkspaceScope(() => db.$transaction(tx =>
      service.getPublishablePaperVersion(request('peer'), paper.versionId, id('east'), id('class'), tx)));
    expect(published.items[0].questionVersion.correctOptionIds).toEqual(['second']);
    expect(published.items[0].points.toString()).toBe('3.25');
    await expect(runInSystemCloudWorkspaceScope(() => db.theoryQuestionVersion.update({
      where: { id: source.versionId }, data: { prompt: '不允许覆盖' },
    }))).rejects.toThrow('immutable');
    const error = await http(app.getHttpServer()).delete(`${questions}/${source.id}?expectedVersion=2`).set(auth()).expect(409);
    expect(error.body.code).toBe('QUESTION_REFERENCED');
    const stale = await http(app.getHttpServer()).patch(`${papers}/${paper.id}`).set(auth()).send({
      title: '较旧编辑', expectedVersion: 0, items: [{ questionVersionId: source.versionId }],
    }).expect(409);
    expect(stale.body.code).toBe('CONTENT_VERSION_CHANGED');
    await runInSystemCloudWorkspaceScope(() => db.theoryAssessmentTask.create({ data: {
      id: id('task'), classId: id('class'), createdByUserId: id('owner'), paperVersionId: paper.versionId,
      operationId: id('task'), requestHash: id('hash'), title: '固定版本考核', description: '', className: '理论练习班',
      paperTitle: paper.title, questions: [], totalPoints: 3.25, opensAt: new Date('2098-01-01T08:00:00Z'),
      closesAt: new Date('2098-01-01T10:00:00Z'), maxAttempts: 1, aggregation: 'highest', publishedAt: new Date(),
    } }));
    const referencedPaper = await http(app.getHttpServer()).delete(`${papers}/${paper.id}?expectedVersion=1`).set(auth()).expect(409);
    expect(referencedPaper.body.code).toBe('PAPER_REFERENCED');
    await setVisibility(papers, paper.id, 'private', paper.version, 'peer').expect(403);
    const withdrawn = (await setVisibility(papers, paper.id, 'private', paper.version).expect(200)).body;
    await get(`${papers}/${paper.id}`, 'peer').expect(404);
    expect((await get(`${papers}/${paper.id}`).expect(200)).body).toMatchObject({
      versionId: withdrawn.versionId, totalPoints: 3.25, items: [{ position: 1, questionVersionId: source.versionId, points: 3.25 }],
    });
    const hiddenQuestion = (await setVisibility(questions, source.id, 'private', updated.version).expect(200)).body;
    await get(`${questions}/${source.id}?versionId=${source.versionId}`, 'peer').expect(404);
    expect((await get(`${questions}/${source.id}`).expect(200)).body).toMatchObject({
      versionId: hiddenQuestion.versionId, title: updated.title, correctOptionIds: ['first'],
    });
    expect(await runInSystemCloudWorkspaceScope(() => db.theoryAssessmentTask.findUnique({
      where: { id: id('task') }, include: { paperVersion: { include: { items: true } } },
    }))).toMatchObject({ paperVersionId: paper.versionId, paperVersion: {
      visibility: 'public', items: [{ questionVersionId: source.versionId }],
    } });
  });

  it('validates options and decimal points, and serializes updates for one current version', async () => {
    await http(app.getHttpServer()).post(questions).set(auth()).send({ ...question, correctOptionIds: ['unknown'] }).expect(400);
    await http(app.getHttpServer()).post(questions).set(auth()).send({ ...question, defaultPoints: 1.005 }).expect(400);
    const boolean = (await postQuestion({ type: 'true_false', correctOptionIds: ['true'], options: undefined })).body;
    expect(boolean.options).toEqual([{ id: 'true', text: '正确' }, { id: 'false', text: '错误' }]);
    const edits = await Promise.all(['甲', '乙'].map(title =>
      http(app.getHttpServer()).patch(`${questions}/${boolean.id}`).set(auth()).send({ ...question, title, expectedVersion: 1 })));
    expect(edits.map(result => result.status).sort()).toEqual([200, 409]);
    const removed = await http(app.getHttpServer()).delete(`${questions}/${boolean.id}?expectedVersion=2`).set(auth()).expect(200);
    expect(removed.body.deleted).toBe(true);
    await get(`${questions}/${boolean.id}`).expect(404);
    expect(await runInSystemCloudWorkspaceScope(() => db.theoryQuestionVersion.count({ where: { questionId: boolean.id } }))).toBe(2);
  });

  it('checks unfinished references across paper versions, hides other classes, and retains ended task papers on deletion', async () => {
    const source = (await postQuestion()).body;
    const old = (await http(app.getHttpServer()).post(papers).set(auth()).send({
      title: '初版试卷', items: [{ questionVersionId: source.versionId, points: 3.25 }],
    }).expect(201)).body;
    const current = (await http(app.getHttpServer()).patch(`${papers}/${old.id}`).set(auth()).send({
      title: '第二版卷名', expectedVersion: 1, items: [{ questionVersionId: source.versionId, points: 4 }],
    }).expect(200)).body;
    const edition = `${papers}/${old.id}`;
    const preview = `${edition}/delete-preview`;
    const remove = () => http(app.getHttpServer()).delete(`${edition}?expectedVersion=2`).set(auth());
    const frozen = [{ id: 'frozen', type: 'single_choice', title: '原题', stem: '选择一项', points: 3.25,
      options: [{ id: 'A', text: '甲' }, { id: 'B', text: '乙' }], correctOptionIds: ['A'] }];
    const makeTask = (key: string, classKey: string, title: string, publishedAt: Date | null, closesAt: Date) => ({
      id: id(key), classId: id(classKey), createdByUserId: id('peer'), operationId: id(key), requestHash: id(key),
      title, description: '', className: classKey, paperTitle: old.title, paperVersionId: old.versionId, questions: frozen,
      totalPoints: 3.25, opensAt: new Date('2019-01-01'), closesAt, publishedAt, maxAttempts: 1, aggregation: 'highest',
    });
    await runInSystemCloudWorkspaceScope(async () => {
      await db.teachingClass.create({ data: { id: id('unbound'), name: '其他班级', cloudWorkspaceId: id('east'),
        createdByUserId: id('peer'), expiresAt: new Date('2099-01-01'), teachers: { create: { userId: id('peer') } } } });
      await db.theoryAssessmentTask.createMany({ data: [
        makeTask('hidden', 'unbound', '其他班级的任务名称', new Date(), new Date('2098-02-01')),
        makeTask('draft', 'class', '仍可编辑的草稿', null, new Date('2020-02-01')),
        makeTask('ended', 'class', '往期考核', new Date('2019-01-01'), new Date('2020-02-01')),
      ] });
    });
    await get(preview, 'reader').expect(403);
    await get(preview, 'peer').expect(404);
    const blocking = (await get(preview).expect(200)).body;
    expect(blocking).toMatchObject({ title: current.title, canDelete: false, hasHistory: true, tasks: [{ title: '仍可编辑的草稿' }] });
    expect(JSON.stringify(blocking)).not.toContain('其他班级');
    await remove().expect(409);
    await runInSystemCloudWorkspaceScope(() => db.theoryAssessmentTask.delete({ where: { id: id('draft') } }));
    expect((await get(preview).expect(200)).body).toMatchObject({ canDelete: false, tasks: [] });
    expect((await remove().expect(409)).body.code).toBe('PAPER_REFERENCED');
    await runInSystemCloudWorkspaceScope(() => db.theoryAssessmentTask.delete({ where: { id: id('hidden') } }));
    expect((await get(preview).expect(200)).body).toMatchObject({ canDelete: true, hasHistory: true, tasks: [] });
    expect((await get(`${papers}?view=mine`).expect(200)).body.items.find((item: { id: string }) => item.id === old.id).allowedActions.delete).toBe(true);
    await remove().expect(200);
    await get(edition).expect(404);
    expect((await get(`${papers}?view=mine`).expect(200)).body.items).toHaveLength(0);
    expect(await runInSystemCloudWorkspaceScope(() => db.theoryAssessmentTask.findUnique({
      where: { id: id('ended') }, include: { paperVersion: { select: { title: true } } },
    }))).toMatchObject({ paperTitle: old.title, paperVersionId: old.versionId, paperVersion: { title: old.title }, questions: frozen });
  });

  it('keeps previously private revisions protected when a later question and paper revision are public', async () => {
    const privateQuestion = (await postQuestion({ title: '早期私题', visibility: 'private' })).body;
    const privatePaper = (await http(app.getHttpServer()).post(papers).set(auth()).send({
      title: '早期私卷', items: [{ questionVersionId: privateQuestion.versionId }],
    }).expect(201)).body;
    const publicQuestionResponse = await setVisibility(questions, privateQuestion.id, 'public', 1, 'admin').expect(200);
    expect(publicQuestionResponse.headers['cache-control']).toBe('no-store');
    const publicQuestion = publicQuestionResponse.body;
    expect(publicQuestion).toEqual({ id: privateQuestion.id, versionId: expect.any(String), version: 2, visibility: 'public' });
    const stillPrivate = await setVisibility(papers, privatePaper.id, 'public', 1).expect(409);
    expect(stillPrivate.body).toMatchObject({ code: 'PRIVATE_PAPER_QUESTION', questionVersionId: privateQuestion.versionId });
    const draft = (await http(app.getHttpServer()).patch(`${papers}/${privatePaper.id}`).set(auth()).send({
      title: '更新试卷选题', expectedVersion: 1, visibility: 'public', items: [{ questionVersionId: publicQuestion.versionId }],
    }).expect(200)).body;
    expect(draft.visibility).toBe('private');
    const published = (await setVisibility(papers, privatePaper.id, 'public', draft.version).expect(200)).body;
    expect(published).toEqual({ id: privatePaper.id, versionId: expect.any(String), version: 3, visibility: 'public' });
    await get(`${questions}/${privateQuestion.id}?versionId=${privateQuestion.versionId}`, 'peer').expect(404);
    await get(`${papers}/${privatePaper.id}?versionId=${privatePaper.versionId}`, 'peer').expect(404);
    await get(`${papers}/${privatePaper.id}`, 'peer').expect(200);
    const oldVersion = await get(`${papers}/${privatePaper.id}?versionId=${privatePaper.versionId}`).expect(200);
    expect(oldVersion.body).toMatchObject({ visibility: 'private', allowedActions: { edit: false, delete: false } });
    await expect(runInSystemCloudWorkspaceScope(() => db.$transaction(tx =>
      service.getPublishablePaperVersion(request('peer'), privatePaper.versionId, id('east'), id('class'), tx))))
      .rejects.toThrow('试卷版本不存在或无权使用');
  });

  it('checks visibility permissions and serializes visibility changes with edits and deletion', async () => {
    const own = (await postQuestion()).body;
    await setVisibility(questions, own.id, 'private', 1, 'peer').expect(403);
    await setVisibility(questions, own.id, 'private', 1, 'reader').expect(403);
    await setVisibility(questions, own.id, 'private', 1, 'other').expect(403);
    await http(app.getHttpServer()).patch(`${questions}/${own.id}/visibility`).set(auth()).send({ expectedVersion: 1 }).expect(400);
    expect((await setVisibility(questions, own.id, 'public', 1).expect(200)).body)
      .toEqual({ id: own.id, versionId: own.versionId, version: 1, visibility: 'public' });
    const writes = await Promise.all([
      setVisibility(questions, own.id, 'private', 1),
      http(app.getHttpServer()).patch(`${questions}/${own.id}`).set(auth()).send({ ...question, title: '同时编辑', expectedVersion: 1 }),
    ]);
    expect(writes.map(result => result.status).sort()).toEqual([200, 409]);
    expect(writes.find(result => result.status === 409)?.body.code).toBe('CONTENT_VERSION_CHANGED');
    const current = (await get(`${questions}/${own.id}`).expect(200)).body;
    const stale = await setVisibility(questions, own.id, current.visibility, 1).expect(409);
    expect(stale.body.code).toBe('CONTENT_VERSION_CHANGED');
    const paper = (await http(app.getHttpServer()).post(papers).set(auth()).send({
      title: '同时删除', items: [{ questionVersionId: own.versionId }],
    }).expect(201)).body;
    const publicQuestion = (await setVisibility(questions, own.id, 'public', current.version).expect(200)).body;
    expect(publicQuestion.visibility).toBe('public');
    const deletion = await Promise.all([
      setVisibility(papers, paper.id, 'public', 1),
      http(app.getHttpServer()).delete(`${papers}/${paper.id}?expectedVersion=1`).set(auth()),
    ]);
    expect(deletion.filter(result => result.status === 200)).toHaveLength(1);
    expect(deletion[1].status === 200 ? deletion[0].status : deletion[1].status).toBe(deletion[1].status === 200 ? 404 : 409);
  });

  it('suggests bounded current tags from public questions and personal private questions in the resolved workspace', async () => {
    const tagPath = `${root}/question-tags`;
    const own = (await postQuestion({ tags: ['历史标签'] })).body;
    await http(app.getHttpServer()).patch(`${questions}/${own.id}`).set(auth()).send({
      ...question, expectedVersion: own.version, tags: ['Wireshark', '100%确定', '_分隔符', '   Wireshark   '],
    }).expect(200);
    await postQuestion({ visibility: 'private', tags: ['本人私有', 'Wireshark'] });
    await postQuestion({ visibility: 'private', tags: ['他人私有'] }, 'peer');
    await postQuestion({ tags: ['公开标签', 'Wireshark'] }, 'peer');
    await http(app.getHttpServer()).post(questions).set({ ...auth('other'), 'x-cloud-workspace-id': id('west') })
      .send({ ...question, tags: ['外部空间'] }).expect(201);
    const removed = (await postQuestion({ tags: ['已删除'] })).body;
    await http(app.getHttpServer()).delete(`${questions}/${removed.id}?expectedVersion=1`).set(auth()).expect(200);
    const all = await get(tagPath).expect(200);
    expect(all.headers['cache-control']).toBe('no-store');
    expect(all.body.truncated).toBe(false);
    expect([...all.body.items].sort()).toEqual(['100%确定', 'Wireshark', '_分隔符', '公开标签', '本人私有']);
    expect((await get(tagPath, 'admin').expect(200)).body.items.sort()).toEqual(['100%确定', 'Wireshark', '_分隔符', '公开标签']);
    expect((await get(tagPath, 'peer').expect(200)).body.items).toContain('他人私有');
    for (const [search, items] of [[' WiRe ', ['Wireshark']], ['%', ['100%确定']], ['_', ['_分隔符']], ['不存在', []]]) {
      expect((await get(tagPath, 'reader').query({ search }).expect(200)).body).toEqual({ items, truncated: false });
    }
    await get(tagPath, 'no-content').expect(403);
    const suggested = all.body.items.find((tag: string) => tag === '100%确定');
    const saved = (await postQuestion({ tags: [suggested, '新建标签'] })).body;
    expect((await get(`${questions}/${saved.id}`).expect(200)).body.tags).toEqual(['100%确定', '新建标签']);
    const generated = Array.from({ length: 51 }, (_, index) => `容量${String(index).padStart(2, '0')}`);
    for (let start = 0; start < generated.length; start += 20) await postQuestion({ tags: generated.slice(start, start + 20) });
    expect((await get(tagPath).query({ search: '容量' }).expect(200)).body).toEqual({ items: generated.slice(0, 50), truncated: true });
  });

  it('searches paper and question metadata across columns before pagination within the chosen pool', async () => {
    const q = (await postQuestion({ tags: ['Wireshark基础'] })).body;
    await postQuestion({ title: '未授权目录', visibility: 'private', tags: ['Wireshark基础'] }, 'peer');
    const needle = (path: string, value: string, view = 'platform') => get(`${path}?view=${view}&q=${encodeURIComponent(value)}&pageSize=1`);
    for (const term of ['网络基础 单选', 'WIRESHARK owner', '公开 网络协议', '2.5']) {
      expect((await needle(questions, term).expect(200)).body).toMatchObject({ total: 1, items: [{ id: q.id }] });
    }
    const hidden = await needle(questions, '教师参考答案').expect(200);
    expect(hidden.body.total).toBe(0);
    const paper = (await http(app.getHttpServer()).post(papers).set(auth()).send({ title: '综合测验', visibility: 'public', items: [{ questionVersionId: q.versionId, points: 32.5 }] }).expect(201)).body;
    const formatted = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date(paper.createdAt));
    for (const term of ['owner 32.5分', '1题 综合', formatted, '公开']) {
      expect((await needle(papers, term).expect(200)).body).toMatchObject({ total: 1, items: [{ id: paper.id }] });
    }
    expect((await needle(papers, '私有').expect(200)).body.total).toBe(0);
    expect((await needle(papers, '%').expect(200)).body.total).toBe(0);
  });

  it('searches exact catalog numbers and local dates without matching digits inside dates, times, or larger scores', async () => {
    const first = (await postQuestion({ title: 'Web101', knowledgeType: '路由基础', tags: ['第2班'], defaultPoints: 3.25 })).body;
    const second = (await postQuestion({ title: '其他理论题' })).body;
    const third = (await postQuestion({ title: '路由复习', defaultPoints: 3 })).body;
    const save = async (title: string, entries: { versionId: string; points: number }[], visibility = 'public') =>
      (await http(app.getHttpServer()).post(papers).set(auth()).send({
        title, visibility, items: entries.map(entry => ({ questionVersionId: entry.versionId, points: entry.points })),
      }).expect(201)).body;
    const three = await save('综合测验', [{ ...first, points: 1 }, { ...second, points: 1 }, { ...third, points: 8 }]);
    const large = await save('综合测验二 · 4题与400分的案例', [{ ...first, points: 35 }]);
    const points = await save('短测', [{ ...first, points: 3 }]);
    await save('私有短测', [{ ...first, points: 3 }], 'private');
    await runInSystemCloudWorkspaceScope(async () => {
      await db.platformUser.update({ where: { id: id('owner') }, data: { loginUsername: id('hidden-handle-404') } });
      await db.theoryPaper.updateMany({ where: { id: { in: [three.id, large.id, points.id] } },
        data: { createdAt: new Date('2026-02-28T16:30:00Z') } });
    });
    const lookup = async (path: string, q: string, params: Record<string, unknown> = {}) =>
      (await get(path, 'peer').query({ q, ...params }).expect(200)).body;
    expect(await lookup(papers, '3题')).toMatchObject({ total: 1, items: [{ id: three.id }] });
    expect(await lookup(papers, '3 分')).toMatchObject({ total: 1, items: [{ id: points.id }] });
    expect(await lookup(papers, '30')).toMatchObject({ total: 0, items: [] });
    expect(await lookup(papers, '35分')).toMatchObject({ total: 1, items: [{ id: large.id }] });
    expect(await lookup(papers, '4题')).toMatchObject({ total: 0 });
    expect(await lookup(papers, '400分')).toMatchObject({ total: 0 });
    const unfiltered = (await get(papers, 'peer').expect(200)).body.items.map((item: { id: string }) => item.id);
    const matching = unfiltered.filter((paperId: string) => [three.id, points.id].includes(paperId));
    for (const page of [1, 2, 3]) {
      const items = page <= 2 ? [{ id: matching[page - 1] }] : [];
      expect(await lookup(papers, '3', { page, pageSize: 1 })).toMatchObject({ total: 2, page, items });
    }
    for (const term of ['2026/03/01', '2026-3-1', '2026年3月1日', '2026年03月01日', '3月1日', '2026/3', '2026年', '0:30 owner']) {
      expect(await lookup(papers, term)).toMatchObject({ total: 3 });
    }
    for (const term of ['2026-02-29', '2026/13', '2026-3/1', '2026/03/01 13:30']) {
      expect(await lookup(papers, term)).toMatchObject({ total: 0, items: [] });
    }
    expect(await lookup(papers, '2026/02/28 11:30', { timeZone: 'America/New_York' })).toMatchObject({ total: 3 });
    expect(await lookup(papers, '2026/02/28 11:30')).toMatchObject({ total: 0 });
    await get(papers, 'peer').query({ q: '2026年', timeZone: 'Not/AZone' }).expect(400);
    expect(await lookup(papers, '2026年', { search: '综合', pageSize: 1 })).toMatchObject({ total: 2, items: [{ id: unfiltered.find((paperId: string) => [three.id, large.id].includes(paperId)) }] });
    expect(await lookup(questions, '101 2 路由基础')).toMatchObject({ total: 1, items: [{ id: first.id }] });
    expect(await lookup(questions, '3')).toMatchObject({ total: 1, items: [{ id: third.id }] });
    expect(await lookup(questions, 'hidden-handle-404')).toMatchObject({ total: 0 });
  });

  it('requires the module and capability to intersect at the same currently bound class', async () => {
    await postQuestion();
    await runInSystemCloudWorkspaceScope(async () => {
      await db.teachingClass.create({ data: { id: id('second-class'), name: '另一个班', cloudWorkspaceId: id('east'),
        createdByUserId: id('owner'), expiresAt: new Date('2099-01-01'),
        teachers: { create: [{ userId: id('peer') }] } } });
      await db.userRoleAssignment.delete({ where: { id: id('grant-peer') } });
      for (const [name, permissions, classId] of [
        ['module', ['module.teaching.access'], id('class')],
        ['content', ['teaching.question.read', 'teaching.question.manage'], id('second-class')],
      ] as const) {
        await db.platformRole.create({ data: { id: id(name), key: id(name), name, description: '',
          permissions: { create: permissions.map(permission => ({ permission })) } } });
        await db.userRoleAssignment.create({ data: { id: id(`grant-${name}`), userId: id('peer'), roleId: id(name), scopeType: 'class', scopeId: classId } });
      }
    });
    await get(questions, 'peer').expect(403);
    await http(app.getHttpServer()).post(questions).set(auth('peer')).send(question).expect(403);
    await runInSystemCloudWorkspaceScope(() => db.userRoleAssignment.update({
      where: { id: id('grant-module') }, data: { scopeId: id('second-class') },
    }));
    await get(questions, 'peer').expect(200);
    await postQuestion({ title: '同班授权可建题目' }, 'peer');
  });
});
