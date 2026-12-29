'use client';

import dynamic from 'next/dynamic';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { readAdminSession } from '@/lib/admin-auth-storage';
import { runRangeInstanceNodeAction } from '@/lib/admin-api';
import { formatAdminDateTime } from '@/lib/admin-screen';
import type { RangeInstanceChangePreview, RangeInstanceDetail, RangeNodeResetPreview } from '@/lib/admin-types';
import { teachingContextLabel } from '@/lib/instance-list-source';
import type { RangeRecoveryIntent } from '@/lib/range-recovery-intent';
import { ContainerExecTerminalDialog } from './container-exec-terminal-dialog';
import { InstancePowerBadge } from './instance-power-menu';
import { formatNetworkRuleSummary, getStatusLabel, readRecoveryCategoryLabel, readScenarioName, type PackImageDialogDraft } from './range-instance-detail-helpers';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { ConfirmActionDialog } from './shared/confirm-action-dialog';
import { PackImageDialog } from './shared/pack-image-dialog';
import { isPlatformPortMappingMode, PlatformMappedEntryCell } from './shared/platform-port-mappings';
import { VmVncDialog } from './vm-vnc-dialog';

const RangeChangePreviewDialog = dynamic(() => import('./range-change-preview-dialog').then((m) => m.RangeChangePreviewDialog));
const RangeNodeResetDialog = dynamic(() => import('./range-node-reset-dialog').then((m) => m.RangeNodeResetDialog));
const WorkspaceRangeNodesDialog = dynamic(() => import('./workspace-range-nodes-dialog').then((m) => m.WorkspaceRangeNodesDialog));
const WorkspaceRangeReleaseDialog = dynamic(() => import('./workspace-range-release-dialog').then((m) => m.WorkspaceRangeReleaseDialog));

export function RangeInstanceOverview({ detail }: { detail: RangeInstanceDetail }) {
  return (
    <section className="range-instance-overview-grid" data-read-only={detail.readOnly || undefined}>
      <div className="range-instance-overview-item"><span>实例名</span><strong>{detail.name?.trim() || detail.id}</strong></div>
      {detail.source === 'class' ? (
        <div className="range-instance-overview-item" style={detail.readOnly ? { gridColumn: '1 / -1' } : undefined}>
          <span>教学归属</span><strong>{teachingContextLabel(detail)}</strong>
        </div>
      ) : null}
      <div className="range-instance-overview-item"><span>场景名称</span><strong title={readScenarioName(detail)}>{readScenarioName(detail)}</strong></div>
      <div className="range-instance-overview-item">
        <span>当前状态</span>
        <strong data-status={detail.powerControl ? undefined : detail.status}>
          {detail.powerControl ? <InstancePowerBadge instance={detail} /> : getStatusLabel(detail.status)}
        </strong>
      </div>
      <div className="range-instance-overview-item"><span>创建人</span><strong>{detail.createdBy?.trim() || '未记录'}</strong></div>
      <div className="range-instance-overview-item"><span>创建时间</span><strong>{formatAdminDateTime(detail.createdAt)}</strong></div>
      <div className="range-instance-overview-item"><span>平台到期</span><strong>{formatAdminDateTime(detail.expiresAt)}</strong></div>
      {!detail.readOnly ? (
        <>
          <div className="range-instance-overview-item">
            <span>{isPlatformPortMappingMode(detail) ? '平台映射入口' : '公网IP（DNAT IP）'}</span>
            {isPlatformPortMappingMode(detail)
              ? <div className="min-w-0"><PlatformMappedEntryCell entries={detail.platformPortMappings} showAll emptyText="暂无" /></div>
              : <strong>{detail.accessEntry?.publicIp ?? '暂无'}</strong>}
          </div>
          <div className="range-instance-overview-item"><span>网络规则</span><strong className="break-keep">{formatNetworkRuleSummary(detail)}</strong></div>
        </>
      ) : null}
    </section>
  );
}

export function RangeInstanceRecoveryBanners({
  detail, pendingRecoveryLookup, isWorkspaceReadOnly, isRecoverySubmitting, pendingRecoveryTrigger,
  recoveryActionsDisabled, canRetryRecovery, canControlOrchestration, canDestroyOrchestration, canPerformRecovery,
  onRetryLookup, onPerformRecovery, onTriggerConfirm,
}: {
  detail: RangeInstanceDetail;
  pendingRecoveryLookup: RangeRecoveryIntent | null;
  isWorkspaceReadOnly: boolean;
  isRecoverySubmitting: boolean;
  pendingRecoveryTrigger: 'retry' | 'destroy' | null;
  recoveryActionsDisabled: boolean;
  canRetryRecovery: boolean;
  canControlOrchestration: boolean;
  canDestroyOrchestration: boolean;
  canPerformRecovery: (trigger: 'retry' | 'destroy') => boolean;
  onRetryLookup: () => void;
  onPerformRecovery: (trigger: 'retry' | 'destroy', replayOriginal?: boolean) => void;
  onTriggerConfirm: (trigger: 'retry' | 'destroy') => void;
}) {
  return (
    <>
      {pendingRecoveryLookup ? (
        <section aria-label="原请求状态确认" className="mt-4 rounded-md border border-border px-4 py-3">
          <p className="text-sm">原{pendingRecoveryLookup.trigger === 'destroy' ? '回收' : '重试'}请求结果尚未确认，正在只读查询。请确认原请求结果后再发起其他操作。</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button onClick={onRetryLookup} size="sm" type="button" variant="outline">查询请求状态</Button>
            {canPerformRecovery(pendingRecoveryLookup.trigger) ? (
              <Button
                disabled={isWorkspaceReadOnly || isRecoverySubmitting}
                onClick={() => onPerformRecovery(pendingRecoveryLookup.trigger, true)}
                size="sm" type="button" variant="outline"
              >
                安全重试原请求
              </Button>
            ) : null}
          </div>
        </section>
      ) : null}
      {detail.status === 'create_failed' || detail.status === 'destroy_failed' ? (
        <section aria-label="失败恢复" className="mt-4 rounded-md border border-destructive/40 bg-destructive/5 px-4 py-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-semibold">实例恢复{detail.recoverySummary ? ` · ${readRecoveryCategoryLabel(detail.recoverySummary.category)}` : ''}</p>
              <p className="mt-1 text-sm text-muted-foreground">{detail.recoverySummary?.summary ?? detail.errorSummary?.trim() ?? '实例当前处于失败状态，请查看任务详情确认原因。'}</p>
              {detail.recoverySummary?.suggestions.length ? (
                <ul className="mt-1 list-disc pl-5 text-xs text-muted-foreground">
                  {detail.recoverySummary.suggestions.map((s) => <li key={s}>{s}</li>)}
                </ul>
              ) : null}
              {detail.status === 'create_failed' && !canRetryRecovery ? (
                <p className="mt-1 text-xs text-destructive">该失败通常需要先按上述建议处理根因；确认已处理后可直接重试创建。</p>
              ) : null}
            </div>
            <div className="flex shrink-0 flex-wrap gap-2">
              {detail.status === 'create_failed' && canControlOrchestration ? (
                <Button disabled={recoveryActionsDisabled} onClick={() => onPerformRecovery('retry')} size="sm" type="button" variant="outline">
                  {isRecoverySubmitting && pendingRecoveryTrigger === null ? '处理中...' : '重试创建'}
                </Button>
              ) : null}
              {detail.status === 'destroy_failed' && canControlOrchestration ? (
                <Button disabled={recoveryActionsDisabled} onClick={() => onTriggerConfirm('retry')} size="sm" type="button" variant="outline">重试回收</Button>
              ) : null}
              {detail.status === 'create_failed' && canDestroyOrchestration ? (
                <Button disabled={recoveryActionsDisabled} onClick={() => onTriggerConfirm('destroy')} size="sm" type="button" variant="destructive">回收资源</Button>
              ) : null}
            </div>
          </div>
        </section>
      ) : null}
    </>
  );
}

export function RangeInstanceDelegatedControls({
  apiBaseUrl, token, workspaceId, actorId, rangeId, detail, canManageNodes, canControlDelegated, canReleaseDelegated,
  classHostRights, delegatedNodesOpen, delegatedReleaseOpen, onOpenNodes, onCloseNodes, onOpenRelease, onCloseRelease, onReleaseAccepted,
}: {
  apiBaseUrl: string; token: string | null; workspaceId?: string; actorId: string; rangeId: string; detail: RangeInstanceDetail;
  canManageNodes: boolean; canControlDelegated: boolean; canReleaseDelegated: boolean;
  classHostRights?: { credentials: boolean; vnc: boolean };
  delegatedNodesOpen: boolean; delegatedReleaseOpen: boolean;
  onOpenNodes: () => void; onCloseNodes: () => void; onOpenRelease: () => void; onCloseRelease: () => void; onReleaseAccepted: () => void;
}) {
  return (
    <>
      {canManageNodes ? <Button id="workspace-range-nodes" variant="outline" size="sm" className="mr-2" onClick={onOpenNodes}>节点管理</Button> : null}
      {canManageNodes && delegatedNodesOpen && token && workspaceId ? (
        <WorkspaceRangeNodesDialog key={`${workspaceId}:${rangeId}`} apiBaseUrl={apiBaseUrl} token={token} workspaceId={workspaceId}
          actorId={actorId} rangeId={rangeId} canControl={canControlDelegated} hostRights={classHostRights} deadline={detail.expiresAt}
          targetAccessMode={detail.targetAccessMode ?? detail.accessMode} platformPortMappings={detail.platformPortMappings}
          name={detail.name ?? rangeId} classInstance={detail.source === 'class'} onClose={onCloseNodes} />
      ) : null}
      {canReleaseDelegated ? <Button id="workspace-range-release" variant="outline" size="sm" onClick={onOpenRelease}>回收整套编排</Button>
        : !canManageNodes ? <p className="mt-3 text-sm text-muted-foreground">当前权限可查看实例基本信息。</p> : null}
      {canReleaseDelegated && delegatedReleaseOpen && token && workspaceId ? (
        <WorkspaceRangeReleaseDialog key={`${workspaceId}:${rangeId}`} apiBaseUrl={apiBaseUrl} token={token} workspaceId={workspaceId}
          rangeId={rangeId} onClose={onCloseRelease} onAccepted={onReleaseAccepted} />
      ) : null}
    </>
  );
}

export function RangeInstanceDetailToolbar({
  activeTab, onTabChange, onPreloadTopology, canOperateInstance, canWriteOrchestration, canControlOrchestration,
  canCopyTemplate, canEditTopology, canApplyInstance, hasSavedTemplateDraft, isSavingDraft, isCopyingTemplate,
  hasTrackedUpdateJob, pendingAddedCount, pendingDeletedCount, onAddHost, onSaveDraft, onApplyDraft, onOpenCopyTemplate,
}: {
  activeTab: 'directory' | 'topology'; onTabChange: (tab: 'directory' | 'topology') => void; onPreloadTopology: () => void;
  canOperateInstance: boolean; canWriteOrchestration: boolean; canControlOrchestration: boolean; canCopyTemplate: boolean;
  canEditTopology: boolean; canApplyInstance: boolean; hasSavedTemplateDraft: boolean; isSavingDraft: boolean;
  isCopyingTemplate: boolean; hasTrackedUpdateJob: boolean; pendingAddedCount: number; pendingDeletedCount: number;
  onAddHost: () => void; onSaveDraft: () => void; onApplyDraft: () => void; onOpenCopyTemplate: () => void;
}) {
  return (
    <>
      <div className="range-instance-detail-toolbar">
        <Tabs onValueChange={(v) => onTabChange(v as 'directory' | 'topology')} value={activeTab}>
          <TabsList aria-label="实例详情视图切换" variant="line">
            <TabsTrigger value="directory">节点目录</TabsTrigger>
            <TabsTrigger value="topology" onMouseEnter={onPreloadTopology} onFocus={onPreloadTopology}>拓扑结构</TabsTrigger>
          </TabsList>
        </Tabs>
        {activeTab === 'topology' && canOperateInstance && (canWriteOrchestration || canCopyTemplate) ? (
          <div className="range-instance-workbench-actions">
            {canWriteOrchestration ? (
              <>
                <Button disabled={!canEditTopology} onClick={onAddHost} size="sm" type="button" variant="outline">添加主机</Button>
                <Button disabled={isSavingDraft || isCopyingTemplate} onClick={onSaveDraft} size="sm" type="button" variant="outline">{isSavingDraft ? '处理中...' : '保存草稿'}</Button>
              </>
            ) : null}
            {canWriteOrchestration && canControlOrchestration ? (
              <Button
                disabled={!canApplyInstance || isSavingDraft || isCopyingTemplate || hasTrackedUpdateJob}
                title={!canApplyInstance ? '当前尚未开放编排资源变更。' : undefined}
                onClick={onApplyDraft} size="sm" type="button" variant="outline"
              >
                {isSavingDraft ? '处理中...' : '预览变更'}
              </Button>
            ) : null}
            {canCopyTemplate ? (
              <Button
                disabled={isSavingDraft || isCopyingTemplate || (!canWriteOrchestration && !hasSavedTemplateDraft)}
                title={!canWriteOrchestration && !hasSavedTemplateDraft ? '实例尚无已保存草稿，需要先保存草稿后再另存。' : undefined}
                onClick={onOpenCopyTemplate} size="sm" type="button"
              >
                {isCopyingTemplate ? '处理中...' : '另存为新拓扑'}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      {activeTab === 'topology' && (pendingAddedCount > 0 || pendingDeletedCount > 0) ? (
        <AdminNotice tone={pendingDeletedCount ? 'warning' : 'info'} className="mb-3">
          <div className="flex flex-wrap gap-x-3 gap-y-1"><span>待创建主机 {pendingAddedCount}</span><span>待回收主机 {pendingDeletedCount}</span><span>草稿尚未应用</span></div>
        </AdminNotice>
      ) : null}
    </>
  );
}

export function RangeInstanceDetailDialogs(p: {
  apiBaseUrl: string; token: string | null; scopeKey: string; rangeId: string; detail: RangeInstanceDetail | null; isPageActive: boolean;
  preview: { canApply: boolean; data: RangeInstanceChangePreview | null; pending: boolean; onClose: () => void; onConfirm: () => void };
  terminals: { container: { nodeKey: string; label: string } | null; onCloseContainer: () => void; vnc: { nodeId: string; label: string } | null; onCloseVnc: () => void };
  reset: {
    canOperate: boolean; dialog: { nodeId: string; nodeName: string; preview: RangeNodeResetPreview | null; loading: boolean; error: string | null; uncertain: boolean } | null;
    pending: boolean; onClose: () => void; onRetryPreview: (nodeId: string) => void; onConfirm: (name: string) => void;
  };
  recovery: {
    trigger: 'retry' | 'destroy' | null; canPerform: (trigger: 'retry' | 'destroy') => boolean;
    pending: boolean; onClose: () => void; onConfirm: (trigger: 'retry' | 'destroy') => void;
  };
  templateCopy: {
    canCopy: boolean; open: boolean; pending: boolean; name: string; description: string;
    onNameChange: (v: string) => void; onDescriptionChange: (v: string) => void; onClose: () => void; onConfirm: () => void;
  };
  packImage: {
    canPack: boolean; dialog: PackImageDialogDraft | null; error: string | null; unconfirmed: boolean; pending: boolean;
    onChange: (patch: Partial<PackImageDialogDraft>) => void; onClose: () => void; onOpenTasks: () => void; onConfirm: () => void;
  };
}) {
  const { apiBaseUrl, token, scopeKey, rangeId, detail, isPageActive, preview, terminals, reset, recovery, templateCopy, packImage } = p;
  return (
    <>
      {preview.canApply && preview.data ? (
        <RangeChangePreviewDialog preview={preview.data} pending={preview.pending} onClose={preview.onClose} onConfirm={preview.onConfirm} />
      ) : null}
      {terminals.container && detail && token ? (
        <ContainerExecTerminalDialog apiBaseUrl={apiBaseUrl} token={token} instanceId={detail.id}
          nodeKey={terminals.container.nodeKey} containerLabel={terminals.container.label} open
          onOpenChange={(open) => { if (!open) terminals.onCloseContainer(); }} />
      ) : null}
      {terminals.vnc && detail && token ? (
        <VmVncDialog key={`${scopeKey}:${terminals.vnc.nodeId}`} open title={terminals.vnc.label} apiBaseUrl={apiBaseUrl}
          loadUrl={async () => {
            const activeToken = readAdminSession()?.token ?? token;
            if (!activeToken) throw new Error('会话已失效，请重新登录。');
            const result = await runRangeInstanceNodeAction(apiBaseUrl, activeToken, detail.id, terminals.vnc!.nodeId, 'open-vnc', {});
            return result.webTerminalUrl ?? result.vncUrl ?? null;
          }}
          onOpenChange={(open) => { if (!open) terminals.onCloseVnc(); }} />
      ) : null}
      {reset.canOperate && reset.dialog ? (
        <RangeNodeResetDialog key={reset.dialog.nodeId} {...reset.dialog} pending={reset.pending}
          onClose={reset.onClose} onRetryPreview={() => reset.onRetryPreview(reset.dialog!.nodeId)} onConfirm={reset.onConfirm} />
      ) : null}
      <ConfirmActionDialog
        confirmLabel={recovery.trigger === 'retry' ? '确认重试' : '确认回收'}
        description={recovery.trigger === 'retry' ? `将重试回收“${detail?.name?.trim() || rangeId}”的剩余资源，不可恢复。` : `将回收“${detail?.name?.trim() || rangeId}”已创建资源，不可恢复。`}
        open={recovery.trigger !== null && recovery.canPerform(recovery.trigger)} pending={recovery.pending}
        title={recovery.trigger === 'retry' ? '重试回收实例资源' : '回收失败实例资源'}
        onConfirm={() => { if (recovery.trigger) recovery.onConfirm(recovery.trigger); }}
        onOpenChange={(open) => { if (!open && !recovery.pending) recovery.onClose(); }}
      />
      <AdminDialog
        open={templateCopy.canCopy && templateCopy.open} size="compact" title="另存为新拓扑" pending={templateCopy.pending}
        onOpenChange={(open) => { if (!open) templateCopy.onClose(); }}
        footer={
          <>
            <Button disabled={templateCopy.pending} variant="outline" onClick={templateCopy.onClose}>取消</Button>
            <Button disabled={templateCopy.pending || !templateCopy.name.trim()} onClick={templateCopy.onConfirm}>
              {templateCopy.pending ? '正在保存…' : '保存新拓扑'}
            </Button>
          </>
        }
      >
        <div className="grid gap-3">
          <label className="grid gap-2 text-sm">
            <span>新拓扑名称</span>
            <Input autoFocus maxLength={80} aria-label="新拓扑名称" value={templateCopy.name} disabled={templateCopy.pending} onChange={(e) => templateCopy.onNameChange(e.target.value)} />
          </label>
          <label className="grid gap-2 text-sm">
            <span>描述</span>
            <Input aria-label="新拓扑描述" value={templateCopy.description} disabled={templateCopy.pending} onChange={(e) => templateCopy.onDescriptionChange(e.target.value)} />
          </label>
        </div>
      </AdminDialog>
      {isPageActive && packImage.canPack && packImage.dialog && detail ? (
        <PackImageDialog variant="range" values={packImage.dialog} pending={packImage.pending} error={packImage.error} unconfirmed={packImage.unconfirmed}
          onChange={packImage.onChange} onClose={packImage.onClose} onOpenExportTasks={packImage.onOpenTasks} onConfirm={packImage.onConfirm} />
      ) : null}
    </>
  );
}
