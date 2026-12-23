import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApiError } from '@/lib/admin-api';
import type { PlatformRole } from '@/lib/platform-accounts-api';

const mocks = vi.hoisted(() => ({ role: vi.fn(), rolesPage: vi.fn(), remove: vi.fn(), permissions: vi.fn(), impact: vi.fn(), deletionImpact: vi.fn(), save: vi.fn(), push: vi.fn(), replace: vi.fn(), writable: true }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push, replace: mocks.replace }) }));
vi.mock('./use-platform-management', () => ({ usePlatformManagement: () => ({ source: 'admin', ready: true, isPlatformAdmin: true, writable: mocks.writable, session: { token: 'token' } }) }));
vi.mock('./use-admin-session', () => ({ useAdminSession: () => ({ token: 'token', isReady: true }) }));
vi.mock('@/lib/platform-accounts-api', async original => ({ ...await original<typeof import('@/lib/platform-accounts-api')>(), deletePlatformRole: mocks.remove, fetchPlatformRole: mocks.role, fetchPlatformRolesPage: mocks.rolesPage, fetchPermissionCatalog: mocks.permissions, fetchRoleImpact: mocks.impact, fetchRoleDeletionImpact: mocks.deletionImpact, savePlatformRole: mocks.save }));
import { AuthorizationRoleDetailScreen, roleModules } from './authorization-role-detail-screen';
import { AuthorizationRolesScreen } from './authorization-roles-screen';

const role: PlatformRole = { id: 'observer', key: 'custom-observer', name: '观察员', description: '已发布素材', preset: false, revision: 3, permissions: ['module.range.access', 'range.image.read'], availableScopes: ['workspace'], assignmentCount: 21, memberCount: 12 };
const emptyDeletionImpact = { items: [], total: 0, page: 1, pageSize: 20, revision: 3, impactToken: 'empty-impact' };
const affectedAccounts = [
  { id: 'u1', loginUsername: 'observer-a', displayName: '观察员甲', scopeLabels: ['一班', '二班'] },
  { id: 'u2', loginUsername: '观察员乙', displayName: '观察员乙', scopeLabels: ['工作空间 · 教学习题空间'] },
];
const catalog = [
  { key: 'module.range.access', label: '进入靶场', customizable: true, availableScopes: ['workspace'] },
  { key: 'range.image.read', label: '查看已发布镜像', customizable: true, availableScopes: ['workspace'] },
  { key: 'range.credentials.read', label: '读取实例凭据和远程控制台', customizable: true, availableScopes: ['workspace'] },
  { key: 'iam.role.assign', label: '授予角色', customizable: false, availableScopes: ['platform'] },
];
const rangeCatalog = [
  ['module.range.access', '进入靶场'],
  ['range.image.read', '查看已发布镜像'],
  ['range.image.private.read', '查看本人私有镜像'],
  ['range.image.write', '导入和编辑本人镜像'],
  ['range.image.publish', '发布和撤回镜像'],
  ['range.image.delete', '删除镜像（仍需所有权及来源校验）'],
  ['range.template.read', '查看已发布拓扑'],
  ['range.template.private.read', '查看本人私有拓扑'],
  ['range.template.write', '创建、复制和编辑本人拓扑'],
  ['range.template.publish', '发布和撤回拓扑'],
  ['range.template.delete', '删除拓扑'],
  ['range.instance.read', '查看本人单实例'],
  ['range.instance.create', '创建单实例'],
  ['range.instance.control', '启停、重启和改期单实例'],
  ['range.instance.destroy', '销毁单实例'],
  ['range.orchestration.read', '查看本人编排实例'],
  ['range.orchestration.create', '创建编排实例'],
  ['range.orchestration.write', '修改编排实例拓扑'],
  ['range.orchestration.control', '操作编排实例节点和有效期'],
  ['range.orchestration.destroy', '销毁编排实例'],
  ['range.credentials.read', '读取实例凭据和远程控制台'],
  ['range.job.read', '查看本人资源任务'],
].map(([key, label]) => ({ key, label, customizable: true, availableScopes: ['workspace'] }));
beforeEach(() => {
  vi.clearAllMocks(); window.localStorage.clear(); window.history.replaceState(null, '', '/admin/workbench/roles'); mocks.writable = true;
  mocks.role.mockResolvedValue(role); mocks.permissions.mockResolvedValue(catalog);
  mocks.rolesPage.mockResolvedValue({ items: [role], total: 51, page: 2, pageSize: 20 });
  mocks.impact.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20, revision: 3 });
  mocks.deletionImpact.mockResolvedValue(emptyDeletionImpact);
  mocks.remove.mockResolvedValue({ id: role.id, deleted: true });
  mocks.save.mockResolvedValue({ id: role.id });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
async function editRole() {
  render(<AuthorizationRoleDetailScreen roleId={role.id} initialEdit />);
  await screen.findByRole('textbox', { name: '角色名称' });
  fireEvent.change(screen.getByRole('textbox', { name: '角色名称' }), { target: { value: '新版观察员' } });
  fireEvent.click(screen.getByRole('button', { name: '查看影响并继续' }));
}
async function openRoleDeletion() {
  render(<AuthorizationRolesScreen initialSearch="观察" />);
  const more = await screen.findByRole('button', { name: '观察员更多操作' });
  fireEvent.keyDown(more, { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: '删除角色' }));
  return { dialog: within(await screen.findByRole('dialog', { name: '删除角色' })), more };
}
describe('role pages and revision protection', () => {
  it('keeps all range permissions in resource groups with nearby page dependencies', async () => {
    mocks.permissions.mockResolvedValue(rangeCatalog);
    render(<AuthorizationRoleDetailScreen roleId={role.id} initialEdit />);
    const images = await screen.findByRole('group', { name: '镜像' });
    expect(within(images).getAllByRole('checkbox')).toHaveLength(5);
    expect(within(screen.getByRole('group', { name: '拓扑' })).getAllByRole('checkbox')).toHaveLength(5);
    expect(within(screen.getByRole('group', { name: '单实例' })).getAllByRole('checkbox')).toHaveLength(4);
    expect(within(screen.getByRole('group', { name: '编排实例' })).getAllByRole('checkbox')).toHaveLength(5);
    expect(within(screen.getByRole('group', { name: '运行作业与连接信息' })).getAllByRole('checkbox')).toHaveLength(2);
    expect(within(screen.getByRole('group', { name: '模块入口' })).getAllByRole('checkbox')).toHaveLength(1);
    const panel = screen.getByRole('group', { name: '靶场管理' });
    expect(within(panel).getAllByRole('checkbox')).toHaveLength(rangeCatalog.length);
    for (const item of rangeCatalog) expect(screen.getAllByRole('checkbox', { name: item.label })).toHaveLength(1);
  });
  it('saves exactly the selected permission without enforcing or adding page dependencies', async () => {
    mocks.permissions.mockResolvedValue(rangeCatalog);
    render(<AuthorizationRoleDetailScreen />);
    fireEvent.change(await screen.findByRole('textbox', { name: '角色名称' }), { target: { value: '单实例创建能力' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '创建单实例' }));
    for (const label of ['进入靶场', '查看本人单实例', '查看本人资源任务']) {
      const checkbox = screen.getByRole('checkbox', { name: label });
      expect(checkbox).toHaveProperty('ariaChecked', 'false');
      expect(checkbox).toHaveProperty('disabled', false);
    }
    expect(screen.getByText('有未保存的修改。')).toBeTruthy();
    const save = screen.getByRole('button', { name: '保存角色' });
    expect(save).toHaveProperty('disabled', false);
    fireEvent.click(save);
    await waitFor(() => expect(mocks.save).toHaveBeenCalledWith(expect.any(String), 'token', null,
      expect.objectContaining({ permissions: ['range.instance.create'] }), expect.any(AbortSignal)));
  });
  it('uses the same groups for reading and keeps only saved permissions visible and disabled', async () => {
    mocks.permissions.mockResolvedValue(rangeCatalog);
    mocks.role.mockResolvedValue({ ...role, preset: true, permissions: [...role.permissions, 'range.credentials.read'] });
    render(<AuthorizationRoleDetailScreen roleId={role.id} />);
    const image = await screen.findByRole('checkbox', { name: '查看已发布镜像' });
    expect(image.closest('[role="group"]')?.getAttribute('aria-label')).toBe('镜像');
    expect(screen.getByRole('group', { name: '运行作业与连接信息' })).toBeTruthy();
    expect(screen.queryByRole('group', { name: '单实例' })).toBeNull();
    expect(screen.getAllByRole('checkbox')).toHaveLength(3);
    for (const checkbox of screen.getAllByRole('checkbox')) {
      expect(checkbox).toHaveProperty('ariaChecked', 'true');
      expect(checkbox).toHaveProperty('disabled', true);
    }
    expect(screen.getByRole('button', { name: '复制角色' })).toBeTruthy();
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it('labels personal account access without inventing a workbench entry', () => {
    expect(roleModules({ ...role, permissions: ['account.self.read'] })).toBe('个人账号');
    expect(roleModules({ ...role, permissions: ['range.image.read'] })).toBe('暂无模块入口');
    expect(roleModules({ ...role, permissions: ['module.assessment.access'] })).toBe('暂无模块入口');
    expect(roleModules({ ...role, permissions: ['module.assessment.access', 'learning.task.participate'] })).toBe('学习中心');
    expect(roleModules({ ...role, permissions: ['module.workbench.access', 'module.range.access', 'module.teaching.access'] })).toBe('工作台、靶场管理、教学管理');
  });
  it('groups saved learner-password reading under teaching and leaves an existing custom role unselected', async () => {
    const readKey = 'teaching.learner.password.read';
    mocks.permissions.mockResolvedValue([...catalog, { key: readKey, label: '查看普通学员保存密码', customizable: true, availableScopes: ['workspace', 'class'] }]);
    render(<AuthorizationRoleDetailScreen roleId={role.id} initialEdit />);
    const categoryTabs = await screen.findByRole('group', { name: '权限分类' });
    fireEvent.click(within(categoryTabs).getByRole('button', { name: /教学管理/ }));
    const control = await screen.findByRole('checkbox', { name: '查看普通学员保存密码' });
    expect(control).toHaveProperty('ariaChecked', 'false');
    expect(within(control.closest('fieldset')!).getByText('教学管理')).toBeTruthy();
    fireEvent.click(control);
    expect(control).toHaveProperty('ariaChecked', 'true');
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it('opens role creation in a modal with segmented permission category tabs and category select-all', async () => {
    mocks.permissions.mockResolvedValue([
      { key: 'module.workbench.access', label: '进入工作台', customizable: true, availableScopes: ['platform'] },
      { key: 'module.range.access', label: '进入靶场', customizable: true, availableScopes: ['workspace'] },
      { key: 'range.image.read', label: '查看已发布镜像', customizable: true, availableScopes: ['workspace'] },
      { key: 'teaching.class.read', label: '查看已绑定班级', customizable: true, availableScopes: ['workspace', 'class'] },
    ]);
    render(<AuthorizationRolesScreen />);
    const createBtn = await screen.findByRole('button', { name: '创建角色' });
    fireEvent.click(createBtn);
    const dialog = within(await screen.findByRole('dialog', { name: '创建角色' }));
    expect(mocks.push).not.toHaveBeenCalled();
    const tabs = dialog.getByRole('group', { name: '权限分类' });
    expect(within(tabs).getByRole('button', { name: /工作台.*0\/1/ }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(within(tabs).getByRole('button', { name: /靶场管理.*0\/2/ }));
    expect(within(tabs).getByRole('button', { name: /靶场管理.*0\/2/ }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(dialog.getByRole('checkbox', { name: '全选靶场管理' }));
    expect(within(tabs).getByRole('button', { name: /靶场管理.*2\/2/ })).toBeTruthy();
    fireEvent.change(dialog.getByRole('textbox', { name: '角色名称' }), { target: { value: '镜像观察员' } });
    fireEvent.change(dialog.getByRole('textbox', { name: '角色描述' }), { target: { value: '只读镜像权限' } });
    fireEvent.click(dialog.getByRole('button', { name: '创建角色' }));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledWith(
      expect.any(String), 'token', null,
      expect.objectContaining({ name: '镜像观察员', description: '只读镜像权限', permissions: ['module.range.access', 'range.image.read'] }),
      expect.any(AbortSignal),
    ));
  });
  it('opens edit in a dialog above the filtered role list', async () => {
    render(<AuthorizationRolesScreen initialSearch="观察" />);
    const more = await screen.findByRole('button', { name: '观察员更多操作' });
    fireEvent.keyDown(more, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '编辑角色' }));
    const dialog = await screen.findByRole('dialog', { name: '编辑角色' });
    expect(within(dialog).getByRole('textbox', { name: '角色名称' })).toHaveProperty('value', '观察员');
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(screen.getByRole('searchbox', { name: '搜索角色' })).toHaveProperty('value', '观察');
    expect(mocks.push).not.toHaveBeenCalled();
  });
  it('allows ordinary deletion only after a fresh empty preview and confirms the server result', async () => {
    let finishRead!: (value: typeof emptyDeletionImpact) => void;
    mocks.deletionImpact.mockReturnValueOnce(new Promise(resolve => { finishRead = resolve; }));
    const { dialog } = await openRoleDeletion();
    const confirm = dialog.getByRole('button', { name: '确认删除' });
    expect(confirm).toHaveProperty('disabled', true);
    fireEvent.click(confirm);
    expect(mocks.remove).not.toHaveBeenCalled();
    finishRead(emptyDeletionImpact);
    await dialog.findByText('确认删除角色「观察员」？（暂无关联账号）');
    fireEvent.click(confirm);
    expect(mocks.remove).toHaveBeenCalledWith(expect.any(String), 'token', role.id, 3, expect.any(AbortSignal), { impactToken: undefined, workspaceId: undefined });
    await screen.findByText('已删除角色「观察员」。');
    expect(screen.queryByRole('dialog', { name: '删除角色' })).toBeNull();
  });
  it('shows the account identities and uses the reviewed token exactly once', async () => {
    mocks.deletionImpact.mockResolvedValue({ ...emptyDeletionImpact, items: affectedAccounts, total: 2, impactToken: 'reviewed-impact' });
    let finishDelete!: (value: { id: string; deleted: boolean }) => void;
    mocks.remove.mockReturnValueOnce(new Promise(resolve => { finishDelete = resolve; }));
    const { dialog } = await openRoleDeletion();
    expect(await dialog.findByText('受影响的账号（2 个）')).toBeTruthy();
    expect(dialog.getByRole('cell', { name: /observer-a.*观察员甲/ })).toBeTruthy();
    expect(dialog.getByRole('columnheader', { name: '授权范围' })).toBeTruthy();
    expect(dialog.getByRole('cell', { name: '一班、二班' })).toBeTruthy();
    expect(dialog.getByRole('cell', { name: '账号所属范围' })).toBeTruthy();
    expect(dialog.queryByText(/教学习题空间/)).toBeNull();
    expect(dialog.getAllByText('观察员乙')).toHaveLength(1);
    expect(dialog.getByText(/删除角色「观察员」将撤销以下 2 个账号的该角色授权，账号不受影响。/)).toBeTruthy();
    const force = dialog.getByRole('button', { name: '强制删除角色' });
    fireEvent.click(force);
    fireEvent.click(force);
    expect(dialog.getByRole('button', { name: '正在删除…' })).toHaveProperty('disabled', true);
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    expect(mocks.remove).toHaveBeenCalledWith(expect.any(String), 'token', role.id, 3, expect.any(AbortSignal), { impactToken: 'reviewed-impact', workspaceId: undefined });
    finishDelete({ id: role.id, deleted: true });
    await screen.findByText('已删除角色「观察员」。');
  });
  it('keeps deletion unavailable on failed reads and discards a changed page until rechecked', async () => {
    const pageOne = { ...emptyDeletionImpact, items: [{ ...affectedAccounts[0], scopeLabels: undefined }], total: 21, impactToken: 'first-impact' };
    const pageTwo = { ...pageOne, items: [{ ...affectedAccounts[1], scopeLabels: undefined }], page: 2 };
    mocks.deletionImpact.mockRejectedValueOnce(new Error('影响读取失败'))
      .mockResolvedValueOnce(pageOne).mockResolvedValueOnce(pageTwo)
      .mockResolvedValueOnce({ ...pageOne, impactToken: 'new-impact' });
    const { dialog, more } = await openRoleDeletion();
    await dialog.findByText('影响读取失败');
    expect(dialog.getByRole('button', { name: '确认删除' })).toHaveProperty('disabled', true);
    fireEvent.click(dialog.getByRole('button', { name: '重新核对' }));
    await dialog.findByText('受影响的账号（21 个）');
    expect(dialog.getAllByRole('columnheader')).toHaveLength(1);
    fireEvent.click(dialog.getByRole('link', { name: '下一页' }));
    await dialog.findByText('观察员乙');
    expect(dialog.queryByText('observer-a')).toBeNull();
    expect(mocks.deletionImpact).toHaveBeenLastCalledWith(expect.any(String), 'token', role.id, 2, expect.any(AbortSignal), undefined);
    fireEvent.click(dialog.getByRole('link', { name: '上一页' }));
    await dialog.findByText('角色或关联授权已变化，请重新核对受影响的账号。');
    expect(dialog.queryByText('observer-a')).toBeNull();
    expect(dialog.getByRole('button', { name: '确认删除' })).toHaveProperty('disabled', true);
    fireEvent.click(dialog.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(document.activeElement).toBe(more));
    expect(screen.getByRole('searchbox', { name: '搜索角色' })).toHaveProperty('value', '观察');
    expect(mocks.remove).not.toHaveBeenCalled();
  });
  it('clears a rejected confirmation and hides account data on the blocked recheck', async () => {
    const impact = { ...emptyDeletionImpact, items: affectedAccounts, total: 2 };
    mocks.deletionImpact.mockResolvedValueOnce(impact).mockResolvedValueOnce({ ...impact, blockedReason: '当前范围无法处理此角色。' });
    mocks.remove.mockRejectedValueOnce(new Error('角色授权已变化，请重新核对。'));
    const { dialog } = await openRoleDeletion();
    fireEvent.click(await dialog.findByRole('button', { name: '强制删除角色' }));
    await dialog.findByText('角色授权已变化，请重新核对。');
    expect(dialog.queryByText('observer-a')).toBeNull();
    expect(dialog.getByRole('button', { name: '确认删除' })).toHaveProperty('disabled', true);
    fireEvent.click(dialog.getByRole('button', { name: '重新核对' }));
    await dialog.findByText('当前范围无法处理此角色。');
    expect(dialog.queryByRole('table', { name: '受影响账号名单' })).toBeNull();
    expect(dialog.queryByText('受影响的账号（2 个）')).toBeNull();
    expect(mocks.remove).toHaveBeenCalledTimes(1);
  });
  it('returns to the refreshed list when the role is absent after an unconfirmed force deletion', async () => {
    mocks.rolesPage.mockResolvedValue({ items: [role], total: 1, page: 1, pageSize: 20 });
    mocks.deletionImpact.mockResolvedValueOnce({ ...emptyDeletionImpact, items: affectedAccounts, total: 2 })
      .mockRejectedValueOnce(new AdminApiError(404, '角色不存在。'));
    mocks.remove.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const { dialog } = await openRoleDeletion();
    fireEvent.click(await dialog.findByRole('button', { name: '强制删除角色' }));
    await dialog.findByText('角色删除结果未确认，请重新核对删除影响。');
    mocks.rolesPage.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20 });
    fireEvent.click(dialog.getByRole('button', { name: '重新核对' }));
    const notice = await screen.findByText('角色已不在当前目录。');
    expect(notice.closest('[data-tone]')).toHaveProperty('dataset.tone', 'info');
    await screen.findByText('没有匹配的角色');
    expect(screen.queryByRole('dialog', { name: '删除角色' })).toBeNull();
    expect(screen.queryByText('已删除角色「观察员」。')).toBeNull();
    expect(screen.getByRole('searchbox', { name: '搜索角色' })).toHaveProperty('value', '观察');
    expect(mocks.rolesPage).toHaveBeenCalledTimes(2);
    expect(mocks.remove).toHaveBeenCalledTimes(1);
  });
  it('keeps permission denial distinct from an absent role', async () => {
    mocks.deletionImpact.mockResolvedValueOnce({ ...emptyDeletionImpact, items: affectedAccounts, total: 2 })
      .mockRejectedValueOnce(new AdminApiError(403, '当前账号无权管理角色。'));
    mocks.remove.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const { dialog } = await openRoleDeletion();
    fireEvent.click(await dialog.findByRole('button', { name: '强制删除角色' }));
    fireEvent.click(await dialog.findByRole('button', { name: '重新核对' }));
    await dialog.findByText('当前账号无权管理角色。');
    expect(dialog.getByRole('button', { name: '确认删除' })).toHaveProperty('disabled', true);
    expect(dialog.queryByRole('table', { name: '受影响账号名单' })).toBeNull();
    expect(screen.queryByText('角色已不在当前目录。')).toBeNull();
    expect(mocks.remove).toHaveBeenCalledTimes(1);
  });
  it('copies a preset in place without an empty maintenance menu', async () => {
    mocks.rolesPage.mockResolvedValue({ items: [{ ...role, preset: true }], total: 1, page: 1, pageSize: 20 });
    render(<AuthorizationRolesScreen />);
    const copy = await screen.findByRole('button', { name: '复制' });
    expect(screen.queryByRole('button', { name: '观察员更多操作' })).toBeNull();
    const url = window.location.href;
    fireEvent.click(copy);
    const dialog = within(await screen.findByRole('dialog', { name: '复制角色' }));
    expect(dialog.getByRole('textbox', { name: '角色名称' })).toHaveProperty('value', '观察员副本');
    fireEvent.click(dialog.getByRole('button', { name: '取消' }));
    expect(window.location.href).toBe(url);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.deletionImpact).not.toHaveBeenCalled();
  });
  it('requests a server page, shows distinct users and retains filters in links and URL', async () => {
    render(<AuthorizationRolesScreen initialPage={2} initialSearch="观察" initialType="custom" />);
    const name = await screen.findByRole('link', { name: '观察员' });
    expect(mocks.rolesPage).toHaveBeenCalledWith(expect.any(String), 'token', { search: '观察', type: 'custom', page: 2, pageSize: 20 }, expect.any(AbortSignal));
    expect(screen.getByText('12')).toBeTruthy();
    expect(screen.queryByText('21')).toBeNull();
    const url = new URL(name.getAttribute('href')!, 'http://localhost');
    expect(new URL(url.searchParams.get('returnTo')!, 'http://localhost').searchParams.get('page')).toBe('2');
    expect(new URLSearchParams(window.location.search).get('search')).toBe('观察');
    expect(screen.queryByRole('button', { name: '详情' })).toBeNull();
  });
  it('keeps the preset detail read-only while editing a copy in a dialog', async () => {
    mocks.role.mockResolvedValue({ ...role, preset: true });
    render(<AuthorizationRoleDetailScreen roleId={role.id} initialEdit />);
    await screen.findByText('预置角色 · 只读');
    expect(screen.queryByRole('textbox', { name: '角色名称' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '复制角色' }));
    expect(await screen.findByRole('dialog', { name: '复制角色' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '编辑角色' })).toBeNull();
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it('copies only customizable capabilities and writes a new role after server confirmation', async () => {
    mocks.role.mockResolvedValue({ ...role, preset: true, permissions: [...role.permissions, 'iam.role.assign'] });
    mocks.save.mockResolvedValue({ id: 'created-observer' });
    render(<AuthorizationRoleDetailScreen copyFrom={role.id} />);
    await screen.findByDisplayValue('观察员副本');
    expect(screen.queryByRole('checkbox', { name: '授予角色' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: '读取实例凭据和远程控制台' })).toHaveProperty('ariaChecked', 'false');
    fireEvent.click(screen.getByRole('button', { name: '保存角色' }));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledWith(expect.any(String), 'token', null, expect.objectContaining({ name: '观察员副本', permissions: role.permissions }), expect.any(AbortSignal)));
    expect(mocks.impact).not.toHaveBeenCalled();
    expect(mocks.replace.mock.calls[0][0]).toContain('/roles/created-observer?');
  });
  it.each(['create', 'copy'] as const)('reuses the %s operation after a lost response and opens the confirmed role', async mode => {
    mocks.save.mockRejectedValueOnce(new Error('连接中断，保存结果未确认。')).mockResolvedValueOnce({ id: 'original-created-role' });
    render(<AuthorizationRoleDetailScreen copyFrom={mode === 'copy' ? role.id : undefined} />);
    const name = await screen.findByRole('textbox', { name: '角色名称' });
    if (mode === 'create') {
      fireEvent.change(name, { target: { value: '只读观察员' } });
      fireEvent.click(screen.getByRole('checkbox', { name: '查看已发布镜像' }));
    }
    fireEvent.click(screen.getByRole('button', { name: '保存角色' }));
    await screen.findByText('连接中断，保存结果未确认。');
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.replace).not.toHaveBeenCalled();
    const firstInput = mocks.save.mock.calls[0][3];
    expect(firstInput.operationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    fireEvent.click(screen.getByRole('button', { name: '保存角色' }));
    await waitFor(() => expect(mocks.replace).toHaveBeenCalled());
    expect(mocks.save).toHaveBeenCalledTimes(2);
    expect(mocks.save.mock.calls[1][2]).toBeNull();
    expect(mocks.save.mock.calls[1][3]).toEqual(firstInput);
    expect(mocks.replace.mock.calls[0][0]).toContain('/roles/original-created-role?');
  });
  it('preserves the original create operation when the draft changes after failure', async () => {
    mocks.save.mockRejectedValueOnce(new Error('保存结果未确认。')).mockRejectedValueOnce(new Error('角色创建操作已存在不同请求或缺少可核验记录，请核对原操作。'));
    render(<AuthorizationRoleDetailScreen copyFrom={role.id} />);
    const name = await screen.findByRole('textbox', { name: '角色名称' });
    fireEvent.click(screen.getByRole('button', { name: '保存角色' }));
    await screen.findByText('保存结果未确认。');
    const firstOperationId = mocks.save.mock.calls[0][3].operationId;
    fireEvent.change(name, { target: { value: '修改后的副本' } });
    fireEvent.click(screen.getByRole('button', { name: '保存角色' }));
    await screen.findByText('角色创建操作已存在不同请求或缺少可核验记录，请核对原操作。');
    expect(mocks.save.mock.calls[1][3].operationId).toBe(firstOperationId);
    expect(screen.getByDisplayValue('修改后的副本')).toBeTruthy();
    expect(mocks.replace).not.toHaveBeenCalled();
  });
  it('rejects an impact revision that differs from the loaded role', async () => {
    mocks.impact.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20, revision: 4 });
    await editRole();
    await screen.findByText('角色或关联授权已变化，请重新核对当前角色与影响范围。');
    expect(screen.queryByRole('checkbox', { name: '确认角色变更影响' })).toBeNull();
    expect(screen.getByRole('button', { name: '查看影响并继续' })).toHaveProperty('disabled', true);
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it.each(['new-revision', 'request-failure'])('clears the confirmation when an impact page has %s', async reason => {
    mocks.impact.mockResolvedValueOnce({ items: [], total: 21, page: 1, pageSize: 20, revision: 3 });
    if (reason === 'new-revision') mocks.impact.mockResolvedValueOnce({ items: [], total: 21, page: 2, pageSize: 20, revision: 4 });
    else mocks.impact.mockRejectedValueOnce(new Error('影响预览连接中断'));
    await editRole();
    fireEvent.click(await screen.findByRole('checkbox', { name: '确认角色变更影响' }));
    fireEvent.click(within(screen.getByRole('region', { name: '角色变更影响' })).getByRole('link', { name: '下一页' }));
    await screen.findByText(reason === 'new-revision' ? '角色或关联授权已变化，请重新核对当前角色与影响范围。' : '影响预览连接中断');
    expect(screen.queryByRole('checkbox', { name: '确认角色变更影响' })).toBeNull();
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it('saves a confirmed change with the source revision and reloads the effective result', async () => {
    await editRole();
    fireEvent.click(await screen.findByRole('checkbox', { name: '确认角色变更影响' }));
    fireEvent.click(screen.getByRole('button', { name: '保存角色' }));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledWith(expect.any(String), 'token', role.id, expect.objectContaining({ name: '新版观察员', expectedVersion: 3 }), expect.any(AbortSignal)));
    expect(mocks.save.mock.calls[0][3]).not.toHaveProperty('operationId');
    await waitFor(() => expect(mocks.role).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('range.image.read')).toBeNull();
  });
  it('retains the draft after a failed save and requires a fresh impact review', async () => {
    mocks.save.mockRejectedValueOnce(new Error('角色已被其他管理员修改'));
    await editRole();
    fireEvent.click(await screen.findByRole('checkbox', { name: '确认角色变更影响' }));
    fireEvent.click(screen.getByRole('button', { name: '保存角色' }));
    await screen.findByText('角色已被其他管理员修改');
    expect(screen.getByDisplayValue('新版观察员')).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: '确认角色变更影响' })).toBeNull();
    mocks.role.mockResolvedValue({ ...role, revision: 4 });
    mocks.impact.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20, revision: 4 });
    fireEvent.click(screen.getByRole('button', { name: '重新核对当前角色' }));
    await screen.findByRole('region', { name: '当前角色核对' });
    expect(screen.getByDisplayValue('新版观察员')).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: '确认角色变更影响' })).toHaveProperty('ariaChecked', 'false');
    fireEvent.click(screen.getByRole('checkbox', { name: '确认角色变更影响' }));
    fireEvent.click(screen.getByRole('button', { name: '保存角色' }));
    await waitFor(() => expect(mocks.save).toHaveBeenLastCalledWith(expect.any(String), 'token', role.id, expect.objectContaining({ expectedVersion: 4 }), expect.any(AbortSignal)));
  });
  it('asks before discarding a draft and returns to the permitted role list', async () => {
    render(<AuthorizationRoleDetailScreen roleId={role.id} initialEdit returnTo="/admin/workbench/roles?search=观察&page=2&type=custom" />);
    fireEvent.change(await screen.findByRole('textbox', { name: '角色名称' }), { target: { value: '未保存名称' } });
    fireEvent.click(screen.getByRole('button', { name: '返回角色列表' }));
    await screen.findByRole('dialog', { name: '放弃未保存的角色修改？' });
    expect(mocks.push).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
    expect(screen.getByDisplayValue('未保存名称')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '返回角色列表' }));
    fireEvent.click(screen.getByRole('button', { name: '放弃修改并离开' }));
    expect(mocks.push.mock.calls[0][0]).toContain('page=2');
  });
});
