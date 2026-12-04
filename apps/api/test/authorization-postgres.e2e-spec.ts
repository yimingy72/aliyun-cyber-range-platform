import { Test } from '@nestjs/testing';
import http from 'supertest';
import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { OidcJwtVerifier } from '../src/admin/oidc-jwt-verifier';
import { OidcPrincipalResolver } from '../src/admin/oidc-principal-resolver';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../src/database/prisma.service';
import { PrismaAdminRepository } from '../src/database/prisma-admin.repository';
import type { KeycloakIdentityService } from '../src/auth/keycloak-identity.service';
import { runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { AuthorizationController } from '../src/authorization/authorization.controller';
import { TeachingClassService } from '../src/teaching/teaching-class.service';

const url = process.env.RBAC_TEST_DATABASE_URL;
const isolated = url ? describe : describe.skip;

isolated('RBAC PostgreSQL concurrency and scoped assignments', () => {
  let prisma: PrismaService;
  let access: PlatformAccessService;
  let authorization: AuthorizationController;
  let classes: TeachingClassService;
  let prefix: string;
  const previous = process.env.PLATFORM_RBAC_MODE;
  const previousIssuer = process.env.OIDC_ISSUER;
  const user = (id: string, admin = false) => ({ id, username: id, role: admin ? 'admin' as const : 'user' as const, isPlatformManager: admin });
  const request = (id: string) => ({ headers: {}, adminUser: user(id, true), authContext: { source: 'web', oauthClientId: 'test' } }) as never;

  beforeAll(async () => {
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.OIDC_ISSUER = 'http://isolated-rbac.invalid/realms/test';
    prisma = new PrismaService({ datasources: { db: { url: url! } } });
    access = new PlatformAccessService(prisma);
    authorization = new AuthorizationController(access, prisma);
    classes = new TeachingClassService(prisma, access);
    await access.ensurePresetRoles();
  });
  beforeEach(async () => {
    prefix = `rbac-${randomUUID().slice(0, 24)}`;
    await runInSystemCloudWorkspaceScope(async () => {
      await prisma.cloudWorkspace.create({ data: { id: `${prefix}-teaching-space`, provider: 'alibaba_cloud', accountUid: `${prefix}-teaching-account`, displayName: 'Synthetic teaching space' } });
      await prisma.platformUser.createMany({ data: ['admin-a', 'admin-b', 'teacher-a', 'teacher-b', 'observer'].map(name => ({
        id: `${prefix}-${name}`, username: name, cloudWorkspaceId: name.startsWith('teacher') ? `${prefix}-teaching-space` : null, loginUsername: `${prefix}-${name}`, passwordHash: '', role: 'user', status: 'active',
        oidcIssuer: process.env.OIDC_ISSUER, oidcSubject: `subject-${prefix}-${name}`,
      })) });
      await prisma.userRoleAssignment.createMany({ data: ['admin-a', 'admin-b', 'teacher-a', 'teacher-b'].map(name => ({
        id: `${prefix}-grant-${name}`, userId: `${prefix}-${name}`, roleId: name.startsWith('admin') ? 'role-platform-admin' : 'role-teacher',
        scopeType: 'platform', scopeId: '', status: 'active', grantedByUserId: `${prefix}-admin-a`,
      })) });
      await prisma.workspaceMembership.createMany({ data: ['teacher-a', 'teacher-b'].map(name => ({ id: `${prefix}-member-${name}`,
        userId: `${prefix}-${name}`, cloudWorkspaceId: `${prefix}-teaching-space`, source: 'fixture' })) });
    });
  });
  afterEach(async () => runInSystemCloudWorkspaceScope(async () => {
    await prisma.platformAuditEvent.deleteMany({ where: { actorUserId: { startsWith: prefix } } });
    await prisma.identityAccountOperation.deleteMany({ where: { actorUserId: { startsWith: prefix } } });
    await prisma.classTeacher.deleteMany({ where: { userId: { startsWith: prefix } } });
    await prisma.teachingClass.deleteMany({ where: { createdByUserId: { startsWith: prefix } } });
    await prisma.userRoleAssignment.deleteMany({ where: { userId: { startsWith: prefix } } });
    await prisma.workspaceMembership.deleteMany({ where: { userId: { startsWith: prefix } } });
    await prisma.platformRole.deleteMany({ where: { name: { startsWith: prefix }, preset: false } });
    await prisma.platformUser.deleteMany({ where: { id: { startsWith: prefix } } });
    await prisma.cloudWorkspace.deleteMany({ where: { id: { startsWith: prefix } } });
  }));
  afterAll(async () => {
    await prisma?.$disconnect();
    if (previous === undefined) delete process.env.PLATFORM_RBAC_MODE; else process.env.PLATFORM_RBAC_MODE = previous;
    if (previousIssuer === undefined) delete process.env.OIDC_ISSUER; else process.env.OIDC_ISSUER = previousIssuer;
  });

  it('serializes simultaneous last-administrator revocations in actual transactions', async () => {
    const outcomes = await Promise.allSettled(['admin-a', 'admin-b'].map(name => authorization.revoke(request(`${prefix}-${name}`), `${prefix}-grant-${name}`)));
    expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await prisma.userRoleAssignment.count({ where: { userId: { startsWith: prefix }, roleId: 'role-platform-admin', status: 'active' } })).toBe(1);
  });

  it('deletes an unused custom role only at the confirmed revision and records the change', async () => {
    const admin = request(`${prefix}-admin-a`);
    const role = await authorization.createRole(admin, { name: prefix, permissions: ['teaching.class.read'] });
    await expect(authorization.deleteRole(admin, role.id, '0')).rejects.toMatchObject({ status: 400 });
    await expect(authorization.deleteRole(admin, role.id, '2')).rejects.toMatchObject({ status: 409 });
    await expect(authorization.deleteRole(admin, 'role-platform-admin', '1')).rejects.toThrow('预置角色不能删除');
    await expect(authorization.deleteRole(admin, role.id, '1')).resolves.toEqual({ id: role.id, deleted: true });
    expect(await prisma.platformRole.findUnique({ where: { id: role.id } })).toBeNull();
    expect(await prisma.platformAuditEvent.count({ where: { action: 'platform_role_delete', targetId: role.id } })).toBe(1);
  });

  it('requires confirmation for live grants and archives revoked history without requiring force', async () => {
    const admin = request(`${prefix}-admin-a`);
    const role = await authorization.createRole(admin, { name: prefix, permissions: ['teaching.class.read'] });
    const userId = `${prefix}-observer`;
    const grant = await authorization.assign(admin, { userId, roleKey: role.key, scopeType: 'platform', scopeId: '' });
    await expect(authorization.deleteRole(admin, role.id, '2')).rejects.toThrow('请先查看删除影响');
    await authorization.revoke(admin, grant.id);
    const revoked = await prisma.userRoleAssignment.findUniqueOrThrow({ where: { id: grant.id } });
    await prisma.identityAccountOperation.create({ data: { id: `${prefix}-pending`, actorUserId: `${prefix}-admin-a`, targetUserId: userId,
      type: 'learner_password', requestHash: 'fixture', requestData: {}, issuer: process.env.OIDC_ISSUER! } });
    await expect(authorization.deletionImpact(admin, role.id)).resolves.toMatchObject({ items: [], total: 0, blockedReason: null });
    await expect(authorization.deleteRole(admin, role.id, '3')).resolves.toEqual({ id: role.id, deleted: true });
    expect(await prisma.platformUser.count({ where: { id: userId } })).toBe(1);
    expect(await prisma.userRoleAssignment.count({ where: { id: grant.id } })).toBe(0);
    const archive = await prisma.platformAuditEvent.findFirstOrThrow({ where: { action: 'platform_role_assignment_archive', targetId: grant.id } });
    expect(archive.changes).toMatchObject({ status: 'revoked', userId, roleId: role.id, createdAt: grant.createdAt.toISOString(),
      before: { status: 'revoked', revokedAt: revoked.revokedAt!.toISOString() },
      after: { status: 'revoked', revokedAt: revoked.revokedAt!.toISOString() } });
  });

  it('allows explicitly global authorizations for visible accounts without a selected workspace', async () => {
    const admin = request(`${prefix}-admin-a`);
    const observer = `${prefix}-observer`;
    const globalAdmin = `${prefix}-admin-b`;
    await prisma.platformUser.update({ where: { id: globalAdmin }, data: { cloudWorkspaceId: `${prefix}-teaching-space` } });
    const role = await authorization.createRole(admin, { name: prefix, permissions: ['teaching.class.read'] });
    for (const userId of [observer, globalAdmin]) {
      await authorization.assign(admin, { userId, roleKey: role.key, scopeType: 'platform', scopeId: '' });
    }
    const preview = await authorization.deletionImpact(admin, role.id);
    expect(preview).toMatchObject({ total: 2, items: [{ id: globalAdmin, scopeLabels: ['平台'] }, { id: observer, scopeLabels: ['平台'] }], blockedReason: null });
    await expect(authorization.deleteRole(admin, role.id, '3', 'true', preview.impactToken)).resolves.toMatchObject({ deleted: true });
    expect(await prisma.userRoleAssignment.findUnique({ where: { id: `${prefix}-grant-admin-b` } })).toMatchObject({ status: 'active' });
  });

  it('confirms a deduplicated paginated roster and removes only the specified grants across scopes', async () => {
    const actor = `${prefix}-admin-a`;
    const admin = request(actor);
    const workspace = `${prefix}-teaching-space`;
    const classId = `${prefix}-class`;
    const [teacherA, teacherB] = ['teacher-a', 'teacher-b'].map(name => `${prefix}-${name}`);
    await prisma.platformUser.update({ where: { id: actor }, data: { selectedCloudWorkspaceId: workspace } });
    await runInSystemCloudWorkspaceScope(() => prisma.teachingClass.create({ data: {
      id: classId, name: '权限保留班', cloudWorkspaceId: workspace, createdByUserId: teacherA,
      teachers: { create: [teacherA, teacherB].map(userId => ({ userId })) },
    } }));
    const payload = { operationId: randomUUID(), name: prefix, permissions: ['teaching.class.manage', 'teaching.class.read'] };
    const role = await authorization.createRole(admin, payload);
    const grants = [
      await authorization.assign(admin, { userId: teacherA, roleKey: role.key, scopeType: 'workspace', scopeId: workspace }),
      await authorization.assign(admin, { userId: teacherA, roleKey: role.key, scopeType: 'class', scopeId: classId }),
      await authorization.assign(admin, { userId: teacherB, roleKey: role.key, scopeType: 'platform', scopeId: '' }),
    ];
    await prisma.platformUser.update({ where: { id: teacherB }, data: { status: 'disabled' } });
    const before = await prisma.platformUser.findMany({ where: { id: { in: [teacherA, teacherB] } }, orderBy: { id: 'asc' } });
    const alternate = await authorization.createRole(admin, { name: `${prefix}-alternate`, permissions: ['range.template.read'] });
    await authorization.assign(admin, { userId: teacherA, roleKey: alternate.key, scopeType: 'workspace', scopeId: workspace });
    const first = await authorization.deletionImpact(admin, role.id, { page: '1', pageSize: '1' });
    const second = await authorization.deletionImpact(admin, role.id, { page: '2', pageSize: '1' });
    expect(first).toMatchObject({ items: [{ id: teacherA }], total: 2, page: 1, pageSize: 1, revision: 4, blockedReason: null });
    expect(second).toMatchObject({ items: [{ id: teacherB }], total: 2, page: 2, pageSize: 1, impactToken: first.impactToken });
    expect(first.items[0]?.scopeLabels).toEqual(expect.arrayContaining(['工作空间 · Synthetic teaching space', '班级 · 权限保留班']));
    expect(second.items[0]?.scopeLabels).toEqual(['平台']);
    await expect(authorization.deleteRole(admin, role.id, '4', 'true')).rejects.toThrow('请先查看删除影响');
    await expect(authorization.deleteRole(admin, role.id, '4', 'true', first.impactToken)).resolves.toEqual({ id: role.id, deleted: true });
    expect(await prisma.platformUser.findMany({ where: { id: { in: [teacherA, teacherB] } }, orderBy: { id: 'asc' } })).toEqual(before);
    expect(await prisma.classTeacher.count({ where: { classId } })).toBe(2);
    expect(await prisma.workspaceMembership.count({ where: { userId: { in: [teacherA, teacherB] }, cloudWorkspaceId: workspace } })).toBe(2);
    expect((await access.grants(teacherA)).map(grant => grant.roleKey).sort()).toEqual([alternate.key, 'teacher'].sort());
    const confirmActive = jest.fn();
    const resolver = new OidcPrincipalResolver(new PrismaAdminRepository(prisma), { confirmActive } as unknown as KeycloakIdentityService, prisma);
    await expect(resolver.resolve({ issuer: process.env.OIDC_ISSUER!, subject: `subject-${teacherA}` })).resolves.toMatchObject({ id: teacherA, status: 'active' });
    expect(confirmActive).toHaveBeenCalledWith(`subject-${teacherA}`, undefined);
    expect(await prisma.userRoleAssignment.count({ where: { roleId: role.id } })).toBe(0);
    await expect(authorization.createRole(admin, payload)).rejects.toMatchObject({ status: 409 });
    for (const grant of grants) {
      const audit = await prisma.platformAuditEvent.findFirstOrThrow({ where: { action: 'platform_role_revoke', targetId: grant.id } });
      expect(audit.changes).toMatchObject({ roleId: role.id, roleKey: role.key, userId: grant.userId, scopeType: grant.scopeType, scopeId: grant.scopeId,
        grantedByUserId: grant.grantedByUserId, createdAt: grant.createdAt.toISOString(), before: { status: 'active', revokedAt: null },
        after: { status: 'revoked', revokedAt: expect.any(String) } });
    }
  });

  it('blocks deletion across the current workspace without returning outside accounts, including globally visible administrators', async () => {
    const actor = `${prefix}-admin-a`;
    const admin = request(actor);
    const current = `${prefix}-teaching-space`;
    const other = `${prefix}-other-space`;
    const otherClass = `${prefix}-other-class`;
    const globalAdmin = `${prefix}-admin-b`;
    const teacherInA = `${prefix}-teacher-a`;
    const teacherInB = `${prefix}-other-teacher`;
    await runInSystemCloudWorkspaceScope(async () => {
      await prisma.cloudWorkspace.create({ data: { id: other, provider: 'alibaba_cloud', accountUid: `${prefix}-other-account`, displayName: 'Other' } });
      await prisma.platformUser.update({ where: { id: globalAdmin }, data: { cloudWorkspaceId: other } });
      await prisma.platformUser.create({ data: { id: teacherInB, username: teacherInB, loginUsername: teacherInB, passwordHash: '',
        cloudWorkspaceId: other, oidcIssuer: process.env.OIDC_ISSUER, oidcSubject: `subject-${teacherInB}` } });
      await prisma.teachingClass.create({ data: { id: otherClass, cloudWorkspaceId: other, createdByUserId: teacherInB, name: '另一空间班级' } });
    });
    const role = await authorization.createRole(admin, { name: prefix, permissions: ['teaching.class.read'] });
    await authorization.assign(admin, { userId: teacherInA, roleKey: role.key, scopeType: 'workspace', scopeId: current });
    await authorization.assign(admin, { userId: globalAdmin, roleKey: role.key, scopeType: 'workspace', scopeId: other });
    await authorization.assign(admin, { userId: globalAdmin, roleKey: role.key, scopeType: 'class', scopeId: otherClass });
    await authorization.assign(admin, { userId: teacherInB, roleKey: role.key, scopeType: 'platform', scopeId: '' });
    const unselected = await authorization.deletionImpact(admin, role.id);
    expect(unselected).toMatchObject({ total: 0, items: [], blockedReason: expect.stringContaining('基础配置选择') });
    await expect(authorization.deleteRole(admin, role.id, '5', 'true', unselected.impactToken)).rejects.toThrow('基础配置选择');
    await prisma.platformUser.update({ where: { id: actor }, data: { selectedCloudWorkspaceId: current } });
    const scoped = await authorization.deletionImpact(admin, role.id);
    expect(scoped).toMatchObject({ total: 1, items: [{ id: teacherInA }], blockedReason: expect.stringContaining('当前管理范围') });
    expect(JSON.stringify(scoped)).not.toContain(globalAdmin);
    expect(JSON.stringify(scoped)).not.toContain(teacherInB);
    await expect(authorization.deleteRole(admin, role.id, '5', 'true', unselected.impactToken)).rejects.toThrow('已变化');
    await expect(authorization.deleteRole(admin, role.id, '5', 'true', scoped.impactToken)).rejects.toThrow('当前管理范围');
    expect(await prisma.userRoleAssignment.count({ where: { roleId: role.id, status: 'active' } })).toBe(4);
    expect(await prisma.platformAuditEvent.count({ where: { action: 'platform_role_delete', targetId: role.id } })).toBe(0);
  });

  it('rechecks last-teacher and unresolved learner identity protections before deleting', async () => {
    const actor = `${prefix}-admin-a`;
    const admin = request(actor);
    const workspace = `${prefix}-teaching-space`;
    const classId = `${prefix}-class`;
    const userId = `${prefix}-teacher-a`;
    const second = `${prefix}-teacher-b`;
    await prisma.platformUser.update({ where: { id: actor }, data: { selectedCloudWorkspaceId: workspace } });
    const role = await authorization.createRole(admin, { name: prefix, permissions: ['teaching.class.manage'] });
    const grant = await authorization.assign(admin, { userId, roleKey: role.key, scopeType: 'workspace', scopeId: workspace });
    await runInSystemCloudWorkspaceScope(async () => {
      await prisma.userRoleAssignment.update({ where: { id: `${prefix}-grant-teacher-a` }, data: { status: 'revoked' } });
      await prisma.teachingClass.create({ data: { id: classId, name: '待交接班', cloudWorkspaceId: workspace, createdByUserId: userId,
        teachers: { create: { userId } } } });
    });
    const blocked = await authorization.deletionImpact(admin, role.id);
    expect(blocked.blockedReason).toContain('至少需要保留一位');
    await expect(authorization.deleteRole(admin, role.id, '2', 'true', blocked.impactToken)).rejects.toThrow('至少需要保留一位');
    await runInSystemCloudWorkspaceScope(() => prisma.classTeacher.create({ data: { classId, userId: second } }));
    const confirmed = await authorization.deletionImpact(admin, role.id);
    expect(confirmed.blockedReason).toBeNull();
    const operationId = `${prefix}-pending`;
    await prisma.identityAccountOperation.create({ data: { id: operationId, actorUserId: `${prefix}-admin-a`, targetUserId: userId,
      type: 'learner_password', requestHash: 'fixture', requestData: {}, issuer: process.env.OIDC_ISSUER! } });
    await expect(authorization.deleteRole(admin, role.id, '2', 'true', confirmed.impactToken)).rejects.toThrow('已变化');
    const pending = await authorization.deletionImpact(admin, role.id);
    expect(pending.blockedReason).toContain('未完成的身份操作');
    await expect(authorization.deleteRole(admin, role.id, '2', 'true', pending.impactToken)).rejects.toThrow('未完成的身份操作');
    expect(await prisma.userRoleAssignment.findUnique({ where: { id: grant.id } })).toMatchObject({ status: 'active' });
    await prisma.identityAccountOperation.update({ where: { id: operationId }, data: { state: 'completed' } });
    await expect(authorization.deleteRole(admin, role.id, '2', 'true', confirmed.impactToken)).resolves.toMatchObject({ deleted: true });
  });

  it('allows deleting read-only access alongside an unrelated unstaffed class and staff password operation', async () => {
    const actor = `${prefix}-admin-a`;
    const admin = request(actor);
    const userId = `${prefix}-teacher-a`;
    const workspace = `${prefix}-teaching-space`;
    await prisma.platformUser.update({ where: { id: actor }, data: { selectedCloudWorkspaceId: workspace } });
    const role = await authorization.createRole(admin, { name: prefix, permissions: ['teaching.class.read'] });
    await authorization.assign(admin, { userId, roleKey: role.key, scopeType: 'workspace', scopeId: workspace });
    await runInSystemCloudWorkspaceScope(async () => {
      await prisma.userRoleAssignment.update({ where: { id: `${prefix}-grant-teacher-a` }, data: { status: 'revoked' } });
      await prisma.teachingClass.create({ data: { id: `${prefix}-class`, name: '原无有效教师的班级', cloudWorkspaceId: workspace,
        createdByUserId: userId, teachers: { create: { userId } } } });
      await prisma.identityAccountOperation.create({ data: { id: `${prefix}-staff-password`, actorUserId: `${prefix}-admin-a`, targetUserId: userId,
        type: 'password', requestHash: 'fixture', requestData: {}, issuer: process.env.OIDC_ISSUER! } });
    });
    const preview = await authorization.deletionImpact(admin, role.id);
    expect(preview.blockedReason).toBeNull();
    await expect(authorization.deleteRole(admin, role.id, '2', 'true', preview.impactToken)).resolves.toMatchObject({ deleted: true });
    expect(await prisma.classTeacher.count({ where: { userId } })).toBe(1);
  });

  it('serializes a new assignment against forced deletion of the confirmed roster', async () => {
    const actor = `${prefix}-admin-a`;
    const admin = request(actor);
    await prisma.platformUser.update({ where: { id: actor }, data: { selectedCloudWorkspaceId: `${prefix}-teaching-space` } });
    const role = await authorization.createRole(admin, { name: prefix, permissions: ['teaching.class.read'] });
    await authorization.assign(admin, { userId: `${prefix}-teacher-a`, roleKey: role.key, scopeType: 'platform', scopeId: '' });
    const snapshot = await authorization.deletionImpact(admin, role.id);
    const results = await Promise.allSettled([
      authorization.deleteRole(admin, role.id, '2', 'true', snapshot.impactToken),
      authorization.assign(admin, { userId: `${prefix}-observer`, roleKey: role.key, scopeType: 'platform', scopeId: '', expectedRevision: 2 }),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await prisma.userRoleAssignment.count({ where: { roleId: role.id } })).toBe(results[1].status === 'fulfilled' ? 2 : 0);
  });

  it('keeps one class teacher when both teachers concurrently unbind themselves', async () => {
    const id = `${prefix}-class`;
    await runInSystemCloudWorkspaceScope(() => prisma.teachingClass.create({ data: { id, name: 'Class', cloudWorkspaceId: `${prefix}-teaching-space`, createdByUserId: `${prefix}-teacher-a`,
      teachers: { create: ['teacher-a', 'teacher-b'].map(name => ({ userId: `${prefix}-${name}` })) } } }));
    const outcomes = await Promise.allSettled(['teacher-a', 'teacher-b'].map(name => classes.unbindTeacher(user(`${prefix}-${name}`), id, `${prefix}-${name}`, true, `${prefix}-teaching-space`)));
    expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await prisma.classTeacher.count({ where: { classId: id } })).toBe(1);
  });

  it('assigns a real custom role and revokes access without relying on stale workspace membership', async () => {
    const workspace = `${prefix}-space`;
    await prisma.cloudWorkspace.create({ data: { id: workspace, provider: 'alibaba_cloud', accountUid: `${prefix}-account`, displayName: 'Synthetic space', isReadOnly: false } });
    const role = await authorization.createRole(request(`${prefix}-admin-a`), {
      name: prefix, permissions: ['module.range.access', 'range.template.read'],
    });
    const actor = user(`${prefix}-observer`);
    await authorization.bindAccountWorkspace(request(`${prefix}-admin-a`), actor.id, { cloudWorkspaceId: workspace });
    const assignment = await authorization.assign(request(`${prefix}-admin-a`), { userId: actor.id, roleKey: `custom-${role.id}`, scopeType: 'workspace', scopeId: workspace });
    expect((await access.allows(actor, 'range.template.read', { type: 'workspace', id: workspace })).ok).toBe(true);
    expect((await access.allows(actor, 'range.instance.create', { type: 'workspace', id: workspace })).ok).toBe(false);
    expect((await access.allows(actor, 'range.template.read', { type: 'workspace', id: 'other' })).ok).toBe(false);
    await authorization.revoke(request(`${prefix}-admin-a`), assignment.id);
    expect((await access.allows(actor, 'range.template.read', { type: 'workspace', id: workspace })).ok).toBe(false);
    expect(await prisma.workspaceMembership.count({ where: { userId: actor.id } })).toBe(1);
    expect(await prisma.platformAuditEvent.count({ where: { actorUserId: `${prefix}-admin-a` } })).toBe(4);
  });

  it('rechecks the actor inside the transaction and rejects stale admin claims', async () => {
    const formerAdmin = `${prefix}-admin-b`;
    await prisma.userRoleAssignment.update({ where: { id: `${prefix}-grant-admin-b` }, data: { status: 'revoked' } });
    await expect(authorization.assign(request(formerAdmin), { userId: `${prefix}-observer`, roleKey: 'platform_admin', scopeType: 'platform', scopeId: '' })).rejects.toThrow('无权授予角色');
    expect(await prisma.userRoleAssignment.count({ where: { userId: `${prefix}-observer` } })).toBe(0);
  });
  it('rejects role edits that would expand an existing platform grant into all cloud workspaces', async () => {
    const admin = request(`${prefix}-admin-a`);
    const role = await authorization.createRole(admin, { name: prefix, permissions: ['teaching.class.read'] });
    await authorization.assign(admin, { userId: `${prefix}-observer`, roleKey: `custom-${role.id}`, scopeType: 'platform', scopeId: '' });
    await expect(authorization.updateRole(admin, role.id, { name: prefix, permissions: ['module.range.access', 'range.instance.create'] }))
      .rejects.toThrow('新权限不适用于现有授权范围');
    expect((await prisma.platformRolePermission.findMany({ where: { roleId: role.id } })).map(row => row.permission)).toEqual(['teaching.class.read']);
    expect(await prisma.platformAuditEvent.count({ where: { actorUserId: `${prefix}-admin-a`, action: 'platform_role_update' } })).toBe(0);
  });

  it('rechecks deletion permission after the entry check but before the locked write', async () => {
    const formerAdmin = `${prefix}-admin-b`;
    const role = await authorization.createRole(request(formerAdmin), { name: prefix, permissions: ['teaching.class.read'] });
    const grant = await authorization.assign(request(formerAdmin), { userId: `${prefix}-observer`, roleKey: role.key, scopeType: 'platform', scopeId: '' });
    const preview = await authorization.deletionImpact(request(formerAdmin), role.id);
    const originalAllows = access.allows.bind(access);
    let entered!: () => void;
    let resume!: () => void;
    const checked = new Promise<void>(resolve => { entered = resolve; });
    const paused = new Promise<void>(resolve => { resume = resolve; });
    let first = true;
    const spy = jest.spyOn(access, 'allows').mockImplementation(async (...args) => {
      const result = await originalAllows(...args);
      if (args[0].id === formerAdmin && first) { first = false; entered(); await paused; }
      return result;
    });
    const pending = authorization.deleteRole(request(formerAdmin), role.id, '2', 'true', preview.impactToken);
    const rejected = expect(pending).rejects.toThrow('无权授予角色');
    await checked;
    try { await authorization.revoke(request(`${prefix}-admin-a`), `${prefix}-grant-admin-b`); }
    finally { resume(); }
    await rejected;
    spy.mockRestore();
    expect(await prisma.userRoleAssignment.findUnique({ where: { id: grant.id } })).toMatchObject({ status: 'active' });
    await expect(authorization.deletionImpact(request(formerAdmin), role.id)).rejects.toMatchObject({ status: 403 });
  });

  it('rejects a forged workspace over HTTP and confirms deletion after an actual workspace selection', async () => {
    const admin = `${prefix}-admin-a`;
    const testing = await Test.createTestingModule({
      controllers: [AuthorizationController],
      providers: [PlatformAccessService, AdminAuthGuard,
        { provide: PrismaService, useValue: prisma },
        { provide: OidcJwtVerifier, useValue: { verifyAccessToken: async () => ({ issuer: 'test', subject: admin, authorizedParty: 'cyber-range' }) } },
        { provide: OidcPrincipalResolver, useValue: { resolve: async () => user(admin, true) } },
      ],
    }).compile();
    const app = testing.createNestApplication();
    await app.init();
    try {
      const result = await http(app.getHttpServer()).post('/admin/authorization/roles').set('authorization', 'Bearer fixture.payload.signature')
        .send({ name: prefix, permissions: ['range.template.read', 'module.range.access'] }).expect(201);
      expect(await prisma.platformAuditEvent.count({ where: { action: 'platform_role_create', targetId: result.body.id, actorUserId: admin } })).toBe(1);
      expect(await prisma.platformRole.count({ where: { id: result.body.id } })).toBe(1);
      const roleUrl = `/admin/authorization/roles/${result.body.id}`;
      const workspace = `${prefix}-teaching-space`;
      await authorization.assign(request(admin), { userId: `${prefix}-teacher-a`, roleKey: result.body.key, scopeType: 'workspace', scopeId: workspace });
      const unselected = await http(app.getHttpServer()).get(`${roleUrl}/deletion-impact`).set('authorization', 'Bearer fixture.payload.signature').expect(200);
      expect(unselected.body).toMatchObject({ total: 0, items: [], blockedReason: expect.stringContaining('基础配置选择') });
      const forgedImpact = await http(app.getHttpServer()).get(`${roleUrl}/deletion-impact`).set('authorization', 'Bearer fixture.payload.signature')
        .set('x-cloud-workspace-id', workspace).expect(409);
      expect(forgedImpact.body.message).toContain('基础配置选择');
      const forgedDelete = await http(app.getHttpServer()).delete(roleUrl).set('authorization', 'Bearer fixture.payload.signature')
        .set('x-cloud-workspace-id', workspace).query({ expectedRevision: 2, force: true, impactToken: unselected.body.impactToken }).expect(409);
      expect(forgedDelete.body.message).toContain('基础配置选择');
      expect(await prisma.userRoleAssignment.count({ where: { roleId: result.body.id } })).toBe(1);
      await prisma.platformUser.update({ where: { id: admin }, data: { selectedCloudWorkspaceId: workspace } });
      const impact = await http(app.getHttpServer()).get(`${roleUrl}/deletion-impact`).set('authorization', 'Bearer fixture.payload.signature')
        .set('x-cloud-workspace-id', workspace).query({ page: 1, pageSize: 1 }).expect(200);
      expect(impact.body).toMatchObject({ total: 1, revision: 2, items: [{ id: `${prefix}-teacher-a` }] });
      await http(app.getHttpServer()).delete(roleUrl).set('authorization', 'Bearer fixture.payload.signature').query({ expectedRevision: 2 }).expect(409);
      await http(app.getHttpServer()).delete(roleUrl).set('authorization', 'Bearer fixture.payload.signature')
        .query({ expectedRevision: 2, force: true, impactToken: impact.body.impactToken }).expect(200);
      expect(await prisma.platformRole.count({ where: { id: result.body.id } })).toBe(0);
    } finally { await app.close(); }
  });

});
