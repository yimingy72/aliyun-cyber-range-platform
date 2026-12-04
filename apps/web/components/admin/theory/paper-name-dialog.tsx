'use client';

import { useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { AdminDialog } from '../shared/admin-dialog';
import { AdminFormField } from '../shared/admin-form-field';

export function PaperNameDialog({ onConfirm, onCancel }: {
  onConfirm: (title: string) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const formId = useId();
  const inputId = useId();
  const title = name.trim();

  return <AdminDialog
    open
    size="compact"
    title="创建试卷"
    initialFocusRef={input}
    onOpenChange={open => { if (!open) onCancel(); }}
    footer={<>
      <Button type="button" variant="outline" onClick={onCancel}>取消</Button>
      <Button type="submit" form={formId} disabled={!title}>开始组卷</Button>
    </>}
  >
    <form id={formId} onSubmit={event => {
      event.preventDefault();
      if (title) onConfirm(title);
    }}>
      <AdminFormField htmlFor={inputId} label="试卷名称" required>
        <Input id={inputId} ref={input} value={name} maxLength={160} required autoComplete="off"
          onChange={event => setName(event.currentTarget.value)} />
      </AdminFormField>
    </form>
  </AdminDialog>;
}
