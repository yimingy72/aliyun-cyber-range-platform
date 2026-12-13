'use client';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DateTimePicker } from '@/components/ui/date-time-picker';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import type { InstancePowerAction, InstancePowerControl, InstancePowerPreview, InstancePowerTarget, InstancePowerView } from '@/lib/admin-types';
import { cancelInstancePowerSchedule, fetchInstancePower, previewInstancePower, submitInstancePower, verifyInstancePowerJob, type PowerOperation } from '@/lib/instance-power-api';
import { formatInstancePowerTime as time } from '@/lib/instance-power-state';
import { ADMIN_TABLE_WIDTHS } from './shared/admin-data-table';
import { useInstanceDialogPolling } from './use-instance-dialog-polling';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import styles from './instance-list.module.css';

export type InstancePowerMode = 'stop' | 'schedule' | 'schedule-resume' | 'resume' | 'manage';
export type InstancePowerDialogProps = {
  apiBaseUrl: string;
  token: string | null;
  scopeKey: string;
  returnFocusId?: string;
  target: InstancePowerTarget;
  name: string;
  disabled?: boolean;
  onChanged?: () => void;
};

const STATE: Record<string, string> = { running: '运行中', economical_stopped: '节省停机', stopped_standard: '普通停机（未节省）', partial: '部分主机状态不同', unknown: '启停结果待核验', stopping: '节省停机中', starting: '恢复开机中' };
const JOB: Record<string, string> = { pending: '等待执行 / 核验', running: '正在处理', succeeded: '已核验完成', failed: '失败或待核验', cancelled: '已取消' };
const SCHEDULE: Record<string, string> = { scheduled: '已预约', queued: '已进入执行队列', succeeded: '已执行并核验', failed: '预约未完成', cancelled: '已取消' };

function instancePowerLabel(control?: InstancePowerControl | null) {
  return control ? STATE[control.phase ?? control.state] ?? '启停待核验' : null;
}

function hostPowerLabel(host: InstancePowerPreview['plans'][number]['hosts'][number]) {
  if (host.originalStatus === 'Running') return '运行中';
  if (host.originalStatus === 'Stopped') return host.originalStoppedMode === 'StopCharging' ? '节省停机' : '普通停机';
  return '待核验';
}

export function InstancePowerDialog({ apiBaseUrl, token, scopeKey, target, name, returnFocusId, disabled, onChanged, initialMode, onClose, allowSchedule = true, scheduleOnly, scheduleResume }: InstancePowerDialogProps & { token: string; initialMode: InstancePowerMode; onClose: () => void; allowSchedule?: boolean; scheduleOnly?: boolean; scheduleResume?: boolean }) {
  const [mode, setMode] = useState(initialMode), [view, setView] = useState<InstancePowerView | null>(null);
  const [date, setDate] = useState(''), [preview, setPreview] = useState<InstancePowerPreview | null>(null), [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(false), [error, setError] = useState<string | null>(null), [notice, setNotice] = useState<string | null>(null);
  const [cancelSelection, setCancelSelection] = useState<InstancePowerView['instances'] | null>(null), [attempt, setAttempt] = useState(0), [uncertain, setUncertain] = useState(false);
  const operation = useRef<PowerOperation | null>(null), busy = useRef(false), generation = useRef(0), changedRef = useRef(onChanged);
  changedRef.current = onChanged;
  const scope = JSON.stringify([apiBaseUrl, token, scopeKey, target.kind, target.id]), scopeRef = useRef(scope); scopeRef.current = scope;
  const lastStatus = useRef('');
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; ++generation.current; }; }, []);
  useEffect(() => { ++generation.current; busy.current = false; setPending(false); setPreview(null); setConfirmed(false); operation.current = null; setView(null); setError(null); setNotice(null); setUncertain(false); lastStatus.current = ''; }, [scope]);
  const readError = useInstanceDialogPolling(scope, attempt, busy, {
    read: signal => fetchInstancePower(apiBaseUrl, token, target, signal),
    failureMessage: '启停任务读取失败。',
    receive(result) {
      setView(result);
      const signature = JSON.stringify([result.jobs.map(job => [job.id, job.status]), result.instances.map(({ id, powerControl }) =>
        [id, powerControl?.state, powerControl?.phase, powerControl?.schedule?.id, powerControl?.schedule?.revision, powerControl?.schedule?.status])]);
      if (lastStatus.current && lastStatus.current !== signature) changedRef.current?.();
      lastStatus.current = signature;
    },
  });

  async function act(run: () => Promise<void>) {
    if (busy.current || disabled) return;
    const request = ++generation.current;
    busy.current = true; setPending(true); setError(null);
    try { await run(); }
    catch (failure) { if (request === generation.current && scopeRef.current === scope) setError(failure instanceof Error ? failure.message : '任务结果未确认，请先读取原任务。'); }
    finally { if (request === generation.current && scopeRef.current === scope) { busy.current = false; setPending(false); } }
  }
  const scheduling = mode === 'schedule' || mode === 'schedule-resume';
  const resuming = mode === 'resume' || mode === 'schedule-resume';
  const actionLabel = resuming ? '恢复开机' : '节省停机';

  async function prepare() {
    const request = generation.current;
    const action: InstancePowerAction = resuming ? 'resume' : 'economical_stop';
    let at: string | undefined;
    if (scheduling) {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(date)) throw new Error('请选定完整预约时间（北京时间）。');
      const instant = new Date(date + ':00+08:00');
      if (!Number.isFinite(instant.getTime()) || instant.getTime() <= Date.now()) throw new Error('预约时间必须在未来。');
      at = instant.toISOString();
    }
    const scopeAtRequest = scope;
    const result = await previewInstancePower(apiBaseUrl, token, target, action, at);
    if (!mounted.current || request !== generation.current || scopeRef.current !== scopeAtRequest) return;
    setPreview(result); setConfirmed(false); operation.current = { idempotencyKey: crypto.randomUUID() };
  }
  async function submit() {
    if (!preview || !confirmed || !operation.current || uncertain) return;
    const request = generation.current;
    try {
      await submitInstancePower(apiBaseUrl, token, preview, operation.current);
      if (!mounted.current || request !== generation.current || scopeRef.current !== scope) return;
      setNotice(preview.scheduledAt ? '预约已保存，届时会重新核验原实例。原到期时间未改变。' : '启停任务已受理；以逐台云端核验结果为准，不代表现在已经停止计费或已开机。');
      lastStatus.current = ''; setPreview(null); setMode('manage'); setAttempt(value => value + 1); changedRef.current?.();
    } catch (failure) { if (mounted.current && request === generation.current && scopeRef.current === scope) setUncertain(true); throw failure; }
  }
  const schedules = view?.instances.filter(instance => instance.powerControl?.schedule?.status === 'scheduled') ?? [];
  async function cancel() {
    const request = generation.current;
    if (!cancelSelection) return;
    await cancelInstancePowerSchedule(apiBaseUrl, token, target, cancelSelection.map(instance => ({ instanceId: instance.id, scheduleId: instance.powerControl!.schedule!.id, revision: instance.powerControl!.schedule!.revision })), { idempotencyKey: crypto.randomUUID() });
    if (!mounted.current || request !== generation.current || scopeRef.current !== scope) return;
    lastStatus.current = ''; setCancelSelection(null); setNotice('已取消所选启停预约。'); setAttempt(value => value + 1); changedRef.current?.();
  }
  async function verify(jobId: string) {
    const request = generation.current;
    await verifyInstancePowerJob(apiBaseUrl, token, target, jobId);
    if (!mounted.current || request !== generation.current || scopeRef.current !== scope) return;
    setNotice('已请求核验原任务，不会补发停机或开机。'); setAttempt(value => value + 1);
  }
  function switchMode(next: InstancePowerMode) {
    setMode(next); setPreview(null); setConfirmed(false); setUncertain(false); operation.current = null;
  }
  return <>
    <AdminDialog open returnFocusId={returnFocusId} onOpenChange={open => !open && onClose()} pending={pending} title={`${mode === 'manage' ? (scheduleOnly ? '管理启停预约' : '启停任务') : scheduling ? `预约${actionLabel}` : mode === 'resume' ? '恢复原实例开机' : '立即节省停机'} · ${name}`} size="wide"
      description="只控制原 ECS 启停，不销毁主机、磁盘或靶场网络。所有预约时间均为北京时间（UTC+08:00）。"
      footer={<><Button variant="outline" type="button" disabled={pending} onClick={onClose}>关闭</Button>
        {mode !== 'manage' ? preview ? <Button type="button" disabled={pending || !confirmed || uncertain} onClick={() => void act(submit)}>{pending ? '提交中…' : scheduling ? '确认保存预约' : mode === 'resume' ? '确认恢复开机' : '确认节省停机'}</Button>
          : <Button type="button" disabled={pending || scheduling && !date} onClick={() => void act(prepare)}>{pending ? '核验中…' : '核对目标与影响'}</Button> : null}</>}>
      <div className="space-y-4 [overflow-wrap:anywhere]">
        {(error || readError) ? <AdminNotice tone="error">{error || readError}</AdminNotice> : null}
        {notice ? <AdminNotice tone="info">{notice}</AdminNotice> : null}
        {uncertain ? <div className="space-y-2 text-sm"><p>提交结果尚需核对，请先查看原任务，不要新建重复请求。</p><Button variant="outline" type="button" onClick={() => { setMode('manage'); setAttempt(value => value + 1); }}>查询原任务</Button></div> : null}
        {scheduling ? <label className="block space-y-2"><span className="text-sm font-medium">一次性预约时间 · 北京时间</span><DateTimePicker aria-label={`${actionLabel}预约时间`} value={date} disabled={pending} onValueChange={value => { setDate(value); setPreview(null); setConfirmed(false); }} /><p className="text-xs text-muted-foreground">支持修改、取消。到点遇到其他任务会等待最多 5 分钟；错过窗口会标记未执行，不会无限延后补发。</p></label> : null}
        <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground empty:hidden">{(preview?.warnings ?? (resuming ? [] : view?.warnings) ?? []).map(warning => <li key={warning}>{warning}</li>)}</ul>
        {preview ? <section aria-label="启停操作确认清单" className="space-y-3 border-t pt-3">
          <h3 className="font-semibold">将处理 {preview.plans.length} 个实例 / {preview.plans.reduce((count, plan) => count + plan.hosts.length, 0)} 台 ECS</h3>
          {preview.scheduledAt ? <p>预约执行：{time(preview.scheduledAt)}</p> : null}
          {preview.replacingSchedule ? <p className="text-sm">本次将替换所列实例已有的未来预约，不新增第二份预约。</p> : null}
          <div className="admin-table-scroll max-h-64" role="region" aria-label="实例启停影响清单" tabIndex={0}>
            <Table className={`w-full table-fixed ${styles.dialogTable}`}>
              <colgroup><col/>{!scheduleOnly && <col style={{width:'26%'}}/>}<col style={{width:ADMIN_TABLE_WIDTHS.status}}/><col style={{width:ADMIN_TABLE_WIDTHS.dateTime}}/></colgroup>
              <TableHeader><TableRow><TableHead>实例 / 节点</TableHead>{!scheduleOnly && <TableHead>原云主机 ID</TableHead>}<TableHead>当前启停</TableHead><TableHead>原到期时间</TableHead></TableRow></TableHeader>
              <TableBody>{preview.plans.flatMap(plan => plan.hosts.map(host => <TableRow key={plan.instanceId + host.nodeId}>
                <TableCell data-label="实例 / 节点">{plan.instanceName} / {host.name}</TableCell>
                {!scheduleOnly && <TableCell data-label="原云主机 ID" className="font-mono">{host.instanceId}</TableCell>}
                <TableCell data-label="当前启停">{hostPowerLabel(host)}</TableCell><TableCell data-label="原到期时间" className="font-mono tabular-nums">{time(plan.expiresAt)}</TableCell>
              </TableRow>))}</TableBody>
            </Table>
          </div>
          {preview.skipped.length ? <p className="text-xs text-muted-foreground">跳过已回收 / 创建失败记录：{preview.skipped.map(item => item.name).join('、')}</p> : null}
          <label className="flex items-start gap-2 text-sm"><Checkbox checked={confirmed} onCheckedChange={value => setConfirmed(value === true)} aria-label="确认启停操作影响" /><span>{resuming ? '已核对开机时间和实例，接受开机后产生的费用。' : '我已核对以上准确目标与时间，接受断开连接、剩余费用和再次开机可能失败的影响。'}</span></label>
        </section> : null}
        {mode === 'manage' ? <>
          <div className="flex flex-wrap gap-2">{allowSchedule && <Button type="button" variant="outline" disabled={pending} onClick={() => switchMode(scheduleResume ? 'schedule-resume' : 'schedule')}>新建 / 修改预约</Button>}{!scheduleOnly && <Button type="button" variant="outline" disabled={pending} onClick={() => switchMode('resume')}>恢复开机</Button>}
            {allowSchedule && schedules.length ? <Button type="button" variant="outline" disabled={pending} onClick={() => setCancelSelection(schedules)}>取消所列预约（{schedules.length} 项）</Button> : null}
            <Button type="button" variant="outline" disabled={pending} onClick={() => setAttempt(value => value + 1)}>刷新状态</Button></div>
          {!view ? <ContentActivity label="正在读取启停任务" /> : <div className="admin-table-scroll max-h-56" role="region" aria-label="实例启停状态列表" tabIndex={0}><Table className={`table-fixed ${styles.dialogTable}`}><colgroup><col/><col style={{width:'28%'}}/><col style={{width:'40%'}}/></colgroup><TableHeader><TableRow><TableHead>实例</TableHead><TableHead>启停状态</TableHead><TableHead>预约</TableHead></TableRow></TableHeader><TableBody>{view.instances.map(instance => <TableRow key={instance.id}>
            <TableCell data-label="实例">{instance.name}</TableCell><TableCell data-label="启停状态"><div>{instancePowerLabel(instance.powerControl) ?? '未记录节省停机'}{instance.powerControl?.error ? <p className="text-destructive">{instance.powerControl.error}</p> : null}</div></TableCell>
            <TableCell data-label="预约"><div>{instance.powerControl?.schedule ? <>{instance.powerControl.schedule.action === 'resume' ? '恢复开机' : '节省停机'} · {SCHEDULE[instance.powerControl.schedule.status]} · {time(instance.powerControl.schedule.at)}<p>{instance.powerControl.schedule.message}</p></> : '无预约'}</div></TableCell></TableRow>)}</TableBody></Table></div>}
          {!scheduleOnly && <section className="space-y-3" aria-label="启停任务记录"><h3 className="font-semibold">原任务及逐台核验记录</h3>
            {view && !view.jobs.length ? <p className="text-sm text-muted-foreground">尚无执行任务。未来预约会在到点时进入队列，服务重启不会丢失预约。</p> : null}
            {view?.jobs.slice(0, 20).map(job => <details key={job.id} className="border-t pt-2"><summary className="cursor-pointer text-sm">{job.action === 'economical_stop' ? '节省停机' : '恢复开机'} · {JOB[job.status] ?? job.status} · {time(job.createdAt)}</summary>
              <div className="space-y-2 py-2 text-sm"><p className="break-all">任务 ID：{job.id}</p>{job.error ? <p className="text-destructive">{job.error}</p> : null}
                {job.steps.map((step, index) => <p key={step.name + index} className="break-all">{step.name}：{step.message}</p>)}
                {job.status === 'failed' ? <Button type="button" variant="outline" disabled={pending} onClick={() => void act(() => verify(job.id))}>核验原任务</Button> : null}
              </div></details>)}
          </section>}
        </> : null}
      </div>
    </AdminDialog>
    {cancelSelection ? <AdminDialog open title="取消启停预约" description={`将取消以下 ${cancelSelection.length} 个实例的预约。`} pending={pending} onOpenChange={open => { if (!open) setCancelSelection(null); }} footer={<><Button type="button" variant="outline" disabled={pending} onClick={() => setCancelSelection(null)}>返回</Button><Button type="button" variant="destructive" disabled={pending} onClick={() => void act(cancel)}>确认取消预约</Button></>}>
      <ul className="list-disc pl-5 text-sm">{cancelSelection.map(instance => <li key={instance.id}>{instance.name} · {instance.powerControl!.schedule!.action === 'resume' ? '恢复开机' : '节省停机'} · {time(instance.powerControl!.schedule!.at)}</li>)}</ul>
    </AdminDialog> : null}
  </>;
}
