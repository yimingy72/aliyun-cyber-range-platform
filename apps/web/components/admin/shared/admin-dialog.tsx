'use client';

import type * as React from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { useOverlayFocus } from './use-overlay-focus';

export type AdminDialogSize = 'compact' | 'standard' | 'wide';

type AdminDialogProps = {
  open: boolean;
  title: string;
  titleBadge?: React.ReactNode;
  closeLabel?: string;
  headerActions?: React.ReactNode;
  className?: string;
  description?: string;
  size?: AdminDialogSize;
  pending?: boolean;
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  returnFocusId?: string;
  onEscapeKeyDown?: (event: KeyboardEvent) => void;
  onOpenChange: (open: boolean) => void;
  children?: React.ReactNode;
  footer?: React.ReactNode;
};

export function AdminDialog({
  open,
  title,
  titleBadge,
  closeLabel,
  headerActions,
  className,
  description,
  size = 'standard',
  pending = false,
  initialFocusRef,
  returnFocusId,
  onEscapeKeyDown,
  onOpenChange,
  children,
  footer,
}: AdminDialogProps) {
  const focus = useOverlayFocus(initialFocusRef, returnFocusId);
  const handleOpenChange = (nextOpen: boolean) => {
    if (pending && !nextOpen) {
      return;
    }

    onOpenChange(nextOpen);
  };

  const preventPendingClose = (event: Event) => {
    if (pending) {
      event.preventDefault();
    }
  };

  const handleEscapeKeyDown = (event: KeyboardEvent) => {
    if (pending) {
      event.preventDefault();
      return;
    }
    onEscapeKeyDown?.(event);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        className={cn('admin-dialog-content', `admin-dialog-size-${size}`, className)}
        closeButtonDisabled={pending}
        closeLabel={closeLabel}
        onEscapeKeyDown={handleEscapeKeyDown}
        onInteractOutside={preventPendingClose}
        {...focus}
        {...(!description ? { 'aria-describedby': undefined } : {})}
        onPointerDownOutside={preventPendingClose}
      >
        <DialogHeader className="admin-dialog-header">
          {headerActions ? <div className="flex min-w-0 items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2">
              <DialogTitle className="min-w-0 truncate" title={title}>{title}</DialogTitle>
              {titleBadge ? <span className="shrink-0">{titleBadge}</span> : null}
            </div>
            <div className="flex shrink-0 items-center gap-2">{headerActions}</div>
          </div> : titleBadge ? <div className="flex min-w-0 items-center gap-2">
            <DialogTitle className="min-w-0 truncate" title={title}>{title}</DialogTitle>
            <span className="shrink-0">{titleBadge}</span>
          </div> : <DialogTitle>{title}</DialogTitle>}
          {description ? <DialogDescription>{description}</DialogDescription> : null}
        </DialogHeader>
        {children ? <div className="admin-dialog-body">{children}</div> : null}
        {footer ? <DialogFooter className="admin-dialog-footer">{footer}</DialogFooter> : null}
      </DialogContent>
    </Dialog>
  );
}

type AdminConfirmationDialogProps = {
  open: boolean;
  title: string;
  description?: string;
  confirmLabel: string;
  cancelLabel?: string;
  returnFocusId?: string;
  pending: boolean;
  children?: React.ReactNode;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
};

export function AdminConfirmationDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel = '取消',
  returnFocusId,
  pending,
  children,
  onOpenChange,
  onConfirm,
}: AdminConfirmationDialogProps) {
  return (
    <AdminDialog
      description={description}
      footer={
        <>
          <Button disabled={pending} type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {cancelLabel}
          </Button>
          <Button disabled={pending} type="button" variant="destructive" onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </>
      }
      open={open}
      pending={pending}
      returnFocusId={returnFocusId}
      size="compact"
      title={title}
      onOpenChange={onOpenChange}
    >
      {children}
    </AdminDialog>
  );
}
