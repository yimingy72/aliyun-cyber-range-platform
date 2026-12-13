import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApiError } from '@/lib/admin-api';
import type { ManagedLearner, TeachingLearnerOperation, TeachingPasswordResetBatch } from '@/lib/teaching-api';
const mocks = vi.hoisted(() => ({ create: vi.fn(), fetch: vi.fn() }));
vi.mock('@/lib/teaching-api', async original => ({ ...await original<typeof import('@/lib/teaching-api')>(),
  createTeachingPasswordReset: mocks.create, fetchTeachingPasswordReset: mocks.fetch }));
vi.mock('./account-password-record', () => ({ AccountPasswordRecord: ({ id, operationIds }: { id: string; operationIds: string[] }) => <div aria-label="所选密码读取">{id} {operationIds.join(',')}</div> }));
vi.mock('./teaching-learner-account-dialog', () => ({ TeachingLearnerAccountDialog: ({ initialOperation, onClose }: { initialOperation: TeachingLearnerOperation; onClose: () => void }) => <div role="dialog" aria-label="原操作"><span>{initialOperation.id}</span><button onClick={onClose}>返回批次</button></div> }));
import { TeachingPasswordResetDialog } from './teaching-password-reset-dialog';
const learner: ManagedLearner = { id: 'learner-a', username: '学员甲', displayName: null, studentNo: null,
  classes: [{ id: 'class-a', name: '一班', code: 'A' }], accountActions: { identityVersion: 7, credentialVersion: 3,
    allowedActions: { enable: false, disable: true, resetPassword: true, delete: false }, blockedReason: null,
    deleteImpact: { loginAccount: 'delete', history: 'retained', activities: null, environments: null, resourceRecovery: '' } } };
const row: TeachingLearnerOperation = { id: 'op-a', operationId: 'op-a', userId: learner.id, username: learner.username, className: '一班',
  passwordResetBatchId: 'batch-a', state: 'completed', status: 'completed', stage: 'completed', errorCode: null, message: '账号操作已完成。', credentialAvailable: true,
  allowedActions: { retry: false, reconcile: false, claimCredential: true, viewPassword: true } };
const batch: TeachingPasswordResetBatch = { id: 'batch-a', operationId: 'batch-a', createdAt: '2026-11-17T00:00:00Z', status: 'completed', hasUnavailableItems: false,
  summary: { queued: 0, running: 0, completed: 1, failed: 0, pending: 0, identityUnconfirmed: 0 }, items: [row], total: 1, page: 1, pageSize: 25 };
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

describe('active learner batch password resets', () => {
  it('does not show the previous page while loading or retrying a failed result page', async () => {
    const first = { ...batch, total: 26 };
    const second = { ...first, page: 2, items: [{ ...row, id: 'op-b', username: '学员乙' }] };
    mocks.fetch.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('第二页暂不可用')).mockResolvedValueOnce(second);
    show({ initialBatchId: first.id });
    fireEvent.click(await screen.findByRole('link', { name: '下一页' }));
    expect(screen.queryByRole('group', { name: '批量重置结果分页' })).toBeNull();
    await screen.findByText('第二页暂不可用');
    expect(screen.queryByText('学员甲')).toBeNull();
    expect(screen.queryByRole('link', { name: '第 2 页' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试加载' }));
    await screen.findByText('学员乙');
    expect(screen.getByRole('link', { name: '第 2 页' }).getAttribute('aria-current')).toBe('page');
    expect(mocks.fetch.mock.calls.map(call => call[3].page)).toEqual([1, 2, 2]);
  });

  it('confirms the exact identities, current classes, replacement and logout before submitting frozen versions', async () => {
    const accepted = vi.fn(); show({ onAccepted: accepted });
    expect(within(screen.getByRole('table', { name: '确认重置名单' })).getByText('学员甲')).toBeTruthy();
    expect(screen.getByText('一班')).toBeTruthy();
    expect((screen.getByRole('button', { name: '确认重置 1 人密码' }) as HTMLButtonElement).disabled).toBe(true);
    await confirm();
    expect(mocks.create).toHaveBeenCalledWith(expect.any(String), 'teacher-token', { operationId: expect.any(String), confirmPasswordReplacement: true,
      items: [{ userId: 'learner-a', expectedIdentityVersion: 7, expectedCredentialVersion: 3 }] }, expect.objectContaining({ workspaceId: 'space-a' }));
    expect(accepted).toHaveBeenCalledTimes(1);
    await screen.findByText('成功');
  });

  it('keeps each refused target and reason in the original confirmation and requires refreshed selection', async () => {
    mocks.create.mockRejectedValue(new AdminApiError(409, '所选账号已变化', { accepted: false, items: [{ userId: learner.id, code: 'VERSION_CHANGED', message: '密码已被其他管理员更新' }] }));
    show();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: '确认重置 1 人密码' }));
    await screen.findByText('学员甲 · 密码已被其他管理员更新');
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(screen.getByText(/本次未受理，未修改任何密码/)).toBeTruthy();
    expect((screen.getByRole('button', { name: '确认重置 1 人密码' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('queries the original batch after a lost submission response and never creates a replacement request', async () => {
    mocks.create.mockRejectedValue(new Error('connection lost'));
    show(); await confirm();
    expect(mocks.fetch.mock.calls[0][2]).toBe(mocks.create.mock.calls[0][2].operationId);
    expect(mocks.create).toHaveBeenCalledTimes(1);
    await screen.findByText('成功');
  });

  it('replays only the same confirmed body after the original operation is absent', async () => {
    mocks.create.mockRejectedValueOnce(new Error('connection lost')).mockResolvedValue(batch);
    mocks.fetch.mockRejectedValue(new AdminApiError(404, '未找到原批次'));
    show(); await confirm();
    const replay = await screen.findByRole('button', { name: '重新发送原请求' });
    fireEvent.click(replay);
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(2));
    expect(mocks.create.mock.calls[1][2]).toEqual(mocks.create.mock.calls[0][2]);
  });

  it('queries an accepted batch with one cancellable poll and stops polling when all rows need attention', async () => {
    vi.useFakeTimers();
    const running = { ...batch, status: 'processing' as const, summary: { ...batch.summary, completed: 0, running: 1 } };
    mocks.fetch.mockResolvedValueOnce(running).mockResolvedValue({ ...batch, status: 'attention', summary: { ...batch.summary, completed: 0, pending: 1 }, items: [{ ...row, state: 'pending', allowedActions: { ...row.allowedActions, viewPassword: false } }] });
    show({ initialBatchId: 'batch-a' });
    await act(async () => {});
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps password reads independent from reset capability and clears secrets after scope changes', async () => {
    mocks.fetch.mockResolvedValueOnce(batch).mockResolvedValue({ ...batch, status: 'attention', hasUnavailableItems: true });
    show({ initialBatchId: 'batch-a' });
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择学员甲的保存密码' }));
    fireEvent.click(screen.getByRole('button', { name: '查看所选账号密码' }));
    expect(screen.getByLabelText('所选密码读取').textContent).toContain('op-a');
    fireEvent.click(screen.getByRole('button', { name: '刷新结果' }));
    await screen.findByText('部分学员已超出当前管理范围，以下仅展示当前可见结果。请按当前班级和权限核验。');
    expect(screen.queryByLabelText('所选密码读取')).toBeNull();
    expect(screen.getByText('已选 0 人密码')).toBeTruthy();
  });

  it('keeps passwords unavailable when the result DTO denies reading', async () => {
    mocks.fetch.mockResolvedValue({ ...batch, items: [{ ...row, allowedActions: { ...row.allowedActions, claimCredential: false, viewPassword: false } }] });
    show({ initialBatchId: 'batch-a' });
    expect((await screen.findByRole('checkbox', { name: '选择学员甲的保存密码' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '查看所选账号密码' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('handles a row in the existing operation flow and returns to its original batch without stacked dialogs', async () => {
    mocks.fetch.mockResolvedValue({ ...batch, status: 'attention', items: [{ ...row, state: 'pending', credentialAvailable: false, allowedActions: { ...row.allowedActions, viewPassword: false, retry: true } }] });
    show({ initialBatchId: 'batch-a' });
    fireEvent.click(await screen.findByRole('button', { name: '处理' }));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: '原操作' }).textContent).toContain('op-a');
    fireEvent.click(screen.getByRole('button', { name: '返回批次' }));
    await screen.findByRole('dialog', { name: '批量重置密码结果' });
    await waitFor(() => expect(mocks.fetch.mock.calls.length).toBeGreaterThan(1));
    expect(mocks.fetch.mock.calls.every(call => call[2] === 'batch-a')).toBe(true);
  });

  it('clears sensitive results on a revoked read and ignores an aborted late response', async () => {
    const revoked = vi.fn();
    mocks.fetch.mockRejectedValue(new AdminApiError(403, '无权查看原批次'));
    show({ initialBatchId: 'batch-a', onRevoked: revoked });
    await screen.findByText('无权查看原批次');
    expect(revoked).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('table', { name: '批量重置逐人结果' })).toBeTruthy();
    expect(screen.queryByText('学员甲')).toBeNull();
    cleanup();
    let resolve: (value: TeachingPasswordResetBatch) => void = () => {};
    mocks.fetch.mockImplementation(() => new Promise<TeachingPasswordResetBatch>(done => { resolve = done; }));
    const view = show({ initialBatchId: 'batch-a' });
    const signal = mocks.fetch.mock.calls.at(-1)![3].signal;
    view.unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => resolve(batch));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});


it('clears a previously loaded batch after 404 and keeps exactly one table error in place', async () => {
  mocks.fetch.mockResolvedValueOnce(batch).mockRejectedValue(new AdminApiError(404, '原批次当前不可见'));
  show({ initialBatchId: 'batch-a' });
  fireEvent.click(await screen.findByRole('button', { name: '查看密码' }));
  expect(screen.getByLabelText('所选密码读取')).toBeTruthy();
  expect(screen.queryByText('账号操作已完成。')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '刷新结果' }));
  await screen.findByText('原批次当前不可见');
  expect(screen.queryByLabelText('所选密码读取')).toBeNull();
  expect(screen.queryByText('学员甲')).toBeNull();
  expect(screen.getAllByText('原批次当前不可见')).toHaveLength(1);
  expect(screen.getByRole('columnheader', { name: '用户名' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '重新发送原请求' })).toBeNull();
});


it.each(['forbidden', 'unavailable'] as const)('explains completed records without current password access, state=%s', async credentialState => {
  mocks.fetch.mockResolvedValue({ ...batch, items: [{ ...row, credentialState, allowedActions: { ...row.allowedActions, viewPassword: false, claimCredential: false } }] });
  show({ initialBatchId: 'batch-a', returnTo: '/admin/teaching/learners?classId=class-a&page=2' });
  await screen.findByText('成功');
  expect(screen.queryByRole('button', { name: '查看密码' })).toBeNull();
  if (credentialState === 'forbidden') {
    expect(screen.getByText('无密码查看权限')).toBeTruthy();
    expect(screen.queryByRole('link', { name: '学员详情' })).toBeNull();
  } else {
    expect(screen.getByText('本次记录当前不可查看，请到学员详情核对最新保存值。').classList.contains('whitespace-normal')).toBe(true);
    expect(new URL(screen.getByRole('link', { name: '学员详情' }).getAttribute('href')!, 'https://fixture.invalid').searchParams.get('returnTo')).toBe('/admin/teaching/learners?classId=class-a&page=2');
  }
});
