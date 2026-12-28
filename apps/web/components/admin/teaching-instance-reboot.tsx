'use client';
import { createClientUuid } from '@/lib/client-uuid';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { AdminNotice } from './shared/admin-notice';

export type RebootReceipt = { requestId: string; status: 'accepted' | 'rejected' | 'needs_review' };
type RebootRequest = <T>(path: string, method?: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
type Original = { requestId: string; expectedVersion: string };
const labels = {
  accepted: '重启请求已受理。',
  rejected: '重启请求已被拒绝。',
  needs_review: '重启结果待核验。',
};

export function TeachingInstanceReboot({ request, instanceId, version, canReboot, operation, scope,
  endpoint = `/admin/teaching/instances/single/${encodeURIComponent(instanceId)}/reboot`, label = '重启', onReceipt }: {
  request: RebootRequest; instanceId: string; version: string;
  canReboot: boolean; operation?: RebootReceipt | null; scope: string;
  endpoint?: string; label?: string; onReceipt?: (receipt: RebootReceipt) => void;
}) {
  const key = endpoint.startsWith('/admin/teaching/')
    ? `teaching-instance-reboot:${scope}:${instanceId}` : `instance-reboot:${scope}:${instanceId}`;
  const [original, setOriginal] = useState<Original | null>(() => {
    try {
      const item = JSON.parse(sessionStorage.getItem(key) ?? 'null');
      return typeof item?.requestId === 'string' && typeof item?.expectedVersion === 'string' ? item : null;
    } catch { return null; }
  });
  const [result, setResult] = useState<RebootReceipt | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [missing, setMissing] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const receipt = result ?? (original && original.requestId !== operation?.requestId ? null : operation);
  const pendingId = original?.requestId ?? (receipt?.status === 'needs_review' ? receipt.requestId : null);
  async function submit(check: boolean) {
    if (active.current || (!check && (!canReboot || receipt?.status === 'needs_review' || original && !missing))) return;
    const command = original ?? { requestId: pendingId ?? createClientUuid(), expectedVersion: version };
    if (check && !pendingId) return;
    if (!check) {
      try { sessionStorage.setItem(key, JSON.stringify(command)); } catch { setError('无法保存请求编号，请检查浏览器存储后重试。'); return; }
      setOriginal(command);
      setResult(null);
    }
    const controller = new AbortController();
    active.current = controller;
    setBusy(true); setError(''); setMissing(false);
    try {
      const checked = check
        ? await request<RebootReceipt>(`${endpoint}/${encodeURIComponent(command.requestId)}`, 'GET', undefined, controller.signal)
        : await request<RebootReceipt>(endpoint, 'POST', command, controller.signal);
      if (controller.signal.aborted) return;
      if (checked.requestId !== command.requestId || !Object.hasOwn(labels, checked.status)) throw new Error('重启回执无法对应原请求。');
      setResult(checked);
      if (checked.status !== 'needs_review') {
        sessionStorage.removeItem(key);
        setOriginal(null);
      }
      onReceipt?.(checked);
    } catch (failure) {
      if (!controller.signal.aborted) {
        const notFound = check && failure instanceof Error && 'status' in failure && failure.status === 404;
        setMissing(Boolean(notFound));
        const message = failure instanceof Error ? failure.message : '暂时无法完成。';
        setError(notFound ? '未查到原请求，可以使用同一编号重新提交。' : `${message} 请核对原请求。`);
      }
    } finally {
      if (!controller.signal.aborted) { active.current = null; setBusy(false); }
    }
  }
  if (!canReboot && !receipt && !original) return null;
  return <div className="grid gap-2">
    {error ? <AdminNotice tone="error">{error}</AdminNotice> : receipt
      ? <AdminNotice tone={receipt.status === 'accepted' ? 'info' : 'warning'}><p>{labels[receipt.status]}</p>
        {receipt.status === 'needs_review' && <p>已暂停此实例的新重启请求。请将请求编号 <code>{receipt.requestId}</code> 提交给管理员，由管理员对照平台操作审计与原云账号的操作记录核实结果。</p>}
      </AdminNotice>
      : original && <AdminNotice tone="info">重启结果待核验。</AdminNotice>}
    <div className="flex flex-wrap gap-2">
      {pendingId && <Button variant="outline" disabled={busy} onClick={() => void submit(true)}>核对原请求</Button>}
      {canReboot && (!original || missing) && receipt?.status !== 'needs_review' && result?.status !== 'accepted' && <Button variant="outline" disabled={busy} onClick={() => void submit(false)}>{original ? '重试原请求' : label}</Button>}
    </div>
  </div>;
}
