'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { AdminNotice } from './shared/admin-notice';
import { reason, type useTheoryRequest } from './theory/workspace';

export type TeachingPowerAction = 'economical_stop' | 'resume';
type Action = TeachingPowerAction | 'start' | 'stop' | 'reboot' | 'release';
type Command = { action: Action; requestId: string; expectedVersion: string };
const actions = { economical_stop: '节省停机', resume: '恢复开机', start: '恢复开机', stop: '停机', reboot: '重启', release: '销毁靶机' } as const;
const powerStatuses = ['pending', 'running', 'succeeded', 'failed', 'cancelled'] as const;
const lifecycleLabels = {
  accepted: '重启请求已受理。', rejected: '重启请求已被拒绝。', pending_destroy: '销毁请求已受理。',
  destroying: '正在销毁靶机。', destroyed: '靶机已回收。', needs_review: '请求结果待核验。',
} as const;
type Status = typeof powerStatuses[number] | keyof typeof lifecycleLabels;
type Receipt = { action: Action; requestId: string; status: Status };
function pending(status?: Status) {
  return status === 'pending' || status === 'running' || status === 'pending_destroy' || status === 'destroying';
}
function receiptMessage(receipt: Receipt, learner: boolean) {
  const label = actions[receipt.action];
  switch (receipt.status) {
    case 'accepted': return `${label}请求已受理。`;
    case 'rejected': return `${label}请求已被拒绝。`;
    case 'pending': return `${label}请求已受理。`;
    case 'running': return `正在执行${label}。`;
    case 'succeeded': return `${label}已完成。`;
    case 'failed': return `${label}未完成，请${learner ? '核对环境状态' : '核对最近作业'}。`;
    case 'cancelled': return `${label}已取消。`;
    default: return lifecycleLabels[receipt.status];
  }
}

export function TeachingInstancePower({ request, instanceId, version, action, scope, learnerBase, canReboot, canRelease, canRecreate,
  node, range, managedInstance, onCancel, onRefresh }: {
  request: ReturnType<typeof useTheoryRequest>['request']; instanceId: string; version: string;
  action?: TeachingPowerAction | null; scope: string; learnerBase?: string; canReboot?: boolean; canRelease?: boolean;
  canRecreate?: boolean; node?: { canStart: boolean; canStop: boolean }; range?: boolean;
  managedInstance?: { kind: 'power' | 'release' | 'node'; endpoint: string; operation?: Receipt | null; classInstance: boolean;
    initialAction?: Action };
  onCancel?: () => void; onRefresh: () => void;
}) {
  const isNode = !!node;
  const workspaceRelease = managedInstance?.kind === 'release';
  const label = (choice: Action) => choice === 'release' && workspaceRelease ? '回收实例' : choice === 'release' && range ? '销毁整题环境' : actions[choice];
  const endpoint = managedInstance?.endpoint ?? learnerBase ?? `/admin/teaching/instances/single/${encodeURIComponent(instanceId)}`;
  const key = `${managedInstance ? `workspace-instance-${managedInstance.kind}` : learnerBase ? 'learning-instance-power' : 'teaching-instance-power'}:${scope}:${instanceId}`;
  const [command, setCommand] = useState<Command | null>(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(key) ?? 'null');
      if (saved && Object.hasOwn(actions, saved.action) && typeof saved.requestId === 'string'
        && typeof saved.expectedVersion === 'string') return saved;
    } catch { /* An existing server receipt can be recovered without browser storage. */ }
    const operation = managedInstance?.operation;
    return operation && (pending(operation.status) || operation.status === 'needs_review')
      ? { action: operation.action, requestId: operation.requestId, expectedVersion: version } : null;
  });
  const [receipt, setReceipt] = useState<Receipt | null>(managedInstance?.operation ?? null);
  const [receiptVersion, setReceiptVersion] = useState(managedInstance?.operation ? version : '');
  const [confirming, setConfirming] = useState<{ action: Action; version: string } | null>(
    managedInstance?.initialAction ? { action: managedInstance.initialAction, version }
      : managedInstance && action ? { action, version } : workspaceRelease && canRelease ? { action: 'release', version } : null,
  );
  const focusOnCancel = useRef<Action | null>(null);
  const [busy, setBusy] = useState(false);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const run = useCallback(async (original: Command, method: 'GET' | 'POST') => {
    if (active.current) return;
    const lifecycle = !isNode && (original.action === 'reboot' || original.action === 'release');
    if (lifecycle && !learnerBase && !(workspaceRelease && original.action === 'release')) return;
    if (method === 'POST') {
      try { sessionStorage.setItem(key, JSON.stringify(original)); }
      catch { setError('无法保存本次请求，请检查浏览器存储。'); return; }
      setCommand(original); setConfirming(null); setReceipt(null);
    }
    const controller = new AbortController();
    active.current = controller;
    setBusy(true); setError(''); setMissing(false);
    try {
      const target = `${endpoint}/${lifecycle ? original.action : 'power'}`;
      const path = method === 'GET' ? `${target}/${encodeURIComponent(original.requestId)}` : target;
      const body = lifecycle ? { requestId: original.requestId, expectedVersion: original.expectedVersion } : original;
      const result = await request<{ requestId: string; action?: string; jobId?: string; status: Status }>(path, method, method === 'POST' ? body : undefined, controller.signal);
      if (controller.signal.aborted) return;
      const statuses: readonly string[] = original.action === 'release' ? ['pending_destroy','destroying','destroyed','needs_review']
        : original.action === 'reboot' || isNode ? ['accepted','rejected','needs_review'] : powerStatuses;
      if (result.requestId !== original.requestId || !statuses.includes(result.status) || (!lifecycle && result.action !== original.action)
        || (!learnerBase && !isNode && !result.jobId)) throw new Error('回执无法对应原请求。');
      setReceipt({ requestId: result.requestId, action: original.action, status: result.status });
      setReceiptVersion(original.expectedVersion);
      if (method === 'POST' || !pending(result.status)) onRefresh();
      if (!pending(result.status) && result.status !== 'needs_review') { sessionStorage.removeItem(key); setCommand(null); }
    } catch (failure) {
      if (controller.signal.aborted) return;
      const absent = method === 'GET' && failure instanceof Error && 'status' in failure && failure.status === 404;
      setMissing(absent); setError(absent ? '未查到原请求。核对当前实例状态后可继续。' : reason(failure));
    } finally {
      if (!controller.signal.aborted) { active.current = null; setBusy(false); }
    }
  }, [endpoint, isNode, key, learnerBase, onRefresh, request, workspaceRelease]);
  useEffect(() => {
    if (!command || busy || error || receipt?.status === 'needs_review') return;
    const timer = window.setTimeout(() => void run(command, 'GET'), receipt ? 4000 : 0);
    return () => window.clearTimeout(timer);
  }, [busy, command, error, receipt, run]);

  const allowed: Action[] = action ? [action] : [];
  if (node?.canStart) allowed.push('start');
  if (node?.canStop) allowed.push('stop');
  if ((learnerBase || managedInstance?.kind === 'node') && canReboot) allowed.push('reboot');
  if ((learnerBase || workspaceRelease) && canRelease) allowed.push('release');
  if (!allowed.length && !command && !receipt) {
    return managedInstance ? <AdminNotice tone="info">实例状态已更新，请关闭后核对列表。</AdminNotice> : null;
  }
  const selection = confirming && confirming.version === version && allowed.includes(confirming.action) ? confirming.action : null;
  const commandName = command?.action === 'release' ? '销毁' : command?.action === 'reboot' ? '重启' : '电源';
  const privateInstance = managedInstance && !managedInstance.classInstance;
  const caution = selection === 'release' && workspaceRelease
    ? `将回收主机和随实例磁盘，实例上的文件和配置无法恢复。${managedInstance.classInstance ? '学员已保存的答案会保留。' : ''}`
    : selection === 'release' && range ? '销毁将回收本题全部节点，各节点上的文件和配置无法恢复。回收完成后才释放名额，已保存的答案保留。'
    : selection === 'release' && canRecreate ? '销毁后，本机文件和配置无法恢复。确认回收后，可在本轮有效期和题目名额内重新开启。已保存的答案保留，截止时间不变。'
    : selection === 'release' ? '销毁后，这台靶机上的文件和配置将无法恢复，当前不支持重新创建。已保存的答案保留，本轮截止时间不变。'
    : selection === 'reboot' ? '重启会中断当前连接，未保存的数据可能丢失。'
    : selection === 'stop' ? '停机会中断这个节点的连接。整题仍占用名额，截止时间不变。'
    : selection === 'start' && isNode ? '将启动原节点。作答截止时间照常。'
    : selection === 'economical_stop' ? privateInstance
      ? '停机会中断当前连接。磁盘保留，原回收时间照常。'
      : '停机将断开当前连接并丢失未保存到磁盘的数据。环境继续占用名额，作答截止时间照常。'
    : privateInstance ? '原实例开机后，请核对公网 IP。回收时间照常。'
      : learnerBase ? '将恢复这台靶机，作答截止时间照常。' : '恢复原实例后请核对 IP 地址。作答截止时间照常。';
  return <div className="grid gap-2">
    {error ? <AdminNotice tone="error">{error}</AdminNotice> : receipt && <AdminNotice tone={['failed','cancelled','needs_review','rejected'].includes(receipt.status) ? 'warning' : 'info'}>{receiptMessage(receipt, !!learnerBase)}</AdminNotice>}
    {selection && <AdminNotice tone="warning">{caution}</AdminNotice>}
    <div className={`flex flex-wrap gap-2${managedInstance ? ' justify-end' : ''}`}>
      {command && <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(command, 'GET')}>核对原{commandName}请求</Button>}
      {command && missing && allowed.includes(command.action) && version === command.expectedVersion
        && <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(command, 'POST')}>重试原{commandName}请求</Button>}
      {command && missing && version !== command.expectedVersion && <Button size="sm" variant="outline" onClick={() => {
        sessionStorage.removeItem(key); setCommand(null); setError(''); onRefresh();
      }}>返回当前状态</Button>}
      {!command && (selection ? <>
        <Button size="sm" variant="outline" onClick={() => {
          if (onCancel) onCancel();
          else { focusOnCancel.current = selection; setConfirming(null); }
        }}>取消</Button>
        <Button size="sm" variant={selection === 'release' ? 'destructive' : 'default'} onClick={() => void run({ action: selection, expectedVersion: version, requestId: crypto.randomUUID() }, 'POST')}>确认{label(selection)}</Button>
      </> : allowed.filter(next => isNode || receipt?.action !== next || receiptVersion !== version || receipt.status === 'rejected').map(next => <Button key={next} size="sm" variant="outline" ref={button => {
        if (button && focusOnCancel.current === next) { focusOnCancel.current = null; button.focus({ preventScroll: true }); }
      }} onClick={() => { setError(''); setConfirming({ action: next, version }); }}>{label(next)}</Button>))}
    </div>
  </div>;
}
