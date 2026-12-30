'use client';

import dynamic from 'next/dynamic';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { TableCell, TableRow } from '@/components/ui/table';
import type { AdminProfile } from '@/lib/admin-types';
import { teachingReturnPath } from '@/lib/platform-management-navigation';
import type { ManagedLearner, TeachingClass, TeachingLearnerOperation } from '@/lib/teaching-api';
import { AdminActionNotice } from './shared/admin-action-notice';
import { type AdminDataColumn } from './shared/admin-data-table';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice, type AdminNoticeTone } from './shared/admin-notice';
import { useAdminRouter } from './shared/admin-route-link';
import { AdminRoutePlaceholder } from './shared/content-activity';
import type { TeachingImportDialogView } from './teaching-import-dialog';
import { TeachingLearnerAccountDialog } from './teaching-learner-account-dialog';
import { TeachingLearnerDetailDialog } from './teaching-learner-detail-dialog';
import { teachingErrorMessage, useTeachingWorkspaceScope } from './teaching-workspace-scope';
import { useTeachingClassCatalog } from './use-teaching-class-catalog';

const TeachingPasswordResetDialog = dynamic(() =>
  import('./teaching-password-reset-dialog').then((module) => module.TeachingPasswordResetDialog),
);
const TeachingLearnerOperationsDialog = dynamic(() =>
  import('./teaching-learner-operations-dialog').then((module) => module.TeachingLearnerOperationsDialog),
);
const TeachingLearnerCreateDialog = dynamic(() =>
  import('./teaching-learner-create-dialog').then((module) => module.TeachingLearnerCreateDialog),
);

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
  selectedCount,
  exportCount,
  resetCount,
  exporting,
  disabled,
  onOpenSelection,
  onClear,
  onExport,
  onReset,
}: {
  selectedCount: number;
  exportCount: number;
  resetCount: number;
  exporting: boolean;
  disabled: boolean;
  onOpenSelection: () => void;
  onClear: () => void;
  onExport: () => void;
  onReset: () => void;
}) {
  return (
    <div className="admin-roster-selection flex flex-wrap items-center gap-2" role="group" aria-label="学员批量操作" aria-busy={exporting}>
      <Button size="sm" variant="ghost" aria-label={`查看已选 ${selectedCount} 人`} onClick={onOpenSelection}>
        已选 {selectedCount} 人
      </Button>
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

export type LearnersImportDialogState = {
  view: TeachingImportDialogView;
  batchId?: string | null;
  historyView?: 'batches' | 'legacy';
  defaultClassId?: string;
  lockClassId?: boolean;
  returnFocusId?: string;
};

export function useLearnersDeepLink({
  enabled,
  params,
  pathname,
  learnersRef,
  onOpenLearner,
  onOpenImport,
}: {
  enabled: boolean;
  params: Pick<URLSearchParams, 'get' | 'toString'>;
  pathname: string;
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
    if (!key) {
      consumedRef.current = null;
      return;
    }
    if (consumedRef.current === key) return;
    consumedRef.current = key;
    if (learnerId) {
      const matched = learnersRef.current.find((item) => item.id === learnerId);
      callbacksRef.current.onOpenLearner(
        matched ?? { id: learnerId, username: '', displayName: null, studentNo: null, classes: [] },
      );
    } else if (importBatchId) {
      callbacksRef.current.onOpenImport({ view: 'detail', batchId: importBatchId, defaultClassId: paramClassId || undefined });
    } else if (importMode === 'new' || importMode === 'history') {
      callbacksRef.current.onOpenImport({
        view: importMode,
        historyView: importView === 'legacy' ? 'legacy' : 'batches',
        defaultClassId: paramClassId || undefined,
      });
    }
    const next = new URLSearchParams(params.toString());
    for (const param of ['learnerId', 'import', 'importBatchId', 'importView']) next.delete(param);
    if (typeof window !== 'undefined') {
      window.history.replaceState(window.history.state, '', next.size ? `${pathname}?${next}` : pathname);
    }
  }, [enabled, params, pathname, learnersRef]);
}

export function TeachingLearnerExportErrorRow({
  colSpan,
  exportError,
  selected,
  canRetry,
  onRemoveUnavailable,
  onRetry,
}: {
  colSpan: number;
  exportError: { message: string; items?: { userId: string; message: string }[] };
  selected: ManagedLearner[];
  canRetry: boolean;
  onRemoveUnavailable: (ids: Set<string>) => void;
  onRetry: () => void;
}) {
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell colSpan={colSpan} className="px-3 py-2 whitespace-normal">
        <AdminNotice
          tone="error"
          actions={
            exportError.items?.length ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => onRemoveUnavailable(new Set(exportError.items?.map((item) => item.userId)))}
              >
                移除不可导出账号
              </Button>
            ) : canRetry ? (
              <Button size="sm" variant="outline" onClick={onRetry}>重试导出</Button>
            ) : undefined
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
  selected,
  mixedActions,
  exporting,
  canExportLearner,
  canResetLearner,
  onRemove,
  onClose,
}: {
  selected: ManagedLearner[];
  mixedActions: boolean;
  exporting: boolean;
  canExportLearner: (learner: ManagedLearner) => boolean;
  canResetLearner: (learner: ManagedLearner) => boolean;
  onRemove: (learner: ManagedLearner) => void;
  onClose: () => void;
}) {
  return (
    <AdminDialog
      open
      title={`已选 ${selected.length} 名学员`}
      onOpenChange={(open) => { if (!open) onClose(); }}
      footer={<Button variant="outline" onClick={onClose}>关闭</Button>}
    >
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
            <Button size="sm" variant="outline" disabled={exporting} aria-label={`取消选择${learner.username}`} onClick={() => onRemove(learner)}>
              移除
            </Button>
          </li>
        ))}
      </ul>
    </AdminDialog>
  );
}

export function TeachingLearnerHistoryModals({
  operationsUserId,
  historyBatchId,
  historyOperation,
  returnTo,
  actorId,
  token,
  workspaceId,
  profile,
  classes,
  writable,
  isPlatformAdmin,
  onCloseOperations,
  onSelectOperation,
  onCloseBatch,
  onBatchAccepted,
  onBatchRevoked,
  onCloseOperation,
  onOperationChanged,
  onOperationRevoked,
  onCreateFinished,
  onNotice,
}: {
  operationsUserId: string | null;
  historyBatchId: string | null;
  historyOperation: TeachingLearnerOperation | null;
  returnTo: string;
  actorId?: string;
  token: string;
  workspaceId: string;
  profile: AdminProfile | null;
  classes: TeachingClass[];
  writable: boolean;
  isPlatformAdmin: boolean;
  onCloseOperations: () => void;
  onSelectOperation: (item: TeachingLearnerOperation) => void;
  onCloseBatch: () => void;
  onBatchAccepted: () => void;
  onBatchRevoked: () => void;
  onCloseOperation: () => void;
  onOperationChanged: (result: TeachingLearnerOperation) => void | Promise<void>;
  onOperationRevoked: () => void;
  onCreateFinished: () => void | Promise<void>;
  onNotice: (message: string, tone?: AdminNoticeTone) => void;
}) {
  return (
    <>
      {operationsUserId ? (
        <TeachingLearnerOperationsDialog
          actorId={actorId}
          token={token}
          workspaceId={workspaceId}
          userId={operationsUserId}
          isPlatformAdmin={isPlatformAdmin}
          onClose={onCloseOperations}
          onSelect={onSelectOperation}
        />
      ) : null}
      {historyBatchId ? (
        <TeachingPasswordResetDialog
          key={historyBatchId}
          initialBatchId={historyBatchId}
          returnTo={returnTo}
          actorId={actorId}
          token={token}
          workspaceId={workspaceId}
          isPlatformAdmin={isPlatformAdmin}
          profile={profile}
          classes={classes}
          writable={writable}
          onClose={onCloseBatch}
          onAccepted={onBatchAccepted}
          onNotice={onNotice}
          onRevoked={onBatchRevoked}
        />
      ) : null}
      {historyOperation && historyOperation.type && historyOperation.type !== 'learner_create' ? (
        <TeachingLearnerAccountDialog
          key={historyOperation.id}
          actorId={actorId}
          initialOperation={historyOperation}
          token={token}
          workspaceId={workspaceId}
          isPlatformAdmin={isPlatformAdmin}
          onClose={onCloseOperation}
          onChanged={onOperationChanged}
          onRevoked={onOperationRevoked}
        />
      ) : null}
      {historyOperation && (!historyOperation.type || historyOperation.type === 'learner_create') ? (
        <TeachingLearnerCreateDialog
          actorId={actorId}
          classes={classes}
          initialOperation={historyOperation}
          token={token}
          workspaceId={workspaceId}
          isPlatformAdmin={isPlatformAdmin}
          onClose={onCloseOperation}
          onCreated={onCreateFinished}
        />
      ) : null}
    </>
  );
}

export function TeachingLearnerDetailScreen({ learnerId, returnTo }: { learnerId: string; returnTo?: string }) {
  const context = useTeachingWorkspaceScope();
  return (
    <LearnerDetailContent
      key={`${context.source}:${learnerId}`}
      learnerId={learnerId}
      returnTo={teachingReturnPath(returnTo, 'learners')}
      context={context}
    />
  );
}

function LearnerDetailContent({
  learnerId,
  returnTo,
  context,
}: {
  learnerId: string;
  returnTo: string;
  context: ReturnType<typeof useTeachingWorkspaceScope>;
}) {
  const router = useAdminRouter();
  const [notice, setNotice] = useState<string | null>(null);
  const [noticeTone, setNoticeTone] = useState<AdminNoticeTone>('success');
  const [operationsOpen, setOperationsOpen] = useState(false);
  const [resetBatchId, setResetBatchId] = useState<string | null>(null);
  const [operation, setOperation] = useState<TeachingLearnerOperation | null>(null);
  const [revoked, setRevoked] = useState(false);
  const { session, workspace, profile, scope, canLoad, writableWorkspace, isPlatformAdmin } = context;
  const classes = useTeachingClassCatalog(workspace?.id, scope, canLoad, false);
  const writable = writableWorkspace && scope === 'current' && Boolean(classes.data);
  const showNotice = (message: string, tone: AdminNoticeTone = 'success') => {
    setNotice(message);
    setNoticeTone(tone);
  };

  if (!context.ready || !session.isReady) return <AdminRoutePlaceholder />;
  if (!canLoad || !session.token || !workspace) {
    return (
      <div className="admin-screen">
        <AdminNotice tone="info">当前账号无法访问学员资料，请联系管理员。</AdminNotice>
      </div>
    );
  }

  return (
    <div className="admin-screen">
      <AdminActionNotice message={notice} tone={noticeTone} onDismiss={() => setNotice(null)} />
      {classes.error ? (
        <AdminNotice
          tone="error"
          actions={
            <Button variant="outline" onClick={() => void classes.reload()}>
              重新加载班级
            </Button>
          }
        >
          {teachingErrorMessage(classes.error, isPlatformAdmin)}
        </AdminNotice>
      ) : null}
      {revoked ? (
        <AdminNotice
          tone="error"
          actions={
            <Button variant="outline" onClick={() => router.push(returnTo)}>
              返回列表
            </Button>
          }
        >
          账号管理范围已变化，请返回学员列表重新核验。
        </AdminNotice>
      ) : (
        <TeachingLearnerDetailDialog
          presentation="page"
          learner={{ id: learnerId, username: '', displayName: null, studentNo: null, classes: [] }}
          classes={classes.data ?? []}
          token={session.token}
          profile={profile}
          workspaceId={workspace.id}
          writable={writable}
          isPlatformAdmin={isPlatformAdmin}
          onOpenOperations={() => setOperationsOpen(true)}
          onClose={() => router.push(returnTo)}
          onChanged={() => void classes.reload()}
          onNotice={showNotice}
        />
      )}
      <TeachingLearnerHistoryModals
        operationsUserId={operationsOpen ? learnerId : null}
        historyBatchId={resetBatchId}
        historyOperation={operation}
        returnTo={returnTo}
        actorId={profile?.id}
        token={session.token}
        workspaceId={workspace.id}
        profile={profile}
        classes={classes.data ?? []}
        writable={writable}
        isPlatformAdmin={isPlatformAdmin}
        onCloseOperations={() => setOperationsOpen(false)}
        onSelectOperation={(selected) => {
          setOperationsOpen(false);
          if (selected.passwordResetBatchId) setResetBatchId(selected.passwordResetBatchId);
          else setOperation(selected);
        }}
        onCloseBatch={() => setResetBatchId(null)}
        onBatchAccepted={() => void classes.reload()}
        onBatchRevoked={() => {
          setResetBatchId(null);
          setOperationsOpen(false);
          setNotice(null);
          setRevoked(true);
        }}
        onCloseOperation={() => setOperation(null)}
        onOperationChanged={(result) => {
          void classes.reload();
          showNotice(result.message, result.state === 'completed' ? 'success' : result.state === 'failed' ? 'error' : 'warning');
        }}
        onOperationRevoked={() => {
          setOperation(null);
          setOperationsOpen(false);
          setNotice(null);
          setRevoked(true);
        }}
        onCreateFinished={() => void classes.reload()}
        onNotice={showNotice}
      />
    </div>
  );
}
