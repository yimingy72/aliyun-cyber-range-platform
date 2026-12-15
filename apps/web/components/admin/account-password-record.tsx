'use client';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { AdminApiError } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { claimIdentityCredential, readPlatformAccountPassword, type AccountPasswordRecord as PasswordRecord } from '@/lib/platform-accounts-api';
import { claimTeachingLearnerCredential, readTeachingImportPasswords, readTeachingLearnerPassword, readTeachingPasswordResetPasswords, downloadTeachingPasswordResetPasswords, readTeachingTeacherAccountPassword, readTeachingTeacherPassword } from '@/lib/teaching-api';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminNotice } from './shared/admin-notice';
import { localDateTime } from './teaching-display';

type Props = {
  kind: 'identity-operation' | 'teacher-operation' | 'teacher-account' | 'learner-operation' | 'account' | 'learner' | 'import' | 'password-reset-batch';
  id: string;
  token: string;
  workspaceId?: string;
  operationIds?: string[];
  automatic?: boolean;
  hideHeaderClose?: boolean;
  onResetPassword?: () => void;
  onClose?: () => void;
  onDenied?: (failure: AdminApiError) => void;
};

export function AccountPasswordRecord(props: Props) {
  const identity = JSON.stringify([props.kind, props.id, props.token, props.workspaceId, props.operationIds]);
  return <PasswordRecordContent key={identity} {...props} />;
}

function PasswordRecordContent({ kind, id, token, workspaceId, operationIds, automatic = false, hideHeaderClose = false, onResetPassword, onClose, onDenied }: Props) {
  const [records, setRecords] = useState<PasswordRecord[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [opened, setOpened] = useState(automatic);
  const [attempt, setAttempt] = useState(0);
  const request = useRef<AbortController | null>(null);
  const denied = useRef(onDenied); denied.current = onDenied;
  useEffect(() => () => request.current?.abort(), []);
  function showReadFailure(failure: unknown) {
    setError(passwordReadError(failure));
    if (!(failure instanceof AdminApiError)) return;
    const details = failure.details as { code?: string } | undefined;
    if (failure.status === 403 && details?.code === 'PASSWORD_READ_FORBIDDEN') return;
    if ([401, 403, 404].includes(failure.status)) denied.current?.(failure);
  }
  async function read(signal: AbortSignal): Promise<PasswordRecord[]> {
    const base = resolveAdminApiBaseUrl();
    const options = { workspaceId, signal };
    if (kind === 'password-reset-batch') return (await readTeachingPasswordResetPasswords(base, token, id, operationIds ?? [], options)).items;
    if (kind === 'import') return (await readTeachingImportPasswords(base, token, id, operationIds ?? [], options)).items;
    if (kind === 'learner') return [await readTeachingLearnerPassword(base, token, id, options)];
    if (kind === 'learner-operation') return [await claimTeachingLearnerCredential(base, token, id, options)];
    if (kind === 'teacher-operation') return [await readTeachingTeacherPassword(base, token, id, options)];
    if (kind === 'teacher-account') return [await readTeachingTeacherAccountPassword(base, token, id, options)];
    if (kind === 'account') return [await readPlatformAccountPassword(base, token, id, signal)];
    return [await claimIdentityCredential(base, token, id, signal)];
  }
  useEffect(() => {
    if (!opened) return;
    const controller = new AbortController(); request.current = controller;
    setRecords(null); setBusy(true); setError(null); setNotice(null); setRevealed(null);
    void read(controller.signal).then(result => {
      if (!controller.signal.aborted) setRecords(result);
    }).catch(failure => {
      if (!controller.signal.aborted) { showReadFailure(failure); }
    }).finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [opened, attempt, kind, id, token, workspaceId]);

  function close() { request.current?.abort(); setRecords(null); setOpened(false); setError(null); setNotice(null); setRevealed(null); onClose?.(); }

  async function copy(record: PasswordRecord) {
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    setRecords(null); setError(null); setNotice(null); setBusy(true);
    try {
      const values = await read(controller.signal);
      if (controller.signal.aborted) return;
      setRecords(values);
      const current = values.find(value => value.operationId === record.operationId);
      if (!current) {
        setError('平台保存的密码已更新，请核对后再复制。');
        return;
      }
      try {
        await navigator.clipboard.writeText(`用户名：${current.username}\n${current.className ? `班级：${current.className} ${current.classCode ?? ''}\n` : ''}密码：${current.password}`);
        if (!controller.signal.aborted) setNotice('账号信息已复制。');
      } catch {
        if (!controller.signal.aborted) setError('复制失败，请重试，或显示密码后手动选择并复制。');
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        showReadFailure(failure);
      }
    } finally { if (!controller.signal.aborted) setBusy(false); }
  }
  async function download() {
    setRecords(null); setError(null); setNotice(null); setBusy(true);
    const controller = new AbortController(); request.current?.abort(); request.current = controller;
    try {
      if (kind === 'password-reset-batch') {
        const blob = await downloadTeachingPasswordResetPasswords(resolveAdminApiBaseUrl(), token, id, operationIds ?? [], { workspaceId, signal: controller.signal });
        if (controller.signal.aborted) return;
        const values = await read(controller.signal);
        if (!controller.signal.aborted) { setRecords(values); saveFile(blob, '账号密码.xlsx'); setNotice('账号密码文件已下载。'); }
        return;
      }
      const values = await read(controller.signal);
      if (controller.signal.aborted) return;
      setRecords(values);
      const content = values.map(record => `用户名：${record.username}\n${record.className ? `班级：${record.className} ${record.classCode ?? ''}\n` : ''}平台最近设置的密码：${record.password}\n设置时间：${record.passwordSetAt ? localDateTime(record.passwordSetAt) : '未记录'}`).join('\n\n');
      saveFile(new Blob([content], { type: 'text/plain;charset=utf-8' }), '账号密码.txt');
      setNotice('账号密码文件已下载。');
    } catch (failure) { if (!controller.signal.aborted) { showReadFailure(failure); } }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }

  if (!opened) {
    return <Button className="justify-self-start" size="sm" variant="outline" onClick={() => setOpened(true)}>
      查看账号密码
    </Button>;
  }
  return <>
    <AdminActionNotice message={notice} onDismiss={() => setNotice(null)} />
    <section className={hideHeaderClose ? 'grid gap-3' : 'grid gap-3 border-t border-border pt-3'} aria-label="账号密码">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">平台最近设置的密码</h3>
        {!hideHeaderClose ? <Button size="sm" variant="outline" onClick={close}>关闭密码</Button> : null}
      </div>
      {busy ? <ContentActivity label="正在读取账号密码" /> : null}
      {error ? <AdminNotice tone="error" actions={<>
        {onResetPassword ? <Button size="sm" onClick={onResetPassword}>重置密码</Button> : null}
        <Button size="sm" variant="outline" disabled={busy} onClick={() => setAttempt(value => value + 1)}>重试读取</Button>
      </>}>{error}</AdminNotice> : null}
      {records?.length ? <div className="grid max-h-80 gap-4 overflow-y-auto pr-1">
        {records.map(record => <div key={record.operationId} className="grid gap-2 text-sm">
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            <span className="break-all font-mono">{record.username}</span>
            {record.className ? <span>{record.className}</span> : null}
            <span className="text-xs text-muted-foreground">
              {record.passwordSetAt ? <>设置于 <span className="font-mono">{localDateTime(record.passwordSetAt)}</span></> : '设置时间未记录'}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Input aria-label={`${record.username}的平台最近设置的密码`} className="min-w-0 font-mono"
              type={revealed === record.operationId ? 'text' : 'password'} value={record.password} readOnly autoComplete="off" />
            <Button size="sm" variant="outline" aria-pressed={revealed === record.operationId}
              onClick={() => setRevealed(value => value === record.operationId ? null : record.operationId)}>
              {revealed === record.operationId ? '隐藏' : '显示'}
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void copy(record)}>复制账号信息</Button>
          </div>
        </div>)}
      </div> : null}
      {records?.length ? <>
        <p className="text-xs text-muted-foreground">此值由平台最近创建或重置时保存。通过外部流程自行改密后，保存值可能失效。</p>
        {kind !== 'import' ? <Button className="justify-self-start" size="sm" variant="outline" disabled={busy}
          onClick={() => void download()}>下载账号密码</Button> : null}
      </> : null}
    </section>
  </>;
}

function passwordReadError(failure: unknown) {
  if (failure instanceof AdminApiError) {
    const details = failure.details as { code?: string } | undefined;
    if (failure.status === 403 && details?.code === 'PASSWORD_READ_FORBIDDEN') return failure.message;
    if (details?.code === 'PASSWORD_RECORD_UNAVAILABLE') return '没有可显示的密码保存记录。如需设置新密码，请明确使用重置密码。';
    if (details?.code === 'PASSWORD_OPERATION_PENDING') return '密码操作尚待核验，请先刷新原操作状态。';
    if (details?.code === 'PASSWORD_RECORD_UNREADABLE') return '密码保存记录暂时无法读取，请重试读取。';
    if (details?.code === 'PASSWORD_RECORD_VALIDATION_UNAVAILABLE') return '所选账号暂时无法完成身份核验，请稍后重试读取。';
    if (details?.code === 'PASSWORD_SELECTION_CHANGED') return '所选账号的状态或权限已变化，请刷新结果后重新选择。';
    if ([401, 403].includes(failure.status)) return '当前无权查看这些账号密码，请重新核验权限与班级范围。';
  }
  return failure instanceof AdminApiError ? failure.message : '密码读取失败，请检查网络后重试读取。';
}

export function saveFile(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a'); link.href = url; link.download = filename;
  document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(url);
}
