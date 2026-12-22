import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../database/prisma.service';
import { KeycloakIdentityService } from '../auth/keycloak-identity.service';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { planLegacyMigration, type MigrationAssignment } from './platform-access';
import { PRESET_ROLE_IDS, platformRbacMode } from './permission-catalog';
import { PlatformAccessService } from './platform-access.service';
import { lockAuthorization } from './authorization-invariants';
import { resolveOidcIssuer } from '../config/platform-public-url';

// Run with the API container's identity-read credentials. Default is a read-only report.
export async function reconcileLegacyRbac(prisma: PrismaService, identity: KeycloakIdentityService, apply: boolean) {
  if (platformRbacMode() === 'enforce') throw new Error('Migration must run before enforce; never resynchronize legacy roles after cutover.');
  const issuer = resolveOidcIssuer();
  if (!issuer) throw new Error('OIDC_ISSUER is required');
  return runInSystemCloudWorkspaceScope(async () => {
    const alreadyManaged = await prisma.userRoleAssignment.count({ where: { grantedByUserId: { not: null } } });
    if (apply && alreadyManaged) throw new Error('Platform grants already exist. Do not overwrite them by replaying a legacy migration.');
    const users = await prisma.platformUser.findMany({ orderBy: { id: 'asc' } });
    const reports: Array<{ userId: string; assignments: MigrationAssignment[]; reports: Array<{ code: string }> }> = [];
    for (const user of users) {
      if (user.status === 'disabled') {
        reports.push({ userId: user.id, assignments: [], reports: [{ code: 'disabled_kept' }] });
        continue;
      }
      if (!user.oidcSubject || user.oidcIssuer !== issuer) {
        reports.push({ userId: user.id, assignments: [], reports: [{ code: 'identity_binding_unverified' }] });
        continue;
      }
      let keycloak;
      try { keycloak = await identity.inspectMigrationIdentity(user.oidcSubject); }
      catch { reports.push({ userId: user.id, assignments: [], reports: [{ code: 'keycloak_verification_failed' }] }); continue; }
      if (!keycloak.enabled) {
        reports.push({ userId: user.id, assignments: [], reports: [{ code: 'disabled_kept' }] });
        continue;
      }
      const plan = planLegacyMigration({ id: user.id, status: user.status, dbRole: user.role, dbWorkspaceId: user.cloudWorkspaceId,
        isPlatformManager: user.isPlatformManager, keycloak });
      reports.push({ userId: user.id, ...plan });
    }
    // A partial identity lookup must never silently activate part of a migration.
    const blocked = reports.some(report => report.reports.some(item => !['disabled_kept'].includes(item.code)))
      || !reports.some(report => report.assignments.some(assignment => assignment.roleKey === 'platform_admin'));
    if (apply && blocked) throw new Error('Reconciliation contains unresolved accounts. Resolve the report before applying.');
    if (apply) {
      await new PlatformAccessService(prisma).ensurePresetRoles();
      await prisma.$transaction(async tx => {
        await lockAuthorization(tx);
        if (await tx.userRoleAssignment.count({ where: { grantedByUserId: { not: null } } })) {
          throw new Error('Platform grants changed during verification. Rerun the report; manual grants must be preserved.');
        }
        if (await tx.platformUser.count() !== users.length) throw new Error('Account inventory changed during verification. Rerun the report.');
        for (const user of users) {
          const current = await tx.platformUser.findUniqueOrThrow({ where: { id: user.id } });
          if (current.updatedAt.getTime() !== user.updatedAt.getTime() || current.oidcSubject !== user.oidcSubject
            || current.oidcIssuer !== user.oidcIssuer || current.cloudWorkspaceId !== user.cloudWorkspaceId) throw new Error('Accounts changed during verification. Rerun the report.');
        }
        await tx.userRoleAssignment.updateMany({ where: { grantedByUserId: null, OR: [{ id: { startsWith: 'legacy-admin-' } }, { id: { startsWith: 'legacy-author-' } }] },
          data: { status: 'revoked', revokedAt: new Date() } });
        for (const report of reports) for (const assignment of report.assignments) {
          const roleId = PRESET_ROLE_IDS[assignment.roleKey];
          const key = { userId: assignment.userId, roleId, scopeType: assignment.scopeType, scopeId: assignment.scopeId };
          await tx.userRoleAssignment.upsert({ where: { userId_roleId_scopeType_scopeId: key },
            create: { id: randomUUID(), ...key, grantedByUserId: 'migration:keycloak-verified' },
            update: { status: 'active', revokedAt: null, grantedByUserId: 'migration:keycloak-verified' } });
        }
      });
    }
    return { apply, blocked, accounts: reports };
  });
}

if (require.main === module) {
  const prisma = new PrismaService();
  reconcileLegacyRbac(prisma, new KeycloakIdentityService(), process.argv.includes('--apply'))
    .then(report => console.log(JSON.stringify(report, null, 2)))
    .catch(error => { console.error(error instanceof Error ? error.message : 'Reconciliation failed'); process.exitCode = 1; })
    .finally(() => prisma.$disconnect());
}
