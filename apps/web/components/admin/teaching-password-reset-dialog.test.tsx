import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApiError } from '@/lib/admin-api';
import type { ManagedLearner, TeachingLearnerOperation, TeachingPasswordResetBatch } from '@/lib/teaching-api';

const mocks = vi.hoisted(() => ({ create: vi.fn(), fetch: vi.fn() }));
vi.mock('@/lib/teaching-api', async original => ({
  ...await original<typeof import('@/lib/teaching-api')>(),
  createTeachingPasswordReset: mocks.create,
  fetchTeachingPasswordReset: mocks.fetch,
}));
vi.mock('./account-password-record', () => ({
  AccountPasswordRecord: ({ id, operationIds }: { id: string; operationIds: string[] }) => (
    <div aria-label="所选密码读取">{id} {operationIds.join(',')}</div>
  ),
}));
vi.mock('./teaching-learner-account-dialog', () => ({
  TeachingLearnerAccountDialog: ({ initialOperation, onClose }: { initialOperation: TeachingLearnerOperation; onClose: () => void }) => (
    <div role="dialog" aria-label="原操作"><span>{initialOperation.id}</span><button onClick={onClose}>返回批次</button></div>
  ),
}));
import { TeachingPasswordResetDialog } from './teaching-password-reset-dialog';

const learner: ManagedLearner = {
  id: 'learner-a', username: '学员甲', displayName: null, studentNo: null,
  classes: [{ id: 'class-a', name: '一班', code: 'A' }],
  accountActions: {
    identityVersion: 7, credentialVersion: 3,
    allowedActions: { enable: false, disable: true, resetPassword: true, delete: false },
    blockedReason: null,
    deleteImpact: { loginAccount: 'delete', history: 'retained', activities: null, environments: null, resourceRecovery: '' },
  },
};
const row: TeachingLearnerOperation = {
  id: 'op-a', operationId: 'op-a', userId: learner.id, username: learner.username, className: '一班',
  passwordResetBatchId: 'batch-a', state: 'completed', status: 'completed', stage: 'completed',
  errorCode: null, message: '账号操作已完成。', credentialAvailable: true,
  allowedActions: { retry: false, reconcile: false, claimCredential: true, viewPassword: true },
};
const batch: TeachingPasswordResetBatch = {
  id: 'batch-a', operationId: 'batch-a', createdAt: '2026-11-17T00:00:00Z', status: 'completed', hasUnavailableItems: false,
  summary: { queued: 0, running: 0, completed: 1, failed: 0, pending: 0, identityUnconfirmed: 0 },
  items: [row], total: 1, page: 1, pageSize: 25,
};

function show(props: Partial<Parameters<typeof TeachingPasswordResetDialog>[0]> = {}) {
  return render(<TeachingPasswordResetDialog learners={[learner]} token="teacher-token" workspaceId="space-a" isPlatformAdmin={false} onClose={vi.fn()} {...props} />);
}
async function confirm() {
  fireEvent.click(screen.getByRole('checkbox', { name: '确认替换所选学员密码并退出登录会话' }));
  fireEvent.click(screen.getByRole('button', { name: '确认重置 1 人密码' }));
  await screen.findByRole('dialog', { name: '批量重置密码结果' });
}

beforeEach(() => {
  vi.clearAllMocks(); mocks.create.mockResolvedValue(batch); mocks.fetch.mockResolvedValue(batch);
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => undefined });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('TeachingPasswordResetDialog core invariants', () => {
  it('queries the original batch on lost submission response and replays exact body only when absent (404)', async () => {
    mocks.create.mockRejectedValueOnce(new Error('connection lost'));
    show(); await confirm();
    expect(mocks.fetch.mock.calls[0]![2]).toBe(mocks.create.mock.calls[0]![2].operationId);
    expect(mocks.create).toHaveBeenCalledTimes(1);
    cleanup();

    vi.clearAllMocks();
    mocks.create.mockRejectedValueOnce(new Error('connection lost')).mockResolvedValue(batch);
    mocks.fetch.mockRejectedValue(new AdminApiError(404, '未找到原批次'));
    show(); await confirm();
    fireEvent.click(await screen.findByRole('button', { name: '重新发送原请求' }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(2));
    expect(mocks.create.mock.calls[1]![2]).toEqual(mocks.create.mock.calls[0]![2]);
  });

  it('refuses version conflicts without polling and stops polling once batch leaves processing', async () => {
    mocks.create.mockRejectedValue(new AdminApiError(409, '所选账号已变化', { accepted: false, items: [{ userId: learner.id, code: 'VERSION_CHANGED', message: '版本已变' }] }));
    show();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: '确认重置 1 人密码' }));
    await screen.findByText('学员甲 · 版本已变');
    expect(mocks.fetch).not.toHaveBeenCalled();
    cleanup();

    vi.useFakeTimers();
    const running = { ...batch, status: 'processing' as const, summary: { ...batch.summary, completed: 0, running: 1 } };
    mocks.fetch.mockResolvedValueOnce(running).mockResolvedValue({ ...batch, status: 'attention', items: [{ ...row, state: 'pending', allowedActions: { ...row.allowedActions, viewPassword: false } }] });
    show({ initialBatchId: 'batch-a' });
    await act(async () => {});
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  it('clears sensitive results on 403/404 and aborts in-flight polls on unmount', async () => {
    const revoked = vi.fn();
    mocks.fetch.mockRejectedValueOnce(new AdminApiError(403, '无权查看原批次'));
    show({ initialBatchId: 'batch-a', onRevoked: revoked });
    await screen.findByText('无权查看原批次');
    expect(revoked).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('学员甲')).toBeNull();
    cleanup();

    let resolve!: (value: TeachingPasswordResetBatch) => void;
    mocks.fetch.mockImplementation(() => new Promise<TeachingPasswordResetBatch>(done => { resolve = done; }));
    const view = show({ initialBatchId: 'batch-a' });
    const signal = mocks.fetch.mock.calls.at(-1)![3].signal;
    view.unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => resolve(batch));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('does not abort an in-flight reset submission or deadlock the dialog on silent token renewal', async () => {
    let finish!: (value: TeachingPasswordResetBatch) => void;
    mocks.create.mockImplementationOnce(() => new Promise<TeachingPasswordResetBatch>(resolve => { finish = resolve; }));
    const onClose = vi.fn();
    const view = show({ onClose });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: '确认重置 1 人密码' }));
    const signal = mocks.create.mock.calls[0]![3].signal as AbortSignal;
    view.rerender(<TeachingPasswordResetDialog learners={[learner]} token="renewed-token" workspaceId="space-a" isPlatformAdmin={false} onClose={onClose} />);
    expect(signal.aborted).toBe(false);
    await act(async () => finish(batch));
    await screen.findByRole('dialog', { name: '批量重置密码结果' });
    expect((screen.getByRole('button', { name: '关闭' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
