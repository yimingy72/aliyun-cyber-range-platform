import { ForbiddenException } from '@nestjs/common';
import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { CloudWorkspacesService } from '../src/admin/cloud-workspaces.service';
import { apiPermissionRule } from '../src/authorization/api-permissions';
import { hasPermission } from '../src/authorization/platform-access';

const actor = { id: 'u', username: 'user', role: 'user' as const, isPlatformManager: false, cloudWorkspaceId: 'A' };
const storedGrant = (key: string, scopeId = '', permissions: string[] = []) => ({
  id: `${key}-${scopeId}`, userId: 'u', scopeType: scopeId ? 'workspace' : 'platform', scopeId, status: 'active',
  role: { key, permissions: permissions.map(permission => ({ permission })) }, user: { status: 'active' },
});

describe('actual RBAC service and guard decisions', () => {
  const original = { ...process.env };
  afterEach(() => { process.env = { ...original }; });

  it.each(['off', 'shadow'])('%s never restores a demoted account from a database admin projection', async mode => {
    process.env.PLATFORM_RBAC_MODE = mode;
    const prisma = { userRoleAssignment: { findMany: jest.fn().mockResolvedValue([storedGrant('platform_admin')]) } };
    const access = new PlatformAccessService(prisma as never);
    expect((await access.allows(actor, 'iam.role.assign', { type: 'platform' })).ok).toBe(false);
    expect(await access.platformAdmin(actor)).toBe(false);
    expect(await access.summarize('u')).toEqual({ rbacMode: mode });
    if (mode === 'off') expect(prisma.userRoleAssignment.findMany).not.toHaveBeenCalled();
    else expect(prisma.userRoleAssignment.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: 'u' } }));
  });

  it('authorizes range operations in the target workspace through the shared API guard', async () => {
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.PLATFORM_AUTH_MODE = 'legacy';
    const prisma = { userRoleAssignment: { findMany: jest.fn().mockResolvedValue([
      storedGrant('range_author', 'A'), storedGrant('custom-observer', 'B', ['module.range.access', 'range.template.read']),
    ]) } };
    const access = new PlatformAccessService(prisma as never);
    const guard = new AdminAuthGuard({ verifyAccessToken: async () => ({ issuer: 'issuer', subject: 'subject', authorizedParty: 'web' }) } as never,
      { resolve: async () => actor } as never, { resolve: async (_: unknown, id: string) => ({ cloudWorkspaceId: id, isReadOnly: false }) } as never, access);
    const call = (path: string, method: string, workspace: string) => guard.canActivate({ switchToHttp: () => ({ getRequest: () => ({
      method, originalUrl: path, headers: { authorization: 'Bearer h.p.s', 'x-cloud-workspace-id': workspace },
    }) }) } as never);
    await expect(call('/admin/scenarios', 'GET', 'B')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(call('/admin/scenarios', 'GET', 'A')).resolves.toBe(true);
    await expect(call('/admin/instances/launch', 'POST', 'A')).resolves.toBe(true);
    await expect(call('/admin/instances/launch', 'POST', 'B')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(call('/admin/instances/id/access', 'GET', 'B')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(call('/admin/scenarios', 'GET', 'C')).rejects.toBeInstanceOf(ForbiddenException);
    prisma.userRoleAssignment.findMany.mockResolvedValue([storedGrant('custom-observer', 'B', ['module.range.access', 'range.template.read'])]);
    await expect(call('/admin/instances/launch', 'POST', 'A')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('uses only the persisted fixed workspace and never follows a foreign range grant or selected preference', async () => {
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    const memberships = jest.fn().mockResolvedValue([{ cloudWorkspaceId: 'A' }]);
    const prisma = { userRoleAssignment: { findMany: async () => [storedGrant('range_author', 'B')], count: async () => 0 },
      workspaceMembership: { findMany: memberships }, platformUser: { findUnique: async () => ({ status: 'active', cloudWorkspaceId: 'A', selectedCloudWorkspaceId: 'B' }) },
      cloudWorkspace: { findUnique: async ({ where }: any) => ({ id: where.id, provider: 'alibaba_cloud', archivedAt: null }) } };
    const spaces = new CloudWorkspacesService(prisma as never);
    await expect(spaces.resolve(actor, 'B')).rejects.toBeInstanceOf(ForbiddenException);
    expect((await spaces.resolve(actor)).cloudWorkspaceId).toBe('A');
    expect(memberships).not.toHaveBeenCalled();
  });

  it('rejects an ex-teacher whose class binding survives role revocation', async () => {
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.OIDC_ISSUER = 'http://fixture.invalid';
    const prisma = { userRoleAssignment: { findMany: async () => [storedGrant('learner')] }, teachingClass: { findUnique: jest.fn(), update: jest.fn() },
      cloudWorkspace: { findUnique: async () => ({ id: 'A', archivedAt: null, isReadOnly: false, accountUid: 'fixture' }) },
      platformUser: { findUnique: async () => ({ status: 'active', cloudWorkspaceId: 'A', lifecycleType: 'staff', accessBlockReasons: [], classEnrollments: [], oidcIssuer: 'http://fixture.invalid', oidcSubject: 'subject' }) }, identityProvisioning: { findFirst: async () => null }, workspaceMembership: { findUnique: async () => null }, $executeRaw: jest.fn(), $transaction: async (work: (tx: unknown) => unknown) => work(prisma) };
    const classes = new TeachingClassService(prisma as never, new PlatformAccessService(prisma as never));
    await expect(classes.list(actor, 'A')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(classes.learners(actor, 'A')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(classes.rename(actor, 'class', 'changed', 'A')).rejects.toThrow('班级不存在');
    expect(prisma.teachingClass.update).not.toHaveBeenCalled();
  });

  it('requires publication permission even when visibility is changed through PATCH', () => {
    expect(apiPermissionRule('PATCH', '/admin/platform-images/image', { visibility: 'platform' })?.all).toContain('range.image.publish');
    expect(apiPermissionRule('POST', '/admin/instances/id/actions/open-vnc')?.all).toContain('range.credentials.read');
    expect(apiPermissionRule('POST', '/admin/future-sensitive-api')).toBeNull();
  });

  it('preserves scoped permissions in the session and ignores revoked/pending grants', async () => {
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    const prisma = { userRoleAssignment: { findMany: async () => [storedGrant('range_author', 'A'),
      storedGrant('custom-observer', 'B', ['module.range.access', 'range.image.read']),
      { ...storedGrant('platform_admin'), status: 'pending' }] },
      platformUser: { findUnique: async () => ({ status: 'active', cloudWorkspaceId: 'A' }) },
      workspaceMembership: { findUnique: async () => ({ cloudWorkspaceId: 'A' }) }, teachingClass: { findMany: async () => [] } };
    const access = new PlatformAccessService(prisma as never);
    const session = await access.summarize('u');
    if (session.rbacMode !== 'enforce') throw new Error('fixture mode');
    expect(session.permissions).toEqual([]);
    expect(session.permissionGrants).toHaveLength(1);
    const grants = await access.grants('u');
    expect(hasPermission(grants, 'u', 'range.instance.create', { type: 'workspace', id: 'A' })).toBe(true);
    expect(hasPermission(grants, 'u', 'range.instance.create', { type: 'workspace', id: 'B' })).toBe(false);
  });
  it('keeps shadow diagnostic failures out of authorization decisions', async () => {
    process.env.PLATFORM_RBAC_MODE = 'shadow';
    process.env.PLATFORM_AUTH_MODE = 'legacy';
    const access = new PlatformAccessService({ userRoleAssignment: { findMany: async () => { throw new Error('database unavailable'); } } } as never);
    const admin = { ...actor, role: 'admin' as const, isPlatformManager: true };
    expect((await access.allows(admin, 'platform.settings.manage', { type: 'platform' })).ok).toBe(true);
    expect((await access.allows(actor, 'iam.role.assign', { type: 'platform' })).ok).toBe(false);
    expect(await access.platformAdmin(admin)).toBe(true);
    const guard = new AdminAuthGuard({ verifyAccessToken: async () => ({ issuer: 'issuer', subject: 'user', authorizedParty: 'web' }) } as never,
      { resolve: async () => actor } as never, undefined, access);
    const call = (path: string, method = 'GET') => guard.canActivate({ switchToHttp: () => ({ getRequest: () => ({ method,
      originalUrl: path, headers: { authorization: 'Bearer a.b.c' } }) }) } as never);
    await expect(call('/admin/scenarios')).resolves.toBe(true);
    await expect(call('/admin/system-config')).rejects.toThrow('Admin access required');
    await expect(call('/admin/authorization/assignments', 'POST')).rejects.toThrow('平台授权尚未启用');
  });

});
