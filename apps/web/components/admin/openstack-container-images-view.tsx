'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ExternalLink, Plus, RefreshCw, Trash2 } from 'lucide-react';
import {
  deleteOpenStackContainerImage,
  fetchOpenStackContainerImages,
  registerOpenStackContainerImage,
  syncOpenStackContainerImages,
} from '@/lib/admin-api';
import { formatAdminDateTime, isUnauthorizedAdminError } from '@/lib/admin-screen';
import type { OpenStackContainerImage } from '@/lib/admin-types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { TableRow } from '@/components/ui/table';
import { AdminPaginationControls, getPagination, useAdminPageSize } from './admin-pagination';
import { ImageTableName } from './image-table-name';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminDataTable, AdminDataTableCell, AdminDataTableState, AdminDataTableText, type AdminDataColumn } from './shared/admin-data-table';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { AdminSelectField } from './shared/admin-select-field';
import { TableLoadingState } from './shared/table-loading-state';

const CONTAINER_IMAGE_COLUMNS: readonly AdminDataColumn[] = [
  { id: 'name', label: '镜像名', priority: 'primary', width: '24%', minWidth: '9.5rem' },
  { id: 'reference', label: '镜像引用', priority: 'secondary', width: '24%', minWidth: '11rem' },
  { id: 'size', label: '大小', priority: 'tertiary', width: '9%', minWidth: '5.5rem' },
  { id: 'source', label: '来源', priority: 'tertiary', width: '10%', minWidth: '6rem' },
  { id: 'creator', label: '创建人', priority: 'detail', width: '11%', minWidth: '6.5rem' },
  { id: 'visibility', label: '状态', priority: 'tertiary', width: '9%', minWidth: '5.5rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '13%', minWidth: '6.5rem' },
];

function formatBytes(raw?: string | null) {
  if (!raw) return '—';
  const bytes = Number(raw);
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function toSafeHarborExternalUrl(raw?: string | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function OpenStackContainerImagesView({
  apiBaseUrl,
  token,
  isPageActive = true,
  search,
  actionHost,
  readOnly,
  canWrite,
  canDelete,
  canSync,
  canManagePlatform,
  currentUserId,
  workspaceHarborUrl,
  logout,
}: {
  apiBaseUrl: string;
  token: string;
  isPageActive?: boolean;
  search: string;
  actionHost: HTMLDivElement | null;
  readOnly: boolean;
  canWrite: boolean;
  canDelete: boolean;
  canSync: boolean;
  canManagePlatform?: boolean;
  currentUserId?: string | null;
  workspaceHarborUrl?: string | null;
  logout: () => void;
}) {
  const allowPlatformManage = canManagePlatform ?? canSync;
  const [items, setItems] = useState<OpenStackContainerImage[]>([]);
  const [registryUrl, setRegistryUrl] = useState('');
  const [harborUrl, setHarborUrl] = useState<string | null>(workspaceHarborUrl ?? null);
  const [registryConfigured, setRegistryConfigured] = useState<boolean>(true);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [page, setPage] = useState(1);
  const { pageSize, setPageSize } = useAdminPageSize();

  const [registerOpen, setRegisterOpen] = useState(false);
  const [registerSaving, setRegisterSaving] = useState(false);
  const [registerForm, setRegisterForm] = useState({
    repository: '',
    tag: 'latest',
    displayName: '',
    description: '',
    visibility: 'private' as 'private' | 'platform',
  });
  const [registerError, setRegisterError] = useState('');

  const [deleting, setDeleting] = useState<OpenStackContainerImage | null>(null);
  const [deleteFromRegistry, setDeleteFromRegistry] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const loadRequestIdRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const hasToken = Boolean(token);

  async function loadImages() {
    const activeToken = tokenRef.current;
    if (!activeToken) return;
    const requestId = ++loadRequestIdRef.current;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    setError('');
    try {
      const response = await fetchOpenStackContainerImages(apiBaseUrl, activeToken, undefined, controller.signal);
      if (!mountedRef.current || requestId !== loadRequestIdRef.current) return;
      setItems(response.items);
      setRegistryUrl(response.registryUrl);
      if (response.harborUrl !== undefined) {
        setHarborUrl(response.harborUrl);
      } else if (workspaceHarborUrl !== undefined) {
        setHarborUrl(workspaceHarborUrl);
      }
      setRegistryConfigured(response.configured !== false);
    } catch (failure) {
      if (!mountedRef.current || requestId !== loadRequestIdRef.current) return;
      if (failure instanceof Error && failure.name === 'AbortError') return;
      if (isUnauthorizedAdminError(failure)) {
        logout();
        return;
      }
      setError(failure instanceof Error ? failure.message : '加载容器镜像失败。');
    } finally {
      if (mountedRef.current && requestId === loadRequestIdRef.current) {
        setLoading(false);
      }
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    if (hasToken) {
      void loadImages();
    }
    return () => {
      mountedRef.current = false;
      loadRequestIdRef.current += 1;
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
    };
  }, [apiBaseUrl, hasToken]);

  async function handleSync() {
    if (syncing || readOnly || !canSync) return;
    setSyncing(true);
    setError('');
    setNotice('');
    try {
      const result = await syncOpenStackContainerImages(apiBaseUrl, token);
      setRegistryUrl(result.registryUrl);
      await loadImages();
      setNotice(`已从镜像仓库同步 ${result.syncedCount} 个容器镜像（扫描 ${result.repositoriesScanned} 个仓库）。`);
    } catch (failure) {
      if (isUnauthorizedAdminError(failure)) {
        logout();
        return;
      }
      setError(failure instanceof Error ? failure.message : '同步镜像仓库容器镜像失败。');
    } finally {
      setSyncing(false);
    }
  }

  async function handleRegister() {
    if (registerSaving || readOnly || !canWrite) return;
    if (!registerForm.repository.trim()) {
      setRegisterError('请填写镜像仓库名称（如 lab/dvwa）。');
      return;
    }
    setRegisterSaving(true);
    setRegisterError('');
    try {
      const created = await registerOpenStackContainerImage(apiBaseUrl, token, {
        repository: registerForm.repository.trim(),
        tag: registerForm.tag.trim() || 'latest',
        displayName: registerForm.displayName.trim() || undefined,
        description: registerForm.description.trim() || undefined,
        visibility: allowPlatformManage ? registerForm.visibility : 'private',
      });
      loadRequestIdRef.current += 1;
      loadAbortRef.current?.abort();
      setLoading(false);
      setItems(prev => [created, ...prev.filter(item => item.id !== created.id)]);
      setRegisterOpen(false);
      setRegisterForm({ repository: '', tag: 'latest', displayName: '', description: '', visibility: 'private' });
      setNotice(`容器镜像 ${created.imageReference} 已登记。`);
    } catch (failure) {
      if (isUnauthorizedAdminError(failure)) {
        logout();
        return;
      }
      setRegisterError(failure instanceof Error ? failure.message : '登记容器镜像失败。');
    } finally {
      setRegisterSaving(false);
    }
  }

  async function handleDelete() {
    if (!deleting || deleteBusy || readOnly || !canDelete) return;
    setDeleteBusy(true);
    setError('');
    try {
      await deleteOpenStackContainerImage(apiBaseUrl, token, deleting.id, deleteFromRegistry);
      loadRequestIdRef.current += 1;
      loadAbortRef.current?.abort();
      setLoading(false);
      setItems(prev => prev.filter(item => item.id !== deleting.id));
      setNotice(`已删除容器镜像 ${deleting.repository}:${deleting.tag}。`);
      setDeleting(null);
      setDeleteFromRegistry(false);
    } catch (failure) {
      if (isUnauthorizedAdminError(failure)) {
        logout();
        return;
      }
      setError(failure instanceof Error ? failure.message : '删除容器镜像失败。');
    } finally {
      setDeleteBusy(false);
    }
  }

  const normalized = search.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      items.filter(item => {
        if (!normalized) return true;
        return (
          item.repository.toLowerCase().includes(normalized) ||
          item.tag.toLowerCase().includes(normalized) ||
          item.displayName.toLowerCase().includes(normalized) ||
          item.imageReference.toLowerCase().includes(normalized)
        );
      }),
    [items, normalized],
  );

  const pagination = getPagination(filtered.length, page, pageSize);
  const paged = filtered.slice(pagination.startIndex, pagination.endIndex);
  const canDeleteItem = (item: OpenStackContainerImage) =>
    canDelete && !readOnly && (allowPlatformManage || Boolean(currentUserId && item.ownerUserId === currentUserId));
  const showActionsColumn = canDelete && !readOnly && (allowPlatformManage || filtered.some(canDeleteItem));
  const columns = showActionsColumn ? CONTAINER_IMAGE_COLUMNS : CONTAINER_IMAGE_COLUMNS.filter(c => c.id !== 'actions');

  const safeHarborUrl = toSafeHarborExternalUrl(harborUrl ?? workspaceHarborUrl);

  const toolbarActions = (
    <div className="flex flex-wrap items-center gap-2">
      {safeHarborUrl ? (
        <Button asChild size="sm" variant="outline">
          <a href={safeHarborUrl} target="_blank" rel="noopener noreferrer">
            <ExternalLink aria-hidden="true" className="size-3.5" />
            打开 Harbor
          </a>
        </Button>
      ) : null}
      {canSync && !readOnly ? (
        <Button type="button" size="sm" variant="outline" disabled={syncing} onClick={() => void handleSync()}>
          <RefreshCw aria-hidden="true" className={syncing ? 'size-3.5 animate-spin' : 'size-3.5'} />
          {syncing ? '正在同步…' : '同步镜像'}
        </Button>
      ) : null}
      {canWrite && !readOnly ? (
        <Button
          type="button"
          size="sm"
          onClick={() => {
            setRegisterError('');
            setRegisterOpen(true);
          }}
        >
          <Plus aria-hidden="true" className="size-3.5" />
          登记容器镜像
        </Button>
      ) : null}
    </div>
  );

  return (
    <>
      {actionHost ? createPortal(toolbarActions, actionHost) : <div className="mb-3 flex justify-end">{toolbarActions}</div>}
      <AdminActionNotice message={notice || null} onDismiss={() => setNotice('')} />
      {error ? <AdminNotice tone="error" className="mb-3">{error}</AdminNotice> : null}

      <AdminPaginatedList
        className="mt-4"
        footer={
          !loading && filtered.length > 0 ? (
            <AdminPaginationControls
              label="容器镜像分页"
              pageSize={pageSize}
              pagination={pagination}
              onPageSelect={setPage}
              onPageSizeChange={size => {
                setPageSize(size);
                setPage(1);
              }}
            />
          ) : null
        }
      >
        <AdminDataTable rangeDirectory columns={columns} isRefreshing={syncing} label="OpenStack 容器镜像">
          {allColumns =>
            loading ? (
              <TableLoadingState columnCount={allColumns.length} rowCount={4} label="正在加载容器镜像" />
            ) : filtered.length === 0 ? (
              <AdminDataTableState
                columns={allColumns}
                variant="empty"
                title={normalized ? '没有匹配的容器镜像' : '暂无容器镜像'}
                description={
                  !registryConfigured
                    ? '当前 OpenStack 账号尚未配置容器镜像仓库，请先在基础配置中填写 Harbor / OCI 仓库地址。'
                    : registryUrl
                      ? `当前仓库：${registryUrl}，可点击“同步镜像”或“登记容器镜像”。`
                      : '可点击“同步镜像”或手动登记容器镜像。'
                }
              />
            ) : (
              paged.map(item => {
                const repoTag = `${item.repository}:${item.tag}`;
                const displayName = item.displayName?.trim() || repoTag;
                const sizeLabel = formatBytes(item.sizeBytes);
                const sourceLabel =
                  item.sourceType === 'registry_sync'
                    ? '仓库同步'
                    : item.sourceType === 'snapshot'
                      ? '容器快照'
                      : '手动登记';
                const creatorLabel = item.ownerUserId || '平台公共';
                const statusLabel = item.visibility === 'platform' ? '已发布' : '私有';
                return (
                <TableRow key={item.id}>
                  <AdminDataTableCell column={allColumns[0]!} className="font-medium">
                    <ImageTableName
                      name={displayName}
                      details={{
                        '仓库 / 标签': repoTag,
                        '拉取地址': item.imageReference,
                        大小: sizeLabel,
                        来源: sourceLabel,
                        创建人: creatorLabel,
                        状态: statusLabel,
                        更新时间: formatAdminDateTime(item.updatedAt),
                      }}
                    />
                  </AdminDataTableCell>
                  <AdminDataTableCell column={allColumns[1]!}>
                    <AdminDataTableText className="font-mono text-xs text-muted-foreground">
                      {repoTag}
                    </AdminDataTableText>
                  </AdminDataTableCell>
                  <AdminDataTableCell column={allColumns[2]!}>
                    <span className="font-mono text-xs tabular-nums">{sizeLabel}</span>
                  </AdminDataTableCell>
                  <AdminDataTableCell column={allColumns[3]!}>
                    <span className="text-xs">{sourceLabel}</span>
                  </AdminDataTableCell>
                  <AdminDataTableCell column={allColumns[4]!}>
                    <span className="text-xs">{creatorLabel}</span>
                  </AdminDataTableCell>
                  <AdminDataTableCell column={allColumns[5]!}>
                    <Badge
                      data-dense-tone={item.visibility === 'platform' ? 'success' : undefined}
                      variant={item.visibility === 'platform' ? 'default' : 'secondary'}
                      className="whitespace-nowrap!"
                    >
                      {statusLabel}
                    </Badge>
                  </AdminDataTableCell>
                  {allColumns[6] ? (
                    <AdminDataTableCell column={allColumns[6]}>
                      {canDeleteItem(item) ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="whitespace-nowrap"
                          aria-label={`删除容器镜像 ${repoTag}`}
                          onClick={() => {
                            setDeleting(item);
                            setDeleteFromRegistry(false);
                          }}
                        >
                          <Trash2 aria-hidden="true" className="hidden size-3.5 sm:inline" />
                          删除
                        </Button>
                      ) : null}
                    </AdminDataTableCell>
                  ) : null}
                </TableRow>
                );
              })
            )
          }
        </AdminDataTable>
      </AdminPaginatedList>

      <AdminDialog
        open={isPageActive && registerOpen}
        size="compact"
        title="登记容器镜像"
        pending={registerSaving}
        onOpenChange={open => {
          if (!open && !registerSaving) setRegisterOpen(false);
        }}
        footer={
          <>
            <Button type="button" variant="outline" disabled={registerSaving} onClick={() => setRegisterOpen(false)}>
              取消
            </Button>
            <Button type="submit" form="register-openstack-container-image-form" disabled={registerSaving}>
              {registerSaving ? '登记中…' : '确认登记'}
            </Button>
          </>
        }
      >
        <form
          id="register-openstack-container-image-form"
          className="grid gap-3"
          onSubmit={e => {
            e.preventDefault();
            void handleRegister();
          }}
        >
          <div className="grid gap-1.5">
            <Label htmlFor="ctr-img-repo">镜像仓库（Repository）</Label>
            <Input
              id="ctr-img-repo"
              required
              disabled={registerSaving}
              placeholder="例如：labs/dvwa"
              value={registerForm.repository}
              onChange={e => setRegisterForm(prev => ({ ...prev, repository: e.target.value }))}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="ctr-img-tag">标签（Tag）</Label>
            <Input
              id="ctr-img-tag"
              disabled={registerSaving}
              placeholder="latest"
              value={registerForm.tag}
              onChange={e => setRegisterForm(prev => ({ ...prev, tag: e.target.value }))}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="ctr-img-name">显示名称（可选）</Label>
            <Input
              id="ctr-img-name"
              disabled={registerSaving}
              placeholder="例如：DVWA Web 漏洞靶机"
              value={registerForm.displayName}
              onChange={e => setRegisterForm(prev => ({ ...prev, displayName: e.target.value }))}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="ctr-img-vis">可见性</Label>
            <AdminSelectField
              id="ctr-img-vis"
              ariaLabel="可见性"
              disabled={registerSaving || !allowPlatformManage}
              value={allowPlatformManage ? registerForm.visibility : 'private'}
              options={
                allowPlatformManage
                  ? [
                      { label: '私有', value: 'private' },
                      { label: '平台可见', value: 'platform' },
                    ]
                  : [{ label: '私有', value: 'private' }]
              }
              onValueChange={value =>
                setRegisterForm(prev => ({
                  ...prev,
                  visibility: allowPlatformManage && value === 'platform' ? 'platform' : 'private',
                }))
              }
            />
          </div>
          {registerError ? <AdminNotice tone="error">{registerError}</AdminNotice> : null}
        </form>
      </AdminDialog>

      <AdminDialog
        open={isPageActive && Boolean(deleting)}
        size="compact"
        title="确认删除容器镜像"
        description={
          deleting
            ? `确认移除容器镜像 ${deleting.repository}:${deleting.tag}？`
            : undefined
        }
        pending={deleteBusy}
        onOpenChange={open => {
          if (!open && !deleteBusy) setDeleting(null);
        }}
        footer={
          <>
            <Button type="button" variant="outline" disabled={deleteBusy} onClick={() => setDeleting(null)}>
              取消
            </Button>
            <Button type="button" variant="destructive" disabled={deleteBusy} onClick={() => void handleDelete()}>
              {deleteBusy ? '删除中…' : '确认删除'}
            </Button>
          </>
        }
      >
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={deleteFromRegistry}
            disabled={deleteBusy}
            onChange={e => setDeleteFromRegistry(e.target.checked)}
          />
          <span>同时从镜像仓库删除镜像（不可恢复）</span>
        </label>
      </AdminDialog>
    </>
  );
}
