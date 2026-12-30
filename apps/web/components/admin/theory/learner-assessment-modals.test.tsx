import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LearnerTask, PublishedRecord } from './assessment-model';
import { LearnerAssessment } from './learner-assessment';

const mocks = vi.hoisted(() => ({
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
    source: 'learner-modal-test',
    profile: {
      id: 'learner-1',
      rbacMode: 'enforce',
      cloudWorkspaceId: 'space',
      learnerLogin: { classId: 'c1', username: 'stu01' },
      currentClass: { expiresAt: '2030-04-01T12:00:00Z' },
      modules: ['assessment'],
      permissionGrants: [],
    },
    session: { token: 'test-session', profile: { id: 'learner-1' }, sessionGeneration: 1 },
    workspace: { id: 'space', isReadOnly: false },
    writableWorkspace: true,
  }),
}));

const now = '2026-12-30T02:00:00.000Z';
const opensAt = '2026-12-30T01:00:00.000Z';
const closesAt = '2026-12-30T05:00:00.000Z';

function makeTask(overrides: Partial<LearnerTask> = {}): LearnerTask {
  return {
    id: 't-open',
    kind: 'assessment',
    title: '网络基础期中考核',
    description: '请独立完成所有题目。',
    className: '网安一班',
    phase: 'open',
    opensAt,
    closesAt,
    durationMinutes: 60,
    questionCount: 10,
    category: 'mixed',
    hasEnvironmentQuestions: true,
    environmentLimit: 2,
    totalPoints: 100,
    maxAttempts: 2,
    serverNow: now,
    activeAttemptId: null,
    usedAttempts: 0,
    canStart: true,
    unavailableReason: null,
    resultStatus: 'not_started',
    availableSeconds: 3600,
    ...overrides,
  };
}

function makeRecord(overrides: Partial<PublishedRecord> = {}): PublishedRecord {
  return {
    attemptId: 'att-2',
    kind: 'practice',
    taskId: 'p-1',
    taskTitle: '渗透测试专项练习',
    className: '网安一班',
    number: 2,
    score: 90,
    totalPoints: 100,
    aggregation: 'highest',
    aggregateScore: 90,
    endedAt: '2026-12-30T01:45:00.000Z',
    publishedAt: '2026-12-30T01:46:00.000Z',
    hasExplanations: true,
    items: [
      { questionId: 'q1', title: '端口识别', stemPreview: 'HTTPS 默认端口是多少？', score: 90, possiblePoints: 100 },
    ],
    ...overrides,
  };
}

function parseApi(input: string) {
  const url = new URL(input, 'http://localhost');
  return { url, pathname: url.pathname.replace(/^\/api(?=\/|$)/, '') };
}

function respond(
  handler: (
    path: string,
    method: string,
    body: Record<string, unknown>,
    init: RequestInit,
  ) => unknown,
) {
  const calls = vi.fn(async (input: string, init: RequestInit = {}) => {
    const { url, pathname } = parseApi(input);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    const result = await handler(pathname + url.search, init.method ?? 'GET', body, init);
    if (result === undefined) throw new Error(`Unexpected request ${init.method ?? 'GET'} ${pathname}${url.search}`);
    if (result instanceof Response) return result;
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', calls);
  return calls;
}

const taskPage = (items: LearnerTask[]) => ({
  items,
  total: items.length,
  page: 1,
  pageSize: 20,
  serverNow: now,
});

const recordPage = (items: PublishedRecord[]) => ({
  items,
  total: items.length,
  page: 1,
  pageSize: 20,
  serverNow: now,
  nextCheckAt: null,
});

beforeEach(() => {
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = vi.fn();
  mocks.query = '';
  mocks.push.mockClear();
  mocks.replace.mockClear();
  window.history.replaceState(null, '', '/admin/assessment');
  sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

describe('learner assessment brief & score modals', () => {
  it('opens LearnerTaskBriefDialog in-page from task title, 查看详情, and 进入考核 without page navigation', async () => {
    const openTask = makeTask({ id: 't-open', title: '网络基础期中考核' });
    const endedTask = makeTask({
      id: 't-ended',
      title: '历史结业考核',
      phase: 'ended',
      canStart: false,
      resultStatus: 'not_started',
      description: '',
      hasEnvironmentQuestions: false,
    });
    const detailMap = new Map([
      [openTask.id, openTask],
      [endedTask.id, endedTask],
    ]);

    respond((path, method) => {
      if (method === 'GET' && path.startsWith('/admin/learning/theory/tasks?')) {
        return taskPage([openTask, endedTask]);
      }
      const match = path.match(/^\/admin\/learning\/theory\/tasks\/([^/?]+)$/);
      if (method === 'GET' && match) return detailMap.get(match[1]!);
    });

    render(<LearnerAssessment />);

    const titleBtn = await screen.findByRole('button', { name: '网络基础期中考核' });
    expect(titleBtn.tagName).toBe('BUTTON');
    expect(titleBtn.getAttribute('aria-haspopup')).toBe('dialog');
    expect(titleBtn.getAttribute('data-slot')).toBe('admin-data-table-text');
    expect(titleBtn.className).toContain('truncate');
    expect(titleBtn.className).not.toContain('taskTitle ');
    fireEvent.click(titleBtn);

    const dialog = await screen.findByRole('dialog');
    expect(mocks.push).not.toHaveBeenCalled();
    expect(within(dialog).getByRole('heading', { name: '网络基础期中考核' })).toBeTruthy();
    expect(within(dialog).getAllByText('进行中')).toHaveLength(1);
    expect(within(dialog).getByText('网安一班')).toBeTruthy();
    expect(within(dialog).getByText('10 题 · 100 分 · 理论与实操')).toBeTruthy();
    expect(within(dialog).getByText('每轮 60 分钟')).toBeTruthy();
    expect(within(dialog).getByText('已用 0 / 2 次')).toBeTruthy();
    expect(within(dialog).getByText('请独立完成所有题目。')).toBeTruthy();
    expect(within(dialog).getByText(/现在开始可用/)).toBeTruthy();
    expect(within(dialog).getByText('1 小时 0 分 0 秒')).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: '查看详情' }));
    const endedDialog = await screen.findByRole('dialog');
    expect(within(endedDialog).getByRole('heading', { name: '历史结业考核' })).toBeTruthy();
    expect(within(endedDialog).getAllByText('已结束')).toHaveLength(1);
    expect(within(endedDialog).getByText('未参加考核')).toBeTruthy();
    expect(within(endedDialog).queryByRole('button', { name: '开始作答' })).toBeNull();
    fireEvent.click(within(endedDialog).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: '进入考核' }));
    const enterDialog = await screen.findByRole('dialog');
    expect(within(enterDialog).getByRole('button', { name: '开始作答' })).toBeTruthy();
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it('confirms 开始作答 inside brief dialog, posts /attempts, and navigates to AnswerRoom', async () => {
    const openTask = makeTask({ id: 't-open', title: '安全运维考核' });
    const postedBodies: Record<string, unknown>[] = [];

    respond((path, method, body) => {
      if (method === 'GET' && path.startsWith('/admin/learning/theory/tasks?')) {
        return taskPage([openTask]);
      }
      if (method === 'GET' && path === '/admin/learning/theory/tasks/t-open') {
        return openTask;
      }
      if (method === 'POST' && path === '/admin/learning/theory/tasks/t-open/attempts') {
        postedBodies.push(body);
        return { id: 'att-new', taskId: 't-open', kind: 'assessment' };
      }
    });

    render(<LearnerAssessment />);
    fireEvent.click(await screen.findByRole('button', { name: '进入考核' }));

    const briefDialog = await screen.findByRole('dialog');
    fireEvent.click(within(briefDialog).getByRole('button', { name: '开始作答' }));

    const confirmDialog = await screen.findByRole('dialog', { name: '开始考核' });
    expect(within(confirmDialog).getByText(/确认后立即开始计时/)).toBeTruthy();
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认开始' }));

    await waitFor(() =>
      expect(mocks.push).toHaveBeenCalledWith('/admin/assessment/t-open?attempt=att-new'),
    );
    expect(typeof postedBodies[0]?.operationId).toBe('string');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps 继续作答 as a direct AnswerRoom link while title opens brief dialog with 继续作答 action', async () => {
    const activeTask = makeTask({
      id: 't-active',
      title: '进行中的实战考核',
      activeAttemptId: 'att-live',
      usedAttempts: 1,
    });

    respond((path, method) => {
      if (method === 'GET' && path.startsWith('/admin/learning/theory/tasks?')) {
        return taskPage([activeTask]);
      }
      if (method === 'GET' && path === '/admin/learning/theory/tasks/t-active') {
        return activeTask;
      }
    });

    render(<LearnerAssessment />);
    const resumeLink = await screen.findByRole('link', { name: '继续作答' });
    expect(resumeLink.getAttribute('href')).toBe('/admin/assessment/t-active?attempt=att-live');

    fireEvent.click(screen.getByRole('button', { name: '进行中的实战考核' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getAllByText('作答中')).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole('button', { name: '继续作答' }));
    expect(mocks.push).toHaveBeenCalledWith('/admin/assessment/t-active?attempt=att-live');
  });

  it('opens LearnerTaskRecordsDialog in-page with multi-round switching and lazy explanation loading', async () => {
    const practiceTask = makeTask({
      id: 'p-1',
      kind: 'practice',
      title: '渗透测试专项练习',
      usedAttempts: 2,
      maxAttempts: null,
      durationMinutes: null,
      resultStatus: 'available',
      practiceFeedbackTiming: 'after_submit',
      showPracticeExplanations: true,
    });
    const round2 = makeRecord({
      attemptId: 'att-2',
      number: 2,
      score: 90,
      items: [
        { questionId: 'q1', title: '端口识别', stemPreview: 'HTTPS 默认端口是多少？', score: 90, possiblePoints: 100 },
      ],
    });
    const round1 = makeRecord({
      attemptId: 'att-1',
      number: 1,
      score: 60,
      endedAt: '2026-12-30T01:10:00.000Z',
      items: [
        { questionId: 'q1', title: '端口识别', stemPreview: 'HTTPS 默认端口是多少？', score: 60, possiblePoints: 100 },
      ],
    });
    const detailHits: string[] = [];

    const calls = respond((path, method) => {
      if (method === 'GET' && path.startsWith('/admin/learning/theory/tasks?')) {
        return taskPage([practiceTask]);
      }
      if (method === 'GET' && path === '/admin/learning/theory/tasks/p-1') {
        return practiceTask;
      }
      if (method === 'GET' && path === '/admin/learning/theory/records?taskId=p-1&page=1&pageSize=20') {
        return recordPage([round2, round1]);
      }
      if (method === 'GET' && path === '/admin/learning/theory/records/att-2') {
        detailHits.push('att-2');
        return {
          ...round2,
          items: [{ ...round2.items[0]!, learnerExplanation: '第 2 轮解析：HTTPS 默认使用 TCP 443 端口。' }],
        };
      }
      if (method === 'GET' && path === '/admin/learning/theory/records/att-1') {
        detailHits.push('att-1');
        return {
          ...round1,
          items: [{ ...round1.items[0]!, learnerExplanation: '第 1 轮解析：注意区分 HTTP(80) 与 HTTPS(443)。' }],
        };
      }
      if (method === 'POST' && path === '/admin/learning/theory/tasks/p-1/attempts') {
        return { id: 'att-3', taskId: 'p-1', kind: 'practice' };
      }
    });

    render(<LearnerAssessment kind="practice" />);

    fireEvent.click(await screen.findByRole('button', { name: '查看成绩' }));
    const recordsDialog = await screen.findByRole('dialog');
    expect(mocks.push).not.toHaveBeenCalled();
    expect(recordsDialog.className).toContain('h-[min(44rem,calc(100dvh-4rem))]');
    expect(recordsDialog.className).toContain('[&>.admin-dialog-body]:overflow-hidden!');

    expect(await within(recordsDialog).findByText('第 2 轮解析：HTTPS 默认使用 TCP 443 端口。')).toBeTruthy();
    expect(within(recordsDialog).getByText('90 / 100', { selector: 'strong' })).toBeTruthy();

    const listCall = calls.mock.calls.find(([url]) =>
      String(url).includes('/admin/learning/theory/records?taskId=p-1&page=1&pageSize=20'),
    );
    expect(listCall).toBeTruthy();
    expect((listCall?.[1]?.headers as Record<string, string>)?.Authorization).toBe('Bearer test-session');

    fireEvent.click(within(recordsDialog).getByRole('tab', { name: /第 1 轮/ }));
    expect(await within(recordsDialog).findByText('第 1 轮解析：注意区分 HTTP(80) 与 HTTPS(443)。')).toBeTruthy();
    expect(within(recordsDialog).getByText('60 / 100', { selector: 'strong' })).toBeTruthy();

    fireEvent.click(within(recordsDialog).getByRole('tab', { name: /第 2 轮/ }));
    expect(await within(recordsDialog).findByText('第 2 轮解析：HTTPS 默认使用 TCP 443 端口。')).toBeTruthy();
    expect(detailHits).toEqual(['att-2', 'att-1']);

    fireEvent.click(within(recordsDialog).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: '再次练习' }));
    const briefDialog = await screen.findByRole('dialog');
    expect(within(briefDialog).getByText(/提交答案后可看正误/)).toBeTruthy();

    fireEvent.click(within(briefDialog).getByRole('button', { name: '查看本场成绩' }));
    const switchedRecords = await screen.findByRole('dialog');
    expect(await within(switchedRecords).findByText('90 / 100', { selector: 'strong' })).toBeTruthy();
    fireEvent.click(within(switchedRecords).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: '再次练习' }));
    const practiceBrief = await screen.findByRole('dialog');
    fireEvent.click(within(practiceBrief).getByRole('button', { name: '再次练习' }));
    await waitFor(() =>
      expect(mocks.push).toHaveBeenCalledWith('/admin/assessment/p-1?attempt=att-3&kind=practice'),
    );
  });

  it('auto-opens modals from ?brief= and ?recordsTaskId= queries and cleans one-shot params', async () => {
    const briefTask = makeTask({ id: 't-deep', title: '深链测试考核' });
    const scoredRecord = makeRecord({
      attemptId: 'att-s1',
      kind: 'assessment',
      taskId: 't-scored',
      taskTitle: '已出分考核',
      number: 1,
      score: 88,
      aggregateScore: 88,
      hasExplanations: false,
    });

    respond((path, method) => {
      if (method === 'GET' && path.startsWith('/admin/learning/theory/tasks?')) return taskPage([]);
      if (method === 'GET' && path === '/admin/learning/theory/tasks/t-deep') return briefTask;
      if (method === 'GET' && path === '/admin/learning/theory/records?taskId=t-scored&page=1&pageSize=20') {
        return recordPage([scoredRecord]);
      }
    });

    mocks.query = 'brief=t-deep&phase=open';
    render(<LearnerAssessment />);

    const briefDialog = await screen.findByRole('dialog');
    expect(await within(briefDialog).findByRole('heading', { name: '深链测试考核' })).toBeTruthy();
    expect(window.location.pathname + window.location.search).toBe('/admin/assessment?phase=open');
    fireEvent.click(within(briefDialog).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    cleanup();

    mocks.query = 'recordsTaskId=t-scored';
    render(<LearnerAssessment kind="practice" />);

    const recordsDialog = await screen.findByRole('dialog');
    expect(await within(recordsDialog).findByText('88 / 100')).toBeTruthy();
    expect(window.location.pathname + window.location.search).toBe('/admin/assessment/practice');
    fireEvent.click(within(recordsDialog).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('keeps direct <LearnerAssessment id="..." /> fallback working and opens records modal in-page', async () => {
    const endedScoredTask = makeTask({
      id: 't-fallback',
      title: '直接链接考核',
      phase: 'ended',
      canStart: false,
      usedAttempts: 1,
      resultStatus: 'available',
    });
    const record = makeRecord({
      attemptId: 'att-fb',
      kind: 'assessment',
      taskId: 't-fallback',
      taskTitle: '直接链接考核',
      number: 1,
      score: 95,
      aggregateScore: 95,
      hasExplanations: false,
    });

    respond((path, method) => {
      if (method === 'GET' && path === '/admin/learning/theory/tasks/t-fallback') return endedScoredTask;
      if (method === 'GET' && path === '/admin/learning/theory/records?taskId=t-fallback&page=1&pageSize=20') {
        return recordPage([record]);
      }
    });

    render(<LearnerAssessment id="t-fallback" />);
    const recordsBtn = await screen.findByRole('button', { name: '查看本场成绩' });
    fireEvent.click(recordsBtn);

    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('95 / 100', { selector: 'strong' })).toBeTruthy();
  });

  it('switches to the new attemptId when restarting practice after starting on direct TaskEntry', async () => {
    const practiceTask = makeTask({
      id: 'p-restart',
      kind: 'practice',
      title: '直接链接练习重开回归',
      usedAttempts: 1,
      maxAttempts: null,
      durationMinutes: null,
      activeAttemptId: null,
      canStart: true,
    });
    const round1 = {
      id: 'att-r1',
      kind: 'practice',
      taskId: 'p-restart',
      taskTitle: practiceTask.title,
      number: 2,
      state: 'in_progress',
      revision: 1,
      deadline: closesAt,
      serverNow: now,
      scoreStatus: 'unpublished',
      totalPoints: 10,
      answers: [],
      questions: [
        {
          id: 'q-r1',
          type: 'single_choice',
          title: '第一轮题目',
          stem: '第 1 轮原始题干',
          points: 10,
          options: [{ id: 'a', text: '选项 A' }],
        },
      ],
    };
    const round2 = {
      ...round1,
      id: 'att-r2',
      number: 3,
      questions: [
        {
          id: 'q-r2',
          type: 'single_choice',
          title: '重新练习新题',
          stem: '重新练习后的第 2 轮题干',
          points: 10,
          options: [{ id: 'b', text: '选项 B' }],
        },
      ],
    };

    respond((path, method) => {
      if (method === 'GET' && path === '/admin/learning/theory/tasks/p-restart') return practiceTask;
      if (method === 'POST' && path === '/admin/learning/theory/tasks/p-restart/attempts') return round1;
      if (method === 'GET' && path === '/admin/learning/theory/attempts/att-r1') return round1;
      if (method === 'POST' && path === '/admin/learning/theory/tasks/p-restart/attempts/restart') {
        return round2;
      }
      if (method === 'GET' && path === '/admin/learning/theory/attempts/att-r2') return round2;
    });

    const view = render(<LearnerAssessment id="p-restart" />);
    fireEvent.click(await screen.findByRole('button', { name: '再次练习' }));
    expect(await screen.findByText('第 1 轮原始题干')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '重新练习' }));
    const confirmDialog = await screen.findByRole('dialog');
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认重开' }));

    await waitFor(() => expect(window.location.search).toContain('attempt=att-r2'));
    mocks.query = window.location.search.replace(/^\?/, '');
    view.rerender(<LearnerAssessment id="p-restart" />);

    expect(await screen.findByText('重新练习后的第 2 轮题干')).toBeTruthy();
    expect(screen.queryByText('第 1 轮原始题干')).toBeNull();
  });
});
