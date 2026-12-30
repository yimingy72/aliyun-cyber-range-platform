'use client';

import dynamic from 'next/dynamic';
import { useEffect, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { TableCell, TableRow } from '@/components/ui/table';
import type { AdminProfile } from '@/lib/admin-types';
import type { ManagedLearner, TeachingClass, TeachingLearnerAccountAction, TeachingLearnerOperation } from '@/lib/teaching-api';
import { type AdminDataColumn } from './shared/admin-data-table';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice, type AdminNoticeTone } from './shared/admin-notice';
import { ConfirmActionDialog } from './shared/confirm-action-dialog';
import { PasswordViewDialog } from './shared/password-view-dialog';
import type { TeachingImportDialogView } from './teaching-import-dialog';
import { TeachingLearnerAccountDialog } from './teaching-learner-account-dialog';
import {
  TeachingLearnerClassDialog, TeachingLearnerRenameDialog, TeachingLearnerSummaryDialog,
} from './teaching-learner-action-dialogs';

const TeachingPasswordResetDialog = dynamic(() => import('./teaching-password-reset-dialog').then((m) => m.TeachingPasswordResetDialog));
const TeachingLearnerOperationsDialog = dynamic(() => import('./teaching-learner-operations-dialog').then((m) => m.TeachingLearnerOperationsDialog));
const TeachingLearnerCreateDialog = dynamic(() => import('./teaching-learner-create-dialog').then((m) => m.TeachingLearnerCreateDialog));

export type LearnerTarget = { learner: ManagedLearner; returnFocusId: string };
export type LearnerAccountTarget = { learner: ManagedLearner; action: TeachingLearnerAccountAction; returnFocusId?: string };
export type LearnerRemoveTarget = { learner: ManagedLearner; classRow: TeachingClass; returnFocusId: string };
export type LearnersImportDialogState = {
  view: TeachingImportDialogView; batchId?: string | null; historyView?: 'batches' | 'legacy';
  defaultClassId?: string; lockClassId?: boolean; returnFocusId?: string;
};

export function teachingLearnerColumns(embedded: boolean, canSelect: boolean): readonly AdminDataColumn[] {
  if (embedded) {
    return canSelect
      ? [
          { id: 'selected', label: '选择', priority: 'primary', width: '5%', minWidth: '2.75rem' },
          { id: 'name', label: '用户名', priority: 'primary', width: '51%', minWidth: '8rem' },
          { id: 'status', label: '状态', priority: 'primary', width: '16%', minWidth: '5.5rem' },
          { id: 'actions', label: '操作', priority: 'primary', width: '28%', minWidth: '9.25rem' },
        ]
      : [
          { id: 'name', label: '用户名', priority: 'primary', width: '54%', minWidth: '8rem' },
          { id: 'status', label: '状态', priority: 'primary', width: '16%', minWidth: '5.5rem' },
          { id: 'actions', label: '操作', priority: 'primary', width: '30%', minWidth: '9.25rem' },
        ];
  }
  return [
    { id: 'name', label: '用户名', priority: 'primary', width: '26%', minWidth: '6.5rem' },
    { id: 'classes', label: '所属班级', priority: 'secondary', width: '30%', minWidth: '9.5rem' },
    { id: 'expiresAt', label: '到期时间', priority: 'secondary', width: '18%', minWidth: '10.5rem', align: 'left' },
    { id: 'status', label: '状态', priority: 'primary', width: '10%', minWidth: '4rem' },
    { id: 'actions', label: '操作', priority: 'primary', width: '16%', minWidth: '8rem' },
  ];
}

export function TeachingLearnerBulkBar({
  selectedCount, exportCount, resetCount, exporting, disabled, onOpenSelection, onClear, onExport, onReset,
}: {
  selectedCount: number; exportCount: number; resetCount: number; exporting: boolean; disabled: boolean;
  onOpenSelection: () => void; onClear: () => void; onExport: () => void; onReset: () => void;
}) {
  return (
    <div className="admin-roster-selection flex flex-wrap items-center gap-2" role="group" aria-label="学员批量操作" aria-busy={exporting}>
      <Button size="sm" variant="ghost" aria-label={`查看已选 ${selectedCount} 人`} onClick={onOpenSelection}>已选 {selectedCount} 人</Button>
      <Button size="sm" variant="ghost" disabled={exporting} onClick={onClear}>清空选择</Button>
      <div className="ms-auto flex flex-wrap items-center gap-2">
        {exportCount > 0 ? (
          <Button size="sm" disabled={disabled} onClick={onExport}>
            {exporting ? '正在导出账号…' : `导出账号 Excel${exportCount < selectedCount ? `（${exportCount} 人）` : ''}`}
          </Button>
        ) : null}
        {resetCount > 0 ? (
          <Button size="sm" variant="outline" disabled={disabled} onClick={onReset}>
            批量重置密码{resetCount < selectedCount ? `（${resetCount} 人）` : ''}
          </Button>
        ) : null}
      </div>
      {selectedCount === 500 ? <span className="text-xs text-muted-foreground">每次最多选择 500 人</span> : null}
    </div>
  );
}

export function useLearnersDeepLink({ enabled, params, pathname, learnersRef, onOpenLearner, onOpenImport }: {
  enabled: boolean; params: Pick<URLSearchParams, 'get' | 'toString'>; pathname: string;
  learnersRef: React.RefObject<ManagedLearner[]>;
  onOpenLearner: (learner: ManagedLearner) => void;
  onOpenImport: (state: LearnersImportDialogState) => void;
}) {
  const consumedRef = useRef<string | null>(null);
  const callbacksRef = useRef({ onOpenLearner, onOpenImport });
  callbacksRef.current = { onOpenLearner, onOpenImport };
  useEffect(() => {
    if (!enabled) return;
    const learnerId = params.get('learnerId')?.trim() || '';
    const importMode = params.get('import')?.trim() || '';
    const importBatchId = params.get('importBatchId')?.trim() || '';
    const importView = params.get('importView')?.trim() || '';
    const paramClassId = params.get('classId')?.trim() || '';
    const key = [learnerId, importMode, importBatchId, importView].filter(Boolean).join('|');
    if (!key) { consumedRef.current = null; return; }
    if (consumedRef.current === key) return;
    consumedRef.current = key;
    if (learnerId) {
      const matched = learnersRef.current.find((item) => item.id === learnerId);
      callbacksRef.current.onOpenLearner(matched ?? { id: learnerId, username: '', displayName: null, studentNo: null, classes: [] });
    } else if (importBatchId) {
      callbacksRef.current.onOpenImport({ view: 'detail', batchId: importBatchId, defaultClassId: paramClassId || undefined });
    } else if (importMode === 'new' || importMode === 'history') {
      callbacksRef.current.onOpenImport({
        view: importMode, historyView: importView === 'legacy' ? 'legacy' : 'batches', defaultClassId: paramClassId || undefined,
      });
    }
    const next = new URLSearchParams(params.toString());
    for (const param of ['learnerId', 'import', 'importBatchId', 'importView']) next.delete(param);
    if (typeof window !== 'undefined') window.history.replaceState(window.history.state, '', next.size ? `${pathname}?${next}` : pathname);
  }, [enabled, params, pathname, learnersRef]);
}

export function TeachingLearnerExportErrorRow({ colSpan, exportError, selected, canRetry, onRemoveUnavailable, onRetry }: {
  colSpan: number; exportError: { message: string; items?: { userId: string; message: string }[] };
  selected: ManagedLearner[]; canRetry: boolean; onRemoveUnavailable: (ids: Set<string>) => void; onRetry: () => void;
}) {
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell colSpan={colSpan} className="px-3 py-2 whitespace-normal">
        <AdminNotice
          tone="error"
          actions={
            exportError.items?.length ? (
              <Button size="sm" variant="outline" onClick={() => onRemoveUnavailable(new Set(exportError.items?.map((i) => i.userId)))}>
                移除不可导出账号
              </Button>
            ) : canRetry ? <Button size="sm" variant="outline" onClick={onRetry}>重试导出</Button> : undefined
          }
        >
          <div>{exportError.message}</div>
          {exportError.items?.length ? (
            <ul className="mt-1 max-h-32 list-inside list-disc overflow-y-auto">
              {exportError.items.map((item) => (
                <li key={item.userId} className="break-all">
                  {selected.find((l) => l.id === item.userId)?.username ?? '所选学员'}：{item.message}
                </li>
              ))}
            </ul>
          ) : null}
        </AdminNotice>
      </TableCell>
    </TableRow>
  );
}

export function TeachingLearnerSelectionDialog({
  selected, mixedActions, exporting, canExportLearner, canResetLearner, onRemove, onClose,
}: {
  selected: ManagedLearner[]; mixedActions: boolean; exporting: boolean;
  canExportLearner: (learner: ManagedLearner) => boolean; canResetLearner: (learner: ManagedLearner) => boolean;
  onRemove: (learner: ManagedLearner) => void; onClose: () => void;
}) {
  return (
    <AdminDialog open title={`已选 ${selected.length} 名学员`} onOpenChange={(open) => { if (!open) onClose(); }}
      footer={<Button variant="outline" onClick={onClose}>关闭</Button>}>
      <ul className="grid max-h-80 gap-2 overflow-y-auto">
        {selected.map((learner) => (
          <li key={learner.id} className="flex items-center justify-between gap-3 text-sm">
            <span className="min-w-0 break-all">
              {learner.username} · {learner.classes.find((item) => item.current !== false && !item.removedAt)?.name || '待分班'}
            </span>
            {mixedActions ? (
              <span className="ms-auto shrink-0 text-xs text-muted-foreground">
                {[canExportLearner(learner) && '可导出', canResetLearner(learner) && '可重置'].filter(Boolean).join('、') || '无可用操作'}
              </span>
            ) : null}
            <Button size="sm" variant="outline" disabled={exporting} aria-label={`取消选择${learner.username}`} onClick={() => onRemove(learner)}>移除</Button>
          </li>
        ))}
      </ul>
    </AdminDialog>
  );
}

export function TeachingLearnerRowModals({
  token, workspaceId, profile, classes, transferClasses, transferClassesLoading, transferClassesError,
  onRetryTransferClasses, writableWorkspace, isPlatformAdmin, detailTarget, passwordTarget, renameTarget,
  classTarget, removeTarget, removing, accountTarget, onCloseDetail, onOpenOperations, onStartResetPassword,
  onClosePassword, onCloseRename, onRenamed, onCloseClass, onCloseRemove, onConfirmRemove, onCloseAccount,
  onChanged, onAccountChanged, onAccountRevoked, onNotice,
}: {
  token: string; workspaceId: string; profile: AdminProfile | null; classes: TeachingClass[];
  transferClasses: TeachingClass[]; transferClassesLoading: boolean; transferClassesError: string | null;
  onRetryTransferClasses: () => void; writableWorkspace: boolean; isPlatformAdmin: boolean;
  detailTarget: LearnerTarget | null; passwordTarget: LearnerTarget | null; renameTarget: LearnerTarget | null;
  classTarget: LearnerTarget | null; removeTarget: LearnerRemoveTarget | null; removing: boolean;
  accountTarget: LearnerAccountTarget | null; onCloseDetail: () => void; onOpenOperations: (learner: ManagedLearner) => void;
  onStartResetPassword: (learner: ManagedLearner, returnFocusId: string) => void; onClosePassword: () => void;
  onCloseRename: () => void; onRenamed: () => Promise<void>; onCloseClass: () => void; onCloseRemove: () => void;
  onConfirmRemove: () => void; onCloseAccount: () => void; onChanged: () => void | Promise<void>;
  onAccountChanged: (result: TeachingLearnerOperation) => Promise<void>; onAccountRevoked: () => void;
  onNotice: (message: string, tone?: AdminNoticeTone) => void;
}) {
  return (
    <>
      {detailTarget ? (
        <TeachingLearnerSummaryDialog
          key={detailTarget.learner.id} learner={detailTarget.learner} classes={classes} token={token} profile={profile}
          workspaceId={workspaceId} isPlatformAdmin={isPlatformAdmin} returnFocusId={detailTarget.returnFocusId}
          onOpenOperations={() => { const t = detailTarget.learner; onCloseDetail(); onOpenOperations(t); }}
          onResetPassword={
            writableWorkspace && detailTarget.learner.accountActions?.allowedActions.resetPassword
              ? () => { const { learner: t, returnFocusId } = detailTarget; onCloseDetail(); onStartResetPassword(t, returnFocusId); }
              : undefined
          }
          onClose={onCloseDetail}
        />
      ) : null}
      {passwordTarget ? (
        <PasswordViewDialog
          open returnFocusId={passwordTarget.returnFocusId} onClose={onClosePassword}
          recordProps={{
            kind: 'learner', id: passwordTarget.learner.id, token, workspaceId,
            onResetPassword:
              writableWorkspace && passwordTarget.learner.accountActions?.allowedActions.resetPassword
                ? () => { const { learner: t, returnFocusId } = passwordTarget; onClosePassword(); onStartResetPassword(t, returnFocusId); }
                : undefined,
            onClose: onClosePassword,
          }}
        />
      ) : null}
      {renameTarget ? (
        <TeachingLearnerRenameDialog
          key={renameTarget.learner.id} learner={renameTarget.learner} token={token} workspaceId={workspaceId}
          isPlatformAdmin={isPlatformAdmin} returnFocusId={renameTarget.returnFocusId} onClose={onCloseRename} onRenamed={onRenamed}
        />
      ) : null}
      {classTarget ? (
        <TeachingLearnerClassDialog
          key={classTarget.learner.id} learner={classTarget.learner} classes={transferClasses}
          classesLoading={transferClassesLoading} classesError={transferClassesError} onRetryClasses={onRetryTransferClasses}
          token={token} profile={profile} workspaceId={workspaceId} writable={writableWorkspace}
          isPlatformAdmin={isPlatformAdmin} returnFocusId={classTarget.returnFocusId}
          onClose={onCloseClass} onChanged={onChanged} onNotice={onNotice}
        />
      ) : null}
      {removeTarget ? (
        <ConfirmActionDialog
          open title="移出当前班级"
          description={`将“${removeTarget.learner.displayName || removeTarget.learner.username}”移出“${removeTarget.classRow.name}”？历史记录保留。`}
          confirmLabel="确认移出" returnFocusId={removeTarget.returnFocusId} pending={removing}
          onOpenChange={(open) => { if (!open && !removing) onCloseRemove(); }} onConfirm={onConfirmRemove}
        />
      ) : null}
      {accountTarget ? (
        <TeachingLearnerAccountDialog
          key={`${accountTarget.learner.id}:${accountTarget.action}`} learner={accountTarget.learner} action={accountTarget.action}
          actorId={profile?.id} token={token} workspaceId={workspaceId} isPlatformAdmin={isPlatformAdmin}
          returnFocusId={accountTarget.returnFocusId} onClose={onCloseAccount} onChanged={onAccountChanged} onRevoked={onAccountRevoked}
        />
      ) : null}
    </>
  );
}

export function TeachingLearnerHistoryModals({
  operationsUserId, historyBatchId, historyOperation, actorId, token, workspaceId, profile, classes, writable,
  isPlatformAdmin, onCloseOperations, onSelectOperation, onCloseBatch, onBatchAccepted, onBatchRevoked,
  onCloseOperation, onOperationChanged, onOperationRevoked, onCreateFinished, onNotice,
}: {
  operationsUserId: string | null; historyBatchId: string | null; historyOperation: TeachingLearnerOperation | null;
  actorId?: string; token: string; workspaceId: string; profile: AdminProfile | null; classes: TeachingClass[];
  writable: boolean; isPlatformAdmin: boolean; onCloseOperations: () => void;
  onSelectOperation: (item: TeachingLearnerOperation) => void; onCloseBatch: () => void; onBatchAccepted: () => void;
  onBatchRevoked: () => void; onCloseOperation: () => void;
  onOperationChanged: (result: TeachingLearnerOperation) => void | Promise<void>; onOperationRevoked: () => void;
  onCreateFinished: () => void | Promise<void>; onNotice: (message: string, tone?: AdminNoticeTone) => void;
}) {
  return (
    <>
      {operationsUserId ? (
        <TeachingLearnerOperationsDialog
          actorId={actorId} token={token} workspaceId={workspaceId} userId={operationsUserId}
          isPlatformAdmin={isPlatformAdmin} onClose={onCloseOperations} onSelect={onSelectOperation}
        />
      ) : null}
      {historyBatchId ? (
        <TeachingPasswordResetDialog
          key={historyBatchId} initialBatchId={historyBatchId} actorId={actorId} token={token} workspaceId={workspaceId}
          isPlatformAdmin={isPlatformAdmin} profile={profile} classes={classes} writable={writable}
          onClose={onCloseBatch} onAccepted={onBatchAccepted} onNotice={onNotice} onRevoked={onBatchRevoked}
        />
      ) : null}
      {historyOperation && historyOperation.type && historyOperation.type !== 'learner_create' ? (
        <TeachingLearnerAccountDialog
          key={historyOperation.id} actorId={actorId} initialOperation={historyOperation} token={token}
          workspaceId={workspaceId} isPlatformAdmin={isPlatformAdmin}
          onClose={onCloseOperation} onChanged={onOperationChanged} onRevoked={onOperationRevoked}
        />
      ) : null}
      {historyOperation && (!historyOperation.type || historyOperation.type === 'learner_create') ? (
        <TeachingLearnerCreateDialog
          actorId={actorId} classes={classes} initialOperation={historyOperation} token={token}
          workspaceId={workspaceId} isPlatformAdmin={isPlatformAdmin} onClose={onCloseOperation} onCreated={onCreateFinished}
        />
      ) : null}
    </>
  );
}
