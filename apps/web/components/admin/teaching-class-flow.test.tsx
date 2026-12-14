import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminProfile } from '@/lib/admin-types';
import type { TeachingClass } from '@/lib/teaching-api';
import { AdminApiError } from '@/lib/admin-api';

const mocks = vi.hoisted(() => ({ page: vi.fn(), create: vi.fn(), candidates: vi.fn(), push: vi.fn(), detail: vi.fn(), remove: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock('./teaching-learners-screen', () => ({ TeachingLearnersScreen: ({ routeClassId, embedded }: { routeClassId?: string; embedded?: boolean }) => <p>学员范围 {routeClassId} {embedded ? '班内' : '全部'}</p> }));
vi.mock('./use-admin-session', () => ({ useAdminSession: () => ({ isReady: true, token: 'token', profile: { id: 'teacher' } }) }));
vi.mock('./cloud-workspace-provider', () => ({ useCloudWorkspace: () => ({ isReady: true, isSwitching: false, workspace: { id: 'space-a', isReadOnly: false }, profile: {
  id: 'teacher', rbacMode: 'enforce', permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['teaching.class.manage', 'teaching.class.read'] }],
} }) }));
vi.mock('@/lib/teaching-api', async importOriginal => ({ ...await importOriginal<typeof import('@/lib/teaching-api')>(),
  fetchTeachingClassPage: mocks.page, createTeachingClass: mocks.create, fetchTeachingCreateTeacherCandidates: mocks.candidates, fetchTeachingClass: mocks.detail,
  fetchTeachingTeacherCandidates: mocks.candidates,
  deleteTeachingClass: mocks.remove,
}));
import { TeachingClassesScreen } from './teaching-classes-screen';
import { TeachingClassDetailDialog } from './teaching-class-detail-dialog';
import { TeachingClassDetailScreen } from './teaching-class-detail-screen';

const classRow: TeachingClass = { id: 'class-a', name: '中文培训班', code: 'CLASS-A', expiresAt: '2099-12-31T10:00:00.000Z',
  createdByUserId: 'teacher', teacherIds: ['teacher'], teachers: [{ id: 'teacher', loginUsername: 'teacher', displayName: '任课老师', effective: true }],
  learnerCount: 23, cloudWorkspaceId: 'space-a', cloudWorkspace: null, workspaceBindingStatus: 'bound', lifecycleVersion: 2 };
const profile = { id: 'teacher', rbacMode: 'enforce', permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['teaching.class.manage', 'teaching.class.read'] }] } as AdminProfile;

beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear(); sessionStorage.clear(); window.history.replaceState({ marker: 'retained' }, '', '/admin/teaching/classes');
  mocks.page.mockImplementation(async (_base, _token, options) => ({ items: [classRow], total: 23, page: options.page, pageSize: options.pageSize }));
  mocks.candidates.mockResolvedValue([]); mocks.detail.mockResolvedValue(classRow);
});
afterEach(cleanup);

describe('R0.3 class workflow', () => {
  it('opens an old teachers link with its filtered class list and return destination', async () => {
    const returnTo = '/admin/teaching/classes?search=abc&page=2';
    render(<TeachingClassDetailScreen classId="class-a" initialTab="teachers" returnTo={returnTo} />);
    const sheet = await screen.findByRole('dialog', { name: '中文培训班 · 老师管理' });
    expect(sheet.getAttribute('data-slot')).toBe('dialog-content');
    expect(mocks.page.mock.calls[0][2]).toMatchObject({ search: 'abc', page: 2 });
    fireEvent.click(within(sheet).getByRole('button', { name: '关闭' }));
    expect(mocks.push).toHaveBeenCalledWith(returnTo);
  });

  it('returns a class opened from home to the same workbench view', async () => {
    render(<TeachingClassDetailScreen classId="class-a" returnTo="/admin/workbench?instanceView=current" />);
    expect(screen.getByRole('button', { name: '返回工作台' })).toBeTruthy();
    await screen.findByRole('heading', { name: '中文培训班 · 学员管理' });
    fireEvent.click(screen.getByRole('button', { name: '返回工作台' }));
    expect(mocks.push).toHaveBeenCalledWith('/admin/workbench?instanceView=current');
    expect(screen.queryByRole('button', { name: '返回班级列表' })).toBeNull();
  });

  it('sends URL filters and pagination to the service and links back to that list', async () => {
    localStorage.setItem('admin-page-size', '100');
    render(<TeachingClassesScreen initialQuery="search=中文&status=active&page=2&pageSize=20" />);
    const name = await screen.findByRole('link', { name: '中文培训班' });
    expect(mocks.page.mock.calls[0][2]).toMatchObject({ search: '中文', status: 'active', page: 2, pageSize: 20 });
    expect(mocks.page).toHaveBeenCalledTimes(1);
    const href = new URL(name.getAttribute('href')!, 'https://platform.test');
    expect(href.searchParams.get('returnTo')).toBe('/admin/teaching/classes?search=%E4%B8%AD%E6%96%87&status=active&page=2&pageSize=20');
    expect(window.history.state.marker).toBe('retained');
    expect(screen.queryByText('CLASS-A')).toBeNull();
    expect(screen.queryByLabelText('班级名称')).toBeNull();
    expect(new URL(screen.getByRole('link', { name: '学员管理' }).getAttribute('href')!, 'https://platform.test').searchParams.get('tab')).toBe('learners');
    expect(screen.getAllByRole('columnheader').map(header => header.textContent)).toEqual(['班级名称', '任课老师', '学员数', '到期时间', '状态', '操作']);
    expect([...screen.getByRole('table', { name: '班级' }).querySelectorAll('colgroup col')].map(col => (col as HTMLElement).style.width)).toEqual(['26%', '22%', '9%', '19%', '10%', '14%']);
    expect(screen.getByRole('columnheader', { name: '学员数' }).getAttribute('data-align')).toBe('left');
    expect(screen.getByRole('columnheader', { name: '到期时间' }).getAttribute('data-align')).toBe('left');
    const more = screen.getByRole('button', { name: '班级“中文培训班”的更多操作' });
    expect(more.textContent).toBe('');
    expect(screen.queryByRole('link', { name: '老师管理' })).toBeNull();
    fireEvent.keyDown(more, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '老师管理' }));
    const drawer = await screen.findByRole('dialog', { name: '中文培训班 · 老师管理' });
    expect(drawer.getAttribute('data-slot')).toBe('dialog-content');
    expect([...within(drawer).getByRole('table', { name: '任课老师' }).querySelectorAll('colgroup col')].map(col => (col as HTMLElement).style.width)).toEqual(['64%', '18%', '18%']);
    expect(await within(drawer).findByRole('button', { name: '解除绑定' })).toHaveProperty('disabled', true);
    fireEvent.click(within(drawer).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(document.activeElement).toBe(more));
    expect(window.location.search).toContain('page=2');
    expect(screen.getByRole('link', { name: '中文培训班' })).toBe(name);
  });

  it('recovers the same unknown creation after closing and reopening the form', async () => {
    mocks.create.mockRejectedValueOnce(new Error('请求超时，结果未知。')).mockResolvedValueOnce(classRow);
    render(<TeachingClassesScreen />);
    await screen.findByRole('link', { name: '中文培训班' });
    fireEvent.click(screen.getByRole('button', { name: '创建班级' }));
    let dialog = within(screen.getByRole('dialog'));
    fireEvent.change(dialog.getByLabelText('班级名称'), { target: { value: '待确认班级' } });
    fireEvent.change(dialog.getByLabelText('班级到期时间'), { target: { value: '2099-12-31 10:00' } });
    fireEvent.click(dialog.getByRole('button', { name: '创建班级' }));
    await dialog.findByText('请求超时，结果未知。');
    const first = mocks.create.mock.calls[0];
    expect((dialog.getByLabelText('班级名称') as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(dialog.getByRole('button', { name: '取消' }));
    fireEvent.click(screen.getByRole('button', { name: '创建班级' }));
    dialog = within(screen.getByRole('dialog'));
    expect((dialog.getByLabelText('班级名称') as HTMLInputElement).value).toBe('待确认班级');
    fireEvent.click(dialog.getByRole('button', { name: '恢复本次创建' }));
    await waitFor(() => expect(mocks.push).toHaveBeenCalled());
    expect(mocks.create.mock.calls[1][4].operationId).toBe(first[4].operationId);
    expect(mocks.create.mock.calls[1].slice(2, 4)).toEqual(first.slice(2, 4));
    expect(sessionStorage.getItem('teaching-class-create:teacher:space-a')).toBeNull();
  });

  it('waits for the directory before showing the saved 100-row page size', async () => {
    localStorage.setItem('admin-page-size', '100');
    let finish!: (value: unknown) => void;
    mocks.page.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    render(<TeachingClassesScreen />);
    await waitFor(() => expect(mocks.page).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('status', { name: '正在加载班级' })).toBeTruthy();
    expect(screen.queryByRole('group', { name: '班级分页' })).toBeNull();
    expect(screen.queryByText(/条\/页/)).toBeNull();
    await act(async () => finish({ items: [classRow], total: 107, page: 1, pageSize: 100 }));
    expect(screen.getByText('100 条/页')).toBeTruthy();
    expect(screen.getByRole('link', { name: '下一页' })).toBeTruthy();
  });

  it('keeps a requested next page while the prior page is being replaced', async () => {
    render(<TeachingClassesScreen />);
    await screen.findByRole('link', { name: '中文培训班' });
    fireEvent.click(screen.getByRole('link', { name: '下一页' }));
    await waitFor(() => expect(mocks.page.mock.calls.at(-1)![2].page).toBe(2));
    await waitFor(() => expect(screen.getByRole('link', { name: '第 2 页' }).getAttribute('aria-current')).toBe('page'));
    expect(window.location.search).toContain('page=2');
  });

  it.each([503, 403])('keeps one content-area error and clears old class actions through a retry after %s', async status => {
    render(<TeachingClassesScreen />);
    await screen.findByRole('link', { name: '中文培训班' });
    const header = screen.getByRole('columnheader', { name: '班级名称' });
    const search = screen.getByRole('searchbox', { name: '搜索班级' });
    const message = status === 403 ? '当前班级访问权限已撤销。' : '班级服务暂时不可用。';
    mocks.page.mockRejectedValueOnce(new AdminApiError(status, message));
    mocks.remove.mockResolvedValueOnce({});
    fireEvent.keyDown(screen.getByRole('button', { name: '班级“中文培训班”的更多操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除班级' }));
    expect(screen.getByRole('dialog', { name: '删除班级' }).textContent).toContain('本班进行中的作答将中断，学员账号、答卷和历史成绩保留');
    fireEvent.click(within(screen.getByRole('dialog', { name: '删除班级' })).getByRole('button', { name: '删除班级' }));
    const error = await screen.findByText(message);
    expect(screen.getAllByText(message)).toHaveLength(1);
    expect(error.closest('tbody')).toBeTruthy();
    expect(screen.getByText('总数暂不可用')).toBeTruthy();
    expect(screen.queryByText(/共 0 条/)).toBeNull();
    expect(screen.queryByRole('button', { name: '跳转' })).toBeNull();
    expect(screen.getByRole('columnheader', { name: '班级名称' })).toBe(header);
    expect(screen.getByRole('searchbox', { name: '搜索班级' })).toBe(search);
    expect(screen.queryByRole('link', { name: '中文培训班' })).toBeNull();
    expect(screen.queryByRole('link', { name: '学员管理' })).toBeNull();
    expect(screen.queryByRole('button', { name: '班级“中文培训班”的更多操作' })).toBeNull();
    let finish!: (value: { items: TeachingClass[]; total: number; page: number; pageSize: number }) => void;
    mocks.page.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: '重试加载' }));
    await waitFor(() => expect(mocks.page).toHaveBeenCalledTimes(3));
    expect(screen.queryByRole('group', { name: '班级分页' })).toBeNull();
    expect(screen.queryByText(/共 0 条/)).toBeNull();
    expect(screen.queryByRole('link', { name: '中文培训班' })).toBeNull();
    expect(screen.queryByRole('link', { name: '学员管理' })).toBeNull();
    expect(screen.getByRole('columnheader', { name: '班级名称' })).toBe(header);
    await act(async () => finish({ items: [classRow], total: 1, page: 1, pageSize: 20 }));
    await screen.findByRole('link', { name: '中文培训班' });
  });

  it('opens only the fixed-class learner list and edits from the class menu', async () => {
    const roster = render(<TeachingClassDetailDialog presentation="page" initiallyLoaded classRow={classRow} profile={profile} token="token" workspaceId="space-a" isPlatformAdmin={false} writable onClose={vi.fn()} onChanged={vi.fn()} onNotice={vi.fn()} />);
    expect(screen.getByText('学员范围 class-a 班内')).toBeTruthy();
    expect(screen.getByText(/^班级到期时间 2099-12-31/)).toBeTruthy();
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.queryByLabelText('班级概况')).toBeNull();
    expect(screen.queryByRole('button', { name: '编辑班级' })).toBeNull();
    roster.unmount();
    render(<TeachingClassesScreen />);
    fireEvent.keyDown(await screen.findByRole('button', { name: '班级“中文培训班”的更多操作' }), { key: 'Enter' });
    expect(screen.queryByRole('menuitem', { name: '解除我的绑定' })).toBeNull();
    fireEvent.click(await screen.findByRole('menuitem', { name: '编辑' }));
    await waitFor(() => expect(screen.getByLabelText('修改班级到期时间')).toHaveProperty('disabled', false));
    expect(screen.queryByRole('table', { name: '任课老师' })).toBeNull();
    fireEvent.change(screen.getByLabelText('修改班级到期时间'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.getByRole('dialog', { name: '放弃未保存的修改' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
    expect(screen.getByRole('dialog', { name: '编辑班级' })).toBeTruthy();
    expect(mocks.detail).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 404])('clears former teachers and actions after a refreshed class GET returns %s', async status => {
    const row = { ...classRow, teachers: [{ ...classRow.teachers![0], displayName: '已解除绑定的原班老师' }] };
    mocks.detail.mockResolvedValueOnce(row).mockRejectedValueOnce(new AdminApiError(status, '当前班级已失去访问权限。'));
    const props = { presentation: 'page' as const, initialTab: 'teachers' as const, classRow: { ...row, name: '初始班级' }, profile, workspaceId: 'space-a',
      isPlatformAdmin: false, writable: true, onClose: vi.fn(), onChanged: vi.fn(), onNotice: vi.fn() };
    const view = render(<TeachingClassDetailDialog {...props} token="first-session" />);
    await screen.findByRole('heading', { name: '中文培训班 · 老师管理' });
    view.rerender(<TeachingClassDetailDialog {...props} token="refreshed-session" />);
    await screen.findByText('当前班级已失去访问权限。');
    expect(screen.queryByText('已解除绑定的原班老师')).toBeNull();
    expect(screen.queryByLabelText('班级概况')).toBeNull();
    expect(screen.queryByRole('button', { name: '绑定老师' })).toBeNull();
    expect(screen.queryByRole('button', { name: '解除我的绑定' })).toBeNull();
    expect(screen.queryByRole('button', { name: '编辑班级' })).toBeNull();
    expect(screen.getByRole('button', { name: '返回班级列表' })).toBeTruthy();
    let restore!: (value: TeachingClass) => void;
    mocks.detail.mockReturnValueOnce(new Promise(resolve => { restore = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
    expect(screen.getByText('正在重新核验班级访问权限…')).toBeTruthy();
    expect(screen.queryByLabelText('班级概况')).toBeNull();
    expect(screen.queryByRole('button', { name: '编辑班级' })).toBeNull();
    restore(row);
    await screen.findByText('已解除绑定的原班老师');
    expect(screen.getByRole('button', { name: '解除绑定' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('combobox', { name: '共管老师' })).toHaveProperty('disabled', false);
  });
});
