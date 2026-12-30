'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { TableRow } from '@/components/ui/table';
import { AdminApiError } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import type { AdminProfile } from '@/lib/admin-types';
import { createClientUuid } from '@/lib/client-uuid';
import {
  createTeachingPasswordReset,
  fetchTeachingPasswordReset,
  type ManagedLearner,
  type TeachingClass,
  type TeachingLearnerOperation,
  type TeachingPasswordResetBatch,
  type TeachingPasswordResetInput,
} from '@/lib/teaching-api';
import { AccountPasswordRecord } from './account-password-record';
import { FixedPagePagination } from './admin-pagination';
import {
  AdminDataTable,
  AdminDataTableCell,
  AdminDataTableState,
  type AdminDataColumn,
} from './shared/admin-data-table';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice, type AdminNoticeTone } from './shared/admin-notice';
import { TableLoadingState } from './shared/table-loading-state';
import { useAbortController, useLatestRef, useMountedRef } from './shared/use-async-helpers';
import { TeachingLearnerAccountDialog } from './teaching-learner-account-dialog';
import { TeachingLearnerDetailDialog } from './teaching-learner-detail-dialog';
import styles from './teaching-lists.module.css';
import { teachingErrorMessage } from './teaching-workspace-scope';

const columns: readonly AdminDataColumn[] = [
  { id: 'selected', label: '选择', priority: 'primary', width: '6%', minWidth: '3rem' },
  { id: 'username', label: '用户名', priority: 'primary', width: '22%', minWidth: '6rem', align: 'left' },
  { id: 'class', label: '当前班级', priority: 'secondary', width: '24%', minWidth: '7.5rem', align: 'left' },
  { id: 'result', label: '重置结果', priority: 'primary', width: '32%', minWidth: '8rem', align: 'left' },
  { id: 'actions', label: '操作', priority: 'primary', width: '16%', minWidth: '6.5rem', align: 'left' },
];

const confirmationColumns: readonly AdminDataColumn[] = [
  { id: 'username', label: '用户名', priority: 'primary', width: '46%', minWidth: '7rem', align: 'left' },
  { id: 'class', label: '当前班级', priority: 'primary', width: '54%', minWidth: '8rem', align: 'left' },
];

const stateLabels: Record<string, string> = {
  completed: '成功',
  failed: '失败',
  superseded: '已结束',
  preparing: '排队中',
  queued: '排队中',
  running: '执行中',
};

const BATCH_DIALOG_CLASS = [
  'h-[min(42rem,calc(100dvh-5rem))]! max-h-[calc(100dvh-2rem)]!',
  '[&>.admin-dialog-body]:flex! [&>.admin-dialog-body]:min-h-0!',
  '[&>.admin-dialog-body]:flex-col! [&>.admin-dialog-body]:overflow-hidden!',
].join(' ');

export function TeachingPasswordResetDialog({
  learners = [],
  initialBatchId,
  actorId,
  token,
  workspaceId,
  isPlatformAdmin,
  profile = null,
  classes = [],
  writable = false,
  onClose,
  onAccepted,
  onRevoked,
  onNotice,
}: {
  learners?: ManagedLearner[];
  initialBatchId?: string;
  actorId?: string;
  token: string;
  workspaceId: string;
  isPlatformAdmin: boolean;
  profile?: AdminProfile | null;
  classes?: TeachingClass[];
  writable?: boolean;
  returnTo?: string;
  onClose: () => void;
  onAccepted?: () => void;
  onRevoked?: () => void;
  onNotice?: (message: string, tone?: AdminNoticeTone) => void;
}) {
  const [batch, setBatch] = useState<TeachingPasswordResetBatch | null>(null);
  const [batchId, setBatchId] = useState(initialBatchId ?? null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(Boolean(initialBatchId));
  const [error, setError] = useState<string | null>(null);
  const [rejections, setRejections] = useState<{ userId: string; code: string; message: string }[]>([]);
  const [unaccepted, setUnaccepted] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [canReplay, setCanReplay] = useState(false);
  const [revoked, setRevoked] = useState(false);
  const [page, setPage] = useState(1);
  const [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [passwordsOpen, setPasswordsOpen] = useState(false);
  const [operation, setOperation] = useState<TeachingLearnerOperation | null>(null);
  const [detailTarget, setDetailTarget] = useState<{
    id: string;
    username: string;
    returnFocusId: string;
  } | null>(null);
  const input = useRef<TeachingPasswordResetInput | null>(null);
  const readReq = useAbortController();
  const mutationReq = useAbortController();
  const mountedRef = useMountedRef();
  const tokenRef = useLatestRef(token);
  const passwordSection = useRef<HTMLDivElement | null>(null);
  const base = resolveAdminApiBaseUrl();
  const callbacks = useLatestRef({ onAccepted, onRevoked, onNotice });

  useEffect(() => {
    if (passwordsOpen) passwordSection.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [passwordsOpen, selected]);

  function showFailure(failure: unknown) {
    const message = failure instanceof Error ? failure.message : '批量重置结果加载失败，请重试查询原批次。';
    setError(teachingErrorMessage(message, isPlatformAdmin));
    if (failure instanceof AdminApiError && failure.status === 404 && !input.current) {
      setBatch(null);
      setSelected([]);
      setPasswordsOpen(false);
    }
    if (failure instanceof AdminApiError && [401, 403].includes(failure.status)) {
      setSelected([]);
      setPasswordsOpen(false);
      setBatch(null);
      setOperation(null);
      setDetailTarget(null);
      setRevoked(true);
      input.current = null;
      setCanReplay(false);
      callbacks.current.onRevoked?.();
    }
  }

  function apply(result: TeachingPasswordResetBatch) {
    setBatch(result);
    setBatchId(result.id);
    setError(null);
    setUnaccepted(false);
    setUnconfirmed(false);
    setCanReplay(false);
    input.current = null;
    if (result.hasUnavailableItems) {
      setSelected([]);
      setPasswordsOpen(false);
    } else {
      const unavailable = new Set(result.items.filter((i) => !i.allowedActions.viewPassword).map((i) => i.id));
      setSelected((values) => values.filter((id) => !unavailable.has(id)));
    }
  }

  useEffect(() => {
    if (!batchId || revoked || operation || detailTarget) return;
    const controller = readReq.nextSignal();
    let timer: ReturnType<typeof setTimeout> | undefined;
    setLoading(true);
    setSelected([]);
    setPasswordsOpen(false);

    async function load() {
      try {
        const result = await fetchTeachingPasswordReset(base, tokenRef.current, batchId!, {
          workspaceId,
          page,
          pageSize: 25,
          signal: controller.signal,
        });
        if (controller.signal.aborted || !mountedRef.current) return;
        apply(result);
        setLoading(false);
        if (result.summary.queued + result.summary.running > 0) {
          timer = setTimeout(() => void load(), 2000);
        }
      } catch (failure) {
        if (controller.signal.aborted || !mountedRef.current) return;
        setLoading(false);
        showFailure(failure);
        if (failure instanceof AdminApiError && failure.status === 404 && input.current) {
          setUnconfirmed(true);
          setCanReplay(true);
        }
      }
    }

    void load();
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [base, workspaceId, batchId, page, refresh, revoked, operation, detailTarget]);

  async function submit() {
    if (busy || revoked || !confirmed || learners.length < 1 || learners.length > 500) return;
    input.current ??= {
      operationId: createClientUuid(),
      confirmPasswordReplacement: true,
      items: learners.map((learner) => ({
        userId: learner.id,
        expectedIdentityVersion: learner.accountActions!.identityVersion,
        expectedCredentialVersion: learner.accountActions!.credentialVersion!,
      })),
    };
    await sendOriginal();
  }

  async function sendOriginal() {
    if (!input.current || busy || revoked) return;
    const original = input.current;
    const controller = mutationReq.nextSignal();
    setBusy(true);
    setError(null);
    setRejections([]);
    setUnaccepted(false);
    try {
      const result = await createTeachingPasswordReset(base, tokenRef.current, original, {
        workspaceId,
        signal: controller.signal,
      });
      if (controller.signal.aborted || !mountedRef.current) return;
      apply(result);
      callbacks.current.onAccepted?.();
    } catch (failure) {
      if (controller.signal.aborted || !mountedRef.current) return;
      const details =
        failure instanceof AdminApiError
          ? (failure.details as { accepted?: boolean; items?: { userId: string; code: string; message: string }[] } | undefined)
          : undefined;
      if (failure instanceof AdminApiError && [401, 403].includes(failure.status)) {
        showFailure(failure);
      } else if (details?.accepted === false) {
        setRejections(details.items ?? []);
        setUnaccepted(true);
        input.current = null;
        setConfirmed(false);
        setCanReplay(false);
        showFailure(failure);
      } else {
        try {
          const result = await fetchTeachingPasswordReset(base, tokenRef.current, original.operationId, {
            workspaceId,
            signal: controller.signal,
          });
          if (controller.signal.aborted || !mountedRef.current) return;
          apply(result);
          callbacks.current.onAccepted?.();
        } catch (lookupFailure) {
          if (controller.signal.aborted || !mountedRef.current) return;
          setBatchId(original.operationId);
          setUnconfirmed(true);
          setCanReplay(lookupFailure instanceof AdminApiError && lookupFailure.status === 404);
          showFailure(lookupFailure);
        }
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  if (operation) {
    return (
      <TeachingLearnerAccountDialog
        key={operation.id}
        initialOperation={operation}
        actorId={actorId}
        token={token}
        workspaceId={workspaceId}
        isPlatformAdmin={isPlatformAdmin}
        onClose={() => {
          setOperation(null);
          setRefresh((value) => value + 1);
        }}
        onChanged={() => callbacks.current.onAccepted?.()}
        onRevoked={() => {
          setOperation(null);
          setBatch(null);
          setSelected([]);
          setPasswordsOpen(false);
          setRevoked(true);
          callbacks.current.onRevoked?.();
        }}
      />
    );
  }

  if (detailTarget) {
    return (
      <TeachingLearnerDetailDialog
        key={detailTarget.id}
        presentation="dialog"
        learner={{
          id: detailTarget.id,
          username: detailTarget.username,
          displayName: null,
          studentNo: null,
          classes: [],
        }}
        classes={classes}
        token={token}
        profile={profile}
        workspaceId={workspaceId}
        writable={writable}
        isPlatformAdmin={isPlatformAdmin}
        returnFocusId={detailTarget.returnFocusId}
        onClose={() => {
          setDetailTarget(null);
          setRefresh((value) => value + 1);
        }}
        onChanged={() => callbacks.current.onAccepted?.()}
        onNotice={(message, tone) => callbacks.current.onNotice?.(message, tone)}
      />
    );
  }

  return (
    <AdminDialog
      open
      size={batchId ? 'wide' : 'standard'}
      className={batchId ? BATCH_DIALOG_CLASS : undefined}
      title={batchId ? '批量重置密码结果' : '批量重置密码'}
      pending={busy}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      footer={
        <>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {batchId || revoked ? '关闭' : '取消'}
          </Button>
          {!batchId && !revoked ? (
            <Button
              disabled={busy || !confirmed || unaccepted || !learners.length || learners.length > 500}
              onClick={() => void submit()}
            >
              确认重置 {learners.length} 人密码
            </Button>
          ) : null}
        </>
      }
    >
      <div className={batchId ? 'flex min-h-0 flex-1 flex-col gap-3' : 'grid gap-3'}>
        {error && (!batchId || batch) ? <AdminNotice tone="error">{error}</AdminNotice> : null}
        {!batchId && !revoked ? (
          <>
            <p className="text-sm">将为以下 {learners.length} 名学员生成新随机密码。</p>
            <div className={`admin-table-scroll max-h-64 ${styles.list}`} role="region" aria-label="所选学员" tabIndex={0}>
              <AdminDataTable label="确认重置名单" columns={confirmationColumns}>
                {(tableColumns) =>
                  learners.map((learner) => (
                    <TableRow key={learner.id}>
                      {tableColumns.map((column) => (
                        <AdminDataTableCell key={column.id} column={column}>
                          <span className="whitespace-normal wrap-anywhere">
                            {column.id === 'username'
                              ? learner.username
                              : learner.classes.find((item) => item.current !== false && !item.removedAt)?.name || '待分班'}
                          </span>
                        </AdminDataTableCell>
                      ))}
                    </TableRow>
                  ))
                }
              </AdminDataTable>
            </div>
            {unaccepted ? (
              <AdminNotice tone="warning">
                本次未受理，未修改任何密码。账号状态或权限已变化，请关闭并重新加载名单后选择。
                <ul className="mt-2 grid gap-1">
                  {rejections.map((item) => (
                    <li key={item.userId}>
                      {learners.find((learner) => learner.id === item.userId)?.username || item.userId} · {item.message}
                    </li>
                  ))}
                </ul>
              </AdminNotice>
            ) : null}
            <label className="flex items-start gap-2 text-sm">
              <Checkbox
                className="mt-0.5"
                aria-label="确认替换所选学员密码并退出登录会话"
                checked={confirmed}
                disabled={busy || unaccepted}
                onCheckedChange={(value) => setConfirmed(value === true)}
              />
              <span>替换以上学员的当前密码，并退出其现有登录会话。</span>
            </label>
          </>
        ) : null}
        {unconfirmed && !revoked ? (
          <AdminNotice tone="warning">
            提交结果尚未确认，请查询原批次。
            <p className="mt-1 break-all font-mono text-xs">{batchId}</p>
          </AdminNotice>
        ) : null}
        {batchId ? (
          <>
            {!revoked ? (
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <Button variant="outline" size="sm" disabled={loading || busy} onClick={() => setRefresh((v) => v + 1)}>
                  {batch && !unconfirmed ? '刷新结果' : '查询原批次'}
                </Button>
                {canReplay ? (
                  <Button variant="outline" size="sm" disabled={busy} onClick={() => void sendOriginal()}>
                    重新发送原请求
                  </Button>
                ) : null}
                {batch ? (
                  <span className="text-sm" role="status">
                    {[
                      `当前可见 ${batch.total} 人`,
                      `成功 ${batch.summary.completed}`,
                      batch.summary.failed > 0 ? `失败 ${batch.summary.failed}` : null,
                      batch.summary.pending + batch.summary.identityUnconfirmed > 0
                        ? `待核验 ${batch.summary.pending + batch.summary.identityUnconfirmed}`
                        : null,
                      batch.summary.queued > 0 ? `排队 ${batch.summary.queued}` : null,
                      batch.summary.running > 0 ? `执行中 ${batch.summary.running}` : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                ) : null}
              </div>
            ) : null}
            {batch?.hasUnavailableItems ? (
              <AdminNotice tone="warning">
                部分学员已超出当前管理范围，以下仅展示当前可见结果。请按当前班级和权限核验。
              </AdminNotice>
            ) : null}
            <div
              className={`admin-table-scroll min-h-0 flex-1 ${styles.list}`}
              role="region"
              aria-label="重置结果列表"
              tabIndex={0}
            >
              <AdminDataTable label="批量重置逐人结果" columns={columns}>
                {(tableColumns, visible) =>
                  loading ? (
                    <TableLoadingState columnCount={tableColumns.length} rowCount={3} label="正在查询原批次" />
                  ) : batch?.items.length ? (
                    batch.items.map((item) => {
                      const tone =
                        item.state === 'completed'
                          ? 'success'
                          : item.state === 'failed' || item.state === 'superseded'
                            ? 'danger'
                            : 'warning';
                      const canRecover =
                        item.allowedActions.retry ||
                        item.allowedActions.reconcile ||
                        item.allowedActions.regenerateCredential;
                      return (
                        <TableRow key={item.id}>
                          {tableColumns.map((column) => (
                            <AdminDataTableCell
                              column={column}
                              key={column.id}
                              className="whitespace-normal wrap-anywhere"
                            >
                              {column.id === 'selected' ? (
                                <Checkbox
                                  aria-label={`选择${item.username || '学员'}的保存密码`}
                                  disabled={!item.allowedActions.viewPassword || loading}
                                  checked={selected.includes(item.id)}
                                  onCheckedChange={(value) => {
                                    setPasswordsOpen(false);
                                    setSelected((ids) =>
                                      value === true ? [...ids, item.id] : ids.filter((id) => id !== item.id),
                                    );
                                  }}
                                />
                              ) : null}
                              {column.id === 'username' ? (
                                <span className="block">{item.username || '用户名未记录'}</span>
                              ) : null}
                              {column.id === (visible.length < tableColumns.length ? 'username' : 'class') ? (
                                <span className="block text-xs text-muted-foreground">{item.className || '待分班'}</span>
                              ) : null}
                              {column.id === 'result' ? (
                                <div className="grid justify-items-start gap-1">
                                  <span className={`admin-pill w-fit admin-pill-${tone}`}>
                                    {stateLabels[item.state] || '待核验'}
                                  </span>
                                  {item.state !== 'completed' ? (
                                    <span className="whitespace-normal break-words text-xs">{item.message}</span>
                                  ) : !item.allowedActions.viewPassword && item.credentialState !== 'forbidden' ? (
                                    <span className="whitespace-normal break-words text-xs">
                                      本次记录当前不可查看，请到学员详情核对最新保存值。
                                    </span>
                                  ) : null}
                                </div>
                              ) : null}
                              {column.id === 'actions' ? (
                                item.allowedActions.viewPassword ? (
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    disabled={loading}
                                    onClick={() => {
                                      setSelected([item.id]);
                                      setPasswordsOpen(true);
                                    }}
                                  >
                                    查看密码
                                  </Button>
                                ) : item.state === 'completed' ? (
                                  item.credentialState === 'forbidden' ? (
                                    <span className="text-xs text-muted-foreground">无密码查看权限</span>
                                  ) : (
                                    <Button
                                      id={`reset-learner-detail-${item.id}`}
                                      type="button"
                                      size="sm"
                                      variant="link"
                                      className="h-auto p-0"
                                      disabled={loading}
                                      onClick={() => {
                                        setSelected([]);
                                        setPasswordsOpen(false);
                                        setDetailTarget({
                                          id: item.userId,
                                          username: item.username || '',
                                          returnFocusId: `reset-learner-detail-${item.id}`,
                                        });
                                      }}
                                    >
                                      学员详情
                                    </Button>
                                  )
                                ) : canRecover ? (
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    disabled={loading}
                                    onClick={() => {
                                      setSelected([]);
                                      setPasswordsOpen(false);
                                      setOperation(item);
                                    }}
                                  >
                                    {item.requiresReview ? '核验' : '处理'}
                                  </Button>
                                ) : (
                                  <span className="text-muted-foreground">—</span>
                                )
                              ) : null}
                            </AdminDataTableCell>
                          ))}
                        </TableRow>
                      );
                    })
                  ) : (
                    <AdminDataTableState
                      columns={tableColumns}
                      variant={error ? 'error' : 'empty'}
                      title={error ? '批次查询失败' : '当前无可见结果'}
                      description={error || '请重新核验当前账号的班级和管理权限。'}
                      onRetry={revoked ? undefined : () => setRefresh((value) => value + 1)}
                    />
                  )
                }
              </AdminDataTable>
            </div>
            {batch ? (
              <>
                <FixedPagePagination
                  label="批量重置结果分页"
                  page={page}
                  pageSize={batch.pageSize}
                  total={loading ? undefined : batch.total}
                  isPending={loading}
                  onPageSelect={(next) => {
                    setBatch(null);
                    setLoading(true);
                    setPage(next);
                  }}
                />
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <span className="text-sm">已选 {selected.length} 人密码</span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!selected.length || loading}
                    onClick={() => setPasswordsOpen(true)}
                  >
                    查看所选账号密码
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!selected.length}
                    onClick={() => {
                      setSelected([]);
                      setPasswordsOpen(false);
                    }}
                  >
                    清空选择
                  </Button>
                </div>
              </>
            ) : null}
            {passwordsOpen && selected.length ? (
              <div ref={passwordSection} tabIndex={-1} className="shrink-0 max-h-48 overflow-y-auto">
                <AccountPasswordRecord
                  kind="password-reset-batch"
                  id={batchId}
                  token={token}
                  workspaceId={workspaceId}
                  operationIds={selected}
                  automatic
                  onClose={() => setPasswordsOpen(false)}
                  onDenied={() => {
                    setSelected([]);
                    setPasswordsOpen(false);
                    setRefresh((value) => value + 1);
                  }}
                />
              </div>
            ) : null}
            {batch && batch.summary.queued + batch.summary.running > 0 ? (
              <p className="text-xs text-muted-foreground">关闭窗口不影响后台执行。</p>
            ) : null}
          </>
        ) : null}
      </div>
    </AdminDialog>
  );
}
