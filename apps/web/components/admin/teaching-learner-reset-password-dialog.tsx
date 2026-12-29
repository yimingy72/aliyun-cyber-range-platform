'use client';

import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import type {
  reconcileTeachingLearnerOperation,
  TeachingLearnerAccountActions,
  TeachingLearnerOperation,
} from '@/lib/teaching-api';
import {
  PasswordResetFailureState,
  PasswordResetInputField,
  PasswordResetPendingState,
  PasswordResetSuccessHeader,
} from './password-reset-controls';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';

export function TeachingLearnerResetPasswordDialog({
  title,
  busy,
  loading,
  revoked,
  returnFocusId,
  error,
  operation,
  operationId,
  unconfirmed,
  canResendOriginal,
  capabilities,
  password,
  passwordError,
  resetInProgress,
  canViewCredential,
  capabilityBlockedNotice,
  passwordRecordNode,
  draftConfirmation,
  onClose,
  onSubmit,
  onPasswordChange,
  onRefreshOp,
  onResendOriginal,
  onRestartResetInput,
  onRetryOp,
  onReconcileOp,
}: {
  title: string;
  busy: boolean;
  loading: boolean;
  revoked: boolean;
  returnFocusId?: string;
  error: string | null;
  operation: TeachingLearnerOperation | null;
  operationId: string | null;
  unconfirmed: boolean;
  canResendOriginal: boolean;
  capabilities: TeachingLearnerAccountActions | null;
  password: string;
  passwordError: string | null;
  resetInProgress: boolean;
  canViewCredential: boolean;
  capabilityBlockedNotice: ReactNode;
  passwordRecordNode: ReactNode;
  draftConfirmation: ReactNode;
  onClose: () => void;
  onSubmit: () => void;
  onPasswordChange: (next: string, clearError?: boolean) => void;
  onRefreshOp: (id: string) => void;
  onResendOriginal: () => void;
  onRestartResetInput: () => void;
  onRetryOp: (id: string) => void;
  onReconcileOp: (
    op: TeachingLearnerOperation,
    extra: Parameters<typeof reconcileTeachingLearnerOperation>[3],
    submitting?: boolean,
  ) => void;
}) {
  return (
    <>
      <AdminDialog
        open
        size="standard"
        title={title}
        pending={busy}
        returnFocusId={returnFocusId}
        onOpenChange={(open) => { if (!open) onClose(); }}
        footer={
          <>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              {operation || operationId || revoked ? '关闭' : '取消'}
            </Button>
            {!operation && !operationId && !revoked ? (
              <Button
                type="submit"
                form="teaching-learner-reset-password"
                disabled={busy || loading || !capabilities?.allowedActions.resetPassword || Boolean(passwordError)}
              >
                {busy ? '正在重置…' : '确认重置'}
              </Button>
            ) : null}
          </>
        }
      >
        <div className="grid gap-3.5">
          {error && !operation ? <AdminNotice tone="error">{error}</AdminNotice> : null}
          {!operation && !revoked ? (
            <form
              id="teaching-learner-reset-password"
              className="grid gap-3.5"
              onSubmit={(e) => {
                e.preventDefault();
                onSubmit();
              }}
            >
              {loading ? <p role="status" className="text-xs text-muted-foreground">正在加载…</p> : null}
              {capabilityBlockedNotice}
              <PasswordResetInputField
                id="learner-reset-password"
                value={password}
                disabled={busy || Boolean(operationId)}
                error={passwordError}
                onChange={(next) => onPasswordChange(next, true)}
              />
              {unconfirmed && operationId ? (
                <AdminNotice tone="warning">
                  提交结果尚未确认，请核验原操作。
                  <p className="mt-1 break-all font-mono text-xs">{operationId}</p>
                </AdminNotice>
              ) : null}
              {operationId ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => onRefreshOp(operationId)}>
                    核验原操作
                  </Button>
                  {canResendOriginal ? (
                    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onResendOriginal}>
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
                <PasswordResetSuccessHeader
                  timestamp={canViewCredential ? undefined : (operation.passwordSetAt ?? operation.updatedAt ?? operation.createdAt)}
                />
                {passwordRecordNode ?? <p className="text-sm text-muted-foreground">密码已重置，当前账号无密码查看权限。</p>}
              </div>
            ) : resetInProgress ? (
              <div className="grid gap-3">
                {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}
                <PasswordResetPendingState busy={busy} onRefresh={() => onRefreshOp(operation.id)} />
              </div>
            ) : (
              <div className="grid gap-3.5">
                <PasswordResetFailureState
                  message={error || operation.message || '密码重置未完成，请重试。'}
                  operationId={operation.id}
                  actions={
                    <>
                      {operation.state === 'failed' ? (
                        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onRestartResetInput}>
                          重新输入
                        </Button>
                      ) : null}
                      {!['completed', 'failed', 'superseded'].includes(operation.state) ? (
                        <Button type="button" size="sm" variant="outline" disabled={busy || revoked} onClick={() => onRefreshOp(operation.id)}>
                          刷新状态
                        </Button>
                      ) : null}
                      {operation.allowedActions.retry && !operation.credentialRecoveryRequired ? (
                        <Button type="button" size="sm" variant="outline" disabled={busy || revoked} onClick={() => onRetryOp(operation.id)}>
                          重试
                        </Button>
                      ) : null}
                      {operation.allowedActions.reconcile && operation.updatedAt && !operation.credentialRecoveryRequired ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={busy || revoked}
                          onClick={() => onReconcileOp(operation, { expectedUpdatedAt: operation.updatedAt! })}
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
                      onChange={(next) => onPasswordChange(next, false)}
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        disabled={busy || revoked || Boolean(passwordError)}
                        onClick={() =>
                          onReconcileOp(
                            operation,
                            { expectedUpdatedAt: operation.updatedAt!, resetExpiredCredential: true, ...(password ? { password } : {}) },
                            true,
                          )
                        }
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
      {draftConfirmation}
    </>
  );
}
