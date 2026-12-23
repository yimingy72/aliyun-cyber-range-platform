'use client';

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { createAdminNavigationGuard, type GuardNavigation } from '@/lib/admin-navigation-guard';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';

type LeaveIntent = { proceed: () => void | Promise<void>; cancel?: () => void; warning?: string };
let navigationGuard: ReturnType<typeof createAdminNavigationGuard> | null = null;
function installGuard() {
  navigationGuard ??= createAdminNavigationGuard(window as Window & { navigation?: GuardNavigation });
  return navigationGuard;
}

export function confirmAdminNavigation(proceed: () => void | Promise<void>) {
  if (navigationGuard) navigationGuard.confirmAction(proceed);
  else void proceed();
}

export function AdminNavigationBoundary({ children }: { children: ReactNode }) {
  useLayoutEffect(() => { installGuard(); }, []);
  return children;
}

export function useUnsavedChanges({ when, onClose, onDiscard, title = '放弃未保存的修改', pending = false }: {
  when: () => boolean; onClose: () => void; onDiscard?: () => void; title?: string; pending?: boolean;
}) {
  const blocking = useRef(when); blocking.current = when;
  const discardRef = useRef(onDiscard); discardRef.current = onDiscard;
  const [intent, setIntent] = useState<LeaveIntent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const allowedAnchor = useRef<HTMLAnchorElement | null>(null);
  const allowUnload = useRef(false);

  useEffect(() => installGuard().register({
    shouldBlock: () => blocking.current(),
    confirm: (proceed, cancel, warning) => { setError(null); setIntent({ proceed, cancel, warning }); },
  }), []);

  useEffect(() => {
    const unload = (event: BeforeUnloadEvent) => {
      if (!blocking.current() || allowUnload.current) return;
      event.preventDefault(); event.returnValue = '';
    };
    const followLink = (event: MouseEvent) => {
      if (!blocking.current() || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if (!(target instanceof HTMLAnchorElement) || target.target === '_blank' || target.hasAttribute('download')) return;
      if (allowedAnchor.current === target) { allowedAnchor.current = null; return; }
      if (target.href === window.location.href || target.getAttribute('href')?.startsWith('#')) return;
      event.preventDefault(); event.stopPropagation();
      setError(null);
      setIntent({ proceed: () => { allowedAnchor.current = target; target.click(); } });
    };
    window.addEventListener('beforeunload', unload);
    document.addEventListener('click', followLink, true);
    return () => { window.removeEventListener('beforeunload', unload); document.removeEventListener('click', followLink, true); };
  }, []);

  const cancel = () => { intent?.cancel?.(); setIntent(null); setError(null); };
  const confirm = async () => {
    if (!intent || pending || leaving) return;
    setLeaving(true); setError(null); allowUnload.current = true;
    try { discardRef.current?.(); await intent.proceed(); setIntent(null); }
    catch (failure) { setError(failure instanceof Error ? failure.message : '暂时无法离开，请重新选择目标页面。'); }
    finally {
      setLeaving(false);
      window.setTimeout(() => { allowUnload.current = false; allowedAnchor.current = null; }, 0);
    }
  };
  return {
    cancel,
    close: () => { if (blocking.current()) { setError(null); setIntent({ proceed: onClose }); } else onClose(); },
    confirmation: intent ? <AdminDialog open size="compact" title={title} pending={pending || leaving} onOpenChange={open => { if (!open) cancel(); }}
      footer={<><Button variant="outline" disabled={pending || leaving} onClick={cancel}>继续编辑</Button><Button variant="destructive" disabled={pending || leaving} onClick={() => void confirm()}>放弃修改并离开</Button></>}>
      <div className="grid gap-3"><p className="text-sm">未保存的修改将丢失。</p>{intent.warning ? <AdminNotice tone="warning">{intent.warning}</AdminNotice> : null}{error ? <AdminNotice tone="error">{error}</AdminNotice> : null}</div>
    </AdminDialog> : null,
  };
}
