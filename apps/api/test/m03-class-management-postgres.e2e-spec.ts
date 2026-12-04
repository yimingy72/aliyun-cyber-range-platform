import { randomUUID } from 'node:crypto';
import { PrismaService } from '../src/database/prisma.service';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingLearnerLifecycleService } from '../src/teaching/teaching-learner-lifecycle.service';
import { TeachingLearnerAccountsService } from '../src/teaching/teaching-learner-accounts.service';
import { ClassIdentityWorkerService } from '../src/teaching/class-identity-worker.service';
import { runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import { IdentityDirectoryTimeout } from '../src/identity/keycloak-account-provisioner';
import { PlatformAccountsService } from '../src/identity/platform-accounts.service';
import { assertAuthorizationManagers } from '../src/authorization/authorization-invariants';

const url = process.env.M03_TEST_DATABASE_URL;
(url ? describe : describe.skip)('M03 class management with real PostgreSQL', () => {
  let db: PrismaService, access: PlatformAccessService, classes: TeachingClassService, learners: TeachingLearnerAccountsService, worker: ClassIdentityWorkerService;
  let prefix: string;
  const identities = new Map<string, { id: string; username: string; displayName: string; enabled: boolean; protectedIdentity?: boolean }>();
  const directory = { getUser: jest.fn(async (id: string) => { const user = identities.get(id); if (!user) throw new Error('missing'); return { ...user }; }),
    learnerIdentity: jest.fn(async (id: string) => { const user = identities.get(id); if (!user) throw new Error('missing'); return { ...user, protectedIdentity: user.protectedIdentity === true }; }),
    createUser: jest.fn(async ({ username, displayName }: { username: string; displayName: string }) => { const id = `kc-${randomUUID()}`; identities.set(id,{ id,username,displayName,enabled:true }); return { id }; }),
    setEnabled: jest.fn(async (id: string, enabled: boolean) => { identities.get(id)!.enabled = enabled; }), logout: jest.fn(async () => undefined) };
  const original = { ...process.env };
  const id = (part: string) => `${prefix}-${part}`;
  const actor = (name = 'teacher') => ({ id: id(name), role: name === 'admin' ? 'admin' as const : 'user' as const, isPlatformManager: name === 'admin' });
  const request = (name = 'teacher') => ({ headers: {}, adminUser: actor(name), authContext: { source: 'web', oauthClientId: 'fixture' } }) as never;
  const expiry = () => new Date(Date.now() + 86400000).toISOString();
  const scope = <T>(fn: () => Promise<T>) => runInSystemCloudWorkspaceScope(fn);
  const read = () => scope(() => db.platformUser.findUniqueOrThrow({ where: { id: id('learner') }, include: accountAccessInclude }));
  const updateExpiry = (classId: string, at: string) => scope(() => db.teachingClass.update({ where: { id: classId }, data: { expiresAt: new Date(at) } }));
  beforeAll(async () => {
    process.env.PLATFORM_RBAC_MODE='enforce'; process.env.OIDC_ISSUER='http://isolated-m03.invalid/realms/m03';
    process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY=Buffer.alloc(32,11).toString('hex');
    db = new PrismaService({ datasources: { db: { url: url! } } }); access = new PlatformAccessService(db);
    classes = new TeachingClassService(db,access); worker = new ClassIdentityWorkerService(db,directory as never);
    learners = new TeachingLearnerAccountsService(db,access,classes,directory as never,new TeachingLearnerLifecycleService(db,access,classes,directory as never)); await access.ensurePresetRoles();
  });
  beforeEach(async () => scope(async () => {
    prefix = `m03-${randomUUID().slice(0,10)}`; identities.clear(); jest.clearAllMocks();
    await db.cloudWorkspace.createMany({ data: ['a','b'].map(n => ({ id:id(`space-${n}`),provider:'alibaba_cloud',accountUid:id(`account-${n}`),displayName:n })) });
    for (const name of ['admin','teacher','teacher2','teacher-b','learner']) {
      const subject=id(`subject-${name}`); identities.set(subject,{id:subject,username:id(name),displayName:name,enabled:true});
      await db.platformUser.create({ data: { id:id(name),username:name,loginUsername:id(name),passwordHash:'',oidcIssuer:process.env.OIDC_ISSUER,oidcSubject:subject,
        lifecycleType:name==='learner'?'class_managed':'staff',cloudWorkspaceId:name==='admin'?null:id(name==='teacher-b'?'space-b':'space-a') } });
      await db.userRoleAssignment.create({ data: { id:randomUUID(),userId:id(name),roleId:name==='admin'?'role-platform-admin':name==='learner'?'role-learner':'role-teacher',scopeType:name==='admin'||name==='learner'?'platform':'workspace',scopeId:name==='admin'||name==='learner'?'':id(name==='teacher-b'?'space-b':'space-a') } });
      if (name!=='admin' && name!=='learner') await db.workspaceMembership.create({ data:{id:randomUUID(),userId:id(name),cloudWorkspaceId:id(name==='teacher-b'?'space-b':'space-a'),source:'test'} });
    }
    for (const name of ['one','two']) await db.teachingClass.create({ data: { id:id(name),name,code:id(`code-${name}`),cloudWorkspaceId:id('space-a'),createdByUserId:id('teacher'),expiresAt:new Date(expiry()),teachers:{create:[{userId:id('teacher')},{userId:id('teacher2')}]}} });
    await db.teachingClass.create({ data:{id:id('foreign'),name:'foreign',cloudWorkspaceId:id('space-b'),createdByUserId:id('admin'),expiresAt:new Date(expiry()),teachers:{create:[{userId:id('teacher-b')}]}} });
    await db.classEnrollment.create({ data:{id:id('enrollment'),classId:id('one'),userId:id('learner'),username:'Same',normalizedUsername:'same'} });
  }));
  afterEach(async () => scope(async () => {
    const ops = await db.identityAccountOperation.findMany({where:{actorUserId:{startsWith:prefix}},select:{targetUserId:true}});
    const ids=[id('admin'),id('teacher'),id('teacher2'),id('teacher-b'),id('learner'),...ops.map(o=>o.targetUserId)];
    await db.platformAuditEvent.deleteMany({where:{actorUserId:{startsWith:prefix}}});
    await db.classIdentityOperation.deleteMany({where:{userId:{in:ids}}});
    await db.identityAccountOperation.deleteMany({where:{targetUserId:{in:ids}}});
    await db.classEnrollment.deleteMany({where:{userId:{in:ids}}});
    await db.classTeacher.deleteMany({where:{classId:{startsWith:prefix}}});
    await db.teachingClass.deleteMany({where:{id:{startsWith:prefix}}});
    await db.userRoleAssignment.deleteMany({where:{userId:{in:ids}}});
    await db.workspaceMembership.deleteMany({where:{userId:{in:ids}}});
    await db.platformUser.deleteMany({where:{id:{in:ids}}});
    await db.cloudWorkspace.deleteMany({where:{id:{startsWith:prefix}}});
  }));
  afterAll(async () => {await db.$disconnect();process.env=original;});

  it('previews shortening and protects both impact membership and class version', async () => {
    const current=await classes.get(actor(),id('one'));
    await expect(classes.update(actor(),id('one'),{expiresAt:new Date(1).toISOString(),expectedVersion:current.lifecycleVersion})).rejects.toThrow('预览');
    const impact=await classes.expiryImpact(actor(),id('one'),new Date(1).toISOString());
    expect(impact).toMatchObject({affectedLearnerCount:1,taskIntegration:'available',openTaskCount:0,scheduledTaskCount:0,runningInstanceCount:0});
    const changed=await classes.update(actor(),id('one'),{expiresAt:new Date(1).toISOString(),expectedVersion:current.lifecycleVersion,impactToken:impact.impactToken,confirmImpact:true});
    expect(changed.lifecycleVersion).toBe(current.lifecycleVersion+1);
    await expect(classes.update(actor(),id('one'),{name:'stale',expectedVersion:current.lifecycleVersion})).rejects.toThrow('变化');
    expect(accountAccessIssue(await read())).toBe('class_expired');
  });
  it('rejects a stale shortening impact after membership changes even with the current class version', async () => {
    const before = await classes.get(actor(), id('one'));
    const expiresAt = new Date(1).toISOString();
    const impact = await classes.expiryImpact(actor(), id('one'), expiresAt);
    expect(impact.affectedLearnerCount).toBe(1);

    await classes.removeLearner(actor(), id('one'), id('learner'));
    const current = await classes.get(actor(), id('one'));
    expect(current.lifecycleVersion).toBeGreaterThan(before.lifecycleVersion);
    expect(current.learnerCount).toBe(0);

    await expect(classes.update(actor(), id('one'), {
      expiresAt, expectedVersion: current.lifecycleVersion, impactToken: impact.impactToken, confirmImpact: true,
    })).rejects.toThrow('重新预览');
    const unchanged = await classes.get(actor(), id('one'));
    expect(unchanged.expiresAt).toBe(before.expiresAt);
    expect(unchanged.lifecycleVersion).toBe(current.lifecycleVersion);
  });
  it('selects only effective same-space staff and keeps the final effective teacher', async () => {
    const candidates=await classes.teacherCandidates(actor(),id('one'),undefined);
    expect(candidates.items.map(c=>c.id)).toEqual(expect.arrayContaining([id('teacher'),id('teacher2')]));
    expect(candidates.items.map(c=>c.id)).not.toContain(id('teacher-b'));
    await expect(classes.bindTeacher(actor(),id('one'),id('teacher-b'))).rejects.toThrow();
    await expect(classes.unbindTeacher(actor(),id('one'),id('teacher'),false)).rejects.toThrow('解除');
    await classes.unbindTeacher(actor(),id('one'),id('teacher'),true);
    await expect(classes.unbindTeacher(actor('teacher2'),id('one'),id('teacher2'),true)).rejects.toThrow('保留');
  });
  it('transfers by stable identity, preserves immutable history, and rejects cross-space targets', async () => {
    const source=await classes.get(actor(),id('one')), target=await classes.get(actor(),id('two'));
    const before=await read();
    await expect(classes.transferLearner(actor('admin'),id('one'),id('learner'),{targetClassId:id('foreign'),expectedVersion:source.lifecycleVersion,targetExpectedVersion:1},id('space-a'))).rejects.toThrow();
    const moved=await classes.transferLearner(actor(),id('one'),id('learner'),{targetClassId:id('two'),expectedVersion:source.lifecycleVersion,targetExpectedVersion:target.lifecycleVersion});
    expect(moved.username).toBe('Same');
    const after=await read(); expect([after.id,after.oidcSubject,after.loginUsername]).toEqual([before.id,before.oidcSubject,before.loginUsername]);
    expect(after.classEnrollments[0].classId).toBe(id('two'));
    const old=await db.classEnrollment.findUniqueOrThrow({where:{id:id('enrollment')}});expect(old.removedAt).not.toBeNull();
    await expect(db.classEnrollment.update({where:{id:old.id},data:{removedAt:null}})).rejects.toThrow('immutable');
  });
  it('freezes at expiry, logs out, and restores only a class-owned cause after extension', async () => {
    await updateExpiry(id('one'),new Date(1).toISOString()); await worker.runOnce();
    expect(identities.get(id('subject-learner'))!.enabled).toBe(false);expect(directory.logout).toHaveBeenCalledWith(id('subject-learner'));
    expect((await read()).accessBlockReasons[0]).toMatch(/^class_expired:/);expect((await read()).classDisabledByOperationId).toBeTruthy();
    await updateExpiry(id('one'),expiry()); await worker.runOnce();
    expect(identities.get(id('subject-learner'))!.enabled).toBe(true);expect(accountAccessIssue(await read())).toBeNull();
    expect(identities.get(id('subject-teacher'))!.enabled).toBe(true);
  });
  it.each(['manual_disabled','external_disabled','legacy_review','password_reset_pending'])('does not clear %s during extension', async reason => {
    await updateExpiry(id('one'),new Date(1).toISOString()); await worker.runOnce();
    await scope(()=>db.platformUser.update({where:{id:id('learner')},data:{accessBlockReasons:{push:reason}}}));
    await updateExpiry(id('one'),expiry());await worker.runOnce();
    expect(identities.get(id('subject-learner'))!.enabled).toBe(false);expect((await read()).accessBlockReasons).toContain(reason);
  });
  it('does not claim an already externally disabled identity as a class-owned disable', async () => {
    identities.get(id('subject-learner'))!.enabled=false;
    await updateExpiry(id('one'),new Date(1).toISOString());await worker.runOnce();
    expect((await read()).accessBlockReasons).toContain('external_disabled');
    await updateExpiry(id('one'),expiry());await worker.runOnce();expect(identities.get(id('subject-learner'))!.enabled).toBe(false);
  });
  it('finishes a late disable after transfer and safely restores it on the next sweep', async () => {
    await updateExpiry(id('one'),new Date(1).toISOString());
    directory.setEnabled.mockImplementationOnce(async (subject, enabled) => {
      identities.get(subject)!.enabled=enabled;
      const source=await classes.get(actor(),id('one')),target=await classes.get(actor(),id('two'));
      await classes.transferLearner(actor(),id('one'),id('learner'),{targetClassId:id('two'),expectedVersion:source.lifecycleVersion,targetExpectedVersion:target.lifecycleVersion});
    });
    await worker.runOnce();await worker.runOnce();
    expect((await read()).classEnrollments[0].classId).toBe(id('two'));expect(accountAccessIssue(await read())).toBeNull();expect(identities.get(id('subject-learner'))!.enabled).toBe(true);
  });
  it('records unknown disable outcomes and retries without dropping the platform block', async () => {
    await updateExpiry(id('one'),new Date(1).toISOString());directory.setEnabled.mockRejectedValueOnce(new IdentityDirectoryTimeout());
    await worker.runOnce();const op=await db.classIdentityOperation.findFirstOrThrow({where:{userId:id('learner')}});expect(op.state).toBe('identity_unconfirmed');
    expect(accountAccessIssue(await read())).toMatch(/^class_expired:/);
    await db.classIdentityOperation.update({where:{id:op.id},data:{retryAt:new Date(1)}});await worker.runOnce();expect(identities.get(id('subject-learner'))!.enabled).toBe(false);
  });
  it('marks a class for takeover when emergency disabling the last valid teacher', async () => {
    await scope(()=>db.platformUser.updateMany({where:{id:{in:[id('teacher'),id('teacher2')]}},data:{status:'disabled',accessBlockReasons:['manual_disabled']}}));
    const affected=await scope(()=>db.$transaction(tx=>assertAuthorizationManagers(tx,false,[id('teacher'),id('teacher2')],true)));
    expect(affected.map(c=>c.id)).toContain(id('one'));expect((await db.teachingClass.findUniqueOrThrow({where:{id:id('one')}})).takeoverRequired).toBe(true);
  });
  it('creates a learner once, permits repeat password reads, and rejects a same-class alias conflict', async () => {
    const target=await classes.get(actor(),id('one'));const operationId=randomUUID();
    const input={operationId,username:'new-user',displayName:'新学员',password:'M03-Test-Password-123!',expectedVersion:target.lifecycleVersion};
    const created=await learners.create(request(),id('one'),input);expect(created.state).toBe('completed');expect(created.credentialAvailable).toBe(true);
    const replay=await learners.create(request(),id('one'),input);expect(replay.userId).toBe(created.userId);expect(directory.createUser).toHaveBeenCalledTimes(1);
    const credential=await learners.credential(request(),operationId);expect(credential.password).toBe(input.password);expect(credential.username).toBe('new-user');
    await expect(learners.credential(request(),operationId)).resolves.toEqual(credential);
    const row=await scope(()=>db.platformUser.findUniqueOrThrow({where:{id:created.userId},include:accountAccessInclude}));expect(row.lifecycleType).toBe('class_managed');expect(row.cloudWorkspaceId).toBe(id('space-a'));expect(row.loginUsername).toBe(`learner-${row.id}`);
    await expect(learners.create(request(),id('one'),{...input,operationId:randomUUID(),expectedVersion:(await classes.get(actor(),id('one'))).lifecycleVersion})).rejects.toThrow('同名');
  });
  it('does not restore revoked roles and keeps a delayed enable from escaping a newer manual disable', async () => {
    await updateExpiry(id('one'),new Date(1).toISOString());await worker.runOnce();
    await db.userRoleAssignment.updateMany({where:{userId:id('learner')},data:{status:'revoked'}});
    await updateExpiry(id('one'),expiry());await worker.runOnce();
    expect(identities.get(id('subject-learner'))!.enabled).toBe(false);
    await db.userRoleAssignment.updateMany({where:{userId:id('learner')},data:{status:'active'}});
    directory.setEnabled.mockImplementationOnce(async (subject,enabled)=>{
      identities.get(subject)!.enabled=enabled;
      await scope(()=>db.platformUser.update({where:{id:id('learner')},data:{status:'disabled',accessBlockReasons:{push:'manual_disabled'},identitySyncVersion:{increment:1},identityActiveOperationId:'new-manual-operation'}}));
    });
    await worker.runOnce();expect(identities.get(id('subject-learner'))!.enabled).toBe(false);
    expect((await read()).accessBlockReasons).toContain('manual_disabled');
    expect((await read()).identityActiveOperationId).toBe('new-manual-operation');
  });
  it('re-enrolls a removed learner using a new record and does not reopen old aliases', async () => {
    await classes.removeLearner(actor(),id('one'),id('learner'));await worker.runOnce();
    const previous=await db.classEnrollment.findUniqueOrThrow({where:{id:id('enrollment')}});
    const target=await classes.get(actor(),id('two'));
    await classes.restoreLearner(actor(),id('two'),id('learner'),{expectedVersion:target.lifecycleVersion});
    await worker.runOnce();expect(accountAccessIssue(await read())).toBeNull();
    expect((await read()).classEnrollments[0].id).not.toBe(previous.id);expect(previous.removedAt).not.toBeNull();
  });
  it('persists an uncertain create across service restart and requires explicit subject reconciliation', async () => {
    const target=await classes.get(actor(),id('one')),operationId=randomUUID();
    let createdSubject='';
    directory.createUser.mockImplementationOnce(async ({username,displayName})=>{
      createdSubject=`kc-${randomUUID()}`;identities.set(createdSubject,{id:createdSubject,username,displayName,enabled:true});throw new IdentityDirectoryTimeout();
    });
    const input={operationId,username:'uncertain',displayName:'结果待核验',email:'learner@example.test',expectedVersion:target.lifecycleVersion};
    const result=await learners.create(request(),id('one'),input);expect(result.state).toBe('identity_unconfirmed');
    const restarted=new TeachingLearnerAccountsService(db,access,classes,directory as never,new TeachingLearnerLifecycleService(db,access,classes,directory as never));
    await expect(restarted.retry(request(),operationId)).rejects.toThrow('核验');
    await expect(restarted.reconcile(request(),operationId,{subject:createdSubject,expectedUpdatedAt:result.updatedAt.toISOString()})).rejects.toThrow('管理员');
    const reconciled=await restarted.reconcile(request('admin'),operationId,{subject:createdSubject,expectedUpdatedAt:result.updatedAt.toISOString()},id('space-a'));
    expect(reconciled.state).toBe('completed');expect(reconciled.credentialAvailable).toBe(false);expect(directory.createUser).toHaveBeenCalledTimes(1);
    expect((await classes.learnerDetail(actor(),result.userId)).email).toBe('learner@example.test');
  });
  it('refuses saved-password reads after the directory identity becomes protected', async () => {
    const target = await classes.get(actor(), id('one')), operationId = randomUUID();
    const created = await learners.create(request(), id('one'), { operationId, username: 'protected-after-create', password: 'OriginalPassword!123', expectedVersion: target.lifecycleVersion });
    const stored = await scope(() => db.identityAccountOperation.findUniqueOrThrow({ where: { id: operationId } }));
    identities.get(stored.externalSubject!)!.protectedIdentity = true;
    await expect(learners.credential(request(), operationId)).rejects.toMatchObject({ status: 409, response: { code: 'PASSWORD_RECORD_UNAVAILABLE' } });
    const refused = await scope(() => db.identityAccountOperation.findUniqueOrThrow({ where: { id: operationId } }));
    expect(stored.savedEncryptedCredential).toBeTruthy();
    expect(refused).toEqual(stored);
    expect(created.state).toBe('completed');
  });
  it('serializes concurrent learner creation and allows repeatable reads by current managing teachers', async () => {
    const target=await classes.get(actor(),id('one')),operationId=randomUUID();
    const input={operationId,username:'concurrent',displayName:'并发学员',expectedVersion:target.lifecycleVersion};
    await Promise.all([learners.create(request(),id('one'),input),learners.create(request(),id('one'),input)]);
    expect(directory.createUser).toHaveBeenCalledTimes(1);
    const [creator, coTeacher] = await Promise.all([learners.credential(request(), operationId), learners.credential(request('teacher2'), operationId)]);
    expect(creator).toMatchObject({ operationId, username: 'concurrent', password: expect.any(String) });
    expect(coTeacher).toEqual(creator);
    await expect(learners.credential(request('teacher-b'), operationId)).rejects.toMatchObject({ status: 404 });
    expect(directory.createUser).toHaveBeenCalledTimes(1);
  });

  it('protects an enrolled platform administrator and keeps ordinary learner removal stable across sweeps', async () => {
    const protectedGrant = id('class-managed-admin');
    await scope(() => db.userRoleAssignment.create({ data: {
      id: protectedGrant, userId: id('learner'), roleId: 'role-platform-admin', scopeType: 'platform', scopeId: '',
    } }));
    await expect(classes.removeLearner(actor(), id('one'), id('learner'))).rejects.toMatchObject({
      status: 409, response: { message: '班级中有平台管理员账号，请先由平台管理员交接角色。' },
    });
    expect(await db.classEnrollment.findUniqueOrThrow({ where: { id: id('enrollment') } })).toMatchObject({ removedAt: null });
    expect(await db.classIdentityOperation.count({ where: { userId: id('learner') } })).toBe(0);
    await scope(() => db.userRoleAssignment.update({ where: { id: protectedGrant }, data: { status: 'revoked' } }));
    await classes.removeLearner(actor(), id('one'), id('learner'));
    await worker.runOnce();
    const first = await read();
    await worker.runOnce(); await worker.runOnce();
    expect((await read()).accessBlockReasons).toEqual(first.accessBlockReasons);
    expect(await db.classIdentityOperation.count({ where: { userId: id('learner') } })).toBe(1);
    const waiting = await classes.learners(actor(), undefined, undefined, { status: 'unassigned' });
    expect(waiting).toEqual(expect.arrayContaining([expect.objectContaining({ id: id('learner'), currentClassId: null, accountState: 'unassigned' })]));
  });
  it('preserves class disable ownership when an expired class changes again', async () => {
    await updateExpiry(id('one'), new Date(1).toISOString()); await worker.runOnce();
    await scope(() => db.teachingClass.update({ where: { id: id('one') }, data: { name: '更名后仍到期' } }));
    await worker.runOnce();
    await updateExpiry(id('one'), expiry()); await worker.runOnce();
    expect(identities.get(id('subject-learner'))!.enabled).toBe(true);
    expect(accountAccessIssue(await read())).toBeNull();
  });
  it('does not expose current learner data to a former teacher after transfer', async () => {
    await db.classTeacher.delete({ where: { classId_userId: { classId: id('two'), userId: id('teacher') } } });
    const source = await classes.get(actor('admin'), id('one'), id('space-a'));
    const target = await classes.get(actor('admin'), id('two'), id('space-a'));
    await classes.transferLearner(actor('admin'), id('one'), id('learner'), {
      targetClassId: id('two'), expectedVersion: source.lifecycleVersion, targetExpectedVersion: target.lifecycleVersion,
    }, id('space-a'));
    await expect(classes.learnerDetail(actor(), id('learner'))).rejects.toThrow();
    expect((await classes.learners(actor())).map(row => row.id)).not.toContain(id('learner'));
    expect((await classes.learners(actor('teacher2'))).map(row => row.id)).toContain(id('learner'));
  });
  it('lets an administrator find and re-enroll an account after its class is deleted', async () => {
    await classes.remove(actor(), id('one'));
    await worker.runOnce();
    expect((await classes.learners(actor('admin'), id('space-a'))).map(row => row.id)).toContain(id('learner'));
    expect((await classes.learnerDetail(actor('admin'), id('learner'), id('space-a'))).accountState).toBe('unassigned');
    const target = await classes.get(actor('admin'), id('two'), id('space-a'));
    await classes.restoreLearner(actor('admin'), id('two'), id('learner'), { expectedVersion: target.lifecycleVersion }, id('space-a'));
    await worker.runOnce();
    expect(accountAccessIssue(await read())).toBeNull();
  });
  it('finds durable create receipts after reopening and denies reads through the old class after transfer', async () => {
    const target = await classes.get(actor(), id('one'));
    const receipt = await learners.create(request(), id('one'), { operationId: randomUUID(), username: 'reopen', displayName: '可重新打开', expectedVersion: target.lifecycleVersion });
    const reopened = await learners.list(request(), {});
    expect(reopened.items.map(row => row.id)).toContain(receipt.id);
    await expect(learners.list(request('teacher-b'), { scope: 'all' })).rejects.toThrow();
    const source = await classes.get(actor(), id('one')), next = await classes.get(actor(), id('two'));
    await classes.transferLearner(actor(), id('one'), receipt.userId, { targetClassId: id('two'), expectedVersion: source.lifecycleVersion, targetExpectedVersion: next.lifecycleVersion });
    await expect(learners.credential(request(), receipt.id)).rejects.toMatchObject({ status: 404 });
  });
  it('stops directory writes after a worker loses its execution token', async () => {
    await updateExpiry(id('one'), new Date(1).toISOString());
    directory.getUser.mockImplementationOnce(async subject => {
      await db.classIdentityOperation.updateMany({ where: { userId: id('learner'), state: 'running' }, data: { executionToken: 'another-worker' } });
      return { ...identities.get(subject)! };
    });
    await worker.runOnce();
    expect(directory.setEnabled).not.toHaveBeenCalled();
    expect((await db.classIdentityOperation.findFirstOrThrow({ where: { userId: id('learner') } })).executionToken).toBe('another-worker');
  });

  it('keeps equal student numbers in different classes as distinct stable identities', async () => {
    const first = await learners.create(request(), id('one'), { operationId: randomUUID(), username: 'same-no', displayName: '甲',
      studentNo: '001', expectedVersion: (await classes.get(actor(), id('one'))).lifecycleVersion });
    const second = await learners.create(request(), id('two'), { operationId: randomUUID(), username: 'same-no', displayName: '乙',
      studentNo: '001', expectedVersion: (await classes.get(actor(), id('two'))).lifecycleVersion });
    expect(first.state).toBe('completed'); expect(second.state).toBe('completed'); expect(first.userId).not.toBe(second.userId);
  });

  it('resolves the class cause after extension and lets an administrator explicitly lift the remaining manual disable', async () => {
    const accounts = new PlatformAccountsService(db, access, directory as never);
    await updateExpiry(id('one'), new Date(1).toISOString());
    await worker.runOnce();
    expect((await read()).classDisabledByOperationId).toBeTruthy();
    const disabled = await accounts.setStatus(request('admin'), id('learner'), { operationId: randomUUID(), status: 'disabled' });
    expect(disabled.status).toBe('completed');
    expect((await read()).accessBlockReasons).toEqual(expect.arrayContaining(['manual_disabled', expect.stringMatching(/^class_expired:/)]));
    await updateExpiry(id('one'), expiry());
    await worker.runOnce();
    expect((await read()).accessBlockReasons).toEqual(['manual_disabled']);
    expect((await read()).status).toBe('disabled');
    expect(identities.get(id('subject-learner'))!.enabled).toBe(false);
    const enabled = await accounts.setStatus(request('admin'), id('learner'), { operationId: randomUUID(), status: 'active' });
    expect(enabled.status).toBe('completed');
    expect(accountAccessIssue(await read())).toBeNull();
    expect((await read()).classDisabledByOperationId).toBeNull();
    expect((await read()).identityDisabledByOperationId).toBeNull();
    expect(identities.get(id('subject-learner'))!.enabled).toBe(true);
  });

  it('does not disable an already restored account when a late worker loses its lease to a successful replacement', async () => {
    await updateExpiry(id('one'), new Date(1).toISOString());
    await worker.runOnce();
    await updateExpiry(id('one'), expiry());
    directory.setEnabled.mockClear();
    directory.logout.mockClear();
    const replacement = new ClassIdentityWorkerService(db, directory as never);
    directory.setEnabled.mockImplementationOnce(async (subject, enabled) => {
      expect(enabled).toBe(true);
      identities.get(subject)!.enabled = enabled;
      const running = await db.classIdentityOperation.findFirstOrThrow({ where: { userId: id('learner'), action: 'restore', state: 'running' } });
      await db.classIdentityOperation.update({ where: { id: running.id }, data: { leaseExpiresAt: new Date(1) } });
      await replacement.runOnce();
      expect((await db.classIdentityOperation.findUniqueOrThrow({ where: { id: running.id } })).state).toBe('completed');
      expect(accountAccessIssue(await read())).toBeNull();
    });
    await worker.runOnce();
    expect(directory.setEnabled.mock.calls.map(([, enabled]) => enabled)).toEqual([true]);
    expect(directory.logout).not.toHaveBeenCalled();
    expect(identities.get(id('subject-learner'))!.enabled).toBe(true);
    expect(accountAccessIssue(await read())).toBeNull();
    expect((await read()).classDisabledByOperationId).toBeNull();
  });

  it.each([
    { state: 'pending', stage: 'intent', activeLease: false },
    { state: 'pending', stage: 'profile_updated', activeLease: false },
    { state: 'running', stage: 'intent', activeLease: false },
    { state: 'running', stage: 'profile_updated', activeLease: false },
    { state: 'running', stage: 'intent', activeLease: true },
    { state: 'running', stage: 'profile_updated', activeLease: true },
  ])('prioritizes expiry over a $state/$stage profile operation with active lease $activeLease', async ({ state, stage, activeLease }) => {
    const operationId = randomUUID();
    await scope(async () => {
      const account = await db.platformUser.update({ where: { id: id('learner') }, data: {
        identitySyncVersion: { increment: 1 }, identityActiveOperationId: operationId,
      } });
      await db.identityAccountOperation.create({ data: { id: operationId, actorUserId: id('admin'), targetUserId: account.id,
        type: 'profile', state, stage, requestHash: 'expiry-profile-regression', requestData: { displayName: '待同步姓名' },
        issuer: account.oidcIssuer!, externalSubject: account.oidcSubject, accountVersion: account.identitySyncVersion,
        executionToken: state === 'running' ? 'profile-worker' : null,
        leaseExpiresAt: state === 'running' ? new Date(activeLease ? Date.now() + 60_000 : 1) : null,
      } });
    });
    await updateExpiry(id('one'), new Date(1).toISOString());
    await worker.runOnce();
    const operation = await db.identityAccountOperation.findUniqueOrThrow({ where: { id: operationId } });
    expect(accountAccessIssue(await read())).toMatch(/^class_expired:/);
    if (activeLease) {
      expect(operation).toMatchObject({ state: 'running', stage, executionToken: 'profile-worker' });
      expect(directory.setEnabled).not.toHaveBeenCalled();
      expect(directory.logout).not.toHaveBeenCalled();
      expect(identities.get(id('subject-learner'))!.enabled).toBe(true);
      expect(await db.classIdentityOperation.count({ where: { userId: id('learner') } })).toBe(0);
      expect((await classes.get(actor(), id('one'))).syncSummary.pending).toBe(1);
      return;
    }
    expect(operation).toMatchObject({ state: 'superseded', stage: 'superseded', executionToken: null,
      leaseExpiresAt: null, errorCode: 'class_lifecycle_priority' });
    expect(directory.setEnabled).toHaveBeenCalledWith(id('subject-learner'), false);
    expect(directory.logout).toHaveBeenCalledWith(id('subject-learner'));
    expect(identities.get(id('subject-learner'))!.enabled).toBe(false);
    expect((await read()).classDisabledByOperationId).toBeTruthy();
    expect((await db.classIdentityOperation.findFirstOrThrow({ where: { userId: id('learner') } })).state).toBe('completed');
  });

  it('rejects a stale disabled directory snapshot after a replacement worker has completed disable and restore', async () => {
    await updateExpiry(id('one'), new Date(1).toISOString());
    const replacement = new ClassIdentityWorkerService(db, directory as never);
    directory.getUser.mockImplementationOnce(async subject => {
      const stale = { ...identities.get(subject)!, enabled: false };
      const running = await db.classIdentityOperation.findFirstOrThrow({ where: { userId: id('learner'), action: 'disable', state: 'running' } });
      await db.classIdentityOperation.update({ where: { id: running.id }, data: { leaseExpiresAt: new Date(1) } });
      await replacement.runOnce();
      expect((await db.classIdentityOperation.findUniqueOrThrow({ where: { id: running.id } })).state).toBe('completed');
      await updateExpiry(id('one'), expiry());
      await replacement.runOnce();
      expect(accountAccessIssue(await read())).toBeNull();
      expect((await read()).classDisabledByOperationId).toBeNull();
      expect(identities.get(subject)!.enabled).toBe(true);
      return stale;
    });
    await worker.runOnce();
    const restored = await read();
    expect(restored.accessBlockReasons).toEqual([]);
    expect(restored.classDisabledByOperationId).toBeNull();
    expect(restored.identityDisabledByOperationId).toBeNull();
    expect(restored.identityActiveOperationId).toBeNull();
    expect(accountAccessIssue(restored)).toBeNull();
    expect(directory.setEnabled.mock.calls.map(([, enabled]) => enabled)).toEqual([false, true]);
    expect(directory.logout).toHaveBeenCalledTimes(1);
    expect(identities.get(id('subject-learner'))!.enabled).toBe(true);
    expect(await db.classIdentityOperation.count({ where: { userId: id('learner'), state: 'completed' } })).toBe(2);
  });

  it('hides same-space staff from learner lookup even without active role assignments', async () => {
    await scope(async () => {
      await db.platformUser.update({ where: { id: id('teacher2') }, data: { studentNo: id('staff-number') } });
      await db.userRoleAssignment.updateMany({ where: { userId: id('teacher2') }, data: { status: 'revoked' } });
    });
    await expect(classes.lookup(actor(), { studentNo: id('staff-number') })).rejects.toThrow('未找到');
    await expect(classes.lookup(actor('admin'), { studentNo: id('staff-number') }, id('space-a'))).rejects.toThrow('未找到');
  });

  it('hides a transferred then unassigned learner from the former teacher lookup and preserves closed enrollments', async () => {
    await scope(() => db.platformUser.update({ where: { id: id('learner') }, data: { studentNo: id('private-number') } }));
    expect((await classes.lookup(actor(), { studentNo: id('private-number') })).id).toBe(id('learner'));
    const source = await classes.get(actor(), id('one')), target = await classes.get(actor(), id('two'));
    await classes.transferLearner(actor(), id('one'), id('learner'), { targetClassId: id('two'),
      expectedVersion: source.lifecycleVersion, targetExpectedVersion: target.lifecycleVersion });
    await classes.unbindTeacher(actor(), id('two'), id('teacher'), true);
    await classes.removeLearner(actor('teacher2'), id('two'), id('learner'));
    expect((await classes.learners(actor())).map(row => row.id)).not.toContain(id('learner'));
    await expect(classes.learnerDetail(actor(), id('learner'))).rejects.toThrow();
    await expect(classes.lookup(actor(), { studentNo: id('private-number') })).rejects.toThrow('未找到');
    await expect(classes.lookup(actor(), { username: 'Same' })).rejects.toThrow('未找到');
    await expect(classes.addLearner(actor(), id('one'), id('learner'))).rejects.toThrow();
    const history = await db.classEnrollment.findMany({ where: { userId: id('learner') } });
    expect(history).toHaveLength(2);
    expect(history.every(row => row.removedAt !== null)).toBe(true);
  });

});
