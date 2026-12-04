import { lifecycleLabels, type PlatformAccount } from '@/lib/platform-accounts-api';

export function accountClassLabel(account: PlatformAccount) {
  if (account.accountLifecycle === 'class_managed') {
    return account.classes.find(item => item.id === account.learnerLogin?.classId)?.name ?? '未关联当前班级';
  }
  const names = account.classes.map(item => item.name).join('、');
  return names ? `${account.classes.some(item => item.relation === 'teacher') ? '管理班级 · ' : ''}${names}` : '未关联班级';
}

export function accountStatusLabel(account: PlatformAccount) {
  if (account.accountLifecycle === 'class_managed') return account.status === 'active' && !account.accessIssue ? '有效' : '已停用';
  if (account.accountLifecycle === 'legacy_review' || account.accessIssue === 'identity_review_required'
    || !account.cloudWorkspaceId && !account.cloudWorkspace?.displayName && !account.assignments.some(item =>
      item.status === 'active' && item.scopeType === 'platform' && item.role.key === 'platform_admin')) return '待核验';
  return account.status === 'active' ? '启用' : '停用';
}

export function accountDisplayUsername(account: PlatformAccount) {
  if (account.accountLifecycle !== 'class_managed') return account.loginUsername;
  return account.learnerLogin?.username ?? (account.displayName && account.displayName !== account.loginUsername ? account.displayName : '用户名待核验');
}

export function accountTargetLabel(account: PlatformAccount) {
  const username = accountDisplayUsername(account);
  return [username, account.displayName && account.displayName !== username && account.displayName !== account.loginUsername ? account.displayName : null,
    lifecycleLabels[account.accountLifecycle], accountClassLabel(account)].filter(Boolean).join(' · ');
}
