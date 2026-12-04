'use client';

import { useRef } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RangeConfigSheet } from './range-config-sheet';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';

type SaveDialogProps = {
  pending: boolean;
  error?: string | null;
  onClose: () => void;
  onSave: () => void;
  returnFocusId?: string;
};

function SaveButtons({ pending, onClose, onSave }: SaveDialogProps) {
  return <>
    <Button disabled={pending} type="button" variant="outline" onClick={onClose}>取消编辑</Button>
    <Button disabled={pending} type="button" onClick={onSave}>保存信息</Button>
  </>;
}

export function TemplateMetadataDialog({ draft, onChange, ...props }: SaveDialogProps & {
  draft: { name: string; description: string };
  onChange: (draft: { name: string; description: string }) => void;
}) {
  const nameRef = useRef<HTMLInputElement>(null);
  return <RangeConfigSheet open pending={props.pending} title="编辑靶场" initialFocusRef={nameRef}
    returnFocusId={props.returnFocusId} footer={<SaveButtons {...props} />} onOpenChange={open => !open && props.onClose()}>
    <div className="grid gap-3">
      {props.error ? <AdminNotice tone="error">{props.error}</AdminNotice> : null}
      <div className="grid gap-1.5">
        <Label htmlFor="edit-template-name">靶场名</Label>
        <Input id="edit-template-name" ref={nameRef} value={draft.name} onChange={event => onChange({ ...draft, name: event.target.value })} />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="edit-template-description">靶场描述</Label>
        <Input id="edit-template-description" value={draft.description} onChange={event => onChange({ ...draft, description: event.target.value })} />
      </div>
    </div>
  </RangeConfigSheet>;
}

export function ImageRenameDialog({ name, onChange, ...props }: SaveDialogProps & { name: string; onChange: (name: string) => void }) {
  const nameRef = useRef<HTMLInputElement>(null);
  return <AdminDialog open pending={props.pending} title="编辑镜像名称" initialFocusRef={nameRef}
    returnFocusId={props.returnFocusId} footer={<SaveButtons {...props} />} onOpenChange={open => !open && props.onClose()}>
    <div className="grid gap-3">
      {props.error ? <AdminNotice tone="error">{props.error}</AdminNotice> : null}
      <div className="grid gap-1.5">
        <Label htmlFor="rename-platform-image">镜像名</Label>
        <Input id="rename-platform-image" aria-label="镜像名" ref={nameRef} value={name} onChange={event => onChange(event.target.value)} />
      </div>
    </div>
  </AdminDialog>;
}
