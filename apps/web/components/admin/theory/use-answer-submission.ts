'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { AdminApiError } from '@/lib/admin-api';
import { type Attempt, learningApi } from './assessment-model';
import { reason, type useTheoryRequest } from './workspace';

type Selection = string[] | string;
type Answer = Attempt['answers'][number];
function matches(values: Selection, saved?: Answer) {
  if (typeof values === 'string') return values === (saved?.textAnswer ?? '');
  const options = saved?.selectedOptionIds ?? [];
  return values.length === options.length && values.every(value => options.includes(value));
}

function restoreDrafts(initial: Attempt, storageKey: string) {
  const restored = new Map<string, Selection>();
  try {
    const stored = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null');
    if (!stored || !Array.isArray(stored.items) || initial.state !== 'in_progress'
      || Date.parse(initial.deadline) <= Date.parse(initial.serverNow)) return restored;
    for (const question of initial.questions) {
      const entries = question.type === 'practical' ? question.subquestions ?? [] : [question];
      for (const entry of entries) {
        const value = stored.items.find((item: unknown) => Array.isArray(item) && item[0] === entry.id)?.[1];
        const valid = question.type === 'practical' ? typeof value === 'string' && value.length <= 2000
          : Array.isArray(value) && value.every(id => typeof id === 'string' && question.options.some(option => option.id === id))
            && new Set(value).size === value.length && (question.type === 'multiple_choice' || value.length <= 1);
        if (valid && !matches(value, initial.answers.find(answer => answer.questionId === entry.id))) restored.set(entry.id, value);
      }
    }
  } catch {
    // The current server attempt remains usable when browser storage is unavailable.
  }
  return restored;
}

export function useAnswerSubmission(initial: Attempt, request: ReturnType<typeof useTheoryRequest>['request'], onForbidden: () => void, storageScope: string) {
  const [attempt, updateAttempt] = useState(initial);
  const latest = useRef(initial);
  const [drafts, setDrafts] = useState(new Map<string, Selection>());
  const [restored, setRestored] = useState(false);
  const [restoredDrafts, setRestoredDrafts] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ id: string; message: string } | null>(null);
  const active = useRef<AbortController | null>(null);
  const storageKey = `learner-answer-drafts:${storageScope}:${initial.id}`;
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    setAttempt(initial);
  }, [initial]);
  useEffect(() => {
    const recovered = restoreDrafts(initial, storageKey);
    setDrafts(recovered);
    setRestoredDrafts(recovered.size > 0);
    setRestored(true);
  }, [storageKey]);
  useEffect(() => {
    if (!restored) return;
    try {
      if (drafts.size && attempt.state === 'in_progress') sessionStorage.setItem(storageKey, JSON.stringify({ deadline: attempt.deadline, items: [...drafts] }));
      else sessionStorage.removeItem(storageKey);
    } catch {
      // Unsaved-change protection still guards the in-memory draft.
    }
  }, [storageKey, restored, drafts, attempt.state, attempt.deadline]);

  function setAttempt(next: Attempt) {
    const current = latest.current;
    if (next.id !== current.id || next.taskId !== current.taskId) throw new Error('作答回执与当前记录不符，请核对已提交答案。');
    if (next.revision < current.revision || next.revision === current.revision && Date.parse(next.serverNow) < Date.parse(current.serverNow)) return current;
    latest.current = next;
    updateAttempt(next);
    setDrafts(values => {
      const remaining = new Map(values);
      for (const [key, draft] of values) if (matches(draft, next.answers.find(answer => answer.questionId === key))) remaining.delete(key);
      return remaining.size === values.size ? values : remaining;
    });
    return next;
  }
  const address = `${learningApi}/attempts/${encodeURIComponent(attempt.id)}`;
  const answers = useMemo(() => new Map(attempt.answers
    .filter(answer => answer.textAnswer?.length || answer.selectedOptionIds?.length)
    .map(answer => [answer.questionId, answer])), [attempt.answers]);
  function edit(id: string, values: Selection) {
    setRestoredDrafts(false);
    setDrafts(current => {
      const next = new Map(current);
      if (matches(values, answers.get(id))) next.delete(id);
      else next.set(id, values);
      return next;
    });
  }
  function discardDrafts() {
    setDrafts(new Map());
    setRestoredDrafts(false);
    try { sessionStorage.removeItem(storageKey); } catch { /* Browser storage can be unavailable. */ }
  }
  async function send(id: string, values?: Selection) {
    const current = latest.current;
    if (active.current || (values !== undefined && (failure || current.state !== 'in_progress'))) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(id);
    try {
      const next = values === undefined ? await request<Attempt>(address, 'GET', undefined, controller.signal)
        : await request<Attempt>(`${address}/answers/${encodeURIComponent(id)}`, 'PUT', {
          expectedRevision: current.revision, ...(typeof values === 'string' ? { textAnswer: values } : { selectedOptionIds: values }),
        }, controller.signal);
      if (controller.signal.aborted) return;
      if (next.id !== current.id || next.taskId !== current.taskId || next.revision < current.revision) throw new Error('作答回执与当前记录不符，请核对已提交答案。');
      const confirmed = next.answers.find(answer => answer.questionId === id);
      if (values !== undefined && next.state === 'in_progress' && (!confirmed || !matches(values, confirmed))) throw new Error('本次提交尚未确认，请核对已提交答案。');
      setAttempt(next);
      setFailure(null);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof AdminApiError && [401, 403, 404].includes(error.status)) onForbidden();
      else setFailure({ id, message: reason(error) });
    } finally {
      if (!controller.signal.aborted) { active.current = null; setPending(null); }
    }
  }
  return { attempt, setAttempt, drafts, answers, edit, send, pending, failure, restoredDrafts, discardDrafts };
}
