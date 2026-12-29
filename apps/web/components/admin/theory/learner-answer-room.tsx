'use client';
import { createClientUuid } from '@/lib/client-uuid';

import { useAdminRouter } from '@/components/admin/shared/admin-route-link';
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Bookmark, ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { AdminApiError } from '@/lib/admin-api';
import { adminClockFormatter } from '@/lib/admin-screen';
import { AdminConfirmationDialog, AdminDialog } from '../shared/admin-dialog';
import { AdminNotice } from '../shared/admin-notice';
import { useUnsavedChanges } from '../use-unsaved-changes';
import { LearnerQuestionInstances } from './learner-question-instances';
import { pageNumber, useResultRefresh } from './learner-task-navigation';
import { useAnswerSubmission } from './use-answer-submission';
import { LearnerAnswerCard } from './learner-answer-card';
import { ErrorMessage, PageLink, useTheoryMutation, useTheoryRequest, WorkPage } from './workspace';
import { learningApi, stateName, taskKindLabel, type Attempt } from './assessment-model';
import { kindName } from './content-model';
import { TaskStatus } from './assessment-presentation';
import workspaceStyles from './workspace.module.css';
import answerStyles from './learner-answer-room.module.css';

const styles = { ...workspaceStyles, ...answerStyles };

const AnswerClock = memo(function AnswerClock({ duration, onExpire }: { duration: number; onExpire: () => void }) {
  const [seconds, setSeconds] = useState(() => Math.ceil(Math.max(0, duration) / 1000));
  useEffect(() => {
    const end = performance.now() + duration;
    let timer: number | undefined;
    function tick() {
      const left = Math.max(0, end - performance.now());
      setSeconds(Math.ceil(left / 1000));
      if (left > 0) timer = window.setTimeout(tick, Math.max(1, left % 1000 || 1000));
      else onExpire();
    }
    tick();
    return () => window.clearTimeout(timer);
  }, [duration, onExpire]);
  const days = Math.floor(seconds / 86400);
  const clock = [Math.floor(seconds / 3600) % 24, Math.floor(seconds / 60) % 60, seconds % 60]
    .map(part => String(part).padStart(2, '0')).join(':');
  return <header className={styles.answerClock} data-expiring={seconds <= 300 || undefined}>
    <span>剩余时间</span>
    <strong role="timer" aria-label="剩余时间" className={styles.number}>
      {days > 0 && <span className={styles.clockDays}>{days} 天</span>}{clock}
    </strong>
  </header>;
});

export function AnswerRoom({ initial, closesAt, reload, returnTo, recordsPath, earlierRecords, refreshError, retryRefresh }: {
  initial: Attempt;
  earlierRecords: boolean;
  closesAt: string;
  reload: () => void;
  returnTo: string;
  recordsPath: string;
  refreshError?: string;
  retryRefresh?: () => void;
}) {
  const api = useTheoryRequest(true);
  const label = taskKindLabel(initial.kind);
  const query = useSearchParams();
  const [active, setActive] = useState(() => Math.min(pageNumber(query.get('item')), Math.max(1, initial.questions.length)) - 1);
  const heading = useRef<HTMLHeadingElement>(null);
  const questionStart = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const cardId = useId();
  const [cardOpen, setCardOpen] = useState(false);
  const [marked, setMarked] = useState(new Set<string>());
  const storageScope = api.profile?.id ?? api.source;
  const markStorageKey = `learner-answer-review:${storageScope}:${initial.id}`;
  useEffect(() => {
    try {
      const stored = JSON.parse(sessionStorage.getItem(markStorageKey) ?? '[]');
      if (Array.isArray(stored)) setMarked(new Set(stored.filter(id => initial.questions.some(question => question.id === id))));
    } catch {
      // Marking questions remains available when browser storage is blocked.
    }
  }, [markStorageKey]);
  const closeCard = useCallback(() => {
    setCardOpen(false);
    requestAnimationFrame(() => document.getElementById(`${cardId}-toggle`)?.focus());
  }, [cardId]);
  const openQuestion = useCallback((index: number) => {
    setCardOpen(false);
    setActive(index);
    const url = new URL(window.location.href);
    url.searchParams.set('item', String(index + 1));
    window.history.replaceState(window.history.state, '', url);
    requestAnimationFrame(() => {
      questionStart.current?.scrollIntoView({ block: 'start' });
      heading.current?.focus({ preventScroll: true });
    });
  }, []);
  const [confirm, setConfirm] = useState(false);
  const submitCancel = useRef<HTMLButtonElement>(null);
  const [confirmRestart, setConfirmRestart] = useState(false);
  const restartReceipt = useRef<{ operationId: string; expectedRevision: number } | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [expiredClock, setExpiredClock] = useState('');
  const checkedDeadline = useRef('');
  const mutation = useTheoryMutation();
  const router = useAdminRouter();
  const submission = useAnswerSubmission(initial, api.request, () => setForbidden(true), storageScope);
  const { attempt, setAttempt, drafts, answers, pending, failure } = submission;
  useLayoutEffect(() => {
    const element = toolbar.current;
    if (!element) return;
    const scrollContainer = element.closest('.admin-main-content');
    const card = document.getElementById(cardId);
    let lastCardSpace = '';
    let lastToolbarHeight = '';
    let lastScrollPadding = '';
    let cardFrame: number | null = null;
    let heightFrame: number | null = null;

    const updateCard = () => {
      if (!card || !scrollContainer || !card.offsetWidth) return;
      const bottom = Math.min(window.innerHeight, scrollContainer.getBoundingClientRect().bottom);
      const nextSpace = `${bottom - card.getBoundingClientRect().top}px`;
      if (nextSpace !== lastCardSpace) {
        lastCardSpace = nextSpace;
        card.style.setProperty('--answer-card-space', nextSpace);
      }
    };
    const updateHeight = () => {
      const nextHeight = `${element.offsetHeight}px`;
      if (nextHeight !== lastToolbarHeight) {
        lastToolbarHeight = nextHeight;
        element.parentElement?.style.setProperty('--answer-toolbar-height', nextHeight);
      }
      if (scrollContainer) {
        const nextPadding = getComputedStyle(scrollContainer).paddingBlockStart;
        if (nextPadding !== lastScrollPadding) {
          lastScrollPadding = nextPadding;
          element.parentElement?.style.setProperty('--answer-scroll-padding', nextPadding);
        }
      }
      updateCard();
    };
    const scheduleCard = () => {
      if (cardFrame !== null) return;
      cardFrame = requestAnimationFrame(() => {
        cardFrame = null;
        updateCard();
      });
    };
    const scheduleHeight = () => {
      if (heightFrame !== null) return;
      heightFrame = requestAnimationFrame(() => {
        heightFrame = null;
        updateHeight();
      });
    };
    updateHeight();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(scheduleHeight);
    observer.observe(element);
    if (scrollContainer) observer.observe(scrollContainer);
    const pageHeader = element.parentElement?.previousElementSibling;
    if (pageHeader) observer.observe(pageHeader);
    scrollContainer?.addEventListener('scroll', scheduleCard, { passive: true });
    return () => {
      if (cardFrame !== null) cancelAnimationFrame(cardFrame);
      if (heightFrame !== null) cancelAnimationFrame(heightFrame);
      observer.disconnect();
      scrollContainer?.removeEventListener('scroll', scheduleCard);
    };
  }, [attempt.state, cardId]);
  useEffect(() => {
    if (attempt.state === 'in_progress') return;
    try { sessionStorage.removeItem(markStorageKey); } catch { /* The finished result remains accessible. */ }
  }, [attempt.state, markStorageKey]);
  const duration = Date.parse(attempt.deadline) - Date.parse(attempt.serverNow);
  const clockKey = `${attempt.id}/${attempt.deadline}/${attempt.serverNow}`;
  const onExpire = useCallback(() => setExpiredClock(clockKey), [clockKey]);
  const expired = duration <= 0 || expiredClock === clockKey;
  const readOnly = attempt.state !== 'in_progress' || expired;
  const hasDraft = drafts.size > 0;
  const leave = useUnsavedChanges({
    when: () => hasDraft && !readOnly,
    onClose: () => { submission.discardDrafts(); router.push(returnTo); },
    onDiscard: () => submission.discardDrafts(),
    pending: mutation.busy || !!pending,
  });
  useEffect(() => {
    if (!expired) { checkedDeadline.current = ''; return; }
    const deadlineKey = `${attempt.id}/${attempt.deadline}`;
    if (attempt.state !== 'in_progress' || mutation.busy || checkedDeadline.current === deadlineKey) return;
    checkedDeadline.current = deadlineKey;
    reload();
  }, [expired, attempt.id, attempt.deadline, attempt.state, mutation.busy, reload]);
  const question = attempt.questions[active];
  const selected = drafts.get(question?.id);
  const choices = Array.isArray(selected) ? selected : answers.get(question?.id)?.selectedOptionIds ?? [];
  const isPractice = attempt.kind === 'practice';
  const instant = isPractice && ['single_choice', 'true_false'].includes(question?.type);
  const locked = readOnly || mutation.busy || !!pending;
  // Draft text changes frequently. The answer card only depends on draft membership.
  const draftKey = drafts.size ? [...drafts.keys()].sort().join('\u0000') : '';
  const progress = useMemo(() => {
    const dirtyIds = draftKey ? new Set(draftKey.split('\u0000')) : null;
    return attempt.questions.map((entry, index) => {
      const ids = entry.subquestions?.length ? entry.subquestions.map(item => item.id) : [entry.id];
      const count = ids.filter(id => answers.has(id)).length;
      return { entry, index, count, complete: count === ids.length, dirty: dirtyIds ? ids.some(id => dirtyIds.has(id)) : false };
    });
  }, [attempt.questions, answers, draftKey]);
  const { answered, partial } = useMemo(() => {
    let completeCount = 0;
    let partialCount = 0;
    for (const state of progress) {
      if (state.complete) completeCount += 1;
      else if (state.count > 0) partialCount += 1;
    }
    return { answered: completeCount, partial: partialCount };
  }, [progress]);
  const toggleReview = useCallback(() => {
    if (!question) return;
    setMarked(current => {
      const next = new Set(current);
      if (next.has(question.id)) next.delete(question.id);
      else next.add(question.id);
      try { sessionStorage.setItem(markStorageKey, JSON.stringify([...next])); } catch { /* Keep the in-memory mark. */ }
      return next;
    });
  }, [markStorageKey, question]);
  function answerState(id: string) {
    const saved = answers.get(id);
    if (pending === id) return '正在提交并核对…';
    if (failure?.id === id) return '提交待核对';
    if (drafts.has(id)) return '已修改，未提交';
    if (!saved) return null;
    if (isPractice && typeof saved.correct === 'boolean') return saved.correct ? '已提交 · 正确' : '已提交 · 错误';
    return '已提交';
  }
  function controls(id: string, label: string, explicit: boolean) {
    const value = drafts.get(id);
    const feedback = isPractice && !drafts.has(id) ? answers.get(id)?.correct : undefined;
    const status = answerState(id);
    const savedAt = !drafts.has(id) && answers.get(id)?.savedAt;
    return <div className={styles.answerControls}>
      <span role="status" data-correct={feedback} className={status ? styles.verdict : 'sr-only'}>{status}
        {savedAt && Number.isFinite(Date.parse(savedAt)) && <time className={styles.savedTime} dateTime={savedAt}>{adminClockFormatter.format(new Date(savedAt))}</time>}
      </span>
      {drafts.has(id) && !failure && <Button variant="ghost" size="sm" disabled={locked} onClick={() => {
        const saved = answers.get(id);
        submission.edit(id, typeof value === 'string' ? saved?.textAnswer ?? '' : saved?.selectedOptionIds ?? []);
      }}>撤销修改</Button>}
      {explicit && <Button size="sm" disabled={locked || !!failure || value === undefined || !value.length}
        onClick={() => void submission.send(id, value)}>{pending === id ? '正在提交…' : label}</Button>}
    </div>;
  }
  const file = useTheoryMutation();
  const address = `${learningApi}/attempts/${encodeURIComponent(attempt.id)}`;
  const untilClose = Date.parse(closesAt) - Date.parse(attempt.serverNow);
  useResultRefresh(attempt.state === 'in_progress' ? undefined : attempt.serverNow,
    attempt.scoreStatus === 'unpublished' && untilClose > 0 ? untilClose
      : attempt.scoreStatus === 'grading' && untilClose > -30_000 ? 2_000 : null, reload);
  function write(path: string, method: string, body: unknown) {
    void mutation.run(
      async () => {
        try {
          const next = await api.request<Attempt>(path, method, body);
          if (next.state === 'in_progress') throw new Error('交卷结果尚未确认，请刷新作答状态后核对。');
          return next;
        } catch (failure) {
          if (failure instanceof AdminApiError && [401, 403, 404].includes(failure.status)) setForbidden(true);
          throw failure;
        }
      },
      (next) => {
        const confirmed = setAttempt(next);
        if (confirmed.state === 'in_progress') throw new Error('交卷结果尚未确认，请刷新作答状态后核对。');
        setConfirm(false);
      },
    );
  }
  function restartPractice() {
    const receipt = restartReceipt.current ??= { operationId: createClientUuid(), expectedRevision: attempt.revision };
    void mutation.run(async () => {
      try {
        return await api.request<Attempt>(`${learningApi}/tasks/${encodeURIComponent(attempt.taskId)}/attempts/restart`, 'POST',
          { ...receipt, attemptId: attempt.id });
      } catch (error) {
        if (error instanceof AdminApiError && error.status === 409) {
          restartReceipt.current = null;
          reload();
        }
        throw error;
      }
    }, next => {
      if (next.id === attempt.id || next.taskId !== attempt.taskId) throw new Error('新一轮作答尚未确认。');
      submission.discardDrafts();
      try { sessionStorage.removeItem(markStorageKey); } catch { /* The new round has its own review state. */ }
      const url = new URL(window.location.href);
      url.searchParams.set('attempt', next.id);
      url.searchParams.delete('item');
      window.history.replaceState(null, '', url);
    });
  }
  if (forbidden)
    return (
      <WorkPage title={`${label}不可访问`} actions={<PageLink href={returnTo}>返回我的{label}</PageLink>}>
        <ErrorMessage message={mutation.error || '当前任务权限已变化。'} retry={reload} />
      </WorkPage>
    );
  if (attempt.state !== 'in_progress')
    return (
      <WorkPage title={attempt.taskTitle} actions={<PageLink href={returnTo}>返回我的{label}</PageLink>}>
        <section className={`${styles.taskSummary} ${styles.learnerBrief}`} aria-label="本轮结果">
          <div className={styles.taskWindow}><div><h2>第 {attempt.number} 轮</h2><TaskStatus state={attempt.state} /></div></div>
          <div className={styles.briefActions}>
            {attempt.state === 'abandoned' ? <PageLink href={`/admin/assessment/${encodeURIComponent(attempt.taskId)}?${withoutAttempt(query)}`}>回到当前练习</PageLink>
              : attempt.scoreStatus === 'published' ? <>
                {typeof attempt.score === 'number' && <p className={styles.recordScore}>本轮得分 <strong className={styles.number}>{attempt.score} / {attempt.totalPoints}</strong></p>}
                <PageLink href={recordsPath}>查看本场成绩</PageLink>
              </> : <p>{initial.kind === 'practice' && attempt.scoreStatus === 'unpublished' ? attempt.practiceFeedbackTiming === 'after_submit' ? '正在核对本轮成绩' : '练习结束后可查看成绩' : stateName(attempt.scoreStatus)}</p>}
          </div>
        </section>
      </WorkPage>
    );
  return (
    <WorkPage
      title={attempt.taskTitle}
      actions={<>
        {earlierRecords && <PageLink href={recordsPath}>查看已交成绩</PageLink>}
        {isPractice && <Button id="restart-practice" variant="outline" disabled={locked}
          onClick={() => setConfirmRestart(true)}>重新练习</Button>}
        <Button variant="outline" onClick={leave.close}>
          返回我的{label}
        </Button>
      </>}
    >
      <div className={styles.examWorkspace}>
        <div ref={toolbar} className={styles.answerToolbar} aria-label="作答进度与交卷">
          <AnswerClock duration={duration} onExpire={onExpire} />
          <div className={styles.saveSummary}>
            <strong>已提交 {answered} / {attempt.questions.length} 题</strong>
            <span role="status" data-dirty={hasDraft || undefined}>{expired ? '时间已到，正在核对交卷状态' : pending ? '正在提交答案…' : failure ? '有提交结果待核对' : hasDraft
              ? `${submission.restoredDrafts ? '已恢复本页修改，' : ''}${drafts.size} 项修改未提交` : answers.size ? '答案已同步' : ''}</span>
          </div>
          <div className={styles.toolbarActions}>
            <Button id={`${cardId}-toggle`} className={styles.cardToggle} variant="outline" size="sm" aria-expanded={cardOpen} aria-controls={cardId}
              onClick={() => setCardOpen(value => !value)}>答题卡</Button>
            <Button id="learner-submit-attempt" size="sm" disabled={!!failure || locked} onClick={() => setConfirm(true)}>交卷</Button>
          </div>
        </div>
        <div className={styles.answerRoom}>
        <LearnerAnswerCard id={cardId} progress={progress} active={active} marked={marked} open={cardOpen} onOpenQuestion={openQuestion} onClose={closeCard} />
        <section className={styles.questionPanel} aria-label="题目作答">
          {refreshError && <AdminNotice tone="warning" actions={<Button size="sm" variant="outline" onClick={retryRefresh}>重试同步</Button>}>状态暂未同步，正在重试。{refreshError}</AdminNotice>}
          {question && (
            <>
              <div ref={questionStart} className={styles.questionHeading}>
                <div className={styles.questionContext}>
                  <span>第 {active + 1} / {attempt.questions.length} 题 · {kindName(question.type)} · {question.points} 分</span>
                  <Button size="sm" variant="ghost" aria-pressed={marked.has(question.id)} onClick={toggleReview}>
                    <Bookmark aria-hidden="true" fill={marked.has(question.id) ? 'currentColor' : 'none'} />{marked.has(question.id) ? '已标记回看' : '标记回看'}
                  </Button>
                </div>
                <h2 ref={heading} tabIndex={-1}>{question.stem}</h2>
              </div>
              {question.attachments?.length ? <div className={styles.attachments} aria-label="题目附件">
                {question.attachments.map(attachment => (
                  <Button key={attachment.id} size="sm" variant="outline" disabled={readOnly || file.busy} onClick={() => {
                    const path = `${address}/questions/${encodeURIComponent(question.id)}/attachments/${encodeURIComponent(attachment.id)}`;
                    void file.run(() => api.downloadAttachment(path, attachment.name), () => {});
                  }}><span>{file.busy ? '正在下载…' : '下载'} {attachment.name}</span></Button>
                ))}
              </div> : null}
              <ErrorMessage message={file.error} />
              {question.type === 'practical' && !readOnly && <LearnerQuestionInstances key={question.id}
                endpoint={`${address}/questions/${encodeURIComponent(question.id)}/instances`} api={api} />}
              {question.type === 'practical' ? <fieldset className={styles.flagList} disabled={locked}>
                <legend>提交 Flag</legend>
                {question.subquestions?.map((item, index) => <div key={item.id} className={styles.flagRow}>
                  <label htmlFor={`flag-${item.id}`}><strong>Flag {index + 1}</strong> {item.prompt !== `Flag ${index + 1}` && item.prompt} <small>{item.points} 分</small></label>
                  <div className={styles.flagEntry}><Textarea rows={1} className="min-h-9 py-1.5" id={`flag-${item.id}`} maxLength={2000} spellCheck={false} autoComplete="off"
                    value={String(drafts.get(item.id) ?? answers.get(item.id)?.textAnswer ?? '')}
                    onChange={event => submission.edit(item.id, event.target.value)} />
                    {controls(item.id, `提交 Flag ${index + 1}`, true)}</div>
                </div>)}
              </fieldset> :
                <fieldset className={styles.options} disabled={locked || (instant && !!failure)}>
                  <legend>{instant ? '选择即提交' : '作答选项'}</legend>
                  {question.options.map((option, i) => <label key={option.id} className={styles.answerOption}>
                    <input type={question.type === 'multiple_choice' ? 'checkbox' : 'radio'} name={question.id}
                      aria-label={option.text} checked={choices.includes(option.id)} onChange={event => {
                        const value = question.type !== 'multiple_choice' ? [option.id] : event.target.checked
                          ? [...choices, option.id] : choices.filter(id => id !== option.id);
                        submission.edit(question.id, value);
                        if (instant) void submission.send(question.id, value);
                      }} /><span className={styles.optionLetter} aria-hidden="true">{String.fromCharCode(65 + i)}</span><span>{option.text}</span>
                  </label>)}
                </fieldset>}
            </>
          )}
          <ErrorMessage message={failure?.message || mutation.error} />
          {failure && <Button variant="outline" disabled={!!pending} onClick={() => void submission.send(failure.id)}>核对已提交答案</Button>}
          {mutation.error && <Button variant="outline" onClick={reload}>刷新作答状态</Button>}
          {(question && question.type !== 'practical' || attempt.questions.length > 1) && <div className={styles.questionFooter}>
            {question && question.type !== 'practical' && controls(question.id, '提交本题', !instant || drafts.has(question.id))}
            {attempt.questions.length > 1 && <nav className={styles.questionNavigation} aria-label="切换题目">
              <Button variant="outline" size="sm" disabled={active === 0} onClick={() => openQuestion(active - 1)}>
                <ChevronLeft aria-hidden="true" />上一题
              </Button>
              <Button variant="outline" size="sm" disabled={active + 1 >= attempt.questions.length} onClick={() => openQuestion(active + 1)}>
                下一题<ChevronRight aria-hidden="true" />
              </Button>
            </nav>}
          </div>}
        </section>
        </div>
      </div>
      {confirm && !readOnly ? <AdminDialog
        open
        title="确认交卷"
        className={styles.submitDialog}
        pending={mutation.busy}
        size="compact"
        initialFocusRef={submitCancel}
        returnFocusId="learner-submit-attempt"
        onOpenChange={setConfirm}
        footer={<>
          <Button ref={submitCancel} variant="outline" disabled={mutation.busy} onClick={() => setConfirm(false)}>{hasDraft ? '返回作答' : '取消'}</Button>
          <Button variant="destructive" disabled={locked || !!failure} onClick={() => write(`${address}/submit`, 'POST', { expectedRevision: attempt.revision })}>
            {mutation.busy ? '正在交卷…' : hasDraft ? '仅用已提交答案交卷' : '确认交卷'}
          </Button>
        </>}
      >
        <div className={styles.submitSummary}>
          <p>
            {answered === attempt.questions.length && partial === 0
              ? `全部 ${answered} 题已提交。`
              : partial === 0
                ? `已完整提交 ${answered} 题，未提交 ${attempt.questions.length - answered} 题。`
                : `已完整提交 ${answered} 题，部分提交 ${partial} 题，未提交 ${attempt.questions.length - answered - partial} 题。`}
          </p>
          {hasDraft ? <p className={styles.submitWarning}>还有 {drafts.size} 项修改未提交，交卷后将丢失。</p> : <p>交卷后无法修改本轮答案。</p>}
          {(hasDraft || answered < attempt.questions.length) && <Button variant="outline" disabled={mutation.busy} onClick={() => {
            const next = progress.find(item => item.dirty || !item.complete);
            setConfirm(false);
            if (next) openQuestion(next.index);
          }}>检查未提交题目</Button>}
          {marked.size > 0 && <Button variant="ghost" disabled={mutation.busy} onClick={() => {
            const next = progress.find(item => marked.has(item.entry.id));
            setConfirm(false);
            if (next) openQuestion(next.index);
          }}>回看已标记的 {marked.size} 题</Button>}
          <ErrorMessage message={mutation.error} />
          {mutation.error && <Button variant="outline" disabled={mutation.busy} onClick={reload}>刷新交卷状态</Button>}
        </div>
      </AdminDialog> : null}
      {confirmRestart && !readOnly ? <AdminConfirmationDialog
        open
        title="放弃本轮并重新练习？"
        pending={mutation.busy}
        description={mutation.error || (attempt.questions.some(item => item.type === 'practical') ? '重开后本轮作答作废，已开启的靶机将被回收。' : '重开后本轮作答作废。')}
        cancelLabel="继续本轮"
        confirmLabel="确认重开"
        returnFocusId="restart-practice"
        onOpenChange={setConfirmRestart}
        onConfirm={restartPractice}
      /> : null}
      {leave.confirmation}
    </WorkPage>
  );
}

function withoutAttempt(query: ReturnType<typeof useSearchParams>) {
  const params = new URLSearchParams(query);
  params.delete('attempt');
  params.delete('item');
  return params;
}
