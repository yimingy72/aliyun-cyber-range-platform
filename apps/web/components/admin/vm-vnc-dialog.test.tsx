import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isVncProxySessionEndpoint, resolveAllowedVncEmbedUrl } from '@/lib/admin-api';
import { ClassHostDialog } from './class-host-access';
import { applyVncEmbedScalingParams, VmVncDialog } from './vm-vnc-dialog';

describe('VmVncDialog and VNC URL policy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('validates allowed VNC URLs and rejects unsafe protocols, credentials, and non-HTTPS cloud console hosts', () => {
    const aliyunUrl = 'https://g.alicdn.com/aliyun/ecs-console-vnc2/0.0.8/index.html?vncUrl=wss%3A%2F%2Fvnc.example.test';
    expect(resolveAllowedVncEmbedUrl(aliyunUrl, '/api')).toBe(aliyunUrl);

    const tencentUrl = 'https://img.qcloud.com/qcloud/app/active_vnc/index.html?instanceVncUrl=wss%3A%2F%2Fvnc.qcloud.test';
    expect(resolveAllowedVncEmbedUrl(tencentUrl, '/api')).toBe(tencentUrl);

    expect(resolveAllowedVncEmbedUrl('/vnc-proxy/vnc_auto.html?path=vnc-proxy%2F%3Ftoken%3D123', '/api')).toBe(
      `${window.location.origin}/vnc-proxy/vnc_auto.html?path=vnc-proxy%2F%3Ftoken%3D123`,
    );
    expect(
      resolveAllowedVncEmbedUrl(
        'https://127.0.0.1:8443/vnc-proxy/vnc_lite.html?path=vnc-proxy%2F%3Ftoken%3Dabc',
        'https://127.0.0.1:8443/api',
      ),
    ).toBe(`${window.location.origin}/vnc-proxy/vnc_lite.html?path=vnc-proxy%2F%3Ftoken%3Dabc`);

    expect(resolveAllowedVncEmbedUrl('javascript:alert(1)', '/api')).toBeNull();
    expect(resolveAllowedVncEmbedUrl('data:text/html,<script>alert(1)</script>', '/api')).toBeNull();
    expect(resolveAllowedVncEmbedUrl('blob:https://example.test/abc', '/api')).toBeNull();
    expect(resolveAllowedVncEmbedUrl('https://user:pass@g.alicdn.com/aliyun/ecs-console-vnc2/0.0.8/index.html', '/api')).toBeNull();
    expect(resolveAllowedVncEmbedUrl('http://g.alicdn.com/aliyun/ecs-console-vnc2/0.0.8/index.html', '/api')).toBeNull();
    expect(resolveAllowedVncEmbedUrl('//evil.example.test/vnc', '/api')).toBeNull();
    // P1-1 regressions: control chars, overbroad relative paths, pre-alignment credentials, and cloud hosts with explicit port / trailing dot.
    expect(resolveAllowedVncEmbedUrl('\t//evil.example.test/vnc', '/api')).toBeNull();
    expect(resolveAllowedVncEmbedUrl('/vnc-proxy/vnc_auto.html\u0007?token=1', '/api')).toBeNull();
    expect(resolveAllowedVncEmbedUrl('/admin/login', '/api')).toBeNull();
    expect(resolveAllowedVncEmbedUrl('foo/bar', '/api')).toBeNull();
    expect(resolveAllowedVncEmbedUrl('/vnc-proxy/../admin/login', '/api')).toBeNull();
    expect(
      resolveAllowedVncEmbedUrl(
        'https://user:pass@127.0.0.1:8443/vnc-proxy/vnc_lite.html?token=abc',
        'https://127.0.0.1:8443/api',
      ),
    ).toBeNull();
    expect(resolveAllowedVncEmbedUrl('http://g.alicdn.com:8080/aliyun/ecs-console-vnc2/0.0.8/index.html', '/api')).toBeNull();
    expect(resolveAllowedVncEmbedUrl('http://img.qcloud.com:8080/qcloud/app/active_vnc/index.html', '/api')).toBeNull();
    expect(resolveAllowedVncEmbedUrl('http://g.alicdn.com./aliyun/ecs-console-vnc2/0.0.8/index.html', '/api')).toBeNull();

    expect(isVncProxySessionEndpoint('/admin/instances/i-1/actions/open-vnc')).toBe(true);
    expect(isVncProxySessionEndpoint('/admin/instances/i-1/class-hosts/vnc')).toBe(true);
    expect(isVncProxySessionEndpoint('/admin/ranges/r-1/class-hosts/vnc?foo=1')).toBe(true);
    expect(isVncProxySessionEndpoint('/admin/instances/i-1/class-hosts/credentials')).toBe(false);
  });

  it('loads Aliyun and same-origin OpenStack VNC URLs into an iframe and unmounts iframe on close', async () => {
    const aliyunUrl =
      'https://g.alicdn.com/aliyun/ecs-console-vnc2/0.0.8/index.html?vncUrl=wss%3A%2F%2Fvnc.example.test&instanceId=i-1';
    const loadAliyun = vi.fn().mockResolvedValue(aliyunUrl);
    const onOpenChange = vi.fn();

    const view = render(
      <VmVncDialog
        open
        title="web-01"
        apiBaseUrl="https://127.0.0.1:8443/api"
        loadUrl={loadAliyun}
        onOpenChange={onOpenChange}
      />,
    );

    const dialog = await screen.findByRole('dialog', { name: 'VNC 控制台 · web-01' });
    const iframe = await waitFor(() => {
      const node = dialog.querySelector('iframe');
      expect(node).toBeTruthy();
      return node!;
    });
    expect(iframe.getAttribute('src')).toBe(aliyunUrl);
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer');

    view.rerender(
      <VmVncDialog
        open={false}
        title="web-01"
        apiBaseUrl="https://127.0.0.1:8443/api"
        loadUrl={loadAliyun}
        onOpenChange={onOpenChange}
      />,
    );
    expect(document.querySelector('iframe')).toBeNull();

    const loadOpenStack = vi.fn().mockResolvedValue('/vnc-proxy/vnc_auto.html?path=vnc-proxy%2F%3Ftoken%3Dos-1');
    view.rerender(
      <VmVncDialog
        open
        title="os-vm-01"
        apiBaseUrl="/api"
        loadUrl={loadOpenStack}
        onOpenChange={onOpenChange}
      />,
    );

    const osDialog = await screen.findByRole('dialog', { name: 'VNC 控制台 · os-vm-01' });
    const osIframe = await waitFor(() => {
      const node = osDialog.querySelector('iframe');
      expect(node).toBeTruthy();
      return node!;
    });
    expect(osIframe.getAttribute('src')).toBe(
      `${window.location.origin}/vnc-proxy/vnc_auto.html?path=vnc-proxy%2F%3Ftoken%3Dos-1&scale=true`,
    );
  });

  it('rejects javascript: URLs and embedded credentials instead of rendering an iframe', async () => {
    const view = render(
      <VmVncDialog
        open
        title="bad-proto"
        apiBaseUrl="/api"
        initialUrl="javascript:alert(1)"
        onOpenChange={vi.fn()}
      />,
    );

    expect((await screen.findByRole('alert')).textContent).toContain('协议无效');
    expect(document.querySelector('iframe')).toBeNull();

    view.rerender(
      <VmVncDialog
        open
        title="bad-cred"
        apiBaseUrl="/api"
        initialUrl="https://admin:secret@novnc.lab.local/vnc_auto.html"
        onOpenChange={vi.fn()}
      />,
    );

    expect((await screen.findByRole('alert')).textContent).toContain('协议无效');
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('displays error and recovers when clicking retry', async () => {
    const loadUrl = vi
      .fn()
      .mockRejectedValueOnce(new Error('OpenStack 控制台令牌暂不可用'))
      .mockResolvedValueOnce('/vnc-proxy/vnc_lite.html?token=retry-ok');

    render(
      <VmVncDialog
        open
        title="retry-vm"
        apiBaseUrl="/api"
        loadUrl={loadUrl}
        onOpenChange={vi.fn()}
      />,
    );

    expect((await screen.findByRole('alert')).textContent).toContain('OpenStack 控制台令牌暂不可用');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));

    await waitFor(() => {
      const iframe = document.querySelector('iframe');
      expect(iframe?.getAttribute('src')).toBe(
        `${window.location.origin}/vnc-proxy/vnc_lite.html?token=retry-ok&scale=true`,
      );
    });
    expect(loadUrl).toHaveBeenCalledTimes(2);
  });

  it('fetches a fresh one-time VNC URL and closes the modal when clicking 新窗口', async () => {
    const popup = {
      opener: window as Window | null,
      close: vi.fn(),
      location: { replace: vi.fn() },
    };
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    const loadUrl = vi
      .fn()
      .mockResolvedValueOnce('https://g.alicdn.com/aliyun/ecs-console-vnc2/0.0.8/index.html?token=first')
      .mockResolvedValueOnce('https://g.alicdn.com/aliyun/ecs-console-vnc2/0.0.8/index.html?token=fresh');
    const onOpenChange = vi.fn();

    render(
      <VmVncDialog
        open
        title="aliyun-vm"
        apiBaseUrl="/api"
        loadUrl={loadUrl}
        onOpenChange={onOpenChange}
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('iframe')?.getAttribute('src')).toContain('token=first');
    });

    fireEvent.click(screen.getByRole('button', { name: '新窗口' }));

    expect(openSpy).toHaveBeenCalledWith('', '_blank');
    expect(popup.opener).toBeNull();
    // Iframe is immediately unmounted before fresh token resolves.
    expect(document.querySelector('iframe')).toBeNull();

    await waitFor(() => {
      expect(popup.location.replace).toHaveBeenCalledWith(
        'https://g.alicdn.com/aliyun/ecs-console-vnc2/0.0.8/index.html?token=fresh',
      );
    });
    expect(loadUrl).toHaveBeenCalledTimes(2);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('opens OpenStack /vnc-proxy/... inside ClassHostDialog without being blocked by the old cloud whitelist', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const request = vi.fn().mockResolvedValue({
      webTerminalUrl: '/vnc-proxy/vnc_auto.html?path=vnc-proxy%2F%3Ftoken%3Dclass-os-1',
    });

    render(
      <ClassHostDialog
        credentials
        vnc
        request={request}
        endpoint="/admin/instances/class-vm-1"
        name="班级 OpenStack 靶机"
        deadline={new Date(Date.now() + 600_000).toISOString()}
        returnFocusId="host-connect-class-vm-1"
        onClose={vi.fn()}
      />,
    );

    const dialog = await screen.findByRole('dialog', { name: '连接靶机' });
    fireEvent.click(within(dialog).getByRole('button', { name: '打开 VNC' }));

    const vncDialog = await screen.findByRole('dialog', { name: 'VNC 控制台 · 班级 OpenStack 靶机' });
    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(
        '/admin/instances/class-vm-1/class-hosts/vnc',
        'POST',
        {},
        expect.any(AbortSignal),
      );
    });
    await waitFor(() => {
      const iframe = vncDialog.querySelector('iframe');
      expect(iframe?.getAttribute('src')).toBe(
        `${window.location.origin}/vnc-proxy/vnc_auto.html?path=vnc-proxy%2F%3Ftoken%3Dclass-os-1&scale=true`,
      );
    });
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('keeps the active iframe intact with a dismissible notice when popup is blocked, and closes pending blank popup on dialog close', async () => {
    const openSpy = vi.spyOn(window, 'open').mockReturnValueOnce(null);
    const url = 'https://g.alicdn.com/aliyun/ecs-console-vnc2/0.0.8/index.html?token=live';

    const view = render(
      <VmVncDialog
        open
        title="popup-blocked-vm"
        apiBaseUrl="/api"
        initialUrl={url}
        onOpenChange={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('iframe')?.getAttribute('src')).toBe(url);
    });

    fireEvent.click(screen.getByRole('button', { name: '新窗口' }));
    expect(openSpy).toHaveBeenCalledWith('', '_blank');
    expect((await screen.findByRole('status')).textContent).toContain('浏览器阻止了新窗口');
    // Active VNC iframe stays mounted and fullscreen stays usable.
    expect(document.querySelector('iframe')?.getAttribute('src')).toBe(url);
    expect(screen.getByRole('button', { name: '全屏' })).toHaveProperty('disabled', false);

    fireEvent.click(screen.getByRole('button', { name: '关闭提示' }));
    expect(screen.queryByText(/浏览器阻止了新窗口/)).toBeNull();
    expect(document.querySelector('iframe')?.getAttribute('src')).toBe(url);

    // Verify pending blank popup is closed if modal closes while fresh token request is still in-flight.
    const pendingPopup = {
      opener: window as Window | null,
      close: vi.fn(),
      location: { replace: vi.fn() },
    };
    openSpy.mockReturnValueOnce(pendingPopup as unknown as Window);
    let resolveSecond!: (value: string) => void;
    const loadUrl = vi
      .fn()
      .mockResolvedValueOnce(url)
      .mockImplementationOnce(() => new Promise<string>((resolve) => { resolveSecond = resolve; }));

    view.rerender(
      <VmVncDialog
        open
        title="pending-popup-vm"
        apiBaseUrl="/api"
        loadUrl={loadUrl}
        onOpenChange={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('iframe')?.getAttribute('src')).toBe(url);
    });
    // Updating title alone must not trigger a VNC reconnect.
    view.rerender(
      <VmVncDialog
        open
        title="pending-popup-vm-renamed"
        apiBaseUrl="/api"
        loadUrl={loadUrl}
        onOpenChange={vi.fn()}
      />,
    );
    expect(loadUrl).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '新窗口' }));
    expect(loadUrl).toHaveBeenCalledTimes(2);

    view.rerender(
      <VmVncDialog
        open={false}
        title="pending-popup-vm-renamed"
        apiBaseUrl="/api"
        loadUrl={loadUrl}
        onOpenChange={vi.fn()}
      />,
    );
    expect(pendingPopup.close).toHaveBeenCalledTimes(1);
    resolveSecond(url);
  });

  it('invokes onExpired at most once when deadline has passed', async () => {
    const onExpired = vi.fn();
    render(
      <VmVncDialog
        open
        title="expired-vm"
        apiBaseUrl="/api"
        initialUrl="/vnc-proxy/vnc_auto.html?token=1"
        deadline={new Date(Date.now() - 1000).toISOString()}
        onExpired={onExpired}
        onOpenChange={vi.fn()}
      />,
    );

    expect((await screen.findByRole('status')).textContent).toContain('本轮靶机使用时间已结束');
    expect(document.querySelector('iframe')).toBeNull();
    expect(onExpired).toHaveBeenCalledTimes(1);
  });

  it('appends scale=true only to same-origin /vnc-proxy URLs without overwriting existing scale or cross-origin URLs', () => {
    const sameOriginLite = `${window.location.origin}/vnc-proxy/vnc_lite.html?path=vnc-proxy%2F%3Ftoken%3Dabc`;
    expect(applyVncEmbedScalingParams(sameOriginLite)).toBe(`${sameOriginLite}&scale=true`);

    const sameOriginPresetScale = `${window.location.origin}/vnc-proxy/vnc_lite.html?token=abc&scale=false`;
    expect(applyVncEmbedScalingParams(sameOriginPresetScale)).toBe(sameOriginPresetScale);

    const aliyunUrl = 'https://g.alicdn.com/aliyun/ecs-console-vnc2/0.0.8/index.html?vncUrl=wss%3A%2F%2Fvnc.example.test';
    expect(applyVncEmbedScalingParams(aliyunUrl)).toBe(aliyunUrl);

    const tencentUrl = 'https://img.qcloud.com/qcloud/app/active_vnc/index.html?instanceVncUrl=wss%3A%2F%2Fvnc.qcloud.test';
    expect(applyVncEmbedScalingParams(tencentUrl)).toBe(tencentUrl);
  });

  it('enhances same-origin noVNC iframe styles, hides #top_bar, wires Ctrl+Alt+Del, and tolerates cross-origin SecurityError', async () => {
    const view = render(
      <VmVncDialog
        open
        title="os-enhance-vm"
        apiBaseUrl="/api"
        initialUrl="/vnc-proxy/vnc_lite.html?path=vnc-proxy%2F%3Ftoken%3Denhance"
        onOpenChange={vi.fn()}
      />,
    );

    const iframe = await waitFor(() => {
      const node = document.querySelector('iframe');
      expect(node).toBeTruthy();
      return node!;
    });

    const iframeDoc = document.implementation.createHTMLDocument('noVNC');
    iframeDoc.body.innerHTML = `
      <div id="top_bar">
        <span id="status">Connected to QEMU (instance-0000004f)</span>
        <button id="sendCtrlAltDelButton" type="button">Send CtrlAltDel</button>
      </div>
      <div id="screen"><canvas width="1280" height="800"></canvas></div>
    `;
    const ctrlAltDelBtn = iframeDoc.getElementById('sendCtrlAltDelButton')!;
    const ctrlAltDelClickSpy = vi.spyOn(ctrlAltDelBtn, 'click');
    const resizeSpy = vi.fn();
    const fakeIframeWindow = {
      Event,
      dispatchEvent: resizeSpy,
      focus: vi.fn(),
    };
    Object.defineProperty(iframe, 'contentDocument', { configurable: true, get: () => iframeDoc });
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, get: () => fakeIframeWindow });

    fireEvent.load(iframe);

    const injectedStyle = iframeDoc.querySelector('style[data-platform-vnc-enhance]');
    expect(injectedStyle).toBeTruthy();
    expect(injectedStyle?.textContent).toContain('overflow: hidden !important');
    expect(injectedStyle?.textContent).toContain('#0d1117');
    expect(injectedStyle?.textContent).toContain('#top_bar { display: none !important; }');
    expect(resizeSpy).toHaveBeenCalled();

    const headerCadButton = await screen.findByRole('button', { name: 'Ctrl+Alt+Del' });
    fireEvent.click(headerCadButton);
    expect(ctrlAltDelClickSpy).toHaveBeenCalledTimes(1);

    // Cross-origin iframe throwing SecurityError on contentDocument/contentWindow must skip silently.
    view.rerender(
      <VmVncDialog
        open
        title="aliyun-cross-origin"
        apiBaseUrl="/api"
        initialUrl="https://g.alicdn.com/aliyun/ecs-console-vnc2/0.0.8/index.html?token=x"
        onOpenChange={vi.fn()}
      />,
    );
    const crossIframe = await waitFor(() => {
      const node = document.querySelector('iframe');
      expect(node?.getAttribute('src')).toContain('g.alicdn.com');
      return node!;
    });
    Object.defineProperty(crossIframe, 'contentDocument', {
      configurable: true,
      get: () => {
        throw new DOMException('Blocked a frame with origin', 'SecurityError');
      },
    });
    Object.defineProperty(crossIframe, 'contentWindow', {
      configurable: true,
      get: () => {
        throw new DOMException('Blocked a frame with origin', 'SecurityError');
      },
    });

    expect(() => fireEvent.load(crossIframe)).not.toThrow();
    expect(screen.queryByRole('button', { name: 'Ctrl+Alt+Del' })).toBeNull();
  });

  it('requests fullscreen on the shell container, renders the slim fullscreen bar, and restores cleanly on exit', async () => {
    render(
      <VmVncDialog
        open
        title="fs-vm"
        apiBaseUrl="/api"
        initialUrl="/vnc-proxy/vnc_lite.html?token=fs-1"
        onOpenChange={vi.fn()}
      />,
    );

    const shell = await waitFor(() => {
      const node = document.querySelector<HTMLElement>('[data-slot="vm-vnc-fullscreen-shell"]');
      expect(node).toBeTruthy();
      return node!;
    });

    let activeFullscreenElement: Element | null = null;
    const fullscreenElementDescriptor = Object.getOwnPropertyDescriptor(document, 'fullscreenElement');
    const exitFullscreenDescriptor = Object.getOwnPropertyDescriptor(document, 'exitFullscreen');

    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => activeFullscreenElement,
    });
    const exitFullscreenMock = vi.fn().mockImplementation(async () => {
      activeFullscreenElement = null;
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    Object.defineProperty(document, 'exitFullscreen', {
      configurable: true,
      value: exitFullscreenMock,
    });
    const requestFullscreenMock = vi.fn().mockImplementation(async () => {
      activeFullscreenElement = shell;
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    Object.defineProperty(shell, 'requestFullscreen', {
      configurable: true,
      value: requestFullscreenMock,
    });

    try {
      fireEvent.click(screen.getByRole('button', { name: '全屏' }));
      expect(requestFullscreenMock).toHaveBeenCalledTimes(1);

      const fsBar = await waitFor(() => {
        const bar = document.querySelector<HTMLElement>('[data-slot="vm-vnc-fullscreen-bar"]');
        expect(bar).toBeTruthy();
        return bar!;
      });
      expect(shell.getAttribute('data-fullscreen')).toBe('true');

      fireEvent.click(within(fsBar).getByRole('button', { name: '退出全屏' }));
      expect(exitFullscreenMock).toHaveBeenCalledTimes(1);

      await waitFor(() => {
        expect(document.querySelector('[data-slot="vm-vnc-fullscreen-bar"]')).toBeNull();
        expect(shell.getAttribute('data-fullscreen')).toBeNull();
      });
      expect(screen.getByRole('button', { name: '全屏' })).toBeTruthy();
    } finally {
      if (fullscreenElementDescriptor) {
        Object.defineProperty(document, 'fullscreenElement', fullscreenElementDescriptor);
      } else {
        delete (document as { fullscreenElement?: unknown }).fullscreenElement;
      }
      if (exitFullscreenDescriptor) {
        Object.defineProperty(document, 'exitFullscreen', exitFullscreenDescriptor);
      } else {
        delete (document as { exitFullscreen?: unknown }).exitFullscreen;
      }
    }
  });
});
