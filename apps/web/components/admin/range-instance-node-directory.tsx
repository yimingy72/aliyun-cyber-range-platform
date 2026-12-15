'use client';

import React from 'react';
import { useEffect, useRef, useState } from 'react';
import { ExternalLink, MoreHorizontal, Terminal } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { AdminDataTable, AdminDataTableState, type AdminDataColumn } from './shared/admin-data-table';
import { InstanceListRow } from './instance-list-row';
import styles from './instance-list.module.css';
import { CopyAddressButton } from './shared/platform-port-mappings';
import { TableLoadingState } from './shared/table-loading-state';
import type { PlatformAccessEntry } from '@/lib/admin-types';

type NodeActionName = 'start' | 'stop' | 'reboot' | 'open-vnc' | 'reset' | 'pack-image' | 'verify-dns';

export type RangeNodeDnsVerification = {
  status: 'pending' | 'checking' | 'verified' | 'failed' | 'unverified';
  method: 'readback' | 'ad_srv';
  expected: Array<{ nicId: string; privateIp: string; servers: string[] }>;
  actual: Array<{ nicId: string; privateIp: string; servers: string[] }>;
  observedInterfaces?: Array<{ nicId: string; privateIp: string; servers: string[] }>;
  untouchedInterfaces?: Array<{ nicId: string; privateIp: string; baselineServers: string[]; actualServers: string[] }>;
  preservationStatus?: 'not_requested' | 'verified' | 'changed' | 'unverified';
  resolutionStatus: 'not_requested' | 'verified' | 'failed';
  errorCode?: string;
  checkedAt?: string;
};

type RangeInstanceWorkbenchNode = {
  id: string;
  label: string;
  kind: string;
  statusLabel?: string;
  cloudStatus?: string;
  publicEntry?: { address: string; ports: string[] };
  mappedEntries?: PlatformAccessEntry[];
  hideRawPublicEntry?: boolean;
  subnetCidrs?: string[];
  ipAddresses?: string[];
  account?: string;
  password?: string;
  imageName?: string;
  expiresAt?: string;
  createdAt?: string;
  dns?: { servers: string[]; nicIds: string[]; domain?: string };
  dnsVerification?: RangeNodeDnsVerification;
  httpProxyEnabled?: boolean;
};

type RangeInstanceNodeDirectoryProps = {
  nodes: RangeInstanceWorkbenchNode[];
  onNodeAction?: (nodeId: string, action: NodeActionName) => void;
  onOpenContainerTerminal?: (nodeId: string, label: string) => void;
  onOpenContainerProxy?: (nodeId: string) => void;
  allowActions?: boolean;
  allowReset?: boolean;
  allowControl?: boolean;
  allowDnsVerify?: boolean;
  allowVnc?: boolean;
  allowPackImage?: boolean;
  allowCredentials?: boolean;
  pendingAction?: { nodeId: string; action: NodeActionName } | null;
  isLoading?: boolean;
  isRefreshing?: boolean;
  compact?: boolean;
  renderActions?: (nodeId: string) => React.ReactNode;
};

const FULL_COLUMNS: readonly AdminDataColumn[] = [
  { id: 'name', label: '实例名', priority: 'primary', width: '19%', minWidth: '8.5rem' },
  { id: 'address', label: 'IP 地址', priority: 'secondary', width: '18%', minWidth: '10rem' },
  { id: 'account', label: '账号信息', priority: 'secondary', width: '16%', minWidth: '10rem' },
  { id: 'image', label: '镜像信息', priority: 'tertiary', width: '21%', minWidth: '10rem' },
  { id: 'status', label: '状态', priority: 'primary', width: '11%', minWidth: 'var(--instance-status-width, 6.5rem)' },
  { id: 'actions', label: '操作', priority: 'primary', width: '15%', minWidth: 'var(--instance-actions-width, 9.5rem)' },
];

const COMPACT_COLUMNS: readonly AdminDataColumn[] = [
  { id: 'name', label: '实例名', priority: 'primary', width: '38%', minWidth: '8.5rem' },
  { id: 'address', label: 'IP 地址', priority: 'secondary', width: '30%', minWidth: '10rem' },
  { id: 'account', label: '账号信息', priority: 'secondary', width: '16%', minWidth: '10rem' },
  { id: 'status', label: '状态', priority: 'primary', width: '20%', minWidth: 'var(--instance-status-width, 6rem)' },
  { id: 'actions', label: '操作', priority: 'primary', width: '12%', minWidth: '4rem' },
];

const DNS_STATUS = {
  pending: { label: 'DNS 待验证', tone: 'warning' },
  checking: { label: 'DNS 验证中', tone: 'warning' },
  verified: { label: 'DNS 已生效', tone: 'success' },
  failed: { label: 'DNS 验证失败', tone: 'danger' },
  unverified: { label: 'DNS 未验证', tone: 'neutral' },
} as const;

function DnsVerificationStatus({ node }: { node: RangeInstanceWorkbenchNode }) {
  if (!node.dns) return null;
  const verification = node.dnsVerification;
  const status = DNS_STATUS[verification?.status ?? 'unverified'];
  return <Tooltip>
    <TooltipTrigger asChild><span className={`admin-pill admin-pill-${status.tone} mt-1`} tabIndex={0}>{status.label}</span></TooltipTrigger>
    <TooltipContent className="max-w-sm break-words text-xs">
      <div className="grid gap-1">
        {verification?.expected.length ? verification.expected.map((nic) => <span key={nic.nicId}>预期 · {nic.privateIp}：{nic.servers.join('、')}</span>)
          : <span>预期 DNS：{node.dns.servers.join('、')}</span>}
        {verification?.actual.map((nic) => <span key={nic.nicId}>实际 · {nic.privateIp}：{nic.servers.length ? nic.servers.join('、') : '暂无'}</span>)}
        {verification?.preservationStatus === 'verified' ? <span>未选网卡 DNS 与设置前一致。</span> : verification?.preservationStatus === 'changed' ? <span>未选网卡 DNS 已变化，请检查初始化配置。</span> : verification?.preservationStatus === 'unverified' ? <span>未选网卡 DNS 保留状态尚未核验。</span> : null}
        {node.dns.domain ? <span>域 {node.dns.domain}：{verification?.resolutionStatus === 'verified' ? 'SRV 记录验证通过' : verification?.resolutionStatus === 'failed' ? 'SRV 记录验证失败' : 'SRV 记录待验证'}</span> : null}
        {verification?.status === 'failed' ? <span>请检查网卡、DNS 服务与初始化状态。失败不会自动重建实例。</span> : null}
        {!verification || verification.status === 'unverified' ? <span>尚未确认主机内的实际 DNS，运行中不代表 DNS 已生效。</span> : null}
      </div>
    </TooltipContent>
  </Tooltip>;
}

export function RangeInstanceNodeDirectory({
  nodes, onNodeAction, onOpenContainerTerminal, onOpenContainerProxy,
  allowActions = true, allowReset = true, allowControl = true, allowDnsVerify = true, allowVnc = true, allowPackImage = true, allowCredentials = true,
  pendingAction = null, isLoading = false, isRefreshing = false, compact = false, renderActions,
}: RangeInstanceNodeDirectoryProps) {
  const [copiedPasswordNodeId, setCopiedPasswordNodeId] = useState<string | null>(null);
  const copiedPasswordTimerRef = useRef<number | null>(null);
  const directoryRef = useRef<HTMLDivElement | null>(null);
  const hostNodes = nodes.filter((node) => node.kind === 'ecs' || node.kind === 'container');
  const hasActions = Boolean(renderActions) || allowActions && (allowControl || allowVnc || allowPackImage || Boolean(onOpenContainerTerminal));
  const actionMinWidth = compact ? '4rem' : allowControl && allowDnsVerify && hostNodes.some(node => node.dns) ? '13rem' : allowVnc ? '9.5rem' : '4rem';
  const filteredColumns = (compact ? COMPACT_COLUMNS : FULL_COLUMNS)
    .filter(column => (column.id !== 'account' || allowCredentials) && (column.id !== 'actions' || hasActions))
    .map(column => column.id === 'actions'
      ? { ...column, minWidth: compact ? actionMinWidth : `var(--instance-actions-width, ${actionMinWidth})` }
      : column);
  const totalPercent = filteredColumns.reduce((sum, column) => sum + (column.width?.endsWith('%') ? parseFloat(column.width) : 0), 0);
  const columns = totalPercent > 0 && Math.abs(totalPercent - 100) > 0.01
    ? filteredColumns.map((column, index, list) => {
        if (!column.width?.endsWith('%')) return column;
        if (index === 0) {
          const rest = list.slice(1).reduce((sum, item) => sum + Math.round((parseFloat(item.width!) / totalPercent) * 100), 0);
          return { ...column, width: `${100 - rest}%` };
        }
        return { ...column, width: `${Math.round((parseFloat(column.width) / totalPercent) * 100)}%` };
      })
    : filteredColumns;

  useEffect(() => { if (!allowCredentials) setCopiedPasswordNodeId(null); }, [allowCredentials]);

  useEffect(() => () => {
    if (copiedPasswordTimerRef.current !== null) window.clearTimeout(copiedPasswordTimerRef.current);
  }, []);

  useEffect(() => {
    // Focus the shared table's native scroll container, not a second outer scroller.
    const scroller = directoryRef.current?.querySelector<HTMLElement>('[data-slot="table-container"]');
    scroller?.setAttribute('tabindex', '0');
    scroller?.setAttribute('role', 'region');
    scroller?.setAttribute('aria-label', '实例节点目录，可横向滚动');
  }, []);

  async function handleCopyPassword(node: RangeInstanceWorkbenchNode) {
    if (!allowCredentials || !node.password?.trim() || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(node.password.trim());
      setCopiedPasswordNodeId(node.id);
      if (copiedPasswordTimerRef.current !== null) window.clearTimeout(copiedPasswordTimerRef.current);
      copiedPasswordTimerRef.current = window.setTimeout(() => {
        setCopiedPasswordNodeId((current) => current === node.id ? null : current);
        copiedPasswordTimerRef.current = null;
      }, 1600);
    } catch {
      // The credential tooltip remains available when the browser denies clipboard access.
    }
  }

  return (
    <div className={`range-instance-directory-table ${styles.nodes}`} ref={directoryRef}>
      <AdminDataTable columns={columns} label="实例节点目录" isRefreshing={isRefreshing}
        contentVersion={hostNodes.length}>
        {(columns, visibleColumns) => isLoading ? (
          <TableLoadingState columnCount={columns.length} rowCount={2} label="正在获取节点目录" />
        ) : hostNodes.length === 0 ? (
          <AdminDataTableState columns={columns} title={compact ? '暂无已登记节点' : '暂无 ECS 节点'}
            description={compact ? '' : '可在拓扑结构中查看当前网络节点。'} variant="empty" />
        ) : hostNodes.map((node) => {
          const isPending = pendingAction?.nodeId === node.id;
          const isStopped = node.cloudStatus === 'Stopped';
          return (
            <InstanceListRow className="range-instance-directory-row" key={node.id} columns={columns} visibleColumns={visibleColumns}
              name={node.label} summaryColumn="address" inlineColumns={['image']} fields={{
                name: <strong className="block min-w-0 truncate" title={node.label}>{node.label}</strong>,
                image: node.imageName || '暂无',
                address: <div className="range-instance-address-cell">
                  {node.mappedEntries?.length ? node.mappedEntries.map((entry) => (
                    <span key={entry.id} className="flex min-w-0 items-center gap-1 font-mono text-xs text-foreground">
                      <span className="truncate font-medium" title={`${entry.label} · ${entry.accessAddress} → :${entry.targetPort}`}>
                        {entry.accessAddress}
                        {entry.label ? ` (${entry.label})` : ''}
                      </span>
                      <CopyAddressButton value={entry.accessAddress} ariaLabel={`复制访问入口 ${entry.accessAddress}`} />
                    </span>
                  )) : !node.hideRawPublicEntry && node.publicEntry ? <>
                    <span className="font-medium text-foreground">{node.publicEntry.address}</span>
                    {node.publicEntry.ports.map((port) => <span key={port}>{port}</span>)}
                  </> : null}
                  {node.ipAddresses?.length ? node.ipAddresses.map((ip) => <span key={ip}>私网 · {ip}</span>)
                    : !compact ? <span>暂无私网 IP</span> : !(node.mappedEntries?.length || (!node.hideRawPublicEntry && node.publicEntry)) ? <span>暂无记录</span> : null}
                </div>,
                account: allowCredentials && (node.kind === 'container' ? (
                  <span className="text-muted-foreground">—</span>
                ) : <div className="flex min-w-0 items-center gap-1">
                  {node.account?.trim() || node.password?.trim() ? <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="min-w-0 truncate" tabIndex={0}>{node.account?.trim() || '暂无'} / {node.password?.trim() ? '******' : '暂无'}</span>
                    </TooltipTrigger>
                    <TooltipContent className="max-w-sm break-all">{node.account?.trim() || '暂无'} / {node.password?.trim() || '暂无'}</TooltipContent>
                  </Tooltip> : <span className="text-muted-foreground">暂无</span>}
                  {node.password?.trim() && <Button aria-label="复制密码" size="sm" type="button" variant="ghost" className="shrink-0 px-2"
                    onClick={() => void handleCopyPassword(node)}>
                    {copiedPasswordNodeId === node.id ? '已复制' : '复制'}
                  </Button>}
                </div>),
                status: <><span className="block">{node.statusLabel ?? '未知状态'}</span>{allowDnsVerify ? <DnsVerificationStatus node={node} /> : null}</>,
                actions: renderActions ? renderActions(node.id) :
                node.kind === 'container' ? (
                  <div className="flex flex-wrap items-center justify-start gap-1">
                    {node.httpProxyEnabled && onOpenContainerProxy ? (
                      <Button size="sm" variant="outline" disabled={isPending || isStopped} onClick={() => onOpenContainerProxy(node.id)}>
                        <ExternalLink aria-hidden="true" className="size-3.5" />访问服务
                      </Button>
                    ) : null}
                    {allowControl && onOpenContainerTerminal ? (
                      <Button size="sm" variant="outline" disabled={isPending || isStopped} onClick={() => onOpenContainerTerminal(node.id, node.label)}>
                        <Terminal aria-hidden="true" className="size-3.5" />终端
                      </Button>
                    ) : null}
                  </div>
                ) :
                <div className="flex flex-wrap items-center justify-start gap-1">
                  {allowControl && allowDnsVerify && node.dns ? <Button size="sm" variant="outline" disabled={isPending || node.cloudStatus !== 'Running'} onClick={() => onNodeAction?.(node.id, 'verify-dns')}>
                    {isPending && pendingAction?.action === 'verify-dns' ? '核验中...' : '核验 DNS'}
                  </Button> : null}
                  {allowVnc ? <Button size="sm" variant="outline" disabled={isPending || isStopped} onClick={() => onNodeAction?.(node.id, 'open-vnc')}>
                    {isPending && pendingAction?.action === 'open-vnc' ? '处理中...' : '打开 VNC'}
                  </Button> : null}
                  {allowControl || allowPackImage ? <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button aria-label="更多操作" size="icon-sm" variant="ghost" disabled={isPending}><MoreHorizontal aria-hidden="true" /></Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {allowControl ? <>{isStopped ? <DropdownMenuItem onSelect={() => onNodeAction?.(node.id, 'start')}>开机</DropdownMenuItem> : <>
                        <DropdownMenuItem onSelect={() => onNodeAction?.(node.id, 'stop')}>关机</DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => onNodeAction?.(node.id, 'reboot')}>重启</DropdownMenuItem>
                      </>}
                      <DropdownMenuItem disabled={!allowReset} onSelect={() => onNodeAction?.(node.id, 'reset')}>重置系统盘</DropdownMenuItem></> : null}
                      {allowPackImage ? <DropdownMenuItem onSelect={() => onNodeAction?.(node.id, 'pack-image')}>二次打包镜像</DropdownMenuItem> : null}
                    </DropdownMenuContent>
                  </DropdownMenu> : null}
                </div>,
              }} />
          );
        })}
      </AdminDataTable>
    </div>
  );
}
