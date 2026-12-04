import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApiError } from '@/lib/admin-api';
import type { AdminProfile } from '@/lib/admin-types';
import type { IdentityOperation, PlatformAccountDetail, PlatformRole } from '@/lib/platform-accounts-api';

const mocks = vi.hoisted(() => ({
  refreshAccess: vi.fn(), revoke: vi.fn(), accounts: vi.fn(), detail: vi.fn(), roles: vi.fn(), role: vi.fn(), permissions: vi.fn(), update: vi.fn(), grant: vi.fn(), create: vi.fn(), operation: vi.fn(), spaces: vi.fn(), push: vi.fn(),
  profile: { value: null as AdminProfile | null },
  session: { profile: { id: 'admin' }, token: 'token', isReady: true, isAdmin: true },
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock('./use-admin-session', () => ({ useAdminSession: () => mocks.session }));
vi.mock('./cloud-workspace-provider', () => ({ useCloudWorkspace: () => ({ profile: mocks.profile.value, isReady: true, retry: mocks.refreshAccess }) }));
vi.mock('@/lib/admin-api', async original => ({ ...await original<typeof import('@/lib/admin-api')>(), fetchCloudWorkspaces: mocks.spaces }));
vi.mock('@/lib/platform-accounts-api', async original => ({ ...await original<typeof import('@/lib/platform-accounts-api')>(),
  fetchPlatformAccounts: mocks.accounts, fetchPlatformAccount: mocks.detail, fetchPlatformRoles: mocks.roles, fetchPlatformRole: mocks.role, fetchPermissionCatalog: mocks.permissions,
  revokeAccountRole: mocks.revoke, updatePlatformAccount: mocks.update, grantAccountRole: mocks.grant, createPlatformAccount: mocks.create, fetchIdentityOperation: mocks.operation,
}));

import { PlatformAccountDetailScreen } from './platform-account-detail-screen';
import { PlatformAccountsScreen } from './platform-accounts-screen';
import { PlatformAccountCreateDialog } from './platform-account-create-dialog';

const role: PlatformRole = { id: 'observer', key: 'observer', name: '观察员', description: '只读', preset: false, revision: 4, permissions: ['account.self.read'], availableScopes: ['platform'], assignmentCount: 0 };
const account: PlatformAccountDetail = { id: 'teacher-a', loginUsername: 'teacher-a', displayName: '张老师', status: 'active', accountLifecycle: 'staff', cloudWorkspaceId: 'space-a',
  assignments: [], classes: [], createdAt: '2026-11-13T00:00:00.000Z', modules: ['workbench'], operations: [], lastAudit: [], availableClasses: [], accessBlockReasons: [], version: 2 };
const operation: IdentityOperation = { id: 'create-a', userId: 'teacher-a', kind: 'create', status: 'completed', retryable: false, requiresReview: false, affectedClasses: [], allowedActions: [],
  reconciliation: { subject: null, username: 'teacher-a', cloudWorkspaceId: 'space-a', roles: [], status: null, expectedUpdatedAt: '2026-11-13T00:00:00.000Z' } };

beforeEach(() => {
  vi.resetAllMocks(); window.localStorage.clear(); window.sessionStorage.clear(); window.history.replaceState({}, '', '/admin/workbench/accounts');
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  mocks.profile.value = { id: 'admin', username: 'admin', role: 'admin', isPlatformManager: true, rbacMode: 'enforce' };
  mocks.roles.mockResolvedValue([role]); mocks.role.mockResolvedValue({ ...role, revision: 7 }); mocks.permissions.mockResolvedValue([{ key: 'account.self.read', label: '查看本人账号', customizable: true, availableScopes: ['platform'] }]); mocks.spaces.mockResolvedValue([]); mocks.detail.mockResolvedValue(account);
  mocks.accounts.mockResolvedValue({ items: [account], total: 100, page: 1, pageSize: 20 });
  mocks.update.mockResolvedValue({ ...account, displayName: '新姓名' }); mocks.grant.mockResolvedValue({ id: 'assignment-a' });
  mocks.operation.mockRejectedValue(new Error('结果待确认'));
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });


async function selectAccountGrantRole() {
  render(<PlatformAccountDetailScreen accountId="teacher-a" />);
  fireEvent.keyDown(await screen.findByRole('tab', { name: '角色与范围' }), { key: 'Enter' });
  fireEvent.click(screen.getByRole('button', { name: '授予角色' }));
  fireEvent.keyDown(screen.getByRole('combobox', { name: '授予角色' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('option', { name: '观察员' }));
  fireEvent.click(screen.getByRole('checkbox', { name: '确认授权影响' }));
  fireEvent.click(screen.getByRole('button', { name: /^确认$/ }));
}

describe('R0.2 platform account navigation and editing', () => {
  it('revalidates the actor after a successful self-role change instead of retrying the accepted write', async () => {
    mocks.detail.mockResolvedValue({ ...account, id: 'admin', loginUsername: 'admin', assignments: [
      { id: 'own-assignment', userId: 'admin', roleKey: role.key, role, scopeType: 'platform', scopeId: '', status: 'active' },
    ] });
    mocks.revoke.mockResolvedValue({ id: 'own-assignment' });
    render(<PlatformAccountDetailScreen accountId="admin" />);
    fireEvent.keyDown(await screen.findByRole('tab', { name: '角色与范围' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    fireEvent.click(screen.getByRole('button', { name: '确认撤销' }));
    await waitFor(() => expect(mocks.refreshAccess).toHaveBeenCalledTimes(1));
    expect(mocks.revoke).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/撤销失败/)).toBeNull();
  });

  it.each(['cel', 'data-dense'])('opens the username in a dialog and preserves list filters in %s', async theme => {
    document.documentElement.dataset.platformTheme = theme;
    window.history.replaceState({}, '', '/admin/workbench/accounts?search=teacher&status=active&page=3&pageSize=50');
    mocks.accounts.mockResolvedValue({ items: [account], total: 200, page: 3, pageSize: 50 });
    render(<PlatformAccountsScreen />);
    const username = await screen.findByRole('button', { name: 'teacher-a' });
    await waitFor(() => expect(mocks.accounts).toHaveBeenLastCalledWith(expect.any(String), 'token', expect.objectContaining({ search: 'teacher', status: 'active', page: 3, pageSize: 50 }), expect.any(AbortSignal)));
    fireEvent.click(username);
    expect(await screen.findByRole('dialog', { name: 'teacher-a' })).toBeTruthy();
    expect(window.location.search).toContain('page=3');
    expect(window.location.search).toContain('search=teacher');
    expect(screen.queryByRole('button', { name: '详情' })).toBeNull();
    expect(screen.queryByText('身份已同步')).toBeNull();
    expect(screen.queryByLabelText('用户批量操作')).toBeNull();
    delete document.documentElement.dataset.platformTheme;
  });

  it('renders detail as a page and returns only to the validated user list', async () => {
    render(<PlatformAccountDetailScreen accountId="teacher-a" returnTo="https://evil.invalid" />);
    await screen.findByRole('heading', { name: 'teacher-a', level: 1 });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('teacher-a', { selector: 'dd' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '返回用户列表' }));
    expect(mocks.push).toHaveBeenCalledWith('/admin/workbench/accounts');
    fireEvent.click(screen.getByText('内部标识'));
    expect(screen.getByText('用户编号 teacher-a')).toBeTruthy();
  });

  it('keeps an edited draft until the explicit discard action and rereads saved data', async () => {
    render(<PlatformAccountDetailScreen accountId="teacher-a" returnTo="/admin/workbench/accounts?search=teacher&page=2" />);
    fireEvent.click(await screen.findByRole('button', { name: '编辑资料' }));
    fireEvent.change(screen.getByRole('textbox', { name: '修改姓名' }), { target: { value: '新姓名' } });
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    const confirm = screen.getByRole('dialog', { name: '放弃未保存的修改' });
    fireEvent.click(within(confirm).getByRole('button', { name: '继续编辑' }));
    expect(screen.getByRole('textbox', { name: '修改姓名' })).toHaveProperty('value', '新姓名');
    mocks.detail.mockResolvedValue({ ...account, displayName: '新姓名', version: 3 });
    fireEvent.click(screen.getByRole('button', { name: /^确认$/ }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith(expect.any(String), 'token', 'teacher-a', expect.objectContaining({ displayName: '新姓名', expectedVersion: 2 }), expect.any(AbortSignal)));
    await waitFor(() => expect(mocks.detail).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('新姓名')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '返回用户列表' }));
    expect(mocks.push).toHaveBeenCalledWith('/admin/workbench/accounts?search=teacher&page=2');
  });

  it('requires an object and scope impact confirmation and sends the selected role revision', async () => {
    render(<PlatformAccountDetailScreen accountId="teacher-a" />);
    fireEvent.keyDown(await screen.findByRole('tab', { name: '角色与范围' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: '授予角色' }));
    fireEvent.keyDown(screen.getByRole('combobox', { name: '授予角色' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('option', { name: '观察员' }));
    expect(screen.getByRole('button', { name: /^确认$/ })).toHaveProperty('disabled', true);
    expect(screen.getByText(/向 teacher-a 授予/)).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: '确认授权影响' }));
    fireEvent.click(screen.getByRole('button', { name: /^确认$/ }));
    await waitFor(() => expect(mocks.grant).toHaveBeenCalledWith(expect.any(String), 'token', 'teacher-a', expect.objectContaining({ roleKey: 'observer', expectedRevision: 4, scopeType: 'platform', scopeId: '' }), expect.any(AbortSignal)));
    await waitFor(() => expect(mocks.detail).toHaveBeenCalledTimes(2));
  });


  it('rereads a conflicted role, preserves its target scope and requires fresh confirmation before submitting the new revision', async () => {
    const scopedRole = { ...role, availableScopes: ['workspace', 'platform'] as PlatformRole['availableScopes'] };
    mocks.roles.mockResolvedValue([scopedRole]);
    mocks.role.mockResolvedValue({ ...scopedRole, revision: 7, permissions: ['range.instance.read'] });
    mocks.permissions.mockResolvedValue([{ key: 'range.instance.read', label: '查看本人单实例', customizable: true, availableScopes: ['workspace'] }]);
    mocks.grant.mockRejectedValueOnce(new AdminApiError(409, '角色或关联授权已变化，请重新查看后授予。')).mockResolvedValueOnce({ id: 'new-assignment' });
    await selectAccountGrantRole();
    const review = await screen.findByRole('button', { name: '重新核对角色' });
    expect(screen.getByRole('checkbox', { name: '确认授权影响' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('checkbox', { name: '确认授权影响' })).toHaveProperty('disabled', true);
    fireEvent.click(review);
    const summary = await screen.findByLabelText('当前授权角色核对');
    expect(within(summary).getByText('7')).toBeTruthy(); expect(within(summary).getByText(/查看本人单实例/)).toBeTruthy();
    expect(within(summary).getByText(/账号所属范围、全平台/)).toBeTruthy();
    expect(screen.getByRole('combobox', { name: '授权范围' }).textContent).toBe('账号所属范围');
    expect(screen.getByRole('button', { name: /^确认$/ })).toHaveProperty('disabled', true);
    expect(mocks.role).toHaveBeenCalledWith(expect.any(String), 'token', 'observer', expect.any(AbortSignal));
    fireEvent.click(screen.getByRole('checkbox', { name: '确认授权影响' }));
    fireEvent.click(screen.getByRole('button', { name: /^确认$/ }));
    await waitFor(() => expect(mocks.grant).toHaveBeenCalledTimes(2));
    expect(mocks.grant.mock.calls[0][3]).toMatchObject({ expectedRevision: 4, scopeType: 'workspace', scopeId: 'space-a' });
    expect(mocks.grant.mock.calls[1][3]).toMatchObject({ expectedRevision: 7, scopeType: 'workspace', scopeId: 'space-a' });
    expect(mocks.grant.mock.calls[1][2]).toBe('teacher-a');
    await waitFor(() => expect(mocks.detail).toHaveBeenCalledTimes(2));
  });

  it('keeps a failed role refresh unconfirmed and permits the same recheck without using stale data', async () => {
    mocks.grant.mockRejectedValueOnce(new AdminApiError(409, '角色版本已变化'));
    mocks.role.mockRejectedValueOnce(new Error('角色读取中断')).mockResolvedValueOnce({ ...role, revision: 8 });
    await selectAccountGrantRole();
    fireEvent.click(await screen.findByRole('button', { name: '重新核对角色' }));
    await screen.findByText('角色读取中断');
    expect(screen.queryByLabelText('当前授权角色核对')).toBeNull();
    expect(screen.getByRole('checkbox', { name: '确认授权影响' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: /^确认$/ })).toHaveProperty('disabled', true);
    expect(mocks.grant).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '重新核对角色' }));
    expect(await screen.findByLabelText('当前授权角色核对')).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: '确认授权影响' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('button', { name: /^确认$/ })).toHaveProperty('disabled', true);
  });

  it('retains an invalidated scope and requires an explicit new scope rather than silently broadening it', async () => {
    mocks.roles.mockResolvedValue([{ ...role, availableScopes: ['workspace', 'platform'] }]);
    mocks.role.mockResolvedValue({ ...role, revision: 9, availableScopes: ['platform'] });
    mocks.grant.mockRejectedValueOnce(new AdminApiError(409, '角色版本已变化')).mockResolvedValueOnce({ id: 'new-assignment' });
    await selectAccountGrantRole();
    fireEvent.click(await screen.findByRole('button', { name: '重新核对角色' }));
    await screen.findByText('原授权范围已不适用于当前角色，请明确选择合法范围后再确认。');
    expect(screen.getByRole('checkbox', { name: '确认授权影响' })).toHaveProperty('disabled', true);
    expect(mocks.grant).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByRole('combobox', { name: '授权范围' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('option', { name: '全平台' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '确认授权影响' }));
    fireEvent.click(screen.getByRole('button', { name: /^确认$/ }));
    await waitFor(() => expect(mocks.grant).toHaveBeenCalledTimes(2));
    expect(mocks.grant.mock.calls[1][3]).toMatchObject({ expectedRevision: 9, scopeType: 'platform', scopeId: '' });
  });

  it('aborts an old detail request when effective management permission is lost', async () => {
    let finish: ((value: PlatformAccountDetail) => void) | undefined;
    mocks.detail.mockImplementation(() => new Promise<PlatformAccountDetail>(resolve => { finish = resolve; }));
    const view = render(<PlatformAccountDetailScreen accountId="teacher-a" />);
    await waitFor(() => expect(mocks.detail).toHaveBeenCalled());
    const signal = mocks.detail.mock.calls[0][3] as AbortSignal;
    mocks.profile.value = { ...mocks.profile.value!, isPlatformManager: false };
    view.rerender(<PlatformAccountDetailScreen accountId="teacher-a" />);
    expect(signal.aborted).toBe(true);
    await act(async () => finish?.(account));
    expect(screen.getByText('当前账号无权管理平台用户。')).toBeTruthy();
    expect(screen.queryByText('张老师')).toBeNull();
  });

  it('restores an unknown create operation and queries that operation without creating another account', async () => {
    window.sessionStorage.setItem('platform-account-operations:admin', JSON.stringify(['create-a']));
    render(<PlatformAccountsScreen />);
    fireEvent.click(await screen.findByRole('button', { name: '账号操作记录（1）' }));
    expect(await screen.findByText(/有 1 项开通结果需要核对/)).toBeTruthy();
    mocks.operation.mockResolvedValue(operation);
    fireEvent.click(screen.getByRole('button', { name: '查询原开通结果' }));
    const detail = await screen.findByRole('button', { name: '进入用户详情' });
    fireEvent.click(detail);
    expect(await screen.findByRole('dialog', { name: 'teacher-a' })).toBeTruthy();
    expect(mocks.operation).toHaveBeenLastCalledWith(expect.any(String), 'token', 'create-a', expect.any(AbortSignal));
    expect(mocks.create).not.toHaveBeenCalled();
  });


  it('keeps accepted creation progress available before the real user record exists', async () => {
    window.sessionStorage.setItem('platform-account-operations:admin', JSON.stringify(['create-a']));
    mocks.operation.mockResolvedValue({ ...operation, status: 'pending' });
    render(<PlatformAccountsScreen />);
    fireEvent.click(await screen.findByRole('button', { name: '账号操作记录（1）' }));
    await screen.findByLabelText('身份操作进度');
    expect(screen.queryByRole('button', { name: '进入用户详情' })).toBeNull();
    expect(screen.getByRole('button', { name: '刷新状态' })).toBeTruthy();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('locks an unconfirmed creation payload while permitting an idempotent retry', async () => {
    mocks.create.mockRejectedValueOnce(new Error('连接中断')).mockResolvedValueOnce(operation);
    const onSubmitted = vi.fn();
    render(<PlatformAccountCreateDialog mode="create" token="token" roles={[{ ...role, key: 'platform_admin', name: '平台管理员' }]} onIntent={vi.fn()} onClose={vi.fn()} onSubmitted={onSubmitted} />);
    fireEvent.change(screen.getByRole('textbox', { name: '用户名' }), { target: { value: 'teacher-a' } });
    fireEvent.change(screen.getByRole('textbox', { name: '姓名' }), { target: { value: '张老师' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '选择平台管理员' }));
    fireEvent.click(screen.getByRole('button', { name: '创建账号' }));
    const retry = await screen.findByRole('button', { name: '重试本次提交' });
    expect(screen.getByRole('textbox', { name: '用户名' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('checkbox', { name: '选择平台管理员' })).toHaveProperty('disabled', true);
    fireEvent.click(retry);
    await waitFor(() => expect(onSubmitted).toHaveBeenCalledWith(operation));
    expect(mocks.create.mock.calls[0][2]).toEqual(mocks.create.mock.calls[1][2]);
  });
});
