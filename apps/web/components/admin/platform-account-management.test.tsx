import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminProfile } from '@/lib/admin-types';
import type { IdentityOperation, PlatformAccount, PlatformAccountDetail, PlatformRole } from '@/lib/platform-accounts-api';

const mocks = vi.hoisted(() => ({
  accounts: vi.fn(), rolesPage: vi.fn(), roleDetail: vi.fn(), audit: vi.fn(), detail: vi.fn(), roles: vi.fn(), permissions: vi.fn(), impact: vi.fn(), saveRole: vi.fn(), create: vi.fn(), resetPassword: vi.fn(), claim: vi.fn(), accountPassword: vi.fn(), learnerPassword: vi.fn(), operation: vi.fn(), preview: vi.fn(), reconcile: vi.fn(), retry: vi.fn(), spaces: vi.fn(),
  profile: { value: null as AdminProfile | null }, session: { profile: { id: 'admin' }, token: 'token', isReady: true, isAdmin: true },
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }) }));
vi.mock('./use-admin-session', () => ({ useAdminSession: () => mocks.session }));
vi.mock('./cloud-workspace-provider', () => ({ useCloudWorkspace: () => ({ profile: mocks.profile.value, isReady: true }) }));
vi.mock('@/lib/admin-api', async original => ({ ...await original<typeof import('@/lib/admin-api')>(), fetchCloudWorkspaces: mocks.spaces }));
vi.mock('@/lib/platform-accounts-api', async original => ({ ...await original<typeof import('@/lib/platform-accounts-api')>(),
  fetchPlatformAccounts: mocks.accounts, fetchPlatformAudit: mocks.audit, fetchPlatformAccount: mocks.detail, fetchPlatformRoles: mocks.roles, fetchPlatformRolesPage: mocks.rolesPage, fetchPlatformRole: mocks.roleDetail, fetchPermissionCatalog: mocks.permissions,
  fetchRoleImpact: mocks.impact, savePlatformRole: mocks.saveRole, createPlatformAccount: mocks.create, resetPlatformAccountPassword: mocks.resetPassword, claimIdentityCredential: mocks.claim, readPlatformAccountPassword: mocks.accountPassword,
  fetchIdentityOperation: mocks.operation, previewPlatformIdentity: mocks.preview, reconcileIdentityOperation: mocks.reconcile, retryIdentityOperation: mocks.retry,
}));

vi.mock('@/lib/teaching-api', async original => ({ ...await original<typeof import('@/lib/teaching-api')>(), readTeachingLearnerPassword: mocks.learnerPassword }));

import { AdminApiError } from '@/lib/admin-api';
import { AuthorizationRoleDetailScreen } from './authorization-role-detail-screen';
import { AuthorizationRolesScreen } from './authorization-roles-screen';
import { IdentityOperationPanel } from './identity-operation-panel';
import { PlatformAccountsScreen } from './platform-accounts-screen';
import { PlatformAccountCreateDialog } from './platform-account-create-dialog';
import { PlatformAccountDetailDialog } from './platform-account-detail-dialog';
import { auditDifference, PlatformAuditScreen } from './platform-audit-screen';

const role: PlatformRole = { id: 'custom-observer', key: 'custom-observer', name: '观察员', description: '只读工作台', preset: false, revision: 1, permissions: ['account.self.read'], availableScopes: ['platform'], assignmentCount: 1 };
const teacher: PlatformRole = { ...role, id: 'teacher', key: 'teacher', name: '老师', preset: true, availableScopes: ['workspace', 'class'] };
const permission = { key: 'account.self.read', label: '查看本人账号', customizable: true, availableScopes: ['platform', 'workspace', 'class'] };
const space = { id: 'fixed-a', displayName: '教学空间 A', provider: 'alibaba_cloud' as const, isReadOnly: false, accountUid: '123', isDefault: true };
const accountRow: PlatformAccount = { id: 'teacher-a', loginUsername: 'teacher-a', displayName: '张老师', status: 'active', accountLifecycle: 'staff', cloudWorkspaceId: space.id,
  cloudWorkspace: space, assignments: [], classes: [], createdAt: '2026-11-13T00:00:00.000Z' };
const auditRow = { id: 'audit-a', createdAt: '2026-11-13T00:00:00.000Z', action: 'platform_account_create',
  targetKind: 'platform_account', targetId: 'teacher-a', targetName: '张老师', result: 'success' };
function operation(overrides: Partial<IdentityOperation> = {}): IdentityOperation {
  return { id: 'operation-one', status: 'completed', kind: 'create', retryable: false, requiresReview: false, affectedClasses: [], allowedActions: ['credential'],
    reconciliation: { subject: null, username: 'new-teacher', cloudWorkspaceId: 'fixed-a', roles: [], status: null, expectedUpdatedAt: '2026-11-13T00:00:00.000Z' }, ...overrides };
}
beforeEach(() => {
  vi.clearAllMocks(); vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }); window.sessionStorage.clear(); window.localStorage.clear();
  mocks.profile.value = { id: 'admin', username: 'admin', role: 'admin', isPlatformManager: true, rbacMode: 'enforce' };
  mocks.session.profile = { id: 'admin' };
  mocks.accounts.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20 });
  mocks.audit.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20 });
  mocks.rolesPage.mockResolvedValue({ items: [role, teacher], total: 2, page: 1, pageSize: 20 }); mocks.roleDetail.mockResolvedValue(role);
  mocks.roles.mockResolvedValue([role, teacher]); mocks.permissions.mockResolvedValue([permission]); mocks.spaces.mockResolvedValue([space]);
  mocks.operation.mockRejectedValue(new Error('未找到操作'));
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete document.documentElement.dataset.platformTheme; });

async function openRoleEditor() {
  render(<AuthorizationRoleDetailScreen roleId={role.id} initialEdit />);
  fireEvent.click(await screen.findByRole('button', { name: '查看影响并继续' }));
}
describe('platform account and role safety flows', () => {
  it('requires a verified platform administrator rather than the legacy admin flag', async () => {
    mocks.profile.value = { ...mocks.profile.value!, isPlatformManager: false };
    render(<PlatformAccountsScreen />);
    expect(screen.getByText('当前账号无权管理平台用户。')).toBeTruthy();
    expect(mocks.accounts).not.toHaveBeenCalled(); expect(mocks.spaces).not.toHaveBeenCalled();
  });
  it('keeps shadow mode read-only and loads lists without a render loop', async () => {
    mocks.profile.value = { ...mocks.profile.value!, rbacMode: 'shadow' };
    render(<PlatformAccountsScreen />);
    await screen.findByText('暂无平台用户');
    expect(screen.getByRole('button', { name: '创建账号' })).toHaveProperty('disabled', true);
    expect(mocks.accounts).toHaveBeenCalledTimes(1);
  });
  it('refuses an impact revision that differs from the editor source', async () => {
    mocks.impact.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20, revision: 2 });
    await openRoleEditor();
    await screen.findByText('角色或关联授权已变化，请重新核对当前角色与影响范围。');
    expect(screen.queryByRole('checkbox', { name: '确认角色变更影响' })).toBeNull();
    expect(screen.getByRole('button', { name: '查看影响并继续' })).toHaveProperty('disabled', true);
    expect(mocks.saveRole).not.toHaveBeenCalled();
  });
  it('clears confirmation when an impact page reports a newer revision', async () => {
    mocks.impact.mockResolvedValueOnce({ items: [], total: 21, page: 1, pageSize: 20, revision: 1 })
      .mockResolvedValueOnce({ items: [], total: 21, page: 2, pageSize: 20, revision: 2 });
    await openRoleEditor();
    fireEvent.click(await screen.findByRole('checkbox', { name: '确认角色变更影响' }));
    const dialog = screen.getByRole('region', { name: '角色变更影响' });
    fireEvent.click(within(dialog).getByRole('link', { name: '下一页' }));
    await screen.findByText('角色或关联授权已变化，请重新核对当前角色与影响范围。');
    expect(screen.queryByRole('button', { name: '保存角色' })).toBeNull();
    expect(mocks.saveRole).not.toHaveBeenCalled();
  });
  it('saves a confirmed edit with the source revision and Chinese permission names', async () => {
    mocks.impact.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20, revision: 1 }); mocks.saveRole.mockResolvedValue({ id: role.id });
    await openRoleEditor();
    const heading = await screen.findByRole('heading', { name: '本次变更影响 0 项用户授权' });
    expect(document.activeElement).toBe(heading);
    expect(screen.getByRole('button', { name: '保存角色' })).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByRole('checkbox', { name: '确认角色变更影响' }));
    fireEvent.click(screen.getByRole('button', { name: '保存角色' }));
    await waitFor(() => expect(mocks.saveRole).toHaveBeenCalledWith(expect.any(String), 'token', role.id, expect.objectContaining({ expectedVersion: 1 }), expect.any(AbortSignal)));
    expect(screen.queryByText('account.self.read')).toBeNull();
  });
  it('retains one create operation ID after an unconfirmed request and includes role revisions', async () => {
    mocks.create.mockRejectedValueOnce(new Error('连接中断')).mockResolvedValueOnce(operation());
    const submitted = vi.fn();
    render(<PlatformAccountCreateDialog mode="create" token="token" roles={[role]} onIntent={vi.fn()} onClose={vi.fn()} onSubmitted={submitted} />);
    fireEvent.change(screen.getByRole('textbox', { name: '用户名' }), { target: { value: 'new-teacher' } });
    fireEvent.change(screen.getByRole('textbox', { name: '姓名' }), { target: { value: '张老师' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '选择观察员' }));
    // A non-admin custom role must have an explicit fixed space; this form cannot submit yet.
    expect(screen.getByRole('button', { name: '创建账号' })).toHaveProperty('disabled', true);
    cleanup();
    render(<PlatformAccountCreateDialog mode="create" token="token" roles={[{ ...role, key: 'platform_admin', name: '平台管理员', preset: true }]} onIntent={vi.fn()} onClose={vi.fn()} onSubmitted={submitted} />);
    fireEvent.change(screen.getByRole('textbox', { name: '用户名' }), { target: { value: 'new-teacher' } });
    fireEvent.change(screen.getByRole('textbox', { name: '姓名' }), { target: { value: '张老师' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '选择平台管理员' }));
    fireEvent.click(screen.getByRole('button', { name: '创建账号' }));
    fireEvent.click(await screen.findByRole('button', { name: '重试本次提交' }));
    await waitFor(() => expect(submitted).toHaveBeenCalled());
    expect(mocks.create.mock.calls[0][2].operationId).toBe(mocks.create.mock.calls[1][2].operationId);
    expect(mocks.create.mock.calls[0][2].roles[0]).toMatchObject({ expectedRevision: 1, scopeType: 'platform' });
  });
  it('opens the newly created staff password through the normal account-list flow and rereads it after closing', async () => {
    const password = crypto.randomUUID();
    mocks.roles.mockResolvedValue([{ ...role, key: 'platform_admin', name: '平台管理员' }]);
    mocks.create.mockResolvedValue(operation({ credentialAvailable: true }));
    mocks.claim.mockResolvedValue({ operationId: 'operation-one', userId: 'new-user', username: 'new-teacher', password, passwordSetAt: null, passwordMeaning: 'platform_last_set' });
    render(<PlatformAccountsScreen />);
    fireEvent.click(await screen.findByRole('button', { name: '创建账号' }));
    const form = within(await screen.findByRole('dialog', { name: '创建职工账号' }));
    fireEvent.change(form.getByRole('textbox', { name: '用户名' }), { target: { value: 'new-teacher' } });
    fireEvent.change(form.getByRole('textbox', { name: '姓名' }), { target: { value: '张老师' } });
    fireEvent.click(form.getByRole('checkbox', { name: '选择平台管理员' }));
    fireEvent.click(form.getByRole('button', { name: '创建账号' }));
    await screen.findByDisplayValue(password);
    expect(mocks.create).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '关闭密码' }));
    expect(screen.queryByDisplayValue(password)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '查看密码' }));
    await screen.findByDisplayValue(password);
    expect(mocks.claim).toHaveBeenCalledTimes(2);
  });
  it('claims credentials only on an explicit action and clears them on hide', async () => {
    mocks.claim.mockResolvedValue({ username: 'new-teacher', password: 'private-password' });
    render(<IdentityOperationPanel operation={operation({ credentialAvailable: true })} token="token" writable onUpdate={vi.fn()} onNotice={vi.fn()} />);
    expect(mocks.claim).not.toHaveBeenCalled(); expect(screen.queryByDisplayValue('private-password')).toBeNull();
    expect(screen.getByDisplayValue('••••••••••••')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '查看密码' }));
    const password = await screen.findByLabelText('new-teacher的密码');
    expect(password).toHaveProperty('type', 'text');
    fireEvent.click(screen.getByRole('button', { name: '隐藏密码' }));
    await waitFor(() => expect(screen.queryByDisplayValue('private-password')).toBeNull());
    expect(mocks.claim).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '查看密码' }));
    await screen.findByDisplayValue('private-password');
    expect(mocks.claim).toHaveBeenCalledTimes(2);
  });
  it('shows only the recovery action allowed by the server', () => {
    const view = render(<IdentityOperationPanel operation={operation({ status: 'failed', errorCode: 'password_policy', allowedActions: [], credentialAvailable: false })} token="token" writable onUpdate={vi.fn()} onNotice={vi.fn()} />);
    expect(screen.queryByRole('button', { name: '重试原操作' })).toBeNull();
    view.rerender(<IdentityOperationPanel operation={operation({ status: 'pending_verification', requiresReview: true, allowedActions: ['reconcile'] })} token="token" writable onUpdate={vi.fn()} onNotice={vi.fn()} />);
    expect(screen.getByRole('button', { name: '核验并继续' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '重试原操作' })).toBeNull();
  });
  it('requires identity preview and confirmation before reconciling the same operation', async () => {
    mocks.preview.mockResolvedValue({ subject: 'subject-a', issuer: 'https://identity.invalid', username: 'new-teacher', displayName: '张老师', enabled: true, managedUserId: null });
    mocks.reconcile.mockResolvedValue(operation()); const update = vi.fn();
    render(<IdentityOperationPanel operation={operation({ status: 'pending_verification', requiresReview: true, allowedActions: ['reconcile'] })} token="token" writable onUpdate={update} onNotice={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '核验并继续' }));
    expect(screen.getByRole('button', { name: '确认核验并继续' })).toHaveProperty('disabled', true);
    fireEvent.change(screen.getByRole('textbox', { name: '核验身份编号' }), { target: { value: 'subject-a' } });
    fireEvent.click(screen.getByRole('button', { name: '读取并核对' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: '确认核验结果' }));
    fireEvent.click(screen.getByRole('button', { name: '确认核验并继续' }));
    await waitFor(() => expect(mocks.reconcile).toHaveBeenCalledWith(expect.any(String), 'token', 'operation-one', expect.objectContaining({ subject: 'subject-a', expectedUpdatedAt: '2026-11-13T00:00:00.000Z' }), expect.any(AbortSignal)));
    expect(update).toHaveBeenCalled();
  });
  it('discards the previous impact and confirmation if a page cannot be verified', async () => {
    mocks.impact.mockResolvedValueOnce({ items: [], total: 21, page: 1, pageSize: 20, revision: 1 })
      .mockRejectedValueOnce(new Error('影响预览连接中断'));
    await openRoleEditor();
    fireEvent.click(await screen.findByRole('checkbox', { name: '确认角色变更影响' }));
    fireEvent.click(within(screen.getByRole('region', { name: '角色变更影响' })).getByRole('link', { name: '下一页' }));
    await screen.findByText('影响预览连接中断');
    expect(screen.queryByRole('checkbox', { name: '确认角色变更影响' })).toBeNull();
    expect(screen.queryByRole('button', { name: '保存角色' })).toBeNull();
    expect(mocks.saveRole).not.toHaveBeenCalled();
  });
  it('leaves custom password policy enforcement to the identity service', async () => {
    mocks.create.mockResolvedValue(operation());
    render(<PlatformAccountCreateDialog mode="create" token="token" roles={[{ ...role, key: 'platform_admin', name: '平台管理员', preset: true }]} onIntent={vi.fn()} onClose={vi.fn()} onSubmitted={vi.fn()} />);
    fireEvent.change(screen.getByRole('textbox', { name: '用户名' }), { target: { value: 'new-teacher' } });
    fireEvent.change(screen.getByRole('textbox', { name: '姓名' }), { target: { value: '张老师' } });
    fireEvent.change(screen.getByLabelText('初始密码'), { target: { value: 'service-policy-value' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '选择平台管理员' }));
    expect(screen.getByLabelText('初始密码').getAttribute('minlength')).toBeNull();
    expect(screen.getByLabelText('初始密码').getAttribute('pattern')).toBeNull();
    expect(screen.queryByText(/至少12位|大小写|数字符号/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '创建账号' }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledWith(expect.any(String), 'token', expect.objectContaining({ password: 'service-policy-value' }), expect.any(AbortSignal), undefined));
  });
  it('does not expose credential claiming when the server omits the credential action', () => {
    render(<IdentityOperationPanel operation={operation({ credentialAvailable: true, allowedActions: [] })} token="token" writable onUpdate={vi.fn()} onNotice={vi.fn()} />);
    expect(screen.queryByRole('button', { name: '查看密码' })).toBeNull();
    expect(screen.queryByText(/请在有效领取窗口内领取/)).toBeNull();
    expect(mocks.claim).not.toHaveBeenCalled();
  });
  it.each(['directory_outcome_unknown', 'role_changed', 'external_disabled'])('requires reconciliation instead of a blind retry for %s', errorCode => {
    render(<IdentityOperationPanel operation={operation({ status: 'pending', errorCode, retryable: true, allowedActions: ['reconcile'] })} token="token" writable onUpdate={vi.fn()} onNotice={vi.fn()} />);
    expect(screen.getByRole('button', { name: '核验并继续' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '重试原操作' })).toBeNull();
    expect(mocks.retry).not.toHaveBeenCalled();
  });
  it('retries only the original operation when permitted', async () => {
    mocks.retry.mockResolvedValue(operation());
    const update = vi.fn();
    render(<IdentityOperationPanel operation={operation({ status: 'pending', errorCode: 'directory_unavailable', retryable: true, allowedActions: ['retry'] })} token="token" writable onUpdate={update} onNotice={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '重试原操作' }));
    await waitFor(() => expect(mocks.retry).toHaveBeenCalledWith(expect.any(String), 'token', 'operation-one', expect.any(AbortSignal)));
    expect(update).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: '核验并继续' })).toBeNull();
  });
  it('requires an explicit external disable review before continuing the original status operation', async () => {
    mocks.preview.mockResolvedValue({ subject: 'subject-a', issuer: 'https://identity.invalid', username: 'new-teacher', displayName: '张老师', enabled: false, managedUserId: 'account-a' });
    mocks.reconcile.mockResolvedValue(operation());
    const pending = operation({ kind: 'status', status: 'pending', errorCode: 'external_disabled', allowedActions: ['reconcile'],
      reconciliation: { subject: 'subject-a', username: null, cloudWorkspaceId: 'fixed-a', roles: [], status: 'active', expectedUpdatedAt: '2026-11-13T00:00:00.000Z' } });
    render(<IdentityOperationPanel operation={pending} token="token" writable onUpdate={vi.fn()} onNotice={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '核验并继续' }));
    fireEvent.click(screen.getByRole('button', { name: '读取并核对' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: '确认核验结果' }));
    expect(screen.getByRole('button', { name: '确认核验并继续' })).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByRole('checkbox', { name: '核验外部停用原因' }));
    fireEvent.click(screen.getByRole('button', { name: '确认核验并继续' }));
    await waitFor(() => expect(mocks.reconcile).toHaveBeenCalledWith(expect.any(String), 'token', pending.id, expect.objectContaining({ subject: 'subject-a', confirmExternalDisabled: true }), expect.any(AbortSignal)));
  });
  it('confirms changed roles against their current revision during reconciliation', async () => {
    mocks.preview.mockResolvedValue({ subject: 'subject-a', issuer: 'https://identity.invalid', username: 'new-teacher', displayName: '张老师', enabled: true, managedUserId: null });
    mocks.roles.mockResolvedValue([{ ...teacher, revision: 7 }]); mocks.reconcile.mockResolvedValue(operation());
    const pending = operation({ status: 'pending', errorCode: 'role_changed', allowedActions: ['reconcile'],
      reconciliation: { subject: 'subject-a', username: 'new-teacher', cloudWorkspaceId: 'fixed-a', roles: [{ roleKey: 'teacher', scopeType: 'workspace', scopeId: 'fixed-a', expectedRevision: 1 }], status: null, expectedUpdatedAt: '2026-11-13T00:00:00.000Z' } });
    render(<IdentityOperationPanel operation={pending} token="token" writable onUpdate={vi.fn()} onNotice={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '核验并继续' }));
    fireEvent.click(screen.getByRole('button', { name: '读取并核对' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: '确认核验结果' }));
    fireEvent.click(screen.getByRole('button', { name: '确认核验并继续' }));
    await waitFor(() => expect(mocks.reconcile).toHaveBeenCalledWith(expect.any(String), 'token', pending.id, expect.objectContaining({ roles: [{ roleKey: 'teacher', scopeType: 'workspace', scopeId: 'fixed-a', expectedRevision: 7 }] }), expect.any(AbortSignal)));
  });
  it('closes a reconciliation form when the operation no longer allows continuing', async () => {
    const pending = operation({ status: 'pending_verification', allowedActions: ['reconcile'] });
    const view = render(<IdentityOperationPanel operation={pending} token="token" writable onUpdate={vi.fn()} onNotice={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '核验并继续' }));
    expect(screen.getByRole('dialog', { name: '核验并继续' })).toBeTruthy();
    view.rerender(<IdentityOperationPanel operation={{ ...pending, allowedActions: [] }} token="token" writable onUpdate={vi.fn()} onNotice={vi.fn()} />);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '核验并继续' })).toBeNull());
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });
  it('invalidates the preview when the operation reconciliation version changes', async () => {
    mocks.preview.mockResolvedValue({ subject: 'subject-a', issuer: 'https://identity.invalid', username: 'new-teacher', displayName: '张老师', enabled: true, managedUserId: null });
    const pending = operation({ status: 'pending_verification', allowedActions: ['reconcile'] });
    const view = render(<IdentityOperationPanel operation={pending} token="token" writable onUpdate={vi.fn()} onNotice={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '核验并继续' }));
    fireEvent.change(screen.getByRole('textbox', { name: '核验身份编号' }), { target: { value: 'subject-a' } });
    fireEvent.click(screen.getByRole('button', { name: '读取并核对' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: '确认核验结果' }));
    expect(screen.getByRole('button', { name: '确认核验并继续' })).toHaveProperty('disabled', false);
    view.rerender(<IdentityOperationPanel operation={{ ...pending, reconciliation: { ...pending.reconciliation, expectedUpdatedAt: '2026-11-13T00:01:00.000Z' } }} token="token" writable onUpdate={vi.fn()} onNotice={vi.fn()} />);
    expect(screen.getByRole('button', { name: '确认核验并继续' })).toHaveProperty('disabled', true);
    expect(screen.queryByRole('checkbox', { name: '确认核验结果' })).toBeNull();
  });
  it.each(['class_managed', 'staff'] as const)('reads a %s account password in its existing platform detail using the matching endpoint', async accountLifecycle => {
    const password = crypto.randomUUID();
    const account: PlatformAccountDetail = { id: 'stable-target', loginUsername: 'technical-target', displayName: '业务显示名', status: 'active',
      accountLifecycle, cloudWorkspaceId: space.id, cloudWorkspace: space, assignments: [], classes: [{ id: 'current-class', name: '当前业务班', code: 'CLASS-A', relation: 'learner' }],
      learnerLogin: accountLifecycle === 'class_managed' ? { username: '业务学员名', classId: 'current-class', classCode: 'CLASS-A' } : undefined,
      createdAt: '2026-11-17T00:00:00Z', modules: [], operations: [], lastAudit: [], availableClasses: [], accessBlockReasons: [] };
    mocks.detail.mockResolvedValue(account);
    const record = { operationId: 'saved-op', userId: account.id, username: account.learnerLogin?.username ?? account.loginUsername,
      password, passwordSetAt: null, passwordMeaning: 'platform_last_set' };
    mocks.learnerPassword.mockResolvedValue(record); mocks.accountPassword.mockResolvedValue(record);
    render(<PlatformAccountDetailDialog id={account.id} actorId="admin" token="token" writable roles={[role]} onClose={vi.fn()} onChanged={vi.fn()} onNotice={vi.fn()} />);
    expect(await screen.findByDisplayValue('••••••••••••')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '查看密码' }));
    await screen.findByDisplayValue(password);
    if (accountLifecycle === 'class_managed') {
      expect(mocks.learnerPassword).toHaveBeenCalledWith(expect.any(String), 'token', account.id, expect.objectContaining({ workspaceId: account.cloudWorkspaceId, signal: expect.any(AbortSignal) }));
      expect(mocks.accountPassword).not.toHaveBeenCalled();
      expect(screen.getByText('业务学员名 ·')).toBeTruthy();
    } else {
      expect(mocks.accountPassword).toHaveBeenCalledWith(expect.any(String), 'token', account.id, expect.any(AbortSignal));
      expect(mocks.learnerPassword).not.toHaveBeenCalled();
    }
    expect(screen.getByRole('dialog', { name: new RegExp(record.username) })).toBeTruthy();
  });
  it('shows a calm info notice with direct reset button in PlatformAccountDetailDialog when saved password is unavailable', async () => {
    const account: PlatformAccountDetail = {
      id: 'staff-no-pwd', loginUsername: 'staff-self-changed', displayName: '自改密用户', status: 'active',
      accountLifecycle: 'staff', cloudWorkspaceId: space.id, cloudWorkspace: space, assignments: [], classes: [],
      createdAt: '2026-11-17T00:00:00Z', modules: [], operations: [], lastAudit: [], availableClasses: [], accessBlockReasons: [],
    };
    mocks.detail.mockResolvedValue(account);
    mocks.accountPassword.mockRejectedValueOnce(new AdminApiError(409, 'missing', { code: 'PASSWORD_RECORD_UNAVAILABLE' }));
    render(<PlatformAccountDetailDialog id={account.id} actorId="admin" token="token" writable roles={[role]} onClose={vi.fn()} onChanged={vi.fn()} onNotice={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '查看密码' }));
    const passwordRegion = within(screen.getByRole('region', { name: '账号密码' }));
    const info = await passwordRegion.findByText(/暂无平台保存的密码记录/);
    expect(info.closest('[data-slot="admin-notice"]')?.getAttribute('data-tone')).toBe('info');
    expect(passwordRegion.queryByRole('button', { name: '重试读取' })).toBeNull();
    fireEvent.click(passwordRegion.getByRole('button', { name: '重置密码' }));
    await screen.findByRole('dialog', { name: /重置密码 · staff-self-changed/ });
  });
  it('routes the administrator to their personal account instead of allowing self disable or reset', async () => {
    const account: PlatformAccountDetail = { id: 'admin', loginUsername: 'admin', displayName: '管理员本人', status: 'active', accountLifecycle: 'staff', cloudWorkspaceId: null,
      assignments: [], classes: [], createdAt: '2026-11-13T00:00:00.000Z', modules: ['workbench'], operations: [], lastAudit: [], availableClasses: [], accessBlockReasons: [] };
    mocks.detail.mockResolvedValue(account);
    render(<PlatformAccountDetailDialog id="admin" actorId="admin" token="token" writable roles={[role]} onClose={vi.fn()} onChanged={vi.fn()} onNotice={vi.fn()} />);
    expect(await screen.findByRole('button', { name: '重置密码' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: '停用账号' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('link', { name: '前往个人账号' }).getAttribute('href')).toBe('/admin/account');
  });
  it('shows who acted on the current account using only the recorded actor identity', async () => {
    const account: PlatformAccountDetail = {
      ...accountRow, modules: [], operations: [], availableClasses: [], accessBlockReasons: [],
      lastAudit: [
        { ...auditRow, actor: { displayName: '值班管理员', loginUsername: 'duty-admin' } },
        { ...auditRow, id: 'audit-b', action: 'platform_role_assign', actor: { loginUsername: 'grant-admin' } },
        { ...auditRow, id: 'audit-c', action: 'platform_account_workspace_bind', actorUserId: 'unknown-actor-id', actor: null },
      ],
    };
    mocks.detail.mockResolvedValue(account);
    render(<PlatformAccountDetailDialog id={account.id} actorId="admin" token="token" writable roles={[role]} onClose={vi.fn()} onChanged={vi.fn()} onNotice={vi.fn()} />);
    fireEvent.keyDown(await screen.findByRole('tab', { name: '身份与操作' }), { key: 'Enter' });
    const history = within(screen.getByRole('list', { name: '针对此账号的近期操作' }));
    const [creation, grant, binding] = history.getAllByRole('listitem');
    expect(within(creation!).getByText('创建账号')).toBeTruthy();
    expect(within(creation!).getByText('操作者 值班管理员')).toBeTruthy();
    expect(within(grant!).getByText('操作者 grant-admin')).toBeTruthy();
    expect(within(binding!).getByText('操作者 未记录')).toBeTruthy();
    expect(history.queryByText(/张老师|unknown-actor-id/)).toBeNull();
  });
  it.each(['cel', 'data-dense'])('shows only the count for short platform lists in %s', async theme => {
    document.documentElement.dataset.platformTheme = theme;
    mocks.accounts.mockResolvedValue({ items: [accountRow], total: 1, page: 1, pageSize: 20 });
    mocks.audit.mockResolvedValue({ items: [auditRow], total: 1, page: 1, pageSize: 20 });
    render(<><PlatformAccountsScreen /><AuthorizationRolesScreen /><PlatformAuditScreen /></>);
    await within(screen.getByRole('table', { name: '平台用户列表' })).findByText('teacher-a');
    await within(screen.getByRole('table', { name: '角色列表' })).findByText('观察员');
    await within(screen.getByRole('table', { name: '操作记录列表' })).findByText('平台账号 · 张老师');
    for (const [label, total] of [['平台用户分页', 1], ['角色分页', 2], ['操作记录分页', 1]] as const) {
      const pagination = within(screen.getByLabelText(label));
      expect(pagination.getByText(`共 ${total} 条`)).toBeTruthy();
      expect(pagination.queryByRole('combobox', { name: '每页条数' })).toBeNull();
      expect(pagination.queryByRole('navigation')).toBeNull();
    }
    fireEvent.click(screen.getByRole('button', { name: '创建账号' }));
    const dialog = screen.getByRole('dialog', { name: '创建职工账号' });
    expect(within(dialog).getByRole('textbox', { name: '用户名' })).toBeTruthy();
    expect(within(dialog).queryByRole('combobox', { name: '账号固定空间' })).toBeNull();
    expect(document.documentElement.dataset.platformTheme).toBe(theme);
  });
  it('loads page two from each platform list when it has more records', async () => {
    const lists = [
      { label: '平台用户分页', loader: mocks.accounts, items: [accountRow] },
      { label: '角色分页', loader: mocks.rolesPage, items: [role] },
      { label: '操作记录分页', loader: mocks.audit, items: [auditRow] },
    ];
    for (const { loader, items } of lists) {
      loader.mockImplementation(async (_base, _token, { page, pageSize }) => ({ items, total: 21, page, pageSize }));
    }
    render(<><PlatformAccountsScreen /><AuthorizationRolesScreen /><PlatformAuditScreen /></>);
    for (const { label } of lists) expect(screen.queryByLabelText(label)).toBeNull();
    for (const { label, loader } of lists) {
      const pagination = within(await screen.findByLabelText(label));
      await pagination.findByText('1–20 条，共 21 条');
      const navigation = within(pagination.getByRole('navigation', { name: `${label}导航` }));
      fireEvent.click(navigation.getByRole('link', { name: '下一页' }));
      await waitFor(() => expect(within(screen.getByLabelText(label)).getByText('21–21 条，共 21 条')).toBeTruthy());
      expect(loader).toHaveBeenLastCalledWith(expect.any(String), 'token', expect.objectContaining({ page: 2, pageSize: 20 }), expect.any(AbortSignal));
    }
  });
  it('identifies audit objects by type and name or short ID and shows the full ID in details', async () => {
    const common = { createdAt: '2026-11-30T03:00:00Z', result: 'completed' };
    const sharedId = 'c888510f-3a9e-4684-a8cb-28a2025697a4';
    mocks.audit.mockResolvedValue({ items: [
      { ...common, id: 'a', action: 'teaching_class_update', targetId: sharedId, targetKind: 'teaching_class', targetName: '事件班级名' },
      { ...common, id: 'b', action: 'theory_assessment_publish', targetId: sharedId, targetKind: 'theory_assessment', targetName: null },
    ], total: 2, page: 1, pageSize: 20 });
    render(<PlatformAuditScreen />);
    await screen.findByText('班级 · 事件班级名');
    const row = within(screen.getByRole('row', { name: /发布班级任务/ }));
    expect(row.getByRole('cell', { name: '班级任务 · c888510f…5697a4' })).toBeTruthy();
    expect(row.queryByText(sharedId)).toBeNull();
    const detail = row.getByRole('button', { name: '详情' });
    fireEvent.click(detail);
    const dialog = screen.getByRole('dialog', { name: '操作详情' });
    expect(within(dialog).getByText('班级任务')).toBeTruthy();
    expect(within(dialog).getByText(sharedId)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(document.activeElement).toBe(detail));
  });

  it('labels and filters archived authorizations independently of current revocations', async () => {
    mocks.audit.mockResolvedValue({ items: [
      { ...auditRow, id: 'archive', action: 'platform_role_assignment_archive', targetKind: 'role_assignment' },
      { ...auditRow, id: 'revoke', action: 'platform_role_revoke', targetKind: 'role_assignment' },
    ], total: 2, page: 1, pageSize: 20 });
    render(<PlatformAuditScreen />);
    const archive = await screen.findByRole('row', { name: /归档已撤销授权/ });
    expect(screen.getByRole('cell', { name: '撤销角色' })).toBeTruthy();
    fireEvent.click(within(archive).getByRole('button', { name: '详情' }));
    const dialog = within(screen.getByRole('dialog', { name: '操作详情' }));
    expect(dialog.getByText('归档已撤销授权')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: '关闭' }));
    fireEvent.keyDown(screen.getByRole('combobox', { name: '筛选动作' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: '归档已撤销授权' }));
    await waitFor(() => expect(mocks.audit).toHaveBeenLastCalledWith(expect.any(String), 'token',
      expect.objectContaining({ action: 'platform_role_assignment_archive' }), expect.any(AbortSignal)));
  });

  it('switches the audit search between fuzzy values and an exact target number', async () => {
    render(<PlatformAuditScreen />);
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索操作记录' }), { target: { value: 'shared-id' } });
    await waitFor(() => expect(mocks.audit).toHaveBeenLastCalledWith(expect.any(String), 'token',
      expect.objectContaining({ search: 'shared-id', target: undefined }), expect.any(AbortSignal)));
    fireEvent.keyDown(screen.getByRole('combobox', { name: '搜索方式' }), { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('option', { name: '完整目标编号' }));
    await waitFor(() => expect(mocks.audit).toHaveBeenLastCalledWith(expect.any(String), 'token',
      expect.objectContaining({ search: undefined, target: 'shared-id' }), expect.any(AbortSignal)));
  });

  it('applies a valid audit time range, preserves it on dismiss and clears it explicitly', async () => {
    render(<PlatformAuditScreen />);
    await screen.findByText('没有匹配的操作记录');
    const trigger = screen.getByRole('button', { name: '时间范围' });
    fireEvent.click(trigger);
    const dialog = within(screen.getByRole('dialog', { name: '时间范围' }));
    fireEvent.change(dialog.getByRole('textbox', { name: '开始时间' }), { target: { value: '2026-11-30 08:00' } });
    fireEvent.change(dialog.getByRole('textbox', { name: '结束时间' }), { target: { value: '2026-11-30 07:00' } });
    expect(dialog.getByText('结束时间不能早于开始时间。')).toBeTruthy();
    expect(dialog.getByRole('button', { name: '应用' })).toHaveProperty('disabled', true);
    fireEvent.change(dialog.getByRole('textbox', { name: '结束时间' }), { target: { value: '2026-11-30 18:00' } });
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    fireEvent.click(dialog.getByRole('button', { name: '应用' }));
    const from = new Date(2026, 10, 30, 8).toISOString();
    const to = new Date(2026, 10, 30, 18).toISOString();
    await waitFor(() => expect(mocks.audit).toHaveBeenLastCalledWith(expect.any(String), 'token',
      expect.objectContaining({ from, to, page: 1 }), expect.any(AbortSignal)));
    expect(trigger).toBe(screen.getByRole('button', { name: '时间范围 2026-11-30 08:00 至 2026-11-30 18:00' }));
    expect(within(trigger).getByText('至 2026-11-30 18:00')).toBeTruthy();
    expect(screen.getByRole('button', { name: '清除时间' }).parentElement).toBe(screen.getByRole('button', { name: '刷新' }).parentElement);
    fireEvent.click(trigger);
    const edit = within(screen.getByRole('dialog', { name: '时间范围' }));
    fireEvent.change(edit.getByRole('textbox', { name: '结束时间' }), { target: { value: '' } });
    fireEvent.click(edit.getByRole('button', { name: '取消' }));
    expect(mocks.audit).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: '清除时间' }));
    await waitFor(() => expect(mocks.audit).toHaveBeenLastCalledWith(expect.any(String), 'token',
      expect.objectContaining({ from: undefined, to: undefined }), expect.any(AbortSignal)));
    expect(screen.getByRole('button', { name: '时间范围' })).toBe(trigger);
  });

  it('unlocks the password input and permits resubmitting after a synchronous 400 and absent operation 404', async () => {
    const account: PlatformAccountDetail = {
      ...accountRow,
      modules: ['teaching'],
      operations: [],
      lastAudit: [],
      availableClasses: [],
      accessBlockReasons: [],
    };
    mocks.detail.mockResolvedValue(account);
    mocks.resetPassword
      .mockRejectedValueOnce(new AdminApiError(400, '密码未满足策略，请修改后重试。'))
      .mockResolvedValueOnce(operation({ id: 'op-reset-ok', kind: 'password', credentialAvailable: true, allowedActions: ['credential'] }));
    mocks.operation.mockRejectedValueOnce(new AdminApiError(404, '操作不存在。'));
    mocks.claim.mockResolvedValueOnce({
      operationId: 'op-reset-ok',
      userId: account.id,
      username: account.loginUsername,
      password: 'FixedStrong!2026',
      passwordSetAt: '2026-12-17T02:28:00.000Z',
      passwordMeaning: 'platform_last_set',
    });

    render(<PlatformAccountDetailDialog id={account.id} actorId="admin" token="token" writable roles={[role]} initialAction="password" onClose={vi.fn()} onChanged={vi.fn()} onNotice={vi.fn()} />);
    const input = await screen.findByLabelText('新密码') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'bad-policy-pw' } });
    fireEvent.click(screen.getByRole('button', { name: '确认重置' }));

    await screen.findByText('密码未满足策略，请修改后重试。');
    expect(input.disabled).toBe(false);
    expect(screen.getByRole('button', { name: '确认重置' })).toBeTruthy();

    fireEvent.change(input, { target: { value: 'FixedStrong!2026' } });
    fireEvent.click(screen.getByRole('button', { name: '确认重置' }));

    await screen.findByText('密码已重置');
    await screen.findByDisplayValue('FixedStrong!2026');
    expect(mocks.resetPassword).toHaveBeenCalledTimes(2);
    expect(mocks.resetPassword.mock.calls[1][3].operationId).not.toBe(mocks.resetPassword.mock.calls[0][3].operationId);
  });

  it('drops secrets and unknown fields from audit differences', () => {
    expect(auditDifference({ password: 'secret', token: 'token', before: { displayName: '原姓名', encryptedCredential: 'cipher' }, after: { displayName: '新姓名' }, unknown: 'private' })).toEqual([
      { label: '修改前 · 姓名', value: '原姓名' }, { label: '修改后 · 姓名', value: '新姓名' },
    ]);
  });
});
