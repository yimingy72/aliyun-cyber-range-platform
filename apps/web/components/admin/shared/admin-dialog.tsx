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

export function AdminDialog(p: AdminDialogProps) {
  const { open, title, titleBadge, headerActions, className, description, size = 'standard', pending = false, children, footer } = p;
  const focus = useOverlayFocus(p.initialFocusRef, p.returnFocusId);
  const preventPending = (event: Event) => { if (pending) event.preventDefault(); };
  const titleNode = titleBadge ? (
    <div className="flex min-w-0 items-center gap-2">
      <DialogTitle className="min-w-0 truncate" title={title}>{title}</DialogTitle>
      <span className="shrink-0">{titleBadge}</span>
    </div>
  ) : headerActions ? (
    <DialogTitle className="min-w-0 truncate" title={title}>{title}</DialogTitle>
  ) : (
    <DialogTitle>{title}</DialogTitle>
  );

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!pending || next) p.onOpenChange(next); }}>
      <DialogContent
        className={cn('admin-dialog-content', `admin-dialog-size-${size}`, className)}
        closeButtonDisabled={pending}
        closeLabel={p.closeLabel}
        onEscapeKeyDown={(event) => { if (pending) event.preventDefault(); else p.onEscapeKeyDown?.(event); }}
        onInteractOutside={preventPending}
        onPointerDownOutside={preventPending}
        {...focus}
        {...(!description ? { 'aria-describedby': undefined } : {})}
      >
        <DialogHeader className="admin-dialog-header">
          {headerActions ? (
            <div className="flex min-w-0 items-center justify-between gap-3">
              {titleNode}
              <div className="flex shrink-0 items-center gap-2">{headerActions}</div>
            </div>
          ) : titleNode}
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

export function AdminConfirmationDialog(p: AdminConfirmationDialogProps) {
  return (
    <AdminDialog
      open={p.open}
      size="compact"
      title={p.title}
      description={p.description}
      pending={p.pending}
      returnFocusId={p.returnFocusId}
      onOpenChange={p.onOpenChange}
      footer={
        <>
          <Button disabled={p.pending} type="button" variant="outline" onClick={() => p.onOpenChange(false)}>
            {p.cancelLabel ?? '取消'}
          </Button>
          <Button disabled={p.pending} type="button" variant="destructive" onClick={p.onConfirm}>
            {p.confirmLabel}
          </Button>
        </>
      }
    >
      {p.children}
    </AdminDialog>
  );
}
