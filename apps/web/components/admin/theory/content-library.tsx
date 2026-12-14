'use client';

import { AdminRouteLink, useAdminRouter } from '../shared/admin-route-link';
import dynamic from 'next/dynamic';
import { usePathname, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, useTransition } from 'react';
import { MoreHorizontal, Plus, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { AdminPaginationControls, getPagination, useAdminPageSize, type AdminPageSize } from '../admin-pagination';
import { AdminActionNotice } from '../shared/admin-action-notice';
import { AdminDataTableText, type AdminDataColumn } from '../shared/admin-data-table';
import { AdminPageHeader } from '../shared/admin-page-header';
import { AdminPaginatedList } from '../shared/admin-paginated-list';
import { ConfirmActionDialog } from '../shared/confirm-action-dialog';
import { contentApi, kindName, questionDisplayText, visibilityChoices, type PaperRow, type QuestionRow } from './content-model';
import { PaperNameDialog } from './paper-name-dialog';
import { PaperDeleteDialog } from './paper-delete-dialog';
import { QuestionCategories } from './content-library-categories';
import { dateLabel, ErrorMessage, PageLink, papersPath, questionsPath, RecordsTable, returnPath, tasksPath, useTheoryDirectory, useTheoryMutation, useTheoryRequest, type PageData } from './workspace';
import styles from './workspace.module.css';
import layout from './content-catalog.module.css';

const QuestionForm = dynamic(() => import('./question-editor').then(module => module.QuestionForm));

type Resource = 'papers' | 'questions';
type Scope = 'platform' | 'mine';
type Row = PaperRow | QuestionRow;
type History = { source: string; active?: Scope; platform?: string; mine?: string };

function readHistory(key: string, source: string): History {
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(key) ?? 'null');
    if (saved?.source === source && (saved.active === 'platform' || saved.active === 'mine')) return saved;
  } catch { /* A storage restriction does not prevent using the list. */ }
  return { source };
}

function listColumns(resource: Resource, mine: boolean, practical: boolean): AdminDataColumn[] {
  const col = (id: string, label: string, width: string, priority: AdminDataColumn['priority'], minWidth?: string, align: AdminDataColumn['align'] = 'left'): AdminDataColumn =>
    ({ id, label, width, minWidth, align, priority });
  if (resource === 'questions') return [
    { id: 'title', label: practical ? '题目名称' : '题干', priority: 'primary', width: '31%', minWidth: '11rem' },
    col('tags', '标签', '16%', 'secondary', '8rem'),
    col('type', '题型', '9%', 'secondary', '5rem'),
    col('points', '分值', '8%', 'secondary', '4.5rem'),
    col('status', '状态', '8%', 'secondary', '5rem'),
    col('createdAt', '创建时间', '14%', 'tertiary', '9.5rem'),
    col('actions', '操作', '14%', 'primary', '9.5rem'),
  ];
  return mine ? [
    { id: 'title', label: '试卷名称', priority: 'primary', width: '28%', minWidth: '10rem' },
    col('theory', '理论题', '11%', 'tertiary', '6.5rem', 'right'),
    col('practical', '实操题', '11%', 'tertiary', '6.5rem', 'right'),
    col('points', '总分', '9%', 'secondary', '5rem', 'right'),
    col('status', '状态', '9%', 'secondary', '5rem'),
    col('createdAt', '创建时间', '16%', 'tertiary', '9.5rem'),
    col('actions', '操作', '16%', 'primary', '11rem'),
  ] : [
    { id: 'title', label: '试卷名称', priority: 'primary', width: '24%', minWidth: '10rem' },
    col('theory', '理论题', '10%', 'tertiary', '6.5rem', 'right'),
    col('practical', '实操题', '10%', 'tertiary', '6.5rem', 'right'),
    col('points', '总分', '8%', 'secondary', '5rem', 'right'),
    col('owner', '创建人', '11%', 'detail', '6.5rem'),
    col('status', '状态', '8%', 'secondary', '5rem'),
    col('createdAt', '创建时间', '14%', 'tertiary', '9.5rem'),
    col('actions', '操作', '15%', 'primary', '11rem'),
  ];
}

type LibraryProps = { resource: Resource; listQuery?: string };

export function RoutedContentLibrary({ resource }: { resource: Resource }) {
  const path = resource === 'papers' ? papersPath : questionsPath;
  const pathname = usePathname();
  const location = useSearchParams();
  const listQuery = pathname === path ? undefined : returnPath(location.get('returnTo'), path).slice(path.length + 1);
  return <ContentLibrary resource={resource} listQuery={listQuery} />;
}

export function ContentLibrary({ resource, listQuery }: LibraryProps) {
  const api = useTheoryRequest();
  return <Library key={`${api.source}:${resource}`} api={api} resource={resource} listQuery={listQuery} />;
}

function Library({ resource, listQuery, api }: LibraryProps & { api: ReturnType<typeof useTheoryRequest> }) {
  const router = useAdminRouter();
  const locationQuery = useSearchParams();
  const background = listQuery !== undefined;
  const current = background ? new URLSearchParams(listQuery) : locationQuery;
  const papers = resource === 'papers';
  const path = papers ? papersPath : questionsPath;
  const title = papers ? '试卷管理' : '题库管理';
  const noun = papers ? '试卷' : '题目';
  const canRead = api.allowed(papers ? 'teaching.paper.read' : 'teaching.question.read');
  const canManagePapers = papers && canRead && api.writableWorkspace && api.allowed('teaching.paper.manage');
  const storageKey = `teaching-catalog-views:${resource}`;
  const [history, setHistory] = useState(() => readHistory(storageKey, api.source));
  const { pageSize: preferredSize, setPageSize } = useAdminPageSize();
  const requestedView = current.get('view');
  const mineRequested = requestedView === 'mine' || requestedView === `mine-${resource}`;
  const scope: Scope = current.size === 0 ? history.active ?? 'platform' : mineRequested ? 'mine' : 'platform';
  const mine = scope === 'mine';
  const params = current.size ? current : new URLSearchParams(history[scope]);
  const category = params.get('category') === 'practical' ? 'practical' : 'theory';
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
  const restoredHref = useRef('');
  useEffect(() => {
    if (background) return;
    if (current.size) {
      restoredHref.current = '';
    } else if (canRead && restoredHref.current !== href && (mine || keyword || page > 1 || filters.size || category === 'practical')) {
      restoredHref.current = href;
      window.history.replaceState(null, '', href);
    }
  }, [background, canRead, current.size, mine, keyword, page, filters.size, category, href]);
  useEffect(() => {
    if (background || !canRead || history.active === scope && history[scope] === committed) return;
    const next = { ...history, active: scope, [scope]: committed };
    setHistory(next);
    try { window.sessionStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* Keep in-memory tab history. */ }
  }, [background, canRead, history, scope, committed, storageKey]);
  const query = new URLSearchParams({ view: scope, page: String(page), pageSize: String(size) });
  if (!papers) query.set('category', category);
  filters.forEach((value, key) => query.set(key, value));
  if (keyword) {
    query.set(filters.size ? 'search' : 'q', keyword);
    if (!filters.size) query.set('timeZone', Intl.DateTimeFormat().resolvedOptions().timeZone);
  }
  const list = useTheoryDirectory<PageData<Row>>(api.request, canRead ? `${contentApi}/${resource}?${query}` : null,
    page === 1 && !keyword && !filters.size, 'teaching', false);
  const mutation = useTheoryMutation();
  const [notice, setNotice] = useState<string | null>(null);
  const [remove, setRemove] = useState<Row | null>(null);
  const paperToRemove = canManagePapers && remove && !background && !list.error
    ? list.data?.items.find(row => row.id === remove.id && row.version === remove.version && row.versionId === remove.versionId
      && row.allowedActions.edit === remove.allowedActions.edit && row.allowedActions.delete === remove.allowedActions.delete)
    : undefined;
  useEffect(() => {
    if (papers && remove && !paperToRemove) setRemove(null);
  }, [papers, remove, paperToRemove]);
  const [naming, setNaming] = useState(false);
  const [creatingQuestion, setCreatingQuestion] = useState(false);
  const createFromLink = !background && !papers && current.get('create') === '1';
  const createButton = useRef<HTMLButtonElement>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const previous = useRef({ background, href });
  useEffect(() => {
    const closed = previous.current.background && !background;
    const sameList = previous.current.href === href;
    previous.current = { background, href };
    if (!closed) return;
    if (sameList) list.retry();
    const frame = requestAnimationFrame(() => {
      const target = sameList && opener.current?.isConnected ? opener.current : searchBox.current;
      target?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [background, href, list.retry]);
  const [changingView, startNavigation] = useTransition();
  const navigate = useCallback((next: URLSearchParams) => {
    startNavigation(() => window.history.replaceState(null, '', `${path}?${next}`));
  }, [path]);
  const pagination = getPagination(list.data?.total ?? 0, page, size);
  useEffect(() => {
    if (background || !list.data || list.data.page !== page || pagination.page === page) return;
    const next = new URLSearchParams(committed);
    next.set('page', String(pagination.page));
    navigate(next);
  }, [background, list.data, page, pagination.page, committed, navigate]);
  const initialSearch = [keyword, filters.has('type') ? kindName(filters.get('type')!) : '', filters.get('knowledgeType'), filters.get('tag'),
    visibilityChoices.find(([value]) => value === filters.get('visibility'))?.[1]].filter(Boolean).join(' ');
  const itemUrl = (id: string) => `${path}/${encodeURIComponent(id)}?${new URLSearchParams({ returnTo: href })}`;
  const canCreate = canRead && api.canOpen(`${path}/new`);
  const canCreateTask = papers && api.canOpen(`${tasksPath}/new`);
  const questionToRemove = !papers && canCreate && remove && !background && !list.error
    ? list.data?.items.find(row => row.id === remove.id && row.version === remove.version && row.versionId === remove.versionId
      && row.allowedActions.edit && row.allowedActions.delete)
    : undefined;
  useEffect(() => {
    if (!papers && remove && !questionToRemove) setRemove(null);
  }, [papers, remove, questionToRemove]);
  function copy(row: Row) {
    void mutation.run(() => api.request<{ id: string }>(`${contentApi}/${resource}/${encodeURIComponent(row.id)}/copy`, 'POST', { versionId: row.versionId }),
      saved => router.push(`${path}/${encodeURIComponent(saved.id)}?${new URLSearchParams({ returnTo: `${path}?view=mine-${resource}` })}`));
  }
  function changeStatus(row: Row) {
    const visibility = row.visibility === 'public' ? 'private' : 'public';
    void mutation.run(() => api.request(`${contentApi}/${resource}/${encodeURIComponent(row.id)}/visibility`, 'PATCH',
      { visibility, expectedVersion: row.version }).finally(list.retry),
    () => setNotice(`“${row.title}”已设为${visibility === 'public' ? '公开' : '私有'}。`));
  }
  function actions(row: Row) {
    const canEdit = canCreate && row.allowedActions.edit;
    const canCopy = !mine && canCreate && row.allowedActions.copy;
    const menuCopy = canCopy && (canEdit || canCreateTask);
    const deleteReason = '题目已被试卷引用';
    const paperDeleteEntry = canManagePapers && (row.allowedActions.edit || row.allowedActions.delete);
    if (!canEdit && !canCopy && !canCreateTask && !paperDeleteEntry) return <span aria-label="无可用操作">—</span>;
    return <div className={layout.actions}>
      {canEdit && <Button asChild size="sm" variant="outline"><AdminRouteLink scroll={false} href={itemUrl(row.id)}
        onClick={event => { opener.current = event.currentTarget; }}>编辑</AdminRouteLink></Button>}
      {!papers && canEdit && (row.allowedActions.delete
        ? <Button size="sm" variant="outline" disabled={mutation.busy} onClick={() => setRemove(row)}>删除</Button>
        : <Tooltip><TooltipTrigger asChild><span tabIndex={0} aria-label={`无法删除：${deleteReason}`}>
          <Button size="sm" variant="outline" disabled>删除</Button>
        </span></TooltipTrigger><TooltipContent>{deleteReason}</TooltipContent></Tooltip>)}
      {canCopy && !menuCopy && <Button size="sm" variant="outline" disabled={mutation.busy} onClick={() => copy(row)}>复制</Button>}
      {canCreateTask && <PageLink href={`${tasksPath}/new?${new URLSearchParams({ paperId: row.id, paperVersionId: row.versionId, returnTo: href })}`}>创建任务</PageLink>}
      {(menuCopy || canEdit || paperDeleteEntry) && <DropdownMenu><DropdownMenuTrigger asChild>
        <Button id={papers ? `paper-more-${row.id}` : undefined} size="icon-sm" variant="ghost" type="button" disabled={mutation.busy}
          aria-label={`更多操作 ${'type' in row ? questionDisplayText(row) : row.title}`}><MoreHorizontal aria-hidden="true" /></Button>
      </DropdownMenuTrigger><DropdownMenuContent align="end">
        {canEdit && <DropdownMenuItem onSelect={() => changeStatus(row)}>设为{row.visibility === 'public' ? '私有' : '公开'}</DropdownMenuItem>}
        {menuCopy && <DropdownMenuItem onSelect={() => copy(row)}>复制到我的{papers ? '试卷' : '题库'}</DropdownMenuItem>}
        {paperDeleteEntry && <DropdownMenuItem variant="destructive" onSelect={() => setRemove(row)}>删除</DropdownMenuItem>}
      </DropdownMenuContent></DropdownMenu>}
    </div>;
  }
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
        <Input ref={searchBox} key={committed} name="keyword" type="search" maxLength={160} enterKeyHint="search" aria-label={`搜索${noun}`} defaultValue={initialSearch} disabled={changingView}
          placeholder={papers ? '搜索卷名、题数、分值' : category === 'theory' ? '搜索题干、题型、标签' : '搜索题名、标签'} />
      </form></>}
      action={canCreate && (papers ? <Button ref={createButton} size="sm" onClick={event => { opener.current = event.currentTarget; setNaming(true); }}><Plus aria-hidden="true" />创建试卷</Button>
        : <Button ref={createButton} id="teaching-library-create-question" size="sm" onClick={() => setCreatingQuestion(true)}><Plus aria-hidden="true" />新建{category === 'theory' ? '理论题' : '实操题'}</Button>)} />
    {canRead ? <>
      <ErrorMessage message={mutation.error} />
      <TabsContent value={scope} className="admin-list-toolbar-panel mt-2 flex min-h-0 flex-1 flex-col">
        <AdminPaginatedList footer={<AdminPaginationControls label={`${noun}分页`} pageSize={size} pagination={pagination} isTotalKnown={Boolean(list.data)} isPending={!list.data && !list.error}
          onPageSizeChange={value => { setPageSize(value); const next = new URLSearchParams(committed); next.set('pageSize', String(value)); next.delete('page'); navigate(next); }}
          onPageSelect={value => { const next = new URLSearchParams(committed); next.set('page', String(value)); navigate(next); }} />}>
          <RecordsTable label={papers ? '试卷列表' : category === 'theory' ? '理论题目' : '实操题目'} columns={listColumns(resource, mine, category === 'practical')} rows={list.data?.items} error={list.error} retry={list.retry}
            empty={keyword || filters.size ? '没有符合条件的内容。' : `${mine ? '我的' : '平台'}${papers ? '试卷' : '题库'}暂无${papers ? '试卷' : category === 'theory' ? '理论题' : '实操题'}。`} id={row => row.id} cell={(row, key) => {
              if (key === 'title') {
                return <>
                  {'type' in row && row.type !== 'practical'
                    ? <AdminDataTableText className={styles.multilineTitle} tooltipContent={questionDisplayText(row)}>{questionDisplayText(row)}</AdminDataTableText>
                    : <AdminDataTableText asChild tooltipContent={row.title}><AdminRouteLink scroll={false} className={`${styles.rowTitle} ${styles.multilineTitle}`} href={itemUrl(row.id)}
                      onClick={event => { opener.current = event.currentTarget; }}>{row.title}</AdminRouteLink></AdminDataTableText>}
                  <span className={styles.compactMeta}>
                    {row.visibility === 'public' ? '公开' : '私有'} · {'type' in row ? `${kindName(row.type)} · ${row.defaultPoints}` : row.totalPoints} 分
                  </span>
                  {'type' in row
                    ? row.tags.length > 0 && <span className={`${styles.compactMeta} truncate`} title={row.tags.join('、')}>{row.tags.join('、')}</span>
                    : <span className={styles.mediumMeta}>{row.theoryQuestionCount == null || row.practicalQuestionCount == null
                      ? `${row.questionCount} 题` : `理论 ${row.theoryQuestionCount} 题 · 实操 ${row.practicalQuestionCount} 题`}</span>}
                </>;
              }
              if (key === 'type' && 'type' in row) return kindName(row.type);
              if (key === 'tags' && 'tags' in row) return <AdminDataTableText tooltipContent={row.tags.join('、')}>{row.tags.join('、') || '—'}</AdminDataTableText>;
              if ((key === 'theory' || key === 'practical') && 'questionCount' in row) {
                const count = key === 'theory' ? row.theoryQuestionCount : row.practicalQuestionCount;
                const points = key === 'theory' ? row.theoryPoints : row.practicalPoints;
                return <span className={layout.scorePair}>{count == null || points == null ? '—' : <><span>{count}题</span><span className={layout.scoreSlash}>/</span><span>{points}分</span></>}</span>;
              }
              if (key === 'points') return <span className={styles.number}>{'totalPoints' in row ? row.totalPoints : row.defaultPoints}</span>;
              if (key === 'status') return <span className={`admin-pill admin-pill-${row.visibility === 'public' ? 'success' : 'neutral'}`}>{row.visibility === 'public' ? '公开' : '私有'}</span>;
              if (key === 'owner') return row.creator.displayName;
              if (key === 'createdAt') return <time dateTime={row.createdAt} className="whitespace-nowrap font-mono text-xs tabular-nums">{dateLabel(row.createdAt)}</time>;
              if (key === 'actions') return actions(row);
            }} />
        </AdminPaginatedList>
      </TabsContent>
    </> : <p className="p-3 text-sm text-muted-foreground">当前账号没有{noun}读取权限。</p>}
    {(creatingQuestion || createFromLink) && canCreate && <QuestionForm category={category} back={href} onDismiss={() => {
      setCreatingQuestion(false);
      if (createFromLink) navigate(new URLSearchParams(committed));
      requestAnimationFrame(() => createButton.current?.focus());
    }} onSaved={() => {
      setCreatingQuestion(false);
      const destination = new URLSearchParams({ view: 'mine-questions' });
      if (category === 'practical') destination.set('category', category);
      if (mine && !keyword && !filters.size && page === 1 && !createFromLink) list.retry();
      else navigate(destination);
      requestAnimationFrame(() => createButton.current?.focus());
    }} />}
    {naming && canCreate && <PaperNameDialog onCancel={() => {
      setNaming(false);
      requestAnimationFrame(() => createButton.current?.focus());
    }} onConfirm={name => {
      setNaming(false); router.push(`${path}/new?${new URLSearchParams({ title: name, returnTo: href })}`, { scroll: false });
    }} />}
    {paperToRemove && <PaperDeleteDialog key={paperToRemove.id} id={paperToRemove.id} onClose={() => { setRemove(null); list.retry(); }}
      onDeleted={title => { setRemove(null); list.retry(); setNotice(`已删除“${title}”。`); }} />}
    <ConfirmActionDialog open={Boolean(questionToRemove)} title={`删除${noun}`} description={`确认删除“${questionToRemove?.title ?? ''}”？`} confirmLabel="确认删除" pending={mutation.busy}
      onOpenChange={open => { if (!open) setRemove(null); }} onConfirm={() => {
        if (questionToRemove) void mutation.run(() => api.request(`${contentApi}/${resource}/${encodeURIComponent(questionToRemove.id)}?expectedVersion=${questionToRemove.version}`, 'DELETE')
          .finally(() => { setRemove(null); list.retry(); }), () => setNotice(`已删除“${questionToRemove.title}”。`));
      }} />
    <AdminActionNotice message={notice} onDismiss={() => setNotice(null)} />
  </section></Tabs></div>;
}
