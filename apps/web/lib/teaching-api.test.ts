import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearAdminSession, writeAdminSession } from './admin-auth-storage';
import { setCloudWorkspaceSelection } from './cloud-workspace-selection';
import {
  addLearnerToClass, bindClassTeacher, confirmTeachingImport, createTeachingClass,
  createTeachingPasswordReset, deleteTeachingClass, deleteTeachingLearnerAccount,
  downloadTeachingImport, downloadTeachingPasswordResetPasswords,
  fetchLegacyTeachingImports, fetchManagedLearnerPage, fetchTeachingClasses,
  fetchTeachingClassPage, fetchTeachingImport, fetchTeachingImports,
  fetchTeachingLearnerAccountActions, fetchTeachingLearnerOperations,
  fetchTeachingPasswordReset, fetchTeachingTeacherCandidates, hasTeachingPermission,
  previewSingleClassImport, readTeachingImportPasswords, readTeachingLearnerPassword,
  readTeachingPasswordResetPasswords, reconcileLegacyTeachingImport,
  resetTeachingLearnerPassword, unbindClassTeacher, updateTeachingImport,
  updateTeachingLearnerAccountStatus, claimTeachingLearnerCredential,
} from './teaching-api';
import type { AdminProfile } from './admin-types';

const base = 'https://fixture.invalid';
const request = vi.fn();
beforeEach(() => {
  vi.clearAllMocks(); window.localStorage.clear(); window.sessionStorage.clear(); clearAdminSession();
  writeAdminSession({ token: 'token', profile: { id: 'teacher', username: 'teacher', role: 'user' } });
  setCloudWorkspaceSelection('teacher', 'space-a');
  request.mockImplementation(async () => new Response('{}')); vi.stubGlobal('fetch', request);
});
afterEach(() => vi.unstubAllGlobals());

describe('teaching API workspace and permission contract', () => {
  it('scopes lists to the selected workspace and keeps global viewing explicit', async () => {
    const signal = new AbortController().signal;
    await fetchTeachingClasses(base, 'token', { workspaceId: 'space-a', signal });
    await fetchManagedLearnerPage(base, 'token', { workspaceId: 'space-b', page: 3, pageSize: 25, classId: 'c', search: ' 林 ', status: 'active' });
    await fetchTeachingClasses(base, 'token', { scope: 'all', workspaceId: null });
    expect(request.mock.calls[0]![1]).toMatchObject({ signal, headers: { 'x-cloud-workspace-id': 'space-a' } });
    expect(Object.fromEntries(new URL(request.mock.calls[1]![0]).searchParams)).toEqual({ page: '3', pageSize: '25', classId: 'c', search: '林', status: 'active' });
    expect(request.mock.calls[1]![1].headers['x-cloud-workspace-id']).toBe('space-b');
    expect(request.mock.calls[2]![1].headers['x-cloud-workspace-id']).toBeUndefined();
  });

  it('freezes mutations and learner lifecycle writes to the submitting workspace', async () => {
    setCloudWorkspaceSelection('teacher', 'space-b');
    const options = { workspaceId: 'space-a' };
    await createTeachingClass(base, 'token', 'A班', '2099-12-31T10:00:00.000Z', { ...options, teacherIds: ['t'], operationId: 'op-1' });
    await bindClassTeacher(base, 'token', 'class/a', 'other', options);
    await unbindClassTeacher(base, 'token', 'class/a', 'teacher', true, options);
    await deleteTeachingClass(base, 'token', 'class/a', options);
    await addLearnerToClass(base, 'token', 'class/a', 'learner', options);
    await fetchTeachingLearnerAccountActions(base, 'token', 'learner/a', options);
    await updateTeachingLearnerAccountStatus(base, 'token', 'learner/a', { operationId: 's', expectedVersion: 7, status: 'disabled' }, options);
    await resetTeachingLearnerPassword(base, 'token', 'learner/a', { operationId: 'p', expectedVersion: 8, password: 'ControlledPassword!23' }, options);
    await deleteTeachingLearnerAccount(base, 'token', 'learner/a', { operationId: 'd', expectedVersion: 9 }, options);
    expect(request.mock.calls.every(call => call[1].headers['x-cloud-workspace-id'] === 'space-a')).toBe(true);
    expect(request.mock.calls[1]![0]).toContain('/class%2Fa/teachers');
    expect(JSON.parse(request.mock.calls[0]![1].body)).toMatchObject({ teacherIds: ['t'], operationId: 'op-1' });
  });

  it('enforces workspace/class scope and rbacMode=enforce in hasTeachingPermission', () => {
    const profile: AdminProfile = { id: 'teacher', username: 'teacher', role: 'user', rbacMode: 'enforce', permissionGrants: [
      { scopeType: 'workspace', scopeId: 'space-a', permissions: ['teaching.class.manage'] },
      { scopeType: 'class', scopeId: 'class-b', permissions: ['teaching.class.manage'] },
    ] };
    expect(hasTeachingPermission(profile, 'teaching.class.manage', 'space-a')).toBe(true);
    expect(hasTeachingPermission(profile, 'teaching.class.manage', 'space-b')).toBe(false);
    expect(hasTeachingPermission(profile, 'teaching.class.manage', 'space-b', 'class-b')).toBe(true);
    expect(hasTeachingPermission({ ...profile, rbacMode: 'shadow' }, 'teaching.class.manage', 'space-a')).toBe(false);
  });

  it('handles import preview/confirm/downloads, legacy reconcile, saved passwords, and batch resets without caching', async () => {
    const signal = new AbortController().signal;
    const options = { workspaceId: 'space-a', signal };
    request.mockResolvedValueOnce(new Response(JSON.stringify({ items: [{ id: 't1' }], truncated: false })));
    await expect(fetchTeachingTeacherCandidates(base, 'token', 'class-a', '王', options)).resolves.toEqual([{ id: 't1' }]);
    await fetchTeachingClassPage(base, 'token', { workspaceId: 'space-a', page: 2, teacherId: 't' });
    await fetchTeachingLearnerOperations(base, 'token', 2, { workspaceId: 'space-a', userId: 'u' });
    await previewSingleClassImport(base, 'token', 'class/a', { filename: 'a.xlsx', contentBase64: 'Zg==' }, options);
    await confirmTeachingImport(base, 'token', 'class/a', { operationId: 'b1', expectedVersion: 7, filename: 'a.csv', contentBase64: 'Zg==', createLineNumbers: [2], skipLineNumbers: [3] }, options);
    await fetchTeachingImports(base, 'token', { workspaceId: 'space-a', classId: 'class/a', page: 2, pageSize: 25 });
    await fetchTeachingImport(base, 'token', 'b1', { workspaceId: 'space-a', page: 3 });
    await updateTeachingImport(base, 'token', 'b1', 'retry', 9, options);
    await downloadTeachingImport(base, 'token', 'b1', null, options);
    await downloadTeachingImport(base, 'token', 'b1', ['op-1'], options);
    await fetchLegacyTeachingImports(base, 'token', { workspaceId: 'space-a', classId: 'old', page: 2 });
    await reconcileLegacyTeachingImport(base, 'token', 'batch/a', 'row/a', { expectedSnapshot: 's', subject: 'sub', issuer: 'iss' }, options);
    await readTeachingLearnerPassword(base, 'token', 'user/a', options);
    await claimTeachingLearnerCredential(base, 'token', 'op/a', options);
    await readTeachingImportPasswords(base, 'token', 'batch/a', ['op-a'], options);
    await createTeachingPasswordReset(base, 'token', { operationId: 'r1', confirmPasswordReplacement: true, items: [{ userId: 'u', expectedIdentityVersion: 7, expectedCredentialVersion: 3 }] }, options);
    await fetchTeachingPasswordReset(base, 'token', 'r1', { ...options, page: 2 });
    await readTeachingPasswordResetPasswords(base, 'token', 'r1', ['op-a'], options);
    await downloadTeachingPasswordResetPasswords(base, 'token', 'r1', ['op-a'], options);
    expect(request.mock.calls.every(call => call[1].headers['x-cloud-workspace-id'] === 'space-a')).toBe(true);
    expect(request.mock.calls.at(-1)![0]).toBe(`${base}/admin/teaching/learner-password-resets/r1/password-records.xlsx`);
    expect(request.mock.calls.at(-1)![1].cache).toBe('no-store');
  });
});
