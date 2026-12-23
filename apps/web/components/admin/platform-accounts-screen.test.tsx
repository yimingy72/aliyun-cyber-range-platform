import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformAccount, PlatformAccountDetail } from '@/lib/platform-accounts-api';

const mocks = vi.hoisted(() => ({ accounts: vi.fn(), detail: vi.fn(), roles: vi.fn(), permissions: vi.fn(), classes: vi.fn(), password: vi.fn(), status: vi.fn(), update: vi.fn(), updateAccess: vi.fn(), remove: vi.fn(), writable: true, workspaceId: 'space-a' }));
vi.mock('./use-admin-session', () => ({ useAdminSession: () => ({ token: 'token', isReady: true }) }));
vi.mock('./use-platform-management', () => ({ usePlatformManagement: () => ({ source: 'admin', ready: true, isPlatformAdmin: true,
  writable: mocks.writable, profile: { id: 'admin' }, session: { token: 'token' } }) }));
vi.mock('./cloud-workspace-provider', () => ({ useCloudWorkspace: () => ({ workspace: { id: mocks.workspaceId, displayName: '教学空间 A', isReadOnly: false } }) }));
vi.mock('@/lib/platform-accounts-api', async original => ({ ...await original<typeof import('@/lib/platform-accounts-api')>(),
  fetchPlatformAccounts: mocks.accounts, fetchPlatformAccount: mocks.detail, fetchPlatformRoles: mocks.roles, fetchPermissionCatalog: mocks.permissions,
  fetchPlatformLearnerClasses: mocks.classes, setPlatformAccountStatus: mocks.status,
  updatePlatformAccount: mocks.update, updatePlatformAccountAccess: mocks.updateAccess, deletePlatformAccount: mocks.remove }));
vi.mock('@/lib/teaching-api', async original => ({ ...await original<typeof import('@/lib/teaching-api')>(), readTeachingLearnerPassword: mocks.password }));
vi.mock('./identity-operation-panel', () => ({ IdentityOperationPanel: () => <p>已受理操作</p> }));
import { PlatformAccountsScreen } from './platform-accounts-screen';
import { PlatformAccountDetailDialog } from './platform-account-detail-dialog';
import { auditDifference } from './platform-audit-screen';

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
  mocks.permissions.mockResolvedValue([
    { key: 'module.workbench.access', label: '进入工作台', customizable: true, availableScopes: ['platform'] },
    { key: 'module.range.access', label: '进入靶场', customizable: true, availableScopes: ['workspace'] },
    { key: 'range.image.read', label: '查看已发布镜像', customizable: true, availableScopes: ['workspace'] },
    { key: 'range.image.write', label: '导入和编辑本人镜像', customizable: true, availableScopes: ['workspace'] },
  ]);
  mocks.classes.mockResolvedValue(learners.flatMap(account => account.classes.map(row => ({ ...row, code: row.id }))));
  mocks.status.mockResolvedValue({ id: 'status-one', status: 'completed', allowedActions: [], retryable: false, requiresReview: false });
  mocks.update.mockResolvedValue({});
  mocks.updateAccess.mockResolvedValue({ userId: 'staff-1', roles: [], permissionOverrides: [], effectivePermissions: [] });
  mocks.remove.mockResolvedValue({ id: 'staff-1', deleted: true });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('UI02 account identification', () => {
  it('omits the selection column in both views and keeps learners identifiable in a narrow table', async () => {
    const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(340);
    try {
      render(<PlatformAccountsScreen initialQuery="view=learners" />);
      const deleteBtn = await screen.findByRole('button', { name: /删除.*攻防二班/ });
      const name = deleteBtn.closest('tr')!.querySelector('[data-column-id="name"]')!;
      expect(name.textContent).toContain('有效 · 攻防二班');
      expect(name.textContent).toContain('到期 2099');
      expect(screen.queryByRole('columnheader', { name: '选择' })).toBeNull();
      expect(screen.queryByRole('checkbox')).toBeNull();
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
    expect(within(table).queryByRole('columnheader', { name: '选择' })).toBeNull();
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

  it('hides unchecked subordinate roles when platform_admin is checked and reveals them when unchecked on another admin', async () => {
    const adminRole = {
      id: 'role-platform-admin', key: 'platform_admin', name: '平台管理员', description: '全平台',
      preset: true, revision: 1, permissions: ['module.workbench.access', 'module.range.access'],
      availableScopes: ['platform' as const], assignmentCount: 2,
    };
    const teacherRole = {
      id: 'role-teacher', key: 'teacher', name: '老师', description: '教学',
      preset: true, revision: 1, permissions: ['module.workbench.access'],
      availableScopes: ['workspace' as const], assignmentCount: 1,
    };
    const rangeRole = {
      id: 'role-range-author', key: 'range_author', name: '靶场制作者', description: '靶场',
      preset: true, revision: 1, permissions: ['module.range.access'],
      availableScopes: ['workspace' as const], assignmentCount: 1,
    };
    const selfAdmin: PlatformAccount = {
      id: 'admin', loginUsername: 'admin', displayName: '管理员', status: 'active', accountLifecycle: 'staff',
      cloudWorkspaceId: null,
      assignments: [{ id: 'a-admin', userId: 'admin', roleKey: 'platform_admin', scopeType: 'platform', scopeId: '', status: 'active', role: adminRole }],
      classes: [], createdAt: '2026-11-17T00:00:00.000Z', version: 1,
    };
    const otherAdmin: PlatformAccount = {
      id: 'admin-2', loginUsername: 'admin2', displayName: '副管理员', status: 'active', accountLifecycle: 'staff',
      cloudWorkspaceId: 'space-a',
      assignments: [{ id: 'a-admin2', userId: 'admin-2', roleKey: 'platform_admin', scopeType: 'platform', scopeId: '', status: 'active', role: adminRole }],
      classes: [], createdAt: '2026-11-17T00:00:00.000Z', version: 1,
    };
    mocks.accounts.mockResolvedValue({ items: [selfAdmin, otherAdmin], total: 2, page: 1, pageSize: 20 });
    mocks.roles.mockResolvedValue([adminRole, teacherRole, rangeRole]);
    mocks.detail.mockImplementation(async (_base, _token, id) => ({
      ...(id === 'admin' ? selfAdmin : otherAdmin),
      modules: ['workbench', 'range'], operations: [], lastAudit: [], availableClasses: [], accessBlockReasons: [],
      permissionOverrides: [], effectivePermissions: adminRole.permissions,
    }));

    render(<PlatformAccountsScreen />);
    expect(screen.queryByRole('columnheader', { name: '选择' })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: '编辑 admin' }));
    const selfDialog = within(await screen.findByRole('dialog', { name: '编辑用户 · admin' }));
    fireEvent.mouseDown(await selfDialog.findByRole('tab', { name: '角色权限' }), { button: 0, ctrlKey: false });
    expect(await selfDialog.findByText('已包含全部模块权限')).toBeTruthy();
    expect(selfDialog.getByRole('checkbox', { name: '角色 平台管理员' })).toHaveProperty('ariaChecked', 'true');
    expect(selfDialog.queryByRole('checkbox', { name: '角色 老师' })).toBeNull();
    expect(selfDialog.queryByRole('checkbox', { name: '角色 靶场制作者' })).toBeNull();
    fireEvent.click(selfDialog.getByRole('button', { name: '取消' }));

    fireEvent.click(screen.getByRole('button', { name: '编辑 admin2' }));
    const otherDialog = within(await screen.findByRole('dialog', { name: '编辑用户 · admin2' }));
    fireEvent.mouseDown(await otherDialog.findByRole('tab', { name: '角色权限' }), { button: 0, ctrlKey: false });
    expect(await otherDialog.findByText('已包含全部模块权限')).toBeTruthy();
    expect(otherDialog.queryByRole('checkbox', { name: '角色 老师' })).toBeNull();
    fireEvent.click(otherDialog.getByRole('checkbox', { name: '角色 平台管理员' }));
    expect(otherDialog.queryByText('已包含全部模块权限')).toBeNull();
    expect(otherDialog.getByRole('checkbox', { name: '角色 老师' })).toHaveProperty('disabled', false);
    expect(otherDialog.getByRole('checkbox', { name: '角色 靶场制作者' })).toHaveProperty('disabled', false);
  });

  it('renders status badge in user detail header, anchors actions in footer, and transitions cleanly to edit modal', async () => {
    const teacherRole = {
      id: 'role-teacher', key: 'teacher', name: '老师', description: '教学',
      preset: true, revision: 1, permissions: ['module.workbench.access'],
      availableScopes: ['workspace' as const], assignmentCount: 1,
    };
    const staffRow: PlatformAccount = {
      id: 'staff-1', loginUsername: 'os_teacher', displayName: 'OpenStack 实训导师', status: 'active', accountLifecycle: 'staff',
      cloudWorkspaceId: 'space-a', cloudWorkspace: { id: 'space-a', displayName: '教学空间 A', provider: 'alibaba_cloud' },
      assignments: [{ id: 'a1', userId: 'staff-1', roleKey: 'teacher', scopeType: 'workspace', scopeId: 'space-a', status: 'active', role: teacherRole }],
      classes: [], createdAt: '2026-12-14T12:54:38.000Z', version: 1,
    };
    mocks.accounts.mockResolvedValue({ items: [staffRow], total: 1, page: 1, pageSize: 20 });
    mocks.roles.mockResolvedValue([teacherRole]);
    mocks.detail.mockResolvedValue({
      ...staffRow, modules: ['workbench'], operations: [], lastAudit: [], availableClasses: [], accessBlockReasons: [],
      permissionOverrides: [], effectivePermissions: teacherRole.permissions,
    });

    render(<PlatformAccountsScreen />);
    fireEvent.click(await screen.findByRole('button', { name: 'os_teacher' }));
    const dialogEl = await screen.findByRole('dialog', { name: 'os_teacher' });
    const header = dialogEl.querySelector('.admin-dialog-header')!;
    const footer = dialogEl.querySelector('.admin-dialog-footer')!;
    expect(within(header as HTMLElement).getByText('启用')).toBeTruthy();
    expect(within(footer as HTMLElement).getByRole('button', { name: '编辑资料' })).toBeTruthy();
    expect(within(footer as HTMLElement).getByRole('button', { name: '重置密码' })).toBeTruthy();
    expect(within(footer as HTMLElement).getByRole('button', { name: '停用账号' })).toBeTruthy();
    expect(within(footer as HTMLElement).getByRole('button', { name: '关闭' })).toBeTruthy();

    fireEvent.click(within(footer as HTMLElement).getByRole('button', { name: '编辑资料' }));
    await screen.findByRole('dialog', { name: '编辑用户 · os_teacher' });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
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

  it('opens exactly one unified tabbed edit dialog for platform users and saves username, roles, and permission overrides', async () => {
    const rangeRole = {
      id: 'role-range-author', key: 'range_author', name: '靶场制作者', description: '靶场能力',
      preset: true, revision: 1, permissions: ['module.workbench.access', 'module.range.access', 'range.image.read'],
      availableScopes: ['workspace' as const], assignmentCount: 1,
    };
    const staffAccount: PlatformAccount = {
      id: 'staff-1', loginUsername: 'yym', displayName: '杨老师', status: 'active', accountLifecycle: 'staff',
      cloudWorkspaceId: 'space-a', cloudWorkspace: { id: 'space-a', displayName: '教学空间 A', provider: 'alibaba_cloud' },
      assignments: [{ id: 'a1', userId: 'staff-1', roleKey: 'range_author', scopeType: 'workspace', scopeId: 'space-a', status: 'active', role: rangeRole }],
      classes: [{ id: 'cls-1', name: '渗透一班', code: 'C01', relation: 'teacher', expiresAt: '2099-12-31T00:00:00.000Z' }],
      createdAt: '2026-11-17T00:00:00.000Z', version: 3,
    };
    const staffDetail: PlatformAccountDetail = {
      ...staffAccount, modules: ['workbench', 'range'], operations: [], lastAudit: [], availableClasses: [], accessBlockReasons: [],
      permissionOverrides: [], effectivePermissions: rangeRole.permissions,
    };
    let resolveDetail!: (value: PlatformAccountDetail) => void;
    mocks.accounts.mockResolvedValue({ items: [staffAccount], total: 1, page: 1, pageSize: 20 });
    mocks.roles.mockResolvedValue([rangeRole]);
    mocks.detail.mockReturnValueOnce(new Promise(resolve => { resolveDetail = resolve; }));

    render(<PlatformAccountsScreen />);
    const editBtn = await screen.findByRole('button', { name: '编辑 yym' });
    fireEvent.click(editBtn);

    // While loading: strictly ONE dialog (never a "用户详情" popup first!)
    const loadingDialogs = await screen.findAllByRole('dialog');
    expect(loadingDialogs).toHaveLength(1);
    expect(screen.queryByRole('dialog', { name: '用户详情' })).toBeNull();
    expect(screen.getByRole('dialog', { name: '编辑用户 · yym' })).toBeTruthy();

    resolveDetail(staffDetail);
    const dialog = within(await screen.findByRole('dialog', { name: '编辑用户 · yym' }));
    const usernameInput = await dialog.findByRole('textbox', { name: '用户名' });
    expect(usernameInput).toHaveProperty('value', 'yym');
    expect(dialog.getByRole('textbox', { name: '姓名' })).toHaveProperty('value', '杨老师');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);

    // Edit username (mixed case -> canonical lowercase) & displayName
    fireEvent.change(usernameInput, { target: { value: 'Yym_Renamed' } });
    fireEvent.change(dialog.getByRole('textbox', { name: '姓名' }), { target: { value: '杨新名' } });

    // Switch to 角色权限 tab and add a grant + deny override
    fireEvent.mouseDown(dialog.getByRole('tab', { name: '角色权限' }), { button: 0, ctrlKey: false });
    const permTabs = await dialog.findByRole('group', { name: '权限分类' });
    fireEvent.click(within(permTabs).getByRole('button', { name: /靶场管理/ }));
    fireEvent.click(dialog.getByRole('checkbox', { name: '导入和编辑本人镜像' }));
    fireEvent.click(dialog.getByRole('checkbox', { name: '查看已发布镜像' }));
    expect(dialog.getByText('额外')).toBeTruthy();
    expect(dialog.getByText('已移除')).toBeTruthy();

    // Switch to 班级关系 tab
    fireEvent.mouseDown(dialog.getByRole('tab', { name: '班级关系' }), { button: 0, ctrlKey: false });
    expect(await dialog.findByText('渗透一班')).toBeTruthy();
    expect(dialog.getByText('任课老师')).toBeTruthy();

    // Save calls both updatePlatformAccount and updatePlatformAccountAccess
    fireEvent.click(dialog.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith(
      expect.any(String), 'token', 'staff-1',
      expect.objectContaining({ username: 'yym_renamed', displayName: '杨新名', expectedVersion: 3 }),
      expect.any(AbortSignal),
    ));
    await waitFor(() => expect(mocks.updateAccess).toHaveBeenCalledWith(
      expect.any(String), 'token', 'staff-1',
      expect.objectContaining({
        permissionOverrides: expect.arrayContaining([
          { permission: 'range.image.write', effect: 'grant' },
          { permission: 'range.image.read', effect: 'deny' },
        ]),
      }),
      expect.any(AbortSignal),
    ));
  });

  it('adds 删除 action in platform user overflow menu, disables it for self, and confirms deletion', async () => {
    const selfRow: PlatformAccount = {
      id: 'admin', loginUsername: 'admin', displayName: '管理员', status: 'active', accountLifecycle: 'staff',
      cloudWorkspaceId: null, assignments: [], classes: [], createdAt: '2026-11-17T00:00:00.000Z',
    };
    const otherRow: PlatformAccount = {
      id: 'staff-1', loginUsername: 'test', displayName: '测试老师', status: 'active', accountLifecycle: 'staff',
      cloudWorkspaceId: 'space-a', assignments: [], classes: [], createdAt: '2026-11-17T00:00:00.000Z',
    };
    mocks.accounts.mockResolvedValue({ items: [selfRow, otherRow], total: 2, page: 1, pageSize: 20 });
    render(<PlatformAccountsScreen />);

    // Self row has 删除 disabled
    const selfMore = await screen.findByRole('button', { name: /admin.*更多操作/ });
    fireEvent.keyDown(selfMore, { key: 'ArrowDown' });
    const selfDeleteItem = await screen.findByRole('menuitem', { name: '删除' });
    expect(selfDeleteItem.getAttribute('aria-disabled')).toBe('true');
    fireEvent.keyDown(selfDeleteItem, { key: 'Escape' });

    // Other row can delete
    const otherMore = screen.getByRole('button', { name: /test.*更多操作/ });
    fireEvent.keyDown(otherMore, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除' }));
    const confirmDialog = within(await screen.findByRole('dialog', { name: '删除用户' }));
    expect(confirmDialog.getByText('test')).toBeTruthy();
    fireEvent.click(confirmDialog.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(mocks.remove).toHaveBeenCalledWith(expect.any(String), 'token', 'staff-1', expect.any(AbortSignal)));
    await screen.findByText('已删除账号「test」。');
  });

  it('opens only one dialog when clicking learner 编辑 while detail is still loading and closes cleanly after save', async () => {
    let resolveDetail!: (value: PlatformAccountDetail) => void;
    mocks.detail.mockReturnValueOnce(new Promise(resolve => { resolveDetail = resolve; }));
    mocks.update.mockResolvedValueOnce({ ...learners[1], displayName: '张新名', modules: [], operations: [], lastAudit: [], availableClasses: [], accessBlockReasons: [], version: 2 });
    render(<PlatformAccountsScreen initialQuery="view=learners" />);
    const more = await screen.findByRole('button', { name: /攻防二班.*更多操作/ });
    fireEvent.keyDown(more, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '编辑' }));
    expect(await screen.findAllByRole('dialog')).toHaveLength(1);
    expect(screen.queryByRole('dialog', { name: '用户详情' })).toBeNull();
    resolveDetail({ ...learners[1], modules: [], operations: [], lastAudit: [], availableClasses: [], accessBlockReasons: [], version: 1 });
    const input = await screen.findByRole('textbox', { name: '修改姓名' });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    fireEvent.change(input, { target: { value: '张新名' } });
    fireEvent.click(screen.getByRole('button', { name: '确认' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('recovers cleanly from partial save without stale expectedVersion wedge and allows pure role/permission saves with empty legacy displayName', async () => {
    const rangeRole = {
      id: 'role-range-author', key: 'range_author', name: '靶场制作者', description: '靶场能力',
      preset: true, revision: 1, permissions: ['module.workbench.access', 'module.range.access', 'range.image.read'],
      availableScopes: ['workspace' as const], assignmentCount: 1,
    };
    const staffAccount: PlatformAccount = {
      id: 'staff-1', loginUsername: 'yym', displayName: '', status: 'active', accountLifecycle: 'staff',
      cloudWorkspaceId: 'space-a', cloudWorkspace: { id: 'space-a', displayName: '教学空间 A', provider: 'alibaba_cloud' },
      assignments: [{ id: 'a1', userId: 'staff-1', roleKey: 'range_author', scopeType: 'workspace', scopeId: 'space-a', status: 'active', role: rangeRole }],
      classes: [], createdAt: '2026-11-17T00:00:00.000Z', version: 3,
    };
    const staffDetail: PlatformAccountDetail = {
      ...staffAccount, modules: ['workbench', 'range'], operations: [], lastAudit: [], availableClasses: [], accessBlockReasons: [],
      permissionOverrides: [], effectivePermissions: rangeRole.permissions,
    };
    mocks.accounts.mockResolvedValue({ items: [staffAccount], total: 1, page: 1, pageSize: 20 });
    mocks.roles.mockResolvedValue([rangeRole]);
    mocks.detail.mockResolvedValue(staffDetail);

    // 1. Pure permission save succeeds even when legacy displayName is empty
    render(<PlatformAccountsScreen />);
    fireEvent.click(await screen.findByRole('button', { name: '编辑 yym' }));
    const dialog = within(await screen.findByRole('dialog', { name: '编辑用户 · yym' }));
    fireEvent.mouseDown(await dialog.findByRole('tab', { name: '角色权限' }), { button: 0, ctrlKey: false });
    const permTabs = await dialog.findByRole('group', { name: '权限分类' });
    fireEvent.click(within(permTabs).getByRole('button', { name: /靶场管理/ }));
    fireEvent.click(dialog.getByRole('checkbox', { name: '导入和编辑本人镜像' }));
    const saveBtn = dialog.getByRole('button', { name: '保存' });
    expect(saveBtn).toHaveProperty('disabled', false);

    // 2. Now also edit basic info, let basic save succeed and access save fail once, then retry
    fireEvent.mouseDown(dialog.getByRole('tab', { name: '基本信息' }), { button: 0, ctrlKey: false });
    fireEvent.change(await dialog.findByRole('textbox', { name: '姓名' }), { target: { value: '杨老师' } });
    mocks.update.mockResolvedValueOnce({ ...staffDetail, displayName: '杨老师', version: 4 });
    mocks.updateAccess.mockRejectedValueOnce(new Error('权限校验失败')).mockResolvedValueOnce({ userId: 'staff-1', roles: [], permissionOverrides: [], effectivePermissions: [] });

    fireEvent.click(dialog.getByRole('button', { name: '保存' }));
    await dialog.findByText('权限校验失败');
    expect(mocks.update).toHaveBeenCalledTimes(1);
    expect(mocks.updateAccess).toHaveBeenCalledTimes(1);

    // Retrying 保存 only calls updatePlatformAccountAccess (no duplicate updatePlatformAccount with stale version 3!)
    fireEvent.click(dialog.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(mocks.updateAccess).toHaveBeenCalledTimes(2));
    expect(mocks.update).toHaveBeenCalledTimes(1);

    // 3. Verify auditDifference renders roles and permissionOverrides cleanly
    expect(auditDifference({
      before: { roles: [{ roleKey: 'teacher', scopeType: 'workspace' }], permissionOverrides: [] },
      after: { roles: [{ roleKey: 'teacher', scopeType: 'workspace' }], permissionOverrides: [{ permission: 'range.image.read', effect: 'grant' }] },
    })).toEqual([
      { label: '修改前 · 角色', value: 'teacher' },
      { label: '修改前 · 细粒度权限覆盖', value: '无覆盖' },
      { label: '修改后 · 角色', value: 'teacher' },
      { label: '修改后 · 细粒度权限覆盖', value: '额外授予 1 项' },
    ]);
  });
});
