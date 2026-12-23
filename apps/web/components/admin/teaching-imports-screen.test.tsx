import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApiError } from '@/lib/admin-api';
import type { TeachingImportDetail } from '@/lib/teaching-api';
const mocks = vi.hoisted(() => ({ confirm: vi.fn(), detail: vi.fn(), list: vi.fn(), update: vi.fn(), download: vi.fn(), passwordRead: vi.fn(), classes: vi.fn(), preview: vi.fn(), push: vi.fn(), replace: vi.fn(),
  recoveryCandidates: vi.fn(), recoveryList: vi.fn(), recoveryDetail: vi.fn(), legacyList: vi.fn(), legacyDetail: vi.fn(), legacyReconcile: vi.fn(), state: { source: 'teacher:space-a', denied: false, admin: true } }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(window.location.search), useRouter: () => ({ push: mocks.push, replace: mocks.replace }) }));
vi.mock('./use-admin-session', () => ({ useAdminSession: () => ({ token: 'token', isReady: true }) }));
vi.mock('./teaching-workspace-scope', () => ({ teachingErrorMessage: (value: string) => value, useTeachingWorkspaceScope: () => ({ source: mocks.state.source,
  session: { token: 'token' }, workspace: { id: 'space-a', isReadOnly: false }, profile: { id: 'teacher', isPlatformManager: true }, canLoad: !mocks.state.denied, writableWorkspace: !mocks.state.denied,
  isPlatformAdmin: mocks.state.admin, isCurrent: () => true }) }));
vi.mock('@/lib/teaching-api', async original => ({ ...await original<typeof import('@/lib/teaching-api')>(), confirmTeachingImport: mocks.confirm,
  fetchTeachingImport: mocks.detail, fetchTeachingImports: mocks.list, updateTeachingImport: mocks.update, downloadTeachingImport: mocks.download, readTeachingImportPasswords: mocks.passwordRead,
  fetchTeachingCredentialRecoveryCandidates: mocks.recoveryCandidates, fetchTeachingCredentialRecoveries: mocks.recoveryList, fetchTeachingCredentialRecovery: mocks.recoveryDetail, fetchTeachingClasses: mocks.classes, previewSingleClassImport: mocks.preview, fetchLegacyTeachingImports: mocks.legacyList, fetchLegacyTeachingImport: mocks.legacyDetail, reconcileLegacyTeachingImport: mocks.legacyReconcile }));
import { TeachingImportScreen } from './teaching-import-screen';
import { TeachingImportDetailScreen, TeachingImportsScreen } from './teaching-imports-screen';
const target = { id: 'class-a', name: '中文班', code: 'CLASS-A', expiresAt: '2099-12-31T00:00:00Z', lifecycleVersion: 7, cloudWorkspaceId: 'space-a', teacherIds: [] };
const batch: TeachingImportDetail = { id: 'batch-a', identityVersion: 2, class: target, actorUserId: 'teacher', initiator: { id: 'teacher', name: '原提交老师' }, confirmationState: 'accepted', confirmationErrorCode: null, confirmationLeaseExpiresAt: null, confirmationRequest: null, credentialRecoveryAllowed: false, createdAt: '2026-11-16T00:00:00Z', confirmedAt: '2026-11-16T00:00:00Z', stoppedAt: null, revision: 4, status: 'needs_attention',
  summary: { total: 3, created: 1, skipped: 1, pending: 0, running: 0, failed: 1, unknown: 0, stopped: 0, credentialAvailable: 1 }, allowedActions: { retry: true, stop: true, claimCredentials: true }, total: 3, page: 1, pageSize: 25,
  items: [{ id: 'row-a', lineNumber: 2, username: '已建学员', normalizedUsername: '已建学员', passwordSource: 'custom', action: 'create', status: 'completed', errorCode: null, message: '创建完成', userId: 'user-a', operationId: 'op-a', deliveryOperationId: 'op-a', credentialExpiresAt: null, stage: 'completed', updatedAt: '2026-11-16T00:00:00Z', credentialRecipient: { id: 'teacher', name: '原提交老师' }, credentialAvailable: true, credentialState: 'available', allowedActions: { retry: false, reconcile: false, renewCredential: false, resetPassword: true }, reconciliation: null }] };
class Reader {
  result = 'data:text/csv;base64,b3JpZ2luYWw='; onload: (() => void) | null = null; onerror = null;
  abort = vi.fn(); readAsDataURL() { this.onload?.(); }
}
async function preflight() {
  render(<TeachingImportScreen />);
  await screen.findByText('中文班');
  fireEvent.change(screen.getByLabelText('导入学员文件'), { target: { files: [new File(['original'], '原名单.csv', { type: 'text/csv' })] } });
  fireEvent.click(screen.getByRole('button', { name: '预检导入' }));
  await screen.findByText('待建学员');
}
beforeEach(() => {
  vi.clearAllMocks(); sessionStorage.clear(); mocks.state.source = 'teacher:space-a'; mocks.state.denied = false; mocks.state.admin = true;
  window.history.replaceState(null, '', '/admin/teaching/imports/new?classId=class-a&returnTo=%2Fadmin%2Fteaching%2Flearners%3Fpage%3D2');
  mocks.classes.mockResolvedValue([target]); mocks.detail.mockResolvedValue(batch); mocks.list.mockResolvedValue({ items: [batch], total: 26, page: 1, pageSize: 25 }); mocks.update.mockResolvedValue(batch); mocks.confirm.mockResolvedValue(batch); mocks.download.mockResolvedValue(new Blob(['binary'])); mocks.recoveryCandidates.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 500, mode: 'expired_unclaimed', externalPasswordChanges: 'not_observable' });
  mocks.preview.mockResolvedValue({ templateVersion: 1, class: target, summary: { total: 4, create: 2, conflict: 1, skip: 1, pending: 1, review: 0, invalid: 0 }, rows: [
    { lineNumber: 2, username: '待建学员', passwordSource: 'random', action: 'create', outcome: 'create', issues: [] },
    { lineNumber: 3, username: '取消新建', passwordSource: 'custom', action: 'create', outcome: 'create', issues: [] },
    { lineNumber: 4, username: '原有学员', passwordSource: 'custom', action: 'skip', outcome: 'already_enrolled', issues: [{ code: 'ALREADY_ENROLLED', message: '保留原账号与密码' }] },
    { lineNumber: 5, username: '仍在途学员', passwordSource: 'random', action: 'conflict', outcome: 'pending', issues: [{ code: 'PENDING_OPERATION', message: '请核验原开通' }] },
  ] });
  vi.stubGlobal('FileReader', Reader);
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:controlled') });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('R1.2 durable import pages', () => {
  it('freezes selected creates and explicit skips and navigates only after durable acceptance', async () => {
    await preflight();
    expect((screen.getByRole('button', { name: '确认创建学员' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('checkbox', { name: '新建第 4 行' }) as HTMLButtonElement).disabled).toBe(true);
    const table = within(screen.getByRole('table', { name: '学员导入预检' }));
    expect(table.getByText('已在本班')).toBeTruthy();
    expect(table.getByText('原开通待处理')).toBeTruthy();
    expect((table.getByRole('checkbox', { name: '新建第 5 行' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: '新建第 3 行' }));
    expect(screen.getByLabelText('确认导入摘要').textContent).toBe('已在本班 1 人，将创建 1 人，其余 2 行本次不创建');
    fireEvent.click(screen.getByRole('checkbox', { name: '确认创建与跳过名单' }));
    fireEvent.click(screen.getByRole('button', { name: '确认创建学员' }));
    await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith(expect.stringContaining('/admin/teaching/imports/batch-a?')));
    expect(mocks.confirm.mock.calls[0][3]).toEqual({ operationId: expect.any(String), expectedVersion: 7, filename: '原名单.csv', contentBase64: 'b3JpZ2luYWw=', createLineNumbers: [2], skipLineNumbers: [3, 4, 5] });
    expect(sessionStorage.getItem('teaching-imports:teacher:space-a')).not.toContain('b3JpZ2luYWw=');
  });
  it('explains when the whole sheet is enrolled and offers no submission', async () => {
    mocks.preview.mockResolvedValueOnce({ templateVersion: 1, class: target, summary: { total: 40, create: 0, conflict: 0, skip: 40, pending: 0, review: 0, invalid: 0 },
      rows: Array.from({ length: 40 }, (_, index) => ({ lineNumber: index + 2, username: `已在班${index}`, passwordSource: 'random', action: 'skip', outcome: 'already_enrolled', issues: [] })) });
    render(<TeachingImportScreen />); await screen.findByText('中文班');
    fireEvent.change(screen.getByLabelText('导入学员文件'), { target: { files: [new File(['original'], '原名单.csv')] } });
    fireEvent.click(screen.getByRole('button', { name: '预检导入' }));
    expect(await screen.findByText('40 人已在本班，无需创建')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '确认创建学员' })).toBeNull();
    expect(mocks.confirm).not.toHaveBeenCalled();
  });
  it('keeps one original operation and immutable request across network failure and GET 404', async () => {
    mocks.confirm.mockRejectedValue(new TypeError('断网')); mocks.detail.mockRejectedValue(new AdminApiError(404, '未查询到'));
    await preflight(); fireEvent.click(screen.getByRole('checkbox', { name: '确认创建与跳过名单' })); fireEvent.click(screen.getByRole('button', { name: '确认创建学员' }));
    await screen.findByRole('button', { name: '核验原批次' });
    const original = mocks.confirm.mock.calls[0][3];
    fireEvent.click(screen.getByRole('button', { name: '核验原批次' }));
    await waitFor(() => expect(mocks.detail).toHaveBeenCalledTimes(2));
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '重新发送原请求' }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(2));
    expect(mocks.confirm.mock.calls[1][3]).toEqual(original);
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(JSON.parse(sessionStorage.getItem('teaching-imports:teacher:space-a')!)).toEqual([{ operationId: original.operationId, classId: 'class-a' }]);
  });
  it('stops only after impact confirmation and retries with the batch revision', async () => {
    render(<TeachingImportDetailScreen batchId="batch-a" />); await screen.findByText('已建学员');
    fireEvent.click(screen.getByRole('button', { name: '停止未开始项' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText(/已创建的账号不受影响/)).toBeTruthy(); expect(mocks.update).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: '确认停止未开始项' }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith(expect.any(String), 'token', 'batch-a', 'stop', 4, expect.any(Object)));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '只重试未完成项' }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith(expect.any(String), 'token', 'batch-a', 'retry', 4, expect.any(Object)));
  });
  it('repeats optional password downloads for the exact selection independently of ordinary results', async () => {
    render(<TeachingImportDetailScreen batchId="batch-a" />); await screen.findByText('已建学员');
    expect(screen.queryByRole('button', { name: '下载账号密码' })).toBeNull();
    expect(screen.queryByRole('button', { name: /查看账号密码/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '下载普通结果' }));
    await waitFor(() => expect(mocks.download).toHaveBeenCalledWith(expect.any(String), 'token', 'batch-a', null, expect.any(Object)));
    await waitFor(() => expect((screen.getByRole('checkbox', { name: '选择第 2 行账号密码' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('checkbox', { name: '选择第 2 行账号密码' }));
    fireEvent.click(screen.getByRole('button', { name: '下载账号密码' }));
    await waitFor(() => expect(mocks.download).toHaveBeenLastCalledWith(expect.any(String), 'token', 'batch-a', ['op-a'], expect.any(Object)));
    expect(URL.revokeObjectURL).toHaveBeenCalled();
    await waitFor(() => expect((screen.getByRole('button', { name: '下载账号密码' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '下载账号密码' }));
    await waitFor(() => expect(mocks.download).toHaveBeenCalledTimes(3));
    expect(mocks.download.mock.calls[2][3]).toEqual(['op-a']);
    const selected = await screen.findByRole('checkbox', { name: '选择第 2 行账号密码' });
    expect(selected.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(selected);
    expect(screen.queryByRole('button', { name: '下载账号密码' })).toBeNull();
  });
  it('clears old results immediately when identity and authorization context changes', async () => {
    const view = render(<TeachingImportDetailScreen batchId="batch-a" />); await screen.findByText('已建学员');
    const old = mocks.detail.mock.calls[0][3].signal as AbortSignal;
    mocks.state.source = 'revoked'; mocks.state.denied = true; view.rerender(<TeachingImportDetailScreen batchId="batch-a" />);
    expect(old.aborted).toBe(true); expect(screen.queryByText('已建学员')).toBeNull();
    await act(async () => {}); expect(mocks.detail).toHaveBeenCalledTimes(1);
  });
  it('polls one batch request for all rows and cancels polling on exit', async () => {
    vi.useFakeTimers();
    try {
      mocks.detail.mockResolvedValue({ ...batch, status: 'running', summary: { ...batch.summary, pending: 2 } });
      const view = render(<TeachingImportDetailScreen batchId="batch-a" />);
      await act(async () => {});
      expect(mocks.detail).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(mocks.detail).toHaveBeenCalledTimes(2);
      view.unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      expect(mocks.detail).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });
  it('ignores a late confirmation after an authorization context change', async () => {
    let complete!: (value: TeachingImportDetail) => void;
    mocks.confirm.mockReturnValue(new Promise(resolve => { complete = resolve; }));
    const view = render(<TeachingImportScreen />); await screen.findByText('中文班');
    fireEvent.change(screen.getByLabelText('导入学员文件'), { target: { files: [new File(['original'], '原名单.csv')] } });
    fireEvent.click(screen.getByRole('button', { name: '预检导入' })); await screen.findByText('待建学员');
    fireEvent.click(screen.getByRole('checkbox', { name: '确认创建与跳过名单' })); fireEvent.click(screen.getByRole('button', { name: '确认创建学员' }));
    const signal = mocks.confirm.mock.calls[0][4].signal as AbortSignal;
    mocks.state.source = 'different-identity'; view.rerender(<TeachingImportScreen />);
    expect(signal.aborted).toBe(true);
    await act(async () => complete(batch));
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(screen.queryByText('待建学员')).toBeNull();
  });

  it('retains the precise selection after download failure and retries reading without resetting any account', async () => {
    mocks.download.mockRejectedValueOnce(new TypeError('下载失败，请重试读取。')).mockResolvedValueOnce(new Blob(['binary']));
    render(<TeachingImportDetailScreen batchId="batch-a" />); await screen.findByText('已建学员');
    fireEvent.click(screen.getByRole('checkbox', { name: '选择第 2 行账号密码' }));
    fireEvent.click(screen.getByRole('button', { name: '下载账号密码' }));
    await screen.findByText('下载失败，请重试读取。');
    expect(screen.getByRole('checkbox', { name: '选择第 2 行账号密码' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: '下载账号密码' }));
    await waitFor(() => expect(mocks.download).toHaveBeenCalledTimes(2));
    expect(mocks.download.mock.calls[1][3]).toEqual(['op-a']);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('reads currently authorized learners even when another teacher originally set the passwords', async () => {
    const password = crypto.randomUUID();
    mocks.detail.mockResolvedValue({ ...batch, allowedActions: { ...batch.allowedActions, viewPasswords: true, claimCredentials: false },
      items: batch.items.map(row => ({ ...row, credentialAvailable: true, credentialState: 'available', credentialRecipient: { id: 'another-teacher', name: '其他老师' } })) });
    mocks.passwordRead.mockResolvedValue({ items: [{ operationId: 'op-a', userId: 'user-a', username: '已建学员', password, passwordSetAt: null, passwordMeaning: 'platform_last_set' }] });
    render(<TeachingImportDetailScreen batchId="batch-a" />); await screen.findByText('可查看密码');
    expect(screen.getByLabelText('导入进度摘要').textContent).toContain('提交人 原提交老师');
    expect(screen.getByRole('table', { name: '导入逐行结果' }).querySelectorAll('thead th')).toHaveLength(6);
    expect(screen.queryByText(/接收人|仅其他老师/)).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: '选择第 2 行账号密码' }));
    fireEvent.click(screen.getByRole('button', { name: '查看账号密码（1）' }));
    await screen.findByDisplayValue(password);
    expect(mocks.passwordRead).toHaveBeenCalledWith(expect.any(String), 'token', 'batch-a', ['op-a'], expect.objectContaining({ workspaceId: 'space-a' }));
  });
  it('provides the administrator legacy path with immutable recorded subject and explicit issuer confirmation', async () => {
    const row = { batchId: 'old-batch', operationKey: 'old-op', lineNumber: 2, username: '原学员', class: { id: 'class-a', name: '中文班', code: 'CLASS-A' }, status: 'pending', errorCode: null, platformUserId: 'stable-old-user', externalSubject: 'recorded-subject', phase: 'identity_created', issuer: 'http://local-keycloak/realms/training', expectedSnapshot: 'original-snapshot', blockedReason: null, operationId: null, allowedActions: { reconcile: true } };
    mocks.legacyList.mockResolvedValue({ items: [row], total: 26, page: 2, pageSize: 25 }); mocks.legacyDetail.mockResolvedValue(row); mocks.legacyReconcile.mockResolvedValue({ ...row, status: 'completed', allowedActions: { reconcile: false } });
    window.history.replaceState(null, '', '/admin/teaching/imports?view=legacy&page=2&classId=class-a');
    render(<TeachingImportsScreen />); await screen.findByText('原学员');
    expect(mocks.legacyList.mock.calls[0][2]).toMatchObject({ classId: 'class-a', page: 2, pageSize: 25, workspaceId: 'space-a' });
    fireEvent.click(screen.getByRole('button', { name: '核验记录' }));
    await screen.findByRole('dialog', { name: '核验历史导入身份' });
    expect((screen.getByRole('textbox', { name: '历史原身份编号' }) as HTMLInputElement).readOnly).toBe(true);
    expect(screen.getByText(row.issuer)).toBeTruthy();
    const confirm = screen.getByRole('button', { name: '确认核验并继续原记录' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true); fireEvent.click(screen.getByRole('checkbox', { name: '确认历史原身份与发行方' })); fireEvent.click(confirm);
    await waitFor(() => expect(mocks.legacyReconcile).toHaveBeenCalledWith(expect.any(String), 'token', row.batchId, row.operationKey, { expectedSnapshot: row.expectedSnapshot, subject: row.externalSubject, issuer: row.issuer }, expect.objectContaining({ workspaceId: 'space-a' })));
    expect(mocks.confirm).not.toHaveBeenCalled();
  });
  it('keeps unproven legacy identity blocked and hides the legacy entry from teachers', async () => {
    const row = { batchId: 'v0-batch', operationKey: 'old-op', lineNumber: 2, username: '旧学员', class: null, status: 'failed', errorCode: 'legacy', platformUserId: null, externalSubject: null, phase: null, issuer: 'local-issuer', expectedSnapshot: 'snapshot', blockedReason: '缺少可证明的稳定学员 ID', operationId: null, allowedActions: { reconcile: false } };
    mocks.legacyList.mockResolvedValue({ items: [row], total: 1, page: 1, pageSize: 25 }); mocks.legacyDetail.mockResolvedValue(row);
    window.history.replaceState(null, '', '/admin/teaching/imports?view=legacy');
    const view = render(<TeachingImportsScreen />); await screen.findByText('旧学员'); fireEvent.click(screen.getByRole('button', { name: '核验记录' }));
    await screen.findByRole('dialog'); expect((screen.getByRole('button', { name: '确认核验并继续原记录' }) as HTMLButtonElement).disabled).toBe(true);
    mocks.state.admin = false; mocks.state.source = 'teacher-only'; view.rerender(<TeachingImportsScreen />);
    await screen.findByRole('table', { name: '学员导入记录' }); expect(screen.queryByRole('button', { name: '历史待核验' })).toBeNull(); expect(screen.queryByRole('dialog')).toBeNull();
    expect(mocks.legacyReconcile).not.toHaveBeenCalled(); expect(mocks.legacyList).toHaveBeenCalledTimes(1);
  });

  it('shows only password availability for a completed creation and preserves other meaningful row reasons', async () => {
    const created = batch.items[0];
    mocks.detail.mockResolvedValue({ ...batch, items: [
      { ...created, message: '学员账号已创建。' },
      { ...created, id: 'failed', lineNumber: 3, status: 'failed', message: '用户名已存在，未创建。' },
      { ...created, id: 'unknown', lineNumber: 4, status: 'identity_unconfirmed', message: '目录结果尚待核验。' },
      { ...created, id: 'skipped', lineNumber: 5, action: 'skip', status: 'skipped', message: '已按确认跳过。' },
      { ...created, id: 'reused', lineNumber: 6, action: 'reuse', status: 'completed', message: '已复用原学员身份。' },
    ] });
    render(<TeachingImportDetailScreen batchId="batch-a" />);
    await screen.findByText('已复用原学员身份。');
    expect(screen.queryByText('学员账号已创建。')).toBeNull();
    expect(screen.getByText('用户名已存在，未创建。')).toBeTruthy();
    expect(screen.getByText('目录结果尚待核验。')).toBeTruthy();
    expect(screen.getByText('已按确认跳过。')).toBeTruthy();
    expect(screen.getAllByText('可查看密码').length).toBeGreaterThan(0);
  });

  it('reads only selected operation ids and clears the password view when selection changes', async () => {
    const password = crypto.randomUUID();
    mocks.passwordRead.mockResolvedValue({ items: [{ operationId: 'op-a', userId: 'user-a', username: '已建学员', password, passwordSetAt: null, passwordMeaning: 'platform_last_set' }] });
    render(<TeachingImportDetailScreen batchId="batch-a" />); await screen.findByText('已建学员');
    fireEvent.click(screen.getByRole('checkbox', { name: '选择第 2 行账号密码' }));
    fireEvent.click(screen.getByRole('button', { name: '查看账号密码（1）' }));
    await screen.findByDisplayValue(password);
    expect(mocks.passwordRead).toHaveBeenCalledWith(expect.any(String), 'token', 'batch-a', ['op-a'], expect.objectContaining({ workspaceId: 'space-a' }));
    const signal = mocks.passwordRead.mock.calls[0][4].signal as AbortSignal;
    fireEvent.click(screen.getByRole('checkbox', { name: '选择第 2 行账号密码' }));
    expect(signal.aborted).toBe(true);
    expect(screen.queryByDisplayValue(password)).toBeNull();
    expect(mocks.update).not.toHaveBeenCalled();
  });
});

describe('UI04 retained import read states', () => {
  const legacyRow = { batchId: 'old-batch', operationKey: 'old-op', lineNumber: 2, username: '原学员', class: { id: 'class-a', name: '中文班', code: 'CLASS-A' }, status: 'pending', errorCode: null, platformUserId: 'stable-old-user', externalSubject: 'recorded-subject', phase: 'identity_created', issuer: 'local-issuer', expectedSnapshot: 'original-snapshot', blockedReason: null, operationId: null, allowedActions: { reconcile: true } };

  it('preserves the import when only the independent password-download permission is refused', async () => {
    mocks.download.mockRejectedValueOnce(new AdminApiError(403, '没有密码读取权限', { code: 'PASSWORD_READ_FORBIDDEN' }));
    render(<TeachingImportDetailScreen batchId="batch-a" />); await screen.findByText('已建学员');
    fireEvent.click(screen.getByRole('checkbox', { name: '选择第 2 行账号密码' }));
    fireEvent.click(screen.getByRole('button', { name: '下载账号密码' }));
    await screen.findByText('没有密码读取权限');
    await screen.findByText('已建学员');
    expect(screen.getByRole('checkbox', { name: '选择第 2 行账号密码' }).getAttribute('aria-checked')).toBe('true');
    expect((screen.getByRole('button', { name: '只重试未完成项' }) as HTMLButtonElement).disabled).toBe(false);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('clears the import if the password reader proves that the target is no longer visible', async () => {
    mocks.passwordRead.mockRejectedValueOnce(new AdminApiError(403, '目标不在当前班级'));
    render(<TeachingImportDetailScreen batchId="batch-a" />); await screen.findByText('已建学员');
    fireEvent.click(screen.getByRole('checkbox', { name: '选择第 2 行账号密码' }));
    fireEvent.click(screen.getByRole('button', { name: '查看账号密码（1）' }));
    await screen.findByText(/目标不在当前班级/);
    expect(screen.queryByText('已建学员')).toBeNull();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(mocks.detail).toHaveBeenCalledTimes(1);
  });
});
