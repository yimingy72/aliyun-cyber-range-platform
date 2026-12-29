import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';

import { CloudWorkspacesService } from '../src/admin/cloud-workspaces.service';
import { McpManagementService } from '../src/admin/mcp-management.service';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import { AuthorizationController } from '../src/authorization/authorization.controller';
import { type AccessGrant, CORE_PLATFORM_ADMIN_PERMISSIONS, defaultOverrideScope, hasPermission, isPlatformAdmin, modulesFor, permissionsForTarget } from '../src/authorization/platform-access';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { IdentityDirectoryTimeout, KeycloakAccountProvisioner } from '../src/identity/keycloak-account-provisioner';
import { PlatformAccountsService } from '../src/identity/platform-accounts.service';
import { auditDetails } from '../src/identity/platform-audit-view';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { canAccessMcpTool, getMcpToolCatalogEntry } from '@aliyun-cyber-range/scenario-runtime';
import { startFakeKeycloakServer } from './support/fake-keycloak-http-server';

const ISSUER = 'https://identity.example/realms/cyber-range';
const adminReq = (id = 'admin-1'): AuthenticatedPlatformRequest => {
  const user = { id, username: 'admin', role: 'admin', isPlatformManager: true, cloudWorkspaceId: null };
  return { headers: {}, requestId: 'req-1', adminUser: user, authContext: { user, source: 'web', oauthClientId: 'platform-web' } } as unknown as AuthenticatedPlatformRequest;
};
const roleRow = (key: string, name: string) => ({ id: `role-${key}`, key, name, description: '', preset: true, revision: 1, permissions: [] });

describe('Platform user permission overrides, rename, safe delete & directory HTTP contracts', () => {
  const originalEnv = { ...process.env };
  beforeEach(() => {
    Object.assign(process.env, {
      PLATFORM_RBAC_MODE: 'enforce', OIDC_ISSUER: ISSUER, KEYCLOAK_PROVISIONER_CLIENT_ID: 'provisioner',
      KEYCLOAK_PROVISIONER_CLIENT_SECRET: 'secret', OIDC_TOKEN_ENDPOINT: 'https://identity.example/token',
      KEYCLOAK_ADMIN_BASE_URL: 'https://identity.example', KEYCLOAK_REALM: 'cyber-range',
    });
  });
  afterEach(() => { process.env = { ...originalEnv }; jest.restoreAllMocks(); });

  it('computes effective = (union(rolePermissions) U grants) \\ denies across hasPermission, modulesFor, isPlatformAdmin & defaultOverrideScope', () => {
    const g = (extra: Partial<AccessGrant>): AccessGrant => ({ id: 'a1', userId: 'u1', roleKey: 'range_author', permissions: [], scopeType: 'workspace', scopeId: 'ws-1', status: 'active', userStatus: 'active', ...extra });
    const grants: AccessGrant[] = [
      g({ id: 'assign-1' }),
      g({ id: 'override:g1', roleKey: '__user_override_grant__', permissions: ['range.instance.read_all'], overrideEffect: 'grant' }),
      g({ id: 'override:d1', roleKey: '__user_override_deny__', permissions: ['range.instance.destroy'], scopeType: 'platform', scopeId: '', overrideEffect: 'deny' }),
    ];
    const ws = { type: 'workspace', id: 'ws-1' } as const;
    expect(hasPermission(grants, 'u1', 'range.image.read', ws)).toBe(true);
    expect(hasPermission(grants, 'u1', 'range.instance.read_all', ws)).toBe(true);
    expect(hasPermission(grants, 'u1', 'range.instance.destroy', ws)).toBe(false);
    expect(permissionsForTarget(grants, 'u1', ws).has('range.instance.read_all')).toBe(true);
    expect(permissionsForTarget(grants, 'u1', ws).has('range.instance.destroy')).toBe(false);
    expect(modulesFor(grants, 'u1')).toEqual(['workbench', 'range']);
    expect(modulesFor([...grants, g({ id: 'override:d2', roleKey: '__user_override_deny__', permissions: ['module.range.access'], scopeType: 'platform', scopeId: '', overrideEffect: 'deny' })], 'u1')).toEqual(['workbench']);
    expect(isPlatformAdmin([
      g({ id: 'a-admin', userId: 'admin-2', roleKey: 'platform_admin', scopeType: 'platform', scopeId: '' }),
      g({ id: 'override:d-admin', userId: 'admin-2', roleKey: '__user_override_deny__', permissions: ['iam.role.assign'], scopeType: 'platform', scopeId: '', overrideEffect: 'deny' }),
    ], 'admin-2', false, 'enforce')).toBe(false);
    expect(defaultOverrideScope('range.image.read', 'ws-1')).toEqual({ scopeType: 'workspace', scopeId: 'ws-1' });
    expect(defaultOverrideScope('platform.mcp.manage', 'ws-1')).toEqual({ scopeType: 'platform', scopeId: '' });
  });

  it('auto-enables editUsernameAllowed on Keycloak updateProfile and throws 409 on duplicate username', async () => {
    const prov = new KeycloakAccountProvisioner();
    let editEnabled = false; let currentUsername = 'old-name';
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input); const m = init?.method ?? 'GET';
      if (url.endsWith('/token')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 300 }), { status: 200 });
      if (url.endsWith('/admin/realms/cyber-range') && m === 'PUT') { if (JSON.parse(String(init?.body)).editUsernameAllowed) editEnabled = true; return new Response(null, { status: 204 }); }
      if (url.endsWith('/users/sub-1') && m === 'PUT') { const b = JSON.parse(String(init?.body)); if (b.username === 'taken-name') return new Response(JSON.stringify({ errorMessage: 'User exists' }), { status: 409 }); if (editEnabled && b.username) currentUsername = b.username; return new Response(null, { status: 204 }); }
      if (url.endsWith('/users/sub-1') && m === 'GET') return new Response(JSON.stringify({ id: 'sub-1', username: currentUsername, firstName: 'New Name', enabled: true }), { status: 200 });
      return new Response(null, { status: 404 });
    });
    await prov.updateProfile('sub-1', 'New Name', 'new-name');
    expect([editEnabled, currentUsername]).toEqual([true, 'new-name']);
    await expect(prov.updateProfile('sub-1', 'Name', 'taken-name')).rejects.toThrow(ConflictException);
  });

  it('enforces PlatformAccountsService rename, 503 sync failure, self/last-admin delete guards, sole-teacher takeover & list/detail consistency', async () => {
    const build = () => {
      const users = new Map<string, any>([
        ['admin-1', { id: 'admin-1', username: 'admin', loginUsername: 'admin', displayName: '管理员', status: 'active', lifecycleType: 'staff', cloudWorkspaceId: null, selectedCloudWorkspaceId: null, oidcIssuer: ISSUER, oidcSubject: 'sub-admin-1', accessBlockReasons: [], accountDeletedAt: null, identityProfileVersion: 1, identitySyncVersion: 1, credentialVersion: 1, identityActiveOperationId: null, classEnrollments: [], classTeacherSeats: [], permissionOverrides: [], roleAssignments: [{ id: 'ra-admin-1', userId: 'admin-1', roleId: 'role-platform_admin', scopeType: 'platform', scopeId: '', status: 'active', role: roleRow('platform_admin', '平台管理员') }] }],
        ['staff-2', { id: 'staff-2', username: 'yym', loginUsername: 'yym', displayName: '杨老师', status: 'active', lifecycleType: 'staff', cloudWorkspaceId: 'ws-1', selectedCloudWorkspaceId: null, oidcIssuer: ISSUER, oidcSubject: 'sub-staff-2', accessBlockReasons: [], accountDeletedAt: null, identityProfileVersion: 2, identitySyncVersion: 2, credentialVersion: 1, identityActiveOperationId: null, classEnrollments: [], classTeacherSeats: [], permissionOverrides: [], roleAssignments: [{ id: 'ra-staff-2', userId: 'staff-2', roleId: 'role-range_author', scopeType: 'workspace', scopeId: 'ws-1', status: 'active', role: roleRow('range_author', '靶场制作者') }] }],
      ]);
      const ops = new Map<string, any>(); const audits: any[] = []; const revoked: string[] = [];
      const counts = { overrides: 0, teachers: 0, memberships: 0, logins: 0, creds: 0 };
      const matchText = (a: string | null | undefined, c: any) => !c ? true : typeof c === 'string' ? a === c : c.mode === 'insensitive' ? (a ?? '').toLowerCase() === c.equals.toLowerCase() : a === c.equals;
      const tx: any = {
        $executeRaw: jest.fn(async () => 0),
        platformUser: {
          findUnique: jest.fn(async ({ where }: any) => users.get(where.id) ?? null),
          findUniqueOrThrow: jest.fn(async ({ where }: any) => { const u = users.get(where.id); if (!u) throw new Error('not found'); return u; }),
          findFirst: jest.fn(async ({ where }: any) => [...users.values()].find((u) => !(where.id?.not && u.id === where.id.not) && !(typeof where.id === 'string' && u.id !== where.id) && matchText(u.loginUsername, where.loginUsername) && matchText(u.username, where.username) && (!where.cloudWorkspaceId || u.cloudWorkspaceId === where.cloudWorkspaceId)) ?? null),
          findMany: jest.fn(async ({ where }: any) => [...users.values()].filter((u) => (!where?.lifecycleType || u.lifecycleType === where.lifecycleType) && (!where?.roleAssignments?.some?.role?.key || u.roleAssignments.some((a: any) => a.status === 'active' && a.role.key === where.roleAssignments.some.role.key)))),
          count: jest.fn(async ({ where }: any) => (users.has(where?.id) ? 1 : 0)),
          update: jest.fn(async ({ where, data }: any) => { const next = { ...users.get(where.id) }; for (const [k, v] of Object.entries(data)) next[k] = v && typeof v === 'object' && 'increment' in (v as any) ? (next[k] ?? 0) + (v as any).increment : v; users.set(where.id, next); return next; }),
          updateMany: jest.fn(async ({ where, data }: any) => { const u = users.get(where.id); if (!u) return { count: 0 }; users.set(where.id, { ...u, ...data }); return { count: 1 }; }),
        },
        identityProvisioning: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
        classIdentityOperation: { count: jest.fn(async () => 0) },
        identityAccountOperation: {
          findUnique: jest.fn(async ({ where }: any) => ops.get(where.id) ?? null), findUniqueOrThrow: jest.fn(async ({ where }: any) => ops.get(where.id)),
          findFirst: jest.fn(async () => null), findMany: jest.fn(async () => [...ops.values()]), count: jest.fn(async () => 0),
          create: jest.fn(async ({ data }: any) => { const op = { state: 'queued', stage: 'intent', errorCode: null, executionToken: null, leaseExpiresAt: null, createdAt: new Date(), updatedAt: new Date(), ...data }; ops.set(op.id, op); return op; }),
          update: jest.fn(async ({ where, data }: any) => { const op = { ...ops.get(where.id), ...data, updatedAt: new Date() }; ops.set(where.id, op); return op; }),
          updateMany: jest.fn(async ({ where, data }: any) => { if (where.targetUserId) { counts.creds += 1; return { count: 1 }; } const op = ops.get(where.id); if (!op) return { count: 0 }; ops.set(where.id, { ...op, ...data, updatedAt: new Date() }); return { count: 1 }; }),
        },
        userRoleAssignment: {
          findMany: jest.fn(async ({ where }: any) => { const u = where?.userId ? users.get(where.userId) : null; return u ? u.roleAssignments.map((a: any) => ({ ...a, user: { status: u.status } })) : []; }),
          updateMany: jest.fn(async ({ where }: any) => { const u = users.get(where.userId); if (u) u.roleAssignments = u.roleAssignments.map((a: any) => { revoked.push(a.id); return { ...a, status: 'revoked' }; }); return { count: 1 }; }),
        },
        userPermissionOverride: { findMany: jest.fn(async () => []), deleteMany: jest.fn(async () => { counts.overrides += 1; return { count: 1 }; }) },
        platformRole: { updateMany: jest.fn(async () => ({ count: 1 })) },
        classTeacher: { deleteMany: jest.fn(async () => { counts.teachers += 1; return { count: 1 }; }) },
        workspaceMembership: { deleteMany: jest.fn(async () => { counts.memberships += 1; return { count: 1 }; }) },
        learnerLoginContext: { deleteMany: jest.fn(async () => { counts.logins += 1; return { count: 1 }; }) },
        teachingClass: { findMany: jest.fn(async () => []) },
        platformAuditEvent: { create: jest.fn(async ({ data }: any) => { audits.push(data); return data; }), findMany: jest.fn(async () => []) },
        $transaction: jest.fn(async (fn: any) => fn(tx)),
      };
      const directory = { updateProfile: jest.fn(async () => undefined), logout: jest.fn(async () => undefined), deleteUser: jest.fn(async () => undefined) } as unknown as KeycloakAccountProvisioner;
      return { service: new PlatformAccountsService(tx, new PlatformAccessService(tx), directory), users, audits, directory, tx, revoked, counts };
    };

    const h = build();
    await expect(h.service.update(adminReq(), 'staff-2', { username: 'bad name!', displayName: '杨老师', expectedVersion: 2 })).rejects.toThrow(BadRequestException);
    await expect(h.service.update(adminReq(), 'staff-2', { username: 'admin', displayName: '杨老师', expectedVersion: 2 })).rejects.toThrow(ConflictException);
    await expect(h.service.update(adminReq(), 'staff-2', { username: 'ADMIN', displayName: '杨老师', expectedVersion: 2 })).rejects.toThrow(ConflictException);

    const renamed = await h.service.update(adminReq(), 'staff-2', { operationId: 'op-rename-001', username: 'Yym_New', displayName: '杨新名', expectedVersion: 2 });
    expect(h.directory.updateProfile).toHaveBeenCalledWith('sub-staff-2', '杨新名', 'yym_new');
    expect((renamed as { loginUsername?: string }).loginUsername).toBe('yym_new');
    expect(h.audits.find((a) => a.action === 'platform_account_profile')?.changes).toMatchObject({ before: { username: 'yym', displayName: '杨老师' }, after: { username: 'yym_new', displayName: '杨新名' } });

    const h503 = build();
    (h503.directory.updateProfile as jest.Mock).mockRejectedValueOnce(new ServiceUnavailableException('Keycloak 503'));
    await expect(h503.service.update(adminReq(), 'staff-2', { operationId: 'op-rename-503', username: 'yym_503', displayName: '杨新名', expectedVersion: 2 })).rejects.toThrow(ServiceUnavailableException);

    // Self-delete, last-admin delete, sole-teacher takeover ordering & cleanup
    const hDel = build();
    await expect(hDel.service.remove(adminReq('admin-1'), 'admin-1')).rejects.toThrow(ConflictException);
    hDel.users.set('admin-2', { ...hDel.users.get('admin-1'), id: 'admin-2', loginUsername: 'admin2', username: 'admin2', oidcSubject: 'sub-admin-2', roleAssignments: [{ id: 'ra-a2', userId: 'admin-2', roleId: 'role-platform_admin', scopeType: 'platform', scopeId: '', status: 'active', role: roleRow('platform_admin', '平台管理员') }] });
    const origFindMany = hDel.tx.platformUser.findMany;
    hDel.tx.platformUser.findMany = jest.fn(async () => [hDel.users.get('admin-2')]);
    await expect(hDel.service.remove(adminReq('admin-1'), 'admin-2')).rejects.toThrow('必须保留至少一位有效的平台管理员');
    expect(hDel.directory.deleteUser).not.toHaveBeenCalled();
    hDel.tx.platformUser.findMany = origFindMany;

    const callOrder: string[] = []; let teacherPresent = true;
    hDel.tx.teachingClass.findMany = jest.fn(async () => { callOrder.push('findMany'); return teacherPresent ? [{ id: 'cls-sole', name: '渗透一班', cloudWorkspaceId: 'ws-1', deletedAt: null, teachers: [{ user: { ...hDel.users.get('staff-2'), workspaceMemberships: [{ cloudWorkspaceId: 'ws-1' }] } }] }] : []; });
    hDel.tx.teachingClass.update = jest.fn(async ({ where, data }: any) => { callOrder.push(`update:${where.id}:${data.takeoverRequired}`); return { id: where.id, ...data }; });
    hDel.tx.classTeacher.deleteMany = jest.fn(async () => { callOrder.push('deleteMany'); teacherPresent = false; hDel.counts.teachers += 1; return { count: 1 }; });
    expect(await hDel.service.remove(adminReq('admin-1'), 'staff-2')).toEqual({ id: 'staff-2', deleted: true });
    expect(hDel.directory.logout).toHaveBeenCalledWith('sub-staff-2');
    expect(hDel.directory.deleteUser).toHaveBeenCalledWith('sub-staff-2');
    expect(hDel.users.get('staff-2')).toMatchObject({ status: 'disabled', accountDeletedAt: expect.any(Date), accessBlockReasons: expect.arrayContaining(['account_deleted']) });
    expect(callOrder).toEqual(['findMany', 'update:cls-sole:true', 'deleteMany']);
    expect(hDel.revoked).toEqual(['ra-staff-2']);
    expect(hDel.counts).toEqual({ overrides: 1, teachers: 1, memberships: 1, logins: 1, creds: 1 });
    expect(hDel.audits.find((a) => a.action === 'platform_account_delete')?.changes?.affectedClasses).toEqual([{ id: 'cls-sole', name: '渗透一班' }]);

    // List/detail consistency for null-workspace admin with class teacher assignments
    const hList = build();
    const cls = { id: 'cls-1', name: '渗透一班', code: 'C01', cloudWorkspaceId: 'ws-1', deletedAt: null, expiresAt: null };
    hList.users.get('admin-1').classTeacherSeats = [{ classId: 'cls-1', userId: 'admin-1', class: cls }];
    hList.users.get('admin-1').roleAssignments.push({ id: 'ra-at', userId: 'admin-1', roleId: 'role-teacher', scopeType: 'class', scopeId: 'cls-1', status: 'active', role: roleRow('teacher', '老师') });
    hList.tx.cloudWorkspace = { findFirst: jest.fn(async () => ({ id: 'ws-1' })), findUnique: jest.fn(async () => ({ id: 'ws-1', archivedAt: null })) };
    hList.tx.teachingClass.findMany = jest.fn(async () => [cls]);
    const listed = await hList.service.list(adminReq('admin-1'), { view: 'platform', workspaceId: 'ws-1' });
    const detailed = await hList.service.detail(adminReq('admin-1'), 'admin-1', { view: 'directory', workspaceId: 'ws-1' });
    expect(listed.items.find((i: any) => i.id === 'admin-1')!.assignments.map((a: any) => a.roleKey)).toEqual(['platform_admin', 'teacher']);
    expect(detailed.assignments.map((a: any) => a.roleKey)).toEqual(['platform_admin', 'teacher']);
  });

  it('enforces AuthorizationController self-lockout, privilege-escalation, lifecycle/workspace boundaries, override save & role count parity', async () => {
    const buildCtrl = (actorDenies: string[] = []) => {
      const users = new Map<string, any>([
        ['admin-1', { id: 'admin-1', loginUsername: 'admin', status: 'active', lifecycleType: 'staff', cloudWorkspaceId: null, selectedCloudWorkspaceId: null, oidcIssuer: ISSUER, oidcSubject: 'sub-admin-1', accessBlockReasons: [], accountDeletedAt: null, classEnrollments: [], roleAssignments: [{ id: 'ra-1', userId: 'admin-1', roleId: 'role-platform_admin', scopeType: 'platform', scopeId: '', status: 'active', role: roleRow('platform_admin', '平台管理员') }], permissionOverrides: actorDenies.map((p, i) => ({ id: `ov-${i}`, userId: 'admin-1', permission: p, effect: 'deny', scopeType: 'platform', scopeId: '' })) }],
        ['staff-2', { id: 'staff-2', loginUsername: 'yym', status: 'active', lifecycleType: 'staff', cloudWorkspaceId: 'ws-1', selectedCloudWorkspaceId: null, oidcIssuer: ISSUER, oidcSubject: 'sub-staff-2', accessBlockReasons: [], accountDeletedAt: null, classEnrollments: [], roleAssignments: [], permissionOverrides: [] }],
      ]);
      const tx: any = {
        $executeRaw: jest.fn(async () => 0),
        platformUser: { findUnique: jest.fn(async ({ where }: any) => users.get(where.id) ?? null), findUniqueOrThrow: jest.fn(async ({ where }: any) => users.get(where.id)), findMany: jest.fn(async () => [...users.values()].filter((u) => u.roleAssignments.some((a: any) => a.status === 'active' && a.role.key === 'platform_admin'))), count: jest.fn(async () => 1) },
        identityProvisioning: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
        identityAccountOperation: { count: jest.fn(async () => 0) },
        userRoleAssignment: { findMany: jest.fn(async ({ where }: any) => { const u = users.get(where.userId); return u ? u.roleAssignments.map((a: any) => ({ ...a, user: { status: u.status } })) : []; }), groupBy: jest.fn(async () => []), update: jest.fn(async () => ({})), upsert: jest.fn(async () => ({})) },
        userPermissionOverride: {
          findMany: jest.fn(async ({ where }: any) => { const u = users.get(where.userId); return u ? u.permissionOverrides.map((o: any) => ({ ...o, user: { status: u.status } })) : []; }),
          deleteMany: jest.fn(async ({ where }: any) => { const u = users.get(where.userId); if (u) u.permissionOverrides = []; return { count: 0 }; }),
          createMany: jest.fn(async ({ data }: any) => { const u = users.get(data[0].userId); if (u) u.permissionOverrides = data.map((d: any, i: number) => ({ id: `new-${i}`, ...d })); return { count: data.length }; }),
        },
        platformRole: { findMany: jest.fn(async () => [{ ...roleRow('platform_admin', '平台管理员'), _count: { assignments: 1 } }, { ...roleRow('range_author', '靶场制作者'), _count: { assignments: 0 } }]), findUnique: jest.fn(async () => roleRow('range_author', '靶场制作者')), updateMany: jest.fn(async () => ({ count: 1 })) },
        cloudWorkspace: { findUnique: jest.fn(async () => ({ id: 'ws-1', archivedAt: null })) },
        workspaceMembership: { upsert: jest.fn(async () => ({})) },
        teachingClass: { findMany: jest.fn(async () => []) },
        platformAuditEvent: { create: jest.fn(async ({ data }: any) => data) },
        $transaction: jest.fn(async (fn: any) => fn(tx)),
      };
      const access = new PlatformAccessService(tx);
      jest.spyOn(access, 'ensurePresetRoles').mockResolvedValue(undefined);
      return { ctrl: new AuthorizationController(access, tx), users };
    };

    const { ctrl, users } = buildCtrl();
    expect(CORE_PLATFORM_ADMIN_PERMISSIONS).toContain('platform.settings.manage');
    await expect(ctrl.updateAccountAccess(adminReq(), 'admin-1', { roles: [] })).rejects.toThrow(ConflictException);
    await expect(ctrl.updateAccountAccess(adminReq(), 'admin-1', { permissionOverrides: [{ permission: 'iam.role.assign', effect: 'deny' }] })).rejects.toThrow(ConflictException);
    await expect(ctrl.updateAccountAccess(adminReq(), 'admin-1', { permissionOverrides: [{ permission: 'platform.settings.manage', effect: 'deny' }] })).rejects.toThrow(ConflictException);

    // Escalation blocks (direct grant, clearing own deny, clearing other's deny, role assign)
    await expect(buildCtrl(['range.image.delete']).ctrl.updateAccountAccess(adminReq(), 'staff-2', { permissionOverrides: [{ permission: 'range.image.delete', effect: 'grant' }] })).rejects.toThrow(ForbiddenException);
    await expect(buildCtrl(['range.image.delete']).ctrl.updateAccountAccess(adminReq(), 'admin-1', { permissionOverrides: [] })).rejects.toThrow(ForbiddenException);
    const esc3 = buildCtrl(['range.image.delete']);
    esc3.users.get('staff-2').roleAssignments = [{ id: 'ra-2', userId: 'staff-2', roleId: 'role-range_author', scopeType: 'workspace', scopeId: 'ws-1', status: 'active', role: roleRow('range_author', '靶场制作者') }];
    esc3.users.get('staff-2').permissionOverrides = [{ id: 'ov-s2', userId: 'staff-2', permission: 'range.image.delete', effect: 'deny', scopeType: 'platform', scopeId: '' }];
    await expect(esc3.ctrl.updateAccountAccess(adminReq(), 'staff-2', { permissionOverrides: [] })).rejects.toThrow(ForbiddenException);
    await expect(buildCtrl(['range.image.delete']).ctrl.assign(adminReq(), { userId: 'staff-2', roleKey: 'range_author', scopeType: 'workspace', scopeId: 'ws-1' })).rejects.toThrow(ForbiddenException);

    // Lifecycle & null-workspace boundaries + valid override save + roles/permissions parity
    users.set('learner-1', { id: 'learner-1', loginUsername: 'stu1', status: 'active', lifecycleType: 'class_managed', cloudWorkspaceId: 'ws-1', selectedCloudWorkspaceId: null, oidcIssuer: ISSUER, oidcSubject: 'sub-l1', accessBlockReasons: [], accountDeletedAt: null, classEnrollments: [], roleAssignments: [], permissionOverrides: [] });
    users.set('staff-unbound', { id: 'staff-unbound', loginUsername: 'unbound', status: 'active', lifecycleType: 'staff', cloudWorkspaceId: null, selectedCloudWorkspaceId: null, oidcIssuer: ISSUER, oidcSubject: 'sub-u', accessBlockReasons: [], accountDeletedAt: null, classEnrollments: [], roleAssignments: [], permissionOverrides: [] });
    await expect(ctrl.updateAccountAccess(adminReq(), 'staff-2', { permissionOverrides: [{ permission: 'learning.task.participate', effect: 'grant' }] })).rejects.toThrow(ConflictException);
    await expect(ctrl.updateAccountAccess(adminReq(), 'learner-1', { permissionOverrides: [{ permission: 'range.image.read', effect: 'grant' }] })).rejects.toThrow(ConflictException);
    await expect(ctrl.updateAccountAccess(adminReq(), 'staff-unbound', { permissionOverrides: [{ permission: 'range.image.read', effect: 'grant' }] })).rejects.toThrow(ConflictException);

    const saved = await ctrl.updateAccountAccess(adminReq(), 'staff-2', { permissionOverrides: [{ permission: 'range.image.read', effect: 'grant' }] });
    expect(saved.effectivePermissions).toContain('range.image.read');
    expect(users.get('staff-2').permissionOverrides).toEqual([expect.objectContaining({ permission: 'range.image.read', effect: 'grant', scopeType: 'workspace', scopeId: 'ws-1' })]);

    const [roles, perms] = await Promise.all([ctrl.roles(adminReq(), {}), ctrl.permissions(adminReq())]);
    expect((roles as any[])[0].permissions).not.toContain('teaching.grade.publish');
    expect((roles as any[])[0].permissions.length).toBe(perms.length);
  });

  it('honors UserPermissionOverride across CloudWorkspaces, MCP, teachingScope, authorizedClassScope & auditDetails', async () => {
    const overrides = new Map<string, any[]>();
    const assignments = new Map<string, any[]>([
      ['admin-1', [{ id: 'ra-a1', userId: 'admin-1', roleId: 'role-platform_admin', scopeType: 'platform', scopeId: '', status: 'active', role: roleRow('platform_admin', '平台管理员'), user: { status: 'active' } }]],
      ['user-1', [{ id: 'ra-u1', userId: 'user-1', roleId: 'role-teacher', scopeType: 'workspace', scopeId: 'ws-1', status: 'active', role: roleRow('teacher', '老师'), user: { status: 'active' } }]],
    ]);
    const prisma: any = {
      platformUser: { findUnique: jest.fn(async ({ where }: any) => ({ id: where.id, status: 'active', lifecycleType: 'staff', cloudWorkspaceId: where.id === 'user-1' ? 'ws-1' : null, selectedCloudWorkspaceId: 'ws-1', oidcIssuer: ISSUER, oidcSubject: `sub-${where.id}`, accessBlockReasons: [], accountDeletedAt: null, classEnrollments: [] })) },
      userRoleAssignment: { findMany: jest.fn(async ({ where }: any) => assignments.get(where.userId) ?? []) },
      userPermissionOverride: { findMany: jest.fn(async ({ where }: any) => overrides.get(where.userId) ?? []) },
      cloudWorkspace: { findMany: jest.fn(async () => []), findUnique: jest.fn(async () => ({ id: 'ws-1', provider: 'alibaba_cloud', accountUid: 'uid-1', displayName: '空间一', isReadOnly: false, archivedAt: null, activeCloudAccountContextId: 'ctx-1' })) },
      cloudAccountContext: { findMany: jest.fn(async () => [{ id: 'ctx-1', cloudWorkspaceId: 'ws-1', provider: 'alibaba_cloud', accountUid: 'uid-1', displayName: '默认', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-a', imageImportBucket: '', providerConfig: null, status: 'ready', bucketStatus: 'ready', lastVerifiedAt: null }]) },
      identityProvisioning: { findFirst: jest.fn(async () => null) },
      workspaceMembership: { findUnique: jest.fn(async () => null) },
    };
    const access = new PlatformAccessService(prisma);
    const workspaces = new CloudWorkspacesService(prisma, undefined, access);
    const admin = { id: 'admin-1', username: 'admin', role: 'admin' as const, isPlatformManager: true, cloudWorkspaceId: null };

    overrides.set('admin-1', [{ id: 'ov1', userId: 'admin-1', permission: 'platform.settings.manage', effect: 'deny', scopeType: 'platform', scopeId: '', user: { status: 'active' } }]);
    await expect(workspaces.list(admin)).rejects.toThrow(ForbiddenException);
    overrides.set('admin-1', [{ id: 'ov2', userId: 'admin-1', permission: 'module.range.access', effect: 'deny', scopeType: 'platform', scopeId: '', user: { status: 'active' } }]);
    expect(await workspaces.current(admin, 'ws-1')).toMatchObject({ contexts: [], capabilities: { provisioning: false } });
    overrides.set('user-1', [{ id: 'ov3', userId: 'user-1', permission: 'module.range.access', effect: 'grant', scopeType: 'workspace', scopeId: 'ws-1', user: { status: 'active' } }]);
    expect((await workspaces.current({ id: 'user-1', username: 'teacher', role: 'user', isPlatformManager: false, cloudWorkspaceId: 'ws-1' }, 'ws-1'))?.capabilities.provisioning).toBe(true);

    // MCP + teachingScope + authorizedClassScope + auditDetails
    const tool = getMcpToolCatalogEntry('range_template_list')!;
    expect(canAccessMcpTool(tool, { rbacMode: 'enforce', isPlatformManager: true, permissions: ['module.workbench.access'] })).toBe(false);
    expect(canAccessMcpTool(tool, { rbacMode: 'enforce', isPlatformManager: true, permissions: [...tool.requiredPermissions] })).toBe(true);
    const mcpCfg = await new McpManagementService(
      { mcpRuntimeConfig: { findUnique: jest.fn(async () => null) }, platformUser: { findUnique: jest.fn(async () => ({ id: 'admin-1', displayName: '管理员', loginUsername: 'admin', username: 'admin' })) } } as any,
      { summarize: jest.fn(async () => ({ rbacMode: 'enforce', roles: [{ id: 'r1', name: '平台管理员' }], permissions: ['module.workbench.access', 'platform.mcp.use'], permissionGrants: [{ scopeType: 'platform', scopeId: '', permissions: ['module.workbench.access', 'platform.mcp.use'] }] })), platformAdmin: jest.fn(async () => true) } as any,
    ).getConfig(adminReq(), async () => ({ reachable: true, ok: true, mcpEnabled: true, error: null, checkedAt: new Date().toISOString() }));
    expect(mcpCfg.canManage).toBe(false);

    overrides.set('admin-1', [{ id: 'ov4', userId: 'admin-1', permission: 'teaching.class.manage', effect: 'deny', scopeType: 'platform', scopeId: '', user: { status: 'active' } }]);
    const scope = await access.teachingScope({ id: 'admin-1', role: 'admin', isPlatformManager: true }, 'ws-1');
    expect(scope.allows('teaching.class.manage', 'cls-1')).toBe(false);
    expect(scope.allows('teaching.class.read', 'cls-1')).toBe(true);

    const clsSvc = new TeachingClassService({} as never, { teachingScope: jest.fn().mockResolvedValue({ allows: (p: string, c?: string) => p === 'teaching.paper.read' && c === 'class-1', member: true, platformAdmin: false, workspaceWide: false, userStatus: 'active', userWorkspaceId: 'ws-1', grants: [{ scopeType: 'class', scopeId: 'class-1', permissions: ['teaching.paper.read'], effect: 'allow' }, { scopeType: 'class', scopeId: 'class-2', permissions: ['teaching.paper.read'], effect: 'allow' }] }) } as never);
    jest.spyOn(clsSvc as never, 'workspace' as never).mockResolvedValue({ id: 'ws-1' } as never);
    expect((await clsSvc.authorizedClassScope({ id: 'teacher-1', role: 'user' } as never, 'ws-1', ['teaching.paper.read'], false, {} as never)).where.AND).toEqual([{ id: { in: ['class-1'] } }]);
    const denyCls = new TeachingClassService({} as never, { teachingScope: jest.fn().mockResolvedValue({ allows: () => false, member: true, platformAdmin: false, workspaceWide: false, userStatus: 'active', userWorkspaceId: 'ws-1', grants: [{ scopeType: 'class', scopeId: 'class-1', permissions: ['teaching.paper.read'], effect: 'allow' }] }) } as never);
    jest.spyOn(denyCls as never, 'workspace' as never).mockResolvedValue({ id: 'ws-1' } as never);
    await expect(denyCls.authorizedClassScope({ id: 'teacher-1', role: 'user' } as never, 'ws-1', ['teaching.paper.read'], false, {} as never)).rejects.toThrow(ForbiddenException);

    expect(auditDetails({ userId: 'staff-2', before: { roles: [{ roleKey: 'teacher', scopeType: 'workspace', scopeId: 'ws-1' }], permissionOverrides: [] }, after: { roles: [{ roleKey: 'teacher', scopeType: 'workspace', scopeId: 'ws-1' }, { roleKey: 'range_author', scopeType: 'workspace', scopeId: 'ws-1' }], permissionOverrides: [{ permission: 'range.image.read', effect: 'grant' }, { permission: 'invalid.perm', effect: 'grant' }] } }, 'platform_account')).toEqual({
      before: { roles: [{ roleKey: 'teacher', scopeType: 'workspace' }], permissionOverrides: [] },
      after: { roles: [{ roleKey: 'teacher', scopeType: 'workspace' }, { roleKey: 'range_author', scopeType: 'workspace' }], permissionOverrides: [{ permission: 'range.image.read', effect: 'grant' }] },
    });
  });

  it('enforces R0.4 deletion/protection & R1.2 creation HTTP fault boundaries against fake Keycloak server', async () => {
    const subject = 'frozen/subject +中文';
    const identityPath = `/admin/realms/r04/users/${encodeURIComponent(subject)}`;
    let identityStatus = 200; let deleteStatus = 204; let malformedMappings = false; let emptyClients = false; let inheritedAdmin = false;
    let createStatus = 201; let location: string | undefined = '/admin/realms/r04/users/frozen-subject'; let disconnectAfterCreate = false;
    let identity: Record<string, unknown> = { id: subject, username: 'ordinary-learner', firstName: '学员', enabled: true };
    const creations: Array<Record<string, unknown>> = [];

    const kc = await startFakeKeycloakServer({
      realm: 'r04',
      async customHandler(req, res, { calls, reply, readBody }) {
        const p = req.url ?? '/';
        calls.push({ method: req.method ?? 'GET', path: p });
        if (p === '/token') { reply(200, { access_token: 'synthetic-directory-only', expires_in: 120 }); return true; }
        if (p === identityPath && req.method === 'DELETE') { reply(deleteStatus); return true; }
        if (p === identityPath && req.method === 'GET') { reply(identityStatus, identityStatus === 200 ? identity : { error: 'synthetic-directory-error' }); return true; }
        if (p.includes('/role-mappings')) {
          if (malformedMappings) reply(200, { unexpected: 'mapping-shape' });
          else if (p.endsWith('/clients/realm-management-id/composite')) reply(200, inheritedAdmin ? [{ id: 'inherited-user-manager', name: 'manage-users', clientRole: true, containerId: 'realm-management-id' }] : []);
          else reply(200, p.endsWith('/role-mappings') ? { realmMappings: [], clientMappings: {} } : []);
          return true;
        }
        if (p.startsWith('/admin/realms/r04/clients')) { reply(200, emptyClients ? [] : [{ id: 'realm-management-id', clientId: 'realm-management' }]); return true; }
        if (req.method === 'POST' && p === '/admin/realms/r04/users') {
          creations.push(JSON.parse(await readBody()));
          if (disconnectAfterCreate) { req.socket.destroy(); return true; }
          if (location !== undefined) res.setHeader('Location', location);
          reply(createStatus, { detail: 'directory-private-error-details' });
          return true;
        }
        return false;
      },
    });
    try {
      Object.assign(process.env, { KEYCLOAK_PROVISIONER_CLIENT_ID: 'r04-provisioner', KEYCLOAK_PROVISIONER_CLIENT_SECRET: 'synthetic-directory-secret', OIDC_UNIFIED_CLIENT_ID: 'web-client', OIDC_TOKEN_ENDPOINT: kc.tokenUrl, KEYCLOAK_ADMIN_BASE_URL: kc.baseUrl, KEYCLOAK_REALM: 'r04' });
      const dir = () => new KeycloakAccountProvisioner();

      await dir().deleteUser(subject);
      identityStatus = 404;
      await expect(dir().getUser(subject)).rejects.toBeInstanceOf(NotFoundException);
      deleteStatus = 404;
      await expect(dir().deleteUser(subject)).resolves.toBeUndefined();
      for (const s of [401, 403, 500]) {
        identityStatus = s;
        const e = await dir().getUser(subject).catch((v) => v);
        expect(e).toBeInstanceOf(ServiceUnavailableException);
        expect(String(e)).not.toMatch(/synthetic-directory-(secret|only|error)/);
        deleteStatus = s;
        await expect(dir().deleteUser(subject)).rejects.toBeInstanceOf(ServiceUnavailableException);
      }

      identityStatus = 200;
      identity = { id: subject, username: 'svc', firstName: 'svc', enabled: true, serviceAccountClientId: 'automation-client' };
      expect(await dir().learnerIdentity(subject)).toMatchObject({ protectedIdentity: true });
      identity = { id: subject, username: 'ordinary', firstName: '学员', enabled: true };
      inheritedAdmin = true;
      expect(await dir().learnerIdentity(subject)).toMatchObject({ protectedIdentity: true });
      inheritedAdmin = false; malformedMappings = true;
      await expect(dir().learnerIdentity(subject)).rejects.toBeInstanceOf(ServiceUnavailableException);
      malformedMappings = false; emptyClients = true;
      await expect(dir().learnerIdentity(subject)).rejects.toBeInstanceOf(ServiceUnavailableException);

      // R1.2 createUser Unicode credential, 400/409/401/403/503, missing Location & disconnect timeout
      const input = { username: 'stable-technical-account', displayName: '中文学员', temporaryPassword: '=中文🔐  +密碼\t123!' };
      expect(await dir().createUser(input)).toEqual({ id: 'frozen-subject' });
      expect(creations[0]).toEqual({ username: input.username, enabled: true, firstName: input.displayName, requiredActions: [], credentials: [{ type: 'password', value: input.temporaryPassword, temporary: false }] });
      for (const s of [400, 409]) { createStatus = s; await expect(dir().createUser(input)).rejects.toBeInstanceOf(s === 400 ? BadRequestException : ConflictException); }
      for (const s of [401, 403, 503]) { createStatus = s; const e = await dir().createUser(input).catch((v) => v); expect(e).toBeInstanceOf(ServiceUnavailableException); expect(String(e)).not.toMatch(/directory-private|synthetic-directory|中文🔐/); }
      createStatus = 201; location = undefined;
      await expect(dir().createUser(input)).rejects.toBeInstanceOf(ServiceUnavailableException);
      disconnectAfterCreate = true;
      await expect(dir().createUser(input)).rejects.toBeInstanceOf(IdentityDirectoryTimeout);
    } finally {
      await kc.close();
    }
  });
});
