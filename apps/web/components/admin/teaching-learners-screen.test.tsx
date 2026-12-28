import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApiError } from '@/lib/admin-api';
import type { AdminProfile } from '@/lib/admin-types';
import type { TeachingClass, TeachingLearnerAccountActions } from '@/lib/teaching-api';

const mocks = vi.hoisted(() => ({
  learners: vi.fn(), classes: vi.fn(), learner: vi.fn(), addLearner: vi.fn(), remove: vi.fn(), transfer: vi.fn(),
  rename: vi.fn(), operations: vi.fn(), create: vi.fn(), operation: vi.fn(), accountActions: vi.fn(),
  deleteAccount: vi.fn(), resetPassword: vi.fn(), claimCredential: vi.fn(), passwordRecord: vi.fn(),
  bulkReset: vi.fn(), resetBatch: vi.fn(), download: vi.fn(), saveFile: vi.fn(),
  workspace: { id: 'space-a', isReadOnly: false },
  router: { replace: vi.fn(), push: vi.fn() },
  route: { path: '/admin/teaching/learners', query: '' },
  session: { token: 'teacher-token', isReady: true, profile: { id: 'teacher' } },
}));
vi.mock('next/navigation', () => ({ useRouter: () => mocks.router, usePathname: () => mocks.route.path, useSearchParams: () => new URLSearchParams(mocks.route.query) }));
vi.mock('./use-admin-session', () => ({ useAdminSession: () => mocks.session }));
vi.mock('./cloud-workspace-provider', () => ({
  useCloudWorkspace: () => ({ isReady: true, isSwitching: false, workspace: mocks.workspace, profile: teacher }),
  cloudProviderLabel: () => '阿里云',
}));
vi.mock('./account-password-record', async original => ({ ...(await original<typeof import('./account-password-record')>()), saveFile: mocks.saveFile }));
vi.mock('@/lib/teaching-api', async original => ({
  ...(await original<typeof import('@/lib/teaching-api')>()),
  createTeachingPasswordReset: mocks.bulkReset, fetchTeachingPasswordReset: mocks.resetBatch,
  downloadTeachingClassAccounts: mocks.download, fetchManagedLearnerPage: mocks.learners,
  fetchTeachingClasses: mocks.classes, fetchTeachingLearner: mocks.learner, addLearnerToClass: mocks.addLearner,
  removeClassLearner: mocks.remove, transferClassLearner: mocks.transfer, renameTeachingLearner: mocks.rename,
  fetchTeachingLearnerOperations: mocks.operations, createTeachingLearner: mocks.create,
  fetchTeachingLearnerOperation: mocks.operation, fetchTeachingLearnerAccountActions: mocks.accountActions,
  deleteTeachingLearnerAccount: mocks.deleteAccount, resetTeachingLearnerPassword: mocks.resetPassword,
  claimTeachingLearnerCredential: mocks.claimCredential, readTeachingLearnerPassword: mocks.passwordRecord,
}));

import { TeachingLearnersScreen } from './teaching-learners-screen';
import { TeachingLearnerDetailScreen } from './teaching-learner-detail-screen';

const permissions = ['teaching.class.read', 'teaching.class.manage', 'iam.user.create_learner', 'teaching.learner.reset_password', 'teaching.learner.password.read'];
let teacher: AdminProfile = { id: 'teacher', username: 'teacher', role: 'user', rbacMode: 'enforce', isPlatformManager: false, permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions }] };
const classA: TeachingClass = { id: 'class-a', name: '网络安全一班', code: 'CLASS-A', expiresAt: '2099-12-31T10:00:00.000Z', createdByUserId: 'teacher', teacherIds: ['teacher'], learnerCount: 1, cloudWorkspaceId: 'space-a', cloudWorkspace: null, workspaceBindingStatus: 'bound', lifecycleVersion: 3 };
const accountActions: TeachingLearnerAccountActions = { identityVersion: 7, credentialVersion: 2, allowedActions: { disable: true, enable: false, resetPassword: true, delete: true }, blockedReason: null, deleteImpact: { loginAccount: 'delete', history: 'retained', activities: null, environments: null, resourceRecovery: 'not_integrated' } };
const learner = { accountActions, id: 'stable-user-id', username: '中文学员', displayName: '历史显示名', studentNo: null, email: null, status: 'active' as const, accountState: 'active' as const, currentClassId: classA.id, expiresAt: classA.expiresAt, classes: [classA] };
const deletedOperation = { id: 'delete-op', operationId: 'delete-op', userId: learner.id, type: 'learner_delete', state: 'completed', status: 'completed', stage: 'completed', accountDeletedAt: '2026-11-15T12:00:00Z', message: '登录账号已删除。', effects: { enrollment: 'closed', resourceRecovery: 'not_integrated' }, allowedActions: { retry: false, reconcile: false, claimCredential: false } };

async function openRowMoreMenu(username: string) {
  fireEvent.keyDown(screen.getByRole('button', { name: `学员“${username}”的更多操作` }), { key: 'Enter' });
  return screen.findByRole('menu');
}

beforeEach(() => {
  vi.clearAllMocks(); mocks.route.path = '/admin/teaching/learners'; mocks.route.query = ''; mocks.session.profile.id = 'teacher';
  mocks.workspace.isReadOnly = false;
  teacher = { id: 'teacher', username: 'teacher', role: 'user', rbacMode: 'enforce', isPlatformManager: false, permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions }] };
  mocks.classes.mockResolvedValue([classA]);
  mocks.learners.mockResolvedValue({ items: [learner], total: 1, page: 1, pageSize: 25 });
  mocks.learner.mockResolvedValue(learner); mocks.accountActions.mockResolvedValue(accountActions);
  mocks.deleteAccount.mockResolvedValue(deletedOperation);
  mocks.operations.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 25 });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => undefined });
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false });
});
afterEach(() => { cleanup(); window.sessionStorage.clear(); window.history.replaceState(null, '', '/'); });

describe('TeachingLearnersScreen & TeachingLearnerDetailScreen core invariants', () => {
  it('clears learner details on revoked mutation, while isolating 403 PASSWORD_READ_FORBIDDEN to password region only', async () => {
    mocks.passwordRecord.mockRejectedValueOnce(new AdminApiError(403, '无权查看保存密码。', { code: 'PASSWORD_READ_FORBIDDEN' }));
    render(<TeachingLearnerDetailScreen learnerId={learner.id} />);
    await screen.findByRole('heading', { name: '中文学员' });
    fireEvent.click(screen.getByRole('button', { name: '查看密码' }));
    await within(screen.getByRole('region', { name: '账号密码' })).findByText('无权查看保存密码。');
    expect(screen.getByRole('heading', { name: '中文学员' })).toBeTruthy();

    mocks.remove.mockRejectedValueOnce(new AdminApiError(403, '管理范围已变化。'));
    fireEvent.click(screen.getByRole('button', { name: '移出班级' }));
    fireEvent.click(screen.getByRole('button', { name: '确认移出' }));
    await screen.findByText('管理范围已变化。');
    expect(screen.queryByRole('heading', { name: '中文学员' })).toBeNull();
  });

  it('removes deleted learner from active list and refreshes parent class summary', async () => {
    mocks.route.path = '/admin/teaching/classes/class-a';
    const changed = vi.fn();
    mocks.learners.mockResolvedValueOnce({ items: [learner], total: 1, page: 1, pageSize: 25 }).mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 25 });
    render(<TeachingLearnersScreen routeClassId="class-a" embedded onChanged={changed} />);
    await screen.findByRole('button', { name: '中文学员' });
    fireEvent.click(within(await openRowMoreMenu('中文学员')).getByRole('menuitem', { name: '删除' }));
    await waitFor(() => expect((screen.getByRole('button', { name: '确认删除' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: '中文学员' })).toBeNull();
  });

  it('aborts in-flight password export and drops late blob when permissions change', async () => {
    mocks.route.path = '/admin/teaching/classes/class-a';
    let finish!: (blob: Blob) => void;
    mocks.download.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const view = render(<TeachingLearnersScreen routeClassId={classA.id} embedded />);
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择中文学员' }));
    fireEvent.click(screen.getByRole('button', { name: '导出账号 Excel' }));
    const signal = mocks.download.mock.calls[0]![4].signal as AbortSignal;

    teacher = { ...teacher, permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['teaching.class.read'] }] };
    view.rerender(<TeachingLearnersScreen routeClassId={classA.id} embedded />);
    expect(signal.aborted).toBe(true);
    await act(async () => finish(new Blob(['late workbook'])));
    expect(mocks.saveFile).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: '导出账号 Excel' })).toBeNull();
  });

  it('clears bulk selection when active operator identity changes', async () => {
    mocks.route.path = '/admin/teaching/classes/class-a';
    const view = render(<TeachingLearnersScreen routeClassId={classA.id} embedded />);
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择中文学员' }));
    expect(screen.getByText('已选 1 人')).toBeTruthy();
    mocks.session.profile.id = 'other-user';
    view.rerender(<TeachingLearnersScreen routeClassId={classA.id} embedded />);
    expect(screen.queryByRole('group', { name: '学员批量操作' })).toBeNull();
  });
});
