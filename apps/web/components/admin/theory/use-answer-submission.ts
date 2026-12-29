'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AdminApiError } from '@/lib/admin-api';
import { useAbortController, useLatestRef } from '../shared/use-async-helpers';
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

const DRAFT_PERSIST_THROTTLE_MS = 250;

export function useAnswerSubmission(initial: Attempt, request: ReturnType<typeof useTheoryRequest>['request'], onForbidden: () => void, storageScope: string) {
  const [attempt, updateAttempt] = useState(initial);
  const latest = useRef(initial);
  const [drafts, setDrafts] = useState(new Map<string, Selection>());
  const [restored, setRestored] = useState(false);
  const [restoredDrafts, setRestoredDrafts] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ id: string; message: string } | null>(null);
  const {
    controllerRef: activeControllerRef,
    nextSignal: nextActiveSignal,
    clear: clearActiveController,
  } = useAbortController();
  const storageKey = `learner-answer-drafts:${storageScope}:${initial.id}`;
  const restoredKeyRef = useRef<string | null>(null);
  const persistTimerRef = useRef<number | null>(null);
  const lastPersistedAtRef = useRef(0);
  const pendingPersistRef = useRef<{ key: string; deadline: string; state: Attempt['state']; drafts: Map<string, Selection> } | null>(null);
  const failureRef = useLatestRef(failure);
  const requestRef = useLatestRef(request);
  const onForbiddenRef = useLatestRef(onForbidden);

  const clearPersistTimer = useCallback(() => {
    if (persistTimerRef.current !== null) {
      window.clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
    pendingPersistRef.current = null;
  }, []);

  const flushDraftStorage = useCallback((key: string, nextDrafts: Map<string, Selection>, state: Attempt['state'], deadline: string) => {
    clearPersistTimer();
    try {
      if (nextDrafts.size && state === 'in_progress') {
        lastPersistedAtRef.current = Date.now();
        sessionStorage.setItem(key, JSON.stringify({ deadline, items: [...nextDrafts] }));
      } else {
        lastPersistedAtRef.current = 0;
        sessionStorage.removeItem(key);
      }
    } catch { /* Unsaved-change protection still guards the in-memory draft. */ }
  }, [clearPersistTimer]);

  const flushPendingDraftStorage = useCallback(() => {
    const pendingWrite = pendingPersistRef.current;
    if (pendingWrite) flushDraftStorage(pendingWrite.key, pendingWrite.drafts, pendingWrite.state, pendingWrite.deadline);
  }, [flushDraftStorage]);

  useEffect(() => {
    const handleVisibility = () => { if (document.hidden) flushPendingDraftStorage(); };
    window.addEventListener('pagehide', flushPendingDraftStorage);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('pagehide', flushPendingDraftStorage);
      document.removeEventListener('visibilitychange', handleVisibility);
      flushPendingDraftStorage();
    };
  }, [flushPendingDraftStorage]);

  const setAttempt = useCallback((next: Attempt) => {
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
  }, []);

  useEffect(() => {
    setAttempt(initial);
  }, [initial, setAttempt]);
  useEffect(() => {
    lastPersistedAtRef.current = 0;
    const recovered = restoreDrafts(initial, storageKey);
    const keyChanged = restoredKeyRef.current !== null && restoredKeyRef.current !== storageKey;
    restoredKeyRef.current = storageKey;
    setDrafts(current => {
      if (keyChanged || current.size === 0) return recovered;
      const merged = new Map(recovered);
      for (const [id, value] of current) merged.set(id, value);
      return merged;
    });
    if (keyChanged || recovered.size > 0) setRestoredDrafts(recovered.size > 0);
    setRestored(true);
  }, [storageKey]);
  useEffect(() => {
    if (!restored) return;
    if (!drafts.size || attempt.state !== 'in_progress') {
      flushDraftStorage(storageKey, drafts, attempt.state, attempt.deadline);
      return;
    }
    const elapsed = Date.now() - lastPersistedAtRef.current;
    if (lastPersistedAtRef.current === 0 || elapsed >= DRAFT_PERSIST_THROTTLE_MS) {
      flushDraftStorage(storageKey, drafts, attempt.state, attempt.deadline);
      return;
    }
    pendingPersistRef.current = { key: storageKey, deadline: attempt.deadline, state: attempt.state, drafts };
    if (persistTimerRef.current !== null) {
      window.clearTimeout(persistTimerRef.current);
    }
    persistTimerRef.current = window.setTimeout(() => {
      flushPendingDraftStorage();
    }, DRAFT_PERSIST_THROTTLE_MS - elapsed);
  }, [storageKey, restored, drafts, attempt.state, attempt.deadline, flushDraftStorage, flushPendingDraftStorage]);

  const address = `${learningApi}/attempts/${encodeURIComponent(attempt.id)}`;
  const answers = useMemo(() => new Map(attempt.answers
    .filter(answer => answer.textAnswer?.length || answer.selectedOptionIds?.length)
    .map(answer => [answer.questionId, answer])), [attempt.answers]);
  const answersRef = useLatestRef(answers);

  const edit = useCallback((id: string, values: Selection) => {
    setRestoredDrafts(false);
    setDrafts(current => {
      const next = new Map(current);
      if (matches(values, answersRef.current.get(id))) next.delete(id);
      else next.set(id, values);
      return next;
    });
  }, [answersRef]);

  const discardDrafts = useCallback(() => {
    clearPersistTimer();
    setDrafts(new Map());
    setRestoredDrafts(false);
    try { sessionStorage.removeItem(storageKey); } catch { /* Browser storage can be unavailable. */ }
  }, [clearPersistTimer, storageKey]);

  const send = useCallback(async (id: string, values?: Selection) => {
    const current = latest.current;
    if (activeControllerRef.current || (values !== undefined && (failureRef.current || current.state !== 'in_progress'))) return;
    flushPendingDraftStorage();
    const controller = nextActiveSignal();
    setPending(id);
    try {
      const next = values === undefined
        ? await requestRef.current<Attempt>(address, 'GET', undefined, controller.signal)
        : await requestRef.current<Attempt>(
            `${address}/answers/${encodeURIComponent(id)}`,
            'PUT',
            {
              expectedRevision: current.revision,
              ...(typeof values === 'string' ? { textAnswer: values } : { selectedOptionIds: values }),
            },
            controller.signal,
          );
      if (controller.signal.aborted) return;
      if (next.id !== current.id || next.taskId !== current.taskId || next.revision < current.revision) {
        throw new Error('作答回执与当前记录不符，请核对已提交答案。');
      }
      const confirmed = next.answers.find(answer => answer.questionId === id);
      if (values !== undefined && next.state === 'in_progress' && (!confirmed || !matches(values, confirmed))) {
        throw new Error('本次提交尚未确认，请核对已提交答案。');
      }
      setAttempt(next);
      setFailure(null);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof AdminApiError && [401, 403, 404].includes(error.status)) onForbiddenRef.current();
      else setFailure({ id, message: reason(error) });
    } finally {
      if (activeControllerRef.current === controller) {
        clearActiveController(controller);
        setPending(null);
      }
    }
  }, [activeControllerRef, address, clearActiveController, failureRef, flushPendingDraftStorage, nextActiveSignal, onForbiddenRef, requestRef, setAttempt]);

  return { attempt, setAttempt, drafts, answers, edit, send, pending, failure, restoredDrafts, discardDrafts };
}
