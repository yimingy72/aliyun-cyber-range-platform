'use client';

import { AdminNotice } from './shared/admin-notice';
import { AdminActionNotice } from './shared/admin-action-notice';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { RefreshCw } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { TableRow } from '@/components/ui/table';
import { collectMogongImage, fetchMogongImageCatalog, fetchPlatformContainerImages, fetchPlatformImages, syncMogongImages, type MogongImageCatalog } from '../../lib/admin-api';
import { isUnauthorizedAdminError } from '../../lib/admin-screen';
import { useAdminScreenCache } from '../../lib/admin-screen-cache';
import type { PlatformContainerImage, PlatformImageAsset } from '../../lib/admin-types';
import { AdminPaginationControls, getPagination, useAdminPageSize } from './admin-pagination';
import { AdminDataTable, AdminDataTableCell, AdminDataTableState, type AdminDataColumn } from './shared/admin-data-table';
import { ImageTableName, imageIdColumn, imageNameColumn, imageTypeColumn } from './image-table-name';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { AdminSelectField } from './shared/admin-select-field';
import { TableLoadingState } from './shared/table-loading-state';

const columns: readonly AdminDataColumn[] = [
  { ...imageNameColumn, width: '32%', minWidth: '10rem' },
  { ...imageTypeColumn, width: '12%', minWidth: '5.5rem' },
  { ...imageIdColumn, label: '阿里云镜像 ID', width: '26%', minWidth: '12rem' },
  { id: 'creator', label: '创建人', priority: 'tertiary', width: '16%', minWidth: '7rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '14%', minWidth: '8.5rem' },
];

type MogongImage = MogongImageCatalog['items'][number];
type MogongCache = { catalog: MogongImageCatalog; platform: PlatformImageAsset[]; mine: PlatformImageAsset[]; containers: PlatformContainerImage[] };
const imageTypes = [{ label: '容器', value: 'docker' }, { label: '虚拟机', value: 'vm' }];
const creatorKey = (creator: string | null) => creator ? `creator:${creator}` : 'missing';

function imageStatus(image: MogongImage, collected: boolean, privateAsset: boolean, containersCollectable: boolean) {
  if (!image.active) return '墨攻已停用';
  if (/废弃|弃用|已淘汰|已废止/i.test(image.name)) return '墨攻已废弃';
  if (image.status !== 'successful') return '墨攻处理未完成';
  if (image.type === 'docker') {
    if (collected) return '已收录';
    if (!containersCollectable) return '目录待更新';
    return image.containerReferenceStatus === 'needs_review' ? '引用待核验' : '可收录';
  }
  if (image.type !== 'vm') return '不支持的镜像类型';
  if (!image.imageId) return '无阿里云镜像 ID';
  if (image.cloudImageAvailable == null) return '云目录未匹配';
  if (!image.cloudImageAvailable) return '云镜像不可用';
  return collected ? '已收录' : privateAsset ? '私有镜像待发布' : '可收录';
}

export function MogongImageCatalogView({ apiBaseUrl, actionHost, filterHost, token, search, readOnly, canSync = true, canReadPrivate = true, canCollectImages = true, cacheScope = '', refreshRevision, logout, onCollected, onContainerCollected }: {
  apiBaseUrl: string;
  actionHost: HTMLElement | null;
  filterHost?: HTMLElement | null;
  token: string;
  search: string;
  readOnly: boolean;
  canSync?: boolean;
  canReadPrivate?: boolean;
  canCollectImages?: boolean;
  cacheScope?: string;
  refreshRevision: number;
  logout: () => void;
  onCollected: (asset: PlatformImageAsset) => void;
  onContainerCollected: (asset: PlatformContainerImage) => void;
}) {
  const screenCache = useAdminScreenCache();
  const cacheKey = `image-center:mogong:${cacheScope}:${canReadPrivate}`;
  const cached = screenCache?.read<MogongCache>(apiBaseUrl, token, cacheKey);
  const [catalog, setCatalog] = useState<MogongImageCatalog | null>(() => cached?.data.catalog ?? null);
  const [collectedIds, setCollectedIds] = useState<Set<string>>(() => new Set(cached?.data.platform.map(asset => asset.imageId) ?? []));
  const [privateIds, setPrivateIds] = useState<Set<string>>(() => new Set(cached?.data.mine.filter(asset => asset.visibility === 'private').map(asset => asset.imageId) ?? []));
  const [collectedContainerIds, setCollectedContainerIds] = useState<Set<number>>(() => new Set(cached?.data.containers.map(asset => asset.sourceId) ?? []));
  const [error, setError] = useState('');
  const [syncNotice, setSyncNotice] = useState('');
  const [loading, setLoading] = useState(!cached);
  const [pending, setPending] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [page, setPage] = useState(1);
  const [typeFilter, setTypeFilter] = useState('');
  const [creatorFilter, setCreatorFilter] = useState('');
  const requestVersion = useRef(0);
  const { pageSize, setPageSize } = useAdminPageSize();

  useEffect(() => {
    let active = true;
    const version = ++requestVersion.current;
    const existing = screenCache?.read<MogongCache>(apiBaseUrl, token, cacheKey);
    setLoading(!existing);
    setError('');
    const load = async (): Promise<MogongCache> => {
      const [nextCatalog, platform, mine, containers] = await Promise.all([
        fetchMogongImageCatalog(apiBaseUrl, token),
        fetchPlatformImages(apiBaseUrl, token, 'platform'), canReadPrivate ? fetchPlatformImages(apiBaseUrl, token, 'mine') : Promise.resolve({ items: [] }),
        fetchPlatformContainerImages(apiBaseUrl, token),
      ]);
      return { catalog: nextCatalog, platform: platform.items, mine: mine.items, containers: containers.items };
    };
    const request = screenCache ? screenCache.load(apiBaseUrl, token, cacheKey, load, { force: attempt > 0 }) : load();
    request.then((data) => {
      if (!active || requestVersion.current !== version) return;
      setCatalog(data.catalog);
      setCollectedIds(new Set(data.platform.map((asset) => asset.imageId)));
      setPrivateIds(new Set(data.mine.filter((asset) => asset.visibility === 'private').map((asset) => asset.imageId)));
      setCollectedContainerIds(new Set(data.containers.map((asset) => asset.sourceId)));
      if (attempt) setAttempt(0);
    }).catch((err: unknown) => {
      if (!active || requestVersion.current !== version) return;
      if (isUnauthorizedAdminError(err)) logout();
      else setError(err instanceof Error ? err.message : '墨攻镜像目录加载失败');
    }).finally(() => { if (active && requestVersion.current === version) setLoading(false); });
    return () => { active = false; };
  }, [apiBaseUrl, token, attempt, screenCache, refreshRevision, canReadPrivate, cacheKey]);

  useEffect(() => { setPage(1); }, [search, typeFilter, creatorFilter]);

  async function handleSync() {
    if (readOnly || !canSync) return;
    requestVersion.current += 1;
    screenCache?.invalidate(apiBaseUrl, token, cacheKey);
    setPending('sync');
    setError('');
    setSyncNotice('');
    try {
      const next = await syncMogongImages(apiBaseUrl, token);
      if (catalog) setCatalog(await fetchMogongImageCatalog(apiBaseUrl, token));
      else setAttempt((value) => value + 1);
      setSyncNotice(`已同步 ${next.total.toLocaleString('zh-CN')} 条墨攻镜像。`);
    } catch (err) {
      if (isUnauthorizedAdminError(err)) logout();
      else setError(err instanceof Error ? err.message : '同步墨攻镜像失败');
    } finally {
      setPending(null);
    }
  }

  async function handleCollect(image: MogongImage) {
    if (readOnly || !canCollectImages) return;
    requestVersion.current += 1;
    screenCache?.invalidate(apiBaseUrl, token, cacheKey);
    setPending(String(image.id));
    setError('');
    try {
      const asset = await collectMogongImage(apiBaseUrl, token, image.id);
      screenCache?.invalidate(apiBaseUrl, token, cacheKey);
      if ('sourceId' in asset) {
        setCollectedContainerIds((current) => new Set([...current, asset.sourceId]));
        onContainerCollected(asset);
      } else if (asset.visibility === 'private') {
        setPrivateIds((current) => new Set([...current, asset.imageId]));
        setError('该镜像已存在为私有资产，请由管理员将其发布到平台。');
        onCollected(asset);
      } else {
        setCollectedIds((current) => new Set([...current, asset.imageId]));
        onCollected(asset);
      }
    } catch (err) {
      if (isUnauthorizedAdminError(err)) logout();
      else setError(err instanceof Error ? err.message : '镜像收录失败');
    } finally {
      setPending(null);
    }
  }

  const normalizedSearch = search.trim().toLowerCase();
  const creatorOptions = useMemo(() => [...new Set(catalog?.items.map((item) => item.creator))]
    .sort((a, b) => (a ?? '').localeCompare(b ?? '', 'zh-CN'))
    .map((creator) => ({ value: creatorKey(creator), label: creator || '未记录创建人' })), [catalog]);
  const items = (catalog?.items ?? []).filter((item) =>
    (!typeFilter || item.type === typeFilter) &&
    (!creatorFilter || creatorKey(item.creator) === creatorFilter) &&
    (!normalizedSearch || [item.name, item.imageId ?? ''].some((value) => value.toLowerCase().includes(normalizedSearch))),
  );
  const pagination = getPagination(items.length, page, pageSize);

  return (
    <AdminPaginatedList
      className="mt-4"
      footer={!loading && items.length ? (
        <AdminPaginationControls
          label="墨攻镜像中心分页"
          pageSize={pageSize}
          pagination={pagination}
          onPageSelect={setPage}
          onPageSizeChange={(value) => { setPageSize(value); setPage(1); }}
        />
      ) : undefined}
    >
      {actionHost && canSync ? createPortal(
        <Button disabled={readOnly || catalog?.syncAllowed === false || pending !== null || loading} onClick={() => void handleSync()} size="sm" type="button" variant="outline">
          <RefreshCw aria-hidden="true" />{pending === 'sync' ? '同步中…' : '同步墨攻镜像'}
        </Button>,
        actionHost,
      ) : null}
      {filterHost ? createPortal(
        <div className="grid w-full grid-cols-2 gap-2">
          <AdminSelectField ariaLabel="按镜像类型筛选" emptyOptionLabel="全部类型" onValueChange={setTypeFilter} options={imageTypes} value={typeFilter} />
          <AdminSelectField ariaLabel="按创建人筛选" emptyOptionLabel="全部创建人" onValueChange={setCreatorFilter} options={creatorOptions} value={creatorFilter} />
        </div>,
        filterHost,
      ) : null}
      {error && catalog ? <AdminNotice tone="error" className="mb-3">{error}</AdminNotice> : null}
      <AdminActionNotice message={syncNotice || null} onDismiss={() => setSyncNotice('')} />
      <AdminDataTable rangeDirectory columns={columns} label="墨攻镜像中心">
        {(visibleColumns, displayed) => {
          if (loading) return <TableLoadingState columnCount={visibleColumns.length} label="正在加载墨攻镜像" rowCount={5} />;
          if (!catalog) return <AdminDataTableState columns={visibleColumns} description={error} onRetry={() => setAttempt((value) => value + 1)} title="无法加载墨攻镜像" variant="error" />;
          if (!items.length) return <AdminDataTableState columns={visibleColumns} description={normalizedSearch || typeFilter || creatorFilter ? '请调整搜索词、镜像类型或创建人。' : '同步墨攻镜像后重试。'} title="没有匹配的墨攻镜像" variant="empty" />;
          return items.slice(pagination.startIndex, pagination.endIndex).map((item) => {
            const isCollected = item.type === 'docker' ? collectedContainerIds.has(item.id) : Boolean(item.imageId && collectedIds.has(item.imageId));
            const status = imageStatus(item, isCollected, Boolean(item.imageId && privateIds.has(item.imageId)), catalog.containersCollectable);
            const canCollect = status === '可收录' || status === '引用待核验';
            const type = item.type === 'docker' ? '容器' : item.type === 'vm' ? '虚拟机' : '其他';
            const [nameColumn, typeColumn, imageIdColumn, creatorColumn, actionColumn] = visibleColumns;
            return (
              <TableRow key={item.id}>
                <AdminDataTableCell column={nameColumn!}>
                  <ImageTableName name={item.name} summary={displayed.some(column => column.id === 'type') ? undefined : `${type} · ${item.creator || '—'}`}
                    details={{ 镜像类型: type, '阿里云镜像 ID': item.imageId || '—', 创建人: item.creator || '—', 状态: status }} />
                </AdminDataTableCell>
                <AdminDataTableCell column={typeColumn!}>{type}</AdminDataTableCell>
                <AdminDataTableCell className="font-mono text-xs text-muted-foreground" column={imageIdColumn!}>{item.imageId || '—'}</AdminDataTableCell>
                <AdminDataTableCell column={creatorColumn!}>{item.creator || '—'}</AdminDataTableCell>
                <AdminDataTableCell column={actionColumn!}>
                  {canCollectImages && (canCollect || status === '已收录') ? (
                    <Button aria-label={`${status === '已收录' ? '已收录' : '收录到平台'} ${item.name}`} disabled={readOnly || pending !== null || !canCollect}
                      onClick={() => void handleCollect(item)} size="sm" type="button" variant="outline" title={status === '引用待核验' ? status : undefined}>
                      {status === '已收录' ? '已收录' : '收录到平台'}
                    </Button>
                  ) : <span className="text-xs whitespace-normal text-muted-foreground">{status}</span>}
                </AdminDataTableCell>
              </TableRow>
            );
          });
        }}
      </AdminDataTable>
    </AdminPaginatedList>
  );
}
