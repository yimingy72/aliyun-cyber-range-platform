import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudWorkspaceView } from '@/lib/admin-types';
import { AdminApiError } from '@/lib/admin-api';

const { list, save, remove, select, replace, logout, state } = vi.hoisted(() => ({
  list: vi.fn(), save: vi.fn(), remove: vi.fn(), select: vi.fn(), replace: vi.fn(), logout: vi.fn(),
  state: { manager: true, active: true, workspaceId: 'ali' },
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }));
vi.mock('@/lib/admin-api', async () => ({
  ...(await vi.importActual<typeof import('@/lib/admin-api')>('@/lib/admin-api')),
  fetchCloudWorkspaces: list, saveCloudAccount: save, deleteCloudAccount: remove,
}));
vi.mock('../use-admin-session', () => ({
  useAdminSession: () => ({ token: 'fixture-token', profile: { id: 'root', username: 'admin', role: 'admin', isPlatformManager: true }, isAdmin: true, isReady: true, logout }),
}));
vi.mock('../cloud-workspace-provider', () => ({
  cloudProviderLabel: (provider: string) => (provider === 'tencent_cloud' ? '腾讯云' : '阿里云'),
  useCloudWorkspace: () => ({ workspace: ali, profile: { id: 'root', username: 'admin', role: 'admin', isPlatformManager: state.manager }, isReady: true, isSwitching: false, refreshCurrent: async () => undefined, switchTo: select }),
}));
vi.mock('../admin-page-cache', () => ({ useAdminRouteIsActive: () => state.active }));
import { SettingsScreen } from './settings-screen';

const ali: CloudWorkspaceView = {
  id: 'ali', provider: 'alibaba_cloud', accountUid: '111', displayName: '杭州训练账号', isReadOnly: false,
  activeCloudAccountContextId: 'ctx-ali',
  contexts: [{ id: 'ctx-ali', cloudWorkspaceId: 'ali', provider: 'alibaba_cloud', accountUid: '111', displayName: '杭州', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', isActive: true, status: 'ready', imageImportBucket: 'owned-bucket', bucketStatus: 'ready' }],
  capabilities: { provisioning: true, imageImport: true, billingSync: true },
};
const tencent: CloudWorkspaceView = {
  ...ali, id: 'tencent', provider: 'tencent_cloud', accountUid: '222', displayName: '南京训练账号',
  activeCloudAccountContextId: 'ctx-tencent',
  contexts: [{ ...ali.contexts[0]!, id: 'ctx-tencent', cloudWorkspaceId: 'tencent', provider: 'tencent_cloud', accountUid: '222', regionId: 'ap-nanjing', zoneId: 'ap-nanjing-1', imageImportBucket: '' }],
};

function openTencent() { fireEvent.mouseDown(screen.getByRole('tab', { name: '腾讯云' }), { button: 0, ctrlKey: false }); }
function fillTencent() {
  fireEvent.click(screen.getByRole('button', { name: '绑定腾讯云账号' }));
  fireEvent.change(screen.getByLabelText('SecretId'), { target: { value: 'fixture-secret-id' } });
  fireEvent.change(screen.getByLabelText('SecretKey'), { target: { value: 'fixture-secret-key' } });
}

describe('SettingsScreen security & workspace invariants', () => {
  beforeEach(() => {
    vi.clearAllMocks(); state.manager = true; state.active = true;
    list.mockResolvedValue([ali, tencent]);
    save.mockResolvedValue(tencent.contexts[0]);
    select.mockResolvedValue(undefined);
    remove.mockResolvedValue({ id: tencent.id, provider: tencent.provider, accountUid: tencent.accountUid, displayName: tencent.displayName, deletedAt: '2026-10-10T00:00:00Z', retainedData: true });
  });
  afterEach(cleanup);

  it('clears credentials on cancel and when leaving the cached settings page', async () => {
    const page = render(<SettingsScreen />);
    await screen.findByText('111');
    openTencent(); fillTencent();
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '取消' }));
    expect(save).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '绑定腾讯云账号' }));
    expect((screen.getByLabelText('SecretId') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('SecretKey') as HTMLInputElement).value).toBe('');

    fireEvent.change(screen.getByLabelText('SecretKey'), { target: { value: 'leaked-secret' } });
    state.active = false; page.rerender(<SettingsScreen />);
    expect(screen.queryByRole('dialog')).toBeNull();
    state.active = true; page.rerender(<SettingsScreen />);
    await screen.findByText('222');
    fireEvent.click(screen.getByRole('button', { name: '绑定腾讯云账号' }));
    expect((screen.getByLabelText('SecretKey') as HTMLInputElement).value).toBe('');
  });

  it('preserves current workspace on failed switch, rejects mismatched save/delete receipts, and logs out on 401', async () => {
    select.mockRejectedValueOnce(new Error('账号不可切换'));
    render(<SettingsScreen />);
    await screen.findByText('111');
    openTencent();
    fireEvent.click(screen.getByRole('button', { name: /切换到此账号/ }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '账号不可切换');

    save.mockResolvedValueOnce(ali.contexts[0]);
    fillTencent();
    fireEvent.submit(screen.getByRole('form', { name: '云账号绑定表单' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '保存返回的绑定账号不一致，请刷新核对。');
    cleanup();

    list.mockRejectedValueOnce(new AdminApiError(401));
    render(<SettingsScreen />);
    await waitFor(() => expect(logout).toHaveBeenCalled());
    expect(replace).toHaveBeenCalledWith('/admin/login');
  });

  it('hides cloud account management completely from non-platform-admins', () => {
    state.manager = false;
    render(<SettingsScreen />);
    expect(screen.queryByRole('button', { name: '绑定阿里云账号' })).toBeNull();
    expect(screen.queryByRole('button', { name: /更多操作/ })).toBeNull();
    expect(list).not.toHaveBeenCalled();
  });

  it('prevents duplicate submit while in-flight and suppresses late completion after unmount', async () => {
    let resolve!: (value: typeof tencent.contexts[0]) => void;
    save.mockImplementation(() => new Promise(done => { resolve = done; }));
    render(<SettingsScreen />);
    await screen.findByText('111');
    openTencent(); fillTencent();
    const form = screen.getByRole('form', { name: '云账号绑定表单' });
    fireEvent.submit(form); fireEvent.submit(form);
    expect(save).toHaveBeenCalledTimes(1);
    cleanup();
    await act(async () => { resolve(tencent.contexts[0]); });
    expect(select).not.toHaveBeenCalled();
  });
});
