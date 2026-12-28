'use client';
import { createClientUuid } from '@/lib/client-uuid';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { scheduleVisibleTimeout } from '@/lib/visibility-polling';
import { AdminNotice } from '../shared/admin-notice';
import { reason, type useTheoryRequest } from './workspace';

export type LearnerEnvironment = { mode?: 'single' | 'range' | null; canLaunch: boolean; used: number; limit: number; deadline: string; source: 'ready' | 'unavailable' | 'none' };
const messages = { accepted: '开启请求已受理。', creating: '正在创建靶机。', running: '靶机已开启。', needs_review: '开启结果待核验。', released: '本次环境已回收。' };
type LaunchReceipt = { requestId: string; instanceId: string; status: keyof typeof messages };

export function LearnerEnvironmentLaunch({ endpoint, scope, request, environment, hasInstance, waitingForEntry, refresh }: {
  endpoint: string; scope: string; request: ReturnType<typeof useTheoryRequest>['request']; environment: LearnerEnvironment; hasInstance: boolean; waitingForEntry: boolean; refresh: () => void;
}) {
  const storageKey = `learner-environment-launch:${scope}`;
  const [requestId, setRequestId] = useState(() => { try { return sessionStorage.getItem(storageKey); } catch { return null; } });
  const [receipt, setReceipt] = useState<LaunchReceipt | null>(null);
  const [error, setError] = useState('');
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const send = useCallback(async (id: string, method: 'POST' | 'GET') => {
    if (active.current) return;
    if (method === 'POST') {
      try { sessionStorage.setItem(storageKey, id); } catch { setError('无法保存请求编号，请检查浏览器存储后重试。'); return; }
      setRequestId(id); setReceipt(null);
    }
    const controller = new AbortController(); active.current = controller;
    setBusy(true); setMissing(false); setError('');
    try {
      const result = await request<LaunchReceipt>(method === 'POST' ? endpoint : `${endpoint}/launch/${encodeURIComponent(id)}`, method,
        method === 'POST' ? { requestId: id } : undefined, controller.signal);
      if (controller.signal.aborted) return;
      if (result.requestId !== id || !result.instanceId || !Object.hasOwn(messages, result.status)) throw new Error('无法核对原开启请求。');
      setReceipt(result);
      if (result.status === 'running' || result.status === 'released') { sessionStorage.removeItem(storageKey); setRequestId(null); }
      refresh();
    } catch (failure) {
      if (controller.signal.aborted) return;
      setError(reason(failure)); setMissing(method === 'GET' && failure instanceof Error && 'status' in failure && failure.status === 404);
      refresh();
    } finally {
      if (!controller.signal.aborted) { active.current = null; setBusy(false); }
    }
  }, [endpoint, refresh, request, storageKey]);
  useEffect(() => {
    if (!requestId || busy || error || receipt?.status === 'needs_review') return;
    return scheduleVisibleTimeout(() => void send(requestId, 'GET'), receipt ? 4000 : 0);
  }, [requestId, busy, error, receipt, send]);
  const blocked = !environment.canLaunch && !hasInstance && !requestId;
  return <div className="grid gap-2">
    <div className="flex flex-wrap items-center gap-3"><span className="text-sm">已占用实操题名额 <strong className="font-mono">{environment.used} / {environment.limit}</strong> 道</span>
      {!requestId && environment.canLaunch && <Button type="button" size="sm" disabled={busy} onClick={() => void send(createClientUuid(), 'POST')}>开启环境</Button>}
      {!requestId && (blocked || waitingForEntry) && <Button type="button" variant="outline" size="sm" onClick={refresh}>核对环境</Button>}
      {requestId && (error || receipt?.status === 'needs_review') && <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void send(requestId, 'GET')}>核对原开启请求</Button>}
      {missing && requestId && environment.canLaunch && <Button type="button" size="sm" disabled={busy} onClick={() => void send(requestId, 'POST')}>重试原开启请求</Button>}
    </div>
    {error ? <AdminNotice tone="error">{error}</AdminNotice> : receipt && requestId && <p role="status" className="text-sm">{messages[receipt.status]}</p>}
    {waitingForEntry && !requestId && <p className="text-sm text-muted-foreground">正在等待访问地址。</p>}
    {blocked && <p className="text-sm">{environment.source === 'unavailable' ? environment.mode === 'range' ? '本题编排环境暂不可用。' : '本题镜像暂不可用。' : environment.used >= environment.limit ? '名额已满，待其他题目环境确认回收后可重新开启。' : '本题环境当前无法开启。'}</p>}
  </div>;
}
