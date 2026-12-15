import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminProfile, CloudWorkspaceView } from '@/lib/admin-types';
import { AdminApiError } from '@/lib/admin-api';
import type { ManagedLearner, TeachingClass } from '@/lib/teaching-api';

const mocks = vi.hoisted(() => ({ classes: vi.fn(), learners: vi.fn(), teachers: vi.fn(), create: vi.fn(), createLearner: vi.fn(),
  lookup: vi.fn(), add: vi.fn(), push: vi.fn(), preview: vi.fn(), confirm: vi.fn(),
  routeListeners: new Set<() => void>(),
  state: { workspace: null as CloudWorkspaceView | null, profile: null as AdminProfile | null, switching: false, sessionIdentity: null as string | null } }));
vi.mock('next/navigation', async () => {
  const { useSyncExternalStore } = await import('react');
  const subscribe = (listener: () => void) => {
    mocks.routeListeners.add(listener);
    window.addEventListener('popstate', listener);
    return () => {
      mocks.routeListeners.delete(listener);
      window.removeEventListener('popstate', listener);
    };
  };
  const snapshot = () => `${window.location.pathname}${window.location.search}`;
  return {
    usePathname: () => useSyncExternalStore(subscribe, snapshot).split('?')[0],
    useSearchParams: () => new URLSearchParams(useSyncExternalStore(subscribe, snapshot).split('?')[1] ?? ''),
    useRouter: () => ({ replace: (path: string) => { window.history.replaceState(null, '', path); window.dispatchEvent(new PopStateEvent('popstate')); }, push: mocks.push }),
  };
});
vi.mock('./use-admin-session', () => ({ useAdminSession: () => ({ isReady: true, token: 'teacher-token',
  profile: mocks.state.profile ? { ...mocks.state.profile, id: mocks.state.sessionIdentity ?? mocks.state.profile.id } : null, isAdmin: mocks.state.profile?.role === 'admin' }) }));
vi.mock('./cloud-workspace-provider', () => ({ useCloudWorkspace: () => ({ isReady: true, isSwitching: mocks.state.switching,
  workspace: mocks.state.workspace, profile: mocks.state.profile }), cloudProviderLabel: () => '阿里云' }));
vi.mock('@/lib/teaching-api', async importOriginal => ({ ...await importOriginal<typeof import('@/lib/teaching-api')>(),
  fetchTeachingTeacherAccounts: mocks.teachers,
  fetchTeachingClasses: mocks.classes, fetchTeachingCreateTeacherCandidates: async () => [{ id: 'responsible-teacher', loginUsername: 'wang', displayName: '负责老师' }], fetchTeachingClassPage: async (...args: Parameters<typeof import('@/lib/teaching-api').fetchTeachingClassPage>) => { const items = await mocks.classes(...args); return { items, total: items.length, page: args[2]?.page ?? 1, pageSize: args[2]?.pageSize ?? 20 }; },
  fetchManagedLearnerPage: async (...args: Parameters<typeof import('@/lib/teaching-api').fetchManagedLearnerPage>) => {
    const result = await mocks.learners(...args);
    return Array.isArray(result) ? { items: result, total: result.length, page: args[2]?.page ?? 1, pageSize: args[2]?.pageSize ?? 20 } : result;
  }, createTeachingClass: mocks.create, createTeachingLearner: mocks.createLearner,
  lookupLearner: mocks.lookup, addLearnerToClass: mocks.add,
  previewSingleClassImport: mocks.preview, confirmAccountImport: mocks.confirm }));

import { TeachingClassesScreen } from './teaching-classes-screen';
import { TeachingTeachersScreen } from './teaching-teachers-screen';
import { TeachingLearnersScreen } from './teaching-learners-screen';
import { TeachingImportScreen } from './teaching-import-screen';
import TeachingLearnersPage from '../../app/admin/teaching/learners/page';

const spaceA: CloudWorkspaceView = { id: 'space-a', displayName: '教学空间 A', provider: 'alibaba_cloud', accountUid: 'a',
  isReadOnly: false, activeCloudAccountContextId: null, contexts: [], capabilities: { provisioning: false, imageImport: false, billingSync: false } };
const spaceB = { ...spaceA, id: 'space-b', displayName: '教学空间 B' };
const admin: AdminProfile = { id: 'admin', username: 'admin', role: 'admin', rbacMode: 'enforce', isPlatformManager: true,
  modules: ['teaching'], permissionGrants: [], workspaceOptional: true };
const preview = { templateVersion: 1, class: { id: 'class-space-a', name: '班级 space-a', code: 'CODE-space-a', expiresAt: '2099-12-31T10:00:00.000Z', lifecycleVersion: 1 },
  summary: { total: 1, create: 1, conflict: 0, skip: 0 },
  rows: [{ lineNumber: 2, username: 'old-learner', passwordSource: 'random', action: 'create', issues: [] }] };
const confirmation = { batchId: 'batch-a', rows: [], credentials: [{ username: 'old-learner', temporaryPassword: 'secret-A',
  classId: 'class-space-a', classCode: 'CODE-space-a', className: '班级 space-a', userId: 'learner-stable-a' }] };
const learner = { id: 'learner-a', username: 'existing-A', displayName: null, studentNo: '001' };

function classFor(space: CloudWorkspaceView): TeachingClass {
  return { id: `class-${space.id}`, name: `班级 ${space.id}`, createdByUserId: 'teacher', teacherIds: ['admin'], learnerCount: 0,
    code: `CODE-${space.id}`, expiresAt: '2099-12-31T10:00:00.000Z', lifecycleVersion: 1,
    cloudWorkspaceId: space.id, cloudWorkspace: { id: space.id, displayName: space.displayName, provider: space.provider }, workspaceBindingStatus: 'bound' };
}
const pendingClass: TeachingClass = { ...classFor(spaceA), id: 'old-class', name: '待确认旧班', cloudWorkspaceId: null, cloudWorkspace: null, workspaceBindingStatus: 'pending' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

class ControlledReader {
  static readers: ControlledReader[] = [];
  result: string | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  abort = vi.fn();
  readAsDataURL = vi.fn();
  constructor() { ControlledReader.readers.push(this); }
  finish(value = 'data:text/csv;base64,ZmlsZQ==') { this.result = value; this.onload?.(); }
}

function chooseFile(name = 'learners.csv') {
  fireEvent.change(screen.getByLabelText('导入学员文件'), { target: { files: [new File(['username,classId'], name, { type: 'text/csv' })] } });
  return ControlledReader.readers.at(-1)!;
}

async function selectClass(label = '按班级筛选') {
  const select = await screen.findByRole('combobox', { name: label });
  await waitFor(() => expect((select as HTMLButtonElement).disabled).toBe(false));
  fireEvent.keyDown(select, { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name: '班级 space-a' }));
}

async function openClassCreate(adminCreates = true) {
  fireEvent.click(screen.getByRole('button', { name: '创建班级' }));
  const dialog = within(screen.getByRole('dialog'));
  if (adminCreates) {
    await waitFor(() => expect(dialog.queryByText('正在查找老师…')).toBeNull());
    fireEvent.keyDown(dialog.getByRole('combobox', { name: '创建班级协作老师' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: '负责老师（wang）' }));
    fireEvent.click(dialog.getByRole('button', { name: '添加' }));
  }
  return dialog;
}

async function previewFile() {
  act(() => chooseFile().finish());
  fireEvent.click(screen.getByRole('button', { name: '预检导入' }));
  await screen.findByText('old-learner');
}

beforeEach(() => {
  vi.clearAllMocks(); sessionStorage.clear(); ControlledReader.readers = []; window.history.replaceState(null, '', '/admin/teaching/learners');
  // Next's App Router publishes native history writes to useSearchParams subscribers.
  const replaceState = window.history.replaceState.bind(window.history);
  vi.spyOn(window.history, 'replaceState').mockImplementation((state, title, url) => {
    replaceState(state, title, url);
    for (const listener of mocks.routeListeners) listener();
  });
  mocks.state.workspace = spaceA; mocks.state.profile = admin; mocks.state.switching = false; mocks.state.sessionIdentity = null;
  mocks.classes.mockImplementation(async (_base, _token, options) => options.scope === 'all' ? [classFor(spaceA), classFor(spaceB), pendingClass]
    : [classFor(options.workspaceId === spaceB.id ? spaceB : spaceA)]);
  mocks.learners.mockResolvedValue([]); mocks.create.mockResolvedValue(classFor(spaceA));
  mocks.lookup.mockResolvedValue(learner); mocks.add.mockResolvedValue({ added: true });
  mocks.preview.mockResolvedValue(preview); mocks.confirm.mockResolvedValue(confirmation);
  mocks.createLearner.mockResolvedValue({ id: 'new-operation', state: 'completed', message: '学员已创建',
    allowedActions: { retry: false, reconcile: false, claimCredential: false } });
  vi.stubGlobal('FileReader', ControlledReader);
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: () => undefined });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => undefined });
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); delete document.documentElement.dataset.platformTheme; });

describe('teaching workspace isolation in real React screens', () => {
  it('includes the first class in the complete teacher class popover', async () => {
    mocks.state.profile = admin;
    const classes = Array.from({ length: 4 }, (_, index) => ({ id: `class-${index}`, name: `软件工程实践${index + 1}班` }));
    mocks.teachers.mockResolvedValueOnce({ items: [{ id: 'teacher', username: 'wang', displayName: '王老师', classes, status: 'active', version: 1, pending: false, operationId: null, actions: { edit: true, reset: true, disable: true, enable: false } }],
      pending: [], total: 1, page: 1, pageSize: 20 });
    render(<TeachingTeachersScreen />);
    fireEvent.click(await screen.findByRole('button', { name: '管理王老师负责的全部 4 个班级' }));
    const popover = within(await screen.findByRole('dialog', { name: '王老师的负责班级管理' }));
    for (const item of classes) {
      expect(popover.getByRole('link', { name: item.name })).toBeTruthy();
    }
    expect(popover.getByRole('link', { name: classes[0].name }).getAttribute('href')).toContain('/classes/class-0?');
  });

  it('returns a cancelled class form to the authorized workbench date and view', async () => {
    mocks.state.profile = { ...admin, id: 'teacher', role: 'user', isPlatformManager: false, cloudWorkspaceId: spaceA.id,
      modules: ['workbench', 'teaching'], permissionGrants: [{ scopeType: 'workspace', scopeId: spaceA.id,
        permissions: ['module.workbench.access', 'module.teaching.access', 'teaching.class.read', 'teaching.class.manage'] }] };
    const target = '/admin/workbench?instanceView=current&date=2026-11-25';
    window.history.replaceState(null, '', `/admin/teaching/classes?${new URLSearchParams({ action: 'create', returnTo: target })}`);
    render(<TeachingClassesScreen initialQuery={window.location.search} />);
    const panel = within(await screen.findByRole('dialog', { name: '创建班级' }));
    fireEvent.click(panel.getByRole('button', { name: '取消' }));
    expect(window.location.pathname + window.location.search).toBe(target);
  });

  it.each([false, true])('opens the class deep link once after scope verification for teaching administrator %s', async workspaceWide => {
    mocks.state.profile = { ...admin, id: 'teacher', role: 'user', isPlatformManager: false, cloudWorkspaceId: spaceA.id,
      permissionGrants: [{ scopeType: 'workspace', scopeId: spaceA.id, permissions: ['teaching.class.read', 'teaching.class.manage',
        ...(workspaceWide ? ['teaching.class.scope_all'] : [])] }] };
    mocks.state.switching = true;
    window.history.replaceState({ retained: true }, '', '/admin/teaching/classes?action=create');
    const view = render(<TeachingClassesScreen initialQuery="action=create" />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.location.search).toBe('?action=create');
    mocks.state.switching = false;
    view.rerender(<TeachingClassesScreen initialQuery="action=create" />);
    const dialog = within(await screen.findByRole('dialog', { name: '创建班级' }));
    expect(dialog.queryByText('你将自动成为任课老师。')).toBeNull();
    expect(dialog.queryByText(/本地时区|Asia\/Shanghai/)).toBeNull();
    expect(window.location.search).not.toContain('action');
    expect(window.history.state.retained).toBe(true);
    expect(mocks.create).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    view.unmount();
    render(<TeachingClassesScreen initialQuery={window.location.search} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('consumes a read-only class create link without creating a class', async () => {
    mocks.state.workspace = { ...spaceA, isReadOnly: true };
    window.history.replaceState(null, '', '/admin/teaching/classes?action=create');
    render(<TeachingClassesScreen initialQuery="action=create" />);
    await screen.findByText('班级 space-a');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.location.search).not.toContain('action');
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('creates in the routed class with the fixed URL filter', async () => {
    const target = classFor(spaceA);
    mocks.classes.mockResolvedValue([{ ...target, id: 'old-class', name: '旧班' }, target]);
    const oldUrl = window.location.href;
    window.history.replaceState(null, '', `/admin/teaching/learners?classId=${target.id}`);
    try {
      render(<TeachingLearnersPage />);
      await waitFor(() => expect((screen.getByRole('button', { name: '创建学员' }) as HTMLButtonElement).disabled).toBe(false));
      expect(screen.getByRole('combobox', { name: '按班级筛选' }).textContent).toBe(target.name);
      fireEvent.click(screen.getByRole('button', { name: '创建学员' }));
      const dialog = within(await screen.findByRole('dialog'));
      expect(dialog.getByRole('combobox', { name: '新学员所属班级' }).textContent).toContain(target.name);
      fireEvent.change(dialog.getByLabelText('新学员用户名'), { target: { value: 'route-student' } });
      fireEvent.click(dialog.getByRole('button', { name: '创建学员' }));
      await waitFor(() => expect(mocks.createLearner).toHaveBeenCalledWith(expect.any(String), 'teacher-token', target.id,
        expect.objectContaining({ username: 'route-student', expectedVersion: target.lifecycleVersion }), expect.objectContaining({ workspaceId: spaceA.id })));
      await dialog.findByText('学员已创建');
    } finally {
      window.history.replaceState(null, '', oldUrl);
    }
  });

  it('keeps manual filtering on the same route and syncs creation when the query changes', async () => {
    const classA = classFor(spaceA);
    const classB = { ...classA, id: 'class-b', name: '目标二班', code: 'CLASS-B' };
    mocks.classes.mockResolvedValue([classA, classB]);
    window.history.replaceState(null, '', `/admin/teaching/learners?classId=${classA.id}`);
    const view = render(<TeachingLearnersPage />);
    await waitFor(() => expect((screen.getByRole('button', { name: '创建学员' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.keyDown(screen.getByRole('combobox', { name: '按班级筛选' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: '所有班级' }));
    view.rerender(<TeachingLearnersPage />);
    expect(screen.getByRole('combobox', { name: '按班级筛选' }).textContent).toBe('所有班级');
    fireEvent.click(screen.getByRole('button', { name: '创建学员' }));
    await screen.findByRole('dialog');
    act(() => { window.history.replaceState(null, '', `/admin/teaching/learners?classId=${classB.id}`); window.dispatchEvent(new PopStateEvent('popstate')); });
    view.rerender(<TeachingLearnersPage />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('combobox', { name: '按班级筛选' }).textContent).toBe(classB.name);
    fireEvent.click(screen.getByRole('button', { name: '创建学员' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByRole('combobox', { name: '新学员所属班级' }).textContent).toContain(classB.name);
    fireEvent.change(dialog.getByLabelText('新学员用户名'), { target: { value: 'class-b-student' } });
    fireEvent.click(dialog.getByRole('button', { name: '创建学员' }));
    await waitFor(() => expect(mocks.createLearner.mock.calls[0][2]).toBe(classB.id));
    await dialog.findByText('学员已创建');
    fireEvent.click(dialog.getByRole('button', { name: '关闭' }));
    act(() => { window.history.replaceState(null, '', '/admin/teaching/learners'); window.dispatchEvent(new PopStateEvent('popstate')); });
    view.rerender(<TeachingLearnersPage />);
    expect(screen.getByRole('combobox', { name: '按班级筛选' }).textContent).toBe('所有班级');
  });

  it('defaults an unfiltered route to all classes and allows selecting the creation class', async () => {
    const classA = classFor(spaceA);
    const classB = { ...classA, id: 'class-b', name: '目标二班', code: 'CLASS-B' };
    mocks.classes.mockResolvedValue([classA, classB]);
    render(<TeachingLearnersPage />);
    await waitFor(() => expect((screen.getByRole('button', { name: '创建学员' }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByRole('combobox', { name: '按班级筛选' }).textContent).toBe('所有班级');
    fireEvent.keyDown(screen.getByRole('combobox', { name: '按班级筛选' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: classB.name }));
    fireEvent.click(screen.getByRole('button', { name: '创建学员' }));
    expect((await screen.findByRole('combobox', { name: '新学员所属班级' })).textContent).toContain(classB.name);
  });

  it('sends account status, current class and username filters to the paged service', async () => {
    render(<TeachingLearnersScreen />);
    await waitFor(() => expect(mocks.learners).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(screen.getByRole('combobox', { name: '学员账号状态' }), { key: 'ArrowDown' });
    expect((await screen.findAllByRole('option')).map(option => option.textContent)).toEqual(['所有状态', '有效', '已停用']);
    fireEvent.click(screen.getByRole('option', { name: '已停用' }));
    await waitFor(() => expect(mocks.learners.mock.calls.at(-1)![2]).toMatchObject({ status: 'disabled', page: 1, pageSize: 20 }));
    await selectClass();
    fireEvent.change(screen.getByLabelText('搜索学员'), { target: { value: '中文学员' } });
    fireEvent.submit(screen.getByRole('search', { name: '按用户名搜索' }));
    await waitFor(() => expect(mocks.learners.mock.calls.at(-1)![2]).toMatchObject({ search: '中文学员', classId: classFor(spaceA).id, status: 'disabled' }));
    expect(screen.queryByText('学号')).toBeNull();
    expect(window.location.search).toContain('status=disabled');
    fireEvent.keyDown(screen.getByRole('combobox', { name: '学员账号状态' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: '所有状态' }));
    await waitFor(() => expect(mocks.learners.mock.calls.at(-1)![2]).toMatchObject({ search: '中文学员', classId: classFor(spaceA).id, status: undefined }));
    expect(new URLSearchParams(window.location.search).has('status')).toBe(false);
  });

  it('requires an explicit future class expiry before enabling creation', async () => {
    render(<TeachingClassesScreen />); await screen.findByText('班级 space-a');
    const dialog = await openClassCreate();
    fireEvent.change(screen.getByLabelText('班级名称'), { target: { value: '新班级' } });
    const create = dialog.getByRole('button', { name: '创建班级' }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('班级到期时间'), { target: { value: '2000-01-01 10:00' } });
    expect(create.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('班级到期时间'), { target: { value: '2099-12-31 10:00' } });
    expect(create.disabled).toBe(false);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('clears class forms immediately and aborts the old list when switching starts', async () => {
    const old = deferred<TeachingClass[]>(); mocks.classes.mockReturnValueOnce(old.promise);
    const view = render(<TeachingClassesScreen />);
    await openClassCreate();
    fireEvent.change(screen.getByLabelText('班级名称'), { target: { value: 'A 的未提交班级' } });
    fireEvent.change(screen.getByLabelText('班级到期时间'), { target: { value: '2099-12-31 10:00' } });
      const signal = mocks.classes.mock.calls[0][2].signal as AbortSignal;
    mocks.state.switching = true; view.rerender(<TeachingClassesScreen />);
    expect(signal.aborted).toBe(true);
    expect(screen.queryByLabelText('班级名称')).toBeNull();
    expect(screen.queryByLabelText('班级到期时间')).toBeNull();
    expect(screen.queryByLabelText('老师账号 ID')).toBeNull();
    expect(mocks.classes).toHaveBeenCalledTimes(1);
    mocks.state.workspace = spaceB; mocks.state.switching = false; mocks.state.sessionIdentity = null; view.rerender(<TeachingClassesScreen />);
    await screen.findByText('班级 space-b');
    await act(async () => old.resolve([{ ...classFor(spaceA), name: '旧空间私有班' }]));
    expect(screen.queryByText('旧空间私有班')).toBeNull();
    expect(mocks.classes.mock.calls[1][2]).toMatchObject({ workspaceId: 'space-b', scope: 'current' });
  });

  it.each(['resolve', 'reject'] as const)('ignores a late class creation %s and keeps its submitting workspace', async outcome => {
    const old = deferred<TeachingClass>(); mocks.create.mockReturnValueOnce(old.promise);
    const view = render(<TeachingClassesScreen />);
    await screen.findByText('班级 space-a');
    const dialog = await openClassCreate();
    fireEvent.change(screen.getByLabelText('班级名称'), { target: { value: 'A-new' } });
    fireEvent.change(screen.getByLabelText('班级到期时间'), { target: { value: '2099-12-31 10:00' } });
    fireEvent.click(dialog.getByRole('button', { name: '创建班级' }));
    expect(mocks.create.mock.calls[0][3]).toBe(new Date('2099-12-31T10:00').toISOString());
    expect(mocks.create.mock.calls[0][4]).toMatchObject({ workspaceId: 'space-a', teacherIds: ['responsible-teacher'], operationId: expect.any(String) });
    const signal = mocks.create.mock.calls[0][4].signal as AbortSignal;
    mocks.state.workspace = spaceB; view.rerender(<TeachingClassesScreen />);
    expect(signal.aborted).toBe(true);
    await screen.findByText('班级 space-b');
    await act(async () => outcome === 'resolve' ? old.resolve(classFor(spaceA)) : old.reject(new Error('A 的创建失败')));
    expect(screen.queryByText('班级已创建。')).toBeNull();
    expect(screen.queryByText('A 的创建失败')).toBeNull();
    expect(mocks.classes).toHaveBeenCalledTimes(2);
  });

  it('keeps the administrator roster in its selected account even with an old global query', async () => {
    window.history.replaceState(null, '', '/admin/teaching/classes?scope=all');
    render(<TeachingClassesScreen />);
    await screen.findByText('班级 space-a');
    expect(mocks.classes.mock.calls.every(call => call[2].scope === 'current' && call[2].workspaceId === spaceA.id)).toBe(true);
    expect(screen.queryByText('教学空间 A')).toBeNull();
    expect(screen.queryByRole('button', { name: '查看所有空间' })).toBeNull();
    expect(screen.queryByRole('button', { name: '确认空间归属' })).toBeNull();
    expect(screen.queryByText('班级 space-b')).toBeNull();
    expect(screen.queryByText('待确认旧班')).toBeNull();
  });

  it('does not combine A-write grants with B-read grants to enable writes', async () => {
    mocks.state.workspace = spaceB;
    mocks.state.profile = { ...admin, role: 'user', isPlatformManager: false, permissionGrants: [
      { scopeType: 'workspace', scopeId: 'space-a', permissions: ['teaching.class.manage', 'iam.user.create_learner'] },
      { scopeType: 'workspace', scopeId: 'space-b', permissions: ['teaching.class.read'] },
    ] };
    render(<><TeachingClassesScreen /><TeachingLearnersScreen /></>);
    await screen.findByText('班级 space-b');
    expect(screen.queryByRole('button', { name: '查看所有空间' })).toBeNull();
    expect((screen.getByRole('button', { name: '创建班级' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '导入学员' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(screen.getByRole('button', { name: /班级.*更多操作/ }), { key: 'Enter' });
    expect(await screen.findByRole('menuitem', { name: '老师管理' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: '编辑' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '删除班级' })).toBeNull();
  });

  it('leaves the teaching frame accessible without making unscoped requests when no workspace is available', () => {
    mocks.state.workspace = null;
    render(<><TeachingClassesScreen /><TeachingLearnersScreen /></>);
    expect(screen.getByRole('heading', { name: '班级管理' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '学员管理' })).toBeTruthy();
    expect(mocks.classes).not.toHaveBeenCalled(); expect(mocks.learners).not.toHaveBeenCalled();
  });

  it('keeps read-only classes visible and blocks creation, ownership confirmation and import', async () => {
    mocks.state.workspace = { ...spaceA, isReadOnly: true };
    render(<><TeachingClassesScreen /><TeachingLearnersScreen /></>);
    await within(screen.getByRole('table', { name: '班级' })).findByText('班级 space-a');
    expect((screen.getByRole('button', { name: '创建班级' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '导入学员' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '创建学员' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText('教学空间 A')).toBeNull();
    expect(screen.queryByRole('button', { name: '确认空间归属' })).toBeNull();
  });

  it.each(['cel', 'data-dense'])('keeps teacher lists fixed without displaying space controls or metadata in %s', async theme => {
    document.documentElement.dataset.platformTheme = theme;
    mocks.state.profile = { ...admin, id: 'teacher', username: 'teacher', role: 'user', isPlatformManager: false,
      cloudWorkspaceId: 'space-a', permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a',
        permissions: ['teaching.class.read', 'teaching.class.manage', 'iam.user.create_learner'] }] };
    mocks.learners.mockResolvedValue([{ ...learner, classes: [classFor(spaceA)] }]);
    render(<><TeachingClassesScreen /><TeachingLearnersScreen /></>);
    await within(screen.getByRole('table', { name: '班级' })).findByText('班级 space-a');
    await within(screen.getByRole('table', { name: '学员列表' })).findAllByText('existing-A');
    expect(screen.queryByLabelText('教学数据空间')).toBeNull();
    expect(screen.queryByText('所属空间')).toBeNull();
    expect(screen.queryByText('班级与空间归属')).toBeNull();
    expect(screen.queryByText('教学空间 A')).toBeNull();
    expect(screen.queryByText('space-a', { exact: true })).toBeNull();
    expect(screen.queryByText(/创建到/)).toBeNull();
    expect(screen.queryByRole('button', { name: '查看所有空间' })).toBeNull();
    expect(screen.queryByRole('button', { name: '确认空间归属' })).toBeNull();
    expect(mocks.classes.mock.calls.every(call => call[2].workspaceId === 'space-a' && call[2].scope === 'current')).toBe(true);
    expect(mocks.learners.mock.calls[0][2]).toMatchObject({ workspaceId: 'space-a', scope: 'current' });
    const dialog = await openClassCreate(false);
    fireEvent.change(screen.getByLabelText('班级名称'), { target: { value: '教师新班' } });
    fireEvent.change(screen.getByLabelText('班级到期时间'), { target: { value: '2099-12-31 10:00' } });
    fireEvent.click(dialog.getByRole('button', { name: '创建班级' }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledWith(expect.any(String), 'teacher-token', '教师新班', new Date('2099-12-31T10:00').toISOString(), expect.objectContaining({ workspaceId: 'space-a', teacherIds: [], operationId: expect.any(String) })));
  });

  it('replaces a teacher’s missing account context and workspace API errors with administrator contact guidance', async () => {
    mocks.state.profile = { ...admin, role: 'user', isPlatformManager: false }; mocks.state.workspace = null;
    const view = render(<><TeachingClassesScreen /><TeachingLearnersScreen /></>);
    expect(screen.getAllByText('账号尚未配置')).toHaveLength(2);
    expect(screen.queryByText(/空间/)).toBeNull();
    expect(screen.queryByRole('button', { name: '查看所有空间' })).toBeNull();
    mocks.state.workspace = spaceA;
    mocks.classes.mockRejectedValue(new Error('云空间 private-account-id 已归档，请切换工作空间'));
    view.rerender(<><TeachingClassesScreen /><TeachingLearnersScreen /></>);
    await waitFor(() => expect(screen.getAllByText('账号尚未配置或配置不可用，请联系管理员。')).toHaveLength(2));
    expect(screen.queryByText(/private-account-id/)).toBeNull();
    expect(screen.queryByText(/空间/)).toBeNull();
  });

  it('aborts both learner loaders and ignores a late private learner list from A', async () => {
    const old = deferred<ManagedLearner[]>(); mocks.learners.mockReturnValueOnce(old.promise);
    const view = render(<TeachingLearnersScreen />);
    await waitFor(() => {
      expect(mocks.classes).toHaveBeenCalledTimes(1);
      expect(mocks.learners).toHaveBeenCalledTimes(1);
    });
    const classSignal = mocks.classes.mock.calls[0][2].signal as AbortSignal;
    const learnerSignal = mocks.learners.mock.calls[0][2].signal as AbortSignal;
    mocks.state.workspace = spaceB; view.rerender(<TeachingLearnersScreen />);
    expect(classSignal.aborted).toBe(true); expect(learnerSignal.aborted).toBe(true);
    await screen.findByText('还没有学员');
    await act(async () => old.resolve([{ id: 'private', username: 'private-A', displayName: 'A 的私有学员', studentNo: null, classes: [classFor(spaceA)] }]));
    expect(screen.queryByText('A 的私有学员')).toBeNull();
    expect(screen.queryByText('private-A')).toBeNull();
  });

  it('clears learner filters when the workspace changes and opens a standalone import entry', async () => {
    window.history.replaceState(null, '', '/admin/teaching/learners?classId=class-space-a&search=中文&page=2');
    const view = render(<TeachingLearnersScreen />);
    await waitFor(() => expect((screen.getByRole('button', { name: '导入学员' }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByLabelText('导入学员文件')).toBeNull();
    mocks.state.workspace = spaceB; view.rerender(<TeachingLearnersScreen />);
    expect((screen.getByLabelText('搜索学员') as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('combobox', { name: '按班级筛选' }).textContent).toContain('所有班级');
  });

  it.each([false, true])('opens import with a safe source context and a fixed class only from its members page, embedded=%s', async embedded => {
    mocks.learners.mockResolvedValue({ items: [{ ...learner, classes: [classFor(spaceA)] }], total: 21, page: 2, pageSize: 20 });
    const source = embedded ? '/admin/teaching/classes/class-space-a?tab=learners&learnerPage=2' : '/admin/teaching/learners?classId=class-space-a&status=disabled&page=2';
    window.history.replaceState(null, '', source);
    render(<TeachingLearnersScreen routeClassId="class-space-a" embedded={embedded} />);
    await waitFor(() => expect((screen.getByRole('button', { name: '导入学员' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '导入学员' }));
    const destination = new URL(mocks.push.mock.calls[0][0], 'https://platform.invalid');
    expect(destination.pathname).toBe('/admin/teaching/imports/new');
    const restored = new URL(destination.searchParams.get('returnTo')!, 'https://platform.invalid');
    const original = new URL(source, 'https://platform.invalid');
    expect(restored.pathname).toBe(original.pathname);
    expect(Object.fromEntries(restored.searchParams)).toEqual(Object.fromEntries(original.searchParams));
    expect(destination.searchParams.get('classId')).toBe(embedded ? 'class-space-a' : null);
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it('protects the selected file when returning to the original class and preserves its learner page', async () => {
    const source = '/admin/teaching/classes/class-space-a?tab=learners&learnerPage=2';
    window.history.replaceState(null, '', `/admin/teaching/imports/new?classId=class-space-a&returnTo=${encodeURIComponent(source)}`);
    render(<TeachingImportScreen />);
    await screen.findByText('班级 space-a');
    act(() => chooseFile().finish());
    fireEvent.click(screen.getByRole('button', { name: '返回班级' }));
    expect(mocks.push).not.toHaveBeenCalled();
    await screen.findByRole('dialog', { name: '放弃当前导入预检' });
    fireEvent.click(screen.getByRole('button', { name: '放弃修改并离开' }));
    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith(source));
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it('distinguishes same-name classes by their class code and previews the chosen stable class', async () => {
    const classA = classFor(spaceA);
    const classB = { ...classA, id: 'class-b', code: 'CLASS-B' };
    mocks.classes.mockResolvedValueOnce([classA, classB]);
    mocks.preview.mockResolvedValueOnce({ ...preview, class: { ...preview.class, id: classB.id, code: classB.code } });
    render(<TeachingImportScreen />);
    const select = screen.getByRole('combobox', { name: '导入目标班级' });
    await waitFor(() => expect((select as HTMLButtonElement).disabled).toBe(false));
    fireEvent.keyDown(select, { key: 'ArrowDown' });
    expect(await screen.findByRole('option', { name: `${classA.name}（${classA.code}）` })).toBeTruthy();
    fireEvent.click(screen.getByRole('option', { name: `${classB.name}（${classB.code}）` }));
    expect(select.textContent).toBe(`${classB.name}（${classB.code}）`);
    act(() => chooseFile().finish());
    fireEvent.click(screen.getByRole('button', { name: '预检导入' }));
    await waitFor(() => expect(mocks.preview).toHaveBeenCalledWith(expect.any(String), 'teacher-token', classB.id,
      { filename: 'learners.csv', contentBase64: 'ZmlsZQ==' }, expect.objectContaining({ workspaceId: spaceA.id })));
  });

  it('clears a pending file read when choosing another authorized class', async () => {
    const classB = { ...classFor(spaceA), id: 'class-b', name: '另一班' };
    mocks.classes.mockResolvedValueOnce([classFor(spaceA), classB]);
    render(<TeachingImportScreen />); await selectClass('导入目标班级');
    const oldReader = chooseFile();
    fireEvent.keyDown(screen.getByRole('combobox', { name: '导入目标班级' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: classB.name }));
    expect(oldReader.abort).toHaveBeenCalled();
    act(() => oldReader.finish());
    expect((screen.getByRole('button', { name: '预检导入' }) as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.preview).not.toHaveBeenCalled();
  });

  it('clears selected class, file and preview on a workspace change', async () => {
    const view = render(<TeachingImportScreen />); await selectClass('导入目标班级'); await previewFile();
    const oldInput = screen.getByLabelText('导入学员文件');
    mocks.state.workspace = spaceB; view.rerender(<TeachingImportScreen />);
    expect(screen.queryByText('old-learner')).toBeNull();
    expect(screen.getByRole('combobox', { name: '导入目标班级' }).textContent).toContain('请选择班级');
    expect(screen.getByLabelText('导入学员文件')).not.toBe(oldInput);
    expect((screen.getByRole('button', { name: '预检导入' }) as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it('aborts FileReader and ignores a late onload after switching away and back', async () => {
    const view = render(<TeachingImportScreen />); await selectClass('导入目标班级');
    const oldReader = chooseFile('old-A.csv');
    mocks.state.workspace = spaceB; view.rerender(<TeachingImportScreen />);
    expect(oldReader.abort).toHaveBeenCalled();
    mocks.state.workspace = spaceA; view.rerender(<TeachingImportScreen />);
    await act(async () => { oldReader.finish(); oldReader.onerror?.(); });
    expect((screen.getByRole('button', { name: '预检导入' }) as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(screen.queryByText('文件读取失败，请重新选择文件。')).toBeNull();
  });

  it('uses the latest selected file when two FileReaders finish in reverse order', async () => {
    render(<TeachingImportScreen />); await selectClass('导入目标班级');
    const oldReader = chooseFile('old.csv');
    const newReader = chooseFile('new.csv');
    expect(screen.getByText('new.csv').getAttribute('title')).toBe('new.csv');
    expect(screen.queryByText('old.csv')).toBeNull();
    act(() => { newReader.finish('data:text/csv;base64,bmV3'); oldReader.finish('data:text/csv;base64,b2xk'); });
    fireEvent.click(screen.getByRole('button', { name: '预检导入' }));
    await waitFor(() => expect(mocks.preview).toHaveBeenCalledWith(expect.any(String), 'teacher-token', 'class-space-a', { filename: 'new.csv', contentBase64: 'bmV3' }, expect.objectContaining({ workspaceId: 'space-a' })));
  });

  it.each(['resolve', 'reject'] as const)('ignores a late import preview %s from the previous workspace', async outcome => {
    const old = deferred<typeof preview>(); mocks.preview.mockReturnValueOnce(old.promise);
    const view = render(<TeachingImportScreen />); await selectClass('导入目标班级');
    act(() => chooseFile().finish()); fireEvent.click(screen.getByRole('button', { name: '预检导入' }));
    const signal = mocks.preview.mock.calls[0][4].signal as AbortSignal;
    mocks.state.workspace = spaceB; view.rerender(<TeachingImportScreen />);
    expect(signal.aborted).toBe(true);
    await act(async () => outcome === 'resolve' ? old.resolve(preview) : old.reject(new Error('A 的预检失败')));
    expect(screen.queryByText('A 的预检失败')).toBeNull();
    expect(screen.queryByText('old-learner')).toBeNull();
    expect(screen.queryByText('预检完成，尚未创建账号。')).toBeNull();
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it('aborts preview and clears results when changing the selected file', async () => {
    const old = deferred<typeof preview>(); mocks.preview.mockReturnValueOnce(old.promise);
    render(<TeachingImportScreen />); await selectClass('导入目标班级');
    act(() => chooseFile().finish()); fireEvent.click(screen.getByRole('button', { name: '预检导入' }));
    const signal = mocks.preview.mock.calls[0][4].signal as AbortSignal;
    act(() => chooseFile('replacement.csv').finish());
    expect(signal.aborted).toBe(true);
    await act(async () => old.resolve(preview));
    expect(screen.queryByText('old-learner')).toBeNull();
    expect(screen.queryByText('预检完成，尚未创建账号。')).toBeNull();
  });

  it('clears file and preview after a server authorization rejection and allows scope revalidation', async () => {
    mocks.preview.mockRejectedValueOnce(new AdminApiError(403, '班级管理权限已撤销。'));
    render(<TeachingImportScreen />); await selectClass('导入目标班级');
    act(() => chooseFile().finish()); fireEvent.click(screen.getByRole('button', { name: '预检导入' }));
    await screen.findByText('班级管理权限已撤销。');
    expect((screen.getByLabelText('导入学员文件') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '预检导入' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText('old-learner')).toBeNull();
    expect(screen.getByText('班级或管理权限已变化，已清除当前文件与结果。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重新核验班级' }));
    await waitFor(() => expect(mocks.classes).toHaveBeenCalledTimes(2));
    expect((screen.getByRole('button', { name: '预检导入' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it.each(['identity', 'verified-identity', 'permission', 'permissions', 'role', 'read-only'] as const)('clears selected file and results on a %s change', async reason => {
    mocks.state.profile = { ...admin, isPlatformManager: false, permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['teaching.class.manage', 'iam.user.create_learner'] }] };
    const view = render(<TeachingImportScreen />); await selectClass('导入目标班级'); await previewFile();
    const oldInput = screen.getByLabelText('导入学员文件');
    if (reason === 'identity') mocks.state.profile = { ...mocks.state.profile, id: 'other-user' };
    else if (reason === 'verified-identity') { mocks.state.sessionIdentity = mocks.state.profile.id; mocks.state.profile = { ...mocks.state.profile, id: 'other-verified-user' }; }
    else if (reason === 'permissions') mocks.state.profile = { ...mocks.state.profile, permissions: ['teaching.class.read'] };
    else if (reason === 'role') mocks.state.profile = { ...mocks.state.profile, role: 'user' };
    else if (reason === 'permission') mocks.state.profile = { ...mocks.state.profile, permissionGrants: [] };
    else mocks.state.workspace = { ...spaceA, isReadOnly: true };
    view.rerender(<TeachingImportScreen />);
    expect(screen.queryByText('old-learner')).toBeNull();
    expect(screen.getByLabelText('导入学员文件')).not.toBe(oldInput);
    expect((screen.getByRole('button', { name: '预检导入' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('fixes the class from the reactive route and cancels a file read when the routed class changes', async () => {
    window.history.replaceState(null, '', '/admin/teaching/imports/new?classId=class-space-a');
    const view = render(<TeachingImportScreen />);
    await screen.findByText('班级 space-a');
    expect(screen.queryByRole('combobox', { name: '导入目标班级' })).toBeNull();
    const oldReader = chooseFile();
    act(() => { window.history.replaceState(null, '', '/admin/teaching/imports/new?classId=missing-class'); window.dispatchEvent(new PopStateEvent('popstate')); });
    view.rerender(<TeachingImportScreen />);
    await screen.findByText('目标班级已到期或当前无导入权限，请返回班级页面核验。');
    expect(oldReader.abort).toHaveBeenCalled();
    act(() => oldReader.finish());
    expect((screen.getByRole('button', { name: '预检导入' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it.each(['cel', 'data-dense'])('shows safe per-row results and bounded result pagination in %s', async theme => {
    document.documentElement.dataset.platformTheme = theme;
    mocks.state.profile = { ...admin, role: 'user', isPlatformManager: false, permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['teaching.class.manage', 'iam.user.create_learner'] }] };
    mocks.preview.mockResolvedValueOnce({ ...preview, summary: { total: 26, create: 25, conflict: 1, skip: 0 }, rows: Array.from({ length: 26 }, (_, index) => ({ lineNumber: index + 2, username: `中文${index}`, passwordSource: index ? 'random' : 'custom', action: index ? 'create' : 'conflict', issues: index ? [] : [{ code: 'PASSWORD_POLICY', message: '密码长度不足，请修改文件。' }] })) });
    render(<TeachingImportScreen />); await selectClass('导入目标班级');
    expect(screen.getByRole('link', { name: '下载模板' }).getAttribute('href')).toBe('/templates/learner-import-v1.xlsx');
    expect(screen.queryByLabelText('教学数据空间')).toBeNull();
    act(() => chooseFile().finish()); fireEvent.click(screen.getByRole('button', { name: '预检导入' }));
    await screen.findByText('中文0');
    expect(screen.getByText('密码长度不足，请修改文件。')).toBeTruthy();
    expect(screen.getAllByText('待随机生成')).toHaveLength(24);
    expect(screen.getByRole('button', { name: '选择文件' })).toBeTruthy();
    expect(screen.getByText('learners.csv').getAttribute('title')).toBe('learners.csv');
    expect(screen.queryByText('中文25')).toBeNull();
    expect(screen.getByRole('table', { name: '学员导入预检' }).querySelectorAll('thead th')).toHaveLength(6);
    fireEvent.click(screen.getByRole('link', { name: '下一页' }));
    expect(screen.getByText('中文25')).toBeTruthy(); expect(screen.queryByText('中文0')).toBeNull();
    expect(mocks.preview).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: '确认导入' })).toBeNull();
    expect(screen.queryByLabelText('临时凭据')).toBeNull(); expect(mocks.confirm).not.toHaveBeenCalled();
    expect(screen.queryByText('学号')).toBeNull(); expect(screen.queryByText('邮箱')).toBeNull();
  });
});
