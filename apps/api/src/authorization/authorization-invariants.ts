import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import { CORE_PLATFORM_ADMIN_PERMISSIONS, hasTeachingPermission, isPlatformAdmin, type AccessGrant } from './platform-access';
import { provisioningBlocksAccess } from '../identity/import-policy';
import { resolveOidcIssuer } from '../config/platform-public-url';

// All authorization writers, including account disable and role editing, take this lock first.
export async function lockAuthorization(tx: Prisma.TransactionClient) {
  await tx.$executeRaw`LOCK TABLE "UserRoleAssignment", "UserPermissionOverride", "PlatformUser", "PlatformRole", "WorkspaceMembership", "CloudWorkspace", "ClassTeacher", "TeachingClass", "ClassEnrollment" IN SHARE ROW EXCLUSIVE MODE`;
}

export async function protectClassManagedAdministrators(tx: Prisma.TransactionClient, userIds: string[]) {
  if (userIds.length && await tx.userRoleAssignment.findFirst({ where: { userId: { in: userIds },
    status: 'active', scopeType: 'platform', scopeId: '', role: { key: 'platform_admin' } }, select: { id: true } })) {
    throw new ConflictException('班级中有平台管理员账号，请先由平台管理员交接角色。');
  }
}

export async function assertNoPendingLearnerIdentityOperations(tx: Prisma.TransactionClient, userIds: string[]) {
  if (!userIds.length) return;
  const pending = await tx.identityAccountOperation.count({ where: { targetUserId: { in: userIds },
    type: { in: ['learner_status', 'learner_password', 'learner_delete'] }, state: { notIn: ['completed', 'failed', 'superseded'] } } });
  if (pending) throw new ConflictException('账号有未完成的身份操作，请先在账号操作记录中核验原操作。');
}

export async function assertAuthorizationManagers(tx: Prisma.TransactionClient, requireAdmin: boolean, affectedUserIds: string[], emergencyDisable = false,
  deletion?: { roleId: string; workspaceId?: string }) {
  const pending = await tx.identityProvisioning.findMany({ where: { NOT: { phase: 'completed' }, platformUserId: { not: null } }, select: { platformUserId: true, phase: true } });
  const unfinished = new Set(pending.filter(row => provisioningBlocksAccess(row.phase)).map(row => row.platformUserId));
  if (requireAdmin) {
    const admins = await tx.platformUser.findMany({ where: { lifecycleType: 'staff', roleAssignments: { some: { status: 'active', scopeType: 'platform', scopeId: '', role: { key: 'platform_admin' } } } }, include: { ...accountAccessInclude, permissionOverrides: true } });
    const hasHealthyAdmin = admins.some(user => {
      if (!hasCurrentOidcIdentity(user) || accountAccessIssue(user) || unfinished.has(user.id)) return false;
      const overrides = user.permissionOverrides ?? [];
      return !CORE_PLATFORM_ADMIN_PERMISSIONS.some(permission => overrides.some(item => item.effect === 'deny' && item.scopeType === 'platform' && item.permission === permission));
    });
    if (!hasHealthyAdmin) throw new ConflictException('必须保留至少一位有效的平台管理员。');
  }
  const classes = await tx.teachingClass.findMany({ where: { deletedAt: null, cloudWorkspaceId: { not: null }, teachers: { some: { userId: { in: affectedUserIds } } } },
    include: { teachers: { include: { user: { include: { ...accountAccessInclude, workspaceMemberships: true, permissionOverrides: true, roleAssignments: { include: { role: { include: { permissions: true } } } } } } } } } });
  const affectedClasses: Array<{ id: string; name: string }> = [];
  for (const row of classes) {
    const hasEffectiveTeacher = (excludedRoleId?: string) => row.teachers.some(({ user }) => {
      if (!hasCurrentOidcIdentity(user) || accountAccessIssue(user) || unfinished.has(user.id)) return false;
      const roleGrants: AccessGrant[] = user.roleAssignments.filter(grant => grant.roleId !== excludedRoleId).map(grant => ({ id: grant.id, userId: user.id, roleKey: grant.role.key,
        permissions: grant.role.permissions.map(item => item.permission), scopeType: grant.scopeType, scopeId: grant.scopeId,
        status: grant.status, userStatus: user.status }));
      const overrideGrants: AccessGrant[] = (user.permissionOverrides ?? []).map(item => ({
        id: `override:${item.id}`, userId: user.id,
        roleKey: item.effect === 'grant' ? '__user_override_grant__' : '__user_override_deny__',
        permissions: [item.permission], scopeType: item.scopeType, scopeId: item.scopeId,
        status: 'active', userStatus: user.status, overrideEffect: item.effect,
      }));
      const grants = [...roleGrants, ...overrideGrants];
      return isPlatformAdmin(grants, user.id, false, 'enforce')
        || user.cloudWorkspaceId === row.cloudWorkspaceId && user.workspaceMemberships.some(member => member.cloudWorkspaceId === row.cloudWorkspaceId)
          && hasTeachingPermission(grants, user.id, 'teaching.class.manage', row.cloudWorkspaceId!, row.id);
    });
    if (!hasEffectiveTeacher(deletion?.roleId) && (!deletion || hasEffectiveTeacher())) {
      if (!emergencyDisable) {
        const label = deletion?.workspaceId && deletion.workspaceId !== row.cloudWorkspaceId ? '有关联班级' : `班级「${row.name}」`;
        throw new ConflictException(`${label}至少需要保留一位具有有效教学权限的老师，请先交接班级。`);
      }
      await tx.teachingClass.update({ where: { id: row.id }, data: { takeoverRequired: true } });
      affectedClasses.push({ id: row.id, name: row.name });
    }
  }
  return affectedClasses;
}

export function hasCurrentOidcIdentity(user: { oidcIssuer: string | null; oidcSubject: string | null }) {
  const issuer = resolveOidcIssuer();
  return Boolean(user.oidcSubject?.trim() && issuer && user.oidcIssuer === issuer);
}
