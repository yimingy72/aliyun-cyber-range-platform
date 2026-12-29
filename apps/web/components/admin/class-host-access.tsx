'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { getErrorMessage } from '@/lib/ui-utils';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { useAbortController, useLatestRef } from './shared/use-async-helpers';
import type { useTheoryRequest } from './theory/workspace';
import { VmVncDialog } from './vm-vnc-dialog';

export type ClassHostRights = { credentials: boolean; vnc: boolean };
type Props = ClassHostRights & {
  request: ReturnType<typeof useTheoryRequest>['request']; endpoint: string; name: string;
  nodeId?: string; deadline?: string | null; returnFocusId: string; onClose: () => void;
};

export function ClassHostDialog({ request, endpoint, name, nodeId, deadline, credentials, vnc, returnFocusId, onClose }: Props) {
  const [login, setLogin] = useState<{ username: string; password: string } | null>(null);
  const [pending, setPending] = useState<'credentials' | null>(null);
  const [vncOpen, setVncOpen] = useState(false);
  const [error, setError] = useState('');
  const [expired, setExpired] = useState(false);
  const { controllerRef, nextSignal, abort, clear } = useAbortController();
  const requestRef = useLatestRef(request);

  useEffect(() => {
    abort();
    setLogin(null);
    setError('');
    setPending(null);
    setVncOpen(false);
    return () => abort();
  }, [endpoint, nodeId, credentials, vnc, abort]);

  useEffect(() => {
    setExpired(false);
    let timer: ReturnType<typeof setTimeout>;
    function checkDeadline() {
      if (!deadline) return;
      const delay = Date.parse(deadline) - Date.now();
      if (delay > 0) timer = setTimeout(checkDeadline, Math.min(delay, 2_147_483_647));
      else {
        abort();
        setLogin(null);
        setPending(null);
        setExpired(true);
      }
    }
    checkDeadline();
    return () => clearTimeout(timer);
  }, [deadline, abort]);

  async function readCredentials() {
    if (controllerRef.current || expired || (deadline && Date.parse(deadline) <= Date.now())) return;
    if (login) { setLogin(null); return; }
    const controller = nextSignal();
    setError('');
    setPending('credentials');
    try {
      const value = await requestRef.current<{ username: string; password: string }>(
        `${endpoint}/class-hosts/credentials`, 'POST', nodeId ? { nodeId } : {}, controller.signal,
      );
      if (!controller.signal.aborted) setLogin(value);
    } catch (failure) {
      if (!controller.signal.aborted) setError(getErrorMessage(failure, '靶机连接信息暂时不可用。'));
    } finally {
      if (controllerRef.current === controller) {
        clear(controller);
        setPending(null);
      }
    }
  }

  if (vncOpen && vnc) {
    return (
      <VmVncDialog open title={name} apiBaseUrl={resolveAdminApiBaseUrl()} deadline={deadline} returnFocusId={returnFocusId}
        loadUrl={async (signal) => {
          const result = await requestRef.current<{ webTerminalUrl?: string | null; vncUrl?: string | null }>(
            `${endpoint}/class-hosts/vnc`, 'POST', nodeId ? { nodeId } : {}, signal,
          );
          return result.webTerminalUrl ?? result.vncUrl ?? null;
        }}
        onExpired={() => setExpired(true)}
        onOpenChange={(open) => { if (!open) { setVncOpen(false); if (!credentials) onClose(); } }} />
    );
  }

  return (
    <AdminDialog open size="compact" title="连接靶机" description={name} returnFocusId={returnFocusId} onOpenChange={(open) => { if (!open) onClose(); }}>
      <div className="grid gap-3">
        {expired ? <AdminNotice tone="info">本轮靶机使用时间已结束。</AdminNotice> : (
          <div className="flex flex-wrap gap-2">
            {credentials && (
              <Button size="sm" variant="outline" disabled={Boolean(pending)} onClick={() => void readCredentials()}>
                {login ? '隐藏密码' : pending === 'credentials' ? '读取中…' : '查看密码'}
              </Button>
            )}
            {vnc && (
              <Button
                size="sm" variant="outline" disabled={Boolean(pending)}
                onClick={() => {
                  if (!pending && !expired && !(deadline && Date.parse(deadline) <= Date.now())) {
                    setError('');
                    setVncOpen(true);
                  }
                }}
              >
                打开 VNC
              </Button>
            )}
          </div>
        )}
        {credentials && login && (
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
            <dt>系统账号</dt><dd className="break-all font-mono select-all">{login.username}</dd>
            <dt>系统密码</dt><dd className="break-all whitespace-pre-wrap font-mono select-all">{login.password}</dd>
          </dl>
        )}
        {error && <AdminNotice tone="error">{error}</AdminNotice>}
      </div>
    </AdminDialog>
  );
}
