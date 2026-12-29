'use client';

import type React from 'react';
import dynamic from 'next/dynamic';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { triggerSingleInstanceAction } from '@/lib/admin-api';
import { readAdminSession } from '@/lib/admin-auth-storage';
import type { OpenStackContainerLease, RangeInstance } from '@/lib/admin-types';
import { AdminDialog } from '../shared/admin-dialog';
import { AdminNotice } from '../shared/admin-notice';
import { ConfirmActionDialog } from '../shared/confirm-action-dialog';
import { ManagePortMappingsDialog } from '../shared/platform-port-mappings';
import { VmVncDialog } from '../vm-vnc-dialog';
import { detectDefaultAccount, readContainerLeaseName, type ConfirmSingleAction, type PackImageDialogState } from './single-instance-helpers';

const ClassHostDialog = dynamic(() => import('../class-host-access').then((m) => m.ClassHostDialog));
const ManagedInstancePower = dynamic(() => import('../teaching-instance-power').then((m) => m.TeachingInstancePower));
const TeachingInstanceReboot = dynamic(() => import('../teaching-instance-reboot').then((m) => m.TeachingInstanceReboot));
const ContainerExecTerminalDialog = dynamic(() => import('../container-exec-terminal-dialog').then((m) => m.ContainerExecTerminalDialog));

export function SingleInstanceDialogs({
  isPageActive,
  apiBaseUrl,
  token,
  launchScope,
  isReadOnly,
  canReadPackTasks,
  canControlInstances,
  canManageReboot,
  canManagePower,
  canManageRelease,
  classHostRights,
  pendingActionInstanceId,
  requestManagedInstance,
  refreshManagedInstance,
  packImageDialog,
  packImageError,
  packImageUnconfirmed,
  onPackImageChange,
  onClosePackImage,
  onOpenPackTasks,
  onConfirmPackImage,
  hostTarget,
  hostInstance,
  onCloseHost,
  rebootTarget,
  currentReboot,
  onCloseReboot,
  powerTarget,
  currentPower,
  chosenPower,
  chosenPowerLabel,
  onClosePower,
  releaseTarget,
  currentRelease,
  canConfirmRelease,
  onCloseRelease,
  containerSnapshotTarget,
  containerSnapshotForm,
  containerSnapshotBusy,
  containerSnapshotError,
  onContainerSnapshotFormChange,
  onCloseContainerSnapshot,
  onSubmitContainerSnapshot,
  containerDestroyTarget,
  containerBusyId,
  onCloseContainerDestroy,
  onConfirmContainerDestroy,
  containerTerminalTarget,
  onCloseContainerTerminal,
  vncTarget,
  onCloseVnc,
  portMappingTarget,
  onClosePortMapping,
  onChangedPortMapping,
  confirmAction,
  isConfirmPending,
  onCloseConfirmAction,
  onConfirmAction,
}: {
  isPageActive: boolean;
  apiBaseUrl: string;
  token: string;
  launchScope: string;
  isReadOnly: boolean;
  canReadPackTasks: boolean;
  canControlInstances: boolean;
  canManageReboot: boolean;
  canManagePower: boolean;
  canManageRelease: boolean;
  classHostRights: { credentials: boolean; vnc: boolean };
  pendingActionInstanceId: string | null;
  requestManagedInstance: <T>(path: string, method?: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
  refreshManagedInstance: () => void;
  packImageDialog: PackImageDialogState | null;
  packImageError: string | null;
  packImageUnconfirmed: boolean;
  onPackImageChange: (patch: Partial<PackImageDialogState>) => void;
  onClosePackImage: () => void;
  onOpenPackTasks: (sourceId: string) => void;
  onConfirmPackImage: () => void;
  hostTarget: { id: string; triggerId: string } | null;
  hostInstance?: RangeInstance;
  onCloseHost: () => void;
  rebootTarget: RangeInstance | null;
  currentReboot?: RangeInstance['workspaceReboot'];
  onCloseReboot: () => void;
  powerTarget: { instance: RangeInstance; showReceipt: boolean } | null;
  currentPower?: RangeInstance['workspacePower'];
  chosenPower: 'economical_stop' | 'resume' | null | undefined;
  chosenPowerLabel: string;
  onClosePower: () => void;
  releaseTarget: { instance: RangeInstance; showReceipt: boolean; triggerId: string } | null;
  currentRelease?: RangeInstance['workspaceRelease'];
  canConfirmRelease: boolean;
  onCloseRelease: () => void;
  containerSnapshotTarget: OpenStackContainerLease | null;
  containerSnapshotForm: { targetRepo: string; targetTag: string; comment: string; push: boolean };
  containerSnapshotBusy: boolean;
  containerSnapshotError: string | null;
  onContainerSnapshotFormChange: (updater: (prev: { targetRepo: string; targetTag: string; comment: string; push: boolean }) => { targetRepo: string; targetTag: string; comment: string; push: boolean }) => void;
  onCloseContainerSnapshot: () => void;
  onSubmitContainerSnapshot: (event: React.FormEvent<HTMLFormElement>) => void;
  containerDestroyTarget: OpenStackContainerLease | null;
  containerBusyId: string | null;
  onCloseContainerDestroy: () => void;
  onConfirmContainerDestroy: (lease: OpenStackContainerLease) => void;
  containerTerminalTarget: { instanceId: string; label: string } | null;
  onCloseContainerTerminal: () => void;
  vncTarget: { instanceId: string; name: string; returnFocusId?: string } | null;
  onCloseVnc: () => void;
  portMappingTarget: RangeInstance | null;
  onClosePortMapping: () => void;
  onChangedPortMapping: () => void;
  confirmAction: ConfirmSingleAction;
  isConfirmPending: boolean;
  onCloseConfirmAction: () => void;
  onConfirmAction: () => void;
}) {
  if (!isPageActive) return null;
  const powerSnapshot = powerTarget?.instance.workspacePower;
  const releaseSnapshot = releaseTarget?.instance.workspaceRelease;

  return (
    <>
      {packImageDialog ? (
        <AdminDialog
          open
          pending={pendingActionInstanceId === packImageDialog.instanceId}
          title="打包为镜像"
          onOpenChange={(open) => !open && onClosePackImage()}
          footer={
            <>
              <Button disabled={pendingActionInstanceId === packImageDialog.instanceId} type="button" variant="outline" onClick={onClosePackImage}>取消</Button>
              <Button disabled={pendingActionInstanceId === packImageDialog.instanceId || packImageUnconfirmed || packImageDialog.displayName.trim().length === 0} type="button" onClick={onConfirmPackImage}>
                {pendingActionInstanceId === packImageDialog.instanceId ? '处理中...' : '确认打包'}
              </Button>
            </>
          }
        >
          <div className="single-instance-dialog-body">
            {packImageError ? <AdminNotice tone="error" className="mb-3">{packImageError}</AdminNotice> : null}
            {packImageError && canReadPackTasks ? (
              <Button type="button" variant="outline" disabled={pendingActionInstanceId === packImageDialog.instanceId} onClick={() => onOpenPackTasks(packImageDialog.instanceId)}>查看导出记录</Button>
            ) : null}
            <div className="single-instance-dialog-grid">
              {([
                { id: 'single-instance-pack-image-name', label: '镜像名', field: 'displayName', autoFocus: true },
                { id: 'single-instance-pack-image-hostname', label: '默认主机名', field: 'defaultHostName', placeholder: '留空则使用当前主机名' },
                { id: 'single-instance-pack-image-password', label: '默认密码', field: 'defaultPassword', placeholder: '留空则沿用原实例密码' },
                { id: 'single-instance-pack-image-description', label: '镜像备注', field: 'description', placeholder: '选填' },
              ] as const).map(({ id, label, field, ...rest }) => (
                <div key={id} className="single-instance-form-row single-instance-form-row-full">
                  <label className="single-instance-form-label" htmlFor={id}>{label}</label>
                  <div className="single-instance-form-control">
                    <Input id={id} aria-label={label} value={packImageDialog[field]} onChange={(e) => onPackImageChange({ [field]: e.target.value })} {...rest} />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </AdminDialog>
      ) : null}

      {hostTarget && hostInstance && (classHostRights.credentials || classHostRights.vnc) ? (
        <ClassHostDialog key={`${launchScope}:${hostInstance.id}`} {...classHostRights} request={requestManagedInstance} endpoint={`/admin/instances/${encodeURIComponent(hostInstance.id)}`} name={hostInstance.name || hostInstance.id} deadline={hostInstance.expiresAt} returnFocusId={hostTarget.triggerId} onClose={onCloseHost} />
      ) : null}

      {rebootTarget?.workspaceReboot && canManageReboot ? (
        <AdminDialog open title={`重启 ${rebootTarget.name || rebootTarget.id}`} returnFocusId={`single-actions-${rebootTarget.id}`} onOpenChange={(open) => { if (!open) onCloseReboot(); }}>
          <div className="grid gap-3">
            <p className="text-sm">重启将短暂中断服务。</p>
            <TeachingInstanceReboot request={requestManagedInstance} instanceId={rebootTarget.id} endpoint={`/admin/instances/${encodeURIComponent(rebootTarget.id)}/reboot`} label="确认重启" version={rebootTarget.workspaceReboot.version} canReboot={currentReboot?.canReboot === true && currentReboot.version === rebootTarget.workspaceReboot.version} operation={currentReboot?.rebootOperation ?? rebootTarget.workspaceReboot.rebootOperation} scope={launchScope} onReceipt={refreshManagedInstance} />
            {!currentReboot && !rebootTarget.workspaceReboot.rebootOperation && <AdminNotice tone="info">实例状态已变化，请关闭后核对列表。</AdminNotice>}
          </div>
        </AdminDialog>
      ) : null}

      {powerTarget && powerSnapshot && canManagePower ? (
        <AdminDialog open title={`${powerTarget.showReceipt ? '启停回执' : chosenPowerLabel} · ${powerTarget.instance.name || powerTarget.instance.id}`} size="compact" returnFocusId={`single-actions-${powerTarget.instance.id}`} onOpenChange={(open) => { if (!open) onClosePower(); }}>
          <ManagedInstancePower request={requestManagedInstance} instanceId={powerTarget.instance.id} action={chosenPower} version={currentPower?.version ?? powerSnapshot.version} scope={launchScope} managedInstance={{ kind: 'power', endpoint: `/admin/instances/${encodeURIComponent(powerTarget.instance.id)}`, classInstance: powerTarget.instance.source === 'class', operation: powerTarget.showReceipt ? powerSnapshot.operation : undefined }} onCancel={onClosePower} onRefresh={refreshManagedInstance} />
        </AdminDialog>
      ) : null}

      {releaseTarget && releaseSnapshot && canManageRelease ? (
        <AdminDialog open title={`${releaseTarget.showReceipt ? '回收回执' : '回收实例'} · ${releaseTarget.instance.name || releaseTarget.instance.id}`} size="compact" returnFocusId={releaseTarget.triggerId} onOpenChange={(open) => { if (!open) onCloseRelease(); }}>
          <ManagedInstancePower request={requestManagedInstance} instanceId={releaseTarget.instance.id} canRelease={canConfirmRelease} version={currentRelease?.version ?? releaseSnapshot.version} scope={launchScope} managedInstance={{ kind: 'release', endpoint: `/admin/instances/${encodeURIComponent(releaseTarget.instance.id)}`, classInstance: releaseTarget.instance.source === 'class', operation: releaseTarget.showReceipt && releaseSnapshot.operation ? { ...releaseSnapshot.operation, action: 'release' } : undefined }} onCancel={onCloseRelease} onRefresh={refreshManagedInstance} />
        </AdminDialog>
      ) : null}

      {containerSnapshotTarget ? (
        <AdminDialog
          open
          size="compact"
          title="保存为容器镜像"
          pending={containerSnapshotBusy}
          onOpenChange={(open) => { if (!open && !containerSnapshotBusy) onCloseContainerSnapshot(); }}
          footer={
            <>
              <Button type="button" variant="outline" disabled={containerSnapshotBusy} onClick={onCloseContainerSnapshot}>取消</Button>
              <Button type="submit" form="snapshot-single-container-form" disabled={containerSnapshotBusy}>{containerSnapshotBusy ? '正在保存…' : '保存镜像'}</Button>
            </>
          }
        >
          <form id="snapshot-single-container-form" className="grid gap-3" onSubmit={onSubmitContainerSnapshot}>
            <div className="grid gap-1.5">
              <Label htmlFor="single-ctr-snap-repo">目标仓库名</Label>
              <Input id="single-ctr-snap-repo" required disabled={containerSnapshotBusy} value={containerSnapshotForm.targetRepo} onChange={(e) => onContainerSnapshotFormChange((p) => ({ ...p, targetRepo: e.target.value }))} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="single-ctr-snap-tag">目标 Tag</Label>
              <Input id="single-ctr-snap-tag" required disabled={containerSnapshotBusy} value={containerSnapshotForm.targetTag} onChange={(e) => onContainerSnapshotFormChange((p) => ({ ...p, targetTag: e.target.value }))} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="single-ctr-snap-comment">提交说明（可选）</Label>
              <Input id="single-ctr-snap-comment" disabled={containerSnapshotBusy} value={containerSnapshotForm.comment} onChange={(e) => onContainerSnapshotFormChange((p) => ({ ...p, comment: e.target.value }))} />
            </div>
            <label className="flex items-center gap-2 text-xs">
              <input type="checkbox" checked={containerSnapshotForm.push} disabled={containerSnapshotBusy} onChange={(e) => onContainerSnapshotFormChange((p) => ({ ...p, push: e.target.checked }))} />
              <span>同步推送至私有 Registry</span>
            </label>
            {containerSnapshotError ? <AdminNotice tone="error">{containerSnapshotError}</AdminNotice> : null}
          </form>
        </AdminDialog>
      ) : null}

      {containerDestroyTarget ? (
        <ConfirmActionDialog open title="销毁容器实例" confirmLabel="确认销毁" pending={containerBusyId === containerDestroyTarget.instanceId} description={`销毁“${readContainerLeaseName(containerDestroyTarget)}”后容器数据不可恢复。`} onOpenChange={(open) => { if (!open && containerBusyId !== containerDestroyTarget.instanceId) onCloseContainerDestroy(); }} onConfirm={() => onConfirmContainerDestroy(containerDestroyTarget)} />
      ) : null}

      {containerTerminalTarget ? (
        <ContainerExecTerminalDialog apiBaseUrl={apiBaseUrl} token={token} instanceId={containerTerminalTarget.instanceId} containerLabel={containerTerminalTarget.label} open onOpenChange={(open) => { if (!open) onCloseContainerTerminal(); }} />
      ) : null}

      {vncTarget ? (
        <VmVncDialog
          key={`${launchScope}:${vncTarget.instanceId}`}
          open
          title={vncTarget.name}
          apiBaseUrl={apiBaseUrl}
          returnFocusId={vncTarget.returnFocusId}
          loadUrl={async () => {
            const activeToken = readAdminSession()?.token ?? token;
            if (!activeToken) throw new Error('会话已失效，请重新登录。');
            const result = await triggerSingleInstanceAction(apiBaseUrl, activeToken, vncTarget.instanceId, 'open-vnc', {});
            const r = result as { webTerminalUrl?: unknown; vncUrl?: unknown } | null;
            const webTerminalUrl = typeof r?.webTerminalUrl === 'string' ? r.webTerminalUrl.trim() : '';
            const vncUrl = typeof r?.vncUrl === 'string' ? r.vncUrl.trim() : '';
            return webTerminalUrl || vncUrl || null;
          }}
          onOpenChange={(open) => { if (!open) onCloseVnc(); }}
        />
      ) : null}

      {portMappingTarget ? (
        <ManagePortMappingsDialog
          apiBaseUrl={apiBaseUrl}
          token={token}
          resourceId={portMappingTarget.id}
          resourceType="single_vm"
          instanceName={portMappingTarget.name?.trim() || portMappingTarget.id}
          isWindows={detectDefaultAccount(portMappingTarget) === 'Administrator'}
          canControl={canControlInstances && !isReadOnly}
          initialEntries={portMappingTarget.platformPortMappings}
          onClose={onClosePortMapping}
          onChanged={onChangedPortMapping}
        />
      ) : null}

      {confirmAction ? (
        <ConfirmActionDialog
          confirmLabel={confirmAction.kind === 'batch-destroy' ? '确认销毁整批' : confirmAction.kind === 'retry' ? '确认重试' : '确认销毁'}
          description={
            confirmAction.kind === 'batch-destroy'
              ? `将销毁“${confirmAction.batchName}”中 ${confirmAction.instanceCount} 台实例，数据不可恢复。`
              : confirmAction.kind === 'retry'
                ? `将重试销毁“${confirmAction.instance.name?.trim() || confirmAction.instance.id}”的剩余资源，不可恢复。`
                : `销毁“${confirmAction.instance.name?.trim() || confirmAction.instance.id}”后实例与数据不可恢复。`
          }
          open
          pending={isConfirmPending}
          title={confirmAction.kind === 'batch-destroy' ? '销毁整批实例' : confirmAction.kind === 'retry' ? '重试销毁实例' : '销毁实例'}
          onConfirm={onConfirmAction}
          onOpenChange={(open) => { if (!open && !isConfirmPending) onCloseConfirmAction(); }}
        />
      ) : null}
    </>
  );
}
