'use client';

import { useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import type { PlatformImageAsset, PlatformImageTag } from '@/lib/admin-types';
import { AdminDialog } from '../shared/admin-dialog';
import { AdminNotice } from '../shared/admin-notice';
import { AsyncContentState } from '../shared/async-content-state';

export function ImageTagBadges({ tags }: { tags: PlatformImageTag[] }) {
  if (tags.length === 0) return <span className="text-muted-foreground">-</span>;
  return (
    <span className="flex min-w-0 items-center gap-1" title={tags.map((t) => t.name).join('、')}>
      <Badge className="min-w-0 shrink px-1" variant="outline">
        <span className="truncate">{tags[0]!.name}</span>
      </Badge>
      {tags.length > 1 && <span className="shrink-0 text-xs">+{tags.length - 1}</span>}
    </span>
  );
}

export function ImageTagsDropdown({
  asset,
  availableTags,
  compact,
  canCreateTags,
  canManage,
  onCreateTag,
  onSave,
}: {
  asset: PlatformImageAsset;
  availableTags: PlatformImageTag[];
  compact: boolean;
  canCreateTags: boolean;
  canManage: boolean;
  onCreateTag: (name: string) => Promise<PlatformImageTag>;
  onSave: (asset: PlatformImageAsset, tagIds: string[]) => Promise<void>;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>(asset.tags.map((t) => t.id));
  const [newTagName, setNewTagName] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const savingRef = useRef(false);
  const creatingRef = useRef(false);

  useEffect(() => {
    setSelectedTagIds(asset.tags.map((t) => t.id));
  }, [asset.id, asset.tags]);

  if (!canManage) return <ImageTagBadges tags={asset.tags} />;

  async function saveSelection(tagIds: string[]) {
    if (savingRef.current) return;
    savingRef.current = true;
    setSelectedTagIds(tagIds);
    try {
      setErrorMessage('');
      setIsSaving(true);
      await onSave(asset, tagIds);
    } catch (error) {
      setSelectedTagIds(asset.tags.map((t) => t.id));
      setErrorMessage(error instanceof Error ? error.message : '镜像标签保存失败');
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  }

  function toggleTag(tagId: string, checked: boolean) {
    if (creatingRef.current || savingRef.current) return;
    void saveSelection(checked ? [...new Set([...selectedTagIds, tagId])] : selectedTagIds.filter((id) => id !== tagId));
  }

  async function handleCreateTag() {
    if (creatingRef.current || savingRef.current) return;
    const name = newTagName.trim();
    if (!name) { setErrorMessage('请填写标签名称。'); return; }
    try {
      creatingRef.current = true;
      setErrorMessage('');
      setIsCreating(true);
      const tag = await onCreateTag(name);
      setNewTagName('');
      await saveSelection([...new Set([...selectedTagIds, tag.id])]);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : '镜像标签创建失败');
    } finally {
      creatingRef.current = false;
      setIsCreating(false);
    }
  }

  return (
    <DropdownMenu onOpenChange={setIsOpen} open={isOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          aria-label={`编辑标签 ${asset.displayName}`}
          aria-busy={isSaving || isCreating || undefined}
          className="h-7 max-w-full justify-between gap-2 px-2 text-left whitespace-nowrap"
          size="sm"
          type="button"
          variant="outline"
        >
          {compact ? '编辑标签' : <span className="min-w-0 flex-1 overflow-hidden"><ImageTagBadges tags={asset.tags} /></span>}
          <ChevronDown aria-hidden="true" className="shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <DropdownMenuLabel>设置标签</DropdownMenuLabel>
        <div className="max-h-44 overflow-y-auto py-1">
          {availableTags.length > 0 ? availableTags.map((tag) => (
            <DropdownMenuCheckboxItem
              checked={selectedTagIds.includes(tag.id)}
              disabled={isSaving || isCreating}
              key={tag.id}
              onCheckedChange={(checked) => toggleTag(tag.id, checked)}
              onSelect={(event) => event.preventDefault()}
            >
              <span className="min-w-0 break-all">{tag.name}</span>
            </DropdownMenuCheckboxItem>
          )) : <p className="px-2 py-1.5 text-sm text-muted-foreground">暂无可用标签。</p>}
        </div>
        {canCreateTags ? (
          <>
            <DropdownMenuSeparator />
            <div className="flex gap-2 p-2" onKeyDown={(event) => event.stopPropagation()}>
              <Input
                aria-label={`新标签名称 ${asset.displayName}`}
                disabled={isSaving || isCreating}
                maxLength={32}
                onChange={(event) => { setNewTagName(event.currentTarget.value); setErrorMessage(''); }}
                onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void handleCreateTag(); } }}
                placeholder="新建标签"
                value={newTagName}
              />
              <Button aria-label={`新建标签 ${asset.displayName}`} disabled={isSaving || isCreating} onClick={() => void handleCreateTag()} size="sm" type="button">新建</Button>
            </div>
          </>
        ) : null}
        {errorMessage ? <AdminNotice tone="error" className="m-1">{errorMessage}</AdminNotice> : null}
        <DropdownMenuSeparator />
        <p className="px-2 py-1.5 text-xs text-muted-foreground" role="status">{isSaving ? '正在保存标签…' : '选择后自动保存'}</p>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function ImageTagManagerDialog({
  tags,
  deletingTag,
  errorMessage,
  pending,
  onSelectDelete,
  onCancelDelete,
  onConfirmDelete,
  onClose,
}: {
  tags: PlatformImageTag[];
  deletingTag: PlatformImageTag | null;
  errorMessage: string;
  pending: boolean;
  onSelectDelete: (tag: PlatformImageTag) => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
  onClose: () => void;
}) {
  return (
    <AdminDialog
      open
      title={deletingTag ? '确认删除镜像标签' : '管理镜像标签'}
      description={deletingTag ? `删除标签“${deletingTag.name}”，不影响镜像本身。` : undefined}
      pending={pending}
      onOpenChange={(open) => { if (!open) onClose(); }}
      footer={deletingTag ? (
        <>
          <Button disabled={pending} onClick={onCancelDelete} type="button" variant="outline">取消</Button>
          <Button disabled={pending} onClick={onConfirmDelete} type="button" variant="destructive">确认删除标签</Button>
        </>
      ) : undefined}
    >
      {errorMessage ? <AdminNotice tone="error">{errorMessage}</AdminNotice> : null}
      {!deletingTag ? (
        <ul className="max-h-80 divide-y overflow-y-auto">
          {tags.map((tag) => (
            <li className="flex min-w-0 items-center justify-between gap-3 py-2" key={tag.id}>
              <span className="min-w-0 break-words">{tag.name}</span>
              <Button aria-label={`删除标签 ${tag.name}`} onClick={() => onSelectDelete(tag)} size="sm" type="button" variant="destructive">删除</Button>
            </li>
          ))}
          {tags.length === 0 ? <li><AsyncContentState variant="empty" title="暂无镜像标签" /></li> : null}
        </ul>
      ) : null}
    </AdminDialog>
  );
}
