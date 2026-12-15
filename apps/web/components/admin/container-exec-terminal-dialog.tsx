'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw, Send, Terminal, Trash2 } from 'lucide-react';
import { issueOpenStackContainerExecToken } from '@/lib/admin-api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';

export const CONTAINER_EXEC_WS_PROTOCOL_PREFIX = 'cexec-token.';

export function buildContainerExecWsConnection(apiBaseUrl: string, wsPath: string, token: string): {
  url: string;
  protocols: [string];
} {
  const normalizedPath = wsPath.startsWith('/') ? wsPath : `/${wsPath}`;
  let wsUrl: string;
  if (/^https?:\/\//i.test(apiBaseUrl)) {
    const parsed = new URL(apiBaseUrl);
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

const MAX_OUTPUT_CHARS = 80_000;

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
  const [status, setStatus] = useState<ConnectionState>('connecting');
  const [output, setOutput] = useState('');
  const [error, setError] = useState('');
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [commandInput, setCommandInput] = useState('');
  const [reconnectSeq, setReconnectSeq] = useState(0);

  const wsRef = useRef<WebSocket | null>(null);
  const viewportRef = useRef<HTMLPreElement | null>(null);

  const appendOutput = useCallback((chunk: string) => {
    setOutput(prev => {
      const next = prev + chunk;
      return next.length > MAX_OUTPUT_CHARS ? next.slice(next.length - MAX_OUTPUT_CHARS) : next;
    });
  }, []);

  const sendControl = useCallback((payload: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }, []);

  const measureAndResize = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const cols = Math.max(40, Math.min(240, Math.floor((el.clientWidth || 720) / 8.2)));
    const rows = Math.max(12, Math.min(80, Math.floor((el.clientHeight || 360) / 18)));
    sendControl({ type: 'resize', cols, rows });
  }, [sendControl]);

  useEffect(() => {
    if (!open || !token || !instanceId) return;
    let cancelled = false;
    setStatus('connecting');
    setOutput('');
    setError('');
    setExitCode(null);

    const closeSocket = () => {
      const current = wsRef.current;
      wsRef.current = null;
      if (current && (current.readyState === WebSocket.OPEN || current.readyState === WebSocket.CONNECTING)) {
        try {
          current.close(1000, 'client_closed');
        } catch {
          // Ignore close error during unmount.
        }
      }
    };

    void (async () => {
      try {
        const issued = await issueOpenStackContainerExecToken(
          apiBaseUrl,
          token,
          instanceId,
          {
            ...(nodeKey ? { nodeKey } : {}),
          },
          execTokenPath,
        );
        if (cancelled) return;
        const { url, protocols } = buildContainerExecWsConnection(apiBaseUrl, issued.wsPath, issued.token);
        const ws = new WebSocket(url, protocols);
        wsRef.current = ws;

        ws.onopen = () => {
          if (cancelled) {
            ws.close(1000, 'cancelled');
            return;
          }
          setStatus('connected');
          measureAndResize();
        };

        ws.onmessage = event => {
          if (cancelled) return;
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
              setStatus('connected');
              measureAndResize();
            } else if (msg.type === 'output' && typeof msg.data === 'string') {
              appendOutput(msg.data);
            } else if (msg.type === 'exit') {
              setExitCode(msg.exitCode ?? null);
              setStatus('exited');
            } else if (msg.type === 'error') {
              setError(msg.message || '容器终端发生错误。');
            }
          } catch {
            appendOutput(raw);
          }
        };

        ws.onerror = () => {
          if (cancelled) return;
          setStatus('error');
          setError('容器 WebSocket 连接异常，请确认容器处于运行中状态后重试。');
        };

        ws.onclose = event => {
          if (cancelled) return;
          setStatus(prev => (prev === 'exited' || prev === 'error' ? prev : 'disconnected'));
          if (event.code !== 1000 && event.reason) {
            setError(prev => prev || `终端连接已断开（${event.code}: ${event.reason}）。`);
          }
        };
      } catch (failure) {
        if (cancelled) return;
        setStatus('error');
        setError(failure instanceof Error ? failure.message : '获取容器终端临时令牌失败。');
      }
    })();

    return () => {
      cancelled = true;
      closeSocket();
    };
  }, [open, apiBaseUrl, token, instanceId, nodeKey, execTokenPath, reconnectSeq, appendOutput, measureAndResize]);

  useEffect(() => {
    if (!open || typeof ResizeObserver === 'undefined') return;
    const el = viewportRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => measureAndResize());
    observer.observe(el);
    return () => observer.disconnect();
  }, [open, measureAndResize]);

  useEffect(() => {
    const el = viewportRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [output]);

  function handleKeyDown(event: React.KeyboardEvent<HTMLPreElement>) {
    if (status !== 'connected') return;
    if (event.ctrlKey && !event.altKey && !event.metaKey) {
      const key = event.key.toLowerCase();
      if (key === 'c') {
        event.preventDefault();
        sendControl({ type: 'input', data: '\x03' });
        return;
      }
      if (key === 'd') {
        event.preventDefault();
        sendControl({ type: 'input', data: '\x04' });
        return;
      }
      if (key === 'l') {
        event.preventDefault();
        sendControl({ type: 'input', data: '\x0c' });
        return;
      }
      return;
    }
    if (event.metaKey || event.altKey) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      sendControl({ type: 'input', data: '\r' });
    } else if (event.key === 'Backspace') {
      event.preventDefault();
      sendControl({ type: 'input', data: '\x7f' });
    } else if (event.key === 'Tab') {
      event.preventDefault();
      sendControl({ type: 'input', data: '\t' });
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      sendControl({ type: 'input', data: '\x1b[A' });
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      sendControl({ type: 'input', data: '\x1b[B' });
    } else if (event.key.length === 1) {
      event.preventDefault();
      sendControl({ type: 'input', data: event.key });
    }
  }

  function sendCommandLine() {
    if (status !== 'connected') return;
    sendControl({ type: 'input', data: `${commandInput}\r` });
    setCommandInput('');
  }

  const statusText: Record<ConnectionState, string> = {
    connecting: '正在建立安全终端连接…',
    connected: '已连接',
    exited: `会话已结束（退出码 ${exitCode ?? '未知'}）`,
    disconnected: '连接已断开',
    error: '连接失败',
  };

  return (
    <AdminDialog
      open={open}
      size="wide"
      title={`容器终端 · ${containerLabel || instanceId}`}
      description="交互式容器终端，支持键盘直接输入与命令行发送。"
      onOpenChange={next => {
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
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Terminal aria-hidden="true" className="size-3.5" />
            <span role="status">{statusText[status]}</span>
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => setOutput('')}>
              <Trash2 aria-hidden="true" className="size-3.5" />
              清屏
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setReconnectSeq(seq => seq + 1)}
            >
              <RefreshCw aria-hidden="true" className="size-3.5" />
              重新连接
            </Button>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              关闭
            </Button>
          </div>
        </div>
      }
    >
      <div className="grid gap-3">
        {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}
        <pre
          ref={viewportRef}
          tabIndex={0}
          aria-label="容器终端输出区"
          onKeyDown={handleKeyDown}
          className="h-80 w-full overflow-auto rounded-[var(--radius)] border border-slate-700 bg-slate-950 p-3 font-mono text-xs leading-5 text-slate-100 whitespace-pre-wrap break-all focus:outline-none focus:ring-2 focus:ring-ring"
        >
          {output || (status === 'connecting' ? '正在连接到容器终端...\n' : '终端已就绪，点击此处直接键入或在下方输入命令。\n')}
        </pre>
        <form
          className="flex items-center gap-2"
          onSubmit={e => {
            e.preventDefault();
            sendCommandLine();
          }}
        >
          <Input
            aria-label="终端命令输入"
            disabled={status !== 'connected'}
            placeholder="输入命令并回车执行（或直接点击上方终端区域交互输入）"
            className="font-mono text-xs"
            value={commandInput}
            onChange={e => setCommandInput(e.target.value)}
          />
          <Button type="submit" size="sm" disabled={status !== 'connected'}>
            <Send aria-hidden="true" className="size-3.5" />
            发送
          </Button>
        </form>
      </div>
    </AdminDialog>
  );
}
