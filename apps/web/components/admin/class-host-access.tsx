'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import type { useTheoryRequest } from './theory/workspace';
import { VmVncDialog } from './vm-vnc-dialog';

export type ClassHostRights = { credentials: boolean; vnc: boolean };
type Props = ClassHostRights & { request: ReturnType<typeof useTheoryRequest>['request']; endpoint: string; name: string;
  nodeId?: string; deadline?: string | null; returnFocusId: string; onClose: () => void };

export function ClassHostDialog({ request, endpoint, name, nodeId, deadline, credentials, vnc, returnFocusId, onClose }: Props) {
  const [login, setLogin] = useState<{ username: string; password: string } | null>(null);
  const [pending, setPending] = useState<'credentials' | null>(null);
  const [vncOpen, setVncOpen] = useState(false);
  const [error, setError] = useState('');
  const [expired, setExpired] = useState(false);
  const active = useRef<AbortController | null>(null);
  const requestRef = useRef(request);
  requestRef.current = request;
  useEffect(() => {
    active.current?.abort();
    active.current = null;
    setLogin(null); setError(''); setPending(null); setVncOpen(false);
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [endpoint, nodeId, credentials, vnc]);

  useEffect(() => {
    setExpired(false);
    let timer: ReturnType<typeof setTimeout>;
    function checkDeadline() {
      if (!deadline) return;
      const delay = Date.parse(deadline) - Date.now();
      if (delay > 0) timer = setTimeout(checkDeadline, Math.min(delay, 2_147_483_647));
      else {
        active.current?.abort();
        active.current = null;
        setLogin(null); setPending(null); setExpired(true);
      }
    }
    checkDeadline();
    return () => { clearTimeout(timer); };
  }, [deadline]);

  async function readCredentials() {
    if (active.current || expired || (deadline && Date.parse(deadline) <= Date.now())) return;
    if (login) { setLogin(null); return; }
    const controller = new AbortController();
    active.current = controller;
    setError(''); setPending('credentials');
    const path = `${endpoint}/class-hosts/credentials`;
    const body = nodeId ? { nodeId } : {};
    try {
      const value = await requestRef.current<{ username: string; password: string }>(path, 'POST', body, controller.signal);
      if (!controller.signal.aborted) setLogin(value);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '靶机连接信息暂时不可用。');
    } finally {
      if (active.current === controller) { active.current = null; setPending(null); }
    }
  }

  function openVncModal() {
    if (pending || expired || (deadline && Date.parse(deadline) <= Date.now())) return;
    setError('');
    setVncOpen(true);
  }

  if (vncOpen && vnc) {
    return (
      <VmVncDialog
        open
        title={name}
        apiBaseUrl={resolveAdminApiBaseUrl()}
        deadline={deadline}
        returnFocusId={returnFocusId}
        loadUrl={async (signal) => {
          const path = `${endpoint}/class-hosts/vnc`;
          const body = nodeId ? { nodeId } : {};
          const result = await requestRef.current<{ webTerminalUrl?: string | null; vncUrl?: string | null }>(path, 'POST', body, signal);
          return result.webTerminalUrl ?? result.vncUrl ?? null;
        }}
        onExpired={() => setExpired(true)}
        onOpenChange={(open) => {
          if (!open) {
            setVncOpen(false);
            if (!credentials) onClose();
          }
        }}
      />
    );
  }

  return <AdminDialog open size="compact" title="连接靶机" description={name} returnFocusId={returnFocusId} onOpenChange={open => { if (!open) onClose(); }}>
    <div className="grid gap-3">
      {expired ? <AdminNotice tone="info">本轮靶机使用时间已结束。</AdminNotice> : <div className="flex flex-wrap gap-2">
        {credentials && <Button size="sm" variant="outline" disabled={Boolean(pending)} onClick={() => void readCredentials()}>
          {login ? '隐藏密码' : pending === 'credentials' ? '读取中…' : '查看密码'}</Button>}
        {vnc && <Button size="sm" variant="outline" disabled={Boolean(pending)} onClick={openVncModal}>
          打开 VNC</Button>}
      </div>}
      {credentials && login && <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
        <dt>系统账号</dt><dd className="break-all font-mono select-all">{login.username}</dd>
        <dt>系统密码</dt><dd className="break-all whitespace-pre-wrap font-mono select-all">{login.password}</dd>
      </dl>}
      {error && <AdminNotice tone="error">{error}</AdminNotice>}
    </div>
  </AdminDialog>;
}
