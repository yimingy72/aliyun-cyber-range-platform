'use client';

import { useEffect, useRef, useState } from 'react';
import { createClientUuid } from '@/lib/client-uuid';
import {
  AdminApiError, fetchProvisionJobDetail, fetchRangeRecoveryStatus,
  previewRangeInstanceNodeReset, resetRangeInstanceNode, triggerRangeAction,
  type RangeNodeResetOperation,
} from '@/lib/admin-api';
import { useAdminScreenCache } from '@/lib/admin-screen-cache';
import type { RangeInstanceDetail, RangeNodeResetPreview } from '@/lib/admin-types';
import {
  beginRangeRecoveryIntent,
  clearRangeRecoveryIntent,
  readRangeRecoveryIntent,
  type RangeRecoveryIntent,
} from '@/lib/range-recovery-intent';

type RecoveryScope = { apiBaseUrl: string; userId: string; workspaceId: string; rangeId: string };

export function useRangeInstanceRecovery({
  apiBaseUrl,
  rangeId,
  resourceKey,
  identityKey,
  scopeKey,
  detailScopeMatches,
  detail,
  isPageActive,
  isWorkspaceReadOnly,
  userId,
  canReadDetail,
  canReadJobs,
  canPerformRecovery,
  readActiveToken,
  isCurrentScope,
  reloadDetailSnapshot,
  setErrorMessage,
  setSuccessMessage,
}: {
  apiBaseUrl: string;
  rangeId: string;
  resourceKey: string;
  identityKey: string;
  scopeKey: string;
  detailScopeMatches: boolean;
  detail: RangeInstanceDetail | null;
  isPageActive: boolean;
  isWorkspaceReadOnly: boolean;
  userId: string;
  canReadDetail: boolean;
  canReadJobs: boolean;
  canPerformRecovery: (trigger: 'retry' | 'destroy') => boolean;
  readActiveToken: () => string | null;
  isCurrentScope: () => boolean;
  reloadDetailSnapshot: () => Promise<RangeInstanceDetail | null>;
  setErrorMessage: (msg: string | null) => void;
  setSuccessMessage: (msg: string | null) => void;
}) {
  const sharedScreenCache = useAdminScreenCache();
  const recoveryScope: RecoveryScope = { apiBaseUrl, userId, workspaceId: identityKey.split('\u0000')[4] ?? '', rangeId };
  const recoveryContextRef = useRef({ scope: scopeKey });
  if (recoveryContextRef.current.scope !== scopeKey) recoveryContextRef.current = { scope: scopeKey };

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

  const resetRecoveryForIdentity = () => {
    setTrackedUpdateJobId(null);
    setIsNodeResetBusy(false);
    setPendingRecoveryTrigger(null);
    setIsRecoverySubmitting(false);
    setPendingRecoveryLookup(readRangeRecoveryIntent(recoveryScope));
    recoveryTriggeredJobsRef.current.clear();
    acceptedRecoveryRef.current = null;
    recoverySubmittingRef.current = null;
  };

  useEffect(() => {
    if (isPageActive && !acceptedRecoveryRef.current) setPendingRecoveryLookup(readRangeRecoveryIntent(recoveryScope));
  }, [isPageActive, identityKey]);

  useEffect(() => {
    recoverySubmittingRef.current = null;
    setIsRecoverySubmitting(false);
    setPendingRecoveryTrigger(null);
  }, [scopeKey]);

  function acceptRecoveryIntent(intent: RangeRecoveryIntent, jobId: string, message = '原请求已受理，正在跟踪任务。') {
    acceptedRecoveryRef.current = { intent, jobId };
    recoveryTriggeredJobsRef.current.add(jobId);
    setTrackedUpdateJobId(canReadJobs ? jobId : null);
    if (!canReadJobs) {
      clearRangeRecoveryIntent(recoveryScope, intent.key);
      acceptedRecoveryRef.current = null;
      recoveryTriggeredJobsRef.current.delete(jobId);
      void reloadDetailSnapshot().catch(() => {
        if (isCurrentScope()) setErrorMessage('原请求已受理，实例状态刷新失败，请重新加载详情。');
      });
    }
    setPendingRecoveryLookup(null);
    recoverySubmittingRef.current = null;
    setIsRecoverySubmitting(false);
    setPendingRecoveryTrigger(null);
    setErrorMessage(null);
    setSuccessMessage(message);
    const activeToken = readActiveToken();
    sharedScreenCache?.invalidate(apiBaseUrl, activeToken, 'range-instances:');
    sharedScreenCache?.invalidate(apiBaseUrl, activeToken, resourceKey);
  }

  useEffect(() => {
    if (!canReadDetail || !isPageActive || !readActiveToken() || !pendingRecoveryLookup) return;
    let isActive = true;
    let timer: number | undefined;
    const intent = pendingRecoveryLookup;
    const ctx = recoveryContextRef.current;
    const isCurrent = () =>
      isActive && isCurrentScope() && recoveryContextRef.current === ctx
      && acceptedRecoveryRef.current?.intent.key !== intent.key
      && readRangeRecoveryIntent(recoveryScope)?.key === intent.key;

    async function pollRecovery() {
      const token = readActiveToken();
      if (!token) return;
      try {
        const receipt = await fetchRangeRecoveryStatus(apiBaseUrl, token, rangeId, intent.trigger, intent.key);
        if (!isCurrent()) return;
        if (receipt.state === 'accepted' && receipt.jobId) { acceptRecoveryIntent(intent, receipt.jobId); return; }
        if (receipt.state === 'rejected') {
          clearRangeRecoveryIntent(recoveryScope, intent.key);
          setPendingRecoveryLookup(null);
          recoverySubmittingRef.current = null;
          setIsRecoverySubmitting(false);
          setPendingRecoveryTrigger(null);
          setTrackedUpdateJobId(null);
          setErrorMessage(`原请求已被服务端明确拒绝，请确认当前状态后再操作。${receipt.errorCode ? `（${receipt.errorCode}）` : ''}`);
          return;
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
    if (!canReadJobs || !isPageActive || !readActiveToken() || !detailScopeMatches || !trackedUpdateJobId || pendingRecoveryLookup || (readRangeRecoveryIntent(recoveryScope) && !acceptedRecoveryRef.current)) return;
    let isActive = true;
    let timer: number | undefined;
    const jobId = trackedUpdateJobId;
    const detailStatus = detail?.status ?? '';

    async function pollJob() {
      const token = readActiveToken();
      if (!token) return;
      try {
        const { job } = await fetchProvisionJobDetail(apiBaseUrl, token, jobId);
        if (!isActive || !isCurrentScope()) return;
        const inFlight = ['pending_create', 'creating', 'pending_destroy', 'destroying'].includes(detailStatus);
        if (!['update', 'reset'].includes(job.jobType) && !inFlight && !recoveryTriggeredJobsRef.current.has(jobId)) {
          setTrackedUpdateJobId(null);
          return;
        }
        if (['succeeded', 'failed', 'cancelled'].includes(job.status)) {
          sharedScreenCache?.invalidate(apiBaseUrl, token, 'range-instances:');
          const payload = await reloadDetailSnapshot();
          if (!isActive || !isCurrentScope()) return;
          if (!payload) { timer = window.setTimeout(() => void pollJob(), 2000); return; }
          setTrackedUpdateJobId(null);
          recoveryTriggeredJobsRef.current.delete(jobId);
          if (job.jobType === 'reset') setIsNodeResetBusy(false);
          if (acceptedRecoveryRef.current?.jobId === jobId) {
            clearRangeRecoveryIntent(recoveryScope, acceptedRecoveryRef.current.intent.key);
            acceptedRecoveryRef.current = null;
          }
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

  const recoveryInFlight = Boolean(trackedUpdateJobId && recoveryTriggeredJobsRef.current.has(trackedUpdateJobId));

  async function performRecoveryAction(trigger: 'retry' | 'destroy', replayOriginal = false) {
    const token = readActiveToken();
    const recoveryDisabled = isWorkspaceReadOnly || !userId || isRecoverySubmitting || Boolean(pendingRecoveryLookup) || recoveryInFlight;
    if (!canPerformRecovery(trigger) || !token || !detail || isWorkspaceReadOnly || recoverySubmittingRef.current || (!replayOriginal && recoveryDisabled)) return;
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
    recoverySubmittingRef.current = intent.key;
    setIsRecoverySubmitting(true);
    setPendingRecoveryLookup(intent);
    setErrorMessage(null);
    setSuccessMessage(null);
    let receivedJob = false;
    try {
      const job = await triggerRangeAction(apiBaseUrl, token, detail.id, intent.trigger, intent.key);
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
        recoverySubmittingRef.current = null;
        setIsRecoverySubmitting(false);
        setPendingRecoveryTrigger(null);
      }
    }
  }

  return {
    trackedUpdateJobId,
    setTrackedUpdateJobId,
    isNodeResetBusy,
    setIsNodeResetBusy,
    pendingRecoveryTrigger,
    setPendingRecoveryTrigger,
    isRecoverySubmitting,
    pendingRecoveryLookup,
    setPendingRecoveryLookup,
    recoveryInFlight,
    acceptedRecoveryJobId: acceptedRecoveryRef.current?.jobId ?? null,
    resetRecoveryForIdentity,
    performRecoveryAction,
  };
}

export type ResetDialogState = { nodeId: string; nodeName: string; preview: RangeNodeResetPreview | null; loading: boolean; error: string | null; uncertain: boolean };

export function useRangeNodeReset({
  apiBaseUrl, workspaceId, detail, canOperateNodes, canReadJobs, canResetCapability, trackedUpdateJobId, pendingNodeAction,
  readActiveToken, isCurrentScope, setPendingNodeAction, setTrackedUpdateJobId, setIsNodeResetBusy,
  setErrorMessage, setSuccessMessage, reloadDetailSnapshot,
}: {
  apiBaseUrl: string; workspaceId: string; detail: RangeInstanceDetail | null;
  canOperateNodes: boolean; canReadJobs: boolean; canResetCapability: boolean;
  trackedUpdateJobId: string | null; pendingNodeAction: { nodeId: string; action: string } | null;
  readActiveToken: () => string | null; isCurrentScope: () => boolean;
  setPendingNodeAction: (a: { nodeId: string; action: 'reset' } | null) => void;
  setTrackedUpdateJobId: (id: string | null) => void; setIsNodeResetBusy: (busy: boolean) => void;
  setErrorMessage: (m: string | null) => void; setSuccessMessage: (m: string | null) => void;
  reloadDetailSnapshot: () => Promise<RangeInstanceDetail | null>;
}) {
  const [resetDialog, setResetDialog] = useState<ResetDialogState | null>(null);
  const resetOperationRef = useRef<RangeNodeResetOperation | null>(null);
  const resetPreviewRequestRef = useRef(0);

  const closeResetDialog = () => { setResetDialog(null); resetOperationRef.current = null; resetPreviewRequestRef.current++; };

  async function openResetDialog(nodeId: string, fallbackName: string) {
    const token = readActiveToken();
    const canReset = canResetCapability && (detail?.cloudProvider === 'alibaba_cloud' || detail?.cloudProvider === 'openstack');
    if (!token || !detail || !canOperateNodes || trackedUpdateJobId || !canReset) return;
    const req = ++resetPreviewRequestRef.current;
    resetOperationRef.current = { idempotencyKey: `node-reset:${createClientUuid()}` };
    setResetDialog({ nodeId, nodeName: fallbackName, preview: null, loading: true, error: null, uncertain: false });
    try {
      const preview = await previewRangeInstanceNodeReset(apiBaseUrl, token, detail.id, nodeId, workspaceId);
      if (isCurrentScope() && req === resetPreviewRequestRef.current) setResetDialog({ nodeId, nodeName: preview.nodeName, preview, loading: false, error: null, uncertain: false });
    } catch (error) {
      if (isCurrentScope() && req === resetPreviewRequestRef.current) setResetDialog((c) => (c ? { ...c, loading: false, error: error instanceof Error ? error.message : '重置前核验失败，未执行恢复。' } : null));
    }
  }

  async function confirmNodeReset(name: string) {
    const token = readActiveToken();
    if (!token || !resetDialog?.preview || !resetOperationRef.current || pendingNodeAction || !canOperateNodes) return;
    const preview = resetDialog.preview;
    setPendingNodeAction({ nodeId: preview.nodeId, action: 'reset' });
    setResetDialog((c) => (c ? { ...c, error: null } : null));
    try {
      const result = await resetRangeInstanceNode(apiBaseUrl, token, preview, name, workspaceId, resetOperationRef.current);
      if (!isCurrentScope()) return;
      if (!result.jobId) throw new Error('未取得原重置任务 ID，请核对原提交，不要新建请求。');
      setTrackedUpdateJobId(canReadJobs ? result.jobId : null);
      setIsNodeResetBusy(canReadJobs);
      setResetDialog(null);
      resetOperationRef.current = null;
      setErrorMessage(null);
      setSuccessMessage('节点重置任务已受理，尚未完成。');
      await reloadDetailSnapshot();
    } catch (error) {
      if (isCurrentScope()) setResetDialog((c) => (c ? { ...c, error: error instanceof Error ? error.message : '提交结果尚未确认，请核对原任务。', uncertain: !(error instanceof AdminApiError) || error.status >= 500 } : null));
    } finally { if (isCurrentScope()) setPendingNodeAction(null); }
  }

  return { resetDialog, closeResetDialog, openResetDialog, confirmNodeReset };
}
