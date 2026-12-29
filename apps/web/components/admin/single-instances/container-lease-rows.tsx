'use client';

import React from 'react';
import { Camera, ChevronDown, ChevronRight, ExternalLink, Play, Power, RotateCw, Terminal, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { formatAdminDateTime as formatDateTime } from '@/lib/admin-screen';
import { stripRegistryHostPrefix } from '@/lib/container-image-options';
import { formatCompactMinute } from '@/lib/range-instance-batches';
import type { OpenStackContainerLease } from '@/lib/admin-types';
import { BatchCountTag, CompactTimeRange, InstanceListRow, StatusCountBadges, StatusReasonBadge } from '../instance-list-row';
import styles from '../instance-list.module.css';
import { AdminDataTableText, type AdminDataColumn } from '../shared/admin-data-table';
import { PlatformMappedEntryCell, isPlatformPortMappingMode } from '../shared/platform-port-mappings';
import { StatusBadge } from '../shared/status-badge';
import {
  formatDuration,
  readContainerLeaseError,
  readContainerLeaseImage,
  readContainerLeaseName,
  readContainerLeaseOwner,
  readContainerLeaseQuota,
  resolveContainerStatusMeta,
} from './single-instance-helpers';

const containerTypeBadge = <Badge variant="secondary" className="font-normal whitespace-nowrap! shrink-0">容器</Badge>;

function renderAccess(lease: OpenStackContainerLease, detailed: boolean) {
  const access = lease.externalAccess;
  if (access?.mode === 'http_proxy') {
    const port = access.containerPort ?? 80;
    if (!detailed) return <AdminDataTableText tooltipContent={`HTTP 反代 · 端口 ${port}`}>HTTP 反代 :{port}</AdminDataTableText>;
    const proxyPath = access.pathPrefix?.trim() || `/container-proxy/${lease.instanceId}/`;
    return (
      <div className={styles.containerMemberStack}>
        <AdminDataTableText tooltipContent={`HTTP 反代 :${port} · ${proxyPath}`}>HTTP 反代 :{port}</AdminDataTableText>
        <span className={styles.containerMemberMeta} title={proxyPath}>{proxyPath}</span>
      </div>
    );
  }
  if (access?.mode === 'tcp_port_forward') {
    if (isPlatformPortMappingMode(lease)) {
      const emptyText = lease.status === 'released' ? '—' : '映射分配中';
      if (!detailed) return <PlatformMappedEntryCell entries={lease.platformPortMappings} emptyText={emptyText} />;
      return (
        <div className={styles.containerMemberStack}>
          <PlatformMappedEntryCell entries={lease.platformPortMappings} showAll emptyText={emptyText} />
          {access.containerPort ? <span className={styles.containerMemberMeta}>容器端口 :{access.containerPort}</span> : null}
        </div>
      );
    }
    const endpoint = `${access.hostFloatingIp || 'TCP'}:${access.externalPort ?? access.containerPort}`;
    const detail = detailed && access.containerPort && access.externalPort && access.externalPort !== access.containerPort ? `TCP ${endpoint} → :${access.containerPort}` : detailed ? `TCP ${endpoint}` : endpoint;
    return <AdminDataTableText className="font-mono" tooltipContent={detail}>{detail}</AdminDataTableText>;
  }
  if (access?.mode === 'reserved_port_floating_ip') {
    if (isPlatformPortMappingMode(lease)) return <PlatformMappedEntryCell entries={lease.platformPortMappings} showAll={detailed} emptyText="—" />;
    if (access.hostFloatingIp) {
      const endpoint = detailed && access.containerPort ? `${access.hostFloatingIp}:${access.containerPort}` : access.hostFloatingIp;
      return <AdminDataTableText className="font-mono" tooltipContent={endpoint}>{endpoint}</AdminDataTableText>;
    }
    if (detailed) return <AdminDataTableText className="font-mono">浮动 IP 待分配</AdminDataTableText>;
  }
  return detailed ? <AdminDataTableText className="text-muted-foreground">仅内网隔离</AdminDataTableText> : '—';
}

export function ContainerLeaseRow({
  lease,
  columns,
  visibleColumns,
  history,
  isExpanded,
  highlightedInstanceId,
  isReadOnly,
  canControlInstances,
  canDestroyInstances,
  containerBusyId,
  onToggleExpand,
  onOpenProxy,
  onOpenTerminal,
  onContainerAction,
  onOpenSnapshot,
  onOpenDestroy,
}: {
  lease: OpenStackContainerLease;
  columns: readonly AdminDataColumn[];
  visibleColumns: readonly AdminDataColumn[];
  history: boolean;
  isExpanded: boolean;
  highlightedInstanceId?: string;
  isReadOnly: boolean;
  canControlInstances: boolean;
  canDestroyInstances: boolean;
  containerBusyId: string | null;
  onToggleExpand: (id: string) => void;
  onOpenProxy: (lease: OpenStackContainerLease) => void;
  onOpenTerminal: (lease: OpenStackContainerLease, name: string) => void;
  onContainerAction: (lease: OpenStackContainerLease, action: 'start' | 'stop' | 'reset') => void;
  onOpenSnapshot: (lease: OpenStackContainerLease, name: string) => void;
  onOpenDestroy: (lease: OpenStackContainerLease) => void;
}) {
  const name = readContainerLeaseName(lease);
  const containerCount = Math.max(1, lease.containerCount ?? 1);
  const fullImage = readContainerLeaseImage(lease);
  const displayImage = fullImage !== '—' ? (stripRegistryHostPrefix(fullImage) || fullImage) : '—';
  const quota = readContainerLeaseQuota(lease);
  const specSummary = `${quota.cpu}C / ${quota.memoryMb}MB / ${quota.storageGb}G`;
  const imageSpecLabel = displayImage !== '—' ? `${displayImage} · ${specSummary}` : specSummary;
  const imageSpecTitle = fullImage !== '—' ? `${fullImage} · ${specSummary}` : specSummary;
  const createdText = formatDateTime(lease.createdAt);
  const compactCreated = formatCompactMinute(lease.createdAt) ?? createdText;
  const endedAt = lease.releasedAt ?? lease.updatedAt ?? null;
  const meta = resolveContainerStatusMeta(lease);
  const isHttpProxy = lease.externalAccess?.mode === 'http_proxy';
  const isRunning = lease.status === 'active' || lease.status === 'running';
  const isStopped = lease.status === 'stopped';
  const isCreating = lease.status === 'creating' || lease.status === 'pending';
  const isFailed = lease.status === 'failed' || lease.status === 'error';
  const isBusy = containerBusyId === lease.instanceId;
  const failureReason = isFailed ? readContainerLeaseError(lease) : null;
  const hostLabel = lease.hostKey && lease.hostKey !== 'pending' ? lease.hostKey : '宿主机分配中';
  const hostSummary = lease.hostKey && lease.hostKey !== 'pending' ? `宿主机 ${lease.hostKey}` : '宿主机分配中';

  const parentActions = history ? <span className="text-muted-foreground">—</span> : isReadOnly ? null : isFailed ? (
    canDestroyInstances ? (
      <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-row-actions">
        <Button className="whitespace-nowrap shrink-0 text-destructive hover:text-destructive" disabled={isBusy} onClick={() => onOpenDestroy(lease)} size="sm" type="button" variant="outline"><Trash2 aria-hidden="true" />销毁容器</Button>
      </div>
    ) : null
  ) : isCreating ? (
    canDestroyInstances ? (
      <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-row-actions">
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button aria-label={`更多操作 ${name}`} disabled={isBusy} size="sm" type="button" variant="outline">更多<ChevronDown aria-hidden="true" className="size-3" /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end"><DropdownMenuItem variant="destructive" onSelect={() => onOpenDestroy(lease)}><Trash2 aria-hidden="true" />销毁容器</DropdownMenuItem></DropdownMenuContent>
        </DropdownMenu>
      </div>
    ) : null
  ) : (!isHttpProxy && !canControlInstances && !canDestroyInstances) ? null : (
    <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-row-actions">
      {isHttpProxy && isRunning ? (
        <Button className="whitespace-nowrap shrink-0" disabled={isBusy} onClick={() => onOpenProxy(lease)} size="sm" type="button" variant="outline"><ExternalLink aria-hidden="true" />访问服务</Button>
      ) : canControlInstances && isRunning ? (
        <Button className="whitespace-nowrap shrink-0" disabled={isBusy} onClick={() => onOpenTerminal(lease, name)} size="sm" type="button" variant="outline"><Terminal aria-hidden="true" />终端</Button>
      ) : null}
      {canControlInstances || canDestroyInstances ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button aria-label={`更多操作 ${name}`} disabled={isBusy} size="sm" type="button" variant="outline">更多<ChevronDown aria-hidden="true" className="size-3" /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {isHttpProxy && canControlInstances && isRunning ? <DropdownMenuItem onSelect={() => onOpenTerminal(lease, name)}><Terminal aria-hidden="true" />终端</DropdownMenuItem> : null}
            {canControlInstances && !isRunning ? <DropdownMenuItem onSelect={() => onContainerAction(lease, 'start')}><Play aria-hidden="true" />启动</DropdownMenuItem> : null}
            {canControlInstances && isRunning ? <DropdownMenuItem onSelect={() => onContainerAction(lease, 'stop')}><Power aria-hidden="true" />停止</DropdownMenuItem> : null}
            {canControlInstances ? <DropdownMenuItem onSelect={() => onContainerAction(lease, 'reset')}><RotateCw aria-hidden="true" />重置容器</DropdownMenuItem> : null}
            {canControlInstances ? <DropdownMenuItem onSelect={() => onOpenSnapshot(lease, name)}><Camera aria-hidden="true" />保存新容器镜像</DropdownMenuItem> : null}
            {canDestroyInstances ? (
              <>
                {canControlInstances ? <DropdownMenuSeparator /> : null}
                <DropdownMenuItem variant="destructive" onSelect={() => onOpenDestroy(lease)}><Trash2 aria-hidden="true" />销毁容器</DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  );

  const memberActions = history ? <span className="text-muted-foreground">—</span> : isReadOnly ? null : (
    isRunning && canControlInstances ? (
      <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-row-actions">
        <Button className="whitespace-nowrap shrink-0" disabled={isBusy} onClick={() => onOpenTerminal(lease, name)} size="sm" type="button" variant="outline"><Terminal aria-hidden="true" />打开终端</Button>
      </div>
    ) : isRunning && isHttpProxy ? (
      <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-row-actions">
        <Button className="whitespace-nowrap shrink-0" disabled={isBusy} onClick={() => onOpenProxy(lease)} size="sm" type="button" variant="outline"><ExternalLink aria-hidden="true" />访问服务</Button>
      </div>
    ) : isStopped && canControlInstances ? (
      <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-row-actions">
        <Button className="whitespace-nowrap shrink-0" disabled={isBusy} onClick={() => onContainerAction(lease, 'start')} size="sm" type="button" variant="outline"><Play aria-hidden="true" />启动</Button>
      </div>
    ) : isFailed && canDestroyInstances ? (
      <div className="inline-flex flex-nowrap! items-center justify-start gap-1 whitespace-nowrap" data-slot="instance-row-actions">
        <Button className="whitespace-nowrap shrink-0 text-destructive hover:text-destructive" disabled={isBusy} onClick={() => onOpenDestroy(lease)} size="sm" type="button" variant="outline"><Trash2 aria-hidden="true" />销毁容器</Button>
      </div>
    ) : <span className="text-muted-foreground">—</span>
  );

  const memberBadge = meta.status === 'stopped'
    ? <Badge aria-label={`状态：${meta.label}`} data-status="stopped" variant={meta.variant}>{meta.label}</Badge>
    : <StatusBadge status={meta.status} />;

  return (
    <React.Fragment>
      <InstanceListRow
        name={name}
        columns={columns}
        visibleColumns={visibleColumns}
        hasRowExpansion
        data-expanded={isExpanded || undefined}
        data-row-kind="container"
        data-home-instance-id={lease.instanceId}
        data-state={lease.instanceId === highlightedInstanceId || lease.id === highlightedInstanceId ? 'selected' : undefined}
        summaryColumn={history ? 'time-range' : 'expires-at'}
        inlineColumns={history ? ['duration', 'created-by'] : ['created-by']}
        fields={{
          name: (
            <div className={styles.rangeNamePrimary}>
              <Button aria-expanded={isExpanded} aria-label={`${isExpanded ? '收起' : '展开'}容器 ${name}`} className={styles.batchExpandButton} onClick={() => onToggleExpand(lease.id)} size="icon-xs" type="button" variant="ghost">
                {isExpanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
              </Button>
              <AdminDataTableText asChild className="font-semibold"><strong title={name}>{name}</strong></AdminDataTableText>
              <BatchCountTag count={containerCount} total={containerCount} unit="个" />
            </div>
          ),
          type: containerTypeBadge,
          image: <AdminDataTableText title={imageSpecTitle} tooltipContent={imageSpecTitle}>{imageSpecLabel}</AdminDataTableText>,
          'public-ip': renderAccess(lease, false),
          credentials: !history && <span className="text-muted-foreground">—</span>,
          'expires-at': <AdminDataTableText className="text-muted-foreground" tooltipContent={`创建时间：${createdText}`}>—</AdminDataTableText>,
          'time-range': <CompactTimeRange startAt={lease.createdAt} endAt={endedAt} />,
          duration: formatDuration(lease.createdAt, endedAt),
          'created-by': readContainerLeaseOwner(lease),
          status: <div className={styles.rangeStatusCell}><StatusCountBadges entries={[{ ...meta, count: containerCount }]} tooltipByStatus={failureReason ? { [meta.status]: failureReason } : undefined} /></div>,
          actions: parentActions,
        }}
      />
      {isExpanded ? (
        <InstanceListRow
          key={`container:${lease.id}:member`}
          name={lease.instanceId}
          columns={columns}
          visibleColumns={visibleColumns}
          indented
          data-row-kind="member"
          data-container-member-of={lease.id}
          summaryColumn={history ? 'time-range' : 'expires-at'}
          inlineColumns={history ? ['public-ip', 'duration'] : ['public-ip', 'credentials', 'expires-at']}
          fields={{
            name: (
              <div className={styles.rangeNamePrimary}>
                <AdminDataTableText className="font-semibold" tooltipContent={`${name} (${lease.instanceId})`}>{lease.instanceId}</AdminDataTableText>
              </div>
            ),
            type: containerTypeBadge,
            image: (
              <div className={styles.containerMemberStack}>
                <AdminDataTableText title={fullImage === '—' ? undefined : fullImage} tooltipContent={fullImage === '—' ? undefined : `${fullImage} · ${specSummary}`}>{displayImage}</AdminDataTableText>
                <span className={styles.containerMemberMeta} title={specSummary}>{specSummary}</span>
              </div>
            ),
            'public-ip': renderAccess(lease, true),
            credentials: !history && <AdminDataTableText className="text-muted-foreground" tooltipContent={`宿主机：${hostLabel}`}>{hostSummary}</AdminDataTableText>,
            'expires-at': <AdminDataTableText className="text-muted-foreground" tooltipContent={`创建时间：${createdText}`}>创建 {compactCreated}</AdminDataTableText>,
            'time-range': <CompactTimeRange startAt={lease.createdAt} endAt={endedAt} />,
            duration: formatDuration(lease.createdAt, endedAt),
            'created-by': readContainerLeaseOwner(lease),
            status: <div className={styles.rangeStatusCell}><StatusReasonBadge badge={memberBadge} label={meta.label} reason={failureReason} /></div>,
            actions: memberActions,
          }}
        />
      ) : null}
    </React.Fragment>
  );
}
