import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminProfile } from '@/lib/admin-types';
import type { IdentityOperation, PlatformAccount, PlatformAccountDetail, PlatformRole } from '@/lib/platform-accounts-api';

const mocks = vi.hoisted(() => ({
  accounts: vi.fn(), rolesPage: vi.fn(), roleDetail: vi.fn(), audit: vi.fn(), detail: vi.fn(), roles: vi.fn(),
  permissions: vi.fn(), impact: vi.fn(), saveRole: vi.fn(), create: vi.fn(), resetPassword: vi.fn(),
  claim: vi.fn(), accountPassword: vi.fn(), learnerPassword: vi.fn(), operation: vi.fn(), preview: vi.fn(),
  reconcile: vi.fn(), retry: vi.fn(), spaces: vi.fn(),
  profile: { value: null as AdminProfile | null },
  session: { profile: { id: 'admin' }, token: 'token', isReady: true, isAdmin: true },
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }) }));
vi.mock('./use-admin-session', () => ({ useAdminSession: () => mocks.session }));
vi.mock('./cloud-workspace-provider', () => ({ useCloudWorkspace: () => ({ profile: mocks.profile.value, isReady: true }) }));
vi.mock('@/lib/admin-api', async original => ({ ...(await original<typeof import('@/lib/admin-api')>()), fetchCloudWorkspaces: mocks.spaces }));
vi.mock('@/lib/platform-accounts-api', async original => ({
  ...(await original<typeof import('@/lib/platform-accounts-api')>()),
  fetchPlatformAccounts: mocks.accounts, fetchPlatformAudit: mocks.audit, fetchPlatformAccount: mocks.detail,
  fetchPlatformRoles: mocks.roles, fetchPlatformRolesPage: mocks.rolesPage, fetchPlatformRole: mocks.roleDetail,
  fetchPermissionCatalog: mocks.permissions, fetchRoleImpact: mocks.impact, savePlatformRole: mocks.saveRole,
  createPlatformAccount: mocks.create, resetPlatformAccountPassword: mocks.resetPassword, claimIdentityCredential: mocks.claim,
  readPlatformAccountPassword: mocks.accountPassword, fetchIdentityOperation: mocks.operation, previewPlatformIdentity: mocks.preview,
  reconcileIdentityOperation: mocks.reconcile, retryIdentityOperation: mocks.retry,
}));
vi.mock('@/lib/teaching-api', async original => ({ ...(await original<typeof import('@/lib/teaching-api')>()), readTeachingLearnerPassword: mocks.learnerPassword }));

import { AuthorizationRoleDetailScreen } from './authorization-role-detail-screen';
import { IdentityOperationPanel } from './identity-operation-panel';
import { PlatformAccountsScreen } from './platform-accounts-screen';
import { PlatformAccountCreateDialog } from './platform-account-create-dialog';
import { PlatformAccountDetailDialog } from './platform-account-detail-dialog';
import { auditDifference } from './platform-audit-screen';

const role: PlatformRole = { id: 'custom-observer', key: 'custom-observer', name: '观察员', description: '只读', preset: false, revision: 1, permissions: ['account.self.read'], availableScopes: ['platform'], assignmentCount: 1 };
const permission = { key: 'account.self.read', label: '查看本人账号', customizable: true, availableScopes: ['platform'] };
const space = { id: 'fixed-a', displayName: '教学空间 A', provider: 'alibaba_cloud' as const, isReadOnly: false, accountUid: '123', isDefault: true };
const accountRow: PlatformAccount = { id: 'teacher-a', loginUsername: 'teacher-a', displayName: '张老师', status: 'active', accountLifecycle: 'staff', cloudWorkspaceId: space.id, cloudWorkspace: space, assignments: [], classes: [], createdAt: '2026-11-13T00:00:00.000Z' };
function operation(overrides: Partial<IdentityOperation> = {}): IdentityOperation {
  return {
    id: 'operation-one', status: 'completed', kind: 'create', retryable: false, requiresReview: false, affectedClasses: [], allowedActions: ['credential'],
    reconciliation: { subject: null, username: 'new-teacher', cloudWorkspaceId: 'fixed-a', roles: [], status: null, expectedUpdatedAt: '2026-11-13T00:00:00.000Z' }, ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks(); vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  window.sessionStorage.clear(); window.localStorage.clear();
  mocks.profile.value = { id: 'admin', username: 'admin', role: 'admin', isPlatformManager: true, rbacMode: 'enforce' };
  mocks.accounts.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20 });
  mocks.rolesPage.mockResolvedValue({ items: [role], total: 1, page: 1, pageSize: 20 });
  mocks.roleDetail.mockResolvedValue(role); mocks.roles.mockResolvedValue([role]);
  mocks.permissions.mockResolvedValue([permission]); mocks.spaces.mockResolvedValue([space]);
  mocks.operation.mockRejectedValue(new Error('未找到操作'));
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('platform account & role management security invariants', () => {
  it('enforces platform-manager access and keeps shadow mode strictly read-only', async () => {
    mocks.profile.value = { ...mocks.profile.value!, isPlatformManager: false };
    render(<PlatformAccountsScreen />);
    expect(mocks.accounts).not.toHaveBeenCalled();
    cleanup();

    mocks.profile.value = { ...mocks.profile.value!, isPlatformManager: true, rbacMode: 'shadow' };
    render(<PlatformAccountsScreen />);
    await screen.findByText('暂无平台用户');
    expect(screen.getByRole('button', { name: '创建账号' })).toHaveProperty('disabled', true);
  });

  it('refuses mismatched role impact revisions and preserves create operationId across retry', async () => {
    mocks.impact.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20, revision: 2 });
    render(<AuthorizationRoleDetailScreen roleId={role.id} initialEdit />);
    fireEvent.click(await screen.findByRole('button', { name: '查看影响并继续' }));
    await screen.findByText('角色或关联授权已变化，请重新核对当前角色与影响范围。');
    expect(mocks.saveRole).not.toHaveBeenCalled();
    cleanup();

    mocks.create.mockRejectedValueOnce(new Error('连接中断')).mockResolvedValueOnce(operation());
    const submitted = vi.fn();
    render(<PlatformAccountCreateDialog mode="create" token="token" roles={[{ ...role, key: 'platform_admin', name: '平台管理员', preset: true }]} onIntent={vi.fn()} onClose={vi.fn()} onSubmitted={submitted} />);
    fireEvent.change(screen.getByRole('textbox', { name: '用户名' }), { target: { value: 'new-teacher' } });
    fireEvent.change(screen.getByRole('textbox', { name: '姓名' }), { target: { value: '张老师' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '选择平台管理员' }));
    fireEvent.click(screen.getByRole('button', { name: '创建账号' }));
    fireEvent.click(await screen.findByRole('button', { name: '重试本次提交' }));
    await waitFor(() => expect(submitted).toHaveBeenCalled());
    expect(mocks.create.mock.calls[0]![2].operationId).toBe(mocks.create.mock.calls[1]![2].operationId);
    expect(mocks.create.mock.calls[0]![2].roles[0]).toMatchObject({ expectedRevision: 1, scopeType: 'platform' });
  });

  it('claims credentials only on explicit action, clears on hide, and blocks self-disable/reset', async () => {
    mocks.claim.mockResolvedValue({ username: 'new-teacher', password: 'private-password' });
    render(<IdentityOperationPanel operation={operation({ credentialAvailable: true })} token="token" writable onUpdate={vi.fn()} onNotice={vi.fn()} />);
    expect(mocks.claim).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '查看密码' }));
    await screen.findByDisplayValue('private-password');
    fireEvent.click(screen.getByRole('button', { name: '隐藏密码' }));
    await waitFor(() => expect(screen.queryByDisplayValue('private-password')).toBeNull());
    cleanup();

    const selfAccount: PlatformAccountDetail = { ...accountRow, id: 'admin', loginUsername: 'admin', modules: ['workbench'], operations: [], lastAudit: [], availableClasses: [], accessBlockReasons: [] };
    mocks.detail.mockResolvedValue(selfAccount);
    render(<PlatformAccountDetailDialog id="admin" actorId="admin" token="token" writable roles={[role]} onClose={vi.fn()} onChanged={vi.fn()} onNotice={vi.fn()} />);
    expect(await screen.findByRole('button', { name: '重置密码' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: '停用账号' })).toHaveProperty('disabled', true);
  });

  it('requires preview + confirmation before reconciling and strips secrets from audit differences', async () => {
    mocks.preview.mockResolvedValue({ subject: 'subject-a', issuer: 'https://identity.invalid', username: 'new-teacher', displayName: '张老师', enabled: false, managedUserId: 'account-a' });
    mocks.reconcile.mockResolvedValue(operation());
    const pending = operation({
      kind: 'status', status: 'pending', errorCode: 'external_disabled', allowedActions: ['reconcile'],
      reconciliation: { subject: 'subject-a', username: null, cloudWorkspaceId: 'fixed-a', roles: [], status: 'active', expectedUpdatedAt: '2026-11-13T00:00:00.000Z' },
    });
    render(<IdentityOperationPanel operation={pending} token="token" writable onUpdate={vi.fn()} onNotice={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '核验并继续' }));
    fireEvent.click(screen.getByRole('button', { name: '读取并核对' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: '确认核验结果' }));
    expect(screen.getByRole('button', { name: '确认核验并继续' })).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByRole('checkbox', { name: '核验外部停用原因' }));
    fireEvent.click(screen.getByRole('button', { name: '确认核验并继续' }));
    await waitFor(() => expect(mocks.reconcile).toHaveBeenCalledWith(expect.any(String), 'token', pending.id, expect.objectContaining({ subject: 'subject-a', confirmExternalDisabled: true }), expect.any(AbortSignal)));

    expect(auditDifference({ password: 'secret', token: 'token', before: { displayName: '原姓名', encryptedCredential: 'cipher' }, after: { displayName: '新姓名' }, unknown: 'private' })).toEqual([
      { label: '修改前 · 姓名', value: '原姓名' }, { label: '修改后 · 姓名', value: '新姓名' },
    ]);
  });
});
