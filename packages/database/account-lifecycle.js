// One predicate for API and MCP: roles never change the lifecycle of an account.
exports.accountAccessIssue = function accountAccessIssue(account, now = new Date()) {
  if (account?.accountDeletedAt) return 'account_deleted';
  if (!account || account.status !== 'active') return 'account_disabled';
  if (account.accessBlockReasons.length) return account.accessBlockReasons[0];
  if (account.lifecycleType === 'legacy_review') return 'identity_review_required';
  if (account.lifecycleType === 'staff') return null;
  if (account.lifecycleType !== 'class_managed') return 'identity_review_required';
  if (process.env.PLATFORM_RBAC_MODE?.trim() !== 'enforce') return 'learner_access_requires_enforce';
  const enrollments = Array.isArray(account.classEnrollments) ? account.classEnrollments : [];
  const active = enrollments.filter(e => e && !e.legacyReviewRequired && !e.removedAt && Boolean(e.normalizedUsername) && e.class && !e.class.deletedAt);
  if (!active.length) return 'current_class_required';
  if (!account.cloudWorkspaceId || active.some(e => e.class.cloudWorkspaceId !== account.cloudWorkspaceId)) return 'fixed_workspace_unavailable';
  if (active.every(e => !e.class.expiresAt)) return 'class_expiry_review_required';
  const unexpired = active.filter(e => e.class.expiresAt && e.class.expiresAt > now);
  if (!unexpired.length) return 'class_expired';
  if (!unexpired.some(e => e.class.cloudWorkspace && !e.class.cloudWorkspace.archivedAt && !e.class.cloudWorkspace.isReadOnly && e.class.cloudWorkspace.accountUid)) {
    return 'fixed_workspace_unavailable';
  }
  return null;
};

exports.accountAccessInclude = {
  classEnrollments: {
    where: { removedAt: null, legacyReviewRequired: false },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: { class: { include: { cloudWorkspace: true } } },
  },
};
