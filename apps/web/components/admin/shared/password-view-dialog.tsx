'use client';

import type { ComponentProps } from 'react';
import { Button } from '@/components/ui/button';
import { AccountPasswordRecord } from '../account-password-record';
import { AdminDialog } from './admin-dialog';

export function PasswordViewDialog({
  open,
  title = '查看密码',
  returnFocusId,
  onClose,
  recordProps,
}: {
  open: boolean;
  title?: string;
  returnFocusId?: string;
  onClose: () => void;
  recordProps: Omit<ComponentProps<typeof AccountPasswordRecord>, 'automatic' | 'hideHeaderClose'>;
}) {
  if (!open) return null;
  return (
    <AdminDialog
      open
      size="standard"
      title={title}
      returnFocusId={returnFocusId}
      onOpenChange={(next) => { if (!next) onClose(); }}
      footer={<Button type="button" variant="outline" onClick={onClose}>关闭</Button>}
    >
      <AccountPasswordRecord automatic hideHeaderClose {...recordProps} />
    </AdminDialog>
  );
}
