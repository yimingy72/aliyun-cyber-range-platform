import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminProfile, CloudWorkspaceView } from '@/lib/admin-types';

const mocks = vi.hoisted(() => ({ list: vi.fn(), switchTo: vi.fn(),
  state: { token: 'teacher-token', profile: null as AdminProfile | null, workspace: null as CloudWorkspaceView | null, switching: false } }));
vi.mock('@/lib/admin-api', async importOriginal => ({ ...await importOriginal<typeof import('@/lib/admin-api')>(), fetchCloudWorkspaces: mocks.list }));
vi.mock('./use-admin-session', () => ({ useAdminSession: () => ({ isReady: true, token: mocks.state.token, profile: mocks.state.profile }) }));
vi.mock('./cloud-workspace-provider', () => ({ useCloudWorkspace: () => ({ isReady: true, isSwitching: mocks.state.switching,
  workspace: mocks.state.workspace, profile: mocks.state.profile, switchTo: mocks.switchTo }), cloudProviderLabel: () => '阿里云' }));
import { CloudWorkspaceSelector } from './cloud-workspace-selector';

const spaceA: CloudWorkspaceView = { id: 'space-a', displayName: '教学空间 A', provider: 'alibaba_cloud', accountUid: 'a',
  isReadOnly: false, activeCloudAccountContextId: null, contexts: [], capabilities: { provisioning: false, imageImport: false, billingSync: false } };
const spaceB: CloudWorkspaceView = { ...spaceA, id: 'space-b', displayName: '教学空间 B', isReadOnly: true };
const teacher: AdminProfile = { id: 'teacher', username: 'teacher', role: 'user', rbacMode: 'enforce', modules: ['teaching'],
  workspaceOptional: true, permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['teaching.class.read'] }] };
const admin: AdminProfile = { ...teacher, id: 'admin', username: 'admin', role: 'admin', isPlatformManager: true };

beforeEach(() => {
  vi.clearAllMocks(); mocks.state.token = 'admin-token'; mocks.state.profile = admin; mocks.state.workspace = spaceA; mocks.state.switching = false;
  mocks.list.mockResolvedValue([spaceA, spaceB]); mocks.switchTo.mockResolvedValue(undefined);
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => undefined });
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false });
});
afterEach(() => { cleanup(); delete document.documentElement.dataset.platformTheme; });

describe('shared teaching workspace selector', () => {
  it.each(['cel', 'data-dense'])('uses the themed portal selector and supports keyboard opening in %s', async theme => {
    document.documentElement.dataset.platformTheme = theme;
    render(<CloudWorkspaceSelector />);
    const trigger = screen.getByRole('combobox', { name: '选择教学空间' });
    expect(trigger.textContent).toContain('教学空间 A');
    await waitFor(() => expect((trigger as HTMLButtonElement).disabled).toBe(false));
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const option = await screen.findByRole('option', { name: '教学空间 B · 阿里云 · 只读' });
    expect(document.querySelector('[data-slot="select-content"]')).toBeTruthy();
    expect(screen.getByRole('option', { name: '教学空间 A · 阿里云' }).getAttribute('data-state')).toBe('checked');
    fireEvent.click(option);
    await waitFor(() => expect(mocks.switchTo).toHaveBeenCalledWith('space-b'));
  });

  it('aborts and hides a previous identity’s list before accepting new metadata', async () => {
    let finishOld!: (spaces: CloudWorkspaceView[]) => void;
    mocks.list.mockReturnValueOnce(new Promise(resolve => { finishOld = resolve; })).mockResolvedValueOnce([spaceB]);
    const view = render(<CloudWorkspaceSelector />);
    const oldSignal = mocks.list.mock.calls[0][2] as AbortSignal;
    mocks.state.profile = { ...admin, id: 'another-admin' }; mocks.state.token = 'new-token'; mocks.state.workspace = spaceB;
    view.rerender(<CloudWorkspaceSelector />);
    expect(oldSignal.aborted).toBe(true);
    await act(async () => finishOld([spaceA]));
    const trigger = screen.getByRole('combobox', { name: '选择教学空间' });
    await waitFor(() => expect((trigger as HTMLButtonElement).disabled).toBe(false));
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    expect(await screen.findByRole('option', { name: '教学空间 B · 阿里云 · 只读' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: '教学空间 A · 阿里云' })).toBeNull();
  });

  it('preserves the current workspace on a failed switch and exposes a useful error', async () => {
    mocks.switchTo.mockRejectedValueOnce(new Error('教学空间已撤销授权'));
    render(<CloudWorkspaceSelector />);
    const trigger = screen.getByRole('combobox', { name: '选择教学空间' });
    await waitFor(() => expect((trigger as HTMLButtonElement).disabled).toBe(false));
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: '教学空间 B · 阿里云 · 只读' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '教学空间已撤销授权');
    expect(trigger.textContent).toContain('教学空间 A');
  });

  it('retries a failed metadata list without creating a workspace or touching range permissions', async () => {
    mocks.list.mockRejectedValueOnce(new Error('空间列表超时'));
    render(<CloudWorkspaceSelector />);
    expect((await screen.findByRole('alert')).textContent).toContain('空间列表超时');
    fireEvent.click(screen.getByRole('button', { name: '重试空间列表' }));
    await waitFor(() => expect((screen.getByRole('combobox', { name: '选择教学空间' }) as HTMLButtonElement).disabled).toBe(false));
    expect(mocks.list).toHaveBeenCalledTimes(2); expect(mocks.switchTo).not.toHaveBeenCalled();
  });

  it('keeps an empty teaching selection usable and disables repeated switches while pending', async () => {
    mocks.list.mockResolvedValue([]); mocks.state.workspace = null;
    const view = render(<CloudWorkspaceSelector />);
    await screen.findByText('暂无可用教学空间');
    expect((screen.getByRole('combobox', { name: '选择教学空间' }) as HTMLButtonElement).disabled).toBe(true);
    mocks.state.workspace = spaceA; mocks.state.switching = true; view.rerender(<CloudWorkspaceSelector />);
    expect(screen.getByRole('combobox', { name: '选择教学空间' }).textContent).toContain('正在切换空间');
    expect((screen.getByRole('combobox', { name: '选择教学空间' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it.each(['cel', 'data-dense'].flatMap(theme => (['teaching', 'range'] as const).map(moduleName => ({ theme, moduleName }))))(
    'never displays or loads a selector for non-admin $moduleName accounts in $theme', ({ theme, moduleName }) => {
    document.documentElement.dataset.platformTheme = theme;
    mocks.state.profile = { ...teacher, modules: [moduleName] };
    const view = render(<CloudWorkspaceSelector />);
    expect(view.container.textContent).toBe('');
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.switchTo).not.toHaveBeenCalled();
  });

  it('removes an open administrator selector and aborts discovery after management permission is revoked', async () => {
    let finish!: (spaces: CloudWorkspaceView[]) => void;
    mocks.list.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const view = render(<CloudWorkspaceSelector />);
    const signal = mocks.list.mock.calls[0][2] as AbortSignal;
    mocks.state.profile = teacher; view.rerender(<CloudWorkspaceSelector />);
    expect(signal.aborted).toBe(true);
    await act(async () => finish([spaceA, spaceB]));
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(view.container.textContent).toBe('');
  });
});
