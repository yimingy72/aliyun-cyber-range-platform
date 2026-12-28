'use client';
import { createClientUuid } from '@/lib/client-uuid';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { AdminApiError } from '@/lib/admin-api';
import { TeachingClassSelect } from './teaching-class-select';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { createTeachingLearner, fetchTeachingLearnerOperation, retryTeachingLearnerOperation, reconcileTeachingLearnerOperation,
  type TeachingClass, type TeachingLearnerOperation } from '@/lib/teaching-api';
import { TeachingConfigSheet } from './teaching-config-sheet';
import { AdminFormField } from './shared/admin-form-field';
import { useAccountDraft } from './use-account-draft';
import { AccountPasswordRecord } from './account-password-record';
import { AdminNotice } from './shared/admin-notice';
import { localDateTime } from './teaching-display';
import { teachingErrorMessage } from './teaching-workspace-scope';

export function TeachingLearnerCreateDialog({ classes, initialClassId, fixedClassId, initialOperation, actorId, token, workspaceId, isPlatformAdmin, onClose, onCreated }: {
  classes: TeachingClass[]; initialClassId?: string; fixedClassId?: string; initialOperation?: TeachingLearnerOperation | null; actorId?: string; token: string; workspaceId: string; isPlatformAdmin: boolean; onClose: () => void; onCreated: () => void | Promise<void>;
}) {
  const base = resolveAdminApiBaseUrl();
  const [classId, setClassId] = useState(initialOperation?.classId || fixedClassId || initialClassId || classes[0]?.id || '');
  const [username, setUsername] = useState(initialOperation?.username || '');
  const [password, setPassword] = useState('');
  const [operation, setOperation] = useState<TeachingLearnerOperation | null>(initialOperation ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const operationId = useRef<string | null>(initialOperation?.id ?? null);
  const [subject, setSubject] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const draft = useAccountDraft(Boolean(username || password) && !operation && !operationId.current, onClose);
  useEffect(() => { setSubject(operation?.reconciliation?.subject ?? ''); setConfirmed(false); }, [operation?.id, operation?.updatedAt]);
  useEffect(() => () => request.current?.abort(), []);
  const target = classes.find(item => item.id === classId);
  const ready = Boolean(target && target.lifecycleVersion !== undefined && target.expiresAt && Date.parse(target.expiresAt) > Date.now() && username.trim());

  function saveRecoveryOperation(id: string, keep: boolean) {
    if (!actorId) return;
    try {
      const storageKey = `teaching-learner-operations:${actorId}:${workspaceId}`;
      const saved: unknown = JSON.parse(window.sessionStorage.getItem(storageKey) ?? '[]');
      const ids = Array.isArray(saved) ? saved.filter((item): item is string => typeof item === 'string' && item !== id) : [];
      window.sessionStorage.setItem(storageKey, JSON.stringify((keep ? [id, ...ids] : ids).slice(0, 10)));
    } catch { /* The durable receipt remains available when browser storage is blocked. */ }
  }
  async function applyOperation(result: TeachingLearnerOperation, acceptedCreate: boolean) {
    setOperation(result);
    setPassword('');
    if (acceptedCreate || result.state === 'completed' && operation?.state !== 'completed') await onCreated();
  }
  async function run(action: (signal: AbortSignal) => Promise<TeachingLearnerOperation>, acceptedCreate = false) {
    if (busy) return;
    const controller = new AbortController(); request.current = controller; setBusy(true); setError(null);
    try { const result = await action(controller.signal); if (!controller.signal.aborted) { await applyOperation(result, acceptedCreate); } }
    catch (failure) {
      if (!controller.signal.aborted) {
        if (operationId.current) {
          try { const result = await fetchTeachingLearnerOperation(base, token, operationId.current, { workspaceId, signal: controller.signal }); if (!controller.signal.aborted) { await applyOperation(result, acceptedCreate); return; } } catch (lookupFailure) {
            if (lookupFailure instanceof AdminApiError && lookupFailure.status === 404
              && failure instanceof AdminApiError && [400, 409, 422].includes(failure.status)) { saveRecoveryOperation(operationId.current, false); operationId.current = null; }
          }
        }
        setError(teachingErrorMessage(failure instanceof Error ? failure.message : '创建结果未确认，请重试本次操作。', isPlatformAdmin));
      }
    } finally { if (!controller.signal.aborted) setBusy(false); }
  }
  async function submit() {
    if (!ready || busy || operation) return;
    operationId.current ??= createClientUuid();
    saveRecoveryOperation(operationId.current, true);
    await run(signal => createTeachingLearner(base, token, classId, { operationId: operationId.current!, username: username.trim(), displayName: username.trim(), expectedVersion: target!.lifecycleVersion!,
      ...(password ? { password } : {}) }, { workspaceId, signal }), true);
  }
  return <><TeachingConfigSheet title="创建学员账号" pending={busy} returnFocusId="create-teaching-learner" onClose={draft.close} footer={<><Button variant="outline" disabled={busy} onClick={draft.close}>{operation ? '关闭' : '取消'}</Button>{!operation ? <Button type="submit" form="teaching-learner-create" disabled={busy || !ready}>{busy ? '正在创建…' : operationId.current && error ? '重试本次创建' : '创建学员'}</Button> : null}</>}>
    {error ? <AdminNotice tone="error" className="mb-4">{error}</AdminNotice> : null}
    {!operation ? <form id="teaching-learner-create" className="grid gap-4" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <AdminFormField label="所属班级" required>
        <TeachingClassSelect label="新学员所属班级" classes={classes} value={classId} onValueChange={setClassId}
          disabled={busy || Boolean(operationId.current) || Boolean(fixedClassId)} />
        {target ? <span className="text-xs text-muted-foreground wrap-anywhere">{fixedClassId ? `${target.name}（${target.code}） · ` : null}有效至 <span className="font-mono">{localDateTime(target.expiresAt)}</span></span> : null}
      </AdminFormField>
      <AdminFormField htmlFor="learner-new-username" label="用户名" required hint="支持中文，同班唯一。"><Input id="learner-new-username" aria-label="新学员用户名" autoComplete="off" disabled={busy || Boolean(operationId.current)} required maxLength={64} value={username} onChange={event => setUsername(event.target.value)} /></AdminFormField>
      <AdminFormField htmlFor="learner-new-password" label="初始密码（可选）"><Input id="learner-new-password" aria-label="新学员初始密码" type="password" autoComplete="new-password" placeholder="留空自动生成随机密码" disabled={busy || Boolean(operationId.current)} maxLength={256} value={password} onChange={event => setPassword(event.target.value)} /></AdminFormField>
    </form> : <div className="grid gap-4" aria-label="学员开通结果"><AdminNotice tone={operation.state === 'completed' ? 'success' : operation.state === 'failed' ? 'error' : 'warning'}>{operation.message}</AdminNotice>{(operation.state !== 'completed' || operation.requiresReview) ? <details className="text-xs text-muted-foreground"><summary className="cursor-pointer">操作编号</summary><p className="mt-1 break-all font-mono">{operation.id}</p></details> : null}{operation.state !== 'completed' ? <div className="flex flex-wrap gap-2"><Button variant="outline" disabled={busy} onClick={() => void run(signal => fetchTeachingLearnerOperation(base, token, operation.id, { workspaceId, signal }))}>刷新开通状态</Button>{operation.allowedActions.retry ? <Button variant="outline" disabled={busy} onClick={() => void run(signal => retryTeachingLearnerOperation(base, token, operation.id, { workspaceId, signal }))}>重试身份同步</Button> : null}</div> : null}
      {operation.requiresReview && !operation.allowedActions.reconcile ? <AdminNotice tone="warning">请展开“操作编号”并交给管理员核验。处理后点击“刷新开通状态”查看结果。</AdminNotice> : null}
      {operation.allowedActions.reconcile && isPlatformAdmin ? <section className="grid gap-3 border-t border-border pt-4" aria-label="核验学员身份"><p className="text-sm">请在身份服务中核对本次账号的用户名和身份编号，确认后继续绑定。</p><p className="break-all font-mono text-xs">{operation.reconciliation?.username}</p><AdminFormField htmlFor="learner-reconcile-subject" label="身份编号（subject）" required><Input id="learner-reconcile-subject" disabled={busy || Boolean(operation.reconciliation?.subject)} value={subject} maxLength={192} onChange={event => { setSubject(event.target.value); setConfirmed(false); }} /></AdminFormField><label className="flex items-center gap-2 text-sm"><Checkbox checked={confirmed} disabled={busy} onCheckedChange={value => setConfirmed(value === true)} />已核对用户名和身份编号属于本次开通账号</label><Button disabled={busy || !subject.trim() || !confirmed || !operation.updatedAt} onClick={() => void run(signal => reconcileTeachingLearnerOperation(base, token, operation.id, { subject: subject.trim(), expectedUpdatedAt: operation.updatedAt! }, { workspaceId, signal }))}>核验并继续</Button></section> : null}
      {operation.state === 'failed' ? <Button variant="outline" disabled={busy || !target} onClick={() => { setOperation(null); operationId.current = null; setError(null); }}>调整资料重新创建</Button> : null}
      {operation.state === 'completed' && (operation.allowedActions.viewPassword ?? operation.allowedActions.claimCredential) ? <AccountPasswordRecord kind="learner-operation" id={operation.id} token={token} workspaceId={workspaceId} automatic /> : null}</div>}
  </TeachingConfigSheet>{draft.confirmation}</>;
}
