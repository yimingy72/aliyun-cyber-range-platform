import { requirePublishedTaskTemplateSource } from '../src/teaching/teaching-template-source';
const {seedTeachingTemplate}=require('./fixtures/teaching-template.cjs');
import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'supertest';
import { encryptCloudCredential } from '../src/admin/cloud-credential-encryption';
import { CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { RangeInstancesService } from '../src/admin/range-instances.service';
import { RangeTemplatesService } from '../src/admin/range-templates.service';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import { CidrPoolService } from '../src/provisioning/cidr-pool.service';
import { LearnerEnvironmentService } from '../src/teaching/learner-environment.service';
import { SystemConfigService } from '../src/admin/system-config.service';
import { frozenTeachingImage, requireTeachingImageSource } from '../src/teaching/teaching-image-source';
import { frozenQuestions } from '../src/assessment/theory-assessment-paper';
import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { LearningTheoryAssessmentController, TeachingTheoryAssessmentController } from '../src/assessment/theory-assessment.controller';
import { TheoryAssessmentService } from '../src/assessment/theory-assessment.service';
import { TheoryAssessmentWorkerService } from '../src/assessment/theory-assessment-worker.service';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { McpResponseInterceptor } from '../src/auth/mcp-response.interceptor';
import { lockAuthorization } from '../src/authorization/authorization-invariants';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { PrismaService } from '../src/database/prisma.service';
import { AdminTransactionsService } from '../src/database/admin-transactions.service';
import { DryRunRangeProvisioner } from '../src/provisioning/dry-run-range-provisioner';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import { TeachingEnvironmentClosureService } from '../src/provisioning/teaching-environment-closure.service';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingInstancesService } from '../src/teaching/teaching-instances.service';
import { TeachingTheoryContentController } from '../src/teaching/teaching-theory-content.controller';
import { TeachingTheoryContentService } from '../src/teaching/teaching-theory-content.service';

const databaseUrl = process.env.THEORY_ASSESSMENT_TEST_DATABASE_URL;
const teacherApi = '/admin/teaching/theory';
const learnerApi = '/admin/learning/theory';
const issuer = 'http://theory-assessment.local.invalid/realms/test';
const scoped = <T>(work: () => Promise<T>) => runInSystemCloudWorkspaceScope(work);
const later = (milliseconds: number) => new Date(Date.now() + milliseconds);

(databaseUrl ? describe : describe.skip)('R4 theory assessment in isolated PostgreSQL', () => {
  let db: PrismaService;
  let app: INestApplication;
  let worker: TheoryAssessmentWorkerService;
  let prefix: string;
  let attachmentRoot: string;
  const previousAttachments = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('TEACHING_ATTACHMENT_')));
  const previousMode = process.env.PLATFORM_RBAC_MODE;
  const previousCredentialKey = process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
  const previousIssuer = process.env.OIDC_ISSUER;
  const id = (name: string) => `${prefix}-${name}`;
  const taskPath = (taskId: string) => `${teacherApi}/tasks/${taskId}`;
  const learningTask = (taskId: string) => `${learnerApi}/tasks/${taskId}`;
  const attemptPath = (attemptId: string) => `${learnerApi}/attempts/${attemptId}`;
  const request = (method: 'get' | 'put' | 'post' | 'patch', path: string, actor: string) => http(app.getHttpServer())[method](path)
    .set('x-test-actor', actor).set('x-cloud-workspace-id', id('workspace'));

  async function learners(names: string[], className = 'class') {
    await db.platformUser.createMany({ data: names.map(name => ({
      id: id(name), username: id(name), loginUsername: id(name), passwordHash: '', oidcIssuer: issuer, oidcSubject: id(`subject-${name}`),
      cloudWorkspaceId: id('workspace'), lifecycleType: 'class_managed',
    })) });
    await db.userRoleAssignment.createMany({ data: names.map(name => ({
      id: id(`grant-${name}`), userId: id(name), roleId: 'role-learner', scopeType: 'platform', scopeId: '',
    })) });
    await db.classEnrollment.createMany({ data: names.map(name => ({
      id: id(`seat-${name}`), userId: id(name), classId: id(className), username: `学员-${name}`, normalizedUsername: `学员-${name}`,
    })) });
  }

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (!['127.0.0.1', 'teaching-ci-postgres'].includes(url.hostname) || !/^\/theory_assessment(?:_v[23])?_test$/.test(url.pathname)) throw new Error('Requires dedicated isolated PostgreSQL');
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.OIDC_ISSUER = issuer;
    attachmentRoot = await mkdtemp(join(tmpdir(), 'teaching-attachments-'));
    Object.assign(process.env, { TEACHING_ATTACHMENT_STORAGE: 'local-preview', TEACHING_ATTACHMENT_ENVIRONMENT: 'local-preview',
      TEACHING_ATTACHMENT_LOCAL_ROOT: attachmentRoot });
    db = new PrismaService({ datasources: { db: { url: databaseUrl! } } });
    const access = new PlatformAccessService(db);
    await access.ensurePresetRoles();
    const module = await Test.createTestingModule({
      controllers: [TeachingTheoryAssessmentController, LearningTheoryAssessmentController, TeachingTheoryContentController],
      providers: [TheoryAssessmentService, TheoryAssessmentWorkerService, TeachingClassService, TeachingTheoryContentService,
        { provide: APP_INTERCEPTOR, useClass: McpResponseInterceptor },
        { provide: PrismaService, useValue: db }, { provide: PlatformAccessService, useValue: access }],
    }).overrideGuard(AdminAuthGuard).useValue({ canActivate(context: ExecutionContext) {
      const req = context.switchToHttp().getRequest();
      req.adminUser = { id: id(req.headers['x-test-actor'] ?? ''), role: 'user', rbacMode: 'enforce' };
      req.authContext = { user: req.adminUser, source: 'web', oauthClientId: null };
      return true;
    } }).compile();
    worker = module.get(TheoryAssessmentWorkerService);
    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
  });

  beforeEach(async () => scoped(async () => {
    prefix = randomUUID();
    await db.cloudWorkspace.create({ data: { id: id('workspace'), displayName: '考核测试空间', provider: 'alibaba_cloud', accountUid: id('account') } });
    for (const name of ['teacher', 'other-teacher', 'grader']) {
      await db.platformUser.create({ data: {
        id: id(name), username: id(name), loginUsername: id(name), passwordHash: '', oidcIssuer: issuer,
        oidcSubject: id(`subject-${name}`), cloudWorkspaceId: id('workspace'),
      } });
      await db.workspaceMembership.create({ data: { id: id(`membership-${name}`), userId: id(name), cloudWorkspaceId: id('workspace'), source: 'test' } });
    }
    await db.platformRole.create({ data: { id: id('grade-role'), key: id('grade-role'), name: '本班只读成绩', description: '',
      permissions: { create: ['module.teaching.access', 'teaching.grade.read'].map(permission => ({ permission })) } } });
    await db.userRoleAssignment.createMany({ data: ['teacher', 'other-teacher', 'grader'].map(name => ({
      id: id(`grant-${name}`), userId: id(name), roleId: name === 'grader' ? id('grade-role') : 'role-teacher',
      scopeType: 'workspace', scopeId: id('workspace'),
    })) });
    await db.teachingClass.create({ data: { id: id('class'), code: id('code'), name: '理论班', createdByUserId: id('teacher'),
      expiresAt: later(86400000), cloudWorkspaceId: id('workspace'), teachers: { create: ['teacher', 'grader'].map(name => ({ userId: id(name) })) } } });
    await db.teachingClass.create({ data: { id: id('other-class'), name: '短期限班', createdByUserId: id('other-teacher'),
      expiresAt: later(600000), cloudWorkspaceId: id('workspace'), teachers: { create: { userId: id('other-teacher') } } } });
    await learners(['first', 'second']);
    await learners(['outsider'], 'other-class');
    const paper = await db.theoryPaper.create({ data: { id: id('paper'), cloudWorkspaceId: id('workspace'), createdByUserId: id('teacher') } });
    const version = await db.theoryPaperVersion.create({ data: { id: id('paper-v1'), paperId: paper.id, title: '固定理论卷', description: '',
      version: 1, questionCount: 3, totalPoints: 10 } });
    for (const [index, type, points, keys] of [
      [1, 'single_choice', 2.25, ['right']], [2, 'multiple_choice', 3.5, ['right', 'extra']], [3, 'true_false', 4.25, ['right']],
    ] as const) {
      const question = await db.theoryQuestion.create({ data: { id: id(`question-${index}`), cloudWorkspaceId: id('workspace'), createdByUserId: id('teacher') } });
      const questionVersion = await db.theoryQuestionVersion.create({ data: {
        id: id(`version-${index}`), questionId: question.id, version: 1, title: `固定题 ${index}`, description: '', prompt: `原卷题干 ${index}`,
        type, explanation: '密阅解析', tags: [], options: [
          { id: 'wrong', text: '甲' }, { id: 'right', text: '乙' }, ...(type === 'multiple_choice' ? [{ id: 'extra', text: '丙' }] : []),
        ], defaultPoints: points, correctOptionIds: [...keys],
      } });
      await db.theoryQuestion.update({ where: { id: question.id }, data: { currentVersionId: questionVersion.id } });
      await db.theoryPaperItem.create({ data: { id: id(`item-${index}`), paperVersionId: version.id, questionVersionId: questionVersion.id, position: index, points } });
    }
    await db.theoryPaper.update({ where: { id: paper.id }, data: { currentVersionId: version.id } });
  }));

  afterAll(async () => {
    await app?.close();
    if (attachmentRoot) await rm(attachmentRoot, { force: true, recursive: true });
    for (const key of Object.keys(process.env).filter(key => key.startsWith('TEACHING_ATTACHMENT_'))) delete process.env[key];
    Object.assign(process.env, previousAttachments);
    if (previousCredentialKey === undefined) delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
    else process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = previousCredentialKey;
    if (previousMode === undefined) delete process.env.PLATFORM_RBAC_MODE;
    else process.env.PLATFORM_RBAC_MODE = previousMode;
    if (previousIssuer === undefined) delete process.env.OIDC_ISSUER;
    else process.env.OIDC_ISSUER = previousIssuer;
  });

  async function createTask(maxAttempts = 2, aggregation = 'highest') {
    const data = { operationId: randomUUID(), classId: id('class'), paperVersionId: id('paper-v1'), title: '理论考核',
      opensAt: later(-60000).toISOString(), closesAt: later(7200000).toISOString(), durationMinutes: 30, maxAttempts, aggregation };
    const draft = (await request('post', `${teacherApi}/tasks`, 'teacher').send(data).expect(201)).body;
    const duplicate = (await request('post', `${teacherApi}/tasks`, 'teacher').send(data).expect(201)).body;
    expect(duplicate.id).toBe(draft.id);
    const preview = (await request('get', taskPath(draft.id), 'teacher').expect(200)).body;
    await request('get', taskPath(draft.id), 'grader').expect(404);
    expect(preview.eligibleParticipantCount).toBeGreaterThan(0);
    expect(preview.participantCount).toBe(0);
    return (await request('post', `${taskPath(draft.id)}/publish`, 'teacher').send({ expectedRevision: 1 }).expect(200)).body;
  }

  const start = (taskId: string, user = 'first', operationId = randomUUID()) =>
    request('post', `${learningTask(taskId)}/attempts`, user).send({ operationId });
  const save = (attemptId: string, question: number, expectedRevision: number, selectedOptionIds: string[]) =>
    request('put', `${attemptPath(attemptId)}/answers/${id(`item-${question}`)}`, 'first').send({ expectedRevision, selectedOptionIds });
  const publishScores = (taskId: string, expectedRevision: number, user = 'teacher') =>
    request('post', `${taskPath(taskId)}/publish-results`, user).send({ expectedRevision });

  it.each([
    ['opensAt', '2100-02-29T00:15+14:00'],
    ['closesAt', '2100-02-30T23:45:00.123-12:00'],
    ['opensAt', '2104-02-30T08:00:00Z'],
    ['closesAt', '2104-04-31T08:00:00+08:00'],
  ] as const)('rejects nonexistent calendar dates in assessment %s on creation and update (%s)', async (field, value) => {
    await scoped(() => db.teachingClass.update({ where: { id: id('class') }, data: { expiresAt: new Date('2105-01-01T00:00:00Z') } }));
    const input = { kind: 'assessment', classId: id('class'), paperVersionId: id('paper-v1'), title: '考核日期校验',
      opensAt: '2100-01-01T00:00:00Z', closesAt: '2104-12-31T00:00:00Z' };
    const draft = (await request('post', `${teacherApi}/tasks`, 'teacher').send({ ...input, operationId: randomUUID() }).expect(201)).body;
    const created = await request('post', `${teacherApi}/tasks`, 'teacher').send({ ...input, operationId: randomUUID(), [field]: value });
    const updated = await request('patch', taskPath(draft.id), 'teacher').send({ expectedRevision: 1, [field]: value });
    expect([created.status, updated.status]).toEqual([400, 400]);
    for (const response of [created, updated]) expect(response.body.message).toBe('请提供带时区的有效日期。');
    expect(await scoped(() => db.theoryAssessmentTask.count({ where: { classId: id('class') } }))).toBe(1);
    expect(await scoped(() => db.theoryAssessmentTask.findUniqueOrThrow({ where: { id: draft.id } }))).toMatchObject({
      revision: 1, opensAt: new Date(input.opensAt), closesAt: new Date(input.closesAt),
    });
  });

  it.each([
    ['2104-02-29T00:15+14:00', '2104-02-29T23:45:00.123-12:00'],
    ['2104-02-29T12:00:00Z', '2104-02-29T24:00Z'],
    ['2104-02-29T00:15:00.1+08:00', '2104-02-29T23:45:00.12-05:30'],
  ])('preserves valid assessment timestamps on creation and update (%s, %s)', async (opensAt, closesAt) => {
    await scoped(() => db.teachingClass.update({ where: { id: id('class') }, data: { expiresAt: new Date('2105-01-01T00:00:00Z') } }));
    const expected = { opensAt: new Date(opensAt).toISOString(), closesAt: new Date(closesAt).toISOString() };
    const draft = (await request('post', `${teacherApi}/tasks`, 'teacher').send({ operationId: randomUUID(), kind: 'assessment',
      classId: id('class'), paperVersionId: id('paper-v1'), title: '合法考核日期', opensAt, closesAt }).expect(201)).body;
    expect(draft).toMatchObject(expected);
    await request('patch', taskPath(draft.id), 'teacher').send({ expectedRevision: 1, opensAt, closesAt }).expect(200)
      .expect(response => expect(response.body).toMatchObject({ ...expected, revision: 2 }));
    expect(await scoped(() => db.theoryAssessmentTask.findUniqueOrThrow({ where: { id: draft.id } }))).toMatchObject({
      revision: 2, opensAt: new Date(opensAt), closesAt: new Date(closesAt),
    });
  });

  it('preserves the creation receipt and propagates the revised environment limit after publication', async () => {
    const draft = { operationId: randomUUID(), classId: id('class'), paperVersionId: id('paper-v1'),
      title: '并发实操题数', opensAt: later(-60000).toISOString(), closesAt: later(7200000).toISOString() };
    const create = (changes = {}) => request('post', `${teacherApi}/tasks`, 'teacher').send({ ...draft, ...changes });
    const task = (await create().expect(201)).body;
    expect(task).toMatchObject({environmentLimit:3,hasEnvironmentQuestions:false});
    await create({ environmentLimit: 3 }).expect(201).expect(r => expect(r.body.id).toBe(task.id));
    await create({ environmentLimit: 2 }).expect(409);
    const update = (changes: object) => request('patch', taskPath(task.id), 'teacher').send(changes);
    await update({ expectedRevision: 1, environmentLimit: 0 }).expect(400);
    await update({ expectedRevision: 1, environmentLimit: 2 }).expect(200);
    await update({ expectedRevision: 2, title: '已保留原题数上限' }).expect(200).expect(r => expect(r.body.environmentLimit).toBe(2));
    await request('post', `${taskPath(task.id)}/publish`, 'teacher').send({ expectedRevision: 3 }).expect(200);
    await update({ expectedRevision: 4, environmentLimit: 4 }).expect(200);
    await request('get', learningTask(task.id), 'first').expect(200).expect(r => expect(r.body.environmentLimit).toBe(4));
    await start(task.id).expect(200).expect(r => expect(r.body.environmentLimit).toBe(4));
  });

  it('keeps a published topology exercise tied to its original version and every physical image, including hidden dependencies', async () => {
    const workspaceId=id('workspace'),accountUid=id('account'),regionId='cn-hangzhou';
    await scoped(async()=>{
      for (const [region,zone] of [[regionId,'cn-hangzhou-i'],['cn-shanghai','cn-shanghai-b']]) await db.cloudAccountContext.create({
        data:{id:id(region),provider:'alibaba_cloud',cloudWorkspaceId:workspaceId,accountUid,regionId:region,zoneId:zone,status:'ready',displayName:region,accessKeyId:'fixture',accessKeySecret:'fixture',imageImportBucket:''}});
      for(const name of ['desktop','archive','other-region']) {
        const identity={cloudWorkspaceId:workspaceId,accountUid,accountScopeKey:accountUid,regionId:name==='other-region'?'cn-shanghai':regionId,imageId:id('os-'+name)};
        const snap=await db.cloudImageSnapshot.create({data:{...identity,scope:'public',sourceImageName:'普通系统',status:'Available',isAvailable:true,lastSyncedAt:new Date()}});
        await db.platformImageAsset.create({data:{...identity,id:id('asset-'+name),sourceSnapshotId:snap.id,sourceScope:'public',displayName:'普通系统',visibility:'platform'}});
      }
    });
    const fixture=(hidden:string,name:string)=>scoped<{templateId:string;versionId:string;name:string}>(()=>seedTeachingTemplate(db,{workspaceId,ownerUserId:id('teacher'),assetId:id('asset-desktop'),hiddenAssetId:id('asset-'+hidden),name}));
    const good=await fixture('archive','普通编排'), second=await fixture('archive','普通编排乙');
    const broken=await fixture('archive','空依赖'), mixedContexts=await fixture('other-region','跨地域');
    await scoped(async()=>{
      const roots=Array.from({length:33},(_,i)=>({id:'!'+id('invalid-'+i),cloudWorkspaceId:workspaceId,name:'未完成模板',slug:id('invalid-'+i),version:'v1',modulePathOrRef:'fixture',variableSchema:{},outputSchema:{},visibility:'platform' as const}));
      await db.rangeTemplate.createMany({data:roots});
      await db.rangeTemplateVersion.createMany({data:roots.map(r=>({id:r.id+'-v',templateId:r.id,cloudWorkspaceId:workspaceId,version:r.version,modulePathOrRef:r.modulePathOrRef,variableSchema:{},outputSchema:{},status:'published' as const}))});
      for(const root of roots) await db.rangeTemplate.update({where:{id:root.id},data:{currentPublishedVersionId:root.id+'-v'}});
    });
    await scoped(()=>db.rangeTemplateVersion.update({where:{id:broken.versionId},data:{compiledProvisionSpec:{hosts:[]}}}));
    const candidates=`${teacherApi}/template-candidates`,questions=`${teacherApi}/questions`;
    const pages=await Promise.all([1,2].map(page=>request('get',candidates,'teacher').query({page,pageSize:1}).expect(200)));
    expect(pages.map(p=>p.body.total)).toEqual([2,2]);
    expect(pages.flatMap(p=>p.body.items).map(row=>row.id).sort()).toEqual([good.templateId,second.templateId].sort());
    expect(pages.flatMap(p=>p.body.items)).toContainEqual({id:good.templateId,versionId:good.versionId,name:'普通编排',version:'v1',publishedAt:null,nodeCount:2});
    const details=(await request('get',`${candidates}/${good.templateId}`,'teacher').query({versionId:good.versionId}).expect(200)).body;
    expect(details.nodes).toEqual([{key:'desktop',name:'学员桌面'},{key:'archive',name:'内部资料库'}]);
    expect(JSON.stringify(details)).not.toContain('imageId');
    await request('get',`${candidates}/${good.templateId}`,'teacher').query({versionId:mixedContexts.versionId}).expect(409);
    await scoped(()=>db.platformRolePermission.createMany({data:['teaching.question.manage','teaching.question.read','teaching.image.use'].map(permission=>({roleId:id('grade-role'),permission}))}));
    await request('get',candidates,'grader').expect(403);
    const input={title:'应用资料整理',type:'practical',prompt:'填写桌面资料编号。',subquestions:[{id:'one',prompt:'编号',points:2,answers:['example']}],templateVersionId:good.versionId,visibleNodes:[{key:'desktop',ports:[8080]}]};
    await request('post',questions,'grader').send(input).expect(403);
    await request('post',questions,'teacher').send({...input,imageAssetId:id('asset-desktop')}).expect(400);
    await request('post',questions,'teacher').send({...input,visibleNodes:[{key:'unknown',ports:[]}]}).expect(400);
    await request('post',questions,'teacher').send({...input,visibleNodes:[{key:'desktop',ports:[0]}]}).expect(400);
    await request('post',questions,'teacher').send({...input,templateVersionId:broken.versionId}).expect(409);
    const question=(await request('post',questions,'teacher').send(input).expect(201)).body;
    expect(question).toMatchObject({template:{id:good.templateId,versionId:good.versionId},image:null,readiness:'ready',visibleNodes:input.visibleNodes});
    expect((await request('post',`${questions}/${question.id}/copy`,'teacher').send({}).expect(201)).body).toMatchObject({visibleNodes:input.visibleNodes,template:question.template});
    const paper=(await request('post',`${teacherApi}/papers`,'teacher').send({title:'普通系统练习卷',items:[{questionVersionId:question.versionId}]}).expect(201)).body;
    expect(paper.hasEnvironmentQuestions).toBe(true);
    const taskInput={classId:id('class'),title:'普通系统练习',kind:'practice',paperVersionId:paper.versionId,opensAt:later(-60000).toISOString(),closesAt:later(7200000).toISOString(),aggregation:'highest'};
    const draft=async()=> (await request('post',`${teacherApi}/tasks`,'teacher').send({...taskInput,operationId:randomUUID()}).expect(201)).body;
    const first=await draft(),unpublished=await draft();
    const published=(await request('post',`${taskPath(first.id)}/publish`,'teacher').send({expectedRevision:1}).expect(200)).body;
    expect(published.hasEnvironmentQuestions).toBe(true);
    const snapshot=await scoped(()=>db.theoryAssessmentTask.findUniqueOrThrow({where:{id:first.id}}));
    const source=frozenQuestions(snapshot.questions)[0].templateSource!;
    expect(source.nodes).toHaveLength(2);
    const verify=(workspace:string)=>scoped(()=>db.$transaction(tx=>requirePublishedTaskTemplateSource(tx,workspace,source)));
    await scoped(async()=>{
      await db.rangeTemplate.update({where:{id:good.templateId},data:{visibility:'private'}});
      await db.platformImageAsset.updateMany({where:{cloudWorkspaceId:workspaceId},data:{visibility:'private'}});
    });
    await request('post',`${taskPath(unpublished.id)}/publish`,'teacher').send({expectedRevision:1}).expect(409);
    await request('post',`${teacherApi}/tasks`,'teacher').send({...taskInput,operationId:randomUUID()}).expect(409);
    expect((await request('get',candidates,'teacher').expect(200)).body.total).toBe(0);
    expect((await verify(workspaceId)).id).toBe(good.versionId);
    await expect(verify(id('other-space'))).rejects.toThrow();
    const attempt=(await start(first.id).expect(200)).body,item=attempt.questions[0];
    expect(item).toMatchObject({environmentMode:'range',canCreateEnvironment:true,visibleNodes:[{key:'desktop',name:'学员桌面',ports:[8080]}]});
    const secondAttempt = (await start(first.id, 'second').expect(200)).body;
    const adminTx = new AdminTransactionsService(db);
    const config = new SystemConfigService(db, new CloudAccountContextsService(db));
    const ranges = new RangeInstancesService(db, new RangeTemplatesService(db, config), config,
      new CidrPoolService(), new ProvisioningWorkerService(db, new DryRunRangeProvisioner(), config));
    const environments = new LearnerEnvironmentService(db, {} as never, ranges);
    const launch = (actor: string, attemptId: string, paperItemId: string, requestId: string) => {
      const user: AuthenticatedPlatformRequest['adminUser'] = { id: id(actor), username: id(actor), role: 'user' };
      return environments.launch({ headers: { 'x-cloud-workspace-id': workspaceId }, adminUser: user,
        authContext: { user, source: 'web', oauthClientId: null } }, { attemptId, paperItemId }, requestId);
    };
    const learnerRequestId = randomUUID();
    let unlockNativeIntake!: () => void;
    let markNativeIntakeLocked!: () => void;
    const locked = new Promise<void>(resolve => { markNativeIntakeLocked = resolve; });
    const release = new Promise<void>(resolve => { unlockNativeIntake = resolve; });
    const nativeIntake = adminTx.withSingleInstanceControlLock(async () => { markNativeIntakeLocked(); await release; });
    await locked;
    try {
      const [accepted, duplicate, other] = await Promise.all([
        launch('first', attempt.id, item.id, learnerRequestId), launch('first', attempt.id, item.id, learnerRequestId),
        launch('second', secondAttempt.id, secondAttempt.questions[0].id, randomUUID()),
      ]);
      expect(accepted).toEqual(duplicate);
      expect(other.instanceId).not.toBe(accepted.instanceId);
      const created = await scoped(() => db.rangeInstance.findMany({ where: { id: { in: [accepted.instanceId, other.instanceId] } }, include: { lastJob: true } }));
      expect(created).toHaveLength(2);
      expect(created).toEqual(expect.arrayContaining([['first', accepted.instanceId, attempt.id], ['second', other.instanceId, secondAttempt.id]]
        .map(([actor, instanceId, attemptId]) => expect.objectContaining({ id: instanceId, status: 'pending_create', ownerUserId: id(actor),
          creatorUserId: id(actor), teachingAttemptId: attemptId, teachingPaperItemId: item.id, sourceTemplateVersionId: good.versionId,
          lastJob: expect.objectContaining({ jobType: 'create', triggeredBy: id(actor) }) }))));
    } finally {
      unlockNativeIntake();
      await nativeIntake;
    }
    for(const forbidden of [good.templateId,good.versionId,'archive','内部资料库','templateSource','assetId','imageId','cloudAccount'])expect(JSON.stringify(item)).not.toContain(forbidden);
    const nextVersionId=await scoped(async()=>{
      const old=await db.rangeTemplateVersion.findUniqueOrThrow({where:{id:good.versionId}});
      await db.rangeTemplateVersion.update({where:{id:old.id},data:{status:'archived'}});
      const next=await db.rangeTemplateVersion.create({data:{cloudWorkspaceId:workspaceId,templateId:old.templateId,version:'v2',status:'draft',modulePathOrRef:old.modulePathOrRef,
        topologySpec:old.topologySpec!,topologyGraph:old.topologyGraph!,scenarioTemplateSpec:old.scenarioTemplateSpec!,compiledProvisionSpec:old.compiledProvisionSpec!,compiledSpec:old.compiledSpec!,variableSchema:{},outputSchema:{}}});
      await db.rangeTemplate.update({where:{id:old.templateId},data:{visibility:'private',currentDraftVersionId:next.id,currentPublishedVersionId:null}});
      await db.platformImageAsset.updateMany({where:{cloudWorkspaceId:workspaceId},data:{visibility:'platform'}});
      return next.id;
    });
    const root=await scoped(()=>db.rangeTemplate.findUniqueOrThrow({where:{id:good.templateId}}));
    await runInCloudWorkspace({cloudWorkspaceId:workspaceId,provider:'alibaba_cloud',accountUid},()=>new AdminTransactionsService(db).publishRangeTemplateToPlatform(root.id,root.revision));
    const publishedVersion=await scoped(()=>db.rangeTemplateVersion.findUniqueOrThrow({where:{id:nextVersionId}}));
    expect(publishedVersion.publishedAt).toBeInstanceOf(Date);
    const publishedAt=publishedVersion.publishedAt!.toISOString();
    const listing=(await request('get',candidates,'teacher').expect(200)).body.items;
    expect(listing).toContainEqual(expect.objectContaining({versionId:nextVersionId,publishedAt}));
    const newQuestion=(await request('post',questions,'teacher').send({...input,templateVersionId:nextVersionId}).expect(201)).body;
    expect(newQuestion.template.publishedAt).toBe(publishedAt);
    const newPaper=(await request('post',`${teacherApi}/papers`,'teacher').send({title:'第二版编排考核卷',items:[{questionVersionId:newQuestion.versionId}]}).expect(201)).body;
    const newTask=await environmentTask(newPaper.versionId);
    const newSnapshot=await scoped(()=>db.theoryAssessmentTask.findUniqueOrThrow({where:{id:newTask.id}}));
    expect(frozenQuestions(newSnapshot.questions)[0].templateSource?.versionId).toBe(nextVersionId);
    expect((await verify(workspaceId)).id).toBe(good.versionId);
    await scoped(()=>db.cloudImageSnapshot.updateMany({where:{cloudWorkspaceId:workspaceId,imageId:id('os-archive')},data:{isAvailable:false,status:'Missing'}}));
    await expect(verify(workspaceId)).rejects.toThrow();
    expect((await request('get',attemptPath(attempt.id),'first').expect(200)).body.questions[0].canCreateEnvironment).toBe(false);
    await request('put',`${attemptPath(attempt.id)}/answers/${item.subquestions[0].id}`,'first').send({expectedRevision:attempt.revision,textAnswer:'example'}).expect(200);
    await request('post',`${attemptPath(attempt.id)}/submit`,'first').send({expectedRevision:attempt.revision+1}).expect(200);
    expect((await scoped(()=>db.theoryAssessmentResult.findUniqueOrThrow({where:{attemptId:attempt.id}}))).score?.toString()).toBe('2');
  });

  it('resolves the same-region Tencent snapshot and execution context when a different region is active', async () => {
    const workspaceId = id('workspace'), accountUid = String(Date.now());
    const regions = ['ap-guangzhou', 'ap-shanghai'];
    const key = randomBytes(32);
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = key.toString('hex');
    await scoped(async () => {
      await db.cloudWorkspace.update({where:{id:workspaceId}, data:{provider:'tencent_cloud',accountUid}});
      for (const regionId of regions) {
        await db.cloudAccountContext.create({data:{id:id(regionId),cloudWorkspaceId:workspaceId,provider:'tencent_cloud',accountUid,
          regionId,zoneId:regionId+'-3',displayName:regionId,status:'ready',accessKeyId:'test',
          accessKeySecret:encryptCloudCredential('fixture',{provider:'tencent_cloud',accountUid,regionId,accessKeyId:'test'},key),imageImportBucket:''}});
        const metadata={cloudWorkspaceId:workspaceId,provider:'tencent_cloud' as const,accountUid,accountScopeKey:accountUid,regionId,imageId:'img-identical'};
        const snapshot=await db.cloudImageSnapshot.create({data:{...metadata,scope:'public',sourceImageName:'相同镜像',status:'Available',isAvailable:true,lastSyncedAt:new Date()}});
        await db.platformImageAsset.create({data:{...metadata,id:id('asset-'+regionId),displayName:'相同镜像',sourceScope:'public',sourceSnapshotId:snapshot.id,visibility:'platform'}});
      }
      await db.cloudWorkspace.update({where:{id:workspaceId},data:{activeCloudAccountContextId:id(regions[0])}});
    });
    const response=(await request('get',`${teacherApi}/image-candidates`,'teacher').expect(200)).body;
    expect(response.total).toBe(2);
    const selected=await scoped(()=>db.$transaction(tx=>requireTeachingImageSource(tx,workspaceId,id('asset-ap-shanghai'))));
    const source=await scoped(()=>db.$transaction(tx=>requireTeachingImageSource(tx,workspaceId,selected)));
    const system=new SystemConfigService(db,new CloudAccountContextsService(db));
    const scope={cloudWorkspaceId:workspaceId,cloudAccountContextId:source.cloudAccountContextId,provider:source.provider,accountUid:source.cloudAccountUid};
    const execution=await runInCloudWorkspace(scope,()=>system.getExecutionAccountContext());
    expect(execution).toMatchObject({cloudAccountContextId:id('ap-shanghai'),defaultRegion:'ap-shanghai',defaultZoneId:'ap-shanghai-3'});
    await scoped(()=>db.cloudAccountContext.update({where:{id:id('ap-shanghai')},data:{status:'disabled'}}));
    expect((await request('get',`${teacherApi}/image-candidates`,'teacher').expect(200)).body.total).toBe(1);
    await expect(scoped(()=>db.$transaction(tx=>requireTeachingImageSource(tx,workspaceId,selected)))).rejects.toThrow('不可用');
    await expect(runInCloudWorkspace(scope,()=>system.getExecutionAccountContext())).rejects.toThrow();
  });

  it('freezes an authorized practical image for teaching, rechecks its original source, and scores image-only work', async () => {
    const workspaceId = id('workspace'), accountUid = id('account'), regionId = 'cn-hangzhou', secondRegionId = 'cn-beijing';
    const accessKeyId = 'fixture-teaching-access-key', accessKeySecret = 'fixture-teaching-secret';
    const actor = 'teacher', list = `${teacherApi}/image-candidates`, questions = `${teacherApi}/questions`;
    await scoped(async () => {
      await db.cloudAccountContext.createMany({ data: [regionId, secondRegionId].map(sourceRegion => ({
        id: id(`context-${sourceRegion}`), cloudWorkspaceId: workspaceId, displayName: '教学配置', accountUid,
        provider: 'alibaba_cloud', regionId: sourceRegion, zoneId: `${sourceRegion}-i`, status: 'ready', accessKeyId, accessKeySecret, imageImportBucket: '',
      })) });
      for (const [name, visible, enabled, sourceAvailable] of [ ['a',true,true,true], ['b',true,true,true], ['private',false,true,true],
        ['disabled',true,false,true], ['missing',true,true,false], ['binding',true,true,true] ] as const) {
        const imageId=id('cloud-'+name), displayName='教学镜像'+name, sourceRegion = name === 'b' ? secondRegionId : regionId;
        const snapshot=await db.cloudImageSnapshot.create({data:{cloudWorkspaceId:workspaceId,accountUid,accountScopeKey:accountUid,
          regionId:sourceRegion,scope:'custom',imageId,sourceImageName:displayName,status:'Available',isAvailable:sourceAvailable,lastSyncedAt:new Date()}});
        await db.platformImageAsset.create({data:{id:id('asset-'+name),cloudWorkspaceId:workspaceId,accountUid,accountScopeKey:accountUid,
          regionId:sourceRegion,sourceScope:name==='binding'?'public':'custom',sourceSnapshotId:snapshot.id,imageId,displayName,visibility:visible?'platform':'private',enabled}});
      }
    });
    await scoped(async () => {
      const foreign = await db.cloudWorkspace.create({data:{provider:'alibaba_cloud',displayName:'第二教学空间',accountUid:id('foreign-account')}});
      const metadata={cloudWorkspaceId:foreign.id,accountUid:foreign.accountUid!,accountScopeKey:foreign.accountUid!,regionId,imageId:id('foreign-cloud')};
      const snapshot=await db.cloudImageSnapshot.create({data:{...metadata,scope:'custom',sourceImageName:'教学镜像外',status:'Available',isAvailable:true,lastSyncedAt:new Date()}});
      await db.platformImageAsset.create({data:{...metadata,id:id('asset-foreign'),sourceScope:'custom',sourceSnapshotId:snapshot.id,displayName:'教学镜像外',visibility:'platform'}});
      await db.cloudAccountContext.create({data:{cloudWorkspaceId:foreign.id,provider:'alibaba_cloud',accountUid:foreign.accountUid!,regionId,displayName:'另一个空间',zoneId:'cn-hangzhou-i',status:'ready',accessKeyId:'test',accessKeySecret:'test',imageImportBucket:''}});
    });
    const candidates = (await request('get',list,actor).query({page:2,pageSize:1,search:'教学镜像'}).expect(200)).body;
    const secondImage = { id: id('asset-b'), name: '教学镜像b', regionId: secondRegionId };
    expect(candidates).toEqual({ page: 2, pageSize: 1, total: 2, items: [secondImage] });
    await request('get',list,actor).set('x-cloud-workspace-id',id('wrong-space')).expect(403);
    await scoped(() => db.platformRolePermission.createMany({ data: ['teaching.question.manage', 'teaching.question.read'].map(permission => ({roleId:id('grade-role'),permission})) }));
    await request('get',list,'grader').expect(403);
    const input={type:'practical',title:'镜像核对',prompt:'填写桌面显示的编号。', imageAssetId:id('asset-a'),ports:[8080,443],
      subquestions:[{id:'one',prompt:'编号',points:3,answers:['Hello']}]};
    await request('post',questions,'grader').send(input).expect(403);
    const question=(await request('post',questions,actor).send(input).expect(201)).body;
    const firstImage = { id: id('asset-a'), name: '教学镜像a', regionId };
    expect(question).toMatchObject({ ports: [8080,443], readiness: 'ready' });
    expect(question.image).toEqual(firstImage);
    const invalid=(imageAssetId:string)=>request('post',questions,actor).send({...input,imageAssetId});
    for (const key of ['private','disabled','missing','binding','foreign','unknown']) await invalid(id('asset-'+key)).expect(409);
    await request('post',questions,actor).send({...input,ports:[0,65536]}).expect(400);
    const copied=(await request('post',`${questions}/${question.id}/copy`,actor).send({}).expect(201)).body;
    expect(copied).toMatchObject({image:question.image,ports:input.ports});
    const paper=(await request('post',`${teacherApi}/papers`,actor).send({title:'镜像验证卷',items:[{questionVersionId:question.versionId}]}).expect(201)).body;
    expect(paper.hasEnvironmentQuestions).toBe(true);
    const listed=(await request('get',`${teacherApi}/papers`,actor).query({view:'mine',search:'镜像验证卷'}).expect(200)).body;
    expect(listed.items).toEqual(expect.arrayContaining([expect.objectContaining({id:paper.id,hasEnvironmentQuestions:true})]));
    const draftInput={classId:id('class'),title:'镜像核对任务',paperVersionId:paper.versionId,opensAt:later(-60000).toISOString(),
      closesAt:later(7200000).toISOString(),durationMinutes:30,maxAttempts:1,aggregation:'highest'};
    const draft=(await request('post',`${teacherApi}/tasks`,actor).send({...draftInput,operationId:randomUUID()}).expect(201)).body;
    await scoped(()=>db.platformImageAsset.update({where:{id:id('asset-a')},data:{visibility:'private'}}));
    await request('post',`${taskPath(draft.id)}/publish`,actor).send({expectedRevision:1}).expect(409);
    await request('post',`${teacherApi}/tasks`,actor).send({...draftInput,operationId:randomUUID()}).expect(409);
    await request('post',`${questions}/${question.id}/copy`,actor).send({}).expect(409);
    await scoped(()=>db.platformImageAsset.update({where:{id:id('asset-a')},data:{visibility:'platform'}}));
    const attachment=(await request('post',`${teacherApi}/attachments`,actor).attach('file',Buffer.from('note'),'instructions.txt').expect(201)).body;
    const mixed=(await request('patch',`${questions}/${question.id}`,actor).send({...input,imageAssetId:id('asset-b'),ports:[9000],
      attachmentIds:[attachment.id],expectedVersion:question.version}).expect(200)).body;
    expect(mixed).toMatchObject({ ports: [9000], attachments: [attachment] });
    const questionDetail = (await request('get', `${questions}/${question.id}`, actor).expect(200)).body;
    expect(questionDetail.image).toEqual(secondImage);
    const teacherPayloads = JSON.stringify([candidates, questionDetail, question, mixed, copied]);
    for (const secret of ['accessKeyId', 'accessKeySecret', accessKeyId, accessKeySecret, 'cloudAccountContextId', accountUid]) {
      expect(teacherPayloads).not.toContain(secret);
    }
    const task=(await request('post',`${taskPath(draft.id)}/publish`,actor).send({expectedRevision:1}).expect(200)).body;
    expect(task).toMatchObject({hasEnvironmentQuestions:true,environmentLimit:3});
    const beforeStart=(await request('get',learningTask(task.id),'first').expect(200)).body;
    expect(beforeStart).toMatchObject({hasEnvironmentQuestions:true,environmentLimit:3});
    expect(beforeStart).not.toHaveProperty('questions');
    const frozen=await scoped(()=>db.theoryAssessmentTask.findUniqueOrThrow({where:{id:task.id}}));
    expect(frozen.questions).toEqual([expect.objectContaining({ports:[8080,443],imageSource:expect.objectContaining({assetId:id('asset-a'),imageId:id('cloud-a')})})]);
    const attempt=(await start(task.id).expect(200)).body, item=attempt.questions[0];
    expect(item).toMatchObject({canCreateEnvironment:true,ports:[8080,443],attachments:[]});
    for (const secret of ['assetId','imageSource','cloudAccount','regionId','alibaba_cloud',id('asset-a'),'Hello']) expect(JSON.stringify(attempt)).not.toContain(secret);
    await scoped(()=>db.platformImageAsset.update({where:{id:id('asset-a')},data:{visibility:'private'}}));
    expect((await request('get',attemptPath(attempt.id),'first').expect(200)).body.questions[0])
      .toMatchObject({canCreateEnvironment:true,ports:[8080,443]});
    await request('post',`${taskPath(draft.id)}/publish`,actor).send({expectedRevision:1}).expect(200);
    await request('post',`${teacherApi}/tasks`,actor).send({...draftInput,operationId:randomUUID()}).expect(409);
    await request('put',`${attemptPath(attempt.id)}/answers/${item.subquestions[0].id}`,'first').send({expectedRevision:attempt.revision,textAnswer:'Hello'}).expect(200);
    await request('post',`${attemptPath(attempt.id)}/submit`,'first').send({expectedRevision:attempt.revision+1}).expect(200);
    expect((await scoped(()=>db.theoryAssessmentResult.findUniqueOrThrow({where:{attemptId:attempt.id}}))).score?.toString()).toBe('3');
    await scoped(()=>db.platformImageAsset.update({where:{id:id('asset-a')},data:{visibility:'platform'}}));
    const pinned=(await request('patch',`${questions}/${question.id}`,actor).send({...input,expectedVersion:mixed.version}).expect(200)).body;
    await scoped(async()=>{
      // Both records can still be mutually consistent after a catalog edit. The frozen identity must also match.
      const asset=await db.platformImageAsset.findUniqueOrThrow({where:{id:id('asset-a')}});
      await db.cloudImageSnapshot.update({where:{id:asset.sourceSnapshotId!},data:{imageId:id('replacement')}});
      await db.platformImageAsset.update({where:{id:asset.id},data:{imageId:id('replacement'),visibility:'platform'}});
    });
    const edit = {...input,expectedVersion:pinned.version,prompt:'再次核对编号。'};
    await request('patch',`${questions}/${question.id}`,actor).send(edit).expect(409);
    const {imageAssetId, ...textOnly}=edit;
    await request('patch',`${questions}/${question.id}`,actor).send(textOnly).expect(409);
    await request('patch',`${questions}/${question.id}`,actor).send({...textOnly,reselectImage:true}).expect(400);
    await request('post',`${questions}/${question.id}/copy`,actor).send({reselectImage:true,imageAssetId}).expect(409);
    await scoped(()=>db.platformImageAsset.update({where:{id:imageAssetId},data:{visibility:'private'}}));
    await request('patch',`${questions}/${question.id}`,actor).send({...edit,reselectImage:true}).expect(409);
    await scoped(()=>db.platformImageAsset.update({where:{id:imageAssetId},data:{visibility:'platform'}}));
    const recovered=(await request('patch',`${questions}/${question.id}`,actor).send({...edit,reselectImage:true}).expect(200)).body;
    expect(recovered).toMatchObject({version:pinned.version+1,image:question.image});
    const binding=await scoped(()=>db.theoryQuestionVersion.findUniqueOrThrow({where:{id:recovered.versionId}}));
    expect(binding.imageSource).toMatchObject({assetId:imageAssetId,imageId:id('replacement')});
    const oldTask=await scoped(()=>db.theoryAssessmentTask.findUniqueOrThrow({where:{id:task.id}}));
    expect(oldTask.questions).toEqual(frozen.questions);
    const oldSource=frozenQuestions(oldTask.questions)[0].imageSource!;
    await expect(scoped(()=>db.$transaction(tx=>requireTeachingImageSource(tx,workspaceId,oldSource)))).rejects.toThrow('不可用');
    await expect(scoped(()=>db.$transaction(tx=>requireTeachingImageSource(tx,workspaceId,frozenTeachingImage(binding.imageSource)!))))
      .resolves.toMatchObject({assetId:imageAssetId,imageId:id('replacement')});
    expect((await start(task.id,'second').expect(200)).body.questions[0]).toMatchObject({canCreateEnvironment:false});
    await request('post',`${questions}/${question.id}/copy`,actor).send({versionId:question.versionId}).expect(409);
    expect((await request('get',`${questions}/${question.id}`,actor).query({versionId:question.versionId}).expect(200)).body)
      .toMatchObject({image:question.image,ports:input.ports});
  });

  async function closurePaper() {
    const attachment = (await request('post', `${teacherApi}/attachments`, 'teacher')
      .attach('file', Buffer.from('fixture instructions'), 'fixture.txt').expect(201)).body;
    const practical = (await request('post', `${teacherApi}/questions`, 'teacher').send({
      title: '关闭环境实操', prompt: '按附件作答。', type: 'practical', attachmentIds: [attachment.id],
      subquestions: [{ id: 'first', prompt: '提交答案。', points: 1, answers: ['expected'] }],
    }).expect(201)).body;
    return (await request('post', `${teacherApi}/papers`, 'teacher')
      .send({ title: '关闭环境验收卷', items: [{ questionVersionId: practical.versionId }] }).expect(201)).body;
  }

  async function environmentTask(paperVersionId: string, kind: 'assessment' | 'practice' = 'assessment') {
    const draft = (await request('post', `${teacherApi}/tasks`, 'teacher').send({ kind, operationId: randomUUID(),
      classId: id('class'), title: '待回收环境的任务', paperVersionId, opensAt: later(-60000).toISOString(),
      closesAt: later(3600000).toISOString(),
    }).expect(201)).body;
    return (await request('post', `${taskPath(draft.id)}/publish`, 'teacher').send({ expectedRevision: 1 }).expect(200)).body;
  }

  async function boundEnvironment(attempt: { id: string; questions: { id: string }[] }, learner: string,
    name: string, instanceMode: 'single' | 'range', status: 'pending_create' | 'creating' | 'running') {
    return scoped(() => db.rangeInstance.create({
      data: { id: id(name), name, cloudWorkspaceId: id('workspace'), ownerUserId: id(learner), creatorUserId: id(learner),
        teachingAttemptId: attempt.id, teachingPaperItemId: attempt.questions[0].id, instanceMode, status,
        ...(instanceMode === 'single' ? { singleInstanceConfig: { hostKey: 'main', cloudAccountUid: id('account'),
          cloudAccountContextId: id('context'), regionId: 'cn-hangzhou' } } : {}),
        ...(instanceMode === 'range' && status === 'running' ? { resourceSummary: { mode: 'dry-run' } } : {}),
      },
    }));
  }

  function provisioningClosures() {
    const config = {
      getExecutionAccountContext: async () => ({ provider: 'alibaba_cloud', defaultRegion: 'cn-hangzhou' }),
      runInWorkspace: <T>(cloudWorkspaceId: string, work: () => Promise<T>) => {
        expect(cloudWorkspaceId).toBe(id('workspace'));
        return runInCloudWorkspace({ cloudWorkspaceId, provider: 'alibaba_cloud', accountUid: id('account') }, work);
      },
    };
    const provisioner = new DryRunRangeProvisioner();
    const create = jest.spyOn(provisioner, 'create');
    const destroy = jest.spyOn(provisioner, 'destroy');
    const worker = new ProvisioningWorkerService(db, provisioner, config as never, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, new TeachingEnvironmentClosureService(db));
    return { worker, create, destroy };
  }

  it('records closure with submission, expiry, explicit revocation and practice transfer, and schedules only their original environments', async () => {
    await scoped(() => learners(['third']));
    const paper = await closurePaper();
    const task = await environmentTask(paper.versionId);
    const [submitted, expired, revoked] = await Promise.all(['first', 'second', 'third'].map(async learner =>
      (await start(task.id, learner).expect(200)).body));
    const practiceTask = await environmentTask(paper.versionId, 'practice');
    const practice = (await start(practiceTask.id, 'first').expect(200)).body;
    const stillOpen = await environmentTask(paper.versionId);
    const other = (await start(stillOpen.id, 'first').expect(200)).body;
    const [range, running, unopened, exercise, unrelated] = await Promise.all([
      boundEnvironment(submitted, 'first', 'submitted-range', 'range', 'running'),
      boundEnvironment(expired, 'second', 'expired-single', 'single', 'running'),
      boundEnvironment(revoked, 'third', 'unopened-single', 'single', 'pending_create'),
      boundEnvironment(practice, 'first', 'old-practice', 'range', 'running'),
      boundEnvironment(other, 'first', 'open-assessment', 'range', 'running'),
    ]);
    const queued = await scoped(() => db.$transaction(async tx => {
      const create = await tx.provisionJob.create({ data: { rangeInstanceId: unopened.id, cloudWorkspaceId: id('workspace'),
        jobType: 'create', triggeredBy: id('third') } });
      await tx.rangeInstance.update({ where: { id: unopened.id }, data: { lastJobId: create.id } });
      await tx.rangeInstance.create({ data: { id: id('private-environment'), cloudWorkspaceId: id('workspace'),
        creatorUserId: id('first'), ownerUserId: id('first'), name: 'private', status: 'running' } });
      return create;
    }));
    await request('post', `${attemptPath(submitted.id)}/submit`, 'first').send({ expectedRevision: 1 }).expect(200);
    await scoped(() => db.theoryAssessmentAttempt.update({ where: { id: expired.id }, data: { deadline: later(-1000) } }));
    await request('post', `${taskPath(task.id)}/participants/${id('third')}/revoke`, 'teacher')
      .send({ expectedRevision: task.revision }).expect(200);
    await scoped(() => db.$transaction(async tx => {
      await tx.classEnrollment.update({ where: { id: id('seat-first') }, data: { removedAt: new Date() } });
      await tx.classEnrollment.create({ data: { classId: id('other-class'), userId: id('first'), username: '转入', normalizedUsername: '转入' } });
    }));
    await worker.runOnce();
    const readAttempt = (attemptId: string) => scoped(() => db.theoryAssessmentAttempt.findUniqueOrThrow({
      where: { id: attemptId }, include: { result: true },
    }));
    for (const [attempt, state, endReason, scoreStatus] of [
      [submitted, 'submitted', 'manual_submit', 'scored'], [expired, 'auto_submitted', 'deadline', 'scored'],
      [revoked, 'interrupted', 'eligibility_revoked', 'needs_review'], [practice, 'interrupted', 'practice_membership_changed', 'needs_review'],
    ]) {
      expect(await readAttempt(attempt.id)).toMatchObject({ state, endReason, environmentCloseRequestedAt: expect.any(Date),
        result: { status: scoreStatus } });
    }
    expect(await readAttempt(other.id)).toMatchObject({ state: 'in_progress', environmentCloseRequestedAt: null });
    const firstWorker = provisioningClosures();
    const restarted = provisioningClosures();
    await firstWorker.worker.process(queued.id);
    expect(await scoped(() => db.provisionJob.findUniqueOrThrow({ where: { id: queued.id } }))).toMatchObject({ status: 'cancelled' });
    expect(firstWorker.create).not.toHaveBeenCalled();
    await Promise.all([firstWorker.worker.processTeachingEnvironmentClosures(new Date()), restarted.worker.processTeachingEnvironmentClosures(new Date())]);
    const instances = await scoped(() => db.rangeInstance.findMany({ where: { id: { in: [
      range.id, running.id, unopened.id, exercise.id, unrelated.id, id('private-environment'),
    ] } }, include: { jobs: true } }));
    const byId = new Map(instances.map(row => [row.id, row]));
    for (const row of [range, running, exercise]) {
      expect(byId.get(row.id)).toMatchObject({ status: 'pending_destroy', jobs: [{ jobType: 'destroy', status: 'pending',
        triggeredBy: 'system:teaching-attempt-close', cloudWorkspaceId: id('workspace') }] });
    }
    expect(byId.get(unopened.id)).toMatchObject({ status: 'destroyed', jobs: [{ jobType: 'create', status: 'cancelled' }] });
    for (const untouched of [unrelated.id, id('private-environment')]) expect(byId.get(untouched)).toMatchObject({ status: 'running', jobs: [] });
    const teacher = { id: id('teacher'), username: 'teacher', role: 'user' as const, rbacMode: 'enforce' as const };
    const instancesService = new TeachingInstancesService(db, new TeachingClassService(db, new PlatformAccessService(db)), {} as never);
    await expect(instancesService.release({ adminUser: teacher, headers: { 'x-cloud-workspace-id': id('workspace') },
      authContext: { user: teacher, source: 'web', oauthClientId: null } }, 'range', exercise.id, exercise.updatedAt.toISOString()))
      .resolves.toEqual({ status: 'pending_destroy', jobId: byId.get(exercise.id)!.lastJobId });
    await restarted.worker.process(byId.get(range.id)!.lastJobId!);
    expect(restarted.destroy).toHaveBeenCalledWith(expect.objectContaining({ rangeInstanceId: range.id }));
    expect(await scoped(() => db.rangeInstance.findUnique({ where: { id: range.id } }))).toMatchObject({ status: 'destroyed' });
    expect(await readAttempt(submitted.id)).toMatchObject({ result: { status: 'scored' } });
  }, 15_000);

  it('takes over a throttled learner destroy after submission, retaining ambiguous failures for review', async () => {
    const paper = await closurePaper();
    const task = await environmentTask(paper.versionId);
    const attempt = (await start(task.id).expect(200)).body;
    const single = await boundEnvironment(attempt, 'first', 'failed-manual-destroy', 'single', 'running');
    const finishedAt = new Date();
    const original = await scoped(() => db.$transaction(async tx => {
      const job = await tx.provisionJob.create({ data: { rangeInstanceId: single.id, cloudWorkspaceId: single.cloudWorkspaceId,
        triggeredBy: id('first'), jobType: 'destroy', status: 'failed', finishedAt, errorSummary: 'ownership unknown' } });
      await tx.rangeInstance.update({ where: { id: single.id }, data: { status: 'destroy_failed', lastJobId: job.id } });
      return job;
    }));
    await request('post', `${attemptPath(attempt.id)}/submit`, 'first').send({ expectedRevision: 1 }).expect(200);
    const closure = new TeachingEnvironmentClosureService(db);
    const afterDelay = new Date(finishedAt.valueOf() + 61_000);
    expect(await closure.queue(single.id, afterDelay)).toBeNull();
    await scoped(() => db.provisionJob.update({ where: { id: original.id }, data: { errorSummary: 'Throttling: RequestLimit' } }));
    expect(await closure.queue(single.id, new Date())).toBeNull();
    const recovered = await closure.queue(single.id, afterDelay);
    expect(recovered).toEqual(expect.any(String));
    expect(await closure.queue(single.id, afterDelay)).toBeNull();
    const jobs = await scoped(() => db.provisionJob.findMany({ where: { rangeInstanceId: single.id }, orderBy: { createdAt: 'asc' } }));
    expect(jobs).toMatchObject([
      { id: original.id, triggeredBy: id('first'), status: 'failed' },
      { id: recovered, triggeredBy: 'system:teaching-attempt-close', jobType: 'destroy', status: 'pending', retryCount: 1 },
    ]);
  });

  it('preserves a late create receipt and the original unknown power job before scheduling verified teardown', async () => {
    const paper = await closurePaper();
    const task = await environmentTask(paper.versionId);
    const first = (await start(task.id).expect(200)).body;
    const second = (await start(task.id, 'second').expect(200)).body;
    const late = await boundEnvironment(first, 'first', 'late-create', 'single', 'creating');
    const unknown = await boundEnvironment(second, 'second', 'unknown-power', 'single', 'running');
    const existingJobs = await scoped(() => db.$transaction(async tx => {
      const jobs = await Promise.all([late, unknown].map((row, index) => tx.provisionJob.create({ data: {
        rangeInstanceId: row.id, cloudWorkspaceId: id('workspace'), jobType: index === 0 ? 'create' : 'resume',
        triggeredBy: row.ownerUserId!, status: 'running', startedAt: new Date(),
      } })));
      await tx.rangeInstance.update({ where: { id: late.id }, data: { lastJobId: jobs[0].id } });
      await tx.rangeInstance.update({ where: { id: unknown.id }, data: { lastJobId: jobs[1].id } });
      return jobs;
    }));
    await request('post', `${attemptPath(first.id)}/submit`, 'first').send({ expectedRevision: 1 }).expect(200);
    await request('post', `${attemptPath(second.id)}/submit`, 'second').send({ expectedRevision: 1 }).expect(200);
    const { worker: originalWorker } = provisioningClosures();
    const adminTx = new AdminTransactionsService(db);
    await originalWorker.processTeachingEnvironmentClosures(new Date());
    const read = (instanceId: string) => scoped(() => db.rangeInstance.findUniqueOrThrow({ where: { id: instanceId }, include: { jobs: true } }));
    expect((await read(late.id)).jobs).toHaveLength(1);
    expect((await read(unknown.id)).jobs).toHaveLength(1);
    const createJob: any = await scoped(() => db.provisionJob.findUnique({ where: { id: existingJobs[0].id } }));
    expect(await scoped(() => adminTx.commitSingleInstanceClaim(createJob!, {
      status: 'running', accessEntry: { hostRole: 'main', publicIp: '192.0.2.5', privateIp: null, ssh: null },
      resourceSummary: { mode: 'ecs-native', hostIds: { main: 'i-late-proof' } },
    }, { status: 'succeeded', finishedAt: new Date() }))).toBe(true);
    expect(await read(late.id)).toMatchObject({ status: 'creating', accessEntry: null,
      resourceSummary: { hostIds: { main: 'i-late-proof' } }, jobs: [{ id: existingJobs[0].id, status: 'succeeded' }] });
    await scoped(() => db.$transaction(async tx => {
      await tx.rangeInstance.update({ where: { id: unknown.id }, data: { expiresAt: later(-1000) } });
      await tx.provisionJob.update({ where: { id: existingJobs[1].id }, data: { status: 'pending', startedAt: null, retryCount: 1 } });
    }));
    await expect(scoped(() => adminTx.queueExpiredSingleInstanceDestroy({ rangeInstanceId: unknown.id, now: new Date() }))).resolves.toBeNull();
    expect((await read(unknown.id)).jobs).toMatchObject([{ id: existingJobs[1].id, status: 'pending' }]);
    await scoped(() => db.$transaction(async tx => {
      await tx.provisionJob.update({ where: { id: existingJobs[1].id }, data: { status: 'failed', finishedAt: new Date(), errorSummary: 'unknown' } });
      await tx.rangeInstance.update({ where: { id: unknown.id }, data: {
        powerControl: { state: 'unknown', jobId: existingJobs[1].id },
      } });
    }));
    await provisioningClosures().worker.processTeachingEnvironmentClosures(new Date());
    for (const [index, row] of [late, unknown].entries()) {
      const current = await read(row.id);
      expect(current.status).toBe('pending_destroy');
      expect(current.jobs).toHaveLength(2);
      expect(current.jobs.map(job => job.id)).toContain(existingJobs[index].id);
      expect(current.jobs.find(job => job.id === current.lastJobId)).toMatchObject({ jobType: 'destroy', status: 'pending' });
    }
    expect((await read(unknown.id)).powerControl).toEqual({ state: 'unknown', jobId: existingJobs[1].id });
  });

  it('keeps uploaded teacher Markdown private and pinned across question revisions', async () => {
    const questions = `${teacherApi}/questions`;
    const markdown = '# 教师参考\r\n\r\n    保留缩进和末尾空格  \r\n';
    const attachment = (await request('post', `${teacherApi}/attachments`, 'teacher')
      .attach('file', Buffer.from('学员资料'), 'material.txt').expect(201)).body;
    const input = { type: 'practical', title: '实操考题', prompt: '题干',
      attachmentIds: [attachment.id], subquestions: [{ id: 'first', prompt: '提交答案。', points: 1, answers: ['expected'] }] };
    const uploaded = (await request('post', questions, 'teacher')
      .send({ ...input, teacherWpFile: { name: '教师资料.md', content: markdown } }).expect(201)).body;
    expect(uploaded).toMatchObject({ teacherWp: markdown, hasWp: true, attachments: [attachment] });
    expect(uploaded).not.toHaveProperty('teacherWpObjectId');
    const version = (versionId: string) => scoped(() => db.theoryQuestionVersion.findUniqueOrThrow({
      where: { id: versionId }, include: { teacherWpObject: true },
    }));
    const object = (await version(uploaded.versionId)).teacherWpObject!;
    expect(object).toMatchObject({ name: '教师资料.md', size: Buffer.byteLength(markdown), cloudWorkspaceId: id('workspace'),
      uploadedByUserId: id('teacher'), sha256: createHash('sha256').update(markdown).digest('hex') });
    expect(object.objectKey).toMatch(/^training\/local-preview\/teacher-wp\/[a-f0-9]{32}\/[a-f0-9]{64}$/);
    expect(await readFile(join(attachmentRoot, object.objectKey))).toEqual(Buffer.from(markdown));
    await request('get', `${questions}/${uploaded.id}/attachments/${object.id}`, 'teacher').expect(404);
    await request('get', `${questions}/${uploaded.id}`, 'first').expect(403);
    await request('post', questions, 'teacher').send({ ...input, attachmentIds: [object.id] }).expect(404);

    const updated = (await request('patch', `${questions}/${uploaded.id}`, 'teacher')
      .send({ ...input, title: '改名后保留文件', expectedVersion: 1 }).expect(200)).body;
    expect(updated.teacherWp).toBe(markdown);
    const echoed = (await request('patch', `${questions}/${uploaded.id}`, 'teacher')
      .send({ ...input, title: '回传原预览', expectedVersion: 2, teacherWp: markdown }).expect(200)).body;
    const copied = (await request('post', `${questions}/${uploaded.id}/copy`, 'other-teacher')
      .send({ versionId: uploaded.versionId }).expect(201)).body;
    const madePrivate = (await request('patch', `${questions}/${uploaded.id}/visibility`, 'teacher')
      .send({ expectedVersion: 3, visibility: 'private' }).expect(200)).body;
    for (const revision of [updated, echoed, copied, madePrivate]) {
      expect((await version(revision.versionId)).teacherWpObjectId).toBe(object.id);
    }
    await request('get', `${questions}/${uploaded.id}`, 'other-teacher').expect(404);
    await request('get', `${questions}/${copied.id}`, 'other-teacher').expect(200)
      .expect(response => expect(response.body.teacherWp).toBe(markdown));

    const blockedRoot = join(attachmentRoot, id('blocked-root'));
    await writeFile(blockedRoot, 'fixture file blocks directory creation');
    const newUpload = { ...input, expectedVersion: madePrivate.version, teacherWpFile: { name: '新版.markdown', content: '# 新版\n' } };
    process.env.TEACHING_ATTACHMENT_LOCAL_ROOT = blockedRoot;
    try {
      await request('patch', `${questions}/${uploaded.id}`, 'teacher').send(newUpload).expect(502);
    } finally {
      process.env.TEACHING_ATTACHMENT_LOCAL_ROOT = attachmentRoot;
    }
    await request('get', `${questions}/${uploaded.id}`, 'teacher').expect(200)
      .expect(response => expect(response.body).toMatchObject({ versionId: madePrivate.versionId, teacherWp: markdown }));
    expect(await scoped(() => db.teachingQuestionWp.count({ where: { cloudWorkspaceId: id('workspace') } }))).toBe(1);
    const retried = (await request('patch', `${questions}/${uploaded.id}`, 'teacher').send(newUpload).expect(200)).body;
    expect(retried.teacherWp).toBe('# 新版\n');
    expect((await version(retried.versionId)).teacherWpObjectId).not.toBe(object.id);
    const legacy = (await request('post', questions, 'teacher').send({ ...input, teacherWp: '# 历史 WP' }).expect(201)).body;
    expect((await version(legacy.versionId)).teacherWpObjectId).toBeNull();
    await request('get', `${questions}/${legacy.id}`, 'teacher').expect(200)
      .expect(response => expect(response.body.teacherWp).toBe('# 历史 WP'));
    const cleared = (await request('patch', `${questions}/${uploaded.id}`, 'teacher')
      .send({ ...input, expectedVersion: retried.version, teacherWp: '' }).expect(200)).body;
    expect(cleared).toMatchObject({ teacherWp: '', hasWp: false });
    expect((await version(cleared.versionId)).teacherWpObjectId).toBeNull();
    expect((await version(uploaded.versionId)).teacherWpObjectId).toBe(object.id);
  });

  it('freezes mixed papers with private attachments and independently scores exact subquestion answers', async () => {
    const questions = `${teacherApi}/questions`;
    const papers = `${teacherApi}/papers`;
    const bytes = Buffer.from('测试附件内容');
    const attachment = (await request('post', `${teacherApi}/attachments`, 'teacher').attach('file', bytes, 'seed.txt').expect(201)).body;
    const input = {
      type: 'practical', title: '附件读题', prompt: '按附件内容作答。', teacherWpFile: { name: '参考.md', content: '# 教师专用参考说明\n' },
      attachmentIds: [attachment.id],
      subquestions: [
        { id: 'first', prompt: '填写第一个标签。', points: 1, answers: [' InPut ', ' AltKey '] },
        { id: 'second', prompt: '填写第二个标签。', points: 3, answers: ['CaseSensitive'] },
      ],
    };
    // Recreate a version that existed before practical questions required materials.
    const preparing = await scoped(() => db.$transaction(async tx => {
      const root = await tx.theoryQuestion.create({ data: { cloudWorkspaceId: id('workspace'), createdByUserId: id('teacher'), visibility: 'public' } });
      const version = await tx.theoryQuestionVersion.create({ data: { questionId: root.id, version: 1, type: 'practical', visibility: 'public',
        title: input.title, description: '', explanation: '', prompt: input.prompt, options: [], correctOptionIds: [], tags: [],
        subquestions: input.subquestions, defaultPoints: 4 } });
      await tx.theoryQuestion.update({ where: { id: root.id }, data: { currentVersionId: version.id } });
      return { id: root.id, versionId: version.id };
    }));
    const worksheet = (await request('post', papers, 'teacher').send({
      title: '纯实操卷', items: [{ questionVersionId: preparing.versionId }],
    }).expect(201)).body;
    expect(worksheet).toMatchObject({ category: 'practical', practicalQuestionCount: 1, practicalPoints: 4, theoryQuestionCount: 0 });
    const taskInput = { classId: id('class'), title: '混合考核', opensAt: later(-60000).toISOString(), closesAt: later(7200000).toISOString() };
    const draft = (await request('post', `${teacherApi}/tasks`, 'teacher')
      .send({ ...taskInput, operationId: randomUUID(), paperVersionId: worksheet.versionId }).expect(201)).body;
    await request('post', `${taskPath(draft.id)}/publish`, 'teacher').send({ expectedRevision: 1 }).expect(409)
      .expect(response => expect(response.body.code).toBe('PRACTICAL_CONTENT_NOT_READY'));
    await request('post', `${teacherApi}/attachments`, 'teacher').attach('file', bytes, 'seed.txt').expect(201)
      .expect(response => expect(response.body).toEqual(attachment));
    await request('post', questions, 'other-teacher').send({ ...input, attachmentIds: [attachment.id] }).expect(404);
    const question = (await request('patch', `${questions}/${preparing.id}`, 'teacher')
      .send({ ...input, attachmentIds: [attachment.id], expectedVersion: 1 }).expect(200)).body;
    const wp = await scoped(() => db.teachingQuestionWp.findFirstOrThrow({ where: {
      cloudWorkspaceId: id('workspace'), uploadedByUserId: id('teacher'), questionVersions: { some: { id: question.versionId } },
    } }));
    expect(question).toMatchObject({ readiness: 'ready', attachments: [attachment] });
    const attachmentsPath = `${questions}/${question.id}/attachments/${attachment.id}?versionId=${question.versionId}`;
    await request('get', attachmentsPath, 'first').expect(403);
    await request('get', attachmentsPath, 'teacher').expect(200);
    const paper = (await request('post', papers, 'teacher').send({
      title: '混合试卷', items: [{ questionVersionId: id('version-1') }, { questionVersionId: question.versionId, subquestionPoints: { first: 2.5 } }],
    }).expect(201)).body;
    expect(paper).toMatchObject({ category: 'mixed', theoryQuestionCount: 1, theoryPoints: 2.25, practicalQuestionCount: 1, practicalPoints: 5.5, totalPoints: 7.75 });
    const paperList = (await request('get', papers, 'teacher').query({ view: 'mine', category: 'mixed', q: '2题 7.75分' }).expect(200)).body;
    expect(paperList).toMatchObject({ total: 1, items: [{ id: paper.id }] });
    const questionList = (await request('get', questions, 'teacher').query({ category: 'practical', q: '实操 附件' }).expect(200)).body;
    expect(questionList).toMatchObject({ total: 1, items: [{ id: question.id }] });
    expect(JSON.stringify(questionList)).not.toContain('教师专用参考说明');

    const updated = (await request('patch', taskPath(draft.id), 'teacher').send({ expectedRevision: 1, paperVersionId: paper.versionId }).expect(200)).body;
    const task = (await request('post', `${taskPath(updated.id)}/publish`, 'teacher').send({ expectedRevision: updated.revision }).expect(200)).body;
    expect(task).toMatchObject({ category: 'mixed', practicalQuestionCount: 1 });
    await request('get', `${teacherApi}/tasks?category=mixed`, 'teacher').expect(200)
      .expect(response => expect(response.body).toMatchObject({ total: 1, items: [{ id: task.id }] }));
    const publishedPaper = (await request('patch', `${papers}/${paper.id}/visibility`, 'teacher')
      .send({ expectedVersion: 1, visibility: 'public' }).expect(200)).body;
    const publicPaper = (await request('get', `${papers}/${paper.id}`, 'other-teacher').expect(200)).body;
    expect(publicPaper).toMatchObject({ versionId: publishedPaper.versionId, totalPoints: 7.75,
      items: [{ position: 1, questionVersionId: id('version-1'), points: 2.25 },
        { position: 2, questionVersionId: question.versionId, points: 5.5, subquestionPoints: { first: 2.5, second: 3 } }] });
    await request('patch', `${papers}/${paper.id}/visibility`, 'teacher').send({ expectedVersion: 2, visibility: 'private' }).expect(200);
    const withdrawnQuestion = (await request('patch', `${questions}/${question.id}/visibility`, 'teacher')
      .send({ expectedVersion: 2, visibility: 'private' }).expect(200)).body;
    expect((await request('get', `${questions}/${question.id}`, 'teacher').expect(200)).body)
      .toMatchObject({ versionId: withdrawnQuestion.versionId, attachments: [attachment], subquestions: input.subquestions, teacherWp: input.teacherWpFile.content });
    await request('patch', `${questions}/${question.id}`, 'teacher').send({
      ...input, expectedVersion: withdrawnQuestion.version, subquestions: input.subquestions.map(item => ({ ...item, answers: ['updated'] })),
    }).expect(200);
    const attempt = (await start(task.id).expect(200)).body;
    const [theory, practical] = attempt.questions;
    expect(practical).toMatchObject({ type: 'practical', attachments: [attachment],
      subquestions: [{ points: 2.5 }, { points: 3 }] });
    expect(JSON.stringify(attempt)).not.toMatch(/AltKey|CaseSensitive|correctOptionIds|教师专用参考说明|teacherWp|teacher-wp/);
    expect(JSON.stringify(attempt)).not.toContain(wp.id);
    const file = `${attemptPath(attempt.id)}/questions/${practical.id}/attachments/${attachment.id}`;
    await request('get', `${attemptPath(attempt.id)}/questions/${practical.id}/attachments/${wp.id}`, 'first').expect(404);
    await request('get', file, 'second').expect(404);
    await request('get', `${file}-missing`, 'first').expect(404);
    await request('get', file, 'first').expect(200).expect(response => expect(response.body).toEqual(bytes));
    const answer = (questionId: string) => `${attemptPath(attempt.id)}/answers/${encodeURIComponent(questionId)}`;
    await request('put', answer(theory.id), 'first').send({ expectedRevision: 1, selectedOptionIds: ['right'] }).expect(200);
    await request('put', answer(practical.subquestions[0].id), 'first').send({ expectedRevision: 2, textAnswer: ' AltKey ' }).expect(200);
    await request('put', answer(practical.subquestions[1].id), 'first').send({ expectedRevision: 3, textAnswer: 'casesensitive' }).expect(200);
    await request('post', `${attemptPath(attempt.id)}/submit`, 'first').send({ expectedRevision: 4 }).expect(200);
    await request('get', file, 'first').expect(404);
    const grades = (await request('get', `${taskPath(task.id)}/results/${attempt.id}`, 'teacher').expect(200)).body;
    expect(grades).toMatchObject({ score: 4.75, items: [{ score: 2.25 }, { score: 2.5 }, { score: 0 }] });
    expect(grades.answers).toEqual(expect.arrayContaining(
      [theory.id, ...practical.subquestions.map((item: { id: string }) => item.id)].map(questionId =>
        expect.objectContaining({ questionId, savedAt: expect.any(String) })),
    ));
  });

  it('judges only submitted practice answers against the fixed paper and never returns those judgments during an exam', async () => {
    const file = (await request('post', `${teacherApi}/attachments`, 'teacher')
      .attach('file', Buffer.from('资料目录'), 'catalog.txt').expect(201)).body;
    const flags = { type: 'practical', title: '资料编号', prompt: '填写两个编号。', attachmentIds: [file.id], subquestions: [
      { id: 'one', points: 2, answers: [' Exact ', ' Alternative '] }, { id: 'two', points: 3, answers: ['Second'] },
    ] };
    const practical = (await request('post', `${teacherApi}/questions`, 'teacher').send(flags).expect(201)).body;
    const paper = (await request('post', `${teacherApi}/papers`, 'teacher').send({ title: '四种题型',
      items: [id('version-1'), id('version-2'), id('version-3'), practical.versionId].map(questionVersionId => ({ questionVersionId })) }).expect(201)).body;
    const practice = await environmentTask(paper.versionId, 'practice');
    const exam = await environmentTask(paper.versionId);
    await request('patch', `${teacherApi}/questions/${practical.id}`, 'teacher').send({
      ...flags, expectedVersion: 1, subquestions: flags.subquestions.map(f => ({ ...f, answers: ['Later'] })),
    }).expect(200);
    const round = (await start(practice.id).expect(200)).body;
    const [single, multi, tf, practicalItem] = round.questions;
    const [first, second] = practicalItem.subquestions;
    const path = attemptPath(round.id);
    const put = (question: { id: string }, expectedRevision: number, data: object) =>
      request('put', `${path}/answers/${question.id}`, 'first').send({ expectedRevision, ...data });
    const feedback = (body: { answers: { questionId: string; correct?: boolean }[] }, question: { id: string }) =>
      body.answers.find(a => a.questionId === question.id)?.correct;
    let rev = round.revision;
    for (const [question, selection, correct] of [
      [single, { selectedOptionIds: ['right'] }, true], [multi, { selectedOptionIds: ['right'] }, false],
      [multi, { selectedOptionIds: ['extra', 'right'] }, true], [tf, { selectedOptionIds: ['wrong'] }, false],
      [first, { textAnswer: 'alternative' }, false], [first, { textAnswer: 'Alternative' }, false],
      [first, { textAnswer: ' Alternative ' }, true],
    ] as const) {
      const response = (await put(question, rev, selection).expect(200)).body;
      expect(feedback(response, question)).toBe(correct);
      expect(response.answers.some((a: { questionId: string }) => a.questionId === second.id)).toBe(false);
      expect(JSON.stringify(response)).not.toMatch(/correctOptionIds|TeacherWp|teacherWp| Exact |Later|Second/);
      rev = response.revision;
    }
    await put(first, rev - 1, { textAnswer: ' Alternative ' }).expect(200).expect(r => expect(r.body.revision).toBe(rev));
    await put(first, rev - 1, { textAnswer: 'replacement' }).expect(409);
    const reloaded = (await request('get', path, 'first').expect(200)).body;
    expect(feedback(reloaded, first)).toBe(true);
    expect(reloaded).not.toHaveProperty('score');
    await request('get', path, 'second').expect(404);
    await put(second, rev++, { textAnswer: '' }).expect(200).expect(r => expect(feedback(r.body, second)).toBeUndefined());
    await request('post', `${path}/submit`, 'first').send({ expectedRevision: rev }).expect(200)
      .expect(r => expect(r.body.answers.every((a: object) => !('correct' in a))).toBe(true));
    const result = (await request('get', `${taskPath(practice.id)}/results/${round.id}`, 'teacher').expect(200)).body;
    expect(result.score).toBe(7.75);

    const sitting = (await start(exam.id).expect(200)).body;
    const examPath = attemptPath(sitting.id);
    const saved = (await request('put', `${examPath}/answers/${single.id}`, 'first')
      .send({ expectedRevision: sitting.revision, selectedOptionIds: ['right'] }).expect(200)).body;
    expect(saved.answers[0]).not.toHaveProperty('correct');
    const savedFlag = (await request('put', `${examPath}/answers/${first.id}`, 'first')
      .send({ expectedRevision: saved.revision, textAnswer: ' Exact ' }).expect(200)).body;
    for (const body of [savedFlag, (await request('get', examPath, 'first').expect(200)).body]) {
      expect(body.answers).toHaveLength(2);
      expect(body.answers.every((a: object) => !('correct' in a))).toBe(true);
      expect(body).not.toHaveProperty('score');
    }
  });

  it('returns immediate practice scores only for submitted rounds and opens authored explanations only in that learner’s record', async () => {
    const question = { title: '日期组成', type: 'true_false', prompt: '完整日期包括年份。', correctOptionIds: ['true'],
      defaultPoints: 2.5, explanation: '教师私有评分备注', learnerExplanation: '比较月份相同但年份不同的两条记录。' };
    const created = (await request('post', `${teacherApi}/questions`, 'teacher').send(question).expect(201)).body;
    const paper = (await request('post', `${teacherApi}/papers`, 'teacher')
      .send({ title: '日历卷', items: [{ questionVersionId: created.versionId }] }).expect(201)).body;
    const config = { operationId: randomUUID(), kind: 'practice', classId: id('class'), paperVersionId: paper.versionId, title: '日期练习',
      opensAt: later(-60000).toISOString(), closesAt: later(3600000).toISOString(), practiceFeedbackTiming: 'after_submit', showPracticeExplanations: true };
    const draft = (await request('post', `${teacherApi}/tasks`, 'teacher').send(config).expect(201)).body;
    await request('post', `${teacherApi}/tasks`, 'teacher').send(config).expect(201).expect(r => expect(r.body.id).toBe(draft.id));
    await request('post', `${teacherApi}/tasks`, 'teacher').send({ ...config, showPracticeExplanations: false }).expect(409);
    await request('post', `${taskPath(draft.id)}/publish`, 'teacher').send({ expectedRevision: 1 }).expect(200);
    await request('patch', `${teacherApi}/questions/${created.id}`, 'teacher')
      .send({ ...question, learnerExplanation: '修订后的公开讲解', expectedVersion: 1 }).expect(200);
    const first = (await start(draft.id).expect(200)).body;
    const recordPath = `${learnerApi}/records/${first.id}`;
    await request('get', recordPath, 'first').expect(404);
    await request('get', learningTask(draft.id), 'first').expect(200).expect(r => expect(r.body.resultStatus).toBe('not_submitted'));
    expect(JSON.stringify(first)).not.toMatch(/教师私有评分备注|比较月份|correctOptionIds/);
    const submitted = (await request('post', `${attemptPath(first.id)}/submit`, 'first').send({ expectedRevision: first.revision }).expect(200)).body;
    expect(submitted).toMatchObject({ state: 'submitted', scoreStatus: 'published', score: 0 });
    expect(JSON.stringify(submitted)).not.toMatch(/比较月份|教师私有评分备注/);
    await start(draft.id).expect(200).expect(r => expect(r.body.number).toBe(2));
    await request('get', learningTask(draft.id), 'first').expect(200).expect(r =>
      expect(r.body).toMatchObject({ resultStatus: 'available', usedAttempts: 2, activeAttemptId: expect.any(String) }));
    await request('get', `${learnerApi}/records`, 'first').query({ taskId: draft.id }).expect(200).expect(r => {
      expect(r.body).toMatchObject({ total: 1, items: [{ attemptId: first.id, score: 0, aggregateScore: 0, hasExplanations: true }] });
      expect(JSON.stringify(r.body)).not.toContain(question.learnerExplanation);
    });
    await request('get', recordPath, 'first').expect(200).expect(r => {
      expect(r.body).toMatchObject({ items: [{ score: 0, learnerExplanation: question.learnerExplanation }] });
      expect(JSON.stringify(r.body)).not.toMatch(/教师私有评分备注|修订后的公开讲解|correctOptionIds|teacherWp/);
    });
    await request('get', recordPath, 'second').expect(404);
    await request('patch', taskPath(draft.id), 'teacher').send({ expectedRevision: 2, practiceFeedbackTiming: 'after_close' }).expect(200);
    await request('get', recordPath, 'first').expect(404);
  });

  it('keeps older practice drafts on the closing deadline and prevents feedback settings from enabling early exam scores', async () => {
    const body = { operationId: randomUUID(), kind: 'practice', classId: id('class'), paperVersionId: id('paper-v1'),
      title: '等待开放成绩', opensAt: later(-60000).toISOString(), closesAt: later(3600000).toISOString() };
    const draft = (await request('post', `${teacherApi}/tasks`, 'teacher').send(body).expect(201)).body;
    expect(draft).toMatchObject({ practiceFeedbackTiming: 'after_close', showPracticeExplanations: false });
    await request('post', `${teacherApi}/tasks`, 'teacher').send({ ...body, kind: 'assessment', practiceFeedbackTiming: 'after_submit' }).expect(400);
    await request('patch', taskPath(draft.id), 'teacher').send({ expectedRevision: 1, showPracticeExplanations: 'yes' }).expect(400);
    await request('post', `${taskPath(draft.id)}/publish`, 'teacher').send({ expectedRevision: 1 }).expect(200);
    const first = (await start(draft.id).expect(200)).body;
    await request('post', `${attemptPath(first.id)}/submit`, 'first').send({ expectedRevision: first.revision }).expect(200).expect(r => {
      expect(r.body.scoreStatus).toBe('unpublished');
      expect(r.body).not.toHaveProperty('score');
    });
    await request('get', `${learnerApi}/records/${first.id}`, 'first').expect(404);
    await request('get', `${learnerApi}/records`, 'first').query({ taskId: draft.id }).expect(200).expect(r => expect(r.body.total).toBe(0));
    await scoped(() => db.theoryAssessmentTask.update({ where: { id: draft.id }, data: { closesAt: later(-10) } }));
    await request('get', `${learnerApi}/records/${first.id}`, 'first').expect(200).expect(r => {
      expect(r.body).toMatchObject({ score: 0, hasExplanations: false });
      expect(JSON.stringify(r.body)).not.toMatch(/密阅解析|learnerExplanation|correctOptionIds/);
    });
  });

  it('gives current learners unlimited submitted practice rounds with one active round and preserves the original assessment roster', async () => {
    const assessment = await createTask(2);
    const data = { kind: 'practice', operationId: randomUUID(), classId: id('class'), paperVersionId: id('paper-v1'), title: '班级练习',
      opensAt: later(-60000).toISOString(), closesAt: later(3600000).toISOString(), maxAttempts: 2, durationMinutes: 1 };
    const draft = (await request('post', `${teacherApi}/tasks`, 'teacher').send(data).expect(201)).body;
    expect(draft).toMatchObject({ kind: 'practice', maxAttempts: null, durationMinutes: null });
    await request('get', `${learnerApi}/tasks?kind=practice`, 'first').expect(200)
      .expect(response => expect(response.body.total).toBe(0));
    const task = (await request('post', `${taskPath(draft.id)}/publish`, 'teacher').send({ expectedRevision: 1 }).expect(200)).body;
    expect(task).toMatchObject({ participantCount: 0, eligibleParticipantCount: 2 });
    await scoped(() => learners(['late']));
    const mine = () => request('get', `${learnerApi}/tasks?kind=practice`, 'late').expect(200);
    expect((await mine()).body).toMatchObject({ total: 1, items: [{ id: task.id, kind: 'practice', usedAttempts: 0, canStart: true }] });
    expect((await request('get', `${learnerApi}/tasks`, 'late').expect(200)).body.total).toBe(0);
    await request('get', learningTask(assessment.id), 'late').expect(404);
    await request('get', learningTask(task.id), 'outsider').expect(404);
    await start(task.id, 'outsider').expect(404);
    const learnerAgenda = (await request('get', `${learnerApi}/schedule?timeZone=UTC`, 'late').expect(200)).body;
    expect(learnerAgenda.today.items).toMatchObject([{ id: task.id, kind: 'practice' }]);
    const teacherAgenda = (await request('get', `${teacherApi}/schedule?timeZone=UTC`, 'teacher').expect(200)).body;
    expect(teacherAgenda.today.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: task.id, kind: 'practice' }), expect.objectContaining({ id: assessment.id, kind: 'assessment' }),
    ]));
    const op = randomUUID();
    const starts = await Promise.all([start(task.id, 'late', op).expect(200), start(task.id, 'late').expect(200)]);
    const first = starts[0].body;
    expect(starts[1].body.id).toBe(first.id);
    expect(first).toMatchObject({ kind: 'practice', deadline: task.closesAt, number: 1, state: 'in_progress' });
    expect((await mine()).body.items[0]).toMatchObject({ activeAttemptId: first.id, canStart: false, usedAttempts: 1 });
    const saved = (await request('put', `${attemptPath(first.id)}/answers/${id('item-1')}`, 'late')
      .send({ selectedOptionIds: ['right'], expectedRevision: 1 }).expect(200)).body;
    const submitted = (await request('post', `${attemptPath(first.id)}/submit`, 'late')
      .send({ expectedRevision: saved.revision }).expect(200)).body;
    expect(submitted).toMatchObject({ id: first.id, state: 'submitted', scoreStatus: 'unpublished' });
    expect(submitted).not.toHaveProperty('score');
    const second = (await start(task.id, 'late').expect(200)).body;
    expect(second).toMatchObject({ number: 2, state: 'in_progress', answers: [] });
    expect((await start(task.id, 'late', op).expect(200)).body).toMatchObject({ id: first.id, state: 'submitted' });
    await request('post', `${attemptPath(second.id)}/submit`, 'late').send({ expectedRevision: second.revision }).expect(200);
    const third = (await start(task.id, 'late').expect(200)).body;
    expect(third.number).toBe(3);
    await scoped(() => db.$transaction(async tx => {
      await tx.classEnrollment.update({ where: { id: id('seat-late') }, data: { removedAt: new Date() } });
      await tx.classEnrollment.create({ data: { id: id('seat-late-moved'), userId: id('late'), classId: id('other-class'),
        username: '学员-late', normalizedUsername: '学员-late' } });
    }));
    expect((await mine()).body.total).toBe(0);
    await start(task.id, 'late').expect(404);
    const interrupted = (await request('get', attemptPath(third.id), 'late').expect(200)).body;
    expect(interrupted).toMatchObject({ state: 'interrupted', endReason: 'practice_membership_changed', questions: [] });
    await scoped(() => db.theoryAssessmentTask.update({ where: { id: task.id }, data: { closesAt: later(-1000) } }));
    const records = (await request('get', `${learnerApi}/records?kind=practice`, 'late').expect(200)).body;
    expect(records.total).toBe(2);
    expect(records.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ attemptId: first.id, kind: 'practice', score: 2.25 }),
      expect.objectContaining({ attemptId: second.id, kind: 'practice', score: 0 }),
    ]));
  });

  it('shows published tasks overlapping today and starting in the following week only within teacher scope', async () => {
    const task = await createTask();
    const midnight = new Date(); midnight.setUTCHours(0, 0, 0, 0);
    const day = (n: number) => new Date(midnight.valueOf() + n * 86400000);
    await scoped(async () => {
      const current = await db.theoryAssessmentTask.update({ where: { id: task.id }, data: { opensAt: day(-1), closesAt: day(1) } });
      for (const [name, start, end, published, other] of [
        ['tomorrow', 1, 2, true, false], ['last-day', 7, 8, true, false], ['outside', 8, 9, true, false],
        ['already-over', -1, 0, true, false], ['draft', 1, 2, false, false], ['other-class', 1, 2, true, true],
      ] as const) await db.theoryAssessmentTask.create({ data: { ...current, id: id(name), operationId: id(name), title: name,
        questions: [], classId: id(other ? 'other-class' : 'class'), opensAt: day(start), closesAt: day(end), publishedAt: published ? new Date() : null } });
    });
    const agenda = (await request('get', `${teacherApi}/schedule?timeZone=UTC`, 'teacher').expect(200)).body;
    expect(agenda.today.items.map((r: { id: string }) => r.id)).toEqual([task.id]);
    expect(agenda.upcoming.items.map((r: { title: string }) => r.title)).toEqual(['tomorrow', 'last-day']);
    expect(agenda.today.items[0]).not.toHaveProperty('questions');
    expect(agenda.days.map((day: { total: number }) => day.total)).toEqual([1, 0, 0, 0, 0, 0, 1]);
    expect(agenda.upcoming.total).toBe(2);
    await request('get', `${teacherApi}/schedule?timeZone=invalid`, 'teacher').expect(400);
    const dates = (date: Date, days: string) => ({ scheduleDate: date.toISOString().slice(0, 10), scheduleDays: days, timeZone: 'UTC' });
    const getList = () => request('get', `${teacherApi}/tasks`, 'teacher');
    expect((await getList().query(dates(day(0), '1')).expect(200)).body).toMatchObject({ total: 1, items: [{ id: task.id }] });
    expect((await getList().query(dates(day(1), '1')).expect(200)).body).toMatchObject({ total: 1, items: [{ title: 'tomorrow' }] });
    expect((await getList().query({ ...dates(day(1), '7'), page: '2', pageSize: '1' }).expect(200)).body)
      .toMatchObject({ total: 2, page: 2, items: [{ title: 'last-day' }] });
    expect((await getList().expect(200)).body.items).toEqual(expect.arrayContaining([expect.objectContaining({ title: 'draft' })]));
    await getList().query({ ...dates(day(1), '1'), classId: id('other-class') }).expect(404);
    await getList().query({ ...dates(day(1), '7'), scheduleDate: '2026-02-29' }).expect(400);
    await getList().query({ ...dates(day(1), '7'), timeZone: 'invalid' }).expect(400);
    await getList().query({ scheduleDate: '2026-11-01' }).expect(400);
  });

  it('ranks the whole authorized local day before taking the first six by deadline', async () => {
    const task = await createTask();
    const hour = 3600000;
    const midnight = new Date(Date.now() + 8 * hour);
    midnight.setUTCHours(-8, 0, 0, 0);
    const time = (offset: number) => new Date(midnight.valueOf() + offset * hour);
    const earlierStarts = Array.from({ length: 6 }, (_, index) => `starts-${index}`);
    await scoped(async () => {
      const template = await db.theoryAssessmentTask.findUniqueOrThrow({ where: { id: task.id } });
      await db.theoryAssessmentTask.update({ where: { id: task.id }, data: { title: earlierStarts[0], opensAt: time(-12), closesAt: time(16) } });
      const rows = earlierStarts.slice(1).map((name, index) => ({
        title: name, opensAt: time(index - 10), closesAt: time(17 + index), classId: id('class'), publishedAt: template.publishedAt,
      }));
      rows.push(
        { title: 'first-deadline', opensAt: time(6), closesAt: time(8), classId: id('class'), publishedAt: template.publishedAt },
        { title: 'outside-scope', opensAt: time(-2), closesAt: time(1), classId: id('other-class'), publishedAt: template.publishedAt },
        { title: 'unpublished', opensAt: time(-2), closesAt: time(1), classId: id('class'), publishedAt: null },
        { title: 'before-local-day', opensAt: time(-2), closesAt: time(0), classId: id('class'), publishedAt: template.publishedAt },
      );
      await db.theoryAssessmentTask.createMany({ data: rows.map(row => ({
        ...template, ...row, id: id(row.title), operationId: id(row.title), questions: [],
      })) });
    });
    const schedulePath = `${teacherApi}/schedule?timeZone=Asia%2FShanghai`;
    const result = (await request('get', schedulePath, 'teacher').expect(200)).body;
    expect(result.today).toMatchObject({ total: 7, more: true });
    expect(result.today.items.map((row: { title: string }) => row.title)).toEqual(earlierStarts);
    expect(result.today.itemsByDeadline.map((row: { title: string }) => row.title))
      .toEqual(['first-deadline', ...earlierStarts.slice(0, 5)]);
    expect(result.today.itemsByDeadline[0]).not.toHaveProperty('questions');
    const other = (await request('get', schedulePath, 'other-teacher').expect(200)).body;
    expect(other.today.itemsByDeadline).toMatchObject([{ title: 'outside-scope' }]);
  });

  it('uses the local midnight at both ends of a 25-hour calendar day', async () => {
    const task = await createTask();
    await scoped(async () => {
      const current = await db.theoryAssessmentTask.findUniqueOrThrow({ where: { id: task.id } });
      for (const [name, opensAt, closesAt] of [
        ['closing-at-start', '2026-11-01T01:00:00Z', '2026-11-01T04:00:00Z'],
        ['last-local-half-hour', '2026-11-02T04:30:00Z', '2026-11-02T04:50:00Z'],
        ['opening-at-end', '2026-11-02T05:00:00Z', '2026-11-02T06:00:00Z'],
      ]) await db.theoryAssessmentTask.create({ data: { ...current, id: id(name), title: name,
        operationId: id(name), questions: [], opensAt: new Date(opensAt), closesAt: new Date(closesAt) } });
    });
    const tasks = await request('get', `${teacherApi}/tasks`, 'teacher')
      .query({ scheduleDate: '2026-11-01', scheduleDays: '1', timeZone: 'America/New_York' }).expect(200);
    expect(tasks.body).toMatchObject({ total: 1, items: [{ title: 'last-local-half-hour' }] });
  });

  it('freezes a paper and qualification, preserves one active attempt under concurrence, and gates scores', async () => {
    const task = await createTask();
    expect(task.participantCount).toBe(2);
    await scoped(async () => {
      await learners(['late']);
      const old = await db.theoryQuestionVersion.findUniqueOrThrow({ where: { id: id('version-1') } });
      await db.theoryQuestionVersion.create({ data: { ...old, templateSource: old.templateSource ?? undefined, visibleNodes: old.visibleNodes!, imageSource: old.imageSource ?? undefined, options: old.options!, subquestions: [], attachments: [],
        id: id('version-new'), version: 2, prompt: '编辑后的题目', correctOptionIds: ['wrong'] } });
      await db.theoryQuestion.update({ where: { id: id('question-1') }, data: { currentVersionId: id('version-new') } });
    });
    await request('get', `${teacherApi}/classes`, 'teacher').expect(200).expect(response => expect(response.body.items.map((row: { id: string }) => row.id)).toEqual([id('class')]));
    await request('get', `${teacherApi}/tasks`, 'grader').expect(403);
    await request('get', `${teacherApi}/grades/tasks`, 'grader').expect(200).expect(response => expect(response.body.total).toBe(1));
    await request('get', taskPath(task.id), 'grader').expect(200).expect(response => expect(response.body).toMatchObject({ revision: task.revision, eligibleParticipantCount: null }));
    await request('get', `${taskPath(task.id)}/results`, 'other-teacher').expect(404);
    await request('get', `${taskPath(task.id)}/participants`, 'grader').expect(404);
    await request('get', `${taskPath(task.id)}/graded-roster`, 'other-teacher').expect(404);
    await request('get', `${taskPath(task.id)}/graded-roster`, 'grader').expect(200)
      .expect(response => expect(response.body).toMatchObject({ total: 0, items: [] }));
    await request('get', learningTask(task.id), 'outsider').expect(404);
    await start(task.id, 'late').expect(404);
    const dateFilter = { scheduleDate: new Date(task.opensAt).toISOString().slice(0, 10), scheduleDays: '1', timeZone: 'UTC' };
    await request('get', `${learnerApi}/tasks`, 'first').query({ ...dateFilter, phase: 'open', search: task.title }).expect(200)
      .expect(response => expect(response.body).toMatchObject({ total: 1, items: [{ id: task.id, availableSeconds: expect.any(Number) }] }));
    await request('get', `${learnerApi}/tasks`, 'first').query({ phase: 'scheduled' }).expect(200)
      .expect(response => expect(response.body.total).toBe(0));
    await request('get', `${learnerApi}/tasks`, 'late').query(dateFilter).expect(200)
      .expect(response => expect(response.body.total).toBe(0));
    await request('get', `${learnerApi}/tasks`, 'first').query({ phase: 'unknown' }).expect(400);

    const operationId = randomUUID();
    const [first, duplicate, anotherTab] = await Promise.all([
      start(task.id, 'first', operationId).expect(200), start(task.id, 'first', operationId).expect(200), start(task.id).expect(200),
    ]);
    const attempt = first.body;
    expect([duplicate.body.id, anotherTab.body.id]).toEqual([attempt.id, attempt.id]);
    await request('get', `${teacherApi}/tasks`, 'teacher').expect(200).expect(response => expect(response.body.items[0])
      .toMatchObject({ id: task.id, participantCount: 2, startedParticipantCount: 1 }));
    await request('get', learningTask(task.id), 'first').expect(200).expect(response => expect(response.body)
      .toMatchObject({ activeAttemptId: attempt.id, resultStatus: 'not_submitted', availableSeconds: null }));
    expect(attempt.questions.map((question: { stem: string }) => question.stem)).toEqual(['原卷题干 1', '原卷题干 2', '原卷题干 3']);
    expect(JSON.stringify(attempt)).not.toMatch(/correctOptionIds|密阅解析|编辑后的题目/);
    expect(new Date(attempt.deadline).getTime() - new Date(attempt.startedAt).getTime()).toBe(30 * 60000);
    await request('get', `${taskPath(task.id)}/participants`, 'teacher').expect(200).expect(response => expect(response.body.items)
      .toEqual([expect.objectContaining({ userId: id('first'), status: 'in_progress', usedAttempts: 1 }),
        expect.objectContaining({ userId: id('second'), status: 'not_started', usedAttempts: 0 })]));
    await request('get', attemptPath(attempt.id), 'second').expect(404);
    await save(attempt.id, 1, 1, ['extra']).expect(400);
    const saved = (await save(attempt.id, 1, 1, ['right']).expect(200)).body;
    expect(saved.revision).toBe(2);
    await save(attempt.id, 2, 1, ['right']).expect(409);
    await save(attempt.id, 2, 2, ['extra', 'right']).expect(200);
    await save(attempt.id, 3, 3, ['right']).expect(200);
    const submit = () => request('post', `${attemptPath(attempt.id)}/submit`, 'first').send({ expectedRevision: 4 }).expect(200);
    const submissions = await Promise.all([submit(), submit()]);
    expect(submissions.map(item => item.body.scoreStatus)).toEqual(['unpublished', 'unpublished']);
    expect(submissions[0].body).not.toHaveProperty('score');
    await request('get', `${taskPath(task.id)}/participants?search=first`, 'teacher').expect(200).expect(response => {
      expect(response.body.total).toBe(1);
      expect(response.body.items[0]).toMatchObject({ userId: id('first'), status: 'submitted', latestAttemptId: attempt.id });
      expect(response.body.items[0]).not.toHaveProperty('score');
    });
    expect((await start(task.id, 'first', operationId).expect(200)).body.id).toBe(attempt.id);
    await request('get', `${taskPath(task.id)}/results/${attempt.id}`, 'grader').expect(200).expect(response =>
      expect(response.body).toMatchObject({
        score: 10, answers: expect.arrayContaining([{ ...saved.answers[0] }]),
        previousAttemptId: null, nextAttemptId: null,
      }));
    await request('get', `${taskPath(task.id)}/graded-roster`, 'teacher').expect(200)
      .expect(response => expect(response.body).toMatchObject({ total: 2, items: [
        { userId: id('first'), grade: { attemptId: attempt.id, score: 10, totalPoints: 10 } },
        { userId: id('second'), grade: null },
      ] }));
    await request('get', `${taskPath(task.id)}/graded-roster`, 'grader').expect(200)
      .expect(response => expect(response.body).toMatchObject({ total: 1, items: [{ userId: id('first') }] }));
    await request('get', `${learnerApi}/records`, 'first').expect(200).expect(response =>
      expect(response.body).toMatchObject({ total: 0, nextCheckAt: task.closesAt }));
    await request('get', learningTask(task.id), 'first').expect(200)
      .expect(response => expect(response.body).toMatchObject({ resultStatus: 'waiting_end', resultsPublishedAt: null }));
    await request('get', learningTask(task.id), 'second').expect(200)
      .expect(response => expect(response.body.resultStatus).toBe('not_started'));
    await publishScores(task.id, task.revision).expect(409);
    const second = (await start(task.id).expect(200)).body;
    expect(second.number).toBe(2);
    await request('post', `${attemptPath(second.id)}/submit`, 'first').send({ expectedRevision: 1 }).expect(200);
    await start(task.id).expect(409);
    const peerAttempt = (await start(task.id, 'second').expect(200)).body;
    await request('get', `${taskPath(task.id)}/graded-roster`, 'teacher').query({ search: 'first', pageSize: 1 }).expect(200)
      .expect(response => expect(response.body).toMatchObject({ total: 1, items: [
        { userId: id('first'), usedAttempts: 2, latestAttemptId: second.id, grade: { attemptId: attempt.id, score: 10 } },
      ] }));
    await request('get', `${taskPath(task.id)}/results/${attempt.id}`, 'grader').expect(200)
      .expect(response => expect(response.body).toMatchObject({ previousAttemptId: null, nextAttemptId: second.id }));
    await request('get', `${taskPath(task.id)}/results/${second.id}`, 'grader').expect(200)
      .expect(response => expect(response.body).toMatchObject({ score: 0, previousAttemptId: attempt.id, nextAttemptId: null }));
    const closesAt = later(-1000);
    await scoped(async () => {
      await db.theoryAssessmentTask.update({ where: { id: task.id }, data: { closesAt } });
      await db.theoryAssessmentAttempt.update({ where: { id: peerAttempt.id }, data: { deadline: closesAt } });
    });
    const records = (await request('get', `${learnerApi}/records`, 'first').expect(200)).body.items;
    expect(records.map((row: { score: number; aggregateScore: number }) => [row.score, row.aggregateScore])).toEqual([[0, 10], [10, 10]]);
    expect(JSON.stringify(records)).not.toMatch(/correctOptionIds|密阅解析|userId/);
    await request('get', attemptPath(attempt.id), 'first').expect(200).expect(response =>
      expect(response.body).toMatchObject({ scoreStatus: 'published', score: 10, totalPoints: 10 }));
    await request('get', attemptPath(attempt.id), 'second').expect(404);
    await request('get', learningTask(task.id), 'first').expect(200).expect(response =>
      expect(response.body).toMatchObject({ resultStatus: 'available', resultsPublishedAt: closesAt.toISOString() }));
    await request('get', learningTask(task.id), 'second').expect(200).expect(response => expect(response.body.resultStatus).toBe('grading'));
    await request('get', `${learnerApi}/records`, 'second').query({ taskId: task.id }).expect(200).expect(response => {
      expect(response.body.total).toBe(0);
      expect(Date.parse(response.body.nextCheckAt) - Date.parse(response.body.serverNow)).toBe(2000);
    });
    await request('get', `${learnerApi}/records`, 'first').query({ taskId: 'other-task' }).expect(200)
      .expect(response => expect(response.body).toMatchObject({ total: 0, items: [], nextCheckAt: null }));
    await request('get', `${learnerApi}/records`, 'first').query({ taskId: 'invalid value' }).expect(400);
    await request('get', `${learnerApi}/records`, 'first').query({ taskId: task.id, pageSize: 1, page: 2 }).expect(200)
      .expect(response => expect(response.body).toMatchObject({ total: 2, page: 2, nextCheckAt: null, items: [
        { taskId: task.id, attemptId: attempt.id, publishedAt: closesAt.toISOString(), aggregateScore: 10 },
      ] }));
    await publishScores(task.id, task.revision, 'grader').expect(404);
    await publishScores(task.id, task.revision).expect(200).expect(response =>
      expect(response.body).toMatchObject({ revision: task.revision, resultsPublishedAt: closesAt.toISOString() }));
    expect(await scoped(() => db.theoryAssessmentTask.findUnique({ where: { id: task.id }, select: { resultsPublishedAt: true } })))
      .toEqual({ resultsPublishedAt: null });
    await request('post', `${taskPath(task.id)}/participants/${id('first')}/revoke`, 'teacher')
      .send({ expectedRevision: task.revision }).expect(409);
    await scoped(() => db.platformRolePermission.update({
      where: { roleId_permission: { roleId: id('grade-role'), permission: 'teaching.grade.read' } },
      data: { permission: 'teaching.task.read' },
    }));
    await request('get', `${taskPath(task.id)}/participants`, 'grader').expect(200)
      .expect(response => expect(response.body.items[0]).not.toHaveProperty('grade'));
    await request('get', `${taskPath(task.id)}/graded-roster`, 'grader').expect(404);
    await request('get', `${taskPath(task.id)}/results/${attempt.id}`, 'grader').expect(404);
  });

  it('keeps prior scored rounds visible while a learner’s last round settles and preserves a historical publication', async () => {
    const task = await createTask(2, 'latest');
    const first = (await start(task.id).expect(200)).body;
    await save(first.id, 1, 1, ['right']).expect(200);
    await request('post', `${attemptPath(first.id)}/submit`, 'first').send({ expectedRevision: 2 }).expect(200);
    const second = (await start(task.id).expect(200)).body;
    const closesAt = later(-1500);
    await scoped(async () => {
      await db.theoryAssessmentTask.update({ where: { id: task.id }, data: { closesAt } });
      await db.theoryAssessmentAttempt.update({ where: { id: second.id }, data: { deadline: closesAt } });
    });
    const getRecords = () => request('get', `${learnerApi}/records`, 'first').query({ taskId: task.id }).expect(200);
    expect((await getRecords()).body).toMatchObject({ total: 1, items: [
      { attemptId: first.id, score: 2.25, aggregateScore: null, aggregateAttemptId: null },
    ] });
    await request('get', `${taskPath(task.id)}/graded-roster`, 'teacher').query({ search: 'first' }).expect(200)
      .expect(response => expect(response.body.items[0].grade).toMatchObject({ attemptId: second.id, score: null, status: 'not_graded' }));
    await request('get', learningTask(task.id), 'second').expect(200).expect(response => expect(response.body.resultStatus).toBe('not_started'));
    await request('get', `${learnerApi}/records`, 'second').query({ taskId: task.id }).expect(200)
      .expect(response => expect(response.body).toMatchObject({ total: 0, nextCheckAt: null }));
    await worker.runOnce();
    await request('get', `${taskPath(task.id)}/graded-roster`, 'teacher').query({ search: 'first' }).expect(200)
      .expect(response => expect(response.body.items[0].grade).toMatchObject({ attemptId: second.id, score: 0, status: 'scored' }));
    expect((await getRecords()).body).toMatchObject({ total: 2, nextCheckAt: null, items: expect.arrayContaining([
      expect.objectContaining({ attemptId: first.id, score: 2.25, aggregateScore: 0, aggregateAttemptId: second.id }),
      expect.objectContaining({ attemptId: second.id, score: 0, aggregateScore: 0, aggregateAttemptId: second.id }),
    ]) });
    const published = later(-1000);
    await scoped(() => db.theoryAssessmentTask.update({ where: { id: task.id },
      data: { resultsPublishedAt: published, revision: { increment: 1 } } }));
    expect((await getRecords()).body.items.map((record: { publishedAt: string }) => record.publishedAt)).toEqual([
      published.toISOString(), published.toISOString(),
    ]);
    await publishScores(task.id, task.revision).expect(200).expect(response =>
      expect(response.body).toMatchObject({ revision: task.revision + 1, resultsPublishedAt: published.toISOString() }));
  });

  it('caps a started round through class moves and independently collects timed-out answers', async () => {
    const task = await createTask(1);
    const attempt = (await start(task.id).expect(200)).body;
    await save(attempt.id, 1, 1, ['right']).expect(200);
    const short = later(120000);
    let releaseWriter!: () => void, locked!: () => void;
    const writerReady = new Promise<void>(resolve => { locked = resolve; });
    const waitForRead = new Promise<void>(resolve => { releaseWriter = resolve; });
    const writer = scoped(() => db.$transaction(async tx => {
      await lockAuthorization(tx);
      locked();
      await waitForRead;
      await tx.teachingClass.update({ where: { id: id('other-class') }, data: { expiresAt: short } });
      await tx.classEnrollment.update({ where: { id: id('seat-first') }, data: { removedAt: new Date() } });
      const enroll = (seat: string, klass: string) => tx.classEnrollment.create({ data: {
        id: id(seat), classId: id(klass), userId: id('first'), username: '学员-first', normalizedUsername: '学员-first',
      } });
      await enroll('seat-moved', 'other-class');
      await tx.classEnrollment.update({ where: { id: id('seat-moved') }, data: { removedAt: new Date() } });
      await enroll('seat-returned', 'class');
    }));
    await writerReady;
    const read = request('get', attemptPath(attempt.id), 'first').expect(200).then(response => response.body);
    releaseWriter();
    const [, shortened] = await Promise.all([writer, read]);
    expect(shortened.deadline).toBe(short.toISOString());
    expect(shortened.id).toBe(attempt.id);
    const deadline = later(-500);
    await scoped(() => db.theoryAssessmentAttempt.update({ where: { id: attempt.id }, data: { deadline } }));
    await Promise.all([worker.runOnce(), worker.runOnce()]);
    const late = (await save(attempt.id, 2, 2, ['right', 'extra']).expect(200)).body;
    expect(late).toMatchObject({ state: 'auto_submitted', endReason: 'deadline', endedAt: deadline.toISOString() });
    expect(late.answers).toHaveLength(1);
    await request('get', `${taskPath(task.id)}/results/${attempt.id}`, 'teacher').expect(200)
      .expect(response => expect(response.body.score).toBe(2.25));
  });

  it('snapshots a 500-person class and handles permission loss and explicit revocation', async () => {
    await scoped(() => learners(Array.from({ length: 498 }, (_, index) => `roster-${index}`)));
    const task = await createTask();
    expect(task.participantCount).toBe(500);
    const first = (await start(task.id, 'first').expect(200)).body;
    const second = (await start(task.id, 'second').expect(200)).body;
    await scoped(() => db.userRoleAssignment.update({ where: { id: id('grant-first') }, data: { status: 'revoked' } }));
    await request('get', attemptPath(first.id), 'first').expect(403);
    await worker.runOnce();
    await request('get', `${taskPath(task.id)}/results/${first.id}`, 'teacher').expect(200)
      .expect(response => expect(response.body).toMatchObject({ state: 'interrupted', scoreStatus: 'needs_review', score: null }));
    await request('post', `${taskPath(task.id)}/participants/${id('second')}/revoke`, 'teacher').send({ expectedRevision: task.revision }).expect(200);
    await start(task.id, 'second').expect(409);
    await request('get', attemptPath(second.id), 'second').expect(200)
      .expect(response => expect(response.body).toMatchObject({ state: 'interrupted', endReason: 'eligibility_revoked', questions: [] }));
  });

  it('synchronizes a private revision for the original qualified publisher while preserving fixed rounds', async () => {
    const input = (paperVersionId: string) => ({ operationId: randomUUID(), classId: id('class'), paperVersionId, title: '共管考核',
      opensAt: later(-60000).toISOString(), closesAt: later(7200000).toISOString() });
    const draft = (await request('post', `${teacherApi}/tasks`, 'teacher').send(input(id('paper-v1'))).expect(201)).body;
    await scoped(() => db.classTeacher.create({ data: { classId: id('class'), userId: id('other-teacher') } }));
    await request('post', `${taskPath(draft.id)}/publish`, 'other-teacher').send({ expectedRevision: 1 }).expect(404);
    await scoped(async () => {
      await db.theoryPaper.update({ where: { id: id('paper') }, data: { visibility: 'public' } });
      await db.theoryPaperVersion.create({ data: { id: id('paper-v2-public'), paperId: id('paper'), title: '固定公开旧卷',
        description: '', version: 2, questionCount: 3, totalPoints: 10, visibility: 'public' } });
      const originalItems = await db.theoryPaperItem.findMany({ where: { paperVersionId: id('paper-v1') } });
      await db.theoryPaperItem.createMany({ data: originalItems.map(item => ({
        ...item, subquestionPoints: {}, id: id(`public-item-${item.position}`), paperVersionId: id('paper-v2-public'),
      })) });
      await db.theoryPaperVersion.create({ data: { id: id('paper-v3'), paperId: id('paper'), title: '更新公开卷',
        description: '', version: 3, questionCount: 3, totalPoints: 10, visibility: 'public' } });
      await db.theoryPaper.update({ where: { id: id('paper') }, data: { currentVersionId: id('paper-v3') } });
    });
    await request('post', `${teacherApi}/tasks`, 'other-teacher').send(input(id('paper-v1'))).expect(404);
    const publicDraft = (await request('post', `${teacherApi}/tasks`, 'teacher').send(input(id('paper-v2-public'))).expect(201)).body;
    await request('post', `${taskPath(publicDraft.id)}/publish`, 'other-teacher').send({ expectedRevision: 1 }).expect(200)
      .expect(response => expect(response.body).toMatchObject({ paperVersionId: id('paper-v2-public'), paperTitle: '固定公开旧卷', participantCount: 2 }));
    const second = (await request('post', `${teacherApi}/tasks`, 'other-teacher').send(input(id('paper-v2-public'))).expect(201)).body;
    const publishedByOwner = (await request('post', `${teacherApi}/tasks`, 'other-teacher').send(input(id('paper-v2-public'))).expect(201)).body;
    await request('post', `${taskPath(publishedByOwner.id)}/publish`, 'teacher').send({ expectedRevision: 1 }).expect(200);
    const originalRound = (await start(publishedByOwner.id).expect(200)).body;
    expect(originalRound.questions).toHaveLength(3);

    const hidden = (await request('patch', `${teacherApi}/papers/${id('paper')}/visibility`, 'teacher')
      .send({ expectedVersion: 3, visibility: 'private' }).expect(200)).body;
    await request('post', `${taskPath(second.id)}/publish`, 'other-teacher').send({ expectedRevision: 1 }).expect(404);
    const revision = (await request('patch', `${teacherApi}/papers/${id('paper')}`, 'teacher').send({
      expectedVersion: hidden.version, title: '共管任务私有新版', items: [{ questionVersionId: id('version-1'), points: 6 }],
    }).expect(200)).body;
    await request('get', taskPath(publishedByOwner.id), 'teacher').expect(200).expect(({ body }) => {
      expect(body).toMatchObject({ paperVersionId: revision.versionId, paperTitle: revision.title, revision: 3, totalPoints: 6 });
    });
    await request('get', taskPath(publicDraft.id), 'teacher').expect(200).expect(({ body }) => {
      expect(body).toMatchObject({ paperVersionId: id('paper-v2-public'), paperTitle: '固定公开旧卷', revision: 2 });
    });
    await request('get', attemptPath(originalRound.id), 'first').expect(200).expect(({ body }) => {
      expect(body.questions).toEqual(originalRound.questions);
      expect(body.totalPoints).toBe(10);
    });
    await start(publishedByOwner.id, 'second').expect(200).expect(({ body }) => {
      expect(body.questions).toHaveLength(1);
      expect(body.totalPoints).toBe(6);
    });
    await start(publicDraft.id).expect(200).expect(({ body }) => expect(body.questions).toHaveLength(3));
  });

  it('collects saved answers when ordinary expiry has already disabled the learner account', async () => {
    const task = await createTask();
    const attempt = (await start(task.id).expect(200)).body;
    await save(attempt.id, 1, 1, ['right']).expect(200);
    const deadline = later(-1000);
    await scoped(async () => {
      await db.teachingClass.update({ where: { id: id('class') }, data: { expiresAt: deadline } });
      await db.platformUser.update({ where: { id: id('first') }, data: {
        status: 'disabled', classDisabledByOperationId: id('class-worker-disable'),
        accessBlockReasons: [`class_expired:${id('class')}:${id('seat-first')}:1`],
      } });
    });
    await request('get', attemptPath(attempt.id), 'first').expect(403);
    await worker.runOnce();
    await request('get', `${taskPath(task.id)}/results/${attempt.id}`, 'teacher').expect(200)
      .expect(response => expect(response.body).toMatchObject({ state: 'auto_submitted', endedAt: deadline.toISOString(), score: 2.25 }));
  });

  it('keeps a grading failure visible to teachers without publishing an invented score', async () => {
    const task = await createTask();
    const attempt = (await start(task.id).expect(200)).body;
    await save(attempt.id, 1, 1, ['right']).expect(200);
    await scoped(() => db.theoryAssessmentPaperSnapshot.update({
      where: { taskId_revision: { taskId: task.id, revision: task.revision } }, data: { scoringVersion: 'unsupported_fixture_v2' },
    }));
    const receipt = (await request('post', `${attemptPath(attempt.id)}/submit`, 'first').send({ expectedRevision: 2 }).expect(200)).body;
    expect(receipt).toMatchObject({ state: 'submitted', scoreStatus: 'needs_review' });
    expect(receipt).not.toHaveProperty('score');
    await scoped(() => db.theoryAssessmentTask.update({ where: { id: task.id }, data: { closesAt: later(-500) } }));
    await request('get', `${taskPath(task.id)}/results/${attempt.id}`, 'teacher').expect(200)
      .expect(response => expect(response.body).toMatchObject({ scoreStatus: 'failed', score: null }));
    await request('get', learningTask(task.id), 'first').expect(200).expect(response =>
      expect(response.body.resultStatus).toBe('needs_review'));
    await request('get', attemptPath(attempt.id), 'first').expect(200).expect(({ body }) => {
      expect(body).toMatchObject({ state: 'submitted', scoreStatus: 'needs_review', questions: [] });
      expect(body).not.toHaveProperty('score');
    });
    await request('post', `${attemptPath(attempt.id)}/submit`, 'first').send({ expectedRevision: 2 }).expect(200)
      .expect(({ body }) => {
        expect(body.revision).toBe(receipt.revision);
        expect(body.scoreStatus).toBe('needs_review');
        expect(body).not.toHaveProperty('score');
      });
    expect(await scoped(() => db.theoryAssessmentResult.count({ where: { attemptId: attempt.id } }))).toBe(1);
    await request('get', `${learnerApi}/records`, 'first').expect(200).expect(response =>
      expect(response.body).toMatchObject({ total: 0, nextCheckAt: null }));
  });

  it('edits the original class draft at most once per revision and freezes the replacement paper on publication', async () => {
    const draft = (await request('post', `${teacherApi}/tasks`, 'teacher').send({
      operationId: randomUUID(), classId: id('class'), paperVersionId: id('paper-v1'), title: '待调整',
      opensAt: later(-60000).toISOString(), closesAt: later(7200000).toISOString(),
    }).expect(201)).body;
    await scoped(async () => {
      await db.theoryPaperVersion.create({ data: {
        id: id('replacement-paper'), paperId: id('paper'), title: '调整后的固定卷', description: '',
        version: 2, questionCount: 1, totalPoints: 5,
      } });
      await db.theoryPaperItem.create({ data: {
        id: id('replacement-item'), paperVersionId: id('replacement-paper'), questionVersionId: id('version-1'), position: 1, points: 5,
      } });
    });
    const edit = (actor = 'teacher') => request('patch', taskPath(draft.id), actor);
    const changes = {
      expectedRevision: 1, paperVersionId: id('replacement-paper'), title: '调整后的考核', description: '新说明',
      opensAt: later(-30000).toISOString(), closesAt: later(3600000).toISOString(), durationMinutes: 21, maxAttempts: 3, aggregation: 'latest',
    };
    await edit('other-teacher').send(changes).expect(404);
    await edit().send({ ...changes, classId: id('other-class') }).expect(409);
    await edit().send({ ...changes, closesAt: changes.opensAt }).expect(400);
    const outcomes = await Promise.all([edit().send(changes), edit().send({ ...changes, title: '另一个标签页' })]);
    expect(outcomes.map(response => response.status).sort()).toEqual([200, 409]);
    const updated = outcomes.find(response => response.status === 200)!.body;
    expect(updated).toMatchObject({
      classId: id('class'), paperVersionId: id('replacement-paper'), paperTitle: '调整后的固定卷', description: changes.description,
      opensAt: changes.opensAt, closesAt: changes.closesAt, durationMinutes: 21, maxAttempts: 3, aggregation: 'latest', revision: 2,
    });
    await request('post', `${taskPath(draft.id)}/publish`, 'teacher').send({ expectedRevision: 1 }).expect(409);
    await request('post', `${taskPath(draft.id)}/publish`, 'teacher').send({ expectedRevision: 2 }).expect(200);
    await edit().send({ ...changes, paperVersionId: id('paper-v1'), expectedRevision: 3 }).expect(409);
    const frozen = await scoped(() => db.theoryAssessmentTask.findUniqueOrThrow({ where: { id: draft.id } }));
    expect(frozen.scoringVersion).toBe('exact_set_v1');
    await start(draft.id).expect(200).expect(response => {
      expect(response.body.questions).toEqual([expect.objectContaining({ id: id('replacement-item'), points: 5 })]);
    });
  });

  it('preserves a running class and checks each publisher before adopting newly introduced image questions', async () => {
    const ws = id('workspace'), account = id('account'), region = 'cn-hangzhou';
    await scoped(async () => {
      await db.cloudAccountContext.create({ data: { cloudWorkspaceId: ws, displayName: '测试区域', accountUid: account, provider: 'alibaba_cloud', regionId: region,
        zoneId: 'cn-hangzhou-i', status: 'ready', accessKeyId: 'fixture', accessKeySecret: 'fixture', imageImportBucket: '' } });
      const imageId = id('cloud-image');
      const snapshot = await db.cloudImageSnapshot.create({ data: { cloudWorkspaceId: ws, accountUid: account, accountScopeKey: account, regionId: region,
        scope: 'custom', imageId, sourceImageName: '测试镜像', status: 'Available', osType: 'linux', lastSyncedAt: new Date() } });
      await db.platformImageAsset.create({ data: { id: id('asset'), cloudWorkspaceId: ws, accountUid: account, accountScopeKey: account, regionId: region,
        sourceScope: 'custom', imageId, displayName: '测试镜像', sourceSnapshotId: snapshot.id, visibility: 'platform', enabled: true } });
    });
    const theory = (await request('post', `${teacherApi}/questions`, 'teacher').send({ type: 'single_choice', visibility: 'public', title: '理论题', prompt: '选择正确选项',
      options: [{ id: 'a', text: '甲' }, { id: 'b', text: '乙' }], correctOptionIds: ['a'], defaultPoints: 1 }).expect(201)).body;
    const paper = (await request('post', `${teacherApi}/papers`, 'teacher').send({ title: '公开理论卷', visibility: 'public', items: [{ questionVersionId: theory.versionId, points: 1 }] }).expect(201)).body;
    async function publish(actor: string, classId: string) {
      const row = (await request('post', `${teacherApi}/tasks`, actor).send({ operationId: randomUUID(), classId, paperVersionId: paper.versionId,
        title: '使用权核验', opensAt: later(-10000).toISOString(), closesAt: later(300000).toISOString(), durationMinutes: 2 }).expect(201)).body;
      await request('post', `${taskPath(row.id)}/publish`, actor).send({ expectedRevision: 1 }).expect(200);
      return row.id as string;
    }
    const first = await publish('teacher', id('class')), second = await publish('other-teacher', id('other-class'));
    await expect(app.get(TeachingClassService).remove({ id: id('teacher'), role: 'user' }, id('class'), ws)).rejects.toMatchObject({ status: 409 });
    await scoped(async () => {
      await db.platformRole.create({ data: { id: id('limited'), key: id('limited'), name: '可发理论任务', description: '', permissions: { create:
        ['module.teaching.access','teaching.task.manage','teaching.paper.read'].map(permission => ({ permission })) } } });
      await db.userRoleAssignment.update({ where: { id: id('grant-other-teacher') }, data: { roleId: id('limited') } });
    });
    const practical = (await request('post', `${teacherApi}/questions`, 'teacher').send({ type: 'practical', visibility: 'public', title: '镜像题', prompt: '读取编号',
      imageAssetId: id('asset'), subquestions: [{ id: 'one', prompt: '编号', points: 1, answers: ['sample'] }] }).expect(201)).body;
    const revised = (await request('patch', `${teacherApi}/papers/${paper.id}`, 'teacher').send({ expectedVersion: 1, title: '修订卷', visibility: 'public',
      items: [{ questionVersionId: practical.versionId }] }).expect(200)).body;
    const versions = await scoped(() => db.theoryAssessmentTask.findMany({ where: { id: { in: [first, second] } }, select: { id: true, paperVersionId: true } }));
    expect(new Map(versions.map(task => [task.id, task.paperVersionId]))).toEqual(new Map([[first, revised.versionId], [second, paper.versionId]]));
  });

  it('synchronizes the saved paper and task settings while active and completed rounds keep their own paper', async () => {
    const task = await createTask();
    const first = (await start(task.id).expect(200)).body;
    await save(first.id, 1, 1, ['right']).expect(200);

    const updatedQuestion = (await request('patch', `${teacherApi}/questions/${id('question-1')}`, 'teacher').send({
      expectedVersion: 1, title: '修订版理论题', prompt: '新题干', type: 'single_choice', defaultPoints: 5,
      options: [{ id: 'right', text: '甲' }, { id: 'wrong', text: '乙' }], correctOptionIds: ['wrong'],
    }).expect(200)).body;
    const paper = (await request('patch', `${teacherApi}/papers/${id('paper')}`, 'teacher').send({
      expectedVersion: 1, title: '更新后的试卷',
      items: [{ questionVersionId: updatedQuestion.versionId, points: 5 }, { questionVersionId: id('version-2'), points: 3.5 }],
    }).expect(200)).body;
    await request('get', taskPath(task.id), 'teacher').expect(200).expect(r => expect(r.body).toMatchObject({
      paperVersionId: paper.versionId, paperTitle: paper.title, questionCount: 2, totalPoints: 8.5, revision: task.revision + 1,
    }));
    await request('get', attemptPath(first.id), 'first').expect(200).expect(r => {
      expect(r.body.questions).toHaveLength(3);
      expect(r.body.questions[0].stem).toBe('原卷题干 1');
      expect(r.body.answers[0].selectedOptionIds).toEqual(['right']);
    });

    const closesAt = later(300_000).toISOString();
    const edit = (actor: string, fields: object) => request('patch', taskPath(task.id), actor).send(fields);
    await edit('other-teacher', { expectedRevision: task.revision + 1, closesAt }).expect(404);
    await edit('teacher', { expectedRevision: task.revision, closesAt }).expect(409);
    await edit('teacher', { expectedRevision: task.revision + 1, closesAt, maxAttempts: 3, environmentLimit: 2 }).expect(200);
    const settings = (await edit('teacher', { expectedRevision: task.revision + 2, closesAt: later(600_000).toISOString() }).expect(200)).body;
    await request('get', attemptPath(first.id), 'first').expect(200).expect(r => expect(r.body).toMatchObject({
      deadline: closesAt, environmentLimit: 2,
    }));
    const submitted = (await request('post', `${attemptPath(first.id)}/submit`, 'first').send({ expectedRevision: 2 }).expect(200)).body;
    await request('get', `${taskPath(task.id)}/results/${first.id}`, 'teacher').expect(200).expect(r => expect(r.body).toMatchObject({
      score: 2.25, totalPoints: 10,
    }));
    await request('get', `${taskPath(task.id)}/graded-roster`, 'teacher').query({ search: 'first' }).expect(200)
      .expect(response => expect(response.body.items[0].grade).toMatchObject({ attemptId: first.id, score: 2.25, totalPoints: 10 }));
    const second = (await start(task.id, 'second').expect(200)).body;
    expect(second.totalPoints).toBe(8.5);
    expect(second.questions[0].stem).toBe('新题干');
    expect(second.deadline > closesAt).toBe(true);

    const savedAt = new Date(new Date(second.startedAt).getTime() + 120_000);
    jest.useFakeTimers({ now: savedAt, doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    try {
      const questionId = second.questions[0].id;
      const answer = (await request('put', `${attemptPath(second.id)}/answers/${questionId}`, 'second')
        .send({ expectedRevision: second.revision, selectedOptionIds: ['wrong'] }).expect(200)).body.answers[0];
      expect(answer).toEqual({ questionId, savedAt: savedAt.toISOString(), selectedOptionIds: ['wrong'] });
      const shortenedAt = new Date(savedAt.getTime() + 1_000);
      jest.setSystemTime(shortenedAt);
      await edit('teacher', { expectedRevision: settings.revision, durationMinutes: 1 }).expect(200);
      await request('get', attemptPath(second.id), 'second').expect(200).expect(({ body }) => {
        expect(body).toMatchObject({ state: 'auto_submitted', endReason: 'deadline', deadline: shortenedAt.toISOString(), endedAt: shortenedAt.toISOString() });
        expect(body.answers).toEqual([answer]);
      });
      await request('get', `${taskPath(task.id)}/results/${second.id}`, 'teacher').expect(200)
        .expect(({ body }) => expect(body).toMatchObject({ score: 5, totalPoints: 8.5 }));
      await request('get', attemptPath(first.id), 'first').expect(200).expect(({ body }) => {
        expect(body).toMatchObject({ state: 'submitted', endedAt: submitted.endedAt, deadline: submitted.deadline });
        expect(body.answers).toEqual(submitted.answers);
      });
    } finally { jest.useRealTimers(); }
  });

  it('atomically abandons and immediately restarts only the intended practice round', async () => {
    const paper = await closurePaper();
    const practice = (await request('post', `${teacherApi}/tasks`, 'teacher').send({
      operationId: randomUUID(), kind: 'practice', classId: id('class'), paperVersionId: paper.versionId,
      title: '可重开的练习', opensAt: later(-60_000).toISOString(), closesAt: later(300_000).toISOString(),
      practiceFeedbackTiming: 'after_submit',
    }).expect(201)).body;
    await request('post', `${taskPath(practice.id)}/publish`, 'teacher').send({ expectedRevision: 1 }).expect(200);
    const first = (await start(practice.id).expect(200)).body;
    await request('put', `${attemptPath(first.id)}/answers/${first.questions[0].subquestions[0].id}`, 'first')
      .send({ expectedRevision: first.revision, textAnswer: 'expected' }).expect(200);
    const environment = await boundEnvironment(first, 'first', 'old-practice-range', 'range', 'running');
    const original = paper.items[0];
    const revised = (await request('patch', `${teacherApi}/questions/${original.questionId}`, 'teacher').send({
      expectedVersion: 1, type: 'practical', title: '更新后的实操题', prompt: '按更新后的要求作答。',
      attachmentIds: [original.question.attachments[0].id],
      subquestions: [
        { id: 'first', prompt: '提交答案。', points: 1, answers: ['new'] },
        { id: 'second', prompt: '新增一项答案。', points: 3, answers: ['extra'] },
      ],
    }).expect(200)).body;
    await request('patch', `${teacherApi}/papers/${paper.id}`, 'teacher').send({
      expectedVersion: 1, title: paper.title, items: [{ questionVersionId: revised.versionId }],
    }).expect(200);
    await request('get', attemptPath(first.id), 'first').expect(200).expect(response => {
      expect(response.body.questions[0].subquestions).toHaveLength(1);
      expect(response.body.totalPoints).toBe(1);
    });
    const body = { operationId: randomUUID(), attemptId: first.id, expectedRevision: 2 };
    const restart = (actor: string, fields: object) => request('post', `${learningTask(practice.id)}/attempts/restart`, actor).send(fields);
    await restart('second', body).expect(404);
    await restart('first', { ...body, expectedRevision: 1 }).expect(409);
    const [a, b] = await Promise.all([restart('first', body).expect(200), restart('first', body).expect(200)]);
    expect(a.body).toMatchObject({ state: 'in_progress', number: 2, answers: [], totalPoints: 4 });
    expect(a.body.questions[0].subquestions).toHaveLength(2);
    expect(a.body.id).toBe(b.body.id);
    await restart('first', { ...body, operationId: randomUUID() }).expect(409);
    const persisted = await scoped(() => db.theoryAssessmentAttempt.findUniqueOrThrow({
      where: { id: first.id }, include: { result: true },
    }));
    expect(persisted).toMatchObject({ state: 'abandoned', result: null, environmentCloseRequestedAt: expect.any(Date) });
    const jobId = await new TeachingEnvironmentClosureService(db).queue(environment.id, new Date());
    expect(jobId).toEqual(expect.any(String));
    expect(await scoped(() => db.provisionJob.findUnique({ where: { id: jobId! } })))
      .toMatchObject({ rangeInstanceId: environment.id, jobType: 'destroy' });
    await request('get', `${learnerApi}/records/${first.id}`, 'first').expect(404);
    jest.useFakeTimers({ now: new Date(practice.closesAt), doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    try {
      const atClose = { operationId: randomUUID(), attemptId: a.body.id, expectedRevision: a.body.revision };
      const settled = (await restart('first', atClose).expect(200)).body;
      expect(settled).toMatchObject({ id: a.body.id, state: 'auto_submitted', number: 2, endedAt: practice.closesAt });
      const replay = (await restart('first', atClose).expect(200)).body;
      expect(replay).toEqual(settled);
      expect(await scoped(() => db.theoryAssessmentAttempt.count({ where: { taskId: practice.id, userId: id('first') } }))).toBe(2);
    } finally { jest.useRealTimers(); }
    const exam = await createTask();
    const examRound = (await start(exam.id).expect(200)).body;
    await request('post', `${learningTask(exam.id)}/attempts/restart`, 'first').send({
      operationId: randomUUID(), attemptId: examRound.id, expectedRevision: examRound.revision,
    }).expect(409);
  });

  it('D2-P1-3: isolates multi-class deadline triggers, rosters, practice tasks, and per-class expiry across Class A and Class B', async () => {
    const classATask = await createTask(1);
    const classAAttempt = (await start(classATask.id, 'first').expect(200)).body;
    const originalDeadline = classAAttempt.deadline;
    expect(new Date(originalDeadline).getTime()).toBeGreaterThan(Date.now() + 20 * 60_000);

    // Enrolling `first` into shorter-lived `other-class` (Class B, +10m) and shortening Class B to +2m
    // MUST NOT truncate `first`'s active exam in Class A (`class`).
    await scoped(async () => {
      await db.classEnrollment.create({ data: {
        id: id('seat-first-class-b'), classId: id('other-class'), userId: id('first'),
        username: '学员B-first', normalizedUsername: '学员b-first',
      } });
      await db.teachingClass.update({ where: { id: id('other-class') }, data: { expiresAt: later(120_000) } });
      await db.classTeacher.create({ data: { classId: id('other-class'), userId: id('teacher') } });
    });

    const afterClassBMutation = (await request('get', attemptPath(classAAttempt.id), 'first').expect(200)).body;
    expect(afterClassBMutation.state).toBe('in_progress');
    expect(afterClassBMutation.deadline).toBe(originalDeadline);

    // Publishing assessment and practice in Class B MUST include multi-class learner `first`
    const classBExamDraft = (await request('post', `${teacherApi}/tasks`, 'teacher').send({
      operationId: randomUUID(), classId: id('other-class'), paperVersionId: id('paper-v1'), title: '班级B考核',
      opensAt: later(-60_000).toISOString(), closesAt: later(3_600_000).toISOString(), durationMinutes: 30, maxAttempts: 1,
    }).expect(201)).body;
    const classBExam = (await request('post', `${taskPath(classBExamDraft.id)}/publish`, 'teacher')
      .send({ expectedRevision: 1 }).expect(200)).body;
    expect(classBExam.participantCount).toBe(2); // outsider + first

    const classBPracticeDraft = (await request('post', `${teacherApi}/tasks`, 'teacher').send({
      operationId: randomUUID(), kind: 'practice', classId: id('other-class'), paperVersionId: id('paper-v1'), title: '班级B练习',
      opensAt: later(-60_000).toISOString(), closesAt: later(3_600_000).toISOString(),
    }).expect(201)).body;
    await request('post', `${taskPath(classBPracticeDraft.id)}/publish`, 'teacher').send({ expectedRevision: 1 }).expect(200);

    // Multi-class learner sees Class B's practice task and can start & keep it running without spontaneous interruption
    const practiceList = (await request('get', `${learnerApi}/tasks?kind=practice`, 'first').expect(200)).body;
    expect(practiceList.items.map((item: { id: string }) => item.id)).toContain(classBPracticeDraft.id);
    const classBPracticeAttempt = (await start(classBPracticeDraft.id, 'first').expect(200)).body;
    expect(classBPracticeAttempt.state).toBe('in_progress');
    await worker.runOnce();
    const classBPracticeStillActive = (await request('get', attemptPath(classBPracticeAttempt.id), 'first').expect(200)).body;
    expect(classBPracticeStillActive.state).toBe('in_progress');

    // Expire Class B while Class A stays valid:
    // - Unexpired Class A must NOT allow starting expired Class B's exam;
    // - Expired Class B auto-submits Class B's practice attempt without touching Class A's active exam!
    const classBExpiredAt = later(-2_000);
    await scoped(() => db.teachingClass.update({ where: { id: id('other-class') }, data: { expiresAt: classBExpiredAt } }));

    const classBExamView = (await request('get', learningTask(classBExam.id), 'first').expect(200)).body;
    expect(classBExamView).toMatchObject({ canStart: false, unavailableReason: 'class_expired' });
    await start(classBExam.id, 'first').expect(403);

    await worker.runOnce();
    const classBPracticeSettled = (await request('get', attemptPath(classBPracticeAttempt.id), 'first').expect(200)).body;
    expect(classBPracticeSettled).toMatchObject({ state: 'auto_submitted', endReason: 'deadline' });

    const classAStillActive = (await request('get', attemptPath(classAAttempt.id), 'first').expect(200)).body;
    expect(classAStillActive).toMatchObject({ state: 'in_progress', deadline: originalDeadline });
  });
});
