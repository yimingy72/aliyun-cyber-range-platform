'use client';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { AdminRouteLink, useAdminRouter } from './shared/admin-route-link';
import dynamic from 'next/dynamic';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { TableCell, TableRow } from '@/components/ui/table';
import { AdminApiError } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { teachingImportHref, teachingReturnPath } from '@/lib/platform-management-navigation';
import { readTeachingImportRecovery } from '@/lib/teaching-import-recovery';
import {
  confirmTeachingImport, downloadTeachingImport, fetchTeachingImport, fetchTeachingImports, fetchTeachingClasses, hasTeachingPermission, fetchTeachingLearner, fetchTeachingLearnerOperation,
  renewTeachingImportCredential, updateTeachingImport, type ManagedLearner, type TeachingImportBatch, type TeachingImportDetail,
  type TeachingImportRow, type TeachingLearnerOperation,
} from '@/lib/teaching-api';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminDataTable, AdminDataTableCell, AdminDataTableState, type AdminDataColumn } from './shared/admin-data-table';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { AdminWorkbenchControls } from './shared/admin-workbench-controls';
import { TableLoadingState } from './shared/table-loading-state';
import { localDateTime } from './teaching-display';
import { TeachingLearnerAccountDialog } from './teaching-learner-account-dialog';
import { teachingErrorMessage, useTeachingWorkspaceScope } from './teaching-workspace-scope';
import { AccountPasswordRecord } from './account-password-record';
import { ImportPagination } from './teaching-import-pagination';
import { useUnsavedChanges } from './use-unsaved-changes';
import { useAdminData } from './use-admin-data';
import styles from './teaching-lists.module.css';

const batchLabels = { confirming: '确认核验中', rejected: '确认未受理', running: '处理中', needs_attention: '需处理', completed: '已完成', stopped: '已停止' };
const rowLabels = { skipped: '已跳过', queued: '等待创建', running: '创建中', completed: '已创建', pending: '待重试', failed: '失败', identity_unconfirmed: '目录结果待核验', stopped: '已停止' };
const credentialLabels = { forbidden: '当前无权查看密码', pending: '密码操作待核验', available: '可查看密码', unavailable: '无密码保存记录' };
const batchColumns: readonly AdminDataColumn[] = [
  { id: 'class', label: '班级', priority: 'primary', width: '32%', minWidth: '9rem', align: 'left' },
  { id: 'counts', label: '创建 / 跳过 / 待处理', priority: 'secondary', width: '22%', minWidth: '10rem', align: 'left' },
  { id: 'time', label: '确认时间', priority: 'secondary', width: '20%', minWidth: '10.5rem', align: 'left' },
  { id: 'result', label: '状态', priority: 'primary', width: '13%', minWidth: '6.5rem', align: 'left' },
  { id: 'actions', label: '操作', priority: 'primary', width: '13%', minWidth: '7rem', align: 'left' },
];
const rowColumns: readonly AdminDataColumn[] = [
  { id: 'selection', label: '选择', priority: 'primary', width: '5%', minWidth: '3rem' },
  { id: 'line', label: '行号', priority: 'secondary', width: '7%', minWidth: '4rem', align: 'left' },
  { id: 'name', label: '用户名', priority: 'primary', width: '20%', minWidth: '7rem', align: 'left' },
  { id: 'result', label: '执行状态', priority: 'primary', width: '14%', minWidth: '6.5rem', align: 'left' },
  { id: 'message', label: '原因与密码状态', priority: 'secondary', width: '32%', minWidth: '10rem', align: 'left' },
  { id: 'actions', label: '操作', priority: 'primary', width: '22%', minWidth: '9.5rem', align: 'left' },
];
const TeachingLegacyImports = dynamic(() => import('./teaching-legacy-imports').then(module => module.TeachingLegacyImports), {
  loading: () => <ContentActivity label="正在加载历史导入记录" />,
});

function validPage(value: string | null) { const page = Number(value); return Number.isSafeInteger(page) && page > 0 ? page : 1; }
function batchCounts(batch: TeachingImportBatch) {
  return `${batch.summary.created} / ${batch.summary.skipped} / ${batch.summary.pending + batch.summary.running + batch.summary.failed + batch.summary.unknown}`;
}
function useImportRoute() {
  const context = useTeachingWorkspaceScope();
  const params = useSearchParams();
  const returnTo = teachingReturnPath(params.get('returnTo'), 'learners');
  const classId = params.get('classId') ?? '';
  const identity = JSON.stringify([context.session.token, context.source, context.profile?.id, context.profile?.role, context.profile?.permissions, context.workspace?.id, context.workspace?.isReadOnly, context.canLoad]);
  return { context, params, returnTo, classId, identity };
}

export function TeachingImportsScreen() {
  const route = useImportRoute();
  return <TeachingImportsContent key={`${route.identity}:${route.classId}`} {...route} />;
}
function TeachingImportsContent({ context, params, returnTo, classId }: ReturnType<typeof useImportRoute>) {
  const router = useAdminRouter();
  const page = validPage(params.get('page'));
  const legacy = params.get('view') === 'legacy' && context.isPlatformAdmin;
  const workspaceId = context.workspace?.id;
  const [loading, setLoading] = useState(true);
  const [recoveries, setRecoveries] = useState<ReturnType<typeof readTeachingImportRecovery>>([]);
  const loader = useCallback(async (base: string, token: string, signal: AbortSignal) => {
    setLoading(true); setRecoveries([]);
    try {
      const result = await fetchTeachingImports(base, token, { workspaceId, classId: classId || undefined, page, pageSize: 25, signal });
      const cached = context.profile?.id && workspaceId
        ? readTeachingImportRecovery(context.profile.id, workspaceId).filter(item => !classId || item.classId === classId) : [];
      if (cached.length && !signal.aborted) {
        void fetchTeachingClasses(base, token, { workspaceId, scope: 'current', signal }).then(classes => {
          if (signal.aborted) return;
          const managedIds = new Set(classes.filter(row => row.cloudWorkspaceId === workspaceId
            && hasTeachingPermission(context.profile, 'teaching.class.manage', workspaceId, row.id)).map(row => row.id));
          setRecoveries(cached.filter(item => managedIds.has(item.classId)));
        }).catch(() => { /* 目录不可核验时隐藏本机引用，保留原缓存。 */ });
      }
      return result;
    }
    finally { if (!signal.aborted) setLoading(false); }
  }, [workspaceId, classId, page]);
  const { data: loadedData, error, reload: reloadData } = useAdminData(loader, context.canLoad && Boolean(workspaceId) && !legacy);
  const data = !loading && !error && context.canLoad && workspaceId ? loadedData : null;
  const reload = () => { setLoading(true); void reloadData(); };
  function changePage(value: number) {
    const query = new URLSearchParams(params.toString());
    query.set('page', String(value));
    window.history.replaceState(null, '', `/admin/teaching/imports?${query}`);
  }
  function switchView(next: 'batches' | 'legacy') {
    const query = new URLSearchParams(params.toString());
    if (next === 'legacy') query.set('view', 'legacy');
    else query.delete('view');
    query.delete('page');
    window.history.replaceState(null, '', `/admin/teaching/imports${query.size ? `?${query}` : ''}`);
  }
  return <div className="admin-screen admin-pagination-screen"><section className="admin-workbench-surface admin-pagination-surface">
    <AdminPageHeader title="导入记录" action={<Button variant="outline" onClick={() => router.push(returnTo)}>{returnTo.startsWith('/admin/teaching/classes/') ? '返回班级' : '返回学员'}</Button>} />
    <AdminWorkbenchControls title="学员导入" views={context.isPlatformAdmin ? <div className="flex gap-2"><Button size="sm" variant={legacy ? 'outline' : 'default'} onClick={() => switchView('batches')}>导入批次</Button><Button size="sm" variant={legacy ? 'default' : 'outline'} onClick={() => switchView('legacy')}>历史待核验</Button></div> : undefined} actions={!legacy ? <Button variant="outline" onClick={() => void reload()}>刷新记录</Button> : undefined} />
    {legacy ? <TeachingLegacyImports context={context} classId={classId} page={page} onPage={changePage} /> : <>
    <AdminPaginatedList className={styles.list} footer={<ImportPagination page={page} total={data?.total} pageSize={data?.pageSize ?? 25} loading={loading && context.canLoad && Boolean(workspaceId)} onPage={changePage} />}>
      <AdminDataTable label="学员导入记录" columns={batchColumns}>{(columns, visible) => loading && context.canLoad && workspaceId ? <TableLoadingState columnCount={columns.length} rowCount={3} label="正在加载导入记录" />
        : error ? <AdminDataTableState columns={columns} variant="error" title="导入记录加载失败" description={teachingErrorMessage(error, context.isPlatformAdmin)} onRetry={() => void reload()} />
        : !context.canLoad || !workspaceId ? <AdminDataTableState columns={columns} variant="empty" title="当前无法读取导入记录" description={context.isPlatformAdmin ? '请在工作台的「基础配置」核对账号配置。' : '请联系管理员核验账号配置。'} />
          : !data ? <TableLoadingState columnCount={columns.length} rowCount={3} label="正在加载导入记录" />
            : <>{recoveries.some(item => !data.items.some(batch => batch.id === item.operationId)) ? <TableRow><TableCell colSpan={columns.length}><AdminNotice tone="warning">
        提交结果待确认，可查询原批次。
        <div className="mt-2 flex flex-wrap gap-2">{recoveries.filter(item => !data.items.some(batch => batch.id === item.operationId)).map(item => <Button key={item.operationId} asChild size="sm" variant="outline"><AdminRouteLink href={teachingImportHref(item.operationId, returnTo, item.classId)}>核验原批次 {item.operationId.slice(0, 8)}</AdminRouteLink></Button>)}</div>
      </AdminNotice></TableCell></TableRow> : null}{data.items.length ? data.items.map(batch => <TableRow key={batch.id}>{columns.map(column => <AdminDataTableCell key={column.id} column={column}>
              {column.id === 'class' ? <div className="grid gap-1">
                <span className="line-clamp-2 whitespace-normal wrap-anywhere" title={batch.class.name}>{batch.class.name}</span>
                <span className="text-xs text-muted-foreground whitespace-normal wrap-anywhere">{batch.class.code}</span>
                {visible.length < columns.length && <span className="text-xs text-muted-foreground whitespace-normal">{localDateTime(batch.confirmedAt)}</span>}
              </div> : null}
              {column.id === 'result' ? <><span className={`admin-pill admin-pill-${batch.status === 'completed' ? 'success' : 'warning'}`}>{batchLabels[batch.status]}</span>
                {visible.length < columns.length && <span className="mt-1 block text-xs text-muted-foreground whitespace-normal">创建 {batch.summary.created} · 跳过 {batch.summary.skipped}<br />待处理 {batch.summary.pending + batch.summary.running + batch.summary.failed + batch.summary.unknown}</span>}</> : null}
              {column.id === 'counts' ? <span className="font-mono">{batchCounts(batch)}</span> : null}
              {column.id === 'time' ? <span className="font-mono text-xs">{localDateTime(batch.confirmedAt)}</span> : null}
              {column.id === 'actions' ? <Button asChild size="sm" variant="outline"><AdminRouteLink href={teachingImportHref(batch.id, returnTo, classId || undefined)}>查看进度</AdminRouteLink></Button> : null}
            </AdminDataTableCell>)}</TableRow>) : <AdminDataTableState columns={columns} variant="empty" title="暂无导入记录" />}</>}</AdminDataTable>
    </AdminPaginatedList></>}
  </section></div>;
}

export function TeachingImportDetailScreen({ batchId }: { batchId: string }) {
  const route = useImportRoute();
  return <TeachingImportDetailContent key={`${route.identity}:${batchId}`} {...route} batchId={batchId} />;
}
function TeachingImportDetailContent({ context, params, returnTo, classId, batchId }: ReturnType<typeof useImportRoute> & { batchId: string }) {
  const router = useAdminRouter();
  const page = validPage(params.get('page'));
  const { session, workspace, canLoad, writableWorkspace, isPlatformAdmin } = context;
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
  const currentSelected = selected;
  const [confirmationFile, setConfirmationFile] = useState<{ contentBase64: string } | null>(null);
  const [reading, setReading] = useState(false);
  const confirmationReader = useRef<FileReader | null>(null);
  const confirmationInput = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const base = resolveAdminApiBaseUrl();
  const workspaceId = workspace?.id;
  const options = { workspaceId };
  const leave = useUnsavedChanges({ when: () => Boolean(confirmationFile), onClose: () => router.push(teachingImportHref(null, returnTo, classId || undefined)), title: '放弃原确认文件' });
  const errorMessage = (failure: unknown) => {
    const message = teachingErrorMessage(failure instanceof Error ? failure.message : '操作失败，请刷新原批次核验。', isPlatformAdmin);
    const details = failure instanceof AdminApiError && failure.details && typeof failure.details === 'object' ? failure.details as Record<string, unknown> : null;
    if (!Array.isArray(details?.invalidRowIds)) return message;
    const rows = details.invalidRowIds.map(id => [...selectedCredentialRows.current.values()].find(row => row.rowId === id) || batch?.items.find(row => row.id === id))
      .filter(row => row !== undefined);
    return rows.length ? `${message} 请刷新以下行后重新选择：${rows.map(row => `第 ${row.lineNumber} 行（${row.username}）`).join('、')}。` : message;
  };
  function clearBatch() {
    setBatch(null); setSelected([]); selectedCredentialRows.current.clear(); setPasswordSelection(null);
    setConfirmationFile(null); setReading(false);
    const reader = confirmationReader.current; confirmationReader.current = null; reader?.abort();
    if (confirmationInput.current) confirmationInput.current.value = '';
    setPassword(''); setRenewRow(null); setOperation(null); setLearner(null); setConfirmAction(null);
  }
  function failed(failure: unknown) {
    if (failure instanceof AdminApiError && failure.status === 403 && (failure.details as { code?: string } | undefined)?.code === 'PASSWORD_READ_FORBIDDEN') return false;
    if (failure instanceof AdminApiError && [401, 403, 404].includes(failure.status)) {
      clearBatch(); setDenied(true); return true;
    }
    return false;
  }
  useEffect(() => () => { request.current?.abort(); const reader = confirmationReader.current; confirmationReader.current = null; reader?.abort(); }, []);
  useEffect(() => {
    if (busy || operation || learner || renewRow || confirmAction) return;
    if (denied) { setLoading(false); return; }
    if (!canLoad || !session.token || !workspaceId) { clearBatch(); setLoading(false); return; }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    setLoading(true); setBatch(null); setError(null); setPasswordSelection(null);
    async function load() {
      try {
        const result = await fetchTeachingImport(base, session.token!, batchId, { workspaceId, page, pageSize: 25, signal: controller.signal });
        if (controller.signal.aborted) return;
        const invalidIds = [...selectedCredentialRows.current.entries()].filter(([operationId, target]) => {
          const row = result.items.find(item => item.id === target.rowId);
          return row && (!row.credentialAvailable || operationId !== (row.deliveryOperationId || row.operationId));
        }).map(([operationId]) => operationId);
        if (invalidIds.length) {
          setSelected(current => current.filter(id => !invalidIds.includes(id)));
          invalidIds.forEach(id => selectedCredentialRows.current.delete(id));
        }
        setBatch(result); if (result.confirmationState !== 'validating') { setConfirmationFile(null); const reader = confirmationReader.current; confirmationReader.current = null; reader?.abort(); } setError(null); setDenied(false); setLoading(false);
        const live = result.status === 'confirming' || result.status === 'running' || result.summary.running > 0 || result.summary.pending > 0;
        if (live) timer = setTimeout(() => void load(), 1500);
      } catch (failure) { if (!controller.signal.aborted) { const message = errorMessage(failure); clearBatch(); failed(failure); setError(message); setLoading(false); } }
    }
    queueMicrotask(() => { if (!controller.signal.aborted) void load(); });
    return () => { controller.abort(); clearTimeout(timer); };
  }, [base, session.token, workspaceId, canLoad, batchId, page, refresh, busy, denied, Boolean(operation), Boolean(learner), Boolean(renewRow), confirmAction]);
  const reload = () => { setDenied(false); setLoading(true); setBatch(null); setError(null); setPasswordSelection(null); setRefresh(value => value + 1); };
  const canAct = writableWorkspace && Boolean(batch) && !loading && !error && !denied && !busy;
  const canReadPasswords = canLoad && Boolean(batch) && !loading && !error && !denied && !busy;
  useEffect(() => { if (passwordSelection && canReadPasswords) passwordSection.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }, [passwordSelection, canReadPasswords]);
  async function run(task: (signal: AbortSignal) => Promise<unknown>, message?: string, { keepSelection = false, readOnly = false }: { keepSelection?: boolean; readOnly?: boolean } = {}) {
    if (!session.token || !workspaceId || !batch || loading || busy || denied) return;
    const controller = new AbortController(); request.current?.abort(); request.current = controller;
    setBusy(true); setError(null); setActionError(null);
    try { await task(controller.signal); if (!controller.signal.aborted) { if (message) setNotice(message); reload(); } }
    catch (failure) { if (!controller.signal.aborted) { const message = errorMessage(failure); setActionError({ message, readOnly }); if (failed(failure)) { setError(message); setLoading(false); } else reload(); } }
    finally { if (!controller.signal.aborted) { setBusy(false); setConfirmationFile(null); if (confirmationInput.current) confirmationInput.current.value = ''; setPassword(''); setRenewRow(null); setConfirmAction(null); if (!keepSelection) { setSelected([]); selectedCredentialRows.current.clear(); } } }
  }
  async function download(credentials: boolean, signal: AbortSignal) {
    const blob = await downloadTeachingImport(base, session.token!, batchId, credentials ? currentSelected : null, { ...options, signal });
    if (signal.aborted) return;
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a'); link.href = url; link.download = credentials ? '学员账号密码.xlsx' : '学员导入结果.csv';
    document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(url);
  }
  function changePage(value: number) {
    const query = new URLSearchParams(params.toString()); query.set('page', String(value));
    window.history.replaceState(null, '', `/admin/teaching/imports/${encodeURIComponent(batchId)}?${query}`);
  }
  async function openOperation(row: TeachingImportRow, reset = false) {
    await run(async signal => {
      if (reset && row.userId) {
        const result = await fetchTeachingLearner(base, session.token!, row.userId, { ...options, signal });
        if (!signal.aborted) setLearner(result);
      } else if (row.operationId) {
        const result = await fetchTeachingLearnerOperation(base, session.token!, row.operationId, { ...options, signal });
        if (!signal.aborted) setOperation(result);
      }
    }, undefined, { readOnly: true });
  }
  return <div className="admin-screen"><section className="admin-workbench-surface [&_.cel-workbench-list-title]:max-w-full [&_.cel-workbench-list-title]:break-words">
    <AdminPageHeader title="学员导入进度" action={<Button variant="outline" onClick={leave.close}>返回导入记录</Button>} />
    <AdminActionNotice message={notice} onDismiss={() => setNotice(null)} />
    <AdminWorkbenchControls title={batch?.class.name || '导入批次'} views={<>{batch ? <span className="break-all font-mono text-xs text-muted-foreground">{batch.class.code}</span> : null}<span className="admin-pill admin-pill-neutral">{batch ? batchLabels[batch.status] : loading ? <ContentActivity label="正在加载批次" /> : '待核验'}</span></>} actions={<Button variant="outline" disabled={busy || loading} onClick={reload}>刷新状态</Button>} />
    <div aria-label="导入进度摘要" className="my-3 flex flex-wrap gap-x-5 gap-y-2 text-sm font-mono">
      <span className="break-all font-sans">提交人 {batch?.initiator?.name || '未知'}</span><span>已创建 {batch?.summary.created ?? '—'}</span><span>已跳过 {batch?.summary.skipped ?? '—'}</span><span>待处理 {batch ? batch.summary.pending + batch.summary.running : '—'}</span><span>失败 {batch?.summary.failed ?? '—'}</span><span>待核验 {batch?.summary.unknown ?? '—'}</span><span>已停止 {batch?.summary.stopped ?? '—'}</span>
    </div>
    <AdminWorkbenchControls actions={<>
      <Button variant="outline" disabled={!batch || loading || batch.confirmationState !== 'accepted' || busy || denied} onClick={() => void run(signal => download(false, signal), undefined, { readOnly: true })}>下载普通结果</Button>
      <Button variant="outline" disabled={!canAct || !batch?.allowedActions.retry} onClick={() => void run(signal => updateTeachingImport(base, session.token!, batchId, 'retry', batch!.revision, { ...options, signal }), '已提交原批次重试请求，请查看逐行结果。')}>只重试未完成项</Button>
      <Button variant="outline" disabled={!canAct || !batch?.allowedActions.stop} onClick={() => setConfirmAction('stop')}>停止未开始项</Button>
      {currentSelected.length > 0 && <>
        <Button disabled={!canReadPasswords || !(batch?.allowedActions.viewPasswords ?? batch?.allowedActions.claimCredentials)} onClick={() => setPasswordSelection(JSON.stringify(currentSelected))}>查看账号密码（{currentSelected.length}）</Button>
        <Button variant="outline" disabled={!canReadPasswords || !(batch?.allowedActions.viewPasswords ?? batch?.allowedActions.claimCredentials)} onClick={() => void run(signal => download(true, signal), undefined, { keepSelection: true, readOnly: true })}>下载账号密码</Button>
      </>}
    </>} />
    <AdminPaginatedList className={`admin-records-list ${styles.list} ${styles.results}`} footer={<ImportPagination page={page} total={batch?.total} pageSize={batch?.pageSize ?? 25} loading={loading} onPage={changePage} />}>
      <AdminDataTable label="导入逐行结果" columns={rowColumns}>{(columns, visible) => <>
        {!loading && !error && (batch?.status === 'confirming' || batch?.status === 'rejected' || actionError) ? <TableRow><TableCell colSpan={columns.length}>
            {batch?.status === 'confirming' ? <AdminNotice className="my-3" tone="warning">
              正在核验原确认，尚未受理账号创建。请等待状态更新。确认进程中断后，可重新选择原文件继续同一编号，或停止此确认后重新预检。
              {batch.confirmationRequest ? <div className="mt-3 flex flex-wrap items-center gap-2"><Button size="sm" variant="outline" disabled={!canAct || reading} onClick={() => confirmationInput.current?.click()}>选择原确认文件</Button><span className="min-w-0 break-all text-xs">{batch.confirmationRequest.filename}{confirmationFile ? ' · 已选择' : ''}</span><Button size="sm" disabled={!canAct || reading || !confirmationFile} onClick={() => void run(signal => confirmTeachingImport(base, session.token!, batch.class.id, { operationId: batchId, ...batch.confirmationRequest!, ...confirmationFile! }, { ...options, signal }))}>继续原确认</Button>
                <input ref={confirmationInput} aria-label="原确认文件" type="file" className="hidden" accept=".xlsx,.csv" onChange={event => {
                  const previousReader = confirmationReader.current; confirmationReader.current = null; previousReader?.abort(); setReading(false); setConfirmationFile(null);
                  const file = event.target.files?.[0]; if (!file) return;
                  if (file.name !== batch.confirmationRequest?.filename || file.size > 1024 * 1024) { setActionError({ message: '请选择同名原文件，大小不超过 1 MiB。', readOnly: true }); event.target.value = ''; return; }
                  const reader = new FileReader(); confirmationReader.current = reader; setReading(true);
                  reader.onload = () => { if (confirmationReader.current !== reader) return; confirmationReader.current = null; setReading(false); const result = String(reader.result ?? ''); setConfirmationFile({ contentBase64: result.slice(result.indexOf(',') + 1) }); };
                  reader.onerror = () => { if (confirmationReader.current !== reader) return; confirmationReader.current = null; setReading(false); setActionError({ message: '原文件读取失败，请重新选择。', readOnly: true }); };
                  reader.readAsDataURL(file);
                }} /></div> : <p className="mt-2 text-xs">此记录缺少原确认资料，请停止此确认后重新预检，或联系管理员核验原编号。</p>}
            </AdminNotice> : null}
            {batch?.status === 'rejected' ? <AdminNotice className="my-3" tone="warning" actions={<Button asChild size="sm" variant="outline"><AdminRouteLink href={`/admin/teaching/imports/new?${new URLSearchParams({ classId: batch.class.id, returnTo })}`}>重新预检</AdminRouteLink></Button>}>原确认已明确拒绝，账号创建未受理。请修正文件或班级条件后重新预检。</AdminNotice> : null}
            {actionError && !error ? <AdminNotice className="my-3" tone="error">{actionError.message}{actionError.readOnly ? <p className="mt-2 text-xs">请重试读取或下载。</p> : <p className="mt-2 text-xs">原批次编号 <span className="break-all font-mono">{batchId}</span>。请刷新核验原批次。未查询到回执时，保留此编号并联系管理员，不重新建立批次。</p>}</AdminNotice> : null}
        </TableCell></TableRow> : null}
        {loading ? <TableLoadingState columnCount={columns.length} rowCount={3} label="正在加载批次" />
        : error ? <AdminDataTableState columns={columns} variant="error" title="批次尚未核验" description={`${error} 原批次编号 ${batchId}。请重试读取原批次。`} onRetry={reload} />
        : batch?.items.length ? batch.items.map(row => <TableRow key={row.id}>{columns.map(column => <AdminDataTableCell key={column.id} column={column} className={column.id === 'message' ? 'whitespace-normal [overflow-wrap:anywhere]' : undefined}>
          {column.id === 'selection' ? <Checkbox aria-label={`选择第 ${row.lineNumber} 行账号密码`} checked={Boolean((row.deliveryOperationId || row.operationId) && currentSelected.includes((row.deliveryOperationId || row.operationId)!))} disabled={!canReadPasswords || !row.credentialAvailable || !(row.deliveryOperationId || row.operationId)} onCheckedChange={value => { const operationId = row.deliveryOperationId || row.operationId; setPasswordSelection(null); if (operationId) { setSelected(current => value === true ? [...current, operationId] : current.filter(id => id !== operationId)); if (value === true) selectedCredentialRows.current.set(operationId, { rowId: row.id, username: row.username, lineNumber: row.lineNumber }); else selectedCredentialRows.current.delete(operationId); } }} /> : null}
          {column.id === 'line' ? <span className="font-mono">{row.lineNumber}</span> : null}
          {column.id === 'name' ? <><span className="whitespace-normal wrap-anywhere">{row.username}</span>{visible.length < columns.length && <span className="block text-xs text-muted-foreground">第 {row.lineNumber} 行</span>}</> : null}
          {column.id === 'result' ? <span className={`admin-pill admin-pill-${row.status === 'completed' ? 'success' : 'warning'}`}>{rowLabels[row.status]}</span> : null}
          {column.id === (visible.length < columns.length ? 'result' : 'message') ? <div className="grid gap-1 whitespace-normal wrap-anywhere">{row.status === 'completed' && row.action === 'create' ? null : <span>{row.message || '—'}</span>}{row.action === 'create' ? <span className="text-xs text-muted-foreground">{credentialLabels[row.credentialState]}</span> : null}</div> : null}
          {column.id === 'actions' ? <div className="flex flex-wrap gap-1">{row.operationId ? <Button size="sm" variant="outline" disabled={!canReadPasswords} onClick={() => void openOperation(row)}>原操作</Button> : null}{row.allowedActions.renewCredential ? <Button size="sm" variant="outline" disabled={!canAct} onClick={() => { setPassword(''); setRenewRow(row); }}>更新待建密码</Button> : null}{row.allowedActions.resetPassword ? <Button size="sm" variant="outline" disabled={!canAct} onClick={() => void openOperation(row, true)}>重置密码</Button> : null}</div> : null}
        </AdminDataTableCell>)}</TableRow>) : <AdminDataTableState columns={columns} variant="empty" title={batch?.status === 'confirming' ? '等待确认核验' : batch?.status === 'rejected' ? '确认未受理' : '暂无逐行结果'} description={batch?.status === 'confirming' || batch?.status === 'rejected' ? '尚未开始账号创建。' : undefined} onRetry={reload} />}</>}</AdminDataTable>
    </AdminPaginatedList>
    {canReadPasswords && passwordSelection === JSON.stringify(currentSelected) && currentSelected.length && session.token && workspaceId ? <div ref={passwordSection}><AccountPasswordRecord key={passwordSelection} kind="import" id={batchId} token={session.token} workspaceId={workspaceId} operationIds={currentSelected} automatic onClose={() => setPasswordSelection(null)} onDenied={failure => { failed(failure); setError(errorMessage(failure)); }} /></div> : null}
    {batch ? <p className="mt-3 text-xs text-muted-foreground">班级有效至 <span className="font-mono">{localDateTime(batch.class.expiresAt)}</span>。{batch.confirmationState === 'accepted' ? '离开页面后，已受理任务继续执行。' : '当前尚未受理账号创建。'}</p> : null}
    <details className="mt-3 text-xs text-muted-foreground"><summary className="cursor-pointer">批次编号</summary><p className="mt-1 break-all font-mono">{batchId}</p></details>
    {confirmAction ? <AdminDialog open title="停止未开始项" pending={busy} onOpenChange={open => { if (!open) setConfirmAction(null); }} footer={<><Button variant="outline" disabled={busy} onClick={() => setConfirmAction(null)}>取消</Button><Button disabled={busy || !canAct} onClick={() => void run(signal => updateTeachingImport(base, session.token!, batchId, 'stop', batch!.revision, { ...options, signal }), '已提交停止请求，请核对逐行结果。')}>确认停止未开始项</Button></>}>
      <p className="text-sm">{batch?.status === 'confirming' ? '停止本次确认核验并明确拒绝此原编号，随后可重新预检。' : '仅停止尚未开始目录写入的行。已创建账号保留，进行中和目录结果待核验的原操作仍需继续核验。'}</p>
    </AdminDialog> : null}
    {renewRow ? <AdminDialog open title="更新待创建密码" pending={busy} onOpenChange={open => { if (!open) { setRenewRow(null); setPassword(''); } }} footer={<><Button variant="outline" disabled={busy} onClick={() => { setRenewRow(null); setPassword(''); }}>取消</Button><Button disabled={!canAct || !renewRow.updatedAt} onClick={() => void run(signal => renewTeachingImportCredential(base, session.token!, batchId, renewRow.id, { expectedUpdatedAt: renewRow.updatedAt!, ...(password ? { password } : {}) }, { ...options, signal }), '已更新原行待创建密码，请查看执行进度。')}>确认更新并继续原行</Button></>}>
      <div className="grid gap-3 text-sm"><p>{renewRow.username} 的原行尚未开始目录创建。本次更新密码后继续原操作，创建成功后可按当前管理权限查看。</p><label className="grid gap-1">初始密码（可选）<Input type="password" aria-label="待创建初始密码" autoComplete="new-password" value={password} maxLength={256} disabled={busy} onChange={event => setPassword(event.target.value)} /></label><p className="text-xs text-muted-foreground">留空生成独立随机密码，自定义密码按原值校验。</p></div>
    </AdminDialog> : null}
    {operation && session.token && workspaceId ? <TeachingLearnerAccountDialog key={operation.id} initialOperation={operation} token={session.token} workspaceId={workspaceId} actorId={context.profile?.id} isPlatformAdmin={isPlatformAdmin} onClose={() => { setOperation(null); reload(); }} onChanged={() => reload()} onRevoked={() => { clearBatch(); setDenied(true); setError('权限或范围已变化，请重新核验原批次。'); }} /> : null}
    {learner && session.token && workspaceId ? <TeachingLearnerAccountDialog key={learner.id} learner={learner} action="resetPassword" token={session.token} workspaceId={workspaceId} actorId={context.profile?.id} isPlatformAdmin={isPlatformAdmin} onClose={() => { setLearner(null); reload(); }} onChanged={() => reload()} onRevoked={() => { clearBatch(); setDenied(true); setError('权限或范围已变化，请重新核验原批次。'); }} /> : null}
    {leave.confirmation}
  </section></div>;
}
