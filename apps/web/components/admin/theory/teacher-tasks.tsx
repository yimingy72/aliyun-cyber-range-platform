'use client';
import { createClientUuid } from '@/lib/client-uuid';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { AdminRouteLink, useAdminRouter } from '../shared/admin-route-link';
import { useAdminEntryQuery } from '../admin-page-cache';
import dynamic from 'next/dynamic';
import { useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { parseAdminReturnTo } from '@/lib/admin-modules';
import { Search } from 'lucide-react';
import { useAdminScreenCache } from '@/lib/admin-screen-cache';
import { teachingWorkbenchReturn as workbenchReturn } from '@/lib/platform-management-navigation';
import { papersPath } from '@/lib/teaching-content-paths';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { DateTimePicker, parseLocalDate } from '@/components/ui/date-time-picker';
import { AdminActionNotice } from '../shared/admin-action-notice';
import { AdminDataTableText, type AdminDataColumn } from '../shared/admin-data-table';
import { ConfirmActionDialog } from '../shared/confirm-action-dialog';
import { useAbortController } from '../shared/use-async-helpers';
import { TeachingConfigSheet } from '../teaching-config-sheet';
import { useAdminSession } from '../use-admin-session';
import { useUnsavedChanges } from '../use-unsaved-changes';
import { contentApi, type Paper } from './content-model';
import { environmentLimitLabel, stateName, taskKindLabel, type Participant, type Task, type TaskKind } from './assessment-model';
import { TaskStatus, TaskWindow } from './assessment-presentation';
import {
  Choice,
  dateLabel,
  ErrorMessage,
  Field,
  PageLink,
  Paging,
  RecordsTable,
  tasksPath,
  useTheoryDirectory,
  useTheoryMutation,
  useTheoryRead,
  useTheoryRequest,
  WorkPage,
  type PageData,
} from './workspace';
import type { SelectedTaskPaper } from './task-paper-picker';
import styles from './workspace.module.css';

const TaskPaperDialog = dynamic(() => import('./task-paper-dialog').then(module => module.TaskPaperDialog));
const TaskPaperPicker = dynamic(() => import('./task-paper-picker').then(module => module.TaskPaperPicker));
const TaskGradeDialog = dynamic(() => import('./task-grade-dialog').then(module => module.TaskGradeDialog));

const workbenchPath = '/admin/workbench';
const scheduleKeys = ['scheduleDate', 'scheduleDays', 'timeZone'] as const;
const taskNavigationKey = 'teaching:directory:task-navigation';
const rosterColumns = [
  { id: 'username', label: '学员', width: '32%', minWidth: '9rem', priority: 'primary' },
  { id: 'rounds', label: '已用次数', width: '16%', minWidth: '6rem', priority: 'secondary', align: 'left' },
  { id: 'endedAt', label: '最近一轮结束时间', width: '30%', minWidth: '11.5rem', priority: 'tertiary', align: 'left' },
  { id: 'state', label: '参加状态', width: '22%', minWidth: '8rem', priority: 'secondary' },
] satisfies AdminDataColumn[];
const gradedRosterColumns = [
  { id: 'username', label: '学员', width: '22%', minWidth: '9rem', priority: 'primary' },
  { id: 'rounds', label: '已用次数', width: '11%', minWidth: '6rem', priority: 'secondary', align: 'left' },
  { id: 'score', label: '成绩', width: '15%', minWidth: '7.5rem', priority: 'secondary', align: 'left' },
  { id: 'endedAt', label: '最近一轮结束时间', width: '22%', minWidth: '11rem', priority: 'tertiary', align: 'left' },
  { id: 'state', label: '参加状态', width: '14%', minWidth: '7.5rem', priority: 'secondary' },
  { id: 'actions', label: '操作', width: '16%', minWidth: '8.5rem', priority: 'primary' },
] satisfies AdminDataColumn[];

function useTaskNavigationHint() {
  const cache = useAdminScreenCache();
  const { token } = useAdminSession();
  const base = resolveAdminApiBaseUrl();

  return {
    remember(row: Task) {
      if (!cache || !token) return;
      void cache.load(base, token, taskNavigationKey, async () => ({ id: row.id, classId: row.classId, published: Boolean(row.publishedAt) }), { force: true });
    },
    classForPublishedTask(id: string) {
      const hint = cache?.read<{ id: string; classId: string; published: boolean }>(base, token, taskNavigationKey);
      return hint?.isFresh && hint.data.published && hint.data.id === id ? hint.data.classId : undefined;
    },
  };
}

function withQuery(path: string, query: URLSearchParams) {
  return query.size ? `${path}?${query}` : path;
}

function taskListParams(params: Pick<URLSearchParams, 'get'>) {
  const query = new URLSearchParams();
  for (const key of ['view', 'classId', 'kind', 'category', 'search', 'page', ...scheduleKeys]) {
    const value = params.get(key);
    if (value !== null) query.set(key, value);
  }
  const returnTo = workbenchReturn(params.get('returnTo'));
  if (returnTo) query.set('returnTo', returnTo);
  return query;
}

function taskDetailReturn(value: string | null, workbenchAllowed: boolean) {
  const workbench = workbenchAllowed ? workbenchReturn(value) : null;
  if (workbench) return workbench;
  const url = parseAdminReturnTo(value);
  return url?.pathname === tasksPath && !url.hash ? withQuery(tasksPath, taskListParams(url.searchParams)) : tasksPath;
}

export function TeacherTasks({ id }: { id?: string }) {
  const { source } = useTheoryRequest();
  if (!id || id === 'new') return <TaskList key={`${source}:${id ?? 'list'}`} initialCreate={id === 'new'} />;
  return <TaskDetail key={`${source}:${id}`} id={id} />;
}

function TaskList({ initialCreate }: { initialCreate: boolean }) {
  const api = useTheoryRequest();
  const taskNavigation = useTaskNavigationHint();
  const params = useAdminEntryQuery();
  const router = useAdminRouter();
  const listParams = taskListParams(params);
  const [creating, setCreating] = useState<TaskKind | null>(() => initialCreate ? params.get('kind') === 'practice' ? 'practice' : 'assessment' : null);
  const canCreate = api.canOpen(`${tasksPath}/new`);
  const listHref = withQuery(tasksPath, listParams);
  const closeCreate = () => {
    setCreating(null);
    if (initialCreate) {
      const target = parseAdminReturnTo(params.get('returnTo'));
      const home = api.canOpen(workbenchPath) ? workbenchReturn(params.get('returnTo')) : null;
      const paperList = target?.pathname === papersPath && !target.hash && api.canOpen(papersPath) ? `${papersPath}${target.search}` : null;
      router.replace(home ?? paperList ?? listHref, { scroll: false });
    }
  };
  const calendar = scheduleKeys.some(key => listParams.has(key));
  const grade =
    !calendar && api.allowed('teaching.grade.read') && (listParams.get('view') === 'grades' || !api.allowed('teaching.task.read'));
  const requestedPage = Number(params.get('page'));
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const query = new URLSearchParams({ page: String(page), pageSize: '20', search: params.get('search') ?? '' });
  for (const key of ['classId', 'kind', 'category', ...scheduleKeys]) {
    const value = listParams.get(key);
    if (value !== null) query.set(key, value);
  }
  const back = calendar && api.canOpen(workbenchPath) ? listParams.get('returnTo') : null;
  const defaultDirectory = !grade && !calendar && page === 1 && !listParams.get('classId')
    && !listParams.get('kind') && !listParams.get('category') && !query.get('search');
  const canRead = api.allowed(grade ? 'teaching.grade.read' : 'teaching.task.read');
  const list = useTheoryDirectory<PageData<Task>>(api.request, canRead ? `${contentApi}/${grade ? 'grades/tasks' : 'tasks'}?${query}` : null, defaultDirectory);
  function setQuery(values: Record<string, string>) {
    const next = new URLSearchParams(listParams);
    next.delete('page');
    for (const [key, value] of Object.entries(values)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    const href = withQuery(tasksPath, next);
    if (initialCreate) router.replace(href, { scroll: false });
    else window.history.replaceState(null, '', href);
  }
  return (
    <WorkPage
      paginated
      title="班级任务"
      filters={<>
        <form role="search" className={`admin-list-search ${styles.librarySearch}`}
          onSubmit={event => {
            event.preventDefault();
            const keyword = new FormData(event.currentTarget).get('keyword');
            setQuery({ search: typeof keyword === 'string' ? keyword.trim() : '' });
          }}
        >
          <Search aria-hidden="true" className="size-4" />
          <Input aria-label="搜索任务" type="search" name="keyword" enterKeyHint="search" maxLength={120}
            key={params.get('search') ?? ''} defaultValue={params.get('search') ?? ''} placeholder="任务、班级或试卷" />
        </form>
        <Choice label="任务类型" value={listParams.get('kind') ?? 'all'}
          values={[['all', '全部任务'], ['assessment', '考核'], ['practice', '练习']]}
          onChange={kind => setQuery({ kind: kind === 'all' ? '' : kind })} />
        <Choice label="题卷类型" value={listParams.get('category') ?? 'all'}
          values={[['all', '全部题卷'], ['theory', '理论'], ['practical', '实操'], ['mixed', '理论与实操']]}
          onChange={category => setQuery({ category: category === 'all' ? '' : category })} />
        {calendar && <span className={styles.calendarFilter}>{listParams.get('scheduleDate')}{listParams.get('scheduleDays') === '7' ? ' 起 7 天' : ''} · 已发布任务</span>}
      </>}
      actions={(back || canCreate) &&
        <>
          {back && <PageLink href={back}>返回工作台</PageLink>}
          {canCreate && <>
            <Button id="create-class-practice" variant="outline" size="sm" onClick={() => setCreating('practice')}>创建练习</Button>
            <Button id="create-class-assessment" size="sm" onClick={() => setCreating('assessment')}>创建考核</Button>
          </>}
        </>
      }
    >
      <RecordsTable
        label="班级任务列表"
        scrollKey={listHref}
        footer={canRead ? <Paging label="教学任务分页" page={page} total={list.data?.total} isPending={!list.data && !list.error}
          onPageSelect={value => setQuery({ page: String(value) })} /> : undefined}
        rows={list.data?.items}
        error={canRead ? list.error : '当前账号没有任务读取权限。'}
        retry={list.retry}
        id={(row) => row.id}
        empty={calendar || ['search', 'classId', 'kind', 'category'].some(key => listParams.has(key)) ? '没有符合条件的任务。' : grade ? '暂无可查看成绩的任务。' : '暂无班级任务。'}
        columns={[
          { id: 'title', label: '任务名称', priority: 'primary', width: '20%', minWidth: '9.5rem' },
          { id: 'class', label: '班级', priority: 'secondary', width: '17%', minWidth: '8.5rem' },
          { id: 'kind', label: '类型', priority: 'secondary', width: '6%', minWidth: '4.5rem' },
          { id: 'paper', label: '试卷', priority: 'tertiary', width: '19%', minWidth: '9.5rem' },
          { id: 'window', label: '开放时段', priority: 'secondary', width: '21%', minWidth: '11.5rem', align: 'left' },
          { id: 'count', label: '已开卷人数', priority: 'tertiary', width: '9%', minWidth: '6.5rem', align: 'left' },
          { id: 'phase', label: '状态', priority: 'primary', width: '8%', minWidth: '5.5rem' },
        ]}
        cell={(row, key) => {
          if (key === 'title') return <>
            <AdminRouteLink className={`${styles.rowTitle} ${styles.multilineTitle}`} title={row.title} onNavigate={() => taskNavigation.remember(row)}
              href={`${tasksPath}/${encodeURIComponent(row.id)}?${new URLSearchParams({ returnTo: listHref })}`}>
              {row.title}
            </AdminRouteLink>
            <span className={styles.compactMeta}>{taskKindLabel(row.kind)} · {row.className}</span>
            <span className={styles.mediumMeta} title={row.paperTitle}>试卷 · {row.paperTitle}</span>
            <span className={styles.compactMeta}><TaskWindow opensAt={row.opensAt} closesAt={row.closesAt} compact /></span>
          </>;
          if (key === 'class') return <AdminDataTableText>{row.className}</AdminDataTableText>;
          if (key === 'kind') return taskKindLabel(row.kind);
          if (key === 'paper') return <AdminDataTableText className={styles.multilineTitle} tooltipContent={row.paperTitle}>{row.paperTitle}</AdminDataTableText>;
          if (key === 'phase') return <>
            <TaskStatus state={row.phase} />
            {row.publishedAt && <span className={styles.mediumMeta}>已开卷 {row.startedParticipantCount ?? '—'}</span>}
          </>;
          if (key === 'count') return row.publishedAt ? <span className={styles.number}
            title={row.startedParticipantCount === undefined ? undefined : '开始过本任务的学员，多轮只计一次'}>{row.startedParticipantCount ?? '—'}</span> : '待发布';
          return <TaskWindow opensAt={row.opensAt} closesAt={row.closesAt} compact />;
        }}
      />
      {creating && canCreate && <TaskForm initialKind={creating} onClose={closeCreate} onSaved={saved => {
        setCreating(null);
        router.replace(`${tasksPath}/${encodeURIComponent(saved.id)}?${new URLSearchParams({ returnTo: listHref })}`);
      }} />}
    </WorkPage>
  );
}

function localInput(iso?: string) {
  if (!iso) return '';
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

export type InitialTaskPaper = {
  id: string;
  versionId: string;
  title: string;
  hasEnvironmentQuestions?: boolean;
};

export function TaskForm({ draft, initialKind = 'assessment', initialPaper, returnFocusId, onClose, onSaved }: {
  draft?: Task; initialKind?: TaskKind; initialPaper?: InitialTaskPaper;
  returnFocusId?: string; onClose: () => void; onSaved: (saved: Task) => void;
}) {
  const api = useTheoryRequest();
  const published = Boolean(draft?.publishedAt);
  const params = useSearchParams();
  const pinnedId = draft || initialPaper ? null : params.get('paperId');
  const pinnedVersion = draft || initialPaper ? null : params.get('paperVersionId');
  const isPinnedPaper = Boolean(initialPaper || pinnedVersion);
  const pinned = useTheoryRead<Paper>(
    api.request,
    pinnedId && pinnedVersion
      ? `${contentApi}/papers/${encodeURIComponent(pinnedId)}?versionId=${encodeURIComponent(pinnedVersion)}`
      : null,
  );
  const classes = useTheoryRead<{ items: { id: string; name: string; code: string }[] }>(
    api.request,
    draft ? null : `${contentApi}/classes`,
  );
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerTrigger = useRef<HTMLButtonElement>(null);
  const [selected, setSelected] = useState<SelectedTaskPaper | null>(
    draft ? { id: draft.paperVersionId, title: draft.paperTitle, hasEnvironmentQuestions: draft.hasEnvironmentQuestions } : null,
  );
  function closePicker() {
    setPickerOpen(false);
    requestAnimationFrame(() => pickerTrigger.current?.focus());
  }
  const paper = initialPaper
    ? { id: initialPaper.versionId, title: initialPaper.title, hasEnvironmentQuestions: initialPaper.hasEnvironmentQuestions }
    : pinned.data
      ? { id: pinned.data.versionId, title: pinned.data.title, hasEnvironmentQuestions: pinned.data.hasEnvironmentQuestions }
      : selected;
  const hasEnvironment = paper?.hasEnvironmentQuestions === true;
  const [form, setForm] = useState({
    kind: draft?.kind ?? initialKind,
    practiceFeedbackTiming: draft?.practiceFeedbackTiming ?? 'after_close',
    showPracticeExplanations: draft?.showPracticeExplanations ?? false,
    classId: draft?.classId ?? params.get('classId') ?? '',
    title: draft?.title ?? '',
    description: draft?.description ?? '',
    opensAt: localInput(draft?.opensAt),
    closesAt: localInput(draft?.closesAt),
    duration: String(draft?.durationMinutes ?? ''),
    attempts: String(draft?.maxAttempts ?? 1),
    environmentLimit: String(draft?.environmentLimit ?? 3),
    aggregation: draft?.aggregation ?? ('highest' as string),
  });
  const dirty = useRef(false);
  const requestId = useRef<{ body: string; id: string } | null>(null);
  const mutation = useTheoryMutation();
  const saveAbort = useAbortController();
  const [error, setError] = useState('');
  const leave = useUnsavedChanges({
    when: () => dirty.current,
    onClose,
    pending: mutation.busy,
  });
  function update(values: Partial<typeof form>) {
    dirty.current = true;
    setForm((current) => ({ ...current, ...values }));
  }
  function save() {
    const opens = draft && form.opensAt === localInput(draft.opensAt) ? new Date(draft.opensAt) : parseLocalDate(form.opensAt);
    const closes = draft && form.closesAt === localInput(draft.closesAt) ? new Date(draft.closesAt) : parseLocalDate(form.closesAt);
    if (!paper || !form.classId || !opens || !closes || closes <= opens) {
      setError('请选择试卷和班级，并填写有效的开始与截止时间。');
      return;
    }
    if (hasEnvironment && (!Number.isSafeInteger(Number(form.environmentLimit)) || Number(form.environmentLimit) < 1 || Number(form.environmentLimit) > 500)) {
      setError('同时开启题目数须为 1 到 500 的整数。');
      return;
    }
    const body = {
      ...(hasEnvironment && { environmentLimit: Number(form.environmentLimit) }),
      classId: form.classId,
      kind: form.kind,
      title: form.title,
      description: form.description,
      paperVersionId: paper.id,
      opensAt: opens.toISOString(),
      closesAt: closes.toISOString(),
      ...(form.kind === 'assessment' ? { durationMinutes: form.duration ? Number(form.duration) : null, maxAttempts: Number(form.attempts) } : {}),
      ...(form.kind === 'practice' && { practiceFeedbackTiming: form.practiceFeedbackTiming, showPracticeExplanations: form.showPracticeExplanations }),
      aggregation: form.aggregation,
    };
    const { classId, ...draftChanges } = body;
    const serialized = JSON.stringify(body);
    if (requestId.current?.body !== serialized) requestId.current = { body: serialized, id: createClientUuid() };
    const operationId = requestId.current.id;
    setError('');
    const controller = saveAbort.nextSignal();
    void mutation.run(
      () => (
        draft
          ? api.request<Task>(`${contentApi}/tasks/${encodeURIComponent(draft.id)}`, 'PATCH', {
              ...draftChanges, expectedRevision: draft.revision,
            }, controller.signal)
          : api.request<Task>(`${contentApi}/tasks`, 'POST', { classId, ...draftChanges, operationId }, controller.signal)
      ).finally(() => saveAbort.clear(controller)),
      (saved) => {
        dirty.current = false;
        onSaved(saved);
      },
    );
  }
  return (
    <><TeachingConfigSheet
      title={published ? '编辑任务安排' : draft ? `编辑${taskKindLabel(form.kind)}草稿` : `创建${taskKindLabel(form.kind)}`}
      className={styles.taskDialog}
      returnFocusId={returnFocusId ?? (draft ? 'edit-class-task' : `create-class-${initialKind}`)}
      onClose={leave.close} pending={mutation.busy}
      footer={<>
        <Button variant="outline" disabled={mutation.busy} onClick={leave.close}>取消</Button>
        <Button form="task-draft" type="submit" disabled={mutation.busy}>
          {mutation.busy ? '正在保存…' : published ? '保存更新' : '保存草稿'}
        </Button>
      </>}
    >
      <form id="task-draft" onSubmit={(event) => { event.preventDefault(); save(); }}>
        <fieldset className={`${styles.form} ${styles.taskDraftForm}`} disabled={mutation.busy}>
          <div className={styles.taskIdentity} data-with-kind={!published || undefined}>
            {!published && <Field label="任务类型">
              <Choice label="任务类型" value={form.kind} values={[['assessment', '考核'], ['practice', '练习']]}
                onChange={kind => update({ kind: kind as TaskKind })} />
            </Field>}
            <Field label="任务名称">
              <Input required value={form.title} maxLength={120} onChange={(event) => update({ title: event.target.value })} />
            </Field>
            <Field label="班级">
              {draft ? <span className={styles.formValue}>{draft.className}</span> : (
                <Choice label="目标班级" value={form.classId}
                  values={(classes.data?.items ?? []).map((row) => [row.id, `${row.name}（${row.code}）`])}
                  onChange={(classId) => update({ classId })} />
              )}
            </Field>
          </div>
          <div className={styles.field}>
            <span>试卷</span>
            {published || isPinnedPaper ? <p className={styles.formValue}>{paper?.title ?? <ContentActivity label="正在读取选定版本" />}</p> : <div className={styles.bar}>
              {paper && <span className={styles.paperFormTitle}>{paper.title}</span>}
              <Button ref={pickerTrigger} type="button" size="sm" variant="outline" aria-haspopup="dialog"
                onClick={() => setPickerOpen(true)}>{paper ? '更换试卷' : '选择试卷'}</Button>
            </div>}
          </div>
          <section className={styles.taskFormSection} aria-label="开放时间">
            <div className={styles.taskFormHeading}><h3>开放时间</h3>
              {published && <p>缩短截止时间会影响正在进行的作答。</p>}
            </div>
            <div className={styles.fields}>
              <Field label="开始时间">
                <DateTimePicker aria-label="开始时间" value={form.opensAt} onValueChange={(opensAt) => update({ opensAt })} />
              </Field>
              <Field label="截止时间">
                <DateTimePicker aria-label="截止时间" value={form.closesAt} onValueChange={(closesAt) => update({ closesAt })} />
              </Field>
            </div>
          </section>
          <section className={styles.taskFormSection} aria-label="作答与成绩规则">
            <div className={styles.taskFormHeading}><h3>作答与成绩规则</h3>
              {form.kind === 'practice' && <span>开放时段内不限次数</span>}
            </div>
            <div className={styles.taskRules}>
              {form.kind !== 'practice' && <>
                <Field label="个人时长（分钟）">
                  <Input
                    placeholder="以任务截止为限"
                    type="number"
                    min="1"
                    max="10080"
                    value={form.duration}
                    onChange={(event) => update({ duration: event.target.value })}
                  />
                </Field>
                <Field label="最多作答次数">
                  <Input
                    required
                    type="number"
                    min="1"
                    max="50"
                    value={form.attempts}
                    onChange={(event) => update({ attempts: event.target.value })}
                  />
                </Field>
              </>}
              <Field label="成绩规则">
                <Choice
                  label="成绩规则"
                  value={form.aggregation}
                  values={[
                    ['highest', '最高一次'],
                    ['latest', '最后一次'],
                  ]}
                  onChange={(aggregation) => update({ aggregation })}
                />
              </Field>
              {form.kind === 'practice' && <>
                <Field label="整轮成绩可见时间"><Choice label="整轮成绩可见时间" value={form.practiceFeedbackTiming}
                  values={[[ 'after_close', '练习结束后' ], [ 'after_submit', '每轮交卷并判分后' ]]}
                  onChange={value => update({ practiceFeedbackTiming: value === 'after_submit' ? 'after_submit' : 'after_close' })} /></Field>
                <Field label="练习解析"><Choice label="练习解析" value={form.showPracticeExplanations ? 'show' : 'hide'}
                  values={[[ 'hide', '不展示' ], [ 'show', '随整轮成绩展示' ]]}
                  onChange={value => update({ showPracticeExplanations: value === 'show' })} /></Field>
              </>}
              {hasEnvironment && <Field label={environmentLimitLabel}>
                <Input type="number" required min={1} max={500} step={1} value={form.environmentLimit}
                  onChange={event => update({ environmentLimit: event.target.value })} />
              </Field>}
            </div>
          </section>
          <Field label="任务说明">
            <Textarea rows={2} placeholder="填写需要学员提前了解的事项" value={form.description} onChange={(event) => update({ description: event.target.value })} />
          </Field>
        </fieldset>
      </form>
      <ErrorMessage message={classes.error} retry={classes.retry} />
      <ErrorMessage message={pinned.error} retry={pinned.retry} />
      {pickerOpen && <TaskPaperPicker current={selected} onClose={closePicker} onSelect={paper => {
        if (selected?.id !== paper.id) { dirty.current = true; setSelected(paper); }
        closePicker();
      }} />}
      <ErrorMessage message={error || mutation.error} />
    </TeachingConfigSheet>{leave.confirmation}</>
  );
}

function roundLimit(row: Task) {
  if (row.kind === 'practice') return '不限次数';
  const windowLength = Date.parse(row.closesAt) - Date.parse(row.opensAt);
  return row.durationMinutes && row.durationMinutes * 60_000 < windowLength
    ? `每轮最多 ${row.durationMinutes} 分钟`
    : '以考核截止为限';
}

function TaskInstanceLinks({ row, request, returnTo }: {
  row: Task; request: ReturnType<typeof useTheoryRequest>['request']; returnTo: string;
}) {
  const summary = useTheoryRead<Record<'single' | 'range', { current: number; history: number }>>(request,
    `/admin/teaching/instances/task/${encodeURIComponent(row.id)}/summary?${new URLSearchParams({ classId: row.classId })}`);
  if (summary.error) return <ErrorMessage message="任务实例查询失败。" retry={summary.retry} />;
  if (!summary.data) return null;
  return (['single', 'range'] as const).map(mode => {
    const counts = summary.data![mode];
    const view = counts.current ? 'current' : counts.history ? 'history' : null;
    if (!view) return null;
    const query = new URLSearchParams({ taskId: row.id, classId: row.classId, view, returnTo });
    return <PageLink key={mode} href={`/admin/teaching/${mode === 'single' ? 'instances' : 'ranges'}?${query}`}>
      {mode === 'single' ? '单机实例' : '编排实例'}</PageLink>;
  });
}

function participantScore({ grade, status }: Participant) {
  if (grade?.score != null) return `${grade.score} / ${grade.totalPoints}`;
  if (grade && grade.status !== 'in_progress') return stateName(grade.status);
  return !grade && status === 'needs_review' ? stateName(status) : '—';
}

function TaskDetail({ id }: { id: string }) {
  const api = useTheoryRequest();
  const taskNavigation = useTaskNavigationHint();
  const params = useSearchParams();
  const back = taskDetailReturn(params.get('returnTo'), api.canOpen(workbenchPath));
  const address = `${contentApi}/tasks/${encodeURIComponent(id)}`;
  const task = useTheoryRead<Task>(api.request, address, true);
  const [page, setPage] = useState(1);
  const row = task.data;
  const [editingTask, setEditingTask] = useState<Task | null>(null);
  const [showPaper, setShowPaper] = useState(false);
  const [gradeDetail, setGradeDetail] = useState<{ participant: Participant; attemptId: string } | null>(null);
  const canReadTaskPaper = !!row?.publishedAt && api.allowed('teaching.task.read', row.classId);
  const canEdit = api.writableWorkspace && !!row && row.phase !== 'ended' && api.allowed('teaching.task.manage', row.classId);
  const showInstances = row?.publishedAt && !task.error && ((row.practicalQuestionCount ?? 0) > 0 || row.hasRelatedEnvironments)
    && api.allowed('teaching.instance.read', row.classId);
  const taskHref = `${tasksPath}/${encodeURIComponent(id)}?${new URLSearchParams({ returnTo: back })}`;
  const rosterClass = row?.publishedAt ? row.classId : !row && !task.error ? taskNavigation.classForPublishedTask(id) : undefined;
  const grades = !!rosterClass && api.allowed('teaching.grade.read', rosterClass);
  const roster = !!rosterClass && (api.allowed('teaching.task.read', rosterClass) || api.allowed('teaching.task.manage', rosterClass));
  const rosterPath = grades ? 'graded-roster' : roster ? 'participants' : null;
  const showDirectory = !!row?.publishedAt && !!rosterPath;
  const participants = useTheoryRead<PageData<Participant>>(
    api.request, rosterPath ? `${address}/${rosterPath}?page=${page}&pageSize=20` : null, true,
  );
  const mutation = useTheoryMutation();
  const [confirm, setConfirm] = useState(false);
  const [message, setMessage] = useState('');
  const { retry: refreshTask } = task;
  const { retry: refreshList } = participants;
  const processing = participants.data?.items.some(item => item.status === 'grading' || item.status === 'in_progress'
    || item.grade?.status === 'not_graded' || item.grade?.status === 'in_progress');
  useEffect(() => {
    if (!row?.publishedAt || task.error || row.phase === 'ended' && !processing) return;
    let requested = false;
    const refresh = () => {
      if (requested || document.visibilityState === 'hidden') return;
      requested = true;
      refreshTask();
      refreshList();
    };
    const nextChange = Date.parse(row.phase === 'scheduled' ? row.opensAt : row.closesAt) - Date.parse(row.serverNow);
    const timer = window.setTimeout(refresh, nextChange > 0 ? Math.min(30_000, nextChange + 100) : 30_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [row, task.error, processing, refreshTask, refreshList]);
  return (
    <WorkPage
      paginated={showDirectory}
      title={row?.title ?? '任务详情'}
      actions={
        <>
          <PageLink href={back}>{back.startsWith(workbenchPath) ? '返回工作台' : '返回任务'}</PageLink>
          {showInstances && <TaskInstanceLinks row={row} request={api.request} returnTo={taskHref} />}
          {canEdit && row && (
            <>
              <Button id="edit-class-task" variant={row.publishedAt ? 'default' : 'outline'} onClick={() => setEditingTask(row)}>
                {row.publishedAt ? '编辑安排' : '编辑草稿'}
              </Button>
              {!row.publishedAt && <Button onClick={() => setConfirm(true)}>发布{taskKindLabel(row.kind)}</Button>}
            </>
          )}
        </>
      }
    >
      {editingTask && canEdit &&
        <TaskForm draft={editingTask} onClose={() => setEditingTask(null)} onSaved={() => {
          setEditingTask(null);
          setMessage(editingTask.publishedAt ? '任务安排已更新。' : '草稿已保存。');
          task.retry();
        }} />}
      {row && (
        <section className={styles.taskSummary} aria-label="任务安排">
          <div className={styles.taskWindow}>
            <div><h2>开放时间</h2><TaskWindow opensAt={row.opensAt} closesAt={row.closesAt} /></div>
            <div className={styles.windowStatus}><span>{taskKindLabel(row.kind)}</span><TaskStatus state={row.phase} /></div>
          </div>
          <dl className={`${styles.taskFacts} ${styles.teacherTaskFacts}`}>
            <div><dt>班级</dt><dd>{row.className}</dd></div>
            <div><dt>试卷</dt><dd>{canReadTaskPaper
              ? <button id="task-paper-title" type="button" className={styles.paperLink} title={row.paperTitle}
                aria-haspopup="dialog" onClick={() => setShowPaper(true)}>{row.paperTitle}</button>
              : row.paperTitle}</dd>
            </div>
            <div><dt>作答规则</dt><dd className={styles.teacherTaskRules}>
              <span>{roundLimit(row)}</span>
              {row.kind !== 'practice' && row.maxAttempts != null && <span>最多 {row.maxAttempts} 次</span>}
              <span>{row.aggregation === 'latest' ? '取最后一次成绩' : '取最高成绩'}</span>
              {row.hasEnvironmentQuestions && <span className={styles.taskEnvironmentLimit}>每人可同时开启 {row.environmentLimit ?? 3} 道实操题</span>}
            </dd>
            </div>
          </dl>
        </section>
      )}
      <ErrorMessage message={task.error} retry={task.retry} />
      {showPaper && canReadTaskPaper && row && <TaskPaperDialog taskId={id} title={row.paperTitle} onClose={() => setShowPaper(false)} />}
      <ErrorMessage message={mutation.error} />
      <AdminActionNotice message={message || null} onDismiss={() => setMessage('')} />
      {row && showDirectory && (
        <>
          <h2 className={styles.taskRosterHeading}>参加名单</h2>
          <RecordsTable
            label="参加名单"
            footer={<Paging label="参加名单分页" page={page} total={participants.data?.total} isPending={!participants.data && !participants.error} onPageSelect={setPage} />}
            rows={participants.data?.items}
            error={participants.error}
            retry={participants.retry}
            empty={!roster ? '暂无作答记录。' : row.kind === 'practice' ? '暂无学员开始练习。' : '暂无参加名单。'}
            id={(entry) => entry.userId}
            columns={grades ? gradedRosterColumns : rosterColumns}
            cell={(entry, key) => {
              const status = row.phase === 'ended' && entry.status === 'not_started' ? '未参加' : stateName(entry.status);
              switch (key) {
                case 'username': return <>
                  <span className={styles.participantName} id={`task-learner-${entry.userId}`}>{entry.username}</span>
                  <span className={styles.compactMeta}>{status} · 已用 {entry.usedAttempts} 次</span>
                  {grades && <span className={styles.compactMeta}>成绩 {participantScore(entry)}</span>}
                  {entry.latestEndedAt && <span className={styles.mediumMeta}>最近结束 {dateLabel(entry.latestEndedAt)}</span>}
                </>;
                case 'state': return <TaskStatus state={entry.status} label={status} />;
                case 'rounds': return <span className={styles.number}>{entry.usedAttempts}</span>;
                case 'endedAt': return <span className={styles.number}>{dateLabel(entry.latestEndedAt)}</span>;
                case 'score': return <span className={`${styles.number} ${styles.score}`}>{participantScore(entry)}</span>;
                case 'actions': {
                  const attemptId = entry.grade?.attemptId ?? entry.latestAttemptId;
                  return attemptId ? <Button id={`task-grade-${entry.userId}`} type="button" variant="outline" size="xs" className={styles.gradeButton}
                    aria-haspopup="dialog" aria-describedby={`task-learner-${entry.userId}`} onClick={() => setGradeDetail({ participant: entry, attemptId })}>
                    查看成绩详情
                  </Button> : null;
                }
                default: return null;
              }
            }}
          />
        </>
      )}
      {grades && gradeDetail && <TaskGradeDialog address={address} {...gradeDetail} onClose={() => setGradeDetail(null)} />}
      <ConfirmActionDialog
        open={confirm && canEdit}
        pending={mutation.busy}
        title={`发布${taskKindLabel(row?.kind)}`}
        description={row?.kind === 'practice' ? `“${row.className}”的有效成员可在开放时段内参加练习。`
          : `发布后，参加资格按“${row?.className ?? ''}”当前的有效名单固定。`}
        confirmLabel="确认发布"
        onOpenChange={(open) => {
          if (!open) setConfirm(false);
        }}
        onConfirm={() => {
          if (row && confirm && row.phase === 'draft' && canEdit)
            void mutation.run(
              () => api.request<Task>(`${address}/publish`, 'POST', { expectedRevision: row.revision }),
              () => {
                setMessage(`${taskKindLabel(row.kind)}已发布。`);
                setConfirm(false);
                task.retry();
              },
            );
        }}
      />
    </WorkPage>
  );
}
