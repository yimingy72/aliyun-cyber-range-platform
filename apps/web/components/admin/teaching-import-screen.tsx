'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { TableRow } from '@/components/ui/table';
import { AdminApiError } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { createClientUuid } from '@/lib/client-uuid';
import { teachingImportHref, teachingReturnPath } from '@/lib/platform-management-navigation';
import {
  confirmTeachingImport,
  fetchTeachingImport,
  hasTeachingPermission,
  previewSingleClassImport,
  type SingleClassImportPreview,
  type TeachingClass,
  type TeachingImportInput,
} from '@/lib/teaching-api';
import { rememberTeachingImport } from '@/lib/teaching-import-recovery';
import {
  AdminDataTable,
  AdminDataTableCell,
  AdminDataTableState,
  type AdminDataColumn,
} from './shared/admin-data-table';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { useAdminRouter } from './shared/admin-route-link';
import { AdminWorkbenchControls } from './shared/admin-workbench-controls';
import { ContentActivity } from './shared/content-activity';
import { TableLoadingState } from './shared/table-loading-state';
import {
  useAbortController,
  useBase64FileReader,
  useLatestRef,
  useMountedRef,
} from './shared/use-async-helpers';
import { TeachingClassSelect } from './teaching-class-select';
import { localDateTime } from './teaching-display';
import { ImportPagination } from './teaching-import-pagination';
import styles from './teaching-lists.module.css';
import { teachingErrorMessage, useTeachingWorkspaceScope } from './teaching-workspace-scope';
import { useTeachingClassCatalog } from './use-teaching-class-catalog';
import { useUnsavedChanges } from './use-unsaved-changes';

const columns: readonly AdminDataColumn[] = [
  { id: 'selection', label: '新建', priority: 'primary', width: '6%', minWidth: '3.25rem' },
  { id: 'lineNumber', label: '行号', priority: 'secondary', width: '7%', minWidth: '4rem', align: 'left' },
  { id: 'username', label: '用户名', priority: 'primary', width: '22%', minWidth: '7rem', align: 'left' },
  { id: 'passwordSource', label: '密码来源', priority: 'secondary', width: '14%', minWidth: '7rem', align: 'left' },
  { id: 'result', label: '处理结果', priority: 'primary', width: '15%', minWidth: '7.5rem', align: 'left' },
  { id: 'issues', label: '说明', priority: 'secondary', width: '36%', minWidth: '10rem', align: 'left' },
];

const outcomes = {
  create: ['可创建', 'success'],
  already_enrolled: ['已在本班', 'neutral'],
  pending: ['原开通待处理', 'warning'],
  review: ['待管理员核验', 'warning'],
  invalid: ['需修正', 'warning'],
} as const;

export interface TeachingImportNewViewProps {
  context: ReturnType<typeof useTeachingWorkspaceScope>;
  defaultClassId?: string;
  lockClassId?: boolean;
  compact?: boolean;
  onDirtyChange: (dirty: boolean) => void;
  onSubmitted: (batchId: string, classId: string) => void;
  onOpenHistory: (classId?: string) => void;
  onBusyChange?: (busy: boolean) => void;
}

export function TeachingImportNewView({
  context,
  defaultClassId = '',
  lockClassId = false,
  compact = false,
  onDirtyChange,
  onSubmitted,
  onOpenHistory,
  onBusyChange,
}: TeachingImportNewViewProps) {
  const { workspace, profile, canLoad, writableWorkspace, isPlatformAdmin } = context;
  const workspaceId = workspace?.id;
  const catalog = useTeachingClassCatalog(workspaceId, 'current', canLoad, false);
  const loadingCatalog = canLoad && !catalog.data && !catalog.error;
  const [selectedId, setSelectedId] = useState(defaultClassId);
  const [revision, setRevision] = useState(0);
  const [locked, setLocked] = useState(false);

  const catalogData = !loadingCatalog && !catalog.error && canLoad ? catalog.data : null;
  const classes = (catalogData ?? []).filter(
    (row) =>
      writableWorkspace &&
      row.cloudWorkspaceId === workspaceId &&
      row.lifecycleVersion !== undefined &&
      row.expiresAt &&
      Date.parse(row.expiresAt) > Date.now() &&
      hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, row.id) &&
      hasTeachingPermission(profile, 'iam.user.create_learner', workspaceId, row.id),
  );
  const effectiveClassId = lockClassId ? defaultClassId : selectedId;
  const target = classes.find((row) => row.id === effectiveClassId) ?? null;

  const reload = () => {
    catalog.setData(null);
    onDirtyChange(false);
    setRevision((value) => value + 1);
    void catalog.reload();
  };

  const catalogError = catalog.error
    ? teachingErrorMessage(catalog.error, isPlatformAdmin)
    : !canLoad
      ? isPlatformAdmin ? '请在工作台的「基础配置」完成账号配置。' : '账号尚未配置，请联系管理员。'
      : catalogData && !target && lockClassId && defaultClassId
        ? '目标班级已到期或当前无导入权限，请返回班级页面核验。'
        : catalogData && !classes.length
          ? '没有可导入的有效班级，请核验班级有效期与管理权限。'
          : null;

  return (
    <div className={compact ? 'flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden' : 'grid gap-3'}>
      <div className="flex shrink-0 flex-wrap items-center gap-3">
        <span className="text-sm font-medium text-foreground">目标班级</span>
        {lockClassId && defaultClassId ? (
          <span className="text-sm font-medium wrap-anywhere">
            {target?.name ?? (loadingCatalog ? <ContentActivity label="正在加载班级" /> : '班级不可用')}
          </span>
        ) : (
          <TeachingClassSelect
            classes={classes} showCode={false} label="导入目标班级" placeholder="请选择班级" className="w-64"
            value={target?.id ?? ''}
            onValueChange={(value) => { onDirtyChange(false); setSelectedId(value); }}
            disabled={locked || loadingCatalog || !classes.length || Boolean(catalog.error)}
          />
        )}
        <span className="text-xs text-muted-foreground">
          到期时间 <span className="font-mono">{localDateTime(target?.expiresAt ?? null) || '—'}</span>
        </span>
      </div>
      <TeachingImportForm
        key={`${target?.id ?? ''}:${target?.lifecycleVersion ?? ''}:${revision}`}
        context={context} target={target} catalogError={catalogError} loading={canLoad && loadingCatalog}
        compact={compact} onDirty={onDirtyChange} onReload={reload} onLocked={setLocked}
        onSubmitted={onSubmitted} onOpenHistory={onOpenHistory} onBusyChange={onBusyChange}
      />
    </div>
  );
}

function TeachingImportForm({
  context, target, catalogError, loading, compact, onDirty, onReload, onLocked, onSubmitted, onOpenHistory, onBusyChange,
}: {
  context: ReturnType<typeof useTeachingWorkspaceScope>;
  target: TeachingClass | null;
  catalogError: string | null;
  loading: boolean;
  compact: boolean;
  onDirty: (value: boolean) => void;
  onReload: () => void;
  onLocked: (value: boolean) => void;
  onSubmitted: (batchId: string, classId: string) => void;
  onOpenHistory: (classId?: string) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [selected, setSelected] = useState<number[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const frozen = useRef<TeachingImportInput | null>(null);
  const [selectedFilename, setSelectedFilename] = useState('');
  const [file, setFile] = useState<{ filename: string; contentBase64: string } | null>(null);
  const [preview, setPreview] = useState<SingleClassImportPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const fileReader = useBase64FileReader();
  const [busy, setBusy] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [page, setPage] = useState(1);
  const input = useRef<HTMLInputElement>(null);
  const abort = useAbortController();
  const fileVersion = useRef(0);
  const alive = useMountedRef();
  const list = useRef<HTMLDivElement>(null);
  const { session, workspace, isCurrent, isPlatformAdmin } = context;
  const tokenRef = useLatestRef(session.token);
  const callbacksRef = useLatestRef({ onDirty, onLocked, onSubmitted, onBusyChange });
  const canImport = Boolean(target && session.token && !catalogError && !denied && !unconfirmed && !submitting);

  useEffect(() => {
    callbacksRef.current.onDirty(false);
    callbacksRef.current.onLocked(false);
    return () => {
      frozen.current = null;
      callbacksRef.current.onDirty(false);
      callbacksRef.current.onBusyChange?.(false);
    };
  }, [callbacksRef]);

  useEffect(() => {
    callbacksRef.current.onBusyChange?.(busy);
  }, [busy, callbacksRef]);

  const active = (version: number) => alive.current && isCurrent() && fileVersion.current === version;

  const clear = () => {
    ++fileVersion.current;
    fileReader.abort();
    abort.abort();
    setSelected([]);
    setConfirmed(false);
    frozen.current = null;
    setUnconfirmed(false);
    onLocked(false);
    setSelectedFilename('');
    setFile(null);
    setPreview(null);
    setError(null);
    setBusy(false);
    setSubmitting(false);
    setPage(1);
    onDirty(false);
  };

  async function preflight() {
    const activeToken = tokenRef.current;
    if (!file || !target || !activeToken || !canImport || busy || fileReader.reading) return;
    const controller = abort.nextSignal();
    const version = fileVersion.current;
    setBusy(true);
    setPreview(null);
    setError(null);
    setPage(1);
    try {
      const result = await previewSingleClassImport(resolveAdminApiBaseUrl(), activeToken, target.id, file, {
        workspaceId: workspace?.id, signal: controller.signal,
      });
      if (!active(version) || controller.signal.aborted) return;
      setPreview(result);
      setSelected(result.rows.filter((row) => row.action === 'create').map((row) => row.lineNumber));
      setConfirmed(false);
    } catch (failure) {
      if (!active(version) || controller.signal.aborted) return;
      if (failure instanceof AdminApiError && [401, 403, 404, 409].includes(failure.status)) {
        clear();
        setDenied(true);
        if (input.current) input.current.value = '';
      }
      setError(failure instanceof Error ? teachingErrorMessage(failure.message, isPlatformAdmin) : '预检失败，请重试。');
    } finally {
      abort.clear(controller);
      if (active(version)) setBusy(false);
    }
  }

  async function submitOriginal(lookupOnly = false) {
    const activeToken = tokenRef.current;
    if (!target || !activeToken || busy) return;
    if (!frozen.current) {
      if (!file || !preview || !selected.length || !confirmed) return;
      frozen.current = {
        operationId: createClientUuid(),
        expectedVersion: preview.class.lifecycleVersion,
        ...file,
        createLineNumbers: [...selected],
        skipLineNumbers: preview.rows.filter((row) => !selected.includes(row.lineNumber)).map((row) => row.lineNumber),
      };
    }
    const submission = frozen.current;
    const controller = abort.nextSignal();
    const version = fileVersion.current;
    setBusy(true);
    setSubmitting(true);
    setError(null);
    onLocked(true);
    rememberTeachingImport(context.profile?.id ?? '', workspace?.id ?? '', { operationId: submission.operationId, classId: target.id });

    const rejected = (message: string) => {
      rememberTeachingImport(context.profile?.id ?? '', workspace?.id ?? '', { operationId: submission.operationId, classId: target.id }, false);
      frozen.current = null;
      setPreview(null);
      setSelected([]);
      setConfirmed(false);
      setUnconfirmed(false);
      onLocked(false);
      setError(teachingErrorMessage(message, isPlatformAdmin));
    };

    const receipt = (id: string, status: string) => {
      if (status === 'rejected') { rejected('原提交已拒绝，请重新预检。'); return; }
      frozen.current = null;
      setFile(null);
      setPreview(null);
      onDirty(false);
      onSubmitted(id, target.id);
    };

    try {
      const result = lookupOnly
        ? await fetchTeachingImport(resolveAdminApiBaseUrl(), activeToken, submission.operationId, { workspaceId: workspace?.id, signal: controller.signal })
        : await confirmTeachingImport(resolveAdminApiBaseUrl(), activeToken, target.id, submission, { workspaceId: workspace?.id, signal: controller.signal });
      if (active(version) && !controller.signal.aborted) receipt(result.id, result.confirmationState);
    } catch (failure) {
      if (!active(version) || controller.signal.aborted) return;
      if (failure instanceof AdminApiError && [401, 403].includes(failure.status)) {
        clear();
        setDenied(true);
        setError(teachingErrorMessage(failure.message, isPlatformAdmin));
        return;
      }
      const details = failure instanceof AdminApiError && failure.details && typeof failure.details === 'object'
        ? (failure.details as Record<string, unknown>) : null;
      if (failure instanceof AdminApiError && details?.accepted === false && details.operationId === submission.operationId) {
        rejected(failure.message);
        return;
      }
      if (!lookupOnly) {
        try {
          const result = await fetchTeachingImport(
            resolveAdminApiBaseUrl(), tokenRef.current ?? activeToken, submission.operationId,
            { workspaceId: workspace?.id, signal: controller.signal },
          );
          if (active(version) && !controller.signal.aborted) { receipt(result.id, result.confirmationState); return; }
        } catch (lookupFailure) {
          if (!active(version) || controller.signal.aborted) return;
          if (lookupFailure instanceof AdminApiError && [401, 403].includes(lookupFailure.status)) {
            clear();
            setDenied(true);
            setError(teachingErrorMessage(lookupFailure.message, isPlatformAdmin));
            return;
          }
        }
      }
      setUnconfirmed(true);
      setError(teachingErrorMessage(failure instanceof Error ? failure.message : '提交结果尚未确认，请核验原批次。', isPlatformAdmin));
    } finally {
      abort.clear(controller);
      if (active(version)) { setBusy(false); setSubmitting(false); }
    }
  }

  const totalPages = Math.max(1, Math.ceil((preview?.rows.length ?? 0) / 25));
  const changePage = (next: number) => {
    setPage(Math.max(1, Math.min(totalPages, next)));
    list.current?.querySelector('[role="region"]')?.scrollTo({ top: 0 });
  };
  const visibleError = catalogError ?? error;
  const summary = preview?.summary;
  const notCreating = summary ? summary.total - summary.skip - selected.length : 0;
  const submissionSummary =
    summary?.total && summary.skip === summary.total
      ? `${summary.skip} 人已在本班，无需创建`
      : summary
        ? `${summary.skip ? `已在本班 ${summary.skip} 人，` : ''}将创建 ${selected.length} 人${notCreating ? `，其余 ${notCreating} 行本次不创建` : ''}`
        : '将创建 — 人，跳过 — 行';
  const unconfirmedSuffix = unconfirmed && frozen.current
    ? ` 原提交编号 ${frozen.current.operationId}。提交结果尚未确认，请先核验原批次。` : '';

  return (
    <>
      <form className="flex shrink-0 flex-wrap items-center gap-2.5" onSubmit={(event) => { event.preventDefault(); void preflight(); }}>
        <Button type="button" size="sm" variant="outline" disabled={!canImport} onClick={() => input.current?.click()}>选择文件</Button>
        <span className="min-w-0 max-w-xs flex-1 truncate text-sm text-muted-foreground" title={selectedFilename || undefined}>
          {selectedFilename || '未选择文件'}
        </span>
        <input
          className="hidden" ref={input} aria-label="导入学员文件" type="file"
          accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" disabled={!canImport}
          onChange={(event) => {
            const picked = event.target.files?.[0];
            clear();
            if (!picked) return;
            if (!/\.(xlsx|csv)$/i.test(picked.name) || picked.size > 1024 * 1024) {
              event.target.value = '';
              setError('请选择不超过 1 MiB 的 XLSX 或 UTF-8 CSV 文件。');
              return;
            }
            setSelectedFilename(picked.name);
            const version = fileVersion.current;
            onDirty(true);
            fileReader.readFile(picked, {
              onLoad: (contentBase64) => { if (active(version)) setFile({ filename: picked.name, contentBase64 }); },
              onError: () => { if (active(version)) setError('文件读取失败，请重新选择文件。'); },
            });
          }}
        />
        <div className="ms-auto flex flex-wrap items-center gap-2">
          <Button asChild size="sm" variant="ghost"><a href="/templates/learner-import-v1.xlsx" download>下载模板</a></Button>
          <Button type="submit" size="sm" disabled={!canImport || !file || fileReader.reading || busy}>
            {fileReader.reading ? '正在读取文件…' : busy && !submitting ? '正在预检…' : '预检导入'}
          </Button>
        </div>
      </form>

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <span aria-label="预检摘要" className="font-mono text-xs text-muted-foreground sm:text-sm">
          共 {summary?.total ?? '—'} 行 · 可创建 {summary?.create ?? '—'} · 已在本班 {summary?.skip ?? '—'} · 原开通待处理{' '}
          {summary?.pending ?? '—'} · 待管理员核验 {summary?.review ?? '—'} · 需修正 {summary?.invalid ?? '—'}
        </span>
        {summary?.pending && target ? (
          <Button size="sm" variant="outline" onClick={() => onOpenHistory(target.id)}>查看导入记录</Button>
        ) : null}
      </div>

      <div ref={list} className={compact ? 'flex min-h-0 flex-1 flex-col' : undefined}>
        <AdminPaginatedList
          className={compact ? `min-h-0 flex-1 ${styles.list}` : `admin-records-list ${styles.list}`}
          footer={
            <ImportPagination
              label="预检结果分页" page={page} total={!visibleError && !busy ? preview?.rows.length : undefined}
              pageSize={25} loading={loading || busy || fileReader.reading}
              unknownLabel={!visibleError && !preview ? '尚未预检' : undefined} onPage={changePage}
            />
          }
        >
          <AdminDataTable label="学员导入预检" columns={columns}>
            {(tableColumns, visible) =>
              loading || busy ? (
                <TableLoadingState
                  columnCount={tableColumns.length} rowCount={3}
                  label={loading ? '正在加载班级' : submitting ? '正在确认提交' : '正在预检文件'}
                />
              ) : visibleError ? (
                <AdminDataTableState
                  columns={tableColumns} variant="error" title="预检未完成" description={`${visibleError}${unconfirmedSuffix}`}
                  onRetry={unconfirmed || denied ? undefined : catalogError ? onReload : file ? () => void preflight() : undefined}
                  action={
                    denied ? (
                      <div className="grid justify-items-start gap-2">
                        <span>班级或管理权限已变化，已清除当前文件与结果。</span>
                        <Button size="sm" variant="outline" onClick={onReload}>重新核验班级</Button>
                      </div>
                    ) : unconfirmed && frozen.current ? (
                      <>
                        <Button size="sm" variant="outline" disabled={busy} onClick={() => void submitOriginal(true)}>核验原批次</Button>
                        <Button size="sm" variant="outline" disabled={busy} onClick={() => void submitOriginal()}>重新发送原请求</Button>
                      </>
                    ) : undefined
                  }
                />
              ) : preview?.rows.length ? (
                preview.rows.slice((page - 1) * 25, page * 25).map((row) => {
                  const key = row.outcome ?? (row.action === 'create' ? 'create' : row.action === 'skip' ? 'already_enrolled' : 'invalid');
                  const [label, tone] = outcomes[key];
                  const isCompactRow = visible.length < tableColumns.length;
                  const source = row.action !== 'create' ? null : row.passwordSource === 'custom' ? '自定义密码' : '待随机生成';
                  const issues = row.issues.map((issue) => issue.message).join('；');
                  return (
                    <TableRow key={row.lineNumber}>
                      {tableColumns.map((column) => (
                        <AdminDataTableCell
                          key={column.id} column={column}
                          className={column.id === 'issues' ? 'whitespace-normal [overflow-wrap:anywhere]' : undefined}
                        >
                          {column.id === 'selection' ? (
                            <Checkbox
                              aria-label={`新建第 ${row.lineNumber} 行`}
                              disabled={busy || unconfirmed || row.action !== 'create'}
                              checked={selected.includes(row.lineNumber)}
                              onCheckedChange={(value) => {
                                setConfirmed(false);
                                setSelected((cur) => (value === true ? [...cur, row.lineNumber] : cur.filter((l) => l !== row.lineNumber)));
                              }}
                            />
                          ) : null}
                          {column.id === 'lineNumber' ? <span className="font-mono">{row.lineNumber}</span> : null}
                          {column.id === 'username' ? (
                            <div className="grid gap-1 whitespace-normal wrap-anywhere">
                              <span>{row.username || '—'}</span>
                              {isCompactRow ? (
                                <span className="text-xs text-muted-foreground">第 {row.lineNumber} 行{source ? ` · ${source}` : ''}</span>
                              ) : null}
                            </div>
                          ) : null}
                          {column.id === 'passwordSource' ? source ?? '—' : null}
                          {column.id === 'result' ? (
                            <>
                              <span className={`admin-pill admin-pill-${tone}`}>{label}</span>
                              {isCompactRow && issues ? <span className="mt-1 block text-xs whitespace-normal wrap-anywhere">{issues}</span> : null}
                            </>
                          ) : null}
                          {column.id === 'issues' ? issues || '—' : null}
                        </AdminDataTableCell>
                      ))}
                    </TableRow>
                  );
                })
              ) : (
                <AdminDataTableState
                  columns={tableColumns} variant="empty"
                  title={preview ? '文件中没有学员数据' : '等待预检'}
                  description={!target ? '请选择有权管理的有效班级。' : preview ? '请填写模板后重新选择文件。' : '选择模板文件并预检后核对逐行结果。'}
                />
              )
            }
          </AdminDataTable>
        </AdminPaginatedList>
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-end gap-3 border-t border-border pt-2.5">
        <span className="me-auto text-sm font-medium" aria-label="确认导入摘要" aria-live="polite">{submissionSummary}</span>
        {!summary || summary.create > 0 ? (
          <>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                aria-label="确认创建与跳过名单" checked={confirmed} disabled={busy || !selected.length || unconfirmed}
                onCheckedChange={(value) => setConfirmed(value === true)}
              />
              已核对名单
            </label>
            <Button size="sm" disabled={busy || !preview || !confirmed || !selected.length || !canImport} onClick={() => void submitOriginal()}>
              {submitting ? '正在提交…' : '确认创建学员'}
            </Button>
          </>
        ) : null}
      </div>
    </>
  );
}

export function TeachingImportScreen() {
  const context = useTeachingWorkspaceScope();
  const params = useSearchParams();
  const router = useAdminRouter();
  const fixedClassId = params.get('classId') ?? '';
  const returnTo = teachingReturnPath(params.get('returnTo'), 'learners');
  const dirty = useRef(false);
  const setDirty = useCallback((value: boolean) => { dirty.current = value; }, []);
  const leave = useUnsavedChanges({ when: () => dirty.current, onClose: () => router.push(returnTo), title: '放弃当前导入预检' });
  const identity = JSON.stringify([context.session.sessionGeneration ?? 0, context.source, context.workspace?.id, context.canLoad]);
  return (
    <div className="admin-screen">
      <section className="admin-workbench-surface">
        <AdminPageHeader
          title="导入学员"
          action={<Button variant="outline" onClick={leave.close}>{/^\/admin\/teaching\/classes\//.test(returnTo) ? '返回班级' : '返回列表'}</Button>}
        />
        <AdminWorkbenchControls title="学员导入" />
        <TeachingImportNewView
          key={`${identity}:${fixedClassId}`} context={context} defaultClassId={fixedClassId}
          lockClassId={Boolean(fixedClassId)} onDirtyChange={setDirty}
          onSubmitted={(id, classId) => router.replace(teachingImportHref(id, returnTo, classId))}
          onOpenHistory={(classId) => router.push(teachingImportHref(null, returnTo, classId))}
        />
        {leave.confirmation}
      </section>
    </div>
  );
}
