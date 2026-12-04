import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminProfile } from '@/lib/admin-types';
import { clearAdminSession, readAdminSession, writeAdminSession } from '@/lib/admin-auth-storage';
import { ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY } from '@/lib/admin-oidc';

const mocks = vi.hoisted(() => ({ profile: null as AdminProfile | null, verifiedProfile: undefined as AdminProfile | null | undefined,
  workspaceError: null as string | null, retry: vi.fn(), fetch: vi.fn(), replace: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: mocks.replace }) }));
vi.mock('./use-admin-session', () => ({ useAdminSession: () => ({ profile: mocks.profile }) }));
vi.mock('./cloud-workspace-provider', () => ({ useCloudWorkspace: () => ({
  profile: mocks.verifiedProfile === undefined ? mocks.profile : mocks.verifiedProfile, error: mocks.workspaceError, retry: mocks.retry,
}) }));
import { PersonalAccountScreen } from './personal-account-screen';

const learner: AdminProfile = { id: 'learner-a', username: 'student01', role: 'user', accountLifecycle: 'class_managed',
  learnerLogin: { username: 'student01', classId: 'class-a', classCode: 'SEC-A' } };
const complete = () => new Response(null, { status: 204 });

beforeEach(() => {
  vi.clearAllMocks(); mocks.fetch.mockReset(); window.sessionStorage.clear(); window.localStorage.clear(); clearAdminSession();
  vi.stubEnv('NEXT_PUBLIC_PLATFORM_AUTH_MODE', 'keycloak');
  vi.stubGlobal('fetch', mocks.fetch);
  mocks.profile = learner; mocks.verifiedProfile = undefined; mocks.workspaceError = null; mocks.fetch.mockResolvedValue(complete());
});
afterEach(() => { cleanup(); clearAdminSession(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

function editPassword(confirmation = 'fixture-new-password') {
  fireEvent.click(screen.getByRole('button', { name: '修改密码' }));
  const dialog = within(screen.getByRole('dialog', { name: '修改密码' }));
  fireEvent.change(dialog.getByLabelText('当前密码'), { target: { value: 'fixture-old-password' } });
  fireEvent.change(dialog.getByLabelText('新密码', { exact: true }), { target: { value: 'fixture-new-password' } });
  fireEvent.change(dialog.getByLabelText('确认新密码'), { target: { value: confirmation } });
  return dialog;
}

describe('personal account password changes', () => {
  it('shows the verified current alias, class and expiry for a class-managed account with extra roles', () => {
    mocks.verifiedProfile = { ...learner, username: '当前别名', roles: [{ id: 'teacher', name: '老师' }],
      currentClass: { name: '当前安全班', expiresAt: '2099-01-01T00:00:00.000Z' } };
    render(<PersonalAccountScreen />);
    expect(screen.getByText('当前别名')).toBeTruthy();
    expect(screen.getByText('当前安全班')).toBeTruthy();
    expect(screen.getByText(new Date('2099-01-01T00:00:00.000Z').toLocaleString('zh-CN', { hour12: false }))).toBeTruthy();
    expect(screen.queryByText('student01')).toBeNull();
  });

  it('keeps a failed or loading current class separate from cached account metadata and permits retry', () => {
    mocks.verifiedProfile = null;
    const view = render(<PersonalAccountScreen />);
    expect(screen.getAllByRole('status', { name: '正在加载账号资料' })).toHaveLength(3);
    expect(screen.queryByText('student01')).toBeNull();
    mocks.workspaceError = '账号配置加载失败';
    view.rerender(<PersonalAccountScreen />);
    expect(screen.getByText('暂未获取到当前班级')).toBeTruthy();
    expect(screen.getByText('暂未获取到到期时间')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(mocks.retry).toHaveBeenCalledOnce();
  });

  it('reports missing class data without inventing a class or expiry', () => {
    render(<PersonalAccountScreen />);
    expect(screen.getByText('暂未获取到当前班级')).toBeTruthy();
    expect(screen.getByText('暂未获取到到期时间')).toBeTruthy();
  });

  it('does not show learner class fields for a staff account', () => {
    mocks.profile = { id: 'staff', username: 'teacher', role: 'user', accountLifecycle: 'staff' };
    render(<PersonalAccountScreen />);
    expect(screen.queryByText('当前班级')).toBeNull();
    expect(screen.queryByText('到期时间')).toBeNull();
  });

  it('lets staff retry when verified account information fails to load', () => {
    mocks.profile = { id: 'staff', username: 'teacher', role: 'user', accountLifecycle: 'staff' };
    mocks.verifiedProfile = null;
    mocks.workspaceError = '账号配置加载失败';
    render(<PersonalAccountScreen />);
    expect(screen.getByRole('alert').textContent).toContain('账号资料加载失败');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(mocks.retry).toHaveBeenCalledOnce();
  });

  it('displays only verified role names and keeps compatibility roles out of account details', () => {
    mocks.profile = { ...learner, roles: [{ id: 'role-learner', name: '学员' }] };
    const view = render(<PersonalAccountScreen />);
    expect(screen.getByText('平台角色')).toBeTruthy();
    expect(screen.getByText('学员')).toBeTruthy();
    mocks.profile = { ...learner, roles: undefined };
    view.rerender(<PersonalAccountScreen />);
    expect(screen.queryByText('平台角色')).toBeNull();
    expect(screen.queryByText('user')).toBeNull();
  });

  it('uses the same self-service endpoint for a learner and clears the session after confirmed success', async () => {
    writeAdminSession({ token: 'learner-token', profile: learner });
    window.sessionStorage.setItem(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY, 'pending-login');
    render(<PersonalAccountScreen />);
    fireEvent.click(editPassword().getByRole('button', { name: '修改密码' }));
    await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith('/admin/login'));
    expect(mocks.fetch).toHaveBeenCalledWith(expect.stringMatching(/\/admin\/session\/password$/), expect.objectContaining({
      method: 'POST', cache: 'no-store', headers: expect.objectContaining({ Authorization: 'Bearer learner-token' }),
      body: JSON.stringify({ currentPassword: 'fixture-old-password', newPassword: 'fixture-new-password', confirmPassword: 'fixture-new-password' }),
    }));
    expect(readAdminSession()).toBeNull();
    expect(window.sessionStorage.getItem(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY)).toBeNull();
  });

  it('retains the fields and active session when the server rejects the current password', async () => {
    mocks.profile = { id: 'staff', username: 'teacher', role: 'user', accountLifecycle: 'staff' };
    writeAdminSession({ token: 'teacher-token', profile: mocks.profile });
    mocks.fetch.mockResolvedValueOnce(Response.json({ message: '当前密码不正确。' }, { status: 400 }));
    render(<PersonalAccountScreen />);
    const dialog = editPassword();
    fireEvent.click(dialog.getByRole('button', { name: '修改密码' }));
    expect(await dialog.findByRole('alert')).toHaveProperty('textContent', '当前密码不正确。');
    expect(dialog.getByLabelText('新密码', { exact: true })).toHaveProperty('value', 'fixture-new-password');
    expect(readAdminSession()?.token).toBe('teacher-token');
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it('keeps mismatched confirmation in the original dialog without submitting', async () => {
    render(<PersonalAccountScreen />);
    const dialog = editPassword('different-confirmation');
    fireEvent.click(dialog.getByRole('button', { name: '修改密码' }));
    expect(await dialog.findByRole('alert')).toHaveProperty('textContent', '两次输入的新密码不一致。');
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('preserves a different account that signs in before the old account receives its success response', async () => {
    let resolve!: (value: Response) => void;
    writeAdminSession({ token: 'old-token', profile: learner });
    mocks.fetch.mockReturnValueOnce(new Promise<Response>(yes => { resolve = yes; }));
    render(<PersonalAccountScreen />);
    fireEvent.click(editPassword().getByRole('button', { name: '修改密码' }));
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledOnce());
    writeAdminSession({ token: 'another-token', profile: { ...learner, id: 'other' } });
    await act(async () => resolve(complete()));
    expect(readAdminSession()?.token).toBe('another-token');
    expect(mocks.replace).not.toHaveBeenCalled();
  });
});
