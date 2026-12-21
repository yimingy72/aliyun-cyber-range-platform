'use client';

import { AdminRoutePlaceholder, ContentActivity } from '@/components/admin/shared/content-activity';
import dynamic from 'next/dynamic';
import { useCallback, useEffect, useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { TableRow } from '@/components/ui/table';
import type { CloudWorkspaceView } from '@/lib/admin-types';
import { accountDirectoryPrefix, accountQueryKey, readAccountDirectory } from '@/lib/platform-account-directory';
import { deletePlatformAccount, fetchIdentityOperation, fetchPlatformLearnerClasses, fetchPlatformRoles, operationState, type IdentityOperation, type PlatformAccount, type PlatformAccountView } from '@/lib/platform-accounts-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { useAdminScreenCache } from '@/lib/admin-screen-cache';
import { AdminPaginationControls, getPagination, useAdminPageSize } from './admin-pagination';
import type { AccountAction } from './platform-account-detail-dialog';
import { accountClassLabel, accountDisplayUsername, accountStatusLabel, accountTargetLabel } from './platform-account-display';
import { formatAccountTime } from './platform-audit-display';
import { useCloudWorkspace } from './cloud-workspace-provider';
import styles from './platform-accounts-screen.module.css';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminDataTable, AdminDataTableCell, AdminDataTableState, AdminDataTableText, type AdminDataColumn } from './shared/admin-data-table';
import { AdminListToolbar } from './shared/admin-list-toolbar';
import { AdminNotice } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { AdminDialog } from './shared/admin-dialog';
import { TableLoadingState } from './shared/table-loading-state';
import { useAdminData } from './use-admin-data';
import { usePlatformManagement } from './use-platform-management';

const TeachingLearnerAccountDialog = dynamic(() => import('./teaching-learner-account-dialog').then(module => module.TeachingLearnerAccountDialog));
const PlatformAccountCreateDialog = dynamic(() => import('./platform-account-create-dialog').then(module => module.PlatformAccountCreateDialog));
const PlatformAccountEditDialog = dynamic(() => import('./platform-account-edit-dialog').then(module => module.PlatformAccountEditDialog));
const PlatformAccountDetailDialog = dynamic(() => import('./platform-account-detail-dialog').then(module => module.PlatformAccountDetailDialog));
const PlatformAccountBatchDialog = dynamic(() => import('./platform-account-detail-dialog').then(module => module.PlatformAccountBatchDialog));
const IdentityOperationPanel = dynamic(() => import('./identity-operation-panel').then(module => module.IdentityOperationPanel),
  { loading: () => <ContentActivity label="正在打开操作记录" /> });
const AccountPasswordRecord = dynamic(() => import('./account-password-record').then(module => module.AccountPasswordRecord),
  { loading: () => <ContentActivity label="正在打开密码记录" /> });

const selectionColumn: AdminDataColumn = { id: 'selection', label: '选择', priority: 'primary', width: '5.5%', minWidth: '3.75rem' };
const actionColumn: AdminDataColumn = { id: 'actions', label: '操作', priority: 'primary', width: '13%', minWidth: '7.5rem' };
const platformColumns: readonly AdminDataColumn[] = [
  selectionColumn,
  { id: 'name', label: '用户名', priority: 'primary', width: '28%', minWidth: '9rem' },
  { id: 'roles', label: '角色', priority: 'secondary', width: '40.5%', minWidth: '11rem' },
  { id: 'status', label: '状态', priority: 'secondary', width: '13%', minWidth: '7rem' },
  actionColumn,
];
const learnerColumns: readonly AdminDataColumn[] = [
  selectionColumn,
  { id: 'name', label: '用户名', priority: 'primary', width: '23%', minWidth: '8.5rem' },
  { id: 'classes', label: '班级', priority: 'secondary', width: '26.5%', minWidth: '9rem' },
  { id: 'expiresAt', label: '到期时间', priority: 'tertiary', width: '20%', minWidth: '11rem', align: 'left' },
  { id: 'status', label: '状态', priority: 'secondary', width: '12%', minWidth: '6.5rem' },
  actionColumn,
];
const accountViews = [{ value: 'platform', label: '平台用户' }, { value: 'learners', label: '学员用户' }];

export function accountSyncLabel(status?: string) {
  if (!status) return '尚无同步记录';
  if (['synced', 'completed', 'succeeded', 'success'].includes(status)) return '身份已同步';
  if (['failed', 'error'].includes(status)) return '身份同步失败';
  if (['pending_verification', 'needs_verification', 'unconfirmed', 'reconcile_required'].includes(status)) return '身份待核验';
  return '身份同步中';
}

export function PlatformAccountsScreen({ initialQuery, routeReady = true }: { initialQuery?: string; routeReady?: boolean } = {}) {
  const context = usePlatformManagement();
  const workspace = useCloudWorkspace()?.workspace ?? null;
  const workspaceId = workspace?.id ?? null;
  const previousWorkspace = useRef<string | null | undefined>(undefined);
  const workspaceChanged = previousWorkspace.current !== undefined && previousWorkspace.current !== workspaceId;
  useEffect(() => { if (context.ready) previousWorkspace.current = workspaceId; }, [context.ready, workspaceId]);
  return <PlatformAccountsContent key={`${context.source}:${workspaceId ?? ''}`} context={context} workspace={workspace}
    queryString={workspaceChanged ? undefined : initialQuery} resetScope={workspaceChanged} routeReady={routeReady} />;
}
function PlatformAccountsContent({ context, queryString, workspace, resetScope, routeReady }: {
  context: ReturnType<typeof usePlatformManagement>; queryString?: string; workspace: CloudWorkspaceView | null; resetScope: boolean; routeReady: boolean;
}) {
  const workspaceId = workspace?.id;
  const screenCache = useAdminScreenCache();
  const [initialQuery] = useState(() => new URLSearchParams(queryString ?? (typeof window === 'undefined' ? '' : window.location.search)));
  const [view, setView] = useState<PlatformAccountView>(() => initialQuery.get('view') === 'learners'
    || !initialQuery.has('view') && initialQuery.get('lifecycle') === 'class_managed' ? 'learners' : 'platform');
  const [search, setSearch] = useState(initialQuery.get('search') ?? '');
  const [status, setStatus] = useState(initialQuery.get('status') ?? '');
  const [roleKey, setRoleKey] = useState(() => initialQuery.get('roleKey') === 'learner' ? '' : initialQuery.get('roleKey') ?? '');
  const [classId, setClassId] = useState(() => resetScope ? '' : initialQuery.get('classId') ?? '');
  const [page, setPage] = useState(() => resetScope ? 1 : Math.max(1, Math.min(100000, Math.floor(Number(initialQuery.get('page')) || 1))));
  const { pageSize, setPageSize } = useAdminPageSize(Number(initialQuery.get('pageSize')));
  useEffect(() => { const saved = Number(initialQuery.get('pageSize')); if ([20, 50, 100].includes(saved)) setPageSize(saved); }, [initialQuery, setPageSize]);
  const learnerView = view === 'learners';
  const activeRoleKey = learnerView ? undefined : roleKey;
  const activeClassId = learnerView ? classId || undefined : undefined;
  const queryKey = accountQueryKey({ view, search, status, roleKey: activeRoleKey, classId: activeClassId, workspaceId, page, pageSize });
  const loader = useCallback((base: string, token: string, signal: AbortSignal) =>
    readAccountDirectory(base, token, { view, search, status, roleKey: activeRoleKey, classId: activeClassId, workspaceId, page, pageSize }, signal),
  [view, search, status, activeRoleKey, activeClassId, workspaceId, page, pageSize]);
  const directorySnapshot = !learnerView && page === 1 && !search && !status && !activeRoleKey
    ? `${accountDirectoryPrefix}${pageSize}` : undefined;
  const { data: loaded, error, reload } = useAdminData(loader, context.isPlatformAdmin, directorySnapshot);
  const data = loaded?.queryKey === queryKey ? loaded : null;
  useEffect(() => {
    if (data && !data.items.length && page > 1) setPage(Math.max(1, Math.ceil(data.total / pageSize)));
  }, [data, page, pageSize]);
  const catalogLoader = useCallback(fetchPlatformRoles, []);
  const catalog = useAdminData(catalogLoader, context.isPlatformAdmin);
  const loadClasses = useCallback(async (base: string, token: string, signal: AbortSignal) => {
    if (!workspaceId) return [];
    const rows = await fetchPlatformLearnerClasses(base, token, workspaceId, signal);
    const names = new Set<string>();
    const repeated = new Set<string>();
    for (const row of rows) {
      if (names.has(row.name)) repeated.add(row.name);
      names.add(row.name);
    }
    return rows.map(row => ({ id: row.id, label: repeated.has(row.name) ? `${row.name}（${row.code}）` : row.name }));
  }, [workspaceId]);
  const [classFilterOpened, setClassFilterOpened] = useState(false);
  const classes = useAdminData(loadClasses, context.isPlatformAdmin && learnerView && Boolean(workspaceId) && (classFilterOpened || Boolean(activeClassId)));
  const [learnerAction, setLearnerAction] = useState<{ kind: 'viewPassword' | 'delete'; account: PlatformAccount } | null>(null);
  const [selected, setSelected] = useState<PlatformAccount[]>([]);
  const [detail, setDetail] = useState<{ id: string; action?: AccountAction; returnFocusId?: string } | null>(() => {
    const id = resetScope ? null : initialQuery.get('account');
    return id ? { id } : null;
  });
  const [editingAccount, setEditingAccount] = useState<{ id: string; username: string; returnFocusId: string } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; username: string; returnFocusId: string } | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteRequest = useRef<AbortController | null>(null);
  useEffect(() => () => deleteRequest.current?.abort(), []);
  const [showOperations, setShowOperations] = useState(false);
  const [passwordOperationId, setPasswordOperationId] = useState<string | null>(null);
  const [createMode, setCreateMode] = useState<'create' | 'adopt' | null>(null);
  const [batch, setBatch] = useState<'active' | 'disabled' | 'grant' | null>(null);
  useEffect(() => {
    if (error || !context.writable) { setSelected([]); setBatch(null); setLearnerAction(null); setEditingAccount(null); setDeleteTarget(null); }
    if (!context.writable || !context.session.token) setCreateMode(null);
  }, [error, context.writable, context.session.token]);
  const [operations, setOperations] = useState<IdentityOperation[]>([]);
  const [unresolved, setUnresolved] = useState<string[]>([]);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookupBusy, setLookupBusy] = useState(false);
  const lookupRequest = useRef<AbortController | null>(null);
  useEffect(() => () => lookupRequest.current?.abort(), []);
  const [notice, setNotice] = useState<string | null>(null);
  const token = context.session.token;
  function refreshDirectory() {
    screenCache?.invalidate(resolveAdminApiBaseUrl(), token, accountDirectoryPrefix);
    return reload();
  }
  const canCreate = context.writable && Boolean(token && catalog.data) && !learnerView;
  const query = new URLSearchParams();
  Object.entries({ view: learnerView ? view : '', search, status, roleKey: activeRoleKey, classId: activeClassId, page: String(page), pageSize: String(pageSize) }).forEach(([key, value]) => { if (value) query.set(key, value); });
  const returnTo = `/admin/workbench/accounts?${query}`;
  useEffect(() => {
    if (!routeReady || window.location.pathname !== '/admin/workbench/accounts') return;
    const createRequested = new URLSearchParams(window.location.search).get('action') === 'create';
    if (createRequested && (!context.ready || context.writable && token && !catalog.data)) return;
    window.history.replaceState(window.history.state, '', returnTo);
    if (createRequested && canCreate && !resetScope) setCreateMode('create');
  }, [queryString, routeReady, returnTo, context.ready, context.writable, token, catalog.data, canCreate, resetScope]);
  const legacyOperationStorage = `platform-account-operations:${context.profile?.id ?? ''}`;
  const operationStorage = `${legacyOperationStorage}${workspaceId ? `:${workspaceId}` : ''}`;
  useEffect(() => {
    if (!token || !context.isPlatformAdmin) return;
    const controller = new AbortController();
    const storedIds = (key: string) => {
      try {
        const saved: unknown = JSON.parse(window.sessionStorage.getItem(key) ?? '[]');
        return Array.isArray(saved) ? saved.filter((item): item is string => typeof item === 'string').slice(0, 10) : [];
      } catch { return []; }
    };
    const ids = storedIds(operationStorage);
    const legacyIds = operationStorage === legacyOperationStorage ? [] : storedIds(legacyOperationStorage);
    setUnresolved(ids);
    void Promise.allSettled([...new Set([...ids, ...legacyIds])].map(id => fetchIdentityOperation(resolveAdminApiBaseUrl(), token, id, controller.signal))).then(results => {
      if (!controller.signal.aborted) {
        const restored = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
        setOperations(current => [...current, ...restored.filter(item => !current.some(own => own.id === item.id))]);
        setUnresolved(current => current.filter(id => !restored.some(item => item.id === id)));
      }
    });
    return () => controller.abort();
  }, [legacyOperationStorage, operationStorage, token, context.isPlatformAdmin]);
  if (!context.ready) return <AdminRoutePlaceholder />;
  if (!context.isPlatformAdmin) return <AdminNotice tone="error">当前账号无权管理平台用户。</AdminNotice>;
  const listLabel = learnerView ? '学员用户' : '平台用户';
  const hasFilters = Boolean(search || status || activeRoleKey || activeClassId);
  const enableTargets = selected.filter(account => account.status === 'disabled' && account.canChangeStatus !== false);
  const disableTargets = selected.filter(account => account.status === 'active' && account.canChangeStatus !== false);
  function resetSelection() { setSelected([]); setBatch(null); setDetail(null); setEditingAccount(null); setDeleteTarget(null); setDeleteError(null); }
  async function confirmDeletePlatformAccount() {
    if (!deleteTarget || !token || deleteBusy) return;
    const controller = new AbortController();
    deleteRequest.current = controller;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await deletePlatformAccount(resolveAdminApiBaseUrl(), token, deleteTarget.id, controller.signal);
      if (!controller.signal.aborted) {
        const deletedName = deleteTarget.username;
        setDeleteTarget(null);
        setSelected(current => current.filter(item => item.id !== deleteTarget.id));
        setNotice(`已删除账号「${deletedName}」。`);
        void refreshDirectory();
        void catalog.reload();
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        setDeleteError(failure instanceof Error ? failure.message : '删除账号失败，请重试。');
      }
    } finally {
      if (deleteRequest.current === controller) deleteRequest.current = null;
      if (!controller.signal.aborted) setDeleteBusy(false);
    }
  }
  const changeFilter = (setter: (value: string) => void) => (value: string) => { setter(value === 'all' ? '' : value); setPage(1); resetSelection(); };
  function changeView(next: string) {
    setView(next === 'learners' ? 'learners' : 'platform');
    setClassFilterOpened(false);
    setPage(1);
    resetSelection();
    setCreateMode(null);
    setLearnerAction(null);
  }
  function updateOperation(operation: IdentityOperation) {
    setUnresolved(current => current.filter(id => id !== operation.id));
    setOperations(current => current.some(item => item.id === operation.id) ? current.map(item => item.id === operation.id ? operation : item) : [operation, ...current]);
    if (operationState(operation).tone === 'success') void refreshDirectory();
    rememberOperation(operation.id, false);
  }
  function rememberOperation(id: string, pending = true) {
    if (pending) setUnresolved(current => current.includes(id) ? current : [id, ...current]);
    try {
      const saved: unknown = JSON.parse(window.sessionStorage.getItem(operationStorage) ?? '[]');
      const ids = Array.isArray(saved) ? saved.filter((item): item is string => typeof item === 'string') : [];
      window.sessionStorage.setItem(operationStorage, JSON.stringify([id, ...ids.filter(item => item !== id)].slice(0, 10)));
    } catch { /* A blocked browser store does not stop account operations. */ }
  }
  async function lookupOperations() {
    if (!token || lookupBusy) return;
    const controller = new AbortController(); lookupRequest.current = controller;
    setLookupBusy(true); setLookupError(null);
    const results = await Promise.allSettled(unresolved.map(id => fetchIdentityOperation(resolveAdminApiBaseUrl(), token, id, controller.signal)));
    if (controller.signal.aborted) return;
    results.forEach(result => { if (result.status === 'fulfilled') updateOperation(result.value); });
    if (results.some(result => result.status === 'rejected')) setLookupError('部分开通结果仍未确认，请稍后查询原操作。');
    setLookupBusy(false);
  }
  return <div className={`admin-screen admin-pagination-screen ${styles.screen}`} data-account-view={view}><section className="admin-workbench-surface admin-pagination-surface">
    <AdminPageHeader title="平台用户" action={<>
      {operations.length + unresolved.length ? <Button id="account-operation-history" size="sm" variant="outline" onClick={() => setShowOperations(true)}>账号操作记录（{operations.length + unresolved.length}）</Button> : null}
      {!learnerView ? <><Button id="account-adopt" variant="outline" disabled={!canCreate} onClick={() => setCreateMode('adopt')}>纳管已有身份</Button>
        <Button id="account-create" disabled={!canCreate} onClick={() => setCreateMode('create')}>创建账号</Button></> : null}
    </>} />
    <AdminActionNotice message={notice} onDismiss={() => setNotice(null)} />
    {!context.writable ? <AdminNotice className="mt-3" tone="info">当前环境仅供查看，尚未开放账号与角色修改。</AdminNotice> : null}
    {catalog.error ? <AdminNotice className="mt-3" tone="error" actions={<Button size="sm" variant="outline" onClick={() => void catalog.reload()}>重试配置</Button>}>{catalog.error}</AdminNotice> : null}
    {learnerView && classes.error ? <AdminNotice tone="error" actions={<Button size="sm" variant="outline" onClick={() => void classes.reload()}>重试班级列表</Button>}>{classes.error}</AdminNotice> : null}
    <AdminListToolbar views={accountViews} activeView={view} onViewChange={changeView} filtersAtStart
      debounceSearch searchLabel="搜索用户" searchPlaceholder="用户名或姓名" searchValue={search} onSearchChange={changeFilter(setSearch)}
      searchControls={<>
        <Select value={status || 'all'} onValueChange={changeFilter(setStatus)}>
          <SelectTrigger aria-label="筛选账号状态"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="all">所有状态</SelectItem><SelectItem value="active">{learnerView ? '有效' : '启用'}</SelectItem><SelectItem value="disabled">{learnerView ? '已停用' : '停用'}</SelectItem></SelectContent>
        </Select>
        {!learnerView ? <Select value={roleKey || 'all'} onValueChange={changeFilter(setRoleKey)}>
          <SelectTrigger aria-label="筛选角色" title={catalog.data?.find(role => role.key === roleKey)?.name}><SelectValue placeholder="所有角色" /></SelectTrigger>
          <SelectContent position="popper" className={styles.options}><SelectItem value="all">所有角色</SelectItem>{catalog.data?.filter(role => role.key !== 'learner').map(role => <SelectItem key={role.key} value={role.key}>{role.name}</SelectItem>)}</SelectContent>
        </Select> : <Select value={classId || 'all'} onOpenChange={open => { if (open) setClassFilterOpened(true); }}
          onValueChange={changeFilter(setClassId)} disabled={!workspaceId}>
          <SelectTrigger aria-label="筛选班级" title={classes.data?.find(row => row.id === classId)?.label}><SelectValue placeholder="所有班级" /></SelectTrigger>
          <SelectContent position="popper" className={styles.options}><SelectItem value="all">所有班级</SelectItem>
            {!classId && !classes.data && !classes.error ? <SelectItem value="loading" textValue="正在读取班级" disabled><ContentActivity label="正在读取班级" /></SelectItem> : null}
            {classId && !classes.data?.some(row => row.id === classId) ? <SelectItem value={classId} disabled>{classes.data ? '所选班级不可用' : <ContentActivity label="正在读取班级" />}</SelectItem> : null}
            {classes.data?.map(row => <SelectItem key={row.id} value={row.id} textValue={row.label}>{row.label}</SelectItem>)}
          </SelectContent>
        </Select>}
      </>}>
      {selected.length ? <div className="mb-3 flex min-h-8 flex-none flex-wrap items-center gap-2" role="group" aria-label="用户批量操作"><span className="mr-2 text-xs text-muted-foreground">已选择 {selected.length} 个账号</span>
        <Button size="sm" variant="outline" disabled={!enableTargets.length} onClick={() => setBatch('active')}>批量启用</Button>
        <Button size="sm" variant="outline" disabled={!disableTargets.length} onClick={() => setBatch('disabled')}>批量停用</Button>
        {!learnerView ? <Button size="sm" variant="outline" onClick={() => setBatch('grant')}>批量授予角色</Button> : null}
        <Button size="sm" variant="outline" onClick={() => setSelected([])}>清除选择</Button>
      </div> : null}
      <AdminPaginatedList footer={<AdminPaginationControls label={`${listLabel}分页`} pageSize={pageSize} pagination={getPagination(data?.total ?? 0, page, pageSize)}
        isTotalKnown={Boolean(data) && !error} isPending={!data && !error} onPageSelect={value => { setPage(value); resetSelection(); }}
        onPageSizeChange={value => { setPageSize(value); setPage(1); resetSelection(); }} />}>
        <AdminDataTable label={`${listLabel}列表`} columns={learnerView ? learnerColumns : platformColumns}>{(tableColumns, visible) => error ? <AdminDataTableState columns={tableColumns} title={`${listLabel}加载失败`} description={error} variant="error" onRetry={() => void reload()} />
          : !data ? <TableLoadingState columnCount={tableColumns.length} label={`正在加载${listLabel}`} rowCount={5} />
            : data.items.length ? data.items.map(account => {
              const checked = selected.some(item => item.id === account.id);
              const username = accountDisplayUsername(account);
              const currentClass = account.classes.find(item => item.id === account.learnerLogin?.classId);
              const affiliation = learnerView ? accountClassLabel(account)
                : [...new Set(account.assignments.filter(item => item.status === 'active').map(item => item.role.name))].join('、') || '—';
              const state = accountStatusLabel(account);
              const sync = state !== '待核验' && account.sync && !['synced', 'completed', 'succeeded', 'success'].includes(account.sync.status)
                ? accountSyncLabel(account.sync.status) : null;
              const canEdit = context.writable && Boolean(catalog.data) && state !== '待核验';
              const canChangeIdentity = canEdit && account.id !== context.profile?.id;
              const target = accountTargetLabel(account);
              const nameId = `account-name-${account.id}`;
              const editId = `account-edit-${account.id}`;
              const moreId = `account-more-${account.id}`;
              const statusAction = account.status === 'active' ? 'disabled' : 'active';
              const canChangeStatus = canChangeIdentity && account.canChangeStatus !== false;
              const openDetail = (returnFocusId: string, action?: AccountAction) => setDetail({ id: account.id, action, returnFocusId });
              return <TableRow key={account.id} data-state={checked ? 'selected' : undefined}>{visible.map(column => <AdminDataTableCell key={column.id} column={column}>
                {column.id === 'selection' ? <Checkbox aria-label={`选择账号 ${target}`} disabled={!canChangeIdentity} checked={checked} onCheckedChange={value => setSelected(current => value === true ? [...current, account] : current.filter(item => item.id !== account.id))} /> : null}
                {column.id === 'name' && <>
                  {learnerView ? <span className="block font-semibold whitespace-normal [overflow-wrap:anywhere]">{username}</span>
                    : <AdminDataTableText asChild><button id={nameId} type="button" className="max-w-full text-left font-semibold underline-offset-4 hover:underline" onClick={() => openDetail(nameId)}>{username}</button></AdminDataTableText>}
                  {!visible.some(item => item.id === 'status') && <div className="text-xs font-normal whitespace-normal text-muted-foreground [overflow-wrap:anywhere]">
                    {state}{sync && ` · ${sync}`} · {affiliation}
                  </div>}
                  {learnerView && !visible.some(item => item.id === 'expiresAt') && <div className="text-xs font-normal whitespace-normal text-muted-foreground">到期 {formatAccountTime(currentClass?.expiresAt)}</div>}
                </>}
                {column.id === 'roles' || column.id === 'classes' ? <AdminDataTableText>{affiliation}</AdminDataTableText> : null}
                {column.id === 'expiresAt' ? <span className="font-mono text-xs tabular-nums">{currentClass?.expiresAt ? formatAccountTime(currentClass.expiresAt) : '—'}</span> : null}
                {column.id === 'status' ? <div className="flex flex-col items-start gap-1.5"><span className={`admin-pill admin-pill-${state === '有效' || state === '启用' ? 'success' : state === '待核验' ? 'warning' : 'neutral'}`}>{state}</span>
                  {sync && <span className="text-xs text-muted-foreground">{sync}</span>}</div> : null}
                {column.id === 'actions' ? <div className="flex items-center gap-2">
                  {learnerView ? <Button id={`account-delete-${account.id}`} size="sm" variant="outline" disabled={!context.writable || workspace?.isReadOnly || !account.learnerActions?.delete}
                    aria-label={`删除 ${target}`} onClick={() => setLearnerAction({ kind: 'delete', account })}>删除</Button>
                    : <Button id={editId} size="sm" variant="outline" disabled={!canEdit} aria-label={`编辑 ${username}`} onClick={() => { setDetail(null); setEditingAccount({ id: account.id, username, returnFocusId: editId }); }}>编辑</Button>}
                  <DropdownMenu><DropdownMenuTrigger asChild><Button id={moreId} size="icon-sm" variant="outline" aria-label={`${target} 更多操作`}><MoreHorizontal aria-hidden="true" /></Button></DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {learnerView ? <>
                        <DropdownMenuItem disabled={!context.writable || !account.learnerActions?.viewPassword} onSelect={() => setLearnerAction({ kind: 'viewPassword', account })}>查看密码</DropdownMenuItem>
                        <DropdownMenuItem disabled={!canEdit} onSelect={() => openDetail(moreId, 'edit')}>编辑</DropdownMenuItem>
                      </> : <DropdownMenuItem onSelect={() => openDetail(moreId)}>用户详情</DropdownMenuItem>}
                      <DropdownMenuItem disabled={!canChangeIdentity || Boolean(account.accessIssue) || state !== '有效' && state !== '启用'} onSelect={() => openDetail(moreId, 'password')}>重置密码</DropdownMenuItem>
                      <DropdownMenuItem disabled={!canChangeStatus} onSelect={() => openDetail(moreId, statusAction)}>{statusAction === 'disabled' ? '停用账号' : '启用账号'}</DropdownMenuItem>
                      {!learnerView ? <DropdownMenuItem variant="destructive" disabled={!canChangeIdentity} onSelect={() => { setDeleteError(null); setDeleteTarget({ id: account.id, username, returnFocusId: moreId }); }}>删除</DropdownMenuItem> : null}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div> : null}
              </AdminDataTableCell>)}</TableRow>;
            }) : <AdminDataTableState columns={tableColumns} title={hasFilters ? `没有匹配的${listLabel}` : `暂无${listLabel}`}
              description={hasFilters ? '调整搜索或筛选条件。' : undefined} variant="empty" />}</AdminDataTable>
      </AdminPaginatedList>
    </AdminListToolbar>
    {learnerView && learnerAction && token && workspaceId && context.writable && (learnerAction.kind === 'viewPassword'
      ? <AdminDialog open size="standard" title="查看密码" returnFocusId={`account-more-${learnerAction.account.id}`}
          onOpenChange={open => { if (!open) setLearnerAction(null); }}
          footer={<Button type="button" variant="outline" onClick={() => setLearnerAction(null)}>关闭</Button>}>
          <AccountPasswordRecord automatic hideHeaderClose kind="learner" id={learnerAction.account.id} token={token} workspaceId={workspaceId} onClose={() => setLearnerAction(null)} />
        </AdminDialog>
      : <TeachingLearnerAccountDialog action="delete" actorId={context.profile!.id} token={token} workspaceId={workspaceId} isPlatformAdmin
          learner={{ id: learnerAction.account.id, username: accountDisplayUsername(learnerAction.account),
            classes: learnerAction.account.classes.filter(row => row.id === learnerAction.account.learnerLogin?.classId).map(({ id, name }) => ({ id, name })) }}
          returnFocusId={`account-delete-${learnerAction.account.id}`} onClose={() => setLearnerAction(null)}
          onRevoked={() => { setLearnerAction(null); void reload(); }}
          onChanged={() => { resetSelection(); void refreshDirectory(); }} />)}
    {createMode && canCreate && token && catalog.data ? <PlatformAccountCreateDialog mode={createMode} token={token} roles={catalog.data} workspace={workspace}
      returnFocusId={createMode === 'create' ? 'account-create' : 'account-adopt'} onIntent={rememberOperation} onClose={() => setCreateMode(null)} onSubmitted={operation => {
        setCreateMode(null); setPasswordOperationId(operation.id); updateOperation(operation); setShowOperations(true);
        setNotice(operationState(operation).tone === 'success' ? '账号操作已完成，可查看或复制平台保存的密码。' : '账号操作已受理，可在进度中继续核验。');
      }} /> : null}
    {showOperations && token ? <AdminDialog open title="账号操作记录" size="wide" returnFocusId="account-operation-history" onOpenChange={open => { if (!open) { setShowOperations(false); setPasswordOperationId(null); } }} footer={<Button variant="outline" onClick={() => { setShowOperations(false); setPasswordOperationId(null); }}>关闭</Button>}>
      <div className="grid gap-4">{unresolved.length ? <AdminNotice tone="warning" actions={<Button size="sm" variant="outline" disabled={lookupBusy} onClick={() => void lookupOperations()}>查询原开通结果</Button>}>有 {unresolved.length} 项开通结果需要核对。{lookupError ?? '可关闭此窗口，稍后继续查询。'}</AdminNotice> : null}{operations.map(operation => <section className="grid gap-2" key={operation.id}>{operation.userId && operationState(operation).tone === 'success' ? <Button size="sm" variant="outline" onClick={() => { setShowOperations(false); setPasswordOperationId(null); setDetail({ id: operation.userId!, returnFocusId: 'account-operation-history' }); }}>进入用户详情</Button> : null}<IdentityOperationPanel automaticPassword={operation.id === passwordOperationId} operation={operation} token={token} writable={context.writable} onUpdate={updateOperation} onNotice={setNotice} /></section>)}</div>
    </AdminDialog> : null}
    {editingAccount && token && context.writable && catalog.data ? <PlatformAccountEditDialog
      key={editingAccount.id}
      id={editingAccount.id}
      initialUsername={editingAccount.username}
      actorId={context.profile!.id}
      token={token}
      roles={catalog.data}
      scope={{ view: 'directory', workspaceId }}
      returnFocusId={editingAccount.returnFocusId}
      onClose={() => setEditingAccount(null)}
      onSaved={message => {
        const editedId = editingAccount.id;
        setEditingAccount(null);
        setNotice(message);
        void refreshDirectory();
        void catalog.reload();
        if (editedId === context.profile?.id) context.refreshAccess?.();
      }}
    /> : null}
    {deleteTarget && token && context.writable ? <AdminDialog
      open
      size="compact"
      title="删除用户"
      pending={deleteBusy}
      returnFocusId={deleteTarget.returnFocusId}
      onOpenChange={open => { if (!open) { setDeleteTarget(null); setDeleteError(null); } }}
      footer={<>
        <Button type="button" variant="outline" disabled={deleteBusy} onClick={() => { setDeleteTarget(null); setDeleteError(null); }}>取消</Button>
        <Button type="button" variant="destructive" disabled={deleteBusy} onClick={() => void confirmDeletePlatformAccount()}>{deleteBusy ? '正在删除…' : '确认删除'}</Button>
      </>}
    >
      <div className="grid gap-3">
        <p className="text-sm">确认删除账号 <span className="font-semibold">{deleteTarget.username}</span>？</p>
        {deleteError ? <AdminNotice tone="error">{deleteError}</AdminNotice> : null}
      </div>
    </AdminDialog> : null}
    {detail && token ? <PlatformAccountDetailDialog key={`${detail.id}:${detail.action ?? ''}`} id={detail.id} scope={{ view: 'directory', workspaceId }} initialAction={detail.action}
      returnFocusId={detail.returnFocusId} actorId={context.profile!.id} token={token} writable={context.writable && Boolean(catalog.data)} roles={catalog.data ?? []}
      onClose={() => setDetail(null)} onChanged={() => { void refreshDirectory(); if (detail.id === context.profile?.id) context.refreshAccess?.(); }} onNotice={setNotice} /> : null}
    {batch && token && catalog.data ? <PlatformAccountBatchDialog action={batch} actorId={context.profile!.id}
      accounts={batch === 'active' ? enableTargets : batch === 'disabled' ? disableTargets : selected} roles={catalog.data} token={token}
      onClose={() => { setSelected([]); setBatch(null); void refreshDirectory(); void catalog.reload(); }} onNotice={setNotice} /> : null}
  </section></div>;
}
