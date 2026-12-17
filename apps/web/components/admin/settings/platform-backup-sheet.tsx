'use client';

import { useEffect, useRef, useState } from 'react';
import { platformBackup, type PlatformBackupStatus } from '@/lib/admin-api';
import { formatAdminDateTime } from '@/lib/admin-screen';
import type { CloudProvider } from '@/lib/admin-types';
import { cloudRegionLabel } from '@/lib/cloud-region-label';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cloudProviderLabel } from '../cloud-workspace-provider';
import { RangeConfigSheet } from '../range-config-sheet';
import { AdminNotice } from '../shared/admin-notice';

const pending = (state?: string) => state === 'checking' || state === 'saving' || state === 'restoring';

export function PlatformBackupSheet({ apiBaseUrl, token, workspaceId, name, provider = 'alibaba_cloud', onClose }: {
  apiBaseUrl: string; token: string; workspaceId: string; name: string; provider?: CloudProvider; onClose: () => void;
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
  const isOpenStack = provider === 'openstack' || status?.storageMode === 'swift' || status?.storageMode === 'local';
  const storageMode = status?.storageMode ?? (isOpenStack ? 'local' : 'oss');
  const location = status?.location;
  const showForm = isOpenStack ? editing : !!status && (!location || editing);
  const backups = status?.backups ?? [];
  const latestBackup = backups[0] ?? null;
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

  const storageModeLabel = storageMode === 'swift' ? 'Swift 对象存储' : storageMode === 'local' ? '本地目录备份' : '阿里云 OSS';

  return <RangeConfigSheet open title="平台数据备份" returnFocusId={`range-cloud-account-menu-${workspaceId}`} pending={sending} onOpenChange={open => { if (!open) onClose(); }}
    description={isOpenStack
      ? '支持 OpenStack Swift 对象存储与本地目录快照备份，可随时触发手动备份或绑定 Swift 备份容器。'
      : '绑定后会自动查找桶中最新的完整备份。空白平台会自动导入，已有业务数据的平台会保留现有数据。'}
    footer={showForm ? <>
      {(location || isOpenStack) && <Button variant="outline" disabled={sending} onClick={() => { setEditing(false); setError(''); }}>取消</Button>}
      <Button type="submit" form="platform-backup-bucket" disabled={busy || !bucket.trim() || !region.trim()}>
        {isOpenStack ? '保存 Swift 容器' : '绑定并检测备份'}
      </Button>
    </> : isOpenStack ? <>
      <Button variant="outline" disabled={busy} onClick={() => void submit('discover')}>检测备份</Button>
      <Button disabled={busy} onClick={() => void submit('backup')}>
        {storageMode === 'swift' ? '立即备份并同步 Swift' : '立即备份'}
      </Button>
    </> : location ? <><Button variant="outline" disabled={busy} onClick={() => void submit('discover')}>检测备份</Button>
      <Button disabled={busy} onClick={() => void submit('backup')}>备份到 OSS</Button></> : undefined}>
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2 text-sm">
      <dt>{isOpenStack ? 'OpenStack 账号' : `${cloudProviderLabel(provider)}账号`}</dt><dd className="break-words">{name}</dd>
      {status && <><dt>存储模式</dt><dd><Badge variant="secondary">{storageModeLabel}</Badge></dd></>}
      {isOpenStack && status?.backupDir && <><dt>本地目录</dt><dd className="break-all font-mono text-xs">{status.backupDir}</dd></>}
      {isOpenStack && !editing && <>
        <dt>Swift 容器</dt>
        <dd className="flex flex-wrap items-center gap-2">
          <span className="break-all font-mono text-xs">{status?.swiftContainer || '未绑定（仅本地保留）'}</span>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => {
            setBucket(status?.swiftContainer || '');
            setRegion(location?.regionId || 'RegionOne');
            setEditing(true);
            setError('');
          }}>{status?.swiftContainer ? '更换容器' : '绑定 Swift 容器'}</Button>
        </dd>
      </>}
      {!isOpenStack && location && !editing && <><dt>备份桶</dt><dd className="flex flex-wrap items-center gap-2"><span className="break-all font-mono">{location.bucket}</span>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => { setBucket(location.bucket); setRegion(location.regionId); setEditing(true); setError(''); }}>更换桶</Button></dd>
        <dt>桶所在地域</dt><dd>{cloudRegionLabel(location.regionId)}{cloudRegionLabel(location.regionId) !== location.regionId && `（${location.regionId}）`}</dd></>}
      {latestBackup && <><dt>最新备份</dt><dd className="font-mono text-xs tabular-nums">{formatAdminDateTime(latestBackup.createdAt)}（{latestBackup.timestamp}）</dd></>}
    </dl>
    {showForm && <form id="platform-backup-bucket" className="mt-4 grid gap-3" onSubmit={event => { event.preventDefault(); void submit('bind'); }}>
      <div className="grid gap-1.5"><Label htmlFor="backup-bucket-name">{isOpenStack ? 'Swift 备份容器名称' : '备份桶名称'}</Label><Input id="backup-bucket-name" autoComplete="off" required maxLength={isOpenStack ? 128 : 63} disabled={busy}
        value={bucket} placeholder={isOpenStack ? '输入 Swift 容器名称（如 cyber-range-backups）' : '输入已有 OSS 桶的名称'} onChange={event => setBucket(event.target.value)} /></div>
      <div className="grid gap-1.5"><Label htmlFor="backup-bucket-region">{isOpenStack ? 'OpenStack 区域（Region）' : '桶所在地域'}</Label><Input id="backup-bucket-region" required maxLength={64} disabled={busy}
        value={region} placeholder={isOpenStack ? '例如 RegionOne' : '例如 cn-beijing'} onChange={event => setRegion(event.target.value)} /></div>
    </form>}
    {isOpenStack && backups.length > 0 && !editing ? (
      <div className="mt-4 grid gap-2">
        <h4 className="text-xs font-medium text-muted-foreground">已有备份（共 {backups.length} 份）</h4>
        <ul className="grid max-h-48 gap-1.5 overflow-y-auto rounded-[var(--radius)] border border-border/70 p-2 text-xs">
          {backups.map(entry => (
            <li key={entry.timestamp} className="flex flex-wrap items-center justify-between gap-2 border-b border-border/40 pb-1.5 last:border-b-0 last:pb-0">
              <div className="min-w-0">
                <span className="font-mono font-medium">{entry.timestamp}</span>
                <span className="ml-2 text-muted-foreground">{formatAdminDateTime(entry.createdAt)}</span>
              </div>
              <div className="flex items-center gap-1">
                {entry.swiftUploaded ? <Badge variant="secondary">已同步 Swift</Badge> : <Badge variant="outline">仅本地</Badge>}
                {entry.hasSha256Sums ? <Badge variant="outline">已校验</Badge> : null}
              </div>
            </li>
          ))}
        </ul>
      </div>
    ) : null}
    {error ? <div className="mt-3 flex flex-wrap items-center gap-2"><AdminNotice tone="error">{error}</AdminNotice><Button size="sm" variant="outline" onClick={() => setRefresh(value => value + 1)}>刷新状态</Button></div> :
      (location || isOpenStack) && !editing && status?.state === 'failed' ? <AdminNotice tone="error" className="mt-3">{status.message}</AdminNotice> :
      (location || isOpenStack) && !editing && status?.message ? <p role="status" className="mt-3 text-sm">{status.message}</p> : null}
  </RangeConfigSheet>;
}
