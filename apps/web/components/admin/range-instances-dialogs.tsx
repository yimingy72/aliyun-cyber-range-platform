'use client';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { formatAdminDateTime } from '@/lib/admin-screen';
import { instancePowerStatus } from '@/lib/instance-power-state';
import type { RangeInstanceGroup } from '@/lib/range-instance-batches';
import type { ProvisionJob, RangeInstance } from '@/lib/admin-types';
import type { AdminDataColumn } from './shared/admin-data-table';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { ConfirmActionDialog } from './shared/confirm-action-dialog';

export type ExtendedRangeInstance = RangeInstance & { templateId?: string | null };
export type ExtendedProvisionJob = ProvisionJob & { startedAt?: string | null; finishedAt?: string | null };
export type RangeListMode = 'active' | 'history';
export type RangeListRecord<T> = Record<RangeListMode, T>;
export type RangeListSnapshot = { instances: ExtendedRangeInstance[]; jobs: ExtendedProvisionJob[] };

export const activeStatusFilters = [
  { value: 'running', label: '运行中', tone: 'green' },
  { value: 'creating', label: '创建中', tone: 'blue' },
  { value: 'destroy_failed', label: '销毁失败', tone: 'red' },
] as const;

export const historyStatusFilters = [
  { value: 'destroyed', label: '已销毁' },
  { value: 'create_failed', label: '创建失败' },
] as const;

export const RANGE_ACTIVE_COLUMNS: readonly AdminDataColumn[] = [
  { id: 'name', label: '实例 / 批次', priority: 'primary', width: '19.5%', minWidth: '8.5rem' },
  { id: 'template', label: '所属靶场', priority: 'tertiary', width: '15%', minWidth: '6.5rem' },
  { id: 'dnatPublicIp', label: '公网 IP', priority: 'secondary', width: '14%', minWidth: '6.75rem' },
  { id: 'createdAt', label: '创建时间', priority: 'secondary', width: '14.5%', minWidth: '7.5rem', align: 'left' },
  { id: 'createdBy', label: '创建人', priority: 'tertiary', width: '6.5%', minWidth: '3.5rem' },
  { id: 'status', label: '状态', priority: 'primary', width: '13%', minWidth: '6.25rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '17.5%', minWidth: '9rem' },
];

export const RANGE_HISTORY_COLUMNS: readonly AdminDataColumn[] = [
  { id: 'name', label: '实例 / 批次', priority: 'primary', width: '17%', minWidth: '7.5rem' },
  { id: 'template', label: '所属靶场', priority: 'tertiary', width: '12.5%', minWidth: '5.75rem' },
  { id: 'dnatPublicIp', label: '公网 IP', priority: 'secondary', width: '13%', minWidth: '6.5rem' },
  { id: 'timeRange', label: '起止时间', priority: 'secondary', width: '17.5%', minWidth: '8.75rem' },
  { id: 'duration', label: '持续时长', priority: 'detail', width: '7.5%', minWidth: '4.25rem', align: 'left' },
  { id: 'createdBy', label: '创建人', priority: 'detail', width: '6%', minWidth: '3.5rem' },
  { id: 'status', label: '状态', priority: 'primary', width: '11.5%', minWidth: '5.75rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '15%', minWidth: '8rem' },
];

export function matchesStatus(instance: RangeInstance, filter: string) {
  if (filter === 'all') return true;
  if (filter === 'creating') return instance.status === 'creating' || instance.status === 'pending_create';
  if (filter === 'running') return instancePowerStatus(instance) === 'running';
  return instance.status === filter;
}

export const readRangeListMode = (v: string | null): RangeListMode => (v === 'history' ? 'history' : 'active');
export const getInstanceTemplateLabel = (i: ExtendedRangeInstance) => i.templateNameSnapshot?.trim() || '未知靶场';
export const getActionTrigger = (i: RangeInstance) => (i.status === 'destroy_failed' ? ('retry' as const) : ('destroy' as const));
export const getInstanceDisplayName = (i: ExtendedRangeInstance) => i.name?.trim() || i.id;
export const getInstanceCreatedAt = (i: ExtendedRangeInstance, job?: ExtendedProvisionJob | null) => formatAdminDateTime(i.createdAt ?? job?.startedAt ?? null);
export const getInstanceActionLabel = (i: ExtendedRangeInstance) => (i.status === 'running' ? '销毁实例' : i.status === 'destroy_failed' ? '销毁' : null);
export const isRangeInstanceHistoryStatus = (status: string) => status === 'destroyed' || status === 'create_failed';
export function getDurationLabel(start?: string | null, end?: string | null) {
  if (!start || !end) return '暂无';
  const s = new Date(start), e = new Date(end);
  if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) return '暂无';
  const ms = e.getTime() - s.getTime();
  if (ms <= 0) return '暂无';
  const mins = Math.floor(ms / 60000), h = Math.floor(mins / 60), m = mins % 60;
  return h > 0 ? `${h} 小时 ${m} 分钟` : `${m} 分钟`;
}

export function RangeInstancesDialogs({
  isPageActive,
  confirmDestroyTarget,
  isConfirmingDestroy,
  onCloseConfirmDestroy,
  onConfirmDestroy,
  batchDestroyTarget,
  isSubmittingAction,
  batchProgress,
  canCloseBatchDestroy,
  onCloseBatchDestroy,
  onConfirmBatchDestroy,
  exportTarget,
  canExportCredentialsForTarget,
  includeCredentials,
  exportPending,
  canCloseExport,
  exportError,
  onIncludeCredentialsChange,
  onCloseExport,
  onConfirmExport,
}: {
  isPageActive: boolean;
  confirmDestroyTarget: ExtendedRangeInstance | null;
  isConfirmingDestroy: boolean;
  onCloseConfirmDestroy: () => void;
  onConfirmDestroy: () => void;
  batchDestroyTarget: { name: string; instances: RangeInstance[]; skipped: number } | null;
  isSubmittingAction: 'destroy' | null;
  batchProgress: number;
  canCloseBatchDestroy: boolean;
  onCloseBatchDestroy: () => void;
  onConfirmBatchDestroy: () => void;
  exportTarget: RangeInstanceGroup | null;
  canExportCredentialsForTarget: boolean;
  includeCredentials: boolean;
  exportPending: boolean;
  canCloseExport: boolean;
  exportError: string | null;
  onIncludeCredentialsChange: (v: boolean) => void;
  onCloseExport: () => void;
  onConfirmExport: () => void;
}) {
  if (!isPageActive) return null;
  return (
    <>
      {confirmDestroyTarget ? (
        <ConfirmActionDialog
          confirmLabel={confirmDestroyTarget.status === 'destroy_failed' ? '确认重试' : '确认销毁'}
          description={confirmDestroyTarget.status === 'destroy_failed'
            ? `将重试回收“${getInstanceDisplayName(confirmDestroyTarget)}”的剩余资源，回收后不可恢复。`
            : `销毁“${getInstanceDisplayName(confirmDestroyTarget)}”后实例与数据不可恢复。`}
          open
          pending={isConfirmingDestroy}
          title={confirmDestroyTarget.status === 'destroy_failed' ? '重试回收编排实例' : '销毁编排实例'}
          onConfirm={onConfirmDestroy}
          onOpenChange={(open) => { if (!open && !isConfirmingDestroy) onCloseConfirmDestroy(); }}
        />
      ) : null}

      {batchDestroyTarget ? (
        <AdminDialog
          open
          title="销毁整批编排实例"
          size="compact"
          description={`将销毁“${batchDestroyTarget.name}”下 ${batchDestroyTarget.instances.length} 套编排实例，数据不可恢复。`}
          pending={isSubmittingAction !== null}
          onOpenChange={(open) => { if (!open && canCloseBatchDestroy) onCloseBatchDestroy(); }}
          footer={
            <>
              <Button disabled={isSubmittingAction !== null} onClick={onCloseBatchDestroy} type="button" variant="outline">取消</Button>
              <Button disabled={isSubmittingAction !== null} onClick={onConfirmBatchDestroy} type="button" variant="destructive">确认销毁整批</Button>
            </>
          }
        >
          <ul className="grid max-h-56 gap-2 overflow-y-auto text-sm">
            {batchDestroyTarget.instances.map((i) => (
              <li className="break-all" key={i.id}>
                <strong>{getInstanceDisplayName(i)}</strong>
                <span className="block text-xs text-muted-foreground">{i.id}{i.status === 'destroy_failed' ? ' · 重试回收剩余资源' : ''}</span>
              </li>
            ))}
          </ul>
          {batchDestroyTarget.skipped ? <p className="mt-3 text-xs text-muted-foreground">另有 {batchDestroyTarget.skipped} 套不可回收，已跳过。</p> : null}
          {isSubmittingAction ? <p className="mt-3 text-sm" role="status">已处理 {batchProgress} / {batchDestroyTarget.instances.length} 套。</p> : null}
        </AdminDialog>
      ) : null}

      {exportTarget ? (
        <AdminDialog
          open
          title="导出靶场信息"
          size="compact"
          description={`导出「${exportTarget.name}」共 ${exportTarget.instances.length} 套实例（含 IP、入口与到期时间）。`}
          pending={exportPending}
          onOpenChange={(open) => { if (!open && canCloseExport) onCloseExport(); }}
          footer={
            <>
              <Button disabled={exportPending} onClick={onCloseExport} type="button" variant="outline">取消</Button>
              <Button disabled={exportPending} onClick={onConfirmExport} type="button">{exportPending ? '正在导出…' : '导出 CSV'}</Button>
            </>
          }
        >
          {canExportCredentialsForTarget ? (
            <label className="flex items-start gap-2 text-sm">
              <Checkbox checked={includeCredentials} disabled={exportPending} onCheckedChange={(c) => onIncludeCredentialsChange(c === true)} />
              包含节点登录账号和密码（敏感）
            </label>
          ) : null}
          {includeCredentials ? <p className="mt-2 text-xs text-destructive">导出文件包含明文登录凭据，请妥善保管。</p> : null}
          {exportError ? <AdminNotice tone="error" className="mt-3">{exportError}</AdminNotice> : null}
        </AdminDialog>
      ) : null}
    </>
  );
}
