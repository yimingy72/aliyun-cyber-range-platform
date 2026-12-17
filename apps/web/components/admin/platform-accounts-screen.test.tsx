import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformAccount, PlatformAccountDetail } from '@/lib/platform-accounts-api';

const mocks = vi.hoisted(() => ({ accounts: vi.fn(), detail: vi.fn(), roles: vi.fn(), classes: vi.fn(), password: vi.fn(), status: vi.fn(), writable: true, workspaceId: 'space-a' }));
vi.mock('./use-admin-session', () => ({ useAdminSession: () => ({ token: 'token', isReady: true }) }));
vi.mock('./use-platform-management', () => ({ usePlatformManagement: () => ({ source: 'admin', ready: true, isPlatformAdmin: true,
  writable: mocks.writable, profile: { id: 'admin' }, session: { token: 'token' } }) }));
vi.mock('./cloud-workspace-provider', () => ({ useCloudWorkspace: () => ({ workspace: { id: mocks.workspaceId, displayName: '教学空间 A', isReadOnly: false } }) }));
vi.mock('@/lib/platform-accounts-api', async original => ({ ...await original<typeof import('@/lib/platform-accounts-api')>(),
  fetchPlatformAccounts: mocks.accounts, fetchPlatformAccount: mocks.detail, fetchPlatformRoles: mocks.roles, fetchPlatformLearnerClasses: mocks.classes, setPlatformAccountStatus: mocks.status }));
vi.mock('@/lib/teaching-api', async original => ({ ...await original<typeof import('@/lib/teaching-api')>(), readTeachingLearnerPassword: mocks.password }));
vi.mock('./identity-operation-panel', () => ({ IdentityOperationPanel: () => <p>已受理操作</p> }));
import { PlatformAccountsScreen } from './platform-accounts-screen';
import { PlatformAccountDetailDialog } from './platform-account-detail-dialog';

function learner(id: string, className: string): PlatformAccount {
  return { id, loginUsername: `technical-${id}`, displayName: '张同学', status: 'active', accountLifecycle: 'class_managed', cloudWorkspaceId: 'space-a',
    cloudWorkspace: { id: 'space-a', displayName: '教学空间 A', provider: 'alibaba_cloud' }, assignments: [],
    classes: [{ id: `class-${id}`, name: className, relation: 'learner', expiresAt: '2099-11-17T00:00:00.000Z' }], learnerActions: { viewPassword: true, delete: true },
    learnerLogin: { username: '张同学', classId: `class-${id}`, classCode: id }, createdAt: '2026-11-17T00:00:00.000Z' };
}
const learners = [learner('one', '攻防一班'), { ...learner('two', '攻防二班'), displayName: 'technical-two' }];
beforeEach(() => {
  vi.clearAllMocks(); mocks.writable = true; mocks.workspaceId = 'space-a'; window.sessionStorage.clear(); window.localStorage.clear();
  window.history.replaceState({}, '', '/admin/workbench/accounts');
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = vi.fn();
  mocks.accounts.mockResolvedValue({ items: learners, total: 2, page: 1, pageSize: 20 });
  mocks.roles.mockResolvedValue([]);
  mocks.classes.mockResolvedValue(learners.flatMap(account => account.classes.map(row => ({ ...row, code: row.id }))));
  mocks.status.mockResolvedValue({ id: 'status-one', status: 'completed', allowedActions: [], retryable: false, requiresReview: false });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('UI02 account identification', () => {
  it('keeps the selected learner identifiable in a narrow table and clears the action group', async () => {
    const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(340);
    try {
      render(<PlatformAccountsScreen initialQuery="view=learners" />);
      const checkbox = await screen.findByRole('checkbox', { name: /选择账号.*攻防二班/ });
      const name = checkbox.closest('tr')!.querySelector('[data-column-id="name"]')!;
      expect(name.textContent).toContain('有效 · 攻防二班');
      expect(name.textContent).toContain('到期 2099');
      fireEvent.click(checkbox);
      const actions = screen.getByRole('group', { name: '用户批量操作' });
      expect(within(actions).getByRole('button', { name: '批量停用' })).toHaveProperty('disabled', false);
      fireEvent.click(within(actions).getByRole('button', { name: '清除选择' }));
      expect(screen.queryByRole('group', { name: '用户批量操作' })).toBeNull();
    } finally { width.mockRestore(); }
  });
  it('opens the staff creation link once after its catalog loads and closes on revocation', async () => {
    let finishRoles!: (roles: []) => void;
    mocks.roles.mockReturnValueOnce(new Promise(resolve => { finishRoles = resolve; }));
    window.history.replaceState({ retained: true }, '', '/admin/workbench/accounts?action=create');
    const view = render(<PlatformAccountsScreen initialQuery="action=create" />);
    await screen.findAllByRole('button', { name: '张同学' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.location.search).toBe('?action=create');
    finishRoles([]);
    const dialog = await screen.findByRole('dialog', { name: '创建职工账号' });
    expect(window.location.search).not.toContain('action');
    expect(window.history.state.retained).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '创建账号' }));
    expect(screen.queryByRole('dialog', { name: '创建职工账号' })).toBeTruthy();
    mocks.writable = false;
    view.rerender(<PlatformAccountsScreen initialQuery="action=create" />);
    expect(screen.queryByRole('dialog')).toBeNull();
    window.history.replaceState(null, '', '/admin/workbench/accounts?action=create');
    view.rerender(<PlatformAccountsScreen initialQuery="action=create&page=1" />);
    expect(window.location.search).not.toContain('action');
    mocks.writable = true;
    view.rerender(<PlatformAccountsScreen initialQuery="action=create&page=1" />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('defaults to platform users and requests the learner view from the server with independent columns', async () => {
    const expired = { ...learners[0], accessIssue: 'class_expired' };
    mocks.accounts.mockImplementation(async (_base, _token, query) => ({
      items: query.view === 'learners' ? [expired, learners[1]] : [], total: query.view === 'learners' ? 2 : 0, page: 1, pageSize: 20,
    }));
    render(<PlatformAccountsScreen />);
    expect(screen.getByRole('heading', { name: '平台用户' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '平台用户' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('combobox', { name: '筛选角色' })).toBeTruthy();
    await screen.findByText('暂无平台用户');
    fireEvent.mouseDown(screen.getByRole('tab', { name: '学员用户' }), { button: 0, ctrlKey: false });
    const table = screen.getByRole('table', { name: '学员用户列表' });
    await within(table).findByText('攻防二班');
    expect(within(table).getAllByText('张同学')).toHaveLength(2);
    expect(within(table).getByRole('columnheader', { name: '到期时间' })).toBeTruthy();
    expect(within(table).getByText('已停用')).toBeTruthy();
    expect(within(table).getByText('有效')).toBeTruthy();
    expect(within(table).queryByText(/technical-/)).toBeNull();
    expect(within(table).queryByRole('columnheader', { name: '角色' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: '筛选角色' })).toBeNull();
    expect(screen.getByRole('combobox', { name: '筛选班级' })).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: '筛选固定空间' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: '筛选账号类型' })).toBeNull();
    expect(mocks.accounts).toHaveBeenLastCalledWith(expect.any(String), 'token', expect.objectContaining({ view: 'learners', workspaceId: 'space-a', page: 1 }), expect.any(AbortSignal));
  });

  it('reads the selected same-name learner password only on request and retains the scoped filters', async () => {
    mocks.password.mockResolvedValue({ operationId: 'op-two', username: '张同学', password: 'fixture-only', className: '攻防二班' });
    render(<PlatformAccountsScreen initialQuery="view=learners&search=张&classId=class-two&status=active&pageSize=50" />);
    const table = screen.getByRole('table', { name: '学员用户列表' });
    const more = await within(table).findByRole('button', { name: /攻防二班.*更多操作/ });
    expect(mocks.accounts).toHaveBeenLastCalledWith(expect.any(String), 'token', expect.objectContaining({ classId: 'class-two', status: 'active' }), expect.any(AbortSignal));
    expect(within(table).getByRole('button', { name: /删除.*攻防二班/ })).toBeTruthy();
    fireEvent.keyDown(more, { key: 'ArrowDown' });
    expect(await screen.findByRole('menuitem', { name: '编辑' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: '用户详情' })).toBeNull();
    expect(mocks.password).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('menuitem', { name: '查看密码' }));
    const dialog = await screen.findByRole('dialog', { name: '查看密码' });
    await within(dialog).findByLabelText('张同学的密码');
    expect(within(dialog).getByText('攻防二班')).toBeTruthy();
    expect(within(dialog).queryByText('平台最近设置的密码')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: '下载账号密码' })).toBeNull();
    expect(mocks.password).toHaveBeenCalledWith(expect.any(String), 'token', 'two', { workspaceId: 'space-a', signal: expect.any(AbortSignal) });
    expect(mocks.detail).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    expect(new URLSearchParams(window.location.search).get('search')).toBe('张');
    expect(new URLSearchParams(window.location.search).get('pageSize')).toBe('50');
    expect(new URLSearchParams(window.location.search).get('classId')).toBe('class-two');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('clears a deep-linked account and ignores a late detail response on an actual workspace change', async () => {
    let finishDetail!: (account: PlatformAccountDetail) => void;
    mocks.detail.mockReturnValueOnce(new Promise(resolve => { finishDetail = resolve; }));
    const view = render(<PlatformAccountsScreen initialQuery="view=learners&account=two&page=3" />);
    await waitFor(() => expect(mocks.detail).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('dialog', { name: '用户详情' })).toBeTruthy();
    mocks.workspaceId = 'space-b';
    mocks.accounts.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20 });
    view.rerender(<PlatformAccountsScreen initialQuery="view=learners&account=two&page=3" />);
    finishDetail({ ...learners[1], modules: [], operations: [], lastAudit: [], availableClasses: [], accessBlockReasons: [] });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mocks.detail).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('攻防二班')).toBeNull();
    expect(mocks.accounts).toHaveBeenLastCalledWith(expect.any(String), 'token', expect.objectContaining({ workspaceId: 'space-b', page: 1 }), expect.any(AbortSignal));
  });

  it('identifies the selected same-name learner by class before sending the exact account ID', async () => {
    render(<PlatformAccountsScreen initialQuery="view=learners" />);
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择账号 张同学 · 随班级管理 · 攻防二班' }));
    fireEvent.click(screen.getByRole('button', { name: '批量停用' }));
    const dialog = await screen.findByRole('dialog', { name: '批量停用账号' });
    expect(within(dialog).getByLabelText('操作目标').textContent).toBe('张同学 · 随班级管理 · 攻防二班');
    expect(within(dialog).queryByText(/攻防一班|教学空间 A|technical-/)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: '确认执行' }));
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(1));
    expect(mocks.status).toHaveBeenCalledWith(expect.any(String), 'token', 'two', expect.objectContaining({ status: 'disabled' }), expect.any(AbortSignal));
  });

  it('clears selected targets and closes a pending confirmation after write permission is removed', async () => {
    const view = render(<PlatformAccountsScreen initialQuery="view=learners" />);
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择账号 张同学 · 随班级管理 · 攻防二班' }));
    fireEvent.click(screen.getByRole('button', { name: '批量停用' }));
    await screen.findByRole('dialog', { name: '批量停用账号' });
    mocks.writable = false; view.rerender(<PlatformAccountsScreen initialQuery="view=learners" />);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '批量停用账号' })).toBeNull());
    expect(screen.queryByLabelText('用户批量操作')).toBeNull();
    expect(mocks.status).not.toHaveBeenCalled();
  });

  it('keeps the current class visible on details and in a single-account status confirmation', async () => {
    const account: PlatformAccountDetail = { ...learners[1], modules: [], operations: [], lastAudit: [], availableClasses: [], accessBlockReasons: [] };
    mocks.detail.mockResolvedValue(account);
    render(<PlatformAccountDetailDialog id="two" actorId="admin" token="token" writable roles={[]} onClose={vi.fn()} onChanged={vi.fn()} onNotice={vi.fn()} />);
    await screen.findByText('攻防二班');
    fireEvent.click(screen.getByRole('button', { name: '停用账号' }));
    const dialog = screen.getByRole('dialog', { name: '停用账号' });
    expect(within(dialog).getByLabelText('操作目标').textContent).toBe('张同学 · 随班级管理 · 攻防二班');
  });
});
