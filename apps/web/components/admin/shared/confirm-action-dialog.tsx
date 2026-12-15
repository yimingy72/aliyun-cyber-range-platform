'use client';

import { AdminConfirmationDialog } from './admin-dialog';

interface ConfirmActionDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  returnFocusId?: string;
  pending: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}

export function ConfirmActionDialog({
  open,
  title,
  description,
  confirmLabel,
  returnFocusId,
  pending,
  onOpenChange,
  onConfirm,
}: ConfirmActionDialogProps) {
  return (
    <AdminConfirmationDialog
      confirmLabel={confirmLabel}
      description={description}
      open={open}
      pending={pending}
      returnFocusId={returnFocusId}
      title={title}
      onConfirm={onConfirm}
      onOpenChange={onOpenChange}
    />
  );
}
