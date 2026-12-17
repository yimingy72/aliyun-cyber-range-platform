import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApiError } from '@/lib/admin-api';
import type { AdminProfile, CloudWorkspaceView } from '@/lib/admin-types';
import type { TeachingClass, TeachingTeacherAccount } from '@/lib/teaching-api';

const mocks = vi.hoisted(() => ({
  teachers: vi.fn(),
  classes: vi.fn(),
  submitTeacher: vi.fn(),
  fetchOperation: vi.fn(),
  readTeacherPassword: vi.fn(),
  readTeacherOperationPassword: vi.fn(),
  bindClassTeacher: vi.fn(),
  unbindClassTeacher: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('./use-admin-session', () => ({
  useAdminSession: () => ({ isReady: true, token: 'admin-token', profile: adminProfile, isAdmin: true }),
}));
vi.mock('./cloud-workspace-provider', () => ({
  useCloudWorkspace: () => ({ isReady: true, isSwitching: false, workspace: workspaceA, profile: adminProfile }),
  cloudProviderLabel: () => '阿里云',
}));
vi.mock('@/lib/teaching-api', async original => ({
  ...await original<typeof import('@/lib/teaching-api')>(),
  fetchTeachingTeacherAccounts: mocks.teachers,
  fetchTeachingClasses: mocks.classes,
  submitTeachingTeacherAccount: mocks.submitTeacher,
  fetchTeachingTeacherOperation: mocks.fetchOperation,
  readTeachingTeacherAccountPassword: mocks.readTeacherPassword,
  readTeachingTeacherPassword: mocks.readTeacherOperationPassword,
  bindClassTeacher: mocks.bindClassTeacher,
  unbindClassTeacher: mocks.unbindClassTeacher,
}));

import { TeachingTeachersScreen } from './teaching-teachers-screen';

const workspaceA: CloudWorkspaceView = {
  id: 'space-a', displayName: '教学空间 A', provider: 'alibaba_cloud', accountUid: 'uid-a',
  isReadOnly: false, activeCloudAccountContextId: null, contexts: [],
  capabilities: { provisioning: false, imageImport: false, billingSync: false },
};
const adminProfile: AdminProfile = {
  id: 'admin-1', username: 'admin', role: 'admin', rbacMode: 'enforce', isPlatformManager: true,
  modules: ['teaching'], permissionGrants: [], workspaceOptional: true,
};
const classA: TeachingClass = {
  id: 'class-a', name: 'OpenStack实操验收班-2820', code: 'OS-2820', expiresAt: '2099-12-31T10:00:00.000Z',
  createdByUserId: 'admin-1', teacherIds: ['teacher-1'], learnerCount: 2,
  cloudWorkspaceId: 'space-a', cloudWorkspace: null, workspaceBindingStatus: 'bound', lifecycleVersion: 1,
};
const classB: TeachingClass = { ...classA, id: 'class-b', name: '渗透实训新班-9001', code: 'PEN-9001', teacherIds: [] };
const teacherRow: TeachingTeacherAccount = {
  id: 'teacher-1', username: 'os_teacher_1585', displayName: 'OpenStack 实训导师', status: 'active',
  classes: [{ id: classA.id, name: classA.name }], version: 3, pending: false, operationId: 'op-1',
  actions: { edit: true, reset: true, disable: true, enable: false },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.classes.mockResolvedValue([classA, classB]);
  mocks.teachers.mockResolvedValue({
    items: [teacherRow],
    pending: [{
      id: 'pending-op-1', userId: 'pending-u-1', targetUserId: 'pending-u-1', kind: 'create', type: 'create',
      username: 'os_teacher_1421', status: 'pending_verification', state: 'identity_unconfirmed', stage: 'create_requested',
      message: '身份服务结果待核验；请在原操作核对明确 subject 后继续，不能重复创建。', errorMessage: null, errorCode: 'directory_outcome_unknown',
      createdAt: '2026-12-15T04:00:00.000Z', updatedAt: '2026-12-15T04:00:05.000Z',
      retryable: false, requiresReview: true, credentialAvailable: false, allowedActions: ['reconcile'],
      reconciliation: { subject: null, username: 'os_teacher_1421', cloudWorkspaceId: 'space-a', roles: [], status: null, expectedUpdatedAt: '2026-12-15T04:00:05.000Z' },
      affectedClasses: [],
    }],
    total: 1, page: 1, pageSize: 20,
  });
  mocks.submitTeacher.mockResolvedValue({
    id: 'rename-op', status: 'completed', state: 'completed', stage: 'completed',
    message: '已完成身份同步。', credentialAvailable: false, allowedActions: [],
    reconciliation: { subject: null, username: null, cloudWorkspaceId: null, roles: [], status: null, expectedUpdatedAt: '' },
    affectedClasses: [],
  });
  mocks.bindClassTeacher.mockResolvedValue(classB);
  mocks.unbindClassTeacher.mockResolvedValue({ lostAccess: false });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => undefined });
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false });
});
afterEach(() => { cleanup(); });

describe('TeachingTeachersScreen UX upgrades', () => {
  it('exposes view-password directly, moves rename into overflow menu with compact title, and falls back to reset when password is unavailable', async () => {
    mocks.readTeacherPassword.mockRejectedValueOnce(new AdminApiError(409, '没有可显示的密码保存记录。', { code: 'PASSWORD_RECORD_UNAVAILABLE' }));
    render(<TeachingTeachersScreen />);
    const activeRow = await screen.findByRole('row', { name: /os_teacher_1585/ });
    expect(screen.getByText('共 2 条')).toBeTruthy();
    expect(within(activeRow).getByRole('button', { name: '查看密码' })).toBeTruthy();
    expect(within(activeRow).queryByRole('button', { name: '编辑' })).toBeNull();

    // Open view-password dialog and verify friendly fallback + quick reset button
    fireEvent.click(within(activeRow).getByRole('button', { name: '查看密码' }));
    const pwDialog = within(await screen.findByRole('dialog', { name: '查看密码' }));
    expect(pwDialog.queryByText(/OpenStack 实训导师（os_teacher_1585）/)).toBeNull();
    await pwDialog.findByText(/暂无平台保存的密码记录/);
    const quickReset = pwDialog.getByRole('button', { name: '重置密码' });
    fireEvent.click(quickReset);
    await screen.findByRole('dialog', { name: /重置密码/ });
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));

    // Open overflow menu and click 重命名 -> compact dialog titled strictly "重命名"
    const more = within(activeRow).getByRole('button', { name: '教师“OpenStack 实训导师”的更多操作' });
    fireEvent.keyDown(more, { key: 'Enter' });
    const menu = await screen.findByRole('menu');
    expect(within(menu).queryByRole('menuitem', { name: '编辑' })).toBeNull();
    fireEvent.click(within(menu).getByRole('menuitem', { name: '重命名' }));

    const renameDialog = await screen.findByRole('dialog', { name: '重命名' });
    expect(renameDialog.className).toContain('admin-dialog-size-compact');
    expect(within(renameDialog).getByRole('heading', { name: '重命名' }).textContent).toBe('重命名');
    fireEvent.change(within(renameDialog).getByLabelText('教师姓名'), { target: { value: '云平台实训导师' } });
    fireEvent.click(within(renameDialog).getByRole('button', { name: '确认' }));
    await waitFor(() => expect(mocks.submitTeacher).toHaveBeenCalledWith(
      expect.any(String), 'admin-token',
      expect.objectContaining({ action: 'edit', id: 'teacher-1', displayName: '云平台实训导师', expectedVersion: 3 }),
      expect.objectContaining({ workspaceId: 'space-a' }),
    ));
  });

  it('supports inline add and remove of managed classes from the table cell', async () => {
    render(<TeachingTeachersScreen />);
    const activeRow = await screen.findByRole('row', { name: /os_teacher_1585/ });
    fireEvent.click(within(activeRow).getByRole('button', { name: '管理OpenStack 实训导师负责的班级' }));
    const popover = await screen.findByRole('dialog', { name: 'OpenStack 实训导师的负责班级管理' });
    fireEvent.click(within(popover).getByRole('button', { name: '添加到班级 渗透实训新班-9001' }));
    await waitFor(() => expect(mocks.bindClassTeacher).toHaveBeenCalledWith(
      expect.any(String), 'admin-token', 'class-b', 'teacher-1', expect.objectContaining({ workspaceId: 'space-a' }),
    ));
    fireEvent.click(within(popover).getByRole('button', { name: '移出班级 OpenStack实操验收班-2820' }));
    await waitFor(() => expect(mocks.unbindClassTeacher).toHaveBeenCalledWith(
      expect.any(String), 'admin-token', 'class-a', 'teacher-1', false, expect.objectContaining({ workspaceId: 'space-a' }),
    ));
  });

  it('shows a clear scroll cue when managing more than 4 classes', async () => {
    const manyClasses = Array.from({ length: 6 }, (_, index) => ({
      id: `class-many-${index}`,
      name: `实训班级-${index + 1}`,
    }));
    mocks.teachers.mockResolvedValueOnce({
      items: [{ ...teacherRow, classes: manyClasses }],
      pending: [],
      total: 1,
      page: 1,
      pageSize: 20,
    });
    render(<TeachingTeachersScreen />);
    const activeRow = await screen.findByRole('row', { name: /os_teacher_1585/ });
    fireEvent.click(within(activeRow).getByRole('button', { name: '管理OpenStack 实训导师负责的全部 6 个班级' }));
    const popover = await screen.findByRole('dialog', { name: 'OpenStack 实训导师的负责班级管理' });
    expect(within(popover).getByText('向下滚动查看更多班级')).toBeTruthy();
  });

  it('shows pending_verification teachers with 查看进度 and exposes reconcile action for platform admins', async () => {
    mocks.fetchOperation.mockResolvedValueOnce({
      id: 'pending-op-1', userId: 'pending-u-1', targetUserId: 'pending-u-1', kind: 'create', type: 'create',
      status: 'pending_verification', state: 'identity_unconfirmed', stage: 'create_requested',
      message: '身份服务结果待核验；请在原操作核对明确 subject 后继续，不能重复创建。', errorMessage: null, errorCode: 'directory_outcome_unknown',
      createdAt: '2026-12-15T04:00:00.000Z', updatedAt: '2026-12-15T04:00:05.000Z',
      retryable: false, requiresReview: true, credentialAvailable: false, allowedActions: ['reconcile'],
      reconciliation: { subject: null, username: 'os_teacher_1421', cloudWorkspaceId: 'space-a', roles: [], status: null, expectedUpdatedAt: '2026-12-15T04:00:05.000Z' },
      affectedClasses: [],
    });
    render(<TeachingTeachersScreen />);
    const pendingRow = await screen.findByRole('row', { name: /os_teacher_1421/ });
    expect(within(pendingRow).getAllByText('待核验').length).toBeGreaterThan(0);
    fireEvent.click(within(pendingRow).getByRole('button', { name: '查看进度' }));
    const dialog = within(await screen.findByRole('dialog', { name: '账号操作' }));
    await dialog.findByRole('button', { name: '核验并继续' });
  });

  it('opens teacher password reset directly into input state, supports custom/random passwords, and shows inline password on success', async () => {
    mocks.submitTeacher.mockResolvedValueOnce({
      id: 'reset-op-1',
      status: 'completed',
      state: 'completed',
      stage: 'completed',
      kind: 'password',
      message: '已完成身份同步。',
      passwordSetAt: '2026-12-17T02:28:00.000Z',
      credentialAvailable: true,
      allowedActions: ['credential'],
      retryable: false,
      requiresReview: false,
      reconciliation: { subject: null, username: null, cloudWorkspaceId: null, roles: [], status: null, expectedUpdatedAt: '' },
      affectedClasses: [],
    });
    mocks.readTeacherOperationPassword.mockResolvedValueOnce({
      operationId: 'reset-op-1',
      userId: 'teacher-1',
      username: 'os_teacher_1585',
      password: 'CustomTeacher!2026',
      passwordSetAt: '2026-12-17T02:28:00.000Z',
      passwordMeaning: 'platform_last_set',
    });

    render(<TeachingTeachersScreen />);
    const activeRow = await screen.findByRole('row', { name: /os_teacher_1585/ });
    const more = within(activeRow).getByRole('button', { name: '教师“OpenStack 实训导师”的更多操作' });
    fireEvent.keyDown(more, { key: 'Enter' });
    fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: '重置密码' }));

    const resetDialog = within(await screen.findByRole('dialog', { name: '重置密码 · OpenStack 实训导师' }));
    expect(resetDialog.queryByText('重置后将生成新密码，原会话将退出。')).toBeNull();
    const pwInput = resetDialog.getByLabelText('新密码') as HTMLInputElement;
    expect(pwInput.placeholder).toContain('留空自动随机生成');

    // Generate random password inline & verify revealed
    fireEvent.click(resetDialog.getByRole('button', { name: '随机生成' }));
    expect(pwInput.type).toBe('text');
    expect(pwInput.value.length).toBeGreaterThanOrEqual(16);

    // Override with custom password and submit
    fireEvent.change(pwInput, { target: { value: 'CustomTeacher!2026' } });
    fireEvent.click(resetDialog.getByRole('button', { name: '确认重置' }));

    await waitFor(() => expect(mocks.submitTeacher).toHaveBeenCalledWith(
      expect.any(String),
      'admin-token',
      expect.objectContaining({ action: 'password', id: 'teacher-1', password: 'CustomTeacher!2026' }),
      expect.objectContaining({ workspaceId: 'space-a' }),
    ));

    // Inline result shows clean badge + password with zero nested clutter and only ONE timestamp
    await resetDialog.findByText('密码已重置');
    await resetDialog.findByDisplayValue('CustomTeacher!2026');
    expect(resetDialog.getAllByText(/2026-12-17/)).toHaveLength(1);
    expect(resetDialog.queryByText('重设密码')).toBeNull();
    expect(resetDialog.queryByText('已完成身份同步。')).toBeNull();
    expect(resetDialog.queryByText('操作编号')).toBeNull();
    expect(resetDialog.queryByRole('button', { name: '刷新状态' })).toBeNull();
    expect(resetDialog.queryByRole('button', { name: '查看账号密码' })).toBeNull();
    expect(resetDialog.queryByRole('button', { name: '下载账号密码' })).toBeNull();
  });

  it('does not show a false password-reset toast when opening a completed non-password receipt', async () => {
    mocks.fetchOperation.mockResolvedValueOnce({
      id: 'op-1',
      userId: 'teacher-1',
      kind: 'profile',
      status: 'completed',
      state: 'completed',
      stage: 'completed',
      message: '已完成身份同步。',
      retryable: false,
      requiresReview: false,
      credentialAvailable: false,
      allowedActions: [],
      reconciliation: { subject: null, username: 'os_teacher_1585', cloudWorkspaceId: 'space-a', roles: [], status: null, expectedUpdatedAt: '2026-12-17T02:00:00.000Z' },
      affectedClasses: [],
    });

    render(<TeachingTeachersScreen />);
    const activeRow = await screen.findByRole('row', { name: /os_teacher_1585/ });
    const more = within(activeRow).getByRole('button', { name: '教师“OpenStack 实训导师”的更多操作' });
    fireEvent.keyDown(more, { key: 'Enter' });
    fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: '最近操作' }));

    await screen.findByRole('dialog', { name: '账号操作' });
    await waitFor(() => expect(mocks.fetchOperation).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('密码已重置。')).toBeNull();
  });
});
