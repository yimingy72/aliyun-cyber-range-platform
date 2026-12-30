'use client';

import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { RefreshCw, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DateTimePicker, parseLocalDate } from '@/components/ui/date-time-picker';
import { Input } from '@/components/ui/input';
import { ContentActivity } from '@/components/admin/shared/content-activity';
import { createClientUuid } from '@/lib/client-uuid';
import { useAdminEntryQuery, useAdminPageIsVisible } from '../admin-page-cache';
import { AdminDataTableText, type AdminDataColumn } from '../shared/admin-data-table';
import { AdminDialog } from '../shared/admin-dialog';
import { AdminNotice } from '../shared/admin-notice';
import { AdminQueryLink } from '../shared/admin-query-link';
import { useAdminRouter } from '../shared/admin-route-link';
import { deferAdminScreen } from '../shared/defer-admin-screen';
import { TeachingConfigSheet } from '../teaching-config-sheet';
import {
  assessmentCategory, environmentLimitLabel, learningApi, stateName, taskKindLabel,
  type Attempt, type LearnerTask, type PublishedRecord, type TaskKind,
} from './assessment-model';
import { TaskStatus, TaskWindow } from './assessment-presentation';
import {
  availableDurationLabel, computeAvailableSeconds, LearnerTaskBriefDialog,
  learnerTaskMessage, learnerTaskState, nextTaskChange,
} from './learner-task-brief-dialog';
import { pageNumber, useLearnerTaskNavigation, useResultRefresh } from './learner-task-navigation';
import { LearnerTaskRecordsDialog } from './learner-task-records-dialog';
import { useLearnerTaskRead } from './use-learner-task-read';
import {
  assessmentPath, Choice, dateLabel, ErrorMessage, PageLink, Paging, RecordsTable,
  type PageData, useTheoryDirectory, useTheoryMutation, useTheoryRead, useTheoryRequest, WorkPage,
} from './workspace';
import workspaceStyles from './workspace.module.css';
import learnerStyles from './learner-assessment.module.css';

const styles = { ...workspaceStyles, ...learnerStyles };

const AnswerRoom = deferAdminScreen(() =>
  import('./learner-answer-room').then((module) => module.AnswerRoom),
);

type TaskListLocation = { page: number; search: string; phase: string; date: string };
const phaseChoices = [
  ['all', '全部状态'], ['scheduled', '待开始'], ['open', '进行中'], ['ended', '已结束'],
] as const;

function taskListLocation(params: Pick<URLSearchParams, 'get'>, from = false): TaskListLocation {
  const phase = params.get(from ? 'fromPhase' : 'phase') ?? '';
  const date = params.get(from ? 'fromDate' : 'date') ?? '';
  return {
    page: pageNumber(params.get(from ? 'fromPage' : 'page')),
    search: (params.get(from ? 'fromSearch' : 'search') ?? '').trim().slice(0, 120),
    phase: phaseChoices.some(([key]) => key !== 'all' && key === phase) ? phase : '',
    date: parseLocalDate(date, false) ? date : '',
  };
}

function listHref(location: TaskListLocation, kind?: TaskKind) {
  const path = kind === 'practice' ? `${assessmentPath}/practice` : assessmentPath;
  const query = new URLSearchParams();
  if (location.page > 1) query.set('page', String(location.page));
  if (location.search) query.set('search', location.search);
  if (location.phase) query.set('phase', location.phase);
  if (location.date) query.set('date', location.date);
  return query.size ? `${path}?${query}` : path;
}

function originQuery(location: TaskListLocation): Record<string, string> {
  return {
    ...(location.page > 1 ? { fromPage: String(location.page) } : {}),
    ...(location.search ? { fromSearch: location.search } : {}),
    ...(location.phase ? { fromPhase: location.phase } : {}),
    ...(location.date ? { fromDate: location.date } : {}),
  };
}

function recordsHref(taskId: string, origin: TaskListLocation, kind?: TaskKind) {
  const params = new URLSearchParams({
    taskId, ...originQuery(origin), ...(kind === 'practice' ? { kind } : {}),
  });
  return `${assessmentPath}/records?${params}`;
}

export function LearnerAssessment({ id, records = false, kind = 'assessment' }: {
  id?: string; records?: boolean; kind?: TaskKind;
}) {
  const { source } = useTheoryRequest(true);
  const taskId = useAdminEntryQuery().get('taskId');
  if (id) return <TaskEntry key={`${source}:${id}`} id={id} />;
  if (records) return <PublishedRecords key={`${source}:${taskId}`} taskId={taskId} />;
  return <MyTasks key={`${source}:${kind}`} kind={kind} />;
}

function MyTasks({ kind }: { kind: TaskKind }) {
  const label = taskKindLabel(kind);
  const api = useTheoryRequest(true);
  const router = useAdminRouter();
  const entryQuery = useAdminEntryQuery();
  const pageVisible = useAdminPageIsVisible();
  const location = taskListLocation(entryQuery);
  const { page, search, phase, date } = location;
  const requestedBriefId = (entryQuery.get('brief') ?? '').trim();
  const requestedRecordsTaskId = (entryQuery.get('recordsTaskId') ?? '').trim();

  const [dateDraft, setDateDraft] = useState(date);
  useEffect(() => setDateDraft(date), [date]);

  const [briefTarget, setBriefTarget] = useState<{
    taskId: string; initialTask?: LearnerTask | null; returnFocusId?: string;
  } | null>(null);
  const [recordsTarget, setRecordsTarget] = useState<{
    taskId: string; taskTitle?: string; returnFocusId?: string;
  } | null>(null);

  const consumedQueryRef = useRef<string | null>(null);
  useEffect(() => {
    if (!pageVisible) return;
    const token = requestedBriefId ? `brief:${requestedBriefId}`
      : requestedRecordsTaskId ? `records:${requestedRecordsTaskId}` : null;
    if (!token) { consumedQueryRef.current = null; return; }
    if (consumedQueryRef.current === token) return;
    consumedQueryRef.current = token;
    if (requestedBriefId) {
      setRecordsTarget(null);
      setBriefTarget({ taskId: requestedBriefId });
    } else if (requestedRecordsTaskId) {
      setBriefTarget(null);
      setRecordsTarget({ taskId: requestedRecordsTaskId });
    }
    window.history.replaceState(null, '', listHref(location, kind));
  }, [pageVisible, requestedBriefId, requestedRecordsTaskId,
    location.page, location.search, location.phase, location.date, kind]);

  const query = new URLSearchParams({ page: String(page), pageSize: '20' });
  if (kind === 'practice') query.set('kind', kind);
  if (search) query.set('search', search);
  if (phase) query.set('phase', phase);
  if (date) {
    query.set('scheduleDate', date);
    query.set('scheduleDays', '1');
    query.set('timeZone', Intl.DateTimeFormat().resolvedOptions().timeZone);
  }
  const retainDefault = Boolean(api.profile?.learnerLogin?.classId) && page === 1 && !search && !phase && !date;
  const list = useTheoryDirectory<PageData<LearnerTask> & { serverNow: string }>(
    api.request, `${learningApi}/tasks?${query}`, retainDefault, 'learning',
  );
  useResultRefresh(list.data?.serverNow, Math.min(...(list.data?.items.map(nextTaskChange) ?? [])), list.retry);

  const recordList = `${assessmentPath}/records?${new URLSearchParams({ ...originQuery(location), kind })}`;
  const filtered = Boolean(search || phase || date);
  const filter = (values: Partial<TaskListLocation>) =>
    window.history.replaceState(null, '', listHref({ ...location, page: 1, ...values }, kind));

  function attemptHref(taskId: string, attemptId: string, targetKind: TaskKind) {
    const params = new URLSearchParams({
      attempt: attemptId, ...originQuery(location), ...(targetKind === 'practice' ? { kind: targetKind } : {}),
    });
    return `${assessmentPath}/${encodeURIComponent(taskId)}?${params}`;
  }
  function enterAttempt(taskId: string, attemptId: string, targetKind: TaskKind) {
    setBriefTarget(null);
    router.push(attemptHref(taskId, attemptId, targetKind));
  }
  function openBrief(row: LearnerTask, returnFocusId: string) {
    setRecordsTarget(null);
    setBriefTarget({ taskId: row.id, initialTask: row, returnFocusId });
  }
  function openRecords(row: LearnerTask, returnFocusId?: string) {
    setBriefTarget(null);
    setRecordsTarget({ taskId: row.id, taskTitle: row.title, returnFocusId });
  }

  return (
    <WorkPage
      paginated
      title={`我的${label}`}
      actions={<PageLink href={recordList}>成绩与记录</PageLink>}
      filters={<>
        <form role="search" className={`admin-list-search ${styles.librarySearch} ${styles.taskSearch}`}
          onSubmit={(event) => {
            event.preventDefault();
            const keyword = String(new FormData(event.currentTarget).get('keyword') ?? '').trim();
            filter({ search: keyword, date: dateDraft });
          }}>
          <Search aria-hidden="true" className="size-4" />
          <Input aria-label={`搜索${label}名称`} placeholder={`搜索${label}名称`} type="search"
            key={search} name="keyword" maxLength={120} defaultValue={search} enterKeyHint="search" />
          <button type="submit" tabIndex={-1} className="sr-only">搜索</button>
        </form>
        <DateTimePicker className="w-36 shrink-0" includeTime={false} aria-label="开放日期" placeholder="开放日期"
          value={dateDraft} onValueChange={(value) => {
            setDateDraft(value);
            if (!value || parseLocalDate(value, false)) filter({ date: value });
          }} />
        <Choice label={`${label}状态`} value={phase || 'all'} values={phaseChoices}
          onChange={(value) => filter({ phase: value === 'all' ? '' : value })} />
        <div className="flex items-center gap-1">
          {filtered && (
            <Button variant="ghost" size="sm"
              onClick={() => { setDateDraft(''); filter({ search: '', phase: '', date: '' }); }}>
              清除筛选
            </Button>
          )}
          <Button variant="outline" size="icon-sm" aria-label={`刷新${label}列表`}
            title={`刷新${label}列表`} onClick={list.retry}>
            <RefreshCw aria-hidden="true" />
          </Button>
        </div>
      </>}
    >
      <RecordsTable
        label={`我的${label}列表`}
        scrollKey={listHref(location, kind)}
        footer={
          <Paging label="学习任务分页" page={page} total={list.data?.total}
            isPending={!list.data && !list.error}
            onPageSelect={(next) => window.history.replaceState(null, '', listHref({ ...location, page: next }, kind))} />
        }
        rows={list.data?.items}
        error={list.error}
        retry={list.retry}
        id={(row) => row.id}
        empty={filtered ? `没有符合筛选条件的${label}。` : `暂无已发布给你的${label}。`}
        columns={[
          { id: 'title', label, width: '20%', minWidth: '9.5rem', priority: 'primary' },
          { id: 'class', label: '班级', width: '16%', minWidth: '8rem', priority: 'detail' },
          { id: 'category', label: '题目构成', width: '9%', minWidth: '6rem', priority: 'tertiary' },
          { id: 'window', label: '开放时段', width: '20%', minWidth: '11.5rem', priority: 'secondary', align: 'left' },
          { id: 'attempt', label: kind === 'practice' ? '已练次数' : '已用次数', width: '8%', minWidth: '5.5rem', priority: 'tertiary', align: 'left' },
          { id: 'result', label: '成绩', width: '9%', minWidth: '6rem', priority: 'secondary', align: 'left' },
          { id: 'state', label: '状态', width: '9%', minWidth: '6rem', priority: 'secondary' },
          { id: 'actions', label: '操作', width: '9%', minWidth: '6.5rem', priority: 'primary' },
        ]}
        cell={(row, key) => {
          const state = learnerTaskState(row);
          const canEnter = Boolean(row.activeAttemptId || (row.canStart && row.phase === 'open'));
          if (key === 'title') {
            const titleTriggerId = `learner-task-title-${row.id}`;
            return <>
              <AdminDataTableText asChild>
                <button id={titleTriggerId} type="button" aria-haspopup="dialog"
                  className={`${styles.rowTitle} ${styles.taskTitleButton}`}
                  onClick={() => openBrief(row, titleTriggerId)}>
                  {row.title}
                </button>
              </AdminDataTableText>
              <span className={styles.compactFacts}><TaskStatus state={state} />{assessmentCategory(row.category)}</span>
            </>;
          }
          if (key === 'class') return <AdminDataTableText>{row.className}</AdminDataTableText>;
          if (key === 'category') return assessmentCategory(row.category);
          if (key === 'window') return <TaskWindow opensAt={row.opensAt} closesAt={row.closesAt} compact />;
          if (key === 'state') return <span className={styles.taskStatus}><TaskStatus state={state} /></span>;
          if (key === 'attempt') {
            return <span className={styles.number}>{row.usedAttempts}{kind === 'assessment' && ` / ${row.maxAttempts}`}</span>;
          }
          if (key === 'result') {
            if (row.resultStatus === 'available') {
              if (!canEnter) return '已公布';
              const resultTriggerId = `learner-task-result-${row.id}`;
              return (
                <Button id={resultTriggerId} type="button" size="sm" variant="outline"
                  aria-haspopup="dialog" onClick={() => openRecords(row, resultTriggerId)}>
                  查看成绩
                </Button>
              );
            }
            if (row.resultStatus === 'waiting_end') return <span title={`${label}结束后可查看成绩`}>结束后可查</span>;
            if (row.resultStatus === 'not_started') return row.phase === 'ended' ? '未参加' : '尚未作答';
            return { not_submitted: '尚未交卷', grading: '正在判分', needs_review: '待核验' }[row.resultStatus];
          }
          if (row.activeAttemptId) {
            return <PageLink primary href={attemptHref(row.id, row.activeAttemptId, kind)}>继续作答</PageLink>;
          }
          const actionTriggerId = `learner-task-action-${row.id}`;
          if (row.canStart && row.phase === 'open') {
            return (
              <Button id={actionTriggerId} type="button" size="sm" variant="outline"
                aria-haspopup="dialog" onClick={() => openBrief(row, actionTriggerId)}>
                {kind === 'practice' && row.usedAttempts ? '再次练习' : `进入${label}`}
              </Button>
            );
          }
          if (row.resultStatus === 'available') {
            return (
              <Button id={actionTriggerId} type="button" size="sm" variant="outline"
                aria-haspopup="dialog" onClick={() => openRecords(row, actionTriggerId)}>
                查看成绩
              </Button>
            );
          }
          return (
            <Button id={actionTriggerId} type="button" size="sm" variant="outline"
              aria-haspopup="dialog" onClick={() => openBrief(row, actionTriggerId)}>
              查看详情
            </Button>
          );
        }}
      />
      {briefTarget ? (
        <LearnerTaskBriefDialog
          key={`${api.source}:${briefTarget.taskId}`}
          taskId={briefTarget.taskId}
          defaultKind={kind}
          initialTask={briefTarget.initialTask ?? list.data?.items.find((item) => item.id === briefTarget.taskId) ?? null}
          returnFocusId={briefTarget.returnFocusId}
          onClose={() => setBriefTarget(null)}
          onEnterAttempt={enterAttempt}
          onOpenRecords={(task) => openRecords(task, briefTarget.returnFocusId)}
        />
      ) : null}
      {recordsTarget ? (
        <LearnerTaskRecordsDialog
          key={`${api.source}:${recordsTarget.taskId}`}
          taskId={recordsTarget.taskId}
          taskTitle={recordsTarget.taskTitle ?? list.data?.items.find((item) => item.id === recordsTarget.taskId)?.title}
          returnFocusId={recordsTarget.returnFocusId}
          onClose={() => setRecordsTarget(null)}
        />
      ) : null}
    </WorkPage>
  );
}

function PublishedRecords({ taskId }: { taskId: string | null }) {
  const api = useTheoryRequest(true);
  const params = useSearchParams();
  const page = pageNumber(params.get('page'));
  const origin = taskListLocation(params, true);
  const kindValue = params.get('kind');
  const kind = kindValue === 'practice' || kindValue === 'assessment' ? kindValue : undefined;

  function recordList(next: number, currentTaskId: string | null) {
    const query = new URLSearchParams(originQuery(origin));
    if (next > 1) query.set('page', String(next));
    if (currentTaskId) query.set('taskId', currentTaskId);
    if (kind) query.set('kind', kind);
    return `${assessmentPath}/records${query.size ? `?${query}` : ''}`;
  }

  const query = new URLSearchParams({ page: String(page), pageSize: '20' });
  if (taskId) query.set('taskId', taskId);
  if (kind) query.set('kind', kind);
  const list = useTheoryRead<PageData<PublishedRecord> & { serverNow: string; nextCheckAt?: string | null }>(
    api.request, `${learningApi}/records?${query}`, true,
  );
  const refreshDelay = list.data?.nextCheckAt
    ? Date.parse(list.data.nextCheckAt) - Date.parse(list.data.serverNow)
    : null;
  useResultRefresh(list.data?.serverNow, refreshDelay, list.retry);

  const [selected, setSelected] = useState<string | null>(null);
  const record = list.data?.items.find((row) => row.attemptId === selected);
  const needsDetail = record?.kind === 'practice' && record.hasExplanations;
  const detailPath = record && needsDetail ? `${learningApi}/records/${encodeURIComponent(record.attemptId)}` : null;
  const detail = useTheoryRead<PublishedRecord>(api.request, detailPath);
  const verified = detail.data && detail.data.attemptId === record?.attemptId && detail.data.taskId === record.taskId
    ? detail.data : undefined;

  const hasPracticeRows = list.data?.items.some((row) => row.kind === 'practice');
  const aggregateLabel = kind === 'practice' || hasPracticeRows ? '当前成绩' : '最终成绩';
  const columns: readonly AdminDataColumn[] = !kind && !taskId
    ? [
        { id: 'title', label: '任务', width: '23%', minWidth: '9.5rem', priority: 'primary' },
        { id: 'class', label: '班级', width: '21%', minWidth: '8.5rem', priority: 'detail' },
        { id: 'kind', label: '类型', width: '7%', minWidth: '4.5rem', priority: 'tertiary' },
        { id: 'number', label: '轮次', width: '9%', minWidth: '5.5rem', priority: 'secondary', align: 'left' },
        { id: 'score', label: '本轮得分', width: '11%', minWidth: '6.5rem', priority: 'primary', align: 'left' },
        { id: 'aggregate', label: hasPracticeRows ? '当前成绩' : '最终成绩', width: '13%', minWidth: '8.5rem', priority: 'tertiary', align: 'left' },
        { id: 'endedAt', label: '交卷时间', width: '16%', minWidth: '10.5rem', priority: 'secondary', align: 'left' },
      ]
    : [
        { id: 'title', label: '任务', width: '25%', minWidth: '9.5rem', priority: 'primary' },
        { id: 'class', label: '班级', width: '22%', minWidth: '8.5rem', priority: 'detail' },
        { id: 'number', label: '轮次', width: '10%', minWidth: '5.5rem', priority: 'secondary', align: 'left' },
        { id: 'score', label: '本轮得分', width: '12%', minWidth: '6.5rem', priority: 'primary', align: 'left' },
        { id: 'aggregate', label: aggregateLabel, width: '14%', minWidth: '8.5rem', priority: 'tertiary', align: 'left' },
        { id: 'endedAt', label: '交卷时间', width: '17%', minWidth: '10.5rem', priority: 'secondary', align: 'left' },
      ];

  return (
    <WorkPage
      paginated
      title={taskId ? `本场${taskKindLabel(kind)}成绩` : '成绩与记录'}
      actions={<>
        {taskId && (
          <Button asChild variant="outline" size="sm">
            <AdminQueryLink href={recordList(1, null)}>全部成绩</AdminQueryLink>
          </Button>
        )}
        <PageLink href={listHref(origin, kind)}>返回我的{taskKindLabel(kind)}</PageLink>
      </>}
    >
      <RecordsTable
        label="我的任务成绩"
        footer={
          <Paging label="作答记录分页" page={page} total={list.data?.total} isPending={!list.data && !list.error}
            onPageSelect={(next) => { setSelected(null); window.history.replaceState(null, '', recordList(next, taskId)); }} />
        }
        rows={list.data?.items}
        error={list.error}
        retry={list.retry}
        id={(row) => row.attemptId}
        empty={
          kind === 'practice' ? '暂无可查看的练习成绩。'
            : list.data?.nextCheckAt ? '开放时段结束并完成判分后，成绩会自动显示。' : '暂无可查看的成绩。'
        }
        columns={columns}
        cell={(row, key) => {
          if (key === 'title') {
            return (
              <Button size="sm" variant="ghost" className={styles.recordTitle}
                id={`assessment-record-${row.attemptId}`} aria-label={row.taskTitle}
                aria-description={`第 ${row.number} 轮，交卷时间 ${dateLabel(row.endedAt)}`}
                aria-haspopup="dialog" onClick={() => setSelected(row.attemptId)}>
                <span className={styles.taskTitle} title={row.taskTitle}>{row.taskTitle}</span>
                <span className={styles.compactFacts}>
                  <strong>第 {row.number} 轮</strong>
                  <time dateTime={row.endedAt ?? undefined}>交卷 {dateLabel(row.endedAt)}</time>
                </span>
              </Button>
            );
          }
          if (key === 'class') return <AdminDataTableText>{row.className}</AdminDataTableText>;
          if (key === 'kind') return taskKindLabel(row.kind);
          if (key === 'number') return <span className={styles.number}>第 {row.number} 轮</span>;
          if (key === 'score') return <span className={`${styles.number} ${styles.score}`}>{row.score} / {row.totalPoints}</span>;
          if (key === 'aggregate') {
            const mode = row.aggregation === 'highest' ? '最高一次' : '最后一次';
            return row.aggregateScore === null ? '待核算' : `${row.aggregateScore}（${mode}）`;
          }
          return <time className={styles.number} dateTime={row.endedAt ?? undefined}>{dateLabel(row.endedAt)}</time>;
        }}
      />
      {record && (
        <TeachingConfigSheet title={`${record.taskTitle} · 第 ${record.number} 轮`}
          returnFocusId={`assessment-record-${record.attemptId}`} onClose={() => setSelected(null)}>
          <p className={styles.recordScore}>
            本轮得分 <strong className={styles.number}>{record.score} / {record.totalPoints}</strong>
          </p>
          <dl className={styles.recordFacts}>
            <div><dt>任务类型</dt><dd>{taskKindLabel(record.kind)}</dd></div>
            <div><dt>班级</dt><dd>{record.className}</dd></div>
            <div><dt>交卷时间</dt><dd>{dateLabel(record.endedAt)}</dd></div>
            <div>
              <dt>{record.kind === 'practice' ? '当前成绩' : '最终成绩'}</dt>
              <dd>
                {record.aggregateScore === null ? '待核算'
                  : `${record.aggregateScore}（${record.aggregation === 'highest' ? '最高一次' : '最后一次'}）`}
              </dd>
            </div>
          </dl>
          {needsDetail && !verified && (
            detail.error || detail.data
              ? <ErrorMessage message={detail.error ?? '无法核对本轮成绩明细。'} retry={detail.retry} />
              : <ContentActivity label="正在读取本轮解析" />
          )}
          <dl>
            {(verified?.items ?? record.items).map((item) => (
              <div key={item.questionId} className={`${styles.line} grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3`}>
                <dt className="min-w-0 break-words">{item.stemPreview ?? item.title}</dt>
                <dd className={styles.number}>{item.score} / {item.possiblePoints} 分</dd>
                {needsDetail && verified && item.learnerExplanation && (
                  <dd className="col-span-2 mt-1 whitespace-pre-wrap break-words text-sm">{item.learnerExplanation}</dd>
                )}
              </div>
            ))}
          </dl>
        </TeachingConfigSheet>
      )}
    </WorkPage>
  );
}

function TaskEntry({ id }: { id: string }) {
  const api = useTheoryRequest(true);
  const params = useSearchParams();
  const origin = taskListLocation(params, true);
  const address = `${learningApi}/tasks/${encodeURIComponent(id)}`;
  const task = useLearnerTaskRead<LearnerTask>(api.request, address);
  const mutation = useTheoryMutation();
  const [confirmStart, setConfirmStart] = useState(false);
  const [recordsOpen, setRecordsOpen] = useState(false);
  const [startedAttemptId, setStartedAttemptId] = useState<string | null>(null);
  const requestedAttemptId = params.get('attempt');
  useEffect(() => {
    if (requestedAttemptId) setStartedAttemptId(null);
  }, [requestedAttemptId]);
  const attemptId = requestedAttemptId || startedAttemptId || task.data?.activeAttemptId;

  useEffect(() => {
    if (attemptId) void AnswerRoom.preload().catch(() => undefined);
  }, [attemptId]);

  const attemptPath = (requestedAttemptId || startedAttemptId || task.data) && attemptId
    ? `${learningApi}/attempts/${encodeURIComponent(attemptId)}` : null;
  const attempt = useLearnerTaskRead<Attempt>(api.request, attemptPath);
  const operation = useRef<string | null>(null);
  const row = task.data;
  useLearnerTaskNavigation(id, row ? row.kind ?? 'assessment' : undefined);
  const kind = row?.kind ?? (params.get('kind') === 'practice' ? 'practice' : 'assessment');
  const label = taskKindLabel(kind);

  useResultRefresh(
    row?.serverNow,
    row && row.phase !== 'ended' ? Math.min(nextTaskChange(row), 30_000) : row && !attemptId ? nextTaskChange(row) : null,
    task.retry,
  );
  useResultRefresh(attempt.data?.state === 'in_progress' ? attempt.data.serverNow : undefined, 30_000, attempt.retry);

  const availableSeconds = computeAvailableSeconds(row, api.profile?.currentClass?.expiresAt);
  const hasAvailableWindow = availableSeconds !== null && Number.isFinite(availableSeconds);

  if (!task.error && !attempt.error && row && attemptId && attempt.data?.taskId === id && attempt.data.id === attemptId) {
    return (
      <AnswerRoom
        key={`${api.source}:${attemptId}`}
        initial={attempt.data}
        earlierRecords={kind === 'practice' && row.resultStatus === 'available'}
        closesAt={row.closesAt}
        reload={attempt.retry}
        refreshError={task.refreshError || attempt.refreshError}
        retryRefresh={() => { task.retry(); attempt.retry(); }}
        returnTo={listHref(origin, attempt.data.kind)}
        recordsPath={recordsHref(id, origin, attempt.data.kind)}
      />
    );
  }

  function start() {
    operation.current ??= createClientUuid();
    void mutation.run(
      () => api.request<Attempt>(`${address}/attempts`, 'POST', { operationId: operation.current }),
      (saved) => {
        operation.current = null;
        setConfirmStart(false);
        setStartedAttemptId(saved.id);
        const nextParams = new URLSearchParams({
          attempt: saved.id, ...originQuery(origin), ...(kind === 'practice' ? { kind } : {}),
        });
        window.history.replaceState(null, '', `${assessmentPath}/${encodeURIComponent(id)}?${nextParams}`);
      },
    );
  }

  const mismatchError = attempt.data && (attempt.data.taskId !== id || attempt.data.id !== attemptId)
    ? '当前作答与任务不匹配。' : '';
  const error = task.error || (row && (attempt.error || mismatchError));
  const unavailableMessage = row ? learnerTaskMessage(row) : '';
  const showUnavailable = row && !row.canStart && row.resultStatus !== 'available'
    && unavailableMessage !== stateName(row.phase);

  return (
    <WorkPage title={row?.title ?? `${label}详情`} actions={<PageLink href={listHref(origin, kind)}>返回我的{label}</PageLink>}>
      {error ? (
        <ErrorMessage message={error} retry={() => { task.retry(); attempt.retry(); }} />
      ) : !row || attemptId ? (
        <ContentActivity label={`正在加载${label}`} />
      ) : (
        <>
          <section className={`${styles.taskSummary} ${styles.learnerBrief}`} aria-label={`${label}安排`}>
            <div className={styles.taskWindow}>
              <div><h2>开放时间</h2><TaskWindow opensAt={row.opensAt} closesAt={row.closesAt} /></div>
              <TaskStatus state={row.phase} />
            </div>
            {task.refreshError && (
              <AdminNotice tone="warning" actions={<Button size="sm" variant="outline" onClick={task.retry}>重试</Button>}>
                任务安排暂未更新，正在重试。{task.refreshError}
              </AdminNotice>
            )}
            <dl className={styles.taskFacts}>
              <div><dt>班级</dt><dd>{row.className}</dd></div>
              <div>
                <dt>卷面</dt>
                <dd>{row.questionCount} 题 · {row.totalPoints} 分</dd>
                <dd className={styles.factDetail}>{assessmentCategory(row.category)}</dd>
              </div>
              <div>
                <dt>作答时长</dt>
                <dd>{kind === 'practice' || !row.durationMinutes ? '以任务截止为限' : `每轮 ${row.durationMinutes} 分钟`}</dd>
              </div>
              <div>
                <dt>作答次数</dt>
                <dd>{kind === 'practice' ? '开放期间不限次数' : `已用 ${row.usedAttempts} / ${row.maxAttempts} 次`}</dd>
                {kind === 'practice' && row.usedAttempts > 0 && <dd className={styles.factDetail}>已开始 {row.usedAttempts} 轮</dd>}
              </div>
            </dl>
            {(row.description || row.hasEnvironmentQuestions || kind === 'practice') && (
              <div className={styles.briefNotes}>
                {row.description && <p className={styles.stem}>{row.description}</p>}
                {row.hasEnvironmentQuestions && (
                  <p><span>{environmentLimitLabel}</span> <strong className="font-mono">{row.environmentLimit ?? 3}</strong> 道</p>
                )}
                {kind === 'practice' && (
                  <p>
                    提交答案后可看正误。整轮成绩
                    {row.practiceFeedbackTiming === 'after_submit' ? '在交卷判分后' : '在练习结束并判分后'}公布
                    {row.showPracticeExplanations ? '，同时显示解析。' : '。'}
                  </p>
                )}
              </div>
            )}
            {(row.canStart || row.resultStatus === 'available' || showUnavailable) && (
              <div className={styles.briefActions}>
                {row.canStart ? <>
                  {hasAvailableWindow && <p><strong>现在开始可用 {availableDurationLabel(availableSeconds)}</strong></p>}
                  <Button id="learner-task-start" className={styles.briefPrimary} disabled={mutation.busy}
                    onClick={kind === 'practice' ? start : () => { setConfirmStart(true); task.retry(); }}>
                    {mutation.busy ? '正在进入…' : kind === 'practice' ? row.usedAttempts ? '再次练习' : '开始练习' : '开始作答'}
                  </Button>
                </> : showUnavailable && <p>{unavailableMessage}</p>}
                {row.resultStatus === 'available' && (
                  <Button id="learner-entry-records" type="button" size="sm" variant="outline"
                    aria-haspopup="dialog" onClick={() => setRecordsOpen(true)}>
                    查看本场成绩
                  </Button>
                )}
              </div>
            )}
          </section>
          {!confirmStart && <ErrorMessage message={mutation.error} />}
          {!confirmStart && mutation.error && (
            <Button variant="outline" disabled={mutation.busy} onClick={start}>重试进入</Button>
          )}
          {confirmStart && (
            <AdminDialog open title="开始考核" size="compact" returnFocusId="learner-task-start"
              pending={mutation.busy} onOpenChange={setConfirmStart} footer={<>
                <Button variant="outline" disabled={mutation.busy} onClick={() => setConfirmStart(false)}>取消</Button>
                <Button disabled={mutation.busy || !row.canStart} onClick={start}>
                  {mutation.busy ? '正在开始…' : '确认开始'}
                </Button>
              </>}>
              <div className="grid gap-3">
                <p>
                  {row.canStart && hasAvailableWindow
                    ? `确认后立即开始计时，本次可用 ${availableDurationLabel(availableSeconds)}。`
                    : '确认后立即开始计时。'}
                </p>
                {!row.canStart && <p role="status">{learnerTaskMessage(row)}</p>}
                <ErrorMessage message={mutation.error} retry={task.retry} />
              </div>
            </AdminDialog>
          )}
          {recordsOpen ? (
            <LearnerTaskRecordsDialog
              key={`${api.source}:${row.id}`}
              taskId={row.id}
              taskTitle={row.title}
              returnFocusId="learner-entry-records"
              onClose={() => setRecordsOpen(false)}
            />
          ) : null}
        </>
      )}
    </WorkPage>
  );
}
