'use client';

import { useEffect, useRef, useState } from 'react';
import { platformBackup, type PlatformBackupStatus } from '@/lib/admin-api';
import { Button } from '@/components/ui/button';
import { RangeConfigSheet } from '../range-config-sheet';
import { AdminNotice } from '../shared/admin-notice';

const pending = (state?: string) => state === 'checking' || state === 'saving' || state === 'restoring';

export function PlatformBackupSheet({ apiBaseUrl, token, workspaceId, name, bucket, initial, onClose }: {
  apiBaseUrl: string; token: string; workspaceId: string; name: string; bucket?: string; initial?: PlatformBackupStatus; onClose: () => void;
}) {
  const [status, setStatus] = useState(initial);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const sequence = useRef(0);
  const busy = sending || pending(status?.state);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const ticket = sequence.current;
      try {
        const next = await platformBackup(apiBaseUrl, token, workspaceId, 'status');
        if (!active || ticket !== sequence.current) return;
        setStatus(next); setError('');
        if (pending(next.state)) timer = setTimeout(poll, 2000);
      } catch (failure) {
        if (active && ticket === sequence.current) setError(failure instanceof Error ? failure.message : '暂时无法读取备份状态。');
      }
    };
    if (!sending) void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [apiBaseUrl, token, workspaceId, sending]);
  useEffect(() => () => { sequence.current++; }, []);
  async function submit(action: 'discover' | 'backup') {
    if (busy) return;
    const ticket = ++sequence.current;
    setSending(true); setError('');
    try { const next = await platformBackup(apiBaseUrl, token, workspaceId, action); if (sequence.current === ticket) setStatus(next); }
    catch (failure) { if (sequence.current === ticket) setError(failure instanceof Error ? failure.message : '操作暂时无法提交。'); }
    finally { if (sequence.current === ticket) setSending(false); }
  }
  return <RangeConfigSheet open title="平台数据备份" onOpenChange={open => { if (!open) onClose(); }}
    description="备份包含整个平台的业务数据、登录身份、教学文件和靶机状态。新安装绑定同一阿里云账号后会检测并导入备份。"
    footer={<><Button variant="outline" disabled={busy} onClick={() => void submit('discover')}>检测备份</Button>
      <Button disabled={busy || !bucket} onClick={() => void submit('backup')}>备份到 OSS</Button></>}>
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm"><dt>阿里云账号</dt><dd>{name}</dd><dt>存储桶</dt><dd className="break-all font-mono">{bucket || '请先配置私有存储桶'}</dd></dl>
    {error || status?.state === 'failed' ? <AdminNotice tone="error">{error || status?.message}</AdminNotice> :
      status && status.state !== 'idle' ? <p role="status" className="mt-3 text-sm">{status.message}</p> : null}
  </RangeConfigSheet>;
}
