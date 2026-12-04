'use client';

import { X } from 'lucide-react';
import type { ReactNode, RefObject } from 'react';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { cn } from '@/lib/utils';
import { useOverlayFocus } from './use-overlay-focus';

type Props = {
  open: boolean;
  title: string;
  description?: string;
  pending?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  returnFocusId?: string;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
  footer?: ReactNode;
  compact?: boolean;
  closeLabel?: string;
};

export function AdminConfigSheet({ open, title, description, pending, initialFocusRef, returnFocusId, onOpenChange, children, footer, compact, closeLabel }: Props) {
  const focus = useOverlayFocus(initialFocusRef, returnFocusId);
  return <Sheet open={open} onOpenChange={next => { if (next || !pending) onOpenChange(next); }}>
    <SheetContent side="right" showCloseButton={false} {...focus}
      {...(!description ? { 'aria-describedby': undefined } : {})}
      className={cn('data-[side=right]:w-full', compact ? 'data-[side=right]:sm:max-w-[32rem]' : 'data-[side=right]:sm:max-w-[42rem]')}>
      <SheetHeader className="shrink-0 border-b border-border px-5 py-3">
        <div className="flex items-center justify-between gap-2">
          <SheetTitle>{title}</SheetTitle>
          <Button type="button" aria-label={closeLabel ?? `关闭${title}`} size="icon-sm" variant="ghost" disabled={pending} onClick={() => onOpenChange(false)}>
            <X aria-hidden="true" />
          </Button>
        </div>
        {description && <SheetDescription>{description}</SheetDescription>}
      </SheetHeader>
      <div className="min-h-0 flex-1 overflow-auto p-5">{children}</div>
      {footer && <SheetFooter className="shrink-0 flex-row justify-end border-t border-border px-5 py-3">{footer}</SheetFooter>}
    </SheetContent>
  </Sheet>;
}
