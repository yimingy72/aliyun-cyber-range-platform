export type ClassSnapshot = {
  id: string;
  lifecycleVersion?: number;
  name: string;
  code?: string;
  expiresAt?: string | null;
  cloudWorkspaceId?: string | null;
  cloudWorkspace?: { id: string; displayName: string; provider: 'alibaba_cloud' | 'tencent_cloud' | 'openstack' } | null;
  createdByUserId: string;
  deletedAt: string | null;
  teacherIds: string[];
  activeLearnerIds: string[];
  openTaskCount: number;
  scheduledTaskCount: number;
};

export type LearnerCandidate = {
  id: string;
  username: string;
  displayName: string | null;
  studentNo: string | null;
  status: 'active' | 'disabled';
  roleKeys: string[];
};

export function canManageClass(classRow: ClassSnapshot, actorId: string, platformAdmin: boolean) {
  return !classRow.deletedAt && (platformAdmin || classRow.teacherIds.includes(actorId));
}

export function visibleClassIds(classes: readonly ClassSnapshot[], actorId: string, platformAdmin: boolean) {
  return classes.filter((classRow) => canManageClass(classRow, actorId, platformAdmin)).map((classRow) => classRow.id);
}

export function unbindTeacher(classRow: ClassSnapshot, actorId: string, teacherId: string, confirmSelf: boolean, platformAdmin: boolean) {
  if (!canManageClass(classRow, actorId, platformAdmin)) return { ok: false as const, code: 'not_found' as const };
  if (!classRow.teacherIds.includes(teacherId)) return { ok: false as const, code: 'not_bound' as const };
  if (classRow.teacherIds.length <= 1) return { ok: false as const, code: 'last_teacher' as const };
  if (actorId === teacherId && !confirmSelf) {
    return { ok: false as const, code: 'confirm_self_unbind' as const, message: '解除自己的绑定后，将失去该班管理入口。' };
  }
  return {
    ok: true as const,
    teacherIds: classRow.teacherIds.filter((id) => id !== teacherId),
    lostAccess: actorId === teacherId && !platformAdmin,
  };
}

export function deleteClass(classRow: ClassSnapshot, actorId: string, platformAdmin: boolean) {
  if (!canManageClass(classRow, actorId, platformAdmin)) return { ok: false as const, code: 'not_found' as const };
  if (classRow.openTaskCount > 0 || classRow.scheduledTaskCount > 0) return { ok: false as const, code: 'open_tasks' as const };
  return { ok: true as const, cancelDrafts: true, retainAccounts: true, retainScores: true };
}

export function adjustEnrollment(input: {
  managedClassIds: readonly string[];
  learnerId: string;
  memberships: readonly { classId: string; active: boolean }[];
  addClassIds: readonly string[];
  removeClassIds: readonly string[];
}) {
  const managed = new Set(input.managedClassIds);
  if ([...input.addClassIds, ...input.removeClassIds].some((classId) => !managed.has(classId))) {
    return { ok: false as const, code: 'not_found' as const };
  }
  const next = new Map(input.memberships.map((item) => [item.classId, item.active]));
  for (const classId of input.removeClassIds) next.set(classId, false);
  for (const classId of input.addClassIds) next.set(classId, true);
  const unchangedOutside = input.memberships.filter((item) => !managed.has(item.classId))
    .every((item) => next.get(item.classId) === item.active);
  return { ok: true as const, memberships: [...next].map(([classId, active]) => ({ classId, active })), unchangedOutside };
}

export function exactLearnerMatch(candidates: readonly LearnerCandidate[], query: { username?: string; studentNo?: string }, platformAdmin: boolean) {
  const username = query.username?.trim() ?? '';
  const studentNo = query.studentNo?.trim() ?? '';
  if (!username && !studentNo) return { ok: false as const, code: 'query_required' as const };
  if (username.includes('%') || username.includes('*') || studentNo.includes('%') || studentNo.includes('*')) {
    return { ok: false as const, code: 'exact_query_required' as const };
  }
  const matches = candidates.filter((candidate) => (username ? candidate.username === username : true)
    && (studentNo ? candidate.studentNo === studentNo : true));
  if (matches.length !== 1) return { ok: false as const, code: 'not_found' as const };
  const match = matches[0];
  if (match.status !== 'active') return { ok: false as const, code: 'disabled_account' as const };
  const managementRole = match.roleKeys.some((roleKey) => roleKey !== 'learner');
  if (managementRole && !platformAdmin) return { ok: false as const, code: 'identity_conflict' as const };
  return {
    ok: true as const,
    learner: {
      id: match.id,
      username: match.username,
      displayName: match.displayName,
      studentNo: match.studentNo,
      ...(platformAdmin ? { roleKeys: match.roleKeys } : {}),
    },
  };
}

export function canBindTeacher(roleKeys: readonly string[]) {
  return roleKeys.includes('teacher') || roleKeys.includes('platform_admin');
}

export function groupManagedLearners(rows: readonly { userId: string; username: string; displayName: string | null; studentNo: string | null; classId: string; className: string; cloudWorkspaceId?: string | null; cloudWorkspace?: ClassSnapshot['cloudWorkspace'] }[]) {
  const grouped = new Map<string, { id: string; username: string; displayName: string | null; studentNo: string | null; classes: { id: string; name: string; cloudWorkspaceId: string | null; cloudWorkspace: ClassSnapshot['cloudWorkspace']; workspaceBindingStatus: 'bound' | 'pending' }[] }>();
  for (const row of rows) {
    const current = grouped.get(row.userId) ?? { id: row.userId, username: row.username, displayName: row.displayName, studentNo: row.studentNo, classes: [] };
    if (!current.classes.some((item) => item.id === row.classId)) current.classes.push({ id: row.classId, name: row.className,
      cloudWorkspaceId: row.cloudWorkspaceId ?? null, cloudWorkspace: row.cloudWorkspace ?? null, workspaceBindingStatus: row.cloudWorkspaceId ? 'bound' : 'pending' });
    grouped.set(row.userId, current);
  }
  return [...grouped.values()];
}
