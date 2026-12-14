'use client';

import { useEffect, useRef, useState } from 'react';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import type { InstancePowerPreview } from '@/lib/admin-types';
import { cancelInstancePowerSchedule, fetchInstancePower, previewInstancePower, submitInstancePower } from '@/lib/instance-power-api';
import { previewInstanceExpiry, submitInstanceExpiry, type ExpiryPreview, type ExpiryOperation } from '@/lib/instance-expiry-api';
import { DateTimePicker } from '@/components/ui/date-time-picker';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { TeachingConfigSheet } from './teaching-config-sheet';
import { AdminNotice } from './shared/admin-notice';
import { RecordsTable, Paging, reason, useTheoryRead, type PageData, type useTheoryRequest } from './theory/workspace';
import type { TeachingInstanceRow } from './teaching-instances-screen';
import styles from './teaching-lists.module.css';

const labels = { release: '回收环境', economical_stop: '节省停机', resume: '恢复开机', reboot: '重启', start: '节点开机', stop: '节点停机', node_reboot: '节点重启', schedule_stop: '预约停机', schedule_resume: '预约开机', cancel_schedule: '取消预约', expiry: '修改回收时间' } as const;
export type TeachingBulkAction = keyof typeof labels;
type Action = TeachingBulkAction;
const isTiming = (action: Action) => action === 'schedule_stop' || action === 'schedule_resume' || action === 'cancel_schedule' || action === 'expiry';
type TimingPlan = ({ preview: ExpiryPreview | InstancePowerPreview } | { schedule: { instanceId: string; scheduleId: string; revision: number; at: string } }) & { operation: ExpiryOperation };
type Target = { key: string; instanceId: string; name: string; username: string; version: string; path: string; action: Action; eligible: boolean; requestId: string };
type Receipt = { text: string; retry?: 'lookup' | 'submit' };
type Request = ReturnType<typeof useTheoryRequest>['request'];
type NodeView = { version: string; nodes: { id: string; name: string; canStart: boolean; canStop: boolean; canReboot: boolean }[] };
const columns = [
  { id: 'selected', label: '选择', priority: 'primary', width: '8%', minWidth: '3rem' },
  { id: 'name', label: '操作对象', priority: 'primary', width: '40%', minWidth: '8rem', align: 'left' },
  { id: 'username', label: '学员', priority: 'secondary', width: '24%', minWidth: '7rem', align: 'left' },
  { id: 'status', label: '处理状态', priority: 'primary', width: '28%', minWidth: '7.5rem', align: 'left' },
] as const;
const resultColumns = [
  { id: 'name', label: '操作对象', priority: 'primary', width: '44%', minWidth: '8rem', align: 'left' },
  { id: 'username', label: '学员', priority: 'secondary', width: '26%', minWidth: '7rem', align: 'left' },
  { id: 'status', label: '处理状态', priority: 'primary', width: '30%', minWidth: '7.5rem', align: 'left' },
] as const;

function bulkTarget(item: Pick<Target, 'name' | 'username'>) {
  return <div className="grid gap-1 whitespace-normal wrap-anywhere">
    <span>{item.name}</span>
    <span className="text-xs text-muted-foreground @min-[45rem]:hidden">{item.username}</span>
  </div>;
}

async function runByInstance(items: Target[], signal: AbortSignal, processItem: (item: Target) => Promise<void>) {
  const groups = new Map<string, Target[]>();
  for (const item of items) {
    const group = groups.get(item.instanceId);
    if (group) group.push(item);
    else groups.set(item.instanceId, [item]);
  }
  // One worker owns each instance until its selected nodes have reported in order.
  const remaining = groups.values();
  async function nextInstance() {
    for (const group of remaining) {
      for (const item of group) {
        if (signal.aborted) return;
        await processItem(item);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(groups.size, 4) }, nextInstance));
}

function wireAction(action: Action) { return action === 'node_reboot' ? 'reboot' : action; }
function isNodeAction(action: Action) { return action === 'start' || action === 'stop' || action === 'node_reboot'; }
function impact(action: Action) {
  if (action === 'cancel_schedule') return '将取消清单里尚未执行的预约，已经变更的预约需要重新核对。';
  if (action === 'expiry') return '缩短回收时间会提前结束学员的使用，延长时间受本轮作答、班级和任务期限限制。';
  if (action === 'schedule_stop' || action === 'schedule_resume') return '到点会再次核对学生的使用期限和当前授权。已有预约将由新时间替换。';
  if (action === 'release') return '回收会删除所选环境及其中的文件，学员已提交的答案保留。';
  if (action === 'resume' || action === 'start') return '将启动所选主机并继续计费，学员作答时间照常。';
  return '所选主机的连接会中断，学员未保存的工作可能丢失。';
}

function receiptText(status: string) {
  const states: Record<string, string> = { accepted: '已受理', pending: '已受理', running: '执行中', succeeded: '已完成',
    pending_destroy: '回收已受理', destroying: '回收中', destroyed: '已回收', failed: '作业失败，请查看原作业',
    rejected: '未派发，请重新核对', needs_review: '结果待核验', cancelled: '已取消' };
  return states[status];
}

export function TeachingInstanceBulk({ mode, taskId, classId, actions, request, token, onClose, onChanged }: {
  mode: 'single' | 'range'; taskId: string; classId: string; actions: Action[]; request: Request; token: string; onClose: () => void; onChanged: () => void;
}) {
  const [action, setAction] = useState(actions[0]);
  const [page, setPage] = useState(1);
  const [date, setDate] = useState('');
  const [timingPlans, setTimingPlans] = useState(new Map<string, TimingPlan | string>());
  const [host, setHost] = useState<TeachingInstanceRow | null>(null);
  const [picked, setPicked] = useState(new Map<string, Target>());
  const [stage, setStage] = useState<'select' | 'review' | 'receipts'>('select');
  const [receipts, setReceipts] = useState(new Map<string, Receipt>());
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const endpoint = `/admin/teaching/instances/${mode}`;
  const query = new URLSearchParams({ taskId, classId, view: 'current', page: String(page), pageSize: '20' });
  const directory = useTheoryRead<PageData<TeachingInstanceRow>>(request, stage === 'select' && !host ? `${endpoint}?${query}` : null);
  const nodes = useTheoryRead<NodeView>(request, stage === 'select' && host ? `${endpoint}/${encodeURIComponent(host.id)}/node-power` : null);
  const rows = directory.data?.items.filter(row => row.classId === classId && row.taskId === taskId);
  const eligible = (row: TeachingInstanceRow) => {
    if (isTiming(action)) return row.status === 'running' && Date.parse(row.deadline) > Date.now();
    if (action === 'release') return ['running', 'destroy_failed'].includes(row.status) && !['pending', 'running'].includes(row.job?.status ?? '');
    if (action === 'reboot') return row.canReboot === true;
    return row.powerAction === action;
  };
  function target(row: TeachingInstanceRow, node?: NodeView['nodes'][number]): Target {
    const base = `${endpoint}/${encodeURIComponent(row.id)}`;
    const nodeAllowed = node && (action === 'start' ? node.canStart : action === 'stop' ? node.canStop : node.canReboot);
    return { key: JSON.stringify([row.id, node?.id]), instanceId: row.id, name: node ? `${row.name} / ${node.name || node.id}` : row.name,
      username: row.username, action, version: node ? nodes.data!.version : row.version, requestId: '',
      eligible: node ? Boolean(nodeAllowed) : eligible(row), path: node ? `${base}/nodes/${encodeURIComponent(node.id)}/power`
        : `${base}/${action === 'release' || action === 'reboot' ? action : 'power'}` };
  }
  function toggle(item: Target, checked: boolean) {
    setPicked(previous => {
      const next = new Map(previous);
      if (checked) next.set(item.key, { ...item, requestId: crypto.randomUUID() }); else next.delete(item.key);
      return next;
    });
  }
  const selected = [...picked.values()];
  const at = date ? new Date(`${date}:00+08:00`) : null;
  const timed = isTiming(action);
  const needsDate = timed && action !== 'cancel_schedule';
  async function review() {
    if (!timed) { setStage('review'); return; }
    if (active.current || needsDate && !(at && at.valueOf() > Date.now())) return;
    const controller = new AbortController(); active.current = controller; setBusy(true);
    const plans = new Map<string, TimingPlan | string>();
    try {
      await runByInstance(selected.filter(item => item.eligible), controller.signal, async item => {
        const target = { kind: 'single' as const, id: item.instanceId, classTiming: true as const };
        try {
          const base = resolveAdminApiBaseUrl();
          const operation = { idempotencyKey: crypto.randomUUID() };
          if (action === 'cancel_schedule') {
            const view = await fetchInstancePower(base, token, target, controller.signal);
            const schedule = view.instances.find(row => row.id === item.instanceId)?.powerControl?.schedule;
            if (!schedule || schedule.status !== 'scheduled') plans.set(item.key, '没有可取消的预约');
            else plans.set(item.key, { operation, schedule: { instanceId: item.instanceId, scheduleId: schedule.id, revision: schedule.revision, at: schedule.at } });
            return;
          }
          const instant = at!.toISOString();
          const preview = action === 'expiry' ? await previewInstanceExpiry(base, token, target, instant, controller.signal)
            : await previewInstancePower(base, token, target, action === 'schedule_resume' ? 'resume' : 'economical_stop', instant, controller.signal);
          if (preview.plans.length !== 1 || preview.plans[0].instanceId !== target.id || !preview.target.classTiming || preview.target.id !== target.id)
            throw new Error('预览与所选班级实例不匹配。');
          plans.set(item.key, { preview, operation });
        } catch (error) { plans.set(item.key, reason(error)); }
      });
      if (!controller.signal.aborted) { setTimingPlans(plans); setStage('review'); }
    } finally { if (!controller.signal.aborted) { setBusy(false); active.current = null; } }
  }
  function skipReason(item: Target) {
    const plan = timingPlans.get(item.key);
    return !item.eligible ? '状态不适用' : timed && typeof plan === 'string' ? plan : null;
  }
  async function submit(items: Target[], lookup = false) {
    if (active.current || !actions.includes(action)) return;
    const controller = new AbortController(); active.current = controller; setBusy(true); setStage('receipts');
    const advancedVersions = new Map<string, { from: string; to: string }>();
    try {
      await runByInstance(items, controller.signal, async item => {
        let receipt: Receipt;
        const skip = skipReason(item);
        if (skip) receipt = { text: `已跳过，${skip}` };
        else if (isTiming(item.action)) {
          const plan = timingPlans.get(item.key);
          if (!plan || typeof plan === 'string') receipt = { text: '已跳过，请重新预览' };
          else try {
            const base = resolveAdminApiBaseUrl();
            if ('schedule' in plan) {
              const { instanceId, scheduleId, revision } = plan.schedule;
              await cancelInstancePowerSchedule(base, token, { kind: 'single', id: instanceId, classTiming: true }, [{ instanceId, scheduleId, revision }], plan.operation, controller.signal);
              receipt = { text: '已取消预约' };
            } else {
              const saved = 'action' in plan.preview ? await submitInstancePower(base, token, plan.preview, plan.operation, controller.signal)
                : await submitInstanceExpiry(base, token, plan.preview, plan.operation, controller.signal);
              const value = 'result' in saved && saved.result && typeof saved.result === 'object' ? saved.result : saved;
              const status = 'status' in value ? value.status : undefined;
              receipt = { text: status === 'scheduled' ? '已预约' : status === 'accepted' ? '改期已受理' : '结果待核对' };
            }
          } catch (error) { receipt = { text: reason(error), retry: 'submit' }; }
        } else try {
          const read = lookup && item.action !== 'release';
          const advance = isNodeAction(item.action) ? advancedVersions.get(item.instanceId) : undefined;
          const expectedVersion = advance?.from === item.version ? advance.to : item.version;
          if (!read && expectedVersion !== item.version) setPicked(previous => new Map(previous).set(item.key, { ...item, version: expectedVersion }));
          const body = item.action === 'release' ? { expectedVersion } : {
            expectedVersion, requestId: item.requestId, ...(item.action === 'reboot' ? {} : { action: wireAction(item.action) }),
          };
          const result = await request<{ status: string; requestId?: string; jobId?: string; nextVersion?: string }>(
            read ? `${item.path}/${encodeURIComponent(item.requestId)}` : item.path, read ? 'GET' : 'POST', read ? undefined : body, controller.signal);
          const status = receiptText(result.status);
          if (!status || (item.action === 'release' ? !result.jobId : result.requestId !== item.requestId)) throw new Error('回执与操作对象不匹配。');
          // Only this operation's successful compare-and-set can advance siblings on the same instance.
          if (isNodeAction(item.action) && result.status === 'accepted' && result.nextVersion)
            advancedVersions.set(item.instanceId, { from: item.version, to: result.nextVersion });
          receipt = { text: status, retry: result.status === 'needs_review' ? 'lookup' : undefined };
        } catch (failure) {
          if (controller.signal.aborted) return;
          const http = failure instanceof Error && 'status' in failure ? failure.status : undefined;
          receipt = { text: reason(failure), retry: readRetry(http, lookup, item.action) };
        }
        if (!controller.signal.aborted) setReceipts(previous => new Map(previous).set(item.key, receipt));
      });
      if (!controller.signal.aborted) onChanged();
    } finally { if (!controller.signal.aborted) { active.current = null; setBusy(false); } }
  }
  const selectingNodes = isNodeAction(action);
  const browsingHosts = stage === 'select' && selectingNodes && !host;
  const targets = stage !== 'select' ? selected : host ? nodes.data?.nodes.map(node => target(host, node)) : rows?.map(row => target(row));
  const eligibleCount = selected.filter(item => !skipReason(item)).length;
  return <TeachingConfigSheet title="批量操作教学实例" pending={busy} onClose={onClose} returnFocusId="teaching-bulk-open" footer={<>
    {stage === 'select' && <Button disabled={busy || !selected.some(item => item.eligible) || needsDate && !(at && at.valueOf() > Date.now())} onClick={() => void review()}>核对所选对象（{selected.length}）</Button>}
    {stage === 'review' && <><Button variant="outline" onClick={() => setStage('select')}>返回选择</Button>
      <Button disabled={!eligibleCount} variant={action === 'release' ? 'destructive' : 'default'} onClick={() => void submit(selected)}>确认{labels[action]}</Button></>}
    {stage === 'receipts' && <Button variant="outline" disabled={busy} onClick={onClose}>完成</Button>}
  </>}>
    <div className="grid gap-3">
      {stage === 'select' && <div className="flex flex-wrap items-center gap-2"><Select disabled={busy} value={action} onValueChange={value => {
        setAction(value as Action); setHost(null); setPicked(new Map()); setTimingPlans(new Map()); setPage(1);
      }}><SelectTrigger aria-label="批量动作" className="w-40"><SelectValue /></SelectTrigger><SelectContent>
        {actions.map(choice => <SelectItem key={choice} value={choice}>{labels[choice]}</SelectItem>)}
      </SelectContent></Select>{needsDate && <label className="flex items-center gap-2 text-sm">北京时间<DateTimePicker aria-label="批量操作时间" value={date} disabled={busy} onValueChange={setDate} /></label>}{host && <Button variant="outline" onClick={() => setHost(null)}>返回环境列表</Button>}</div>}
      {stage === 'review' && <AdminNotice tone="warning">{impact(action)} {needsDate && `${date.replace('T', ' ')}（北京时间）。`}本次{labels[action]} {eligibleCount} 项，跳过 {selected.length - eligibleCount} 项。</AdminNotice>}
      <div className={`admin-table-scroll max-h-[50dvh] ${styles.list}`} role="region" aria-label="批量操作列表" tabIndex={0}>
      {browsingHosts ? <RecordsTable label="选择编排环境" columns={resultColumns} rows={rows} error={directory.error} retry={directory.retry} empty="当前任务暂无编排实例" id={row => row.id}
        cell={(row, key) => key === 'name' ? bulkTarget(row) : key === 'username' ? row.username : <Button size="xs" variant="link" disabled={row.status !== 'running'} onClick={() => setHost(row)}>选择节点</Button>} />
      : <RecordsTable label={stage === 'receipts' ? '逐项操作回执' : '批量操作对象'} columns={stage === 'select' ? columns : resultColumns} rows={targets}
        error={stage === 'select' ? (host ? nodes.error : directory.error) : undefined} retry={host ? nodes.retry : directory.retry} empty="当前范围暂无操作对象" id={item => item.key}
        cell={(item, key) => {
          if (key === 'selected') return <Checkbox aria-label={`选择 ${item.username} ${item.name}`} disabled={busy} checked={picked.has(item.key)} onCheckedChange={checked => toggle(item, checked === true)} />;
          if (key === 'name') return bulkTarget(item);
          if (key === 'username') return item.username;
          const receipt = receipts.get(item.key);
          if (stage !== 'receipts') {
            const skip = skipReason(item), plan = timingPlans.get(item.key);
            if (skip) return <span className="whitespace-normal wrap-anywhere">将跳过，{skip}</span>;
            if (stage === 'review' && plan && typeof plan !== 'string') {
              if ('schedule' in plan) return `取消 ${new Date(plan.schedule.at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })} 的预约`;
              if ('replacingSchedule' in plan.preview && plan.preview.replacingSchedule) return '替换原预约';
            }
            return labels[action];
          }
          return <div className="flex flex-wrap items-center gap-2 whitespace-normal wrap-anywhere"><span>{receipt?.text ?? '等待处理'}</span>{receipt?.retry && <Button size="xs" variant="link" disabled={busy}
            onClick={() => void submit([item], receipt.retry === 'lookup')}>{receipt.retry === 'lookup' ? '核对原回执' : '重试原请求'}</Button>}</div>;
        }} />}
      </div>
      {stage === 'select' && !host && directory.data && directory.data.total > 20 && <Paging label="操作对象分页" page={page} pageSize={20} total={directory.data.total} onPageSelect={setPage} />}
    </div>
  </TeachingConfigSheet>;
}

function readRetry(status: unknown, lookup: boolean, action: Action): Receipt['retry'] {
  if (status === 403 || status === 409 || status === 400 || status === 404 && !lookup) return undefined;
  if (action === 'release' || lookup && status === 404) return 'submit';
  return 'lookup';
}
