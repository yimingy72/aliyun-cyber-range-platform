'use client';

import { useRef, type RefObject } from 'react';

export function useOverlayFocus(initialFocus?: RefObject<HTMLElement | null>, returnFocusId?: string) {
  const opener = useRef<HTMLElement | null>(null);
  return {
    onOpenAutoFocus(event: Event) {
      const active = document.activeElement;
      opener.current = active instanceof HTMLElement && active !== document.body ? active : null;
      if (initialFocus?.current) {
        event.preventDefault();
        initialFocus.current.focus({ preventScroll: true });
      }
    },
    onCloseAutoFocus(event: Event) {
      const target = (returnFocusId && document.getElementById(returnFocusId)) || opener.current;
      if (!target?.isConnected || target.matches(':disabled, [aria-disabled="true"]')) return;
      const openDialogs = document.querySelectorAll('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]');
      const top = openDialogs.item(openDialogs.length - 1);
      if (top && !top.contains(target)) return;
      event.preventDefault();
      target.focus({ preventScroll: true });
    },
  };
}
