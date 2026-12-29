'use client';

import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { instanceHistoryJobs } from '@/lib/instance-history';
import { canUseRangePermission } from '@/lib/admin-modules';
import { instancePowerStatus } from '@/lib/instance-power-state';
import { teachingContextLabel } from '@/lib/instance-list-source';
import { readAdminSession } from '@/lib/admin-auth-storage';
import { useAdminScreenCache } from '@/lib/admin-screen-cache';
import {
  AdminApiError,
  createAdminHeaders,
  destroySingleInstanceBatch,
  fetchOpenStackContainerLeases,
  fetchSingleInstances,
  isPackedImageSubmissionUnconfirmed,
  isVncProxySessionEndpoint,
  packedImageTaskIdFromError,
  readJson,
  resolveSameOriginProxyApiBaseUrl,
  triggerSingleInstanceAction,
} from '@/lib/admin-api';
import type {
  OpenStackContainerLease,
  OpenStackTargetAccessMode,
  ProvisionJob,
  RangeInstance,
  SingleInstanceBatchGroup,
} from '@/lib/admin-types';
import { useCloudWorkspace } from './cloud-workspace-provider';
import { useAdminSession } from './use-admin-session';
import { ReadAdminRouteQuery, useAdminRouteIsActive, type AdminRouteQuery } from './admin-page-cache';
import { AdminPaginationControls, getPagination, useAdminPageSize } from './admin-pagination';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminDataTable, AdminDataTableRevalidationNotice, AdminDataTableState } from './shared/admin-data-table';
import { AdminListToolbar } from './shared/admin-list-toolbar';
import { AdminNotice } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { AdminSelectField } from './shared/admin-select-field';
import { AdminRoutePlaceholder } from './shared/content-activity';
import { InstanceOwnerSelect } from './shared/instance-owner-select';
import { isPlatformPortMappingMode } from './shared/platform-port-mappings';
import { TableLoadingState } from './shared/table-loading-state';
import { WorkbenchResourceContext } from './shared/workbench-resource-context';
import { InstanceSourceSelect, useInstanceListScope } from './instance-source-filter';
import { RangeActionHint } from './range-action-hint';
import styles from './instance-list.module.css';
import {
  activeInstanceColumns,
  buildLifecycleByInstanceId,
  exportBatchInstancesCsv,
  getAvailableActions,
  getPublicIp,
  historyInstanceColumns,
  isHistoryBatch,
  isSingleInstanceHistoryStatus,
  normalizeSingleInstanceListPayload,
  parseTimestampMs,
  readContainerLeaseImage,
  readContainerLeaseName,
  readContainerLeaseOwner,
  readDefaultPackImageName,
  readJobTimestamp,
  readListMode,
  readPrimaryCredential,
  type ConfirmSingleAction,
  type CreateInstanceKind,
  type InstanceTypeFilter,
  type ListMode,
  type MenuAction,
  type PackImageDialogState,
  type SingleInstanceRows,
  type UnifiedSingleRow,
} from './single-instances/single-instance-helpers';
import { SingleInstanceCreateDialog } from './single-instances/single-instance-create-dialog';
import { SingleInstanceDialogs } from './single-instances/single-instance-dialogs';
import { ContainerLeaseRow } from './single-instances/container-lease-rows';
import { VmBatchGroupRows, VmInstanceRow, type VmRowSharedProps } from './single-instances/vm-instance-rows';
import { useContainerLeases } from './single-instances/use-container-leases';
import { useSingleInstanceCreate } from './single-instances/use-single-instance-create';

const PackedImageTasksDialog = dynamic(() => import('./packed-image-tasks-dialog').then((m) => m.PackedImageTasksDialog));

type SingleInstancesScreenProps = { apiBaseUrl?: string; pollIntervalMs?: number };

export function SingleInstancesScreen(props: SingleInstancesScreenProps) {
  return <ReadAdminRouteQuery>{(query) => <SingleInstancesScreenRoute {...props} query={query} />}</ReadAdminRouteQuery>;
}

function SingleInstancesScreenRoute({ query, ...props }: SingleInstancesScreenProps & { query: AdminRouteQuery }) {
  const resourceScope = `${query.get('creator') === 'me' ? 'me' : ''}:${query.get('instanceId') ?? ''}`;
  const session = useAdminSession();
  const workspace = useCloudWorkspace()?.workspace;
  const authScope = JSON.stringify([session.profile, workspace?.id, workspace?.isReadOnly, workspace?.capabilities]);
  const canManageOwners = session.profile?.rbacMode === 'enforce'
    ? session.profile.isPlatformManager === true || canUseRangePermission(session.profile, 'range.instance.read_all', { workspaceId: workspace?.id })
    : session.isAdmin;
  const scope = useInstanceListScope(query, useAdminRouteIsActive('/admin/instances'), canManageOwners, session.profile?.rbacMode === 'enforce');
  return <SingleInstancesScreenList key={`${session.profile?.id ?? ''}:${session.profile?.role ?? ''}:${scope.owner}:${scope.source}:${resourceScope}:${authScope}`} {...props} {...scope} searchParams={query} />;
}

const SingleInstancesScreenList = React.memo(function SingleInstancesScreenList({
  apiBaseUrl = 'http://localhost:3001',
  pollIntervalMs = 5000,
  owner,
  onOwnerChange,
  source,
  onSourceChange,
  searchParams,
}: SingleInstancesScreenProps & ReturnType<typeof useInstanceListScope> & { searchParams: AdminRouteQuery }) {
  const creator = searchParams.get('creator') === 'me' ? ('me' as const) : undefined;
  const instanceId = searchParams.get('instanceId')?.slice(0, 200) || undefined;
  const ownerSuffix = `${owner === 'all' ? ':all' : ''}${source === 'all' ? '' : `:source:${source}`}${creator ? ':created' : ''}${instanceId ? `:id:${instanceId}` : ''}`;
  const session = useAdminSession();
  const workspace = useCloudWorkspace()?.workspace;
  const provider = workspace?.provider ?? 'alibaba_cloud';
  const permCtx = { workspaceId: workspace?.id ?? session.profile?.cloudWorkspaceId };
  const canReadInstances = canUseRangePermission(session.profile, 'range.instance.read', permCtx);
  const canReadJobs = canUseRangePermission(session.profile, 'range.job.read', permCtx);
  const canReadCredentials = canReadInstances && canUseRangePermission(session.profile, 'range.credentials.read', permCtx);
  const canReadImages = canUseRangePermission(session.profile, 'range.image.read', permCtx);
  const canReadPrivateImages = canReadImages && canUseRangePermission(session.profile, 'range.image.private.read', permCtx);
  const canControlInstances = canReadInstances && canUseRangePermission(session.profile, 'range.instance.control', permCtx);
  const canManageWorkspaceInstances = session.profile?.rbacMode === 'enforce' && canReadInstances && !workspace?.isReadOnly && canUseRangePermission(session.profile, 'range.instance.read_all', permCtx);
  const classHostRights = {
    credentials: canManageWorkspaceInstances && canUseRangePermission(session.profile, 'range.credentials.class_read_all', permCtx),
    vnc: canManageWorkspaceInstances && canUseRangePermission(session.profile, 'range.credentials.class_vnc_all', permCtx),
  };
  const canManageReboot = canManageWorkspaceInstances && canControlInstances && canUseRangePermission(session.profile, 'range.instance.reboot_all', permCtx);
  const canManagePower = canManageWorkspaceInstances && canControlInstances && canUseRangePermission(session.profile, 'range.instance.power_all', permCtx);
  const canVerifyLifecycle = canManageWorkspaceInstances && canReadJobs && canUseRangePermission(session.profile, 'range.instance.lifecycle_verify_all', permCtx);
  const canVerifyPower = canManageWorkspaceInstances && canControlInstances && canUseRangePermission(session.profile, 'range.instance.power_verify_all', permCtx);
  const canDestroyInstances = canReadInstances && canUseRangePermission(session.profile, 'range.instance.destroy', permCtx);
  const canManageRelease = canManageWorkspaceInstances && canDestroyInstances && canUseRangePermission(session.profile, 'range.instance.destroy_all', permCtx);
  const canPackImages = canControlInstances && canUseRangePermission(session.profile, 'range.image.write', permCtx);
  const canReadPackTasks = canReadImages && canReadPrivateImages;
  const canCreateInstances = canReadInstances && canReadImages && canUseRangePermission(session.profile, 'range.instance.create', permCtx);
  const canProvision = canCreateInstances && (!workspace || (!workspace.isReadOnly && workspace.capabilities.provisioning));
  const authSuffix = `:permissions:${JSON.stringify([session.profile?.rbacMode, session.profile?.modules, session.profile?.permissionGrants, session.profile?.cloudWorkspaceId, session.profile?.isPlatformManager, workspace?.id])}`;
  const screenCache = useAdminScreenCache();
  const listCache = session.profile?.rbacMode === 'enforce' && canReadCredentials ? null : screenCache;

  const ownsInstance = (instance: RangeInstance) =>
    !instance.readOnly && (session.profile?.rbacMode !== 'enforce' || session.profile.isPlatformManager === true || instance.ownerUserId === session.profile.id);
  const canReadPrivateCredentials = (instance: RangeInstance) =>
    canReadCredentials && ownsInstance(instance) && instance.source !== 'class' && instance.source !== 'unknown';
  const canUseInstanceAction = (instance: RangeInstance, action: MenuAction) => {
    if (!canReadInstances || !ownsInstance(instance) || workspace?.isReadOnly || !getAvailableActions(instance.status).includes(action)) return false;
    if (instance.powerControl?.phase || (instance.powerControl && instance.powerControl.state !== 'running' && action !== 'destroy')) return false;
    if (action === 'open-vnc') return canReadPrivateCredentials(instance);
    if (action === 'pack-image') return canPackImages && instance.source !== 'class' && instance.source !== 'unknown';
    if (action === 'reboot' && (instance.source === 'class' || instance.source === 'unknown')) return false;
    return action === 'destroy' ? canDestroyInstances : canControlInstances;
  };
  const canConnectClassHost = (instance: RangeInstance) =>
    !workspace?.isReadOnly && instance.source === 'class' && instance.status === 'running' && (classHostRights.credentials || classHostRights.vnc) && (!instance.expiresAt || Date.parse(instance.expiresAt) > Date.now());

  const isPageActive = useAdminRouteIsActive('/admin/instances');
  const [listMode, setListMode] = useState<ListMode>(() => readListMode(searchParams.get('view')));
  const isOpenStack = provider === 'openstack';
  const supportsSingleContainers = isOpenStack && workspace?.capabilities?.containerSingle !== false;
  const supportsPowerControl = workspace?.capabilities?.powerControl !== false;
  const supportsExpiryUpdate = workspace?.capabilities?.expiryUpdate !== false;

  const [instanceTypeFilter, setInstanceTypeFilter] = useState<InstanceTypeFilter>('all');
  const [createInstanceKind, setCreateInstanceKind] = useState<CreateInstanceKind>('vm');
  const [vncTarget, setVncTarget] = useState<{ instanceId: string; name: string; returnFocusId?: string } | null>(null);
  const [portMappingTarget, setPortMappingTarget] = useState<RangeInstance | null>(null);

  const cachedActiveRows = listCache?.read<SingleInstanceRows>(apiBaseUrl, session.token, `single-instances:active${ownerSuffix}${authSuffix}`);
  const cachedHistoryRows = listCache?.read<SingleInstanceRows>(apiBaseUrl, session.token, `single-instances:history${ownerSuffix}${authSuffix}`);
  const cachedCurrentRows = listMode === 'active' ? cachedActiveRows : cachedHistoryRows;

  const [searchName, setSearchName] = useState('');
  const [instances, setInstances] = useState<RangeInstance[]>(() => cachedCurrentRows?.data.instances ?? []);
  const [batchGroups, setBatchGroups] = useState<SingleInstanceBatchGroup[]>(() => cachedCurrentRows?.data.batchGroups ?? []);
  const [jobs, setJobs] = useState<ProvisionJob[]>(() => cachedCurrentRows?.data.jobs ?? []);
  const [containerLeases, setContainerLeases] = useState<OpenStackContainerLease[]>(() => cachedCurrentRows?.data.containerLeases ?? []);
  const [openStackTargetAccessMode, setOpenStackTargetAccessMode] = useState<OpenStackTargetAccessMode | undefined>(() => cachedCurrentRows?.data.openStackTargetAccessMode);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [loadedListMode, setLoadedListMode] = useState<ListMode | null>(() => (cachedCurrentRows ? listMode : null));
  const [tableContentVersions, setTableContentVersions] = useState<Record<ListMode, number>>({ active: 0, history: 0 });
  const [listErrorMessage, setListErrorMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isCreateOpen, setIsCreateOpen] = useState(false);

  const launchScope = JSON.stringify([apiBaseUrl, session.profile?.id, workspace?.id]);
  const launchContextRef = useRef({ scope: launchScope, token: session.token });
  launchContextRef.current = { scope: launchScope, token: session.token };
  const launchMountedRef = useRef(true);
  useEffect(() => { launchMountedRef.current = true; return () => { launchMountedRef.current = false; }; }, []);
  const isCurrentLaunch = () => launchMountedRef.current && launchContextRef.current.scope === launchScope;

  const [pendingActionInstanceId, setPendingActionInstanceId] = useState<string | null>(null);
  const [hostTarget, setHostTarget] = useState<{ id: string; triggerId: string } | null>(null);
  const [rebootTarget, setRebootTarget] = useState<RangeInstance | null>(null);
  const [powerTarget, setPowerTarget] = useState<{ instance: RangeInstance; showReceipt: boolean } | null>(null);
  const [releaseTarget, setReleaseTarget] = useState<{ instance: RangeInstance; showReceipt: boolean; triggerId: string } | null>(null);
  const [confirmAction, setConfirmAction] = useState<ConfirmSingleAction>(null);
  const [isConfirmPending, setIsConfirmPending] = useState(false);
  const [expandedBatchIds, setExpandedBatchIds] = useState<string[]>([]);
  const [expandedContainerIds, setExpandedContainerIds] = useState<string[]>([]);
  const [copiedPasswordInstanceId, setCopiedPasswordInstanceId] = useState<string | null>(null);
  const [packImageDialog, setPackImageDialog] = useState<PackImageDialogState | null>(null);
  const [packImageError, setPackImageError] = useState<string | null>(null);
  const [packTasksOpen, setPackTasksOpen] = useState(false);
  const [packTaskId, setPackTaskId] = useState<string | null>(null);
  const [packImageUnconfirmed, setPackImageUnconfirmed] = useState(false);
  const [instanceNotice, setInstanceNotice] = useState<string | null>(null);
  useEffect(() => { if (!isPageActive) setInstanceNotice(null); }, [isPageActive]);
  const [packTasksSourceId, setPackTasksSourceId] = useState<string | undefined>();
  const packPendingRef = useRef<string | null>(null);
  useEffect(() => { setPackImageDialog(null); setPackImageError(null); setPendingActionInstanceId(null); setPackTasksOpen(false); setPackTaskId(null); setPackTasksSourceId(undefined); setPackImageUnconfirmed(false); setInstanceNotice(null); setPortMappingTarget(null); setOpenStackTargetAccessMode(undefined); }, [launchScope]);

  const [listPages, setListPages] = useState<Record<ListMode, number>>({ active: 1, history: 1 });
  const listRequestIdRef = useRef(0);
  const pollPendingRef = useRef(false);
  const rowSnapshotRef = useRef<Partial<Record<ListMode, string>>>({});
  const loadedListModeRef = useRef<ListMode | null>(null);
  const verifiedListTokenRef = useRef<string | null>(null);
  const copiedPasswordTimerRef = useRef<number | null>(null);
  const { pageSize, setPageSize } = useAdminPageSize();

  const markTableContentUpdated = (view: ListMode) => setTableContentVersions((cur) => ({ ...cur, [view]: cur[view] + 1 }));

  async function fetchSingleInstanceRows(token: string, nextListMode: ListMode, force = false) {
    const load = async (): Promise<SingleInstanceRows> => {
      const withHistory = nextListMode === 'history' && canReadJobs;
      const [nextPayload, containerLeaseResult] = await Promise.all([
        fetchSingleInstances(apiBaseUrl, token, {
          view: nextListMode === 'history' ? 'history' : 'active',
          ...(owner === 'all' ? { owner } : {}),
          ...(source === 'all' ? {} : { source }),
          ...(creator ? { creator } : {}),
          ...(instanceId ? { instanceId } : {}),
          ...(withHistory ? { historyJobs: true } : {}),
        }),
        supportsSingleContainers && source !== 'class'
          ? fetchOpenStackContainerLeases(apiBaseUrl, token, nextListMode === 'history').catch((err: unknown) => {
              if (err instanceof AdminApiError && err.status === 401) throw err;
              return { targetAccessMode: undefined as OpenStackTargetAccessMode | undefined, items: [] as OpenStackContainerLease[] };
            })
          : Promise.resolve({ targetAccessMode: undefined as OpenStackTargetAccessMode | undefined, items: [] as OpenStackContainerLease[] }),
      ]);
      const normalized = normalizeSingleInstanceListPayload(nextPayload);
      if (source !== 'all') {
        normalized.standaloneInstances = normalized.standaloneInstances.filter((i) => i.source === source);
        normalized.batches = normalized.batches.filter((g) => {
          const members = g.instances.filter((i) => i.source === source);
          if (members.length === g.instances.length && members.length === g.batch.quantity) return true;
          normalized.standaloneInstances.push(...members);
          return false;
        });
      }
      if (!canReadCredentials) {
        const strip = (i: RangeInstance) => ({ ...i, runtimeCredentials: null, accessEntry: i.accessEntry ? { ...i.accessEntry, ssh: null } : i.accessEntry });
        normalized.standaloneInstances = normalized.standaloneInstances.map(strip);
        normalized.batches = normalized.batches.map((g) => ({ ...g, instances: g.instances.map(strip) }));
      }
      const singleInstances = normalized.standaloneInstances.filter((i) => i.instanceMode === 'single');
      const filteredContainers = (containerLeaseResult.items ?? []).filter((lease) => {
        if (lease.leaseKind === 'range_hybrid') return false;
        const isReleased = lease.status === 'released';
        if (nextListMode === 'history' ? !isReleased : isReleased) return false;
        if ((owner !== 'all' || creator === 'me') && session.profile?.id && lease.ownerUserId && lease.ownerUserId !== session.profile.id) return false;
        if (instanceId && lease.instanceId !== instanceId && lease.id !== instanceId) return false;
        return true;
      });
      return {
        batchGroups: normalized.batches,
        instances: singleInstances,
        jobs: withHistory ? await instanceHistoryJobs([...singleInstances, ...normalized.batches.flatMap((g) => g.instances)], apiBaseUrl, token, 'single') : [],
        containerLeases: filteredContainers,
        openStackTargetAccessMode: containerLeaseResult.targetAccessMode,
      };
    };
    return listCache ? listCache.load(apiBaseUrl, token, `single-instances:${nextListMode}${ownerSuffix}${authSuffix}`, load, { force }) : load();
  }

  async function refreshSingleInstanceRows(token: string, nextListMode: ListMode, force = false, quiet = false) {
    const requestId = ++listRequestIdRef.current;
    const hasCurrent = loadedListModeRef.current === nextListMode;
    const cached = listCache?.read<SingleInstanceRows>(apiBaseUrl, token, `single-instances:${nextListMode}${ownerSuffix}${authSuffix}`);
    setListErrorMessage(null);
    const apply = (data: SingleInstanceRows, markUpdate: boolean) => {
      verifiedListTokenRef.current = token;
      setBatchGroups(data.batchGroups); setInstances(data.instances); setJobs(data.jobs); setContainerLeases(data.containerLeases ?? []);
      if (data.openStackTargetAccessMode) setOpenStackTargetAccessMode(data.openStackTargetAccessMode);
      rowSnapshotRef.current[nextListMode] = JSON.stringify(data);
      if (markUpdate) markTableContentUpdated(nextListMode);
      loadedListModeRef.current = nextListMode; setLoadedListMode(nextListMode);
    };
    if (cached?.isFresh && !force) { apply(cached.data, false); setIsRefreshing(false); return cached.data; }
    if (hasCurrent && !quiet) setIsRefreshing(true);
    try {
      const next = await fetchSingleInstanceRows(token, nextListMode, force);
      if (requestId !== listRequestIdRef.current) return next;
      const snap = JSON.stringify(next);
      if (!hasCurrent || rowSnapshotRef.current[nextListMode] !== snap) apply(next, !quiet);
      else { loadedListModeRef.current = nextListMode; setLoadedListMode(nextListMode); }
      return next;
    } catch (error: unknown) {
      if (requestId === listRequestIdRef.current && !(error instanceof AdminApiError && error.status === 401)) setListErrorMessage('实例管理数据加载失败，请稍后重试。');
      throw error;
    } finally { if (requestId === listRequestIdRef.current) setIsRefreshing(false); }
  }

  useEffect(() => {
    if (!isPageActive) return;
    if (!session.isReady || !session.token || !canReadInstances) {
      setBatchGroups([]); setInstances([]); setJobs([]); setContainerLeases([]);
      loadedListModeRef.current = null; verifiedListTokenRef.current = null; rowSnapshotRef.current = {};
      setLoadedListMode(null); setTableContentVersions({ active: 0, history: 0 }); setListErrorMessage(null); setErrorMessage(null); setIsRefreshing(false);
      return;
    }
    let active = true;
    const token = session.token;
    const canShow = loadedListModeRef.current === listMode && verifiedListTokenRef.current === token && !listErrorMessage;
    queueMicrotask(() => { if (active) void refreshSingleInstanceRows(token, listMode, false, canShow).catch(() => undefined); });
    return () => { active = false; listRequestIdRef.current += 1; };
  }, [apiBaseUrl, canReadInstances, canReadJobs, isPageActive, listMode, screenCache, session.isReady, session.token]);

  const allListedInstances = useMemo(() => [...instances, ...batchGroups.flatMap((g) => g.instances)], [instances, batchGroups]);
  const workspaceActiveContextMode = workspace?.contexts?.find((c) => c.isActive)?.providerConfig?.targetAccessMode;
  const isPlatformPortMappingWorkspace = isOpenStack && (openStackTargetAccessMode === 'platform_port_mapping' || workspaceActiveContextMode === 'platform_port_mapping' || allListedInstances.some(isPlatformPortMappingMode) || containerLeases.some(isPlatformPortMappingMode));
  const hostInstance = hostTarget && listMode === 'active' ? allListedInstances.find((r) => r.id === hostTarget.id && r.source === 'class' && r.status === 'running') : undefined;
  const currentReboot = rebootTarget && allListedInstances.find((r) => r.id === rebootTarget.id)?.workspaceReboot;
  const powerSnapshot = powerTarget?.instance.workspacePower;
  const currentPower = powerTarget && allListedInstances.find((r) => r.id === powerTarget.instance.id)?.workspacePower;
  const chosenPower = !powerTarget?.showReceipt && currentPower?.version === powerSnapshot?.version ? currentPower?.action : null;
  const chosenPowerLabel = powerSnapshot?.action === 'resume' ? '恢复开机' : '节省停机';
  const releaseSnapshot = releaseTarget?.instance.workspaceRelease;
  const currentRelease = releaseTarget && allListedInstances.find((r) => r.id === releaseTarget.instance.id)?.workspaceRelease;
  const canConfirmRelease = !releaseTarget?.showReceipt && releaseSnapshot?.version === currentRelease?.version && currentRelease?.canRelease === true;
  const hasChangingInstances = useMemo(() => allListedInstances.some((i) => ['pending_create', 'creating', 'pending_destroy', 'destroying'].includes(i.status) || Boolean(i.powerControl?.phase)) || containerLeases.some((l) => ['creating', 'pending', 'releasing'].includes(l.status)), [allListedInstances, containerLeases]);
  const hasListedInstances = allListedInstances.length > 0 || containerLeases.length > 0;

  useEffect(() => {
    if (!isPageActive || !session.isReady || !session.token || pollIntervalMs <= 0 || listMode === 'history' || loadedListMode !== listMode) return;
    const token = session.token;
    let active = true;
    let timer: number | undefined;
    const refresh = () => {
      if (!active || document.hidden || pollPendingRef.current) return;
      pollPendingRef.current = true;
      void refreshSingleInstanceRows(token, listMode, true, true).catch(() => undefined).finally(() => { pollPendingRef.current = false; });
    };
    const startTimer = () => { if (!document.hidden && hasListedInstances) timer = window.setInterval(refresh, hasChangingInstances ? Math.min(pollIntervalMs, 3000) : Math.max(pollIntervalMs, 60_000)); };
    const handleVisibility = () => { window.clearInterval(timer); timer = undefined; if (!document.hidden) refresh(); startTimer(); };
    startTimer();
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', refresh);
    return () => { active = false; window.clearInterval(timer); document.removeEventListener('visibilitychange', handleVisibility); window.removeEventListener('focus', refresh); };
  }, [apiBaseUrl, hasChangingInstances, hasListedInstances, isPageActive, listMode, loadedListMode, pollIntervalMs, screenCache, session.isReady, session.token]);

  useEffect(() => () => { if (copiedPasswordTimerRef.current !== null) window.clearTimeout(copiedPasswordTimerRef.current); }, []);

  const lifecycleByInstanceId = useMemo(() => buildLifecycleByInstanceId(jobs), [jobs]);
  const activeInstances = useMemo(() => instances.filter((i) => !isSingleInstanceHistoryStatus(i.status)), [instances]);
  const historyInstances = useMemo(() => instances.filter((i) => isSingleInstanceHistoryStatus(i.status)), [instances]);
  const activeBatchGroups = useMemo(() => batchGroups.filter((g) => !isHistoryBatch(g)), [batchGroups]);
  const historyBatchGroups = useMemo(() => batchGroups.filter((g) => isHistoryBatch(g)), [batchGroups]);
  const normalizedSearchName = useDeferredValue(searchName).trim().toLowerCase();

  const setListModeWithUrl = (nextMode: ListMode) => {
    if (loadedListModeRef.current !== nextMode) setListErrorMessage(null);
    setListMode(nextMode);
    const next = new URLSearchParams(searchParams.toString());
    if (nextMode === 'history') next.set('view', 'history'); else next.delete('view');
    const q = next.toString(); window.history.replaceState(null, '', q ? `${window.location.pathname}?${q}` : window.location.pathname);
  };

  const vmCreate = useSingleInstanceCreate({
    apiBaseUrl, token: session.token, sessionReady: session.isReady, workspace, provider, isPageActive,
    canProvision, canReadImages, canReadPrivateImages, isPlatformPortMappingWorkspace, launchScope, isCurrentLaunch,
    searchParams, listMode, createInstanceKind, isCreateOpen, setIsCreateOpen,
    onRefreshRows: (t, m) => refreshSingleInstanceRows(t, m, true), onError: setErrorMessage, onListError: setListErrorMessage,
  });

  const ctr = useContainerLeases({
    apiBaseUrl, token: session.token, isPageActive, isCreateOpen, supportsSingleContainers, createInstanceKind, canProvision, listMode, isCurrentLaunch,
    invalidateCache: () => screenCache?.invalidate(apiBaseUrl, session.token, 'single-instances:'),
    onCreatedLease: (lease) => { setContainerLeases((cur) => [lease, ...cur.filter((i) => i.id !== lease.id && i.instanceId !== lease.instanceId)]); loadedListModeRef.current = 'active'; setLoadedListMode('active'); },
    onSetListModeActive: () => setListModeWithUrl('active'),
    onRefreshRows: (t, m) => refreshSingleInstanceRows(t, m, true),
    onCloseCreate: () => setIsCreateOpen(false),
    onNotice: setInstanceNotice, onError: setErrorMessage, onListError: setListErrorMessage,
  });

  async function handleConfirmPackImage() {
    if (!session.token || !packImageDialog || packImageUnconfirmed || !canPackImages || workspace?.isReadOnly) return;
    const target = allListedInstances.find((i) => i.id === packImageDialog.instanceId);
    if (!target || !canUseInstanceAction(target, 'pack-image')) return;
    const generation = readAdminSession()?.sessionGeneration;
    const packScope = JSON.stringify([launchScope, generation]);
    if (packPendingRef.current === packScope) return;
    packPendingRef.current = packScope;
    const isCurrentPack = () => isCurrentLaunch() && readAdminSession()?.sessionGeneration === generation;
    setPackImageError(null); setErrorMessage(null); setPendingActionInstanceId(packImageDialog.instanceId);
    try {
      const result = await triggerSingleInstanceAction(apiBaseUrl, session.token, packImageDialog.instanceId, 'pack-image', {
        displayName: packImageDialog.displayName, defaultHostName: packImageDialog.defaultHostName, defaultPassword: packImageDialog.defaultPassword, description: packImageDialog.description,
      });
      if (!isCurrentPack()) return;
      const responseToken = readAdminSession()?.token ?? session.token;
      screenCache?.invalidate(apiBaseUrl, responseToken, 'single-instances:');
      screenCache?.invalidate(apiBaseUrl, responseToken, 'platform-images:');
      screenCache?.invalidate(apiBaseUrl, responseToken, 'image-center:');
      setPackImageDialog(null);
      setPackTaskId(typeof result.packedImageArtifactId === 'string' ? result.packedImageArtifactId : null);
      setPackTasksSourceId(packImageDialog.instanceId); setPackTasksOpen(canReadPackTasks);
      setInstanceNotice(result && typeof result === 'object' && 'imageReady' in result && (result as { imageReady?: unknown }).imageReady === true
        ? `镜像打包完成，已保存到我的镜像：${packImageDialog.displayName}`
        : `镜像打包任务已提交，镜像可用后会出现在我的镜像：${packImageDialog.displayName}`);
      try { await refreshSingleInstanceRows(responseToken, listMode, true); }
      catch { if (isCurrentPack()) setListErrorMessage('镜像打包任务已受理，实例列表刷新失败。请刷新列表，不要重复打包。'); }
    } catch (error: unknown) {
      if (!isCurrentPack()) return;
      if (error instanceof AdminApiError && error.status === 401 && readAdminSession()?.token && readAdminSession()?.token !== session.token) {
        setPackImageError('登录已续期，原打包结果尚未确认；请先核对我的镜像，不要重复提交。'); setPackImageUnconfirmed(true); return;
      }
      const message = error instanceof AdminApiError ? error.message : '打包结果尚未确认，请先检查我的镜像，不要重复提交。';
      setPackImageError(message); setErrorMessage(message); setPackTaskId(packedImageTaskIdFromError(error)); setPackImageUnconfirmed(isPackedImageSubmissionUnconfirmed(error));
    } finally { if (packPendingRef.current === packScope) packPendingRef.current = null; if (isCurrentPack()) setPendingActionInstanceId(null); }
  }

  const requestManagedInstance = useCallback(async <T,>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal) => {
    if (!session.token) throw new Error('会话已失效，请重新登录。');
    const isProxy = isVncProxySessionEndpoint(path);
    const base = isProxy ? resolveSameOriginProxyApiBaseUrl(apiBaseUrl) : apiBaseUrl;
    return readJson<T>(await fetch(`${base}${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body), signal, cache: 'no-store',
      ...(isProxy ? { credentials: 'include' as const } : {}), headers: createAdminHeaders(session.token, permCtx.workspaceId ?? null),
    }));
  }, [apiBaseUrl, permCtx.workspaceId, session.token]);

  const refreshManagedInstance = () => { const token = readAdminSession()?.token; if (token && isCurrentLaunch()) void refreshSingleInstanceRows(token, listMode, true, true).catch(() => undefined); };

  async function verifyManagedJob(instance: RangeInstance, kind: 'power' | 'lifecycle') {
    const review = kind === 'power' ? instance.workspacePowerReview : instance.workspaceLifecycleReview;
    if (!review || !(kind === 'power' ? canVerifyPower : canVerifyLifecycle) || pendingActionInstanceId) return;
    setPendingActionInstanceId(instance.id); setErrorMessage(null);
    try {
      const result = await requestManagedInstance<{ status?: string; message?: string }>(`/admin/instances/${encodeURIComponent(instance.id)}/${kind}/jobs/${encodeURIComponent(review.jobId)}/verify`, 'POST', { expectedVersion: review.version });
      if (isCurrentLaunch()) setInstanceNotice(kind === 'lifecycle' ? result.message ?? '原作业来源已核对。' : ['accepted', 'processing'].includes(result.status ?? '') ? '原启停作业正在核验。' : '原启停作业状态已更新。');
    } catch (failure) { if (isCurrentLaunch()) setErrorMessage(failure instanceof AdminApiError ? failure.message : '暂时无法核验原作业，请刷新实例后重试。'); }
    finally { if (isCurrentLaunch()) { setPendingActionInstanceId(null); refreshManagedInstance(); } }
  }

  async function performInstanceAction(instance: RangeInstance, action: MenuAction) {
    if (!session.token || pendingActionInstanceId || !canUseInstanceAction(instance, action)) return;
    setErrorMessage(null); setPendingActionInstanceId(instance.id);
    try {
      await triggerSingleInstanceAction(apiBaseUrl, session.token, instance.id, action, {});
      if (!isCurrentLaunch()) return;
      screenCache?.invalidate(apiBaseUrl, session.token, 'single-instances:');
      await refreshSingleInstanceRows(session.token, listMode, true);
    } catch { if (isCurrentLaunch()) setErrorMessage('实例操作失败，请稍后重试。'); }
    finally { if (isCurrentLaunch()) setPendingActionInstanceId(null); }
  }

  async function handleAction(instance: RangeInstance, action: MenuAction) {
    if (!session.token || !canUseInstanceAction(instance, action)) return;
    if (action === 'open-vnc') { setErrorMessage(null); setVncTarget({ instanceId: instance.id, name: instance.name?.trim() || instance.id, returnFocusId: `single-vnc-${instance.id}` }); return; }
    if (action === 'pack-image') {
      setPackImageError(null); setInstanceNotice(null); setPackImageUnconfirmed(false); setPackTaskId(null);
      setPackImageDialog({ instanceId: instance.id, displayName: readDefaultPackImageName(instance), defaultHostName: instance.singleInstanceConfig?.hostName?.trim() || '', defaultPassword: '', description: '' });
      return;
    }
    if (pendingActionInstanceId) return;
    if (action === 'destroy' || action === 'retry') { setErrorMessage(null); setConfirmAction({ kind: action, instance }); return; }
    await performInstanceAction(instance, action);
  }

  async function handleCopyPassword(instance: RangeInstance) {
    if (!canReadPrivateCredentials(instance)) return;
    const cred = readPrimaryCredential(instance);
    if (!cred) { setErrorMessage('当前实例暂无可复制的密码。'); return; }
    try {
      await navigator.clipboard.writeText(cred.password);
      setCopiedPasswordInstanceId(instance.id);
      if (copiedPasswordTimerRef.current !== null) window.clearTimeout(copiedPasswordTimerRef.current);
      copiedPasswordTimerRef.current = window.setTimeout(() => { setCopiedPasswordInstanceId((cur) => (cur === instance.id ? null : cur)); copiedPasswordTimerRef.current = null; }, 1600);
    } catch { setErrorMessage('复制密码失败，请手动复制。'); }
  }

  async function performBatchDestroy(batchId: string) {
    const group = batchGroups.find((g) => g.batch.id === batchId);
    if (!session.token || !canDestroyInstances || workspace?.isReadOnly || !group || !group.instances.every(ownsInstance)) return;
    setErrorMessage(null);
    try {
      await destroySingleInstanceBatch(apiBaseUrl, session.token, batchId);
      if (!isCurrentLaunch()) return;
      screenCache?.invalidate(apiBaseUrl, session.token, 'single-instances:');
      await refreshSingleInstanceRows(session.token, listMode, true);
    } catch { if (isCurrentLaunch()) setErrorMessage('批量销毁失败，请稍后重试。'); }
  }

  const exportInstances = (name: string, rows: RangeInstance[]) => {
    if (!canReadInstances) return;
    exportBatchInstancesCsv(name, rows.map((i) => {
      const c = canReadPrivateCredentials(i) ? readPrimaryCredential(i) : null;
      return { name: i.name?.trim() || i.id, publicIp: getPublicIp(i), username: c?.username || '暂无', password: c?.password || '暂无' };
    }));
  };

  const activeContainers = useMemo(() => containerLeases.filter((l) => l.leaseKind !== 'range_hybrid' && l.status !== 'released'), [containerLeases]);
  const historyContainers = useMemo(() => containerLeases.filter((l) => l.leaseKind !== 'range_hybrid' && l.status === 'released'), [containerLeases]);
  const visibleInstances = instanceTypeFilter === 'container' ? [] : (listMode === 'history' ? historyInstances : activeInstances).filter((i) => !normalizedSearchName || [i.name, teachingContextLabel(i)].some((v) => v?.toLowerCase().includes(normalizedSearchName)));
  const visibleBatchGroups = instanceTypeFilter === 'container' ? [] : (listMode === 'history' ? historyBatchGroups : activeBatchGroups).filter((g) => !normalizedSearchName || g.batch.name.trim().toLowerCase().includes(normalizedSearchName) || g.instances.some((i) => teachingContextLabel(i).toLowerCase().includes(normalizedSearchName)));
  const visibleContainers = !supportsSingleContainers || instanceTypeFilter === 'vm' || source === 'class' ? [] : (listMode === 'history' ? historyContainers : activeContainers).filter((l) => !normalizedSearchName || [readContainerLeaseName(l), readContainerLeaseImage(l), l.instanceId, readContainerLeaseOwner(l)].some((v) => v.toLowerCase().includes(normalizedSearchName)));

  const unifiedRows = useMemo<UnifiedSingleRow[]>(() => {
    const batchItems: UnifiedSingleRow[] = visibleBatchGroups.map((group) => ({ kind: 'vm-batch', id: `batch:${group.batch.id}`, createdAtMs: parseTimestampMs(group.batch.createdAt), group }));
    const vmItems: UnifiedSingleRow[] = visibleInstances.map((instance) => ({ kind: 'vm', id: `vm:${instance.id}`, createdAtMs: parseTimestampMs(instance.createdAt), instance }));
    if (visibleContainers.length === 0) return [...batchItems, ...vmItems];
    const ctrItems: UnifiedSingleRow[] = visibleContainers.map((lease) => ({ kind: 'container', id: `container:${lease.id}`, createdAtMs: parseTimestampMs(lease.createdAt), lease }));
    return [...batchItems, ...vmItems, ...ctrItems].sort((a, b) => b.createdAtMs - a.createdAtMs);
  }, [visibleBatchGroups, visibleContainers, visibleInstances]);

  const hasCurrentViewSnapshot = loadedListMode === listMode;
  useEffect(() => { setListPages((cur) => ({ ...cur, [listMode]: 1 })); }, [instanceTypeFilter, listMode, normalizedSearchName]);
  const currentItemsCount = hasCurrentViewSnapshot ? unifiedRows.length : 0;
  const activePagination = getPagination(currentItemsCount, listPages[listMode], pageSize);
  const pagedRows = unifiedRows.slice(activePagination.startIndex, activePagination.endIndex);
  const hasVisibleContent = hasCurrentViewSnapshot && unifiedRows.length > 0;
  const isBootstrapLoading = !hasCurrentViewSnapshot && !listErrorMessage;
  useEffect(() => { if (listPages[listMode] !== activePagination.page) setListPages((cur) => ({ ...cur, [listMode]: activePagination.page })); }, [activePagination.page, listMode, listPages]);

  const focusedInstance = useRef<string | null>(null);
  useEffect(() => {
    if (!instanceId || focusedInstance.current === instanceId) return;
    const group = batchGroups.find((item) => item.instances.some((i) => i.id === instanceId));
    if (group && !expandedBatchIds.includes(group.batch.id)) { setExpandedBatchIds((cur) => [...cur, group.batch.id]); return; }
    const row = Array.from(document.querySelectorAll<HTMLElement>('[data-home-instance-id]')).find((el) => el.dataset.homeInstanceId === instanceId);
    if (!row) return;
    row.focus({ preventScroll: true }); row.scrollIntoView?.({ block: 'nearest' }); focusedInstance.current = instanceId;
  }, [instanceId, batchGroups, expandedBatchIds, pagedRows]);

  if (!session.isReady) return null;
  if (!session.token) return <AdminRoutePlaceholder />;

  const getHistoryTimestamps = (instance: RangeInstance) => {
    const lc = lifecycleByInstanceId.get(instance.id);
    const startedAt = readJobTimestamp(lc?.createJob ?? lc?.createFailureJob, 'start') ?? instance.createdAt ?? null;
    const endedAt = instance.status === 'create_failed' ? readJobTimestamp(lc?.createFailureJob ?? lc?.createJob, 'end') : readJobTimestamp(lc?.destroyJob, 'end');
    return { startedAt, endedAt };
  };

  const hasActiveActions = canControlInstances || canDestroyInstances || canReadCredentials || canVerifyLifecycle || classHostRights.credentials || classHostRights.vnc;
  const tableColumns = listMode === 'history' ? historyInstanceColumns : hasActiveActions ? activeInstanceColumns : activeInstanceColumns.filter((c) => c.id !== 'actions');
  const tableLabel = listMode === 'history' ? '实例历史' : '实例列表';
  const overviewInstances = listMode === 'active' ? [...activeInstances, ...activeBatchGroups.flatMap((g) => g.instances)] : [...historyInstances, ...historyBatchGroups.flatMap((g) => g.instances)];
  const overviewContainers = supportsSingleContainers ? (listMode === 'active' ? activeContainers : historyContainers) : [];
  const countOverview = (matchVm: (i: RangeInstance) => boolean, matchCtr: (l: OpenStackContainerLease) => boolean = () => false) =>
    hasCurrentViewSnapshot ? overviewInstances.filter(matchVm).length + overviewContainers.filter(matchCtr).length : null;
  const createReason = canProvision ? undefined : workspace?.isReadOnly ? '当前仅可查看实例。' : '当前未启用单机实例创建。';

  return (
    <div className={`admin-screen admin-workbench-screen single-instance-screen admin-pagination-screen ${styles.list}`}>
      {isPageActive ? <AdminActionNotice message={instanceNotice} onDismiss={() => setInstanceNotice(null)} /> : null}
      {errorMessage ? <AdminNotice tone="error" className="mb-3">{errorMessage}</AdminNotice> : null}

      <section data-workbench-directory="" className="admin-workbench-surface admin-pagination-surface">
        <AdminPageHeader
          title="实例管理"
          action={<>
            {canCreateInstances ? (
              <RangeActionHint reason={createReason}>
                <Button aria-description={createReason} disabled={!canProvision} onClick={() => { if (!canProvision) return; setCreateInstanceKind('vm'); vmCreate.resetForOpen(); ctr.resetContainerCreate(); setIsCreateOpen(true); }} type="button">
                  <Plus aria-hidden="true" data-icon="inline-start" />创建实例
                </Button>
              </RangeActionHint>
            ) : null}
            {canReadPackTasks ? <Button type="button" variant="outline" onClick={() => { setPackTaskId(null); setPackTasksSourceId(undefined); setPackTasksOpen(true); }}>镜像导出</Button> : null}
          </>}
          overview={{ metrics: listMode === 'active' ? [
            { label: '运行中', tone: 'green', value: countOverview((i) => instancePowerStatus(i) === 'running', (l) => l.status === 'active' || l.status === 'running') },
            { label: '创建中', tone: 'blue', value: countOverview((i) => ['pending_create', 'creating'].includes(i.status), (l) => l.status === 'creating' || l.status === 'pending') },
            { label: '待处理', tone: 'red', value: countOverview((i) => i.status === 'destroy_failed', (l) => l.status === 'failed' || l.status === 'error') },
          ] : [
            { label: '已销毁', tone: 'green', value: countOverview((i) => i.status === 'destroyed', (l) => l.status === 'released') },
            { label: '历史实例', tone: 'blue', value: hasCurrentViewSnapshot ? overviewInstances.length + overviewContainers.length : null },
            { label: '创建失败', tone: 'red', value: countOverview((i) => i.status === 'create_failed', (l) => l.status === 'failed') },
          ] }}
        />
        <WorkbenchResourceContext />
        {isPageActive && canReadPackTasks && packTasksOpen ? <PackedImageTasksDialog key={`${session.profile?.id}:${workspace?.id}:${session.sessionGeneration ?? 0}`} apiBaseUrl={apiBaseUrl} token={session.token} open onOpenChange={setPackTasksOpen} sourceRangeInstanceId={packTasksSourceId} initialTaskId={packTaskId} /> : null}

        <div className="admin-workbench-list mt-4 flex min-h-0 flex-1 flex-col gap-4">
          <AdminListToolbar
            listTitle="实例清单"
            activeView={listMode}
            onSearchChange={setSearchName}
            onViewChange={(v) => setListModeWithUrl(v === 'history' ? 'history' : 'active')}
            searchControls={<>
              {onOwnerChange && !creator ? <InstanceOwnerSelect owner={owner} onChange={onOwnerChange} /> : null}
              <InstanceSourceSelect source={source} onChange={onSourceChange} />
              {supportsSingleContainers ? (
                <AdminSelectField ariaLabel="实例类型" value={instanceTypeFilter} options={[{ value: 'all', label: '全部类型' }, { value: 'vm', label: 'VM' }, { value: 'container', label: '容器' }]} onValueChange={(v) => setInstanceTypeFilter((v as InstanceTypeFilter) || 'all')} />
              ) : null}
            </>}
            searchLabel="筛选实例名"
            searchPlaceholder={source === 'class' ? '搜索实例、班级、学员或任务' : supportsSingleContainers ? '搜索实例名或镜像' : '搜索实例名'}
            searchValue={searchName}
            views={[{ value: 'active', label: '实例列表' }, { value: 'history', label: '实例历史' }]}
          >
            <AdminPaginatedList footer={hasVisibleContent ? <AdminPaginationControls label={`${tableLabel} 分页`} onPageSelect={(p) => setListPages((cur) => ({ ...cur, [listMode]: p }))} onPageSizeChange={(n) => { setPageSize(n); setListPages({ active: 1, history: 1 }); }} pageSize={pageSize} pagination={activePagination} /> : null}>
              <div className="w-full min-w-0" data-instance-table={listMode === 'history' ? 'single-history' : 'single-active'} data-list-mode={listMode}>
                <AdminDataTable rangeDirectory disableColumnCollapse columns={tableColumns} contentVersion={tableContentVersions[listMode]} isRefreshing={isBootstrapLoading || (isRefreshing && hasCurrentViewSnapshot)} label={tableLabel}>
                  {(columns, visibleColumns) => {
                    if (isBootstrapLoading) return <TableLoadingState columnCount={columns.length} label={`正在加载${tableLabel}`} rowCount={5} />;
                    const handleListRetry = () => { if (session.token) void refreshSingleInstanceRows(session.token, listMode, true).catch(() => undefined); };
                    if (listErrorMessage && !hasCurrentViewSnapshot) return <AdminDataTableState columns={columns} description="请检查网络连接后重试。" onRetry={handleListRetry} title={listErrorMessage} variant="error" />;
                    const retainedErr = listErrorMessage && hasCurrentViewSnapshot ? <AdminDataTableRevalidationNotice columns={columns} description={listErrorMessage} onRetry={handleListRetry} /> : null;
                    if (retainedErr && !hasVisibleContent) return retainedErr;
                    if (!hasVisibleContent) return <AdminDataTableState columns={columns} description={normalizedSearchName ? '没有找到匹配的实例或批次。' : '当前视图还没有可查看的实例。'} title={listMode === 'history' ? '暂无实例历史' : '暂无实例'} variant="empty" />;

                    const history = listMode === 'history';
                    const vmShared: VmRowSharedProps = {
                      apiBaseUrl, token: session.token!, launchScope, profile: session.profile, isAdmin: session.isAdmin, isReadOnly: Boolean(workspace?.isReadOnly), workspaceId: workspace?.id,
                      supportsPowerControl, supportsExpiryUpdate, canReadJobs, canControlInstances, canDestroyInstances, canManageWorkspaceInstances, canManageReboot, canManagePower, canManageRelease, canVerifyLifecycle, canVerifyPower,
                      columns, visibleColumns, history, hasBatchRows: pagedRows.some((r) => r.kind === 'vm-batch' || r.kind === 'container'), highlightedInstanceId: instanceId, pendingActionInstanceId, copiedPasswordInstanceId,
                      ownsInstance, canReadPrivateCredentials, canUseInstanceAction, canConnectClassHost, getHistoryTimestamps,
                      onAction: (i, a) => void handleAction(i, a), onCopyPassword: (i) => void handleCopyPassword(i), onExportInstances: exportInstances, onRefreshManaged: refreshManagedInstance,
                      onOpenHost: setHostTarget, onOpenReboot: setRebootTarget, onOpenPower: setPowerTarget, onOpenRelease: setReleaseTarget, onOpenPortMapping: setPortMappingTarget,
                      onVerifyManagedJob: (i, k) => void verifyManagedJob(i, k), onConfirmAction: setConfirmAction,
                    };

                    return (
                      <>
                        {retainedErr}
                        {pagedRows.map((row) =>
                          row.kind === 'container' ? (
                            <ContainerLeaseRow
                              key={row.id} lease={row.lease} columns={columns} visibleColumns={visibleColumns} history={history}
                              isExpanded={expandedContainerIds.includes(row.lease.id)} highlightedInstanceId={instanceId}
                              isReadOnly={Boolean(workspace?.isReadOnly)} canControlInstances={canControlInstances} canDestroyInstances={canDestroyInstances}
                              containerBusyId={ctr.containerBusyId}
                              onToggleExpand={(id) => setExpandedContainerIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]))}
                              onOpenProxy={(l) => void ctr.handleOpenContainerProxy(l)}
                              onOpenTerminal={(l, n) => ctr.setContainerTerminalTarget({ instanceId: l.instanceId, label: n })}
                              onContainerAction={(l, a) => void ctr.handleContainerAction(l, a)}
                              onOpenSnapshot={ctr.openContainerSnapshot}
                              onOpenDestroy={ctr.setContainerDestroyTarget}
                            />
                          ) : row.kind === 'vm' ? (
                            <VmInstanceRow key={row.id} instance={row.instance} shared={vmShared} />
                          ) : (
                            <VmBatchGroupRows
                              key={row.id} group={row.group} isExpanded={expandedBatchIds.includes(row.group.batch.id)}
                              onToggleExpand={(id) => setExpandedBatchIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]))}
                              shared={vmShared}
                            />
                          ),
                        )}
                      </>
                    );
                  }}
                </AdminDataTable>
              </div>
            </AdminPaginatedList>
          </AdminListToolbar>
        </div>
      </section>

      {isPageActive && canProvision && isCreateOpen ? (
        <SingleInstanceCreateDialog
          provider={provider} supportsSingleContainers={supportsSingleContainers} createInstanceKind={createInstanceKind} onCreateInstanceKindChange={setCreateInstanceKind}
          canProvision={canProvision} isSubmitting={vmCreate.isSubmitting} canReplayLaunch={vmCreate.canReplayLaunch}
          createForm={vmCreate.createForm} onUpdateCreateForm={vmCreate.updateCreateForm} createFormError={vmCreate.createFormError}
          enabledPlatformImages={vmCreate.enabledPlatformImages} hasLoadedPlatformImages={vmCreate.hasLoadedPlatformImages} imageLoadError={vmCreate.imageLoadError} onRetryImageLoad={vmCreate.retryImageLoad}
          useOpenStackFlavorPicker={vmCreate.useOpenStackFlavorPicker} enabledOpenStackFlavors={vmCreate.enabledOpenStackFlavors} selectedOpenStackFlavor={vmCreate.selectedOpenStackFlavor}
          onSelectOpenStackFlavor={vmCreate.selectOpenStackFlavor}
          instanceTypeAvailability={vmCreate.instanceTypeAvailability} lookupError={vmCreate.lookupError} currentCheck={vmCreate.currentCheck} validSpec={vmCreate.validSpec} onRetrySpecCheck={vmCreate.retrySpecCheck}
          isPlatformPortMappingWorkspace={isPlatformPortMappingWorkspace} onSubmitVm={(e) => void vmCreate.handleCreateSubmit(e)}
          containerImages={ctr.containerImages} containerCreateForm={ctr.containerCreateForm} onContainerFormChange={ctr.setContainerCreateForm}
          containerCreateBusy={ctr.containerCreateBusy} containerCreateError={ctr.containerCreateError} onSubmitContainer={(e) => void ctr.handleCreateContainerSubmit(e)}
          onClose={() => setIsCreateOpen(false)}
        />
      ) : null}

      <SingleInstanceDialogs
        isPageActive={isPageActive} apiBaseUrl={apiBaseUrl} token={session.token} launchScope={launchScope} isReadOnly={Boolean(workspace?.isReadOnly)}
        canReadPackTasks={canReadPackTasks} canControlInstances={canControlInstances} canManageReboot={canManageReboot} canManagePower={canManagePower} canManageRelease={canManageRelease}
        classHostRights={classHostRights} pendingActionInstanceId={pendingActionInstanceId} requestManagedInstance={requestManagedInstance} refreshManagedInstance={refreshManagedInstance}
        packImageDialog={packImageDialog} packImageError={packImageError} packImageUnconfirmed={packImageUnconfirmed}
        onPackImageChange={(patch) => setPackImageDialog((c) => (c ? { ...c, ...patch } : c))} onClosePackImage={() => setPackImageDialog(null)}
        onOpenPackTasks={(srcId) => { setPackTasksSourceId(srcId); setPackImageDialog(null); setPackTasksOpen(true); }} onConfirmPackImage={() => void handleConfirmPackImage()}
        hostTarget={hostTarget} hostInstance={hostInstance} onCloseHost={() => setHostTarget(null)}
        rebootTarget={rebootTarget} currentReboot={currentReboot ?? undefined} onCloseReboot={() => setRebootTarget(null)}
        powerTarget={powerTarget} currentPower={currentPower ?? undefined} chosenPower={chosenPower} chosenPowerLabel={chosenPowerLabel} onClosePower={() => setPowerTarget(null)}
        releaseTarget={releaseTarget} currentRelease={currentRelease ?? undefined} canConfirmRelease={canConfirmRelease} onCloseRelease={() => setReleaseTarget(null)}
        containerSnapshotTarget={ctr.containerSnapshotTarget} containerSnapshotForm={ctr.containerSnapshotForm} containerSnapshotBusy={ctr.containerSnapshotBusy} containerSnapshotError={ctr.containerSnapshotError}
        onContainerSnapshotFormChange={ctr.setContainerSnapshotForm} onCloseContainerSnapshot={() => ctr.setContainerSnapshotTarget(null)} onSubmitContainerSnapshot={(e) => void ctr.handleContainerSnapshotSubmit(e)}
        containerDestroyTarget={ctr.containerDestroyTarget} containerBusyId={ctr.containerBusyId} onCloseContainerDestroy={() => ctr.setContainerDestroyTarget(null)} onConfirmContainerDestroy={(l) => void ctr.handleContainerAction(l, 'destroy')}
        containerTerminalTarget={ctr.containerTerminalTarget} onCloseContainerTerminal={() => ctr.setContainerTerminalTarget(null)}
        vncTarget={vncTarget} onCloseVnc={() => setVncTarget(null)}
        portMappingTarget={portMappingTarget} onClosePortMapping={() => setPortMappingTarget(null)} onChangedPortMapping={refreshManagedInstance}
        confirmAction={confirmAction} isConfirmPending={isConfirmPending} onCloseConfirmAction={() => setConfirmAction(null)}
        onConfirmAction={() => {
          if (!confirmAction || isConfirmPending) return;
          const action = confirmAction;
          void (async () => {
            setIsConfirmPending(true);
            try { if (action.kind === 'batch-destroy') await performBatchDestroy(action.batchId); else await performInstanceAction(action.instance, action.kind); }
            finally { setIsConfirmPending(false); setConfirmAction(null); }
          })();
        }}
      />
    </div>
  );
});
