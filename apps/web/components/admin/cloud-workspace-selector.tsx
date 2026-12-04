'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { fetchCloudWorkspaces } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import type { CloudWorkspaceView } from '@/lib/admin-types';
import { cloudProviderLabel, useCloudWorkspace } from './cloud-workspace-provider';
import { useAdminSession } from './use-admin-session';
import { AdminNotice } from './shared/admin-notice';

export function CloudWorkspaceSelector() {
  const current = useCloudWorkspace();
  const session = useAdminSession();
  const source = JSON.stringify([session.profile?.id, session.token, current?.profile?.permissionGrants]);
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const [result, setResult] = useState<{ source: string; items: CloudWorkspaceView[]; error: string | null } | null>(null);
  const [switchError, setSwitchError] = useState<{ source: string; message: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const ready = current?.isReady === true && current.profile?.isPlatformManager === true;
  const items = result?.source === source ? result.items : [];
  const error = result?.source === source ? result.error : null;
  const displayError = error ?? (switchError?.source === source ? switchError.message : null);
  const selectionLabel = current?.isSwitching ? '正在切换空间…' : current?.workspace?.displayName
    ?? (result?.source === source ? '暂无可用教学空间' : '正在加载教学空间…');

  useEffect(() => {
    if (!ready || !session.token) return;
    const controller = new AbortController();
    void fetchCloudWorkspaces(resolveAdminApiBaseUrl(), session.token, controller.signal).then(spaces => {
      if (!controller.signal.aborted) setResult({ source, items: spaces, error: null });
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setResult({ source, items: [], error: failure instanceof Error ? failure.message : '教学空间加载失败。' });
    });
    return () => controller.abort();
  }, [ready, session.token, source, attempt]);

  if (!ready) return null;
  return <div className="flex min-w-0 items-center gap-2" aria-label="教学空间选择">
    <Select value={current?.workspace?.id ?? ''} disabled={current?.isSwitching || !items.length} onValueChange={(id) => {
      setSwitchError(null);
      void current?.switchTo(id).catch((failure: unknown) => {
        if (sourceRef.current === source) setSwitchError({ source, message: failure instanceof Error ? failure.message : '教学空间切换失败。' });
      });
    }}>
      <SelectTrigger aria-label="选择教学空间" className="max-w-64">
        <SelectValue placeholder={selectionLabel}>{selectionLabel}</SelectValue>
      </SelectTrigger>
      <SelectContent align="end">
        {items.map(space => <SelectItem key={space.id} value={space.id}>{space.displayName} · {cloudProviderLabel(space.provider)}{space.isReadOnly ? ' · 只读' : ''}</SelectItem>)}
      </SelectContent>
    </Select>
    {displayError ? <Popover defaultOpen>
      <PopoverTrigger asChild><Button variant="outline" size="sm" type="button" aria-label={`教学空间错误：${displayError}`}>空间选择失败</Button></PopoverTrigger>
      <PopoverContent align="end" className="max-w-sm">
        <AdminNotice tone="error" actions={error ? <Button variant="outline" size="sm" type="button" onClick={() => setAttempt(value => value + 1)}>重试空间列表</Button> : undefined}>{displayError}</AdminNotice>
      </PopoverContent>
    </Popover> : null}
  </div>;
}
