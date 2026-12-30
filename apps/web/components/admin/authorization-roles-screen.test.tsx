import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  PermissionItem,
  PlatformAccountDetail,
  PlatformRole,
} from '@/lib/platform-accounts-api';

const mocks = vi.hoisted(() => ({
  routerPush: vi.fn(),
  routerReplace: vi.fn(),
  routerPrefetch: vi.fn(),
  redirect: vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
  fetchPlatformRolesPage: vi.fn(),
  fetchPlatformRole: vi.fn(),
  fetchPermissionCatalog: vi.fn(),
  fetchRoleImpact: vi.fn(),
  fetchRoleDeletionImpact: vi.fn(),
  savePlatformRole: vi.fn(),
  deletePlatformRole: vi.fn(),
  fetchPlatformAccount: vi.fn(),
}));

if (typeof globalThis.ResizeObserver === 'undefined') {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
}

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/admin/workbench/roles',
  useRouter: () => ({
    push: mocks.routerPush,
    replace: mocks.routerReplace,
    prefetch: mocks.routerPrefetch,
  }),
  redirect: mocks.redirect,
}));

vi.mock('./use-admin-session', () => ({
  useAdminSession: () => ({
    isReady: true,
    token: 'role-test-token',
    idToken: null,
    refreshToken: null,
    profile: {
      id: 'admin-self',
      username: 'superadmin',
      role: 'admin',
      isPlatformManager: true,
      permissionGrants: [],
    },
    isAdmin: true,
    sessionGeneration: 1,
    login: vi.fn(),
    logout: vi.fn(),
  }),
}));

vi.mock('./cloud-workspace-provider', () => ({
  useCloudWorkspace: () => ({
    isReady: true,
    profile: {
      id: 'admin-self',
      username: 'superadmin',
      role: 'admin',
      isPlatformManager: true,
      rbacMode: 'enforce',
      permissionGrants: [],
    },
    workspace: {
      id: 'ws-1',
      displayName: '测试空间',
      provider: 'openstack',
      isReadOnly: false,
    },
    error: null,
    retry: vi.fn(),
  }),
}));

vi.mock('@/lib/platform-accounts-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/platform-accounts-api')>();
  return {
    ...actual,
    fetchPlatformRolesPage: mocks.fetchPlatformRolesPage,
    fetchPlatformRole: mocks.fetchPlatformRole,
    fetchPermissionCatalog: mocks.fetchPermissionCatalog,
    fetchRoleImpact: mocks.fetchRoleImpact,
    fetchRoleDeletionImpact: mocks.fetchRoleDeletionImpact,
    savePlatformRole: mocks.savePlatformRole,
    deletePlatformRole: mocks.deletePlatformRole,
    fetchPlatformAccount: mocks.fetchPlatformAccount,
  };
});

import WorkbenchRoleDetailPage from '@/app/admin/workbench/roles/[roleId]/page';
import WorkbenchRoleCreatePage from '@/app/admin/workbench/roles/new/page';
import { AuthorizationRolesScreen } from './authorization-roles-screen';
import { PlatformAccountDetailDialog } from './platform-account-detail-dialog';

const sampleCatalog: PermissionItem[] = [
  {
    key: 'module.workbench.access',
    label: '访问工作台',
    customizable: true,
    availableScopes: ['platform', 'workspace'],
  },
  {
    key: 'account.self.read',
    label: '查看本人账号',
    customizable: true,
    availableScopes: ['platform'],
  },
  {
    key: 'module.range.access',
    label: '访问靶场管理',
    customizable: true,
    availableScopes: ['workspace'],
  },
  {
    key: 'range.instance.read',
    label: '查看单机实例',
    customizable: true,
    availableScopes: ['workspace'],
  },
  {
    key: 'module.teaching.access',
    label: '访问教学管理',
    customizable: true,
    availableScopes: ['workspace', 'class'],
  },
  {
    key: 'teaching.class.read',
    label: '查看班级列表',
    customizable: true,
    availableScopes: ['workspace', 'class'],
  },
];

const presetRole: PlatformRole = {
  id: 'role-preset-1',
  key: 'platform_viewer',
  name: '只读审计员',
  description: '用于安全审计与只读查看',
  preset: true,
  revision: 1,
  permissions: ['module.workbench.access', 'account.self.read', 'module.range.access'],
  availableScopes: ['platform', 'workspace'],
  assignmentCount: 3,
  memberCount: 3,
};

const customRole: PlatformRole = {
  id: 'role-custom-1',
  key: 'custom_ops',
  name: '靶场运维专员',
  description: '负责日常单机实例与班级巡检',
  preset: false,
  revision: 4,
  permissions: [
    'module.workbench.access',
    'module.range.access',
    'range.instance.read',
    'module.teaching.access',
    'teaching.class.read',
  ],
  availableScopes: ['workspace', 'class'],
  assignmentCount: 2,
  memberCount: 2,
};

const selfAccountDetail: PlatformAccountDetail = {
  id: 'admin-self',
  loginUsername: 'superadmin',
  displayName: '平台超管',
  status: 'active',
  accountLifecycle: 'staff',
  version: 5,
  cloudWorkspaceId: 'ws-1',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  oidcSubject: 'sub-admin-self',
  accessBlockReasons: [],
  modules: ['workbench', 'range', 'teaching'],
  classes: [],
  availableClasses: [],
  assignments: [],
  operations: [],
  lastAudit: [],
};

describe('AuthorizationRolesScreen modal interactions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState(null, '', '/admin/workbench/roles');
    mocks.fetchPermissionCatalog.mockResolvedValue(sampleCatalog);
    mocks.fetchPlatformRolesPage.mockResolvedValue({
      items: [presetRole, customRole],
      total: 2,
      page: 1,
      pageSize: 20,
    });
    mocks.fetchPlatformRole.mockImplementation(
      async (_base: string, _token: string, roleId: string) => {
        if (roleId === presetRole.id) return presetRole;
        if (roleId === customRole.id) return customRole;
        return {
          ...customRole,
          id: roleId,
          name: '远端深链角色',
        };
      },
    );
    mocks.fetchRoleImpact.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      revision: customRole.revision,
    });
    mocks.fetchRoleDeletionImpact.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      revision: customRole.revision,
      impactToken: '',
      blockedReason: null,
    });
    mocks.savePlatformRole.mockResolvedValue({ id: customRole.id });
    mocks.deletePlatformRole.mockResolvedValue({ id: customRole.id, deleted: true });
    mocks.fetchPlatformAccount.mockResolvedValue(selfAccountDetail);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('opens AuthorizationRoleDetailDialog on role name and permissions clicks without routing', async () => {
    render(<AuthorizationRolesScreen />);

    const nameTrigger = await screen.findByRole('button', { name: '靶场运维专员' });
    expect(nameTrigger.id).toBe(`role-name-${customRole.id}`);
    expect(nameTrigger.tagName).toBe('BUTTON');

    fireEvent.click(nameTrigger);

    const dialog = await screen.findByRole('dialog', { name: '靶场运维专员' });
    expect(mocks.routerPush).not.toHaveBeenCalled();
    expect(mocks.routerReplace).not.toHaveBeenCalled();
    expect(mocks.fetchPlatformRole).toHaveBeenCalledWith(
      expect.any(String),
      'role-test-token',
      customRole.id,
      expect.any(AbortSignal),
    );
    // Header pill displays role type; summary card must not duplicate "角色类型".
    expect(within(dialog).getByText('自定义角色')).toBeTruthy();
    expect(within(dialog).queryByText('角色类型')).toBeNull();
    expect(within(dialog).getByText('5 项')).toBeTruthy();
    expect(within(dialog).getByText('负责日常单机实例与班级巡检')).toBeTruthy();

    // Switch permission category tabs inside the read-only detail dialog.
    const rangeTab = within(dialog).getByRole('button', { name: /靶场管理/ });
    fireEvent.click(rangeTab);
    expect(rangeTab.getAttribute('aria-pressed')).toBe('true');
    expect(within(dialog).getByLabelText('查看单机实例')).toBeTruthy();

    const teachingTab = within(dialog).getByRole('button', { name: /教学管理/ });
    fireEvent.click(teachingTab);
    expect(teachingTab.getAttribute('aria-pressed')).toBe('true');
    expect(within(dialog).getByLabelText('查看班级列表')).toBeTruthy();

    // Close and click the permissions column trigger to focus permissions directly.
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    const permsTrigger = screen.getByRole('button', {
      name: `${presetRole.name}，查看 ${presetRole.permissions.length} 项权限明细`,
    });
    expect(permsTrigger.id).toBe(`role-perms-${presetRole.id}`);
    fireEvent.click(permsTrigger);

    const presetDialog = await screen.findByRole('dialog', { name: '只读审计员' });
    expect(within(presetDialog).getByText('预置角色')).toBeTruthy();
    expect(within(presetDialog).queryByRole('button', { name: '编辑角色' })).toBeNull();
    expect(within(presetDialog).queryByRole('button', { name: '删除角色' })).toBeNull();
    expect(within(presetDialog).getByRole('button', { name: '复制角色' })).toBeTruthy();

    const permissionsSection = within(presetDialog).getByLabelText('权限明细');
    await waitFor(() => {
      expect(permissionsSection.contains(document.activeElement)).toBe(true);
    });
    expect(mocks.routerPush).not.toHaveBeenCalled();
  });

  it('transitions in-place from detail dialog to edit, copy, and delete dialogs cleanly', async () => {
    render(<AuthorizationRolesScreen />);

    const nameTrigger = await screen.findByRole('button', { name: '靶场运维专员' });
    fireEvent.click(nameTrigger);

    const detailDialog = await screen.findByRole('dialog', { name: '靶场运维专员' });

    // Transition to Edit and verify unmodified cancel does NOT prompt unsaved changes.
    fireEvent.click(within(detailDialog).getByRole('button', { name: '编辑角色' }));
    const editDialog = await screen.findByRole('dialog', { name: '编辑角色' });
    fireEvent.click(within(editDialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByText('放弃未保存的角色修改？')).toBeNull();

    // Re-open detail -> Edit -> preview impact -> confirm -> save with expectedVersion.
    fireEvent.click(screen.getByRole('button', { name: '靶场运维专员' }));
    const detailForSave = await screen.findByRole('dialog', { name: '靶场运维专员' });
    fireEvent.click(within(detailForSave).getByRole('button', { name: '编辑角色' }));
    const editForSave = await screen.findByRole('dialog', { name: '编辑角色' });
    fireEvent.change(within(editForSave).getByLabelText('角色名称'), {
      target: { value: '靶场运维专员V2' },
    });
    fireEvent.click(within(editForSave).getByRole('button', { name: '查看影响并继续' }));

    await waitFor(() => {
      expect(mocks.fetchRoleImpact).toHaveBeenCalledWith(
        expect.any(String),
        'role-test-token',
        customRole.id,
        1,
        expect.any(AbortSignal),
      );
    });
    const confirmCheck = await within(editForSave).findByLabelText('确认角色变更影响');
    fireEvent.click(confirmCheck);
    fireEvent.click(within(editForSave).getByRole('button', { name: '保存角色' }));

    await waitFor(() => {
      expect(mocks.savePlatformRole).toHaveBeenCalledWith(
        expect.any(String),
        'role-test-token',
        customRole.id,
        expect.objectContaining({
          name: '靶场运维专员V2',
          expectedVersion: customRole.revision,
        }),
        expect.any(AbortSignal),
      );
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // Transition to Copy dialog.
    fireEvent.click(screen.getByRole('button', { name: '靶场运维专员' }));
    const detailForCopy = await screen.findByRole('dialog', { name: '靶场运维专员' });
    fireEvent.click(within(detailForCopy).getByRole('button', { name: '复制角色' }));
    const copyDialog = await screen.findByRole('dialog', { name: '复制角色' });
    expect((within(copyDialog).getByLabelText('角色名称') as HTMLInputElement).value).toBe(
      '靶场运维专员副本',
    );
    fireEvent.click(within(copyDialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // Transition to Delete dialog.
    fireEvent.click(screen.getByRole('button', { name: '靶场运维专员' }));
    const detailForDelete = await screen.findByRole('dialog', { name: '靶场运维专员' });
    fireEvent.click(within(detailForDelete).getByRole('button', { name: '删除角色' }));
    const deleteDialog = await screen.findByRole('dialog', { name: '删除角色' });
    await within(deleteDialog).findByText(/暂无关联账号/);
    fireEvent.click(within(deleteDialog).getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(mocks.deletePlatformRole).toHaveBeenCalledTimes(1));
  });

  it('auto-opens matching dialog from ?roleId= deep link and cleans one-shot query params', async () => {
    window.history.replaceState(null, '', '/admin/workbench/roles?roleId=role-custom-1');
    const replaceSpy = vi.spyOn(window.history, 'replaceState');

    render(<AuthorizationRolesScreen initialRoleId="role-custom-1" />);

    const dialog = await screen.findByRole('dialog', { name: '靶场运维专员' });
    expect(within(dialog).getByText('自定义角色')).toBeTruthy();

    await waitFor(() => {
      expect(replaceSpy).toHaveBeenCalledWith(
        expect.anything(),
        '',
        '/admin/workbench/roles?search=&type=all&page=1&pageSize=20',
      );
    });
    expect(window.location.search).not.toContain('roleId=');

    // Closing must not re-open the consumed deep-link dialog.
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('auto-opens edit and create dialogs for ?roleId=&edit=1 and ?action=create deep links', async () => {
    window.history.replaceState(null, '', '/admin/workbench/roles?roleId=role-custom-1&edit=1');
    const { unmount } = render(
      <AuthorizationRolesScreen initialRoleId="role-custom-1" initialEdit />,
    );

    const editDialog = await screen.findByRole('dialog', { name: '编辑角色' });
    expect((within(editDialog).getByLabelText('角色名称') as HTMLInputElement).value).toBe(
      customRole.name,
    );
    expect(window.location.search).not.toContain('edit=1');
    unmount();

    window.history.replaceState(null, '', '/admin/workbench/roles?action=create');
    render(<AuthorizationRolesScreen initialAction="create" />);

    const createDialog = await screen.findByRole('dialog', { name: '创建角色' });
    expect(within(createDialog).getByRole('button', { name: '创建角色' })).toBeTruthy();
    expect(window.location.search).not.toContain('action=create');
  });

  it('redirects legacy /roles/[roleId] and /roles/new routes to list query params', async () => {
    await expect(
      WorkbenchRoleDetailPage({
        params: Promise.resolve({ roleId: 'role-custom-1' }),
        searchParams: Promise.resolve({
          edit: '1',
          returnTo: '/admin/workbench/roles?search=ops&type=custom',
        }),
      }),
    ).rejects.toThrow(
      'NEXT_REDIRECT:/admin/workbench/roles?type=custom&search=ops&roleId=role-custom-1&edit=1',
    );

    await expect(
      WorkbenchRoleCreatePage({
        searchParams: Promise.resolve({ copyFrom: 'role-preset-1' }),
      }),
    ).rejects.toThrow(
      'NEXT_REDIRECT:/admin/workbench/roles?action=create&copyFrom=role-preset-1',
    );
  });

  it('opens AccountPasswordDialog in-place from PlatformAccountDetailDialog without leaving page', async () => {
    render(
      <PlatformAccountDetailDialog
        id="admin-self"
        actorId="admin-self"
        token="role-test-token"
        writable
        roles={[presetRole, customRole]}
        onClose={vi.fn()}
        onChanged={vi.fn()}
        onNotice={vi.fn()}
      />,
    );

    const detailDialog = await screen.findByRole('dialog', { name: 'superadmin' });
    expect(detailDialog.className).toContain('[&>.admin-dialog-body]:overflow-hidden!');
    expect(within(detailDialog).queryByRole('link', { name: '前往个人账号' })).toBeNull();

    const changePwdBtn = within(detailDialog).getByRole('button', { name: '修改个人密码' });
    fireEvent.click(changePwdBtn);

    const passwordDialog = await screen.findByRole('dialog', { name: '修改密码' });
    expect(within(passwordDialog).getByLabelText('当前密码')).toBeTruthy();
    expect(within(passwordDialog).getByLabelText('新密码')).toBeTruthy();
    expect(within(passwordDialog).getByLabelText('确认新密码')).toBeTruthy();
    expect(mocks.routerPush).not.toHaveBeenCalled();
    expect(mocks.routerReplace).not.toHaveBeenCalled();

    fireEvent.click(within(passwordDialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '修改密码' })).toBeNull());
    expect(screen.getByRole('dialog', { name: 'superadmin' })).toBeTruthy();
  });

  it('prevents flex overlap on multi-row RoleEditor impact, scrolls form, and enforces Tailwind v4 overrides', async () => {
    mocks.fetchRoleImpact.mockResolvedValue({
      items: Array.from({ length: 12 }, (_, idx) => ({
        id: `impact-${idx + 1}`,
        scopeType: 'workspace' as const,
        scopeId: 'ws-1',
        user: {
          id: `u-${idx + 1}`,
          loginUsername: `ops${idx + 1}`,
          displayName: `运维成员 ${idx + 1}`,
          status: 'active',
        },
      })),
      total: 12,
      page: 1,
      pageSize: 20,
      revision: customRole.revision,
    });

    render(<AuthorizationRolesScreen />);

    const nameTrigger = await screen.findByRole('button', { name: '靶场运维专员' });
    const permsTrigger = screen.getByRole('button', {
      name: `${customRole.name}，查看 ${customRole.permissions.length} 项权限明细`,
    });
    expect(nameTrigger.className).toContain('focus-visible:-outline-offset-2!');
    expect(permsTrigger.className).toContain('focus-visible:-outline-offset-2!');
    expect(permsTrigger.getAttribute('data-slot')).toBe('admin-data-table-text');

    fireEvent.click(nameTrigger);
    const detailDialog = await screen.findByRole('dialog', { name: '靶场运维专员' });
    expect(detailDialog.className).toContain('[&>.admin-dialog-body]:overflow-hidden!');
    const summaryDl = detailDialog.querySelector('dl.admin-dialog-summary');
    expect(summaryDl?.className).toContain('sm:grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,1fr)]!');

    fireEvent.click(within(detailDialog).getByRole('button', { name: '编辑角色' }));
    const editDialog = await screen.findByRole('dialog', { name: '编辑角色' });
    expect(editDialog.className).toContain('[&>.admin-dialog-body]:overflow-hidden!');

    const form = editDialog.querySelector<HTMLFormElement>('#platform-role-form')!;
    const dialogBody = editDialog.querySelector<HTMLElement>('.admin-dialog-body')!;
    form.scrollTop = 0;
    dialogBody.scrollTop = 0;
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.id === 'platform-role-form') {
        return { top: 100, bottom: 660, left: 0, right: 700, width: 700, height: 560, x: 0, y: 100, toJSON: () => ({}) };
      }
      if (this.tagName === 'H2' && this.textContent?.includes('本次变更影响')) {
        return { top: 420, bottom: 444, left: 0, right: 700, width: 700, height: 24, x: 0, y: 420, toJSON: () => ({}) };
      }
      return origRect.call(this);
    });

    fireEvent.click(within(editDialog).getByRole('button', { name: '查看影响并继续' }));

    const impactSection = await within(editDialog).findByLabelText('角色变更影响');
    const tabsWrap = within(editDialog).getByLabelText('角色功能');
    const fieldset = tabsWrap.querySelector('fieldset');
    expect(tabsWrap.className).toContain('flex-none!');
    expect(fieldset?.className).toContain('flex-none!');
    expect(impactSection.className).toContain('shrink-0');
    expect(form.scrollTop).toBe(320);
    expect(dialogBody.scrollTop).toBe(0);
  });
});
