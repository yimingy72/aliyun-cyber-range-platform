'use client';

import dynamic from 'next/dynamic';
import { Button } from '@/components/ui/button';
import { triggerSingleInstanceAction } from '@/lib/admin-api';
import { readAdminSession } from '@/lib/admin-auth-storage';
import type { RangeInstance } from '@/lib/admin-types';
import { AdminDialog } from '../shared/admin-dialog';
import { AdminNotice } from '../shared/admin-notice';
import { ConfirmActionDialog } from '../shared/confirm-action-dialog';
import { AdminTextField } from '../shared/form-fields';
import { PackImageDialog } from '../shared/pack-image-dialog';
import { ManagePortMappingsDialog } from '../shared/platform-port-mappings';
import { VmVncDialog } from '../vm-vnc-dialog';
import { detectDefaultAccount, readContainerLeaseName, type ConfirmSingleAction, type PackImageDialogState } from './single-instance-helpers';
import type { useContainerLeases } from './use-container-leases';

const ClassHostDialog = dynamic(() => import('../class-host-access').then((m) => m.ClassHostDialog));
const ManagedInstancePower = dynamic(() => import('../teaching-instance-power').then((m) => m.TeachingInstancePower));
const TeachingInstanceReboot = dynamic(() => import('../teaching-instance-reboot').then((m) => m.TeachingInstanceReboot));
const ContainerExecTerminalDialog = dynamic(() => import('../container-exec-terminal-dialog').then((m) => m.ContainerExecTerminalDialog));

type SingleInstanceDialogsProps = {
  isPageActive: boolean; apiBaseUrl: string; token: string; launchScope: string; isReadOnly: boolean;
  canReadPackTasks: boolean; canControlInstances: boolean; canManageReboot: boolean; canManagePower: boolean; canManageRelease: boolean;
  classHostRights: { credentials: boolean; vnc: boolean };
  pendingActionInstanceId: string | null;
  requestManagedInstance: <T>(path: string, method?: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
  refreshManagedInstance: () => void;
  packImage: {
    dialog: PackImageDialogState | null; error: string | null; unconfirmed: boolean;
    onChange: (patch: Partial<PackImageDialogState>) => void; onClose: () => void;
    onOpenTasks: (sourceId: string) => void; onConfirm: () => void;
  };
  managed: {
    hostTarget: { id: string; triggerId: string } | null; hostInstance?: RangeInstance; onCloseHost: () => void;
    rebootTarget: RangeInstance | null; currentReboot?: RangeInstance['workspaceReboot']; onCloseReboot: () => void;
    powerTarget: { instance: RangeInstance; showReceipt: boolean } | null; currentPower?: RangeInstance['workspacePower'];
    chosenPower: 'economical_stop' | 'resume' | null | undefined; chosenPowerLabel: string; onClosePower: () => void;
    releaseTarget: { instance: RangeInstance; showReceipt: boolean; triggerId: string } | null; currentRelease?: RangeInstance['workspaceRelease'];
    canConfirmRelease: boolean; onCloseRelease: () => void;
  };
  ctr: ReturnType<typeof useContainerLeases>;
  vncTarget: { instanceId: string; name: string; returnFocusId?: string } | null; onCloseVnc: () => void;
  portMappingTarget: RangeInstance | null; onClosePortMapping: () => void;
  confirmAction: ConfirmSingleAction; isConfirmPending: boolean; onCloseConfirmAction: () => void; onConfirmAction: () => void;
};

export function SingleInstanceDialogs(p: SingleInstanceDialogsProps) {
  if (!p.isPageActive) return null;
  const { packImage, managed: m, ctr, confirmAction } = p;
  const powerSnapshot = m.powerTarget?.instance.workspacePower;
  const releaseSnapshot = m.releaseTarget?.instance.workspaceRelease;

  return (
    <>
      {packImage.dialog ? (
        <PackImageDialog
          variant="single" values={packImage.dialog} pending={p.pendingActionInstanceId === packImage.dialog.instanceId}
          error={packImage.error} unconfirmed={packImage.unconfirmed} showExportTasksButton={p.canReadPackTasks}
          onChange={packImage.onChange} onClose={packImage.onClose}
          onOpenExportTasks={() => packImage.onOpenTasks(packImage.dialog!.instanceId)} onConfirm={packImage.onConfirm}
        />
      ) : null}

      {m.hostTarget && m.hostInstance && (p.classHostRights.credentials || p.classHostRights.vnc) ? (
        <ClassHostDialog
          key={`${p.launchScope}:${m.hostInstance.id}`} {...p.classHostRights} request={p.requestManagedInstance}
          endpoint={`/admin/instances/${encodeURIComponent(m.hostInstance.id)}`}
          name={m.hostInstance.name || m.hostInstance.id} deadline={m.hostInstance.expiresAt}
          returnFocusId={m.hostTarget.triggerId} onClose={m.onCloseHost}
        />
      ) : null}

      {m.rebootTarget?.workspaceReboot && p.canManageReboot ? (
        <AdminDialog
          open title={`重启 ${m.rebootTarget.name || m.rebootTarget.id}`}
          returnFocusId={`single-actions-${m.rebootTarget.id}`} onOpenChange={(open) => { if (!open) m.onCloseReboot(); }}
        >
          <div className="grid gap-3">
            <p className="text-sm">重启将短暂中断服务。</p>
            <TeachingInstanceReboot
              request={p.requestManagedInstance} instanceId={m.rebootTarget.id}
              endpoint={`/admin/instances/${encodeURIComponent(m.rebootTarget.id)}/reboot`}
              label="确认重启" version={m.rebootTarget.workspaceReboot.version}
              canReboot={m.currentReboot?.canReboot === true && m.currentReboot.version === m.rebootTarget.workspaceReboot.version}
              operation={m.currentReboot?.rebootOperation ?? m.rebootTarget.workspaceReboot.rebootOperation}
              scope={p.launchScope} onReceipt={p.refreshManagedInstance}
            />
            {!m.currentReboot && !m.rebootTarget.workspaceReboot.rebootOperation && (
              <AdminNotice tone="info">实例状态已变化，请关闭后核对列表。</AdminNotice>
            )}
          </div>
        </AdminDialog>
      ) : null}

      {m.powerTarget && powerSnapshot && p.canManagePower ? (
        <AdminDialog
          open size="compact"
          title={`${m.powerTarget.showReceipt ? '启停回执' : m.chosenPowerLabel} · ${m.powerTarget.instance.name || m.powerTarget.instance.id}`}
          returnFocusId={`single-actions-${m.powerTarget.instance.id}`} onOpenChange={(open) => { if (!open) m.onClosePower(); }}
        >
          <ManagedInstancePower
            request={p.requestManagedInstance} instanceId={m.powerTarget.instance.id} action={m.chosenPower}
            version={m.currentPower?.version ?? powerSnapshot.version} scope={p.launchScope}
            managedInstance={{
              kind: 'power',
              endpoint: `/admin/instances/${encodeURIComponent(m.powerTarget.instance.id)}`,
              classInstance: m.powerTarget.instance.source === 'class',
              operation: m.powerTarget.showReceipt ? powerSnapshot.operation : undefined,
            }}
            onCancel={m.onClosePower} onRefresh={p.refreshManagedInstance}
          />
        </AdminDialog>
      ) : null}

      {m.releaseTarget && releaseSnapshot && p.canManageRelease ? (
        <AdminDialog
          open size="compact"
          title={`${m.releaseTarget.showReceipt ? '回收回执' : '回收实例'} · ${m.releaseTarget.instance.name || m.releaseTarget.instance.id}`}
          returnFocusId={m.releaseTarget.triggerId} onOpenChange={(open) => { if (!open) m.onCloseRelease(); }}
        >
          <ManagedInstancePower
            request={p.requestManagedInstance} instanceId={m.releaseTarget.instance.id} canRelease={m.canConfirmRelease}
            version={m.currentRelease?.version ?? releaseSnapshot.version} scope={p.launchScope}
            managedInstance={{
              kind: 'release',
              endpoint: `/admin/instances/${encodeURIComponent(m.releaseTarget.instance.id)}`,
              classInstance: m.releaseTarget.instance.source === 'class',
              operation: m.releaseTarget.showReceipt && releaseSnapshot.operation
                ? { ...releaseSnapshot.operation, action: 'release' } : undefined,
            }}
            onCancel={m.onCloseRelease} onRefresh={p.refreshManagedInstance}
          />
        </AdminDialog>
      ) : null}

      {ctr.containerSnapshotTarget ? (
        <AdminDialog
          open size="compact" title="保存为容器镜像" pending={ctr.containerSnapshotBusy}
          onOpenChange={(open) => { if (!open && !ctr.containerSnapshotBusy) ctr.setContainerSnapshotTarget(null); }}
          footer={
            <>
              <Button type="button" variant="outline" disabled={ctr.containerSnapshotBusy} onClick={() => ctr.setContainerSnapshotTarget(null)}>取消</Button>
              <Button type="submit" form="snapshot-single-container-form" disabled={ctr.containerSnapshotBusy}>
                {ctr.containerSnapshotBusy ? '正在保存…' : '保存镜像'}
              </Button>
            </>
          }
        >
          <form id="snapshot-single-container-form" className="grid gap-3" onSubmit={(e) => void ctr.handleContainerSnapshotSubmit(e)}>
            <AdminTextField
              id="single-ctr-snap-repo" label="目标仓库名" required disabled={ctr.containerSnapshotBusy}
              value={ctr.containerSnapshotForm.targetRepo} onChange={(targetRepo) => ctr.setContainerSnapshotForm((prev) => ({ ...prev, targetRepo }))}
            />
            <AdminTextField
              id="single-ctr-snap-tag" label="目标 Tag" required disabled={ctr.containerSnapshotBusy}
              value={ctr.containerSnapshotForm.targetTag} onChange={(targetTag) => ctr.setContainerSnapshotForm((prev) => ({ ...prev, targetTag }))}
            />
            <AdminTextField
              id="single-ctr-snap-comment" label="提交说明（可选）" disabled={ctr.containerSnapshotBusy}
              value={ctr.containerSnapshotForm.comment} onChange={(comment) => ctr.setContainerSnapshotForm((prev) => ({ ...prev, comment }))}
            />
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox" checked={ctr.containerSnapshotForm.push} disabled={ctr.containerSnapshotBusy}
                onChange={(e) => ctr.setContainerSnapshotForm((prev) => ({ ...prev, push: e.target.checked }))}
              />
              <span>同步推送至私有 Registry</span>
            </label>
            {ctr.containerSnapshotError ? <AdminNotice tone="error">{ctr.containerSnapshotError}</AdminNotice> : null}
          </form>
        </AdminDialog>
      ) : null}

      {ctr.containerDestroyTarget ? (
        <ConfirmActionDialog open title="销毁容器实例" confirmLabel="确认销毁" pending={ctr.containerBusyId === ctr.containerDestroyTarget.instanceId}
          description={`销毁“${readContainerLeaseName(ctr.containerDestroyTarget)}”后容器数据不可恢复。`}
          onOpenChange={(open) => { if (!open && ctr.containerBusyId !== ctr.containerDestroyTarget?.instanceId) ctr.setContainerDestroyTarget(null); }}
          onConfirm={() => void ctr.handleContainerAction(ctr.containerDestroyTarget!, 'destroy')} />
      ) : null}

      {ctr.containerTerminalTarget ? (
        <ContainerExecTerminalDialog
          apiBaseUrl={p.apiBaseUrl} token={p.token} instanceId={ctr.containerTerminalTarget.instanceId}
          containerLabel={ctr.containerTerminalTarget.label} open onOpenChange={(open) => { if (!open) ctr.setContainerTerminalTarget(null); }}
        />
      ) : null}

      {p.vncTarget ? (
        <VmVncDialog key={`${p.launchScope}:${p.vncTarget.instanceId}`} open title={p.vncTarget.name} apiBaseUrl={p.apiBaseUrl} returnFocusId={p.vncTarget.returnFocusId}
          loadUrl={async () => {
            const activeToken = readAdminSession()?.token ?? p.token;
            if (!activeToken) throw new Error('会话已失效，请重新登录。');
            const result = await triggerSingleInstanceAction(p.apiBaseUrl, activeToken, p.vncTarget!.instanceId, 'open-vnc', {});
            const r = result as { webTerminalUrl?: unknown; vncUrl?: unknown } | null;
            return (typeof r?.webTerminalUrl === 'string' && r.webTerminalUrl.trim()) || (typeof r?.vncUrl === 'string' && r.vncUrl.trim()) || null;
          }}
          onOpenChange={(open) => { if (!open) p.onCloseVnc(); }} />
      ) : null}

      {p.portMappingTarget ? (
        <ManagePortMappingsDialog
          apiBaseUrl={p.apiBaseUrl} token={p.token} resourceId={p.portMappingTarget.id} resourceType="single_vm"
          instanceName={p.portMappingTarget.name?.trim() || p.portMappingTarget.id}
          isWindows={detectDefaultAccount(p.portMappingTarget) === 'Administrator'}
          canControl={p.canControlInstances && !p.isReadOnly} initialEntries={p.portMappingTarget.platformPortMappings}
          onClose={p.onClosePortMapping} onChanged={p.refreshManagedInstance}
        />
      ) : null}

      {confirmAction ? (
        <ConfirmActionDialog
          open pending={p.isConfirmPending}
          title={confirmAction.kind === 'batch-destroy' ? '销毁整批实例' : confirmAction.kind === 'retry' ? '重试销毁实例' : '销毁实例'}
          confirmLabel={confirmAction.kind === 'batch-destroy' ? '确认销毁整批' : confirmAction.kind === 'retry' ? '确认重试' : '确认销毁'}
          description={
            confirmAction.kind === 'batch-destroy'
              ? `将销毁“${confirmAction.batchName}”中 ${confirmAction.instanceCount} 台实例，数据不可恢复。`
              : confirmAction.kind === 'retry'
                ? `将重试销毁“${confirmAction.instance.name?.trim() || confirmAction.instance.id}”的剩余资源，不可恢复。`
                : `销毁“${confirmAction.instance.name?.trim() || confirmAction.instance.id}”后实例与数据不可恢复。`
          }
          onConfirm={p.onConfirmAction} onOpenChange={(open) => { if (!open && !p.isConfirmPending) p.onCloseConfirmAction(); }}
        />
      ) : null}
    </>
  );
}
