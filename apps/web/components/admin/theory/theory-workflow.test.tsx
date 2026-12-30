import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PaperDeepLinkPage from '@/app/admin/teaching/papers/[id]/page';
import QuestionDeepLinkPage from '@/app/admin/teaching/questions/[id]/page';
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
  redirect: vi.fn((url: string) => { throw new Error(`REDIRECT:${url}`); }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push, replace: mocks.replace }),
  useSearchParams: () => new URLSearchParams(mocks.query),
  redirect: mocks.redirect,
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
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  mocks.grants = []; mocks.classes = []; mocks.workspaceId = 'space'; mocks.readOnly = false; mocks.query = '';
  mocks.push.mockClear(); mocks.replace.mockClear(); mocks.redirect.mockClear();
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

  it('opens papers in-page for title, edit, copy, create, create-task, and ?openId= with zero pathname navigation', async () => {
    mocks.grants = [
      'teaching.paper.read', 'teaching.paper.manage', 'teaching.question.read',
      'teaching.task.read', 'teaching.task.manage',
    ];
    const paperRow = {
      ...row, id: 'p1', versionId: 'p1-v2', title: '网络综合卷', category: 'mixed',
      questionCount: 1, totalPoints: 10, theoryQuestionCount: 1, theoryPoints: 10,
      practicalQuestionCount: 0, practicalPoints: 0, hasEnvironmentQuestions: false,
    };
    const paperDetail = {
      ...paperRow,
      items: [{
        id: 'item-1', questionId: 'q1', position: 1, points: 10, questionVersionId: 'q-v1',
        question: { ...row, prompt: '哪项是网络层协议？', options: [{ id: 'A', text: 'IP' }, { id: 'B', text: 'TCP' }] },
      }],
    };
    const copiedDetail = { ...paperDetail, id: 'p-copy', versionId: 'p-copy-v1', title: '网络综合卷（副本）', visibility: 'private' };
    let listLoads = 0;
    const calls = respond((path, method, body) => {
      if (path.includes('/papers?')) { listLoads += 1; return page([paperRow]); }
      if (path === '/admin/teaching/theory/papers/p1') return paperDetail;
      if (path === '/admin/teaching/theory/papers/p1?versionId=p1-v2') return paperDetail;
      if (path === '/admin/teaching/theory/papers/p1/copy' && method === 'POST') return { id: 'p-copy' };
      if (path === '/admin/teaching/theory/papers/p-copy') return copiedDetail;
      if (path.endsWith('/classes')) return page([{ id: 'c1', name: '一班', code: 'A' }]);
      if (path.endsWith('/tasks') && method === 'POST') {
        expect(body).toMatchObject({ title: '随堂测验', classId: 'c1', paperVersionId: 'p1-v2' });
        return { id: 't-created', title: '随堂测验' };
      }
    });

    render(<ContentLibrary resource="papers" />);
    const titleButton = await screen.findByRole('button', { name: '网络综合卷' });
    fireEvent.click(titleButton);
    const titleDialog = await screen.findByRole('dialog', { name: '网络综合卷' });
    fireEvent.click(within(titleDialog).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog', { name: '放弃未保存的修改' })).toBeNull();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '网络综合卷' })).toBeNull());
    expect(document.activeElement).toBe(titleButton);

    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const editDialog = await screen.findByRole('dialog', { name: '网络综合卷' });
    fireEvent.click(within(editDialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '网络综合卷' })).toBeNull());

    const loadsBeforeCopy = listLoads;
    fireEvent.keyDown(screen.getByRole('button', { name: '更多操作 网络综合卷' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '复制到我的试卷' }));
    const copyDialog = await screen.findByRole('dialog', { name: '网络综合卷（副本）' });
    expect(listLoads).toBeGreaterThan(loadsBeforeCopy);
    fireEvent.click(within(copyDialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '网络综合卷（副本）' })).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: '创建试卷' }));
    const nameDialog = await screen.findByRole('dialog', { name: '创建试卷' });
    fireEvent.change(within(nameDialog).getByLabelText(/试卷名称/), { target: { value: '新建期中卷' } });
    fireEvent.click(within(nameDialog).getByRole('button', { name: '开始组卷' }));
    const newPaperDialog = await screen.findByRole('dialog', { name: '新建期中卷' });
    fireEvent.click(within(newPaperDialog).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog', { name: '放弃未保存的修改' })).toBeNull();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '新建期中卷' })).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    const taskDialog = await screen.findByRole('dialog', { name: '创建考核' });
    await within(taskDialog).findByText('网络综合卷');
    fireEvent.change(within(taskDialog).getByLabelText('任务名称'), { target: { value: '随堂测验' } });
    fireEvent.change(within(taskDialog).getByLabelText('开始时间', { exact: true }), { target: { value: '2031-06-10T09:00' } });
    fireEvent.change(within(taskDialog).getByLabelText('截止时间', { exact: true }), { target: { value: '2031-06-10T11:00' } });
    fireEvent.click(within(taskDialog).getByLabelText('目标班级'));
    fireEvent.click(await screen.findByRole('option', { name: '一班（A）' }));
    fireEvent.click(within(taskDialog).getByRole('button', { name: '保存草稿' }));
    const viewTaskLink = await screen.findByRole('link', { name: '查看任务' });
    expect(viewTaskLink.getAttribute('href')).toContain('/admin/teaching/tasks/t-created?');
    expect(mocks.push).not.toHaveBeenCalled();
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(calls.mock.calls.some(([input, init]) => String(input).endsWith('/papers/p1/copy') && init?.method === 'POST')).toBe(true);
    cleanup();

    mocks.query = 'openId=p1&versionId=p1-v2';
    render(<ContentLibrary resource="papers" />);
    const deepDialog = await screen.findByRole('dialog', { name: '网络综合卷' });
    expect(window.location.search).not.toContain('openId=');
    fireEvent.click(within(deepDialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '网络综合卷' })).toBeNull());
    expect(mocks.push).not.toHaveBeenCalled();
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it('opens theory and practical questions in-page for stem/title, edit, copy, and ?openId= with zero navigation', async () => {
    mocks.grants = ['teaching.question.read', 'teaching.question.manage'];
    const theoryRow = { ...row, id: 'q-th', stemPreview: '哪个是传输层协议？', allowedActions: { edit: false, copy: true, delete: false } };
    const theoryDetail = {
      ...theoryRow, prompt: '哪个是传输层协议？',
      options: [{ id: 'A', text: 'TCP' }, { id: 'B', text: 'IP' }], correctOptionIds: ['A'], explanation: '',
    };
    const copiedTheory = { ...theoryDetail, id: 'q-copy', allowedActions: { edit: true, copy: true, delete: true } };
    const practicalRow = {
      ...row, id: 'q-pr', type: 'practical', title: 'Web 渗透实操', defaultPoints: 20,
      allowedActions: { edit: true, copy: true, delete: true },
    };
    const practicalDetail = {
      ...practicalRow, prompt: '获取目标服务器 Flag。', options: [], correctOptionIds: [], explanation: '',
      subquestions: [{ id: 'sub-1', prompt: '读取根 Flag', points: 20, answers: ['flag{ok}'] }],
      attachments: [{ id: 'att-1', name: 'hint.txt', size: 12 }],
    };
    let listLoads = 0;
    respond((path, method) => {
      if (path.includes('/questions?') && path.includes('category=practical')) { listLoads += 1; return page([practicalRow]); }
      if (path.includes('/questions?')) { listLoads += 1; return page([theoryRow]); }
      if (path === '/admin/teaching/theory/questions/q-th') return theoryDetail;
      if (path === '/admin/teaching/theory/questions/q-th/copy' && method === 'POST') return { id: 'q-copy' };
      if (path === '/admin/teaching/theory/questions/q-copy') return copiedTheory;
      if (path === '/admin/teaching/theory/questions/q-pr') return practicalDetail;
    });

    render(<ContentLibrary resource="questions" />);
    fireEvent.click(await screen.findByRole('button', { name: '哪个是传输层协议？' }));
    const readonlyDialog = await screen.findByRole('dialog', { name: '理论题详情' });
    expect(within(readonlyDialog).queryByRole('button', { name: '保存题目' })).toBeNull();
    fireEvent.click(within(readonlyDialog).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '理论题详情' })).toBeNull());

    const loadsBeforeCopy = listLoads;
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    const copiedDialog = await screen.findByRole('dialog', { name: '编辑理论题' });
    expect(listLoads).toBeGreaterThan(loadsBeforeCopy);
    fireEvent.click(within(copiedDialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '编辑理论题' })).toBeNull());
    cleanup();

    mocks.query = 'category=practical';
    render(<ContentLibrary resource="questions" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Web 渗透实操' }));
    const practicalDialog = await screen.findByRole('dialog', { name: '编辑实操题' });
    expect(within(practicalDialog).getByRole('region', { name: 'Flag 与分值' })).toBeTruthy();
    fireEvent.click(within(practicalDialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '编辑实操题' })).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const practicalEditDialog = await screen.findByRole('dialog', { name: '编辑实操题' });
    fireEvent.click(within(practicalEditDialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '编辑实操题' })).toBeNull());
    cleanup();

    mocks.query = 'openId=q-pr&category=practical';
    render(<ContentLibrary resource="questions" />);
    const openDialog = await screen.findByRole('dialog', { name: '编辑实操题' });
    expect(window.location.search).not.toContain('openId=');
    fireEvent.click(within(openDialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '编辑实操题' })).toBeNull());
    expect(mocks.push).not.toHaveBeenCalled();
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it('redirects legacy paper and question sub-routes to in-page modal query params', async () => {
    await expect(PaperDeepLinkPage({
      params: Promise.resolve({ id: 'new' }),
      searchParams: Promise.resolve({ title: '期中试卷' }),
    })).rejects.toThrow('REDIRECT:/admin/teaching/papers?create=1&title=%E6%9C%9F%E4%B8%AD%E8%AF%95%E5%8D%B7');
    await expect(PaperDeepLinkPage({
      params: Promise.resolve({ id: 'p1' }),
      searchParams: Promise.resolve({ versionId: 'p1-v2' }),
    })).rejects.toThrow('REDIRECT:/admin/teaching/papers?openId=p1&versionId=p1-v2');
    await expect(QuestionDeepLinkPage({
      params: Promise.resolve({ id: 'new' }),
      searchParams: Promise.resolve({ category: 'practical' }),
    })).rejects.toThrow('REDIRECT:/admin/teaching/questions?category=practical&create=1');
    await expect(QuestionDeepLinkPage({
      params: Promise.resolve({ id: 'q1' }),
      searchParams: Promise.resolve({}),
    })).rejects.toThrow('REDIRECT:/admin/teaching/questions?openId=q1');
  });
});
