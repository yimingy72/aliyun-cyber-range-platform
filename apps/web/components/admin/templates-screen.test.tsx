import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApiError } from '../../lib/admin-api';
import type { AdminProfile } from '../../lib/admin-types';

Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => undefined });

const {
  cloneRangeTemplateMock, fetchRangeTemplatesMock, launchRangeInstanceMock,
  shareRangeTemplateMock, unshareRangeTemplateMock, deleteRangeTemplateMock,
  pushMock, replaceMock, sessionState, workspaceState,
} = vi.hoisted(() => ({
  cloneRangeTemplateMock: vi.fn(), fetchRangeTemplatesMock: vi.fn(), launchRangeInstanceMock: vi.fn(),
  shareRangeTemplateMock: vi.fn(), unshareRangeTemplateMock: vi.fn(), deleteRangeTemplateMock: vi.fn(),
  pushMock: vi.fn(), replaceMock: vi.fn(),
  sessionState: { profile: { id: 'admin-user', username: 'admin', role: 'admin' } as AdminProfile },
  workspaceState: { value: null as null | { workspace: { id: string; provider: string; isReadOnly: boolean; capabilities: { provisioning: boolean; rangeProvisioning: boolean } } } },
}));

vi.mock('../../lib/admin-api', async () => ({
  ...(await vi.importActual<typeof import('../../lib/admin-api')>('../../lib/admin-api')),
  cloneRangeTemplate: cloneRangeTemplateMock, fetchRangeTemplates: fetchRangeTemplatesMock,
  launchRangeInstance: launchRangeInstanceMock, shareRangeTemplate: shareRangeTemplateMock,
  unshareRangeTemplate: unshareRangeTemplateMock, deleteRangeTemplate: deleteRangeTemplateMock,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: pushMock, replace: replaceMock }), useSearchParams: () => new URLSearchParams(window.location.search) }));
vi.mock('./cloud-workspace-provider', () => ({ useCloudWorkspace: () => workspaceState.value }));
vi.mock('./use-admin-session', () => ({
  useAdminSession: () => ({ isReady: true, token: 'dev-admin-token', profile: sessionState.profile, isAdmin: sessionState.profile.role === 'admin', logout: vi.fn() }),
}));

import { TemplatesScreen } from './templates-screen';

const publishedTpl = { id: 'template-1', name: '企业攻防靶场', ownerUserId: 'admin-user', visibility: 'platform', status: 'published', revision: 3, slug: 'enterprise-range', topologyGraph: { schemaVersion: '1.0.0', nodes: [], edges: [] } };
const privateTpl = { id: 'template-2', name: '办公网横向移动靶场', ownerUserId: 'admin-user', visibility: 'private', status: 'private', revision: 5, slug: 'office-lateral-range', topologyGraph: { schemaVersion: '1.0.0', nodes: [], edges: [] } };

function openMenu(row: HTMLElement) { fireEvent.keyDown(within(row).getByRole('button', { name: '更多操作' }), { key: 'Enter' }); }

beforeEach(() => {
  window.sessionStorage.clear(); workspaceState.value = null;
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/admin/scenarios?view=mine');
  sessionState.profile = { id: 'admin-user', username: 'admin', role: 'admin' };
});
afterEach(cleanup);

describe('TemplatesScreen core invariants', () => {
  it('publishes and unshares topologies with expectedRevision', async () => {
    fetchRangeTemplatesMock.mockResolvedValue([publishedTpl, privateTpl]);
    shareRangeTemplateMock.mockResolvedValue({ ...privateTpl, visibility: 'platform', status: 'published', revision: 6 });
    unshareRangeTemplateMock.mockResolvedValue({ ...publishedTpl, visibility: 'private', status: 'private', revision: 4 });
    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    openMenu(await screen.findByRole('row', { name: /办公网横向移动靶场/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: '发布到平台' }));
    await waitFor(() => expect(shareRangeTemplateMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', 'template-2', { expectedRevision: 5 }));

    openMenu(screen.getByRole('row', { name: /企业攻防靶场/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: '回退为私有' }));
    await waitFor(() => expect(unshareRangeTemplateMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', 'template-1', { expectedRevision: 3 }));
  });

  it('requires confirmation before deleting and surfaces 409 active-instance conflicts', async () => {
    fetchRangeTemplatesMock.mockResolvedValue([publishedTpl]);
    deleteRangeTemplateMock.mockRejectedValue(new AdminApiError(409, 'template has active instances'));
    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    openMenu(await screen.findByRole('row', { name: /企业攻防靶场/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: '删除拓扑' }));
    expect(deleteRangeTemplateMock).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('dialog', { name: '删除拓扑' })).getByRole('button', { name: '删除拓扑' }));
    await screen.findByText(/当前拓扑仍有关联的未销毁实例/);
  });

  it('reuses identical idempotency key and locks inputs across unknown launch failure', async () => {
    fetchRangeTemplatesMock.mockResolvedValue([privateTpl]);
    launchRangeInstanceMock.mockRejectedValue(new TypeError('Network lost'));
    render(<TemplatesScreen apiBaseUrl="http://localhost:3001" />);

    openMenu(await screen.findByRole('row', { name: /办公网横向移动靶场/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: '创建实例' }));
    const dialog = screen.getByRole('dialog', { name: '创建实例' });
    fireEvent.change(within(dialog).getByLabelText('到期时间'), { target: { value: '2100-01-01T12:00' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认创建' }));
    await screen.findByText(/创建结果尚未确认/);

    const firstCall = launchRangeInstanceMock.mock.calls[0]!;
    expect(firstCall[3]).toMatch(/^[0-9a-f-]{36}$/);
    expect((within(dialog).getByLabelText('实例名') as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: '查询原请求' }));
    await waitFor(() => expect(launchRangeInstanceMock).toHaveBeenCalledTimes(2));
    expect(launchRangeInstanceMock.mock.calls[1]).toEqual(firstCall);
  });

  it('enforces canManage & publish/delete separation for non-admin owners', async () => {
    sessionState.profile = {
      id: 'user-bob', username: 'bob', role: 'user', rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'space-a',
      permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['module.range.access', 'range.template.read', 'range.template.private.read', 'range.template.publish'] }],
    };
    const tpl = { ...privateTpl, ownerUserId: 'user-bob', canManage: false };
    fetchRangeTemplatesMock.mockResolvedValue([tpl]);
    render(<TemplatesScreen />);
    openMenu(await screen.findByRole('row', { name: /办公网横向移动靶场/ }));
    expect(screen.getByRole('menuitem', { name: '发布到平台' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: '编辑信息' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '删除拓扑' })).toBeNull();
  });
});
