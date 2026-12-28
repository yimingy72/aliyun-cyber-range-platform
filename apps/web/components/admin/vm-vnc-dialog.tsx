'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, ExternalLink, Keyboard, Loader2, Maximize2, Minimize2, RefreshCw, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { resolveAllowedVncEmbedUrl } from '@/lib/admin-api';
import { AdminDialog } from './shared/admin-dialog';
import './vm-vnc-dialog.css';

const VNC_ENHANCE_STYLE_ATTR = 'data-platform-vnc-enhance';

/**
 * Ensures same-origin OpenStack `/vnc-proxy/...` noVNC URLs enable native viewport scaling
 * (`scale=true`) without mutating existing query parameters or cross-origin cloud consoles.
 */
export function applyVncEmbedScalingParams(resolvedUrl: string): string {
  try {
    const parsed = new URL(resolvedUrl);
    if (!parsed.pathname.startsWith('/vnc-proxy/')) {
      return resolvedUrl;
    }
    if (
      typeof window !== 'undefined' &&
      /^https?:\/\//i.test(window.location?.origin ?? '') &&
      parsed.origin !== window.location.origin
    ) {
      return resolvedUrl;
    }
    const hasScaleParam = Array.from(parsed.searchParams.keys()).some(
      (key) => key.toLowerCase() === 'scale',
    );
    if (hasScaleParam) {
      return resolvedUrl;
    }
    parsed.search = parsed.search ? `${parsed.search}&scale=true` : '?scale=true';
    return parsed.toString();
  } catch {
    return resolvedUrl;
  }
}

function notifySameOriginIframeResize(iframe: HTMLIFrameElement | null) {
  if (!iframe) return;
  try {
    const win = iframe.contentWindow;
    if (!win) return;
    const EventCtor = (win as Window & { Event?: typeof Event }).Event ?? Event;
    win.dispatchEvent(new EventCtor('resize'));
  } catch {
    // Cross-origin iframe cannot be accessed; ignore safely.
  }
}

function focusVncIframe(iframe: HTMLIFrameElement | null) {
  if (!iframe) return;
  try {
    iframe.focus();
  } catch {
    // Ignore focus denial.
  }
  try {
    const win = iframe.contentWindow;
    win?.focus?.();
    const doc = iframe.contentDocument;
    const canvas = doc?.querySelector<HTMLElement>(
      '#screen canvas, #noVNC_screen canvas, #noVNC_canvas, canvas',
    );
    if (canvas && typeof canvas.focus === 'function') {
      canvas.focus();
    }
  } catch {
    // Cross-origin iframe cannot be accessed; ignore safely.
  }
}

function enhanceSameOriginVncIframe(iframe: HTMLIFrameElement): { hasCtrlAltDel: boolean } {
  try {
    const doc = iframe.contentDocument;
    const win = iframe.contentWindow;
    if (!doc || !win) {
      return { hasCtrlAltDel: false };
    }

    const ctrlAltDelBtn = doc.getElementById('sendCtrlAltDelButton');
    const topBar = doc.getElementById('top_bar');
    const hasCtrlAltDel = Boolean(ctrlAltDelBtn);
    const hideTopBar = Boolean(topBar && ctrlAltDelBtn);

    const styleHost = doc.head ?? doc.documentElement;
    if (styleHost) {
      let styleEl = doc.querySelector<HTMLStyleElement>(`style[${VNC_ENHANCE_STYLE_ATTR}]`);
      if (!styleEl) {
        styleEl = doc.createElement('style');
        styleEl.setAttribute(VNC_ENHANCE_STYLE_ATTR, 'true');
        styleHost.appendChild(styleEl);
      }
      styleEl.textContent = [
        'html, body {',
        '  margin: 0 !important;',
        '  padding: 0 !important;',
        '  width: 100% !important;',
        '  height: 100% !important;',
        '  overflow: hidden !important;',
        '  background: #0d1117 !important;',
        '}',
        'body {',
        '  display: flex !important;',
        '  flex-direction: column !important;',
        '}',
        hideTopBar ? '#top_bar { display: none !important; }' : '',
        '#screen, #noVNC_screen, #noVNC_container {',
        '  flex: 1 1 auto !important;',
        '  width: 100% !important;',
        '  height: 100% !important;',
        '  min-height: 0 !important;',
        '  margin: 0 !important;',
        '  padding: 0 !important;',
        '  overflow: hidden !important;',
        '  display: flex !important;',
        '  align-items: center !important;',
        '  justify-content: center !important;',
        '  background: #0d1117 !important;',
        '}',
        '#screen > div, #noVNC_screen > div {',
        '  overflow: hidden !important;',
        '  background: #0d1117 !important;',
        '}',
        '#screen canvas, #noVNC_screen canvas, #noVNC_canvas {',
        '  display: block;',
        '  max-width: 100%;',
        '  max-height: 100%;',
        '  object-fit: contain;',
        '  outline: none;',
        '}',
      ]
        .filter(Boolean)
        .join('\n');
    }

    notifySameOriginIframeResize(iframe);
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => {
        notifySameOriginIframeResize(iframe);
      });
    }
    focusVncIframe(iframe);
    return { hasCtrlAltDel };
  } catch {
    return { hasCtrlAltDel: false };
  }
}

export type VmVncDialogProps = {
  open: boolean;
  title: string;
  apiBaseUrl: string;
  initialUrl?: string | null;
  loadUrl?: (signal: AbortSignal) => Promise<string | null | undefined>;
  deadline?: string | null;
  returnFocusId?: string;
  onOpenChange: (open: boolean) => void;
  onExpired?: () => void;
};

function formatRemainingCountdown(deadlineMs: number, nowMs: number): string {
  const remainingSeconds = Math.max(0, Math.ceil((deadlineMs - nowMs) / 1000));
  if (remainingSeconds <= 0) return '已到期';
  const hours = Math.floor(remainingSeconds / 3600);
  const minutes = Math.floor((remainingSeconds % 3600) / 60);
  const seconds = remainingSeconds % 60;
  const pad = (value: number) => String(value).padStart(2, '0');
  return hours > 0 ? `剩余 ${pad(hours)}:${pad(minutes)}:${pad(seconds)}` : `剩余 ${pad(minutes)}:${pad(seconds)}`;
}

export function VmVncDialog({
  open,
  title,
  apiBaseUrl,
  initialUrl,
  loadUrl,
  deadline,
  returnFocusId,
  onOpenChange,
  onExpired,
}: VmVncDialogProps) {
  const [embedUrl, setEmbedUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [openingExternal, setOpeningExternal] = useState(false);
  const [error, setError] = useState('');
  const [popupNotice, setPopupNotice] = useState('');
  const [expired, setExpired] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [canSendCtrlAltDel, setCanSendCtrlAltDel] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const fullscreenShellRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const loadControllerRef = useRef<AbortController | null>(null);
  const externalControllerRef = useRef<AbortController | null>(null);
  const externalPopupRef = useRef<Window | null>(null);
  const expiredNotifiedRef = useRef(false);
  const loadUrlRef = useRef(loadUrl);
  const onOpenChangeRef = useRef(onOpenChange);
  const onExpiredRef = useRef(onExpired);

  loadUrlRef.current = loadUrl;
  onOpenChangeRef.current = onOpenChange;
  onExpiredRef.current = onExpired;

  const hasLoader = Boolean(loadUrl);
  const parsedDeadline = deadline ? Date.parse(deadline) : Number.NaN;
  const hasValidDeadline = Number.isFinite(parsedDeadline);

  const exitShellFullscreen = useCallback(() => {
    if (
      typeof document !== 'undefined' &&
      document.fullscreenElement &&
      document.fullscreenElement === fullscreenShellRef.current &&
      typeof document.exitFullscreen === 'function'
    ) {
      void document.exitFullscreen().catch(() => undefined);
    }
  }, []);

  const abortPendingRequests = useCallback(() => {
    loadControllerRef.current?.abort();
    loadControllerRef.current = null;
    externalControllerRef.current?.abort();
    externalControllerRef.current = null;
    externalPopupRef.current?.close();
    externalPopupRef.current = null;
  }, []);

  const markExpired = useCallback(() => {
    abortPendingRequests();
    exitShellFullscreen();
    setEmbedUrl(null);
    setCanSendCtrlAltDel(false);
    setLoading(false);
    setOpeningExternal(false);
    setError('');
    setPopupNotice('');
    setExpired(true);
    if (!expiredNotifiedRef.current) {
      expiredNotifiedRef.current = true;
      onExpiredRef.current?.();
    }
  }, [abortPendingRequests, exitShellFullscreen]);

  // Sync fullscreen state with browser fullscreen changes and resize/focus same-origin noVNC.
  useEffect(() => {
    if (!open || typeof document === 'undefined') {
      setIsFullscreen(false);
      return;
    }
    const syncFullscreen = () => {
      const nextFullscreen = Boolean(
        fullscreenShellRef.current && document.fullscreenElement === fullscreenShellRef.current,
      );
      setIsFullscreen(nextFullscreen);
      notifySameOriginIframeResize(iframeRef.current);
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => {
          notifySameOriginIframeResize(iframeRef.current);
          if (nextFullscreen) {
            focusVncIframe(iframeRef.current);
          }
        });
      } else if (nextFullscreen) {
        focusVncIframe(iframeRef.current);
      }
    };
    syncFullscreen();
    document.addEventListener('fullscreenchange', syncFullscreen);
    return () => {
      document.removeEventListener('fullscreenchange', syncFullscreen);
    };
  }, [open]);

  // Enforce deadline expiry and keep countdown badge fresh.
  useEffect(() => {
    if (!open || !hasValidDeadline) {
      expiredNotifiedRef.current = false;
      setExpired(false);
      return;
    }
    expiredNotifiedRef.current = false;
    let tickTimer: ReturnType<typeof setTimeout> | undefined;

    function scheduleTick() {
      const current = Date.now();
      setNowMs(current);
      const remaining = parsedDeadline - current;
      if (remaining <= 0) {
        markExpired();
        return;
      }
      setExpired(false);
      tickTimer = setTimeout(scheduleTick, Math.min(remaining, 1000));
    }

    scheduleTick();

    return () => {
      if (tickTimer !== undefined) clearTimeout(tickTimer);
    };
  }, [open, hasValidDeadline, parsedDeadline, markExpired]);

  const hasValidDeadlineRef = useRef(hasValidDeadline);
  hasValidDeadlineRef.current = hasValidDeadline;
  const parsedDeadlineRef = useRef(parsedDeadline);
  parsedDeadlineRef.current = parsedDeadline;
  const markExpiredRef = useRef(markExpired);
  markExpiredRef.current = markExpired;

  // Load or validate VNC console URL when modal opens or user clicks retry.
  useEffect(() => {
    if (!open) {
      abortPendingRequests();
      exitShellFullscreen();
      setEmbedUrl(null);
      setCanSendCtrlAltDel(false);
      setLoading(false);
      setOpeningExternal(false);
      setError('');
      setPopupNotice('');
      return;
    }

    if (expired) {
      return;
    }

    if (hasValidDeadlineRef.current && parsedDeadlineRef.current <= Date.now()) {
      markExpiredRef.current();
      return;
    }

    if (initialUrl !== undefined && initialUrl !== null && initialUrl !== '') {
      const resolved = resolveAllowedVncEmbedUrl(initialUrl, apiBaseUrl);
      if (!resolved) {
        setEmbedUrl(null);
        setCanSendCtrlAltDel(false);
        setLoading(false);
        setError('控制台地址协议无效或不受支持。');
        return;
      }
      setError('');
      setPopupNotice('');
      setLoading(false);
      setCanSendCtrlAltDel(false);
      setEmbedUrl(applyVncEmbedScalingParams(resolved));
      return;
    }

    const loader = loadUrlRef.current;
    if (!loader) {
      setEmbedUrl(null);
      setCanSendCtrlAltDel(false);
      setLoading(false);
      setError('未获取到可用的 VNC 控制台地址。');
      return;
    }

    const controller = new AbortController();
    loadControllerRef.current?.abort();
    loadControllerRef.current = controller;
    setEmbedUrl(null);
    setCanSendCtrlAltDel(false);
    setError('');
    setPopupNotice('');
    setLoading(true);

    void (async () => {
      try {
        const rawUrl = await loader(controller.signal);
        if (controller.signal.aborted) return;
        const resolved = resolveAllowedVncEmbedUrl(rawUrl, apiBaseUrl);
        if (!resolved) {
          throw new Error('控制台地址协议无效或未返回，请稍后重试。');
        }
        setEmbedUrl(applyVncEmbedScalingParams(resolved));
      } catch (failure) {
        if (controller.signal.aborted) return;
        setEmbedUrl(null);
        setCanSendCtrlAltDel(false);
        setError(failure instanceof Error ? failure.message : 'VNC 控制台连接失败，请稍后重试。');
      } finally {
        if (loadControllerRef.current === controller) {
          loadControllerRef.current = null;
          setLoading(false);
        }
      }
    })();

    return () => {
      controller.abort();
      if (loadControllerRef.current === controller) {
        loadControllerRef.current = null;
      }
    };
  }, [
    open,
    initialUrl,
    apiBaseUrl,
    reloadSeq,
    expired,
    abortPendingRequests,
    exitShellFullscreen,
  ]);

  // Ensure iframe & requests are torn down on unmount.
  useEffect(() => {
    return () => {
      abortPendingRequests();
      exitShellFullscreen();
    };
  }, [abortPendingRequests, exitShellFullscreen]);

  function handleIframeLoad() {
    const iframe = iframeRef.current;
    if (!iframe) return;
    const { hasCtrlAltDel } = enhanceSameOriginVncIframe(iframe);
    setCanSendCtrlAltDel(hasCtrlAltDel);
  }

  function handleSendCtrlAltDel() {
    const iframe = iframeRef.current;
    if (!iframe) return;
    try {
      const btn = iframe.contentDocument?.getElementById('sendCtrlAltDelButton') as HTMLElement | null;
      btn?.click();
      focusVncIframe(iframe);
    } catch {
      // Cross-origin iframe cannot be accessed; ignore safely.
    }
  }

  async function handleToggleFullscreen() {
    if (expired || !embedUrl || typeof document === 'undefined') return;
    const shell = fullscreenShellRef.current;
    if (!shell) return;
    try {
      if (document.fullscreenElement === shell) {
        await document.exitFullscreen?.();
      } else if (typeof shell.requestFullscreen === 'function') {
        await shell.requestFullscreen();
      }
    } catch {
      // Ignore fullscreen denial in restricted environments.
    }
  }

  async function handleOpenExternalWindow() {
    if (expired || openingExternal) return;
    if (hasValidDeadline && parsedDeadline <= Date.now()) {
      markExpired();
      return;
    }

    const popup = window.open('', '_blank');
    if (!popup) {
      setPopupNotice('浏览器阻止了新窗口，请允许此站点打开弹窗。');
      return;
    }
    popup.opener = null;
    setPopupNotice('');

    // Immediately unmount in-page iframe so two VNC clients never kick each other.
    loadControllerRef.current?.abort();
    loadControllerRef.current = null;
    externalPopupRef.current?.close();
    externalPopupRef.current = popup;
    setEmbedUrl(null);
    setCanSendCtrlAltDel(false);
    setLoading(false);
    setError('');
    exitShellFullscreen();

    const loader = loadUrlRef.current;
    if (loader) {
      const controller = new AbortController();
      externalControllerRef.current?.abort();
      externalControllerRef.current = controller;
      setOpeningExternal(true);
      try {
        const freshRaw = await loader(controller.signal);
        if (controller.signal.aborted) {
          if (externalPopupRef.current === popup) externalPopupRef.current = null;
          popup.close();
          return;
        }
        const freshUrl = resolveAllowedVncEmbedUrl(freshRaw, apiBaseUrl);
        if (!freshUrl) {
          throw new Error('未获取到有效的 VNC 控制台地址，请稍后重试。');
        }
        if (externalPopupRef.current === popup) externalPopupRef.current = null;
        popup.location.replace(applyVncEmbedScalingParams(freshUrl));
        onOpenChangeRef.current(false);
      } catch (failure) {
        if (externalPopupRef.current === popup) externalPopupRef.current = null;
        popup.close();
        if (!controller.signal.aborted) {
          setError(failure instanceof Error ? failure.message : '打开新窗口失败，请稍后重试。');
        }
      } finally {
        if (externalControllerRef.current === controller) {
          externalControllerRef.current = null;
          setOpeningExternal(false);
        }
      }
      return;
    }

    const staticUrl = resolveAllowedVncEmbedUrl(initialUrl, apiBaseUrl);
    if (!staticUrl) {
      if (externalPopupRef.current === popup) externalPopupRef.current = null;
      popup.close();
      setError('控制台地址协议无效或不受支持。');
      return;
    }
    if (externalPopupRef.current === popup) externalPopupRef.current = null;
    popup.location.replace(applyVncEmbedScalingParams(staticUrl));
    onOpenChangeRef.current(false);
  }

  function handleDialogOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      abortPendingRequests();
      exitShellFullscreen();
      setEmbedUrl(null);
      setCanSendCtrlAltDel(false);
      setPopupNotice('');
    }
    onOpenChange(nextOpen);
  }

  const dialogTitle = `VNC 控制台 · ${title}`;
  const countdownBadge = hasValidDeadline ? (
    <Badge
      variant={expired ? 'destructive' : 'outline'}
      className="vm-vnc-deadline-badge font-mono text-[11px]"
    >
      {expired ? '已到期' : formatRemainingCountdown(parsedDeadline, nowMs)}
    </Badge>
  ) : undefined;
  const showCtrlAltDel = canSendCtrlAltDel && Boolean(embedUrl) && !expired && !error && !openingExternal;

  return (
    <AdminDialog
      open={open}
      size="wide"
      className="vm-vnc-dialog"
      title={dialogTitle}
      titleBadge={countdownBadge}
      returnFocusId={returnFocusId}
      onEscapeKeyDown={(event) => {
        if (
          typeof document !== 'undefined' &&
          fullscreenShellRef.current &&
          document.fullscreenElement === fullscreenShellRef.current
        ) {
          event.preventDefault();
        }
      }}
      onOpenChange={handleDialogOpenChange}
      headerActions={
        <div className="vm-vnc-header-actions">
          {showCtrlAltDel ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="vm-vnc-header-btn"
              onClick={handleSendCtrlAltDel}
            >
              <Keyboard aria-hidden="true" className="size-3.5" />
              <span>Ctrl+Alt+Del</span>
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="vm-vnc-header-btn"
            disabled={expired || !embedUrl || Boolean(error) || openingExternal}
            onClick={() => void handleToggleFullscreen()}
          >
            {isFullscreen ? (
              <Minimize2 aria-hidden="true" className="size-3.5" />
            ) : (
              <Maximize2 aria-hidden="true" className="size-3.5" />
            )}
            <span>{isFullscreen ? '退出全屏' : '全屏'}</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="vm-vnc-header-btn"
            disabled={expired || openingExternal}
            onClick={() => void handleOpenExternalWindow()}
          >
            <ExternalLink aria-hidden="true" className="size-3.5" />
            <span>{openingExternal ? '打开中…' : '新窗口'}</span>
          </Button>
        </div>
      }
    >
      <div
        ref={fullscreenShellRef}
        className="vm-vnc-fullscreen-shell"
        data-slot="vm-vnc-fullscreen-shell"
        data-fullscreen={isFullscreen ? 'true' : undefined}
      >
        {isFullscreen ? (
          <div className="vm-vnc-fullscreen-bar" data-slot="vm-vnc-fullscreen-bar">
            <div className="vm-vnc-fullscreen-bar-title">
              <span className="vm-vnc-fullscreen-title-text" title={dialogTitle}>
                {dialogTitle}
              </span>
              {countdownBadge}
            </div>
            <div className="vm-vnc-fullscreen-bar-actions">
              {showCtrlAltDel ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="vm-vnc-fullscreen-btn"
                  onClick={handleSendCtrlAltDel}
                >
                  <Keyboard aria-hidden="true" className="size-3.5" />
                  <span>Ctrl+Alt+Del</span>
                </Button>
              ) : null}
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="vm-vnc-fullscreen-btn"
                onClick={() => void handleToggleFullscreen()}
              >
                <Minimize2 aria-hidden="true" className="size-3.5" />
                <span>退出全屏</span>
              </Button>
            </div>
          </div>
        ) : null}
        <div className="vm-vnc-viewport" data-slot="vm-vnc-viewport">
          {popupNotice && !expired ? (
            <div className="vm-vnc-popup-notice" role="status">
              <AlertCircle aria-hidden="true" className="size-3.5 shrink-0 text-amber-400" />
              <span>{popupNotice}</span>
              <button
                type="button"
                className="vm-vnc-popup-notice-close"
                aria-label="关闭提示"
                onClick={() => setPopupNotice('')}
              >
                <X aria-hidden="true" className="size-3.5" />
              </button>
            </div>
          ) : null}
          {expired ? (
            <div className="vm-vnc-state" role="status">
              <AlertCircle aria-hidden="true" className="size-5 text-amber-400" />
              <p className="vm-vnc-state-text">本轮靶机使用时间已结束。</p>
            </div>
          ) : error ? (
            <div className="vm-vnc-state" role="alert">
              <AlertCircle aria-hidden="true" className="size-5 text-red-400" />
              <p className="vm-vnc-state-text">{error}</p>
              {hasLoader ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="vm-vnc-retry-btn"
                  onClick={() => setReloadSeq(seq => seq + 1)}
                >
                  <RefreshCw aria-hidden="true" className="size-3.5" />
                  重试
                </Button>
              ) : null}
            </div>
          ) : loading || openingExternal || !embedUrl ? (
            <div className="vm-vnc-state" role="status">
              <Loader2 aria-hidden="true" className="size-5 animate-spin text-slate-300" />
              <p className="vm-vnc-state-text">
                {openingExternal ? '正在新窗口打开 VNC 控制台…' : '正在连接 VNC 控制台…'}
              </p>
            </div>
          ) : (
            <iframe
              ref={iframeRef}
              className="vm-vnc-iframe"
              src={embedUrl}
              title={dialogTitle}
              allow="fullscreen; clipboard-read; clipboard-write"
              allowFullScreen
              referrerPolicy="no-referrer"
              onLoad={handleIframeLoad}
            />
          )}
        </div>
      </div>
    </AdminDialog>
  );
}
