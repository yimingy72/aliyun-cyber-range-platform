import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminProfile } from '@/lib/admin-types';
import type { WorkbenchHome, WorkbenchImage, WorkbenchInstance, WorkbenchInstancePage, WorkbenchMaterialPage, WorkbenchSection, WorkbenchTemplate } from '@/lib/workbench-api';

Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => undefined });

const mocks = vi.hoisted(() => ({ profile: null as AdminProfile | null, workspaceId: 'space-a', ready: true, fetch: vi.fn(), schedule: vi.fn(), fetchInstances: vi.fn(), fetchPersonal: vi.fn(), fetchTemplates: vi.fn(), fetchImages: vi.fn(),
  router: { replace: vi.fn() }, routeSearch: null as string | null, routeListeners: new Set<() => void>(),
}));
vi.mock('next/navigation', async () => {
  const { useSyncExternalStore } = await import('react');
  const subscribe = (listener: () => void) => {
    mocks.routeListeners.add(listener);
    const restore = () => { mocks.routeSearch = window.location.search; listener(); };
    window.addEventListener('popstate', restore);
    return () => { mocks.routeListeners.delete(listener); window.removeEventListener('popstate', restore); };
  };
  return {
    useRouter: () => mocks.router,
    useSearchParams: () => new URLSearchParams(useSyncExternalStore(subscribe, () => mocks.routeSearch ?? window.location.search, () => '')),
  };
});
vi.mock('./use-admin-session', () => ({ useAdminSession: () => ({ profile: mocks.profile, token: 'token', isReady: true }) }));
vi.mock('./cloud-workspace-provider', () => ({ useCloudWorkspace: () => ({ profile: mocks.profile, workspace: { id: mocks.workspaceId }, isReady: mocks.ready, isSwitching: false }) }));
vi.mock('./platform-theme-menu', () => ({ usePlatformTheme: () => 'cel' }));
vi.mock('@/lib/workbench-api', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/workbench-api')>(),
  fetchWorkbenchHome: mocks.fetch, fetchWorkbenchSchedule: mocks.schedule, fetchWorkbenchInstances: mocks.fetchInstances, fetchPersonalWorkbenchInstances: mocks.fetchPersonal,
  fetchWorkbenchTemplates: mocks.fetchTemplates, fetchWorkbenchImages: mocks.fetchImages,
}));
import { WorkbenchHomeScreen } from './workbench-home-screen';

const row: WorkbenchInstance = { id: 'single-a', name: '本人靶机', instanceMode: 'single', status: 'running', powerState: 'running', powerPhase: null, createdAt: '2026-11-15T01:00:00Z', expiresAt: '2026-11-16T01:00:00Z' };
const managedRow = { ...row, name: '空间运行实例', createdBy: '资源管理员', cloudProvider: 'alibaba_cloud', source: 'private' as const };
function home(overrides: Partial<WorkbenchHome> = {}): WorkbenchHome {
  return {
    instanceView: 'running',
    capabilities: { personalInstances: true, personalTemplates: true, personalImages: true, teachingClasses: false, managementExceptions: false, materialsFirst: false },
    instances: { items: [row], total: 1 },
    templates: { items: [{ id: 'template-a', name: '本人拓扑', createdAt: row.createdAt, status: 'private', visibility: 'private' }], total: 1 },
    images: { items: [{ id: 'image-a', name: '本人镜像', createdAt: row.createdAt, visibility: 'private', enabled: true }], total: 1 },
    classes: null, exceptions: null, ...overrides,
  };
}
function profile(permissions: string[], modules: AdminProfile['modules'] = ['workbench', 'range']): AdminProfile {
  return { id: 'actor', username: '操作员', role: 'user', rbacMode: 'enforce', modules, cloudWorkspaceId: 'space-a',
    permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['module.workbench.access', 'module.range.access', ...permissions] }] };
}
beforeEach(() => {
  mocks.profile = profile(['range.instance.read', 'range.orchestration.read', 'range.job.read', 'range.template.read', 'range.image.read', 'range.image.private.read']);
  mocks.workspaceId = 'space-a'; mocks.ready = true; mocks.fetch.mockReset();
  mocks.schedule.mockReset();
  mocks.fetchInstances.mockReset().mockResolvedValue({ items: [managedRow], total: 1, page: 1 });
  mocks.fetchPersonal.mockReset().mockResolvedValue({ items: [row], total: 1 });
  mocks.fetchTemplates.mockReset().mockResolvedValue({
    items: [{ id: 'template-a', name: '本人拓扑', description: '基础拓扑简介', createdBy: 'admin', createdAt: row.createdAt, status: 'published', visibility: 'platform', owned: true, revision: 1 }],
    total: 1, page: 1, pageSize: 10,
  });
  mocks.fetchImages.mockReset().mockResolvedValue({
    items: [{ id: 'image-a', name: '本人镜像', description: '基础镜像简介', createdBy: 'admin', createdAt: row.createdAt, visibility: 'platform', enabled: true, owned: true, sourceSnapshotAvailable: true }],
    total: 1, page: 1, pageSize: 10,
  });
  window.history.replaceState(null, '', '/admin/workbench');
  mocks.routeSearch = null;
  const nativeReplace = window.history.replaceState.bind(window.history);
  vi.spyOn(window.history, 'replaceState').mockImplementation((state, title, url) => {
    nativeReplace(state, title, url);
    commitRouteSearch(window.location.search);
  });
  mocks.router.replace.mockReset();
  mocks.router.replace.mockImplementation((url: string) => {
    window.history.replaceState(null, '', url);
    commitRouteSearch(new URL(url, window.location.origin).search);
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function commitRouteSearch(search: string) {
  mocks.routeSearch = search;
  for (const listener of mocks.routeListeners) listener();
}

describe('real workbench home', () => {
  it('loads the personal instance summary for an instance-only reader', async () => {
    mocks.profile = profile(['range.instance.read']);
    mocks.fetch.mockResolvedValue(home({ capabilities: { ...home().capabilities, personalTemplates: false, personalImages: false }, templates: null, images: null }));
    render(<WorkbenchHomeScreen />);
    await screen.findByRole('link', { name: '本人靶机' });
    const overview = screen.getByRole('group', { name: '靶场资源概览' });
    expect(overview.closest('header')).toBe(screen.getByRole('heading', { level: 1 }).closest('header'));
    expect(overview.textContent).toBe('本人运行实例1');
    expect(mocks.fetchPersonal).toHaveBeenCalledWith(expect.anything(), 'token', 'space-a', 'running', expect.any(AbortSignal));
    expect(screen.queryByRole('link', { name: '进入编排实例' })).toBeNull();
  });

  it('reacts to client route search changes without remounting and restores UI state on back and forward', async () => {
    mocks.fetch.mockResolvedValue(home());
    mocks.fetchPersonal.mockImplementation(async (_base, _token, _space, view) => ({
      items: view === 'current' ? [{ ...row, name: '创建失败实例', status: 'create_failed' }] : [row], total: 1,
    }));
    render(<WorkbenchHomeScreen />);
    await screen.findByRole('link', { name: '本人靶机' });
    const heading = screen.getByRole('heading', { name: '靶场工作台', level: 1 });
    await act(async () => {
      window.history.pushState(null, '', '/admin/workbench?instanceView=current');
      commitRouteSearch('?instanceView=current');
    });
    await screen.findByRole('link', { name: '创建失败实例' });
    expect(screen.getByRole('button', { name: '全部当前' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('link', { name: '编排实例历史' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '靶场工作台', level: 1 })).toBe(heading);
    await act(async () => { window.history.back(); });
    await screen.findByRole('link', { name: '本人靶机' });
    expect(screen.getByRole('button', { name: '运行中' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('link', { name: '编排实例历史' })).toBeNull();
    await act(async () => { window.history.forward(); });
    await screen.findByRole('link', { name: '创建失败实例' });
    expect(screen.getByRole('button', { name: '全部当前' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('link', { name: '单实例历史' })).toBeTruthy();
    expect(screen.getByRole('link', { name: '编排实例历史' })).toBeTruthy();
    expect(mocks.fetchPersonal.mock.calls.at(-1)?.[3]).toBe('current');
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it('shows a same-scope refresh failure in the table without presenting old rows as updated data', async () => {
    window.history.replaceState(null, '', '/admin/workbench?instanceView=current');
    mocks.fetch.mockResolvedValueOnce(home({ instanceView: 'current' })).mockRejectedValueOnce(new Error('本次聚合读取失败。'));
    mocks.fetchPersonal.mockResolvedValueOnce({ items: [row], total: 1 }).mockRejectedValueOnce(new Error('本次实例读取失败。'));
    render(<WorkbenchHomeScreen />);
    await screen.findByRole('link', { name: '本人靶机' });
    const table = screen.getByRole('table', { name: '我创建的实例' });
    const header = within(table).getByRole('columnheader', { name: '实例名称' });
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await within(table).findByText('本次实例读取失败。');
    expect(within(table).getByRole('button', { name: '重试' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: '实例名称' })).toBe(header);
    for (const name of ['本人靶机', '本人拓扑', '本人镜像']) expect(screen.queryByRole('link', { name })).toBeNull();
    expect(screen.queryByText('暂无当前实例。')).toBeNull();
    expect(within(table).queryByText('暂无运行中的实例。')).toBeNull();
    expect(screen.getByRole('button', { name: '全部当前' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: '刷新' })).toHaveProperty('disabled', false);
  });

  it.each(['identity', 'workspace', 'grants', 'flat_permissions'] as const)('clears every old personal area before a new %s read and rejects the late prior refresh', async change => {
    if (change === 'workspace') {
      mocks.profile = { ...mocks.profile!, role: 'admin', isPlatformManager: true,
        permissionGrants: mocks.profile!.permissionGrants!.map(grant => ({ ...grant, scopeType: 'platform', scopeId: '' })) };
      mocks.fetchInstances.mockImplementation(async (_base, _token, space) => ({ total: 1, page: 1,
        items: [{ ...managedRow, name: space === 'space-b' ? '新范围实例' : managedRow.name }] }));
      mocks.fetchTemplates.mockImplementation(async (_base, _token, options) => ({
        items: options.workspaceId === 'space-b' ? [] : [{ id: 'template-a', name: '本人拓扑', description: '旧简介', createdBy: 'admin', createdAt: row.createdAt, status: 'published', visibility: 'platform', owned: true, revision: 1 }],
        total: options.workspaceId === 'space-b' ? 0 : 1, page: 1, pageSize: 10,
      }));
      mocks.fetchImages.mockImplementation(async (_base, _token, options) => ({
        items: options.workspaceId === 'space-b' ? [] : [{ id: 'image-a', name: '本人镜像', description: '旧简介', createdBy: 'admin', createdAt: row.createdAt, visibility: 'platform', enabled: true, owned: true, sourceSnapshotAvailable: true }],
        total: options.workspaceId === 'space-b' ? 0 : 1, page: 1, pageSize: 10,
      }));
    } else mocks.fetchPersonal.mockResolvedValueOnce({ items: [row], total: 1 })
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValue({ items: [{ ...row, id: 'new-instance', name: '新范围实例' }], total: 1 });
    if (change === 'flat_permissions') mocks.profile = { ...mocks.profile!, permissions: ['range.instance.read', 'range.image.read'] };
    let finishOld: (data: WorkbenchHome) => void = () => {};
    let finishNew: (data: WorkbenchHome) => void = () => {};
    mocks.fetch.mockResolvedValueOnce(home())
      .mockImplementationOnce(() => new Promise<WorkbenchHome>(resolve => { finishOld = resolve; }))
      .mockImplementationOnce(() => new Promise<WorkbenchHome>(resolve => { finishNew = resolve; }));
    const view = render(<WorkbenchHomeScreen />);
    await screen.findByRole('link', { name: change === 'workspace' ? '空间运行实例' : '本人靶机' });
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
    const priorSignal = mocks.fetch.mock.calls[1][2].signal as AbortSignal;
    if (change === 'identity') mocks.profile = { ...mocks.profile!, id: 'new-actor', username: '新账号' };
    if (change === 'workspace') mocks.workspaceId = 'space-b';
    if (change === 'grants') mocks.profile = profile(['range.instance.read', 'range.job.read']);
    if (change === 'flat_permissions') mocks.profile = { ...mocks.profile!, permissions: ['range.instance.read'] };
    view.rerender(<WorkbenchHomeScreen />);
    for (const name of ['本人靶机', '本人拓扑', '本人镜像']) expect(screen.queryByRole('link', { name })).toBeNull();
    expect(priorSignal.aborted).toBe(true);
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(3));
    await act(async () => finishOld(home()));
    for (const name of ['本人靶机', '本人拓扑', '本人镜像']) expect(screen.queryByRole('link', { name })).toBeNull();
    await act(async () => finishNew(home({ capabilities: { ...home().capabilities, personalTemplates: false, personalImages: false },
      instances: { items: [{ ...row, id: 'new-instance', name: '新范围实例' }], total: 1 }, templates: null, images: null })));
    await screen.findByRole('link', { name: '新范围实例' });
    expect(screen.queryByRole('link', { name: '本人镜像' })).toBeNull();
  });

  it('refreshes current resource states without clearing rows or resetting the current view', async () => {
    window.history.replaceState(null, '', '/admin/workbench?instanceView=current');
    let finish: (data: WorkbenchSection<WorkbenchInstance>) => void = () => {};
    mocks.fetch.mockResolvedValue(home());
    mocks.fetchPersonal.mockResolvedValueOnce({ items: [row], total: 1 })
      .mockImplementationOnce(() => new Promise<WorkbenchSection<WorkbenchInstance>>(resolve => { finish = resolve; }));
    render(<WorkbenchHomeScreen />);
    await screen.findByRole('link', { name: '本人靶机' });
    const header = within(screen.getByRole('table', { name: '我创建的实例' })).getByRole('columnheader', { name: '实例名称' });
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    expect(screen.getByRole('button', { name: '刷新中' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('table', { name: '我创建的实例' }).getAttribute('aria-busy')).toBe('true');
    expect(screen.getByRole('link', { name: '本人靶机' })).toBeTruthy();
    await act(async () => finish({ items: [{ ...row, name: '刷新后的实例', powerState: 'economical_stopped' }], total: 1 }));
    await screen.findByRole('link', { name: '刷新后的实例' });
    expect(screen.getByLabelText('状态：节省停机')).toBeTruthy();
    expect(screen.getByRole('button', { name: '刷新' })).toHaveProperty('disabled', false);
    expect(screen.getByRole('button', { name: '全部当前' }).getAttribute('aria-pressed')).toBe('true');
    expect(window.location.search).toBe('?instanceView=current');
    expect(mocks.fetchPersonal.mock.calls.at(-1)?.[3]).toBe('current');
    expect(within(screen.getByRole('table', { name: '我创建的实例' })).getByRole('columnheader', { name: '实例名称' })).toBe(header);
  });

  it.each([false, true])('renders the platform manager’s workspace resources first with bound classes %s', async bound => {
    mocks.profile = { ...profile(['range.instance.read', 'range.orchestration.read', 'range.job.read', 'range.template.read', 'range.image.read', 'range.image.private.read', 'module.teaching.access', 'teaching.class.read'], ['workbench', 'range', 'teaching']), role: 'admin', isPlatformManager: true };
    mocks.fetch.mockResolvedValue(home({ capabilities: { ...home().capabilities, teachingClasses: true }, classes: {
      items: bound ? [{ id: 'bound-class', name: '本人任课班级', code: 'BOUND', learnerCount: 2, status: 'active', expiresAt: row.expiresAt }] : [], total: bound ? 1 : 0,
    } }));
    render(<WorkbenchHomeScreen />);
    await screen.findByRole('link', { name: '空间运行实例' });
    expect(screen.getAllByRole('heading', { level: 2 }).map(node => node.textContent)).toEqual([
      '靶场管理', '教学管理', '实例管理', '拓扑管理', '镜像管理', ...(bound ? ['我的班级'] : []),
    ]);
    expect(screen.queryByText('还没有绑定的班级。')).toBeNull();
    expect(Boolean(screen.queryByRole('table', { name: '我的班级' }))).toBe(bound);
  });

  it('pages the administrator’s merged table without refetching or remounting other sections', async () => {
    mocks.profile = { ...profile(['range.instance.read', 'range.orchestration.read', 'range.job.read', 'range.template.read', 'range.image.read', 'range.image.private.read', 'module.teaching.access', 'teaching.task.read'], ['workbench', 'range', 'teaching']), role: 'admin', isPlatformManager: true };
    const empty = { items: [], total: 0, more: false };
    mocks.fetch.mockResolvedValue(home({ instances: null }));
    mocks.schedule.mockResolvedValue({ serverNow: '2026-11-15T08:00:00Z', today: empty, upcoming: empty });
    let finishPage: (result: WorkbenchInstancePage) => void = () => {};
    mocks.fetchInstances.mockResolvedValueOnce({ items: [managedRow], total: 12, page: 1 })
      .mockImplementationOnce(() => new Promise<WorkbenchInstancePage>(resolve => { finishPage = resolve; }));
    render(<WorkbenchHomeScreen />);
    await screen.findByRole('link', { name: '空间运行实例' });
    const table = screen.getByRole('table', { name: '实例管理' });
    const topology = await screen.findByRole('table', { name: '拓扑管理' });
    expect(within(table).getAllByRole('columnheader').map(header => header.textContent)).toEqual(['实例名称', '类型', '创建人', '创建时间', '回收时间', '操作']);
    expect(within(table).getByText('资源管理员')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '全部当前' })).toBeNull();
    expect(screen.queryByRole('link', { name: '单实例历史' })).toBeNull();
    expect(screen.queryByText('每页 10 条')).toBeNull();
    expect(screen.queryByText('全部实例')).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: '下一页' }));
    await waitFor(() => expect(mocks.fetchInstances.mock.calls[1].slice(2, 4)).toEqual(['space-a', 2]));
    expect(screen.getByRole('table', { name: '实例管理' })).toBe(table);
    expect(screen.getByRole('table', { name: '拓扑管理' })).toBe(topology);
    expect(screen.queryByRole('link', { name: '空间运行实例' })).toBeNull();
    await act(async () => finishPage({ items: [{ ...managedRow, id: 'range-b', name: '第二页编排', instanceMode: 'range' }], total: 12, page: 2 }));
    const target = await within(table).findByRole('link', { name: '第二页编排' });
    expect(target.getAttribute('href')).toBe('/admin/ranges/range-b?returnTo=%2Fadmin%2Fworkbench%3FinstancePage%3D2');
    const future = within(screen.getByRole('region', { name: '未来 7 天' }));
    fireEvent.click(future.getByRole('button', { name: /11月16日/ }));
    expect(window.location.search).toBe('?instancePage=2&date=2026-11-16');
    fireEvent.click(future.getByRole('button', { name: '查看全部日期' }));
    expect(window.location.search).toBe('?instancePage=2');
    expect(within(table).getByText('编排实例')).toBeTruthy();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetchInstances).toHaveBeenCalledTimes(2);
  });

  it('links proven personal resources to original management pages and keeps operational content first', async () => {
    mocks.fetch.mockResolvedValue(home());
    render(<WorkbenchHomeScreen />);
    await screen.findByRole('link', { name: '本人靶机' });
    expect(mocks.fetch.mock.calls[0][2]).toMatchObject({ workspaceId: 'space-a', includeInstances: false });
    expect(mocks.fetchPersonal.mock.calls[0].slice(2, 4)).toEqual(['space-a', 'running']);
    expect(screen.getByRole('link', { name: '本人靶机' }).getAttribute('href')).toContain('instanceId=single-a');
    expect(screen.getByRole('link', { name: '本人靶机' }).getAttribute('href')).toContain('creator=me');
    expect(screen.getByRole('link', { name: '本人镜像' }).getAttribute('href')).toContain('assetId=image-a');
    expect(screen.getByRole('link', { name: '进入实例管理' }).getAttribute('href')).toContain('creator=me');
    expect(screen.getByRole('link', { name: '本人拓扑' }).getAttribute('href')).toContain('/admin/scenarios/template-a');
    expect(screen.getAllByRole('heading', { level: 2 }).map(node => node.textContent)).toEqual(['靶场管理', '我创建的实例', '最近创建的场景拓扑', '最近创建的镜像']);
    expect(screen.queryByText('近期使用')).toBeNull();
    expect(screen.queryByText('未来日程')).toBeNull();
    expect(screen.queryByRole('heading', { name: '管理范围内需处理' })).toBeNull();
  });

  it('opens creation failures in the original single-instance history view', async () => {
    mocks.fetch.mockResolvedValue(home());
    mocks.fetchPersonal.mockResolvedValue({ items: [{ ...row, status: 'create_failed' }], total: 1 });
    window.history.replaceState(null, '', '/admin/workbench?instanceView=current');
    render(<WorkbenchHomeScreen />);
    const name = await screen.findByRole('link', { name: '本人靶机' });
    const href = new URL(name.getAttribute('href')!, 'https://platform.test');
    expect(href.searchParams.get('view')).toBe('history');
    expect(href.searchParams.get('instanceId')).toBe('single-a');
    expect(href.searchParams.get('creator')).toBe('me');
    expect(href.searchParams.get('returnTo')).toBe('/admin/workbench?instanceView=current');
    expect(screen.getByRole('link', { name: '管理本人靶机' }).getAttribute('href')).toBe(name.getAttribute('href'));
  });

  it('queries all current instances and displays stopped state without calling it running', async () => {
    mocks.fetch.mockResolvedValue(home());
    mocks.fetchPersonal.mockResolvedValueOnce({ items: [row], total: 1 })
      .mockResolvedValueOnce({ items: [{ ...row, powerState: 'economical_stopped' }], total: 1 });
    render(<WorkbenchHomeScreen />);
    await screen.findByRole('link', { name: '本人靶机' });
    expect(screen.queryByText('创建失败记录也可在历史中查看。')).toBeNull();
    expect(screen.queryByRole('link', { name: '单实例历史' })).toBeNull();
    window.history.replaceState({ __NA: true, tree: 'fixture-router-state' }, '', window.location.href);
    fireEvent.click(screen.getByRole('button', { name: '全部当前' }));
    expect(mocks.router.replace).not.toHaveBeenCalled();
    await screen.findByLabelText('状态：节省停机');
    expect(mocks.fetchPersonal.mock.calls.at(-1)?.[3]).toBe('current');
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(window.location.search).toBe('?instanceView=current');
    expect(screen.getByRole('button', { name: '全部当前' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('link', { name: '本人靶机' }).getAttribute('href')).toContain(encodeURIComponent('/admin/workbench?instanceView=current'));
    expect(screen.getByText('创建失败记录也可在历史中查看。')).toBeTruthy();
    for (const [label, path] of [['单实例历史', '/admin/instances'], ['编排实例历史', '/admin/ranges']]) {
      const history = new URL(screen.getByRole('link', { name: label }).getAttribute('href')!, 'https://platform.test');
      expect(history.pathname).toBe(path);
      expect(history.searchParams.get('creator')).toBe('me');
      expect(history.searchParams.get('view')).toBe('history');
      expect(history.searchParams.get('returnTo')).toBe('/admin/workbench?instanceView=current');
    }
    expect(screen.getByRole('link', { name: '进入编排实例' })).toBeTruthy();
  });

  it('keeps the teacher calendar above personal resources and opens classes from a single link', async () => {
    mocks.profile = profile(['range.template.read', 'range.image.read', 'range.image.private.read', 'module.teaching.access', 'teaching.class.read', 'teaching.task.read'], ['workbench', 'range', 'teaching']);
    const starts = new Date(2026, 10, 14, 10).toISOString();
    const todayTime = new Date(2026, 10, 15, 10).toISOString();
    const ends = new Date(2026, 10, 16, 10).toISOString();
    mocks.fetch.mockResolvedValue(home({ capabilities: { ...home().capabilities, teachingClasses: true, materialsFirst: true },
      classes: { items: [{ id: 'class-a', name: '班级资料不应铺在工作台', code: 'A01', learnerCount: 12, status: 'active', expiresAt: row.expiresAt }], total: 1 } }));
    mocks.schedule.mockResolvedValue({ serverNow: todayTime, today: { items: [{ id: 'task-a', title: '本班理论考核', className: '网络一班', opensAt: starts, closesAt: ends }], more: true }, upcoming: { items: [], more: false } });
    render(<WorkbenchHomeScreen />);
    const today = await screen.findByRole('region', { name: '今日安排' });
    const detail = await within(today).findByRole('link', { name: '本班理论考核' });
    expect(detail.getAttribute('href')).toBe('/admin/teaching/tasks/task-a?returnTo=%2Fadmin%2Fworkbench');
    expect(detail.textContent).toContain('全天持续开放');
    expect(detail.textContent).not.toMatch(/\d+\/\d+/);
    const todayList = new URL(within(today).getByRole('link', { name: '查看全部任务' }).getAttribute('href')!, window.location.origin);
    expect(todayList.pathname).toBe('/admin/teaching/tasks');
    expect(Object.fromEntries(todayList.searchParams)).toEqual({ scheduleDate: '2026-11-15', scheduleDays: '1',
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, returnTo: '/admin/workbench' });
    expect(screen.getByRole('link', { name: '进入班级管理' }).getAttribute('href')).toBe('/admin/teaching/classes');
    expect(screen.getByRole('link', { name: '进入班级任务' }).getAttribute('href')).toBe('/admin/teaching/tasks');
    expect(screen.queryByRole('link', { name: '创建任务' })).toBeNull();
    expect(screen.queryByRole('link', { name: '创建班级' })).toBeNull();
    expect(screen.queryByText('班级资料不应铺在工作台')).toBeNull();
    const future = within(screen.getByRole('region', { name: '未来 7 天' }));
    expect(future.getByRole('link', { name: '本班理论考核' })).toBeTruthy();
    const days = within(future.getByRole('group', { name: '选择日程日期' })).getAllByRole('button');
    expect(days).toHaveLength(7);
    fireEvent.click(days[2]);
    expect(days[2].getAttribute('aria-pressed')).toBe('true');
    expect(future.queryByRole('link', { name: '本班理论考核' })).toBeNull();
    expect(future.getByText('当前摘要中暂无安排')).toBeTruthy();
    fireEvent.click(future.getByRole('button', { name: '查看全部日期' }));
    expect(future.getByRole('link', { name: '本班理论考核' })).toBeTruthy();
    expect(screen.getAllByRole('heading', { level: 2 }).map(n => n.textContent)).toEqual(['靶场管理', '班级与学员', '班级任务', '今日安排', '未来 7 天', '最近创建的场景拓扑', '最近创建的镜像', '我创建的实例']);
    expect(screen.queryByRole('link', { name: '平台用户' })).toBeNull();
  });

  it('switches to the six earliest deadlines across the whole day and preserves the return date', async () => {
    mocks.profile = profile(['module.teaching.access', 'teaching.task.read'], ['workbench', 'teaching']);
    const time = (hour: number) => new Date(2026, 10, 15, hour).toISOString();
    const firstStarts = Array.from({ length: 6 }, (_, index) => ({
      id: `task-${index}`, title: `考核 ${index + 1}`, className: '网络一班', opensAt: time(index + 1), closesAt: time(index + 15),
    }));
    const firstDeadline = { kind: 'practice' as const, id: 'task-6', title: '第七项更早截止', className: '网络一班', opensAt: time(8), closesAt: time(10) };
    mocks.fetch.mockResolvedValue(home());
    mocks.schedule.mockResolvedValue({
      serverNow: time(9),
      today: { items: firstStarts, itemsByDeadline: [firstDeadline, ...firstStarts.slice(0, 5)], total: 7, more: true },
      upcoming: { items: [], total: 0, more: false },
    });
    window.history.replaceState(null, '', '/admin/workbench?instanceView=current&date=2026-11-20');
    render(<WorkbenchHomeScreen />);
    const today = within(await screen.findByRole('region', { name: '今日安排' }));
    const titles = () => today.getAllByRole('link').filter(link => link.getAttribute('href')?.startsWith('/admin/teaching/tasks/'))
      .map(link => link.getAttribute('aria-label'));
    expect(titles()).toEqual(firstStarts.map(item => item.title));
    fireEvent.keyDown(today.getByRole('combobox', { name: '今日安排排序' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('option', { name: '按截止时间' }));
    await waitFor(() => expect(titles()).toEqual([firstDeadline.title, ...firstStarts.slice(0, 5).map(item => item.title)]));
    const href = new URL(today.getByRole('link', { name: firstDeadline.title }).getAttribute('href')!, window.location.origin);
    expect(today.getByRole('link', { name: firstDeadline.title }).textContent).toContain('练习');
    expect(href.searchParams.get('returnTo')).toBe('/admin/workbench?instanceView=current&date=2026-11-20');
  });

  it('uses exact daily totals and opens tasks outside the truncated week summary', async () => {
    mocks.profile = profile(['module.teaching.access', 'teaching.task.read', 'teaching.task.manage', 'teaching.paper.read'], ['workbench', 'teaching']);
    const task = { id: 'late-day', title: '周末考核', className: '网络一班', opensAt: '2026-11-20T12:00:00Z', closesAt: '2026-11-22T12:00:00Z' };
    const empty = { total: 0, items: [], more: false };
    const days = Array.from({ length: 7 }, (_, index) => index === 4 ? { total: 8, items: [task], more: true } : empty);
    mocks.fetch.mockResolvedValue(home({
      capabilities: { personalInstances: false, personalImages: false, personalTemplates: false, teachingClasses: false, managementExceptions: false, materialsFirst: false },
    }));
    mocks.schedule.mockResolvedValue({ serverNow: '2026-11-15T12:00:00Z', today: empty, upcoming: { total: 23, more: true, items: [] }, days });
    window.history.replaceState(null, '', '/admin/workbench?instanceView=current&date=2026-11-25');
    render(<WorkbenchHomeScreen />);
    const future = within(await screen.findByRole('region', { name: '未来 7 天' }));
    expect(await future.findByText(/23 项安排/)).toBeTruthy();
    const listParams = () => Object.fromEntries(new URL(future.getByRole('link', { name: '查看全部任务' }).getAttribute('href')!, window.location.origin).searchParams);
    expect(listParams()).toMatchObject({ scheduleDate: '2026-11-16', scheduleDays: '7', returnTo: '/admin/workbench?instanceView=current' });
    expect(screen.queryByRole('link', { name: '进入班级管理' })).toBeNull();
    const createUrl = new URL(screen.getByRole('link', { name: '创建任务' }).getAttribute('href')!, window.location.origin);
    expect(createUrl.pathname).toBe('/admin/teaching/tasks/new');
    expect(createUrl.searchParams.get('returnTo')).toBe('/admin/workbench?instanceView=current&date=2026-11-25');
    fireEvent.click(future.getByRole('button', { name: '11月20日，8 项' }));
    const deepLink = new URL(future.getByRole('link', { name: task.title }).getAttribute('href')!, window.location.origin);
    expect(deepLink.pathname).toBe('/admin/teaching/tasks/late-day');
    expect(deepLink.searchParams.get('returnTo')).toBe('/admin/workbench?instanceView=current&date=2026-11-20');
    expect(listParams()).toMatchObject({ scheduleDate: '2026-11-20', scheduleDays: '1', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      returnTo: '/admin/workbench?instanceView=current&date=2026-11-20' });
    fireEvent.click(future.getByRole('button', { name: '11月18日，无安排' }));
    expect(future.getByText('这一天暂无安排')).toBeTruthy();
    expect(future.queryByRole('link', { name: '查看全部任务' })).toBeNull();
    await act(async () => commitRouteSearch(new URL(deepLink.searchParams.get('returnTo')!, window.location.origin).search));
    expect(future.getByRole('button', { name: '11月20日，8 项' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('keeps table headers and section errors in place and retries failed sections', async () => {
    mocks.fetch.mockResolvedValueOnce(home({ images: { items: [], total: null, error: { code: 'section_unavailable', message: '镜像暂时无法读取' } } })).mockResolvedValueOnce(home());
    render(<WorkbenchHomeScreen />);
    await screen.findByText('镜像暂时无法读取');
    const table = screen.getByRole('table', { name: '最近创建的镜像' });
    expect(within(table).getByRole('columnheader', { name: '创建时间' })).toBeTruthy();
    expect(screen.getByRole('link', { name: '本人靶机' })).toBeTruthy();
    fireEvent.click(within(table).getByRole('button', { name: '重试' }));
    await screen.findByRole('link', { name: '本人镜像' });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  it('clears resource data immediately on scope change and ignores a late old response', async () => {
    let finishOld: (data: WorkbenchHome) => void = () => {};
    mocks.fetch.mockImplementationOnce(() => new Promise<WorkbenchHome>(resolve => { finishOld = resolve; })).mockResolvedValue(home());
    mocks.profile = { ...mocks.profile!, role: 'admin', isPlatformManager: true,
      permissionGrants: mocks.profile!.permissionGrants!.map(grant => ({ ...grant, scopeType: 'platform', scopeId: '' })) };
    mocks.fetchInstances.mockResolvedValueOnce({ items: [managedRow], total: 1, page: 1 })
      .mockResolvedValue({ items: [{ ...managedRow, name: '新空间靶机' }], total: 1, page: 1 });
    const view = render(<WorkbenchHomeScreen />);
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    const oldSignal = mocks.fetch.mock.calls[0][2].signal as AbortSignal;
    mocks.workspaceId = 'space-b';
    view.rerender(<WorkbenchHomeScreen />);
    await screen.findByRole('link', { name: '新空间靶机' });
    await act(async () => finishOld(home()));
    expect(oldSignal.aborted).toBe(true);
    expect(screen.queryByRole('link', { name: '本人靶机' })).toBeNull();
    expect(screen.getByRole('link', { name: '新空间靶机' })).toBeTruthy();
  });

  it('shows real management exceptions separately and never labels them as personal creations', async () => {
    mocks.fetch.mockResolvedValue(home({ capabilities: { ...home().capabilities, managementExceptions: true }, exceptions: { items: [{ ...row, id: 'other-instance', name: '待核验实例', status: 'destroy_failed' }], total: 1 } }));
    render(<WorkbenchHomeScreen />);
    const table = await screen.findByRole('table', { name: '管理范围内需处理' });
    expect(within(table).getByRole('link', { name: '待核验实例' }).getAttribute('href')).not.toContain('creator=me');
    expect(new URL(within(table).getByRole('link', { name: '待核验实例' }).getAttribute('href')!, 'https://platform.test').searchParams.get('owner')).toBe('mine');
    expect(within(table).getByLabelText('状态：销毁失败')).toBeTruthy();
    expect(within(screen.getByRole('table', { name: '我创建的实例' })).queryByText('待核验实例')).toBeNull();
  });

  it('clears old objects when grants are revoked and renders truthful empty sections', async () => {
    mocks.fetch.mockResolvedValueOnce(home()).mockResolvedValueOnce(home({ capabilities: { ...home().capabilities, personalImages: false }, images: null, instances: { items: [], total: 0 } }));
    mocks.fetchPersonal.mockResolvedValueOnce({ items: [row], total: 1 }).mockResolvedValue({ items: [], total: 0 });
    const view = render(<WorkbenchHomeScreen />);
    await screen.findByRole('link', { name: '本人镜像' });
    mocks.profile = profile(['range.instance.read', 'range.job.read']);
    view.rerender(<WorkbenchHomeScreen />);
    expect(screen.queryByRole('link', { name: '本人镜像' })).toBeNull();
    await screen.findByText('暂无运行中的实例。');
    expect(screen.getByRole('button', { name: '全部当前' })).toBeTruthy();
    expect(screen.queryByRole('table', { name: '最近创建的镜像' })).toBeNull();
  });

  it('independently searches and paginates managed templates and images without touching sibling cards or instances', async () => {
    mocks.profile = {
      ...profile(['range.instance.read', 'range.orchestration.read', 'range.job.read', 'range.template.read', 'range.image.read', 'range.image.private.read']),
      role: 'admin', isPlatformManager: true,
    };
    mocks.fetch.mockResolvedValue(home({ instances: null, templates: null, images: null }));
    const allTemplates: WorkbenchTemplate[] = Array.from({ length: 13 }, (_, index) => ({
      id: `tpl-${index + 1}`,
      name: index < 3 ? `联通拓扑-${index + 1}` : `通用拓扑-${index + 1}`,
      description: index === 1 ? '北京核心网简介' : `拓扑简介-${index + 1}`,
      createdBy: 'admin',
      createdAt: row.createdAt,
      status: 'published',
      visibility: 'platform',
      owned: true,
      revision: 1,
    }));
    const allImages: WorkbenchImage[] = Array.from({ length: 12 }, (_, index) => ({
      id: `img-${index + 1}`,
      name: index < 2 ? `SOC镜像-${index + 1}` : `基础镜像-${index + 1}`,
      description: `镜像简介-${index + 1}`,
      createdBy: 'admin',
      createdAt: row.createdAt,
      visibility: 'platform',
      enabled: true,
      owned: true,
      sourceSnapshotAvailable: true,
    }));
    mocks.fetchTemplates.mockImplementation(async (_base, _token, options) => {
      const q = (options.q ?? '').trim().toLowerCase();
      const filtered = q ? allTemplates.filter(item => item.name.toLowerCase().includes(q) || (item.description ?? '').toLowerCase().includes(q)) : allTemplates;
      const page = Math.min(options.page, Math.max(1, Math.ceil(filtered.length / 10)));
      return { items: filtered.slice((page - 1) * 10, page * 10), total: filtered.length, page, pageSize: 10 };
    });
    mocks.fetchImages.mockImplementation(async (_base, _token, options) => {
      const q = (options.q ?? '').trim().toLowerCase();
      const filtered = q ? allImages.filter(item => item.name.toLowerCase().includes(q) || (item.description ?? '').toLowerCase().includes(q)) : allImages;
      const page = Math.min(options.page, Math.max(1, Math.ceil(filtered.length / 10)));
      return { items: filtered.slice((page - 1) * 10, page * 10), total: filtered.length, page, pageSize: 10 };
    });

    render(<WorkbenchHomeScreen />);
    await screen.findByRole('link', { name: '联通拓扑-1' });
    await screen.findByRole('link', { name: 'SOC镜像-1' });

    const tplCard = screen.getByRole('region', { name: '拓扑管理' });
    const imgCard = screen.getByRole('region', { name: '镜像管理' });
    expect(within(tplCard).getByText('共 13 条')).toBeTruthy();
    expect(within(imgCard).getByText('共 12 条')).toBeTruthy();
    expect(mocks.fetchInstances).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);

    // Page templates to page 2 -> images stay on page 1, instances not refetched.
    fireEvent.click(within(tplCard).getByRole('link', { name: '第 2 页' }));
    await within(tplCard).findByRole('link', { name: '通用拓扑-11' });
    expect(within(tplCard).getByRole('link', { name: '第 2 页' }).getAttribute('aria-current')).toBe('page');
    expect(within(imgCard).getByRole('link', { name: '第 1 页' }).getAttribute('aria-current')).toBe('page');
    expect(within(imgCard).getByRole('link', { name: 'SOC镜像-1' })).toBeTruthy();
    expect(mocks.fetchImages).toHaveBeenCalledTimes(1);
    expect(mocks.fetchInstances).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);

    // Search templates with Enter -> resets template page to 1 without touching images.
    const tplSearch = within(tplCard).getByRole('searchbox', { name: '搜索拓扑' });
    fireEvent.change(tplSearch, { target: { value: '联通' } });
    fireEvent.keyDown(tplSearch, { key: 'Enter' });
    await within(tplCard).findByText('共 3 条');
    expect(within(tplCard).getByRole('link', { name: '联通拓扑-1' })).toBeTruthy();
    expect(within(tplCard).queryByRole('link', { name: '通用拓扑-11' })).toBeNull();
    expect(within(tplCard).queryByRole('navigation')).toBeNull();
    expect(within(imgCard).getByText('共 12 条')).toBeTruthy();
    expect(mocks.fetchImages).toHaveBeenCalledTimes(1);

    // Clear template search -> restores full page 1.
    fireEvent.click(within(tplCard).getByRole('button', { name: '清空拓扑搜索' }));
    await within(tplCard).findByText('共 13 条');
    expect(within(tplCard).getByRole('link', { name: '第 1 页' }).getAttribute('aria-current')).toBe('page');
    expect((tplSearch as HTMLInputElement).value).toBe('');

    // Search images with debounce -> shows empty state and 共 0 条 without touching templates.
    const imgSearch = within(imgCard).getByRole('searchbox', { name: '搜索镜像' });
    fireEvent.change(imgSearch, { target: { value: '不存在的镜像' } });
    await within(imgCard).findByText('未找到匹配的镜像。', {}, { timeout: 2000 });
    expect(within(imgCard).getByText('共 0 条')).toBeTruthy();
    expect(within(tplCard).getByText('共 13 条')).toBeTruthy();

    // Clear image search -> restores full 12 images.
    fireEvent.click(within(imgCard).getByRole('button', { name: '清空镜像搜索' }));
    await within(imgCard).findByText('共 12 条');
    expect(within(imgCard).getByRole('link', { name: 'SOC镜像-1' })).toBeTruthy();
    expect(mocks.fetchInstances).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it('hides pagination ghost before first load and guards against stale out-of-order search responses', async () => {
    mocks.profile = {
      ...profile(['range.instance.read', 'range.template.read', 'range.image.read']),
      role: 'admin', isPlatformManager: true,
    };
    mocks.fetch.mockResolvedValue(home({ instances: null, templates: null, images: null }));

    let resolveInitial: (value: WorkbenchMaterialPage<WorkbenchTemplate>) => void = () => {};
    let resolveSlow: (value: WorkbenchMaterialPage<WorkbenchTemplate>) => void = () => {};
    let resolveFast: (value: WorkbenchMaterialPage<WorkbenchTemplate>) => void = () => {};
    const signals: AbortSignal[] = [];

    mocks.fetchTemplates
      .mockImplementationOnce((_b, _t, opts) => { signals.push(opts.signal); return new Promise(resolve => { resolveInitial = resolve; }); })
      .mockImplementationOnce((_b, _t, opts) => { signals.push(opts.signal); return new Promise(resolve => { resolveSlow = resolve; }); })
      .mockImplementationOnce((_b, _t, opts) => { signals.push(opts.signal); return new Promise(resolve => { resolveFast = resolve; }); });

    render(<WorkbenchHomeScreen />);
    const tplCard = screen.getByRole('region', { name: '拓扑管理' });
    // Before first load completes, no pagination ghost is rendered.
    expect(within(tplCard).queryByRole('group', { name: '拓扑分页' })).toBeNull();
    expect(within(tplCard).queryByText(/共 \d+ 条/)).toBeNull();

    await act(async () => {
      resolveInitial({
        items: [{ id: 'tpl-init', name: '初始拓扑', description: '初始', createdBy: 'admin', createdAt: row.createdAt, status: 'published', visibility: 'platform', owned: true, revision: 1 }],
        total: 1, page: 1, pageSize: 10,
      });
    });
    await within(tplCard).findByRole('link', { name: '初始拓扑' });
    expect(within(tplCard).getByText('共 1 条')).toBeTruthy();

    const tplSearch = within(tplCard).getByRole('searchbox', { name: '搜索拓扑' });
    // Fire first (slow) search.
    fireEvent.change(tplSearch, { target: { value: '慢请求' } });
    fireEvent.keyDown(tplSearch, { key: 'Enter' });
    await waitFor(() => expect(mocks.fetchTemplates).toHaveBeenCalledTimes(2));
    // Existing row stays visible smoothly while pending (no blank flash).
    expect(within(tplCard).getByRole('link', { name: '初始拓扑' })).toBeTruthy();

    // Fire second (fast) search before first completes.
    fireEvent.change(tplSearch, { target: { value: '快请求' } });
    fireEvent.keyDown(tplSearch, { key: 'Enter' });
    await waitFor(() => expect(mocks.fetchTemplates).toHaveBeenCalledTimes(3));
    expect(signals[1].aborted).toBe(true);

    // Newer request resolves first.
    await act(async () => {
      resolveFast({
        items: [{ id: 'tpl-fast', name: '最新快结果', description: '快', createdBy: 'admin', createdAt: row.createdAt, status: 'published', visibility: 'platform', owned: true, revision: 1 }],
        total: 1, page: 1, pageSize: 10,
      });
    });
    await within(tplCard).findByRole('link', { name: '最新快结果' });

    // Stale older request resolves later and MUST NOT overwrite newer result.
    await act(async () => {
      resolveSlow({
        items: [{ id: 'tpl-slow', name: '过期慢结果', description: '慢', createdBy: 'admin', createdAt: row.createdAt, status: 'published', visibility: 'platform', owned: true, revision: 1 }],
        total: 1, page: 1, pageSize: 10,
      });
    });
    expect(within(tplCard).getByRole('link', { name: '最新快结果' })).toBeTruthy();
    expect(within(tplCard).queryByRole('link', { name: '过期慢结果' })).toBeNull();
  });
});
