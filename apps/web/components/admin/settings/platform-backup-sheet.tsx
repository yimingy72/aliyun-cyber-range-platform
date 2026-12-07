'use client';

import { useEffect, useRef, useState } from 'react';
import { platformBackup, type PlatformBackupStatus } from '@/lib/admin-api';
import { cloudRegionLabel } from '@/lib/cloud-region-label';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RangeConfigSheet } from '../range-config-sheet';
import { AdminNotice } from '../shared/admin-notice';

const pending = (state?: string) => state === 'checking' || state === 'saving' || state === 'restoring';

export function PlatformBackupSheet({ apiBaseUrl, token, workspaceId, name, onClose }: {
  apiBaseUrl: string; token: string; workspaceId: string; name: string; onClose: () => void;
}) {
  const [status, setStatus] = useState<PlatformBackupStatus>();
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [editing, setEditing] = useState(false);
  const [bucket, setBucket] = useState('');
  const [region, setRegion] = useState('');
  const sequence = useRef(0);
  const busy = sending || pending(status?.state);
  const location = status?.location;
  const showForm = !!status && (!location || editing);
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
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [apiBaseUrl, token, workspaceId, refresh]);
  useEffect(() => () => { sequence.current++; }, []);

  async function submit(action: 'discover' | 'backup' | 'bind') {
    if (busy || !status) return;
    const ticket = ++sequence.current;
    setSending(true); setError('');
    try {
      const next = await platformBackup(apiBaseUrl, token, workspaceId, action,
        action === 'bind' ? { bucket: bucket.trim(), regionId: region.trim() } : undefined);
      if (sequence.current === ticket) { setStatus(next); setEditing(false); setRefresh(value => value + 1); }
    } catch (failure) {
      if (sequence.current === ticket) setError(failure instanceof Error ? failure.message : '操作暂时无法提交。');
    } finally { if (sequence.current === ticket) setSending(false); }
  }

  return <RangeConfigSheet open title="平台数据备份" returnFocusId={`range-cloud-account-menu-${workspaceId}`} pending={sending} onOpenChange={open => { if (!open) onClose(); }}
    description="绑定后会自动查找桶中最新的完整备份。空白平台会自动导入，已有业务数据的平台会保留现有数据。"
    footer={showForm ? <>
      {location && <Button variant="outline" disabled={sending} onClick={() => { setEditing(false); setError(''); }}>取消</Button>}
      <Button type="submit" form="platform-backup-bucket" disabled={busy || !bucket.trim() || !region.trim()}>绑定并检测备份</Button>
    </> : location ? <><Button variant="outline" disabled={busy} onClick={() => void submit('discover')}>检测备份</Button>
      <Button disabled={busy} onClick={() => void submit('backup')}>备份到 OSS</Button></> : undefined}>
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2 text-sm">
      <dt>阿里云账号</dt><dd className="break-words">{name}</dd>
      {location && !editing && <><dt>备份桶</dt><dd className="flex flex-wrap items-center gap-2"><span className="break-all font-mono">{location.bucket}</span>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => { setBucket(location.bucket); setRegion(location.regionId); setEditing(true); setError(''); }}>更换桶</Button></dd>
        <dt>桶所在地域</dt><dd>{cloudRegionLabel(location.regionId)}{cloudRegionLabel(location.regionId) !== location.regionId && `（${location.regionId}）`}</dd></>}
    </dl>
    {showForm && <form id="platform-backup-bucket" className="mt-4 grid gap-3" onSubmit={event => { event.preventDefault(); void submit('bind'); }}>
      <div className="grid gap-1.5"><Label htmlFor="backup-bucket-name">备份桶名称</Label><Input id="backup-bucket-name" autoComplete="off" required maxLength={63} disabled={busy}
        value={bucket} placeholder="输入已有 OSS 桶的名称" onChange={event => setBucket(event.target.value)} /></div>
      <div className="grid gap-1.5"><Label htmlFor="backup-bucket-region">桶所在地域</Label><Input id="backup-bucket-region" required maxLength={64} disabled={busy}
        value={region} placeholder="例如 cn-beijing" onChange={event => setRegion(event.target.value)} /></div>
    </form>}
    {error ? <div className="mt-3 flex flex-wrap items-center gap-2"><AdminNotice tone="error">{error}</AdminNotice><Button size="sm" variant="outline" onClick={() => setRefresh(value => value + 1)}>刷新状态</Button></div> :
      location && !editing && status?.state === 'failed' ? <AdminNotice tone="error" className="mt-3">{status.message}</AdminNotice> :
      location && !editing && status?.message ? <p role="status" className="mt-3 text-sm">{status.message}</p> : null}
  </RangeConfigSheet>;
}
