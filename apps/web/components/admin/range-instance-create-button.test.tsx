import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ templates: vi.fn(), launch: vi.fn(), push: vi.fn(), replace: vi.fn(), profile: { id: 'user-1', username: 'user', role: 'user' } as AdminProfile, workspace: null as null | { workspace: { id: string; provider: 'alibaba_cloud' | 'tencent_cloud'; isReadOnly: boolean; capabilities: { provisioning: boolean } } } }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: state.push, replace: state.replace }) }));
vi.mock('./use-admin-session', () => ({ useAdminSession: () => ({ token: 'fixture-token', profile: state.profile, logout: vi.fn() }) }));
vi.mock('./cloud-workspace-provider', () => ({ useCloudWorkspace: () => state.workspace }));
vi.mock('./admin-page-cache', () => ({ useAdminRouteIsActive: () => true }));
vi.mock('@/lib/admin-api', async () => ({ ...(await vi.importActual('@/lib/admin-api')), fetchRangeTemplates: state.templates, launchRangeInstance: state.launch }));
import type { AdminProfile } from '@/lib/admin-types';
import { AdminScreenCacheProvider } from '@/lib/admin-screen-cache';
import { RangeInstanceCreateButton } from './range-instance-create-button';

afterEach(cleanup);
beforeEach(() => {
  window.sessionStorage.clear();
  vi.clearAllMocks();
  state.workspace = null;
  state.profile = { id: 'user-1', username: 'user', role: 'user' };
  state.templates.mockResolvedValue([{ id: 'template-1', name: '训练模板', slug: 'training' }]);
  state.launch.mockResolvedValue({ id: 'range-1' });
});

async function fill() {
  fireEvent.click(screen.getByRole('button', { name: '创建实例' }));
  await waitFor(() => expect((screen.getByRole('combobox', { name: '靶场模板' }) as HTMLInputElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('combobox', { name: '靶场模板' }));
  fireEvent.click(screen.getByRole('option', { name: '训练模板' }));
  fireEvent.change(screen.getByLabelText('实例名', { exact: true }), { target: { value: '训练实例' } });
  fireEvent.change(screen.getByLabelText('到期时间', { exact: true }), { target: { value: '2100-01-01T12:00' } });
}

describe('range list creation entry', () => {
  it('requires scoped orchestration creation even for the legacy admin role', () => {
    state.profile = { id: 'user-1', username: 'admin', role: 'admin', rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'space-a', permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['module.range.access', 'range.template.read', 'range.instance.create'] }] };
    render(<RangeInstanceCreateButton apiBaseUrl="http://localhost:3001" />);
    expect(screen.queryByRole('button', { name: '创建实例' })).toBeNull();
    expect(state.templates).not.toHaveBeenCalled();
    expect(state.launch).not.toHaveBeenCalled();
  });

  it('does not request template candidates when a creator lacks template reading', async () => {
    state.profile = { id: 'user-1', username: 'creator', role: 'user', rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'space-a', permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['module.range.access', 'range.orchestration.create'] }] };
    render(<RangeInstanceCreateButton apiBaseUrl="http://localhost:3001" />);
    fireEvent.click(screen.getByRole('button', { name: '创建实例' }));
    await screen.findByText('当前没有读取拓扑的权限。');
    expect(state.templates).not.toHaveBeenCalled();
    expect(state.launch).not.toHaveBeenCalled();
  });

  it('loads public templates for an authorized creator without private reading', async () => {
    state.profile = { id: 'user-1', username: 'creator', role: 'user', rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'space-a', permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['module.range.access', 'range.template.read', 'range.orchestration.create'] }] };
    render(<RangeInstanceCreateButton apiBaseUrl="http://localhost:3001" />);
    await fill();
    expect(state.templates).toHaveBeenCalledTimes(1);
    expect(state.templates).toHaveBeenCalledWith('http://localhost:3001', 'fixture-token', 'platform');
    fireEvent.click(screen.getByRole('button', { name: '确认创建' }));
    await waitFor(() => expect(state.launch).toHaveBeenCalledTimes(1));
  });

  it('closes a pending creation form when creation access is revoked', async () => {
    state.profile = { id: 'user-1', username: 'creator', role: 'user', rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'space-a', permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['module.range.access', 'range.template.read', 'range.orchestration.create'] }] };
    const view = render(<RangeInstanceCreateButton apiBaseUrl="http://localhost:3001" />);
    await fill();
    state.profile = { ...state.profile, permissionGrants: [] };
    view.rerender(<RangeInstanceCreateButton apiBaseUrl="http://localhost:3001" />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: '创建实例' })).toBeNull();
    expect(state.launch).not.toHaveBeenCalled();
  });

  it('creates independently numbered instances and returns to the refreshed list', async () => {
    const onCreated = vi.fn();
    state.launch.mockResolvedValueOnce({ id: 'range-1' }).mockResolvedValueOnce({ id: 'range-2' });
    render(<RangeInstanceCreateButton apiBaseUrl="http://localhost:3001" onCreated={onCreated} />);
    await fill();
    fireEvent.change(screen.getByLabelText('编排实例数量'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: '确认创建' }));
    await waitFor(() => expect(state.push).toHaveBeenCalledWith('/admin/ranges'));
    expect(state.launch.mock.calls.map(call => call[2].name)).toEqual(['训练实例-1', '训练实例-2']);
    expect(state.launch.mock.calls[0][3]).not.toEqual(state.launch.mock.calls[1][3]);
    expect(onCreated).toHaveBeenCalledOnce();
  });

  it('resumes an incomplete batch after reload without resubmitting acknowledged members', async () => {
    state.launch.mockResolvedValueOnce({ id: 'range-1' }).mockRejectedValueOnce(new TypeError('network'));
    const view = render(<RangeInstanceCreateButton apiBaseUrl="http://localhost:3001" />);
    await fill();
    fireEvent.change(screen.getByLabelText('编排实例数量'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: '确认创建' }));
    await screen.findByText(/创建结果尚未确认/);
    const unknown = state.launch.mock.calls[1];
    view.unmount();
    state.launch.mockResolvedValueOnce({ id: 'range-2' });
    render(<RangeInstanceCreateButton apiBaseUrl="http://localhost:3001" />);
    fireEvent.click(screen.getByRole('button', { name: '创建实例' }));
    fireEvent.click(await screen.findByRole('button', { name: '查询原请求' }));
    await waitFor(() => expect(state.push).toHaveBeenCalledWith('/admin/ranges'));
    expect(state.launch).toHaveBeenCalledTimes(3);
    expect(state.launch.mock.calls[2]).toEqual(unknown);
  });

  it('selects a visible template and opens the created instance', async () => {
    render(<RangeInstanceCreateButton apiBaseUrl="http://localhost:3001" />);
    await fill();
    fireEvent.click(screen.getByRole('button', { name: '确认创建' }));
    await waitFor(() => expect(state.push).toHaveBeenCalledWith('/admin/ranges/range-1'));
    expect(state.launch).toHaveBeenCalledWith('http://localhost:3001', 'fixture-token', { templateId: 'template-1', name: '训练实例', expiresAt: new Date('2100-01-01T12:00').toISOString() }, expect.any(String));
  });

  it('reuses the original payload and key after an unknown create result', async () => {
    state.launch.mockRejectedValueOnce(new TypeError('network')).mockResolvedValueOnce({ id: 'range-1' });
    render(<RangeInstanceCreateButton apiBaseUrl="http://localhost:3001" />);
    await fill();
    fireEvent.click(screen.getByRole('button', { name: '确认创建' }));
    await screen.findByText(/创建结果尚未确认/);
    fireEvent.click(screen.getByRole('button', { name: '查询原请求' }));
    await waitFor(() => expect(state.launch).toHaveBeenCalledTimes(2));
    expect(state.launch.mock.calls[1]).toEqual(state.launch.mock.calls[0]);
  });

  it('disables the entry for a read-only workspace and permits retrying a template load failure', async () => {
    state.workspace = { workspace: { id: 'old', provider: 'alibaba_cloud', isReadOnly: true, capabilities: { provisioning: true } } };
    const { rerender } = render(<RangeInstanceCreateButton apiBaseUrl="http://localhost:3001" />);
    expect((screen.getByRole('button', { name: '创建实例' }) as HTMLButtonElement).disabled).toBe(true);
    state.workspace = null;
    state.templates.mockRejectedValueOnce(new Error('network'));
    rerender(<RangeInstanceCreateButton apiBaseUrl="http://localhost:3001" />);
    fireEvent.click(screen.getByRole('button', { name: '创建实例' }));
    await screen.findByText('模板读取失败，请重试。');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect((screen.getByRole('combobox', { name: '靶场模板' }) as HTMLInputElement).disabled).toBe(false));
  });

  it('scopes cached template reads by permissionGrants under enforced RBAC', async () => {
    state.profile = {
      id: 'user-1',
      username: 'creator',
      role: 'user',
      rbacMode: 'enforce',
      modules: ['range'],
      cloudWorkspaceId: 'space-a',
      permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['module.range.access', 'range.template.read', 'range.orchestration.create'] }],
    };
    state.templates
      .mockResolvedValueOnce([{ id: 'template-old', name: '旧权限模板', slug: 'old' }])
      .mockResolvedValueOnce([{ id: 'template-new', name: '新权限模板', slug: 'new' }]);

    const view = render(
      <AdminScreenCacheProvider>
        <RangeInstanceCreateButton apiBaseUrl="http://localhost:3001" />
      </AdminScreenCacheProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '创建实例' }));
    await waitFor(() => expect((screen.getByRole('combobox', { name: '靶场模板' }) as HTMLInputElement).disabled).toBe(false));
    expect(state.templates).toHaveBeenCalledTimes(1);

    // Same permission grants reuse the fresh cache entry without an extra fetch.
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.click(screen.getByRole('button', { name: '创建实例' }));
    await waitFor(() => expect((screen.getByRole('combobox', { name: '靶场模板' }) as HTMLInputElement).disabled).toBe(false));
    expect(state.templates).toHaveBeenCalledTimes(1);

    // Changing permissionGrants must bypass the old scoped cache entry.
    state.profile = {
      ...state.profile,
      permissionGrants: [{ scopeType: 'platform', scopeId: 'platform', permissions: ['module.range.access', 'range.template.read', 'range.orchestration.create'] }],
    };
    view.rerender(
      <AdminScreenCacheProvider>
        <RangeInstanceCreateButton apiBaseUrl="http://localhost:3001" />
      </AdminScreenCacheProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '创建实例' }));
    await waitFor(() => expect(state.templates).toHaveBeenCalledTimes(2));
  });
});
