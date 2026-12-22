import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApiError } from '../../lib/admin-api';
import { AdminScreenCacheProvider } from '../../lib/admin-screen-cache';
import { readRangeLaunchBatch, saveRangeLaunchBatch } from '../../lib/range-launch-batch';
import { AdminPageCache } from './admin-page-cache';
import type { AdminProfile } from '../../lib/admin-types';
import { ADMIN_PAGE_SIZE_STORAGE_KEY } from './admin-pagination';

Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
  configurable: true,
  value: () => undefined,
});

const {
  cloneRangeTemplateMock,
  fetchRangeTemplatesMock,
  createRangeTemplateMock,
  launchRangeInstanceMock,
  updateRangeTemplateMock,
  shareRangeTemplateMock,
  unshareRangeTemplateMock,
  deleteRangeTemplateMock,
  pushMock,
  replaceMock,
  routerMock,
  sessionState,
} = vi.hoisted(() => ({
  cloneRangeTemplateMock: vi.fn(),
  fetchRangeTemplatesMock: vi.fn(),
  createRangeTemplateMock: vi.fn(),
  launchRangeInstanceMock: vi.fn(),
  updateRangeTemplateMock: vi.fn(),
  shareRangeTemplateMock: vi.fn(),
  unshareRangeTemplateMock: vi.fn(),
  deleteRangeTemplateMock: vi.fn(),
  pushMock: vi.fn(),
  replaceMock: vi.fn(),
  routerMock: {
    push: vi.fn(),
    replace: vi.fn(),
  },
  sessionState: {
    profile: {
      id: 'admin-user',
      username: 'admin',
      role: 'admin',
    } as AdminProfile,
  },
}));

vi.mock('../../lib/admin-api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/admin-api')>('../../lib/admin-api');

  return {
    ...actual,
    cloneRangeTemplate: cloneRangeTemplateMock,
    fetchRangeTemplates: fetchRangeTemplatesMock,
    createRangeTemplate: createRangeTemplateMock,
    launchRangeInstance: launchRangeInstanceMock,
    updateRangeTemplate: updateRangeTemplateMock,
    shareRangeTemplate: shareRangeTemplateMock,
    unshareRangeTemplate: unshareRangeTemplateMock,
    deleteRangeTemplate: deleteRangeTemplateMock,
  };
});

vi.mock('next/navigation', () => ({
  useRouter: () => routerMock,
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

const workspaceState = vi.hoisted(() => ({ value: null as null | { workspace: { id: string; provider: string; isReadOnly: boolean; capabilities: { provisioning: boolean; rangeProvisioning: boolean } } } }));
vi.mock('./cloud-workspace-provider', () => ({ useCloudWorkspace: () => workspaceState.value }));

vi.mock('./use-admin-session', () => ({
  useAdminSession: () => ({
    isReady: true,
    token: 'dev-admin-token',
    profile: sessionState.profile,
    isAdmin: sessionState.profile.role === 'admin',
    logout: vi.fn(),
  }),
}));

import { TemplatesScreen } from './templates-screen';

const bootstrapPayload = {
  competitions: [],
  teams: [],
  rangeInstances: [],
  provisionJobs: [],
  rangeTemplates: [
    {
      id: 'template-1',
      name: '企业攻防靶场',
      ownerUserId: 'admin-user',
      visibility: 'platform',
      status: 'published',
      revision: 3,
      slug: 'enterprise-range',
      topologyGraph: {
        schemaVersion: '1.0.0',
        nodes: [{ id: 'host-1' }, { id: 'switch-1' }, { id: 'nat-1' }],
        edges: [],
      },
      topologySpec: {
        vpcCidr: '10.70.0.0/16',
        networkZones: [
          { key: 'dmz', name: 'DMZ', purpose: 'dmz', cidr: '10.70.10.0/24' },
          { key: 'office', name: 'Office', purpose: 'office', cidr: '10.70.20.0/24' },
        ],
        hosts: [
          { key: 'dmz-entry', name: 'DMZ', zoneKey: 'dmz', role: 'entry', privateIp: '10.70.10.10' },
          { key: 'office-1', name: 'Office 1', zoneKey: 'office', role: 'workstation', privateIp: '10.70.20.10' },
        ],
        publicEntry: {
          hostKey: 'dmz-entry',
          protocols: [{ protocol: 'ssh', port: 22 }],
        },
      },
    },
    {
      id: 'template-2',
      name: '办公网横向移动靶场',
      ownerUserId: 'admin-user',
      visibility: 'private',
      status: 'private',
      revision: 5,
      slug: 'office-lateral-range',
      topologyGraph: {
        schemaVersion: '1.0.0',
        nodes: [{ id: 'host-2' }, { id: 'switch-2' }],
        edges: [],
      },
      topologySpec: {
        vpcCidr: '10.90.0.0/16',
        networkZones: [{ key: 'office', name: 'Office', purpose: 'office', cidr: '10.90.10.0/24' }],
        hosts: [{ key: 'office-client', name: 'Office Client', zoneKey: 'office', role: 'workstation', privateIp: '10.90.10.10' }],
        publicEntry: {
          hostKey: 'office-client',
          protocols: [{ protocol: 'rdp', port: 3389 }],
        },
      },
    },
  ],
};

beforeEach(() => {
  window.sessionStorage.clear();
  workspaceState.value = null;
  fetchRangeTemplatesMock.mockReset();
  cloneRangeTemplateMock.mockReset();
  createRangeTemplateMock.mockReset();
  launchRangeInstanceMock.mockReset();
  updateRangeTemplateMock.mockReset();
  shareRangeTemplateMock.mockReset();
  unshareRangeTemplateMock.mockReset();
  deleteRangeTemplateMock.mockReset();
  pushMock.mockReset();
  replaceMock.mockReset();
  routerMock.push = pushMock;
  routerMock.replace = replaceMock;
  window.history.replaceState(null, '', '/admin/scenarios?view=mine');
  sessionState.profile = {
    id: 'admin-user',
    username: 'admin',
    role: 'admin',
  };
});

afterEach(() => {
  cleanup();
});

function openTemplateActionMenu(row: HTMLElement) {
  fireEvent.keyDown(within(row).getByRole('button', { name: '更多操作' }), {
    key: 'Enter',
  });
}

function selectTemplateView(view: 'mine' | 'platform') {
  fireEvent.mouseDown(screen.getByRole('tab', { name: view === 'mine' ? '我的拓扑' : '平台拓扑' }), { button: 0, ctrlKey: false });
}

describe('TemplatesScreen', () => {

  it('publishes an owned topology with publish permission and a false write capability', async () => {
    sessionState.profile = { id: 'publish-owner', username: 'publisher', role: 'user', rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'space-a', permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['module.range.access', 'range.template.read', 'range.template.private.read', 'range.template.publish'] }] };
    const template = { ...bootstrapPayload.rangeTemplates[1], ownerUserId: sessionState.profile.id, canManage: false };
    fetchRangeTemplatesMock.mockResolvedValue([template]);
    shareRangeTemplateMock.mockResolvedValue({ ...template, status: 'published', visibility: 'platform' });
    render(<TemplatesScreen />);
    const row = await screen.findByRole('row', { name: /办公网横向移动靶场/ });
    expect(within(row).getByRole('button', { name: '更多操作' }).closest('td')?.dataset.columnId).toBe('actions');
    openTemplateActionMenu(row);
    expect(screen.queryByRole('menuitem', { name: '编辑信息' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '复制拓扑' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '删除拓扑' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: '发布到平台' }));
    await waitFor(() => expect(shareRangeTemplateMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', template.id, { expectedRevision: template.revision }));
    expect(updateRangeTemplateMock).not.toHaveBeenCalled();
  });

  it('deletes an owned topology with delete permission and a false write capability', async () => {
    sessionState.profile = { id: 'delete-owner', username: 'deleter', role: 'user', rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'space-a', permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['module.range.access', 'range.template.read', 'range.template.delete'] }] };
    window.history.replaceState(null, '', '/admin/scenarios?view=platform');
    const template = { ...bootstrapPayload.rangeTemplates[0], ownerUserId: sessionState.profile.id, canManage: false };
    fetchRangeTemplatesMock.mockResolvedValue([template]);
    deleteRangeTemplateMock.mockResolvedValue(undefined);
    render(<TemplatesScreen />);
    const row = await screen.findByRole('row', { name: /企业攻防靶场/ });
    openTemplateActionMenu(row);
    expect(screen.queryByRole('menuitem', { name: '编辑信息' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '复制拓扑' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '回退为私有' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: '删除拓扑' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: '删除拓扑' })).getByRole('button', { name: '删除拓扑' }));
    await waitFor(() => expect(deleteRangeTemplateMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', template.id));
    expect(updateRangeTemplateMock).not.toHaveBeenCalled();
  });

  it('copies the published version of a created topology owned by another user', async () => {
    window.history.replaceState(null, '', '/admin/scenarios?view=mine&creator=me');
    const template = { ...bootstrapPayload.rangeTemplates[0], id: 'created-for-other', name: '代建公开拓扑', ownerUserId: 'other-owner', canManage: false };
    fetchRangeTemplatesMock.mockResolvedValue([template]);
    cloneRangeTemplateMock.mockResolvedValue({ ...template, id: 'created-copy', name: '本人副本', ownerUserId: 'admin-user', visibility: 'private', status: 'private', canManage: true });
    render(<TemplatesScreen />);
    const row = await screen.findByRole('row', { name: /代建公开拓扑/ });
    expect(within(row).queryByRole('button', { name: '进入编排' })).toBeNull();
    openTemplateActionMenu(row);
    expect(screen.queryByRole('menuitem', { name: '编辑信息' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: '复制拓扑' }));
    await waitFor(() => expect(cloneRangeTemplateMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', template.id, 'platform'));
  });

  it('creates an instance from the published version in the creator union view', async () => {
    window.history.replaceState(null, '', '/admin/scenarios?view=mine&creator=me');
    const template = { ...bootstrapPayload.rangeTemplates[0], id: 'created-published', name: '代建发布拓扑', ownerUserId: 'other-owner', canManage: false };
    fetchRangeTemplatesMock.mockResolvedValue([template]);
    launchRangeInstanceMock.mockResolvedValue({ id: 'from-published' });
    render(<TemplatesScreen />);
    const row = await screen.findByRole('row', { name: /代建发布拓扑/ });
    fireEvent.click(within(row).getByRole('button', { name: '创建实例' }));
    const dialog = screen.getByRole('dialog', { name: '创建实例' });
    fireEvent.change(within(dialog).getByLabelText('到期时间'), { target: { value: '2100-01-01T12:00' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认创建' }));
    await waitFor(() => expect(launchRangeInstanceMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', expect.objectContaining({
      templateId: template.id, usePublishedVersion: true,
    }), expect.any(String)));
  });

  it.each(['admin', 'user'] as const)('defaults %s to published topology with moderation only for administrators', async role => {
    sessionState.profile = { id: 'viewer', username: 'viewer', role };
    window.history.replaceState(null, '', '/admin/scenarios?view=all');
    const template = { ...bootstrapPayload.rangeTemplates[0], ownerUserId: 'other-owner', canManage: false, revision: 7 };
    fetchRangeTemplatesMock.mockImplementation(async (_url, _token, view) => view === 'platform' ? [template] : []);
    unshareRangeTemplateMock.mockResolvedValue({ ...template, visibility: 'private', status: 'private', revision: 8 });
    render(<TemplatesScreen />);
    const row = await screen.findByRole('row', { name: /企业攻防靶场/ });
    expect(screen.getByRole('tab', { name: '平台拓扑', selected: true })).toBeTruthy();
    expect(screen.queryByRole('tab', { name: '全部拓扑' })).toBeNull();
    expect(within(row).queryByRole('button', { name: '进入编排' })).toBeNull();
    expect(within(row).getByRole('button', { name: '创建实例' })).toBeTruthy();
    openTemplateActionMenu(row);
    expect(screen.getByRole('menuitem', { name: '复制拓扑' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: '编辑信息' })).toBeNull();
    if (role === 'admin') {
      expect(screen.getByRole('menuitem', { name: '删除拓扑' })).toBeTruthy();
      fireEvent.click(screen.getByRole('menuitem', { name: '回退为私有' }));
      await waitFor(() => expect(unshareRangeTemplateMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', template.id, { expectedRevision: 7 }));
      await waitFor(() => expect(screen.queryByRole('row', { name: /企业攻防靶场/ })).toBeNull());
    } else {
      expect(screen.queryByRole('menuitem', { name: '删除拓扑' })).toBeNull();
      expect(screen.queryByRole('menuitem', { name: '回退为私有' })).toBeNull();
    }
  });

  it('retries the active template view after a load failure', async () => {
    fetchRangeTemplatesMock
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValueOnce(bootstrapPayload.rangeTemplates);

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    fireEvent.click(await screen.findByRole('button', { name: '重试加载' }));

    expect(await screen.findByText('企业攻防靶场')).toBeTruthy();
    expect(fetchRangeTemplatesMock).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('table', { name: '拓扑列表' }).querySelector('tbody')?.className).toContain(
      'admin-data-table-body-enter',
    );
  });

  it('splits 平台拓扑 and 我的拓扑 while keeping 发布到平台 as a list action', async () => {
    fetchRangeTemplatesMock.mockImplementation(async (_apiBaseUrl: string, _token: string, view: 'platform' | 'mine') =>
      view === 'platform' ? [bootstrapPayload.rangeTemplates[0]] : bootstrapPayload.rangeTemplates,
    );

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByRole('tab', { name: '平台拓扑' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '我的拓扑' })).toBeTruthy();

    selectTemplateView('platform');
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: '平台拓扑' }).getAttribute('aria-selected')).toBe('true');
      expect(screen.queryByRole('row', { name: /办公网横向移动靶场/ })).toBeNull();
    });
    expect(screen.getByRole('row', { name: /企业攻防靶场/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: '新建拓扑' })).toBeTruthy();

    selectTemplateView('mine');
    expect(await screen.findByText('办公网横向移动靶场')).toBeTruthy();

    const privateRow = screen.getByRole('row', { name: /办公网横向移动靶场/ });
    openTemplateActionMenu(privateRow);
    expect(screen.getByRole('menuitem', { name: '发布到平台' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: '取消发布' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '回退为私有' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '发布版本' })).toBeNull();
  });

  it('uses the server management capability for an ordinary user whose OIDC subject differs from the platform user ID', async () => {
    sessionState.profile = {
      id: 'oidc-subject-bob',
      username: 'bob',
      role: 'user',
    };
    const ownedTemplate = {
      ...bootstrapPayload.rangeTemplates[1],
      ownerUserId: 'platform-user-bob',
      createdBy: 'bob',
      canManage: true,
    };
    fetchRangeTemplatesMock.mockImplementation(async (_apiBaseUrl: string, _token: string, view: 'platform' | 'mine') =>
      view === 'mine' ? [ownedTemplate] : [],
    );

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('办公网横向移动靶场');
    const row = screen.getByRole('row', { name: /办公网横向移动靶场/ });

    expect((within(row).getByRole('button', { name: '进入编排' }) as HTMLButtonElement).disabled).toBe(false);

    openTemplateActionMenu(row);

    expect(screen.getByRole('menuitem', { name: '编辑信息' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: '发布到平台' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: '删除拓扑' })).toBeTruthy();
  });

  it('retains an ordinary owner in 我的拓扑 after publishing with a different OIDC subject', async () => {
    sessionState.profile = {
      id: 'oidc-subject-bob',
      username: 'bob',
      role: 'user',
    };
    const ownedTemplate = {
      ...bootstrapPayload.rangeTemplates[1],
      ownerUserId: 'platform-user-bob',
      createdBy: 'bob',
      canManage: true,
    };
    shareRangeTemplateMock.mockResolvedValue({
      ...ownedTemplate,
      visibility: 'platform',
      status: 'published',
      revision: 6,
      canManage: true,
    });
    fetchRangeTemplatesMock.mockImplementation(async (_apiBaseUrl: string, _token: string, view: 'platform' | 'mine') =>
      view === 'mine' ? [ownedTemplate] : [],
    );

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('办公网横向移动靶场');
    const row = screen.getByRole('row', { name: /办公网横向移动靶场/ });
    openTemplateActionMenu(row);
    fireEvent.click(screen.getByRole('menuitem', { name: '发布到平台' }));

    await waitFor(() => {
      expect(shareRangeTemplateMock).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        'template-2',
        { expectedRevision: 5 },
      );
      expect(within(screen.getByRole('row', { name: /办公网横向移动靶场/ })).getByText('已发布')).toBeTruthy();
    });
  });

  it('clones published platform templates into 我的拓扑 only when an ordinary user chooses 复制拓扑', async () => {
    sessionState.profile = {
      id: 'user-bob',
      username: 'bob',
      role: 'user',
    };
    cloneRangeTemplateMock.mockResolvedValue({
      ...bootstrapPayload.rangeTemplates[0],
      id: 'template-clone-1',
      ownerUserId: 'user-bob',
      createdBy: 'user-bob',
      visibility: 'private',
    });
    fetchRangeTemplatesMock.mockImplementation(async (_apiBaseUrl: string, _token: string, view: 'platform' | 'mine') =>
      view === 'platform' ? [bootstrapPayload.rangeTemplates[0]] : [],
    );

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByRole('tab', { name: '平台拓扑' });
    selectTemplateView('platform');
    await screen.findByText('企业攻防靶场');
    const row = screen.getByRole('row', { name: /企业攻防靶场/ });
    expect(within(row).queryByRole('button', { name: '进入编排' })).toBeNull();
    openTemplateActionMenu(row);
    fireEvent.click(screen.getByRole('menuitem', { name: '复制拓扑' }));
    await waitFor(() => expect(cloneRangeTemplateMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', 'template-1', 'platform'));
    expect(pushMock).not.toHaveBeenCalled();
  });

  it("does not render another user's unpublished platform template in 平台拓扑 for ordinary users", async () => {
    sessionState.profile = {
      id: 'user-bob',
      username: 'bob',
      role: 'user',
    };
    fetchRangeTemplatesMock.mockImplementation(async (_apiBaseUrl: string, _token: string, view: 'platform' | 'mine') =>
      view === 'platform' ? [] : [],
    );

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByRole('tab', { name: '平台拓扑' });
    selectTemplateView('platform');
    expect(screen.queryByText('办公网横向移动靶场')).toBeNull();
  });

  it.each(['missing write permission', 'read-only space', 'provisioning disabled'])('consumes a create link without opening for %s', async reason => {
    fetchRangeTemplatesMock.mockResolvedValue([]);
    workspaceState.value = { workspace: {
      id: 'space-a', provider: 'alibaba_cloud', isReadOnly: reason === 'read-only space',
      capabilities: { provisioning: reason !== 'provisioning disabled', rangeProvisioning: true },
    } };
    sessionState.profile = {
      id: 'author', username: 'author', role: 'user', rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'space-a',
      permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: [
        'module.range.access', 'range.template.read', 'range.template.private.read',
        ...(reason === 'missing write permission' ? [] : ['range.template.write']),
      ] }],
    };
    window.history.replaceState(null, '', '/admin/scenarios?view=mine&action=create');

    render(<TemplatesScreen />);
    await waitFor(() => expect(window.location.search).toBe('?view=mine'));
    expect(screen.queryByRole('dialog', { name: '新建拓扑' })).toBeNull();
    expect(pushMock).not.toHaveBeenCalled();
  });

  it('opens a local new-template editor without calling the create API', async () => {
    fetchRangeTemplatesMock.mockResolvedValue([]);
    window.sessionStorage.clear();

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    fireEvent.click(await screen.findByRole('button', { name: '新建拓扑' }));

    const dialog = screen.getByRole('dialog', { name: '新建拓扑' });

    fireEvent.change(within(dialog).getByLabelText('拓扑名称'), {
      target: { value: '企业攻防靶场 V2' },
    });
    fireEvent.change(within(dialog).getByLabelText('拓扑描述'), {
      target: { value: '用于综合渗透训练的企业网络靶场' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '创建并进入编排' }));

    expect(createRangeTemplateMock).not.toHaveBeenCalled();
    expect(pushMock).toHaveBeenCalledWith('/admin/scenarios/new');
    expect(JSON.parse(window.sessionStorage.getItem('template-editor:new-template') ?? '{}')).toMatchObject({
      name: '企业攻防靶场 V2',
      description: '用于综合渗透训练的企业网络靶场',
      draftId: expect.any(String),
    });
  });

  it('shows 回退为私有 for shared scenarios and calls the explicit unshare action', async () => {
    fetchRangeTemplatesMock.mockImplementation(async (_apiBaseUrl: string, _token: string, view: 'platform' | 'mine') =>
      view === 'platform' ? [bootstrapPayload.rangeTemplates[0]] : bootstrapPayload.rangeTemplates,
    );
    unshareRangeTemplateMock.mockResolvedValue({
      ...bootstrapPayload.rangeTemplates[0],
      visibility: 'private',
      status: 'private',
      revision: 4,
    });

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('企业攻防靶场');

    const publishedRow = screen.getByRole('row', { name: /企业攻防靶场/ });

    openTemplateActionMenu(publishedRow);
    expect(screen.getByRole('menuitem', { name: '回退为私有' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: '发布版本' })).toBeNull();

    fireEvent.click(screen.getByRole('menuitem', { name: '回退为私有' }));

    await waitFor(() => {
      expect(unshareRangeTemplateMock).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        'template-1',
        { expectedRevision: 3 },
      );
    });

    await waitFor(() => {
      expect(within(publishedRow).getByText('私有')).toBeTruthy();
    });
    expect(screen.getByText('已回退为私有。')).toBeTruthy();
  });

  it('shows a conflict-specific message when template deletion is blocked by active instances', async () => {
    fetchRangeTemplatesMock.mockImplementation(async (_apiBaseUrl: string, _token: string, view: 'platform' | 'mine') =>
      view === 'platform' ? [bootstrapPayload.rangeTemplates[0]] : bootstrapPayload.rangeTemplates,
    );
    deleteRangeTemplateMock.mockRejectedValue(new AdminApiError(409, 'template has active instances'));

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('企业攻防靶场');

    const row = screen.getByRole('row', { name: /企业攻防靶场/ });

    openTemplateActionMenu(row);
    fireEvent.click(screen.getByRole('menuitem', { name: '删除拓扑' }));
    fireEvent.click(screen.getByRole('button', { name: '删除拓扑' }));

    await waitFor(() => {
      expect(
        screen.getByText('当前拓扑仍有关联的未销毁实例，请先销毁这些实例后再删除拓扑。已销毁实例历史会继续保留。'),
      ).toBeTruthy();
    });
    expect(screen.getByText('企业攻防靶场')).toBeTruthy();
  });

  it('copies the selected template instead of creating a default skeleton', async () => {
    fetchRangeTemplatesMock.mockImplementation(async (_apiBaseUrl: string, _token: string, view: 'platform' | 'mine') =>
      view === 'platform' ? [bootstrapPayload.rangeTemplates[0]] : bootstrapPayload.rangeTemplates,
    );
    cloneRangeTemplateMock.mockResolvedValue({
      id: 'template-3',
      name: '企业攻防靶场 副本',
      ownerUserId: 'admin-user',
      visibility: 'private',
      status: 'private',
      revision: 1,
      slug: 'enterprise-range-copy',
    });

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('企业攻防靶场');

    const publishedRow = screen.getByRole('row', { name: /企业攻防靶场/ });
    openTemplateActionMenu(publishedRow);
    fireEvent.click(screen.getByRole('menuitem', { name: '复制拓扑' }));

    await waitFor(() => {
      expect(cloneRangeTemplateMock).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        'template-1',
      );
    });
  });

  it('launches numbered independent ranges from the template entry', async () => {
    fetchRangeTemplatesMock.mockResolvedValue(bootstrapPayload.rangeTemplates);
    launchRangeInstanceMock.mockResolvedValueOnce({ id: 'batch-1' }).mockResolvedValueOnce({ id: 'batch-2' });
    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);
    await screen.findByText('办公网横向移动靶场');
    openTemplateActionMenu(screen.getByRole('row', { name: /办公网横向移动靶场/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: '创建实例' }));
    const dialog = screen.getByRole('dialog', { name: '创建实例' });
    fireEvent.change(within(dialog).getByLabelText('到期时间'), { target: { value: '2100-01-01T12:00' } });
    fireEvent.change(within(dialog).getByLabelText('编排实例数量'), { target: { value: '2' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认创建' }));
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/admin/ranges'));
    expect(launchRangeInstanceMock.mock.calls.map(call => call[2].name)).toEqual(['办公网横向移动靶场 实例-1', '办公网横向移动靶场 实例-2']);
  });

  it('asks for instance name and expiresAt before launching', async () => {
    fetchRangeTemplatesMock.mockImplementation(async (_apiBaseUrl: string, _token: string, view: 'platform' | 'mine') =>
      view === 'platform' ? [bootstrapPayload.rangeTemplates[0]] : bootstrapPayload.rangeTemplates,
    );
    launchRangeInstanceMock.mockResolvedValue({
      id: 'range-100',
      name: '办公网横向移动靶场 实例',
      templateId: 'template-2',
      status: 'pending_create',
    });

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('办公网横向移动靶场');

    const draftRow = screen.getByRole('row', { name: /办公网横向移动靶场/ });

    openTemplateActionMenu(draftRow);
    fireEvent.click(screen.getByRole('menuitem', { name: '创建实例' }));

    const dialog = screen.getByRole('dialog', { name: '创建实例' });
    expect(within(dialog).getByLabelText('实例名')).toBeTruthy();
    expect(within(dialog).getByLabelText('到期时间')).toBeTruthy();

    fireEvent.change(within(dialog).getByLabelText('实例名'), {
      target: { value: '办公网横向移动靶场-测试实例' },
    });
    fireEvent.change(within(dialog).getByLabelText('到期时间'), {
      target: { value: '2100-07-09T20:30' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认创建' }));

    await waitFor(() => {
      expect(launchRangeInstanceMock).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        {
          templateId: 'template-2',
          name: '办公网横向移动靶场-测试实例',
          expiresAt: new Date('2100-07-09T20:30').toISOString(),
        },
        expect.any(String),
      );
    });

    expect(pushMock).toHaveBeenCalledWith('/admin/ranges/range-100');
  });

  it('reuses the same launch request after an unknown result and locks its parameters', async () => {
    fetchRangeTemplatesMock.mockResolvedValue(bootstrapPayload.rangeTemplates);
    launchRangeInstanceMock.mockRejectedValue(new TypeError('Network connection lost'));
    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);
    await screen.findByText('办公网横向移动靶场');
    openTemplateActionMenu(screen.getByRole('row', { name: /办公网横向移动靶场/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: '创建实例' }));
    const dialog = screen.getByRole('dialog', { name: '创建实例' });
    fireEvent.change(within(dialog).getByLabelText('到期时间'), { target: { value: '2100-01-01T12:00' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认创建' }));
    await screen.findByText(/创建结果尚未确认/);
    const firstRequest = launchRangeInstanceMock.mock.calls[0];
    expect(firstRequest[3]).toMatch(/^[0-9a-f-]{36}$/);
    fireEvent.click(within(dialog).getByRole('button', { name: '查询原请求' }));
    await waitFor(() => expect(launchRangeInstanceMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(within(dialog).getByRole('button', { name: '查询原请求' }).hasAttribute('disabled')).toBe(false));
    expect(launchRangeInstanceMock.mock.calls[1]).toEqual(firstRequest);
    expect((within(dialog).getByLabelText('实例名') as HTMLInputElement).disabled).toBe(true);
    expect((within(dialog).getByLabelText('编排实例数量') as HTMLInputElement).disabled).toBe(true);
    expect(launchRangeInstanceMock).toHaveBeenCalledTimes(2);
  });

  it('requires confirmation before deleting a template', async () => {
    fetchRangeTemplatesMock.mockImplementation(async (_apiBaseUrl: string, _token: string, view: 'platform' | 'mine') =>
      view === 'platform' ? [bootstrapPayload.rangeTemplates[0]] : bootstrapPayload.rangeTemplates,
    );

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('办公网横向移动靶场');

    const draftRow = screen.getByRole('row', { name: /办公网横向移动靶场/ });

    openTemplateActionMenu(draftRow);
    fireEvent.click(screen.getByRole('menuitem', { name: '删除拓扑' }));

    expect(screen.getByRole('dialog', { name: '删除拓扑' })).toBeTruthy();
    expect(
      screen.getByText(/删除“办公网横向移动靶场”后不可恢复，需先销毁关联实例。/),
    ).toBeTruthy();
  });

  it('publishes a private topology through the dedicated share action with its revision', async () => {
    fetchRangeTemplatesMock.mockImplementation(async (_apiBaseUrl: string, _token: string, view: 'platform' | 'mine') =>
      view === 'platform' ? [bootstrapPayload.rangeTemplates[0]] : bootstrapPayload.rangeTemplates,
    );
    shareRangeTemplateMock.mockResolvedValue({
      ...bootstrapPayload.rangeTemplates[1],
      visibility: 'platform',
      status: 'published',
      revision: 6,
    });

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('办公网横向移动靶场');

    const draftRow = screen.getByRole('row', { name: /办公网横向移动靶场/ });
    openTemplateActionMenu(draftRow);
    fireEvent.click(screen.getByRole('menuitem', { name: '发布到平台' }));

    await waitFor(() => {
      expect(shareRangeTemplateMock).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        'template-2',
        { expectedRevision: 5 },
      );
    });
  });
});
