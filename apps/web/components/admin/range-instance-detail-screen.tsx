'use client';

import './template-editor/topology-workbench.css';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { createClientUuid } from '@/lib/client-uuid';
import { readTopologyRegions, topologyRegionFields, type TopologyRegion } from '@aliyun-cyber-range/scenario-runtime';
import { Button } from '@/components/ui/button';
import { canUseRangePermission } from '@/lib/admin-modules';
import { readAdminSession } from '@/lib/admin-auth-storage';
import {
  AdminApiError, applyRangeInstanceDraft, fetchProvisionJobDetail, fetchRangeInstanceDetail, fetchRangeRecoveryStatus,
  isPackedImageSubmissionUnconfirmed, issueOpenStackContainerProxySession, packedImageTaskIdFromError,
  previewRangeInstanceDraft, previewRangeInstanceNodeReset, resetRangeInstanceNode, resolveSameOriginContainerProxyUrl,
  runRangeInstanceNodeAction, saveRangeInstanceAsTemplate, saveRangeInstanceDraft, triggerRangeAction,
  type RangeNodeResetOperation,
} from '../../lib/admin-api';
import { useAdminScreenCache } from '../../lib/admin-screen-cache';
import type { CloudProvider, RangeInstanceChangePreview, RangeInstanceDetail, RangeNodeResetPreview } from '../../lib/admin-types';
import { readCloudWorkspaceSelection } from '@/lib/cloud-workspace-selection';
import { rangeListReturnHref } from '@/lib/instance-list-source';
import { beginRangeRecoveryIntent, clearRangeRecoveryIntent, readRangeRecoveryIntent, type RangeRecoveryIntent } from '@/lib/range-recovery-intent';
import type { TemplateNode } from '../../lib/scenario-graph';
import { startVisibilityPolling } from '@/lib/visibility-polling';
import { ReadAdminRouteQuery, useAdminRouteIsActive, type AdminRouteQuery } from './admin-page-cache';
import { useCloudWorkspace } from './cloud-workspace-provider';
import { InstancePowerMenu } from './instance-power-menu';
import {
  RangeInstanceDelegatedControls,
  RangeInstanceDetailDialogs,
  RangeInstanceDetailToolbar,
  RangeInstanceOverview,
  RangeInstanceRecoveryBanners,
} from './range-instance-detail-dialogs';
import {
  buildDetailDraftSavePayload, connectDetailNodes, createDetailAddedNode, deleteDetailSelection,
  readDefaultPackImageName, readWorkbenchNodesFromGraph, updateDetailNode, type PackImageDialogDraft,
} from './range-instance-detail-helpers';
import { RangeInstanceDetailContentLoading, RangeInstanceTopologyLoading } from './range-instance-detail-loading';
import { RangeInstanceNodeDirectory } from './range-instance-node-directory';
import { INSTANCE_TOPOLOGY_SCHEMA_VERSION, readTopologyGraphDraft } from './range-runtime-graph';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminNotice } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { useAdminRouter } from './shared/admin-route-link';
import { AsyncContentState } from './shared/async-content-state';
import { WorkbenchResourceContext, workbenchReturnHref } from './shared/workbench-resource-context';
import type { TemplateEdge } from './template-editor/template-editor-screen';
import { readTopologyViewport, writeTopologyViewport } from './template-editor/topology-flow-adapter';
import { createTopologyHistory, pushTopologySnapshot, readTopologyGraphSignature, redoTopology, undoTopology, type TopologyHistory } from './template-editor/topology-flow-history';
import { layoutTopology, type TopologyLayoutSize } from './template-editor/topology-flow-layout';
import { clearTopologyObjects, hasSameTopologySelection, type TopologySelection, type TopologySnapshot, type TopologyViewport } from './template-editor/topology-flow-types';
import { useLinkedSwitchIdsByHostId, useTopologyCloudResources } from './template-editor/use-topology-workbench';
import { useAdminSession } from './use-admin-session';
import { useUnsavedChanges } from './use-unsaved-changes';

type RangeInstanceDetailScreenProps = { rangeId: string; apiBaseUrl?: string };
type WorkbenchTab = 'directory' | 'topology';
type NodeActionName = 'start' | 'stop' | 'reboot' | 'open-vnc' | 'reset' | 'pack-image' | 'verify-dns';

const PackedImageTasksDialog = dynamic(() => import('./packed-image-tasks-dialog').then((m) => m.PackedImageTasksDialog));

let topologyWorkspaceRequest: Promise<typeof import('./range-instance-topology-workspace')['RangeInstanceTopologyWorkspace']> | null = null;
export function preloadRangeInstanceTopologyWorkspace() {
  if (!topologyWorkspaceRequest) {
    topologyWorkspaceRequest = import('./range-instance-topology-workspace')
      .then(({ RangeInstanceTopologyWorkspace: Component }) => Component)
      .catch((error) => { topologyWorkspaceRequest = null; throw error; });
  }
  return topologyWorkspaceRequest;
}

const RangeInstanceTopologyWorkspace = dynamic(preloadRangeInstanceTopologyWorkspace, { ssr: false, loading: RangeInstanceTopologyLoading });

export function RangeInstanceDetailScreen(props: RangeInstanceDetailScreenProps) {
  return <ReadAdminRouteQuery>{(query) => <RangeInstanceDetailScreenRoute {...props} query={query} />}</ReadAdminRouteQuery>;
}

function RangeInstanceDetailScreenRoute({ rangeId, apiBaseUrl = 'http://localhost:3001', query }: RangeInstanceDetailScreenProps & { query: AdminRouteQuery }) {
  const router = useAdminRouter();
  const workbenchReturn = workbenchReturnHref(query.get('returnTo'));
  const listReturnParam = query.get('listReturnTo');
  const listReturn = listReturnParam === '/admin/ranges' || listReturnParam?.startsWith('/admin/ranges?')
    ? rangeListReturnHref(new URLSearchParams(listReturnParam.slice('/admin/ranges?'.length)), workbenchReturn) : null;
  const returnTo = listReturn ?? workbenchReturn;
  const session = useAdminSession();
  const workspace = useCloudWorkspace()?.workspace;
  const sharedScreenCache = useAdminScreenCache();
  const screenCache = session.profile?.rbacMode === 'enforce' ? null : sharedScreenCache;
  const permCtx = { workspaceId: workspace?.id ?? session.profile?.cloudWorkspaceId };
  const permitted = (permission: string) => canUseRangePermission(session.profile, permission, permCtx);
  const canReadDetail = permitted('range.orchestration.read');
  const accessKey = JSON.stringify([session.profile?.rbacMode, session.profile?.cloudWorkspaceId, session.profile?.isPlatformManager, session.profile?.modules, session.profile?.permissionGrants, workspace?.isReadOnly, workspace?.capabilities]);
  const isPageActive = useAdminRouteIsActive(`/admin/ranges/${encodeURIComponent(rangeId)}`);
  const resourceKey = `range-instance-detail:${rangeId}:${session.profile?.id ?? 'current-session'}:${session.profile?.role ?? ''}`;
  const identityKey = `${apiBaseUrl}\u0000${session.profile?.id ?? 'current-session'}\u0000${session.profile?.role ?? ''}\u0000${rangeId}\u0000${workspace?.id ?? readCloudWorkspaceSelection() ?? ''}\u0000${accessKey}`;
  const scopeSession = readAdminSession();
  const scopeKey = `${identityKey}\u0000${session.token ? 1 : 0}\u0000${session.sessionGeneration ?? scopeSession?.sessionGeneration ?? ''}`;
  const scopeRef = useRef(scopeKey); scopeRef.current = scopeKey;
  const tokenRef = useRef(session.token); tokenRef.current = session.token;
  const readActiveToken = () => readAdminSession()?.token ?? tokenRef.current;
  const packIdentityRef = useRef(identityKey); packIdentityRef.current = identityKey;
  const packPendingRef = useRef<string | null>(null);
  const recoveryScope = { apiBaseUrl, userId: session.profile?.id ?? '', workspaceId: workspace?.id ?? readCloudWorkspaceSelection() ?? '', rangeId };
  const recoveryContextRef = useRef({ scope: scopeKey });
  if (recoveryContextRef.current.scope !== scopeKey) recoveryContextRef.current = { scope: scopeKey };
  const previousIdentityRef = useRef(identityKey);
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  const isCurrentScope = () => {
    const cur = readAdminSession();
    const sel = readCloudWorkspaceSelection(recoveryScope.userId);
    return mountedRef.current && scopeRef.current === scopeKey && (!sel || sel === recoveryScope.workspaceId)
      && (!scopeSession || (cur?.profile.id === scopeSession.profile.id && cur.sessionGeneration === scopeSession.sessionGeneration));
  };

  const cachedDetail = screenCache?.read<RangeInstanceDetail>(apiBaseUrl, session.token, resourceKey);
  const [detailState, setDetailState] = useState(() => ({ scope: identityKey, data: cachedDetail?.data ?? null }));
  const detail = canReadDetail && session.isReady && session.token && detailState.scope === identityKey ? detailState.data : null;
  const allowedOwner = detail?.readOnly !== true && (session.profile?.rbacMode !== 'enforce' || session.profile.isPlatformManager === true || (detail?.ownerUserId ? detail.ownerUserId === session.profile.id : !permitted('range.orchestration.read_all')));
  const canReadJobs = allowedOwner && permitted('range.job.read');
  const canReadCredentials = allowedOwner && detail?.source !== 'class' && detail?.source !== 'unknown' && permitted('range.credentials.read');
  const canWriteOrchestration = allowedOwner && permitted('range.orchestration.write');
  const canControlOrchestration = allowedOwner && permitted('range.orchestration.control');
  const canControlDelegated = detail?.readOnly && !workspace?.isReadOnly && detail.status === 'running' && (detail.source === 'private' || detail.source === 'class')
    && permitted('range.orchestration.read_all') && permitted('range.orchestration.control')
    && permitted(detail.source === 'class' ? 'range.orchestration.class_node_power_all' : 'range.orchestration.private_node_power_all');
  const classHostRights = detail?.source === 'class' && detail.status === 'running' && !workspace?.isReadOnly && permitted('range.orchestration.read_all')
    ? { credentials: permitted('range.credentials.class_read_all'), vnc: permitted('range.credentials.class_vnc_all') } : undefined;
  const canManageNodes = Boolean(canControlDelegated || classHostRights?.credentials || classHostRights?.vnc);
  const canReleaseDelegated = detail?.readOnly && !workspace?.isReadOnly && ['running', 'destroy_failed'].includes(detail.status)
    && (detail.source === 'private' || detail.source === 'class') && permitted('range.orchestration.read_all') && permitted('range.orchestration.destroy')
    && permitted(detail.source === 'class' ? 'range.orchestration.class_destroy_all' : 'range.orchestration.private_destroy_all');
  const canDestroyOrchestration = allowedOwner && permitted('range.orchestration.destroy');
  const canWriteTemplate = allowedOwner && permitted('range.template.write');
  const canWriteImage = allowedOwner && permitted('range.image.write');
  const canReadImage = allowedOwner && permitted('range.image.read');
  const canReadPrivateImage = allowedOwner && permitted('range.image.private.read');
  const privateInstance = detail !== null && detail.source !== 'class' && detail.source !== 'unknown';

  const setDetail = (next: React.SetStateAction<RangeInstanceDetail | null>) => {
    if (scopeRef.current !== scopeKey) return;
    setDetailState((cur) => ({ scope: identityKey, data: typeof next === 'function' ? next(cur.scope === identityKey ? cur.data : null) : next }));
  };

  const detailRequestRef = useRef(0);
  const [delegatedNodesOpen, setDelegatedNodesOpen] = useState(false);
  const [delegatedReleaseOpen, setDelegatedReleaseOpen] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [isRefreshingDetail, setIsRefreshingDetail] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<WorkbenchTab>('directory');
  const [selection, setSelection] = useState<TopologySelection>({ nodeIds: [], edgeIds: [] });
  useEffect(() => { if (!isPageActive) setSuccessMessage(null); }, [isPageActive]);
  const [draftGraph, setDraftGraph] = useState<Record<string, unknown> | null>(() => cachedDetail?.data.draftTopologyGraph ?? cachedDetail?.data.runtimeTopologyGraph ?? null);
  const [isSavingDraft, setIsSavingDraft] = useState(false);
  const [isCopyingTemplate, setIsCopyingTemplate] = useState(false);
  const [isTemplateCopyDialogOpen, setIsTemplateCopyDialogOpen] = useState(false);
  const [templateCopyName, setTemplateCopyName] = useState('');
  const [templateCopyDescription, setTemplateCopyDescription] = useState('');
  const [changePreview, setChangePreview] = useState<RangeInstanceChangePreview | null>(null);
  const copyRequestRef = useRef<{ scope: string; graph: string; name: string; description: string; revision: number; key: string } | null>(null);
  const [pendingNodeAction, setPendingNodeAction] = useState<{ nodeId: string; action: NodeActionName } | null>(null);
  const [nodeStatusOverrides, setNodeStatusOverrides] = useState<Record<string, string>>({});
  const [packImageDialog, setPackImageDialog] = useState<PackImageDialogDraft | null>(null);
  const [packImageError, setPackImageError] = useState<string | null>(null);
  const [packTasksOpen, setPackTasksOpen] = useState(false);
  const [containerTerminalTarget, setContainerTerminalTarget] = useState<{ nodeKey: string; label: string } | null>(null);
  const [vncTarget, setVncTarget] = useState<{ nodeId: string; label: string } | null>(null);
  const [packTaskId, setPackTaskId] = useState<string | null>(null);
  const [packImageUnconfirmed, setPackImageUnconfirmed] = useState(false);
  const [resetDialog, setResetDialog] = useState<{ nodeId: string; nodeName: string; preview: RangeNodeResetPreview | null; loading: boolean; error: string | null; uncertain: boolean } | null>(null);
  const resetOperationRef = useRef<RangeNodeResetOperation | null>(null);
  const resetPreviewRequestRef = useRef(0);
  const historyRef = useRef<TopologyHistory | null>(null);
  const persistedSnapshotRef = useRef('');
  const loadedRangeIdRef = useRef(rangeId);
  const [trackedUpdateJobId, setTrackedUpdateJobId] = useState<string | null>(null);
  const [isNodeResetBusy, setIsNodeResetBusy] = useState(false);
  const [pendingRecoveryTrigger, setPendingRecoveryTrigger] = useState<'retry' | 'destroy' | null>(null);
  const [isRecoverySubmitting, setIsRecoverySubmitting] = useState(false);
  const [recoveryLookupState, setRecoveryLookupState] = useState(() => ({ scope: identityKey, intent: readRangeRecoveryIntent(recoveryScope) }));
  const pendingRecoveryLookup = recoveryLookupState.scope === identityKey ? recoveryLookupState.intent : null;
  const setPendingRecoveryLookup = (intent: RangeRecoveryIntent | null) => setRecoveryLookupState({ scope: identityKey, intent });
  const recoverySubmittingRef = useRef<string | null>(null);
  const acceptedRecoveryRef = useRef<{ intent: RangeRecoveryIntent; jobId: string } | null>(null);
  const recoveryTriggeredJobsRef = useRef<Set<string>>(new Set());
  const [, setHistoryState] = useState<TopologyHistory | null>(null);

  function replaceTopologyDraft(nextGraph: Record<string, unknown> | null) {
    const parsed = readTopologyGraphDraft(nextGraph);
    if (!parsed) {
      historyRef.current = null; setHistoryState(null); setDraftGraph(nextGraph); setSelection({ nodeIds: [], edgeIds: [] }); return;
    }
    const snapshot: TopologySnapshot = { nodes: parsed.nodes, edges: parsed.edges, viewport: readTopologyViewport(parsed.viewport), ...topologyRegionFields(parsed.regions) };
    historyRef.current = createTopologyHistory(snapshot);
    persistedSnapshotRef.current = readTopologyGraphSignature(snapshot.nodes, snapshot.edges, snapshot.regions);
    setHistoryState(historyRef.current); setChangePreview(null);
    setDraftGraph(writeTopologyViewport({ schemaVersion: parsed.schemaVersion, nodes: snapshot.nodes, edges: snapshot.edges, ...topologyRegionFields(snapshot.regions) }, snapshot.viewport));
    setSelection({ nodeIds: [], edgeIds: [] });
  }

  useEffect(() => {
    if (previousIdentityRef.current !== identityKey) {
      previousIdentityRef.current = identityKey;
      sharedScreenCache?.invalidate(apiBaseUrl, session.token, 'range-instance-detail:');
      replaceTopologyDraft(null); setDetail(null); setTrackedUpdateJobId(null); setSuccessMessage(null); setErrorMessage(null);
    }
    setChangePreview(null); setIsTemplateCopyDialogOpen(false); copyRequestRef.current = null;
    setResetDialog(null); resetOperationRef.current = null; resetPreviewRequestRef.current++;
    setIsNodeResetBusy(false); setPackImageDialog(null); setPackTasksOpen(false); setPackTaskId(null);
    setPackImageError(null); setPackImageUnconfirmed(false); setTemplateCopyName(''); setTemplateCopyDescription('');
    setPendingNodeAction(null); setNodeStatusOverrides({}); setPendingRecoveryTrigger(null); setIsRecoverySubmitting(false);
    setPendingRecoveryLookup(readRangeRecoveryIntent(recoveryScope)); recoveryTriggeredJobsRef.current.clear();
    acceptedRecoveryRef.current = null; recoverySubmittingRef.current = null;
  }, [identityKey]);
  useEffect(() => { if (isPageActive && !acceptedRecoveryRef.current) setPendingRecoveryLookup(readRangeRecoveryIntent(recoveryScope)); }, [isPageActive, identityKey]);
  useEffect(() => { recoverySubmittingRef.current = null; setIsRecoverySubmitting(false); setPendingRecoveryTrigger(null); }, [scopeKey]);

  function receiveDetailSnapshot(payload: RangeInstanceDetail) {
    if (scopeRef.current !== scopeKey || payload.id !== rangeId) return;
    const hasLocalChanges = loadedRangeIdRef.current === rangeId && historyRef.current !== null
      && readTopologyGraphSignature(historyRef.current.present.nodes, historyRef.current.present.edges, historyRef.current.present.regions) !== persistedSnapshotRef.current;
    setDetail((cur) => (hasLocalChanges && cur ? { ...payload, draftRevision: cur.draftRevision } : payload));
    setNodeStatusOverrides({});
    if (!hasLocalChanges) replaceTopologyDraft(payload.draftTopologyGraph ?? payload.runtimeTopologyGraph ?? null);
    loadedRangeIdRef.current = rangeId;
  }

  async function reloadDetailSnapshot() {
    const activeToken = readActiveToken();
    if (!canReadDetail || !activeToken || scopeRef.current !== scopeKey) return null;
    const request = ++detailRequestRef.current;
    sharedScreenCache?.invalidate(apiBaseUrl, activeToken, resourceKey);
    const payload = await (screenCache?.load(apiBaseUrl, activeToken, resourceKey, () => fetchRangeInstanceDetail(apiBaseUrl, activeToken, rangeId)) ?? fetchRangeInstanceDetail(apiBaseUrl, activeToken, rangeId));
    if (request !== detailRequestRef.current || scopeRef.current !== scopeKey) return null;
    receiveDetailSnapshot(payload);
    return payload;
  }

  useEffect(() => {
    if (!isPageActive || !canReadDetail || !tokenRef.current || (!detail?.powerControl?.phase && (canReadJobs || !detail || (!['pending_create', 'creating', 'pending_destroy', 'destroying'].includes(detail.status) && !trackedUpdateJobId)))) return;
    return startVisibilityPolling({ intervalMs: 5000, onPoll: async () => { try { await reloadDetailSnapshot(); } catch { /* Keep last verified snapshot */ } } });
  }, [isPageActive, scopeKey, detail?.powerControl?.phase, detail?.status, canReadDetail, canReadJobs, trackedUpdateJobId]);

  useEffect(() => {
    if (!canReadDetail) { setErrorMessage('当前没有读取该编排实例的权限。'); return; }
    const token = readActiveToken();
    if (!isPageActive || !session.isReady || !token) return;
    let isActive = true;
    const request = ++detailRequestRef.current;
    const cached = screenCache?.read<RangeInstanceDetail>(apiBaseUrl, token, resourceKey);
    setErrorMessage(null);
    if (detailState.scope !== identityKey) {
      replaceTopologyDraft(null); loadedRangeIdRef.current = ''; setDetail(null); setTrackedUpdateJobId(null);
      setPendingRecoveryTrigger(null); setIsRecoverySubmitting(false); setPackImageDialog(null); setPackTaskId(null);
      setPackTasksOpen(false); setIsTemplateCopyDialogOpen(false); setPendingNodeAction(null); setSuccessMessage(null);
      setIsSavingDraft(false); setIsCopyingTemplate(false);
    }
    if (cached) { receiveDetailSnapshot(cached.data); setTrackedUpdateJobId(canReadJobs ? acceptedRecoveryRef.current?.jobId ?? cached.data.lastJobId ?? null : null); }
    setIsRefreshingDetail(Boolean(cached && !cached.isFresh));
    queueMicrotask(async () => {
      if (!isActive) return;
      const load = () => fetchRangeInstanceDetail(apiBaseUrl, token, rangeId);
      try {
        const payload = await (screenCache?.load(apiBaseUrl, token, resourceKey, load, { force: loadAttempt > 0 }) ?? load());
        if (!isActive || request !== detailRequestRef.current || scopeRef.current !== scopeKey) return;
        receiveDetailSnapshot(payload);
        setTrackedUpdateJobId(canReadJobs ? acceptedRecoveryRef.current?.jobId ?? payload.lastJobId ?? null : null);
      } catch {
        if (isActive && request === detailRequestRef.current && scopeRef.current === scopeKey) setErrorMessage('实例详情加载失败，请稍后重试。');
      } finally {
        if (isActive && request === detailRequestRef.current) setIsRefreshingDetail(false);
      }
    });
    return () => { isActive = false; };
  }, [apiBaseUrl, isPageActive, loadAttempt, rangeId, screenCache, session.isReady, scopeKey, session.profile?.id, session.profile?.role, identityKey, canReadDetail, canReadJobs]);

  function acceptRecoveryIntent(intent: RangeRecoveryIntent, jobId: string, message = '原请求已受理，正在跟踪任务。') {
    acceptedRecoveryRef.current = { intent, jobId };
    recoveryTriggeredJobsRef.current.add(jobId);
    setTrackedUpdateJobId(canReadJobs ? jobId : null);
    if (!canReadJobs) {
      clearRangeRecoveryIntent(recoveryScope, intent.key);
      acceptedRecoveryRef.current = null; recoveryTriggeredJobsRef.current.delete(jobId);
      void reloadDetailSnapshot().catch(() => { if (isCurrentScope()) setErrorMessage('原请求已受理，实例状态刷新失败，请重新加载详情。'); });
    }
    setPendingRecoveryLookup(null); recoverySubmittingRef.current = null; setIsRecoverySubmitting(false); setPendingRecoveryTrigger(null);
    setErrorMessage(null); setSuccessMessage(message);
    sharedScreenCache?.invalidate(apiBaseUrl, session.token, 'range-instances:');
    sharedScreenCache?.invalidate(apiBaseUrl, session.token, resourceKey);
  }

  useEffect(() => {
    if (!canReadDetail || !isPageActive || !readActiveToken() || !pendingRecoveryLookup) return;
    let isActive = true; let timer: number | undefined;
    const intent = pendingRecoveryLookup, ctx = recoveryContextRef.current;
    const isCurrent = () => isActive && isCurrentScope() && recoveryContextRef.current === ctx && acceptedRecoveryRef.current?.intent.key !== intent.key && readRangeRecoveryIntent(recoveryScope)?.key === intent.key;
    async function pollRecovery() {
      const token = readActiveToken();
      if (!token) return;
      try {
        const receipt = await fetchRangeRecoveryStatus(apiBaseUrl, token, rangeId, intent.trigger, intent.key);
        if (!isCurrent()) return;
        if (receipt.state === 'accepted' && receipt.jobId) { acceptRecoveryIntent(intent, receipt.jobId); return; }
        if (receipt.state === 'rejected') {
          clearRangeRecoveryIntent(recoveryScope, intent.key); setPendingRecoveryLookup(null); recoverySubmittingRef.current = null;
          setIsRecoverySubmitting(false); setPendingRecoveryTrigger(null); setTrackedUpdateJobId(null);
          setErrorMessage(`原请求已被服务端明确拒绝，请确认当前状态后再操作。${receipt.errorCode ? `（${receipt.errorCode}）` : ''}`); return;
        }
        setErrorMessage('原请求结果尚未确认，正在只读查询回执。');
      } catch {
        if (!isCurrent()) return;
        setErrorMessage('原请求结果尚未确认，状态查询失败，正在重试查询。');
      }
      if (isCurrent()) timer = window.setTimeout(() => void pollRecovery(), 2000);
    }
    void pollRecovery();
    return () => { isActive = false; if (timer !== undefined) window.clearTimeout(timer); };
  }, [apiBaseUrl, isPageActive, rangeId, pendingRecoveryLookup, scopeKey]);

  useEffect(() => {
    if (!canReadJobs || !isPageActive || !readActiveToken() || detailState.scope !== identityKey || !trackedUpdateJobId || pendingRecoveryLookup || (readRangeRecoveryIntent(recoveryScope) && !acceptedRecoveryRef.current)) return;
    let isActive = true; let timer: number | undefined;
    const jobId = trackedUpdateJobId, detailStatus = detail?.status ?? '';
    async function pollJob() {
      const token = readActiveToken();
      if (!token) return;
      try {
        const { job } = await fetchProvisionJobDetail(apiBaseUrl, token, jobId);
        if (!isActive || !isCurrentScope()) return;
        const inFlight = ['pending_create', 'creating', 'pending_destroy', 'destroying'].includes(detailStatus);
        if (!['update', 'reset'].includes(job.jobType) && !inFlight && !recoveryTriggeredJobsRef.current.has(jobId)) { setTrackedUpdateJobId(null); return; }
        if (['succeeded', 'failed', 'cancelled'].includes(job.status)) {
          sharedScreenCache?.invalidate(apiBaseUrl, token, 'range-instances:');
          const payload = await reloadDetailSnapshot();
          if (!isActive || !isCurrentScope()) return;
          if (!payload) { timer = window.setTimeout(() => void pollJob(), 2000); return; }
          setTrackedUpdateJobId(null); recoveryTriggeredJobsRef.current.delete(jobId);
          if (job.jobType === 'reset') setIsNodeResetBusy(false);
          if (acceptedRecoveryRef.current?.jobId === jobId) { clearRangeRecoveryIntent(recoveryScope, acceptedRecoveryRef.current.intent.key); acceptedRecoveryRef.current = null; }
          const ok = job.status === 'succeeded';
          const partialNote = payload.status === 'destroy_failed' ? '部分云变更可能已生效，资源尚未确认全部回收；请查看任务并执行回收。' : '';
          setSuccessMessage(ok ? (job.jobType === 'reset' ? '节点系统盘重置完成，原主机、网络及电源状态已核验。' : job.jobType === 'update' ? '实例配置变更已应用。' : '任务已完成，实例状态已更新。') : null);
          setErrorMessage(ok ? null : [job.errorSummary || (job.jobType === 'reset' ? '节点重置未完成；请查看原任务，不要重复提交。' : job.jobType === 'update' ? '实例配置变更未完成，请检查任务。' : '任务未完成，请查看任务详情后重试。'), job.jobType === 'reset' ? '' : partialNote].filter(Boolean).join(' '));
          return;
        }
        if (job.jobType === 'update') { setErrorMessage(null); setSuccessMessage('实例配置变更正在应用。'); }
        else if (job.jobType === 'reset') { setIsNodeResetBusy(true); setErrorMessage(null); setSuccessMessage('节点系统盘正在重置，请等待原任务完成。'); }
      } catch {
        if (!isActive || !isCurrentScope()) return;
        setErrorMessage('任务状态刷新失败，正在重试。');
      }
      if (isActive) timer = window.setTimeout(() => void pollJob(), 2000);
    }
    void pollJob();
    return () => { isActive = false; if (timer !== undefined) window.clearTimeout(timer); };
  }, [apiBaseUrl, isPageActive, rangeId, trackedUpdateJobId, pendingRecoveryLookup, scopeKey, canReadJobs]);

  const runtimeGraph = detail?.runtimeTopologyGraph;
  const deployedTopology = useMemo(() => readTopologyGraphDraft(runtimeGraph), [runtimeGraph]);
  const topologyDraft = useMemo(() => (draftGraph && draftGraph !== runtimeGraph ? readTopologyGraphDraft(draftGraph) ?? deployedTopology : deployedTopology), [draftGraph, runtimeGraph, deployedTopology]);
  const directoryNodes = useMemo(() => readWorkbenchNodesFromGraph(detail?.runtimeTopologyGraph ?? null, detail).map((n) => (canReadCredentials ? n : { ...n, password: undefined })), [detail, canReadCredentials]);
  const displayedDirectoryNodes = useMemo(() => directoryNodes.map((n) => ({ ...n, statusLabel: nodeStatusOverrides[n.id] ?? n.statusLabel })), [directoryNodes, nodeStatusOverrides]);
  const topologyNodes = useMemo(() => (topologyDraft?.nodes ?? []).map((n) => (!canReadCredentials && n.kind === 'ecs' ? { ...n, password: undefined } : n)), [topologyDraft, canReadCredentials]);
  const deployedNodes = useMemo(() => deployedTopology?.nodes ?? [], [deployedTopology]);
  const deployedNodeIds = useMemo(() => deployedNodes.map((n) => n.id), [deployedNodes]);
  const { pendingAddedHosts, pendingDeletedHosts } = useMemo(() => {
    const depSet = new Set(deployedNodeIds), draftSet = new Set(topologyNodes.map((n) => n.id));
    return { pendingAddedHosts: topologyNodes.filter((n) => n.kind === 'ecs' && !depSet.has(n.id)), pendingDeletedHosts: deployedNodes.filter((n) => n.kind === 'ecs' && !draftSet.has(n.id)) };
  }, [deployedNodeIds, deployedNodes, topologyNodes]);
  const topologyEdges = useMemo<TemplateEdge[]>(() => topologyDraft?.edges ?? [], [topologyDraft]);
  const topologyViewport = readTopologyViewport(topologyDraft?.viewport);
  const selectedTopologyNode = useMemo(() => (!selection.regionKey && selection.nodeIds.length === 1 && !selection.edgeIds.length ? topologyNodes.find((n) => n.id === selection.nodeIds[0]) ?? null : null), [selection, topologyNodes]);
  const selectedEcsNode = useMemo(() => (selectedTopologyNode?.kind === 'ecs' ? selectedTopologyNode : null), [selectedTopologyNode]);

  const recoveryInFlight = Boolean(trackedUpdateJobId && recoveryTriggeredJobsRef.current.has(trackedUpdateJobId));
  const canOperateInstance = !workspace?.isReadOnly && (!workspace || workspace.capabilities.provisioning) && detail?.status === 'running'
    && !detail.powerControl?.phase && (!detail.powerControl || detail.powerControl.state === 'running')
    && !isRecoverySubmitting && !pendingRecoveryLookup && !recoveryInFlight && !isNodeResetBusy && pendingNodeAction?.action !== 'reset';
  const canApplyInstance = canOperateInstance && canWriteOrchestration && canControlOrchestration && workspace?.capabilities.rangeProvisioning !== false;
  const canEditTopology = canOperateInstance && canWriteOrchestration && !isSavingDraft && !isCopyingTemplate && !trackedUpdateJobId;
  const canCopyTemplate = canOperateInstance && canWriteTemplate && privateInstance;
  const hasSavedTemplateDraft = Boolean(detail?.draftRevision != null && detail.draftTopologyGraph && detail.draftTopologySpec && detail.draftScenarioTemplateSpec && detail.draftCompiledProvisionSpec);
  const canPackImage = canOperateInstance && canControlOrchestration && canWriteImage && privateInstance;
  const canOperateNodes = canOperateInstance && canControlOrchestration;
  const canOpenVnc = canOperateInstance && canReadCredentials;
  const canReadImageExports = canReadPrivateImage && privateInstance;
  const canPerformRecovery = (trigger: 'retry' | 'destroy') => (trigger === 'destroy' ? canDestroyOrchestration : canControlOrchestration);

  const leave = useUnsavedChanges({
    when: () => Boolean(isPageActive && canEditTopology && historyRef.current?.present && persistedSnapshotRef.current
      && readTopologyGraphSignature(historyRef.current.present.nodes, historyRef.current.present.edges, historyRef.current.present.regions) !== persistedSnapshotRef.current),
    onClose: () => { if (returnTo) router.push(returnTo); },
    onDiscard: () => { replaceTopologyDraft(detail?.draftTopologyGraph ?? detail?.runtimeTopologyGraph ?? null); setSuccessMessage(null); setErrorMessage(null); },
    pending: isSavingDraft || isCopyingTemplate,
  });
  useEffect(() => { leave.cancel(); }, [identityKey]);
  useEffect(() => { if (!canApplyInstance) setChangePreview(null); }, [canApplyInstance]);
  useEffect(() => {
    if (!selection.regionKey && !selection.nodeIds.length && !selection.edgeIds.length && topologyNodes.length > 0) setSelection({ nodeIds: [topologyNodes[0]!.id], edgeIds: [] });
  }, [selection, topologyNodes]);

  const linkedSwitchIdsByHostId = useLinkedSwitchIdsByHostId(topologyNodes, topologyEdges);
  const effectiveCloudProvider: CloudProvider = detail?.cloudProvider ?? workspace?.provider ?? 'alibaba_cloud';
  const activeContextId = workspace?.activeCloudAccountContextId ?? workspace?.contexts?.[0]?.id ?? null;
  const activeRegionId = workspace?.contexts?.find((item) => item.id === activeContextId)?.regionId;
  const { platformImageAssets, openStackFlavors, openStackContainerImages, instanceTypeAvailability } = useTopologyCloudResources({
    apiBaseUrl, token: readActiveToken(), sessionReady: session.isReady, sessionKey: scopeKey, workspaceId: workspace?.id,
    provider: effectiveCloudProvider, regionId: activeRegionId,
    canReadImages: isPageActive && activeTab === 'topology' && canEditTopology && canReadImage,
    canReadMineImages: canReadPrivateImage,
    canQueryAvailability: isPageActive && canEditTopology,
    selectedEcsNode,
    onImagesError: (msg) => setErrorMessage(msg),
  });

  async function persistDraftChanges() {
    if (!canWriteOrchestration || !canOperateInstance || !session.token || !detail || !topologyDraft) return null;
    setErrorMessage(null);
    try {
      const payload = buildDetailDraftSavePayload({ detail, topologyDraft, viewport: topologyViewport, workspaceProvider: workspace?.provider, platformImageAssets });
      const updated = await saveRangeInstanceDraft(apiBaseUrl, session.token, detail.id, {
        draftTopologyGraph: payload.topologyGraph, draftTopologySpec: payload.topologySpec,
        draftScenarioTemplateSpec: payload.scenarioTemplateSpec, draftCompiledProvisionSpec: payload.compiledProvisionSpec,
        expectedDraftRevision: detail.draftRevision ?? 0,
      });
      if (scopeRef.current !== scopeKey) return null;
      const nextDetail = { ...detail, ...updated, draftTopologyGraph: updated.draftTopologyGraph ?? payload.topologyGraph, sourceTemplateRevision: updated.sourceTemplateRevision ?? detail.sourceTemplateRevision ?? null };
      sharedScreenCache?.invalidate(apiBaseUrl, session.token, 'range-instances:');
      sharedScreenCache?.invalidate(apiBaseUrl, session.token, resourceKey);
      setDetail(nextDetail);
      replaceTopologyDraft((nextDetail.draftTopologyGraph as Record<string, unknown> | null) ?? payload.topologyGraph);
      return nextDetail;
    } catch (error) {
      if (scopeRef.current === scopeKey) setErrorMessage(error instanceof Error ? error.message : '保存变更草稿失败，请稍后重试。');
      return null;
    }
  }

  async function handleSaveDraft() {
    if (!canEditTopology || !session.token || !detail) return;
    setIsSavingDraft(true); setErrorMessage(null); setSuccessMessage(null);
    try { if (await persistDraftChanges()) setSuccessMessage('实例草稿已保存。'); }
    finally { if (scopeRef.current === scopeKey) setIsSavingDraft(false); }
  }

  async function handleApplyDraft() {
    if (!session.token || !detail || isSavingDraft || isCopyingTemplate || trackedUpdateJobId || !canApplyInstance) return;
    setIsSavingDraft(true); setErrorMessage(null); setSuccessMessage(null);
    try {
      const saved = await persistDraftChanges();
      if (!saved?.draftRevision) return;
      const preview = await previewRangeInstanceDraft(apiBaseUrl, session.token, detail.id, saved.draftRevision);
      if (scopeRef.current !== scopeKey) return;
      if (preview.rangeInstanceId !== detail.id || preview.expectedDraftRevision !== saved.draftRevision || !preview.previewToken || preview.kind !== 'expected-topology-diff') throw new Error('变更预览返回不一致，请重新预览。');
      setChangePreview(preview);
    } catch (error) {
      if (scopeRef.current === scopeKey) setErrorMessage(error instanceof Error ? error.message : '变更预览失败，请重试。');
    } finally { if (scopeRef.current === scopeKey) setIsSavingDraft(false); }
  }

  async function handleConfirmApply() {
    const preview = changePreview;
    if (!session.token || !detail || !preview || !canApplyInstance || isSavingDraft || isCopyingTemplate || trackedUpdateJobId) return;
    if (!Number.isFinite(Date.parse(preview.expiresAt)) || Date.parse(preview.expiresAt) <= Date.now()) { setChangePreview(null); setErrorMessage('变更预览已过期，请重新预览。'); return; }
    setIsSavingDraft(true); setErrorMessage(null);
    try {
      const job = await applyRangeInstanceDraft(apiBaseUrl, session.token, detail.id, preview.expectedDraftRevision, preview.previewToken);
      if (scopeRef.current !== scopeKey) return;
      if (!job.id) throw new Error('应用结果不完整，请刷新查看任务状态。');
      setTrackedUpdateJobId(canReadJobs ? job.id : null); setChangePreview(null);
      sharedScreenCache?.invalidate(apiBaseUrl, session.token, 'range-instances:');
      sharedScreenCache?.invalidate(apiBaseUrl, session.token, resourceKey);
      setSuccessMessage('实例配置变更已提交，任务完成后更新运行拓扑。');
    } catch (error) {
      if (scopeRef.current === scopeKey) {
        setChangePreview(null); setErrorMessage(error instanceof Error ? error.message : '提交结果未确认，请刷新查看任务状态后再操作。');
        void reloadDetailSnapshot().then((p) => { if (scopeRef.current === scopeKey && p?.lastJobId && p.lastJobId !== detail.lastJobId) setTrackedUpdateJobId(canReadJobs ? p.lastJobId : null); }).catch(() => undefined);
      }
    } finally { if (scopeRef.current === scopeKey) setIsSavingDraft(false); }
  }

  async function performRecoveryAction(trigger: 'retry' | 'destroy', replayOriginal = false) {
    const recoveryDisabled = Boolean(workspace?.isReadOnly) || !session.profile?.id || isRecoverySubmitting || Boolean(pendingRecoveryLookup) || recoveryInFlight;
    if (!canPerformRecovery(trigger) || !session.token || !detail || workspace?.isReadOnly || recoverySubmittingRef.current || (!replayOriginal && recoveryDisabled)) return;
    let intent: RangeRecoveryIntent;
    try {
      const existing = readRangeRecoveryIntent(recoveryScope);
      if (existing && !replayOriginal) { setPendingRecoveryLookup(existing); return; }
      if (replayOriginal && !existing) return;
      if (existing && !canPerformRecovery(existing.trigger)) return;
      intent = existing ?? beginRangeRecoveryIntent(recoveryScope, trigger);
    } catch { setErrorMessage('无法保存原请求标识，请检查浏览器存储后重试。'); return; }
    const ctx = recoveryContextRef.current;
    const isCurrent = () => isCurrentScope() && recoveryContextRef.current === ctx && readRangeRecoveryIntent(recoveryScope)?.key === intent.key;
    recoverySubmittingRef.current = intent.key; setIsRecoverySubmitting(true); setPendingRecoveryLookup(intent); setErrorMessage(null); setSuccessMessage(null);
    let receivedJob = false;
    try {
      const job = await triggerRangeAction(apiBaseUrl, session.token, detail.id, intent.trigger, intent.key);
      if (!isCurrent()) return;
      if (job?.id) {
        receivedJob = true;
        acceptRecoveryIntent(intent, job.id, intent.trigger === 'destroy' ? '回收任务已提交，正在回收剩余云资源。' : detail.status === 'destroy_failed' ? '重试回收任务已提交。' : '重试创建任务已提交，实例将重新开通。');
        await reloadDetailSnapshot();
      } else setErrorMessage('原请求结果尚未确认，正在只读查询回执。');
    } catch {
      if (!isCurrent()) return;
      if (!acceptedRecoveryRef.current) { setPendingRecoveryLookup(intent); setErrorMessage('原请求结果尚未确认，正在只读查询回执。'); }
      else if (receivedJob) setErrorMessage('任务状态刷新失败，正在重试。');
    } finally {
      if (isCurrentScope() && recoveryContextRef.current === ctx && recoverySubmittingRef.current === intent.key) {
        recoverySubmittingRef.current = null; setIsRecoverySubmitting(false); setPendingRecoveryTrigger(null);
      }
    }
  }

  async function handleConfirmCopyTemplate() {
    if (!canCopyTemplate || !session.token || !detail || isCopyingTemplate || !templateCopyName.trim()) return;
    if (!canWriteOrchestration && !hasSavedTemplateDraft) { setErrorMessage('实例尚无已保存草稿，需要先保存草稿后再另存。'); return; }
    setIsCopyingTemplate(true); setErrorMessage(null); setSuccessMessage(null);
    const name = templateCopyName.trim(), description = templateCopyDescription.trim();
    try {
      const graph = JSON.stringify(topologyDraft);
      let req = copyRequestRef.current;
      if (!req || req.scope !== identityKey || req.graph !== graph || req.name !== name || req.description !== description) {
        const saved = canWriteOrchestration ? await persistDraftChanges() : detail;
        if (!saved || saved.draftRevision == null) return;
        req = { scope: identityKey, graph: JSON.stringify(readTopologyGraphDraft(saved.draftTopologyGraph ?? saved.runtimeTopologyGraph)), name, description, revision: saved.draftRevision, key: createClientUuid() };
        copyRequestRef.current = req;
      }
      const result = await saveRangeInstanceAsTemplate(apiBaseUrl, session.token, detail.id, { name, description, expectedDraftRevision: req.revision }, req.key);
      if (scopeRef.current !== scopeKey) return;
      if (!result.templateId || result.rangeInstanceId !== detail.id || result.sourceDraftRevision !== req.revision || result.visibility !== 'private') throw new Error('另存返回不一致，请使用原请求重试。');
      sharedScreenCache?.invalidate(apiBaseUrl, session.token, 'templates:');
      setSuccessMessage(`已另存为私有拓扑“${result.name}”，原拓扑保持不变。`);
      copyRequestRef.current = null; setIsTemplateCopyDialogOpen(false);
    } catch (error) {
      if (scopeRef.current === scopeKey) setErrorMessage(error instanceof Error ? error.message : '另存结果未确认，请保持名称和配置不变后重试。');
    } finally { if (scopeRef.current === scopeKey) setIsCopyingTemplate(false); }
  }

  async function handleConfirmPackImage() {
    if (!canPackImage || !session.token || !detail || !packImageDialog || packImageUnconfirmed) return;
    const packScope = JSON.stringify([identityKey, scopeSession?.sessionGeneration]);
    if (packPendingRef.current === packScope) return;
    packPendingRef.current = packScope;
    const isCurrentPack = () => mountedRef.current && packIdentityRef.current === identityKey && (!scopeSession || readAdminSession()?.sessionGeneration === scopeSession.sessionGeneration);
    setPackImageError(null); setPendingNodeAction({ nodeId: packImageDialog.nodeId, action: 'pack-image' }); setErrorMessage(null); setSuccessMessage(null);
    try {
      const result = await runRangeInstanceNodeAction(apiBaseUrl, session.token, detail.id, packImageDialog.nodeId, 'pack-image', {
        displayName: packImageDialog.displayName, defaultHostName: packImageDialog.defaultHostName,
        defaultPassword: packImageDialog.defaultPassword, description: packImageDialog.description,
      });
      if (!isCurrentPack()) return;
      const respToken = readAdminSession()?.token ?? session.token;
      for (const prefix of ['range-instances:', resourceKey, 'image-center:', 'platform-images:']) sharedScreenCache?.invalidate(apiBaseUrl, respToken, prefix);
      setPackImageDialog(null); setPackTaskId(result.packedImageArtifactId ?? null); setPackTasksOpen(true);
      setSuccessMessage(result.imageReady ? `镜像打包完成，已保存到我的镜像：${result.platformImageAsset?.displayName ?? packImageDialog.displayName}` : `镜像打包任务已提交，镜像可用后会出现在我的镜像：${packImageDialog.displayName}`);
    } catch (error) {
      if (!isCurrentPack()) return;
      const msg = error instanceof Error ? error.message : '打包结果尚未确认，请先检查我的镜像，不要重复提交。';
      setPackImageError(msg); setErrorMessage(msg); setPackTaskId(packedImageTaskIdFromError(error)); setPackImageUnconfirmed(isPackedImageSubmissionUnconfirmed(error));
    } finally {
      if (packPendingRef.current === packScope) packPendingRef.current = null;
      if (isCurrentPack()) setPendingNodeAction(null);
    }
  }

  async function openResetDialog(nodeId: string) {
    const canReset = workspace?.capabilities?.nodeReset !== false && (detail?.cloudProvider === 'alibaba_cloud' || detail?.cloudProvider === 'openstack');
    if (!session.token || !detail || !canOperateNodes || trackedUpdateJobId || !canReset) return;
    const node = directoryNodes.find((n) => n.id === nodeId), req = ++resetPreviewRequestRef.current;
    resetOperationRef.current = { idempotencyKey: `node-reset:${createClientUuid()}` };
    setResetDialog({ nodeId, nodeName: node?.label ?? nodeId, preview: null, loading: true, error: null, uncertain: false });
    try {
      const preview = await previewRangeInstanceNodeReset(apiBaseUrl, session.token, detail.id, nodeId, recoveryScope.workspaceId);
      if (isCurrentScope() && req === resetPreviewRequestRef.current) setResetDialog({ nodeId, nodeName: preview.nodeName, preview, loading: false, error: null, uncertain: false });
    } catch (error) {
      if (isCurrentScope() && req === resetPreviewRequestRef.current) setResetDialog((c) => (c ? { ...c, loading: false, error: error instanceof Error ? error.message : '重置前核验失败，未执行恢复。' } : null));
    }
  }

  async function confirmNodeReset(name: string) {
    if (!session.token || !resetDialog?.preview || !resetOperationRef.current || pendingNodeAction || !canOperateNodes) return;
    const preview = resetDialog.preview;
    setPendingNodeAction({ nodeId: preview.nodeId, action: 'reset' });
    setResetDialog((c) => (c ? { ...c, error: null } : null));
    try {
      const result = await resetRangeInstanceNode(apiBaseUrl, session.token, preview, name, recoveryScope.workspaceId, resetOperationRef.current);
      if (!isCurrentScope()) return;
      if (!result.jobId) throw new Error('未取得原重置任务 ID，请核对原提交，不要新建请求。');
      setTrackedUpdateJobId(canReadJobs ? result.jobId : null); setIsNodeResetBusy(canReadJobs); setResetDialog(null); resetOperationRef.current = null;
      setErrorMessage(null); setSuccessMessage('节点重置任务已受理，尚未完成。');
      await reloadDetailSnapshot();
    } catch (error) {
      if (isCurrentScope()) setResetDialog((c) => (c ? { ...c, error: error instanceof Error ? error.message : '提交结果尚未确认，请核对原任务。', uncertain: !(error instanceof AdminApiError) || error.status >= 500 } : null));
    } finally { if (isCurrentScope()) setPendingNodeAction(null); }
  }

  async function handleNodeAction(nodeId: string, action: NodeActionName) {
    const allowed = action === 'open-vnc' ? canOpenVnc : action === 'pack-image' ? canPackImage : canOperateNodes;
    const node = directoryNodes.find((n) => n.id === nodeId && n.kind === 'ecs');
    if (!allowed || !node || !session.token || !detail) return;
    const allowDnsVerify = workspace?.capabilities?.guestDnsCommand ?? detail.cloudProvider !== 'openstack';
    if (action === 'verify-dns' && (!allowDnsVerify || !node.dns || node.cloudStatus !== 'Running')) return;
    if (['open-vnc', 'stop', 'reboot'].includes(action) && node.cloudStatus === 'Stopped') return;
    if (action === 'open-vnc') { setErrorMessage(null); setSuccessMessage(null); setVncTarget({ nodeId, label: node.label || nodeId }); return; }
    if (action === 'pack-image') {
      const target = displayedDirectoryNodes.find((i) => i.id === nodeId) ?? topologyNodes.find((i) => i.id === nodeId);
      if (target) {
        setPackImageError(null); setPackImageUnconfirmed(false); setPackTaskId(null);
        setPackImageDialog({ nodeId, displayName: readDefaultPackImageName(target.label), defaultHostName: target.kind === 'ecs' ? (target.hostName ?? '') : '', defaultPassword: '', description: '' });
      }
      return;
    }
    if (action === 'reset') { await openResetDialog(nodeId); return; }
    setPendingNodeAction({ nodeId, action }); setErrorMessage(null); setSuccessMessage(null);
    try {
      const result = await runRangeInstanceNodeAction(apiBaseUrl, session.token, detail.id, nodeId, action, {});
      if (scopeRef.current !== scopeKey) return;
      sharedScreenCache?.invalidate(apiBaseUrl, session.token, 'range-instances:');
      sharedScreenCache?.invalidate(apiBaseUrl, session.token, resourceKey);
      if (action === 'verify-dns') {
        if (result.dnsVerification) setDetail((cur) => (cur ? { ...cur, dnsVerification: { ...cur.dnsVerification, [nodeId]: result.dnsVerification! } } : cur));
        if (result.dnsVerification?.status === 'verified') setSuccessMessage('DNS 核验通过，主机内的 DNS 配置已生效。');
        else if (result.dnsVerification?.status === 'pending' || result.dnsVerification?.status === 'checking') setSuccessMessage('DNS 核验已提交，请查看节点的独立验证状态。');
        else setErrorMessage('DNS 核验未通过，请检查网卡、DNS 服务与初始化状态。实例不会自动重建。');
        await reloadDetailSnapshot();
      } else {
        const overrides = { start: ['Starting', '开机指令已提交。'], stop: ['Stopping', '关机指令已提交。'], reboot: ['Rebooting', '重启指令已提交。'] } as const;
        const [ov, msg] = overrides[action];
        setNodeStatusOverrides((c) => ({ ...c, [nodeId]: ov })); setSuccessMessage(msg);
        window.setTimeout(() => { void reloadDetailSnapshot().then((p) => { if (p?.nodeStatuses?.[nodeId]) setNodeStatusOverrides((c) => ({ ...c, [nodeId]: p.nodeStatuses![nodeId] })); }).catch(() => undefined); }, 2500);
      }
    } catch (error) {
      if (scopeRef.current === scopeKey) {
        const msg = error instanceof Error ? error.message : '节点操作失败，请稍后重试。';
        setErrorMessage(action === 'verify-dns' ? `${msg} 实例不会自动重建。` : msg);
      }
    } finally { if (scopeRef.current === scopeKey) setPendingNodeAction(null); }
  }

  const commitTopologySnapshot = (snapshot: TopologySnapshot) => {
    if (!canEditTopology) return;
    const base = historyRef.current ?? createTopologyHistory({ nodes: topologyNodes, edges: topologyEdges, viewport: topologyViewport, ...topologyRegionFields(topologyDraft?.regions) });
    const next = pushTopologySnapshot(base, snapshot);
    if (next === base) return;
    historyRef.current = next; setHistoryState(next); setChangePreview(null);
    setDraftGraph(writeTopologyViewport({ schemaVersion: INSTANCE_TOPOLOGY_SCHEMA_VERSION, nodes: next.present.nodes, edges: next.present.edges, ...topologyRegionFields(next.present.regions) }, next.present.viewport));
    setSuccessMessage(null); setErrorMessage(null);
  };

  const restoreTopologyHistory = (next: TopologyHistory, message: string) => {
    if (!canEditTopology || next === historyRef.current) return;
    historyRef.current = next; setHistoryState(next); setChangePreview(null);
    setDraftGraph(writeTopologyViewport({ schemaVersion: INSTANCE_TOPOLOGY_SCHEMA_VERSION, nodes: next.present.nodes, edges: next.present.edges, ...topologyRegionFields(next.present.regions) }, next.present.viewport));
    setSelection(clearTopologyObjects); setSuccessMessage(message); setErrorMessage(null);
  };

  const handleAddTopologyNode = (kind: 'router' | 'switch' | 'ecs' | 'container', position?: { x: number; y: number }) => {
    if (!canEditTopology || kind === 'container') return;
    const res = createDetailAddedNode({ kind, topologyNodes, deployedNodes, detail, provider: effectiveCloudProvider, position });
    if (res.error) { setErrorMessage(res.error); return; }
    commitTopologySnapshot({ nodes: [...topologyNodes, res.node!], edges: topologyEdges, viewport: topologyViewport });
    setSelection({ nodeIds: [res.node!.id], edgeIds: [] });
  };

  const handleConnectTopologyNodes = (connection: { source: string; target: string }) => {
    if (!canEditTopology) return;
    const res = connectDetailNodes(topologyNodes, topologyEdges, deployedNodeIds, connection);
    if (res.error) { setErrorMessage(res.error); return; }
    commitTopologySnapshot({ nodes: res.nodes!, edges: res.edges!, viewport: topologyViewport });
    setSelection({ nodeIds: [res.targetId!], edgeIds: [] });
  };

  const handleDeleteTopologySelection = () => {
    if (!canEditTopology) return;
    const res = deleteDetailSelection(topologyNodes, topologyEdges, deployedNodeIds, selection);
    if (res.error) { setErrorMessage(res.error); return; }
    commitTopologySnapshot({ nodes: res.nodes!, edges: res.edges!, viewport: topologyViewport });
    setSelection({ nodeIds: [], edgeIds: [] });
  };

  const handleUpdateTopologyNode = (nodeId: string, nextNode: TemplateNode) => {
    if (!canEditTopology) return;
    const next = updateDetailNode(topologyNodes, topologyEdges, deployedNodeIds, effectiveCloudProvider, nodeId, nextNode);
    commitTopologySnapshot({ ...next, viewport: topologyViewport });
  };

  const handlePositionsCommit = (positions: Array<{ id: string; position: { x: number; y: number } }>, regions?: TopologyRegion[]) => {
    if (!canEditTopology) return;
    const byId = new Map(positions.filter(({ position }) => Number.isFinite(position.x) && Number.isFinite(position.y)).map(({ id, position }) => [id, position]));
    commitTopologySnapshot({ nodes: topologyNodes.map((n) => (byId.has(n.id) ? { ...n, position: byId.get(n.id)! } : n)), edges: topologyEdges, viewport: topologyViewport, ...(regions ? { regions } : {}) });
  };

  const handleViewportCommit = (vp: TopologyViewport) => {
    if (!canEditTopology || !readTopologyViewport(vp)) return;
    const base = historyRef.current ?? createTopologyHistory({ nodes: topologyNodes, edges: topologyEdges, viewport: topologyViewport, ...topologyRegionFields(topologyDraft?.regions) });
    historyRef.current = { ...base, present: { ...base.present, viewport: vp } };
    setHistoryState(historyRef.current); setChangePreview(null);
    setDraftGraph(writeTopologyViewport({ schemaVersion: INSTANCE_TOPOLOGY_SCHEMA_VERSION, nodes: topologyNodes, edges: topologyEdges, ...topologyRegionFields(topologyDraft?.regions) }, vp));
  };

  const handleLayoutAll = (canvas?: TopologyLayoutSize) => {
    if (!canEditTopology || !topologyNodes.length) return;
    try { commitTopologySnapshot({ nodes: layoutTopology(topologyNodes, topologyEdges, canvas), edges: topologyEdges, viewport: topologyViewport }); }
    catch { setErrorMessage('自动布局失败，请保留当前节点位置。'); }
  };

  if (!isPageActive) return null;
  const recoveryActionsDisabled = Boolean(workspace?.isReadOnly) || !session.profile?.id || isRecoverySubmitting || Boolean(pendingRecoveryLookup) || recoveryInFlight;

  return (
    <main className="admin-screen range-instance-detail-screen min-w-0">
      <section className="admin-workbench-surface range-instance-detail-workbench">
        <AdminPageHeader
          title="实例详情"
          action={
            <div className="flex flex-wrap gap-2">
              {listReturn ? <Button size="sm" variant="outline" onClick={leave.close}>返回编排实例</Button> : workbenchReturn ? <WorkbenchResourceContext onReturn={leave.close} /> : null}
              {detail?.status === 'running' && canControlOrchestration && privateInstance ? (
                <InstancePowerMenu apiBaseUrl={apiBaseUrl} token={session.token} scopeKey={identityKey} target={{ kind: 'range', id: rangeId }}
                  name={detail.name || rangeId} label="实例操作" sources={[detail]}
                  disabled={workspace?.isReadOnly || workspace?.capabilities?.powerControl === false} onChanged={() => { void reloadDetailSnapshot(); }} />
              ) : null}
              {canReadImageExports ? <Button type="button" variant="outline" onClick={() => { setPackTaskId(null); setPackTasksOpen(true); }}>镜像导出</Button> : null}
            </div>
          }
        />
        {leave.confirmation}
        {isPageActive && canReadImageExports && packTasksOpen ? <PackedImageTasksDialog key={identityKey} apiBaseUrl={apiBaseUrl} token={session.token ?? ''} open onOpenChange={setPackTasksOpen} sourceRangeInstanceId={rangeId} initialTaskId={packTaskId} canVerifyImages={canWriteImage} /> : null}
        {detail && errorMessage ? <AdminNotice tone="error" className="mt-4">{errorMessage}</AdminNotice> : null}
        {isPageActive ? <AdminActionNotice message={successMessage} onDismiss={() => setSuccessMessage(null)} /> : null}

        {detail ? (
          <>
            <RangeInstanceOverview detail={detail} />
            {detail.readOnly ? (
              <RangeInstanceDelegatedControls
                apiBaseUrl={apiBaseUrl} token={session.token} workspaceId={workspace?.id} actorId={session.profile?.id ?? ''} rangeId={rangeId} detail={detail}
                canManageNodes={Boolean(canManageNodes)} canControlDelegated={Boolean(canControlDelegated)} canReleaseDelegated={Boolean(canReleaseDelegated)}
                classHostRights={classHostRights} delegatedNodesOpen={delegatedNodesOpen} delegatedReleaseOpen={delegatedReleaseOpen}
                onOpenNodes={() => setDelegatedNodesOpen(true)} onCloseNodes={() => setDelegatedNodesOpen(false)}
                onOpenRelease={() => setDelegatedReleaseOpen(true)} onCloseRelease={() => setDelegatedReleaseOpen(false)}
                onReleaseAccepted={() => { setDelegatedReleaseOpen(false); setSuccessMessage('整套回收已受理，可在原编排中核对作业。'); setLoadAttempt((v) => v + 1); }}
              />
            ) : (
              <>
                <RangeInstanceRecoveryBanners detail={detail} pendingRecoveryLookup={pendingRecoveryLookup}
                  isWorkspaceReadOnly={Boolean(workspace?.isReadOnly)} isRecoverySubmitting={isRecoverySubmitting}
                  pendingRecoveryTrigger={pendingRecoveryTrigger} recoveryActionsDisabled={recoveryActionsDisabled}
                  canRetryRecovery={detail.recoverySummary?.canRetry !== false} canControlOrchestration={canControlOrchestration}
                  canDestroyOrchestration={canDestroyOrchestration} canPerformRecovery={canPerformRecovery}
                  onRetryLookup={() => { if (pendingRecoveryLookup) setPendingRecoveryLookup({ ...pendingRecoveryLookup }); }}
                  onPerformRecovery={(t, r) => void performRecoveryAction(t, r)} onTriggerConfirm={setPendingRecoveryTrigger} />
                {!canReadJobs && detail.lastJobId ? <p className="mt-3 text-xs text-muted-foreground">当前权限可查看实例资料，作业进度需要作业读取权限。</p> : null}
                <RangeInstanceDetailToolbar
                  activeTab={activeTab} onTabChange={setActiveTab}
                  onPreloadTopology={() => void preloadRangeInstanceTopologyWorkspace().catch(() => undefined)}
                  canOperateInstance={canOperateInstance} canWriteOrchestration={canWriteOrchestration} canControlOrchestration={canControlOrchestration}
                  canCopyTemplate={canCopyTemplate} canEditTopology={canEditTopology} canApplyInstance={canApplyInstance}
                  hasSavedTemplateDraft={hasSavedTemplateDraft} isSavingDraft={isSavingDraft} isCopyingTemplate={isCopyingTemplate}
                  hasTrackedUpdateJob={Boolean(trackedUpdateJobId)} pendingAddedCount={pendingAddedHosts.length} pendingDeletedCount={pendingDeletedHosts.length}
                  onAddHost={() => handleAddTopologyNode('ecs')} onSaveDraft={() => void handleSaveDraft()} onApplyDraft={() => void handleApplyDraft()}
                  onOpenCopyTemplate={() => { setTemplateCopyName(templateCopyName || `${detail.name ?? '编排'}-副本`); setIsTemplateCopyDialogOpen(true); }}
                />
                <div className={activeTab === 'directory' ? 'range-instance-detail-content is-directory' : 'range-instance-detail-content is-topology'}>
                  {activeTab === 'directory' ? (
                    <div className="range-instance-detail-main">
                      <RangeInstanceNodeDirectory
                        nodes={displayedDirectoryNodes} onNodeAction={handleNodeAction}
                        onOpenContainerTerminal={(nodeId, label) => setContainerTerminalTarget({ nodeKey: nodeId, label })}
                        onOpenContainerProxy={async (nodeId) => {
                          const activeToken = readActiveToken();
                          if (!activeToken || !detail) return;
                          try {
                            const ps = await issueOpenStackContainerProxySession(apiBaseUrl, activeToken, detail.id, undefined, { nodeId, nodeKey: nodeId });
                            const url = resolveSameOriginContainerProxyUrl(ps.proxyPath);
                            if (!url) { setErrorMessage('返回的容器访问路径无效，请刷新页面后重试。'); return; }
                            window.open(url, '_blank', 'noopener,noreferrer');
                          } catch (error) { setErrorMessage(error instanceof Error ? error.message : '建立容器访问会话失败。'); }
                        }}
                        allowActions={canOperateNodes || canOpenVnc || canPackImage} allowControl={canOperateNodes}
                        allowDnsVerify={workspace?.capabilities?.guestDnsCommand ?? detail.cloudProvider !== 'openstack'}
                        allowVnc={canOpenVnc} allowPackImage={canPackImage} allowCredentials={canReadCredentials}
                        allowReset={workspace?.capabilities?.nodeReset !== false && (detail.cloudProvider === 'alibaba_cloud' || detail.cloudProvider === 'openstack')}
                        pendingAction={pendingNodeAction} isRefreshing={isRefreshingDetail}
                      />
                    </div>
                  ) : (
                    <RangeInstanceTopologyWorkspace
                      editable={canEditTopology} deployedNodeIds={deployedNodeIds} nodes={topologyNodes} edges={topologyEdges}
                      regions={topologyDraft?.regions} onRegionsChange={canEditTopology ? (r) => commitTopologySnapshot({ nodes: topologyNodes, edges: topologyEdges, viewport: topologyViewport, regions: readTopologyRegions(r) }) : undefined}
                      selectedNode={selectedTopologyNode} platformImageAssets={platformImageAssets}
                      instanceTypeAvailability={selectedTopologyNode?.kind === 'ecs' ? instanceTypeAvailability : null}
                      linkedSwitchIdsByHostId={linkedSwitchIdsByHostId} cloudProvider={effectiveCloudProvider}
                      openStackFlavors={openStackFlavors} openStackContainerImages={openStackContainerImages}
                      selection={selection} viewport={topologyViewport}
                      onAddNode={canEditTopology ? handleAddTopologyNode : undefined}
                      onConnect={canEditTopology ? handleConnectTopologyNodes : undefined}
                      onDeleteSelection={canEditTopology ? handleDeleteTopologySelection : undefined}
                      onLayoutAll={canEditTopology ? handleLayoutAll : undefined}
                      onNodeActivate={(nodeId) => { if (topologyNodes.some((n) => n.id === nodeId)) setSelection({ nodeIds: [nodeId], edgeIds: [] }); }}
                      onPositionsCommit={canEditTopology ? handlePositionsCommit : undefined}
                      onRedo={canEditTopology ? () => { if (historyRef.current) restoreTopologyHistory(redoTopology(historyRef.current), '已重做上一步拓扑操作。'); } : undefined}
                      onSelectionChange={(next) => {
                        const valid: TopologySelection = next.regionKey ? clearTopologyObjects(next) : {
                          nodeIds: [...new Set(next.nodeIds.filter((id) => topologyNodes.some((n) => n.id === id)))],
                          edgeIds: [...new Set(next.edgeIds.filter((id) => topologyEdges.some((e) => e.id === id)))],
                        };
                        setSelection((cur) => (hasSameTopologySelection(cur, valid) ? cur : valid));
                      }}
                      onUndo={canEditTopology ? () => { if (historyRef.current) restoreTopologyHistory(undoTopology(historyRef.current), '已撤销上一步拓扑操作。'); } : undefined}
                      onUpdateNode={canEditTopology ? handleUpdateTopologyNode : undefined}
                      onViewportCommit={canEditTopology ? handleViewportCommit : undefined}
                    />
                  )}
                </div>
              </>
            )}
          </>
        ) : errorMessage ? (
          <AsyncContentState title="实例详情加载失败" description={errorMessage} variant="error" onRetry={canReadDetail ? () => setLoadAttempt((a) => a + 1) : undefined} />
        ) : <RangeInstanceDetailContentLoading />}
      </section>

      <RangeInstanceDetailDialogs
        apiBaseUrl={apiBaseUrl} token={session.token} scopeKey={scopeKey} rangeId={rangeId} detail={detail} isPageActive={isPageActive}
        canApplyInstance={canApplyInstance} changePreview={changePreview} isSavingDraft={isSavingDraft}
        onClosePreview={() => setChangePreview(null)} onConfirmApply={() => void handleConfirmApply()}
        containerTerminalTarget={containerTerminalTarget} onCloseContainerTerminal={() => setContainerTerminalTarget(null)}
        vncTarget={vncTarget} onCloseVnc={() => setVncTarget(null)}
        canOperateNodes={canOperateNodes} resetDialog={resetDialog} isResetPending={pendingNodeAction?.action === 'reset'}
        onCloseReset={() => { setResetDialog(null); resetOperationRef.current = null; resetPreviewRequestRef.current++; }}
        onRetryResetPreview={(id) => void openResetDialog(id)} onConfirmReset={(name) => void confirmNodeReset(name)}
        pendingRecoveryTrigger={pendingRecoveryTrigger} canPerformRecovery={canPerformRecovery} isRecoverySubmitting={isRecoverySubmitting}
        onCloseRecoveryConfirm={() => setPendingRecoveryTrigger(null)} onConfirmRecovery={(t) => void performRecoveryAction(t)}
        canCopyTemplate={canCopyTemplate} isTemplateCopyDialogOpen={isTemplateCopyDialogOpen} isCopyingTemplate={isCopyingTemplate}
        templateCopyName={templateCopyName} templateCopyDescription={templateCopyDescription}
        onTemplateCopyNameChange={setTemplateCopyName} onTemplateCopyDescriptionChange={setTemplateCopyDescription}
        onCloseTemplateCopy={() => setIsTemplateCopyDialogOpen(false)} onConfirmCopyTemplate={() => void handleConfirmCopyTemplate()}
        canPackImage={canPackImage} packImageDialog={packImageDialog} packImageError={packImageError}
        packImageUnconfirmed={packImageUnconfirmed} isPackPending={pendingNodeAction?.action === 'pack-image'}
        onPackImageChange={(patch) => setPackImageDialog((c) => (c ? { ...c, ...patch } : c))}
        onClosePackImage={() => setPackImageDialog(null)}
        onOpenPackTasks={() => { setPackImageDialog(null); setPackTasksOpen(true); }}
        onConfirmPackImage={() => void handleConfirmPackImage()}
      />
    </main>
  );
}
