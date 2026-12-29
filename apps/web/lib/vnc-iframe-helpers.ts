const VNC_ENHANCE_STYLE_ATTR = 'data-platform-vnc-enhance';

export function applyVncEmbedScalingParams(resolvedUrl: string): string {
  try {
    const parsed = new URL(resolvedUrl);
    if (!parsed.pathname.startsWith('/vnc-proxy/')) return resolvedUrl;
    if (typeof window !== 'undefined' && /^https?:\/\//i.test(window.location?.origin ?? '') && parsed.origin !== window.location.origin) {
      return resolvedUrl;
    }
    if (Array.from(parsed.searchParams.keys()).some((key) => key.toLowerCase() === 'scale')) return resolvedUrl;
    parsed.search = parsed.search ? `${parsed.search}&scale=true` : '?scale=true';
    return parsed.toString();
  } catch {
    return resolvedUrl;
  }
}

export function notifySameOriginIframeResize(iframe: HTMLIFrameElement | null) {
  if (!iframe) return;
  try {
    const win = iframe.contentWindow;
    if (!win) return;
    const EventCtor = (win as Window & { Event?: typeof Event }).Event ?? Event;
    win.dispatchEvent(new EventCtor('resize'));
  } catch { /* cross-origin */ }
}

export function focusVncIframe(iframe: HTMLIFrameElement | null) {
  if (!iframe) return;
  try { iframe.focus(); } catch { /* ignore */ }
  try {
    iframe.contentWindow?.focus?.();
    const canvas = iframe.contentDocument?.querySelector<HTMLElement>('#screen canvas, #noVNC_screen canvas, #noVNC_canvas, canvas');
    if (canvas && typeof canvas.focus === 'function') canvas.focus();
  } catch { /* cross-origin */ }
}

export function enhanceSameOriginVncIframe(iframe: HTMLIFrameElement): { hasCtrlAltDel: boolean } {
  try {
    const doc = iframe.contentDocument, win = iframe.contentWindow;
    if (!doc || !win) return { hasCtrlAltDel: false };
    const ctrlAltDelBtn = doc.getElementById('sendCtrlAltDelButton');
    const hideTopBar = Boolean(doc.getElementById('top_bar') && ctrlAltDelBtn);
    const styleHost = doc.head ?? doc.documentElement;
    if (styleHost) {
      let styleEl = doc.querySelector<HTMLStyleElement>(`style[${VNC_ENHANCE_STYLE_ATTR}]`);
      if (!styleEl) {
        styleEl = doc.createElement('style');
        styleEl.setAttribute(VNC_ENHANCE_STYLE_ATTR, 'true');
        styleHost.appendChild(styleEl);
      }
      styleEl.textContent = [
        'html, body { margin: 0 !important; padding: 0 !important; width: 100% !important; height: 100% !important; overflow: hidden !important; background: #0d1117 !important; }',
        'body { display: flex !important; flex-direction: column !important; }',
        hideTopBar ? '#top_bar { display: none !important; }' : '',
        '#screen, #noVNC_screen, #noVNC_container { flex: 1 1 auto !important; width: 100% !important; height: 100% !important; min-height: 0 !important; margin: 0 !important; padding: 0 !important; overflow: hidden !important; display: flex !important; align-items: center !important; justify-content: center !important; background: #0d1117 !important; }',
        '#screen > div, #noVNC_screen > div { overflow: hidden !important; background: #0d1117 !important; }',
        '#screen canvas, #noVNC_screen canvas, #noVNC_canvas { display: block; max-width: 100%; max-height: 100%; object-fit: contain; outline: none; }',
      ].filter(Boolean).join('\n');
    }
    notifySameOriginIframeResize(iframe);
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => notifySameOriginIframeResize(iframe));
    }
    focusVncIframe(iframe);
    return { hasCtrlAltDel: Boolean(ctrlAltDelBtn) };
  } catch {
    return { hasCtrlAltDel: false };
  }
}
