import { effectivePermissions, LEARNER_SELF_PERMISSIONS, type PermissionKey } from '../authorization/permission-catalog';
import { hasTeachingPermission, type AccessGrant } from '../authorization/platform-access';
import { resolveOidcIssuer } from '../config/platform-public-url';

export const learnerActionPermissions = {
  disable: 'teaching.learner.disable', enable: 'teaching.learner.enable',
  reset_password: 'teaching.learner.reset_password', delete: 'teaching.learner.delete',
} as const satisfies Record<string, PermissionKey>;
export type LearnerAccountAction = keyof typeof learnerActionPermissions;
export const teacherDisableReason = (classId: string) => `teacher_manual_disabled:${classId}`;
export type LearnerAccountSnapshot = {
  id: string; lifecycleType: string; cloudWorkspaceId: string | null; role: string; isPlatformManager: boolean;
  oidcIssuer: string | null; oidcSubject: string | null; status: string; accountDeletedAt: Date | null;
  identitySyncVersion: number; credentialVersion?: number; identityActiveOperationId: string | null; identityDisabledByOperationId: string | null;
  accessBlockReasons: string[];
  roleAssignments: { status: string; scopeType: string; role: { key: string; permissions: { permission: string }[] } }[];
  classTeacherSeats: unknown[];
  classEnrollments: { id: string; classId: string; removedAt: Date | null; legacyReviewRequired: boolean;
    class: { deletedAt: Date | null; expiresAt: Date | null; cloudWorkspaceId: string | null } }[];
};
export function ordinaryLearnerIssue(user: LearnerAccountSnapshot): string | null {
  if (user.accountDeletedAt) return '登录账号已删除。';
  if (user.lifecycleType !== 'class_managed' || !user.oidcSubject || user.oidcIssuer !== resolveOidcIssuer()) return '身份关联待管理员核验。';
  if (user.role === 'admin' || user.isPlatformManager || user.classTeacherSeats.length) return '目标具有工作人员或管理权限，请交管理员处理。';
  const assignments = user.roleAssignments.filter(row => row.status !== 'revoked');
  const permissions = assignments.flatMap(row => effectivePermissions(row.role.key, row.role.permissions.map(item => item.permission)));
  if (!assignments.some(row => row.status === 'active' && row.scopeType === 'platform' && effectivePermissions(row.role.key, row.role.permissions.map(item => item.permission)).includes('account.self.read'))
    || permissions.some(permission => !LEARNER_SELF_PERMISSIONS.some(allowed => allowed === permission))) return '目标权限不属于普通学员，请交管理员核验。';
  const current = user.classEnrollments.filter(row => !row.removedAt && !row.legacyReviewRequired && !row.class.deletedAt);
  if (!current.length || !user.cloudWorkspaceId || current.some(row => row.class.cloudWorkspaceId !== user.cloudWorkspaceId)) return '当前班级或业务范围待核验。';
  return null;
}
export function learnerAccountActions(
  user: LearnerAccountSnapshot,
  actorId: string,
  grants: AccessGrant[],
  manageableClassIds?: ReadonlySet<string>,
) {
  const active = user.classEnrollments.filter(row => !row.removedAt && !row.legacyReviewRequired && !row.class.deletedAt);
  const canManageClass = (classId: string) => !manageableClassIds || manageableClassIds.has(classId);
  const issue = ordinaryLearnerIssue(user);
  const pending = Boolean(user.identityActiveOperationId || user.accessBlockReasons.some(reason => ['account_delete_pending', 'identity_sync_pending', 'password_reset_pending'].includes(reason)));
  const has = (action: LearnerAccountAction) => !issue && !pending && user.id !== actorId && Boolean(active.length && user.cloudWorkspaceId
    && active.some(row => canManageClass(row.classId) && hasTeachingPermission(grants, actorId, learnerActionPermissions[action], user.cloudWorkspaceId!, row.classId)));
  const canDeleteAll = !issue && !pending && user.id !== actorId && Boolean(active.length && user.cloudWorkspaceId
    && active.every(row => canManageClass(row.classId) && hasTeachingPermission(grants, actorId, learnerActionPermissions.delete, user.cloudWorkspaceId!, row.classId)));
  const hasTeacherDisable = user.accessBlockReasons.some(reason => reason.startsWith('teacher_manual_disabled:'));
  const disableReason = user.accessBlockReasons.length === 1 && user.accessBlockReasons[0].startsWith('teacher_manual_disabled:')
    ? user.accessBlockReasons[0] : null;
  const disabledEnrollment = disableReason
    ? active.find(row => teacherDisableReason(row.classId) === disableReason) : undefined;
  const now = new Date();
  const enable = !issue && !pending && user.id !== actorId
    && user.status === 'disabled' && Boolean(user.identityDisabledByOperationId)
    && Boolean(disabledEnrollment && user.cloudWorkspaceId
      && canManageClass(disabledEnrollment.classId)
      && hasTeachingPermission(grants, actorId, learnerActionPermissions.enable, user.cloudWorkspaceId, disabledEnrollment.classId)
      && disabledEnrollment.class.expiresAt && disabledEnrollment.class.expiresAt > now);
  return { identityVersion: user.identitySyncVersion, credentialVersion: user.credentialVersion ?? 0,
    allowedActions: { disable: has('disable') && !hasTeacherDisable, enable,
      resetPassword: has('reset_password'), delete: canDeleteAll },
    blockedReason: issue ?? (pending ? '账号身份操作尚未完成，请恢复原操作。' : null),
    deleteImpact: { loginAccount: 'delete' as const, history: 'retained' as const, activities: null, environments: null, resourceRecovery: 'not_integrated' as const } };
}
