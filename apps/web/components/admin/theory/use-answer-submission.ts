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

export function useAnswerSubmission(initial: Attempt, request: ReturnType<typeof useTheoryRequest>['request'], onForbidden: () => void) {
  const [attempt, setAttempt] = useState(initial);
  const [drafts, setDrafts] = useState(new Map<string, Selection>());
  const [pending, setPending] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ id: string; message: string } | null>(null);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    setAttempt(current => initial.id === current.id && (
      initial.revision > current.revision ||
      initial.revision === current.revision && Date.parse(initial.serverNow) > Date.parse(current.serverNow)
    ) ? initial : current);
  }, [initial]);
  const address = `${learningApi}/attempts/${encodeURIComponent(attempt.id)}`;
  const answers = useMemo(() => new Map(attempt.answers
    .filter(answer => answer.textAnswer?.length || answer.selectedOptionIds?.length)
    .map(answer => [answer.questionId, answer])), [attempt.answers]);
  function edit(id: string, values: Selection) {
    setDrafts(current => {
      const next = new Map(current);
      if (matches(values, answers.get(id))) next.delete(id);
      else next.set(id, values);
      return next;
    });
  }
  async function send(id: string, values?: Selection) {
    if (active.current || (values !== undefined && (failure || attempt.state !== 'in_progress'))) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(id);
    try {
      const next = values === undefined ? await request<Attempt>(address, 'GET', undefined, controller.signal)
        : await request<Attempt>(`${address}/answers/${encodeURIComponent(id)}`, 'PUT', {
          expectedRevision: attempt.revision, ...(typeof values === 'string' ? { textAnswer: values } : { selectedOptionIds: values }),
        }, controller.signal);
      if (controller.signal.aborted) return;
      if (next.id !== attempt.id || next.taskId !== attempt.taskId || next.revision < attempt.revision) throw new Error('作答回执与当前记录不符，请核对已提交答案。');
      const confirmed = next.answers.find(answer => answer.questionId === id);
      if (values !== undefined && next.state === 'in_progress' && (!confirmed || !matches(values, confirmed))) throw new Error('本次提交尚未确认，请核对已提交答案。');
      setAttempt(next);
      setDrafts(current => {
        const remaining = new Map(current);
        for (const [key, draft] of current) if (matches(draft, next.answers.find(a => a.questionId === key))) remaining.delete(key);
        return remaining;
      });
      setFailure(null);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof AdminApiError && [401, 403, 404].includes(error.status)) onForbidden();
      else setFailure({ id, message: reason(error) });
    } finally {
      if (!controller.signal.aborted) { active.current = null; setPending(null); }
    }
  }
  return { attempt, setAttempt, drafts, answers, edit, send, pending, failure };
}
