'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Camera, ExternalLink, MoreHorizontal, Plus, RefreshCw, Terminal, Trash2 } from 'lucide-react';
import {
  fetchOpenStackContainerImages,
  fetchOpenStackContainerLeases,
  issueOpenStackContainerProxySession,
  launchOpenStackSingleContainer,
  resolveSameOriginContainerProxyUrl,
  runOpenStackContainerAction,
  snapshotOpenStackContainer,
} from '@/lib/admin-api';
import { isUnauthorizedAdminError } from '@/lib/admin-screen';
import type { OpenStackContainerImage, OpenStackContainerLease } from '@/lib/admin-types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { ContainerExecTerminalDialog } from './container-exec-terminal-dialog';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminDataTable, AdminDataTableCell, AdminDataTableState, AdminDataTableText, type AdminDataColumn } from './shared/admin-data-table';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { AdminSelectField } from './shared/admin-select-field';
import { ConfirmActionDialog } from './shared/confirm-action-dialog';
import { TableLoadingState } from './shared/table-loading-state';

const CONTAINER_LEASE_COLUMNS: readonly AdminDataColumn[] = [
  { id: 'name', label: '容器实例', priority: 'primary', width: '24%', minWidth: '9rem' },
  { id: 'access', label: '访问入口', priority: 'secondary', width: '17%', minWidth: '8.5rem' },
  { id: 'quota', label: '配额', priority: 'tertiary', width: '16%', minWidth: '9.5rem' },
  { id: 'creator', label: '创建人', priority: 'secondary', width: '11%', minWidth: '6.5rem' },
  { id: 'status', label: '状态', priority: 'primary', width: '10%', minWidth: '4.75rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '22%', minWidth: '6.5rem' },
];

function parseEnvLines(raw: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
  }
  return env;
}

function readDeploymentRecord(lease: OpenStackContainerLease): Record<string, unknown> | null {
  return lease.deploymentDetails && typeof lease.deploymentDetails === 'object'
    ? (lease.deploymentDetails as Record<string, unknown>)
    : null;
}

function readNestedSpec(details: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!details) return null;
  if (details.spec && typeof details.spec === 'object') return details.spec as Record<string, unknown>;
  if (details.node && typeof details.node === 'object') return details.node as Record<string, unknown>;
  return null;
}

function readPositiveNumber(...candidates: unknown[]): number | null {
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) return candidate;
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      const parsed = Number(candidate);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return null;
}

function readLeaseImage(lease: OpenStackContainerLease): string {
  const details = readDeploymentRecord(lease);
  const spec = readNestedSpec(details);
  const candidates = [details?.image, details?.imageRef, details?.imageReference, spec?.image, spec?.imageRef];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '—';
}

function readLeaseName(lease: OpenStackContainerLease): string {
  const details = readDeploymentRecord(lease);
  const spec = readNestedSpec(details);
  const candidates = [details?.displayName, details?.name, spec?.name, details?.containerName];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return lease.instanceId;
}

function readLeaseQuota(lease: OpenStackContainerLease): { cpu: number; memoryMb: number; storageGb: number } {
  const details = readDeploymentRecord(lease);
  const spec = readNestedSpec(details);
  return {
    cpu: readPositiveNumber(details?.cpuLimit, spec?.cpuLimit, lease.cpuLimit) ?? 1,
    memoryMb: readPositiveNumber(details?.memoryLimitMb, spec?.memoryLimitMb, lease.memoryLimitMb) ?? 512,
    storageGb:
      readPositiveNumber(
        details?.storageQuotaGb,
        details?.diskQuotaGb,
        spec?.storageQuotaGb,
        spec?.diskQuotaGb,
        lease.storageQuotaGb,
        lease.diskQuotaGb,
      ) ?? 10,
  };
}

function readLeaseOwner(lease: OpenStackContainerLease): string {
  const details = readDeploymentRecord(lease);
  const candidates = [lease.ownerUsername, details?.ownerUsername];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '未记录';
}

function sanitizeSnapshotRepoSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'container';
}

const statusMap: Record<string, { label: string; variant: 'default' | 'secondary' | 'outline' }> = {
  active: { label: '运行中', variant: 'default' },
  running: { label: '运行中', variant: 'default' },
  stopped: { label: '已停止', variant: 'secondary' },
  released: { label: '已销毁', variant: 'outline' },
};

export function OpenStackContainersPanel({
  apiBaseUrl,
  token,
  search,
  readOnly,
  canCreate,
  canControl,
  canDestroy,
  createDialogOpen,
  onCreateDialogOpenChange,
  hideCreateButton = false,
  actionHost = null,
  logout,
}: {
  apiBaseUrl: string;
  token: string;
  search: string;
  readOnly: boolean;
  canCreate: boolean;
  canControl: boolean;
  canDestroy: boolean;
  createDialogOpen: boolean;
  onCreateDialogOpenChange: (open: boolean) => void;
  hideCreateButton?: boolean;
  actionHost?: HTMLDivElement | null;
  logout: () => void;
}) {
  const [leases, setLeases] = useState<OpenStackContainerLease[]>([]);
  const [images, setImages] = useState<OpenStackContainerImage[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  const [terminalTarget, setTerminalTarget] = useState<{ instanceId: string; label: string } | null>(null);
  const [snapshotTarget, setSnapshotTarget] = useState<OpenStackContainerLease | null>(null);
  const [snapshotForm, setSnapshotForm] = useState({ targetRepo: '', targetTag: 'v1', comment: '', push: true });
  const [snapshotBusy, setSnapshotBusy] = useState(false);
  const [snapshotError, setSnapshotError] = useState('');
  const [destroyTarget, setDestroyTarget] = useState<OpenStackContainerLease | null>(null);

  const [createForm, setCreateForm] = useState({
    name: '',
    image: '',
    containerPort: '80',
    accessMode: 'http_proxy' as 'http_proxy' | 'tcp_port_forward' | 'none',
    envText: '',
    cpuLimit: '1',
    memoryLimitMb: '512',
    diskQuotaGb: '10',
  });
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState('');

  async function loadLeases(silent = false) {
    if (silent) setRefreshing(true);
    else setLoading(true);
    setError('');
    try {
      const res = await fetchOpenStackContainerLeases(apiBaseUrl, token, false);
      setLeases(res.items ?? []);
    } catch (failure) {
      if (isUnauthorizedAdminError(failure)) {
        logout();
        return;
      }
      setError(failure instanceof Error ? failure.message : '加载容器实例列表失败。');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }

  useEffect(() => {
    void loadLeases(false);
  }, [apiBaseUrl, token]);

  useEffect(() => {
    if (!createDialogOpen) return;
    void fetchOpenStackContainerImages(apiBaseUrl, token)
      .then(res => {
        setImages(res.items ?? []);
        if (!createForm.image && res.items?.[0]?.imageReference) {
          setCreateForm(prev => (prev.image ? prev : { ...prev, image: res.items[0]!.imageReference }));
        }
      })
      .catch(() => undefined);
  }, [createDialogOpen, apiBaseUrl, token]);

  async function handleOpenProxy(lease: OpenStackContainerLease) {
    setBusyId(lease.instanceId);
    setError('');
    try {
      const session = await issueOpenStackContainerProxySession(apiBaseUrl, token, lease.instanceId);
      const targetUrl = resolveSameOriginContainerProxyUrl(session.proxyPath);
      if (!targetUrl) {
        setError('返回的容器访问路径无效，请联系管理员检查配置。');
        return;
      }
      window.open(targetUrl, '_blank', 'noopener,noreferrer');
    } catch (failure) {
      if (isUnauthorizedAdminError(failure)) {
        logout();
        return;
      }
      setError(failure instanceof Error ? failure.message : '建立容器 HTTP 反代会话失败。');
    } finally {
      setBusyId(null);
    }
  }

  async function handleAction(lease: OpenStackContainerLease, action: 'start' | 'stop' | 'reset' | 'destroy') {
    setBusyId(lease.instanceId);
    setError('');
    setNotice('');
    try {
      await runOpenStackContainerAction(apiBaseUrl, token, lease.instanceId, action);
      const labelMap = { start: '已启动', stop: '已停止', reset: '已重置', destroy: '已销毁' };
      setNotice(`容器实例“${readLeaseName(lease)}”${labelMap[action]}。`);
      if (action === 'destroy') setDestroyTarget(null);
      await loadLeases(true);
    } catch (failure) {
      if (isUnauthorizedAdminError(failure)) {
        logout();
        return;
      }
      setError(failure instanceof Error ? failure.message : '容器实例操作失败。');
    } finally {
      setBusyId(null);
    }
  }

  async function handleCreateSubmit(event: FormEvent) {
    event.preventDefault();
    if (createBusy || readOnly || !canCreate) return;
    const name = createForm.name.trim();
    const image = createForm.image.trim();
    if (!name || !image) {
      setCreateError('请填写容器名称并选择容器镜像。');
      return;
    }
    const portNum = Number.parseInt(createForm.containerPort, 10);
    const hasValidPort = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535;
    if (createForm.accessMode !== 'none' && !hasValidPort) {
      setCreateError('请填写有效的容器服务端口（1-65535）。');
      return;
    }
    const instanceId = `ctr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    setCreateBusy(true);
    setCreateError('');
    try {
      await launchOpenStackSingleContainer(apiBaseUrl, token, {
        instanceId,
        node: {
          nodeKey: 'single-container',
          name,
          image,
          zoneKey: 'single',
          fixedIp: '172.30.0.10',
          subnetCidr: '172.30.0.0/24',
          ports: hasValidPort ? [{ containerPort: portNum, protocol: 'tcp' }] : [],
          env: parseEnvLines(createForm.envText),
          cpuLimit: Number(createForm.cpuLimit) || 1,
          memoryLimitMb: Number(createForm.memoryLimitMb) || 512,
          storageQuotaGb: Number(createForm.diskQuotaGb) || 10,
          diskQuotaGb: Number(createForm.diskQuotaGb) || 10,
          publicAccess:
            createForm.accessMode === 'none'
              ? { mode: 'none' }
              : {
                  mode: createForm.accessMode,
                  containerPort: portNum,
                  protocol: 'tcp',
                },
        },
        pullImage: true,
      });
      onCreateDialogOpenChange(false);
      setCreateForm({
        name: '',
        image: images[0]?.imageReference ?? '',
        containerPort: '80',
        accessMode: 'http_proxy',
        envText: '',
        cpuLimit: '1',
        memoryLimitMb: '512',
        diskQuotaGb: '10',
      });
      setNotice(`容器实例“${name}”已启动。`);
      await loadLeases(true);
    } catch (failure) {
      if (isUnauthorizedAdminError(failure)) {
        logout();
        return;
      }
      setCreateError(failure instanceof Error ? failure.message : '创建单容器实例失败。');
    } finally {
      setCreateBusy(false);
    }
  }

  async function handleSnapshotSubmit(event: FormEvent) {
    event.preventDefault();
    if (!snapshotTarget || snapshotBusy) return;
    if (!snapshotForm.targetRepo.trim() || !snapshotForm.targetTag.trim()) {
      setSnapshotError('请填写目标镜像仓库与 Tag。');
      return;
    }
    setSnapshotBusy(true);
    setSnapshotError('');
    try {
      const result = await snapshotOpenStackContainer(apiBaseUrl, token, snapshotTarget.instanceId, {
        targetRepo: snapshotForm.targetRepo.trim(),
        targetTag: snapshotForm.targetTag.trim(),
        comment: snapshotForm.comment.trim() || undefined,
        push: snapshotForm.push,
      });
      setNotice(`容器已保存为新镜像：${result.imageRef}`);
      setSnapshotTarget(null);
    } catch (failure) {
      if (isUnauthorizedAdminError(failure)) {
        logout();
        return;
      }
      setSnapshotError(failure instanceof Error ? failure.message : '容器快照保存失败。');
    } finally {
      setSnapshotBusy(false);
    }
  }

  const keyword = search.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      leases.filter(lease => {
        if (!keyword) return true;
        return (
          lease.instanceId.toLowerCase().includes(keyword) ||
          readLeaseName(lease).toLowerCase().includes(keyword) ||
          readLeaseImage(lease).toLowerCase().includes(keyword)
        );
      }),
    [leases, keyword],
  );

  const toolbarActions = (
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" size="sm" variant="outline" disabled={refreshing} onClick={() => void loadLeases(true)}>
        <RefreshCw aria-hidden="true" className={refreshing ? 'size-3.5 animate-spin' : 'size-3.5'} />
        刷新容器列表
      </Button>
      {canCreate && !readOnly && !hideCreateButton ? (
        <Button type="button" size="sm" onClick={() => onCreateDialogOpenChange(true)}>
          <Plus aria-hidden="true" className="size-3.5" />
          创建容器实例
        </Button>
      ) : null}
    </div>
  );

  return (
    <div className="grid gap-3">
      {actionHost ? createPortal(toolbarActions, actionHost) : <div className="flex flex-wrap items-center justify-end gap-2">{toolbarActions}</div>}

      <AdminActionNotice message={notice || null} onDismiss={() => setNotice('')} />
      {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}

      <AdminDataTable rangeDirectory columns={CONTAINER_LEASE_COLUMNS} isRefreshing={refreshing} label="容器实例列表">
        {allColumns =>
          loading ? (
            <TableLoadingState columnCount={allColumns.length} rowCount={4} label="正在加载容器实例" />
          ) : filtered.length === 0 ? (
            <AdminDataTableState
              columns={allColumns}
              variant="empty"
              title={keyword ? '没有匹配的容器实例' : '暂无容器实例'}
              description="点击“创建容器实例”可从私有仓库一键启动单容器靶机。"
            />
          ) : (
            filtered.map(lease => {
              const name = readLeaseName(lease);
              const image = readLeaseImage(lease);
              const quota = readLeaseQuota(lease);
              const owner = readLeaseOwner(lease);
              const access = lease.externalAccess;
              const isHttpProxy = access?.mode === 'http_proxy';
              const isTcpForward = access?.mode === 'tcp_port_forward';
              const isRunning = lease.status === 'active' || lease.status === 'running';
              const isBusy = busyId === lease.instanceId;
              const st = statusMap[lease.status] ?? { label: lease.status, variant: 'secondary' as const };
              return (
                <TableRow key={lease.id}>
                  <AdminDataTableCell column={allColumns[0]!}>
                    <div className="grid min-w-0 gap-0.5">
                      <AdminDataTableText className="font-semibold">{name}</AdminDataTableText>
                      {image !== '—' ? (
                        <AdminDataTableText className="font-mono text-xs text-muted-foreground">{image}</AdminDataTableText>
                      ) : null}
                    </div>
                  </AdminDataTableCell>
                  <AdminDataTableCell column={allColumns[1]!}>
                    {isHttpProxy ? (
                      <span className="text-xs">HTTP 反代 · 端口 {access?.containerPort ?? 80}</span>
                    ) : isTcpForward ? (
                      <span className="font-mono text-xs">
                        {access?.hostFloatingIp || 'TCP'}:{access?.externalPort ?? access?.containerPort}
                      </span>
                    ) : (
                      <span className="text-xs text-muted-foreground">仅内网访问</span>
                    )}
                  </AdminDataTableCell>
                  <AdminDataTableCell column={allColumns[2]!} className="pr-3">
                    <span className="font-mono text-xs tabular-nums whitespace-nowrap">
                      {quota.cpu}C / {quota.memoryMb}MB / {quota.storageGb}G
                    </span>
                  </AdminDataTableCell>
                  <AdminDataTableCell column={allColumns[3]!}>
                    <span className="text-xs">{owner}</span>
                  </AdminDataTableCell>
                  <AdminDataTableCell column={allColumns[4]!}>
                    <Badge variant={st.variant} data-status={isRunning ? 'running' : lease.status}>
                      {st.label}
                    </Badge>
                  </AdminDataTableCell>
                  <AdminDataTableCell column={allColumns[5]!}>
                    <div className="inline-flex flex-nowrap items-center gap-1">
                      {isHttpProxy && isRunning ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="whitespace-nowrap"
                          disabled={isBusy}
                          onClick={() => void handleOpenProxy(lease)}
                        >
                          <ExternalLink aria-hidden="true" className="hidden size-3.5 sm:inline" />
                          访问服务
                        </Button>
                      ) : null}
                      {canControl && isRunning ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="whitespace-nowrap"
                          disabled={isBusy}
                          onClick={() => setTerminalTarget({ instanceId: lease.instanceId, label: name })}
                        >
                          <Terminal aria-hidden="true" className="hidden size-3.5 sm:inline" />
                          终端
                        </Button>
                      ) : null}
                      {!readOnly && (canControl || canDestroy) ? (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button aria-label={`更多操作 ${name}`} size="icon-sm" variant="ghost" disabled={isBusy}>
                              <MoreHorizontal aria-hidden="true" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            {canControl && !isRunning ? (
                              <DropdownMenuItem onSelect={() => void handleAction(lease, 'start')}>启动</DropdownMenuItem>
                            ) : null}
                            {canControl && isRunning ? (
                              <DropdownMenuItem onSelect={() => void handleAction(lease, 'stop')}>停止</DropdownMenuItem>
                            ) : null}
                            {canControl ? (
                              <DropdownMenuItem onSelect={() => void handleAction(lease, 'reset')}>重置容器</DropdownMenuItem>
                            ) : null}
                            {canControl ? (
                              <DropdownMenuItem
                                onSelect={() => {
                                  setSnapshotTarget(lease);
                                  setSnapshotError('');
                                  setSnapshotForm({ targetRepo: `custom/${sanitizeSnapshotRepoSlug(name)}`, targetTag: 'v1', comment: '', push: true });
                                }}
                              >
                                <Camera aria-hidden="true" className="size-3.5" />
                                保存新容器镜像
                              </DropdownMenuItem>
                            ) : null}
                            {canDestroy ? (
                              <>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem variant="destructive" onSelect={() => setDestroyTarget(lease)}>
                                  <Trash2 aria-hidden="true" className="size-3.5" />
                                  销毁容器
                                </DropdownMenuItem>
                              </>
                            ) : null}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      ) : null}
                    </div>
                  </AdminDataTableCell>
                </TableRow>
              );
            })
          )
        }
      </AdminDataTable>
      {!loading && filtered.length > 0 ? (
        <p className="text-xs text-muted-foreground tabular-nums">共 {filtered.length} 条</p>
      ) : null}

      <AdminDialog
        open={createDialogOpen}
        size="standard"
        title="创建单容器实例"
        pending={createBusy}
        onOpenChange={next => {
          if (!next && !createBusy) onCreateDialogOpenChange(false);
        }}
        footer={
          <>
            <Button type="button" variant="outline" disabled={createBusy} onClick={() => onCreateDialogOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" form="create-single-container-form" disabled={createBusy}>
              {createBusy ? '正在启动…' : '确认启动容器'}
            </Button>
          </>
        }
      >
        <form id="create-single-container-form" className="grid gap-3 sm:grid-cols-2" onSubmit={e => void handleCreateSubmit(e)}>
          <div className="grid gap-1.5 sm:col-span-2">
            <Label htmlFor="ctr-name">容器实例名称</Label>
            <Input
              id="ctr-name"
              required
              disabled={createBusy}
              placeholder="例如：DVWA Web 实操容器"
              value={createForm.name}
              onChange={e => setCreateForm(prev => ({ ...prev, name: e.target.value }))}
            />
          </div>

          <div className="grid gap-1.5 sm:col-span-2">
            <Label htmlFor="ctr-image">容器镜像</Label>
            {images.length > 0 ? (
              <AdminSelectField
                id="ctr-image"
                ariaLabel="容器镜像"
                disabled={createBusy}
                emptyOptionLabel="请选择容器镜像"
                value={createForm.image}
                options={images.map(img => ({
                  label: `${img.displayName || `${img.repository}:${img.tag}`} (${img.imageReference})`,
                  value: img.imageReference,
                }))}
                onValueChange={value => setCreateForm(prev => ({ ...prev, image: value }))}
              />
            ) : (
              <Input
                id="ctr-image"
                required
                disabled={createBusy}
                placeholder="例如：registry.internal:5000/labs/dvwa:latest"
                value={createForm.image}
                onChange={e => setCreateForm(prev => ({ ...prev, image: e.target.value }))}
              />
            )}
          </div>

          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor="ctr-access-mode">暴露方式</Label>
            <AdminSelectField
              id="ctr-access-mode"
              ariaLabel="暴露方式"
              disabled={createBusy}
              value={createForm.accessMode}
              options={[
                { label: 'HTTP 鉴权反代', value: 'http_proxy' },
                { label: '纯 TCP 端口转发', value: 'tcp_port_forward' },
                { label: '仅内网隔离', value: 'none' },
              ]}
              onValueChange={value =>
                setCreateForm(prev => ({
                  ...prev,
                  accessMode: value as 'http_proxy' | 'tcp_port_forward' | 'none',
                }))
              }
            />
          </div>

          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor="ctr-port">容器服务端口</Label>
            <Input
              id="ctr-port"
              type="number"
              min="1"
              max="65535"
              disabled={createBusy || createForm.accessMode === 'none'}
              value={createForm.containerPort}
              onChange={e => setCreateForm(prev => ({ ...prev, containerPort: e.target.value }))}
            />
          </div>

          <div className="grid gap-3 sm:col-span-2 sm:grid-cols-3">
            <div className="grid min-w-0 gap-1.5">
              <Label htmlFor="ctr-cpu">CPU 配额（核）</Label>
              <Input
                id="ctr-cpu"
                type="number"
                min="0.25"
                step="0.25"
                disabled={createBusy}
                value={createForm.cpuLimit}
                onChange={e => setCreateForm(prev => ({ ...prev, cpuLimit: e.target.value }))}
              />
            </div>

            <div className="grid min-w-0 gap-1.5">
              <Label htmlFor="ctr-mem">内存配额（MiB）</Label>
              <Input
                id="ctr-mem"
                type="number"
                min="64"
                step="64"
                disabled={createBusy}
                value={createForm.memoryLimitMb}
                onChange={e => setCreateForm(prev => ({ ...prev, memoryLimitMb: e.target.value }))}
              />
            </div>

            <div className="grid min-w-0 gap-1.5">
              <Label htmlFor="ctr-disk">磁盘配额（GiB）</Label>
              <Input
                id="ctr-disk"
                type="number"
                min="1"
                max="200"
                disabled={createBusy}
                value={createForm.diskQuotaGb}
                onChange={e => setCreateForm(prev => ({ ...prev, diskQuotaGb: e.target.value }))}
              />
            </div>
          </div>

          <div className="grid gap-1.5 sm:col-span-2">
            <Label htmlFor="ctr-env">环境变量（每行 KEY=VALUE，可选）</Label>
            <Textarea
              id="ctr-env"
              rows={3}
              disabled={createBusy}
              className="font-mono text-xs"
              placeholder={'FLAG=flag{demo}\nAPP_ENV=training'}
              value={createForm.envText}
              onChange={e => setCreateForm(prev => ({ ...prev, envText: e.target.value }))}
            />
          </div>

          {createError ? <AdminNotice tone="error" className="sm:col-span-2">{createError}</AdminNotice> : null}
        </form>
      </AdminDialog>

      <AdminDialog
        open={Boolean(snapshotTarget)}
        size="compact"
        title="保存新容器镜像（docker commit）"
        pending={snapshotBusy}
        onOpenChange={next => {
          if (!next && !snapshotBusy) setSnapshotTarget(null);
        }}
        footer={
          <>
            <Button type="button" variant="outline" disabled={snapshotBusy} onClick={() => setSnapshotTarget(null)}>
              取消
            </Button>
            <Button type="submit" form="snapshot-container-form" disabled={snapshotBusy}>
              {snapshotBusy ? '正在保存…' : '保存镜像'}
            </Button>
          </>
        }
      >
        <form id="snapshot-container-form" className="grid gap-3" onSubmit={e => void handleSnapshotSubmit(e)}>
          <div className="grid gap-1.5">
            <Label htmlFor="snap-repo">目标仓库名</Label>
            <Input
              id="snap-repo"
              required
              disabled={snapshotBusy}
              value={snapshotForm.targetRepo}
              onChange={e => setSnapshotForm(prev => ({ ...prev, targetRepo: e.target.value }))}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="snap-tag">目标 Tag</Label>
            <Input
              id="snap-tag"
              required
              disabled={snapshotBusy}
              value={snapshotForm.targetTag}
              onChange={e => setSnapshotForm(prev => ({ ...prev, targetTag: e.target.value }))}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="snap-comment">提交说明（可选）</Label>
            <Input
              id="snap-comment"
              disabled={snapshotBusy}
              value={snapshotForm.comment}
              onChange={e => setSnapshotForm(prev => ({ ...prev, comment: e.target.value }))}
            />
          </div>
          <label className="flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={snapshotForm.push}
              disabled={snapshotBusy}
              onChange={e => setSnapshotForm(prev => ({ ...prev, push: e.target.checked }))}
            />
            <span>同步推送至私有 Registry</span>
          </label>
          {snapshotError ? <AdminNotice tone="error">{snapshotError}</AdminNotice> : null}
        </form>
      </AdminDialog>

      <ConfirmActionDialog
        open={Boolean(destroyTarget)}
        title="销毁容器实例"
        confirmLabel="确认销毁"
        pending={Boolean(destroyTarget && busyId === destroyTarget.instanceId)}
        description={destroyTarget ? `确认销毁容器实例“${readLeaseName(destroyTarget)}”？容器内未持久化的数据将无法恢复。` : ''}
        onOpenChange={next => {
          if (!next) setDestroyTarget(null);
        }}
        onConfirm={() => {
          if (destroyTarget) void handleAction(destroyTarget, 'destroy');
        }}
      />

      {terminalTarget ? (
        <ContainerExecTerminalDialog
          apiBaseUrl={apiBaseUrl}
          token={token}
          instanceId={terminalTarget.instanceId}
          containerLabel={terminalTarget.label}
          open
          onOpenChange={next => {
            if (!next) setTerminalTarget(null);
          }}
        />
      ) : null}
    </div>
  );
}
