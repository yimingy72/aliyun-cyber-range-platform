import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApiError } from '@/lib/admin-api';
import type { AdminProfile } from '@/lib/admin-types';
import type { TeachingClass, TeachingLearnerAccountActions } from '@/lib/teaching-api';

const mocks = vi.hoisted(() => ({ learners: vi.fn(), classes: vi.fn(), learner: vi.fn(), addLearner: vi.fn(), remove: vi.fn(), transfer: vi.fn(), rename: vi.fn(), operations: vi.fn(), create: vi.fn(), operation: vi.fn(), accountActions: vi.fn(), deleteAccount: vi.fn(), resetPassword: vi.fn(), claimCredential: vi.fn(), passwordRecord: vi.fn(), bulkReset: vi.fn(), resetBatch: vi.fn(),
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
  addLearnerToClass: mocks.addLearner, removeClassLearner: mocks.remove, transferClassLearner: mocks.transfer, renameTeachingLearner: mocks.rename, fetchTeachingLearnerOperations: mocks.operations, createTeachingLearner: mocks.create, fetchTeachingLearnerOperation: mocks.operation, fetchTeachingLearnerAccountActions: mocks.accountActions, deleteTeachingLearnerAccount: mocks.deleteAccount, resetTeachingLearnerPassword: mocks.resetPassword, claimTeachingLearnerCredential: mocks.claimCredential, readTeachingLearnerPassword: mocks.passwordRecord }));

import { TeachingLearnersScreen } from './teaching-learners-screen';
import { TeachingLearnerDetailScreen } from './teaching-learner-detail-screen';

const permissions = ['teaching.class.read', 'teaching.class.manage', 'iam.user.create_learner', 'teaching.learner.reset_password', 'teaching.learner.password.read'];
let teacher: AdminProfile = { id: 'teacher', username: 'teacher', role: 'user', rbacMode: 'enforce', isPlatformManager: false,
  permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions }] };
const classA: TeachingClass = { id: 'class-a', name: '网络安全一班', code: 'CLASS-A', expiresAt: '2099-12-31T10:00:00.000Z',
  createdByUserId: 'teacher', teacherIds: ['teacher'], learnerCount: 1, cloudWorkspaceId: 'space-a', cloudWorkspace: null,
  workspaceBindingStatus: 'bound', lifecycleVersion: 3 };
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
  mocks.addLearner.mockResolvedValue({ added: true });
  mocks.remove.mockResolvedValue({ removed: true });
  mocks.transfer.mockResolvedValue({ transferred: true });
  mocks.rename.mockResolvedValue({ ...learner, displayName: '新学员显示名' });
  mocks.deleteAccount.mockResolvedValue(deletedOperation);
  const completed = { id: 'create-operation', operationId: 'create-operation', userId: learner.id, state: 'completed', message: '学员账号已创建。', allowedActions: { retry: false, reconcile: false, claimCredential: false } };
  mocks.create.mockResolvedValue(completed); mocks.operation.mockResolvedValue(completed);
  mocks.operations.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 25 });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => undefined });
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false });
});
afterEach(() => { cleanup(); window.sessionStorage.clear(); window.history.replaceState(null, '', '/'); });

async function openRowMoreMenu(username: string) {
  const trigger = screen.getByRole('button', { name: `学员“${username}”的更多操作` });
  fireEvent.keyDown(trigger, { key: 'Enter' });
  return screen.findByRole('menu');
}

describe('R0.3 learner list and stable details', () => {
  it('queries the requested server page and opens the upgraded learner summary modal on username click', async () => {
    mocks.route.query = 'classId=class-a&status=disabled&search=中文&page=3';
    mocks.learners.mockResolvedValue({ items: [{ ...learner, accountState: 'disabled' }], total: 60, page: 3, pageSize: 20 });
    render(<TeachingLearnersScreen />);
    const trigger = await screen.findByRole('button', { name: '中文学员' });
    expect(mocks.learners).toHaveBeenCalledWith(expect.any(String), 'teacher-token', expect.objectContaining({ classId: 'class-a', status: 'disabled', search: '中文', page: 3, pageSize: 20 }));
    expect(screen.queryByText('学号')).toBeNull(); expect(screen.queryByText('邮箱')).toBeNull();
    expect(screen.queryByText('old-number')).toBeNull(); expect(screen.queryByText('old@example.test')).toBeNull();
    expect(screen.getByRole('link', { name: '下一页' }).getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(trigger);
    const dialog = within(await screen.findByRole('dialog', { name: '学员详情' }));
    expect(dialog.getAllByText('历史显示名')).toHaveLength(1);
    expect(dialog.getByText('网络安全一班')).toBeTruthy();
    expect(dialog.queryByText('账号状态')).toBeNull();
    expect(dialog.queryByText('用户名')).toBeNull();
    expect(dialog.queryByText('显示名')).toBeNull();
    expect(dialog.getByDisplayValue('••••••••••••')).toHaveProperty('readOnly', true);
    expect(dialog.getByRole('button', { name: '操作记录' })).toBeTruthy();
    expect(dialog.getByRole('button', { name: '查看密码' })).toBeTruthy();
  });

  it('reveals password in place and offers direct reset password from learner summary when no password is saved', async () => {
    const secret = 'LearnerPwd!2026';
    mocks.passwordRecord
      .mockResolvedValueOnce({ operationId: 'op-1', userId: learner.id, username: learner.username, password: secret, passwordSetAt: '2026-12-23T07:00:00Z', passwordMeaning: 'platform_last_set' })
      .mockRejectedValueOnce(new AdminApiError(409, 'missing', { code: 'PASSWORD_RECORD_UNAVAILABLE' }));
    render(<TeachingLearnersScreen />);
    fireEvent.click(await screen.findByRole('button', { name: '中文学员' }));
    const dialog = within(await screen.findByRole('dialog', { name: '学员详情' }));
    expect(dialog.queryByText('账号状态')).toBeNull();
    expect(dialog.getByDisplayValue('••••••••••••')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: '查看密码' }));
    expect(await dialog.findByDisplayValue(secret)).toHaveProperty('type', 'text');
    expect(dialog.queryByRole('button', { name: '关闭密码' })).toBeNull();
    expect(dialog.getByRole('button', { name: '复制' })).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: '隐藏密码' }));
    expect(dialog.queryByDisplayValue(secret)).toBeNull();
    expect(dialog.getByDisplayValue('••••••••••••')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: '查看密码' }));
    const info = await dialog.findByText(/暂无平台保存的密码记录/);
    expect(info.closest('[data-slot="admin-notice"]')?.getAttribute('data-tone')).toBe('info');
    expect(dialog.queryByRole('button', { name: '重试读取' })).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: '重置密码' }));
    await screen.findByRole('dialog', { name: /重置密码/ });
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
    expect(screen.queryByRole('columnheader', { name: '所属班级' })).toBeNull();
    expect(screen.queryByRole('columnheader', { name: '到期时间' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '创建学员' }));
    expect((await screen.findByRole('combobox', { name: '新学员所属班级' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByLabelText('新学员姓名')).toBeNull(); expect(screen.queryByLabelText('新学员学号')).toBeNull();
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
});


describe('R0.4 learner list and deletion receipt entry points', () => {
  it('retains readable learner details when only saved-password access is forbidden', async () => {
    mocks.passwordRecord.mockRejectedValueOnce(new AdminApiError(403, '当前没有查看普通学员保存密码的功能权限。', { code: 'PASSWORD_READ_FORBIDDEN' }));
    render(<TeachingLearnerDetailScreen learnerId={learner.id} />);
    await screen.findByRole('heading', { name: '中文学员' });
    fireEvent.click(screen.getByRole('button', { name: '查看密码' }));
    const passwordView = within(screen.getByRole('region', { name: '账号密码' }));
    const noticeText = await passwordView.findByText('当前没有查看普通学员保存密码的功能权限。');
    expect(noticeText.closest('[data-slot="admin-notice"]')?.getAttribute('data-tone')).toBe('info');
    expect(screen.getByRole('heading', { name: '中文学员' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '重置密码' })).toHaveProperty('disabled', false);
    expect(screen.getByRole('button', { name: '移出班级' })).toHaveProperty('disabled', false);
    expect(passwordView.queryByRole('button', { name: '重试读取' })).toBeNull();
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
    fireEvent.click(screen.getByRole('button', { name: '查看密码' }));
    await waitFor(() => expect(mocks.passwordRecord).toHaveBeenCalledTimes(1));
    const oldSignal = mocks.passwordRecord.mock.calls[0][3].signal as AbortSignal;
    fireEvent.click(screen.getByRole('button', { name: '重置密码' }));
    expect(oldSignal.aborted).toBe(true);
    await waitFor(() => expect(screen.getByRole('button', { name: '确认重置' })).toHaveProperty('disabled', false));
    fireEvent.click(screen.getByRole('button', { name: '确认重置' }));
    const dialog = within(screen.getByRole('dialog'));
    await dialog.findByText('密码已重置');
    fireEvent.click(dialog.getByRole('button', { name: '关闭' }));
    fireEvent.click(await screen.findByRole('button', { name: '查看密码' }));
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
    fireEvent.click(within(await openRowMoreMenu('中文学员')).getByRole('menuitem', { name: '重置密码' }));
    await waitFor(() => expect((screen.getByRole('button', { name: '确认重置' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.change(screen.getByLabelText('新密码'), { target: { value: 'rejected-password' } });
    fireEvent.click(screen.getByRole('button', { name: '确认重置' }));
    const dialog = within(screen.getByRole('dialog'));
    const rejection = await dialog.findByText(failed.message);
    expect(rejection.closest('[data-slot="admin-notice"]')?.getAttribute('data-tone')).toBe('error');
    expect(dialog.queryByRole('button', { name: '重试原操作' })).toBeNull();
    await waitFor(() => expect((dialog.getByRole('button', { name: '关闭' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(dialog.getByRole('button', { name: '关闭' }));
    expect(screen.getByText(failed.message).closest('[data-slot="admin-notice"]')?.getAttribute('data-tone')).toBe('error');
    mocks.accountActions.mockResolvedValueOnce({ ...accountActions, identityVersion: 8 });
    fireEvent.click(within(await openRowMoreMenu('中文学员')).getByRole('menuitem', { name: '重置密码' }));
    await waitFor(() => expect((screen.getByRole('button', { name: '确认重置' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.change(screen.getByLabelText('新密码'), { target: { value: 'CorrectedPassword!234' } });
    fireEvent.click(screen.getByRole('button', { name: '确认重置' }));
    await within(screen.getByRole('dialog')).findByText('密码已重置');
    expect(mocks.resetPassword.mock.calls[1][3]).toMatchObject({ expectedVersion: 8, password: 'CorrectedPassword!234' });
    expect(mocks.resetPassword.mock.calls[1][3].operationId).not.toBe(mocks.resetPassword.mock.calls[0][3].operationId);
    await waitFor(() => expect(mocks.learners).toHaveBeenCalledTimes(3));
  });

  it('removes a deleted learner from the active list and refreshes the embedded class summary', async () => {
    mocks.route.path = '/admin/teaching/classes/class-a';
    const changed = vi.fn();
    mocks.learners.mockResolvedValueOnce({ items: [learner], total: 1, page: 1, pageSize: 25 }).mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 25 });
    render(<TeachingLearnersScreen routeClassId="class-a" embedded onChanged={changed} />);
    await screen.findByRole('button', { name: '中文学员' });
    fireEvent.click(within(await openRowMoreMenu('中文学员')).getByRole('menuitem', { name: '删除' }));
    await waitFor(() => expect((screen.getByRole('button', { name: '确认删除' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await within(screen.getByRole('dialog')).findByText('登录账号已删除。');
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: '中文学员' })).toBeNull();
    expect(mocks.classes).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('账号删除分项结果').textContent).toContain('已关闭');
    expect(screen.getByLabelText('账号删除分项结果').textContent).not.toContain('未确认释放');
    expect(mocks.router.push).not.toHaveBeenCalled();
  });
});


describe('UI01 learner list selection boundaries', () => {
  it('omits row selection checkboxes and bulk action bar on the standalone learners management screen', async () => {
    render(<TeachingLearnersScreen />);
    await screen.findByRole('button', { name: '中文学员' });
    const table = screen.getByRole('table', { name: '学员列表' });
    expect(within(table).getAllByRole('columnheader').map(header => header.textContent?.trim())).toEqual(['用户名', '所属班级', '到期时间', '状态', '操作']);
    expect(within(table).queryByRole('columnheader', { name: '选择' })).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('group', { name: '学员批量操作' })).toBeNull();
  });

  it('retains exact selected learners across server pages in embedded class view and confirms their full names and classes', async () => {
    mocks.route.path = '/admin/teaching/classes/class-a';
    const second = { ...learner, id: 'learner-b', username: '第二页学员' };
    mocks.learners.mockResolvedValueOnce({ items: [learner], total: 26, page: 1, pageSize: 25 });
    const view = render(<TeachingLearnersScreen routeClassId={classA.id} embedded />);
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择中文学员' }));
    mocks.learners.mockResolvedValueOnce({ items: [second], total: 26, page: 2, pageSize: 25 });
    mocks.route.query = 'learnerPage=2'; view.rerender(<TeachingLearnersScreen routeClassId={classA.id} embedded />);
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择第二页学员' }));
    expect(screen.getByText('已选 2 人')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '批量重置密码' }));
    const table = within(await screen.findByRole('table', { name: '确认重置名单' }));
    expect(table.getByText('中文学员')).toBeTruthy(); expect(table.getByText('第二页学员')).toBeTruthy();
    expect(table.getAllByText(classA.name)).toHaveLength(2);
  });

  it('selects only rows with the server reset action and both versions in embedded class view, then clears selection on actual identity changes', async () => {
    mocks.route.path = '/admin/teaching/classes/class-a';
    teacher.permissionGrants![0].permissions = ['teaching.class.read', 'teaching.class.manage', 'iam.user.create_learner', 'teaching.learner.reset_password'];
    const denied = { ...learner, id: 'denied', username: '只读学员', accountActions: { ...accountActions, allowedActions: { ...accountActions.allowedActions, resetPassword: false } } };
    const old = { ...learner, id: 'old', username: '待刷新版本学员', accountActions: { ...accountActions, credentialVersion: undefined } };
    mocks.learners.mockResolvedValue({ items: [learner, denied, old], total: 3, page: 1, pageSize: 25 });
    const view = render(<TeachingLearnersScreen routeClassId={classA.id} embedded />);
    await screen.findByRole('button', { name: learner.username });
    expect((screen.getByRole('checkbox', { name: '选择只读学员' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('checkbox', { name: '选择待刷新版本学员' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('group', { name: '学员批量操作' })).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: '全选本页可操作学员' }));
    expect(screen.getByText('已选 1 人')).toBeTruthy();
    mocks.session.profile.id = 'other-user'; view.rerender(<TeachingLearnersScreen routeClassId={classA.id} embedded />);
    expect(screen.queryByRole('group', { name: '学员批量操作' })).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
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

it('loads the full class catalog on demand when transferring from an embedded class learner list', async () => {
  const classB: TeachingClass = {
    ...classA,
    id: 'class-b',
    name: '网络安全二班',
    code: 'CLASS-B',
    lifecycleVersion: 5,
  };
  mocks.route.path = '/admin/teaching/classes/class-a';
  mocks.classes.mockResolvedValue([classA, classB]);
  const changed = vi.fn();
  render(<TeachingLearnersScreen routeClassId={classA.id} embedded embeddedClass={classA} onChanged={changed} />);
  await screen.findByRole('button', { name: '中文学员' });
  expect(mocks.classes).not.toHaveBeenCalled();

  const menu = await openRowMoreMenu('中文学员');
  fireEvent.click(within(menu).getByRole('menuitem', { name: '调班' }));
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
