'use client';

import React from 'react';
import { Check, ChevronDown, ChevronRight, ClipboardList, Copy, Monitor, Network, Package, Play, Power, RotateCw, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { canUseRangePermission } from '@/lib/admin-modules';
import { formatAdminDateTime as formatDateTime } from '@/lib/admin-screen';
import type { AdminProfile, RangeInstance, SingleInstanceBatchGroup } from '@/lib/admin-types';
import { BatchCountTag, BatchStatusBadges, CompactTimeRange, InstanceListRow } from '../instance-list-row';
import styles from '../instance-list.module.css';
import { InstancePowerBadge, InstancePowerMenu } from '../instance-power-menu';
import { InstanceTeachingContext } from '../instance-source-filter';
import { AdminDataTableText, type AdminDataColumn } from '../shared/admin-data-table';
import { PlatformMappedEntryCell, formatPlatformAccessDisplay, isPlatformPortMappingMode } from '../shared/platform-port-mappings';
import {
  formatDuration,
  formatFullCredential,
  formatMaskedCredential,
  getActionLabel,
  getAvailableActions,
  getBatchImageSpecLabel,
  getBatchPublicIps,
  getInstanceImageSpecLabel,
  isSingleInstanceHistoryStatus,
  readPrimaryCredential,
  type ConfirmSingleAction,
  type MenuAction,
} from './single-instance-helpers';

const vmTypeBadge = <Badge variant="outline" className="font-normal whitespace-nowrap! shrink-0">VM</Badge>;
const historyJobUnavailable = <AdminDataTableText tooltipContent="当前权限无法查看作业记录中的结束时间与运行时长。">无查看权限</AdminDataTableText>;

export type VmRowSharedProps = {
  apiBaseUrl: string;
  token: string;
  launchScope: string;
  profile: AdminProfile | null;
  isAdmin: boolean;
  isReadOnly: boolean;
  workspaceId?: string | null;
  supportsPowerControl: boolean;
  supportsExpiryUpdate: boolean;
  canReadJobs: boolean;
  canControlInstances: boolean;
  canDestroyInstances: boolean;
  canManageWorkspaceInstances: boolean;
  canManageReboot: boolean;
  canManagePower: boolean;
  canManageRelease: boolean;
  canVerifyLifecycle: boolean;
  canVerifyPower: boolean;
  columns: readonly AdminDataColumn[];
  visibleColumns: readonly AdminDataColumn[];
  history: boolean;
  hasBatchRows: boolean;
  highlightedInstanceId?: string;
  pendingActionInstanceId: string | null;
  copiedPasswordInstanceId: string | null;
  ownsInstance: (i: RangeInstance) => boolean;
  canReadPrivateCredentials: (i: RangeInstance) => boolean;
  canUseInstanceAction: (i: RangeInstance, a: MenuAction) => boolean;
  canConnectClassHost: (i: RangeInstance) => boolean;
  getHistoryTimestamps: (i: RangeInstance) => { startedAt: string | null; endedAt: string | null };
  onAction: (i: RangeInstance, a: MenuAction) => void;
  onCopyPassword: (i: RangeInstance) => void;
  onExportInstances: (name: string, rows: RangeInstance[]) => void;
  onRefreshManaged: () => void;
  onOpenHost: (target: { id: string; triggerId: string }) => void;
  onOpenReboot: (i: RangeInstance) => void;
  onOpenPower: (target: { instance: RangeInstance; showReceipt: boolean }) => void;
  onOpenRelease: (target: { instance: RangeInstance; showReceipt: boolean; triggerId: string }) => void;
  onOpenPortMapping: (i: RangeInstance) => void;
  onVerifyManagedJob: (i: RangeInstance, kind: 'power' | 'lifecycle') => void;
  onConfirmAction: (action: ConfirmSingleAction) => void;
};

function renderImageSpec(label: string) {
  return <AdminDataTableText title={label === '暂无' ? undefined : label} tooltipContent={label === '暂无' ? undefined : label}>{label}</AdminDataTableText>;
}

export function VmInstanceRow({ instance, indented = false, shared }: { instance: RangeInstance; indented?: boolean; shared: VmRowSharedProps }) {
  const {
    apiBaseUrl, token, launchScope, profile, isAdmin, isReadOnly, workspaceId, supportsPowerControl, supportsExpiryUpdate,
    canReadJobs, canControlInstances, canManageWorkspaceInstances, canManageReboot, canManagePower, canManageRelease,
    canVerifyLifecycle, canVerifyPower, columns, visibleColumns, history, hasBatchRows, highlightedInstanceId,
    pendingActionInstanceId, copiedPasswordInstanceId, ownsInstance, canReadPrivateCredentials, canUseInstanceAction,
    canConnectClassHost, getHistoryTimestamps, onAction, onCopyPassword, onExportInstances, onRefreshManaged,
    onOpenHost, onOpenReboot, onOpenPower, onOpenRelease, onOpenPortMapping, onVerifyManagedJob,
  } = shared;

  const permCtx = { workspaceId: workspaceId ?? profile?.cloudWorkspaceId };
  const name = instance.name?.trim() || instance.id;
  const { startedAt, endedAt } = getHistoryTimestamps(instance);
  const actions = history ? [] : getAvailableActions(instance.status).filter((a) => canUseInstanceAction(instance, a));
  const isCopied = copiedPasswordInstanceId === instance.id;

  const credentialsCell = !history && (
    !canReadPrivateCredentials(instance) ? <span className="text-muted-foreground">未授权</span>
      : !readPrimaryCredential(instance) ? <span className="text-muted-foreground">暂无</span>
      : (
        <div className="flex min-w-0 items-center gap-1">
          <AdminDataTableText className="min-w-0 text-muted-foreground" tooltipContent={<span className="flex flex-col gap-1"><span className="font-medium text-sky-900">账号信息</span><span>{formatFullCredential(instance)}</span></span>}>
            {formatMaskedCredential(instance)}
          </AdminDataTableText>
          <Button aria-label="复制密码" className={`shrink-0 transition-colors ${isCopied ? 'bg-primary text-primary-foreground hover:bg-primary/90' : 'hover:bg-sky-100 hover:text-sky-900'}`} onClick={() => onCopyPassword(instance)} size="icon-xs" title={isCopied ? '已复制密码' : '复制密码'} type="button" variant="ghost">
            {isCopied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
          </Button>
        </div>
      )
  );

  const historyActionsCell = (() => {
    const triggerId = `single-release-receipt-${instance.id}`;
    const hasCred = canReadPrivateCredentials(instance) && Boolean(readPrimaryCredential(instance));
    return (
      <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-history-actions">
        {hasCred ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button aria-label="复制密码" className={isCopied ? 'bg-primary text-primary-foreground hover:bg-primary/90' : undefined} onClick={() => onCopyPassword(instance)} size="sm" type="button" variant="outline">
                {isCopied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}{isCopied ? '已复制' : '账号'}
              </Button>
            </TooltipTrigger>
            <TooltipContent className="max-w-sm break-all whitespace-normal" sideOffset={6}>
              <span className="flex flex-col gap-1"><span className="font-medium">账号信息（点击复制密码）</span><span>{formatFullCredential(instance)}</span></span>
            </TooltipContent>
          </Tooltip>
        ) : null}
        <Button aria-label={`导出实例 ${instance.name ?? instance.id}`} onClick={() => onExportInstances(instance.name ?? instance.id, [instance])} size="sm" type="button" variant="outline">导出</Button>
        {canVerifyLifecycle && instance.workspaceLifecycleReview && <Button disabled={pendingActionInstanceId !== null} onClick={() => onVerifyManagedJob(instance, 'lifecycle')} size="sm" variant="outline">核验作业来源</Button>}
        {canManageRelease && instance.workspaceRelease?.operation && <Button id={triggerId} onClick={() => onOpenRelease({ instance, showReceipt: true, triggerId })} size="sm" type="button" variant="outline">回收回执</Button>}
      </div>
    );
  })();

  const activeActionsCell = (() => {
    if (isReadOnly) return null;
    const menuActions = actions.filter((a) => a !== 'destroy' && a !== 'open-vnc');
    const canConnect = canConnectClassHost(instance);
    const managedReboot = canManageReboot ? instance.workspaceReboot : undefined;
    const managedPower = canManagePower && !ownsInstance(instance) ? instance.workspacePower : undefined;
    const managedPowerReview = canVerifyPower && !ownsInstance(instance) ? instance.workspacePowerReview : undefined;
    const managedRelease = canManageRelease && !ownsInstance(instance) ? instance.workspaceRelease : undefined;
    const canSetTime = canManageWorkspaceInstances && canControlInstances && instance.status === 'running' && supportsExpiryUpdate && instance.source !== 'unknown' && (instance.source === 'class' || !ownsInstance(instance)) && Boolean(instance.expiresAt);
    const delegatedSchedule = canSetTime && canUseRangePermission(profile, 'range.instance.schedule_all', permCtx);
    const delegatedExpiry = canSetTime && canUseRangePermission(profile, 'range.instance.expiry_all', permCtx);
    const isActionPending = pendingActionInstanceId === instance.id;
    const triggerId = `single-actions-${instance.id}`;
    const isPlatformOrLegacyAdmin = profile?.isPlatformManager === true || (profile?.rbacMode !== 'enforce' && isAdmin);
    const canManagePortMappings = canControlInstances && isPlatformPortMappingMode(instance) && instance.status === 'running' && (isPlatformOrLegacyAdmin || (ownsInstance(instance) && instance.source !== 'class' && instance.source !== 'unknown'));

    if (!canConnect && !canManagePortMappings && !managedReboot && !managedPower && !managedPowerReview && !(canVerifyLifecycle && instance.workspaceLifecycleReview) && !managedRelease && !delegatedSchedule && !delegatedExpiry && !actions.length && !(canControlInstances && ownsInstance(instance) && instance.status === 'running')) return null;

    return (
      <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-row-actions">
        {canConnect ? <Button size="sm" id={`host-connect-${instance.id}`} variant="outline" onClick={(e) => onOpenHost({ id: instance.id, triggerId: e.currentTarget.id })}>连接靶机</Button>
          : actions.includes('open-vnc') ? <Button id={`single-vnc-${instance.id}`} className="whitespace-nowrap shrink-0" disabled={isActionPending} onClick={() => onAction(instance, 'open-vnc')} size="sm" type="button" variant="outline"><Monitor aria-hidden="true" />打开 VNC</Button> : null}
        <InstancePowerMenu
          apiBaseUrl={apiBaseUrl} token={token} scopeKey={`${launchScope}:${profile?.role}`}
          target={{ kind: 'single', id: instance.id }} name={instance.name || instance.id} label="更多" sources={[instance]}
          triggerId={triggerId} delegatedSchedule={delegatedSchedule} delegatedExpiry={delegatedExpiry}
          showPowerActions={canControlInstances && ownsInstance(instance) && instance.status === 'running' && supportsPowerControl}
          disabled={isActionPending} onChanged={onRefreshManaged}
          destructive={actions.includes('destroy') ? <DropdownMenuItem disabled={isActionPending} variant="destructive" onSelect={() => onAction(instance, 'destroy')}><Trash2 aria-hidden="true" />销毁实例</DropdownMenuItem>
            : managedRelease?.canRelease ? <DropdownMenuItem disabled={isActionPending} variant="destructive" onSelect={() => onOpenRelease({ instance, showReceipt: false, triggerId })}><Trash2 aria-hidden="true" />回收实例</DropdownMenuItem> : undefined}
        >
          {menuActions.length ? menuActions.map((a) => <DropdownMenuItem disabled={isActionPending} key={a} onSelect={() => onAction(instance, a)}>{a === 'pack-image' ? <Package aria-hidden="true" /> : <RotateCw aria-hidden="true" />}{getActionLabel(a, instance.status)}</DropdownMenuItem>) : undefined}
          {canManagePortMappings ? <DropdownMenuItem disabled={isActionPending} onSelect={() => onOpenPortMapping(instance)}><Network aria-hidden="true" />管理端口映射</DropdownMenuItem> : null}
          {managedReboot && <DropdownMenuItem disabled={isActionPending} onSelect={() => onOpenReboot(instance)}><RotateCw aria-hidden="true" />{managedReboot.rebootOperation ? '核对原重启' : '重启实例'}</DropdownMenuItem>}
          {managedPower?.action && <DropdownMenuItem disabled={isActionPending} onSelect={() => onOpenPower({ instance, showReceipt: false })}>{managedPower.action === 'economical_stop' ? <><Power aria-hidden="true" />节省停机</> : <><Play aria-hidden="true" />恢复开机</>}</DropdownMenuItem>}
          {managedPower?.operation && <DropdownMenuItem onSelect={() => onOpenPower({ instance, showReceipt: true })}><ClipboardList aria-hidden="true" />查看启停回执</DropdownMenuItem>}
          {canVerifyLifecycle && instance.workspaceLifecycleReview && <DropdownMenuItem disabled={isActionPending} onSelect={() => onVerifyManagedJob(instance, 'lifecycle')}><ClipboardList aria-hidden="true" />核验失败作业来源</DropdownMenuItem>}
          {managedPowerReview && <DropdownMenuItem disabled={isActionPending} onSelect={() => onVerifyManagedJob(instance, 'power')}><RotateCw aria-hidden="true" />核验启停作业</DropdownMenuItem>}
          {managedRelease?.operation && <DropdownMenuItem onSelect={() => onOpenRelease({ instance, showReceipt: true, triggerId })}><ClipboardList aria-hidden="true" />查看回收回执</DropdownMenuItem>}
        </InstancePowerMenu>
      </div>
    );
  })();

  const publicIpCell = isPlatformPortMappingMode(instance)
    ? <PlatformMappedEntryCell entries={instance.platformPortMappings} showAll={indented} emptyText={!history && instance.status === 'running' ? '映射待分配' : '暂无'} />
    : (instance.accessEntry?.publicIp?.trim() || '暂无');

  return (
    <InstanceListRow
      name={name} columns={columns} visibleColumns={visibleColumns} indented={indented}
      data-row-kind={indented ? 'member' : undefined} data-state={instance.id === highlightedInstanceId ? 'selected' : undefined}
      data-home-instance-id={instance.id} tabIndex={instance.id === highlightedInstanceId ? -1 : undefined}
      summaryColumn={history ? 'time-range' : 'expires-at'}
      inlineColumns={history ? (indented ? ['public-ip', 'duration'] : ['duration', 'created-by']) : (indented ? ['public-ip', 'credentials', 'expires-at'] : ['created-by'])}
      fields={{
        name: <>
          <div className={styles.rangeNamePrimary}>
            {!indented && hasBatchRows ? <span aria-hidden="true" className={styles.expandSpacer} /> : null}
            {!history && canConnectClassHost(instance) ? <button id={`host-name-${instance.id}`} type="button" className="block min-w-0 max-w-full truncate text-left font-semibold admin-list-link" title={`连接靶机 · ${name}`} aria-label={`连接靶机 ${name}`} onClick={(e) => onOpenHost({ id: instance.id, triggerId: e.currentTarget.id })}>{name}</button>
              : <AdminDataTableText className="font-semibold">{name}</AdminDataTableText>}
          </div>
          <InstanceTeachingContext instance={instance} />
        </>,
        type: vmTypeBadge,
        status: <div className={styles.rangeStatusCell}><InstancePowerBadge instance={instance} /></div>,
        image: renderImageSpec(getInstanceImageSpecLabel(instance)),
        'public-ip': publicIpCell,
        'created-by': instance.createdBy?.trim() || '未记录',
        'time-range': <CompactTimeRange startAt={startedAt} endAt={endedAt} canReadEnd={canReadJobs} unavailableNode={historyJobUnavailable} />,
        duration: canReadJobs ? formatDuration(startedAt, endedAt) : historyJobUnavailable,
        'expires-at': formatDateTime(instance.expiresAt),
        credentials: credentialsCell,
        actions: history ? historyActionsCell : activeActionsCell,
      }}
    />
  );
}

export function VmBatchGroupRows({
  group,
  isExpanded,
  onToggleExpand,
  shared,
}: {
  group: SingleInstanceBatchGroup;
  isExpanded: boolean;
  onToggleExpand: (batchId: string) => void;
  shared: VmRowSharedProps;
}) {
  const { apiBaseUrl, token, launchScope, profile, isReadOnly, supportsPowerControl, canReadJobs, canControlInstances, canDestroyInstances, columns, visibleColumns, history, ownsInstance, getHistoryTimestamps, onExportInstances, onRefreshManaged, onConfirmAction } = shared;
  const memberExpiries = [...new Set(group.instances.map((i) => i.expiresAt ?? null))];
  const batchEndedAt = group.instances.map((i) => getHistoryTimestamps(i).endedAt).filter((v): v is string => Boolean(v)).sort().at(-1) ?? group.batch.expiresAt;

  const batchPublicIp = (() => {
    if (group.instances.some(isPlatformPortMappingMode)) {
      const entries = group.instances.flatMap((i) => i.platformPortMappings ?? []);
      const addrs = [...new Set(entries.map((e) => formatPlatformAccessDisplay(e)))];
      if (!addrs.length) return '暂无';
      if (addrs.length === 1) return <PlatformMappedEntryCell entries={[entries[0]!]} />;
      return <AdminDataTableText tooltipContent={addrs.join('、')}>{`${addrs.length} 个映射入口`}</AdminDataTableText>;
    }
    const ips = getBatchPublicIps(group);
    if (!ips.length) return '暂无';
    if (ips.length === 1) return ips[0];
    return <AdminDataTableText tooltipContent={ips.join('、')}>{`${ips.length} 个公网 IP`}</AdminDataTableText>;
  })();

  return (
    <React.Fragment>
      <InstanceListRow
        data-expanded={isExpanded || undefined} data-row-kind="batch" name={group.batch.name} hasRowExpansion columns={columns} visibleColumns={visibleColumns}
        summaryColumn={history ? 'time-range' : 'expires-at'} inlineColumns={history ? ['duration', 'created-by'] : ['created-by']}
        fields={{
          name: (
            <div className={styles.rangeNamePrimary}>
              <Button aria-expanded={isExpanded} aria-label={`${isExpanded ? '收起' : '展开'}批次 ${group.batch.name}`} className={styles.batchExpandButton} onClick={() => onToggleExpand(group.batch.id)} size="icon-xs" type="button" variant="ghost">
                {isExpanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
              </Button>
              <AdminDataTableText asChild className="font-semibold"><strong title={group.batch.name}>{group.batch.name}</strong></AdminDataTableText>
              <BatchCountTag count={group.instances.length} total={group.batch.quantity} unit="台" />
            </div>
          ),
          type: vmTypeBadge,
          image: renderImageSpec(getBatchImageSpecLabel(group)),
          status: <div className={styles.rangeStatusCell}><BatchStatusBadges instances={group.instances} /></div>,
          'public-ip': batchPublicIp,
          'time-range': <CompactTimeRange startAt={group.batch.createdAt} endAt={batchEndedAt} canReadEnd={canReadJobs} unavailableNode={historyJobUnavailable} />,
          duration: canReadJobs ? formatDuration(group.batch.createdAt, batchEndedAt) : historyJobUnavailable,
          'created-by': group.batch.createdBy?.trim() || '未记录',
          credentials: <span className="text-muted-foreground">批次内实例</span>,
          'expires-at': memberExpiries.length === 1 ? formatDateTime(memberExpiries[0]) : '分实例回收',
          actions: history ? (
            <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-history-actions">
              <Button aria-label={`导出批次 ${group.batch.name}`} onClick={() => onExportInstances(group.batch.name, group.instances)} size="sm" type="button" variant="outline">导出</Button>
            </div>
          ) : (
            <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-batch-actions">
              <Button onClick={() => onExportInstances(group.batch.name, group.instances)} size="sm" type="button" variant="outline">导出</Button>
              {group.instances.every(ownsInstance) && (canControlInstances || canDestroyInstances) ? (
                <InstancePowerMenu
                  apiBaseUrl={apiBaseUrl} token={token} scopeKey={`${launchScope}:${profile?.role}`}
                  target={{ kind: 'single_batch', id: group.batch.id }} name={group.batch.name || group.batch.id} label="更多" sources={group.instances}
                  showPowerActions={canControlInstances && supportsPowerControl} disabled={isReadOnly} onChanged={onRefreshManaged}
                  destructive={canDestroyInstances ? (
                    <DropdownMenuItem variant="destructive" disabled={group.instances.some((i) => Boolean(i.powerControl?.phase))} onSelect={() => onConfirmAction({ kind: 'batch-destroy', batchId: group.batch.id, batchName: group.batch.name?.trim() || group.batch.id, instanceCount: group.instances.filter((i) => !isSingleInstanceHistoryStatus(i.status)).length })}>
                      <Trash2 aria-hidden="true" />销毁整批
                    </DropdownMenuItem>
                  ) : undefined}
                />
              ) : null}
            </div>
          ),
        }}
      />
      {isExpanded && group.instances.map((i) => <VmInstanceRow key={i.id} instance={i} indented shared={shared} />)}
    </React.Fragment>
  );
}
