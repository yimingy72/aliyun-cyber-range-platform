'use client';
import { createClientUuid } from '@/lib/client-uuid';

import { instanceHistoryJobs } from '@/lib/instance-history';

import { useAdminRouter } from '@/components/admin/shared/admin-route-link';
import { AdminRoutePlaceholder } from './shared/content-activity';
import { AdminNotice } from './shared/admin-notice';
import { memo, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Download, Trash2 } from 'lucide-react';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';

import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { instancePowerStatus } from '@/lib/instance-power-state';
import { InstancePowerBadge, InstancePowerMenu } from './instance-power-menu';
import { RangeInstanceCreateButton } from './range-instance-create-button';
import { BatchCountTag, BatchStatusBadges, CompactTimeRange, InstanceListRow } from './instance-list-row';
import { Checkbox } from '@/components/ui/checkbox';
import {
  fetchRangeInstances,
  fetchRangeInstanceDetail,
  fetchRangeInstanceAccess,
  triggerRangeAction,
} from '../../lib/admin-api';
import { canUseRangePermission } from '@/lib/admin-modules';
import { useAdminScreenCache } from '../../lib/admin-screen-cache';
import { readCloudWorkspaceSelection } from '@/lib/cloud-workspace-selection';
import { readAdminSession } from '@/lib/admin-auth-storage';
import { beginRangeRecoveryIntent, readRangeRecoveryIntent } from '@/lib/range-recovery-intent';
import { groupRangeInstances, rangeBatchBusy, type RangeInstanceGroup } from '@/lib/range-instance-batches';
import type { RangeExportItem } from '@/lib/range-instance-export';
import { runWithConcurrency } from '@/lib/async-concurrency';
import { scheduleVisibleTimeout } from '@/lib/visibility-polling';
import { useCloudWorkspace } from './cloud-workspace-provider';
import { formatAdminDateTime, isUnauthorizedAdminError } from '../../lib/admin-screen';
import type {
  ProvisionJob,
  RangeInstance,
} from '../../lib/admin-types';
import {
  AdminPaginationControls,

  getPagination,
  useAdminPageSize,
} from './admin-pagination';
import { ReadAdminRouteQuery, useAdminRouteIsActive, type AdminRouteQuery } from './admin-page-cache';
import { ConfirmActionDialog } from './shared/confirm-action-dialog';
import { AdminDialog } from './shared/admin-dialog';
import {
  AdminDataTable,
  AdminDataTableRevalidationNotice,
  AdminDataTableState,
  AdminDataTableText,
  type AdminDataColumn,
} from './shared/admin-data-table';
import { AdminListToolbar } from './shared/admin-list-toolbar';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { WorkbenchResourceContext, workbenchReturnHref } from './shared/workbench-resource-context';
import { AdminPageHeader } from './shared/admin-page-header';
import { TableLoadingState } from './shared/table-loading-state';
import { useAdminSession } from './use-admin-session';
import { InstanceSourceSelect, InstanceTeachingContext, useInstanceListScope } from './instance-source-filter';
import { rangeListPermissionSuffix, rangeListReturnHref } from '@/lib/instance-list-source';
import styles from './instance-list.module.css';
import { InstanceOwnerSelect } from './shared/instance-owner-select';
import {
  PlatformMappedEntryCell,
  isPlatformPortMappingMode,
} from './shared/platform-port-mappings';

type RangeInstancesScreenProps = {
  apiBaseUrl?: string;
};

type ExtendedRangeInstance = RangeInstance & {
  templateId?: string | null;
};

type ExtendedProvisionJob = ProvisionJob & {
  startedAt?: string | null;
  finishedAt?: string | null;
};

type RangeListMode = 'active' | 'history';

const activeStatusFilters = [
  { value: 'running', label: '运行中', tone: 'green' },
  { value: 'creating', label: '创建中', tone: 'blue' },
  { value: 'destroy_failed', label: '销毁失败', tone: 'red' },
] as const;
const historyStatusFilters = [
  { value: 'destroyed', label: '已销毁' },
  { value: 'create_failed', label: '创建失败' },
] as const;

function matchesStatus(instance: RangeInstance, filter: string) {
  if (filter === 'all') return true;
  if (filter === 'creating') return instance.status === 'creating' || instance.status === 'pending_create';
  if (filter === 'running') return instancePowerStatus(instance) === 'running';
  return instance.status === filter;
}

type RangeListRecord<T> = Record<RangeListMode, T>;

type RangeListSnapshot = {
  instances: ExtendedRangeInstance[];
  jobs: ExtendedProvisionJob[];
};

const RANGE_ACTIVE_COLUMNS: readonly AdminDataColumn[] = [
  { id: 'name', label: '实例 / 批次', priority: 'primary', width: '19.5%', minWidth: '8.5rem' },
  { id: 'template', label: '所属靶场', priority: 'tertiary', width: '15%', minWidth: '6.5rem' },
  { id: 'dnatPublicIp', label: '公网 IP', priority: 'secondary', width: '14%', minWidth: '6.75rem' },
  { id: 'createdAt', label: '创建时间', priority: 'secondary', width: '14.5%', minWidth: '7.5rem', align: 'left' },
  { id: 'createdBy', label: '创建人', priority: 'tertiary', width: '6.5%', minWidth: '3.5rem' },
  { id: 'status', label: '状态', priority: 'primary', width: '13%', minWidth: '6.25rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '17.5%', minWidth: '9rem' },
];

const RANGE_HISTORY_COLUMNS: readonly AdminDataColumn[] = [
  { id: 'name', label: '实例 / 批次', priority: 'primary', width: '17%', minWidth: '7.5rem' },
  { id: 'template', label: '所属靶场', priority: 'tertiary', width: '12.5%', minWidth: '5.75rem' },
  { id: 'dnatPublicIp', label: '公网 IP', priority: 'secondary', width: '13%', minWidth: '6.5rem' },
  { id: 'timeRange', label: '起止时间', priority: 'secondary', width: '17.5%', minWidth: '8.75rem' },
  { id: 'duration', label: '持续时长', priority: 'detail', width: '7.5%', minWidth: '4.25rem', align: 'left' },
  { id: 'createdBy', label: '创建人', priority: 'detail', width: '6%', minWidth: '3.5rem' },
  { id: 'status', label: '状态', priority: 'primary', width: '11.5%', minWidth: '5.75rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '15%', minWidth: '8rem' },
];

function readRangeListMode(value: string | null): RangeListMode {
  return value === 'history' ? 'history' : 'active';
}

function getInstanceTemplateLabel(
  instance: ExtendedRangeInstance,
) {
  return instance.templateNameSnapshot?.trim() || '未知靶场';
}

function getActionTrigger(instance: RangeInstance) {
  if (instance.status === 'destroy_failed') {
    return 'retry' as const;
  }

  return 'destroy' as const;
}

function getInstanceDisplayName(instance: ExtendedRangeInstance) {
  return instance.name?.trim() || instance.id;
}

function getInstanceCreatedAt(instance: ExtendedRangeInstance, recentJob?: ExtendedProvisionJob | null) {
  return formatAdminDateTime(instance.createdAt ?? recentJob?.startedAt ?? null);
}

function getInstanceActionLabel(instance: ExtendedRangeInstance) {
  if (instance.status === 'running') {
    return '销毁实例';
  }

  if (instance.status === 'destroy_failed') {
    return '销毁';
  }

  return null;
}

function isRangeInstanceHistoryStatus(status: string) {
  return status === 'destroyed' || status === 'create_failed';
}

function getDurationLabel(start?: string | null, end?: string | null) {
  if (!start || !end) {
    return '暂无';
  }

  const startedAt = new Date(start);
  const endedAt = new Date(end);

  if (Number.isNaN(startedAt.getTime()) || Number.isNaN(endedAt.getTime())) {
    return '暂无';
  }

  const durationMs = endedAt.getTime() - startedAt.getTime();

  if (durationMs <= 0) {
    return '暂无';
  }

  const totalMinutes = Math.floor(durationMs / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;

  if (hours > 0) {
    return `${hours} 小时 ${minutes} 分钟`;
  }

  return `${minutes} 分钟`;
}

export function RangeInstancesScreen(props: RangeInstancesScreenProps) {
  return <ReadAdminRouteQuery>{query => <RangeInstancesScreenRoute {...props} query={query} />}</ReadAdminRouteQuery>;
}

function RangeInstancesScreenRoute({ query, ...props }: RangeInstancesScreenProps & { query: AdminRouteQuery }) {
  const creatorScope = query.get('creator') === 'me' ? 'me' : '';
  const instanceId = query.get('instanceId') ?? undefined;
  const session = useAdminSession();
  const workspace = useCloudWorkspace()?.workspace;
  const authorizationScope = JSON.stringify([session.profile, workspace?.id, workspace?.isReadOnly, workspace?.capabilities]);
  const canManageOwners = session.profile?.rbacMode === 'enforce'
    ? session.profile.isPlatformManager === true || canUseRangePermission(session.profile, 'range.orchestration.read_all', { workspaceId: workspace?.id })
    : session.isAdmin;
  const scope = useInstanceListScope(query, useAdminRouteIsActive('/admin/ranges'), canManageOwners, session.profile?.rbacMode === 'enforce');
  const listScope = JSON.stringify([authorizationScope, scope.owner, scope.source, creatorScope, instanceId]);
  return <RangeInstancesScreenList key={listScope} {...props} {...scope} instanceId={instanceId} searchParams={query} />;
}

const RangeInstancesScreenList = memo(function RangeInstancesScreenList({
  apiBaseUrl = 'http://localhost:3001',
  owner,
  onOwnerChange,
  source,
  onSourceChange,
  instanceId,
  searchParams,
}: RangeInstancesScreenProps & ReturnType<typeof useInstanceListScope> & {
  instanceId?: string;
  searchParams: AdminRouteQuery;
}) {
  const router = useAdminRouter();
  const creator = searchParams.get('creator') === 'me' ? 'me' as const : undefined;
  const ownerSuffix = `${owner === 'all' ? ':all' : ''}${source === 'all' ? '' : `:source:${source}`}${creator ? ':created' : ''}${instanceId !== undefined ? `:id:${encodeURIComponent(instanceId)}` : ''}`;
  const session = useAdminSession();
  const workspace = useCloudWorkspace()?.workspace;
  const permissionContext = { workspaceId: workspace?.id ?? session.profile?.cloudWorkspaceId };
  const canReadInstances = canUseRangePermission(session.profile, 'range.orchestration.read', permissionContext);
  const canReadJobs = canReadInstances && canUseRangePermission(session.profile, 'range.job.read', permissionContext);
  const historyJobUnavailable = <AdminDataTableText tooltipContent="当前权限无法查看作业记录中的结束时间与运行时长。">无查看权限</AdminDataTableText>;
  const canReadCredentials = canReadInstances && canUseRangePermission(session.profile, 'range.credentials.read', permissionContext);
  const canControlInstances = canReadInstances && canUseRangePermission(session.profile, 'range.orchestration.control', permissionContext);
  const canDestroyInstances = canReadInstances && canUseRangePermission(session.profile, 'range.orchestration.destroy', permissionContext);
  const authorizationSuffix = rangeListPermissionSuffix(session.profile, workspace?.id);
  const canReadAll = session.profile?.rbacMode === 'enforce' && canUseRangePermission(session.profile, 'range.orchestration.read_all', permissionContext);
  const isManager = session.profile?.rbacMode === 'enforce' ? session.profile.isPlatformManager === true : session.profile?.role === 'admin';
  function canExportCredentials(instance: RangeInstance) {
    return canReadCredentials && canUseFullInstance(instance) && instance.source !== 'class' && instance.source !== 'unknown';
  }
  function canUseFullInstance(instance: RangeInstance) {
    if (instance.readOnly || (instance.source === 'class' || instance.source === 'unknown') && !isManager) return false;
    return session.profile?.rbacMode !== 'enforce' || session.profile.isPlatformManager === true || instance.ownerUserId === session.profile.id;
  }
  function canViewDetail(instance: RangeInstance) {
    return canReadInstances && (canUseFullInstance(instance) || canReadAll);
  }
  function canDestroyInstance(instance: RangeInstance) {
    return canDestroyInstances && canUseFullInstance(instance) && !workspace?.isReadOnly && Boolean(getInstanceActionLabel(instance))
      && !instance.powerControl?.phase && (instance.status !== 'destroy_failed' || canControlInstances);
  }
  const isPageActive = useAdminRouteIsActive('/admin/ranges');
  const actionSession = readAdminSession();
  const actionWorkspaceId = workspace?.id ?? readCloudWorkspaceSelection() ?? '';
  const actionScopeKey = JSON.stringify([apiBaseUrl, session.profile?.id, session.profile?.role, actionWorkspaceId, workspace?.isReadOnly, authorizationSuffix, session.token ? 1 : 0, session.sessionGeneration ?? actionSession?.sessionGeneration, isPageActive]);
  const tokenRef = useRef(session.token);
  tokenRef.current = session.token;
  const actionContextRef = useRef({ scope: actionScopeKey });
  if (actionContextRef.current.scope !== actionScopeKey) actionContextRef.current = { scope: actionScopeKey };
  const mountedRef = useRef(true);
  const submittingRef = useRef<string | null>(null);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  function recoveryScopeFor(instanceId: string) {
    return { apiBaseUrl, userId: session.profile?.id ?? '', workspaceId: actionWorkspaceId, rangeId: instanceId };
  }
  const pageActiveRef = useRef(isPageActive); pageActiveRef.current = isPageActive;
  const [listMode, setListMode] = useState<RangeListMode>(() => readRangeListMode(searchParams.get('view')));
  const screenCache = useAdminScreenCache();
  const cachedActiveSnapshot = screenCache?.read<RangeListSnapshot>(apiBaseUrl, session.token, `range-instances:active${ownerSuffix}${authorizationSuffix}`);
  const cachedHistorySnapshot = screenCache?.read<RangeListSnapshot>(apiBaseUrl, session.token, `range-instances:history${ownerSuffix}${authorizationSuffix}`);
  const [instancesByView, setInstancesByView] = useState<RangeListRecord<ExtendedRangeInstance[]>>(() => ({
    active: cachedActiveSnapshot?.data.instances ?? [],
    history: cachedHistorySnapshot?.data.instances ?? [],
  }));
  const [jobsByView, setJobsByView] = useState<RangeListRecord<ExtendedProvisionJob[]>>(() => ({
    active: cachedActiveSnapshot?.data.jobs ?? [],
    history: cachedHistorySnapshot?.data.jobs ?? [],
  }));
  const [searchName, setSearchName] = useState(() => searchParams.get('search')?.slice(0, 200) ?? '');
  const [selectedStatus, setSelectedStatus] = useState(() => {
    const status = searchParams.get('status');
    const options = listMode === 'history' ? historyStatusFilters : activeStatusFilters;
    return status && options.some(item => item.value === status) ? status : 'all';
  });
  const statusFilter = selectedStatus;
  const hasListFilters = Boolean(searchName.trim()) || statusFilter !== 'all';
  const [listErrors, setListErrors] = useState<RangeListRecord<string | null>>({
    active: null,
    history: null,
  });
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
  const [loadedViews, setLoadedViews] = useState<RangeListRecord<boolean>>({
    active: Boolean(cachedActiveSnapshot),
    history: Boolean(cachedHistorySnapshot),
  });
  const [tableContentVersions, setTableContentVersions] = useState<RangeListRecord<number>>({
    active: 0,
    history: 0,
  });
  const [loadingViews, setLoadingViews] = useState<RangeListRecord<boolean>>({
    active: !cachedActiveSnapshot,
    history: !cachedHistorySnapshot,
  });
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [isSubmittingAction, setIsSubmittingAction] = useState<'destroy' | null>(null);
  const [confirmDestroyTarget, setConfirmDestroyTarget] = useState<ExtendedRangeInstance | null>(null);
  const [isConfirmingDestroy, setIsConfirmingDestroy] = useState(false);
  useEffect(() => {
    submittingRef.current = null; setIsSubmittingAction(null); setIsConfirmingDestroy(false); setConfirmDestroyTarget(null); setActionErrorMessage(null);
    setBatchDestroyTarget(null); setExpandedBatches([]); setActionNotice(null); setExportTarget(null); setExportPending(false); setExportError(null);
    exportPendingRef.current = null;
  }, [actionScopeKey]);
  const [listPages, setListPages] = useState<Record<RangeListMode, number>>(() => {
    const page = Number(searchParams.get('page'));
    return { active: 1, history: 1, [listMode]: Number.isSafeInteger(page) && page > 1 ? page : 1 };
  });
  const { pageSize, setPageSize } = useAdminPageSize();

  function markTableContentUpdated(view: RangeListMode) {
    setTableContentVersions((current) => ({
      ...current,
      [view]: current[view] + 1,
    }));
  }

  async function reloadRangeInstanceRows(token: string, nextListMode: RangeListMode, force = false) {
    const load = async (): Promise<RangeListSnapshot> => {
      const withHistory = nextListMode === 'history' && canReadJobs;
      const nextInstances = await fetchRangeInstances(apiBaseUrl, token, {
        view: nextListMode === 'history' ? 'history' : 'active',
        ...(owner === 'all' ? { owner } : {}),
        ...(source === 'all' ? {} : { source }),
        ...(creator ? { creator } : {}),
        ...(instanceId !== undefined ? { instanceId } : {}),
        ...(withHistory ? { historyJobs: true } : {}),
      });

      const matchingInstances = nextInstances.filter(instance => (source === 'all' || instance.source === source)
        && (instanceId === undefined || instance.id === instanceId));
      return {
        // An exact link offers just the member's actions even if it is the only member in a batch.
        instances: instanceId === undefined ? matchingInstances : matchingInstances.map(instance => ({ ...instance, launchBatch: null })),
        jobs: withHistory ? await instanceHistoryJobs(matchingInstances, apiBaseUrl, token, 'range') : [],
      };
    };

    return screenCache
      ? screenCache.load(apiBaseUrl, token, `range-instances:${nextListMode}${ownerSuffix}${authorizationSuffix}`, load, { force })
      : load();
  }

  useEffect(() => {
    if (!isPageActive || !session.isReady) {
      return;
    }

    if (!session.token || !canReadInstances) {
      setInstancesByView({ active: [], history: [] });
      setJobsByView({ active: [], history: [] });
      setListErrors({ active: null, history: null });
      setActionErrorMessage(null);
      setLoadedViews({ active: false, history: false });
      setTableContentVersions({ active: 0, history: 0 });
      setLoadingViews({ active: false, history: false });
      return;
    }

    const token = session.token;
    let isActive = true;
    function loadView(view: RangeListMode, force = false) {
      const cachedSnapshot = screenCache?.read<RangeListSnapshot>(apiBaseUrl, token, `range-instances:${view}${ownerSuffix}${authorizationSuffix}`);
      function applySnapshot(snapshot: RangeListSnapshot) {
        setInstancesByView((current) => ({ ...current, [view]: snapshot.instances }));
        setJobsByView((current) => ({ ...current, [view]: snapshot.jobs }));
        setLoadedViews((current) => ({ ...current, [view]: true }));
      }

      setListErrors((current) => ({ ...current, [view]: null }));
      if (cachedSnapshot?.isFresh && !force) {
        applySnapshot(cachedSnapshot.data);
        setLoadingViews((current) => ({ ...current, [view]: false }));
        return;
      }

      setLoadingViews((current) => ({ ...current, [view]: true }));
      void reloadRangeInstanceRows(token, view, force)
        .then((nextSnapshot) => {
          if (!isActive) return;
          applySnapshot(nextSnapshot);
          markTableContentUpdated(view);
          if (force) setLoadAttempt(0);
        })
        .catch((error: unknown) => {
          if (!isActive) return;
          if (isUnauthorizedAdminError(error)) {
            session.logout();
            router.replace('/admin/login');
            return;
          }
          setListErrors((current) => ({
            ...current,
            [view]: '靶场实例加载失败，请刷新页面后重试。',
          }));
        })
        .finally(() => {
          if (isActive) setLoadingViews((current) => ({ ...current, [view]: false }));
        });
    }

    loadView(listMode, loadAttempt > 0);
    if (listMode === 'history') loadView('active');

    return () => {
      isActive = false;
    };
  }, [apiBaseUrl, canReadInstances, canReadJobs, isPageActive, listMode, loadAttempt, router, screenCache, session.isReady, session.token]);

  const currentJobs = jobsByView[listMode];
  const currentInstances = instancesByView[listMode];
  const isListLoading = loadingViews[listMode];
  const hasLoadedList = loadedViews[listMode];
  const listErrorMessage = listErrors[listMode];

  const jobsByInstanceId = useMemo(() => {
    const map = new Map<string, ExtendedProvisionJob>();

    for (const job of currentJobs) {
      if (!map.has(job.rangeInstanceId)) {
        map.set(job.rangeInstanceId, job as ExtendedProvisionJob);
      }
    }

    return map;
  }, [currentJobs]);

  const visibleListInstances = useMemo(() => {
    const matchingModeInstances = currentInstances.filter((instance) =>
      listMode === 'history' ? isRangeInstanceHistoryStatus(instance.status) : !isRangeInstanceHistoryStatus(instance.status),
    );

    return matchingModeInstances;
  }, [currentInstances, listMode]);
  const deferredSearchName = useDeferredValue(searchName);
  const visibleGroups = useMemo(() =>
    groupRangeInstances(visibleListInstances, deferredSearchName)
      .filter((group) => group.instances.some((instance) => matchesStatus(instance, statusFilter))),
  [visibleListInstances, deferredSearchName, statusFilter]);

  useEffect(() => {
    if (!session.token || !isPageActive || listMode !== 'active' || isSubmittingAction !== null
      || !currentInstances.some(instance => Boolean(instance.powerControl?.phase) || instance.launchBatch && ['pending_create', 'creating', 'pending_destroy', 'destroying', 'pending_update', 'updating'].includes(instance.status))) return;
    let live = true;
    const context = actionContextRef.current;
    let cancelTimer: (() => void) | undefined;
    const refresh = async () => {
      try {
        const snapshot = await reloadRangeInstanceRows(session.token!, 'active', true);
        if (!live || !isCurrentAction(context)) return;
        if (JSON.stringify(snapshot.instances) !== JSON.stringify(currentInstances)) {
          setInstancesByView(current => ({ ...current, active: snapshot.instances }));
          markTableContentUpdated('active');
        }
        setListErrors(current => ({ ...current, active: null }));
      } catch (error) {
        if (!live || !isCurrentAction(context)) return;
        if (isUnauthorizedAdminError(error)) { session.logout(); router.replace('/admin/login'); }
        else setListErrors(current => ({ ...current, active: '批次状态刷新失败，已保留现有记录，请稍后重试。' }));
      } finally { if (live) cancelTimer = scheduleVisibleTimeout(() => void refresh(), 5000); }
    };
    cancelTimer = scheduleVisibleTimeout(() => void refresh(), 5000);
    return () => { live = false; cancelTimer?.(); };
  }, [apiBaseUrl, actionScopeKey, currentInstances, isPageActive, isSubmittingAction, listMode, router, screenCache, session.token]);

  const activePagination = getPagination(visibleGroups.length, listPages[listMode], pageSize);
  const pagedGroups = visibleGroups.slice(activePagination.startIndex, activePagination.endIndex);

  useEffect(() => {
    if (loadedViews[listMode] && listPages[listMode] !== activePagination.page) {
      setListPages((current) => ({
        ...current,
        [listMode]: activePagination.page,
      }));
    }
  }, [activePagination.page, listMode, listPages, loadedViews]);

  function handlePageSizeChange(nextValue: 20 | 50 | 100) {
    setPageSize(nextValue);
    setListPages({ active: 1, history: 1 });
  }

  function upsertInstanceInSnapshot(instance: ExtendedRangeInstance) {
    setInstancesByView((current) => {
      const currentInstances = current[listMode];

      return {
        ...current,
        [listMode]: currentInstances.some((item) => item.id === instance.id)
          ? currentInstances.map((item) => (item.id === instance.id ? { ...item, ...instance } : item))
          : [instance, ...currentInstances],
      };
    });
  }

  function upsertJobInSnapshot(job: ExtendedProvisionJob) {
    setJobsByView((current) => ({
      ...current,
      [listMode]: [job, ...current[listMode].filter((item) => item.id !== job.id)],
    }));
  }

  function prefetchDetail(instance: RangeInstance) {
    if (!canViewDetail(instance)) return;
    const instanceId = instance.id;
    router.prefetch?.(`/admin/ranges/${instanceId}`);
    if (session.token && canReadInstances && session.profile?.rbacMode !== 'enforce' && screenCache) {
      void screenCache.load(apiBaseUrl, session.token, `range-instance-detail:${instanceId}:${session.profile?.id ?? 'current-session'}:${session.profile?.role ?? ''}`,
        () => fetchRangeInstanceDetail(apiBaseUrl, session.token!, instanceId)).catch(() => {});
    }
  }

  function handleViewDetail(instance: RangeInstance) {
    if (!canViewDetail(instance)) return;
    prefetchDetail(instance);
    const instanceId = instance.id;
    const returnTo = workbenchReturnHref(searchParams.get('returnTo'));
    const detailQuery = new URLSearchParams();
    if (returnTo) detailQuery.set('returnTo', returnTo);
    if (returnTo || source !== 'all' || owner === 'all' || listMode === 'history' || creator || hasListFilters || activePagination.page > 1 || searchParams.has('instanceId') || searchParams.has('owner')) {
      const listFilters = new URLSearchParams({ source, view: listMode });
      if (onOwnerChange) listFilters.set('owner', owner);
      if (creator) listFilters.set('creator', creator);
      if (searchName.trim()) listFilters.set('search', searchName);
      if (statusFilter !== 'all') listFilters.set('status', statusFilter);
      if (activePagination.page > 1) listFilters.set('page', String(activePagination.page));
      const targetId = searchParams.get('instanceId');
      if (targetId) listFilters.set('instanceId', targetId);
      detailQuery.set('listReturnTo', rangeListReturnHref(listFilters));
    }
    router.push(`/admin/ranges/${instanceId}${detailQuery.size ? `?${detailQuery}` : ''}`);
  }

  function isCurrentAction(context: { scope: string }) {
    const selected = readCloudWorkspaceSelection(session.profile?.id);
    const currentSession = readAdminSession();
    return mountedRef.current && pageActiveRef.current && actionContextRef.current === context && (!selected || selected === actionWorkspaceId)
      && (!actionSession || currentSession?.profile.id === actionSession.profile.id && currentSession.sessionGeneration === actionSession.sessionGeneration);
  }

  async function submitDestroy(instance: RangeInstance, isCurrent: () => boolean) {
    if (!canDestroyInstance(instance)) return 'pending';
    const recoveryScope = recoveryScopeFor(instance.id);
    if (readRangeRecoveryIntent(recoveryScope)) return 'pending';
    let persisted = false;
    try {
      const intent = beginRangeRecoveryIntent(recoveryScope, getActionTrigger(instance));
      persisted = true;
      const activeToken = readAdminSession()?.token ?? tokenRef.current;
      if (!activeToken) return 'unauthorized';
      const job = (await triggerRangeAction(apiBaseUrl, activeToken, instance.id, intent.trigger, intent.key)) as ExtendedProvisionJob | null;
      if (!isCurrent()) return 'stale';
      screenCache?.invalidate(apiBaseUrl, readAdminSession()?.token ?? tokenRef.current ?? activeToken, 'range-instances:');
      if (!job?.id || job.rangeInstanceId && job.rangeInstanceId !== instance.id) return 'unknown';
      upsertInstanceInSnapshot({ ...instance, status: 'pending_destroy', lastJobId: job.id });
      upsertJobInSnapshot(job);
      return 'accepted';
    } catch (error) {
      if (!isCurrent()) return 'stale';
      if (isUnauthorizedAdminError(error)) return 'unauthorized';
      return persisted ? 'unknown' : 'storage_failed';
    }
  }

  async function performListDestroyAction(instance: ExtendedRangeInstance) {
    if (!session.token || submittingRef.current || !canDestroyInstance(instance)) return;
    if (readRangeRecoveryIntent(recoveryScopeFor(instance.id))) { handleViewDetail(instance); return; }
    const context = actionContextRef.current;
    const marker = createClientUuid(); submittingRef.current = marker;
    setActionErrorMessage(null); setActionNotice(null); setIsSubmittingAction('destroy');
    try {
      const result = await submitDestroy(instance, () => isCurrentAction(context));
      if (!isCurrentAction(context)) return;
      if (result === 'unauthorized') { session.logout(); router.replace('/admin/login'); }
      else if (result === 'unknown') setActionErrorMessage('回收请求结果尚未确认，请进入实例详情查询原请求。');
      else if (result === 'storage_failed') setActionErrorMessage('无法保存回收请求标识，请检查浏览器存储后重试。');
    } finally {
      if (mountedRef.current && actionContextRef.current === context) {
        if (submittingRef.current === marker) submittingRef.current = null;
        setIsSubmittingAction(null);
      }
    }
  }

  function openBatchDestroy(group: RangeInstanceGroup) {
    const targets = group.instances.filter(instance => canDestroyInstance(instance) && !readRangeRecoveryIntent(recoveryScopeFor(instance.id)));
    if (!targets.length || rangeBatchBusy(group.instances) || submittingRef.current || workspace?.isReadOnly) return;
    setBatchProgress(0);
    setBatchDestroyTarget({ name: group.name, instances: targets, skipped: group.instances.length - targets.length });
  }

  async function performBatchDestroy() {
    if (!session.token || !batchDestroyTarget || submittingRef.current || !batchDestroyTarget.instances.every(canDestroyInstance)) return;
    const target = batchDestroyTarget, context = actionContextRef.current;
    const marker = createClientUuid(); submittingRef.current = marker;
    setIsSubmittingAction('destroy'); setActionErrorMessage(null); setActionNotice(null);
    let accepted = 0, unknown = 0, processed = 0, skipped = target.skipped, storageFailed = false;
    try {
      for (const instance of target.instances) {
        if (!isCurrentAction(context)) return;
        const result = await submitDestroy(instance, () => isCurrentAction(context));
        if (!isCurrentAction(context)) return;
        if (result === 'unauthorized') { session.logout(); router.replace('/admin/login'); return; }
        processed++;
        setBatchProgress(processed);
        if (result === 'accepted') accepted++;
        else if (result === 'pending') skipped++;
        else if (result === 'unknown') unknown++;
        else if (result === 'storage_failed') { storageFailed = true; break; }
      }
      const summary = `批次“${target.name}”：已受理 ${accepted} 套回收请求${skipped ? `，跳过 ${skipped} 套处理中或待确认记录` : ''}。`;
      if (unknown || storageFailed) {
        setActionErrorMessage(`${summary}${unknown ? ` ${unknown} 套结果待确认，请展开批次进入详情查询原请求，不要重复提交。` : ''}${storageFailed ? ` 浏览器无法保存回收标识，已停止后续提交，${target.instances.length - processed + 1} 套尚未提交。` : ''}`);
      } else setActionNotice(`${summary}云端回收仍在进行，可展开查看各套实例状态。`);
    } finally {
      if (mountedRef.current && actionContextRef.current === context) {
        if (submittingRef.current === marker) submittingRef.current = null;
        setIsSubmittingAction(null); setBatchDestroyTarget(null);
      }
    }
  }

  function openExport(group: RangeInstanceGroup) {
    if (!canReadInstances || !group.instances.every(canUseFullInstance) || exportPendingRef.current) return;
    setIncludeCredentials(false); setExportError(null); setExportTarget(group);
  }

  function openInstanceExport(instance: RangeInstance) {
    openExport({ id: instance.id, name: getInstanceDisplayName(instance), isBatch: false, quantity: 1, instances: [instance] });
  }

  async function exportInstances() {
    if (!session.token || !canReadInstances || !exportTarget || !exportTarget.instances.every(canUseFullInstance) || exportPendingRef.current || includeCredentials && !exportTarget.instances.every(canExportCredentials)) return;
    const context = actionContextRef.current, target = exportTarget;
    const marker = createClientUuid(); exportPendingRef.current = marker;
    setExportPending(true); setExportError(null);
    try {
      const loadExportItem = async (instance: RangeInstance): Promise<RangeExportItem> => {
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
        // Verify access/workspace scope on the first item before fanning out concurrently.
        const first = await loadExportItem(target.instances[0]!);
        if (!isCurrentAction(context)) return;
        items.push(first);
        if (target.instances.length > 1) {
          const rest = await runWithConcurrency<RangeInstance, RangeExportItem>(
            target.instances.slice(1),
            4,
            loadExportItem,
            () => !isCurrentAction(context),
          );
          if (!isCurrentAction(context)) return;
          items.push(...rest);
        }
      }
      const { downloadRangeInstancesCsv, rangeInstancesCsv } = await import('@/lib/range-instance-export');
      if (!isCurrentAction(context)) return;
      downloadRangeInstancesCsv(target.name, rangeInstancesCsv(target.isBatch ? target.name : '', items, includeCredentials));
      setExportTarget(null);
    } catch (error) {
      if (!isCurrentAction(context)) return;
      if (isUnauthorizedAdminError(error)) { session.logout(); router.replace('/admin/login'); }
      else setExportError(`导出失败，未生成文件。${error instanceof Error ? error.message : '请稍后重试。'}`);
    } finally {
      if (exportPendingRef.current === marker) exportPendingRef.current = null;
      if (mountedRef.current && actionContextRef.current === context) setExportPending(false);
    }
  }

  if (!session.isReady) {
    return null;
  }

  if (!session.token) {
    return <AdminRoutePlaceholder />;
  }

  const isInitialLoading = !hasLoadedList && !listErrorMessage;
  const isRefreshing = isListLoading && hasLoadedList;
  const shouldShowTableError = Boolean(listErrorMessage && !hasLoadedList);
  const columns = listMode === 'history' ? RANGE_HISTORY_COLUMNS : RANGE_ACTIVE_COLUMNS;

  function setListModeWithUrl(nextListMode: RangeListMode) {
    if (nextListMode === listMode) {
      return;
    }

    setListMode(nextListMode);
    setSelectedStatus('all');
    setListPages(current => ({ ...current, [nextListMode]: 1 }));

    const nextSearchParams = new URLSearchParams(searchParams.toString());
    nextSearchParams.delete('page');
    nextSearchParams.delete('status');
    if (nextListMode === 'history') {
      nextSearchParams.set('view', 'history');
    } else {
      nextSearchParams.delete('view');
    }

    const nextQuery = nextSearchParams.toString();
    window.history.replaceState(
      null,
      '',
      nextQuery ? `${window.location.pathname}?${nextQuery}` : window.location.pathname,
    );
  }

  function retryListLoad() {
    setLoadingViews((current) => ({
      ...current,
      [listMode]: true,
    }));
    setListErrors((current) => ({
      ...current,
      [listMode]: null,
    }));
    setLoadAttempt((current) => current + 1);
  }

  const createAction = <RangeInstanceCreateButton apiBaseUrl={apiBaseUrl} onCreated={retryListLoad} />;

  return (
    <div className={`admin-screen admin-pagination-screen range-list-screen ${styles.list}`}>
      {actionErrorMessage ? <AdminNotice tone="error" className="mb-3">{actionErrorMessage}</AdminNotice> : null}
      {actionNotice ? <AdminNotice tone="info" className="mb-3">{actionNotice}</AdminNotice> : null}

      <section data-workbench-directory="" className="admin-workbench-surface admin-pagination-surface">
        <AdminPageHeader
          action={createAction}
          title="编排实例"
          overview={{
            label: '按当前实例状态筛选',
            metrics: activeStatusFilters.map(({ value, label, tone }) => ({
              label: value === 'destroy_failed' ? '待处理' : label,
              tone,
              value: loadedViews.active ? instancesByView.active.filter((instance) => matchesStatus(instance, value)).length : null,
              pressed: listMode === 'active' && statusFilter === value,
              onClick: () => {
                setListModeWithUrl('active');
                setSelectedStatus(listMode === 'active' && statusFilter === value ? 'all' : value);
                setListPages(current => ({ ...current, active: 1 }));
              },
            })),
          }}
        />
        <WorkbenchResourceContext />

        <div className="admin-workbench-list mt-4 flex min-h-0 flex-1 flex-col">
          <AdminListToolbar
            listTitle="实例清单"
            activeView={listMode}
            onSearchChange={value => { setSearchName(value); setListPages(current => ({ ...current, [listMode]: 1 })); }}
            onViewChange={(value) => {
              if (value === 'active' || value === 'history') {
                setListModeWithUrl(value);
              }
            }}
            searchControls={<>
              {onOwnerChange && !creator ? <InstanceOwnerSelect owner={owner} onChange={onOwnerChange} /> : null}
              <InstanceSourceSelect source={source} onChange={onSourceChange} />
              <Select value={statusFilter} onValueChange={value => { setSelectedStatus(value); setListPages(current => ({ ...current, [listMode]: 1 })); }}>
                <SelectTrigger aria-label="筛选实例状态" className="min-w-36"><SelectValue /></SelectTrigger>
                <SelectContent align="start" className="cel-range-status-options" position="popper">
                  <SelectItem value="all">全部状态</SelectItem>
                  {(listMode === 'active' ? activeStatusFilters : historyStatusFilters).map(({ value, label }) =>
                    <SelectItem key={value} value={value}>{label}</SelectItem>,
                  )}
                </SelectContent>
              </Select>
            </>}
            searchLabel="筛选实例名"
            searchPlaceholder={source === 'class' ? '搜索实例、班级、学员或任务' : '搜索实例名'}
            searchValue={searchName}
            views={[
              { value: 'active', label: '实例列表' },
              { value: 'history', label: '实例历史' },
            ]}
          >
            <AdminPaginatedList
              className="mt-4"
              footer={
                visibleGroups.length ? (
                  <AdminPaginationControls
                    label={`${listMode === 'history' ? '实例历史' : '实例列表'} 分页`}
                    onPageSelect={(pageNumber) =>
                      setListPages((current) => ({
                        ...current,
                        [listMode]: pageNumber,
                      }))
                    }
                    onPageSizeChange={handlePageSizeChange}
                    pageSize={pageSize}
                    pagination={activePagination}
                  />
                ) : null
              }
            >
              <div className="range-instance-list-table w-full min-w-0" data-instance-table={listMode === 'history' ? 'range-history' : 'range-active'} data-list-mode={listMode}><AdminDataTable rangeDirectory disableColumnCollapse
                columns={columns}
                contentVersion={tableContentVersions[listMode]}
                isRefreshing={isRefreshing}
                label={listMode === 'history' ? '编排实例历史' : '编排实例列表'}
              >
                {(tableColumns, visibleColumns) => {
                  if (isInitialLoading) {
                    return (
                      <TableLoadingState
                        columnCount={tableColumns.length}
                        label="正在加载编排实例"
                        rowCount={5}
                      />
                    );
                  }

                  if (shouldShowTableError && listErrorMessage) {
                    return (
                      <AdminDataTableState
                        columns={tableColumns}
                        description={listErrorMessage}
                        onRetry={retryListLoad}
                        title="无法加载编排实例"
                        variant="error"
                      />
                    );
                  }

                  const retainedErrorRow = listErrorMessage && hasLoadedList ? (
                    <AdminDataTableRevalidationNotice
                      columns={tableColumns}
                      description={listErrorMessage}
                      key="retained-list-error"
                      onRetry={retryListLoad}
                    />
                  ) : null;

                  if (!visibleGroups.length) {
                    return retainedErrorRow ?? (
                      <AdminDataTableState
                        columns={tableColumns}
                        description={
                          hasListFilters ? '试试其他关键词，或查看全部状态。' : listMode === 'history'
                            ? '实例完成销毁或创建失败后，会自动沉淀到这里。'
                            : '实例会在编排中心页生成后进入这里。'
                        }
                        title={hasListFilters ? '没有符合条件的实例' : listMode === 'history' ? '还没有历史实例' : '还没有编排实例'}
                        variant="empty"
                      />
                    );
                  }

                  const toggleGroupExpanded = (groupId: string) => {
                    setExpandedBatches(current =>
                      current.includes(groupId) ? current.filter(id => id !== groupId) : [...current, groupId],
                    );
                  };
                  const renderInstanceRow = (
                    instance: ExtendedRangeInstance,
                    options: { indented?: boolean; groupId?: string; expanded?: boolean; idSuffix?: string } = {},
                  ) => {
                    const { indented = false, groupId, expanded = false, idSuffix = '' } = options;
                    const fullAccess = canUseFullInstance(instance);
                    const canOpenDetail = canViewDetail(instance);
                    const name = getInstanceDisplayName(instance);
                    const detailName = canOpenDetail ? (
                      <AdminDataTableText asChild className={styles.rangeNameTitle}>
                        <button
                          id={`range-name-${instance.id}${idSuffix}`}
                          data-detail-opener=""
                          type="button"
                          title={name}
                          className={`cursor-pointer admin-list-link ${styles.rangeNameLink}`}
                          onClick={() => handleViewDetail(instance)}
                        >
                          {name}
                        </button>
                      </AdminDataTableText>
                    ) : <AdminDataTableText className={styles.rangeNameTitle}>{name}</AdminDataTableText>;
                    const detailAction = canOpenDetail ? (
                      <Button id={`range-detail-${instance.id}${idSuffix}`} data-detail-opener="" onMouseEnter={() => prefetchDetail(instance)} onFocus={() => prefetchDetail(instance)} onClick={() => handleViewDetail(instance)} size="sm" type="button" variant="outline">查看详情</Button>
                    ) : <span className="text-xs text-muted-foreground">仅列表可见</span>;

                    const fields = {
                      name: (
                        <>
                          <div className={styles.rangeNamePrimary}>
                            {!indented && groupId ? (
                              <Button
                                aria-expanded={expanded}
                                aria-label={`${expanded ? '收起' : '展开'}实例 ${name}`}
                                className={styles.batchExpandButton}
                                onClick={() => toggleGroupExpanded(groupId)}
                                size="icon-xs"
                                type="button"
                                variant="ghost"
                              >
                                {expanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
                              </Button>
                            ) : null}
                            {detailName}
                            {!indented ? <BatchCountTag count={1} total={1} unit="套" /> : null}
                          </div>
                          <InstanceTeachingContext instance={instance} />
                        </>
                      ),
                      template: getInstanceTemplateLabel(instance),
                      status: <div className={styles.rangeStatusCell}><InstancePowerBadge instance={instance} /></div>,
                      createdAt: getInstanceCreatedAt(instance),
                      dnatPublicIp: isPlatformPortMappingMode(instance)
                        ? <PlatformMappedEntryCell entries={instance.platformPortMappings} compactAddressOnly emptyText="暂无" />
                        : (instance.dnatPublicIp?.trim() || '暂无'),
                      createdBy: instance.createdBy?.trim() || '未记录',
                    };
                    const rowKey = idSuffix ? `${instance.id}${idSuffix}` : (groupId ?? instance.id);
                    const rowKind = indented ? 'member' : 'single';
                    const rowExpanded = !indented && expanded ? true : undefined;
                    if (listMode === 'history') {
                      const recentJob = jobsByInstanceId.get(instance.id);
                      const endedAt = recentJob?.finishedAt ?? recentJob?.startedAt ?? null;

                      return (
                        <InstanceListRow key={rowKey} name={name} indented={indented} hasRowExpansion={Boolean(!indented && groupId)} columns={tableColumns}
                          data-expanded={rowExpanded}
                          data-row-kind={rowKind}
                          visibleColumns={visibleColumns} summaryColumn="timeRange"
                          inlineColumns={indented ? ['dnatPublicIp', 'duration'] : ['duration', 'createdBy']}
                          fields={{
                            ...fields,
                            timeRange: <CompactTimeRange startAt={instance.createdAt ?? recentJob?.startedAt ?? null} endAt={endedAt} canReadEnd={canReadJobs} unavailableNode={historyJobUnavailable} />,
                            duration: canReadJobs ? getDurationLabel(instance.createdAt, endedAt) : historyJobUnavailable,
                            actions: <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="range-history-detail-action">
                              {detailAction}
                              {fullAccess && <Button aria-label={`导出靶场信息 ${getInstanceDisplayName(instance)}`} onClick={() => openInstanceExport(instance)} size="sm" type="button" variant="outline">导出</Button>}
                            </div>,
                          }} />
                      );
                    }

                    const pendingIntent = readRangeRecoveryIntent(recoveryScopeFor(instance.id));
                    const actionLabel = canDestroyInstance(instance) ? getInstanceActionLabel(instance) : null;
                    const statusActionLabel = ['pending_destroy', 'destroying'].includes(instance.status)
                      ? '查看回收进度'
                      : pendingIntent ? '确认回收状态' : null;

                    return (
                      <InstanceListRow key={rowKey} name={name} indented={indented} hasRowExpansion={Boolean(!indented && groupId)} columns={tableColumns}
                        data-expanded={rowExpanded}
                        data-row-kind={rowKind}
                        visibleColumns={visibleColumns} summaryColumn="createdAt"
                        inlineColumns={indented ? ['dnatPublicIp', 'createdAt'] : ['template', 'createdBy']} fields={{
                          ...fields,
                          actions: <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="range-instance-actions">
                            {detailAction}
                            {fullAccess && <InstancePowerMenu apiBaseUrl={apiBaseUrl} token={session.token} scopeKey={actionScopeKey}
                              target={{ kind: 'range', id: instance.id }} name={getInstanceDisplayName(instance)} label="更多" sources={[instance]}
                              showPowerActions={canControlInstances && instance.status === 'running' && !workspace?.isReadOnly && (instance.cloudProvider ?? workspace?.provider) !== 'tencent_cloud' && workspace?.capabilities?.powerControl !== false}
                              disabled={isSubmittingAction !== null} onChanged={retryListLoad}
                              destructive={actionLabel ? <DropdownMenuItem variant="destructive" disabled={workspace?.isReadOnly || Boolean(instance.powerControl?.phase)}
                                onSelect={() => setConfirmDestroyTarget(instance)}><Trash2 aria-hidden="true" />{actionLabel}</DropdownMenuItem> : undefined}>
                              <DropdownMenuItem aria-label={`导出靶场信息 ${getInstanceDisplayName(instance)}`} onSelect={() => openInstanceExport(instance)}><Download aria-hidden="true" />导出靶场信息</DropdownMenuItem>
                              {statusActionLabel ? <DropdownMenuItem onSelect={() => void handleViewDetail(instance)}>{statusActionLabel}</DropdownMenuItem> : null}
                            </InstancePowerMenu>}
                          </div>,
                        }} />
                    );
                  };

                  const rows = pagedGroups.flatMap(group => {
                    const expanded = expandedBatches.includes(group.id);
                    if (!group.isBatch) {
                      const instance = group.instances[0];
                      return [
                        renderInstanceRow(instance, { groupId: group.id, expanded }),
                        ...(expanded ? [renderInstanceRow(instance, { indented: true, idSuffix: '-member' })] : []),
                      ];
                    }
                    const first = group.instances[0];
                    const hasPlatformMapped = group.instances.some(instance => isPlatformPortMappingMode(instance));
                    const publicIps = hasPlatformMapped
                      ? [...new Set(group.instances.flatMap(instance =>
                          isPlatformPortMappingMode(instance)
                            ? (instance.platformPortMappings ?? []).map(entry => entry.accessAddress)
                            : (instance.dnatPublicIp?.trim() ? [instance.dnatPublicIp.trim()] : []),
                        ))]
                      : [...new Set(group.instances.map(instance => instance.dnatPublicIp?.trim()).filter(Boolean))];
                    const endedAt = group.instances.map(instance => jobsByInstanceId.get(instance.id))
                      .map(job => job?.finishedAt ?? job?.startedAt).filter((value): value is string => Boolean(value))
                      .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
                    const closeable = group.instances.some(instance => canDestroyInstance(instance) && !readRangeRecoveryIntent(recoveryScopeFor(instance.id)));
                    const fullBatchAccess = group.instances.every(canUseFullInstance);
                    const busy = rangeBatchBusy(group.instances);
                    const header = <InstanceListRow data-expanded={expanded || undefined} data-row-kind="batch" key={group.id}
                      name={group.name} hasRowExpansion columns={tableColumns} visibleColumns={visibleColumns}
                      summaryColumn={listMode === 'history' ? 'timeRange' : 'createdAt'}
                      inlineColumns={listMode === 'history' ? ['duration', 'createdBy'] : ['template', 'createdBy']} fields={{
                        name: (
                          <div className={styles.rangeNamePrimary}>
                            <Button aria-expanded={expanded} aria-label={`${expanded ? '收起' : '展开'}批次 ${group.name}`} className={styles.batchExpandButton} onClick={() => toggleGroupExpanded(group.id)} size="icon-xs" type="button" variant="ghost">
                              {expanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
                            </Button>
                            <AdminDataTableText asChild className={styles.rangeNameTitle}><strong title={group.name}>{group.name}</strong></AdminDataTableText>
                            <BatchCountTag count={group.instances.length} total={group.quantity} unit="套" />
                          </div>
                        ),
                        createdBy: first.createdBy?.trim() || '未记录',
                        template: getInstanceTemplateLabel(first),
                        status: <div className={styles.rangeStatusCell}><BatchStatusBadges instances={group.instances} /></div>,
                        dnatPublicIp: <span title={publicIps.join('、')}>{publicIps.length ? `${publicIps.length} 个${hasPlatformMapped ? '映射入口' : '公网入口'}` : '暂无'}</span>,
                        createdAt: getInstanceCreatedAt(first),
                        timeRange: <CompactTimeRange startAt={first.createdAt ?? null} endAt={endedAt ?? null} canReadEnd={canReadJobs} unavailableNode={historyJobUnavailable} />,
                        duration: canReadJobs ? getDurationLabel(first.createdAt, endedAt) : historyJobUnavailable,
                        actions: <div className="inline-flex flex-nowrap! items-center gap-1 whitespace-nowrap" data-slot="range-batch-actions">
                            {fullBatchAccess && <Button aria-label={`导出批次 ${group.name}`} onClick={() => openExport(group)} size="sm" type="button" variant="outline">导出</Button>}
                            {fullBatchAccess && listMode === 'active' && first.launchBatch && (source === 'all' || group.instances.length === group.quantity) && (canControlInstances || canDestroyInstances) ? <InstancePowerMenu apiBaseUrl={apiBaseUrl} token={session.token} scopeKey={actionScopeKey}
                              target={{ kind: 'range_batch', id: first.launchBatch.id }} name={group.name} label="更多" sources={group.instances}
                              showPowerActions={canControlInstances && workspace?.provider !== 'tencent_cloud' && workspace?.capabilities?.powerControl !== false} disabled={workspace?.isReadOnly || isSubmittingAction !== null} onChanged={retryListLoad}
                              destructive={canDestroyInstances ? <DropdownMenuItem aria-label={`销毁批次 ${group.name}`} variant="destructive" disabled={busy || !closeable}
                                title={busy ? '创建、更新或启停任务完成后，才能整批销毁。' : '仅销毁本批次中可回收的编排实例。'}
                                onSelect={() => openBatchDestroy(group)}><Trash2 aria-hidden="true" />销毁整批</DropdownMenuItem> : undefined} /> : null}
                          </div>,
                      }} />;
                    return [header, ...(expanded ? group.instances.map(instance => renderInstanceRow(instance, { indented: true })) : [])];
                  });

                  return retainedErrorRow ? [retainedErrorRow, ...rows] : rows;
                }}
              </AdminDataTable></div>
            </AdminPaginatedList>
          </AdminListToolbar>
        </div>
      </section>

      {isPageActive && confirmDestroyTarget ? (
        <ConfirmActionDialog
          confirmLabel={confirmDestroyTarget.status === 'destroy_failed' ? '确认重试' : '确认销毁'}
          description={confirmDestroyTarget.status === 'destroy_failed'
            ? `将重试回收“${getInstanceDisplayName(confirmDestroyTarget)}”的剩余资源，回收后不可恢复。`
            : `销毁“${getInstanceDisplayName(confirmDestroyTarget)}”后实例与数据不可恢复。`}
          open
          pending={isConfirmingDestroy}
          title={confirmDestroyTarget.status === 'destroy_failed' ? '重试回收编排实例' : '销毁编排实例'}
          onConfirm={() => {
            if (!confirmDestroyTarget || isConfirmingDestroy) {
              return;
            }
            const target = confirmDestroyTarget;
            const context = actionContextRef.current;
            void (async () => {
              setIsConfirmingDestroy(true);
              try {
                await performListDestroyAction(target);
              } finally {
                if (mountedRef.current && actionContextRef.current === context) {
                  setIsConfirmingDestroy(false);
                  setConfirmDestroyTarget(null);
                }
              }
            })();
          }}
          onOpenChange={(open) => {
            if (!open && !isConfirmingDestroy) {
              setConfirmDestroyTarget(null);
            }
          }}
        />
      ) : null}

      {batchDestroyTarget && isPageActive ? <AdminDialog open title="销毁整批编排实例" size="compact"
        description={`将销毁“${batchDestroyTarget.name}”下 ${batchDestroyTarget.instances.length} 套编排实例，数据不可恢复。`}
        pending={isSubmittingAction !== null} onOpenChange={open => { if (!open && !submittingRef.current) setBatchDestroyTarget(null); }}
        footer={<><Button disabled={isSubmittingAction !== null} onClick={() => setBatchDestroyTarget(null)} type="button" variant="outline">取消</Button>
          <Button disabled={isSubmittingAction !== null} onClick={() => void performBatchDestroy()} type="button" variant="destructive">确认销毁整批</Button></>}>
        <ul className="grid max-h-56 gap-2 overflow-y-auto text-sm">
          {batchDestroyTarget.instances.map(instance => <li className="break-all" key={instance.id}><strong>{getInstanceDisplayName(instance)}</strong>
            <span className="block text-xs text-muted-foreground">{instance.id}{instance.status === 'destroy_failed' ? ' · 重试回收剩余资源' : ''}</span></li>)}
        </ul>
        {batchDestroyTarget.skipped ? <p className="mt-3 text-xs text-muted-foreground">另有 {batchDestroyTarget.skipped} 套不可回收，已跳过。</p> : null}
        {isSubmittingAction ? <p className="mt-3 text-sm" role="status">已处理 {batchProgress} / {batchDestroyTarget.instances.length} 套。</p> : null}
      </AdminDialog> : null}

      {exportTarget && isPageActive ? <AdminDialog open title="导出靶场信息" size="compact"
        description={`导出「${exportTarget.name}」共 ${exportTarget.instances.length} 套实例（含 IP、入口与到期时间）。`}
        pending={exportPending} onOpenChange={open => { if (!open && !exportPendingRef.current) setExportTarget(null); }}
        footer={<><Button disabled={exportPending} onClick={() => setExportTarget(null)} type="button" variant="outline">取消</Button>
          <Button disabled={exportPending} onClick={() => void exportInstances()} type="button">{exportPending ? '正在导出…' : '导出 CSV'}</Button></>}>
        {exportTarget.instances.every(canExportCredentials) ? <label className="flex items-start gap-2 text-sm">
          <Checkbox checked={includeCredentials} disabled={exportPending} onCheckedChange={checked => setIncludeCredentials(checked === true)} />
          包含节点登录账号和密码（敏感）
        </label> : null}
        {includeCredentials ? <p className="mt-2 text-xs text-destructive">导出文件包含明文登录凭据，请妥善保管。</p> : null}
        {exportError ? <AdminNotice tone="error" className="mt-3">{exportError}</AdminNotice> : null}
      </AdminDialog> : null}
    </div>
  );
});
