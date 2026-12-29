'use client';
import { createClientUuid } from '@/lib/client-uuid';

import { useEffect, useRef, useState } from 'react';
import { AdminApiError, createAdminHeaders, readJson } from '@/lib/admin-api';
import { Button } from '@/components/ui/button';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { ContentActivity } from './shared/content-activity';

type Challenge = { code: string; confirmationId: string; idempotencyKey: string;
  summary: { rangeInstanceId: string; name: string; source: 'private' | 'class'; hostCount: number; resourceCount: number } };
export function WorkspaceRangeReleaseDialog({ apiBaseUrl, token, workspaceId, rangeId, onClose, onAccepted }: {
  apiBaseUrl: string; token: string; workspaceId: string; rangeId: string; onClose: () => void; onAccepted: (jobId: string) => void;
}) {
  const [challenge, setChallenge] = useState<Challenge | null>(null), [error, setError] = useState('');
  const [revision, setRevision] = useState(0), [pending, setPending] = useState(false);
  const [key] = useState(() => createClientUuid());
  const url = `${apiBaseUrl}/admin/ranges/${encodeURIComponent(rangeId)}/delegated-release`;
  const flight = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const tokenRef = useRef(token); tokenRef.current = token;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      flight.current?.abort();
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController(); setError(''); setChallenge(null);
    async function preview() {
      const activeToken = tokenRef.current;
      const headers = new Headers(createAdminHeaders(activeToken, workspaceId)); headers.set('x-idempotency-key', key);
      try {
        await readJson(await fetch(url, { method: 'POST', headers, body: '{}', signal: controller.signal }), activeToken);
        if (!controller.signal.aborted && mountedRef.current) setError('上次请求已有回执，请返回实例核对。');
      } catch (failure) {
        if (controller.signal.aborted || !mountedRef.current) return;
        const data = failure instanceof AdminApiError && failure.status === 409 ? failure.details as Challenge : null;
        if (data?.code === 'CONFIRMATION_REQUIRED' && data.idempotencyKey === key && data.confirmationId && data.summary?.rangeInstanceId === rangeId
          && data.summary.hostCount > 0 && data.summary.resourceCount >= data.summary.hostCount) setChallenge(data);
        else setError(failure instanceof Error ? failure.message : '暂时无法核对原编排。');
      }
    }
    void preview(); return () => { controller.abort(); };
  }, [url, workspaceId, rangeId, key, revision]);
  async function confirm() {
    if (!challenge || flight.current) return;
    const controller = new AbortController(); flight.current = controller; setPending(true); setError('');
    const activeToken = tokenRef.current;
    const headers = new Headers(createAdminHeaders(activeToken, workspaceId)); headers.set('x-idempotency-key', key); headers.set('x-confirmation-id', challenge.confirmationId);
    try {
      const reply = await readJson<{ jobId?: string; result?: { jobId?: string } }>(await fetch(url, { method: 'POST', headers, body: '{}', signal: controller.signal }), activeToken);
      const jobId = reply.jobId ?? reply.result?.jobId;
      if (!jobId) throw new Error('原请求结果待核对，请查看实例作业。');
      if (!controller.signal.aborted && mountedRef.current) onAccepted(jobId);
    } catch (failure) {
      if (!controller.signal.aborted && mountedRef.current) setError(failure instanceof Error ? failure.message : '原请求结果待核对。');
    } finally {
      if (flight.current === controller) flight.current = null;
      if (mountedRef.current) setPending(false);
    }
  }
  return <AdminDialog open size="compact" title="回收整套编排" returnFocusId="workspace-range-release" pending={pending} onOpenChange={open => { if (!open) onClose(); }} footer={<>
    <Button variant="outline" disabled={pending} onClick={onClose}>取消</Button>
    {challenge ? <Button variant="destructive" disabled={pending} onClick={() => void confirm()}>确认回收</Button> : error && <Button variant="outline" onClick={() => setRevision(value => value + 1)}>重新核对</Button>}
  </>}>
    {error && <AdminNotice tone="error">{error}</AdminNotice>}
    {challenge ? <div className="grid gap-3"><p><strong>{challenge.summary.name}</strong> 包含 {challenge.summary.hostCount} 台主机，共 {challenge.summary.resourceCount} 项已核验资源。</p>
      <AdminNotice tone="warning">回收后环境数据无法恢复。{challenge.summary.source === 'class' && '已提交答案保留。'}</AdminNotice>
    </div> : !error && <ContentActivity label="正在加载…" />}
  </AdminDialog>;
}
