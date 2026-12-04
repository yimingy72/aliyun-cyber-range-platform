import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearAdminSession, writeAdminSession } from './admin-auth-storage';
import { setCloudWorkspaceSelection } from './cloud-workspace-selection';
import { createTeachingPasswordReset, fetchTeachingPasswordReset, readTeachingPasswordResetPasswords, downloadTeachingPasswordResetPasswords, readTeachingLearnerPassword, readTeachingImportPasswords, claimTeachingLearnerCredential, stopTeachingCredentialRecovery, fetchTeachingCredentialRecoveryCandidates, createTeachingCredentialRecovery, fetchTeachingCredentialRecoveries, fetchTeachingCredentialRecovery, retryTeachingCredentialRecovery, fetchLegacyTeachingImports, fetchLegacyTeachingImport, reconcileLegacyTeachingImport, confirmTeachingImport, fetchTeachingImports, fetchTeachingImport, updateTeachingImport, downloadTeachingImport, addLearnerToClass, bindClassTeacher, confirmAccountImport, confirmTeachingClassWorkspace, createTeachingClass,
  deleteTeachingClass, deleteTeachingLearnerAccount, fetchTeachingLearnerAccountActions, resetTeachingLearnerPassword, updateTeachingLearnerAccountStatus, fetchManagedLearners, fetchManagedLearnerPage, fetchTeachingClasses, fetchTeachingClassPage, fetchTeachingCreateTeacherCandidates, fetchTeachingTeacherCandidates, fetchTeachingLearnerOperations, hasTeachingPermission, lookupLearner, previewAccountImport, previewSingleClassImport, unbindClassTeacher } from './teaching-api';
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

describe('teaching API workspace contract', () => {
  it('scopes lists to the selected workspace and makes global viewing explicit', async () => {
    const signal = new AbortController().signal;
    await fetchTeachingClasses(base, 'token', { workspaceId: 'space-a', signal });
    await fetchManagedLearners(base, 'token', { workspaceId: 'space-b', signal });
    await fetchTeachingClasses(base, 'token', { scope: 'all', workspaceId: null });
    await fetchManagedLearners(base, 'token', { scope: 'all', workspaceId: null });
    expect(request.mock.calls.map(call => call[0])).toEqual([
      `${base}/admin/teaching/classes`, `${base}/admin/teaching/learners`,
      `${base}/admin/teaching/classes?scope=all`, `${base}/admin/teaching/learners?scope=all`,
    ]);
    expect(request.mock.calls[0][1]).toMatchObject({ signal, headers: { 'x-cloud-workspace-id': 'space-a' } });
    expect(request.mock.calls[1][1].headers['x-cloud-workspace-id']).toBe('space-b');
    expect(request.mock.calls[2][1].headers['x-cloud-workspace-id']).toBeUndefined();
    expect(request.mock.calls[3][1].headers['x-cloud-workspace-id']).toBeUndefined();
  });
  it('freezes every teaching and import operation to its submitting workspace', async () => {
    setCloudWorkspaceSelection('teacher', 'space-b');
    const options = { workspaceId: 'space-a' };
    await createTeachingClass(base, 'token', 'A班', '2099-12-31T10:00:00.000Z', options);
    await bindClassTeacher(base, 'token', 'class/a', 'other', options);
    await unbindClassTeacher(base, 'token', 'class/a', 'teacher', true, options);
    await deleteTeachingClass(base, 'token', 'class/a', options);
    await lookupLearner(base, 'token', { username: 'existing', studentNo: '001' }, options);
    await addLearnerToClass(base, 'token', 'class/a', 'learner', options);
    await previewAccountImport(base, 'token', 'learners.csv', 'ZmlsZQ==', options);
    await confirmAccountImport(base, 'token', 'learners.csv', 'ZmlsZQ==', options);
    expect(request.mock.calls.every(call => call[1].headers['x-cloud-workspace-id'] === 'space-a')).toBe(true);
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({ name: 'A班', expiresAt: '2099-12-31T10:00:00.000Z' });
    expect(request.mock.calls[0][0]).not.toContain('scope=all');
    expect(request.mock.calls[1][0]).toContain('/class%2Fa/teachers');
  });
  it('confirms pending class ownership with the current target header and no overriding body', async () => {
    await confirmTeachingClassWorkspace(base, 'token', 'old/class', { workspaceId: 'space-a' });
    expect(request).toHaveBeenCalledWith(`${base}/admin/teaching/classes/old%2Fclass/workspace`, expect.objectContaining({
      method: 'POST', headers: expect.objectContaining({ 'x-cloud-workspace-id': 'space-a' }),
    }));
    expect(request.mock.calls[0][1].body).toBeUndefined();
  });
  it('keeps write permissions in their granted workspace or class', () => {
    const profile: AdminProfile = { id: 'teacher', username: 'teacher', role: 'user', rbacMode: 'enforce', permissionGrants: [
      { scopeType: 'workspace', scopeId: 'space-a', permissions: ['teaching.class.manage'] },
      { scopeType: 'workspace', scopeId: 'space-b', permissions: ['teaching.class.read'] },
      { scopeType: 'class', scopeId: 'class-b', permissions: ['teaching.class.manage'] },
    ] };
    expect(hasTeachingPermission(profile, 'teaching.class.manage', 'space-a')).toBe(true);
    expect(hasTeachingPermission(profile, 'teaching.class.manage', 'space-b')).toBe(false);
    expect(hasTeachingPermission(profile, 'teaching.class.manage', 'space-b', 'class-b')).toBe(true);
    expect(hasTeachingPermission(profile, 'teaching.class.manage', 'space-b', 'other-class')).toBe(false);
    expect(hasTeachingPermission({ ...profile, rbacMode: 'shadow' }, 'teaching.class.manage', 'space-a')).toBe(false);
  });
});

it('reads the candidate envelope and queries durable receipts in the explicit space', async () => {
  const candidate = { id: 'other', loginUsername: 'other', displayName: '其他老师' };
  request.mockResolvedValueOnce(new Response(JSON.stringify({ items: [candidate], truncated: false })));
  await expect(fetchTeachingTeacherCandidates(base, 'token', 'class-a', '其他', { workspaceId: 'space-a' })).resolves.toEqual([candidate]);
  await fetchTeachingLearnerOperations(base, 'token', 2, { workspaceId: 'space-a' });
  expect(request.mock.calls[1][0]).toContain('learner-operations?page=2');
  expect(request.mock.calls[1][1].headers['x-cloud-workspace-id']).toBe('space-a');
});


it('sends server paging and filters without changing the workspace', async () => {
  await fetchManagedLearnerPage(base, 'token', { workspaceId: 'space-a', page: 3, pageSize: 25, classId: 'c', search: ' 林 ', status: 'active' });
  await fetchTeachingClassPage(base, 'token', { workspaceId: 'space-a', page: 2, teacherId: 't', status: 'takeover' });
  await fetchTeachingLearnerOperations(base, 'token', 1, { workspaceId: 'space-a', userId: 'u', classId: 'c' });
  const urls = request.mock.calls.map(call => new URL(call[0]));
  expect(Object.fromEntries(urls[0].searchParams)).toEqual({ page: '3', pageSize: '25', classId: 'c', search: '林', status: 'active' });
  expect(urls[1].searchParams.get('teacherId')).toBe('t');
  expect(urls[2].searchParams.get('userId')).toBe('u');
  expect(request.mock.calls.every(call => call[1].headers['x-cloud-workspace-id'] === 'space-a')).toBe(true);
});

it('creates a class with selected teachers and the original operation id', async () => {
  request.mockResolvedValueOnce(new Response(JSON.stringify({ items: [], truncated: false })));
  await fetchTeachingCreateTeacherCandidates(base, 'token', '王', { workspaceId: 'space-a' });
  await createTeachingClass(base, 'token', '一班', '2099-12-31T10:00:00Z', { workspaceId: 'space-a', teacherIds: ['t'], operationId: 'same-operation' });
  expect(new URL(request.mock.calls[0][0]).pathname).toBe('/admin/teaching/classes/teachers/candidates');
  expect(JSON.parse(request.mock.calls[1][1].body)).toMatchObject({ teacherIds: ['t'], operationId: 'same-operation' });
});


it('uses scoped learner lifecycle endpoints with the durable operation and server identity version', async () => {
  const options = { workspaceId: 'space-a' };
  await fetchTeachingLearnerAccountActions(base, 'token', 'learner/a', options);
  await updateTeachingLearnerAccountStatus(base, 'token', 'learner/a', { operationId: 'status-op', expectedVersion: 7, status: 'disabled' }, options);
  await resetTeachingLearnerPassword(base, 'token', 'learner/a', { operationId: 'password-op', expectedVersion: 8, password: 'ControlledPassword!23' }, options);
  await deleteTeachingLearnerAccount(base, 'token', 'learner/a', { operationId: 'delete-op', expectedVersion: 9 }, options);
  expect(request.mock.calls.map(call => new URL(call[0]).pathname)).toEqual([
    '/admin/teaching/learners/learner%2Fa/account-actions', '/admin/teaching/learners/learner%2Fa/account-status',
    '/admin/teaching/learners/learner%2Fa/reset-password', '/admin/teaching/learners/learner%2Fa/delete-account',
  ]);
  expect(request.mock.calls.every(call => call[1].headers['x-cloud-workspace-id'] === 'space-a')).toBe(true);
  expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({ operationId: 'status-op', expectedVersion: 7, status: 'disabled' });
  expect(JSON.parse(request.mock.calls[3][1].body)).toEqual({ operationId: 'delete-op', expectedVersion: 9 });
});


it('previews only the selected class with the original file bytes and cancellation scope', async () => {
  const controller = new AbortController();
  await previewSingleClassImport(base, 'token', 'class/a', { filename: '学员.xlsx', contentBase64: 'ZmlsZQ==' }, { workspaceId: 'space-a', signal: controller.signal });
  expect(request).toHaveBeenCalledWith(`${base}/admin/teaching/classes/class%2Fa/imports/preview`, expect.objectContaining({ method: 'POST', signal: controller.signal, headers: expect.objectContaining({ 'x-cloud-workspace-id': 'space-a' }) }));
  expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({ filename: '学员.xlsx', contentBase64: 'ZmlsZQ==' });
});


it('confirms a durable batch with frozen decisions, pages the server and separates credential downloads', async () => {
  const input = { operationId: 'stable-id', expectedVersion: 7, filename: '原文件.csv', contentBase64: 'c2VjcmV0', createLineNumbers: [2], skipLineNumbers: [3] };
  await confirmTeachingImport(base, 'token', 'class/a', input, { workspaceId: 'space-a' });
  await fetchTeachingImports(base, 'token', { workspaceId: 'space-a', classId: 'class/a', page: 2, pageSize: 25 });
  await fetchTeachingImport(base, 'token', 'stable-id', { workspaceId: 'space-a', page: 3 });
  await updateTeachingImport(base, 'token', 'stable-id', 'retry', 9, { workspaceId: 'space-a' });
  await downloadTeachingImport(base, 'token', 'stable-id', null, { workspaceId: 'space-a' });
  await downloadTeachingImport(base, 'token', 'stable-id', ['original-op'], { workspaceId: 'space-a' });
  expect(JSON.parse(request.mock.calls[0][1].body)).toEqual(input);
  expect(new URL(request.mock.calls[0][0]).pathname).toBe('/admin/teaching/classes/class%2Fa/imports');
  expect(Object.fromEntries(new URL(request.mock.calls[1][0]).searchParams)).toEqual({ classId: 'class/a', page: '2', pageSize: '25' });
  expect(new URL(request.mock.calls[2][0]).searchParams.get('page')).toBe('3');
  expect(JSON.parse(request.mock.calls[3][1].body)).toEqual({ expectedRevision: 9 });
  expect(request.mock.calls[4][1].body).toBeUndefined();
  expect(request.mock.calls[4][0]).toContain('/result');
  expect(JSON.parse(request.mock.calls[5][1].body)).toEqual({ operationIds: ['original-op'] });
  expect(request.mock.calls.every(call => call[1].cache === 'no-store' && call[1].headers['x-cloud-workspace-id'] === 'space-a')).toBe(true);
});


it('reads and reconciles legacy rows with the immutable identity and snapshot in the fixed space', async () => {
  await fetchLegacyTeachingImports(base, 'token', { workspaceId: 'space-a', classId: 'old-class', page: 2, pageSize: 25 });
  await fetchLegacyTeachingImport(base, 'token', 'batch/a', 'row/a', { workspaceId: 'space-a' });
  await reconcileLegacyTeachingImport(base, 'token', 'batch/a', 'row/a', { expectedSnapshot: 'snapshot', subject: 'original-subject', issuer: 'local-issuer' }, { workspaceId: 'space-a' });
  expect(Object.fromEntries(new URL(request.mock.calls[0][0]).searchParams)).toEqual({ classId: 'old-class', page: '2', pageSize: '25' });
  expect(new URL(request.mock.calls[1][0]).pathname).toBe('/admin/identity/imports/batch%2Fa/rows/row%2Fa/reconciliation');
  expect(JSON.parse(request.mock.calls[2][1].body)).toEqual({ expectedSnapshot: 'snapshot', subject: 'original-subject', issuer: 'local-issuer' });
  expect(request.mock.calls.every(call => call[1].cache === 'no-store' && call[1].headers['x-cloud-workspace-id'] === 'space-a')).toBe(true);
});


it('uses persistent batch credential recovery endpoints with frozen targets and independent task reads', async () => {
  const items = Array.from({ length: 500 }, (_, index) => ({ rowId: `row-${index}`, sourceOperationId: `op-${index}`, expectedCredentialVersion: 4, expectedIdentityVersion: 7 }));
  await fetchTeachingCredentialRecoveryCandidates(base, 'token', 'batch/a', 'delivery_lost', { workspaceId: 'space-a', pageSize: 500 });
  await createTeachingCredentialRecovery(base, 'token', 'batch/a', { operationId: 'recovery-stable', mode: 'delivery_lost', confirmPasswordReplacement: true, items }, { workspaceId: 'space-a' });
  await fetchTeachingCredentialRecoveries(base, 'token', 'batch/a', { workspaceId: 'space-a' });
  await fetchTeachingCredentialRecovery(base, 'token', 'batch/a', 'recovery-stable', { workspaceId: 'space-a', pageSize: 500 });
  await retryTeachingCredentialRecovery(base, 'token', 'batch/a', 'recovery-stable', { workspaceId: 'space-a', regenerateExpiredMaterial: true });
  await stopTeachingCredentialRecovery(base, 'token', 'batch/a', 'recovery-stable', { workspaceId: 'space-a' });
  expect(Object.fromEntries(new URL(request.mock.calls[0][0]).searchParams)).toEqual({ mode: 'delivery_lost', page: '1', pageSize: '500' });
  expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({ operationId: 'recovery-stable', mode: 'delivery_lost', confirmPasswordReplacement: true, items });
  expect(new URL(request.mock.calls[3][0]).pathname).toBe('/admin/teaching/imports/batch%2Fa/credential-recoveries/recovery-stable');
  expect(request.mock.calls[4][1].method).toBe('POST');
  expect(JSON.parse(request.mock.calls[4][1].body)).toEqual({ regenerateExpiredMaterial: true });
  expect(new URL(request.mock.calls[5][0]).pathname).toBe('/admin/teaching/imports/batch%2Fa/credential-recoveries/recovery-stable/stop');
  expect(request.mock.calls.every(call => call[1].cache === 'no-store' && call[1].headers['x-cloud-workspace-id'] === 'space-a')).toBe(true);
});

it('reads saved learner passwords for the current scope and exact selected operations without caching', async () => {
  const signal = new AbortController().signal;
  const options = { workspaceId: 'space-a', signal };
  await readTeachingLearnerPassword(base, 'token', 'user/a', options);
  await claimTeachingLearnerCredential(base, 'token', 'op/a', options);
  await readTeachingImportPasswords(base, 'token', 'batch/a', ['op-a', 'op-b'], options);
  expect(request.mock.calls.map(call => call[0])).toEqual([`${base}/admin/teaching/learners/user%2Fa/password-record`, `${base}/admin/teaching/learner-operations/op%2Fa/credential`, `${base}/admin/teaching/imports/batch%2Fa/password-records`]);
  for (const [, init] of request.mock.calls) expect(init).toMatchObject({ method: 'POST', cache: 'no-store', signal, headers: expect.objectContaining({ 'x-cloud-workspace-id': 'space-a' }) });
  expect(JSON.parse(request.mock.calls[2][1].body)).toEqual({ operationIds: ['op-a', 'op-b'] });
});


it('keeps batch reset versions and operation id stable while reading and downloading exact success operations independently', async () => {
  const options = { workspaceId: 'space-a', signal: new AbortController().signal };
  const input = { operationId: 'batch-a', confirmPasswordReplacement: true as const, items: [{ userId: 'u', expectedIdentityVersion: 7, expectedCredentialVersion: 3 }] };
  await createTeachingPasswordReset(base, 'token', input, options);
  await fetchTeachingPasswordReset(base, 'token', 'batch/a', { ...options, page: 2 });
  await readTeachingPasswordResetPasswords(base, 'token', 'batch/a', ['op-a'], options);
  await downloadTeachingPasswordResetPasswords(base, 'token', 'batch/a', ['op-a'], options);
  expect(JSON.parse(request.mock.calls[0][1].body)).toEqual(input);
  expect(new URL(request.mock.calls[1][0]).searchParams.get('page')).toBe('2');
  expect(request.mock.calls[2][0]).toBe(`${base}/admin/teaching/learner-password-resets/batch%2Fa/password-records`);
  expect(request.mock.calls[3][0]).toBe(`${base}/admin/teaching/learner-password-resets/batch%2Fa/password-records.xlsx`);
  expect(JSON.parse(request.mock.calls[3][1].body)).toEqual({ operationIds: ['op-a'] });
  expect(request.mock.calls.every(call => call[1].cache === 'no-store' && call[1].signal === options.signal && call[1].headers['x-cloud-workspace-id'] === 'space-a')).toBe(true);
});
