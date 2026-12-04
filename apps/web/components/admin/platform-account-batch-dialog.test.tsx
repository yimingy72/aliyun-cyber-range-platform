import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformAccount, PlatformRole } from '@/lib/platform-accounts-api';

const mocks = vi.hoisted(() => ({ role: vi.fn(), grant: vi.fn() }));
vi.mock('@/lib/platform-accounts-api', async original => ({ ...await original<typeof import('@/lib/platform-accounts-api')>(),
  fetchPlatformRole: mocks.role, grantAccountRole: mocks.grant,
}));
import { PlatformAccountBatchDialog } from './platform-account-detail-dialog';

const role: PlatformRole = { id: 'observer', key: 'observer', name: '观察员', description: '仅查看', preset: false, revision: 1,
  permissions: ['account.self.read'], availableScopes: ['platform'], assignmentCount: 0 };
const accounts: PlatformAccount[] = ['teacher-a', 'teacher-b'].map(id => ({ id, loginUsername: id, displayName: id, status: 'active', accountLifecycle: 'staff',
  cloudWorkspaceId: null, assignments: [], classes: [], createdAt: '2026-11-15T00:00:00.000Z' }));
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  mocks.grant.mockResolvedValue({ id: 'assignment' });
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
async function startBatch() {
  render(<PlatformAccountBatchDialog action="grant" actorId="admin" accounts={accounts} roles={[role]} token="token" onClose={vi.fn()} onNotice={vi.fn()} />);
  fireEvent.keyDown(screen.getByRole('combobox', { name: '授予角色' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('option', { name: '观察员' }));
  fireEvent.click(screen.getByRole('button', { name: '确认执行' }));
}

describe('batch account role revisions', () => {
  it('reads each current revision and authorizes both accounts while the confirmed role definition remains the same', async () => {
    mocks.role.mockResolvedValueOnce(role).mockResolvedValueOnce({ ...role, revision: 2, assignmentCount: 1 });
    await startBatch();
    await waitFor(() => expect(screen.getAllByText('已授予')).toHaveLength(2));
    expect(mocks.role).toHaveBeenCalledTimes(2);
    expect(mocks.grant.mock.calls[0][2]).toBe('teacher-a');
    expect(mocks.grant.mock.calls[0][3]).toMatchObject({ roleKey: 'observer', expectedRevision: 1, scopeType: 'platform', scopeId: '' });
    expect(mocks.grant.mock.calls[1][2]).toBe('teacher-b');
    expect(mocks.grant.mock.calls[1][3]).toMatchObject({ roleKey: 'observer', expectedRevision: 2, scopeType: 'platform', scopeId: '' });
  });

  it.each([
    { permissions: ['range.instance.read'] },
    { name: '已修改名称' },
    { description: '已修改说明' },
    { availableScopes: ['workspace'] as PlatformRole['availableScopes'] },
  ])('stops before authorizing an account after the confirmed role definition changes by %j', async change => {
    mocks.role.mockResolvedValueOnce(role).mockResolvedValueOnce({ ...role, ...change, revision: 2 });
    await startBatch();
    await screen.findByText('角色定义已变化，此项尚未授权，请重新核对。');
    expect(mocks.grant).toHaveBeenCalledTimes(1);
    expect(mocks.grant.mock.calls[0][2]).toBe('teacher-a');
    expect(screen.getAllByText('已授予')).toHaveLength(1);
    expect(screen.getByRole('button', { name: '需重新核对角色' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: '关闭并重新核对' })).toBeTruthy();
  });

  it('retries only an unfinished account with its latest revision and preserves the already successful result', async () => {
    mocks.role.mockRejectedValueOnce(new Error('角色读取中断')).mockResolvedValueOnce(role).mockResolvedValueOnce({ ...role, revision: 2 });
    await startBatch();
    await screen.findByText('角色读取中断');
    await waitFor(() => expect(screen.getAllByText('已授予')).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: '重试未完成项' }));
    await waitFor(() => expect(screen.getAllByText('已授予')).toHaveLength(2));
    expect(mocks.grant).toHaveBeenCalledTimes(2);
    expect(mocks.grant.mock.calls[0][2]).toBe('teacher-b'); expect(mocks.grant.mock.calls[0][3].expectedRevision).toBe(1);
    expect(mocks.grant.mock.calls[1][2]).toBe('teacher-a'); expect(mocks.grant.mock.calls[1][3].expectedRevision).toBe(2);
  });
});
