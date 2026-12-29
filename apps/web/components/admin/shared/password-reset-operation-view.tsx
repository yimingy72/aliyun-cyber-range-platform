'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { operationState, type IdentityOperation } from '@/lib/platform-accounts-api';
import { AccountPasswordRecord } from '../account-password-record';
import { IdentityOperationReconcileDialog } from '../identity-operation-reconcile-dialog';
import { PasswordResetFailureState, PasswordResetPendingState, PasswordResetSuccessHeader } from '../password-reset-controls';
import { AdminNotice } from './admin-notice';

export function useOperationPolling<T>(
  enabled: boolean,
  pollKey: string | null,
  fetcher: (signal: AbortSignal) => Promise<T>,
  onResult: (value: T) => void | Promise<void>,
  onError: (error: unknown) => void,
  intervalMs = 1500,
) {
  const [tick, setTick] = useState(0);
  const callbacks = useRef({ fetcher, onResult, onError });
  callbacks.current = { fetcher, onResult, onError };

  useEffect(() => {
    if (!enabled || !pollKey) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void callbacks.current.fetcher(controller.signal)
        .then(async (result) => {
          if (controller.signal.aborted) return;
          await callbacks.current.onResult(result);
          setTick((v) => v + 1);
        })
        .catch((failure) => {
          if (!controller.signal.aborted) callbacks.current.onError(failure);
        });
    }, intervalMs);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [enabled, pollKey, intervalMs, tick]);
}

export function PasswordResetOperationView({
  operation,
  token,
  kind,
  workspaceId,
  writable = true,
  busy,
  error,
  reconciling,
  noPermissionMessage = '密码已重置，当前账号无密码查看权限。',
  onReconcilingChange,
  onRestart,
  onRefresh,
  onRetry,
  onReconcileComplete,
}: {
  operation: IdentityOperation;
  token: string;
  kind: 'identity-operation' | 'teacher-operation';
  workspaceId?: string;
  writable?: boolean;
  busy: boolean;
  error: string | null;
  reconciling: boolean;
  noPermissionMessage?: string;
  onReconcilingChange: (open: boolean) => void;
  onRestart: () => void;
  onRefresh: () => void;
  onRetry: () => void;
  onReconcileComplete: (next: IdentityOperation) => void;
}) {
  const state = operationState(operation);
  const canReadCredential = Boolean(operation.credentialAvailable && operation.allowedActions.includes('credential'));

  if (state.tone === 'success') {
    return (
      <div className="grid gap-3.5">
        <PasswordResetSuccessHeader
          timestamp={canReadCredential ? undefined : (operation.passwordSetAt ?? operation.updatedAt ?? operation.createdAt)}
        />
        {canReadCredential ? (
          <AccountPasswordRecord
            key={`${operation.id}:${writable}:${workspaceId ?? ''}`}
            kind={kind}
            id={operation.id}
            token={token}
            workspaceId={workspaceId}
            automatic
            hideHeaderClose
          />
        ) : (
          <p className="text-sm text-muted-foreground">{noPermissionMessage}</p>
        )}
      </div>
    );
  }

  if (!state.terminal && !operation.errorCode) {
    return (
      <div className="grid gap-3">
        {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}
        <PasswordResetPendingState busy={busy} onRefresh={onRefresh} />
      </div>
    );
  }

  return (
    <>
      <PasswordResetFailureState
        message={error || operation.errorMessage || operation.message || '密码重置未完成，请重试。'}
        operationId={operation.id}
        actions={
          <>
            {operation.status === 'failed' ? (
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onRestart}>重新输入</Button>
            ) : null}
            {operation.retryable && operation.allowedActions.includes('retry') ? (
              <Button type="button" size="sm" variant="outline" disabled={!writable || busy} onClick={onRetry}>重试</Button>
            ) : null}
            {!state.terminal ? (
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onRefresh}>刷新状态</Button>
            ) : null}
            {operation.allowedActions.includes('reconcile') ? (
              <Button type="button" size="sm" variant="outline" disabled={!writable || busy} onClick={() => onReconcilingChange(true)}>核验并继续</Button>
            ) : null}
          </>
        }
      />
      {reconciling && writable && operation.allowedActions.includes('reconcile') ? (
        <IdentityOperationReconcileDialog
          key={`${operation.id}:${operation.reconciliation.expectedUpdatedAt}`}
          operation={operation}
          token={token}
          writable={writable && !busy}
          onClose={() => onReconcilingChange(false)}
          onComplete={onReconcileComplete}
        />
      ) : null}
    </>
  );
}
