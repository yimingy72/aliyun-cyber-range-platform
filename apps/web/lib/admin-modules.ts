import { rangeClassBillingPath, teachingBillingPath } from './teaching-billing';
import { canonicalContentDetail, contentListPathFromView, legacyContentPath, papersPath, questionsPath } from './teaching-content-paths';
import { isKeycloakAuthMode } from './runtime-config';

export type WorkbenchModule = 'workbench' | 'range' | 'teaching' | 'assessment';
export type AdminAreaTone = 'violet' | 'blue' | 'green' | 'amber';
export const moduleTones: Record<WorkbenchModule, AdminAreaTone> = {
  workbench: 'violet', range: 'amber', teaching: 'blue', assessment: 'green',
};

export type ModuleProfile = {
  role: 'admin' | 'user';
  isPlatformManager?: boolean;
  cloudWorkspaceId?: string | null;
  rbacMode?: 'off' | 'shadow' | 'enforce';
  modules?: readonly WorkbenchModule[];
  permissionGrants?: readonly { scopeType: 'platform' | 'workspace' | 'class'; scopeId: string; permissions: readonly string[] }[];
  roles?: readonly { id: string; name: string }[];
};

export type AdminNavItem = { href: string; label: string; shortLabel: string };
export type NavigationContext = { workspaceId?: string | null; keycloakMode?: boolean };
type AdminPage = AdminNavItem & {
  module: WorkbenchModule;
  tone?: AdminAreaTone;
  aliases?: readonly string[];
  detail?: RegExp;
  permissions?: readonly string[];
  anyPermission?: readonly string[];
  platformManager?: boolean;
  teachingBilling?: boolean;
  legacyAdmin?: boolean;
  legacyOnly?: boolean;
  needsWorkspace?: boolean;
};

// Navigation and deep links share the deployed pages and their initial API dependencies.
const PAGES: readonly AdminPage[] = [
  { module: 'workbench', href: '/admin/workbench', label: '概览', shortLabel: '概览' },
  { module: 'workbench', tone: 'green', href: '/admin/workbench/accounts', detail: /^\/admin\/workbench\/accounts\/[^/]+$/, label: '平台用户', shortLabel: '用户', platformManager: true, permissions: ['iam.user.read', 'iam.role.assign'] },
  { module: 'workbench', tone: 'green', href: '/admin/workbench/roles', detail: /^\/admin\/workbench\/roles\/[^/]+$/, label: '角色权限', shortLabel: '角色', platformManager: true, permissions: ['iam.role.assign'] },
  { module: 'workbench', href: '/admin/workbench/audit', label: '操作记录', shortLabel: '记录', platformManager: true, permissions: ['iam.user.read'] },
  { module: 'workbench', href: '/admin/mcp', aliases: ['/admin/workbench/mcp'], label: 'MCP 管理', shortLabel: 'MCP', anyPermission: ['platform.mcp.use', 'platform.mcp.manage'] },
  { module: 'workbench', href: '/admin/workbench/settings', aliases: ['/admin/settings/cloud'], label: '基础配置', shortLabel: '配置', platformManager: true, permissions: ['platform.settings.manage'] },
  { module: 'range', href: '/admin/image-center', label: '镜像中心', shortLabel: '镜像', needsWorkspace: true, permissions: ['range.image.read'] },
  { module: 'range', href: '/admin/instances', label: '实例管理', shortLabel: '实例', needsWorkspace: true, permissions: ['range.instance.read'] },
  { module: 'range', href: '/admin/scenarios', detail: /^\/admin\/scenarios\/[^/]+$/, label: '编排中心', shortLabel: '编排', needsWorkspace: true, permissions: ['range.template.read'] },
  { module: 'range', href: '/admin/ranges', detail: /^\/admin\/ranges\/[^/]+$/, label: '编排实例', shortLabel: '实例', needsWorkspace: true, permissions: ['range.orchestration.read'] },
  { module: 'range', href: '/admin/users', label: '用户管理', shortLabel: '用户', needsWorkspace: true, legacyAdmin: true, legacyOnly: true },
  { module: 'range', href: '/admin/billing', aliases: ['/admin/resource-alerts'], label: '账单费用', shortLabel: '账单', needsWorkspace: true, legacyAdmin: true, platformManager: true, permissions: ['platform.settings.manage'] },
  { module: 'range', href: rangeClassBillingPath, label: '班级费用', shortLabel: '费用', needsWorkspace: true, teachingBilling: true },
  { module: 'teaching', href: '/admin/teaching/classes', detail: /^\/admin\/teaching\/classes\/[^/]+$/, label: '班级', shortLabel: '班级', permissions: ['teaching.class.read'] },
  { module: 'teaching', href: '/admin/teaching/learners', aliases: ['/admin/teaching/imports/new', '/admin/teaching/imports'], detail: /^\/admin\/teaching\/(?:learners|imports)\/[^/]+$/, label: '学员管理', shortLabel: '学员', permissions: ['teaching.class.read'] },
  { module: 'teaching', href: '/admin/teaching/teachers', label: '教师管理', shortLabel: '教师', needsWorkspace: true, permissions: ['teaching.teacher.manage'] },
  { module: 'teaching', href: papersPath, detail: /^\/admin\/teaching\/papers\/[^/]+$/, label: '试卷管理', shortLabel: '试卷', needsWorkspace: true, permissions: ['teaching.paper.read'] },
  { module: 'teaching', href: questionsPath, detail: /^\/admin\/teaching\/questions\/[^/]+$/, label: '题库管理', shortLabel: '题库', needsWorkspace: true, permissions: ['teaching.question.read'] },
  { module: 'teaching', href: '/admin/teaching/tasks', detail: /^\/admin\/teaching\/tasks\/[^/]+$/, label: '班级任务', shortLabel: '任务', anyPermission: ['teaching.task.read', 'teaching.grade.read'] },
  { module: 'teaching', href: '/admin/teaching/instances', label: '实例管理', shortLabel: '实例', needsWorkspace: true, permissions: ['teaching.instance.read'] },
  { module: 'teaching', href: '/admin/teaching/ranges', label: '编排实例', shortLabel: '编排实例', needsWorkspace: true, permissions: ['teaching.instance.read'] },
  { module: 'teaching', href: teachingBillingPath, label: '账单费用', shortLabel: '费用', needsWorkspace: true, teachingBilling: true },
  { module: 'assessment', href: '/admin/assessment', detail: /^\/admin\/assessment\/(?!records$|practice$)[^/]+$/, label: '我的考核', shortLabel: '考核', permissions: ['learning.task.participate'] },
  { module: 'assessment', href: '/admin/assessment/practice', label: '我的练习', shortLabel: '练习', permissions: ['learning.task.participate'] },
  { module: 'assessment', href: '/admin/assessment/records', label: '成绩与记录', shortLabel: '成绩', permissions: ['learning.task.participate'] },
];

export const MODULE_LINKS: readonly { module: WorkbenchModule; href: string; label: string }[] = [
  { module: 'workbench', href: '/admin/workbench', label: '工作台' },
  { module: 'range', href: '/admin/scenarios', label: '靶场管理' },
  { module: 'teaching', href: '/admin/teaching/classes', label: '教学管理' },
  { module: 'assessment', href: '/admin/assessment', label: '学习中心' },
];

function pageFromPath(pathname: string) {
  return PAGES.find(page => page.href === pathname || page.aliases?.includes(pathname) || page.detail?.test(pathname));
}

export function adminAreaTone(href: string): AdminAreaTone {
  const pathname = href.split(/[?#]/, 1)[0]!;
  if (pathname === legacyContentPath) return moduleTones.teaching;
  const page = pageFromPath(canonicalContentDetail(pathname));
  return page?.tone ?? moduleTones[page?.module ?? 'workbench'];
}

export function moduleFromPath(pathname: string): WorkbenchModule | null {
  if (pathname === '/admin/account') return 'workbench';
  if (pathname === legacyContentPath) return 'teaching';
  return pageFromPath(canonicalContentDetail(pathname))?.module ?? null;
}

function effectiveWorkspace(profile: ModuleProfile, context: NavigationContext) {
  const workspaceId = context.workspaceId === undefined ? profile.cloudWorkspaceId : context.workspaceId;
  // A selected admin space cannot change a fixed member's scope.
  return profile.isPlatformManager || workspaceId === profile.cloudWorkspaceId ? workspaceId : null;
}

function hasPermissions(profile: ModuleProfile, permissions: readonly string[], workspaceId?: string | null, classId?: string) {
  return permissions.every(permission => profile.permissionGrants?.some(grant => grant.permissions.includes(permission)
    && (grant.scopeType === 'platform' || grant.scopeType === 'workspace' && Boolean(workspaceId) && grant.scopeId === workspaceId
      || grant.scopeType === 'class' && Boolean(classId) && grant.scopeId === classId)));
}

export function canUseRangePermission(profile: ModuleProfile | null | undefined, permission: string, context: NavigationContext = {}) {
  if (!profile) return false;
  if (profile.rbacMode !== 'enforce') return true;
  const workspaceId = effectiveWorkspace(profile, context);
  return Boolean(workspaceId) && profile.modules?.includes('range') === true
    && hasPermissions(profile, ['module.range.access', permission], workspaceId);
}

function canAccessPage(profile: ModuleProfile, page: AdminPage, context: NavigationContext) {
  if (page.teachingBilling) {
    const workspaceId = effectiveWorkspace(profile, context);
    if (profile.rbacMode !== 'enforce' || !workspaceId || !profile.modules?.includes(page.module)) return false;
    if (page.module === 'range' && !hasPermissions(profile, ['module.range.access'], workspaceId)) return false;
    return profile.isPlatformManager === true || profile.permissionGrants?.some(grant => grant.scopeType === 'workspace'
      && grant.scopeId === workspaceId && grant.permissions.includes('teaching.billing.read')) === true;
  }
  const keycloakMode = context.keycloakMode ?? isKeycloakAuthMode();
  if (page.legacyOnly && (keycloakMode || profile.rbacMode === 'enforce')) return false;
  if (profile.rbacMode !== 'enforce') {
    if (page.module === 'teaching' || page.module === 'assessment') return false;
    if (page.platformManager && page.module === 'workbench') return profile.isPlatformManager === true;
    return !page.legacyAdmin || profile.role === 'admin';
  }
  if (!profile.modules?.includes(page.module)) return false;
  if (page.platformManager && profile.isPlatformManager !== true) return false;
  if (page.legacyAdmin && profile.role !== 'admin') return false;
  const workspaceId = effectiveWorkspace(profile, context);
  if (page.needsWorkspace && !workspaceId) return false;
  const permissions = [`module.${page.module}.access`, ...(page.permissions ?? [])];
  const matches = (workspace?: string | null, classId?: string) => hasPermissions(profile, permissions, workspace, classId)
    && (!page.anyPermission || page.anyPermission.some(key => hasPermissions(profile, [key], workspace, classId)));
  if (page.platformManager || page.module === 'assessment') return matches();
  if (matches(workspaceId)) return true;
  if ((page.module !== 'teaching' && page.module !== 'workbench') || !workspaceId || workspaceId !== profile.cloudWorkspaceId) return false;
  // Combine grants within each class. A teacher can hold several roles in the same class.
  const missing = permissions.filter(permission => !hasPermissions(profile, [permission], workspaceId));
  const needOneOf = page.anyPermission?.some(key => hasPermissions(profile, [key], workspaceId)) ? undefined : page.anyPermission;
  const byClass = new Map<string, Set<string>>();
  for (const grant of profile.permissionGrants ?? []) {
    if (grant.scopeType !== 'class' || !grant.scopeId) continue;
    let keys = byClass.get(grant.scopeId);
    if (!keys) { keys = new Set<string>(); byClass.set(grant.scopeId, keys); }
    for (const permission of grant.permissions) keys.add(permission);
    if (missing.every(key => keys.has(key)) && (!needOneOf || needOneOf.some(key => keys.has(key)))) return true;
  }
  return false;
}

export function navigationForModule(moduleName: WorkbenchModule, profile: ModuleProfile | null | undefined, context: NavigationContext = {}): AdminNavItem[] {
  if (!profile) return [];
  const pages = PAGES.filter(page => page.module === moduleName && canAccessPage(profile, page, context));
  return pages.filter(page => page.href !== rangeClassBillingPath || !pages.some(other => other.href === '/admin/billing'))
    .map(({ href, label, shortLabel }) => ({ href, label, shortLabel }));
}

export function visibleModules(profile: ModuleProfile | null | undefined, context: NavigationContext = {}): WorkbenchModule[] {
  return MODULE_LINKS.filter(link => navigationForModule(link.module, profile, context).length > 0).map(link => link.module);
}

export function moduleLinks(profile: ModuleProfile | null | undefined, context: NavigationContext = {}, moduleName?: WorkbenchModule) {
  const links = moduleName ? MODULE_LINKS.filter(link => link.module === moduleName) : MODULE_LINKS;
  return links.flatMap(link => {
    const pages = navigationForModule(link.module, profile, context);
    if (!pages.length) return [];
    return [{ ...link, href: pages.find(page => page.href === link.href)?.href ?? pages[0]!.href }];
  });
}

export function allowsMissingWorkspace(pathname: string) {
  const page = pageFromPath(canonicalContentDetail(pathname));
  return pathname === '/admin' || pathname === '/admin/account' || Boolean(page && !page.needsWorkspace);
}

export function defaultAdminPath(profile: ModuleProfile | null | undefined, context: NavigationContext = {}) {
  if (!profile) return '/admin/login';
  if (profile.rbacMode !== 'enforce') return '/admin/scenarios';
  return moduleLinks(profile, context)[0]?.href ?? '/admin/account';
}

export function parseAdminReturnTo(value: string | null | undefined) {
  if (!value?.startsWith('/admin/')) return null;
  const base = 'https://platform.invalid';
  const url = new URL(value, base);
  if (url.origin !== base || url.pathname !== value.split(/[?#]/, 1)[0]
    || /[\\\s]/.test(value) || /%(?:2f|5c|0[0-9a-f]|1[0-9a-f]|7f)/i.test(url.pathname)) return null;
  if (!moduleFromPath(url.pathname)) return null;
  return url;
}

export function adminLandingPath(profile: ModuleProfile | null | undefined, returnTo: string | null, context: NavigationContext = {}) {
  const fallback = defaultAdminPath(profile, context);
  const target = parseAdminReturnTo(returnTo);
  if (!profile || !target) return fallback;
  let pathname = canonicalContentDetail(target.pathname);
  if (pathname === legacyContentPath) {
    const view = target.searchParams.get('view');
    const list = view
      ? contentListPathFromView(view)
      : [papersPath, questionsPath].find(path => canAccessAdminPath(profile, path, context));
    if (!list) return fallback;
    pathname = list;
  }
  return canAccessAdminPath(profile, pathname, context) ? `${pathname}${target.search}${target.hash}` : fallback;
}

export function canAccessAdminPath(profile: ModuleProfile | null | undefined, path: string, context: NavigationContext = {}): boolean {
  if (!profile) return false;
  if (path === legacyContentPath) {
    return canAccessAdminPath(profile, papersPath, context) || canAccessAdminPath(profile, questionsPath, context);
  }
  const pathname = canonicalContentDetail(path);
  if (pathname === '/admin/account' || pathname === '/admin') return true;
  const page = pageFromPath(pathname);
  if (!page) return false;
  if (pathname === '/admin/teaching/imports' || pathname.startsWith('/admin/teaching/imports/')) {
    const permissions = [...(page.permissions ?? []), 'teaching.class.manage'];
    return canAccessPage(profile, { ...page, permissions: [...permissions, 'iam.user.create_learner'] }, context)
      || pathname !== '/admin/teaching/imports/new' && canAccessPage(profile, { ...page, permissions: [...permissions, 'teaching.learner.reset_password'] }, context);
  }
  if (pathname === `${papersPath}/new`) {
    return canAccessPage(profile, { ...page, permissions: ['teaching.paper.read', 'teaching.paper.manage', 'teaching.question.read'] }, context);
  }
  if (pathname === `${questionsPath}/new`) {
    return canAccessPage(profile, { ...page, permissions: ['teaching.question.read', 'teaching.question.manage'] }, context);
  }
  if (pathname === '/admin/teaching/tasks/new') {
    return canAccessPage(profile, { ...page, permissions: ['teaching.task.read', 'teaching.task.manage', 'teaching.paper.read'] }, context);
  }
  if (pathname === '/admin/scenarios/new' && profile.rbacMode === 'enforce') {
    return canAccessPage(profile, page, context)
      && hasPermissions(profile, ['range.template.write', 'range.template.private.read', 'range.image.read'], effectiveWorkspace(profile, context));
  }
  return canAccessPage(profile, page, context);
}

export function platformRoleNames(profile: ModuleProfile | null | undefined) {
  return [...new Set(profile?.roles?.map(role => role.name.trim()).filter(Boolean) ?? [])].join('、');
}
