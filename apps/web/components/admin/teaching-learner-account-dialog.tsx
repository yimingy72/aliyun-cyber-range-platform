'use client';
import { createClientUuid } from '@/lib/client-uuid';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { AdminApiError } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import {
  deleteTeachingLearnerAccount, fetchTeachingLearnerAccountActions,
  fetchTeachingLearnerOperation, reconcileTeachingLearnerOperation, resetTeachingLearnerPassword,
  retryTeachingLearnerOperation, updateTeachingLearnerAccountStatus,
  type ManagedLearner, type TeachingLearnerAccountAction, type TeachingLearnerAccountActions,
  type TeachingLearnerOperation, type TeachingOperationActor,
} from '@/lib/teaching-api';
import { AccountPasswordRecord } from './account-password-record';
import {
  PasswordResetFailureState,
  PasswordResetInputField,
  PasswordResetPendingState,
  PasswordResetSuccessHeader,
  validateCustomPassword,
} from './password-reset-controls';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { useAccountDraft } from './use-account-draft';
import { teachingErrorMessage } from './teaching-workspace-scope';

export const learnerAccountActionLabels = { disable: '禁用', enable: '启用', resetPassword: '重置密码', delete: '删除' };

function actorLabel(actor: TeachingOperationActor | null | undefined) {
  return actor ? actor.displayName || actor.loginUsername : '未记录';
}

export function TeachingLearnerAccountButtons({ learner, disabled, includeStatus = true, onAction }: {
  learner: ManagedLearner; disabled?: boolean; includeStatus?: boolean; onAction: (action: TeachingLearnerAccountAction) => void;
}) {
  const capabilities = learner.accountActions;
  if (!capabilities) return <span className="text-muted-foreground">—</span>;
  const statusAction = capabilities.allowedActions.enable ? 'enable' : 'disable';
  const actions: TeachingLearnerAccountAction[] = includeStatus ? [statusAction, 'resetPassword', 'delete'] : ['resetPassword', 'delete'];
  if (!actions.some(action => capabilities.allowedActions[action])) {
    return <span className="block truncate text-xs text-muted-foreground" title={capabilities.blockedReason || undefined}>{capabilities.blockedReason || '当前不可操作'}</span>;
  }
  return <div className="flex items-center gap-1">{actions.filter(action => capabilities.allowedActions[action]).map(action =>
    <Button key={action} size="sm" variant={action === 'delete' ? 'destructive' : 'outline'} disabled={disabled} onClick={() => onAction(action)}>{learnerAccountActionLabels[action]}</Button>)}</div>;
}

export function TeachingLearnerAccountDialog({ learner, action = 'disable', initialOperation, actorId, token, workspaceId, isPlatformAdmin, returnFocusId, onClose, onChanged, onRevoked }: {
  learner?: Pick<ManagedLearner, 'id' | 'username' | 'classes'>; action?: TeachingLearnerAccountAction; initialOperation?: TeachingLearnerOperation | null;
  actorId?: string; token: string; workspaceId: string; isPlatformAdmin: boolean;
  returnFocusId?: string;
  onClose: () => void; onChanged: (operation: TeachingLearnerOperation) => void | Promise<void>; onRevoked?: () => void;
}) {
  const base = resolveAdminApiBaseUrl();
  const [capabilities, setCapabilities] = useState<TeachingLearnerAccountActions | null>(null);
  const [loading, setLoading] = useState(!initialOperation);
  const [operation, setOperation] = useState(initialOperation ?? null);
  const [password, setPassword] = useState('');
  const [subject, setSubject] = useState(initialOperation?.reconciliation?.subject ?? '');
  const [identityConfirmed, setIdentityConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [canResendOriginal, setCanResendOriginal] = useState(false);
  const [revoked, setRevoked] = useState(false);
  const [poll, setPoll] = useState(0);
  const operationId = useRef(initialOperation?.id ?? null);
  const originalSubmission = useRef<{ userId: string; action: TeachingLearnerAccountAction;
    input: { operationId: string; expectedVersion: number; password?: string } } | null>(null);
  const readRequest = useRef<AbortController | null>(null);
  const mutationRequest = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const tokenRef = useRef(token); tokenRef.current = token;
  const notified = useRef<string | null>(null);
  const isPasswordResetFlow = !initialOperation && action === 'resetPassword';
  const passwordError = validateCustomPassword(password);
  const draft = useAccountDraft(Boolean(password) && (!operationId.current || Boolean(operation?.credentialRecoveryRequired)), onClose);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      readRequest.current?.abort();
      mutationRequest.current?.abort();
      originalSubmission.current = null;
    };
  }, []);
  const loadActions = useCallback(async () => {
    if (!learner || initialOperation) return;
    const controller = new AbortController();
    readRequest.current?.abort(); readRequest.current = controller;
    setLoading(true); setCapabilities(null); setError(null);
    try {
      const result = await fetchTeachingLearnerAccountActions(base, tokenRef.current, learner.id, { workspaceId, signal: controller.signal });
      if (!controller.signal.aborted && mountedRef.current) setCapabilities(result);
    } catch (failure) {
      if (!controller.signal.aborted && mountedRef.current) {
        if (failure instanceof AdminApiError && [401, 403].includes(failure.status)) {
          setPassword(''); setRevoked(true); onRevoked?.();
        }
        setError(teachingErrorMessage(failure instanceof Error ? failure.message : '账号能力核验失败，请重新核验。', isPlatformAdmin));
      }
    } finally { if (readRequest.current === controller) readRequest.current = null; if (mountedRef.current && !controller.signal.aborted) setLoading(false); }
  }, [base, learner?.id, workspaceId, initialOperation, isPlatformAdmin]);
  useEffect(() => { void loadActions(); }, [loadActions]);

  function remember(id: string, keep = true) {
    if (!actorId) return;
    try {
      const key = `teaching-learner-operations:${actorId}:${workspaceId}`;
      const saved: unknown = JSON.parse(window.sessionStorage.getItem(key) ?? '[]');
      const ids = Array.isArray(saved) ? saved.filter((item): item is string => typeof item === 'string' && item !== id) : [];
      window.sessionStorage.setItem(key, JSON.stringify((keep ? [id, ...ids] : ids).slice(0, 10)));
    } catch { /* The server keeps the durable operation when browser storage is blocked. */ }
  }

  async function apply(result: TeachingLearnerOperation) {
    originalSubmission.current = null;
    setCanResendOriginal(false);
    setOperation(result); setUnconfirmed(false); setPassword('');
    const revision = `${result.id}:${result.state}:${result.updatedAt ?? ''}`;
    if (notified.current !== revision) { notified.current = revision; await onChanged(result); }
  }

  function revoke(failure: unknown) {
    if (!(failure instanceof AdminApiError) || ![401, 403].includes(failure.status)) return;
    setPassword(''); setOperation(null); setCapabilities(null); setRevoked(true);
    originalSubmission.current = null; setCanResendOriginal(false);
    onRevoked?.();
  }

  async function run(task: (signal: AbortSignal) => Promise<TeachingLearnerOperation>, submitting = false) {
    if (busy || revoked) return;
    const controller = new AbortController(); mutationRequest.current?.abort(); mutationRequest.current = controller;
    setBusy(true); setError(null);
    try {
      const result = await task(controller.signal);
      if (!controller.signal.aborted && mountedRef.current) await apply(result);
    } catch (failure) {
      if (controller.signal.aborted || !mountedRef.current) return;
      revoke(failure);
      if (!submitting && failure instanceof AdminApiError && failure.status === 404 && originalSubmission.current) {
        setUnconfirmed(true); setCanResendOriginal(true);
      }
      if (submitting && operationId.current && !(failure instanceof AdminApiError && [401, 403].includes(failure.status))) {
        try {
          const result = await fetchTeachingLearnerOperation(base, tokenRef.current, operationId.current, { workspaceId, signal: controller.signal });
          if (!controller.signal.aborted && mountedRef.current) { await apply(result); return; }
        } catch (lookupFailure) {
          if (controller.signal.aborted || !mountedRef.current) return;
          revoke(lookupFailure);
          const details = failure instanceof AdminApiError && failure.details && typeof failure.details === 'object'
            ? failure.details as Record<string, unknown> : null;
          if (lookupFailure instanceof AdminApiError && lookupFailure.status === 404 && details?.accepted === false && details.operationId === operationId.current) {
            remember(operationId.current, false); operationId.current = null;
            originalSubmission.current = null;
            setPassword(''); setCapabilities(null); setUnconfirmed(false); setCanResendOriginal(false);
          } else {
            setUnconfirmed(true);
            setCanResendOriginal(lookupFailure instanceof AdminApiError && lookupFailure.status === 404 && Boolean(originalSubmission.current));
          }
        }
      }
      if (!controller.signal.aborted && mountedRef.current) setError(teachingErrorMessage(failure instanceof Error ? failure.message : '操作结果尚未确认，请核验原操作。', isPlatformAdmin));
    } finally {
      if (mutationRequest.current === controller) mutationRequest.current = null;
      if (mountedRef.current) setBusy(false);
    }
  }

  async function submit() {
    if (!learner || !capabilities?.allowedActions[action] || operationId.current || busy || revoked) return;
    if (action === 'resetPassword' && passwordError) return;
    const id = createClientUuid(); operationId.current = id; remember(id);
    originalSubmission.current = { userId: learner.id, action, input: { operationId: id, expectedVersion: capabilities.identityVersion,
      ...(action === 'resetPassword' && password ? { password } : {}) } };
    await run(sendOriginal, true);
    setPassword('');
  }

  function restartResetInput() {
    operationId.current = null;
    originalSubmission.current = null;
    setOperation(null);
    setError(null);
    setUnconfirmed(false);
    setCanResendOriginal(false);
    setPassword('');
    void loadActions();
  }

  function sendOriginal(signal: AbortSignal) {
    const submission = originalSubmission.current;
    if (!submission) return Promise.reject(new Error('原请求内容已清除，请核验服务端原操作。'));
    const { userId, action: originalAction, input } = submission;
    if (originalAction === 'delete') return deleteTeachingLearnerAccount(base, tokenRef.current, userId, input, { workspaceId, signal });
    if (originalAction === 'resetPassword') return resetTeachingLearnerPassword(base, tokenRef.current, userId, input, { workspaceId, signal });
    return updateTeachingLearnerAccountStatus(base, tokenRef.current, userId, { ...input, status: originalAction === 'enable' ? 'active' : 'disabled' }, { workspaceId, signal });
  }

  const pollCallbacks = useRef({ apply, revoke });
  pollCallbacks.current = { apply, revoke };

  useEffect(() => { setSubject(operation?.reconciliation?.subject ?? ''); setIdentityConfirmed(false); }, [operation?.id, operation?.updatedAt]);
  const isPollingReset = Boolean(
    isPasswordResetFlow && operation && !revoked && !busy
    && ['queued', 'running', 'preparing'].includes(operation.state)
    && !operation.errorCode && !operation.requiresReview && !operation.credentialRecoveryRequired,
  );
  useEffect(() => {
    if (!isPollingReset || !operation) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void fetchTeachingLearnerOperation(base, tokenRef.current, operation.id, { workspaceId, signal: controller.signal })
        .then(async result => {
          if (controller.signal.aborted) return;
          await pollCallbacks.current.apply(result);
          setPoll(value => value + 1);
        })
        .catch(failure => {
          if (!controller.signal.aborted) {
            pollCallbacks.current.revoke(failure);
            setError(teachingErrorMessage(failure instanceof Error ? failure.message : '操作状态查询失败，请重试。', isPlatformAdmin));
          }
        });
    }, 1500);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [isPollingReset, operation?.id, operation?.state, operation?.updatedAt, base, workspaceId, isPlatformAdmin, poll]);

  const createReconciliation = operation?.type === 'learner_create' && Boolean(operation?.requiresReview);
  const currentClass = learner?.classes.find(item => item.current !== false && !item.removedAt);
  const resetTargetLabel = learner?.username || operation?.username || '学员';

  if (isPasswordResetFlow) {
    const canViewResetPassword = Boolean(operation?.state === 'completed' && (operation.allowedActions.viewPassword ?? operation.allowedActions.claimCredential) && !revoked);
    const resetInProgress = Boolean(operation && ['queued', 'running', 'preparing'].includes(operation.state) && !operation.errorCode && !operation.requiresReview && !operation.credentialRecoveryRequired);
    const resetFooter = (
      <>
        <Button type="button" variant="outline" disabled={busy} onClick={draft.close}>
          {operation || operationId.current || revoked ? '关闭' : '取消'}
        </Button>
        {!operation && !operationId.current && !revoked ? (
          <Button
            type="submit"
            form="teaching-learner-reset-password"
            disabled={busy || loading || !capabilities?.allowedActions.resetPassword || Boolean(passwordError)}
          >
            {busy ? '正在重置…' : '确认重置'}
          </Button>
        ) : null}
      </>
    );

    return (
      <>
        <AdminDialog
          open
          size="standard"
          title={`重置密码 · ${resetTargetLabel}`}
          pending={busy}
          returnFocusId={returnFocusId}
          onOpenChange={open => { if (!open) draft.close(); }}
          footer={resetFooter}
        >
          <div className="grid gap-3.5">
            {error && !operation ? <AdminNotice tone="error">{error}</AdminNotice> : null}

            {!operation && !revoked ? (
              <form
                id="teaching-learner-reset-password"
                className="grid gap-3.5"
                onSubmit={event => {
                  event.preventDefault();
                  void submit();
                }}
              >
                {loading ? <p role="status" className="text-xs text-muted-foreground">正在加载…</p> : null}
                {!loading && !capabilities?.allowedActions.resetPassword ? (
                  <AdminNotice
                    tone="warning"
                    actions={!operationId.current ? (
                      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void loadActions()}>
                        重新核验账号
                      </Button>
                    ) : undefined}
                  >
                    {capabilities?.blockedReason || '账号状态或权限已变化，请重新核验。'}
                  </AdminNotice>
                ) : null}
                <PasswordResetInputField
                  id="learner-reset-password"
                  value={password}
                  disabled={busy || Boolean(operationId.current)}
                  error={passwordError}
                  onChange={next => {
                    setPassword(next);
                    if (error) setError(null);
                  }}
                />
                {unconfirmed && operationId.current ? (
                  <AdminNotice tone="warning">
                    提交结果尚未确认，请核验原操作。
                    <p className="mt-1 break-all font-mono text-xs">{operationId.current}</p>
                  </AdminNotice>
                ) : null}
                {operationId.current ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void run(signal => fetchTeachingLearnerOperation(base, token, operationId.current!, { workspaceId, signal }))}
                    >
                      核验原操作
                    </Button>
                    {canResendOriginal ? (
                      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void run(sendOriginal, true)}>
                        重新发送原请求
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </form>
            ) : null}

            {operation ? (
              operation.state === 'completed' ? (
                <div className="grid gap-3.5">
                  <PasswordResetSuccessHeader timestamp={canViewResetPassword ? undefined : (operation.passwordSetAt ?? operation.updatedAt ?? operation.createdAt)} />
                  {canViewResetPassword ? (
                    <AccountPasswordRecord
                      key={`${operation.id}:${workspaceId}`}
                      kind="learner-operation"
                      id={operation.id}
                      token={token}
                      workspaceId={workspaceId}
                      automatic
                      hideHeaderClose
                      onDenied={failure => {
                        revoke(failure);
                        setError(teachingErrorMessage(failure.message, isPlatformAdmin));
                      }}
                    />
                  ) : (
                    <p className="text-sm text-muted-foreground">密码已重置，当前账号无密码查看权限。</p>
                  )}
                </div>
              ) : resetInProgress ? (
                <div className="grid gap-3">
                  {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}
                  <PasswordResetPendingState
                    busy={busy}
                    onRefresh={() => void run(signal => fetchTeachingLearnerOperation(base, token, operation.id, { workspaceId, signal }))}
                  />
                </div>
              ) : (
                <div className="grid gap-3.5">
                  <PasswordResetFailureState
                    message={error || operation.message || '密码重置未完成，请重试。'}
                    operationId={operation.id}
                    actions={
                      <>
                        {operation.state === 'failed' ? (
                          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={restartResetInput}>
                            重新输入
                          </Button>
                        ) : null}
                        {!['completed', 'failed', 'superseded'].includes(operation.state) ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy || revoked}
                            onClick={() => void run(signal => fetchTeachingLearnerOperation(base, token, operation.id, { workspaceId, signal }))}
                          >
                            刷新状态
                          </Button>
                        ) : null}
                        {operation.allowedActions.retry && !operation.credentialRecoveryRequired ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy || revoked}
                            onClick={() => void run(signal => retryTeachingLearnerOperation(base, token, operation.id, { workspaceId, signal }))}
                          >
                            重试
                          </Button>
                        ) : null}
                        {operation.allowedActions.reconcile && operation.updatedAt && !operation.credentialRecoveryRequired ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy || revoked}
                            onClick={() => void run(signal => reconcileTeachingLearnerOperation(base, token, operation.id, { expectedUpdatedAt: operation.updatedAt! }, { workspaceId, signal }))}
                          >
                            核验原身份并继续
                          </Button>
                        ) : null}
                      </>
                    }
                  />
                  {operation.credentialRecoveryRequired && operation.allowedActions.regenerateCredential && operation.updatedAt ? (
                    <div className="grid gap-3">
                      <PasswordResetInputField
                        id="learner-recovery-password"
                        value={password}
                        disabled={busy || revoked}
                        error={passwordError}
                        hint="原密码结果未确认，重新设置将覆盖当前密码。"
                        onChange={setPassword}
                      />
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          disabled={busy || revoked || Boolean(passwordError)}
                          onClick={() => {
                            void run(
                              signal => reconcileTeachingLearnerOperation(
                                base,
                                token,
                                operation.id,
                                { expectedUpdatedAt: operation.updatedAt!, resetExpiredCredential: true, ...(password ? { password } : {}) },
                                { workspaceId, signal },
                              ),
                              true,
                            );
                          }}
                        >
                          重新生成密码并继续
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </div>
              )
            ) : null}
          </div>
        </AdminDialog>
        {draft.confirmation}
      </>
    );
  }

  const title = operation ? '学员账号操作回执' : `${learnerAccountActionLabels[action]}学员账号`;
  return <>
    <AdminDialog open size={operation ? 'standard' : 'compact'} title={title} pending={busy} returnFocusId={returnFocusId} onOpenChange={open => { if (!open) draft.close(); }} footer={<>
      <Button variant="outline" disabled={busy} onClick={draft.close}>
        {operation || operationId.current || revoked ? '关闭' : '取消'}
      </Button>
      {!operation && !operationId.current && !revoked ? <Button
        variant={action === 'delete' ? 'destructive' : 'default'}
        disabled={busy || loading || !capabilities?.allowedActions[action]}
        onClick={() => void submit()}
      >确认{learnerAccountActionLabels[action]}</Button> : null}
    </>}>
      <div className="grid gap-3.5">
        {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}
        {!operation && !revoked ? <>
          <dl className="admin-dialog-summary">
            <dt>用户名</dt><dd className="font-mono">{learner?.username}</dd>
            <dt>当前班级</dt><dd>{currentClass?.name || '待分班'}</dd>
          </dl>
          {loading ? <p role="status" className="text-xs text-muted-foreground">正在加载…</p> : null}
          {!loading && !capabilities?.allowedActions[action] ? (
            <AdminNotice
              tone="warning"
              actions={!operationId.current ? (
                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void loadActions()}>
                  重新核验账号
                </Button>
              ) : undefined}
            >
              {capabilities?.blockedReason || '账号状态或权限已变化，请重新核验。'}
            </AdminNotice>
          ) : null}
          {action === 'disable' ? <p className="text-sm leading-relaxed text-muted-foreground">禁用后该学员无法登录，历史记录保留。</p> : null}
          {action === 'enable' ? <p className="text-sm leading-relaxed text-foreground">确认启用该学员账号？</p> : null}
          {action === 'delete' && capabilities ? (
            <AdminNotice tone="warning" aria-label="删除账号影响">
              <p>删除后账号不可恢复，历史答卷与成绩保留。</p>
              {(capabilities.deleteImpact.activities !== null || capabilities.deleteImpact.environments !== null) ? (
                <p className="mt-1 text-xs opacity-90">
                  {[
                    capabilities.deleteImpact.activities !== null ? `进行中活动 ${capabilities.deleteImpact.activities} 项` : null,
                    capabilities.deleteImpact.environments !== null ? `关联环境 ${capabilities.deleteImpact.environments} 个` : null,
                  ].filter(Boolean).join(' · ')}
                </p>
              ) : null}
            </AdminNotice>
          ) : null}
        </> : null}
        {unconfirmed && operationId.current ? <AdminNotice tone="warning">
          提交结果尚未确认，请核验原操作。
          <p className="mt-2 break-all font-mono text-xs">{operationId.current}</p>
        </AdminNotice> : null}
        {!operation && operationId.current && !revoked ? <Button variant="outline" disabled={busy}
          onClick={() => void run(signal => fetchTeachingLearnerOperation(base, token, operationId.current!, { workspaceId, signal }))}>
          核验原操作
        </Button> : null}
        {!operation && canResendOriginal && !revoked ? <div className="grid gap-2">
          <p className="text-sm">服务端尚未查询到原操作，可重新发送本次已确认的原请求。{action === 'resetPassword' ? '关闭窗口后，本机不再保留请求中的密码。' : ''}</p>
          <Button variant="outline" disabled={busy} onClick={() => void run(sendOriginal, true)}>重新发送原请求</Button>
        </div> : null}
        {operation ? <>
          <AdminNotice tone={operation.state === 'completed' ? 'success' : operation.state === 'failed' ? 'error' : 'warning'}>
            {operation.message}
          </AdminNotice>
          {(operation.state !== 'completed' || operation.requiresReview) ? (
            <details className="text-xs text-muted-foreground">
              <summary className="cursor-pointer">操作编号</summary>
              <p className="mt-1 break-all font-mono">{operation.id}</p>
            </details>
          ) : null}
          {(operation.actors || operation.credentialDelivery) && (operation.actors?.recovery || operation.state !== 'completed') ? <dl className="admin-dialog-summary" aria-label="账号操作归属">
            <dt>发起人</dt><dd>{actorLabel(operation.actors?.initiator)}</dd>
            <dt>后续处理</dt><dd>{operation.actors?.recovery ? actorLabel(operation.actors.recovery) : '尚无后续处理'}</dd>
          </dl> : null}
          {operation.type === 'learner_delete' ? <dl className="admin-dialog-summary" aria-label="账号删除分项结果">
            {!(operation.state === 'completed' && operation.accountDeletedAt) ? (
              <><dt>登录账号</dt><dd>{operation.accountDeletedAt ? '已删除' : '删除结果待确认'}</dd></>
            ) : null}
            <dt>班级关系</dt><dd>{operation.effects?.enrollment === 'closed' ? '已关闭' : '待核验'}</dd>
            <dt>历史记录</dt><dd>保留</dd>
            {operation.effects?.activities != null ? (
              <><dt>活动与答卷</dt><dd>{`${operation.effects.activities} 项`}</dd></>
            ) : null}
            {operation.effects?.resourceRecovery && operation.effects.resourceRecovery !== 'not_integrated' ? (
              <><dt>资源回收</dt><dd>{operation.effects.resourceRecovery}</dd></>
            ) : null}
          </dl> : null}
          {operation.credentialRecoveryRequired ? <AdminNotice tone="warning">
            {operation.passwordResetBatchId && operation.stage === 'awaiting_validation'
              ? '本次重置尚未执行，继续时将重新生成密码并替换当前密码。'
              : '原密码结果未确认，重新设置将覆盖当前密码。'}
          </AdminNotice> : null}
          {operation.credentialRecoveryRequired && operation.allowedActions.regenerateCredential ? <PasswordResetInputField
            id="learner-recovery-password"
            ariaLabel="学员新密码"
            value={password}
            disabled={busy || revoked}
            error={passwordError}
            hint="留空重新生成随机密码，成功后可直接查看或复制。"
            onChange={setPassword}
          /> : null}
          {(!['completed', 'failed', 'superseded'].includes(operation.state)
            || (operation.allowedActions.retry && !operation.credentialRecoveryRequired)
            || (operation.allowedActions.reconcile && operation.updatedAt && !operation.credentialRecoveryRequired && !createReconciliation)
            || (operation.allowedActions.regenerateCredential && operation.credentialRecoveryRequired && operation.updatedAt)) ? (
            <div className="flex flex-wrap gap-2">
              {!['completed', 'failed', 'superseded'].includes(operation.state) ? <Button variant="outline" disabled={busy || revoked}
                onClick={() => void run(signal => fetchTeachingLearnerOperation(base, token, operation.id, { workspaceId, signal }))}>
                刷新操作状态
              </Button> : null}
              {operation.allowedActions.retry && !operation.credentialRecoveryRequired ? <Button variant="outline" disabled={busy || revoked}
                onClick={() => void run(signal => retryTeachingLearnerOperation(base, token, operation.id, { workspaceId, signal }))}>
                重试原操作
              </Button> : null}
              {operation.allowedActions.reconcile && operation.updatedAt && !operation.credentialRecoveryRequired && !createReconciliation ? <Button variant="outline" disabled={busy || revoked}
                onClick={() => void run(signal => reconcileTeachingLearnerOperation(base, token, operation.id, { expectedUpdatedAt: operation.updatedAt! }, { workspaceId, signal }))}>
                核验原身份并继续
              </Button> : null}
              {operation.allowedActions.regenerateCredential && operation.credentialRecoveryRequired && operation.updatedAt ? <Button
                disabled={busy || revoked || Boolean(passwordError)} onClick={() => {
                  void run(signal => reconcileTeachingLearnerOperation(base, token, operation.id,
                    { expectedUpdatedAt: operation.updatedAt!, resetExpiredCredential: true, ...(password ? { password } : {}) },
                    { workspaceId, signal }), true);
                }}>
                重新生成密码并继续
              </Button> : null}
            </div>
          ) : null}
          {createReconciliation && operation.allowedActions.reconcile && isPlatformAdmin ? <section className="grid gap-3 border-t border-border pt-3" aria-label="核验学员身份">
            <p className="text-sm">请核对身份服务中的原用户名与身份编号，再继续本次原操作。</p>
            <p className="break-all font-mono text-xs">{operation.reconciliation?.username}</p>
            <label className="grid gap-1 text-sm">身份编号（subject）<Input aria-label="核验学员身份编号" value={subject} disabled={busy || revoked || Boolean(operation.reconciliation?.subject)} maxLength={192} onChange={event => { setSubject(event.target.value); setIdentityConfirmed(false); }} /></label>
            <label className="flex items-center gap-2 text-sm"><Checkbox aria-label="确认原学员身份" checked={identityConfirmed} disabled={busy || revoked} onCheckedChange={value => setIdentityConfirmed(value === true)} />已核对用户名与身份编号属于本次原操作</label>
            <Button disabled={busy || revoked || !subject.trim() || !identityConfirmed || !operation.updatedAt} onClick={() => void run(signal => reconcileTeachingLearnerOperation(base, token, operation.id, { subject: subject.trim(), expectedUpdatedAt: operation.updatedAt! }, { workspaceId, signal }))}>核验并继续原操作</Button>
          </section> : null}
          {operation.requiresReview && !operation.allowedActions.retry && !operation.allowedActions.reconcile && !operation.allowedActions.regenerateCredential ? <AdminNotice tone="warning">
            请将本页操作编号交给管理员核验。处理后点击“刷新操作状态”查看结果。
          </AdminNotice> : null}
        </> : null}
        {operation?.state === 'completed' && (operation.allowedActions.viewPassword ?? operation.allowedActions.claimCredential) && !revoked ? <AccountPasswordRecord key={`${operation.id}:${token}:${workspaceId}`} kind="learner-operation" id={operation.id} token={token} workspaceId={workspaceId} automatic hideHeaderClose onDenied={failure => { revoke(failure); setError(teachingErrorMessage(failure.message, isPlatformAdmin)); }} /> : null}
      </div>
    </AdminDialog>
    {draft.confirmation}
  </>;
}
