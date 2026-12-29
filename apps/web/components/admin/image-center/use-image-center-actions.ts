'use client';

import { useRef, useState } from 'react';
import {
  collectPlatformImage,
  createPlatformImageTag,
  deleteCustomImageSnapshot,
  deleteOwnedPlatformImage,
  deletePlatformImageTag,
  publishPlatformImage,
  removePlatformContainerImage,
  removePlatformImage,
  renamePlatformImage,
  setPlatformImageTags,
  syncCustomImages,
  syncPublicImages,
  unpublishPlatformImage,
} from '@/lib/admin-api';
import { useAdminScreenCache } from '@/lib/admin-screen-cache';
import type { ImageCatalogScopePayload, ImageSnapshot, PlatformContainerImage, PlatformImageAsset, PlatformImageTag } from '@/lib/admin-types';
import { canCreateInstanceFromAsset, removeSnapshot, type ActiveTab, type CollectImageDraft, type ImageCenterConfirmState } from './image-center-helpers';

export function useImageCenterActions({
  apiBaseUrl,
  token,
  isReadOnly,
  canManageCloud,
  canWriteImages,
  canPublishImages,
  canDeleteImages,
  canManageAsset,
  mountedRef,
  reqVersions,
  pendingActionKeys,
  beginAction,
  endAction,
  setTabRefreshing,
  markTabLoaded,
  markTableUpdated,
  setActionErrorMessage,
  platformAssets,
  myAssets,
  setPlatformAssets,
  setMyAssets,
  setPlatformContainers,
  setPublicScope,
  setCustomScope,
  setAvailablePlatformImageTags,
  setPlatformTagFilter,
  setMyTagFilter,
  setLoadAttempt,
  syncAssetAcrossViews,
  removeAssetFromViews,
}: {
  apiBaseUrl: string;
  token: string | null;
  isReadOnly: boolean;
  canManageCloud: boolean;
  canWriteImages: boolean;
  canPublishImages: boolean;
  canDeleteImages: boolean;
  canManageAsset: (asset: PlatformImageAsset) => boolean;
  mountedRef: React.MutableRefObject<boolean>;
  reqVersions: React.MutableRefObject<{ platform: number; mine: number; tags: number; jobs: number; public: number; custom: number }>;
  pendingActionKeys: string[];
  beginAction: (key: string) => void;
  endAction: (key: string) => void;
  setTabRefreshing: (tab: ActiveTab, val: boolean) => void;
  markTabLoaded: (tab: ActiveTab) => void;
  markTableUpdated: (tab: ActiveTab) => void;
  setActionErrorMessage: (msg: string) => void;
  platformAssets: PlatformImageAsset[];
  myAssets: PlatformImageAsset[];
  setPlatformAssets: React.Dispatch<React.SetStateAction<PlatformImageAsset[]>>;
  setMyAssets: React.Dispatch<React.SetStateAction<PlatformImageAsset[]>>;
  setPlatformContainers: React.Dispatch<React.SetStateAction<PlatformContainerImage[]>>;
  setPublicScope: React.Dispatch<React.SetStateAction<ImageCatalogScopePayload | null>>;
  setCustomScope: React.Dispatch<React.SetStateAction<ImageCatalogScopePayload | null>>;
  setAvailablePlatformImageTags: React.Dispatch<React.SetStateAction<PlatformImageTag[]>>;
  setPlatformTagFilter: React.Dispatch<React.SetStateAction<string>>;
  setMyTagFilter: React.Dispatch<React.SetStateAction<string>>;
  setLoadAttempt: React.Dispatch<React.SetStateAction<number>>;
  syncAssetAcrossViews: (asset: PlatformImageAsset) => void;
  removeAssetFromViews: (id: string) => void;
}) {
  const screenCache = useAdminScreenCache();
  const [tagManagerOpen, setTagManagerOpen] = useState(false);
  const [deletingTag, setDeletingTag] = useState<PlatformImageTag | null>(null);
  const [tagManagerError, setTagManagerError] = useState('');
  const [renamingAsset, setRenamingAsset] = useState<PlatformImageAsset | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmState, setConfirmState] = useState<ImageCenterConfirmState>(null);
  const [collectDraft, setCollectDraft] = useState<CollectImageDraft | null>(null);
  const [collectSubmitting, setCollectSubmitting] = useState(false);
  const collectSubmittingRef = useRef(false);

  async function runAssetMutation(key: string, fn: () => Promise<void>, fallback: string) {
    try { setActionErrorMessage(''); beginAction(key); await fn(); }
    catch (error) { setActionErrorMessage(error instanceof Error ? error.message : fallback); }
    finally { endAction(key); }
  }

  async function handleSyncScope(scope: 'public' | 'custom') {
    if (!token || !canManageCloud || isReadOnly) return;
    const key = `sync:${scope}`;
    const v = ++reqVersions.current[scope];
    try {
      setActionErrorMessage(''); setTabRefreshing(scope, true); beginAction(key);
      const next = await (scope === 'public' ? syncPublicImages : syncCustomImages)(apiBaseUrl, token);
      if (reqVersions.current[scope] === v) {
        if (scope === 'public') setPublicScope(next); else setCustomScope(next);
        markTabLoaded(scope); markTableUpdated(scope);
      }
    } catch (error) {
      setActionErrorMessage(error instanceof Error ? error.message : scope === 'public' ? '公共镜像同步失败' : '自定义镜像同步失败');
    } finally { endAction(key); setTabRefreshing(scope, false); }
  }

  async function handleCollectSnapshot() {
    if (!token || !canManageCloud || !canWriteImages || isReadOnly || !collectDraft || collectSubmittingRef.current) return;
    const { snapshot, tagIds } = collectDraft;
    const displayName = collectDraft.displayName.trim();
    if (!displayName) { setCollectDraft({ ...collectDraft, error: '请填写平台镜像名。' }); return; }
    const key = `collect:${snapshot.id}`;
    collectSubmittingRef.current = true;
    setCollectSubmitting(true);
    try {
      setActionErrorMessage(''); beginAction(key);
      const received = collectDraft.asset ?? (await collectPlatformImage(apiBaseUrl, token, { snapshotId: snapshot.id, displayName }));
      if (!mountedRef.current) return;
      const asset = {
        ...received,
        sourceSnapshotAvailable: received.sourceSnapshotAvailable === undefined ? snapshot.isAvailable : received.sourceSnapshotAvailable,
        sourceSnapshotStatus: received.sourceSnapshotStatus === undefined ? snapshot.status : received.sourceSnapshotStatus,
      };
      setCollectDraft((cur) => (cur?.snapshot.id === snapshot.id ? { ...cur, asset, error: '' } : cur));
      syncAssetAcrossViews(asset);
      if (tagIds.length || collectDraft.asset) {
        const tagged = await setPlatformImageTags(apiBaseUrl, token, asset.id, tagIds);
        if (!mountedRef.current) return;
        syncAssetAcrossViews({ ...asset, ...tagged });
      }
      setCollectDraft(null);
    } catch (error) {
      if (!mountedRef.current) return;
      setCollectDraft((cur) => cur ? { ...cur, error: (cur.asset ? '镜像已收录，标签尚未保存；可重试保存标签。' : '') + (error instanceof Error ? error.message : '镜像收录失败') } : cur);
    } finally {
      collectSubmittingRef.current = false;
      if (mountedRef.current) { setCollectSubmitting(false); endAction(key); }
    }
  }

  async function createPlatformImageTagForAsset(name: string) {
    if (!token || !canManageCloud || isReadOnly) throw new Error('仅管理员可以新建镜像标签。');
    const key = 'create:platform-image-tag';
    try {
      setActionErrorMessage(''); beginAction(key);
      const tag = await createPlatformImageTag(apiBaseUrl, token, name);
      setAvailablePlatformImageTags((cur) => [...cur.filter((i) => i.id !== tag.id), tag].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')));
      return tag;
    } catch (error) { setActionErrorMessage(error instanceof Error ? error.message : '镜像标签创建失败'); throw error; }
    finally { endAction(key); }
  }

  async function handleDeleteTag() {
    if (!deletingTag || !token || !canManageCloud || isReadOnly || pendingActionKeys.includes('delete:platform-image-tag')) return;
    const tagId = deletingTag.id, key = 'delete:platform-image-tag';
    try {
      setTagManagerError(''); beginAction(key);
      await deletePlatformImageTag(apiBaseUrl, token, tagId);
      if (!mountedRef.current) return;
      reqVersions.current.tags += 1; reqVersions.current.platform += 1; reqVersions.current.mine += 1;
      screenCache?.invalidate(apiBaseUrl, token, 'image-center:');
      screenCache?.invalidate(apiBaseUrl, token, 'platform-images:');
      setAvailablePlatformImageTags((cur) => cur.filter((t) => t.id !== tagId));
      const strip = (items: PlatformImageAsset[]) => items.map((a) => ({ ...a, tags: a.tags.filter((t) => t.id !== tagId) }));
      setPlatformAssets(strip); setMyAssets(strip);
      setPlatformTagFilter((cur) => (cur === tagId ? '' : cur));
      setMyTagFilter((cur) => (cur === tagId ? '' : cur));
      setDeletingTag(null); setLoadAttempt((c) => c + 1);
    } catch (error) { if (mountedRef.current) setTagManagerError(error instanceof Error ? error.message : '镜像标签删除失败'); }
    finally { if (mountedRef.current) endAction(key); }
  }

  async function savePlatformImageTags(asset: PlatformImageAsset, tagIds: string[]) {
    if (!token || !canWriteImages || !canManageAsset(asset)) throw new Error('登录已失效。');
    const key = `tags:platform:${asset.id}`;
    try {
      setActionErrorMessage(''); beginAction(key);
      const next = await setPlatformImageTags(apiBaseUrl, token, asset.id, tagIds);
      if (mountedRef.current) syncAssetAcrossViews(next);
    } catch (error) { if (mountedRef.current) setActionErrorMessage(error instanceof Error ? error.message : '镜像标签保存失败'); throw error; }
    finally { if (mountedRef.current) endAction(key); }
  }

  const handleRenamePlatformAsset = () => {
    if (!renamingAsset || !token || !canWriteImages || !canManageAsset(renamingAsset)) return;
    const next = renameDraft.trim();
    if (!next) { setActionErrorMessage('请输入镜像名。'); return; }
    if (next === renamingAsset.displayName) { setRenamingAsset(null); setRenameDraft(''); return; }
    void runAssetMutation(`rename:platform:${renamingAsset.id}`, async () => {
      syncAssetAcrossViews(await renamePlatformImage(apiBaseUrl, token, renamingAsset.id, next));
      setRenamingAsset(null); setRenameDraft('');
    }, '平台镜像重命名失败');
  };

  const handleVisibility = (asset: PlatformImageAsset, publish: boolean) => {
    if (!token || !canPublishImages || !canManageAsset(asset) || asset.canChangeVisibility === false) return;
    if (publish && !canCreateInstanceFromAsset(asset)) return;
    void runAssetMutation(`${publish ? 'publish' : 'unpublish'}:platform:${asset.id}`, async () => {
      syncAssetAcrossViews(await (publish ? publishPlatformImage : unpublishPlatformImage)(apiBaseUrl, token, asset.id));
      if (!publish) setConfirmState(null);
    }, publish ? '镜像发布失败' : '镜像回退为私有失败');
  };

  const handleRemovePlatformAsset = (asset: PlatformImageAsset) => {
    if (!token || !canDeleteImages || !canManageAsset(asset)) return;
    void runAssetMutation(`remove:platform:${asset.id}`, async () => {
      if (asset.sourceScope === 'public') await removePlatformImage(apiBaseUrl, token, asset.id);
      else await deleteOwnedPlatformImage(apiBaseUrl, token, asset.id);
      removeAssetFromViews(asset.id); setConfirmState(null);
    }, '平台镜像删除失败');
  };

  const handleRemoveContainerAsset = (asset: PlatformContainerImage) => {
    if (!token || !canManageCloud || isReadOnly) return;
    void runAssetMutation(`remove:container:${asset.id}`, async () => {
      await removePlatformContainerImage(apiBaseUrl, token, asset.id);
      if (mountedRef.current) setPlatformContainers((cur) => cur.filter((i) => i.id !== asset.id));
      setConfirmState(null);
    }, '容器镜像删除失败');
  };

  const handleDeleteCustomSnapshot = (snapshot: ImageSnapshot, deleteOwnedSnapshots: boolean) => {
    if (!token || !canManageCloud || !canDeleteImages || isReadOnly) return;
    reqVersions.current.custom += 1;
    void runAssetMutation(`delete:custom:${snapshot.id}`, async () => {
      await deleteCustomImageSnapshot(apiBaseUrl, token, snapshot.id, { deleteOwnedSnapshots });
      if (!mountedRef.current) return;
      reqVersions.current.custom += 1;
      setCustomScope((prev) => {
        const without = removeSnapshot(prev, snapshot.id);
        if (!without || !prev || deleteOwnedSnapshots || !snapshot.ownedSnapshotCleanup) return without;
        return { ...without, snapshots: prev.snapshots.map((item) => (item.id === snapshot.id ? { ...item, status: 'Deleted', isAvailable: false } : item)) };
      });
      for (const a of [...platformAssets, ...myAssets]) if (a.sourceSnapshotId === snapshot.id) removeAssetFromViews(a.id);
      setConfirmState(null);
    }, '云上镜像删除失败');
  };

  return {
    tagManagerOpen, setTagManagerOpen, deletingTag, setDeletingTag, tagManagerError, setTagManagerError,
    renamingAsset, setRenamingAsset, renameDraft, setRenameDraft,
    confirmState, setConfirmState, collectDraft, setCollectDraft, collectSubmitting,
    handleSyncScope, handleCollectSnapshot, createPlatformImageTagForAsset, handleDeleteTag, savePlatformImageTags,
    handleRenamePlatformAsset, handleVisibility, handleRemovePlatformAsset, handleRemoveContainerAsset, handleDeleteCustomSnapshot,
  };
}
