'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { ContentActivity } from './shared/content-activity';
import { reason, useTheoryRead, type useTheoryRequest } from './theory/workspace';
import { teachingErrorMessage } from './teaching-workspace-scope';

type Rebuild = { releaseFailed?: boolean; state: 'waiting' | 'created' | 'cancelled' | 'needs_review'; destroyJobId: string; createJobId: string | null };
type Context = { kind: 'reset'; nodeId: string } | { kind: 'rebuild'; version: string; canStart: boolean };
const rebuildStates = { waiting: '等待原实例回收并按原题重新创建', created: '新实例已提交创建', cancelled: '重建已取消', needs_review: '原操作待核验' };

export function TeachingEnvironmentRecovery({ context, endpoint, name, deadline, request, onClose, returnFocusId }: {
  context: Context; endpoint: string; name: string; deadline: string; request: ReturnType<typeof useTheoryRequest>['request']; onClose: () => void; returnFocusId: string;
}) {
  const reset = context.kind === 'reset';
  const path = reset ? `${endpoint}/nodes/${encodeURIComponent(context.nodeId)}/reset` : `${endpoint}/rebuild`;
  const preview = useTheoryRead<{ nodeName: string; originalPowerState: string; planDigest: string; dataDiskCount: number; deadline: string }>(request, reset ? `${path}-preview` : null);
  const rebuild = useTheoryRead<{ operation: Rebuild | null }>(request, !reset ? path : null);
  const [typed, setTyped] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<Rebuild | null>(null);
  const [resetJob, setResetJob] = useState('');
  const receipt = result ?? rebuild.data?.operation;
  const read = reset ? preview : rebuild;
  const confirmedName = preview.data?.nodeName ?? name;
  const ready = read.data && !read.error && !resetJob && !receipt && (reset || context.canStart);
  async function submit(retry = false) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      if (context.kind === 'reset') {
        const saved = await request<{ jobId: string }>(path, 'POST', { planDigest: preview.data!.planDigest, confirmedNodeName: typed });
        setResetJob(saved.jobId);
      } else setResult(await request<Rebuild>(retry ? `${path}/retry` : path, 'POST', retry ? undefined : { expectedVersion: context.version, confirmedName: typed }));
    } catch (failure) { setError(teachingErrorMessage(reason(failure), false)); }
    finally { setPending(false); }
  }
  return <AdminDialog open size="compact" title={reset ? '重置节点系统盘' : '按原题重建环境'} returnFocusId={returnFocusId} pending={pending}
    onOpenChange={open => { if (!open) onClose(); }} footer={<>
      <Button variant="outline" onClick={onClose} disabled={pending}>{receipt || resetJob ? '关闭' : '取消'}</Button>
      {ready && <Button variant="destructive" disabled={pending || typed !== confirmedName} onClick={() => void submit()}>{reset ? '确认重置' : '确认回收并重建'}</Button>}
      {receipt?.state === 'needs_review' && <Button variant="outline" disabled={pending} onClick={() => void submit(true)}>核验后重试</Button>}
      {receipt?.state === 'waiting' && <Button variant="outline" onClick={() => { setResult(null); rebuild.retry(); }}>刷新状态</Button>}
    </>}>
    <div className="grid gap-3 text-sm">
      {read.error && <AdminNotice tone="error" actions={<Button size="sm" variant="outline" onClick={read.retry}>重新读取</Button>}>{teachingErrorMessage(read.error, false)}</AdminNotice>}
      {!read.data && !read.error && <ContentActivity label="正在核对原环境" />}
      {ready && <><p>{reset ? `「${confirmedName}」系统盘中的改动将清空。保留 ${preview.data?.dataDiskCount ?? 0} 块数据盘，完成后恢复${preview.data?.originalPowerState === 'Running' ? '开机' : '关机'}。`
        : `「${name}」将回收，学员在原实例上保存的文件会丢失。确认释放后，使用本轮题目绑定的镜像或编排重新创建。`}</p>
        <p>本轮使用截止 <time className="font-mono">{new Date(preview.data?.deadline ?? deadline).toLocaleString('zh-CN')}</time></p>
        <label className="grid gap-1.5">输入完整名称「{confirmedName}」确认<Input value={typed} autoComplete="off" onChange={event => setTyped(event.target.value)} /></label></>}
      {!reset && rebuild.data && !receipt && !context.canStart && <p>此实例没有重建记录。</p>}
      {resetJob && <AdminNotice tone="info">重置请求已受理，可在作业记录查看进度。</AdminNotice>}
      {receipt && <div role="status" className="grid gap-1.5"><strong>{receipt.releaseFailed ? '原实例回收失败，等待核验原作业' : rebuildStates[receipt.state]}</strong><span>原回收作业 <code>{receipt.destroyJobId}</code></span>{receipt.createJobId && <span>新建作业 <code>{receipt.createJobId}</code></span>}</div>}
      {error && <AdminNotice tone="error">{error}</AdminNotice>}
    </div>
  </AdminDialog>;
}
