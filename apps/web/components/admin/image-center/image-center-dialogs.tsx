'use client';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import type { CloudProvider, PlatformImageAsset, PlatformImageTag } from '@/lib/admin-types';
import { ImageRenameDialog } from '../resource-metadata-dialogs';
import { OpenStackGlancePropertiesDialog, OpenStackImageExportsDialog } from '../openstack-image-dialogs';
import { AdminConfirmationDialog, AdminDialog } from '../shared/admin-dialog';
import { AdminNotice } from '../shared/admin-notice';
import { AdminTextField } from '../shared/form-fields';
import { ImageImportDialog } from './image-import-dialog';
import { ImageTagManagerDialog } from './image-tag-controls';
import type { useImageCenterActions } from './use-image-center-actions';
import type { useImageUpload } from './use-image-upload';

type ImageCenterDialogsProps = {
  isPageActive: boolean; apiBaseUrl: string; token: string; provider: CloudProvider; providerName: string; objectStorageName: string;
  canManageCloud: boolean; canImportImages: boolean; pendingActionKeys: string[]; actionErrorMessage: string; platformImageTags: PlatformImageTag[];
  actions: ReturnType<typeof useImageCenterActions>;
  upload: ReturnType<typeof useImageUpload>;
  onClearActionError: () => void;
  editingGlanceAsset: PlatformImageAsset | null; onCloseGlance: () => void; onSavedGlance: (asset: PlatformImageAsset) => void;
  imageExportsDialogOpen: boolean; imageExportTargetAsset: PlatformImageAsset | null; onCloseImageExports: () => void;
};

export function ImageCenterDialogs(p: ImageCenterDialogsProps) {
  if (!p.isPageActive) return null;
  const { actions, upload, pendingActionKeys } = p;
  const { collectDraft, collectSubmitting, confirmState } = actions;
  const isOpenStack = p.provider === 'openstack';
  const closeConfirm = () => actions.setConfirmState(null);
  const simpleConfirm = confirmState?.type === 'unpublish-platform'
    ? {
        title: '回退为私有', confirmLabel: '确认回退为私有',
        description: `从平台列表移除“${confirmState.asset.displayName}”，仍保留在我的镜像。`,
        pendingKey: `unpublish:platform:${confirmState.asset.id}`,
        onConfirm: () => actions.handleVisibility(confirmState.asset, false),
      }
    : confirmState?.type === 'remove-platform'
      ? {
          title: confirmState.asset.sourceScope === 'public' ? '移除镜像收录' : '删除云镜像',
          confirmLabel: confirmState.asset.sourceScope === 'public' ? '确认移除' : '确认删除',
          description: confirmState.asset.sourceScope === 'public'
            ? `移除“${confirmState.asset.displayName}”的收录，不影响云端镜像。`
            : isOpenStack
              ? `删除“${confirmState.asset.displayName}”及关联快照，云端删除不可恢复。`
              : `删除“${confirmState.asset.displayName}”的云镜像及记录，删除不可恢复。`,
          pendingKey: `remove:platform:${confirmState.asset.id}`,
          onConfirm: () => actions.handleRemovePlatformAsset(confirmState.asset),
        }
      : confirmState?.type === 'remove-container'
        ? {
            title: '确认删除容器镜像', confirmLabel: '确认删除',
            description: `移出“${confirmState.asset.displayName}”收录，不删除原仓库镜像。`,
            pendingKey: `remove:container:${confirmState.asset.id}`,
            onConfirm: () => actions.handleRemoveContainerAsset(confirmState.asset),
          }
        : null;

  return (
    <>
      {collectDraft ? (
        <AdminDialog open title="收录到平台" size="compact" pending={pendingActionKeys.includes(`collect:${collectDraft.snapshot.id}`)}
          onOpenChange={(open) => { if (!open && !collectSubmitting) actions.setCollectDraft(null); }}
          footer={
            <>
              <Button disabled={collectSubmitting} onClick={() => actions.setCollectDraft(null)} type="button" variant="outline">取消</Button>
              <Button disabled={collectSubmitting} form="collect-platform-image-form" type="submit">{collectDraft.asset ? '保存标签' : '确认收录'}</Button>
            </>
          }>
          <form id="collect-platform-image-form" className="grid gap-4" onSubmit={(e) => { e.preventDefault(); void actions.handleCollectSnapshot(); }}>
            <p className="break-all text-xs text-muted-foreground">云端镜像：{collectDraft.snapshot.sourceImageName}<br />{collectDraft.snapshot.imageId}</p>
            <AdminTextField autoFocus id="collect-platform-image-name" label="平台镜像名" required placeholder="请输入平台镜像名"
              value={collectDraft.displayName} disabled={Boolean(collectDraft.asset) || collectSubmitting}
              onChange={(displayName) => actions.setCollectDraft({ ...collectDraft, displayName, error: '' })} />
            {p.platformImageTags.length > 0 ? (
              <fieldset disabled={collectSubmitting} className="grid gap-2">
                <legend className="mb-2 text-sm font-medium">已有标签（可选）</legend>
                <div className="grid max-h-48 gap-2 overflow-y-auto">
                  {p.platformImageTags.map((tag) => (
                    <label className="flex items-center gap-2 text-sm" key={tag.id}>
                      <Checkbox checked={collectDraft.tagIds.includes(tag.id)} onCheckedChange={(checked) => actions.setCollectDraft({
                        ...collectDraft, error: '',
                        tagIds: checked === true ? [...new Set([...collectDraft.tagIds, tag.id])] : collectDraft.tagIds.filter((id) => id !== tag.id),
                      })} />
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

      {actions.tagManagerOpen && p.canManageCloud ? (
        <ImageTagManagerDialog
          tags={p.platformImageTags} deletingTag={actions.deletingTag} errorMessage={actions.tagManagerError}
          pending={pendingActionKeys.includes('delete:platform-image-tag')}
          onSelectDelete={(tag) => { actions.setTagManagerError(''); actions.setDeletingTag(tag); }}
          onCancelDelete={() => { actions.setDeletingTag(null); actions.setTagManagerError(''); }}
          onConfirmDelete={() => void actions.handleDeleteTag()}
          onClose={() => { actions.setTagManagerOpen(false); actions.setDeletingTag(null); actions.setTagManagerError(''); }}
        />
      ) : null}

      {upload.imageImportDraft ? (
        <ImageImportDialog
          draft={upload.imageImportDraft} provider={p.provider} providerName={p.providerName} objectStorageName={p.objectStorageName}
          canImport={p.canImportImages} pending={pendingActionKeys.includes('create:image-import')}
          progress={upload.imageImportProgress} progressLabel={upload.imageImportProgressLabel} errorMessage={upload.imageImportErrorMessage}
          onUpdate={upload.updateImportDraft} onClose={upload.closeImportDialog} onSubmit={() => void upload.handleSubmitImageImport()}
        />
      ) : null}

      {actions.renamingAsset ? (
        <ImageRenameDialog
          name={actions.renameDraft} onChange={actions.setRenameDraft}
          returnFocusId={`platform-image-actions-${actions.renamingAsset.id}`}
          pending={pendingActionKeys.includes(`rename:platform:${actions.renamingAsset.id}`)}
          error={p.actionErrorMessage} onSave={actions.handleRenamePlatformAsset}
          onClose={() => { actions.setRenamingAsset(null); actions.setRenameDraft(''); p.onClearActionError(); }}
        />
      ) : null}

      {simpleConfirm ? (
        <AdminConfirmationDialog
          open title={simpleConfirm.title} confirmLabel={simpleConfirm.confirmLabel} description={simpleConfirm.description}
          pending={pendingActionKeys.includes(simpleConfirm.pendingKey)}
          onConfirm={simpleConfirm.onConfirm} onOpenChange={(open) => !open && closeConfirm()}
        />
      ) : null}

      {confirmState?.type === 'delete-custom' ? (() => {
        const isPending = pendingActionKeys.includes(`delete:custom:${confirmState.snapshot.id}`);
        const deleted = confirmState.snapshot.status === 'Deleted';
        return (
          <AdminDialog open pending={isPending} size="compact"
            title={deleted ? '回收所属快照' : `确认删除${p.providerName}自定义镜像`}
            description={`镜像：${confirmState.snapshot.sourceImageName}（${confirmState.snapshot.imageId}）。${deleted ? '云镜像已删除，快照需单独回收。' : '删除后不可恢复。'}`}
            onOpenChange={(open) => !open && closeConfirm()}
            footer={
              <>
                <Button disabled={isPending} type="button" variant="outline" onClick={closeConfirm}>取消</Button>
                <Button disabled={isPending} type="button" variant="destructive" onClick={() => actions.handleDeleteCustomSnapshot(confirmState.snapshot, confirmState.deleteOwnedSnapshots)}>
                  {confirmState.deleteOwnedSnapshots ? (deleted ? '确认回收快照' : '确认回收镜像及快照') : '确认删除'}
                </Button>
              </>
            }>
            <fieldset className="grid gap-3 text-sm" disabled={isPending}>
              <legend className="mb-2 font-medium">删除范围</legend>
              <RadioGroup aria-label="删除范围" disabled={isPending} name="custom-image-delete-scope"
                value={confirmState.deleteOwnedSnapshots ? 'snapshots' : 'image'}
                onValueChange={(value) => actions.setConfirmState({ ...confirmState, deleteOwnedSnapshots: value === 'snapshots' })}>
                {!deleted && confirmState.snapshot.ownedSnapshotCleanup?.status !== 'deleting' ? (
                  <label className="flex items-start gap-2">
                    <RadioGroupItem value="image" />
                    <span>仅删除镜像<span className="mt-1 block text-xs text-muted-foreground">保留关联快照，继续计费。</span></span>
                  </label>
                ) : null}
                {confirmState.snapshot.ownedSnapshotCleanup ? (
                  <label className="flex items-start gap-2">
                    <RadioGroupItem value="snapshots" />
                    <span>
                      {deleted ? '回收所属快照' : '同时清理所属快照'}
                      <span className="mt-1 block text-xs text-muted-foreground">
                        {confirmState.snapshot.ownedSnapshotCleanup.snapshotCount} 个待回收，回收后不可恢复。
                      </span>
                    </span>
                  </label>
                ) : <p className="text-xs text-muted-foreground">无关联打包快照可自动清理。</p>}
              </RadioGroup>
            </fieldset>
            {p.actionErrorMessage ? <AdminNotice tone="error" className="mt-3">{p.actionErrorMessage}</AdminNotice> : null}
          </AdminDialog>
        );
      })() : null}

      {p.editingGlanceAsset && isOpenStack ? (
        <OpenStackGlancePropertiesDialog apiBaseUrl={p.apiBaseUrl} token={p.token} asset={p.editingGlanceAsset} onClose={p.onCloseGlance} onSaved={p.onSavedGlance} />
      ) : null}

      {p.imageExportsDialogOpen && isOpenStack ? (
        <OpenStackImageExportsDialog apiBaseUrl={p.apiBaseUrl} token={p.token} open initialAsset={p.imageExportTargetAsset} onOpenChange={(open) => { if (!open) p.onCloseImageExports(); }} />
      ) : null}
    </>
  );
}
