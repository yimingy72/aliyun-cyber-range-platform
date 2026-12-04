import type { AccountAccessSnapshot } from '@aliyun-cyber-range/database/account-lifecycle';

export function isClassBlock(reason: string) {
  return /^(class_expired|class_unassigned):[^:]+:[^:]+:[0-9]+$/.test(reason);
}
export function classBlockReason(kind: 'class_expired' | 'class_unassigned', classId: string, enrollmentId: string, version: number) {
  return `${kind}:${encodeURIComponent(classId)}:${encodeURIComponent(enrollmentId)}:${version}`;
}
export function currentClassIssue(account: AccountAccessSnapshot, now = new Date()) {
  if (account.lifecycleType !== 'class_managed') return null;
  const row = account.classEnrollments[0];
  if (account.classEnrollments.length !== 1 || !row || row.legacyReviewRequired || row.removedAt || !row.normalizedUsername || row.class.deletedAt) return 'class_unassigned';
  if (!row.class.expiresAt) return 'class_review_required';
  if (row.class.expiresAt <= now) return 'class_expired';
  if (!account.cloudWorkspaceId || row.class.cloudWorkspaceId !== account.cloudWorkspaceId || !row.class.cloudWorkspace
    || row.class.cloudWorkspace.archivedAt || row.class.cloudWorkspace.isReadOnly || !row.class.cloudWorkspace.accountUid) return 'fixed_workspace_unavailable';
  return null;
}
export function nonClassBlocks(reasons: string[]) { return reasons.filter(reason => !isClassBlock(reason)); }
