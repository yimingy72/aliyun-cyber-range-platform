'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { TableCell, TableRow } from '@/components/ui/table';
import { AdminApiError } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import {
  confirmTeachingImport,
  downloadTeachingImport,
  fetchTeachingImport,
  fetchTeachingLearner,
  fetchTeachingLearnerOperation,
  renewTeachingImportCredential,
  updateTeachingImport,
  type ManagedLearner,
  type TeachingImportDetail,
  type TeachingImportRow,
  type TeachingLearnerOperation,
} from '@/lib/teaching-api';
import { downloadBlob, getErrorMessage } from '@/lib/ui-utils';
import { AccountPasswordRecord } from './account-password-record';
import { AdminActionNotice } from './shared/admin-action-notice';
import {
  AdminDataTable,
  AdminDataTableCell,
  AdminDataTableState,
  type AdminDataColumn,
} from './shared/admin-data-table';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { ContentActivity } from './shared/content-activity';
import { TableLoadingState } from './shared/table-loading-state';
import {
  useAbortController,
  useBase64FileReader,
  useLatestRef,
  useMountedRef,
} from './shared/use-async-helpers';
import { localDateTime } from './teaching-display';
import { ImportPagination } from './teaching-import-pagination';
import { TeachingLearnerAccountDialog } from './teaching-learner-account-dialog';
import styles from './teaching-lists.module.css';
import { teachingErrorMessage, useTeachingWorkspaceScope } from './teaching-workspace-scope';

const batchLabels = {
  confirming: '确认核验中',
  rejected: '确认未受理',
  running: '处理中',
  needs_attention: '需处理',
  completed: '已完成',
  stopped: '已停止',
};

const rowLabels = {
  skipped: '已跳过',
  queued: '等待创建',
  running: '创建中',
  completed: '已创建',
  pending: '待重试',
  failed: '失败',
  identity_unconfirmed: '目录结果待核验',
  stopped: '已停止',
};

const credentialLabels = {
  forbidden: '当前无权查看密码',
  pending: '密码操作待核验',
  available: '可查看密码',
  unavailable: '无密码保存记录',
};

const rowColumns: readonly AdminDataColumn[] = [
  { id: 'selection', label: '选择', priority: 'primary', width: '5%', minWidth: '3rem' },
  { id: 'line', label: '行号', priority: 'secondary', width: '7%', minWidth: '4rem', align: 'left' },
  { id: 'name', label: '用户名', priority: 'primary', width: '20%', minWidth: '7rem', align: 'left' },
  { id: 'result', label: '执行状态', priority: 'primary', width: '14%', minWidth: '6.5rem', align: 'left' },
  { id: 'message', label: '原因与密码状态', priority: 'secondary', width: '32%', minWidth: '10rem', align: 'left' },
  { id: 'actions', label: '操作', priority: 'primary', width: '22%', minWidth: '9.5rem', align: 'left' },
];

export interface TeachingImportDetailViewProps {
  context: ReturnType<typeof useTeachingWorkspaceScope>;
  batchId: string;
  inDialog?: boolean;
  onRetryPreflight: (classId: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onBusyChange?: (busy: boolean) => void;
  onMutated?: () => void;
}

export function TeachingImportDetailView({
  context,
  batchId,
  inDialog = false,
  onRetryPreflight,
  onDirtyChange,
  onBusyChange,
  onMutated,
}: TeachingImportDetailViewProps) {
  const { session, workspace, canLoad, writableWorkspace, isPlatformAdmin } = context;
  const [page, setPage] = useState(1);
  const [batch, setBatch] = useState<TeachingImportDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const [actionError, setActionError] = useState<{ message: string; readOnly: boolean } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const selectedCredentialRows = useRef(new Map<string, { rowId: string; username: string; lineNumber: number }>());
  const [confirmAction, setConfirmAction] = useState<'stop' | null>(null);
  const [renewRow, setRenewRow] = useState<TeachingImportRow | null>(null);
  const [password, setPassword] = useState('');
  const [operation, setOperation] = useState<TeachingLearnerOperation | null>(null);
  const [learner, setLearner] = useState<ManagedLearner | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [passwordSelection, setPasswordSelection] = useState<string | null>(null);
  const passwordSection = useRef<HTMLDivElement | null>(null);
  const [confirmationFile, setConfirmationFile] = useState<{ contentBase64: string } | null>(null);
  const confirmationInput = useRef<HTMLInputElement>(null);
  const fileReader = useBase64FileReader();
  const pollAbort = useAbortController();
  const actionAbort = useAbortController();
  const mountedRef = useMountedRef();
  const tokenRef = useLatestRef(session.token);
  const callbacksRef = useLatestRef({ onDirtyChange, onBusyChange, onMutated });
  const previousCreatedRef = useRef<number | null>(null);
  const batchRef = useLatestRef(batch);
  const base = resolveAdminApiBaseUrl();
  const workspaceId = workspace?.id;
  const hasToken = Boolean(session.token);
  const modalBlocked = Boolean(operation || learner || renewRow || confirmAction);

  useEffect(() => {
    callbacksRef.current.onDirtyChange?.(Boolean(confirmationFile));
    return () => { callbacksRef.current.onDirtyChange?.(false); };
  }, [confirmationFile, callbacksRef]);

  useEffect(() => {
    callbacksRef.current.onBusyChange?.(busy);
    return () => { callbacksRef.current.onBusyChange?.(false); };
  }, [busy, callbacksRef]);

  const errorMessage = useCallback(
    (failure: unknown) => {
      const message = teachingErrorMessage(getErrorMessage(failure, '操作失败，请刷新原批次核验。'), isPlatformAdmin);
      const details =
        failure instanceof AdminApiError && failure.details && typeof failure.details === 'object'
          ? (failure.details as Record<string, unknown>)
          : null;
      if (!Array.isArray(details?.invalidRowIds)) return message;
      const rows = details.invalidRowIds
        .map(
          (id) =>
            [...selectedCredentialRows.current.values()].find((row) => row.rowId === id) ||
            batchRef.current?.items.find((row) => row.id === id),
        )
        .filter((row) => row !== undefined);
      return rows.length
        ? `${message} 请刷新以下行后重新选择：${rows.map((row) => `第 ${row.lineNumber} 行（${row.username}）`).join('、')}。`
        : message;
    },
    [isPlatformAdmin, batchRef],
  );

  const clearBatch = useCallback(() => {
    setBatch(null);
    setSelected([]);
    selectedCredentialRows.current.clear();
    setPasswordSelection(null);
    setConfirmationFile(null);
    fileReader.abort();
    if (confirmationInput.current) confirmationInput.current.value = '';
    setPassword('');
    setRenewRow(null);
    setOperation(null);
    setLearner(null);
    setConfirmAction(null);
  }, [fileReader]);

  const failed = useCallback(
    (failure: unknown) => {
      const code = failure instanceof AdminApiError ? (failure.details as { code?: string } | undefined)?.code : undefined;
      if (failure instanceof AdminApiError && failure.status === 403 && code === 'PASSWORD_READ_FORBIDDEN') return false;
      if (failure instanceof AdminApiError && [401, 403, 404].includes(failure.status)) {
        clearBatch();
        setDenied(true);
        return true;
      }
      return false;
    },
    [clearBatch],
  );

  useEffect(() => {
    if (busy || modalBlocked) return;
    if (denied) { setLoading(false); return; }
    if (!canLoad || !hasToken || !workspaceId) { clearBatch(); setLoading(false); return; }
    const controller = pollAbort.nextSignal();
    let timer: ReturnType<typeof setTimeout> | undefined;
    setLoading(true);
    setBatch(null);
    setError(null);
    setPasswordSelection(null);

    async function load() {
      const activeToken = tokenRef.current;
      if (!activeToken || controller.signal.aborted || !mountedRef.current) return;
      try {
        const result = await fetchTeachingImport(base, activeToken, batchId, {
          workspaceId, page, pageSize: 25, signal: controller.signal,
        });
        if (controller.signal.aborted || !mountedRef.current) return;
        const invalidIds = [...selectedCredentialRows.current.entries()]
          .filter(([operationId, target]) => {
            const row = result.items.find((item) => item.id === target.rowId);
            return row && (!row.credentialAvailable || operationId !== (row.deliveryOperationId || row.operationId));
          })
          .map(([operationId]) => operationId);
        if (invalidIds.length) {
          setSelected((current) => current.filter((id) => !invalidIds.includes(id)));
          invalidIds.forEach((id) => selectedCredentialRows.current.delete(id));
        }
        if (previousCreatedRef.current !== null && result.summary.created > previousCreatedRef.current) {
          callbacksRef.current.onMutated?.();
        }
        previousCreatedRef.current = result.summary.created;
        setBatch(result);
        if (result.confirmationState !== 'validating') {
          setConfirmationFile(null);
          fileReader.abort();
        }
        setError(null);
        setDenied(false);
        setLoading(false);
        const live =
          result.status === 'confirming' || result.status === 'running' ||
          result.summary.running > 0 || result.summary.pending > 0;
        if (live) timer = setTimeout(() => void load(), 1500);
      } catch (failure) {
        if (controller.signal.aborted || !mountedRef.current) return;
        const msg = errorMessage(failure);
        clearBatch();
        failed(failure);
        setError(msg);
        setLoading(false);
      }
    }

    queueMicrotask(() => { if (!controller.signal.aborted && mountedRef.current) void load(); });
    return () => {
      pollAbort.abort();
      if (timer) clearTimeout(timer);
    };
  }, [
    base, hasToken, workspaceId, canLoad, batchId, page, refresh, busy, denied, modalBlocked,
    pollAbort, tokenRef, mountedRef, callbacksRef, fileReader, errorMessage, clearBatch, failed,
  ]);

  const reload = () => {
    setDenied(false);
    setLoading(true);
    setBatch(null);
    setError(null);
    setPasswordSelection(null);
    setRefresh((value) => value + 1);
  };

  const canAct = writableWorkspace && Boolean(batch) && !loading && !error && !denied && !busy;
  const canReadPasswords = canLoad && Boolean(batch) && !loading && !error && !denied && !busy;
  const canAccessPasswords = Boolean(batch?.allowedActions.viewPasswords ?? batch?.allowedActions.claimCredentials);

  useEffect(() => {
    if (passwordSelection && canReadPasswords) {
      passwordSection.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [passwordSelection, canReadPasswords]);

  async function run(
    task: (activeToken: string, signal: AbortSignal) => Promise<unknown>,
    message?: string,
    { keepSelection = false, readOnly = false }: { keepSelection?: boolean; readOnly?: boolean } = {},
  ) {
    const activeToken = tokenRef.current;
    if (!activeToken || !workspaceId || !batch || loading || busy || denied) return;
    const controller = actionAbort.nextSignal();
    setBusy(true);
    setError(null);
    setActionError(null);
    try {
      await task(activeToken, controller.signal);
      if (!controller.signal.aborted && mountedRef.current) {
        if (message) setNotice(message);
        if (!readOnly) callbacksRef.current.onMutated?.();
        reload();
      }
    } catch (failure) {
      if (!controller.signal.aborted && mountedRef.current) {
        const msg = errorMessage(failure);
        setActionError({ message: msg, readOnly });
        if (failed(failure)) { setError(msg); setLoading(false); }
        else reload();
      }
    } finally {
      actionAbort.clear(controller);
      if (!controller.signal.aborted && mountedRef.current) {
        setBusy(false);
        setConfirmationFile(null);
        if (confirmationInput.current) confirmationInput.current.value = '';
        setPassword('');
        setRenewRow(null);
        setConfirmAction(null);
        if (!keepSelection) {
          setSelected([]);
          selectedCredentialRows.current.clear();
        }
      }
    }
  }

  async function download(credentials: boolean, activeToken: string, signal: AbortSignal) {
    const blob = await downloadTeachingImport(base, activeToken, batchId, credentials ? selected : null, { workspaceId, signal });
    if (!signal.aborted) downloadBlob(blob, credentials ? '学员账号密码.xlsx' : '学员导入结果.csv');
  }

  async function openOperation(row: TeachingImportRow, reset = false) {
    await run(async (activeToken, signal) => {
      if (reset && row.userId) {
        const result = await fetchTeachingLearner(base, activeToken, row.userId, { workspaceId, signal });
        if (!signal.aborted) setLearner(result);
      } else if (row.operationId) {
        const result = await fetchTeachingLearnerOperation(base, activeToken, row.operationId, { workspaceId, signal });
        if (!signal.aborted) setOperation(result);
      }
    }, undefined, { readOnly: true });
  }

  return (
    <div className={inDialog ? 'flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden' : 'grid gap-3'}>
      <AdminActionNotice message={notice} onDismiss={() => setNotice(null)} />
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <span className="font-medium text-foreground wrap-anywhere">{batch?.class.name || '导入批次'}</span>
        {batch ? <span className="break-all font-mono text-xs text-muted-foreground">{batch.class.code}</span> : null}
        <span className="admin-pill admin-pill-neutral">
          {batch ? batchLabels[batch.status] : loading ? <ContentActivity label="正在加载批次" /> : '待核验'}
        </span>
        {batch ? (
          <span className="text-xs text-muted-foreground">
            到期 <span className="font-mono">{localDateTime(batch.class.expiresAt)}</span>
          </span>
        ) : null}
        <Button className="ms-auto" size="sm" variant="outline" disabled={busy || loading} onClick={reload}>刷新状态</Button>
      </div>

      <div aria-label="导入进度摘要" className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 font-mono text-xs sm:text-sm">
        <span className="break-all font-sans">提交人 {batch?.initiator?.name || '未知'}</span>
        <span>已创建 {batch?.summary.created ?? '—'}</span>
        <span>已跳过 {batch?.summary.skipped ?? '—'}</span>
        <span>待处理 {batch ? batch.summary.pending + batch.summary.running : '—'}</span>
        <span>失败 {batch?.summary.failed ?? '—'}</span>
        <span>待核验 {batch?.summary.unknown ?? '—'}</span>
        <span>已停止 {batch?.summary.stopped ?? '—'}</span>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <Button
          size="sm" variant="outline"
          disabled={!batch || loading || batch.confirmationState !== 'accepted' || busy || denied}
          onClick={() => void run((t, signal) => download(false, t, signal), undefined, { readOnly: true })}
        >下载普通结果</Button>
        <Button
          size="sm" variant="outline" disabled={!canAct || !batch?.allowedActions.retry}
          onClick={() => void run(
            (t, signal) => updateTeachingImport(base, t, batchId, 'retry', batch!.revision, { workspaceId, signal }),
            '已提交原批次重试请求，请查看逐行结果。',
          )}
        >只重试未完成项</Button>
        <Button size="sm" variant="outline" disabled={!canAct || !batch?.allowedActions.stop} onClick={() => setConfirmAction('stop')}>
          停止未开始项
        </Button>
        {selected.length > 0 ? (
          <>
            <Button size="sm" disabled={!canReadPasswords || !canAccessPasswords} onClick={() => setPasswordSelection(JSON.stringify(selected))}>
              查看账号密码（{selected.length}）
            </Button>
            <Button
              size="sm" variant="outline" disabled={!canReadPasswords || !canAccessPasswords}
              onClick={() => void run((t, signal) => download(true, t, signal), undefined, { keepSelection: true, readOnly: true })}
            >下载账号密码</Button>
          </>
        ) : null}
      </div>

      <AdminPaginatedList
        className={inDialog ? `min-h-0 flex-1 ${styles.list} ${styles.results}` : `admin-records-list ${styles.list} ${styles.results}`}
        footer={<ImportPagination page={page} total={batch?.total} pageSize={batch?.pageSize ?? 25} loading={loading} onPage={setPage} />}
      >
        <AdminDataTable label="导入逐行结果" columns={rowColumns}>
          {(columns, visible) => (
            <>
              {!loading && !error && (batch?.status === 'confirming' || batch?.status === 'rejected' || actionError) ? (
                <TableRow>
                  <TableCell colSpan={columns.length}>
                    {batch?.status === 'confirming' ? (
                      <AdminNotice className="my-2" tone="warning">
                        正在核验原确认，尚未受理账号创建。
                        {batch.confirmationRequest ? (
                          <div className="mt-2 flex flex-wrap items-center gap-2">
                            <Button size="sm" variant="outline" disabled={!canAct || fileReader.reading} onClick={() => confirmationInput.current?.click()}>
                              选择原确认文件
                            </Button>
                            <span className="min-w-0 break-all text-xs">
                              {batch.confirmationRequest.filename}{confirmationFile ? ' · 已选择' : ''}
                            </span>
                            <Button
                              size="sm" disabled={!canAct || fileReader.reading || !confirmationFile}
                              onClick={() => void run((t, signal) =>
                                confirmTeachingImport(base, t, batch.class.id, { operationId: batchId, ...batch.confirmationRequest!, ...confirmationFile! }, { workspaceId, signal }),
                              )}
                            >继续原确认</Button>
                            <input
                              ref={confirmationInput} aria-label="原确认文件" type="file" className="hidden" accept=".xlsx,.csv"
                              onChange={(event) => {
                                fileReader.abort();
                                setConfirmationFile(null);
                                const picked = event.target.files?.[0];
                                if (!picked) return;
                                if (picked.name !== batch.confirmationRequest?.filename || picked.size > 1024 * 1024) {
                                  setActionError({ message: '请选择同名原文件，大小不超过 1 MiB。', readOnly: true });
                                  event.target.value = '';
                                  return;
                                }
                                fileReader.readFile(picked, {
                                  onLoad: (contentBase64) => setConfirmationFile({ contentBase64 }),
                                  onError: () => setActionError({ message: '原文件读取失败，请重新选择。', readOnly: true }),
                                });
                              }}
                            />
                          </div>
                        ) : <p className="mt-2 text-xs">缺少原确认资料，请停止此确认后重新预检。</p>}
                      </AdminNotice>
                    ) : null}
                    {batch?.status === 'rejected' ? (
                      <AdminNotice
                        className="my-2" tone="warning"
                        actions={<Button size="sm" variant="outline" onClick={() => onRetryPreflight(batch.class.id)}>重新预检</Button>}
                      >原确认已拒绝，账号创建未受理。请修正后重新预检。</AdminNotice>
                    ) : null}
                    {actionError && !error ? (
                      <AdminNotice className="my-2" tone="error">
                        {actionError.message}
                        {actionError.readOnly ? <p className="mt-1 text-xs">请重试读取或下载。</p> : (
                          <p className="mt-1 text-xs">
                            原批次编号 <span className="break-all font-mono">{batchId}</span>，请刷新核验原批次。
                          </p>
                        )}
                      </AdminNotice>
                    ) : null}
                  </TableCell>
                </TableRow>
              ) : null}
              {loading ? (
                <TableLoadingState columnCount={columns.length} rowCount={3} label="正在加载批次" />
              ) : error ? (
                <AdminDataTableState
                  columns={columns} variant="error" title="批次尚未核验"
                  description={`${error} 原批次编号 ${batchId}。请重试读取原批次。`} onRetry={reload}
                />
              ) : batch?.items.length ? (
                batch.items.map((row) => {
                  const credOpId = row.deliveryOperationId || row.operationId;
                  return (
                    <TableRow key={row.id}>
                      {columns.map((column) => (
                        <AdminDataTableCell
                          key={column.id} column={column}
                          className={column.id === 'message' ? 'whitespace-normal [overflow-wrap:anywhere]' : undefined}
                        >
                          {column.id === 'selection' ? (
                            <Checkbox
                              aria-label={`选择第 ${row.lineNumber} 行账号密码`}
                              checked={Boolean(credOpId && selected.includes(credOpId))}
                              disabled={!canReadPasswords || !row.credentialAvailable || !credOpId}
                              onCheckedChange={(value) => {
                                setPasswordSelection(null);
                                if (!credOpId) return;
                                setSelected((cur) => (value === true ? [...cur, credOpId] : cur.filter((id) => id !== credOpId)));
                                if (value === true) {
                                  selectedCredentialRows.current.set(credOpId, { rowId: row.id, username: row.username, lineNumber: row.lineNumber });
                                } else {
                                  selectedCredentialRows.current.delete(credOpId);
                                }
                              }}
                            />
                          ) : null}
                          {column.id === 'line' ? <span className="font-mono">{row.lineNumber}</span> : null}
                          {column.id === 'name' ? (
                            <>
                              <span className="whitespace-normal wrap-anywhere">{row.username}</span>
                              {visible.length < columns.length ? <span className="block text-xs text-muted-foreground">第 {row.lineNumber} 行</span> : null}
                            </>
                          ) : null}
                          {column.id === 'result' ? (
                            <span className={`admin-pill admin-pill-${row.status === 'completed' ? 'success' : 'warning'}`}>{rowLabels[row.status]}</span>
                          ) : null}
                          {column.id === (visible.length < columns.length ? 'result' : 'message') ? (
                            <div className="grid gap-1 whitespace-normal wrap-anywhere">
                              {row.status === 'completed' && row.action === 'create' ? null : <span>{row.message || '—'}</span>}
                              {row.action === 'create' ? <span className="text-xs text-muted-foreground">{credentialLabels[row.credentialState]}</span> : null}
                            </div>
                          ) : null}
                          {column.id === 'actions' ? (
                            <div className="flex flex-wrap gap-1">
                              {row.operationId ? (
                                <Button size="sm" variant="outline" disabled={!canReadPasswords} onClick={() => void openOperation(row)}>原操作</Button>
                              ) : null}
                              {row.allowedActions.renewCredential ? (
                                <Button size="sm" variant="outline" disabled={!canAct} onClick={() => { setPassword(''); setRenewRow(row); }}>更新待建密码</Button>
                              ) : null}
                              {row.allowedActions.resetPassword ? (
                                <Button size="sm" variant="outline" disabled={!canAct} onClick={() => void openOperation(row, true)}>重置密码</Button>
                              ) : null}
                            </div>
                          ) : null}
                        </AdminDataTableCell>
                      ))}
                    </TableRow>
                  );
                })
              ) : (
                <AdminDataTableState
                  columns={columns} variant="empty"
                  title={batch?.status === 'confirming' ? '等待确认核验' : batch?.status === 'rejected' ? '确认未受理' : '暂无逐行结果'}
                  description={batch?.status === 'confirming' || batch?.status === 'rejected' ? '尚未开始账号创建。' : undefined}
                  onRetry={reload}
                />
              )}
            </>
          )}
        </AdminDataTable>
      </AdminPaginatedList>

      {canReadPasswords && passwordSelection === JSON.stringify(selected) && selected.length && session.token && workspaceId ? (
        <div ref={passwordSection} className="shrink-0 max-h-48 overflow-y-auto">
          <AccountPasswordRecord
            key={passwordSelection} kind="import" id={batchId} token={session.token} workspaceId={workspaceId}
            operationIds={selected} automatic onClose={() => setPasswordSelection(null)}
            onDenied={(failure) => { failed(failure); setError(errorMessage(failure)); }}
          />
        </div>
      ) : null}

      {confirmAction ? (
        <AdminDialog
          open size="compact" title="停止未开始项" pending={busy} onOpenChange={(open) => { if (!open) setConfirmAction(null); }}
          footer={
            <>
              <Button variant="outline" disabled={busy} onClick={() => setConfirmAction(null)}>取消</Button>
              <Button
                disabled={busy || !canAct}
                onClick={() => void run(
                  (t, signal) => updateTeachingImport(base, t, batchId, 'stop', batch!.revision, { workspaceId, signal }),
                  '已提交停止请求，请核对逐行结果。',
                )}
              >确认停止未开始项</Button>
            </>
          }
        >
          <p className="text-sm">
            {batch?.status === 'confirming' ? '将取消本次导入确认，随后可重新预检。' : '将停止尚未开始创建的行，已创建的账号不受影响。'}
          </p>
        </AdminDialog>
      ) : null}

      {renewRow ? (
        <AdminDialog
          open size="compact" title="更新待创建密码" pending={busy}
          onOpenChange={(open) => { if (!open) { setRenewRow(null); setPassword(''); } }}
          footer={
            <>
              <Button variant="outline" disabled={busy} onClick={() => { setRenewRow(null); setPassword(''); }}>取消</Button>
              <Button
                disabled={!canAct || !renewRow.updatedAt}
                onClick={() => void run(
                  (t, signal) => renewTeachingImportCredential(
                    base, t, batchId, renewRow.id,
                    { expectedUpdatedAt: renewRow.updatedAt!, ...(password ? { password } : {}) },
                    { workspaceId, signal },
                  ),
                  '已更新原行待创建密码，请查看执行进度。',
                )}
              >确认更新并继续原行</Button>
            </>
          }
        >
          <div className="grid gap-3 text-sm">
            <p>为「{renewRow.username}」重新设置初始密码并继续创建。</p>
            <label className="grid gap-1">
              初始密码（可选）
              <Input
                type="password" aria-label="待创建初始密码" autoComplete="new-password" placeholder="留空自动生成随机密码"
                value={password} maxLength={256} disabled={busy} onChange={(event) => setPassword(event.target.value)}
              />
            </label>
          </div>
        </AdminDialog>
      ) : null}

      {operation && session.token && workspaceId ? (
        <TeachingLearnerAccountDialog
          key={operation.id} initialOperation={operation} token={session.token} workspaceId={workspaceId}
          actorId={context.profile?.id} isPlatformAdmin={isPlatformAdmin}
          onClose={() => { setOperation(null); reload(); }}
          onChanged={() => { callbacksRef.current.onMutated?.(); reload(); }}
          onRevoked={() => { clearBatch(); setDenied(true); setError('权限或范围已变化，请重新核验原批次。'); }}
        />
      ) : null}

      {learner && session.token && workspaceId ? (
        <TeachingLearnerAccountDialog
          key={learner.id} learner={learner} action="resetPassword" token={session.token} workspaceId={workspaceId}
          actorId={context.profile?.id} isPlatformAdmin={isPlatformAdmin}
          onClose={() => { setLearner(null); reload(); }}
          onChanged={() => { callbacksRef.current.onMutated?.(); reload(); }}
          onRevoked={() => { clearBatch(); setDenied(true); setError('权限或范围已变化，请重新核验原批次。'); }}
        />
      ) : null}
    </div>
  );
}
