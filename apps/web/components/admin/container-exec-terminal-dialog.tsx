'use client';

import { useEffect, useRef, useState } from 'react';
import { issueOpenStackContainerExecToken, resolveSameOriginProxyApiBaseUrl } from '@/lib/admin-api';
import { AdminDialog } from './shared/admin-dialog';
import './container-exec-terminal.css';

export const CONTAINER_EXEC_WS_PROTOCOL_PREFIX = 'cexec-token.';

const MIN_COLS = 10;
const MAX_COLS = 500;
const MIN_ROWS = 4;
const MAX_ROWS = 200;
const RESIZE_DEBOUNCE_MS = 50;

export function clampTerminalDimensions(cols: number, rows: number): { cols: number; rows: number } {
  const safeCols = Number.isFinite(cols) ? Math.trunc(cols) : 80;
  const safeRows = Number.isFinite(rows) ? Math.trunc(rows) : 24;
  return {
    cols: Math.max(MIN_COLS, Math.min(MAX_COLS, safeCols)),
    rows: Math.max(MIN_ROWS, Math.min(MAX_ROWS, safeRows)),
  };
}

export function buildContainerExecWsConnection(apiBaseUrl: string, wsPath: string, token: string): {
  url: string;
  protocols: [string];
} {
  const normalizedPath = wsPath.startsWith('/') ? wsPath : `/${wsPath}`;
  const effectiveApiBaseUrl = resolveSameOriginProxyApiBaseUrl(apiBaseUrl);
  let wsUrl: string;
  if (/^https?:\/\//i.test(effectiveApiBaseUrl)) {
    const parsed = new URL(effectiveApiBaseUrl);
    const protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    wsUrl = `${protocol}//${parsed.host}${normalizedPath}`;
  } else if (typeof window !== 'undefined' && window.location?.host) {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    wsUrl = `${protocol}//${window.location.host}${normalizedPath}`;
  } else {
    wsUrl = `ws://localhost:3001${normalizedPath}`;
  }
  return {
    url: wsUrl,
    protocols: [`${CONTAINER_EXEC_WS_PROTOCOL_PREFIX}${token}`],
  };
}

type ConnectionState = 'connecting' | 'connected' | 'exited' | 'disconnected' | 'error';

const TERMINAL_THEME = {
  background: '#0d1117',
  foreground: '#e6edf3',
  cursor: '#58a6ff',
  cursorAccent: '#0d1117',
  selectionBackground: 'rgba(88, 166, 255, 0.32)',
  black: '#484f58',
  red: '#ff7b72',
  green: '#3fb950',
  yellow: '#d29922',
  blue: '#58a6ff',
  magenta: '#bc8cff',
  cyan: '#39c5cf',
  white: '#b1bac4',
  brightBlack: '#6e7681',
  brightRed: '#ffa198',
  brightGreen: '#56d364',
  brightYellow: '#e3b341',
  brightBlue: '#79c0ff',
  brightMagenta: '#d2a8ff',
  brightCyan: '#56d4dd',
  brightWhite: '#f0f6fc',
} as const;

export function ContainerExecTerminalDialog({
  apiBaseUrl,
  token,
  instanceId,
  containerLabel,
  nodeKey,
  execTokenPath,
  open,
  onOpenChange,
}: {
  apiBaseUrl: string;
  token: string;
  instanceId: string;
  containerLabel?: string;
  nodeKey?: string;
  execTokenPath?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [mountNode, setMountNode] = useState<HTMLDivElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const terminalFocusRef = useRef<(() => void) | null>(null);
  const connectionStateRef = useRef<ConnectionState>('connecting');
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const hasToken = Boolean(token);

  useEffect(() => {
    if (!open || !mountNode || !hasToken || !instanceId) return;

    let cancelled = false;
    let state: ConnectionState = 'connecting';
    const setConnectionState = (next: ConnectionState) => {
      state = next;
      connectionStateRef.current = next;
    };
    setConnectionState('connecting');
    let lastSentCols = 0;
    let lastSentRows = 0;
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    let rafId: number | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let cleanupTerminal: (() => void) | null = null;

    const closeSocket = (reason = 'client_closed') => {
      const current = wsRef.current;
      wsRef.current = null;
      if (current && (current.readyState === WebSocket.OPEN || current.readyState === WebSocket.CONNECTING)) {
        try {
          current.close(1000, reason);
        } catch {
          // Ignore close error during unmount or reconnect.
        }
      }
    };

    const sendControl = (payload: Record<string, unknown>) => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(payload));
      }
    };

    const sendResize = (cols: number, rows: number, force = false) => {
      const clamped = clampTerminalDimensions(cols, rows);
      if (!force && clamped.cols === lastSentCols && clamped.rows === lastSentRows) {
        return;
      }
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        lastSentCols = clamped.cols;
        lastSentRows = clamped.rows;
        ws.send(JSON.stringify({ type: 'resize', cols: clamped.cols, rows: clamped.rows }));
      }
    };

    void (async () => {
      const [{ Terminal }, { FitAddon }, { WebLinksAddon }] = await Promise.all([
        import('@xterm/xterm'),
        import('@xterm/addon-fit'),
        import('@xterm/addon-web-links'),
      ]);
      if (cancelled) return;

      if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
        Object.defineProperty(window, 'matchMedia', {
          configurable: true,
          writable: true,
          value: (query: string) => ({
            matches: false,
            media: query,
            onchange: null,
            addListener: () => undefined,
            removeListener: () => undefined,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            dispatchEvent: () => false,
          }),
        });
      }

      const isCompactViewport = typeof window !== 'undefined' && window.innerWidth <= 640;
      const terminal = new Terminal({
        cursorBlink: true,
        cursorStyle: 'block',
        convertEol: false,
        scrollback: 5000,
        fontSize: isCompactViewport ? 12 : 13,
        lineHeight: 1.35,
        fontFamily:
          "'JetBrains Mono', 'SFMono-Regular', Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace",
        theme: TERMINAL_THEME,
      });

      const fitAddon = new FitAddon();
      const webLinksAddon = new WebLinksAddon();
      terminal.loadAddon(fitAddon);
      terminal.loadAddon(webLinksAddon);
      terminal.open(mountNode);
      terminalFocusRef.current = () => terminal.focus();

      const fitTerminal = (forceSend = false) => {
        if (cancelled) return;
        try {
          fitAddon.fit();
        } catch {
          // Layout may not be measurable yet in headless/test environments.
        }
        sendResize(terminal.cols, terminal.rows, forceSend);
      };

      terminal.attachCustomKeyEventHandler((event) => {
        if (event.type !== 'keydown') return true;
        const key = event.key.toLowerCase();
        const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent);
        const hasSelection = terminal.hasSelection();

        // Copy: Ctrl+Shift+C, or Cmd+C / Ctrl+C when text is selected (otherwise Ctrl+C sends SIGINT ^C).
        if (
          key === 'c' &&
          ((event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey) ||
            (isMac && event.metaKey && !event.ctrlKey && !event.altKey && hasSelection) ||
            (!isMac && event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey && hasSelection))
        ) {
          const selected = terminal.getSelection();
          if (selected && typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
            void navigator.clipboard.writeText(selected).catch(() => undefined);
            terminal.clearSelection();
            event.preventDefault();
          }
          // When Clipboard API is unavailable (e.g. non-HTTPS LAN), keep selection intact and let native copy run without sending ^C.
          return false;
        }

        // Paste: Ctrl+Shift+V reads clipboard explicitly; Cmd+V / Ctrl+V lets native paste flow into xterm.
        if (key === 'v' && event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey) {
          event.preventDefault();
          if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
            void navigator.clipboard
              .readText()
              .then((text) => {
                if (text) terminal.paste(text);
              })
              .catch(() => undefined);
          }
          return false;
        }
        if (
          key === 'v' &&
          ((isMac && event.metaKey && !event.ctrlKey && !event.altKey) ||
            (!isMac && event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey))
        ) {
          return false;
        }

        return true;
      });

      const onResizeDisposable = terminal.onResize(({ cols, rows }) => {
        sendResize(cols, rows);
      });

      let connectAttempt = 0;

      const connectSession = async () => {
        const attemptId = ++connectAttempt;
        closeSocket('reconnecting');
        setConnectionState('connecting');
        lastSentCols = 0;
        lastSentRows = 0;
        let receivedOutput = false;
        let wroteDisconnectNotice = false;

        terminal.write('\x1b[90m正在连接容器终端...\x1b[0m');

        const clearConnectingHint = () => {
          if (!receivedOutput) {
            receivedOutput = true;
            terminal.write('\r\x1b[2K');
          }
        };

        try {
          const activeToken = tokenRef.current;
          if (!activeToken) {
            throw new Error('登录状态已失效，请重新登录。');
          }
          const issued = await issueOpenStackContainerExecToken(
            apiBaseUrl,
            activeToken,
            instanceId,
            {
              ...(nodeKey ? { nodeKey } : {}),
            },
            execTokenPath,
          );
          if (cancelled || attemptId !== connectAttempt) return;

          const { url, protocols } = buildContainerExecWsConnection(apiBaseUrl, issued.wsPath, issued.token);
          const ws = new WebSocket(url, protocols);
          wsRef.current = ws;

          ws.onopen = () => {
            if (cancelled || attemptId !== connectAttempt) {
              ws.close(1000, 'cancelled');
              return;
            }
            setConnectionState('connected');
            fitTerminal(true);
            terminal.focus();
          };

          ws.onmessage = (event) => {
            if (cancelled || attemptId !== connectAttempt) return;
            const raw = typeof event.data === 'string' ? event.data : '';
            if (!raw) return;
            try {
              const msg = JSON.parse(raw) as
                | { type: 'ready'; sessionId?: string }
                | { type: 'output'; data?: string }
                | { type: 'exit'; exitCode?: number | null }
                | { type: 'error'; message?: string }
                | { type: 'pong' };
              if (msg.type === 'ready') {
                setConnectionState('connected');
                clearConnectingHint();
                fitTerminal(true);
                terminal.focus();
              } else if (msg.type === 'output' && typeof msg.data === 'string') {
                clearConnectingHint();
                terminal.write(msg.data);
              } else if (msg.type === 'exit') {
                clearConnectingHint();
                setConnectionState('exited');
                wroteDisconnectNotice = true;
                terminal.write(
                  `\r\n\x1b[33m[会话已结束（退出码 ${msg.exitCode ?? '未知'}），按 Enter 重新连接]\x1b[0m\r\n`,
                );
              } else if (msg.type === 'error') {
                clearConnectingHint();
                terminal.write(`\r\n\x1b[31m[${msg.message || '容器终端发生错误'}]\x1b[0m\r\n`);
              }
            } catch {
              clearConnectingHint();
              terminal.write(raw);
            }
          };

          ws.onerror = () => {
            if (cancelled || attemptId !== connectAttempt || wroteDisconnectNotice) return;
            clearConnectingHint();
            setConnectionState('error');
            wroteDisconnectNotice = true;
            terminal.write(
              '\r\n\x1b[31m[终端连接异常，请确认容器处于运行中状态]\x1b[0m\r\n\x1b[33m[连接已断开，按 Enter 重新连接]\x1b[0m\r\n',
            );
          };

          ws.onclose = (event) => {
            if (cancelled || attemptId !== connectAttempt || wroteDisconnectNotice) return;
            clearConnectingHint();
            setConnectionState('disconnected');
            wroteDisconnectNotice = true;
            const detail = event.code !== 1000 && event.reason ? `（${event.reason}）` : '';
            terminal.write(`\r\n\x1b[33m[连接已断开${detail}，按 Enter 重新连接]\x1b[0m\r\n`);
          };
        } catch (failure) {
          if (cancelled || attemptId !== connectAttempt) return;
          clearConnectingHint();
          setConnectionState('error');
          const message = failure instanceof Error ? failure.message : '获取容器终端临时令牌失败';
          terminal.write(
            `\r\n\x1b[31m[${message}]\x1b[0m\r\n\x1b[33m[连接已断开，按 Enter 重新连接]\x1b[0m\r\n`,
          );
        }
      };

      const onDataDisposable = terminal.onData((data) => {
        if (state === 'connected') {
          sendControl({ type: 'input', data });
          return;
        }
        if ((state === 'disconnected' || state === 'exited' || state === 'error') && (data === '\r' || data === '\n')) {
          terminal.reset();
          void connectSession();
        }
      });

      if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(() => {
          if (resizeTimer) clearTimeout(resizeTimer);
          resizeTimer = setTimeout(() => {
            resizeTimer = null;
            fitTerminal(false);
          }, RESIZE_DEBOUNCE_MS);
        });
        resizeObserver.observe(mountNode);
      }

      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          fitTerminal(false);
          terminal.focus();
        });
      } else {
        fitTerminal(false);
        terminal.focus();
      }

      cleanupTerminal = () => {
        terminalFocusRef.current = null;
        onDataDisposable.dispose();
        onResizeDisposable.dispose();
        webLinksAddon.dispose();
        fitAddon.dispose();
        terminal.dispose();
      };

      void connectSession();
    })();

    return () => {
      cancelled = true;
      if (resizeTimer) {
        clearTimeout(resizeTimer);
        resizeTimer = null;
      }
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
      }
      closeSocket('client_closed');
      connectionStateRef.current = 'disconnected';
      if (cleanupTerminal) {
        cleanupTerminal();
        cleanupTerminal = null;
      }
    };
  }, [open, mountNode, apiBaseUrl, hasToken, instanceId, nodeKey, execTokenPath]);

  return (
    <AdminDialog
      open={open}
      size="wide"
      className="container-terminal-dialog"
      title={`容器终端 · ${containerLabel || instanceId}`}
      onEscapeKeyDown={(event) => {
        const current = connectionStateRef.current;
        if (
          current === 'connected' ||
          (current === 'connecting' && Boolean(mountNode && document.activeElement && mountNode.contains(document.activeElement)))
        ) {
          event.preventDefault();
        }
      }}
      onOpenChange={(next) => {
        if (!next && wsRef.current) {
          try {
            wsRef.current.close(1000, 'dialog_closed');
          } catch {
            // Ignore close errors.
          }
          wsRef.current = null;
        }
        onOpenChange(next);
      }}
    >
      <div className="container-terminal-frame" onClick={() => terminalFocusRef.current?.()}>
        <div
          ref={setMountNode}
          aria-label="容器交互式终端"
          className="container-terminal-surface"
        />
      </div>
    </AdminDialog>
  );
}
