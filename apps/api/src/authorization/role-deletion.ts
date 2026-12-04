import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { createHash } from 'node:crypto';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { accountDirectoryScope } from '../identity/platform-accounts.service';
import { assertAuthorizationManagers, assertNoPendingLearnerIdentityOperations } from './authorization-invariants';
import { effectivePermissions } from './permission-catalog';
import { platformAuditData, recordPlatformAudit } from './platform-audit';

export const roleDeletionChanged = '角色或关联授权已变化，请重新查看删除影响并确认。';
const selectWorkspaceMessage = '请先在基础配置选择当前工作空间，再核对角色授权。';

async function deletionWorkspace(tx: Prisma.TransactionClient, request: AuthenticatedPlatformRequest) {
  const requested = request.headers['x-cloud-workspace-id'];
  if (requested !== undefined && (typeof requested !== 'string' || !requested.trim() || requested.length > 192)) {
    throw new BadRequestException('当前工作空间无效。');
  }
  const actor = await tx.platformUser.findUniqueOrThrow({ where: { id: request.adminUser.id }, select: { selectedCloudWorkspaceId: true } });
  const selected = actor.selectedCloudWorkspaceId;
  if (requested !== undefined && requested !== selected) {
    throw new ConflictException(selected ? '当前工作空间已变化，请刷新页面。' : selectWorkspaceMessage);
  }
  if (!selected) return null;
  const current = await tx.cloudWorkspace.findFirst({ where: { id: selected, archivedAt: null }, select: { id: true } });
  if (!current) throw new NotFoundException('当前工作空间不可用，请在基础配置中核对。');
  return current.id;
}

export async function readRoleDeletion(tx: Prisma.TransactionClient, request: AuthenticatedPlatformRequest, id: string, expectedRevision?: number) {
  const role = await tx.platformRole.findUnique({ where: { id }, include: { permissions: { orderBy: { permission: 'asc' } } } });
  if (!role) throw new NotFoundException('角色不存在。');
  if (role.preset) throw new ConflictException('预置角色不能删除。');
  if (expectedRevision !== undefined && role.revision !== expectedRevision) throw new ConflictException(roleDeletionChanged);

  const workspaceId = await deletionWorkspace(tx, request);
  const where = { roleId: id, status: { not: 'revoked' as const } };
  const grants = await tx.userRoleAssignment.findMany({ where, orderBy: { id: 'asc' } });
  const classIds = new Set(grants.filter(grant => grant.scopeType === 'class').map(grant => grant.scopeId));
  const classes = workspaceId && classIds.size
    ? await tx.teachingClass.findMany({ where: { id: { in: [...classIds] }, cloudWorkspaceId: workspaceId }, select: { id: true, name: true } })
    : [];
  const visibleClasses = new Map(classes.map(row => [row.id, row.name]));
  const scopedGrants = grants.filter(grant => grant.scopeType === 'platform' && grant.scopeId === ''
    || grant.scopeType === 'workspace' && grant.scopeId === workspaceId
    || grant.scopeType === 'class' && visibleClasses.has(grant.scopeId));
  const scopedUserIds = new Set(scopedGrants.map(grant => grant.userId));
  const visibleAccounts = scopedUserIds.size ? await tx.platformUser.findMany({
    where: { id: { in: [...scopedUserIds] }, accountDeletedAt: null, ...accountDirectoryScope(workspaceId) },
    orderBy: { id: 'asc' },
    select: { id: true, loginUsername: true, displayName: true, status: true },
  }) : [];
  const accountsById = new Map(visibleAccounts.map(account => [account.id, { ...account, scopeLabels: [] as string[] }]));
  const workspaces = await tx.cloudWorkspace.findMany({
    where: { id: { in: [...new Set(scopedGrants.filter(grant => grant.scopeType === 'workspace').map(grant => grant.scopeId))] } },
    select: { id: true, displayName: true },
  });
  const workspaceNames = new Map(workspaces.map(row => [row.id, row.displayName]));
  for (const grant of scopedGrants) {
    const label = grant.scopeType === 'platform' ? '平台' : grant.scopeType === 'workspace'
      ? `工作空间 · ${workspaceNames.get(grant.scopeId) || grant.scopeId}` : `班级 · ${visibleClasses.get(grant.scopeId) || grant.scopeId}`;
    accountsById.get(grant.userId)?.scopeLabels.push(label);
  }
  const accounts = [...accountsById.values()];
  const outsideScope = workspaceId
    ? '此角色包含当前管理范围内无法处理的授权。请在基础配置切换到对应工作空间，核对并撤销后再删除角色。'
    : selectWorkspaceMessage;
  const blockedReason = scopedGrants.length !== grants.length || accounts.length !== scopedUserIds.size
    ? outsideScope
    : await checkRoleDeletion(tx, role, scopedGrants, workspaceId ?? undefined);
  const impactToken = createHash('sha256').update(JSON.stringify([
    request.adminUser.id, workspaceId, role, grants, accounts, blockedReason,
  ])).digest('hex');
  return { role, accounts, blockedReason, impactToken };
}

async function checkRoleDeletion(tx: Prisma.TransactionClient, role: { id: string; key: string; permissions: { permission: string }[] },
  grants: { userId: string; status: string }[], workspaceId?: string) {
  const related = [...new Set(grants.map(grant => grant.userId))];
  try {
    await assertNoPendingLearnerIdentityOperations(tx, related);
    const provisioning = await tx.identityAccountOperation.findFirst({ where: {
      type: { in: ['create', 'adopt'] },
      state: { notIn: ['completed', 'failed', 'superseded'] },
      OR: [{ errorCode: null }, { errorCode: { not: 'role_changed' } }],
      requestData: { path: ['roles'], array_contains: [{ roleKey: role.key }] },
    }, select: { id: true } });
    if (provisioning) throw new ConflictException('此角色正在用于账号开通或纳管，请先在账号操作记录中核验原操作。');
    const active = [...new Set(grants.filter(grant => grant.status === 'active').map(grant => grant.userId))];
    if (active.length && effectivePermissions(role.key, role.permissions.map(item => item.permission)).includes('teaching.class.manage')) {
      await assertAuthorizationManagers(tx, false, active, false, { roleId: role.id, workspaceId });
    }
    return null;
  } catch (error) {
    if (error instanceof ConflictException) return error.message;
    throw error;
  }
}

export async function deleteRoleWithHistory(tx: Prisma.TransactionClient, request: AuthenticatedPlatformRequest,
  impact: Awaited<ReturnType<typeof readRoleDeletion>>) {
  const { role, accounts } = impact;
  const grants = await tx.userRoleAssignment.findMany({ where: { roleId: role.id }, orderBy: { id: 'asc' } });
  const revokedAt = new Date().toISOString();
  const history = grants.map(grant => platformAuditData(request,
    grant.status === 'revoked' ? 'platform_role_assignment_archive' : 'platform_role_revoke', grant.id, {
      roleId: role.id, roleKey: role.key, roleName: role.name, userId: grant.userId,
      scopeType: grant.scopeType, scopeId: grant.scopeId, grantedByUserId: grant.grantedByUserId,
      createdAt: grant.createdAt.toISOString(), status: 'revoked',
      before: { status: grant.status, revokedAt: grant.revokedAt?.toISOString() ?? null },
      after: { status: 'revoked', revokedAt: grant.status === 'revoked' ? grant.revokedAt?.toISOString() ?? null : revokedAt },
    }));
  if (history.length) {
    await tx.platformAuditEvent.createMany({ data: history });
    await tx.userRoleAssignment.deleteMany({ where: { roleId: role.id } });
  }
  await tx.platformRole.delete({ where: { id: role.id } });
  await recordPlatformAudit(tx, request, 'platform_role_delete', role.id, {
    before: { key: role.key, name: role.name, description: role.description, revision: role.revision,
      permissions: role.permissions.map(item => item.permission), createdAt: role.createdAt.toISOString() },
    affectedUsers: accounts.length,
  });
  return { id: role.id, deleted: true };
}
