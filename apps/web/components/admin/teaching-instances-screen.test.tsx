import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { canAccessAdminPath, moduleFromPath, navigationForModule } from '@/lib/admin-modules';
import { TeachingInstanceBulk } from './teaching-instance-bulk';
import { TeachingInstancesScreen } from './teaching-instances-screen';

const state = vi.hoisted(() => ({ releaseClass: 'A', powerClass: '', exportClass: '', readable: true }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(window.location.search) }));
vi.mock('./teaching-workspace-scope', async original => ({
  ...await original<typeof import('./teaching-workspace-scope')>(),
  useTeachingWorkspaceScope: () => ({
    canLoad: true, writableWorkspace: true, source: `${state.readable}:${state.releaseClass}`,
    session: { token: 'test' }, workspace: { id: 'space' }, isPlatformAdmin: false,
    profile: {
      cloudWorkspaceId: 'space', rbacMode: 'enforce', modules: ['teaching'],
      permissionGrants: [
        { scopeType: 'workspace', scopeId: 'space', permissions: state.readable ? ['module.teaching.access', 'teaching.instance.read', 'teaching.task.read'] : [] },
        { scopeType: 'class', scopeId: state.releaseClass, permissions: ['teaching.instance.release'] },
        ...(state.powerClass ? [{ scopeType: 'class', scopeId: state.powerClass, permissions: ['teaching.instance.power'] }] : []),
        ...(state.exportClass ? [{ scopeType: 'class', scopeId: state.exportClass, permissions: ['teaching.instance.export_credentials'] }] : []),
      ],
    },
  }),
}));
const row = { id: 'inst1', name: '练习环境', status: 'running', classId: 'A', className: '一班', username: '林同学', questionName: '系统配置', taskName: '期中',
  version: '2026-11-19T00:00:00.000Z', round: 2, deadline: '2027-01-01T12:00:00.000Z', ip: '192.0.2.1', nodeCount: null, powerState: null,
  job: { type: 'create', status: 'succeeded', updatedAt: '2026-11-18T12:00:00.000Z' } };
const list = (items: typeof row[]) => Response.json({ items, page: 1, pageSize: 20, total: items.length });
beforeEach(() => {
  state.readable = true;
  state.releaseClass = 'A';
  state.powerClass = '';
  state.exportClass = '';
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/admin/teaching/instances');
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('keeps both teaching navigation entries independent of private range capabilities', () => {
  const profile = { role: 'user', rbacMode: 'enforce', modules: ['range', 'teaching'], cloudWorkspaceId: 'space',
    permissionGrants: [{ scopeType: 'class', scopeId: 'A', permissions: ['module.teaching.access', 'teaching.instance.read'] }] } as const;
  expect(navigationForModule('teaching', profile).map(item => item.href)).toEqual(['/admin/teaching/instances', '/admin/teaching/ranges']);
  expect(canAccessAdminPath(profile, '/admin/instances')).toBe(false);
  expect(canAccessAdminPath(profile, '/admin/ranges')).toBe(false);
  expect(moduleFromPath('/admin/teaching/ranges')).toBe('teaching');
  expect(canAccessAdminPath(profile, '/admin/teaching/ranges', { workspaceId: 'other' })).toBe(false);
});

function parseTestApiUrl(input: string) {
  const url = new URL(input, 'http://localhost');
  return { url, pathname: url.pathname.replace(/^\/api(?=\/|$)/, '') };
}

it('sends the three drill-down filters and shows a read-only class with no release action', async () => {
  state.releaseClass = 'B';
  const origin = '/admin/teaching/tasks/T?view=grades';
  window.history.replaceState(null, '', `/admin/teaching/ranges?classId=A&taskId=T&learnerId=L&search=期中&view=history&returnTo=${encodeURIComponent(origin)}`);
  const fetch = vi.fn(async (input: string) => {
    const { url, pathname } = parseTestApiUrl(input);
    expect(pathname).toBe('/admin/teaching/instances/range');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ classId: 'A', taskId: 'T', learnerId: 'L', search: '期中', view: 'history' });
    expect(url.searchParams.has('returnTo')).toBe(false);
    return list([{ ...row, status: 'destroyed' }]);
  });
  vi.stubGlobal('fetch', fetch);
  const { rerender } = render(<TeachingInstancesScreen mode="range" />);
  expect(screen.getByRole('link', { name: '返回任务' }).getAttribute('href')).toBe(origin);
  expect(screen.getAllByRole('columnheader').map(header => header.textContent)).toEqual(['编排名称', '班级', '学员', '班级任务', '题目', '节点数', '使用截止', '状态', '操作']);
  expect([...screen.getByRole('table', { name: '编排实例' }).querySelectorAll('colgroup col')].map(col => (col as HTMLElement).style.width)).toEqual(['16%', '14%', '12%', '12%', '13%', '6%', '12%', '8%', '7%']);
  expect(screen.getByRole('columnheader', { name: '节点数' }).getAttribute('data-align')).toBe('left');
  expect(screen.getByRole('columnheader', { name: '使用截止' }).getAttribute('data-align')).toBe('left');
  expect(screen.queryByRole('columnheader', { name: 'IP 地址' })).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: '练习环境' }));
  const detailDialog = within(screen.getByRole('dialog'));
  expect(detailDialog.getByText('第 2 轮')).toBeTruthy();
  expect(detailDialog.getByText('实例信息')).toBeTruthy();
  expect(detailDialog.getByRole('button', { name: '关闭' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '回收实例' })).toBeNull();
  state.readable = false;
  rerender(<TeachingInstancesScreen mode="range" />);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText('林同学')).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('confirms release with the exact version and checks its pending job through a read', async () => {
  const listPath = '/admin/teaching/instances/single';
  const activityPath = `${listPath}/inst1/activity`;
  let released = false;
  let completeRead!: () => void;
  const pendingRead = new Promise<void>(resolve => { completeRead = resolve; });
  const fetch = vi.fn(async (input: string, init: RequestInit) => {
    const { url, pathname } = parseTestApiUrl(input);
    if (init.method === 'POST') {
      expect(pathname).toBe('/admin/teaching/instances/single/inst1/release');
      expect(JSON.parse(String(init.body))).toEqual({ expectedVersion: row.version });
      released = true;
      return Response.json({ status: 'pending_destroy', jobId: 'original' });
    }
    if (pathname === activityPath) {
      expect(url.searchParams.get('page')).toBe('1');
      return Response.json({ nodes: [], jobs: { items: [{ id: 'original', jobType: 'destroy', status: 'pending',
        createdAt: row.job.updatedAt, finishedAt: null }], total: 1, page: 1, pageSize: 20 } });
    }
    expect(pathname).toBe(listPath);
    if (released) await pendingRead;
    return list([released ? { ...row, status: 'pending_destroy', job: { ...row.job, type: 'destroy', status: 'pending' } } : row]);
  });
  vi.stubGlobal('fetch', fetch);
  render(<TeachingInstancesScreen mode="single" />);
  expect(await screen.findByText('192.0.2.1')).toBeTruthy();
  expect(screen.getAllByRole('columnheader').map(header => header.textContent)).toEqual(['实例名称', '班级', '学员', '班级任务', '题目', 'IP 地址', '使用截止', '状态', '操作']);
  expect([...screen.getByRole('table', { name: '实例管理' }).querySelectorAll('colgroup col')].map(col => (col as HTMLElement).style.width)).toEqual(['14%', '14%', '11%', '12%', '12%', '10%', '12%', '8%', '7%']);
  expect(screen.getByRole('columnheader', { name: 'IP 地址' }).getAttribute('data-align')).toBe('left');
  expect(screen.getByRole('columnheader', { name: '使用截止' }).getAttribute('data-align')).toBe('left');
  fireEvent.click(await screen.findByRole('button', { name: '回收' }));
  const panel = within(screen.getByRole('dialog'));
  expect(panel.getByText(/林同学 将失去/)).toBeTruthy();
  fireEvent.click(panel.getByRole('button', { name: '确认回收' }));
  expect(await panel.findByText('正在核对实例状态…')).toBeTruthy();
  expect(panel.queryByRole('button', { name: /确认回收|回收实例/ })).toBeNull();
  expect(screen.queryByRole('button', { name: '回收' })).toBeNull();
  await act(async () => completeRead());
  expect(await panel.findByText('等待销毁')).toBeTruthy();
  expect(panel.queryByRole('button', { name: '回收实例' })).toBeNull();
  const jobs = within(await panel.findByRole('table', { name: '作业记录' }));
  expect(await jobs.findByText('回收')).toBeTruthy();
  expect(jobs.getByText('处理中')).toBeTruthy();
  fireEvent.click(panel.getByRole('button', { name: '核对实例状态' }));
  const gets = (path: string) => fetch.mock.calls.filter(([input, init]) => (init.method ?? 'GET') === 'GET' && parseTestApiUrl(input).pathname === path);
  await waitFor(() => {
    expect(gets(listPath)).toHaveLength(3);
    expect(gets(activityPath)).toHaveLength(2);
  });
  expect(fetch.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1);
});

it('uses the server reboot decision, even for two running hosts in the same class', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [{ ...row, canReboot: false }, { ...row, id: 'inst2', name: '获准主机', canReboot: true }], total: 2 })));
  render(<TeachingInstancesScreen mode="single" />);
  fireEvent.click(await screen.findByRole('button', { name: '练习环境' }));
  expect(screen.queryByRole('button', { name: '重启' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '关闭练习环境' }));
  fireEvent.click(screen.getByRole('button', { name: '获准主机' }));
  expect(screen.getByRole('button', { name: '重启' })).toBeTruthy();
});

it('confirms a single-host stop, shows the accepted request, then exposes recovery only after verified stopping', async () => {
  state.powerClass = 'A';
  const requestId = 'cbbf45e6-f64f-4e67-b97a-3899ee3d2539';
  vi.stubGlobal('crypto', { randomUUID: () => requestId });
  let status = 'idle';
  const fetch = vi.fn(async (input: string, init: RequestInit) => {
    const { pathname } = parseTestApiUrl(input);
    if (init.method === 'POST') {
      expect(pathname).toBe('/admin/teaching/instances/single/inst1/power');
      expect(JSON.parse(String(init.body))).toEqual({ action: 'economical_stop', expectedVersion: row.version, requestId });
      status = 'accepted';
      return Response.json({ action: 'economical_stop', requestId, jobId: 'original-job', status: 'pending' });
    }
    if (pathname.endsWith(`/power/${requestId}`)) {
      status = 'stopped';
      return Response.json({ action: 'economical_stop', requestId, jobId: 'original-job', status: 'succeeded' });
    }
    expect(pathname).toBe('/admin/teaching/instances/single');
    return Response.json({ items: [{ ...row, ...(status === 'stopped'
      ? { powerState: 'economical_stopped', powerAction: 'resume', version: '2026-11-19T00:00:02.000Z' }
      : { powerAction: status === 'idle' ? 'economical_stop' : null }) }], total: 1 });
  });
  vi.stubGlobal('fetch', fetch);
  render(<TeachingInstancesScreen mode="single" />);
  expect(screen.queryByRole('button', { name: '节省停机' })).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: '练习环境' }));
  const panel = within(screen.getByRole('dialog'));
  fireEvent.click(panel.getByRole('button', { name: '节省停机' }));
  expect(panel.getByText(/停机将断开连接，磁盘保留/)).toBeTruthy();
  fireEvent.click(panel.getByRole('button', { name: '确认节省停机' }));
  expect(await panel.findByText('节省停机请求已受理。')).toBeTruthy();
  expect(panel.queryByRole('button', { name: '恢复开机' })).toBeNull();
  fireEvent.click(panel.getByRole('button', { name: '核对原电源请求' }));
  expect(await panel.findByText('节省停机已完成。')).toBeTruthy();
  expect(await panel.findByRole('button', { name: '恢复开机' })).toBeTruthy();
  expect(fetch.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1);
});

it('keeps the original reboot ID after a timeout, recovers on reopen and retries only on explicit action', async () => {
  const commands: { expectedVersion: string; requestId: string }[] = [];
  let checks = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit) => {
    const path = parseTestApiUrl(input).pathname;
    if (path === '/admin/teaching/instances/single') return Response.json({ items: [{ ...row, canReboot: true }], total: 1 });
    if (init.method === 'POST') {
      const command = JSON.parse(String(init.body));
      commands.push(command);
      if (commands.length === 1) throw new Error('请求超时。');
      return Response.json({ requestId: command.requestId, status: 'needs_review' });
    }
    expect(path).toBe(`/admin/teaching/instances/single/inst1/reboot/${commands[0].requestId}`);
    checks++;
    return checks === 1 ? Response.json({ message: '未找到' }, { status: 404 })
      : Response.json({ requestId: commands[0].requestId, status: 'accepted' });
  }));
  render(<TeachingInstancesScreen mode="single" />);
  fireEvent.click(await screen.findByRole('button', { name: '练习环境' }));
  fireEvent.click(screen.getByRole('button', { name: '重启' }));
  await screen.findByText(/请求超时/);
  expect(commands).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '关闭练习环境' }));
  fireEvent.click(screen.getByRole('button', { name: '练习环境' }));
  expect(screen.queryByRole('button', { name: '重启' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '核对原请求' }));
  const retry = await screen.findByRole('button', { name: '重试原请求' });
  expect(commands).toHaveLength(1);
  fireEvent.click(retry);
  await screen.findByText('重启结果待核验。');
  await waitFor(() => expect(commands).toHaveLength(2));
  expect(commands[0]).toEqual({ expectedVersion: row.version, requestId: expect.any(String) });
  expect(commands[1]).toEqual(commands[0]);
  fireEvent.click(screen.getByRole('button', { name: '核对原请求' }));
  expect(await screen.findByText('重启请求已受理。')).toBeTruthy();
  expect(commands).toHaveLength(2);
});

it('exports the task and filters through an authenticated download independently of the current page', async () => {
  window.history.replaceState(null, '', '/admin/teaching/instances?classId=A&taskId=task-a&search=练习&page=2');
  const exports: string[] = [];
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  const urls: string[] = [];
  const revoke = vi.fn<(url: string) => void>();
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL() {
      const url = `blob:teaching-export-${urls.length + 1}`;
      urls.push(url);
      return url;
    }
    static revokeObjectURL = revoke;
  });
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit) => {
    const { url, pathname } = parseTestApiUrl(input);
    if (pathname.endsWith('/task-export') || pathname.endsWith('/task-credentials.xlsx')) {
      expect(new Headers(init.headers).get('Authorization')).toBe('Bearer test');
      expect(init.method).toBe(pathname.endsWith('.xlsx') ? 'POST' : 'GET');
      expect(Object.fromEntries(url.searchParams)).toEqual({ view: 'current', classId: 'A', taskId: 'task-a', search: '练习' });
      exports.push(pathname);
      return new Response('实例名称,班级', { headers: { 'Content-Type': 'text/csv' } });
    }
    return list([row]);
  }));
  try {
    const view = render(<TeachingInstancesScreen mode="single" />);
    fireEvent.click(await screen.findByRole('button', { name: '导出清单' }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: '导出靶机凭据' })).toBeNull();
    state.exportClass = 'A';
    view.rerender(<TeachingInstancesScreen mode="single" />);
    fireEvent.click(await screen.findByRole('button', { name: '导出靶机凭据' }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(2));
    expect(exports).toEqual(['/admin/teaching/instances/single/task-export', '/admin/teaching/instances/single/task-credentials.xlsx']);
    expect(urls).toHaveLength(2);
  } finally {
    click.mockRestore();
    await waitFor(() => expect(revoke.mock.calls.map(([url]) => url)).toEqual(urls), { timeout: 3000 });
  }
});

it('previews the selected task environments and leaves an ineligible row out of bulk release', async () => {
  window.history.replaceState(null, '', '/admin/teaching/instances?classId=A&taskId=task-a');
  const first = { ...row, taskId: 'task-a' };
  const others = [2, 3, 4, 5].map(n => ({ ...first, id: `inst${n}`, name: `练习环境 ${n}` }));
  const unavailable = { ...first, id: 'busy', name: '开通中的环境', status: 'creating' };
  const outsider = { ...first, id: 'other', name: '其他任务', taskId: 'task-b' };
  const submissions: string[] = [];
  const releaseRequest = new Map<string, () => void>();
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit) => {
    if (init.method === 'POST') {
      const path = parseTestApiUrl(input).pathname;
      submissions.push(path);
      expect(JSON.parse(String(init.body))).toEqual({ expectedVersion: first.version });
      await new Promise<void>(resolve => releaseRequest.set(path, resolve));
      return Response.json({ status: 'pending_destroy', jobId: 'original-job' });
    }
    return list([first, ...others, unavailable, outsider]);
  }));
  render(<TeachingInstancesScreen mode="single" />);
  fireEvent.click(await screen.findByRole('button', { name: '批量操作' }));
  const dialog = within(await screen.findByRole('dialog', { name: '批量操作教学实例' }));
  fireEvent.click(await dialog.findByRole('checkbox', { name: '选择 林同学 练习环境' }));
  for (const item of others) fireEvent.click(dialog.getByRole('checkbox', { name: `选择 林同学 ${item.name}` }));
  fireEvent.click(dialog.getByRole('checkbox', { name: '选择 林同学 开通中的环境' }));
  expect(dialog.queryByText('其他任务')).toBeNull();
  fireEvent.click(dialog.getByRole('button', { name: /核对所选对象/ }));
  expect(submissions).toEqual([]);
  fireEvent.click(dialog.getByRole('button', { name: '确认回收环境' }));
  const paths = [first, ...others].map(item => `/admin/teaching/instances/single/${item.id}/release`);
  await waitFor(() => expect(submissions).toEqual(paths.slice(0, 4)));
  releaseRequest.get(paths[2])!();
  await waitFor(() => expect(submissions).toEqual(paths));
  releaseRequest.forEach(resolve => resolve());
  await dialog.findByText('已跳过，状态不适用');
  await waitFor(() => expect(dialog.getAllByText('回收已受理')).toHaveLength(5));
});

it('advances only sibling nodes on the same confirmed environment version', async () => {
  const source = { ...row, taskId: 'task-a' };
  const versions: string[] = [];
  const request = vi.fn(async (path: string, method = 'GET', body?: unknown) => {
    if (method === 'POST') {
      const input = body as { expectedVersion: string; requestId: string };
      versions.push(input.expectedVersion);
      return { requestId: input.requestId, action: 'stop', status: 'accepted', nextVersion: 'version-' + versions.length };
    }
    if (path.endsWith('/node-power')) return { version: 'version-0', nodes: ['入口', '应用'].map(name => ({ id: name, name, canStop: true })) };
    return { items: [source], page: 1, pageSize: 20, total: 1 };
  });
  render(<TeachingInstanceBulk mode="range" taskId="task-a" classId="A" actions={['stop']} request={request as never} token="fixture" onClose={() => {}} onChanged={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: '选择节点' }));
  for (const name of ['入口', '应用']) fireEvent.click(await screen.findByRole('checkbox', { name: `选择 林同学 练习环境 / ${name}` }));
  fireEvent.click(screen.getByRole('button', { name: /核对所选对象/ }));
  fireEvent.click(screen.getByRole('button', { name: '确认节点停机' }));
  await waitFor(() => expect(screen.getAllByText('已受理')).toHaveLength(2));
  expect(versions).toEqual(['version-0', 'version-1']);
});

it('cancels only the appointment version shown in the task bulk preview', async () => {
  const source = { ...row, taskId: 'task-a' };
  const bodies: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    if (init.method === 'POST') { bodies.push(JSON.parse(String(init.body))); return Response.json({ status: 'cancelled' }); }
    return Response.json({ instances: [{ id: source.id, powerControl: { schedule: { id: 'appointment', revision: 4, status: 'scheduled', at: '2028-01-01T00:00:00Z' } } }], jobs: [] });
  }));
  render(<TeachingInstanceBulk mode="single" taskId="task-a" classId="A" actions={['cancel_schedule']}
    request={vi.fn().mockResolvedValue({ items: [source], total: 1, page: 1, pageSize: 20 })} token="fixture" onClose={() => {}} onChanged={() => {}} />);
  fireEvent.click(await screen.findByRole('checkbox', { name: '选择 林同学 练习环境' }));
  fireEvent.click(screen.getByRole('button', { name: /核对所选对象/ }));
  expect(bodies).toEqual([]);
  fireEvent.click(await screen.findByRole('button', { name: '确认取消预约' }));
  await screen.findByText('已取消预约');
  expect(bodies).toEqual([{ schedules: [{ instanceId: source.id, scheduleId: 'appointment', revision: 4 }] }]);
});
