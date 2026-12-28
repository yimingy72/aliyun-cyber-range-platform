import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TeachingInstanceBulk } from './teaching-instance-bulk';
import { TeachingInstancesScreen } from './teaching-instances-screen';

const state = vi.hoisted(() => ({ releaseClass: 'A', powerClass: '', readable: true }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(window.location.search) }));
vi.mock('./teaching-workspace-scope', async original => ({
  ...(await original<typeof import('./teaching-workspace-scope')>()),
  useTeachingWorkspaceScope: () => ({
    canLoad: true, writableWorkspace: true, source: `${state.readable}:${state.releaseClass}`,
    session: { token: 'test' }, workspace: { id: 'space' }, isPlatformAdmin: false,
    profile: {
      cloudWorkspaceId: 'space', rbacMode: 'enforce', modules: ['teaching'],
      permissionGrants: [
        { scopeType: 'workspace', scopeId: 'space', permissions: state.readable ? ['module.teaching.access', 'teaching.instance.read', 'teaching.task.read'] : [] },
        { scopeType: 'class', scopeId: state.releaseClass, permissions: ['teaching.instance.release'] },
        ...(state.powerClass ? [{ scopeType: 'class', scopeId: state.powerClass, permissions: ['teaching.instance.power'] }] : []),
      ],
    },
  }),
}));

const row = {
  id: 'inst1', name: '练习环境', status: 'running', classId: 'A', className: '一班', username: '林同学',
  questionName: '系统配置', taskName: '期中', version: '2026-11-19T00:00:00.000Z', round: 2,
  deadline: '2027-01-01T12:00:00.000Z', ip: '192.0.2.1', nodeCount: null, powerState: null,
  job: { type: 'create', status: 'succeeded', updatedAt: '2026-11-18T12:00:00.000Z' },
};
const list = (items: typeof row[]) => Response.json({ items, page: 1, pageSize: 20, total: items.length });
function parseApi(input: string) {
  const url = new URL(input, 'http://localhost');
  return { url, pathname: url.pathname.replace(/^\/api(?=\/|$)/, '') };
}

beforeEach(() => {
  state.readable = true; state.releaseClass = 'A'; state.powerClass = '';
  localStorage.clear(); sessionStorage.clear();
  window.history.replaceState(null, '', '/admin/teaching/instances');
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('TeachingInstancesScreen & TeachingInstanceBulk core invariants', () => {
  it('confirms release with exact expectedVersion and closes dialog on permission revoke', async () => {
    let released = false;
    const fetchMock = vi.fn(async (input: string, init: RequestInit) => {
      const { pathname } = parseApi(input);
      if (init.method === 'POST') {
        expect(pathname).toBe('/admin/teaching/instances/single/inst1/release');
        expect(JSON.parse(String(init.body))).toEqual({ expectedVersion: row.version });
        released = true;
        return Response.json({ status: 'pending_destroy', jobId: 'original' });
      }
      if (pathname.endsWith('/activity')) return Response.json({ nodes: [], jobs: { items: [], total: 0, page: 1, pageSize: 20 } });
      return list([released ? { ...row, status: 'pending_destroy' } : row]);
    });
    vi.stubGlobal('fetch', fetchMock);
    const { rerender } = render(<TeachingInstancesScreen mode="single" />);
    fireEvent.click(await screen.findByRole('button', { name: '回收' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认回收' }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1));

    state.readable = false;
    rerender(<TeachingInstancesScreen mode="single" />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('林同学')).toBeNull();
  });

  it('respects server reboot eligibility per host and reuses original reboot requestId after timeout', async () => {
    const commands: { expectedVersion: string; requestId: string }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit) => {
      const { pathname } = parseApi(input);
      if (pathname === '/admin/teaching/instances/single') return Response.json({ items: [{ ...row, canReboot: false }, { ...row, id: 'inst2', name: '获准主机', canReboot: true }], total: 2 });
      if (init.method === 'POST') {
        const command = JSON.parse(String(init.body));
        commands.push(command);
        if (commands.length === 1) throw new Error('请求超时。');
        return Response.json({ requestId: command.requestId, status: 'accepted' });
      }
      return Response.json({ message: '未找到' }, { status: 404 });
    }));
    render(<TeachingInstancesScreen mode="single" />);
    fireEvent.click(await screen.findByRole('button', { name: '练习环境' }));
    expect(screen.queryByRole('button', { name: '重启' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '关闭练习环境' }));

    fireEvent.click(screen.getByRole('button', { name: '获准主机' }));
    fireEvent.click(screen.getByRole('button', { name: '重启' }));
    await screen.findByText(/请求超时/);
    fireEvent.click(screen.getByRole('button', { name: '核对原请求' }));
    fireEvent.click(await screen.findByRole('button', { name: '重试原请求' }));
    await waitFor(() => expect(commands).toHaveLength(2));
    expect(commands[1]).toEqual(commands[0]);
  });

  it('excludes ineligible rows from bulk release and cancels exact previewed appointment version', async () => {
    window.history.replaceState(null, '', '/admin/teaching/instances?classId=A&taskId=task-a');
    const first = { ...row, taskId: 'task-a' };
    const busy = { ...first, id: 'busy', name: '开通中的环境', status: 'creating' };
    const submissions: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit) => {
      if (init.method === 'POST') {
        submissions.push(parseApi(input).pathname);
        return Response.json({ status: 'pending_destroy', jobId: 'j1' });
      }
      return list([first, busy]);
    }));
    render(<TeachingInstancesScreen mode="single" />);
    fireEvent.click(await screen.findByRole('button', { name: '批量操作' }));
    const dialog = within(await screen.findByRole('dialog', { name: '批量操作教学实例' }));
    fireEvent.click(await dialog.findByRole('checkbox', { name: '选择 林同学 练习环境' }));
    fireEvent.click(dialog.getByRole('checkbox', { name: '选择 林同学 开通中的环境' }));
    fireEvent.click(dialog.getByRole('button', { name: /下一步（已选/ }));
    fireEvent.click(dialog.getByRole('button', { name: '确认回收环境' }));
    await dialog.findByText('已跳过，状态不适用');
    expect(submissions).toEqual(['/admin/teaching/instances/single/inst1/release']);
    cleanup();

    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      if (init.method === 'POST') { bodies.push(JSON.parse(String(init.body))); return Response.json({ status: 'cancelled' }); }
      return Response.json({ instances: [{ id: first.id, powerControl: { schedule: { id: 'appointment', revision: 4, status: 'scheduled', at: '2028-01-01T00:00:00Z' } } }], jobs: [] });
    }));
    render(<TeachingInstanceBulk mode="single" taskId="task-a" classId="A" actions={['cancel_schedule']}
      request={vi.fn().mockResolvedValue({ items: [first], total: 1, page: 1, pageSize: 20 })} token="fixture" onClose={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择 林同学 练习环境' }));
    fireEvent.click(screen.getByRole('button', { name: /下一步（已选/ }));
    fireEvent.click(await screen.findByRole('button', { name: '确认取消预约' }));
    await screen.findByText('已取消预约');
    expect(bodies).toEqual([{ schedules: [{ instanceId: first.id, scheduleId: 'appointment', revision: 4 }] }]);
  });
});
