'use client';

import { memo, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Download, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { createClientUuid } from '@/lib/client-uuid';
import { instanceHistoryJobs } from '@/lib/instance-history';
import { canUseRangePermission } from '@/lib/admin-modules';
import { useAdminScreenCache } from '@/lib/admin-screen-cache';
import { readCloudWorkspaceSelection } from '@/lib/cloud-workspace-selection';
import { readAdminSession } from '@/lib/admin-auth-storage';
import { beginRangeRecoveryIntent, readRangeRecoveryIntent } from '@/lib/range-recovery-intent';
import { groupRangeInstances, rangeBatchBusy, type RangeInstanceGroup } from '@/lib/range-instance-batches';
import type { RangeExportItem } from '@/lib/range-instance-export';
import { runWithConcurrency } from '@/lib/async-concurrency';
import { scheduleVisibleTimeout } from '@/lib/visibility-polling';
import { rangeListPermissionSuffix, rangeListReturnHref } from '@/lib/instance-list-source';
import { fetchRangeInstanceAccess, fetchRangeInstanceDetail, fetchRangeInstances, triggerRangeAction } from '@/lib/admin-api';
import type { RangeInstance } from '@/lib/admin-types';
import { ReadAdminRouteQuery, useAdminRouteIsActive, type AdminRouteQuery } from './admin-page-cache';
import { AdminPaginationControls, getPagination, useAdminPageSize } from './admin-pagination';
import { useCloudWorkspace } from './cloud-workspace-provider';
import { BatchCountTag, BatchStatusBadges, CompactTimeRange, InstanceListRow } from './instance-list-row';
import styles from './instance-list.module.css';
import { InstancePowerBadge, InstancePowerMenu } from './instance-power-menu';
import { InstanceSourceSelect, InstanceTeachingContext, useInstanceListScope } from './instance-source-filter';
import { RangeInstanceCreateButton } from './range-instance-create-button';
import { AdminDataTable, AdminDataTableRevalidationNotice, AdminDataTableState, AdminDataTableText } from './shared/admin-data-table';
import { AdminListToolbar } from './shared/admin-list-toolbar';
import { AdminNotice } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { useAdminRouter } from './shared/admin-route-link';
import { AdminRoutePlaceholder } from './shared/content-activity';
import { InstanceOwnerSelect } from './shared/instance-owner-select';
import { PlatformMappedEntryCell, isPlatformPortMappingMode } from './shared/platform-port-mappings';
import { TableLoadingState } from './shared/table-loading-state';
import { WorkbenchResourceContext, workbenchReturnHref } from './shared/workbench-resource-context';
import { useAdminSession } from './use-admin-session';
import {
  RANGE_ACTIVE_COLUMNS,
  RANGE_HISTORY_COLUMNS,
  RangeInstancesDialogs,
  activeStatusFilters,
  getActionTrigger,
  getDurationLabel,
  getInstanceActionLabel,
  getInstanceCreatedAt,
  getInstanceDisplayName,
  getInstanceTemplateLabel,
  historyStatusFilters,
  isRangeInstanceHistoryStatus,
  matchesStatus,
  readRangeListMode,
  type ExtendedProvisionJob,
  type ExtendedRangeInstance,
  type RangeListMode,
  type RangeListRecord,
  type RangeListSnapshot,
} from './range-instances-dialogs';

type RangeInstancesScreenProps = { apiBaseUrl?: string };

export function RangeInstancesScreen(props: RangeInstancesScreenProps) {
  return <ReadAdminRouteQuery>{(query) => <RangeInstancesScreenRoute {...props} query={query} />}</ReadAdminRouteQuery>;
}

function RangeInstancesScreenRoute({ query, ...props }: RangeInstancesScreenProps & { query: AdminRouteQuery }) {
  const creatorScope = query.get('creator') === 'me' ? 'me' : '';
  const instanceId = query.get('instanceId') ?? undefined;
  const session = useAdminSession();
  const workspace = useCloudWorkspace()?.workspace;
  const authScope = JSON.stringify([session.profile, workspace?.id, workspace?.isReadOnly, workspace?.capabilities]);
  const canManageOwners = session.profile?.rbacMode === 'enforce'
    ? session.profile.isPlatformManager === true || canUseRangePermission(session.profile, 'range.orchestration.read_all', { workspaceId: workspace?.id })
    : session.isAdmin;
  const scope = useInstanceListScope(query, useAdminRouteIsActive('/admin/ranges'), canManageOwners, session.profile?.rbacMode === 'enforce');
  return <RangeInstancesScreenList key={JSON.stringify([authScope, scope.owner, scope.source, creatorScope, instanceId])} {...props} {...scope} instanceId={instanceId} searchParams={query} />;
}

const RangeInstancesScreenList = memo(function RangeInstancesScreenList({
  apiBaseUrl = 'http://localhost:3001',
  owner,
  onOwnerChange,
  source,
  onSourceChange,
  instanceId,
  searchParams,
}: RangeInstancesScreenProps & ReturnType<typeof useInstanceListScope> & { instanceId?: string; searchParams: AdminRouteQuery }) {
  const router = useAdminRouter();
  const creator = searchParams.get('creator') === 'me' ? ('me' as const) : undefined;
  const ownerSuffix = `${owner === 'all' ? ':all' : ''}${source === 'all' ? '' : `:source:${source}`}${creator ? ':created' : ''}${instanceId !== undefined ? `:id:${encodeURIComponent(instanceId)}` : ''}`;
  const session = useAdminSession();
  const workspace = useCloudWorkspace()?.workspace;
  const permCtx = { workspaceId: workspace?.id ?? session.profile?.cloudWorkspaceId };
  const canReadInstances = canUseRangePermission(session.profile, 'range.orchestration.read', permCtx);
  const canReadJobs = canReadInstances && canUseRangePermission(session.profile, 'range.job.read', permCtx);
  const historyJobUnavailable = <AdminDataTableText tooltipContent="当前权限无法查看作业记录中的结束时间与运行时长。">无查看权限</AdminDataTableText>;
  const canReadCredentials = canReadInstances && canUseRangePermission(session.profile, 'range.credentials.read', permCtx);
  const canControlInstances = canReadInstances && canUseRangePermission(session.profile, 'range.orchestration.control', permCtx);
  const canDestroyInstances = canReadInstances && canUseRangePermission(session.profile, 'range.orchestration.destroy', permCtx);
  const authSuffix = rangeListPermissionSuffix(session.profile, workspace?.id);
  const canReadAll = session.profile?.rbacMode === 'enforce' && canUseRangePermission(session.profile, 'range.orchestration.read_all', permCtx);
  const isManager = session.profile?.rbacMode === 'enforce' ? session.profile.isPlatformManager === true : session.profile?.role === 'admin';

  const canUseFullInstance = (i: RangeInstance) => {
    if (i.readOnly || ((i.source === 'class' || i.source === 'unknown') && !isManager)) return false;
    return session.profile?.rbacMode !== 'enforce' || session.profile.isPlatformManager === true || i.ownerUserId === session.profile.id;
  };
  const canExportCredentials = (i: RangeInstance) => canReadCredentials && canUseFullInstance(i) && i.source !== 'class' && i.source !== 'unknown';
  const canViewDetail = (i: RangeInstance) => canReadInstances && (canUseFullInstance(i) || canReadAll);
  const canDestroyInstance = (i: RangeInstance) =>
    canDestroyInstances && canUseFullInstance(i) && !workspace?.isReadOnly && Boolean(getInstanceActionLabel(i)) && !i.powerControl?.phase && (i.status !== 'destroy_failed' || canControlInstances);

  const isPageActive = useAdminRouteIsActive('/admin/ranges');
  const actionSession = readAdminSession();
  const actionWorkspaceId = workspace?.id ?? readCloudWorkspaceSelection() ?? '';
  const actionScopeKey = JSON.stringify([apiBaseUrl, session.profile?.id, session.profile?.role, actionWorkspaceId, workspace?.isReadOnly, authSuffix, session.token ? 1 : 0, session.sessionGeneration ?? actionSession?.sessionGeneration, isPageActive]);
  const tokenRef = useRef(session.token); tokenRef.current = session.token;
  const actionContextRef = useRef({ scope: actionScopeKey });
  if (actionContextRef.current.scope !== actionScopeKey) actionContextRef.current = { scope: actionScopeKey };
  const mountedRef = useRef(true);
  const submittingRef = useRef<string | null>(null);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  const recoveryScopeFor = (id: string) => ({ apiBaseUrl, userId: session.profile?.id ?? '', workspaceId: actionWorkspaceId, rangeId: id });
  const pageActiveRef = useRef(isPageActive); pageActiveRef.current = isPageActive;

  const [listMode, setListMode] = useState<RangeListMode>(() => readRangeListMode(searchParams.get('view')));
  const screenCache = useAdminScreenCache();
  const cachedActive = screenCache?.read<RangeListSnapshot>(apiBaseUrl, session.token, `range-instances:active${ownerSuffix}${authSuffix}`);
  const cachedHistory = screenCache?.read<RangeListSnapshot>(apiBaseUrl, session.token, `range-instances:history${ownerSuffix}${authSuffix}`);
  const [instancesByView, setInstancesByView] = useState<RangeListRecord<ExtendedRangeInstance[]>>(() => ({ active: cachedActive?.data.instances ?? [], history: cachedHistory?.data.instances ?? [] }));
  const [jobsByView, setJobsByView] = useState<RangeListRecord<ExtendedProvisionJob[]>>(() => ({ active: cachedActive?.data.jobs ?? [], history: cachedHistory?.data.jobs ?? [] }));
  const [searchName, setSearchName] = useState(() => searchParams.get('search')?.slice(0, 200) ?? '');
  const [selectedStatus, setSelectedStatus] = useState(() => {
    const s = searchParams.get('status');
    const opts = listMode === 'history' ? historyStatusFilters : activeStatusFilters;
    return s && opts.some((i) => i.value === s) ? s : 'all';
  });
  const hasListFilters = Boolean(searchName.trim()) || selectedStatus !== 'all';
  const [listErrors, setListErrors] = useState<RangeListRecord<string | null>>({ active: null, history: null });
  const [actionErrorMessage, setActionErrorMessage] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [expandedBatches, setExpandedBatches] = useState<string[]>([]);
  const [batchDestroyTarget, setBatchDestroyTarget] = useState<{ name: string; instances: RangeInstance[]; skipped: number } | null>(null);
  const [batchProgress, setBatchProgress] = useState(0);
  const [exportTarget, setExportTarget] = useState<RangeInstanceGroup | null>(null);
  const [includeCredentials, setIncludeCredentials] = useState(false);
  const [exportPending, setExportPending] = useState(false);
  const exportPendingRef = useRef<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [loadedViews, setLoadedViews] = useState<RangeListRecord<boolean>>({ active: Boolean(cachedActive), history: Boolean(cachedHistory) });
  const [tableContentVersions, setTableContentVersions] = useState<RangeListRecord<number>>({ active: 0, history: 0 });
  const [loadingViews, setLoadingViews] = useState<RangeListRecord<boolean>>({ active: !cachedActive, history: !cachedHistory });
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [isSubmittingAction, setIsSubmittingAction] = useState<'destroy' | null>(null);
  const [confirmDestroyTarget, setConfirmDestroyTarget] = useState<ExtendedRangeInstance | null>(null);
  const [isConfirmingDestroy, setIsConfirmingDestroy] = useState(false);
  useEffect(() => {
    submittingRef.current = null; setIsSubmittingAction(null); setIsConfirmingDestroy(false); setConfirmDestroyTarget(null);
    setActionErrorMessage(null); setBatchDestroyTarget(null); setExpandedBatches([]); setActionNotice(null);
    setExportTarget(null); setExportPending(false); setExportError(null); exportPendingRef.current = null;
  }, [actionScopeKey]);

  const [listPages, setListPages] = useState<Record<RangeListMode, number>>(() => {
    const p = Number(searchParams.get('page'));
    return { active: 1, history: 1, [listMode]: Number.isSafeInteger(p) && p > 1 ? p : 1 };
  });
  const { pageSize, setPageSize } = useAdminPageSize();

  const reloadRangeInstanceRows = (token: string, mode: RangeListMode, force = false) => {
    const load = async (): Promise<RangeListSnapshot> => {
      const withHistory = mode === 'history' && canReadJobs;
      const next = await fetchRangeInstances(apiBaseUrl, token, {
        view: mode === 'history' ? 'history' : 'active',
        ...(owner === 'all' ? { owner } : {}), ...(source === 'all' ? {} : { source }),
        ...(creator ? { creator } : {}), ...(instanceId !== undefined ? { instanceId } : {}), ...(withHistory ? { historyJobs: true } : {}),
      });
      const matched = next.filter((i) => (source === 'all' || i.source === source) && (instanceId === undefined || i.id === instanceId));
      return {
        instances: instanceId === undefined ? matched : matched.map((i) => ({ ...i, launchBatch: null })),
        jobs: withHistory ? await instanceHistoryJobs(matched, apiBaseUrl, token, 'range') : [],
      };
    };
    return screenCache ? screenCache.load(apiBaseUrl, token, `range-instances:${mode}${ownerSuffix}${authSuffix}`, load, { force }) : load();
  };

  useEffect(() => {
    if (!isPageActive || !session.isReady) return;
    if (!session.token || !canReadInstances) {
      setInstancesByView({ active: [], history: [] }); setJobsByView({ active: [], history: [] });
      setListErrors({ active: null, history: null }); setActionErrorMessage(null);
      setLoadedViews({ active: false, history: false }); setTableContentVersions({ active: 0, history: 0 }); setLoadingViews({ active: false, history: false });
      return;
    }
    const token = session.token;
    let active = true;
    const loadView = (view: RangeListMode, force = false) => {
      const cached = screenCache?.read<RangeListSnapshot>(apiBaseUrl, token, `range-instances:${view}${ownerSuffix}${authSuffix}`);
      const apply = (snap: RangeListSnapshot) => { setInstancesByView((c) => ({ ...c, [view]: snap.instances })); setJobsByView((c) => ({ ...c, [view]: snap.jobs })); setLoadedViews((c) => ({ ...c, [view]: true })); };
      setListErrors((c) => ({ ...c, [view]: null }));
      if (cached?.isFresh && !force) { apply(cached.data); setLoadingViews((c) => ({ ...c, [view]: false })); return; }
      setLoadingViews((c) => ({ ...c, [view]: true }));
      void reloadRangeInstanceRows(token, view, force)
        .then((snap) => { if (!active) return; apply(snap); setTableContentVersions((c) => ({ ...c, [view]: c[view] + 1 })); if (force) setLoadAttempt(0); })
        .catch(() => { if (active) setListErrors((c) => ({ ...c, [view]: '靶场实例加载失败，请刷新页面后重试。' })); })
        .finally(() => { if (active) setLoadingViews((c) => ({ ...c, [view]: false })); });
    };
    loadView(listMode, loadAttempt > 0);
    if (listMode === 'history') loadView('active');
    return () => { active = false; };
  }, [apiBaseUrl, canReadInstances, canReadJobs, isPageActive, listMode, loadAttempt, screenCache, session.isReady, session.token]);

  const currentJobs = jobsByView[listMode];
  const currentInstances = instancesByView[listMode];
  const isListLoading = loadingViews[listMode];
  const hasLoadedList = loadedViews[listMode];
  const listErrorMessage = listErrors[listMode];

  const jobsByInstanceId = useMemo(() => {
    const map = new Map<string, ExtendedProvisionJob>();
    for (const job of currentJobs) if (!map.has(job.rangeInstanceId)) map.set(job.rangeInstanceId, job);
    return map;
  }, [currentJobs]);

  const visibleListInstances = useMemo(
    () => currentInstances.filter((i) => (listMode === 'history' ? isRangeInstanceHistoryStatus(i.status) : !isRangeInstanceHistoryStatus(i.status))),
    [currentInstances, listMode],
  );
  const deferredSearchName = useDeferredValue(searchName);
  const visibleGroups = useMemo(
    () => groupRangeInstances(visibleListInstances, deferredSearchName).filter((g) => g.instances.some((i) => matchesStatus(i, selectedStatus))),
    [visibleListInstances, deferredSearchName, selectedStatus],
  );

  const isCurrentAction = (context: { scope: string }) => {
    const selected = readCloudWorkspaceSelection(session.profile?.id);
    const curSession = readAdminSession();
    return mountedRef.current && pageActiveRef.current && actionContextRef.current === context && (!selected || selected === actionWorkspaceId)
      && (!actionSession || (curSession?.profile.id === actionSession.profile.id && curSession.sessionGeneration === actionSession.sessionGeneration));
  };

  useEffect(() => {
    if (!session.token || !isPageActive || listMode !== 'active' || isSubmittingAction !== null || !currentInstances.some((i) => Boolean(i.powerControl?.phase) || (i.launchBatch && ['pending_create', 'creating', 'pending_destroy', 'destroying', 'pending_update', 'updating'].includes(i.status)))) return;
    let live = true;
    const context = actionContextRef.current;
    let cancelTimer: (() => void) | undefined;
    const refresh = async () => {
      try {
        const snap = await reloadRangeInstanceRows(session.token!, 'active', true);
        if (!live || !isCurrentAction(context)) return;
        if (JSON.stringify(snap.instances) !== JSON.stringify(currentInstances)) { setInstancesByView((c) => ({ ...c, active: snap.instances })); setTableContentVersions((c) => ({ ...c, active: c.active + 1 })); }
        setListErrors((c) => ({ ...c, active: null }));
      } catch { if (live && isCurrentAction(context)) setListErrors((c) => ({ ...c, active: '批次状态刷新失败，已保留现有记录，请稍后重试。' })); }
      finally { if (live) cancelTimer = scheduleVisibleTimeout(() => void refresh(), 5000); }
    };
    cancelTimer = scheduleVisibleTimeout(() => void refresh(), 5000);
    return () => { live = false; cancelTimer?.(); };
  }, [apiBaseUrl, actionScopeKey, currentInstances, isPageActive, isSubmittingAction, listMode, screenCache, session.token]);

  const activePagination = getPagination(visibleGroups.length, listPages[listMode], pageSize);
  const pagedGroups = visibleGroups.slice(activePagination.startIndex, activePagination.endIndex);
  useEffect(() => { if (loadedViews[listMode] && listPages[listMode] !== activePagination.page) setListPages((c) => ({ ...c, [listMode]: activePagination.page })); }, [activePagination.page, listMode, listPages, loadedViews]);

  const prefetchDetail = (instance: RangeInstance) => {
    if (!canViewDetail(instance)) return;
    router.prefetch?.(`/admin/ranges/${instance.id}`);
    if (session.token && canReadInstances && session.profile?.rbacMode !== 'enforce' && screenCache) {
      void screenCache.load(apiBaseUrl, session.token, `range-instance-detail:${instance.id}:${session.profile?.id ?? 'current-session'}:${session.profile?.role ?? ''}`, () => fetchRangeInstanceDetail(apiBaseUrl, session.token!, instance.id)).catch(() => {});
    }
  };

  const handleViewDetail = (instance: RangeInstance) => {
    if (!canViewDetail(instance)) return;
    prefetchDetail(instance);
    const returnTo = workbenchReturnHref(searchParams.get('returnTo'));
    const detailQuery = new URLSearchParams();
    if (returnTo) detailQuery.set('returnTo', returnTo);
    if (returnTo || source !== 'all' || owner === 'all' || listMode === 'history' || creator || hasListFilters || activePagination.page > 1 || searchParams.has('instanceId') || searchParams.has('owner')) {
      const f = new URLSearchParams({ source, view: listMode });
      if (onOwnerChange) f.set('owner', owner);
      if (creator) f.set('creator', creator);
      if (searchName.trim()) f.set('search', searchName);
      if (selectedStatus !== 'all') f.set('status', selectedStatus);
      if (activePagination.page > 1) f.set('page', String(activePagination.page));
      const tid = searchParams.get('instanceId'); if (tid) f.set('instanceId', tid);
      detailQuery.set('listReturnTo', rangeListReturnHref(f));
    }
    router.push(`/admin/ranges/${instance.id}${detailQuery.size ? `?${detailQuery}` : ''}`);
  };

  async function submitDestroy(instance: RangeInstance, isCurrent: () => boolean) {
    if (!canDestroyInstance(instance)) return 'pending';
    const scope = recoveryScopeFor(instance.id);
    if (readRangeRecoveryIntent(scope)) return 'pending';
    let persisted = false;
    try {
      const intent = beginRangeRecoveryIntent(scope, getActionTrigger(instance));
      persisted = true;
      const token = readAdminSession()?.token ?? tokenRef.current;
      if (!token) return 'unauthorized';
      const job = (await triggerRangeAction(apiBaseUrl, token, instance.id, intent.trigger, intent.key)) as ExtendedProvisionJob | null;
      if (!isCurrent()) return 'stale';
      screenCache?.invalidate(apiBaseUrl, readAdminSession()?.token ?? tokenRef.current ?? token, 'range-instances:');
      if (!job?.id || (job.rangeInstanceId && job.rangeInstanceId !== instance.id)) return 'unknown';
      setInstancesByView((c) => ({ ...c, [listMode]: c[listMode].some((x) => x.id === instance.id) ? c[listMode].map((x) => (x.id === instance.id ? { ...x, status: 'pending_destroy', lastJobId: job.id } : x)) : [{ ...instance, status: 'pending_destroy', lastJobId: job.id }, ...c[listMode]] }));
      setJobsByView((c) => ({ ...c, [listMode]: [job, ...c[listMode].filter((x) => x.id !== job.id)] }));
      return 'accepted';
    } catch { return !isCurrent() ? 'stale' : persisted ? 'unknown' : 'storage_failed'; }
  }

  async function performListDestroyAction(instance: ExtendedRangeInstance) {
    if (!session.token || submittingRef.current || !canDestroyInstance(instance)) return;
    if (readRangeRecoveryIntent(recoveryScopeFor(instance.id))) { handleViewDetail(instance); return; }
    const context = actionContextRef.current, marker = createClientUuid();
    submittingRef.current = marker; setActionErrorMessage(null); setActionNotice(null); setIsSubmittingAction('destroy');
    try {
      const res = await submitDestroy(instance, () => isCurrentAction(context));
      if (!isCurrentAction(context)) return;
      if (res === 'unknown') setActionErrorMessage('回收请求结果尚未确认，请进入实例详情查询原请求。');
      else if (res === 'storage_failed') setActionErrorMessage('无法保存回收请求标识，请检查浏览器存储后重试。');
    } finally { if (mountedRef.current && actionContextRef.current === context) { if (submittingRef.current === marker) submittingRef.current = null; setIsSubmittingAction(null); } }
  }

  async function performBatchDestroy() {
    if (!session.token || !batchDestroyTarget || submittingRef.current || !batchDestroyTarget.instances.every(canDestroyInstance)) return;
    const target = batchDestroyTarget, context = actionContextRef.current, marker = createClientUuid();
    submittingRef.current = marker; setIsSubmittingAction('destroy'); setActionErrorMessage(null); setActionNotice(null);
    let accepted = 0, unknown = 0, processed = 0, skipped = target.skipped, storageFailed = false;
    try {
      for (const instance of target.instances) {
        if (!isCurrentAction(context)) return;
        const res = await submitDestroy(instance, () => isCurrentAction(context));
        if (!isCurrentAction(context)) return;
        processed++; setBatchProgress(processed);
        if (res === 'accepted') accepted++; else if (res === 'pending') skipped++; else if (res === 'unknown') unknown++; else if (res === 'storage_failed') { storageFailed = true; break; }
      }
      const summary = `批次“${target.name}”：已受理 ${accepted} 套回收请求${skipped ? `，跳过 ${skipped} 套处理中或待确认记录` : ''}。`;
      if (unknown || storageFailed) setActionErrorMessage(`${summary}${unknown ? ` ${unknown} 套结果待确认，请展开批次进入详情查询原请求，不要重复提交。` : ''}${storageFailed ? ` 浏览器无法保存回收标识，已停止后续提交，${target.instances.length - processed + 1} 套尚未提交。` : ''}`);
      else setActionNotice(`${summary}云端回收仍在进行，可展开查看各套实例状态。`);
    } finally { if (mountedRef.current && actionContextRef.current === context) { if (submittingRef.current === marker) submittingRef.current = null; setIsSubmittingAction(null); setBatchDestroyTarget(null); } }
  }

  const openExport = (group: RangeInstanceGroup) => {
    if (!canReadInstances || !group.instances.every(canUseFullInstance) || exportPendingRef.current) return;
    setIncludeCredentials(false); setExportError(null); setExportTarget(group);
  };

  async function exportInstances() {
    if (!session.token || !canReadInstances || !exportTarget || !exportTarget.instances.every(canUseFullInstance) || exportPendingRef.current || (includeCredentials && !exportTarget.instances.every(canExportCredentials))) return;
    const context = actionContextRef.current, target = exportTarget, marker = createClientUuid();
    exportPendingRef.current = marker; setExportPending(true); setExportError(null);
    try {
      const loadItem = async (instance: RangeInstance): Promise<RangeExportItem> => {
        const token = readAdminSession()?.token ?? tokenRef.current;
        if (!token) throw new Error('会话已失效，请重新登录。');
        const detail = await fetchRangeInstanceDetail(apiBaseUrl, token, instance.id);
        if (!isCurrentAction(context)) return { detail };
        if (detail.readOnly) throw new Error('当前仅可查看实例摘要。');
        if (detail.id !== instance.id) throw new Error('返回的编排实例与导出目标不符。');
        const access = includeCredentials ? await fetchRangeInstanceAccess(apiBaseUrl, token, instance.id) : undefined;
        if (!isCurrentAction(context)) return { detail, access };
        if (access && access.id !== instance.id) throw new Error('返回的访问数据与导出目标不符。');
        return { detail, access };
      };
      const items: RangeExportItem[] = [];
      if (target.instances.length > 0) {
        const first = await loadItem(target.instances[0]!);
        if (!isCurrentAction(context)) return;
        items.push(first);
        if (target.instances.length > 1) {
          const rest = await runWithConcurrency<RangeInstance, RangeExportItem>(target.instances.slice(1), 4, loadItem, () => !isCurrentAction(context));
          if (!isCurrentAction(context)) return;
          items.push(...rest);
        }
      }
      const { downloadRangeInstancesCsv, rangeInstancesCsv } = await import('@/lib/range-instance-export');
      if (!isCurrentAction(context)) return;
      downloadRangeInstancesCsv(target.name, rangeInstancesCsv(target.isBatch ? target.name : '', items, includeCredentials));
      setExportTarget(null);
    } catch (error) { if (isCurrentAction(context)) setExportError(`导出失败，未生成文件。${error instanceof Error ? error.message : '请稍后重试。'}`); }
    finally { if (exportPendingRef.current === marker) exportPendingRef.current = null; if (mountedRef.current && actionContextRef.current === context) setExportPending(false); }
  }

  if (!session.isReady) return null;
  if (!session.token) return <AdminRoutePlaceholder />;

  const setListModeWithUrl = (nextMode: RangeListMode) => {
    if (nextMode === listMode) return;
    setListMode(nextMode); setSelectedStatus('all'); setListPages((c) => ({ ...c, [nextMode]: 1 }));
    const next = new URLSearchParams(searchParams.toString()); next.delete('page'); next.delete('status');
    if (nextMode === 'history') next.set('view', 'history'); else next.delete('view');
    const q = next.toString(); window.history.replaceState(null, '', q ? `${window.location.pathname}?${q}` : window.location.pathname);
  };
  const retryListLoad = () => { setLoadingViews((c) => ({ ...c, [listMode]: true })); setListErrors((c) => ({ ...c, [listMode]: null })); setLoadAttempt((c) => c + 1); };
  const columns = listMode === 'history' ? RANGE_HISTORY_COLUMNS : RANGE_ACTIVE_COLUMNS;

  return (
    <div className={`admin-screen admin-pagination-screen range-list-screen ${styles.list}`}>
      {actionErrorMessage ? <AdminNotice tone="error" className="mb-3">{actionErrorMessage}</AdminNotice> : null}
      {actionNotice ? <AdminNotice tone="info" className="mb-3">{actionNotice}</AdminNotice> : null}

      <section data-workbench-directory="" className="admin-workbench-surface admin-pagination-surface">
        <AdminPageHeader
          action={<RangeInstanceCreateButton apiBaseUrl={apiBaseUrl} onCreated={retryListLoad} />}
          title="编排实例"
          overview={{
            label: '按当前实例状态筛选',
            metrics: activeStatusFilters.map(({ value, label, tone }) => ({
              label: value === 'destroy_failed' ? '待处理' : label, tone,
              value: loadedViews.active ? instancesByView.active.filter((i) => matchesStatus(i, value)).length : null,
              pressed: listMode === 'active' && selectedStatus === value,
              onClick: () => { setListModeWithUrl('active'); setSelectedStatus(listMode === 'active' && selectedStatus === value ? 'all' : value); setListPages((c) => ({ ...c, active: 1 })); },
            })),
          }}
        />
        <WorkbenchResourceContext />
        <div className="admin-workbench-list mt-4 flex min-h-0 flex-1 flex-col">
          <AdminListToolbar
            listTitle="实例清单"
            activeView={listMode}
            onSearchChange={(v) => { setSearchName(v); setListPages((c) => ({ ...c, [listMode]: 1 })); }}
            onViewChange={(v) => { if (v === 'active' || v === 'history') setListModeWithUrl(v); }}
            searchControls={<>
              {onOwnerChange && !creator ? <InstanceOwnerSelect owner={owner} onChange={onOwnerChange} /> : null}
              <InstanceSourceSelect source={source} onChange={onSourceChange} />
              <Select value={selectedStatus} onValueChange={(v) => { setSelectedStatus(v); setListPages((c) => ({ ...c, [listMode]: 1 })); }}>
                <SelectTrigger aria-label="筛选实例状态" className="min-w-36"><SelectValue /></SelectTrigger>
                <SelectContent align="start" className="cel-range-status-options" position="popper">
                  <SelectItem value="all">全部状态</SelectItem>
                  {(listMode === 'active' ? activeStatusFilters : historyStatusFilters).map(({ value, label }) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
                </SelectContent>
              </Select>
            </>}
            searchLabel="筛选实例名"
            searchPlaceholder={source === 'class' ? '搜索实例、班级、学员或任务' : '搜索实例名'}
            searchValue={searchName}
            views={[{ value: 'active', label: '实例列表' }, { value: 'history', label: '实例历史' }]}
          >
            <AdminPaginatedList className="mt-4" footer={visibleGroups.length ? <AdminPaginationControls label={`${listMode === 'history' ? '实例历史' : '实例列表'} 分页`} onPageSelect={(p) => setListPages((c) => ({ ...c, [listMode]: p }))} onPageSizeChange={(n) => { setPageSize(n); setListPages({ active: 1, history: 1 }); }} pageSize={pageSize} pagination={activePagination} /> : null}>
              <div className="range-instance-list-table w-full min-w-0" data-instance-table={listMode === 'history' ? 'range-history' : 'range-active'} data-list-mode={listMode}>
                <AdminDataTable rangeDirectory disableColumnCollapse columns={columns} contentVersion={tableContentVersions[listMode]} isRefreshing={isListLoading && hasLoadedList} label={listMode === 'history' ? '编排实例历史' : '编排实例列表'}>
                  {(tableColumns, visibleColumns) => {
                    if (!hasLoadedList && !listErrorMessage) return <TableLoadingState columnCount={tableColumns.length} label="正在加载编排实例" rowCount={5} />;
                    if (listErrorMessage && !hasLoadedList) return <AdminDataTableState columns={tableColumns} description={listErrorMessage} onRetry={retryListLoad} title="无法加载编排实例" variant="error" />;
                    const retainedErr = listErrorMessage && hasLoadedList ? <AdminDataTableRevalidationNotice columns={tableColumns} description={listErrorMessage} key="retained-list-error" onRetry={retryListLoad} /> : null;
                    if (!visibleGroups.length) return retainedErr ?? <AdminDataTableState columns={tableColumns} description={hasListFilters ? '试试其他关键词，或查看全部状态。' : listMode === 'history' ? '实例完成销毁或创建失败后，会自动沉淀到这里。' : '实例会在编排中心页生成后进入这里。'} title={hasListFilters ? '没有符合条件的实例' : listMode === 'history' ? '还没有历史实例' : '还没有编排实例'} variant="empty" />;

                    const toggleExpand = (id: string) => setExpandedBatches((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));
                    const renderRow = (instance: ExtendedRangeInstance, opts: { indented?: boolean; groupId?: string; expanded?: boolean; idSuffix?: string } = {}) => {
                      const { indented = false, groupId, expanded = false, idSuffix = '' } = opts;
                      const fullAccess = canUseFullInstance(instance), canOpenDetail = canViewDetail(instance), name = getInstanceDisplayName(instance);
                      const detailAction = canOpenDetail ? <Button id={`range-detail-${instance.id}${idSuffix}`} data-detail-opener="" onMouseEnter={() => prefetchDetail(instance)} onFocus={() => prefetchDetail(instance)} onClick={() => handleViewDetail(instance)} size="sm" type="button" variant="outline">查看详情</Button> : <span className="text-xs text-muted-foreground">仅列表可见</span>;
                      const fields = {
                        name: <>
                          <div className={styles.rangeNamePrimary}>
                            {!indented && groupId ? <Button aria-expanded={expanded} aria-label={`${expanded ? '收起' : '展开'}实例 ${name}`} className={styles.batchExpandButton} onClick={() => toggleExpand(groupId)} size="icon-xs" type="button" variant="ghost">{expanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}</Button> : null}
                            {canOpenDetail ? <AdminDataTableText asChild className={styles.rangeNameTitle}><button id={`range-name-${instance.id}${idSuffix}`} data-detail-opener="" type="button" title={name} className={`cursor-pointer admin-list-link ${styles.rangeNameLink}`} onClick={() => handleViewDetail(instance)}>{name}</button></AdminDataTableText> : <AdminDataTableText className={styles.rangeNameTitle}>{name}</AdminDataTableText>}
                            {!indented ? <BatchCountTag count={1} total={1} unit="套" /> : null}
                          </div>
                          <InstanceTeachingContext instance={instance} />
                        </>,
                        template: getInstanceTemplateLabel(instance),
                        status: <div className={styles.rangeStatusCell}><InstancePowerBadge instance={instance} /></div>,
                        createdAt: getInstanceCreatedAt(instance),
                        dnatPublicIp: isPlatformPortMappingMode(instance) ? <PlatformMappedEntryCell entries={instance.platformPortMappings} compactAddressOnly emptyText="暂无" /> : (instance.dnatPublicIp?.trim() || '暂无'),
                        createdBy: instance.createdBy?.trim() || '未记录',
                      };
                      const rowKey = idSuffix ? `${instance.id}${idSuffix}` : (groupId ?? instance.id);
                      const common = { name, indented, hasRowExpansion: Boolean(!indented && groupId), columns: tableColumns, visibleColumns, 'data-expanded': !indented && expanded ? true : undefined, 'data-row-kind': indented ? 'member' : 'single' };
                      if (listMode === 'history') {
                        const job = jobsByInstanceId.get(instance.id);
                        const endedAt = job?.finishedAt ?? job?.startedAt ?? null;
                        return <InstanceListRow key={rowKey} {...common} summaryColumn="timeRange" inlineColumns={indented ? ['dnatPublicIp', 'duration'] : ['duration', 'createdBy']} fields={{
                          ...fields,
                          timeRange: <CompactTimeRange startAt={instance.createdAt ?? job?.startedAt ?? null} endAt={endedAt} canReadEnd={canReadJobs} unavailableNode={historyJobUnavailable} />,
                          duration: canReadJobs ? getDurationLabel(instance.createdAt, endedAt) : historyJobUnavailable,
                          actions: <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="range-history-detail-action">{detailAction}{fullAccess && <Button aria-label={`导出靶场信息 ${name}`} onClick={() => openExport({ id: instance.id, name, isBatch: false, quantity: 1, instances: [instance] })} size="sm" type="button" variant="outline">导出</Button>}</div>,
                        }} />;
                      }
                      const pendingIntent = readRangeRecoveryIntent(recoveryScopeFor(instance.id));
                      const actionLabel = canDestroyInstance(instance) ? getInstanceActionLabel(instance) : null;
                      const statusActionLabel = ['pending_destroy', 'destroying'].includes(instance.status) ? '查看回收进度' : pendingIntent ? '确认回收状态' : null;
                      return <InstanceListRow key={rowKey} {...common} summaryColumn="createdAt" inlineColumns={indented ? ['dnatPublicIp', 'createdAt'] : ['template', 'createdBy']} fields={{
                        ...fields,
                        actions: <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="range-instance-actions">
                          {detailAction}
                          {fullAccess && <InstancePowerMenu apiBaseUrl={apiBaseUrl} token={session.token} scopeKey={actionScopeKey} target={{ kind: 'range', id: instance.id }} name={name} label="更多" sources={[instance]} showPowerActions={canControlInstances && instance.status === 'running' && !workspace?.isReadOnly && workspace?.capabilities?.powerControl !== false} disabled={isSubmittingAction !== null} onChanged={retryListLoad} destructive={actionLabel ? <DropdownMenuItem variant="destructive" disabled={workspace?.isReadOnly || Boolean(instance.powerControl?.phase)} onSelect={() => setConfirmDestroyTarget(instance)}><Trash2 aria-hidden="true" />{actionLabel}</DropdownMenuItem> : undefined}>
                            <DropdownMenuItem aria-label={`导出靶场信息 ${name}`} onSelect={() => openExport({ id: instance.id, name, isBatch: false, quantity: 1, instances: [instance] })}><Download aria-hidden="true" />导出靶场信息</DropdownMenuItem>
                            {statusActionLabel ? <DropdownMenuItem onSelect={() => handleViewDetail(instance)}>{statusActionLabel}</DropdownMenuItem> : null}
                          </InstancePowerMenu>}
                        </div>,
                      }} />;
                    };

                    const rows = pagedGroups.flatMap((group) => {
                      const expanded = expandedBatches.includes(group.id);
                      if (!group.isBatch) {
                        const i = group.instances[0]!;
                        return [renderRow(i, { groupId: group.id, expanded }), ...(expanded ? [renderRow(i, { indented: true, idSuffix: '-member' })] : [])];
                      }
                      const first = group.instances[0]!;
                      const hasMapped = group.instances.some(isPlatformPortMappingMode);
                      const ips = hasMapped
                        ? [...new Set(group.instances.flatMap((i) => (isPlatformPortMappingMode(i) ? (i.platformPortMappings ?? []).map((e) => e.accessAddress) : (i.dnatPublicIp?.trim() ? [i.dnatPublicIp.trim()] : []))))]
                        : [...new Set(group.instances.map((i) => i.dnatPublicIp?.trim()).filter(Boolean))];
                      const endedAt = group.instances.map((i) => jobsByInstanceId.get(i.id)).map((j) => j?.finishedAt ?? j?.startedAt).filter((v): v is string => Boolean(v)).sort((a, b) => Date.parse(b) - Date.parse(a))[0];
                      const closeable = group.instances.some((i) => canDestroyInstance(i) && !readRangeRecoveryIntent(recoveryScopeFor(i.id)));
                      const fullBatchAccess = group.instances.every(canUseFullInstance);
                      const busy = rangeBatchBusy(group.instances);
                      const header = (
                        <InstanceListRow
                          data-expanded={expanded || undefined} data-row-kind="batch" key={group.id} name={group.name} hasRowExpansion columns={tableColumns} visibleColumns={visibleColumns}
                          summaryColumn={listMode === 'history' ? 'timeRange' : 'createdAt'} inlineColumns={listMode === 'history' ? ['duration', 'createdBy'] : ['template', 'createdBy']}
                          fields={{
                            name: <div className={styles.rangeNamePrimary}><Button aria-expanded={expanded} aria-label={`${expanded ? '收起' : '展开'}批次 ${group.name}`} className={styles.batchExpandButton} onClick={() => toggleExpand(group.id)} size="icon-xs" type="button" variant="ghost">{expanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}</Button><AdminDataTableText asChild className={styles.rangeNameTitle}><strong title={group.name}>{group.name}</strong></AdminDataTableText><BatchCountTag count={group.instances.length} total={group.quantity} unit="套" /></div>,
                            createdBy: first.createdBy?.trim() || '未记录', template: getInstanceTemplateLabel(first),
                            status: <div className={styles.rangeStatusCell}><BatchStatusBadges instances={group.instances} /></div>,
                            dnatPublicIp: <span title={ips.join('、')}>{ips.length ? `${ips.length} 个${hasMapped ? '映射入口' : '公网入口'}` : '暂无'}</span>,
                            createdAt: getInstanceCreatedAt(first),
                            timeRange: <CompactTimeRange startAt={first.createdAt ?? null} endAt={endedAt ?? null} canReadEnd={canReadJobs} unavailableNode={historyJobUnavailable} />,
                            duration: canReadJobs ? getDurationLabel(first.createdAt, endedAt) : historyJobUnavailable,
                            actions: <div className="inline-flex flex-nowrap! items-center gap-1 whitespace-nowrap" data-slot="range-batch-actions">
                              {fullBatchAccess && <Button aria-label={`导出批次 ${group.name}`} onClick={() => openExport(group)} size="sm" type="button" variant="outline">导出</Button>}
                              {fullBatchAccess && listMode === 'active' && first.launchBatch && (source === 'all' || group.instances.length === group.quantity) && (canControlInstances || canDestroyInstances) ? (
                                <InstancePowerMenu apiBaseUrl={apiBaseUrl} token={session.token} scopeKey={actionScopeKey} target={{ kind: 'range_batch', id: first.launchBatch.id }} name={group.name} label="更多" sources={group.instances} showPowerActions={canControlInstances && workspace?.capabilities?.powerControl !== false} disabled={workspace?.isReadOnly || isSubmittingAction !== null} onChanged={retryListLoad} destructive={canDestroyInstances ? <DropdownMenuItem aria-label={`销毁批次 ${group.name}`} variant="destructive" disabled={busy || !closeable} title={busy ? '创建、更新或启停任务完成后，才能整批销毁。' : '仅销毁本批次中可回收的编排实例。'} onSelect={() => { const targets = group.instances.filter((i) => canDestroyInstance(i) && !readRangeRecoveryIntent(recoveryScopeFor(i.id))); if (!targets.length || busy || submittingRef.current || workspace?.isReadOnly) return; setBatchProgress(0); setBatchDestroyTarget({ name: group.name, instances: targets, skipped: group.instances.length - targets.length }); }}><Trash2 aria-hidden="true" />销毁整批</DropdownMenuItem> : undefined} />
                              ) : null}
                            </div>,
                          }}
                        />
                      );
                      return [header, ...(expanded ? group.instances.map((i) => renderRow(i, { indented: true })) : [])];
                    });
                    return retainedErr ? [retainedErr, ...rows] : rows;
                  }}
                </AdminDataTable>
              </div>
            </AdminPaginatedList>
          </AdminListToolbar>
        </div>
      </section>

      <RangeInstancesDialogs
        isPageActive={isPageActive}
        confirmDestroyTarget={confirmDestroyTarget} isConfirmingDestroy={isConfirmingDestroy} onCloseConfirmDestroy={() => setConfirmDestroyTarget(null)}
        onConfirmDestroy={() => {
          if (!confirmDestroyTarget || isConfirmingDestroy) return;
          const target = confirmDestroyTarget, context = actionContextRef.current;
          void (async () => { setIsConfirmingDestroy(true); try { await performListDestroyAction(target); } finally { if (mountedRef.current && actionContextRef.current === context) { setIsConfirmingDestroy(false); setConfirmDestroyTarget(null); } } })();
        }}
        batchDestroyTarget={batchDestroyTarget} isSubmittingAction={isSubmittingAction} batchProgress={batchProgress} canCloseBatchDestroy={!submittingRef.current}
        onCloseBatchDestroy={() => setBatchDestroyTarget(null)} onConfirmBatchDestroy={() => void performBatchDestroy()}
        exportTarget={exportTarget} canExportCredentialsForTarget={Boolean(exportTarget?.instances.every(canExportCredentials))}
        includeCredentials={includeCredentials} exportPending={exportPending} canCloseExport={!exportPendingRef.current} exportError={exportError}
        onIncludeCredentialsChange={setIncludeCredentials} onCloseExport={() => setExportTarget(null)} onConfirmExport={() => void exportInstances()}
      />
    </div>
  );
});
