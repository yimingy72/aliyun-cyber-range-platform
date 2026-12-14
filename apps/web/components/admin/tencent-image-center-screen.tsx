'use client';

import { useEffect, useRef, useState } from 'react';
import { fetchPlatformImages, fetchTencentCloudImages } from '@/lib/admin-api';
import { isUnauthorizedAdminError } from '@/lib/admin-screen';
import type { CloudWorkspaceView, PlatformImageAsset, TencentCloudImagesPayload } from '@/lib/admin-types';
import { cloudRegionLabel } from '@/lib/cloud-region-label';
import { Button } from '@/components/ui/button';
import { TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useAdminRouteIsActive } from './admin-page-cache';
import { useAdminSession } from './use-admin-session';
import { AdminListViewTabs } from './shared/admin-list-toolbar';
import { imageSourceIcons } from './shared/admin-workbench-icon';
import { AdminWorkbenchControls } from './shared/admin-workbench-controls';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminDataTable, AdminDataTableCell, AdminDataTableState, type AdminDataColumn } from './shared/admin-data-table';
import { ImageTableName, imageNameColumn } from './image-table-name';
import { TableLoadingState } from './shared/table-loading-state';
import { AdminPaginationControls, getPagination, useAdminPageSize } from './admin-pagination';
import { AdminPaginatedList } from './shared/admin-paginated-list';

const columns: readonly AdminDataColumn[] = [
  { ...imageNameColumn, id: 'displayName', width: '32%', minWidth: '10rem' },
  { id: 'imageId', label: '镜像 ID', priority: 'secondary', width: '24%', minWidth: '11rem' },
  { id: 'regionId', label: '区域', priority: 'secondary', width: '14%', minWidth: '6rem' },
  { id: 'platform', label: '系统', priority: 'tertiary', width: '18%', minWidth: '9rem' },
  { id: 'status', label: '状态', priority: 'primary', width: '12%', minWidth: '6rem' },
];

export function TencentImageCenterScreen({ apiBaseUrl, workspace }: { apiBaseUrl: string; workspace: CloudWorkspaceView }) {
  const session = useAdminSession();
  const isActive = useAdminRouteIsActive('/admin/image-center');
  const [view, setView] = useState<'platform' | 'mine' | 'cloud'>('platform');
  const [scope, setScope] = useState<'public' | 'custom'>('custom');
  const [images, setImages] = useState<TencentCloudImagesPayload | null>(null);
  const [assets, setAssets] = useState<PlatformImageAsset[]>([]);
  const [page, setPage] = useState(1);
  const { pageSize, setPageSize } = useAdminPageSize();
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const logoutRef = useRef(session.logout);
  logoutRef.current = session.logout;
  const context = workspace.contexts.find(item => item.id === workspace.activeCloudAccountContextId);
  const pagination = getPagination(view === 'cloud' ? images?.totalCount ?? 0 : assets.length, page, pageSize);

  useEffect(() => {
    if (!isActive || !session.token) return;
    let current = true;
    setIsLoading(true); setError(null); setImages(null); setAssets([]);
    if (view === 'cloud' && (!context || context.provider !== 'tencent_cloud' || context.accountUid !== workspace.accountUid || context.cloudWorkspaceId !== workspace.id)) {
      setError('当前账号尚未配置可用的腾讯云地域，请联系管理员。'); setIsLoading(false); return;
    }
    const request = view === 'cloud'
      ? fetchTencentCloudImages(apiBaseUrl, session.token, { cloudAccountContextId: context!.id, scope, offset: (page - 1) * pageSize, limit: pageSize }).then(result => {
        if (!current) return;
        if (result.provider !== 'tencent_cloud' || result.cloudAccountContextId !== context!.id || result.accountUid !== workspace.accountUid || result.regionId !== context!.regionId || result.zoneId !== context!.zoneId || result.scope !== scope || result.offset !== (page - 1) * pageSize || result.limit !== pageSize || !Number.isSafeInteger(result.totalCount) || result.totalCount < 0) throw new Error('镜像返回的账号或查询范围不一致，请刷新核对。');
        const lastPage = Math.max(1, Math.ceil(result.totalCount / pageSize));
        if (page > lastPage) { setPage(lastPage); return; }
        setImages(result);
      })
      : fetchPlatformImages(apiBaseUrl, session.token, view).then(result => { if (current) setAssets(result.items); });
    request.catch(failure => {
      if (!current) return;
      if (isUnauthorizedAdminError(failure)) logoutRef.current();
      else setError(failure instanceof Error ? failure.message : '镜像查询失败，请重试。');
    }).finally(() => { if (current) setIsLoading(false); });
    return () => { current = false; };
  }, [apiBaseUrl, isActive, session.token, workspace.id, workspace.accountUid, context, view, scope, page, pageSize, refresh]);

  if (!session.isReady || !session.token) return null;
  const rows = view === 'cloud' ? images?.items.map(item => ({ ...item, regionId: images.regionId })) ?? [] : assets.slice(pagination.startIndex, pagination.endIndex).map(asset => ({ displayName: asset.displayName, imageId: asset.imageId, regionId: asset.regionId, platform: null, status: asset.enabled ? '可用' : '已停用', isAvailable: asset.enabled }));

  const sourceViews = [
    { value: 'platform', label: '平台镜像', icon: imageSourceIcons.platform },
    { value: 'mine', label: '我的镜像', icon: imageSourceIcons.mine },
    ...(session.isAdmin ? [{ value: 'cloud', label: '云上镜像来源', icon: imageSourceIcons.cloud }] : []),
  ];
  const refreshAction = <Button disabled={isLoading} size="sm" variant="outline" onClick={() => setRefresh(value => value + 1)}>刷新镜像</Button>;
  const scopeTabs = view === 'cloud' ? <Tabs value={scope} onValueChange={value => { setScope(value as typeof scope); setPage(1); }}><TabsList variant="line" aria-label="云上镜像来源切换"><TabsTrigger value="custom">腾讯云自定义镜像</TabsTrigger><TabsTrigger value="public">腾讯云公共镜像</TabsTrigger></TabsList></Tabs> : null;
  return <Tabs className="admin-screen image-center-screen admin-pagination-screen gap-0" value={view} onValueChange={value => { setView(value as typeof view); setPage(1); }}>
    <section data-workbench-directory="" className="admin-workbench-surface admin-pagination-surface">
      <AdminPageHeader title="镜像中心" filters={<AdminListViewTabs label="镜像来源" views={sourceViews} />} action={refreshAction} />
      {scopeTabs && <AdminWorkbenchControls views={scopeTabs} />}
      <TabsContent className="admin-list-toolbar-panel flex min-h-0 flex-1 flex-col" value={view}>
        <AdminPaginatedList key={`${view}:${scope}`} footer={!isLoading && !error && pagination.totalItems ? <AdminPaginationControls label="腾讯云镜像分页" pageSize={pageSize} pagination={pagination} onPageSizeChange={value => { setPageSize(value); setPage(1); }} onPageSelect={setPage} /> : null}>
          <AdminDataTable rangeDirectory columns={columns} isRefreshing={isLoading} label="腾讯云镜像目录">
            {(all, displayed) => {
              if (isLoading) return <TableLoadingState columnCount={all.length} rowCount={3} label="正在查询腾讯云镜像" />;
              if (error) return <AdminDataTableState columns={all} title="镜像查询失败" description={error} variant="error" onRetry={() => setRefresh(value => value + 1)} />;
              if (!rows.length) return <AdminDataTableState columns={all} title="当前没有该类型镜像" description={view === 'cloud' ? '切换镜像类型或刷新查询。' : '当前账号尚未收录镜像。'} variant="empty" />;
              const [name, identifier, region, system, status] = all;
              return rows.map(image => {
                const regionName = cloudRegionLabel(image.regionId);
                const state = image.isAvailable ? '可用' : image.status;
                return <TableRow key={`${image.regionId}:${image.imageId}`}>
                  <AdminDataTableCell column={name!}>
                    <ImageTableName name={image.displayName} summary={displayed.includes(region!) ? undefined : `${regionName} · ${image.imageId}`}
                      details={{ '镜像 ID': image.imageId, 区域: regionName, 系统: image.platform || '—', 状态: state }} />
                  </AdminDataTableCell>
                  <AdminDataTableCell column={identifier!}>{image.imageId}</AdminDataTableCell>
                  <AdminDataTableCell column={region!}>{regionName}</AdminDataTableCell>
                  <AdminDataTableCell column={system!}>{image.platform || '—'}</AdminDataTableCell>
                  <AdminDataTableCell column={status!}>{state}</AdminDataTableCell>
                </TableRow>;
              });
            }}
          </AdminDataTable>
        </AdminPaginatedList>
      </TabsContent>
    </section>
  </Tabs>;
}
