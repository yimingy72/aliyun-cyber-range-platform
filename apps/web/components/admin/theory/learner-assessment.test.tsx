import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Attempt } from './assessment-model';
import { LearnerAssessment } from './learner-assessment';

const mocks = vi.hoisted(() => ({ request: vi.fn(), query: '', push: vi.fn() }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(mocks.query),
  useRouter: () => ({ push: mocks.push, replace: vi.fn() }),
}));
vi.mock('../use-admin-session', () => ({
  useAdminSession: () => ({ token: 'test-session', isReady: true }),
}));
vi.mock('./workspace', async () => ({
  ...await vi.importActual('./workspace'),
  useTheoryRequest: () => ({ source: 'learner', profile: { id: 'learner' }, request: mocks.request }),
}));

const now = new Date().toISOString();
const deadline = new Date(Date.now() + 600_000).toISOString();
const attempt: Attempt = {
  id: 'attempt', taskId: 'task', taskTitle: '协议考核', kind: 'assessment', number: 1,
  revision: 1, state: 'in_progress', serverNow: now, deadline, scoreStatus: 'unpublished', totalPoints: 2, answers: [],
  questions: [1, 2].map(number => ({ id: `q${number}`, title: `协议 ${number}`, stem: `第 ${number} 道题干`, type: 'single_choice', points: 1,
    options: [{ id: 'ip', text: 'IP' }, { id: 'tcp', text: 'TCP' }] })),
};
const task = { id: 'task', kind: 'assessment', title: '协议考核', className: '一班', phase: 'open', activeAttemptId: 'attempt',
  serverNow: now, closesAt: deadline, opensAt: now, resultStatus: 'not_submitted', durationMinutes: 10, usedAttempts: 1, maxAttempts: 1 };

beforeEach(() => {
  mocks.query = ''; mocks.push.mockClear(); mocks.request.mockReset();
  Element.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  mocks.request.mockImplementation(async (path: string) => path.endsWith('/tasks/task') ? task : attempt);
});
afterEach(() => { cleanup(); sessionStorage.clear(); window.history.replaceState(null, '', '/'); });

it('distinguishes same-score practice attempts in the task cell and opens the selected round', async () => {
  mocks.query = 'kind=practice&taskId=task';
  const items = [2, 1].map(number => ({
    attemptId: `r${number}`, taskId: task.id, taskTitle: '同场练习', kind: 'practice', className: task.className,
    number, score: 94, totalPoints: 100, aggregateScore: 94, aggregation: 'highest',
    endedAt: `2026-12-13T0${number}:34:00Z`, items: [],
  }));
  mocks.request.mockResolvedValue({ items, total: 2, page: 1, pageSize: 20, serverNow: now });
  render(<LearnerAssessment records />);
  const buttons = await screen.findAllByRole('button', { name: '同场练习' });
  expect(buttons).toHaveLength(2);
  const recordTable = screen.getByRole('table', { name: '我的任务成绩' });
  expect([...recordTable.querySelectorAll('colgroup col')].map(col => (col as HTMLElement).style.width).reduce((sum, width) => sum + Number.parseFloat(width), 0)).toBe(100);
  expect(within(recordTable).getByRole('columnheader', { name: '交卷时间' }).getAttribute('data-align')).toBe('left');
  expect(within(recordTable).getByRole('columnheader', { name: '本轮得分' }).getAttribute('data-align')).toBe('left');
  items.forEach(({ number, endedAt }, index) => {
    expect(within(buttons[index]).getByText(`第 ${number} 轮`)).toBeTruthy();
    expect(within(buttons[index]).getByText(/交卷/).getAttribute('datetime')).toBe(endedAt);
  });
  fireEvent.click(buttons[1]);
  expect(await screen.findByRole('dialog', { name: '同场练习 · 第 1 轮' })).toBeTruthy();
});

it.each(['assessment', 'practice'] as const)('refreshes the filtered %s list and clears the date without changing task kind', async kind => {
  mocks.query = 'date=2026-12-13&phase=ended';
  const label = kind === 'practice' ? '练习' : '考核';
  const items = [{ ...task, kind, activeAttemptId: null, phase: 'ended', resultStatus: 'available', category: 'mixed' }];
  mocks.request.mockResolvedValue({ items, total: 1, page: 1, pageSize: 20, serverNow: now });
  render(<LearnerAssessment kind={kind} />);
  const result = await screen.findByRole('link', { name: '查看成绩' });
  expect(result.closest('td')?.dataset.columnId).toBe('actions');
  expect(result.getAttribute('href')).toContain('fromDate=2026-12-13');
  expect(screen.getByLabelText('开放日期')).toHaveProperty('value', '2026-12-13');
  fireEvent.click(screen.getByRole('button', { name: `刷新${label}列表` }));
  await waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(2));
  expect(mocks.request.mock.calls[1][0]).toContain('scheduleDate=2026-12-13');
  fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
  expect(screen.getByLabelText('开放日期')).toHaveProperty('value', '');
  expect(window.location.pathname + window.location.search).toBe(kind === 'practice' ? '/admin/assessment/practice' : '/admin/assessment');
});

it('reveals the opened answer card above a scrolled question and keeps answer drafts when closing it', async () => {
  render(<LearnerAssessment id="task" />);
  fireEvent.click(await screen.findByLabelText('IP'));
  const scroll = vi.mocked(Element.prototype.scrollIntoView);
  scroll.mockClear();
  const toggle = screen.getByRole('button', { name: '答题卡' });
  fireEvent.click(toggle);
  expect(scroll).toHaveBeenCalledWith({ block: 'start', inline: 'nearest', behavior: 'instant' });
  expect(scroll.mock.contexts[0]).toBe(screen.getByRole('complementary', { name: '答题卡' }));
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '第 1 题，未提交，有未提交修改' }));
  fireEvent.click(screen.getByRole('button', { name: '收起答题卡' }));
  await waitFor(() => expect(document.activeElement).toBe(toggle));
  expect((screen.getByLabelText('IP') as HTMLInputElement).checked).toBe(true);
  expect(mocks.request.mock.calls.every(call => !call[1] || call[1] === 'GET')).toBe(true);
});

it('restores a marked question and unsubmitted choice after refreshing the same attempt', async () => {
  const first = render(<LearnerAssessment id="task" />);
  fireEvent.click(await screen.findByLabelText('IP'));
  fireEvent.click(screen.getByRole('button', { name: '标记回看' }));
  expect(screen.getByRole('button', { name: '第 1 题，未提交，有未提交修改，已标记回看' })).toBeTruthy();
  first.unmount();
  render(<LearnerAssessment id="task" />);
  await waitFor(() => expect((screen.getByLabelText('IP') as HTMLInputElement).checked).toBe(true));
  expect(screen.getByRole('button', { name: '已标记回看' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByText('已恢复本页修改，1 项修改未提交')).toBeTruthy();
  expect(mocks.request.mock.calls.every(call => !call[1] || call[1] === 'GET')).toBe(true);
});

it('keeps unsaved-change protection and checks a dirty question before handing in', async () => {
  render(<LearnerAssessment id="task" />);
  fireEvent.click(await screen.findByLabelText('IP'));
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '下一题' }));
  await waitFor(() => expect(document.activeElement?.textContent).toBe('第 2 道题干'));
  fireEvent.click(screen.getByRole('button', { name: '交卷' }));
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByText(/还有 1 项修改未提交/)).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(dialog.getByRole('button', { name: '返回作答' })));
  fireEvent.click(dialog.getByRole('button', { name: '检查未提交题目' }));
  await screen.findByRole('heading', { name: '第 1 道题干' });
  expect((screen.getByLabelText('IP') as HTMLInputElement).checked).toBe(true);
  expect(mocks.request.mock.calls.every(call => !call[1] || call[1] === 'GET')).toBe(true);
});

it('keeps edits when returning to the form and clears them after explicitly discarding and leaving', async () => {
  render(<LearnerAssessment id="task" />);
  fireEvent.click(await screen.findByLabelText('IP'));
  fireEvent.click(screen.getByRole('button', { name: '返回我的考核' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '继续编辑' }));
  expect((screen.getByLabelText('IP') as HTMLInputElement).checked).toBe(true);
  expect(mocks.push).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '返回我的考核' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '放弃修改并离开' }));
  await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/admin/assessment'));
  expect(sessionStorage.getItem('learner-answer-drafts:learner:attempt')).toBeNull();
});

it('keeps the answer room mounted and its draft during a temporary background failure', async () => {
  let unavailable = false;
  mocks.request.mockImplementation(async (path: string) => {
    if (unavailable) throw new Error('网络暂不可用');
    return path.endsWith('/tasks/task') ? task : attempt;
  });
  render(<LearnerAssessment id="task" />);
  const input = await screen.findByLabelText('IP');
  fireEvent.click(input);
  unavailable = true;
  act(() => document.dispatchEvent(new Event('visibilitychange')));
  await screen.findByText(/状态暂未同步/);
  expect(screen.getByLabelText('IP')).toBe(input);
  expect((input as HTMLInputElement).checked).toBe(true);
  unavailable = false;
  fireEvent.click(screen.getByRole('button', { name: '重试同步' }));
  await waitFor(() => expect(screen.queryByText(/状态暂未同步/)).toBeNull());
  expect(screen.getByLabelText('IP')).toBe(input);
});

it('blocks hand-in while saving and uses the confirmed revision for a single submission', async () => {
  let resolveSave!: (value: Attempt) => void;
  let resolveSubmit!: (value: Attempt) => void;
  mocks.request.mockImplementation(async (path: string, method: string = 'GET') => {
    if (method === 'PUT') return new Promise<Attempt>(resolve => { resolveSave = resolve; });
    if (path.endsWith('/submit')) return new Promise<Attempt>(resolve => { resolveSubmit = resolve; });
    return path.endsWith('/tasks/task') ? task : attempt;
  });
  render(<LearnerAssessment id="task" />);
  fireEvent.click(await screen.findByLabelText('IP'));
  fireEvent.click(screen.getByRole('button', { name: '提交本题' }));
  expect((screen.getByRole('button', { name: '交卷' }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => resolveSave({ ...attempt, revision: 2, answers: [{ questionId: 'q1', selectedOptionIds: ['ip'], savedAt: now }] }));
  fireEvent.click(screen.getByRole('button', { name: '交卷' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '确认交卷' }));
  expect((screen.getByRole('button', { name: '正在交卷…' }) as HTMLButtonElement).disabled).toBe(true);
  expect(mocks.request.mock.calls.filter(call => call[0].endsWith('/submit'))).toHaveLength(1);
  expect(mocks.request.mock.calls.find(call => call[0].endsWith('/submit'))?.[2]).toEqual({ expectedRevision: 2 });
  await act(async () => resolveSubmit({ ...attempt, revision: 3, state: 'submitted' }));
  await screen.findByText('已交卷');
  expect(screen.queryByRole('region', { name: '题目作答' })).toBeNull();
  expect(sessionStorage.getItem('learner-answer-drafts:learner:attempt')).toBeNull();
});

it('rechecks a lost hand-in receipt without issuing a second submission', async () => {
  let submitted = false;
  mocks.request.mockImplementation(async (path: string) => {
    if (path.endsWith('/submit')) { submitted = true; throw new Error('交卷回执丢失'); }
    return path.endsWith('/tasks/task') ? task : submitted ? { ...attempt, revision: 2, state: 'submitted' } : attempt;
  });
  render(<LearnerAssessment id="task" />);
  await screen.findByLabelText('IP');
  fireEvent.click(screen.getByRole('button', { name: '交卷' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '确认交卷' }));
  fireEvent.click(await screen.findByRole('button', { name: '刷新交卷状态' }));
  await screen.findByText('已交卷');
  expect(mocks.request.mock.calls.filter(call => call[0].endsWith('/submit'))).toHaveLength(1);
});

it('locks answers at the deadline and asks the server to confirm automatic hand-in', async () => {
  let reads = 0;
  const expiring = { ...attempt, deadline: new Date(Date.parse(now) + 40).toISOString() };
  mocks.request.mockImplementation(async (path: string) => {
    if (path.endsWith('/tasks/task')) return task;
    reads++;
    return reads > 1 ? { ...expiring, revision: 2, state: 'auto_submitted' } : expiring;
  });
  render(<LearnerAssessment id="task" />);
  await screen.findByText('已自动收卷');
  expect(reads).toBe(2);
  expect(mocks.request.mock.calls.every(call => !call[1] || call[1] === 'GET')).toBe(true);
});
