import type { AccountAccessSnapshot } from '@aliyun-cyber-range/database/account-lifecycle';

export function isClassBlock(reason: string) {
  return /^(class_expired|class_unassigned):[^:]+:[^:]+:[0-9]+$/.test(reason);
}
export function classBlockReason(kind: 'class_expired' | 'class_unassigned', classId: string, enrollmentId: string, version: number) {
  return `${kind}:${encodeURIComponent(classId)}:${encodeURIComponent(enrollmentId)}:${version}`;
}
export function currentClassIssue(account: AccountAccessSnapshot, now = new Date()) {
  if (account.lifecycleType !== 'class_managed') return null;
  const active = account.classEnrollments.filter(row => row && !row.legacyReviewRequired && !row.removedAt && Boolean(row.normalizedUsername) && row.class && !row.class.deletedAt);
  if (!active.length) return 'class_unassigned';
  if (!account.cloudWorkspaceId || active.some(row => row.class.cloudWorkspaceId !== account.cloudWorkspaceId)) return 'fixed_workspace_unavailable';
  if (active.every(row => !row.class.expiresAt)) return 'class_review_required';
  const unexpired = active.filter(row => row.class.expiresAt && row.class.expiresAt > now);
  if (!unexpired.length) return 'class_expired';
  if (!unexpired.some(row => row.class.cloudWorkspace && !row.class.cloudWorkspace.archivedAt && !row.class.cloudWorkspace.isReadOnly && row.class.cloudWorkspace.accountUid)) {
    return 'fixed_workspace_unavailable';
  }
  return null;
}
export function nonClassBlocks(reasons: string[]) { return reasons.filter(reason => !isClassBlock(reason)); }
