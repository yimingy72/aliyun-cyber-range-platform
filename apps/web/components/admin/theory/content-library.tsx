'use client';

import dynamic from 'next/dynamic';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, useTransition } from 'react';
import { createPortal } from 'react-dom';
import { MoreHorizontal, Plus, Search, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { overlayContainer } from '@/lib/overlay-container';
import {
  AdminPaginationControls, getPagination, useAdminPageSize, type AdminPageSize,
} from '../admin-pagination';
import { AdminActionNotice } from '../shared/admin-action-notice';
import { AdminDataTableText, type AdminDataColumn } from '../shared/admin-data-table';
import { AdminNotice } from '../shared/admin-notice';
import { AdminPageHeader } from '../shared/admin-page-header';
import { AdminPaginatedList } from '../shared/admin-paginated-list';
import { AdminRouteLink } from '../shared/admin-route-link';
import { ConfirmActionDialog } from '../shared/confirm-action-dialog';
import { useAbortController } from '../shared/use-async-helpers';
import { QuestionCategories } from './content-library-categories';
import {
  contentApi, kindName, questionCategory, questionDisplayText, visibilityChoices,
  type Paper, type PaperRow, type QuestionCategory, type QuestionRow,
} from './content-model';
import { PaperDeleteDialog } from './paper-delete-dialog';
import { PaperNameDialog } from './paper-name-dialog';
import type { InitialTaskPaper } from './teacher-tasks';
import {
  dateLabel, ErrorMessage, papersPath, questionsPath, RecordsTable, tasksPath,
  useTheoryDirectory, useTheoryMutation, useTheoryRequest, type PageData,
} from './workspace';
import layout from './content-catalog.module.css';
import styles from './workspace.module.css';

const PaperEditor = dynamic(() => import('./paper-editor').then(module => module.PaperEditor));
const QuestionEditor = dynamic(() => import('./question-editor').then(module => module.QuestionEditor));
const QuestionForm = dynamic(() => import('./question-editor').then(module => module.QuestionForm));
const TaskForm = dynamic(() => import('./teacher-tasks').then(module => module.TaskForm));

type Resource = 'papers' | 'questions';
type Scope = 'platform' | 'mine';
type Row = PaperRow | QuestionRow;
type History = { source: string; active?: Scope; platform?: string; mine?: string };
type PaperModalState = { id: string; versionId?: string | null; initialTitle?: string; returnFocusId?: string };
type QuestionModalState = { id: string; category?: QuestionCategory; returnFocusId?: string };
type TaskModalState = InitialTaskPaper & { returnFocusId: string };
type CreatedTaskNoticeState = { id: string; title?: string };

const ONE_SHOT_KEYS = ['openId', 'versionId', 'create', 'title'] as const;

function readHistory(key: string, source: string): History {
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(key) ?? 'null');
    if (saved?.source === source && (saved.active === 'platform' || saved.active === 'mine')) return saved;
  } catch { /* A storage restriction does not prevent using the list. */ }
  return { source };
}

function listColumns(resource: Resource, mine: boolean, practical: boolean): AdminDataColumn[] {
  const col = (
    id: string,
    label: string,
    width: string,
    priority: AdminDataColumn['priority'],
    minWidth?: string,
    align: AdminDataColumn['align'] = 'left',
  ): AdminDataColumn => ({ id, label, width, minWidth, align, priority });
  if (resource === 'questions') return [
    { id: 'title', label: practical ? '题目名称' : '题干', priority: 'primary', width: '31%', minWidth: '11rem' },
    col('tags', '标签', '16%', 'secondary', '8rem'),
    col('type', '题型', '9%', 'secondary', '5rem'),
    col('points', '分值', '8%', 'secondary', '4.5rem'),
    col('status', '状态', '8%', 'secondary', '5rem'),
    col('createdAt', '创建时间', '14%', 'tertiary', '9.5rem'),
    col('actions', '操作', '14%', 'primary', '9.5rem'),
  ];
  return [
    { id: 'title', label: '试卷名称', priority: 'primary', width: mine ? '28%' : '24%', minWidth: '10rem' },
    col('theory', '理论题', mine ? '11%' : '10%', 'tertiary', '6.5rem'),
    col('practical', '实操题', mine ? '11%' : '10%', 'tertiary', '6.5rem'),
    col('points', '总分', mine ? '9%' : '8%', 'secondary', '5rem'),
    ...(mine ? [] : [col('owner', '创建人', '11%', 'detail', '6.5rem')]),
    col('status', '状态', mine ? '9%' : '8%', 'secondary', '5rem'),
    col('createdAt', '创建时间', mine ? '16%' : '14%', 'tertiary', '9.5rem'),
    col('actions', '操作', mine ? '16%' : '15%', 'primary', '11rem'),
  ];
}

function TaskCreatedNotice({ task, taskHref, onDismiss }: {
  task: CreatedTaskNoticeState | null;
  taskHref?: string;
  onDismiss: () => void;
}) {
  const dismissRef = useRef(onDismiss);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [container, setContainer] = useState<Element | null>(null);
  dismissRef.current = onDismiss;

  useEffect(() => {
    if (!task) return;
    const sync = () => setContainer(overlayContainer() ?? document.getElementById('admin-notice-stack') ?? document.body);
    sync();
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, [task]);

  useEffect(() => {
    if (!task) {
      setHovered(false);
      setFocused(false);
      return;
    }
    if (hovered || focused) return;
    const timer = window.setTimeout(() => dismissRef.current(), 6000);
    return () => window.clearTimeout(timer);
  }, [focused, hovered, task]);

  if (!task || !container) return null;

  return createPortal(
    <AdminNotice
      className="admin-action-notice"
      tone="success"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
      actions={
        <Button type="button" variant="ghost" size="icon-sm" aria-label="关闭操作提示" onClick={onDismiss}>
          <X aria-hidden="true" />
        </Button>
      }
    >
      <span>{task.title ? `已创建任务草稿“${task.title}”。` : '已创建任务草稿。'}</span>
      {taskHref && <AdminRouteLink className={styles.noticeLink} href={taskHref}>查看任务</AdminRouteLink>}
    </AdminNotice>,
    container,
  );
}

export function RoutedContentLibrary({ resource }: { resource: Resource }) {
  return <ContentLibrary resource={resource} />;
}

export function ContentLibrary({ resource }: { resource: Resource }) {
  const api = useTheoryRequest();
  return <Library key={`${api.source}:${resource}`} api={api} resource={resource} />;
}

function Library({ resource, api }: { resource: Resource; api: ReturnType<typeof useTheoryRequest> }) {
  const locationQuery = useSearchParams();
  const listOnlyParams = new URLSearchParams(locationQuery);
  for (const key of ONE_SHOT_KEYS) listOnlyParams.delete(key);
  const papers = resource === 'papers';
  const path = papers ? papersPath : questionsPath;
  const title = papers ? '试卷管理' : '题库管理';
  const noun = papers ? '试卷' : '题目';
  const canRead = api.allowed(papers ? 'teaching.paper.read' : 'teaching.question.read');
  const canManagePapers = papers && canRead && api.writableWorkspace && api.allowed('teaching.paper.manage');
  const storageKey = `teaching-catalog-views:${resource}`;
  const [history, setHistory] = useState(() => readHistory(storageKey, api.source));
  const { pageSize: preferredSize, setPageSize } = useAdminPageSize();
  const requestedView = listOnlyParams.get('view');
  const mineRequested = requestedView === 'mine' || requestedView === `mine-${resource}`;
  const scope: Scope = listOnlyParams.size === 0 ? history.active ?? 'platform' : mineRequested ? 'mine' : 'platform';
  const mine = scope === 'mine';
  const params = listOnlyParams.size ? listOnlyParams : new URLSearchParams(history[scope]);
  const category: QuestionCategory = params.get('category') === 'practical' ? 'practical' : 'theory';
  const keyword = params.get('search') ?? '';
  const requestedPage = Number(params.get('page'));
  const page = Number.isInteger(requestedPage) && requestedPage > 0 && requestedPage <= 10_000 ? requestedPage : 1;
  const urlSize = Number(params.get('pageSize'));
  const size: AdminPageSize = urlSize === 20 || urlSize === 50 || urlSize === 100 ? urlSize : preferredSize;
  const filters = new URLSearchParams();
  for (const key of [mine ? 'visibility' : 'authorId', ...(papers ? [] : ['type', 'knowledgeType', 'tag'])]) {
    const value = params.get(key);
    if (value) filters.set(key, value);
  }
  const viewParams = new URLSearchParams({ view: `${scope}-${resource}` });
  if (!papers && category === 'practical') viewParams.set('category', category);
  filters.forEach((value, key) => viewParams.set(key, value));
  if (keyword) viewParams.set('search', keyword);
  if (page > 1) viewParams.set('page', String(page));
  if (size !== 20 || params.has('pageSize')) viewParams.set('pageSize', String(size));
  const committed = viewParams.toString();
  const href = `${path}?${committed}`;

  const urlOpenId = locationQuery.get('openId')?.trim() ?? '';
  const urlVersionId = locationQuery.get('versionId')?.trim() || null;
  const urlCreate = locationQuery.get('create') === '1';
  const urlTitle = locationQuery.get('title')?.trim() ?? '';
  const oneShotKey = urlOpenId
    ? `open:${urlOpenId}:${urlVersionId ?? ''}`
    : urlCreate
      ? `create:${urlTitle}`
      : '';

  const restoredHref = useRef('');
  useEffect(() => {
    if (oneShotKey) return;
    if (listOnlyParams.size) {
      restoredHref.current = '';
    } else if (
      canRead && restoredHref.current !== href
      && (mine || keyword || page > 1 || filters.size || category === 'practical')
    ) {
      restoredHref.current = href;
      window.history.replaceState(null, '', href);
    }
  }, [oneShotKey, canRead, listOnlyParams.size, mine, keyword, page, filters.size, category, href]);

  useEffect(() => {
    if (!canRead || (history.active === scope && history[scope] === committed)) return;
    const next = { ...history, active: scope, [scope]: committed };
    setHistory(next);
    try { window.sessionStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* Keep in-memory tab history. */ }
  }, [canRead, history, scope, committed, storageKey]);

  const query = new URLSearchParams({ view: scope, page: String(page), pageSize: String(size) });
  if (!papers) query.set('category', category);
  filters.forEach((value, key) => query.set(key, value));
  if (keyword) {
    query.set(filters.size ? 'search' : 'q', keyword);
    if (!filters.size) query.set('timeZone', Intl.DateTimeFormat().resolvedOptions().timeZone);
  }
  const list = useTheoryDirectory<PageData<Row>>(
    api.request,
    canRead ? `${contentApi}/${resource}?${query}` : null,
    page === 1 && !keyword && !filters.size,
    'teaching',
    false,
  );
  const mutation = useTheoryMutation();
  const mutationAbort = useAbortController();
  const [notice, setNotice] = useState<string | null>(null);
  const [createdTask, setCreatedTask] = useState<CreatedTaskNoticeState | null>(null);
  const [remove, setRemove] = useState<Row | null>(null);
  const [naming, setNaming] = useState(false);
  const [creatingQuestion, setCreatingQuestion] = useState(false);
  const [paperModal, setPaperModal] = useState<PaperModalState | null>(null);
  const [questionModal, setQuestionModal] = useState<QuestionModalState | null>(null);
  const [taskPaper, setTaskPaper] = useState<TaskModalState | null>(null);

  const canCreate = canRead && api.canOpen(`${path}/new`);
  const canCreateTask = papers && api.canOpen(`${tasksPath}/new`);
  const matchedRemove = remove && !list.error
    ? list.data?.items.find(row =>
      row.id === remove.id && row.version === remove.version && row.versionId === remove.versionId
      && row.allowedActions.edit === remove.allowedActions.edit
      && row.allowedActions.delete === remove.allowedActions.delete)
    : undefined;
  const paperToRemove = papers && canManagePapers ? matchedRemove : undefined;
  const questionToRemove = !papers && canCreate && matchedRemove?.allowedActions.edit && matchedRemove.allowedActions.delete
    ? matchedRemove : undefined;
  useEffect(() => {
    if (remove && !(papers ? paperToRemove : questionToRemove)) setRemove(null);
  }, [papers, remove, paperToRemove, questionToRemove]);

  const consumedOneShot = useRef('');
  useEffect(() => {
    if (!oneShotKey) {
      consumedOneShot.current = '';
      return;
    }
    if (consumedOneShot.current === oneShotKey) return;
    if (urlOpenId && !canRead) return;
    if (urlCreate && !canCreate) return;
    consumedOneShot.current = oneShotKey;
    if (urlOpenId) {
      if (papers) setPaperModal({ id: urlOpenId, versionId: urlVersionId });
      else setQuestionModal({ id: urlOpenId, category });
    } else if (urlCreate) {
      if (papers) {
        if (urlTitle && urlTitle.length <= 160) {
          setPaperModal({ id: 'new', initialTitle: urlTitle, returnFocusId: 'teaching-library-create-paper' });
        } else {
          setNaming(true);
        }
      } else {
        setCreatingQuestion(true);
      }
    }
    window.history.replaceState(null, '', href);
  }, [oneShotKey, urlOpenId, urlVersionId, urlCreate, urlTitle, canRead, canCreate, papers, category, href]);

  const createButton = useRef<HTMLButtonElement>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const [changingView, startNavigation] = useTransition();
  const navigate = useCallback((next: URLSearchParams) => {
    startNavigation(() => window.history.replaceState(null, '', `${path}?${next}`));
  }, [path]);
  const pagination = getPagination(list.data?.total ?? 0, page, size);
  useEffect(() => {
    if (!list.data || list.data.page !== page || pagination.page === page) return;
    const next = new URLSearchParams(committed);
    next.set('page', String(pagination.page));
    navigate(next);
  }, [list.data, page, pagination.page, committed, navigate]);

  const initialSearch = [
    keyword,
    filters.has('type') ? kindName(filters.get('type')!) : '',
    filters.get('knowledgeType'),
    filters.get('tag'),
    visibilityChoices.find(([value]) => value === filters.get('visibility'))?.[1],
  ].filter(Boolean).join(' ');

  function openItem(row: Row, returnFocusId: string) {
    if (papers) {
      setPaperModal({ id: row.id, returnFocusId });
    } else {
      setQuestionModal({
        id: row.id,
        category: 'type' in row ? questionCategory(row.type) : category,
        returnFocusId,
      });
    }
  }

  function copy(row: Row) {
    const controller = mutationAbort.nextSignal();
    void mutation.run(
      () => api.request<{ id: string }>(
        `${contentApi}/${resource}/${encodeURIComponent(row.id)}/copy`,
        'POST',
        { versionId: row.versionId },
        controller.signal,
      ).finally(() => mutationAbort.clear(controller)),
      saved => {
        const destination = new URLSearchParams({ view: `mine-${resource}` });
        if (!papers && category === 'practical') destination.set('category', category);
        if (size !== 20) destination.set('pageSize', String(size));
        navigate(destination);
        list.retry();
        if (papers) {
          setPaperModal({ id: saved.id, returnFocusId: `paper-title-${saved.id}` });
        } else {
          setQuestionModal({
            id: saved.id,
            category: 'type' in row ? questionCategory(row.type) : category,
            returnFocusId: `question-title-${saved.id}`,
          });
        }
      },
    );
  }

  function changeStatus(row: Row) {
    const visibility = row.visibility === 'public' ? 'private' : 'public';
    const controller = mutationAbort.nextSignal();
    void mutation.run(
      () => api.request(
        `${contentApi}/${resource}/${encodeURIComponent(row.id)}/visibility`,
        'PATCH',
        { visibility, expectedVersion: row.version },
        controller.signal,
      ).finally(() => {
        mutationAbort.clear(controller);
        list.retry();
      }),
      () => {
        setCreatedTask(null);
        setNotice(`“${row.title}”已设为${visibility === 'public' ? '公开' : '私有'}。`);
      },
    );
  }

  function actions(row: Row) {
    const canEdit = canCreate && row.allowedActions.edit;
    const canCopy = !mine && canCreate && row.allowedActions.copy;
    const menuCopy = canCopy && (canEdit || canCreateTask);
    const deleteReason = '题目已被试卷引用';
    const paperDeleteEntry = canManagePapers && (row.allowedActions.edit || row.allowedActions.delete);
    if (!canEdit && !canCopy && !canCreateTask && !paperDeleteEntry) return <span aria-label="无可用操作">—</span>;
    const editId = `${papers ? 'paper' : 'question'}-edit-${row.id}`;
    const copyId = `${papers ? 'paper' : 'question'}-copy-${row.id}`;
    const createTaskId = `paper-create-task-${row.id}`;
    return <div className={layout.actions}>
      {canEdit && (
        <Button id={editId} type="button" size="sm" variant="outline" aria-haspopup="dialog"
          disabled={mutation.busy} onClick={() => openItem(row, editId)}>
          编辑
        </Button>
      )}
      {!papers && canEdit && (row.allowedActions.delete
        ? <Button type="button" size="sm" variant="outline" disabled={mutation.busy} onClick={() => setRemove(row)}>删除</Button>
        : <Tooltip><TooltipTrigger asChild><span tabIndex={0} aria-label={`无法删除：${deleteReason}`}>
          <Button type="button" size="sm" variant="outline" disabled>删除</Button>
        </span></TooltipTrigger><TooltipContent>{deleteReason}</TooltipContent></Tooltip>)}
      {canCopy && !menuCopy && (
        <Button id={copyId} type="button" size="sm" variant="outline" disabled={mutation.busy} onClick={() => copy(row)}>
          复制
        </Button>
      )}
      {canCreateTask && (
        <Button
          id={createTaskId}
          type="button"
          size="sm"
          variant="outline"
          aria-haspopup="dialog"
          disabled={mutation.busy}
          onClick={() => setTaskPaper({
            id: row.id,
            versionId: row.versionId,
            title: row.title,
            hasEnvironmentQuestions: 'hasEnvironmentQuestions' in row ? row.hasEnvironmentQuestions : undefined,
            returnFocusId: createTaskId,
          })}
        >
          创建任务
        </Button>
      )}
      {(menuCopy || canEdit || paperDeleteEntry) && <DropdownMenu><DropdownMenuTrigger asChild>
        <Button id={papers ? `paper-more-${row.id}` : undefined} size="icon-sm" variant="ghost" type="button"
          disabled={mutation.busy}
          aria-label={`更多操作 ${'type' in row ? questionDisplayText(row) : row.title}`}>
          <MoreHorizontal aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger><DropdownMenuContent align="end">
        {canEdit && <DropdownMenuItem onSelect={() => changeStatus(row)}>设为{row.visibility === 'public' ? '私有' : '公开'}</DropdownMenuItem>}
        {menuCopy && <DropdownMenuItem onSelect={() => copy(row)}>复制到我的{papers ? '试卷' : '题库'}</DropdownMenuItem>}
        {paperDeleteEntry && <DropdownMenuItem variant="destructive" onSelect={() => setRemove(row)}>删除</DropdownMenuItem>}
      </DropdownMenuContent></DropdownMenu>}
    </div>;
  }

  const createdTaskHref = createdTask && api.canOpen(`${tasksPath}/${encodeURIComponent(createdTask.id)}`)
    ? `${tasksPath}/${encodeURIComponent(createdTask.id)}?${new URLSearchParams({ returnTo: href })}`
    : undefined;

  return <div data-paper-directory={papers || undefined} className={`admin-screen admin-pagination-screen ${layout.catalog}`}><Tabs asChild className="gap-0" value={scope} onValueChange={value => {
    const target = value === 'mine' ? 'mine' : 'platform';
    navigate(new URLSearchParams(history[target] ?? `view=${target}-${resource}`));
  }}><section className="admin-workbench-surface admin-pagination-surface">
    <AdminPageHeader title={title}
      filters={canRead && <>
        <TabsList variant="line" aria-label={`${title}范围`}>
          <TabsTrigger value="platform">{papers ? '平台试卷' : '平台题库'}</TabsTrigger>
          <TabsTrigger value="mine">{papers ? '我的试卷' : '我的题库'}</TabsTrigger>
        </TabsList>
        {!papers && <QuestionCategories value={category} onChange={value => {
          if (value === category) return;
          const next = new URLSearchParams(committed);
          if (value === 'practical') next.set('category', value); else next.delete('category');
          next.delete('type');
          next.delete('page');
          navigate(next);
        }} />}
        <form role="search" className={styles.librarySearch} onSubmit={event => {
          event.preventDefault();
          if (changingView) return;
          const search = String(new FormData(event.currentTarget).get('keyword') ?? '').trim();
          const next = new URLSearchParams({ view: `${scope}-${resource}` });
          if (!papers && category === 'practical') next.set('category', category);
          if (search) next.set('search', search);
          if (size !== 20) next.set('pageSize', String(size));
          navigate(next);
        }}>
          <Search aria-hidden="true" className="size-4" />
          <Input ref={searchBox} key={committed} name="keyword" type="search" maxLength={160} enterKeyHint="search"
            aria-label={`搜索${noun}`} defaultValue={initialSearch} disabled={changingView}
            placeholder={papers ? '搜索卷名、题数、分值' : category === 'theory' ? '搜索题干、题型、标签' : '搜索题名、标签'} />
        </form></>}
      action={canCreate && (papers
        ? <Button ref={createButton} id="teaching-library-create-paper" type="button" size="sm"
          onClick={() => setNaming(true)}><Plus aria-hidden="true" />创建试卷</Button>
        : <Button ref={createButton} id="teaching-library-create-question" type="button" size="sm"
          onClick={() => setCreatingQuestion(true)}><Plus aria-hidden="true" />新建{category === 'theory' ? '理论题' : '实操题'}</Button>)} />
    {canRead ? <>
      <ErrorMessage message={mutation.error} />
      <TabsContent value={scope} className="admin-list-toolbar-panel mt-2 flex min-h-0 flex-1 flex-col">
        <AdminPaginatedList footer={
          <AdminPaginationControls
            label={`${noun}分页`}
            pageSize={size}
            pagination={pagination}
            isTotalKnown={Boolean(list.data)}
            isPending={!list.data && !list.error}
            onPageSizeChange={value => {
              setPageSize(value);
              const next = new URLSearchParams(committed);
              next.set('pageSize', String(value));
              next.delete('page');
              navigate(next);
            }}
            onPageSelect={value => {
              const next = new URLSearchParams(committed);
              next.set('page', String(value));
              navigate(next);
            }}
          />
        }>
          <RecordsTable
            label={papers ? '试卷列表' : category === 'theory' ? '理论题目' : '实操题目'}
            columns={listColumns(resource, mine, category === 'practical')}
            rows={list.data?.items}
            error={list.error}
            retry={list.retry}
            empty={keyword || filters.size
              ? '没有符合条件的内容。'
              : `${mine ? '我的' : '平台'}${papers ? '试卷' : '题库'}暂无${papers ? '试卷' : category === 'theory' ? '理论题' : '实操题'}。`}
            id={row => row.id}
            cell={(row, key) => {
              if (key === 'title') {
                const displayTitle = 'type' in row ? questionDisplayText(row) : row.title;
                const titleButtonId = `${papers ? 'paper' : 'question'}-title-${row.id}`;
                return <>
                  <AdminDataTableText asChild tooltipContent={displayTitle}>
                    <button id={titleButtonId} type="button" className={styles.rowTitleButton}
                      aria-haspopup="dialog" onClick={() => openItem(row, titleButtonId)}>
                      {displayTitle}
                    </button>
                  </AdminDataTableText>
                  <span className={styles.compactMeta}>
                    {row.visibility === 'public' ? '公开' : '私有'} · {'type' in row ? `${kindName(row.type)} · ${row.defaultPoints}` : row.totalPoints} 分
                  </span>
                  {'type' in row
                    ? row.tags.length > 0 && <span className={`${styles.compactMeta} truncate`} title={row.tags.join('、')}>{row.tags.join('、')}</span>
                    : <span className={styles.mediumMeta}>{row.theoryQuestionCount == null || row.practicalQuestionCount == null
                      ? `${row.questionCount} 题`
                      : `理论 ${row.theoryQuestionCount} 题 · 实操 ${row.practicalQuestionCount} 题`}</span>}
                </>;
              }
              if (key === 'type' && 'type' in row) return kindName(row.type);
              if (key === 'tags' && 'tags' in row) return <AdminDataTableText tooltipContent={row.tags.join('、')}>{row.tags.join('、') || '—'}</AdminDataTableText>;
              if ((key === 'theory' || key === 'practical') && 'questionCount' in row) {
                const count = key === 'theory' ? row.theoryQuestionCount : row.practicalQuestionCount;
                const points = key === 'theory' ? row.theoryPoints : row.practicalPoints;
                return <span className={layout.scorePair}>
                  {count == null || points == null
                    ? '—'
                    : <><span>{count}题</span><span className={layout.scoreSlash}>/</span><span>{points}分</span></>}
                </span>;
              }
              if (key === 'points') return <span className={styles.number}>{'totalPoints' in row ? row.totalPoints : row.defaultPoints}</span>;
              if (key === 'status') return <span className={`admin-pill admin-pill-${row.visibility === 'public' ? 'success' : 'neutral'}`}>{row.visibility === 'public' ? '公开' : '私有'}</span>;
              if (key === 'owner') return row.creator.displayName;
              if (key === 'createdAt') return <time dateTime={row.createdAt} className="whitespace-nowrap font-mono text-xs tabular-nums">{dateLabel(row.createdAt)}</time>;
              if (key === 'actions') return actions(row);
            }}
          />
        </AdminPaginatedList>
      </TabsContent>
    </> : <p className="p-3 text-sm text-muted-foreground">当前账号没有{noun}读取权限。</p>}
    {papers && canRead && paperModal && (
      <PaperEditor
        key={`${paperModal.id}:${paperModal.versionId ?? ''}:${paperModal.initialTitle ?? ''}`}
        id={paperModal.id}
        versionId={paperModal.versionId}
        initialTitle={paperModal.initialTitle}
        back={href}
        returnFocusId={paperModal.returnFocusId}
        onClose={() => setPaperModal(null)}
        onSaved={(saved: Paper, isNew: boolean) => {
          setPaperModal(null);
          const destination = new URLSearchParams({ view: 'mine-papers' });
          if (size !== 20) destination.set('pageSize', String(size));
          if (isNew || (saved.visibility === 'private' && !mine)) {
            if (mine && !keyword && !filters.size && page === 1) list.retry();
            else {
              navigate(destination);
              list.retry();
            }
          } else {
            list.retry();
          }
        }}
      />
    )}
    {!papers && canRead && questionModal && (
      <QuestionEditor
        key={questionModal.id}
        id={questionModal.id}
        category={questionModal.category}
        back={href}
        returnFocusId={questionModal.returnFocusId}
        onDismiss={() => setQuestionModal(null)}
        onSaved={() => {
          setQuestionModal(null);
          list.retry();
        }}
      />
    )}
    {!papers && creatingQuestion && canCreate && (
      <QuestionForm
        category={category}
        back={href}
        returnFocusId="teaching-library-create-question"
        onDismiss={() => setCreatingQuestion(false)}
        onSaved={() => {
          setCreatingQuestion(false);
          const destination = new URLSearchParams({ view: 'mine-questions' });
          if (category === 'practical') destination.set('category', category);
          if (size !== 20) destination.set('pageSize', String(size));
          if (mine && !keyword && !filters.size && page === 1) list.retry();
          else {
            navigate(destination);
            list.retry();
          }
        }}
      />
    )}
    {papers && naming && canCreate && (
      <PaperNameDialog
        onCancel={() => {
          setNaming(false);
          requestAnimationFrame(() => createButton.current?.focus());
        }}
        onConfirm={name => {
          setNaming(false);
          setPaperModal({
            id: 'new',
            initialTitle: name.trim(),
            returnFocusId: 'teaching-library-create-paper',
          });
        }}
      />
    )}
    {papers && canCreateTask && taskPaper && (
      <TaskForm
        key={`${taskPaper.id}:${taskPaper.versionId}`}
        initialPaper={taskPaper}
        returnFocusId={taskPaper.returnFocusId}
        onClose={() => setTaskPaper(null)}
        onSaved={saved => {
          setTaskPaper(null);
          setNotice(null);
          setCreatedTask({ id: saved.id, title: saved.title });
        }}
      />
    )}
    {paperToRemove && (
      <PaperDeleteDialog
        key={paperToRemove.id}
        id={paperToRemove.id}
        onClose={() => { setRemove(null); list.retry(); }}
        onDeleted={deletedTitle => {
          setRemove(null);
          list.retry();
          setCreatedTask(null);
          setNotice(`已删除“${deletedTitle}”。`);
        }}
      />
    )}
    <ConfirmActionDialog
      open={Boolean(questionToRemove)}
      title={`删除${noun}`}
      description={`确认删除“${questionToRemove?.title ?? ''}”？`}
      confirmLabel="确认删除"
      pending={mutation.busy}
      onOpenChange={open => { if (!open) setRemove(null); }}
      onConfirm={() => {
        if (!questionToRemove) return;
        const controller = mutationAbort.nextSignal();
        const target = questionToRemove;
        void mutation.run(
          () => api.request(
            `${contentApi}/${resource}/${encodeURIComponent(target.id)}?expectedVersion=${target.version}`,
            'DELETE',
            undefined,
            controller.signal,
          ).finally(() => {
            mutationAbort.clear(controller);
            setRemove(null);
            list.retry();
          }),
          () => {
            setCreatedTask(null);
            setNotice(`已删除“${target.title}”。`);
          },
        );
      }}
    />
    <AdminActionNotice message={notice} onDismiss={() => setNotice(null)} />
    <TaskCreatedNotice task={createdTask} taskHref={createdTaskHref} onDismiss={() => setCreatedTask(null)} />
  </section></Tabs></div>;
}
