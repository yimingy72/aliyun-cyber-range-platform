'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { fetchIdentityOperation, operationState, retryIdentityOperation, type IdentityOperation } from '@/lib/platform-accounts-api';
import { fetchTeachingTeacherOperation, retryTeachingTeacherOperation } from '@/lib/teaching-api';
import { AdminNotice } from './shared/admin-notice';
import { formatAccountTime } from './platform-audit-display';
import { AccountPasswordRecord } from './account-password-record';
import { IdentityOperationReconcileDialog } from './identity-operation-reconcile-dialog';

const operationLabels: Record<string, string> = { create: '创建账号', adopt: '纳管身份', profile: '修改账号资料', disable: '停用账号', enable: '启用账号', status: '账号状态调整', password: '重置密码', password_reset: '重置密码' };

export function IdentityOperationPanel({ operation, token, writable, onUpdate, onNotice, automaticPassword = false, teacherWorkspaceId }: {
  operation: IdentityOperation; token: string; writable: boolean; automaticPassword?: boolean; teacherWorkspaceId?: string; onUpdate: (operation: IdentityOperation) => void; onNotice: (message: string) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [poll, setPoll] = useState(0);
  const [reconciling, setReconciling] = useState(false);
  const request = useRef<AbortController | null>(null);
  const update = useRef(onUpdate); update.current = onUpdate;
  const notice = useRef(onNotice); notice.current = onNotice;
  const state = operationState(operation);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (state.terminal || busy || operation.errorCode || reconciling) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const base = resolveAdminApiBaseUrl();
      const pending = teacherWorkspaceId
        ? fetchTeachingTeacherOperation(base, token, operation.id, { workspaceId: teacherWorkspaceId, signal: controller.signal })
        : fetchIdentityOperation(base, token, operation.id, controller.signal);
      void pending.then(result => {
        if (controller.signal.aborted) return;
        update.current(result);
        setPoll(value => value + 1);
        if (operationState(result).tone === 'success') notice.current('账号操作已完成。');
      }).catch(failure => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '状态查询失败，请重试。'); });
    }, 1500);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [operation.id, operation.status, operation.updatedAt, operation.errorCode, state.terminal, busy, token, poll, reconciling, teacherWorkspaceId]);

  async function run(kind: 'refresh' | 'retry') {
    if (busy || request.current || kind !== 'refresh' && (!writable || !operation.allowedActions.includes('retry'))) return;
    const controller = new AbortController(); request.current = controller; setBusy(true); setError(null);
    try {
      const base = resolveAdminApiBaseUrl();
      const value = teacherWorkspaceId
        ? await (kind === 'retry' ? retryTeachingTeacherOperation : fetchTeachingTeacherOperation)(base, token, operation.id, { workspaceId: teacherWorkspaceId, signal: controller.signal })
        : await (kind === 'retry' ? retryIdentityOperation : fetchIdentityOperation)(base, token, operation.id, controller.signal);
        if (!controller.signal.aborted) { update.current(value); if (operationState(value).tone === 'success') notice.current('账号操作已完成。'); }
    } catch (failure) { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '操作失败，请重试。'); }
    finally { if (request.current === controller) request.current = null; if (!controller.signal.aborted) setBusy(false); }
  }

  const showActions = !state.terminal || (operation.retryable && operation.allowedActions.includes('retry')) || operation.allowedActions.includes('reconcile');
  return <section className="grid gap-3 border border-border bg-card p-3" aria-label="身份操作进度">
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1"><div className="flex items-center gap-2"><h3 className="text-sm font-semibold">{operationLabels[operation.kind ?? operation.action ?? ''] ?? '账号操作'}</h3><span className={`admin-pill admin-pill-${state.tone}`}>{state.label}</span></div>
      <span className="font-mono text-xs text-muted-foreground tabular-nums">{formatAccountTime(operation.createdAt)}</span></div>
    {state.tone !== 'success' && (operation.message || operation.errorMessage) ? <p className="text-sm whitespace-normal">{operation.errorMessage || operation.message}</p> : null}
    {operation.requiresReview ? <p className="text-sm text-muted-foreground">{teacherWorkspaceId && !operation.allowedActions.includes('reconcile') ? '请将操作编号交给平台管理员核验。' : '身份服务的结果尚未确定。请按明确的身份编号核验并继续原操作，不要重复创建同名账号。'}</p> : null}
    {operation.affectedClasses.length ? <AdminNotice tone="warning">以下班级需要管理员接管：{operation.affectedClasses.map(item => item.name).join('、')}。</AdminNotice> : null}
    {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}
    {showActions ? <div className="flex flex-wrap items-center gap-2">{!state.terminal ? <Button size="sm" variant="outline" disabled={busy} onClick={() => void run('refresh')}>{busy ? '正在处理…' : '刷新状态'}</Button> : null}
      {operation.retryable && operation.allowedActions.includes('retry') ? <Button size="sm" variant="outline" disabled={!writable || busy} onClick={() => void run('retry')}>重试原操作</Button> : null}
      {operation.allowedActions.includes('reconcile') ? <Button size="sm" variant="outline" disabled={!writable || busy} onClick={() => setReconciling(true)}>核验并继续</Button> : null}
    </div> : null}
    {state.tone === 'success' && operation.credentialAvailable && operation.allowedActions.includes('credential') ? <AccountPasswordRecord key={`${operation.id}:${token}:${writable}:${teacherWorkspaceId}`} kind={teacherWorkspaceId ? 'teacher-operation' : 'identity-operation'} workspaceId={teacherWorkspaceId} id={operation.id} token={token} automatic={automaticPassword} /> : null}
    {state.tone !== 'success' ? <details className="text-xs text-muted-foreground"><summary className="cursor-pointer">操作编号</summary><p className="mt-1 break-all font-mono">{operation.id}</p></details> : null}
    {reconciling && writable && operation.allowedActions.includes('reconcile') ? <IdentityOperationReconcileDialog key={`${operation.id}:${operation.reconciliation.expectedUpdatedAt}`} operation={operation} token={token} writable={writable} onClose={() => setReconciling(false)} onComplete={value => { setReconciling(false); onUpdate(value); onNotice('核验结果已提交，请查看原操作进度。'); }} /> : null}
  </section>;
}
