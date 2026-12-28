import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApiError } from '@/lib/admin-api';
import type { TeachingImportDetail } from '@/lib/teaching-api';

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(), detail: vi.fn(), list: vi.fn(), update: vi.fn(), download: vi.fn(),
  passwordRead: vi.fn(), classes: vi.fn(), preview: vi.fn(), push: vi.fn(), replace: vi.fn(),
  legacyList: vi.fn(), legacyDetail: vi.fn(), legacyReconcile: vi.fn(),
  state: { source: 'teacher:space-a', denied: false, admin: true },
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(window.location.search), useRouter: () => ({ push: mocks.push, replace: mocks.replace }) }));
vi.mock('./use-admin-session', () => ({ useAdminSession: () => ({ token: 'token', isReady: true }) }));
vi.mock('./teaching-workspace-scope', () => ({
  teachingErrorMessage: (value: string) => value,
  useTeachingWorkspaceScope: () => ({
    source: mocks.state.source, session: { token: 'token' }, workspace: { id: 'space-a', isReadOnly: false },
    profile: { id: 'teacher', isPlatformManager: true }, canLoad: !mocks.state.denied, writableWorkspace: !mocks.state.denied,
    isPlatformAdmin: mocks.state.admin, isCurrent: () => true,
  }),
}));
vi.mock('@/lib/teaching-api', async original => ({
  ...await original<typeof import('@/lib/teaching-api')>(),
  confirmTeachingImport: mocks.confirm, fetchTeachingImport: mocks.detail, fetchTeachingImports: mocks.list,
  updateTeachingImport: mocks.update, downloadTeachingImport: mocks.download, readTeachingImportPasswords: mocks.passwordRead,
  fetchTeachingClasses: mocks.classes, previewSingleClassImport: mocks.preview,
  fetchLegacyTeachingImports: mocks.legacyList, fetchLegacyTeachingImport: mocks.legacyDetail, reconcileLegacyTeachingImport: mocks.legacyReconcile,
}));
import { TeachingImportScreen } from './teaching-import-screen';
import { TeachingImportDetailScreen } from './teaching-imports-screen';

const target = { id: 'class-a', name: '中文班', code: 'CLASS-A', expiresAt: '2099-12-31T00:00:00Z', lifecycleVersion: 7, cloudWorkspaceId: 'space-a', teacherIds: [] };
const batch: TeachingImportDetail = {
  id: 'batch-a', identityVersion: 2, class: target, actorUserId: 'teacher', initiator: { id: 'teacher', name: '原提交老师' },
  confirmationState: 'accepted', confirmationErrorCode: null, confirmationLeaseExpiresAt: null, confirmationRequest: null,
  credentialRecoveryAllowed: false, createdAt: '2026-11-16T00:00:00Z', confirmedAt: '2026-11-16T00:00:00Z', stoppedAt: null,
  revision: 4, status: 'needs_attention',
  summary: { total: 3, created: 1, skipped: 1, pending: 0, running: 0, failed: 1, unknown: 0, stopped: 0, credentialAvailable: 1 },
  allowedActions: { retry: true, stop: true, claimCredentials: true }, total: 3, page: 1, pageSize: 25,
  items: [{
    id: 'row-a', lineNumber: 2, username: '已建学员', normalizedUsername: '已建学员', passwordSource: 'custom',
    action: 'create', status: 'completed', errorCode: null, message: '创建完成', userId: 'user-a',
    operationId: 'op-a', deliveryOperationId: 'op-a', credentialExpiresAt: null, stage: 'completed',
    updatedAt: '2026-11-16T00:00:00Z', credentialRecipient: { id: 'teacher', name: '原提交老师' },
    credentialAvailable: true, credentialState: 'available',
    allowedActions: { retry: false, reconcile: false, renewCredential: false, resetPassword: true }, reconciliation: null,
  }],
};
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
  mocks.classes.mockResolvedValue([target]); mocks.detail.mockResolvedValue(batch);
  mocks.list.mockResolvedValue({ items: [batch], total: 1, page: 1, pageSize: 25 });
  mocks.update.mockResolvedValue(batch); mocks.confirm.mockResolvedValue(batch); mocks.download.mockResolvedValue(new Blob(['binary']));
  mocks.preview.mockResolvedValue({
    templateVersion: 1, class: target,
    summary: { total: 4, create: 2, conflict: 1, skip: 1, pending: 1, review: 0, invalid: 0 },
    rows: [
      { lineNumber: 2, username: '待建学员', passwordSource: 'random', action: 'create', outcome: 'create', issues: [] },
      { lineNumber: 3, username: '取消新建', passwordSource: 'custom', action: 'create', outcome: 'create', issues: [] },
      { lineNumber: 4, username: '原有学员', passwordSource: 'custom', action: 'skip', outcome: 'already_enrolled', issues: [] },
      { lineNumber: 5, username: '仍在途学员', passwordSource: 'random', action: 'conflict', outcome: 'pending', issues: [] },
    ],
  });
  vi.stubGlobal('FileReader', Reader);
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:controlled') });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('TeachingImportScreen & TeachingImportDetailScreen core invariants', () => {
  it('freezes create/skip line numbers on confirm and keeps single operationId across network failure + 404 retry', async () => {
    await preflight();
    fireEvent.click(screen.getByRole('checkbox', { name: '新建第 3 行' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '确认创建与跳过名单' }));
    fireEvent.click(screen.getByRole('button', { name: '确认创建学员' }));
    await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith(expect.stringContaining('/admin/teaching/imports/batch-a?')));
    expect(mocks.confirm.mock.calls[0]![3]).toEqual({
      operationId: expect.any(String), expectedVersion: 7, filename: '原名单.csv',
      contentBase64: 'b3JpZ2luYWw=', createLineNumbers: [2], skipLineNumbers: [3, 4, 5],
    });
    expect(sessionStorage.getItem('teaching-imports:teacher:space-a')).not.toContain('b3JpZ2luYWw=');
    cleanup();

    vi.clearAllMocks();
    mocks.confirm.mockRejectedValue(new TypeError('断网'));
    mocks.detail.mockRejectedValue(new AdminApiError(404, '未查询到'));
    await preflight();
    fireEvent.click(screen.getByRole('checkbox', { name: '确认创建与跳过名单' }));
    fireEvent.click(screen.getByRole('button', { name: '确认创建学员' }));
    await screen.findByRole('button', { name: '核验原批次' });
    const original = mocks.confirm.mock.calls[0]![3];
    fireEvent.click(screen.getByRole('button', { name: '重新发送原请求' }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(2));
    expect(mocks.confirm.mock.calls[1]![3]).toEqual(original);
  });

  it('requires confirmation before stop, retries with batch revision, and aborts/clears on auth change', async () => {
    const view = render(<TeachingImportDetailScreen batchId="batch-a" />);
    await screen.findByText('已建学员');
    fireEvent.click(screen.getByRole('button', { name: '停止未开始项' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(mocks.update).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: '确认停止未开始项' }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith(expect.any(String), 'token', 'batch-a', 'stop', 4, expect.any(Object)));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '只重试未完成项' }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith(expect.any(String), 'token', 'batch-a', 'retry', 4, expect.any(Object)));

    const oldSignal = mocks.detail.mock.calls[0]![3].signal as AbortSignal;
    mocks.state.source = 'revoked'; mocks.state.denied = true;
    view.rerender(<TeachingImportDetailScreen batchId="batch-a" />);
    expect(oldSignal.aborted).toBe(true);
    expect(screen.queryByText('已建学员')).toBeNull();
  });

  it('aborts password read when selection changes and clears batch if target becomes 403', async () => {
    mocks.passwordRead.mockResolvedValueOnce({
      items: [{ operationId: 'op-a', userId: 'user-a', username: '已建学员', password: 'Secret!123', passwordSetAt: null, passwordMeaning: 'platform_last_set' }],
    });
    render(<TeachingImportDetailScreen batchId="batch-a" />);
    await screen.findByText('已建学员');
    fireEvent.click(screen.getByRole('checkbox', { name: '选择第 2 行账号密码' }));
    fireEvent.click(screen.getByRole('button', { name: '查看账号密码（1）' }));
    await screen.findByDisplayValue('Secret!123');
    const signal = mocks.passwordRead.mock.calls[0]![4].signal as AbortSignal;
    fireEvent.click(screen.getByRole('checkbox', { name: '选择第 2 行账号密码' }));
    expect(signal.aborted).toBe(true);
    expect(screen.queryByDisplayValue('Secret!123')).toBeNull();

    mocks.passwordRead.mockRejectedValueOnce(new AdminApiError(403, '目标不在当前班级'));
    fireEvent.click(screen.getByRole('checkbox', { name: '选择第 2 行账号密码' }));
    fireEvent.click(screen.getByRole('button', { name: '查看账号密码（1）' }));
    await screen.findByText(/目标不在当前班级/);
    expect(screen.queryByText('已建学员')).toBeNull();
  });
});
