import { PlatformAccessService } from '../src/authorization/platform-access.service';

function assignment(id: string, key: string, name: string, scopeType = 'platform', scopeId = '', permissions: string[] = []) {
  return {
    id: `${id}-${scopeType}-${scopeId}`, userId: 'u', scopeType, scopeId, status: 'active',
    role: { id, key, name, permissions: permissions.map(permission => ({ permission })) },
    user: { status: 'active' },
  };
}

describe('session role display', () => {
  const originalMode = process.env.PLATFORM_RBAC_MODE;
  beforeEach(() => { process.env.PLATFORM_RBAC_MODE = 'enforce'; });
  afterEach(() => {
    if (originalMode === undefined) delete process.env.PLATFORM_RBAC_MODE;
    else process.env.PLATFORM_RBAC_MODE = originalMode;
  });

  it('shows real preset and custom names, deduplicates stable role IDs, and preserves scoped permissions', async () => {
    const prisma = {
      userRoleAssignment: { findMany: async () => [
        assignment('teacher', 'teacher', '老师'),
        assignment('teacher', 'teacher', '老师', 'class', 'class-a'),
        assignment('author', 'range_author', '靶场制作者', 'workspace', 'A'),
        assignment('custom-a', 'custom-a', '值班老师', 'class', 'class-a', ['teaching.class.read']),
        assignment('custom-b', 'custom-b', '值班老师', 'workspace', 'A', ['range.instance.read']),
      ] },
      platformUser: { findUnique: async () => ({ status: 'active', cloudWorkspaceId: 'A' }) },
      workspaceMembership: { findUnique: async () => ({ cloudWorkspaceId: 'A' }) },
      teachingClass: { findMany: async () => [{ id: 'class-a' }] },
    };
    const access = new PlatformAccessService(prisma as never);
    const session = await access.summarize('u');
    if (session.rbacMode !== 'enforce') throw new Error('Expected enforced role summary');
    expect(session.roles).toEqual([
      { id: 'author', name: '靶场制作者' },
      { id: 'custom-a', name: '值班老师' },
      { id: 'custom-b', name: '值班老师' },
      { id: 'teacher', name: '老师' },
    ]);
    expect(session.modules).toEqual(['workbench', 'range', 'teaching']);
    expect(session.permissionGrants).toEqual([
      { scopeType: 'platform', scopeId: '', permissions: [
        'module.workbench.access', 'module.teaching.access', 'account.self.read', 'iam.user.create_learner',
        'teaching.learner.disable', 'teaching.learner.enable', 'teaching.learner.password.read', 'teaching.learner.reset_password', 'teaching.learner.delete',
        'teaching.class.manage', 'teaching.class.read', 'teaching.question.read', 'teaching.question.manage',
        'teaching.paper.read', 'teaching.paper.manage',
        'teaching.instance.read', 'teaching.instance.reboot', 'teaching.instance.power', 'teaching.instance.release',
        'teaching.task.read', 'teaching.task.manage', 'teaching.grade.read', 'teaching.grade.publish',
      ] },
      { scopeType: 'class', scopeId: 'class-a', permissions: [
        'module.workbench.access', 'module.teaching.access', 'account.self.read', 'iam.user.create_learner',
        'teaching.learner.disable', 'teaching.learner.enable', 'teaching.learner.password.read', 'teaching.learner.reset_password', 'teaching.learner.delete',
        'teaching.class.manage', 'teaching.class.read', 'teaching.question.read', 'teaching.question.manage',
        'teaching.paper.read', 'teaching.paper.manage',
        'teaching.instance.read', 'teaching.instance.reboot', 'teaching.instance.power', 'teaching.instance.release',
        'teaching.task.read', 'teaching.task.manage', 'teaching.grade.read', 'teaching.grade.publish',
      ] },
      expect.objectContaining({ scopeType: 'workspace', scopeId: 'A', permissions: expect.arrayContaining(['range.instance.read']) }),
      { scopeType: 'class', scopeId: 'class-a', permissions: ['teaching.class.read'] },
      { scopeType: 'workspace', scopeId: 'A', permissions: ['range.instance.read'] },
    ]);
    expect(session.permissions).not.toContain('range.instance.read');
    expect((await access.grants('u'))[0]).toMatchObject({ roleKey: 'teacher', roleId: 'teacher', roleName: '老师' });
  });

  it('excludes inactive grants and scopes outside the fixed workspace or managed classes', async () => {
    const prisma = {
      userRoleAssignment: { findMany: async () => [
        assignment('local', 'custom-local', '本班只读', 'class', 'class-a', ['teaching.class.read']),
        assignment('foreign-space', 'range_author', '外空间制作者', 'workspace', 'B'),
        assignment('foreign-class', 'teacher', '其他班老师', 'class', 'class-b'),
        { ...assignment('revoked', 'teacher', '已撤销'), status: 'revoked' },
        { ...assignment('pending', 'teacher', '待生效'), status: 'pending' },
        { ...assignment('disabled', 'platform_admin', '禁用用户'), user: { status: 'disabled' } },
      ] },
      platformUser: { findUnique: async () => ({ status: 'active', cloudWorkspaceId: 'A' }) },
      workspaceMembership: { findUnique: async () => ({ cloudWorkspaceId: 'A' }) },
      teachingClass: { findMany: async () => [{ id: 'class-a' }] },
    };
    const session = await new PlatformAccessService(prisma as never).summarize('u');
    if (session.rbacMode !== 'enforce') throw new Error('Expected enforced role summary');
    expect(session.roles).toEqual([{ id: 'local', name: '本班只读' }]);
    expect(session.permissionGrants).toEqual([{ scopeType: 'class', scopeId: 'class-a', permissions: ['teaching.class.read'] }]);
    expect(session.modules).toEqual([]);
  });

  it('keeps display metadata from restoring permissions removed by membership filtering', async () => {
    const prisma = {
      userRoleAssignment: { findMany: async () => [
        assignment('teacher', 'teacher', '老师'),
        assignment('custom', 'custom', '平台管理员', 'platform', '', ['account.self.read']),
        assignment('missing-name', 'learner', ''),
      ] },
      platformUser: { findUnique: async () => ({ status: 'active', cloudWorkspaceId: null }) },
    };
    const access = new PlatformAccessService(prisma as never);
    const session = await access.summarize('u');
    if (session.rbacMode !== 'enforce') throw new Error('Expected enforced role summary');
    expect(session.roles).toEqual([{ id: 'custom', name: '平台管理员' }, { id: 'teacher', name: '老师' }]);
    expect(session.modules).toEqual(['workbench']);
    expect(session.permissions).toEqual(['module.workbench.access', 'account.self.read']);
    expect(session.permissionGrants.flatMap(grant => grant.permissions)).not.toContain('teaching.class.read');
    expect(await access.platformAdmin({ id: 'u', role: 'user' })).toBe(false);
  });

  it.each(['off', 'shadow'])('does not publish diagnostic assignments in %s mode', async mode => {
    process.env.PLATFORM_RBAC_MODE = mode;
    const findMany = jest.fn().mockResolvedValue([assignment('teacher', 'teacher', '老师')]);
    const session = await new PlatformAccessService({ userRoleAssignment: { findMany } } as never).summarize('u');
    expect(session).toEqual({ rbacMode: mode });
    expect(findMany).not.toHaveBeenCalled();
  });
});
