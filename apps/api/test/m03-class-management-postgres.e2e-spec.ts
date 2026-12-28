import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { ADMIN_REPOSITORY } from '../src/admin/admin.repository';
import { OidcJwtVerifier } from '../src/admin/oidc-jwt-verifier';
import { OidcPrincipalResolver } from '../src/admin/oidc-principal-resolver';
import { runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { KeycloakIdentityService } from '../src/auth/keycloak-identity.service';
import { assertAuthorizationManagers } from '../src/authorization/authorization-invariants';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { configureApp } from '../src/bootstrap/configure-app';
import { PrismaService } from '../src/database/prisma.service';
import { IdentityDirectoryTimeout, KeycloakAccountProvisioner } from '../src/identity/keycloak-account-provisioner';
import { PlatformAccountsService } from '../src/identity/platform-accounts.service';
import { ClassIdentityWorkerService } from '../src/teaching/class-identity-worker.service';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingLearnerAccountsController } from '../src/teaching/teaching-learner-accounts.controller';
import { TeachingLearnerAccountsService } from '../src/teaching/teaching-learner-accounts.service';
import { TeachingLearnerLifecycleService } from '../src/teaching/teaching-learner-lifecycle.service';
import { TeachingController } from '../src/teaching/teaching.controller';
import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import http from 'supertest';

describe('m03-class-management-postgres', () => {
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
});

describe('m03-class-management-http', () => {
const databaseUrl = process.env.M03_TEST_DATABASE_URL;

(databaseUrl ? describe : describe.skip)('M03 teaching HTTP routes with real authorization and PostgreSQL', () => {
  let app: INestApplication;
  let db: PrismaService;
  let prefix: string;
  const originalEnv = { ...process.env };
  const issuer = 'http://m03-http-isolated.invalid/realms/test';
  const identities = new Map<string, { id: string; username: string; displayName: string; enabled: boolean }>();
  const directory = {
    learnerIdentity: jest.fn(async (subject: string) => {
      const user = identities.get(subject);
      if (!user) throw new Error('Missing fixture identity');
      return { ...user, protectedIdentity: false };
    }),
    getUser: jest.fn(async (subject: string) => {
      const user = identities.get(subject);
      if (!user) throw new Error('Missing fixture identity');
      return { ...user };
    }),
    createUser: jest.fn(async ({ username, displayName }: { username: string; displayName: string }) => {
      const subject = `kc-${randomUUID()}`;
      identities.set(subject, { id: subject, username, displayName, enabled: true });
      return { id: subject };
    }),
  };
  const id = (name: string) => `${prefix}-${name}`;
  const scoped = <T>(work: () => Promise<T>) => runInSystemCloudWorkspaceScope(work);
  const endpoint = (name: string, method: 'get' | 'post' | 'patch' | 'delete', path: string, workspace?: string) => {
    const request = http(app.getHttpServer())[method](path).set('authorization', `Bearer ${id(name)}.fixture.signature`);
    return workspace ? request.set('x-cloud-workspace-id', workspace) : request;
  };
  const classPath = (name = 'one') => `/admin/teaching/classes/${id(name)}`;
  const operationPath = (operationId: string) => `/admin/teaching/learner-operations/${operationId}`;

  beforeAll(async () => {
    if (!['localhost', '127.0.0.1', '::1', 'm02-postgres', 'teaching-ci-postgres'].includes(new URL(databaseUrl!).hostname)) {
      throw new Error('M03 HTTP tests require isolated local PostgreSQL');
    }
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.PLATFORM_AUTH_MODE = 'keycloak';
    process.env.OIDC_ISSUER = issuer;
    process.env.OIDC_UNIFIED_CLIENT_ID = 'cyber-range';
    process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY = 'cd'.repeat(32);
    db = new PrismaService({ datasources: { db: { url: databaseUrl! } } });
    const module = await Test.createTestingModule({
      controllers: [TeachingController, TeachingLearnerAccountsController],
      providers: [AdminAuthGuard, OidcPrincipalResolver, PlatformAccessService, TeachingClassService, TeachingLearnerAccountsService, TeachingLearnerLifecycleService,
        { provide: PrismaService, useValue: db },
        { provide: KeycloakAccountProvisioner, useValue: directory },
        { provide: OidcJwtVerifier, useValue: {
          verifyAccessToken: async (token: string) => ({ issuer, subject: token.split('.')[0], authorizedParty: 'cyber-range' }),
        } },
        { provide: KeycloakIdentityService, useValue: {
          confirmActive: async (subject: string) => {
            if (!identities.get(subject)?.enabled) throw new UnauthorizedException('Fixture identity is disabled');
            return { username: identities.get(subject)!.username };
          },
        } },
        { provide: ADMIN_REPOSITORY, useValue: {
          getPlatformUserByOidcIdentity: (oidcIssuer: string, oidcSubject: string) => db.platformUser.findUnique({
            where: { oidcIssuer_oidcSubject: { oidcIssuer, oidcSubject } },
          }),
        } },
      ],
    }).compile();
    await module.get(PlatformAccessService).ensurePresetRoles();
    app = module.createNestApplication();
    configureApp(app);
    await app.init();
  });

  beforeEach(async () => scoped(async () => {
    prefix = `m03-http-${randomUUID().slice(0, 10)}`;
    identities.clear();
    jest.clearAllMocks();
    await db.cloudWorkspace.createMany({ data: ['a', 'b'].map(name => ({
      id: id(`space-${name}`), provider: 'alibaba_cloud', accountUid: id(`account-${name}`), displayName: name,
    })) });
    for (const name of ['admin', 'teacher', 'teacher2', 'outsider', 'foreign', 'learner', 'other-learner']) {
      const learner = name.endsWith('learner');
      const workspaceId = name === 'admin' ? null : id(name === 'foreign' ? 'space-b' : 'space-a');
      identities.set(id(name), { id: id(name), username: id(name), displayName: name, enabled: true });
      await db.platformUser.create({ data: {
        id: id(name), username: id(name), loginUsername: id(name), displayName: name, passwordHash: '',
        oidcIssuer: issuer, oidcSubject: id(name), lifecycleType: learner ? 'class_managed' : 'staff', cloudWorkspaceId: workspaceId,
      } });
      await db.userRoleAssignment.create({ data: {
        id: randomUUID(), userId: id(name), roleId: name === 'admin' ? 'role-platform-admin' : learner ? 'role-learner' : 'role-teacher',
        scopeType: name === 'admin' || learner ? 'platform' : 'workspace', scopeId: name === 'admin' || learner ? '' : workspaceId!,
      } });
      if (workspaceId && !learner) await db.workspaceMembership.create({ data: {
        id: randomUUID(), userId: id(name), cloudWorkspaceId: workspaceId, source: 'fixture',
      } });
    }
    for (const name of ['one', 'two', 'unrelated', 'foreign']) {
      const teachers = name === 'foreign' ? ['foreign'] : name === 'unrelated' ? ['outsider'] : ['teacher', 'teacher2'];
      await db.teachingClass.create({ data: {
        id: id(name), name, code: id(`code-${name}`), cloudWorkspaceId: id(name === 'foreign' ? 'space-b' : 'space-a'),
        createdByUserId: id('admin'), expiresAt: new Date('2099-01-01T00:00:00Z'),
        teachers: { create: teachers.map(name => ({ userId: id(name) })) },
      } });
    }
    await db.classEnrollment.createMany({ data: [
      { id: id('enrollment'), classId: id('one'), userId: id('learner'), username: 'same', normalizedUsername: 'same' },
      { id: id('other-enrollment'), classId: id('unrelated'), userId: id('other-learner'), username: 'hidden', normalizedUsername: 'hidden' },
    ] });
  }));

  afterEach(async () => scoped(async () => {
    const operations = await db.identityAccountOperation.findMany({ where: { actorUserId: { startsWith: prefix } }, select: { targetUserId: true } });
    const users = await db.platformUser.findMany({ where: { id: { startsWith: prefix } }, select: { id: true } });
    const userIds = [...users.map(user => user.id), ...operations.map(operation => operation.targetUserId)];
    await db.platformAuditEvent.deleteMany({ where: { actorUserId: { startsWith: prefix } } });
    await db.classIdentityOperation.deleteMany({ where: { userId: { in: userIds } } });
    await db.identityAccountOperation.deleteMany({ where: { actorUserId: { startsWith: prefix } } });
    await db.classEnrollment.deleteMany({ where: { userId: { in: userIds } } });
    await db.classTeacher.deleteMany({ where: { class: { createdByUserId: { startsWith: prefix } } } });
    await db.teachingClass.deleteMany({ where: { createdByUserId: { startsWith: prefix } } });
    await db.userRoleAssignment.deleteMany({ where: { userId: { in: userIds } } });
    await db.workspaceMembership.deleteMany({ where: { userId: { in: userIds } } });
    await db.platformUser.deleteMany({ where: { id: { in: userIds } } });
    await db.cloudWorkspace.deleteMany({ where: { id: { startsWith: prefix } } });
  }));
  afterAll(async () => { await app?.close(); await db?.$disconnect(); process.env = originalEnv; });

  it('requires a bearer token, infers the teacher workspace and rejects a foreign workspace header', async () => {
    await http(app.getHttpServer()).get(classPath()).expect(401);
    await http(app.getHttpServer()).get(classPath()).set('authorization', 'Bearer malformed').expect(401);
    const classes = await endpoint('teacher', 'get', '/admin/teaching/classes').expect(200);
    expect(classes.body.map((item: { id: string }) => item.id)).toEqual([id('one'), id('two')]);
    await endpoint('teacher', 'get', classPath(), id('space-b')).expect(403);
    await endpoint('teacher', 'get', '/admin/teaching/classes?scope=all').expect(403);
    await endpoint('teacher', 'get', '/admin/teaching/learner-operations?scope=all').expect(403);
  });

  it('pages and filters classes within the actual teacher scope and omits member payload on demand', async () => {
    const first = await endpoint('teacher', 'get', '/admin/teaching/classes').query({ page: 1, pageSize: 1 }).expect(200);
    const second = await endpoint('teacher', 'get', '/admin/teaching/classes').query({ page: 2, pageSize: 1 }).expect(200);
    expect(first.body).toMatchObject({ page: 1, pageSize: 1, total: 2 });
    expect(second.body).toMatchObject({ page: 2, pageSize: 1, total: 2 });
    expect(new Set([...first.body.items, ...second.body.items].map((row: { id: string }) => row.id))).toEqual(new Set([id('one'), id('two')]));
    const filtered = await endpoint('teacher', 'get', '/admin/teaching/classes').query({ page: 1, search: id('code-two'), status: 'active' }).expect(200);
    expect(filtered.body).toMatchObject({ total: 1, items: [expect.objectContaining({ id: id('two') })] });
    await endpoint('teacher', 'get', '/admin/teaching/classes').query({ page: 1, teacherId: id('outsider') }).expect(403);
    await endpoint('teacher', 'get', '/admin/teaching/classes').query({ page: 1, pageSize: 101 }).expect(400);
    await endpoint('admin', 'get', '/admin/teaching/classes?page=1&teacherId=a&teacherId=b', id('space-a')).expect(400);
    await endpoint('teacher', 'get', '/admin/teaching/learners?page=1&classId=a&classId=b').expect(400);
    const detail = await endpoint('teacher', 'get', classPath()).query({ includeLearners: '0' }).expect(200);
    expect(detail.body).toMatchObject({ id: id('one'), learnerCount: 1 });
    expect(detail.body.learners).toBeUndefined();
  });

  it('selects real teachers before creation and durably replays a class creation without duplicating it', async () => {
    const candidates = await endpoint('teacher', 'get', '/admin/teaching/classes/teachers/candidates').expect(200);
    expect(candidates.body.items.map((row: { id: string }) => row.id)).toEqual(expect.arrayContaining([id('teacher'), id('teacher2')]));
    expect(candidates.body.items.map((row: { id: string }) => row.id)).not.toContain(id('foreign'));
    await endpoint('admin', 'post', '/admin/teaching/classes', id('space-a')).send({ name: '缺少负责老师', expiresAt: '2099-01-01T00:00:00Z' }).expect(400);
    await endpoint('admin', 'post', '/admin/teaching/classes', id('space-a')).send({ name: '跨空间老师', expiresAt: '2099-01-01T00:00:00Z', teacherIds: [id('foreign')] }).expect(409);
    const input = { name: '新建共管班', expiresAt: '2099-01-01T00:00:00Z', operationId: randomUUID(), teacherIds: [id('teacher2')] };
    const results = await Promise.all([1, 2].map(() => endpoint('teacher', 'post', '/admin/teaching/classes').send(input).expect(201)));
    expect(results[0].body.id).toBe(results[1].body.id);
    expect(results[0].body.teacherIds.sort()).toEqual([id('teacher'), id('teacher2')].sort());
    expect(await db.teachingClass.count({ where: { createdByUserId: id('teacher'), name: input.name } })).toBe(1);
    await endpoint('teacher', 'post', '/admin/teaching/classes').send({ ...input, name: '不同请求' }).expect(409);
    const assigned = await endpoint('admin', 'post', '/admin/teaching/classes', id('space-a')).send({
      name: '管理员指定负责老师', expiresAt: input.expiresAt, operationId: randomUUID(), teacherIds: [id('teacher2')],
    }).expect(201);
    expect(assigned.body.teacherIds).toEqual([id('teacher2')]);
    expect(assigned.body.teacherIds).not.toContain(id('admin'));
    await endpoint('teacher2', 'get', `/admin/teaching/classes/${assigned.body.id}`).expect(200);
    await db.cloudWorkspace.update({ where: { id: id('space-a') }, data: { isReadOnly: true } });
    await endpoint('admin', 'get', '/admin/teaching/classes/teachers/candidates', id('space-a')).expect(200);
    await endpoint('admin', 'post', '/admin/teaching/classes', id('space-a')).send({
      name: '只读空间拒绝创建', expiresAt: input.expiresAt, teacherIds: [id('teacher2')],
    }).expect(403);
  });

  it('creates a Chinese username with its default display name and pages filtered learner receipts', async () => {
    const input = { operationId: randomUUID(), username: '学员Ａ12', expectedVersion: 1 };
    const created = await endpoint('teacher', 'post', `${classPath()}/learners/create`).send(input).expect(201);
    expect(created.body).toMatchObject({ state: 'completed', username: input.username, displayName: input.username });
    const alias = await db.classEnrollment.findFirstOrThrow({ where: { userId: created.body.userId, removedAt: null } });
    expect(alias).toMatchObject({ username: input.username, normalizedUsername: '学员a12' });
    const current = await endpoint('teacher', 'get', classPath()).query({ includeLearners: 0 }).expect(200);
    await endpoint('teacher', 'post', `${classPath()}/learners/create`).send({ operationId: randomUUID(), username: '学员a12', expectedVersion: current.body.lifecycleVersion }).expect(409);
    const sameName = await endpoint('teacher', 'post', `${classPath('two')}/learners/create`).send({ ...input, operationId: randomUUID() }).expect(201);
    expect(sameName.body.userId).not.toBe(created.body.userId);
    const listed = await endpoint('teacher', 'get', '/admin/teaching/learners').query({ page: 1, pageSize: 1, search: '学员', classId: id('one'), status: 'active' }).expect(200);
    expect(listed.body).toMatchObject({ total: 1, pageSize: 1, items: [expect.objectContaining({ id: created.body.userId })] });
    await db.platformUser.update({ where: { id: created.body.userId }, data: { status: 'disabled' } });
    const disabled = await endpoint('teacher', 'get', '/admin/teaching/learners').query({ page: 1, classId: id('one'), status: 'disabled' }).expect(200);
    expect(disabled.body).toMatchObject({ total: 1, items: [expect.objectContaining({ id: created.body.userId, accountState: 'disabled' })] });
    const receipts = await endpoint('teacher', 'get', '/admin/teaching/learner-operations').query({ page: 1, pageSize: 1, userId: sameName.body.userId, classId: id('two') }).expect(200);
    expect(receipts.body).toMatchObject({ total: 1, pageSize: 1, items: [expect.objectContaining({ userId: sameName.body.userId })] });
    const hidden = await endpoint('outsider', 'get', '/admin/teaching/learner-operations').query({ userId: created.body.userId }).expect(200);
    expect(hidden.body.total).toBe(0);
    const historical = await db.classEnrollment.findUniqueOrThrow({ where: { id: id('enrollment') } });
    expect(historical).toMatchObject({ userId: id('learner'), username: 'same', normalizedUsername: 'same' });
    await expect(db.classEnrollment.update({ where: { id: alias.id }, data: { normalizedUsername: 'different' } })).rejects.toThrow();
  });

  it('pages by the current class before newer historical relations and hides a learner after transfer', async () => {
    await db.classEnrollment.create({ data: { classId: id('unrelated'), userId: id('learner'), username: 'old-alias', normalizedUsername: 'old-alias', removedAt: new Date() } });
    const current = await endpoint('teacher', 'get', '/admin/teaching/learners').query({ page: 1, classId: id('one'), search: 'same' }).expect(200);
    expect(current.body).toMatchObject({ total: 1, items: [expect.objectContaining({ id: id('learner'), currentClassId: id('one') })] });
    const source = await endpoint('admin', 'get', classPath(), id('space-a')).expect(200);
    const target = await endpoint('admin', 'get', classPath('unrelated'), id('space-a')).expect(200);
    await endpoint('admin', 'post', `${classPath()}/learners/${id('learner')}/transfer`, id('space-a')).send({
      targetClassId: id('unrelated'), expectedVersion: source.body.lifecycleVersion, targetExpectedVersion: target.body.lifecycleVersion,
    }).expect(201);
    const hidden = await endpoint('teacher', 'get', '/admin/teaching/learners').query({ page: 1 }).expect(200);
    expect(hidden.body.total).toBe(0);
    const visible = await endpoint('outsider', 'get', '/admin/teaching/learners').query({ page: 1, classId: id('unrelated') }).expect(200);
    expect(visible.body.total).toBe(2);
    await endpoint('teacher', 'get', `/admin/teaching/learners/${id('learner')}`).expect(404);
  });

  it('hides unrelated and foreign classes from teacher reads and writes', async () => {
    for (const name of ['unrelated', 'foreign']) {
      await endpoint('teacher', 'get', classPath(name)).expect(404);
      await endpoint('teacher', 'get', `${classPath(name)}/teachers/candidates`).expect(404);
      await endpoint('teacher', 'patch', classPath(name)).send({ name: 'forbidden', expectedVersion: 1 }).expect(404);
      await endpoint('teacher', 'post', `${classPath(name)}/learners/create`).send({
        operationId: randomUUID(), username: 'denied', displayName: '越权开通', expectedVersion: 1,
      }).expect(404);
      await endpoint('teacher', 'post', `${classPath()}/learners/${id('learner')}/transfer`).send({
        targetClassId: id(name), expectedVersion: 1, targetExpectedVersion: 1,
      }).expect(404);
    }
    await endpoint('teacher', 'get', `/admin/teaching/learners/${id('other-learner')}`).expect(404);
    expect(directory.createUser).not.toHaveBeenCalled();
  });

  it('checks update versions and shortening impact through the class controller', async () => {
    const current = await endpoint('teacher2', 'get', classPath()).expect(200);
    await endpoint('teacher2', 'patch', classPath()).send({ name: 'missing-version' }).expect(409);
    const expiresAt = new Date(1).toISOString();
    await endpoint('teacher2', 'patch', classPath()).send({ expiresAt, expectedVersion: current.body.lifecycleVersion }).expect(409);
    const impact = await endpoint('teacher2', 'get', `${classPath()}/expiry-impact`).query({ expiresAt }).expect(200);
    expect(impact.body).toMatchObject({ affectedLearnerCount: 1, openTaskCount: 0, scheduledTaskCount: 0, runningInstanceCount: 0, taskIntegration: 'available' });
    const changed = await endpoint('teacher2', 'patch', classPath()).send({
      name: '到期班', expiresAt, expectedVersion: current.body.lifecycleVersion, impactToken: impact.body.impactToken, confirmImpact: true,
    }).expect(200);
    expect(changed.body).toMatchObject({ name: '到期班', status: 'expired', lifecycleVersion: current.body.lifecycleVersion + 1 });
    await endpoint('teacher', 'patch', classPath()).send({ name: 'stale', expectedVersion: current.body.lifecycleVersion }).expect(409);
    const learners = await endpoint('teacher', 'get', '/admin/teaching/learners?status=expired&search=same').expect(200);
    expect(learners.body.map((item: { id: string }) => item.id)).toEqual([id('learner')]);
    const expiredPage = await endpoint('teacher', 'get', '/admin/teaching/learners').query({ page: 1, status: 'expired', search: 'same' }).expect(200);
    expect(expiredPage.body).toMatchObject({ total: 1, items: [expect.objectContaining({ id: id('learner'), accountState: 'expired' })] });
    for (const paging of [{}, { page: 1 }]) {
      const filtered = await endpoint('teacher', 'get', '/admin/teaching/learners').query({ ...paging, classId: id('one'), status: 'disabled' }).expect(200);
      expect((filtered.body.items ?? filtered.body).map((row: { id: string }) => row.id)).toEqual([id('learner')]);
    }
    const active = await endpoint('teacher', 'get', '/admin/teaching/learners').query({ page: 1, classId: id('one'), status: 'active' }).expect(200);
    expect(active.body).toMatchObject({ total: 0, items: [] });
    await endpoint('learner', 'get', classPath()).expect(401);
    await endpoint('teacher', 'get', classPath()).expect(200);
  });

  it('uses candidate selection, explicit self confirmation and final teacher protection', async () => {
    const candidates = await endpoint('teacher', 'get', `${classPath()}/teachers/candidates`).query({ search: id('outsider') }).expect(200);
    expect(candidates.body.items.map((item: { id: string }) => item.id)).toEqual([id('outsider')]);
    await endpoint('teacher', 'post', `${classPath()}/teachers`).send({ userId: id('foreign') }).expect(409);
    await endpoint('teacher', 'post', `${classPath()}/teachers`).send({ userId: id('outsider') }).expect(201);
    await endpoint('teacher', 'delete', `${classPath()}/teachers/${id('teacher')}`).expect(409);
    await endpoint('teacher', 'delete', `${classPath()}/teachers/${id('teacher')}?confirmSelf=1`).expect(200);
    await endpoint('teacher2', 'delete', `${classPath()}/teachers/${id('outsider')}`).expect(200);
    await endpoint('teacher2', 'delete', `${classPath()}/teachers/${id('teacher2')}?confirmSelf=1`).expect(409);
    await endpoint('teacher', 'get', classPath()).expect(404);
  });

  it('keeps credentials out of receipts and allows repeated no-store reads by the bound teachers', async () => {
    const created = await endpoint('teacher', 'post', `${classPath()}/learners/create`).send({
      operationId: randomUUID(), username: 'new-learner', displayName: '新学员', studentNo: 'student-metadata',
      password: 'M03-HTTP-Test-Password-123!', expectedVersion: 1,
    }).expect(201);
    expect(created.body).toMatchObject({ state: 'completed', credentialAvailable: true });
    const receipt = await endpoint('teacher', 'get', operationPath(created.body.id)).expect('cache-control', 'no-store').expect(200);
    expect(receipt.body).toMatchObject({ userId: created.body.userId, reconciliation: null });
    const list = await endpoint('teacher', 'get', '/admin/teaching/learner-operations?page=1').expect('cache-control', 'no-store').expect(200);
    expect(list.body).toMatchObject({ page: 1, total: 1, items: [expect.objectContaining({ id: created.body.id })] });
    await endpoint('outsider', 'get', operationPath(created.body.id)).expect(404);
    await endpoint('outsider', 'post', `${operationPath(created.body.id)}/credential`).send({}).expect(404);
    const credential = await endpoint('teacher', 'post', `${operationPath(created.body.id)}/credential`).send({})
      .expect('cache-control', 'no-store').expect('pragma', 'no-cache').expect(201);
    expect(credential.body.password).toBe('M03-HTTP-Test-Password-123!');
    for (const name of ['teacher', 'teacher2']) {
      const reread = await endpoint(name, 'post', `${operationPath(created.body.id)}/credential`).send({}).expect('cache-control', 'no-store').expect(201);
      expect(reread.body.password).toBe(credential.body.password);
    }
    expect(JSON.stringify([created.body, receipt.body, list.body])).not.toContain(credential.body.password);
  });

  it('refuses subject reconciliation by ordinary teachers and accepts the original administrator review', async () => {
    let subject = '';
    directory.createUser.mockImplementationOnce(async ({ username, displayName }) => {
      subject = `kc-${randomUUID()}`;
      identities.set(subject, { id: subject, username, displayName, enabled: true });
      throw new IdentityDirectoryTimeout();
    });
    const created = await endpoint('teacher', 'post', `${classPath()}/learners/create`).send({
      operationId: randomUUID(), username: 'uncertain', displayName: '结果待核验', expectedVersion: 1,
    }).expect(201);
    expect(created.body).toMatchObject({ state: 'identity_unconfirmed', allowedActions: { reconcile: false } });
    const input = { subject, expectedUpdatedAt: created.body.updatedAt };
    await endpoint('teacher', 'post', `${operationPath(created.body.id)}/reconcile`).send(input).expect(403);
    await endpoint('teacher2', 'post', `${operationPath(created.body.id)}/reconcile`).send(input).expect(403);
    await endpoint('teacher', 'post', `${operationPath(created.body.id)}/retry`).send({}).expect(409);
    const reviewed = await endpoint('admin', 'post', `${operationPath(created.body.id)}/reconcile`, id('space-a')).send(input).expect(201);
    expect(reviewed.body).toMatchObject({ state: 'completed', credentialAvailable: false });
    expect(directory.createUser).toHaveBeenCalledTimes(1);
  });

  it('preserves the stable learner and closes old enrollment across HTTP transfer and restore', async () => {
    const moved = await endpoint('teacher', 'post', `${classPath()}/learners/${id('learner')}/transfer`).send({
      targetClassId: id('two'), expectedVersion: 1, targetExpectedVersion: 1,
    }).expect(201);
    expect(moved.body).toMatchObject({ userId: id('learner'), targetClassId: id('two') });
    const old = await db.classEnrollment.findUniqueOrThrow({ where: { id: id('enrollment') } });
    expect(old.removedAt).not.toBeNull();
    await endpoint('teacher', 'delete', `${classPath('two')}/learners/${id('learner')}`).expect(200);
    const unassigned = await endpoint('teacher', 'get', '/admin/teaching/learners').query({ page: 1, status: 'unassigned', classId: id('two') }).expect(200);
    expect(unassigned.body).toMatchObject({ total: 1, items: [expect.objectContaining({ id: id('learner'), accountState: 'unassigned' })] });
    const target = await endpoint('teacher', 'get', classPath()).expect(200);
    await endpoint('teacher', 'post', `${classPath()}/learners/${id('learner')}/restore`).send({ expectedVersion: target.body.lifecycleVersion }).expect(201);
    const detail = await endpoint('teacher', 'get', `/admin/teaching/learners/${id('learner')}`).expect(200);
    expect(detail.body).toMatchObject({ id: id('learner'), currentClassId: id('one') });
    expect((await db.classEnrollment.findUniqueOrThrow({ where: { id: id('enrollment') } })).removedAt).toEqual(old.removedAt);
  });
});
});
