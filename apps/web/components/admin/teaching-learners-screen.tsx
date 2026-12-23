'use client';

import { useAdminRouter } from './shared/admin-route-link';
import dynamic from 'next/dynamic';
import { MoreHorizontal, Search } from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { teachingClassHref, teachingReturnPath } from '@/lib/platform-management-navigation';
import { useAdminData } from './use-admin-data';
import { useTeachingClassCatalog } from './use-teaching-class-catalog';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AdminApiError } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { TableCell, TableRow } from '@/components/ui/table';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminNotice, type AdminNoticeTone } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminDataTable, AdminDataTableCell, AdminDataTableState, type AdminDataColumn } from './shared/admin-data-table';
import { TableLoadingState } from './shared/table-loading-state';
import { AdminWorkbenchControls } from './shared/admin-workbench-controls';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { ADMIN_PAGE_SIZE_OPTIONS, AdminPaginationControls, getPagination, useAdminPageSize } from './admin-pagination';
import { AccountPasswordRecord, saveFile } from './account-password-record';
import { AdminDialog } from './shared/admin-dialog';
import { ConfirmActionDialog } from './shared/confirm-action-dialog';
import { TeachingLearnerAccountDialog } from './teaching-learner-account-dialog';
import { canViewTeachingLearnerPassword, TeachingLearnerClassDialog, TeachingLearnerRenameDialog, TeachingLearnerSummaryDialog } from './teaching-learner-detail-dialog';
import { TeachingInlineClassPopover } from './teaching-inline-class-popover';
import { TeachingClassSelect } from './teaching-class-select';
import styles from './teaching-lists.module.css';
import { learnerAccountState, learnerStateLabel, localDateTime } from './teaching-display';
import { teachingErrorMessage, TeachingReadOnlyNotice, useTeachingWorkspaceScope } from './teaching-workspace-scope';
import {
  addLearnerToClass,
  downloadTeachingClassAccounts,
  fetchManagedLearnerPage,
  hasTeachingPermission,
  removeClassLearner,
  type ManagedLearner,
  type TeachingClass,
  type TeachingLearnerAccountAction,
  type TeachingLearnerOperation,
} from '@/lib/teaching-api';

const TeachingPasswordResetDialog = dynamic(() => import('./teaching-password-reset-dialog').then(module => module.TeachingPasswordResetDialog));
const TeachingLearnerCreateDialog = dynamic(() => import('./teaching-learner-create-dialog').then(module => module.TeachingLearnerCreateDialog));
const TeachingLearnerOperationsDialog = dynamic(() => import('./teaching-learner-operations-dialog').then(module => module.TeachingLearnerOperationsDialog));

function learnerColumns(embedded: boolean, canSelect: boolean): readonly AdminDataColumn[] {
  if (embedded) {
    return canSelect ? [
      { id: 'selected', label: '选择', priority: 'primary', width: '5%', minWidth: '2.75rem' },
      { id: 'name', label: '用户名', priority: 'primary', width: '51%', minWidth: '8rem' },
      { id: 'status', label: '状态', priority: 'primary', width: '16%', minWidth: '5.5rem' },
      { id: 'actions', label: '操作', priority: 'primary', width: '28%', minWidth: '9.25rem' },
    ] : [
      { id: 'name', label: '用户名', priority: 'primary', width: '54%', minWidth: '8rem' },
      { id: 'status', label: '状态', priority: 'primary', width: '16%', minWidth: '5.5rem' },
      { id: 'actions', label: '操作', priority: 'primary', width: '30%', minWidth: '9.25rem' },
    ];
  }
  return canSelect ? [
    { id: 'selected', label: '选择', priority: 'primary', width: '4%', minWidth: '2.25rem' },
    { id: 'name', label: '用户名', priority: 'primary', width: '24%', minWidth: '6.5rem' },
    { id: 'classes', label: '所属班级', priority: 'secondary', width: '28%', minWidth: '9.5rem' },
    { id: 'expiresAt', label: '到期时间', priority: 'secondary', width: '18%', minWidth: '10.5rem', align: 'left' },
    { id: 'status', label: '状态', priority: 'primary', width: '10%', minWidth: '4rem' },
    { id: 'actions', label: '操作', priority: 'primary', width: '16%', minWidth: '8rem' },
  ] : [
    { id: 'name', label: '用户名', priority: 'primary', width: '26%', minWidth: '6.5rem' },
    { id: 'classes', label: '所属班级', priority: 'secondary', width: '30%', minWidth: '9.5rem' },
    { id: 'expiresAt', label: '到期时间', priority: 'secondary', width: '18%', minWidth: '10.5rem', align: 'left' },
    { id: 'status', label: '状态', priority: 'primary', width: '10%', minWidth: '4rem' },
    { id: 'actions', label: '操作', priority: 'primary', width: '16%', minWidth: '8rem' },
  ];
}

export function TeachingLearnersScreen({ routeClassId = 'all', embedded = false, embeddedClass, onChanged }: {
  routeClassId?: string;
  embedded?: boolean;
  embeddedClass?: TeachingClass | null;
  onChanged?: () => void;
}) {
  const context = useTeachingWorkspaceScope();
  const pathname = usePathname();
  const params = useSearchParams();
  const previousSource = useRef(context.source);
  const resetFilters = previousSource.current !== context.source;
  useEffect(() => {
    if (!resetFilters) return;
    previousSource.current = context.source;
    const next = new URLSearchParams(params.toString());
    for (const key of embedded ? ['learnerSearch', 'learnerStatus', 'learnerPage'] : ['search', 'status', 'page', 'classId']) next.delete(key);
    window.history.replaceState(null, '', `${pathname}${next.size ? `?${next}` : ''}`);
  }, [resetFilters, context.source, embedded, pathname, params]);
  return <TeachingLearnersCatalog context={context} routeClassId={routeClassId} embedded={embedded} embeddedClass={embeddedClass} onChanged={onChanged} resetFilters={resetFilters} key={context.source} />;
}

type LearnersProps = { context: ReturnType<typeof useTeachingWorkspaceScope>; routeClassId: string; embedded: boolean; embeddedClass?: TeachingClass | null; resetFilters: boolean; onChanged?: () => void };

function TeachingLearnersCatalog(props: LearnersProps) {
  const { scope, workspace, canLoad } = props.context;
  const classCatalog = useTeachingClassCatalog(workspace?.id, scope, canLoad && props.embeddedClass === undefined);
  return <TeachingLearnersContent {...props} classCatalog={classCatalog} key={props.routeClassId} />;
}

function TeachingLearnersContent({ context, routeClassId, embedded, embeddedClass, resetFilters, onChanged, classCatalog }: LearnersProps & {
  classCatalog: ReturnType<typeof useTeachingClassCatalog>;
}) {
  const router = useAdminRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { scope } = context;
  const replaceFilters = useCallback((next: URLSearchParams) => {
    window.history.replaceState(null, '', `${pathname}${next.size ? `?${next}` : ''}`);
  }, [pathname]);
  const searchKey = embedded ? 'learnerSearch' : 'search';
  const statusKey = embedded ? 'learnerStatus' : 'status';
  const pageKey = embedded ? 'learnerPage' : 'page';
  const search = resetFilters ? '' : params.get(searchKey) ?? '';
  const [searchInput, setSearchInput] = useState(search);
  const classFilter = embedded ? routeClassId : resetFilters ? 'all' : params.get('classId') || 'all';
  const statusValue = resetFilters ? 'all' : params.get(statusKey) ?? 'all';
  const statusFilter = ['expired', 'unassigned'].includes(statusValue) ? 'disabled' : ['active', 'disabled'].includes(statusValue) ? statusValue : 'all';
  const rawPage = resetFilters ? 1 : Number(params.get(pageKey));
  const page = Number.isSafeInteger(rawPage) && rawPage > 0 ? rawPage : 1;
  const { pageSize: preferredSize, setPageSize } = useAdminPageSize();
  const pageSize = ADMIN_PAGE_SIZE_OPTIONS.find(size => size === Number(params.get('pageSize'))) ?? preferredSize;
  const returnTo = `${pathname}${params.size ? `?${params.toString()}` : ''}`;
  const filtered = Boolean(search || !embedded && classFilter !== 'all' || statusFilter !== 'all');
  useEffect(() => setSearchInput(search), [search]);
  function updateFilters(values: Record<string, string>, nextPage = 1) {
    const next = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(values)) {
      if (!value || value === 'all') next.delete(key);
      else next.set(key, value);
    }
    if (nextPage === 1) next.delete(pageKey);
    else next.set(pageKey, String(nextPage));
    replaceFilters(next);
  }
  const { session, workspace, profile, canLoad, writableWorkspace, isCurrent, isPlatformAdmin } = context;
  const workspaceId = workspace?.id;
  const loader = useCallback((base: string, token: string, signal: AbortSignal) =>
    fetchManagedLearnerPage(base, token, { workspaceId, scope, signal, page, pageSize,
      classId: classFilter === 'all' ? undefined : classFilter, status: statusFilter === 'all' ? undefined : statusFilter, search }),
  [workspaceId, scope, page, pageSize, classFilter, statusFilter, search]);
  const { data, error, setError, reload: load } = useAdminData(loader, canLoad);
  // Null means a class page is verifying access in parallel with this class-scoped read.
  const awaitingClass = embeddedClass === null;
  useEffect(() => {
    if (awaitingClass || !data || error || data.page !== page || data.pageSize !== pageSize) return;
    const lastPage = getPagination(data.total, page, pageSize).page;
    if (lastPage === page) return;
    const next = new URLSearchParams(params.toString());
    if (lastPage === 1) next.delete(pageKey);
    else next.set(pageKey, String(lastPage));
    replaceFilters(next);
  }, [awaitingClass, data, error, page, pageSize, pageKey, params, replaceFilters]);
  const learners = data?.items ?? [];
  const availableClasses = useMemo(() => embeddedClass ? [embeddedClass] : classCatalog.data, [embeddedClass, classCatalog.data]);
  const classes = availableClasses ?? [];
  useEffect(() => {
    if (awaitingClass || !data || !availableClasses) return;
    const now = Date.now();
    const deadlines = [
      ...data.items.map(learner => learner.expiresAt),
      ...availableClasses.filter(row => classFilter === 'all' || row.id === classFilter).map(row => row.expiresAt),
    ];
    const next = deadlines.reduce((earliest, value) => {
      const time = value ? Date.parse(value) : NaN;
      return time > now && time < earliest ? time : earliest;
    }, Infinity);
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => { void load(); }, Math.min(next - now + 1, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [awaitingClass, data, availableClasses, classFilter, load]);
  const listError = error ?? classCatalog.error;
  const [selected, setSelected] = useState<ManagedLearner[]>([]);
  const [selectionOpen, setSelectionOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<{ message: string; items?: { userId: string; message: string }[] } | null>(null);
  const exportRequest = useRef<AbortController | null>(null);
  const [resetOpen, setResetOpen] = useState(false);
  useEffect(() => {
    setSelected([]);
    setSelectionOpen(false);
    setExportError(null);
  }, [classFilter, statusFilter, search]);
  useEffect(() => {
    if (!data) return;
    setSelected(current => current.length ? current.map(item => data.items.find(row => row.id === item.id) ?? item) : current);
  }, [data]);
  const [createOpen, setCreateOpen] = useState(false);
  useEffect(() => setCreateOpen(false), [classFilter]);
  const [detailTarget, setDetailTarget] = useState<{ learner: ManagedLearner; returnFocusId: string } | null>(null);
  const [passwordTarget, setPasswordTarget] = useState<{ learner: ManagedLearner; returnFocusId: string } | null>(null);
  const [renameTarget, setRenameTarget] = useState<{ learner: ManagedLearner; returnFocusId: string } | null>(null);
  const [classTarget, setClassTarget] = useState<{ learner: ManagedLearner; returnFocusId: string } | null>(null);
  const transferClassCatalog = useTeachingClassCatalog(workspaceId, scope, canLoad && embeddedClass !== undefined && Boolean(classTarget));
  const transferClasses = useMemo(() => {
    if (embeddedClass === undefined) return classes;
    if (transferClassCatalog.data) return transferClassCatalog.data;
    return embeddedClass ? [embeddedClass] : [];
  }, [embeddedClass, classes, transferClassCatalog.data]);
  const transferClassesLoading = Boolean(embeddedClass !== undefined && classTarget && !transferClassCatalog.data && !transferClassCatalog.error);
  const [removeTarget, setRemoveTarget] = useState<{ learner: ManagedLearner; classRow: TeachingClass; returnFocusId: string } | null>(null);
  const [removing, setRemoving] = useState(false);
  const [operationsTarget, setOperationsTarget] = useState<ManagedLearner | null>(null);
  const [historyBatchId, setHistoryBatchId] = useState<string | null>(null);
  const [historyOperation, setHistoryOperation] = useState<TeachingLearnerOperation | null>(null);
  const [accountTarget, setAccountTarget] = useState<{ learner: ManagedLearner; action: TeachingLearnerAccountAction; returnFocusId?: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [noticeTone, setNoticeTone] = useState<AdminNoticeTone>('success');
  const alive = useRef(true);
  const removeRequest = useRef<AbortController | null>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; removeRequest.current?.abort(); }; }, []);
  const active = () => alive.current && isCurrent();
  const writableClasses = classes.filter(classRow => classRow.cloudWorkspaceId === workspaceId
    && hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, classRow.id)
    && hasTeachingPermission(profile, 'iam.user.create_learner', workspaceId, classRow.id));
  const manageableActiveClasses = classes.filter(row => row.cloudWorkspaceId === workspaceId
    && row.expiresAt && Date.parse(row.expiresAt) > Date.now()
    && hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, row.id));
  const creatableClasses = writableClasses.filter(row => row.lifecycleVersion !== undefined && row.expiresAt && Date.parse(row.expiresAt) > Date.now());
  const canManageAnyClass = writableWorkspace && (hasTeachingPermission(profile, 'teaching.class.manage', workspaceId)
    || classes.some(row => row.cloudWorkspaceId === workspaceId && hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, row.id)));

  async function refreshMembership() {
    await Promise.all([load(), classCatalog.reload(), ...(embeddedClass !== undefined && transferClassCatalog.data ? [transferClassCatalog.reload()] : [])]);
    if (active()) onChanged?.();
  }

  async function addLearnerClassInline(learner: ManagedLearner, targetClassId: string) {
    if (!session.token || !workspaceId) return;
    await addLearnerToClass(resolveAdminApiBaseUrl(), session.token, targetClassId, learner.id, { workspaceId });
    await refreshMembership();
    if (active()) {
      const targetName = classes.find(row => row.id === targetClassId)?.name;
      setNoticeTone('success');
      setNotice(targetName ? `已将“${learner.username}”加入“${targetName}”。` : '已将学员加入班级。');
    }
  }

  async function removeLearnerClassInline(learner: ManagedLearner, targetClassId: string) {
    if (!session.token || !workspaceId) return;
    await removeClassLearner(resolveAdminApiBaseUrl(), session.token, targetClassId, learner.id, { workspaceId });
    await refreshMembership();
    if (active()) {
      const targetName = classes.find(row => row.id === targetClassId)?.name ?? learner.classes.find(row => row.id === targetClassId)?.name;
      setNoticeTone('success');
      setNotice(targetName ? `已将“${learner.username}”移出“${targetName}”。` : '已移出班级，账号与历史记录保留。');
    }
  }

  async function confirmRemoveFromClass() {
    if (!removeTarget || !session.token || !workspaceId || removing) return;
    const controller = new AbortController();
    removeRequest.current?.abort();
    removeRequest.current = controller;
    setRemoving(true);
    try {
      await removeClassLearner(resolveAdminApiBaseUrl(), session.token, removeTarget.classRow.id, removeTarget.learner.id, {
        workspaceId,
        signal: controller.signal,
      });
      if (!controller.signal.aborted && active()) {
        setRemoveTarget(null);
        await refreshMembership();
        if (active()) {
          setNoticeTone('success');
          setNotice('已移出班级，账号与历史记录保留。');
        }
      }
    } catch (failure) {
      if (!controller.signal.aborted && active()) {
        setRemoveTarget(null);
        setNoticeTone('error');
        setNotice(teachingErrorMessage(failure instanceof Error ? failure.message : '移出班级失败，请重试。', isPlatformAdmin));
      }
    } finally {
      if (removeRequest.current === controller) removeRequest.current = null;
      if (!controller.signal.aborted && active()) setRemoving(false);
    }
  }

  const canExport = embedded && canLoad && !awaitingClass && Boolean(session.token)
    && hasTeachingPermission(profile, 'teaching.learner.password.read', workspaceId, routeClassId);
  const exportAllowed = canExport && !listError;
  useLayoutEffect(() => {
    setExporting(false);
    return () => {
      const controller = exportRequest.current;
      exportRequest.current = null;
      controller?.abort();
    };
  }, [exportAllowed, classFilter, statusFilter, search, session.sessionGeneration]);
  const canReset = writableWorkspace && (embedded
    ? hasTeachingPermission(profile, 'teaching.learner.reset_password', workspaceId, routeClassId)
    : hasTeachingPermission(profile, 'teaching.learner.reset_password', workspaceId)
      || classes.some(row => hasTeachingPermission(profile, 'teaching.learner.reset_password', workspaceId, row.id)));
  const canSelect = canReset || canExport;
  const resettable = (learner: ManagedLearner) => learner.accountActions?.allowedActions.resetPassword === true
    && Number.isSafeInteger(learner.accountActions.identityVersion) && Number.isSafeInteger(learner.accountActions.credentialVersion);
  const exportable = (learner: ManagedLearner) => canExport && learnerAccountState(learner) === 'active' && learner.accountActions?.blockedReason === null
    && learner.classes.some(row => row.id === routeClassId && row.current !== false && !row.removedAt);
  const selectable = (learner: ManagedLearner) => exportable(learner) || canReset && resettable(learner);
  const selectedIds = new Set(selected.map(learner => learner.id));
  const exportTargets = selected.filter(exportable);
  const resetTargets = canReset ? selected.filter(resettable) : [];
  const mixedActions = [exportTargets, resetTargets].some(targets => targets.length > 0 && targets.length < selected.length);
  const pageTargets = learners.filter(selectable);
  const pageSelected = pageTargets.filter(learner => selectedIds.has(learner.id)).length;
  const pageChecked = pageSelected === 0 ? false : pageSelected === pageTargets.length ? true : 'indeterminate';
  function togglePage(checked: boolean) {
    setExportError(null);
    const pageIds = new Set(pageTargets.map(learner => learner.id));
    setSelected(current => checked
      ? [...current, ...pageTargets.filter(learner => !selectedIds.has(learner.id))].slice(0, 500)
      : current.filter(learner => !pageIds.has(learner.id)));
  }
  function selectLearner(learner: ManagedLearner, checked: boolean) {
    setExportError(null);
    setSelected(values => checked ? values.some(item => item.id === learner.id) || values.length >= 500 ? values : [...values, learner] : values.filter(item => item.id !== learner.id));
  }

  async function exportAccounts() {
    if (!session.token || !workspaceId || !exportAllowed || !exportTargets.length || exportRequest.current || !active()) return;
    const controller = new AbortController();
    exportRequest.current = controller;
    setExporting(true);
    setExportError(null);
    setNotice(null);
    try {
      const blob = await downloadTeachingClassAccounts(resolveAdminApiBaseUrl(), session.token, routeClassId, exportTargets.map(learner => learner.id),
        { workspaceId, signal: controller.signal });
      if (!controller.signal.aborted && active()) {
        saveFile(blob, '班级学员账号.xlsx');
        setNoticeTone('success');
        setNotice(`已下载 ${exportTargets.length} 名学员的账号信息。`);
      }
    } catch (failure) {
      if (controller.signal.aborted || !active()) return;
      if (failure instanceof AdminApiError && [401, 403, 404].includes(failure.status)) {
        setSelected([]);
        setSelectionOpen(false);
        setExportError({ message: '当前无法导出该班学员账号，请核对班级范围和密码查看权限。' });
        void refreshMembership();
        return;
      }
      const details = failure instanceof AdminApiError ? failure.details as { code?: string; items?: { userId: string; message: string }[] } | null : null;
      setExportError({
        message: failure instanceof AdminApiError && failure.status < 500 ? failure.message : '账号文件下载失败，请重试导出。',
        items: details?.code === 'CLASS_ACCOUNT_EXPORT_UNAVAILABLE' && Array.isArray(details.items) ? details.items : undefined,
      });
    } finally {
      if (exportRequest.current === controller) {
        exportRequest.current = null;
        if (active()) setExporting(false);
      }
    }
  }
  const importQuery = new URLSearchParams({ returnTo: teachingReturnPath(returnTo, 'learners') });
  if (embedded) importQuery.set('classId', routeClassId);
  const canCreate = writableWorkspace && (embedded ? creatableClasses.some(row => row.id === routeClassId) : creatableClasses.length > 0);
  const listActions = <>
    <Button id="create-teaching-learner" variant="outline" disabled={!canCreate} onClick={() => setCreateOpen(true)}>创建学员</Button>
    <Button disabled={!canCreate} onClick={() => router.push(`/admin/teaching/imports/new?${importQuery}`)}>导入学员</Button>
  </>;
  const listFilters = <div className="flex w-full min-w-0 flex-wrap items-center gap-2">
      <form role="search" aria-label="按用户名搜索" className="relative min-w-0 flex-[1_1_10rem] max-w-64" onSubmit={event => { event.preventDefault(); updateFilters({ [searchKey]: searchInput.trim() }); }}>
        <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input type="search" aria-label="搜索学员" enterKeyHint="search" className="pl-8" value={searchInput} onChange={event => setSearchInput(event.target.value)} placeholder="搜索用户名，按回车" />
      </form>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {!embedded ? <TeachingClassSelect value={classFilter} classes={classes} label="按班级筛选" allLabel="所有班级" showCode={false}
          className="w-[clamp(8rem,17cqi,14rem)]" onValueChange={value => updateFilters({ classId: value })} /> : null}
        <Select value={statusFilter} onValueChange={value => updateFilters({ [statusKey]: value })}><SelectTrigger aria-label="学员账号状态" className="w-28"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">所有状态</SelectItem><SelectItem value="active">有效</SelectItem><SelectItem value="disabled">已停用</SelectItem></SelectContent></Select>
      </div>
    </div>;
  const pageCheckbox = <Checkbox aria-label="全选本页可操作学员" title="全选本页可操作学员" checked={pageChecked}
    disabled={exporting || Boolean(listError) || !pageTargets.length || selected.length >= 500 && pageChecked !== true}
    onCheckedChange={value => togglePage(value === true)} />;
  const visibleColumns = learnerColumns(embedded, canSelect)
    .map(column => column.id === 'selected' ? { ...column, header: pageCheckbox } : column);
  if (awaitingClass) return null;
  return <div className={embedded ? "flex min-h-0 flex-1 flex-col" : "admin-screen admin-pagination-screen"}><section className={embedded ? "admin-pagination-surface min-h-0 flex-1" : "admin-workbench-surface admin-pagination-surface"}>
    {embedded
      ? <AdminWorkbenchControls filtersAtStart filters={listFilters} actions={listActions} />
      : <><AdminPageHeader title="学员管理" filters={listFilters} action={listActions} />
          <TeachingReadOnlyNotice context={context} /></>}
    <AdminActionNotice message={notice} tone={noticeTone} onDismiss={() => setNotice(null)} />
    {canSelect && selected.length > 0 ? <div className="admin-roster-selection flex flex-wrap items-center gap-2" role="group" aria-label="学员批量操作" aria-busy={exporting}>
      <Button size="sm" variant="ghost" aria-label={`查看已选 ${selected.length} 人`} onClick={() => setSelectionOpen(true)}>已选 {selected.length} 人</Button>
      <Button size="sm" variant="ghost" disabled={exporting} onClick={() => { setSelected([]); setExportError(null); }}>清空选择</Button>
      <div className="ms-auto flex flex-wrap items-center gap-2">
        {exportTargets.length > 0 ? <Button size="sm" disabled={exporting || Boolean(listError) || !data} onClick={() => void exportAccounts()}>{exporting ? '正在导出账号…' : `导出账号 Excel${exportTargets.length < selected.length ? `（${exportTargets.length} 人）` : ''}`}</Button> : null}
        {resetTargets.length > 0 ? <Button size="sm" variant="outline" disabled={exporting || Boolean(listError) || !data} onClick={() => setResetOpen(true)}>批量重置密码{resetTargets.length < selected.length ? `（${resetTargets.length} 人）` : ''}</Button> : null}
      </div>
      {selected.length === 500 ? <span className="text-xs text-muted-foreground">每次最多选择 500 人</span> : null}
    </div> : null}
    <AdminPaginatedList className={`${styles.list} ${styles.roster}`} footer={<AdminPaginationControls label="学员分页" pageSize={pageSize}
      pagination={getPagination(data?.total ?? 0, page, pageSize)} isTotalKnown={Boolean(data) && canLoad && !listError}
      isPending={!data && canLoad && !listError} onPageSelect={nextPage => updateFilters({}, nextPage)}
      onPageSizeChange={size => { setPageSize(size); updateFilters({ pageSize: String(size) }); }} />}>
      <AdminDataTable label="学员列表" columns={visibleColumns}>
      {(tableColumns, visible) => <>
        {exportError ? <TableRow className="hover:bg-transparent"><TableCell colSpan={tableColumns.length} className="px-3 py-2 whitespace-normal">
          <AdminNotice tone="error" actions={exportError.items?.length ? <Button size="sm" variant="outline" onClick={() => {
            const unavailable = new Set(exportError.items?.map(item => item.userId));
            setSelected(values => values.filter(learner => !unavailable.has(learner.id)));
            setExportError(null);
          }}>移除不可导出账号</Button> : exportTargets.length > 0 && !listError
            ? <Button size="sm" variant="outline" onClick={() => void exportAccounts()}>重试导出</Button> : undefined}>
            <div>{exportError.message}</div>
            {exportError.items?.length ? <ul className="mt-1 max-h-32 list-inside list-disc overflow-y-auto">{exportError.items.map(item =>
              <li key={item.userId} className="break-all">{selected.find(learner => learner.id === item.userId)?.username ?? '所选学员'}：{item.message}</li>)}</ul> : null}
          </AdminNotice>
        </TableCell></TableRow> : null}
        {!listError && learners.length ? learners.map(learner => {
          const activeClasses = learner.classes.filter(item => item.current !== false && !item.removedAt);
          const currentClass = activeClasses[0];
          const currentClassId = learner.currentClassId ?? currentClass?.id;
          const hasCurrentClass = activeClasses.length > 0 || Boolean(currentClassId);
          const sourceClass = currentClassId ? classes.find(item => item.id === currentClassId) : undefined;
          const canManageSource = Boolean(writableWorkspace && sourceClass && hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, sourceClass.id));
          const canManageLearnerClasses = Boolean(writableWorkspace && (hasTeachingPermission(profile, 'teaching.class.manage', workspaceId)
            || activeClasses.some(item => hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, item.id))
            || (!activeClasses.length && canManageAnyClass)));
          const canTransferOrRestore = hasCurrentClass ? canManageSource : canManageAnyClass;
          const canViewPassword = canViewTeachingLearnerPassword(learner, profile, workspaceId);
          const allowed = learner.accountActions?.allowedActions;
          const statusAction: 'enable' | 'disable' | null = writableWorkspace && allowed
            ? allowed.enable ? 'enable' : allowed.disable ? 'disable' : null
            : null;
          const canResetRow = Boolean(writableWorkspace && allowed?.resetPassword);
          const canDeleteRow = Boolean(writableWorkspace && allowed?.delete);
          const nameTriggerId = `learner-name-${learner.id}`;
          const passwordTriggerId = `learner-password-${learner.id}`;
          const moreTriggerId = `learner-more-${learner.id}`;
          return <TableRow key={learner.id}>
            {tableColumns.map(column => <AdminDataTableCell key={column.id} column={column}>
              {column.id === 'selected' ? <Checkbox aria-label={`选择${learner.username}`} checked={selectedIds.has(learner.id)} disabled={exporting || !selectedIds.has(learner.id) && (!selectable(learner) || selected.length >= 500)} onCheckedChange={value => selectLearner(learner, value === true)} /> : null}
              {column.id === 'name' ? <>
                {workspaceId && session.token ? <button
                  id={nameTriggerId}
                  type="button"
                  className="block max-w-full cursor-pointer truncate text-left font-medium text-primary admin-list-link focus-visible:underline"
                  title={learner.username}
                  onClick={() => setDetailTarget({ learner, returnFocusId: nameTriggerId })}
                >{learner.username}</button> : <span>{learner.username}</span>}
                {!embedded && !visible.some(item => item.id === 'classes') && <span className="block truncate text-xs text-muted-foreground" title={currentClass?.name}>
                  {activeClasses.length > 1 ? `${currentClass?.name} 等 ${activeClasses.length} 班` : currentClass?.name || '待分班'}
                </span>}
              </> : null}
              {column.id === 'status' ? <span className={`admin-pill admin-pill-${learnerAccountState(learner) === 'active' ? 'success' : 'warning'}`}>{learnerStateLabel(learner)}</span> : null}
              {column.id === 'expiresAt' ? <span className="font-mono text-xs">{localDateTime(learner.expiresAt ?? classes.find(row => learner.classes.some(item => item.id === row.id))?.expiresAt ?? null) || '待分班'}</span> : null}
              {column.id === 'actions' ? workspaceId && session.token ? <div className="flex items-center gap-1.5 whitespace-nowrap">
                {canViewPassword ? <Button
                  id={passwordTriggerId}
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setPasswordTarget({ learner, returnFocusId: passwordTriggerId })}
                >查看密码</Button> : null}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button id={moreTriggerId} size="icon-sm" variant="ghost" aria-label={`学员“${learner.username}”的更多操作`}>
                      <MoreHorizontal aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {canManageLearnerClasses ? <DropdownMenuItem onSelect={() => setRenameTarget({ learner, returnFocusId: moreTriggerId })}>重命名</DropdownMenuItem> : null}
                    {canTransferOrRestore ? <DropdownMenuItem onSelect={() => setClassTarget({ learner, returnFocusId: moreTriggerId })}>{hasCurrentClass ? '调班' : '恢复班级'}</DropdownMenuItem> : null}
                    {statusAction ? <DropdownMenuItem onSelect={() => setAccountTarget({ learner, action: statusAction, returnFocusId: moreTriggerId })}>{statusAction === 'enable' ? '启用' : '禁用'}</DropdownMenuItem> : null}
                    {canResetRow ? <DropdownMenuItem onSelect={() => setAccountTarget({ learner, action: 'resetPassword', returnFocusId: moreTriggerId })}>重置密码</DropdownMenuItem> : null}
                    <DropdownMenuItem onSelect={() => setOperationsTarget(learner)}>操作记录</DropdownMenuItem>
                    {canManageSource && sourceClass ? <DropdownMenuItem onSelect={() => setRemoveTarget({ learner, classRow: sourceClass, returnFocusId: moreTriggerId })}>移出当前班级</DropdownMenuItem> : null}
                    {canDeleteRow ? <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem variant="destructive" onSelect={() => setAccountTarget({ learner, action: 'delete', returnFocusId: moreTriggerId })}>删除</DropdownMenuItem>
                    </> : null}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div> : <span className="text-muted-foreground">—</span> : null}
              {column.id === 'classes' ? <TeachingInlineClassPopover
                entityName={learner.username}
                kind="learner"
                classes={activeClasses}
                availableClasses={manageableActiveClasses}
                canManage={canManageLearnerClasses}
                canRemoveClass={classId => Boolean(workspaceId && hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, classId))}
                classHref={id => hasTeachingPermission(profile, 'teaching.class.read', workspaceId, id) ? teachingClassHref(id, returnTo) : undefined}
                emptyLabel="待分班"
                onAdd={classId => addLearnerClassInline(learner, classId)}
                onRemove={classId => removeLearnerClassInline(learner, classId)}
              /> : null}
            </AdminDataTableCell>)}
          </TableRow>;
        }) : !canLoad ? <AdminDataTableState columns={tableColumns} title="账号尚未配置" description={isPlatformAdmin ? '请到工作台的「基础配置」完成配置。' : '请联系管理员完成账号配置。'} variant="empty" />
        : listError ? <AdminDataTableState columns={tableColumns} title="学员加载失败" description={teachingErrorMessage(listError, isPlatformAdmin)} variant="error" onRetry={() => { void load(); if (classCatalog.error) void classCatalog.reload(); }} />
        : !data ? <TableLoadingState columnCount={tableColumns.length} rowCount={3} label="正在加载学员" />
        : <AdminDataTableState columns={tableColumns} title={filtered ? '没有符合筛选条件的学员' : '还没有学员'} description={filtered ? '请调整搜索或筛选条件。' : undefined} variant="empty" />}
      </>}
    </AdminDataTable></AdminPaginatedList>
    {selectionOpen ? <AdminDialog open title={`已选 ${selected.length} 名学员`} onOpenChange={open => { if (!open) setSelectionOpen(false); }} footer={<Button variant="outline" onClick={() => setSelectionOpen(false)}>关闭</Button>}>
      <ul className="grid max-h-80 gap-2 overflow-y-auto">{selected.map(learner => <li key={learner.id} className="flex items-center justify-between gap-3 text-sm">
        <span className="min-w-0 break-all">{learner.username} · {learner.classes.find(item => item.current !== false && !item.removedAt)?.name || '待分班'}</span>
        {mixedActions && <span className="ms-auto shrink-0 text-xs text-muted-foreground">
          {[exportable(learner) && '可导出', canReset && resettable(learner) && '可重置'].filter(Boolean).join('、') || '无可用操作'}
        </span>}
        <Button size="sm" variant="outline" disabled={exporting} aria-label={`取消选择${learner.username}`} onClick={() => selectLearner(learner, false)}>移除</Button>
      </li>)}</ul>
    </AdminDialog> : null}
    {detailTarget && session.token && workspaceId ? <TeachingLearnerSummaryDialog
      key={detailTarget.learner.id}
      learner={detailTarget.learner}
      classes={classes}
      token={session.token}
      profile={profile}
      workspaceId={workspaceId}
      isPlatformAdmin={isPlatformAdmin}
      returnFocusId={detailTarget.returnFocusId}
      onOpenOperations={() => { const learner = detailTarget.learner; setDetailTarget(null); setOperationsTarget(learner); }}
      onResetPassword={writableWorkspace && detailTarget.learner.accountActions?.allowedActions.resetPassword ? () => {
        const target = detailTarget.learner;
        const focusId = detailTarget.returnFocusId;
        setDetailTarget(null);
        setAccountTarget({ learner: target, action: 'resetPassword', returnFocusId: focusId });
      } : undefined}
      onClose={() => setDetailTarget(null)}
    /> : null}
    {passwordTarget && session.token && workspaceId ? <AdminDialog
      open
      size="standard"
      title="查看密码"
      returnFocusId={passwordTarget.returnFocusId}
      onOpenChange={open => { if (!open) setPasswordTarget(null); }}
      footer={<Button type="button" variant="outline" onClick={() => setPasswordTarget(null)}>关闭</Button>}
    >
      <AccountPasswordRecord
        automatic
        hideHeaderClose
        kind="learner"
        id={passwordTarget.learner.id}
        token={session.token}
        workspaceId={workspaceId}
        onResetPassword={writableWorkspace && passwordTarget.learner.accountActions?.allowedActions.resetPassword ? () => {
          const target = passwordTarget.learner;
          const focusId = passwordTarget.returnFocusId;
          setPasswordTarget(null);
          setAccountTarget({ learner: target, action: 'resetPassword', returnFocusId: focusId });
        } : undefined}
        onClose={() => setPasswordTarget(null)}
      />
    </AdminDialog> : null}
    {renameTarget && session.token && workspaceId ? <TeachingLearnerRenameDialog
      key={renameTarget.learner.id}
      learner={renameTarget.learner}
      token={session.token}
      workspaceId={workspaceId}
      isPlatformAdmin={isPlatformAdmin}
      returnFocusId={renameTarget.returnFocusId}
      onClose={() => setRenameTarget(null)}
      onRenamed={async () => {
        await refreshMembership();
        if (active()) {
          setNoticeTone('success');
          setNotice('学员显示名已更新。');
        }
      }}
    /> : null}
    {classTarget && session.token && workspaceId ? <TeachingLearnerClassDialog
      key={classTarget.learner.id}
      learner={classTarget.learner}
      classes={transferClasses}
      classesLoading={transferClassesLoading}
      classesError={embeddedClass !== undefined && transferClassCatalog.error ? teachingErrorMessage(transferClassCatalog.error, isPlatformAdmin) : null}
      onRetryClasses={() => void transferClassCatalog.reload()}
      token={session.token}
      profile={profile}
      workspaceId={workspaceId}
      writable={writableWorkspace}
      isPlatformAdmin={isPlatformAdmin}
      returnFocusId={classTarget.returnFocusId}
      onClose={() => setClassTarget(null)}
      onChanged={refreshMembership}
      onNotice={(message, tone = 'success') => { setNotice(message); setNoticeTone(tone); }}
    /> : null}
    {removeTarget ? <ConfirmActionDialog
      open
      title="移出当前班级"
      description={`将“${removeTarget.learner.displayName || removeTarget.learner.username}”移出“${removeTarget.classRow.name}”？历史记录保留。`}
      confirmLabel="确认移出"
      returnFocusId={removeTarget.returnFocusId}
      pending={removing}
      onOpenChange={open => { if (!open && !removing) setRemoveTarget(null); }}
      onConfirm={() => void confirmRemoveFromClass()}
    /> : null}
    {operationsTarget && session.token && workspaceId ? <TeachingLearnerOperationsDialog
      actorId={profile?.id}
      token={session.token}
      workspaceId={workspaceId}
      userId={operationsTarget.id}
      isPlatformAdmin={isPlatformAdmin}
      onClose={() => setOperationsTarget(null)}
      onSelect={item => {
        setOperationsTarget(null);
        if (item.passwordResetBatchId) setHistoryBatchId(item.passwordResetBatchId);
        else setHistoryOperation(item);
      }}
    /> : null}
    {historyBatchId && session.token && workspaceId ? <TeachingPasswordResetDialog
      key={historyBatchId}
      initialBatchId={historyBatchId}
      returnTo={returnTo}
      actorId={profile?.id}
      token={session.token}
      workspaceId={workspaceId}
      isPlatformAdmin={isPlatformAdmin}
      onClose={() => { setHistoryBatchId(null); void refreshMembership(); }}
      onAccepted={() => void refreshMembership()}
      onRevoked={() => { setHistoryBatchId(null); setError('账号管理范围已变化，请重新加载学员列表。'); }}
    /> : null}
    {historyOperation && historyOperation.type && historyOperation.type !== 'learner_create' && session.token && workspaceId ? <TeachingLearnerAccountDialog
      key={historyOperation.id}
      actorId={profile?.id}
      initialOperation={historyOperation}
      token={session.token}
      workspaceId={workspaceId}
      isPlatformAdmin={isPlatformAdmin}
      onClose={() => setHistoryOperation(null)}
      onChanged={async result => { await refreshMembership(); if (active()) { setNotice(result.message); setNoticeTone(result.state === 'completed' ? 'success' : result.state === 'failed' ? 'error' : 'warning'); } }}
      onRevoked={() => { setHistoryOperation(null); setError('账号管理范围已变化，请重新加载学员列表。'); }}
    /> : null}
    {historyOperation && (!historyOperation.type || historyOperation.type === 'learner_create') && session.token && workspaceId ? <TeachingLearnerCreateDialog
      actorId={profile?.id}
      classes={classes}
      initialOperation={historyOperation}
      token={session.token}
      workspaceId={workspaceId}
      isPlatformAdmin={isPlatformAdmin}
      onClose={() => setHistoryOperation(null)}
      onCreated={refreshMembership}
    /> : null}
    {resetOpen && session.token && workspaceId ? <TeachingPasswordResetDialog learners={resetTargets} returnTo={returnTo} actorId={profile?.id} token={session.token} workspaceId={workspaceId} isPlatformAdmin={isPlatformAdmin}
      onClose={() => { setResetOpen(false); void refreshMembership(); }} onAccepted={() => { setSelected(values => values.filter(learner => !resetTargets.some(target => target.id === learner.id))); void refreshMembership(); }}
      onRevoked={() => { setSelected([]); setError('账号管理范围已变化，请重新加载学员列表。'); }} /> : null}
    {accountTarget && session.token && workspaceId ? <TeachingLearnerAccountDialog key={`${accountTarget.learner.id}:${accountTarget.action}`} learner={accountTarget.learner} action={accountTarget.action} actorId={profile?.id} token={session.token} workspaceId={workspaceId} isPlatformAdmin={isPlatformAdmin} returnFocusId={accountTarget.returnFocusId} onClose={() => setAccountTarget(null)} onChanged={async result => { await refreshMembership(); if (active()) { setNotice(result.message); setNoticeTone(result.state === 'completed' ? 'success' : result.state === 'failed' ? 'error' : 'warning'); } }} onRevoked={() => { setError('账号管理范围已变化，请重新加载学员列表。'); }} /> : null}
    {createOpen && session.token && workspaceId ? <TeachingLearnerCreateDialog actorId={profile?.id} fixedClassId={embedded ? routeClassId : undefined} classes={creatableClasses} initialClassId={classFilter === 'all' ? undefined : classFilter} token={session.token} workspaceId={workspaceId} isPlatformAdmin={isPlatformAdmin} onClose={() => setCreateOpen(false)} onCreated={refreshMembership} /> : null}
  </section></div>;
}
