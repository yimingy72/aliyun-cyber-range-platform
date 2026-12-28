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
