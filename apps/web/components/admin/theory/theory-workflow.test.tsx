import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ContentLibrary } from './content-library';
import { PaperEditor } from './paper-editor';
import { QuestionEditor } from './question-editor';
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
vi.mock('../use-admin-session', () => ({
  useAdminSession: () => ({ token: 'test-session', isReady: true }),
}));
vi.mock('../teaching-workspace-scope', () => ({
  useTeachingWorkspaceScope: () => ({
    source: JSON.stringify([mocks.workspaceId, mocks.grants, mocks.classes]),
    profile: {
      rbacMode: 'enforce',
      cloudWorkspaceId: mocks.workspaceId,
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
  id: 'q1',
  version: 1,
  versionId: 'q-v1',
  title: '识别网络层',
  description: '判断对应协议',
  type: 'single_choice',
  knowledgeType: '协议基础',
  tags: ['网络'],
  creator: { id: 'u', displayName: '李老师' },
  createdAt: now,
  visibility: 'public',
  defaultPoints: 3,
  allowedActions: { edit: true, copy: true, delete: true },
};
const task = {
  id: 't1',
  title: '网络考核',
  phase: 'open',
  className: '一班',
  questionCount: 1,
  totalPoints: 3,
  activeAttemptId: 'a1',
  usedAttempts: 1,
  maxAttempts: 1,
  serverNow: now,
  closesAt: deadline,
};
const attempt = {
  id: 'a1',
  taskId: 't1',
  taskTitle: '网络考核',
  number: 1,
  revision: 1,
  state: 'in_progress',
  serverNow: now,
  deadline,
  answers: [],
  questions: [
    {
      id: 'frozen-q',
      type: 'single_choice',
      title: '选择协议',
      stem: '哪项是网络层协议？',
      points: 3,
      options: [
        { id: 'ip', text: 'IP' },
        { id: 'tcp', text: 'TCP' },
      ],
    },
  ],
};
function parseTestApiUrl(input: string) {
  const url = new URL(input, 'http://localhost');
  return { url, pathname: url.pathname.replace(/^\/api(?=\/|$)/, '') };
}

function respond(handler: (path: string, method: string, body: Record<string, unknown>, init: RequestInit) => unknown) {
  const calls = vi.fn(async (input: string, init: RequestInit = {}) => {
    const { url, pathname } = parseTestApiUrl(input);
    const result = await handler(
      pathname + url.search,
      init.method ?? 'GET',
      typeof init.body === 'string' ? JSON.parse(init.body) : {},
      init,
    );
    if (result === undefined) throw new Error(`未预期的请求 ${init.method ?? 'GET'} ${pathname}`);
    if (result instanceof Response) return result;
    return new Response(JSON.stringify(result), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  vi.stubGlobal('fetch', calls);
  return calls;
}
const page = <T,>(items: T[]) => ({ items, total: items.length, page: 1, pageSize: 20 });
function expectDirectoryHeader(title: string, table: string) {
  const heading = screen.getByRole('heading', { level: 1, name: title });
  const header = heading.closest('header')!;
  expect(header.parentElement?.firstElementChild).toBe(header);
  expect(heading.parentElement?.querySelector('p')).toBeNull();
  expect(header.nextElementSibling).toBe(screen.getByRole('table', { name: table }).closest('.admin-paginated-list'));
  return header;
}
beforeEach(() => {
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = vi.fn();
  mocks.grants = [];
  mocks.classes = [];
  mocks.workspaceId = 'space';
  mocks.readOnly = false;
  mocks.query = '';
  mocks.push.mockClear();
  mocks.replace.mockClear();
  sessionStorage.removeItem('teaching-catalog-views:papers');
  sessionStorage.removeItem('teaching-catalog-views:questions');
});
afterEach(() => {
  cleanup();
  for (const key of Object.keys(sessionStorage)) if (key.startsWith('learner-answer-')) sessionStorage.removeItem(key);
  delete document.documentElement.dataset.platformTheme;
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

it('lands a question-only reader in the question pool without fetching papers or exposing creation', async () => {
  mocks.grants = ['teaching.question.read'];
  const calls = respond((path) =>
    path.startsWith('/admin/teaching/theory/questions?view=platform')
      ? page([{ ...row, stemPreview: '哪个是网络层协议？', allowedActions: { edit: false, copy: false, delete: false } }])
      : undefined,
  );
  render(<ContentLibrary resource="questions" />);
  const question = within(await screen.findByRole('cell', { name: /^哪个是网络层协议？/ }));
  expect(question.getByText('哪个是网络层协议？')).toBeTruthy();
  expect(question.getByText('公开 · 单选题 · 3 分')).toBeTruthy();
  expect(screen.queryByRole('link', { name: /识别网络层|哪个是网络层协议/ })).toBeNull();
  expect(screen.getByLabelText('无可用操作')).toBeTruthy();
  expect(screen.queryByRole('tab', { name: '平台试卷' })).toBeNull();
  expect(screen.queryByText('新建理论题')).toBeNull();
  expect(screen.getByRole('tab', { name: '平台题库' }).closest('[data-slot="admin-page-header"]')).toBeTruthy();
  expect(calls).toHaveBeenCalledTimes(1);
});

it('normalizes an invalid task page and avoids reading tasks after losing its permission', async () => {
  mocks.grants = ['teaching.task.read'];
  mocks.query = 'page=1.5';
  const calls = respond(path => path.includes('/tasks?') ? page([]) : undefined);
  const view = render(<TeacherTasks />);
  await screen.findByText('暂无班级任务。');
  expect(parseTestApiUrl(calls.mock.calls[0][0]).url.searchParams.get('page')).toBe('1');
  mocks.grants = [];
  view.rerender(<TeacherTasks />);
  expect(screen.getByText('当前账号没有任务读取权限。')).toBeTruthy();
  expect(screen.queryByRole('group', { name: '教学任务分页' })).toBeNull();
  await act(async () => {});
  expect(calls).toHaveBeenCalledTimes(1);
});

it('dismisses question deletion when the filtered list target changes', async () => {
  mocks.grants = ['teaching.question.read', 'teaching.question.manage'];
  mocks.query = 'view=mine-questions';
  const calls = respond(path => path.includes('/questions?') ? page(path.includes('q=') ? [] : [row]) : undefined);
  const view = render(<ContentLibrary resource="questions" />);
  fireEvent.click(await screen.findByRole('button', { name: '删除' }));
  expect(screen.getByRole('dialog', { name: '删除题目' })).toBeTruthy();
  mocks.query = 'view=mine-questions&search=其他题目';
  view.rerender(<ContentLibrary resource="questions" />);
  expect(screen.queryByRole('dialog', { name: '删除题目' })).toBeNull();
  expect(calls.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
});

it('remembers the committed page and search for each library tab and restarts a new search on page one', async () => {
  mocks.grants = ['teaching.paper.read', 'teaching.question.read'];
  respond(path => ({ ...page([]), total: 30, page: Number(new URL(path, 'http://localhost').searchParams.get('page')) || 1 }));
  mocks.query = 'view=mine-papers&search=100分&page=2';
  const view = render(<ContentLibrary resource="papers" />);
  await screen.findByText('没有符合条件的内容。');
  mocks.query = 'view=platform-questions';
  view.rerender(<ContentLibrary resource="questions" />);
  expect(screen.queryByRole('tab', { name: '我的试卷' })).toBeNull();
  mocks.query = '';
  view.rerender(<ContentLibrary resource="papers" />);
  expect(screen.getByRole('tab', { name: '我的试卷' }).getAttribute('aria-selected')).toBe('true');
  expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('100分');
  await waitFor(() => expect(screen.getByRole('navigation', { name: '试卷分页导航' }).querySelector('[aria-current="page"]')?.textContent).toBe('2'));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '3题' } });
  fireEvent.submit(screen.getByRole('search'));
  const submitted = new URLSearchParams(window.location.search);
  expect(Object.fromEntries(submitted)).toEqual({ view: 'mine-papers', search: '3题' });
});

it('keeps exact filters from an old library link until the teacher submits the single search field', async () => {
  mocks.grants = ['teaching.question.read'];
  mocks.query = 'view=platform-questions&type=single_choice&knowledgeType=协议基础&authorId=u&page=2';
  let request: URLSearchParams | undefined;
  respond(path => {
    request = new URL(path, 'https://test.invalid').searchParams;
    return page([row]);
  });
  render(<ContentLibrary resource="questions" />);
  expect(within(await screen.findByRole('cell', { name: /^识别网络层/ })).getByText('识别网络层')).toBeTruthy();
  expect(screen.queryByRole('columnheader', { name: '知识类型' })).toBeNull();
  expect(Object.fromEntries(request!)).toMatchObject({ view: 'platform', page: '2', type: 'single_choice',
    knowledgeType: '协议基础', authorId: 'u' });
  const search = screen.getByRole('searchbox', { name: '搜索题目' });
  expect((search as HTMLInputElement).value).toBe('单选题 协议基础');
  const currentUrl = window.location.href;
  fireEvent.change(search, { target: { value: ' Web101 ' } });
  expect(window.location.href).toBe(currentUrl);
  fireEvent.submit(screen.getByRole('search'));
  const next = new URLSearchParams(window.location.search);
  expect(Object.fromEntries(next)).toEqual({ view: 'platform-questions', search: 'Web101' });
});

it('keeps the seven question columns in order and rereads a conflicting status before the next action', async () => {
  mocks.grants = ['teaching.question.manage', 'teaching.question.read'];
  mocks.query = 'view=mine-questions';
  let version = 1;
  let visibility = 'public';
  const attempts: unknown[] = [];
  respond((path, method, body) => {
    if (method === 'GET') return page([{ ...row, visibility, version, allowedActions: { ...row.allowedActions, delete: false } }]);
    if (method === 'PATCH' && path.endsWith('/q1/visibility')) {
      attempts.push(body);
      if (attempts.length === 1) {
        version++;
        return new Response(JSON.stringify({ message: '题目已更新，请核对当前版本。' }), { status: 409 });
      }
      visibility = 'private';
      return { id: row.id, version: ++version, visibility };
    }
  });
  render(<ContentLibrary resource="questions" />);
  const table = within(screen.getByRole('table', { name: '理论题目' }));
  expect(table.getAllByRole('columnheader').map(cell => cell.textContent)).toEqual(['题干', '标签', '题型', '分值', '状态', '创建时间', '操作']);
  expect((await table.findByRole('button', { name: '删除' })).hasAttribute('disabled')).toBe(true);
  expect(table.getByLabelText('无法删除：题目已被试卷引用')).toBeTruthy();
  async function makePrivate() {
    fireEvent.keyDown(table.getByRole('button', { name: `更多操作 ${row.title}` }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '设为私有' }));
  }
  await makePrivate();
  await screen.findByText('题目已更新，请核对当前版本。');
  expect(table.getByText('公开')).toBeTruthy();
  await makePrivate();
  await table.findByText('私有');
  expect(attempts).toEqual([{ visibility: 'private', expectedVersion: 1 }, { visibility: 'private', expectedVersion: 2 }]);
});

it('checks references after clicking Delete and only removes a paper after a fresh confirmation', async () => {
  mocks.grants = ['teaching.paper.manage', 'teaching.paper.read', 'teaching.question.read'];
  mocks.query = 'view=mine-papers';
  const paper = { ...row, id: 'p1', title: '课堂卷', totalPoints: 3, questionCount: 1 };
  let active = true;
  let deleted = false;
  const calls = respond((path, method) => {
    if (path.includes('/papers?')) return page(deleted ? [] : [{ ...paper, allowedActions: { edit: true, copy: true, delete: !active } }]);
    if (path.endsWith('/papers/p1/delete-preview')) return {
      title: paper.title, version: 2, hasHistory: true, canDelete: !active,
      tasks: active ? [{ title: '网络课堂', className: '二班' }] : [],
    };
    if (path.endsWith('/papers/p1?expectedVersion=2') && method === 'DELETE') {
      deleted = true;
      return { deleted: true, id: paper.id };
    }
  });
  render(<ContentLibrary resource="papers" />);
  async function openDelete() {
    fireEvent.keyDown(await screen.findByRole('button', { name: '更多操作 课堂卷' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除' }));
    return within(await screen.findByRole('dialog', { name: '删除试卷' }));
  }
  const blocked = await openDelete();
  expect(await blocked.findByText('网络课堂')).toBeTruthy();
  expect(blocked.queryByRole('button', { name: '确认删除' })).toBeNull();
  fireEvent.click(blocked.getByRole('button', { name: '关闭' }));
  active = false;
  const allowed = await openDelete();
  await allowed.findByText('已结束的任务仍可查看原卷面和成绩。');
  expect(calls.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  fireEvent.click(allowed.getByRole('button', { name: '确认删除' }));
  await screen.findByText('我的试卷暂无试卷。');
  expect(deleted).toBe(true);
});

it.each(['cel', 'data-dense'])('cancels paper deletion from the row menu and restores its trigger in %s', async theme => {
  document.documentElement.dataset.platformTheme = theme;
  mocks.grants = ['teaching.paper.manage', 'teaching.paper.read', 'teaching.question.read'];
  mocks.query = 'view=mine-papers';
  const paper = { ...row, id: 'p1', title: '课堂卷', totalPoints: 3, questionCount: 1 };
  const calls = respond(path => {
    if (path.includes('/papers?')) return page([paper]);
    if (path.endsWith('/papers/p1/delete-preview')) return {
      title: paper.title, version: 1, hasHistory: false, canDelete: true, tasks: [],
    };
  });
  render(<ContentLibrary resource="papers" />);
  const table = within(await screen.findByRole('table', { name: '试卷列表' }));
  const trigger = await table.findByRole('button', { name: '更多操作 课堂卷' });
  expect(table.queryByRole('button', { name: '删除' })).toBeNull();
  act(() => trigger.focus());
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: '删除' }));
  const dialog = within(await screen.findByRole('dialog', { name: '删除试卷' }));
  await dialog.findByText('确认删除“课堂卷”？');
  fireEvent.click(dialog.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '删除试卷' })).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(calls.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  expect(table.getByRole('button', { name: '更多操作 课堂卷' })).toBe(trigger);
});

it.each(['workspace', 'read permission', 'manage permission', 'read-only workspace', 'list target'] as const)(
  'invalidates an open paper deletion after changing the %s', async change => {
    mocks.grants = ['teaching.paper.manage', 'teaching.paper.read'];
    mocks.query = 'view=mine-papers';
    const paper = { ...row, id: 'p1', title: '课堂卷', totalPoints: 3, questionCount: 1 };
    const calls = respond((path, method, _body, init) => {
      if (path.includes('/papers?')) {
        const sameWorkspace = new Headers(init.headers).get('x-cloud-workspace-id') === 'space';
        return page(sameWorkspace && !path.includes('q=') ? [paper] : []);
      }
      if (path.endsWith('/papers/p1/delete-preview')) return {
        title: paper.title, version: paper.version, hasHistory: false, canDelete: true, tasks: [],
      };
      if (method === 'DELETE') return { deleted: true, id: paper.id };
    });
    const view = render(<ContentLibrary resource="papers" />);
    fireEvent.keyDown(await screen.findByRole('button', { name: '更多操作 课堂卷' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除' }));
    const dialog = within(await screen.findByRole('dialog', { name: '删除试卷' }));
    const confirm = await dialog.findByRole('button', { name: '确认删除' });
    expect(dialog.getByText('确认删除“课堂卷”？')).toBeTruthy();

    if (change === 'workspace') mocks.workspaceId = 'other-space';
    if (change === 'read permission') mocks.grants = ['teaching.paper.manage'];
    if (change === 'manage permission') mocks.grants = ['teaching.paper.read'];
    if (change === 'read-only workspace') mocks.readOnly = true;
    if (change === 'list target') mocks.query = 'view=mine-papers&search=另一卷';
    view.rerender(<ContentLibrary resource="papers" />);
    const staleConfirmation = screen.queryByText('确认删除“课堂卷”？');
    await act(async () => { fireEvent.click(confirm); });

    expect(calls.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toEqual([]);
    expect(staleConfirmation).toBeNull();
    expect(screen.queryByRole('dialog', { name: '删除试卷' })).toBeNull();
    if (change === 'workspace' || change === 'read permission' || change === 'list target') {
      expect(screen.queryByText(paper.title)).toBeNull();
    }

    mocks.workspaceId = 'space';
    mocks.grants = ['teaching.paper.manage', 'teaching.paper.read'];
    mocks.readOnly = false;
    mocks.query = 'view=mine-papers';
    view.rerender(<ContentLibrary resource="papers" />);
    await screen.findByRole('button', { name: '更多操作 课堂卷' });
    expect(screen.queryByRole('dialog', { name: '删除试卷' })).toBeNull();
  },
);

it.each([true,false])('only offers the paper builder when the required class permissions overlap: %s',async together=>{
  mocks.classes=[
    {scopeType:'class',scopeId:'a',permissions:['teaching.paper.read','teaching.paper.manage']},
    {scopeType:'class',scopeId:together?'a':'b',permissions:['teaching.question.read']},
  ];
  respond(path=>path.includes('/papers?')?page([]):undefined);
  render(<ContentLibrary resource="papers" />);
  await screen.findByText('平台试卷暂无试卷。');
  expect(screen.queryByRole('tab',{name:'平台题库'})).toBeNull();
  expect(Boolean(screen.queryByRole('button',{name:'创建试卷'}))).toBe(together);
});

it('names a new paper before opening its editor and only requests the paper list', async () => {
  mocks.grants = ['teaching.paper.read', 'teaching.paper.manage', 'teaching.question.read'];
  mocks.query = 'view=mine-papers&search=算法';
  const calls = respond(path => path.includes('/papers?') ? page([]) : undefined);
  render(<ContentLibrary resource="papers" />);
  fireEvent.click(screen.getByRole('button', { name: '创建试卷' }));
  let dialog = within(screen.getByRole('dialog', { name: '创建试卷' }));
  expect((dialog.getByRole('button', { name: '开始组卷' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(dialog.getByLabelText('试卷名称'), { target: { value: '取消草拟' } });
  fireEvent.click(dialog.getByRole('button', { name: '取消' }));
  expect(mocks.push).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '创建试卷' }));
  dialog = within(screen.getByRole('dialog'));
  fireEvent.change(dialog.getByLabelText('试卷名称'), { target: { value: ' 信息 & 基础 ' } });
  fireEvent.click(dialog.getByRole('button', { name: '开始组卷' }));
  const next = new URL(mocks.push.mock.lastCall![0], 'http://localhost');
  expect(next.pathname).toBe('/admin/teaching/papers/new');
  expect(next.searchParams.get('title')).toBe('信息 & 基础');
  expect(new URL(next.searchParams.get('returnTo')!, next).searchParams.get('search')).toBe('算法');
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(1));
});

it('saves a teacher-authored objective question with its explicit answer and default points', async () => {
  mocks.grants = ['teaching.question.manage', 'teaching.question.read'];
  let submitted: Record<string, unknown> | undefined;
  respond((path, method, body) => {
    if (path.endsWith('/questions') && method === 'POST') {
      submitted = body;
      return row;
    }
  });
  render(<QuestionEditor id="new" />);
  expect(screen.queryByLabelText('题名')).toBeNull();
  fireEvent.change(screen.getByLabelText('题干'), { target: { value: '哪个是网络层协议？' } });
  fireEvent.change(screen.getByLabelText('选项 1'), { target: { value: 'IP' } });
  fireEvent.change(screen.getByLabelText('选项 2'), { target: { value: 'TCP' } });
  fireEvent.click(screen.getByLabelText('正确答案 1'));
  fireEvent.change(screen.getByLabelText('默认分值'), { target: { value: '3' } });
  fireEvent.click(screen.getByRole('button', { name: '保存题目' }));
  await waitFor(() =>
    expect(submitted).toMatchObject({
      prompt: '哪个是网络层协议？',
      correctOptionIds: ['A'],
      defaultPoints: 3,
      type: 'single_choice',
    }),
  );
  expect(submitted).not.toHaveProperty('title');
  expect(mocks.push).toHaveBeenCalledWith('/admin/teaching/questions?view=mine-questions');
});

it('keeps the question title and downloadable attachment once in a read-only workspace', async () => {
  mocks.grants = ['teaching.question.read', 'teaching.question.manage'];
  mocks.readOnly = true;
  respond(path => path.endsWith('/questions/q1') ? {
    ...row, type: 'practical', prompt: '阅读资料', subquestions: [{ id: 'item', prompt: '第一题', points: 3, answers: ['示例'] }],
    attachments: [{ id: 'attachment', name: '资料.txt', size: 8 }],
  } : undefined);
  render(<QuestionEditor id="q1" />);
  const dialog = within(await screen.findByRole('dialog', { name: row.title }));
  expect(dialog.queryByLabelText('题名')).toBeNull();
  expect(dialog.queryByRole('button', { name: '保存题目' })).toBeNull();
  expect(dialog.queryByText('资料.txt')).toBeNull();
  expect(dialog.getByRole('button', { name: '下载 资料.txt' })).toBeTruthy();
});

it('names a new paper first, then confirms candidate selections across pages and filters and saves the paper', async () => {
  mocks.grants = ['teaching.paper.manage', 'teaching.question.read', 'teaching.paper.read'];
  let submitted: Record<string, unknown> | undefined;
  const first = { ...row, stemPreview: '固定版本题干' };
  const second = { ...row, id: 'q2', versionId: 'q2-v3', title: '区分会话层', defaultPoints: 2.5 };
  const calls = respond((path, method, body) => {
    if (method === 'GET' && path.includes('/questions?')) {
      const params = new URL(path, 'https://platform.invalid').searchParams;
      if (params.get('q') === 'missing') return page([]);
      return { ...page(params.get('page') === '2' ? [second] : [first]), total: 21 };
    }
    if (method === 'POST' && path.endsWith('/papers')) {
      submitted = body;
      return { id: 'p1', visibility: 'private' };
    }
  });
  render(<PaperEditor id="new" />);
  const naming = within(screen.getByRole('dialog', { name: '创建试卷' }));
  expect(calls).not.toHaveBeenCalled();
  fireEvent.change(naming.getByLabelText('试卷名称'), { target: { value: ' 协议测验 ' } });
  fireEvent.click(naming.getByRole('button', { name: '开始组卷' }));
  expect(screen.getByRole('dialog', { name: '协议测验' })).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: '试卷名称' })).toBeNull();
  expect(screen.getByRole('table', { name: '卷内题目' })).toBeTruthy();
  expect(screen.queryByRole('columnheader', { name: '知识类型' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '试卷设置' }));
  const settings = within(screen.getByRole('dialog', { name: '试卷设置' }));
  expect(settings.queryByRole('combobox', { name: '试卷可见性' })).toBeNull();
  fireEvent.click(settings.getByRole('button', { name: '取消' }));
  expect(calls).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '添加题目' }));
  const picker = within(await screen.findByRole('dialog', { name: '添加题目' }));
  fireEvent.click(await picker.findByText('固定版本题干', { exact: true }));
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  expect(picker.queryByRole('button', { name: '固定版本题干' })).toBeNull();
  fireEvent.click(await picker.findByRole('checkbox', { name: '选入固定版本题干' }));
  expect(picker.queryByRole('columnheader', { name: '知识类型' })).toBeNull();
  fireEvent.click(picker.getByRole('link', { name: '下一页' }));
  fireEvent.click(await picker.findByRole('checkbox', { name: '选入区分会话层' }));
  fireEvent.change(picker.getByLabelText('搜索候选题目'), { target: { value: 'missing' } });
  fireEvent.submit(picker.getByRole('search', { name: '筛选候选题目' }));
  expect(await picker.findByText('没有符合条件的候选题。')).toBeTruthy();
  expect(picker.getByText('本次已选 2 题')).toBeTruthy();
  fireEvent.click(picker.getByRole('button', { name: '添加所选题目' }));
  const paperTable = within(screen.getByRole('table', { name: '卷内题目' }));
  const selected = paperTable.getByRole('row', { name: /固定版本题干/ });
  fireEvent.change(within(selected).getByRole('spinbutton', { name: '固定版本题干分值' }), { target: { value: '4.25' } });
  fireEvent.click(within(selected).getByRole('button', { name: '下移' }));
  expect(screen.getByText(/2 题 · 6.75 分/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '保存试卷' }));
  await waitFor(() =>
    expect(submitted).toMatchObject({ title: '协议测验',
      items: [{ questionVersionId: 'q2-v3', points: 2.5 }, { questionVersionId: 'q-v1', points: 4.25 }] }),
  );
  expect(submitted).not.toHaveProperty('visibility');
  expect(mocks.push).toHaveBeenCalledWith('/admin/teaching/papers?view=mine-papers');
});

it('keeps both question categories in one paper and saves only the selected practical version and subquestion scores', async () => {
  mocks.grants = ['teaching.paper.manage', 'teaching.question.read', 'teaching.paper.read'];
  mocks.query = 'title=混合组卷';
  const practical = { ...row, id: 'lab', versionId: 'lab-v2', type: 'practical', title: '读取资料', hasWp: true, defaultPoints: 6 };
  const extra = { ...practical, id: 'lab-2', versionId: 'lab-2-v1', title: '核对清单', hasWp: false };
  const scoreRequests: unknown[] = [];
  let submitted: Record<string, unknown> | undefined;
  respond((path, method, body) => {
    if (path.includes('/questions?')) return page(path.includes('category=practical') ? [practical, extra] : [row]);
    if (path.endsWith('/questions/selection-scores') && method === 'POST') {
      scoreRequests.push(body.versionIds);
      return [extra, practical].map(q => ({ questionId: q.id, versionId: q.versionId,
        subquestions: [{ id: 'sub', prompt: '资料中记录的数量', points: 6 }] }));
    }
    if (path.endsWith('/questions/lab?versionId=lab-v2')) return {
      ...practical, teacherWp: '# 教师参考步骤', subquestions: [{ id: 'sub', prompt: '资料中记录的数量', answers: ['4'], points: 6 }],
    };
    if (path.endsWith('/papers') && method === 'POST') { submitted = body; return { visibility: 'private' }; }
  });
  render(<PaperEditor id="new" />);
  fireEvent.click(screen.getByRole('button', { name: '添加题目' }));
  const picker = within(await screen.findByRole('dialog', { name: '添加题目' }));
  fireEvent.click(await picker.findByRole('checkbox', { name: '选入识别网络层' }));
  fireEvent.click(picker.getByRole('button', { name: '实操题' }));
  fireEvent.click(await picker.findByRole('button', { name: '查看读取资料的 WP' }));
  expect(await screen.findByRole('heading', { name: '教师参考步骤' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回选题' }));
  fireEvent.click(await picker.findByRole('checkbox', { name: '选入读取资料' }));
  fireEvent.click(picker.getByRole('checkbox', { name: '选入核对清单' }));
  fireEvent.click(picker.getByRole('button', { name: '添加所选题目' }));
  await screen.findByRole('spinbutton', { name: '识别网络层分值' });
  expect(scoreRequests).toEqual([['lab-v2', 'lab-2-v1']]);
  fireEvent.click(screen.getByRole('button', { name: /实操题.*2/ }));
  fireEvent.click(screen.getByRole('button', { name: '读取资料小题分值' }));
  fireEvent.click(screen.getByRole('button', { name: '查看读取资料的 WP' }));
  expect(await screen.findByRole('heading', { name: '教师参考步骤' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回试卷' }));
  const scoreInput = screen.getByRole('spinbutton', { name: '读取资料小题 1 分值', description: '资料中记录的数量' });
  fireEvent.change(scoreInput, { target: { value: '0' } });
  expect(screen.getByRole('button', { name: '应用分值' }).hasAttribute('disabled')).toBe(true);
  fireEvent.change(scoreInput, { target: { value: '5.5' } });
  fireEvent.click(screen.getByRole('button', { name: '应用分值' }));
  fireEvent.click(screen.getByRole('button', { name: '保存试卷' }));
  await waitFor(() => expect(submitted?.items).toEqual([
    { questionVersionId: 'q-v1', points: 3 }, { questionVersionId: 'lab-v2', subquestionPoints: { sub: 5.5 } },
    { questionVersionId: 'lab-2-v1', subquestionPoints: { sub: 6 } },
  ]));
});

it('opens a practical question over its filtered library and requires a learner resource before saving', async () => {
  mocks.grants = ['teaching.question.manage', 'teaching.question.read'];
  mocks.query = 'view=mine-questions&category=practical&search=资料';
  let submitted: Record<string, unknown> | undefined;
  respond((path, method, body) => {
    if (path.includes('/questions?') && path.includes('category=practical')) return page([]);
    if (path.endsWith('/attachments') && method === 'POST') return {id:'file',name:'资料.txt',size:4};
    if (path.endsWith('/questions') && method === 'POST') { submitted = body; return row; }
  });
  render(<ContentLibrary resource="questions" />);
  fireEvent.click(screen.getByRole('button', { name: '新建实操题' }));
  let dialog = within(await screen.findByRole('dialog', { name: '新建实操题' }));
  fireEvent.click(dialog.getByRole('button', { name: '取消' }));
  expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('资料');
  expect(mocks.replace).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '新建实操题' }));
  dialog = within(await screen.findByRole('dialog', { name: '新建实操题' }));
  fireEvent.change(dialog.getByLabelText('题名'), { target: { value: '资料题' } });
  fireEvent.change(dialog.getByLabelText('题干'), { target: { value: '根据资料填写数量。' } });
  expect((dialog.getByLabelText('Flag 1') as HTMLTextAreaElement).value).toMatch(/^flag\{[\da-f-]{36}\}$/);
  expect((dialog.getByLabelText('Flag 1 分数') as HTMLInputElement).value).toBe('10');
  fireEvent.click(dialog.getByRole('button', { name: '添加 Flag' }));
  expect((dialog.getByLabelText('Flag 2') as HTMLTextAreaElement).value).not.toBe((dialog.getByLabelText('Flag 1') as HTMLTextAreaElement).value);
  fireEvent.click(dialog.getByRole('button', { name: '移除 Flag 2' }));
  fireEvent.change(dialog.getByLabelText('Flag 1'), { target: { value: ' A ' } });
  expect(dialog.queryByRole('button', { name: '添加等价 Flag' })).toBeNull();
  fireEvent.click(dialog.getByRole('button', { name: '保存题目' }));
  await dialog.findByText('请选择实操环境或上传至少一份题目附件。');
  expect(submitted).toBeUndefined();
  fireEvent.change(dialog.getByLabelText('上传题目附件'), { target: {files:[new File(['data'],'资料.txt')]} });
  await dialog.findByText('资料.txt');
  fireEvent.click(dialog.getByRole('button', { name: '保存题目' }));
  await waitFor(() => expect(submitted).toMatchObject({
    type: 'practical', subquestions: [{ prompt: 'Flag 1', answers: [' A '], points: 10 }], attachmentIds: ['file'],
  }));
  expect(`${window.location.pathname}${window.location.search}`).toBe('/admin/teaching/questions?view=mine-questions&category=practical');
});

it('discards a canceled pick, keeps an existing question version, and protects edits when leaving', async () => {
  mocks.grants = ['teaching.paper.manage', 'teaching.question.read', 'teaching.paper.read'];
  const stored = { ...row, id: 'p1', title: '固定版本试卷', version: 2, versionId: 'p-v2', visibility: 'private',
    items: [{ id: 'entry1', questionId: row.id, questionVersionId: 'q-v0', points: 8, question: row }],
  };
  let saved: Record<string, unknown> | undefined;
  respond((path, method, body) => {
    if (method === 'GET' && path.endsWith('/papers/p1')) return stored;
    if (method === 'GET' && path.includes('/questions?')) {
      return page([row, { ...row, id: 'removed', versionId: 'other-v1', title: '临时选中的题' }]);
    }
    if (method === 'PATCH' && path.endsWith('/papers/p1')) {
      saved = body;
      return stored;
    }
  });
  render(<PaperEditor id="p1" />);
  const original = await screen.findByRole('spinbutton', { name: '识别网络层分值' });
  fireEvent.click(screen.getByRole('button', { name: '添加题目' }));
  const picker = within(await screen.findByRole('dialog', { name: '添加题目' }));
  const pending = await picker.findByRole('checkbox', { name: '选入临时选中的题' });
  const existing = picker.getByRole('checkbox', { name: '更新识别网络层到新版', checked: false });
  expect(existing.hasAttribute('disabled')).toBe(false);
  fireEvent.click(existing);
  fireEvent.click(pending);
  fireEvent.click(picker.getByRole('button', { name: '取消' }));
  expect(screen.queryByText('临时选中的题')).toBeNull();
  fireEvent.change(original, { target: { value: '9' } });
  fireEvent.click(screen.getByRole('button', { name: '返回试卷' }));
  const guard = within(screen.getByRole('dialog', { name: '放弃未保存的修改' }));
  fireEvent.click(guard.getByRole('button', { name: '继续编辑' }));
  fireEvent.click(screen.getByRole('button', { name: '保存试卷' }));
  await waitFor(() => expect(saved).toMatchObject({ expectedVersion: 2, items: [{ questionVersionId: 'q-v0', points: 9 }] }));
});

it('opens an already named paper draft and renders a read-only revision without loading candidates', async () => {
  mocks.grants = ['teaching.paper.read', 'teaching.paper.manage', 'teaching.question.read'];
  mocks.query = new URLSearchParams({ title: '已命名试卷' }).toString();
  const calls = respond((path) => {
    if (path.endsWith('/papers/p1?versionId=p-old')) return {
      ...row, id: 'p1', title: '历史试卷', allowedActions: { edit: false },
      items: [{ id: 'entry1', questionId: row.id, questionVersionId: 'q-v0', points: 8,
        question: { ...row, prompt: '固定题干', options: [{ id: 'answer', text: '固定选项' }] },
      }],
    };
  });
  const view = render(<PaperEditor id="new" />);
  expect(screen.getByRole('dialog', { name: '已命名试卷' })).toBeTruthy();
  expect(screen.queryByRole('dialog', { name: '创建试卷' })).toBeNull();
  expect(calls).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '试卷设置' }));
  const settings = within(screen.getByRole('dialog', { name: '试卷设置' }));
  fireEvent.change(settings.getByRole('textbox', { name: '试卷名称' }), { target: { value: '改名试卷' } });
  fireEvent.click(settings.getByRole('button', { name: '应用设置' }));
  expect(screen.getByRole('dialog', { name: '改名试卷' })).toBeTruthy();
  expect(calls).not.toHaveBeenCalled();
  mocks.query = 'versionId=p-old';
  view.rerender(<PaperEditor id="p1" />);
  expect(await screen.findByRole('heading', { name: '历史试卷' })).toBeTruthy();
  expect(within(screen.getByRole('table', { name: '卷内题目' })).getByText('固定题干')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '添加题目' })).toBeNull();
  expect(screen.queryByRole('button', { name: '保存试卷' })).toBeNull();
  expect(screen.queryByRole('button', { name: '试卷设置' })).toBeNull();
  expect(calls).toHaveBeenCalledTimes(1);
});

it('opens the existing learner round, requires a saved answer before submission, and waits for publication', async () => {
  const mutations: { path: string; body: Record<string, unknown> }[] = [];
  respond((path, method, body, init) => {
    expect(init.headers).not.toHaveProperty('x-cloud-workspace-id');
    if (method === 'GET' && path.endsWith('/tasks/t1')) return task;
    if (method === 'GET' && path.endsWith('/attempts/a1')) return attempt;
    mutations.push({ path, body });
    if (method === 'PUT')
      return {
        ...attempt,
        revision: 2,
        answers: [{ questionId: 'frozen-q', selectedOptionIds: ['ip'], savedAt: now }],
      };
    if (path.endsWith('/submit')) return { ...attempt, revision: 3, state: 'submitted', scoreStatus: 'unpublished' };
  });
  render(<LearnerAssessment id="t1" />);
  const answerRoom = within(await screen.findByRole('region', { name: '题目作答' }));
  expect(answerRoom.getByRole('heading', { name: attempt.questions[0].stem })).toBeTruthy();
  expect(answerRoom.queryByText(attempt.questions[0].title)).toBeNull();
  expect(answerRoom.getByText('第 1 / 1 题 · 单选题 · 3 分')).toBeTruthy();
  expect(answerRoom.queryByText('未提交')).toBeNull();
  expect(screen.getByRole('timer', { name: '剩余时间' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '答题卡' })).toBeNull();
  expect(screen.queryByText(/^本轮截止/)).toBeNull();
  fireEvent.click(answerRoom.getByLabelText('IP'));
  fireEvent.click(screen.getByRole('button', { name: '交卷' }));
  const dirtyDialog = within(await screen.findByRole('dialog'));
  expect(dirtyDialog.getByRole('button', { name: '仅用已提交答案交卷' })).toBeTruthy();
  fireEvent.click(dirtyDialog.getByRole('button', { name: '返回作答' }));
  expect(mutations).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: '提交本题' }));
  await screen.findByRole('button', { name: '第 1 题，已提交' });
  fireEvent.click(screen.getByRole('button', { name: '交卷' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '确认交卷' }));
  expect(await screen.findByText(/考核结束后可查看成绩/)).toBeTruthy();
  expect(mutations).toEqual([
    {
      path: '/admin/learning/theory/attempts/a1/answers/frozen-q',
      body: { expectedRevision: 1, selectedOptionIds: ['ip'] },
    },
    { path: '/admin/learning/theory/attempts/a1/submit', body: { expectedRevision: 2 } },
  ]);
});

it('uses the grade-specific list for a teacher who only reads results', async () => {
  mocks.grants = ['teaching.grade.read'];
  respond((path) =>
    path.startsWith('/admin/teaching/theory/grades/tasks?')
      ? page([{ ...task, publishedAt: now, participantCount: 2 }])
      : undefined,
  );
  render(<TeacherTasks />);
  expect(await screen.findByRole('link', { name: '网络考核' })).toBeTruthy();
  const header = expectDirectoryHeader('班级任务', '班级任务列表');
  expect(header.querySelector('[data-slot="admin-page-header-actions"]')).toBeNull();
  expect(screen.queryByRole('button', { name: '创建考核' })).toBeNull();
});

it.each(['cel', 'data-dense'])('keeps the empty weekly task list directly after the read-only header in %s', async theme => {
  document.documentElement.dataset.platformTheme = theme;
  mocks.grants = ['teaching.task.read', 'teaching.task.manage', 'teaching.paper.read'];
  mocks.readOnly = true;
  mocks.query = 'kind=practice&category=mixed&scheduleDate=2026-11-20&scheduleDays=7&timeZone=Asia%2FShanghai';
  respond(path => path.includes('/tasks?') ? page([]) : undefined);
  render(<TeacherTasks />);
  await screen.findByText('没有符合条件的任务。');
  const header = expectDirectoryHeader('班级任务', '班级任务列表');
  const filters = within(header).getByRole('group', { name: '班级任务筛选' });
  expect(within(filters).getByRole('search').parentElement).toBe(filters);
  expect(within(filters).getByRole('combobox', { name: '任务类型' }).textContent).toBe('练习');
  expect(within(filters).getByRole('combobox', { name: '题卷类型' }).textContent).toBe('理论与实操');
  expect(within(filters).getByText('2026-11-20 起 7 天 · 已发布任务')).toBeTruthy();
  expect(header.querySelector('[data-slot="admin-page-header-actions"]')).toBeNull();
});

it('hides draft changes and publishing when a workspace becomes read-only', async () => {
  mocks.grants = ['teaching.task.read', 'teaching.task.manage', 'teaching.paper.read'];
  respond(path => path.endsWith('/tasks/t1') ? { ...task, classId: 'c1', phase: 'draft', publishedAt: null } : undefined);
  const view = render(<TeacherTasks id="t1" />);
  fireEvent.click(await screen.findByRole('button', { name: '发布考核' }));
  await screen.findByRole('button', { name: '确认发布' });
  mocks.readOnly = true;
  view.rerender(<TeacherTasks id="t1" />);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('button', { name: '编辑草稿' })).toBeNull();
  expect(screen.queryByRole('button', { name: '发布考核' })).toBeNull();
  expect(screen.getByRole('region', { name: '任务安排' })).toBeTruthy();
});

it('keeps the filtered task list mounted when creating and discarding a draft', async () => {
  mocks.grants = ['teaching.task.read', 'teaching.task.manage', 'teaching.paper.read', 'teaching.grade.read'];
  mocks.query = 'search=网络&page=2';
  respond(path => path.includes('/tasks?') ? { ...page([task]), total: 21, page: 2 } : page([]));
  render(<TeacherTasks />);
  const listed = await screen.findByRole('link', { name: '网络考核' });
  const header = expectDirectoryHeader('班级任务', '班级任务列表');
  expect(within(header).getByRole('button', { name: '创建练习' })).toBeTruthy();
  expect(screen.getByRole('link', { name: '第 2 页', current: 'page' })).toBeTruthy();
  expect(screen.queryByRole('combobox', { name: '任务视图' })).toBeNull();
  expect(screen.getByRole('combobox', { name: '任务类型' })).toBeTruthy();
  expect(screen.getByRole('combobox', { name: '题卷类型' })).toBeTruthy();
  const trigger = screen.getByRole('button', { name: '创建考核' });
  fireEvent.click(trigger);
  const sheet = await screen.findByRole('dialog', { name: '创建考核' });
  expect(sheet.getAttribute('data-slot')).toBe('dialog-content');
  fireEvent.change(within(sheet).getByLabelText('任务名称'), { target: { value: '暂存' } });
  fireEvent.click(within(sheet).getByRole('button', { name: '取消' }));
  const confirm = await screen.findByRole('dialog', { name: '放弃未保存的修改' });
  fireEvent.click(within(confirm).getByRole('button', { name: '放弃修改并离开' }));
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(screen.getByRole('link', { name: '网络考核' })).toBe(listed);
  expect(mocks.replace).not.toHaveBeenCalled();
});

it('opens a direct create link over the list and saves the selected paper version', async () => {
  mocks.grants = ['teaching.task.read', 'teaching.task.manage', 'teaching.paper.read'];
  mocks.query = 'paperId=p1&paperVersionId=p1-v3&classId=c1';
  const calls = respond((path, method, body) => {
    if (path.includes('/tasks?')) return page([]);
    if (path.endsWith('/classes')) return page([{ id: 'c1', name: '一班', code: 'A' }]);
    if (path.endsWith('/papers/p1?versionId=p1-v3')) return { id: 'p1', versionId: 'p1-v3', title: '指定试卷' };
    if (path.endsWith('/tasks') && method === 'POST') {
      expect(body).not.toHaveProperty('practiceFeedbackTiming');
      expect(body).not.toHaveProperty('showPracticeExplanations');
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
  await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith(expect.stringContaining('/admin/teaching/tasks/created-task?returnTo=')));
  expect(calls.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
});

it.each([
  '/admin/workbench?date=2026-11-25',
  '/admin/teaching/papers?view=mine-papers&search=期中&page=2',
])('cancels task creation back to its authorized source %s', async source => {
  mocks.grants = ['module.workbench.access', 'teaching.task.read', 'teaching.task.manage', 'teaching.paper.read'];
  mocks.query = new URLSearchParams({ returnTo: source }).toString();
  respond(() => page([]));
  render(<TeacherTasks id="new" />);
  fireEvent.click(within(await screen.findByRole('dialog', { name: '创建考核' })).getByRole('button', { name: '取消' }));
  const target = new URL(source, window.location.origin);
  expect(mocks.replace).toHaveBeenCalledWith(`${target.pathname}${target.search}`, { scroll: false });
});

it('keeps the agenda window, authorized back link, task search and page through the list and detail', async () => {
  mocks.grants = ['module.workbench.access', 'teaching.task.read', 'teaching.grade.read'];
  const workbench = '/admin/workbench?instanceView=current&date=2026-11-20';
  mocks.query = new URLSearchParams({ view: 'grades', scheduleDate: '2026-11-20', scheduleDays: '1', timeZone: 'Asia/Shanghai',
    search: '网络', page: '2', returnTo: `${workbench}&ignored=1` }).toString();
  const calls = respond((path) => {
    if (path.includes('/participants?')) return page([]);
    if (path.includes('/results?')) return page([]);
    if (path.endsWith('/tasks/t1')) return { ...task, classId: 'class', publishedAt: now };
    if (path.startsWith('/admin/teaching/theory/tasks?')) return { ...page([{ ...task, paperTitle: '网络协议复习试卷', publishedAt: now, participantCount: 4, startedParticipantCount: 2 }]), total: 45, page: 2 };
  });
  const view = render(<TeacherTasks />);
  const link = await screen.findByRole('link', { name: '网络考核' });
  expect(screen.getAllByRole('columnheader').map(header => header.textContent)).toEqual(['任务名称', '班级', '类型', '试卷', '开放时段', '已开卷人数', '状态']);
  expect([...screen.getByRole('table', { name: '班级任务列表' }).querySelectorAll('colgroup col')].map(col => (col as HTMLElement).style.width)).toEqual(['20%', '17%', '6%', '19%', '21%', '9%', '8%']);
  expect(screen.getByRole('columnheader', { name: '已开卷人数' }).getAttribute('data-align')).toBe('left');
  expect(screen.getByRole('cell', { name: '网络协议复习试卷' })).toBeTruthy();
  expect(within(screen.getByRole('cell', { name: '2' })).getByTitle('开始过本任务的学员，多轮只计一次')).toBeTruthy();
  const { url: listUrl, pathname: listPathname } = parseTestApiUrl(calls.mock.calls[0][0]);
  expect(listPathname).toBe('/admin/teaching/theory/tasks');
  expect(Object.fromEntries(listUrl.searchParams)).toMatchObject({
    scheduleDate: '2026-11-20', scheduleDays: '1', timeZone: 'Asia/Shanghai', page: '2', search: '网络',
  });
  expect(screen.getByRole('link', { name: '返回工作台' }).getAttribute('href')).toBe(workbench);
  expect(within(expectDirectoryHeader('班级任务', '班级任务列表')).getByText('2026-11-20 · 已发布任务')).toBeTruthy();
  const detailUrl = new URL(link.getAttribute('href')!, 'https://test.invalid');
  const listReturn = detailUrl.searchParams.get('returnTo')!;
  expect(Object.fromEntries(new URL(listReturn, 'https://test.invalid').searchParams)).toMatchObject({
    scheduleDate: '2026-11-20', scheduleDays: '1', timeZone: 'Asia/Shanghai', page: '2', search: '网络', returnTo: workbench,
  });
  mocks.query = detailUrl.search;
  view.rerender(<TeacherTasks id="t1" />);
  expect(screen.getByRole('link', { name: '返回任务' }).getAttribute('href')).toBe(listReturn);
  mocks.query = new URLSearchParams({ returnTo: workbench }).toString();
  view.rerender(<TeacherTasks id="t1" />);
  expect(screen.getByRole('link', { name: '返回工作台' }).getAttribute('href')).toBe(workbench);
  for (const unsafe of ['//example.invalid/admin/workbench', 'https://example.invalid/admin/teaching/tasks', '/admin/workbench/accounts']) {
    mocks.query = new URLSearchParams({ returnTo: unsafe }).toString();
    view.rerender(<TeacherTasks id="t1" />);
    expect(screen.getByRole('link', { name: '返回任务' }).getAttribute('href')).toBe('/admin/teaching/tasks');
  }
  await screen.findByRole('heading', { name: '网络考核' });
});

it.each([
  { practical: 0, granted: true, resources: true },
  { practical: 1, granted: false, resources: true },
  { practical: 1, granted: true, resources: true },
  { practical: 1, granted: true, resources: false },
])('links to actual scoped task instances for practical=$practical, grant=$granted, resources=$resources', async ({ practical, granted, resources }) => {
  mocks.grants = ['teaching.task.read', ...(granted ? ['teaching.instance.read'] : [])];
  const resourceCalls: string[] = [];
  respond(path => {
    if (path.endsWith('/tasks/t1')) return { ...task, classId: 'c1', publishedAt: now, opensAt: now, practicalQuestionCount: practical };
    if (path.includes('/participants?')) return page([]);
    if (path.startsWith('/admin/teaching/instances/')) {
      resourceCalls.push(path);
      const url = new URL(path, 'https://platform.test');
      expect(url.pathname).toBe('/admin/teaching/instances/task/t1/summary');
      expect(url.searchParams.get('classId')).toBe('c1');
      return { single: { current: 0, history: Number(resources) }, range: { current: Number(resources), history: 0 } };
    }
  });
  render(<TeacherTasks id="t1" />);
  await screen.findByRole('heading', { name: '网络考核' });
  if (practical && granted && resources) {
    for (const [name, endpoint, view] of [['单机实例', 'instances', 'history'], ['编排实例', 'ranges', 'current']]) {
      const href = new URL((await screen.findByRole('link', { name })).getAttribute('href')!, 'https://platform.test');
      expect(href.pathname).toBe(`/admin/teaching/${endpoint}`);
      expect(Object.fromEntries(href.searchParams)).toMatchObject({ view, taskId: 't1', classId: 'c1' });
      expect(href.searchParams.get('returnTo')).toContain('/admin/teaching/tasks/t1?');
    }
    expect(resourceCalls).toHaveLength(1);
  } else {
    if (practical && granted) await waitFor(() => expect(resourceCalls).toHaveLength(1));
    expect(screen.queryByRole('link', { name: '单机实例' })).toBeNull();
    expect(screen.queryByRole('link', { name: '编排实例' })).toBeNull();
    if (!practical || !granted) expect(resourceCalls).toHaveLength(0);
  }
});

it.each([false, true])('shows both dates only when a task crosses midnight (%s)', async crossesMidnight => {
  mocks.grants = ['teaching.task.read'];
  const opens = new Date(2030, 3, 1, 9, 5);
  const closes = new Date(2030, 3, crossesMidnight ? 2 : 1, 10, 15);
  respond(() => ({ ...task, phase: 'draft', opensAt: opens.toISOString(), closesAt: closes.toISOString(), publishedAt: null }));
  render(<TeacherTasks id="t1" />);
  const summary = await screen.findByRole('region', { name: '任务安排' });
  const times = summary.querySelectorAll('time');
  expect(times[0].textContent).toMatch(/2030.*09:05$/);
  expect(times[1].textContent).toMatch(crossesMidnight ? /2030.*02.*10:15$/ : /^10:15$/);
});

it('shows the earlier whole-class deadline and marks a nonstarter absent once the task ends', async () => {
  mocks.grants = ['teaching.task.read'];
  respond(path => path.includes('/participants?')
    ? page([{ userId: 'absent', username: '未作答学员', status: 'not_started', usedAttempts: 0, latestEndedAt: null }])
    : { ...task, phase: 'ended', classId: 'a', publishedAt: now, opensAt: '2026-11-18T05:49:52Z',
      closesAt: '2026-11-18T05:53:01Z', durationMinutes: 180, participantCount: 1 });
  render(<TeacherTasks id="t1" />);
  await screen.findByText('未参加');
  expect(screen.getByText('以考核截止为限')).toBeTruthy();
  expect(screen.queryByText(/180 分钟/)).toBeNull();
  expect(screen.queryByRole('columnheader', { name: '成绩' })).toBeNull();
  expect(screen.queryByRole('columnheader', { name: '操作' })).toBeNull();
});

it('updates grades in the roster and opens each round with its saved question times from a legacy grade link', async () => {
  mocks.query = 'view=grades';
  mocks.classes = [
    { scopeType: 'class', scopeId: 'a', permissions: ['teaching.task.read'] },
    { scopeType: 'class', scopeId: 'b', permissions: ['teaching.grade.read', 'teaching.grade.publish'] },
  ];
  const summary = {
    ...task,
    classId: 'b',
    className: '二班',
    phase: 'ended',
    paperTitle: '协议卷',
    description: '本班作答说明正文。',
    publishedAt: now,
    resultsPublishedAt: null,
    revision: 8,
    participantCount: 1,
  };
  const practical = {
    id: 'practical-q', type: 'practical', title: '定位日志', stem: '查看日志并提交结果。', points: 2, options: [],
    subquestions: [
      { id: 'practical-q:first', prompt: '事件编号', points: 1 },
      { id: 'practical-q:second', prompt: '来源编号', points: 1 },
    ],
  };
  const submittedAt = '2030-04-01T12:04:37Z';
  let scored = false;
  const calls = respond((path, method) => {
    if (path.endsWith('/tasks/t1') && method === 'GET')
      return { ...summary, resultsPublishedAt: now };
    if (path.includes('/graded-roster?')) return page([{
      userId: 'student', username: '末轮收卷学员', usedAttempts: 2, latestAttemptId: 'second',
      status: scored ? 'submitted' : 'grading', latestEndedAt: scored ? now : null,
      grade: { attemptId: scored ? 'first' : 'second', score: scored ? 3 : null, totalPoints: 5, status: scored ? 'scored' : 'not_graded' },
    }]);
    if (path.endsWith('/results/first')) return {
      ...attempt, state: 'submitted', scoreStatus: 'scored', score: 3, totalPoints: 5,
      questions: [...attempt.questions, practical],
      answers: [{ questionId: 'frozen-q', selectedOptionIds: ['ip'], savedAt: now },
        { questionId: 'practical-q:first', selectedOptionIds: [], textAnswer: 'value', savedAt: submittedAt },
        { questionId: 'practical-q:second', selectedOptionIds: [], textAnswer: '', savedAt: submittedAt }],
      items: [{ questionId: 'frozen-q', score: 3 }, { questionId: 'practical-q:first', score: 0 }, { questionId: 'practical-q:second', score: 0 }],
      previousAttemptId: null, nextAttemptId: 'second',
    };
    if (path.endsWith('/results/second')) return {
      ...attempt, number: 2, state: 'auto_submitted', scoreStatus: 'scored', score: 0, totalPoints: 3,
      items: [{ questionId: 'frozen-q', score: 0 }], previousAttemptId: 'first', nextAttemptId: null,
    };
  });
  render(<TeacherTasks id="t1" />);
  const roster = within(await screen.findByRole('table', { name: '参加名单' }));
  await roster.findByText('待判分');
  expect(screen.queryByText(/本班作答说明正文|参加资格|整轮成绩|作答与成绩/)).toBeNull();
  expect(screen.queryByRole('button', { name: '发布成绩' })).toBeNull();
  expect(screen.queryByRole('button', { name: '刷新' })).toBeNull();
  scored = true;
  fireEvent(document, new Event('visibilitychange'));
  await roster.findByText('3 / 5');
  expect(calls.mock.calls.some(([path]) => path.includes('/results/'))).toBe(false);
  const details = roster.getByRole('button', { name: '查看成绩详情', description: '末轮收卷学员' });
  const identity = within(roster.getByRole('cell', { name: /^末轮收卷学员/ }));
  expect(identity.getByText('末轮收卷学员')).toBeTruthy();
  expect(identity.getByText('已交卷 · 已用 2 次')).toBeTruthy();
  expect(identity.getByText('成绩 3 / 5')).toBeTruthy();
  details.focus();
  fireEvent.click(details);
  const dialog = within(await screen.findByRole('dialog', { name: '末轮收卷学员 · 成绩详情' }));
  await dialog.findByText('第 1 轮');
  const theory = within(dialog.getByRole('row', { name: /哪项是网络层协议/ }));
  const flag = within(dialog.getByRole('row', { name: /定位日志 · 事件编号/ }));
  expect(theory.getByText('3 / 3')).toBeTruthy();
  expect(flag.getByText('0 / 1')).toBeTruthy();
  expect(theory.getByText(/\d{2}:\d{2}:\d{2}/).getAttribute('datetime')).toBe(now);
  expect(flag.getByText(/\d{2}:\d{2}:\d{2}/).getAttribute('datetime')).toBe(submittedAt);
  expect(within(dialog.getByRole('row', { name: /来源编号/ })).getByText('未提交')).toBeTruthy();
  fireEvent.click(dialog.getByRole('button', { name: '下一轮' }));
  await dialog.findByText('第 2 轮');
  expect(dialog.getByText('0 / 3 分')).toBeTruthy();
  fireEvent.click(dialog.getByRole('button', { name: '关闭' }));
  await waitFor(() => expect(document.activeElement).toBe(details));
  expect(calls.mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(true);
  expect(calls.mock.calls.some(([path]) => /\/participants\?|\/results\?/.test(path))).toBe(false);
});

it('hands in the confirmed revision alone when the learner chooses to discard a draft', async () => {
  const writes: { method: string; body: unknown }[] = [];
  respond((path, method, body) => {
    if (path.endsWith('/tasks/t1')) return task;
    if (method === 'GET') return attempt;
    writes.push({ method, body });
    return { ...attempt, revision: 2, state: 'submitted', scoreStatus: 'unpublished' };
  });
  render(<LearnerAssessment id="t1" />); fireEvent.click(await screen.findByLabelText('IP'));
  fireEvent.click(screen.getByRole('button', { name: '交卷' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '仅用已提交答案交卷' }));
  await screen.findByText(/考核结束后可查看成绩/);
  expect(writes).toEqual([{ method: 'POST', body: { expectedRevision: 1 } }]);
});

it('reloads the confirmed server answer after a conflicting save without submitting the stale selection', async () => {
  let reads = 0;
  respond((path, method) => {
    if (path.endsWith('/tasks/t1')) return task;
    if (path.endsWith('/attempts/a1') && method === 'GET') {
      reads++;
      return reads === 1
        ? attempt
        : { ...attempt, revision: 2, answers: [{ questionId: 'frozen-q', selectedOptionIds: ['tcp'], savedAt: now }] };
    }
    if (method === 'PUT')
      return new Response(JSON.stringify({ message: '作答已在另一页面更新，请重新载入。' }), { status: 409 });
  });
  render(<LearnerAssessment id="t1" />);
  fireEvent.click(await screen.findByLabelText('IP'));
  fireEvent.click(screen.getByRole('button', { name: '提交本题' }));
  expect(await screen.findByText('作答已在另一页面更新，请重新载入。')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '重试保存' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '核对已提交答案' }));
  await screen.findByText('已修改，未提交');
  expect((screen.getByLabelText('IP') as HTMLInputElement).checked).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '撤销修改' }));
  await waitFor(() => expect((screen.getByLabelText('TCP') as HTMLInputElement).checked).toBe(true));
  expect(reads).toBe(2);
});

it('confirms a whole multiple choice selection once, reconciles a lost receipt and restores practice feedback', async () => {
  const multi = { ...attempt, kind: 'practice', questions: attempt.questions.map(q => ({ ...q, type: 'multiple_choice' })) };
  const writes: unknown[] = [];
  let confirmed = false;
  respond((path, method, body) => {
    if (path.endsWith('/tasks/t1')) return { ...task, kind: 'practice' };
    if (method === 'GET') return confirmed ? { ...multi, revision: 2, answers: [{ questionId: 'frozen-q', selectedOptionIds: ['ip', 'tcp'], savedAt: now, correct: false }] } : multi;
    writes.push(body); confirmed = true;
    return new Response(JSON.stringify({ message: '回执暂不可用。' }), { status: 503 });
  });
  const view = render(<LearnerAssessment id="t1" />);
  fireEvent.click(await screen.findByLabelText('IP')); fireEvent.click(screen.getByLabelText('TCP'));
  expect(writes).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: '提交本题' }));
  await screen.findByText('回执暂不可用。');
  expect((screen.getByRole('button', { name: '交卷' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '核对已提交答案' }));
  await screen.findByText('已提交 · 错误');
  expect(writes).toEqual([{ expectedRevision: 1, selectedOptionIds: ['ip','tcp'] }]);
  view.unmount(); render(<LearnerAssessment id="t1" />);
  await screen.findByText('已提交 · 错误');
  expect((screen.getByLabelText('TCP') as HTMLInputElement).checked).toBe(true);
});

it.each(['single_choice','true_false'])('submits practice %s immediately and shows only confirmed feedback', async type => {
  const prac = { ...attempt, kind: 'practice', questions: attempt.questions.map(q => ({ ...q, type })) };
  let resolve!: () => void;
  const gate = new Promise<void>(done => { resolve = done; });
  respond(async (path, method) => {
    if (path.endsWith('/tasks/t1')) return { ...task, kind: 'practice' };
    if (method === 'GET') return prac;
    await gate; return { ...prac, revision: 2, answers: [{ questionId: 'frozen-q', selectedOptionIds: ['ip'], savedAt: now, correct: true }] };
  });
  render(<LearnerAssessment id="t1" />); fireEvent.click(await screen.findByLabelText('IP'));
  expect(screen.queryByText('已提交 · 正确')).toBeNull();
  await act(async () => resolve()); await screen.findByText('已提交 · 正确');
});

it.each(['practice', 'assessment'])('explicitly submits each exact Flag and divides partial and complete %s answers', async kind => {
  const practical = { ...attempt, kind, questions: [{ ...attempt.questions[0], type: 'practical', options: [], title: '附件读题',
    subquestions: [{ id: 'group:first', prompt: '第一个标签', points: 1 }, { id: 'group:second', prompt: '第二个标签', points: 2 }] }] };
  const answers: { questionId: string; textAnswer: unknown; selectedOptionIds: string[]; savedAt: string; correct: boolean }[] = [];
  const revisions: unknown[] = [];
  respond((path, method, body) => {
    if (path.endsWith('/tasks/t1')) return { ...task, kind, category: 'practical' };
    if (path.endsWith('/instances')) return { items: [] };
    if (method === 'GET') return practical;
    revisions.push(body.expectedRevision);
    answers.push({ questionId: decodeURIComponent(path.split('/').at(-1)!), textAnswer: body.textAnswer, selectedOptionIds: [], savedAt: now, correct: answers.length === 0 });
    return { ...practical, revision: 1 + answers.length, answers };
  });
  render(<LearnerAssessment id="t1" />);
  const answerRoom = within(await screen.findByRole('region', { name: '题目作答' }));
  expect(answerRoom.getByRole('heading', { name: practical.questions[0].stem })).toBeTruthy();
  expect(answerRoom.queryByText('附件读题')).toBeNull();
  fireEvent.change(await screen.findByRole('textbox', { name: /第一个标签/ }), { target: { value: ' A ' } });
  expect(revisions).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: '提交 Flag 1' }));
  await screen.findByRole('button',{name:'第 1 题，部分已提交'});
  fireEvent.change(screen.getByRole('textbox', { name: /第二个标签/ }), { target: { value: 'a' } });
  fireEvent.click(screen.getByRole('button', { name: '提交 Flag 2' }));
  await screen.findByRole('button',{name:'第 1 题，已提交'});
  expect(Boolean(screen.queryByText('已提交 · 正确'))).toBe(kind === 'practice');
  expect(Boolean(screen.queryByText('已提交 · 错误'))).toBe(kind === 'practice');
  expect(revisions).toEqual([1, 2]);
  expect(answers).toMatchObject([{ questionId: 'group:first', textAnswer: ' A ' }, { questionId: 'group:second', textAnswer: 'a' }]);
});

it.each(['assessment', 'practice'])('operates only the bound host from a practical %s question', async kind => {
  const endpoint = '/admin/learning/theory/attempts/a1/questions/frozen-q/instances';
  const active = { ...attempt, kind, questions: [{ ...attempt.questions[0], type: 'practical', options: [] }] };
  let stopped = false;
  const posts: unknown[] = [];
  respond((path, method, body) => {
    if (path.endsWith('/tasks/t1')) return { ...task, kind };
    if (path.endsWith('/attempts/a1')) return active;
    if (path === endpoint) return { items: [{ id: 'bound', name: '本题单机', version: stopped ? 'v2' : 'v1',
      state: stopped ? 'economical_stopped' : 'running', action: stopped ? 'resume' : 'economical_stop' }] };
    if (method === 'POST' && path === `${endpoint}/bound/power`) {
      posts.push(body);
      stopped = body.action === 'economical_stop';
      return { action: body.action, requestId: body.requestId, status: 'succeeded' };
    }
  });
  render(<LearnerAssessment id="t1" />);
  for (const action of ['节省停机', '恢复开机']) {
    fireEvent.click(await screen.findByRole('button', { name: action }));
    fireEvent.click(screen.getByRole('button', { name: `确认${action}` }));
    await screen.findByText(`${action}已完成。`);
  }
  expect(posts).toEqual([{ action: 'economical_stop', expectedVersion: 'v1', requestId: expect.any(String) },
    { action: 'resume', expectedVersion: 'v2', requestId: expect.any(String) }]);
});

it('edits the original draft and lists a named learner in the frozen roster after publication', async () => {
  mocks.grants = ['teaching.task.read', 'teaching.task.manage'];
  let published = false;
  const base = {
    ...task,
    classId: 'class',
    paperTitle: '协议卷',
    paperVersionId: 'p1-v1',
    opensAt: now,
    durationMinutes: 15,
    revision: 4,
    eligibleParticipantCount: 2,
    participantCount: 0,
  };
  respond((path, method, body) => {
    if (path.endsWith('/tasks/t1') && method === 'PATCH') {
      expect(body.expectedRevision).toBe(4);
      expect(body.closesAt).toBe('2031-05-01T12:15:00.000Z');
      expect(body.opensAt).toBe(now);
      expect(body.paperVersionId).toBe('p2-v1');
      expect(body.maxAttempts).toBe(3);
      expect(body).not.toHaveProperty('classId');
      base.revision = 5;
      base.closesAt = String(body.closesAt);
      base.paperTitle = '备用卷';
      base.paperVersionId = 'p2-v1';
      return base;
    }
    if (path.includes('/papers?')) return page([{ id: 'p2', versionId: 'p2-v1', title: '备用卷', questionCount: 1, totalPoints: 5 }]);
    if (path.endsWith('/tasks/t1') && method === 'GET')
      return {
        ...base,
        phase: published ? 'open' : 'draft',
        publishedAt: published ? now : null,
        participantCount: published ? 2 : 0,
      };
    if (path.endsWith('/publish')) {
      expect(body.expectedRevision).toBe(5);
      published = true;
      return { ...base, publishedAt: now };
    }
    if (path.includes('/participants?'))
      return page([{ userId: 'u', username: '学员丙', status: 'not_started', usedAttempts: 0, latestEndedAt: null }]);
  });
  render(<TeacherTasks id="t1" />);
  await screen.findByRole('region', { name: '任务安排' });
  expect(screen.queryByText(/预计可参加/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '编辑草稿' }));
  expect(screen.queryByRole('combobox', { name: '目标班级' })).toBeNull();
  fireEvent.change(screen.getByRole('spinbutton', { name: '最多作答次数' }), { target: { value: '3' } });
  fireEvent.click(screen.getByRole('button', { name: '更换试卷' }));
  let picker = within(await screen.findByRole('dialog', { name: '选择试卷' }));
  const alternate = await picker.findByRole('radio', { name: '选择 备用卷' });
  fireEvent.click(picker.getByText('备用卷'));
  expect(alternate).toHaveProperty('checked', true);
  fireEvent.click(picker.getByRole('button', { name: '取消' }));
  expect(screen.getByRole('spinbutton', { name: '最多作答次数' })).toHaveProperty('value', '3');
  fireEvent.click(screen.getByRole('button', { name: '更换试卷' }));
  picker = within(await screen.findByRole('dialog', { name: '选择试卷' }));
  expect(picker.getByText('已选 协议卷')).toBeTruthy();
  fireEvent.click(await picker.findByRole('radio', { name: '选择 备用卷' }));
  fireEvent.click(picker.getByRole('button', { name: '确认试卷' }));
  const moment = new Date('2031-05-01T12:15:00Z');
  const local = new Date(moment.getTime() - moment.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  fireEvent.change(screen.getByLabelText('截止时间', { exact: true }), { target: { value: local } });
  fireEvent.click(screen.getByRole('button', { name: '保存草稿' }));
  fireEvent.click(await screen.findByRole('button', { name: '发布考核' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '确认发布' }));
  expect(await screen.findByText('学员丙')).toBeTruthy();
  expect(screen.getByText('尚未开始')).toBeTruthy();
});

it('shows the current practice list, a resumable round, and unlimited repeat entry', async () => {
  respond(path => path.includes('/learning/theory/tasks?') && path.includes('kind=practice') ? {
    ...page([
      { ...task, kind: 'practice', title: '可再次进入', resultStatus: 'available', usedAttempts: 3, maxAttempts: null, activeAttemptId: null, canStart: true, phase: 'open',
        opensAt: new Date(2030, 1, 4, 21, 5).toISOString(), closesAt: new Date(2030, 1, 5, 1, 2).toISOString() },
      { ...task, kind: 'practice', id: 'running', title: '继续本轮', resultStatus: 'available', usedAttempts: 1, maxAttempts: null, activeAttemptId: 'round1', phase: 'open' },
    ]), serverNow: now,
  } : undefined);
  render(<LearnerAssessment kind="practice" />);
  expect(await screen.findByRole('table', { name: '我的练习列表' })).toBeTruthy();
  const header = expectDirectoryHeader('我的练习', '我的练习列表');
  expect(within(header).getByRole('link', { name: '成绩与记录' })).toBeTruthy();
  expect(screen.getByRole('link', { name: '再次练习' }).getAttribute('href')).toBe('/admin/assessment/t1?kind=practice');
  expect(screen.getByRole('link', { name: '继续作答' }).getAttribute('href')).toBe('/admin/assessment/running?kind=practice');
  expect(screen.getAllByRole('link', { name: '查看成绩' })).toHaveLength(2);
  expect(screen.getAllByRole('columnheader').map(header => header.textContent)).toEqual(['练习', '班级', '题目构成', '开放时段', '已练次数', '成绩', '状态', '操作']);
  expect([...screen.getByRole('table', { name: '我的练习列表' }).querySelectorAll('colgroup col')].map(col => (col as HTMLElement).style.width)).toEqual(['20%', '16%', '9%', '20%', '8%', '9%', '9%', '9%']);
  expect(screen.getByRole('columnheader', { name: '已练次数' }).getAttribute('data-align')).toBe('left');
  const times = screen.getByRole('row', { name: /可再次进入/ }).querySelectorAll('time');
  expect(times[0].textContent).toMatch(/2030.*21:05$/);
  expect(times[1].textContent).toMatch(/2030.*01:02$/);
});

it('keeps learner search, date, status and reset together when no assessments match', async () => {
  mocks.query = 'search=期末&phase=scheduled&date=2026-11-20';
  respond(path => path.includes('/learning/theory/tasks?') ? { ...page([]), serverNow: now } : undefined);
  render(<LearnerAssessment />);
  await screen.findByText('没有符合筛选条件的考核。');
  const header = expectDirectoryHeader('我的考核', '我的考核列表');
  const filters = within(header).getByRole('group', { name: '我的考核筛选' });
  expect(within(filters).getByRole('search').parentElement).toBe(filters);
  expect(within(filters).getByLabelText('开放日期')).toBeTruthy();
  expect(within(filters).getByRole('combobox', { name: '考核状态' }).textContent).toBe('待开始');
  fireEvent.click(within(filters).getByRole('button', { name: '清除筛选' }));
  expect(window.location.pathname + window.location.search).toBe('/admin/assessment');
});

it('keeps the source page when the learner opens an assessment or its results', async () => {
  mocks.query = 'page=2';
  respond(path => path.startsWith('/admin/learning/theory/tasks?') && new URL(path, 'http://localhost').searchParams.get('page') === '2' ? {
    ...page([{ ...task, phase: 'ended', resultStatus: 'available', activeAttemptId: null }]), total: 21, serverNow: now,
  } : undefined);
  const view = render(<LearnerAssessment />);
  const detail = await screen.findByRole('link', { name: task.title });
  expectDirectoryHeader('我的考核', '我的考核列表');
  expect(detail.getAttribute('href')).toBe('/admin/assessment/t1?fromPage=2');
  const score = screen.getByRole('link', { name: '查看成绩' }).getAttribute('href')!;
  view.unmount();
  mocks.query = score.split('?')[1];
  respond(path => path.startsWith('/admin/learning/theory/records?') ? { ...page([]), serverNow: now } : undefined);
  render(<LearnerAssessment records />);
  expect(screen.getByRole('link', { name: '返回我的考核' }).getAttribute('href')).toBe('/admin/assessment?page=2');
  expect(await screen.findByText('暂无可查看的成绩。')).toBeTruthy();
  expectDirectoryHeader('本场考核成绩', '我的任务成绩');
});

it('opens only the finished learner task with a visible score and distinguishes a nonparticipant', async () => {
  respond(path => path.startsWith('/admin/learning/theory/tasks?') ? {
    ...page([
      { ...task, phase: 'ended', resultStatus: 'available', canStart: false, activeAttemptId: null },
      { ...task, id: 'other', title: '另一场考核', phase: 'ended', resultStatus: 'not_started', canStart: false, activeAttemptId: null, usedAttempts: 0 },
    ]), serverNow: now,
  } : undefined);
  render(<LearnerAssessment />);
  expect((await screen.findByRole('link', { name: '查看成绩' })).getAttribute('href')).toBe('/admin/assessment/records?taskId=t1');
  expect(within(screen.getByRole('row', { name: /另一场考核/ })).getByText('未参加')).toBeTruthy();
});

it('shows a scored zero in the open records page at the server boundary without manual publication', async () => {
  mocks.query = 'taskId=t1';
  let reads = 0;
  const start = Date.parse(now);
  const calls = respond((path, method) => {
    if (method !== 'GET' || !path.startsWith('/admin/learning/theory/records?') || !path.endsWith('taskId=t1')) return undefined;
    if (++reads === 1) return { ...page([]), serverNow: now, nextCheckAt: new Date(start + 180).toISOString() };
    return { ...page([{ attemptId: 'a1', taskId: 't1', taskTitle: '网络考核', className: '一班', number: 1,
      score: 0, totalPoints: 3, aggregation: 'highest', aggregateScore: null, endedAt: now, items: [] }]),
      serverNow: new Date(start + 200).toISOString(), nextCheckAt: null };
  });
  render(<LearnerAssessment records />);
  await screen.findByText('开放时段结束并完成判分后，成绩会自动显示。');
  expect(screen.queryByText('0 / 3')).toBeNull();
  expect(await screen.findByText('0 / 3')).toBeTruthy();
  expect(screen.getByText('待核算')).toBeTruthy();
  expect(calls).toHaveBeenCalledTimes(2);
});

it('shows the available duration limited by class expiry rather than the configured thirty minutes', async () => {
  respond((path) =>
    path.endsWith('/tasks/t1')
      ? {
          ...task,
          activeAttemptId: null,
          canStart: true,
          opensAt: '2030-04-01T11:00:00Z',
          serverNow: '2030-04-01T12:00:00Z',
          closesAt: '2030-04-01T13:00:00Z',
          durationMinutes: 30,
        }
      : undefined,
  );
  render(<LearnerAssessment id="t1" />);
  expect(await screen.findByText(/现在开始可用 6 分 30 秒/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '开始作答' }));
  const confirm = within(await screen.findByRole('dialog', { name: '开始考核' }));
  expect(confirm.getByText(/可用 6 分 30 秒/)).toBeTruthy();
  expect(confirm.getByRole('button', { name: '确认开始' })).toBeTruthy();
  fireEvent.click(confirm.getByRole('button', { name: '取消' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});


it('reads only a selected and authorized practice round explanation', async () => {
  mocks.query = 'kind=practice';
  const item = { questionId: 'q1', title: '资料', score: 1, possiblePoints: 2 };
  const first = { attemptId: 'done', taskId: 't1', kind: 'practice', number: 1, taskTitle: '有解析的轮次',
    className: '一班', score: 1, totalPoints: 2, aggregateScore: 1, aggregation: 'highest', endedAt: now, hasExplanations: true, items: [item] };
  const detailReads: string[] = [];
  respond(path => {
    if (path.includes('/records?')) return { ...page([first, { ...first, attemptId: 'old', taskTitle: '无解析的轮次', hasExplanations: false }]), serverNow: now };
    detailReads.push(path);
    if (path.endsWith('/records/done')) return { ...first, items: [{ ...item, learnerExplanation: '先检查资料中的日期。' }] };
  });
  render(<LearnerAssessment records />);
  fireEvent.click(await screen.findByRole('button', { name: '无解析的轮次' }));
  expect(detailReads).toEqual([]);
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  fireEvent.click(screen.getByRole('button', { name: '有解析的轮次' }));
  expect(await screen.findByText('先检查资料中的日期。')).toBeTruthy();
  expect(detailReads).toEqual(['/admin/learning/theory/records/done']);
});

it('rechecks the original release after acceptance and keeps a reboot receipt distinct from completion', async () => {
  const endpoint = '/admin/learning/theory/attempts/a1/questions/frozen-q/instances';
  const posts = new Map<string, Record<string, unknown>>();
  let destroyed = false;
  respond((path, method, body) => {
    if (path.endsWith('/tasks/t1')) return { ...task, kind: 'practice' };
    if (path.endsWith('/attempts/a1')) return { ...attempt, kind: 'practice', questions: [{ ...attempt.questions[0], type: 'practical', options: [] }] };
    if (path === endpoint) return { items: [{ id: 'bound', name: '本题单机', version: 'v1', state: destroyed ? 'destroyed' : 'running', action: null, canReboot: !destroyed, canRelease: !destroyed }] };
    if (method === 'POST') {
      posts.set(path, body);
      return { requestId: body.requestId, status: path.endsWith('/release') ? 'pending_destroy' : 'accepted' };
    }
    if (path.includes('/release/')) { destroyed = true; return { requestId: posts.get(`${endpoint}/bound/release`)!.requestId, status: 'destroyed' }; }
  });
  render(<LearnerAssessment id="t1" />);
  fireEvent.click(await screen.findByRole('button', { name: '重启' }));
  fireEvent.click(screen.getByRole('button', { name: '确认重启' }));
  await screen.findByText('重启请求已受理。');
  expect(screen.queryByText('重启已完成。')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '销毁靶机' }));
  expect(screen.getByText(/销毁后数据不可恢复/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(posts.size).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: '销毁靶机' }));
  fireEvent.click(screen.getByRole('button', { name: '确认销毁靶机' }));
  await screen.findByText('销毁请求已受理。');
  fireEvent.click(screen.getByRole('button', { name: '核对原销毁请求' }));
  await screen.findByText('靶机已回收。');
  expect([...posts.keys()]).toEqual([`${endpoint}/bound/reboot`,`${endpoint}/bound/release`]);
  for (const body of posts.values()) expect(body).toEqual({ expectedVersion: 'v1', requestId: expect.any(String) });
});

it('keeps an ambiguous reboot on its original request and ignores a late receipt after the learner changes rounds', async () => {
  const base = '/admin/learning/theory/attempts';
  const oldEndpoint = `${base}/first/questions/frozen-q/instances`;
  const newEndpoint = `${base}/second/questions/frozen-q/instances`;
  const host = { id: 'bound', name: '本题练习机', version: 'original', state: 'running', action: null, canReboot: true };
  let originalId = '';
  let resolveLate!: (result: { requestId: string; status: string }) => void;
  let checkSignal: AbortSignal | null | undefined;
  const posts: string[] = [];
  const check = new Promise<{ requestId: string; status: string }>(resolve => { resolveLate = resolve; });
  const calls = respond((path, method, body, init) => {
    if (path.endsWith('/tasks/t1')) return { ...task, kind: 'practice' };
    if (path === `${base}/first` || path === `${base}/second`) return { ...attempt, id: path.split('/').at(-1), kind: 'practice', questions: [{ ...attempt.questions[0], type: 'practical', options: [] }] };
    if (path === oldEndpoint || path === newEndpoint) return { items: [{ ...host, name: path === newEndpoint ? '新一轮练习机' : host.name }] };
    if (path === `${oldEndpoint}/bound/reboot` && method === 'POST') {
      posts.push(path); originalId = String(body.requestId);
      return { requestId: originalId, status: 'needs_review' };
    }
    if (path === `${oldEndpoint}/bound/reboot/${originalId}`) { checkSignal = init.signal; return check; }
  });
  mocks.query = 'attempt=first';
  const view = render(<LearnerAssessment id="t1" />);
  fireEvent.click(await screen.findByRole('button', { name: '重启' }));
  fireEvent.click(screen.getByRole('button', { name: '确认重启' }));
  await screen.findByText('请求结果待核验。');
  expect(screen.queryByRole('button', { name: '重启' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '核对原重启请求' }));
  await waitFor(() => expect(checkSignal).toBeTruthy());
  mocks.query = 'attempt=second';
  view.rerender(<LearnerAssessment id="t1" />);
  await screen.findByText('新一轮练习机');
  expect(checkSignal?.aborted).toBe(true);
  await act(async () => resolveLate({ requestId: originalId, status: 'accepted' }));
  expect(screen.queryByText('重启请求已受理。')).toBeNull();
  expect(screen.getByRole('button', { name: '重启' })).toBeTruthy();
  expect(posts).toEqual([`${oldEndpoint}/bound/reboot`]);
  expect(calls.mock.calls.some(([url]) => String(url).includes(`${newEndpoint}/bound/reboot/`))).toBe(false);
});

it('restores and changes the feedback policy on an existing practice draft', async () => {
  mocks.grants = ['teaching.task.read', 'teaching.task.manage', 'teaching.paper.read'];
  const draft = { ...task, kind: 'practice', phase: 'draft', publishedAt: null, classId: 'c', paperTitle: '资料卷',
    paperVersionId: 'p-v1', opensAt: now, closesAt: deadline, revision: 3, aggregation: 'highest',
    practiceFeedbackTiming: 'after_submit', showPracticeExplanations: true };
  let patch: Record<string, unknown> | undefined;
  respond((path, method, body) => {
    if (path.endsWith('/tasks/t1')) { if (method === 'PATCH') patch = body; return draft; }
    if (path.includes('/papers?')) return page([]);
  });
  render(<TeacherTasks id="t1" />);
  fireEvent.click(await screen.findByRole('button', { name: '编辑草稿' }));
  const dialog = within(await screen.findByRole('dialog', { name: '编辑练习草稿' }));
  const timing = dialog.getByRole('combobox', { name: '整轮成绩可见时间' });
  const explanations = dialog.getByRole('combobox', { name: '练习解析' });
  expect(timing.textContent).toBe('每轮交卷并判分后');
  expect(explanations.textContent).toBe('随整轮成绩展示');
  fireEvent.keyDown(timing, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('option', { name: '练习结束后' }));
  fireEvent.keyDown(explanations, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('option', { name: '不展示' }));
  fireEvent.click(dialog.getByRole('button', { name: '保存草稿' }));
  await waitFor(() => expect(patch).toMatchObject({ practiceFeedbackTiming: 'after_close', showPracticeExplanations: false, expectedRevision: 3 }));
});


it.each([['镜像题', true], ['附件题', false], ['旧卷', undefined]] as const)('shows the frozen practical limit before the assessment only for configured environments (%s)', async (_kind, hasEnvironmentQuestions) => {
  mocks.grants = ['teaching.task.read'];
  const scheduled = { ...task, hasEnvironmentQuestions, environmentLimit: 2, practicalQuestionCount: 1, kind: 'assessment', classId: 'c',
    activeAttemptId: null, phase: 'scheduled', publishedAt: now, opensAt: deadline, canStart: false, unavailableReason: 'scheduled' };
  respond(path => path.includes('/participants?') ? page([]) : scheduled);
  for (const [view, limitText] of [
    [<TeacherTasks id="t1" />, /每人可同时开启 2 道实操题/],
    [<LearnerAssessment id="t1" />, '每名学员同时开启的实操题数'],
  ] as const) {
    const mounted = render(view);
    await screen.findByRole('heading', { name: task.title });
    const label = screen.queryByText(limitText);
    if (hasEnvironmentQuestions) {
      expect(label).toBeTruthy();
      expect(label?.parentElement?.textContent).toMatch(/2\s*道/);
    } else expect(label).toBeNull();
    mounted.unmount();
  }
});


it.each([
  { names: ['training-abc12345-789'], shown: ['本题靶机'] },
  { names: ['教学资料机'], shown: ['教学资料机'] },
  { names: ['training-abc12345-789', '分析机'], shown: ['training-abc12345-789', '分析机'] },
])('keeps meaningful or multi-host names and simplifies a single generated label ($names)', async ({ names, shown }) => {
  respond(path => path.endsWith('/tasks/t1') ? task : path.endsWith('/instances') ? {
    environment: { source: 'ready', used: 1, limit: 2, canLaunch: false, deadline },
    items: names.map((name, index) => ({ name, id: `host-${index}`, state: 'running', version: 'v', action: null, entries: [{ ip: '192.0.2.10', ports: [] }] })),
  } : { ...attempt, questions: [{ ...attempt.questions[0], type: 'practical', options: [] }] });
  render(<LearnerAssessment id="t1" />);
  const hosts = within(await screen.findByRole('list', { name: '本题靶机' }));
  for (const name of shown) expect(hosts.getByText(name)).toBeTruthy();
  if (shown[0] === '本题靶机') expect(hosts.queryByText(names[0]!)).toBeNull();
});


it('targets only the selected range node, recovers its original request and reserves release for the whole question', async () => {
  const endpoint = '/admin/learning/theory/attempts/a1/questions/frozen-q/instances';
  let originalId: unknown;
  const sends: string[] = [];
  respond((path, method, body) => {
    if (path.endsWith('/tasks/t1')) return task;
    if (path.endsWith('/attempts/a1')) return { ...attempt, questions: [{ ...attempt.questions[0], type: 'practical', options: [] }] };
    if (path === endpoint) return { environment: { mode: 'range', source: 'ready', used: 1, limit: 3, canLaunch: false, deadline },
      items: [{ id: 'range', name: 'runtime', version: 'v1', mode: 'range', state: 'running', canRelease: true, nodes: [
        { id: 'web', name: '资料服务机', state: 'running', entries: [{ ip: '192.0.2.1', ports: [443] }], canStop: true, canStart: false, canReboot: true },
        { id: 'files', name: '文件机', state: 'stopped', entries: [], canStop: false, canStart: true, canReboot: false },
      ] }] };
    if (method === 'POST') { sends.push(path); expect(body.action).toBe('stop'); expect(body.expectedVersion).toBe('v1'); originalId = body.requestId; return new Response('{}', {status:503}); }
    if (path === `${endpoint}/range/nodes/web/power/${originalId}`) return { requestId: originalId, status: 'accepted', action: 'stop' };
  });
  const app = render(<LearnerAssessment id="t1" />);
  const web = within(await screen.findByRole('listitem', { name: '资料服务机' }));
  const files = within(screen.getByRole('listitem', { name: '文件机' }));
  expect(files.queryByRole('button', { name: '停机' })).toBeNull(); expect(files.getByRole('button', { name: '恢复开机' })).toBeTruthy();
  expect(web.getByText('192.0.2.1')).toBeTruthy();
  expect(files.queryByRole('button', { name: /复制 IP 地址/ })).toBeNull();
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', Object.create(window.navigator, { clipboard: { value: { writeText } } }));
  fireEvent.click(web.getByRole('button', { name: '复制 IP 地址 192.0.2.1' }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith('192.0.2.1'));
  expect(await web.findByText('已复制 192.0.2.1')).toBeTruthy();
  fireEvent.click(web.getByRole('button', { name: '停机' }));fireEvent.click(web.getByRole('button', { name: '确认停机' }));
  await waitFor(() => expect(sends).toEqual([`${endpoint}/range/nodes/web/power`]));
  app.unmount();render(<LearnerAssessment id="t1" />);
  await screen.findByText('停机请求已受理。'); expect(sends).toHaveLength(1);
  expect(screen.getAllByRole('button', {name: '销毁整题环境'})).toHaveLength(1);
});
