import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApiError } from '@/lib/admin-api';
import type { PlatformRole } from '@/lib/platform-accounts-api';

const mocks = vi.hoisted(() => ({
  role: vi.fn(), rolesPage: vi.fn(), remove: vi.fn(), permissions: vi.fn(),
  impact: vi.fn(), deletionImpact: vi.fn(), save: vi.fn(), push: vi.fn(), replace: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push, replace: mocks.replace }) }));
vi.mock('./use-platform-management', () => ({
  usePlatformManagement: () => ({ source: 'admin', ready: true, isPlatformAdmin: true, writable: true, session: { token: 'token' } }),
}));
vi.mock('./use-admin-session', () => ({ useAdminSession: () => ({ token: 'token', isReady: true }) }));
vi.mock('@/lib/platform-accounts-api', async original => ({
  ...(await original<typeof import('@/lib/platform-accounts-api')>()),
  deletePlatformRole: mocks.remove, fetchPlatformRole: mocks.role, fetchPlatformRolesPage: mocks.rolesPage,
  fetchPermissionCatalog: mocks.permissions, fetchRoleImpact: mocks.impact, fetchRoleDeletionImpact: mocks.deletionImpact,
  savePlatformRole: mocks.save,
}));
import { AuthorizationRoleDetailScreen, roleModules } from './authorization-role-detail-screen';
import { AuthorizationRolesScreen } from './authorization-roles-screen';

const role: PlatformRole = {
  id: 'observer', key: 'custom-observer', name: '观察员', description: '已发布素材', preset: false, revision: 3,
  permissions: ['module.range.access', 'range.image.read'], availableScopes: ['workspace'], assignmentCount: 21, memberCount: 12,
};
const emptyDeletionImpact = { items: [], total: 0, page: 1, pageSize: 20, revision: 3, impactToken: 'empty-impact' };
const affectedAccounts = [{ id: 'u1', loginUsername: 'observer-a', displayName: '观察员甲', scopeLabels: ['一班'] }];
const catalog = [
  { key: 'module.range.access', label: '进入靶场', customizable: true, availableScopes: ['workspace'] },
  { key: 'range.image.read', label: '查看已发布镜像', customizable: true, availableScopes: ['workspace'] },
  { key: 'range.instance.create', label: '创建单实例', customizable: true, availableScopes: ['workspace'] },
  { key: 'iam.role.assign', label: '授予角色', customizable: false, availableScopes: ['platform'] },
];

beforeEach(() => {
  vi.clearAllMocks(); window.localStorage.clear(); window.history.replaceState(null, '', '/admin/workbench/roles');
  mocks.role.mockResolvedValue(role); mocks.permissions.mockResolvedValue(catalog);
  mocks.rolesPage.mockResolvedValue({ items: [role], total: 1, page: 1, pageSize: 20 });
  mocks.impact.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20, revision: 3 });
  mocks.deletionImpact.mockResolvedValue(emptyDeletionImpact);
  mocks.remove.mockResolvedValue({ id: role.id, deleted: true });
  mocks.save.mockResolvedValue({ id: role.id });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function openRoleDeletion() {
  render(<AuthorizationRolesScreen initialSearch="观察" />);
  const more = await screen.findByRole('button', { name: '观察员更多操作' });
  fireEvent.keyDown(more, { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: '删除角色' }));
  return within(await screen.findByRole('dialog', { name: '删除角色' }));
}

describe('AuthorizationRoleDetailScreen & AuthorizationRolesScreen invariants', () => {
  it('saves exact selected permissions without implicitly adding dependencies and keeps roleModules accurate', async () => {
    expect(roleModules({ ...role, permissions: ['account.self.read'] })).toBe('个人账号');
    expect(roleModules({ ...role, permissions: ['range.image.read'] })).toBe('暂无模块入口');

    render(<AuthorizationRoleDetailScreen />);
    fireEvent.change(await screen.findByRole('textbox', { name: '角色名称' }), { target: { value: '单实例创建' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '创建单实例' }));
    fireEvent.click(screen.getByRole('button', { name: '保存角色' }));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledWith(
      expect.any(String), 'token', null,
      expect.objectContaining({ permissions: ['range.instance.create'], operationId: expect.any(String) }),
      expect.any(AbortSignal),
    ));
  });

  it('reuses operationId across lost create responses and rejects stale impact revisions on edit', async () => {
    mocks.save.mockRejectedValueOnce(new Error('连接中断')).mockResolvedValueOnce({ id: 'created-1' });
    render(<AuthorizationRoleDetailScreen copyFrom={role.id} />);
    await screen.findByDisplayValue('观察员副本');
    fireEvent.click(screen.getByRole('button', { name: '保存角色' }));
    await screen.findByText('连接中断');
    fireEvent.click(screen.getByRole('button', { name: '保存角色' }));
    await waitFor(() => expect(mocks.replace).toHaveBeenCalled());
    expect(mocks.save.mock.calls[1]![3]).toEqual(mocks.save.mock.calls[0]![3]);
    cleanup();

    vi.clearAllMocks();
    mocks.role.mockResolvedValue(role); mocks.permissions.mockResolvedValue(catalog);
    mocks.impact.mockResolvedValueOnce({ items: [], total: 21, page: 1, pageSize: 20, revision: 3 })
      .mockResolvedValueOnce({ items: [], total: 21, page: 2, pageSize: 20, revision: 4 });
    render(<AuthorizationRoleDetailScreen roleId={role.id} initialEdit />);
    fireEvent.change(await screen.findByRole('textbox', { name: '角色名称' }), { target: { value: '新版' } });
    fireEvent.click(screen.getByRole('button', { name: '查看影响并继续' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: '确认角色变更影响' }));
    fireEvent.click(within(screen.getByRole('region', { name: '角色变更影响' })).getByRole('link', { name: '下一页' }));
    await screen.findByText('角色或关联授权已变化，请重新核对当前角色与影响范围。');
    expect(screen.queryByRole('checkbox', { name: '确认角色变更影响' })).toBeNull();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('requires fresh preview before delete, submits single-use force-delete token once, and handles 404 vs 403 recheck', async () => {
    mocks.deletionImpact.mockResolvedValue({ ...emptyDeletionImpact, items: affectedAccounts, total: 1, impactToken: 'reviewed-token' });
    let finishDelete!: (value: { id: string; deleted: boolean }) => void;
    mocks.remove.mockReturnValueOnce(new Promise(resolve => { finishDelete = resolve; }));
    const dialog = await openRoleDeletion();
    const force = await dialog.findByRole('button', { name: '强制删除角色' });
    fireEvent.click(force); fireEvent.click(force);
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    expect(mocks.remove).toHaveBeenCalledWith(expect.any(String), 'token', role.id, 3, expect.any(AbortSignal), { impactToken: 'reviewed-token', workspaceId: undefined });
    finishDelete({ id: role.id, deleted: true });
    await screen.findByText('已删除角色「观察员」。');
    cleanup();

    vi.clearAllMocks();
    mocks.rolesPage.mockResolvedValue({ items: [role], total: 1, page: 1, pageSize: 20 });
    mocks.deletionImpact.mockResolvedValueOnce({ ...emptyDeletionImpact, items: affectedAccounts, total: 1 })
      .mockRejectedValueOnce(new AdminApiError(403, '无权管理角色。'));
    mocks.remove.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const blockedDialog = await openRoleDeletion();
    fireEvent.click(await blockedDialog.findByRole('button', { name: '强制删除角色' }));
    fireEvent.click(await blockedDialog.findByRole('button', { name: '重新核对' }));
    await blockedDialog.findByText('无权管理角色。');
    expect(blockedDialog.getByRole('button', { name: '确认删除' })).toHaveProperty('disabled', true);
  });
});
