import {
  adjustEnrollment,
  canBindTeacher,
  deleteClass,
  exactLearnerMatch,
  unbindTeacher,
  type ClassSnapshot,
} from '../src/teaching/class-policy';

const shared: ClassSnapshot = {
  id: 'class-a',
  name: '网络安全一班',
  createdByUserId: 'zhang',
  deletedAt: null,
  teacherIds: ['zhang', 'wang'],
  activeLearnerIds: ['student'],
  openTaskCount: 0,
  scheduledTaskCount: 0,
};

describe('class co-management', () => {
  it('lets every bound teacher manage the class, including one created by someone else', () => {
    expect(unbindTeacher(shared, 'wang', 'zhang', false, false)).toMatchObject({ ok: true, teacherIds: ['wang'] });
  });

  it('requires confirmation before a teacher removes their own binding and keeps the last teacher', () => {
    expect(unbindTeacher(shared, 'wang', 'wang', false, false)).toMatchObject({
      ok: false,
      code: 'confirm_self_unbind',
      message: '解除自己的绑定后，将失去该班管理入口。',
    });
    expect(unbindTeacher({ ...shared, teacherIds: ['wang'] }, 'wang', 'wang', true, false)).toMatchObject({ ok: false, code: 'last_teacher' });
  });

  it('does not reveal or change another class when adjusting membership', () => {
    const decision = adjustEnrollment({
      managedClassIds: ['class-a'],
      learnerId: 'student',
      memberships: [{ classId: 'class-a', active: true }, { classId: 'class-b', active: true }],
      addClassIds: [],
      removeClassIds: ['class-a'],
    });
    expect(decision).toMatchObject({
      ok: true,
      unchangedOutside: true,
      memberships: [{ classId: 'class-a', active: false }, { classId: 'class-b', active: true }],
    });
    expect(adjustEnrollment({
      managedClassIds: ['class-a'], learnerId: 'student', memberships: [], addClassIds: ['class-b'], removeClassIds: [],
    })).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('keeps accounts when a class is deleted and blocks unfinished tasks', () => {
    expect(deleteClass(shared, 'wang', false)).toMatchObject({ ok: true, retainAccounts: true, retainScores: true, cancelDrafts: true });
    expect(deleteClass({ ...shared, scheduledTaskCount: 1 }, 'wang', false)).toMatchObject({ ok: false, code: 'open_tasks' });
    expect(deleteClass(shared, 'li', false)).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('matches an existing learner exactly and does not expose management roles to a teacher', () => {
    const people = [
      { id: 's', username: 'student', displayName: '学员', studentNo: '2026001', status: 'active' as const, roleKeys: ['learner'] },
      { id: 't', username: 'teacher', displayName: '老师', studentNo: null, status: 'active' as const, roleKeys: ['teacher'] },
    ];
    expect(exactLearnerMatch(people, { username: 'stu' }, false)).toMatchObject({ ok: false, code: 'not_found' });
    expect(exactLearnerMatch(people, { username: 'student' }, false)).toMatchObject({ ok: true, learner: { id: 's' } });
    expect(exactLearnerMatch(people, { username: 'teacher' }, false)).toMatchObject({ ok: false, code: 'identity_conflict' });
    expect(exactLearnerMatch(people, { username: 'teacher' }, true).ok && exactLearnerMatch(people, { username: 'teacher' }, true)).toMatchObject({
      ok: true,
      learner: { roleKeys: ['teacher'] },
    });
    expect(canBindTeacher(['learner'])).toBe(false);
    expect(canBindTeacher(['teacher'])).toBe(true);
  });
});
