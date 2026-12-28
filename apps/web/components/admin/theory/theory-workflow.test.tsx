import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContentLibrary } from './content-library';
import { LearnerAssessment } from './learner-assessment';
import { TeacherTasks } from './teacher-tasks';

const mocks = vi.hoisted(() => ({
  grants: [] as string[],
  classes: [] as { scopeType: 'class'; scopeId: string; permissions: string[] }[],
  workspaceId: 'space',
  readOnly: false,
  query: '',
  push: vi.fn(),
  replace: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push, replace: mocks.replace }),
  useSearchParams: () => new URLSearchParams(mocks.query),
}));
vi.mock('../use-admin-session', () => ({ useAdminSession: () => ({ token: 'test-session', isReady: true }) }));
vi.mock('../teaching-workspace-scope', () => ({
  useTeachingWorkspaceScope: () => ({
    source: JSON.stringify([mocks.workspaceId, mocks.grants, mocks.classes]),
    profile: {
      rbacMode: 'enforce', cloudWorkspaceId: mocks.workspaceId,
      currentClass: { expiresAt: '2030-04-01T12:06:30Z' },
      modules: ['teaching', 'workbench'],
      permissionGrants: [
        { scopeType: 'workspace', scopeId: mocks.workspaceId, permissions: ['module.teaching.access', ...mocks.grants] },
        ...mocks.classes,
      ],
    },
    session: { token: 'test-session' },
    workspace: { id: mocks.workspaceId, isReadOnly: mocks.readOnly },
    writableWorkspace: !mocks.readOnly,
  }),
}));

const now = new Date().toISOString();
const deadline = new Date(Date.now() + 600000).toISOString();
const row = {
  id: 'q1', version: 1, versionId: 'q-v1', title: '识别网络层', description: '判断对应协议',
  type: 'single_choice', knowledgeType: '协议基础', tags: ['网络'],
  creator: { id: 'u', displayName: '李老师' }, createdAt: now, visibility: 'public', defaultPoints: 3,
  allowedActions: { edit: true, copy: true, delete: true },
};
const task = {
  id: 't1', title: '网络考核', phase: 'open', className: '一班', questionCount: 1, totalPoints: 3,
  activeAttemptId: 'a1', usedAttempts: 1, maxAttempts: 1, serverNow: now, closesAt: deadline,
};
const attempt = {
  id: 'a1', taskId: 't1', taskTitle: '网络考核', number: 1, revision: 1, state: 'in_progress',
  serverNow: now, deadline, answers: [],
  questions: [{ id: 'frozen-q', type: 'single_choice', title: '选择协议', stem: '哪项是网络层协议？', points: 3, options: [{ id: 'ip', text: 'IP' }, { id: 'tcp', text: 'TCP' }] }],
};

function parseApi(input: string) {
  const url = new URL(input, 'http://localhost');
  return { url, pathname: url.pathname.replace(/^\/api(?=\/|$)/, '') };
}
function respond(handler: (path: string, method: string, body: Record<string, unknown>, init: RequestInit) => unknown) {
  const calls = vi.fn(async (input: string, init: RequestInit = {}) => {
    const { url, pathname } = parseApi(input);
    const result = await handler(pathname + url.search, init.method ?? 'GET', typeof init.body === 'string' ? JSON.parse(init.body) : {}, init);
    if (result === undefined) throw new Error(`Unexpected request ${init.method ?? 'GET'} ${pathname}`);
    if (result instanceof Response) return result;
    return new Response(JSON.stringify(result), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  vi.stubGlobal('fetch', calls);
  return calls;
}
const page = <T,>(items: T[]) => ({ items, total: items.length, page: 1, pageSize: 20 });

beforeEach(() => {
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = vi.fn();
  mocks.grants = []; mocks.classes = []; mocks.workspaceId = 'space'; mocks.readOnly = false; mocks.query = '';
  mocks.push.mockClear(); mocks.replace.mockClear();
  sessionStorage.clear();
});
afterEach(() => { cleanup(); window.history.replaceState(null, '', '/'); vi.unstubAllGlobals(); });

describe('theory workflow core invariants', () => {
  it('enforces question-only read scope and stops reading tasks once permission is revoked', async () => {
    mocks.grants = ['teaching.question.read'];
    const calls = respond(path => path.startsWith('/admin/teaching/theory/questions?view=platform')
      ? page([{ ...row, stemPreview: '哪个是网络层协议？', allowedActions: { edit: false, copy: false, delete: false } }])
      : undefined);
    render(<ContentLibrary resource="questions" />);
    await screen.findByText('哪个是网络层协议？');
    expect(screen.queryByRole('tab', { name: '平台试卷' })).toBeNull();
    expect(screen.queryByText('新建理论题')).toBeNull();
    expect(calls).toHaveBeenCalledTimes(1);
    cleanup();

    mocks.grants = ['teaching.task.read']; mocks.query = 'page=1.5';
    const taskCalls = respond(path => path.includes('/tasks?') ? page([]) : undefined);
    const view = render(<TeacherTasks />);
    await screen.findByText('暂无班级任务。');
    expect(parseApi(taskCalls.mock.calls[0]![0]).url.searchParams.get('page')).toBe('1');
    mocks.grants = [];
    view.rerender(<TeacherTasks />);
    expect(screen.getByText('当前账号没有任务读取权限。')).toBeTruthy();
    await act(async () => {});
    expect(taskCalls).toHaveBeenCalledTimes(1);
  });

  it('checks paper references before deletion and removes only after fresh confirmation', async () => {
    mocks.grants = ['teaching.paper.manage', 'teaching.paper.read', 'teaching.question.read'];
    mocks.query = 'view=mine-papers';
    const paper = { ...row, id: 'p1', title: '课堂卷', totalPoints: 3, questionCount: 1 };
    let active = true;
    let deleted = false;
    const calls = respond((path, method) => {
      if (path.includes('/papers?')) return page(deleted ? [] : [{ ...paper, allowedActions: { edit: true, copy: true, delete: !active } }]);
      if (path.endsWith('/papers/p1/delete-preview')) return { title: paper.title, version: 2, hasHistory: true, canDelete: !active, tasks: active ? [{ title: '网络课堂', className: '二班' }] : [] };
      if (path.endsWith('/papers/p1?expectedVersion=2') && method === 'DELETE') { deleted = true; return { deleted: true, id: paper.id }; }
    });
    render(<ContentLibrary resource="papers" />);
    fireEvent.keyDown(await screen.findByRole('button', { name: '更多操作 课堂卷' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除' }));
    const blocked = await screen.findByRole('dialog');
    expect(within(blocked).getByText(/网络课堂/)).toBeTruthy();
    expect(within(blocked).queryByRole('button', { name: '确认删除' })).toBeNull();
    fireEvent.click(within(blocked).getByRole('button', { name: '关闭' }));

    active = false;
    fireEvent.keyDown(screen.getByRole('button', { name: '更多操作 课堂卷' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除' }));
    fireEvent.click(await within(await screen.findByRole('dialog')).findByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(calls.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(true));
  });

  it('hides draft edits and publish dialog immediately when workspace becomes read-only', async () => {
    mocks.grants = ['teaching.task.read', 'teaching.task.manage', 'teaching.paper.read'];
    respond(path => path.endsWith('/tasks/t1') ? { ...task, classId: 'c1', phase: 'draft', publishedAt: null } : undefined);
    const view = render(<TeacherTasks id="t1" />);
    fireEvent.click(await screen.findByRole('button', { name: '发布考核' }));
    await screen.findByRole('button', { name: '确认发布' });
    mocks.readOnly = true;
    view.rerender(<TeacherTasks id="t1" />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: '发布考核' })).toBeNull();
  });

  it('creates a task draft bound to the exact selected paperVersionId', async () => {
    mocks.grants = ['teaching.task.read', 'teaching.task.manage', 'teaching.paper.read'];
    mocks.query = 'paperId=p1&paperVersionId=p1-v3&classId=c1';
    const calls = respond((path, method, body) => {
      if (path.includes('/tasks?')) return page([]);
      if (path.endsWith('/classes')) return page([{ id: 'c1', name: '一班', code: 'A' }]);
      if (path.endsWith('/papers/p1?versionId=p1-v3')) return { id: 'p1', versionId: 'p1-v3', title: '指定试卷' };
      if (path.endsWith('/tasks') && method === 'POST') {
        expect(body).toMatchObject({ title: '班级测验', classId: 'c1', paperVersionId: 'p1-v3' });
        return { id: 'created-task' };
      }
    });
    render(<TeacherTasks id="new" />);
    const panel = within(await screen.findByRole('dialog', { name: '创建考核' }));
    await panel.findByText('指定试卷');
    fireEvent.change(panel.getByLabelText('任务名称'), { target: { value: '班级测验' } });
    fireEvent.change(panel.getByLabelText('开始时间', { exact: true }), { target: { value: '2031-06-10T09:00' } });
    fireEvent.change(panel.getByLabelText('截止时间', { exact: true }), { target: { value: '2031-06-10T11:00' } });
    fireEvent.click(panel.getByRole('button', { name: '保存草稿' }));
    await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith(expect.stringContaining('/admin/teaching/tasks/created-task?')));
    expect(calls.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });

  it('opens an existing learner attempt, saves an answer, and submits with revision', async () => {
    const mutations: { path: string; body: Record<string, unknown> }[] = [];
    respond((path, method, body) => {
      if (method === 'GET' && path.endsWith('/tasks/t1')) return task;
      if (method === 'GET' && path.endsWith('/attempts/a1')) return attempt;
      mutations.push({ path, body });
      if (method === 'PUT') return { ...attempt, revision: 2, answers: [{ questionId: 'frozen-q', selectedOptionIds: ['ip'], savedAt: now }] };
      if (path.endsWith('/submit')) return { ...attempt, revision: 3, state: 'submitted', scoreStatus: 'unpublished' };
    });
    render(<LearnerAssessment id="t1" />);
    const answerRoom = within(await screen.findByRole('region', { name: '题目作答' }));
    fireEvent.click(answerRoom.getByLabelText('IP'));
    fireEvent.click(screen.getByRole('button', { name: '提交本题' }));
    await screen.findByRole('button', { name: '第 1 题，已提交' });
    fireEvent.click(screen.getByRole('button', { name: '交卷' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '确认交卷' }));
    expect(await screen.findByText(/考核结束后可查看成绩/)).toBeTruthy();
    expect(mutations).toEqual([
      { path: '/admin/learning/theory/attempts/a1/answers/frozen-q', body: { expectedRevision: 1, selectedOptionIds: ['ip'] } },
      { path: '/admin/learning/theory/attempts/a1/submit', body: { expectedRevision: 2 } },
    ]);
  });
});
