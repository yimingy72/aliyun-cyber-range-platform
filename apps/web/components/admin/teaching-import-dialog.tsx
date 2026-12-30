'use client';

import { useCallback, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { AdminDialog } from './shared/admin-dialog';
import { TeachingImportDetailView } from './teaching-import-dialog-detail';
import { TeachingImportNewView } from './teaching-import-screen';
import { TeachingImportsHistoryView } from './teaching-imports-screen';
import { useTeachingWorkspaceScope } from './teaching-workspace-scope';
import { useUnsavedChanges } from './use-unsaved-changes';

export type TeachingImportDialogView = 'new' | 'history' | 'detail';

export interface TeachingImportDialogProps {
  initialView?: TeachingImportDialogView;
  initialBatchId?: string | null;
  initialHistoryView?: 'batches' | 'legacy';
  defaultClassId?: string;
  lockClassId?: boolean;
  returnFocusId?: string;
  onClose: () => void;
  onChanged?: () => void;
}

const DIALOG_CLASS_NAME = [
  'w-[min(70rem,calc(100vw-3rem))]! max-w-[calc(100vw-3rem)]!',
  'h-[min(46rem,calc(100dvh-4rem))]! max-h-[calc(100dvh-2rem)]!',
  '[&>.admin-dialog-body]:flex! [&>.admin-dialog-body]:min-h-0!',
  '[&>.admin-dialog-body]:flex-col! [&>.admin-dialog-body]:overflow-hidden!',
].join(' ');

export function TeachingImportDialog({
  initialView,
  initialBatchId = null,
  initialHistoryView = 'batches',
  defaultClassId = '',
  lockClassId = false,
  returnFocusId,
  onClose,
  onChanged,
}: TeachingImportDialogProps) {
  const context = useTeachingWorkspaceScope();
  const resolvedInitialView: TeachingImportDialogView =
    initialView ?? (initialBatchId ? 'detail' : 'new');
  const [view, setView] = useState<TeachingImportDialogView>(
    resolvedInitialView === 'detail' && !initialBatchId ? 'history' : resolvedInitialView,
  );
  const [activeBatchId, setActiveBatchId] = useState<string | null>(initialBatchId);
  const [selectedClassId, setSelectedClassId] = useState(defaultClassId);
  const [historySubView, setHistorySubView] = useState<'batches' | 'legacy'>(initialHistoryView);
  const [newKey, setNewKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const dirtyRef = useRef(false);
  const pendingActionRef = useRef<(() => void) | null>(null);

  const setDirty = useCallback((next: boolean) => {
    dirtyRef.current = next;
  }, []);

  const handleCloseConfirmed = useCallback(() => {
    const nextAction = pendingActionRef.current;
    pendingActionRef.current = null;
    dirtyRef.current = false;
    if (nextAction) nextAction();
    else onClose();
  }, [onClose]);

  const leave = useUnsavedChanges({
    when: () => dirtyRef.current,
    onClose: handleCloseConfirmed,
    title: view === 'detail' ? '放弃原确认文件' : '放弃当前导入预检',
    pending: busy,
  });

  const guardTransition = useCallback(
    (action: () => void) => {
      if (busy) return;
      if (!dirtyRef.current) {
        action();
        return;
      }
      pendingActionRef.current = action;
      leave.close();
    },
    [busy, leave],
  );

  const requestClose = useCallback(() => {
    guardTransition(onClose);
  }, [guardTransition, onClose]);

  const requestSwitchView = useCallback(
    (next: TeachingImportDialogView) => {
      if (next === view) return;
      if (next === 'detail' && !activeBatchId) return;
      guardTransition(() => {
        setView(next);
      });
    },
    [view, activeBatchId, guardTransition],
  );

  const openHistory = useCallback(
    (classId?: string) => {
      guardTransition(() => {
        if (classId && !lockClassId) setSelectedClassId(classId);
        setHistorySubView('batches');
        setView('history');
      });
    },
    [guardTransition, lockClassId],
  );

  const openBatchDetail = useCallback((batchId: string) => {
    dirtyRef.current = false;
    setActiveBatchId(batchId);
    setView('detail');
  }, []);

  const handleSubmitted = useCallback(
    (batchId: string, classId: string) => {
      dirtyRef.current = false;
      if (!lockClassId) setSelectedClassId(classId);
      setActiveBatchId(batchId);
      setView('detail');
      onChanged?.();
    },
    [lockClassId, onChanged],
  );

  const handleRetryPreflight = useCallback(
    (classId: string) => {
      guardTransition(() => {
        if (!lockClassId) setSelectedClassId(classId);
        setNewKey((value) => value + 1);
        setView('new');
      });
    },
    [guardTransition, lockClassId],
  );

  const historyClassId = lockClassId ? defaultClassId : '';

  return (
    <>
      <AdminDialog
        open
        size="wide"
        title="导入学员"
        className={DIALOG_CLASS_NAME}
        pending={busy}
        returnFocusId={returnFocusId}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) requestClose();
        }}
        footer={
          <Button type="button" variant="outline" disabled={busy} onClick={requestClose}>
            关闭
          </Button>
        }
      >
        <div className="mb-3 flex min-h-9 shrink-0 items-center justify-between gap-3 border-b border-border pb-2">
          <Tabs
            value={view}
            onValueChange={(next) => requestSwitchView(next as TeachingImportDialogView)}
          >
            <TabsList variant="line" aria-label="学员导入视图">
              <TabsTrigger value="new" disabled={busy}>
                新建导入
              </TabsTrigger>
              <TabsTrigger value="history" disabled={busy}>
                导入记录
              </TabsTrigger>
              {activeBatchId ? (
                <TabsTrigger value="detail" disabled={busy}>
                  批次进度
                </TabsTrigger>
              ) : null}
            </TabsList>
          </Tabs>
          {view === 'detail' ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => requestSwitchView('history')}
            >
              返回导入记录
            </Button>
          ) : null}
        </div>

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {view === 'new' ? (
            <TeachingImportNewView
              key={`${context.source}:${selectedClassId}:${lockClassId ? '1' : '0'}:${newKey}`}
              context={context}
              defaultClassId={selectedClassId}
              lockClassId={lockClassId}
              compact
              onDirtyChange={setDirty}
              onBusyChange={setBusy}
              onSubmitted={handleSubmitted}
              onOpenHistory={openHistory}
            />
          ) : view === 'history' ? (
            <TeachingImportsHistoryView
              key={`${context.source}:${historyClassId}`}
              context={context}
              classId={historyClassId}
              initialSubView={historySubView}
              inDialog
              onSelectBatch={openBatchDetail}
            />
          ) : activeBatchId ? (
            <TeachingImportDetailView
              key={`${context.source}:${activeBatchId}`}
              context={context}
              batchId={activeBatchId}
              inDialog
              onRetryPreflight={handleRetryPreflight}
              onDirtyChange={setDirty}
              onBusyChange={setBusy}
              onMutated={onChanged}
            />
          ) : null}
        </div>
      </AdminDialog>
      {leave.confirmation}
    </>
  );
}
