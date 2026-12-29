'use client';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { useEffect, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { AdminApiError } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { billingSessionScope } from '@/lib/billing-lifecycle-api';
import { downloadBlob } from '@/lib/ui-utils';
import { claimIdentityCredential, readPlatformAccountPassword, type AccountPasswordRecord as PasswordRecord } from '@/lib/platform-accounts-api';
import {
  claimTeachingLearnerCredential, downloadTeachingPasswordResetPasswords, readTeachingImportPasswords,
  readTeachingLearnerPassword, readTeachingPasswordResetPasswords, readTeachingTeacherAccountPassword,
  readTeachingTeacherPassword,
} from '@/lib/teaching-api';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminNotice } from './shared/admin-notice';
import { useAbortController, useLatestRef } from './shared/use-async-helpers';
import { localDateTime } from './teaching-display';
import { useAdminSession } from './use-admin-session';

type Props = {
  kind: 'identity-operation' | 'teacher-operation' | 'teacher-account' | 'learner-operation' | 'account' | 'learner' | 'import' | 'password-reset-batch';
  id: string;
  token: string;
  workspaceId?: string;
  operationIds?: string[];
  automatic?: boolean;
  hideHeaderClose?: boolean;
  heading?: ReactNode;
  onResetPassword?: () => void;
  onClose?: () => void;
  onDenied?: (failure: AdminApiError) => void;
};

type PasswordReadIssue = { message: string; tone: 'info' | 'error'; retryable: boolean; canReset: boolean };

const PASSWORD_ISSUE_BY_CODE: Record<string, PasswordReadIssue> = {
  PASSWORD_RECORD_UNAVAILABLE: { message: '暂无平台保存的密码记录，可通过重置密码设置新密码。', tone: 'info', retryable: false, canReset: true },
  PASSWORD_OPERATION_PENDING: { message: '密码正在处理中，请稍后刷新状态。', tone: 'error', retryable: true, canReset: false },
  PASSWORD_RECORD_UNREADABLE: { message: '已保存的密码暂时无法读取，请重试读取。', tone: 'error', retryable: true, canReset: true },
  PASSWORD_RECORD_VALIDATION_UNAVAILABLE: { message: '所选账号暂时无法完成校验，请稍后重试读取。', tone: 'error', retryable: true, canReset: false },
  PASSWORD_SELECTION_CHANGED: { message: '所选账号的状态或权限已变化，请刷新列表后重新选择。', tone: 'error', retryable: true, canReset: false },
};

function PasswordSetAt({ value }: { value: string | null }) {
  return (
    <span className="shrink-0 text-xs leading-5 text-muted-foreground tabular-nums">
      {value ? <>设置于 <time dateTime={value} className="font-mono">{localDateTime(value)}</time></> : '设置时间未记录'}
    </span>
  );
}

function MaskedPasswordRow({ busy, onReveal }: { busy?: boolean; onReveal: () => void }) {
  return (
    <div data-password-control-row="" className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
      <Input
        aria-label="已保存密码"
        className="min-w-[11rem] flex-1 font-mono tracking-[0.18em] text-muted-foreground select-none max-sm:w-full max-sm:basis-full"
        type="text" value="••••••••••••" readOnly tabIndex={-1} autoComplete="off"
      />
      <div className="flex shrink-0 items-center gap-1.5">
        <Button type="button" variant="outline" aria-pressed="false" disabled={busy} onClick={onReveal}>
          {busy ? '读取中…' : '查看密码'}
        </Button>
      </div>
    </div>
  );
}

export function AccountPasswordRecord(props: Props) {
  const session = useAdminSession();
  const sessionIdentity = session.profile?.id
    ? `${session.profile.id}:${session.sessionGeneration ?? 0}`
    : props.token ? billingSessionScope(props.token) : '';
  return <PasswordRecordContent key={JSON.stringify([props.kind, props.id, sessionIdentity, props.workspaceId, props.operationIds])} {...props} />;
}

function PasswordRecordContent({ kind, id, token, workspaceId, operationIds, automatic = false, hideHeaderClose = false, heading, onResetPassword, onClose, onDenied }: Props) {
  const [records, setRecords] = useState<PasswordRecord[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState<PasswordReadIssue | null>(null);
  const [revealed, setRevealed] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [opened, setOpened] = useState(automatic);
  const [attempt, setAttempt] = useState(0);
  const request = useAbortController();
  const tokenRef = useLatestRef(token);
  const denied = useLatestRef(onDenied);

  function showReadFailure(failure: unknown) {
    setRecords(null);
    setIssue(classifyPasswordReadError(failure));
    if (!(failure instanceof AdminApiError)) return;
    const details = failure.details as { code?: string } | undefined;
    if (failure.status === 403 && details?.code === 'PASSWORD_READ_FORBIDDEN') return;
    if ([401, 403, 404].includes(failure.status)) denied.current?.(failure);
  }

  async function read(signal: AbortSignal): Promise<PasswordRecord[]> {
    const base = resolveAdminApiBaseUrl(), activeToken = tokenRef.current, options = { workspaceId, signal };
    switch (kind) {
      case 'password-reset-batch': return (await readTeachingPasswordResetPasswords(base, activeToken, id, operationIds ?? [], options)).items;
      case 'import': return (await readTeachingImportPasswords(base, activeToken, id, operationIds ?? [], options)).items;
      case 'learner': return [await readTeachingLearnerPassword(base, activeToken, id, options)];
      case 'learner-operation': return [await claimTeachingLearnerCredential(base, activeToken, id, options)];
      case 'teacher-operation': return [await readTeachingTeacherPassword(base, activeToken, id, options)];
      case 'teacher-account': return [await readTeachingTeacherAccountPassword(base, activeToken, id, options)];
      case 'account': return [await readPlatformAccountPassword(base, activeToken, id, signal)];
      default: return [await claimIdentityCredential(base, activeToken, id, signal)];
    }
  }

  useEffect(() => {
    if (!opened) return;
    const controller = request.nextSignal();
    setRecords(null); setBusy(true); setIssue(null); setNotice(null); setRevealed(null);
    void read(controller.signal).then(result => {
      if (!controller.signal.aborted) setRecords(result);
    }).catch(failure => {
      if (!controller.signal.aborted) showReadFailure(failure);
    }).finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [opened, attempt, kind, id, workspaceId]);

  const close = () => { request.abort(); setRecords(null); setOpened(false); setIssue(null); setNotice(null); setRevealed(null); setBusy(false); onClose?.(); };
  const triggerRead = () => { if (opened) setAttempt(v => v + 1); else setOpened(true); };

  async function copy(record: PasswordRecord) {
    const controller = request.nextSignal();
    if (automatic) setRecords(null);
    setIssue(null); setNotice(null); setBusy(true);
    try {
      const values = await read(controller.signal);
      if (controller.signal.aborted) return;
      setRecords(values);
      const current = values.find(value => value.operationId === record.operationId);
      if (!current) { setIssue({ message: '平台保存的密码已更新，请核对后再复制。', tone: 'error', retryable: false, canReset: false }); return; }
      try {
        await navigator.clipboard.writeText(`用户名：${current.username}\n${current.className ? `班级：${current.className} ${current.classCode ?? ''}\n` : ''}密码：${current.password}`);
        if (!controller.signal.aborted) setNotice('账号信息已复制。');
      } catch {
        if (!controller.signal.aborted) setIssue({ message: '复制失败，请重试，或显示密码后手动选择并复制。', tone: 'error', retryable: false, canReset: false });
      }
    } catch (failure) { if (!controller.signal.aborted) showReadFailure(failure); }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }

  async function downloadBatch() {
    if (kind !== 'password-reset-batch') return;
    setRecords(null); setIssue(null); setNotice(null); setBusy(true);
    const controller = request.nextSignal();
    try {
      const blob = await downloadTeachingPasswordResetPasswords(resolveAdminApiBaseUrl(), tokenRef.current, id, operationIds ?? [], { workspaceId, signal: controller.signal });
      if (controller.signal.aborted) return;
      const values = await read(controller.signal);
      if (!controller.signal.aborted) { setRecords(values); downloadBlob(blob, '账号密码.xlsx'); setNotice('账号密码文件已下载。'); }
    } catch (failure) { if (!controller.signal.aborted) showReadFailure(failure); }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }

  const issueActions = issue && ((onResetPassword && issue.canReset) || issue.retryable) ? (
    <>
      {onResetPassword && issue.canReset ? <Button type="button" size="sm" onClick={onResetPassword}>重置密码</Button> : null}
      {issue.retryable ? <Button type="button" size="sm" variant="outline" disabled={busy} onClick={triggerRead}>重试读取</Button> : null}
    </>
  ) : undefined;

  if (!automatic) {
    const inlineRecord = opened && records?.length ? records[0] : null;
    return <>
      <AdminActionNotice message={notice} onDismiss={() => setNotice(null)} />
      <section className="grid gap-2" aria-label="账号密码" aria-busy={busy || undefined}>
        {heading ? (
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 leading-5">
            <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">{heading}</div>
            {inlineRecord ? <PasswordSetAt value={inlineRecord.passwordSetAt} /> : null}
          </div>
        ) : null}
        {issue && !inlineRecord ? (
          <AdminNotice className="items-center" tone={issue.tone} actions={issueActions}>{issue.message}</AdminNotice>
        ) : (
          <>
            {inlineRecord ? (
              <div data-password-control-row="" className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                <Input
                  aria-label={`${inlineRecord.username}的密码`}
                  className="min-w-[11rem] flex-1 font-mono max-sm:w-full max-sm:basis-full"
                  type="text" value={inlineRecord.password} readOnly autoComplete="off"
                />
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button type="button" variant="outline" aria-pressed="true" disabled={busy} onClick={close}>隐藏密码</Button>
                  <Button type="button" variant="outline" disabled={busy} onClick={() => void copy(inlineRecord)}>复制</Button>
                </div>
              </div>
            ) : <MaskedPasswordRow busy={busy} onReveal={triggerRead} />}
            {!heading && inlineRecord ? <div className="flex items-center justify-end"><PasswordSetAt value={inlineRecord.passwordSetAt} /></div> : null}
            {issue ? <AdminNotice tone={issue.tone} actions={issueActions}>{issue.message}</AdminNotice> : null}
          </>
        )}
      </section>
    </>;
  }

  if (!opened) return <section className="grid gap-2" aria-label="账号密码"><MaskedPasswordRow onReveal={triggerRead} /></section>;

  return <>
    <AdminActionNotice message={notice} onDismiss={() => setNotice(null)} />
    <section className={hideHeaderClose ? 'grid gap-3' : 'grid gap-3 border-t border-border pt-3'} aria-label="账号密码">
      {!hideHeaderClose ? <div className="flex items-center justify-end gap-2"><Button type="button" size="sm" variant="outline" onClick={close}>关闭密码</Button></div> : null}
      {busy ? <ContentActivity label="正在读取账号密码" /> : null}
      {issue ? <AdminNotice tone={issue.tone} actions={issueActions}>{issue.message}</AdminNotice> : null}
      {records?.length ? <div className="grid max-h-80 gap-4 overflow-y-auto pr-1">
        {records.map(record => <div key={record.operationId} className="grid gap-2 text-sm">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="break-all font-mono text-sm font-semibold leading-5 text-foreground">{record.username}</span>
              {record.className ? <span className="text-xs leading-5 text-muted-foreground">{record.className}</span> : null}
            </div>
            <PasswordSetAt value={record.passwordSetAt} />
          </div>
          <div data-password-control-row="" className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
            <Input aria-label={`${record.username}的密码`} className="min-w-[11rem] flex-1 font-mono max-sm:w-full max-sm:basis-full"
              type={revealed === record.operationId ? 'text' : 'password'} value={record.password} readOnly autoComplete="off" />
            <div className="flex shrink-0 items-center gap-1.5">
              <Button type="button" variant="outline" aria-pressed={revealed === record.operationId}
                onClick={() => setRevealed(value => value === record.operationId ? null : record.operationId)}>
                {revealed === record.operationId ? '隐藏' : '显示'}
              </Button>
              <Button type="button" variant="outline" disabled={busy} onClick={() => void copy(record)}>复制账号信息</Button>
            </div>
          </div>
        </div>)}
      </div> : null}
      {records?.length && kind === 'password-reset-batch' ? (
        <Button type="button" className="justify-self-start" size="sm" variant="outline" disabled={busy} onClick={() => void downloadBatch()}>
          下载账号密码
        </Button>
      ) : null}
    </section>
  </>;
}

function classifyPasswordReadError(failure: unknown): PasswordReadIssue {
  if (failure instanceof AdminApiError) {
    const code = (failure.details as { code?: string } | undefined)?.code;
    if (failure.status === 403 && code === 'PASSWORD_READ_FORBIDDEN') return { message: failure.message, tone: 'info', retryable: false, canReset: false };
    if (code && PASSWORD_ISSUE_BY_CODE[code]) return PASSWORD_ISSUE_BY_CODE[code]!;
    if ([401, 403].includes(failure.status)) return { message: '当前无权查看账号密码，请确认权限与班级范围。', tone: 'error', retryable: true, canReset: false };
    return { message: failure.message, tone: 'error', retryable: true, canReset: false };
  }
  return { message: '密码读取失败，请检查网络后重试读取。', tone: 'error', retryable: true, canReset: false };
}

export { downloadBlob as saveFile } from '@/lib/ui-utils';
