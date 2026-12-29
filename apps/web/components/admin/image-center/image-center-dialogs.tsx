'use client';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import type { CloudProvider, ImageSnapshot, PlatformContainerImage, PlatformImageAsset, PlatformImageTag } from '@/lib/admin-types';
import { ImageRenameDialog } from '../resource-metadata-dialogs';
import { OpenStackGlancePropertiesDialog, OpenStackImageExportsDialog } from '../openstack-image-dialogs';
import { AdminConfirmationDialog, AdminDialog } from '../shared/admin-dialog';
import { AdminNotice } from '../shared/admin-notice';
import { ImageImportDialog } from './image-import-dialog';
import { ImageTagManagerDialog } from './image-tag-controls';
import type { CollectImageDraft, ImageCenterConfirmState, ImageImportDialogDraft } from './image-center-helpers';

export function ImageCenterDialogs({
  isPageActive,
  apiBaseUrl,
  token,
  provider,
  providerName,
  objectStorageName,
  canManageCloud,
  canImportImages,
  pendingActionKeys,
  actionErrorMessage,
  platformImageTags,
  collectDraft,
  collectSubmitting,
  onCollectDraftChange,
  onCollectSubmit,
  tagManagerOpen,
  deletingTag,
  tagManagerError,
  onSelectDeleteTag,
  onCancelDeleteTag,
  onConfirmDeleteTag,
  onCloseTagManager,
  imageImportDraft,
  imageImportProgress,
  imageImportProgressLabel,
  imageImportErrorMessage,
  onUpdateImportDraft,
  onCloseImportDialog,
  onSubmitImport,
  renamingAsset,
  renameDraft,
  onRenameDraftChange,
  onCloseRename,
  onSaveRename,
  confirmState,
  onConfirmStateChange,
  onUnpublishPlatform,
  onRemovePlatform,
  onRemoveContainer,
  onDeleteCustom,
  editingGlanceAsset,
  onCloseGlance,
  onSavedGlance,
  imageExportsDialogOpen,
  imageExportTargetAsset,
  onCloseImageExports,
}: {
  isPageActive: boolean;
  apiBaseUrl: string;
  token: string;
  provider: CloudProvider;
  providerName: string;
  objectStorageName: string;
  canManageCloud: boolean;
  canImportImages: boolean;
  pendingActionKeys: string[];
  actionErrorMessage: string;
  platformImageTags: PlatformImageTag[];
  collectDraft: CollectImageDraft | null;
  collectSubmitting: boolean;
  onCollectDraftChange: (next: CollectImageDraft | null) => void;
  onCollectSubmit: () => void;
  tagManagerOpen: boolean;
  deletingTag: PlatformImageTag | null;
  tagManagerError: string;
  onSelectDeleteTag: (tag: PlatformImageTag) => void;
  onCancelDeleteTag: () => void;
  onConfirmDeleteTag: () => void;
  onCloseTagManager: () => void;
  imageImportDraft: ImageImportDialogDraft | null;
  imageImportProgress: number | null;
  imageImportProgressLabel: string;
  imageImportErrorMessage: string;
  onUpdateImportDraft: (patch: Partial<ImageImportDialogDraft>) => void;
  onCloseImportDialog: () => void;
  onSubmitImport: () => void;
  renamingAsset: PlatformImageAsset | null;
  renameDraft: string;
  onRenameDraftChange: (value: string) => void;
  onCloseRename: () => void;
  onSaveRename: () => void;
  confirmState: ImageCenterConfirmState;
  onConfirmStateChange: (next: ImageCenterConfirmState) => void;
  onUnpublishPlatform: (asset: PlatformImageAsset) => void;
  onRemovePlatform: (asset: PlatformImageAsset) => void;
  onRemoveContainer: (asset: PlatformContainerImage) => void;
  onDeleteCustom: (snapshot: ImageSnapshot, deleteOwnedSnapshots: boolean) => void;
  editingGlanceAsset: PlatformImageAsset | null;
  onCloseGlance: () => void;
  onSavedGlance: (asset: PlatformImageAsset) => void;
  imageExportsDialogOpen: boolean;
  imageExportTargetAsset: PlatformImageAsset | null;
  onCloseImageExports: () => void;
}) {
  if (!isPageActive) return null;
  const isOpenStack = provider === 'openstack';
  const closeConfirm = () => onConfirmStateChange(null);

  return (
    <>
      {collectDraft ? (
        <AdminDialog
          open
          title="收录到平台"
          size="compact"
          pending={pendingActionKeys.includes(`collect:${collectDraft.snapshot.id}`)}
          onOpenChange={(open) => { if (!open && !collectSubmitting) onCollectDraftChange(null); }}
          footer={
            <>
              <Button disabled={collectSubmitting} onClick={() => onCollectDraftChange(null)} type="button" variant="outline">取消</Button>
              <Button disabled={collectSubmitting} form="collect-platform-image-form" type="submit">{collectDraft.asset ? '保存标签' : '确认收录'}</Button>
            </>
          }
        >
          <form id="collect-platform-image-form" className="grid gap-4" onSubmit={(e) => { e.preventDefault(); onCollectSubmit(); }}>
            <p className="break-all text-xs text-muted-foreground">云端镜像：{collectDraft.snapshot.sourceImageName}<br />{collectDraft.snapshot.imageId}</p>
            <div className="grid gap-1.5">
              <Label htmlFor="collect-platform-image-name">平台镜像名</Label>
              <Input
                autoFocus
                id="collect-platform-image-name"
                required
                value={collectDraft.displayName}
                disabled={Boolean(collectDraft.asset) || collectSubmitting}
                placeholder="请输入平台镜像名"
                onChange={(e) => onCollectDraftChange({ ...collectDraft, displayName: e.target.value, error: '' })}
              />
            </div>
            {platformImageTags.length > 0 ? (
              <fieldset disabled={collectSubmitting} className="grid gap-2">
                <legend className="mb-2 text-sm font-medium">已有标签（可选）</legend>
                <div className="grid max-h-48 gap-2 overflow-y-auto">
                  {platformImageTags.map((tag) => (
                    <label className="flex items-center gap-2 text-sm" key={tag.id}>
                      <Checkbox
                        checked={collectDraft.tagIds.includes(tag.id)}
                        onCheckedChange={(checked) => onCollectDraftChange({
                          ...collectDraft,
                          tagIds: checked === true ? [...new Set([...collectDraft.tagIds, tag.id])] : collectDraft.tagIds.filter((id) => id !== tag.id),
                          error: '',
                        })}
                      />
                      {tag.name}
                    </label>
                  ))}
                </div>
              </fieldset>
            ) : null}
            {collectDraft.error ? <AdminNotice tone="error">{collectDraft.error}</AdminNotice> : null}
          </form>
        </AdminDialog>
      ) : null}

      {tagManagerOpen && canManageCloud ? (
        <ImageTagManagerDialog
          tags={platformImageTags}
          deletingTag={deletingTag}
          errorMessage={tagManagerError}
          pending={pendingActionKeys.includes('delete:platform-image-tag')}
          onSelectDelete={onSelectDeleteTag}
          onCancelDelete={onCancelDeleteTag}
          onConfirmDelete={onConfirmDeleteTag}
          onClose={onCloseTagManager}
        />
      ) : null}

      {imageImportDraft ? (
        <ImageImportDialog
          draft={imageImportDraft}
          provider={provider}
          providerName={providerName}
          objectStorageName={objectStorageName}
          canImport={canImportImages}
          pending={pendingActionKeys.includes('create:image-import')}
          progress={imageImportProgress}
          progressLabel={imageImportProgressLabel}
          errorMessage={imageImportErrorMessage}
          onUpdate={onUpdateImportDraft}
          onClose={onCloseImportDialog}
          onSubmit={onSubmitImport}
        />
      ) : null}

      {renamingAsset ? (
        <ImageRenameDialog
          name={renameDraft}
          onChange={onRenameDraftChange}
          returnFocusId={`platform-image-actions-${renamingAsset.id}`}
          pending={pendingActionKeys.includes(`rename:platform:${renamingAsset.id}`)}
          error={actionErrorMessage}
          onClose={onCloseRename}
          onSave={onSaveRename}
        />
      ) : null}

      {confirmState?.type === 'unpublish-platform' ? (
        <AdminConfirmationDialog
          confirmLabel="确认回退为私有"
          description={`从平台列表移除“${confirmState.asset.displayName}”，仍保留在我的镜像。`}
          open
          pending={pendingActionKeys.includes(`unpublish:platform:${confirmState.asset.id}`)}
          title="回退为私有"
          onConfirm={() => onUnpublishPlatform(confirmState.asset)}
          onOpenChange={(open) => !open && closeConfirm()}
        />
      ) : null}

      {confirmState?.type === 'remove-platform' ? (
        <AdminConfirmationDialog
          confirmLabel={confirmState.asset.sourceScope === 'public' ? '确认移除' : '确认删除'}
          description={confirmState.asset.sourceScope === 'public'
            ? `移除“${confirmState.asset.displayName}”的收录，不影响云端镜像。`
            : isOpenStack
              ? `删除“${confirmState.asset.displayName}”及关联快照，云端删除不可恢复。`
              : `删除“${confirmState.asset.displayName}”的云镜像及记录，删除不可恢复。`}
          open
          pending={pendingActionKeys.includes(`remove:platform:${confirmState.asset.id}`)}
          title={confirmState.asset.sourceScope === 'public' ? '移除镜像收录' : '删除云镜像'}
          onConfirm={() => onRemovePlatform(confirmState.asset)}
          onOpenChange={(open) => !open && closeConfirm()}
        />
      ) : null}

      {confirmState?.type === 'remove-container' ? (
        <AdminConfirmationDialog
          confirmLabel="确认删除"
          description={`移出“${confirmState.asset.displayName}”收录，不删除原仓库镜像。`}
          open
          pending={pendingActionKeys.includes(`remove:container:${confirmState.asset.id}`)}
          title="确认删除容器镜像"
          onConfirm={() => onRemoveContainer(confirmState.asset)}
          onOpenChange={(open) => !open && closeConfirm()}
        />
      ) : null}

      {confirmState?.type === 'delete-custom' ? (
        <AdminDialog
          description={`镜像：${confirmState.snapshot.sourceImageName}（${confirmState.snapshot.imageId}）。${confirmState.snapshot.status === 'Deleted' ? '云镜像已删除，快照需单独回收。' : '删除后不可恢复。'}`}
          open
          pending={pendingActionKeys.includes(`delete:custom:${confirmState.snapshot.id}`)}
          size="compact"
          title={confirmState.snapshot.status === 'Deleted' ? '回收所属快照' : `确认删除${providerName}自定义镜像`}
          onOpenChange={(open) => !open && closeConfirm()}
          footer={
            <>
              <Button disabled={pendingActionKeys.includes(`delete:custom:${confirmState.snapshot.id}`)} type="button" variant="outline" onClick={closeConfirm}>取消</Button>
              <Button disabled={pendingActionKeys.includes(`delete:custom:${confirmState.snapshot.id}`)} type="button" variant="destructive" onClick={() => onDeleteCustom(confirmState.snapshot, confirmState.deleteOwnedSnapshots)}>
                {confirmState.deleteOwnedSnapshots ? (confirmState.snapshot.status === 'Deleted' ? '确认回收快照' : '确认回收镜像及快照') : '确认删除'}
              </Button>
            </>
          }
        >
          <fieldset className="grid gap-3 text-sm" disabled={pendingActionKeys.includes(`delete:custom:${confirmState.snapshot.id}`)}>
            <legend className="mb-2 font-medium">删除范围</legend>
            <RadioGroup
              aria-label="删除范围"
              disabled={pendingActionKeys.includes(`delete:custom:${confirmState.snapshot.id}`)}
              name="custom-image-delete-scope"
              value={confirmState.deleteOwnedSnapshots ? 'snapshots' : 'image'}
              onValueChange={(value) => onConfirmStateChange({ ...confirmState, deleteOwnedSnapshots: value === 'snapshots' })}
            >
              {confirmState.snapshot.status !== 'Deleted' && confirmState.snapshot.ownedSnapshotCleanup?.status !== 'deleting' ? (
                <label className="flex items-start gap-2">
                  <RadioGroupItem value="image" />
                  <span>仅删除镜像<span className="mt-1 block text-xs text-muted-foreground">保留关联快照，继续计费。</span></span>
                </label>
              ) : null}
              {confirmState.snapshot.ownedSnapshotCleanup ? (
                <label className="flex items-start gap-2">
                  <RadioGroupItem value="snapshots" />
                  <span>{confirmState.snapshot.status === 'Deleted' ? '回收所属快照' : '同时清理所属快照'}<span className="mt-1 block text-xs text-muted-foreground">{confirmState.snapshot.ownedSnapshotCleanup.snapshotCount} 个待回收，回收后不可恢复。</span></span>
                </label>
              ) : <p className="text-xs text-muted-foreground">无关联打包快照可自动清理。</p>}
            </RadioGroup>
          </fieldset>
          {actionErrorMessage ? <AdminNotice tone="error" className="mt-3">{actionErrorMessage}</AdminNotice> : null}
        </AdminDialog>
      ) : null}

      {editingGlanceAsset && isOpenStack ? (
        <OpenStackGlancePropertiesDialog apiBaseUrl={apiBaseUrl} token={token} asset={editingGlanceAsset} onClose={onCloseGlance} onSaved={onSavedGlance} />
      ) : null}

      {imageExportsDialogOpen && isOpenStack ? (
        <OpenStackImageExportsDialog apiBaseUrl={apiBaseUrl} token={token} open initialAsset={imageExportTargetAsset} onOpenChange={(open) => { if (!open) onCloseImageExports(); }} />
      ) : null}
    </>
  );
}
