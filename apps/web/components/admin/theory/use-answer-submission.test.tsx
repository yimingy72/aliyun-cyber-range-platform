import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Attempt } from './assessment-model';
import { useAnswerSubmission } from './use-answer-submission';

const now = '2030-04-01T12:00:00Z';
const attempt: Attempt = {
  id: 'attempt', taskId: 'task', taskTitle: '本地考核', kind: 'assessment', number: 1,
  revision: 1, state: 'in_progress', serverNow: now, deadline: '2030-04-01T12:30:00Z',
  scoreStatus: 'unpublished', totalPoints: 5, answers: [],
  questions: [
    { id: 'single', title: '单选', stem: '选择协议', type: 'single_choice', points: 1, options: [{ id: 'ip', text: 'IP' }, { id: 'tcp', text: 'TCP' }] },
    { id: 'multiple', title: '多选', stem: '选择协议', type: 'multiple_choice', points: 2, options: [{ id: 'ip', text: 'IP' }, { id: 'tcp', text: 'TCP' }] },
    { id: 'practical', title: '实操', stem: '填写资料中的值', type: 'practical', points: 2, options: [], subquestions: [{ id: 'flag', prompt: '标签', points: 2 }] },
  ],
};
const storageKey = 'learner-answer-drafts:learner:attempt';

afterEach(() => { cleanup(); sessionStorage.clear(); vi.restoreAllMocks(); });

it('restores only valid drafts for the verified learner and deadline without sending them', async () => {
  sessionStorage.setItem(storageKey, JSON.stringify({ deadline: attempt.deadline,
    items: [['single', ['unknown']], ['multiple', ['ip', 'tcp']], ['flag', ' A \n '], ['other-question', ['ip']]] }));
  const request = vi.fn();
  const { result } = renderHook(() => useAnswerSubmission(attempt, request, vi.fn(), 'learner'));
  await waitFor(() => expect(result.current.restoredDrafts).toBe(true));
  expect([...result.current.drafts]).toEqual([['multiple', ['ip', 'tcp']], ['flag', ' A \n ']]);
  expect(request).not.toHaveBeenCalled();
});

it.each(['other-learner', 'expired', 'finished'])('keeps drafts scoped to the current active attempt for %s', async mode => {
  sessionStorage.setItem(storageKey, JSON.stringify({ deadline: attempt.deadline, items: [['single', ['ip']]] }));
  const current = mode === 'finished' ? { ...attempt, state: 'submitted' } : mode === 'expired' ? { ...attempt, deadline: now } : attempt;
  const { result } = renderHook(() => useAnswerSubmission(current, vi.fn(), vi.fn(), mode === 'other-learner' ? 'another' : 'learner'));
  await act(async () => {});
  expect(result.current.drafts.size).toBe(0);
});

it('restores the same round after its server deadline changes and clears drafts after a confirmed restart', async () => {
  sessionStorage.setItem(storageKey, JSON.stringify({ deadline: attempt.deadline, items: [['single', ['ip']]] }));
  const current = { ...attempt, deadline: '2030-04-01T12:10:00Z' };
  const { result } = renderHook(() => useAnswerSubmission(current, vi.fn(), vi.fn(), 'learner'));
  await waitFor(() => expect(result.current.drafts.get('single')).toEqual(['ip']));
  expect(result.current.attempt.deadline).toBe(current.deadline);
  act(() => result.current.discardDrafts());
  expect(sessionStorage.getItem(storageKey)).toBeNull();
});

it('keeps an exact draft through a lost receipt and clears storage only after the server confirms it', async () => {
  const confirmed = { ...attempt, revision: 2, answers: [{ questionId: 'flag', textAnswer: ' A ', selectedOptionIds: [], savedAt: now }] };
  const request = vi.fn().mockRejectedValueOnce(new Error('回执丢失')).mockResolvedValueOnce(confirmed);
  const { result } = renderHook(() => useAnswerSubmission(attempt, request, vi.fn(), 'learner'));
  act(() => result.current.edit('flag', ' A '));
  expect(JSON.parse(sessionStorage.getItem(storageKey)!).items).toEqual([['flag', ' A ']]);
  await act(async () => result.current.send('flag', ' A '));
  expect(result.current.failure?.message).toBe('回执丢失');
  expect(result.current.drafts.get('flag')).toBe(' A ');
  await act(async () => result.current.send('flag'));
  expect(result.current.failure).toBeNull();
  expect(result.current.drafts.size).toBe(0);
  expect(sessionStorage.getItem(storageKey)).toBeNull();
  expect(request.mock.calls.map(call => call[1])).toEqual(['PUT', 'GET']);
});

it('retains a newer background revision when an older save receipt arrives late', async () => {
  let finish!: (value: Attempt) => void;
  const request = vi.fn().mockImplementationOnce(() => new Promise<Attempt>(resolve => { finish = resolve; }));
  const { result, rerender } = renderHook(({ initial }) => useAnswerSubmission(initial, request, vi.fn(), 'learner'), { initialProps: { initial: attempt } });
  act(() => { result.current.edit('single', ['ip']); void result.current.send('single', ['ip']); });
  const newer = { ...attempt, revision: 3, answers: [{ questionId: 'single', selectedOptionIds: ['tcp'], savedAt: now }] };
  rerender({ initial: newer });
  await act(async () => finish({ ...attempt, revision: 2, answers: [{ questionId: 'single', selectedOptionIds: ['ip'], savedAt: now }] }));
  expect(result.current.attempt.revision).toBe(3);
  expect(result.current.answers.get('single')?.selectedOptionIds).toEqual(['tcp']);
  expect(result.current.drafts.get('single')).toEqual(['ip']);
  request.mockResolvedValueOnce({ ...newer, revision: 4, answers: [{ questionId: 'single', selectedOptionIds: ['ip'], savedAt: now }] });
  await act(async () => result.current.send('single', ['ip']));
  expect(request.mock.calls[1][2]).toMatchObject({ expectedRevision: 3 });
  expect(result.current.drafts.size).toBe(0);
});

it('serializes double saves and aborts a pending request when the answer room unmounts', async () => {
  const request = vi.fn((_address: string, _method?: string, _body?: unknown, _signal?: AbortSignal) => new Promise<never>(() => {}));
  const { result, unmount } = renderHook(() => useAnswerSubmission(attempt, request, vi.fn(), 'learner'));
  act(() => { void result.current.send('single', ['ip']); void result.current.send('multiple', ['tcp']); });
  expect(request).toHaveBeenCalledTimes(1);
  const signal = request.mock.calls[0][3] as AbortSignal;
  unmount();
  expect(signal.aborted).toBe(true);
});

it('clears local drafts after a confirmed hand-in and tolerates unavailable browser storage', async () => {
  const { result } = renderHook(() => useAnswerSubmission(attempt, vi.fn(), vi.fn(), 'learner'));
  act(() => result.current.edit('single', ['ip']));
  act(() => result.current.setAttempt({ ...attempt, state: 'submitted', revision: 2 }));
  expect(sessionStorage.getItem(storageKey)).toBeNull();
  cleanup();
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('unavailable'); });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('unavailable'); });
  const other = renderHook(() => useAnswerSubmission(attempt, vi.fn(), vi.fn(), 'learner'));
  act(() => other.result.current.edit('single', ['ip']));
  expect(other.result.current.drafts.get('single')).toEqual(['ip']);
});

it('throttles rapid keystroke storage writes and flushes pending drafts on pagehide', async () => {
  vi.useFakeTimers();
  const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
  const { result } = renderHook(() => useAnswerSubmission(attempt, vi.fn(), vi.fn(), 'learner'));
  await act(async () => {});
  setItemSpy.mockClear();

  act(() => result.current.edit('flag', 'f'));
  act(() => result.current.edit('flag', 'fl'));
  act(() => result.current.edit('flag', 'fla'));
  act(() => result.current.edit('flag', 'flag{ok}'));

  // Leading write happened once; rapid intermediate keystrokes are coalesced.
  expect(setItemSpy).toHaveBeenCalledTimes(1);
  expect(JSON.parse(sessionStorage.getItem(storageKey)!).items).toEqual([['flag', 'f']]);

  act(() => {
    window.dispatchEvent(new Event('pagehide'));
  });
  expect(setItemSpy).toHaveBeenCalledTimes(2);
  expect(JSON.parse(sessionStorage.getItem(storageKey)!).items).toEqual([['flag', 'flag{ok}']]);
  vi.useRealTimers();
});
