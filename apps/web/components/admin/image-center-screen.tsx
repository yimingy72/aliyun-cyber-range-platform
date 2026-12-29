'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { Button } from '@/components/ui/button';
import { TableCell, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent } from '@/components/ui/tabs';
import { canUseRangePermission } from '@/lib/admin-modules';
import { cloudRegionLabel } from '@/lib/cloud-region-label';
import { startVisibilityPolling } from '@/lib/visibility-polling';
import { useAdminScreenCache } from '@/lib/admin-screen-cache';
import {
  fetchCloudAccountContexts,
  fetchCustomImageCatalogScope,
  fetchImageImportJobs,
  fetchPlatformContainerImages,
  fetchPlatformImageTags,
  fetchPlatformImages,
  fetchPublicImageCatalogScope,
} from '@/lib/admin-api';
import type {
  CloudAccountContext,
  ImageCatalogScopePayload,
  ImageImportJob,
  PlatformContainerImage,
  PlatformImageAsset,
  PlatformImageAssetListPayload,
  PlatformImageTag,
} from '@/lib/admin-types';
import { useAdminRouter } from './shared/admin-route-link';
import { ContentActivity } from './shared/content-activity';
import { WorkbenchResourceContext } from './shared/workbench-resource-context';
import { AdminNotice } from './shared/admin-notice';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { imageSourceIcons } from './shared/admin-workbench-icon';
import { AdminSelectField } from './shared/admin-select-field';
import { AdminDataTable, AdminDataTableRevalidationNotice, AdminDataTableState } from './shared/admin-data-table';
import { AdminListToolbar, AdminListViewTabs } from './shared/admin-list-toolbar';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { TableLoadingState } from './shared/table-loading-state';
import { deferAdminScreen } from './shared/defer-admin-screen';
import { AdminPaginationControls, getPagination, useAdminPageSize } from './admin-pagination';
import { ReadAdminRouteQuery, useAdminRouteIsActive, type AdminRouteQuery } from './admin-page-cache';
import { useAdminSession } from './use-admin-session';
import { cloudProviderLabel, useCloudWorkspace } from './cloud-workspace-provider';
import { OpenStackContainerImagesView } from './openstack-container-images-view';
import {
  ASSET_COLUMNS,
  CLOUD_IMAGE_COLUMNS,
  PLATFORM_COLUMNS,
  PUBLIC_IMAGE_COLUMNS,
  buildCollectedImageIdSet,
  canCreateInstanceFromAsset,
  formatImportStatus,
  getPlatformAssetCreator,
  matchesPlatformAssetSearch,
  matchesSnapshotSearch,
  normalizeKeyword,
  replacePlatformAsset,
  shouldShowImageImportJob,
  upsertPlatformAsset,
  type ActiveTab,
  type ImageCenterMineSnapshot,
  type TabErrorMap,
  type TabPageMap,
} from './image-center/image-center-helpers';
import { ImageCenterDialogs } from './image-center/image-center-dialogs';
import { ImageAssetRows, ImageContainerRows, ImageScopeRows } from './image-center/image-center-table-rows';
import { ImageCenterToolbarActions, ImageCenterToolbarControls } from './image-center/image-center-toolbar';
import { useImageUpload } from './image-center/use-image-upload';
import { useImageCenterActions } from './image-center/use-image-center-actions';

const PackedImageTasksDialog = dynamic(() => import('./packed-image-tasks-dialog').then((m) => m.PackedImageTasksDialog));
const AcrImageCatalogView = deferAdminScreen(() => import('./acr-image-catalog').then((m) => m.AcrImageCatalogView));

type ImageCenterScreenProps = { apiBaseUrl?: string };

export function ImageCenterScreen(props: ImageCenterScreenProps) {
  return <ReadAdminRouteQuery>{(query) => <ImageCenterScreenRoute {...props} query={query} />}</ReadAdminRouteQuery>;
}

function ImageCenterScreenRoute({ apiBaseUrl = 'http://localhost:3001', query }: ImageCenterScreenProps & { query: AdminRouteQuery }) {
  const current = useCloudWorkspace();
  const session = useAdminSession();
  const permissionScope = JSON.stringify([session.sessionGeneration ?? 0, session.profile]);
  const resourceScope = `${query.get('creator') === 'me' ? 'me' : ''}:${query.get('assetId') ?? ''}`;
  return <CloudImageCenterScreen key={`${current?.workspace?.id ?? 'legacy'}:${permissionScope}:${resourceScope}`} apiBaseUrl={apiBaseUrl} query={query} />;
}

const CloudImageCenterScreen = React.memo(function CloudImageCenterScreen({
  apiBaseUrl = 'http://localhost:3001',
  query,
}: ImageCenterScreenProps & { query: AdminRouteQuery }) {
  const router = useAdminRouter();
  const creator = query.get('creator') === 'me' ? ('me' as const) : undefined;
  const assetId = query.get('assetId')?.slice(0, 200) || undefined;
  const session = useAdminSession();
  const workspace = useCloudWorkspace()?.workspace;
  const permissionScope = JSON.stringify([session.profile, workspace?.id]);
  const resourceSuffix = `${creator ? ':created' : ''}${assetId ? `:id:${assetId}` : ''}:access:${permissionScope}`;
  const permCtx = { workspaceId: workspace?.id };
  const canReadImages = canUseRangePermission(session.profile, 'range.image.read', permCtx);
  const canReadPrivateImages = canReadImages && canUseRangePermission(session.profile, 'range.image.private.read', permCtx);
  const canWriteImages = canReadImages && canUseRangePermission(session.profile, 'range.image.write', permCtx);
  const canPublishImages = canReadImages && canUseRangePermission(session.profile, 'range.image.publish', permCtx);
  const canDeleteImages = canReadImages && canUseRangePermission(session.profile, 'range.image.delete', permCtx);
  const canManageCloud = session.isAdmin && canReadImages && canUseRangePermission(session.profile, 'platform.settings.manage', permCtx);
  const canCreateInstances =
    canReadImages &&
    canUseRangePermission(session.profile, 'range.instance.create', permCtx) &&
    canUseRangePermission(session.profile, 'range.instance.read', permCtx);
  const canUploadImages = canWriteImages && canReadPrivateImages;
  const hasImageActions = !workspace?.isReadOnly && (canWriteImages || canPublishImages || canDeleteImages || canManageCloud || (canCreateInstances && (!workspace || workspace.capabilities.provisioning)));
  const metadataKey = `image-center:metadata:access:${permissionScope}`;
  const needsLegacyCloudContexts = !workspace && (canManageCloud || session.profile?.rbacMode !== 'enforce');
  const provider = workspace?.provider ?? 'alibaba_cloud';
  const isOpenStack = provider === 'openstack';
  const hasSwiftObjectStorage = workspace?.capabilities?.objectStorage === true;
  const providerName = cloudProviderLabel(provider);
  const objectStorageName = isOpenStack ? 'Swift' : 'OSS';
  const isPageActive = useAdminRouteIsActive('/admin/image-center');

  const fetchImages = (token: string, view: 'platform' | 'mine') =>
    creator || assetId ? fetchPlatformImages(apiBaseUrl, token, view, { creator, assetId }) : fetchPlatformImages(apiBaseUrl, token, view);

  const [activeTab, setActiveTab] = useState<ActiveTab>(canReadPrivateImages && (creator || query.get('view') === 'mine') ? 'mine' : 'platform');
  const [showOpenStackContainers, setShowOpenStackContainers] = useState(false);
  const [openStackContainerActionHost, setOpenStackContainerActionHost] = useState<HTMLDivElement | null>(null);
  const [editingGlanceAsset, setEditingGlanceAsset] = useState<PlatformImageAsset | null>(null);
  const [imageExportsDialogOpen, setImageExportsDialogOpen] = useState(false);
  const [imageExportTargetAsset, setImageExportTargetAsset] = useState<PlatformImageAsset | null>(null);
  const [acrSelected, setAcrSelected] = useState(false);
  const [acrActionHost, setAcrActionHost] = useState<HTMLDivElement | null>(null);
  const showAcr = acrSelected && activeTab !== 'platform' && activeTab !== 'mine' && provider === 'alibaba_cloud' && canManageCloud;

  const screenCache = useAdminScreenCache();
  const invalidateAcrMatches = useCallback(() => {
    screenCache?.invalidate(apiBaseUrl, session.token, 'platform-container-images:');
  }, [apiBaseUrl, screenCache, session.token]);

  const cachedPlatform = screenCache?.read<PlatformImageAssetListPayload>(apiBaseUrl, session.token, `platform-images:platform${resourceSuffix}`);
  const cachedMine = screenCache?.read<ImageCenterMineSnapshot>(apiBaseUrl, session.token, `image-center:mine${resourceSuffix}`);
  const cachedCustom = screenCache?.read<ImageCatalogScopePayload>(apiBaseUrl, session.token, `image-center:custom${resourceSuffix}`);
  const cachedPublic = screenCache?.read<ImageCatalogScopePayload>(apiBaseUrl, session.token, `image-center:public${resourceSuffix}`);
  const cachedActiveTab = activeTab === 'platform' ? cachedPlatform : activeTab === 'mine' ? cachedMine : activeTab === 'custom' ? cachedCustom : cachedPublic;

  const [searchName, setSearchName] = useState('');
  const [packTasksOpen, setPackTasksOpen] = useState(false);
  const [platformAssets, setPlatformAssets] = useState<PlatformImageAsset[]>(() => cachedPlatform?.data.items ?? []);
  const [platformContainers, setPlatformContainers] = useState<PlatformContainerImage[]>([]);
  const [containersLoaded, setContainersLoaded] = useState(false);
  const [containerError, setContainerError] = useState('');
  const [containerAttempt, setContainerAttempt] = useState(0);
  const [myAssets, setMyAssets] = useState<PlatformImageAsset[]>(() => cachedMine?.data.assets ?? []);
  const [platformImageTags, setAvailablePlatformImageTags] = useState<PlatformImageTag[]>(
    () => screenCache?.read<PlatformImageTag[]>(apiBaseUrl, session.token, `${metadataKey}:tags`)?.data ?? [],
  );
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  const [platformTypeFilter, setPlatformTypeFilter] = useState('');
  const [platformCreatedByFilter, setPlatformCreatedByFilter] = useState('');
  const [platformTagFilter, setPlatformTagFilter] = useState('');
  const [myTagFilter, setMyTagFilter] = useState('');
  const [regionFilters, setRegionFilters] = useState<Partial<Record<ActiveTab, string>>>({});
  const [publicScope, setPublicScope] = useState<ImageCatalogScopePayload | null>(() => cachedPublic?.data ?? null);
  const [customScope, setCustomScope] = useState<ImageCatalogScopePayload | null>(() => cachedCustom?.data ?? null);
  const [loadedTabs, setLoadedTabs] = useState<Record<ActiveTab, boolean>>(() => ({
    platform: Boolean(cachedPlatform), mine: Boolean(cachedMine), custom: Boolean(cachedCustom), public: Boolean(cachedPublic),
  }));
  const [tabErrors, setTabErrors] = useState<TabErrorMap>({});
  const [revalidationErrors, setRevalidationErrors] = useState<TabErrorMap>({});
  const [actionErrorMessage, setActionErrorMessage] = useState('');
  const [metadataErrorMessage, setMetadataErrorMessage] = useState('');
  const [metadataAttempt, setMetadataAttempt] = useState(0);
  useEffect(() => { if (isPageActive) setActionErrorMessage(''); }, [isPageActive]);

  const [isLoading, setIsLoading] = useState(() => !cachedActiveTab);
  const [refreshingTabs, setRefreshingTabs] = useState<Record<ActiveTab, boolean>>({ platform: false, mine: false, custom: false, public: false });
  const [tableContentVersions, setTableContentVersions] = useState<Record<ActiveTab, number>>({ platform: 0, mine: 0, custom: 0, public: 0 });
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [pendingActionKeys, setPendingActionKeys] = useState<string[]>([]);
  const [tabPages, setTabPages] = useState<TabPageMap>({ platform: 1, mine: 1, custom: 1, public: 1 });
  const [cloudContexts, setCloudContexts] = useState<CloudAccountContext[]>(
    () => screenCache?.read<CloudAccountContext[]>(apiBaseUrl, session.token, `${metadataKey}:contexts`)?.data ?? [],
  );
  const [imageImportJobs, setImageImportJobs] = useState<ImageImportJob[]>(
    () => screenCache?.read<ImageImportJob[]>(apiBaseUrl, session.token, `${metadataKey}:jobs`)?.data ?? cachedMine?.data.jobs ?? [],
  );
  const [importJobsReady, setImportJobsReady] = useState(false);
  const canCheckImportStatus = !canReadPrivateImages || importJobsReady;

  const reqVersions = useRef({ platform: 0, mine: 0, tags: 0, jobs: 0, public: 0, custom: 0 });
  const loadedTabsRef = useRef(loadedTabs);
  const { pageSize, setPageSize } = useAdminPageSize();

  const beginAction = (key: string) => {
    screenCache?.invalidate(apiBaseUrl, session.token, 'image-center:');
    screenCache?.invalidate(apiBaseUrl, session.token, 'platform-images:');
    screenCache?.invalidate(apiBaseUrl, session.token, 'platform-container-images:');
    setPendingActionKeys((prev) => (prev.includes(key) ? prev : [...prev, key]));
  };
  const endAction = (key: string) => setPendingActionKeys((prev) => prev.filter((item) => item !== key));
  const clearTabError = (tab: ActiveTab) => setTabErrors((cur) => (cur[tab] ? (({ [tab]: _, ...rest }) => rest)(cur) : cur));
  const clearRevalidationError = (tab: ActiveTab) => setRevalidationErrors((cur) => (cur[tab] ? (({ [tab]: _, ...rest }) => rest)(cur) : cur));
  const markTabLoaded = (tab: ActiveTab) => {
    if (loadedTabsRef.current[tab]) return;
    loadedTabsRef.current = { ...loadedTabsRef.current, [tab]: true };
    setLoadedTabs((cur) => (cur[tab] ? cur : { ...cur, [tab]: true }));
  };
  const setTabRefreshing = (tab: ActiveTab, val: boolean) => setRefreshingTabs((cur) => (cur[tab] === val ? cur : { ...cur, [tab]: val }));
  const markTableUpdated = (tab: ActiveTab) => setTableContentVersions((cur) => ({ ...cur, [tab]: cur[tab] + 1 }));
  const reportTabLoadError = (tab: ActiveTab, error: unknown, fallback: string) => {
    const msg = error instanceof Error ? error.message : fallback;
    if (loadedTabsRef.current[tab]) setRevalidationErrors((cur) => ({ ...cur, [tab]: msg }));
    else setTabErrors((cur) => ({ ...cur, [tab]: msg }));
  };
  const setPage = (tab: ActiveTab, page: number) => setTabPages((prev) => ({ ...prev, [tab]: page }));
  const discardAssetListRequests = () => {
    reqVersions.current.platform += 1;
    reqVersions.current.mine += 1;
    screenCache?.invalidate(apiBaseUrl, session.token, 'platform-images:');
    screenCache?.invalidate(apiBaseUrl, session.token, 'image-center:mine');
  };
  const syncAssetAcrossViews = (nextAsset: PlatformImageAsset) => {
    if (!mountedRef.current) return;
    discardAssetListRequests();
    setPlatformAssets((prev) => (nextAsset.visibility === 'private' ? prev.filter((i) => i.id !== nextAsset.id) : upsertPlatformAsset(prev, nextAsset)));
    setMyAssets((prev) => {
      if (creator && nextAsset.ownerUserId !== session.profile?.id && nextAsset.visibility === 'private') return prev.filter((i) => i.id !== nextAsset.id);
      return prev.some((i) => i.id === nextAsset.id) ? replacePlatformAsset(prev, nextAsset) : prev;
    });
  };
  const removeAssetFromViews = (id: string) => {
    if (!mountedRef.current) return;
    discardAssetListRequests();
    setPlatformAssets((prev) => prev.filter((i) => i.id !== id));
    setMyAssets((prev) => prev.filter((i) => i.id !== id));
  };
  const canManageAsset = (asset: PlatformImageAsset) =>
    !workspace?.isReadOnly && asset.canManage !== false && (session.isAdmin || (creator ? asset.ownerUserId === session.profile?.id : activeTab === 'mine'));

  const handleCreateInstance = (asset: PlatformImageAsset) => {
    if (!canCreateInstances || workspace?.isReadOnly || (workspace && !workspace.capabilities.provisioning) || !canCreateInstanceFromAsset(asset)) return;
    router.push(`/admin/instances?${new URLSearchParams({ create: '1', platformImageAssetId: asset.id }).toString()}`);
  };

  const activeCloudContext = (workspace ? workspace.contexts : cloudContexts).find(
    (c) => c.provider === provider && c.status === 'ready' && (workspace ? c.id === workspace.activeCloudAccountContextId && c.cloudWorkspaceId === workspace.id : c.isActive),
  ) ?? null;
  const imageImportUnavailableMessage = workspace
    ? workspace.capabilities.imageImport ? null : '当前镜像导入暂不可用，请联系管理员核对配置。'
    : !activeCloudContext ? '请联系平台管理员在工作台的「基础配置」完成镜像导入配置。'
    : isOpenStack ? null
    : !activeCloudContext.imageImportBucket.trim() || activeCloudContext.bucketStatus === 'unconfigured'
      ? `镜像导入缺少 ${objectStorageName} 存储桶，请由平台管理员在工作台的「基础配置」填写桶名。`
      : activeCloudContext.bucketStatus !== 'ready'
        ? activeCloudContext.lastError?.trim() || '配置的镜像导入 Bucket 不可用，请检查名称、地域和权限。'
        : null;
  const canImportImages = canUploadImages && !workspace?.isReadOnly && (!workspace || workspace.capabilities.imageImport) && imageImportUnavailableMessage === null;

  const readImportJobs = (token: string, force = false) => {
    const load = async () => (await fetchImageImportJobs(apiBaseUrl, token)).items;
    return screenCache ? screenCache.load(apiBaseUrl, token, `${metadataKey}:jobs`, load, { force }) : load();
  };

  async function refreshMyAssets(token: string, isActive = () => true, options: { isRevalidation?: boolean; force?: boolean } = {}) {
    if (!canReadPrivateImages || !mountedRef.current) return false;
    const mineV = ++reqVersions.current.mine;
    const jobsV = ++reqVersions.current.jobs;
    if (options.isRevalidation) { clearRevalidationError('mine'); setTabRefreshing('mine', true); }
    try {
      const key = `image-center:mine${resourceSuffix}`;
      const cached = screenCache?.read<ImageCenterMineSnapshot>(apiBaseUrl, token, key);
      const load = async (): Promise<ImageCenterMineSnapshot> => {
        const [jobs, images] = await Promise.all([readImportJobs(token, options.force), fetchImages(token, 'mine')]);
        return { jobs, assets: images.items };
      };
      const snapshot = await (screenCache ? screenCache.load(apiBaseUrl, token, key, load, { force: options.force }) : load());
      if (!isActive() || reqVersions.current.mine !== mineV || reqVersions.current.jobs !== jobsV) return false;
      setImageImportJobs(snapshot.jobs);
      setImportJobsReady(true);
      setMyAssets(snapshot.assets);
      if (!cached?.isFresh || options.force) markTableUpdated('mine');
      markTabLoaded('mine');
      return true;
    } catch (error) {
      if (!isActive() || reqVersions.current.mine !== mineV || reqVersions.current.jobs !== jobsV) return false;
      reportTabLoadError('mine', error, '我的镜像刷新失败');
      return false;
    } finally {
      if (options.isRevalidation && isActive()) setTabRefreshing('mine', false);
    }
  }

  useEffect(() => {
    if (!isPageActive) return;
    if (!session.isReady || !session.token || !canReadImages) {
      setCloudContexts([]); setImageImportJobs([]); setImportJobsReady(false); setAvailablePlatformImageTags([]);
      return;
    }
    let active = true;
    const token = session.token;
    const jobsV = ++reqVersions.current.jobs;
    const tagsV = ++reqVersions.current.tags;
    setMetadataErrorMessage('');
    const showError = (err: unknown) => { if (active) setMetadataErrorMessage(err instanceof Error ? err.message : '镜像配置加载失败'); };
    const loadTags = async () => (await fetchPlatformImageTags(apiBaseUrl, token)).items;
    void (screenCache ? screenCache.load(apiBaseUrl, token, `${metadataKey}:tags`, loadTags) : loadTags())
      .then((items) => { if (active && reqVersions.current.tags === tagsV) setAvailablePlatformImageTags(items); })
      .catch(showError);
    if (canReadPrivateImages) {
      void readImportJobs(token)
        .then((jobs) => { if (active && reqVersions.current.jobs === jobsV) { setImageImportJobs(jobs); setImportJobsReady(true); } })
        .catch((err) => { if (active && reqVersions.current.jobs === jobsV) setImportJobsReady(false); showError(err); });
    }
    if (needsLegacyCloudContexts) {
      const loadCtx = () => fetchCloudAccountContexts(apiBaseUrl, token);
      void (screenCache ? screenCache.load(apiBaseUrl, token, `${metadataKey}:contexts`, loadCtx) : loadCtx())
        .then((items) => { if (active) setCloudContexts(items); })
        .catch(showError);
    }
    return () => { active = false; };
  }, [apiBaseUrl, isPageActive, screenCache, session.isReady, session.token, canReadImages, canReadPrivateImages, metadataKey, needsLegacyCloudContexts, metadataAttempt]);

  const hasImportingJobs = imageImportJobs.some((j) => j.status === 'importing');
  const hasCreatingImages = myAssets.some((a) => /^Creating\b/i.test(a.sourceSnapshotStatus?.trim() ?? ''));

  useEffect(() => {
    if (isOpenStack) { setPlatformContainers([]); setContainersLoaded(true); setContainerError(''); return; }
    if (!isPageActive || !session.token || !canReadImages || activeTab !== 'platform') return;
    let active = true;
    setContainerError('');
    const load = () => fetchPlatformContainerImages(apiBaseUrl, session.token!);
    const req = screenCache ? screenCache.load(apiBaseUrl, session.token, `platform-container-images:platform${resourceSuffix}`, load) : load();
    req.then((payload) => { if (active) { setPlatformContainers(payload.items); setContainersLoaded(true); } })
      .catch((err) => { if (active) setContainerError(err instanceof Error ? err.message : '容器镜像加载失败'); });
    return () => { active = false; };
  }, [activeTab, apiBaseUrl, isOpenStack, isPageActive, screenCache, session.token, canReadImages, resourceSuffix, containerAttempt]);

  useEffect(() => {
    if (!isPageActive || !session.token || !canReadPrivateImages || (!hasImportingJobs && !hasCreatingImages)) return;
    const token = session.token;
    let active = true;
    let busy = false;
    const run = async () => {
      if (busy) return;
      busy = true;
      await refreshMyAssets(token, () => active, { isRevalidation: true, force: true });
      busy = false;
    };
    void run();
    const stop = startVisibilityPolling({ intervalMs: 5_000, onPoll: run });
    return () => { active = false; stop(); };
  }, [apiBaseUrl, hasCreatingImages, hasImportingJobs, isPageActive, session.token]);

  useEffect(() => {
    if (!isPageActive || !session.isReady || showAcr || !canReadImages || (activeTab === 'mine' && !canReadPrivateImages) || ((activeTab === 'custom' || activeTab === 'public') && !canManageCloud)) return;
    if (!session.token) {
      setPlatformAssets([]); setPlatformContainers([]); setContainersLoaded(false); setMyAssets([]); setAvailablePlatformImageTags([]);
      setPlatformTypeFilter(''); setPlatformCreatedByFilter(''); setPlatformTagFilter(''); setPublicScope(null); setCustomScope(null);
      const reset = { platform: false, mine: false, custom: false, public: false };
      loadedTabsRef.current = reset; setLoadedTabs(reset); setTabErrors({}); setRevalidationErrors({});
      setRefreshingTabs({ platform: false, mine: false, custom: false, public: false });
      setTableContentVersions({ platform: 0, mine: 0, custom: 0, public: 0 }); setIsLoading(false);
      return;
    }
    const cacheKey = activeTab === 'platform' ? `platform-images:platform${resourceSuffix}` : `image-center:${activeTab}${resourceSuffix}`;
    const cached = screenCache?.read(apiBaseUrl, session.token, cacheKey);
    if (loadedTabs[activeTab] && (!screenCache || (cached?.isFresh && loadAttempt === 0))) { setIsLoading(false); return; }

    const pV = ++reqVersions.current.platform;
    const pubV = ++reqVersions.current.public;
    const cusV = ++reqVersions.current.custom;
    reqVersions.current.mine += 1;
    const token = session.token;
    let active = true;
    setIsLoading(!loadedTabs[activeTab]);
    clearTabError(activeTab);
    const isCurrent = () => active && (activeTab === 'platform' ? reqVersions.current.platform === pV : activeTab === 'custom' ? reqVersions.current.custom === cusV : activeTab === 'public' ? reqVersions.current.public === pubV : true);
    const force = loadAttempt > 0;
    const runCached = <T,>(load: () => Promise<T>) => (screenCache ? screenCache.load(apiBaseUrl, token, cacheKey, load, { force }) : load());

    const request =
      activeTab === 'platform'
        ? runCached(() => fetchImages(token, 'platform')).then((payload) => { if (active && reqVersions.current.platform === pV) { setPlatformAssets(payload.items); markTableUpdated('platform'); } })
        : activeTab === 'mine'
          ? refreshMyAssets(token, () => active, { force })
          : activeTab === 'custom'
            ? runCached(() => fetchCustomImageCatalogScope(apiBaseUrl, token)).then((scope) => { if (active && reqVersions.current.custom === cusV) { setCustomScope(scope); markTableUpdated('custom'); } })
            : runCached(() => fetchPublicImageCatalogScope(apiBaseUrl, token)).then((scope) => { if (active && reqVersions.current.public === pubV) { setPublicScope(scope); markTableUpdated('public'); } });

    request
      .then((didLoad) => { if (!isCurrent() || didLoad === false) return; markTabLoaded(activeTab); if (loadAttempt > 0) setLoadAttempt(0); })
      .catch((error) => { if (isCurrent()) reportTabLoadError(activeTab, error, '镜像中心加载失败'); })
      .finally(() => { if (active) setIsLoading(false); });
    return () => { active = false; };
  }, [activeTab, apiBaseUrl, isPageActive, loadAttempt, loadedTabs[activeTab], screenCache, session.isReady, session.token, showAcr, canReadImages, canReadPrivateImages, canManageCloud, resourceSuffix]);

  const upload = useImageUpload({
    apiBaseUrl, token: session.token, workspaceId: workspace?.id, provider, providerName, hasSwiftObjectStorage,
    activeCloudContext, canImportImages, imageImportUnavailableMessage, beginAction, endAction, setImageImportJobs,
    onImportComplete: () => { setActiveTab('mine'); if (session.token) void refreshMyAssets(session.token, () => true, { isRevalidation: true }); },
    onActionError: setActionErrorMessage,
  });

  const actions = useImageCenterActions({
    apiBaseUrl, token: session.token, isReadOnly: Boolean(workspace?.isReadOnly), canManageCloud, canWriteImages, canPublishImages, canDeleteImages,
    canManageAsset, mountedRef, reqVersions, pendingActionKeys, beginAction, endAction, setTabRefreshing, markTabLoaded, markTableUpdated, setActionErrorMessage,
    platformAssets, myAssets, setPlatformAssets, setMyAssets, setPlatformContainers, setPublicScope, setCustomScope, setAvailablePlatformImageTags,
    setPlatformTagFilter, setMyTagFilter, setLoadAttempt, syncAssetAcrossViews, removeAssetFromViews,
  });

  const platformCreators = useMemo(
    () => [...new Set([...platformAssets.map(getPlatformAssetCreator), ...platformContainers.map((a) => a.creator?.trim() || '—')])].sort((a, b) => a.localeCompare(b, 'zh-CN')),
    [platformAssets, platformContainers],
  );
  const showRegionFilter = !showAcr && (activeTab !== 'platform' || platformTypeFilter !== 'container');
  const regionFilter = showRegionFilter ? regionFilters[activeTab] ?? '' : '';
  const regionOptions = useMemo(() => {
    if (!showRegionFilter) return [];
    const imgs = activeTab === 'platform' ? platformAssets : activeTab === 'mine' ? myAssets : (activeTab === 'public' ? publicScope : customScope)?.snapshots ?? [];
    const ids = new Set(imgs.map((i) => i.regionId).filter(Boolean));
    if (regionFilter) ids.add(regionFilter);
    return Array.from(ids, (value) => ({ value, label: cloudRegionLabel(value) })).sort((a, b) => a.label.localeCompare(b.label, 'zh-CN') || a.value.localeCompare(b.value));
  }, [showRegionFilter, activeTab, platformAssets, myAssets, publicScope, customScope, regionFilter]);
  const regionControl = showRegionFilter && (
    <AdminSelectField
      ariaLabel="按镜像区域筛选"
      className={activeTab === 'platform' || activeTab === 'mine' ? 'w-full' : 'w-28 max-w-full'}
      emptyOptionLabel="全部区域"
      options={regionOptions}
      value={regionFilter}
      onValueChange={(value) => { setRegionFilters((prev) => ({ ...prev, [activeTab]: value })); setPage(activeTab, 1); }}
    />
  );

  const kw = normalizeKeyword(searchName);
  const filteredPlatformAssets = useMemo(() => (activeTab === 'platform' && platformTypeFilter !== 'container'
    ? platformAssets.filter((a) => matchesPlatformAssetSearch(a, kw) && (!regionFilter || a.regionId === regionFilter) && (!platformCreatedByFilter || getPlatformAssetCreator(a) === platformCreatedByFilter) && (!platformTagFilter || a.tags.some((t) => t.id === platformTagFilter))) : []),
    [activeTab, kw, platformAssets, platformCreatedByFilter, platformTagFilter, platformTypeFilter, regionFilter]);
  const filteredPlatformContainers = useMemo(() => (activeTab === 'platform' && platformTypeFilter !== 'vm' && !platformTagFilter && !regionFilter
    ? platformContainers.filter((a) => (!kw || a.displayName.toLowerCase().includes(kw)) && (!platformCreatedByFilter || (a.creator?.trim() || '—') === platformCreatedByFilter)) : []),
    [activeTab, kw, platformContainers, platformCreatedByFilter, platformTagFilter, platformTypeFilter, regionFilter]);
  const filteredMyAssets = useMemo(() => (activeTab === 'mine'
    ? myAssets.filter((a) => matchesPlatformAssetSearch(a, kw) && (!regionFilter || a.regionId === regionFilter) && (!myTagFilter || a.tags.some((t) => t.id === myTagFilter))) : []),
    [activeTab, kw, myAssets, myTagFilter, regionFilter]);
  const filteredCustomSnapshots = useMemo(() => (activeTab === 'custom' && !showAcr
    ? (customScope?.snapshots ?? []).filter((s) => (!regionFilter || s.regionId === regionFilter) && matchesSnapshotSearch(s, kw)) : []),
    [activeTab, customScope?.snapshots, kw, regionFilter, showAcr]);
  const filteredPublicSnapshots = useMemo(() => (activeTab === 'public'
    ? (publicScope?.snapshots ?? []).filter((s) => (!regionFilter || s.regionId === regionFilter) && matchesSnapshotSearch(s, kw)) : []),
    [activeTab, kw, publicScope?.snapshots, regionFilter]);

  const activeItemsCount = activeTab === 'platform' ? filteredPlatformAssets.length + filteredPlatformContainers.length : activeTab === 'mine' ? filteredMyAssets.length : activeTab === 'custom' ? filteredCustomSnapshots.length : filteredPublicSnapshots.length;
  useEffect(() => { setPage(activeTab, 1); }, [activeTab, myTagFilter, platformCreatedByFilter, platformTagFilter, platformTypeFilter, searchName]);
  const activePagination = getPagination(activeItemsCount, tabPages[activeTab], pageSize);

  const wantsVm = activeTab === 'platform' && platformTypeFilter !== 'container';
  const wantsContainers = activeTab === 'platform' && platformTypeFilter !== 'vm' && !platformTagFilter && !regionFilter;
  const vmPending = wantsVm && !loadedTabs.platform && !tabErrors.platform;
  const containersPending = wantsContainers && !containersLoaded && !containerError;
  const platformPending = vmPending || containersPending;
  const platformError = (wantsVm && tabErrors.platform) || (wantsContainers && containerError) || '';
  useEffect(() => { if (!platformPending && tabPages[activeTab] !== activePagination.page) setPage(activeTab, activePagination.page); }, [activePagination.page, activeTab, tabPages, platformPending]);

  const pagedPlatformAssets = filteredPlatformAssets.slice(activePagination.startIndex, activePagination.endIndex);
  const pagedPlatformContainers = filteredPlatformContainers.slice(Math.max(0, activePagination.startIndex - filteredPlatformAssets.length), Math.max(0, activePagination.endIndex - filteredPlatformAssets.length));
  const pagedMyAssets = filteredMyAssets.slice(activePagination.startIndex, activePagination.endIndex);
  const pagedCustomSnapshots = filteredCustomSnapshots.slice(activePagination.startIndex, activePagination.endIndex);
  const pagedPublicSnapshots = filteredPublicSnapshots.slice(activePagination.startIndex, activePagination.endIndex);

  const focusedAsset = useRef<string | null>(null);
  useEffect(() => {
    if (!assetId || focusedAsset.current === assetId) return;
    const row = document.querySelector<HTMLElement>('[data-home-resource-id]');
    if (row?.dataset.homeResourceId !== assetId) return;
    row.focus({ preventScroll: true }); row.scrollIntoView?.({ block: 'nearest' }); focusedAsset.current = assetId;
  }, [assetId, pagedMyAssets, pagedPlatformAssets]);

  const collectedImageIds = useMemo(() => buildCollectedImageIdSet(platformAssets), [platformAssets]);
  const visibleImageImportJobs = useMemo(() => {
    const myIds = new Set(myAssets.map((a) => a.id));
    return imageImportJobs.filter((j) => ((!creator && !assetId) || Boolean(j.platformImageAssetId && myIds.has(j.platformImageAssetId))) && shouldShowImageImportJob(j, myIds));
  }, [imageImportJobs, myAssets, creator, assetId]);
  const importingAssetIds = useMemo(() => new Set(
    imageImportJobs.filter((j) => j.status === 'importing').flatMap((j) => [j.platformImageAssetId, j.imageId && j.regionId ? `${j.regionId}:${j.imageId}` : null].filter((v): v is string => Boolean(v))),
  ), [imageImportJobs]);

  if (!session.isReady || !session.token) return null;

  const activeMainView = !session.isAdmin ? (activeTab === 'mine' ? 'mine' : 'platform') : activeTab === 'platform' || activeTab === 'mine' ? activeTab : 'cloud';
  const activeTabTitle = activeTab === 'platform' ? '平台镜像' : activeTab === 'mine' ? '我的镜像' : activeTab === 'custom' ? `${providerName}自定义镜像` : `${providerName}公共镜像`;
  const syncReport = activeTab === 'custom' ? customScope?.sync : activeTab === 'public' ? publicScope?.sync : undefined;
  const viewColumns = { platform: PLATFORM_COLUMNS, mine: ASSET_COLUMNS, custom: CLOUD_IMAGE_COLUMNS, public: PUBLIC_IMAGE_COLUMNS }[activeTab];
  const activeColumns = hasImageActions ? viewColumns : viewColumns.filter((c) => c.id !== 'actions');
  const activeTabError = activeTab === 'platform' ? (!activeItemsCount && !platformPending ? platformError : '') : tabErrors[activeTab] ?? '';
  const activeRevalidationError = revalidationErrors[activeTab] ?? '';
  const isActiveTabLoading = activeTab === 'platform' ? platformPending && !activeItemsCount : !loadedTabs[activeTab] && !activeTabError;
  const isRefreshing = refreshingTabs[activeTab] || (isLoading && loadedTabs[activeTab]);
  const hasActiveFilters = Boolean(searchName || regionFilter || (activeTab === 'platform' && (platformTypeFilter || platformCreatedByFilter || platformTagFilter)) || (activeTab === 'mine' && myTagFilter));
  const emptyState = hasActiveFilters
    ? { title: '没有匹配的镜像', description: regionFilter ? '可切换到全部区域，或调整其他筛选条件。' : '请调整搜索词或筛选条件。' }
    : activeTab === 'platform' ? { title: '当前没有平台镜像', description: '已发布的私有镜像和已收录的镜像会列在这里。' }
    : activeTab === 'mine' ? { title: '当前没有我的镜像', description: '本人导入和从实例打包的镜像会列在这里。' }
    : { title: '当前没有可展示的云镜像', description: '可以切换镜像来源查看其他镜像。' };

  const retryActiveTabLoad = () => {
    if (wantsContainers && containerError) { setContainerAttempt((v) => v + 1); if (!wantsVm || !tabErrors.platform) return; }
    clearTabError(activeTab); setLoadAttempt((c) => c + 1);
  };

  const isCloudView = activeMainView === 'cloud' && !showOpenStackContainers;
  const sourceView = showOpenStackContainers ? 'openstack-containers' : activeMainView;
  const sourceViews = creator && canReadPrivateImages
    ? [{ label: '我创建的镜像', value: 'mine', icon: imageSourceIcons.mine }]
    : [
        { label: '平台镜像', value: 'platform', icon: imageSourceIcons.platform },
        ...(canReadPrivateImages ? [{ label: '我的镜像', value: 'mine', icon: imageSourceIcons.mine }] : []),
        ...(isOpenStack ? [{ label: '容器镜像', value: 'openstack-containers', icon: imageSourceIcons.containers }] : []),
        ...(canManageCloud ? [{ label: '云上镜像来源', value: 'cloud', icon: imageSourceIcons.cloud }] : []),
      ];

  const harborUrl = (() => {
    const activeCtx = workspace?.contexts?.find((c) => c.id === workspace.activeCloudAccountContextId) ?? workspace?.contexts?.[0];
    const reg = activeCtx?.providerConfig?.containerRegistry;
    return reg?.url && reg.type !== 'oci_registry' ? reg.url : null;
  })();

  return (
    <Tabs
      className="admin-screen image-center-screen admin-pagination-screen gap-0 max-sm:[&_.admin-list-search]:w-full"
      value={sourceView}
      onValueChange={(view) => {
        if (view === 'openstack-containers' && isOpenStack) { setShowOpenStackContainers(true); return; }
        if (view === 'platform' || view === 'mine' || view === 'cloud') {
          setShowOpenStackContainers(false);
          if (view === 'cloud' && !canManageCloud) setActiveTab('platform');
          else if (view === 'cloud') setActiveTab((prev) => (prev === 'platform' || prev === 'mine' ? 'custom' : prev));
          else if (view === 'mine' && !canReadPrivateImages) return;
          else setActiveTab(view);
        }
      }}
    >
      <section data-workbench-directory="" className="admin-workbench-surface admin-pagination-surface">
        <AdminPageHeader
          title="镜像中心"
          filters={<AdminListViewTabs label="镜像来源" views={sourceViews} />}
          action={showOpenStackContainers ? null : (
            <div className="flex flex-wrap items-center gap-2">
              {isOpenStack && workspace?.capabilities?.imageExport !== false ? (
                <Button type="button" variant="outline" onClick={() => { setImageExportTargetAsset(null); setImageExportsDialogOpen(true); }}>下载导出任务</Button>
              ) : null}
              {canReadPrivateImages ? <Button type="button" variant="outline" onClick={() => setPackTasksOpen(true)}>镜像导出</Button> : null}
            </div>
          )}
        />
        <WorkbenchResourceContext />
        {isPageActive && canReadPrivateImages && packTasksOpen ? (
          <PackedImageTasksDialog key={`${session.profile?.id}:${workspace?.id}:${session.sessionGeneration ?? 0}`} apiBaseUrl={apiBaseUrl} token={session.token} open onOpenChange={setPackTasksOpen} canVerifyImages={canWriteImages} />
        ) : null}
        {isPageActive ? <AdminActionNotice message={upload.imageImportSuccessMessage || null} tone="info" onDismiss={() => upload.setImageImportSuccessMessage('')} /> : null}

        <AdminListToolbar
          compactViewAction
          filtersAtStart
          onSearchChange={setSearchName}
          searchLabel={showOpenStackContainers ? '筛选容器镜像' : showAcr ? '筛选 ACR 镜像' : '筛选镜像名'}
          searchPlaceholder={showOpenStackContainers ? '搜索镜像名、仓库或标签' : showAcr ? '搜索仓库、标签或地域' : '搜索镜像名、ID 或区域'}
          searchValue={searchName}
          searchControls={
            <ImageCenterToolbarControls
              showOpenStackContainers={showOpenStackContainers} isCloudView={isCloudView} isOpenStack={isOpenStack}
              activeTab={activeTab} provider={provider} providerName={providerName} showAcr={showAcr}
              showRegionFilter={showRegionFilter} regionControl={regionControl}
              platformTypeFilter={platformTypeFilter} platformCreatedByFilter={platformCreatedByFilter} platformTagFilter={platformTagFilter} myTagFilter={myTagFilter}
              platformCreators={platformCreators} platformImageTags={platformImageTags}
              onSelectCloudSource={(v) => { setAcrSelected(v === 'acr'); if (v === 'custom' || v === 'public') setActiveTab(v); }}
              onPlatformTypeChange={setPlatformTypeFilter}
              onPlatformCreatedByChange={(v) => { setPlatformCreatedByFilter(v); setPage('platform', 1); }}
              onPlatformTagChange={(v) => { setPlatformTagFilter(v); setPage('platform', 1); }}
              onMyTagChange={(v) => { setMyTagFilter(v); setPage('mine', 1); }}
            />
          }
          action={
            <ImageCenterToolbarActions
              isAdmin={session.isAdmin} showOpenStackContainers={showOpenStackContainers} showAcr={showAcr} activeTab={activeTab}
              canManageCloud={canManageCloud} canUploadImages={canUploadImages} canImportImages={canImportImages}
              isReadOnly={Boolean(workspace?.isReadOnly)} pendingActionKeys={pendingActionKeys} imageImportUnavailableMessage={imageImportUnavailableMessage}
              onOpenStackHostRef={setOpenStackContainerActionHost} onAcrHostRef={setAcrActionHost}
              onOpenTagManager={() => { actions.setTagManagerError(''); actions.setTagManagerOpen(true); }}
              onOpenImport={upload.openImportDialog}
              onSyncScope={(scope) => void actions.handleSyncScope(scope)}
            />
          }
        >
          <TabsContent className="admin-list-toolbar-panel flex min-h-0 flex-1 flex-col" value={sourceView}>
            {showOpenStackContainers ? (
              <OpenStackContainerImagesView
                apiBaseUrl={apiBaseUrl} token={session.token} isPageActive={isPageActive} search={searchName}
                actionHost={openStackContainerActionHost} readOnly={Boolean(workspace?.isReadOnly)}
                canWrite={canWriteImages} canDelete={canDeleteImages} canSync={canManageCloud} canManagePlatform={canManageCloud}
                currentUserId={session.profile?.id ?? null} workspaceHarborUrl={harborUrl} logout={session.logout}
              />
            ) : showAcr ? (
              <AcrImageCatalogView apiBaseUrl={apiBaseUrl} token={session.token} search={searchName} actionHost={acrActionHost} readOnly={Boolean(workspace?.isReadOnly)} logout={session.logout} onCatalogChanged={invalidateAcrMatches} />
            ) : (
              <AdminPaginatedList
                key={activeTab}
                className="mt-4"
                footer={!isActiveTabLoading && !platformPending && !activeTabError && activeItemsCount ? (
                  <AdminPaginationControls
                    navigationOnly={Boolean(platformError)} label={`${activeTabTitle} 分页`} pageSize={pageSize} pagination={activePagination}
                    onPageSelect={(p) => setPage(activeTab, p)}
                    onPageSizeChange={(n) => { setPageSize(n); setTabPages({ platform: 1, mine: 1, custom: 1, public: 1 }); }}
                  />
                ) : null}
              >
                <div className="space-y-4">
                  {activeTab === 'mine' && visibleImageImportJobs.length > 0 ? (
                    <div className="image-import-job-list" aria-live="polite">
                      {visibleImageImportJobs.slice(0, 3).map((job) => (
                        <div key={job.id} className={`image-import-job image-import-job--${job.status}`}>
                          <strong>{job.displayName}</strong>
                          <span>{job.status === 'available' && job.errorMessage ? '临时文件清理重试中' : formatImportStatus(job.status)}</span>
                          {job.errorMessage ? <AdminNotice tone="error">{job.errorMessage}</AdminNotice> : null}
                          {canUploadImages && job.status === 'failed' && !job.imageId ? (
                            <Button disabled={!canImportImages || pendingActionKeys.includes(`retry:image-import:${job.id}`)} onClick={() => void upload.handleRetryImageImport(job)} size="sm" type="button" variant="outline">重试导入</Button>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ) : null}
                  <div>
                    <AdminDataTable rangeDirectory columns={activeColumns} contentVersion={tableContentVersions[activeTab]} isRefreshing={isRefreshing} label={activeTabTitle}>
                      {(columns, visible) => {
                        const actionErrorRow = actionErrorMessage || metadataErrorMessage ? (
                          <TableRow className="hover:bg-transparent">
                            <TableCell className="px-3 py-3 text-sm text-destructive whitespace-normal" colSpan={columns.length}>
                              <AdminNotice tone="error" actions={!actionErrorMessage && metadataErrorMessage ? <Button size="sm" variant="outline" onClick={() => setMetadataAttempt((v) => v + 1)}>重试配置</Button> : undefined}>{actionErrorMessage || metadataErrorMessage}</AdminNotice>
                            </TableCell>
                          </TableRow>
                        ) : null;
                        const failedRegions = syncReport?.failedRegions ?? [];
                        const revalidationRow = failedRegions.length ? (
                          <TableRow><TableCell colSpan={columns.length}><AdminNotice tone="warning">已同步 {syncReport!.syncedRegions.length} 个区域。{failedRegions.map(cloudRegionLabel).join('、')} 读取失败，保留上次结果。</AdminNotice></TableCell></TableRow>
                        ) : activeRevalidationError ? (
                          <AdminDataTableRevalidationNotice columns={columns} description={activeRevalidationError} onRetry={activeTab === 'mine' ? () => { clearRevalidationError('mine'); if (session.token) void refreshMyAssets(session.token, () => true, { isRevalidation: true, force: true }); } : undefined} retryAriaLabel={activeTab === 'mine' ? '重试加载我的镜像' : undefined} />
                        ) : null;

                        if (activeTabError) return <AdminDataTableState columns={columns} description={activeTabError} onRetry={retryActiveTabLoad} title={`无法加载${activeTabTitle}`} variant="error" />;
                        if (isActiveTabLoading) return <TableLoadingState columnCount={columns.length} label={`正在加载${activeTabTitle}`} rowCount={5} />;
                        if (!activeItemsCount) return <>{revalidationRow}{actionErrorRow}<AdminDataTableState columns={columns} description={emptyState.description} title={emptyState.title} variant="empty" /></>;

                        const sharedAssetProps = {
                          columns, visible, creator, currentUserId: session.profile?.id, highlightedAssetId: assetId,
                          isAdmin: session.isAdmin, isOpenStack, isReadOnly: Boolean(workspace?.isReadOnly),
                          canProvision: !workspace || workspace.capabilities.provisioning,
                          canExportImage: workspace?.capabilities?.imageExport !== false,
                          canWriteImages, canPublishImages, canDeleteImages, canManageCloud, canCreateInstances, canCheckImportStatus,
                          pendingActionKeys, platformImageTags, importingAssetIds,
                          onCreateInstance: handleCreateInstance, onCreateTag: actions.createPlatformImageTagForAsset, onSaveTags: actions.savePlatformImageTags,
                          onPublish: (a: PlatformImageAsset) => actions.handleVisibility(a, true),
                          onUnpublish: (a: PlatformImageAsset) => actions.handleVisibility(a, false),
                          onRename: (a: PlatformImageAsset) => { if (!canWriteImages || !canManageAsset(a)) return; setActionErrorMessage(''); actions.setRenamingAsset(a); actions.setRenameDraft(a.displayName); },
                          onEditGlance: setEditingGlanceAsset,
                          onExportImage: (a: PlatformImageAsset) => { setImageExportTargetAsset(a); setImageExportsDialogOpen(true); },
                          onConfirm: actions.setConfirmState,
                        };

                        if (activeTab === 'platform') {
                          return (
                            <>
                              {revalidationRow}{actionErrorRow}
                              <ImageAssetRows items={pagedPlatformAssets} view="platform" {...sharedAssetProps} />
                              {!isOpenStack ? <ImageContainerRows items={pagedPlatformContainers} columns={columns} visible={visible} canManageCloud={canManageCloud} isReadOnly={Boolean(workspace?.isReadOnly)} pendingActionKeys={pendingActionKeys} onConfirm={actions.setConfirmState} /> : null}
                              {platformPending && <TableRow><TableCell colSpan={columns.length}><ContentActivity label={vmPending ? '正在加载虚拟机镜像' : '正在加载容器镜像'} /></TableCell></TableRow>}
                              {platformError && <TableRow><TableCell colSpan={columns.length}><AdminNotice tone="error" actions={<Button size="sm" variant="outline" onClick={retryActiveTabLoad}>重试加载</Button>}>{platformError}</AdminNotice></TableCell></TableRow>}
                            </>
                          );
                        }
                        if (activeTab === 'mine') return <>{revalidationRow}{actionErrorRow}<ImageAssetRows items={pagedMyAssets} view="mine" {...sharedAssetProps} /></>;
                        return (
                          <>
                            {revalidationRow}{actionErrorRow}
                            <ImageScopeRows
                              scope={activeTab}
                              snapshots={activeTab === 'custom' ? pagedCustomSnapshots : pagedPublicSnapshots}
                              columns={columns} visible={visible} collectedImageIds={collectedImageIds} imageImportJobs={imageImportJobs}
                              canManageCloud={canManageCloud} canWriteImages={canWriteImages} canDeleteImages={canDeleteImages}
                              isReadOnly={Boolean(workspace?.isReadOnly)} canCheckImportStatus={canCheckImportStatus} pendingActionKeys={pendingActionKeys}
                              onCollect={(snapshot) => actions.setCollectDraft({ snapshot, displayName: '', tagIds: [], error: '' })}
                              onDeleteCustom={(snapshot) => {
                                setActionErrorMessage('');
                                actions.setConfirmState({ type: 'delete-custom', snapshot, deleteOwnedSnapshots: Boolean(snapshot.ownedSnapshotCleanup && (snapshot.status === 'Deleted' || snapshot.ownedSnapshotCleanup.status === 'deleting')) });
                              }}
                            />
                          </>
                        );
                      }}
                    </AdminDataTable>
                  </div>
                </div>
              </AdminPaginatedList>
            )}
          </TabsContent>
        </AdminListToolbar>

        <ImageCenterDialogs
          isPageActive={isPageActive} apiBaseUrl={apiBaseUrl} token={session.token} provider={provider} providerName={providerName} objectStorageName={objectStorageName}
          canManageCloud={canManageCloud} canImportImages={canImportImages} pendingActionKeys={pendingActionKeys} actionErrorMessage={actionErrorMessage} platformImageTags={platformImageTags}
          collectDraft={actions.collectDraft} collectSubmitting={actions.collectSubmitting} onCollectDraftChange={actions.setCollectDraft} onCollectSubmit={() => void actions.handleCollectSnapshot()}
          tagManagerOpen={actions.tagManagerOpen} deletingTag={actions.deletingTag} tagManagerError={actions.tagManagerError}
          onSelectDeleteTag={(tag) => { actions.setTagManagerError(''); actions.setDeletingTag(tag); }}
          onCancelDeleteTag={() => { actions.setDeletingTag(null); actions.setTagManagerError(''); }}
          onConfirmDeleteTag={() => void actions.handleDeleteTag()}
          onCloseTagManager={() => { actions.setTagManagerOpen(false); actions.setDeletingTag(null); actions.setTagManagerError(''); }}
          imageImportDraft={upload.imageImportDraft} imageImportProgress={upload.imageImportProgress} imageImportProgressLabel={upload.imageImportProgressLabel} imageImportErrorMessage={upload.imageImportErrorMessage}
          onUpdateImportDraft={upload.updateImportDraft} onCloseImportDialog={upload.closeImportDialog} onSubmitImport={() => void upload.handleSubmitImageImport()}
          renamingAsset={actions.renamingAsset} renameDraft={actions.renameDraft} onRenameDraftChange={actions.setRenameDraft}
          onCloseRename={() => { actions.setRenamingAsset(null); actions.setRenameDraft(''); setActionErrorMessage(''); }}
          onSaveRename={actions.handleRenamePlatformAsset}
          confirmState={actions.confirmState} onConfirmStateChange={actions.setConfirmState}
          onUnpublishPlatform={(a) => actions.handleVisibility(a, false)}
          onRemovePlatform={actions.handleRemovePlatformAsset}
          onRemoveContainer={actions.handleRemoveContainerAsset}
          onDeleteCustom={actions.handleDeleteCustomSnapshot}
          editingGlanceAsset={editingGlanceAsset} onCloseGlance={() => setEditingGlanceAsset(null)}
          onSavedGlance={(u) => { syncAssetAcrossViews(u); upload.setImageImportSuccessMessage(`已更新“${u.displayName}”的 Glance 硬件属性。`); }}
          imageExportsDialogOpen={imageExportsDialogOpen} imageExportTargetAsset={imageExportTargetAsset}
          onCloseImageExports={() => { setImageExportsDialogOpen(false); setImageExportTargetAsset(null); }}
        />
      </section>
    </Tabs>
  );
});
