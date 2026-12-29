import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { getCurrentCloudWorkspaceId, getCurrentCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type { PermissionKey } from '../authorization/permission-catalog';
import type { SessionUserProfile } from '../auth/admin-auth.types';
import type { HistoryJobTimeline, RangeInstanceMode } from './admin-record.types';
import type { PrismaDb } from '../database/admin-transactions.service';
import { listHistoryJobTimelineQuery } from '../database/admin-queries';

type InstanceOwnerActor = Pick<SessionUserProfile, 'role' | 'rbacMode' | 'isPlatformManager'>;
type InstanceReader = InstanceOwnerActor & Pick<SessionUserProfile, 'permissions' | 'cloudWorkspaceId'>;

export function canAccessAllInstanceOwners(user?: InstanceOwnerActor) {
  return user?.rbacMode === 'enforce' ? user.isPlatformManager === true : user?.role === 'admin';
}

export function hasWorkspaceInstanceReadAll(user: InstanceReader | undefined, mode: RangeInstanceMode) {
  if (user?.rbacMode !== 'enforce') return false;
  const workspace = getCurrentCloudWorkspaceId();
  if (!workspace || workspace !== user.cloudWorkspaceId) return false;
  const permission = mode === 'single' ? 'range.instance.read' : 'range.orchestration.read';
  return Boolean(user.permissions?.includes(permission) && user.permissions.includes(`${permission}_all`));
}

export function workspaceInstanceOperationScope(user: InstanceReader & Pick<SessionUserProfile, 'id'>, permissions: readonly PermissionKey[]) {
  const scope = getCurrentCloudWorkspaceScope();
  if (!scope || 'system' in scope || scope.isReadOnly || !scope.accountUid || scope.actorUserId !== user.id
    || user.rbacMode !== 'enforce' || !user.isPlatformManager && scope.cloudWorkspaceId !== user.cloudWorkspaceId
    || !permissions.every(permission => user.permissions?.includes(permission))) return null;
  return scope;
}

export function listAllReadableInstanceOwners(user: InstanceReader | undefined, mode: RangeInstanceMode, owner: string = 'mine') {
  return owner === 'all' && hasWorkspaceInstanceReadAll(user, mode) ? true : listAllInstanceOwners(user, owner);
}

export function listAllInstanceOwners(user?: InstanceOwnerActor, owner: string = 'mine') {
  if (owner === 'mine') return false;
  if (owner !== 'all') throw new BadRequestException('owner must be mine or all');
  if (!canAccessAllInstanceOwners(user)) throw new ForbiddenException('Only administrators can list all users’ instances');
  return true;
}

export async function instanceHistoryJobs(prisma: PrismaDb, mode: RangeInstanceMode, user: (InstanceReader & { id: string }) | undefined,
  rows: readonly { id: string }[], requested: boolean) {
  if (!requested || !user) return null;
  const grouped = new Map<string, HistoryJobTimeline[]>();
  if (!rows.length || user.rbacMode === 'enforce' && !user.permissions?.includes('range.job.read')) return grouped;
  const owner = canAccessAllInstanceOwners(user) || hasWorkspaceInstanceReadAll(user, mode) ? undefined : { id: user.id, legacy: user.rbacMode !== 'enforce' };
  const jobs = await listHistoryJobTimelineQuery(prisma, mode, rows.map(row => row.id), owner);
  for (const job of jobs) {
    const existing = grouped.get(job.rangeInstanceId);
    if (existing) existing.push(job);
    else grouped.set(job.rangeInstanceId, [job]);
  }
  return grouped;
}
