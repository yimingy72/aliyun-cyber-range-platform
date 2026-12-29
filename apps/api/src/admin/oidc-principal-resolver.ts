import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import { randomUUID } from 'node:crypto';
import { ForbiddenException, Injectable, Optional, UnauthorizedException } from '@nestjs/common';

import { getCurrentCloudWorkspaceId, runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { KeycloakIdentityService, usesKeycloakRoles } from '../auth/keycloak-identity.service';
import { roleHasPermission, platformRbacMode } from '../authorization/permission-catalog';
import { CORE_PLATFORM_ADMIN_PERMISSIONS } from '../authorization/platform-access';
import { provisioningBlocksAccess } from '../identity/import-policy';
import { PrismaService } from '../database/prisma.service';

type ResolveOidcPrincipalInput = {
  issuer: string;
  subject: string;
};

@Injectable()
export class OidcPrincipalResolver {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly identity?: KeycloakIdentityService,
  ) {}

  private findByOidc(issuer: string, subject: string) {
    return this.prisma.platformUser.findUnique({ where: { oidcIssuer_oidcSubject: { oidcIssuer: issuer, oidcSubject: subject } } });
  }

  private createUser(input: { id: string; username: string; cloudWorkspaceId: string | null; isPlatformManager?: boolean; passwordHash: string; oidcIssuer: string; oidcSubject: string; role: 'admin' | 'user' }) {
    return this.prisma.platformUser.create({
      data: {
        id: input.id, username: input.username, loginUsername: input.username,
        cloudWorkspaceId: input.isPlatformManager ? null : input.cloudWorkspaceId ?? getCurrentCloudWorkspaceId() ?? 'legacy-unbound',
        isPlatformManager: input.isPlatformManager ?? false, selectedCloudWorkspaceId: null,
        passwordHash: input.passwordHash, oidcIssuer: input.oidcIssuer, oidcSubject: input.oidcSubject,
        role: input.role, status: 'active',
      },
    });
  }

  async resolve(input: ResolveOidcPrincipalInput, browserToken?: string) {
    if (platformRbacMode() === 'enforce') return this.resolveEnforced(input, browserToken);
    if (usesKeycloakRoles()) {
      if (!this.identity || !this.prisma) throw new UnauthorizedException('Keycloak identity is not configured');
      const identity = await this.identity.resolve(input.subject, browserToken);
      return runInSystemCloudWorkspaceScope(async () => {
        const existing = await this.findByOidc(input.issuer, input.subject);
        if (existing) await this.assertLifecycle(existing.id);
        if (identity.role === 'admin') {
          const user = existing ?? await this.createIdentity(input, identity.username, null, true);
          // Keep persisted home-workspace and ownership records unchanged when an existing user is promoted.
          return { ...user, role: 'admin' as const, isPlatformManager: true, cloudWorkspaceId: null, status: 'active' as const };
        }
        const [workspaceId] = identity.workspaceIds;
        if (identity.workspaceIds.length !== 1 || !workspaceId ||
          (existing && existing.cloudWorkspaceId !== workspaceId && !existing.isPlatformManager)) {
          throw new ForbiddenException('No matching cloud workspace assignment');
        }
        const workspace = await this.prisma.cloudWorkspace.findUnique({ where: { id: workspaceId } });
        if (!workspace || workspace.archivedAt) throw new ForbiddenException('Cloud workspace is unavailable');
        if (existing) return { ...existing, role: identity.role, cloudWorkspaceId: workspaceId, isPlatformManager: false, status: 'active' as const };
        try {
          return await this.createUser({
            id: randomUUID(), username: identity.username, cloudWorkspaceId: workspaceId, passwordHash: '',
            oidcIssuer: input.issuer, oidcSubject: input.subject, role: identity.role,
          });
        } catch (error) {
          if ((error as { code?: string }).code !== 'P2002') throw error;
          const created = await this.findByOidc(input.issuer, input.subject);
          if (!created || created.cloudWorkspaceId !== workspaceId || created.isPlatformManager) {
            throw new ForbiddenException('Existing platform account requires an explicit identity binding');
          }
          await this.assertLifecycle(created.id);
          return { ...created, role: identity.role, status: 'active' as const };
        }
      });
    }
    const user = await runInSystemCloudWorkspaceScope(() => this.findByOidc(input.issuer, input.subject));

    if (!user || user.status !== 'active') {
      throw new UnauthorizedException('OIDC principal is not mapped to an active platform user');
    }

    await this.assertLifecycle(user.id);
    return user;
  }

  private async resolveEnforced(input: ResolveOidcPrincipalInput, browserToken?: string) {
    const db = this.prisma;
    if (!this.identity || !db) throw new UnauthorizedException('Keycloak identity is not configured');
    await this.identity.confirmActive(input.subject, browserToken);
    return runInSystemCloudWorkspaceScope(async () => {
      const account = await db.platformUser.findUnique({ where: { oidcIssuer_oidcSubject: { oidcIssuer: input.issuer, oidcSubject: input.subject } },
        include: accountAccessInclude });
      if (!account || account.status !== 'active') {
        throw new UnauthorizedException('OIDC principal is not mapped to an active platform user');
      }
      const issue = accountAccessIssue(account);
      if (issue) throw new UnauthorizedException(`账号当前不可用：${issue}`);
      const { classEnrollments: _enrollments, ...existing } = account;
      const [pending, grants, overrides] = await Promise.all([
        db.identityProvisioning.findFirst({ where: { platformUserId: existing.id, NOT: { phase: 'completed' } }, select: { phase: true } }),
        db.userRoleAssignment.findMany({ where: { userId: existing.id, status: 'active' },
          select: { scopeType: true, scopeId: true, role: { select: { key: true,
            permissions: { where: { permission: 'module.range.access' }, select: { permission: true } } } } } }),
        db.userPermissionOverride?.findMany
          ? db.userPermissionOverride.findMany({ where: { userId: existing.id }, select: { permission: true, effect: true, scopeType: true, scopeId: true } })
          : Promise.resolve([]),
      ]);
      if (provisioningBlocksAccess(pending?.phase ?? null)) throw new UnauthorizedException('账号开通尚未完成');
      const grantOverrides = overrides.filter((item) => item.effect === 'grant');
      const denyOverrides = overrides.filter((item) => item.effect === 'deny');
      if (grants.length === 0 && grantOverrides.length === 0) throw new ForbiddenException('No platform role is assigned');
      const platformAdmin = grants.some((grant) => grant.role.key === 'platform_admin' && grant.scopeType === 'platform')
        && !CORE_PLATFORM_ADMIN_PERMISSIONS.some((permission) => denyOverrides.some((item) => item.scopeType === 'platform' && item.permission === permission));
      const rangeDenied = denyOverrides.some((item) => item.permission === 'module.range.access'
        && (item.scopeType === 'platform' || item.scopeType === 'workspace' && item.scopeId === existing.cloudWorkspaceId));
      const hasRange = !rangeDenied && (grants.some((grant) => (platformAdmin || Boolean(existing.cloudWorkspaceId)
        && (grant.scopeType === 'platform' || grant.scopeType === 'workspace' && grant.scopeId === existing.cloudWorkspaceId))
        && roleHasPermission(grant.role.key, grant.role.permissions.map(item => item.permission), 'module.range.access'))
        || grantOverrides.some((item) => item.permission === 'module.range.access'
          && (item.scopeType === 'platform' || Boolean(existing.cloudWorkspaceId) && item.scopeType === 'workspace' && item.scopeId === existing.cloudWorkspaceId)));
      return {
        ...existing,
        role: platformAdmin ? 'admin' as const : 'user' as const,
        isPlatformManager: platformAdmin,
        status: 'active' as const,
        cloudWorkspaceId: existing.cloudWorkspaceId,
        workspaceOptional: !hasRange,
      };
    });
  }


  private async assertLifecycle(userId: string) {
    if (!this.prisma) return;
    const issue = await runInSystemCloudWorkspaceScope(async () => accountAccessIssue(await this.prisma!.platformUser.findUnique({
      where: { id: userId }, include: accountAccessInclude,
    })));
    if (issue) throw new UnauthorizedException(`账号当前不可用：${issue}`);
  }

  private async createIdentity(input: ResolveOidcPrincipalInput, username: string, cloudWorkspaceId: string | null, isPlatformManager: boolean) {
    try {
      return await this.createUser({
        id: randomUUID(), username, cloudWorkspaceId, isPlatformManager, passwordHash: '',
        oidcIssuer: input.issuer, oidcSubject: input.subject, role: isPlatformManager ? 'admin' : 'user',
      });
    } catch (error) {
      if ((error as { code?: string }).code !== 'P2002') throw error;
      const created = await this.findByOidc(input.issuer, input.subject);
      if (!created) throw new ForbiddenException('Existing platform account requires an explicit identity binding');
      await this.assertLifecycle(created.id);
      return created;
    }
  }
}
