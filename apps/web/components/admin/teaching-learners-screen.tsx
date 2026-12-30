'use client';

import { MoreHorizontal, Search } from 'lucide-react';
import dynamic from 'next/dynamic';
import { usePathname, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { TableRow } from '@/components/ui/table';
import { AdminApiError } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { teachingClassHref } from '@/lib/platform-management-navigation';
import {
  addLearnerToClass, downloadTeachingClassAccounts, fetchManagedLearnerPage, hasTeachingPermission, removeClassLearner,
  type ManagedLearner, type TeachingClass, type TeachingLearnerOperation,
} from '@/lib/teaching-api';
import { downloadBlob, getErrorMessage, replaceUrlQuery } from '@/lib/ui-utils';
import { ADMIN_PAGE_SIZE_OPTIONS, AdminPaginationControls, getPagination, useAdminPageSize } from './admin-pagination';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminDataTable, AdminDataTableCell, AdminDataTableState } from './shared/admin-data-table';
import { type AdminNoticeTone } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { AdminSelectField } from './shared/admin-select-field';
import { AdminWorkbenchControls } from './shared/admin-workbench-controls';
import { TableLoadingState } from './shared/table-loading-state';
import { useAbortController, useLatestRef, useMountedRef } from './shared/use-async-helpers';
import { TeachingClassSelect } from './teaching-class-select';
import { learnerAccountState, learnerStateLabel, localDateTime } from './teaching-display';
import { TeachingInlineClassPopover } from './teaching-inline-class-popover';
import {
  canViewTeachingLearnerPassword, TeachingLearnerDetailDialog, TeachingLearnerRowModals,
  type LearnerAccountTarget, type LearnerRemoveTarget, type LearnerTarget,
} from './teaching-learner-detail-dialog';
import {
  TeachingLearnerBulkBar, TeachingLearnerExportErrorRow, TeachingLearnerHistoryModals,
  TeachingLearnerSelectionDialog, teachingLearnerColumns, useLearnersDeepLink, type LearnersImportDialogState,
} from './teaching-learner-detail-screen';
import styles from './teaching-lists.module.css';
import { teachingErrorMessage, TeachingReadOnlyNotice, useTeachingWorkspaceScope } from './teaching-workspace-scope';
import { useAdminData } from './use-admin-data';
import { useTeachingClassCatalog } from './use-teaching-class-catalog';

const TeachingPasswordResetDialog = dynamic(() => import('./teaching-password-reset-dialog').then((m) => m.TeachingPasswordResetDialog));
const TeachingLearnerCreateDialog = dynamic(() => import('./teaching-learner-create-dialog').then((m) => m.TeachingLearnerCreateDialog));
const TeachingImportDialog = dynamic(() => import('./teaching-import-dialog').then((m) => m.TeachingImportDialog));
const TeachingClassDetailDialog = dynamic(() => import('./teaching-class-detail-dialog').then((m) => m.TeachingClassDetailDialog));

type LearnersProps = {
  context: ReturnType<typeof useTeachingWorkspaceScope>;
  routeClassId: string;
  embedded: boolean;
  embeddedClass?: TeachingClass | null;
  resetFilters: boolean;
  onChanged?: () => void;
};

export function TeachingLearnersScreen({ routeClassId = 'all', embedded = false, embeddedClass, onChanged }: {
  routeClassId?: string; embedded?: boolean; embeddedClass?: TeachingClass | null; onChanged?: () => void;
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
    const keys = embedded ? ['learnerSearch', 'learnerStatus', 'learnerPage'] : ['search', 'status', 'page', 'classId'];
    for (const key of keys) next.delete(key);
    replaceUrlQuery(pathname, next);
  }, [resetFilters, context.source, embedded, pathname, params]);
  return (
    <TeachingLearnersCatalog
      context={context} routeClassId={routeClassId} embedded={embedded}
      embeddedClass={embeddedClass} onChanged={onChanged} resetFilters={resetFilters} key={context.source}
    />
  );
}

function TeachingLearnersCatalog(props: LearnersProps) {
  const { scope, workspace, canLoad } = props.context;
  const classCatalog = useTeachingClassCatalog(workspace?.id, scope, canLoad && props.embeddedClass === undefined);
  return <TeachingLearnersContent {...props} classCatalog={classCatalog} key={props.routeClassId} />;
}

function TeachingLearnersContent({
  context, routeClassId, embedded, embeddedClass, resetFilters, onChanged, classCatalog,
}: LearnersProps & { classCatalog: ReturnType<typeof useTeachingClassCatalog> }) {
  const pathname = usePathname();
  const params = useSearchParams();
  const { scope, session, workspace, profile, canLoad, writableWorkspace, isCurrent, isPlatformAdmin } = context;
  const workspaceId = workspace?.id;
  const replaceFilters = useCallback((next: URLSearchParams) => replaceUrlQuery(pathname, next), [pathname]);
  const searchKey = embedded ? 'learnerSearch' : 'search';
  const statusKey = embedded ? 'learnerStatus' : 'status';
  const pageKey = embedded ? 'learnerPage' : 'page';
  const search = resetFilters ? '' : params.get(searchKey) ?? '';
  const [searchInput, setSearchInput] = useState(search);
  const classFilter = embedded ? routeClassId : resetFilters ? 'all' : params.get('classId') || 'all';
  const statusValue = resetFilters ? 'all' : params.get(statusKey) ?? 'all';
  const statusFilter = ['expired', 'unassigned'].includes(statusValue)
    ? 'disabled' : ['active', 'disabled'].includes(statusValue) ? statusValue : 'all';
  const rawPage = resetFilters ? 1 : Number(params.get(pageKey));
  const page = Number.isSafeInteger(rawPage) && rawPage > 0 ? rawPage : 1;
  const { pageSize: preferredSize, setPageSize } = useAdminPageSize();
  const pageSize = ADMIN_PAGE_SIZE_OPTIONS.find((size) => size === Number(params.get('pageSize'))) ?? preferredSize;
  const returnTo = `${pathname}${params.size ? `?${params.toString()}` : ''}`;
  const filtered = Boolean(search || (!embedded && classFilter !== 'all') || statusFilter !== 'all');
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

  const loader = useCallback(
    (base: string, token: string, signal: AbortSignal) => fetchManagedLearnerPage(base, token, {
      workspaceId, scope, signal, page, pageSize,
      classId: classFilter === 'all' ? undefined : classFilter,
      status: statusFilter === 'all' ? undefined : statusFilter, search,
    }),
    [workspaceId, scope, page, pageSize, classFilter, statusFilter, search],
  );
  const { data, error, setError, reload: load } = useAdminData(loader, canLoad);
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
  const learnersRef = useLatestRef(learners);
  const availableClasses = useMemo(() => (embeddedClass ? [embeddedClass] : classCatalog.data), [embeddedClass, classCatalog.data]);
  const classes = availableClasses ?? [];
  useEffect(() => {
    if (awaitingClass || !data || !availableClasses) return;
    const now = Date.now();
    const deadlines = [
      ...data.items.map((learner) => learner.expiresAt),
      ...availableClasses.filter((row) => classFilter === 'all' || row.id === classFilter).map((row) => row.expiresAt),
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
  useEffect(() => { setSelected([]); setSelectionOpen(false); setExportError(null); }, [classFilter, statusFilter, search]);
  useEffect(() => {
    if (!data) return;
    setSelected((cur) => (cur.length ? cur.map((item) => data.items.find((row) => row.id === item.id) ?? item) : cur));
  }, [data]);

  const [createOpen, setCreateOpen] = useState(false);
  useEffect(() => setCreateOpen(false), [classFilter]);
  const [importDialog, setImportDialog] = useState<LearnersImportDialogState | null>(null);
  const [classModal, setClassModal] = useState<{ id: string; name: string; returnFocusId?: string } | null>(null);
  const [fullDetailTarget, setFullDetailTarget] = useState<{ learner: ManagedLearner; returnFocusId?: string } | null>(null);
  const [detailTarget, setDetailTarget] = useState<LearnerTarget | null>(null);
  const [passwordTarget, setPasswordTarget] = useState<LearnerTarget | null>(null);
  const [renameTarget, setRenameTarget] = useState<LearnerTarget | null>(null);
  const [classTarget, setClassTarget] = useState<LearnerTarget | null>(null);
  const [removeTarget, setRemoveTarget] = useState<LearnerRemoveTarget | null>(null);
  const [removing, setRemoving] = useState(false);
  const [operationsTarget, setOperationsTarget] = useState<ManagedLearner | null>(null);
  const [historyBatchId, setHistoryBatchId] = useState<string | null>(null);
  const [historyOperation, setHistoryOperation] = useState<TeachingLearnerOperation | null>(null);
  const needsFullClassCatalog = Boolean(classTarget || resetOpen || historyBatchId || fullDetailTarget);
  const transferClassCatalog = useTeachingClassCatalog(workspaceId, scope, canLoad && embeddedClass !== undefined && needsFullClassCatalog);
  const transferClasses = useMemo(
    () => (embeddedClass === undefined ? classes : transferClassCatalog.data ?? (embeddedClass ? [embeddedClass] : [])),
    [embeddedClass, classes, transferClassCatalog.data],
  );
  const transferClassesLoading = Boolean(embeddedClass !== undefined && classTarget && !transferClassCatalog.data && !transferClassCatalog.error);
  const [accountTarget, setAccountTarget] = useState<LearnerAccountTarget | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [noticeTone, setNoticeTone] = useState<AdminNoticeTone>('success');
  const alive = useMountedRef();
  const removeRequest = useAbortController();
  const active = () => alive.current && isCurrent();
  const showNotice = useCallback((message: string, tone: AdminNoticeTone = 'success') => { setNoticeTone(tone); setNotice(message); }, []);

  useLearnersDeepLink({
    enabled: !embedded && context.ready && session.isReady,
    params, pathname, learnersRef,
    onOpenLearner: (learner) => setFullDetailTarget({ learner }),
    onOpenImport: setImportDialog,
  });

  const writableClasses = classes.filter(
    (row) => row.cloudWorkspaceId === workspaceId
      && hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, row.id)
      && hasTeachingPermission(profile, 'iam.user.create_learner', workspaceId, row.id),
  );
  const manageableActiveClasses = classes.filter(
    (row) => row.cloudWorkspaceId === workspaceId && row.expiresAt && Date.parse(row.expiresAt) > Date.now()
      && hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, row.id),
  );
  const creatableClasses = writableClasses.filter(
    (row) => row.lifecycleVersion !== undefined && row.expiresAt && Date.parse(row.expiresAt) > Date.now(),
  );
  const canManageAnyClass = writableWorkspace && (
    hasTeachingPermission(profile, 'teaching.class.manage', workspaceId)
    || classes.some((row) => row.cloudWorkspaceId === workspaceId && hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, row.id))
  );

  async function refreshMembership() {
    await Promise.all([
      load(), classCatalog.reload(),
      ...(embeddedClass !== undefined && transferClassCatalog.data ? [transferClassCatalog.reload()] : []),
    ]);
    if (active()) onChanged?.();
  }

  async function handleAccountResult(result: TeachingLearnerOperation) {
    await refreshMembership();
    if (active()) showNotice(result.message, result.state === 'completed' ? 'success' : result.state === 'failed' ? 'error' : 'warning');
  }

  async function addLearnerClassInline(learner: ManagedLearner, targetClassId: string) {
    if (!session.token || !workspaceId) return;
    await addLearnerToClass(resolveAdminApiBaseUrl(), session.token, targetClassId, learner.id, { workspaceId });
    await refreshMembership();
    if (active()) {
      const targetName = classes.find((row) => row.id === targetClassId)?.name;
      showNotice(targetName ? `已将“${learner.username}”加入“${targetName}”。` : '已将学员加入班级。');
    }
  }

  async function removeLearnerClassInline(learner: ManagedLearner, targetClassId: string) {
    if (!session.token || !workspaceId) return;
    await removeClassLearner(resolveAdminApiBaseUrl(), session.token, targetClassId, learner.id, { workspaceId });
    await refreshMembership();
    if (active()) {
      const targetName = classes.find((row) => row.id === targetClassId)?.name
        ?? learner.classes.find((row) => row.id === targetClassId)?.name;
      showNotice(targetName ? `已将“${learner.username}”移出“${targetName}”。` : '已移出班级，账号与历史记录保留。');
    }
  }

  async function confirmRemoveFromClass() {
    if (!removeTarget || !session.token || !workspaceId || removing) return;
    const controller = removeRequest.nextSignal();
    setRemoving(true);
    try {
      await removeClassLearner(resolveAdminApiBaseUrl(), session.token, removeTarget.classRow.id, removeTarget.learner.id, {
        workspaceId, signal: controller.signal,
      });
      if (!controller.signal.aborted && active()) {
        setRemoveTarget(null);
        await refreshMembership();
        if (active()) showNotice('已移出班级，账号与历史记录保留。');
      }
    } catch (failure) {
      if (!controller.signal.aborted && active()) {
        setRemoveTarget(null);
        showNotice(teachingErrorMessage(getErrorMessage(failure, '移出班级失败，请重试。'), isPlatformAdmin), 'error');
      }
    } finally {
      removeRequest.clear(controller);
      if (!controller.signal.aborted && active()) setRemoving(false);
    }
  }

  const canExport = embedded && canLoad && !awaitingClass && Boolean(session.token)
    && hasTeachingPermission(profile, 'teaching.learner.password.read', workspaceId, routeClassId);
  const exportAllowed = canExport && !listError;
  useLayoutEffect(() => {
    setExporting(false);
    return () => { const controller = exportRequest.current; exportRequest.current = null; controller?.abort(); };
  }, [exportAllowed, classFilter, statusFilter, search, session.sessionGeneration]);

  const canReset = embedded && writableWorkspace && hasTeachingPermission(profile, 'teaching.learner.reset_password', workspaceId, routeClassId);
  const canSelect = embedded && (canReset || canExport);
  const resettable = (learner: ManagedLearner) => learner.accountActions?.allowedActions.resetPassword === true
    && Number.isSafeInteger(learner.accountActions.identityVersion) && Number.isSafeInteger(learner.accountActions.credentialVersion);
  const exportable = (learner: ManagedLearner) => canExport && learnerAccountState(learner) === 'active'
    && learner.accountActions?.blockedReason === null
    && learner.classes.some((row) => row.id === routeClassId && row.current !== false && !row.removedAt);
  const selectable = (learner: ManagedLearner) => exportable(learner) || (canReset && resettable(learner));
  const selectedIds = new Set(selected.map((learner) => learner.id));
  const exportTargets = selected.filter(exportable);
  const resetTargets = canReset ? selected.filter(resettable) : [];
  const mixedActions = [exportTargets, resetTargets].some((targets) => targets.length > 0 && targets.length < selected.length);
  const pageTargets = learners.filter(selectable);
  const pageSelected = pageTargets.filter((learner) => selectedIds.has(learner.id)).length;
  const pageChecked = pageSelected === 0 ? false : pageSelected === pageTargets.length ? true : 'indeterminate';

  function togglePage(checked: boolean) {
    setExportError(null);
    const pageIds = new Set(pageTargets.map((learner) => learner.id));
    setSelected((cur) => checked
      ? [...cur, ...pageTargets.filter((l) => !selectedIds.has(l.id))].slice(0, 500)
      : cur.filter((l) => !pageIds.has(l.id)));
  }

  function selectLearner(learner: ManagedLearner, checked: boolean) {
    setExportError(null);
    setSelected((values) => checked
      ? (values.some((item) => item.id === learner.id) || values.length >= 500 ? values : [...values, learner])
      : values.filter((item) => item.id !== learner.id));
  }

  async function exportAccounts() {
    if (!session.token || !workspaceId || !exportAllowed || !exportTargets.length || exportRequest.current || !active()) return;
    const controller = new AbortController();
    exportRequest.current = controller;
    setExporting(true); setExportError(null); setNotice(null);
    try {
      const blob = await downloadTeachingClassAccounts(
        resolveAdminApiBaseUrl(), session.token, routeClassId, exportTargets.map((l) => l.id),
        { workspaceId, signal: controller.signal },
      );
      if (!controller.signal.aborted && active()) {
        downloadBlob(blob, '班级学员账号.xlsx');
        showNotice(`已下载 ${exportTargets.length} 名学员的账号信息。`);
      }
    } catch (failure) {
      if (controller.signal.aborted || !active()) return;
      if (failure instanceof AdminApiError && [401, 403, 404].includes(failure.status)) {
        setSelected([]); setSelectionOpen(false);
        setExportError({ message: '当前无法导出该班学员账号，请核对班级范围和密码查看权限。' });
        void refreshMembership();
        return;
      }
      const details = failure instanceof AdminApiError
        ? (failure.details as { code?: string; items?: { userId: string; message: string }[] } | null) : null;
      setExportError({
        message: failure instanceof AdminApiError && failure.status < 500 ? failure.message : '账号文件下载失败，请重试导出。',
        items: details?.code === 'CLASS_ACCOUNT_EXPORT_UNAVAILABLE' && Array.isArray(details.items) ? details.items : undefined,
      });
    } finally {
      if (exportRequest.current === controller) { exportRequest.current = null; if (active()) setExporting(false); }
    }
  }

  const canCreate = writableWorkspace && (embedded ? creatableClasses.some((row) => row.id === routeClassId) : creatableClasses.length > 0);
  const listActions = <>
    <Button id="create-teaching-learner" variant="outline" disabled={!canCreate} onClick={() => setCreateOpen(true)}>创建学员</Button>
    <Button
      id="import-teaching-learners" disabled={!canCreate}
      onClick={() => setImportDialog({
        view: 'new',
        defaultClassId: embedded ? routeClassId : classFilter === 'all' ? undefined : classFilter,
        lockClassId: embedded,
        returnFocusId: 'import-teaching-learners',
      })}
    >导入学员</Button>
  </>;
  const listFilters = (
    <div className="flex w-full min-w-0 flex-wrap items-center gap-2">
      <form
        role="search" aria-label="按用户名搜索" className="relative min-w-0 flex-[1_1_10rem] max-w-64"
        onSubmit={(event) => { event.preventDefault(); updateFilters({ [searchKey]: searchInput.trim() }); }}
      >
        <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          type="search" aria-label="搜索学员" enterKeyHint="search" className="pl-8"
          value={searchInput} onChange={(event) => setSearchInput(event.target.value)} placeholder="搜索用户名，按回车"
        />
      </form>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {!embedded ? (
          <TeachingClassSelect
            value={classFilter} classes={classes} label="按班级筛选" allLabel="所有班级" showCode={false}
            className="w-[clamp(8rem,17cqi,14rem)]" onValueChange={(value) => updateFilters({ classId: value })}
          />
        ) : null}
        <AdminSelectField
          ariaLabel="学员账号状态" className="w-28" value={statusFilter}
          onValueChange={(value) => updateFilters({ [statusKey]: value })}
          options={[{ value: 'all', label: '所有状态' }, { value: 'active', label: '有效' }, { value: 'disabled', label: '已停用' }]}
        />
      </div>
    </div>
  );
  const pageCheckbox = canSelect ? (
    <Checkbox
      aria-label="全选本页可操作学员" title="全选本页可操作学员" checked={pageChecked}
      disabled={exporting || Boolean(listError) || !pageTargets.length || (selected.length >= 500 && pageChecked !== true)}
      onCheckedChange={(value) => togglePage(value === true)}
    />
  ) : null;
  const visibleColumns = teachingLearnerColumns(embedded, canSelect).map((col) => (col.id === 'selected' ? { ...col, header: pageCheckbox } : col));

  if (awaitingClass) return null;
  return (
    <div className={embedded ? 'flex min-h-0 flex-1 flex-col' : 'admin-screen admin-pagination-screen'}>
      <section className={embedded ? 'admin-pagination-surface min-h-0 flex-1' : 'admin-workbench-surface admin-pagination-surface'}>
        {embedded ? <AdminWorkbenchControls filtersAtStart filters={listFilters} actions={listActions} /> : (
          <><AdminPageHeader title="学员管理" filters={listFilters} action={listActions} /><TeachingReadOnlyNotice context={context} /></>
        )}
        <AdminActionNotice message={notice} tone={noticeTone} onDismiss={() => setNotice(null)} />
        {canSelect && selected.length > 0 ? (
          <TeachingLearnerBulkBar
            selectedCount={selected.length} exportCount={exportTargets.length} resetCount={resetTargets.length}
            exporting={exporting} disabled={exporting || Boolean(listError) || !data}
            onOpenSelection={() => setSelectionOpen(true)}
            onClear={() => { setSelected([]); setExportError(null); }}
            onExport={() => void exportAccounts()} onReset={() => setResetOpen(true)}
          />
        ) : null}
        <AdminPaginatedList
          className={`${styles.list} ${styles.roster}`}
          footer={
            <AdminPaginationControls
              label="学员分页" pageSize={pageSize} pagination={getPagination(data?.total ?? 0, page, pageSize)}
              isTotalKnown={Boolean(data) && canLoad && !listError} isPending={!data && canLoad && !listError}
              onPageSelect={(nextPage) => updateFilters({}, nextPage)}
              onPageSizeChange={(size) => { setPageSize(size); updateFilters({ pageSize: String(size) }); }}
            />
          }
        >
          <AdminDataTable label="学员列表" columns={visibleColumns}>
            {(tableColumns, visible) => <>
              {exportError ? (
                <TeachingLearnerExportErrorRow
                  colSpan={tableColumns.length} exportError={exportError} selected={selected}
                  canRetry={exportTargets.length > 0 && !listError}
                  onRemoveUnavailable={(ids) => { setSelected((values) => values.filter((l) => !ids.has(l.id))); setExportError(null); }}
                  onRetry={() => void exportAccounts()}
                />
              ) : null}
              {!listError && learners.length ? learners.map((learner) => {
                const activeClasses = learner.classes.filter((item) => item.current !== false && !item.removedAt);
                const currentClass = activeClasses[0];
                const currentClassId = learner.currentClassId ?? currentClass?.id;
                const hasCurrentClass = activeClasses.length > 0 || Boolean(currentClassId);
                const sourceClass = currentClassId ? classes.find((item) => item.id === currentClassId) : undefined;
                const canManageSource = Boolean(
                  writableWorkspace && sourceClass && hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, sourceClass.id),
                );
                const canManageLearnerClasses = Boolean(
                  writableWorkspace && (
                    hasTeachingPermission(profile, 'teaching.class.manage', workspaceId)
                    || activeClasses.some((item) => hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, item.id))
                    || (!activeClasses.length && canManageAnyClass)
                  ),
                );
                const canTransferOrRestore = hasCurrentClass ? canManageSource : canManageAnyClass;
                const canViewPassword = canViewTeachingLearnerPassword(learner, profile, workspaceId);
                const allowed = learner.accountActions?.allowedActions;
                const statusAction: 'enable' | 'disable' | null = writableWorkspace && allowed
                  ? (allowed.enable ? 'enable' : allowed.disable ? 'disable' : null) : null;
                const canResetRow = Boolean(writableWorkspace && allowed?.resetPassword);
                const canDeleteRow = Boolean(writableWorkspace && allowed?.delete);
                const nameTriggerId = `learner-name-${learner.id}`;
                const passwordTriggerId = `learner-password-${learner.id}`;
                const moreTriggerId = `learner-more-${learner.id}`;
                const expiry = learner.expiresAt ?? classes.find((r) => learner.classes.some((i) => i.id === r.id))?.expiresAt ?? null;
                return (
                  <TableRow key={learner.id}>
                    {tableColumns.map((column) => (
                      <AdminDataTableCell key={column.id} column={column}>
                        {column.id === 'selected' ? (
                          <Checkbox
                            aria-label={`选择${learner.username}`} checked={selectedIds.has(learner.id)}
                            disabled={exporting || (!selectedIds.has(learner.id) && (!selectable(learner) || selected.length >= 500))}
                            onCheckedChange={(value) => selectLearner(learner, value === true)}
                          />
                        ) : null}
                        {column.id === 'name' ? <>
                          {workspaceId && session.token ? (
                            <button
                              id={nameTriggerId} type="button" title={learner.username}
                              className="block max-w-full cursor-pointer truncate text-left font-medium text-primary admin-list-link focus-visible:underline"
                              onClick={() => setDetailTarget({ learner, returnFocusId: nameTriggerId })}
                            >{learner.username}</button>
                          ) : <span>{learner.username}</span>}
                          {!embedded && !visible.some((item) => item.id === 'classes') ? (
                            <span className="block truncate text-xs text-muted-foreground" title={currentClass?.name}>
                              {activeClasses.length > 1 ? `${currentClass?.name} 等 ${activeClasses.length} 班` : currentClass?.name || '待分班'}
                            </span>
                          ) : null}
                        </> : null}
                        {column.id === 'status' ? (
                          <span className={`admin-pill admin-pill-${learnerAccountState(learner) === 'active' ? 'success' : 'warning'}`}>
                            {learnerStateLabel(learner)}
                          </span>
                        ) : null}
                        {column.id === 'expiresAt' ? <span className="font-mono text-xs">{localDateTime(expiry) || '待分班'}</span> : null}
                        {column.id === 'actions' ? (workspaceId && session.token ? (
                          <div className="flex items-center gap-1.5 whitespace-nowrap">
                            {canViewPassword ? (
                              <Button id={passwordTriggerId} type="button" size="sm" variant="outline"
                                onClick={() => setPasswordTarget({ learner, returnFocusId: passwordTriggerId })}>查看密码</Button>
                            ) : null}
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button id={moreTriggerId} size="icon-sm" variant="ghost" aria-label={`学员“${learner.username}”的更多操作`}>
                                  <MoreHorizontal aria-hidden="true" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                {canManageLearnerClasses ? <DropdownMenuItem onSelect={() => setRenameTarget({ learner, returnFocusId: moreTriggerId })}>重命名</DropdownMenuItem> : null}
                                {canTransferOrRestore ? (
                                  <DropdownMenuItem onSelect={() => setClassTarget({ learner, returnFocusId: moreTriggerId })}>
                                    {hasCurrentClass ? '调班' : '恢复班级'}
                                  </DropdownMenuItem>
                                ) : null}
                                {statusAction ? (
                                  <DropdownMenuItem onSelect={() => setAccountTarget({ learner, action: statusAction, returnFocusId: moreTriggerId })}>
                                    {statusAction === 'enable' ? '启用' : '禁用'}
                                  </DropdownMenuItem>
                                ) : null}
                                {canResetRow ? (
                                  <DropdownMenuItem onSelect={() => setAccountTarget({ learner, action: 'resetPassword', returnFocusId: moreTriggerId })}>
                                    重置密码
                                  </DropdownMenuItem>
                                ) : null}
                                <DropdownMenuItem onSelect={() => setOperationsTarget(learner)}>操作记录</DropdownMenuItem>
                                {canManageSource && sourceClass ? (
                                  <DropdownMenuItem onSelect={() => setRemoveTarget({ learner, classRow: sourceClass, returnFocusId: moreTriggerId })}>
                                    移出当前班级
                                  </DropdownMenuItem>
                                ) : null}
                                {canDeleteRow ? <>
                                  <DropdownMenuSeparator />
                                  <DropdownMenuItem variant="destructive" onSelect={() => setAccountTarget({ learner, action: 'delete', returnFocusId: moreTriggerId })}>删除</DropdownMenuItem>
                                </> : null}
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>
                        ) : <span className="text-muted-foreground">—</span>) : null}
                        {column.id === 'classes' ? (
                          <TeachingInlineClassPopover
                            entityName={learner.username} kind="learner" classes={activeClasses} availableClasses={manageableActiveClasses}
                            canManage={canManageLearnerClasses} emptyLabel="待分班"
                            canRemoveClass={(cid) => Boolean(workspaceId && hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, cid))}
                            canOpenClass={(cid) => Boolean(workspaceId && hasTeachingPermission(profile, 'teaching.class.read', workspaceId, cid))}
                            onOpenClass={(item, tid) => setClassModal({ id: item.id, name: item.name, returnFocusId: tid })}
                            onAdd={(cid) => addLearnerClassInline(learner, cid)} onRemove={(cid) => removeLearnerClassInline(learner, cid)}
                          />
                        ) : null}
                      </AdminDataTableCell>
                    ))}
                  </TableRow>
                );
              }) : !canLoad ? (
                <AdminDataTableState columns={tableColumns} title="账号尚未配置" variant="empty"
                  description={isPlatformAdmin ? '请到工作台的「基础配置」完成配置。' : '请联系管理员完成账号配置。'} />
              ) : listError ? (
                <AdminDataTableState columns={tableColumns} title="学员加载失败" variant="error"
                  description={teachingErrorMessage(listError, isPlatformAdmin)}
                  onRetry={() => { void load(); if (classCatalog.error) void classCatalog.reload(); }} />
              ) : !data ? (
                <TableLoadingState columnCount={tableColumns.length} rowCount={3} label="正在加载学员" />
              ) : (
                <AdminDataTableState columns={tableColumns} variant="empty" title={filtered ? '没有符合筛选条件的学员' : '还没有学员'}
                  description={filtered ? '请调整搜索或筛选条件。' : undefined} />
              )}
            </>}
          </AdminDataTable>
        </AdminPaginatedList>

        {canSelect && selectionOpen ? (
          <TeachingLearnerSelectionDialog
            selected={selected} mixedActions={mixedActions} exporting={exporting}
            canExportLearner={exportable} canResetLearner={(l) => canReset && resettable(l)}
            onRemove={(l) => selectLearner(l, false)} onClose={() => setSelectionOpen(false)}
          />
        ) : null}

        {importDialog ? (
          <TeachingImportDialog
            initialView={importDialog.view} initialBatchId={importDialog.batchId} initialHistoryView={importDialog.historyView}
            defaultClassId={importDialog.defaultClassId} lockClassId={importDialog.lockClassId}
            returnFocusId={importDialog.returnFocusId} onClose={() => setImportDialog(null)}
            onChanged={() => { void refreshMembership(); }}
          />
        ) : null}

        {classModal && session.token && workspaceId ? (
          <TeachingClassDetailDialog
            key={classModal.id} classId={classModal.id} initialName={classModal.name} initialTab="edit" allowTabSwitch
            learnersHref={teachingClassHref(classModal.id, returnTo, 'learners')} returnFocusId={classModal.returnFocusId}
            token={session.token} profile={profile} workspaceId={workspaceId} isPlatformAdmin={isPlatformAdmin}
            writable={writableWorkspace} onClose={() => setClassModal(null)}
            onChanged={() => { void refreshMembership(); }} onNotice={(message) => showNotice(message)}
          />
        ) : null}

        {fullDetailTarget && session.token && workspaceId ? (
          <TeachingLearnerDetailDialog
            key={fullDetailTarget.learner.id} presentation="dialog" learner={fullDetailTarget.learner} classes={transferClasses}
            token={session.token} profile={profile} workspaceId={workspaceId} writable={writableWorkspace}
            isPlatformAdmin={isPlatformAdmin} returnFocusId={fullDetailTarget.returnFocusId}
            onOpenOperations={() => { const t = fullDetailTarget.learner; setFullDetailTarget(null); setOperationsTarget(t); }}
            onClose={() => setFullDetailTarget(null)} onChanged={() => { void refreshMembership(); }} onNotice={showNotice}
          />
        ) : null}

        {session.token && workspaceId ? (
          <TeachingLearnerRowModals
            token={session.token} workspaceId={workspaceId} profile={profile} classes={classes}
            transferClasses={transferClasses} transferClassesLoading={transferClassesLoading}
            transferClassesError={embeddedClass !== undefined && transferClassCatalog.error ? teachingErrorMessage(transferClassCatalog.error, isPlatformAdmin) : null}
            onRetryTransferClasses={() => void transferClassCatalog.reload()} writableWorkspace={writableWorkspace}
            isPlatformAdmin={isPlatformAdmin} detailTarget={detailTarget} passwordTarget={passwordTarget}
            renameTarget={renameTarget} classTarget={classTarget} removeTarget={removeTarget} removing={removing}
            accountTarget={accountTarget} onCloseDetail={() => setDetailTarget(null)} onOpenOperations={setOperationsTarget}
            onStartResetPassword={(learner, returnFocusId) => setAccountTarget({ learner, action: 'resetPassword', returnFocusId })}
            onClosePassword={() => setPasswordTarget(null)} onCloseRename={() => setRenameTarget(null)}
            onRenamed={async () => { await refreshMembership(); if (active()) showNotice('学员显示名已更新。'); }}
            onCloseClass={() => setClassTarget(null)} onCloseRemove={() => setRemoveTarget(null)}
            onConfirmRemove={() => void confirmRemoveFromClass()} onCloseAccount={() => setAccountTarget(null)}
            onChanged={refreshMembership} onAccountChanged={handleAccountResult}
            onAccountRevoked={() => setError('账号管理范围已变化，请重新加载学员列表。')} onNotice={showNotice}
          />
        ) : null}

        {session.token && workspaceId ? (
          <TeachingLearnerHistoryModals
            operationsUserId={operationsTarget?.id ?? null} historyBatchId={historyBatchId} historyOperation={historyOperation}
            returnTo={returnTo} actorId={profile?.id} token={session.token} workspaceId={workspaceId} profile={profile}
            classes={transferClasses} writable={writableWorkspace} isPlatformAdmin={isPlatformAdmin}
            onCloseOperations={() => setOperationsTarget(null)}
            onSelectOperation={(item) => {
              setOperationsTarget(null);
              if (item.passwordResetBatchId) setHistoryBatchId(item.passwordResetBatchId);
              else setHistoryOperation(item);
            }}
            onCloseBatch={() => { setHistoryBatchId(null); void refreshMembership(); }}
            onBatchAccepted={() => void refreshMembership()}
            onBatchRevoked={() => { setHistoryBatchId(null); setError('账号管理范围已变化，请重新加载学员列表。'); }}
            onCloseOperation={() => setHistoryOperation(null)} onOperationChanged={handleAccountResult}
            onOperationRevoked={() => { setHistoryOperation(null); setError('账号管理范围已变化，请重新加载学员列表。'); }}
            onCreateFinished={refreshMembership} onNotice={showNotice}
          />
        ) : null}

        {canReset && resetOpen && session.token && workspaceId ? (
          <TeachingPasswordResetDialog
            learners={resetTargets} returnTo={returnTo} actorId={profile?.id} token={session.token}
            workspaceId={workspaceId} isPlatformAdmin={isPlatformAdmin} profile={profile} classes={transferClasses}
            writable={writableWorkspace} onClose={() => { setResetOpen(false); void refreshMembership(); }}
            onAccepted={() => {
              setSelected((values) => values.filter((l) => !resetTargets.some((t) => t.id === l.id)));
              void refreshMembership();
            }}
            onNotice={showNotice}
            onRevoked={() => { setSelected([]); setError('账号管理范围已变化，请重新加载学员列表。'); }}
          />
        ) : null}

        {createOpen && session.token && workspaceId ? (
          <TeachingLearnerCreateDialog
            actorId={profile?.id} fixedClassId={embedded ? routeClassId : undefined} classes={creatableClasses}
            initialClassId={classFilter === 'all' ? undefined : classFilter} token={session.token}
            workspaceId={workspaceId} isPlatformAdmin={isPlatformAdmin}
            onClose={() => setCreateOpen(false)} onCreated={refreshMembership}
          />
        ) : null}
      </section>
    </div>
  );
}
