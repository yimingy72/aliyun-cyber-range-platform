// One predicate for API and MCP: roles never change the lifecycle of an account.
exports.accountAccessIssue = function accountAccessIssue(account, now = new Date()) {
  if (account?.accountDeletedAt) return 'account_deleted';
  if (!account || account.status !== 'active') return 'account_disabled';
  if (account.accessBlockReasons.length) return account.accessBlockReasons[0];
  if (account.lifecycleType === 'legacy_review') return 'identity_review_required';
  if (account.lifecycleType === 'staff') return null;
  if (account.lifecycleType !== 'class_managed') return 'identity_review_required';
  if (process.env.PLATFORM_RBAC_MODE?.trim() !== 'enforce') return 'learner_access_requires_enforce';
  const enrollment = account.classEnrollments[0];
  if (account.classEnrollments.length !== 1 || enrollment.legacyReviewRequired || enrollment.removedAt || !enrollment.normalizedUsername) return 'current_class_required';
  const target = enrollment.class;
  if (!target || target.deletedAt) return 'current_class_required';
  if (!target.expiresAt) return 'class_expiry_review_required';
  if (target.expiresAt <= now) return 'class_expired';
  if (!account.cloudWorkspaceId || account.cloudWorkspaceId !== target.cloudWorkspaceId || !target.cloudWorkspace
    || target.cloudWorkspace.archivedAt || target.cloudWorkspace.isReadOnly || !target.cloudWorkspace.accountUid) return 'fixed_workspace_unavailable';
  return null;
};

exports.accountAccessInclude = {
  classEnrollments: { where: { removedAt: null, legacyReviewRequired: false }, include: { class: { include: { cloudWorkspace: true } } } },
};
