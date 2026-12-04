import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import { hasCurrentOidcIdentity } from '../authorization/authorization-invariants';
import { effectivePermissions } from '../authorization/permission-catalog';
import { provisioningBlocksAccess } from '../identity/import-policy';
import { isClassBlock } from '../teaching/class-lifecycle-policy';

export async function readLearnerParticipation(tx: Prisma.TransactionClient, userIds: string[], now: Date) {
  const [users, pending] = await Promise.all([
    tx.platformUser.findMany({ where: { id: { in: userIds } }, include: {
      ...accountAccessInclude, roleAssignments: { where: { status: 'active', scopeType: 'platform', scopeId: '' }, include: { role: { include: { permissions: true } } } },
    } }),
    tx.identityProvisioning.findMany({ where: { platformUserId: { in: userIds }, NOT: { phase: 'completed' } },
      select: { platformUserId: true, phase: true } }),
  ]);
  const blocked = new Set(pending.filter(row => provisioningBlocksAccess(row.phase)).map(row => row.platformUserId));
  return new Map(users.map(user => {
    const current = user.classEnrollments[0];
    const permissions = new Set(user.roleAssignments.flatMap(row => effectivePermissions(row.role.key, row.role.permissions.map(item => item.permission))));
    const identityValid = user.lifecycleType === 'class_managed' && hasCurrentOidcIdentity(user);
    const participationAllowed = permissions.has('module.assessment.access') && permissions.has('learning.task.participate') && !blocked.has(user.id);
    const issue = !identityValid ? 'identity_unavailable' : !participationAllowed ? 'participation_unavailable' : accountAccessIssue(user, now);
    const classOwnedExpiry = identityValid && participationAllowed && user.accessBlockReasons.every(isClassBlock)
      && (user.status === 'active' || Boolean(user.classDisabledByOperationId && !user.identityDisabledByOperationId))
      && accountAccessIssue({ ...user, status: 'active', accessBlockReasons: [] }, now) === 'class_expired';
    return [user.id, { issue, current, classOwnedExpiry }] as const;
  }));
}
