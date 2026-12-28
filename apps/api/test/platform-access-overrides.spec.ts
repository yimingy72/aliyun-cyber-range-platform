import { CloudWorkspacesService } from '../src/admin/cloud-workspaces.service';
import { McpManagementService } from '../src/admin/mcp-management.service';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import { AuthorizationController } from '../src/authorization/authorization.controller';
import { type AccessGrant, CORE_PLATFORM_ADMIN_PERMISSIONS, defaultOverrideScope, hasPermission, isPlatformAdmin, modulesFor, permissionsForTarget } from '../src/authorization/platform-access';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { IdentityDirectoryTimeout, KeycloakAccountProvisioner } from '../src/identity/keycloak-account-provisioner';
import { PlatformAccountsService } from '../src/identity/platform-accounts.service';
import { auditDetails } from '../src/identity/platform-audit-view';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { canAccessMcpTool, getMcpToolCatalogEntry } from '@aliyun-cyber-range/scenario-runtime';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

describe('platform-users-roles-ux', () => {
const ISSUER = 'https://identity.example/realms/cyber-range';

function adminReq(id = 'admin-1'): AuthenticatedPlatformRequest {
  return {
    headers: {},
    requestId: 'req-1',
    adminUser: { id, username: 'admin', role: 'admin', isPlatformManager: true, cloudWorkspaceId: null },
    authContext: { user: { id, username: 'admin', role: 'admin', isPlatformManager: true, cloudWorkspaceId: null }, source: 'web', oauthClientId: 'platform-web' },
  } as unknown as AuthenticatedPlatformRequest;
}

describe('platform user permission overrides, rename, and delete', () => {
  const originalEnv = { ...process.env };
  beforeEach(() => {
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.OIDC_ISSUER = ISSUER;
    process.env.KEYCLOAK_PROVISIONER_CLIENT_ID = 'provisioner';
    process.env.KEYCLOAK_PROVISIONER_CLIENT_SECRET = 'secret';
    process.env.OIDC_TOKEN_ENDPOINT = 'https://identity.example/token';
    process.env.KEYCLOAK_ADMIN_BASE_URL = 'https://identity.example';
    process.env.KEYCLOAK_REALM = 'cyber-range';
  });
  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  describe('effective permission evaluation with grants and denies', () => {
    it('computes effective = (union(rolePermissions) U grants) \\ denies across hasPermission, permissionsForTarget, modulesFor, and isPlatformAdmin', () => {
      const grants: AccessGrant[] = [
        {
          id: 'assign-1', userId: 'u1', roleKey: 'range_author',
          permissions: [], scopeType: 'workspace', scopeId: 'ws-1', status: 'active', userStatus: 'active',
        },
        {
          id: 'override:g1', userId: 'u1', roleKey: '__user_override_grant__',
          permissions: ['range.instance.read_all'], scopeType: 'workspace', scopeId: 'ws-1',
          status: 'active', userStatus: 'active', overrideEffect: 'grant',
        },
        {
          id: 'override:d1', userId: 'u1', roleKey: '__user_override_deny__',
          permissions: ['range.instance.destroy'], scopeType: 'platform', scopeId: '',
          status: 'active', userStatus: 'active', overrideEffect: 'deny',
        },
      ];
      const ws = { type: 'workspace', id: 'ws-1' } as const;
      expect(hasPermission(grants, 'u1', 'range.image.read', ws)).toBe(true);
      expect(hasPermission(grants, 'u1', 'range.instance.read_all', ws)).toBe(true);
      expect(hasPermission(grants, 'u1', 'range.instance.destroy', ws)).toBe(false);
      const perms = permissionsForTarget(grants, 'u1', ws);
      expect(perms.has('range.instance.read_all')).toBe(true);
      expect(perms.has('range.instance.destroy')).toBe(false);
      expect(modulesFor(grants, 'u1')).toEqual(['workbench', 'range']);

      // Denying module.range.access removes range from modulesFor
      const withModuleDeny: AccessGrant[] = [
        ...grants,
        {
          id: 'override:d2', userId: 'u1', roleKey: '__user_override_deny__',
          permissions: ['module.range.access'], scopeType: 'platform', scopeId: '',
          status: 'active', userStatus: 'active', overrideEffect: 'deny',
        },
      ];
      expect(modulesFor(withModuleDeny, 'u1')).toEqual(['workbench']);

      // Denying iam.role.assign strips isPlatformAdmin
      const adminWithDeny: AccessGrant[] = [
        {
          id: 'a-admin', userId: 'admin-2', roleKey: 'platform_admin',
          permissions: [], scopeType: 'platform', scopeId: '', status: 'active', userStatus: 'active',
        },
        {
          id: 'override:d-admin', userId: 'admin-2', roleKey: '__user_override_deny__',
          permissions: ['iam.role.assign'], scopeType: 'platform', scopeId: '',
          status: 'active', userStatus: 'active', overrideEffect: 'deny',
        },
      ];
      expect(isPlatformAdmin(adminWithDeny, 'admin-2', false, 'enforce')).toBe(false);
      expect(defaultOverrideScope('range.image.read', 'ws-1')).toEqual({ scopeType: 'workspace', scopeId: 'ws-1' });
      expect(defaultOverrideScope('platform.mcp.manage', 'ws-1')).toEqual({ scopeType: 'platform', scopeId: '' });
    });
  });

  describe('KeycloakAccountProvisioner.updateProfile username rename', () => {
    it('auto-enables editUsernameAllowed when Keycloak initially ignores username change and verifies final username', async () => {
      const provisioner = new KeycloakAccountProvisioner();
      let editEnabled = false;
      let currentUsername = 'old-name';
      const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.endsWith('/token')) {
          return new Response(JSON.stringify({ access_token: 'tok', expires_in: 300 }), { status: 200 });
        }
        if (url.endsWith('/admin/realms/cyber-range') && method === 'PUT') {
          const body = JSON.parse(String(init?.body));
          if (body.editUsernameAllowed === true) editEnabled = true;
          return new Response(null, { status: 204 });
        }
        if (url.endsWith('/users/sub-1') && method === 'PUT') {
          const body = JSON.parse(String(init?.body));
          if (editEnabled && body.username) currentUsername = body.username;
          return new Response(null, { status: 204 });
        }
        if (url.endsWith('/users/sub-1') && method === 'GET') {
          return new Response(JSON.stringify({ id: 'sub-1', username: currentUsername, firstName: 'New Name', enabled: true }), { status: 200 });
        }
        return new Response(null, { status: 404 });
      });

      await provisioner.updateProfile('sub-1', 'New Name', 'new-name');
      expect(editEnabled).toBe(true);
      expect(currentUsername).toBe('new-name');
      expect(fetchSpy).toHaveBeenCalled();
    });

    it('throws ConflictException when Keycloak reports duplicate username (409)', async () => {
      const provisioner = new KeycloakAccountProvisioner();
      jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.endsWith('/token')) {
          return new Response(JSON.stringify({ access_token: 'tok', expires_in: 300 }), { status: 200 });
        }
        if (url.endsWith('/users/sub-1') && init?.method === 'PUT') {
          return new Response(JSON.stringify({ errorMessage: 'User exists with same username' }), { status: 409 });
        }
        return new Response(null, { status: 404 });
      });

      await expect(provisioner.updateProfile('sub-1', 'Name', 'taken-name')).rejects.toThrow(ConflictException);
    });
  });

  describe('PlatformAccountsService rename and safe delete invariants', () => {
    function buildAccountsService(overrides: Partial<Record<string, any>> = {}) {
      const users = new Map<string, any>([
        ['admin-1', {
          id: 'admin-1', username: 'admin', loginUsername: 'admin', displayName: '管理员', status: 'active',
          lifecycleType: 'staff', cloudWorkspaceId: null, selectedCloudWorkspaceId: null,
          oidcIssuer: ISSUER, oidcSubject: 'sub-admin-1', accessBlockReasons: [], accountDeletedAt: null,
          identityProfileVersion: 1, identitySyncVersion: 1, credentialVersion: 1, identityActiveOperationId: null,
          classEnrollments: [], classTeacherSeats: [], permissionOverrides: [],
          roleAssignments: [{ id: 'ra-admin-1', userId: 'admin-1', roleId: 'role-platform-admin', scopeType: 'platform', scopeId: '', status: 'active',
            role: { id: 'role-platform-admin', key: 'platform_admin', name: '平台管理员', description: '', preset: true, revision: 1, permissions: [] } }],
        }],
        ['staff-2', {
          id: 'staff-2', username: 'yym', loginUsername: 'yym', displayName: '杨老师', status: 'active',
          lifecycleType: 'staff', cloudWorkspaceId: 'ws-1', selectedCloudWorkspaceId: null,
          oidcIssuer: ISSUER, oidcSubject: 'sub-staff-2', accessBlockReasons: [], accountDeletedAt: null,
          identityProfileVersion: 2, identitySyncVersion: 2, credentialVersion: 1, identityActiveOperationId: null,
          classEnrollments: [], classTeacherSeats: [], permissionOverrides: [],
          roleAssignments: [{ id: 'ra-staff-2', userId: 'staff-2', roleId: 'role-range-author', scopeType: 'workspace', scopeId: 'ws-1', status: 'active',
            role: { id: 'role-range-author', key: 'range_author', name: '靶场制作者', description: '', preset: true, revision: 1, permissions: [] } }],
        }],
      ]);
      const operations = new Map<string, any>();
      const audits: any[] = [];
      const revokedAssignments: string[] = [];
      let deletedOverrides = 0;
      let deletedTeachers = 0;
      let deletedMemberships = 0;
      let deletedLogins = 0;
      let clearedCredentials = 0;

      const tx: any = {
        $executeRaw: jest.fn(async () => 0),
        platformUser: {
          findUnique: jest.fn(async ({ where }: any) => users.get(where.id) ?? null),
          findUniqueOrThrow: jest.fn(async ({ where }: any) => {
            const u = users.get(where.id);
            if (!u) throw new Error('not found');
            return u;
          }),
          findFirst: jest.fn(async ({ where }: any) => {
            const matchText = (actual: string | null | undefined, cond: any) => {
              if (!cond) return true;
              if (typeof cond === 'string') return actual === cond;
              if (typeof cond.equals === 'string') {
                return cond.mode === 'insensitive'
                  ? (actual ?? '').toLowerCase() === cond.equals.toLowerCase()
                  : actual === cond.equals;
              }
              return true;
            };
            for (const u of users.values()) {
              if (where.id?.not && u.id === where.id.not) continue;
              if (where.id && typeof where.id === 'string' && u.id !== where.id) continue;
              if (where.loginUsername && !matchText(u.loginUsername, where.loginUsername)) continue;
              if (where.username && !matchText(u.username, where.username)) continue;
              if (where.cloudWorkspaceId && u.cloudWorkspaceId !== where.cloudWorkspaceId) continue;
              return u;
            }
            return null;
          }),
          findMany: jest.fn(async ({ where }: any) => {
            return [...users.values()].filter(u => {
              if (where?.lifecycleType && u.lifecycleType !== where.lifecycleType) return false;
              if (where?.roleAssignments?.some?.role?.key === 'platform_admin') {
                return u.roleAssignments.some((a: any) => a.status === 'active' && a.role.key === 'platform_admin');
              }
              return true;
            });
          }),
          count: jest.fn(async ({ where }: any) => (users.has(where?.id) ? 1 : 0)),
          update: jest.fn(async ({ where, data }: any) => {
            const u = users.get(where.id);
            const next = { ...u };
            for (const [k, v] of Object.entries(data)) {
              if (v && typeof v === 'object' && 'increment' in (v as any)) next[k] = (next[k] ?? 0) + (v as any).increment;
              else next[k] = v;
            }
            users.set(where.id, next);
            return next;
          }),
          updateMany: jest.fn(async ({ where, data }: any) => {
            const u = users.get(where.id);
            if (!u) return { count: 0 };
            users.set(where.id, { ...u, ...data });
            return { count: 1 };
          }),
        },
        identityProvisioning: {
          findFirst: jest.fn(async () => null),
          findMany: jest.fn(async () => []),
        },
        classIdentityOperation: { count: jest.fn(async () => 0) },
        identityAccountOperation: {
          findUnique: jest.fn(async ({ where }: any) => operations.get(where.id) ?? null),
          findUniqueOrThrow: jest.fn(async ({ where }: any) => operations.get(where.id)),
          findFirst: jest.fn(async () => null),
          findMany: jest.fn(async () => [...operations.values()]),
          count: jest.fn(async () => 0),
          create: jest.fn(async ({ data }: any) => {
            const op = { state: 'queued', stage: 'intent', errorCode: null, executionToken: null, leaseExpiresAt: null, createdAt: new Date(), updatedAt: new Date(), ...data };
            operations.set(op.id, op);
            return op;
          }),
          update: jest.fn(async ({ where, data }: any) => {
            const op = { ...operations.get(where.id), ...data, updatedAt: new Date() };
            operations.set(where.id, op);
            return op;
          }),
          updateMany: jest.fn(async ({ where, data }: any) => {
            if (where.targetUserId) { clearedCredentials++; return { count: 1 }; }
            const op = operations.get(where.id);
            if (!op) return { count: 0 };
            operations.set(where.id, { ...op, ...data, updatedAt: new Date() });
            return { count: 1 };
          }),
        },
        userRoleAssignment: {
          findMany: jest.fn(async ({ where }: any) => {
            const u = where?.userId ? users.get(where.userId) : null;
            return u ? u.roleAssignments.map((a: any) => ({ ...a, user: { status: u.status } })) : [];
          }),
          updateMany: jest.fn(async ({ where }: any) => {
            const u = users.get(where.userId);
            if (u) {
              u.roleAssignments = u.roleAssignments.map((a: any) => {
                revokedAssignments.push(a.id);
                return { ...a, status: 'revoked' };
              });
            }
            return { count: 1 };
          }),
        },
        userPermissionOverride: {
          findMany: jest.fn(async () => []),
          deleteMany: jest.fn(async () => { deletedOverrides++; return { count: 1 }; }),
        },
        platformRole: { updateMany: jest.fn(async () => ({ count: 1 })) },
        classTeacher: { deleteMany: jest.fn(async () => { deletedTeachers++; return { count: 1 }; }) },
        workspaceMembership: { deleteMany: jest.fn(async () => { deletedMemberships++; return { count: 1 }; }) },
        learnerLoginContext: { deleteMany: jest.fn(async () => { deletedLogins++; return { count: 1 }; }) },
        teachingClass: { findMany: jest.fn(async () => []) },
        platformAuditEvent: {
          create: jest.fn(async ({ data }: any) => { audits.push(data); return data; }),
          findMany: jest.fn(async () => []),
        },
        $transaction: jest.fn(async (fn: any) => fn(tx)),
        ...overrides,
      };
      const directory = {
        updateProfile: jest.fn(async () => undefined),
        logout: jest.fn(async () => undefined),
        deleteUser: jest.fn(async () => undefined),
      } as unknown as KeycloakAccountProvisioner;
      const access = new PlatformAccessService(tx);
      const service = new PlatformAccountsService(tx, access, directory);
      return { service, users, audits, directory, tx, stats: () => ({ revokedAssignments, deletedOverrides, deletedTeachers, deletedMemberships, deletedLogins, clearedCredentials }) };
    }

    it('rejects invalid username format with 400 and case-insensitive duplicate username with 409', async () => {
      const { service } = buildAccountsService();
      await expect(service.update(adminReq(), 'staff-2', { username: 'bad name!', displayName: '杨老师', expectedVersion: 2 }))
        .rejects.toThrow(BadRequestException);
      await expect(service.update(adminReq(), 'staff-2', { username: 'admin', displayName: '杨老师', expectedVersion: 2 }))
        .rejects.toThrow(ConflictException);
      await expect(service.update(adminReq(), 'staff-2', { username: 'ADMIN', displayName: '杨老师', expectedVersion: 2 }))
        .rejects.toThrow(ConflictException);
    });

    it('renames mixed-case username to canonical lowercase end-to-end (Keycloak + DB + audit log)', async () => {
      const { service, users, audits, directory } = buildAccountsService();
      const result = await service.update(adminReq(), 'staff-2', {
        operationId: 'op-rename-001', username: 'Yym_New', displayName: '杨新名', expectedVersion: 2,
      });
      expect((directory.updateProfile as jest.Mock)).toHaveBeenCalledWith('sub-staff-2', '杨新名', 'yym_new');
      expect(users.get('staff-2').loginUsername).toBe('yym_new');
      expect(users.get('staff-2').username).toBe('yym_new');
      expect((result as { loginUsername?: string }).loginUsername).toBe('yym_new');
      const profileAudit = audits.find(a => a.action === 'platform_account_profile');
      expect(profileAudit?.changes).toMatchObject({
        before: { username: 'yym', displayName: '杨老师' },
        after: { username: 'yym_new', displayName: '杨新名' },
      });
    });

    it('throws ServiceUnavailableException instead of HTTP 200 when Keycloak profile sync remains incomplete', async () => {
      const { service, directory } = buildAccountsService();
      (directory.updateProfile as jest.Mock).mockRejectedValueOnce(new ServiceUnavailableException('Keycloak 503'));
      await expect(service.update(adminReq(), 'staff-2', {
        operationId: 'op-rename-503', username: 'yym_503', displayName: '杨新名', expectedVersion: 2,
      })).rejects.toThrow(ServiceUnavailableException);
    });

    it('forbids deleting self and forbids deleting the last active platform admin', async () => {
      const { service, users, directory } = buildAccountsService();
      await expect(service.remove(adminReq('admin-1'), 'admin-1')).rejects.toThrow(ConflictException);

      // Verify deleting the last active platform admin is rejected by assertAuthorizationManagers
      users.set('admin-2', {
        ...users.get('admin-1'), id: 'admin-2', loginUsername: 'admin2', username: 'admin2',
        oidcSubject: 'sub-admin-2',
        roleAssignments: [{ id: 'ra-admin-2', userId: 'admin-2', roleId: 'role-platform-admin', scopeType: 'platform', scopeId: '', status: 'active',
          role: { id: 'role-platform-admin', key: 'platform_admin', name: '平台管理员', description: '', preset: true, revision: 1, permissions: [] } }],
      });
      // Disable admin-1's OIDC identity after assertAdmin check is mocked? Better: mark admin-1 with denied core permission
      // so admin-2 is the sole healthy admin, while admin-1 attempts to delete admin-2? No, admin-1 wouldn't pass assertAdmin.
      // Instead, test two active admins: deleting admin-2 succeeds because admin-1 remains; if admin-1 had been the sole admin (tested via direct invariant), it fails.
      // Let's also verify directly: if admin-2 is active and admin-1 is removed from the admin list during check, remove() rejects with last-admin message:
      const origFindMany = (service as any).prisma.platformUser.findMany;
      (service as any).prisma.platformUser.findMany = jest.fn(async () => [users.get('admin-2')]);
      await expect(service.remove(adminReq('admin-1'), 'admin-2')).rejects.toThrow('必须保留至少一位有效的平台管理员');
      expect((directory.deleteUser as jest.Mock)).not.toHaveBeenCalled();
      (service as any).prisma.platformUser.findMany = origFindMany;

      // Deleting a regular staff user succeeds
      const deleted = await service.remove(adminReq('admin-1'), 'staff-2');
      expect(deleted).toEqual({ id: 'staff-2', deleted: true });
      expect((directory.logout as jest.Mock)).toHaveBeenCalledWith('sub-staff-2');
      expect((directory.deleteUser as jest.Mock)).toHaveBeenCalledWith('sub-staff-2');
      expect(users.get('staff-2').accountDeletedAt).toBeInstanceOf(Date);
      expect(users.get('staff-2').status).toBe('disabled');
      expect(users.get('staff-2').accessBlockReasons).toContain('account_deleted');
    });

    it('cleans up roles, permission overrides, class teachers, memberships, and credentials on delete without FK errors', async () => {
      const { service, audits, stats } = buildAccountsService();
      await service.remove(adminReq('admin-1'), 'staff-2');
      const s = stats();
      expect(s.revokedAssignments).toEqual(['ra-staff-2']);
      expect(s.deletedOverrides).toBe(1);
      expect(s.deletedTeachers).toBe(1);
      expect(s.deletedMemberships).toBe(1);
      expect(s.deletedLogins).toBe(1);
      expect(s.clearedCredentials).toBe(1);
      expect(audits.find(a => a.action === 'platform_account_delete')).toBeTruthy();
    });

    it('marks sole-teacher active classes takeoverRequired=true BEFORE deleting ClassTeacher rows and records affectedClasses in audit', async () => {
      const callOrder: string[] = [];
      let teacherRowPresent = true;
      const { service, users, audits, tx } = buildAccountsService();
      tx.teachingClass.findMany = jest.fn(async () => {
        callOrder.push('teachingClass.findMany');
        if (!teacherRowPresent) return [];
        return [{
          id: 'cls-sole', name: '渗透一班', cloudWorkspaceId: 'ws-1', deletedAt: null,
          teachers: [{ user: { ...users.get('staff-2'), workspaceMemberships: [{ cloudWorkspaceId: 'ws-1' }] } }],
        }];
      });
      tx.teachingClass.update = jest.fn(async ({ where, data }: any) => {
        callOrder.push(`teachingClass.update:${where.id}:${data.takeoverRequired}`);
        return { id: where.id, ...data };
      });
      tx.classTeacher.deleteMany = jest.fn(async () => {
        callOrder.push('classTeacher.deleteMany');
        teacherRowPresent = false;
        return { count: 1 };
      });

      await service.remove(adminReq('admin-1'), 'staff-2');
      expect(callOrder).toEqual([
        'teachingClass.findMany',
        'teachingClass.update:cls-sole:true',
        'classTeacher.deleteMany',
      ]);
      const deleteAudit = audits.find(a => a.action === 'platform_account_delete');
      expect(deleteAudit?.changes?.affectedClasses).toEqual([{ id: 'cls-sole', name: '渗透一班' }]);
    });

    it('keeps list() and detail() role assignments consistent for null-workspace admin with class teacher assignments', async () => {
      const { service, users, tx } = buildAccountsService();
      const cls = { id: 'cls-1', name: '渗透一班', code: 'C01', cloudWorkspaceId: 'ws-1', deletedAt: null, expiresAt: null };
      const admin = users.get('admin-1');
      admin.classTeacherSeats = [{ classId: 'cls-1', userId: 'admin-1', class: cls }];
      admin.roleAssignments = [
        ...admin.roleAssignments,
        {
          id: 'ra-admin-teacher', userId: 'admin-1', roleId: 'role-teacher', scopeType: 'class', scopeId: 'cls-1', status: 'active',
          role: { id: 'role-teacher', key: 'teacher', name: '老师', description: '', preset: true, revision: 1, permissions: [] },
        },
      ];
      tx.cloudWorkspace = {
        findFirst: jest.fn(async () => ({ id: 'ws-1' })),
        findUnique: jest.fn(async () => ({ id: 'ws-1', archivedAt: null })),
      };
      tx.teachingClass.findMany = jest.fn(async () => [cls]);

      const listed = await service.list(adminReq('admin-1'), { view: 'platform', workspaceId: 'ws-1' });
      const detailed = await service.detail(adminReq('admin-1'), 'admin-1', { view: 'directory', workspaceId: 'ws-1' });
      const listedAdmin = listed.items.find((item: any) => item.id === 'admin-1')!;
      expect(listedAdmin.assignments.map((a: any) => a.roleKey)).toEqual(['platform_admin', 'teacher']);
      expect(detailed.assignments.map((a: any) => a.roleKey)).toEqual(['platform_admin', 'teacher']);
    });
  });

  describe('AuthorizationController.updateAccountAccess security invariants', () => {
    function buildAuthController(actorDenyPermissions: string[] = []) {
      const users = new Map<string, any>([
        ['admin-1', {
          id: 'admin-1', loginUsername: 'admin', status: 'active', lifecycleType: 'staff',
          cloudWorkspaceId: null, selectedCloudWorkspaceId: null, oidcIssuer: ISSUER, oidcSubject: 'sub-admin-1',
          accessBlockReasons: [], accountDeletedAt: null, classEnrollments: [],
          roleAssignments: [{ id: 'ra-1', userId: 'admin-1', roleId: 'role-platform-admin', scopeType: 'platform', scopeId: '', status: 'active',
            role: { id: 'role-platform-admin', key: 'platform_admin', name: '平台管理员', preset: true, revision: 1, permissions: [] } }],
          permissionOverrides: actorDenyPermissions.map((p, idx) => ({ id: `ov-${idx}`, userId: 'admin-1', permission: p, effect: 'deny', scopeType: 'platform', scopeId: '' })),
        }],
        ['staff-2', {
          id: 'staff-2', loginUsername: 'yym', status: 'active', lifecycleType: 'staff',
          cloudWorkspaceId: 'ws-1', selectedCloudWorkspaceId: null, oidcIssuer: ISSUER, oidcSubject: 'sub-staff-2',
          accessBlockReasons: [], accountDeletedAt: null, classEnrollments: [],
          roleAssignments: [],
          permissionOverrides: [],
        }],
      ]);
      const tx: any = {
        $executeRaw: jest.fn(async () => 0),
        platformUser: {
          findUnique: jest.fn(async ({ where }: any) => users.get(where.id) ?? null),
          findUniqueOrThrow: jest.fn(async ({ where }: any) => users.get(where.id)),
          findMany: jest.fn(async () => [...users.values()].filter(u => u.roleAssignments.some((a: any) => a.status === 'active' && a.role.key === 'platform_admin'))),
          count: jest.fn(async () => 1),
        },
        identityProvisioning: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
        identityAccountOperation: { count: jest.fn(async () => 0) },
        userRoleAssignment: {
          findMany: jest.fn(async ({ where }: any) => {
            const u = users.get(where.userId);
            return u ? u.roleAssignments.map((a: any) => ({ ...a, user: { status: u.status } })) : [];
          }),
          update: jest.fn(async () => ({})),
          upsert: jest.fn(async () => ({})),
        },
        userPermissionOverride: {
          findMany: jest.fn(async ({ where }: any) => {
            const u = users.get(where.userId);
            return u ? u.permissionOverrides.map((o: any) => ({ ...o, user: { status: u.status } })) : [];
          }),
          deleteMany: jest.fn(async ({ where }: any) => {
            const u = users.get(where.userId);
            if (u) u.permissionOverrides = [];
            return { count: 0 };
          }),
          createMany: jest.fn(async ({ data }: any) => {
            const u = users.get(data[0].userId);
            if (u) u.permissionOverrides = data.map((d: any, idx: number) => ({ id: `new-${idx}`, ...d }));
            return { count: data.length };
          }),
        },
        platformRole: {
          findMany: jest.fn(async () => [
            { id: 'role-platform-admin', key: 'platform_admin', name: '平台管理员', preset: true, revision: 1, permissions: [] },
            { id: 'role-range-author', key: 'range_author', name: '靶场制作者', preset: true, revision: 1, permissions: [] },
          ]),
          updateMany: jest.fn(async () => ({ count: 1 })),
        },
        cloudWorkspace: { findUnique: jest.fn(async () => ({ id: 'ws-1', archivedAt: null })) },
        workspaceMembership: { upsert: jest.fn(async () => ({})) },
        teachingClass: { findMany: jest.fn(async () => []) },
        platformAuditEvent: { create: jest.fn(async ({ data }: any) => data) },
        $transaction: jest.fn(async (fn: any) => fn(tx)),
      };
      const access = new PlatformAccessService(tx);
      jest.spyOn(access, 'ensurePresetRoles').mockResolvedValue(undefined);
      const controller = new AuthorizationController(access, tx);
      return { controller, users };
    }

    it('prevents self-lockout when admin tries to remove own platform_admin role or deny own core permission (including platform.settings.manage)', async () => {
      const { controller } = buildAuthController();
      expect(CORE_PLATFORM_ADMIN_PERMISSIONS).toContain('platform.settings.manage');
      await expect(controller.updateAccountAccess(adminReq('admin-1'), 'admin-1', { roles: [] }))
        .rejects.toThrow(ConflictException);
      await expect(controller.updateAccountAccess(adminReq('admin-1'), 'admin-1', {
        permissionOverrides: [{ permission: 'iam.role.assign', effect: 'deny' }],
      })).rejects.toThrow(ConflictException);
      await expect(controller.updateAccountAccess(adminReq('admin-1'), 'admin-1', {
        permissionOverrides: [{ permission: 'platform.settings.manage', effect: 'deny' }],
      })).rejects.toThrow(ConflictException);
    });

    it('prevents privilege escalation via grant override, clearing own deny override, clearing another user deny override, or assign()', async () => {
      // 1. Direct grant override escalation
      const h1 = buildAuthController(['range.image.delete']);
      await expect(h1.controller.updateAccountAccess(adminReq('admin-1'), 'staff-2', {
        permissionOverrides: [{ permission: 'range.image.delete', effect: 'grant' }],
      })).rejects.toThrow(ForbiddenException);

      // 2. Self-escalation by clearing own deny override
      const h2 = buildAuthController(['range.image.delete']);
      await expect(h2.controller.updateAccountAccess(adminReq('admin-1'), 'admin-1', {
        permissionOverrides: [],
      })).rejects.toThrow(ForbiddenException);

      // 3. Escalating another user by removing their deny override on a permission actor lacks
      const h3 = buildAuthController(['range.image.delete']);
      h3.users.get('staff-2').roleAssignments = [{
        id: 'ra-2', userId: 'staff-2', roleId: 'role-range-author', scopeType: 'workspace', scopeId: 'ws-1', status: 'active',
        role: { id: 'role-range-author', key: 'range_author', name: '靶场制作者', preset: true, revision: 1, permissions: [] },
      }];
      h3.users.get('staff-2').permissionOverrides = [{
        id: 'ov-s2', userId: 'staff-2', permission: 'range.image.delete', effect: 'deny', scopeType: 'platform', scopeId: '',
      }];
      await expect(h3.controller.updateAccountAccess(adminReq('admin-1'), 'staff-2', {
        permissionOverrides: [],
      })).rejects.toThrow(ForbiddenException);

      // 4. Role escalation via POST /assignments (assign)
      const h4 = buildAuthController(['range.image.delete']);
      const prismaMock = (h4.controller as any).prisma;
      prismaMock.platformRole.findUnique = jest.fn(async () => ({
        id: 'role-range-author', key: 'range_author', name: '靶场制作者', preset: true, revision: 1, permissions: [],
      }));
      await expect(h4.controller.assign(adminReq('admin-1'), {
        userId: 'staff-2', roleKey: 'range_author', scopeType: 'workspace', scopeId: 'ws-1',
      })).rejects.toThrow(ForbiddenException);
    });

    it('enforces lifecycle and null-workspace boundaries on permissionOverrides', async () => {
      const { controller, users } = buildAuthController();
      // Staff cannot be granted learner-only permissions
      await expect(controller.updateAccountAccess(adminReq('admin-1'), 'staff-2', {
        permissionOverrides: [{ permission: 'learning.task.participate', effect: 'grant' }],
      })).rejects.toThrow(ConflictException);

      // Learner cannot be granted staff/range permissions
      users.set('learner-1', {
        id: 'learner-1', loginUsername: 'stu1', status: 'active', lifecycleType: 'class_managed',
        cloudWorkspaceId: 'ws-1', selectedCloudWorkspaceId: null, oidcIssuer: ISSUER, oidcSubject: 'sub-stu1',
        accessBlockReasons: [], accountDeletedAt: null, classEnrollments: [], roleAssignments: [], permissionOverrides: [],
      });
      await expect(controller.updateAccountAccess(adminReq('admin-1'), 'learner-1', {
        permissionOverrides: [{ permission: 'range.image.read', effect: 'grant' }],
      })).rejects.toThrow(ConflictException);

      // Non-admin staff with cloudWorkspaceId === null cannot be granted workspace-scoped permissions
      users.set('staff-unbound', {
        id: 'staff-unbound', loginUsername: 'unbound', status: 'active', lifecycleType: 'staff',
        cloudWorkspaceId: null, selectedCloudWorkspaceId: null, oidcIssuer: ISSUER, oidcSubject: 'sub-unbound',
        accessBlockReasons: [], accountDeletedAt: null, classEnrollments: [], roleAssignments: [], permissionOverrides: [],
      });
      await expect(controller.updateAccountAccess(adminReq('admin-1'), 'staff-unbound', {
        permissionOverrides: [{ permission: 'range.image.read', effect: 'grant' }],
      })).rejects.toThrow(ConflictException);
    });

    it('saves per-user permission overrides cleanly and returns effectivePermissions', async () => {
      const { controller, users } = buildAuthController();
      const result = await controller.updateAccountAccess(adminReq('admin-1'), 'staff-2', {
        permissionOverrides: [{ permission: 'range.image.read', effect: 'grant' }],
      });
      expect(result.effectivePermissions).toContain('range.image.read');
      expect(users.get('staff-2').permissionOverrides).toEqual([
        expect.objectContaining({ permission: 'range.image.read', effect: 'grant', scopeType: 'workspace', scopeId: 'ws-1' }),
      ]);
    });

    it('aligns GET /roles permission count with GET /permissions by excluding hidden legacy teaching.grade.publish', async () => {
      const { controller } = buildAuthController();
      const prismaMock = (controller as any).prisma;
      prismaMock.userRoleAssignment.groupBy = jest.fn(async () => []);
      prismaMock.platformRole.findMany = jest.fn(async () => [
        { id: 'role-platform-admin', key: 'platform_admin', name: '平台管理员', description: '', preset: true, revision: 1, permissions: [], _count: { assignments: 1 } },
      ]);
      const [roles, perms] = await Promise.all([
        controller.roles(adminReq('admin-1'), {}),
        controller.permissions(adminReq('admin-1')),
      ]);
      const adminRole = (roles as any[])[0];
      expect(adminRole.permissions).not.toContain('teaching.grade.publish');
      expect(adminRole.permissions.length).toBe(perms.length);
    });
  });

  describe('CloudWorkspacesService, MCP, teachingScope, and auditDetails honor UserPermissionOverride', () => {
    it('honors deny and grant overrides in CloudWorkspacesService.list and current', async () => {
      const overridesByUser = new Map<string, any[]>();
      const assignmentsByUser = new Map<string, any[]>([
        ['admin-1', [{
          id: 'ra-a1', userId: 'admin-1', roleId: 'role-platform-admin', scopeType: 'platform', scopeId: '', status: 'active',
          role: { id: 'role-platform-admin', key: 'platform_admin', name: '平台管理员', permissions: [] },
          user: { status: 'active' },
        }]],
        ['user-1', [{
          id: 'ra-u1', userId: 'user-1', roleId: 'role-teacher', scopeType: 'workspace', scopeId: 'ws-1', status: 'active',
          role: { id: 'role-teacher', key: 'teacher', name: '老师', permissions: [] },
          user: { status: 'active' },
        }]],
      ]);
      const prisma: any = {
        platformUser: {
          findUnique: jest.fn(async ({ where }: any) => ({
            id: where.id, status: 'active',
            cloudWorkspaceId: where.id === 'user-1' ? 'ws-1' : null,
            selectedCloudWorkspaceId: 'ws-1',
          })),
        },
        userRoleAssignment: { findMany: jest.fn(async ({ where }: any) => assignmentsByUser.get(where.userId) ?? []) },
        userPermissionOverride: { findMany: jest.fn(async ({ where }: any) => overridesByUser.get(where.userId) ?? []) },
        cloudWorkspace: {
          findMany: jest.fn(async () => []),
          findUnique: jest.fn(async () => ({ id: 'ws-1', provider: 'alibaba_cloud', accountUid: 'uid-1', displayName: '空间一', isReadOnly: false, archivedAt: null, activeCloudAccountContextId: 'ctx-1' })),
        },
        cloudAccountContext: {
          findMany: jest.fn(async () => [{ id: 'ctx-1', cloudWorkspaceId: 'ws-1', provider: 'alibaba_cloud', accountUid: 'uid-1', displayName: '默认', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-a', imageImportBucket: '', providerConfig: null, status: 'ready', bucketStatus: 'ready', lastVerifiedAt: null }]),
        },
      };
      const access = new PlatformAccessService(prisma);
      const workspaces = new CloudWorkspacesService(prisma, undefined, access);

      // Denying platform.settings.manage blocks admin from CloudWorkspacesService.list()
      overridesByUser.set('admin-1', [{
        id: 'ov-deny-settings', userId: 'admin-1', permission: 'platform.settings.manage', effect: 'deny',
        scopeType: 'platform', scopeId: '', user: { status: 'active' },
      }]);
      await expect(workspaces.list({ id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true, cloudWorkspaceId: null }))
        .rejects.toThrow(ForbiddenException);

      // Denying module.range.access hides contexts & disables range capabilities from current()
      overridesByUser.set('admin-1', [{
        id: 'ov-deny-range', userId: 'admin-1', permission: 'module.range.access', effect: 'deny',
        scopeType: 'platform', scopeId: '', user: { status: 'active' },
      }]);
      const deniedView = await workspaces.current({ id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true, cloudWorkspaceId: null }, 'ws-1');
      expect(deniedView?.contexts).toEqual([]);
      expect(deniedView?.capabilities.provisioning).toBe(false);

      // Granting module.range.access to user-1 enables range metadata & capabilities in current()
      overridesByUser.set('user-1', [{
        id: 'ov-grant-range', userId: 'user-1', permission: 'module.range.access', effect: 'grant',
        scopeType: 'workspace', scopeId: 'ws-1', user: { status: 'active' },
      }]);
      const grantedView = await workspaces.current({ id: 'user-1', username: 'teacher', role: 'user', isPlatformManager: false, cloudWorkspaceId: 'ws-1' }, 'ws-1');
      expect(grantedView?.capabilities.provisioning).toBe(true);
    });

    it('honors denied platform.mcp.manage in McpManagementService, denied permissions in canAccessMcpTool, and denied teaching permissions in teachingScope', async () => {
      // 1. canAccessMcpTool blocks tool when permissions set omits required permission even for isPlatformManager
      const tool = getMcpToolCatalogEntry('range_template_list')!;
      expect(canAccessMcpTool(tool, { rbacMode: 'enforce', isPlatformManager: true, permissions: ['module.workbench.access'] })).toBe(false);
      expect(canAccessMcpTool(tool, { rbacMode: 'enforce', isPlatformManager: true, permissions: [...tool.requiredPermissions] })).toBe(true);

      // 2. McpManagementService respects denied platform.mcp.manage
      const prisma: any = {
        mcpRuntimeConfig: { findUnique: jest.fn(async () => null) },
        platformUser: { findUnique: jest.fn(async () => ({ id: 'admin-1', displayName: '管理员', loginUsername: 'admin', username: 'admin' })) },
      };
      const mockAccess = {
        summarize: jest.fn(async () => ({
          rbacMode: 'enforce',
          roles: [{ id: 'role-platform-admin', name: '平台管理员' }],
          permissions: ['module.workbench.access', 'platform.mcp.use'],
          permissionGrants: [{ scopeType: 'platform', scopeId: '', permissions: ['module.workbench.access', 'platform.mcp.use'] }],
        })),
        platformAdmin: jest.fn(async () => true),
      } as unknown as PlatformAccessService;
      const mcpService = new McpManagementService(prisma, mockAccess);
      const config = await mcpService.getConfig(adminReq('admin-1'), async () => ({ reachable: true, ok: true, mcpEnabled: true, error: null, checkedAt: new Date().toISOString() }));
      expect(config.canManage).toBe(false);

      // 3. PlatformAccessService.teachingScope respects deny overrides on platform_admin
      const teachingPrisma: any = {
        userRoleAssignment: {
          findMany: jest.fn(async () => [{
            id: 'ra-a1', userId: 'admin-1', roleId: 'role-platform-admin', scopeType: 'platform', scopeId: '', status: 'active',
            role: { id: 'role-platform-admin', key: 'platform_admin', name: '平台管理员', permissions: [] },
            user: { status: 'active' },
          }]),
        },
        userPermissionOverride: {
          findMany: jest.fn(async () => [{
            id: 'ov-deny-teach', userId: 'admin-1', permission: 'teaching.class.manage', effect: 'deny',
            scopeType: 'platform', scopeId: '', user: { status: 'active' },
          }]),
        },
        platformUser: {
          findUnique: jest.fn(async () => ({
            id: 'admin-1', status: 'active', lifecycleType: 'staff', cloudWorkspaceId: null,
            oidcIssuer: ISSUER, oidcSubject: 'sub-admin-1', accessBlockReasons: [], accountDeletedAt: null, classEnrollments: [],
          })),
        },
        identityProvisioning: { findFirst: jest.fn(async () => null) },
        workspaceMembership: { findUnique: jest.fn(async () => null) },
      };
      const teachingAccess = new PlatformAccessService(teachingPrisma);
      const scope = await teachingAccess.teachingScope({ id: 'admin-1', role: 'admin', isPlatformManager: true }, 'ws-1');
      expect(scope.allows('teaching.class.manage', 'cls-1')).toBe(false);
      expect(scope.allows('teaching.class.read', 'cls-1')).toBe(true);
    });

    it('exposes sanitized roles and permissionOverrides in auditDetails for platform_account_access_update', () => {
      const details = auditDetails({
        userId: 'staff-2',
        before: { roles: [{ roleKey: 'teacher', scopeType: 'workspace', scopeId: 'ws-1' }], permissionOverrides: [] },
        after: {
          roles: [{ roleKey: 'teacher', scopeType: 'workspace', scopeId: 'ws-1' }, { roleKey: 'range_author', scopeType: 'workspace', scopeId: 'ws-1' }],
          permissionOverrides: [{ permission: 'range.image.read', effect: 'grant' }, { permission: 'invalid.perm', effect: 'grant' }],
        },
      }, 'platform_account');
      expect(details).toEqual({
        before: { roles: [{ roleKey: 'teacher', scopeType: 'workspace' }], permissionOverrides: [] },
        after: {
          roles: [{ roleKey: 'teacher', scopeType: 'workspace' }, { roleKey: 'range_author', scopeType: 'workspace' }],
          permissionOverrides: [{ permission: 'range.image.read', effect: 'grant' }],
        },
      });
    });
  });
});
});

describe('r04-directory-http', () => {
describe('R0.4 dedicated directory HTTP contract and deletion fault boundaries', () => {
  let server: Server;
  let baseUrl: string;
  let directory: KeycloakAccountProvisioner;
  let identityStatus: number;
  let identity: Record<string, unknown>;
  let deleteStatus: number;
  let malformedMappings: boolean;
  let emptyClients: boolean;
  let inheritedAdministrator: boolean;
  const originalEnv = { ...process.env };
  const requests: Array<{ method: string; path: string }> = [];
  const subject = 'frozen/subject +中文';
  const identityPath = `/admin/realms/r04/users/${encodeURIComponent(subject)}`;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const path = request.url!;
      requests.push({ method: request.method!, path });
      response.setHeader('Content-Type', 'application/json');
      const reply = (status: number, data?: unknown) => { response.statusCode = status; response.end(data === undefined ? undefined : JSON.stringify(data)); };
      if (path === '/token') return reply(200, { access_token: 'synthetic-directory-only', expires_in: 120 });
      if (path === identityPath && request.method === 'DELETE') return reply(deleteStatus);
      if (path === identityPath && request.method === 'GET') return reply(identityStatus, identityStatus === 200 ? identity : { error: 'synthetic-directory-error' });
      if (path.includes('/role-mappings')) {
        if (malformedMappings) return reply(200, { unexpected: 'mapping-shape' });
        if (path.endsWith('/clients/realm-management-id/composite')) return reply(200, inheritedAdministrator ? [{ id: 'inherited-user-manager', name: 'manage-users', clientRole: true, containerId: 'realm-management-id' }] : []);
        if (path.endsWith('/realm/composite')) return reply(200, []);
        if (path.endsWith('/realm')) return reply(200, []);
        if (path.endsWith('/clients/realm-management-id')) return reply(200, []);
        return reply(200, { realmMappings: [], clientMappings: {} });
      }
      if (path.startsWith('/admin/realms/r04/clients')) return reply(200, emptyClients ? [] : [{ id: 'realm-management-id', clientId: 'realm-management' }]);
      return reply(404, { error: 'unexpected-fixture-route' });
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.KEYCLOAK_PROVISIONER_CLIENT_ID = 'r04-account-provisioner';
    process.env.KEYCLOAK_PROVISIONER_CLIENT_SECRET = 'synthetic-directory-secret';
    process.env.OIDC_UNIFIED_CLIENT_ID = 'web-client';
    process.env.OIDC_TOKEN_ENDPOINT = `${baseUrl}/token`;
    process.env.KEYCLOAK_ADMIN_BASE_URL = baseUrl;
    process.env.KEYCLOAK_REALM = 'r04';
  });
  beforeEach(() => {
    requests.length = 0;
    identityStatus = 200; deleteStatus = 204; malformedMappings = false; inheritedAdministrator = false; emptyClients = false;
    identity = { id: subject, username: 'ordinary-learner', firstName: '学员', enabled: true };
    directory = new KeycloakAccountProvisioner();
  });
  afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); process.env = originalEnv; });

  it('deletes exactly the frozen encoded subject and checks the original subject separately', async () => {
    await directory.deleteUser(subject);
    identityStatus = 404;
    await expect(directory.getUser(subject)).rejects.toBeInstanceOf(NotFoundException);
    expect(requests.filter(request => request.path !== '/token')).toEqual([
      { method: 'DELETE', path: identityPath }, { method: 'GET', path: identityPath },
    ]);
  });

  it('treats DELETE404 as an already absent identity while still distinguishing a failed GET', async () => {
    deleteStatus = 404;
    await expect(directory.deleteUser(subject)).resolves.toBeUndefined();
    identityStatus = 403;
    await expect(directory.getUser(subject)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it.each([401, 403, 500])('keeps GET%s separate from identity absence and redacts directory details', async status => {
    identityStatus = status;
    try {
      await directory.getUser(subject);
      throw new Error('Directory fault must reject');
    } catch (error) {
      expect(error).toBeInstanceOf(ServiceUnavailableException);
      expect(error).not.toBeInstanceOf(NotFoundException);
      expect(String(error)).not.toMatch(/synthetic-directory-(secret|only|error)/);
    }
  });

  it.each([401, 403, 500])('rejects DELETE%s as an unconfirmed directory result', async status => {
    deleteStatus = status;
    await expect(directory.deleteUser(subject)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(requests.filter(request => request.method === 'DELETE')).toHaveLength(1);
  });

  it('protects a service account using directory identity metadata', async () => {
    identity.serviceAccountClientId = 'automation-client';
    expect(await directory.learnerIdentity(subject)).toMatchObject({ protectedIdentity: true });
  });

  it('protects effective client administration inherited from composite or group assignments', async () => {
    inheritedAdministrator = true;
    expect(await directory.learnerIdentity(subject)).toMatchObject({ protectedIdentity: true });
    expect(requests.some(request => request.path.endsWith('/clients/realm-management-id/composite'))).toBe(true);
  });

  it('refuses malformed role mappings before approving a learner identity', async () => {
    malformedMappings = true;
    await expect(directory.learnerIdentity(subject)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(requests.some(request => request.method === 'DELETE' || request.method === 'PUT')).toBe(false);
  });
  it('refuses a successful empty client query before approving any directory writes', async () => {
    emptyClients = true;
    await expect(directory.learnerIdentity(subject)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(requests.some(request => request.path.startsWith('/admin/realms/r04/clients?'))).toBe(true);
    expect(requests.filter(request => request.path !== '/token').every(request => request.method === 'GET')).toBe(true);
    expect(requests.some(request => request.path.includes('/role-mappings/clients/'))).toBe(false);
  });

});
});

describe('r12-directory-create-http', () => {
describe('R1.2 directory creation HTTP fault boundaries', () => {
  let server: Server;
  let directory: KeycloakAccountProvisioner;
  let createStatus: number;
  let location: string | undefined;
  let disconnectAfterCreate: boolean;
  const originalEnv = { ...process.env };
  const creations: Array<Record<string, unknown>> = [];
  const requests: Array<{ method: string; path: string }> = [];
  const input = { username: 'stable-technical-account', displayName: '中文学员', temporaryPassword: '=中文🔐  +密碼\t123!' };

  beforeAll(async () => {
    server = createServer(async (request, response) => {
      requests.push({ method: request.method!, path: request.url! });
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/token') {
        response.end(JSON.stringify({ access_token: 'directory-only-token', expires_in: 120 }));
        return;
      }
      if (request.method === 'POST' && request.url === '/admin/realms/r12/users') {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        creations.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        if (disconnectAfterCreate) {
          request.socket.destroy();
          return;
        }
        response.statusCode = createStatus;
        if (location !== undefined) response.setHeader('Location', location);
        response.end(JSON.stringify({ detail: 'directory-private-error-details' }));
        return;
      }
      response.statusCode = 404;
      response.end('{}');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.KEYCLOAK_PROVISIONER_CLIENT_ID = 'r12-account-provisioner';
    process.env.KEYCLOAK_PROVISIONER_CLIENT_SECRET = 'directory-private-client-secret';
    process.env.OIDC_UNIFIED_CLIENT_ID = 'web-client';
    process.env.OIDC_TOKEN_ENDPOINT = `${baseUrl}/token`;
    process.env.KEYCLOAK_ADMIN_BASE_URL = baseUrl;
    process.env.KEYCLOAK_REALM = 'r12';
  });

  beforeEach(() => {
    creations.length = 0;
    requests.length = 0;
    createStatus = 201;
    location = '/admin/realms/r12/users/frozen-subject';
    disconnectAfterCreate = false;
    directory = new KeycloakAccountProvisioner();
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    process.env = originalEnv;
  });

  it('sends the exact Unicode credential once without required first-login changes', async () => {
    expect(await directory.createUser(input)).toEqual({ id: 'frozen-subject' });
    expect(creations).toEqual([{
      username: input.username, enabled: true, firstName: input.displayName, requiredActions: [],
      credentials: [{ type: 'password', value: input.temporaryPassword, temporary: false }],
    }]);
    expect(requests.filter(request => request.method === 'POST' && request.path.endsWith('/users'))).toHaveLength(1);
    expect(requests.some(request => request.path.includes('username='))).toBe(false);
  });

  it.each([400, 409])('returns a known POST%s rejection without looking up or taking over a same-name identity', async status => {
    createStatus = status;
    await expect(directory.createUser(input)).rejects.toBeInstanceOf(status === 400 ? BadRequestException : ConflictException);
    expect(creations).toHaveLength(1);
    expect(requests.filter(request => request.path !== '/token')).toEqual([{ method: 'POST', path: '/admin/realms/r12/users' }]);
  });

  it.each([401, 403, 503])('does not retry POST%s and hides directory response details', async status => {
    createStatus = status;
    const error = await directory.createUser(input).catch(value => value);
    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect(String(error)).not.toMatch(/directory-private|directory-only|中文🔐/);
    expect(creations).toHaveLength(1);
    expect(requests.filter(request => request.path !== '/token')).toEqual([{ method: 'POST', path: '/admin/realms/r12/users' }]);
  });

  it('keeps a successful create without a subject distinguishable from a known validation rejection', async () => {
    location = undefined;
    const error = await directory.createUser(input).catch(value => value);
    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect(error).not.toBeInstanceOf(BadRequestException);
    expect(error).not.toBeInstanceOf(ConflictException);
    expect(creations).toHaveLength(1);
  });

  it('does not repeat a create after the server receives its body and drops the response', async () => {
    disconnectAfterCreate = true;
    await expect(directory.createUser(input)).rejects.toBeInstanceOf(IdentityDirectoryTimeout);
    expect(creations).toHaveLength(1);
    expect(requests.filter(request => request.path !== '/token')).toEqual([{ method: 'POST', path: '/admin/realms/r12/users' }]);
  });
});
});
