import { describe, expect, it } from 'vitest';
import {
  adminAreaTone, adminLandingPath, canAccessAdminPath, canUseRangePermission, defaultAdminPath, moduleFromPath, moduleLinks, moduleTones, MODULE_LINKS,
  navigationForModule, platformRoleNames, type ModuleProfile,
} from './admin-modules';

const visibleModules = (profile: ModuleProfile | null | undefined, context?: Parameters<typeof moduleLinks>[1]) =>
  moduleLinks(profile, context).map(item => item.module);

const legacyAdmin: ModuleProfile = { role: 'admin', isPlatformManager: true };
const legacyMember: ModuleProfile = { role: 'user' };
function member(permissions: string[], overrides: Partial<ModuleProfile> = {}): ModuleProfile {
  return {
    role: 'user', rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'workspace-a',
    permissionGrants: [{ scopeType: 'workspace', scopeId: 'workspace-a', permissions }], ...overrides,
  };
}
const fullRange = ['module.range.access', 'range.image.read', 'range.image.private.read', 'range.instance.read', 'range.job.read', 'range.template.read', 'range.orchestration.read'];

describe('admin-modules RBAC & navigation', () => {
  it('maps module areas and tones across workbench, teaching, range, and assessment', () => {
    const areas = [
      { navigation: 'violet', content: 'violet', paths: ['/admin/workbench', '/admin/workbench/settings', '/admin/workbench/audit', '/admin/workbench/mcp', '/admin/account'] },
      { navigation: 'violet', content: 'green', paths: ['/admin/workbench/accounts', '/admin/workbench/roles/role'] },
      { navigation: 'blue', content: 'blue', paths: ['/admin/teaching/classes?classId=1', '/admin/teaching/imports/batch', '/admin/teaching/tasks/new', '/admin/teaching/papers/paper', '/admin/teaching/questions/q1', '/admin/teaching/instances', '/admin/teaching/ranges', '/admin/teaching/billing'] },
      { navigation: 'amber', content: 'amber', paths: ['/admin/image-center', '/admin/scenarios/template', '/admin/ranges/instance', '/admin/billing/classes'] },
      { navigation: 'green', content: 'green', paths: ['/admin/assessment/practice', '/admin/assessment/task'] },
    ];
    for (const { navigation, content, paths } of areas) {
      for (const path of paths) {
        const mod = moduleFromPath(path.split(/[?#]/, 1)[0]!);
        expect(mod && moduleTones[mod], path).toBe(navigation);
        expect(adminAreaTone(path), path).toBe(content);
      }
    }
  });

  it.each([
    'https://other.example/admin/workbench',
    '//other.example/admin/workbench',
    '/admin/login',
    '/admin/callback?code=old',
    '/admin?returnTo=/admin/login',
    '/admin/teaching/unavailable',
    '/admin/assessment/practice',
    '/admin/scenarios/%2faccount',
    '/admin/scenarios/../account',
    '/admin\\workbench',
  ])('rejects unsafe or inaccessible redirect target %s', target => {
    expect(adminLandingPath(member(fullRange), target)).toBe('/admin/scenarios');
  });

  it('keeps fixed four-module order, enforces learner boundaries, and scopes billing/content permissions', () => {
    expect(MODULE_LINKS.map(link => link.label)).toEqual(['工作台', '靶场管理', '教学管理', '学习中心']);
    expect(visibleModules(member([], { modules: ['assessment'] }))).toEqual([]);

    const learner = member([], { modules: ['assessment'], permissionGrants: [{ scopeType: 'platform', scopeId: '', permissions: ['module.assessment.access', 'learning.task.participate'] }] });
    expect(defaultAdminPath(learner)).toBe('/admin/assessment');
    expect(navigationForModule('assessment', learner).map(i => i.href)).toEqual(['/admin/assessment', '/admin/assessment/practice', '/admin/assessment/records']);
    expect(canAccessAdminPath(learner, '/admin/teaching/tasks')).toBe(false);
    expect(canAccessAdminPath(learner, '/admin/instances')).toBe(false);

    const fees = member(['teaching.billing.read'], { modules: ['teaching'] });
    expect(defaultAdminPath(fees)).toBe('/admin/teaching/billing');
    expect(canAccessAdminPath(fees, '/admin/billing/classes')).toBe(false);
    expect(canAccessAdminPath(fees, '/admin/teaching/billing', { workspaceId: 'other' })).toBe(false);
    expect(canAccessAdminPath(member(['module.range.access', 'teaching.billing.read']), '/admin/billing/classes')).toBe(true);
    expect(canAccessAdminPath(member(['module.range.access', 'teaching.billing.read']), '/admin/billing')).toBe(false);
  });

  it('scopes papers, questions, class imports, and teacher management by exact grants', () => {
    const questions = member(['module.teaching.access', 'teaching.question.read'], { modules: ['teaching'] });
    expect(navigationForModule('teaching', questions).map(i => i.href)).toEqual(['/admin/teaching/questions']);
    expect(canAccessAdminPath(questions, '/admin/teaching/papers')).toBe(false);
    expect(canAccessAdminPath(questions, '/admin/teaching/questions/q1')).toBe(true);
    expect(canAccessAdminPath(questions, '/admin/teaching/questions/new')).toBe(false);

    const paperAuthor = member([], { modules: ['teaching'], permissionGrants: [{ scopeType: 'class', scopeId: 'A', permissions: ['module.teaching.access', 'teaching.paper.read', 'teaching.paper.manage'] }] });
    expect(canAccessAdminPath(paperAuthor, '/admin/teaching/papers/new')).toBe(false);
    const fullAuthor = member([], { modules: ['teaching'], permissionGrants: [{ scopeType: 'class', scopeId: 'A', permissions: ['module.teaching.access', 'teaching.paper.read', 'teaching.paper.manage', 'teaching.question.read'] }] });
    expect(canAccessAdminPath(fullAuthor, '/admin/teaching/papers/new')).toBe(true);

    const importPerms = ['module.teaching.access', 'teaching.class.read', 'teaching.class.manage', 'iam.user.create_learner'];
    const teacher = member([], { modules: ['teaching'], permissionGrants: [{ scopeType: 'class', scopeId: 'A', permissions: importPerms }] });
    expect(canAccessAdminPath(teacher, '/admin/teaching/imports/new')).toBe(true);
    expect(canAccessAdminPath(teacher, '/admin/teaching/imports/new', { workspaceId: 'workspace-b' })).toBe(false);
    expect(canAccessAdminPath({ ...teacher, permissionGrants: [
      { scopeType: 'class', scopeId: 'A', permissions: importPerms.slice(0, 3) },
      { scopeType: 'class', scopeId: 'B', permissions: ['iam.user.create_learner'] },
    ] }, '/admin/teaching/imports/new')).toBe(false);
  });

  it('enforces workspace isolation, retired route rejection, and MCP management access', () => {
    expect(visibleModules(member(fullRange), { workspaceId: 'workspace-b' })).toEqual([]);
    expect(canAccessAdminPath(member(fullRange, { isPlatformManager: true }), '/admin/scenarios', { workspaceId: 'workspace-b' })).toBe(false);
    expect(canAccessAdminPath(legacyAdmin, '/admin/users')).toBe(false);
    expect(canAccessAdminPath(legacyAdmin, '/admin/unknown')).toBe(false);

    const admin = member([], {
      role: 'admin', isPlatformManager: true, modules: ['workbench', 'range', 'teaching'],
      permissionGrants: [{ scopeType: 'platform', scopeId: '', permissions: ['module.workbench.access', 'module.range.access', 'iam.user.read', 'iam.role.assign', 'platform.settings.manage', 'platform.mcp.use', 'platform.mcp.manage'] }],
    });
    expect(navigationForModule('workbench', admin).map(i => i.href)).toEqual([
      '/admin/workbench', '/admin/workbench/accounts', '/admin/workbench/roles', '/admin/workbench/audit', '/admin/workbench/mcp', '/admin/workbench/settings',
    ]);
    expect(canAccessAdminPath(admin, '/admin/workbench/mcp')).toBe(true);
    expect(canAccessAdminPath(admin, '/admin/billing')).toBe(true);
    expect(canAccessAdminPath({ ...admin, isPlatformManager: false }, '/admin/workbench/roles')).toBe(false);
    expect(canAccessAdminPath({ ...legacyMember, rbacMode: 'off' }, '/admin/billing')).toBe(false);
    expect(defaultAdminPath(legacyAdmin)).toBe('/admin/scenarios');
  });

  it('validates range feature grants and never infers display roles from authority', () => {
    const observer = member(['module.range.access', 'range.image.read']);
    expect(canUseRangePermission(observer, 'range.image.read')).toBe(true);
    expect(canUseRangePermission(observer, 'range.image.write')).toBe(false);
    expect(canUseRangePermission(observer, 'range.image.read', { workspaceId: 'workspace-b' })).toBe(false);
    expect(canUseRangePermission(member([], { isPlatformManager: true, permissionGrants: [{ scopeType: 'platform', scopeId: '', permissions: ['module.range.access', 'range.image.read'] }] }), 'range.image.read', { workspaceId: 'workspace-b' })).toBe(true);
    expect(canUseRangePermission(null, 'range.image.read')).toBe(false);

    const empty = member([], { modules: [] });
    expect(defaultAdminPath(empty)).toBe('/admin/account');
    expect(platformRoleNames(legacyAdmin)).toBe('');
    expect(platformRoleNames({ ...empty, roles: [{ id: 'teacher', name: '老师' }, { id: 'custom', name: '费用观察员' }] })).toBe('老师、费用观察员');
    expect(visibleModules({ ...empty, roles: [{ id: 'admin', name: '平台管理员' }] })).toEqual([]);
  });
});
