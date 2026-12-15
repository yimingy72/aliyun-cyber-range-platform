import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApiError } from '@/lib/admin-api';
import type { AdminProfile } from '@/lib/admin-types';
import type { TeachingClass, TeachingLearnerAccountActions } from '@/lib/teaching-api';

const mocks = vi.hoisted(() => ({ learners: vi.fn(), classes: vi.fn(), learner: vi.fn(), remove: vi.fn(), transfer: vi.fn(), restore: vi.fn(), operations: vi.fn(), create: vi.fn(), operation: vi.fn(), accountActions: vi.fn(), deleteAccount: vi.fn(), resetPassword: vi.fn(), updateStatus: vi.fn(), claimCredential: vi.fn(), passwordRecord: vi.fn(), bulkReset: vi.fn(), resetBatch: vi.fn(),
  download: vi.fn(), saveFile: vi.fn(), workspace: { id: 'space-a', isReadOnly: false },
  router: { replace: vi.fn(), push: vi.fn() },
  route: { path: '/admin/teaching/learners', query: '' },
  session: { token: 'teacher-token', isReady: true, profile: { id: 'teacher' } },
}));
vi.mock('next/navigation', () => ({ useRouter: () => mocks.router, usePathname: () => mocks.route.path,
  useSearchParams: () => new URLSearchParams(mocks.route.query) }));
vi.mock('./use-admin-session', () => ({ useAdminSession: () => mocks.session }));
vi.mock('./cloud-workspace-provider', () => ({ useCloudWorkspace: () => ({ isReady: true, isSwitching: false,
  workspace: mocks.workspace, profile: teacher }), cloudProviderLabel: () => '阿里云' }));
vi.mock('./account-password-record', async original => ({ ...await original<typeof import('./account-password-record')>(), saveFile: mocks.saveFile }));
vi.mock('@/lib/teaching-api', async original => ({ ...await original<typeof import('@/lib/teaching-api')>(),
  createTeachingPasswordReset: mocks.bulkReset, fetchTeachingPasswordReset: mocks.resetBatch, downloadTeachingClassAccounts: mocks.download, fetchManagedLearnerPage: mocks.learners, fetchTeachingClasses: mocks.classes, fetchTeachingLearner: mocks.learner,
  removeClassLearner: mocks.remove, transferClassLearner: mocks.transfer, restoreClassLearner: mocks.restore, fetchTeachingLearnerOperations: mocks.operations, createTeachingLearner: mocks.create, fetchTeachingLearnerOperation: mocks.operation, fetchTeachingLearnerAccountActions: mocks.accountActions, deleteTeachingLearnerAccount: mocks.deleteAccount, resetTeachingLearnerPassword: mocks.resetPassword, updateTeachingLearnerAccountStatus: mocks.updateStatus, claimTeachingLearnerCredential: mocks.claimCredential, readTeachingLearnerPassword: mocks.passwordRecord }));

import { TeachingLearnersScreen } from './teaching-learners-screen';
import { TeachingLearnerDetailScreen } from './teaching-learner-detail-screen';

const permissions = ['teaching.class.read', 'teaching.class.manage', 'iam.user.create_learner', 'teaching.learner.reset_password'];
let teacher: AdminProfile = { id: 'teacher', username: 'teacher', role: 'user', rbacMode: 'enforce', isPlatformManager: false,
  permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions }] };
const classA: TeachingClass = { id: 'class-a', name: '网络安全一班', code: 'CLASS-A', expiresAt: '2099-12-31T10:00:00.000Z',
  createdByUserId: 'teacher', teacherIds: ['teacher'], learnerCount: 1, cloudWorkspaceId: 'space-a', cloudWorkspace: null,
  workspaceBindingStatus: 'bound', lifecycleVersion: 3 };
const classB: TeachingClass = { ...classA, id: 'class-b', name: '网络安全二班', code: 'CLASS-B', lifecycleVersion: 5 };
const accountActions: TeachingLearnerAccountActions = { identityVersion: 7, credentialVersion: 2, allowedActions: { disable: true, enable: false, resetPassword: true, delete: true }, blockedReason: null, deleteImpact: { loginAccount: 'delete', history: 'retained', activities: null, environments: null, resourceRecovery: 'not_integrated' } };
const learner = { accountActions, id: 'stable-user-id', username: '中文学员', displayName: '历史显示名', studentNo: 'old-number', email: 'old@example.test',
  status: 'active' as const, accountState: 'active' as const, currentClassId: classA.id, expiresAt: classA.expiresAt, classes: [classA] };

const deletedOperation = { id: 'delete-op', operationId: 'delete-op', userId: learner.id, type: 'learner_delete', state: 'completed', status: 'completed', stage: 'completed', accountDeletedAt: '2026-11-15T12:00:00Z', message: '登录账号已删除。', effects: { enrollment: 'closed', resourceRecovery: 'not_integrated' }, allowedActions: { retry: false, reconcile: false, claimCredential: false } };

beforeEach(() => {
  vi.clearAllMocks(); mocks.route.path = '/admin/teaching/learners'; mocks.route.query = ''; mocks.session.token = 'teacher-token'; mocks.session.profile.id = 'teacher';
  mocks.workspace.isReadOnly = false; teacher.permissionGrants![0].permissions = permissions;
  mocks.classes.mockResolvedValue([classA]);
  mocks.learners.mockResolvedValue({ items: [learner], total: 1, page: 1, pageSize: 25 });
  mocks.learner.mockResolvedValue(learner); mocks.accountActions.mockResolvedValue(accountActions);
  mocks.remove.mockResolvedValue({ removed: true }); mocks.transfer.mockResolvedValue({ classId: classB.id, learnerId: learner.id, transferred: true });
  mocks.restore.mockResolvedValue({ restored: true });
  mocks.deleteAccount.mockResolvedValue(deletedOperation);
  mocks.updateStatus.mockResolvedValue({ ...deletedOperation, id: 'status-op', operationId: 'status-op', type: 'learner_status', accountDeletedAt: null, message: '账号已禁用。' });
  const completed = { id: 'create-operation', operationId: 'create-operation', userId: learner.id, state: 'completed', message: '学员账号已创建。', allowedActions: { retry: false, reconcile: false, claimCredential: false } };
  mocks.create.mockResolvedValue(completed); mocks.operation.mockResolvedValue(completed);
  mocks.operations.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 25 });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => undefined });
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false });
});
afterEach(() => { cleanup(); window.sessionStorage.clear(); window.history.replaceState(null, '', '/'); });

describe('R0.3 learner list and stable details', () => {
  it('queries the requested server page and opens a compact learner detail modal on username click', async () => {
    mocks.route.query = 'classId=class-a&status=disabled&search=中文&page=3';
    mocks.learners.mockResolvedValue({ items: [{ ...learner, accountState: 'disabled' }], total: 60, page: 3, pageSize: 20 });
    render(<TeachingLearnersScreen />);
    const nameButton = await screen.findByRole('button', { name: '中文学员' });
    expect(mocks.learners).toHaveBeenCalledWith(expect.any(String), 'teacher-token', expect.objectContaining({ classId: 'class-a', status: 'disabled', search: '中文', page: 3, pageSize: 20 }));
    expect(nameButton.className).toContain('admin-list-link');
    expect(screen.queryByRole('link', { name: '中文学员' })).toBeNull();
    expect(screen.queryByText('学号')).toBeNull(); expect(screen.queryByText('邮箱')).toBeNull();
    expect(screen.queryByText('old-number')).toBeNull(); expect(screen.queryByText('old@example.test')).toBeNull();
    expect(screen.getByRole('link', { name: '下一页' }).getAttribute('aria-disabled')).toBe('true');

    fireEvent.click(nameButton);
    const dialog = await screen.findByRole('dialog', { name: '学员详情 · 中文学员' });
    expect(mocks.router.push).not.toHaveBeenCalled();
    await waitFor(() => expect(mocks.learner).toHaveBeenCalledWith(expect.any(String), 'teacher-token', 'stable-user-id', expect.objectContaining({ workspaceId: 'space-a' })));
    expect(within(dialog).getByText('历史显示名')).toBeTruthy();
    expect(within(dialog).getByText('网络安全一班')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: '操作记录' })).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: '查看账号密码' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: '预览调班' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: '移出班级' })).toBeNull();
  });

  it('resets pagination when submitting a username search', async () => {
    mocks.route.query = 'status=disabled&page=3';
    render(<TeachingLearnersScreen />);
    await screen.findByRole('button', { name: '中文学员' });
    fireEvent.change(screen.getByLabelText('搜索学员'), { target: { value: '  新同学  ' } });
    expect(screen.queryByRole('button', { name: '搜索' })).toBeNull();
    fireEvent.submit(screen.getByRole('search', { name: '按用户名搜索' }));
    const target = new URL(window.location.href);
    expect(target.searchParams.get('search')).toBe('新同学'); expect(target.searchParams.get('page')).toBeNull();
    expect(target.searchParams.get('status')).toBe('disabled');
    expect(mocks.router.replace).not.toHaveBeenCalled();
  });

  it('returns to the last available page after the filtered roster shrinks', async () => {
    mocks.route.query = 'status=active&page=4&pageSize=50';
    mocks.learners.mockResolvedValue({ items: [], total: 61, page: 4, pageSize: 50 });
    render(<TeachingLearnersScreen />);
    await waitFor(() => expect(window.location.search).toBe('?status=active&page=2&pageSize=50'));
  });

  it('keeps class candidates and creation available while a filtered learner page loads', async () => {
    const view = render(<TeachingLearnersScreen />);
    await screen.findByRole('button', { name: '中文学员' });
    mocks.learners.mockReturnValueOnce(new Promise(() => undefined));
    mocks.route.query = 'classId=class-a&search=中文';
    view.rerender(<TeachingLearnersScreen />);
    await waitFor(() => expect(mocks.learners).toHaveBeenCalledTimes(2));
    expect(mocks.classes).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('combobox', { name: '按班级筛选' }).textContent).toBe(classA.name);
    expect((screen.getByRole('button', { name: '创建学员' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('button', { name: '中文学员' })).toBeNull();
  });

  it('fixes the class in its reusable list and creation dialog', async () => {
    mocks.route.path = '/admin/teaching/classes/class-a';
    mocks.route.query = 'tab=learners&learnerSearch=中文&learnerPage=2';
    render(<TeachingLearnersScreen routeClassId="class-a" embedded />);
    await screen.findByRole('button', { name: '中文学员' });
    expect(mocks.learners.mock.calls[0][2]).toMatchObject({ classId: 'class-a', search: '中文', page: 2 });
    expect(screen.queryByRole('combobox', { name: '按班级筛选' })).toBeNull();
    expect(screen.queryByRole('heading', { name: '学员管理' })).toBeNull();
    expect(screen.queryByRole('heading', { name: '学员' })).toBeNull();
    expect(screen.queryByRole('columnheader', { name: '当前班级' })).toBeNull();
    expect(screen.queryByRole('columnheader', { name: '到期时间' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '中文学员' }));
    await screen.findByRole('dialog', { name: '学员详情 · 中文学员' });
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '关闭' }));
    fireEvent.click(screen.getByRole('button', { name: '创建学员' }));
    expect((await screen.findByRole('combobox', { name: '新学员所属班级' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByLabelText('新学员姓名')).toBeNull(); expect(screen.queryByLabelText('新学员学号')).toBeNull();
  });

  it.each([false, true])('keeps identity context and import return filters in embedded=%s', async embedded => {
    if (embedded) {
      mocks.route.path = '/admin/teaching/classes/class-a';
      mocks.route.query = 'tab=learners&learnerSearch=中文&learnerStatus=disabled&learnerPage=2';
    } else {
      mocks.route.query = 'classId=class-a&search=中文&status=disabled&page=2';
    }
    mocks.learners.mockResolvedValueOnce({ items: [{ ...learner, accountState: 'disabled' }], total: 30, page: 2, pageSize: 25 });
    render(<TeachingLearnersScreen routeClassId="class-a" embedded={embedded} />);
    const row = await screen.findByRole('row', { name: /中文学员/ });
    expect(Boolean(screen.queryByRole('columnheader', { name: '当前班级' }))).toBe(!embedded);
    expect(Boolean(screen.queryByRole('columnheader', { name: '到期时间' }))).toBe(!embedded);
    const learnerCols = [...screen.getByRole('table', { name: '学员列表' }).querySelectorAll('colgroup col')].map(col => (col as HTMLElement).style.width);
    expect(learnerCols.reduce((sum, width) => sum + Number.parseFloat(width), 0)).toBe(100);
    if (!embedded) expect(screen.getByRole('columnheader', { name: '到期时间' }).getAttribute('data-align')).toBe('left');
    expect(Boolean(within(row).queryByText(/2099-12-31/))).toBe(!embedded);
    expect(within(row).getByText('已停用')).toBeTruthy();
    expect(within(row).getByRole('button', { name: '学员“中文学员”的更多操作' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '导入记录' })).toBeNull();
    expect(screen.queryByRole('button', { name: '账号操作记录' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '导入学员' }));
    const importTarget = new URL(mocks.router.push.mock.calls.at(-1)![0], 'https://platform.invalid');
    expect(importTarget.pathname).toBe('/admin/teaching/imports/new');
    const returnUrl = new URL(importTarget.searchParams.get('returnTo')!, 'https://platform.invalid');
    expect(returnUrl.pathname).toBe(mocks.route.path);
    expect(Object.fromEntries(returnUrl.searchParams)).toEqual(Object.fromEntries(new URLSearchParams(mocks.route.query)));
    expect(importTarget.searchParams.get('classId')).toBe(embedded ? 'class-a' : null);
    fireEvent.change(screen.getByLabelText('搜索学员'), { target: { value: '  新同学  ' } });
    fireEvent.submit(screen.getByRole('search', { name: '按用户名搜索' }));
    const target = new URL(window.location.href);
    expect(target.searchParams.get(embedded ? 'learnerSearch' : 'search')).toBe('新同学');
    expect(target.searchParams.get(embedded ? 'learnerStatus' : 'status')).toBe('disabled');
    expect(target.searchParams.get(embedded ? 'learnerPage' : 'page')).toBeNull();
    expect(target.searchParams.get(embedded ? 'tab' : 'classId')).toBe(embedded ? 'learners' : 'class-a');
  });

  it.each([false, true])('refreshes class version and parent summary after creation in embedded=%s', async embedded => {
    if (embedded) mocks.route.path = '/admin/teaching/classes/class-a';
    const changed = vi.fn();
    mocks.classes.mockResolvedValueOnce([classA])
      .mockResolvedValueOnce([{ ...classA, lifecycleVersion: 4, learnerCount: 2 }])
      .mockResolvedValueOnce([{ ...classA, lifecycleVersion: 5, learnerCount: 3 }]);
    render(<TeachingLearnersScreen routeClassId="class-a" embedded={embedded} onChanged={changed} />);
    await screen.findByRole('button', { name: '中文学员' });
    fireEvent.click(screen.getByRole('button', { name: '创建学员' }));
    let dialog = within(screen.getByRole('dialog'));
    fireEvent.change(dialog.getByLabelText('新学员用户名'), { target: { value: '第一位学员' } });
    fireEvent.click(dialog.getByRole('button', { name: '创建学员' }));
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    expect(mocks.create.mock.calls[0][3].expectedVersion).toBe(3);
    await waitFor(() => expect((dialog.getByRole('button', { name: '关闭' }) as HTMLButtonElement).disabled).toBe(false));
    expect(dialog.queryByRole('button', { name: '刷新开通状态' })).toBeNull();
    expect(mocks.operation).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledTimes(1); expect(mocks.classes).toHaveBeenCalledTimes(2);
    fireEvent.click(dialog.getByRole('button', { name: '关闭' }));
    fireEvent.click(screen.getByRole('button', { name: '创建学员' }));
    dialog = within(screen.getByRole('dialog'));
    fireEvent.change(dialog.getByLabelText('新学员用户名'), { target: { value: '第二位学员' } });
    fireEvent.click(dialog.getByRole('button', { name: '创建学员' }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(2));
    expect(mocks.create.mock.calls[1][3].expectedVersion).toBe(4);
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
  });

  it('opens an identity directly and returns to the original class learner filters', async () => {
    mocks.route.path = '/admin/teaching/learners/stable-user-id';
    render(<TeachingLearnerDetailScreen learnerId="stable-user-id" returnTo="/admin/teaching/classes/class-a?tab=learners&learnerPage=2" />);
    expect(screen.getByRole('status', { name: '正在加载学员详情' })).toBeTruthy();
    expect(screen.queryByText('待分班')).toBeNull();
    await screen.findByRole('heading', { name: '中文学员' });
    expect(mocks.learner).toHaveBeenCalledWith(expect.any(String), 'teacher-token', 'stable-user-id', expect.objectContaining({ workspaceId: 'space-a' }));
    expect(screen.getByText('历史显示名')).toBeTruthy();
    expect(screen.queryByText('old-number')).toBeNull(); expect(screen.queryByText('old@example.test')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '账号操作记录' }));
    await waitFor(() => expect(mocks.operations.mock.calls[0][3]).toMatchObject({ userId: 'stable-user-id' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '关闭' }));
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
    expect(mocks.router.push).toHaveBeenCalledWith('/admin/teaching/classes/class-a?tab=learners&learnerPage=2');
  });

  it('clears the learner and all management controls after a revoked mutation', async () => {
    mocks.remove.mockRejectedValue(new AdminApiError(403, '管理范围已变化。'));
    render(<TeachingLearnerDetailScreen learnerId="stable-user-id" />);
    await screen.findByRole('heading', { name: '中文学员' });
    fireEvent.click(screen.getByRole('button', { name: '移出班级' }));
    fireEvent.click(screen.getByRole('button', { name: '确认移出' }));
    await screen.findByText('管理范围已变化。');
    expect(screen.queryByRole('heading', { name: '中文学员' })).toBeNull();
    expect(screen.queryByRole('button', { name: '移出班级' })).toBeNull();
    expect(screen.queryByText('历史显示名')).toBeNull();
  });

  it('ignores a late learner detail when the routed identity changes', async () => {
    let finish!: (value: typeof learner) => void;
    mocks.learner.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const view = render(<TeachingLearnerDetailScreen learnerId="old-id" />);
    await waitFor(() => expect(mocks.learner).toHaveBeenCalledWith(expect.any(String), 'teacher-token', 'old-id',
      expect.objectContaining({ signal: expect.anything() })));
    const oldSignal = mocks.learner.mock.calls[0][3].signal as AbortSignal;
    view.rerender(<TeachingLearnerDetailScreen learnerId="stable-user-id" />);
    await screen.findByRole('heading', { name: '中文学员' });
    expect(oldSignal.aborted).toBe(true);
    await act(async () => finish({ ...learner, username: '旧身份资料' }));
    expect(screen.queryByText('旧身份资料')).toBeNull();
  });
});


describe('R0.4 learner list and deletion receipt entry points', () => {
  it('retains readable learner details when only saved-password access is forbidden', async () => {
    mocks.passwordRecord.mockRejectedValueOnce(new AdminApiError(403, '当前没有查看普通学员保存密码的功能权限。', { code: 'PASSWORD_READ_FORBIDDEN' }));
    render(<TeachingLearnerDetailScreen learnerId={learner.id} />);
    await screen.findByRole('heading', { name: '中文学员' });
    fireEvent.click(screen.getByRole('button', { name: '查看账号密码' }));
    const passwordView = within(screen.getByRole('region', { name: '账号密码' }));
    await passwordView.findByText('当前没有查看普通学员保存密码的功能权限。');
    expect(screen.getByRole('heading', { name: '中文学员' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '重置密码' })).toHaveProperty('disabled', false);
    expect(screen.getByRole('button', { name: '移出班级' })).toHaveProperty('disabled', false);
    expect(passwordView.getByRole('button', { name: '重试读取' })).toBeTruthy();
    expect(screen.queryByText('账号管理范围已变化，请返回学员列表重新核验。')).toBeNull();
    expect(mocks.learner).toHaveBeenCalledTimes(1);
    expect(mocks.resetPassword).not.toHaveBeenCalled();
  });
  it('ignores an old password response after resetting the same learner and reopening their record', async () => {
    let finishOld!: (value: unknown) => void;
    const oldPassword = crypto.randomUUID();
    const newPassword = crypto.randomUUID();
    mocks.passwordRecord.mockReturnValueOnce(new Promise(resolve => { finishOld = resolve; }))
      .mockResolvedValue({ operationId: 'new-reset', userId: learner.id, username: learner.username, password: newPassword });
    mocks.resetPassword.mockResolvedValueOnce({ id: 'new-reset', operationId: 'new-reset', userId: learner.id,
      type: 'learner_password', state: 'completed', message: '密码已重置。',
      allowedActions: { retry: false, reconcile: false, claimCredential: false } });
    render(<TeachingLearnerDetailScreen learnerId={learner.id} />);
    await screen.findByRole('heading', { name: '中文学员' });
    fireEvent.click(screen.getByRole('button', { name: '查看账号密码' }));
    await waitFor(() => expect(mocks.passwordRecord).toHaveBeenCalledTimes(1));
    const oldSignal = mocks.passwordRecord.mock.calls[0][3].signal as AbortSignal;
    fireEvent.click(screen.getByRole('button', { name: '重置密码' }));
    expect(oldSignal.aborted).toBe(true);
    await waitFor(() => expect(screen.getByRole('button', { name: '确认重置密码' })).toHaveProperty('disabled', false));
    fireEvent.click(screen.getByRole('button', { name: '确认重置密码' }));
    const dialog = within(screen.getByRole('dialog'));
    await dialog.findByText('密码已重置。');
    fireEvent.click(dialog.getByRole('button', { name: '关闭' }));
    fireEvent.click(await screen.findByRole('button', { name: '查看账号密码' }));
    await screen.findByDisplayValue(newPassword);
    await act(async () => finishOld({ operationId: 'old-setting', userId: learner.id, username: learner.username, password: oldPassword }));
    expect(screen.queryByDisplayValue(oldPassword)).toBeNull();
    expect(screen.getByDisplayValue(newPassword)).toBeTruthy();
    expect(mocks.resetPassword).toHaveBeenCalledTimes(1);
  });

  it('clears the underlying detail when record credential access is revoked', async () => {
    mocks.operations.mockResolvedValueOnce({ items: [{ ...deletedOperation, type: 'learner_password', accountDeletedAt: null,
      username: learner.username, className: classA.name, classCode: classA.code,
      allowedActions: { retry: false, reconcile: false, claimCredential: true } }], total: 1, page: 1, pageSize: 25 });
    mocks.claimCredential.mockRejectedValueOnce(new AdminApiError(403, '当前班级管理权已撤销。'));
    render(<TeachingLearnerDetailScreen learnerId={learner.id} />);
    await screen.findByRole('heading', { name: '中文学员' });
    fireEvent.click(screen.getByRole('button', { name: '账号操作记录' }));
    fireEvent.click(await screen.findByRole('button', { name: '查看记录' }));
    await screen.findByText('账号管理范围已变化，请返回学员列表重新核验。');
    expect(screen.queryByRole('heading', { name: '中文学员' })).toBeNull();
    expect(screen.queryByText('历史显示名')).toBeNull();
    expect(screen.queryByLabelText('一次性学员凭据')).toBeNull();
    expect(screen.queryByRole('button', { name: '移出班级' })).toBeNull();
    expect(screen.getByRole('button', { name: '返回列表' })).toBeTruthy();
  });

  it('starts a corrected reset with a new operation after a known password policy rejection', async () => {
    const failed = { id: 'rejected-reset', operationId: 'rejected-reset', userId: learner.id, type: 'learner_password', state: 'failed',
      message: '身份服务拒绝新密码，请修改后重新发起。', effects: { loginAccount: 'rejected' },
      allowedActions: { retry: false, reconcile: false, claimCredential: false } };
    mocks.resetPassword.mockResolvedValueOnce(failed).mockResolvedValueOnce({ ...failed, id: 'corrected-reset', operationId: 'corrected-reset', state: 'completed', message: '账号操作已完成。' });
    render(<TeachingLearnersScreen />);
    await screen.findByRole('button', { name: '中文学员' });
    fireEvent.keyDown(screen.getByRole('button', { name: '学员“中文学员”的更多操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '重置密码' }));
    await waitFor(() => expect((screen.getByRole('button', { name: '确认重置密码' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.change(screen.getByLabelText('学员新密码'), { target: { value: 'rejected-password' } });
    fireEvent.click(screen.getByRole('button', { name: '确认重置密码' }));
    const dialog = within(screen.getByRole('dialog'));
    const rejection = await dialog.findByText(failed.message);
    expect(rejection.closest('[data-slot="admin-notice"]')?.getAttribute('data-tone')).toBe('error');
    expect(dialog.queryByRole('button', { name: '重试原操作' })).toBeNull();
    await waitFor(() => expect((dialog.getByRole('button', { name: '关闭' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(dialog.getByRole('button', { name: '关闭' }));
    expect(screen.getByText(failed.message).closest('[data-slot="admin-notice"]')?.getAttribute('data-tone')).toBe('error');
    mocks.accountActions.mockResolvedValueOnce({ ...accountActions, identityVersion: 8 });
    fireEvent.keyDown(screen.getByRole('button', { name: '学员“中文学员”的更多操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '重置密码' }));
    await waitFor(() => expect((screen.getByRole('button', { name: '确认重置密码' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.change(screen.getByLabelText('学员新密码'), { target: { value: 'CorrectedPassword!234' } });
    fireEvent.click(screen.getByRole('button', { name: '确认重置密码' }));
    await within(screen.getByRole('dialog')).findByText('账号操作已完成。');
    expect(mocks.resetPassword.mock.calls[1][3]).toMatchObject({ expectedVersion: 8, password: 'CorrectedPassword!234' });
    expect(mocks.resetPassword.mock.calls[1][3].operationId).not.toBe(mocks.resetPassword.mock.calls[0][3].operationId);
    await waitFor(() => expect(mocks.learners).toHaveBeenCalledTimes(3));
  });

  it('reopens a deleted account operation from its durable record', async () => {
    const operation = deletedOperation;
    mocks.operations.mockResolvedValueOnce({ items: [{ ...operation, username: learner.username, className: classA.name, classCode: classA.code }], total: 1, page: 1, pageSize: 25 });
    render(<TeachingLearnerDetailScreen learnerId={learner.id} />);
    await screen.findByRole('heading', { name: '中文学员' });
    fireEvent.click(screen.getByRole('button', { name: '账号操作记录' }));
    fireEvent.click(await screen.findByRole('button', { name: '查看记录' }));
    await screen.findByRole('dialog', { name: '学员账号操作回执' });
    expect(screen.getByLabelText('账号删除分项结果').textContent).toContain('未确认释放');
    expect(screen.queryByRole('dialog', { name: '创建学员账号' })).toBeNull();
    expect(mocks.accountActions).not.toHaveBeenCalled();
  });

  it('groups row actions into the more menu without per-row capability requests', async () => {
    render(<TeachingLearnersScreen />);
    await screen.findByRole('button', { name: '中文学员' });
    const row = screen.getByRole('row', { name: /中文学员/ });
    expect(within(row).queryByRole('button', { name: '重置密码' })).toBeNull();
    expect(within(row).queryByRole('button', { name: '删除' })).toBeNull();
    expect(mocks.accountActions).not.toHaveBeenCalled();
    fireEvent.keyDown(within(row).getByRole('button', { name: '学员“中文学员”的更多操作' }), { key: 'Enter' });
    expect(await screen.findByRole('menuitem', { name: '查看详情' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: '查看密码' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: '调班' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: '禁用' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: '重置密码' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: '操作记录' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: '移出当前班级' })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: '删除' }));
    await waitFor(() => expect(mocks.accountActions).toHaveBeenCalledWith(expect.any(String), 'teacher-token', learner.id, expect.objectContaining({ workspaceId: 'space-a' })));
  });

  it('supports password view, class transfer, class removal, and operations from the more menu with RBAC gating', async () => {
    teacher.permissionGrants![0].permissions = [...permissions, 'teaching.learner.password.read'];
    mocks.classes.mockResolvedValue([classA, classB]);
    mocks.passwordRecord.mockResolvedValue({ operationId: 'pwd-op', userId: learner.id, username: learner.username, classId: classA.id, className: classA.name, classCode: classA.code, password: 'SavedPassword!9' });
    render(<TeachingLearnersScreen />);
    await screen.findByRole('button', { name: '中文学员' });

    fireEvent.keyDown(screen.getByRole('button', { name: '学员“中文学员”的更多操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '查看密码' }));
    const pwdDialog = await screen.findByRole('dialog', { name: '查看密码' });
    await within(pwdDialog).findByDisplayValue('SavedPassword!9');
    expect(within(pwdDialog).queryByRole('button', { name: '关闭' })).toBeNull();
    fireEvent.click(within(pwdDialog).getByRole('button', { name: '关闭密码' }));

    fireEvent.keyDown(screen.getByRole('button', { name: '学员“中文学员”的更多操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '调班' }));
    const transferDialog = await screen.findByRole('dialog', { name: '调班' });
    await waitFor(() => expect(within(transferDialog).getByRole('combobox', { name: '目标班级' })).toHaveProperty('disabled', false));
    fireEvent.keyDown(within(transferDialog).getByRole('combobox', { name: '目标班级' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: '网络安全二班（CLASS-B）' }));
    fireEvent.click(within(transferDialog).getByRole('button', { name: '确认调班' }));
    await waitFor(() => expect(mocks.transfer).toHaveBeenCalledWith(expect.any(String), 'teacher-token', classA.id, learner.id,
      { targetClassId: classB.id, username: learner.username, expectedVersion: 3, targetExpectedVersion: 5 }, expect.objectContaining({ workspaceId: 'space-a' })));

    fireEvent.keyDown(screen.getByRole('button', { name: '学员“中文学员”的更多操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '移出当前班级' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认移出' }));
    await waitFor(() => expect(mocks.remove).toHaveBeenCalledWith(expect.any(String), 'teacher-token', classA.id, learner.id, expect.objectContaining({ workspaceId: 'space-a' })));

    fireEvent.keyDown(screen.getByRole('button', { name: '学员“中文学员”的更多操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '操作记录' }));
    await screen.findByRole('dialog', { name: '学员账号操作记录' });
    expect(mocks.operations).toHaveBeenCalledWith(expect.any(String), 'teacher-token', 1, expect.objectContaining({ workspaceId: 'space-a', userId: learner.id }));
  });

  it('loads the full class catalog on demand when transferring from an embedded class learner list', async () => {
    mocks.route.path = '/admin/teaching/classes/class-a';
    mocks.classes.mockResolvedValue([classA, classB]);
    const changed = vi.fn();
    render(<TeachingLearnersScreen routeClassId={classA.id} embedded embeddedClass={classA} onChanged={changed} />);
    await screen.findByRole('button', { name: '中文学员' });
    expect(mocks.classes).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByRole('button', { name: '学员“中文学员”的更多操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '调班' }));
    const transferDialog = await screen.findByRole('dialog', { name: '调班' });
    await waitFor(() => expect(mocks.classes).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(within(transferDialog).getByRole('combobox', { name: '目标班级' })).toHaveProperty('disabled', false));
    fireEvent.keyDown(within(transferDialog).getByRole('combobox', { name: '目标班级' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: '网络安全二班（CLASS-B）' }));
    fireEvent.click(within(transferDialog).getByRole('button', { name: '确认调班' }));
    await waitFor(() => expect(mocks.transfer).toHaveBeenCalledWith(expect.any(String), 'teacher-token', classA.id, learner.id,
      { targetClassId: classB.id, username: learner.username, expectedVersion: 3, targetExpectedVersion: 5 }, expect.objectContaining({ workspaceId: 'space-a' })));
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
  });

  it('removes a deleted learner from the active list and refreshes the embedded class summary', async () => {
    mocks.route.path = '/admin/teaching/classes/class-a';
    const changed = vi.fn();
    mocks.learners.mockResolvedValueOnce({ items: [learner], total: 1, page: 1, pageSize: 25 }).mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 25 });
    render(<TeachingLearnersScreen routeClassId="class-a" embedded onChanged={changed} />);
    await screen.findByRole('button', { name: '中文学员' });
    fireEvent.keyDown(screen.getByRole('button', { name: '学员“中文学员”的更多操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除' }));
    await waitFor(() => expect((screen.getByRole('button', { name: '确认删除' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await within(screen.getByRole('dialog')).findByText('登录账号已删除。');
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: '中文学员' })).toBeNull();
    expect(mocks.classes).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('账号删除分项结果').textContent).toContain('未确认释放');
    expect(mocks.router.push).not.toHaveBeenCalled();
  });

  it('keeps the deletion receipt on a stable detail page without reloading the deleted directory entry', async () => {
    render(<TeachingLearnerDetailScreen learnerId={learner.id} />);
    await screen.findByRole('heading', { name: '中文学员' });
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    await waitFor(() => expect((screen.getByRole('button', { name: '确认删除' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await within(screen.getByRole('dialog')).findByText('登录账号已删除。');
    await waitFor(() => expect((within(screen.getByRole('dialog')).getByRole('button', { name: '关闭' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '关闭' }));
    await screen.findByRole('heading', { name: '学员账号已删除' });
    expect(screen.queryByRole('button', { name: '移出班级' })).toBeNull();
    expect(screen.getByRole('button', { name: '账号操作记录' })).toBeTruthy();
    expect(mocks.learner).toHaveBeenCalledTimes(1); expect(mocks.router.push).not.toHaveBeenCalled();
  });
});


describe('UI01 active batch reset list entry', () => {
  it('retains exact selected learners across server pages and confirms their full names and classes', async () => {
    const second = { ...learner, id: 'learner-b', username: '第二页学员' };
    mocks.learners.mockResolvedValueOnce({ items: [learner], total: 26, page: 1, pageSize: 25 });
    const view = render(<TeachingLearnersScreen />);
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择中文学员' }));
    mocks.learners.mockResolvedValueOnce({ items: [second], total: 26, page: 2, pageSize: 25 });
    mocks.route.query = 'page=2'; view.rerender(<TeachingLearnersScreen />);
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择第二页学员' }));
    expect(screen.getByText('已选 2 人')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '批量重置密码' }));
    const table = within(await screen.findByRole('table', { name: '确认重置名单' }));
    expect(table.getByText('中文学员')).toBeTruthy(); expect(table.getByText('第二页学员')).toBeTruthy();
    expect(table.getAllByText(classA.name)).toHaveLength(2);
  });

  it('selects only rows with the server reset action and both versions, then clears selection on actual identity changes', async () => {
    const denied = { ...learner, id: 'denied', username: '只读学员', accountActions: { ...accountActions, allowedActions: { ...accountActions.allowedActions, resetPassword: false } } };
    const old = { ...learner, id: 'old', username: '待刷新版本学员', accountActions: { ...accountActions, credentialVersion: undefined } };
    mocks.learners.mockResolvedValue({ items: [learner, denied, old], total: 3, page: 1, pageSize: 25 });
    const view = render(<TeachingLearnersScreen />);
    await screen.findByRole('button', { name: learner.username });
    expect((screen.getByRole('checkbox', { name: '选择只读学员' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('checkbox', { name: '选择待刷新版本学员' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('group', { name: '学员批量操作' })).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: '全选本页可操作学员' }));
    expect(screen.getByText('已选 1 人')).toBeTruthy();
    mocks.session.profile.id = 'other-user'; view.rerender(<TeachingLearnersScreen />);
    expect(screen.queryByRole('group', { name: '学员批量操作' })).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('reopens the same durable batch from the learner account detail', async () => {
    const original = { ...deletedOperation, id: 'reset-row', type: 'learner_password', passwordResetBatchId: 'batch-original', username: learner.username };
    mocks.operations.mockResolvedValue({ items: [original], total: 1, page: 1, pageSize: 25 });
    mocks.resetBatch.mockResolvedValue({ id: 'batch-original', operationId: 'batch-original', status: 'completed', hasUnavailableItems: false,
      createdAt: '2026-11-17T00:00:00Z', items: [original], total: 1, page: 1, pageSize: 25,
      summary: { queued: 0, running: 0, completed: 1, failed: 0, pending: 0, identityUnconfirmed: 0 } });
    render(<TeachingLearnerDetailScreen learnerId={learner.id} />);
    await screen.findByRole('heading', { name: learner.username });
    fireEvent.click(screen.getByRole('button', { name: '账号操作记录' }));
    fireEvent.click(await screen.findByRole('button', { name: '查看记录' }));
    await screen.findByRole('dialog', { name: '批量重置密码结果' });
    expect(mocks.resetBatch).toHaveBeenCalledWith(expect.any(String), 'teacher-token', 'batch-original', expect.objectContaining({ workspaceId: 'space-a' }));
    expect(mocks.bulkReset).not.toHaveBeenCalled();
  });
});

describe('class learner account export', () => {
  beforeEach(() => {
    mocks.route.path = '/admin/teaching/classes/class-a';
    mocks.workspace.isReadOnly = true;
    teacher.permissionGrants![0].permissions = ['teaching.class.read', 'teaching.learner.password.read'];
  });

  it('exports the exact read-only selection across pages and retries without resetting any account', async () => {
    const second = { ...learner, id: 'imported-user-id', username: '第二页学员' };
    const blob = new Blob(['workbook']);
    mocks.download.mockRejectedValueOnce(new AdminApiError(503, '临时不可用')).mockResolvedValueOnce(blob);
    const view = render(<TeachingLearnersScreen routeClassId={classA.id} embedded />);
    expect(screen.queryByRole('button', { name: '批量重置密码' })).toBeNull();
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择中文学员' }));
    mocks.learners.mockResolvedValueOnce({ items: [second], total: 26, page: 2, pageSize: 25 });
    mocks.route.query = 'learnerPage=2';
    view.rerender(<TeachingLearnersScreen routeClassId={classA.id} embedded />);
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择第二页学员' }));
    fireEvent.click(screen.getByRole('button', { name: '查看已选 2 人' }));
    const dialog = within(screen.getByRole('dialog', { name: '已选 2 名学员' }));
    expect(dialog.getByText(`中文学员 · ${classA.name}`)).toBeTruthy();
    expect(dialog.getByText(`第二页学员 · ${classA.name}`)).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: /^关闭$/ }));
    const table = screen.getByRole('table', { name: '学员列表' });
    const heading = within(table).getByRole('columnheader', { name: '用户名' });
    fireEvent.click(screen.getByRole('button', { name: '导出账号 Excel' }));
    const alert = await within(table).findByRole('alert');
    expect(alert.textContent).toContain('账号文件下载失败，请重试导出。');
    expect(heading).toBe(within(table).getByRole('columnheader', { name: '用户名' }));
    expect(table.querySelector('tbody')?.firstElementChild).toBe(alert.closest('tr'));
    expect(screen.getByText('已选 2 人')).toBeTruthy();
    expect(within(table).getByRole('checkbox', { name: '选择第二页学员' }).getAttribute('aria-checked')).toBe('true');
    expect(mocks.saveFile).not.toHaveBeenCalled();
    fireEvent.click(within(alert).getByRole('button', { name: '重试导出' }));
    await screen.findByText('已下载 2 名学员的账号信息。');
    for (const call of mocks.download.mock.calls) expect(call).toEqual([expect.any(String), 'teacher-token', classA.id,
      [learner.id, second.id], expect.objectContaining({ workspaceId: 'space-a' })]);
    expect(mocks.saveFile).toHaveBeenCalledWith(blob, '班级学员账号.xlsx');
    expect(mocks.bulkReset).not.toHaveBeenCalled();
  });

  it('toggles only the current page and explicitly counts the authorized targets of each action', async () => {
    mocks.workspace.isReadOnly = false;
    teacher.permissionGrants![0].permissions = [...permissions, 'teaching.learner.password.read'];
    const onlyReset = { ...learner, id: 'disabled-user', username: '已停用学员', accountState: 'disabled' };
    const onlyExport = { ...learner, id: 'export-user', username: '只读学员', accountActions: {
      ...accountActions, allowedActions: { ...accountActions.allowedActions, resetPassword: false },
    } };
    const blocked = { ...onlyExport, id: 'blocked-user', username: '保护账号', accountActions: undefined };
    mocks.learners.mockResolvedValueOnce({ items: [learner], total: 28, page: 1, pageSize: 25 })
      .mockResolvedValue({ items: [onlyReset, onlyExport, blocked], total: 28, page: 2, pageSize: 25 });
    mocks.download.mockResolvedValue(new Blob(['workbook']));
    const view = render(<TeachingLearnersScreen routeClassId={classA.id} embedded />);
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择中文学员' }));
    mocks.route.query = 'learnerPage=2';
    view.rerender(<TeachingLearnersScreen routeClassId={classA.id} embedded />);
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择已停用学员' }));
    const all = screen.getByRole('checkbox', { name: '全选本页可操作学员' });
    expect(all.getAttribute('aria-checked')).toBe('mixed');
    fireEvent.click(all);
    expect(all.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('checkbox', { name: '选择保护账号' }).getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: '查看已选 3 人' }));
    const selection = within(screen.getByRole('dialog'));
    const descriptions = selection.getAllByRole('listitem').map(item => item.textContent);
    expect(descriptions.find(text => text?.includes(onlyExport.username))).toContain('可导出');
    expect(descriptions.find(text => text?.includes(onlyExport.username))).not.toContain('可重置');
    expect(descriptions.find(text => text?.includes(onlyReset.username))).toContain('可重置');
    expect(descriptions.find(text => text?.includes(onlyReset.username))).not.toContain('可导出');
    fireEvent.click(selection.getByRole('button', { name: '关闭' }));
    fireEvent.click(screen.getByRole('button', { name: '导出账号 Excel（2 人）' }));
    await screen.findByText('已下载 2 名学员的账号信息。');
    expect(mocks.download.mock.calls[0][3]).toEqual([learner.id, onlyExport.id]);
    fireEvent.click(screen.getByRole('button', { name: '批量重置密码（2 人）' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText(onlyReset.username)).toBeTruthy();
    expect(dialog.queryByText(onlyExport.username)).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: '取消' }));
    fireEvent.click(all);
    expect(screen.getByRole('button', { name: '查看已选 1 人' })).toBeTruthy();
    mocks.route.query = 'learnerStatus=active';
    view.rerender(<TeachingLearnersScreen routeClassId={classA.id} embedded />);
    expect(screen.queryByRole('group', { name: '学员批量操作' })).toBeNull();
  });

  it('discards an in-flight account download when a later roster read denies access to the same class', async () => {
    let finish!: (file: Blob) => void;
    mocks.download.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const view = render(<TeachingLearnersScreen routeClassId={classA.id} embedded />);
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择中文学员' }));
    fireEvent.click(screen.getByRole('button', { name: '导出账号 Excel' }));
    const signal = mocks.download.mock.calls[0][4].signal as AbortSignal;
    mocks.learners.mockRejectedValueOnce(new AdminApiError(403, '班级范围已变化'));
    mocks.route.query = 'learnerPage=2';
    view.rerender(<TeachingLearnersScreen routeClassId={classA.id} embedded />);
    await screen.findByText('班级范围已变化');
    expect(signal.aborted).toBe(true);
    await act(async () => finish(new Blob(['late workbook'])));
    expect(mocks.saveFile).not.toHaveBeenCalled();
  });

  it('shows which selection changed and drops a download response after permission changes', async () => {
    mocks.download.mockRejectedValueOnce(new AdminApiError(409, '文件未下载。', { code: 'CLASS_ACCOUNT_EXPORT_UNAVAILABLE',
      items: [{ userId: learner.id, message: '学员已不在可读取范围。' }] }));
    const view = render(<TeachingLearnersScreen routeClassId={classA.id} embedded />);
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择中文学员' }));
    fireEvent.click(screen.getByRole('button', { name: '导出账号 Excel' }));
    const alert = await within(screen.getByRole('table', { name: '学员列表' })).findByRole('alert');
    expect(alert.textContent).toContain('中文学员：学员已不在可读取范围。');
    fireEvent.click(within(alert).getByRole('button', { name: '移除不可导出账号' }));
    expect(screen.queryByRole('group', { name: '学员批量操作' })).toBeNull();
    let finish!: (blob: Blob) => void;
    mocks.download.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    fireEvent.click(screen.getByRole('checkbox', { name: '选择中文学员' }));
    fireEvent.click(screen.getByRole('button', { name: '导出账号 Excel' }));
    const signal = mocks.download.mock.calls[1][4].signal as AbortSignal;
    teacher = { ...teacher, permissionGrants: [{ ...teacher.permissionGrants![0], permissions: ['teaching.class.read'] }] };
    view.rerender(<TeachingLearnersScreen routeClassId={classA.id} embedded />);
    expect(signal.aborted).toBe(true);
    await act(async () => finish(new Blob(['late workbook'])));
    expect(mocks.saveFile).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: '导出账号 Excel' })).toBeNull();
  });
});

it('refreshes the existing learner page when closing completed batch results so actions reflect finished account work', async () => {
  const operation = { ...deletedOperation, id: 'reset-row', type: 'learner_password', passwordResetBatchId: 'batch-done', username: learner.username };
  const result = { id: 'batch-done', operationId: 'batch-done', status: 'completed', hasUnavailableItems: false,
    createdAt: '2026-11-17T00:00:00Z', items: [operation], total: 1, page: 1, pageSize: 25,
    summary: { queued: 0, running: 0, completed: 1, failed: 0, pending: 0, identityUnconfirmed: 0 } };
  mocks.bulkReset.mockResolvedValue(result); mocks.resetBatch.mockResolvedValue(result);
  render(<TeachingLearnersScreen />);
  fireEvent.click(await screen.findByRole('checkbox', { name: '选择中文学员' }));
  fireEvent.click(screen.getByRole('button', { name: '批量重置密码' }));
  fireEvent.click(screen.getByRole('checkbox', { name: '确认替换所选学员密码并退出登录会话' }));
  fireEvent.click(screen.getByRole('button', { name: '确认重置 1 人密码' }));
  await screen.findByRole('dialog', { name: '批量重置密码结果' });
  await waitFor(() => expect(mocks.learners).toHaveBeenCalledTimes(2));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '关闭' }));
  await waitFor(() => expect(mocks.learners).toHaveBeenCalledTimes(3));
  expect(screen.queryByRole('dialog')).toBeNull();
});
