import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApiError } from '@/lib/admin-api';
const mocks = vi.hoisted(() => ({ account: vi.fn(), learner: vi.fn(), operation: vi.fn(), batch: vi.fn(), download: vi.fn(), resetBatch: vi.fn(), resetDownload: vi.fn() }));
vi.mock('@/lib/platform-accounts-api', async original => ({ ...await original<typeof import('@/lib/platform-accounts-api')>(), readPlatformAccountPassword: mocks.account }));
vi.mock('@/lib/teaching-api', async original => ({ ...await original<typeof import('@/lib/teaching-api')>(), readTeachingLearnerPassword: mocks.learner, claimTeachingLearnerCredential: mocks.operation,
  readTeachingPasswordResetPasswords: mocks.resetBatch, downloadTeachingPasswordResetPasswords: mocks.resetDownload, readTeachingImportPasswords: mocks.batch, downloadTeachingImport: mocks.download }));
import { AccountPasswordRecord } from './account-password-record';

let password: string;
beforeEach(() => {
  vi.clearAllMocks(); password = crypto.randomUUID();
  const record = { operationId: 'op-a', userId: 'user-a', username: '同名学员', password, passwordSetAt: '2026-11-17T01:00:00Z', passwordMeaning: 'platform_last_set' };
  mocks.account.mockResolvedValue(record); mocks.learner.mockResolvedValue(record); mocks.operation.mockResolvedValue(record); mocks.batch.mockResolvedValue({ items: [record] }); mocks.resetBatch.mockResolvedValue({ batchId: 'reset-a', items: [record] }); mocks.resetDownload.mockResolvedValue(new Blob(['xlsx']));
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockResolvedValue(undefined) } });
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:local') });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('controlled saved password view', () => {
  it.each(['kontur-paper', 'data-dense', 'cel'])('renders masked control row by default, reveals plaintext in place, and clears on hide in %s', async theme => {
    document.documentElement.dataset.platformTheme = theme;
    render(<AccountPasswordRecord kind="account" id="user-a" token="token" heading={<span>登录凭据</span>} />);
    expect(mocks.account).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('••••••••••••')).toHaveProperty('readOnly', true);
    expect(screen.queryByRole('button', { name: '关闭密码' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '查看密码' }));
    const input = await screen.findByDisplayValue(password);
    expect(input).toHaveProperty('type', 'text');
    expect(screen.queryByRole('button', { name: '关闭密码' })).toBeNull();
    expect(screen.getByRole('button', { name: '复制' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '隐藏密码' }));
    expect(screen.queryByDisplayValue(password)).toBeNull();
    expect(screen.getByDisplayValue('••••••••••••')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '查看密码' }));
    await screen.findByDisplayValue(password);
    expect(mocks.account).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem('account-password')).toBeNull();
    expect(sessionStorage.getItem('account-password')).toBeNull();
  });
  it('shows the business class name while keeping its code in copied account information', async () => {
    const classCode = 'class-code-kept-for-login';
    mocks.account.mockResolvedValue({ operationId: 'op-a', userId: 'user-a', username: '同名学员', className: '业务班级', classCode,
      password, passwordSetAt: null, passwordMeaning: 'platform_last_set' });
    render(<AccountPasswordRecord kind="account" id="user-a" token="token" automatic />);
    await screen.findByDisplayValue(password);
    expect(screen.getByText('业务班级')).toBeTruthy();
    expect(screen.queryByText(classCode)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '复制账号信息' }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining(`业务班级 ${classCode}`)));
  });
  it('reports clipboard failure and retains selectable text without a success receipt', async () => {
    vi.mocked(navigator.clipboard.writeText).mockRejectedValue(new Error('denied'));
    render(<AccountPasswordRecord kind="learner-operation" id="op-a" token="token" workspaceId="space-a" automatic />);
    await screen.findByDisplayValue(password);
    fireEvent.click(screen.getByRole('button', { name: '复制账号信息' }));
    await screen.findByText('复制失败，请重试，或显示密码后手动选择并复制。');
    expect(screen.queryByText('账号信息已复制。')).toBeNull();
    expect(screen.getByDisplayValue(password)).toBeTruthy();
  });
  it('aborts and ignores a late response when the target changes', async () => {
    let finish!: (value: unknown) => void;
    mocks.learner.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const view = render(<AccountPasswordRecord kind="learner" id="user-a" token="token" automatic />);
    const signal = mocks.learner.mock.calls[0][3].signal as AbortSignal;
    view.rerender(<AccountPasswordRecord kind="learner" id="user-b" token="token" />);
    expect(signal.aborted).toBe(true);
    await act(async () => finish({ operationId: 'op-a', password }));
    expect(screen.queryByDisplayValue(password)).toBeNull();
    expect(mocks.learner).toHaveBeenCalledTimes(1);
  });
  it('shows a calm info notice with direct reset action and no retry button when no saved password exists', async () => {
    const onReset = vi.fn();
    mocks.learner.mockRejectedValueOnce(new AdminApiError(409, 'missing', { code: 'PASSWORD_RECORD_UNAVAILABLE' }));
    render(<AccountPasswordRecord kind="learner" id="user-a" token="token" onResetPassword={onReset} />);
    fireEvent.click(screen.getByRole('button', { name: '查看密码' }));
    const noticeText = await screen.findByText(/暂无平台保存的密码记录/);
    expect(noticeText.closest('[data-slot="admin-notice"]')?.getAttribute('data-tone')).toBe('info');
    expect(screen.queryByRole('button', { name: '重试读取' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重置密码' }));
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(mocks.learner).toHaveBeenCalledTimes(1);
    expect(mocks.operation).not.toHaveBeenCalled();
  });
  it('shows error tone and retry button for transient 5xx unreadable errors without mutating passwords', async () => {
    mocks.learner.mockRejectedValueOnce(new AdminApiError(503, 'unreadable', { code: 'PASSWORD_RECORD_UNREADABLE' }));
    render(<AccountPasswordRecord kind="learner" id="user-a" token="token" automatic />);
    const noticeText = await screen.findByText('已保存的密码暂时无法读取，请重试读取。');
    expect(noticeText.closest('[data-slot="admin-notice"]')?.getAttribute('data-tone')).toBe('error');
    fireEvent.click(screen.getByRole('button', { name: '重试读取' }));
    await screen.findByDisplayValue(password);
    expect(mocks.learner).toHaveBeenCalledTimes(2);
    expect(mocks.operation).not.toHaveBeenCalled();
  });
  it('omits redundant heading, explanatory fine print, and download button for single-account password records', async () => {
    render(<AccountPasswordRecord kind="account" id="user-a" token="token" automatic hideHeaderClose />);
    await screen.findByDisplayValue(password);
    expect(screen.queryByText('平台最近设置的密码')).toBeNull();
    expect(screen.queryByText(/此值由平台最近创建或重置时保存/)).toBeNull();
    expect(screen.queryByRole('button', { name: '下载账号密码' })).toBeNull();
    expect(screen.getByRole('button', { name: '显示' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '复制账号信息' })).toBeTruthy();
  });
  it('localizes a native fetch TypeError while reading and retries the same saved record', async () => {
    mocks.account.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    render(<AccountPasswordRecord kind="account" id="user-a" token="token" automatic />);
    await screen.findByText('密码读取失败，请检查网络后重试读取。');
    expect(screen.queryByText('Failed to fetch')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试读取' }));
    await screen.findByDisplayValue(password);
    expect(mocks.account).toHaveBeenCalledTimes(2);
    expect(mocks.operation).not.toHaveBeenCalled();
  });
  it('localizes a native fetch TypeError before copy and only retries reading', async () => {
    render(<AccountPasswordRecord kind="account" id="user-a" token="token" automatic />);
    await screen.findByDisplayValue(password);
    mocks.account.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    fireEvent.click(screen.getByRole('button', { name: '复制账号信息' }));
    await screen.findByText('密码读取失败，请检查网络后重试读取。');
    expect(screen.queryByText('Failed to fetch')).toBeNull();
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '重试读取' }));
    await screen.findByDisplayValue(password);
    expect(mocks.account).toHaveBeenCalledTimes(3);
    expect(mocks.operation).not.toHaveBeenCalled();
  });
  it('preserves a safe API business error when the password record cannot be read', async () => {
    mocks.account.mockRejectedValueOnce(new AdminApiError(409, '账号身份关联已变化，请刷新后重试。'));
    render(<AccountPasswordRecord kind="account" id="user-a" token="token" automatic />);
    await screen.findByText('账号身份关联已变化，请刷新后重试。');
    expect(screen.queryByText('密码读取失败，请检查网络后重试读取。')).toBeNull();
  });
  it('keeps a learner password-read function denial as calm info without retry or replacing the password', async () => {
    const onDenied = vi.fn();
    mocks.learner.mockRejectedValueOnce(new AdminApiError(403, '当前没有查看普通学员保存密码的功能权限，请联系管理员调整授权。', { code: 'PASSWORD_READ_FORBIDDEN' }));
    render(<AccountPasswordRecord kind="learner" id="user-a" token="token" workspaceId="space-a" automatic onDenied={onDenied} />);
    const noticeText = await screen.findByText('当前没有查看普通学员保存密码的功能权限，请联系管理员调整授权。');
    expect(noticeText.closest('[data-slot="admin-notice"]')?.getAttribute('data-tone')).toBe('info');
    expect(screen.queryByRole('button', { name: '重试读取' })).toBeNull();
    expect(onDenied).not.toHaveBeenCalled();
    expect(screen.queryByDisplayValue(password)).toBeNull();
    expect(mocks.operation).not.toHaveBeenCalled();
  });
  it('keeps a secret-only forbidden result local and clears the value before a rejected copy', async () => {
    const onDenied = vi.fn();
    render(<AccountPasswordRecord kind="account" id="user-a" token="token" automatic onDenied={onDenied} />);
    await screen.findByDisplayValue(password);
    mocks.account.mockRejectedValueOnce(new AdminApiError(403, '仅原密码接收人且当前仍有权限时可查看。', { code: 'PASSWORD_READ_FORBIDDEN' }));
    fireEvent.click(screen.getByRole('button', { name: '复制账号信息' }));
    await screen.findByText('仅原密码接收人且当前仍有权限时可查看。');
    expect(screen.queryByDisplayValue(password)).toBeNull();
    expect(onDenied).not.toHaveBeenCalled();
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
  });
  it.each([401, 403, 404])('reports actual identity or object-scope loss for HTTP %s', async status => {
    const onDenied = vi.fn();
    const failure = new AdminApiError(status, '当前对象范围不可用。');
    mocks.account.mockRejectedValueOnce(failure);
    render(<AccountPasswordRecord kind="account" id="user-a" token="token" automatic onDenied={onDenied} />);
    await waitFor(() => expect(onDenied).toHaveBeenCalledWith(failure));
    expect(screen.queryByDisplayValue(password)).toBeNull();
  });
  it('rechecks permission before copy and clears the value if access is denied', async () => {
    mocks.account.mockResolvedValueOnce({ operationId: 'op-a', username: '同名学员', password }).mockRejectedValueOnce(new AdminApiError(403, 'denied'));
    render(<AccountPasswordRecord kind="account" id="user-a" token="token" automatic />);
    await screen.findByDisplayValue(password);
    fireEvent.click(screen.getByRole('button', { name: '复制账号信息' }));
    await screen.findByText('当前无权查看账号密码，请确认权限与班级范围。');
    expect(screen.queryByDisplayValue(password)).toBeNull();
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
  });
  it('keeps a closed view clear when a copy recheck response arrives late', async () => {
    let finish!: (value: unknown) => void;
    render(<AccountPasswordRecord kind="account" id="user-a" token="token" automatic />);
    await screen.findByDisplayValue(password);
    mocks.account.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: '复制账号信息' }));
    const signal = mocks.account.mock.calls[1][3] as AbortSignal;
    fireEvent.click(screen.getByRole('button', { name: '关闭密码' }));
    expect(signal.aborted).toBe(true);
    await act(async () => finish({ operationId: 'op-a', password }));
    expect(screen.queryByDisplayValue(password)).toBeNull();
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
  });
});


it('reads exact batch operations repeatedly, copies only after fresh authorization and downloads text XLSX through the batch read endpoint', async () => {
  render(<AccountPasswordRecord kind="password-reset-batch" id="reset-a" token="token" workspaceId="space-a" operationIds={['op-a']} automatic />);
  await screen.findByDisplayValue(password);
  expect(mocks.resetBatch).toHaveBeenCalledWith(expect.any(String), 'token', 'reset-a', ['op-a'], expect.objectContaining({ workspaceId: 'space-a' }));
  fireEvent.click(screen.getByRole('button', { name: '复制账号信息' }));
  await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining(password)));
  fireEvent.click(screen.getByRole('button', { name: '下载账号密码' }));
  await screen.findByText('账号密码文件已下载。');
  expect(mocks.resetDownload).toHaveBeenCalledWith(expect.any(String), 'token', 'reset-a', ['op-a'], expect.objectContaining({ workspaceId: 'space-a' }));
  expect(mocks.operation).not.toHaveBeenCalled();
  expect(mocks.download).not.toHaveBeenCalled();
});

it('keeps a failed batch download inside password reading and retries without submitting another reset', async () => {
  mocks.resetDownload.mockRejectedValueOnce(new TypeError('network failure'));
  render(<AccountPasswordRecord kind="password-reset-batch" id="reset-a" token="token" workspaceId="space-a" operationIds={['op-a']} automatic />);
  await screen.findByDisplayValue(password);
  fireEvent.click(screen.getByRole('button', { name: '下载账号密码' }));
  await screen.findByText('密码读取失败，请检查网络后重试读取。');
  expect(screen.queryByDisplayValue(password)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试读取' }));
  await screen.findByDisplayValue(password);
  fireEvent.click(screen.getByRole('button', { name: '下载账号密码' }));
  await screen.findByText('账号密码文件已下载。');
  expect(mocks.resetDownload).toHaveBeenCalledTimes(2);
  expect(mocks.operation).not.toHaveBeenCalled();
});
