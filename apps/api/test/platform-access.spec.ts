import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { assertAuthorizationManagers } from '../src/authorization/authorization-invariants';
import { PRESET_ROLES, customizablePermissions } from '../src/authorization/permission-catalog';
import {
  assertCanRevoke,
  compareAccess,
  hasPermission,
  hasTeachingPermission,
  compatibleRoleScope,
  modulesFor,
  planLegacyMigration,
  type AccessGrant,
} from '../src/authorization/platform-access';

function grant(overrides: Partial<AccessGrant> & Pick<AccessGrant, 'roleKey' | 'scopeType' | 'scopeId'>): AccessGrant {
  return {
    id: overrides.id ?? `${overrides.roleKey}-${overrides.scopeId || 'platform'}`,
    userId: overrides.userId ?? 'user-1',
    permissions: overrides.permissions ?? [],
    status: overrides.status ?? 'active',
    userStatus: overrides.userStatus ?? 'active',
    ...overrides,
  };
}

describe('platform access decisions', () => {
  it('does not combine a write grant in one workspace with another workspace', () => {
    const grants = [grant({ roleKey: 'range_author', scopeType: 'workspace', scopeId: 'space-a' })];
    expect(hasPermission(grants, 'user-1', 'module.range.access', { type: 'workspace', id: 'space-a' })).toBe(true);
    expect(hasPermission(grants, 'user-1', 'module.range.access', { type: 'workspace', id: 'space-b' })).toBe(false);
  });

  it('keeps preset teacher permissions free of range authoring and role assignment', () => {
    expect(PRESET_ROLES.teacher.permissions).not.toContain('module.range.access');
    expect(PRESET_ROLES.teacher.permissions).not.toContain('iam.role.assign');
    expect(customizablePermissions(['iam.role.assign', 'platform.settings.manage', 'teaching.class.read'])).toEqual(['teaching.class.read']);
  });

  it('accepts scoped teaching roles and resolves class permissions only against their stored workspace', () => {
    const grants = [grant({ roleKey: 'teacher', scopeType: 'workspace', scopeId: 'space-a' }),
      grant({ roleKey: 'custom-reader', permissions: ['teaching.class.read'], scopeType: 'workspace', scopeId: 'space-b' })];
    expect(compatibleRoleScope('teacher', true, [], 'workspace', 'space-a')).toBe(true);
    expect(compatibleRoleScope('custom-reader', false, ['teaching.class.read'], 'workspace', 'space-b')).toBe(true);
    expect(hasTeachingPermission(grants, 'user-1', 'teaching.class.manage', 'space-a', 'class-a')).toBe(true);
    expect(hasTeachingPermission(grants, 'user-1', 'teaching.class.manage', 'space-b', 'class-b')).toBe(false);
    expect(hasTeachingPermission(grants, 'user-1', 'teaching.class.read', 'space-b', 'class-b')).toBe(true);
    expect(hasPermission(grants, 'user-1', 'range.instance.create', { type: 'workspace', id: 'space-a' })).toBe(false);
  });

  it('exposes teaching billing only to a verified workspace grant or platform administrator', () => {
    const workspace = { type: 'workspace', id: 'space-a' } as const;
    const fee = grant({ roleKey: 'fee-reader', scopeType: 'workspace', scopeId: workspace.id, permissions: ['teaching.billing.read'] });
    expect(hasPermission([fee], fee.userId, 'teaching.billing.read', workspace)).toBe(true);
    expect(hasPermission([fee], fee.userId, 'teaching.billing.read', { ...workspace, id: 'space-b' })).toBe(false);
    expect(hasPermission([{ ...fee, scopeType: 'platform', scopeId: '' }], fee.userId, 'teaching.billing.read', workspace)).toBe(false);
    expect(hasPermission([{ ...fee, scopeType: 'class' }], fee.userId, 'teaching.billing.read', workspace)).toBe(false);
    expect(hasPermission([{ ...fee, status: 'revoked' }], fee.userId, 'teaching.billing.read', workspace)).toBe(false);
    expect(hasPermission([{ ...fee, roleKey: 'platform_admin' }], fee.userId, 'teaching.billing.read', workspace)).toBe(false);
    expect(hasPermission([{ ...fee, roleKey: 'platform_admin', scopeType: 'platform', scopeId: '' }], fee.userId, 'teaching.billing.read', workspace)).toBe(true);
    expect(modulesFor([fee], fee.userId)).toEqual([]);
    expect(modulesFor([fee], fee.userId, workspace.id)).toEqual(['teaching']);
    expect(modulesFor([fee], fee.userId, 'space-b')).toEqual([]);
  });

  it('makes teaching billing customizable only in a workspace', () => {
    const billing = ['teaching.billing.read'];
    expect(customizablePermissions(billing)).toEqual(billing);
    expect(compatibleRoleScope('fee-reader', false, billing, 'workspace', 'space-a')).toBe(true);
    expect(compatibleRoleScope('fee-reader', false, billing, 'class', 'class-a')).toBe(false);
    expect(compatibleRoleScope('fee-reader', false, billing, 'platform', '')).toBe(false);
    expect(compatibleRoleScope('operator', false, [...billing, 'range.instance.read_all'], 'workspace', 'space-a')).toBe(true);
    expect(compatibleRoleScope('operator', false, [...billing, 'range.instance.read_all', 'teaching.class.read'], 'workspace', 'space-a')).toBe(false);
    for (const role of [PRESET_ROLES.teacher, PRESET_ROLES.teaching_admin, PRESET_ROLES.range_author, PRESET_ROLES.learner]) {
      expect(role.permissions).not.toContain('teaching.billing.read');
    }
  });

  it('protects the last active platform administrator', () => {
    const grants = [grant({ id: 'only-admin', userId: 'admin', roleKey: 'platform_admin', scopeType: 'platform', scopeId: '' })];
    expect(assertCanRevoke(grants, 'only-admin')).toEqual({ ok: false, code: 'last_platform_admin' });
    const revoked = grant({ id: 'old', userId: 'other', roleKey: 'platform_admin', scopeType: 'platform', scopeId: '', status: 'revoked' });
    expect(assertCanRevoke([...grants, revoked], 'only-admin').ok).toBe(false);
    expect(assertCanRevoke([...grants, grant({ id: 'second', userId: 'other', roleKey: 'platform_admin', scopeType: 'platform', scopeId: '' })], 'only-admin').ok).toBe(true);
  });

  it('counts a verified staff administrator and excludes an otherwise active class-managed administrator', async () => {
    const issuer = 'https://fixture.example/realms/platform';
    const env = jest.replaceProperty(process, 'env', { ...process.env, OIDC_ISSUER: issuer, PLATFORM_RBAC_MODE: 'enforce' });
    const account = { status: 'active', oidcIssuer: issuer, oidcSubject: 'subject', accessBlockReasons: [], cloudWorkspaceId: 'space-a' };
    const candidates = [{
      ...account, id: 'mixed-admin', lifecycleType: 'class_managed',
      classEnrollments: [{ normalizedUsername: 'mixed-admin', class: {
        expiresAt: new Date(Date.now() + 60_000), cloudWorkspaceId: 'space-a', cloudWorkspace: { accountUid: 'fixture-account' },
      } }],
    }];
    const findMany = jest.fn(async ({ where }: { where: Prisma.PlatformUserWhereInput }) =>
      candidates.filter(user => where.lifecycleType === undefined || where.lifecycleType === user.lifecycleType));
    const tx = { platformUser: { findMany }, identityProvisioning: { findMany: async () => [] },
      teachingClass: { findMany: async () => [] } } as unknown as Prisma.TransactionClient;
    try {
      await expect(assertAuthorizationManagers(tx, true, [])).rejects.toThrow('必须保留至少一位有效的平台管理员');
      expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {
        lifecycleType: 'staff', roleAssignments: { some: { status: 'active', scopeType: 'platform', scopeId: '', role: { key: 'platform_admin' } } },
      } }));
      candidates.push({ ...account, id: 'staff-admin', lifecycleType: 'staff', classEnrollments: [] });
      await expect(assertAuthorizationManagers(tx, true, [])).resolves.toEqual([]);
    } finally {
      env.restore();
    }
  });

  it('maps legacy accounts without changing their home workspace or adding teacher access', () => {
    expect(planLegacyMigration({
      id: 'admin', status: 'active', dbRole: 'user', dbWorkspaceId: 'space-a', isPlatformManager: false,
      keycloak: { role: 'admin', workspaceIds: [] },
    })).toMatchObject({
      assignments: [{ roleKey: 'platform_admin', scopeType: 'platform', scopeId: '', source: 'keycloak' }],
      memberships: [{ cloudWorkspaceId: 'space-a' }],
    });
    expect(planLegacyMigration({
      id: 'author', status: 'active', dbRole: 'user', dbWorkspaceId: 'space-a', isPlatformManager: false,
      keycloak: { role: 'user', workspaceIds: ['space-a'] },
    }).assignments).toEqual([expect.objectContaining({ roleKey: 'range_author', scopeId: 'space-a' })]);
    const mismatch = planLegacyMigration({
      id: 'mismatch', status: 'active', dbRole: 'user', dbWorkspaceId: 'space-a', isPlatformManager: false,
      keycloak: { role: 'user', workspaceIds: ['space-b'] },
    });
    expect(mismatch.assignments).toEqual([]);
    expect(mismatch.reports).toEqual([{ userId: 'mismatch', code: 'workspace_mismatch' }]);
    expect(planLegacyMigration({
      id: 'disabled', status: 'disabled', dbRole: 'admin', dbWorkspaceId: null, isPlatformManager: true,
    })).toMatchObject({ assignments: [], reports: [{ code: 'disabled_kept' }] });
  });

  it('records a shadow difference without treating it as an allow', () => {
    const profile = { id: 'admin', role: 'admin' as const, status: 'active' as const, isPlatformManager: true, cloudWorkspaceId: null };
    const comparison = compareAccess(profile, [], 'platform.settings.manage', { type: 'platform' });
    expect(comparison).toMatchObject({ legacy: true, platform: false, match: false });
    expect(modulesFor([grant({ userId: 'learner', roleKey: 'learner', scopeType: 'platform', scopeId: '' })], 'learner')).toEqual(['assessment']);
  });
});
