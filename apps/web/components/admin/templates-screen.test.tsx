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
  it('keeps missing creators distinct from real users in display, filters and ownership', async () => {
    sessionState.profile = { id: 'viewer', username: 'admin', role: 'user' };
    window.history.replaceState(null, '', '/admin/scenarios?view=platform');
    const templates = [null, undefined, '', ' \t\n\u3000 ', 'admin', ' alice '].map((createdBy, index) => ({
      ...bootstrapPayload.rangeTemplates[0],
      id: `creator-template-${index}`,
      name: `创建人回归拓扑 ${index}`,
      createdBy,
      ownerUserId: 'other-owner',
      canManage: false,
    }));
    const ownedTemplate = { ...bootstrapPayload.rangeTemplates[1], createdBy: null, ownerUserId: 'viewer', canManage: true };
    fetchRangeTemplatesMock.mockImplementation(async (_url, _token, view) => view === 'mine' ? [ownedTemplate] : templates);

    render(<TemplatesScreen />);
    await screen.findByText(templates[5]!.name);
    const table = screen.getByRole('table', { name: '拓扑列表' });
    expect(Array.from(table.querySelectorAll('tbody td[data-column-id="creator"]'), cell => cell.textContent))
      .toEqual(['未记录', '未记录', '未记录', '未记录', 'admin', 'alice']);
    expect(within(table).queryByRole('button', { name: '进入编排' })).toBeNull();
    openTemplateActionMenu(screen.getByRole('row', { name: /创建人回归拓扑 0/ }));
    expect(screen.queryByRole('menuitem', { name: '编辑信息' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '发布到平台' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '回退为私有' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '删除拓扑' })).toBeNull();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

    const creatorFilter = screen.getByRole('combobox', { name: '按创建人筛选' });
    fireEvent.keyDown(creatorFilter, { key: 'ArrowDown' });
    expect(screen.getAllByRole('option').map(option => option.textContent))
      .toEqual(['全部创建人', ...['未记录', 'admin', 'alice'].sort((left, right) => left.localeCompare(right, 'zh-CN'))]);
    fireEvent.click(screen.getByRole('option', { name: 'admin' }));
    expect(within(table).getAllByRole('row')).toHaveLength(2);
    expect(within(table).getByText(templates[4]!.name)).toBeTruthy();

    fireEvent.keyDown(creatorFilter, { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('option', { name: '未记录' }));
    expect(within(table).getAllByRole('row')).toHaveLength(5);
    for (const template of templates.slice(0, 4)) {
      expect(within(table).getByText(template.name)).toBeTruthy();
    }

    fireEvent.keyDown(creatorFilter, { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('option', { name: 'alice' }));
    expect(within(table).getAllByRole('row')).toHaveLength(2);
    expect(within(table).getByText(templates[5]!.name)).toBeTruthy();

    selectTemplateView('mine');
    const ownedRow = await screen.findByRole('row', { name: /办公网横向移动靶场/ });
    expect(fetchRangeTemplatesMock).toHaveBeenLastCalledWith('http://localhost:3001', 'dev-admin-token', 'mine');
    expect(within(table).getAllByRole('row')).toHaveLength(2);
    expect(within(ownedRow).getByText('未记录')).toBeTruthy();
    expect(within(ownedRow).getByRole('button', { name: '进入编排' })).toBeTruthy();
  });

  it('opens the original detail with filters and page for a public-only scoped reader', async () => {
    sessionState.profile = { id: 'reader', username: 'reader', role: 'admin', rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'space-a', permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['module.range.access', 'range.image.read', 'range.template.read'] }] };
    window.history.replaceState(null, '', '/admin/scenarios?view=mine&search=公开&page=2');
    fetchRangeTemplatesMock.mockResolvedValue(Array.from({ length: 25 }, (_, index) => ({ ...bootstrapPayload.rangeTemplates[0], id: `public-${index}`, name: `公开拓扑${index}`, canManage: false })));
    render(<TemplatesScreen />);
    const row = await screen.findByRole('row', { name: /公开拓扑20/ });
    expect(fetchRangeTemplatesMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', 'platform');
    expect(screen.queryByRole('tab', { name: '我的拓扑' })).toBeNull();
    expect(screen.queryByRole('button', { name: '新建拓扑' })).toBeNull();
    expect(screen.queryByRole('button', { name: '创建实例' })).toBeNull();
    expect(screen.queryByRole('button', { name: '更多操作' })).toBeNull();
    expect(screen.getByRole('table', { name: '拓扑列表' }).querySelector<HTMLTableColElement>('col[data-dense-column="actions"]')?.style.width).toBe('14%');
    fireEvent.click(within(row).getByRole('button', { name: '查看拓扑' }));
    const url = new URL(pushMock.mock.calls[0][0], 'http://localhost');
    expect(url.pathname).toBe('/admin/scenarios/public-20');
    const returned = new URL(url.searchParams.get('listReturnTo')!, 'http://localhost');
    expect(returned.pathname).toBe('/admin/scenarios');
    expect(Object.fromEntries(returned.searchParams)).toEqual({ view: 'platform', search: '公开', page: '2' });
    expect(cloneRangeTemplateMock).not.toHaveBeenCalled();
    expect(launchRangeInstanceMock).not.toHaveBeenCalled();
  });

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

  it('restores a fresh cached view after returning to the page', async () => {
    fetchRangeTemplatesMock.mockResolvedValue([bootstrapPayload.rangeTemplates[0]]);

    function CachedTemplatesScreen({ visible }: { visible: boolean }) {
      return (
        <AdminScreenCacheProvider>
          {visible ? <TemplatesScreen apiBaseUrl="http://localhost:3001" /> : null}
        </AdminScreenCacheProvider>
      );
    }

    const { rerender } = render(<CachedTemplatesScreen visible />);

    expect(await screen.findByText('企业攻防靶场')).toBeTruthy();
    expect(fetchRangeTemplatesMock).toHaveBeenCalledTimes(1);

    rerender(<CachedTemplatesScreen visible={false} />);
    rerender(<CachedTemplatesScreen visible />);

    expect(await screen.findByText('企业攻防靶场')).toBeTruthy();
    expect(fetchRangeTemplatesMock).toHaveBeenCalledTimes(1);
  });

  it('renders the scenario workbench as the default admin home surface', async () => {
    fetchRangeTemplatesMock.mockImplementation(async (_apiBaseUrl: string, _token: string, view: 'platform' | 'mine') =>
      view === 'platform' ? [bootstrapPayload.rangeTemplates[0]] : bootstrapPayload.rangeTemplates,
    );

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByRole('heading', { name: '编排中心', level: 1 })).toBeTruthy();
    await screen.findByText('企业攻防靶场');

    expect(screen.getByRole('tablist', { name: '筛选拓扑名称视图' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '平台拓扑' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '我的拓扑' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '新建拓扑' })).toBeTruthy();
    expect(screen.queryByRole('tablist', { name: '靶场编排状态筛选' })).toBeNull();
    expect(screen.queryByRole('button', { name: '全部编排' })).toBeNull();
    expect(screen.queryByRole('button', { name: '已发布' })).toBeNull();
    expect(screen.queryByRole('button', { name: '私有' })).toBeNull();
    expect(screen.getByRole('searchbox', { name: '筛选拓扑名称' })).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: '筛选靶场标识' })).toBeNull();
    expect(screen.getByRole('table', { name: '拓扑列表' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '拓扑名称' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '创建人' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '拓扑描述' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '拓扑概览' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '状态' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '操作' })).toBeTruthy();
    const table = screen.getByRole('table', { name: '拓扑列表' });
    expect(within(table).getAllByRole('columnheader').map((header) => header.textContent?.trim())).toEqual([
      '拓扑名称',
      '拓扑概览',
      '拓扑描述',
      '创建人',
      '状态',
      '操作',
    ]);
    expect(table.querySelector<HTMLTableColElement>('col[data-dense-column="template"]')?.style.width).toBe('22%');
    expect(table.querySelector<HTMLTableColElement>('col[data-dense-column="topology"]')?.style.width).toBe('17%');
    expect(table.querySelector<HTMLTableColElement>('col[data-dense-column="description"]')?.style.width).toBe('29%');
    expect(table.querySelector<HTMLTableColElement>('col[data-dense-column="actions"]')?.style.width).toBe('14%');
    expect(table.querySelector<HTMLTableColElement>('col[data-dense-column="actions"]')?.dataset.proportional).toBe('true');
    expect(screen.queryByText('模板')).toBeNull();
    expect(screen.queryByText('状态与版本 / 操作')).toBeNull();
    expect(screen.queryByText('名称 / 标识 / 描述')).toBeNull();
    expect(screen.queryByText('区域 / 主机 / 入口')).toBeNull();
    expect(screen.queryByText('发布状态 / 草稿版本 / 模块')).toBeNull();
    expect(screen.queryByText('进入编排 / 更多操作')).toBeNull();
    expect(screen.queryByText('template-1')).toBeNull();
    expect(screen.queryByText('browser-demo-template')).toBeNull();
    expect(screen.queryByText('入口主机：')).toBeNull();
    expect(screen.queryByText('infra/opentofu/modules/alicloud-enterprise-range')).toBeNull();
    expect(screen.queryByText(/^共 \d+ 个$/)).toBeNull();
    expect(screen.queryByRole('button', { name: '编排 enterprise-range' })).toBeNull();
    expect(screen.queryByRole('button', { name: '更多操作 enterprise-range' })).toBeNull();
    expect(screen.queryByText('当前结果')).toBeNull();
    expect(screen.queryByText('用列表管理模板资产，进入编排页后再处理拓扑和节点细节。')).toBeNull();
    expect(screen.queryByText('主操作始终是“进入编排”，其他动作收进行级操作里。')).toBeNull();
    expect(screen.queryByText('模板总数')).toBeNull();
    expect(screen.queryByText('靶场模板与拓扑编辑')).toBeNull();
    expect(screen.queryByLabelText('靶场编排统计')).toBeNull();
    expect(screen.queryByText('已发布 1')).toBeNull();
    expect(screen.queryByText('私有 1')).toBeNull();
    expect(screen.queryByText('总节点 5')).toBeNull();
    expect(within(table).getAllByText('未记录')).toHaveLength(2);
    expect(screen.queryByText('已发布 v1.0.0')).toBeNull();

    const publishedRow = screen.getByRole('row', { name: /企业攻防靶场/ });
    expect(publishedRow.querySelector('[data-column-id="status"] [data-status="published"]')?.textContent).toBe('已发布');
    expect(within(publishedRow).queryByRole('button', { name: /展开拓扑详情/ })).toBeNull();
    expect(publishedRow.querySelector('[data-column-id="topology"]')?.textContent).toContain('区域 2');
    expect(publishedRow.querySelector('[data-column-id="topology"]')?.textContent).toContain('主机 2');
    expect(publishedRow.querySelector('[data-column-id="topology"]')?.textContent).toContain('节点 3');
    expect(publishedRow.querySelector('[data-column-id="creator"]')?.textContent).toContain('未记录');
    expect(publishedRow.querySelector('[data-column-id="description"]')?.textContent).toContain('暂无描述');

    const searchField = screen.getByRole('searchbox', { name: '筛选拓扑名称' });

    fireEvent.change(searchField, { target: { value: '办公网' } });

    expect(screen.queryByText('企业攻防靶场')).toBeNull();
    expect(screen.getByText('办公网横向移动靶场')).toBeTruthy();
  });

  it('keeps the status with the name and both actions accessible in a narrow list', async () => {
    window.history.replaceState(null, '', '/admin/scenarios?view=platform');
    fetchRangeTemplatesMock.mockResolvedValue(bootstrapPayload.rangeTemplates);
    const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(330);
    try {
      render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);
      const row = await screen.findByRole('row', { name: /企业攻防靶场/ });
      expect(row.querySelector('[data-column-id="template"] [data-status="published"]')?.textContent).toBe('已发布');
      expect(within(row).getByRole('button', { name: '创建实例' })).toBeTruthy();
      expect(within(row).getByRole('button', { name: '更多操作' })).toBeTruthy();
      expect(within(row).queryByRole('button', { name: /展开拓扑详情/ })).toBeNull();
    } finally {
      width.mockRestore();
    }
  });

  it('keeps the current view columns around an in-table empty state', async () => {
    fetchRangeTemplatesMock.mockResolvedValue([]);

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('暂无我的拓扑')).toBeTruthy();
    expect(screen.getByRole('tab', { name: '我的拓扑', selected: true })).toBeTruthy();

    const table = screen.getByRole('table', { name: '拓扑列表' });
    expect(within(table).getByRole('columnheader', { name: '拓扑名称' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: '创建人' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: '拓扑描述' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: '拓扑概览' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: '状态' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: '操作' })).toBeTruthy();

    const stateCell = screen.getByText('暂无我的拓扑').closest('td');
    expect(stateCell?.getAttribute('colspan')).toBe('6');
    expect(stateCell?.querySelector('[data-slot="async-content-state"][data-variant="empty"]')).toBeTruthy();
    expect(within(stateCell as HTMLElement).queryByRole('button', { name: '新建拓扑' })).toBeNull();
  });

  it('keeps table headers visible while the initial view is loading', async () => {
    fetchRangeTemplatesMock.mockImplementation(
      () =>
        new Promise(() => {
          // Keep the first request pending so the loading frame remains observable.
        }),
    );

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByRole('status', { name: '正在加载拓扑列表' })).toBeTruthy();

    const table = screen.getByRole('table', { name: '拓扑列表' });
    expect(table.getAttribute('aria-busy')).toBe('true');
    expect(within(table).getByRole('columnheader', { name: '拓扑名称' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: '创建人' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: '拓扑描述' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: '拓扑概览' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: '状态' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: '操作' })).toBeTruthy();
  });

  it('keeps URL-backed views lazy across mine and platform template fetches', async () => {
    fetchRangeTemplatesMock.mockImplementation(async (_apiBaseUrl: string, _token: string, view: 'platform' | 'mine') =>
      view === 'platform' ? [bootstrapPayload.rangeTemplates[0]] : [bootstrapPayload.rangeTemplates[1]],
    );

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('办公网横向移动靶场')).toBeTruthy();
    expect(fetchRangeTemplatesMock).toHaveBeenCalledTimes(1);
    expect(fetchRangeTemplatesMock).toHaveBeenLastCalledWith('http://localhost:3001', 'dev-admin-token', 'mine');

    selectTemplateView('platform');

    expect(await screen.findByText('企业攻防靶场')).toBeTruthy();
    expect(fetchRangeTemplatesMock).toHaveBeenCalledTimes(2);
    expect(fetchRangeTemplatesMock).toHaveBeenLastCalledWith('http://localhost:3001', 'dev-admin-token', 'platform');
    expect(window.location.search).toBe('?view=platform');
  });

  it('shows a table-body skeleton before empty state when opening an unloaded platform view', async () => {
    fetchRangeTemplatesMock.mockImplementation(
      (_apiBaseUrl: string, _token: string, view: 'platform' | 'mine') =>
        view === 'platform'
          ? new Promise(() => {
              // Keep the platform request pending after the view switch.
            })
          : Promise.resolve([bootstrapPayload.rangeTemplates[1]]),
    );

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('办公网横向移动靶场');
    selectTemplateView('platform');

    expect(await screen.findByRole('tab', { name: '平台拓扑', selected: true })).toBeTruthy();
    expect(await screen.findByRole('status', { name: '正在加载拓扑列表' })).toBeTruthy();
    expect(screen.queryByText('当前筛选条件下没有拓扑')).toBeNull();
    expect(screen.queryByText('无法加载拓扑列表')).toBeNull();
  });

  it('replaces a failed view with a table-body skeleton immediately when retrying', async () => {
    fetchRangeTemplatesMock
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockImplementationOnce(
        () =>
          new Promise(() => {
            // Keep the retry request pending so the transient table state is observable.
          }),
      );

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    const retryButton = await screen.findByRole('button', { name: '重试加载' });
    fireEvent.click(retryButton);

    expect(await screen.findByRole('status', { name: '正在加载拓扑列表' })).toBeTruthy();
    expect(screen.getByTestId('table-loading-row')).toBeTruthy();
    expect(screen.queryByText('无法加载拓扑列表')).toBeNull();
    expect(screen.queryByText('当前筛选条件下没有拓扑')).toBeNull();
  });

  it('keeps table headers and full column span when an active view fails', async () => {
    fetchRangeTemplatesMock.mockRejectedValue(new Error('network unavailable'));

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('无法加载拓扑列表')).toBeTruthy();

    const table = screen.getByRole('table', { name: '拓扑列表' });
    expect(within(table).getByRole('columnheader', { name: '拓扑名称' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: '创建人' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: '拓扑描述' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: '拓扑概览' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: '状态' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: '操作' })).toBeTruthy();
    expect(screen.getByText('无法加载拓扑列表').closest('td')?.getAttribute('colspan')).toBe('6');
  });

  it('keeps low-frequency template actions inside the action menu', async () => {
    fetchRangeTemplatesMock.mockResolvedValue(bootstrapPayload.rangeTemplates);

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('企业攻防靶场');
    fireEvent.keyDown(screen.getAllByRole('button', { name: '更多操作' })[0]!, {
      key: 'Enter',
    });

    expect(screen.getByRole('menuitem', { name: '编辑信息' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: '删除拓扑' })).toBeTruthy();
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

  it('keeps the selected topology view after refresh without navigating away', async () => {
    fetchRangeTemplatesMock.mockImplementation(async (_apiBaseUrl: string, _token: string, view: 'platform' | 'mine') =>
      view === 'platform' ? [bootstrapPayload.rangeTemplates[0]] : bootstrapPayload.rangeTemplates,
    );

    const firstRender = render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('办公网横向移动靶场');
    selectTemplateView('platform');

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: '平台拓扑' }).getAttribute('aria-selected')).toBe('true');
      expect(window.location.search).toBe('?view=platform');
    });
    expect(pushMock).not.toHaveBeenCalled();
    expect(replaceMock).not.toHaveBeenCalled();

    firstRender.unmount();
    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    expect(screen.getByRole('tab', { name: '平台拓扑' }).getAttribute('aria-selected')).toBe('true');
    expect(await screen.findByText('企业攻防靶场')).toBeTruthy();
    expect(screen.queryByRole('row', { name: /办公网横向移动靶场/ })).toBeNull();
    expect(pushMock).not.toHaveBeenCalled();
    expect(replaceMock).not.toHaveBeenCalled();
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

  it('keeps the selected row in a pending state while entering an editable topology', async () => {
    fetchRangeTemplatesMock.mockResolvedValue(bootstrapPayload.rangeTemplates);

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('办公网横向移动靶场');
    const row = screen.getByRole('row', { name: /办公网横向移动靶场/ });
    const enterButton = within(row).getByRole('button', { name: '进入编排' });

    fireEvent.click(enterButton);

    expect(pushMock).toHaveBeenCalledWith('/admin/scenarios/template-2?listReturnTo=%2Fadmin%2Fscenarios%3Fview%3Dmine%26page%3D1');
    expect(enterButton).toHaveProperty('disabled', true);
    expect(within(row).getByRole('button', { name: '进入中…' })).toBeTruthy();
  });

  it('clears the pending editor action after returning to the retained list page', async () => {
    fetchRangeTemplatesMock.mockResolvedValue(bootstrapPayload.rangeTemplates);
    const renderPage = (pathname: string) => (
      <AdminPageCache
        createPage={(route) =>
          route === '/admin/scenarios' ? <TemplatesScreen apiBaseUrl="http://localhost:3001" /> : <div>拓扑编辑</div>
        }
        pathname={pathname}
      >
        <div>拓扑编辑</div>
      </AdminPageCache>
    );
    const { rerender } = render(renderPage('/admin/scenarios'));

    await screen.findByText('办公网横向移动靶场');
    const row = screen.getByRole('row', { name: /办公网横向移动靶场/ });

    fireEvent.click(within(row).getByRole('button', { name: '进入编排' }));
    expect(within(row).getByRole('button', { name: '进入中…' })).toBeTruthy();

    rerender(renderPage('/admin/scenarios/template-2'));
    rerender(renderPage('/admin/scenarios'));

    await waitFor(() => {
      expect(within(screen.getByRole('row', { name: /办公网横向移动靶场/ })).getByRole('button', { name: '进入编排' })).toBeTruthy();
    });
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

  it('consumes the create link on a retained list and opens the existing naming flow', async () => {
    fetchRangeTemplatesMock.mockResolvedValue([]);
    window.history.replaceState(null, '', '/admin/scenarios?view=platform');
    const view = render(<TemplatesScreen />);
    expect(await screen.findByRole('tab', { name: '平台拓扑', selected: true })).toBeTruthy();

    const link = '/admin/scenarios?view=mine&action=create&search=100#templates';
    window.history.replaceState(null, '', link);
    view.rerender(<TemplatesScreen />);
    const dialog = await screen.findByRole('dialog', { name: '新建拓扑' });
    expect(`${window.location.search}${window.location.hash}`).toBe('?view=mine&search=100#templates');
    expect(screen.getByRole('tab', { name: '我的拓扑', selected: true, hidden: true })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    view.unmount();

    const refreshed = render(<TemplatesScreen />);
    expect(screen.queryByRole('dialog', { name: '新建拓扑' })).toBeNull();
    expect(window.sessionStorage.getItem('template-editor:new-template')).toBeNull();

    window.history.replaceState(null, '', link);
    refreshed.rerender(<TemplatesScreen />);
    const newDialog = await screen.findByRole('dialog', { name: '新建拓扑' });
    fireEvent.change(within(newDialog).getByLabelText('拓扑名称'), { target: { value: '首页新建拓扑' } });
    fireEvent.click(within(newDialog).getByRole('button', { name: '创建并进入编排' }));
    expect(pushMock).toHaveBeenCalledOnce();
    expect(pushMock).toHaveBeenCalledWith('/admin/scenarios/new');
    expect(JSON.parse(window.sessionStorage.getItem('template-editor:new-template') ?? '{}')).toMatchObject({
      name: '首页新建拓扑', draftId: expect.any(String),
    });
    expect(createRangeTemplateMock).not.toHaveBeenCalled();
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

  it('keeps edit and share actions inside the row action menu', async () => {
    fetchRangeTemplatesMock.mockImplementation(async (_apiBaseUrl: string, _token: string, view: 'platform' | 'mine') =>
      view === 'platform' ? [bootstrapPayload.rangeTemplates[0]] : bootstrapPayload.rangeTemplates,
    );
    updateRangeTemplateMock.mockResolvedValue({
      ...bootstrapPayload.rangeTemplates[0],
      revision: 4,
    });
    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('企业攻防靶场');

    const row = screen.getByRole('row', { name: /企业攻防靶场/ });
    openTemplateActionMenu(row);
    expect(screen.queryByRole('menuitem', { name: '发布版本' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '取消发布' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: '回退为私有' })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: '编辑信息' }));
    const editDialog = screen.getByRole('dialog', { name: '编辑拓扑' });
    expect(within(editDialog).queryByLabelText('编排标识')).toBeNull();
    expect(within(editDialog).queryByLabelText('编排版本')).toBeNull();
    expect(within(editDialog).queryByText('enterprise-range 的基础信息会在这里轻量维护。')).toBeNull();
    fireEvent.change(within(editDialog).getByLabelText('拓扑描述'), {
      target: { value: '更新后的靶场描述' },
    });
    fireEvent.click(within(editDialog).getByRole('button', { name: '保存信息' }));

    await waitFor(() => {
      expect(updateRangeTemplateMock).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        'template-1',
        expect.objectContaining({
          name: '企业攻防靶场',
          description: '更新后的靶场描述',
          expectedRevision: 3,
        }),
      );
    });
    expect(screen.getByText('拓扑信息已保存。')).toBeTruthy();

    const privateRow = screen.getByRole('row', { name: /办公网横向移动靶场/ });
    openTemplateActionMenu(privateRow);
    expect(screen.getByRole('menuitem', { name: '发布到平台' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: '发布版本' })).toBeNull();
  });

  it('keeps the edit dialog open while a save request is pending', async () => {
    fetchRangeTemplatesMock.mockResolvedValue(bootstrapPayload.rangeTemplates);
    let resolveUpdate: ((template: (typeof bootstrapPayload.rangeTemplates)[number]) => void) | undefined;
    updateRangeTemplateMock.mockImplementation(
      () =>
        new Promise<(typeof bootstrapPayload.rangeTemplates)[number]>((resolve) => {
          resolveUpdate = resolve;
        }),
    );

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('企业攻防靶场');
    openTemplateActionMenu(screen.getByRole('row', { name: /企业攻防靶场/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: '编辑信息' }));

    const dialog = screen.getByRole('dialog', { name: '编辑拓扑' });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存信息' }));

    await waitFor(() => {
      expect((within(dialog).getByRole('button', { name: '取消编辑' }) as HTMLButtonElement).disabled).toBe(true);
      expect((within(dialog).getByRole('button', { name: '关闭弹窗' }) as HTMLButtonElement).disabled).toBe(true);
    });

    fireEvent.keyDown(dialog, { key: 'Escape' });
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    fireEvent.pointerDown(document.body);
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭弹窗' }));

    expect(screen.getByRole('dialog', { name: '编辑拓扑' })).toBeTruthy();

    resolveUpdate?.(bootstrapPayload.rangeTemplates[0]!);

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '编辑拓扑' })).toBeNull();
    });
  });

  it('dismisses the success banner when the user clicks another button', async () => {
    fetchRangeTemplatesMock.mockImplementation(async (_apiBaseUrl: string, _token: string, view: 'platform' | 'mine') =>
      view === 'platform' ? [bootstrapPayload.rangeTemplates[0]] : bootstrapPayload.rangeTemplates,
    );
    updateRangeTemplateMock.mockResolvedValue({
      ...bootstrapPayload.rangeTemplates[0],
      description: '更新后的靶场描述',
    });

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('企业攻防靶场');

    const row = screen.getByRole('row', { name: /企业攻防靶场/ });

    openTemplateActionMenu(row);
    fireEvent.click(screen.getByRole('menuitem', { name: '编辑信息' }));

    const editDialog = screen.getByRole('dialog', { name: '编辑拓扑' });
    fireEvent.change(within(editDialog).getByLabelText('拓扑描述'), {
      target: { value: '更新后的靶场描述' },
    });
    fireEvent.click(within(editDialog).getByRole('button', { name: '保存信息' }));

    await waitFor(() => {
      expect(screen.getByText('拓扑信息已保存。')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: '新建拓扑' }));

    expect(screen.queryByText('拓扑信息已保存。')).toBeNull();
  });

  it('keeps status actions out of 编辑信息 dialogs', async () => {
    fetchRangeTemplatesMock.mockImplementation(async (_apiBaseUrl: string, _token: string, view: 'platform' | 'mine') =>
      view === 'platform' ? [bootstrapPayload.rangeTemplates[0]] : bootstrapPayload.rangeTemplates,
    );

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('办公网横向移动靶场');

    const draftRow = screen.getByRole('row', { name: /办公网横向移动靶场/ });

    openTemplateActionMenu(draftRow);
    fireEvent.click(screen.getByRole('menuitem', { name: '编辑信息' }));

    const draftDialog = screen.getByRole('dialog', { name: '编辑拓扑' });
    expect(within(draftDialog).queryByLabelText('状态')).toBeNull();
    fireEvent.click(within(draftDialog).getByRole('button', { name: '取消编辑' }));

    const publishedRow = screen.getByRole('row', { name: /企业攻防靶场/ });

    openTemplateActionMenu(publishedRow);
    fireEvent.click(screen.getByRole('menuitem', { name: '编辑信息' }));

    const publishedDialog = screen.getByRole('dialog', { name: '编辑拓扑' });
    expect(within(publishedDialog).queryByLabelText('状态')).toBeNull();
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

  it('shows explicit dependency guidance in the delete template dialog', async () => {
    fetchRangeTemplatesMock.mockImplementation(async (_apiBaseUrl: string, _token: string, view: 'platform' | 'mine') =>
      view === 'platform' ? [bootstrapPayload.rangeTemplates[0]] : bootstrapPayload.rangeTemplates,
    );

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('企业攻防靶场');

    const row = screen.getByRole('row', { name: /企业攻防靶场/ });

    openTemplateActionMenu(row);
    fireEvent.click(screen.getByRole('menuitem', { name: '删除拓扑' }));

    const dialog = screen.getByRole('dialog', { name: '删除拓扑' });
    expect(
      within(dialog).getByText(/如果存在未销毁实例，必须先销毁这些实例后才能删除拓扑；已销毁实例历史会保留。/),
    ).toBeTruthy();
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
      target: { value: '2026-07-09T20:30' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认创建' }));

    await waitFor(() => {
      expect(launchRangeInstanceMock).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        {
          templateId: 'template-2',
          name: '办公网横向移动靶场-测试实例',
          expiresAt: '2026-07-09T20:30:00.000Z',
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

  it('opens the original launch dialog for the exact topology linked from the administrator workbench', async () => {
    window.history.replaceState(null, '', '/admin/scenarios?view=mine&templateId=template-2&action=launch&returnTo=%2Fadmin%2Fworkbench%3FinstancePage%3D2');
    fetchRangeTemplatesMock.mockResolvedValue([bootstrapPayload.rangeTemplates[1]]);
    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);
    const dialog = await screen.findByRole('dialog', { name: '创建实例' });
    expect(within(dialog).getByLabelText('实例名')).toHaveProperty('value', '办公网横向移动靶场 实例');
    expect(fetchRangeTemplatesMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', 'mine', { templateId: 'template-2' });
    expect(new URLSearchParams(window.location.search).has('action')).toBe(false);
    expect(launchRangeInstanceMock).not.toHaveBeenCalled();
  });

  it.each([
    ['a different topology', 'template-2'],
    ['the same topology in another version mode', 'template-1'],
  ])('keeps an unconfirmed launch with its original intent when a workbench link opens %s', async (_case, requestedId) => {
    const scope = JSON.stringify(['http://localhost:3001', 'admin-user', null]);
    const expiresAtInput = '2026-11-25T12:00';
    const original = {
      fingerprint: JSON.stringify([scope, 'template-1', '原创建请求', expiresAtInput, '2', 'platform']),
      key: 'original-launch', templateName: '企业攻防靶场', quantity: 2, expiresAtInput,
      payload: { templateId: 'template-1', name: '原创建请求', expiresAt: '2026-11-25T12:00:00.000Z', usePublishedVersion: true as const },
      accepted: [{ id: 'already-accepted' }],
    };
    saveRangeLaunchBatch(scope, original);
    const start = `/admin/scenarios?view=mine&templateId=${requestedId}&action=launch&returnTo=%2Fadmin%2Fworkbench%3FinstancePage%3D2`;
    window.history.replaceState(null, '', start);
    fetchRangeTemplatesMock.mockImplementation(async (_base, _token, _view, { templateId }) =>
      bootstrapPayload.rangeTemplates.filter(template => template.id === templateId));
    launchRangeInstanceMock.mockResolvedValue({ id: 'second-member' });
    const view = render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);
    const warning = await screen.findByRole('dialog', { name: '原创建请求待核验' });
    expect(within(warning).getByText(/企业攻防靶场.*平台发布版/)).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: '创建实例' })).toBeNull();
    const returnHref = within(warning).getByRole('link', { name: '返回原拓扑核验' }).getAttribute('href')!;
    const returnUrl = new URL(returnHref, 'https://platform.test');
    expect(Object.fromEntries(returnUrl.searchParams)).toEqual({
      view: 'platform', templateId: 'template-1', action: 'launch', returnTo: '/admin/workbench?instancePage=2',
    });
    fireEvent.click(within(warning).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog', { name: '原创建请求待核验' })).toBeNull();
    expect(launchRangeInstanceMock).not.toHaveBeenCalled();
    expect(readRangeLaunchBatch(scope)).toEqual(original);

    window.history.replaceState(null, '', returnHref);
    view.rerender(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);
    const recovery = await screen.findByRole('dialog', { name: '创建实例' });
    expect(within(recovery).getByLabelText('实例名')).toHaveProperty('value', original.payload.name);
    fireEvent.click(within(recovery).getByRole('button', { name: '查询原请求' }));
    await waitFor(() => expect(launchRangeInstanceMock).toHaveBeenCalledOnce());
    expect(launchRangeInstanceMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token',
      { ...original.payload, name: '原创建请求-2' }, 'original-launch-2');
    await waitFor(() => expect(readRangeLaunchBatch(scope)).toBeNull());
  });

  it('queries the original Tencent launch after its expiry crosses the new-request minimum', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(new Date('2026-10-11T08:00:00Z').getTime());
    try {
      workspaceState.value = { workspace: { id: 'tencent', provider: 'tencent_cloud', isReadOnly: false, capabilities: { provisioning: true, rangeProvisioning: true } } };
      fetchRangeTemplatesMock.mockResolvedValue(bootstrapPayload.rangeTemplates);
      launchRangeInstanceMock.mockRejectedValueOnce(new TypeError('Response lost')).mockResolvedValue({ id: 'original-range' });
      render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);
      await screen.findByText('办公网横向移动靶场');
      openTemplateActionMenu(screen.getByRole('row', { name: /办公网横向移动靶场/ }));
      fireEvent.click(screen.getByRole('menuitem', { name: '创建实例' }));
      const dialog = screen.getByRole('dialog', { name: '创建实例' });
      fireEvent.change(within(dialog).getByLabelText('实例名'), { target: { value: 'original-intent' } });
      fireEvent.change(within(dialog).getByLabelText('到期时间'), { target: { value: '2026-10-11T08:11' } });
      fireEvent.click(within(dialog).getByRole('button', { name: '确认创建' }));
      await screen.findByText(/创建结果尚未确认/);
      const original = launchRangeInstanceMock.mock.calls[0];
      now.mockReturnValue(new Date('2026-10-11T08:02:00Z').getTime());
      fireEvent.change(within(dialog).getByLabelText('实例名'), { target: { value: 'different-intent' } });
      fireEvent.click(within(dialog).getByRole('button', { name: '确认创建' }));
      await screen.findByText('腾讯云实例到期时间至少需要在 10 分钟后。');
      expect(launchRangeInstanceMock).toHaveBeenCalledTimes(1);
      fireEvent.change(within(dialog).getByLabelText('实例名'), { target: { value: 'original-intent' } });
      fireEvent.click(within(dialog).getByRole('button', { name: '查询原请求' }));
      await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/admin/ranges/original-range'));
      expect(launchRangeInstanceMock.mock.calls[1]).toEqual(original);
    } finally { now.mockRestore(); }
  });

  it.each(['success', 'unauthorized'])('ignores a late launch %s after the workspace page unmounts', async outcome => {
    fetchRangeTemplatesMock.mockResolvedValue(bootstrapPayload.rangeTemplates);
    let resolve!: (value: unknown) => void; let reject!: (error: unknown) => void;
    launchRangeInstanceMock.mockReturnValue(new Promise((done, fail) => { resolve = done; reject = fail; }));
    const mounted = render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);
    await screen.findByText('办公网横向移动靶场');
    openTemplateActionMenu(screen.getByRole('row', { name: /办公网横向移动靶场/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: '创建实例' }));
    const dialog = screen.getByRole('dialog', { name: '创建实例' });
    fireEvent.change(within(dialog).getByLabelText('到期时间'), { target: { value: '2100-01-01T12:00' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认创建' }));
    await waitFor(() => expect(launchRangeInstanceMock).toHaveBeenCalledTimes(1));
    mounted.unmount();
    await act(async () => { if (outcome === 'success') resolve({ id: 'old-space-range' }); else reject(new AdminApiError(401)); });
    expect(pushMock).not.toHaveBeenCalled();
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('keeps the launch dialog open while an instance request is pending', async () => {
    fetchRangeTemplatesMock.mockResolvedValue(bootstrapPayload.rangeTemplates);
    let resolveLaunch: ((instance: { id: string; name: string; status: string; templateId: string }) => void) | undefined;
    launchRangeInstanceMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLaunch = resolve;
        }),
    );

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('办公网横向移动靶场');
    openTemplateActionMenu(screen.getByRole('row', { name: /办公网横向移动靶场/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: '创建实例' }));

    const dialog = screen.getByRole('dialog', { name: '创建实例' });
    fireEvent.change(within(dialog).getByLabelText('实例名'), {
      target: { value: '办公网横向移动靶场-待提交实例' },
    });
    fireEvent.change(within(dialog).getByLabelText('到期时间'), {
      target: { value: '2026-07-09T20:30' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认创建' }));

    await waitFor(() => {
      expect((within(dialog).getByRole('button', { name: '取消' }) as HTMLButtonElement).disabled).toBe(true);
      expect((within(dialog).getByRole('button', { name: '关闭弹窗' }) as HTMLButtonElement).disabled).toBe(true);
    });

    fireEvent.keyDown(dialog, { key: 'Escape' });
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    fireEvent.pointerDown(document.body);
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭弹窗' }));

    expect(screen.getByRole('dialog', { name: '创建实例' })).toBeTruthy();

    resolveLaunch?.({
      id: 'range-101',
      name: '办公网横向移动靶场 实例',
      templateId: 'template-2',
      status: 'pending_create',
    });

    await waitFor(() => {
      expect(pushMock).toHaveBeenCalledWith('/admin/ranges/range-101');
      expect(screen.queryByRole('dialog', { name: '创建实例' })).toBeNull();
    });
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
      screen.getByText(/如果存在未销毁实例，必须先销毁这些实例后才能删除拓扑；已销毁实例历史会保留。/),
    ).toBeTruthy();
  });

  it('keeps deletion confirmation pending until the request settles', async () => {
    fetchRangeTemplatesMock.mockImplementation(async (_apiBaseUrl: string, _token: string, view: 'platform' | 'mine') =>
      view === 'platform' ? [bootstrapPayload.rangeTemplates[0]] : bootstrapPayload.rangeTemplates,
    );
    let resolveDelete: (() => void) | undefined;
    deleteRangeTemplateMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveDelete = resolve;
        }),
    );

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('办公网横向移动靶场');
    openTemplateActionMenu(screen.getByRole('row', { name: /办公网横向移动靶场/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: '删除拓扑' }));
    fireEvent.click(screen.getByRole('button', { name: '删除拓扑' }));

    await waitFor(() => {
      expect((screen.getByRole('button', { name: '删除拓扑' }) as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByRole('button', { name: '取消' }) as HTMLButtonElement).disabled).toBe(true);
    });

    resolveDelete?.();

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '删除拓扑' })).toBeNull();
    });
  });

  it('shows a dedicated conflict message when template deletion is blocked by linked instances', async () => {
    fetchRangeTemplatesMock.mockImplementation(async (_apiBaseUrl: string, _token: string, view: 'platform' | 'mine') =>
      view === 'platform' ? [bootstrapPayload.rangeTemplates[0]] : bootstrapPayload.rangeTemplates,
    );
    deleteRangeTemplateMock.mockRejectedValue(
      new AdminApiError(409, 'Range template cannot be deleted while non-destroyed instances still reference it'),
    );

    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('办公网横向移动靶场');

    const draftRow = screen.getByRole('row', { name: /办公网横向移动靶场/ });

    openTemplateActionMenu(draftRow);
    fireEvent.click(screen.getByRole('menuitem', { name: '删除拓扑' }));
    fireEvent.click(screen.getByRole('button', { name: '删除拓扑' }));

    await waitFor(() => {
      expect(screen.getByText('当前拓扑仍有关联的未销毁实例，请先销毁这些实例后再删除拓扑。已销毁实例历史会继续保留。')).toBeTruthy();
    });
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

describe('final authoring coverage: integrated template pagination', () => {
  beforeEach(() => window.localStorage.removeItem(ADMIN_PAGE_SIZE_STORAGE_KEY));
  afterEach(() => window.localStorage.removeItem(ADMIN_PAGE_SIZE_STORAGE_KEY));

  const templates = Array.from({ length: 125 }, (_, index) => ({
    ...bootstrapPayload.rangeTemplates[0],
    id: `paged-template-${index + 1}`,
    slug: `paged-template-${index + 1}`,
    name: `Audit ${index < 80 ? 'Alpha' : 'Beta'} ${String(index + 1).padStart(3, '0')}`,
  }));
  const expectSummary = (text: string) => expect(screen.getByText(text)).toBeTruthy();

  async function renderPagedTemplates() {
    fetchRangeTemplatesMock.mockResolvedValue(templates);
    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);
    await screen.findByText('Audit Alpha 001');
    return screen.getByRole('table', { name: '拓扑列表' });
  }

  it('pages 125 rows through next, previous, jump and last-page boundaries', async () => {
    const table = await renderPagedTemplates();
    const pagination = within(screen.getByLabelText('拓扑列表分页'));
    expect(within(table).getAllByRole('row').slice(1)).toHaveLength(20);
    expectSummary('1–20 条，共 125 条');
    expect(pagination.getByRole('link', { name: '上一页' }).getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(pagination.getByRole('link', { name: '下一页' }));
    expectSummary('21–40 条，共 125 条');
    expect(within(table).queryByText('Audit Alpha 001')).toBeNull();
    expect(within(table).getByText('Audit Alpha 021')).toBeTruthy();
    fireEvent.change(pagination.getByRole('spinbutton', { name: '跳转到页码' }), { target: { value: '6' } });
    fireEvent.click(pagination.getByRole('button', { name: '跳转' }));
    expectSummary('101–120 条，共 125 条');
    expect(pagination.getByRole('link', { name: '第 6 页' }).getAttribute('aria-current')).toBe('page');
    fireEvent.click(pagination.getByRole('link', { name: '下一页' }));
    expectSummary('121–125 条，共 125 条');
    expect(within(table).getAllByRole('row').slice(1)).toHaveLength(5);
    expect(pagination.getByRole('link', { name: '下一页' }).getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(pagination.getByRole('link', { name: '上一页' }));
    expectSummary('101–120 条，共 125 条');
    expect(fetchRangeTemplatesMock).toHaveBeenCalledTimes(1);
  }, 15_000);

  it('resets pagination when changing from 20 to 100 and 50 rows', async () => {
    const table = await renderPagedTemplates();
    const pagination = within(screen.getByLabelText('拓扑列表分页'));
    fireEvent.click(pagination.getByRole('link', { name: '下一页' }));
    fireEvent.keyDown(pagination.getByRole('combobox', { name: '每页条数' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: '100 条' }));
    await waitFor(() => expectSummary('1–100 条，共 125 条'));
    expect(within(table).getAllByRole('row').slice(1)).toHaveLength(100);
    expect(pagination.getByRole('link', { name: '第 1 页' }).getAttribute('aria-current')).toBe('page');
    fireEvent.click(pagination.getByRole('link', { name: '下一页' }));
    expectSummary('101–125 条，共 125 条');
    expect(within(table).getByText('Audit Beta 101')).toBeTruthy();
    fireEvent.keyDown(pagination.getByRole('combobox', { name: '每页条数' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: '50 条' }));
    await waitFor(() => expectSummary('1–50 条，共 125 条'));
    expect(within(table).getAllByRole('row').slice(1)).toHaveLength(50);
    expect(window.localStorage.getItem(ADMIN_PAGE_SIZE_STORAGE_KEY)).toBe('50');
    fireEvent.click(pagination.getByRole('link', { name: '下一页' }));
    expectSummary('51–100 条，共 125 条');
    expect(within(table).getByText('Audit Alpha 051')).toBeTruthy();
    expect(within(table).getByText('Audit Beta 100')).toBeTruthy();
  }, 15_000);

  it('resets a still-valid page after search and recovers from empty results', async () => {
    const table = await renderPagedTemplates();
    fireEvent.change(screen.getByRole('spinbutton', { name: '跳转到页码' }), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: '跳转' }));
    expectSummary('41–60 条，共 125 条');
    fireEvent.change(screen.getByRole('searchbox', { name: '筛选拓扑名称' }), { target: { value: 'Alpha' } });
    await waitFor(() => expectSummary('1–20 条，共 80 条'));
    expect(screen.getByRole('link', { name: '第 1 页' }).getAttribute('aria-current')).toBe('page');
    expect(within(table).getByText('Audit Alpha 001')).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox', { name: '筛选拓扑名称' }), { target: { value: 'no matching template' } });
    expect(screen.getByText('当前筛选条件下没有拓扑')).toBeTruthy();
    expect(screen.queryByRole('link', { name: '下一页' })).toBeNull();
    fireEvent.change(screen.getByRole('searchbox', { name: '筛选拓扑名称' }), { target: { value: '' } });
    await waitFor(() => expectSummary('1–20 条，共 125 条'));
    expect(fetchRangeTemplatesMock).toHaveBeenCalledTimes(1);
  });

  it('preserves a fast jump typed when page 2 rows first become visible', async () => {
    const table = await renderPagedTemplates();
    const pagination = within(screen.getByLabelText('拓扑列表分页'));
    const jumpInput = pagination.getByRole('spinbutton', { name: '跳转到页码' }) as HTMLInputElement;
    const valuesAtFirstCommit: string[] = [];
    const observer = new MutationObserver(() => {
      if (within(table).queryByText('Audit Alpha 021')) {
        valuesAtFirstCommit.push(jumpInput.value);
        observer.disconnect();
        fireEvent.change(jumpInput, { target: { value: '6' } });
      }
    });
    observer.observe(table, { childList: true, subtree: true });
    try {
      fireEvent.click(pagination.getByRole('link', { name: '下一页' }));
      await within(table).findByText('Audit Alpha 021');
      expect(jumpInput.value).toBe('6');
      expect(valuesAtFirstCommit).toEqual(['2']);
      fireEvent.click(pagination.getByRole('button', { name: '跳转' }));
      await within(table).findByText('Audit Beta 101');
      expectSummary('101–120 条，共 125 条');
    } finally {
      observer.disconnect();
    }
  });
});
