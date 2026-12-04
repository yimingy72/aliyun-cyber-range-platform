import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApiError } from '@/lib/admin-api';
import type { TeachingCredentialRecoveryCandidate, TeachingCredentialRecoveryDetail } from '@/lib/teaching-api';
const mocks = vi.hoisted(() => ({ candidates: vi.fn(), create: vi.fn(), detail: vi.fn(), download: vi.fn(), retry: vi.fn(), stop: vi.fn() }));
vi.mock('@/lib/teaching-api', async original => ({ ...await original<typeof import('@/lib/teaching-api')>(), fetchTeachingCredentialRecoveryCandidates: mocks.candidates,
  createTeachingCredentialRecovery: mocks.create, fetchTeachingCredentialRecovery: mocks.detail, downloadTeachingImport: mocks.download, retryTeachingCredentialRecovery: mocks.retry, stopTeachingCredentialRecovery: mocks.stop }));
import { TeachingImportCredentialRecoveryPanel } from './teaching-import-credential-recovery-panel';
const candidate = (index: number): TeachingCredentialRecoveryCandidate => ({ rowId: `row-${index}`, userId: `user-${index}`, username: `学员${index}`, sourceOperationId: `source-${index}`,
  expectedCredentialVersion: 5, expectedIdentityVersion: 8, eligible: true, reasonCode: null, reason: null, deliveryState: 'expired', expiresAt: '2026-11-16T01:00:00Z', externalPasswordChanges: 'not_observable' });
const recovery: TeachingCredentialRecoveryDetail = { id: 'recovery-original', batchId: 'batch-a', actorUserId: 'teacher', createdAt: '2026-11-16T02:00:00Z', status: 'needs_attention', initiator: { id: 'teacher', name: '负责老师' }, recipient: { id: 'teacher', name: '负责老师' }, summary: { total: 2, pending: 0, running: 0, completed: 1, failed: 0, unknown: 1, stopped: 0 }, allowedActions: { retry: false, stop: false, regenerateExpiredMaterial: false }, total: 2, page: 1, pageSize: 500,
  items: [{ rowId: 'row-1', userId: 'user-1', username: '学员1', operationId: 'reset-op-1', status: 'completed', stage: 'completed', errorCode: null, updatedAt: '2026-11-16T02:00:00Z', credentialAvailable: true, credentialState: 'available', credentialRecipient: { id: 'teacher', name: '负责老师' }, expiresAt: '2099-11-16T02:15:00Z', allowedActions: { retry: false, reconcile: false, stop: false, regenerateExpiredMaterial: false } },
    { rowId: 'row-2', userId: 'user-2', username: '学员2', operationId: 'reset-op-2', status: 'identity_unconfirmed', stage: 'reset_password_requested', errorCode: 'unknown', updatedAt: '2026-11-16T02:00:00Z', credentialAvailable: false, credentialState: 'unavailable', credentialRecipient: { id: 'teacher', name: '负责老师' }, expiresAt: null, allowedActions: { retry: false, reconcile: true, stop: false, regenerateExpiredMaterial: false } }] };
const props = { batchId: 'batch-a', token: 'token', workspaceId: 'space-a', actorName: '负责老师', writable: true, tasks: [], recovery: null, recoveryId: '', lookupError: null,
  onBusyChange: vi.fn(), onChanged: vi.fn(), onTaskSelect: vi.fn(), onOpenOperation: vi.fn(), onRevoked: vi.fn() };
async function openCandidates() { fireEvent.click(screen.getByRole('button', { name: '展开凭据恢复' })); await screen.findByText('学员1'); }
beforeEach(() => {
  vi.clearAllMocks(); Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() }); Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false }); mocks.candidates.mockResolvedValue({ items: [candidate(1), { ...candidate(2), eligible: false, reasonCode: 'known_password_changed', reason: '平台已有其它密码变更，禁止覆盖。' }], total: 2, page: 1, pageSize: 500, mode: 'expired_unclaimed', externalPasswordChanges: 'not_observable' });
  mocks.create.mockResolvedValue(recovery); mocks.detail.mockResolvedValue(recovery); mocks.download.mockResolvedValue(new Blob(['xlsx'])); mocks.retry.mockResolvedValue(recovery); mocks.stop.mockResolvedValue(recovery);
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:credential') }); Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() }); vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('R1.2 persistent credential recovery panel', () => {
  it('uses the default expired-unclaimed server scope and freezes only eligible selected identities after impact confirmation', async () => {
    render(<TeachingImportCredentialRecoveryPanel {...props} />); await openCandidates();
    expect(mocks.candidates).toHaveBeenCalledWith(expect.any(String), 'token', 'batch-a', 'expired_unclaimed', expect.objectContaining({ workspaceId: 'space-a', pageSize: 500 }));
    expect((screen.getByRole('checkbox', { name: '恢复学员2的凭据' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '选择全部可恢复项' }));
    fireEvent.click(screen.getByRole('button', { name: '重新生成所选凭据（1）' }));
    expect(screen.getByText('本次准确目标共 1 人，新凭据接收人为负责老师。')).toBeTruthy();
    expect(screen.getAllByText(/将替换当前密码并撤销会话/).length).toBeGreaterThan(0);
    const button = screen.getByRole('button', { name: '确认替换 1 人密码并生成新凭据' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true); fireEvent.click(screen.getByRole('checkbox', { name: '确认替换密码并撤销会话' })); fireEvent.click(button);
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
    expect(mocks.create.mock.calls[0][3]).toEqual({ operationId: expect.any(String), mode: 'expired_unclaimed', confirmPasswordReplacement: true, items: [{ rowId: 'row-1', sourceOperationId: 'source-1', expectedCredentialVersion: 5, expectedIdentityVersion: 8 }] });
    expect(props.onTaskSelect).toHaveBeenCalledWith(recovery.id);
  });
  it('retains one frozen recovery request after transport failure and GET 404', async () => {
    mocks.create.mockRejectedValue(new TypeError('响应丢失')); mocks.detail.mockRejectedValue(new AdminApiError(404, '原任务未查到'));
    render(<TeachingImportCredentialRecoveryPanel {...props} />); await openCandidates(); fireEvent.click(screen.getByRole('button', { name: '选择全部可恢复项' })); fireEvent.click(screen.getByRole('button', { name: '重新生成所选凭据（1）' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '确认替换密码并撤销会话' })); fireEvent.click(screen.getByRole('button', { name: '确认替换 1 人密码并生成新凭据' }));
    await screen.findByRole('button', { name: '核验原恢复任务' }); const original = mocks.create.mock.calls[0][3];
    fireEvent.click(screen.getByRole('button', { name: '重新发送原恢复请求' })); await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(2));
    expect(mocks.create.mock.calls[1][3]).toEqual(original); expect(props.onTaskSelect).toHaveBeenCalledWith(original.operationId);
  });
  it('lets the completed subset be claimed while another reset awaits identity reconciliation', async () => {
    render(<TeachingImportCredentialRecoveryPanel {...props} tasks={[recovery]} recovery={recovery} recoveryId={recovery.id} />);
    await screen.findByRole('table', { name: '凭据恢复逐项结果' });
    expect(screen.getByText(/领取截止/).textContent).toContain('2099');
    fireEvent.click(screen.getByRole('button', { name: '选择已完成可领取项' })); fireEvent.click(screen.getByRole('button', { name: '领取新凭据（1）' }));
    fireEvent.click(screen.getByRole('button', { name: '确认领取 1 人新凭据' }));
    await waitFor(() => expect(mocks.download).toHaveBeenCalledWith(expect.any(String), 'token', 'batch-a', ['reset-op-1'], expect.objectContaining({ workspaceId: 'space-a' })));
    expect(mocks.retry).not.toHaveBeenCalled(); expect(URL.revokeObjectURL).toHaveBeenCalled();
  });
  it('identifies changed rows from a failed atomic claim and refreshes their original state', async () => {
    mocks.download.mockRejectedValue(new AdminApiError(409, '部分所选凭据已变化', { code: 'CREDENTIAL_SELECTION_CHANGED', invalidRowIds: ['row-1'] }));
    render(<TeachingImportCredentialRecoveryPanel {...props} tasks={[recovery]} recovery={recovery} recoveryId={recovery.id} />);
    await screen.findByRole('table', { name: '凭据恢复逐项结果' }); fireEvent.click(screen.getByRole('button', { name: '选择已完成可领取项' })); fireEvent.click(screen.getByRole('button', { name: '领取新凭据（1）' })); fireEvent.click(screen.getByRole('button', { name: '确认领取 1 人新凭据' }));
    await screen.findByText('以下学员状态已变化，请刷新后重新选择：学员1'); expect(props.onChanged).toHaveBeenCalled(); expect(mocks.download).toHaveBeenCalledTimes(1);
  });
  it('offers a separate lost-delivery regeneration flow and performs no row polling', async () => {
    render(<TeachingImportCredentialRecoveryPanel {...props} />); await openCandidates();
    fireEvent.keyDown(screen.getByRole('combobox', { name: '凭据恢复范围' }), { key: 'ArrowDown' }); fireEvent.click(await screen.findByRole('option', { name: '已领取，但未取得文件' }));
    await waitFor(() => expect(mocks.candidates).toHaveBeenLastCalledWith(expect.any(String), 'token', 'batch-a', 'delivery_lost', expect.any(Object)));
    expect(screen.getByRole('button', { name: '未取得文件，重新生成所选凭据（0）' })).toBeTruthy(); expect(mocks.detail).not.toHaveBeenCalled();
    await act(async () => {}); expect(mocks.candidates).toHaveBeenCalledTimes(2);
  });
  it.each(['stop', 'regenerate_material'] as const)('confirms only eligible original task targets before %s', async action => {
    const pending = { ...recovery, allowedActions: { retry: true, stop: true, regenerateExpiredMaterial: true }, items: recovery.items.map((row, index) => index ? row : { ...row, status: 'pending', stage: 'awaiting_validation', credentialAvailable: false, allowedActions: { retry: true, reconcile: false, stop: true, regenerateExpiredMaterial: true } }) };
    const view = render(<TeachingImportCredentialRecoveryPanel {...props} tasks={[pending]} recovery={pending} recoveryId={pending.id} />);
    await screen.findByRole('table', { name: '凭据恢复逐项结果' });
    const command = action === 'stop' ? '停止未开始恢复项' : '重新生成过期的待重设材料';
    const title = action === 'stop' ? '停止未开始恢复项' : '重新生成待重设材料';
    const name = action === 'stop' ? '确认停止 1 个未开始恢复项' : '确认更新 1 人材料并继续';
    async function openConfirmation() {
      fireEvent.keyDown(screen.getByRole('button', { name: '更多凭据恢复操作' }), { key: 'ArrowDown' });
      fireEvent.click(await screen.findByRole('menuitem', { name: command }));
      return within(await screen.findByRole('dialog', { name: title }));
    }
    const original = await openConfirmation();
    expect(original.getByText('学员1')).toBeTruthy();
    expect(original.queryByText('学员2')).toBeNull();
    expect(original.getByRole('button', { name })).toHaveProperty('disabled', true);
    const other = { ...pending, id: 'newer-task' };
    view.rerender(<TeachingImportCredentialRecoveryPanel {...props} tasks={[other, pending]} recovery={other} recoveryId={other.id} />);
    expect(screen.queryByRole('dialog', { name: title })).toBeNull();
    expect(mocks.stop).not.toHaveBeenCalled();
    expect(mocks.retry).not.toHaveBeenCalled();
    view.rerender(<TeachingImportCredentialRecoveryPanel {...props} tasks={[other, pending]} recovery={pending} recoveryId={pending.id} />);
    const reopened = await openConfirmation();
    fireEvent.click(reopened.getByRole('checkbox', { name: '确认恢复任务处置影响' }));
    fireEvent.click(reopened.getByRole('button', { name }));
    if (action === 'stop') await waitFor(() => expect(mocks.stop).toHaveBeenCalledWith(expect.any(String), 'token', 'batch-a', pending.id, expect.objectContaining({ workspaceId: 'space-a' })));
    else await waitFor(() => expect(mocks.retry).toHaveBeenCalledWith(expect.any(String), 'token', 'batch-a', pending.id, expect.objectContaining({ workspaceId: 'space-a', regenerateExpiredMaterial: true })));
  });

  it('clears a pending claim on task switch and requires a fresh selection', async () => {
    const view = render(<TeachingImportCredentialRecoveryPanel {...props} tasks={[recovery]} recovery={recovery} recoveryId={recovery.id} />);
    await screen.findByRole('table', { name: '凭据恢复逐项结果' }); fireEvent.click(screen.getByRole('button', { name: '选择已完成可领取项' })); fireEvent.click(screen.getByRole('button', { name: '领取新凭据（1）' }));
    const newer = { ...recovery, id: 'newer-task', items: recovery.items.map(row => ({ ...row, operationId: `new-${row.operationId}` })) };
    view.rerender(<TeachingImportCredentialRecoveryPanel {...props} tasks={[newer, recovery]} recovery={newer} recoveryId={newer.id} />);
    expect(screen.queryByRole('dialog', { name: '领取本次新凭据' })).toBeNull();
    expect(screen.getByRole('button', { name: '领取新凭据（0）' })).toHaveProperty('disabled', true);
    expect(mocks.download).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '选择已完成可领取项' }));
    fireEvent.click(screen.getByRole('button', { name: '领取新凭据（1）' }));
    const claim = within(await screen.findByRole('dialog', { name: '领取本次新凭据' }));
    fireEvent.click(claim.getByRole('button', { name: '确认领取 1 人新凭据' }));
    await waitFor(() => expect(mocks.download).toHaveBeenCalledWith(expect.any(String), 'token', 'batch-a',
      ['new-reset-op-1'], expect.objectContaining({ workspaceId: 'space-a' })));
    expect(mocks.download).toHaveBeenCalledTimes(1);
  });

  it('removes task actions and an open claim confirmation when its detail can no longer be queried', async () => {
    const view = render(<TeachingImportCredentialRecoveryPanel {...props} tasks={[recovery]} recovery={recovery} recoveryId={recovery.id} />);
    await screen.findByRole('table', { name: '凭据恢复逐项结果' }); fireEvent.click(screen.getByRole('button', { name: '选择已完成可领取项' })); fireEvent.click(screen.getByRole('button', { name: '领取新凭据（1）' }));
    expect(screen.getByRole('dialog', { name: '领取本次新凭据' })).toBeTruthy();
    view.rerender(<TeachingImportCredentialRecoveryPanel {...props} tasks={[recovery]} recovery={null} recoveryId={recovery.id} lookupError="恢复状态暂时无法查询" />);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((screen.getByRole('button', { name: '更多凭据恢复操作' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '重新查询原恢复任务' })); expect(props.onChanged).toHaveBeenCalled(); expect(mocks.download).not.toHaveBeenCalled();
  });

});
