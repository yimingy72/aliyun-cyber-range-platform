'use client';

import { useAdminRouter } from '@/components/admin/shared/admin-route-link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Check, ChevronLeft, ChevronRight, CircleDot, Pencil } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { AdminApiError } from '@/lib/admin-api';
import { AdminConfirmationDialog } from '../shared/admin-dialog';
import { useUnsavedChanges } from '../use-unsaved-changes';
import { LearnerQuestionInstances } from './learner-question-instances';
import { pageNumber, useResultRefresh } from './learner-task-navigation';
import { useAnswerSubmission } from './use-answer-submission';
import { ErrorMessage, PageLink, useTheoryMutation, useTheoryRequest, WorkPage } from './workspace';
import { learningApi, stateName, taskKindLabel, type Attempt } from './assessment-model';
import { kinds } from './content-model';
import { TaskStatus } from './assessment-presentation';
import styles from './workspace.module.css';

function AnswerClock({ duration, onExpire }: { duration: number; onExpire: () => void }) {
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
}

export function AnswerRoom({ initial, closesAt, reload, returnTo, recordsPath, earlierRecords }: {
  initial: Attempt;
  earlierRecords: boolean;
  closesAt: string;
  reload: () => void;
  returnTo: string;
  recordsPath: string;
}) {
  const api = useTheoryRequest(true);
  const label = taskKindLabel(initial.kind);
  const query = useSearchParams();
  const [active, setActive] = useState(() => Math.min(pageNumber(query.get('item')), Math.max(1, initial.questions.length)) - 1);
  const heading = useRef<HTMLHeadingElement>(null);
  function openQuestion(index: number) {
    if (index === active) return;
    setActive(index);
    const url = new URL(window.location.href);
    url.searchParams.set('item', String(index + 1));
    window.history.replaceState(window.history.state, '', url);
    requestAnimationFrame(() => {
      heading.current?.scrollIntoView({ block: 'nearest' });
      heading.current?.focus({ preventScroll: true });
    });
  }
  const [confirm, setConfirm] = useState(false);
  const [confirmRestart, setConfirmRestart] = useState(false);
  const restartReceipt = useRef<{ operationId: string; expectedRevision: number } | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [expiredClock, setExpiredClock] = useState('');
  const checkedDeadline = useRef('');
  const mutation = useTheoryMutation();
  const router = useAdminRouter();
  const submission = useAnswerSubmission(initial, api.request, () => setForbidden(true));
  const { attempt, setAttempt, drafts, answers, pending, failure } = submission;
  const duration = Date.parse(attempt.deadline) - Date.parse(attempt.serverNow);
  const clockKey = `${attempt.id}/${attempt.deadline}/${attempt.serverNow}`;
  const onExpire = useCallback(() => setExpiredClock(clockKey), [clockKey]);
  const expired = duration <= 0 || expiredClock === clockKey;
  const readOnly = attempt.state !== 'in_progress' || expired;
  const hasDraft = drafts.size > 0;
  const leave = useUnsavedChanges({
    when: () => hasDraft && !readOnly,
    onClose: () => router.push(returnTo),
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
  const progress = useMemo(() => attempt.questions.map((entry, index) => {
    const ids = entry.subquestions?.length ? entry.subquestions.map(item => item.id) : [entry.id];
    const count = ids.filter(id => answers.has(id)).length;
    return { entry, index, count, complete: count === ids.length, dirty: ids.some(id => drafts.has(id)) };
  }), [attempt.questions, answers, drafts]);
  const answered = progress.filter(state => state.complete).length;
  const partial = progress.filter(state => state.count > 0 && !state.complete).length;
  const groups = useMemo(() => [...kinds, ['practical', '实操题'] as const]
    .map(([type, name]) => ({ type, name, questions: progress.filter(({ entry }) => entry.type === type) }))
    .filter(group => group.questions.length > 0), [progress]);
  function answerState(id: string) {
    const saved = answers.get(id);
    if (pending === id) return '正在核对…';
    if (failure?.id === id) return '提交待核对';
    if (!saved) return null;
    if (drafts.has(id)) return '已修改，未提交';
    if (isPractice && typeof saved.correct === 'boolean') return saved.correct ? '已提交 · 正确' : '已提交 · 错误';
    return '已提交';
  }
  function controls(id: string, label: string, explicit: boolean) {
    const value = drafts.get(id);
    const feedback = isPractice && !drafts.has(id) ? answers.get(id)?.correct : undefined;
    const status = answerState(id);
    return <div className={styles.answerControls}>
      <span role="status" data-correct={feedback} className={status ? styles.verdict : 'sr-only'}>{status}</span>
      {drafts.has(id) && !failure && <Button variant="ghost" size="sm" disabled={locked} onClick={() => {
        const saved = answers.get(id);
        submission.edit(id, typeof value === 'string' ? saved?.textAnswer ?? '' : saved?.selectedOptionIds ?? []);
      }}>撤销修改</Button>}
      {explicit && <Button size="sm" disabled={locked || !!failure || value === undefined || !value.length}
        onClick={() => void submission.send(id, value)}>{label}</Button>}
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
          return await api.request<Attempt>(path, method, body);
        } catch (failure) {
          if (failure instanceof AdminApiError && [401, 403, 404].includes(failure.status)) setForbidden(true);
          throw failure;
        }
      },
      (next) => {
        setAttempt(next);
        setConfirm(false);
      },
    );
  }
  function restartPractice() {
    const receipt = restartReceipt.current ??= { operationId: crypto.randomUUID(), expectedRevision: attempt.revision };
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
      const url = new URL(window.location.href);
      url.searchParams.set('attempt', next.id);
      url.searchParams.delete('item');
      window.history.replaceState(null, '', url);
    });
  }
  if (forbidden)
    return (
      <WorkPage title={`${label}不可访问`} description="返回任务列表可查看当前开放的安排。" actions={<PageLink href={returnTo}>返回我的{label}</PageLink>}>
        <ErrorMessage message={mutation.error || '当前任务权限已变化。'} retry={reload} />
      </WorkPage>
    );
  if (attempt.state !== 'in_progress')
    return (
      <WorkPage title={attempt.taskTitle} description="查看本轮作答状态和已公布的成绩。" actions={<PageLink href={returnTo}>返回我的{label}</PageLink>}>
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
      description="通过题号切换题目，查看各题提交进度。"
      actions={<>
        {earlierRecords && <PageLink href={recordsPath}>查看已交成绩</PageLink>}
        {isPractice && <Button id="restart-practice" variant="outline" disabled={locked}
          onClick={() => setConfirmRestart(true)}>重新练习</Button>}
        <Button variant="outline" onClick={leave.close}>
          返回我的{label}
        </Button>
      </>}
    >
      <div className={styles.answerRoom}>
        <section className={styles.questionPanel} aria-label="题目作答">
          {question && (
            <>
              <div className={styles.questionHeading}>
                <h2 ref={heading} tabIndex={-1}>{question.stem}</h2>
              </div>
              {question.attachments?.length ? <div className={styles.actions} aria-label="题目附件">
                {question.attachments.map(attachment => (
                  <Button key={attachment.id} size="sm" variant="outline" disabled={readOnly || file.busy} onClick={() => {
                    const path = `${address}/questions/${encodeURIComponent(question.id)}/attachments/${encodeURIComponent(attachment.id)}`;
                    void file.run(() => api.downloadAttachment(path, attachment.name), () => {});
                  }}>下载 {attachment.name}</Button>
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
        <aside className={styles.answerCard} aria-label="答题卡">
          <AnswerClock duration={duration} onExpire={onExpire} />
          <div className={styles.cardCount} role="status">
            <span><Check aria-hidden="true" />已提交</span>
            <strong className={styles.number}>{answered} / {attempt.questions.length}</strong>
          </div>
          <nav className={styles.cardGroups} aria-label="题号">
            {groups.map(({ type, name, questions }) => (
              <section key={type} aria-label={name}>
                {groups.length > 1 && <h3>{name}</h3>}
                <div className={styles.cardKeys}>{questions.map(state => {
                  const { entry, index } = state;
                  const status = state.complete ? '已提交' : state.count ? '部分已提交' : '未提交';
                  const description = state.dirty ? `${status}，有未提交修改` : status;
                  return <button type="button" key={entry.id} aria-current={index === active ? 'step' : undefined} title={description}
                    data-progress={state.complete ? 'complete' : state.count ? 'partial' : 'empty'}
                    aria-label={`第 ${index + 1} 题，${description}`} onClick={() => openQuestion(index)}>
                    {index + 1}
                    {state.complete ? <Check className={styles.cardMark} aria-hidden="true" />
                      : state.count ? <CircleDot className={styles.cardMark} aria-hidden="true" /> : null}
                    {state.dirty && <Pencil className={styles.cardEdit} aria-hidden="true" />}
                  </button>;
                })}</div>
              </section>
            ))}
          </nav>
          <footer className={styles.cardFooter}>
            {groups.some(group => group.type === 'practical') && <div className={styles.cardLegend}>
              <CircleDot aria-hidden="true" />部分提交
            </div>}
            <Button disabled={!!failure || locked} onClick={() => setConfirm(true)}>交卷</Button>
          </footer>
        </aside>
      </div>
      <AdminConfirmationDialog
        open={confirm && !readOnly}
        title="确认交卷"
        pending={mutation.busy}
        description={
          mutation.error ||
          `已完整提交 ${answered} 题，部分提交 ${partial} 题，未提交 ${attempt.questions.length - answered - partial} 题。${hasDraft ? `还有 ${drafts.size} 项修改未提交。仅用已提交答案交卷将舍弃这些修改。` : '交卷后本轮答案冻结。'}`
        }
        cancelLabel={hasDraft ? '返回作答' : '取消'}
        confirmLabel={hasDraft ? '仅用已提交答案交卷' : '确认交卷'}
        onOpenChange={setConfirm}
        onConfirm={() => write(`${address}/submit`, 'POST', { expectedRevision: attempt.revision })}
      />
      <AdminConfirmationDialog
        open={confirmRestart && !readOnly}
        title="放弃本轮并重新练习？"
        pending={mutation.busy}
        description={mutation.error || '确认后立即进入新一轮。本轮作答作废，已开启的靶机开始回收。'}
        cancelLabel="继续本轮"
        confirmLabel="确认重开"
        returnFocusId="restart-practice"
        onOpenChange={setConfirmRestart}
        onConfirm={restartPractice}
      />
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
