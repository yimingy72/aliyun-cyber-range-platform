import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';

import { AuthorizationController } from '../src/authorization/authorization.controller';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import {
  defaultOverrideScope,
  hasPermission,
  isPlatformAdmin,
  modulesFor,
  permissionsForTarget,
  type AccessGrant,
} from '../src/authorization/platform-access';
import { KeycloakAccountProvisioner } from '../src/identity/keycloak-account-provisioner';
import { PlatformAccountsService } from '../src/identity/platform-accounts.service';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';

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
            for (const u of users.values()) {
              if (where.id?.not && u.id === where.id.not) continue;
              if (where.id && typeof where.id === 'string' && u.id !== where.id) continue;
              if (where.loginUsername && u.loginUsername !== where.loginUsername) continue;
              if (where.username && u.username !== where.username) continue;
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

    it('rejects invalid username format with 400 and duplicate username with 409', async () => {
      const { service } = buildAccountsService();
      await expect(service.update(adminReq(), 'staff-2', { username: 'bad name!', displayName: '杨老师', expectedVersion: 2 }))
        .rejects.toThrow(BadRequestException);
      await expect(service.update(adminReq(), 'staff-2', { username: 'admin', displayName: '杨老师', expectedVersion: 2 }))
        .rejects.toThrow(ConflictException);
    });

    it('renames username end-to-end (Keycloak + DB + audit log)', async () => {
      const { service, users, audits, directory } = buildAccountsService();
      const result = await service.update(adminReq(), 'staff-2', {
        operationId: 'op-rename-001', username: 'yym_new', displayName: '杨新名', expectedVersion: 2,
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

    it('prevents self-lockout when admin tries to remove own platform_admin role or deny own core permission', async () => {
      const { controller } = buildAuthController();
      await expect(controller.updateAccountAccess(adminReq('admin-1'), 'admin-1', { roles: [] }))
        .rejects.toThrow(ConflictException);
      await expect(controller.updateAccountAccess(adminReq('admin-1'), 'admin-1', {
        permissionOverrides: [{ permission: 'iam.role.assign', effect: 'deny' }],
      })).rejects.toThrow(ConflictException);
    });

    it('prevents privilege escalation when actor lacks a permission they attempt to grant', async () => {
      const { controller } = buildAuthController(['range.image.delete']);
      await expect(controller.updateAccountAccess(adminReq('admin-1'), 'staff-2', {
        permissionOverrides: [{ permission: 'range.image.delete', effect: 'grant' }],
      })).rejects.toThrow(ForbiddenException);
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
  });
});
