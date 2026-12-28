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
  return { role: 'user', rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'workspace-a',
    permissionGrants: [{ scopeType: 'workspace', scopeId: 'workspace-a', permissions }], ...overrides };
}

const fullRange = ['module.range.access', 'range.image.read', 'range.image.private.read',
  'range.instance.read', 'range.job.read', 'range.template.read', 'range.orchestration.read'];

describe('deployed workbench pages', () => {
  it('keeps module navigation stable across shortcuts and colors user management independently', () => {
    const areas = [
      { navigation: 'violet', content: 'violet', paths: ['/admin/workbench', '/admin/settings/cloud', '/admin/workbench/audit', '/admin/account'] },
      { navigation: 'violet', content: 'green', paths: ['/admin/workbench/accounts', '/admin/workbench/accounts/account', '/admin/workbench/roles/role'] },
      { navigation: 'blue', content: 'blue', paths: ['/admin/teaching/classes?classId=1', '/admin/teaching/imports/batch',
        '/admin/teaching/tasks/new', '/admin/teaching/tasks/task#roster', '/admin/teaching/content', '/admin/teaching/content/papers/paper',
        '/admin/teaching/instances', '/admin/teaching/ranges', '/admin/teaching/billing'] },
      { navigation: 'amber', content: 'amber', paths: ['/admin/image-center', '/admin/scenarios/template', '/admin/ranges/instance', '/admin/billing/classes'] },
      { navigation: 'green', content: 'green', paths: ['/admin/assessment/practice', '/admin/assessment/task'] },
    ];
    for (const { navigation, content, paths } of areas) {
      for (const path of paths) {
        const module = moduleFromPath(path.split(/[?#]/, 1)[0]!);
        expect(module && moduleTones[module], path).toBe(navigation);
        expect(adminAreaTone(path), path).toBe(content);
      }
    }
  });

  it('lands a fee reader on the scoped billing page and keeps range and teaching rights independent', () => {
    const fees = member(['teaching.billing.read'], { modules: ['teaching'] });
    expect(defaultAdminPath(fees)).toBe('/admin/teaching/billing');
    expect(canAccessAdminPath(fees, '/admin/teaching/classes')).toBe(false);
    expect(canAccessAdminPath(fees, '/admin/billing/classes')).toBe(false);
    expect(canAccessAdminPath(fees, '/admin/teaching/billing', { workspaceId: 'other' })).toBe(false);
    expect(canAccessAdminPath(member(['module.teaching.access', 'teaching.class.read'], { modules: ['teaching'] }), '/admin/teaching/billing')).toBe(false);
    const range = member(['module.range.access', 'teaching.billing.read']);
    expect(canAccessAdminPath(range, '/admin/billing/classes')).toBe(true);
    expect(canAccessAdminPath(range, '/admin/billing')).toBe(false);
  });
  it('restores a deployed content view and its filters for the current account and workspace', () => {
    const target = '/admin/teaching/content?view=mine-papers&search=100&page=2#list';
    const teacher = member(['module.teaching.access', 'teaching.paper.read', 'teaching.class.read'], { modules: ['teaching'] });
    const questionReader = member(['module.teaching.access', 'teaching.question.read', 'teaching.class.read'], { modules: ['teaching'] });
    const canonical = '/admin/teaching/papers?view=mine-papers&search=100&page=2#list';
    expect(adminLandingPath(teacher, target)).toBe(canonical);
    expect(adminLandingPath(teacher, canonical)).toBe(canonical);
    expect(adminLandingPath(questionReader, target)).toBe('/admin/teaching/classes');
    expect(adminLandingPath(teacher, target, { workspaceId: 'workspace-b' })).toBe('/admin/account');
  });

  it('resolves old list and detail bookmarks within each resource permission', () => {
    const dual = member(['module.teaching.access', 'teaching.paper.read', 'teaching.question.read'], { modules: ['teaching'] });
    const questions = member(['module.teaching.access', 'teaching.question.read'], { modules: ['teaching'] });
    const papers = member(['module.teaching.access', 'teaching.paper.read'], { modules: ['teaching'] });
    expect(navigationForModule('teaching', dual)).toEqual([
      { href: '/admin/teaching/papers', label: '试卷管理', shortLabel: '试卷' },
      { href: '/admin/teaching/questions', label: '题库管理', shortLabel: '题库' },
    ]);
    expect(navigationForModule('teaching', questions).map(item => item.href)).toEqual(['/admin/teaching/questions']);
    expect(navigationForModule('teaching', papers).map(item => item.href)).toEqual(['/admin/teaching/papers']);
    expect(adminLandingPath(dual, '/admin/teaching/content')).toBe('/admin/teaching/papers');
    expect(adminLandingPath(questions, '/admin/teaching/content?search=100&page=2')).toBe('/admin/teaching/questions?search=100&page=2');
    expect(adminLandingPath(questions, '/admin/teaching/content?view=mine-questions&search=100&page=2')).toBe('/admin/teaching/questions?view=mine-questions&search=100&page=2');
    const detail = '/admin/teaching/content/questions/question-a?returnTo=%2Fadmin%2Fteaching%2Fcontent%3Fview%3Dmine-questions%26page%3D2';
    expect(adminLandingPath(questions, detail)).toBe(detail.replace('/content/questions/', '/questions/'));
    expect(adminLandingPath(papers, detail)).toBe('/admin/teaching/papers');
    expect(canAccessAdminPath(questions, '/admin/teaching/papers')).toBe(false);
    expect(canAccessAdminPath(papers, '/admin/teaching/questions/question-a')).toBe(false);
    expect(moduleFromPath('/admin/teaching/content/questions/question-a')).toBe('teaching');
    expect(moduleFromPath('/admin/teaching/papers/paper-a')).toBe('teaching');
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
  ])('falls back to an accessible home for %s', target => {
    expect(adminLandingPath(member(fullRange), target)).toBe('/admin/scenarios');
  });

  it('keeps the fixed four-module order while hiding a learning center without participation rights', () => {
    expect(MODULE_LINKS.map(link => link.label)).toEqual(['工作台', '靶场管理', '教学管理', '学习中心']);
    expect(visibleModules(member([], { modules: ['assessment'] }))).toEqual([]);
    expect(canAccessAdminPath(member([], { modules: ['assessment'] }), '/admin/assessment')).toBe(false);
  });

  it('opens only personal assessment and grade records for the learner', () => {
    const learner = member([], { modules: ['assessment'], permissionGrants: [{ scopeType: 'platform', scopeId: '', permissions: ['module.assessment.access', 'learning.task.participate'] }] });
    expect(defaultAdminPath(learner)).toBe('/admin/assessment');
    expect(navigationForModule('assessment', learner).map(item => item.href)).toEqual(['/admin/assessment', '/admin/assessment/practice', '/admin/assessment/records']);
    expect(canAccessAdminPath(learner, '/admin/assessment/practice')).toBe(true);
    for (const path of ['/admin/teaching/tasks', '/admin/teaching/content', '/admin/instances']) expect(canAccessAdminPath(learner, path)).toBe(false);
  });

  it('sends a grade-only teacher to the task list and keeps content and composition scoped', () => {
    const custom = (permissions: string[]) => member([], { modules: ['teaching'], permissionGrants: [{ scopeType: 'class', scopeId: 'A', permissions: ['module.teaching.access', ...permissions] }] });
    expect(defaultAdminPath(custom(['teaching.grade.read']))).toBe('/admin/teaching/tasks');
    expect(canAccessAdminPath(custom(['teaching.grade.read']), '/admin/teaching/tasks/new')).toBe(false);
    const questions = custom(['teaching.question.read']);
    expect(defaultAdminPath(questions)).toBe('/admin/teaching/questions');
    expect(canAccessAdminPath(questions, '/admin/teaching/content/papers/example')).toBe(false);
    expect(canAccessAdminPath(questions, '/admin/teaching/content/questions/new')).toBe(false);
    expect(canAccessAdminPath(questions, '/admin/teaching/content/questions/example')).toBe(true);
    expect(canAccessAdminPath(questions, '/admin/teaching/questions/new')).toBe(false);
    expect(canAccessAdminPath(questions, '/admin/teaching/questions/example')).toBe(true);
    expect(canAccessAdminPath({ ...questions, permissionGrants: [...questions.permissionGrants!, { scopeType: 'class', scopeId: 'B', permissions: ['teaching.question.manage'] }] }, '/admin/teaching/content/questions/new')).toBe(false);
    expect(canAccessAdminPath(custom(['teaching.paper.read', 'teaching.paper.manage']), '/admin/teaching/papers/new')).toBe(false);
    expect(canAccessAdminPath(custom(['teaching.paper.read', 'teaching.paper.manage', 'teaching.question.read']), '/admin/teaching/papers/new')).toBe(true);
  });

  it.each(['off', 'shadow'] as const)('preserves legacy boundaries in %s mode', rbacMode => {
    const admin = { ...legacyAdmin, rbacMode };
    expect(navigationForModule('range', admin, { keycloakMode: false }).map(item => item.href)).toEqual([
      '/admin/image-center', '/admin/instances', '/admin/scenarios', '/admin/ranges', '/admin/users', '/admin/billing',
    ]);
    expect(visibleModules({ ...legacyMember, rbacMode, modules: ['teaching'] })).toEqual(['workbench', 'range']);
    expect(canAccessAdminPath({ ...legacyMember, rbacMode }, '/admin/billing')).toBe(false);
    expect(canAccessAdminPath({ ...legacyMember, rbacMode }, '/admin/teaching/classes')).toBe(false);
    expect(defaultAdminPath(admin)).toBe('/admin/scenarios');
  });

  it('preserves legacy settings only for verified platform managers and hides old users in Keycloak mode', () => {
    expect(navigationForModule('workbench', legacyAdmin).find(item => item.label === '基础配置')?.href).toBe('/admin/workbench/settings');
    expect(navigationForModule('workbench', { role: 'admin' }).some(item => item.label === '基础配置')).toBe(false);
    expect(navigationForModule('range', legacyAdmin, { keycloakMode: true }).some(item => item.href === '/admin/users')).toBe(false);
    expect(canAccessAdminPath(legacyAdmin, '/admin/users', { keycloakMode: true })).toBe(false);
  });

  it('uses the same page availability for navigation, module links and default paths', () => {
    const observer = member(['module.range.access', 'range.instance.read', 'range.job.read']);
    expect(navigationForModule('range', observer).map(item => item.href)).toEqual(['/admin/instances']);
    expect(moduleLinks(observer)).toEqual([{ module: 'range', label: '靶场管理', href: '/admin/instances' }]);
    expect(defaultAdminPath(observer)).toBe('/admin/instances');
    expect(canAccessAdminPath(observer, '/admin/scenarios')).toBe(false);
    expect(canAccessAdminPath(observer, defaultAdminPath(observer))).toBe(true);
  });

  it('allows instance reading independently of optional job reading', () => {
    const withoutJobs = member(['module.range.access', 'range.instance.read', 'range.orchestration.read']);
    expect(navigationForModule('range', withoutJobs).map(item => item.href)).toEqual(['/admin/instances', '/admin/ranges']);
    expect(canAccessAdminPath(withoutJobs, '/admin/ranges/example')).toBe(true);
    expect(defaultAdminPath(withoutJobs)).toBe('/admin/instances');
    expect(canAccessAdminPath(member(['module.range.access', 'range.image.read']), '/admin/image-center')).toBe(true);
    expect(canAccessAdminPath(member(fullRange), '/admin/image-center')).toBe(true);
  });

  it('does not borrow workspace permissions from another scope or accept a stale selected space', () => {
    const observer = member(fullRange, { permissionGrants: [{ scopeType: 'workspace', scopeId: 'workspace-b', permissions: fullRange }] });
    expect(visibleModules(observer)).toEqual([]);
    expect(visibleModules(observer, { workspaceId: 'workspace-b' })).toEqual([]);
    expect(visibleModules(member(fullRange), { workspaceId: 'workspace-b' })).toEqual([]);
    expect(canAccessAdminPath(member(fullRange), '/admin/ranges/example', { workspaceId: 'workspace-a' })).toBe(true);
  });

  it('resolves manager permissions against the actual selected workspace', () => {
    const manager = member(fullRange, { isPlatformManager: true });
    expect(canAccessAdminPath(manager, '/admin/scenarios', { workspaceId: 'workspace-b' })).toBe(false);
    expect(canAccessAdminPath(manager, '/admin/scenarios', { workspaceId: 'workspace-a' })).toBe(true);
  });

  it('opens teacher management only for its fixed-space permission', () => {
    const permissions = ['module.teaching.access', 'teaching.class.read'];
    const teacher = member(permissions, { modules: ['teaching'] });
    const teachingManager = member([...permissions, 'teaching.teacher.manage'], { modules: ['teaching'] });
    const route = '/admin/teaching/teachers';
    expect(navigationForModule('teaching', teachingManager)).toContainEqual({ href: '/admin/teaching/learners', label: '学员管理', shortLabel: '学员' });
    expect(navigationForModule('teaching', teachingManager)).toContainEqual({ href: route, label: '教师管理', shortLabel: '教师' });
    expect(canAccessAdminPath(teachingManager, route)).toBe(true);
    expect(canAccessAdminPath(teachingManager, route, { workspaceId: 'workspace-b' })).toBe(false);
    expect(canAccessAdminPath(teacher, route)).toBe(false);
    expect(canAccessAdminPath(teachingManager, '/admin/workbench/accounts')).toBe(false);
  });

  it('keeps valid class-level teacher access without granting global or cross-class capabilities', () => {
    const teacher = member([], { modules: ['teaching', 'workbench'], permissionGrants: [
      { scopeType: 'class', scopeId: 'class-a', permissions: ['module.workbench.access', 'module.teaching.access', 'teaching.class.read'] },
    ] });
    expect(visibleModules(teacher)).toEqual(['workbench', 'teaching']);
    expect(canAccessAdminPath(teacher, '/admin/teaching/classes')).toBe(true);
    expect(canAccessAdminPath(teacher, '/admin/teaching/learners')).toBe(true);
    for (const path of ['/admin/teaching/classes/class-a', '/admin/teaching/learners/learner-a']) {
      expect(moduleFromPath(path)).toBe('teaching');
      expect(canAccessAdminPath(teacher, path)).toBe(true);
      expect(canAccessAdminPath(teacher, path, { workspaceId: 'workspace-b' })).toBe(false);
      expect(canAccessAdminPath(member(fullRange), path)).toBe(false);
    }
    expect(canAccessAdminPath(teacher, '/admin/workbench/accounts')).toBe(false);
    expect(canAccessAdminPath(teacher, '/admin/teaching/classes', { workspaceId: 'workspace-b' })).toBe(false);
    const mismatched = { ...teacher, permissionGrants: [
      { scopeType: 'class' as const, scopeId: 'class-a', permissions: ['module.teaching.access'] },
      { scopeType: 'class' as const, scopeId: 'class-b', permissions: ['teaching.class.read'] },
    ] };
    expect(canAccessAdminPath(mismatched, '/admin/teaching/classes')).toBe(false);
  });

  it('keeps billing restricted to the currently supported platform administrator contract', () => {
    const permissions = ['module.range.access', 'module.workbench.access', 'platform.settings.manage', 'iam.user.read', 'iam.role.assign'];
    const admin = member([], { role: 'admin', isPlatformManager: true, modules: ['range', 'workbench'],
      permissionGrants: [{ scopeType: 'platform', scopeId: '', permissions }] });
    expect(canAccessAdminPath(admin, '/admin/billing')).toBe(true);
    expect(canAccessAdminPath(admin, '/admin/resource-alerts')).toBe(true);
    expect(canAccessAdminPath(admin, '/admin/settings/cloud')).toBe(true);
    expect(canAccessAdminPath({ ...admin, isPlatformManager: false }, '/admin/workbench/roles')).toBe(false);
    expect(canAccessAdminPath({ ...admin, role: 'user' }, '/admin/billing')).toBe(false);
    expect(canAccessAdminPath({ ...admin, permissionGrants: [] }, '/admin/billing')).toBe(false);
    expect(canAccessAdminPath({ ...admin, role: 'admin', isPlatformManager: false, permissionGrants: [] }, '/admin/workbench/accounts')).toBe(false);
  });

  it('keeps account and role deep links under the same platform-management boundary', () => {
    for (const path of ['/admin/workbench/accounts/user-a', '/admin/workbench/roles/role-a', '/admin/workbench/roles/new']) {
      expect(moduleFromPath(path)).toBe('workbench');
      expect(canAccessAdminPath(legacyAdmin, path)).toBe(true);
      expect(canAccessAdminPath(member(fullRange), path)).toBe(false);
      expect(canAccessAdminPath({ ...legacyAdmin, isPlatformManager: false }, path)).toBe(false);
    }
  });

  it('checks editor dependencies and creation permission on exact deep links', () => {
    const observer = member(['module.range.access', 'range.template.read']);
    expect(canAccessAdminPath(observer, '/admin/scenarios')).toBe(true);
    expect(canAccessAdminPath(observer, '/admin/scenarios/example')).toBe(true);
    expect(canAccessAdminPath(member(fullRange), '/admin/scenarios/example')).toBe(true);
    expect(canAccessAdminPath(member(fullRange), '/admin/scenarios/new')).toBe(false);
    expect(canAccessAdminPath(member([...fullRange, 'range.template.private.read', 'range.template.write']), '/admin/scenarios/new')).toBe(true);
    expect(canAccessAdminPath(member(['module.range.access', 'range.template.read', 'range.template.write']), '/admin/scenarios/new')).toBe(false);
  });

  it.each(['/admin/unknown', '/admin/scenarios/example/extra', '/admin/workbench/accounts/example/extra', '/admin/teaching/classes/unknown/extra'])('rejects unknown route %s', pathname => {
    expect(moduleFromPath(pathname)).toBeNull();
    expect(canAccessAdminPath(legacyAdmin, pathname)).toBe(false);
    expect(canAccessAdminPath(member(fullRange), pathname)).toBe(false);
  });

  it('exposes MCP Management in workbench for platform_admin, teacher, and range_author, and blocks learners', () => {
    const admin = member([], {
      role: 'admin',
      isPlatformManager: true,
      modules: ['workbench', 'range', 'teaching'],
      permissionGrants: [{
        scopeType: 'platform',
        scopeId: '',
        permissions: ['module.workbench.access', 'iam.user.read', 'iam.role.assign', 'platform.settings.manage', 'platform.mcp.use', 'platform.mcp.manage'],
      }],
    });
    const workbenchItems = navigationForModule('workbench', admin);
    expect(workbenchItems.map(item => item.href)).toEqual([
      '/admin/workbench',
      '/admin/workbench/accounts',
      '/admin/workbench/roles',
      '/admin/workbench/audit',
      '/admin/mcp',
      '/admin/workbench/settings',
    ]);
    const settingsIdx = workbenchItems.findIndex(item => item.href === '/admin/workbench/settings');
    const mcpIdx = workbenchItems.findIndex(item => item.href === '/admin/mcp');
    expect(settingsIdx).toBe(mcpIdx + 1);
    expect(canAccessAdminPath(admin, '/admin/mcp')).toBe(true);
    expect(canAccessAdminPath(admin, '/admin/workbench/mcp')).toBe(true);
    expect(moduleFromPath('/admin/mcp')).toBe('workbench');

    const teacher = member([], {
      modules: ['workbench', 'teaching'],
      permissionGrants: [{
        scopeType: 'workspace',
        scopeId: 'workspace-a',
        permissions: ['module.workbench.access', 'module.teaching.access', 'platform.mcp.use', 'teaching.class.read'],
      }],
    });
    expect(canAccessAdminPath(teacher, '/admin/mcp')).toBe(true);
    expect(navigationForModule('workbench', teacher).map(item => item.href)).toContain('/admin/mcp');

    const rangeAuthor = member([], {
      modules: ['workbench', 'range'],
      permissionGrants: [{
        scopeType: 'workspace',
        scopeId: 'workspace-a',
        permissions: ['module.workbench.access', 'module.range.access', 'platform.mcp.use', 'range.template.read'],
      }],
    });
    expect(canAccessAdminPath(rangeAuthor, '/admin/mcp')).toBe(true);

    const learner = member([], {
      modules: ['assessment'],
      permissionGrants: [{
        scopeType: 'platform',
        scopeId: '',
        permissions: ['account.self.read', 'module.assessment.access', 'learning.task.participate'],
      }],
    });
    expect(canAccessAdminPath(learner, '/admin/mcp')).toBe(false);
  });

  it('keeps the authenticated account fallback and never infers display roles from authority', () => {
    const learner = member([], { modules: [] });
    expect(defaultAdminPath(learner)).toBe('/admin/account');
    expect(canAccessAdminPath(learner, '/admin/account')).toBe(true);
    expect(platformRoleNames(legacyAdmin)).toBe('');
    expect(platformRoleNames({ ...learner, roles: [{ id: 'teacher', name: '老师' }, { id: 'custom', name: '费用观察员' }] })).toBe('老师、费用观察员');
    expect(visibleModules({ ...learner, roles: [{ id: 'admin', name: '平台管理员' }] })).toEqual([]);
  });
});


it('admits the single-class import as a learner subpage only with scoped management and creation permissions', () => {
  const path = '/admin/teaching/imports/new';
  const permissions = ['module.teaching.access', 'teaching.class.read', 'teaching.class.manage', 'iam.user.create_learner'];
  const teacher = member([], { modules: ['teaching'], permissionGrants: [{ scopeType: 'class', scopeId: 'class-a', permissions }] });
  expect(moduleFromPath(path)).toBe('teaching');
  expect(canAccessAdminPath(teacher, path)).toBe(true);
  expect(navigationForModule('teaching', teacher).map(item => item.href)).toEqual(['/admin/teaching/classes', '/admin/teaching/learners']);
  expect(canAccessAdminPath(teacher, path, { workspaceId: 'workspace-b' })).toBe(false);
  for (const permission of ['teaching.class.read', 'teaching.class.manage', 'iam.user.create_learner']) {
    expect(canAccessAdminPath({ ...teacher, permissionGrants: [{ scopeType: 'class', scopeId: 'class-a', permissions: permissions.filter(item => item !== permission) }] }, path)).toBe(false);
  }
  expect(canAccessAdminPath({ ...teacher, permissionGrants: [
    { scopeType: 'class', scopeId: 'class-a', permissions: permissions.filter(item => item !== 'iam.user.create_learner') },
    { scopeType: 'class', scopeId: 'class-b', permissions: ['iam.user.create_learner'] },
  ] }, path)).toBe(false);
  expect(canAccessAdminPath(legacyAdmin, path)).toBe(false);
});


it('allows scoped reset managers to reenter batch records without granting learner creation', () => {
  const permissions = ['module.teaching.access', 'teaching.class.read', 'teaching.class.manage', 'teaching.learner.reset_password'];
  const resetManager = member([], { modules: ['teaching'], permissionGrants: [{ scopeType: 'class', scopeId: 'class-a', permissions }] });
  expect(canAccessAdminPath(resetManager, '/admin/teaching/imports')).toBe(true);
  expect(canAccessAdminPath(resetManager, '/admin/teaching/imports/batch-a')).toBe(true);
  expect(canAccessAdminPath(resetManager, '/admin/teaching/imports/new')).toBe(false);
  const separated = { ...resetManager, permissionGrants: [{ scopeType: 'class' as const, scopeId: 'class-a', permissions: permissions.filter(item => item !== 'teaching.learner.reset_password') }, { scopeType: 'class' as const, scopeId: 'class-b', permissions: ['teaching.learner.reset_password'] }] };
  expect(canAccessAdminPath(separated, '/admin/teaching/imports')).toBe(false);
});


it('uses the public image page as the default for a scoped read-only range profile', () => {
  const observer = member(['module.range.access', 'range.image.read', 'range.template.read']);
  expect(navigationForModule('range', observer).map(item => item.href)).toEqual(['/admin/image-center', '/admin/scenarios']);
  expect(defaultAdminPath(observer)).toBe('/admin/scenarios');
  expect(defaultAdminPath(member(['module.range.access', 'range.image.read']))).toBe('/admin/image-center');
  expect(canAccessAdminPath(observer, '/admin/scenarios/published')).toBe(true);
});

it('checks range feature grants in the effective workspace without legacy or class fallback', () => {
  const permissions = ['module.range.access', 'range.image.read'];
  expect(canUseRangePermission(member(permissions), 'range.image.read')).toBe(true);
  expect(canUseRangePermission(member(permissions), 'range.image.write')).toBe(false);
  expect(canUseRangePermission(member(permissions), 'range.image.read', { workspaceId: 'workspace-b' })).toBe(false);
  expect(canUseRangePermission(member(permissions, { role: 'admin', permissionGrants: [] }), 'range.image.read')).toBe(false);
  expect(canUseRangePermission(member(permissions, { modules: [] }), 'range.image.read')).toBe(false);
  expect(canUseRangePermission(member(permissions, { cloudWorkspaceId: null }), 'range.image.read')).toBe(false);
  expect(canUseRangePermission(member([], { permissionGrants: [{ scopeType: 'class', scopeId: 'class-a', permissions }] }), 'range.image.read')).toBe(false);
  expect(canUseRangePermission(member([], { isPlatformManager: true, permissionGrants: [{ scopeType: 'platform', scopeId: '', permissions }] }), 'range.image.read', { workspaceId: 'workspace-b' })).toBe(true);
  for (const rbacMode of ['off', 'shadow'] as const) expect(canUseRangePermission({ role: 'user', rbacMode }, 'range.image.write')).toBe(true);
  expect(canUseRangePermission(null, 'range.image.read')).toBe(false);
});
