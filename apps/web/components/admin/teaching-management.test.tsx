import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApiError } from '@/lib/admin-api';
import type { AdminProfile } from '@/lib/admin-types';
import type { TeachingClass, TeachingLearnerOperation } from '@/lib/teaching-api';

const mocks = vi.hoisted(() => ({ detail: vi.fn(), candidates: vi.fn(), impact: vi.fn(), update: vi.fn(), bind: vi.fn(), unbind: vi.fn(),
  learner: vi.fn(), transfer: vi.fn(), remove: vi.fn(), restore: vi.fn(), create: vi.fn(), operation: vi.fn(), retry: vi.fn(), credential: vi.fn(), passwordRecord: vi.fn(), operations: vi.fn(), reconcile: vi.fn() }));
vi.mock('@/lib/teaching-api', async importOriginal => ({ ...await importOriginal<typeof import('@/lib/teaching-api')>(), fetchTeachingClass: mocks.detail,
  fetchTeachingTeacherCandidates: mocks.candidates, fetchTeachingClassExpiryImpact: mocks.impact, updateTeachingClass: mocks.update,
  bindClassTeacher: mocks.bind, unbindClassTeacher: mocks.unbind, fetchTeachingLearner: mocks.learner, transferClassLearner: mocks.transfer,
  removeClassLearner: mocks.remove, restoreClassLearner: mocks.restore, createTeachingLearner: mocks.create,
  fetchTeachingLearnerOperation: mocks.operation, retryTeachingLearnerOperation: mocks.retry, claimTeachingLearnerCredential: mocks.credential, readTeachingLearnerPassword: mocks.passwordRecord, fetchTeachingLearnerOperations: mocks.operations, reconcileTeachingLearnerOperation: mocks.reconcile }));
import { TeachingClassDetailDialog } from './teaching-class-detail-dialog';
import { TeachingLearnerCreateDialog } from './teaching-learner-create-dialog';
import { TeachingLearnerOperationsDialog } from './teaching-learner-operations-dialog';
import { TeachingLearnerDetailDialog } from './teaching-learner-detail-dialog';
import { learnerAccountState, learnerStateLabel } from './teaching-display';

const teacher: AdminProfile = { id: 'teacher', username: 'wang', role: 'user', rbacMode: 'enforce', permissionGrants: [
  { scopeType: 'workspace', scopeId: 'space-a', permissions: ['teaching.class.manage', 'teaching.class.read', 'iam.user.create_learner'] },
] };
const classA: TeachingClass = { id: 'a', name: '一班', code: 'CLASS-A', expiresAt: '2099-12-31T10:00:00.000Z', lifecycleVersion: 3,
  createdByUserId: 'creator', teacherIds: ['teacher', 'colleague'], teachers: [{ id: 'teacher', loginUsername: 'wang', displayName: '王老师', effective: true },
    { id: 'colleague', loginUsername: 'li', displayName: '李老师', effective: true }], learnerCount: 2, cloudWorkspaceId: 'space-a',
  cloudWorkspace: { id: 'space-a', displayName: '内部云账号', provider: 'alibaba_cloud' }, workspaceBindingStatus: 'bound' };
const classB = { ...classA, id: 'b', name: '二班', code: 'CLASS-B', lifecycleVersion: 5 };
const learner = { id: 'student-id', username: 'student01', displayName: '张同学', studentNo: '001', status: 'active' as const,
  currentClassId: 'a', classes: [{ id: 'a', name: '一班', current: true }] };
const completed: TeachingLearnerOperation = { id: 'operation', operationId: 'operation', userId: 'new-student', state: 'completed', status: 'completed', stage: 'completed',
  errorCode: null, message: '账号已开通', credentialAvailable: true, allowedActions: { retry: false, reconcile: false, claimCredential: true } };
const close = vi.fn(), changed = vi.fn(), notice = vi.fn();

beforeEach(() => {
  vi.clearAllMocks(); mocks.detail.mockResolvedValue(classA); mocks.candidates.mockResolvedValue([{ id: 'new-teacher', loginUsername: 'zhao', displayName: '赵老师', effective: true }]);
  mocks.impact.mockResolvedValue({ lifecycleVersion: 3, impactToken: 'impact-v3', affectedLearnerCount: 2, openTaskCount: 0, scheduledTaskCount: 0, runningInstanceCount: 0, taskIntegration: 'not_implemented' });
  mocks.update.mockResolvedValue(classA); mocks.bind.mockResolvedValue(classA); mocks.unbind.mockResolvedValue({ lostAccess: true }); mocks.learner.mockResolvedValue(learner);
  mocks.transfer.mockResolvedValue({ transferred: true }); mocks.restore.mockResolvedValue({ restored: true }); mocks.remove.mockResolvedValue({ removed: true });
  mocks.operations.mockResolvedValue({items:[completed],total:1,page:1,pageSize:25}); mocks.reconcile.mockResolvedValue(completed); mocks.create.mockResolvedValue(completed); mocks.operation.mockResolvedValue(completed); mocks.credential.mockResolvedValue({ operationId: 'operation', userId: 'new-student', username: 'student02', classId: 'a', classCode: 'CLASS-A', className: '一班', password: 'new-secret', expiresAt: '2099-01-01T00:00:00Z' });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => undefined });
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false });
});
afterEach(() => { cleanup(); window.sessionStorage.clear(); delete document.documentElement.dataset.platformTheme; });
function showClass(overrides = {}) { return render(<TeachingClassDetailDialog initialTab="teachers" classRow={classA} token="token" profile={teacher} workspaceId="space-a" isPlatformAdmin={false} writable onClose={close} onChanged={changed} onNotice={notice} {...overrides} />); }
function showLearner() { return render(<TeachingLearnerDetailDialog learner={learner} classes={[classA, classB]} token="token" profile={teacher} workspaceId="space-a" isPlatformAdmin={false} writable onClose={close} onChanged={changed} onNotice={notice} />); }

describe('M03 class management', () => {
  it.each(['cel', 'data-dense'])('keeps class details and candidates without exposing cloud space in %s', async theme => {
    document.documentElement.dataset.platformTheme = theme; showClass(); await screen.findByText('王老师');
    expect(screen.queryByText('内部云账号')).toBeNull(); expect(screen.queryByText('老师账号 ID')).toBeNull();
    const input = screen.getByRole('combobox', { name: '共管老师' });
    fireEvent.change(input, { target: { value: '赵' } });
    fireEvent.click(await screen.findByRole('option', { name: '赵老师（zhao）' }));
    const candidateCalls = mocks.candidates.mock.calls.length;
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)); });
    expect((input as HTMLInputElement).value).toBe('赵老师（zhao）');
    expect(mocks.candidates).toHaveBeenCalledTimes(candidateCalls);
    fireEvent.click(screen.getByRole('button', { name: '绑定老师' }));
    await waitFor(() => expect(mocks.bind).toHaveBeenCalledWith(expect.any(String), 'token', 'a', 'new-teacher', expect.objectContaining({ workspaceId: 'space-a' })));
    await waitFor(() => expect(screen.getByRole('combobox', { name: '共管老师' })).toHaveProperty('disabled', false));
  });
  it('previews shortened expiry and sends the acknowledged current version', async () => {
    showClass({ initialTab: 'learners' }); await waitFor(() => expect(screen.getByLabelText('修改班级到期时间')).toHaveProperty('disabled', false));
    fireEvent.change(screen.getByLabelText('修改班级到期时间'), { target: { value: '2099-01-01 10:00' } });
    fireEvent.click(screen.getByRole('button', { name: '查看期限影响' }));
    await screen.findByText(/缩短期限将影响 2 名学员/); expect(mocks.update).not.toHaveBeenCalled();
    expect(screen.getByText(/到期后停止登录并自动收卷/)).toBeTruthy();
    expect(screen.queryByText(/进行中任务 0|运行实例 0|尚未接入/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '确认缩短并保存' }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith(expect.any(String), 'token', 'a', expect.objectContaining({ expectedVersion: 3, impactToken: 'impact-v3', confirmImpact: true }), expect.objectContaining({ workspaceId: 'space-a' })));
  });
  it('invalidates an impact preview when the requested date changes', async () => {
    showClass({ initialTab: 'learners' }); await waitFor(() => expect(screen.getByLabelText('修改班级到期时间')).toHaveProperty('disabled', false)); fireEvent.change(screen.getByLabelText('修改班级到期时间'), { target: { value: '2099-01-01 10:00' } });
    fireEvent.click(screen.getByRole('button', { name: '查看期限影响' })); await screen.findByText(/缩短期限将影响 2 名学员/);
    fireEvent.change(screen.getByLabelText('修改班级到期时间'), { target: { value: '2099-02-01 10:00' } });
    expect(screen.queryByText(/缩短期限将影响 2 名学员/)).toBeNull(); expect(screen.getByRole('button', { name: '查看期限影响' })).toBeTruthy();
  });
  it('requires confirmation before self-unbinding and closes lost access', async () => {
    showClass(); fireEvent.click(within(await screen.findByRole('row', { name: /王老师/ })).getByRole('button', { name: '解除绑定' }));
    expect(mocks.unbind).not.toHaveBeenCalled(); expect(screen.getByText(/解除后你将失去该班管理权限/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认解除' }));
    await waitFor(() => expect(mocks.unbind).toHaveBeenCalledWith(expect.any(String), 'token', 'a', 'teacher', true, expect.objectContaining({ workspaceId: 'space-a' })));
    await waitFor(() => expect(close).toHaveBeenCalled());
  });
  it('keeps write controls disabled for read-only permission', async () => {
    showClass({ writable: false }); await screen.findByText('王老师');
    expect((screen.getByRole('button', { name: '绑定老师' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: '保存班级' })).toBeNull(); expect(mocks.candidates).not.toHaveBeenCalled();
  });
  it('shows an unbind failure and leaves the teacher list available for another operation', async () => {
    mocks.unbind.mockRejectedValueOnce(new Error('最后一位有效老师不能解除绑定。'));
    showClass();
    await screen.findByText('王老师');
    const colleague = within(screen.getByRole('row', { name: /李老师/ }));
    fireEvent.click(colleague.getByRole('button', { name: '解除绑定' }));
    fireEvent.click(screen.getByRole('button', { name: '确认解除' }));
    await screen.findByText('最后一位有效老师不能解除绑定。');
    expect(screen.queryByRole('button', { name: '确认解除' })).toBeNull();
    expect(colleague.getByRole('button', { name: '解除绑定' })).toHaveProperty('disabled', false);
    fireEvent.click(colleague.getByRole('button', { name: '解除绑定' }));
    fireEvent.click(screen.getByRole('button', { name: '确认解除' }));
    await waitFor(() => expect(mocks.unbind).toHaveBeenCalledTimes(2));
  });
});

describe('M03 learner management', () => {
  it('transfers the stable learner with both class revisions only after confirmation', async () => {
    showLearner(); await screen.findByRole('button', { name: '预览调班' });
    expect(screen.queryByText('账号标识')).toBeNull();
    fireEvent.keyDown(screen.getByRole('combobox', { name: '调班目标班级' }), { key: 'ArrowDown' }); fireEvent.click(await screen.findByRole('option', { name: '二班（CLASS-B）' }));
    fireEvent.click(screen.getByRole('button', { name: '预览调班' })); expect(mocks.transfer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '确认调班' }));
    await waitFor(() => expect(mocks.transfer).toHaveBeenCalledWith(expect.any(String), 'token', 'a', 'student-id', { targetClassId: 'b', username: 'student01', expectedVersion: 3, targetExpectedVersion: 5 }, expect.objectContaining({ workspaceId: 'space-a' })));
  });
  it('shows class-only and manual block reasons without claiming automatic recovery', async () => {
    mocks.learner.mockResolvedValue({ ...learner, status: 'disabled', accessBlockReasons: ['class_expired:a:version', 'manual_disabled'], syncSummary: { pending: 1, failed: 0 } });
    showLearner(); await screen.findByText('账号被手工禁用'); expect(screen.getByText('班级已到期')).toBeTruthy(); expect(screen.getByText('当前访问受限')).toBeTruthy();
  });
  it('creates a username-only learner and custom password with class revision, then reads the saved value', async () => {
    render(<TeachingLearnerCreateDialog classes={[classA]} token="token" workspaceId="space-a" isPlatformAdmin={false} onClose={close} onCreated={changed} />);
    fireEvent.change(screen.getByLabelText('新学员用户名'), { target: { value: 'student02' } });
    fireEvent.change(screen.getByLabelText('新学员初始密码'), { target: { value: 'custom-password' } }); fireEvent.click(screen.getByRole('button', { name: '创建学员' }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledWith(expect.any(String), 'token', 'a', expect.objectContaining({ username: 'student02', displayName: 'student02', password: 'custom-password', expectedVersion: 3 }), expect.objectContaining({ workspaceId: 'space-a' })));
    await screen.findByDisplayValue('new-secret');
    expect(screen.queryByRole('button', { name: '刷新开通状态' })).toBeNull();
    expect(screen.getByText(completed.id).closest('details')).toHaveProperty('open', false);
    expect(mocks.credential).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '关闭密码' }));
    expect(screen.queryByDisplayValue('new-secret')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '查看密码' }));
    await screen.findByDisplayValue('new-secret');
    expect(mocks.credential).toHaveBeenCalledTimes(2);
  });
  it('stores only a scoped recovery ID and reopens the original receipt after an unknown response', async () => {
    mocks.create.mockRejectedValue(new Error('超时')); mocks.operation.mockRejectedValue(new Error('结果未知'));
    const view = render(<TeachingLearnerCreateDialog actorId="teacher" classes={[classA]} token="token" workspaceId="space-a" isPlatformAdmin={false} onClose={close} onCreated={changed} />);
    fireEvent.change(screen.getByLabelText('新学员用户名'), { target: { value: '中文学员' } });
    fireEvent.change(screen.getByLabelText('新学员初始密码'), { target: { value: 'private-password' } });
    fireEvent.click(screen.getByRole('button', { name: '创建学员' }));
    await screen.findByRole('button', { name: '重试本次创建' });
    const id = mocks.create.mock.calls[0][3].operationId;
    expect(mocks.create.mock.calls[0][3]).toMatchObject({ username: '中文学员', displayName: '中文学员' });
    expect(window.sessionStorage.getItem('teaching-learner-operations:teacher:space-a')).toBe(JSON.stringify([id]));
    expect(JSON.stringify(window.sessionStorage)).not.toContain('private-password');
    expect(JSON.stringify(window.sessionStorage)).not.toContain('中文学员');
    view.unmount();
    mocks.operation.mockResolvedValue({ ...completed, id, operationId: id });
    mocks.operations.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 25 });
    const selected = vi.fn();
    render(<TeachingLearnerOperationsDialog actorId="teacher" token="token" workspaceId="space-a" isPlatformAdmin={false} onClose={close} onSelect={selected} />);
    fireEvent.click(await screen.findByRole('button', { name: '继续原操作' }));
    expect(selected).toHaveBeenCalledWith(expect.objectContaining({ id }));
    expect(mocks.create).toHaveBeenCalledTimes(1);
    window.sessionStorage.clear();
  });
  it('omits password for random creation and keeps one operation id on an unknown response', async () => {
    mocks.create.mockRejectedValue(new Error('超时')); mocks.operation.mockRejectedValue(new Error('未知'));
    render(<TeachingLearnerCreateDialog classes={[classA]} token="token" workspaceId="space-a" isPlatformAdmin={false} onClose={close} onCreated={changed} />);
    fireEvent.change(screen.getByLabelText('新学员用户名'), { target: { value: 'student02' } });
    fireEvent.click(screen.getByRole('button', { name: '创建学员' })); await screen.findByRole('button', { name: '重试本次创建' });
    expect((screen.getByLabelText('新学员用户名') as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByLabelText('新学员姓名')).toBeNull();
    expect((screen.getByRole('combobox', { name: '新学员所属班级' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '重试本次创建' })); await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(2));
    expect(mocks.create.mock.calls[0][3].operationId).toBe(mocks.create.mock.calls[1][3].operationId); expect(mocks.create.mock.calls[0][3].password).toBeUndefined();
  });
  it.each([400, 409, 422])('allows correcting a rejected creation after confirming no operation exists for HTTP %s', async status => {
    mocks.create.mockRejectedValueOnce(new AdminApiError(status, '请修正学员资料。')).mockResolvedValueOnce(completed);
    mocks.operation.mockRejectedValueOnce(new AdminApiError(404, '操作不存在。'));
    render(<TeachingLearnerCreateDialog classes={[classA]} token="token" workspaceId="space-a" isPlatformAdmin={false} onClose={close} onCreated={changed} />);
    fireEvent.change(screen.getByLabelText('新学员用户名'), { target: { value: 'student02' } });
   
    fireEvent.click(screen.getByRole('button', { name: '创建学员' }));
    await screen.findByText('请修正学员资料。');
    expect((screen.getByLabelText('新学员用户名') as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByRole('combobox', { name: '新学员所属班级' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(screen.getByLabelText('新学员用户名'), { target: { value: 'student03' } });
    fireEvent.click(screen.getByRole('button', { name: '创建学员' }));
    await screen.findByDisplayValue('new-secret');
    expect(mocks.create.mock.calls[0][3].operationId).not.toBe(mocks.create.mock.calls[1][3].operationId);
    expect(mocks.create.mock.calls[1][3].username).toBe('student03');
  });
  it('keeps the original request locked when a rejection cannot be confirmed', async () => {
    mocks.create.mockRejectedValue(new AdminApiError(400, '请求资料无效。'));
    mocks.operation.mockRejectedValue(new Error('身份记录查询超时。'));
    render(<TeachingLearnerCreateDialog classes={[classA]} token="token" workspaceId="space-a" isPlatformAdmin={false} onClose={close} onCreated={changed} />);
    fireEvent.change(screen.getByLabelText('新学员用户名'), { target: { value: 'student02' } });
   
    fireEvent.click(screen.getByRole('button', { name: '创建学员' }));
    await screen.findByRole('button', { name: '重试本次创建' });
    expect((screen.getByLabelText('新学员用户名') as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '重试本次创建' }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(2));
    expect(mocks.create.mock.calls[0][3]).toEqual(mocks.create.mock.calls[1][3]);
  });
});

describe('M03 persisted management recovery', () => {
  it('displays effective expiry and unassigned states even while the directory status is active', () => {
    expect(learnerStateLabel({ ...learner, status: 'active', accountState: 'expired' })).toBe('已停用');
    expect(learnerStateLabel({ ...learner, accountState: 'active', expiresAt: '2000-01-01T00:00:00Z' })).toBe('已停用');
    expect(learnerStateLabel({ ...learner, accountState: 'active', classes: [{ id: 'a', name: '一班', expiresAt: '2000-01-01T00:00:00Z' }] })).toBe('已停用');
    expect(learnerAccountState({ ...learner, classes: [], currentClassId: null })).toBe('unassigned');
    expect(learnerStateLabel({ ...learner, accessBlockReasons: ['manual_disabled'] })).toBe('已停用');
  });
  it('opens a persisted receipt and reads it without creating another account', async () => {
    const selected = vi.fn();
    const list = render(<TeachingLearnerOperationsDialog token="token" workspaceId="space-a" isPlatformAdmin={false} onClose={close} onSelect={selected} />);
    fireEvent.click(await screen.findByRole('button', { name: '查看记录' }));
    expect(selected).toHaveBeenCalledWith(completed);
    list.unmount();
    render(<TeachingLearnerCreateDialog initialOperation={completed} classes={[classA]} token="token" workspaceId="space-a" isPlatformAdmin={false} onClose={close} onCreated={changed} />);
    await screen.findByDisplayValue('new-secret');
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it('requires an administrator to explicitly confirm the original identity before reconciliation', async () => {
    const pending = { ...completed, state: 'identity_unconfirmed', updatedAt: '2026-11-13T00:00:00.000Z', requiresReview: true,
      reconciliation: { username: 'learner-stable-id', subject: null, issuer: 'https://identity.example.test' },
      allowedActions: { retry: false, reconcile: true, claimCredential: false } };
    render(<TeachingLearnerCreateDialog initialOperation={pending} classes={[classA]} token="admin" workspaceId="space-a" isPlatformAdmin onClose={close} onCreated={changed} />);
    expect(screen.getByRole('button', { name: '刷新开通状态' })).toBeTruthy();
    const action = screen.getByRole('button', { name: '核验并继续' }) as HTMLButtonElement;
    expect(action.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('身份编号（subject）'), { target: { value: 'verified-subject' } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(action);
    await waitFor(() => expect(mocks.reconcile).toHaveBeenCalledWith(expect.any(String), 'admin', 'operation',
      { subject: 'verified-subject', expectedUpdatedAt: pending.updatedAt }, expect.objectContaining({ workspaceId: 'space-a' })));
  });
  it('continues a persisted receipt from the next page and retries a failed page request', async () => {
    const later = { ...completed, id: 'later-operation', operationId: 'later-operation', displayName: '第二页学员' };
    mocks.operations.mockResolvedValueOnce({ items: [completed], total: 26, page: 1, pageSize: 25 })
      .mockRejectedValueOnce(new Error('第二页暂不可用。'))
      .mockResolvedValueOnce({ items: [later], total: 26, page: 2, pageSize: 25 });
    const selected = vi.fn();
    render(<TeachingLearnerOperationsDialog token="token" workspaceId="space-a" isPlatformAdmin={false} onClose={close} onSelect={selected} />);
    await screen.findByRole('button', { name: '查看记录' });
    fireEvent.click(screen.getByRole('link', { name: '下一页' }));
    expect(screen.queryByRole('group', { name: '学员账号操作记录分页' })).toBeNull();
    await screen.findByText('第二页暂不可用。');
    expect(screen.queryByRole('button', { name: '查看记录' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试加载' }));
    expect(screen.queryByRole('group', { name: '学员账号操作记录分页' })).toBeNull();
    await screen.findByText('第二页学员');
    expect(mocks.operations.mock.calls.map(call => call[2])).toEqual([1, 2, 2]);
    fireEvent.click(screen.getByRole('button', { name: '查看记录' }));
    expect(selected).toHaveBeenCalledWith(later);
    expect(screen.getByRole('link', { name: '下一页' }).getAttribute('aria-disabled')).toBe('true');
  });
  it.each(['class', 'alias'])('clears a same-id password view when refreshed learner %s changes and rereads the current account', async change => {
    const password = crypto.randomUUID();
    const nextLearner = change === 'class'
      ? { ...learner, currentClassId: classB.id, classes: [{ id: classB.id, name: classB.name, current: true }] }
      : { ...learner, username: '新的业务用户名' };
    const saved = { operationId: 'saved-op', userId: learner.id, username: learner.username, classId: classA.id,
      className: classA.name, classCode: classA.code, password, passwordSetAt: null, passwordMeaning: 'platform_last_set' };
    mocks.passwordRecord.mockResolvedValueOnce(saved).mockResolvedValueOnce({ ...saved, username: nextLearner.username,
      classId: nextLearner.currentClassId, className: change === 'class' ? classB.name : classA.name });
    const props = { learner, classes: [classA, classB], token: 'token', profile: teacher, workspaceId: 'space-a', writable: true,
      onClose: close, onChanged: changed, onNotice: notice };
    const view = render(<TeachingLearnerDetailDialog {...props} isPlatformAdmin={false} />);
    await screen.findByRole('button', { name: '查看密码' });
    fireEvent.click(screen.getByRole('button', { name: '查看密码' }));
    await screen.findByDisplayValue(password);
    const oldRead = mocks.passwordRecord.mock.calls[0][3].signal as AbortSignal;
    mocks.learner.mockResolvedValueOnce(nextLearner);
    // Existing detail revalidation refreshes this same user without changing the password request target.
    view.rerender(<TeachingLearnerDetailDialog {...props} isPlatformAdmin />);
    await screen.findByRole('button', { name: '查看密码' });
    await waitFor(() => expect(oldRead.aborted).toBe(true));
    expect(screen.queryByDisplayValue(password)).toBeNull();
    expect(mocks.passwordRecord).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '查看密码' }));
    await screen.findByDisplayValue(password);
    const passwordView = within(screen.getByRole('region', { name: '账号密码' }));
    expect(passwordView.queryByText(nextLearner.username)).toBeNull();
    expect(passwordView.queryByText(change === 'class' ? classB.name : classA.name)).toBeNull();
    expect(passwordView.getByLabelText(`${nextLearner.username}的密码`)).toBeTruthy();
    expect(mocks.passwordRecord).toHaveBeenCalledTimes(2);
    expect(mocks.passwordRecord.mock.calls.every(call => call[2] === learner.id)).toBe(true);
  });
  it('restores an unassigned learner to a selected current class after confirmation', async () => {
    mocks.learner.mockResolvedValue({ ...learner, currentClassId: null, classes: [], accountState: 'unassigned' });
    showLearner();
    await screen.findByText('恢复班级关系');
    fireEvent.keyDown(screen.getByRole('combobox', { name: '调班目标班级' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: '二班（CLASS-B）' }));
    fireEvent.click(screen.getByRole('button', { name: '恢复到班级' }));
    expect(mocks.restore).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '确认恢复' }));
    await waitFor(() => expect(mocks.restore).toHaveBeenCalledWith(expect.any(String), 'token', 'b', 'student-id',
      { username: 'student01', expectedVersion: 5 }, expect.objectContaining({ workspaceId: 'space-a' })));
    await waitFor(() => expect(close).toHaveBeenCalled());
  });
});
