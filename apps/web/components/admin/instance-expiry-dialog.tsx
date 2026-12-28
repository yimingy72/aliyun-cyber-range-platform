'use client';
import { createClientUuid } from '@/lib/client-uuid';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { AdminNotice } from './shared/admin-notice';
import { ADMIN_TABLE_WIDTHS } from './shared/admin-data-table';
import styles from './instance-list.module.css';

import React, { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { DateTimePicker } from '@/components/ui/date-time-picker';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useInstanceDialogPolling } from './use-instance-dialog-polling';
import { AdminDialog } from './shared/admin-dialog';
import type { InstancePowerTarget } from '@/lib/admin-types';
import { fetchInstanceExpiry, previewInstanceExpiry, submitInstanceExpiry, verifyInstanceExpiry,
  type ExpiryOperation, type ExpiryPreview, type ExpiryView } from '@/lib/instance-expiry-api';

const time = (value?: string | null) => value ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '未设置';
const localTime = (value: string) => new Date(Date.parse(value) + 8 * 3600_000).toISOString().slice(0, 16);
const states: Record<string, string> = { pending: '等待同步 / 核验', running: '同步中', succeeded: '已生效', failed: '未完成 / 待核验', cancelled: '已取消' };
type Props = { apiBaseUrl: string; token: string; scopeKey: string; target: InstancePowerTarget; name: string; disabled?: boolean;
  returnFocusId?: string; onClose: () => void; onChanged?: () => void };

export function InstanceExpiryDialog(props: Props) {
  return <ExpiryDialogContent key={JSON.stringify([props.apiBaseUrl, props.scopeKey, props.target])} {...props} />;
}

function ExpiryDialogContent({ returnFocusId, apiBaseUrl, token, scopeKey, target, name, disabled, onClose, onChanged }: Props) {
  const [view, setView] = useState<ExpiryView | null>(null), [date, setDate] = useState('');
  const [preview, setPreview] = useState<ExpiryPreview | null>(null);
  const [pending, setPending] = useState(false), [error, setError] = useState<string | null>(null), [notice, setNotice] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState(false), [revision, setRevision] = useState(0);
  const mounted = useRef(true), busy = useRef(false), operation = useRef<ExpiryOperation | null>(null);
  const submission = useRef(new AbortController());
  const tokenRef = useRef(token); tokenRef.current = token;
  const initialized = useRef(false), onChangedRef = useRef(onChanged), signature = useRef('');
  onChangedRef.current = onChanged;
  useEffect(() => { mounted.current = true; submission.current = new AbortController(); return () => { mounted.current = false; submission.current.abort(); }; }, []);
  const readError = useInstanceDialogPolling(JSON.stringify([apiBaseUrl, scopeKey, target.kind, target.id]), revision, busy, {
    read: signal => fetchInstanceExpiry(apiBaseUrl, tokenRef.current, target, signal),
    failureMessage: '读取回收时间失败。',
    receive(result) {
      setView(result);
      if (!initialized.current) {
        const times = [...new Set(result.instances.filter(row => row.status === 'running').map(row => row.expiresAt))];
        if (times.length === 1 && times[0]) setDate(localTime(times[0]));
        initialized.current = true;
      }
      const next = JSON.stringify([result.instances.map(row => [row.id, row.expiresAt]), result.jobs.map(job => [job.id, job.status])]);
      if (signature.current && signature.current !== next) onChangedRef.current?.();
      signature.current = next;
    },
  });

  async function act(run: () => Promise<void>) {
    if (busy.current || disabled) return;
    busy.current = true; setPending(true); setError(null);
    try { await run(); }
    catch (failure) { if (mounted.current) setError(failure instanceof Error ? failure.message : '请求结果未确认，请查看原任务。'); }
    finally { if (mounted.current) { busy.current = false; setPending(false); } }
  }
  async function prepare() {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(date)) throw new Error('请选择完整的新回收时间。');
    const at = new Date(date + ':00+08:00');
    if (!Number.isFinite(at.getTime()) || at.getTime() < Date.now() + 30 * 60_000) throw new Error('新回收时间需至少在 30 分钟后（北京时间）。');
    const result = await previewInstanceExpiry(apiBaseUrl, tokenRef.current, target, at.toISOString());
    if (!mounted.current) return;
    setPreview(result); setNotice(null); operation.current = { idempotencyKey: createClientUuid() };
  }
  async function submit() {
    if (!preview || !operation.current) return;
    try {
      await submitInstanceExpiry(apiBaseUrl, tokenRef.current, preview, operation.current, submission.current.signal);
      if (!mounted.current) return;
      setUncertain(false); setPreview(null);
      setNotice('已提交修改，生效后将更新回收时间。');
      signature.current = ''; setRevision(value => value + 1); onChangedRef.current?.();
    } catch (failure) { if (mounted.current) setUncertain(true); throw failure; }
  }
  async function verify(jobId: string) {
    await verifyInstanceExpiry(apiBaseUrl, tokenRef.current, target, jobId);
    if (!mounted.current) return;
    setNotice('已重新核验任务状态。'); setRevision(value => value + 1);
  }
  const processing = view?.jobs.some(job => ['pending', 'running'].includes(job.status));
  return <AdminDialog open returnFocusId={returnFocusId} title={target.kind.endsWith('_batch') ? '修改整批回收时间' : '修改回收时间'} description={name} pending={pending} onOpenChange={open => { if (!open) onClose(); }}
    footer={<><Button type="button" variant="outline" disabled={pending} onClick={onClose}>关闭</Button>
      {preview ? <><Button type="button" variant="outline" disabled={pending || uncertain} onClick={() => { setPreview(null); }}>返回修改</Button>
        <Button type="button" disabled={pending || disabled} onClick={() => void act(submit)}>{pending ? '正在提交…' : uncertain ? '核对提交结果' : '确认修改'}</Button></>
        : <Button type="button" disabled={pending || disabled || !view || !date || processing} onClick={() => void act(prepare)}>{pending ? '正在核验…' : '预览修改'}</Button>}</>}>
    <div className="space-y-4">
      {(error || readError) ? <AdminNotice tone="error" className="whitespace-pre-wrap">{error || readError}</AdminNotice> : null}
      {notice ? <AdminNotice tone="info">{notice}</AdminNotice> : null}
      {uncertain ? <p className="text-sm text-destructive">提交结果待确认，请核对下方任务状态。</p> : null}
      {!view ? <ContentActivity label="正在读取当前回收时间" /> : null}
      {!preview ? <>
        <div className="space-y-2"><label htmlFor="instance-expiry-time" className="text-sm font-medium">新回收时间（北京时间）</label>
          <DateTimePicker id="instance-expiry-time" aria-label="新回收时间（北京时间）" value={date} disabled={pending || disabled || processing}
            onValueChange={value => { initialized.current = true; setDate(value); setError(null); }} />
          <p className="text-xs text-muted-foreground">至少 30 分钟后。</p></div>
        {view ? <div className="admin-table-scroll max-h-48" role="region" aria-label="当前平台回收时间列表" tabIndex={0}><Table className={`w-full table-fixed ${styles.dialogTable}`}><colgroup><col/><col style={{width:ADMIN_TABLE_WIDTHS.dateTime}}/></colgroup><TableHeader><TableRow><TableHead>实例</TableHead><TableHead>当前回收时间</TableHead></TableRow></TableHeader>
          <TableBody>{view.instances.map(row => <TableRow key={row.id}><TableCell data-label="实例">{row.name}</TableCell><TableCell data-label="当前回收时间" className="font-mono tabular-nums">{time(row.expiresAt)}</TableCell></TableRow>)}</TableBody></Table></div> : null}
      </> : <>
        <div className="rounded-md border bg-muted/30 p-3"><p className="text-sm text-muted-foreground">统一修改为 · 北京时间</p><p className="mt-1 font-semibold">{time(preview.expiresAt)}</p>
          <p className="mt-1 text-sm">影响 {preview.plans.length} 个实例，共 {preview.plans.reduce((sum, plan) => sum + plan.hosts.length, 0)} 台云主机</p></div>
        <div className="admin-table-scroll max-h-48" role="region" aria-label="回收时间变更列表" tabIndex={0}><Table className={`w-full table-fixed ${styles.dialogTable}`}><colgroup><col/><col style={{width:ADMIN_TABLE_WIDTHS.dateTime}}/><col style={{width:ADMIN_TABLE_WIDTHS.status}}/></colgroup><TableHeader><TableRow><TableHead>实例</TableHead><TableHead>原回收时间</TableHead><TableHead>变更</TableHead></TableRow></TableHeader><TableBody>
          {preview.plans.map(plan => <TableRow key={plan.instanceId}><TableCell data-label="实例">{plan.instanceName}</TableCell><TableCell data-label="原回收时间" className="font-mono tabular-nums">{time(plan.expiresAt)}</TableCell>
            <TableCell data-label="变更" className={Date.parse(plan.expiresAt) > Date.parse(preview.expiresAt) ? 'text-destructive' : ''}>{Date.parse(plan.expiresAt) > Date.parse(preview.expiresAt) ? '提前回收' : '延长使用'}</TableCell></TableRow>)}</TableBody></Table></div>
        {preview.skipped.length ? <p className="text-sm text-muted-foreground">不修改：{preview.skipped.map(row => row.name + '（' + row.reason + '）').join('、')}</p> : null}
        <p className="text-sm text-muted-foreground">到点将自动销毁，修改不重启实例。</p>
      </>}
      {view?.jobs.length ? <section aria-label="回收时间修改记录" className="space-y-2 border-t pt-3"><div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">修改记录</h3><Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => setRevision(value => value + 1)}>刷新</Button></div>
        {view.jobs.slice(0, 20).map(job => <details key={job.id} className="text-sm"><summary className="cursor-pointer py-1">{view.instances.find(row => row.id === job.instanceId)?.name ?? job.instanceId} · {states[job.status] ?? job.status}</summary>
          <div className="space-y-2 pb-3 pl-4"><p>申请回收时间：{time(job.requestedExpiresAt)}</p><p className="break-all text-xs text-muted-foreground">任务 {job.id}</p>
            {job.error ? <p className="text-destructive">{job.error}</p> : null}
            {job.status === 'failed' ? <Button type="button" size="sm" variant="outline" disabled={pending || disabled} onClick={() => void act(() => verify(job.id))}>核验原任务</Button> : null}</div></details>)}</section> : null}
    </div>
  </AdminDialog>;
}
