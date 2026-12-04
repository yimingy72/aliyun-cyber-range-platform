import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ModuleProfile } from '@/lib/admin-modules';
import type { RangeInstance } from '@/lib/admin-types';
import { AdminScreenCacheProvider } from '@/lib/admin-screen-cache';

const mock = vi.hoisted(() => ({ single: vi.fn(), ranges: vi.fn(), jobs: vi.fn(), images: vi.fn(), specs: vi.fn(), templates: vi.fn(), access: vi.fn(), detail: vi.fn(), action: vi.fn(), batchDestroy: vi.fn(), download: vi.fn(), push: vi.fn(), replace: vi.fn(),
  profile: {} as ModuleProfile & { id: string; username: string }, query: '', workspace: 'workspace-a' }));
vi.mock('next/navigation', () => ({ useRouter: () => mock, useSearchParams: () => new URLSearchParams(mock.query) }));
vi.mock('./use-admin-session', () => ({ useAdminSession: () => ({ token: 'fixed-token', profile: mock.profile, isAdmin: mock.profile.role === 'admin', isReady: true, logout: vi.fn() }) }));
vi.mock('./cloud-workspace-provider', () => ({ useCloudWorkspace: () => ({ workspace: { id: mock.workspace, provider: 'alibaba_cloud', isReadOnly: false, capabilities: { provisioning: true, rangeProvisioning: true } } }), cloudProviderLabel: () => '阿里云' }));
vi.mock('./admin-page-cache', () => ({
  useAdminRouteIsActive: () => true,
  ReadAdminRouteQuery: ({ children }: { children: (query: URLSearchParams) => import('react').ReactNode }) => children(new URLSearchParams(mock.query)),
}));
vi.mock('@/lib/range-instance-export', () => ({ downloadRangeInstancesCsv: mock.download, rangeInstancesCsv: () => 'csv' }));
vi.mock('@/lib/admin-api', async () => ({ ...await vi.importActual('@/lib/admin-api'), fetchSingleInstances: mock.single, fetchRangeInstances: mock.ranges, fetchProvisionJobs: mock.jobs, fetchPlatformImages: mock.images, fetchInstanceTypeAvailability: mock.specs, fetchRangeTemplates: mock.templates, fetchRangeInstanceDetail: mock.detail, fetchRangeInstanceAccess: mock.access, triggerSingleInstanceAction: mock.action, triggerRangeAction: mock.action, destroySingleInstanceBatch: mock.batchDestroy }));
import { SingleInstancesScreen } from './single-instances-screen';
import { RangeInstancesScreen } from './range-instances-screen';

function grant(...permissions: string[]) {
  mock.profile = { id: 'reader', username: 'reader', role: 'user', rbacMode: 'enforce', cloudWorkspaceId: 'workspace-a', modules: ['range'], permissionGrants: [{ scopeType: 'workspace', scopeId: 'workspace-a', permissions: ['module.range.access', 'range.instance.read', 'range.orchestration.read', ...permissions] }] };
}
const single: RangeInstance = { id: 'single-a', name: '本人单实例', ownerUserId: 'reader', instanceMode: 'single', status: 'running', singleInstanceConfig: { baseName: '本人单实例', quantityIndex: 1, hostKey: 'host', hostName: 'host', platformImageAssetId: 'image-a', imageId: 'm-image-a', imageDisplayName: 'Ubuntu', cpu: 2, memory: 2, systemDiskSize: 40 }, runtimeCredentials: { host: { username: 'root', password: 'must-stay-hidden' } } };
const range: RangeInstance = { id: 'range-a', name: '本人编排实例', ownerUserId: 'reader', status: 'running', templateNameSnapshot: '拓扑' };
beforeEach(() => {
  vi.clearAllMocks(); mock.query = ''; mock.workspace = 'workspace-a'; grant(); window.localStorage.clear(); window.sessionStorage.clear();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  mock.single.mockReset().mockResolvedValue([single]); mock.ranges.mockReset().mockResolvedValue([range]); mock.jobs.mockResolvedValue([]); mock.images.mockResolvedValue({ items: [] }); mock.templates.mockResolvedValue([]); mock.detail.mockResolvedValue(range);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each(['single', 'range'])('reads current and history %s lists without jobs or creation candidates', async kind => {
  const Component = kind === 'single' ? SingleInstancesScreen : RangeInstancesScreen;
  render(<AdminScreenCacheProvider><Component /></AdminScreenCacheProvider>);
  await screen.findByText(kind === 'single' ? single.name! : range.name!);
  expect(screen.queryByRole('button', { name: '创建实例' })).toBeNull();
  expect(screen.queryByRole('button', { name: '打开 VNC' })).toBeNull();
  if (kind === 'single') expect(screen.queryByRole('button', { name: '更多操作' })).toBeNull();
  expect(screen.queryByText('must-stay-hidden')).toBeNull();
  fireEvent.mouseDown(screen.getByRole('tab', { name: '实例历史' }), { button: 0 });
  await waitFor(() => expect(kind === 'single' ? mock.single : mock.ranges).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ view: 'history' })));
  expect(mock.jobs).not.toHaveBeenCalled(); expect(mock.images).not.toHaveBeenCalled(); expect(mock.specs).not.toHaveBeenCalled(); expect(mock.templates).not.toHaveBeenCalled(); expect(mock.access).not.toHaveBeenCalled(); expect(mock.action).not.toHaveBeenCalled();
});

it('loads history jobs only when the independent permission is granted', async () => {
  grant('range.job.read'); mock.query = 'view=history';
  render(<SingleInstancesScreen />);
  await waitFor(() => expect(mock.jobs).toHaveBeenCalledWith(expect.anything(), expect.anything(), { instanceMode: 'single' }));
});

it.each(['single', 'range'] as const)('defaults %s to all authorized owners and preserves explicit personal scope', async kind => {
  const Component = kind === 'single' ? SingleInstancesScreen : RangeInstancesScreen;
  const load = kind === 'single' ? mock.single : mock.ranges;
  grant(kind === 'single' ? 'range.instance.read_all' : 'range.orchestration.read_all');
  const rendered = render(<Component />);
  await waitFor(() => expect(load).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), { view: 'active', owner: 'all' }));
  mock.query = 'owner=mine';
  rendered.rerender(<Component />);
  await waitFor(() => expect(load).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), { view: 'active' }));
  mock.query = 'creator=me';
  rendered.rerender(<Component />);
  await waitFor(() => expect(load).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), { view: 'active', creator: 'me' }));
});

it.each(['single', 'range'] as const)('honors only the scoped read-all grant for the requested %s instance kind', async kind => {
  const Component = kind === 'single' ? SingleInstancesScreen : RangeInstancesScreen;
  const load = kind === 'single' ? mock.single : mock.ranges;
  const permission = kind === 'single' ? 'range.instance.read_all' : 'range.orchestration.read_all';
  const otherPermission = kind === 'single' ? 'range.orchestration.read_all' : 'range.instance.read_all';
  const base = kind === 'single' ? single : range;
  mock.query = 'owner=all&source=class';
  const target = { ...base, id: 'other', ownerUserId: 'other', name: '其他成员实例', source: 'class' };
  load.mockResolvedValue([target]);
  grant(otherPermission);
  mock.profile.permissionGrants = [...mock.profile.permissionGrants!, { scopeType: 'workspace', scopeId: 'workspace-other', permissions: [permission] }];
  const rendered = render(<Component />);
  await screen.findByText(target.name);
  expect(screen.queryByRole('combobox', { name: '实例归属' })).toBeNull();
  expect(load.mock.calls.every(call => !call[2].owner)).toBe(true);
  grant(permission, 'range.credentials.read', 'range.instance.control', 'range.orchestration.control');
  rendered.rerender(<Component />);
  await screen.findByRole('combobox', { name: '实例归属' });
  await waitFor(() => expect(load).toHaveBeenCalledWith(expect.anything(), expect.anything(), { source: 'class', owner: 'all', view: 'active' }));
  const row = (await screen.findByText(target.name)).closest('tr')!;
  expect(within(row).queryByRole('button', { name: /复制密码|打开 VNC|实例操作/ })).toBeNull();
  expect(mock.action).not.toHaveBeenCalled();
});

it.each(['single', 'range'] as const)('keeps class and private %s instances with the same name separate across views and owner scopes', async kind => {
  const Component = kind === 'single' ? SingleInstancesScreen : RangeInstancesScreen;
  const load = kind === 'single' ? mock.single : mock.ranges;
  const base = kind === 'single' ? single : range;
  const context = { className: '三班', username: '王明', taskName: '期末考核', questionName: '判断题' };
  mock.query = 'source=class&owner=all';
  load.mockImplementation(async (_base, _token, options) => [
    { ...base, id: 'class-one', source: 'class', name: '同名环境', teachingContext: context, status: options.view === 'history' ? 'destroyed' : 'running' },
    { ...base, id: 'private-one', source: 'private', name: '同名环境', status: options.view === 'history' ? 'destroyed' : 'running' },
  ]);
  const rendered = render(<AdminScreenCacheProvider><Component /></AdminScreenCacheProvider>);
  const label = '三班 · 王明 · 期末考核 · 判断题';
  expect(await screen.findByText(label)).toBeTruthy();
  expect(screen.getAllByText('同名环境')).toHaveLength(1);
  expect(screen.queryByRole('combobox', { name: '实例归属' })).toBeNull();
  expect(load.mock.calls.every(call => call[2].source === 'class' && !call[2].owner)).toBe(true);
  fireEvent.mouseDown(screen.getByRole('tab', { name: '实例历史' }), { button: 0 });
  await waitFor(() => expect(load).toHaveBeenCalledWith(expect.anything(), expect.anything(), { source: 'class', view: 'history' }));
  await screen.findByText(label);
  if (kind === 'range') {
    expect(screen.queryByRole('button', { name: '查看详情' })).toBeNull();
    mock.query = 'source=class&view=history';
    grant('range.orchestration.read_all');
    rendered.rerender(<AdminScreenCacheProvider><Component /></AdminScreenCacheProvider>);
    fireEvent.click(await screen.findByRole('button', { name: '查看详情' }));
    const detail = new URL(mock.push.mock.lastCall![0], 'http://localhost');
    expect(detail.pathname).toBe('/admin/ranges/class-one');
    expect(detail.searchParams.get('listReturnTo')).toBe('/admin/ranges?source=class&owner=all&view=history');
  }
  mock.query = 'source=private&view=history';
  rendered.rerender(<AdminScreenCacheProvider><Component /></AdminScreenCacheProvider>);
  await waitFor(() => expect(load).toHaveBeenCalledWith(expect.anything(), expect.anything(), { source: 'private', view: 'history', ...(kind === 'range' ? { owner: 'all' } : {}) }));
  await waitFor(() => expect(screen.queryByText(label)).toBeNull());
  expect(await screen.findByText('同名环境')).toBeTruthy();
  expect(mock.action).not.toHaveBeenCalled();
});

it.each(['active', 'history'])('limits class rows and mixed batch actions to actual object access in %s', async view => {
  mock.query = `view=${view}`;
  const controls = ['range.orchestration.control', 'range.orchestration.destroy', 'range.credentials.read'];
  grant(...controls);
  mock.profile.permissionGrants = [...mock.profile.permissionGrants!, { scopeType: 'workspace', scopeId: 'other', permissions: ['range.orchestration.read_all'] }];
  const members = ['class', 'private'].map((source, index) => ({ ...range, id: source, name: `${source}实例`, source, readOnly: source === 'class',
    status: view === 'history' ? 'destroyed' : 'running', launchBatch: { id: 'mixed', name: '混合批次', quantity: 2, index: index + 1 } }));
  mock.ranges.mockResolvedValue(members);
  const rendered = render(<RangeInstancesScreen />);
  async function expand() {
    fireEvent.click(await screen.findByRole('button', { name: '展开批次 混合批次' }));
    expect(screen.queryByRole('button', { name: /导出批次|更多批次操作/ })).toBeNull();
    return within((await screen.findByText('class实例')).closest('tr')!);
  }
  let classRow = await expand();
  expect(classRow.getByText('仅列表可见')).toBeTruthy();
  expect(classRow.queryAllByRole('button')).toHaveLength(0);
  const privateRow = within(screen.getByText('private实例').closest('tr')!);
  expect(privateRow.getByRole('button', { name: '查看详情' })).toBeTruthy();
  expect(privateRow.getByRole('button', { name: view === 'history' ? '导出靶场信息 private实例' : '更多操作' })).toBeTruthy();
  expect(mock.detail).not.toHaveBeenCalled();
  grant(...controls, 'range.orchestration.read_all');
  rendered.rerender(<RangeInstancesScreen />);
  classRow = await expand();
  expect(classRow.getByRole('button', { name: 'class实例' })).toBeTruthy();
  expect(classRow.queryByRole('button', { name: '更多操作' })).toBeNull();
  expect(classRow.queryByRole('button', { name: '导出靶场信息 class实例' })).toBeNull();
  fireEvent.click(classRow.getByRole('button', { name: '查看详情' }));
  const detail = new URL(mock.push.mock.lastCall![0], 'http://localhost');
  expect(detail.pathname).toBe('/admin/ranges/class');
  expect(detail.searchParams.get('listReturnTo')).toBe(`/admin/ranges?owner=all${view === 'history' ? '&view=history' : ''}`);
  expect(mock.access).not.toHaveBeenCalled();
  expect(mock.action).not.toHaveBeenCalled();
});

it('keeps class detail, metadata export and controls for a platform manager with explicit permissions', async () => {
  grant('range.orchestration.control', 'range.orchestration.destroy', 'range.credentials.read');
  mock.profile.isPlatformManager = true;
  const classInstance = { ...range, ownerUserId: 'learner', source: 'class' };
  mock.ranges.mockResolvedValue([classInstance]);
  mock.detail.mockResolvedValue(classInstance);
  render(<RangeInstancesScreen />);
  const row = within((await screen.findByText(range.name!)).closest('tr')!);
  expect(row.getByRole('button', { name: '查看详情' })).toBeTruthy();
  fireEvent.keyDown(row.getByRole('button', { name: '更多操作' }), { key: 'Enter' });
  expect(screen.getByRole('menuitem', { name: '销毁实例' })).toBeTruthy();
  fireEvent.click(screen.getByRole('menuitem', { name: `导出靶场信息 ${range.name}` }));
  const exportDialog = within(await screen.findByRole('dialog'));
  expect(exportDialog.queryByRole('checkbox')).toBeNull();
  fireEvent.click(exportDialog.getByRole('button', { name: '导出 CSV' }));
  await waitFor(() => expect(mock.download).toHaveBeenCalledWith(range.name, 'csv'));
  expect(mock.access).not.toHaveBeenCalled();
});

it('loads only platform images for an authorized creator without private read', async () => {
  grant('range.instance.create', 'range.image.read');
  render(<SingleInstancesScreen />);
  fireEvent.click(await screen.findByRole('button', { name: '创建实例' }));
  await waitFor(() => expect(mock.images).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'platform'));
  expect(mock.images.mock.calls.every(call => call[2] === 'platform')).toBe(true);
});

it('keeps controls separate from credentials, image write and destroy for an owner', async () => {
  grant('range.instance.control');
  render(<SingleInstancesScreen />);
  const row = (await screen.findByText(single.name!)).closest('tr')!;
  fireEvent.keyDown(within(row).getByRole('button', { name: '更多操作' }), { key: 'Enter' });
  expect(await screen.findByRole('menuitem', { name: '节省停机' })).toBeTruthy();
  expect(screen.getByRole('menuitem', { name: '重启实例' })).toBeTruthy();
  expect(screen.queryByRole('menuitem', { name: '打包镜像' })).toBeNull();
  expect(screen.queryByRole('menuitem', { name: '销毁实例' })).toBeNull();
  expect(screen.queryByRole('button', { name: '打开 VNC' })).toBeNull();
});

it('blocks controls for a non-owner even when a list response contains that row', async () => {
  grant('range.instance.control', 'range.instance.destroy', 'range.credentials.read');
  mock.single.mockResolvedValue([{ ...single, ownerUserId: 'another-user' }]);
  render(<SingleInstancesScreen />);
  const row = (await screen.findByText(single.name!)).closest('tr')!;
  expect(within(row).queryByRole('button', { name: '更多操作' })).toBeNull();
  expect(within(row).queryByRole('button', { name: '打开 VNC' })).toBeNull();
  expect(within(row).queryByRole('button', { name: '复制密码' })).toBeNull();
});

it('removes a pending confirmation and ignores its late response after permission revocation', async () => {
  grant('range.instance.destroy');
  const view = render(<SingleInstancesScreen />);
  const row = (await screen.findByText(single.name!)).closest('tr')!;
  fireEvent.keyDown(within(row).getByRole('button', { name: '更多操作' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: '销毁实例' }));
  await screen.findByRole('dialog');
  grant(); view.rerender(<SingleInstancesScreen />);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(mock.action).not.toHaveBeenCalled();
});

it('ignores old list responses when the workspace becomes unauthorized', async () => {
  let resolve!: (rows: RangeInstance[]) => void;
  mock.single.mockReturnValue(new Promise<RangeInstance[]>(next => { resolve = next; }));
  const view = render(<SingleInstancesScreen />);
  await waitFor(() => expect(mock.single).toHaveBeenCalledTimes(1));
  mock.workspace = 'workspace-b'; view.rerender(<SingleInstancesScreen />);
  await act(async () => resolve([single]));
  expect(screen.queryByText(single.name!)).toBeNull(); expect(mock.single).toHaveBeenCalledTimes(1);
});

it('exports range data without offering or reading credentials for a read-only role', async () => {
  render(<RangeInstancesScreen />);
  const row = (await screen.findByText(range.name!)).closest('tr')!;
  fireEvent.keyDown(within(row).getByRole('button', { name: '更多操作' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: `导出靶场信息 ${range.name}` }));
  const dialog = await screen.findByRole('dialog', { name: '导出靶场信息' });
  expect(within(dialog).queryByRole('checkbox')).toBeNull();
  fireEvent.click(within(dialog).getByRole('button', { name: '导出 CSV' }));
  await waitFor(() => expect(mock.download).toHaveBeenCalled()); expect(mock.access).not.toHaveBeenCalled();
});

it('does not use a legacy admin role to authorize another owner in enforce mode', async () => {
  grant('range.instance.control', 'range.instance.destroy', 'range.credentials.read');
  mock.profile = { ...mock.profile, role: 'admin', isPlatformManager: false };
  mock.single.mockResolvedValue([{ ...single, ownerUserId: 'another-user' }]);
  render(<SingleInstancesScreen />);
  const row = (await screen.findByText(single.name!)).closest('tr')!;
  expect(within(row).queryByRole('button', { name: '更多操作' })).toBeNull();
  expect(within(row).queryByRole('button', { name: '打开 VNC' })).toBeNull();
  expect(screen.queryByRole('combobox', { name: '实例归属' })).toBeNull();
});

it('keeps a revoked range credential option out of the existing export dialog', async () => {
  grant('range.credentials.read');
  const view = render(<RangeInstancesScreen />);
  const row = (await screen.findByText(range.name!)).closest('tr')!;
  fireEvent.keyDown(within(row).getByRole('button', { name: '更多操作' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: `导出靶场信息 ${range.name}` }));
  const dialog = await screen.findByRole('dialog', { name: '导出靶场信息' });
  expect(within(dialog).getByRole('checkbox')).toBeTruthy();
  grant(); view.rerender(<RangeInstancesScreen />);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(mock.access).not.toHaveBeenCalled();
});


it.each(['single', 'range'])('marks unavailable %s history job fields distinctly from missing records', async kind => {
  mock.query = 'view=history';
  mock.single.mockResolvedValue([{ ...single, status: 'destroyed' }]);
  mock.ranges.mockResolvedValue([{ ...range, status: 'destroyed' }]);
  const Component = kind === 'single' ? SingleInstancesScreen : RangeInstancesScreen;
  const view = render(<Component />);
  const row = (await screen.findByText(kind === 'single' ? single.name! : range.name!)).closest('tr')!;
  expect(within(row).getAllByText('无查看权限')).toHaveLength(2);
  expect(mock.jobs).not.toHaveBeenCalled();
  grant('range.job.read');
  view.rerender(<Component />);
  await waitFor(() => expect(mock.jobs).toHaveBeenCalled());
  await waitFor(() => expect(screen.queryByText('无查看权限')).toBeNull());
  expect(within((await screen.findByText(kind === 'single' ? single.name! : range.name!)).closest('tr')!).getAllByText('暂无').length).toBeGreaterThan(0);
});
