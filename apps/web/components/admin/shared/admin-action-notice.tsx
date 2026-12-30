'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { overlayContainer } from '@/lib/overlay-container';
import { AdminNotice, type AdminNoticeTone } from './admin-notice';

export function AdminActionNotice({ message, onDismiss, tone = 'success', extra, autoHideMs = 5000 }: {
  message: string | null;
  onDismiss: () => void;
  tone?: AdminNoticeTone;
  extra?: ReactNode;
  autoHideMs?: number;
}) {
  const dismissRef = useRef(onDismiss);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [container, setContainer] = useState<Element | null>(null);
  dismissRef.current = onDismiss;

  useEffect(() => {
    if (!message) return;
    const syncContainer = () => setContainer(overlayContainer() ?? document.getElementById('admin-notice-stack') ?? document.body);
    syncContainer();
    document.addEventListener('fullscreenchange', syncContainer);
    return () => document.removeEventListener('fullscreenchange', syncContainer);
  }, [message]);

  useEffect(() => {
    if (!message) {
      setHovered(false);
      setFocused(false);
      return;
    }
    if (hovered || focused || tone === 'error' || tone === 'warning') return;
    const timer = window.setTimeout(() => dismissRef.current(), autoHideMs);
    return () => window.clearTimeout(timer);
  }, [autoHideMs, focused, hovered, message, tone]);

  if (!message || !container) return null;

  return createPortal(
    <AdminNotice
      className="admin-action-notice"
      tone={tone}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
      actions={<Button type="button" variant="ghost" size="icon-sm" aria-label="关闭操作提示" onClick={onDismiss}><X aria-hidden="true" /></Button>}
    >
      <span>{message}</span>
      {extra}
    </AdminNotice>,
    container,
  );
}
