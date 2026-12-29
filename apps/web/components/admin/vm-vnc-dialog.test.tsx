import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isVncProxySessionEndpoint, resolveAllowedVncEmbedUrl } from '@/lib/admin-api';
import { ClassHostDialog } from './class-host-access';
import { applyVncEmbedScalingParams, VmVncDialog } from './vm-vnc-dialog';

describe('VmVncDialog and VNC URL security policy', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it('allows valid Aliyun HTTPS and same-origin /vnc-proxy URLs and rejects unsafe schemes, credentials, traversal, or HTTP cloud hosts', () => {
    const aliyunUrl = 'https://g.alicdn.com/aliyun/ecs-console-vnc2/0.0.8/index.html?vncUrl=wss%3A%2F%2Fvnc.example.test';
    expect(resolveAllowedVncEmbedUrl(aliyunUrl, '/api')).toBe(aliyunUrl);
    expect(resolveAllowedVncEmbedUrl('/vnc-proxy/vnc_auto.html?token=123', '/api')).toBe(`${window.location.origin}/vnc-proxy/vnc_auto.html?token=123`);
    expect(resolveAllowedVncEmbedUrl('https://127.0.0.1:8443/vnc-proxy/vnc_lite.html?token=abc', 'https://127.0.0.1:8443/api')).toBe(`${window.location.origin}/vnc-proxy/vnc_lite.html?token=abc`);

    for (const bad of [
      'javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'blob:https://example.test/abc',
      'https://user:pass@g.alicdn.com/vnc', 'http://g.alicdn.com/aliyun/ecs-console-vnc2/0.0.8/index.html',
      'http://g.alicdn.com:8080/aliyun/ecs-console-vnc2/0.0.8/index.html', 'http://g.alicdn.com./aliyun/vnc',
      '//evil.example.test/vnc', '\t//evil.example.test/vnc', '/vnc-proxy/vnc.html\u0007?t=1',
      '/admin/login', 'foo/bar', '/vnc-proxy/../admin/login', 'https://user:pass@127.0.0.1:8443/vnc-proxy/vnc_lite.html',
    ]) {
      expect(resolveAllowedVncEmbedUrl(bad, 'https://127.0.0.1:8443/api'), bad).toBeNull();
    }

    expect(isVncProxySessionEndpoint('/admin/instances/i-1/actions/open-vnc')).toBe(true);
    expect(isVncProxySessionEndpoint('/admin/ranges/r-1/class-hosts/vnc?foo=1')).toBe(true);
    expect(isVncProxySessionEndpoint('/admin/instances/i-1/class-hosts/credentials')).toBe(false);

    const sameOriginLite = `${window.location.origin}/vnc-proxy/vnc_lite.html?token=abc`;
    expect(applyVncEmbedScalingParams(sameOriginLite)).toBe(`${sameOriginLite}&scale=true`);
    expect(applyVncEmbedScalingParams(`${sameOriginLite}&scale=false`)).toBe(`${sameOriginLite}&scale=false`);
    expect(applyVncEmbedScalingParams(aliyunUrl)).toBe(aliyunUrl);
  });

  it('loads Aliyun/OpenStack iframes with no-referrer, rejects unsafe initialUrl, supports retry and expiry', async () => {
    const loadUrl = vi.fn()
      .mockRejectedValueOnce(new Error('OpenStack 控制台令牌暂不可用'))
      .mockResolvedValueOnce('/vnc-proxy/vnc_lite.html?token=ok');
    const view = render(<VmVncDialog open title="os-vm" apiBaseUrl="/api" loadUrl={loadUrl} onOpenChange={vi.fn()} />);

    expect((await screen.findByRole('alert')).textContent).toContain('OpenStack 控制台令牌暂不可用');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    const iframe = await waitFor(() => {
      const node = document.querySelector('iframe');
      expect(node?.getAttribute('src')).toBe(`${window.location.origin}/vnc-proxy/vnc_lite.html?token=ok&scale=true`);
      return node!;
    });
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer');

    view.rerender(<VmVncDialog open={false} title="os-vm" apiBaseUrl="/api" loadUrl={loadUrl} onOpenChange={vi.fn()} />);
    expect(document.querySelector('iframe')).toBeNull();

    view.rerender(<VmVncDialog open title="bad" apiBaseUrl="/api" initialUrl="javascript:alert(1)" onOpenChange={vi.fn()} />);
    expect((await screen.findByRole('alert')).textContent).toContain('协议无效');
    expect(document.querySelector('iframe')).toBeNull();

    const onExpired = vi.fn();
    view.rerender(<VmVncDialog open title="exp" apiBaseUrl="/api" initialUrl="/vnc-proxy/vnc_auto.html?t=1" deadline={new Date(Date.now() - 1000).toISOString()} onExpired={onExpired} onOpenChange={vi.fn()} />);
    expect((await screen.findByRole('status')).textContent).toContain('本轮靶机使用时间已结束');
    expect(onExpired).toHaveBeenCalledTimes(1);
  });

  it('opens fresh one-time URL in popup, handles blocked popups cleanly, and works inside ClassHostDialog', async () => {
    const popup = { opener: window as Window | null, close: vi.fn(), location: { replace: vi.fn() } };
    const openSpy = vi.spyOn(window, 'open').mockReturnValueOnce(null).mockReturnValueOnce(popup as unknown as Window);
    const loadUrl = vi.fn()
      .mockResolvedValueOnce('https://g.alicdn.com/aliyun/ecs-console-vnc2/0.0.8/index.html?token=first')
      .mockResolvedValueOnce('https://g.alicdn.com/aliyun/ecs-console-vnc2/0.0.8/index.html?token=fresh');
    const onOpenChange = vi.fn();
    render(<VmVncDialog open title="ali-vm" apiBaseUrl="/api" loadUrl={loadUrl} onOpenChange={onOpenChange} />);

    await waitFor(() => expect(document.querySelector('iframe')?.getAttribute('src')).toContain('token=first'));
    fireEvent.click(screen.getByRole('button', { name: '新窗口' }));
    expect((await screen.findByRole('status')).textContent).toContain('浏览器阻止了新窗口');
    expect(document.querySelector('iframe')?.getAttribute('src')).toContain('token=first');

    fireEvent.click(screen.getByRole('button', { name: '新窗口' }));
    expect(popup.opener).toBeNull();
    expect(document.querySelector('iframe')).toBeNull();
    await waitFor(() => expect(popup.location.replace).toHaveBeenCalledWith('https://g.alicdn.com/aliyun/ecs-console-vnc2/0.0.8/index.html?token=fresh'));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    cleanup();

    const request = vi.fn().mockResolvedValue({ webTerminalUrl: '/vnc-proxy/vnc_auto.html?token=class-os-1' });
    render(<ClassHostDialog credentials vnc request={request} endpoint="/admin/instances/class-vm-1" name="班级靶机" deadline={new Date(Date.now() + 600_000).toISOString()} returnFocusId="host-1" onClose={vi.fn()} />);
    fireEvent.click(within(await screen.findByRole('dialog', { name: '连接靶机' })).getByRole('button', { name: '打开 VNC' }));
    const vncDialog = await screen.findByRole('dialog', { name: 'VNC 控制台 · 班级靶机' });
    await waitFor(() => expect(vncDialog.querySelector('iframe')?.getAttribute('src')).toBe(`${window.location.origin}/vnc-proxy/vnc_auto.html?token=class-os-1&scale=true`));
    expect(openSpy).toHaveBeenCalledTimes(2);
  });

  it('injects same-origin noVNC styles/Ctrl+Alt+Del, tolerates cross-origin SecurityError, and toggles fullscreen cleanly', async () => {
    render(<VmVncDialog open title="os-enh" apiBaseUrl="/api" initialUrl="/vnc-proxy/vnc_lite.html?token=enh" onOpenChange={vi.fn()} />);
    const iframe = await waitFor(() => { const n = document.querySelector('iframe'); expect(n).toBeTruthy(); return n!; });
    const iframeDoc = document.implementation.createHTMLDocument('noVNC');
    iframeDoc.body.innerHTML = `<div id="top_bar"><button id="sendCtrlAltDelButton" type="button">CAD</button></div><div id="screen"></div>`;
    const cadClick = vi.spyOn(iframeDoc.getElementById('sendCtrlAltDelButton')!, 'click');
    const fakeWin = { Event, dispatchEvent: vi.fn(), focus: vi.fn() };
    Object.defineProperty(iframe, 'contentDocument', { configurable: true, get: () => iframeDoc });
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, get: () => fakeWin });

    fireEvent.load(iframe);
    expect(iframeDoc.querySelector('style[data-platform-vnc-enhance]')?.textContent).toContain('#top_bar { display: none !important; }');
    fireEvent.click(await screen.findByRole('button', { name: 'Ctrl+Alt+Del' }));
    expect(cadClick).toHaveBeenCalledTimes(1);

    const shell = document.querySelector<HTMLElement>('[data-slot="vm-vnc-fullscreen-shell"]')!;
    let fsEl: Element | null = null;
    const origFs = Object.getOwnPropertyDescriptor(document, 'fullscreenElement');
    const origExit = Object.getOwnPropertyDescriptor(document, 'exitFullscreen');
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => fsEl });
    Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: vi.fn(async () => { fsEl = null; document.dispatchEvent(new Event('fullscreenchange')); }) });
    Object.defineProperty(shell, 'requestFullscreen', { configurable: true, value: vi.fn(async () => { fsEl = shell; document.dispatchEvent(new Event('fullscreenchange')); }) });
    try {
      fireEvent.click(screen.getByRole('button', { name: '全屏' }));
      const fsBar = await waitFor(() => { const b = document.querySelector<HTMLElement>('[data-slot="vm-vnc-fullscreen-bar"]'); expect(b).toBeTruthy(); return b!; });
      fireEvent.click(within(fsBar).getByRole('button', { name: '退出全屏' }));
      await waitFor(() => expect(document.querySelector('[data-slot="vm-vnc-fullscreen-bar"]')).toBeNull());
    } finally {
      if (origFs) Object.defineProperty(document, 'fullscreenElement', origFs); else delete (document as { fullscreenElement?: unknown }).fullscreenElement;
      if (origExit) Object.defineProperty(document, 'exitFullscreen', origExit); else delete (document as { exitFullscreen?: unknown }).exitFullscreen;
    }
  });
});
