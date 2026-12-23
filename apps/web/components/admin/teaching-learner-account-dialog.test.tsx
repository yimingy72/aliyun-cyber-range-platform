import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApiError } from '@/lib/admin-api';
import type { ManagedLearner, TeachingLearnerAccountActions, TeachingLearnerOperation } from '@/lib/teaching-api';

const mocks = vi.hoisted(() => ({ actions: vi.fn(), status: vi.fn(), reset: vi.fn(), remove: vi.fn(), operation: vi.fn(), retry: vi.fn(), reconcile: vi.fn(), claim: vi.fn() }));
vi.mock('@/lib/teaching-api', async original => ({ ...await original<typeof import('@/lib/teaching-api')>(),
  fetchTeachingLearnerAccountActions: mocks.actions, updateTeachingLearnerAccountStatus: mocks.status,
  resetTeachingLearnerPassword: mocks.reset, deleteTeachingLearnerAccount: mocks.remove,
  fetchTeachingLearnerOperation: mocks.operation, retryTeachingLearnerOperation: mocks.retry,
  reconcileTeachingLearnerOperation: mocks.reconcile, claimTeachingLearnerCredential: mocks.claim,
}));
import { TeachingLearnerAccountButtons, TeachingLearnerAccountDialog } from './teaching-learner-account-dialog';

const actions: TeachingLearnerAccountActions = { identityVersion: 7, allowedActions: { disable: true, enable: false, resetPassword: true, delete: true },
  blockedReason: null, deleteImpact: { loginAccount: 'delete', history: 'retained', activities: null, environments: null, resourceRecovery: 'not_integrated' } };
const learner: ManagedLearner = { id: 'stable-user', username: '中文学员', displayName: null, studentNo: null, status: 'active', accountActions: actions, classes: [{ id: 'class-a', name: '安全一班' }] };
const receipt: TeachingLearnerOperation = { id: 'original-operation', operationId: 'original-operation', userId: learner.id, type: 'learner_status', state: 'completed', status: 'completed', stage: 'completed', errorCode: null,
  message: '账号已禁用。', credentialAvailable: false, allowedActions: { retry: false, reconcile: false, claimCredential: false } };
const props = { learner, action: 'disable' as const, actorId: 'teacher', token: 'teacher-token', workspaceId: 'space-a', isPlatformAdmin: false, onClose: vi.fn(), onChanged: vi.fn() };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.actions.mockResolvedValue(actions); mocks.status.mockResolvedValue(receipt); mocks.operation.mockResolvedValue(receipt);
  mocks.remove.mockResolvedValue({ ...receipt, type: 'learner_delete', accountDeletedAt: '2026-11-15T12:00:00Z', message: '登录账号已删除。', effects: { loginAccount: 'deleted', enrollment: 'closed', history: 'retained', activities: null, environments: null, resourceRecovery: 'not_integrated' } });
  mocks.reset.mockResolvedValue({ ...receipt, type: 'learner_password', message: '密码已重置。', credentialAvailable: true, allowedActions: { ...receipt.allowedActions, claimCredential: true } });
  mocks.claim.mockResolvedValue({ operationId: receipt.id, userId: learner.id, username: learner.username, classId: 'class-a', className: '安全一班', classCode: 'CLASS-A', password: 'NewSecret!234', expiresAt: '2099-01-01T00:00:00Z' });
});
afterEach(() => { cleanup(); window.sessionStorage.clear(); });

describe('R0.4 scoped learner account actions', () => {
  it('shows operation actors while honoring the server-denied password read action', () => {
    const initiator = { id: 'actor-teacher-id', displayName: '本班老师', loginUsername: 'teacher-login' };
    const recovery = { id: 'actor-admin-id', displayName: '恢复管理员', loginUsername: 'admin-login' };
    render(<TeachingLearnerAccountDialog {...props} initialOperation={{ ...receipt, type: 'learner_password',
      actors: { initiator, recovery, credentialRecipient: recovery },
      credentialDelivery: { status: 'available', claimedAt: null, expiresAt: '2099-12-31T10:00:00Z', claimant: null },
      allowedActions: { retry: false, reconcile: false, claimCredential: false } }} />);
    const attribution = screen.getByLabelText('账号操作归属');
    const attributionText = attribution.textContent?.replace(/\s+/g, '');
    expect(attributionText).toContain('发起人本班老师');
    expect(attributionText).toContain('后续处理恢复管理员');
    expect(screen.queryByRole('button', { name: '查看账号密码' })).toBeNull();
    expect(attributionText).not.toContain('actor-admin-id');
    expect(attributionText).not.toContain('actor-teacher-id');
    expect(screen.queryByRole('button', { name: '领取新凭据' })).toBeNull();
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it('uses the current password-read action for another teacher source without requesting a reset', async () => {
    const source = { id: 'another-teacher', displayName: '其他老师', loginUsername: 'other-teacher' };
    render(<TeachingLearnerAccountDialog {...props} initialOperation={{ ...receipt, type: 'learner_password', credentialAvailable: true,
      actors: { initiator: source, recovery: null, credentialRecipient: source },
      allowedActions: { retry: false, reconcile: false, claimCredential: false, viewPassword: true } }} />);
    await screen.findByDisplayValue('NewSecret!234');
    expect(mocks.claim).toHaveBeenCalledTimes(1);
    expect(mocks.reset).not.toHaveBeenCalled();
    expect(screen.queryByText(/仅.*接收人|由.*领取/)).toBeNull();
  });
  it('honors an explicit current read denial over a compatibility claim action', () => {
    render(<TeachingLearnerAccountDialog {...props} initialOperation={{ ...receipt, type: 'learner_password', credentialAvailable: false,
      allowedActions: { retry: false, reconcile: false, claimCredential: true, viewPassword: false } }} />);
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: '账号密码' })).toBeNull();
  });
  it('renders the server supplied action set and protected-target reason', () => {
    const view = render(<TeachingLearnerAccountButtons learner={learner} onAction={vi.fn()} />);
    expect(screen.getByRole('button', { name: '禁用' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '重置密码' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '删除' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '启用' })).toBeNull();
    view.rerender(<TeachingLearnerAccountButtons learner={{ ...learner, accountActions: { ...actions, allowedActions: { disable: false, enable: false, resetPassword: false, delete: false }, blockedReason: '受保护身份，请联系管理员。' } }} onAction={vi.fn()} />);
    expect(screen.queryByRole('button')).toBeNull(); expect(screen.getByText('受保护身份，请联系管理员。')).toBeTruthy();
  });

  it('confirms the username and current class using a fresh server identity version', async () => {
    mocks.actions.mockResolvedValue({ ...actions, identityVersion: 12 });
    render(<TeachingLearnerAccountDialog {...props} />);
    expect(screen.getByText('中文学员')).toBeTruthy(); expect(screen.getByText('安全一班')).toBeTruthy();
    await waitFor(() => expect((screen.getByRole('button', { name: '确认禁用' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '确认禁用' }));
    await screen.findByText('账号已禁用。');
    expect(mocks.status).toHaveBeenCalledWith(expect.any(String), 'teacher-token', learner.id, expect.objectContaining({ expectedVersion: 12, status: 'disabled', operationId: expect.any(String) }), expect.objectContaining({ workspaceId: 'space-a' }));
    expect(props.onChanged).toHaveBeenCalledWith(receipt);
  });

  it('blocks an action when fresh permissions differ from the list response', async () => {
    mocks.actions.mockResolvedValue({ ...actions, allowedActions: { ...actions.allowedActions, delete: false }, blockedReason: '学员已调出本班。' });
    render(<TeachingLearnerAccountDialog {...props} action="delete" />);
    await screen.findByText('学员已调出本班。');
    expect((screen.getByRole('button', { name: '确认删除' }) as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('looks up the original operation after a submission timeout and never submits it again', async () => {
    mocks.status.mockRejectedValue(new Error('连接超时。'));
    mocks.operation.mockRejectedValueOnce(new AdminApiError(404, '尚未查询到操作。')).mockResolvedValueOnce(receipt);
    render(<TeachingLearnerAccountDialog {...props} />);
    await waitFor(() => expect((screen.getByRole('button', { name: '确认禁用' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '确认禁用' }));
    await screen.findByText('提交结果尚未确认，请核验原操作。');
    expect(screen.queryByRole('button', { name: '确认禁用' })).toBeNull();
    const id = mocks.status.mock.calls[0][3].operationId;
    expect(mocks.operation.mock.calls[0][2]).toBe(id);
    fireEvent.click(screen.getByRole('button', { name: '核验原操作' }));
    await screen.findByText('账号已禁用。');
    expect(mocks.status).toHaveBeenCalledTimes(1); expect(mocks.operation.mock.calls[1][2]).toBe(id);
    const stored = window.sessionStorage.getItem('teaching-learner-operations:teacher:space-a');
    expect(stored).toContain(id); expect(stored).not.toContain(learner.username);
  });

  it('requires a new capability check after a definitive version conflict', async () => {
    mocks.status.mockImplementationOnce((_base, _token, _user, input) => Promise.reject(new AdminApiError(409, '账号版本已变化。', { accepted: false, operationId: input.operationId })));
    mocks.operation.mockRejectedValueOnce(new AdminApiError(404, '操作不存在。'));
    render(<TeachingLearnerAccountDialog {...props} />);
    await waitFor(() => expect((screen.getByRole('button', { name: '确认禁用' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '确认禁用' }));
    await screen.findByText('账号版本已变化。');
    expect((screen.getByRole('button', { name: '确认禁用' }) as HTMLButtonElement).disabled).toBe(true);
    mocks.actions.mockResolvedValueOnce({ ...actions, identityVersion: 13 });
    fireEvent.click(screen.getByRole('button', { name: '重新核验账号' }));
    await waitFor(() => expect((screen.getByRole('button', { name: '确认禁用' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '确认禁用' }));
    await screen.findByText('账号已禁用。');
    expect(mocks.status.mock.calls[1][3].expectedVersion).toBe(13);
    expect(mocks.status.mock.calls[1][3].operationId).not.toBe(mocks.status.mock.calls[0][3].operationId);
  });

  it('keeps new passwords only in the controlled credential view', async () => {
    const view = render(<TeachingLearnerAccountDialog {...props} action="resetPassword" />);
    await waitFor(() => expect((screen.getByRole('button', { name: '确认重置' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.change(screen.getByLabelText('新密码'), { target: { value: 'CustomSecret!234' } });
    fireEvent.click(screen.getByRole('button', { name: '确认重置' }));
    await screen.findByText('密码已重置');
    expect(mocks.reset.mock.calls[0][3].password).toBe('CustomSecret!234');
    expect(screen.queryByLabelText('新密码')).toBeNull();
    expect(window.sessionStorage.getItem('teaching-learner-operations:teacher:space-a')).not.toContain('CustomSecret');
    await screen.findByDisplayValue('NewSecret!234');
    expect(screen.queryByRole('button', { name: '领取新凭据' })).toBeNull();
    expect(screen.queryByRole('button', { name: '下载账号密码' })).toBeNull();
    expect(screen.queryByText('操作编号')).toBeNull();
    view.unmount();
    expect(screen.queryByDisplayValue('NewSecret!234')).toBeNull();
    expect(window.sessionStorage.getItem('teaching-learner-operations:teacher:space-a')).not.toContain('NewSecret');
  });

  it('supports generating a strong random password inline and rejects whitespace-only or control-char custom passwords', async () => {
    render(<TeachingLearnerAccountDialog {...props} action="resetPassword" />);
    await waitFor(() => expect((screen.getByRole('button', { name: '确认重置' }) as HTMLButtonElement).disabled).toBe(false));
    const input = screen.getByLabelText('新密码') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '   ' } });
    expect(screen.getByRole('alert').textContent).toBe('密码不能仅包含空白字符。');
    expect((screen.getByRole('button', { name: '确认重置' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: 'Valid\tPass1!' } });
    expect(screen.getByRole('alert').textContent).toContain('控制字符');
    expect((screen.getByRole('button', { name: '确认重置' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '随机生成' }));
    expect(input.type).toBe('text');
    expect(input.value.length).toBeGreaterThanOrEqual(16);
    expect((screen.getByRole('button', { name: '确认重置' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('returns to fresh confirmation after an explicitly unaccepted preflight 503 and an absent operation', async () => {
    mocks.status.mockImplementationOnce((_base, _token, _user, input) => Promise.reject(new AdminApiError(503, '身份服务暂时不可用，请稍后重试。', { accepted: false, operationId: input.operationId })));
    mocks.operation.mockRejectedValueOnce(new AdminApiError(404, '操作不存在。'));
    render(<TeachingLearnerAccountDialog {...props} />);
    await waitFor(() => expect((screen.getByRole('button', { name: '确认禁用' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '确认禁用' }));
    await screen.findByText('身份服务暂时不可用，请稍后重试。');
    expect(screen.queryByRole('button', { name: '核验原操作' })).toBeNull();
    expect(screen.queryByRole('button', { name: '重新发送原请求' })).toBeNull();
    expect((screen.getByRole('button', { name: '确认禁用' }) as HTMLButtonElement).disabled).toBe(true);
    expect(window.sessionStorage.getItem('teaching-learner-operations:teacher:space-a')).toBe('[]');
    mocks.actions.mockResolvedValueOnce({ ...actions, identityVersion: 8 });
    fireEvent.click(screen.getByRole('button', { name: '重新核验账号' }));
    await waitFor(() => expect((screen.getByRole('button', { name: '确认禁用' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '确认禁用' }));
    await screen.findByText('账号已禁用。');
    expect(mocks.status.mock.calls[1][3].expectedVersion).toBe(8);
    expect(mocks.status.mock.calls[1][3].operationId).not.toBe(mocks.status.mock.calls[0][3].operationId);
  });

  it('resends the original frozen password request with the same operation after a transport failure and 404', async () => {
    mocks.reset.mockRejectedValueOnce(new Error('连接结果未知。')).mockResolvedValueOnce({ ...receipt, type: 'learner_password', message: '原密码请求已完成。', credentialAvailable: true, allowedActions: { ...receipt.allowedActions, viewPassword: true } });
    mocks.operation.mockRejectedValueOnce(new AdminApiError(404, '操作不存在。'));
    render(<TeachingLearnerAccountDialog {...props} action="resetPassword" />);
    await waitFor(() => expect((screen.getByRole('button', { name: '确认重置' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.change(screen.getByLabelText('新密码'), { target: { value: 'OriginalFrozenSecret!234' } });
    fireEvent.click(screen.getByRole('button', { name: '确认重置' }));
    await screen.findByText('提交结果尚未确认，请核验原操作。');
    const originalInput = { ...mocks.reset.mock.calls[0][3] };
    expect((screen.getByLabelText('新密码') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('新密码') as HTMLInputElement).disabled).toBe(true);
    expect(window.sessionStorage.getItem('teaching-learner-operations:teacher:space-a')).not.toContain('OriginalFrozenSecret');
    fireEvent.click(screen.getByRole('button', { name: '重新发送原请求' }));
    await screen.findByText('密码已重置');
    expect(mocks.reset).toHaveBeenCalledTimes(2);
    expect(mocks.reset.mock.calls[1][3]).toEqual(originalInput);
    expect(mocks.reset.mock.calls[1][4].workspaceId).toBe('space-a');
    expect(screen.queryByRole('button', { name: '重新发送原请求' })).toBeNull();
  });

  it('resets with a random password when no custom password is supplied', async () => {
    render(<TeachingLearnerAccountDialog {...props} action="resetPassword" />);
    await waitFor(() => expect((screen.getByRole('button', { name: '确认重置' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '确认重置' }));
    await screen.findByText('密码已重置'); expect(mocks.reset.mock.calls[0][3]).not.toHaveProperty('password');
  });

  it('reports identity deletion separately from unconfirmed resource release', async () => {
    render(<TeachingLearnerAccountDialog {...props} action="delete" />);
    await waitFor(() => expect((screen.getByRole('button', { name: '确认删除' }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByRole('button', { name: '重新核验账号' })).toBeNull();
    expect(screen.getByLabelText('删除账号影响').textContent).toContain('删除后账号不可恢复，历史答卷与成绩保留。');
    expect(screen.getByLabelText('删除账号影响').textContent).not.toContain('待核验');
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await screen.findByText('登录账号已删除。');
    const effects = screen.getByLabelText('账号删除分项结果');
    expect(effects.textContent).toContain('已关闭');
    expect(effects.textContent).toContain('保留');
    expect(effects.textContent).not.toContain('未确认释放');
    expect(effects.textContent).not.toContain('处置结果未核验');
    expect(screen.queryByRole('button', { name: '刷新操作状态' })).toBeNull();
    expect(mocks.remove).toHaveBeenCalledTimes(1); expect(mocks.status).not.toHaveBeenCalled();
  });

  it('clears credentials and management controls when credential access is revoked', async () => {
    mocks.claim.mockRejectedValueOnce(new AdminApiError(403, '当前班级管理权已撤销。'));
    render(<TeachingLearnerAccountDialog {...props} initialOperation={{ ...receipt, type: 'learner_password', credentialAvailable: true, allowedActions: { ...receipt.allowedActions, claimCredential: true } }} />);
    await screen.findByText('当前班级管理权已撤销。');
    expect(screen.queryByRole('button', { name: '领取新凭据' })).toBeNull();
    expect(screen.queryByRole('button', { name: '刷新操作状态' })).toBeNull();
    expect(screen.queryByLabelText('一次性学员凭据')).toBeNull();
  });

  it('aborts and ignores a late credential response when leaving the scoped dialog', async () => {
    let finish!: (value: unknown) => void;
    mocks.claim.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const view = render(<TeachingLearnerAccountDialog {...props} initialOperation={{ ...receipt, allowedActions: { ...receipt.allowedActions, claimCredential: true } }} />);
    const signal = mocks.claim.mock.calls[0][3].signal as AbortSignal;
    view.unmount(); expect(signal.aborted).toBe(true);
    await act(async () => finish({ password: 'LateSecret!234' }));
    expect(screen.queryByText('LateSecret!234')).toBeNull();
  });

  it('reconciles the original identity without accepting a replacement subject', async () => {
    mocks.reconcile.mockResolvedValueOnce(receipt);
    render(<TeachingLearnerAccountDialog {...props} initialOperation={{ ...receipt, state: 'identity_unconfirmed', updatedAt: '2026-11-15T10:00:00Z', allowedActions: { ...receipt.allowedActions, reconcile: true } }} />);
    fireEvent.click(screen.getByRole('button', { name: '核验原身份并继续' }));
    await waitFor(() => expect(mocks.reconcile).toHaveBeenCalledTimes(1));
    expect(mocks.reconcile.mock.calls[0][3]).toEqual({ expectedUpdatedAt: '2026-11-15T10:00:00Z' });
  });

  it.each(['', 'RecoverySecret!234'])('requires explicit replacement confirmation for an unknown original password operation with custom password=%s', async password => {
    mocks.reconcile.mockResolvedValueOnce({ ...receipt, type: 'learner_password', message: '新密码已设置。', credentialAvailable: true,
      allowedActions: { ...receipt.allowedActions, claimCredential: true } });
    render(<TeachingLearnerAccountDialog {...props} initialOperation={{ ...receipt, type: 'learner_password', state: 'identity_unconfirmed',
      stage: 'reset_password_requested', updatedAt: '2026-11-15T10:00:00Z', credentialRecoveryRequired: true,
      allowedActions: { retry: true, reconcile: true, claimCredential: false, regenerateCredential: true } }} />);
    expect(screen.getByText('原密码结果未确认，重新设置将覆盖当前密码。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '重试原操作' })).toBeNull();
    expect(screen.queryByRole('button', { name: '核验原身份并继续' })).toBeNull();
    expect(mocks.reconcile).not.toHaveBeenCalled();
    if (password) fireEvent.change(screen.getByLabelText('学员新密码'), { target: { value: password } });
    fireEvent.click(screen.getByRole('button', { name: '重新生成密码并继续' }));
    await screen.findByText('新密码已设置。');
    expect(mocks.reconcile.mock.calls[0][2]).toBe(receipt.id);
    expect(mocks.reconcile.mock.calls[0][3]).toEqual({ expectedUpdatedAt: '2026-11-15T10:00:00Z', resetExpiredCredential: true,
      ...(password ? { password } : {}) });
    expect(mocks.reconcile.mock.calls[0][4].workspaceId).toBe('space-a');
    expect(screen.queryByLabelText('学员新密码')).toBeNull();
    expect(screen.queryByRole('button', { name: '重新生成密码并继续' })).toBeNull();
    await screen.findByDisplayValue('NewSecret!234');
    expect(window.sessionStorage.getItem('teaching-learner-operations:teacher:space-a') ?? '').not.toContain('Secret');
  });

  it('keeps unknown password replacement unavailable without the server supplied action', () => {
    render(<TeachingLearnerAccountDialog {...props} initialOperation={{ ...receipt, type: 'learner_password', state: 'identity_unconfirmed',
      credentialRecoveryRequired: true, allowedActions: { ...receipt.allowedActions, regenerateCredential: false } }} />);
    expect(screen.getByText('原密码结果未确认，重新设置将覆盖当前密码。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '重新生成密码并继续' })).toBeNull();
    expect(screen.queryByLabelText('学员新密码')).toBeNull();
  });
});


it('requires an administrator to confirm the original subject before reconciling an unknown import creation', async () => {
  const unknown: TeachingLearnerOperation = { ...receipt, type: 'learner_create', state: 'identity_unconfirmed', status: 'identity_unconfirmed', requiresReview: true,
    updatedAt: '2026-11-16T00:00:00Z', reconciliation: { username: 'original-directory-username', subject: null, issuer: 'local-keycloak' }, allowedActions: { retry: false, reconcile: true, claimCredential: false } };
  mocks.reconcile.mockResolvedValue({ ...unknown, state: 'pending', requiresReview: false });
  render(<TeachingLearnerAccountDialog {...props} isPlatformAdmin initialOperation={unknown} />);
  expect(screen.queryByRole('button', { name: '核验原身份并继续' })).toBeNull();
  const submit = screen.getByRole('button', { name: '核验并继续原操作' }) as HTMLButtonElement;
  expect(submit.disabled).toBe(true);
  fireEvent.change(screen.getByRole('textbox', { name: '核验学员身份编号' }), { target: { value: 'confirmed-subject' } });
  expect(submit.disabled).toBe(true);
  fireEvent.click(screen.getByRole('checkbox', { name: '确认原学员身份' })); fireEvent.click(submit);
  await waitFor(() => expect(mocks.reconcile).toHaveBeenCalledWith(expect.any(String), 'teacher-token', unknown.id,
    { subject: 'confirmed-subject', expectedUpdatedAt: unknown.updatedAt }, expect.objectContaining({ workspaceId: 'space-a' })));
  expect(mocks.status).not.toHaveBeenCalled();
});


it.each([true, false])('describes not-started batch reset material separately while preserving true unknown handling, batch=%s', batch => {
  render(<TeachingLearnerAccountDialog {...props} initialOperation={{ ...receipt, type: 'learner_password', state: 'pending',
    stage: batch ? 'awaiting_validation' : 'reset_password_requested', passwordResetBatchId: batch ? 'batch-a' : null,
    credentialRecoveryRequired: true, requiresReview: true, updatedAt: '2026-11-17T00:00:00Z',
    allowedActions: { retry: false, reconcile: false, claimCredential: false, regenerateCredential: batch } }} />);
  if (batch) {
    expect(screen.getByText('本次重置尚未执行，继续时将重新生成密码并替换当前密码。')).toBeTruthy();
    expect(screen.queryByText('原密码结果未确认，重新设置将覆盖当前密码。')).toBeNull();
    expect(screen.queryByText(/请将本页操作编号交给管理员核验/)).toBeNull();
    expect(screen.getByRole('button', { name: '重新生成密码并继续' })).toBeTruthy();
  } else {
    expect(screen.getByText('原密码结果未确认，重新设置将覆盖当前密码。')).toBeTruthy();
    expect(screen.getByText(/请将本页操作编号交给管理员核验/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '刷新操作状态' })).toBeTruthy();
  }
});
