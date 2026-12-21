import {
  effectivePermissions,
  isPermission,
  isPresetRole,
  PRESET_ROLE_IDS,
  roleHasPermission,
  type PermissionKey,
  type PresetRoleKey,
  type RbacMode,
} from './permission-catalog';

export type AccessScopeType = 'platform' | 'workspace' | 'class';
export type WorkbenchModule = 'workbench' | 'range' | 'teaching' | 'assessment';
export type PermissionOverrideEffect = 'grant' | 'deny';

export const CORE_PLATFORM_ADMIN_PERMISSIONS = [
  'module.workbench.access',
  'platform.settings.manage',
  'iam.user.read',
  'iam.role.assign',
  'iam.user.provision',
  'iam.user.disable',
] as const satisfies readonly PermissionKey[];

export type AccessGrant = {
  id: string;
  userId: string;
  roleKey: string;
  // Display metadata never participates in authorization.
  readonly roleId?: string;
  readonly roleName?: string;
  permissions: readonly string[];
  scopeType: AccessScopeType;
  scopeId: string;
  status: 'active' | 'revoked' | 'pending';
  userStatus: 'active' | 'disabled';
  overrideEffect?: PermissionOverrideEffect;
};

export type AccessTarget =
  | { type: 'platform' }
  | { type: 'workspace'; id: string }
  | { type: 'class'; id: string };

export type LegacyProfile = {
  id: string;
  role: 'admin' | 'user';
  status: 'active' | 'disabled';
  isPlatformManager: boolean;
  cloudWorkspaceId: string | null;
};

export type LegacyAccount = {
  id: string;
  status: 'active' | 'disabled';
  dbRole: 'admin' | 'user';
  dbWorkspaceId: string | null;
  isPlatformManager: boolean;
  keycloak?: { role: 'admin' | 'user' | null; workspaceIds: string[] } | null;
};

export type MigrationAssignment = {
  userId: string;
  roleKey: 'platform_admin' | 'range_author';
  scopeType: 'platform' | 'workspace';
  scopeId: string;
  source: 'keycloak' | 'database_role';
};

export type MigrationPlan = {
  assignments: MigrationAssignment[];
  memberships: Array<{ userId: string; cloudWorkspaceId: string; source: string }>;
  reports: Array<{ userId: string; code: string }>;
};

const MODULE_PERMISSION: Record<WorkbenchModule, PermissionKey> = {
  workbench: 'module.workbench.access',
  range: 'module.range.access',
  teaching: 'module.teaching.access',
  assessment: 'module.assessment.access',
};

function activeGrant(grant: AccessGrant, userId: string) {
  return grant.userId === userId && grant.status === 'active' && grant.userStatus === 'active';
}

function matchesTarget(grant: AccessGrant, target: AccessTarget) {
  return grant.scopeType === 'platform' || target.type !== 'platform' && grant.scopeType === target.type && grant.scopeId === target.id;
}

function allowsBillingScope(grant: AccessGrant) {
  if (grant.roleKey === 'platform_admin') return grant.scopeType === 'platform' && grant.scopeId === '';
  if (grant.overrideEffect === 'grant') return grant.scopeType === 'workspace' || (grant.scopeType === 'platform' && grant.scopeId === '');
  return grant.scopeType === 'workspace';
}

export function isPermissionDenied(grants: readonly AccessGrant[], userId: string, permission: PermissionKey, target: AccessTarget) {
  return grants.some(grant => grant.overrideEffect === 'deny' && activeGrant(grant, userId)
    && matchesTarget(grant, target) && grant.permissions.includes(permission));
}

function grantAllowsPermission(grant: AccessGrant, permission: PermissionKey) {
  if (grant.overrideEffect === 'deny') return false;
  if (grant.overrideEffect === 'grant') return isPermission(permission) && grant.permissions.includes(permission);
  return roleHasPermission(grant.roleKey, grant.permissions, permission);
}

export function hasPermission(grants: readonly AccessGrant[], userId: string, permission: PermissionKey, target: AccessTarget) {
  if (isPermissionDenied(grants, userId, permission, target)) return false;
  return grants.some(grant => grant.overrideEffect !== 'deny' && activeGrant(grant, userId) && matchesTarget(grant, target)
    && (permission !== 'teaching.billing.read' || allowsBillingScope(grant))
    && grantAllowsPermission(grant, permission));
}

export function permissionsForTarget(grants: readonly AccessGrant[], userId: string, target: AccessTarget) {
  const result = new Set<PermissionKey>();
  for (const grant of grants) {
    if (grant.overrideEffect === 'deny' || !activeGrant(grant, userId) || !matchesTarget(grant, target)) continue;
    const perms = grant.overrideEffect === 'grant'
      ? grant.permissions.filter(isPermission)
      : effectivePermissions(grant.roleKey, grant.permissions);
    for (const permission of perms) {
      if (permission !== 'teaching.billing.read' || allowsBillingScope(grant)) result.add(permission);
    }
  }
  for (const permission of [...result]) {
    if (isPermissionDenied(grants, userId, permission, target)) result.delete(permission);
  }
  return result;
}

// Resolve a class's stored workspace before calling this; request headers never supply ownership.
export function hasTeachingPermission(grants: readonly AccessGrant[], userId: string, permission: PermissionKey, workspaceId: string, classId?: string) {
  return hasPermission(grants, userId, permission, { type: 'workspace', id: workspaceId })
    || Boolean(classId && hasPermission(grants, userId, permission, { type: 'class', id: classId }));
}

export function isPlatformAdmin(grants: readonly AccessGrant[], userId: string, legacyManager: boolean, mode: RbacMode) {
  const granted = grants.some((grant) => grant.overrideEffect === undefined && grant.userId === userId && grant.status === 'active' && grant.userStatus === 'active'
    && grant.roleKey === 'platform_admin' && grant.scopeType === 'platform')
    && !CORE_PLATFORM_ADMIN_PERMISSIONS.some((permission) => isPermissionDenied(grants, userId, permission, { type: 'platform' }));
  return mode === 'enforce' ? granted : legacyManager;
}

export function modulesFor(grants: readonly AccessGrant[], userId: string, feeWorkspaceId?: string): WorkbenchModule[] {
  return (Object.keys(MODULE_PERMISSION) as WorkbenchModule[]).filter((moduleName) =>
    moduleName === 'teaching' && Boolean(feeWorkspaceId && hasPermission(grants, userId, 'teaching.billing.read', { type: 'workspace', id: feeWorkspaceId }))
      || grants.some(grant => {
        if (grant.overrideEffect === 'deny' || !activeGrant(grant, userId) || !(grant.scopeType === 'platform' || Boolean(grant.scopeId))) return false;
        const perm = MODULE_PERMISSION[moduleName];
        if (!grantAllowsPermission(grant, perm)) return false;
        const target: AccessTarget = grant.scopeType === 'platform' ? { type: 'platform' } : { type: grant.scopeType, id: grant.scopeId };
        return !isPermissionDenied(grants, userId, perm, target);
      }));
}

export function requiresWorkspaceForOverride(permission: PermissionKey): boolean {
  return permission === 'module.range.access' || permission.startsWith('range.')
    || permission === 'module.teaching.access' || permission.startsWith('teaching.')
    || permission === 'iam.user.create_learner';
}

export function defaultOverrideScope(permission: PermissionKey, cloudWorkspaceId: string | null): { scopeType: AccessScopeType; scopeId: string } {
  if (requiresWorkspaceForOverride(permission) && cloudWorkspaceId) return { scopeType: 'workspace', scopeId: cloudWorkspaceId };
  return { scopeType: 'platform', scopeId: '' };
}

export function assertCanRevoke(grants: readonly AccessGrant[], assignmentId: string) {
  const target = grants.find((grant) => grant.id === assignmentId && grant.status === 'active');
  if (!target || target.roleKey !== 'platform_admin' || target.scopeType !== 'platform' || target.userStatus !== 'active') {
    return { ok: true as const };
  }
  const remainingUsers = new Set(grants.filter((grant) => grant.status === 'active' && grant.userStatus === 'active'
    && grant.roleKey === 'platform_admin' && grant.scopeType === 'platform' && grant.id !== assignmentId).map((grant) => grant.userId));
  return remainingUsers.size > 0 ? { ok: true as const } : { ok: false as const, code: 'last_platform_admin' as const };
}

export function legacyAllows(profile: LegacyProfile, permission: 'platform.settings.manage' | 'module.range.access', target: AccessTarget) {
  if (profile.status !== 'active') return false;
  if (permission === 'platform.settings.manage') return profile.role === 'admin' && profile.isPlatformManager && target.type === 'platform';
  return permission === 'module.range.access' && target.type === 'workspace'
    && (profile.role === 'admin' || profile.cloudWorkspaceId === target.id);
}

export function compareAccess(profile: LegacyProfile, grants: readonly AccessGrant[], permission: 'platform.settings.manage' | 'module.range.access', target: AccessTarget) {
  const legacy = legacyAllows(profile, permission, target);
  const platform = hasPermission(grants, profile.id, permission, target);
  return { legacy, platform, match: legacy === platform, permission, target };
}

export function planLegacyMigration(account: LegacyAccount): MigrationPlan {
  const plan: MigrationPlan = { assignments: [], memberships: [], reports: [] };
  if (account.dbWorkspaceId) plan.memberships.push({ userId: account.id, cloudWorkspaceId: account.dbWorkspaceId, source: 'database_home' });
  if (account.status !== 'active') {
    plan.reports.push({ userId: account.id, code: 'disabled_kept' });
    return plan;
  }
  const verified = account.keycloak !== undefined && account.keycloak !== null;
  if (verified) {
    if (account.keycloak?.role === 'admin') {
      plan.assignments.push({ userId: account.id, roleKey: 'platform_admin', scopeType: 'platform', scopeId: '', source: 'keycloak' });
      return plan;
    }
    if (account.keycloak?.role !== 'user') {
      plan.reports.push({ userId: account.id, code: 'keycloak_role_missing' });
      return plan;
    }
    const workspaces = [...new Set(account.keycloak.workspaceIds)];
    if (workspaces.length !== 1 || workspaces[0] !== account.dbWorkspaceId) {
      plan.reports.push({ userId: account.id, code: workspaces.length !== 1 ? 'ambiguous_workspace' : 'workspace_mismatch' });
      return plan;
    }
    plan.assignments.push({ userId: account.id, roleKey: 'range_author', scopeType: 'workspace', scopeId: workspaces[0], source: 'keycloak' });
    return plan;
  }
  plan.reports.push({ userId: account.id, code: 'identity_verification_required' });
  return plan;
}

export function presetRoleId(roleKey: PresetRoleKey) {
  return PRESET_ROLE_IDS[roleKey];
}

export function assignablePreset(roleKey: string, scopeType: string, scopeId: string): roleKey is PresetRoleKey {
  if (!isPresetRole(roleKey)) return false;
  if (roleKey === 'range_author' || roleKey === 'range_admin' || roleKey === 'teaching_admin') return scopeType === 'workspace' && scopeId.length > 0;
  if (roleKey === 'teacher') return scopeType === 'platform' && scopeId === '' || scopeType === 'workspace' && scopeId.length > 0 || scopeType === 'class' && scopeId.length > 0;
  return scopeType === 'platform' && scopeId === '';
}

export function permissionsFromStored(roleKey: string, stored: readonly string[]) {
  return effectivePermissions(roleKey, stored).filter(isPermission);
}

export function compatibleRoleScope(roleKey: string, preset: boolean, permissions: readonly string[], scopeType: string, scopeId: string) {
  if (preset) return assignablePreset(roleKey, scopeType, scopeId);
  if (!['platform', 'workspace', 'class'].includes(scopeType) || (scopeType === 'platform' ? scopeId !== '' : !scopeId)) return false;
  const hasBilling = permissions.includes('teaching.billing.read');
  if (hasBilling && scopeType !== 'workspace') return false;
  const hasRange = permissions.some(key => key.startsWith('range.') || key === 'module.range.access');
  const hasTeaching = permissions.some(key => key.startsWith('teaching.') && key !== 'teaching.billing.read' || key === 'module.teaching.access' || key === 'iam.user.create_learner');
  const hasGlobalAccounts = permissions.includes('iam.user.read') || permissions.includes('platform.mcp.manage');
  const hasLearning = permissions.some(key => key === 'module.assessment.access' || key === 'learning.task.participate');
  if (hasLearning) return scopeType === 'platform' && !hasRange;
  if (hasRange) return scopeType === 'workspace' && !hasTeaching && !hasGlobalAccounts;
  if (hasGlobalAccounts) return scopeType === 'platform';
  return hasBilling || scopeType === 'platform' || (scopeType === 'workspace' || scopeType === 'class') && hasTeaching;
}
