'use client';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { AdminRouteLink, useAdminRouter } from './shared/admin-route-link';
import dynamic from 'next/dynamic';
import { MoreHorizontal, Plus } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Combobox } from '@/components/ui/combobox';
import { DateTimePicker, parseLocalDate } from '@/components/ui/date-time-picker';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { TableCell, TableRow } from '@/components/ui/table';
import { AdminApiError } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { teachingClassHref, teachingReturnPath, teachingWorkbenchReturn } from '@/lib/platform-management-navigation';
import { canAccessAdminPath } from '@/lib/admin-modules';
import { canCreateTeachingClass, createTeachingClass, deleteTeachingClass, fetchTeachingClassPage, fetchTeachingCreateTeacherCandidates,
  hasTeachingPermission, type TeachingClass, type TeachingTeacher } from '@/lib/teaching-api';
import { AdminPaginationControls, getPagination, useAdminPageSize } from './admin-pagination';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminDataTable, AdminDataTableCell, AdminDataTableState, AdminDataTableText, type AdminDataColumn } from './shared/admin-data-table';
import { TeachingConfigSheet } from './teaching-config-sheet';
import { AdminFormField } from './shared/admin-form-field';
import { AdminListSearch } from './shared/admin-list-toolbar';
import { AdminNotice } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import styles from './teaching-lists.module.css';
import { ConfirmActionDialog } from './shared/confirm-action-dialog';
import { TableLoadingState } from './shared/table-loading-state';
import { localDateTime, teachingClassStatus } from './teaching-display';
import { teachingErrorMessage, TeachingReadOnlyNotice, useTeachingWorkspaceScope } from './teaching-workspace-scope';
import { useAdminData } from './use-admin-data';
import { useAdminScreenCache } from '@/lib/admin-screen-cache';
import { teachingClassCatalogKey } from './use-teaching-class-catalog';
import { useUnsavedChanges } from './use-unsaved-changes';

const TeachingClassDetailDialog = dynamic(() => import('./teaching-class-detail-dialog').then(module => module.TeachingClassDetailDialog));
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

const columns: readonly AdminDataColumn[] = [
  { id: 'name', label: '班级名称', priority: 'primary', width: '26%', minWidth: '9rem' },
  { id: 'teachers', label: '任课老师', priority: 'secondary', width: '22%', minWidth: '8rem' },
  { id: 'learners', label: '学员数', priority: 'secondary', width: '9%', minWidth: '5rem', align: 'left' },
  { id: 'expiresAt', label: '到期时间', priority: 'secondary', width: '19%', minWidth: '10.5rem', align: 'left' },
  { id: 'status', label: '状态', priority: 'primary', width: '10%', minWidth: '5.5rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '14%', minWidth: '9rem' },
];

export function TeachingClassesScreen({ initialQuery, routeReady = true }: { initialQuery?: string; routeReady?: boolean } = {}) {
  const context = useTeachingWorkspaceScope();
  return <TeachingClassesContent context={context} initialQuery={initialQuery} routeReady={routeReady} key={context.source} />;
}

function TeachingClassesContent({ context, initialQuery, routeReady }: { context: ReturnType<typeof useTeachingWorkspaceScope>; initialQuery?: string; routeReady: boolean }) {
  const router = useAdminRouter();
  const { session, profile, workspace, scope, ready, canLoad, writableWorkspace, isPlatformAdmin, isCurrent } = context;
  const canManageWorkspaceClasses = isPlatformAdmin || hasTeachingPermission(profile, 'teaching.class.scope_all', workspace?.id);
  const apiBaseUrl = resolveAdminApiBaseUrl();
  const workspaceId = workspace?.id;
  const [query] = useState(() => new URLSearchParams(initialQuery ?? (typeof window === 'undefined' ? '' : window.location.search)));
  const [search, setSearch] = useState(query.get('search')?.slice(0, 192) ?? '');
  const [status, setStatus] = useState(['active', 'expired', 'pending', 'takeover'].includes(query.get('status') ?? '') ? query.get('status')! : '');
  const [teacherId, setTeacherId] = useState(query.get('teacherId')?.slice(0, 200) ?? '');
  const [teacherFilterOpened, setTeacherFilterOpened] = useState(false);
  const [page, setPage] = useState(Math.max(1, Math.min(100000, Math.floor(Number(query.get('page')) || 1))));
  const [attempt, setAttempt] = useState(0);
  const { pageSize, setPageSize } = useAdminPageSize(Number(query.get('pageSize')));
  useEffect(() => { const size = Number(query.get('pageSize')); if ([20, 50, 100].includes(size)) setPageSize(size); }, [query, setPageSize]);
  useEffect(() => {
    const restoreQuery = () => {
      const params = new URLSearchParams(window.location.search);
      setSearch(params.get('search')?.slice(0, 192) ?? '');
      const nextStatus = params.get('status') ?? '';
      setStatus(['active', 'expired', 'pending', 'takeover'].includes(nextStatus) ? nextStatus : '');
      setTeacherId(params.get('teacherId')?.slice(0, 200) ?? '');
      setPage(Math.max(1, Math.min(100000, Math.floor(Number(params.get('page')) || 1))));
      const size = Number(params.get('pageSize'));
      if ([20, 50, 100].includes(size)) setPageSize(size);
    };
    window.addEventListener('popstate', restoreQuery);
    return () => window.removeEventListener('popstate', restoreQuery);
  }, [setPageSize]);
  const loader = useCallback((base: string, token: string, signal: AbortSignal) => fetchTeachingClassPage(base, token,
    { signal, workspaceId, scope, search, status, teacherId: canManageWorkspaceClasses ? teacherId : undefined, page, pageSize }), [workspaceId, scope, search, status, teacherId, canManageWorkspaceClasses, page, pageSize, attempt]);
  const defaultDirectory = page === 1 && !search && !status && !teacherId;
  const { data, error, setError, reload } = useAdminData(loader, canLoad, defaultDirectory ? `teaching:class-directory:${pageSize}` : undefined);
  const [notice, setNotice] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const createOrigin = useRef<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<TeachingClass | null>(null);
  const [classSheet, setClassSheet] = useState<{ row: TeachingClass; mode: 'edit' | 'teachers' } | null>(null);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const canCreate = ready && session.isReady && Boolean(session.token) && profile?.id === session.profile?.id
    && canCreateTeachingClass(profile, workspace);
  const params = new URLSearchParams();
  if (search) params.set('search', search);
  if (status) params.set('status', status);
  if (teacherId && canManageWorkspaceClasses) params.set('teacherId', teacherId);
  if (page > 1) params.set('page', String(page));
  params.set('pageSize', String(pageSize));
  const returnTo = teachingReturnPath(`/admin/teaching/classes?${params}`, 'classes');
  useEffect(() => {
    if (!routeReady || window.location.pathname !== '/admin/teaching/classes') return;
    const incoming = new URLSearchParams(window.location.search);
    const createRequested = incoming.get('action') === 'create';
    if (createRequested && (!ready || !session.isReady)) return;
    window.history.replaceState(window.history.state, '', returnTo);
    if (createRequested && canCreate && !busy) { createOrigin.current = teachingWorkbenchReturn(incoming.get('returnTo')); setShowCreate(true); }
  }, [initialQuery, routeReady, returnTo, ready, session.isReady, canCreate, busy]);
  useEffect(() => {
    if (data?.page !== page || data.pageSize !== pageSize) return;
    const currentPage = getPagination(data.total, page, pageSize).page;
    if (currentPage !== page) setPage(currentPage);
  }, [data, page, pageSize]);
  const loadTeacherOptions = canLoad && canManageWorkspaceClasses && (teacherFilterOpened || Boolean(teacherId));
  const teacherOptions = useAdminData(useCallback((base: string, token: string, signal: AbortSignal) => fetchTeachingCreateTeacherCandidates(base, token, '', { workspaceId, signal }), [workspaceId]), loadTeacherOptions);
  const cache = useAdminScreenCache();
  const invalidateCatalog = () => cache?.invalidate(resolveAdminApiBaseUrl(), session.token, teachingClassCatalogKey);
  async function run<T>(action: () => Promise<T>, complete: (result: T) => void) {
    if (running.current || !session.token || !isCurrent()) return;
    running.current = true; setBusy(true); setError(null);
    try { const result = await action(); if (!alive.current || !isCurrent()) return; invalidateCatalog(); complete(result); await reload(); }
    catch (failure) { if (alive.current && isCurrent()) setError(failure instanceof Error ? failure.message : '操作失败，请重试。'); }
    finally { running.current = false; if (alive.current && isCurrent()) setBusy(false); }
  }
  return <div className="admin-screen admin-pagination-screen"><section className="admin-workbench-surface admin-pagination-surface">
    <AdminPageHeader title="班级管理"
      filters={<>
        <AdminListSearch debounceSearch searchLabel="搜索班级" searchPlaceholder="搜索班级名称或代码" searchValue={search} onSearchChange={value => { setSearch(value); setPage(1); }} />
        <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Select value={status || 'all'} onValueChange={value => { setStatus(value === 'all' ? '' : value); setPage(1); }}>
          <SelectTrigger aria-label="班级状态" className="w-28"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="all">所有状态</SelectItem><SelectItem value="active">有效</SelectItem><SelectItem value="expired">已到期</SelectItem><SelectItem value="pending">待确认</SelectItem><SelectItem value="takeover">待接管</SelectItem></SelectContent>
        </Select>
        {canManageWorkspaceClasses && <Select value={teacherId || 'all'}
          onOpenChange={open => { if (open) setTeacherFilterOpened(true); }}
          onValueChange={value => { setTeacherId(value === 'all' ? '' : value); setPage(1); }}>
          <SelectTrigger aria-label="任课老师筛选" className="w-36 min-w-0 [&>[data-slot=select-value]]:block [&>[data-slot=select-value]]:truncate"><SelectValue placeholder="全部老师" /></SelectTrigger>
          <SelectContent position="popper" align="start" className="max-w-72 wrap-anywhere">
            <SelectItem value="all">全部老师</SelectItem>
            {!teacherOptions.data && !teacherOptions.error && <SelectItem value="loading" textValue="正在加载老师" disabled><ContentActivity label="正在加载老师" /></SelectItem>}
            {teacherOptions.data?.map(item => <SelectItem key={item.id} value={item.id}>{item.displayName || item.loginUsername}</SelectItem>)}
          </SelectContent>
        </Select>}
        </div>
      </>}
      action={<Button id="create-teaching-class" disabled={!canCreate || busy} onClick={() => setShowCreate(true)}><Plus aria-hidden="true" />创建班级</Button>} />
    <TeachingReadOnlyNotice context={context} />
    <AdminActionNotice message={notice} onDismiss={() => setNotice(null)} />
    <AdminPaginatedList className={styles.list} footer={<AdminPaginationControls label="班级分页" pageSize={pageSize} pagination={getPagination(data?.total ?? 0, page, pageSize)} isTotalKnown={Boolean(data) && canLoad && !error} isPending={!data && canLoad && !error} onPageSizeChange={value => { setPageSize(value); setPage(1); }} onPageSelect={setPage} />}>
      <AdminDataTable label="班级" columns={columns}>{tableColumns => <>
        {canLoad && teacherOptions.error && !error ? <TableRow><TableCell colSpan={tableColumns.length}><AdminNotice tone="error" actions={<Button size="sm" variant="outline" onClick={() => void teacherOptions.reload()}>重试老师筛选</Button>}>{teachingErrorMessage(teacherOptions.error, isPlatformAdmin)}</AdminNotice></TableCell></TableRow> : null}
        {!canLoad ? <AdminDataTableState columns={tableColumns} title="账号尚未配置" description={isPlatformAdmin ? '请到工作台的「基础配置」完成配置。' : '请联系管理员完成账号配置。'} variant="empty" />
        : error ? <AdminDataTableState columns={tableColumns} title="班级加载失败" description={teachingErrorMessage(error, isPlatformAdmin)} variant="error" onRetry={() => setAttempt(value => value + 1)} />
        : !data ? <TableLoadingState columnCount={tableColumns.length} rowCount={3} label="正在加载班级" />
        : !data.items.length ? <AdminDataTableState columns={tableColumns} title={search || status || teacherId ? '没有符合筛选条件的班级' : '还没有班级'} description={search || status || teacherId ? '请调整搜索或筛选条件。' : undefined} variant="empty" />
        : data.items.map(row => {
          const detailEnabled = Boolean(workspaceId && row.cloudWorkspaceId === workspaceId);
          const manageable = detailEnabled && writableWorkspace && hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, row.id);
          const statusLabel = row.takeoverRequired ? { tone: 'warning', label: '待接管' } : teachingClassStatus(row);
          return <TableRow key={row.id}>{tableColumns.map(column => <AdminDataTableCell key={column.id} column={column}>
            {column.id === 'name' ? <>
              <AdminDataTableText className="@max-[45rem]:line-clamp-2 @max-[45rem]:whitespace-normal @max-[45rem]:wrap-anywhere" tooltipContent={row.name} asChild={detailEnabled}>{detailEnabled ? <AdminRouteLink className="font-medium hover:underline" href={teachingClassHref(row.id, returnTo)}>{row.name}</AdminRouteLink> : row.name}</AdminDataTableText>
              <div className="flex flex-wrap gap-x-2 text-xs text-muted-foreground @min-[45rem]:hidden">
                <span>学员 {row.learnerCount} 人</span><span>{localDateTime(row.expiresAt).slice(0, 10) || '待确认'}</span>
              </div>
            </> : null}
            {column.id === 'learners' ? <span className="font-mono tabular-nums">{row.learnerCount}</span> : null}
            {column.id === 'teachers' ? <AdminDataTableText>{row.teachers?.map(teacher => teacher.displayName || teacher.loginUsername).join('、') || '待绑定'}</AdminDataTableText> : null}
            {column.id === 'expiresAt' ? <span className="font-mono text-xs" title={timeZone}>{localDateTime(row.expiresAt) || '待确认'}</span> : null}
            {column.id === 'status' ? <span className={`admin-pill admin-pill-${statusLabel.tone}`}>{statusLabel.label}</span> : null}
            {column.id === 'actions' ? <div className="flex items-center gap-2 whitespace-nowrap">
                {detailEnabled
                  ? <Button size="sm" variant="outline" asChild><AdminRouteLink href={teachingClassHref(row.id, returnTo, 'learners')}>学员管理</AdminRouteLink></Button>
                  : <Button size="sm" variant="outline" disabled>学员管理</Button>}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild><Button id={`class-more-${row.id}`} aria-label={`班级“${row.name}”的更多操作`} size="icon-sm" variant="ghost" disabled={busy || !(detailEnabled || manageable)}><MoreHorizontal aria-hidden="true" /></Button></DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                        {detailEnabled && <DropdownMenuItem onSelect={() => setClassSheet({ row, mode: 'teachers' })}>老师管理</DropdownMenuItem>}
                        {manageable && <DropdownMenuItem onSelect={() => setClassSheet({ row, mode: 'edit' })}>编辑</DropdownMenuItem>}
                        {manageable && <DropdownMenuItem variant="destructive" onSelect={() => setPendingDelete(row)}>删除班级</DropdownMenuItem>}
                  </DropdownMenuContent>
                </DropdownMenu>
            </div> : null}
          </AdminDataTableCell>)}</TableRow>;
        })}</>}</AdminDataTable>
    </AdminPaginatedList>
    {showCreate && canCreate && session.token && workspaceId ? <TeachingClassCreateDialog token={session.token} workspaceId={workspaceId} actorId={profile?.id ?? ''} isPlatformAdmin={isPlatformAdmin} mustChooseTeacher={canManageWorkspaceClasses} writable={canCreate} onClose={() => {
      setShowCreate(false);
      const target = createOrigin.current;
      createOrigin.current = null;
      if (target && canAccessAdminPath(profile, '/admin/workbench', { workspaceId })) router.replace(target, { scroll: false });
    }} onCreated={row => { invalidateCatalog(); setShowCreate(false); createOrigin.current = null; router.push(teachingClassHref(row.id, returnTo, 'learners')); }} /> : null}
    <ConfirmActionDialog open={Boolean(pendingDelete)} title="删除班级"
      description={pendingDelete ? `确认删除“${pendingDelete.name}”？将解除${pendingDelete.learnerCount == null ? '当前学员' : `当前 ${pendingDelete.learnerCount} 位学员`}的班级关系，停止本班登录和考核。本班进行中的作答将中断，学员账号、答卷和历史成绩保留。` : ''}
      confirmLabel="删除班级" pending={busy} onOpenChange={open => { if (!open) setPendingDelete(null); }} onConfirm={() => { if (pendingDelete) void run(() => deleteTeachingClass(apiBaseUrl, session.token!, pendingDelete.id, { workspaceId }), () => { setPendingDelete(null); setNotice('班级已删除，学员账号和历史记录保留。'); }); }} />
    {classSheet && session.token && workspaceId ? <TeachingClassDetailDialog key={classSheet.row.id} classRow={classSheet.row} initialTab={classSheet.mode === 'teachers' ? 'teachers' : undefined} returnFocusId={`class-more-${classSheet.row.id}`} token={session.token} profile={profile} workspaceId={workspaceId} isPlatformAdmin={isPlatformAdmin} writable={writableWorkspace} onClose={() => setClassSheet(null)} onChanged={() => { void reload(); }} onNotice={setNotice} /> : null}
  </section></div>;
}

type ClassCreateRequest = { name: string; expiresAt: string; teacherIds: string[]; operationId: string };
function TeachingClassCreateDialog({ token, workspaceId, actorId, isPlatformAdmin, mustChooseTeacher, writable, onClose, onCreated }: {
  token: string; workspaceId: string; actorId: string; isPlatformAdmin: boolean; mustChooseTeacher: boolean; writable: boolean;
  onClose: () => void; onCreated: (row: TeachingClass) => void;
}) {
  const storageKey = `teaching-class-create:${actorId}:${workspaceId}`;
  const [original] = useState<ClassCreateRequest | null>(() => { try { const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null'); return saved && typeof saved.operationId === 'string' && typeof saved.name === 'string' && typeof saved.expiresAt === 'string' && Array.isArray(saved.teacherIds) ? saved : null; } catch { return null; } });
  const [name, setName] = useState(original?.name ?? '');
  const [expiresAt, setExpiresAt] = useState(original ? localDateTime(original.expiresAt).replace(' ', 'T') : '');
  const [teachers, setTeachers] = useState<TeachingTeacher[]>([]);
  const [teacherQuery, setTeacherQuery] = useState('');
  const [candidates, setCandidates] = useState<TeachingTeacher[]>([]);
  const [candidateError, setCandidateError] = useState<string | null>(null);
  const [candidateLoading, setCandidateLoading] = useState(false);
  const [candidateAttempt, setCandidateAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [submitted, setSubmitted] = useState<ClassCreateRequest | null>(original);
  const request = useRef<AbortController | null>(null);
  const running = useRef(false);
  const completed = useRef(false);
  useEffect(() => () => request.current?.abort(), []);
  const leave = useUnsavedChanges({ when: () => !submitted && !completed.current && Boolean(name || expiresAt || teachers.length), onClose, pending });
  useEffect(() => {
    if (submitted || candidates.some(item => item.id === teacherQuery)) return;
    const controller = new AbortController();
    setCandidateLoading(true);
    const timer = setTimeout(() => { setCandidateError(null); void fetchTeachingCreateTeacherCandidates(resolveAdminApiBaseUrl(), token, teacherQuery, { workspaceId, signal: controller.signal })
      .then(rows => { if (!controller.signal.aborted) setCandidates(rows.filter(item => item.id !== actorId || mustChooseTeacher)); })
      .catch(failure => { if (!controller.signal.aborted) { setCandidates([]); setCandidateError(failure instanceof Error ? failure.message : '老师候选加载失败。'); } })
      .finally(() => { if (!controller.signal.aborted) setCandidateLoading(false); }); }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [token, workspaceId, teacherQuery, actorId, mustChooseTeacher, submitted, candidateAttempt]);
  const selected = candidates.find(item => item.id === teacherQuery);
  const expiry = parseLocalDate(expiresAt);
  async function create() {
    if (running.current || !writable || !expiry) return;
    const input = submitted ?? { name: name.trim(), expiresAt: expiry.toISOString(), teacherIds: teachers.map(item => item.id), operationId: crypto.randomUUID() };
    if (!submitted && (!input.name || expiry.getTime() <= Date.now() || mustChooseTeacher && !input.teacherIds.length)) return;
    try { sessionStorage.setItem(storageKey, JSON.stringify(input)); } catch { setError('无法保存本次创建记录，请检查浏览器存储后重试。'); return; }
    setSubmitted(input); running.current = true; setPending(true); setError(null);
    const controller = new AbortController(); request.current = controller;
    try {
      const row = await createTeachingClass(resolveAdminApiBaseUrl(), token, input.name, input.expiresAt, { workspaceId, signal: controller.signal, teacherIds: input.teacherIds, operationId: input.operationId });
      if (!controller.signal.aborted) { sessionStorage.removeItem(storageKey); completed.current = true; onCreated(row); }
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (failure instanceof AdminApiError && [400, 403, 404, 422].includes(failure.status)) { sessionStorage.removeItem(storageKey); setSubmitted(null); }
        setError(failure instanceof Error ? failure.message : '创建结果未知，请恢复本次请求。');
      }
    } finally { running.current = false; if (!controller.signal.aborted) setPending(false); }
  }
  return <><TeachingConfigSheet title="创建班级" returnFocusId="create-teaching-class" pending={pending} onClose={leave.close} footer={<><Button variant="outline" disabled={pending} onClick={leave.close}>取消</Button><Button disabled={pending || !writable || !submitted && (!name.trim() || !expiry || expiry.getTime() <= Date.now() || mustChooseTeacher && !teachers.length)} onClick={() => void create()}>{pending ? '正在创建…' : submitted ? '恢复本次创建' : '创建班级'}</Button></>}><div className="grid gap-4">
    {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}
    {submitted ? <AdminNotice tone="warning">本次创建已提交，结果待确认。恢复将核验同一次请求，可关闭后重新进入。</AdminNotice> : null}
    <AdminFormField htmlFor="new-class-name" label="班级名称" required><Input id="new-class-name" aria-label="班级名称" maxLength={80} disabled={pending || Boolean(submitted)} value={name} onChange={event => setName(event.target.value)} /></AdminFormField>
    <div className="grid items-start gap-4 sm:grid-cols-2">
      <AdminFormField htmlFor="new-class-expiry" label="到期时间" required><DateTimePicker id="new-class-expiry" aria-label="班级到期时间" disabled={pending || Boolean(submitted)} value={expiresAt} onValueChange={setExpiresAt} /></AdminFormField>
      {!submitted && <div className="grid min-w-0 gap-2"><AdminFormField label={mustChooseTeacher ? '负责及共管老师' : '协作老师（可选）'} required={mustChooseTeacher}>
        <div className="flex min-w-0 gap-2"><Combobox ariaLabel="创建班级协作老师" value={selected ? `${selected.displayName || selected.loginUsername}（${selected.loginUsername}）` : teacherQuery} selectedValue={selected?.id} onValueChange={setTeacherQuery} placeholder="搜索可绑定老师" disabled={pending} options={candidates.filter(item => !teachers.some(teacher => teacher.id === item.id)).map(item => ({ value: item.id, label: `${item.displayName || item.loginUsername}（${item.loginUsername}）` }))} />
          <Button variant="outline" disabled={!selected || pending} onClick={() => { if (selected) { setTeachers(rows => [...rows, selected]); setTeacherQuery(''); } }}>添加</Button>
        </div></AdminFormField>
        {teachers.length > 0 && <ul className="grid gap-2">{teachers.map(teacher => <li key={teacher.id} className="flex items-center justify-between text-sm"><span>{teacher.displayName || teacher.loginUsername}</span><Button variant="ghost" size="sm" onClick={() => setTeachers(rows => rows.filter(item => item.id !== teacher.id))}>移除</Button></li>)}</ul>}
        {candidateError ? <AdminNotice tone="error" actions={<Button size="sm" variant="outline" onClick={() => setCandidateAttempt(value => value + 1)}>重试老师候选</Button>}>{teachingErrorMessage(candidateError, isPlatformAdmin)}</AdminNotice> : candidateLoading ? <ContentActivity label="正在查找老师" /> : null}
      </div>}
    </div>
  </div></TeachingConfigSheet>{leave.confirmation}</>;
}
