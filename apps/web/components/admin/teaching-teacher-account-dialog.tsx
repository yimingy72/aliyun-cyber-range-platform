'use client';
import { createClientUuid } from '@/lib/client-uuid';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { operationState, type IdentityOperation } from '@/lib/platform-accounts-api';
import { fetchTeachingTeacherOperation, retryTeachingTeacherOperation, submitTeachingTeacherAccount, type TeachingTeacherAccount } from '@/lib/teaching-api';
import { AccountPasswordRecord } from './account-password-record';
import { IdentityOperationPanel } from './identity-operation-panel';
import { IdentityOperationReconcileDialog } from './identity-operation-reconcile-dialog';
import {
  PasswordResetFailureState,
  PasswordResetInputField,
  PasswordResetPendingState,
  PasswordResetSuccessHeader,
  validateCustomPassword,
} from './password-reset-controls';
import { TeachingConfigSheet } from './teaching-config-sheet';
import { AdminDialog } from './shared/admin-dialog';
import { AdminFormField } from './shared/admin-form-field';
import { AdminNotice } from './shared/admin-notice';

export type TeacherAccountAction = { kind: 'create' }
  | { kind: 'edit' | 'password' | 'status'; teacher: TeachingTeacherAccount }
  | { kind: 'receipt'; operationId: string; triggerId?: string };

const actionLabels = { create: '新建教师', edit: '重命名', password: '重置密码', status: '修改状态', receipt: '账号操作' };
const message = (error: unknown) => error instanceof Error ? error.message : '操作失败，请重试。';

export function TeacherAccountDialog({ action, token, workspaceId, writable, onClose, onUpdate, onNotice }: {
  action: TeacherAccountAction; token: string; workspaceId: string; writable: boolean; onClose: () => void; onUpdate: () => void; onNotice: (message: string) => void;
}) {
  const teacher = 'teacher' in action ? action.teacher : null;
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState(teacher?.displayName || '');
  const [password, setPassword] = useState('');
  const [operation, setOperation] = useState<IdentityOperation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [frozen, setFrozen] = useState<Parameters<typeof submitTeachingTeacherAccount>[2] | null>(null);
  const [reconciling, setReconciling] = useState(false);
  const [poll, setPoll] = useState(0);
  const request = useRef<AbortController | null>(null);
  const operationId = action.kind === 'receipt' ? action.operationId : null;
  const isPasswordReset = action.kind === 'password';
  const options = useRef({ token, workspaceId, onUpdate, onNotice, isPasswordReset });
  options.current = { token, workspaceId, onUpdate, onNotice, isPasswordReset };
  const load = useCallback(async (id: string) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(null);
    try {
      const current = options.current;
      const result = await fetchTeachingTeacherOperation(resolveAdminApiBaseUrl(), current.token, id, { workspaceId: current.workspaceId, signal: controller.signal });
      if (!controller.signal.aborted) {
        setOperation(result);
        current.onUpdate();
        if (current.isPasswordReset && operationState(result).tone === 'success') current.onNotice('密码已重置。');
      }
    } catch (failure) {
      if (!controller.signal.aborted) setError(message(failure));
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }, []);
  useEffect(() => {
    if (operationId) void load(operationId);
    return () => { request.current?.abort(); request.current = null; };
  }, [load, operationId]);

  const passwordError = isPasswordReset ? validateCustomPassword(password) : null;
  const resetState = isPasswordReset && operation ? operationState(operation) : null;
  const resetTerminal = resetState?.terminal ?? true;

  useEffect(() => {
    if (!isPasswordReset || !operation || resetTerminal || busy || operation.errorCode || reconciling) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void fetchTeachingTeacherOperation(resolveAdminApiBaseUrl(), token, operation.id, { workspaceId, signal: controller.signal })
        .then(result => {
          if (controller.signal.aborted) return;
          setOperation(result);
          options.current.onUpdate();
          setPoll(value => value + 1);
          if (operationState(result).tone === 'success') options.current.onNotice('密码已重置。');
        })
        .catch(failure => {
          if (!controller.signal.aborted) setError(message(failure));
        });
    }, 1500);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [isPasswordReset, operation?.id, operation?.status, operation?.updatedAt, operation?.errorCode, resetTerminal, busy, reconciling, token, workspaceId, poll]);

  async function retryResetOperation() {
    if (!operation || busy || request.current || !writable || !operation.allowedActions.includes('retry')) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(null);
    try {
      const result = await retryTeachingTeacherOperation(resolveAdminApiBaseUrl(), token, operation.id, { workspaceId, signal: controller.signal });
      if (!controller.signal.aborted) {
        setOperation(result);
        onUpdate();
        if (operationState(result).tone === 'success') onNotice('密码已重置。');
      }
    } catch (failure) {
      if (!controller.signal.aborted) setError(message(failure));
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const wantsName = action.kind === 'create' || action.kind === 'edit';
  const status = teacher?.status === 'active' ? 'disabled' : 'active';
  const title = action.kind === 'status' ? status === 'disabled' ? '禁用教师账号' : '启用教师账号' : actionLabels[action.kind];
  const invalid = wantsName && !displayName.trim()
    || action.kind === 'create' && !/^[a-zA-Z0-9._@-]{1,64}$/.test(username.trim())
    || Boolean(passwordError);
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (request.current || !writable || invalid || action.kind === 'receipt') return;
    const id = frozen?.operationId ?? createClientUuid();
    const command = frozen ?? (action.kind === 'create' ? { action: 'create', operationId: id, username: username.trim(), displayName: displayName.trim() }
      : action.kind === 'edit' ? { action: 'edit', id: action.teacher.id, operationId: id, displayName: displayName.trim(), expectedVersion: action.teacher.version }
      : action.kind === 'status' ? { action: 'status', id: action.teacher.id, operationId: id, status }
      : { action: 'password', id: action.teacher.id, operationId: id, ...(password ? { password } : {}) }) satisfies Parameters<typeof submitTeachingTeacherAccount>[2];
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(null);
    try {
      const result = await submitTeachingTeacherAccount(resolveAdminApiBaseUrl(), token, command, { workspaceId, signal: controller.signal });
      if (controller.signal.aborted) return;
      setPassword('');
      setFrozen(null);
      setOperation(result);
      onUpdate();
      if (result.status === 'completed') {
        onNotice(isPasswordReset ? '密码已重置。' : `${title}已完成。`);
        if (!result.credentialAvailable && !isPasswordReset) onClose();
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(message(failure));
        if (!(failure instanceof Error && 'status' in failure && typeof failure.status === 'number' && failure.status >= 400 && failure.status < 500)) setFrozen(command);
        onUpdate();
      }
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const returnFocusId = action.kind === 'create' ? 'create-teaching-teacher'
    : action.kind === 'receipt' ? action.triggerId ?? `teacher-receipt-${action.operationId}`
    : `teacher-more-${action.teacher.id}`;
  const isRename = action.kind === 'edit';
  const dialogTitle = isRename ? '重命名' : teacher ? `${title} · ${teacher.displayName || teacher.username}` : title;
  const dialogFooter = operation || action.kind === 'receipt'
    ? <Button type="button" variant="outline" disabled={busy} onClick={onClose}>关闭</Button>
    : <><Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button><Button type="submit" form="teaching-teacher-command"
      disabled={busy || !writable || invalid}>{busy ? '正在提交…' : frozen ? '重试原操作' : action.kind === 'create' ? '创建账号' : isPasswordReset ? '确认重置' : '确认'}</Button></>;

  if (isPasswordReset) {
    const canReadCredential = Boolean(operation?.credentialAvailable && operation.allowedActions.includes('credential'));
    const resetBody = operation && resetState ? (
      resetState.tone === 'success' ? (
        <div className="grid gap-3.5">
          <PasswordResetSuccessHeader timestamp={canReadCredential ? undefined : (operation.passwordSetAt ?? operation.updatedAt ?? operation.createdAt)} />
          {canReadCredential ? (
            <AccountPasswordRecord
              key={`${operation.id}:${token}:${writable}:${workspaceId}`}
              kind="teacher-operation"
              workspaceId={workspaceId}
              id={operation.id}
              token={token}
              automatic
              hideHeaderClose
            />
          ) : (
            <p className="text-sm text-muted-foreground">密码已重置，当前账号无密码查看权限。</p>
          )}
        </div>
      ) : !resetState.terminal && !operation.errorCode ? (
        <div className="grid gap-3">
          {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}
          <PasswordResetPendingState busy={busy} onRefresh={() => void load(operation.id)} />
        </div>
      ) : (
        <>
          <PasswordResetFailureState
            message={error || operation.errorMessage || operation.message || '密码重置未完成，请重试。'}
            operationId={operation.id}
            actions={
              <>
                {operation.status === 'failed' ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      setOperation(null);
                      setError(null);
                      setFrozen(null);
                    }}
                  >
                    重新输入
                  </Button>
                ) : null}
                {operation.retryable && operation.allowedActions.includes('retry') ? (
                  <Button type="button" size="sm" variant="outline" disabled={!writable || busy} onClick={() => void retryResetOperation()}>
                    重试
                  </Button>
                ) : null}
                {!resetState.terminal ? (
                  <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void load(operation.id)}>
                    刷新状态
                  </Button>
                ) : null}
                {operation.allowedActions.includes('reconcile') ? (
                  <Button type="button" size="sm" variant="outline" disabled={!writable || busy} onClick={() => setReconciling(true)}>
                    核验并继续
                  </Button>
                ) : null}
              </>
            }
          />
          {reconciling && writable && operation.allowedActions.includes('reconcile') ? (
            <IdentityOperationReconcileDialog
              key={`${operation.id}:${operation.reconciliation.expectedUpdatedAt}`}
              operation={operation}
              token={token}
              writable={writable}
              onClose={() => setReconciling(false)}
              onComplete={value => {
                setReconciling(false);
                setOperation(value);
                onUpdate();
                onNotice('核验结果已提交，请查看重置结果。');
              }}
            />
          ) : null}
        </>
      )
    ) : (
      <form id="teaching-teacher-command" className="grid gap-3.5" onSubmit={event => void submit(event)}>
        <PasswordResetInputField
          id="teacher-reset-password"
          value={password}
          disabled={busy || Boolean(frozen)}
          error={passwordError}
          onChange={next => {
            setPassword(next);
            if (error) setError(null);
          }}
        />
        {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}
        {frozen ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void load(frozen.operationId)}>
              查询原操作
            </Button>
          </div>
        ) : null}
      </form>
    );

    return (
      <AdminDialog
        open
        size="standard"
        title={dialogTitle}
        closeLabel={`关闭${dialogTitle}`}
        pending={busy}
        returnFocusId={returnFocusId}
        onOpenChange={open => { if (!open) onClose(); }}
        footer={dialogFooter}
      >
        {resetBody}
      </AdminDialog>
    );
  }

  const body = operation ? <IdentityOperationPanel operation={operation} token={token} writable={writable} teacherWorkspaceId={workspaceId}
    onUpdate={value => { setOperation(value); onUpdate(); }} onNotice={onNotice} />
    : action.kind === 'receipt' ? busy ? <p role="status">正在查询进度…</p> : <AdminNotice tone="error"
      actions={<Button size="sm" variant="outline" onClick={() => void load(action.operationId)}>重试</Button>}>{error ?? '操作记录不可用。'}</AdminNotice>
    : <form id="teaching-teacher-command" className={isRename ? 'grid gap-3' : 'grid gap-4'} onSubmit={event => void submit(event)}>
      {action.kind === 'create' ? <AdminFormField label="用户名" htmlFor="teacher-username">
        <Input id="teacher-username" required pattern="[a-zA-Z0-9._@\\-]{1,64}" maxLength={64} disabled={busy || Boolean(frozen)} value={username}
          onChange={event => setUsername(event.currentTarget.value)} autoComplete="off" />
      </AdminFormField> : null}
      {wantsName ? <AdminFormField label="教师姓名" htmlFor="teacher-name">
        <Input id="teacher-name" required maxLength={80} disabled={busy || Boolean(frozen)} value={displayName} onChange={event => setDisplayName(event.currentTarget.value)} />
      </AdminFormField> : null}
      {action.kind === 'status' && teacher ? (
        <div className="grid gap-3.5">
          <dl className="admin-dialog-summary">
            <dt>用户名</dt><dd className="font-mono">{teacher.username}</dd>
            {teacher.displayName && teacher.displayName !== teacher.username ? (
              <><dt>教师姓名</dt><dd>{teacher.displayName}</dd></>
            ) : null}
          </dl>
          {status === 'disabled' ? (
            <AdminNotice tone="warning">确认禁用该教师账号？原班级关系将保留。</AdminNotice>
          ) : (
            <p className="text-sm leading-relaxed text-foreground">确认启用该教师账号？</p>
          )}
        </div>
      ) : null}
      {error && <AdminNotice tone="error">{error}</AdminNotice>}
      {frozen && <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void load(frozen.operationId)}>查询原操作</Button>}
    </form>;

  if ((isRename || action.kind === 'status') && !operation) {
    return <AdminDialog open size="compact" title={dialogTitle} closeLabel={isRename ? '关闭重命名' : `关闭${dialogTitle}`} pending={busy} returnFocusId={returnFocusId}
      onOpenChange={open => { if (!open) onClose(); }} footer={dialogFooter}>
      {body}
    </AdminDialog>;
  }
  return <TeachingConfigSheet title={dialogTitle} pending={busy} onClose={onClose} returnFocusId={returnFocusId} footer={dialogFooter}>
    {body}
  </TeachingConfigSheet>;
}
