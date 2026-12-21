import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { ForbiddenException, Injectable, Logger } from '@nestjs/common';

import { hasCurrentOidcIdentity } from './authorization-invariants';
import { provisioningBlocksAccess } from '../identity/import-policy';
import { runInSystemCloudWorkspaceScope, type CloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { PrismaService } from '../database/prisma.service';
import { effectivePermissions, isPermission, PRESET_ROLES, PRESET_ROLE_IDS, platformRbacMode, type PermissionKey, type PresetRoleKey } from './permission-catalog';
import { hasPermission, hasTeachingPermission, isPermissionDenied, isPlatformAdmin, modulesFor, type AccessGrant, type AccessTarget } from './platform-access';

export type AccessActor = {
  id: string;
  role: 'admin' | 'user';
  isPlatformManager?: boolean;
};

@Injectable()
export class PlatformAccessService {
  private readonly logger = new Logger(PlatformAccessService.name);
  constructor(private readonly prisma: PrismaService) {}

  async grants(userId?: string, db: Prisma.TransactionClient = this.prisma) {
    return runInSystemCloudWorkspaceScope(async () => {
      const [rows, overrides] = await Promise.all([
        db.userRoleAssignment.findMany({
          where: userId ? { userId } : undefined,
          include: { role: { include: { permissions: true } }, user: { select: { status: true } } },
        }),
        db.userPermissionOverride?.findMany
          ? db.userPermissionOverride.findMany({
            where: userId ? { userId } : undefined,
            include: { user: { select: { status: true } } },
          })
          : Promise.resolve([]),
      ]);
      const roleGrants = rows.map((row): AccessGrant => ({
        id: row.id, userId: row.userId, roleKey: row.role.key, roleId: row.role.id, roleName: row.role.name,
        permissions: row.role.permissions.map((permission) => permission.permission),
        scopeType: row.scopeType, scopeId: row.scopeId, status: row.status, userStatus: row.user.status,
      }));
      const overrideGrants = overrides.map((row): AccessGrant => ({
        id: `override:${row.id}`, userId: row.userId,
        roleKey: row.effect === 'grant' ? '__user_override_grant__' : '__user_override_deny__',
        permissions: [row.permission], scopeType: row.scopeType, scopeId: row.scopeId,
        status: 'active', userStatus: row.user.status, overrideEffect: row.effect,
      }));
      return [...roleGrants, ...overrideGrants];
    });
  }

  async allows(actor: AccessActor, permission: PermissionKey, target: AccessTarget, legacyAllowed?: boolean, db: Prisma.TransactionClient = this.prisma) {
    const mode = platformRbacMode();
    // New account/class administration was previously available only to platform managers.
    const legacy = legacyAllowed ?? (actor.role === 'admin' && actor.isPlatformManager === true);
    if (mode === 'off') return { grants: [] as AccessGrant[], ok: legacy };
    let grants: AccessGrant[];
    try { grants = await this.grants(actor.id, db); } catch (error) {
      if (mode === 'enforce') throw error;
      this.recordUnavailable(actor.id);
      return { grants: [], ok: legacy };
    }
    let granted = hasPermission(grants, actor.id, permission, target);
    if (mode === 'enforce' && target.type === 'workspace' && !isPlatformAdmin(grants, actor.id, false, 'enforce')) {
      const user = await runInSystemCloudWorkspaceScope(() => db.platformUser.findUnique({ where: { id: actor.id } }));
      granted = granted && user?.status === 'active' && user.cloudWorkspaceId === target.id;
    }
    this.recordComparison(actor.id, permission, target, legacy, granted);
    return { grants, ok: mode === 'enforce' ? granted : legacy };
  }

  recordComparison(userId: string, permission: string, target: AccessTarget, legacy: boolean, platform: boolean) {
    if (platformRbacMode() === 'shadow' && legacy !== platform) {
      this.safeWarn({ event: 'rbac_shadow_difference', userId, permission, target, legacy, platform });
    }
  }

  recordUnavailable(userId: string) {
    this.safeWarn({ event: 'rbac_shadow_unavailable', userId });
  }

  private safeWarn(event: Record<string, unknown>) {
    try { this.logger.warn(JSON.stringify(event)); } catch { /* Diagnostic output cannot decide access. */ }
  }

  async platformAdmin(actor: AccessActor, grants?: readonly AccessGrant[]) {
    const mode = platformRbacMode();
    const legacy = actor.role === 'admin' && actor.isPlatformManager === true;
    if (mode === 'off') return legacy;
    let loaded: readonly AccessGrant[];
    try { loaded = grants ?? await this.grants(actor.id); } catch (error) {
      if (mode === 'enforce') throw error;
      this.recordUnavailable(actor.id);
      return legacy;
    }
    const granted = isPlatformAdmin(loaded, actor.id, false, 'enforce');
    this.recordComparison(actor.id, 'platform_admin', { type: 'platform' }, legacy, granted);
    return mode === 'enforce' ? granted : legacy;
  }

  async teaching(actor: AccessActor, permission: PermissionKey, workspaceId: string, classId?: string, db: Prisma.TransactionClient = this.prisma) {
    const { allows, ...scope } = await this.teachingScope(actor, workspaceId, db);
    return { ...scope, ok: allows(permission, classId) };
  }

  async teachingScope(actor: AccessActor, workspaceId: string, db: Prisma.TransactionClient = this.prisma) {
    const unavailable = (grants: AccessGrant[], userStatus: string | null = null, userWorkspaceId: string | null = null) => ({
      allows: () => false, member: false, platformAdmin: false, workspaceWide: false, grants, userStatus, userWorkspaceId,
    });
    if (platformRbacMode() !== 'enforce') return unavailable([]);
    const [grants, user, provisioning] = await Promise.all([
      this.grants(actor.id, db),
      db.platformUser.findUnique({ where: { id: actor.id }, include: accountAccessInclude }),
      db.identityProvisioning.findFirst({ where: { platformUserId: actor.id, NOT: { phase: 'completed' } }, select: { phase: true } }),
    ]);
    const platformAdmin = isPlatformAdmin(grants, actor.id, false, 'enforce');
    if (!user || !hasCurrentOidcIdentity(user) || accountAccessIssue(user) || provisioningBlocksAccess(provisioning?.phase ?? null)) {
      return unavailable(grants, user?.status ?? null, user?.cloudWorkspaceId ?? null);
    }
    const member = platformAdmin || user.status === 'active' && user.cloudWorkspaceId === workspaceId && Boolean(await db.workspaceMembership.findUnique({
      where: { userId_cloudWorkspaceId: { userId: actor.id, cloudWorkspaceId: workspaceId } },
    }));
    const workspaceWide = platformAdmin || member && hasPermission(grants, actor.id, 'teaching.class.scope_all', { type: 'workspace', id: workspaceId });
    const allows = (permission: PermissionKey, classId?: string) => permission === 'teaching.billing.read'
      ? user.lifecycleType === 'staff' && member && hasPermission(grants, actor.id, permission, { type: 'workspace', id: workspaceId })
      : platformAdmin || member && hasTeachingPermission(grants, actor.id, permission, workspaceId, classId);
    return { allows, member, platformAdmin, workspaceWide, grants, userStatus: user.status, userWorkspaceId: user.cloudWorkspaceId ?? null };
  }

  async summarize(userId: string) {
    const mode = platformRbacMode();
    // Shadow grants are diagnostic only, including in the browser and MCP session.
    if (mode !== 'enforce') return { rbacMode: mode };
    const [assignments, account] = await Promise.all([this.grants(userId),
      runInSystemCloudWorkspaceScope(() => this.prisma.platformUser.findUnique({ where: { id: userId }, include: accountAccessInclude }))]);
    let grants = assignments.filter(grant => grant.status === 'active' && grant.userStatus === 'active');
    const enrollment = account?.lifecycleType === 'class_managed' ? account.classEnrollments[0] : null;
    const canStudy = Boolean(enrollment && !accountAccessIssue(account));
    let feeWorkspaceId: string | undefined;
    if (!isPlatformAdmin(grants, userId, false, 'enforce')) {
      const workspaceId = account?.status === 'active' ? account.cloudWorkspaceId : null;
      const member = workspaceId ? await this.prisma.workspaceMembership.findUnique({ where: { userId_cloudWorkspaceId: { userId, cloudWorkspaceId: workspaceId } } }) : null;
      if (account?.lifecycleType === 'staff' && workspaceId && member && hasPermission(grants, userId, 'teaching.billing.read', { type: 'workspace', id: workspaceId })
        && hasCurrentOidcIdentity(account) && !accountAccessIssue(account)
        && await this.prisma.cloudWorkspace.findFirst({ where: { id: workspaceId, archivedAt: null }, select: { id: true } })) {
        feeWorkspaceId = workspaceId;
      }
      const classGrants = grants.filter(grant => grant.scopeType === 'class').map(grant => grant.scopeId);
      const classIds = new Set(workspaceId && classGrants.length ? (await this.prisma.teachingClass.findMany({ where: { id: { in: classGrants },
        cloudWorkspaceId: workspaceId, deletedAt: null, teachers: { some: { userId } } }, select: { id: true } })).map(row => row.id) : []);
      grants = grants.filter(grant => grant.overrideEffect === 'deny' || grant.scopeType === 'platform' || Boolean(workspaceId)
        && (grant.scopeType === 'workspace' ? grant.scopeId === workspaceId : classIds.has(grant.scopeId)))
        .map(grant => {
          if (grant.overrideEffect === 'deny') return grant;
          const basePerms = grant.overrideEffect === 'grant'
            ? grant.permissions.filter(isPermission)
            : effectivePermissions(grant.roleKey, grant.permissions);
          return { ...grant, roleKey: '', permissions: basePerms.filter(permission => {
            if (permission === 'teaching.billing.read') return Boolean(feeWorkspaceId && grant.scopeType === 'workspace' && grant.scopeId === feeWorkspaceId);
            if (permission === 'module.assessment.access' || permission === 'learning.task.participate') return canStudy && grant.scopeType === 'platform';
            if (permission === 'module.range.access' || permission.startsWith('range.')) return Boolean(workspaceId);
            if (permission === 'module.teaching.access' || permission.startsWith('teaching.') || permission === 'iam.user.create_learner') return Boolean(member);
            return true;
          }) };
        });
    }
    const positiveGrants = grants.filter(grant => grant.overrideEffect !== 'deny');
    const roles = new Map<string, { id: string; name: string }>();
    for (const grant of positiveGrants) {
      if (!grant.overrideEffect && grant.roleId && grant.roleName?.trim()) {
        roles.set(grant.roleId, { id: grant.roleId, name: grant.roleName });
      }
    }
    const modules = modulesFor(grants, userId, feeWorkspaceId).filter(module => module !== 'assessment' || canStudy
      && hasPermission(grants, userId, 'learning.task.participate', { type: 'platform' }));
    const summaryPermissions = (grant: AccessGrant) => {
      const target: AccessTarget = grant.scopeType === 'platform' ? { type: 'platform' } : { type: grant.scopeType, id: grant.scopeId };
      const raw = grant.overrideEffect === 'grant' || grant.roleKey === ''
        ? grant.permissions.filter(isPermission)
        : effectivePermissions(grant.roleKey, grant.permissions);
      return raw.filter(permission => !isPermissionDenied(grants, userId, permission, target));
    };
    const permissionGrants = positiveGrants
      .map((grant) => ({ scopeType: grant.scopeType, scopeId: grant.scopeId, permissions: summaryPermissions(grant) }))
      .filter((grant) => grant.permissions.length > 0);
    return {
      rbacMode: mode, modules, workspaceOptional: !modules.includes('range'),
      roles: [...roles.values()].sort((left, right) => left.id.localeCompare(right.id)),
      accountLifecycle: account?.lifecycleType,
      ...(enrollment ? { username: enrollment.username!, learnerLogin: { username: enrollment.username!, classId: enrollment.classId, classCode: enrollment.class.code },
        currentClass: { name: enrollment.class.name, expiresAt: enrollment.class.expiresAt?.toISOString() ?? null } } : {}),
      permissions: [...new Set(permissionGrants.filter((grant) => grant.scopeType === 'platform')
        .flatMap((grant) => grant.permissions))],
      // Keep grants scoped; an A-write/B-read union must never drive buttons in B.
      permissionGrants,
    };
  }

  async ensurePresetRoles() {
    await runInSystemCloudWorkspaceScope(async () => {
      const keys = Object.keys(PRESET_ROLES) as PresetRoleKey[];
      const existing = new Set((await this.prisma.platformRole.findMany({ where: { key: { in: keys } }, select: { key: true } })).map(row => row.key));
      for (const key of keys) {
        if (existing.has(key)) continue;
        const role = PRESET_ROLES[key];
        await this.prisma.platformRole.upsert({
          where: { key },
          create: { id: PRESET_ROLE_IDS[key], key, name: role.name, description: role.description, preset: true,
            permissions: { create: role.permissions.map((permission) => ({ permission })) } },
          update: {},
        });
      }
    });
  }
}

export async function workspaceOperatorGrants(access: PlatformAccessService | undefined, tx: Prisma.TransactionClient, actorId: string, scope: CloudWorkspaceScope) {
  const target = { type: 'workspace', id: scope.cloudWorkspaceId } as const;
  const [grants, user, provisioning, workspace, membership] = await Promise.all([
    access?.grants(actorId, tx),
    tx.platformUser.findUnique({ where: { id: actorId }, include: accountAccessInclude }),
    tx.identityProvisioning.findFirst({ where: { platformUserId: actorId, NOT: { phase: 'completed' } }, select: { phase: true } }),
    tx.cloudWorkspace.findFirst({ where: { id: target.id, provider: scope.provider, accountUid: scope.accountUid,
      isReadOnly: false, archivedAt: null }, select: { id: true } }),
    tx.workspaceMembership.findUnique({ where: { userId_cloudWorkspaceId: { userId: actorId, cloudWorkspaceId: target.id } }, select: { userId: true } }),
  ]);
  if (!grants || !user || !workspace || user.lifecycleType !== 'staff' || !hasCurrentOidcIdentity(user) || accountAccessIssue(user)
    || provisioningBlocksAccess(provisioning?.phase ?? null)
    || !(isPlatformAdmin(grants, actorId, false, 'enforce') || user.cloudWorkspaceId === target.id && membership)
    || !hasPermission(grants, actorId, 'module.range.access', target)) {
    throw new ForbiddenException('当前账号没有此实例的委派操作权限。');
  }
  return grants;
}
