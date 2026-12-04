'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import type { useTheoryRequest } from './theory/workspace';

export type ClassHostRights = { credentials: boolean; vnc: boolean };
type Props = ClassHostRights & { request: ReturnType<typeof useTheoryRequest>['request']; endpoint: string; name: string;
  nodeId?: string; deadline?: string | null; returnFocusId: string; onClose: () => void };

export function ClassHostDialog({ request, endpoint, name, nodeId, deadline, credentials, vnc, returnFocusId, onClose }: Props) {
  const [login, setLogin] = useState<{ username: string; password: string } | null>(null);
  const [pending, setPending] = useState<'credentials' | 'vnc' | null>(null);
  const [error, setError] = useState('');
  const [expired, setExpired] = useState(false);
  const active = useRef<{ controller: AbortController; popup: Window | null } | null>(null);
  useEffect(() => {
    function clear() {
      active.current?.controller.abort();
      active.current?.popup?.close();
      active.current = null;
    }
    setLogin(null); setError(''); setPending(null); setExpired(false);
    let timer: ReturnType<typeof setTimeout>;
    function checkDeadline() {
      if (!deadline) return;
      const delay = Date.parse(deadline) - Date.now();
      if (delay > 0) timer = setTimeout(checkDeadline, Math.min(delay, 2_147_483_647));
      else { clear(); setLogin(null); setPending(null); setExpired(true); }
    }
    checkDeadline();
    return () => { clearTimeout(timer); clear(); };
  }, [request, endpoint, nodeId, credentials, vnc, deadline]);

  async function access(action: 'credentials' | 'vnc') {
    if (active.current || expired || deadline && Date.parse(deadline) <= Date.now()) return;
    if (action === 'credentials' && login) { setLogin(null); return; }
    const controller = new AbortController();
    const popup = action === 'vnc' ? window.open('about:blank', '_blank') : null;
    if (action === 'vnc' && !popup) { setError('浏览器阻止了新窗口，请允许此站点打开弹窗。'); return; }
    if (popup) popup.opener = null;
    active.current = { controller, popup };
    setError(''); setPending(action);
    const path = `${endpoint}/class-hosts/${action}`;
    const body = nodeId ? { nodeId } : {};
    try {
      if (action === 'credentials') {
        const value = await request<{ username: string; password: string }>(path, 'POST', body, controller.signal);
        if (!controller.signal.aborted) setLogin(value);
      } else {
        const { webTerminalUrl } = await request<{ webTerminalUrl: string }>(path, 'POST', body, controller.signal);
        if (controller.signal.aborted) return;
        const url = new URL(webTerminalUrl);
        if (url.protocol !== 'https:' || url.username || url.password || !['g.alicdn.com', 'img.qcloud.com'].includes(url.host))
          throw new Error('云端返回的控制台地址无效。');
        popup!.location.replace(url.href);
      }
    } catch (failure) {
      popup?.close();
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '靶机连接信息暂时不可用。');
    } finally {
      if (active.current?.controller === controller) { active.current = null; setPending(null); }
    }
  }
  return <AdminDialog open size="compact" title="连接靶机" description={name} returnFocusId={returnFocusId} onOpenChange={open => { if (!open) onClose(); }}>
    <div className="grid gap-3">
      {expired ? <AdminNotice tone="info">本轮靶机使用时间已结束。</AdminNotice> : <div className="flex flex-wrap gap-2">
        {credentials && <Button size="sm" variant="outline" disabled={Boolean(pending)} onClick={() => void access('credentials')}>
          {login ? '隐藏密码' : pending === 'credentials' ? '读取中…' : '查看密码'}</Button>}
        {vnc && <Button size="sm" variant="outline" disabled={Boolean(pending)} onClick={() => void access('vnc')}>
          {pending === 'vnc' ? '连接中…' : '打开 VNC'}</Button>}
      </div>}
      {credentials && login && <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
        <dt>系统账号</dt><dd className="break-all font-mono select-all">{login.username}</dd>
        <dt>系统密码</dt><dd className="break-all whitespace-pre-wrap font-mono select-all">{login.password}</dd>
      </dl>}
      {error && <AdminNotice tone="error">{error}</AdminNotice>}
    </div>
  </AdminDialog>;
}
