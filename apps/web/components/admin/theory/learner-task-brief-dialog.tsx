'use client';

import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { createClientUuid } from '@/lib/client-uuid';
import { AdminDialog } from '../shared/admin-dialog';
import { AdminNotice } from '../shared/admin-notice';
import { ContentActivity } from '../shared/content-activity';
import {
  assessmentCategory,
  environmentLimitLabel,
  learningApi,
  stateName,
  taskKindLabel,
  type Attempt,
  type LearnerTask,
  type TaskKind,
} from './assessment-model';
import { TaskStatus, TaskWindow } from './assessment-presentation';
import { useResultRefresh } from './learner-task-navigation';
import { useLearnerTaskRead } from './use-learner-task-read';
import { ErrorMessage, useTheoryMutation, useTheoryRequest } from './workspace';
import workspaceStyles from './workspace.module.css';
import learnerStyles from './learner-assessment.module.css';

const styles = { ...workspaceStyles, ...learnerStyles };

const BRIEF_DIALOG_CLASS = [
  'h-[min(30rem,calc(100dvh-4rem))] max-h-[calc(100dvh-2rem)]',
  '[&>.admin-dialog-body]:flex [&>.admin-dialog-body]:min-h-0',
  '[&>.admin-dialog-body]:flex-col [&>.admin-dialog-body]:gap-3',
  '[&>.admin-dialog-body]:overflow-y-auto',
].join(' ');

export function nextTaskChange(task: LearnerTask) {
  const now = Date.parse(task.serverNow);
  if (task.phase === 'scheduled') return Date.parse(task.opensAt) - now;
  if (
    task.kind === 'practice'
    && task.practiceFeedbackTiming === 'after_submit'
    && task.resultStatus === 'grading'
  ) {
    return 2_000;
  }
  if (task.phase === 'open') return Date.parse(task.closesAt) - now;
  if (task.resultStatus === 'grading' && now - Date.parse(task.closesAt) < 30_000) return 2_000;
  return Infinity;
}

export function availableDurationLabel(seconds: number) {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor(seconds / 3_600) % 24;
  const minutes = Math.floor(seconds / 60) % 60;
  const dayPart = days ? `${days} 天 ` : '';
  const hourPart = days || hours ? `${hours} 小时 ` : '';
  return `${dayPart}${hourPart}${minutes} 分 ${seconds % 60} 秒`;
}

export function learnerTaskState(row: LearnerTask) {
  if (row.unavailableReason === 'eligibility_revoked' || row.unavailableReason === 'class_unavailable') {
    return row.unavailableReason;
  }
  return row.activeAttemptId ? 'in_progress' : row.phase;
}

export function learnerTaskMessage(row: LearnerTask) {
  if (row.unavailableReason === 'eligibility_revoked') return stateName(row.unavailableReason);
  if (row.phase === 'ended' && row.resultStatus === 'not_started') return `未参加${taskKindLabel(row.kind)}`;
  if (row.resultStatus === 'not_submitted') return '本轮尚未交卷';
  if (row.resultStatus === 'needs_review') return '成绩待核验';
  if (row.resultStatus === 'grading') return '正在判分';
  if (row.resultStatus === 'waiting_end') return `${taskKindLabel(row.kind)}结束后可查看成绩`;
  return stateName(row.unavailableReason ?? row.phase);
}

export function computeAvailableSeconds(
  row: LearnerTask | undefined,
  classExpiry: string | null | undefined,
): number | null {
  if (!row) return null;
  if (row.availableSeconds !== undefined && row.availableSeconds !== null) {
    return row.availableSeconds;
  }
  if (!classExpiry) return null;
  const startTime = Math.max(Date.parse(row.opensAt), Date.parse(row.serverNow));
  const limitEnd = row.durationMinutes ? startTime + row.durationMinutes * 60_000 : Infinity;
  const endTime = Math.min(Date.parse(row.closesAt), Date.parse(classExpiry), limitEnd);
  return Math.max(0, Math.floor((endTime - startTime) / 1000));
}

export type LearnerTaskBriefDialogProps = {
  taskId: string;
  defaultKind?: TaskKind;
  initialTask?: LearnerTask | null;
  returnFocusId?: string;
  onClose: () => void;
  onEnterAttempt: (taskId: string, attemptId: string, kind: TaskKind) => void;
  onOpenRecords: (task: LearnerTask) => void;
};

export function LearnerTaskBriefDialog({
  taskId,
  defaultKind = 'assessment',
  initialTask = null,
  returnFocusId,
  onClose,
  onEnterAttempt,
  onOpenRecords,
}: LearnerTaskBriefDialogProps) {
  const api = useTheoryRequest(true);
  const address = `${learningApi}/tasks/${encodeURIComponent(taskId)}`;
  const task = useLearnerTaskRead<LearnerTask>(api.request, address);
  const mutation = useTheoryMutation();
  const [confirmStart, setConfirmStart] = useState(false);
  const operation = useRef<string | null>(null);

  const row = task.data;
  const kind = row?.kind ?? initialTask?.kind ?? defaultKind;
  const label = taskKindLabel(kind);
  const taskState = row ? learnerTaskState(row) : undefined;
  const availableSeconds = computeAvailableSeconds(row, api.profile?.currentClass?.expiresAt);
  const hasAvailableWindow = availableSeconds !== null && Number.isFinite(availableSeconds);
  const unavailableMessage = row ? learnerTaskMessage(row) : '';
  const showUnavailable = Boolean(
    row
    && !row.activeAttemptId
    && !row.canStart
    && row.resultStatus !== 'available'
    && unavailableMessage !== stateName(taskState ?? row.phase),
  );
  const isDangerReason = Boolean(
    row
    && (row.unavailableReason === 'eligibility_revoked'
      || row.unavailableReason === 'class_unavailable'
      || row.unavailableReason === 'class_expired'),
  );

  useResultRefresh(
    row?.serverNow,
    row && row.phase !== 'ended'
      ? Math.min(nextTaskChange(row), 30_000)
      : row
        ? nextTaskChange(row)
        : null,
    task.retry,
  );

  function start() {
    operation.current ??= createClientUuid();
    void mutation.run(
      () => api.request<Attempt>(`${address}/attempts`, 'POST', { operationId: operation.current }),
      (saved) => {
        operation.current = null;
        setConfirmStart(false);
        onEnterAttempt(taskId, saved.id, saved.kind ?? kind);
      },
    );
  }

  const startLabel = mutation.busy
    ? '正在进入…'
    : kind === 'practice'
      ? row?.usedAttempts
        ? '再次练习'
        : '开始练习'
      : '开始作答';

  return (
    <>
      <AdminDialog
        open
        size="wide"
        title={row?.title ?? initialTask?.title ?? `${label}详情`}
        titleBadge={taskState ? <TaskStatus state={taskState} /> : undefined}
        closeLabel={`关闭${label}详情`}
        className={BRIEF_DIALOG_CLASS}
        returnFocusId={returnFocusId}
        pending={mutation.busy}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
        footer={
          <>
            {row?.resultStatus === 'available' ? (
              <Button
                type="button"
                variant="outline"
                className="mr-auto"
                disabled={mutation.busy}
                onClick={() => onOpenRecords(row)}
              >
                查看本场成绩
              </Button>
            ) : null}
            <Button type="button" variant="outline" disabled={mutation.busy} onClick={onClose}>
              关闭
            </Button>
            {row?.activeAttemptId ? (
              <Button
                type="button"
                onClick={() => onEnterAttempt(row.id, row.activeAttemptId!, kind)}
              >
                继续作答
              </Button>
            ) : row?.canStart ? (
              <Button
                id="learner-brief-start"
                type="button"
                disabled={mutation.busy}
                onClick={
                  kind === 'practice'
                    ? start
                    : () => {
                        setConfirmStart(true);
                        task.retry();
                      }
                }
              >
                {startLabel}
              </Button>
            ) : null}
          </>
        }
      >
        {task.error ? (
          <ErrorMessage message={task.error} retry={task.retry} />
        ) : !row ? (
          <ContentActivity label={`正在加载${label}`} />
        ) : (
          <>
            {task.refreshError ? (
              <AdminNotice
                tone="warning"
                actions={
                  <Button type="button" size="sm" variant="outline" onClick={task.retry}>
                    重试
                  </Button>
                }
              >
                任务安排暂未更新，正在重试。{task.refreshError}
              </AdminNotice>
            ) : null}
            <dl className="admin-dialog-summary">
              <dt>开放时间</dt>
              <dd><TaskWindow opensAt={row.opensAt} closesAt={row.closesAt} /></dd>
              <dt>所属班级</dt>
              <dd>{row.className}</dd>
              <dt>卷面</dt>
              <dd>
                {row.questionCount} 题 · {row.totalPoints} 分 · {assessmentCategory(row.category)}
              </dd>
              <dt>作答时长</dt>
              <dd>
                {kind === 'practice' || !row.durationMinutes
                  ? '以任务截止为限'
                  : `每轮 ${row.durationMinutes} 分钟`}
              </dd>
              <dt>作答次数</dt>
              <dd>
                {kind === 'practice'
                  ? row.usedAttempts > 0
                    ? `开放期间不限次数（已开始 ${row.usedAttempts} 轮）`
                    : '开放期间不限次数'
                  : `已用 ${row.usedAttempts} / ${row.maxAttempts} 次`}
              </dd>
            </dl>
            {row.description || row.hasEnvironmentQuestions || kind === 'practice' ? (
              <div className={styles.briefDialogNotes}>
                {row.description ? <p className={styles.stem}>{row.description}</p> : null}
                {row.hasEnvironmentQuestions ? (
                  <p>
                    <span>{environmentLimitLabel}</span>{' '}
                    <strong className="font-mono">{row.environmentLimit ?? 3}</strong> 道
                  </p>
                ) : null}
                {kind === 'practice' ? (
                  <p>
                    提交答案后可看正误。整轮成绩
                    {row.practiceFeedbackTiming === 'after_submit'
                      ? '在交卷判分后'
                      : '在练习结束并判分后'}
                    公布
                    {row.showPracticeExplanations ? '，同时显示解析。' : '。'}
                  </p>
                ) : null}
              </div>
            ) : null}
            {!row.activeAttemptId && row.canStart && hasAvailableWindow ? (
              <div className={styles.briefRemaining}>
                <span>现在开始可用</span>
                <strong className={styles.number}>{availableDurationLabel(availableSeconds)}</strong>
              </div>
            ) : null}
            {showUnavailable ? (
              <AdminNotice tone={isDangerReason ? 'error' : 'info'}>{unavailableMessage}</AdminNotice>
            ) : null}
            {!confirmStart && mutation.error ? (
              <ErrorMessage message={mutation.error} retry={start} />
            ) : null}
          </>
        )}
      </AdminDialog>
      {confirmStart && row ? (
        <AdminDialog
          open
          title="开始考核"
          size="compact"
          returnFocusId="learner-brief-start"
          pending={mutation.busy}
          onOpenChange={setConfirmStart}
          footer={
            <>
              <Button
                type="button"
                variant="outline"
                disabled={mutation.busy}
                onClick={() => setConfirmStart(false)}
              >
                取消
              </Button>
              <Button
                type="button"
                disabled={mutation.busy || !row.canStart}
                onClick={start}
              >
                {mutation.busy ? '正在开始…' : '确认开始'}
              </Button>
            </>
          }
        >
          <div className="grid gap-3">
            <p>
              {row.canStart && hasAvailableWindow
                ? `确认后立即开始计时，本次可用 ${availableDurationLabel(availableSeconds)}。`
                : '确认后立即开始计时。'}
            </p>
            {!row.canStart ? <p role="status">{learnerTaskMessage(row)}</p> : null}
            <ErrorMessage message={mutation.error} retry={task.retry} />
          </div>
        </AdminDialog>
      ) : null}
    </>
  );
}
